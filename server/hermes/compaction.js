/**
 * server/hermes/compaction.js — Rolling Memory Compaction + Auto-Decision Extraction di atas SQLite.
 */

const {
  countSessionMessages,
  getAllSessionRows,
  getChatSummary,
  saveChatSummary,
  deleteMemoryRowsUpTo
} = require("./dbHelper");
const { listActiveDecisions, invalidateMemorySnapshot } = require("./workspaceMemory");
const { getConfig, getClient, createChatCompletionWithRetry } = require("./config");
const { buildDecisionExtractionPrompt, parseCompactionOutput, applyAutoDecisions } = require("./autoMemory");

const SUMMARY_TRIGGER = Number(process.env.SUMMARY_TRIGGER) || 24;
const KEEP_RECENT = Number(process.env.KEEP_RECENT) || 14;
const SUMMARY_MAX_CHARS = 3500;
const PER_MSG_CLIP = 1200;

const compactingSet = new Set();

async function maybeCompactHistory(sessionId, activeModel = null) {
  const sid = String(sessionId || "default");
  if (compactingSet.has(sid)) return;
  compactingSet.add(sid);

  try {
    const total = countSessionMessages(sid);
    if (total <= SUMMARY_TRIGGER) return;

    const rows = getAllSessionRows(sid);
    if (rows.length <= KEEP_RECENT) return;

    const toSummarize = rows.slice(0, rows.length - KEEP_RECENT);
    const oldSummary = getChatSummary(sid);

    const transcript = toSummarize
      .map((r) => {
        const who = r.role === "user" ? "User" : "Assistant";
        const text = String(r.content || "");
        const clipped = text.length > PER_MSG_CLIP ? text.slice(0, PER_MSG_CLIP) + " …[dipotong]" : text;
        return `${who}: ${clipped}`;
      })
      .join("\n\n");

    let activeDecisions = [];
    try {
      activeDecisions = listActiveDecisions(sid);
    } catch (_) {}

    const prompt = `Kamu bertugas memperbarui ringkasan memori percakapan jangka panjang agar tidak terjadi kehilangan konteks (amnesia).

${oldSummary ? `[Ringkasan Sebelumnya]:\n${oldSummary}\n\n` : ""}[Potongan Percakapan Baru yang Akan Diringkas]:
${transcript}

Buat SATU ringkasan terpadu dalam Bahasa Indonesia (maksimal 500 kata) yang WAJIB mempertahankan:
- Identitas, preferensi, aturan, dan keputusan yang pernah ditetapkan user.
- Nama proyek, path file/folder penting, port, URL, kredensial non-rahasia, dan arsitektur yang sedang dibangun.
- Tugas yang sudah selesai dan tugas yang masih berjalan / tertunda.
- Fakta spesifik (angka, nama, tanggal) yang mungkin ditanyakan kembali.
Buang basa-basi, pengulangan, dan detail yang sudah digantikan keputusan lebih baru. Tulis langsung isi ringkasannya dalam poin-poin padat tanpa kata pengantar.${buildDecisionExtractionPrompt(activeDecisions)}`;

    const client = getClient();
    const model = activeModel || getConfig()?.defaultModel;
    let newSummary = "";
    let extractedDecisions = [];

    if (client && model) {
      try {
        const resp = await createChatCompletionWithRetry(
          client,
          {
            model,
            messages: [{ role: "user", content: prompt }],
            stream: false
          },
          { maxAttempts: 2, baseDelayMs: 1500, label: "Memory Compaction", reqOpts: { sessionId: sid, timeout: 60_000 } }
        );
        const rawOut = (resp.choices?.[0]?.message?.content || "").trim();
        const parsed = parseCompactionOutput(rawOut);
        newSummary = parsed.summary;
        extractedDecisions = parsed.decisions;
      } catch (err) {
        console.warn(`[Memory Compaction] Gagal memanggil LLM peringkas sesi ${sid}:`, err.message);
      }
    }

    if (!newSummary || newSummary.length < 20) return;
    if (newSummary.length > SUMMARY_MAX_CHARS) {
      newSummary = newSummary.slice(0, SUMMARY_MAX_CHARS) + " …";
    }

    saveChatSummary(sid, newSummary);
    const lastSummarizedId = toSummarize[toSummarize.length - 1].id;
    deleteMemoryRowsUpTo(sid, lastSummarizedId);

    const autoSaved = applyAutoDecisions(sid, extractedDecisions);
    if (autoSaved > 0) invalidateMemorySnapshot(sid);
  } catch (err) {
    console.warn(`[Memory Compaction] Error sesi ${sid}:`, err.message);
  } finally {
    compactingSet.delete(sid);
  }
}

module.exports = { maybeCompactHistory, SUMMARY_TRIGGER, KEEP_RECENT };
