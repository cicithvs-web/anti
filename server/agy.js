// Logic inti AntiGPT (port agybot/bot.js, tanpa Telegram).
// agy TIDAK lagi dieksekusi langsung di host — semua proses agy berjalan di dalam
// sandbox Docker per chat (lihat sandboxManager.js), jadi agy bebas install apa pun
// tanpa menyentuh server.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  ensureSandbox, spawnInSandbox, killAgy, resetSandbox, touchSandbox, onSandboxStop,
  getSafeContainerName, AGY_BIN_IN_SANDBOX, SANDBOX_IMAGE, GEMINI_DATA_DIR, SANDBOX_HOME,
} from './sandboxManager.js';
import { createAcpWorker } from './acpClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export { SANDBOX_IMAGE, getSafeContainerName };
// Token OAuth disimpan di folder state agy yang ter-mount ke /root/.gemini semua
// container sandbox, jadi bisa dibaca langsung dari host.
export const TOKEN_FILE = process.env.AGY_TOKEN_FILE || path.join(GEMINI_DATA_DIR, 'antigravity-cli/antigravity-oauth-token');
export const BASE = path.join(__dirname, 'sessions');
const AUTH_BACKUP_DIR = path.join(__dirname, 'auth-backup');
// Dinamis: kelola SEMUA file berawalan `antigravity-oauth-token*` di folder state agy
// (format lama, `-unified`, `-unified-session`, maupun nama baru di update agy berikutnya).
const TOKEN_DIR = path.dirname(TOKEN_FILE);
const TOKEN_PREFIX = path.basename(TOKEN_FILE);

function listTokenFiles({ includeTmp = false } = {}) {
  try {
    return fs.readdirSync(TOKEN_DIR)
      .filter((name) => name.startsWith(TOKEN_PREFIX) && (includeTmp || (!name.endsWith('.tmp') && !name.endsWith('.lock'))))
      .map((name) => {
        const full = path.join(TOKEN_DIR, name);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) return null;
          return { name, full, size: st.size, mtimeMs: st.mtimeMs };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => {
        // Prioritaskan file token utama (bukan -session), lalu file terbaru
        const aSess = a.name.endsWith('-session') ? 1 : 0;
        const bSess = b.name.endsWith('-session') ? 1 : 0;
        if (aSess !== bSess) return aSess - bSess;
        return b.mtimeMs - a.mtimeMs;
      });
  } catch { return []; }
}

function readTokenEmail(filePath) {
  try {
    if (fs.statSync(filePath).size === 0) return null;
    const d = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!d || typeof d !== 'object') return null;
    const email = d.id_token_email || d.email || d.user_email;
    if (email) return String(email);
    if (d.token || d.access_token || d.refresh_token) return '(email tidak diketahui)';
    return null;
  } catch { return null; }
}

function authDropBackups() {
  try {
    for (const name of fs.readdirSync(AUTH_BACKUP_DIR)) {
      if (name.startsWith(TOKEN_PREFIX) && name.endsWith('.bak')) {
        try { fs.unlinkSync(path.join(AUTH_BACKUP_DIR, name)); } catch {}
      }
    }
  } catch {}
}

function authBackupAndRemove() {
  try { fs.mkdirSync(AUTH_BACKUP_DIR, { recursive: true }); } catch {}
  authDropBackups();
  for (const { name, full } of listTokenFiles({ includeTmp: true })) {
    try {
      fs.copyFileSync(full, path.join(AUTH_BACKUP_DIR, `${name}.bak`));
      fs.unlinkSync(full);
    } catch {}
  }
}

function authRestore() {
  // Bersihkan sisa file setengah jadi sebelum memulihkan backup akun lama
  for (const { full } of listTokenFiles({ includeTmp: true })) {
    try { fs.unlinkSync(full); } catch {}
  }
  try {
    for (const name of fs.readdirSync(AUTH_BACKUP_DIR)) {
      if (name.startsWith(TOKEN_PREFIX) && name.endsWith('.bak')) {
        const orig = name.slice(0, -4);
        try { fs.copyFileSync(path.join(AUTH_BACKUP_DIR, name), path.join(TOKEN_DIR, orig)); } catch {}
      }
    }
  } catch {}
}

const hasAnyToken = () => !!whoamiEmail();
export const DEFAULT_MODEL = 'gemini-4-neon-high';
let authGeneration = 1; // naik setiap login/ganti akun/logout agar warm worker akun lama otomatis dibersihkan
const loginSuccessHooks = new Set();
export function onLoginSuccess(fn) {
  if (typeof fn === 'function') loginSuccessHooks.add(fn);
  return () => loginSuccessHooks.delete(fn);
}

fs.mkdirSync(BASE, { recursive: true });
fs.mkdirSync(TOKEN_DIR, { recursive: true });

// ---------- auth ----------
export function whoamiEmail() {
  for (const { full } of listTokenFiles()) {
    const email = readTokenEmail(full);
    if (email) return email;
  }
  return null;
}
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
export function extractLoginUrl(buf) {
  const m = stripAnsi(String(buf)).match(/https:\/\/accounts\.google\.com\S*/);
  return m ? m[0].trim() : null;
}

// ---------- sesi (1 chat web = 1 folder, seperti 1 topic di bot) ----------
export const slugify = (s) => (s || 'sesi').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'sesi';

