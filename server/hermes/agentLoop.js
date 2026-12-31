/**
 * server/hermes/agentLoop.js — Mesin Eksekusi Utama Provider `API` (DeepSeek Harness × Subagent v3 × Multi-Provider Fallback) untuk AntiGPT.
 *
 * Fitur:
 * - Streaming SSE real-time (`thought`, `tool`, `delta`, `status`, `session`) dengan kaskade fallback lintas-provider otomatis + Stream Idle Watchdog.
 * - Replay penuh `reasoning_content` + `reasoning_signature` + `reasoning_details` (Anthropic/DeepSeek/OpenAI/Gemini).
 * - Strict JSON tool-args validation (`parseToolArgsStrict`), Auto Secret Redaction, & Deferred Tools per sesi.
 * - 6-Layer Anti-Amnesia Memory: SQLite `chat_memory` + `turnTranscript` + `midTurnCompressor` + `compaction` + `autoMemory` + `.memory/` + `knowledge`.
 * - Popup interaktif `ask_user` & PreToolUse Approval Gate terhubung langsung ke `QuestionSheet` AntiGPT (`onQuestion`).
 */

const fs = require("fs");
const path = require("path");
const {
  getConfig,
  getClient,
  isConfigured,
  getModelChain,
  getClientForModel,
  formatModelLabel,
  createChatCompletionWithRetry,
  recordModelSuccess,
  recordModelFailure
} = require("./config");
const { saveMemory, loadSessionHistory } = require("./dbHelper");
const { maybeCompactHistory } = require("./compaction");
const { buildMessagesWithSystem } = require("./prompt");
const { getAllToolDefinitions, executeTool, describeToolCall } = require("./agentTools");
const { createDoomLoopTracker } = require("./lib/doomLoopGuard");
const { pruneToolOutputsBatchCacheSafe } = require("./lib/toolOutputPruner");
const { redactSecrets } = require("./lib/secretRedactor");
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
const STREAM_IDLE_TIMEOUT_MS = Number(process.env.STREAM_IDLE_TIMEOUT_MS) || 60_000;

const PARALLEL_SAFE_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "lsp",
  "job_list",
  "tool_search",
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
  "vision_analyze",
  "list_agents",
  "swarm_read"
]);

const IMAGE_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

