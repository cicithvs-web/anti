/**
 * server/hermes/agentTools.js — Dispatcher Tool Unified (DeepSeek Harness × Subagent v3 × SwarmBoard × ToolHooks × SecretRedactor) untuk AntiGPT.
 */

const {
  runSubagent,
  spawnBackgroundSubagent,
  runParallelSubagents,
  toolManageWorktree,
  toolListAgents,
  toolSendMessage,
  toolWaitAgent,
  toolInterruptAgent
} = require("./subagentManager");
const {
  TOOL_DEFINITIONS,
  CORE_TOOL_DEFINITIONS,
  DEFERRED_TOOL_DEFINITIONS,
  getActiveBuiltinToolDefinitions,
  autoActivateDeferredToolsForText
} = require("./tools/definitions");
const { describeToolCall } = require("./tools/describe");
const shell = require("./tools/shell");
const processSession = require("./tools/processSession");
const codeRpc = require("./tools/codeRpc");
const web = require("./tools/web");
const files = require("./tools/files");
const codeIntel = require("./tools/codeIntel");
const visionDoc = require("./tools/visionDoc");
const skillsHub = require("./tools/skillsHub");
const toolSearch = require("./tools/toolSearch");
const memory = require("./tools/memory");
const skills = require("./tools/skills");
const system = require("./tools/system");
const knowledge = require("./tools/knowledge");
const ask = require("./tools/ask");
const todo = require("./tools/todo");
const seqThink = require("./tools/sequentialThinking");
const { runPreToolUseHooks, runPostToolUseHooks } = require("./lib/toolHooks");
const { redactSecrets } = require("./lib/secretRedactor");
const { toolSwarmPost, toolSwarmRead } = require("./lib/swarmBoard");

