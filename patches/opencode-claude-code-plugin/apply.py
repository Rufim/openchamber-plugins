#!/usr/bin/env python3
"""Наложить локальные правки на бандл плагина opencode-claude-code-plugin.

Девять правок в бандле + точка входа для opencode 2, каждая с проверкой якоря:
если апстрим изменил соответствующий код, скрипт падает с внятной ошибкой, а
не тихо оставляет бандл без правки. Повторный запуск безопасен — каждая правка
проверяет свой версионированный маркер, а бандл пишется атомарно с сохранением
прав доступа.

Использование:  apply.py <путь к package/dist/index.js>
Проверено: правки 01–05 — 0.18.3, 0.52.0, 0.61.0 и 0.81.0;
           правка 06 — на версиях с линией Opus 5 (0.81.0);
           правки 07–10 — на версии 0.81.0.
"""
import os
import re
import stat
import sys
import tempfile


class PatchError(Exception):
    pass


def edit(src, old, new, what, *, count=1):
    found = src.count(old)
    if found != count:
        raise PatchError(
            f'{what}: ожидалось вхождений якоря — {count}, найдено {found}. '
            f'Апстрим изменил этот код, правку нужно вывести заново.'
        )
    return src.replace(old, new, count)


def edit_re(src, pattern, repl, what, *, count=1):
    matches = list(re.finditer(pattern, src))
    if len(matches) != count:
        raise PatchError(
            f'{what}: ожидалось вхождений шаблона — {count}, найдено {len(matches)}. '
            f'Апстрим изменил этот код, правку нужно вывести заново.'
        )
    return re.sub(pattern, lambda _m: repl, src, count=count)


def replace_single(src, pattern, build, what):
    matches = list(re.finditer(pattern, src))
    if len(matches) != 1:
        raise PatchError(
            f'{what}: ожидалось ровно 1 вхождение шаблона, найдено {len(matches)}. '
            f'Апстрим изменил этот код, правку нужно вывести заново.'
        )
    m = matches[0]
    return src[:m.start()] + build(m) + src[m.end():]


def assert_no_symbol_collision(src, symbols, what):
    for sym in symbols:
        if re.search(rf'\b(?:var|let|const|function)\s+{re.escape(sym)}\b', src):
            raise PatchError(f'{what}: коллизия имени `{sym}` с апстрим-бандлом.')


def check_versioned_marker(src, current_marker, legacy_markers, what):
    if current_marker in src:
        return True
    for legacy in legacy_markers:
        if legacy in src:
            raise PatchError(
                f'{what}: бандл пропатчен прошлой редакцией apply.py — '
                f'переустановите чистый бандл из архива и запустите apply.py заново.'
            )
    return False


# ---------------------------------------------------------------- 01 globs ---

