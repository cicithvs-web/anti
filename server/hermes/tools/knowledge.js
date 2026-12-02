/**
 * server/hermes/tools/knowledge.js — Tool search_knowledge & save_knowledge berbasis SQLite RAG.
 */

const knowledge = require("../knowledge");

async function toolSearchKnowledge({ query, source, limit, sessionId }) {
  if (!query || typeof query !== "string" || !query.trim()) {
    return "❌ Parameter 'query' wajib diisi.";
  }
  const { results, error } = await knowledge.searchKnowledge(sessionId, query, {
    limit: Number(limit) || 6,
    source
  });
  if (error) {
    return `⚠️ Pencarian pengetahuan gagal: ${error}\nGunakan search_raw_memory sebagai gantinya.`;
  }
  if (!results.length) {
    return `🔍 Tidak ditemukan potongan pengetahuan yang cocok dengan "${query.trim().slice(0, 80)}".`;
  }
  return `🔍 Hasil pencarian pengetahuan untuk "${query.trim().slice(0, 80)}" (${results.length} potongan):\n\n${knowledge.formatResults(results)}`;
}

async function toolSaveKnowledge({ title, content, sessionId }) {
  if (!content || typeof content !== "string" || !content.trim()) {
    return "❌ Parameter 'content' wajib diisi.";
  }
  const cleanTitle = String(title || "catatan").trim().slice(0, 80);
  const slug = cleanTitle.toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "catatan";
  const sourceLabel = `note:${slug}`;
  const fullText = `[Judul: ${cleanTitle}]\n${content.trim()}`;

  const res = await knowledge.ingestText(sessionId || "default", sourceLabel, fullText);
  if (res.skipped && !res.stored) {
    return `⚠️ Tidak ada pengetahuan baru disimpan: ${res.skipped}`;
  }
  return (
    `🧠 Pengetahuan "${cleanTitle}" berhasil diindeks ke memori pengetahuan sesi!\n` +
    `• Sumber: ${sourceLabel} (${res.stored} chunk baru, mode: ${res.mode || "hybrid"})\n` +
    `Dapat dicari kembali kapan saja menggunakan tool 'search_knowledge'.`
  );
}

module.exports = { toolSearchKnowledge, toolSaveKnowledge };
