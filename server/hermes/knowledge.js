/**
 * server/hermes/knowledge.js — Memori Pengetahuan RAG Hibrida di atas SQLite (`node:sqlite`).
 *
 * Fitur:
 * - Jika endpoint API mendukung `/embeddings`, menyimpan vektor embedding dan menghitung Cosine Similarity presisi.
 * - Jika endpoint API TIDAK mengekspos `/embeddings` (mis. relay khusus `/v1/responses`), otomatis jatuh mulus
 *   ke pencocokan leksikal berbobot BM25/TF-IDF di SQLite — sehingga `save_knowledge` & `search_knowledge`
 *   tetap 100% jalan tanpa perlu PostgreSQL/pgvector eksternal!
 */

const crypto = require("crypto");
const { getDb, normalizeSessionKey } = require("./dbHelper");
const { getClient } = require("./config");

const EMBED_MODEL = (process.env.EMBED_MODEL || "text-embedding-3-small").trim();
const CHUNK_SIZE = 1200;
const CHUNK_OVERLAP = 150;
const MIN_CHUNK_CHARS = 40;
const MAX_CHUNKS_PER_INGEST = 300;
const EMBED_BATCH = 16;

function chunkText(text, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  const src = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!src) return [];
  if (src.length <= size) return [src];

  const paragraphs = src.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = "";

  const pushCurrent = () => {
    const c = current.trim();
    if (c) chunks.push(c);
    current = "";
  };
  const carryOver = () => {
    if (chunks.length && overlap > 0) {
      const last = chunks[chunks.length - 1];
      return last.slice(Math.max(0, last.length - overlap));
    }
    return "";
  };

  for (const para of paragraphs) {
    if (para.length > size) {
      const sentences = para.split(/(?<=[.!?])\s+|\n/).map((s) => s.trim()).filter(Boolean);
      for (const sentence of sentences) {
        if (sentence.length > size) {
          pushCurrent();
          let head = carryOver();
          for (let i = 0; i < sentence.length; i += size - overlap) {
            const piece = (head + sentence.slice(i, i + size - overlap)).slice(0, size);
            chunks.push(piece);
            head = piece.slice(Math.max(0, piece.length - overlap));
          }
          continue;
        }
        if ((current + "\n" + sentence).trim().length > size) {
          pushCurrent();
          current = carryOver();
        }
        current = (current ? current + "\n" : "") + sentence;
      }
      continue;
    }
    if ((current + "\n\n" + para).trim().length > size) {
      pushCurrent();
      current = carryOver();
    }
    current = (current ? current + "\n\n" : "") + para;
  }
  pushCurrent();
  return chunks.filter((c) => c.length >= MIN_CHUNK_CHARS || chunks.length === 1);
}

const sha1 = (s) => crypto.createHash("sha1").update(String(s)).digest("hex");

function extractTokens(text) {
  return (String(text || "").toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || []).slice(0, 800);
}

async function tryEmbedBatch(texts) {
  const client = getClient();
  if (!client || !client.embeddings) return null;
  try {
    const res = await client.embeddings.create(
      { model: EMBED_MODEL, input: texts },
      { timeout: 15_000 }
    );
    if (Array.isArray(res?.data) && res.data.length === texts.length) {
      return res.data.map((d) => (Array.isArray(d.embedding) ? d.embedding : null));
    }
  } catch (_) {}
  return null;
}

