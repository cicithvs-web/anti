/**
 * server/hermes/config.js — Pengelola Multi-Provider, Fallback Chain, Circuit Breaker,
 *                           Klien DeepSeek Harness (`dshClient`), Daftar Model, & Kuota Saldo
 *                           untuk Provider `API` di AntiGPT.
 *
 * Urutan fallback otomatis saat error / stall:
 *   1. Model aktif / Default (`defaultModel` pada Default Provider)
 *   2. Daftar `fallbackModels` Default (tetap memakai Default `baseUrl` + `apiKey`)
 *   3. Provider Cadangan #1 -> semua model di `providers[p1].models` (memakai URL + key + mode provider #1)
 *   4. Provider Cadangan #2 -> semua model di `providers[p2].models`, dst.
 *
 * File konfigurasi persisten: server/sandbox-data/api-provider-config.json (0600)
 * Backup otomatis           : server/auth-backup/api-provider-config.json.bak
 */

const fs = require("fs");
const path = require("path");
const { SANDBOX_DATA_BASE, AUTH_BACKUP_DIR } = require("./paths");
const { createDshClient, resolveDshApiMode, resetRouteVerdicts, dshUserAgent } = require("./lib/dshClient");
const { writeJsonAtomic, readJsonSafe } = require("./lib/atomicFile");
const { registerDynamicSecretsProvider } = require("./lib/secretRedactor");

const CONFIG_FILE = path.join(SANDBOX_DATA_BASE, "api-provider-config.json");
const BACKUP_FILE = path.join(AUTH_BACKUP_DIR, "api-provider-config.json.bak");

const SEED_DEFAULTS = {
  baseUrl: (process.env.CUSTOM_API_BASE_URL || "").replace(/\/+$/, ""),
  apiKey: process.env.CUSTOM_API_KEY || "",
  defaultModel: process.env.CUSTOM_API_MODEL || "",
  allowedModels: process.env.CUSTOM_API_ALLOWED_MODELS || "",
  showAllModels: /^(1|true|on)$/i.test(String(process.env.CUSTOM_API_SHOW_ALL_MODELS || "")),
  apiMode: process.env.CUSTOM_API_MODE || "auto",
  reasoningEffort: process.env.CUSTOM_API_REASONING || "auto",
  tavilyApiKey: process.env.TAVILY_API_KEY || "",
  fallbackModels: process.env.FALLBACK_MODEL || "",
  providers: process.env.PROVIDERS_JSON || ""
};