export function topicDir(slug) {
  const d = path.join(BASE, slug);
  fs.mkdirSync(path.join(d, 'project'), { recursive: true });
  return _topicDir(d, slug);
}
function _topicDir(d, slug) {
  const agentsMd = path.join(d, 'AGENTS.md');
  const imageGuide = '\n\n## Menampilkan gambar di chat\nJika membuat gambar untuk pengguna, pastikan file final disimpan di folder ./project/ (atau folder kerja) dalam format PNG, JPG, WebP, GIF, AVIF, atau SVG. Cantumkan gambar di jawaban memakai Markdown dengan nama file relatif, misalnya ![Deskripsi gambar](gambar.png). Jika menampilkan beberapa gambar sekaligus agar rapi dalam grid 2 kolom, tulis berurutan dalam 1 paragraf tanpa baris kosong pemisah. Jangan gunakan URL file:// atau path absolut; salin gambar hasil generate ke ./project/ terlebih dahulu.\n';
  const mediaGuideHeading = '## Menampilkan video, audio, diagram & format kaya di chat';
  const mediaGuide = `\n\n${mediaGuideHeading}\n- **Tampil / putar langsung (pakai tanda \`!\` di luar tabel):**\n  - Video (.mp4 codec H.264 yuv420p + audio AAC + faststart, .webm, .mov): \`![Judul video](video.mp4)\` → tampil langsung sebagai Video Player + tombol unduh.\n  - Audio (.mp3, .wav, .ogg, .m4a): \`![Judul audio](audio.mp3)\` → tampil langsung sebagai Audio Player + tombol unduh.\n  - PDF (.pdf): \`![Judul dokumen](dokumen.pdf)\` → kartu pratinjau (Buka) + tombol unduh.\n  - Multi-foto grid: tulis beberapa \`![Deskripsi](file.png)\` berurutan dalam 1 paragraf tanpa baris kosong pemisah agar tampil sebagai grid 2 kolom & galeri geser.\n- **Kartu file unduh saja (tanpa \`!\`):** pakai \`[nama.ext](nama.ext)\` untuk daftar unduhan (atau jika hanya ingin memberi tombol unduh tanpa memutar inline). File media yang sudah ditampilkan langsung dengan \`![...]\` sudah punya tombol Unduh sendiri, jadi tidak perlu diulang di daftar unduhan kecuali diminta.\n- **File di dalam tabel:** tautan file di dalam sel tabel otomatis tampil sebagai chip ringkas 1 baris.\n- **Markdown kaya yang didukung:** rumus LaTeX ($...$ / $$...$$), blok diagram \`\`\`mermaid, GitHub Alerts (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION]), task list (- [x]), <br>, serta <details>/<summary>.\n`;
  const fileGuide = '\n\n## Mengirim file hasil di chat\nSimpan setiap file hasil kerja di folder ./project/ (atau folder kerja). Pada jawaban akhir, selalu berikan tautan Markdown dengan nama file relatif untuk setiap file yang perlu diunduh, misalnya [hasil.zip](hasil.zip) atau [script.py](script.py). Jika menghasilkan beberapa file terkait, sertakan tautan ke file satu per satu (tanpa mengulang media yang sudah ditampilkan langsung dengan ![...]) dan buat ZIP berisi semuanya agar pengguna bisa mengunduh sekaligus lewat tombol unduh di chat. Jangan gunakan tautan bertipe file:// atau path absolut di teks jawaban akhir.\n';
  const uploadGuide = '\n\n## File upload dari pengguna\nFile yang di-upload pengguna otomatis tersimpan di folder ./project/uploads/. Baca file di sana untuk menjawab; salin hasil kerja yang relevan ke ./project/ bila perlu.\n';
  const sandboxGuideHeading = '## Lingkungan Sandbox & Paket Bersama';
  const sandboxGuide = `\n\n${sandboxGuideHeading}\n- Sandbox ini sudah dilengkapi langsung dengan Python 3.12, Node.js 22 (npm, pnpm, yarn, tsx, typescript), \`ffmpeg\`, \`ffprobe\`, \`sox\`, \`imagemagick\`, \`webp\`, \`librsvg2-bin\`, \`graphviz\`, \`poppler-utils\`, \`mupdf-tools\` (\`mutool\`), \`qpdf\`, \`ghostscript\`, \`pandoc\`, \`tesseract-ocr\` (eng+ind), \`sqlite3\`, \`ripgrep\`, \`fd\`, \`jq\`, serta paket Python lengkap (\`numpy\`, \`scipy\`, \`pandas\`, \`matplotlib\`, \`seaborn\`, \`plotly\`, \`pillow\`, \`opencv-python\`, \`qrcode\`, \`yt-dlp\`, \`pypdf\`, \`pdfplumber\`, \`reportlab\`, \`fpdf2\`, \`weasyprint\`, \`python-docx\`, \`openpyxl\`, \`xlsxwriter\`, \`python-pptx\`, \`requests\`, \`httpx\`, \`beautifulsoup4\`, \`fastapi\`, \`uvicorn\`, \`flask\`). Cek ketersediaan tool/library terlebih dahulu sebelum meng-install.\n- Folder \`/opt/shared\` terhubung lintas seluruh sandbox: paket baru umum yang di-install lewat \`pip install\`, \`npm install -g\`, \`apt-get install\`, atau binary yang ditaruh di \`/opt/shared/bin\` otomatis dibagikan ke semua sandbox lain secara aman.\n- **Isolasi versi spesifik:** jika proyek di obrolan ini membutuhkan versi library tertentu/lama yang berbeda dari versi bawaan (downgrade atau pin versi ketat), gunakan environment lokal proyek (\`python3 -m venv .venv\` untuk Python atau \`./node_modules\` lokal untuk Node.js) dan jangan menjalankan \`pip install --upgrade\`/\`--force-reinstall\` di luar \`.venv\` agar tidak mengubah versi global di \`/opt/shared\` milik obrolan lain.\n- **Proses background, anti-hang & tes server:** untuk server web, tunnel, atau proses yang harus terus hidup di latar belakang, wajib jalankan lewat \`run_command\` tersendiri dengan \`IsDaemon: true\` (hindari \`&\` biasa di skrip non-daemon karena child process yang masih aktif akan menahan pipe output terminal tetap terbuka). Setiap skrip Node.js/Python yang membuka browser (Playwright/Puppeteer), HTTP server lokal, atau worker wajib ditutup eksplisit dengan \`process.exit(0)\` / \`sys.exit(0)\` di akhir agar tidak menggantung di event loop. Selalu sertakan \`NotificationTimeoutSeconds\` (mis. \`60\`–\`300\`) pada perintah non-daemon yang berpotensi lama (build, render, encode) agar segera dibangunkan bila proses macet, serta pasang batas waktu eksplisit pada request tes (seperti \`curl -m 5\`).\n`;

  if (!fs.existsSync(agentsMd)) {
    fs.writeFileSync(agentsMd, `# AGENTS — ${slug}\n\nKamu adalah agent coding di folder proyek "${slug}".\nSemua file yang di-upload user ada di folder ./project/uploads/.\nKerjakan tugas di dalam folder ini. Tulis catatan penting ke AGENTS.md ini.\n\nFormat Tabel & Respon:\n- Jika user meminta perbandingan, jadwal, daftar harga, spesifikasi, atau data terstruktur, selalu sajikan dalam format Markdown Table standar.\n- Berikan respon yang ramah, ringkas, solutif, dan profesional${imageGuide}${mediaGuide}${fileGuide}${uploadGuide}${sandboxGuide}\nDibuat otomatis: ${new Date().toLocaleString('id-ID')}\n`);
  } else {
    let current = fs.readFileSync(agentsMd, 'utf8');
    let updated = false;
    // Perbarui mediaGuide versi lama (yang memakai [video.mp4] tanpa `!`) ke aturan baru
    if (current.includes(mediaGuideHeading) && current.includes('misalnya [video.mp4](video.mp4)')) {
      current = current.replace(
        new RegExp(`\\n*${mediaGuideHeading}[\\s\\S]*?(?=\\n## |\\nDibuat otomatis:|$)`),
        mediaGuide.trimEnd(),
      );
      updated = true;
    }
    if (current.includes(sandboxGuideHeading) && (!current.includes('Isolasi versi spesifik:') || !current.includes('Proses background, anti-hang & tes server:'))) {
      current = current.replace(
        new RegExp(`\\n*${sandboxGuideHeading}[\\s\\S]*?(?=\\n## |\\nDibuat otomatis:|$)`),
        `\n\n${sandboxGuide.trim()}`,
      );
      updated = true;
    }
    const missingGuides = [
      current.includes('## Menampilkan gambar di chat') ? '' : imageGuide,
      current.includes(mediaGuideHeading) ? '' : mediaGuide,
      current.includes('## Mengirim file hasil di chat') ? '' : fileGuide,
      current.includes('## File upload dari pengguna') ? '' : uploadGuide,
      current.includes(sandboxGuideHeading) ? '' : sandboxGuide,
    ].join('');
    if (missingGuides) {
      current += missingGuides;
      updated = true;
    }
    if (updated) fs.writeFileSync(agentsMd, current);
  }
  return d;
}
export function readState(slug) {
  try { return JSON.parse(fs.readFileSync(path.join(BASE, slug, 'state.json'), 'utf8')); } catch { return {}; }
}
export function writeState(slug, st) {
  fs.mkdirSync(path.join(BASE, slug), { recursive: true });
  fs.writeFileSync(path.join(BASE, slug, 'state.json'), JSON.stringify(st, null, 2));
}

