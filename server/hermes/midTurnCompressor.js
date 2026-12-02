/**
 * server/hermes/midTurnCompressor.js — Kompresi Konteks Tengah-Giliran ala Hermes Agent.
 */

const { getTranscriptTurnId } = require("./turnTranscript");

const DEFAULT_COMPRESS_THRESHOLD_CHARS = Number(process.env.MID_TURN_COMPRESS_CHARS) || 90_000;
const KEEP_RECENT_GROUPS = 6;
const MIN_KEEP_GROUPS = 2;
const MIN_COMPRESS_GROUPS = 4;
const COMPRESSION_MARKER = "[KOMPRESI KONTEKS TENGAH-GILIRAN";
const LLM_STEP_SNIPPET_CHARS = 1500;
const LLM_STEP_MIN_SNIPPET_CHARS = 300;
const LLM_DIGEST_MAX_CHARS = 40_000;
const SUMMARY_MAX_CHARS = 4000;
const compressionSummaries = new WeakMap();
const IMAGE_PART_CHARS = 3000;

function estimateMessagesChars(messages) {
  let total = 0;
  for (const m of messages || []) {
    if (!m) continue;
    if (typeof m.content === "string") total += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === "string") total += part.length;
        else if (part?.type === "text") total += String(part.text || "").length;
        else if (part?.type === "image_url" || part?.type === "image") total += IMAGE_PART_CHARS;
        else total += JSON.stringify(part || "").length;
      }
    }
    if (Array.isArray(m.tool_calls)) total += JSON.stringify(m.tool_calls).length;
    if (typeof m.reasoning_content === "string") total += m.reasoning_content.length;
  }
  return total;
}

function groupAtomicTurnUnits(messages, startIdx) {
  const units = [];
  let i = startIdx;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const unit = [msg];
      i++;
      while (i < messages.length && messages[i]?.role === "tool") {
        unit.push(messages[i]);
        i++;
      }
      units.push(unit);
    } else {
      units.push([msg]);
      i++;
    }
  }
  return units;
}

function resolveToolOutput(unit, toolCall, originalToolOutputs) {
  if (originalToolOutputs && toolCall?.id && originalToolOutputs.has(toolCall.id)) {
    return String(originalToolOutputs.get(toolCall.id) ?? "");
  }
  const toolReply = unit.find((m) => m.role === "tool" && m.tool_call_id === toolCall?.id);
  return String(toolReply?.content || "");
}

function isFailedOutput(text) {
  const t = String(text || "").trimStart();
  return t.startsWith("❌") || t.startsWith("⛔") || t.startsWith("⏱");
}

function headTailExcerpt(text, maxChars) {
  const src = String(text || "").trim();
  if (src.length <= maxChars) return src;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = maxChars - headLen;
  return `${src.slice(0, headLen)}\n[... ${src.length - maxChars} karakter dilewati ...]\n${src.slice(-tailLen)}`;
}

