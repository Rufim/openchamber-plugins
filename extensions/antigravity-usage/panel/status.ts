import { connectHost } from "@openchamber/sdk";
import { applyHostReady } from "@openchamber/sdk/ui";

const host = connectHost();
const root = document.getElementById("root")!;

const openState: Record<string, boolean> = {
  antigravity: false,
  claude: false,
  codex: false,
  zai: false,
  qwen: false,
};

type Tone = "" | "warning" | "error";

interface Note {
  text: string;
  tone: Tone;
  until: number;
}

let antigravityData: any = null;
let claudeData: any = null;
let exitIpData: any = null;
let zaiData: any = null;
let qwenData: any = null;
let codexData: any = null;
let antigravityBusy = false;
let qwenBusy = false;
let codexBusy = false;
let antigravityNote: Note | null = null;
let codexNote: Note | null = null;

const NOTE_TTL_MS = 120_000;

function el(tag: string, className?: string, text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clamp(value: number) {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}

function percent(value: number) {
  return Number.isFinite(value) ? `${Math.round(value)}%` : "\u2014";
}

function durationText(ts: number) {
  const seconds = Math.max(0, Math.round((ts - Date.now()) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}\u0434 ${hours}\u0447`;
  if (hours > 0) return `${hours}\u0447 ${minutes}\u043c`;
  return `${minutes}\u043c`;
}

// The panel speaks the machine's own zone and says so: the CLI prints the same
// clock with the same suffix, so a reset never shows two different times.
const ZONE_LABEL = (() => {
  try {
    const offset = -new Date().getTimezoneOffset();
    const sign = offset >= 0 ? "+" : "-";
    const hours = Math.floor(Math.abs(offset) / 60);
    const minutes = Math.abs(offset) % 60;
    return minutes === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${String(minutes).padStart(2, "0")}`;
  } catch {
    return "";
  }
})();

function formatDateTime(ts: number) {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return ZONE_LABEL ? `${stamp} ${ZONE_LABEL}` : stamp;
}

