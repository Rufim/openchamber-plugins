import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AcpProcess, type AcpContentBlock, type AcpProcessOptions, type AcpSessionUpdate } from "../src/acp-client.js"
import {
  ACP_PROVIDER_ID,
  STREAM_API_ERROR_ABORT_PATTERN,
  buildAuxiliaryAcpPromptBlocks,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractTrailingUserMessages,
  extractUserInstructions,
  sanitizeForNonAcpModel,
  synthesizeTitleFromPrompt,
} from "../src/history-sanitizer.js"
import { SessionBridgeManager } from "../src/session-bridge.js"
import { McpRelayServer } from "../src/mcp-relay.js"

function makeFakeCtx() {
  const store = new Map<string, unknown>()
  return {
    store,
    location: { directory: "/tmp" },
    storage: {
      get: (k: string) => Effect.sync(() => store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => { store.set(k, v) }),
      remove: (k: string) => Effect.sync(() => { store.delete(k) }),
    },
    session: {
      get: () => Effect.sync(() => ({ directory: "/tmp" })),
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

interface FakeProcRecord {
  id: number
  disposed: boolean
  cancelled: boolean
  authenticateCalls: number
  prompts: Array<{ sessionId: string; blocks: readonly AcpContentBlock[] }>
  emit: (update: AcpSessionUpdate) => void
  resolvePrompt?: (res?: any) => void
}

function makeMockProcFactory(behavior?: {
  manualResolve?: boolean
  replyText?: (blocks: readonly AcpContentBlock[]) => string
  requireAuthBeforeSession?: boolean
}) {
  let seq = 0
  const records: FakeProcRecord[] = []

  const createProc = (options: AcpProcessOptions): any => {
    const id = ++seq
    const rec: FakeProcRecord = {
      id,
      disposed: false,
      cancelled: false,
      authenticateCalls: 0,
      prompts: [],
      emit: (u) => options.onUpdate?.(`acp_sess_${id}`, u),
    }
    records.push(rec)

    let closed = false
    let authed = !behavior?.requireAuthBeforeSession
    return {
      get isClosed() {
        return closed
      },
      async initialize() {
        return {}
      },
      async authenticate() {
        rec.authenticateCalls += 1
        authed = true
        return {}
      },
      async newSession() {
        if (!authed) throw new Error("You are not logged into Antigravity.")
        return { sessionId: `acp_sess_${id}` }
      },
      async resumeSession() {
        if (!authed) throw new Error("You are not logged into Antigravity.")
        return { sessionId: `acp_sess_${id}` }
      },
      async setModel() {
        return {}
      },
      async setMode() {
        return {}
      },
      async setConfigOption() {
        return {}
      },
      prompt(sessionId: string, blocks: readonly AcpContentBlock[]) {
        rec.prompts.push({ sessionId, blocks })
        if (behavior?.manualResolve) {
          return new Promise((resolve) => {
            rec.resolvePrompt = (res) => resolve(res ?? { stopReason: "end_turn" })
          })
        }
        const text = behavior?.replyText ? behavior.replyText(blocks) : "ok"
        rec.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
        return Promise.resolve({ stopReason: "end_turn" })
      },
      notifyCancel() {
        rec.cancelled = true
      },
      async cancel() {
        rec.cancelled = true
      },
      killImmediate() {
        closed = true
        rec.disposed = true
      },
      async closeSession() {},
      async dispose() {
        closed = true
        rec.disposed = true
      },
    }
  }

  return { createProc, records }
}

describe("synthesizeTitleFromPrompt", () => {
  test("extracts Jira key from attached MR context and formats title cleanly", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "You name coding sessions..." },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "https://gitlab.example.com/group/project/-/merge_requests/5585 прейди в ветку нашу и ответь на вопросы ревью",
          },
          {
            type: "text",
            text: 'The user attached this context to their first message:\n\n<context>\n{"title": "PROJ-123/PROJ-124: фиксы лаунчера"}\n</context>',
          },
        ],
      },
    ]
    const title = synthesizeTitleFromPrompt(prompt)
    expect(title.startsWith("PROJ-123 — ")).toBe(true)
    expect(title.length).toBeLessThanOrEqual(60)
    expect(title).not.toContain("https://")
  })

  test("strips OpenCode 2 first-message and conversation title wrappers", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              "Here is the first message of the conversation:",
              "",
              "<message>",
              "Проверь почему падает сборка на Windows",
              "</message>",
              "",
              "Current title: Old title",
              "Reply with only a different title.",
            ].join("\n"),
          },
        ],
      },
    ]
    expect(synthesizeTitleFromPrompt(prompt)).toBe("Проверь почему падает сборка на Windows")
  })

  test("extracts only user workspace instructions (core/instructions) from system parts", () => {
    const extracted = extractUserInstructions([
      {
        text: "outer harness",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/base", text: "Base OpenCode harness prompt" },
              { key: "core/instructions", text: "Instructions from: /home/user/.config/opencode/AGENTS.md\nRule A" },
              { key: "core/codemode", text: "# Code Mode\ntools.openchamber" },
            ],
          },
        },
      },
      { text: "Instructions from: /project/AGENTS.md\nProject rule B" },
    ])
    expect(extracted).toContain("Rule A")
    expect(extracted).toContain("Project rule B")
    expect(extracted).not.toContain("Base OpenCode harness prompt")
    expect(extracted).not.toContain("Code Mode")
  })

  test("strips Reply with only the title wrapper and handoff blocks", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Historical conversation context (plain text only; not a new request):\n[Historical user]: old stuff",
          },
          {
            type: "text",
            text: "Reply with only the title\nPROJ-8410 гейт внешних ссылок в приложении",
          },
        ],
      },
    ]
    expect(synthesizeTitleFromPrompt(prompt)).toBe("PROJ-8410 — Гейт внешних ссылок в приложении")
  })

  test("falls back to context title when user only pasted a URL", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "https://gitlab.example.com/mr/123" },
          {
            type: "text",
            text: 'The user attached this context to their first message:\n\n<context>\n{"title": "APP-99: Dark mode crash"}\n</context>',
          },
        ],
      },
    ]
    expect(synthesizeTitleFromPrompt(prompt)).toBe("APP-99 — Dark mode crash")
  })
})

