# openchamber-plugins

OpenCode plugins, OpenChamber extensions, skills, and local patchsets:

- [`plugins/antigravity-acp-handoff`](plugins/antigravity-acp-handoff) — OpenCode plugin bridging Antigravity CLI (`agy acp`) with Thin ACP Mode, Code Mode MCP relay (including full `execute` tool catalog), and OpenChamber GUI controls.
- [`extensions/antigravity-usage`](extensions/antigravity-usage) — OpenChamber status/usage extension displaying cached and live quota windows for Antigravity, Claude, Codex, Qwen, and z.ai.
- [`patches/opencode-claude-code-plugin`](patches/opencode-claude-code-plugin) — Anchor-verified local patchset (`apply.py` + `0.81.0.diff`) on top of `khalilgharbaoui/opencode-claude-code-plugin` 0.81.0 (glob patterns in `proxyOpencodeTools`, longer start watchdog, todo hint, proxy error forwarding, total history cap, model list cleanup, OpenCode 2 local entrypoint).
- [`skills/flash-delivery`](skills/flash-delivery/SKILL.md) — OpenCode skill for end-to-end task delivery with Flash execution and multi-model review rounds.