def patch_globs(s):
    """Шаблоны в proxyOpencodeTools: `openchamber*` вместо перечисления имён."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 01 globs v2',
        ['// PATCH(local): glob entries.'],
        '01 шаблоны в proxyOpencodeTools',
    ):
        return s, 'уже наложена'
    old_loop = """  for (const raw of requested) {
    const name = String(raw).trim();
    if (!name) continue;
    const item = byLowerId.get(name.toLowerCase());"""
    new_loop = """  const defFromItem = (item) => ({
    name: item.id,
    description: typeof item.description === "string" ? item.description : "",
    inputSchema: item.parameters && typeof item.parameters === "object" ? item.parameters : { type: "object", properties: {} }
  });
  for (const raw of requested) {
    const name = String(raw).trim();
    if (!name) continue;
    // PATCH(local): 01 globs v2 — glob entries for proxyOpencodeTools.
    // `execute` (Code Mode) is never matched by a glob: forwarding it stays explicit.
    if (name.includes("*")) {
      const re = new RegExp(
        `^${name.split("*").map((part) => part.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")).join(".*")}$`,
        "i"
      );
      let matchedAny = false;
      for (const item of byLowerId.values()) {
        if (item.id === "execute") continue;
        if (!re.test(item.id)) continue;
        matchedAny = true;
        if (taken.has(item.id)) {
          collided.push(item.id);
          continue;
        }
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(defFromItem(item));
      }
      if (!matchedAny) unknown.push(name);
      continue;
    }
    const item = byLowerId.get(name.toLowerCase());"""
    s = edit(s, old_loop, new_loop, '01 шаблоны в proxyOpencodeTools')

    old_exact = """    out.push({
      name: item.id,
      description: typeof item.description === "string" ? item.description : "",
      inputSchema: item.parameters && typeof item.parameters === "object" ? item.parameters : { type: "object", properties: {} }
    });"""
    # Optional cosmetic deduplication in the exact-match branch
    if old_exact in s:
        s = edit(s, old_exact, '    out.push(defFromItem(item));', '01 единый defFromItem в точной ветке')
    return s


# ------------------------------------------------------------- 02 watchdog ---

def patch_watchdog(s):
    """Окно ожидания первого токена: 90 с до init, 240 с после init."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 02 watchdog v2',
        ['// PATCH(local): upstream default is 9e4 (90s).'],
        '02 таймаут start watchdog',
    ):
        return s, 'уже наложена'
    old = """function resolveStartWatchdogMs() {
  const env = process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  const parsed = env ? Number.parseInt(env, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 9e4;
}"""
    new = """function resolveStartWatchdogMs() {
  const env = process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  const parsed = env ? Number.parseInt(env, 10) : NaN;
  // PATCH(local): 02 watchdog v2 — post-init default 240s for slow first tokens.
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24e4;
}"""
    s = edit(s, old, new, '02 таймаут start watchdog')

    old_delay = """function startWatchdogDelayMs(configuredMs, beforeInit, mcpTimeoutMs = effectiveSpawnMcpTimeoutMs()) {
  return beforeInit ? Math.max(configuredMs, mcpTimeoutMs + START_WATCHDOG_INIT_MARGIN_MS) : configuredMs;
}"""
    new_delay = """function startWatchdogDelayMs(configuredMs, beforeInit, mcpTimeoutMs = effectiveSpawnMcpTimeoutMs()) {
  // PATCH(local): 02 watchdog v2 — keep pre-init wait at 90s unless a valid positive env override is set.
  const rawEnv = process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  const parsedEnv = rawEnv ? Number.parseInt(rawEnv, 10) : NaN;
  const envOverride = Number.isFinite(parsedEnv) && parsedEnv > 0;
  const preInitBase = envOverride ? configuredMs : Math.min(configuredMs, 9e4);
  return beforeInit ? Math.max(preInitBase, mcpTimeoutMs + START_WATCHDOG_INIT_MARGIN_MS) : configuredMs;
}"""
    s = edit(s, old_delay, new_delay, '02 ограничение pre-init start watchdog')
    return s


# ----------------------------------------------------------- 03 todo hint ----

TODO_HINT = '''// PATCH(local): 03 todo hint v1 — sibling of SUBAGENT_DISPATCH_HINT for
// `mcp__opencode_proxy__todowrite` so the model renders opencode's plan widget.
var TODO_PROXY_HINT = `## Task plans

The task plan in this environment goes through exactly one tool: \\`mcp__opencode_proxy__todowrite\\`.

- For any task with three or more steps, or any multi-file change, write the plan with \\`mcp__opencode_proxy__todowrite\\` and keep it updated as you go: exactly one item \\`in_progress\\`, finished items marked \\`completed\\` immediately.
- If that tool is not in your visible tool list it is deferred \\u2014 load it with ToolSearch (\\`select:mcp__opencode_proxy__todowrite\\`), then call it by its FULL name.
- This renders opencode's native plan widget, which is what the operator sees. A plan kept only as prose in your reply is invisible to them.
- Claude Code's built-in TaskCreate/TaskUpdate/TaskList, when present, keep a separate local list that does NOT reach the operator's UI. Prefer the proxy.`;
'''


def patch_todo_hint(s):
    """Подсказка про план задач — иначе модель ведёт план текстом."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 03 todo hint v1',
        ['var TODO_PROXY_HINT ='],
        '03 подсказка про план задач',
    ):
        return s, 'уже наложена'
    s = edit(s, 'var CLAUDE_CLI_CONTEXT_NOTE = ', TODO_HINT + 'var CLAUDE_CLI_CONTEXT_NOTE = ',
             '03 объявление TODO_PROXY_HINT')
    s = edit(
        s,
        """                  ...wiring.questionProxyActive ? [QUESTION_PROXY_HINT] : []
                ],""",
        """                  ...wiring.questionProxyActive ? [QUESTION_PROXY_HINT] : [],
                  ...wiring.opencodeToolDefs.some((t) => t.name === "todowrite") ? [TODO_PROXY_HINT] : []
                ],""",
        '03 подключение подсказки (интерактивный путь)',
    )
    s = edit(
        s,
        """                  ...questionProxyActive ? [QUESTION_PROXY_HINT] : [],
                  ...self.config.hostApi === "v2\"""",
        """                  ...questionProxyActive ? [QUESTION_PROXY_HINT] : [],
                  ...opencodeToolDefs.some((t) => t.name === "todowrite") ? [TODO_PROXY_HINT] : [],
                  ...self.config.hostApi === "v2\"""",
        '03 подключение подсказки (обычный путь)',
    )
    return s


# --------------------------------------------------------- 04 ошибки прокси ---

