/**
 * server/hermes/workspaceMemory.js — File-Based Session Memory (.memory/) untuk AntiGPT.
 *
 * Struktur Folder per Sesi AntiGPT (server/sessions/<slug> <-> /home/AntiGPT):
 * /home/AntiGPT/
 * ├── AGENTS.md
 * ├── project/
 * │   └── uploads/
 * └── .memory/
 *     ├── decisions.md
 *     ├── project_context.md
 *     ├── notes.md
 *     ├── todos.json
 *     ├── last_turn.json
 *     ├── turn_traces.json
 *     └── raw/
 *         └── chat_YYYY-MM-DD.jsonl
 */

const fs = require("fs");
const path = require("path");
const { SESSIONS_BASE, SANDBOX_HOME, slugifySession, sessionWorkspacePath } = require("./paths");
const { isInside, resolveInWorkspace } = require("./lib/pathGuard");
const { writeTextAtomic } = require("./lib/atomicFile");

function getSafeSessionId(sessionId) {
  return slugifySession(sessionId || "sesi");
}

function ensureRealDirInside(dir, baseDir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      let target = null;
      try {
        target = fs.realpathSync(dir);
      } catch (_) {}
      if (!target || !isInside(target, fs.realpathSync(baseDir))) {
        fs.unlinkSync(dir);
      }
    } else if (!st.isDirectory()) {
      fs.rmSync(dir, { force: true });
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function ensureWorkspaceStructure(sessionId) {
  const safeSession = getSafeSessionId(sessionId);
  const baseDir = sessionWorkspacePath(safeSession);
  const projectDir = path.join(baseDir, "project");
  const uploadsDir = path.join(projectDir, "uploads");
  const memoryDir = path.join(baseDir, ".memory");
  const rawDir = path.join(memoryDir, "raw");

  const decisionsFile = path.join(memoryDir, "decisions.md");
  const projectContextFile = path.join(memoryDir, "project_context.md");
  const notesFile = path.join(memoryDir, "notes.md");

  if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
  for (const dir of [projectDir, uploadsDir, memoryDir, rawDir]) {
    ensureRealDirInside(dir, baseDir);
  }

  if (!fs.existsSync(decisionsFile)) {
    const defaultDecisions = [
      "# 📋 Catatan Pilihan & Keputusan User",
      "Dokumen ini mencatat kesepakatan, pilihan pendekatan, atau preferensi yang ditentukan user.",
      "AI akan selalu mengingat poin-poin di bawah ini dalam percakapan.",
      "",
      "---",
      ""
    ].join("\n");
    fs.writeFileSync(decisionsFile, defaultDecisions, "utf-8");
  }

  if (!fs.existsSync(projectContextFile)) {
    const defaultContext = [
      "# 🛠️ Konteks & Status Proyek Aktif",
      "- Status: Belum ada proyek aktif",
      "- File Utama: -",
      "- Service / Port Aktif: -",
      "- Catatan Terakhir: Sesi baru dimulai",
      ""
    ].join("\n");
    fs.writeFileSync(projectContextFile, defaultContext, "utf-8");
  }

  if (!fs.existsSync(notesFile)) {
    fs.writeFileSync(notesFile, "", "utf-8");
  }

  return {
    baseDir,
    workDir: projectDir,
    projectDir,
    uploadsDir,
    memoryDir,
    rawDir,
    decisionsFile,
    projectContextFile,
    notesFile,
    sandbox: {
      base: SANDBOX_HOME,
      project: `${SANDBOX_HOME}/project`,
      uploads: `${SANDBOX_HOME}/project/uploads`,
      memory: `${SANDBOX_HOME}/.memory`,
      decisions: `${SANDBOX_HOME}/.memory/decisions.md`,
      projectContext: `${SANDBOX_HOME}/.memory/project_context.md`,
      notes: `${SANDBOX_HOME}/.memory/notes.md`,
      raw: `${SANDBOX_HOME}/.memory/raw`
    }
  };
}

function clearWorkspaceMemory(sessionId) {
  const safeSession = getSafeSessionId(sessionId);
  const baseDir = sessionWorkspacePath(safeSession);
  const memoryDir = path.join(baseDir, ".memory");
  invalidateMemorySnapshot(safeSession);
  try {
    if (fs.existsSync(memoryDir) && isInside(memoryDir, baseDir)) {
      fs.rmSync(memoryDir, { recursive: true, force: true });
      return 1;
    }
  } catch (_) {}
  return 0;
}

function appendRawLog(sessionId, role, text, extra = {}) {
  try {
    const { rawDir } = ensureWorkspaceStructure(sessionId);
    const dateStr = new Date().toISOString().slice(0, 10);
    const logFile = path.join(rawDir, `chat_${dateStr}.jsonl`);
    const entry = {
      timestamp: new Date().toISOString(),
      role,
      content: String(text || ""),
      ...extra
    };
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\n", "utf-8");
  } catch (err) {
    console.warn(`[Workspace Memory] Gagal mencatat raw log chat sesi ${sessionId}:`, err.message);
  }
}

const ACTIVE_DECISION_RE = /^- \*\*\[/;
const REVOKED_DECISION_RE = /^- ~~\*\*\[/;
const DECISIONS_INJECT_BUDGET = 4000;

function oneLine(text) {
  return String(text || "").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function parseDecisions(content) {
  const lines = content.split("\n");
  const entries = [];
  lines.forEach((line, lineIdx) => {
    const active = ACTIVE_DECISION_RE.test(line);
    if (active || REVOKED_DECISION_RE.test(line)) {
      entries.push({ id: entries.length + 1, lineIdx, active, line });
    }
  });
  return { lines, entries };
}

function nowStamp() {
  return new Date().toISOString().slice(0, 16).replace("T", " ");
}

function listActiveDecisions(sessionId) {
  const { decisionsFile } = ensureWorkspaceStructure(sessionId);
  const { entries } = parseDecisions(fs.readFileSync(decisionsFile, "utf-8"));
  return entries
    .filter((e) => e.active)
    .map((e) => {
      const m = e.line.match(/^- \*\*\[[^\]]*\] \[([^\]]*)\]\*\*: (.*)$/);
      return { id: e.id, category: m ? m[1] : "Umum", text: m ? m[2] : e.line.slice(2) };
    });
}

function revokeDecision(sessionId, id, reason = "") {
  const { decisionsFile } = ensureWorkspaceStructure(sessionId);
  const num = Number(id);
  if (!Number.isInteger(num) || num < 1) throw new Error("ID keputusan harus berupa angka bulat >= 1.");

  const { lines, entries } = parseDecisions(fs.readFileSync(decisionsFile, "utf-8"));
  const target = entries.find((e) => e.id === num);
  if (!target) throw new Error(`Keputusan #${num} tidak ditemukan.`);
  if (!target.active) throw new Error(`Keputusan #${num} sudah dicabut sebelumnya.`);

  const why = oneLine(reason);
  lines[target.lineIdx] = `- ~~${target.line.slice(2)}~~ _(dicabut ${nowStamp()}${why ? `: ${why}` : ""})_`;
  writeTextAtomic(decisionsFile, lines.join("\n"));
  return { id: num, text: target.line.slice(2) };
}

function recordDecision(sessionId, decision, category = "Umum", supersedes = null) {
  const { decisionsFile } = ensureWorkspaceStructure(sessionId);
  const cleanDecision = oneLine(decision);
  const cleanCategory = oneLine(category).replace(/[\[\]]/g, "") || "Umum";
  if (!cleanDecision) throw new Error("Teks keputusan (decision) tidak boleh kosong.");

  let replaced = null;
  if (supersedes !== null && supersedes !== undefined && supersedes !== "") {
    replaced = revokeDecision(sessionId, supersedes, "digantikan keputusan baru");
  }

  const content = fs.readFileSync(decisionsFile, "utf-8");
  const id = parseDecisions(content).entries.length + 1;
  const entry = `- **[${nowStamp()}] [${cleanCategory}]**: ${cleanDecision}`;
  const prefix = content.endsWith("\n") || content === "" ? "" : "\n";
  fs.appendFileSync(decisionsFile, `${prefix}${entry}\n`, "utf-8");
  return { success: true, id, entry: `#${id} ${entry.slice(2)}`, replaced, file: decisionsFile };
}

function updateProjectContext(sessionId, { summary, active_files, active_services, status = "Aktif" }) {
  const { projectContextFile } = ensureWorkspaceStructure(sessionId);
  const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ");
  const filesList = Array.isArray(active_files) && active_files.length > 0
    ? active_files.map((f) => `  - \`${f}\``).join("\n")
    : "  - (tidak ada file aktif spesifik)";
  const servicesStr = active_services ? String(active_services).trim() : "-";
  const summaryStr = summary ? String(summary).trim() : "-";

  const content = [
    "# 🛠️ Konteks & Status Proyek Aktif",
    `*Terakhir diperbarui: ${nowStr}*`,
    "",
    `- **Status Proyek**: ${status}`,
    `- **Ringkasan**: ${summaryStr}`,
    `- **File Utama / Aktif**:`,
    filesList,
    `- **Service / Port Aktif**: ${servicesStr}`,
    ""
  ].join("\n");

  writeTextAtomic(projectContextFile, content);
  return { success: true, file: projectContextFile };
}

const SEARCH_STOPWORDS = new Set([
  "yang", "dan", "di", "ke", "dari", "itu", "ini", "apa", "kita", "kamu", "aku", "saya", "untuk",
  "dengan", "pada", "adalah", "ada", "atau", "tadi", "kemarin", "dulu", "waktu", "lalu", "tentang",
  "the", "and", "for", "was", "what", "did", "we", "you", "about"
]);
const SEARCH_SNIPPET_CHARS = 600;
const SEARCH_MAX_LIMIT = 20;
const SEARCH_MAX_SCANNED_LINES = 20_000;

function tokenizeQuery(query) {
  const all = [...new Set(String(query || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])].filter((t) => t.length >= 2);
  const meaningful = all.filter((t) => !SEARCH_STOPWORDS.has(t));
  return meaningful.length > 0 ? meaningful : all;
}

function buildSnippet(content, lower, tokens) {
  if (content.length <= SEARCH_SNIPPET_CHARS) return content;
  let pos = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t);
    if (i !== -1 && (pos === -1 || i < pos)) pos = i;
  }
  const start = Math.max(0, Math.min(pos - Math.floor(SEARCH_SNIPPET_CHARS / 3), content.length - SEARCH_SNIPPET_CHARS));
  const end = start + SEARCH_SNIPPET_CHARS;
  return `${start > 0 ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`;
}

