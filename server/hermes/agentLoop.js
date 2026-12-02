/**
 * server/hermes/agentLoop.js — Mesin eksekusi utama Provider `API` (Hermes × nroz) untuk AntiGPT.
 *
 * Fitur:
 * - Streaming SSE real-time (`thought`, `tool`, `delta`, `status`, `session`) langsung ke ChatView AntiGPT.
 * - Multimodality otomatis untuk gambar upload user di `/home/AntiGPT/project/uploads/*`.
 * - 6-Layer Anti-Amnesia Memory: SQLite `chat_memory` + `turnTranscript` + `midTurnCompressor` + `compaction` + `autoMemory` + `.memory/` + `knowledge`.
 * - Popup interaktif `ask_user` terhubung langsung ke `QuestionSheet` AntiGPT (`onQuestion`).
 * - Dukungan `AbortSignal` penuh saat user menekan tombol Stop di UI.
 */

const fs = require("fs");
const path = require("path");
const { getConfig, getClient, createChatCompletionWithRetry } = require("./config");
const { saveMemory, loadSessionHistory } = require("./dbHelper");
const { maybeCompactHistory } = require("./compaction");
const { buildMessagesWithSystem } = require("./prompt");
const { getAllToolDefinitions, executeTool, describeToolCall } = require("./agentTools");
const { createDoomLoopTracker } = require("./lib/doomLoopGuard");
const { pruneToolOutputsBatchCacheSafe } = require("./lib/toolOutputPruner");
const { createContextTracker } = require("./contextBudget");
const { maybeCompressMidTurnMessages, estimateMessagesChars } = require("./midTurnCompressor");
const { serializeTurnTranscript } = require("./turnTranscript");
const { formatTodoForInjection } = require("./tools/todo");
const { ingestChatMessage } = require("./knowledge");
const {
  ensureWorkspaceStructure,
  appendRawLog,
  saveTurnCheckpoint,
  clearTurnCheckpoint,
  saveTurnTrace,
  invalidateMemorySnapshot
} = require("./workspaceMemory");
const { slugifySession } = require("./paths");

const RAW_MAX_ROUNDS = process.env.MAX_TOOL_ROUNDS !== undefined ? Number(process.env.MAX_TOOL_ROUNDS) : 0;
const MAX_TOOL_ROUNDS = RAW_MAX_ROUNDS > 0 ? RAW_MAX_ROUNDS : Infinity;

const PARALLEL_SAFE_TOOLS = new Set([
  "file_read",
  "file_list",
  "code_search",
  "code_intel",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "search_raw_memory",
  "read_skill",
  "system_info",
  "check_command_output",
  "extract_document",
  "vision_analyze"
]);

const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

function extractDeltaText(val) {
  if (!val) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") return item.text || item.thinking || item.content || "";
        return "";
      })
      .join("");
  }
  if (typeof val === "object") return val.text || val.thinking || val.content || "";
  return "";
}

function firstResultLine(output) {
  const line = String(output || "").split("\n").find((l) => l.trim()) || "";
  return line.replace(/\s+/g, " ").trim().slice(0, 140);
}

function isFailedResult(output) {
  const s = String(output || "").trimStart();
  return s.startsWith("❌") || s.startsWith("⛔") || s.startsWith("⏱");
}

function traceArgs(name, args) {
  if (!args || typeof args !== "object") return "";
  const clip = (v, max = 140) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  if (name === "run_command") return clip(args.command, 160);
  if (name === "file_read" || name === "file_write" || name === "file_edit" || name === "file_list") return clip(args.path, 140);
  if (name === "code_search") return `${clip(args.query, 80)}${args.path ? ` @ ${clip(args.path, 60)}` : ""}`;
  return "";
}

