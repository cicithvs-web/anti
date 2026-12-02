/**
 * server/hermes/tools/definitions.js — Skema tool OpenAI function-calling untuk Provider `API` di AntiGPT.
 *
 * Seluruh tool Telegram-only (`send_photo`, `send_file`, `tts_speak`, `react_message`, `create_reminder`, dsb.)
 * sengaja dibersihkan agar konteks hemat token dan 100% selaras dengan lingkungan Docker Sandbox AntiGPT (`/home/AntiGPT`).
 */

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Menjalankan perintah shell Linux di dalam Persistent Docker Sandbox per obrolan (/home/AntiGPT). " +
        "SUDAH TERPASANG: Python 3.12, Node.js 22 (npm, pnpm, yarn, tsx, typescript), git, sqlite3, ripgrep (rg), fd, jq, curl, " +
        "ffmpeg, ffprobe, imagemagick, graphviz, poppler-utils, mupdf-tools, pandoc, tesseract-ocr (eng+ind), serta library Python lengkap " +
        "(numpy, scipy, pandas, matplotlib, seaborn, plotly, pillow, opencv-python, qrcode, yt-dlp, pypdf, pdfplumber, reportlab, fpdf2, weasyprint, " +
        "python-docx, openpyxl, xlsxwriter, python-pptx, requests, httpx, beautifulsoup4, fastapi, uvicorn, flask). " +
        "Folder kerja utama proyek adalah /home/AntiGPT/project (file upload user ada di /home/AntiGPT/project/uploads). " +
        "Untuk server/proses background panjang, wajib set 'background': true lalu cek/tunggu dengan check_command_output / wait_command_output.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Perintah shell yang dijalankan di dalam sandbox" },
          cwd: { type: "string", description: "Direktori kerja opsional di dalam container (default: /home/AntiGPT)" },
          background: { type: "boolean", description: "true = jalankan di latar belakang tanpa menahan terminal" }
        },
        required: ["command"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "check_command_output",
      description: "Membaca status dan output perintah run_command yang dijalankan dengan background: true.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "ID job (misal 'bg1'). Kosongkan untuk melihat daftar semua job." }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "wait_command_output",
      description: "Menunggu satu job background selesai hingga batas detik yang ditentukan lalu mengembalikan output akhirnya.",
      parameters: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "ID job background, misal 'bg1'." },
          timeout_seconds: { type: "number", description: "Batas tunggu dalam detik (default 120, maks 600)." }
        },
        required: ["job_id"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "process_session",
      description:
        "Menjalankan & mengendalikan Sesi Terminal Interaktif (PTY asli) di dalam sandbox Docker. " +
        "Gunakan ketika CLI meminta input interaktif ([y/N], password, wizard setup, atau REPL).",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["start", "write", "poll", "list", "kill"] },
          command: { type: "string", description: "Perintah untuk action='start'." },
          cwd: { type: "string", description: "Direktori kerja untuk action='start' (default /home/AntiGPT)." },
          pty_id: { type: "string", description: "ID PTY (misal 'pty1') untuk write/poll/kill." },
          input: { type: "string", description: "Teks yang diketik ke stdin pada action='write'." },
          key: { type: "string", enum: ["ctrl+c", "ctrl+d", "enter", "tab", "escape", "up", "down", "left", "right"] },
          press_enter: { type: "boolean" },
          yield_ms: { type: "number" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "run_code",
      description: "Menjalankan snippet cepat JavaScript (Node.js), Python 3, atau Bash di dalam sandbox Docker.",
      parameters: {
        type: "object",
        properties: {
          language: { type: "string", enum: ["javascript", "python", "bash"] },
          code: { type: "string", description: "Kode sumber yang dieksekusi" }
        },
        required: ["language", "code"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "execute_code_rpc",
      description:
        "Programmatic Tool Calling: menjalankan 1 skrip JavaScript async atau Python yang dapat memanggil banyak tool secara paralel/loop lewat objek global `tools` dalam 1 ronde.",
      parameters: {
        type: "object",
        properties: {
          language: { type: "string", enum: ["javascript", "python"] },
          code: { type: "string", description: "Skrip yang memanggil `tools.<nama_tool>({...})` lalu mencetak ringkasan ke stdout." },
          max_tool_calls: { type: "number" },
          timeout_seconds: { type: "number" }
        },
        required: ["language", "code"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "file_read",
      description: "Membaca isi file di workspace (/home/AntiGPT/...) lengkap dengan nomor baris, pagination (`start_line`, `limit`), atau `tail`.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path ke file (misal 'project/app.js' atau '/home/AntiGPT/project/app.js')" },
          start_line: { type: "integer" },
          limit: { type: "integer" },
          tail: { type: "integer" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "file_write",
      description:
        "Membuat file baru di workspace (/home/AntiGPT/project/...), dilengkapi proteksi Anti-Timpa Buta dan pemeriksaan sintaks otomatis.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path file tujuan (simpan hasil untuk user di dalam folder project/...)" },
          content: { type: "string", description: "Konten lengkap file" },
          overwrite: { type: "boolean", description: "Set true hanya jika sengaja menimpa ulang seluruh file lama" }
        },
        required: ["path", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "file_edit",
      description: "Pengeditan bedah presisi (`target` -> `replacement` atau `edits`) pada file yang sudah ada, dilengkapi toleransi indentasi & snapshot undo.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          target: { type: "string" },
          replacement: { type: "string" },
          edits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                target: { type: "string" },
                replacement: { type: "string" }
              },
              required: ["target", "replacement"]
            }
          }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "apply_patch",
      description:
        "Menerapkan patch V4A multi-file secara atomik (`*** Begin Patch` ... `*** Update/Add/Delete/Move File: ...` ... `*** End Patch`).",
      parameters: {
        type: "object",
        properties: {
          patch: { type: "string", description: "Teks patch V4A" }
        },
        required: ["patch"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "workspace_undo",
      description: "Membatalkan (undo/rollback) perubahan file terakhir dari file_write, file_edit, atau apply_patch.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["undo", "list"] },
          path: { type: "string" },
          steps: { type: "number" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "file_list",
      description: "Menampilkan daftar isi direktori atau pohon folder rekursif (`depth` 1–5, filter `pattern`) di dalam /home/AntiGPT.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path direktori (default: /home/AntiGPT)" },
          depth: { type: "integer" },
          pattern: { type: "string" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "code_search",
      description: "Pencarian teks/regex cepat lintas file berbasis ripgrep dengan `context_lines` dan `output_mode`.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          path: { type: "string" },
          file_pattern: { type: "string" },
          case_sensitive: { type: "boolean" },
          context_lines: { type: "integer" },
          output_mode: { type: "string", enum: ["content", "files_only", "count"] },
          max_results: { type: "number" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "code_intel",
      description: "Code Intelligence semantik: outline simbol AST (`symbols`), lompat deklarasi (`definition`), referensi (`references`), dan typecheck lintas-file (`diagnostics`).",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["symbols", "definition", "references", "diagnostics"] },
          path: { type: "string", description: "Path file atau folder (default: /home/AntiGPT/project)" },
          symbol: { type: "string" },
          check_js: { type: "boolean" },
          max_files: { type: "number" },
          max_results: { type: "number" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "todo_list",
      description: "Mengelola checklist rencana kerja multi-langkah yang otomatis dipertahankan lintas kompresi konteks.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                content: { type: "string" },
                status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
                parent: { type: "string" }
              },
              required: ["id", "content", "status"]
            }
          },
          merge: { type: "boolean" },
          clear: { type: "boolean" }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Mencari informasi real-time terbaru di internet melalui Tavily Search API (dengan ringkasan cepat & fallback otomatis). " +
        "Gunakan topic='news' untuk berita terkini, atau search_depth='advanced' untuk riset teknis mendalam.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Kata kunci pencarian yang spesifik" },
          topic: { type: "string", enum: ["general", "news", "finance"], description: "Kategori pencarian (default: general)" },
          search_depth: { type: "string", enum: ["basic", "advanced"], description: "Kedalaman riset (default: basic)" },
          time_range: { type: "string", enum: ["day", "week", "month", "year"], description: "Filter rentang waktu opsional" },
          max_results: { type: "number", description: "Jumlah hasil (1-10, default: 6)" },
          include_domains: { type: "array", items: { type: "string" }, description: "Batasi hanya pada domain tertentu (opsional)" },
          exclude_domains: { type: "array", items: { type: "string" }, description: "Kecualikan domain tertentu (opsional)" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_url",
      description:
        "Mengekstrak isi lengkap halaman web menjadi Markdown bersih terstruktur (lengkap kode & tabel, dengan penyelamat Tavily Extract & Jina Reader untuk situs anti-bot/SPA).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
          extract_goal: { type: "string", description: "Tujuan/topik spesifik agar bagian relevan diprioritaskan (opsional)" },
          max_chars: { type: "number" }
        },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "http_request",
      description: "Memanggil API HTTP eksternal (GET/POST/PUT/DELETE).",
      parameters: {
        type: "object",
        properties: {
          method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE"] },
          url: { type: "string" },
          headers: { type: "object" },
          body: { type: "string" }
        },
        required: ["method", "url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "vision_analyze",
      description: "Memeriksa secara visual file gambar (.png, .jpg, .webp, .gif) atau halaman .pdf di workspace menggunakan Vision AI.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          question: { type: "string" },
          page: { type: "number" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "extract_document",
      description: "Mengekstrak teks dan tabel Markdown bersih dari dokumen .pdf, .docx, .xlsx, .pptx, atau .csv di workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          start_page: { type: "number" },
          end_page: { type: "number" },
          max_chars: { type: "number" }
        },
        required: ["path"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "ask_user",
      description:
        "Menampilkan popup pertanyaan interaktif di layar AntiGPT user (pilihan opsi maupun isian teks bebas) dan menunggu jawabannya tanpa memutus loop pengerjaan.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "Pertanyaan yang jelas untuk user" },
          options: {
            type: "array",
            items: { type: "string" },
            description: "Opsional: daftar 2–8 pilihan jawaban tombol (awali '(Recommended) ' untuk opsi rekomendasi)."
          },
          allow_multiple: { type: "boolean", description: "Set true bila user boleh memilih lebih dari satu opsi." }
        },
        required: ["question"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "memory",
      description:
        "Mengelola memori sesi di .memory/ (`notes`, `decisions`, `context`) dengan action `add`, `patch`, `remove`, `read`, atau batch `operations`.",
      parameters: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["notes", "decisions", "context"] },
          action: { type: "string", enum: ["add", "patch", "remove", "read"] },
          content: { type: "string" },
          old_text: { type: "string" },
          category: { type: "string" },
          id: { type: "number" },
          supersedes: { type: "number" },
          operations: { type: "array", items: { type: "object" } }
        },
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "record_decision",
      description: "Mencatat keputusan atau pilihan penting yang ditetapkan user ke .memory/decisions.md.",
      parameters: {
        type: "object",
        properties: {
          decision: { type: "string" },
          category: { type: "string" },
          supersedes: { type: "number" }
        },
        required: ["decision"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "forget_decision",
      description: "Mencabut keputusan lama berdasarkan nomor #ID di .memory/decisions.md.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "number" },
          reason: { type: "string" }
        },
        required: ["id"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "update_project_context",
      description: "Memperbarui status, file utama, dan port/layanan aktif proyek di .memory/project_context.md.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string" },
          active_files: { type: "array", items: { type: "string" } },
          active_services: { type: "string" },
          status: { type: "string" }
        },
        required: ["summary"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_raw_memory",
      description: "Mencari kata kunci pada arsip obrolan mentah masa lalu di .memory/raw/.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "search_knowledge",
      description: "Mencari catatan pengetahuan dan percakapan lama di basis pengetahuan sesi.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          source: { type: "string" },
          limit: { type: "number" }
        },
        required: ["query"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "save_knowledge",
      description: "Menyimpan fakta penting, referensi API, atau rangkuman riset ke basis pengetahuan sesi.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          content: { type: "string" }
        },
        required: ["title", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "delegate_task",
      description: "Mendelegasikan tugas teknis multi-langkah ke 1 Subagent Mandiri (mendukung `resume_id` dan `use_worktree`).",
      parameters: {
        type: "object",
        properties: {
          role: { type: "string" },
          role_description: { type: "string" },
          task: { type: "string" },
          resume_id: { type: "string" },
          model_override: { type: "string" },
          use_worktree: { type: "boolean" },
          worktree_repo: { type: "string" },
          max_rounds: { type: "number" }
        },
        required: ["task"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "delegate_parallel_tasks",
      description: "Menjalankan 2–4 Subagent Mandiri secara paralel bersamaan.",
      parameters: {
        type: "object",
        properties: {
          use_worktree: { type: "boolean" },
          worktree_repo: { type: "string" },
          tasks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                role: { type: "string" },
                role_description: { type: "string" },
                task: { type: "string" },
                resume_id: { type: "string" },
                model: { type: "string" },
                use_worktree: { type: "boolean" },
                max_rounds: { type: "number" }
              },
              required: ["role", "task"]
            }
          }
        },
        required: ["tasks"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "manage_worktree",
      description: "Mengelola Git Worktree subagent (`list`, `diff`, `merge`, `cleanup`).",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "diff", "merge", "cleanup"] },
          agent_id: { type: "string" },
          auto_commit: { type: "boolean" },
          commit_message: { type: "string" },
          cleanup: { type: "boolean" },
          force: { type: "boolean" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_skill",
      description: "Membaca panduan keahlian dari pustaka skill.",
      parameters: {
        type: "object",
        properties: { skill_name: { type: "string" } },
        required: ["skill_name"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "save_skill",
      description: "Menyimpan SOP atau keahlian teknis baru ke pustaka skill sesi.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          content: { type: "string" }
        },
        required: ["name", "description", "content"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "skills_hub",
      description: "Mencari, mengaudit keamanan, dan memasang SKILL.md dari GitHub.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["search", "install", "audit", "remove"] },
          query: { type: "string" },
          source: { type: "string" },
          name: { type: "string" },
          content: { type: "string" }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "sequentialthinking",
      description: "Bernalar mendalam secara bertahap (Chain-of-Thought terstruktur) untuk arsitektur atau debugging rumit.",
      parameters: {
        type: "object",
        properties: {
          thought: { type: "string" },
          thoughtNumber: { type: "number" },
          totalThoughts: { type: "number" },
          nextThoughtNeeded: { type: "boolean" },
          isRevision: { type: "boolean" },
          revisesThought: { type: "number" }
        },
        required: ["thought", "thoughtNumber", "totalThoughts", "nextThoughtNeeded"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "system_info",
      description: "Melihat informasi CPU, RAM, uptime, dan disk server.",
      parameters: { type: "object", properties: {}, required: [] }
    }
  }
];

module.exports = { TOOL_DEFINITIONS };