describe("buildThinAcpPromptBlocks and handoff trailing user batch", () => {
  test("preserves all contiguous trailing user/synthetic messages", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "Old turn" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Old reply" }],
        providerOptions: { [ACP_PROVIDER_ID]: { acp: true } },
      } as any,
      { role: "user", content: [{ type: "text", text: "<system-update>diff</system-update>" }] },
      { role: "user", content: [{ type: "text", text: "Actual new question" }] },
    ]
    const blocks = buildThinAcpPromptBlocks(prompt)
    expect(blocks).toEqual([
      { type: "text", text: "<system-update>diff</system-update>" },
      { type: "text", text: "Actual new question" },
    ])
  })

  test("handoff keeps all trailing user messages as current turn, not Historical user", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "Turn 1" }] },
      { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
      { role: "user", content: [{ type: "text", text: "Synthetic MR context" }] },
      { role: "user", content: [{ type: "text", text: "Turn 2 question" }] },
    ]
    const blocks = buildTextOnlyHandoffPromptBlocks(prompt)
    expect(blocks.length).toBe(3)
    expect((blocks[0] as any).text).toContain("[Historical user]: Turn 1")
    expect((blocks[0] as any).text).not.toContain("Synthetic MR context")
    expect(blocks[1]).toEqual({ type: "text", text: "Synthetic MR context" })
    expect(blocks[2]).toEqual({ type: "text", text: "Turn 2 question" })
  })
})

describe("STREAM_API_ERROR_ABORT_PATTERN", () => {
  test("does NOT match normal model text mentioning PERMISSION_DENIED or RESOURCE_EXHAUSTED", () => {
    expect(STREAM_API_ERROR_ABORT_PATTERN.test("In gRPC, `PERMISSION_DENIED` maps to HTTP 403.")).toBe(false)
    expect(STREAM_API_ERROR_ABORT_PATTERN.test("Handle RESOURCE_EXHAUSTED with exponential backoff.")).toBe(false)
    expect(STREAM_API_ERROR_ABORT_PATTERN.test("The server returned (code 403) when unauthenticated.")).toBe(false)
  })

  test("matches genuine agy retry/error banners", () => {
    expect(STREAM_API_ERROR_ABORT_PATTERN.test("API error (attempt 1/3): RESOURCE_EXHAUSTED")).toBe(true)
    expect(STREAM_API_ERROR_ABORT_PATTERN.test("Individual quota reached for gemini-4-neon")).toBe(true)
    expect(STREAM_API_ERROR_ABORT_PATTERN.test("Error: PERMISSION_DENIED (code 403)")).toBe(true)
  })
})

