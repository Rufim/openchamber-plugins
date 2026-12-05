#!/usr/bin/env node
/**
 * Unit & regression tests for opencode-claude-code-plugin local patches (apply.py).
 * Usage: node test_apply.mjs <path-to-patched-dist-index.js>
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const bundlePath = process.argv[2];
if (!bundlePath) {
  console.error("Usage: node test_apply.mjs <patched-dist-index.js>");
  process.exit(2);
}

// Syntax smoke check & placeholder check on the full patched bundle
// (red if patch splicing broke JS syntax or left __NATIVE_EXISTS_SYNC__ unreplaced)
const syntaxCheck = spawnSync(process.execPath, ["--check", bundlePath], { encoding: "utf8" });
assert.equal(syntaxCheck.status, 0, `bundle failed node --check: ${syntaxCheck.stderr}`);

const src = fs.readFileSync(bundlePath, "utf8");
assert.ok(!src.includes("__NATIVE_EXISTS_SYNC__"), "placeholder __NATIVE_EXISTS_SYNC__ must be replaced");

// --- 1. Patch 08 & Patch 10: AGENTS.md path dedup, excludes, visible fallback, DCP note ---
{
  const memMatch = src.match(
    /var PROJECT_MEMORY_NAMES =[\s\S]*?function readPromptSnapshots/
  );
  assert.ok(memMatch, "memory excludes block found");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-patch08-"));
  try {
    const cfgDir = path.join(tmpHome, ".config", "opencode");
    const wsDir = path.join(tmpHome, "proj");
    const linkDir = path.join(tmpHome, "proj-link");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.symlinkSync(wsDir, linkDir);
    const globalPath = path.join(cfgDir, "AGENTS.md");
    const wsPath = path.join(wsDir, "AGENTS.md");
    const wsLinkPath = path.join(linkDir, "AGENTS.md");
    fs.writeFileSync(globalPath, "# Global v2\nLoad discipline skill\n");
    fs.writeFileSync(wsPath, "# Project v2\nUpdated rule\n");

    const {
      forwardedInstructionPaths,
      instructionPathInSet,
      resolveResumeVisible,
      planNativeMemoryExcludes,
    } = new Function(
      "fs",
      "path",
      "createHash",
      `
      const basename = path.basename;
      const dirname3 = path.dirname;
      const isAbsolute = path.isAbsolute;
      const join13 = path.join;
      const parse = path.parse;
      const resolve6 = path.resolve;
      const createHash5 = createHash;
      const homedir11 = () => ${JSON.stringify(tmpHome)};
      const readFileSync9 = fs.readFileSync;
      const realpathSync2 = fs.realpathSync;
      const existsSync3 = fs.existsSync;
      const readPromptSnapshots = () => null;
      ${memMatch[0].replace(/function readPromptSnapshots$/, "")}
      return { forwardedInstructionPaths, instructionPathInSet, resolveResumeVisible, planNativeMemoryExcludes };
    `
    )(fs, path, createHash);

    // Table: forwardedInstructionPaths
    const pathCases = [
      { name: "real block with body", text: `Instructions from: ${wsPath}\n# Project v1\nRule`, expected: true },
      { name: "standalone header without body", text: `See:\nInstructions from: ${wsPath}\n\nNext`, expected: false },
      { name: "inline mention not at column 0", text: `Example: Instructions from: ${wsPath}\nBody`, expected: false },
      { name: "prefix collision .bak", text: `Instructions from: ${wsPath}.bak\nBody`, expected: false },
    ];
    for (const tc of pathCases) {
      assert.equal(forwardedInstructionPaths(tc.text).has(wsPath), tc.expected, `forwardedInstructionPaths: ${tc.name}`);
    }

    // Symlink realpath matching: header uses symlink path, candidate uses real path (red if realpath removed)
    const linkSet = forwardedInstructionPaths(`Instructions from: ${wsLinkPath}\n# Project v1`);
    assert.equal(instructionPathInSet(linkSet, wsPath), true, "realpath matches symlinked header path");

    // Latest snapshot only: header present in old snapshot but absent in latest must NOT exclude
    const exOldOnly = planNativeMemoryExcludes({
      cwd: wsDir,
      visible: [`Instructions from: ${wsPath}\n# Project v1`, "newer snapshot without header"],
      platform: "linux",
    });
    assert.equal(exOldOnly.length, 0, "stale header only in older snapshot does not exclude AGENTS.md");

    // Latest snapshot covers edited workspace AGENTS.md (even via symlink)
    const exLatest = planNativeMemoryExcludes({
      cwd: wsDir,
      visible: ["old snapshot", `Instructions from: ${wsLinkPath}\n# Project v1`],
      platform: "linux",
    });
    assert.ok(exLatest.flatMap((e) => e.paths).includes(wsPath), "latest snapshot excludes edited workspace AGENTS.md");

    // Standalone quoted header must not exclude AGENTS.md
    const exQuoted = planNativeMemoryExcludes({
      cwd: wsDir,
      visible: [`Notes:\nInstructions from: ${wsPath}\n\nOther text`],
      platform: "linux",
    });
    assert.equal(exQuoted.length, 0, "standalone quoted header must not exclude AGENTS.md");

    // Unforwarded CLAUDE.md stays loaded
    const claudeMd = path.join(wsDir, "CLAUDE.md");
    fs.writeFileSync(claudeMd, "# Private CLAUDE.md\n");
    const exWithClaude = planNativeMemoryExcludes({
      cwd: wsDir,
      visible: [`Instructions from: ${wsPath}\n# Project v1`],
      platform: "linux",
    });
    assert.ok(!exWithClaude.flatMap((e) => e.paths).includes(claudeMd), "unforwarded CLAUDE.md stays loaded");

    // Table: resolveResumeVisible (red if VM resume returns [] instead of [systemPromptText])
    const visCases = [
      { name: "resume with local snapshots", resume: { id: "1" }, snaps: ["snap1"], sys: "sys", expect: ["snap1"] },
      { name: "resume with missing remote transcript", resume: { id: "1" }, snaps: null, sys: "sys", expect: ["sys"] },
      { name: "resume missing transcript and empty sys", resume: { id: "1" }, snaps: null, sys: void 0, expect: [] },
      { name: "fresh spawn with system prompt", resume: null, snaps: ["ignored"], sys: "sys", expect: ["sys"] },
    ];
    for (const tc of visCases) {
      assert.deepEqual(
        resolveResumeVisible(tc.resume, "/p.jsonl", tc.sys, () => tc.snaps),
        tc.expect,
        `resolveResumeVisible: ${tc.name}`
      );
    }

    // Actual callsite expression from bundle MUST NOT throw when resume === null (red if resume.claudeSessionId evaluated eagerly)
    const callsiteMatch = src.match(/const visible = resolveResumeVisible\([\s\S]*?\);/);
    assert.ok(callsiteMatch, "resolveResumeVisible callsite found in bundle");
    const evalCallsite = new Function(
      "resolveResumeVisible",
      "join26",
      "encodeCwd",
      "resume",
      "memoryConfigDir",
      "cwd",
      "systemPromptText",
      `${callsiteMatch[0].replace(/join\d+\(/g, "join26(")} return visible;`
    );
    assert.deepEqual(
      evalCallsite(resolveResumeVisible, path.join, () => "-cwd", null, "/cfg", "/cwd", "sys-prompt"),
      ["sys-prompt"],
      "resolveResumeVisible callsite safely handles resume === null"
    );
    assert.deepEqual(
      evalCallsite(resolveResumeVisible, path.join, () => "-cwd", { claudeSessionId: "abc" }, "/cfg", "/cwd", "sys-prompt"),
      ["sys-prompt"],
      "resolveResumeVisible callsite falls back to [systemPromptText] when remote snapshot missing"
    );

    // composeAppendedSystemPrompt: per-path dedup + Patch 10 DCP disclaimer table
    const composeMatch = src.match(
      /function readPromptFileIfPresent[\s\S]*?function writeAppendedSystemPrompt/
    );
    assert.ok(composeMatch, "compose block found");
    const origXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpHome, ".config");
    try {
      const { composeAppendedSystemPrompt } = new Function(
        "fs",
        "path",
        `
        const readFileSync17 = fs.readFileSync;
        const writeFileSync13 = fs.writeFileSync;
        const homedir19 = () => ${JSON.stringify(tmpHome)};
        const randomUUID8 = () => "uuid";
        const basename3 = path.basename;
        const dirname7 = path.dirname;
        const isAbsolute4 = path.isAbsolute;
        const join24 = path.join;
        const withBackgroundResultReports = (s) => s;
        const readPromptSnapshots = () => null;
        ${src.match(/function forwardedInstructionPaths[\s\S]*?(?=function planNativeMemoryExcludes)/)[0]}
        ${composeMatch[0].replace(/function writeAppendedSystemPrompt$/, "")}
        return { composeAppendedSystemPrompt };
      `
      )(fs, path);

      // Both global and workspace forwarded (stale text) -> neither duplicated
      const bothForwarded = composeAppendedSystemPrompt(wsDir, true, [
        `Instructions from: ${globalPath}\n# Global v1\n\nInstructions from: ${wsPath}\n# Project v1`,
      ]);
      assert.ok(!bothForwarded.includes("# Global v2"), "global AGENTS.md must not be duplicated");
      assert.ok(!bothForwarded.includes("# Project v2"), "workspace AGENTS.md must not be duplicated");
      assert.ok(!bothForwarded.includes("Keeping AGENTS.md up to date"), "maintenance hint omitted when forwarded");

      // Only global forwarded -> unforwarded workspace AGENTS.md is preserved
      const onlyGlobal = composeAppendedSystemPrompt(wsDir, true, [
        `Instructions from: ${globalPath}\n# Global v1`,
      ]);
      assert.ok(!onlyGlobal.includes("# Global v2"), "global not duplicated");
      assert.ok(onlyGlobal.includes("# Project v2"), "unforwarded workspace AGENTS.md is preserved");

      // Interactive fallback with stale userInstructions -> no duplicate
      const interactive = composeAppendedSystemPrompt(wsDir, true, ["## opencode subagents"], {
        userInstructions: [{ text: `Instructions from: ${globalPath}\n# Global v1`, content: "# Global v1" }],
      });
      assert.ok(interactive.includes("# Global v2"), "interactive fallback loads fresh global");
      assert.ok(!interactive.includes("# Global v1"), "stale userInstruction copy is deduplicated by path");

      // Patch 10: DCP/compress disclaimer table with distinctive note checks
      const dcpCases = [
        { name: "plain prompt, no flags", extra: ["# Harness"], opts: {}, expectContains: null },
        { name: "mentions Distill (capitalized)", extra: ["Use Distill tool"], opts: {}, expectContains: "The `compress` tool is NOT available" },
        { name: "mentions dcp (lowercase)", extra: ["dcp context"], opts: {}, expectContains: "The `compress` tool is NOT available" },
        { name: "compressEnabled=true", extra: ["# Harness"], opts: { compressEnabled: true }, expectContains: "with a `summary` argument" },
        { name: "opencodeCompressEnabled=true", extra: ["# Harness"], opts: { opencodeCompressEnabled: true }, expectContains: "runs opencode's own `compress` tool" },
      ];
      for (const tc of dcpCases) {
        const out = composeAppendedSystemPrompt(tmpHome, false, tc.extra, tc.opts);
        if (tc.expectContains === null) {
          assert.ok(!out.includes("## Runtime environment: Claude Code CLI"), `Patch 10 omits note: ${tc.name}`);
        } else {
          assert.ok(out.includes(tc.expectContains), `Patch 10 emits right note: ${tc.name}`);
        }
      }
    } finally {
      if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = origXdg;
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
  console.log("Patch 08 + Patch 10 tests: ALL PASSED");
}

// --- 2. Patch 09: remote VM resume, batch caching, miss debounce, rewind check, env isolation ---
{
  const helperMatch = src.match(/var REMOTE_HOST_TTL_MS =[\s\S]*?(?=function findResumePoint)/);
  assert.ok(helperMatch, "remote transcript helper found");
  const warnings = [];
  const {
    parseSshHostFromWrapper,
    resolveRemoteSshHost,
    remoteProjectsDirExpr,
    transcriptExistsAt,
    siblingTranscriptExists,
    remoteTranscriptHoldsEntry,
  } = new Function(
    "log",
    `
    const existsSync2 = () => false;
    ${helperMatch[0]}
    return {
      parseSshHostFromWrapper,
      resolveRemoteSshHost,
      remoteProjectsDirExpr,
      transcriptExistsAt,
      siblingTranscriptExists,
      remoteTranscriptHoldsEntry
    };
  `
  )({ warn: (...a) => warnings.push(a) });

  const origSshHost = process.env.CLAUDE_CODE_SSH_HOST;
  const origProjDir = process.env.CLAUDE_CODE_SSH_PROJECTS_DIR;
  delete process.env.CLAUDE_CODE_SSH_HOST;
  delete process.env.CLAUDE_CODE_SSH_PROJECTS_DIR;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-patch09-"));
  try {
    assert.equal(parseSshHostFromWrapper('#!/bin/bash\nssh remote-vm "tar -xf -"'), "remote-vm");
    assert.equal(parseSshHostFromWrapper('#!/bin/bash\nexec ssh -T "${SSH_FWD[@]}" remote-vm "$CMD"'), "remote-vm");
    assert.equal(parseSshHostFromWrapper('ELF binary\nssh remote-vm "x"'), null);
    assert.equal(parseSshHostFromWrapper('#!/bin/bash\n# ssh fake "x"\necho hi'), null);

    // Projects dir sanitizer (injection guard)
    assert.equal(remoteProjectsDirExpr(), '"$HOME/.claude/projects"');
    process.env.CLAUDE_CODE_SSH_PROJECTS_DIR = "/custom/projects";
    assert.equal(remoteProjectsDirExpr(), '"/custom/projects"');
    process.env.CLAUDE_CODE_SSH_PROJECTS_DIR = "/x;rm -rf /";
    assert.equal(remoteProjectsDirExpr(), '"$HOME/.claude/projects"', "unsafe projects dir falls back to default");
    delete process.env.CLAUDE_CODE_SSH_PROJECTS_DIR;

    const realShim = path.join(tmpDir, "real-shim.sh");
    const hopShim = path.join(tmpDir, "acc-wrapper.sh");
    const bigScript = path.join(tmpDir, "big.sh");
    fs.writeFileSync(realShim, '#!/bin/bash\nexec ssh -T remote-vm "$REMOTE_CMD"\n');
    fs.writeFileSync(hopShim, `#!/bin/bash\nexec "${realShim}" "$@"\n`);
    fs.writeFileSync(bigScript, "#!/bin/bash\n" + "#".repeat(70000) + '\nssh remote-vm "x"\n');

    assert.equal(resolveRemoteSshHost(hopShim), "remote-vm", "follows 1-hop exec wrapper");
    assert.equal(resolveRemoteSshHost(bigScript), null, "rejects oversized script >= 64KB");

    // Explicit CLAUDE_CODE_SSH_HOST wins over wrapper parsing
    process.env.CLAUDE_CODE_SSH_HOST = "override-vm";
    assert.equal(resolveRemoteSshHost(bigScript), "override-vm", "explicit env host overrides script detection");
    delete process.env.CLAUDE_CODE_SSH_HOST;

    // Batch caching + miss debounce refresh after 5s
    let sshCalls = 0;
    let clock = 1_000_000;
    const remoteListings = [
      "/home/u/.claude/projects/-proj/aaa.jsonl\n/home/u/.claude/projects/-proj/bbb.jsonl\n",
      "/home/u/.claude/projects/-proj/aaa.jsonl\n/home/u/.claude/projects/-proj/bbb.jsonl\n/home/u/.claude/projects/-proj/fresh.jsonl\n",
    ];
    const fakeCp = {
      spawnSync: (_bin, args) => {
        sshCalls++;
        if (args[args.length - 1].includes("grep -qF")) {
          return { status: args[args.length - 1].includes("uuid-ok") ? 0 : 1, stdout: "" };
        }
        const out = remoteListings[Math.min(sshCalls - 1, remoteListings.length - 1)];
        return { status: 0, stdout: out };
      },
    };
    const deps = { existsSync: () => false, cp: fakeCp, now: () => clock };
    assert.equal(transcriptExistsAt("/p/aaa.jsonl", realShim, deps), true, "finds aaa.jsonl");
    assert.equal(transcriptExistsAt("/p/bbb.jsonl", realShim, deps), true, "finds bbb.jsonl");
    assert.equal(transcriptExistsAt("/p/fresh.jsonl", realShim, deps), false, "miss within 5s uses cache");
    assert.equal(sshCalls, 1, "3 lookups within 5s perform only 1 SSH call");

    // Advance 6s (past 5s miss debounce, still inside 30s TTL) -> miss triggers one refresh and finds fresh.jsonl
    clock += 6_000;
    assert.equal(transcriptExistsAt("/p/fresh.jsonl", realShim, deps), true, "miss past debounce refreshes and finds fresh.jsonl");
    assert.equal(sshCalls, 2, "refresh ran once");

    // Rewind-fork callsite passes options.cliPath when checkpoint omits cliPath
    assert.ok(
      src.includes("checkpoint.cliPath ?? options.cliPath"),
      "planRewindFork falls back to options.cliPath"
    );
    const rewindCallMatches = src.match(/interactive: useInteractive,\n\s+cliPath,/g) ?? [];
    assert.equal(rewindCallMatches.length, 2, "both planRewindFork calls forward cliPath");

    // Rewind-fork remote entry check
    assert.equal(remoteTranscriptHoldsEntry("/p/aaa.jsonl", "uuid-ok", realShim, deps), true, "remote rewind finds matching uuid");
    assert.equal(remoteTranscriptHoldsEntry("/p/aaa.jsonl", "uuid-miss", realShim, deps), false, "remote rewind returns false on missing uuid");
    const callsBeforeUnsafeUuid = sshCalls;
    assert.equal(remoteTranscriptHoldsEntry("/p/aaa.jsonl", "bad;uuid", realShim, deps), false, "remote rewind rejects unsafe uuid");
    assert.equal(sshCalls, callsBeforeUnsafeUuid, "unsafe uuid never invokes SSH");

    // Unsafe filename rejected without calling SSH
    const callsBeforeUnsafe = sshCalls;
    assert.equal(transcriptExistsAt("/p/';id;'.jsonl", realShim, deps), false, "rejects unsafe filename");
    assert.equal(sshCalls, callsBeforeUnsafe, "unsafe filename never invokes SSH");

    // SSH failure (status 255) returns false and logs warning
    clock += 40_000;
    const failDeps = {
      existsSync: () => false,
      cp: { spawnSync: () => ({ status: 255, stdout: "" }) },
      now: () => clock,
    };
    assert.equal(transcriptExistsAt("/p/aaa.jsonl", realShim, failDeps), false, "SSH status 255 returns false");
    assert.ok(warnings.length > 0, "logs warning on SSH failure");

    // Local fast-path succeeds without touching SSH
    assert.equal(
      transcriptExistsAt("/p/local.jsonl", realShim, {
        existsSync: () => true,
        cp: { spawnSync: () => { throw new Error("must not call ssh"); } },
      }),
      true,
      "local existsSync short-circuits without SSH"
    );

    // Sibling helper: crossAccount / siblingCwd stay local-only; same-account same-cwd uses remote
    clock += 10_000;
    assert.equal(siblingTranscriptExists("/p/aaa.jsonl", realShim, true, void 0, deps), false, "crossAccount stays local-only");
    assert.equal(siblingTranscriptExists("/p/aaa.jsonl", realShim, false, "/other", deps), false, "siblingCwd stays local-only");
    assert.equal(siblingTranscriptExists("/p/aaa.jsonl", realShim, false, void 0, deps), true, "same-account same-cwd uses remote check");
  } finally {
    if (origSshHost === undefined) delete process.env.CLAUDE_CODE_SSH_HOST;
    else process.env.CLAUDE_CODE_SSH_HOST = origSshHost;
    if (origProjDir === undefined) delete process.env.CLAUDE_CODE_SSH_PROJECTS_DIR;
    else process.env.CLAUDE_CODE_SSH_PROJECTS_DIR = origProjDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log("Patch 09 (remote VM resume + rewind) tests: ALL PASSED");
}

// --- 3. Patch 02: pre-init 90s vs post-init 240s watchdog + env override ---
{
  const fn1 = src.match(/function resolveStartWatchdogMs\(\)[\s\S]*?\n\}/);
  const fn2 = src.match(/function startWatchdogDelayMs\([\s\S]*?\n\}/);
  assert.ok(fn1 && fn2, "watchdog functions found");
  const { resolveStartWatchdogMs, startWatchdogDelayMs } = new Function(`
    const START_WATCHDOG_INIT_MARGIN_MS = 3e4;
    const effectiveSpawnMcpTimeoutMs = () => 3e4;
    ${fn1[0]}
    ${fn2[0]}
    return { resolveStartWatchdogMs, startWatchdogDelayMs };
  `)();
  const orig = process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  delete process.env.CLAUDE_CODE_START_WATCHDOG_MS;
  try {
    const cfg = resolveStartWatchdogMs();
    assert.equal(cfg, 24e4, "post-init default is 240s");
    assert.equal(startWatchdogDelayMs(cfg, true, 3e4), 9e4, "pre-init bounded to 90s without env override");
    assert.equal(startWatchdogDelayMs(cfg, false, 3e4), 24e4, "post-init gets full 240s");

    process.env.CLAUDE_CODE_START_WATCHDOG_MS = "600000";
    const envCfg = resolveStartWatchdogMs();
    assert.equal(envCfg, 600000, "env override applies to configuredMs");
    assert.equal(startWatchdogDelayMs(envCfg, true, 3e4), 600000, "env override also applies pre-init");
  } finally {
    if (orig === undefined) delete process.env.CLAUDE_CODE_START_WATCHDOG_MS;
    else process.env.CLAUDE_CODE_START_WATCHDOG_MS = orig;
  }
  console.log("Patch 02 (watchdog pre/post-init + env override) tests: ALL PASSED");
}

// --- 4. Patch 04: proxy error outputs map to MCP error kind (red if error-text/error-json/execution-denied return kind:"text") ---
{
  const p04Match = src.match(
    /if \(output\.type === "json"\) \{[\s\S]*?if \(output\.type === "content" && Array\.isArray\(output\.value\)\)/
  );
  assert.ok(p04Match, "patch 04 block found");
  const mapOutput = new Function(
    "output",
    `
    ${p04Match[0].replace(/if \(output\.type === "content" && Array\.isArray\(output\.value\)\)$/, "")}
    return { kind: "fallthrough" };
  `
  );
  assert.deepEqual(mapOutput({ type: "json", value: { a: 1 } }), { kind: "text", text: '{"a":1}' });
  assert.deepEqual(mapOutput({ type: "error-text", value: "boom" }), { kind: "error", message: "boom" });
  assert.deepEqual(mapOutput({ type: "error-json", value: { code: 42 } }), { kind: "error", message: '{"code":42}' });
  const denied = mapOutput({ type: "execution-denied", reason: "policy" });
  assert.equal(denied.kind, "error");
  assert.ok(denied.message.includes("policy"));
  console.log("Patch 04 (proxy error mapping) tests: ALL PASSED");
}

// --- 4b. Patch 01: glob forwarding excludes `execute` and tracks unknown/collided accurately ---
{
  const globBlock = src.match(/const defFromItem = \(item\) =>[\s\S]*?const item = byLowerId\.get\(name\.toLowerCase\(\)\);/);
  assert.ok(globBlock, "patch 01 glob block found");
  const runGlobs = new Function(
    "requested",
    "byLowerId",
    "taken",
    `
    const out = [];
    const seen = new Set();
    const unknown = [];
    const collided = [];
    ${globBlock[0]}
      if (item && !taken.has(item.id) && !seen.has(item.id)) { seen.add(item.id); out.push(defFromItem(item)); }
    }
    return { out, unknown, collided };
  `
  );
  const byLowerId = new Map([
    ["openchamber_web", { id: "openchamber_web", description: "w", parameters: { type: "object", properties: {} } }],
    ["execute", { id: "execute", description: "e", parameters: { type: "object", properties: {} } }],
    ["taken_tool", { id: "taken_tool", description: "t", parameters: { type: "object", properties: {} } }],
  ]);
  const res = runGlobs(["*", "taken_*", "missing_*"], byLowerId, new Set(["taken_tool"]));
  assert.deepEqual(res.out.map((t) => t.name), ["openchamber_web"], "glob `*` forwards openchamber_web and never captures execute");
  assert.deepEqual(res.collided, ["taken_tool", "taken_tool"], "collided tool recorded without marking glob unknown");
  assert.deepEqual(res.unknown, ["missing_*"], "only truly unmatched glob marked unknown");
  console.log("Patch 01 (glob forwarding & execute exclusion) tests: ALL PASSED");
}

// --- 5. apply.py CLI behavior: idempotency, legacy v1 rejection, chmod preservation, entrypoint recovery ---
// (red if check_versioned_marker returns false, write_atomic drops mode, or patch_local_entrypoint is skipped)
{
  const applyPy = path.join(path.dirname(new URL(import.meta.url).pathname), "apply.py");
  if (fs.existsSync(applyPy)) {
    const tmpPkg = fs.mkdtempSync(path.join(os.tmpdir(), "cc-apply-cli-"));
    try {
      const distDir = path.join(tmpPkg, "dist");
      fs.mkdirSync(distDir, { recursive: true });
      const copyJs = path.join(distDir, "index.js");
      fs.copyFileSync(bundlePath, copyJs);
      fs.chmodSync(copyJs, 0o640);
      fs.writeFileSync(
        path.join(tmpPkg, "package.json"),
        JSON.stringify({ name: "pkg", exports: { ".": { import: "./dist/index.js" } } }, null, 2) + "\n"
      );

      // Re-run on already-patched v2 bundle -> 0 patches applied, entrypoint created, mode 0640 preserved, byte-identical
      const before = fs.readFileSync(copyJs);
      const r1 = spawnSync("python3", [applyPy, copyJs], { encoding: "utf8" });
      assert.equal(r1.status, 0, `idempotent apply.py failed: ${r1.stderr}`);
      assert.ok(r1.stdout.includes("Наложено правок в бандле: 0 из"), "re-run applies 0 patches");
      assert.equal(Buffer.compare(fs.readFileSync(copyJs), before), 0, "bundle bytes unchanged");
      assert.equal(fs.statSync(copyJs).mode & 0o777, 0o640, "file mode 0640 preserved");
      assert.ok(fs.existsSync(path.join(tmpPkg, "index.js")), "entrypoint index.js created");
      const meta = JSON.parse(fs.readFileSync(path.join(tmpPkg, "package.json"), "utf8"));
      assert.equal(meta.exports["."], "./index.js", "package.json exports converted to string");

      // Legacy v1 marker without v2 marker -> must fail with clear PatchError
      const legacyJs = path.join(distDir, "legacy.js");
      fs.writeFileSync(
        legacyJs,
        src.replace("// PATCH(local): 01 globs v2", "// PATCH(local): glob entries.")
      );
      const rLegacy = spawnSync("python3", [applyPy, legacyJs], { encoding: "utf8" });
      assert.notEqual(rLegacy.status, 0, "legacy v1 bundle must be rejected");
      assert.ok(rLegacy.stderr.includes("прошлой редакцией"), "error explains legacy v1 mismatch");
    } finally {
      fs.rmSync(tmpPkg, { recursive: true, force: true });
    }
    console.log("apply.py CLI (idempotency, legacy rejection, mode, entrypoint) tests: ALL PASSED");
  }
}

console.log("ALL PATCH TESTS PASSED");
