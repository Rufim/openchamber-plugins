import http from "node:http"
import crypto from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs"
import { stripUnsafeInternalLines } from "./history-sanitizer.js"

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, any>
}

export interface McpCallToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  readonly isError?: boolean
}

export interface McpRelayHandlers {
  readonly getTools: (sessionID: string) => McpToolDescriptor[]
  readonly callTool: (
    sessionID: string,
    toolName: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpCallToolResult>
}

export function normalizeMcpInputSchema(schema: any): Record<string, any> {
  if (!schema || typeof schema !== "object") {
    return { type: "object", properties: {} }
  }
  const copy = { ...schema }
  if (!copy.type && copy.properties) {
    copy.type = "object"
  }
  if (copy.type === "object" && !copy.properties) {
    copy.properties = {}
  }
  delete copy.$schema
  return copy
}

export interface McpRelayOptions {
  readonly maxBodyBytes?: number
  readonly enableNamespaceProxy?: boolean
}

const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024

export class McpRelayServer {
  readonly token: string
  private server?: http.Server
  private port = 0
  private started = false
  private generation = 0
  private namespaceChildren: Array<ReturnType<typeof spawn>> = []
  private namespaceSocket?: string
  private namespaceNetnsPid?: string
  private namespaceProxyLock?: Promise<void>
  private startPromise?: Promise<void>
  private readonly maxBodyBytes: number
  private readonly enableNamespaceProxy: boolean

  constructor(
    private readonly handlers: McpRelayHandlers,
    options?: McpRelayOptions,
  ) {
    this.token = crypto.randomBytes(24).toString("hex")
    this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    this.enableNamespaceProxy = options?.enableNamespaceProxy ?? true
  }

  private isChildAlive(child: ReturnType<typeof spawn>): boolean {
    return child.exitCode === null && child.signalCode === null
  }

  private isNamespaceProxyAlive(netnsPid: string): boolean {
    return (
      this.namespaceNetnsPid === netnsPid &&
      this.namespaceChildren.length === 2 &&
      this.namespaceChildren.every((c) => this.isChildAlive(c)) &&
      !!this.namespaceSocket &&
      existsSync(this.namespaceSocket)
    )
  }