describe("SessionBridgeManager request kinds", () => {
  test("title request never spawns agy or interrupts an active primary turn", async () => {
    const { createProc, records } = makeMockProcFactory({ manualResolve: true })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, { createProc })
    const model = bridge.createLanguageModel("gemini-4-neon")

    // Start a primary turn that stays active
    const primaryRes = await model.doStream({
      headers: {
        "x-opencode-session-id": "ses_1",
        "x-opencode-request-kind": "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "Fix PROJ-1234 login bug" }] }],
    } as any)
    const primaryReader = primaryRes.stream.getReader()
    await primaryReader.read() // stream-start
    expect(records.length).toBe(1)
    expect(bridge.getState("ses_1").busy).toBe(true)

    // Fire a concurrent title request for the SAME sessionID
    const titleOut = await model.doGenerate({
      headers: {
        "x-opencode-session-id": "ses_1",
        "x-opencode-request-kind": "title",
      },
      prompt: [
        { role: "system", content: "Reply with only the title" },
        { role: "user", content: [{ type: "text", text: "Fix PROJ-1234 login bug" }] },
      ],
    } as any)

    expect((titleOut.content[0] as any).text).toBe("PROJ-1234 — Fix login bug")
    // Must NOT have spawned a second proc, must NOT have cancelled or interrupted primary!
    expect(records.length).toBe(1)
    expect(records[0].cancelled).toBe(false)
    expect(records[0].prompts.length).toBe(1)
    expect(bridge.getState("ses_1").busy).toBe(true)

    // Finish primary cleanly
    records[0].emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done!" } })
    records[0].resolvePrompt?.()
    const chunks: string[] = []
    while (true) {
      const { done, value } = await primaryReader.read()
      if (done) break
      if (value.type === "text-delta") chunks.push(value.delta)
    }
    expect(chunks.join("")).toBe("Done!")
    await bridge.disposeAll()
  })

  test("generate request runs in isolated ephemeral proc with system prompt and does not interrupt primary", async () => {
    const { createProc, records } = makeMockProcFactory({
      replyText: (blocks) => `echo:${blocks.map((b) => (b.type === "text" ? b.text : "")).join("|")}`,
    })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, { createProc })
    const model = bridge.createLanguageModel("gemini-4-neon")

    // Establish a live session first
    await model.doGenerate({
      headers: { "x-opencode-session-id": "ses_2", "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    } as any)
    expect(records.length).toBe(1)
    const liveAcpId = bridge.getState("ses_2").acpSessionId
    expect(liveAcpId).toBe("acp_sess_1")

    // Run a generate request on the same sessionID
    const genOut = await model.doGenerate({
      headers: { "x-opencode-session-id": "ses_2", "x-opencode-request-kind": "generate" },
      prompt: [
        { role: "system", content: "SYSTEM_RULE" },
        { role: "user", content: [{ type: "text", text: "USER_INPUT" }] },
      ],
    } as any)

    expect((genOut.content[0] as any).text).toContain("SYSTEM_RULE")
    expect((genOut.content[0] as any).text).toContain("USER_INPUT")
    // Spawned a separate ephemeral proc and disposed it, leaving live session untouched
    expect(records.length).toBe(2)
    expect(records[1].disposed).toBe(true)
    expect(records[0].disposed).toBe(false)
    expect(records[0].prompts.length).toBe(1)
    expect(bridge.getState("ses_2").acpSessionId).toBe("acp_sess_1")

    await bridge.disposeAll()
  })

  test("compaction runs in isolated ephemeral proc and resets live session afterwards", async () => {
    const { createProc, records } = makeMockProcFactory({
      replyText: () => "Compacted summary of conversation",
    })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, { createProc })
    const model = bridge.createLanguageModel("gemini-4-neon")

    await model.doGenerate({
      headers: { "x-opencode-session-id": "ses_3", "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Long task" }] }],
    } as any)
    expect(bridge.getState("ses_3").connected).toBe(true)

    const compOut = await model.doGenerate({
      headers: { "x-opencode-session-id": "ses_3", "x-opencode-request-kind": "compaction" },
      prompt: [
        { role: "system", content: "Summarize the conversation" },
        { role: "user", content: [{ type: "text", text: "Long task" }] },
        { role: "assistant", content: [{ type: "text", text: "Did lots of work" }] },
        { role: "user", content: [{ type: "text", text: "Compact now" }] },
      ],
    } as any)

    expect((compOut.content[0] as any).text).toBe("Compacted summary of conversation")
    expect(records.length).toBe(2)
    expect(records[1].disposed).toBe(true)
    // Wait a tick for void resetSession(sessionID) to settle
    await new Promise((r) => setTimeout(r, 20))
    expect(bridge.getState("ses_3").connected).toBe(false)
    expect(bridge.getState("ses_3").acpSessionId).toBeNull()

    await bridge.disposeAll()
  })

  test("model mentioning PERMISSION_DENIED in normal reply does NOT abort or kill session", async () => {
    const { createProc, records } = makeMockProcFactory({
      replyText: () => "The error PERMISSION_DENIED happens when the token lacks scopes.",
    })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, { createProc })
    const model = bridge.createLanguageModel("gemini-4-neon")

    const out = await model.doGenerate({
      headers: { "x-opencode-session-id": "ses_4", "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Why does gRPC fail?" }] }],
    } as any)

    expect((out.content[0] as any).text).toBe("The error PERMISSION_DENIED happens when the token lacks scopes.")
    expect(bridge.isCircuitOpen()).toBe(false)
    expect(records[0].disposed).toBe(false)

    await bridge.disposeAll()
  })

  test("buildAuxiliaryAcpPromptBlocks includes system prompt", () => {
    const blocks = buildAuxiliaryAcpPromptBlocks([
      { role: "system", content: "Be brief" },
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ])
    expect(blocks).toEqual([
      { type: "text", text: "Be brief" },
      { type: "text", text: "Hi" },
    ])
  })

  test("compaction summary becomes plain text for OpenAI Chat providers after a model switch", () => {
    const messages: any[] = [
      {
        role: "assistant",
        content: [
          { type: "compaction", provider: "claude-code", text: "## Objective\nShip the fix" },
          { type: "text", text: "Продолжаю." },
        ],
      },
    ]
    sanitizeForNonAcpModel(messages, "opencode-go")
    const types = messages[0].content.map((part: any) => part.type)
    expect(types).not.toContain("compaction")
    expect(messages[0].content[0].text).toContain("Ship the fix")
    expect(messages[0].content.some((part: any) => part.type === "text" && part.text.includes("Продолжаю"))).toBe(true)
  })

  test("claude-code keeps its own native compaction block", () => {
    const messages: any[] = [
      { role: "assistant", content: [{ type: "compaction", provider: "claude-code", text: "summary" }] },
    ]
    sanitizeForNonAcpModel(messages, "claude-code")
    expect(messages[0].content[0].type).toBe("compaction")
  })

  test("a foreign compaction block is rewritten even for claude-code", () => {
    const messages: any[] = [
      { role: "assistant", content: [{ type: "compaction", provider: "antigravity-acp", text: "summary" }] },
    ]
    sanitizeForNonAcpModel(messages, "claude-code")
    expect(messages[0].content[0].type).toBe("text")
  })
})

