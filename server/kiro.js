// kiro.js — Modul provider terpisah khusus Kiro CLI (`kiro-cli` v3 / ACP stream-json).
// Dirancang 100% terpisah dari agy.js supaya logika Antigravity yang sudah stabil tidak tersentuh.
//
// Fitur yang ditangani modul ini:
//   1. Status akun & cache `whoami` cepat berbasis mtime `data.sqlite3`
//   2. Login / Ganti Akun (AWS Builder ID Device Flow) dengan backup-restore otomatis + Logout
//   3. Daftar model realtime (`kiro-cli chat --list-models -f json`) lengkap badge tarif Credit
//   4. Eksekusi chat streaming di dalam Docker sandbox (`--v3 --output-format stream-json`)
//   5. Hapus sesi Kiro (`--delete-session`) & parser transkrip Kiro untuk Admin / Artefak / Droply

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  spawnInSandbox, killKiro,
  KIRO_BIN_HOST, KIRO_BIN_IN_SANDBOX, KIRO_STATE_DIR, KIRO_DATA_DIR,
} from './sandboxManager.js';
import { PROMPT_IDLE_MIN, PROMPT_MAX_MIN } from './agy.js';
import { parseUserRequest } from './transcriptParser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_KIRO_MODEL = 'auto';
const KIRO_DB_FILE = path.join(KIRO_DATA_DIR, 'data.sqlite3');
const KIRO_SESSIONS_ROOT = path.join(KIRO_STATE_DIR, 'sessions');
const KIRO_BACKUP_DIR = path.join(__dirname, 'auth-backup', 'kiro');
const MAX_RAW_OUT = 256 * 1024;
const MAX_TOOL_OUTPUT = 1500;
const KEEP_TOOL_OUTPUT_TAIL = 25;