function buildDeterministicFallbackSummary(units, originalToolOutputs = null) {
  const lines = [];
  let stepCounter = 0;
  for (const unit of units) {
    const head = unit[0];
    if (!head) continue;
    if (head.role === "assistant" && Array.isArray(head.tool_calls)) {
      for (const tc of head.tool_calls) {
        stepCounter++;
        const fn = tc?.function?.name || "tool";
        const argsPreview = String(tc?.function?.arguments || "{}").replace(/\s+/g, " ").slice(0, 120);
        const output = resolveToolOutput(unit, tc, originalToolOutputs);
        const replyLine = (output.split("\n").find((l) => l.trim()) || "selesai").trim().slice(0, 140);
        let line = `- Langkah #${stepCounter}: ${fn}(${argsPreview}) -> ${replyLine}`;
        if (isFailedOutput(output)) {
          const tail = output.trim().slice(-220).replace(/\s+/g, " ");
          if (tail && !replyLine.includes(tail)) line += ` | error: ${tail}`;
        }
        lines.push(line);
      }
    } else if (typeof head.content === "string" && head.content.trim()) {
      lines.push(`- Catatan ${head.role === "user" ? "User" : "AI"}: ${head.content.replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  return lines.slice(-35).join("\n");
}

function buildLlmDigest(units, originalToolOutputs = null, maxChars = LLM_DIGEST_MAX_CHARS) {
  const entries = [];
  let stepCounter = 0;
  for (const unit of units) {
    const head = unit[0];
    if (!head) continue;
    if (head.role === "assistant" && Array.isArray(head.tool_calls)) {
      if (typeof head.content === "string" && head.content.trim()) {
        entries.push({ text: `Catatan AI: ${head.content.trim().slice(0, 400)}` });
      }
      for (const tc of head.tool_calls) {
        stepCounter++;
        const fn = tc?.function?.name || "tool";
        const args = String(tc?.function?.arguments || "{}").replace(/\s+/g, " ").slice(0, 300);
        const output = resolveToolOutput(unit, tc, originalToolOutputs);
        entries.push({
          header: `### Langkah #${stepCounter}${isFailedOutput(output) ? " (GAGAL)" : ""}: ${fn}(${args})`,
          output
        });
      }
    } else if (typeof head.content === "string" && head.content.trim()) {
      entries.push({ text: `Catatan ${head.role === "user" ? "User" : "AI"}: ${head.content.trim().slice(0, 400)}` });
    }
  }

  const outputCount = entries.filter((e) => e.output !== undefined).length || 1;
  const fixedChars = entries.reduce((n, e) => n + (e.text || e.header || "").length + 2, 0);
  const perStep = Math.max(
    LLM_STEP_MIN_SNIPPET_CHARS,
    Math.min(LLM_STEP_SNIPPET_CHARS, Math.floor((maxChars - fixedChars) / outputCount))
  );
  const blocks = entries.map((e) =>
    e.output !== undefined ? `${e.header}\n${headTailExcerpt(e.output, perStep) || "(output kosong)"}` : e.text
  );
  let digest = blocks.join("\n\n");
  if (digest.length > maxChars) digest = `[... langkah paling awal dilewati ...]\n${digest.slice(-maxChars)}`;
  return digest;
}