describe("SessionBridgeManager idle process reaping", () => {
  test("disposes idle agy proc after timeout while preserving session resume state", async () => {
    const { createProc, records } = makeMockProcFactory({
      replyText: () => "ok",
    })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 60,
      minKeptIdleProcesses: 0,
    })
    const model = bridge.createLanguageModel("gemini-4-neon")

    const res = await model.doStream({
      headers: {
        "x-opencode-session-id": "ses_idle_1",
        "x-opencode-request-kind": "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    } as any)
    const reader = res.stream.getReader()
    while (!(await reader.read()).done) {}

    expect(records.length).toBe(1)
    expect(bridge.getState("ses_idle_1").connected).toBe(true)

    await new Promise((r) => setTimeout(r, 150))

    expect(records[0].disposed).toBe(true)
    expect(bridge.getState("ses_idle_1").connected).toBe(false)
    expect(bridge.getState("ses_idle_1").acpSessionId).toBeTruthy()
    await bridge.disposeAll()
  })

  test("never reaps a session while a turn is still active", async () => {
    const { createProc, records } = makeMockProcFactory({ manualResolve: true })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 60,
      minKeptIdleProcesses: 0,
    })
    const model = bridge.createLanguageModel("gemini-4-neon")

    const res = await model.doStream({
      headers: {
        "x-opencode-session-id": "ses_busy_1",
        "x-opencode-request-kind": "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "still working" }] }],
    } as any)
    const reader = res.stream.getReader()
    await reader.read()

    await new Promise((r) => setTimeout(r, 150))

    expect(records[0].disposed).toBe(false)
    expect(bridge.getState("ses_busy_1").busy).toBe(true)

    records[0].emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
    records[0].resolvePrompt?.()
    while (!(await reader.read()).done) {}

    await new Promise((r) => setTimeout(r, 150))
    expect(records[0].disposed).toBe(true)
    await bridge.disposeAll()
  })

  test("keeps the most recent idle process alive by default and reaps older ones", async () => {
    const { createProc, records } = makeMockProcFactory({ replyText: () => "ok" })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 60,
    })
    const model = bridge.createLanguageModel("gemini-4-neon")

    for (const sid of ["ses_keep_old", "ses_keep_new"]) {
      const res = await model.doStream({
        headers: {
          "x-opencode-session-id": sid,
          "x-opencode-request-kind": "primary",
        },
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      } as any)
      const reader = res.stream.getReader()
      while (!(await reader.read()).done) {}
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(records.length).toBe(2)
    await new Promise((r) => setTimeout(r, 150))

    expect(records[0].disposed).toBe(true)
    expect(records[1].disposed).toBe(false)
    expect(bridge.getState("ses_keep_old").connected).toBe(false)
    expect(bridge.getState("ses_keep_new").connected).toBe(true)
    await bridge.disposeAll()
  })
})

describe("SessionBridgeManager lazy authenticate", () => {
  test("skips eager authenticate RPC when session opens directly (avoids duplicate worker)", async () => {
    const { createProc, records } = makeMockProcFactory({ replyText: () => "ok" })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 0,
    })
    const model = bridge.createLanguageModel("gemini-4-neon")

    const res = await model.doStream({
      headers: {
        "x-opencode-session-id": "ses_lazy_auth_1",
        "x-opencode-request-kind": "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    } as any)
    const reader = res.stream.getReader()
    while (!(await reader.read()).done) {}

    expect(records.length).toBe(1)
    expect(records[0].authenticateCalls).toBe(0)
    await bridge.disposeAll()
  })

  test("falls back to authenticate RPC and retries when session open reports unauthenticated", async () => {
    const { createProc, records } = makeMockProcFactory({
      replyText: () => "ok",
      requireAuthBeforeSession: true,
    })
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 0,
    })
    const model = bridge.createLanguageModel("gemini-4-neon")

    const res = await model.doStream({
      headers: {
        "x-opencode-session-id": "ses_lazy_auth_2",
        "x-opencode-request-kind": "primary",
      },
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    } as any)
    const reader = res.stream.getReader()
    while (!(await reader.read()).done) {}

    expect(records.length).toBe(1)
    expect(records[0].authenticateCalls).toBe(1)
    await bridge.disposeAll()
  })
})

