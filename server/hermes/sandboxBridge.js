/**
 * server/hermes/sandboxBridge.js — Jembatan CommonJS ke server/sandboxManager.js (ESM) AntiGPT.
 *
 * Mendukung penuh:
 *   - `execInSandboxAsync` (dengan dukungan `shouldAbort` + `AbortSignal`)
 *   - `startBackgroundInSandbox` (mode `.log` klasik maupun `separateStreams` `.out`/`.err` + `.pid` untuk `bash` DSH)
 *   - `killBackgroundJob` (kill process group via `.pid` di dalam container)
 *   - `isSandboxRunning` (probe cepat untuk `lspManager` & `codeIntel`)
 */

const fs = require("fs");
const path = require("path");
const { execFile, execFileSync, spawn } = require("child_process");
const {
  SANDBOX_HOME,
  SANDBOX_DATA_BASE,
  slugifySession,
  getSessionWorkspace,
  getSafeContainerName
} = require("./paths");

const SHARED_PACKAGES_DIR = path.join(SANDBOX_DATA_BASE, "shared");

let sandboxModPromise = null;

function getSandboxManager() {
  if (!sandboxModPromise) {
    sandboxModPromise = import("../sandboxManager.js");
  }
  return sandboxModPromise;
}

function getSafeSessionId(sessionId) {
  return slugifySession(sessionId || "sesi");
}

function toSandboxCwd(rawCwd) {
  const c = String(rawCwd || "").trim();
  if (!c || c === "/workspace") return SANDBOX_HOME;
  if (c.startsWith("/workspace/")) return `${SANDBOX_HOME}${c.slice("/workspace".length)}`;
  if (c === SANDBOX_HOME || c.startsWith(`${SANDBOX_HOME}/`)) return c;
  if (!path.isAbsolute(c)) return path.posix.join(SANDBOX_HOME, c.replace(/^\.\//, ""));
  return c;
}

async function ensureSandboxAsync(sessionId) {
  const mod = await getSandboxManager();
  const slug = slugifySession(sessionId);
  return mod.ensureSandbox(slug);
}

const SANDBOX_PATH_ENV =
  "PATH=/root/.local/bin:/opt/shared/bin:/opt/shared/pyuser/bin:/opt/shared/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const runningProbeCache = new Map(); // containerName -> { running, checkedAt }
const RUNNING_PROBE_TTL_MS = 2500;

function isSandboxRunning(sessionId) {
  const containerName = getSafeContainerName(sessionId);
  const cached = runningProbeCache.get(containerName);
  if (cached && Date.now() - cached.checkedAt < RUNNING_PROBE_TTL_MS) {
    return cached.running;
  }
  let running = false;
  try {
    const out = execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", containerName], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 3000
    }).trim();
    running = out === "true";
  } catch (_) {
    running = false;
  }
  runningProbeCache.set(containerName, { running, checkedAt: Date.now() });
  return running;
}

async function execInSandboxAsync(
  sessionId,
  command,
  { timeout = 120_000, maxBuffer = 4 * 1024 * 1024, cwd = SANDBOX_HOME, shouldAbort = null } = {}
) {
  const containerName = await ensureSandboxAsync(sessionId);
  const sbCwd = toSandboxCwd(cwd);
  const mod = await getSandboxManager();
  mod.touchSandbox?.(slugifySession(sessionId));

  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    const child = execFile(
      "docker",
      ["exec", "-i", "-w", sbCwd, "-e", SANDBOX_PATH_ENV, containerName, "bash", "-c", command],
      { encoding: "utf-8", timeout, maxBuffer },
      (err, stdout, stderr) => {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (settled) return;
        settled = true;
        mod.touchSandbox?.(slugifySession(sessionId));
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        const combined = [stdout, stderr].filter((x) => x && String(x).trim()).join("\n");
        resolve(combined);
      }
    );

    if (typeof shouldAbort === "function") {
      pollTimer = setInterval(() => {
        if (settled) { clearInterval(pollTimer); pollTimer = null; return; }
        try {
          if (shouldAbort()) {
            clearInterval(pollTimer);
            pollTimer = null;
            settled = true;
            try { child.kill("SIGKILL"); } catch (_) {}
            const abortErr = new Error("Aborted by user");
            abortErr.aborted = true;
            reject(abortErr);
          }
        } catch (_) {}
      }, 300);
      pollTimer.unref?.();
    }
  });
}

