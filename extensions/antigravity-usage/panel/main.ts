import { connectHost } from "@openchamber/sdk";
import { applyHostReady } from "@openchamber/sdk/ui";

const host = connectHost();
const root = document.querySelector("#root");

let timer = null;
let busy = false;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)),
  ]);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatReset(ts) {
  if (!ts) return "no reset time";
  const seconds = Math.max(0, Math.round((ts - Date.now()) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `resets in ${days}d ${hours}h`;
  if (hours > 0) return `resets in ${hours}h ${minutes}m`;
  return `resets in ${minutes}m`;
}

function bar(percent) {
  const track = el("div", "bar-track");
  const fill = el("div", "bar-fill");
  fill.style.width = `${Math.max(0, Math.min(100, percent ?? 0))}%`;
  if ((percent ?? 0) >= 85) fill.dataset.tone = "warning";
  if ((percent ?? 0) >= 95) fill.dataset.tone = "error";
  track.appendChild(fill);
  return track;
}

function primaryOf(buckets) {
  const weekly = buckets.find((bucket) => bucket.id === "claude-weekly" || bucket.id === "gemini-weekly");
  const fiveHour = buckets.find((bucket) => bucket.id === "claude-5h" || bucket.id === "gemini-5h");
  const candidates = [weekly, fiveHour].filter((bucket) => bucket && Number.isFinite(bucket.remainingPercent));
  if (candidates.length === 0) return null;
  return candidates.reduce((best, bucket) => (bucket.remainingPercent < best.remainingPercent ? bucket : best));
}

function badgeOf(claude, antigravity) {
  const claudeBuckets = (claude.groups || [])
    .flatMap((group) => group.buckets || [])
    .filter((bucket) => bucket.id === "claude-weekly" || bucket.id === "claude-5h");
  const geminiBuckets = (antigravity.groups || [])
    .flatMap((group) => group.buckets || [])
    .filter((bucket) => bucket.id === "gemini-weekly" || bucket.id === "gemini-5h");
  const values = [primaryOf(claudeBuckets), primaryOf(geminiBuckets)]
    .filter(Boolean)
    .map((bucket) => bucket.remainingPercent)
    .filter((value) => Number.isFinite(value));
  return values.length > 0 ? Math.round(Math.min(...values)) : null;
}

function render(data) {
  root.replaceChildren();
  const header = el("div", "header");
  header.append(
    el("div", "eyebrow", "ANTIGRAVITY"),
    el("h2", "", data.planLabel || "Antigravity usage"),
  );
  if (data.updatedAt) {
    header.append(el("div", "muted small", `updated ${new Date(data.updatedAt).toLocaleTimeString()}`));
  }
  root.append(header);

  if (!data.ok) {
    const error = el("div", "error", data.error || "Failed to load usage data");
    root.append(error);
    return;
  }

  if (!Array.isArray(data.groups) || data.groups.length === 0) {
    root.append(el("div", "muted", "No quota groups returned."));
    return;
  }

  for (const group of data.groups) {
    const section = el("section", "group");
    section.append(el("h3", "", group.name));
    if (group.description) {
      section.append(el("div", "muted small", group.description));
    }
    for (const bucket of group.buckets) {
      const row = el("div", "bucket");
      const top = el("div", "bucket-top");
      const left = el("div", "bucket-name", bucket.name);
      const right = el("div", "bucket-value");
      const remaining = bucket.remainingPercent;
      right.textContent = remaining === null ? "n/a" : `${Math.round(remaining)}% left`;
      if (remaining !== null && remaining <= 15) right.dataset.tone = "warning";
      if (remaining !== null && remaining <= 5) right.dataset.tone = "error";
      top.append(left, right);
      row.append(top, bar(bucket.usedPercent), el("div", "muted small", formatReset(bucket.resetAt)));
      section.append(row);
    }
    root.append(section);
  }
}

async function load() {
  if (busy) return;
  busy = true;
  const button = document.querySelector("#refresh");
  if (button) button.disabled = true;
  const current = root.querySelector(".loading");
  if (!current) root.prepend(el("div", "loading muted small", "Loading usage…"));
  try {
    const [antigravityResponse, claudeResponse] = await Promise.all([
      withTimeout(fetch(`usage.json?t=${Date.now()}`, { cache: "no-store" }), 10000, "Antigravity usage"),
      withTimeout(fetch(`claude-usage.json?t=${Date.now()}`, { cache: "no-store" }), 10000, "Claude usage"),
    ]);
    if (!antigravityResponse.ok || !claudeResponse.ok) throw new Error("usage file unavailable");
    const antigravity = await antigravityResponse.json();
    const claude = await claudeResponse.json();
    host.setBadge(badgeOf(claude, antigravity)).catch(() => {});
    const groups = [...(claude.groups || []), ...(antigravity.groups || [])];
    render({
      ok: true,
      planLabel: "AI usage",
      updatedAt: Math.max(antigravity.updatedAt || 0, claude.updatedAt || 0),
      groups,
    });
  } catch (error) {
    render({ ok: false, error: String(error instanceof Error ? error.message : error) });
  } finally {
    busy = false;
    if (button) button.disabled = false;
  }
}

const refresh = el("button", "refresh", "Refresh");
refresh.id = "refresh";
refresh.addEventListener("click", () => load());
root.before(refresh);

host.onReady((ctx) => {
  applyHostReady(ctx, document.documentElement);
});
load();
timer = setInterval(load, 60000);
window.addEventListener("beforeunload", () => clearInterval(timer));
