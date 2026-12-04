// Antigravity + cached Claude quota -> OpenChamber status section service.
// Reads cached JSON files on GET; Claude limits come only from the passive
// capture in claude-ssh.sh, so no request carries the OAuth token.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
if (!port || !serviceToken) {
  console.error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  process.exit(1);
}

const HOME = os.homedir();
const USAGE_JSON = process.env.ANTIGRAVITY_USAGE_OUT || path.resolve(import.meta.dirname, "../panel/usage.json");
const CLAUDE_JSON = path.join(HOME, ".cache/cloud-usage/claude.json");
const EXIT_IP_JSON = path.join(HOME, ".local/state/exit-ip/last.json");
const CODEX_JSON = path.join(HOME, ".cache/cloud-usage/codex.json");
const CLOUD_USAGE_BIN = path.join(HOME, ".local/bin/cloud-usage");
const QUOTA_PATH = "/quota";
const PANEL_PATH = "/usage";
const STATUS_PATH = "/status";
const CLAUDE_REFRESH_PATH = "/claude/refresh";
const ANTIGRAVITY_REFRESH_PATH = "/antigravity/refresh";
const CODEX_REFRESH_PATH = "/codex/refresh";
const ZAI_PATH = "/zai";
const QWEN_PATH = "/qwen";
const QWEN_CHECK_PATH = "/qwen/check";
const QWEN_STATE = path.join(HOME, ".local/state/qwen-usage/last.json");
const ZAI_QUOTA_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const OPENCODE_DB = path.join(HOME, ".local/share/opencode/opencode.db");
const ERROR_MAX = 2000;
const ZAI_TTL_MS = 60_000;

let antigravityInFlight = null;
let codexInFlight = null;

function readFileJson(filePath, missingMessage) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!data || !Array.isArray(data.groups)) throw new Error("no groups");
    return data;
  } catch (error) {
    if (error && error.code === "ENOENT" && missingMessage) {
      return { ok: false, groups: [], error: missingMessage };
    }
    return {
      ok: false,
      groups: [],
      error: `${path.basename(filePath)}: ${error instanceof Error ? error.message : error}`.slice(0, ERROR_MAX),
    };
  }
}