function ageText(ts: number) {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}\u0434 ${hours}\u0447 \u043d\u0430\u0437\u0430\u0434`;
  if (hours > 0) return `${hours}\u0447 ${minutes}\u043c \u043d\u0430\u0437\u0430\u0434`;
  if (minutes > 0) return `${minutes}\u043c \u043d\u0430\u0437\u0430\u0434`;
  return "\u0442\u043e\u043b\u044c\u043a\u043e \u0447\u0442\u043e";
}

function resetText(ts: number | null | undefined) {
  if (!ts) return "\u0441\u0431\u0440\u043e\u0441 \u043d\u0435 \u0437\u0430\u0434\u0430\u043d";
  return `\u0441\u0431\u0440\u043e\u0441 ${formatDateTime(ts)} \u00b7 \u0447\u0435\u0440\u0435\u0437 ${durationText(ts)}`;
}

function applyTone(node: HTMLElement, remaining: number) {
  if (!Number.isFinite(remaining)) return;
  if (remaining <= 5) node.dataset.tone = "error";
  else if (remaining <= 15) node.dataset.tone = "warning";
}

const WINDOW_LABELS: Record<string, string> = {
  "gemini-weekly": "\u041d\u0435\u0434\u0435\u043b\u044f",
  "gemini-5h": "5 \u0447",
  "3p-weekly": "\u041d\u0435\u0434\u0435\u043b\u044f",
  "3p-5h": "5 \u0447",
  "gemini-argon-wtu-weekly": "\u041d\u0435\u0434\u0435\u043b\u044f",
  "claude-weekly": "\u041d\u0435\u0434\u0435\u043b\u044f",
  "claude-5h": "5 \u0447",
  "claude-claude_code": "Claude Code",
  "claude-chat": "Chats",
  "claude-cowork": "Cowork",
  "claude-other": "Other",
  "codex-5h": "5 \u0447",
  "codex-weekly": "\u041d\u0435\u0434\u0435\u043b\u044f",
  "codex-codex": "Codex",
};

const GROUP_LABELS: Record<string, string> = {
  "Gemini Models": "Gemini",
  "Claude and GPT models": "Claude/GPT",
  "Gemini 4 Argon": "Argon",
  "Weekly breakdown": "\u041f\u043e \u043f\u043e\u0432\u0435\u0440\u0445\u043d\u043e\u0441\u0442\u044f\u043c",
};

function labelFor(bucket: any) {
  return WINDOW_LABELS[bucket.id] || bucket.name;
}

function groupLabel(group: any) {
  return GROUP_LABELS[group.name] || group.name;
}

// A window whose reset time has already passed is stale: its remaining share
// no longer describes the live quota, so it must not drive the header.
function windowExpired(bucket: any) {
  const reset = Number(bucket?.resetAt);
  return Number.isFinite(reset) && reset > 0 && reset <= Date.now();
}

function isExcludedFromAntigravityHeader(group: any, bucket: any) {
  const combined = `${group?.name || ""} ${bucket?.id || ""} ${bucket?.name || ""}`;
  // Exclude Argon and the third-party "Claude and GPT models" (3p-*) bucket
  // from the Antigravity blind header; both stay visible in the details.
  if (/argon/i.test(combined)) return true;
  if (/claude|gpt/i.test(String(group?.name || ""))) return true;
  if (/^3p-/i.test(String(bucket?.id || ""))) return true;
  return false;
}

function primaryOfAntigravity(groups: any[]) {
  let best: { group: any; bucket: any } | null = null;
  for (const group of groups || []) {
    for (const bucket of group.buckets || []) {
      if (!Number.isFinite(bucket.remainingPercent)) continue;
      if (isExcludedFromAntigravityHeader(group, bucket)) continue;
      // The header shows the tightest of the five-hour and the weekly window
      // (whichever is closer to exhaustion), so an exhausted 5h quota is not
      // hidden behind a healthy weekly one.
      if (windowExpired(bucket)) continue;
      if (!best || bucket.remainingPercent < best.bucket.remainingPercent) {
        best = { group, bucket };
      }
    }
  }
  return best;
}

function primaryOfCodex(groups: any[]) {
  let best: { group: any; bucket: any } | null = null;
  for (const group of groups || []) {
    if (/breakdown/i.test(String(group?.name || ""))) continue;
    for (const bucket of group.buckets || []) {
      if (!Number.isFinite(bucket.remainingPercent)) continue;
      if (windowExpired(bucket)) continue;
      if (!best || bucket.remainingPercent < best.bucket.remainingPercent) {
        best = { group, bucket };
      }
    }
  }
  return best;
}

function primaryOfClaude(groups: any[]) {
  let best: { group: any; bucket: any } | null = null;
  for (const group of groups || []) {
    if (/breakdown/i.test(String(group?.name || ""))) continue;
    for (const bucket of group.buckets || []) {
      if (!Number.isFinite(bucket.remainingPercent)) continue;
      // Claude Max: the header shows the tightest of the weekly and the
      // five-hour windows (whichever is closer to exhaustion).
      if (windowExpired(bucket)) continue;
      if (!best || bucket.remainingPercent < best.bucket.remainingPercent) {
        best = { group, bucket };
      }
    }
  }
  return best;
}

function primaryOfZai(buckets: any[]) {
  let best: any = null;
  for (const bucket of buckets || []) {
    if (!Number.isFinite(bucket.remainingPercent)) continue;
    if (!best || bucket.remainingPercent < best.bucket.remainingPercent) best = { group: null, bucket };
  }
  return best;
}

// Qwen: the tightest reported window drives the header. The cabinet returns
// the weekly agent credits plus the daily model/image/video allowances.
function primaryOfQwen(data: any) {
  let best: { group: any; bucket: any } | null = null;
  for (const bucket of data?.buckets || []) {
    if (!Number.isFinite(bucket?.remainingPercent)) continue;
    if (windowExpired(bucket)) continue;
    if (!best || bucket.remainingPercent < best.bucket.remainingPercent) {
      best = { group: null, bucket };
    }
  }
  return best;
}

function renderMetric(bucket: any) {
  const row = el("div", "metric");
  const top = el("div", "top");
  top.append(el("div", "name", labelFor(bucket)));
  if (bucket.kind === "tokens" || bucket.kind === "requests") {
    const requests = Number(bucket.requests) || 0;
    const tokens = Number(bucket.tokens) || 0;
    const value = el("div", "value", `${requests} \u0437\u0430\u043f\u0440.`);
    value.title = "\u041f\u043e \u0434\u0430\u043d\u043d\u044b\u043c OpenCode: \u043a\u0432\u043e\u0442\u0443 \u043f\u0440\u043e\u0432\u0430\u0439\u0434\u0435\u0440 \u043d\u0435 \u043e\u0442\u0434\u0430\u0451\u0442";
    top.append(value);
    row.append(top, el("div", "meta", `${formatTokens(tokens)} \u0442\u043e\u043a\u0435\u043d\u043e\u0432 \u0437\u0430 \u043e\u043a\u043d\u043e`));
    return row;
  }
  const value = el("div", "value", percent(bucket.remainingPercent));
  applyTone(value, bucket.remainingPercent);
  top.append(value);

  const bar = el("div", "bar");
  const fill = el("div", "fill");
  fill.style.width = `${clamp(bucket.usedPercent)}%`;
  applyTone(fill, bucket.remainingPercent);
  bar.append(fill);

  row.append(top, bar, el("div", "meta", resetText(bucket.resetAt)));
  return row;
}

function formatTokens(value: number) {
  if (!Number.isFinite(value)) return "\u2014";
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(0)}K`;
  return String(value);
}