async function toolDelegateTask({
  role,
  role_description,
  task,
  background,
  verify_command,
  verify_cwd,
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
  if (!task) return "❌ Parameter 'task' (instruksi tugas) wajib diisi.";
  const safeRole = role || "general";
  const sid = sessionId || "default";
  autoActivateDeferredToolsForText(sid, `${safeRole} ${role_description || ""} ${task}`);

  const commonOpts = {
    role: safeRole,
    roleDescription: role_description,
    task,
    verifyCommand: verify_command || null,
    verifyCwd: verify_cwd || null,
    resumeId: resume_id || null,
    modelOverride: model_override || null,
    useWorktree: Boolean(use_worktree),
    worktreeRepo: worktree_repo || "/home/AntiGPT/project",
    sessionId: sid,
    maxRounds: max_rounds,
    client,
    model,
    shouldAbort,
    onProgress: onSubagentProgress,
    executeTool,
    allToolDefinitions: getAllToolDefinitions(sid)
  };
  try {
    if (background) {
      const started = spawnBackgroundSubagent(commonOpts);
      if (!started.ok) return `❌ ${started.error}`;
      const capLabel = Number.isFinite(started.maxActive) ? String(started.maxActive) : "unlimited";
      return (
        `🚀 Subagent **${started.role.toUpperCase()}** diluncurkan di background [ID: \`${started.agentId}\`${started.resumed ? " · dilanjutkan" : ""}] ` +
        `(slot aktif: ${started.activeCount}/${capLabel}).\n` +
        `Gunakan \`list_agents\`, \`send_message\`, \`wait_agent\`, atau \`interrupt_agent\` untuk mengendalikannya.`
      );
    }

    const res = await runSubagent(commonOpts);
    if (res.code === "ACTIVATION_LIMIT_REACHED") return res.report;

    const resumeTag = res.agentId
      ? ` [ID: ${res.agentId}${res.resumed ? " · dilanjutkan" : " · bisa dilanjutkan via resume_id"}]`
      : "";
    return `🤖 [Laporan Subagent: ${res.role.toUpperCase()}]${resumeTag} (selesai dalam ${res.roundsUsed} langkah):\n\n${res.report}`;
  } catch (err) {
    return `❌ Gagal menjalankan subagent ${safeRole}: ${err.message}`;
  }
}

async function toolDelegateParallelTasks({
  tasks,
  background,
  use_worktree,
  worktree_repo,
  verify_command,
  sessionId,
  client,
  model,
  shouldAbort,
  onSubagentProgress
}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return "❌ Parameter 'tasks' wajib berupa array berisi minimal 1 objek { role, task }.";
  }
  const sid = sessionId || "default";
  const combinedTaskText = tasks.map((t) => `${t?.role || ""} ${t?.role_description || ""} ${t?.task || ""}`).join("\n");
  autoActivateDeferredToolsForText(sid, combinedTaskText);

  try {
    const results = await runParallelSubagents({
      tasks,
      background: Boolean(background),
      useWorktree: Boolean(use_worktree),
      worktreeRepo: worktree_repo || "/home/AntiGPT/project",
      verifyCommand: verify_command || null,
      sessionId: sid,
      client,
      model,
      shouldAbort,
      onProgress: onSubagentProgress,
      executeTool,
      allToolDefinitions: getAllToolDefinitions(sid)
    });

    if (background) {
      const rows = results.map((r, idx) =>
        r.ok
          ? `• 🟢 **#${idx + 1} ${String(r.role || "general").toUpperCase()}** — ID: \`${r.agentId}\``
          : `• ❌ **#${idx + 1}** gagal diluncurkan: ${r.error}`
      );
      const lastOk = [...results].reverse().find((r) => r.ok);
      const capInfo = lastOk
        ? ` (slot aktif: ${lastOk.activeCount}/${Number.isFinite(lastOk.maxActive) ? lastOk.maxActive : "unlimited"})`
        : "";
      return (
        `🚀 **[Swarm Background Diluncurkan: ${results.filter((r) => r.ok).length}/${results.length} Subagent]**${capInfo}\n\n` +
        `${rows.join("\n")}\n\n` +
        `Gunakan \`wait_agent\` (\`mode: "any"\` atau \`"all"\`), \`list_agents\`, \`send_message\`, atau \`interrupt_agent\` untuk mengendalikannya.`
      );
    }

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
  // --- DeepSeek Harness (`dsh`) Core Coding & Execution Tools ---
  read: files.toolRead,
  write: files.toolWrite,
  edit: files.toolEdit,
  glob: files.toolGlob,
  grep: files.toolGrep,
  bash: shell.toolBash,
  job_output: shell.toolJobOutput,
  job_list: shell.toolJobList,
  job_kill: shell.toolJobKill,
  lsp: codeIntel.toolCodeIntel,
  todo_write: todo.toolTodoList,

  // --- Backward-Compatible & Specialist Tools ---
  run_command: shell.toolRunCommand,
  check_command_output: shell.toolCheckCommandOutput,
  wait_command_output: shell.toolWaitCommandOutput,
  process_session: processSession.toolProcessSession,
  execute_code_rpc: codeRpc.toolExecuteCodeRpc,
  run_code: shell.toolRunCode,
  web_search: web.toolWebSearch,
  read_url: web.toolReadUrl,
  http_request: web.toolHttpRequest,
  file_read: files.toolFileRead,
  file_write: files.toolFileWrite,
  file_edit: files.toolFileEdit,
  apply_patch: files.toolApplyPatch,
  file_list: files.toolFileList,
  code_search: files.toolCodeSearch,
  code_intel: codeIntel.toolCodeIntel,
  workspace_undo: files.toolWorkspaceUndo,
  vision_analyze: visionDoc.toolVisionAnalyze,
  extract_document: visionDoc.toolExtractDocument,
  skills_hub: skillsHub.toolSkillsHub,
  tool_search: toolSearch.toolSearchCatalog,
  system_info: system.toolSystemInfo,
  memory: memory.toolMemory,
  record_decision: memory.toolRecordDecision,
  forget_decision: memory.toolForgetDecision,
  update_project_context: memory.toolUpdateProjectContext,
  search_raw_memory: memory.toolSearchRawMemory,
  read_skill: skills.toolReadSkill,
  save_skill: skills.toolSaveSkill,
  search_knowledge: knowledge.toolSearchKnowledge,
  save_knowledge: knowledge.toolSaveKnowledge,
  ask_user: ask.toolAskUser,
  todo_list: todo.toolTodoList,
  sequentialthinking: seqThink.toolSequentialThinking,

  // --- Subagent v3 + SwarmBoard ---
  delegate_task: toolDelegateTask,
  delegate_parallel_tasks: toolDelegateParallelTasks,
  list_agents: toolListAgents,
  send_message: toolSendMessage,
  wait_agent: toolWaitAgent,
  interrupt_agent: toolInterruptAgent,
  swarm_post: toolSwarmPost,
  swarm_read: toolSwarmRead,
  manage_worktree: toolManageWorktree
};

function getAllToolDefinitions(sessionId = null) {
  return getActiveBuiltinToolDefinitions(sessionId);
}

async function executeTool(name, args = {}, context = {}) {
  const safeArgs = args && typeof args === "object" ? args : {};
  const handler = TOOL_HANDLERS[name];
  if (!handler) {
    return `❌ Tool '${name}' tidak dikenal.`;
  }

  // 1. PreToolUse Policy Gate & Hooks (terhubung ke QuestionSheet AntiGPT bila perlu konfirmasi)
  const preHook = await runPreToolUseHooks({
    toolName: name,
    args: safeArgs,
    context,
    askUserFn: ask.toolAskUser
  });
  if (!preHook.allowed) {
    return redactSecrets(preHook.blockedMessage || `⛔ Eksekusi tool '${name}' diblokir oleh PreToolUse Hook.`);
  }
  const effectiveArgs = preHook.args || safeArgs;

  // 2. Eksekusi Tool
  const enrichedArgs = {
    ...effectiveArgs,
    sessionId: context.sessionId || "default",
    onQuestion: context.onQuestion,
    toolCallId: context.toolCallId,
    client: context.client,
    model: context.model,
    shouldAbort: context.shouldAbort,
    onSubagentProgress: context.onSubagentProgress,
    agentId: context.agentId || effectiveArgs.agentId,
    agentRole: context.agentRole || effectiveArgs.agentRole,
    executeTool
  };

  let rawResult;
  try {
    rawResult = await handler(enrichedArgs);
  } catch (err) {
    rawResult = `❌ Error saat menjalankan tool '${name}': ${err.message}`;
  }

  // 3. PostToolUse Hooks + Auto Secret Redaction
  const postResult = await runPostToolUseHooks({
    toolName: name,
    args: effectiveArgs,
    result: rawResult,
    context
  });

  return redactSecrets(postResult);
}

module.exports = {
  TOOL_DEFINITIONS,
  CORE_TOOL_DEFINITIONS,
  DEFERRED_TOOL_DEFINITIONS,
  getAllToolDefinitions,
  executeTool,
  describeToolCall,
  autoActivateDeferredToolsForText
};