const stripAnsi = (s) =>
  String(s || '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\r/g, '\n');

const execHostKiro = (args, timeout = 20_000) =>
  new Promise((resolve) => {
    if (!fs.existsSync(KIRO_BIN_HOST)) {
      resolve({ ok: false, stdout: '', stderr: 'kiro-cli tidak ditemukan di host' });
      return;
    }
    execFile(
      KIRO_BIN_HOST,
      args,
      { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({
        ok: !err,
        stdout: stdout || '',
        stderr: stderr || '',
        error: err ? err.message : null,
      }),
    );
  });

// ---------- 1. Status Akun & Whoami (Cache berbasis mtime data.sqlite3) ----------
let whoamiCache = { dbKey: '', email: null, authMethod: null, pending: null };

function currentDbKey() {
  try {
    const st = fs.statSync(KIRO_DB_FILE);
    if (!st.isFile() || st.size <= 0) return '';
    return `${st.size}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return '';
  }
}

function parseWhoamiOutput(raw) {
  const clean = stripAnsi(raw);
  if (/not logged in/i.test(clean)) return { email: null, authMethod: null };
  const emailMatch = /Email:\s*(\S+)/i.exec(clean);
  const methodMatch = /Logged in with\s+([^\n]+)/i.exec(clean);
  const email = emailMatch ? emailMatch[1].trim() : null;
  const authMethod = methodMatch ? methodMatch[1].trim() : (email ? 'Builder ID' : null);
  if (!email && methodMatch) {
    return { email: methodMatch[1].trim(), authMethod: methodMatch[1].trim() };
  }
  return { email, authMethod };
}

export async function refreshKiroWhoami(force = false) {
  if (!fs.existsSync(KIRO_BIN_HOST)) {
    whoamiCache = { dbKey: '', email: null, authMethod: null, pending: null };
    return whoamiCache;
  }
  const dbKey = currentDbKey();
  if (!dbKey) {
    whoamiCache = { dbKey: '', email: null, authMethod: null, pending: null };
    return whoamiCache;
  }
  if (!force && whoamiCache.dbKey === dbKey && !whoamiCache.pending) {
    return whoamiCache;
  }
  if (!whoamiCache.pending || force) {
    const targetKey = dbKey;
    const p = execHostKiro(['whoami'], 12_000)
      .then((r) => {
        const parsed = parseWhoamiOutput(`${r.stdout}\n${r.stderr}`);
        whoamiCache = {
          dbKey: currentDbKey() || targetKey,
          email: parsed.email,
          authMethod: parsed.authMethod,
          pending: null,
        };
        return whoamiCache;
      })
      .catch(() => {
        whoamiCache.pending = null;
        return whoamiCache;
      });
    whoamiCache.pending = p;
  }
  return whoamiCache.pending;
}

// Pre-warm saat server menyala agar /api/status pertama langsung instan
refreshKiroWhoami().catch(() => {});

export async function getKiroStatus(includeLogin = false) {
  const installed = fs.existsSync(KIRO_BIN_HOST);
  if (!installed) {
    return { installed: false, loggedIn: false, email: null, authMethod: null, login: null };
  }
  // Jika login sedang berlangsung, jangan panggil whoami berulang-ulang sebelum proses login selesai
  const info = kiroLoginState ? whoamiCache : await refreshKiroWhoami(false);
  return {
    installed: true,
    loggedIn: !!info.email,
    email: info.email || null,
    authMethod: info.authMethod || null,
    login: includeLogin ? getKiroLoginState() : null,
  };
}

// Pastikan root warning Kiro dimatikan sekali saja agar log stream-json bersih
execHostKiro(['settings', 'app.warnOnElevatedPrivileges', 'false'], 8000).catch(() => {});

// ---------- 2. Login / Ganti Akun (Builder ID Device Flow) & Logout ----------
let kiroLoginState = null; // { proc, timeout, status, url, code, started, hadBackup, prevEmail }
let lastKiroLoginResult = null;

export const getKiroLoginState = () =>
  kiroLoginState && {
    status: kiroLoginState.status,
    url: kiroLoginState.url,
    code: kiroLoginState.code,
  };

export const getLastKiroLoginResult = () => lastKiroLoginResult;

function backupKiroAuth() {
  try {
    fs.rmSync(KIRO_BACKUP_DIR, { recursive: true, force: true });
    fs.mkdirSync(KIRO_BACKUP_DIR, { recursive: true });
    let copied = false;
    for (const suffix of ['', '-wal', '-shm']) {
      const src = KIRO_DB_FILE + suffix;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(KIRO_BACKUP_DIR, 'data.sqlite3' + suffix));
        copied = true;
      }
    }
    return copied;
  } catch {
    return false;
  }
}

function restoreKiroAuth() {
  try {
    const bakMain = path.join(KIRO_BACKUP_DIR, 'data.sqlite3');
    if (!fs.existsSync(bakMain)) return false;
    fs.mkdirSync(KIRO_DATA_DIR, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) {
      const bak = path.join(KIRO_BACKUP_DIR, 'data.sqlite3' + suffix);
      const dst = KIRO_DB_FILE + suffix;
      if (fs.existsSync(bak)) fs.copyFileSync(bak, dst);
      else { try { fs.unlinkSync(dst); } catch {} }
    }
    return true;
  } catch {
    return false;
  }
}

function clearKiroBackup() {
  try { fs.rmSync(KIRO_BACKUP_DIR, { recursive: true, force: true }); } catch {}
}

function extractKiroDevicePrompt(buf) {
  const clean = stripAnsi(buf);
  const codeMatch = /Code:\s*([A-Z0-9]{3,10}-[A-Z0-9]{3,10})/i.exec(clean);
  const urlMatch = /(https:\/\/\S+)/i.exec(clean);
  return {
    code: codeMatch ? codeMatch[1].trim() : null,
    url: urlMatch ? urlMatch[1].trim() : null,
  };
}

export async function startKiroLogin() {
  if (!fs.existsSync(KIRO_BIN_HOST)) {
    return { ok: false, error: 'Binary kiro-cli belum terpasang di server.' };
  }
  if (kiroLoginState) {
    return { ok: false, error: 'Masih ada proses login Kiro yang sedang berjalan.', ...getKiroLoginState() };
  }

  const prev = await refreshKiroWhoami(false);
  const prevEmail = prev.email || null;
  const hadBackup = prevEmail ? backupKiroAuth() : false;

  // Jika sedang login akun lama (Ganti Akun), logout dulu agar kiro-cli membuka device flow baru.
  // Kalau nanti dibatalkan / gagal, backup data.sqlite3 otomatis dipulihkan!
  if (prevEmail) {
    await execHostKiro(['logout'], 10_000);
    whoamiCache = { dbKey: '', email: null, authMethod: null, pending: null };
  }

  let proc;
  try {
    proc = spawn(KIRO_BIN_HOST, ['login', '--license', 'free', '--use-device-flow'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    if (hadBackup) {
      restoreKiroAuth();
      await refreshKiroWhoami(true);
    }
    return { ok: false, error: `Gagal menjalankan kiro-cli login: ${e.message}` };
  }

  const st = {
    proc,
    timeout: null,
    urlTimeout: null,
    status: 'preparing',
    url: null,
    code: null,
    started: Date.now(),
    hadBackup,
    prevEmail,
    settled: false,
  };
  kiroLoginState = st;
  lastKiroLoginResult = null;

  let out = '';
  const onChunk = (d) => {
    out += d.toString();
    if (out.length > 32_768) out = out.slice(-32_768);
    if (!st.url || !st.code) {
      const ex = extractKiroDevicePrompt(out);
      if (ex.code) st.code = ex.code;
      if (ex.url) {
        st.url = ex.url;
        st.status = 'waiting';
      }
    }
  };
  proc.stdout.on('data', onChunk);
  proc.stderr.on('data', onChunk);

  const finalize = async (outcome) => {
    if (st.settled) return;
    st.settled = true;
    if (st.timeout) clearTimeout(st.timeout);
    if (st.urlTimeout) clearTimeout(st.urlTimeout);
    try { proc.kill('SIGKILL'); } catch {}
    if (kiroLoginState === st) kiroLoginState = null;

    if (outcome.type === 'success') {
      const info = await refreshKiroWhoami(true);
      if (info.email) {
        clearKiroBackup();
        lastKiroLoginResult = { status: 'success', email: info.email };
        return;
      }
      outcome = { type: 'failed', error: 'Login selesai tetapi sesi akun Kiro tidak terdeteksi.' };
    }

    // Pulihkan akun Kiro sebelumnya bila gagal / batal / timeout
    if (st.hadBackup) {
      restoreKiroAuth();
      await refreshKiroWhoami(true);
      clearKiroBackup();
    } else {
      await refreshKiroWhoami(true);
    }

    if (outcome.type === 'cancelled') {
      lastKiroLoginResult = { status: 'cancelled' };
    } else if (outcome.type === 'timeout') {
      lastKiroLoginResult = {
        status: 'timeout',
        error: st.prevEmail
          ? `Waktu login habis (5 menit). Akun ${st.prevEmail} tetap dipakai.`
          : 'Waktu login habis (5 menit). Silakan coba lagi.',
      };
    } else {
      lastKiroLoginResult = {
        status: 'failed',
        error: outcome.error || 'Gagal login ke Kiro CLI.',
      };
    }
  };

  proc.on('close', (code) => {
    if (st.settled) return;
    if (code === 0) finalize({ type: 'success' });
    else {
      const clean = stripAnsi(out).trim().split('\n').filter(Boolean).pop() || `kiro-cli keluar (kode ${code})`;
      finalize({ type: 'failed', error: clean });
    }
  });
  proc.on('error', (e) => finalize({ type: 'failed', error: e.message }));

  st.urlTimeout = setTimeout(() => {
    if (!st.settled && !st.url) {
      finalize({ type: 'failed', error: 'Gagal mendapatkan link aktivasi Builder ID. Coba lagi.' });
    }
  }, 30_000);

  st.timeout = setTimeout(() => {
    if (!st.settled) finalize({ type: 'timeout' });
  }, 5 * 60 * 1000);

  // Tunggu sebentar (±1.2 detik) supaya URL biasanya langsung ikut terkirim pada respons awal
  await new Promise((r) => setTimeout(r, 1200));
  return { ok: true, ...(getKiroLoginState() || { status: 'preparing' }) };
}

export async function cancelKiroLogin() {
  if (!kiroLoginState) return { ok: false, error: 'Tidak ada proses login Kiro yang aktif.' };
  const st = kiroLoginState;
  st.settled = true;
  if (st.timeout) clearTimeout(st.timeout);
  if (st.urlTimeout) clearTimeout(st.urlTimeout);
  try { st.proc.kill('SIGKILL'); } catch {}
  kiroLoginState = null;
  if (st.hadBackup) {
    restoreKiroAuth();
    clearKiroBackup();
  }
  await refreshKiroWhoami(true);
  lastKiroLoginResult = { status: 'cancelled' };
  return { ok: true };
}

export async function logoutKiro() {
  if (kiroLoginState) {
    return { ok: false, error: 'Selesaikan atau batalkan proses login Kiro terlebih dahulu.' };
  }
  const prev = await refreshKiroWhoami(false);
  if (!prev.email) return { ok: false, error: 'Akun Kiro memang belum login.' };
  backupKiroAuth();
  await execHostKiro(['logout'], 12_000);
  whoamiCache = { dbKey: '', email: null, authMethod: null, pending: null };
  await refreshKiroWhoami(true);
  return { ok: true, email: prev.email };
}

// ---------- 3. Daftar Model & Kuota Credit Kiro ----------
export async function getKiroQuota() {
  if (!fs.existsSync(KIRO_BIN_HOST)) return null;
  const info = await refreshKiroWhoami(false);
  if (!info.email) return null;

  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(KIRO_BIN_HOST, ['acp'], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      resolve(null);
      return;
    }

    let settled = false;
    let buf = '';
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { proc.stdin.end(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), 20_000);
    proc.stdin?.on('error', () => {});
    proc.on('error', () => finish(null));
    proc.on('close', () => finish(null));

    const writeRpc = (obj) => {
      if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) return;
      try { proc.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
    };

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1 && msg.result) {
          writeRpc({ jsonrpc: '2.0', id: 2, method: '_kiro/account/getUsage', params: {} });
        } else if (msg.id === 2) {
          const data = msg.result?.data;
          if (msg.result?.success && data && Array.isArray(data.usageBreakdowns)) {
            finish(data);
          } else {
            finish(null);
          }
          return;
        }
      }
    });

    writeRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'antigpt', version: '1.0.0' },
      },
    });
  });
}

function prettifyModelName(id = '', rawName = '') {
  const s = String(rawName || id).trim();
  if (!s) return id;
  if (s.toLowerCase() === 'auto') return 'Auto (Optimal)';
  // Jika sudah mengandung huruf kapital rapi, biarkan; kalau slug huruf kecil semua, rapikan
  if (/[A-Z]/.test(s)) return s;
  const brandMap = {
    claude: 'Claude',
    opus: 'Opus',
    sonnet: 'Sonnet',
    haiku: 'Haiku',
    gpt: 'GPT',
    grok: 'Grok',
    deepseek: 'DeepSeek',
    minimax: 'MiniMax',
    glm: 'GLM',
    qwen3: 'Qwen3',
    kimi: 'Kimi',
    coder: 'Coder',
    next: 'Next',
    sol: 'Sol',
    terra: 'Terra',
    luna: 'Luna',
  };
  return s
    .split('-')
    .map((part) => brandMap[part.toLowerCase()] || (/^v?\d/.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ')
    .replace(/\bGPT (\d)/g, 'GPT-$1')
    .replace(/\bGLM (\d)/g, 'GLM-$1');
}

function formatContextWindow(tokens) {
  const n = Number(tokens) || 0;
  if (!n) return '';
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M ctx`;
  }
  return `${Math.round(n / 1000)}K ctx`;
}

function formatRateBadge(mult) {
  const n = Number(mult);
  if (!Number.isFinite(n) || n <= 0) return null;
  const clean = Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
  return `${clean}x Credit`;
}

export async function listKiroModels() {
  const r = await execHostKiro(['chat', '--list-models', '-f', 'json'], 30_000);
  if (!r.ok && !r.stdout) return [];
  try {
    // Cari blok JSON objek utama (abaikan bila ada baris warning sebelum `{`)
    const idx = r.stdout.indexOf('{');
    if (idx < 0) return [];
    const parsed = JSON.parse(r.stdout.slice(idx));
    const arr = Array.isArray(parsed?.models) ? parsed.models : [];
    return arr
      .filter((m) => m && m.model_id)
      .map((m) => {
        const ctx = formatContextWindow(m.context_window_tokens);
        const descParts = [ctx, m.description || ''].filter(Boolean);
        return {
          id: String(m.model_id).trim(),
          name: prettifyModelName(m.model_id, m.model_name),
          badge: formatRateBadge(m.rate_multiplier),
          desc: descParts.join(' · '),
        };
      });
  } catch (e) {
    console.warn('[kiro] gagal mem-parse daftar model:', e.message);
    return [];
  }
}

// ---------- 4. Deteksi Limit & Eksekusi Chat Streaming Kiro ----------
export function detectKiroLimit(raw) {
  const t = String(raw || '');
  if (!t) return null;
  if (/monthly.*(limit|credit|quota)|exceeded.*credit|insufficient.*credit|out of credits?/i.test(t)) {
    return { window: 'month', label: 'Kuota Credit Bulanan Kiro' };
  }
  if (/rate.?limit|\b429\b|too many requests|throttl/i.test(t)) {
    return { window: 'rate', label: 'Rate Limit Kiro' };
  }
  return null;
}

function extractToolOutput(t) {
  const parts = (Array.isArray(t.content) ? t.content : []).map((c) => {
    if (c?.type === 'content') return c.content?.type === 'text' ? c.content.text : '';
    if (c?.type === 'text') return c.text || '';
    if (c?.type === 'diff') return [c.path, c.newText].filter((x) => x != null).join('\n');
    return '';
  }).filter(Boolean);
  let out = parts.join('\n');
  if (!out && t.rawOutput) {
    out = typeof t.rawOutput === 'string'
      ? t.rawOutput
      : (t.rawOutput.output || t.rawOutput.stdout || t.rawOutput.error || '');
  }
  return out ? String(out).slice(0, MAX_TOOL_OUTPUT) : null;
}

async function runSingleKiroAttempt(slug, text, model, resumeSessionId, onEvent, signal) {
  return new Promise(async (resolve) => {
    if (signal?.aborted) {
      resolve({ status: 'CANCELLED', response: '', cancelled: true });
      return;
    }

    const args = [
      KIRO_BIN_IN_SANDBOX,
      'chat',
      '--v3',
      '--trust-all-tools',
      '--trust-workspace',
      '--output-format',
      'stream-json',
    ];
    const useModel = model || DEFAULT_KIRO_MODEL;
    if (useModel) args.push('--model', useModel);
    if (resumeSessionId) args.push('--resume-id', resumeSessionId);
    args.push(text);

    let proc;
    let timedOut = null;
    try {
      proc = await spawnInSandbox(slug, args, {
        timeoutMs: PROMPT_MAX_MIN > 0 ? PROMPT_MAX_MIN * 60 * 1000 : 0,
        idleTimeoutMs: PROMPT_IDLE_MIN > 0 ? PROMPT_IDLE_MIN * 60 * 1000 : 0,
        onTimeout: (reason) => { timedOut = reason || 'max'; killKiro(slug); },
      });
    } catch (e) {
      resolve({ status: 'ERROR', response: String(e.message || e), error: String(e) });
      return;
    }

    let rawOut = '';
    let buf = '';
    let sessionId = resumeSessionId || null;
    let emittedSession = false;
    let response = '';
    let finalText = '';
    let runStatus = null;
    let lastKind = null;
    let thoughtId = null;
    let thoughtSeq = 0;
    let creditsUsed = null;
    let contextPct = null;
    let settled = false;
    const tools = new Map();

    const appendRaw = (s) => {
      rawOut += s;
      if (rawOut.length > MAX_RAW_OUT) rawOut = rawOut.slice(-MAX_RAW_OUT);
    };
    const emit = (ev) => { try { onEvent?.(ev); } catch {} };
    const stop = () => { try { proc.kill('SIGKILL'); } catch {} killKiro(slug); };

    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }

    const noteSession = (id) => {
      if (!id || typeof id !== 'string') return;
      sessionId = id;
      if (!emittedSession) {
        emittedSession = true;
        emit({ kind: 'session', id });
      }
    };

    const handleJsonLine = (line) => {
      const s = line.trim();
      if (!s.startsWith('{')) return;
      let ev;
      try { ev = JSON.parse(s); } catch { return; }
      const d = ev?.data;
      if (d?.sessionId) noteSession(d.sessionId);

      if (ev.type === 'sessionUpdate' && d?.update) {
        const u = d.update;
        switch (u.sessionUpdate) {
          case 'agent_message_chunk': {
            const t = u.content?.type === 'text' ? u.content.text : '';
            if (!t) return;
            const needsSep = lastKind && lastKind !== 'text' && response && !response.endsWith('\n\n') && !t.startsWith('\n');
            const chunk = needsSep ? `\n\n${t}` : t;
            response += chunk;
            lastKind = 'text';
            emit({ kind: 'delta', text: chunk });
            return;
          }
          case 'agent_thought_chunk': {
            const t = u.content?.type === 'text' ? u.content.text : '';
            if (!t) return;
            if (lastKind !== 'thought') thoughtId = `kthink-${++thoughtSeq}`;
            lastKind = 'thought';
            emit({ kind: 'thought', id: thoughtId, text: t });
            return;
          }
          case 'tool_call':
          case 'tool_call_update': {
            const id = u.toolCallId;
            if (!id) return;
            const prev = tools.get(id) || { startedAt: Date.now() };
            const merged = { ...prev, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)) };
            tools.set(id, merged);
            lastKind = 'tool';
            const done = merged.status === 'completed' || merged.status === 'failed';
            emit({
              kind: 'tool',
              id,
              name: merged.name || merged.kind || 'tool',
              title: merged.title || '',
              params: merged.rawInput || merged.args || {},
              status: done ? (merged.status === 'failed' ? 'error' : 'done') : 'running',
              duration: done ? (Date.now() - merged.startedAt) / 1000 : null,
              output: done ? extractToolOutput(merged) : null,
            });
            return;
          }
          default:
            return;
        }
      }

      if (ev.type === 'metadata' && d) {
        const creditVal = d.meteringUsage?.[0]?.value;
        if (typeof creditVal === 'number') creditsUsed = creditVal;
        if (typeof d.contextUsagePercentage === 'number') contextPct = d.contextUsagePercentage;
        return;
      }

      if (ev.type === 'runFinished' && d) {
        runStatus = d.status || null;
        if (typeof d.finalText === 'string' && d.finalText) finalText = d.finalText;
      }
    };

    proc.stdout.on('data', (chunk) => {
      const s = chunk.toString();
      appendRaw(s);
      buf += s;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        handleJsonLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    proc.stderr.on('data', (chunk) => appendRaw(chunk.toString()));

    proc.on('error', (e) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', stop);
      resolve({ status: 'ERROR', response: String(e.message || e), error: String(e), raw_output: rawOut });
    });

    proc.on('close', (code) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', stop);
      if (buf.trim()) handleJsonLine(buf);

      if (signal?.aborted) {
        resolve({ status: 'CANCELLED', response, cancelled: true, conversation_id: sessionId, raw_output: rawOut });
        return;
      }

      if (timedOut) {
        const msg = timedOut === 'idle'
          ? `Tidak ada aktivitas dari Kiro selama ${PROMPT_IDLE_MIN} menit. Kirim "lanjutkan" jika tugas belum selesai.`
          : `Batas waktu maksimal eksekusi (${PROMPT_MAX_MIN} menit) tercapai. Kirim "lanjutkan" untuk meneruskan pekerjaan.`;
        resolve({ status: 'ERROR', timedOut, response: msg, conversation_id: sessionId, error: `timeout:${timedOut}`, raw_output: rawOut });
        return;
      }

      const finalAnswer = response || finalText;
      const ok = (runStatus === 'success' || code === 0) && !!finalAnswer;
      const usage = (creditsUsed != null || contextPct != null)
        ? { credits: creditsUsed, context_percent: contextPct }
        : null;

      if (ok) {
        // Jika finalText ada tetapi belum sempat dikirim lewat delta chunk, pancarkan sekali
        if (!response && finalText) emit({ kind: 'delta', text: finalText });
        resolve({
          status: 'SUCCESS',
          response: finalAnswer,
          conversation_id: sessionId,
          usage,
          limitDetected: null,
          raw_output: rawOut,
        });
        return;
      }

      const lim = detectKiroLimit(rawOut);
      // Ambil pesan error bersih (tanpa baris JSON mentah / warning root)
      const cleanLines = stripAnsi(rawOut)
        .split('\n')
        .map((l) => l.trim())
        .filter((l) =>
          l
          && !l.startsWith('{')
          && !l.startsWith('Warning: Kiro CLI is running as root')
          && !l.startsWith('Hide this warning:')
          && !l.startsWith('[INFO]')
        );
      const errMsg = finalAnswer || cleanLines.slice(-6).join('\n') || `Kiro CLI berhenti (kode ${code ?? '?'})`;
      resolve({
        status: 'ERROR',
        response: errMsg,
        conversation_id: sessionId,
        usage,
        limitDetected: lim,
        raw_output: rawOut,
        exitCode: code,
      });
    });
  });
}