function searchRawMemory(sessionId, query, limit = 5) {
  const { rawDir } = ensureWorkspaceStructure(sessionId);
  if (!fs.existsSync(rawDir)) return [];

  const phrase = String(query || "").toLowerCase().trim();
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const maxResults = Math.min(Math.max(Math.floor(Number(limit)) || 5, 1), SEARCH_MAX_LIMIT);
  const minMatched = Math.max(1, Math.ceil(tokens.length / 2));
  const now = Date.now();

  const files = fs
    .readdirSync(rawDir)
    .filter((f) => f.startsWith("chat_") && f.endsWith(".jsonl"))
    .sort()
    .reverse();

  const candidates = [];
  let scanned = 0;

  outer: for (const file of files) {
    let lines;
    try {
      lines = fs.readFileSync(path.join(rawDir, file), "utf-8").split("\n");
    } catch (_) {
      continue;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      if (++scanned > SEARCH_MAX_SCANNED_LINES) break outer;
      const rawLower = lines[i].toLowerCase();
      if (!tokens.some((t) => rawLower.includes(t))) continue;

      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch (_) {
        continue;
      }
      if (!entry || typeof entry.content !== "string") continue;
      const lower = entry.content.toLowerCase();
      const matched = tokens.filter((t) => lower.includes(t));
      if (matched.length < minMatched) continue;

      const ageDays = Math.max(0, (now - (Date.parse(entry.timestamp) || now)) / 86400_000);
      const score =
        matched.length / tokens.length +
        (phrase && lower.includes(phrase) ? 0.5 : 0) +
        0.1 / (1 + ageDays / 30);

      candidates.push({
        file,
        timestamp: entry.timestamp || "",
        role: entry.role || "?",
        content: buildSnippet(entry.content, lower, matched),
        score
      });
    }
  }

  return candidates
    .sort((a, b) => b.score - a.score || b.timestamp.localeCompare(a.timestamp))
    .slice(0, maxResults);
}