function activeNote(note: Note | null) {
  if (!note) return null;
  if (note.until <= Date.now()) return null;
  return note;
}

// Claude limits are captured passively from Claude Code stream-json sessions,
// so a long gap without a message means the snapshot is simply old.
function passiveNote(updatedAt: unknown): Note | null {
  const at = Number(updatedAt);
  if (!Number.isFinite(at) || at <= 0) return null;
  if (Date.now() - at < 3_600_000) return null;
  return {
    text: "\u0414\u0430\u043d\u043d\u044b\u0435 \u0441\u0442\u0430\u0440\u0448\u0435 \u0447\u0430\u0441\u0430 \u2014 \u043e\u0431\u043d\u043e\u0432\u044f\u0442\u0441\u044f \u043f\u043e\u0441\u043b\u0435 \u0441\u043b\u0435\u0434\u0443\u044e\u0449\u0435\u0433\u043e \u0441\u043e\u043e\u0431\u0449\u0435\u043d\u0438\u044f \u0432 Claude Code",
    tone: "warning",
    until: Number.POSITIVE_INFINITY,
  };
}

interface SubscriptionOptions {
  key: string;
  title: string;
  groups: any[];
  error: string;
  primary: { group: any; bucket: any } | null;
  summaryText: string;
  tooltip: string;
  updatedAt?: number;
  note: Note | null;
  actionButton?: HTMLButtonElement;
  footer?: HTMLElement | null;
}

function renderExitIp(data: any): HTMLElement | null {
  if (!data || typeof data !== "object") return null;
  const row = el("div", "exit-ip");
  const dot = el("span", "exit-ip-dot");
  row.append(dot);

  const ip = typeof data.ip === "string" ? data.ip : "";
  const checked = data.checkedAt ? ageText(Number(data.checkedAt)) : "";

  if (!ip || data.ok === false) {
    row.dataset.tone = "warning";
    row.append(el("span", "", `IP: ошибка проверки${data.error ? ` (${data.error})` : ""}`));
    if (checked) row.title = `Проверено ${checked}`;
    return row;
  }

  if (data.risk === true) {
    row.dataset.tone = "error";
    const reason = data.reasons ? `: ${data.reasons}` : "";
    row.append(el("span", "", `IP ${ip} · РИСК${reason}`));
    row.title = `Выходной IP помечен как прокси/дата-центр${checked ? ` · проверено ${checked}` : ""}`;
    return row;
  }

  row.append(el("span", "", `IP ${ip} · чистый`));
  const metaParts: string[] = [];
  if (data.isp) metaParts.push(String(data.isp));
  if (checked) metaParts.push(`проверено ${checked}`);
  if (metaParts.length > 0) row.title = metaParts.join(" · ");
  return row;
}