function failureDetail(output) {
  const lines = String(output || "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  if (lines.length <= 1) return "";
  return lines.slice(1).join(" | ").replace(/\s+/g, " ").trim().slice(0, 380);
}

function parseUserAttachmentsBlock(rawPrompt, sessionDir) {
  const raw = String(rawPrompt || "");
  const marker = "\n\n[ATTACHMENTS]\n";
  const idx = raw.indexOf(marker);
  if (idx < 0) {
    return { cleanText: raw.trim(), attachments: [], imageParts: [] };
  }

  let cleanText = raw.slice(0, idx).trim();
  const attBlock = raw.slice(idx + marker.length);
  const attachments = [];
  const imageParts = [];

  for (const line of attBlock.split("\n")) {
    const m = /^-\s+(.+?)\s+\(([^)]+)\):\s+(.+?)\s*$/.exec(line.trim());
    if (!m) continue;
    const [, name, type, sbPath] = m;
    const baseName = path.posix.basename(sbPath.replace(/\\/g, "/"));
    const isUpload = sbPath.includes("/project/uploads/");
    const stored = isUpload && baseName ? `uploads/${baseName}` : null;
    const hostPath = isUpload && sessionDir ? path.join(sessionDir, "project", "uploads", baseName) : null;
    let size;
    if (hostPath && fs.existsSync(hostPath)) {
      try {
        const st = fs.statSync(hostPath);
        if (st.isFile()) {
          size = st.size;
          const ext = path.extname(hostPath).toLowerCase();
          const mime = IMAGE_MIME[ext];
          if (mime && st.size <= 10 * 1024 * 1024 && imageParts.length < 4) {
            const b64 = fs.readFileSync(hostPath).toString("base64");
            imageParts.push({
              type: "image_url",
              image_url: { url: `data:${mime};base64,${b64}` }
            });
          }
        }
      } catch (_) {}
    }
    attachments.push({
      name,
      type: type === "file" ? "" : type,
      ...(size !== undefined ? { size } : {}),
      ...(stored ? { stored } : {})
    });
  }

  if (attachments.length && cleanText === "Analisis file terlampir secara detail dan jelaskan temuan utamanya.") {
    cleanText = "";
  }
  return { cleanText, attachments, imageParts };
}

function classifyUiToolKind(name = "") {
  const n = String(name).toLowerCase();
  if (/command|process_session|run_code|execute_code_rpc|bash|shell/.test(n)) return "terminal";
  if (/write|edit|patch|undo/.test(n)) return "edit";
  if (/read|list|search|intel|extract_document|vision/.test(n)) return "read";
  if (/web|url|http_request/.test(n)) return "web";
  if (/ask_user|question/.test(n)) return "question";
  return "tool";
}

function mapContextUsage(tracker, totalPromptTokens, totalCompletionTokens) {
  if (!totalPromptTokens && !totalCompletionTokens) return null;
  return {
    input_tokens: totalPromptTokens,
    output_tokens: totalCompletionTokens,
    total_tokens: totalPromptTokens + totalCompletionTokens,
    ...(tracker?.lastCachedTokens ? { cache_read_tokens: tracker.lastCachedTokens } : {})
  };
}

/**
 * Menjalankan 1 giliran penuh Provider `API` dan mengirim event real-time ke `onEvent`.
 */
