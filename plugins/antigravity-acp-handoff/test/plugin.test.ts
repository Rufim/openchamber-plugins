import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { AcpContentBlock, AcpProcessOptions, AcpSessionUpdate } from "../src/acp-client.js"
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

function makeFakeCtx() {
  const store = new Map<string, unknown>()
  return {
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
  test("extractTrailingUserMessages extracts injected user messages after last assistant and ignores empty system-update", () => {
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
      { role: "user", content: [{ type: "text", text: "Stop and check file B instead" }] },
    ]
    const extracted = extractTrailingUserMessages(prompt)
    expect(extracted.assistantIndex).toBe(1)
    expect(extracted.messages).toEqual(["Stop and check file B instead"])
  })

  test("forwards injected user steering message into waiting MCP tool result and deduplicates across batches", async () => {
    const bridge = new SessionBridgeManager(makeFakeCtx(), "/tmp", undefined, {
      idleProcessTimeoutMs: 0,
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
})
