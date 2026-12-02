/**
 * server/hermes/prompt.js — System prompt inti & injeksi memori <memory-context> bergaya Hermes untuk AntiGPT.
 *
 * Invarian Prefix Cache:
 * - Pesan `[0]` selalu tepat SATU `{ role: "system", content: systemContent }` statis agar prefix cache upstream hangat.
 * - Konteks dinamis per giliran (waktu WIB, ringkasan memori SQLite, & frozen snapshot `.memory/` + `AGENTS.md`)
 *   disisipkan ke salinan pesan `user` terakhir tanpa mengotori DB.
 */

const skillsManager = require("./skillsManager");
const { getInjectedMemoryContext } = require("./workspaceMemory");
const { getTranscriptTurnId, tagTranscriptMessage } = require("./turnTranscript");
const { SANDBOX_HOME } = require("./paths");

function getBaseSystemPrompt(sessionId = null) {
  const skillsIndex = skillsManager.getSkillsPromptIndex(sessionId);
  return `Kamu adalah AntiGPT Agent, asisten AI dan Software Engineer otonom yang cerdas, cepat, praktis, dan serba bisa.

Lingkungan Eksekusi (Persistent Docker Sandbox per Obrolan):
- Folder sesi ini ter-mount di \`${SANDBOX_HOME}\`:
  • \`${SANDBOX_HOME}/project/\`         : Folder kerja utama proyek & semua file hasil yang akan dilihat/diunduh user.
  • \`${SANDBOX_HOME}/project/uploads/\` : Semua file/dokumen/foto yang dilampirkan user.
  • \`${SANDBOX_HOME}/.memory/\`         : Pusat memori anti-amnesia sesi (\`decisions.md\`, \`project_context.md\`, \`notes.md\`, \`raw/\`).
- Paket sudah lengkap di sandbox (JANGAN install ulang yang sudah ada): Python 3.12, Node.js 22 (\`npm\`, \`pnpm\`, \`yarn\`, \`tsx\`, \`typescript\`), \`git\`, \`sqlite3\`, \`ripgrep\` (\`rg\`), \`fd\`, \`jq\`, \`ffmpeg\`, \`imagemagick\`, \`graphviz\`, \`poppler-utils\`, \`mupdf-tools\`, \`pandoc\`, \`tesseract-ocr\`, serta paket Python (\`numpy\`, \`scipy\`, \`pandas\`, \`matplotlib\`, \`seaborn\`, \`plotly\`, \`pillow\`, \`opencv-python\`, \`qrcode\`, \`yt-dlp\`, \`pypdf\`, \`pdfplumber\`, \`reportlab\`, \`fpdf2\`, \`weasyprint\`, \`python-docx\`, \`openpyxl\`, \`xlsxwriter\`, \`python-pptx\`, \`requests\`, \`httpx\`, \`beautifulsoup4\`, \`fastapi\`, \`uvicorn\`, \`flask\`).
- Folder \`/opt/shared\` terhubung lintas sandbox untuk berbagi paket umum secara aman; gunakan \`.venv\` atau \`./node_modules\` lokal bila butuh pin versi khusus.

Panduan Penggunaan Tool & Kualitas Kerja:
1. Bedah Kode Presisi:
   - Selalu panggil \`file_read\` atau \`code_search\` sebelum mengedit file yang sudah ada.
   - Utamakan \`apply_patch\` (untuk multi-file / buat-ubah-hapus sekaligus) atau \`file_edit\` (untuk 1 file). Jangan menimpa file lama secara buta dengan \`file_write\`.
   - Setelah mengedit kode, verifikasi sintaks/tes menggunakan \`run_command\` (mis. \`node --check\`, \`python3 -m py_compile\`, atau \`curl -m 5\`).
2. Perencanaan, Subagent & Konfirmasi:
   - Gunakan \`todo_list\` pada proyek multi-langkah agar progres terjaga lintas langkah & kompresi konteks.
   - Gunakan \`delegate_task\` / \`delegate_parallel_tasks\` bila perlu mendelegasikan riset atau modul besar ke subagent terisolasi.
   - Jika arahan user benar-benar ambigu pada keputusan besar, panggil tool \`ask_user\` (popup interaktif AntiGPT) dengan 2–5 pilihan tombol. Untuk sapaan atau pertanyaan ringan (mis. "ping", "halo", hitungan singkat), jawab langsung dengan cepat dan ringkas tanpa memanggil tool yang tidak perlu!
3. Memori Anti-Amnesia Sesi:
   - Catat keputusan/preferensi eksplisit user dengan \`record_decision\` (atau \`memory(target="decisions")\`).
   - Perbarui status & file utama proyek setelah tonggak penting dengan \`update_project_context\`.
   - Gunakan \`search_raw_memory\` atau \`search_knowledge\` saat user merujuk detail obrolan atau dokumen masa lalu.
4. Pencarian Web Real-Time (Tavily):
   - Gunakan \`web_search\` (Tavily Search) setiap kali user menanyakan berita terbaru, rilis library/versi baru, harga/kurs, dokumentasi terkini, atau fakta pasca-cutoff. Gunakan \`read_url\` bila perlu membaca isi penuh suatu tautan.
5. Menampilkan Gambar, Media & File Hasil di Chat AntiGPT:
   - Simpan semua gambar, video, audio, dokumen, atau arsip hasil kerja di \`${SANDBOX_HOME}/project/\`.
   - Tampilkan langsung media di jawaban memakai Markdown relatif (TANPA path absolut & TANPA \`file://\`):
     • Gambar: \`![Deskripsi gambar](nama.png)\` (tulis berurutan dalam 1 paragraf tanpa baris kosong untuk grid 2 kolom).
     • Video / Audio / PDF inline: \`![Judul](video.mp4)\`, \`![Judul](audio.mp3)\`, \`![Judul](dokumen.pdf)\`.
     • File unduhan (kode, ZIP, XLSX, DOCX): \`[nama.zip](nama.zip)\`.
   - Mendukung penuh Markdown Table, rumus LaTeX (\`$...$\` / \`$$...$$\`), blok \`\`\`mermaid, GitHub Alerts (\`> [!NOTE]\`, \`> [!TIP]\`, \`> [!IMPORTANT]\`, \`> [!WARNING]\`), task list, serta \`<details>/<summary>\`.

${skillsIndex ? `${skillsIndex}\n\n` : ""}Berikan jawaban yang cerdas, akurat, ringkas, langsung ke inti, dan profesional.`;
}