const VALID_API_MODES = new Set(["auto", "codex_responses", "chat_completions", "anthropic_messages"]);
const VALID_EFFORTS = new Set(["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const PROVIDER_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED_PROVIDER_NAMES = new Set(["default"]);

let cachedState = null;
let activeClient = null;
let tavilyCursor = 0;
const providerClientCache = new Map(); // "__default__" | providerName -> { sig, client }

function normalizeApiMode(raw) {
  const v = String(raw || "auto").trim().toLowerCase();
  return VALID_API_MODES.has(v) ? v : "auto";
}

function normalizeReasoningEffort(raw) {
  const v = String(raw || "auto").trim().toLowerCase();
  if (v === "off" || v === "false") return "none";
  return VALID_EFFORTS.has(v) ? v : "auto";
}

function normalizeProviderName(raw) {
  const clean = String(raw || "").trim().toLowerCase();
  if (!PROVIDER_NAME_RE.test(clean) || RESERVED_PROVIDER_NAMES.has(clean)) return null;
  return clean;
}

function parseFallbackModels(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = String(item || "").trim();
    if (!clean || /^(off|none|clear|-)$/i.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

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

function normalizeProviderEntry(raw = {}, fallback = {}) {
  return {
    baseUrl: normalizeBaseUrl(raw?.baseUrl ?? raw?.baseURL ?? fallback.baseUrl ?? ""),
    apiKey: String(raw?.apiKey ?? fallback.apiKey ?? "").trim(),
    apiMode: normalizeApiMode(raw?.apiMode ?? fallback.apiMode ?? "auto"),
    reasoningEffort: normalizeReasoningEffort(raw?.reasoningEffort ?? fallback.reasoningEffort ?? "auto"),
    models: parseFallbackModels(raw?.models !== undefined ? raw.models : fallback.models || [])
  };
}

function parseProvidersMap(raw) {
  let obj = raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch (_) {
      obj = null;
    }
  }
  const out = {};
  if (obj && typeof obj === "object" && !Array.isArray(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const name = normalizeProviderName(k);
      if (!name || !v || typeof v !== "object") continue;
      out[name] = normalizeProviderEntry(v);
    }
  }
  return out;
}

function persistConfigState() {
  if (!cachedState) return;
  const toWrite = {
    baseUrl: cachedState.baseUrl,
    apiKey: cachedState.apiKey,
    defaultModel: cachedState.defaultModel,
    allowedModels: cachedState.allowedModels,
    showAllModels: Boolean(cachedState.showAllModels),
    apiMode: cachedState.apiMode,
    reasoningEffort: cachedState.reasoningEffort,
    tavilyApiKey: cachedState.tavilyApiKey,
    fallbackModels: cachedState.fallbackModels,
    providers: cachedState.providers,
    updatedAt: cachedState.updatedAt
  };
  writeJsonAtomic(CONFIG_FILE, toWrite);
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch (_) {}
}

function attachModelAlias(stateObj) {
  // Sediakan properti `model` yang selalu sinkron dengan `defaultModel` (kompatibel nroz)
  Object.defineProperty(stateObj, "model", {
    get() {
      return this.defaultModel;
    },
    set(v) {
      this.defaultModel = String(v || "").trim();
    },
    enumerable: true,
    configurable: true
  });
  return stateObj;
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
  } else {
    if (disk.tavilyApiKey === undefined && SEED_DEFAULTS.tavilyApiKey) {
      disk.tavilyApiKey = SEED_DEFAULTS.tavilyApiKey;
      shouldPersist = true;
    }
  }

  cachedState = attachModelAlias({
    baseUrl: normalizeBaseUrl(disk.baseUrl || ""),
    apiKey: String(disk.apiKey || "").trim(),
    defaultModel: String(disk.defaultModel || disk.model || "").trim(),
    allowedModels: parseFallbackModels(disk.allowedModels),
    showAllModels: Boolean(disk.showAllModels),
    apiMode: normalizeApiMode(disk.apiMode || "auto"),
    reasoningEffort: normalizeReasoningEffort(disk.reasoningEffort || "auto"),
    tavilyApiKey: parseTavilyKeys(disk.tavilyApiKey).join(", "),
    fallbackModels: parseFallbackModels(disk.fallbackModels),
    providers: parseProvidersMap(disk.providers),
    updatedAt: Number(disk.updatedAt) || Date.now()
  });

  if (shouldPersist) {
    persistConfigState();
  }

  rebuildClients();
  return cachedState;
}

// Daftarkan semua API key aktif (Default + Backup Providers + Tavily) ke mesin redaksi otomatis
registerDynamicSecretsProvider(() => {
  if (!cachedState) return [];
  const list = [];
  if (cachedState.apiKey) list.push(cachedState.apiKey);
  for (const k of parseTavilyKeys(cachedState.tavilyApiKey)) list.push(k);
  for (const p of Object.values(cachedState.providers || {})) {
    if (p?.apiKey) list.push(p.apiKey);
  }
  return list;
});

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

// ============================================================
// CLIENT POOL (DEFAULT + PER-PROVIDER CADANGAN) — DEEPSEEK HARNESS
// ============================================================

function buildManagedClient(entry) {
  const c = createDshClient({
    apiKey: entry.apiKey,
    baseURL: entry.baseUrl,
    apiMode: entry.apiMode || "auto",
    reasoningEffort: entry.reasoningEffort || "auto"
  });
  Object.defineProperty(c, "_nrozManagedClient", { value: true, enumerable: false });
  return c;
}

function getClientForProvider(providerName = null) {
  const cfg = ensureConfigLoaded();
  const clean = String(providerName || "").trim().toLowerCase();
  const isDefault = !clean || clean === "default";
  const cacheKey = isDefault ? "__default__" : clean;
  const entry = isDefault
    ? {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        apiMode: cfg.apiMode,
        reasoningEffort: cfg.reasoningEffort
      }
    : cfg.providers[clean] || {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        apiMode: cfg.apiMode,
        reasoningEffort: cfg.reasoningEffort
      };

  if (!entry.baseUrl || !entry.apiKey) return null;

  const sig = JSON.stringify([entry.baseUrl, entry.apiKey, entry.apiMode, entry.reasoningEffort]);
  const cached = providerClientCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.client;
  }
  const nextClient = buildManagedClient(entry);
  providerClientCache.set(cacheKey, { sig, client: nextClient });
  return nextClient;
}

function rebuildClients() {
  providerClientCache.clear();
  activeClient = cachedState && cachedState.baseUrl && cachedState.apiKey ? getClientForProvider("default") : null;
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
  if (cfg.baseUrl && cfg.apiKey) return true;
  return Object.values(cfg.providers || {}).some((p) => p?.baseUrl && p?.apiKey && p?.models?.length > 0);
}

function getAccountFingerprint() {
  const cfg = ensureConfigLoaded();
  const provCount = Object.keys(cfg.providers || {}).length;
  const suffix = provCount > 0 ? ` +${provCount}p` : "";
  if (cfg.baseUrl && cfg.apiKey) {
    return `${maskHostLabel(extractHostLabel(cfg.baseUrl))} (${maskApiKey(cfg.apiKey)})${suffix}`;
  }
  if (provCount > 0) return `Backup providers (${provCount})`;
  return null;
}

// ============================================================
// PARSER & RESOLVER TARGET (`model` default vs `provider:model`)
// ============================================================

function parseModelSpec(rawSpec, cfg = null) {
  const state = cfg || ensureConfigLoaded();
  const spec = String(rawSpec || "").trim();
  const providers = state?.providers || {};

  const colonIdx = spec.indexOf(":");
  if (colonIdx > 0) {
    const rawPrefix = spec.slice(0, colonIdx).trim();
    const rest = spec.slice(colonIdx + 1).trim();
    if (!rawPrefix.includes("/") && rest) {
      const normPrefix = normalizeProviderName(rawPrefix);
      if (normPrefix && providers[normPrefix]) {
        return {
          providerName: normPrefix,
          modelName: rest,
          isDefaultProvider: false,
          rawSpec: spec,
          canonicalSpec: `${normPrefix}:${rest}`
        };
      }
    }
  }

  return {
    providerName: "default",
    modelName: spec,
    isDefaultProvider: true,
    rawSpec: spec,
    canonicalSpec: spec ? `default:${spec}` : ""
  };
}

function resolveModelTarget(rawSpec, cfg = null) {
  const state = cfg || ensureConfigLoaded();
  const parsed = parseModelSpec(rawSpec, state);
  const entry =
    !parsed.isDefaultProvider && state?.providers?.[parsed.providerName]
      ? state.providers[parsed.providerName]
      : {
          baseUrl: state?.baseUrl || "",
          apiKey: state?.apiKey || "",
          apiMode: state?.apiMode || "auto",
          reasoningEffort: state?.reasoningEffort || "auto"
        };
  return {
    spec: parsed.rawSpec,
    canonicalSpec: parsed.canonicalSpec,
    healthKey: parsed.canonicalSpec || parsed.modelName,
    providerName: parsed.providerName,
    isDefaultProvider: parsed.isDefaultProvider,
    modelName: parsed.modelName,
    baseUrl: entry.baseUrl,
    apiKey: entry.apiKey,
    apiMode: entry.apiMode,
    reasoningEffort: entry.reasoningEffort
  };
}

function getClientForModel(rawSpec, fallbackClient = null) {
  const state = ensureConfigLoaded();
  const target = resolveModelTarget(rawSpec, state);
  if (fallbackClient && !fallbackClient._nrozManagedClient) {
    return { client: fallbackClient, target };
  }
  return { client: getClientForProvider(target.providerName), target };
}

function formatModelLabel(rawSpec, cfg = null) {
  const state = cfg || ensureConfigLoaded();
  const target = resolveModelTarget(rawSpec, state);
  if (!target.modelName) return "(belum diatur)";
  return target.isDefaultProvider ? target.modelName : `${target.providerName}:${target.modelName}`;
}

// ============================================================
// CIRCUIT BREAKER PER TARGET (`provider:model`) & PER PROVIDER
// ============================================================

const modelCooldownState = new Map(); // healthKey -> { failures, openUntil, openedCount }
const providerCooldownState = new Map(); // "default" | providerName -> { failures, openUntil, openedCount }
const MODEL_CB_THRESHOLD = Number(process.env.CIRCUIT_FAILURE_THRESHOLD) || 2;
const MODEL_CB_BASE_MS = Number(process.env.CIRCUIT_BASE_COOLDOWN_MS) || 30_000;
const MODEL_CB_MAX_MS = Number(process.env.CIRCUIT_MAX_COOLDOWN_MS) || 300_000;

function clearModelHealthState() {
  modelCooldownState.clear();
  providerCooldownState.clear();
}

function recordModelSuccess(spec) {
  if (!spec) return;
  const target = resolveModelTarget(spec);
  modelCooldownState.delete(target.healthKey);
  modelCooldownState.delete(String(spec).trim());
  providerCooldownState.delete(target.providerName);
}

function recordModelFailure(spec, err) {
  const raw = String(spec || "").trim();
  if (!raw) return;
  const target = resolveModelTarget(raw);
  const key = target.healthKey || raw;
  const st = modelCooldownState.get(key) || { failures: 0, openUntil: 0, openedCount: 0 };
  st.failures += 1;
  const status = Number(err?.status || err?.statusCode || 0);
  const msg = String(err?.message || err || "");
  if (status === 401 || status === 402 || status === 404 || st.failures >= MODEL_CB_THRESHOLD) {
    st.openedCount += 1;
    const retryAfter = Number(err?.retryAfterMs || 0);
    const exp = Math.min(MODEL_CB_MAX_MS, MODEL_CB_BASE_MS * Math.pow(2, st.openedCount - 1));
    st.openUntil = Date.now() + Math.max(retryAfter, exp);
  }
  modelCooldownState.set(key, st);

  const isProviderFatal =
    status === 401 ||
    status === 402 ||
    /ECONNREFUSED|ENOTFOUND|ERR_TLS|invalid api key|insufficient.*quota|insufficient.*balance/i.test(msg);
  if (isProviderFatal && target.providerName) {
    const pSt = providerCooldownState.get(target.providerName) || { failures: 0, openUntil: 0, openedCount: 0 };
    pSt.failures += 1;
    pSt.openedCount += 1;
    const exp = Math.min(MODEL_CB_MAX_MS, MODEL_CB_BASE_MS * Math.pow(2, pSt.openedCount - 1));
    pSt.openUntil = Date.now() + exp;
    providerCooldownState.set(target.providerName, pSt);
  }
}

function getTargetCooldownSec(spec) {
  const now = Date.now();
  const target = resolveModelTarget(spec);
  const mSt = modelCooldownState.get(target.healthKey) || modelCooldownState.get(spec);
  const pSt = providerCooldownState.get(target.providerName);
  const openUntil = Math.max(mSt?.openUntil || 0, pSt?.openUntil || 0);
  return openUntil > now ? Math.ceil((openUntil - now) / 1000) : 0;
}

function sortByModelHealth(specs) {
  const now = Date.now();
  const healthy = [];
  const cooling = [];
  for (const s of specs) {
    const target = resolveModelTarget(s);
    const mSt = modelCooldownState.get(target.healthKey) || modelCooldownState.get(s);
    const pSt = providerCooldownState.get(target.providerName);
    const openUntil = Math.max(mSt?.openUntil || 0, pSt?.openUntil || 0);
    if (openUntil > now) cooling.push({ s, until: openUntil });
    else healthy.push(s);
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...healthy, ...cooling.map((x) => x.s)];
}

function isTransientApiError(err) {
  if (!err || err.name === "AbortError") return false;
  if (err?.code === "STREAM_STALL" || err?.isTransient) return true;
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 408 || status === 409 || status === 425 || status === 429 || (status >= 500 && status <= 599)) return true;
  const msg = String(err?.message || err || "");
  return /timed?\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|rate limit|overloaded|Connect timeout|\b(502|503|504|520|522|524)\b/i.test(
    msg
  );
}

