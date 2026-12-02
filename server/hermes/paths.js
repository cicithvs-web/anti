/**
 * server/hermes/paths.js — Pemetaan folder sesi & sandbox AntiGPT untuk engine Hermes/nroz.
 *
 * Host workspace  : /opt/2009/anti/server/sessions/<slug>
 * Container mount : /home/AntiGPT  (alias kompatibilitas: /workspace)
 * Folder proyek   : /home/AntiGPT/project
 * Folder memori   : /home/AntiGPT/.memory
 */

const fs = require("fs");
const path = require("path");

const SERVER_ROOT = path.resolve(__dirname, "..");
const SESSIONS_BASE = path.join(SERVER_ROOT, "sessions");
const SANDBOX_DATA_BASE = path.join(SERVER_ROOT, "sandbox-data");
const AUTH_BACKUP_DIR = path.join(SERVER_ROOT, "auth-backup");
const SANDBOX_HOME = process.env.AGY_SANDBOX_HOME || "/home/AntiGPT";

function slugifySession(s) {
  return (
    String(s || "sesi")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "sesi"
  );
}

function slugSafeContainer(s) {
  return String(s || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
}

function getSafeContainerName(sessionId) {
  return `antigpt-sandbox-${slugSafeContainer(slugifySession(sessionId))}`;
}

function sessionWorkspacePath(sessionId, base = SESSIONS_BASE) {
  const slug = slugifySession(sessionId);
  return path.join(base, slug);
}

function getSessionWorkspace(sessionId) {
  const dir = sessionWorkspacePath(sessionId);
  fs.mkdirSync(path.join(dir, "project"), { recursive: true });
  return dir;
}

module.exports = {
  SERVER_ROOT,
  SESSIONS_BASE,
  SANDBOX_DATA_BASE,
  AUTH_BACKUP_DIR,
  SANDBOX_HOME,
  slugifySession,
  slugSafeContainer,
  getSafeContainerName,
  sessionWorkspacePath,
  getSessionWorkspace
};
