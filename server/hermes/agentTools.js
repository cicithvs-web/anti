/**
 * server/hermes/agentTools.js — Router terpadu seluruh tool Provider `API` di AntiGPT.
 */

const { runSubagent, runParallelSubagents, toolManageWorktree } = require("./subagentManager");
const { TOOL_DEFINITIONS } = require("./tools/definitions");
const { describeToolCall } = require("./tools/describe");
const shell = require("./tools/shell");
const processSession = require("./tools/processSession");
const codeRpc = require("./tools/codeRpc");
const web = require("./tools/web");
const files = require("./tools/files");
const codeIntel = require("./tools/codeIntel");
const visionDoc = require("./tools/visionDoc");
const skillsHub = require("./tools/skillsHub");
const memory = require("./tools/memory");
const skills = require("./tools/skills");
const system = require("./tools/system");
const knowledge = require("./tools/knowledge");
const ask = require("./tools/ask");
const todo = require("./tools/todo");
const sequentialThinking = require("./tools/sequentialThinking");

async function toolDelegateTask({
  role,
  role_description,
  task,
  resume_id,
  model_override,
  use_worktree,
  worktree_repo,
  max_rounds,
  sessionId,
  client,
  model,
  shouldAbort,
  onSubagentProgress
}) {
  if (!task) return "❌ Parameter 'task' wajib diisi.";
  const safeRole = role || "general";
  try {
    const res = await runSubagent({
      role: safeRole,
      roleDescription: role_description,
      task,
      resumeId: resume_id || null,
      modelOverride: model_override || null,
      useWorktree: Boolean(use_worktree),
      worktreeRepo: worktree_repo || "/home/AntiGPT/project",
      sessionId: sessionId || "default",
      maxRounds: max_rounds ?? 50,
      client,
      model,
      shouldAbort,
      onProgress: onSubagentProgress,
      executeTool,
      allToolDefinitions: getAllToolDefinitions()
    });

    const resumeTag = res.agentId ? ` [ID: ${res.agentId}${res.resumed ? " · dilanjutkan" : " · bisa dilanjutkan via resume_id"}]` : "";
    return `🤖 [Laporan Subagent: ${res.role.toUpperCase()}]${resumeTag} (selesai dalam ${res.roundsUsed} langkah):\n\n${res.report}`;
  } catch (err) {
    return `❌ Gagal menjalankan subagent ${safeRole}: ${err.message}`;
  }
}

async function toolDelegateParallelTasks({
  tasks,
  use_worktree,
  worktree_repo,
  sessionId,
  client,
  model,
  shouldAbort,
  onSubagentProgress
}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return "❌ Parameter 'tasks' wajib berupa array berisi minimal 1 objek { role, task }.";
  }
  try {
    const results = await runParallelSubagents({
      tasks,
      useWorktree: Boolean(use_worktree),
      worktreeRepo: worktree_repo || "/home/AntiGPT/project",
      sessionId: sessionId || "default",
      client,
      model,
      shouldAbort,
      onProgress: onSubagentProgress,
      executeTool,
      allToolDefinitions: getAllToolDefinitions()
    });

    const blocks = results.map((res, idx) => {
      const icon = res.success !== false ? "🤖" : "⚠️";
      const idTag = res.agentId ? ` [ID: ${res.agentId}]` : "";
      return `${icon} **[Subagent #${idx + 1}: ${String(res.role || "general").toUpperCase()}]**${idTag} (${res.roundsUsed} langkah):\n${res.report}`;
    });

    return `⚡ **[Laporan Swarm Paralel: ${results.length} Subagent Selesai]**\n\n${blocks.join("\n\n---\n\n")}`;
  } catch (err) {
    return `❌ Gagal menjalankan swarm subagent paralel: ${err.message}`;
  }
}

const TOOL_HANDLERS = {
  run_command: shell.toolRunCommand,
  check_command_output: shell.toolCheckCommandOutput,
  wait_command_output: shell.toolWaitCommandOutput,
  process_session: processSession.toolProcessSession,
  run_code: shell.toolRunCode,
  execute_code_rpc: (args) => codeRpc.toolExecuteCodeRpc({ ...args, _executeTool: executeTool }),
  web_search: web.toolWebSearch,
  read_url: web.toolReadUrl,
  http_request: web.toolHttpRequest,
  system_info: system.toolSystemInfo,
  file_read: files.toolFileRead,
  file_write: files.toolFileWrite,
  file_edit: files.toolFileEdit,
  apply_patch: files.toolApplyPatch,
  file_list: files.toolFileList,
  code_search: files.toolCodeSearch,
  code_intel: codeIntel.toolCodeIntel,
  workspace_undo: files.toolWorkspaceUndo,
  todo_list: todo.toolTodoList,
  vision_analyze: visionDoc.toolVisionAnalyze,
  extract_document: visionDoc.toolExtractDocument,
  ask_user: ask.toolAskUser,
  memory: memory.toolMemory,
  record_decision: memory.toolRecordDecision,
  forget_decision: memory.toolForgetDecision,
  update_project_context: memory.toolUpdateProjectContext,
  search_raw_memory: memory.toolSearchRawMemory,
  search_knowledge: knowledge.toolSearchKnowledge,
  save_knowledge: knowledge.toolSaveKnowledge,
  delegate_task: toolDelegateTask,
  delegate_parallel_tasks: toolDelegateParallelTasks,
  manage_worktree: toolManageWorktree,
  read_skill: skills.toolReadSkill,
  save_skill: skills.toolSaveSkill,
  skills_hub: skillsHub.toolSkillsHub,
  sequentialthinking: sequentialThinking.toolSequentialThinking,
  sequential_thinking: sequentialThinking.toolSequentialThinking
};

function getAllToolDefinitions() {
  return TOOL_DEFINITIONS;
}

const CONTEXT_KEYS = [
  "sessionId",
  "client",
  "model",
  "shouldAbort",
  "onQuestion",
  "toolCallId",
  "onSubagentProgress"
];

async function executeTool(name, args, context = {}) {
  try {
    const handler = TOOL_HANDLERS[name];
    if (!handler) {
      return `❌ Tool '${name}' tidak ditemukan. Tool yang tersedia: ${Object.keys(TOOL_HANDLERS).join(", ")}`;
    }
    const safeArgs = typeof args === "object" && args !== null ? { ...args } : {};
    for (const key of CONTEXT_KEYS) {
      delete safeArgs[key];
      if (context && context[key] !== undefined) safeArgs[key] = context[key];
    }
    const result = await handler(safeArgs);
    return typeof result === "string" ? result : String(result ?? "");
  } catch (err) {
    return `❌ Error saat menjalankan tool '${name}': ${err.message}`;
  }
}

module.exports = {
  TOOL_DEFINITIONS,
  getAllToolDefinitions,
  executeTool,
  describeToolCall
};