/**
 * Menyusun rantai prioritas model secara berurutan:
 *   1. Model Utama Default (`defaultModel`)
 *   2. Semua Fallback Default (`fallbackModels`)
 *   3. Provider Cadangan #1 -> semua model di `providers[p1].models`
 *   4. Provider Cadangan #2 -> semua model di `providers[p2].models`, dst.
 * Hanya menyertakan target yang provider-nya memiliki baseUrl & apiKey valid.
 */
function getModelChain(preferredModel = "") {
  const cfg = ensureConfigLoaded();
  const hasDefaultCreds = Boolean(cfg.baseUrl && cfg.apiKey);
  const primary = hasDefaultCreds ? String(cfg.defaultModel || "").trim() : "";
  const defaultFallbacks = hasDefaultCreds ? cfg.fallbackModels || [] : [];

  const providerFallbackSpecs = [];
  for (const [provName, provEntry] of Object.entries(cfg.providers || {})) {
    if (!provEntry?.baseUrl || !provEntry?.apiKey) continue;
    for (const m of provEntry.models || []) {
      providerFallbackSpecs.push(`${provName}:${m}`);
    }
  }

  const baseList = [];
  const seenCanon = new Set();
  for (const m of [primary, ...defaultFallbacks, ...providerFallbackSpecs]) {
    if (!m) continue;
    const canon = resolveModelTarget(m, cfg).canonicalSpec || m;
    if (!seenCanon.has(canon)) {
      seenCanon.add(canon);
      baseList.push(m);
    }
  }

  const pref = String(preferredModel || "").trim();
  let ordered = baseList;
  if (pref) {
    const prefTarget = resolveModelTarget(pref, cfg);
    const prefHasCreds = Boolean(prefTarget.baseUrl && prefTarget.apiKey);
    const prefCanon = prefTarget.canonicalSpec || pref;
    const idx = baseList.findIndex((item) => item === pref || resolveModelTarget(item, cfg).canonicalSpec === prefCanon);
    if (idx === -1 && prefHasCreds) ordered = [pref, ...baseList];
    else if (idx > 0) ordered = [...baseList.slice(idx), ...baseList.slice(0, idx)];
  }
  return sortByModelHealth(ordered);
}