async function apiPromptLive(slug, rawPrompt, requestedModel, existingApiSessionId, onEvent, signal, { onQuestion } = {}) {
  const sessionId = slugifySession(slug || existingApiSessionId || "sesi");
  const apiSessionId = existingApiSessionId || `api-${sessionId}`;
  const emit = (ev) => {
    try {
      if (onEvent) onEvent(ev);
    } catch (_) {}
  };

  if (signal?.aborted) {
    return { status: "CANCELLED", response: "", cancelled: true, conversation_id: apiSessionId };
  }

  const cfg = getConfig();
  const client = getClient();
  if (!client || !cfg.baseUrl || !cfg.apiKey) {
    return {
      status: "ERROR",
      response: "Belum mengatur API Key. Buka menu Akun → bagian API.",
      needLogin: true,
      conversation_id: apiSessionId
    };
  }

  let activeModel = String(requestedModel || cfg.defaultModel || "gpt-6.1-sol").trim();
  const { baseDir } = ensureWorkspaceStructure(sessionId);
  emit({ kind: "session", id: apiSessionId });

  // 1. Muat riwayat sebelumnya dari SQLite sebelum menyimpan pesan user baru
  const priorHistory = loadSessionHistory(sessionId, 30);

  // 2. Parse lampiran & simpan pesan user ke SQLite + raw log
  const { cleanText, attachments, imageParts } = parseUserAttachmentsBlock(rawPrompt, baseDir);
  const userVisibleText = cleanText || (attachments.length ? `[Lampiran: ${attachments.map((a) => a.name).join(", ")}]` : String(rawPrompt || ""));
  const userCreatedAt = Date.now();
  const turnId = String(saveMemory(sessionId, "user", cleanText, null, { attachments, createdAt: userCreatedAt }));
  appendRawLog(sessionId, "user", cleanText, { attachments });
  ingestChatMessage(sessionId, "user", cleanText).catch(() => {});

  // 3. Susun pesan untuk LLM (invarian 1 system message statis + <memory-context> di pesan user terakhir)
  const userMessageForWire =
    imageParts.length > 0
      ? {
          role: "user",
          content: [{ type: "text", text: String(rawPrompt || "") }, ...imageParts]
        }
      : {
          role: "user",
          content: String(rawPrompt || "")
        };

  const currentMessages = buildMessagesWithSystem([...priorHistory, userMessageForWire], sessionId);
  const turnStartIdx = currentMessages.length - 1;
  const originalToolOutputs = new Map();
  const contextTracker = createContextTracker(activeModel);
  const doomGuard = createDoomLoopTracker({ warnThreshold: 3, abortThreshold: 6 });

  const traceSteps = [];
  const uiSteps = [];
  let thoughtSeq = 0;
  let toolSeq = 0;
  let lastEmittedKind = null;
  let accumulatedAnswer = "";
  let lastAssistantNote = "";
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;

  const isCancelled = () => Boolean(signal?.aborted);
  const buildTranscript = () => {
    const turnSlice = currentMessages.slice(turnStartIdx + 1).map((m) => {
      if (m?.role === "tool" && m.tool_call_id && originalToolOutputs.has(m.tool_call_id)) {
        return { ...m, content: originalToolOutputs.get(m.tool_call_id) };
      }
      return m;
    });
    return serializeTurnTranscript(turnSlice, { turnId });
  };

  const pushOrUpdateUiStep = (stepObj) => {
    const idx = uiSteps.findIndex((s) => s.id === stepObj.id);
    if (idx >= 0) uiSteps[idx] = { ...uiSteps[idx], ...stepObj };
    else uiSteps.push(stepObj);
  };

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (isCancelled()) break;

      let assistantContent = "";
      let assistantReasoning = "";
      let assistantReasoningDetails = null;
      let toolCalls = [];
      let streamSucceeded = false;

      const streamAbort = new AbortController();
      const onOuterAbort = () => {
        try { streamAbort.abort(); } catch (_) {}
      };
      signal?.addEventListener("abort", onOuterAbort, { once: true });

      contextTracker.setModel(activeModel);
      contextTracker.noteRequest(estimateMessagesChars(currentMessages));

      let currentThoughtId = null;

      try {
        const stream = await client.chat.completions.create(
          {
            model: activeModel,
            messages: currentMessages,
            tools: getAllToolDefinitions(),
            stream: true
          },
          { signal: streamAbort.signal, sessionId }
        );

        const toolCallAccumulator = {};

        for await (const chunk of stream) {
          if (isCancelled()) {
            streamAbort.abort();
            break;
          }

          if (chunk.usage) {
            contextTracker.noteUsage(chunk.usage);
            totalPromptTokens += Number(chunk.usage.prompt_tokens) || 0;
            totalCompletionTokens += Number(chunk.usage.completion_tokens) || 0;
          }

          const choice = chunk.choices && chunk.choices[0];
          if (!choice) continue;

          const delta = choice.delta || {};
          const rDelta = extractDeltaText(delta.reasoning_content || delta.reasoning);
          const cDelta = extractDeltaText(delta.content);

          if (rDelta) {
            assistantReasoning += rDelta;
            if (!currentThoughtId || lastEmittedKind !== "thought") {
              currentThoughtId = `think-${++thoughtSeq}`;
              pushOrUpdateUiStep({ id: currentThoughtId, kind: "think", label: "Berpikir", text: rDelta, status: "done" });
            } else {
              const cur = uiSteps.find((s) => s.id === currentThoughtId);
              pushOrUpdateUiStep({ id: currentThoughtId, text: (cur?.text || "") + rDelta });
            }
            lastEmittedKind = "thought";
            emit({ kind: "thought", id: currentThoughtId, text: rDelta });
          }

          if (cDelta) {
            const needsSep =
              lastEmittedKind &&
              lastEmittedKind !== "text" &&
              accumulatedAnswer &&
              !accumulatedAnswer.endsWith("\n\n") &&
              !cDelta.startsWith("\n");
            const outPiece = needsSep ? `\n\n${cDelta}` : cDelta;
            assistantContent += cDelta;
            accumulatedAnswer += outPiece;
            lastEmittedKind = "text";
            emit({ kind: "delta", text: outPiece });
          }

          if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
            assistantReasoningDetails = [...(assistantReasoningDetails || []), ...delta.reasoning_details];
          }

          if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (!toolCallAccumulator[idx]) {
                toolCallAccumulator[idx] = { id: tc.id || "", type: "function", function: { name: "", arguments: "" } };
              }
              if (tc.id) toolCallAccumulator[idx].id = tc.id;
              if (tc.function?.name) toolCallAccumulator[idx].function.name += tc.function.name;
              if (tc.function?.arguments) toolCallAccumulator[idx].function.arguments += tc.function.arguments;
              if (tc.extra_content) toolCallAccumulator[idx].extra_content = tc.extra_content;
              if (tc.function?.thought_signature) {
                toolCallAccumulator[idx].function.thought_signature = tc.function.thought_signature;
              }
            }
          }
        }

        toolCalls = Object.values(toolCallAccumulator);
        streamSucceeded = true;
      } catch (streamErr) {
        if (isCancelled()) break;
        console.warn(`[Hermes Stream] Sesi ${sessionId} stream gagal (${streamErr.message}); mencoba fallback non-stream...`);
      } finally {
        signal?.removeEventListener("abort", onOuterAbort);
      }

      if (isCancelled()) break;

      // Fallback non-streaming dengan Auto-Retry bila SSE terputus sebelum selesai
      if (!streamSucceeded) {
        const fallbackRes = await createChatCompletionWithRetry(
          client,
          {
            model: activeModel,
            messages: currentMessages,
            tools: getAllToolDefinitions(),
            stream: false
          },
          { maxAttempts: 3, baseDelayMs: 1500, label: "Hermes Fallback", reqOpts: { sessionId, signal } }
        );
        if (fallbackRes.usage) {
          contextTracker.noteUsage(fallbackRes.usage);
          totalPromptTokens += Number(fallbackRes.usage.prompt_tokens) || 0;
          totalCompletionTokens += Number(fallbackRes.usage.completion_tokens) || 0;
        }
        const msg = fallbackRes.choices?.[0]?.message || {};
        const fbReasoning = extractDeltaText(msg.reasoning_content || msg.reasoning);
        const fbContent = msg.content || "";
        assistantReasoningDetails = msg.reasoning_details || null;
        toolCalls = msg.tool_calls || [];

        if (fbReasoning) {
          assistantReasoning = fbReasoning;
          const tid = `think-${++thoughtSeq}`;
          pushOrUpdateUiStep({ id: tid, kind: "think", label: "Berpikir", text: fbReasoning, status: "done" });
          lastEmittedKind = "thought";
          emit({ kind: "thought", id: tid, text: fbReasoning });
        }
        if (fbContent) {
          const needsSep =
            lastEmittedKind &&
            lastEmittedKind !== "text" &&
            accumulatedAnswer &&
            !accumulatedAnswer.endsWith("\n\n") &&
            !fbContent.startsWith("\n");
          const outPiece = needsSep ? `\n\n${fbContent}` : fbContent;
          assistantContent = fbContent;
          accumulatedAnswer += outPiece;
          lastEmittedKind = "text";
          emit({ kind: "delta", text: outPiece });
        }
      }

      // Tidak ada tool call -> giliran selesai!
      if (!toolCalls || toolCalls.length === 0) {
        if (!accumulatedAnswer.trim() && assistantContent.trim()) {
          accumulatedAnswer = assistantContent.trim();
          emit({ kind: "delta", text: accumulatedAnswer });
        }
        break;
      }

      if (assistantContent.trim()) lastAssistantNote = assistantContent.trim();

      currentMessages.push({
        role: "assistant",
        content: assistantContent || null,
        tool_calls: toolCalls,
        ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
        ...(assistantReasoningDetails ? { reasoning_details: assistantReasoningDetails } : {})
      });

      const parsedCalls = toolCalls.map((tc) => {
        const fnName = tc.function?.name || "tool";
        let fnArgs = {};
        try {
          fnArgs = JSON.parse(tc.function?.arguments || "{}");
        } catch {
          fnArgs = {};
        }
        return {
          tc,
          id: tc.id || `call_${++toolSeq}`,
          fnName,
          fnArgs,
          title: describeToolCall(fnName, fnArgs)
        };
      });

      const canRunParallel =
        parsedCalls.length > 1 && parsedCalls.every((c) => PARALLEL_SAFE_TOOLS.has(c.fnName));

      const executeSingleCall = async (callItem) => {
        const startedAt = Date.now();
        lastEmittedKind = "tool";
        emit({
          kind: "tool",
          id: callItem.id,
          name: callItem.fnName,
          title: callItem.title,
          params: callItem.fnArgs,
          status: "running",
          duration: null,
          output: null
        });

        const toolOut = await executeTool(callItem.fnName, callItem.fnArgs, {
          sessionId,
          client,
          model: activeModel,
          shouldAbort: isCancelled,
          onQuestion,
          toolCallId: callItem.id,
          onSubagentProgress: (prog) => {
            emit({
              kind: "status",
              text: `Subagent ${prog.role}: ${describeToolCall(prog.tool, prog.args)} (langkah ${prog.step})`
            });
          }
        });

        const durationSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
        const failed = isFailedResult(toolOut);
        const clippedUiOut = toolOut ? String(toolOut).slice(0, 1500) : null;

        emit({
          kind: "tool",
          id: callItem.id,
          name: callItem.fnName,
          title: callItem.title,
          params: callItem.fnArgs,
          status: failed ? "error" : "done",
          duration: durationSec,
          output: clippedUiOut
        });

        pushOrUpdateUiStep({
          id: callItem.id,
          kind: classifyUiToolKind(callItem.fnName),
          tool: callItem.fnName,
          label: callItem.title,
          status: "done",
          ...(failed ? { error: true } : {}),
          duration: durationSec,
          output: clippedUiOut
        });

        traceSteps.push({
          n: traceSteps.length + 1,
          desc: callItem.title,
          args: traceArgs(callItem.fnName, callItem.fnArgs),
          ok: !failed,
          result: firstResultLine(toolOut),
          ...(failed ? { detail: failureDetail(toolOut) } : {})
        });

        originalToolOutputs.set(callItem.tc.id, toolOut);
        return {
          callItem,
          toolOut,
          failed,
          wireMsg: {
            role: "tool",
            tool_call_id: callItem.tc.id,
            content: toolOut
          }
        };
      };

      const roundExecuted = [];
      if (canRunParallel) {
        const outs = await Promise.all(parsedCalls.map((c) => executeSingleCall(c)));
        for (const o of outs) {
          currentMessages.push(o.wireMsg);
          roundExecuted.push({ name: o.callItem.fnName, args: o.callItem.fnArgs, result: o.toolOut, ok: !o.failed });
        }
      } else {
        for (const c of parsedCalls) {
          if (isCancelled()) break;
          const o = await executeSingleCall(c);
          currentMessages.push(o.wireMsg);
          roundExecuted.push({ name: o.callItem.fnName, args: o.callItem.fnArgs, result: o.toolOut, ok: !o.failed });
        }
      }

      if (isCancelled()) break;

      // Doom-Loop Guard
      const loopCheck = doomGuard.recordRound(roundExecuted);
      if (loopCheck.status === "warn" && loopCheck.warningMessage) {
        currentMessages.push({ role: "user", content: loopCheck.warningMessage });
      } else if (loopCheck.status === "abort") {
        const stopNote = `\n\n⚠️ *Anti-Doom-Loop Guard*: Pengerjaan dihentikan otomatis karena ${loopCheck.reason}`;
        accumulatedAnswer = accumulatedAnswer ? `${accumulatedAnswer}${stopNote}` : stopNote.trim();
        emit({ kind: "delta", text: stopNote });
        saveTurnCheckpoint(sessionId, {
          status: "doom_loop",
          userRequest: userVisibleText,
          steps: traceSteps,
          lastAssistantNote
        });
        break;
      }

      // Pemangkasan output tool lama (cache-safe) + Mid-Turn Context Compression
      pruneToolOutputsBatchCacheSafe(currentMessages);
      await maybeCompressMidTurnMessages(currentMessages, {
        client,
        model: activeModel,
        sessionId,
        thresholdChars: contextTracker.thresholdChars(),
        originalToolOutputs,
        turnStartIdx,
        formatTodoFn: formatTodoForInjection
      });
    }

    if (isCancelled()) {
      const partial = accumulatedAnswer.trim();
      if (partial || traceSteps.length) {
        saveMemory(sessionId, "assistant", partial || "(Dihentikan pengguna)", null, {
          transcript: buildTranscript(),
          steps: uiSteps
        });
        appendRawLog(sessionId, "assistant", partial || "(Dihentikan pengguna)", { steps: uiSteps });
        saveTurnCheckpoint(sessionId, {
          status: "stopped",
          userRequest: userVisibleText,
          steps: traceSteps,
          lastAssistantNote: partial || lastAssistantNote
        });
        saveTurnTrace(sessionId, {
          status: "stopped",
          userRequest: userVisibleText,
          steps: traceSteps,
          finalNote: partial,
          turnId
        });
        invalidateMemorySnapshot(sessionId);
      }
      return {
        status: "CANCELLED",
        cancelled: true,
        response: partial,
        conversation_id: apiSessionId,
        usage: mapContextUsage(contextTracker, totalPromptTokens, totalCompletionTokens)
      };
    }

    const finalText = accumulatedAnswer.trim() || "(Selesai)";
    clearTurnCheckpoint(sessionId);
    saveMemory(sessionId, "assistant", finalText, null, {
      transcript: buildTranscript(),
      steps: uiSteps
    });
    appendRawLog(sessionId, "assistant", finalText, { steps: uiSteps });
    saveTurnTrace(sessionId, {
      status: "done",
      userRequest: userVisibleText,
      steps: traceSteps,
      finalNote: finalText,
      turnId
    });
    invalidateMemorySnapshot(sessionId);

    // Jalankan ingest RAG & rolling compaction secara background agar respons selesai instan ke user
    ingestChatMessage(sessionId, "assistant", finalText).catch(() => {});
    maybeCompactHistory(sessionId, activeModel).catch(() => {});

    return {
      status: "SUCCESS",
      response: finalText,
      conversation_id: apiSessionId,
      usage: mapContextUsage(contextTracker, totalPromptTokens, totalCompletionTokens)
    };
  } catch (err) {
    if (isCancelled()) {
      return { status: "CANCELLED", cancelled: true, response: accumulatedAnswer.trim(), conversation_id: apiSessionId };
    }
    const errMsg = String(err?.message || err);
    saveTurnCheckpoint(sessionId, {
      status: "error",
      userRequest: userVisibleText,
      steps: traceSteps,
      lastAssistantNote: accumulatedAnswer || lastAssistantNote
    });
    saveTurnTrace(sessionId, {
      status: "error",
      userRequest: userVisibleText,
      steps: traceSteps,
      finalNote: errMsg,
      turnId
    });
    invalidateMemorySnapshot(sessionId);

    const status = Number(err?.status || err?.statusCode || 0);
    const isAuthErr = status === 401 || /invalid[_ ]api[_ ]key|unauthorized|incorrect api key/i.test(errMsg);
    const isLimitErr = status === 429 || /quota|insufficient_quota|balance|rate.?limit/i.test(errMsg);

    return {
      status: "ERROR",
      response: accumulatedAnswer.trim() ? `${accumulatedAnswer.trim()}\n\nError API: ${errMsg}` : `Error API: ${errMsg}`,
      raw_output: errMsg,
      needLogin: isAuthErr,
      limitDetected: isLimitErr ? { window: "api", label: "Kuota / Rate Limit API" } : null,
      conversation_id: apiSessionId
    };
  }
}

module.exports = { apiPromptLive };
