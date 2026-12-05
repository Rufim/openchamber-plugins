"use strict";
const web = require("solid-js/web");
const solidJs = require("solid-js");
require("solid-js/store");
const Registry = {
  /**
   * Creates a registry token.
   *
   * @param id - The registry's id; start it with your plugin's id.
   */
  define: (id) => ({ kind: "registry", id })
};
const Command = Registry.define("command");
const ComposerPill = Registry.define("composer-pill");
const Style = Registry.define("style");
solidJs.createContext();
solidJs.createContext();
solidJs.createContext();
solidJs.createContext();
function define$1(plugin) {
  return plugin;
}
function define(definition) {
  const reserved = Object.values(definition.methods).flatMap((method) => Object.keys(method.errors ?? {})).find((name) => name.startsWith("rpc."));
  if (reserved)
    throw new Error(`RPC error names starting with "rpc." are reserved: ${reserved}`);
  return definition;
}
const sessionIdSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" }
  },
  required: ["sessionID"],
  additionalProperties: false
};
const stateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    mode: { type: "string", enum: ["auto", "accept-edits", "default", "plan"] },
    codeModeEnabled: { type: "boolean" },
    starting: { type: "boolean" },
    acpSessionId: { anyOf: [{ type: "string" }, { type: "null" }] },
    connected: { type: "boolean" },
    busy: { type: "boolean" },
    modelCount: { type: "number" },
    relayedToolCount: { type: "number" },
    lastError: { anyOf: [{ type: "string" }, { type: "null" }] },
    cooldownUntil: { anyOf: [{ type: "number" }, { type: "null" }] }
  },
  required: [
    "sessionID",
    "mode",
    "codeModeEnabled",
    "starting",
    "acpSessionId",
    "connected",
    "busy",
    "modelCount",
    "relayedToolCount",
    "lastError",
    "cooldownUntil"
  ],
  additionalProperties: false
};
const AcpRpc = define({
  id: "antigravity-acp",
  methods: {
    getState: {
      input: sessionIdSchema,
      output: stateSchema
    },
    setMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: ["auto", "accept-edits", "default", "plan"] }
        },
        required: ["sessionID", "mode"],
        additionalProperties: false
      },
      output: stateSchema
    },
    setCodeMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          codeModeEnabled: { type: "boolean" }
        },
        required: ["sessionID", "codeModeEnabled"],
        additionalProperties: false
      },
      output: stateSchema
    },
    resetSession: {
      input: sessionIdSchema,
      output: stateSchema
    },
    warmSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" }
        },
        additionalProperties: false
      },
      output: stateSchema
    },
    reloadModels: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          modelCount: { type: "number" }
        },
        required: ["modelCount"],
        additionalProperties: false
      }
    }
  },
  events: {}
});
var _tmpl$ = /* @__PURE__ */ web.template(`<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><p class=agy-hint>MCP-only mode: attaches the OpenCode MCP relay server with host tools and Code Mode.</p></div><div class=agy-actions>`), _tmpl$2 = /* @__PURE__ */ web.template(`<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>`), _tmpl$3 = /* @__PURE__ */ web.template(`<span class=agy-check-icon aria-hidden=true>`), _tmpl$4 = /* @__PURE__ */ web.template(`<button type=button class=agy-seg-btn><span>`);
const ACP_PROVIDER_ID = "antigravity-acp";
const ERROR_BACKOFF_MS = 1e4;
const MODE_LABELS = {
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan"
};
const MODE_OPTIONS = [{
  id: "auto",
  label: "Auto",
  detail: "Approves edits and shell commands automatically."
}, {
  id: "accept-edits",
  label: "Accept edits",
  detail: "Approves file edits; prompts before shell commands."
}, {
  id: "default",
  label: "Ask",
  detail: "Prompts before file edits and shell commands."
}, {
  id: "plan",
  label: "Plan",
  detail: "Creates a plan before executing changes."
}];
function fmtErr(e) {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    const s = JSON.stringify(e);
    return s === void 0 ? String(e) : s;
  } catch {
    return String(e);
  }
}
const css = `
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`;
const gui = define$1({
  setup(ctx) {
    ctx.add(Style, css);
    const getRpc = () => ctx.client.rpc(AcpRpc);
    const signals = /* @__PURE__ */ new Map();
    const loaded = /* @__PURE__ */ new Set();
    const inFlight = /* @__PURE__ */ new Set();
    const failedAt = /* @__PURE__ */ new Map();
    const warmedSessions = /* @__PURE__ */ new Set();
    const startingPollTimers = /* @__PURE__ */ new Map();
    const startingPollAttempts = /* @__PURE__ */ new Map();
    const requestGen = /* @__PURE__ */ new Map();
    const appliedGen = /* @__PURE__ */ new Map();
    const fetchStatePromises = /* @__PURE__ */ new Map();
    const sessionDirs = /* @__PURE__ */ new Map();
    const rememberDir = (sessionID, directory) => {
      if (directory) {
        sessionDirs.set(sessionID, directory);
        return directory;
      }
      return sessionDirs.get(sessionID);
    };
    const nextGen = (sessionID) => {
      const g = (requestGen.get(sessionID) ?? 0) + 1;
      requestGen.set(sessionID, g);
      return g;
    };
    const getSessionSignal = (sessionID) => {
      let entry = signals.get(sessionID);
      if (!entry) {
        entry = solidJs.createSignal(void 0);
        signals.set(sessionID, entry);
      }
      return entry;
    };
    const buildOpts = (directory) => ({
      ...directory ? {
        location: {
          directory
        }
      } : {},
      signal: ctx.signal
    });
    const updateSessionState = (sessionID, next, gen, directory) => {
      const resolvedDir = rememberDir(sessionID, directory);
      if (gen !== void 0) {
        const applied = appliedGen.get(sessionID) ?? 0;
        if (gen < applied) return;
        appliedGen.set(sessionID, gen);
      } else {
        appliedGen.set(sessionID, requestGen.get(sessionID) ?? 0);
      }
      const [readState, setState] = getSessionSignal(sessionID);
      const prev = solidJs.untrack(readState);
      loaded.add(sessionID);
      failedAt.delete(sessionID);
      setState(next);
      if (prev?.starting && !next.starting && !next.connected) {
        warmedSessions.delete(sessionID);
      }
      if (!next.starting) startingPollAttempts.delete(sessionID);
      if (next.starting && !ctx.signal.aborted) {
        solidJs.untrack(() => scheduleStartingPoll(sessionID, resolvedDir));
      }
    };
    const fetchState = (sessionID, directory, force = false) => {
      if (!sessionID || ctx.signal.aborted) return Promise.resolve();
      const resolvedDir = rememberDir(sessionID, directory);
      if (!force) {
        if (loaded.has(sessionID) || inFlight.has(sessionID)) return Promise.resolve();
        const lastFail = failedAt.get(sessionID);
        if (lastFail !== void 0 && Date.now() - lastFail < ERROR_BACKOFF_MS) return Promise.resolve();
      }
      const gen = nextGen(sessionID);
      inFlight.add(sessionID);
      const p = getRpc().getState({
        sessionID
      }, buildOpts(resolvedDir)).then((next) => {
        if (ctx.signal.aborted) return;
        updateSessionState(sessionID, next, gen, resolvedDir);
      }).catch(() => {
        failedAt.set(sessionID, Date.now());
      }).finally(() => {
        inFlight.delete(sessionID);
      });
      fetchStatePromises.set(sessionID, p);
      void p.finally(() => {
        if (fetchStatePromises.get(sessionID) === p) fetchStatePromises.delete(sessionID);
      });
      return p;
    };
    const scheduleInitialFetch = (sessionID, directory) => {
      if (!sessionID || loaded.has(sessionID) || inFlight.has(sessionID)) return;
      const lastFail = failedAt.get(sessionID);
      if (lastFail !== void 0 && Date.now() - lastFail < ERROR_BACKOFF_MS) return;
      queueMicrotask(() => {
        solidJs.untrack(() => fetchState(sessionID, directory, false));
      });
    };
    const warmAcpSession = (sessionID, directory) => {
      if (!sessionID || ctx.signal.aborted) return;
      const resolvedDir = rememberDir(sessionID, directory);
      if (warmedSessions.has(sessionID)) {
        const cur = solidJs.untrack(() => getSessionSignal(sessionID)[0]());
        if (cur?.connected || cur?.starting) return;
        warmedSessions.delete(sessionID);
      }
      warmedSessions.add(sessionID);
      const gen = nextGen(sessionID);
      void getRpc().warmSession({
        sessionID
      }, buildOpts(resolvedDir)).then((next) => {
        if (ctx.signal.aborted) return;
        if (!next.starting && !next.connected) {
          warmedSessions.delete(sessionID);
        }
        updateSessionState(sessionID, next, gen, resolvedDir);
      }).catch(() => {
        warmedSessions.delete(sessionID);
      });
    };
    const scheduleStartingPoll = (sessionID, directory) => {
      const resolvedDir = rememberDir(sessionID, directory);
      if (!sessionID || ctx.signal.aborted || startingPollTimers.has(sessionID)) return;
      const attempts = startingPollAttempts.get(sessionID) ?? 0;
      startingPollAttempts.set(sessionID, attempts + 1);
      const delay = Math.min(1500 * Math.pow(2, attempts), 12e3);
      startingPollTimers.set(sessionID, setTimeout(() => {
        startingPollTimers.delete(sessionID);
        if (ctx.signal.aborted) return;
        const cur = solidJs.untrack(() => getSessionSignal(sessionID)[0]());
        if (!cur?.starting) {
          startingPollAttempts.delete(sessionID);
          return;
        }
        const run = () => fetchState(sessionID, resolvedDir, true);
        const inFlightPoll = fetchStatePromises.get(sessionID);
        const after = inFlightPoll ? inFlightPoll.then(run, run) : run();
        void after.finally(() => {
          if (ctx.signal.aborted) return;
          const latest = solidJs.untrack(() => getSessionSignal(sessionID)[0]());
          if (latest?.starting) solidJs.untrack(() => scheduleStartingPoll(sessionID, directory));
        });
      }, delay));
    };
    function AcpControlsPopover(input) {
      const uid = solidJs.createUniqueId();
      const [modeSaving, setModeSaving] = solidJs.createSignal(null);
      const [reloading, setReloading] = solidJs.createSignal(false);
      const [actionError, setActionError] = solidJs.createSignal(null);
      const [now, setNow] = solidJs.createSignal(Date.now());
      const sessionID = () => input.session.id;
      const directory = () => input.session.directory;
      const state = () => getSessionSignal(sessionID())[0]();
      solidJs.createEffect(() => {
        const sid = sessionID();
        const dir = directory();
        solidJs.untrack(() => fetchState(sid, dir, true));
      });
      solidJs.createEffect(() => {
        const until = state()?.cooldownUntil;
        if (!until || until <= Date.now()) return;
        setNow(Date.now());
        const id = setInterval(() => {
          const t = Date.now();
          setNow(t);
          if (t >= until) clearInterval(id);
        }, 1e3);
        solidJs.onCleanup(() => clearInterval(id));
      });
      const activeMode = () => state()?.mode ?? "auto";
      const activeModeMeta = () => MODE_OPTIONS.find((m) => m.id === activeMode()) ?? MODE_OPTIONS[0];
      const cooldownSeconds = () => {
        const until = state()?.cooldownUntil;
        if (!until) return 0;
        const rem = until - now();
        return rem > 0 ? Math.ceil(rem / 1e3) : 0;
      };
      const dotState = () => {
        const st = state();
        if (st?.busy) return "busy";
        if (st?.starting) return "busy";
        if (cooldownSeconds() > 0) return "cooldown";
        if (st?.lastError) return "error";
        if (st?.connected) return "connected";
        return "idle";
      };
      const statusText = () => {
        const st = state();
        if (st?.busy) return "Running";
        if (st?.starting) return "Starting...";
        const secs = cooldownSeconds();
        if (secs > 0) return `Cooldown · ${secs}s`;
        if (st?.lastError) return "Error";
        if (st?.connected) return "Connected";
        return "Standby";
      };
      const alertInfo = () => {
        const localErr = actionError();
        if (localErr) return {
          tone: "danger",
          text: localErr
        };
        const secs = cooldownSeconds();
        const st = state();
        if (secs > 0) {
          return {
            tone: "warning",
            text: `Circuit breaker paused requests for ${secs}s after upstream API error${st?.lastError ? `: ${st.lastError}` : "."}`
          };
        }
        if (st?.lastError) return {
          tone: "danger",
          text: st.lastError
        };
        return void 0;
      };
      const bridgeBadgeText = () => {
        const st = state();
        return st && st.relayedToolCount > 0 ? `Code Mode (${st.relayedToolCount})` : "Code Mode";
      };
      const selectMode = async (mode) => {
        if (modeSaving() !== null || activeMode() === mode) return;
        const sid = sessionID();
        const dir = directory();
        setActionError(null);
        setModeSaving(mode);
        const gen = nextGen(sid);
        try {
          const next = await getRpc().setMode({
            sessionID: sid,
            mode
          }, buildOpts(dir));
          updateSessionState(sid, next, gen);
        } catch (err) {
          setActionError(fmtErr(err));
        } finally {
          setModeSaving(null);
        }
      };
      const handleReloadModels = async () => {
        if (reloading()) return;
        const sid = sessionID();
        const dir = directory();
        setActionError(null);
        setReloading(true);
        try {
          const res = await getRpc().reloadModels({}, buildOpts(dir));
          void fetchState(sid, dir, true);
          ctx.toast.show({
            title: "Antigravity models refreshed",
            description: `${res.modelCount} models available`,
            variant: "success"
          });
        } catch (err) {
          setActionError(fmtErr(err));
        } finally {
          setReloading(false);
        }
      };
      const modeHeadingId = `${uid}-mode`;
      const modeHintId = `${uid}-mode-hint`;
      return (() => {
        var _el$ = _tmpl$(), _el$2 = _el$.firstChild, _el$3 = _el$2.firstChild, _el$4 = _el$3.firstChild, _el$5 = _el$4.nextSibling, _el$6 = _el$3.nextSibling, _el$7 = _el$6.firstChild, _el$8 = _el$2.nextSibling, _el$9 = _el$8.firstChild, _el$0 = _el$9.firstChild, _el$1 = _el$9.nextSibling, _el$10 = _el$1.nextSibling, _el$11 = _el$8.nextSibling, _el$12 = _el$11.firstChild, _el$13 = _el$12.firstChild, _el$14 = _el$13.nextSibling, _el$15 = _el$11.nextSibling;
        web.insert(_el$5, statusText);
        web.insert(_el$7, bridgeBadgeText);
        web.insert(_el$, web.createComponent(solidJs.Show, {
          get when() {
            return alertInfo();
          },
          children: (info) => (() => {
            var _el$16 = _tmpl$2(), _el$17 = _el$16.firstChild, _el$18 = _el$17.nextSibling;
            web.insert(_el$17, web.createComponent(ctx.ui.Icon, {
              get name() {
                return info().tone === "warning" ? "warning" : "circle-exclamation";
              },
              size: "small"
            }));
            web.insert(_el$18, () => info().text);
            web.effect((_p$) => {
              var _v$ = info().tone, _v$2 = info().text;
              _v$ !== _p$.e && web.setAttribute(_el$16, "data-tone", _p$.e = _v$);
              _v$2 !== _p$.t && web.setAttribute(_el$16, "title", _p$.t = _v$2);
              return _p$;
            }, {
              e: void 0,
              t: void 0
            });
            return _el$16;
          })()
        }), _el$8);
        web.setAttribute(_el$0, "id", modeHeadingId);
        web.setAttribute(_el$1, "aria-labelledby", modeHeadingId);
        web.insert(_el$1, web.createComponent(solidJs.For, {
          each: MODE_OPTIONS,
          children: (opt) => {
            const selected = () => activeMode() === opt.id;
            const saving = () => modeSaving() === opt.id;
            return (() => {
              var _el$19 = _tmpl$4(), _el$20 = _el$19.firstChild;
              _el$19.$$click = () => void selectMode(opt.id);
              web.setAttribute(_el$19, "aria-describedby", modeHintId);
              web.insert(_el$20, () => opt.label);
              web.insert(_el$19, web.createComponent(solidJs.Show, {
                get when() {
                  return !saving();
                },
                get fallback() {
                  return web.createComponent(ctx.ui.Loader, {
                    size: "small"
                  });
                },
                get children() {
                  return web.createComponent(solidJs.Show, {
                    get when() {
                      return selected();
                    },
                    get children() {
                      var _el$21 = _tmpl$3();
                      web.insert(_el$21, web.createComponent(ctx.ui.Icon, {
                        name: "check-small",
                        size: "small"
                      }));
                      return _el$21;
                    }
                  });
                }
              }), null);
              web.effect((_p$) => {
                var _v$3 = selected(), _v$4 = modeSaving() !== null;
                _v$3 !== _p$.e && web.setAttribute(_el$19, "aria-pressed", _p$.e = _v$3);
                _v$4 !== _p$.t && (_el$19.disabled = _p$.t = _v$4);
                return _p$;
              }, {
                e: void 0,
                t: void 0
              });
              return _el$19;
            })();
          }
        }));
        web.setAttribute(_el$10, "id", modeHintId);
        web.insert(_el$10, () => activeModeMeta().detail);
        web.insert(_el$14, bridgeBadgeText);
        web.insert(_el$15, web.createComponent(ctx.ui.Button, {
          size: "small",
          variant: "neutral",
          icon: "refresh",
          get busy() {
            return reloading();
          },
          "class": "agy-action-btn",
          onClick: () => void handleReloadModels(),
          get children() {
            return `Models (${state()?.modelCount ?? 9})`;
          }
        }));
        web.effect(() => web.setAttribute(_el$4, "data-state", dotState()));
        return _el$;
      })();
    }
    ctx.add(ComposerPill, {
      id: "controls",
      order: -10,
      show(input) {
        const model = input.screen.composer.model();
        if (model?.providerID !== ACP_PROVIDER_ID) return void 0;
        const sessionID = input.session.id;
        const directory = input.session.directory;
        const [readState] = solidJs.untrack(() => getSessionSignal(sessionID));
        scheduleInitialFetch(sessionID, directory);
        solidJs.untrack(() => warmAcpSession(sessionID, directory));
        const state = readState();
        const activeMode = state?.mode ?? "auto";
        const cooldownActive = Boolean(state?.cooldownUntil && state.cooldownUntil > Date.now());
        if (state?.starting) {
          solidJs.untrack(() => scheduleStartingPoll(sessionID, directory));
        }
        let label = `ACP · ${MODE_LABELS[activeMode]}`;
        let tone;
        if (state?.busy) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Running`;
          tone = "success";
        } else if (state?.starting) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Starting...`;
        } else if (cooldownActive) {
          label = "ACP · Cooldown";
          tone = "warning";
        } else if (state?.lastError) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Error`;
          tone = "danger";
        } else if (state?.connected) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Connected`;
          tone = "success";
        }
        return {
          icon: "brain",
          label,
          title: "Antigravity ACP",
          tone
        };
      },
      menu: (input) => AcpControlsPopover(input)
    });
    const currentSessionTarget = () => {
      const cur = ctx.sessions.current();
      if (!cur) return void 0;
      const directory = cur.directory ?? cur.location?.directory;
      return {
        sessionID: cur.id,
        directory
      };
    };
    ctx.add(Command, () => ({
      id: "reset",
      title: "Antigravity ACP: Reset Session",
      section: "session",
      slash: {
        name: "agy-reset"
      },
      run: async () => {
        const target = currentSessionTarget();
        if (!target) return;
        const gen = nextGen(target.sessionID);
        const next = await getRpc().resetSession({
          sessionID: target.sessionID
        }, buildOpts(target.directory));
        updateSessionState(target.sessionID, next, gen);
        ctx.toast.show({
          title: "Antigravity ACP session reset",
          variant: "success"
        });
      }
    }));
    ctx.add(Command, () => ({
      id: "reload",
      title: "Antigravity ACP: Reload Models",
      section: "model",
      slash: {
        name: "agy-reload"
      },
      run: async () => {
        const target = currentSessionTarget();
        const res = await getRpc().reloadModels({}, buildOpts(target?.directory));
        if (target) void fetchState(target.sessionID, target.directory, true);
        ctx.toast.show({
          title: "Antigravity models refreshed",
          description: `${res.modelCount} models available`,
          variant: "success"
        });
      }
    }));
    return () => {
      signals.clear();
      loaded.clear();
      inFlight.clear();
      failedAt.clear();
      warmedSessions.clear();
      requestGen.clear();
      appliedGen.clear();
      fetchStatePromises.clear();
      sessionDirs.clear();
      for (const t of startingPollTimers.values()) clearTimeout(t);
      startingPollTimers.clear();
      startingPollAttempts.clear();
    };
  }
});
web.delegateEvents(["click"]);
module.exports = gui;