function listProviders() {
  const cfg = ensureConfigLoaded();
  const now = Date.now();
  return Object.entries(cfg.providers || {}).map(([name, entry], idx) => {
    const provCb = providerCooldownState.get(name);
    const cooldownSec = provCb && provCb.openUntil > now ? Math.ceil((provCb.openUntil - now) / 1000) : 0;
    const rawHost = extractHostLabel(entry.baseUrl);
    return {
      order: idx + 1,
      name,
      host: maskHostLabel(rawHost),
      maskedBaseUrl: maskBaseUrl(entry.baseUrl),
      maskedKey: maskApiKey(entry.apiKey),
      hasKey: Boolean(entry.apiKey),
      apiMode: entry.apiMode || "auto",
      resolvedApiMode: resolveDshApiMode({
        baseUrl: entry.baseUrl,
        apiMode: entry.apiMode,
        model: entry.models?.[0] || cfg.defaultModel
      }),
      reasoningEffort: entry.reasoningEffort || "auto",
      models: [...(entry.models || [])],
      healthy: cooldownSec === 0,
      cooldownSec
    };
  });
}

function getApiStatus(includeAdmin = false) {
  const cfg = ensureConfigLoaded();
  const defaultConfigured = Boolean(cfg.baseUrl && cfg.apiKey);
  const providersList = listProviders();
  const configured = defaultConfigured || providersList.some((p) => p.hasKey && p.models.length > 0);
  const maskedHost = maskHostLabel(extractHostLabel(cfg.baseUrl));
  const maskedUrl = maskBaseUrl(cfg.baseUrl);
  const masked = maskApiKey(cfg.apiKey);
  const tKeys = parseTavilyKeys(cfg.tavilyApiKey);
  const maskedTavily = tKeys.length
    ? `${maskApiKey(tKeys[0])}${tKeys.length > 1 ? ` (+${tKeys.length - 1})` : ""}`
    : null;

  const chainSpecs = getModelChain(cfg.defaultModel);
  const chainPreview = chainSpecs.map((spec, idx) => {
    const t = resolveModelTarget(spec, cfg);
    const cd = getTargetCooldownSec(spec);
    return {
      order: idx + 1,
      spec,
      label: formatModelLabel(spec, cfg),
      provider: t.providerName,
      model: t.modelName,
      healthy: cd === 0,
      cooldownSec: cd
    };
  });

  const defCb = providerCooldownState.get("default");
  const defCooldownSec = defCb && defCb.openUntil > Date.now() ? Math.ceil((defCb.openUntil - Date.now()) / 1000) : 0;

  return {
    configured,
    defaultConfigured,
    loggedIn: configured,
    email: defaultConfigured
      ? `${maskedHost} · ${masked}${providersList.length ? ` (+${providersList.length} cadangan)` : ""}`
      : providersList.length
      ? `${providersList.length} provider cadangan aktif`
      : null,
    host: maskedHost || null,
    maskedBaseUrl: maskedUrl || null,
    maskedKey: masked || null,
    defaultModel: cfg.defaultModel || "",
    allowedModels: [...(cfg.allowedModels || [])],
    showAllModels: Boolean(cfg.showAllModels),
    apiMode: cfg.apiMode || "auto",
    resolvedApiMode: resolveDshApiMode({ baseUrl: cfg.baseUrl, apiMode: cfg.apiMode, model: cfg.defaultModel }),
    reasoningEffort: cfg.reasoningEffort || "auto",
    defaultHealthy: defCooldownSec === 0,
    defaultCooldownSec: defCooldownSec,
    fallbackModels: [...(cfg.fallbackModels || [])],
    providers: providersList,
    providerCount: providersList.length,
    chainPreview,
    anyCooling: chainPreview.some((c) => !c.healthy),
    tavilyConfigured: tKeys.length > 0,
    tavilyKeyCount: tKeys.length,
    maskedTavilyKey: maskedTavily,
    ...(includeAdmin ? { hasBackup: fs.existsSync(BACKUP_FILE) } : {})
  };
}

