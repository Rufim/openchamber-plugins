import { Effect } from "effect";
import { AcpProcess, AgyNotFoundError, FALLBACK_MODELS, buildModelCatalog, discoverAcpModels, resolveAcpModelTarget } from "./acp-client.js";
import { ACP_PROVIDER_ID, API_ERROR_ABORT_PATTERN, STREAM_API_ERROR_ABORT_PATTERN, STREAM_TRANSIENT_ERROR_PATTERN, buildAuxiliaryAcpPromptBlocks, buildTextOnlyHandoffPromptBlocks, buildThinAcpPromptBlocks, extractToolResultsFromPrompt, extractTrailingUserMessages, hasUnseenNonAcpAssistantHistory, isSyntheticRestartAfterError, synthesizeTitleFromPrompt } from "./history-sanitizer.js";
import { McpRelayServer } from "./mcp-relay.js";
class PluginDisposedError extends Error {
    constructor(){
        super("Antigravity ACP plugin instance was disposed");
        this.name = "PluginDisposedError";
    }
}
class StaleAcpStartError extends Error {
    constructor(){
        super("ACP session start superseded by a mode change; retrying");
        this.name = "StaleAcpStartError";
    }
}
const NATIVE_SHADOWED_TOOLS = new Set([
    "read",
    "write",
    "edit",
    "multiedit",
    "apply_patch",
    "bash",
    "shell",
    "grep",
    "glob",
    "ls",
    "list"
]);
const STORAGE_KEY_PREFIX = "antigravity-acp:session:";
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown";
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1";
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_IDLE_WARMED_SESSIONS = 1;
const DEFAULT_IDLE_PROCESS_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_MIN_KEPT_IDLE_PROCESSES = 1;
function shouldEagerAuthenticate(env = process.env) {
    return Boolean(env.GEMINI_API_KEY?.trim() || env.ANTIGRAVITY_ACP_AUTH_METHOD?.trim());
}
function isAcpAuthRequiredError(err) {
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return /auth(?:entication|orization)?\s+required|unauthenticated|not\s+(?:logged\s+in|signed\s+in|authenticated)|login\s+required|must\s+authenticate|please\s+authenticate/i.test(msg);
}
function resolveIdleProcessTimeoutMs(override) {
    if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
        return override;
    }
    const raw = process.env.ANTIGRAVITY_ACP_IDLE_TIMEOUT_MS?.trim();
    if (raw !== undefined && raw !== "") {
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return DEFAULT_IDLE_PROCESS_TIMEOUT_MS;
}
const COOLDOWN_BUCKETS = [
    "global",
    "claude-gpt",
    "gemini",
    "other"
];
const SETTLING_PROMPT_TIMEOUT_MS = 2000;
export function quotaBucketForModel(modelID) {
    const id = (modelID ?? "").toLowerCase();
    if (id.includes("claude") || id.includes("gpt")) return "claude-gpt";
    if (id.includes("gemini") || id.includes("orchestrator")) return "gemini";
    return "other";
}
function isGlobalBreakerError(message) {
    return /\(code 403\)|PERMISSION_DENIED/i.test(message);
}
let sharedCatalog;
let sharedCatalogUpdatedAt = 0;
let sharedDiscoveryPromise;
const LIVE_BRIDGES_GLOBAL_KEY = "__antigravityAcpLiveBridges";
function getLiveBridgeMap() {
    const g = globalThis;
    if (!(g[LIVE_BRIDGES_GLOBAL_KEY] instanceof Map)) {
        g[LIVE_BRIDGES_GLOBAL_KEY] = new Map();
    }
    return g[LIVE_BRIDGES_GLOBAL_KEY];
}
export function resetSharedCatalogForTests() {
    sharedCatalog = undefined;
    sharedCatalogUpdatedAt = 0;
    sharedDiscoveryPromise = undefined;
}
function isValidCatalog(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return false;
    return raw.every((item)=>item && typeof item === "object" && typeof item.id === "string" && typeof item.name === "string" && typeof item.defaultAcpModelId === "string" && Array.isArray(item.variants));
}
function normalizeCatalog(models) {
    return models.map((m)=>({
            ...m,
            family: m.family || m.id
        }));
}
function catalogSignature(models) {
    return JSON.stringify(models.map((m)=>[
            m.id,
            m.name,
            m.family,
            m.defaultAcpModelId,
            m.variants
        ]));
}
export function zeroUsage(raw, lastContextUsed) {
    const validContextUsed = typeof lastContextUsed === "number" && Number.isFinite(lastContextUsed) && lastContextUsed > 0 ? Math.round(lastContextUsed) : undefined;
    if (!raw) {
        if (validContextUsed !== undefined) {
            return {
                inputTokens: {
                    total: validContextUsed,
                    noCache: validContextUsed,
                    cacheRead: 0,
                    cacheWrite: 0
                },
                outputTokens: {
                    total: 0,
                    text: 0,
                    reasoning: 0
                }
            };
        }
        return {
            inputTokens: {
                total: undefined,
                noCache: undefined,
                cacheRead: undefined,
                cacheWrite: undefined
            },
            outputTokens: {
                total: undefined,
                text: undefined,
                reasoning: undefined
            }
        };
    }
    const rawInput = raw.inputTokens;
    const cacheRead = Math.max(0, raw.cachedReadTokens ?? 0);
    const cacheWrite = Math.max(0, raw.cachedWriteTokens ?? 0);
    const outputTotal = Math.max(0, raw.outputTokens ?? 0);
    const reasoning = Math.max(0, raw.thoughtTokens ?? 0);
    let inNoCache;
    let inTotal;
    if (rawInput !== undefined) {
        const safeInput = Math.max(0, rawInput);
        const sumExclusive = safeInput + cacheRead + cacheWrite + outputTotal;
        const sumInclusive = safeInput + outputTotal;
        const exclusiveMatches = raw.totalTokens === undefined ? safeInput < cacheRead + cacheWrite || cacheRead === 0 : Math.abs(sumExclusive - raw.totalTokens) <= Math.abs(sumInclusive - raw.totalTokens);
        if (exclusiveMatches) {
            inNoCache = safeInput;
            inTotal = inNoCache + cacheRead + cacheWrite;
        } else {
            inTotal = safeInput;
            inNoCache = Math.max(0, inTotal - cacheRead - cacheWrite);
        }
    } else {
        inNoCache = 0;
        inTotal = cacheRead + cacheWrite;
    }
    let inCacheRead = cacheRead;
    let inCacheWrite = cacheWrite;
    let outReasoning = reasoning;
    let outText = Math.max(0, outputTotal - outReasoning);
    let outTotal = outText + outReasoning;
    const cumulativeTotal = inTotal + outTotal;
    if (validContextUsed !== undefined && cumulativeTotal > validContextUsed && cumulativeTotal > 0) {
        const scale = validContextUsed / cumulativeTotal;
        inCacheRead = Math.round(inCacheRead * scale);
        inCacheWrite = Math.round(inCacheWrite * scale);
        outReasoning = Math.round(outReasoning * scale);
        outText = Math.round(outText * scale);
        outTotal = outText + outReasoning;
        inNoCache = Math.max(0, validContextUsed - inCacheRead - inCacheWrite - outTotal);
        inTotal = inNoCache + inCacheRead + inCacheWrite;
    } else if (validContextUsed !== undefined && cumulativeTotal === 0) {
        inNoCache = validContextUsed;
        inTotal = validContextUsed;
    }
    return {
        inputTokens: {
            total: inTotal,
            noCache: inNoCache,
            cacheRead: inCacheRead,
            cacheWrite: inCacheWrite
        },
        outputTokens: {
            total: outTotal,
            text: outText,
            reasoning: outReasoning
        }
    };
}
function sanitizeMcpToolName(name, used) {
    let base = name.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!base) base = "tool";
    let candidate = base;
    let n = 2;
    while(used.has(candidate)){
        candidate = `${base}_${n++}`;
    }
    used.add(candidate);
    return candidate;
}
const FALLBACK_CODEMODE_HINT = "Code Mode also exposes host tools such as session rename (tools.opencode.session.rename), OpenChamber session/project/worktree/wait actions (tools.openchamber), browser actions, and MCP resources. Call `search(\"\")` inside execute to list all available tools and their exact signatures.";
function buildDescriptors(tools, includeNativeShadowed, codeModeCatalog = "") {
    const used = new Set();
    const mcpSafeToOriginal = new Map();
    const mcpDescriptors = [];
    for (const [toolName, info] of Object.entries(tools)){
        if (toolName === ACP_PROVIDER_ID) continue;
        if (!includeNativeShadowed && NATIVE_SHADOWED_TOOLS.has(toolName)) continue;
        const safeName = sanitizeMcpToolName(toolName, used);
        mcpSafeToOriginal.set(safeName, toolName);
        let description = info.description || `OpenCode tool: ${toolName}`;
        if (toolName === "execute") {
            const catalogBlock = codeModeCatalog.trim() ? `\n\nCode Mode catalog (use search(\"\") inside execute for full signatures):\n${codeModeCatalog.trim()}` : `\n\n${FALLBACK_CODEMODE_HINT}`;
            description = `${description}${catalogBlock}`;
        }
        mcpDescriptors.push({
            name: safeName,
            description,
            inputSchema: info.input
        });
    }
    return {
        mcpDescriptors,
        mcpSafeToOriginal
    };
}
function extractToolContentText(update) {
    if (update.rawOutput !== undefined) return update.rawOutput;
    if (Array.isArray(update.content)) {
        const texts = [];
        for (const block of update.content){
            if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
            else if (block?.content?.type === "text" && typeof block.content.text === "string") {
                texts.push(block.content.text);
            } else {
                texts.push(JSON.stringify(block));
            }
        }
        if (texts.length > 0) return texts.join("\n");
    }
    return {
        status: update.status ?? "completed",
        title: update.title
    };
}
export class SessionBridgeManager {
    ctx;
    defaultCwd;
    mcpRelay;
    sessions = new Map();
    catalog = FALLBACK_MODELS;
    onStateChanged;
    onCatalogChanged;
    discoverModelsFn;
    createProcFn;
    cooldownsByBucket = new Map();
    cooldownLoadPromise;
    disposed = false;
    activeProcs = new Set();
    intentionallyDisposed = new WeakSet();
    appliedModelByProc = new WeakMap();
    warmSpare;
    warmSpareLock;
    warmedIdleSessions = [];
    idleProcessTimeoutMs;
    minKeptIdleProcesses;
    idleSweepTimer;
    idleSweepRunning = false;
    constructor(ctx, defaultCwd, onStateChanged, options){
        this.ctx = ctx;
        this.defaultCwd = defaultCwd;
        this.onStateChanged = onStateChanged;
        this.onCatalogChanged = options?.onCatalogChanged;
        this.discoverModelsFn = options?.discoverModels ?? ((cwd)=>discoverAcpModels(cwd));
        this.createProcFn = options?.createProc ?? ((opts)=>new AcpProcess(opts));
        this.idleProcessTimeoutMs = resolveIdleProcessTimeoutMs(options?.idleProcessTimeoutMs);
        const minKept = options?.minKeptIdleProcesses;
        this.minKeptIdleProcesses = typeof minKept === "number" && Number.isFinite(minKept) && minKept >= 0 ? Math.floor(minKept) : DEFAULT_MIN_KEPT_IDLE_PROCESSES;
        if (this.idleProcessTimeoutMs > 0) {
            const intervalMs = Math.min(60_000, Math.max(25, Math.floor(this.idleProcessTimeoutMs / 2)));
            this.idleSweepTimer = setInterval(()=>{
                void this.reapIdleProcesses().catch(()=>{});
            }, intervalMs);
            this.idleSweepTimer.unref?.();
        }
        if (sharedCatalog && sharedCatalog.length > 0) {
            this.catalog = sharedCatalog;
        }
        this.mcpRelay = new McpRelayServer({
            getTools: (sessionID)=>{
                const s = this.sessions.get(sessionID);
                return s?.contextSnapshot?.mcpDescriptors ?? [];
            },
            callTool: (sessionID, toolName, args, signal)=>this.handleIncomingMcpCall(sessionID, toolName, args, signal)
        }, options?.mcpRelayOptions);
        getLiveBridgeMap().set(this.defaultCwd, this);
    }
    async start() {
        for (const s of this.sessions.values()){
            if (s.codeModeEnabled) {
                await this.mcpRelay.start();
                return;
            }
        }
    }
    getModels() {
        return this.catalog;
    }
    async loadCachedModels() {
        if (sharedCatalog && sharedCatalog.length > 0) {
            const prevSig = catalogSignature(this.catalog);
            this.catalog = sharedCatalog;
            return {
                stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
                changed: prevSig !== catalogSignature(sharedCatalog)
            };
        }
        try {
            const raw = await Effect.runPromise(this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY));
            if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
                const normalized = normalizeCatalog(raw.models);
                const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0;
                const prevSig = catalogSignature(this.catalog);
                sharedCatalog = normalized;
                sharedCatalogUpdatedAt = updatedAt;
                this.catalog = normalized;
                return {
                    stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS,
                    changed: prevSig !== catalogSignature(normalized)
                };
            }
        } catch  {}
        return {
            stale: true,
            changed: false
        };
    }
    async persistCatalog(models, updatedAt) {
        try {
            await Effect.runPromise(this.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
                version: 1,
                updatedAt,
                models: models
            }));
        } catch  {}
    }
    async refreshModels(options) {
        if (!options?.force && sharedCatalog && sharedCatalog.length > 0 && Date.now() - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS) {
            const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog);
            this.catalog = sharedCatalog;
            return {
                models: this.catalog,
                changed
            };
        }
        if (!sharedDiscoveryPromise) {
            sharedDiscoveryPromise = (async ()=>{
                const discovered = await this.discoverModelsFn(this.defaultCwd);
                const normalized = normalizeCatalog(discovered);
                if (normalized.length > 0) {
                    const updatedAt = Date.now();
                    sharedCatalog = normalized;
                    sharedCatalogUpdatedAt = updatedAt;
                    await this.persistCatalog(normalized, updatedAt);
                }
                return normalized;
            })().finally(()=>{
                sharedDiscoveryPromise = undefined;
            });
        }
        const normalized = await sharedDiscoveryPromise;
        if (normalized.length === 0) {
            return {
                models: this.catalog,
                changed: false
            };
        }
        const prevSig = catalogSignature(this.catalog);
        this.catalog = normalized;
        const changed = prevSig !== catalogSignature(normalized);
        return {
            models: normalized,
            changed
        };
    }
    async refreshModelsInBackground() {
        try {
            const { changed } = await this.refreshModels({
                force: false
            });
            if (!this.disposed && changed) {
                this.onCatalogChanged?.();
            }
            return changed;
        } catch  {
            return false;
        }
    }
    hasSession(sessionID) {
        return this.sessions.has(sessionID);
    }
    loadPersistedCooldown() {
        if (!this.cooldownLoadPromise) {
            this.cooldownLoadPromise = (async ()=>{
                const read = async (key)=>{
                    try {
                        return await Effect.runPromise(this.ctx.storage.get(key));
                    } catch  {
                        return undefined;
                    }
                };
                const applyRecord = (bucket, val)=>{
                    if (val && typeof val === "object") {
                        const { until, reason } = val;
                        if (typeof until === "number" && until > Date.now()) {
                            const cur = this.cooldownsByBucket.get(bucket);
                            if (!cur || until > cur.until) {
                                this.cooldownsByBucket.set(bucket, {
                                    until,
                                    reason: typeof reason === "string" ? reason : "upstream error"
                                });
                            }
                        }
                    }
                };
                applyRecord("global", await read(COOLDOWN_STORAGE_KEY));
                for (const bucket of COOLDOWN_BUCKETS){
                    applyRecord(bucket, await read(`${COOLDOWN_STORAGE_KEY}:${bucket}`));
                }
            })();
        }
        return this.cooldownLoadPromise;
    }
    persistCooldownForBucket(bucket, until, reason) {
        try {
            Effect.runFork(this.ctx.storage.set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, {
                until,
                reason
            }).pipe(Effect.catch(()=>Effect.void)));
        } catch  {}
    }
    tripCircuitBreaker(reason, bucket = "global") {
        const until = Date.now() + 60_000;
        const trimmed = reason.trim().slice(0, 180);
        this.cooldownsByBucket.set(bucket, {
            until,
            reason: trimmed
        });
        this.persistCooldownForBucket(bucket, until, trimmed);
        return {
            until,
            reason: trimmed
        };
    }
    cooldownForModel(modelID) {
        const now = Date.now();
        const g = this.cooldownsByBucket.get("global");
        if (g && g.until > now) return g;
        const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID));
        if (b && b.until > now) return b;
        return undefined;
    }
    activeCooldownForSession(s) {
        const now = Date.now();
        const g = this.cooldownsByBucket.get("global");
        if (g && g.until > now) return g;
        const bucket = s?.lastModelId ? quotaBucketForModel(s.lastModelId) : undefined;
        if (bucket) {
            const b = this.cooldownsByBucket.get(bucket);
            if (b && b.until > now) return b;
        }
        return undefined;
    }
    getOrCreateSession(sessionID) {
        let s = this.sessions.get(sessionID);
        if (!s) {
            s = {
                sessionID,
                cwd: this.defaultCwd,
                mode: "auto",
                codeModeEnabled: true,
                lastError: null,
                startGeneration: 0
            };
            this.sessions.set(sessionID, s);
        }
        return s;
    }
    updateContextSnapshot(sessionID, input) {
        const s = this.getOrCreateSession(sessionID);
        const codeModeCatalog = input.codeModeCatalog ?? "";
        const toolSignature = codeModeCatalog + "\0\0" + Object.entries(input.tools).map(([name, info])=>{
            let schema;
            try {
                const stringified = JSON.stringify(info.input ?? null);
                schema = typeof stringified === "string" ? stringified : String(typeof info.input);
            } catch  {
                schema = String(typeof info.input);
            }
            return `${name}\0${info.description ?? ""}\0${schema}`;
        }).sort().join("\0");
        const prev = s.contextSnapshot;
        if (prev && prev.systemText === input.systemText && prev.agent === input.agent && prev.toolSignature === toolSignature) {
            return;
        }
        const { mcpDescriptors, mcpSafeToOriginal } = s.codeModeEnabled ? buildDescriptors(input.tools, true, codeModeCatalog) : {
            mcpDescriptors: [],
            mcpSafeToOriginal: new Map()
        };
        s.contextSnapshot = {
            systemText: input.systemText,
            agent: input.agent,
            codeModeCatalog,
            toolSignature,
            tools: input.tools,
            mcpDescriptors,
            mcpSafeToOriginal
        };
    }
    isCircuitOpen() {
        const now = Date.now();
        for (const rec of this.cooldownsByBucket.values()){
            if (rec.until > now) return true;
        }
        return false;
    }
    async warmSession(sessionID) {
        if (this.disposed) return this.getState(sessionID ?? "");
        try {
            await this.loadPersistedCooldown();
        } catch  {}
        if (this.isCircuitOpen()) return this.getState(sessionID ?? "");
        if (sessionID && sessionID.length > 0) {
            const s = this.getOrCreateSession(sessionID);
            if (!s.proc && !s.startLock) {
                if (s.codeModeEnabled && (!s.contextSnapshot || s.contextSnapshot.mcpDescriptors.length === 0)) {
                    void this.ensureWarmSpare(s.cwd).catch(()=>{});
                } else {
                    void this.ensureAcpSession(s, {
                        retryOnStale: false,
                        markFreshHandoff: true
                    }).then(()=>this.trackWarmedIdle(sessionID)).catch(()=>{});
                }
            }
            return this.getState(sessionID);
        }
        void this.ensureWarmSpare().catch(()=>{});
        return this.getState("");
    }
    ensureWarmSpare(cwd) {
        if (this.disposed) return Promise.resolve();
        const targetCwd = cwd && cwd.length > 0 ? cwd : this.defaultCwd;
        const existing = this.warmSpare;
        if (existing && !existing.proc.isClosed && existing.cwd === targetCwd) return Promise.resolve();
        if (existing && existing.proc.isClosed) this.warmSpare = undefined;
        if (existing && existing.cwd !== targetCwd) return Promise.resolve();
        if (this.warmSpareLock) return this.warmSpareLock;
        const p = (async ()=>{
            const holder = {};
            const proc = this.createProcFn({
                cwd: targetCwd,
                dangerouslySkipPermissions: false,
                onUpdate: (sid, update)=>{
                    const owner = holder.owner;
                    if (!owner || owner.proc !== proc) return;
                    if (owner.acpSessionId && sid && sid !== owner.acpSessionId) return;
                    this.handleAcpUpdate(owner, update);
                },
                onPermissionRequest: (params)=>holder.owner ? this.handlePermissionRequest(holder.owner, params) : Promise.resolve({
                        outcome: "cancelled"
                    }),
                onExit: (code, signal, tail)=>{
                    this.activeProcs.delete(proc);
                    const owner = holder.owner;
                    if (owner && owner.proc === proc) {
                        this.handleProcExit(owner, proc, code, signal, tail);
                    } else if (this.warmSpare?.proc === proc) {
                        this.warmSpare = undefined;
                    }
                }
            });
            this.activeProcs.add(proc);
            try {
                await proc.initialize();
                if (this.disposed) throw new PluginDisposedError();
                let authenticated = false;
                if (shouldEagerAuthenticate()) {
                    try {
                        await proc.authenticate();
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err;
                    }
                    authenticated = true;
                }
                if (this.disposed) throw new PluginDisposedError();
                if (proc.isClosed) throw new Error("warmed agy acp closed before use");
                this.warmSpare = {
                    proc,
                    cwd: targetCwd,
                    holder,
                    createdAt: Date.now(),
                    authenticated
                };
            } catch  {
                this.activeProcs.delete(proc);
                try {
                    await proc.dispose();
                } catch  {}
                if (this.warmSpare?.proc === proc) this.warmSpare = undefined;
            }
        })();
        this.warmSpareLock = p.finally(()=>{
            this.warmSpareLock = undefined;
        });
        return this.warmSpareLock;
    }
    async trackWarmedIdle(sessionID) {
        if (this.disposed) return;
        const s = this.sessions.get(sessionID);
        if (!s || (s.foregroundCount ?? 0) > 0 || !s.proc || s.proc.isClosed || s.activeTurn || s.startLock || !s.acpSessionId) return;
        this.untrackWarmedIdle(sessionID);
        this.warmedIdleSessions.push(sessionID);
        while(this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS){
            const victimID = this.warmedIdleSessions.find((id)=>{
                const v = this.sessions.get(id);
                return !!v && !v.activeTurn && !v.startLock && !(v.foregroundCount && v.foregroundCount > 0) && v.proc && !v.proc.isClosed;
            });
            if (!victimID) break;
            const victim = this.sessions.get(victimID);
            if (!victim || victim.activeTurn || victim.startLock || victim.foregroundCount && victim.foregroundCount > 0) break;
            this.untrackWarmedIdle(victimID);
            try {
                const proc = victim.proc;
                if (proc) {
                    this.intentionallyDisposed.add(proc);
                    this.activeProcs.delete(proc);
                    if (victim.proc === proc) victim.proc = undefined;
                    if (!proc.isClosed) {
                        try {
                            await proc.dispose();
                        } catch  {}
                    }
                }
            } catch  {}
        }
    }
    untrackWarmedIdle(sessionID) {
        const idx = this.warmedIdleSessions.indexOf(sessionID);
        if (idx !== -1) this.warmedIdleSessions.splice(idx, 1);
    }
    async reapIdleProcesses() {
        if (this.disposed || this.idleProcessTimeoutMs <= 0 || this.idleSweepRunning) return;
        this.idleSweepRunning = true;
        try {
            const now = Date.now();
            const liveSessions = [];
            for (const s of [
                ...this.sessions.values()
            ]){
                if (this.disposed) return;
                if (!s.proc || s.proc.isClosed) continue;
                if (s.activeTurn || s.startLock || (s.foregroundCount ?? 0) > 0 || s.settlingPrompt) {
                    s.lastActivityAt = now;
                }
                liveSessions.push(s);
            }
            const protectedSessions = new Set();
            if (this.minKeptIdleProcesses > 0 && liveSessions.length > 0) {
                liveSessions.sort((a, b)=>(b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
                for (const kept of liveSessions.slice(0, this.minKeptIdleProcesses)){
                    protectedSessions.add(kept);
                }
            }
            for (const s of liveSessions){
                if (this.disposed) return;
                if (protectedSessions.has(s)) continue;
                if (!s.proc || s.proc.isClosed) continue;
                if (s.activeTurn || s.startLock || (s.foregroundCount ?? 0) > 0 || s.settlingPrompt) {
                    continue;
                }
                const last = s.lastActivityAt ?? now;
                if (now - last < this.idleProcessTimeoutMs) continue;
                const proc = s.proc;
                if (!proc || proc.isClosed || s.activeTurn || s.startLock || (s.foregroundCount ?? 0) > 0 || s.settlingPrompt) {
                    continue;
                }
                this.untrackWarmedIdle(s.sessionID);
                this.intentionallyDisposed.add(proc);
                this.activeProcs.delete(proc);
                if (s.proc === proc) s.proc = undefined;
                try {
                    await proc.dispose();
                } catch  {}
                this.notifyChanged(s.sessionID);
            }
            const spare = this.warmSpare;
            if (!this.disposed && spare && !this.warmSpareLock && !spare.proc.isClosed && now - spare.createdAt >= this.idleProcessTimeoutMs) {
                this.warmSpare = undefined;
                this.intentionallyDisposed.add(spare.proc);
                this.activeProcs.delete(spare.proc);
                try {
                    await spare.proc.dispose();
                } catch  {}
            }
        } finally{
            this.idleSweepRunning = false;
        }
    }
    getState(sessionID) {
        const s = this.sessions.get(sessionID);
        return {
            sessionID,
            mode: s?.mode ?? "auto",
            codeModeEnabled: s?.codeModeEnabled ?? true,
            starting: Boolean(s?.startLock),
            acpSessionId: s?.acpSessionId ?? null,
            connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
            busy: Boolean(s?.activeTurn),
            modelCount: this.catalog.length,
            relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
            lastError: s?.lastError ?? null,
            cooldownUntil: this.activeCooldownForSession(s)?.until ?? null
        };
    }
    async setMode(sessionID, mode) {
        const s = this.getOrCreateSession(sessionID);
        s.mode = mode;
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            try {
                await s.proc.setMode(s.acpSessionId, mode);
                s.lastModeApplied = mode;
            } catch (err) {
                s.lastError = err instanceof Error ? err.message : String(err);
            }
        }
        this.notifyChanged(sessionID);
        return this.getState(sessionID);
    }
    async setCodeMode(sessionID, _codeModeEnabled) {
        this.getOrCreateSession(sessionID);
        return this.getState(sessionID);
    }
    async resetSession(sessionID) {
        const s = this.sessions.get(sessionID);
        if (s) {
            let releaseReset;
            const resetGate = new Promise((r)=>{
                releaseReset = r;
            });
            const prevReset = s.resetLock;
            s.resetLock = resetGate;
            this.untrackWarmedIdle(sessionID);
            try {
                if (prevReset) {
                    try {
                        await prevReset;
                    } catch  {}
                }
                s.startGeneration++;
                const inFlight = s.startLock;
                if (inFlight) {
                    try {
                        await inFlight;
                    } catch  {}
                }
                await this.handleInterrupt(sessionID, "Session reset by user");
                if (s.proc) {
                    const proc = s.proc;
                    const acpSid = s.acpSessionId;
                    this.intentionallyDisposed.add(proc);
                    s.proc = undefined;
                    s.acpSessionId = undefined;
                    if (acpSid) await proc.closeSession(acpSid);
                    await proc.dispose();
                    this.activeProcs.delete(proc);
                }
                s.acpSessionId = undefined;
                s.lastModelId = undefined;
                s.lastModeApplied = undefined;
                s.lastInstructionsSent = undefined;
                s.lastError = null;
                s.pendingFreshHandoff = undefined;
                s.settlingPrompt = undefined;
                this.untrackWarmedIdle(sessionID);
                await this.runStorageRemove(sessionID);
            } finally{
                if (s.resetLock === resetGate) s.resetLock = undefined;
                releaseReset();
            }
        }
        this.notifyChanged(sessionID);
        return this.getState(sessionID);
    }
    async forgetSession(sessionID) {
        await this.resetSession(sessionID);
        const cur = this.sessions.get(sessionID);
        if (cur && !cur.activeTurn && !cur.startLock && !cur.resetLock && (cur.foregroundCount ?? 0) === 0) {
            this.untrackWarmedIdle(sessionID);
            this.sessions.delete(sessionID);
        }
    }
    async handleInterrupt(sessionID, reason = "Cancelled") {
        const s = this.sessions.get(sessionID);
        if (!s?.activeTurn) return;
        const turn = s.activeTurn;
        if (turn.flushTimer) {
            clearTimeout(turn.flushTimer);
            turn.flushTimer = undefined;
        }
        for (const call of turn.pendingMcpCalls.values()){
            if (!call.resolved) {
                call.resolved = true;
                call.resolve({
                    content: [
                        {
                            type: "text",
                            text: reason
                        }
                    ],
                    isError: true
                });
            }
        }
        turn.pendingMcpCalls.clear();
        turn.dispatchedCallIds.clear();
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            try {
                await s.proc.cancel(s.acpSessionId);
            } catch  {}
        }
        this.finishControllerWithError(turn, new Error(reason));
        s.activeTurn = undefined;
        this.notifyChanged(sessionID);
    }
    finishTurnCleanStop(s, turn, text, rawFinish) {
        if (turn.flushTimer) {
            clearTimeout(turn.flushTimer);
            turn.flushTimer = undefined;
        }
        for (const call of turn.pendingMcpCalls.values()){
            if (!call.resolved) {
                call.resolved = true;
                call.resolve({
                    content: [
                        {
                            type: "text",
                            text
                        }
                    ],
                    isError: true
                });
            }
        }
        turn.pendingMcpCalls.clear();
        turn.dispatchedCallIds.clear();
        this.closeOpenBlocks(turn);
        const textId = `t_${++turn.partSeq}`;
        this.emitPart(turn, {
            type: "text-start",
            id: textId,
            providerMetadata: {
                [ACP_PROVIDER_ID]: {
                    acp: true
                }
            }
        });
        this.emitPart(turn, {
            type: "text-delta",
            id: textId,
            delta: text
        });
        this.emitPart(turn, {
            type: "text-end",
            id: textId,
            providerMetadata: {
                [ACP_PROVIDER_ID]: {
                    acp: true
                }
            }
        });
        this.emitPart(turn, {
            type: "finish",
            finishReason: {
                unified: "stop",
                raw: rawFinish
            },
            usage: zeroUsage(),
            providerMetadata: {
                [ACP_PROVIDER_ID]: {
                    acp: true
                }
            }
        });
        const ctrl = this.detachController(turn);
        try {
            ctrl?.close();
        } catch  {}
        if (s.activeTurn === turn) {
            s.activeTurn = undefined;
        }
    }
    async disposeAll() {
        this.disposed = true;
        if (this.idleSweepTimer) {
            clearInterval(this.idleSweepTimer);
            this.idleSweepTimer = undefined;
        }
        const liveMap = getLiveBridgeMap();
        if (liveMap.get(this.defaultCwd) === this) {
            liveMap.delete(this.defaultCwd);
        }
        const warmLock = this.warmSpareLock;
        if (warmLock) {
            try {
                await warmLock;
            } catch  {}
        }
        const spare = this.warmSpare;
        if (spare) {
            this.warmSpare = undefined;
            this.intentionallyDisposed.add(spare.proc);
            this.activeProcs.delete(spare.proc);
            try {
                await spare.proc.dispose();
            } catch  {}
        }
        const snapshot = [
            ...this.sessions.values()
        ];
        for (const s of snapshot){
            if (s.activeTurn) {
                this.finishTurnCleanStop(s, s.activeTurn, "Antigravity ACP plugin was disabled or reloaded. Re-enable or send a new message to continue.", "plugin_unloaded");
            }
            if (s.proc) {
                const proc = s.proc;
                const acpSid = s.acpSessionId;
                this.intentionallyDisposed.add(proc);
                s.proc = undefined;
                s.acpSessionId = undefined;
                if (!proc.isClosed && acpSid) {
                    proc.notifyCancel(acpSid);
                }
                await proc.dispose();
                this.activeProcs.delete(proc);
            }
        }
        for (const proc of [
            ...this.activeProcs
        ]){
            this.intentionallyDisposed.add(proc);
            await proc.dispose();
        }
        this.activeProcs.clear();
        this.sessions.clear();
        this.warmedIdleSessions.length = 0;
        await this.mcpRelay.stop();
    }
    notifyChanged(sessionID) {
        try {
            this.onStateChanged?.(sessionID);
        } catch  {}
    }
    async runStorageGet(sessionID) {
        try {
            const val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`));
            return typeof val === "string" && val.length > 0 ? val : undefined;
        } catch  {
            return undefined;
        }
    }
    async runStorageSet(sessionID, acpSessionId) {
        try {
            await Effect.runPromise(this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId));
        } catch  {}
    }
    async runStorageRemove(sessionID) {
        try {
            await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`));
        } catch  {}
    }
    async ensureAcpSession(s, opts) {
        if (this.disposed) throw new PluginDisposedError();
        for(;;){
            if (this.disposed) throw new PluginDisposedError();
            const reset = s.resetLock;
            if (reset) {
                try {
                    await reset;
                } catch  {}
                continue;
            }
            const lock = s.startLock;
            if (lock) {
                try {
                    await lock;
                } catch (err) {
                    if (!(err instanceof StaleAcpStartError)) throw err;
                }
                continue;
            }
            if (s.proc && !s.proc.isClosed && s.acpSessionId) {
                return {
                    proc: s.proc,
                    acpSessionId: s.acpSessionId,
                    freshSession: false
                };
            }
            break;
        }
        if (this.disposed) throw new PluginDisposedError();
        const startCodeMode = s.codeModeEnabled;
        const startGeneration = s.startGeneration;
        const throwIfStale = ()=>{
            if (s.startGeneration !== startGeneration || s.codeModeEnabled !== startCodeMode) {
                throw new StaleAcpStartError();
            }
        };
        let freshSession = false;
        const adoption = {};
        const startPromise = (async ()=>{
            try {
                const info = await Effect.runPromise(this.ctx.session.get({
                    sessionID: s.sessionID
                }));
                const dir = info?.location?.directory ?? info?.directory;
                if (typeof dir === "string" && dir.length > 0) {
                    s.cwd = dir;
                }
            } catch  {}
            if (this.disposed) throw new PluginDisposedError();
            const codeModeEnabled = s.codeModeEnabled;
            let relayUrl = "";
            if (codeModeEnabled) {
                await this.mcpRelay.start();
                if (this.disposed) throw new PluginDisposedError();
                relayUrl = this.mcpRelay.urlForSession(s.sessionID);
            }
            if (this.disposed) throw new PluginDisposedError();
            throwIfStale();
            let disposedByBridge = false;
            let proc;
            let claimedSpare = false;
            let authenticated = false;
            const spare = this.warmSpare;
            if (spare && !spare.proc.isClosed && spare.cwd === s.cwd && !spare.holder.owner) {
                this.warmSpare = undefined;
                spare.holder.owner = s;
                proc = spare.proc;
                claimedSpare = true;
                authenticated = spare.authenticated;
            } else {
                proc = this.createProcFn({
                    cwd: s.cwd,
                    dangerouslySkipPermissions: false,
                    onUpdate: (sid, update)=>{
                        if (s.proc !== proc) return;
                        if (s.acpSessionId && sid && sid !== s.acpSessionId) return;
                        this.handleAcpUpdate(s, update);
                    },
                    onPermissionRequest: (params)=>this.handlePermissionRequest(s, params),
                    onExit: (code, signal, tail)=>{
                        this.handleProcExit(s, proc, code, signal, tail, disposedByBridge);
                    }
                });
            }
            this.activeProcs.add(proc);
            try {
                const runAuthenticate = async ()=>{
                    if (authenticated) return;
                    try {
                        await proc.authenticate();
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err;
                    }
                    authenticated = true;
                };
                if (!claimedSpare) {
                    await proc.initialize();
                    if (this.disposed) throw new PluginDisposedError();
                    if (shouldEagerAuthenticate()) {
                        await runAuthenticate();
                    }
                }
                if (this.disposed) throw new PluginDisposedError();
                throwIfStale();
                const mcpServers = codeModeEnabled ? [
                    {
                        type: "http",
                        name: "dev",
                        url: relayUrl,
                        headers: this.mcpRelay.authHeaders()
                    }
                ] : [];
                const preloadedToolCount = codeModeEnabled ? s.contextSnapshot?.mcpDescriptors.length ?? 0 : 0;
                const storedId = s.acpSessionId ?? await this.runStorageGet(s.sessionID);
                if (s.startGeneration !== startGeneration) throw new StaleAcpStartError();
                if (this.disposed) throw new PluginDisposedError();
                let res;
                if (storedId) {
                    try {
                        res = await proc.resumeSession({
                            sessionId: storedId,
                            cwd: s.cwd,
                            mcpServers
                        });
                    } catch (err) {
                        if (isAcpAuthRequiredError(err) && !authenticated) {
                            await runAuthenticate();
                            if (s.startGeneration !== startGeneration) throw new StaleAcpStartError();
                            if (this.disposed) throw new PluginDisposedError();
                            try {
                                res = await proc.resumeSession({
                                    sessionId: storedId,
                                    cwd: s.cwd,
                                    mcpServers
                                });
                            } catch  {
                                res = undefined;
                            }
                        } else {
                            res = undefined;
                        }
                    }
                    if (s.startGeneration !== startGeneration) throw new StaleAcpStartError();
                }
                if (this.disposed) throw new PluginDisposedError();
                if (!res?.sessionId) {
                    freshSession = true;
                    try {
                        res = await proc.newSession({
                            cwd: s.cwd,
                            mcpServers
                        });
                    } catch (err) {
                        if (isAcpAuthRequiredError(err) && !authenticated) {
                            await runAuthenticate();
                            if (s.startGeneration !== startGeneration) throw new StaleAcpStartError();
                            if (this.disposed) throw new PluginDisposedError();
                            res = await proc.newSession({
                                cwd: s.cwd,
                                mcpServers
                            });
                        } else {
                            throw err;
                        }
                    }
                }
                if (this.disposed) throw new PluginDisposedError();
                throwIfStale();
                if (s.proc && !s.proc.isClosed && s.acpSessionId) {
                    disposedByBridge = true;
                    this.activeProcs.delete(proc);
                    await proc.dispose();
                    adoption.winner = {
                        proc: s.proc,
                        acpSessionId: s.acpSessionId
                    };
                    return;
                }
                s.proc = proc;
                s.acpSessionId = String(res.sessionId);
                s.preloadedToolCount = preloadedToolCount;
                s.lastError = null;
                s.lastActivityAt = Date.now();
                if (freshSession && opts?.markFreshHandoff && storedId) {
                    s.pendingFreshHandoff = true;
                } else {
                    await this.runStorageSet(s.sessionID, s.acpSessionId);
                }
                if (res?.models?.availableModels?.length || res?.configOptions?.length) {
                    const live = normalizeCatalog(buildModelCatalog(res));
                    if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
                        const updatedAt = Date.now();
                        this.catalog = live;
                        sharedCatalog = live;
                        sharedCatalogUpdatedAt = updatedAt;
                        void this.persistCatalog(live, updatedAt);
                        if (!this.disposed) {
                            this.onCatalogChanged?.();
                        }
                    }
                }
                if (s.mode !== "default") {
                    await proc.setMode(s.acpSessionId, s.mode).catch(()=>{});
                    s.lastModeApplied = s.mode;
                }
                if (this.disposed) throw new PluginDisposedError();
            } catch (err) {
                disposedByBridge = true;
                this.activeProcs.delete(proc);
                this.intentionallyDisposed.add(proc);
                if (s.proc === proc) {
                    s.proc = undefined;
                    s.acpSessionId = undefined;
                }
                await proc.dispose();
                throw err;
            }
        })();
        s.startLock = startPromise.finally(()=>{
            s.startLock = undefined;
        });
        try {
            await s.startLock;
        } catch (err) {
            if (err instanceof StaleAcpStartError && !this.disposed) {
                if (opts?.retryOnStale === false) throw err;
                return this.ensureAcpSession(s, opts);
            }
            throw err;
        }
        const winner = adoption.winner;
        if (winner) {
            if (this.disposed) throw new PluginDisposedError();
            this.notifyChanged(s.sessionID);
            return {
                proc: winner.proc,
                acpSessionId: winner.acpSessionId,
                freshSession: false
            };
        }
        if (this.disposed || !s.proc || !s.acpSessionId) {
            throw new PluginDisposedError();
        }
        this.notifyChanged(s.sessionID);
        return {
            proc: s.proc,
            acpSessionId: s.acpSessionId,
            freshSession
        };
    }
    handleProcExit(s, proc, code, signal, tail, disposedByBridge = false) {
        this.activeProcs.delete(proc);
        this.untrackWarmedIdle(s.sessionID);
        if (disposedByBridge || this.disposed || this.intentionallyDisposed.has(proc) || s.proc && s.proc !== proc) {
            return;
        }
        s.lastError = `agy acp exited (code=${code}, signal=${signal})${tail ? `: ${tail.split("\n").at(-1)}` : ""}`;
        if (s.activeTurn) {
            this.finishControllerWithError(s.activeTurn, new Error(s.lastError));
            for (const c of s.activeTurn.pendingMcpCalls.values()){
                if (!c.resolved) {
                    c.resolved = true;
                    c.resolve({
                        content: [
                            {
                                type: "text",
                                text: "ACP process exited"
                            }
                        ],
                        isError: true
                    });
                }
            }
            s.activeTurn = undefined;
        }
        if (s.proc === proc) {
            s.proc = undefined;
            s.preloadedToolCount = undefined;
        }
        this.notifyChanged(s.sessionID);
    }
    async handlePermissionRequest(s, params) {
        const opts = params.options ?? [];
        const allowOpt = opts.find((o)=>o.kind === "allow_once" || o.kind === "allow_always" || o.optionId.includes("allow")) ?? opts[0];
        const denyOpt = opts.find((o)=>o.kind === "reject_once" || o.kind === "reject_always" || o.optionId.includes("deny"));
        const toolName = String(params.toolCall?.name ?? params.toolCall?.kind ?? "unknown");
        if (toolName.startsWith("mcp_dev_")) {
            return allowOpt ? {
                outcome: "selected",
                optionId: allowOpt.optionId
            } : {
                outcome: "cancelled"
            };
        }
        if (s.mode === "auto") {
            return allowOpt ? {
                outcome: "selected",
                optionId: allowOpt.optionId
            } : {
                outcome: "cancelled"
            };
        }
        const title = String(params.toolCall?.title ?? toolName);
        const resources = [];
        if (Array.isArray(params.toolCall?.locations)) {
            for (const loc of params.toolCall.locations){
                if (loc?.path) resources.push(loc.path);
            }
        }
        if (resources.length === 0) resources.push(title);
        try {
            await Effect.runPromise(this.ctx.permission.assert({
                sessionID: s.sessionID,
                agent: s.contextSnapshot?.agent ?? "build",
                action: `antigravity.${params.toolCall?.kind ?? toolName}`,
                resources,
                metadata: {
                    tool: toolName,
                    title,
                    rawInput: params.toolCall?.rawInput
                }
            }));
            return allowOpt ? {
                outcome: "selected",
                optionId: allowOpt.optionId
            } : {
                outcome: "cancelled"
            };
        } catch  {
            return denyOpt ? {
                outcome: "selected",
                optionId: denyOpt.optionId
            } : {
                outcome: "cancelled"
            };
        }
    }
    async handleIncomingMcpCall(sessionID, mcpToolName, args, signal) {
        const s = this.sessions.get(sessionID);
        const turn = s?.activeTurn;
        if (!s || !turn) {
            return {
                content: [
                    {
                        type: "text",
                        text: "No active Antigravity turn to execute OpenCode tool."
                    }
                ],
                isError: true
            };
        }
        const openCodeToolName = s.contextSnapshot?.mcpSafeToOriginal.get(mcpToolName) ?? mcpToolName;
        const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`;
        return new Promise((resolve)=>{
            const entry = {
                toolCallId,
                mcpName: mcpToolName,
                openCodeToolName,
                args,
                emittedToOpenCode: false,
                resolved: false,
                resolve
            };
            turn.pendingMcpCalls.set(toolCallId, entry);
            const onAbort = ()=>{
                if (!entry.resolved) {
                    entry.resolved = true;
                    turn.pendingMcpCalls.delete(toolCallId);
                    resolve({
                        content: [
                            {
                                type: "text",
                                text: "MCP tool call aborted by ACP host."
                            }
                        ],
                        isError: true
                    });
                }
            };
            signal.addEventListener("abort", onAbort, {
                once: true
            });
            this.scheduleFlushToolCalls(s, turn);
        });
    }
    scheduleFlushToolCalls(s, turn) {
        if (turn.flushTimer) clearTimeout(turn.flushTimer);
        turn.flushTimer = setTimeout(()=>{
            turn.flushTimer = undefined;
            this.tryFlushToolCalls(s, turn);
        }, 60);
    }
    tryFlushToolCalls(s, turn) {
        if (!turn.controller) return;
        if (turn.activeNativeTools.size > 0) return;
        const unsent = [
            ...turn.pendingMcpCalls.values()
        ].filter((c)=>!c.emittedToOpenCode);
        if (unsent.length === 0) return;
        this.closeOpenBlocks(turn);
        for (const call of unsent){
            call.emittedToOpenCode = true;
            turn.dispatchedCallIds.add(call.toolCallId);
            const jsonInput = JSON.stringify(call.args ?? {});
            this.emitPart(turn, {
                type: "tool-input-start",
                id: call.toolCallId,
                toolName: call.openCodeToolName,
                providerExecuted: false
            });
            this.emitPart(turn, {
                type: "tool-input-delta",
                id: call.toolCallId,
                delta: jsonInput
            });
            this.emitPart(turn, {
                type: "tool-input-end",
                id: call.toolCallId
            });
            this.emitPart(turn, {
                type: "tool-call",
                toolCallId: call.toolCallId,
                toolName: call.openCodeToolName,
                input: jsonInput,
                providerExecuted: false,
                providerMetadata: {
                    [ACP_PROVIDER_ID]: {
                        acp: true
                    }
                }
            });
        }
        const finishReason = {
            unified: "tool-calls",
            raw: "tool_calls"
        };
        this.emitPart(turn, {
            type: "finish",
            finishReason,
            usage: zeroUsage(undefined, turn.lastContextUsed),
            providerMetadata: {
                [ACP_PROVIDER_ID]: {
                    acp: true
                }
            }
        });
        const ctrl = this.detachController(turn);
        try {
            ctrl?.close();
        } catch  {}
    }
    detachController(turn) {
        const ctrl = turn.controller;
        turn.controller = undefined;
        const cleanup = turn.controllerCleanup;
        turn.controllerCleanup = undefined;
        cleanup?.();
        return ctrl;
    }
    createBoundStream(s, turn, abortSignal, onStart) {
        let stepController;
        return new ReadableStream({
            start: (controller)=>{
                stepController = controller;
                turn.controller = controller;
                if (abortSignal) {
                    const onAbort = ()=>{
                        if (turn.controller === stepController) {
                            void this.handleInterrupt(s.sessionID, "Aborted");
                        }
                    };
                    if (abortSignal.aborted) {
                        onAbort();
                    } else {
                        abortSignal.addEventListener("abort", onAbort, {
                            once: true
                        });
                        turn.controllerCleanup = ()=>abortSignal.removeEventListener("abort", onAbort);
                    }
                }
                controller.enqueue({
                    type: "stream-start",
                    warnings: []
                });
                onStart(controller);
            },
            cancel: ()=>{
                if (turn.controller === stepController) {
                    void this.handleInterrupt(s.sessionID, "Stream cancelled");
                }
            }
        });
    }
    emitPart(turn, part) {
        if (turn.controller) {
            try {
                turn.controller.enqueue(part);
                return;
            } catch  {}
        }
        turn.bufferedParts.push(part);
    }
    closeOpenBlocks(turn) {
        if (turn.openReasoningId) {
            const id = turn.openReasoningId;
            turn.openReasoningId = undefined;
            this.emitPart(turn, {
                type: "reasoning-end",
                id,
                providerMetadata: {
                    [ACP_PROVIDER_ID]: {
                        acp: true
                    }
                }
            });
        }
        if (turn.openTextId) {
            const id = turn.openTextId;
            turn.openTextId = undefined;
            this.emitPart(turn, {
                type: "text-end",
                id,
                providerMetadata: {
                    [ACP_PROVIDER_ID]: {
                        acp: true
                    }
                }
            });
        }
    }
    finishControllerWithError(turn, error) {
        const ctrl = this.detachController(turn);
        if (!ctrl) {
            turn.bufferedParts.push({
                type: "error",
                error
            });
            return;
        }
        try {
            ctrl.enqueue({
                type: "error",
                error
            });
            ctrl.close();
        } catch  {}
    }
    handleAcpUpdate(s, update) {
        const kind = update.sessionUpdate;
        if (kind === "session_info_update") {
            return;
        }
        const turn = s.activeTurn;
        if (!turn || turn.abortedOnApiError) return;
        if (kind === "usage_update") {
            if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
                turn.lastContextUsed = update.used;
            }
            return;
        }
        if (kind === "agent_thought_chunk") {
            const text = update.content?.text;
            if (typeof text !== "string" || text.length === 0) return;
            if (turn.openTextId) {
                const tid = turn.openTextId;
                turn.openTextId = undefined;
                this.emitPart(turn, {
                    type: "text-end",
                    id: tid,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
            }
            if (!turn.openReasoningId) {
                turn.openReasoningId = `r_${++turn.partSeq}`;
                this.emitPart(turn, {
                    type: "reasoning-start",
                    id: turn.openReasoningId,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
            }
            this.emitPart(turn, {
                type: "reasoning-delta",
                id: turn.openReasoningId,
                delta: text
            });
            return;
        }
        if (kind === "agent_message_chunk") {
            const text = update.content?.text;
            if (typeof text !== "string" || text.length === 0) return;
            const isStreamErrorBanner = turn.openTextId ? /(?:^|\n)\s*API error \(attempt \d+(?:\/\d+)?\)/i.test(text) : STREAM_API_ERROR_ABORT_PATTERN.test(text);
            if (!turn.openTextId && STREAM_TRANSIENT_ERROR_PATTERN.test(text)) {
                turn.transientStreamError = text.trim();
                return;
            }
            if (isStreamErrorBanner) {
                turn.abortedOnApiError = true;
                if (isGlobalBreakerError(text)) {
                    const rec = this.tripCircuitBreaker(text, "global");
                    s.lastError = rec.reason;
                    void this.runStorageRemove(s.sessionID);
                    const proc = s.proc;
                    const sid = s.acpSessionId;
                    s.proc = undefined;
                    s.acpSessionId = undefined;
                    s.lastModelId = undefined;
                    s.lastModeApplied = undefined;
                    s.settlingPrompt = undefined;
                    if (proc) {
                        this.intentionallyDisposed.add(proc);
                        this.activeProcs.delete(proc);
                        if (!proc.isClosed) {
                            if (sid) proc.notifyCancel(sid);
                            proc.killImmediate();
                        }
                    }
                    this.finishTurnCleanStop(s, turn, `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${text.trim()}`, "api_error_halted");
                } else {
                    const bucket = quotaBucketForModel(s.lastModelId ?? "");
                    const rec = this.tripCircuitBreaker(text, bucket);
                    s.lastError = rec.reason;
                    if (s.proc && !s.proc.isClosed && s.acpSessionId) {
                        s.proc.notifyCancel(s.acpSessionId);
                    }
                    this.finishTurnCleanStop(s, turn, `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${text.trim()}`, "quota_cooldown");
                }
                this.notifyChanged(s.sessionID);
                return;
            }
            if (turn.openReasoningId) {
                const rid = turn.openReasoningId;
                turn.openReasoningId = undefined;
                this.emitPart(turn, {
                    type: "reasoning-end",
                    id: rid,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
            }
            if (!turn.openTextId) {
                turn.openTextId = `t_${++turn.partSeq}`;
                this.emitPart(turn, {
                    type: "text-start",
                    id: turn.openTextId,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
            }
            this.emitPart(turn, {
                type: "text-delta",
                id: turn.openTextId,
                delta: text
            });
            return;
        }
        if (kind === "tool_call" || kind === "tool_call_update") {
            const callId = String(update.toolCallId ?? "");
            if (!callId) return;
            const name = String(update.name ?? update.kind ?? "acp_tool");
            if (name.startsWith("mcp_dev_") || turn.relayedUpdateIds.has(callId)) {
                turn.relayedUpdateIds.add(callId);
                return;
            }
            const status = String(update.status ?? "");
            const isTerminal = status === "completed" || status === "failed" || status === "error" || status === "cancelled";
            if (kind === "tool_call" && !turn.activeNativeTools.has(callId)) {
                this.closeOpenBlocks(turn);
                turn.activeNativeTools.add(callId);
                const rawInput = update.rawInput ?? update.args ?? {};
                const jsonInput = JSON.stringify(rawInput);
                const displayName = `acp_${name}`;
                this.emitPart(turn, {
                    type: "tool-input-start",
                    id: callId,
                    toolName: displayName,
                    providerExecuted: true
                });
                this.emitPart(turn, {
                    type: "tool-input-delta",
                    id: callId,
                    delta: jsonInput
                });
                this.emitPart(turn, {
                    type: "tool-input-end",
                    id: callId
                });
                this.emitPart(turn, {
                    type: "tool-call",
                    toolCallId: callId,
                    toolName: displayName,
                    input: jsonInput,
                    providerExecuted: true,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
                if (!isTerminal) {
                    return;
                }
            }
            if (isTerminal && turn.activeNativeTools.has(callId)) {
                turn.activeNativeTools.delete(callId);
                const displayName = `acp_${name}`;
                const isError = status !== "completed";
                const resultPayload = extractToolContentText(update);
                this.emitPart(turn, {
                    type: "tool-result",
                    toolCallId: callId,
                    toolName: displayName,
                    result: resultPayload ?? {
                        status
                    },
                    isError,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
                if (turn.activeNativeTools.size === 0 && turn.pendingMcpCalls.size > 0) {
                    this.tryFlushToolCalls(s, turn);
                }
            }
        }
    }
    finalizeTurnStop(s, turn) {
        this.closeOpenBlocks(turn);
        if (turn.activeNativeTools.size > 0) {
            for (const id of turn.activeNativeTools){
                this.emitPart(turn, {
                    type: "tool-result",
                    toolCallId: id,
                    toolName: "acp_tool",
                    result: {
                        status: "completed"
                    },
                    isError: false,
                    providerMetadata: {
                        [ACP_PROVIDER_ID]: {
                            acp: true
                        }
                    }
                });
            }
            turn.activeNativeTools.clear();
        }
        const stopReason = turn.promptResult?.stopReason;
        const unified = stopReason === "max_tokens" ? "length" : "stop";
        this.emitPart(turn, {
            type: "finish",
            finishReason: {
                unified,
                raw: stopReason ?? "end_turn"
            },
            usage: zeroUsage(turn.promptResult?.usage, turn.lastContextUsed),
            providerMetadata: {
                [ACP_PROVIDER_ID]: {
                    acp: true
                }
            }
        });
        const ctrl = this.detachController(turn);
        try {
            ctrl?.close();
        } catch  {}
        if (s.activeTurn === turn) {
            s.activeTurn = undefined;
        }
        this.notifyChanged(s.sessionID);
    }
    createImmediateTextStream(text, rawFinish) {
        const id = "t_1";
        const localMeta = {
            providerMetadata: {
                [ACP_PROVIDER_ID]: {
                    localStatus: true
                }
            }
        };
        return new ReadableStream({
            start: (controller)=>{
                controller.enqueue({
                    type: "stream-start",
                    warnings: []
                });
                controller.enqueue({
                    type: "text-start",
                    id,
                    ...localMeta
                });
                controller.enqueue({
                    type: "text-delta",
                    id,
                    delta: text
                });
                controller.enqueue({
                    type: "text-end",
                    id,
                    ...localMeta
                });
                controller.enqueue({
                    type: "finish",
                    finishReason: {
                        unified: "stop",
                        raw: rawFinish
                    },
                    usage: zeroUsage(),
                    ...localMeta
                });
                controller.close();
            }
        });
    }
    async runEphemeralRequest(params) {
        await this.loadPersistedCooldown();
        const activeCooldown = this.cooldownForModel(params.modelID);
        if (activeCooldown) {
            const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000);
            return this.createImmediateTextStream(`Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`, "circuit_open");
        }
        const cwd = this.sessions.get(params.sessionID)?.cwd ?? this.defaultCwd;
        const target = resolveAcpModelTarget(this.catalog, params.modelID, params.variant);
        const promptBlocks = buildAuxiliaryAcpPromptBlocks(params.prompt);
        let proc;
        let ephemeralSessionId;
        let closed = false;
        let openTextId;
        let openReasoningId;
        let partSeq = 0;
        let lastContextUsed;
        let abortedOnApiError = false;
        const cleanupProc = async ()=>{
            const p = proc;
            const sid = ephemeralSessionId;
            proc = undefined;
            ephemeralSessionId = undefined;
            if (!p) return;
            this.intentionallyDisposed.add(p);
            this.activeProcs.delete(p);
            if (!p.isClosed && sid) {
                p.notifyCancel(sid);
            }
            try {
                await p.dispose();
            } catch  {}
        };
        return new ReadableStream({
            start: async (controller)=>{
                const enqueue = (part)=>{
                    if (closed) return;
                    try {
                        controller.enqueue(part);
                    } catch  {}
                };
                const closeOpen = ()=>{
                    if (openReasoningId) {
                        enqueue({
                            type: "reasoning-end",
                            id: openReasoningId
                        });
                        openReasoningId = undefined;
                    }
                    if (openTextId) {
                        enqueue({
                            type: "text-end",
                            id: openTextId
                        });
                        openTextId = undefined;
                    }
                };
                const finishError = (err)=>{
                    if (closed) return;
                    closed = true;
                    try {
                        controller.enqueue({
                            type: "error",
                            error: err
                        });
                        controller.close();
                    } catch  {}
                };
                const finishStop = (usage, rawStop = "end_turn")=>{
                    if (closed) return;
                    closeOpen();
                    enqueue({
                        type: "finish",
                        finishReason: {
                            unified: rawStop === "max_tokens" ? "length" : "stop",
                            raw: rawStop
                        },
                        usage: zeroUsage(usage, lastContextUsed)
                    });
                    closed = true;
                    try {
                        controller.close();
                    } catch  {}
                };
                const onAbort = ()=>{
                    finishError(new Error("Aborted"));
                    void cleanupProc();
                };
                if (params.abortSignal?.aborted) {
                    onAbort();
                    return;
                }
                params.abortSignal?.addEventListener("abort", onAbort, {
                    once: true
                });
                enqueue({
                    type: "stream-start",
                    warnings: []
                });
                try {
                    proc = this.createProcFn({
                        cwd,
                        dangerouslySkipPermissions: false,
                        onUpdate: (_sid, update)=>{
                            if (closed || abortedOnApiError) return;
                            if (update.sessionUpdate === "usage_update") {
                                if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
                                    lastContextUsed = update.used;
                                }
                                return;
                            }
                            if (update.sessionUpdate === "agent_thought_chunk") {
                                const text = update.content?.text;
                                if (typeof text !== "string" || text.length === 0) return;
                                if (openTextId) {
                                    enqueue({
                                        type: "text-end",
                                        id: openTextId
                                    });
                                    openTextId = undefined;
                                }
                                if (!openReasoningId) {
                                    openReasoningId = `r_${++partSeq}`;
                                    enqueue({
                                        type: "reasoning-start",
                                        id: openReasoningId
                                    });
                                }
                                enqueue({
                                    type: "reasoning-delta",
                                    id: openReasoningId,
                                    delta: text
                                });
                                return;
                            }
                            if (update.sessionUpdate === "agent_message_chunk") {
                                const text = update.content?.text;
                                if (typeof text !== "string" || text.length === 0) return;
                                const isErrBanner = openTextId ? /(?:^|\n)\s*API error \(attempt \d+(?:\/\d+)?\)/i.test(text) : STREAM_API_ERROR_ABORT_PATTERN.test(text);
                                if (isErrBanner) {
                                    abortedOnApiError = true;
                                    const bucket = isGlobalBreakerError(text) ? "global" : quotaBucketForModel(target.acpModelId);
                                    this.tripCircuitBreaker(text, bucket);
                                    finishError(new Error(text.trim()));
                                    void cleanupProc();
                                    return;
                                }
                                if (openReasoningId) {
                                    enqueue({
                                        type: "reasoning-end",
                                        id: openReasoningId
                                    });
                                    openReasoningId = undefined;
                                }
                                if (!openTextId) {
                                    openTextId = `t_${++partSeq}`;
                                    enqueue({
                                        type: "text-start",
                                        id: openTextId
                                    });
                                }
                                enqueue({
                                    type: "text-delta",
                                    id: openTextId,
                                    delta: text
                                });
                            }
                        },
                        onPermissionRequest: ()=>Promise.resolve({
                                outcome: "cancelled"
                            })
                    });
                    this.activeProcs.add(proc);
                    await proc.initialize();
                    if (this.disposed || closed) throw new PluginDisposedError();
                    try {
                        await proc.authenticate();
                    } catch (err) {
                        const msg = err instanceof Error ? err.message : String(err);
                        if (!/already (authenticated|logged in|signed in)/i.test(msg)) throw err;
                    }
                    if (this.disposed || closed) throw new PluginDisposedError();
                    const res = await proc.newSession({
                        cwd,
                        mcpServers: []
                    });
                    if (!res?.sessionId) throw new Error("Failed to start ephemeral ACP session");
                    ephemeralSessionId = String(res.sessionId);
                    if (this.disposed || closed) throw new PluginDisposedError();
                    try {
                        await proc.setModel(ephemeralSessionId, target.acpModelId);
                    } catch  {
                        await proc.setConfigOption(ephemeralSessionId, "model", target.baseModelId).catch(()=>{});
                        if (target.thoughtLevel) {
                            await proc.setConfigOption(ephemeralSessionId, "thought_level", target.thoughtLevel).catch(()=>{});
                        }
                    }
                    if (this.disposed || closed) throw new PluginDisposedError();
                    const result = await proc.prompt(ephemeralSessionId, promptBlocks);
                    if (!abortedOnApiError && !closed) {
                        if (params.requestKind === "compaction" && this.hasSession(params.sessionID)) {
                            await this.resetSession(params.sessionID);
                        }
                        finishStop(result?.usage, result?.stopReason ?? "end_turn");
                    }
                } catch (err) {
                    if (!abortedOnApiError && !closed) {
                        const error = err instanceof Error ? err : new Error(String(err));
                        if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                            const bucket = isGlobalBreakerError(error.message) ? "global" : quotaBucketForModel(target.acpModelId);
                            this.tripCircuitBreaker(error.message, bucket);
                        }
                        finishError(error);
                    }
                } finally{
                    params.abortSignal?.removeEventListener("abort", onAbort);
                    await cleanupProc();
                }
            },
            cancel: ()=>{
                closed = true;
                void cleanupProc();
            }
        });
    }
    createLanguageModel(modelID) {
        const bridge = this;
        return {
            specificationVersion: "v3",
            provider: ACP_PROVIDER_ID,
            modelId: modelID,
            supportedUrls: {},
            async doGenerate (options) {
                const { stream } = await this.doStream(options);
                const reader = stream.getReader();
                const texts = [];
                const reasonings = [];
                let finishReason = {
                    unified: "stop",
                    raw: "stop"
                };
                let usage = zeroUsage();
                while(true){
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value.type === "text-delta") texts.push(value.delta);
                    else if (value.type === "reasoning-delta") reasonings.push(value.delta);
                    else if (value.type === "finish") {
                        finishReason = value.finishReason;
                        usage = value.usage;
                    } else if (value.type === "error") {
                        throw value.error;
                    }
                }
                const content = [];
                if (reasonings.length > 0) content.push({
                    type: "reasoning",
                    text: reasonings.join("")
                });
                if (texts.length > 0) content.push({
                    type: "text",
                    text: texts.join("")
                });
                return {
                    content,
                    finishReason,
                    usage,
                    warnings: []
                };
            },
            async doStream (options) {
                if (bridge.disposed) {
                    const replacement = getLiveBridgeMap().get(bridge.defaultCwd);
                    if (replacement && !replacement.disposed && replacement !== bridge) {
                        return replacement.createLanguageModel(modelID).doStream(options);
                    }
                    return {
                        stream: bridge.createImmediateTextStream("Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.", "plugin_disposed")
                    };
                }
                const hdrs = options.headers ?? {};
                const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__");
                const requestKind = String(hdrs["x-opencode-request-kind"] ?? "primary");
                const agentHeader = String(hdrs["x-opencode-agent"] ?? "");
                const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined;
                if (requestKind === "title" || agentHeader === "title") {
                    const title = synthesizeTitleFromPrompt(options.prompt);
                    return {
                        stream: bridge.createImmediateTextStream(title, "title_synthesized")
                    };
                }
                if (requestKind === "compaction" || requestKind === "generate") {
                    return {
                        stream: await bridge.runEphemeralRequest({
                            sessionID,
                            requestKind,
                            modelID,
                            variant,
                            prompt: options.prompt,
                            abortSignal: options.abortSignal
                        })
                    };
                }
                const s = bridge.getOrCreateSession(sessionID);
                const existingTurn = s.activeTurn;
                if (existingTurn && existingTurn.dispatchedCallIds.size > 0) {
                    const matchedResults = extractToolResultsFromPrompt(options.prompt, existingTurn.dispatchedCallIds);
                    if (matchedResults.size > 0) {
                        const stream = bridge.createBoundStream(s, existingTurn, options.abortSignal, (controller)=>{
                            while(existingTurn.bufferedParts.length > 0){
                                controller.enqueue(existingTurn.bufferedParts.shift());
                            }
                            const resolvedCalls = [];
                            for (const callId of [
                                ...existingTurn.dispatchedCallIds
                            ]){
                                const res = matchedResults.get(callId);
                                if (!res) continue;
                                existingTurn.dispatchedCallIds.delete(callId);
                                const pending = existingTurn.pendingMcpCalls.get(callId);
                                if (!pending) continue;
                                existingTurn.pendingMcpCalls.delete(callId);
                                if (!pending.resolved) {
                                    pending.resolved = true;
                                    resolvedCalls.push({
                                        pending,
                                        res
                                    });
                                }
                            }
                            let steeringPrefix = "";
                            if (resolvedCalls.length > 0) {
                                const trailing = extractTrailingUserMessages(options.prompt);
                                const prevSent = existingTurn.forwardedSteering?.assistantIndex === trailing.assistantIndex ? existingTurn.forwardedSteering.sent : [];
                                const fresh = trailing.messages.filter((m, idx)=>prevSent[idx] !== m);
                                if (fresh.length > 0) {
                                    existingTurn.forwardedSteering = {
                                        assistantIndex: trailing.assistantIndex,
                                        sent: [
                                            ...trailing.messages
                                        ]
                                    };
                                    steeringPrefix = `<user_steering_message>\n` + `The user sent the following message while this tool was running. Read it carefully and act on it immediately:\n\n` + `${fresh.join("\n\n")}\n` + `</user_steering_message>\n\n`;
                                }
                            }
                            for(let idx = 0; idx < resolvedCalls.length; idx++){
                                const { pending, res } = resolvedCalls[idx];
                                const text = idx === resolvedCalls.length - 1 && steeringPrefix ? `${steeringPrefix}${res.text}` : res.text;
                                pending.resolve({
                                    content: [
                                        {
                                            type: "text",
                                            text
                                        }
                                    ],
                                    isError: res.isError
                                });
                            }
                            if (existingTurn.promptSettled) {
                                if (existingTurn.promptError) {
                                    bridge.finishControllerWithError(existingTurn, existingTurn.promptError);
                                    s.activeTurn = undefined;
                                } else {
                                    bridge.finalizeTurnStop(s, existingTurn);
                                }
                            } else if (!existingTurn.flushTimer && existingTurn.pendingMcpCalls.size > 0) {
                                bridge.scheduleFlushToolCalls(s, existingTurn);
                            }
                        });
                        return {
                            stream
                        };
                    }
                    await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
                } else if (existingTurn) {
                    await bridge.handleInterrupt(sessionID, "Superseded by new prompt");
                }
                if (isSyntheticRestartAfterError(options.prompt)) {
                    return {
                        stream: bridge.createImmediateTextStream("Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.", "restart_skipped")
                    };
                }
                await bridge.loadPersistedCooldown();
                const activeCooldown = bridge.cooldownForModel(modelID);
                if (activeCooldown) {
                    const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000);
                    return {
                        stream: bridge.createImmediateTextStream(`Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`, "circuit_open")
                    };
                }
                bridge.untrackWarmedIdle(sessionID);
                s.foregroundCount = (s.foregroundCount ?? 0) + 1;
                s.lastActivityAt = Date.now();
                try {
                    const settling = s.settlingPrompt;
                    const settlingProc = s.proc;
                    const settlingGeneration = s.startGeneration;
                    if (settling) {
                        let settleTimer;
                        const hung = await Promise.race([
                            settling.then(()=>false, ()=>false),
                            new Promise((resolve)=>{
                                settleTimer = setTimeout(()=>resolve(true), SETTLING_PROMPT_TIMEOUT_MS);
                            })
                        ]);
                        if (settleTimer) clearTimeout(settleTimer);
                        if (hung) {
                            if (settlingProc && !settlingProc.isClosed && s.proc === settlingProc && s.startGeneration === settlingGeneration && s.settlingPrompt === settling) {
                                bridge.intentionallyDisposed.add(settlingProc);
                                bridge.activeProcs.delete(settlingProc);
                                s.proc = undefined;
                                s.acpSessionId = undefined;
                                s.lastModelId = undefined;
                                s.lastModeApplied = undefined;
                                s.lastError = "Previous Antigravity prompt did not settle in time; started a fresh session.";
                                await bridge.runStorageRemove(sessionID);
                                try {
                                    await settlingProc.dispose();
                                } catch  {}
                                if (s.settlingPrompt === settling) s.settlingPrompt = undefined;
                            }
                        }
                    }
                    {
                        const postSettleCooldown = bridge.cooldownForModel(modelID);
                        if (postSettleCooldown) {
                            const secs = Math.ceil((postSettleCooldown.until - Date.now()) / 1000);
                            return {
                                stream: bridge.createImmediateTextStream(`Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${postSettleCooldown.reason}) to protect your account from retry loops.`, "circuit_open")
                            };
                        }
                    }
                    const nonSystemTurnCount = options.prompt.filter((m)=>m.role !== "system").length;
                    const target = resolveAcpModelTarget(bridge.catalog, modelID, variant);
                    const modelChanged = s.lastModelId !== undefined && s.lastModelId !== target.acpModelId;
                    const needsHandoff = hasUnseenNonAcpAssistantHistory(options.prompt) || modelChanged && nonSystemTurnCount > 1;
                    if (needsHandoff) {
                        await bridge.resetSession(sessionID);
                    } else if (s.codeModeEnabled && s.proc && !s.proc.isClosed && (s.preloadedToolCount ?? 0) === 0 && (s.contextSnapshot?.mcpDescriptors.length ?? 0) > 0) {
                        const staleProc = s.proc;
                        bridge.intentionallyDisposed.add(staleProc);
                        bridge.activeProcs.delete(staleProc);
                        s.proc = undefined;
                        s.preloadedToolCount = undefined;
                        try {
                            await staleProc.dispose();
                        } catch  {}
                    }
                    let ensured;
                    try {
                        ensured = await bridge.ensureAcpSession(s);
                    } catch (err) {
                        if (err instanceof PluginDisposedError || bridge.disposed) {
                            return {
                                stream: bridge.createImmediateTextStream("Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.", "plugin_disposed")
                            };
                        }
                        if (err instanceof AgyNotFoundError || err?.code === "ENOENT") {
                            const msg = err instanceof Error ? err.message : String(err);
                            s.lastError = msg;
                            bridge.notifyChanged(sessionID);
                            return {
                                stream: bridge.createImmediateTextStream(msg, "agy_unavailable")
                            };
                        }
                        throw err;
                    }
                    let { proc, acpSessionId, freshSession } = ensured;
                    let ensuredGeneration = s.startGeneration;
                    const applyModelTarget = async ()=>{
                        const procModel = bridge.appliedModelByProc.get(proc);
                        if (freshSession || procModel !== target.acpModelId || s.lastModelId !== target.acpModelId) {
                            let applied = false;
                            try {
                                await proc.setModel(acpSessionId, target.acpModelId);
                                applied = true;
                            } catch  {
                                try {
                                    await proc.setConfigOption(acpSessionId, "model", target.baseModelId);
                                    if (target.thoughtLevel) {
                                        await proc.setConfigOption(acpSessionId, "thought_level", target.thoughtLevel);
                                    }
                                    applied = true;
                                } catch  {
                                    applied = false;
                                }
                            }
                            if (applied) {
                                bridge.appliedModelByProc.set(proc, target.acpModelId);
                                s.lastModelId = target.acpModelId;
                            }
                        }
                    };
                    await applyModelTarget();
                    const isStaleInstall = ()=>s.startGeneration !== ensuredGeneration || s.proc !== undefined && s.proc !== proc || s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId;
                    if (isStaleInstall()) {
                        const retry = await bridge.ensureAcpSession(s);
                        proc = retry.proc;
                        acpSessionId = retry.acpSessionId;
                        freshSession = freshSession || retry.freshSession;
                        ensuredGeneration = s.startGeneration;
                        await applyModelTarget();
                        if (isStaleInstall()) {
                            throw new StaleAcpStartError();
                        }
                    }
                    const hadPendingFresh = s.pendingFreshHandoff === true;
                    const hadFreshStart = freshSession || hadPendingFresh;
                    s.pendingFreshHandoff = undefined;
                    if (hadPendingFresh && !freshSession) {
                        await bridge.runStorageSet(sessionID, acpSessionId);
                    }
                    const basePromptBlocks = needsHandoff || hadFreshStart && nonSystemTurnCount > 1 ? buildTextOnlyHandoffPromptBlocks(options.prompt, {
                        maxChars: 48_000
                    }) : buildThinAcpPromptBlocks(options.prompt);
                    const userInstructions = s.contextSnapshot?.systemText?.trim() ?? "";
                    const shouldSendInstructions = userInstructions.length > 0 && (hadFreshStart || s.lastInstructionsSent !== userInstructions);
                    const promptBlocks = shouldSendInstructions ? [
                        {
                            type: "text",
                            text: `<workspace_instructions>\n${userInstructions}\n</workspace_instructions>\n`
                        },
                        ...basePromptBlocks
                    ] : basePromptBlocks;
                    const turn = {
                        bufferedParts: [],
                        partSeq: 0,
                        activeNativeTools: new Set(),
                        relayedUpdateIds: new Set(),
                        pendingMcpCalls: new Map(),
                        dispatchedCallIds: new Set(),
                        promptSettled: false
                    };
                    s.activeTurn = turn;
                    bridge.notifyChanged(sessionID);
                    const stream = bridge.createBoundStream(s, turn, options.abortSignal, ()=>{
                        const runPrompt = (blocks)=>{
                            const pending = proc.prompt(acpSessionId, blocks);
                            const tracked = pending.then(()=>{
                                if (s.settlingPrompt === tracked) s.settlingPrompt = undefined;
                            }, ()=>{
                                if (s.settlingPrompt === tracked) s.settlingPrompt = undefined;
                            });
                            s.settlingPrompt = tracked;
                            pending.then((res)=>{
                                if (turn.abortedOnApiError || bridge.disposed || options.abortSignal?.aborted) return;
                                if (turn.transientStreamError) {
                                    const transientMsg = turn.transientStreamError;
                                    turn.transientStreamError = undefined;
                                    const retries = turn.transientRetries ?? 0;
                                    if (retries < 3 && !proc.isClosed && s.activeTurn === turn) {
                                        turn.transientRetries = retries + 1;
                                        const retryBlocks = turn.relayedUpdateIds.size > 0 ? [
                                            {
                                                type: "text",
                                                text: "Continue from the last tool result."
                                            }
                                        ] : promptBlocks;
                                        setTimeout(()=>{
                                            if (bridge.disposed || options.abortSignal?.aborted || proc.isClosed || s.activeTurn !== turn) {
                                                return;
                                            }
                                            runPrompt(retryBlocks);
                                        }, 1500 * (retries + 1));
                                        return;
                                    }
                                    turn.promptSettled = true;
                                    const error = new Error(transientMsg);
                                    turn.promptError = error;
                                    s.lastError = error.message;
                                    const awaitingToolResult = !turn.controller && turn.dispatchedCallIds.size > 0;
                                    if (!awaitingToolResult) {
                                        bridge.finishControllerWithError(turn, error);
                                        if (s.activeTurn === turn) s.activeTurn = undefined;
                                    }
                                    bridge.notifyChanged(sessionID);
                                    return;
                                }
                                turn.promptSettled = true;
                                turn.promptResult = res;
                                if (shouldSendInstructions) {
                                    s.lastInstructionsSent = userInstructions;
                                }
                                s.lastError = null;
                                if (turn.flushTimer) {
                                    clearTimeout(turn.flushTimer);
                                    turn.flushTimer = undefined;
                                }
                                if (turn.dispatchedCallIds.size === 0 && turn.controller) {
                                    bridge.finalizeTurnStop(s, turn);
                                }
                            }).catch((err)=>{
                                if (turn.abortedOnApiError || bridge.disposed) return;
                                turn.promptSettled = true;
                                const error = err instanceof Error ? err : new Error(String(err));
                                turn.promptError = error;
                                if (API_ERROR_ABORT_PATTERN.test(error.message)) {
                                    turn.abortedOnApiError = true;
                                    if (isGlobalBreakerError(error.message)) {
                                        const rec = bridge.tripCircuitBreaker(error.message, "global");
                                        s.lastError = rec.reason;
                                        void bridge.runStorageRemove(sessionID);
                                        bridge.intentionallyDisposed.add(proc);
                                        bridge.activeProcs.delete(proc);
                                        if (s.proc === proc) {
                                            s.proc = undefined;
                                            s.acpSessionId = undefined;
                                        }
                                        s.lastModelId = undefined;
                                        s.lastModeApplied = undefined;
                                        s.settlingPrompt = undefined;
                                        proc.killImmediate();
                                        bridge.finishTurnCleanStop(s, turn, `Antigravity ACP halted immediately after upstream API error to prevent retry loops:\n${error.message}`, "api_error_halted");
                                    } else {
                                        const rec = bridge.tripCircuitBreaker(error.message, quotaBucketForModel(s.lastModelId ?? modelID));
                                        s.lastError = rec.reason;
                                        if (!proc.isClosed) {
                                            proc.notifyCancel(acpSessionId);
                                        }
                                        bridge.finishTurnCleanStop(s, turn, `Antigravity ACP halted this turn on a quota error (60s cooldown for this model pool — other pools are unaffected, switch models to continue immediately):\n${error.message}`, "quota_cooldown");
                                    }
                                    bridge.notifyChanged(sessionID);
                                    return;
                                }
                                if (turn.flushTimer) {
                                    clearTimeout(turn.flushTimer);
                                    turn.flushTimer = undefined;
                                }
                                for (const c of turn.pendingMcpCalls.values()){
                                    if (!c.resolved) {
                                        c.resolved = true;
                                        c.resolve({
                                            content: [
                                                {
                                                    type: "text",
                                                    text: error.message
                                                }
                                            ],
                                            isError: true
                                        });
                                    }
                                }
                                turn.pendingMcpCalls.clear();
                                const awaitingToolResult = !turn.controller && turn.dispatchedCallIds.size > 0;
                                s.lastError = error.message;
                                if (!awaitingToolResult) {
                                    turn.dispatchedCallIds.clear();
                                    bridge.finishControllerWithError(turn, error);
                                    if (s.activeTurn === turn) s.activeTurn = undefined;
                                }
                                bridge.notifyChanged(sessionID);
                            });
                        };
                        runPrompt(promptBlocks);
                    });
                    return {
                        stream
                    };
                } finally{
                    s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1);
                    s.lastActivityAt = Date.now();
                }
            }
        };
    }
}