// Hapus data internal CLI agy (conversations, brain, annotations, presence) milik satu conversation_id.
const AGY_CLI_DIR = path.join(GEMINI_DATA_DIR, 'antigravity-cli');
export function deleteConversationData(conversationId) {
  const id = String(conversationId || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) return 0;
  let removed = 0;
  const rmSafe = (dir, entry) => {
    const base = path.resolve(dir);
    const target = path.resolve(base, entry);
    if (!target.startsWith(base + path.sep)) return;
    try { fs.rmSync(target, { recursive: true, force: true }); removed++; } catch {}
  };
  for (const sub of ['conversations', 'annotations', 'presence']) {
    const dir = path.join(AGY_CLI_DIR, sub);
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (name === id || name.startsWith(id + '.')) rmSafe(dir, name);
    }
  }
  const brainEntry = path.join(AGY_CLI_DIR, 'brain', id);
  if (fs.existsSync(brainEntry)) rmSafe(path.join(AGY_CLI_DIR, 'brain'), id);
  return removed;
}

// ---------- limit ----------
export function detectLimit(raw) {
  const t = String(raw || '');
  const hit = (re) => re.test(t);
  if (hit(/week/i) && hit(/limit|quota|exceed/i)) return { window: 'week', label: 'Mingguan (1 week)' };
  if (hit(/5\s*hour|\b5h\b|lima jam/i) && hit(/limit|quota|exceed/i)) return { window: '5h', label: '5 jam' };
  if (hit(/rate.?limit|\b429\b|resource.?exhausted|quota|limit.*(reach|exceed)/i)) return { window: 'other', label: 'Rate limit' };
  return null;
}
export function extractResetIn(raw) {
  const m = String(raw || '').match(/Resets? in ([0-9dhm s]+)/i);
  return m ? m[1].trim() : null;
}

const readMinutes = (name, def) => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
};
// Idle timeout: dianggap macet jika diam tanpa output selama N menit (0 = nonaktif)
export const PROMPT_IDLE_MIN = readMinutes('AGY_PROMPT_IDLE_MIN', 10);
// Max timeout: batas total 1 giliran eksekusi agar tidak mengunci slot antrean selamanya (0 = nonaktif)
export const PROMPT_MAX_MIN = readMinutes('AGY_PROMPT_MAX_MIN', 60);
// Batas waktu user menjawab popup pertanyaan AI (ask_question). Lewat batas → otomatis "Lewati" (0 = tanpa batas).
// Selama menunggu jawaban, idle/max timeout di atas dijeda.
export const QUESTION_TIMEOUT_MIN = readMinutes('AGY_QUESTION_TIMEOUT_MIN', 30);
// Cara menjalankan agy untuk chat:
//   acp   (default) → `agy acp` (JSON-RPC). Mendukung popup ask_question & teks proses berpikir.
//   print (cadangan) → `agy -p --output-format stream-json` (cara lama; ask_question selalu dijawab kosong).
export const AGY_MODE = String(process.env.AGY_MODE || 'acp').trim().toLowerCase() === 'print' ? 'print' : 'acp';
const MAX_RAW_OUT = 256 * 1024; // batasi tail buffer raw_output di RAM untuk tugas berdurasi lama

