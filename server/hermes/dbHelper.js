/**
 * server/hermes/dbHelper.js — Penyimpanan Memori Anti-Amnesia berbasis Node 22 built-in `node:sqlite`.
 *
 * Menggantikan PostgreSQL eksternal di nroz dengan SQLite lokal cepat (WAL mode):
 *   server/sandbox-data/nroz-memory.sqlite3
 *
 * Menyimpan:
 *   1. `chat_memory`      — pesan user & assistant + `transcript_json` (tool calls nroz) + `steps_json` & `attachments_json` (untuk UI Admin & Library AntiGPT)
 *   2. `chat_state`       — ringkasan bergulir (rolling summary) saat pesan > SUMMARY_TRIGGER
 *   3. `knowledge_chunks` — basis pengetahuan RAG per sesi (mendukung embedding vektor + lexical BM25 fallback)
 */

const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { SANDBOX_DATA_BASE, slugifySession } = require("./paths");
const { expandHistoryWithTranscripts } = require("./turnTranscript");

const DB_FILE = path.join(SANDBOX_DATA_BASE, "nroz-memory.sqlite3");

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(SANDBOX_DATA_BASE, { recursive: true });
  const db = new DatabaseSync(DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS chat_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tg_message_id INTEGER,
      transcript_json TEXT,
      attachments_json TEXT,
      steps_json TEXT,
      parts_json TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_memory_chat_id ON chat_memory (chat_id, id);

    CREATE TABLE IF NOT EXISTS chat_state (
      chat_id TEXT PRIMARY KEY,
      summary TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS knowledge_meta (
      k TEXT PRIMARY KEY,
      v TEXT
    );

    CREATE TABLE IF NOT EXISTS knowledge_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      source TEXT NOT NULL,
      chunk_index INTEGER NOT NULL DEFAULT 0,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      embedding_json TEXT,
      tokens_text TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE (session_id, content_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_session ON knowledge_chunks (session_id);
  `);
  // Migrasi ringan untuk DB lama yang belum memiliki kolom parts_json
  try {
    const cols = db.prepare(`PRAGMA table_info(chat_memory)`).all();
    if (!cols.some((c) => c.name === "parts_json")) {
      db.exec(`ALTER TABLE chat_memory ADD COLUMN parts_json TEXT`);
    }
  } catch (_) {}
  dbInstance = db;
  return db;
}

function normalizeSessionKey(sessionId) {
  return slugifySession(sessionId || "default");
}

function saveMemory(chatId, role, content, messageId = null, opts = {}) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  const rawTr = opts?.transcript;
  const transcriptJson = !rawTr ? null : typeof rawTr === "string" ? rawTr : JSON.stringify(rawTr);
  const attachmentsJson = Array.isArray(opts?.attachments) && opts.attachments.length ? JSON.stringify(opts.attachments) : null;
  const stepsJson = Array.isArray(opts?.steps) && opts.steps.length ? JSON.stringify(opts.steps) : null;
  const partsJson = Array.isArray(opts?.parts) && opts.parts.length ? JSON.stringify(opts.parts) : null;
  const createdAt = Number(opts?.createdAt) || Date.now();

  const stmt = db.prepare(`
    INSERT INTO chat_memory (chat_id, role, content, tg_message_id, transcript_json, attachments_json, steps_json, parts_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const info = stmt.run(key, String(role), String(content ?? ""), messageId, transcriptJson, attachmentsJson, stepsJson, partsJson, createdAt);
  return Number(info.lastInsertRowid);
}

function getChatSummary(chatId) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  const row = db.prepare(`SELECT summary FROM chat_state WHERE chat_id = ?`).get(key);
  return row ? row.summary || "" : "";
}

function saveChatSummary(chatId, summary) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  db.prepare(`
    INSERT INTO chat_state (chat_id, summary, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at
  `).run(key, String(summary || ""), Date.now());
}

function countSessionMessages(chatId) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM chat_memory WHERE chat_id = ?`).get(key);
  return Number(row?.cnt || 0);
}

function getAllSessionRows(chatId) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  return db
    .prepare(`SELECT id, role, content, transcript_json, attachments_json, steps_json, parts_json, created_at FROM chat_memory WHERE chat_id = ? ORDER BY id ASC`)
    .all(key);
}

function deleteMemoryRowsUpTo(chatId, maxIdInclusive) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  const info = db.prepare(`DELETE FROM chat_memory WHERE chat_id = ? AND id <= ?`).run(key, Number(maxIdInclusive));
  return Number(info.changes || 0);
}

/**
 * Muat riwayat aktif siap kirim ke buildMessagesWithSystem (persis seperti loadSessionHistory di nroz).
 */
function loadSessionHistory(chatId, maxMessages = 30) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  const rows = db
    .prepare(`
      SELECT id, role, content, transcript_json, created_at
      FROM (
        SELECT id, role, content, transcript_json, created_at
        FROM chat_memory
        WHERE chat_id = ?
        ORDER BY id DESC
        LIMIT ?
      ) sub
      ORDER BY id ASC
    `)
    .all(key, Number(maxMessages) || 30)
    .map((r) => ({
      ...r,
      transcript: r.transcript_json || null
    }));

  const hydrated = expandHistoryWithTranscripts(rows, { transcriptMaxChars: 60_000 });
  const summary = getChatSummary(key);
  const messages = [];
  if (summary && summary.trim()) {
    messages.push({
      role: "system",
      content:
        `[Ringkasan percakapan sebelumnya — gunakan sebagai konteks latar belakang, ` +
        `prioritaskan pesan terbaru jika ada perubahan]:\n${summary.trim()}`
    });
  }
  messages.push(...hydrated);
  return messages;
}

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Hapus seluruh data SQLite milik 1 sesi obrolan (dipakai DELETE /api/chats/:chatId & POST /api/chat/reset).
 */
function deleteSessionMemory(chatId) {
  const db = getDb();
  const key = normalizeSessionKey(chatId);
  let removed = 0;
  removed += Number(db.prepare(`DELETE FROM chat_memory WHERE chat_id = ?`).run(key).changes || 0);
  removed += Number(db.prepare(`DELETE FROM chat_state WHERE chat_id = ?`).run(key).changes || 0);
  removed += Number(db.prepare(`DELETE FROM knowledge_chunks WHERE session_id = ?`).run(key).changes || 0);
  return removed;
}

/**
 * Timestamp pesan terakhir di SQLite untuk 1 sesi (dipakai summarizeSession Admin Chats).
 */
function apiSessionMtimeMs(chatId) {
  try {
    const db = getDb();
    const key = normalizeSessionKey(chatId);
    const row = db.prepare(`SELECT MAX(created_at) AS last_ts FROM chat_memory WHERE chat_id = ?`).get(key);
    return Number(row?.last_ts || 0);
  } catch {
    return 0;
  }
}

/**
 * Rekonstruksi daftar pesan UI lengkap (beserta thinking & tool steps) untuk Admin Chats AntiGPT.
 * Juga membaca arsip `.memory/raw/*.jsonl` bila pesan lama sudah terkompaksi dari `chat_memory` aktif!
 */
function parseApiTranscriptMessages(chatId, sessionDir = "") {
  const key = normalizeSessionKey(chatId);
  const activeRows = getAllSessionRows(key);

  // Jika ada arsip di .memory/raw/, gabungkan pesan lama sebelum activeRows[0].created_at agar riwayat UI utuh 100%
  const rawDir = sessionDir ? path.join(sessionDir, ".memory", "raw") : "";
  const archivedMessages = [];
  const earliestActiveTs = activeRows.length ? Number(activeRows[0].created_at) || 0 : Infinity;

  if (rawDir && fs.existsSync(rawDir)) {
    try {
      const files = fs.readdirSync(rawDir).filter((f) => f.endsWith(".jsonl")).sort();
      for (const file of files) {
        const lines = fs.readFileSync(path.join(rawDir, file), "utf-8").split("\n");
        for (const line of lines) {
          if (!line.trim()) continue;
          const rec = safeJsonParse(line, null);
          if (!rec || (rec.role !== "user" && rec.role !== "assistant")) continue;
          const ts = rec.timestamp ? Date.parse(rec.timestamp) : 0;
          if (ts && ts < earliestActiveTs - 500) {
            archivedMessages.push({
              id: `arch-${archivedMessages.length}`,
              role: rec.role,
              content: String(rec.content || ""),
              ...(Array.isArray(rec.attachments) && rec.attachments.length ? { attachments: rec.attachments } : {}),
              ...(Array.isArray(rec.steps) && rec.steps.length ? { steps: rec.steps } : {}),
              ...(Array.isArray(rec.parts) && rec.parts.length ? { parts: rec.parts } : {}),
              fromHistory: true,
              createdAt: ts || null
            });
          }
        }
      }
    } catch (_) {}
  }

  let lastStepTs = 0;
  const activeUi = activeRows.map((r) => {
    const ts = Number(r.created_at) || 0;
    if (ts > lastStepTs) lastStepTs = ts;
    const attachments = safeJsonParse(r.attachments_json, null);
    const steps = safeJsonParse(r.steps_json, null);
    const parts = safeJsonParse(r.parts_json, null);
    return {
      id: `${r.role === "user" ? "u" : "a"}-${r.id}`,
      role: r.role === "user" ? "user" : "assistant",
      content: String(r.content || ""),
      ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
      ...(r.role !== "user"
        ? {
            steps: Array.isArray(steps) ? steps : [],
            ...(Array.isArray(parts) && parts.length ? { parts } : {}),
            fromHistory: true
          }
        : {}),
      createdAt: ts || null
    };
  });

  return {
    messages: [...archivedMessages, ...activeUi],
    lastStepTs
  };
}

module.exports = {
  DB_FILE,
  getDb,
  normalizeSessionKey,
  saveMemory,
  getChatSummary,
  saveChatSummary,
  countSessionMessages,
  getAllSessionRows,
  deleteMemoryRowsUpTo,
  loadSessionHistory,
  deleteSessionMemory,
  apiSessionMtimeMs,
  parseApiTranscriptMessages
};