async function maybeCompressMidTurnMessages(
  messages,
  {
    client = null,
    model = "",
    sessionId = "default",
    thresholdChars = DEFAULT_COMPRESS_THRESHOLD_CHARS,
    keepRecentGroups = KEEP_RECENT_GROUPS,
    minCompressGroups = MIN_COMPRESS_GROUPS,
    originalToolOutputs = null,
    turnStartIdx = null,
    formatTodoFn = null
  } = {}
) {
  if (!Array.isArray(messages) || messages.length < 10) {
    return { compressed: false, beforeChars: 0, afterChars: 0 };
  }

  const beforeChars = estimateMessagesChars(messages);
  if (beforeChars < thresholdChars) {
    return { compressed: false, beforeChars, afterChars: beforeChars };
  }

  let anchorIdx = messages[0]?.role === "system" ? 1 : 0;
  let turnStart = Number.isInteger(turnStartIdx) && turnStartIdx >= anchorIdx ? turnStartIdx : -1;
  if (turnStart === -1) {
    let lastTagged = -1;
    messages.forEach((m, i) => {
      if (getTranscriptTurnId(m)) lastTagged = i;
    });
    turnStart = lastTagged >= 0 ? lastTagged + 1 : anchorIdx;
  }

  let droppedHistoryMessages = 0;
  const historyTurnIds = [];
  for (let i = 0; i < turnStart; i++) {
    const id = getTranscriptTurnId(messages[i]);
    if (id && !historyTurnIds.includes(id)) historyTurnIds.push(id);
  }
  for (const id of historyTurnIds) {
    if (estimateMessagesChars(messages) < thresholdChars) break;
    let removedBeforeStart = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (getTranscriptTurnId(messages[i]) === id) {
        if (i < turnStart) removedBeforeStart++;
        messages.splice(i, 1);
      }
    }
    turnStart -= removedBeforeStart;
    droppedHistoryMessages += removedBeforeStart;
  }
  if (droppedHistoryMessages > 0 && estimateMessagesChars(messages) < thresholdChars) {
    const afterDrop = estimateMessagesChars(messages);
    return { compressed: true, beforeChars, afterChars: afterDrop, droppedHistoryMessages, compressedUnits: 0 };
  }

  let firstToolTurnIdx = -1;
  for (let i = turnStart; i < messages.length; i++) {
    if (messages[i]?.role === "assistant" && Array.isArray(messages[i].tool_calls) && messages[i].tool_calls.length > 0) {
      firstToolTurnIdx = i;
      break;
    }
  }
  if (firstToolTurnIdx === -1) {
    const afterChars = estimateMessagesChars(messages);
    return { compressed: droppedHistoryMessages > 0, beforeChars, afterChars, droppedHistoryMessages };
  }

  const units = groupAtomicTurnUnits(messages, firstToolTurnIdx);
  let keep = Math.min(keepRecentGroups, units.length);
  while (keep > MIN_KEEP_GROUPS && estimateMessagesChars(units.slice(units.length - keep).flat()) > thresholdChars * 0.4) {
    keep--;
  }
  const minCompress = Math.min(minCompressGroups, Math.max(1, units.length - keep));
  if (units.length - keep < Math.max(minCompress, 2)) {
    const afterChars = estimateMessagesChars(messages);
    return { compressed: droppedHistoryMessages > 0, beforeChars, afterChars, droppedHistoryMessages };
  }

  const unitsToCompress = units.slice(0, units.length - keep);
  const unitsToKeep = units.slice(units.length - keep);

  const headMessages = [];
  const previousSummaries = [];
  for (const m of messages.slice(0, firstToolTurnIdx)) {
    if (m?.role === "user" && typeof m.content === "string" && m.content.includes(COMPRESSION_MARKER)) {
      previousSummaries.push(String(compressionSummaries.get(m) ?? m.content).trim());
    } else {
      headMessages.push(m);
    }
  }
  const previousSummary = previousSummaries.join("\n");
  const deterministicDigest = buildDeterministicFallbackSummary(unitsToCompress, originalToolOutputs);
  let summaryText = previousSummary
    ? `${previousSummary}\n${deterministicDigest}`.slice(-SUMMARY_MAX_CHARS)
    : deterministicDigest;

  if (client && client.chat?.completions?.create && model) {
    try {
      const llmDigest = buildLlmDigest(unitsToCompress, originalToolOutputs);
      const prompt = [
        "Ringkas langkah-langkah eksekusi tool AI berikut menjadi catatan progres teknis yang padat dalam Bahasa Indonesia (maksimal 2500 karakter).",
        "WAJIB pertahankan persis: path file yang dibaca/dibuat/diubah, temuan kode penting, bug/error dan solusinya, perintah yang dijalankan beserta hasilnya, serta port/proses background aktif.",
        "Tulis langsung dalam poin-poin singkat tanpa kata pengantar.",
        "",
        previousSummary ? `[Ringkasan Sebelumnya]:\n${previousSummary}\n` : "",
        "[Langkah yang Perlu Diringkas]:",
        llmDigest
      ].join("\n");

      const res = await client.chat.completions.create(
        { model, messages: [{ role: "user", content: prompt }], stream: false },
        { sessionId, timeout: 45_000 }
      );
      const llmSummary = String(res?.choices?.[0]?.message?.content || "").trim();
      if (llmSummary.length >= 30) summaryText = llmSummary.slice(0, SUMMARY_MAX_CHARS);
    } catch (_) {}
  }

  const todoBlock = typeof formatTodoFn === "function" ? formatTodoFn(sessionId) : "";
  const syntheticCheckpointMsg = {
    role: "user",
    content: [
      `<memory-context>${COMPRESSION_MARKER} — ${unitsToCompress.length} grup langkah awal telah dipadatkan agar hemat konteks]`,
      summaryText,
      todoBlock || "",
      `Lanjutkan pekerjaan dari langkah terakhir di bawah tanpa mengulangi pekerjaan yang sudah selesai.</memory-context>`
    ]
      .filter(Boolean)
      .join("\n\n")
  };

  compressionSummaries.set(syntheticCheckpointMsg, summaryText);
  messages.splice(0, messages.length, ...headMessages, syntheticCheckpointMsg, ...unitsToKeep.flat());

  if (originalToolOutputs) {
    for (const unit of unitsToCompress) {
      for (const tc of unit[0]?.tool_calls || []) originalToolOutputs.delete(tc?.id);
    }
  }
  const afterChars = estimateMessagesChars(messages);
  return { compressed: true, beforeChars, afterChars, compressedUnits: unitsToCompress.length, droppedHistoryMessages };
}

module.exports = {
  estimateMessagesChars,
  maybeCompressMidTurnMessages,
  DEFAULT_COMPRESS_THRESHOLD_CHARS
};