describe("mid-turn user steering messages beside tool results", () => {
  test("extractTrailingUserMessages extracts injected user messages, attachments, and unsanitized user text while ignoring empty system-update", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "initial task" }] },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "c1", toolName: "shell", input: { command: "sleep 10" } }],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c1", toolName: "shell", output: { type: "text", value: "done" } }],
      },
      { role: "user", content: [{ type: "text", text: "<system-update>\n\n</system-update>" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Keep session_move untouched and inspect attachments" },
          { type: "file", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) } as any,
          { type: "file", mediaType: "text/csv", filename: "data.csv", data: new Uint8Array([4]) } as any,
        ],
      },
    ]
    const extracted = extractTrailingUserMessages(prompt)
    expect(extracted.assistantIndex).toBe(1)
    expect(extracted.messages).toEqual([
      "Keep session_move untouched and inspect attachments\n[attached image: image/png]\n[attached file: data.csv (text/csv)]",
    ])
  })

  test("forwards injected user steering message into waiting MCP tool result and deduplicates across batches", async () => {
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      idleProcessTimeoutMs: 0,
      mcpRelayOptions: { enableNamespaceProxy: false },
    })
    const model = bridge.createLanguageModel("gemini-4-neon")
    const sessionID = "ses_steering_test"
    const s = (bridge as any).getOrCreateSession(sessionID)

    const resolvedPayloads: Array<{ callId: string; text: string }> = []
    const turn: any = {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Set<string>(),
      relayedUpdateIds: new Set<string>(),
      pendingMcpCalls: new Map<string, any>(),
      dispatchedCallIds: new Set<string>(["c1"]),
      promptSettled: false,
    }
    turn.pendingMcpCalls.set("c1", {
      toolCallId: "c1",
      mcpName: "shell",
      openCodeToolName: "shell",
      args: {},
      emittedToOpenCode: true,
      resolved: false,
      resolve: (res: any) => {
        resolvedPayloads.push({ callId: "c1", text: res.content[0].text })
        // Keep turn open for second batch under the same assistantIndex
        turn.dispatchedCallIds.add("c2")
        turn.pendingMcpCalls.set("c2", {
          toolCallId: "c2",
          mcpName: "read",
          openCodeToolName: "read",
          args: {},
          emittedToOpenCode: true,
          resolved: false,
          resolve: (res2: any) => {
            resolvedPayloads.push({ callId: "c2", text: res2.content[0].text })
            turn.promptSettled = true
          },
        })
      },
    })
    s.activeTurn = turn

    const basePrompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "run command" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "shell", input: {} },
          { type: "tool-call", toolCallId: "c2", toolName: "read", input: {} },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c1", toolName: "shell", output: { type: "text", value: "cmd output" } }],
      },
      { role: "user", content: [{ type: "text", text: "Actually change plan to X" }] },
    ]

    // Batch 1: resolves c1 and prepends steering message before tool output
    const res1 = await model.doStream({
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      prompt: basePrompt,
    } as any)
    expect(res1.stream).toBeDefined()

    expect(resolvedPayloads.length).toBe(1)
    expect(resolvedPayloads[0].callId).toBe("c1")
    expect(resolvedPayloads[0].text).toContain("<user_steering_message>")
    expect(resolvedPayloads[0].text).toContain("Actually change plan to X")
    expect(resolvedPayloads[0].text.indexOf("<user_steering_message>")).toBeLessThan(
      resolvedPayloads[0].text.indexOf("cmd output"),
    )

    // Simulate stream 1 closing at tool-calls boundary before OpenCode opens stream 2
    turn.controller = undefined
    turn.controllerCleanup = undefined

    // Batch 2 under same assistantIndex with same steering message + a second new steering message:
    // must NOT duplicate the first, MUST deliver only the second
    const prompt2: LanguageModelV3Prompt = [
      ...basePrompt,
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "c2", toolName: "read", output: { type: "text", value: "file content" } }],
      },
      { role: "user", content: [{ type: "text", text: "Also skip tests" }] },
    ]
    const res2 = await model.doStream({
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      prompt: prompt2,
    } as any)
    const reader2 = res2.stream.getReader()
    while (!(await reader2.read()).done) {}

    expect(resolvedPayloads.length).toBe(2)
    expect(resolvedPayloads[1].callId).toBe("c2")
    expect(resolvedPayloads[1].text).not.toContain("Actually change plan to X")
    expect(resolvedPayloads[1].text).toContain("Also skip tests")
    expect(resolvedPayloads[1].text).toContain("file content")

    await bridge.disposeAll()
  })

  // Red if unmatched dispatchedCallIds get fake "no output", steering attaches to non-last call,
  // duplicate steering at a new position is dropped, or assistantIndex resets are ignored.
  test("preserves unmatched parallel tool calls, attaches steering only to last resolved call, and handles repeated/edited steering", async () => {
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      idleProcessTimeoutMs: 0,
      mcpRelayOptions: { enableNamespaceProxy: false },
    })
    const model = bridge.createLanguageModel("gemini-4-neon")
    const sessionID = "ses_parallel_steering"
    const s = (bridge as any).getOrCreateSession(sessionID)

    const resolvedPayloads: Array<{ callId: string; text: string }> = []
    const makePending = (id: string) => ({
      toolCallId: id,
      mcpName: "shell",
      openCodeToolName: "shell",
      args: {},
      emittedToOpenCode: true,
      resolved: false,
      resolve: (res: any) => resolvedPayloads.push({ callId: id, text: res.content[0].text }),
    })

    const turn: any = {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Set<string>(),
      relayedUpdateIds: new Set<string>(),
      pendingMcpCalls: new Map<string, any>([
        ["c1", makePending("c1")],
        ["c2", makePending("c2")],
        ["c3", makePending("c3")],
      ]),
      dispatchedCallIds: new Set<string>(["c1", "c2", "c3"]),
      promptSettled: false,
    }
    s.activeTurn = turn

    // Batch 1: arrives with ONLY c1+c2 (c3 still running!) -> c3 MUST remain pending; steering ONLY on c2 (last resolved)
    const prompt1: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "shell", input: {} },
          { type: "tool-call", toolCallId: "c2", toolName: "shell", input: {} },
          { type: "tool-call", toolCallId: "c3", toolName: "shell", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "shell", output: { type: "text", value: "out1" } },
          { type: "tool-result", toolCallId: "c2", toolName: "shell", output: { type: "text", value: "out2" } },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Steer A" }] },
    ]
    await model.doStream({
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      prompt: prompt1,
    } as any)
    turn.controller = undefined
    turn.controllerCleanup = undefined

    expect(resolvedPayloads.map((p) => p.callId)).toEqual(["c1", "c2"])
    expect(resolvedPayloads[0].text).toBe("out1")
    expect(resolvedPayloads[1].text).toContain("Steer A")
    expect(turn.dispatchedCallIds.has("c3")).toBe(true)
    expect(turn.pendingMcpCalls.has("c3")).toBe(true)

    // Batch 2: c3 finishes with same assistantIndex, same first message, plus a repeated identical steering message -> MUST deliver the new repeated entry
    const prompt2: LanguageModelV3Prompt = [
      ...prompt1,
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c3", toolName: "shell", output: { type: "text", value: "out3" } },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Steer A" }] },
    ]
    await model.doStream({
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      prompt: prompt2,
    } as any)
    turn.controller = undefined
    turn.controllerCleanup = undefined

    expect(resolvedPayloads.length).toBe(3)
    expect(resolvedPayloads[2].text).toContain("Steer A")
    expect(resolvedPayloads[2].text).toContain("out3")

    // Batch 3: in-place edit at index 1 under same assistantIndex (["Steer A","Steer A"] -> ["Steer A","Steer C"]) -> MUST deliver only "Steer C"
    turn.dispatchedCallIds.add("c3b")
    turn.pendingMcpCalls.set("c3b", makePending("c3b"))
    const prompt2b: LanguageModelV3Prompt = [
      ...prompt1,
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c3b", toolName: "shell", output: { type: "text", value: "out3b" } },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Steer C" }] },
    ]
    await model.doStream({
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      prompt: prompt2b,
    } as any)
    turn.controller = undefined
    turn.controllerCleanup = undefined
    expect(resolvedPayloads.length).toBe(4)
    expect(resolvedPayloads[3].text).toContain("Steer C")
    expect(resolvedPayloads[3].text).not.toContain("Steer A")

    // Batch 4: new assistantIndex with a fresh tool call c4 and user steering repeating "Steer A" -> MUST deliver
    turn.dispatchedCallIds.add("c4")
    turn.pendingMcpCalls.set("c4", makePending("c4"))
    turn.promptSettled = false
    const prompt3: LanguageModelV3Prompt = [
      ...prompt2b,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c4", toolName: "shell", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c4", toolName: "shell", output: { type: "text", value: "out4" } }] },
      { role: "user", content: [{ type: "text", text: "Steer A" }] },
    ]
    const res3 = await model.doStream({
      headers: { "x-opencode-session-id": sessionID, "x-opencode-request-kind": "primary" },
      prompt: prompt3,
    } as any)
    turn.promptSettled = true
    ;(bridge as any).finalizeTurnStop(s, turn)
    const r3 = res3.stream.getReader()
    while (!(await r3.read()).done) {}

    expect(resolvedPayloads.length).toBe(5)
    expect(resolvedPayloads[4].text).toContain("Steer A")
    await bridge.disposeAll()
  })
})