const NOTES_DELIMITER = "\n§\n";
const NOTES_CHAR_LIMIT = 3000;
const REPO_RULES_INJECT_BUDGET = 6000;
const REPO_RULE_FILENAMES = ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", ".claude/CLAUDE.md", ".cursorrules"];
const REPO_SCAN_SKIP_DIRS = new Set([
  ".git", "node_modules", ".memory", ".bg", ".worktrees", ".skills",
  "__pycache__", ".next", "dist", "build", ".cache", "venv", ".venv", "uploads"
]);
const INVISIBLE_UNICODE_RE = /[\u{E0000}-\u{E007F}\u202E\u2066-\u2069]/gu;

function discoverRepoInstructions(
  sessionId,
  { focusDir = null, budgetChars = REPO_RULES_INJECT_BUDGET, maxActiveRepos = 4 } = {}
) {
  try {
    const { baseDir, projectDir } = ensureWorkspaceStructure(sessionId);
    const realBaseDir = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
    const seenRealFiles = new Set();
    const collected = [];

    const toDisplaySandboxPath = (absPath) => {
      const rel = path.relative(baseDir, absPath).split(path.sep).join("/");
      return rel ? `${SANDBOX_HOME}/${rel}` : SANDBOX_HOME;
    };

    const isSafeRealDir = (dirPath) => {
      try {
        if (!fs.existsSync(dirPath)) return false;
        const st = fs.lstatSync(dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        return isInside(fs.realpathSync(dirPath), realBaseDir);
      } catch {
        return false;
      }
    };

    const tryReadRuleFile = (filePath) => {
      try {
        if (!fs.existsSync(filePath)) return;
        const lst = fs.lstatSync(filePath);
        if (lst.isSymbolicLink() && !isInside(fs.realpathSync(filePath), realBaseDir)) return;
        const realFile = fs.realpathSync(filePath);
        if (!isInside(realFile, realBaseDir) || seenRealFiles.has(realFile)) return;
        const st = fs.statSync(realFile);
        if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) return;
        const raw = fs.readFileSync(realFile, "utf-8").replace(INVISIBLE_UNICODE_RE, "").trim();
        if (!raw) return;
        seenRealFiles.add(realFile);
        collected.push({ sandboxPath: toDisplaySandboxPath(filePath), content: raw });
      } catch (_) {}
    };

    const scanSingleRepoDir = (dirPath) => {
      if (!isSafeRealDir(dirPath)) return;
      for (const relName of REPO_RULE_FILENAMES) {
        tryReadRuleFile(path.join(dirPath, relName));
      }
    };

    const scanProjectSubdirs = () => {
      if (!isSafeRealDir(projectDir)) return;
      try {
        const subDirs = [];
        for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (REPO_SCAN_SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
          const full = path.join(projectDir, entry.name);
          if (!isSafeRealDir(full)) continue;
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs || 0; } catch (_) {}
          subDirs.push({ full, name: entry.name, mtimeMs });
        }
        subDirs
          .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
          .slice(0, maxActiveRepos)
          .forEach((d) => scanSingleRepoDir(d.full));
      } catch (_) {}
    };

    if (focusDir) {
      const guard = resolveInWorkspace(String(focusDir), sessionId, { base: SESSIONS_BASE });
      if (guard.ok && isSafeRealDir(guard.path)) {
        const chain = [];
        let cur = path.resolve(guard.path);
        const rootResolved = path.resolve(baseDir);
        while (isInside(cur, rootResolved)) {
          chain.unshift(cur);
          if (cur === rootResolved) break;
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
        for (const d of chain) scanSingleRepoDir(d);
      } else {
        scanSingleRepoDir(baseDir);
        scanSingleRepoDir(projectDir);
        scanProjectSubdirs();
      }
    } else {
      scanSingleRepoDir(baseDir);
      scanSingleRepoDir(projectDir);
      scanProjectSubdirs();
    }

    if (collected.length === 0) return "";
    const blocks = [];
    let used = 0;
    const maxBudget = Math.max(500, Number(budgetChars) || REPO_RULES_INJECT_BUDGET);
    for (const item of collected) {
      const header = `--- ${item.sandboxPath} ---`;
      const remaining = maxBudget - used - header.length - 4;
      if (remaining < 120) break;
      let body = item.content;
      if (body.length > remaining) {
        const cut = body.slice(0, remaining);
        const nl = cut.lastIndexOf("\n");
        const cleanCut = (nl > remaining * 0.5 ? cut.slice(0, nl) : cut).trimEnd();
        body = `${cleanCut}\n... [dipotong sesuai anggaran konteks; panggil file_read("${item.sandboxPath}") bila butuh isi penuh]`;
      }
      const formatted = `${header}\n${body}`;
      blocks.push(formatted);
      used += formatted.length + 2;
    }
    return blocks.join("\n\n");
  } catch {
    return "";
  }
}

