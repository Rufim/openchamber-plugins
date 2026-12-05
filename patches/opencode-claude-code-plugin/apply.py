#!/usr/bin/env python3
"""Наложить локальные правки на бандл плагина opencode-claude-code-plugin.

Девять правок в бандле + точка входа для opencode 2, каждая с проверкой якоря:
если апстрим изменил соответствующий код, скрипт падает с внятной ошибкой, а
не тихо оставляет бандл без правки. Повторный запуск безопасен — уже
наложенные правки распознаются по маркеру.

Использование:  apply.py <путь к package/dist/index.js>
Проверено на версиях плагина 0.18.3, 0.52.0, 0.61.0 и 0.81.0.
"""
import os
import re
import sys

MARK = 'PATCH(local)'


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


# ---------------------------------------------------------------- 01 globs ---

def patch_globs(s):
    """Шаблоны в proxyOpencodeTools: `openchamber*` вместо перечисления имён."""
    old = """  for (const raw of requested) {
    const name = String(raw).trim();
    if (!name) continue;
    const item = byLowerId.get(name.toLowerCase());"""
    new = """  const defFromItem = (item) => ({
    name: item.id,
    description: typeof item.description === "string" ? item.description : "",
    inputSchema: item.parameters && typeof item.parameters === "object" ? item.parameters : { type: "object", properties: {} }
  });
  for (const raw of requested) {
    const name = String(raw).trim();
    if (!name) continue;
    // PATCH(local): glob entries. Upstream matches exact ids only, so
    // OpenChamber's `openchamber` / `openchamber_web` had to be listed by
    // hand and a rename or a new tool silently dropped out of the set.
    // `openchamber*` keeps covering them. `execute` (Code Mode) is never
    // taken by a glob: forwarding it stays an explicit, named decision.
    if (name.includes("*")) {
      const re = new RegExp(
        `^${name.split("*").map((part) => part.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")).join(".*")}$`,
        "i"
      );
      let matched = 0;
      for (const item of byLowerId.values()) {
        if (item.id === "execute") continue;
        if (!re.test(item.id)) continue;
        if (taken.has(item.id)) {
          collided.push(item.id);
          continue;
        }
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(defFromItem(item));
        matched++;
      }
      if (matched === 0) unknown.push(name);
      continue;
    }
    const item = byLowerId.get(name.toLowerCase());"""
    return edit(s, old, new, '01 шаблоны в proxyOpencodeTools')


# ------------------------------------------------------------- 02 watchdog ---

def patch_watchdog(s):
    """Окно ожидания первого токена: 90 с мало при медленном первом токене."""
    old = """function resolveStartWatchdogMs() {
  const env = process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  const parsed = env ? Number.parseInt(env, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 9e4;
}"""
    new = """function resolveStartWatchdogMs() {
  const env = process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  const parsed = env ? Number.parseInt(env, 10) : NaN;
  // PATCH(local): upstream default is 9e4 (90s). A slow first token after a
  // tool result (API retries, long context) tripped the watchdog, and the
  // respawn re-ran the same slow request.
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 24e4;
}"""
    return edit(s, old, new, '02 таймаут start watchdog')


# ----------------------------------------------------------- 03 todo hint ----

TODO_HINT = '''// PATCH(local): sibling of SUBAGENT_DISPATCH_HINT/QUESTION_PROXY_HINT for the
// `todowrite` registry tool forwarded through proxyOpencodeTools. Without it
// the model does not know a plan tool exists (proxy tools land in the CLI's
// deferred ToolSearch list) and keeps the plan as prose, so the opencode UI
// shows no plan widget at all.
var TODO_PROXY_HINT = `## Task plans

The task plan in this environment goes through exactly one tool: \\`mcp__opencode_proxy__todowrite\\`.

- For any task with three or more steps, or any multi-file change, write the plan with \\`mcp__opencode_proxy__todowrite\\` and keep it updated as you go: exactly one item \\`in_progress\\`, finished items marked \\`completed\\` immediately.
- If that tool is not in your visible tool list it is deferred \\u2014 load it with ToolSearch (\\`select:mcp__opencode_proxy__todowrite\\`), then call it by its FULL name.
- This renders opencode's native plan widget, which is what the operator sees. A plan kept only as prose in your reply is invisible to them.
- Claude Code's built-in TaskCreate/TaskUpdate/TaskList, when present, keep a separate local list that does NOT reach the operator's UI. Prefer the proxy.`;
'''