def patch_proxy_errors(s):
    """Провал прокси-инструмента должен приходить как ошибка, а не как текст."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 04 proxy errors v1',
        ['// PATCH(local): failure outputs used to fall through'],
        '04 ошибки прокси-инструментов',
    ):
        return s, 'уже наложена'
    old = """      if (output.type === "json") {
        return {
          kind: "text",
          text: JSON.stringify(output.value)
        };
      }
      if (output.type === "content" && Array.isArray(output.value)) {"""
    new = """      if (output.type === "json") {
        return {
          kind: "text",
          text: JSON.stringify(output.value)
        };
      }
      // PATCH(local): 04 proxy errors v1 — map failure outputs to MCP error kind.
      if (output.type === "error-text") {
        return {
          kind: "error",
          message: String(output.value ?? "tool failed without a message")
        };
      }
      if (output.type === "error-json") {
        return {
          kind: "error",
          message: JSON.stringify(output.value)
        };
      }
      if (output.type === "execution-denied") {
        return {
          kind: "error",
          message: `The operator denied this tool call: ${String(output.reason ?? "no reason given")}. Do not retry it unchanged; pick another approach or ask the operator.`
        };
      }
      if (output.type === "content" && Array.isArray(output.value)) {"""
    return edit(s, old, new, '04 результат упавшего прокси-инструмента')


# ------------------------------------------------------- 05 лимит истории -----

def patch_history_cap(s):
    """Общий потолок переигрываемой истории при старте без --resume.

    В 0.81.0+ апстрим сам ввёл MAX_REPLAY_TOTAL_CHARS в renderReplay() —
    тогда правка пропускается.
    """
    if 'MAX_REPLAY_TOTAL_CHARS' in s and 'function renderReplay(' in s:
        return s, 'уже в апстриме'
    if 'fresh-session history capped' in s:
        return s, 'уже наложена'
    old = """  for (let i = 0; i < conversationMessages.length - 1; i++) {
    const msg = conversationMessages[i];
    const role = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "Tool";
    const { text } = renderMessageContentForCompaction(msg);
    if (text.trim()) {
      const max = i === lastAssistant ? MAX_REPLAY_LAST_REPLY_CHARS : MAX_REPLAY_MESSAGE_CHARS;
      historyParts.push(`${role}: ${clipMiddle(text, max)}`);
    }
  }
  if (historyParts.length === 0) {
    return null;
  }
  return historyParts.join("\\n\\n");
}"""
    new = """  // PATCH(local): 05 history cap v1 — enforce MAX_HISTORY_CHARS across replay.
  let total = 0;
  let droppedOldest = 0;
  for (let i = conversationMessages.length - 2; i >= 0; i--) {
    const msg = conversationMessages[i];
    const role = msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "Tool";
    const { text } = renderMessageContentForCompaction(msg);
    if (text.trim()) {
      const max = i === lastAssistant ? MAX_REPLAY_LAST_REPLY_CHARS : MAX_REPLAY_MESSAGE_CHARS;
      const entry = `${role}: ${clipMiddle(text, max)}`;
      if (total + entry.length > MAX_HISTORY_CHARS) {
        droppedOldest = i + 1;
        break;
      }
      historyParts.push(entry);
      total += entry.length + 2;
    }
  }
  if (historyParts.length === 0) {
    return null;
  }
  historyParts.reverse();
  if (droppedOldest > 0) {
    log.info("fresh-session history capped", {
      kept: historyParts.length,
      chars: total,
      droppedOldestMessages: droppedOldest
    });
    historyParts.unshift(`[${droppedOldest} earlier messages omitted to fit the context budget]`);
  }
  return historyParts.join("\\n\\n");
}"""
    return edit(s, old, new, '05 лимит переигрываемой истории')


# ------------------------------------------------------- 06 старые модели -----

RETIRED_MODELS = [
    'claude-opus-4-5', 'claude-opus-4-6', 'claude-opus-4-7',
    'claude-opus-4-8', 'claude-opus-4-8-fast',
]


def patch_retire_models(s):
    """Снять с учёта линию Opus 4.x: в списке остаётся только линия Opus 5."""
    removed = 0
    for mid in RETIRED_MODELS:
        anchor = f'  "{mid}": defineModel({{'
        if anchor not in s:
            continue
        i = s.index(anchor)
        j = s.index('  }),\n', i) + len('  }),\n')
        s = s[:i] + s[j:]
        removed += 1
    if '"claude-opus-5-5": defineModel({' not in s:
        raise PatchError(
            '06 модели: в бандле нет claude-opus-5-5 — обновите плагин или '
            'добавьте определение модели, прежде чем снимать линию 4.x.'
        )
    if removed == 0:
        return s, 'уже наложена'
    return s


# ------------------------------------------ 08 единый источник AGENTS.md -----

FORWARDED_PATHS_HELPER = '''// PATCH(local): 08 single agents v2 — extract absolute instruction paths from
// OpenCode's top-level `Instructions from: <absPath>` headers followed by body
// content, shared by composeAppendedSystemPrompt and planNativeMemoryExcludes.
function forwardedInstructionPaths(text, realpathFn) {
  const out = /* @__PURE__ */ new Set();
  if (!text) return out;
  const fsMod = process.getBuiltinModule?.("fs");
  const pathMod = process.getBuiltinModule?.("path");
  const resolveReal = realpathFn ?? ((p) => {
    try {
      return fsMod?.realpathSync?.native ? fsMod.realpathSync.native(p) : fsMod?.realpathSync?.(p) ?? null;
    } catch {
      return null;
    }
  });
  for (const match of text.matchAll(/^Instructions from: (.+)$/gm)) {
    const raw = match[1].trim();
    if (!raw || (pathMod ? !pathMod.isAbsolute(raw) : !raw.startsWith("/"))) continue;
    const after = text.slice(match.index + match[0].length);
    if (!/^\\r?\\n[^\\r\\n]+/.test(after)) continue;
    out.add(raw);
    const real = resolveReal(raw);
    if (real) out.add(real);
  }
  return out;
}
function instructionPathInSet(pathSet, filePath, realpathFn) {
  if (!filePath || pathSet.size === 0) return false;
  if (pathSet.has(filePath)) return true;
  const fsMod = process.getBuiltinModule?.("fs");
  const resolveReal = realpathFn ?? ((p) => {
    try {
      return fsMod?.realpathSync?.native ? fsMod.realpathSync.native(p) : fsMod?.realpathSync?.(p) ?? null;
    } catch {
      return null;
    }
  });
  const real = resolveReal(filePath);
  return !!real && pathSet.has(real);
}
function nearestWorkspaceAgentsFile(cwd) {
  const fsMod = process.getBuiltinModule?.("fs");
  const pathMod = process.getBuiltinModule?.("path");
  if (!fsMod || !pathMod) return void 0;
  let dir = cwd;
  while (true) {
    const cand = pathMod.join(dir, "AGENTS.md");
    try {
      const content = fsMod.readFileSync(cand, "utf8").trim();
      if (content) return { path: cand, content };
    } catch {
    }
    const parent = pathMod.dirname(dir);
    if (parent === dir) return void 0;
    dir = parent;
  }
}
function resolveResumeVisible(resume, snapshotPath, systemPromptText, readSnapshots = readPromptSnapshots) {
  const fallback = systemPromptText ? [systemPromptText] : [];
  if (!resume) return fallback;
  return readSnapshots(snapshotPath) ?? fallback;
}
'''


def patch_single_agents_source(s):
    """Единый источник AGENTS.md по путям (compose + excludes + resume visible)."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 08 single agents v2',
        ['const hasForwardedInstructions =', 'function forwardedInstructionPaths('],
        '08 единый источник AGENTS.md',
    ):
        return s, 'уже наложена'
    assert_no_symbol_collision(
        s,
        ['forwardedInstructionPaths', 'instructionPathInSet', 'nearestWorkspaceAgentsFile', 'resolveResumeVisible'],
        '08 единый источник AGENTS.md',
    )
    s = edit(
        s,
        'function planNativeMemoryExcludes(opts) {',
        FORWARDED_PATHS_HELPER + 'function planNativeMemoryExcludes(opts) {',
        '08 helper forwardedInstructionPaths',
    )

    # Precompute latestVisible/latestPaths once before the candidate loop
    old_loop_head = """  const judged = /* @__PURE__ */ new Map();
  const present = /* @__PURE__ */ new Set();
  for (const candidate of all) {"""
    new_loop_head = """  const judged = /* @__PURE__ */ new Map();
  const present = /* @__PURE__ */ new Set();
  const latestPaths = forwardedInstructionPaths(visible[visible.length - 1] ?? "", io.realpath);
  for (const candidate of all) {"""
    s = edit(s, old_loop_head, new_loop_head, '08 вынос latestPaths за цикл planNativeMemoryExcludes')

    old_excludes = """    const covered = visible.every((shown) => shown.includes(text)) && !hasLiveImport(content, fileDirs, io);
    judged.set(candidate.path, covered ? { candidate, digest: digestOf(content) } : null);"""
    new_excludes = """    const coveredByPath = instructionPathInSet(latestPaths, candidate.path, io.realpath);
    const covered = (visible.every((shown) => shown.includes(text)) || coveredByPath) && !hasLiveImport(content, fileDirs, io);
    judged.set(candidate.path, covered ? { candidate, digest: digestOf(content) } : null);"""
    s = edit(s, old_excludes, new_excludes, '08 покрытие изменённых файлов в planNativeMemoryExcludes')

    m_join = re.search(r'const globalAgents = readPromptFileIfPresent\((join\d*)\(configRoot, "opencode", "AGENTS\.md"\)\);', s)
    if not m_join:
        raise PatchError('08 дедупликация AGENTS.md: не найден якорь globalAgents')
    join_fn = m_join.group(1)
    old_compose = f"""  const globalAgents = readPromptFileIfPresent({join_fn}(configRoot, "opencode", "AGENTS.md"));
  const workspaceAgents = nearestWorkspaceAgentsPrompt(cwd);
  const forwarded = extraSystemContent.join("\\n\\n");
  const pushGlobal = !!globalAgents && !forwarded.includes(globalAgents);
  const pushWorkspace = !!workspaceAgents && workspaceAgents !== globalAgents && !forwarded.includes(workspaceAgents);
  if (pushGlobal) parts.push(globalAgents);
  if (pushWorkspace) parts.push(workspaceAgents);
  if (pushGlobal || pushWorkspace) parts.push(AGENTS_MAINTENANCE_HINT);
  for (const instruction of options.userInstructions ?? []) {{
    const authored = instruction.content.trim();
    if (authored === globalAgents || authored === workspaceAgents) continue;
    parts.push(instruction.text);
  }}"""
    new_compose = f"""  const globalAgentsPath = {join_fn}(configRoot, "opencode", "AGENTS.md");
  const globalAgents = readPromptFileIfPresent(globalAgentsPath);
  const workspaceEntry = nearestWorkspaceAgentsFile(cwd);
  const workspaceAgentsPath = workspaceEntry?.path;
  const workspaceAgents = workspaceEntry?.content ?? nearestWorkspaceAgentsPrompt(cwd);
  const forwarded = extraSystemContent.join("\\n\\n");
  // Deduplicate by forwarded file path (+ realpath) so mid-session edits never
  // append a conflicting disk copy alongside OpenCode's frozen snapshot + diffs.
  const forwardedPaths = forwardedInstructionPaths(forwarded);
  const pushGlobal = !!globalAgents && !forwarded.includes(globalAgents) && !instructionPathInSet(forwardedPaths, globalAgentsPath);
  const pushWorkspace = !!workspaceAgents && workspaceAgents !== globalAgents && !forwarded.includes(workspaceAgents) && !instructionPathInSet(forwardedPaths, workspaceAgentsPath);
  if (pushGlobal) parts.push(globalAgents);
  if (pushWorkspace) parts.push(workspaceAgents);
  if (pushGlobal || pushWorkspace) parts.push(AGENTS_MAINTENANCE_HINT);
  const pushedPaths = /* @__PURE__ */ new Set([
    ...pushGlobal ? [globalAgentsPath] : [],
    ...pushWorkspace && workspaceAgentsPath ? [workspaceAgentsPath] : []
  ]);
  for (const instruction of options.userInstructions ?? []) {{
    const authored = instruction.content.trim();
    if (authored === globalAgents || authored === workspaceAgents) continue;
    const instrPaths = forwardedInstructionPaths(instruction.text);
    if ([...instrPaths].some((p) => instructionPathInSet(pushedPaths, p))) continue;
    parts.push(instruction.text);
  }}"""
    s = edit(s, old_compose, new_compose, '08 дедупликация AGENTS.md в composeAppendedSystemPrompt')

    s = replace_single(
        s,
        r'const visible = resume \? readPromptSnapshots\(\n(\s+)(join\d*)\(memoryConfigDir, "projects", encodeCwd\(cwd\), `\$\{resume\.claudeSessionId\}\.jsonl`\)\n(\s+)\) \?\? \[\] : systemPromptText \? \[systemPromptText\] : \[\];',
        lambda m: (
            f'const visible = resolveResumeVisible(\n'
            f'{m.group(1)}resume,\n'
            f'{m.group(1)}resume ? {m.group(2)}(memoryConfigDir, "projects", encodeCwd(cwd), `${{resume.claudeSessionId}}.jsonl`) : void 0,\n'
            f'{m.group(1)}systemPromptText\n'
            f'{m.group(3)});'
        ),
        '08 fallback visible при VM-resume',
    )
    return s


