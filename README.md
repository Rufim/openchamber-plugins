# openchamber-plugins

OpenCode plugins, OpenChamber extensions, skills, slash commands, and local patchsets:

- [`plugins/antigravity-acp-handoff`](plugins/antigravity-acp-handoff) — OpenCode plugin bridging Antigravity CLI (`agy acp`) with Thin ACP Mode, Code Mode MCP relay (including full `execute` tool catalog), and OpenChamber GUI controls.
- [`extensions/antigravity-usage`](extensions/antigravity-usage) — OpenChamber status/usage extension displaying cached and live quota windows for Antigravity, Claude, Codex, Qwen, and z.ai.
- [`patches/opencode-claude-code-plugin`](patches/opencode-claude-code-plugin) — Anchor-verified local patchset (`apply.py` + `0.81.0.diff`) on top of `khalilgharbaoui/opencode-claude-code-plugin` 0.81.0 (glob patterns in `proxyOpencodeTools`, longer start watchdog, todo hint, proxy error forwarding, total history cap, model list cleanup, single-source `AGENTS.md` deduplication, remote SSH/VM `--resume` transcript check, conditional DCP/compress note, OpenCode 2 local entrypoint).
- [`skills/decomposition`](skills/decomposition/SKILL.md) — Large-task decomposition rules: when to split, logical/complexity boundaries, strong-exemplar → simple-replication pattern, dependency table, and pre-delivery check.
- [`skills/discipline`](skills/discipline/SKILL.md) — Universal execution discipline: 16 rules for delegated tasks, measurements, benchmarks, and model comparisons.
- [`skills/review-rules`](skills/review-rules/SKILL.md) — Universal code review principles, checklist, test/comment criteria, response format, and reviewer prompt template.
- [`skills/task-flow`](skills/task-flow/SKILL.md) — End-to-end task delivery workflow: design, verification, implementation, review rounds, model roles, and final report.
- [`skills/test-writing`](skills/test-writing/SKILL.md) — Universal test design and verification principles: test pyramid, red probes, mutation checks, and removing obsolete tests.
- [`commands/`](commands) — OpenCode/OpenChamber slash commands (`/decomposition`, `/discipline`, `/review-rules`, `/task-flow`, `/test-writing`) invoking the matching skills.