/** Memutus SSE stream yang menggantung diam tanpa chunk agar segera failover ke model/provider cadangan. */
async function* withStreamIdleWatchdog(stream, { idleTimeoutMs = STREAM_IDLE_TIMEOUT_MS, abortController = null } = {}) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== "function") return;
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
    yield* stream;
    return;
  }
  const iterator = stream[Symbol.asyncIterator]();
  while (true) {
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Stream menggantung tanpa chunk selama ${Math.round(idleTimeoutMs / 1000)}s`);
        err.code = "STREAM_STALL";
        err.isTransient = true;
        if (abortController && typeof abortController.abort === "function") {
          try { abortController.abort(err); } catch (_) {}
        }
        reject(err);
      }, idleTimeoutMs);
    });
    let nextRes;
    try {
      nextRes = await Promise.race([iterator.next(), timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (nextRes.done) break;
    yield nextRes.value;
  }
}

function parseToolArgsStrict(fnName, rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === "") return { ok: true, args: {} };
  if (typeof rawArgs === "object") return { ok: true, args: rawArgs };
  try {
    const parsed = JSON.parse(String(rawArgs));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `❌ Argumen tool '${fnName}' harus berupa objek JSON.` };
    }
    return { ok: true, args: parsed };
  } catch (err) {
    return {
      ok: false,
      error: `❌ Argumen JSON untuk tool '${fnName}' rusak (${err.message}). Perbaiki format JSON (escape kutip/newline) lalu panggil ulang.`
    };
  }
}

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

const TRACE_ARG_KEYS = [
  "file_path",
  "path",
  "workdir",
  "command",
  "url",
  "query",
  "pattern",
  "include",
  "job_id",
  "agent_id",
  "name"
];

function traceArgs(fnArgs) {
  if (!fnArgs || typeof fnArgs !== "object") return "";
  const parts = [];
  for (const key of TRACE_ARG_KEYS) {
    const val = fnArgs[key];
    if (val === undefined || val === null || val === "" || typeof val === "object") continue;
    parts.push(`${key}=${String(val).replace(/\s+/g, " ").slice(0, 120)}`);
  }
  return parts.join(", ").slice(0, 200);
}

function failureDetail(output) {
  const text = String(output || "").trim();
  if (!text) return "";
  return text.slice(-380).replace(/\s+/g, " ").trim();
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
  if (/^(bash|job_|run_command|check_command|wait_command|process_session|run_code|execute_code_rpc)/.test(n)) return "terminal";
  if (/^(write|edit|apply_patch|file_write|file_edit|workspace_undo)/.test(n)) return "edit";
  if (/^(read|glob|grep|lsp|file_read|file_list|code_search|code_intel|extract_document|vision_analyze|tool_search)/.test(n)) return "read";
  if (/^(web_search|read_url|http_request)/.test(n)) return "web";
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
 * Menjalankan 1 giliran penuh Provider `API` dengan kaskade Multi-Provider Fallback.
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
  if (!isConfigured()) {
    return {
      status: "ERROR",
      response: "Belum mengatur API Key. Buka menu Akun → bagian API.",
      needLogin: true,
      conversation_id: apiSessionId
    };
  }

  let activeModelSpec = String(requestedModel || cfg.defaultModel || "gpt-6.1-sol").trim();
  const initialChain = getModelChain(activeModelSpec);
  if (initialChain.length > 0 && !getClientForModel(activeModelSpec).client) {
    activeModelSpec = initialChain[0];
  }
  const initialClient = getClientForModel(activeModelSpec, getClient()).client;
  if (!initialClient) {
    return {
      status: "ERROR",
      response: "Belum ada provider API aktif dengan Base URL & API Key valid. Buka menu Akun → bagian API.",
      needLogin: true,
      conversation_id: apiSessionId
    };
  }

  const { baseDir } = ensureWorkspaceStructure(sessionId);
  emit({ kind: "session", id: apiSessionId });

  // 1. Muat riwayat sebelumnya dari SQLite
  const priorHistory = loadSessionHistory(sessionId, 30);

  // 2. Parse lampiran & simpan pesan user ke SQLite + raw log
  const { cleanText, attachments, imageParts } = parseUserAttachmentsBlock(rawPrompt, baseDir);
  const userVisibleText =
    cleanText || (attachments.length ? `[Lampiran: ${attachments.map((a) => a.name).join(", ")}]` : String(rawPrompt || ""));
  const userCreatedAt = Date.now();
  const turnId = String(saveMemory(sessionId, "user", cleanText, null, { attachments, createdAt: userCreatedAt }));
  appendRawLog(sessionId, "user", cleanText, { attachments });
  ingestChatMessage(sessionId, "user", cleanText).catch(() => {});

  // 3. Susun pesan cache-safe (1 static system[0] + <memory-context> di user terakhir + auto-activate deferred tools)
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
  const contextTracker = createContextTracker(activeModelSpec);
  const doomGuard = createDoomLoopTracker({ warnThreshold: 3, abortThreshold: 6 });

  const traceSteps = [];
  const uiSteps = [];
  const uiParts = [];
  let thoughtSeq = 0;
  let toolSeq = 0;
  let lastEmittedKind = null;
  let accumulatedAnswer = "";
  let lastAssistantNote = "";
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let lastUsedProvider = "default";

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
    const merged = idx >= 0 ? { ...uiSteps[idx], ...stepObj } : { ...stepObj };
    if (idx >= 0) uiSteps[idx] = merged;
    else uiSteps.push(merged);

    for (let i = uiParts.length - 1; i >= 0; i--) {
      if (uiParts[i].type !== "process") continue;
      const k = uiParts[i].steps.findIndex((s) => s.id === stepObj.id);
      if (k >= 0) {
        uiParts[i].steps[k] = merged;
        return;
      }
    }
    const last = uiParts[uiParts.length - 1];
    if (last && last.type === "process") {
      last.steps.push(merged);
    } else {
      uiParts.push({ id: `aproc-${uiParts.length}`, type: "process", steps: [merged] });
    }
  };

  const appendUiPartText = (piece) => {
    const str = String(piece || "");
    if (!str) return;
    const last = uiParts[uiParts.length - 1];
    if (last && last.type === "text") {
      last.text += str;
    } else {
      const cleaned = str.replace(/^\n+/, "");
      if (cleaned) uiParts.push({ id: `atxt-${uiParts.length}`, type: "text", text: cleaned });
    }
  };

  const redactUiParts = () =>
    uiParts.map((p) =>
      p.type === "text"
        ? { ...p, text: redactSecrets(p.text) }
        : {
            ...p,
            steps: p.steps.map((s) => ({
              ...s,
              ...(s.text ? { text: redactSecrets(s.text) } : {}),
              ...(s.output ? { output: redactSecrets(s.output) } : {})
            }))
          }
    );

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (isCancelled()) break;

      let assistantContent = "";
      let assistantReasoning = "";
      let assistantReasoningSignature = "";
      let assistantReasoningDetails = null;
      let toolCalls = [];
      let streamSucceeded = false;
      let lastStreamErr = null;

      // 1. Streaming real-time dengan kaskade otomatis lintas-provider (Default -> Fallback Default -> Provider #1 -> #2 -> ...)
      const streamChain = getModelChain(activeModelSpec);
      if (streamChain.length === 0 && activeModelSpec) streamChain.push(activeModelSpec);
      const activeTools = getAllToolDefinitions(sessionId);

      for (let mIdx = 0; mIdx < streamChain.length; mIdx++) {
        if (isCancelled()) break;
        const candidateSpec = streamChain[mIdx];
        const { client: candidateClient, target: candidateTarget } = getClientForModel(candidateSpec, getClient());
        if (!candidateClient) continue;
        const candidateModel = candidateTarget.modelName || candidateSpec;
        const candidateLabel = formatModelLabel(candidateSpec);

        assistantContent = "";
        assistantReasoning = "";
        assistantReasoningSignature = "";
        assistantReasoningDetails = null;
        toolCalls = [];
        let emittedDeltaThisAttempt = false;

        if (mIdx > 0) {
          emit({ kind: "status", text: `Model sebelumnya gangguan — beralih ke ${candidateLabel}…` });
        }

        const streamAbort = new AbortController();
        const onOuterAbort = () => {
          try { streamAbort.abort(); } catch (_) {}
        };
        signal?.addEventListener("abort", onOuterAbort, { once: true });

        contextTracker.setModel(candidateModel);
        contextTracker.noteRequest(estimateMessagesChars(currentMessages));

        let currentThoughtId = null;

        try {
          const stream = await candidateClient.chat.completions.create(
            {
              model: candidateModel,
              messages: currentMessages,
              tools: activeTools,
              stream: true
            },
            { signal: streamAbort.signal, sessionId }
          );

          const toolCallAccumulator = {};

          for await (const chunk of withStreamIdleWatchdog(stream, { abortController: streamAbort })) {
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

            if (typeof delta.reasoning_signature === "string" && delta.reasoning_signature) {
              assistantReasoningSignature += delta.reasoning_signature;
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
              appendUiPartText(cDelta);
              lastEmittedKind = "text";
              emittedDeltaThisAttempt = true;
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
          recordModelSuccess(candidateSpec);
          activeModelSpec = candidateSpec;
          lastUsedProvider = candidateTarget.providerName || "default";
          streamSucceeded = true;
          break;
        } catch (streamErr) {
          if (isCancelled()) break;
          lastStreamErr = streamErr;
          recordModelFailure(candidateSpec, streamErr);
          console.warn(
            `[API Stream ${candidateLabel}] Sesi ${sessionId} gagal (${streamErr.message})${
              mIdx + 1 < streamChain.length ? " → mencoba model/provider fallback berikutnya..." : ""
            }`
          );
          // Jika sebagian teks sudah sempat tampil ke user, sisipkan pemisah bersih sebelum model cadangan melanjutkan
          if (emittedDeltaThisAttempt && mIdx + 1 < streamChain.length) {
            accumulatedAnswer += "\n\n";
            emit({ kind: "delta", text: "\n\n" });
          }
        } finally {
          signal?.removeEventListener("abort", onOuterAbort);
        }
      }

      if (isCancelled()) break;

      // 2. Fallback non-streaming (lintas-provider via createChatCompletionWithRetry) bila semua SSE stream gagal
      if (!streamSucceeded) {
        emit({ kind: "status", text: "Streaming terputus — mencoba mode non-stream…" });
        const fallbackRes = await createChatCompletionWithRetry(
          getClient(),
          {
            model: activeModelSpec,
            messages: currentMessages,
            tools: activeTools,
            stream: false
          },
          { maxAttempts: 2, baseDelayMs: 1500, label: "API Fallback", reqOpts: { sessionId, signal } }
        );
        if (fallbackRes._usedModel) activeModelSpec = fallbackRes._usedModel;
        if (fallbackRes._usedProvider) lastUsedProvider = fallbackRes._usedProvider;
        if (fallbackRes.usage) {
          contextTracker.noteUsage(fallbackRes.usage);
          totalPromptTokens += Number(fallbackRes.usage.prompt_tokens) || 0;
          totalCompletionTokens += Number(fallbackRes.usage.completion_tokens) || 0;
        }
        const msg = fallbackRes.choices?.[0]?.message || {};
        const fbReasoning = extractDeltaText(msg.reasoning_content || msg.reasoning);
        const fbContent = msg.content || "";
        assistantReasoningSignature = typeof msg.reasoning_signature === "string" ? msg.reasoning_signature : "";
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
          appendUiPartText(fbContent);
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
        ...(assistantReasoningSignature ? { reasoning_signature: assistantReasoningSignature } : {}),
        ...(assistantReasoningDetails ? { reasoning_details: assistantReasoningDetails } : {})
      });

      const { client: activeRoundClient } = getClientForModel(activeModelSpec, getClient());

      const parsedCalls = toolCalls.map((tc) => {
        const fnName = tc.function?.name || "tool";
        const parsed = parseToolArgsStrict(fnName, tc.function?.arguments);
        const fnArgs = parsed.ok ? parsed.args : {};
        return {
          tc,
          id: tc.id || `call_${++toolSeq}`,
          fnName,
          fnArgs,
          parseError: parsed.ok ? null : parsed.error,
          title: describeToolCall(fnName, fnArgs)
        };
      });

      const canRunParallel =
        parsedCalls.length > 1 && parsedCalls.every((c) => !c.parseError && PARALLEL_SAFE_TOOLS.has(c.fnName));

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

        let toolOut;
        if (callItem.parseError) {
          toolOut = callItem.parseError;
        } else {
          toolOut = await executeTool(callItem.fnName, callItem.fnArgs, {
            sessionId,
            client: activeRoundClient,
            model: activeModelSpec,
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
        }

        const safeOut = redactSecrets(toolOut);
        const durationSec = Math.round(((Date.now() - startedAt) / 1000) * 10) / 10;
        const failed = isFailedResult(safeOut);
        const clippedUiOut = safeOut ? String(safeOut).slice(0, 1500) : null;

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
          args: traceArgs(callItem.fnArgs),
          ok: !failed,
          result: firstResultLine(safeOut),
          ...(failed ? { detail: failureDetail(safeOut) } : {})
        });

        originalToolOutputs.set(callItem.tc.id, safeOut);
        return {
          callItem,
          toolOut: safeOut,
          failed,
          wireMsg: {
            role: "tool",
            tool_call_id: callItem.tc.id,
            content: safeOut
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
        appendUiPartText(stopNote);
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
        client: activeRoundClient,
        model: activeModelSpec,
        sessionId,
        thresholdChars: contextTracker.thresholdChars(),
        originalToolOutputs,
        turnStartIdx
      });
    }

    if (isCancelled()) {
      const partial = redactSecrets(accumulatedAnswer.trim());
      if (partial || traceSteps.length) {
        const safeParts = redactUiParts();
        saveMemory(sessionId, "assistant", partial || "(Dihentikan pengguna)", null, {
          transcript: buildTranscript(),
          steps: uiSteps,
          parts: safeParts
        });
        appendRawLog(sessionId, "assistant", partial || "(Dihentikan pengguna)", { steps: uiSteps, parts: safeParts });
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
        usedModel: activeModelSpec,
        usedProvider: lastUsedProvider,
        usage: mapContextUsage(contextTracker, totalPromptTokens, totalCompletionTokens)
      };
    }

    const finalText = redactSecrets(accumulatedAnswer.trim()) || "(Selesai)";
    const safeParts = redactUiParts();
    clearTurnCheckpoint(sessionId);
    saveMemory(sessionId, "assistant", finalText, null, {
      transcript: buildTranscript(),
      steps: uiSteps,
      parts: safeParts
    });
    appendRawLog(sessionId, "assistant", finalText, { steps: uiSteps, parts: safeParts });
    saveTurnTrace(sessionId, {
      status: "done",
      userRequest: userVisibleText,
      steps: traceSteps,
      finalNote: finalText,
      turnId
    });
    invalidateMemorySnapshot(sessionId);

    ingestChatMessage(sessionId, "assistant", finalText).catch(() => {});
    maybeCompactHistory(sessionId, activeModelSpec).catch(() => {});

    return {
      status: "SUCCESS",
      response: finalText,
      conversation_id: apiSessionId,
      usedModel: activeModelSpec,
      usedProvider: lastUsedProvider,
      usage: mapContextUsage(contextTracker, totalPromptTokens, totalCompletionTokens)
    };
  } catch (err) {
    if (isCancelled()) {
      return { status: "CANCELLED", cancelled: true, response: redactSecrets(accumulatedAnswer.trim()), conversation_id: apiSessionId };
    }
    const errMsg = redactSecrets(String(err?.message || err));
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
      response: accumulatedAnswer.trim() ? `${redactSecrets(accumulatedAnswer.trim())}\n\nError API: ${errMsg}` : `Error API: ${errMsg}`,
      raw_output: errMsg,
      needLogin: isAuthErr,
      limitDetected: isLimitErr ? { window: "api", label: "Kuota / Rate Limit API" } : null,
      conversation_id: apiSessionId,
      usedModel: activeModelSpec,
      usedProvider: lastUsedProvider
    };
  }
}

module.exports = { apiPromptLive };