describe("workspace instructions delivery, session lifecycle, terminal tool_call, and relay auth", () => {
  // Red if workspace_instructions are not delivered on fresh start, not re-sent on change,
  // lost after a failed prompt, if setCodeMode tears down a live session, if stale acpSessionId
  // updates leak into the active turn, or if forgetSession leaves disposed/stored state behind.
  test("delivers <workspace_instructions>, filters stale sid updates, keeps live session on setCodeMode, and cleans up in forgetSession", async () => {
    let failFirst = true
    let disposedCount = 0
    const seenPrompts: string[] = []
    const createProc = (opts: AcpProcessOptions) => {
      const fake: any = {
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp_instr_1" }),
        loadSession: async () => ({ sessionId: "acp_instr_1" }),
        setModel: async () => ({}),
        setMode: async () => ({}),
        prompt: async (_sid: string, blocks: AcpContentBlock[]) => {
          seenPrompts.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n"))
          if (failFirst) {
            failFirst = false
            throw new Error("transient failure")
          }
          // Emit one update for a stale session id (must be ignored) and one for active id
          opts.onUpdate?.("acp_stale_other", {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "LEAKED_STALE" },
          } as any)
          opts.onUpdate?.("acp_instr_1", {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          } as any)
          return { stopReason: "end_turn" }
        },
        notifyCancel: () => {},
        closeSession: async () => {},
        killImmediate: () => { fake.isClosed = true },
        dispose: async () => {
          disposedCount++
          fake.isClosed = true
        },
      }
      return fake
    }

    const fakeCtx = makeFakeCtx()
    const bridge = new SessionBridgeManager(fakeCtx, "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 0,
      mcpRelayOptions: { enableNamespaceProxy: false },
    })
    const model = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses_instr_lifecycle"
    bridge.updateContextSnapshot(sid, { systemText: "Rule V1", agent: "build", tools: [] })

    const runTurn = async (text: string) => {
      const res = await model.doStream({
        headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
      } as any)
      const reader = res.stream.getReader()
      let out = ""
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (chunk.value.type === "text-delta") out += chunk.value.delta
      }
      return out
    }

    // Turn 1 fails -> lastInstructionsSent MUST NOT be committed
    await runTurn("first")
    // Turn 2 succeeds -> MUST include Rule V1 and ignore LEAKED_STALE from stale sid
    const reply2 = await runTurn("second")
    expect(reply2).toBe("ok")
    // Turn 3 with same Rule V1 -> MUST NOT repeat
    await runTurn("third")
    // Turn 4 with updated Rule V2 -> MUST re-send Rule V2
    bridge.updateContextSnapshot(sid, { systemText: "Rule V2", agent: "build", tools: [] })
    await runTurn("fourth")

    expect(seenPrompts.length).toBe(4)
    expect(seenPrompts[0]).toContain("<workspace_instructions>\nRule V1")
    expect(seenPrompts[1]).toContain("<workspace_instructions>\nRule V1")
    expect(seenPrompts[2]).not.toContain("<workspace_instructions>")
    expect(seenPrompts[3]).toContain("<workspace_instructions>\nRule V2")

    // setCodeMode no-op must NOT tear down the live session
    expect(bridge.getState(sid).connected).toBe(true)
    await bridge.setCodeMode(sid, false)
    expect(bridge.getState(sid).connected).toBe(true)

    // forgetSession disposes proc, clears persisted storage, and removes session from map
    expect(bridge.hasSession(sid)).toBe(true)
    expect(fakeCtx.store.size).toBeGreaterThan(0)
    await bridge.forgetSession(sid)
    expect(bridge.hasSession(sid)).toBe(false)
    expect(disposedCount).toBe(1)
    expect(fakeCtx.store.size).toBe(0)

    await bridge.disposeAll()
  })

  // Red if any terminal status on initial tool_call leaves callId stuck in activeNativeTools or drops isError
  test("initial tool_call with any terminal status clears activeNativeTools and sets isError accurately", () => {
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      idleProcessTimeoutMs: 0,
      mcpRelayOptions: { enableNamespaceProxy: false },
    })
    const s = (bridge as any).getOrCreateSession("ses_term_tc")
    const cases: Array<{ status: string; expectError: boolean }> = [
      { status: "completed", expectError: false },
      { status: "failed", expectError: true },
      { status: "error", expectError: true },
      { status: "cancelled", expectError: true },
    ]
    for (const tc of cases) {
      const turn: any = {
        bufferedParts: [],
        partSeq: 0,
        activeNativeTools: new Set<string>(),
        relayedUpdateIds: new Set<string>(),
        pendingMcpCalls: new Map(),
        dispatchedCallIds: new Set<string>(),
        promptSettled: false,
      }
      s.activeTurn = turn
      ;(bridge as any).handleAcpUpdate(s, {
        sessionUpdate: "tool_call",
        toolCallId: `nat_${tc.status}`,
        name: "search",
        status: tc.status,
        rawInput: { q: "x" },
      })
      expect(turn.activeNativeTools.size).toBe(0)
      const resultPart = turn.bufferedParts.find((p: any) => p.type === "tool-result")
      expect(resultPart).toBeDefined()
      expect(resultPart.isError).toBe(tc.expectError)
    }
  })

  // Red if McpRelayServer skips Bearer auth check or mishandles exact maxBodyBytes boundary
  test("McpRelayServer enforces Bearer token authorization and exact maxBodyBytes boundary", async () => {
    const exactOkBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    const relay = new McpRelayServer(
      {
        getTools: () => [{ name: "ping", description: "p", inputSchema: { type: "object", properties: {} } }],
        callTool: async () => ({ content: [{ type: "text", text: "pong" }] }),
      },
      { maxBodyBytes: Buffer.byteLength(exactOkBody), enableNamespaceProxy: false },
    )
    await relay.start()
    try {
      const url = relay.urlForSession("ses_auth")

      const noAuth = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: exactOkBody })
      expect(noAuth.status).toBe(401)

      const badAuth = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
        body: exactOkBody,
      })
      expect(badAuth.status).toBe(401)

      // Exact boundary (maxBodyBytes) -> 200
      const goodAuth = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${relay.token}` },
        body: exactOkBody,
      })
      expect(goodAuth.status).toBe(200)
      const json: any = await goodAuth.json()
      expect(json.result.tools[0].name).toBe("ping")

      // maxBodyBytes + 1 -> 413
      const overByOne = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${relay.token}` },
        body: `${exactOkBody} `,
      })
      expect(overByOne.status).toBe(413)
    } finally {
      await relay.stop()
    }
  })

  // Red if AcpProcess.dispose() skips waiting on exitPromise after killImmediate() or fails to SIGKILL SIGTERM-ignoring child within 500ms escalation
  test.skipIf(process.platform === "win32")(
    "AcpProcess.dispose waits for SIGKILL escalation on a SIGTERM-ignoring process",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "acp-kill-test-"))
      const script = join(dir, "stub-agy.sh")
      writeFileSync(script, "#!/bin/sh\ntrap '' TERM\nsleep 60\n", "utf8")
      chmodSync(script, 0o755)
      try {
        const proc = new AcpProcess({ cwd: dir, binaryPath: script })
        const pid = (proc as any).proc.pid as number
        const t0 = Date.now()
        proc.killImmediate()
        await proc.dispose()
        const elapsed = Date.now() - t0
        expect(elapsed).toBeGreaterThanOrEqual(400)
        expect(elapsed).toBeLessThan(2_500)
        expect(proc.isClosed).toBe(true)
        expect((proc as any).exited).toBe(true)
        expect(() => process.kill(pid, 0)).toThrow()
        // Second dispose returns immediately
        const t1 = Date.now()
        await proc.dispose()
        expect(Date.now() - t1).toBeLessThan(100)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  // Red if default enableNamespaceProxy flips to false when options are omitted
  test("McpRelayServer enables namespace proxy by default", () => {
    const relay = new McpRelayServer({
      getTools: () => [],
      callTool: async () => ({ content: [{ type: "text", text: "" }] }),
    })
    expect((relay as any).enableNamespaceProxy).toBe(true)
  })

  // Red if fileDataToBase64 rejects multi-parameter or parameterless data: URLs or accepts empty payloads
  test("buildThinAcpPromptBlocks parses data URLs with extra parameters or empty mime", () => {
    const cases: Array<{ label: string; data: string; expectImage: boolean; expectedData?: string }> = [
      { label: "with charset param", data: "data:image/png;charset=utf-8;base64,YWJj", expectImage: true, expectedData: "YWJj" },
      { label: "empty mime", data: "data:;base64,ZGVm", expectImage: true, expectedData: "ZGVm" },
      { label: "plain data URL", data: "data:image/png;base64,MTIz", expectImage: true, expectedData: "MTIz" },
      { label: "empty payload after header", data: "data:image/png;base64,", expectImage: false },
    ]
    for (const c of cases) {
      const blocks = buildThinAcpPromptBlocks([
        {
          role: "user",
          content: [{ type: "file", mediaType: "image/png", data: c.data }],
        },
      ] as LanguageModelV3Prompt)
      const img = blocks.find((b) => b.type === "image")
      if (c.expectImage) {
        expect(img, c.label).toBeDefined()
        expect((img as any).data, c.label).toBe(c.expectedData)
      } else {
        expect(img, c.label).toBeUndefined()
      }
    }
  })

  // Red if aborted MCP call removes dispatchedCallId, if prompt error during tool-result wait drops activeTurn or duplicates error,
  // or if recreating a proc after idle-reap skips setModel when resumeSession succeeds and s.lastModelId already matches.
  test("handles MCP abort cleanly, delivers prompt error once on tool continuation, and re-applies setModel on recreated proc", async () => {
    let setModelCalls = 0
    let newSessionCalls = 0
    let resumeCalls = 0
    let procSeq = 0
    let failNextPrompt = false
    let rejectPrompt: ((err: Error) => void) | undefined
    let bridgeRef: SessionBridgeManager | undefined
    const createProc = (opts: AcpProcessOptions) => {
      const id = ++procSeq
      const fake: any = {
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => {
          newSessionCalls++
          return { sessionId: `acp_m_${id}` }
        },
        // Succeed on resumeSession with sessionId so recreated proc exercises appliedModelByProc (freshSession === false)
        resumeSession: async (req: { sessionId: string }) => {
          resumeCalls++
          return { sessionId: req.sessionId }
        },
        setModel: async () => {
          setModelCalls++
          return {}
        },
        setMode: async () => ({}),
        prompt: async (sid: string) => {
          if (failNextPrompt) {
            failNextPrompt = false
            // Trigger an incoming MCP call so the turn flushes a tool-call and detaches its stream controller
            void (bridgeRef as any).handleIncomingMcpCall(
              "ses_final_regressions",
              "shell",
              { command: "echo mid" },
              new AbortController().signal,
            )
            return await new Promise((_resolve, reject) => {
              rejectPrompt = reject
            })
          }
          opts.onUpdate?.(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: `reply-${id}` },
          } as any)
          return { stopReason: "end_turn" }
        },
        notifyCancel: () => {},
        closeSession: async () => {},
        killImmediate: () => { fake.isClosed = true },
        dispose: async () => { fake.isClosed = true },
      }
      return fake
    }

    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      createProc,
      idleProcessTimeoutMs: 0,
      mcpRelayOptions: { enableNamespaceProxy: false },
    })
    bridgeRef = bridge
    const model = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses_final_regressions"

    // 1. Re-apply setModel after proc is disposed/recreated even when resumeSession succeeds and s.lastModelId matches
    const r1 = await model.doStream({
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "turn 1" }] }],
    } as any)
    for (const reader = r1.stream.getReader(); !(await reader.read()).done; ) {}
    expect(newSessionCalls).toBe(1)
    expect(resumeCalls).toBe(0)
    expect(setModelCalls).toBe(1)

    // Simulate idle reap disposing proc while keeping s.lastModelId and acpSessionId intact
    const s = (bridge as any).getOrCreateSession(sid)
    s.proc.isClosed = true
    s.proc = undefined
    const r2 = await model.doStream({
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "turn 2" }] }],
    } as any)
    for (const reader = r2.stream.getReader(); !(await reader.read()).done; ) {}
    expect(newSessionCalls).toBe(1)
    expect(resumeCalls).toBe(1)
    expect(setModelCalls).toBe(2)

    // Turn 3 on the same live proc with the same model must NOT call setModel again
    const r3 = await model.doStream({
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "turn 3" }] }],
    } as any)
    for (const reader = r3.stream.getReader(); !(await reader.read()).done; ) {}
    expect(newSessionCalls).toBe(1)
    expect(resumeCalls).toBe(1)
    expect(setModelCalls).toBe(2)

    // 2. Aborting HTTP MCP call keeps dispatchedCallId so continuation doStream settles cleanly
    const ac = new AbortController()
    const turnAbort: any = {
      bufferedParts: [],
      partSeq: 0,
      activeNativeTools: new Set<string>(),
      relayedUpdateIds: new Set<string>(),
      pendingMcpCalls: new Map(),
      dispatchedCallIds: new Set<string>(),
      promptSettled: false,
    }
    s.activeTurn = turnAbort
    const callPromise = (bridge as any).handleIncomingMcpCall(sid, "shell", { command: "echo hi" }, ac.signal)
    const callId = [...turnAbort.pendingMcpCalls.keys()][0]
    turnAbort.dispatchedCallIds.add(callId)
    ac.abort()
    const abortedRes = await callPromise
    expect(abortedRes.isError).toBe(true)
    expect(turnAbort.pendingMcpCalls.size).toBe(0)
    expect(turnAbort.dispatchedCallIds.has(callId)).toBe(true)
    s.activeTurn = undefined

    // 3. Real proc.prompt rejection while awaitingToolResult keeps activeTurn and delivers error exactly ONCE
    failNextPrompt = true
    const rTool = await model.doStream({
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
      prompt: [{ role: "user", content: [{ type: "text", text: "run tool" }] }],
    } as any)
    const toolTurnParts: any[] = []
    for (const reader = rTool.stream.getReader(); ; ) {
      const chunk = await reader.read()
      if (chunk.done) break
      toolTurnParts.push(chunk.value)
    }
    const toolCallPart = toolTurnParts.find((p) => p.type === "tool-call")
    expect(toolCallPart).toBeDefined()
    expect(s.activeTurn).toBeDefined()
    expect(s.activeTurn.controller).toBeUndefined()
    expect(s.activeTurn.dispatchedCallIds.has(toolCallPart.toolCallId)).toBe(true)

    // Reject the in-flight proc.prompt while OpenCode is executing the tool (awaitingToolResult === true)
    rejectPrompt!(new Error("prompt failed mid-tool"))
    await new Promise((r) => setTimeout(r, 10))
    expect(s.activeTurn).toBeDefined()
    expect(s.activeTurn.promptSettled).toBe(true)
    expect(s.activeTurn.bufferedParts.filter((p: any) => p.type === "error")).toHaveLength(0)

    const rErr = await model.doStream({
      headers: { "x-opencode-session-id": sid, "x-opencode-request-kind": "primary" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "run tool" }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: toolCallPart.toolCallId, toolName: "shell", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: toolCallPart.toolCallId, toolName: "shell", output: { type: "text", value: "ok" } }] },
      ],
    } as any)
    const parts: any[] = []
    for (const reader = rErr.stream.getReader(); ; ) {
      const chunk = await reader.read()
      if (chunk.done) break
      parts.push(chunk.value)
    }
    const errorParts = parts.filter((p) => p.type === "error")
    expect(errorParts).toHaveLength(1)
    expect(String(errorParts[0].error?.message ?? errorParts[0].error)).toContain("prompt failed mid-tool")
    expect(s.activeTurn).toBeUndefined()

    await bridge.disposeAll()
  })
})