const frozenMemorySnapshots = new Map();

function readSessionNotes(sessionId) {
  const { notesFile } = ensureWorkspaceStructure(sessionId);
  if (!fs.existsSync(notesFile)) return [];
  const raw = fs.readFileSync(notesFile, "utf-8").trim();
  if (!raw) return [];
  return raw.split(NOTES_DELIMITER).map((s) => s.trim()).filter(Boolean);
}

function writeSessionNotes(sessionId, entries) {
  const { notesFile } = ensureWorkspaceStructure(sessionId);
  const cleaned = entries.map((s) => String(s || "").trim()).filter(Boolean);
  const serialized = cleaned.join(NOTES_DELIMITER);
  if (serialized.length > NOTES_CHAR_LIMIT) {
    throw new Error(
      `Melebihi batas kuota catatan memori sesi (${serialized.length}/${NOTES_CHAR_LIMIT} karakter). ` +
        `Gunakan action='patch' untuk meringkas entri lama atau action='remove' untuk menghapus yang usang.`
    );
  }
  writeTextAtomic(notesFile, serialized ? `${serialized}\n` : "");
  return { entries: cleaned, usedChars: serialized.length, limitChars: NOTES_CHAR_LIMIT };
}

function mutateSessionNotes(sessionId, { action, content, old_text }) {
  const entries = readSessionNotes(sessionId);
  const act = String(action || "").trim().toLowerCase();

  if (act === "add") {
    const clean = String(content || "").trim();
    if (!clean) throw new Error("Parameter 'content' wajib diisi untuk action='add'.");
    if (entries.some((e) => e.toLowerCase() === clean.toLowerCase())) {
      return { action: "noop", message: "Catatan identik sudah ada.", ...writeSessionNotes(sessionId, entries) };
    }
    const res = writeSessionNotes(sessionId, [...entries, clean]);
    return { action: "added", entry: clean, ...res };
  }

  if (act === "patch") {
    const needle = String(old_text || "").trim();
    const replacement = String(content ?? "").trim();
    if (!needle) throw new Error("Parameter 'old_text' wajib diisi untuk action='patch'.");
    if (!replacement) throw new Error("Parameter 'content' wajib diisi untuk action='patch'.");
    const hitIndices = [];
    entries.forEach((e, idx) => { if (e.includes(needle)) hitIndices.push(idx); });
    if (hitIndices.length === 0) throw new Error(`Substring '${needle.slice(0, 60)}' tidak ditemukan di catatan memori sesi.`);
    if (hitIndices.length > 1) throw new Error(`Substring '${needle.slice(0, 60)}' cocok dengan ${hitIndices.length} catatan; perjelas old_text.`);
    const idx = hitIndices[0];
    const next = [...entries];
    next[idx] = entries[idx].replace(needle, replacement).trim();
    const res = writeSessionNotes(sessionId, next);
    return { action: "patched", entry: next[idx], ...res };
  }

  if (act === "remove") {
    const needle = String(old_text || content || "").trim();
    if (!needle) throw new Error("Parameter 'old_text' wajib diisi untuk action='remove'.");
    const hitIndices = [];
    entries.forEach((e, idx) => { if (e.includes(needle)) hitIndices.push(idx); });
    if (hitIndices.length === 0) throw new Error(`Substring '${needle.slice(0, 60)}' tidak ditemukan di catatan memori sesi.`);
    if (hitIndices.length > 1) throw new Error(`Substring '${needle.slice(0, 60)}' cocok dengan ${hitIndices.length} catatan; perjelas old_text.`);
    const removed = entries[hitIndices[0]];
    const res = writeSessionNotes(sessionId, entries.filter((_, idx) => idx !== hitIndices[0]));
    return { action: "removed", removed, ...res };
  }

  throw new Error(`Action '${action}' tidak dikenal. Gunakan: add, patch, remove, atau read.`);
}