// ---------- agyPrompt (async, jalan di sandbox) ----------
export function agyPrompt(slug, text, model, conversationId) {
  return new Promise(async (resolve) => {
    const args = ['-p', text, '--output-format', 'json', '--dangerously-skip-permissions'];
    if (model) args.push('--model', model);
    if (conversationId) args.push('--conversation', conversationId);
    let proc;
    try {
      proc = await spawnInSandbox(slug, [AGY_BIN_IN_SANDBOX, ...args], {
        timeoutMs: PROMPT_MAX_MIN > 0 ? PROMPT_MAX_MIN * 60 * 1000 : 0,
        onTimeout: () => killAgy(slug),
      });
    } catch (e) {
      resolve({ status: 'ERROR', response: String(e.message || e), error: String(e) });
      return;
    }
    let out = '';
    const appendOut = (s) => { out += s; if (out.length > MAX_RAW_OUT) out = out.slice(-MAX_RAW_OUT); };
    proc.stdout.on('data', (d) => appendOut(d.toString()));
    proc.stderr.on('data', (d) => appendOut(d.toString()));
    proc.on('error', (e) => resolve({ status: 'ERROR', response: String(e.message || e), error: String(e) }));
    proc.on('close', () => {
      const lim = detectLimit(out);
      const m = out.match(/\{[\s\S]*\}/);
      if (m) { try { const j = JSON.parse(m[0]); j.limitDetected = lim; j.raw_output = out; resolve(j); return; } catch {} }
      resolve({ status: 'ERROR', response: out.trim() || '(tidak ada output)', error: 'parse', limitDetected: lim, raw_output: out });
    });
  });
}