# ----------------------------------------- 09 resume через удалённый VM/SSH ---

REMOTE_TRANSCRIPT_HELPER = '''// PATCH(local): 09 remote resume v2 — batch-list remote ~/.claude/projects/*.jsonl
// when `claude` is an SSH wrapper script (or CLAUDE_CODE_SSH_HOST is set).
// Matches by basename because VM shims may remap host cwd into a single VM root.
var REMOTE_HOST_TTL_MS = 6e4;
var REMOTE_TRANSCRIPT_TTL_MS = 3e4;
var REMOTE_MISS_DEBOUNCE_MS = 5e3;
var __remoteSshHostCache = /* @__PURE__ */ new Map();
var __remoteTranscriptCache = /* @__PURE__ */ new Map();
function parseSshHostFromWrapper(text) {
  if (!text || !text.startsWith("#!")) return null;
  const body = text.split("\\n").filter((l) => !/^\\s*#/.test(l)).join("\\n");
  const patterns = [
    /\\bssh\\s+(?:-[a-zA-Z]\\s+[^\\s]+\\s+|-[^\\s]+\\s+|"\\$\\{[^}]+\\}"\\s+)*([a-zA-Z0-9][a-zA-Z0-9._@-]*)\\s+["'$]/,
    /\\bexec\\s+ssh\\s+(?:-[a-zA-Z]\\s+[^\\s]+\\s+|-[^\\s]+\\s+|"\\$\\{[^}]+\\}"\\s+)*([a-zA-Z0-9][a-zA-Z0-9._@-]*)\\b/
  ];
  for (const re of patterns) {
    const m = body.match(re);
    if (m && !m[1].startsWith("-")) return m[1];
  }
  return null;
}
function resolveRemoteSshHost(cliPath, deps = {}) {
  const explicit = process.env.CLAUDE_CODE_SSH_HOST?.trim();
  if (explicit) return explicit;
  const now = deps.now ?? Date.now;
  const key = String(cliPath || "claude");
  const cached = __remoteSshHostCache.get(key);
  if (cached) {
    const age = now() - cached.at;
    if (age >= 0 && age < REMOTE_HOST_TTL_MS) return cached.host;
  }
  let host = null;
  try {
    const fsMod = deps.fs ?? process.getBuiltinModule?.("fs");
    const pathMod = deps.path ?? process.getBuiltinModule?.("path");
    const resolveExec = (target) => {
      if (!target || !fsMod || !pathMod) return null;
      if (pathMod.isAbsolute(target)) return fsMod.existsSync(target) ? target : null;
      for (const dir of (process.env.PATH || "").split(pathMod.delimiter)) {
        if (!dir) continue;
        const cand = pathMod.join(dir, target);
        if (fsMod.existsSync(cand)) return cand;
      }
      return null;
    };
    let current = resolveExec(key);
    for (let depth = 0; depth < 2 && current; depth++) {
      const st = fsMod.statSync(current);
      if (!st.isFile() || st.size <= 0 || st.size >= 65536) break;
      const text = fsMod.readFileSync(current, "utf8");
      if (!text.startsWith("#!")) break;
      host = parseSshHostFromWrapper(text);
      if (host) break;
      const body = text.split("\\n").filter((l) => !/^\\s*#/.test(l)).join("\\n");
      const execHop = body.match(/\\bexec\\s+"?(\\/[^\\s"']+)"?/);
      if (execHop && execHop[1] !== current) {
        current = resolveExec(execHop[1]);
        continue;
      }
      if (/\\bssh\\b/.test(body)) {
        log.warn("claude wrapper mentions ssh but remote host could not be parsed; set CLAUDE_CODE_SSH_HOST", { cliPath: current });
      }
      break;
    }
  } catch {
  }
  __remoteSshHostCache.set(key, { host, at: now() });
  return host;
}
function remoteProjectsDirExpr() {
  const customDir = process.env.CLAUDE_CODE_SSH_PROJECTS_DIR?.trim();
  return customDir && /^[A-Za-z0-9_.\\/$~-]+$/.test(customDir) ? `"${customDir}"` : '"$HOME/.claude/projects"';
}
function fetchRemoteTranscriptSet(sshHost, projectsDir, deps = {}, forceRefresh = false) {
  const now = deps.now ?? Date.now;
  const cacheKey = `${sshHost}::${projectsDir}`;
  const cached = __remoteTranscriptCache.get(cacheKey);
  if (cached && !forceRefresh) {
    const age = now() - cached.at;
    const ttl = cached.ok ? REMOTE_TRANSCRIPT_TTL_MS : REMOTE_MISS_DEBOUNCE_MS;
    if (age >= 0 && age < ttl) return { files: cached.files, at: cached.at, ok: cached.ok };
  }
  const files = /* @__PURE__ */ new Set();
  let ok = false;
  try {
    const pathMod = deps.path ?? process.getBuiltinModule?.("path");
    const cpMod = deps.cp ?? process.getBuiltinModule?.("child_process");
    if (!pathMod || !cpMod) return { files, at: now(), ok: false };
    const remoteCmd = `find ${projectsDir} -maxdepth 2 -name '*.jsonl' 2>/dev/null`;
    const r = cpMod.spawnSync(
      "ssh",
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2", sshHost, remoteCmd],
      { encoding: "utf8", timeout: 2500 }
    );
    if (r.status === 0 && typeof r.stdout === "string") {
      ok = true;
      for (const line of r.stdout.split("\\n")) {
        const trimmed = line.trim();
        if (trimmed) files.add(pathMod.basename(trimmed));
      }
    } else {
      log.warn("remote transcript check via ssh failed", {
        sshHost,
        status: r.status,
        error: r.error ? String(r.error.message ?? r.error) : void 0
      });
    }
  } catch (err) {
    log.warn("remote transcript check threw", { sshHost, error: String(err) });
  }
  const at = now();
  __remoteTranscriptCache.set(cacheKey, { files, ok, at });
  return { files, at, ok };
}
function transcriptExistsAt(filePath, cliPath, deps = {}) {
  const localExists = deps.existsSync ?? __NATIVE_EXISTS_SYNC__ ?? process.getBuiltinModule?.("fs")?.existsSync;
  if (localExists?.(filePath)) return true;
  const sshHost = resolveRemoteSshHost(cliPath, deps);
  if (!sshHost) return false;
  const pathMod = deps.path ?? process.getBuiltinModule?.("path");
  if (!pathMod) return false;
  const base = pathMod.basename(filePath);
  if (!/^[A-Za-z0-9._-]+\\.jsonl$/.test(base)) return false;
  const projectsDir = remoteProjectsDirExpr();
  const now = deps.now ?? Date.now;
  let snap = fetchRemoteTranscriptSet(sshHost, projectsDir, deps, false);
  if (snap.files.has(base)) return true;
  // Refresh on miss if cached listing is older than debounce window so freshly
  // created transcripts are not hidden for the full 30s TTL.
  if (snap.ok && now() - snap.at >= REMOTE_MISS_DEBOUNCE_MS) {
    snap = fetchRemoteTranscriptSet(sshHost, projectsDir, deps, true);
    if (snap.files.has(base)) return true;
  }
  return false;
}
function siblingTranscriptExists(filePath, cliPath, crossAccount, siblingCwd, deps = {}) {
  // crossAccount and siblingCwd trigger local carryTranscriptToAccount file copies,
  // so those must verify local existence; same-account same-cwd uses --resume directly.
  if (crossAccount || siblingCwd) {
    const localExists = deps.existsSync ?? __NATIVE_EXISTS_SYNC__ ?? process.getBuiltinModule?.("fs")?.existsSync;
    return !!localExists?.(filePath);
  }
  return transcriptExistsAt(filePath, cliPath, deps);
}
function remoteTranscriptHoldsEntry(filePath, uuid, cliPath, deps = {}) {
  const sshHost = resolveRemoteSshHost(cliPath, deps);
  if (!sshHost) return null;
  if (!transcriptExistsAt(filePath, cliPath, deps)) return null;
  const pathMod = deps.path ?? process.getBuiltinModule?.("path");
  const cpMod = deps.cp ?? process.getBuiltinModule?.("child_process");
  if (!pathMod || !cpMod) return null;
  const base = pathMod.basename(filePath);
  if (!/^[A-Za-z0-9._-]+\\.jsonl$/.test(base) || !/^[A-Za-z0-9._-]+$/.test(String(uuid ?? ""))) {
    return false;
  }
  const projectsDir = remoteProjectsDirExpr();
  const cmd = `find ${projectsDir} -maxdepth 2 -name '${base}' -exec grep -qF '"uuid":"${uuid}"' {} +`;
  try {
    const r = cpMod.spawnSync(
      "ssh",
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2", sshHost, cmd],
      { stdio: "ignore", timeout: 2500 }
    );
    return r.status === 0;
  } catch {
    return null;
  }
}
'''


