// modelLocks.js — Penyimpanan persisten daftar model AI yang dikunci oleh Admin.
// Format kunci: "<provider>:<modelId>", mis. "kiro:gpt-5.6-sol" atau "agy:claude-opus-4-6-thinking".
// User biasa tidak bisa memilih/menjalankan model yang dikunci; pemegang kunci Admin tetap bebas memakainya.

import fs from 'node:fs';
import path from 'node:path';
import { SANDBOX_DATA_BASE } from './sandboxManager.js';

const LOCKS_FILE = path.join(SANDBOX_DATA_BASE, 'model-locks.json');

const lockedSet = new Set();

function normalizeKey(provider, modelId) {
  const p = String(provider || 'agy').trim().toLowerCase();
  const m = String(modelId || '').trim();
  if (!p || !m) return '';
  return `${p}:${m}`;
}

function loadFromDisk() {
  try {
    if (!fs.existsSync(LOCKS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(LOCKS_FILE, 'utf8'));
    const arr = Array.isArray(raw?.locked) ? raw.locked : [];
    lockedSet.clear();
    for (const item of arr) {
      if (typeof item === 'string' && item.includes(':')) {
        lockedSet.add(item.trim());
      }
    }
  } catch (e) {
    console.warn('[modelLocks] gagal memuat model-locks.json:', e.message);
  }
}

function saveToDisk() {
  try {
    fs.mkdirSync(path.dirname(LOCKS_FILE), { recursive: true });
    const tmp = `${LOCKS_FILE}.tmp`;
    const payload = JSON.stringify({ updatedAt: Date.now(), locked: [...lockedSet].sort() }, null, 2);
    fs.writeFileSync(tmp, payload);
    fs.renameSync(tmp, LOCKS_FILE);
  } catch (e) {
    console.error('[modelLocks] gagal menyimpan model-locks.json:', e.message);
  }
}

loadFromDisk();

export function listLockedKeys() {
  return [...lockedSet];
}

export function isModelLocked(provider, modelId) {
  const key = normalizeKey(provider, modelId);
  return key ? lockedSet.has(key) : false;
}

export function decorateModelsWithLocks(provider, models = []) {
  return (Array.isArray(models) ? models : []).map((m) => ({
    ...m,
    locked: isModelLocked(provider, m.id),
  }));
}

export function applyLockAction({ provider = 'agy', action, modelId, allModelIds = [] }) {
  const prov = String(provider || 'agy').trim().toLowerCase();
  const prefix = `${prov}:`;

  if (action === 'lock') {
    const k = normalizeKey(prov, modelId);
    if (k) lockedSet.add(k);
  } else if (action === 'unlock') {
    const k = normalizeKey(prov, modelId);
    if (k) lockedSet.delete(k);
  } else if (action === 'lock_others') {
    const keepKey = normalizeKey(prov, modelId);
    for (const id of allModelIds) {
      const k = normalizeKey(prov, id);
      if (k && k !== keepKey) lockedSet.add(k);
    }
    if (keepKey) lockedSet.delete(keepKey);
  } else if (action === 'unlock_all') {
    for (const k of [...lockedSet]) {
      if (k.startsWith(prefix)) lockedSet.delete(k);
    }
  } else {
    throw new Error('Aksi kunci model tidak dikenali.');
  }

  saveToDisk();
  return listLockedKeys();
}