// ---------- agyPromptStream: sama dengan agyPrompt tapi --output-format stream-json ----------
// onEvent(ev) menerima event netral (lihat acpClient.js): tool / delta / think (durasi mikir tanpa teks).
export function agyPromptStream(slug, text, model, conversationId, onEvent, signal) {
  return new Promise(async (resolve) => {
    if (signal?.aborted) { resolve({ status: 'CANCELLED', response: '', cancelled: true }); return; }
    const args = ['-p', text, '--output-format', 'stream-json', '--dangerously-skip-permissions'];
    if (model) args.push('--model', model);
    if (conversationId) args.push('--conversation', conversationId);
    let proc;
    let timedOut = null; // 'idle' | 'max' | null
    try {
      proc = await spawnInSandbox(slug, [AGY_BIN_IN_SANDBOX, ...args], {
        timeoutMs: PROMPT_MAX_MIN > 0 ? PROMPT_MAX_MIN * 60 * 1000 : 0,
        idleTimeoutMs: PROMPT_IDLE_MIN > 0 ? PROMPT_IDLE_MIN * 60 * 1000 : 0,
        onTimeout: (reason) => { timedOut = reason || 'max'; killAgy(slug); },
      });
    } catch (e) {
      resolve({ status: 'ERROR', response: String(e.message || e), error: String(e) });
      return;
    }
    let out = '', buf = '', result = null, convId = null, usage = null, settled = false, answerStep = null;
    const appendOut = (s) => { out += s; if (out.length > MAX_RAW_OUT) out = out.slice(-MAX_RAW_OUT); };
    const stop = () => { try { proc.kill('SIGKILL'); } catch {} killAgy(slug); };
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    const emit = (ev) => { try { onEvent && onEvent(ev); } catch {} };
    const handleLine = (line) => {
      line = line.trim(); if (!line) return;
      let ev; try { ev = JSON.parse(line); } catch { return; }
      const prevConv = convId;
      if (ev.conversation_id) convId = ev.conversation_id;
      const su = ev.step_update;
      if (su?.conversation_id) convId = su.conversation_id;
      if (convId && convId !== prevConv) emit({ kind: 'session', id: convId });
      if (su?.usage) usage = su.usage;
      if (ev.event === 'result') result = ev.result;
      if (!su) return;
      const idx = su.step_index;
      if (su.step_type === 'tool') {
        emit({
          kind: 'tool', id: idx, name: su.tool_name || '', params: su.tool_info?.parameters || {},
          status: su.state === 'DONE' ? 'done' : 'running', duration: su.duration_seconds ?? null,
          output: su.tool_info?.output ? String(su.tool_info.output).slice(0, 1500) : null,
        });
      } else if (su.step_type === 'agent_response') {
        if (su.text_delta) { answerStep = idx; emit({ kind: 'delta', text: su.text_delta }); }
        else if (su.state === 'DONE' && idx !== answerStep) {
          // langkah "mikir" sebelum memakai tool (mode print tidak membuka teks thinking-nya, hanya durasi & token)
          emit({ kind: 'think', id: idx, duration: su.duration_seconds ?? null, thinkingTokens: su.usage?.thinking_tokens ?? null });
        }
      }
    };
    proc.stdout.on('data', (d) => {
      const s = d.toString(); appendOut(s); buf += s;
      let i; while ((i = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    proc.stderr.on('data', (d) => appendOut(d.toString()));
    proc.on('error', (e) => { if (!settled) { settled = true; resolve({ status: 'ERROR', response: String(e.message || e), error: String(e) }); } });
    proc.on('close', () => {
      if (settled) return;
      settled = true;
      if (buf) handleLine(buf);
      const lim = detectLimit(out);
      if (result) { resolve({ ...result, conversation_id: result.conversation_id || convId, usage: result.usage || usage, limitDetected: lim, raw_output: out }); return; }
      if (timedOut) {
        const msg = timedOut === 'idle'
          ? `Tidak ada aktivitas dari AI selama ${PROMPT_IDLE_MIN} menit (kemungkinan proses macet). Kirim "lanjutkan" jika tugas belum selesai.`
          : `Batas waktu maksimal eksekusi (${PROMPT_MAX_MIN} menit) tercapai. Kirim "lanjutkan" untuk meneruskan pekerjaan.`;
        resolve({ status: 'ERROR', timedOut, response: msg, conversation_id: convId, error: `timeout:${timedOut}`, limitDetected: lim, raw_output: out });
        return;
      }
      resolve({ status: 'ERROR', response: out.replace(/\{"event"[^\n]*\n?/g, '').trim() || '(tidak ada output)', conversation_id: convId, error: 'parse', limitDetected: lim, raw_output: out });
    });
  });
}

// ---------- Warm Persistent `agy acp` Pool + Pre-Warm ----------
// Menjaga proses `agy acp` tetap hangat di RAM lintas giliran (seperti `agy` langsung di terminal),
// sehingga tidak perlu cold-boot binary 375 MB + loadCodeAssist + fetchAvailableModels di setiap pesan.
const MAX_WARM_ACP = Math.max(1, parseInt(process.env.AGY_WARM_POOL_MAX || '4', 10) || 4);
const WARM_IDLE_MS = Math.max(60_000, (parseFloat(process.env.AGY_WARM_IDLE_MIN || '20') || 20) * 60 * 1000);
const DRAFT_IDLE_MS = 5 * 60 * 1000;
const acpPool = new Map(); // slug -> { worker, spawnPromise, busy, preparing, closed, authKey, lastUsedAt, idleTimer, draftTimer, isDraft }

function currentAuthKey() {
  const email = whoamiEmail();
  return email ? `${authGeneration}:${email}` : '';
}

function clearEntryTimers(entry) {
  if (!entry) return;
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
  if (entry.draftTimer) { clearTimeout(entry.draftTimer); entry.draftTimer = null; }
}

export function closeWarmSession(slug, { killContainer = false, immediate = false } = {}) {
  const clean = slugify(slug || 'default');
  const entry = acpPool.get(clean);
  if (entry) {
    entry.closed = true;
    acpPool.delete(clean);
    clearEntryTimers(entry);
    if (entry.worker) {
      const w = entry.worker;
      if (immediate) {
        w.killNow();
      } else {
        w.close().then(({ forced }) => {
          if (forced && !acpPool.has(clean)) {
            try { killAgy(clean); } catch {}
          }
        }).catch(() => {});
      }
    }
  }
  if (killContainer) {
    try { killAgy(clean); } catch {}
  }
}

export function closeAllWarmSessions({ immediate = false } = {}) {
  for (const slug of [...acpPool.keys()]) {
    closeWarmSession(slug, { killContainer: immediate, immediate });
  }
}

// Tutup worker hangat otomatis bila container sandbox-nya di-stop / reset / terkena reaper
onSandboxStop((slug) => closeWarmSession(slug));

function evictOverflowIdleWorkers(exceptSlug = '') {
  const idleEntries = [...acpPool.entries()]
    .filter(([k, e]) => k !== exceptSlug && !e.busy && !e.preparing && !e.spawnPromise)
    .sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
  while (acpPool.size > MAX_WARM_ACP && idleEntries.length) {
    const [victimSlug] = idleEntries.shift();
    closeWarmSession(victimSlug);
  }
}

function armWarmIdleTimer(slug, entry) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (acpPool.get(slug) === entry && !entry.busy && !entry.preparing && !entry.closed) {
      closeWarmSession(slug);
    }
  }, WARM_IDLE_MS);
  entry.idleTimer.unref?.();
}

function armDraftCleanupTimer(slug, entry) {
  if (entry.draftTimer) clearTimeout(entry.draftTimer);
  entry.draftTimer = setTimeout(async () => {
    if (acpPool.get(slug) !== entry || entry.busy || entry.preparing || entry.closed) return;
    const sessionDir = path.join(BASE, slug);
    const draftMarker = path.join(sessionDir, '.draft');
    const stateFile = path.join(sessionDir, 'state.json');
    if (!fs.existsSync(draftMarker) || fs.existsSync(stateFile)) return;
    const preCreatedSid = entry.worker && !entry.worker.hasRunTurn() ? entry.worker.getSessionId() : null;
    closeWarmSession(slug, { immediate: true });
    await resetSandbox(slug).catch(() => {});
    if (preCreatedSid) deleteConversationData(preCreatedSid);
    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch {}
  }, DRAFT_IDLE_MS);
  entry.draftTimer.unref?.();
}

async function acquireWarmWorker(slug, authKey, { isDraft = false } = {}) {
  const existing = acpPool.get(slug);
  if (existing) {
    if (!existing.closed && existing.authKey === authKey && !existing.worker?.isDead()) {
      if (existing.spawnPromise) {
        try { await existing.spawnPromise; } catch {}
      }
      if (!existing.closed && acpPool.get(slug) === existing && existing.worker && !existing.worker.isDead()) {
        return { entry: existing, reused: true };
      }
    }
    if (acpPool.get(slug) === existing) {
      closeWarmSession(slug, { immediate: true });
    }
  }

  const entry = {
    worker: null,
    spawnPromise: null,
    busy: false,
    preparing: false,
    closed: false,
    authKey,
    lastUsedAt: Date.now(),
    idleTimer: null,
    draftTimer: null,
    isDraft,
  };
  acpPool.set(slug, entry);
  evictOverflowIdleWorkers(slug);

  entry.spawnPromise = (async () => {
    const proc = await spawnInSandbox(slug, [AGY_BIN_IN_SANDBOX, 'acp', '--dangerously-skip-permissions']);
    const worker = createAcpWorker(proc, {
      cwd: SANDBOX_HOME,
      brainDir: path.join(AGY_CLI_DIR, 'brain'),
      log: (s) => console.warn(`[agy acp ${slug}] ${s}`),
    });
    if (entry.closed || acpPool.get(slug) !== entry) {
      worker.close().then(({ forced }) => {
        if (forced && !acpPool.has(slug)) {
          try { killAgy(slug); } catch {}
        }
      }).catch(() => {});
      throw new Error('ACP worker dibatalkan saat proses mulai');
    }
    entry.worker = worker;
    return worker;
  })();

  try {
    await entry.spawnPromise;
    return { entry, reused: false };
  } catch (e) {
    if (acpPool.get(slug) === entry) acpPool.delete(slug);
    throw e;
  } finally {
    entry.spawnPromise = null;
  }
}

/**
 * Pre-warm container + proses `agy acp` di latar belakang (saat user membuka chat lama,
 * baru ganti akun, atau mulai mengetik di layar Chat Baru).
 */
export async function prewarmAgyChat(rawSlug, { model, isDraft = false } = {}) {
  if (AGY_MODE === 'print' || loginState) return { ok: false, reason: 'unavailable' };
  const authKey = currentAuthKey();
  if (!authKey) return { ok: false, reason: 'not_logged_in' };
  if (isQueueFull()) return { ok: false, reason: 'queue_full' };

  const slug = slugify(rawSlug || 'default');
  if (!slug || slug === 'default') return { ok: false, reason: 'invalid_slug' };

  const sessionDir = path.join(BASE, slug);
  const stateFile = path.join(sessionDir, 'state.json');
  const hasState = fs.existsSync(stateFile);

  if (!hasState && !isDraft) {
    return { ok: false, reason: 'no_session' };
  }

  const st = hasState ? readState(slug) : {};
  if (hasState && st.provider && st.provider !== 'agy') {
    return { ok: false, reason: 'not_agy' };
  }

  const cur = acpPool.get(slug);
  if (cur?.busy || cur?.preparing) return { ok: true, busy: !!cur.busy, preparing: !!cur.preparing };

  if (!hasState && isDraft) {
    topicDir(slug);
    try { fs.writeFileSync(path.join(sessionDir, '.draft'), String(Date.now())); } catch {}
  }

  let entry = null;
  try {
    ({ entry } = await acquireWarmWorker(slug, authKey, { isDraft: !hasState && isDraft }));
    if (entry.busy || entry.closed || acpPool.get(slug) !== entry) {
      return { ok: true, busy: !!entry.busy };
    }
    entry.preparing = true;
    const targetModel = model || st.model || DEFAULT_MODEL;
    await entry.worker.prepareSession({
      conversationId: st.conversation_id || null,
      model: targetModel,
    });
    if (entry.busy || entry.closed || acpPool.get(slug) !== entry) {
      return { ok: true, busy: !!entry.busy };
    }
    entry.lastUsedAt = Date.now();
    touchSandbox(slug);
    if (!hasState && isDraft) armDraftCleanupTimer(slug, entry);
    else armWarmIdleTimer(slug, entry);
    return { ok: true, warm: true, sessionId: entry.worker.getSessionId() };
  } catch (e) {
    if (entry && acpPool.get(slug) === entry && !entry.busy) {
      closeWarmSession(slug);
    }
    return { ok: false, error: String(e?.message || e) };
  } finally {
    if (entry) entry.preparing = false;
  }
}

export function isDraftSessionDir(slug) {
  const sessionDir = path.join(BASE, slug);
  return fs.existsSync(path.join(sessionDir, '.draft')) && !fs.existsSync(path.join(sessionDir, 'state.json'));
}

export function clearDraftMarker(slug) {
  try { fs.unlinkSync(path.join(BASE, slug, '.draft')); } catch {}
}

// ---------- agyPromptAcp: 1 giliran lewat `agy acp` persisten di sandbox ----------
// Hasil sama bentuknya dengan agyPromptStream. Tambahan: onQuestion(question) → Promise<{action, content}>
// dipanggil saat AI memakai ask_question; selama menunggu, idle/max timeout dijeda.
export async function agyPromptAcp(slug, text, model, conversationId, onEvent, signal, { onQuestion } = {}) {
  if (signal?.aborted) return { status: 'CANCELLED', response: '', cancelled: true };
  clearDraftMarker(slug);

  const authKey = currentAuthKey();
  const maxMs = PROMPT_MAX_MIN > 0 ? PROMPT_MAX_MIN * 60 * 1000 : 0;
  const idleMs = PROMPT_IDLE_MIN > 0 ? PROMPT_IDLE_MIN * 60 * 1000 : 0;

  for (let attempt = 0; attempt < 2; attempt++) {
    let entry;
    let reused = false;
    try {
      ({ entry, reused } = await acquireWarmWorker(slug, authKey));
    } catch (e) {
      return { status: 'ERROR', response: String(e.message || e), error: String(e) };
    }

    clearEntryTimers(entry);
    entry.busy = true;
    entry.isDraft = false;
    entry.lastUsedAt = Date.now();

    let timedOut = null; // 'idle' | 'max' | null
    let paused = false;
    let maxTimer = null;
    let idleTimer = null;
    let maxRemaining = maxMs;
    let maxStartedAt = Date.now();
    let emittedAnything = false;

    const clearTurnTimers = () => {
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const triggerTimeout = (reason) => {
      if (timedOut) return;
      timedOut = reason || 'max';
      clearTurnTimers();
      closeWarmSession(slug, { killContainer: true, immediate: true });
    };
    const armIdle = () => {
      if (!idleMs || timedOut || paused) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerTimeout('idle'), idleMs);
    };
    const pauseTimers = () => {
      if (timedOut || paused) return;
      paused = true;
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; maxRemaining -= Date.now() - maxStartedAt; }
    };
    const resumeTimers = () => {
      if (timedOut || !paused) return;
      paused = false;
      touchSandbox(slug);
      if (maxMs) {
        maxStartedAt = Date.now();
        maxTimer = setTimeout(() => triggerTimeout('max'), Math.max(5000, maxRemaining));
      }
      armIdle();
    };
    const bumpActivity = () => {
      if (timedOut || paused) return;
      touchSandbox(slug);
      armIdle();
    };

    if (maxMs) maxTimer = setTimeout(() => triggerTimeout('max'), maxMs);
    if (idleMs) armIdle();

    const onAbortHard = () => {
      // Beri kesempatan 1,2 dtk bagi `session/cancel` JSON-RPC sebelum kill paksa bila masih menggantung
      setTimeout(() => closeWarmSession(slug, { killContainer: true, immediate: true }), 1200).unref?.();
    };
    if (signal) {
      if (signal.aborted) {
        clearTurnTimers();
        closeWarmSession(slug, { killContainer: true, immediate: true });
        return { status: 'CANCELLED', response: '', cancelled: true };
      }
      signal.addEventListener('abort', onAbortHard, { once: true });
    }

    const wrappedOnEvent = (ev) => {
      if (ev.kind !== 'session') emittedAnything = true;
      bumpActivity();
      onEvent?.(ev);
    };

    let r;
    try {
      r = await entry.worker.runTurn({
        text,
        model,
        conversationId,
        onEvent: wrappedOnEvent,
        signal,
        onActivity: bumpActivity,
        onQuestion: onQuestion && (async (q) => {
          pauseTimers();
          try { return await onQuestion(q); } finally { resumeTimers(); }
        }),
      });
    } finally {
      clearTurnTimers();
      signal?.removeEventListener('abort', onAbortHard);
      entry.busy = false;
      entry.lastUsedAt = Date.now();
    }

    // Jika worker hangat mati tepat sebelum giliran mulai (termasuk saat prepareSession), coba ulang sekali dengan worker segar
    if (attempt === 0 && !emittedAnything && r.status === 'ERROR' && r.closed && !timedOut && !signal?.aborted) {
      closeWarmSession(slug, { immediate: true });
      continue;
    }

    const raw = `${r.stderr || ''}${r.error ? `\n${r.error}` : ''}`;
    const lim = r.status === 'SUCCESS' ? null : detectLimit(raw);

    if (signal?.aborted || r.status === 'CANCELLED') {
      closeWarmSession(slug, { killContainer: true, immediate: true });
      return { status: 'CANCELLED', response: '', cancelled: true, conversation_id: r.conversation_id };
    }
    if (timedOut && r.status !== 'SUCCESS') {
      closeWarmSession(slug, { killContainer: true, immediate: true });
      const msg = timedOut === 'idle'
        ? `Tidak ada aktivitas dari AI selama ${PROMPT_IDLE_MIN} menit (kemungkinan proses macet). Kirim "lanjutkan" jika tugas belum selesai.`
        : `Batas waktu maksimal eksekusi (${PROMPT_MAX_MIN} menit) tercapai. Kirim "lanjutkan" untuk meneruskan pekerjaan.`;
      return { status: 'ERROR', timedOut, response: msg, conversation_id: r.conversation_id, error: `timeout:${timedOut}`, limitDetected: lim, raw_output: raw };
    }
    if (r.status !== 'SUCCESS' || entry.worker?.isDead()) {
      closeWarmSession(slug, { killContainer: r.status !== 'SUCCESS', immediate: true });
      if (r.status === 'ERROR' && !r.response) {
        r.response = (r.stderr || '').trim().slice(-2000) || '(tidak ada output)';
      }
      return { ...r, limitDetected: lim, raw_output: raw };
    }

    // Sukses! Pertahankan proses `agy acp` tetap hidup & hangat untuk pesan berikutnya di obrolan ini
    touchSandbox(slug);
    armWarmIdleTimer(slug, entry);
    return { ...r, limitDetected: null, raw_output: raw };
  }

  return { status: 'ERROR', response: 'Gagal menyiapkan sesi Antigravity.', error: 'retry_exhausted' };
}

// Pilih mode sesuai AGY_MODE (acp default, print cadangan)
export function agyPromptLive(slug, text, model, conversationId, onEvent, signal, opts = {}) {
  return AGY_MODE === 'print'
    ? agyPromptStream(slug, text, model, conversationId, onEvent, signal)
    : agyPromptAcp(slug, text, model, conversationId, onEvent, signal, opts);
}

// ---------- antrean global FIFO (MAX_PARALLEL default 2) ----------
// Satu antrean untuk semua chat supaya adil (siapa duluan, dia duluan).
// Job yang dibatalkan saat masih menunggu langsung dikeluarkan dari antrean (tidak pernah dijalankan).
export const MAX_PARALLEL = Math.max(1, parseInt(process.env.AGY_MAX_PARALLEL || '2', 10) || 2);
let running = 0;
const queue = []; // { slug, fn, resolve, signal }
const cancelledResult = () => ({ status: 'CANCELLED', response: '', cancelled: true });
function pump() {
  while (running < MAX_PARALLEL && queue.length) {
    const job = queue.shift();
    if (job.signal?.aborted) { job.resolve(cancelledResult()); continue; }
    running++;
    Promise.resolve().then(job.fn)
      .then((r) => job.resolve(r))
      .catch((e) => job.resolve({ status: 'ERROR', response: String(e.message || e) }))
      .finally(() => { running--; pump(); });
  }
}
export function runQueued(slug, fn, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(cancelledResult()); return; }
    const job = { slug, fn, resolve, signal };
    signal?.addEventListener('abort', () => {
      const i = queue.indexOf(job);
      if (i >= 0) { queue.splice(i, 1); resolve(cancelledResult()); }
    }, { once: true });
    queue.push(job);
    pump();
  });
}
export const runningCount = () => running;
export const queuedCount = () => queue.length;
export const queuedSlugs = () => queue.map((j) => j.slug);
export const isQueueFull = () => running >= MAX_PARALLEL;