async function startBackgroundInSandbox(
  sessionId,
  command,
  jobId,
  { cwd = SANDBOX_HOME, separateStreams = false } = {}
) {
  const containerName = await ensureSandboxAsync(sessionId);
  const hostWs = getSessionWorkspace(sessionId);
  const bgDir = path.join(hostWs, ".bg");
  fs.mkdirSync(bgDir, { recursive: true });

  const logPath = path.join(bgDir, `${jobId}.log`);
  const outPath = path.join(bgDir, `${jobId}.out`);
  const errPath = path.join(bgDir, `${jobId}.err`);
  const exitPath = path.join(bgDir, `${jobId}.exit`);
  const exitTmpPath = `${exitPath}.tmp`;
  const scriptPath = path.join(bgDir, `${jobId}.sh`);

  for (const p of [exitPath, exitTmpPath, outPath, errPath]) {
    try { fs.unlinkSync(p); } catch (_) {}
  }
  fs.writeFileSync(logPath, "", "utf-8");
  fs.writeFileSync(outPath, "", "utf-8");
  fs.writeFileSync(errPath, "", "utf-8");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\n` +
      `export ${SANDBOX_PATH_ENV}\n` +
      `${command}\n`,
    "utf-8"
  );

  const sbCwd = toSandboxCwd(cwd);
  const sbBg = `${SANDBOX_HOME}/.bg`;
  const finishExit = `rc=$?; printf '%s\\n' "$rc" > "${sbBg}/${jobId}.exit.tmp" && mv -f "${sbBg}/${jobId}.exit.tmp" "${sbBg}/${jobId}.exit"`;
  const wrapper = separateStreams
    ? `echo $$ > "${sbBg}/${jobId}.pid"; bash "${sbBg}/${jobId}.sh" > "${sbBg}/${jobId}.out" 2> "${sbBg}/${jobId}.err"; ${finishExit}`
    : `echo $$ > "${sbBg}/${jobId}.pid"; bash "${sbBg}/${jobId}.sh" > "${sbBg}/${jobId}.log" 2>&1; ${finishExit}`;

  await new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["exec", "-d", "-w", sbCwd, "-e", SANDBOX_PATH_ENV, containerName, "bash", "-c", wrapper],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let errBuf = "";
    child.stderr.on("data", (d) => { errBuf += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(errBuf.trim() || `docker exec -d exited ${code}`));
    });
  });

  return {
    logPath: separateStreams ? outPath : logPath,
    outPath,
    errPath,
    exitPath,
    sandboxLogPath: separateStreams ? `${sbBg}/${jobId}.out` : `${sbBg}/${jobId}.log`
  };
}

function killBackgroundJob(sessionId, jobId) {
  const containerName = getSafeContainerName(sessionId);
  const hostWorkspace = getSessionWorkspace(sessionId);
  const pidFile = path.join(hostWorkspace, ".bg", `${jobId}.pid`);
  const exitPath = path.join(hostWorkspace, ".bg", `${jobId}.exit`);
  if (fs.existsSync(exitPath)) return false;

  let pid = null;
  try {
    pid = fs.readFileSync(pidFile, "utf-8").trim();
  } catch (_) {}

  try {
    if (pid && /^\d+$/.test(pid)) {
      execFileSync(
        "docker",
        [
          "exec",
          containerName,
          "bash",
          "-c",
          `kill -TERM -- -${pid} 2>/dev/null; pkill -TERM -g ${pid} 2>/dev/null; pkill -TERM -P ${pid} 2>/dev/null; kill -TERM ${pid} 2>/dev/null; ` +
            `sleep 0.25; ` +
            `kill -KILL -- -${pid} 2>/dev/null; pkill -KILL -g ${pid} 2>/dev/null; pkill -KILL -P ${pid} 2>/dev/null; kill -KILL ${pid} 2>/dev/null; true`
        ],
        { stdio: ["pipe", "pipe", "pipe"], timeout: 5000 }
      );
    } else {
      execFileSync("docker", ["exec", containerName, "pkill", "-KILL", "-f", `${SANDBOX_HOME}/.bg/${jobId}.sh`], {
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000
      });
    }
    if (!fs.existsSync(exitPath)) {
      const tmp = `${exitPath}.tmp`;
      fs.writeFileSync(tmp, "130\n");
      fs.renameSync(tmp, exitPath);
    }
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  SANDBOX_HOME,
  SANDBOX_PATH_ENV,
  SHARED_PACKAGES_DIR,
  getSafeSessionId,
  getSessionWorkspace,
  getSafeContainerName,
  toSandboxCwd,
  isSandboxRunning,
  ensureSandboxAsync,
  execInSandboxAsync,
  startBackgroundInSandbox,
  killBackgroundJob
};