  private async ensureNamespaceProxy(): Promise<void> {
    if (!this.enableNamespaceProxy || !this.port || !this.started) return
    const pidFile = `${process.env.HOME}/.local/state/agy-tj/netns.pid`
    if (!existsSync(pidFile)) return
    const netnsPid = readFileSync(pidFile, "utf8").trim()
    if (!/^\d+$/.test(netnsPid)) return

    if (this.isNamespaceProxyAlive(netnsPid)) return
    if (this.namespaceProxyLock) {
      await this.namespaceProxyLock
      if (this.isNamespaceProxyAlive(netnsPid)) return
    }

    const p = (async () => {
      this.stopNamespaceProxy()
      if (!this.port || !this.started) return

      // The relay listens on host loopback. The ACP worker runs in the TJ
      // network namespace and cannot reach that address, so bridge the relay
      // through a filesystem socket into the namespace's own loopback.
      const socket = `/tmp/opencode/oc-mcp-${this.port}.sock`
      mkdirSync("/tmp/opencode", { recursive: true })
      try { unlinkSync(socket) } catch {}
      this.namespaceSocket = socket
      this.namespaceNetnsPid = netnsPid

      const host = spawn("socat", [
        `UNIX-LISTEN:${socket},fork,mode=600`,
        `TCP:127.0.0.1:${this.port}`,
      ], { stdio: "ignore" })
      host.once("error", () => {
        this.stopNamespaceProxy()
      })
      this.namespaceChildren = [host]

      // Wait for the host UNIX socket to appear before starting the guest
      // forwarder, avoiding a startup race where agy connects before binding.
      const deadline = Date.now() + 1_500
      while (!existsSync(socket) && host.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      if (!this.started || host.exitCode !== null || !existsSync(socket)) {
        this.stopNamespaceProxy()
        return
      }

      const guest = spawn("nsenter", [
        "-t", netnsPid, "-U", "--preserve-credentials", "-n", "--",
        "socat", `TCP-LISTEN:${this.port},fork,reuseaddr,bind=127.0.0.1`, `UNIX-CONNECT:${socket}`,
      ], { stdio: "ignore" })
      guest.once("error", () => {
        this.stopNamespaceProxy()
      })
      this.namespaceChildren = [host, guest]

      const onChildExit = () => {
        if (this.namespaceChildren.includes(host) || this.namespaceChildren.includes(guest)) {
          this.namespaceNetnsPid = undefined
        }
      }
      host.once("exit", onChildExit)
      guest.once("exit", onChildExit)

      // Give the guest socat listener inside the netns a brief moment to bind
      // before returning the relay URL to agy acp.
      const bindDeadline = Date.now() + 120
      while (guest.exitCode === null && host.exitCode === null && Date.now() < bindDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      if (guest.exitCode !== null || host.exitCode !== null) {
        this.stopNamespaceProxy()
      }
    })()

    this.namespaceProxyLock = p.finally(() => {
      this.namespaceProxyLock = undefined
    })
    await this.namespaceProxyLock
  }

  private stopNamespaceProxy(): void {
    for (const child of this.namespaceChildren) {
      if (!this.isChildAlive(child)) continue
      try {
        child.kill("SIGTERM")
      } catch {}
      const killTimer = setTimeout(() => {
        try {
          if (this.isChildAlive(child)) child.kill("SIGKILL")
        } catch {}
      }, 500)
      killTimer.unref?.()
      child.once("exit", () => clearTimeout(killTimer))
    }
    this.namespaceChildren = []
    this.namespaceNetnsPid = undefined
    if (this.namespaceSocket) {
      try { unlinkSync(this.namespaceSocket) } catch {}
      this.namespaceSocket = undefined
    }
  }

  async start(): Promise<void> {
    if (this.started && this.port > 0) {
      await this.ensureNamespaceProxy()
      return
    }
    if (this.startPromise) return this.startPromise

    const gen = ++this.generation
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    this.server = server

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        server.off("error", onError)
        server.off("close", onClose)
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        try {
          ;(server as any).closeAllConnections?.()
          server.close()
        } catch {}
        reject(err)
      }
      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        reject(new Error("McpRelayServer stopped during startup"))
      }
      server.once("error", onError)
      server.once("close", onClose)
      server.listen(0, "127.0.0.1", () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined

        if (this.generation !== gen) {
          if (this.server === server) {
            this.server = undefined
          }
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {}
          reject(new Error("McpRelayServer stopped during startup"))
          return
        }

        const addr = server.address()
        if (!addr || typeof addr === "string") {
          if (this.server === server) {
            this.server = undefined
          }
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {}
          reject(new Error("McpRelayServer failed to bind an ephemeral TCP port"))
          return
        }

        this.port = addr.port
        this.started = true
        void this.ensureNamespaceProxy().then(
          () => resolve(),
          () => resolve(),
        )
      })
    })
    return this.startPromise
  }

  urlForSession(sessionID: string): string {
    if (!this.started || !this.port) {
      throw new Error("McpRelayServer has not started")
    }
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionID)}`
  }

  authHeaders(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    return [{ name: "Authorization", value: `Bearer ${this.token}` }]
  }

  async stop(): Promise<void> {
    this.stopNamespaceProxy()
    this.generation++
    const server = this.server
    this.started = false
    this.port = 0
    this.startPromise = undefined
    this.server = undefined
    if (!server) return

    try {
      ;(server as any).closeIdleConnections?.()
      ;(server as any).closeAllConnections?.()
    } catch {}

    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 1_500)
      timer.unref?.()
      try {
        server.close(() => finish())
      } catch {
        finish()
      }
    })
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      const auth = req.headers["authorization"]
      if (auth !== `Bearer ${this.token}`) {
        res.writeHead(401, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Unauthorized" }))
        return
      }

      const rawUrl = req.url ?? "/"
      const pathname = new URL(rawUrl, "http://127.0.0.1").pathname
      const match = /^\/mcp\/([^/]+)$/.exec(pathname)
      if (!match) {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Not found" }))
        return
      }
      const sessionID = decodeURIComponent(match[1])

      if (req.method === "DELETE" || req.method === "GET") {
        // Session teardown / unsupported SSE GET -> 200/405 clean response
        res.writeHead(req.method === "DELETE" ? 200 : 405, { "Content-Type": "application/json" })
        res.end("{}")
        return
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Method not allowed" }))
        return
      }

      const chunks: Buffer[] = []
      let totalBytes = 0
      let tooLarge = false
      for await (const chunk of req) {
        if (tooLarge) continue
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
        totalBytes += buf.length
        if (totalBytes > this.maxBodyBytes) {
          tooLarge = true
          chunks.length = 0
          continue
        }
        chunks.push(buf)
      }
      if (tooLarge) {
        res.writeHead(413, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body too large" } }))
        return
      }
      const rawBody = Buffer.concat(chunks).toString("utf8")
      let msg: any
      try {
        msg = JSON.parse(rawBody)
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }))
        return
      }

      const id = msg.id
      const method = String(msg.method ?? "")
      const params = msg.params ?? {}

      // Notification
      if (id === undefined || id === null) {
        res.writeHead(202)
        res.end()
        return
      }

      let result: any
      if (method === "server/discover" || method === "ping") {
        result = {}
      } else if (method === "initialize") {
        result = {
          protocolVersion: params.protocolVersion ?? "2025-03-26",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "opencode-relay", version: "0.2.0" },
        }
      } else if (method === "tools/list") {
        const tools = this.handlers.getTools(sessionID).map((t) => ({
          name: t.name,
          description:
            (t.name === "execute" ? (t.description || "") : stripUnsafeInternalLines(t.description || "")) ||
            `Tool: ${t.name}`,
          inputSchema: normalizeMcpInputSchema(t.inputSchema),
        }))
        result = { tools }
      } else if (method === "tools/call") {
        const ac = new AbortController()
        const onClose = () => {
          if (!res.writableFinished) ac.abort()
        }
        res.on("close", onClose)
        try {
          result = await this.handlers.callTool(
            sessionID,
            String(params.name ?? ""),
            params.arguments ?? {},
            ac.signal,
          )
        } finally {
          res.off("close", onClose)
        }
      } else {
        this.sendJsonRpc(res, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        })
        return
      }

      if (!res.writableEnded) {
        this.sendJsonRpc(res, { jsonrpc: "2.0", id, result })
      }
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" })
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        )
      }
    }
  }

  private sendJsonRpc(res: http.ServerResponse, payload: unknown): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8")
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
    })
    res.end(body)
  }
}