function cosineSim(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = Number(a[i]) || 0;
    const vb = Number(b[i]) || 0;
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function lexicalScore(queryTokens, queryPhrase, docText, docTokensStr) {
  if (!queryTokens.length) return 0;
  const docTokens = new Set((docTokensStr || "").split(" ").filter(Boolean));
  let hits = 0;
  for (const qt of queryTokens) {
    if (docTokens.has(qt)) hits++;
    else if (docText.toLowerCase().includes(qt)) hits += 0.7;
  }
  if (hits === 0) return 0;
  let score = hits / queryTokens.length;
  if (queryPhrase && queryPhrase.length >= 4 && docText.toLowerCase().includes(queryPhrase)) {
    score = Math.min(1, score + 0.25);
  }
  return Math.min(1, score);
}

async function ingestText(sessionId, source, text) {
  const db = getDb();
  const sid = normalizeSessionKey(sessionId);
  const chunks = chunkText(text).slice(0, MAX_CHUNKS_PER_INGEST);
  if (chunks.length === 0) return { stored: 0, skipped: "teks kosong atau terlalu pendek" };

  const insertStmt = db.prepare(`
    INSERT INTO knowledge_chunks (session_id, source, chunk_index, content, content_hash, embedding_json, tokens_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id, content_hash) DO NOTHING
  `);

  let stored = 0;
  let usedVectors = false;
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    const vectors = await tryEmbedBatch(batch);
    if (vectors) usedVectors = true;
    for (let j = 0; j < batch.length; j++) {
      const chunk = batch[j];
      const vecJson = vectors && vectors[j] ? JSON.stringify(vectors[j]) : null;
      const tokStr = [...new Set(extractTokens(chunk))].join(" ");
      const info = insertStmt.run(sid, String(source || "note"), i + j, chunk, sha1(chunk), vecJson, tokStr, Date.now());
      if (Number(info.changes) > 0) stored++;
    }
  }
  return { stored, mode: usedVectors ? "vector+lexical" : "lexical" };
}

async function ingestChatMessage(sessionId, role, content) {
  const text = String(content || "").trim();
  if (text.length < 240) return { stored: 0, skipped: "pesan pendek" };
  return ingestText(sessionId, `chat:${role}`, text);
}

async function searchKnowledge(sessionId, queryText, opts = {}) {
  const db = getDb();
  const sid = normalizeSessionKey(sessionId);
  const limit = Math.min(Math.max(Number(opts.limit) || 6, 1), 20);

  let rows;
  if (opts.source) {
    const s = String(opts.source).trim().toLowerCase();
    const pattern = s === "chat" ? "chat:%" : s === "upload" ? "upload:%" : `${s}%`;
    rows = db
      .prepare(`SELECT source, content, embedding_json, tokens_text, created_at FROM knowledge_chunks WHERE session_id = ? AND source LIKE ? ORDER BY id DESC LIMIT 600`)
      .all(sid, pattern);
  } else {
    rows = db
      .prepare(`SELECT source, content, embedding_json, tokens_text, created_at FROM knowledge_chunks WHERE session_id = ? ORDER BY id DESC LIMIT 600`)
      .all(sid);
  }

  if (!rows.length) return { results: [] };

  const cleanQuery = String(queryText || "").trim();
  const qTokens = [...new Set(extractTokens(cleanQuery))];
  const qPhrase = cleanQuery.toLowerCase();

  const hasAnyVec = rows.some((r) => Boolean(r.embedding_json));
  let qVec = null;
  if (hasAnyVec) {
    const vecs = await tryEmbedBatch([cleanQuery]);
    if (vecs && vecs[0]) qVec = vecs[0];
  }

  const scored = [];
  for (const r of rows) {
    let vScore = 0;
    if (qVec && r.embedding_json) {
      try {
        vScore = cosineSim(qVec, JSON.parse(r.embedding_json));
      } catch (_) {}
    }
    const lScore = lexicalScore(qTokens, qPhrase, r.content, r.tokens_text);
    const finalScore = qVec && vScore > 0 ? Math.max(vScore, vScore * 0.75 + lScore * 0.25) : lScore;
    if (finalScore >= 0.12) {
      scored.push({
        source: r.source,
        score: finalScore,
        content: r.content,
        createdAt: r.created_at
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.createdAt || 0) - (a.createdAt || 0));
  return { results: scored.slice(0, limit) };
}

function formatResults(results) {
  return results
    .map(
      (r, i) =>
        `[${i + 1}] (sumber: ${r.source} · relevansi ${Math.round(r.score * 100)}%)\n` +
        String(r.content).slice(0, 700) +
        (r.content.length > 700 ? "…" : "")
    )
    .join("\n\n---\n\n");
}

module.exports = {
  chunkText,
  ingestText,
  ingestChatMessage,
  searchKnowledge,
  formatResults
};
