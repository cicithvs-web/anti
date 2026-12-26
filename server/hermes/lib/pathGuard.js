/**
 * server/hermes/lib/pathGuard.js — Mengunci akses file host ketat ke folder sesi (/home/AntiGPT).
 *
 * Mendukung path relatif (`project/app.js`, `./gambar.png`), path sandbox AntiGPT (`/home/AntiGPT/...`),
 * serta alias `/workspace/...` agar tool & subagent selalu aman di dalam sesi chat aktif.
 */

const fs = require("fs");
const path = require("path");
const { sessionWorkspacePath, SANDBOX_HOME } = require("../paths");

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realpathOfExistingPrefix(p) {
  let current = p;
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) return p;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function resolveInWorkspace(rawPath, sessionId, { base } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { ok: false, error: "Path kosong atau bukan string." };
  }
  const ws = path.resolve(sessionWorkspacePath(sessionId, base));
  fs.mkdirSync(ws, { recursive: true });
  const p = rawPath.trim();

  let candidate;
  if (p === SANDBOX_HOME || p.startsWith(`${SANDBOX_HOME}/`)) {
    candidate = path.resolve(ws, "." + p.slice(SANDBOX_HOME.length));
  } else if (p === "/workspace" || p.startsWith("/workspace/")) {
    candidate = path.resolve(ws, "." + p.slice("/workspace".length));
  } else if (path.isAbsolute(p)) {
    candidate = path.resolve(p);
  } else {
    candidate = path.resolve(ws, p);
  }

  if (!isInside(candidate, ws)) {
    return {
      ok: false,
      error:
        `Akses ditolak: '${rawPath}' berada di luar workspace sesi ini. ` +
        `Gunakan path di dalam ${SANDBOX_HOME}/... atau ./project/...`
    };
  }

  try {
    const realWs = fs.existsSync(ws) ? fs.realpathSync(ws) : ws;
    const real = realpathOfExistingPrefix(candidate);
    if (!isInside(real, realWs)) {
      return {
        ok: false,
        error: `Akses ditolak: '${rawPath}' adalah symlink yang menunjuk ke luar workspace.`
      };
    }
  } catch (err) {
    return { ok: false, error: `Path '${rawPath}' tidak bisa diperiksa: ${err.message}` };
  }

  return { ok: true, path: candidate };
}

function workspacePathOrNull(rawPath, sessionId, opts) {
  const res = resolveInWorkspace(rawPath, sessionId, opts);
  return res.ok ? res.path : null;
}

function isSafeWorkspaceFile(hostPath, sessionId, opts) {
  const res = resolveInWorkspace(hostPath, sessionId, opts);
  if (!res.ok) return false;
  try {
    return fs.statSync(res.path).isFile();
  } catch {
    return false;
  }
}

module.exports = {
  isInside,
  realpathOfExistingPrefix,
  resolveInWorkspace,
  workspacePathOrNull,
  isSafeWorkspaceFile
};