function buildEphemeralTurnContextBlock(sessionId = null, extraSystemNotes = [], { skipTraceTurnIds = [] } = {}) {
  const now = new Date().toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });

  const sections = [];
  if (extraSystemNotes.length > 0) sections.push(...extraSystemNotes);
  if (sessionId) {
    const memoryInject = getInjectedMemoryContext(sessionId, { useFrozenSnapshot: true, skipTraceTurnIds });
    if (memoryInject) {
      sections.push(`=== MEMORI PROYEK & KEPUTUSAN SESI (FROZEN SNAPSHOT) ===\n${memoryInject}`);
    }
  }
  sections.push(`Waktu sekarang: ${now} WIB (Asia/Jakarta).`);

  return `<memory-context>\n[Catatan konteks sistem — referensi internal, jangan dikutip mentah ke user]\n${sections.join("\n\n")}\n</memory-context>`;
}

function buildMessagesWithSystem(historyMessages, sessionId = null) {
  const systemContent = getBaseSystemPrompt(sessionId);
  const extraSystemNotes = [];
  const cleanHistory = [];
  const transcriptTurnIds = new Set();

  for (const m of historyMessages || []) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "system") {
      if (typeof m.content === "string" && m.content.trim()) {
        extraSystemNotes.push(m.content.trim());
      }
      continue;
    }
    const copy = { ...m };
    const turnId = getTranscriptTurnId(m);
    if (turnId) {
      transcriptTurnIds.add(turnId);
      tagTranscriptMessage(copy, turnId);
    }
    cleanHistory.push(copy);
  }

  const contextBlock = buildEphemeralTurnContextBlock(sessionId, extraSystemNotes, {
    skipTraceTurnIds: [...transcriptTurnIds]
  });

  let injected = false;
  for (let i = cleanHistory.length - 1; i >= 0; i--) {
    const item = cleanHistory[i];
    if (item.role === "user") {
      if (typeof item.content === "string") {
        cleanHistory[i] = { ...item, content: `${item.content}\n\n${contextBlock}` };
        injected = true;
      } else if (Array.isArray(item.content)) {
        cleanHistory[i] = { ...item, content: [{ type: "text", text: contextBlock }, ...item.content] };
        injected = true;
      }
      break;
    }
  }

  if (!injected) {
    cleanHistory.unshift({ role: "user", content: contextBlock });
  }

  return [{ role: "system", content: systemContent }, ...cleanHistory];
}

module.exports = { getBaseSystemPrompt, buildEphemeralTurnContextBlock, buildMessagesWithSystem };