function renderSubscription(opts: SubscriptionOptions) {
  const details = el("details", "blind") as HTMLDetailsElement;
  details.open = !!openState[opts.key];
  details.addEventListener("toggle", () => {
    openState[opts.key] = details.open;
    syncHeight();
  });

  const summary = el("summary");
  const summaryBody = el("div", "summary-body");
  const summaryTop = el("div", "summary-top");
  const name = el("span", "name", opts.title);
  if (opts.summaryText) name.append(el("span", "window", opts.summaryText));
  summaryTop.append(name);

  const actions = el("div", "summary-actions");
  if (opts.actionButton) actions.append(opts.actionButton);
  const value = el(
    "span",
    "value",
    opts.error ? "!" : percent(opts.primary ? opts.primary.bucket.remainingPercent : NaN),
  );
  if (opts.error) value.dataset.tone = "error";
  else if (opts.primary) applyTone(value, opts.primary.bucket.remainingPercent);
  value.title = opts.error || opts.tooltip;
  actions.append(value);
  summaryTop.append(actions);
  summaryBody.append(summaryTop);

  const subtitleParts: string[] = [];
  if (opts.primary) subtitleParts.push(resetText(opts.primary.bucket.resetAt));
  else if (!opts.error) subtitleParts.push("\u043d\u0435\u0442 \u0434\u0430\u043d\u043d\u044b\u0445");
  if (opts.updatedAt) subtitleParts.push(`\u0434\u0430\u043d\u043d\u044b\u0435 ${ageText(opts.updatedAt)}`);
  if (subtitleParts.length > 0) {
    summaryBody.append(el("div", "summary-reset", subtitleParts.join(" \u00b7 ")));
  }
  const note = activeNote(opts.note);
  if (note) {
    const noteEl = el("div", "summary-note", note.text);
    if (note.tone) noteEl.dataset.tone = note.tone;
    summaryBody.append(noteEl);
  }
  if (opts.footer) {
    summaryBody.append(opts.footer);
  }
  summary.append(summaryBody);
  details.append(summary);

  const body = el("div", "blind-body");
  if (opts.error) {
    body.append(el("div", "error", opts.error));
  } else {
    for (const group of opts.groups) {
      if (group.name) body.append(el("div", "group", group.name));
      for (const bucket of group.buckets || []) body.append(renderMetric(bucket));
    }
    if (!opts.groups.some((group) => (group.buckets || []).length)) {
      body.append(el("div", "meta", "\u041d\u0435\u0442 \u0434\u0430\u043d\u043d\u044b\u0445 \u043f\u043e \u043b\u0438\u043c\u0438\u0442\u0430\u043c"));
    }
  }
  details.append(body);
  return details;
}

function syncHeight() {
  requestAnimationFrame(() => {
    const h = Math.max(96, Math.ceil(document.body.scrollHeight) + 2);
    host.setHeight(h).catch(() => {});
  });
}

