/**
 * server/hermes/sandboxBridge.js — Jembatan CommonJS ke server/sandboxManager.js (ESM) AntiGPT.
 */

const fs = require("fs");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { SANDBOX_HOME, slugifySession, getSessionWorkspace } = require("./paths");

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

async function execInSandboxAsync(sessionId, command, { timeout = 120_000, maxBuffer = 4 * 1024 * 1024, cwd = SANDBOX_HOME } = {}) {
  const containerName = await ensureSandboxAsync(sessionId);
  const sbCwd = toSandboxCwd(cwd);
  const mod = await getSandboxManager();
  mod.touchSandbox?.(slugifySession(sessionId));

  return new Promise((resolve, reject) => {
    execFile(
      "docker",
      ["exec", "-i", "-w", sbCwd, "-e", SANDBOX_PATH_ENV, containerName, "bash", "-c", command],
      { encoding: "utf-8", timeout, maxBuffer },
      (err, stdout, stderr) => {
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
  });
}

async function startBackgroundInSandbox(sessionId, command, jobId, { cwd = SANDBOX_HOME } = {}) {
  const containerName = await ensureSandboxAsync(sessionId);
  const hostWs = getSessionWorkspace(sessionId);
  const bgDir = path.join(hostWs, ".bg");
  fs.mkdirSync(bgDir, { recursive: true });

  const logPath = path.join(bgDir, `${jobId}.log`);
  const exitPath = path.join(bgDir, `${jobId}.exit`);
  try { fs.rmSync(exitPath, { force: true }); } catch (_) {}
  fs.writeFileSync(logPath, "", "utf-8");

  const sbCwd = toSandboxCwd(cwd);
  const sbLog = `${SANDBOX_HOME}/.bg/${jobId}.log`;
  const sbExit = `${SANDBOX_HOME}/.bg/${jobId}.exit`;
  const b64 = Buffer.from(String(command), "utf-8").toString("base64");

  const bgLauncher = `nohup bash -c 'eval "$(echo ${b64} | base64 -d)"; code=$?; echo "$code" > "${sbExit}"' > "${sbLog}" 2>&1 < /dev/null &`;

  await new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["exec", "-d", "-w", sbCwd, "-e", SANDBOX_PATH_ENV, containerName, "bash", "-c", bgLauncher],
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

  return { logPath, exitPath, sandboxLogPath: sbLog };
}

module.exports = {
  SANDBOX_HOME,
  SANDBOX_PATH_ENV,
  getSafeSessionId,
  toSandboxCwd,
  ensureSandboxAsync,
  execInSandboxAsync,
  startBackgroundInSandbox
};