def patch_todo_hint(s):
    """Подсказка про план задач — иначе модель ведёт план текстом."""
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
      // PATCH(local): failure outputs used to fall through to the
      // JSON.stringify fallback below, so a failed proxy tool reached the CLI
      // as the literal string {"type":"error-text","value":"..."} with
      // isError unset. The model then had to parse the envelope by hand and,
      // worse, saw the call as successful.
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


# ------------------------------------------------------- 05 лимит истории ----

def patch_history_cap(s):
    """Общий лимит на историю, которую плагин переигрывает в новую сессию.

    В 0.61.0 апстрим сделал это сам: `renderReplay` идёт от свежих сообщений к
    старым, режет по `MAX_REPLAY_TOTAL_CHARS` и дописывает пометку об
    опущенных. Тогда правка не нужна — пропускаем, а не падаем.
    """
    if 'MAX_REPLAY_TOTAL_CHARS' in s and 'function renderReplay(' in s:
        return s, 'уже в апстриме'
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
    new = """  // PATCH(local): upstream clips each message but not the total, so after an
  // OpenChamber restart (the session map is in-memory, no --resume) a long chat
  // was replayed as one ~1.2 MB user message and the model stayed silent past
  // the start watchdog twice. Walk newest-first under the same
  // MAX_HISTORY_CHARS budget buildCompactionHistory already honours.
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
    for mid in RETIRED_MODELS:
        anchor = f'  "{mid}": defineModel({{'
        if anchor not in s:
            continue
        i = s.index(anchor)
        j = s.index('  }),\n', i) + len('  }),\n')
        s = s[:i] + s[j:]
    if '"claude-opus-5-5": defineModel({' not in s:
        raise PatchError(
            '06 модели: в бандле нет claude-opus-5-5 — обновите плагин или '
            'добавьте определение модели, прежде чем снимать линию 4.x.'
        )
    return s



# ------------------------------------------------- 07 точка входа (opencode 2) ---

LOCAL_ENTRYPOINT = """// Корневая точка входа для локальной загрузки плагина.
// opencode 2 грузит плагин-каталог по `exports["."]` в виде строки (так сделан
// и собственный плагин OpenChamber), а условный объект с ключом `import`,
// который кладёт апстрим, не подхватывает: провайдер claude-code просто
// исчезает из списка моделей, без ошибки.
export * from "./dist/index.js";
export { default } from "./dist/index.js";
"""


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

    with open(entry, 'w', encoding='utf-8') as f:
        f.write(LOCAL_ENTRYPOINT)
    if isinstance(exports, dict):
        exports['.'] = './index.js'
    else:
        meta['exports'] = {'.': './index.js'}
    meta['main'] = 'index.js'
    with open(manifest, 'w', encoding='utf-8') as f:
        _json.dump(meta, f, indent=2)
        f.write('\n')
    return None


# ------------------------------------------ 08 единый источник AGENTS.md -----

def patch_single_agents_source(s):
    """Не подклеивать AGENTS.md с диска, когда OpenCode уже передал его в system prompt.

    OpenCode 2 фиксирует `Instructions from: <path>` при старте сессии (ради
    prompt cache) и шлёт правки диффами `<system-update>` в сообщениях
    пользователя. Штатная проверка `!forwarded.includes(globalAgents)` сравнивает
    свежий файл с диска со старым снимком: после любой правки `AGENTS.md` на
    перезапуске Claude в системный промпт попадали обе версии сразу (старая от
    OpenCode и новая с диска + `AGENTS_MAINTENANCE_HINT`).
    """
    old_compose = """  const forwarded = extraSystemContent.join("\\n\\n");
  const pushGlobal = !!globalAgents && !forwarded.includes(globalAgents);
  const pushWorkspace = !!workspaceAgents && workspaceAgents !== globalAgents && !forwarded.includes(workspaceAgents);"""
    new_compose = """  const forwarded = extraSystemContent.join("\\n\\n");
  // PATCH(local): OpenCode forwards AGENTS.md under `Instructions from: <path>`
  // (frozen at session start for prompt caching) and delivers later edits via
  // `<system-update>` diffs in user turns. Comparing the live file on disk with
  // `!forwarded.includes(globalAgents)` triggers after any mid-session edit and
  // appends a second, newer copy alongside OpenCode's frozen copy (plus
  // AGENTS_MAINTENANCE_HINT), leaving Claude with two conflicting versions.
  // When OpenCode already forwarded instruction files, trust OpenCode as the
  // single source of truth; keep the disk fallback only when none were
  // forwarded (interactive TUI or stripped system prompt).
  const hasForwardedInstructions = /^Instructions from: /m.test(forwarded);
  const pushGlobal = !!globalAgents && !hasForwardedInstructions && !forwarded.includes(globalAgents);
  const pushWorkspace = !!workspaceAgents && workspaceAgents !== globalAgents && !hasForwardedInstructions && !forwarded.includes(workspaceAgents);"""
    s = edit(s, old_compose, new_compose, '08 дедупликация AGENTS.md в composeAppendedSystemPrompt')

    old_excludes = """    const covered = visible.every((shown) => shown.includes(text)) && !hasLiveImport(content, fileDirs, io);
    judged.set(candidate.path, covered ? { candidate, digest: digestOf(content) } : null);"""
    new_excludes = """    // PATCH(local): also treat a memory file as covered when OpenCode already
    // forwarded `Instructions from: <path>` in the system prompt, so a
    // mid-session edit does not drop the file from claudeMdExcludes and let
    // Claude Code CLI load a second, newer copy from disk alongside OpenCode's
    // frozen copy + `<system-update>` diffs.
    const forwardedHeaders = [.../* @__PURE__ */ new Set([candidate.path, ...real ? [real] : []])].map((p) => `Instructions from: ${p}`);
    const covered = visible.every((shown) => shown.includes(text) || forwardedHeaders.some((h) => `\\n${shown}\\n`.includes(`\\n${h}\\n`))) && !hasLiveImport(content, fileDirs, io);
    judged.set(candidate.path, covered ? { candidate, digest: digestOf(content) } : null);"""
    s = edit(s, old_excludes, new_excludes, '08 покрытие изменённых файлов в planNativeMemoryExcludes')
    return s


def edit_re(src, pattern, repl, what, *, count=1):
    matches = list(re.finditer(pattern, src))
    if len(matches) != count:
        raise PatchError(
            f'{what}: ожидалось вхождений шаблона — {count}, найдено {len(matches)}. '
            f'Апстрим изменил этот код, правку нужно вывести заново.'
        )
    return re.sub(pattern, lambda _m: repl, src, count=count)


# ----------------------------------------- 09 resume через удалённый VM/SSH ---

REMOTE_TRANSCRIPT_HELPER = '''// PATCH(local): when `claude` is a remote SSH wrapper (e.g. a devbox VM shim),
// session transcripts live on the remote host under ~/.claude/projects/, not
// on the local filesystem. A local existsSync() always returns false after a
// restart and drops --resume into a truncated text replay. Check local first;
// only if missing locally and cliPath resolves to an SSH wrapper script (or
// CLAUDE_CODE_SSH_HOST is set), probe the remote host for <sessionId>.jsonl.
var __remoteSshHostCache = /* @__PURE__ */ new Map();
function resolveRemoteSshHost(cliPath) {
  const explicit = process.env.CLAUDE_CODE_SSH_HOST?.trim();
  if (explicit) return explicit;
  const key = String(cliPath || "claude");
  if (__remoteSshHostCache.has(key)) return __remoteSshHostCache.get(key);
  let host = null;
  try {
    const fsMod = process.getBuiltinModule?.("fs");
    const pathMod = process.getBuiltinModule?.("path");
    if (fsMod && pathMod) {
      let resolved = key;
      if (!pathMod.isAbsolute(resolved)) {
        for (const dir of (process.env.PATH || "").split(pathMod.delimiter)) {
          if (!dir) continue;
          const cand = pathMod.join(dir, resolved);
          if (fsMod.existsSync(cand)) { resolved = cand; break; }
        }
      }
      const st = fsMod.statSync(resolved);
      if (st.isFile() && st.size > 0 && st.size < 65536) {
        const text = fsMod.readFileSync(resolved, "utf8");
        if (text.startsWith("#!")) {
          const body = text.split("\\n").filter((l) => !/^\\s*#/.test(l)).join("\\n");
          const m = body.match(/\\bssh\\s+(?:-[a-zA-Z]\\s+[^\\s]+\\s+|-[^\\s]+\\s+)*([a-zA-Z0-9][a-zA-Z0-9._@-]*)\\s+["']/);
          if (m) host = m[1];
        }
      }
    }
  } catch {
  }
  __remoteSshHostCache.set(key, host);
  return host;
}
function transcriptExistsAt(filePath, cliPath) {
  const fsMod = process.getBuiltinModule?.("fs");
  if (fsMod?.existsSync(filePath)) return true;
  const sshHost = resolveRemoteSshHost(cliPath);
  if (!sshHost) return false;
  try {
    const pathMod = process.getBuiltinModule?.("path");
    const cpMod = process.getBuiltinModule?.("child_process");
    if (!pathMod || !cpMod) return false;
    const base = pathMod.basename(filePath);
    if (!/^[A-Za-z0-9._-]+\\.jsonl$/.test(base)) return false;
    const r = cpMod.spawnSync(
      "ssh",
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2", sshHost, `find "$HOME/.claude/projects" -maxdepth 2 -name '${base}' -print -quit | grep -q .`],
      { stdio: "ignore", timeout: 3500 }
    );
    return r.status === 0;
  } catch {
    return false;
  }
}
'''


def patch_remote_resume_transcript(s):
    """Проверять наличие .jsonl-транскрипта в VM при запуске Claude через SSH-шим."""
    s = edit(
        s,
        'function findResumePoint(opts) {',
        REMOTE_TRANSCRIPT_HELPER + 'function findResumePoint(opts) {',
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
        'if (!((crossAccount || siblingCwd) ? process.getBuiltinModule?.("fs")?.existsSync(opts.transcriptPath(record.claudeSessionId, record.configDir, siblingCwd)) : transcriptExistsAt(opts.transcriptPath(record.claudeSessionId, record.configDir, siblingCwd), opts.cliPath)))',
        '09 findSiblingResumePoint remote check',
    )
    s = edit_re(
        s,
        r'if \(!existsSync\d*\(join\d*\(opts\.transcriptDir, `\$\{claudeSessionId\}\.jsonl`\)\)\)',
        'if (!transcriptExistsAt(`${opts.transcriptDir}/${claudeSessionId}.jsonl`, opts.cliPath))',
        '09 planCompactionFork remote check',
    )
    return s


# ------------------------------------ 10 убрать шум про compress/distill/DCP ---

def patch_skip_unused_dcp_note(s):
    """Не вставлять заметку про compress/distill/DCP, если в среде их нет."""
    old = """  parts.push(
    options.compressEnabled ? CLAUDE_CLI_COMPRESS_NOTE : options.opencodeCompressEnabled ? CLAUDE_CLI_OPENCODE_COMPRESS_NOTE : CLAUDE_CLI_CONTEXT_NOTE
  );
  for (const s of extraSystemContent) {
    if (s.trim()) parts.push(s.trim());
  }"""
    new = """  // PATCH(local): skip the DCP/compress/distill disclaimer when neither
  // compress mode is enabled nor OpenCode's system prompt mentions those
  // tools — otherwise Claude sees baffling warnings about tools that do not
  // exist in this environment.
  const hasDcpPrompt = extraSystemContent.some((s) => /\\b(compress|distill|DCP)\\b/.test(s));
  if (options.compressEnabled || options.opencodeCompressEnabled || hasDcpPrompt) {
    parts.push(
      options.compressEnabled ? CLAUDE_CLI_COMPRESS_NOTE : options.opencodeCompressEnabled ? CLAUDE_CLI_OPENCODE_COMPRESS_NOTE : CLAUDE_CLI_CONTEXT_NOTE
    );
  }
  for (const s of extraSystemContent) {
    if (s.trim()) parts.push(s.trim());
  }"""
    return edit(s, old, new, '10 скрытие заметки compress/distill/DCP без DCP')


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

    if MARK in src:
        print('Правки уже наложены на этот бандл.')
        return 0

    applied = 0
    for name, fn in PATCHES:
        result = fn(src)
        # правка может сообщить, что апстрим уже сделал её сам
        if isinstance(result, tuple):
            src, note = result
            print(f'  {name} — {note}, пропуск')
            continue
        src = result
        applied += 1
        print(f'  {name} — ок')

    with open(path, 'w', encoding='utf-8') as f:
        f.write(src)

    # Обвязка пакета — отдельно от бандла: без неё opencode 2 локальную копию
    # не грузит вовсе.
    pkg_root = os.path.dirname(os.path.dirname(os.path.abspath(path)))
    note = patch_local_entrypoint(pkg_root)
    print(f'  07 точка входа для opencode 2 — {note or "ок"}')
    print(f'Наложено правок в бандле: {applied} из {len(PATCHES)}.')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except PatchError as exc:
        print(f'\nОШИБКА ПАТЧА: {exc}\n', file=sys.stderr)
        sys.exit(1)