function backupCurrentConfig() {
  const cfg = ensureConfigLoaded();
  if (cfg.baseUrl || Object.keys(cfg.providers || {}).length > 0) {
    writeJsonAtomic(BACKUP_FILE, {
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      defaultModel: cfg.defaultModel,
      allowedModels: cfg.allowedModels,
      showAllModels: Boolean(cfg.showAllModels),
      apiMode: cfg.apiMode,
      reasoningEffort: cfg.reasoningEffort,
      tavilyApiKey: cfg.tavilyApiKey,
      fallbackModels: cfg.fallbackModels,
      providers: cfg.providers,
      updatedAt: cfg.updatedAt
    });
    try { fs.chmodSync(BACKUP_FILE, 0o600); } catch (_) {}
  }
}

function formatRawModelList(rawItems = []) {
  const seen = new Set();
  const out = [];
  for (const item of rawItems) {
    const id = String(item?.id || item?.name || "").trim();
    if (!id || seen.has(id)) continue;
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
  return out;
}

async function probeEndpointModels(baseUrl, apiKey) {
  let verifiedModelsCount = 0;
  let modelIds = [];
  let models = [];
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": dshUserAgent()
  };
  const res = await fetch(`${baseUrl}/models`, {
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
    return { authError: msg, verifiedModelsCount: 0, modelIds: [], models: [] };
  }
  if (!res.ok) {
    return { httpError: `Server /models membalas HTTP ${res.status}.`, verifiedModelsCount: 0, modelIds: [], models: [] };
  }
  const j = await res.json().catch(() => null);
  const rawList = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
  models = formatRawModelList(rawList);
  modelIds = models.map((m) => m.id);
  verifiedModelsCount = modelIds.length;
  return { authError: null, httpError: null, verifiedModelsCount, modelIds, models };
}

async function probeAvailableModels({ providerName = "", baseUrl = "", apiKey = "" } = {}) {
  const cur = ensureConfigLoaded();
  const cleanProv = providerName ? normalizeProviderName(providerName) : null;
  const saved = cleanProv ? (cur.providers?.[cleanProv] || {}) : cur;

  const targetUrl = String(baseUrl || "").trim() ? normalizeBaseUrl(baseUrl) : saved.baseUrl || "";
  const targetKey = String(apiKey || "").trim() ? String(apiKey).trim() : saved.apiKey || "";

  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return { ok: false, error: "Isi Base URL terlebih dahulu (diawali https:// atau http://)." };
  }
  if (!targetKey) {
    return { ok: false, error: "Isi API Key terlebih dahulu." };
  }

  try {
    const probe = await probeEndpointModels(targetUrl, targetKey);
    if (probe.authError) return { ok: false, error: probe.authError };
    if (probe.httpError) return { ok: false, error: probe.httpError };
    return {
      ok: true,
      host: maskHostLabel(extractHostLabel(targetUrl)),
      count: probe.models.length,
      models: probe.models
    };
  } catch (e) {
    return { ok: false, error: `Gagal mengambil daftar /models: ${e?.message || "koneksi gagal"}` };
  }
}

async function updateApiConfig({
  baseUrl,
  apiKey,
  defaultModel,
  allowedModels,
  showAllModels,
  apiMode,
  reasoningEffort,
  tavilyApiKey,
  clearTavilyKey,
  fallbackModels,
  verify = true
} = {}) {
  const cur = ensureConfigLoaded();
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

  const nextMode = apiMode !== undefined ? normalizeApiMode(apiMode) : cur.apiMode || "auto";
  const nextEffort = reasoningEffort !== undefined ? normalizeReasoningEffort(reasoningEffort) : cur.reasoningEffort || "auto";
  const nextDefaultModel = String(defaultModel !== undefined ? defaultModel : (cur.defaultModel || "")).trim();
  if (!nextDefaultModel) {
    return { ok: false, error: "Model Default wajib diisi (tidak dipilih otomatis demi mencegah biaya tak terduga)." };
  }
  const nextAllowedModels = allowedModels !== undefined ? parseFallbackModels(allowedModels) : [...(cur.allowedModels || [])];
  const nextShowAllModels = showAllModels !== undefined ? Boolean(showAllModels) : Boolean(cur.showAllModels);
  const nextFallbacks = fallbackModels !== undefined ? parseFallbackModels(fallbackModels) : [...(cur.fallbackModels || [])];

  let verifiedModelsCount = 0;
  if (verify) {
    try {
      const probe = await probeEndpointModels(nextBaseUrl, nextApiKey);
      if (probe.authError) return { ok: false, error: probe.authError };
      verifiedModelsCount = probe.verifiedModelsCount;
    } catch (_) {
      // Beberapa endpoint custom tidak menyediakan GET /models; tetap izinkan disimpan.
    }
  }

  backupCurrentConfig();
  resetRouteVerdicts();
  clearModelHealthState();

  cachedState = attachModelAlias({
    baseUrl: nextBaseUrl,
    apiKey: nextApiKey,
    defaultModel: nextDefaultModel,
    allowedModels: nextAllowedModels,
    showAllModels: nextShowAllModels,
    apiMode: nextMode,
    reasoningEffort: nextEffort,
    tavilyApiKey: nextTavilyKey,
    fallbackModels: nextFallbacks,
    providers: { ...(cur.providers || {}) },
    updatedAt: Date.now()
  });
  persistConfigState();
  rebuildClients();

  return {
    ok: true,
    verifiedModelsCount,
    status: getApiStatus(true)
  };
}

function updateFallbackModels(rawFallbacks) {
  const cur = ensureConfigLoaded();
  const nextFallbacks = parseFallbackModels(rawFallbacks);
  backupCurrentConfig();
  cachedState.fallbackModels = nextFallbacks;
  cachedState.updatedAt = Date.now();
  persistConfigState();
  return {
    ok: true,
    fallbackModels: nextFallbacks,
    status: getApiStatus(true)
  };
}

