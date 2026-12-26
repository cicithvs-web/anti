/**
 * server/hermes/compaction.js — Rolling Memory Compaction + Auto-Decision Extraction di atas SQLite.
 * Diperbarui mengikuti bot/compaction.js nroz (headTail, describeTranscriptSteps, condenseSummary, purpose:"compaction").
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
const { describeTranscriptSteps } = require("./turnTranscript");

const SUMMARY_TRIGGER = Number(process.env.SUMMARY_TRIGGER) || 24;
const KEEP_RECENT = Number(process.env.KEEP_RECENT) || 14;
const SUMMARY_TARGET_CHARS = Number(process.env.SUMMARY_TARGET_CHARS) || 3000;
const SUMMARY_MAX_CHARS = Math.max(SUMMARY_TARGET_CHARS, Number(process.env.SUMMARY_MAX_CHARS) || 6000);
const MESSAGE_SNIPPET_MAX_CHARS = 2500;
const MESSAGE_SNIPPET_MIN_CHARS = 400;
const PROMPT_CONVERSATION_BUDGET = 40_000;

const compactingSet = new Set();

function headTail(text, maxChars) {
  const src = String(text ?? "").trim();
  if (src.length <= maxChars) return src;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  return `${src.slice(0, head)}\n[... ${src.length - maxChars} karakter dilewati ...]\n${src.slice(-tail)}`;
}

function formatConversationForSummary(messages, budget = PROMPT_CONVERSATION_BUDGET) {
  const steps = messages.map((m) =>
    m.role === "assistant" && (m.transcript_json || m.transcript)
      ? describeTranscriptSteps(m.transcript_json || m.transcript)
      : ""
  );
  const fixed = steps.reduce((n, t) => n + t.length, 0);
  const perMessage = Math.max(
    MESSAGE_SNIPPET_MIN_CHARS,
    Math.min(MESSAGE_SNIPPET_MAX_CHARS, Math.floor((budget - fixed) / Math.max(1, messages.length)))
  );
  return messages
    .map((m, i) => {
      const body = `${String(m.role || "user").toUpperCase()}: ${headTail(m.content, perMessage)}`;
      return steps[i] ? `${body}\n[Langkah tool yang dijalankan Assistant sebelum jawaban ini]:\n${steps[i]}` : body;
    })
    .join("\n\n");
}

function cutAtLineBoundary(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastNl = slice.lastIndexOf("\n");
  return (lastNl > maxChars * 0.6 ? slice.slice(0, lastNl) : slice).trimEnd();
}

async function condenseSummary(summary, chatKey, model) {
  const prompt =
`Padatkan ringkasan memori percakapan berikut menjadi maksimal ${SUMMARY_TARGET_CHARS} karakter.
Pertahankan struktur bagiannya. Utamakan: preferensi user, tugas yang belum selesai, kesepakatan, dan detail teknis
(path, perintah, port, nama variabel, pesan error) yang masih relevan. Gabungkan butir yang mirip; buang yang sudah selesai dan tidak akan dirujuk lagi.
Tulis hanya ringkasannya, tanpa kata pembuka.

${summary}`;
  const res = await createChatCompletionWithRetry(
    getClient(),
    { model, messages: [{ role: "user", content: prompt }], temperature: 0.2, stream: false },
    { maxAttempts: 2, baseDelayMs: 1500, label: "Compaction Condense", reqOpts: { sessionId: chatKey, purpose: "compaction", timeout: 45_000 } }
  );
  return String(res?.choices?.[0]?.message?.content || "").trim();
}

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
    const formatted = formatConversationForSummary(toSummarize);

    let activeDecisions = [];
    try {
      activeDecisions = listActiveDecisions(sid);
    } catch (_) {}

    const prompt =
`Kamu adalah asisten pengelola memori percakapan AI. Tugasmu memperbarui ringkasan terstruktur obrolan antara User dan Assistant agar konteks jangka panjang tidak hilang.

${oldSummary ? `[Ringkasan Sebelumnya]:\n${oldSummary}\n\n` : ""}[Potongan Obrolan Baru yang Perlu Dirangkum]:
${formatted}

Instruksi:
1. Gabungkan ringkasan sebelumnya dengan obrolan baru. PERTAHANKAN detail lama yang masih relevan; hapus hanya yang jelas sudah usang, selesai, atau dibantah info baru.
2. Tulis dalam bahasa Indonesia, tanpa basa-basi atau kata pembuka, persis dengan bagian berikut (lewati bagian yang kosong):
Profil & preferensi user:
- (nama, bahasa/gaya jawaban yang diminta, kebiasaan, preferensi)
Topik & tugas berjalan:
- (apa yang sedang dikerjakan, sampai tahap mana, apa yang belum selesai)
Fakta & detail teknis:
- (path file, nama proyek, port, URL, perintah, versi, nama variabel/tabel, angka penting; tulis persis seperti aslinya)
Kesepakatan & pertanyaan terbuka:
- (hal yang sudah disetujui, hal yang masih menunggu jawaban user)
3. Satu butir = satu fakta singkat. Jangan mengarang. Total ringkasan maksimal sekitar ${SUMMARY_TARGET_CHARS} karakter, kecuali butuh lebih untuk menjaga detail teknis.
${buildDecisionExtractionPrompt(activeDecisions)}`;

    const client = getClient();
    const cfg = getConfig();
    const model = activeModel || cfg?.defaultModel || cfg?.model;
    let newSummary = "";
    let extractedDecisions = [];

    if (client && model) {
      try {
        const resp = await createChatCompletionWithRetry(
          client,
          {
            model,
            messages: [{ role: "user", content: prompt }],
            temperature: 0.3,
            stream: false
          },
          { maxAttempts: 2, baseDelayMs: 1500, label: "Memory Compaction", reqOpts: { sessionId: sid, purpose: "compaction", timeout: 60_000 } }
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
    if (newSummary.length > SUMMARY_MAX_CHARS && client && model) {
      try {
        const condensed = await condenseSummary(newSummary, sid, model);
        if (condensed.length >= 50 && condensed.length < newSummary.length) newSummary = condensed;
      } catch (e) {
        console.warn(`[Memory Compaction] Pemadatan ulang ringkasan sesi ${sid} gagal: ${e.message}`);
      }
      if (newSummary.length > SUMMARY_MAX_CHARS) {
        newSummary = cutAtLineBoundary(newSummary, SUMMARY_MAX_CHARS);
      }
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

module.exports = { maybeCompactHistory, formatConversationForSummary, cutAtLineBoundary, SUMMARY_TRIGGER, KEEP_RECENT };
