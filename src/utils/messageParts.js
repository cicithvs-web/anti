// messageParts.js — Utilitas penyusun timeline kronologis (interleaved proses & teks) ala aplikasi Claude.
// Setiap pesan AI menyimpan `parts`: urutan blok `{ type: 'process', steps }` dan `{ type: 'text', text }`.

function closeRunningThoughts(parts) {
  let changed = false;
  const next = parts.map((p) => {
    if (p.type !== 'process' || !Array.isArray(p.steps)) return p;
    let pChanged = false;
    const steps = p.steps.map((s) => {
      if (s.kind === 'think' && s.status === 'running') {
        pChanged = true;
        return { ...s, status: 'done' };
      }
      return s;
    });
    if (!pChanged) return p;
    changed = true;
    return { ...p, steps };
  });
  return changed ? next : parts;
}

export function applyThoughtToParts(prevParts = [], { id, text = '' }) {
  const parts = Array.isArray(prevParts) ? prevParts.slice() : [];
  const last = parts[parts.length - 1];
  if (last && last.type === 'process') {
    const steps = (last.steps || []).slice();
    const k = steps.findIndex((s) => s.id === id);
    if (k >= 0) {
      steps[k] = { ...steps[k], text: (steps[k].text || '') + text, status: 'running' };
    } else {
      steps.push({ id, kind: 'think', label: 'Berpikir', text, status: 'running' });
    }
    parts[parts.length - 1] = { ...last, steps };
    return parts;
  }
  parts.push({
    id: `p-${parts.length}-${id || 'think'}`,
    type: 'process',
    steps: [{ id, kind: 'think', label: 'Berpikir', text, status: 'running' }],
  });
  return parts;
}

export function applyStepToParts(prevParts = [], step) {
  if (!step) return Array.isArray(prevParts) ? prevParts : [];
  const parts = closeRunningThoughts(Array.isArray(prevParts) ? prevParts.slice() : []);

  // Jika tool dengan id yang sama sudah pernah muncul di fase proses sebelumnya (mis. background command selesai belakangan), update di tempat
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p.type !== 'process' || !Array.isArray(p.steps)) continue;
    const k = p.steps.findIndex((s) => s.id === step.id);
    if (k >= 0) {
      const steps = p.steps.slice();
      steps[k] = { ...steps[k], ...step };
      parts[i] = { ...p, steps };
      return parts;
    }
  }

  const last = parts[parts.length - 1];
  if (last && last.type === 'process') {
    parts[parts.length - 1] = { ...last, steps: [...(last.steps || []), step] };
    return parts;
  }
  parts.push({
    id: `p-${parts.length}-${step.id || 'step'}`,
    type: 'process',
    steps: [step],
  });
  return parts;
}

export function applyDeltaToParts(prevParts = [], chunkText = '') {
  if (!chunkText) return Array.isArray(prevParts) ? prevParts : [];
  const parts = closeRunningThoughts(Array.isArray(prevParts) ? prevParts.slice() : []);
  const last = parts[parts.length - 1];
  if (last && last.type === 'text') {
    parts[parts.length - 1] = { ...last, text: (last.text || '') + chunkText };
    return parts;
  }
  const cleaned = String(chunkText).replace(/^\n+/, '');
  if (!cleaned) return parts;
  parts.push({
    id: `t-${parts.length}`,
    type: 'text',
    text: cleaned,
  });
  return parts;
}

export function appendFooterToParts(prevParts = [], footerText = '') {
  const clean = String(footerText || '').trim();
  const parts = closeRunningThoughts(Array.isArray(prevParts) ? prevParts.slice() : []);
  if (!clean) return parts;
  const last = parts[parts.length - 1];
  if (last && last.type === 'text') {
    parts[parts.length - 1] = {
      ...last,
      text: last.text ? `${last.text}\n\n${clean}` : clean,
    };
    return parts;
  }
  parts.push({ id: `t-${parts.length}-end`, type: 'text', text: clean });
  return parts;
}

export function finalizePartsOnDone(prevParts = [], { finalText = '', done = null } = {}) {
  let parts = closeRunningThoughts(Array.isArray(prevParts) ? prevParts.slice() : []);
  // Tutup status running tersisa pada tool saat giliran sudah benar-benar selesai
  parts = parts.map((p) => {
    if (p.type !== 'process' || !Array.isArray(p.steps)) return p;
    const anyRunning = p.steps.some((s) => s.status === 'running');
    if (!anyRunning) return p;
    return {
      ...p,
      steps: p.steps.map((s) => (s.status === 'running' ? { ...s, status: 'done' } : s)),
    };
  });

  const hasTextPart = parts.some((p) => p.type === 'text' && String(p.text || '').trim());
  const cleanFinal = String(finalText || '').trim();

  if (!hasTextPart) {
    if (!cleanFinal) return parts;
    return [...parts, { id: `t-${parts.length}-final`, type: 'text', text: cleanFinal }];
  }

  // Jika formatDone menambahkan banner limit di belakang (`🚨 **Limit terdeteksi...`) yang belum pernah di-stream
  if (done?.limit && cleanFinal.includes('🚨')) {
    const limitIdx = cleanFinal.lastIndexOf('\n\n🚨');
    if (limitIdx >= 0) {
      const banner = cleanFinal.slice(limitIdx + 2).trim();
      const alreadyHas = parts.some((p) => p.type === 'text' && p.text.includes('🚨'));
      if (banner && !alreadyHas) {
        return appendFooterToParts(parts, banner);
      }
    }
  }

  // Jika terjadi error setelah sebagian teks ter-stream dan server mengirim pesan error tambahan
  if (done && !done.ok && !done.timedOut && done.answer) {
    const streamedJoined = parts
      .filter((p) => p.type === 'text')
      .map((p) => p.text)
      .join('\n\n');
    const ans = String(done.answer).trim();
    if (ans && !streamedJoined.includes(ans.slice(0, 60))) {
      return appendFooterToParts(parts, `❌ ${ans}`);
    }
  }

  return parts;
}
