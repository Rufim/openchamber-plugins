import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { stripUnsafeInternalLines } from "./history-sanitizer.js";
export function normalizeMcpInputSchema(schema) {
    if (!schema || typeof schema !== "object") {
        return {
            type: "object",
            properties: {}
        };
    }
    const copy = {
        ...schema
    };
    if (!copy.type && copy.properties) {
        copy.type = "object";
    }
    if (copy.type === "object" && !copy.properties) {
        copy.properties = {};
    }
    delete copy.$schema;
    return copy;
}
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
export class McpRelayServer {
    handlers;
    token;
    server;
    port = 0;
    started = false;
    generation = 0;
    namespaceChildren = [];
    namespaceSocket;
    namespaceNetnsPid;
    namespaceProxyLock;
    startPromise;
    maxBodyBytes;
    enableNamespaceProxy;
    constructor(handlers, options){
        this.handlers = handlers;
        this.token = crypto.randomBytes(24).toString("hex");
        this.maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
        this.enableNamespaceProxy = options?.enableNamespaceProxy ?? true;
    }
    isChildAlive(child) {
        return child.exitCode === null && child.signalCode === null;
    }
    isNamespaceProxyAlive(netnsPid) {
        return this.namespaceNetnsPid === netnsPid && this.namespaceChildren.length === 2 && this.namespaceChildren.every((c)=>this.isChildAlive(c)) && !!this.namespaceSocket && existsSync(this.namespaceSocket);
    }
    async ensureNamespaceProxy() {
        if (!this.enableNamespaceProxy || !this.port || !this.started) return;
        const pidFile = `${process.env.HOME}/.local/state/agy-tj/netns.pid`;
        if (!existsSync(pidFile)) return;
        const netnsPid = readFileSync(pidFile, "utf8").trim();
        if (!/^\d+$/.test(netnsPid)) return;
        if (this.isNamespaceProxyAlive(netnsPid)) return;
        if (this.namespaceProxyLock) {
            await this.namespaceProxyLock;
            if (this.isNamespaceProxyAlive(netnsPid)) return;
        }
        const p = (async ()=>{
            this.stopNamespaceProxy();
            if (!this.port || !this.started) return;
            const socket = `/tmp/opencode/oc-mcp-${this.port}.sock`;
            mkdirSync("/tmp/opencode", {
                recursive: true
            });
            try {
                unlinkSync(socket);
            } catch  {}
            this.namespaceSocket = socket;
            this.namespaceNetnsPid = netnsPid;
            const host = spawn("socat", [
                `UNIX-LISTEN:${socket},fork,mode=600`,
                `TCP:127.0.0.1:${this.port}`
            ], {
                stdio: "ignore"
            });
            host.once("error", ()=>{
                this.stopNamespaceProxy();
            });
            this.namespaceChildren = [
                host
            ];
            const deadline = Date.now() + 1_500;
            while(!existsSync(socket) && host.exitCode === null && Date.now() < deadline){
                await new Promise((r)=>setTimeout(r, 25));
            }
            if (!this.started || host.exitCode !== null || !existsSync(socket)) {
                this.stopNamespaceProxy();
                return;
            }
            const guest = spawn("nsenter", [
                "-t",
                netnsPid,
                "-U",
                "--preserve-credentials",
                "-n",
                "--",
                "socat",
                `TCP-LISTEN:${this.port},fork,reuseaddr,bind=127.0.0.1`,
                `UNIX-CONNECT:${socket}`
            ], {
                stdio: "ignore"
            });
            guest.once("error", ()=>{
                this.stopNamespaceProxy();
            });
            this.namespaceChildren = [
                host,
                guest
            ];
            const onChildExit = ()=>{
                if (this.namespaceChildren.includes(host) || this.namespaceChildren.includes(guest)) {
                    this.namespaceNetnsPid = undefined;
                }
            };
            host.once("exit", onChildExit);
            guest.once("exit", onChildExit);
            const bindDeadline = Date.now() + 120;
            while(guest.exitCode === null && host.exitCode === null && Date.now() < bindDeadline){
                await new Promise((r)=>setTimeout(r, 20));
            }
            if (guest.exitCode !== null || host.exitCode !== null) {
                this.stopNamespaceProxy();
            }
        })();
        this.namespaceProxyLock = p.finally(()=>{
            this.namespaceProxyLock = undefined;
        });
        await this.namespaceProxyLock;
    }
    stopNamespaceProxy() {
        for (const child of this.namespaceChildren){
            if (!this.isChildAlive(child)) continue;
            try {
                child.kill("SIGTERM");
            } catch  {}
            const killTimer = setTimeout(()=>{
                try {
                    if (this.isChildAlive(child)) child.kill("SIGKILL");
                } catch  {}
            }, 500);
            killTimer.unref?.();
            child.once("exit", ()=>clearTimeout(killTimer));
        }
        this.namespaceChildren = [];
        this.namespaceNetnsPid = undefined;
        if (this.namespaceSocket) {
            try {
                unlinkSync(this.namespaceSocket);
            } catch  {}
            this.namespaceSocket = undefined;
        }
    }
    async start() {
        if (this.started && this.port > 0) {
            await this.ensureNamespaceProxy();
            return;
        }
        if (this.startPromise) return this.startPromise;
        const gen = ++this.generation;
        const server = http.createServer((req, res)=>{
            void this.handleHttp(req, res);
        });
        this.server = server;
        this.startPromise = new Promise((resolve, reject)=>{
            let settled = false;
            const cleanup = ()=>{
                server.off("error", onError);
                server.off("close", onClose);
            };
            const onError = (err)=>{
                if (settled) return;
                settled = true;
                cleanup();
                this.startPromise = undefined;
                if (this.server === server) {
                    this.server = undefined;
                }
                try {
                    ;
                    server.closeAllConnections?.();
                    server.close();
                } catch  {}
                reject(err);
            };
            const onClose = ()=>{
                if (settled) return;
                settled = true;
                cleanup();
                this.startPromise = undefined;
                if (this.server === server) {
                    this.server = undefined;
                }
                reject(new Error("McpRelayServer stopped during startup"));
            };
            server.once("error", onError);
            server.once("close", onClose);
            server.listen(0, "127.0.0.1", ()=>{
                if (settled) return;
                settled = true;
                cleanup();
                this.startPromise = undefined;
                if (this.generation !== gen) {
                    if (this.server === server) {
                        this.server = undefined;
                    }
                    try {
                        ;
                        server.closeAllConnections?.();
                        server.close();
                    } catch  {}
                    reject(new Error("McpRelayServer stopped during startup"));
                    return;
                }
                const addr = server.address();
                if (!addr || typeof addr === "string") {
                    if (this.server === server) {
                        this.server = undefined;
                    }
                    try {
                        ;
                        server.closeAllConnections?.();
                        server.close();
                    } catch  {}
                    reject(new Error("McpRelayServer failed to bind an ephemeral TCP port"));
                    return;
                }
                this.port = addr.port;
                this.started = true;
                void this.ensureNamespaceProxy().then(()=>resolve(), ()=>resolve());
            });
        });
        return this.startPromise;
    }
    urlForSession(sessionID) {
        if (!this.started || !this.port) {
            throw new Error("McpRelayServer has not started");
        }
        return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionID)}`;
    }
    authHeaders() {
        return [
            {
                name: "Authorization",
                value: `Bearer ${this.token}`
            }
        ];
    }
    async stop() {
        this.stopNamespaceProxy();
        this.generation++;
        const server = this.server;
        this.started = false;
        this.port = 0;
        this.startPromise = undefined;
        this.server = undefined;
        if (!server) return;
        try {
            ;
            server.closeIdleConnections?.();
            server.closeAllConnections?.();
        } catch  {}
        await new Promise((resolve)=>{
            let done = false;
            const finish = ()=>{
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve();
            };
            const timer = setTimeout(finish, 1_500);
            timer.unref?.();
            try {
                server.close(()=>finish());
            } catch  {
                finish();
            }
        });
    }
    async handleHttp(req, res) {
        try {
            const auth = req.headers["authorization"];
            if (auth !== `Bearer ${this.token}`) {
                res.writeHead(401, {
                    "Content-Type": "application/json"
                });
                res.end(JSON.stringify({
                    error: "Unauthorized"
                }));
                return;
            }
            const rawUrl = req.url ?? "/";
            const pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
            const match = /^\/mcp\/([^/]+)$/.exec(pathname);
            if (!match) {
                res.writeHead(404, {
                    "Content-Type": "application/json"
                });
                res.end(JSON.stringify({
                    error: "Not found"
                }));
                return;
            }
            const sessionID = decodeURIComponent(match[1]);
            if (req.method === "DELETE" || req.method === "GET") {
                res.writeHead(req.method === "DELETE" ? 200 : 405, {
                    "Content-Type": "application/json"
                });
                res.end("{}");
                return;
            }
            if (req.method !== "POST") {
                res.writeHead(405, {
                    "Content-Type": "application/json"
                });
                res.end(JSON.stringify({
                    error: "Method not allowed"
                }));
                return;
            }
            const chunks = [];
            let totalBytes = 0;
            let tooLarge = false;
            for await (const chunk of req){
                if (tooLarge) continue;
                const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
                totalBytes += buf.length;
                if (totalBytes > this.maxBodyBytes) {
                    tooLarge = true;
                    chunks.length = 0;
                    continue;
                }
                chunks.push(buf);
            }
            if (tooLarge) {
                res.writeHead(413, {
                    "Content-Type": "application/json"
                });
                res.end(JSON.stringify({
                    jsonrpc: "2.0",
                    id: null,
                    error: {
                        code: -32600,
                        message: "Request body too large"
                    }
                }));
                return;
            }
            const rawBody = Buffer.concat(chunks).toString("utf8");
            let msg;
            try {
                msg = JSON.parse(rawBody);
            } catch  {
                res.writeHead(400, {
                    "Content-Type": "application/json"
                });
                res.end(JSON.stringify({
                    jsonrpc: "2.0",
                    id: null,
                    error: {
                        code: -32700,
                        message: "Parse error"
                    }
                }));
                return;
            }
            const id = msg.id;
            const method = String(msg.method ?? "");
            const params = msg.params ?? {};
            if (id === undefined || id === null) {
                res.writeHead(202);
                res.end();
                return;
            }
            let result;
            if (method === "server/discover" || method === "ping") {
                result = {};
            } else if (method === "initialize") {
                result = {
                    protocolVersion: params.protocolVersion ?? "2025-03-26",
                    capabilities: {
                        tools: {
                            listChanged: true
                        }
                    },
                    serverInfo: {
                        name: "opencode-relay",
                        version: "0.2.0"
                    }
                };
            } else if (method === "tools/list") {
                const tools = this.handlers.getTools(sessionID).map((t)=>({
                        name: t.name,
                        description: (t.name === "execute" ? t.description || "" : stripUnsafeInternalLines(t.description || "")) || `Tool: ${t.name}`,
                        inputSchema: normalizeMcpInputSchema(t.inputSchema)
                    }));
                result = {
                    tools
                };
            } else if (method === "tools/call") {
                const ac = new AbortController();
                const onClose = ()=>{
                    if (!res.writableFinished) ac.abort();
                };
                res.on("close", onClose);
                try {
                    result = await this.handlers.callTool(sessionID, String(params.name ?? ""), params.arguments ?? {}, ac.signal);
                } finally{
                    res.off("close", onClose);
                }
            } else {
                this.sendJsonRpc(res, {
                    jsonrpc: "2.0",
                    id,
                    error: {
                        code: -32601,
                        message: `Method not found: ${method}`
                    }
                });
                return;
            }
            if (!res.writableEnded) {
                this.sendJsonRpc(res, {
                    jsonrpc: "2.0",
                    id,
                    result
                });
            }
        } catch (err) {
            if (!res.headersSent) {
                res.writeHead(500, {
                    "Content-Type": "application/json"
                });
            }
            if (!res.writableEnded) {
                res.end(JSON.stringify({
                    jsonrpc: "2.0",
                    id: null,
                    error: {
                        code: -32603,
                        message: err instanceof Error ? err.message : String(err)
                    }
                }));
            }
        }
    }
    sendJsonRpc(res, payload) {
        const body = Buffer.from(JSON.stringify(payload), "utf8");
        res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": String(body.byteLength)
        });
        res.end(body);
    }
}