def patch_remote_resume_transcript(s):
    """Проверять наличие .jsonl-транскрипта в VM при запуске Claude через SSH-шим."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 09 remote resume v2',
        ['function transcriptExistsAt('],
        '09 resume через удалённый VM/SSH',
    ):
        return s, 'уже наложена'
    assert_no_symbol_collision(
        s,
        [
            'REMOTE_HOST_TTL_MS',
            'REMOTE_TRANSCRIPT_TTL_MS',
            'REMOTE_MISS_DEBOUNCE_MS',
            '__remoteSshHostCache',
            '__remoteTranscriptCache',
            'parseSshHostFromWrapper',
            'resolveRemoteSshHost',
            'remoteProjectsDirExpr',
            'fetchRemoteTranscriptSet',
            'transcriptExistsAt',
            'siblingTranscriptExists',
            'remoteTranscriptHoldsEntry',
        ],
        '09 resume через удалённый VM/SSH',
    )
    m_exists = re.search(r'if \(!(existsSync\d*)\(opts\.transcriptPath\(record\.claudeSessionId\)\)\)', s)
    if not m_exists:
        raise PatchError('09 findResumePoint: не найден якорь existsSync')
    native_exists = m_exists.group(1)
    helper = REMOTE_TRANSCRIPT_HELPER.replace('__NATIVE_EXISTS_SYNC__', native_exists)

    s = edit(
        s,
        'function findResumePoint(opts) {',
        helper + 'function findResumePoint(opts) {',
        '09 helper transcriptExistsAt',
    )
    s = edit_re(
        s,
        r'if \(!existsSync\d*\(opts\.transcriptPath\(record\.claudeSessionId\)\)\)',
        'if (!transcriptExistsAt(opts.transcriptPath(record.claudeSessionId), opts.cliPath))',
        '09 findResumePoint remote check',
    )
    s = edit_re(
        s,
        r'if \(!existsSync\d*\(opts\.transcriptPath\(record\.claudeSessionId, record\.configDir\)\)\)',
        'if (!transcriptExistsAt(opts.transcriptPath(record.claudeSessionId, record.configDir), opts.cliPath))',
        '09 findForkResumePoint remote check',
    )
    s = edit_re(
        s,
        r'if \(!existsSync\d*\(opts\.transcriptPath\(record\.claudeSessionId, record\.configDir, siblingCwd\)\)\)',
        'if (!siblingTranscriptExists(opts.transcriptPath(record.claudeSessionId, record.configDir, siblingCwd), opts.cliPath, crossAccount, siblingCwd))',
        '09 findSiblingResumePoint remote check',
    )
    s = replace_single(
        s,
        r'if \(!existsSync\d*\((join\d*)\(opts\.transcriptDir, `\$\{claudeSessionId\}\.jsonl`\)\)\)',
        lambda m: f'if (!transcriptExistsAt({m.group(1)}(opts.transcriptDir, `${{claudeSessionId}}.jsonl`), opts.cliPath))',
        '09 planCompactionFork remote check',
    )
    # Rewind-fork remote transcript check: pass cliPath on both planRewindFork calls
    s = edit(
        s,
        """          interactive: useInteractive,
          cliVersion: () => Promise.race([detectCliVersion(cliPath), turnAbort.whenAborted.then(() => null)]),""",
        """          interactive: useInteractive,
          cliPath,
          cliVersion: () => Promise.race([detectCliVersion(cliPath), turnAbort.whenAborted.then(() => null)]),""",
        '09 planRewindFork передача cliPath в options',
        count=2,
    )
    s = edit(
        s,
        """  const holds = transcriptHoldsEntry(
    options.transcriptPath(checkpoint.claudeSessionId),
    checkpoint.messageUuid
  );""",
        """  const holds = transcriptHoldsEntry(
    options.transcriptPath(checkpoint.claudeSessionId),
    checkpoint.messageUuid,
    checkpoint.cliPath ?? options.cliPath
  );""",
        '09 planRewindFork передача cliPath в transcriptHoldsEntry',
    )
    s = replace_single(
        s,
        r'function transcriptHoldsEntry\(path16, uuid\) \{\n  let text;\n  try \{\n    text = (readFileSync\d*)\(path16, "utf8"\);\n  \} catch \{\n    return null;\n  \}\n  return text\.includes\(`"uuid":"\$\{uuid\}"`\);\n\}',
        lambda m: (
            f'function transcriptHoldsEntry(path16, uuid, cliPath) {{\n'
            f'  let text;\n'
            f'  try {{\n'
            f'    text = {m.group(1)}(path16, "utf8");\n'
            f'  }} catch {{\n'
            f'    return remoteTranscriptHoldsEntry(path16, uuid, cliPath);\n'
            f'  }}\n'
            f'  return text.includes(`"uuid":"${{uuid}}"`);\n'
            f'}}'
        ),
        '09 transcriptHoldsEntry remote fallback',
    )
    return s


# ------------------------------------ 10 убрать шум про compress/distill/DCP ---

def patch_skip_unused_dcp_note(s):
    """Не вставлять заметку про compress/distill/DCP, если в среде их нет."""
    if check_versioned_marker(
        s,
        '// PATCH(local): 10 dcp note v2',
        ['const hasDcpPrompt ='],
        '10 заметка compress/distill/DCP',
    ):
        return s, 'уже наложена'
    old = """  parts.push(
    options.compressEnabled ? CLAUDE_CLI_COMPRESS_NOTE : options.opencodeCompressEnabled ? CLAUDE_CLI_OPENCODE_COMPRESS_NOTE : CLAUDE_CLI_CONTEXT_NOTE
  );
  for (const s of extraSystemContent) {
    if (s.trim()) parts.push(s.trim());
  }"""
    new = """  // PATCH(local): 10 dcp note v2 — omit compress/distill/DCP disclaimer unless relevant.
  const hasDcpPrompt = extraSystemContent.some((s) => /\\b(compress|distill|DCP)\\b/i.test(s));
  if (options.compressEnabled || options.opencodeCompressEnabled || hasDcpPrompt) {
    parts.push(
      options.compressEnabled ? CLAUDE_CLI_COMPRESS_NOTE : options.opencodeCompressEnabled ? CLAUDE_CLI_OPENCODE_COMPRESS_NOTE : CLAUDE_CLI_CONTEXT_NOTE
    );
  }
  for (const s of extraSystemContent) {
    if (s.trim()) parts.push(s.trim());
  }"""
    return edit(s, old, new, '10 скрытие заметки compress/distill/DCP без DCP')


# ------------------------------------------------- 07 точка входа (opencode 2) ---

LOCAL_ENTRYPOINT = """// Корневая точка входа для локальной загрузки плагина.
// opencode 2 грузит плагин-каталог по `exports["."]` в виде строки (так сделан
// и собственный плагин OpenChamber), а условный объект с ключом `import`,
// который кладёт апстрим, не подхватывает: провайдер claude-code просто
// исчезает из списка моделей, без ошибки.
export * from "./dist/index.js";
export { default } from "./dist/index.js";
"""


def write_atomic(path, content):
    directory = os.path.dirname(os.path.abspath(path))
    mode = None
    if os.path.exists(path):
        mode = stat.S_IMODE(os.stat(path).st_mode)
    fd, tmp_path = tempfile.mkstemp(prefix='.apply-tmp-', dir=directory)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp_path, mode if mode is not None else 0o644)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def patch_local_entrypoint(pkg_root):
    """Сделать каталог пакета загружаемым как локальный плагин opencode 2.

    Правка не в бандле, а в обвязке пакета: корневой index.js и `exports`
    строкой вместо условного объекта.
    """
    import json as _json
    entry = os.path.join(pkg_root, 'index.js')
    manifest = os.path.join(pkg_root, 'package.json')
    if not os.path.isfile(manifest):
        raise PatchError(f'{manifest}: нет package.json — это не каталог пакета')

    with open(manifest, encoding='utf-8') as f:
        meta = _json.load(f)
    exports = meta.get('exports')
    root = exports.get('.') if isinstance(exports, dict) else None
    already = isinstance(root, str) and os.path.isfile(entry)
    if already:
        return 'уже сделано'

    if os.path.isfile(entry):
        with open(entry, encoding='utf-8') as f:
            existing_entry = f.read()
        if 'export * from "./dist/index.js";' not in existing_entry:
            raise PatchError(f'{entry}: уже существует чужой index.js — не перезаписываю')

    write_atomic(entry, LOCAL_ENTRYPOINT)
    if isinstance(exports, dict):
        exports['.'] = './index.js'
    else:
        meta['exports'] = {'.': './index.js'}
    meta['main'] = 'index.js'
    write_atomic(manifest, _json.dumps(meta, indent=2) + '\n')
    return None


PATCHES = [
    ('01 шаблоны в proxyOpencodeTools', patch_globs),
    ('02 таймаут start watchdog', patch_watchdog),
    ('03 подсказка про план задач', patch_todo_hint),
    ('04 ошибки прокси-инструментов', patch_proxy_errors),
    ('05 лимит переигрываемой истории', patch_history_cap),
    ('06 снятие линии Opus 4.x', patch_retire_models),
    ('08 единый источник AGENTS.md', patch_single_agents_source),
    ('09 resume через удалённый VM/SSH', patch_remote_resume_transcript),
    ('10 заметка compress/distill/DCP только при наличии DCP', patch_skip_unused_dcp_note),
]


def main():
    if len(sys.argv) != 2:
        print(f'Usage: {sys.argv[0]} <package/dist/index.js>', file=sys.stderr)
        return 2
    path = sys.argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()

    applied = 0
    for name, fn in PATCHES:
        result = fn(src)
        if isinstance(result, tuple):
            src, note = result
            print(f'  {name} — {note}, пропуск')
            continue
        src = result
        applied += 1
        print(f'  {name} — ок')

    # Сначала валидируем и обновляем обвязку пакета, затем атомарно пишем бандл.
    pkg_root = os.path.dirname(os.path.dirname(os.path.abspath(path)))
    note = patch_local_entrypoint(pkg_root)
    if applied > 0:
        write_atomic(path, src)
    print(f'  07 точка входа для opencode 2 — {note or "ок"}')
    print(f'Наложено правок в бандле: {applied} из {len(PATCHES)}.')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except PatchError as exc:
        print(f'\nОШИБКА ПАТЧА: {exc}\n', file=sys.stderr)
        sys.exit(1)
