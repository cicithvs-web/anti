/**
 * server/hermes/tools/shell.js — Eksekusi shell & kode di Persistent Docker Sandbox AntiGPT (/home/AntiGPT).
 */

const fs = require("fs");
const { SANDBOX_HOME, execInSandboxAsync, startBackgroundInSandbox, getSafeSessionId } = require("../sandboxBridge");
const { truncate, truncateWithSpill, toSandboxPath, exitCodeOf, toHostPathPreview, tailFile } = require("./common");

const backgroundJobs = new Map();
let bgCounter = 0;
const BG_JOB_TTL_MS = 6 * 3600 * 1000;

function pruneBackgroundJobs() {
  const now = Date.now();
  for (const [id, job] of backgroundJobs.entries()) {
    if (now - job.startedAt > BG_JOB_TTL_MS && fs.existsSync(job.exitPath)) {
      backgroundJobs.delete(id);
    }
  }
}

function hasActiveBackgroundJobs(sessionId) {
  const sid = getSafeSessionId(sessionId);
  for (const job of backgroundJobs.values()) {
    if (getSafeSessionId(job.sessionId) === sid && !fs.existsSync(job.exitPath)) return true;
  }
  return false;
}

async function toolRunCommand({ command, cwd, sessionId, background }) {
  if (!command || typeof command !== "string") {
    return "❌ Parameter 'command' wajib berupa string.";
  }

  const sid = String(sessionId || "default");
  const sandboxCommand = toSandboxPath(command, sid);

  if (background) {
    pruneBackgroundJobs();
    const jobId = `bg${++bgCounter}`;
    try {
      const { logPath, exitPath, sandboxLogPath } = await startBackgroundInSandbox(sid, sandboxCommand, jobId, {
        cwd: cwd || SANDBOX_HOME
      });
      backgroundJobs.set(jobId, {
        sessionId: sid,
        logPath,
        exitPath,
        startedAt: Date.now(),
        command: toHostPathPreview(command)
      });
      return (
        `🌙 Job ${jobId} dijalankan di latar belakang.\n` +
        `• Cek hasil dengan check_command_output, atau tunggu dengan wait_command_output({"job_id":"${jobId}"})\n` +
        `• Log: ${sandboxLogPath}`
      );
    } catch (err) {
      return `❌ Gagal memulai job background: ${err.message}`;
    }
  }

  const isInstallCmd = /\b(apt-get|apt|npm|pnpm|yarn|pip|pip3|cargo)\s+install\b/i.test(command);
  const timeoutMs = isInstallCmd ? 300_000 : 120_000;

  try {
    const output = await execInSandboxAsync(sid, sandboxCommand, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      cwd: cwd || SANDBOX_HOME
    });
    return truncateWithSpill(output || "(Perintah berhasil, tidak ada output)", { sessionId: sid, label: "cmd" });
  } catch (err) {
    if (err.killed) {
      return (
        `⏱️ Perintah dihentikan karena melebihi timeout ${Math.round(timeoutMs / 1000)} detik.\n` +
        `Untuk proses panjang/daemon, jalankan dengan {"background": true} atau gunakan 'process_session' untuk CLI interaktif.`
      );
    }
    const stderr = err.stderr ? err.stderr.toString() : "";
    const stdout = err.stdout ? err.stdout.toString() : "";
    const combined = (stdout + "\n" + stderr).trim();
    return truncateWithSpill(`❌ Perintah gagal (exit code ${exitCodeOf(err)})\n${combined || err.message}`, {
      sessionId: sid,
      label: "cmd_err"
    });
  }
}

