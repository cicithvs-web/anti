/**
 * server/hermes/tools/todo.js — Pengelola checklist rencana tugas terstruktur per sesi.
 */

const fs = require("fs");
const path = require("path");
const { ensureWorkspaceStructure } = require("../workspaceMemory");
const { writeTextAtomic } = require("../lib/atomicFile");

const MAX_TODO_ITEMS = 30;
const MAX_ITEM_CHARS = 240;
const VALID_STATUSES = new Set(["pending", "in_progress", "completed", "cancelled"]);
const ACTIVE_STATUSES = new Set(["pending", "in_progress"]);
const STATUS_MARKERS = {
  completed: "[x]",
  in_progress: "[>]",
  pending: "[ ]",
  cancelled: "[~]"
};

const sessionTodoCache = new Map();

function todoFilePath(sessionId) {
  const { memoryDir } = ensureWorkspaceStructure(sessionId || "default");
  return path.join(memoryDir, "todos.json");
}

function normalizeSingleItem(raw, fallbackIdx = 1) {
  if (!raw || typeof raw !== "object") throw new Error(`Item #${fallbackIdx} harus berupa objek { id, content, status }.`);
  const id = String(raw.id ?? fallbackIdx).trim().slice(0, 48);
  if (!id) throw new Error(`Item #${fallbackIdx} wajib memiliki 'id'.`);
  const content = String(raw.content || raw.title || "").replace(/\s+/g, " ").trim().slice(0, MAX_ITEM_CHARS);
  if (!content) throw new Error(`Item '${id}' wajib memiliki 'content'.`);
  const rawStatus = String(raw.status || "pending").trim().toLowerCase();
  if (!VALID_STATUSES.has(rawStatus)) throw new Error(`Status '${raw.status}' pada item '${id}' tidak valid.`);
  const item = { id, content, status: rawStatus };
  if (raw.parent && String(raw.parent).trim() && String(raw.parent).trim() !== id) {
    item.parent = String(raw.parent).trim().slice(0, 48);
  }
  return item;
}

function sanitizeTodoList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawList.length && out.length < MAX_TODO_ITEMS; i++) {
    try {
      const norm = normalizeSingleItem(rawList[i], i + 1);
      if (seen.has(norm.id)) continue;
      seen.add(norm.id);
      out.push(norm);
    } catch (_) {}
  }
  const validIds = new Set(out.map((x) => x.id));
  for (const item of out) {
    if (item.parent && !validIds.has(item.parent)) delete item.parent;
  }
  return out;
}

function loadSessionTodos(sessionId) {
  const sid = String(sessionId || "default");
  if (sessionTodoCache.has(sid)) return sessionTodoCache.get(sid).map((t) => ({ ...t }));
  const file = todoFilePath(sid);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (Array.isArray(parsed)) {
        const cleaned = sanitizeTodoList(parsed);
        sessionTodoCache.set(sid, cleaned);
        return cleaned.map((t) => ({ ...t }));
      }
    }
  } catch (_) {}
  sessionTodoCache.set(sid, []);
  return [];
}

function saveSessionTodos(sessionId, items) {
  const sid = String(sessionId || "default");
  const cleaned = sanitizeTodoList(items);
  sessionTodoCache.set(sid, cleaned);
  try { writeTextAtomic(todoFilePath(sid), JSON.stringify(cleaned, null, 2)); } catch (_) {}
  return cleaned.map((t) => ({ ...t }));
}

function clearSessionTodos(sessionId) {
  const sid = String(sessionId || "default");
  sessionTodoCache.delete(sid);
  try { fs.rmSync(todoFilePath(sid), { force: true }); } catch (_) {}
}

function writeSessionTodos(sessionId, todosInput, merge = false) {
  if (!Array.isArray(todosInput)) throw new Error("Parameter 'todos' harus berupa array objek { id, content, status }.");
  const current = loadSessionTodos(sessionId);
  if (!merge) {
    const validated = [];
    const seen = new Set();
    for (let i = 0; i < todosInput.length; i++) {
      const item = normalizeSingleItem(todosInput[i], i + 1);
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      validated.push(item);
    }
    return saveSessionTodos(sessionId, validated.slice(0, MAX_TODO_ITEMS));
  }

  const map = new Map(current.map((t) => [t.id, { ...t }]));
  const order = current.map((t) => t.id);
  for (let i = 0; i < todosInput.length; i++) {
    const raw = todosInput[i];
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id || "").trim();
    if (!id) continue;
    if (!map.has(id)) {
      const fresh = normalizeSingleItem(raw, order.length + 1);
      map.set(fresh.id, fresh);
      order.push(fresh.id);
      continue;
    }
    const existing = map.get(id);
    if (raw.content !== undefined && String(raw.content).trim()) {
      existing.content = String(raw.content).replace(/\s+/g, " ").trim().slice(0, MAX_ITEM_CHARS);
    }
    if (raw.status !== undefined) {
      const st = String(raw.status).trim().toLowerCase();
      if (!VALID_STATUSES.has(st)) throw new Error(`Status '${raw.status}' pada item '${id}' tidak valid.`);
      existing.status = st;
    }
  }
  return saveSessionTodos(sessionId, order.map((id) => map.get(id)).filter(Boolean));
}

function formatTodoForInjection(sessionId) {
  const items = loadSessionTodos(sessionId);
  if (!items.some((t) => ACTIVE_STATUSES.has(t.status))) return "";
  const lines = items.map((t) => `${t.parent ? "  " : ""}${STATUS_MARKERS[t.status] || "[ ]"} (${t.id}) ${t.content}`);
  return `[Daftar tugas aktif yang dipertahankan lintas kompresi konteks]:\n${lines.join("\n")}`;
}

async function toolTodoList({ todos, merge = false, clear = false, sessionId }) {
  const sid = String(sessionId || "default");
  if (clear === true) {
    clearSessionTodos(sid);
    return "🧹 Daftar tugas (todo_list) sesi ini telah dibersihkan.";
  }
  if (todos === undefined || todos === null) {
    const items = loadSessionTodos(sid);
    if (items.length === 0) return "📋 Daftar tugas saat ini kosong.";
    const done = items.filter((x) => x.status === "completed").length;
    const rendered = items.map((x) => `${x.parent ? "  " : ""}${STATUS_MARKERS[x.status]} ${x.id}: ${x.content}`).join("\n");
    return `📋 Daftar Tugas Sesi (${done}/${items.length} selesai):\n${rendered}`;
  }
  try {
    const updated = writeSessionTodos(sid, todos, Boolean(merge));
    if (updated.length === 0) return "📋 Daftar tugas dikosongkan.";
    const done = updated.filter((x) => x.status === "completed").length;
    const inProg = updated.filter((x) => x.status === "in_progress").length;
    const pending = updated.filter((x) => x.status === "pending").length;
    const rendered = updated.map((x) => `${x.parent ? "  " : ""}${STATUS_MARKERS[x.status]} ${x.id}: ${x.content}`).join("\n");
    return `✅ Daftar tugas diperbarui (${done}/${updated.length} selesai · ${inProg} dikerjakan · ${pending} menunggu):\n${rendered}`;
  } catch (err) {
    return `❌ Gagal memperbarui todo_list: ${err.message}`;
  }
}

module.exports = {
  toolTodoList,
  loadSessionTodos,
  writeSessionTodos,
  clearSessionTodos,
  formatTodoForInjection
};