async function upsertBackupProvider(rawName, { baseUrl, apiKey, apiMode, reasoningEffort, models, verify = true } = {}) {
  const cur = ensureConfigLoaded();
  const name = normalizeProviderName(rawName);
  if (!name) {
    return {
      ok: false,
      error: "Nama provider tidak valid. Gunakan huruf kecil/angka/_/-, diawali huruf (maks 32 karakter, bukan 'default')."
    };
  }

  const existing = cur.providers[name] || {};
  const nextBaseUrl = baseUrl !== undefined && String(baseUrl).trim() ? normalizeBaseUrl(baseUrl) : existing.baseUrl || "";
  const nextApiKey = apiKey !== undefined && String(apiKey).trim() ? String(apiKey).trim() : existing.apiKey || "";
  const nextMode = apiMode !== undefined ? normalizeApiMode(apiMode) : existing.apiMode || "auto";
  const nextEffort = reasoningEffort !== undefined ? normalizeReasoningEffort(reasoningEffort) : existing.reasoningEffort || "auto";
  const nextModels = models !== undefined ? parseFallbackModels(models) : [...(existing.models || [])];

  if (!nextBaseUrl || !/^https?:\/\//i.test(nextBaseUrl)) {
    return { ok: false, error: `Base URL provider '${name}' tidak valid (wajib diawali https:// atau http://).` };
  }
  if (!nextApiKey) {
    return { ok: false, error: `API Key untuk provider '${name}' wajib diisi.` };
  }

  let verifiedModelsCount = 0;
  const finalModels = nextModels;
  if (verify && (baseUrl || apiKey)) {
    try {
      const probe = await probeEndpointModels(nextBaseUrl, nextApiKey);
      if (probe.authError) return { ok: false, error: `[${name}] ${probe.authError}` };
      verifiedModelsCount = probe.verifiedModelsCount;
    } catch (_) {}
  }

  backupCurrentConfig();
  resetRouteVerdicts();
  providerCooldownState.delete(name);

  cachedState.providers = {
    ...(cur.providers || {}),
    [name]: {
      baseUrl: nextBaseUrl,
      apiKey: nextApiKey,
      apiMode: nextMode,
      reasoningEffort: nextEffort,
      models: finalModels
    }
  };
  cachedState.updatedAt = Date.now();
  persistConfigState();
  rebuildClients();

  return {
    ok: true,
    name,
    verifiedModelsCount,
    status: getApiStatus(true)
  };
}

function removeBackupProvider(rawName) {
  const cur = ensureConfigLoaded();
  const name = normalizeProviderName(rawName);
  if (!name || !cur.providers[name]) {
    return { ok: false, error: `Provider '${rawName}' tidak ditemukan.` };
  }
  backupCurrentConfig();
  const nextProviders = { ...(cur.providers || {}) };
  delete nextProviders[name];
  cachedState.providers = nextProviders;
  cachedState.updatedAt = Date.now();
  providerCooldownState.delete(name);
  persistConfigState();
  rebuildClients();
  return { ok: true, removed: name, status: getApiStatus(true) };
}

function moveBackupProvider(rawName, targetPos) {
  const cur = ensureConfigLoaded();
  const name = normalizeProviderName(rawName);
  const keys = Object.keys(cur.providers || {});
  const fromIdx = name ? keys.indexOf(name) : -1;
  if (fromIdx === -1) {
    return { ok: false, error: `Provider '${rawName}' tidak ditemukan.` };
  }
  if (keys.length <= 1) {
    return { ok: true, name, fromOrder: 1, toOrder: 1, order: keys, status: getApiStatus(true) };
  }

  const posRaw = String(targetPos ?? "").trim().toLowerCase();
  let toIdx;
  if (posRaw === "top" || posRaw === "first" || posRaw === "atas") toIdx = 0;
  else if (posRaw === "bottom" || posRaw === "last" || posRaw === "bawah") toIdx = keys.length - 1;
  else if (posRaw === "up" || posRaw === "naik") toIdx = Math.max(0, fromIdx - 1);
  else if (posRaw === "down" || posRaw === "turun") toIdx = Math.min(keys.length - 1, fromIdx + 1);
  else {
    const num = Number(posRaw);
    if (!Number.isInteger(num) || num < 1 || num > keys.length) {
      return { ok: false, error: `Posisi harus angka 1..${keys.length} (atau top/bottom/up/down).` };
    }
    toIdx = num - 1;
  }

  const nextKeys = [...keys];
  const [picked] = nextKeys.splice(fromIdx, 1);
  nextKeys.splice(toIdx, 0, picked);

  const nextProviders = {};
  for (const k of nextKeys) nextProviders[k] = cur.providers[k];

  cachedState.providers = nextProviders;
  cachedState.updatedAt = Date.now();
  persistConfigState();
  return { ok: true, name, fromOrder: fromIdx + 1, toOrder: toIdx + 1, order: nextKeys, status: getApiStatus(true) };
}

function reorderBackupProviders(orderedNames = []) {
  const cur = ensureConfigLoaded();
  const keys = Object.keys(cur.providers || {});
  if (keys.length === 0) return { ok: false, error: "Belum ada provider cadangan yang terdaftar." };

  const seen = new Set();
  const front = [];
  for (const raw of orderedNames) {
    const clean = normalizeProviderName(raw);
    if (!clean || !cur.providers[clean]) return { ok: false, error: `Provider '${raw}' tidak ditemukan.` };
    if (!seen.has(clean)) {
      seen.add(clean);
      front.push(clean);
    }
  }
  if (front.length === 0) return { ok: false, error: "Berikan minimal 1 nama provider." };

  const nextKeys = [...front, ...keys.filter((k) => !seen.has(k))];
  const nextProviders = {};
  for (const k of nextKeys) nextProviders[k] = cur.providers[k];

  cachedState.providers = nextProviders;
  cachedState.updatedAt = Date.now();
  persistConfigState();
  return { ok: true, order: nextKeys, status: getApiStatus(true) };
}