function readExitIp() {
  try {
    const data = JSON.parse(fs.readFileSync(EXIT_IP_JSON, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function readStatus() {
  return {
    ok: true,
    antigravity: readFileJson(USAGE_JSON, "Нет кеша Antigravity"),
    claude: readFileJson(CLAUDE_JSON, "Нет кеша Claude"),
    codex: readFileJson(CODEX_JSON, "Нет кеша ChatGPT"),
    exitIp: readExitIp(),
  };
}

// --- Z.ai Coding Plan quota -------------------------------------------------
// The key lives in OpenCode's own credential store, so nothing is duplicated
// into this extension. Both Z.ai keys of the same account share one quota.
let zaiCache = { at: 0, data: null };

function zaiKeyFromOpenCode() {
  try {
    const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT value FROM credential WHERE integration_id = 'zai-coding-plan' AND active = 1 LIMIT 1",
        )
        .all();
      if (!rows.length) return null;
      const parsed = JSON.parse(rows[0].value);
      return typeof parsed?.key === "string" ? parsed.key : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function zaiWindowLabel(limit) {
  // unit 3 = five-hour window, unit 6 = weekly window (as returned by Z.ai)
  if (limit.unit === 3 || limit.number === 5) return { id: "zai-5h", label: "5 ч", window: "5h", seconds: 5 * 3600 };
  if (limit.unit === 6 || limit.number === 1) return { id: "zai-weekly", label: "Неделя", window: "weekly", seconds: 7 * 24 * 3600 };
  return { id: `zai-${limit.unit}-${limit.number}`, label: `${limit.number}`, window: "custom", seconds: 0 };
}

// --- Qwen subscription: no quota endpoint exists ---------------------------
// The qwen-opencode-auth plugin exposes no usage API. What DOES exist: a 402
// answer to any chat request carries {"quota":{"member_type":...,"reset_at":...}},
// so an explicit "check" call can report exhausted/active and the reset time.
const QWEN_TOKEN_URL = "https://auth.qwen.ai/api/oauth/token";
const QWEN_CLIENT_ID = "qwen-code-cli";

function readQwenCredential() {
  try {
    const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT id, value FROM credential WHERE integration_id = 'qwen-subscription' AND active = 1 ORDER BY time_updated DESC LIMIT 1",
        )
        .all();
      if (!rows.length) return null;
      const parsed = JSON.parse(rows[0].value);
      if (!parsed || typeof parsed !== "object") return null;
      return { id: rows[0].id, parsed };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function saveQwenCredential(id, parsed) {
  const db = new DatabaseSync(OPENCODE_DB);
  try {
    db.prepare("UPDATE credential SET value = ?, time_updated = ? WHERE id = ?").run(
      JSON.stringify(parsed),
      Date.now(),
      id,
    );
  } finally {
    db.close();
  }
}

async function refreshQwenAccessToken(cred) {
  const refresh = typeof cred?.parsed?.refresh === "string" ? cred.parsed.refresh : "";
  if (!refresh) return null;
  const res = await fetch(QWEN_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: QWEN_CLIENT_ID,
      refresh_token: refresh,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (
    !res.ok ||
    !data ||
    typeof data.access_token !== "string" ||
    !data.access_token ||
    typeof data.refresh_token !== "string" ||
    !data.refresh_token ||
    typeof data.expires_in !== "number" ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  ) {
    const detail = data?.error_description || data?.error || `HTTP ${res.status}`;
    throw new Error(`refresh failed: ${detail}`);
  }
  const updated = {
    ...cred.parsed,
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Math.floor(Date.now() + data.expires_in * 1000),
  };
  saveQwenCredential(cred.id, updated);
  return updated.access;
}

function readQwenState() {
  try {
    return JSON.parse(fs.readFileSync(QWEN_STATE, "utf8"));
  } catch {
    return null;
  }
}

function writeQwenState(state) {
  try {
    fs.mkdirSync(path.dirname(QWEN_STATE), { recursive: true });
    fs.writeFileSync(QWEN_STATE, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  } catch {}
}

// --- Qwen web quota ---------------------------------------------------------
// The inference OAuth token is not accepted by the cabinet API. The qwen.ai
// web app has its own access token in the browser profile, and a refresh_token
// cookie can mint a new one. The status section therefore reads real
// percentages from the same endpoints as the "Usage & Billing" page.
//
// The refresh token rotates on every use: the server revokes the presented one
// and issues a replacement. The browser cannot be relied on to save ours, so
// the service keeps its own session (mode 600) from the first successful
// refresh and rotates that copy from then on. A still-valid access token from
// the browser is used as-is, without touching the refresh token.
// Tokens are only sent to qwen.ai and never logged.
const QWEN_WEB_ORIGIN = "https://chat.qwen.ai";
const QWEN_WEB_REFRESH_URL = "https://auth.qwen.ai/api/v2/auths/refresh";
const QWEN_ENTITLEMENT_BASE = "https://sg-entitlement.qwen.com";
const QWEN_MEMBER_BASE = "https://sg-member.qwen.com";
const QWEN_WEB_VERSION = "0.3.56";
const QWEN_SESSION = path.join(HOME, ".local/state/qwen-usage/session.json");
const QWEN_WEB_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";
const QWEN_WEB_ORIGINS = ["https+++chat.qwen.ai", "https+++chat.qwenlm.ai"];
const QWEN_USAGE_TTL_MS = 60_000;

const QWEN_ENTITLEMENT_NAMES = {
  model_shared_usage: "Модели (день)",
  daily_credits: "Кредиты (день)",
  image_generation: "Картинки (день)",
  video_generation: "Видео (месяц)",
};
const QWEN_ENTITLEMENT_WINDOWS = {
  model_shared_usage: 24 * 3600,
  daily_credits: 24 * 3600,
  image_generation: 24 * 3600,
  video_generation: 30 * 24 * 3600,
};
// Internal task counter (600k allowance, never meaningful as a percentage).
const QWEN_ENTITLEMENT_SKIP = new Set(["task_assistant"]);

let qwenWebTokenCache = { token: "", expiresAt: 0 };
let qwenUsageCache = { at: 0, data: null };
let qwenVersionCache = { value: "", at: 0 };
let qwenTokenInFlight = null;
let qwenFetchInFlight = null;
const QWEN_LOG = path.join(HOME, ".local/state/qwen-usage/service.log");

// One line per cabinet attempt, no tokens: enough to explain a flapping panel.
function qwenLog(event) {
  try {
    fs.mkdirSync(path.dirname(QWEN_LOG), { recursive: true });
    try {
      if (fs.statSync(QWEN_LOG).size > 1_048_576) fs.renameSync(QWEN_LOG, `${QWEN_LOG}.1`);
    } catch {}
    fs.appendFileSync(QWEN_LOG, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
  } catch {}
}

function qwenBrowserProfiles() {
  const roots = [".zen", ".mozilla/firefox", ".librewolf", ".waterfox"]
    .map((name) => path.join(HOME, name));
  const found = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const profile = path.join(root, entry.name);
      for (const origin of QWEN_WEB_ORIGINS) {
        const file = path.join(profile, "storage/default", origin, "ls/data.sqlite");
        if (!fs.existsSync(file)) continue;
        let mtime = 0;
        try {
          mtime = fs.statSync(file).mtimeMs;
        } catch {}
        found.push({ profile, file, mtime });
      }
    }
  }
  // Newest profile first: the freshest login is the one whose token and
  // refresh cookie belong together.
  return found.sort((a, b) => b.mtime - a.mtime);
}

function readSqliteSnapshot(file, sql, params = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-web-"));
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      const source = file + suffix;
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, "db.sqlite" + suffix));
    }
    const db = new DatabaseSync(path.join(dir, "db.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function sqliteText(raw) {
  // The web app stores the state as a Uint8Array now, not as a string.
  if (raw instanceof Uint8Array) return Buffer.from(raw).toString("utf8");
  return String(raw);
}

function qwenWebTokenFromBrowser() {
  for (const { profile, file } of qwenBrowserProfiles()) {
    try {
      const rows = readSqliteSnapshot(file, "SELECT value FROM data WHERE key = 'qwen_access_token_state' LIMIT 1");
      if (!rows.length) continue;
      const parsed = JSON.parse(sqliteText(rows[0].value));
      if (parsed && typeof parsed.token === "string" && parsed.token) {
        return { token: parsed.token, expiresAt: Number(parsed.expiresAt) || 0, profile };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function qwenRefreshCookie() {
  for (const { profile } of qwenBrowserProfiles()) {
    try {
      const rows = readSqliteSnapshot(
        path.join(profile, "cookies.sqlite"),
        "SELECT value FROM moz_cookies WHERE host = '.qwen.ai' AND name = 'refresh_token' LIMIT 1",
      );
      if (rows.length && typeof rows[0].value === "string" && rows[0].value) return rows[0].value;
    } catch {
      continue;
    }
  }
  return null;
}

function jwtExpiresAt(token) {
  try {
    const payload = token.split(".")[1];
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof data.exp === "number" ? data.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function readQwenSession() {
  try {
    const data = JSON.parse(fs.readFileSync(QWEN_SESSION, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

function writeQwenSession(session) {
  try {
    fs.mkdirSync(path.dirname(QWEN_SESSION), { recursive: true });
    const tmp = `${QWEN_SESSION}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, QWEN_SESSION);
  } catch {}
}

async function qwenWebVersion() {
  const now = Date.now();
  if (qwenVersionCache.value && now - qwenVersionCache.at < 6 * 3600_000) return qwenVersionCache.value;
  try {
    const res = await fetch(`${QWEN_WEB_ORIGIN}/`, {
      headers: { "User-Agent": QWEN_WEB_UA },
      signal: AbortSignal.timeout(8_000),
    });
    const html = await res.text();
    const found = html.match(/qwen-chat-fe\/([0-9]+\.[0-9]+\.[0-9]+)\//);
    if (found) {
      qwenVersionCache = { value: found[1], at: now };
      return found[1];
    }
  } catch {}
  return QWEN_WEB_VERSION;
}

async function refreshQwenWebToken(refresh) {
  const res = await fetch(QWEN_WEB_REFRESH_URL, {
    // The web app uses GET here; POST is answered with "Invalid request header".
    method: "GET",
    headers: {
      Cookie: `refresh_token=${refresh}`,
      Accept: "application/json",
      Version: await qwenWebVersion(),
      source: "web",
      "X-Request-Id": crypto.randomUUID(),
      Timezone: new Date().toString().replace(/\s*\(.+$/, ""),
      "x-request-origin": QWEN_WEB_ORIGIN,
      "User-Agent": QWEN_WEB_UA,
    },
    signal: AbortSignal.timeout(15_000),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {}
  const token = body?.data?.access_token;
  if (!res.ok || body?.success !== true || typeof token !== "string" || !token) {
    const code = String(body?.data?.code || `HTTP ${res.status}`);
    const details = body?.data?.details ? `: ${body.data.details}` : "";
    const error = new Error(`refresh Qwen: ${code}${details}`);
    // 401/revoked means the stored session is dead and only a new browser
    // login can replace it; the caller reports that instead of "active".
    error.qwenAuth = /unauthor|revok|login|token/i.test(`${code}${details}`);
    throw error;
  }
  let nextRefresh = refresh;
  for (const cookie of res.headers.getSetCookie?.() || []) {
    const match = /^refresh_token=([^;]+)/.exec(cookie);
    if (match) nextRefresh = decodeURIComponent(match[1]);
  }
  if (typeof body?.data?.refresh_token === "string" && body.data.refresh_token) {
    nextRefresh = body.data.refresh_token;
  }
  return { token, refresh: nextRefresh, expiresAt: jwtExpiresAt(token) || Date.now() + 15 * 60_000 };
}

async function qwenWebToken(force = false) {
  const fresh = qwenWebTokenCache;
  if (!force && fresh.token && fresh.expiresAt - Date.now() > 120_000) return fresh.token;
  // One refresh at a time: two callers rotating the same refresh token race,
  // and the loser is answered with "Token is revoked" (that was the flapping).
  if (qwenTokenInFlight) return qwenTokenInFlight;
  qwenTokenInFlight = qwenWebTokenOnce(force).finally(() => {
    qwenTokenInFlight = null;
  });
  return qwenTokenInFlight;
}

function qwenTokenHash(value) {
  return value ? createHash("sha256").update(value).digest("hex").slice(0, 16) : "";
}

async function qwenWebTokenOnce(force) {
  const now = Date.now();
  if (!force && qwenWebTokenCache.token && qwenWebTokenCache.expiresAt - now > 120_000) {
    return qwenWebTokenCache.token;
  }
  const session = readQwenSession();
  // Reuse our saved access token across service restarts before rotating.
  if (!force && typeof session?.access === "string" && session.access && Number(session.expiresAt) - now > 120_000) {
    qwenWebTokenCache = { token: session.access, expiresAt: Number(session.expiresAt) };
    return session.access;
  }
  // A fresh access token minted by the browser costs nothing and rotates
  // nothing: prefer it while it is still valid.
  if (!force) {
    const stored = qwenWebTokenFromBrowser();
    if (stored && stored.token) {
      const expiresAt = stored.expiresAt || jwtExpiresAt(stored.token);
      if (!expiresAt || expiresAt - now > 120_000) {
        qwenWebTokenCache = { token: stored.token, expiresAt: expiresAt || now + 15 * 60_000 };
        return stored.token;
      }
    }
  }
  // Qwen rotates refresh_token on every refresh and revokes the entire token
  // family if an already-rotated browser cookie is re-sent. Track the hash of
  // the browser cookie we forked from: while it is unchanged, keep rotating
  // `own` from session.json and never re-send the consumed browser cookie.
  // If the browser cookie changes (fresh sign-in or browser rotation), adopt it.
  const cookie = qwenRefreshCookie() || "";
  const cookieHash = qwenTokenHash(cookie);
  const own = typeof session?.refresh === "string" && session.refresh ? session.refresh : "";
  const originHash = typeof session?.originCookie === "string" ? session.originCookie : "";
  const revokedHash = typeof session?.revokedCookie === "string" ? session.revokedCookie : "";

  if (!own && cookieHash && cookieHash === revokedHash) {
    const error = new Error("refresh Qwen: Unauthorized: Token is revoked, please login again.");
    error.qwenAuth = true;
    throw error;
  }

  const browserChanged = Boolean(cookie && cookieHash !== originHash && cookieHash !== revokedHash);
  let refresh = "";
  let source = "";
  if (browserChanged) {
    refresh = cookie;
    source = "browser-cookie";
  } else if (own) {
    refresh = own;
    source = "own-session";
  } else if (cookie) {
    refresh = cookie;
    source = "browser-cookie";
  }
  if (!refresh) {
    const error = new Error("нет сессии Qwen — войдите в chat.qwen.ai в браузере");
    error.qwenAuth = true;
    throw error;
  }
  let result;
  try {
    result = await refreshQwenWebToken(refresh);
  } catch (error) {
    // Only fall back to the other token if we haven't already consumed it.
    const canTryCookie = source === "own-session" && cookie && cookie !== refresh && cookieHash !== originHash && cookieHash !== revokedHash;
    const canTryOwn = source === "browser-cookie" && own && own !== refresh;
    const alternate = canTryCookie ? cookie : canTryOwn ? own : "";
    if (alternate && error?.qwenAuth) {
      result = await refreshQwenWebToken(alternate);
      source = canTryCookie ? "browser-cookie" : "own-session";
    } else {
      if (error?.qwenAuth) {
        writeQwenSession({
          refresh: "",
          access: "",
          expiresAt: 0,
          originCookie: originHash,
          revokedCookie: cookieHash || revokedHash,
          updatedAt: now,
        });
      }
      qwenLog({ event: "token-refresh-failed", source, message: String(error?.message || error).slice(0, 200) });
      throw error;
    }
  }
  qwenLog({
    event: "token-refreshed",
    source,
    rotated: result.refresh !== refresh,
    expiresIn: Math.round((result.expiresAt - Date.now()) / 1000),
  });
  writeQwenSession({
    refresh: result.refresh,
    access: result.token,
    expiresAt: result.expiresAt,
    originCookie: source === "browser-cookie" ? cookieHash : originHash || cookieHash,
    revokedCookie: "",
    updatedAt: now,
  });
  qwenWebTokenCache = { token: result.token, expiresAt: result.expiresAt };
  return result.token;
}

function qwenWebHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    Version: qwenVersionCache.value || QWEN_WEB_VERSION,
    source: "web",
    "X-Request-Id": crypto.randomUUID(),
    Timezone: new Date().toString().replace(/\s*\(.+$/, ""),
    "User-Agent": QWEN_WEB_UA,
  };
}

async function qwenWebRequest(token, url, method = "GET") {
  const headers = qwenWebHeaders(token);
  const payload = method === "POST" ? "{}" : undefined;
  if (payload) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(15_000),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok || !body || body.success === false) {
    const code = body?.errorCode || body?.data?.code || `HTTP ${res.status}`;
    const error = new Error(String(code).slice(0, 80));
    error.qwenAuth = /NOT_LOGIN|unauthor|token/i.test(String(code));
    throw error;
  }
  return body.data || {};
}

function qwenPercentBucket(id, name, usedPercent, resetAt, windowSeconds) {
  const used = Math.min(100, Math.max(0, Number(usedPercent) || 0));
  return {
    id,
    name,
    window: "custom",
    windowSeconds: windowSeconds || null,
    usedPercent: used,
    remainingPercent: 100 - used,
    resetAt: Number(resetAt) || null,
    kind: "percent",
  };
}

function qwenEntitlementBuckets(credits) {
  const buckets = [];
  for (const entry of Array.isArray(credits?.entitlements) ? credits.entitlements : []) {
    const code = String(entry?.entitlementCode || "");
    const total = Number(entry?.total);
    const balance = Number(entry?.balance);
    if (!code || QWEN_ENTITLEMENT_SKIP.has(code)) continue;
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(balance)) continue;
    const usedPercent = ((total - balance) / total) * 100;
    // An untouched allowance is noise: the row appears only once it is spent.
    if (usedPercent <= 0) continue;
    buckets.push(
      qwenPercentBucket(
        `qwen-${code}`,
        QWEN_ENTITLEMENT_NAMES[code] || code,
        usedPercent,
        entry?.expireAt,
        QWEN_ENTITLEMENT_WINDOWS[code],
      ),
    );
    // Per-model daily shares add noise while they are untouched; a row appears
    // only once the account actually consumes that model's allowance.
    for (const share of Array.isArray(entry?.frequency) ? entry.frequency : []) {
      const shareUsed = Number(share?.usedPercent);
      if (!Number.isFinite(shareUsed) || shareUsed <= 0) continue;
      const shareCode = String(share?.frequencyEntitlementCode || "");
      if (!shareCode) continue;
      buckets.push(
        qwenPercentBucket(
          `qwen-model-${shareCode}`,
          `Модель ${shareCode}`,
          shareUsed,
          entry?.expireAt,
          24 * 3600,
        ),
      );
    }
  }
  return buckets;
}

async function readQwenWebUsage() {
  let token = await qwenWebToken();
  let credits;
  try {
    credits = await qwenWebRequest(token, `${QWEN_ENTITLEMENT_BASE}/api/entitlement/credits/query`);
  } catch {
    token = await qwenWebToken(true);
    credits = await qwenWebRequest(token, `${QWEN_ENTITLEMENT_BASE}/api/entitlement/credits/query`);
  }
  const [agent, level] = await Promise.all([
    qwenWebRequest(token, `${QWEN_ENTITLEMENT_BASE}/api/entitlement/agent/usage`).catch(() => null),
    qwenWebRequest(token, `${QWEN_MEMBER_BASE}/api/member/level/query`, "POST").catch(() => null),
  ]);
  const buckets = [];
  if (agent && Number.isFinite(Number(agent.remainingPercent))) {
    const remaining = Math.min(100, Math.max(0, Number(agent.remainingPercent)));
    buckets.push({
      id: "qwen-agent-weekly",
      name: "Недельный лимит",
      window: "weekly",
      windowSeconds: 7 * 24 * 3600,
      usedPercent: 100 - remaining,
      remainingPercent: remaining,
      resetAt: Number(agent.resetAt) || null,
      kind: "percent",
    });
  }
  buckets.push(...qwenEntitlementBuckets(credits));
  if (!buckets.length) throw new Error("кабинет Qwen не вернул лимиты");
  const memberType = String(level?.memberType || agent?.memberType || "").toLowerCase();
  const planLabel = level?.memberName ? `Qwen ${level.memberName}` : memberType ? `Qwen ${memberType}` : "Qwen";
  const exhausted =
    credits?.creditsRemain === false || (agent && Number(agent.remainingPercent) <= 0);
  const state = {
    state: exhausted ? "exhausted" : "active",
    source: "web",
    memberType: memberType || null,
    resetAt: Number(agent?.resetAt) || null,
    checkedAt: Date.now(),
    buckets,
  };
  writeQwenState(state);
  return {
    ok: true,
    source: "web",
    planLabel,
    quotaState: state.state,
    quotaResetAt: state.resetAt,
    updatedAt: state.checkedAt,
    note: "Квота из кабинета Qwen: недельные кредиты и дневные лимиты",
    buckets,
  };
}

async function qwenWebUsageCached(force = false) {
  if (!force && qwenUsageCache.data && Date.now() - qwenUsageCache.at < QWEN_USAGE_TTL_MS) {
    return qwenUsageCache.data;
  }
  // Several sources ask at once (the panel tick, its refresh button, the quota
  // provider); let them share one cabinet read.
  if (qwenFetchInFlight) return qwenFetchInFlight;
  qwenFetchInFlight = (async () => {
    const data = await readQwenWebUsage();
    qwenUsageCache = { at: Date.now(), data };
    return data;
  })().finally(() => {
    qwenFetchInFlight = null;
  });
  return qwenFetchInFlight;
}

let qwenCheckInFlight = null;

function callQwenProbe(key) {
  return fetch("https://api.qwen.ai/compatible-mode/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "User-Agent": "node",
    },
    body: JSON.stringify({
      model: "qwen4-max",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    }),
    signal: AbortSignal.timeout(20_000),
  });
}

function checkQwenQuota() {
  if (qwenCheckInFlight) return qwenCheckInFlight;
  qwenCheckInFlight = (async () => {
    try {
      return await qwenWebUsageCached(true);
    } catch (error) {
      if (error && error.qwenAuth) {
        const state = {
          state: "unknown",
          error: "Сессия Qwen отозвана — войдите в chat.qwen.ai",
          checkedAt: Date.now(),
        };
        writeQwenState(state);
        return state;
      }
      // The cabinet may be unreachable; fall back to the one-token probe,
      // which still learns exhausted/active + reset.
      return await checkQwenProbe();
    }
  })().finally(() => {
    qwenCheckInFlight = null;
  });
  return qwenCheckInFlight;
}

function checkQwenProbe() {
  return (async () => {
    const cred = readQwenCredential();
    if (!cred) {
      const state = { state: "unknown", error: "Нет активного ключа Qwen в OpenCode", checkedAt: Date.now() };
      writeQwenState(state);
      return state;
    }
    try {
      let key = typeof cred.parsed.access === "string" ? cred.parsed.access : "";
      const expires = typeof cred.parsed.expires === "number" ? cred.parsed.expires : 0;
      let refreshed = false;
      if (!key || (expires > 0 && Date.now() >= expires - 60_000)) {
        const nextKey = await refreshQwenAccessToken(cred);
        if (nextKey) {
          key = nextKey;
          refreshed = true;
        }
      }
      if (!key) {
        const state = { state: "unknown", error: "Нет активного ключа Qwen в OpenCode", checkedAt: Date.now() };
        writeQwenState(state);
        return state;
      }
      let res = await callQwenProbe(key);
      let body = null;
      try {
        body = await res.json();
      } catch {}
      if (res.status === 401 && !refreshed && typeof cred.parsed.refresh === "string" && cred.parsed.refresh) {
        const nextKey = await refreshQwenAccessToken(cred);
        if (nextKey) {
          res = await callQwenProbe(nextKey);
          body = null;
          try {
            body = await res.json();
          } catch {}
        }
      }
      if (res.status === 402) {
        const quota = body?.error?.quota || {};
        const state = {
          state: "exhausted",
          memberType: quota.member_type || null,
          resetAt: typeof quota.reset_at === "number" ? quota.reset_at * 1000 : null,
          message: body?.error?.message || "квота исчерпана",
          checkedAt: Date.now(),
        };
        writeQwenState(state);
        return state;
      }
      if (res.ok) {
        const state = { state: "active", memberType: null, resetAt: null, checkedAt: Date.now() };
        writeQwenState(state);
        return state;
      }
      const state = {
        state: "error",
        message: body?.error?.message || `HTTP ${res.status}`,
        checkedAt: Date.now(),
      };
      writeQwenState(state);
      return state;
    } catch (error) {
      const state = {
        state: "error",
        message: error instanceof Error ? error.message : String(error),
        checkedAt: Date.now(),
      };
      writeQwenState(state);
      return state;
    }
  })();
}

async function readQwenUsage() {
  let webError = "";
  let webAuthError = false;
  try {
    return await qwenWebUsageCached();
  } catch (error) {
    webError = String(error instanceof Error ? error.message : error).slice(0, 120);
    webAuthError = Boolean(error && error.qwenAuth);
    qwenLog({ event: "web-fetch-failed", auth: webAuthError, message: webError });
    if (qwenUsageCache.data && !webAuthError) {
      return {
        ...qwenUsageCache.data,
        stale: true,
        note: `Кабинет Qwen недоступен, показан последний снимок: ${webError}`,
      };
    }
    if (webAuthError) {
      return {
        ok: false,
        error: "Сессия Qwen отозвана — войдите в chat.qwen.ai в браузере, панель подхватит новую сессию",
        buckets: [],
      };
    }
    // Fall through to the saved snapshot or the OpenCode counters.
  }
  const windows = [
    { id: "qwen-5h", name: "5 ч", window: "5h", windowSeconds: 5 * 3600, ms: 5 * 3600 * 1000 },
    { id: "qwen-weekly", name: "Неделя", window: "weekly", windowSeconds: 7 * 24 * 3600, ms: 7 * 24 * 3600 * 1000 },
  ];
  let rows = [];
  try {
    const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
    try {
      rows = db
        .prepare(
          `SELECT time_created, data FROM session_message
           WHERE type = 'assistant'
             AND json_extract(data, '$.model.providerID') = 'qwen-subscription'
             AND time_created > ?`,
        )
        .all(Date.now() - windows[1].ms);
    } finally {
      db.close();
    }
  } catch (error) {
    return { ok: false, error: `База OpenCode недоступна: ${error instanceof Error ? error.message : error}`, buckets: [] };
  }
  const lastCheck = readQwenState();
  if (lastCheck && Array.isArray(lastCheck.buckets) && lastCheck.buckets.length) {
    return {
      ok: true,
      source: "cache",
      stale: true,
      planLabel: lastCheck.memberType ? `Qwen ${lastCheck.memberType}` : "Qwen",
      quotaState: lastCheck.state || "unknown",
      quotaResetAt: lastCheck.resetAt || null,
      updatedAt: lastCheck.checkedAt || null,
      note: webError
        ? `Кабинет Qwen недоступен, показан снимок: ${webError}`
        : "Показан последний снимок кабинета Qwen",
      buckets: lastCheck.buckets,
    };
  }
  const quotaNote = (() => {
    if (!lastCheck) return rows.length ? "Квоты провайдер не отдаёт: показаны запросы и токены по данным OpenCode" : "Нет записей за неделю";
    if (lastCheck.state === "exhausted") {
      const reset = lastCheck.resetAt
        ? new Date(lastCheck.resetAt).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
        : null;
      return reset
        ? `Квота исчерпана (${lastCheck.memberType || "plus"}), сброс ${reset}`
        : `Квота исчерпана (${lastCheck.memberType || "plus"})`;
    }
    if (lastCheck.state === "active") return "Квота активна (проверено запросом)";
    if (lastCheck.state === "error") return `Проверка не удалась: ${String(lastCheck.message || "").slice(0, 120)}`;
    return rows.length ? "Квоты провайдер не отдаёт: показаны запросы и токены по данным OpenCode" : "Нет записей за неделю";
  })();
  if (!rows.length) {
    if (webError) {
      return {
        ok: false,
        updatedAt: Date.now(),
        error: `Кабинет Qwen недоступен: ${webError}`,
        buckets: [],
      };
    }
    return {
      ok: true,
      planLabel: "Qwen (plus)",
      updatedAt: Date.now(),
      note: quotaNote,
      quotaState: lastCheck ? lastCheck.state : "unknown",
      quotaResetAt: lastCheck ? lastCheck.resetAt || null : null,
      buckets: [],
    };
  }
  const requests = windows.map(() => 0);
  const totals = windows.map(() => 0);
  for (const row of rows) {
    let parsed;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      continue;
    }
    const t = parsed?.tokens;
    const sum = t
      ? (t.input || 0) +
        (t.output || 0) +
        (t.reasoning || 0) +
        ((t.cache && (t.cache.read || 0)) || 0)
      : 0;
    windows.forEach((w, i) => {
      if (row.time_created > Date.now() - w.ms) {
        requests[i] += 1;
        totals[i] += sum;
      }
    });
  }
  return {
    ok: true,
    planLabel: "Qwen (plus)",
    updatedAt: Date.now(),
    note: quotaNote,
    quotaState: lastCheck ? lastCheck.state : "unknown",
    quotaResetAt: lastCheck ? lastCheck.resetAt || null : null,
    buckets: windows.map((w, i) => ({
      id: w.id,
      name: w.name,
      window: w.window,
      windowSeconds: w.windowSeconds,
      requests: requests[i],
      tokens: totals[i],
      kind: "requests",
    })),
  };
}

async function readZaiQuota(force = false) {  if (!force && zaiCache.data && Date.now() - zaiCache.at < ZAI_TTL_MS) return zaiCache.data;
  const key = zaiKeyFromOpenCode();
  if (!key) {
    const data = { ok: false, error: "Нет активного ключа Z.ai Coding Plan в OpenCode", buckets: [] };
    zaiCache = { at: Date.now(), data };
    return data;
  }
  try {
    const res = await fetch(ZAI_QUOTA_URL, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
    const body = await res.json();
    const limits = body?.data?.limits;
    if (!res.ok || body?.code !== 200 || !Array.isArray(limits)) {
      const data = {
        ok: false,
        error: `Z.ai ответил ${res.status}: ${String(body?.msg || body?.error || "нет данных").slice(0, 200)}`,
        buckets: [],
      };
      zaiCache = { at: Date.now(), data };
      return data;
    }
    const buckets = limits.map((limit) => {
      const meta = zaiWindowLabel(limit);
      const usedPercent =
        typeof limit.percentage === "number"
          ? limit.percentage
          : limit.usage > 0
            ? (limit.currentValue / limit.usage) * 100
            : 0;
      return {
        id: meta.id,
        name: meta.label,
        window: meta.window,
        windowSeconds: meta.seconds,
        usedPercent: Math.max(0, Math.min(100, usedPercent)),
        remainingPercent: Math.max(0, Math.min(100, 100 - usedPercent)),
        resetAt: typeof limit.nextResetTime === "number" ? limit.nextResetTime : null,
        used: limit.currentValue,
        total: limit.usage,
        remaining: limit.remaining,
      };
    });
    const data = {
      ok: true,
      planLabel: `Z.ai Coding Plan${body?.data?.level ? ` (${body.data.level})` : ""}`,
      updatedAt: Date.now(),
      buckets,
    };
    zaiCache = { at: Date.now(), data };
    return data;
  } catch (error) {
    const data = {
      ok: false,
      error: `Z.ai недоступен: ${error instanceof Error ? error.message : error}`.slice(0, ERROR_MAX),
      buckets: [],
    };
    zaiCache = { at: Date.now(), data };
    return data;
  }
}

function readSnapshot() {
  const { antigravity, claude, codex } = readStatus();
  const groups = [
    ...(claude.groups || []),
    ...(antigravity.groups || []),
    ...(codex.groups || []),
  ];
  const errors = [claude.error, antigravity.error, codex.error].filter(Boolean);
  return {
    ok: groups.length > 0,
    configured: true,
    planLabel: "AI usage",
    updatedAt:
      Math.max(claude.updatedAt || 0, antigravity.updatedAt || 0, codex.updatedAt || 0) ||
      Date.now(),
    groups,
    error: errors.join("; "),
  };
}

function refreshClaudeManual() {
  // Direct /api/oauth/usage polling is disabled; return the passively captured cache.
  return Promise.resolve({
    ok: true,
    source: "cache",
    error: "",
    claude: readFileJson(CLAUDE_JSON, "Нет кеша Claude"),
  });
}

function refreshCodexManual() {
  if (codexInFlight) return codexInFlight;
  codexInFlight = new Promise((resolve) => {
    execFile(
      CLOUD_USAGE_BIN,
      ["codex", "--live", "--json"],
      {
        timeout: 90_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        const fallback = () => readFileJson(CODEX_JSON, "Нет кеша ChatGPT");
        if (err) {
          const detail = (stderr || err.message || "cloud-usage failed").trim().slice(0, ERROR_MAX);
          resolve({ ok: false, source: "error", error: detail, codex: fallback() });
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const rawSource = String(parsed?.sources?.codex || "cache");
          const known = ["live", "cooldown", "cache", "busy", "retry-later"];
          const source = known.includes(rawSource) ? rawSource : "error";
          const data =
            parsed?.codex && Array.isArray(parsed.codex.groups)
              ? parsed.codex
              : fallback();
          const detail = String(parsed?.errors?.codex || (source === "error" ? rawSource : ""));
          resolve({ ok: source !== "error", source, error: detail, codex: data });
        } catch (parseError) {
          resolve({
            ok: false,
            source: "error",
            error: `bad JSON: ${parseError instanceof Error ? parseError.message : parseError}`,
            codex: fallback(),
          });
        }
      },
    );
  }).finally(() => {
    codexInFlight = null;
  });
  return codexInFlight;
}

function refreshAntigravityManual() {
  if (antigravityInFlight) return antigravityInFlight;
  antigravityInFlight = new Promise((resolve) => {
    execFile(
      CLOUD_USAGE_BIN,
      ["antigravity", "--live", "--json"],
      {
        timeout: 80_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
      },
      (err, stdout, stderr) => {
        const fallback = () => readFileJson(USAGE_JSON, "Нет кеша Antigravity");
        if (err) {
          const detail = (stderr || err.message || "cloud-usage failed").trim().slice(0, ERROR_MAX);
          resolve({ ok: false, source: "error", error: detail, antigravity: fallback() });
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const rawSource = String(parsed?.sources?.antigravity || "cache");
          const known = ["live", "cooldown", "cache", "busy", "auth-expired", "retry-later"];
          const source = known.includes(rawSource) ? rawSource : "error";
          const data =
            parsed?.antigravity && Array.isArray(parsed.antigravity.groups)
              ? parsed.antigravity
              : fallback();
          const detail = String(parsed?.errors?.antigravity || (source === "error" ? rawSource : ""));
          resolve({ ok: source !== "error", source, error: detail, antigravity: data });
        } catch (parseError) {
          resolve({
            ok: false,
            source: "error",
            error: `bad JSON: ${parseError instanceof Error ? parseError.message : parseError}`,
            antigravity: fallback(),
          });
        }
      },
    );
  }).finally(() => {
    antigravityInFlight = null;
  });
  return antigravityInFlight;
}

function qwenQuotaData() {
  const lastCheck = readQwenState();
  const windows = {};
  if (lastCheck && Array.isArray(lastCheck.buckets)) {
    for (const bucket of lastCheck.buckets) {
      if (!Number.isFinite(Number(bucket.usedPercent))) continue;
      windows[bucket.id] = {
        usedPercent: Number(bucket.usedPercent),
        windowSeconds: Number(bucket.windowSeconds) || null,
        resetAt: bucket.resetAt || null,
      };
    }
    // Keep the historical "credits" key pointing at the subscription window;
    // other hosts may still label the Qwen quota by it.
    if (windows["qwen-agent-weekly"] && !windows.credits) windows.credits = windows["qwen-agent-weekly"];
  }
  if (!Object.keys(windows).length && lastCheck) {
    if (lastCheck.state === "exhausted") {
      windows.credits = {
        usedPercent: 100,
        windowSeconds: 30 * 24 * 3600,
        resetAt: lastCheck.resetAt || null,
        valueLabel: "\u0438\u0441\u0447\u0435\u0440\u043f\u0430\u043d\u043e",
      };
    } else if (lastCheck.state === "active") {
      windows.credits = {
        usedPercent: null,
        windowSeconds: 30 * 24 * 3600,
        resetAt: lastCheck.resetAt || null,
        valueLabel: "\u0430\u043a\u0442\u0438\u0432\u043d\u0430",
      };
    } else {
      windows.credits = {
        usedPercent: null,
        windowSeconds: null,
        resetAt: null,
        valueLabel: String(lastCheck.error || "\u043f\u0440\u043e\u0432\u0435\u0440\u043a\u0430 \u043d\u0435 \u0443\u0434\u0430\u043b\u0430\u0441\u044c").slice(0, 80),
      };
    }
  } else if (!Object.keys(windows).length) {
    windows.credits = {
      usedPercent: null,
      windowSeconds: null,
      resetAt: null,
      valueLabel: "\u043d\u0435 \u043f\u0440\u043e\u0432\u0435\u0440\u044f\u043b\u043e\u0441\u044c",
    };
  }
  return {
    ok: true,
    configured: true,
    planLabel: lastCheck && lastCheck.memberType ? `Qwen ${lastCheck.memberType}` : "Qwen",
    usage: { windows },
  };
}

function toQuotaData(snapshot) {  if (!snapshot.ok) {
    return {
      ok: false,
      configured: true,
      error: snapshot.error,
      usage: null,
    };
  }
  const windows = {};
  for (const group of snapshot.groups) {
    for (const bucket of group.buckets) {
      windows[bucket.id] = {
        usedPercent: bucket.usedPercent,
        windowSeconds: bucket.windowSeconds,
        resetAt: bucket.resetAt,
      };
    }
  }
  return {
    ok: true,
    configured: true,
    planLabel: snapshot.planLabel,
    usage: { windows },
  };
}

function readRequest(body) {
  let wire;
  try {
    wire = JSON.parse(body);
  } catch {
    return null;
  }
  if (!wire || wire.v !== 1 || wire.method !== "usage.read") return null;
  if (typeof wire.requestId !== "string" || !wire.requestId) return null;
  if (typeof wire.provider !== "string" || !wire.provider) return null;
  if (!wire.input || typeof wire.input !== "object" || Array.isArray(wire.input)) return null;
  return wire;
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${serviceToken}`) {
    send(res, 401, { error: "unauthorized" });
    return;
  }
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }
  if (url.pathname === STATUS_PATH && req.method === "GET") {
    send(res, 200, readStatus());
    return;
  }
  if (url.pathname === ZAI_PATH && req.method === "GET") {
    readZaiQuota(url.searchParams.get("force") === "1")
      .then((data) => send(res, 200, data))
      .catch((error) => send(res, 500, { ok: false, error: String(error).slice(0, ERROR_MAX), buckets: [] }));
    return;
  }
  if (url.pathname === QWEN_PATH && req.method === "GET") {
    readQwenUsage()
      .then((data) => send(res, 200, data))
      .catch((error) => send(res, 500, { ok: false, error: String(error).slice(0, ERROR_MAX), buckets: [] }));
    return;
  }
  if (url.pathname === QWEN_CHECK_PATH && req.method === "POST") {
    checkQwenQuota()
      .then(() => readQwenUsage())
      .then((data) => send(res, 200, data))
      .catch((error) => send(res, 500, { ok: false, error: String(error).slice(0, ERROR_MAX), buckets: [] }));
    return;
  }
  if (url.pathname === CLAUDE_REFRESH_PATH && req.method === "POST") {
    refreshClaudeManual()
      .then((result) => send(res, 200, result))
      .catch((error) => send(res, 500, { ok: false, error: String(error).slice(0, ERROR_MAX) }));
    return;
  }
  if (url.pathname === CODEX_REFRESH_PATH && req.method === "POST") {
    refreshCodexManual()
      .then((result) => send(res, 200, result))
      .catch((error) => send(res, 500, { ok: false, error: String(error).slice(0, ERROR_MAX) }));
    return;
  }
  if (url.pathname === ANTIGRAVITY_REFRESH_PATH && req.method === "POST") {
    refreshAntigravityManual()
      .then((result) => send(res, 200, result))
      .catch((error) => send(res, 500, { ok: false, error: String(error).slice(0, ERROR_MAX) }));
    return;
  }
  if (url.pathname === PANEL_PATH && req.method === "GET") {
    send(res, 200, { ok: true, data: readSnapshot() });
    return;
  }
  if (url.pathname !== QUOTA_PATH || req.method !== "POST") {
    send(res, 404, { error: "not-found" });
    return;
  }
  readBody(req)
    .then((body) => {
      const request = readRequest(body);
      if (!request) {
        send(res, 400, { error: "not a usage call" });
        return;
      }
      if (request.provider === "qwen-subscription") {
        send(res, 200, { ok: true, data: qwenQuotaData() });
        return;
      }
      send(res, 200, { ok: true, data: toQuotaData(readSnapshot()) });
    })
    .catch(() => send(res, 500, { error: "could not read the request" }));
});

server.listen(port, "127.0.0.1");