function makeButton(busy: boolean, title: string, onClick: () => void) {
  const button = el("button", "refresh-btn", busy ? "..." : "\u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c") as HTMLButtonElement;
  button.type = "button";
  button.disabled = busy;
  button.title = title;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

function renderAll() {
  const antigravity = antigravityData || { ok: false, groups: [], error: "\u0417\u0430\u0433\u0440\u0443\u0437\u043a\u0430..." };
  const antigravityGroups = antigravity.ok ? antigravity.groups || [] : [];
  const antigravityPrimary = primaryOfAntigravity(antigravityGroups);

  const claude = claudeData || { ok: false, groups: [], error: "\u041d\u0435\u0442 \u043a\u0435\u0448\u0430 Claude" };
  const claudeGroups = claude.ok ? claude.groups || [] : [];
  const claudePrimary = primaryOfClaude(claudeGroups);

  const codex = codexData || { ok: false, groups: [], error: "\u041d\u0435\u0442 \u043a\u0435\u0448\u0430 ChatGPT" };
  const codexGroups = codex.ok ? codex.groups || [] : [];
  const codexPrimary = primaryOfCodex(codexGroups);

  const antigravityButton = makeButton(
    antigravityBusy,
    "\u0417\u0430\u043f\u0440\u043e\u0441\u0438\u0442\u044c Antigravity \u0441\u0435\u0439\u0447\u0430\u0441 (agy -p /usage)",
    () => void refreshAntigravity(),
  );
  const codexButton = makeButton(
    codexBusy,
    "\u0417\u0430\u043f\u0440\u043e\u0441\u0438\u0442\u044c ChatGPT \u0441\u0435\u0439\u0447\u0430\u0441 (codex app-server)",
    () => void refreshCodex(),
  );
  const qwenButton = makeButton(
    qwenBusy,
    "\u041e\u0431\u043d\u043e\u0432\u0438\u0442\u044c \u043a\u0432\u043e\u0442\u0443 Qwen \u0438\u0437 \u043a\u0430\u0431\u0438\u043d\u0435\u0442\u0430",
    () => void refreshQwen(),
  );

  root.replaceChildren(
    renderSubscription({
      key: "antigravity",
      title: "Antigravity",
      groups: antigravityGroups,
      error: antigravity.ok ? "" : antigravity.error || "Failed to load usage data",
      primary: antigravityPrimary,
      summaryText: antigravityPrimary
        ? `${groupLabel(antigravityPrimary.group)}, ${labelFor(antigravityPrimary.bucket)}`
        : "",
      tooltip: "\u0421\u0430\u043c\u044b\u0439 \u0442\u0435\u0441\u043d\u044b\u0439 \u0438\u0437 5-\u0447\u0430\u0441\u043e\u0432\u043e\u0433\u043e \u0438 \u043d\u0435\u0434\u0435\u043b\u044c\u043d\u043e\u0433\u043e \u043b\u0438\u043c\u0438\u0442\u0430 Antigravity (\u0431\u0435\u0437 Claude/GPT \u0438 Argon)",
      updatedAt: antigravity.updatedAt,
      note: antigravityNote,
      actionButton: antigravityButton,
    }),
    renderSubscription({
      key: "claude",
      title: (claudeData && claudeData.planLabel) || "Claude",
      groups: claudeGroups,
      error: claude.ok ? "" : claude.error || "\u041d\u0435\u0442 \u043a\u0435\u0448\u0430 Claude",
      primary: claudePrimary,
      summaryText: claudePrimary ? labelFor(claudePrimary.bucket) : "",
      tooltip: "\u041b\u0438\u043c\u0438\u0442\u044b Claude \u043e\u0431\u043d\u043e\u0432\u043b\u044f\u044e\u0442\u0441\u044f \u043f\u0430\u0441\u0441\u0438\u0432\u043d\u043e \u0438\u0437 \u0441\u0435\u0441\u0441\u0438\u0439 Claude Code (\u0431\u0435\u0437 \u043b\u0438\u0448\u043d\u0438\u0445 \u0437\u0430\u043f\u0440\u043e\u0441\u043e\u0432 \u043a API)",
      updatedAt: claude.updatedAt,
      note: passiveNote(claude.updatedAt),
      footer: renderExitIp(exitIpData),
    }),
    renderSubscription({
      key: "codex",
      title: (codexData && codexData.planLabel) || "ChatGPT",
      groups: codexGroups,
      error: codex.ok ? "" : codex.error || "\u041d\u0435\u0442 \u043a\u0435\u0448\u0430 ChatGPT",
      primary: codexPrimary,
      summaryText: codexPrimary ? labelFor(codexPrimary.bucket) : "",
      tooltip: "\u041b\u0438\u043c\u0438\u0442\u044b ChatGPT: \u0447\u0438\u0442\u0430\u044e\u0442\u0441\u044f \u043e\u0444\u0438\u0446\u0438\u0430\u043b\u044c\u043d\u044b\u043c \u043a\u043b\u0438\u0435\u043d\u0442\u043e\u043c Codex (account/rateLimits/read)",
      updatedAt: codex.updatedAt,
      note: codexNote,
      actionButton: codexButton,
    }),
    renderSubscription({
      key: "qwen",
      title: (qwenData && qwenData.planLabel) || "Qwen",
      groups: qwenData && qwenData.ok
        ? [{ name: qwenData.note || "", buckets: qwenData.buckets || [] }]
        : [],
      error: qwenData && qwenData.ok ? "" : (qwenData && qwenData.error) || "\u041d\u0435\u0442 \u0434\u0430\u043d\u043d\u044b\u0445",
      primary: primaryOfQwen(qwenData),
      summaryText: qwenSummary(qwenData),
      tooltip: "\u041a\u0432\u043e\u0442\u0430 Qwen \u0447\u0438\u0442\u0430\u0435\u0442\u0441\u044f \u0438\u0437 \u043a\u0430\u0431\u0438\u043d\u0435\u0442\u0430 (cookie \u0431\u0440\u0430\u0443\u0437\u0435\u0440\u0430): \u043d\u0435\u0434\u0435\u043b\u044c\u043d\u044b\u0435 \u043a\u0440\u0435\u0434\u0438\u0442\u044b \u0438 \u0434\u043d\u0435\u0432\u043d\u044b\u0435 \u043b\u0438\u043c\u0438\u0442\u044b",
      updatedAt: qwenData && qwenData.updatedAt,
      note: null,
      actionButton: qwenButton,
    }),
  );
  syncHeight();
}

async function fetchJsonFallback(name: string) {
  try {
    const response = await fetch(`${name}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`${name} ${response.status}`);
    return await response.json();
  } catch (error) {
    return { ok: false, groups: [], error: String(error instanceof Error ? error.message : error) };
  }
}

async function serviceJson(method: "GET" | "POST", path: string) {
  const res = await host.serviceRequest({ method, path });
  const text = typeof (res as any)?.body === "string" ? (res as any).body : "";
  const status = Number((res as any)?.status ?? 0);
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {}
  }
  if (status < 200 || status >= 300) {
    throw new Error(parsed?.error || `service ${status || "error"}`);
  }
  return parsed;
}

async function load() {
  try {
    const status = await serviceJson("GET", "/status");
    antigravityData = status?.antigravity ?? (await fetchJsonFallback("usage.json"));
    claudeData = status?.claude ?? { ok: false, groups: [], error: "\u041d\u0435\u0442 \u043a\u0435\u0448\u0430 Claude" };
    codexData = status?.codex ?? null;
    exitIpData = status?.exitIp ?? null;
    try {
      zaiData = await serviceJson("GET", "/zai");
    } catch (error) {
      zaiData = { ok: false, error: String(error instanceof Error ? error.message : error), buckets: [] };
    }
    try {
      qwenData = await serviceJson("GET", "/qwen");
    } catch (error) {
      qwenData = { ok: false, error: String(error instanceof Error ? error.message : error), buckets: [] };
    }
  } catch (error) {
    // Fallback: Antigravity still renders from local panel/usage.json even if
    // the extension service is not yet approved or running.
    antigravityData = await fetchJsonFallback("usage.json");
    if (!claudeData) {
      claudeData = {
        ok: false,
        groups: [],
        error: `\u0421\u0435\u0440\u0432\u0438\u0441 \u043d\u0435\u0434\u043e\u0441\u0442\u0443\u043f\u0435\u043d (${error instanceof Error ? error.message : error})`,
      };
    }
  }
  renderAll();
}

function noteFromSource(source: string, ok: boolean, error: string): { text: string; tone: Tone } {
  if (source === "live") return { text: "\u041e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u043e", tone: "" };
  if (source === "cooldown") return { text: "\u0421\u043d\u0430\u043f\u0448\u043e\u0442 \u0441\u0432\u0435\u0436\u0438\u0439, \u0437\u0430\u043f\u0440\u043e\u0441 \u043f\u0440\u043e\u043f\u0443\u0449\u0435\u043d", tone: "warning" };
  if (source === "busy") return { text: "\u041e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u0435 \u0443\u0436\u0435 \u0438\u0434\u0451\u0442, \u043f\u043e\u043a\u0430\u0437\u0430\u043d \u0442\u0435\u043a\u0443\u0449\u0438\u0439 \u0441\u043d\u0430\u043f\u0448\u043e\u0442", tone: "warning" };
  if (source === "cache") return { text: "\u041f\u043e\u043a\u0430\u0437\u0430\u043d \u043a\u0435\u0448", tone: "" };
  if (source === "retry-later") {
    return {
      text: "\u041f\u0440\u043e\u0448\u043b\u0430\u044f \u043f\u043e\u043f\u044b\u0442\u043a\u0430 \u043d\u0435 \u0443\u0434\u0430\u043b\u0430\u0441\u044c, \u043f\u0430\u0443\u0437\u0430; \u043a\u044d\u0448 \u0441\u043e\u0445\u0440\u0430\u043d\u0451\u043d",
      tone: "warning",
    };
  }
  if (source === "auth-expired") {
    return {
      text: "\u0422\u043e\u043a\u0435\u043d \u0438\u0441\u0442\u0451\u043a: \u043a\u044d\u0448 \u043d\u0435 \u0442\u0440\u043e\u043d\u0443\u0442, \u043e\u0431\u043d\u043e\u0432\u0438\u0442\u0441\u044f \u043f\u0440\u0438 \u0441\u043b\u0435\u0434\u0443\u044e\u0449\u0435\u043c \u0432\u0445\u043e\u0434\u0435 \u0432 \u0430\u043a\u043a\u0430\u0443\u043d\u0442",
      tone: "warning",
    };
  }
  return { text: `\u041e\u0448\u0438\u0431\u043a\u0430 \u043e\u0431\u043d\u043e\u0432\u043b\u0435\u043d\u0438\u044f: ${error || source || "unknown"}`, tone: "error" };
}

async function refreshAntigravity() {
  if (antigravityBusy) return;
  antigravityBusy = true;
  antigravityNote = { text: "\u0417\u0430\u043f\u0440\u0430\u0448\u0438\u0432\u0430\u044e Antigravity...", tone: "", until: Date.now() + NOTE_TTL_MS };
  renderAll();
  try {
    const res = await serviceJson("POST", "/antigravity/refresh");
    if (res?.antigravity) antigravityData = res.antigravity;
    const note = noteFromSource(String(res?.source || "error"), !!res?.ok, String(res?.error || ""));
    antigravityNote = { ...note, until: Date.now() + NOTE_TTL_MS };
  } catch (error) {
    antigravityNote = {
      text: `\u041e\u0448\u0438\u0431\u043a\u0430: ${error instanceof Error ? error.message : error}`,
      tone: "error",
      until: Date.now() + NOTE_TTL_MS,
    };
  } finally {
    antigravityBusy = false;
    renderAll();
  }
}

function qwenSummary(data: any) {
  if (!data || !data.ok) return "";
  const primary = primaryOfQwen(data);
  if (primary) return labelFor(primary.bucket);
  if (data.quotaState === "exhausted") {
    const reset = data.quotaResetAt ? formatDateTime(Number(data.quotaResetAt)) : "";
    return reset ? `\u043a\u0432\u043e\u0442\u0430 \u0438\u0441\u0447\u0435\u0440\u043f\u0430\u043d\u0430 \u00b7 \u0441\u0431\u0440\u043e\u0441 ${reset}` : "\u043a\u0432\u043e\u0442\u0430 \u0438\u0441\u0447\u0435\u0440\u043f\u0430\u043d\u0430";
  }
  return data.stale ? "\u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0438\u0439 \u0441\u043d\u0438\u043c\u043e\u043a" : "";
}

async function refreshCodex() {
  if (codexBusy) return;
  codexBusy = true;
  codexNote = { text: "\u0427\u0438\u0442\u0430\u044e \u043b\u0438\u043c\u0438\u0442\u044b ChatGPT...", tone: "", until: Date.now() + NOTE_TTL_MS };
  renderAll();
  try {
    const res = await serviceJson("POST", "/codex/refresh");
    if (res?.codex) codexData = res.codex;
    const note = noteFromSource(String(res?.source || "error"), !!res?.ok, String(res?.error || ""));
    codexNote = { ...note, until: Date.now() + NOTE_TTL_MS };
  } catch (error) {
    codexNote = {
      text: `\u041e\u0448\u0438\u0431\u043a\u0430: ${error instanceof Error ? error.message : error}`,
      tone: "error",
      until: Date.now() + NOTE_TTL_MS,
    };
  } finally {
    codexBusy = false;
    renderAll();
  }
}

async function refreshQwen() {
  if (qwenBusy) return;
  qwenBusy = true;
  renderAll();
  try {
    const res = await serviceJson("POST", "/qwen/check");
    if (res) qwenData = res;
  } catch (error) {
    qwenData = {
      ok: false,
      error: `\u041e\u0448\u0438\u0431\u043a\u0430 \u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0438: ${error instanceof Error ? error.message : error}`,
      buckets: [],
    };
  } finally {
    qwenBusy = false;
    renderAll();
  }
}

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
  syncHeight();
});

void load();
setInterval(() => {
  if (!antigravityBusy) void load();
}, 60000);
