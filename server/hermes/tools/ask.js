/**
 * server/hermes/tools/ask.js — Menghubungkan tool `ask_user` nroz langsung ke QuestionSheet native AntiGPT!
 *
 * Saat AI memanggil `ask_user({ question, options, allow_multiple })`, modul ini menyusun payload
 * sesuai format `parseElicitation` di `acpClient.js` sehingga bottom-sheet QuestionSheet di Web/Android
 * langsung muncul interaktif tanpa mematikan loop AI.
 */

async function toolAskUser(args = {}) {
  const rawQuestion = String(args.question || "").trim();
  const questionsArray = Array.isArray(args.questions) ? args.questions : null;
  const onQuestion = args.onQuestion;

  if (!rawQuestion && (!questionsArray || questionsArray.length === 0)) {
    return "❌ Parameter 'question' wajib berupa string pertanyaan.";
  }

  if (typeof onQuestion !== "function") {
    return "⚠️ Interaksi popup tidak tersedia pada konteks ini (mis. di dalam subagent). Lanjutkan dengan asumsi terbaik dan sebutkan asumsimu di jawaban akhir.";
  }

  const fields = [];

  if (questionsArray && questionsArray.length > 0) {
    questionsArray.slice(0, 6).forEach((qItem, idx) => {
      const key = `q${idx + 1}`;
      const title = String(qItem?.question || qItem?.title || `Pertanyaan ${idx + 1}`).trim();
      const rawOpts = Array.isArray(qItem?.options) ? qItem.options.map((o) => String(o ?? "").trim()).filter(Boolean).slice(0, 8) : [];
      const multi = Boolean(qItem?.is_multi_select || qItem?.allow_multiple);
      const options = rawOpts.map((label, oIdx) => {
        const recMatch = /^\(recommended\)\s*/i.exec(label);
        return {
          value: String(oIdx + 1),
          label: recMatch ? label.slice(recMatch[0].length) : label,
          ...(recMatch ? { recommended: true } : {})
        };
      });
      fields.push({
        key,
        type: options.length > 0 ? (multi ? "multi" : "single") : "text",
        options,
        title,
        description: String(qItem?.description || ""),
        otherKey: options.length > 0 ? `${key}_other` : null,
        required: false
      });
    });
  } else {
    const cleanOpts = Array.isArray(args.options)
      ? args.options.map((o) => String(o ?? "").trim()).filter(Boolean).slice(0, 8)
      : [];
    const multi = Boolean(args.allow_multiple || args.is_multi_select);
    const options = cleanOpts.map((label, idx) => {
      const recMatch = /^\(recommended\)\s*/i.exec(label);
      return {
        value: String(idx + 1),
        label: recMatch ? label.slice(recMatch[0].length) : label,
        ...(recMatch ? { recommended: true } : {})
      };
    });
    fields.push({
      key: "q1",
      type: options.length > 0 ? (multi ? "multi" : "single") : "text",
      options,
      title: rawQuestion.slice(0, 1200),
      description: String(args.description || ""),
      otherKey: options.length > 0 ? "q1_other" : null,
      required: false
    });
  }

  const res = await onQuestion({
    message: rawQuestion || fields[0]?.title || "Pertanyaan AI",
    toolCallId: args.toolCallId || null,
    fields
  });

  if (!res || res.action === "cancel") {
    return "❌ Pertanyaan dibatalkan.";
  }
  if (res.action === "decline") {
    return "ℹ️ User memilih melewati pertanyaan ini. Lanjutkan tugas menggunakan pilihan/asumsi terbaikmu dan jelaskan secara ringkas di akhir.";
  }

  const content = res.content || {};
  const lines = [];
  for (const f of fields) {
    const val = content[f.key];
    const other = f.otherKey && content[f.otherKey] ? String(content[f.otherKey]).trim() : "";
    const pickedLabels = [];
    if (f.type === "single" && val !== undefined) {
      const found = f.options.find((o) => String(o.value) === String(val));
      if (found) pickedLabels.push(found.label);
    } else if (f.type === "multi" && Array.isArray(val)) {
      for (const v of val) {
        const found = f.options.find((o) => String(o.value) === String(v));
        if (found) pickedLabels.push(found.label);
      }
    } else if (val !== undefined && val !== null && String(val).trim()) {
      pickedLabels.push(String(val).trim());
    }
    if (other) pickedLabels.push(other);
    if (pickedLabels.length) {
      lines.push(fields.length > 1 ? `• ${f.title}: "${pickedLabels.join(", ")}"` : `"${pickedLabels.join(", ")}"`);
    }
  }

  return lines.length > 0 ? `✅ User menjawab: ${lines.join("\n")}` : "ℹ️ User mengirim jawaban kosong.";
}

module.exports = { toolAskUser };
