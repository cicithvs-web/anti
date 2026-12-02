/**
 * server/hermes/config.js — Pengelola konfigurasi, klien Hermes, daftar model, & kuota saldo untuk Provider `API`.
 *
 * File konfigurasi persisten: server/sandbox-data/api-provider-config.json (0600)
 * Backup otomatis           : server/auth-backup/api-provider-config.json.bak
 */

const fs = require("fs");
const path = require("path");
const { SANDBOX_DATA_BASE, AUTH_BACKUP_DIR } = require("./paths");
const { createHermesClient, buildHermesHeaders, resetRouteVerdicts } = require("./lib/hermesClient");
const { writeJsonAtomic, readJsonSafe } = require("./lib/atomicFile");

const CONFIG_FILE = path.join(SANDBOX_DATA_BASE, "api-provider-config.json");
const BACKUP_FILE = path.join(AUTH_BACKUP_DIR, "api-provider-config.json.bak");

const SEED_DEFAULTS = {
  baseUrl: (process.env.CUSTOM_API_BASE_URL || "").replace(/\/+$/, ""),
  apiKey: process.env.CUSTOM_API_KEY || "",
  defaultModel: process.env.CUSTOM_API_MODEL || "",
  apiMode: process.env.CUSTOM_API_MODE || "auto",
  reasoningEffort: process.env.CUSTOM_API_REASONING || "auto",
  tavilyApiKey: process.env.TAVILY_API_KEY || ""
};