export async function kiroPromptLive(slug, text, model, sessionId, onEvent, signal) {
  const r = await runSingleKiroAttempt(slug, text, model, sessionId, onEvent, signal);
  // Jika --resume-id gagal karena sesi lama tidak ditemukan di disk, buat sesi baru secara mulus
  if (
    r.status === 'ERROR'
    && sessionId
    && !signal?.aborted
    && /session.*not found|no session|unknown session|cannot find session/i.test(r.raw_output || r.response || '')
  ) {
    console.warn(`[kiro ${slug}] sesi ${sessionId} tidak ditemukan, membuat sesi Kiro baru...`);
    return runSingleKiroAttempt(slug, text, model, null, onEvent, signal);
  }
  return r;
}

// ---------- 5. Hapus Sesi & Pembaca Transkrip Kiro (untuk Admin, Artefak, Droply) ----------
export function findKiroSessionDir(sessionId) {
  const id = String(sessionId || '').trim();
  if (!/^sess_[a-zA-Z0-9_-]{8,120}$/.test(id) && !/^[a-zA-Z0-9_-]{8,120}$/.test(id)) return null;
  if (!fs.existsSync(KIRO_SESSIONS_ROOT)) return null;
  try {
    for (const bucket of fs.readdirSync(KIRO_SESSIONS_ROOT, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const candidate = path.join(KIRO_SESSIONS_ROOT, bucket.name, id);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

export async function deleteKiroSession(sessionId) {
  const id = String(sessionId || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) return 0;
  const existedBefore = !!findKiroSessionDir(id);
  let removed = 0;
  try {
    const r = await execHostKiro(['chat', '--delete-session', id], 15_000);
    if (r.ok || /deleted chat session/i.test(`${r.stdout}\n${r.stderr}`)) removed++;
  } catch {}
  const dir = findKiroSessionDir(id);
  if (dir) {
    try { fs.rmSync(dir, { recursive: true, force: true }); removed++; } catch {}
  } else if (existedBefore && removed === 0) {
    removed++;
  }
  const lease = path.join(KIRO_STATE_DIR, 'session-leases', `${id}.lease`);
  if (fs.existsSync(lease)) {
    try { fs.unlinkSync(lease); } catch {}
  }
  return removed;
}

export function kiroSessionMtimeMs(sessionId) {
  const dir = findKiroSessionDir(sessionId);
  if (!dir) return 0;
  try {
    const msgFile = path.join(dir, 'messages.jsonl');
    if (fs.existsSync(msgFile)) return fs.statSync(msgFile).mtimeMs;
    return fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

export function parseKiroTranscriptMessages(sessionId, sessionDir, { toolLabel, toolKind }) {
  const dir = findKiroSessionDir(sessionId);
  if (!dir) return { messages: [], lastStepTs: 0 };
  const msgFile = path.join(dir, 'messages.jsonl');
  let raw;
  try { raw = fs.readFileSync(msgFile, 'utf8'); } catch { return { messages: [], lastStepTs: 0 }; }

  const messages = [];
  let currentAi = null;
  let lastStepTs = 0;
  let seq = 0;

  const pushProcessStep = (ai, item) => {
    ai.steps.push(item);
    const last = ai.parts[ai.parts.length - 1];
    if (last && last.type === 'process') {
      last.steps.push(item);
    } else {
      ai.parts.push({ id: `kproc-${ai.parts.length}`, type: 'process', steps: [item] });
    }
  };

  const pushTextPart = (ai, piece) => {
    const str = String(piece || '');
    if (!str.trim()) return;
    if (ai.content && !ai.content.endsWith('\n\n') && !str.startsWith('\n')) {
      ai.content += '\n\n' + str;
    } else {
      ai.content += str;
    }
    const last = ai.parts[ai.parts.length - 1];
    if (last && last.type === 'text') {
      last.text = (!last.text.endsWith('\n\n') && !str.startsWith('\n'))
        ? `${last.text}\n\n${str}`
        : `${last.text}${str}`;
    } else {
      const cleaned = str.replace(/^\n+/, '');
      if (cleaned) ai.parts.push({ id: `ktxt-${ai.parts.length}`, type: 'text', text: cleaned });
    }
  };

  const flushAi = () => {
    if (!currentAi) return;
    const toolIndices = [];
    for (let i = 0; i < currentAi.steps.length; i++) {
      if (currentAi.steps[i].kind !== 'think') toolIndices.push(i);
    }
    if (toolIndices.length > KEEP_TOOL_OUTPUT_TAIL) {
      const dropUntil = toolIndices.length - KEEP_TOOL_OUTPUT_TAIL;
      for (let k = 0; k < dropUntil; k++) currentAi.steps[toolIndices[k]].output = null;
    }
    if (currentAi.content || currentAi.steps.length) messages.push(currentAi);
    currentAi = null;
  };

  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let rec;
    try { rec = JSON.parse(s); } catch { continue; }
    const ts = rec.timestamp ? Date.parse(rec.timestamp) : 0;
    if (Number.isFinite(ts) && ts > lastStepTs) lastStepTs = ts;
    const p = rec.payload;
    if (!p || typeof p !== 'object') continue;

    if (p.type === 'user' && typeof p.content === 'string') {
      flushAi();
      const { text, attachments } = parseUserRequest(p.content, sessionDir);
      messages.push({
        id: rec.id || `ku-${++seq}`,
        role: 'user',
        content: text,
        ...(attachments.length ? { attachments } : {}),
        createdAt: ts || null,
      });
      currentAi = {
        id: `ka-${++seq}`,
        role: 'assistant',
        content: '',
        steps: [],
        parts: [],
        fromHistory: true,
        createdAt: ts || null,
      };
      continue;
    }

    if (p.type === 'assistant') {
      if (!currentAi) {
        currentAi = {
          id: `ka-${++seq}`,
          role: 'assistant',
          content: '',
          steps: [],
          parts: [],
          fromHistory: true,
          createdAt: ts || null,
        };
      }
      if (p.operationType === 'Thought' && typeof p.content === 'string' && p.content.trim()) {
        pushProcessStep(currentAi, {
          id: rec.id || `kthink-${++seq}`,
          kind: 'think',
          label: 'Berpikir',
          text: p.content,
          status: 'done',
        });
      } else if (typeof p.content === 'string' && p.content.trim()) {
        pushTextPart(currentAi, p.content);
      }
      continue;
    }

    if ((p.type === 'tool_use' || p.type === 'tool_call') && currentAi) {
      const name = p.name || p.toolName || 'tool';
      const params = p.input || p.args || {};
      pushProcessStep(currentAi, {
        id: rec.id || p.id || `ktool-${++seq}`,
        kind: toolKind ? toolKind(name) : 'tool',
        tool: name,
        label: toolLabel ? toolLabel(name, params, p.title || '') : name,
        status: 'done',
        duration: null,
        output: null,
      });
    }
  }

  flushAi();
  return { messages, lastStepTs };
}

export function readKiroTranscriptRawEntries(sessionId) {
  const dir = findKiroSessionDir(sessionId);
  if (!dir) return null;
  const msgFile = path.join(dir, 'messages.jsonl');
  let stat;
  try { stat = fs.statSync(msgFile); } catch { return null; }
  return { msgFile, stat };
}