// Alias kompatibilitas nroz (throw on error)
function upsertProvider(rawName, patch = {}) {
  const cur = ensureConfigLoaded();
  const name = normalizeProviderName(rawName);
  if (!name) throw new Error("Nama provider tidak valid.");
  const existing = cur.providers[name] || {};
  const merged = normalizeProviderEntry(patch, existing);
  if (!merged.baseUrl) throw new Error(`Base URL untuk provider '${name}' wajib diisi.`);
  cachedState.providers = { ...(cur.providers || {}), [name]: merged };
  cachedState.updatedAt = Date.now();
  persistConfigState();
  rebuildClients();
  return { name, provider: cachedState.providers[name] };
}

function setProviderFallbackModels(rawName, rawModels) {
  const cur = ensureConfigLoaded();
  const name = normalizeProviderName(rawName);
  if (!name || !cur.providers[name]) throw new Error(`Provider '${rawName}' tidak ditemukan.`);
  const models = parseFallbackModels(rawModels);
  return upsertProvider(name, { models });
}

function removeProvider(rawName) {
  const r = removeBackupProvider(rawName);
  if (!r.ok) throw new Error(r.error);
  return { removed: r.removed };
}

function moveProviderOrder(rawName, targetPos) {
  const r = moveBackupProvider(rawName, targetPos);
  if (!r.ok) throw new Error(r.error);
  return r;
}

function reorderProviders(orderedNames = []) {
  const r = reorderBackupProviders(orderedNames);
  if (!r.ok) throw new Error(r.error);
  return r;
}

function logoutApiConfig() {
  const cur = ensureConfigLoaded();
  const prevLabel = getAccountFingerprint() || maskHostLabel(extractHostLabel(cur.baseUrl)) || "API";
  backupCurrentConfig();
  resetRouteVerdicts();
  clearModelHealthState();

  cachedState = attachModelAlias({
    ...cur,
    apiKey: "",
    updatedAt: Date.now()
  });
  persistConfigState();
  rebuildClients();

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

function isApiModelAllowed(modelSpec) {
  const cfg = ensureConfigLoaded();
  const spec = String(modelSpec || "").trim();
  if (!spec) return false;
  const target = resolveModelTarget(spec, cfg);
  if (!target.isDefaultProvider) {
    const prov = cfg.providers?.[target.providerName];
    return Boolean(prov?.baseUrl && prov?.apiKey && Array.isArray(prov.models) && prov.models.includes(target.modelName));
  }
  if (!cfg.baseUrl || !cfg.apiKey) return false;
  if (cfg.showAllModels) return true;
  const allowed = new Set([cfg.defaultModel, ...(cfg.allowedModels || []), ...(cfg.fallbackModels || [])].filter(Boolean));
  return allowed.has(spec);
}

async function listApiModels() {
  const cfg = ensureConfigLoaded();
  const seen = new Set();
  const out = [];

  if (cfg.baseUrl && cfg.apiKey) {
    if (cfg.showAllModels) {
      try {
        const probe = await probeEndpointModels(cfg.baseUrl, cfg.apiKey);
        if (probe.authError || probe.httpError) throw new Error(probe.authError || probe.httpError);
        for (const item of probe.models) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          out.push(item);
        }
      } catch (_) {
        // Fallback ke daftar lokal (defaultModel + allowedModels) bila /models gagal
      }

      if (cfg.defaultModel) {
        const idx = out.findIndex((m) => m.id === cfg.defaultModel);
        if (idx > 0) {
          const [picked] = out.splice(idx, 1);
          out.unshift(picked);
        } else if (idx === -1) {
          seen.add(cfg.defaultModel);
          out.unshift({
            id: cfg.defaultModel,
            name: prettifyModelName(cfg.defaultModel),
            badge: formatOwnerBadge("", cfg.defaultModel),
            desc: `${cfg.defaultModel} (Default)`
          });
        }
      }

      for (const m of cfg.allowedModels || []) {
        if (!seen.has(m)) {
          seen.add(m);
          out.push({
            id: m,
            name: prettifyModelName(m),
            badge: formatOwnerBadge("", m),
            desc: `${m} (Diizinkan)`
          });
        }
      }
    } else {
      // Mode Whitelist Ketat (default): HANYA tampilkan Model Default + Daftar Model Utama yang didaftarkan!
      if (cfg.defaultModel) {
        seen.add(cfg.defaultModel);
        out.push({
          id: cfg.defaultModel,
          name: prettifyModelName(cfg.defaultModel),
          badge: formatOwnerBadge("", cfg.defaultModel),
          desc: `${cfg.defaultModel} (Default)`
        });
      }
      for (const m of cfg.allowedModels || []) {
        if (!m || seen.has(m)) continue;
        seen.add(m);
        out.push({
          id: m,
          name: prettifyModelName(m),
          badge: formatOwnerBadge("", m),
          desc: `${m} (Diizinkan)`
        });
      }
    }
  }

  // Sertakan juga model milik Provider Cadangan (format `provider:model`) agar bisa dipilih manual
  for (const [provName, provEntry] of Object.entries(cfg.providers || {})) {
    if (!provEntry?.baseUrl || !provEntry?.apiKey) continue;
    const maskedHost = maskHostLabel(extractHostLabel(provEntry.baseUrl));
    for (const m of provEntry.models || []) {
      const spec = `${provName}:${m}`;
      if (seen.has(spec)) continue;
      seen.add(spec);
      out.push({
        id: spec,
        name: prettifyModelName(m),
        badge: provName,
        desc: `Cadangan ${provName} (${maskedHost}) · ${m}`
      });
    }
  }

  if (out.length === 0 && cfg.defaultModel) {
    out.push({
      id: cfg.defaultModel,
      name: prettifyModelName(cfg.defaultModel),
      badge: "API",
      desc: "Konfigurasi API belum aktif"
    });
  }

  return out;
}