const CHECKPOINT_MAX_STEPS = 60;
const CHECKPOINT_STATUS_LABEL = {
  doom_loop: "dihentikan Doom-Loop Guard karena mengulang langkah yang sama tanpa kemajuan",
  limit: "berhenti karena batas langkah maraton tercapai",
  stopped: "dihentikan user",
  error: "terputus karena kendala koneksi AI"
};

function checkpointFile(sessionId) {
  return path.join(ensureWorkspaceStructure(sessionId).memoryDir, "last_turn.json");
}

function saveTurnCheckpoint(sessionId, { status, userRequest, steps, lastAssistantNote }) {
  try {
    const data = {
      status,
      userRequest: String(userRequest || "").slice(0, 800),
      steps: (steps || []).slice(-CHECKPOINT_MAX_STEPS),
      totalSteps: (steps || []).length,
      lastAssistantNote: String(lastAssistantNote || "").slice(0, 600),
      savedAt: new Date().toISOString()
    };
    writeTextAtomic(checkpointFile(sessionId), JSON.stringify(data, null, 2));
    return data;
  } catch {
    return null;
  }
}

function loadTurnCheckpoint(sessionId) {
  try {
    const file = checkpointFile(sessionId);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

function clearTurnCheckpoint(sessionId) {
  try {
    fs.rmSync(checkpointFile(sessionId), { force: true });
  } catch (_) {}
}

function formatTurnCheckpoint(cp) {
  if (!cp || !Array.isArray(cp.steps)) return "";
  const skipped = (cp.totalSteps || cp.steps.length) - cp.steps.length;
  const lines = cp.steps.map((s) => `${s.n}. ${s.ok ? "✅" : "❌"} ${s.desc}${s.result ? ` → ${s.result}` : ""}`);
  return [
    `Giliran sebelumnya ${CHECKPOINT_STATUS_LABEL[cp.status] || cp.status} (${cp.savedAt}).`,
    `Permintaan user saat itu: ${cp.userRequest || "-"}`,
    `Langkah yang sudah dikerjakan (${cp.totalSteps || cp.steps.length} total${skipped > 0 ? `, ${skipped} langkah awal tidak ditampilkan` : ""}):`,
    ...lines,
    cp.lastAssistantNote ? `Catatan terakhir AI: ${cp.lastAssistantNote}` : "",
    "Jika user meminta lanjut, teruskan dari langkah terakhir. Jangan ulangi langkah yang sudah ✅ kecuali perlu diverifikasi; perbaiki langkah ❌ lebih dulu."
  ].filter(Boolean).join("\n");
}

const TURN_TRACE_KEEP = 3;
const TURN_TRACE_MAX_STEPS = 40;
const TURN_TRACE_INJECT_BUDGET = 4000;
const TURN_TRACE_STEPS_SHOWN = 20;
const TURN_TRACE_PINNED_FAILURES = 5;

function turnTraceFile(sessionId) {
  return path.join(ensureWorkspaceStructure(sessionId).memoryDir, "turn_traces.json");
}

function loadTurnTraces(sessionId) {
  try {
    const file = turnTraceFile(sessionId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function cleanStepForTrace(s) {
  const step = {
    n: s.n,
    ok: s.ok !== false,
    desc: String(s.desc || "").slice(0, 140),
    result: String(s.result || "").slice(0, 160)
  };
  if (s.args) step.args = String(s.args).slice(0, 200);
  if (s.detail) step.detail = String(s.detail).slice(0, 400);
  return step;
}

function saveTurnTrace(sessionId, { status = "done", userRequest = "", steps = [], finalNote = "", turnId = "" } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  try {
    const entry = {
      ...(turnId ? { turnId: String(turnId) } : {}),
      status,
      userRequest: String(userRequest || "").replace(/\s+/g, " ").trim().slice(0, 300),
      totalSteps: steps.length,
      steps: steps.slice(-TURN_TRACE_MAX_STEPS).map(cleanStepForTrace),
      finalNote: String(finalNote || "").replace(/\s+/g, " ").trim().slice(0, 300),
      savedAt: new Date().toISOString()
    };
    const traces = [...loadTurnTraces(sessionId), entry].slice(-TURN_TRACE_KEEP);
    writeTextAtomic(turnTraceFile(sessionId), JSON.stringify(traces, null, 2));
    return entry;
  } catch {
    return null;
  }
}

function formatOneTrace(t, label, maxSteps) {
  const all = t.steps || [];
  const recent = all.slice(-maxSteps);
  const pinned = all
    .slice(0, all.length - recent.length)
    .filter((s) => s.ok === false)
    .slice(-TURN_TRACE_PINNED_FAILURES);
  const steps = [...pinned, ...recent];
  const hidden = (t.totalSteps || all.length) - steps.length;
  const lines = [
    `${label} (${t.savedAt || "-"}${t.status && t.status !== "done" ? `, status: ${t.status}` : ""}) — permintaan: ${t.userRequest || "-"}`
  ];
  if (hidden > 0) lines.push(`  (${hidden} langkah lain yang berhasil tidak ditampilkan)`);
  for (const s of steps) {
    let line = `  ${s.n}. ${s.ok === false ? "❌" : "✅"} ${s.desc}`;
    if (s.args) line += ` [${s.args}]`;
    if (s.result) line += ` → ${s.result}`;
    if (s.ok === false && s.detail) line += `\n     error: ${s.detail}`;
    lines.push(line);
  }
  return lines.join("\n");
}

function formatTurnTraces(traces, { skipLastIfUnfinished = false, budget = TURN_TRACE_INJECT_BUDGET } = {}) {
  let list = Array.isArray(traces) ? [...traces] : [];
  if (skipLastIfUnfinished && list.length > 0 && list[list.length - 1].status !== "done") list = list.slice(0, -1);
  if (list.length === 0) return "";
  const blocks = [];
  let used = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const age = list.length - 1 - i;
    const label = age === 0 ? "Giliran terakhir" : `${age + 1} giliran lalu`;
    let block = formatOneTrace(list[i], label, TURN_TRACE_STEPS_SHOWN);
    for (let shown = TURN_TRACE_STEPS_SHOWN; block.length > budget - used && shown > 3; shown = Math.floor(shown / 2)) {
      block = formatOneTrace(list[i], label, Math.floor(shown / 2));
    }
    if (blocks.length > 0 && used + block.length > budget) break;
    blocks.unshift(block.slice(0, budget));
    used += block.length + 1;
  }
  return [
    ...blocks,
    "Gunakan jejak ini untuk merujuk pekerjaan sebelumnya (file, perintah, error). Isi file bisa sudah berubah; baca ulang sebelum mengedit."
  ].join("\n");
}

function getInjectedMemoryContext(
  sessionId,
  { useFrozenSnapshot = false, refreshSnapshot = false, skipTraceTurnIds = [] } = {}
) {
  const safeId = getSafeSessionId(sessionId);
  const skipIds = new Set((skipTraceTurnIds || []).map(String).filter(Boolean));
  const cacheKey = [...skipIds].sort().join(",");
  if (useFrozenSnapshot && !refreshSnapshot && frozenMemorySnapshots.has(safeId)) {
    const cached = frozenMemorySnapshots.get(safeId);
    if (cached.key === cacheKey) return cached.text;
  }

  try {
    const { decisionsFile, projectContextFile } = ensureWorkspaceStructure(sessionId);
    const parts = [];

    if (fs.existsSync(decisionsFile)) {
      const decContent = fs.readFileSync(decisionsFile, "utf-8").trim();
      const active = parseDecisions(decContent).entries.filter((e) => e.active);
      if (active.length > 0) {
        const picked = [];
        let used = 0;
        for (let i = active.length - 1; i >= 0; i--) {
          const text = `#${active[i].id} ${active[i].line.slice(2)}`;
          if (picked.length > 0 && used + text.length > DECISIONS_INJECT_BUDGET) break;
          picked.unshift(text);
          used += text.length + 1;
        }
        const omitted = active.length - picked.length;
        const note = omitted > 0 ? `\n(${omitted} keputusan lama tidak ditampilkan; baca .memory/decisions.md jika perlu.)` : "";
        parts.push(
          `[Catatan Keputusan & Pilihan User]:\n${picked.join("\n")}${note}\n` +
            "Jika user mengubah/membatalkan salah satu keputusan di atas, panggil memory(target='decisions', ...) atau record_decision dengan supersedes=<nomor #> (atau forget_decision)."
        );
      }
    }

    if (fs.existsSync(projectContextFile)) {
      const ctxContent = fs.readFileSync(projectContextFile, "utf-8").trim();
      if (ctxContent && !ctxContent.includes("Belum ada proyek aktif")) {
        parts.push(`[Konteks & Status Proyek Aktif]:\n${ctxContent}`);
      }
    }

    const repoInstructions = discoverRepoInstructions(sessionId);
    if (repoInstructions) {
      parts.push(`[Instruksi Repositori & Ruang Kerja (AGENTS.md)]:\n${repoInstructions}`);
    }

    const notes = readSessionNotes(sessionId);
    if (notes.length > 0) {
      parts.push(`[Catatan Memori Teknis Sesi (.memory/notes.md)]:\n${notes.map((n, i) => `• (${i + 1}) ${n}`).join("\n")}`);
    }

    const cp = loadTurnCheckpoint(sessionId);
    const traceList = loadTurnTraces(sessionId).filter((t) => !(t.turnId && skipIds.has(String(t.turnId))));
    const traces = formatTurnTraces(traceList, { skipLastIfUnfinished: Boolean(cp) });
    if (traces) parts.push(`[Jejak Kerja Tool dari Giliran-Giliran Terakhir]:\n${traces}`);

    const checkpoint = formatTurnCheckpoint(cp);
    if (checkpoint) parts.push(`[Pekerjaan Tertunda dari Giliran Sebelumnya]:\n${checkpoint}`);

    const built = parts.join("\n\n");
    if (useFrozenSnapshot || refreshSnapshot) {
      frozenMemorySnapshots.set(safeId, { key: cacheKey, text: built });
    }
    return built;
  } catch {
    return "";
  }
}

function invalidateMemorySnapshot(sessionId) {
  if (!sessionId) {
    frozenMemorySnapshots.clear();
    return;
  }
  frozenMemorySnapshots.delete(getSafeSessionId(sessionId));
}

module.exports = {
  getSafeSessionId,
  ensureWorkspaceStructure,
  clearWorkspaceMemory,
  appendRawLog,
  recordDecision,
  revokeDecision,
  listActiveDecisions,
  updateProjectContext,
  readSessionNotes,
  writeSessionNotes,
  mutateSessionNotes,
  NOTES_CHAR_LIMIT,
  discoverRepoInstructions,
  searchRawMemory,
  getInjectedMemoryContext,
  invalidateMemorySnapshot,
  saveTurnCheckpoint,
  loadTurnCheckpoint,
  clearTurnCheckpoint,
  formatTurnCheckpoint,
  saveTurnTrace,
  loadTurnTraces
};