const VALID_API_MODES = new Set(["auto", "codex_responses", "chat_completions", "anthropic_messages"]);
const VALID_EFFORTS = new Set(["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);

let cachedState = null;
let activeClient = null;
let tavilyCursor = 0;

function parseTavilyKeys(raw) {
  return String(raw || "")
    .split(/[\s,;]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

function maskApiKey(key) {
  const s = String(key || "").trim();
  if (!s) return "";
  if (s.length <= 10) return `${s.slice(0, 3)}••••`;
  return `${s.slice(0, 6)}••••${s.slice(-4)}`;
}

function extractHostLabel(baseUrl) {
  try {
    const u = new URL(String(baseUrl || ""));
    return u.host;
  } catch {
    return String(baseUrl || "").replace(/^https?:\/\//i, "").split("/")[0] || "";
  }
}

function maskHostLabel(host) {
  const h = String(host || "").trim();
  if (!h) return "";
  if (h.length <= 8) return `${h.slice(0, 2)}••••`;
  return `${h.slice(0, 4)}••••${h.slice(-4)}`;
}

function maskBaseUrl(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    const tail = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return `${u.protocol}//${maskHostLabel(u.host)}${tail}`;
  } catch {
    const h = extractHostLabel(raw);
    return h ? maskHostLabel(h) : `${raw.slice(0, 6)}••••`;
  }
}

function normalizeBaseUrl(raw) {
  let clean = String(raw || "").trim().replace(/\/+$/, "");
  clean = clean.replace(/\/(chat\/completions|responses|v1\/messages|messages)$/i, "");
  return clean;
}

function ensureConfigLoaded() {
  if (cachedState) return cachedState;
  fs.mkdirSync(SANDBOX_DATA_BASE, { recursive: true });
  fs.mkdirSync(AUTH_BACKUP_DIR, { recursive: true });

  let disk = readJsonSafe(CONFIG_FILE, null);
  let shouldPersist = false;
  if (!disk || typeof disk !== "object") {
    disk = {
      ...SEED_DEFAULTS,
      updatedAt: Date.now()
    };
    shouldPersist = true;
  } else if (disk.tavilyApiKey === undefined && SEED_DEFAULTS.tavilyApiKey) {
    disk.tavilyApiKey = SEED_DEFAULTS.tavilyApiKey;
    shouldPersist = true;
  }

  cachedState = {
    baseUrl: normalizeBaseUrl(disk.baseUrl || ""),
    apiKey: String(disk.apiKey || "").trim(),
    defaultModel: String(disk.defaultModel || "gpt-6.1-sol").trim() || "gpt-6.1-sol",
    apiMode: VALID_API_MODES.has(String(disk.apiMode || "").toLowerCase())
      ? String(disk.apiMode).toLowerCase()
      : "auto",
    reasoningEffort: VALID_EFFORTS.has(String(disk.reasoningEffort || "").toLowerCase())
      ? String(disk.reasoningEffort).toLowerCase()
      : "auto",
    tavilyApiKey: parseTavilyKeys(disk.tavilyApiKey).join(", "),
    updatedAt: Number(disk.updatedAt) || Date.now()
  };

  if (shouldPersist) {
    writeJsonAtomic(CONFIG_FILE, cachedState);
    try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
  }

  rebuildClient();
  return cachedState;
}

function getTavilyKeys() {
  const cfg = ensureConfigLoaded();
  const keys = parseTavilyKeys(cfg.tavilyApiKey || process.env.TAVILY_API_KEY || "");
  if (keys.length <= 1) return keys;
  const start = tavilyCursor % keys.length;
  return [...keys.slice(start), ...keys.slice(0, start)];
}

function rotateTavilyKey() {
  tavilyCursor = (tavilyCursor + 1) % 100000;
}

function rebuildClient() {
  if (!cachedState || !cachedState.baseUrl || !cachedState.apiKey) {
    activeClient = null;
    return null;
  }
  activeClient = createHermesClient({
    apiKey: cachedState.apiKey,
    baseURL: cachedState.baseUrl,
    apiMode: cachedState.apiMode || "auto",
    reasoningEffort: cachedState.reasoningEffort || "auto"
  });
  return activeClient;
}

function getConfig() {
  return ensureConfigLoaded();
}

function getClient() {
  ensureConfigLoaded();
  return activeClient;
}

function isConfigured() {
  const cfg = ensureConfigLoaded();
  return Boolean(cfg.baseUrl && cfg.apiKey);
}

function getAccountFingerprint() {
  const cfg = ensureConfigLoaded();
  if (!cfg.baseUrl || !cfg.apiKey) return null;
  return `${maskHostLabel(extractHostLabel(cfg.baseUrl))} (${maskApiKey(cfg.apiKey)})`;
}

function getApiStatus(includeAdmin = false) {
  const cfg = ensureConfigLoaded();
  const configured = Boolean(cfg.baseUrl && cfg.apiKey);
  const maskedHost = maskHostLabel(extractHostLabel(cfg.baseUrl));
  const maskedUrl = maskBaseUrl(cfg.baseUrl);
  const masked = maskApiKey(cfg.apiKey);
  const tKeys = parseTavilyKeys(cfg.tavilyApiKey);
  const maskedTavily = tKeys.length
    ? `${maskApiKey(tKeys[0])}${tKeys.length > 1 ? ` (+${tKeys.length - 1})` : ""}`
    : null;
  return {
    configured,
    loggedIn: configured,
    email: configured ? `${maskedHost} · ${masked}` : null,
    host: maskedHost || null,
    maskedBaseUrl: maskedUrl || null,
    maskedKey: masked || null,
    defaultModel: cfg.defaultModel || "gpt-6.1-sol",
    apiMode: cfg.apiMode || "auto",
    reasoningEffort: cfg.reasoningEffort || "auto",
    tavilyConfigured: tKeys.length > 0,
    tavilyKeyCount: tKeys.length,
    maskedTavilyKey: maskedTavily,
    ...(includeAdmin
      ? {
          hasBackup: fs.existsSync(BACKUP_FILE)
        }
      : {})
  };
}

function backupCurrentConfig() {
  const cfg = ensureConfigLoaded();
  if (cfg.baseUrl && cfg.apiKey) {
    writeJsonAtomic(BACKUP_FILE, cfg);
    try { fs.chmodSync(BACKUP_FILE, 0o600); } catch (_) {}
  }
}

async function updateApiConfig({
  baseUrl,
  apiKey,
  defaultModel,
  apiMode,
  reasoningEffort,
  tavilyApiKey,
  clearTavilyKey,
  verify = true
} = {}) {
  const cur = ensureConfigLoaded();
  // Jika baseUrl / apiKey dikosongkan saat edit dan sudah ada sebelumnya, pertahankan nilai lama
  const trimmedUrl = baseUrl !== undefined ? normalizeBaseUrl(baseUrl) : "";
  const nextBaseUrl = trimmedUrl || cur.baseUrl;
  const trimmedKey = apiKey !== undefined ? String(apiKey).trim() : "";
  const nextApiKey = trimmedKey || cur.apiKey;
  let nextTavilyKey = cur.tavilyApiKey || "";
  if (clearTavilyKey) {
    nextTavilyKey = "";
  } else if (typeof tavilyApiKey === "string" && tavilyApiKey.trim()) {
    nextTavilyKey = parseTavilyKeys(tavilyApiKey).join(", ");
  }

  if (!nextBaseUrl || !/^https?:\/\//i.test(nextBaseUrl)) {
    return { ok: false, error: "Base URL tidak valid (wajib diawali https:// atau http://)." };
  }
  if (!nextApiKey) {
    return { ok: false, error: "API Key wajib diisi." };
  }

  const nextMode =
    apiMode && VALID_API_MODES.has(String(apiMode).trim().toLowerCase())
      ? String(apiMode).trim().toLowerCase()
      : cur.apiMode || "auto";
  const nextEffort =
    reasoningEffort && VALID_EFFORTS.has(String(reasoningEffort).trim().toLowerCase())
      ? String(reasoningEffort).trim().toLowerCase()
      : cur.reasoningEffort || "auto";
  let nextDefaultModel = String(defaultModel ?? cur.defaultModel ?? "").trim() || "gpt-6.1-sol";

  let verifiedModelsCount = 0;
  if (verify) {
    try {
      const headers = {
        Authorization: `Bearer ${nextApiKey}`,
        Accept: "application/json",
        "User-Agent": "HermesAgent/0.9.0"
      };
      const res = await fetch(`${nextBaseUrl}/models`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(12_000)
      });
      if (res.status === 401 || res.status === 403) {
        let msg = `API Key ditolak oleh server (HTTP ${res.status}).`;
        try {
          const j = await res.json();
          if (j?.error?.message || j?.message) msg = j.error?.message || j.message;
        } catch (_) {}
        return { ok: false, error: msg };
      }
      if (res.ok) {
        const j = await res.json().catch(() => null);
        const rawList = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
        verifiedModelsCount = rawList.length;
        if (rawList.length > 0 && !defaultModel) {
          const ids = rawList.map((m) => String(m?.id || m?.name || "").trim()).filter(Boolean);
          if (ids.length && !ids.includes(nextDefaultModel)) {
            nextDefaultModel = ids[0];
          }
        }
      }
    } catch (_) {
      // Beberapa endpoint custom tidak menyediakan GET /models; tetap izinkan disimpan.
    }
  }

  backupCurrentConfig();
  resetRouteVerdicts();

  cachedState = {
    baseUrl: nextBaseUrl,
    apiKey: nextApiKey,
    defaultModel: nextDefaultModel,
    apiMode: nextMode,
    reasoningEffort: nextEffort,
    tavilyApiKey: nextTavilyKey,
    updatedAt: Date.now()
  };
  writeJsonAtomic(CONFIG_FILE, cachedState);
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
  rebuildClient();

  return {
    ok: true,
    verifiedModelsCount,
    status: getApiStatus(true)
  };
}

function logoutApiConfig() {
  const cur = ensureConfigLoaded();
  const prevLabel = getAccountFingerprint() || maskHostLabel(extractHostLabel(cur.baseUrl)) || "API";
  backupCurrentConfig();
  resetRouteVerdicts();

  cachedState = {
    ...cur,
    apiKey: "",
    updatedAt: Date.now()
  };
  writeJsonAtomic(CONFIG_FILE, cachedState);
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
  activeClient = null;

  return {
    ok: true,
    email: prevLabel,
    status: getApiStatus(true)
  };
}

function prettifyModelName(id, displayName) {
  if (displayName && String(displayName).trim() && String(displayName).trim() !== id) {
    return String(displayName).trim();
  }
  return String(id || "")
    .split("/")
    .pop()
    .replace(/[-_]+/g, " ")
    .replace(/\b(gpt|ai|cli|api|vl|io)\b/gi, (m) => m.toUpperCase())
    .replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

function formatOwnerBadge(owner, id) {
  const o = String(owner || "").trim().toLowerCase();
  const m = String(id || "").toLowerCase();
  if (o.includes("openai") || m.startsWith("gpt-") || m.includes("codex") || /^o[134]/.test(m)) return "OpenAI";
  if (o.includes("anthropic") || m.includes("claude")) return "Anthropic";
  if (o.includes("google") || o.includes("vertex") || m.includes("gemini")) return "Google";
  if (o.includes("deepseek") || m.includes("deepseek")) return "DeepSeek";
  if (o.includes("xai") || m.includes("grok")) return "xAI";
  if (o.includes("qwen") || o.includes("alibaba") || m.includes("qwen")) return "Qwen";
  if (o.includes("moonshot") || m.includes("kimi")) return "Kimi";
  if (o && o !== "system" && o !== "custom") return owner.slice(0, 18);
  return "API";
}

async function listApiModels() {
  const cfg = ensureConfigLoaded();
  if (!cfg.baseUrl || !cfg.apiKey) {
    return cfg.defaultModel
      ? [{ id: cfg.defaultModel, name: prettifyModelName(cfg.defaultModel), badge: "API", desc: "Konfigurasi API belum aktif" }]
      : [];
  }

  try {
    const headers = {
      Authorization: `Bearer ${cfg.apiKey}`,
      Accept: "application/json",
      "User-Agent": "HermesAgent/0.9.0"
    };

    const res = await fetch(`${cfg.baseUrl}/models`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(12_000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const rawItems = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const seen = new Set();
    const out = [];

    for (const item of rawItems) {
      const id = String(item?.id || item?.name || "").trim();
      if (!id || seen.has(id)) continue;
      // Lewati model khusus embedding / audio-transcribe / image-only murni agar tidak salah dipilih untuk chat agent
      if (/^(text-embedding|whisper-|tts-|dall-e-|gpt-image-)/i.test(id)) continue;
      seen.add(id);

      const badge = formatOwnerBadge(item?.owned_by || item?.provider, id);
      const ctxLen = Number(item?.context_length || item?.max_input_tokens || 0);
      const ctxHint = ctxLen >= 1000 ? `${Math.round(ctxLen / 1000)}K ctx · ` : "";
      const desc = item?.description
        ? String(item.description).replace(/\s+/g, " ").trim().slice(0, 90)
        : `${ctxHint}${id}`;

      out.push({
        id,
        name: prettifyModelName(id, item?.display_name || item?.title),
        badge,
        desc
      });
    }

    // Pastikan defaultModel selalu ada & diprioritaskan di urutan atas bila tersedia
    if (cfg.defaultModel) {
      const idx = out.findIndex((m) => m.id === cfg.defaultModel);
      if (idx > 0) {
        const [picked] = out.splice(idx, 1);
        out.unshift(picked);
      } else if (idx === -1) {
        out.unshift({
          id: cfg.defaultModel,
          name: prettifyModelName(cfg.defaultModel),
          badge: formatOwnerBadge("", cfg.defaultModel),
          desc: `${cfg.defaultModel} (Default)`
        });
      }
    }

    return out;
  } catch (_) {
    const fallbackId = cfg.defaultModel || "gpt-6.1-sol";
    return [
      {
        id: fallbackId,
        name: prettifyModelName(fallbackId),
        badge: formatOwnerBadge("", fallbackId),
        desc: `${maskHostLabel(extractHostLabel(cfg.baseUrl))} · ${fallbackId}`
      }
    ];
  }
}

async function getApiQuota() {
  const cfg = ensureConfigLoaded();
  if (!cfg.baseUrl || !cfg.apiKey) return null;

  const rawHost = extractHostLabel(cfg.baseUrl);
  const host = maskHostLabel(rawHost);
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: "application/json",
    "User-Agent": "HermesAgent/0.9.0"
  };

  let origin = "";
  try {
    origin = new URL(cfg.baseUrl).origin;
  } catch (_) {}

  // 1. Endpoint standar gateway modern / Xingchi (`/v1/usage` atau `{baseUrl}/usage`)
  const usageUrls = [...new Set([`${cfg.baseUrl}/usage`, origin ? `${origin}/v1/usage` : ""].filter(Boolean))];
  for (const url of usageUrls) {
    try {
      const r = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) continue;
      const d = await r.json().catch(() => null);
      if (d && typeof d === "object" && (d.balance !== undefined || d.remaining !== undefined || d.total_usage !== undefined || d.usage)) {
        const rawBal = d.balance !== undefined && d.balance !== null ? Number(d.balance) : null;
        const remaining = d.remaining !== undefined && d.remaining !== null ? Number(d.remaining) : rawBal;
        const totalCost = Number(d.used ?? d.usage?.total?.cost ?? d.usage?.total?.actual_cost ?? 0) || 0;
        const used = rawBal !== null && remaining !== null && rawBal > remaining ? Math.max(0, rawBal - remaining) : totalCost;
        const limit =
          rawBal !== null && remaining !== null && Math.abs(rawBal - remaining) < 0.0001 && used > 0
            ? remaining + used
            : rawBal;
        const normStat = (s) =>
          s && typeof s === "object"
            ? {
                requests: s.requests,
                totalTokens: s.totalTokens ?? s.total_tokens,
                cost: s.cost ?? s.actual_cost
              }
            : null;
        return {
          supported: true,
          host,
          planName: d.planName || d.plan_name || d.tier || "API Balance",
          mode: d.mode || null,
          unit: d.unit || "USD",
          limit,
          remaining,
          used,
          unlimited: Boolean(d.unlimited || d.mode === "unlimited"),
          expiresAt: d.expiresAt || d.expires_at || null,
          today: normStat(d.usage?.today),
          total: normStat(d.usage?.total)
        };
      }
    } catch (_) {}
  }

  // 2. OpenRouter (`/api/v1/key` atau `/api/v1/credits`)
  if (/openrouter\.ai/i.test(rawHost) && origin) {
    try {
      const r = await fetch(`${origin}/api/v1/key`, { method: "GET", headers, signal: AbortSignal.timeout(10_000) });
      if (r.ok) {
        const j = await r.json().catch(() => null);
        const kd = j?.data;
        if (kd && typeof kd === "object") {
          const limit = kd.limit !== null && kd.limit !== undefined ? Number(kd.limit) : null;
          const used = Number(kd.usage || 0);
          const remaining =
            kd.limit_remaining !== null && kd.limit_remaining !== undefined
              ? Number(kd.limit_remaining)
              : limit !== null
              ? Math.max(0, limit - used)
              : null;
          return {
            supported: true,
            host,
            planName: kd.label || (kd.is_free_tier ? "OpenRouter Free" : "OpenRouter"),
            mode: kd.is_free_tier ? "free" : "prepaid",
            unit: "USD",
            limit,
            remaining,
            used,
            unlimited: limit === null,
            expiresAt: null,
            today: kd.usage_daily !== undefined ? { cost: kd.usage_daily } : null,
            total: { cost: used }
          };
        }
      }
    } catch (_) {}
  }

  // 3. NewAPI / OneAPI kompatibel (`/dashboard/billing/subscription` + `/dashboard/billing/usage`)
  if (origin) {
    try {
      const subRes = await fetch(`${origin}/v1/dashboard/billing/subscription`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(8000)
      });
      if (subRes.ok) {
        const sub = await subRes.json().catch(() => null);
        if (sub && sub.hard_limit_usd !== undefined) {
          const limit = Number(sub.hard_limit_usd) || 0;
          let used = 0;
          try {
            const now = new Date();
            const start = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
            const end = new Date(now.getTime() + 86400_000).toISOString().slice(0, 10);
            const uRes = await fetch(
              `${origin}/v1/dashboard/billing/usage?start_date=${start}&end_date=${end}`,
              { method: "GET", headers, signal: AbortSignal.timeout(8000) }
            );
            if (uRes.ok) {
              const uj = await uRes.json().catch(() => null);
              if (uj?.total_usage !== undefined) used = Number(uj.total_usage) / 100;
            }
          } catch (_) {}
          return {
            supported: true,
            host,
            planName: sub.plan?.title || "API Quota",
            mode: null,
            unit: "USD",
            limit,
            remaining: Math.max(0, limit - used),
            used,
            unlimited: limit >= 99_999_999,
            expiresAt: sub.access_until ? new Date(sub.access_until * 1000).toISOString() : null,
            today: null,
            total: { cost: used }
          };
        }
      }
    } catch (_) {}
  }

  // Endpoint aktif tetapi gateway tidak menyediakan route cek saldo publik
  return {
    supported: false,
    host,
    planName: host || "Custom API",
    unit: "USD",
    note: `Gateway ${host} aktif (tidak mengekspos endpoint saldo /v1/usage).`
  };
}

function isRetryableError(err) {
  if (!err) return false;
  if (err.name === "AbortError") return false;
  const status = err.status || err.statusCode;
  if (status && [408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524].includes(Number(status))) {
    return true;
  }
  const msg = String(err.message || "").toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("rate limit") ||
    msg.includes("429") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("fetch failed") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("overloaded")
  );
}

async function createChatCompletionWithRetry(
  client,
  params,
  { maxAttempts = 3, baseDelayMs = 1500, label = "API", reqOpts = {} } = {}
) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await client.chat.completions.create(params, reqOpts);
      if (res && typeof res === "object") res._usedModel = params.model;
      return res;
    } catch (err) {
      lastErr = err;
      if (reqOpts?.signal?.aborted) throw err;
      if (!isRetryableError(err) || attempt === maxAttempts) break;
      const waitMs = Math.min(err?.retryAfterMs || baseDelayMs * Math.pow(2, attempt - 1), 12_000);
      console.warn(`[${label}] Percobaan ${attempt}/${maxAttempts} gagal (${err.message}). Ulang dalam ${waitMs}ms...`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

module.exports = {
  CONFIG_FILE,
  BACKUP_FILE,
  DEFAULT_API_MODEL: SEED_DEFAULTS.defaultModel,
  maskApiKey,
  extractHostLabel,
  normalizeBaseUrl,
  getConfig,
  getClient,
  getTavilyKeys,
  rotateTavilyKey,
  isConfigured,
  getAccountFingerprint,
  getApiStatus,
  updateApiConfig,
  logoutApiConfig,
  listApiModels,
  getApiQuota,
  isRetryableError,
  createChatCompletionWithRetry
};