async function getApiQuota() {
  const cfg = ensureConfigLoaded();
  if (!cfg.baseUrl || !cfg.apiKey) return null;

  const rawHost = extractHostLabel(cfg.baseUrl);
  const host = maskHostLabel(rawHost);
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
    Accept: "application/json",
    "User-Agent": dshUserAgent()
  };

  let origin = "";
  try {
    origin = new URL(cfg.baseUrl).origin;
  } catch (_) {}

  // 1. Endpoint standar gateway modern (`/v1/usage` atau `{baseUrl}/usage`)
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

  // 2. OpenRouter (`/api/v1/key`)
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

  // 3. NewAPI / OneAPI kompatibel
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

  return {
    supported: false,
    host,
    planName: host || "Custom API",
    unit: "USD",
    note: `Gateway ${host} aktif (tidak mengekspos endpoint saldo /v1/usage).`
  };
}

/**
 * Memanggil client.chat.completions.create dengan Exponential Backoff Auto-Retry
 * serta kaskade lintas-provider: Default -> Fallback Default -> Provider #1 -> Provider #2 -> ...
 */
async function createChatCompletionWithRetry(
  passedClient,
  params,
  { maxAttempts = 3, baseDelayMs = 1500, label = "API", reqOpts = {} } = {}
) {
  let lastErr;
  const hasReqOpts = reqOpts && Object.keys(reqOpts).length > 0;

  const chain = getModelChain(params.model);
  if (chain.length === 0 && params.model) chain.push(params.model);

  for (let mIdx = 0; mIdx < chain.length; mIdx++) {
    const candidateSpec = chain[mIdx];
    const { client: candidateClient, target } = getClientForModel(candidateSpec, passedClient);
    if (!candidateClient) continue;
    const attemptsForModel = mIdx === 0 ? maxAttempts : Math.min(2, maxAttempts);
    const invoke = (callParams) =>
      hasReqOpts
        ? candidateClient.chat.completions.create(callParams, reqOpts)
        : candidateClient.chat.completions.create(callParams);

    if (mIdx > 0) {
      console.warn(
        `[${label} Fallback ${mIdx}/${chain.length - 1}] Beralih ke '${formatModelLabel(candidateSpec)}' (sebelumnya gagal: ${lastErr?.message})...`
      );
    }

    for (let attempt = 1; attempt <= attemptsForModel; attempt++) {
      if (reqOpts?.signal?.aborted) {
        const abortErr =
          reqOpts.signal.reason instanceof Error
            ? reqOpts.signal.reason
            : Object.assign(new Error("Request aborted"), { name: "AbortError" });
        throw abortErr;
      }
      try {
        const res = await invoke({ ...params, model: target.modelName });
        recordModelSuccess(candidateSpec);
        if (res && typeof res === "object") {
          res._usedModel = candidateSpec;
          res._usedProvider = target.providerName;
        }
        return res;
      } catch (err) {
        if (reqOpts?.signal?.aborted || err?.name === "AbortError") throw err;
        lastErr = err;
        if (attempt < attemptsForModel && isTransientApiError(err)) {
          const retryHeaderWait = Number(err?.retryAfterMs || 0);
          const waitMs = Math.min(retryHeaderWait > 0 ? retryHeaderWait : baseDelayMs * Math.pow(2, attempt - 1), 12_000);
          console.warn(
            `[${label} Retry ${formatModelLabel(candidateSpec)}] Percobaan ${attempt}/${attemptsForModel} gagal (${err.message}); ulang dalam ${waitMs}ms...`
          );
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        recordModelFailure(candidateSpec, err);
        break;
      }
    }
  }

  throw lastErr || new Error("Tidak ada provider/model API yang aktif.");
}

module.exports = {
  CONFIG_FILE,
  BACKUP_FILE,
  DEFAULT_API_MODEL: SEED_DEFAULTS.defaultModel,
  VALID_API_MODES,
  VALID_EFFORTS,
  PROVIDER_NAME_RE,
  normalizeApiMode,
  normalizeReasoningEffort,
  normalizeProviderName,
  normalizeProviderEntry,
  parseFallbackModels,
  parseProvidersMap,
  maskApiKey,
  maskHostLabel,
  maskBaseUrl,
  extractHostLabel,
  normalizeBaseUrl,
  parseModelSpec,
  resolveModelTarget,
  formatModelLabel,
  getConfig,
  getClient,
  getClientForProvider,
  getClientForModel,
  getTavilyKeys,
  rotateTavilyKey,
  isConfigured,
  getAccountFingerprint,
  getApiStatus,
  listProviders,
  updateApiConfig,
  updateFallbackModels,
  upsertBackupProvider,
  removeBackupProvider,
  moveBackupProvider,
  reorderBackupProviders,
  upsertProvider,
  setProviderFallbackModels,
  removeProvider,
  moveProviderOrder,
  reorderProviders,
  logoutApiConfig,
  listApiModels,
  isApiModelAllowed,
  probeAvailableModels,
  getApiQuota,
  getModelChain,
  isTransientApiError,
  isRetryableError: isTransientApiError,
  recordModelSuccess,
  recordModelFailure,
  clearModelHealthState,
  createChatCompletionWithRetry
};