async function toolCheckCommandOutput({ job_id, sessionId }) {
  pruneBackgroundJobs();
  const sid = getSafeSessionId(sessionId);
  const sessionJobs = [...backgroundJobs.entries()].filter(([, j]) => getSafeSessionId(j.sessionId) === sid);

  const summarize = (id, job) => {
    const done = fs.existsSync(job.exitPath);
    const code = done ? tailFile(job.exitPath, 16).trim() : null;
    const state = !done ? "🌙 jalan" : code === "0" ? "✅ selesai" : `❌ exit ${code}`;
    return `- ${id}: ${state} selama ${Math.round((Date.now() - job.startedAt) / 1000)}s | ${job.command}`;
  };

  if (!job_id) {
    if (sessionJobs.length === 0) return "Tidak ada job background di sesi ini.";
    return `Job background aktif:\n${sessionJobs.map(([id, j]) => summarize(id, j)).join("\n")}`;
  }

  const job = backgroundJobs.get(String(job_id));
  if (!job || getSafeSessionId(job.sessionId) !== sid) {
    return `❌ Job '${job_id}' tidak ditemukan. Job sesi ini: ${sessionJobs.map(([id]) => id).join(", ") || "(kosong)"}`;
  }

  const finished = fs.existsSync(job.exitPath);
  const exitCode = finished ? tailFile(job.exitPath, 16).trim() : null;
  const log = tailFile(job.logPath).trim();
  const header = !finished
    ? `🌙 Job ${job_id} MASIH BERJALAN (${Math.round((Date.now() - job.startedAt) / 1000)} detik)`
    : exitCode === "0"
    ? `✅ Job ${job_id} selesai (exit 0)`
    : `❌ Job ${job_id} selesai dengan error (exit ${exitCode})`;

  return truncate(`${header}\n• Perintah: ${job.command}\n• Output terakhir:\n${log || "(belum ada output)"}`);
}

async function toolWaitCommandOutput({ job_id, timeout_seconds, sessionId, shouldAbort }) {
  pruneBackgroundJobs();
  const sid = getSafeSessionId(sessionId);
  const job = backgroundJobs.get(String(job_id));
  if (!job || getSafeSessionId(job.sessionId) !== sid) {
    return `❌ Job '${job_id}' tidak ditemukan.`;
  }

  const timeoutMs = Math.min(Math.max(Number(timeout_seconds) || 120, 5), 600) * 1000;
  const start = Date.now();
  while (!fs.existsSync(job.exitPath) && Date.now() - start < timeoutMs) {
    if (typeof shouldAbort === "function" && shouldAbort()) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  if (!fs.existsSync(job.exitPath)) {
    return `⏱️ Job ${job_id} masih berjalan setelah ${Math.round((Date.now() - start) / 1000)} detik. Cek lagi nanti via check_command_output.`;
  }
  return toolCheckCommandOutput({ job_id, sessionId });
}

async function toolRunCode({ language, code, sessionId }) {
  if (!language || !code) return "❌ Parameter 'language' dan 'code' wajib diisi.";
  const lang = String(language).toLowerCase();
  const b64 = Buffer.from(String(code), "utf-8").toString("base64");
  let cmd = "";
  if (lang === "javascript" || lang === "js" || lang === "node") {
    cmd = `echo "${b64}" | base64 -d | node -`;
  } else if (lang === "python" || lang === "py" || lang === "python3") {
    cmd = `echo "${b64}" | base64 -d | python3 -`;
  } else if (lang === "bash" || lang === "sh") {
    cmd = `echo "${b64}" | base64 -d | bash`;
  } else {
    return `❌ Bahasa '${language}' tidak didukung. Pilih: javascript, python, bash.`;
  }

  const sid = String(sessionId || "default");
  try {
    const output = await execInSandboxAsync(sid, toSandboxPath(cmd, sid), {
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
      cwd: SANDBOX_HOME
    });
    return truncate(output || "(Kode berhasil dijalankan, tidak ada output)");
  } catch (err) {
    if (err.killed) return "⏱️ Eksekusi kode dihentikan karena melebihi timeout 90 detik.";
    const combined = [err.stdout || "", err.stderr || ""].join("\n").trim();
    return truncate(`❌ Error saat menjalankan ${language} (exit ${exitCodeOf(err)}):\n${combined || err.message}`);
  }
}

module.exports = {
  toolRunCommand,
  toolCheckCommandOutput,
  toolWaitCommandOutput,
  toolRunCode,
  hasActiveBackgroundJobs
};
