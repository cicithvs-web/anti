/**
 * server/hermes/index.js — Entrypoint utama Provider `API` (DeepSeek Harness × Subagent v3 × Multi-Provider Fallback) untuk AntiGPT.
 */

const fs = require("fs");
const path = require("path");
const {
  DEFAULT_API_MODEL,
  getConfig,
  isConfigured,
  getAccountFingerprint,
  getApiStatus,
  listProviders,
  updateApiConfig,
  updateFallbackModels,
  upsertBackupProvider,
  removeBackupProvider,
  moveBackupProvider,
  reorderBackupProviders,
  clearModelHealthState,
  logoutApiConfig,
  listApiModels,
  isApiModelAllowed,
  probeAvailableModels,
  getApiQuota
} = require("./config");
const {
  deleteSessionMemory,
  apiSessionMtimeMs,
  parseApiTranscriptMessages,
  getAllSessionRows,
  normalizeSessionKey
} = require("./dbHelper");
const { clearWorkspaceMemory } = require("./workspaceMemory");
const { clearSessionTodos } = require("./tools/todo");
const { clearBackgroundJobsForSession } = require("./tools/shell");
const { clearActivatedBuiltinToolsForSession } = require("./tools/definitions");
const { shutdownSessionClients } = require("./lib/lspManager");
const { clearSessionApprovals } = require("./lib/toolHooks");
const { apiPromptLive } = require("./agentLoop");

function deleteApiSessionData(slugOrSessionId) {
  const raw = String(slugOrSessionId || "").replace(/^api-/, "");
  if (!raw) return 0;
  let removed = 0;
  try { removed += deleteSessionMemory(raw); } catch (_) {}
  try { clearSessionTodos(raw); } catch (_) {}
  try { clearBackgroundJobsForSession(raw); } catch (_) {}
  try { clearActivatedBuiltinToolsForSession(raw); } catch (_) {}
  try { clearSessionApprovals(raw); } catch (_) {}
  try { shutdownSessionClients(raw); } catch (_) {}
  try { removed += clearWorkspaceMemory(raw); } catch (_) {}
  return removed;
}

/**
 * Ekstrak teks pesan assistant & user dari SQLite (+ .memory/raw) untuk halaman Artefak & Droply.
 */
function extractApiTranscriptTexts(slugOrSessionId, sessionDir = "") {
  const key = normalizeSessionKey(String(slugOrSessionId || "").replace(/^api-/, ""));
  const assistantTexts = [];
  const userTexts = [];

  try {
    const rows = getAllSessionRows(key);
    const earliestTs = rows.length ? Number(rows[0].created_at) || 0 : Infinity;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (!r?.content) continue;
      if (r.role === "assistant") assistantTexts.push(String(r.content));
      else if (r.role === "user") userTexts.push(String(r.content));
    }

    const rawDir = sessionDir ? path.join(sessionDir, ".memory", "raw") : "";
    if (rawDir && fs.existsSync(rawDir)) {
      const files = fs.readdirSync(rawDir).filter((f) => f.endsWith(".jsonl")).sort().reverse();
      for (const file of files) {
        const lines = fs.readFileSync(path.join(rawDir, file), "utf-8").split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].trim()) continue;
          try {
            const rec = JSON.parse(lines[i]);
            const ts = rec?.timestamp ? Date.parse(rec.timestamp) : 0;
            if (ts && ts < earliestTs - 500 && typeof rec.content === "string") {
              if (rec.role === "assistant") assistantTexts.push(rec.content);
              else if (rec.role === "user") userTexts.push(rec.content);
            }
          } catch (_) {}
        }
      }
    }
  } catch (_) {}

  return { assistantTexts, userTexts };
}

module.exports = {
  DEFAULT_API_MODEL,
  getConfig,
  isConfigured,
  getAccountFingerprint,
  getApiStatus,
  listProviders,
  updateApiConfig,
  updateFallbackModels,
  upsertBackupProvider,
  removeBackupProvider,
  moveBackupProvider,
  reorderBackupProviders,
  clearModelHealthState,
  logoutApiConfig,
  listApiModels,
  isApiModelAllowed,
  probeAvailableModels,
  getApiQuota,
  apiPromptLive,
  deleteApiSessionData,
  apiSessionMtimeMs,
  parseApiTranscriptMessages,
  extractApiTranscriptTexts
};