// ---------- models & quota (via sandbox, async — tidak memblokir event loop) ----------
async function execAgyDefault(args, timeout) {
  const container = await ensureSandbox('default');
  return new Promise((resolve) => {
    execFile('docker', ['exec', '-i', '-w', '/home/AntiGPT', container, AGY_BIN_IN_SANDBOX, ...args],
      { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve({ ok: !err, stdout: stdout || '' }));
  });
}
export async function listModels() {
  let r;
  try { r = await execAgyDefault(['models'], 60000); }
  catch (e) { console.error('[agy] listModels: sandbox gagal disiapkan:', e.message); return []; }
  return r.stdout.split('\n').filter((l) => l.includes('\t')).map((l) => {
    const [id, ...rest] = l.split('\t');
    return { id: id.trim(), name: rest.join(' ').trim() || id.trim() };
  });
}
export async function getQuota() {
  let r;
  try { r = await execAgyDefault(['-p', '/usage', '--output-format', 'json'], 90000); }
  catch (e) { console.error('[agy] getQuota: sandbox gagal disiapkan:', e.message); return null; }
  if (r.ok && r.stdout) {
    try { const g = JSON.parse(r.stdout)?.command?.data?.groups; if (Array.isArray(g)) return g; } catch {}
  }
  return null;
}

// ---------- login state machine (persis /login bot.js, tapi agy jalan di sandbox) ----------
let loginState = null; // { proc, poll, timeout, url, status, email, hadOld }
export const getLoginState = () => loginState && { status: loginState.status, url: loginState.url, email: loginState.email };
let lastLoginResult = null;
export const getLastLoginResult = () => lastLoginResult;

function loginCleanup(restoreOld) {
  if (!loginState) return;
  try { clearInterval(loginState.poll); } catch {}
  try { clearTimeout(loginState.timeout); } catch {}
  try { loginState.proc.kill('SIGKILL'); } catch {}
  try { killAgy('default'); } catch {}
  if (restoreOld && loginState.hadOld) authRestore();
  loginState = null;
}

export async function startLogin() {
  if (loginState) return { ok: false, error: 'Masih ada proses login berjalan.', ...getLoginState() };
  const hadOld = hasAnyToken();
  authGeneration++;
  closeAllWarmSessions({ immediate: true });
  authBackupAndRemove();
  let proc;
  try {
    await ensureSandbox('default');
    // login interaktif butuh pty: bungkus agy dengan `script` di dalam container
    proc = spawn('docker', ['exec', '-i',
      '-e', 'TERM=xterm',
      getSafeContainerName('default'),
      'script', '-qfc', `stty cols 2000 rows 50 2>/dev/null; ${AGY_BIN_IN_SANDBOX}`, '/dev/null'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    if (hadOld) authRestore();
    return { ok: false, error: `Gagal menyiapkan sandbox login: ${e.message}` };
  }
  loginState = { proc, poll: null, timeout: null, url: null, status: 'preparing', email: null, hadOld };
  lastLoginResult = null;
  const st = loginState;
  let out = '';
  proc.stdin?.on('error', () => {});
  proc.stdout.on('data', (d) => {
    out += d;
    if (!st.url) { const u = extractLoginUrl(out); if (u) { st.url = u; st.status = 'waiting'; } }
  });
  proc.stderr.on('data', (d) => { out += d; });
  // Enter untuk pilih opsi pertama di welcome screen (sama dgn bot.js)
  setTimeout(() => { try { proc.stdin.write('\r'); } catch {} }, 2500);
  setTimeout(() => { try { if (!st.url) proc.stdin.write('\r'); } catch {} }, 6000);

  st.poll = setInterval(() => {
    if (loginState !== st) return;
    const email = whoamiEmail();
    if (email) {
      authGeneration++;
      loginCleanup(false);
      authDropBackups();
      closeAllWarmSessions({ immediate: true });
      lastLoginResult = { status: 'success', email };
      for (const fn of loginSuccessHooks) {
        try { fn(email); } catch {}
      }
    } else if (!st.url && Date.now() - st.started > 30000) {
      authGeneration++;
      loginCleanup(true);
      lastLoginResult = { status: 'failed', error: 'Gagal mengambil link login. Coba lagi.', raw: stripAnsi(out).slice(-800) };
    }
  }, 1500);
  st.started = Date.now();
  st.timeout = setTimeout(() => {
    if (loginState !== st) return;
    authGeneration++;
    loginCleanup(true);
    lastLoginResult = { status: 'timeout', error: 'Waktu login habis (5 menit). Akun lama tetap dipakai.' };
  }, 5 * 60 * 1000);
  return { ok: true, status: 'preparing' };
}

// Beberapa versi CLI minta user paste kode otorisasi setelah login
export function submitLoginCode(code) {
  if (!loginState) return { ok: false, error: 'Tidak ada proses login.' };
  try { loginState.proc.stdin.write(String(code).trim() + '\r'); return { ok: true }; }
  catch (e) { return { ok: false, error: e.message }; }
}
export function cancelLogin() {
  if (!loginState) return { ok: false, error: 'Tidak ada proses login.' };
  authGeneration++;
  loginCleanup(true);
  lastLoginResult = { status: 'cancelled' };
  return { ok: true };
}
export function logout() {
  if (loginState) return { ok: false, error: 'Selesaikan/batalkan proses login dulu.' };
  const email = whoamiEmail();
  if (!email) return { ok: false, error: 'Memang belum login.' };
  authGeneration++;
  closeAllWarmSessions({ immediate: true });
  authBackupAndRemove();
  return { ok: true, email };
}
