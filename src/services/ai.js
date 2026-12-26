// services/ai.js — frontend ↔ backend (logic agybot di server/agy.js)
const BASE = import.meta.env?.VITE_API_BASE || '';

// ---------- auth ----------
// Server mengembalikan 401 kalau cookie token belum ada / salah → App menampilkan layar token.
export const AUTH_EVENT = 'antigpt:auth-required';
function checkAuth(r) {
  if (r.status === 401) {
    window.dispatchEvent(new Event(AUTH_EVENT));
    const err = new Error('Butuh token akses');
    err.status = 401;
    throw err;
  }
}

async function jfetch(url, opts = {}) {
  const r = await fetch(BASE + url, {
    credentials: 'include',
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  checkAuth(r);
  if (!r.ok) {
    const err = new Error(`HTTP ${r.status}`);
    err.status = r.status;
    try { err.body = await r.json(); } catch {}
    throw err;
  }
  return r.json();
}
const post = (url, body) => jfetch(url, { method: 'POST', body: JSON.stringify(body || {}) });

export const authCheck = () => jfetch('/api/auth');
export async function authLogin(token) {
  try { return await post('/api/auth', { token }); }
  catch (e) { return { ok: false, error: e.body?.error || e.message }; }
}
export const authLogout = () => post('/api/auth/logout');
export async function adminLogin(token) {
  try { return await post('/api/admin/auth', { token }); }
  catch (e) { return { ok: false, error: e.body?.error || e.message }; }
}
export const adminLogout = () => post('/api/admin/logout');

export const apiStatus = () => jfetch('/api/status');
export const getModels = ({ provider = 'agy', refresh = false } = {}) =>
  jfetch(`/api/models?provider=${encodeURIComponent(provider)}${refresh ? '&refresh=1' : ''}`);
export const getQuota = ({ provider = 'agy', refresh = false } = {}) =>
  jfetch(`/api/quota?provider=${encodeURIComponent(provider)}${refresh ? '&refresh=1' : ''}`);
export const chatFileUrl = (chatId, filename) => `${BASE}/api/chats/${encodeURIComponent(chatId)}/files/${encodeURIComponent(filename)}`;
export const chatMediaUrl = (chatId, filename) => `${BASE}/api/chats/${encodeURIComponent(chatId)}/media/${encodeURIComponent(filename)}`;
export const chatImageUrl = (chatId, filename) => `${BASE}/api/chats/${encodeURIComponent(chatId)}/images/${encodeURIComponent(filename)}`;
export const getChatFilePreview = (chatId, filename) =>
  jfetch(`/api/chats/${encodeURIComponent(chatId)}/preview/${encodeURIComponent(filename)}`);

export const loginStart = () => post('/api/login');
export const loginStatus = () => jfetch('/api/login/status');
export const loginCode = (code) => post('/api/login/code', { code });
export const loginCancel = () => post('/api/login/cancel');
export const logout = () => post('/api/logout');

export const kiroLoginStart = () => post('/api/kiro/login');
export const kiroLoginStatus = () => jfetch('/api/kiro/login/status');
export const kiroLoginCancel = () => post('/api/kiro/login/cancel');
export const kiroLogout = () => post('/api/kiro/logout');

function clearApiClientCaches() {
  try {
    sessionStorage.removeItem('models_cache_api_v1');
    sessionStorage.removeItem('quota_cache_api_v1');
  } catch {}
}
export async function customApiSaveConfig(payload) {
  const r = await post('/api/custom-api/config', payload);
  clearApiClientCaches();
  return r;
}
export const customApiProbeModels = (payload) => post('/api/custom-api/probe-models', payload);
export async function customApiSaveFallbacks(fallbackModels) {
  const r = await post('/api/custom-api/fallbacks', { fallbackModels });
  clearApiClientCaches();
  return r;
}
export async function customApiUpsertProvider(payload) {
  const r = await post('/api/custom-api/providers', payload);
  clearApiClientCaches();
  return r;
}
export async function customApiDeleteProvider(name) {
  const r = await jfetch(`/api/custom-api/providers/${encodeURIComponent(name)}`, { method: 'DELETE' });
  clearApiClientCaches();
  return r;
}
export async function customApiReorderProvider(name, targetPos) {
  const r = await post('/api/custom-api/providers/reorder', { name, targetPos });
  clearApiClientCaches();
  return r;
}
export async function customApiResetHealth() {
  return post('/api/custom-api/health/reset');
}
export async function customApiLogout() {
  const r = await post('/api/custom-api/logout');
  clearApiClientCaches();
  return r;
}
export const resetChat = (chatId) => post('/api/chat/reset', { chatId });
export const stopChat = (chatId) => post('/api/chat/stop', { chatId });
export const prewarmChat = ({ chatId, provider = 'agy', model = '', isDraft = false }) =>
  post('/api/chat/prewarm', { chatId, provider, model, isDraft }).catch(() => null);
export const answerQuestion = ({ chatId, questionId, answers, skip = false }) =>
  post('/api/chat/answer', { chatId, questionId, answers, skip });
export const deleteChatOnServer = (chatId) =>
  jfetch(`/api/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });

// ---------- admin chats (hanya untuk pemegang ADMIN_TOKEN) ----------
export const getAdminChats = () => jfetch('/api/admin/chats');
export const getAdminChat = (chatId) => jfetch(`/api/admin/chats/${encodeURIComponent(chatId)}`);
export const updateAdminChat = (chatId, patch) =>
  jfetch(`/api/admin/chats/${encodeURIComponent(chatId)}`, { method: 'PATCH', body: JSON.stringify(patch || {}) });
export const sleepAdminChat = (chatId) => post(`/api/admin/chats/${encodeURIComponent(chatId)}/sleep`);
export const updateModelLocks = ({ provider = 'agy', action, modelId, allModelIds }) =>
  post('/api/admin/models/locks', { provider, action, modelId, allModelIds });
export const getLibraryItems = ({ scope, chats, allServer = false }) =>
  post('/api/library', { scope, chats, allServer });

const normalizeProv = (p) => (p === 'kiro' ? 'kiro' : p === 'api' ? 'api' : 'agy');

// ---------- daftar model (cache sessionStorage, 10 menit, per provider & akun) ----------
const MODELS_TTL = 10 * 60 * 1000;
const modelsKeyFor = (provider = 'agy') => {
  const p = normalizeProv(provider);
  return p === 'kiro' ? 'models_cache_kiro_v1' : p === 'api' ? 'models_cache_api_v1' : 'models_cache_v1';
};

export function cachedModels(provider = 'agy') {
  try { return JSON.parse(sessionStorage.getItem(modelsKeyFor(provider)) || 'null'); } catch { return null; }
}

const modelsPendingMap = new Map(); // provider -> { promise, forced }

export async function loadModels({ provider = 'agy', email, force = false } = {}) {
  const prov = normalizeProv(provider);
  const c = cachedModels(prov);
  const fresh = c?.list?.length && Date.now() - c.at < MODELS_TTL && (email === undefined || c.email === email);
  if (fresh && !force) return c.list;

  const curPending = modelsPendingMap.get(prov);
  if (!curPending || (force && !curPending.forced)) {
    const p = getModels({ provider: prov, refresh: !!force })
      .then((r) => {
        const list = (r.models || []).map((m) => ({
          id: m.id,
          name: m.name,
          desc: m.desc || m.id,
          locked: !!m.locked,
          ...(m.badge ? { badge: m.badge } : {}),
        }));
        if (list.length) {
          try { sessionStorage.setItem(modelsKeyFor(prov), JSON.stringify({ email: r.email ?? null, at: Date.now(), list })); } catch {}
        }
        return list.length ? list : (c?.list || []);
      })
      .finally(() => {
        if (modelsPendingMap.get(prov)?.promise === p) modelsPendingMap.delete(prov);
      });
    modelsPendingMap.set(prov, { promise: p, forced: !!force });
  }
  return modelsPendingMap.get(prov).promise;
}

// ---------- kuota (cache sessionStorage per provider untuk tampilan awal sambil auto-refresh realtime) ----------
const quotaKeyFor = (provider = 'agy') => {
  const p = normalizeProv(provider);
  return p === 'kiro' ? 'quota_cache_kiro_v1' : p === 'api' ? 'quota_cache_api_v1' : 'quota_cache_v1';
};

export function cachedQuota(email, provider = 'agy') {
  try {
    const prov = normalizeProv(provider);
    const c = JSON.parse(sessionStorage.getItem(quotaKeyFor(prov)) || 'null');
    if (!c) return null;
    if (prov === 'kiro') {
      if (!c.usage || !Array.isArray(c.usage.usageBreakdowns)) return null;
    } else if (prov === 'api') {
      if (!c.usage || typeof c.usage !== 'object') return null;
    } else if (!Array.isArray(c.groups)) {
      return null;
    }
    if (email !== undefined && c.email !== email) return null;
    return c;
  } catch { return null; }
}

const quotaPendingMap = new Map(); // provider -> { email, promise }
export const isQuotaPending = (provider = 'agy') => quotaPendingMap.has(normalizeProv(provider));

export async function loadQuota({ provider = 'agy', email, refresh = true } = {}) {
  const prov = normalizeProv(provider);
  const cur = quotaPendingMap.get(prov);
  if (!cur || cur.email !== email) {
    const p = getQuota({ provider: prov, refresh })
      .then((r) => {
        if (r.needLogin) {
          try { sessionStorage.removeItem(quotaKeyFor(prov)); } catch {}
          return r;
        }
        if (prov === 'kiro') {
          if (r.ok && r.usage && Array.isArray(r.usage.usageBreakdowns)) {
            const entry = { email: r.email ?? email ?? null, at: r.at || Date.now(), usage: r.usage };
            try { sessionStorage.setItem(quotaKeyFor('kiro'), JSON.stringify(entry)); } catch {}
            return { ...r, at: entry.at };
          }
          return r;
        }
        if (prov === 'api') {
          if (r.ok && r.usage && typeof r.usage === 'object') {
            const entry = { email: r.email ?? email ?? null, at: r.at || Date.now(), usage: r.usage };
            try { sessionStorage.setItem(quotaKeyFor('api'), JSON.stringify(entry)); } catch {}
            return { ...r, at: entry.at };
          }
          return r;
        }
        if (r.ok && Array.isArray(r.groups)) {
          const entry = { email: r.email ?? email ?? null, at: r.at || Date.now(), groups: r.groups };
          try { sessionStorage.setItem(quotaKeyFor('agy'), JSON.stringify(entry)); } catch {}
          return { ...r, at: entry.at };
        }
        return r;
      })
      .finally(() => {
        if (quotaPendingMap.get(prov)?.promise === p) quotaPendingMap.delete(prov);
      });
    quotaPendingMap.set(prov, { email, promise: p });
  }
  return quotaPendingMap.get(prov).promise;
}

// ---------- streaming chat (NDJSON) ----------
// event: {type:'queued'|'start'|'step'|'thought'|'delta'|'question'|'question_done'|'done'|'none'|'ping', seq?, ...}
// Mengembalikan { done, none }. Kalau stream putus di tengah jalan → { done: null } (bukan throw),
// supaya pemanggil bisa menyambung ulang. fetch yang gagal total / AbortError tetap di-throw.
async function readNdjson(r, onEvent) {
  checkAuth(r);
  if (!r.ok || !r.body) {
    let msg = r.status === 413
      ? 'Ukuran file melebihi batas upload server.'
      : `HTTP ${r.status}`;
    try {
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const j = await r.json();
        if (j?.error) msg = j.error;
      }
    } catch {}
    throw new Error(msg);
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '', done = null, none = false, alive = false;
  const handle = (line) => {
    line = line.trim();
    if (!line) return;
    let ev; try { ev = JSON.parse(line); } catch { return; }
    alive = true;
    if (ev.type === 'ping') return;
    if (ev.type === 'none') { none = true; return; }
    if (ev.type === 'done') done = ev;
    onEvent?.(ev);
  };
  try {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    }
    if (buf) handle(buf);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    // koneksi putus di tengah stream → biar pemanggil reconnect
  }
  return { done, none, alive };
}

// Mulai job baru di server
export async function startChatStream({ chatId, provider = 'agy', model, text, files = [], signal }, onEvent) {
  const body = new FormData();
  body.append('chatId', chatId || 'default');
  body.append('provider', provider || 'agy');
  body.append('model', model || '');
  body.append('text', text || '');
  files.forEach((item) => {
    if (item?.file) body.append('files', item.file, item.name || item.file.name);
  });
  const r = await fetch(BASE + '/api/chat/stream', { method: 'POST', body, signal, credentials: 'include' });
  return readNdjson(r, onEvent);
}

// Sambung ulang ke job yang sedang berjalan (setelah refresh / koneksi putus)
export async function resumeChatStream({ chatId, since = 0, signal }, onEvent) {
  const q = `chatId=${encodeURIComponent(chatId)}&since=${since}`;
  const r = await fetch(`${BASE}/api/chat/stream?${q}`, { signal, credentials: 'include' });
  return readNdjson(r, onEvent);
}

// Ubah event `done` jadi teks jawaban final
export function formatDone(done) {
  if (done.needLogin && !done.ok) {
    if (done.provider === 'kiro') {
      throw new Error('🔑 Belum login ke akun Kiro CLI. Tap avatar di kiri bawah → Login dengan Builder ID.');
    }
    if (done.provider === 'api') {
      throw new Error('🔑 Konfigurasi API belum diatur atau API Key ditolak. Tap avatar di kiri bawah → bagian API.');
    }
    throw new Error('🔑 Belum login ke akun AI. Tap avatar di kiri bawah → Login dengan Google.');
  }
  let out = done.answer || '(tidak ada jawaban)';
  if (!done.ok && done.answer && !done.timedOut) out = '❌ ' + out;
  if (done.limit) {
    out += `\n\n🚨 **Limit terdeteksi (${done.limit.label})**` +
      (done.limit.resetIn ? ` — reset dalam **${done.limit.resetIn}**` : '') +
      '. Tunggu reset atau login ke akun lain.';
  }
  return { text: out, durationSec: done.durationSec, usage: done.usage };
}

// Kirim pesan ke agy (non-stream). chatId = id chat web (1 chat = 1 sesi/folder agy, seperti topic di bot)
export async function sendToAI({ chatId, model, messages, text }) {
  const last = [...(messages || [])].reverse().find((m) => m.role === 'user');
  const prompt = text || last?.content || '';
  const r = await post('/api/chat', { chatId, text: prompt, model });
  if (r.needLogin && !r.ok) throw new Error('🔑 Belum login ke akun AI. Tap avatar di kiri bawah → Login dengan Google.');
  let out = r.answer || r.error || '(tidak ada jawaban)';
  if (!r.ok && r.answer) out = '❌ ' + out;
  if (r.limit) {
    out += `\n\n🚨 **Limit terdeteksi (${r.limit.label})**` +
      (r.limit.resetIn ? ` — reset dalam **${r.limit.resetIn}**` : '') +
      '. Tunggu reset atau login ke akun lain.';
  }
  return out;
}
