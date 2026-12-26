/**
 * server/hermes/tools/definitions.js — Skema Tool Core & Deferred (DeepSeek Harness × Subagent v3 × Tavily) untuk AntiGPT.
 *
 * CORE_TOOL_DEFINITIONS (31 tool) selalu aktif di ronde pertama agar prompt-cache upstream tetap hangat.
 * DEFERRED_TOOL_DEFINITIONS (13 tool) diaktifkan otomatis dari konteks pesan user atau lewat `tool_search`.
 */

const CORE_TOOL_DEFINITIONS = [
  {
    "type": "function",
    "function": {
      "name": "read",
      "description": "Membaca isi file atau direktori di /home/AntiGPT dalam envelope XML terstruktur (<path>, <type>, <content>) dengan nomor baris 1-based ('1: ...'). Mendukung pagination lewat 'offset' (baris awal 1-based) dan 'limit' (default 2000 baris, kuota 50 KB, pemotongan aman 2000 karakter/baris). WAJIB panggil 'read' pada file sebelum mengeditnya dengan 'edit' atau 'apply_patch'. Path di luar /home/AntiGPT & file sensitif (.env, private key) diblokir.",
      "parameters": {
        "type": "object",
        "properties": {
          "file_path": {
            "type": "string",
            "description": "Path file atau direktori di /home/AntiGPT (contoh: '/home/AntiGPT/project/src/index.ts' atau 'work/app.py')."
          },
          "offset": {
            "type": "integer",
            "description": "Nomor baris awal pembacaan (1-based, default: 1)."
          },
          "limit": {
            "type": "integer",
            "description": "Jumlah baris maksimal yang dibaca (default: 2000)."
          }
        },
        "required": [
          "file_path"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "write",
      "description": "Membuat file baru di /home/AntiGPT, atau menulis ulang penuh file yang sudah pernah dibaca ('read') pada sesi ini. Dilengkapi Blind/Stale Overwrite Guard, snapshot otomatis untuk 'workspace_undo', dan pemeriksa sintaks instan (.js/.ts/.tsx/.jsx/.py/.sh/.json). Untuk mengubah sebagian isi file yang sudah ada, JANGAN gunakan 'write' — gunakan 'edit' atau 'apply_patch'.",
      "parameters": {
        "type": "object",
        "properties": {
          "file_path": {
            "type": "string",
            "description": "Path file tujuan di /home/AntiGPT."
          },
          "content": {
            "type": "string",
            "description": "Konten lengkap yang akan ditulis ke file."
          },
          "overwrite": {
            "type": "boolean",
            "description": "Opsional. Set true hanya bila sengaja ingin menimpa total seluruh isi file lama dari nol."
          }
        },
        "required": [
          "file_path",
          "content"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "edit",
      "description": "Melakukan pengeditan bedah presisi (exact string replacement) pada satu file yang sudah ada di /home/AntiGPT. Salin 'old_string' persis dari hasil 'read' (tanpa prefix nomor baris '12: '). 'old_string' harus unik di dalam file kecuali 'replace_all' diset true. Dilengkapi toleransi indentasi/quote cerdas, proteksi file basi (stale-file guard), snapshot otomatis untuk 'workspace_undo', serta pemeriksa sintaks instan.",
      "parameters": {
        "type": "object",
        "properties": {
          "file_path": {
            "type": "string",
            "description": "Path file yang akan diedit di /home/AntiGPT."
          },
          "old_string": {
            "type": "string",
            "description": "Teks asli yang ingin diganti (harus cocok dengan isi file saat ini)."
          },
          "new_string": {
            "type": "string",
            "description": "Teks pengganti baru (harus berbeda dari old_string; isi \"\" bila ingin menghapus old_string)."
          },
          "replace_all": {
            "type": "boolean",
            "description": "Opsional (default: false). Set true untuk mengganti seluruh kemunculan old_string di dalam file."
          }
        },
        "required": [
          "file_path",
          "old_string",
          "new_string"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "apply_patch",
      "description": "Menerapkan patch multi-file format V4A secara atomik (membuat, mengedit banyak hunk/file, menghapus, atau memindahkan/rename file dalam SATU panggilan). Jika 1 hunk gagal pada dry-run, 0 file berubah di disk. Otomatis menyimpan snapshot 'workspace_undo' & mengecek sintaks.\nFormat wajib:\n*** Begin Patch\n*** Update File: work/server.js\n@@ optional hint @@\n baris konteks\n-baris lama\n+baris baru\n*** Add File: work/helper.ts\n+export const x = 1;\n*** Delete File: work/old.js\n*** End Patch",
      "parameters": {
        "type": "object",
        "properties": {
          "input": {
            "type": "string",
            "description": "Teks patch lengkap dalam format V4A (*** Begin Patch ... *** End Patch)."
          }
        },
        "required": [
          "input"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "glob",
      "description": "Pencarian cepat path file menggunakan pola glob berbasis ripgrep, otomatis diurutkan berdasarkan waktu modifikasi terbaru (mtime descending / newest first). Pola tanpa '/' (misal '*.ts') otomatis mencocokkan nama file di kedalaman direktori mana pun; pola dengan '/' (misal 'src/**/*.tsx') cocok relatif terhadap 'path'. Gunakan 'glob' alih-alih perintah shell 'find' atau 'ls'.",
      "parameters": {
        "type": "object",
        "properties": {
          "pattern": {
            "type": "string",
            "description": "Pola glob file yang dicari (contoh: '*.ts', 'src/**/*.tsx', '*auth*')."
          },
          "path": {
            "type": "string",
            "description": "Direktori dasar pencarian di /home/AntiGPT (default: '/home/AntiGPT')."
          }
        },
        "required": [
          "pattern"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "grep",
      "description": "Pencarian cepat konten kode berbasis regex/teks lintas file menggunakan ripgrep, dikelompokkan rapi per file dengan 'Line N: <cuplikan>'. Otomatis melewati node_modules, .git, symlink keluar, dan file sensitif (.env). Gunakan 'grep' alih-alih menjalankan grep/rg lewat shell.",
      "parameters": {
        "type": "object",
        "properties": {
          "pattern": {
            "type": "string",
            "description": "Pola regex atau teks yang dicari di dalam isi file (contoh: 'createBillingEngine' atau 'app\\.(get|post)')."
          },
          "path": {
            "type": "string",
            "description": "Direktori atau file target pencarian di /home/AntiGPT (default: '/home/AntiGPT')."
          },
          "include": {
            "type": "string",
            "description": "Opsional. Filter glob jenis file (contoh: '*.ts', '*.{js,jsx}', '*.py')."
          },
          "case_sensitive": {
            "type": "boolean",
            "description": "Opsional. Set true untuk pencarian peka huruf besar/kecil (default: false / smart)."
          }
        },
        "required": [
          "pattern"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "code_intel",
      "description": "Stateful LSP & Code Intelligence Semantik Lintas-File (multi-bahasa di dalam Docker sandbox aktif: TS/JS via TypeScript 7 native LSP, Python via Pyright LSP, plus Go/Rust/ekstensi via lsp_servers.json, otomatis fallback ke AST/ripgrep): 1) 'symbols' — outline simbol 1 file, workspace symbol search (dengan 'query'), atau peta simbol seluruh folder proyek; 2) 'hover' — lihat tipe inferred, signature, & dokumentasi simbol pada koordinat ('line'+'character') atau 'symbol'; 3) 'definition' / 'implementation' — lompat type-aware langsung ke deklarasi/implementasi lintas file (membedakan method bernama sama di class berbeda!); 4) 'references' — lacak semua referensi type-aware terklasifikasi (DEFINITION, IMPORT/EXPORT, USAGE); 5) 'incoming_calls' / 'outgoing_calls' — telusuri call hierarchy pemanggil & fungsi yang dipanggil; 6) 'diagnostics' — typecheck stateful (1 file) atau lintas-file 1 folder (TS 7 `tsc` + Python `pyright` + AST/import); 7) 'status' — cek daemon Stateful LSP aktif & bahasa terkonfigurasi.",
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "symbols",
              "hover",
              "definition",
              "implementation",
              "references",
              "incoming_calls",
              "outgoing_calls",
              "diagnostics",
              "status"
            ],
            "description": "Jenis operasi code intelligence / Stateful LSP."
          },
          "path": {
            "type": "string",
            "description": "Path file atau direktori target di /home/AntiGPT (default: '/home/AntiGPT/project')."
          },
          "symbol": {
            "type": "string",
            "description": "Nama simbol (fungsi/class/interface/variabel) untuk 'hover', 'definition', 'references', atau 'symbols' workspace search."
          },
          "line": {
            "type": "integer",
            "description": "Opsional (1-based). Baris kursor pada file untuk operasi type-aware Stateful LSP ('hover', 'definition', 'references', 'incoming_calls', 'outgoing_calls')."
          },
          "character": {
            "type": "integer",
            "description": "Opsional (1-based). Kolom kursor pada baris 'line'."
          },
          "check_js": {
            "type": "boolean",
            "description": "Opsional untuk 'diagnostics': paksa typecheck juga pada file .js/.jsx."
          },
          "max_files": {
            "type": "number",
            "description": "Opsional untuk 'symbols' pada folder (default: 25, maks: 60)."
          },
          "max_results": {
            "type": "number",
            "description": "Opsional untuk 'references' (default: 40, maks: 100)."
          }
        },
        "required": [
          "action"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "workspace_undo",
      "description": "Membatalkan (undo/rollback) perubahan file terakhir dari 'write', 'edit', atau 'apply_patch' berdasarkan snapshot otomatis, atau melihat daftar riwayat snapshot (action: 'list').",
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "undo",
              "list"
            ],
            "description": "'undo' (default) untuk rollback perubahan terakhir, atau 'list' untuk melihat riwayat snapshot."
          },
          "path": {
            "type": "string",
            "description": "Opsional. Path file spesifik yang ingin di-undo."
          },
          "steps": {
            "type": "number",
            "description": "Jumlah langkah perubahan terakhir yang dibatalkan (default: 1, maks: 10)."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "bash",
      "description": "Menjalankan perintah shell Bash di dalam Persistent Docker Sandbox v3 (/home/AntiGPT, Python 3.12, Node.js 22, git, rg, jq, sqlite3, ffmpeg, imagemagick, pandoc, Blender 4.2, Chromium GUI + 'browser-cli' satu CDP 127.0.0.1:9222, paket bersama /opt/shared, starter /opt/templates). Mengembalikan stdout, blok '[stderr]' terpisah, dan '[exit code: N]'. AUTO-PROMOTE ON TIMEOUT: perintah foreground yang melewati 'timeoutMs' TIDAK dibunuh, melainkan otomatis dipromosikan ke background job ('bgN') agar build/test/install panjang tidak pernah rusak terpotong — pantau/tunggu kelanjutannya dengan 'job_output'. Gunakan 'read'/'edit'/'glob'/'grep' untuk operasi file & pencarian kode, bukan cat/sed/find/grep di bash.",
      "parameters": {
        "type": "object",
        "properties": {
          "command": {
            "type": "string",
            "description": "Perintah Bash yang akan dijalankan di dalam sandbox."
          },
          "description": {
            "type": "string",
            "description": "Ringkasan singkat 3-8 kata tujuan perintah ini (ditampilkan ke status live user)."
          },
          "workdir": {
            "type": "string",
            "description": "Direktori kerja di dalam container (default: '/home/AntiGPT'). Utamakan 'workdir' daripada 'cd ... &&'."
          },
          "timeoutMs": {
            "type": "number",
            "description": "Batas tunggu foreground dalam milidetik sebelum dipromosikan ke background job (default: 120000, maks: 600000)."
          },
          "run_in_background": {
            "type": "boolean",
            "description": "Set true untuk langsung menjalankan proses di latar belakang (server dev, build panjang, daemon) dan segera mendapat job_id 'bgN'."
          }
        },
        "required": [
          "command"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "job_output",
      "description": "Membaca output stdout & [stderr] BARU (incremental consuming cursor — hanya menampilkan byte baru sejak pembacaan terakhir) dari background job 'bgN'. Set 'wait': true untuk menunggu sampai job selesai dalam SATU panggilan hemat token tanpa polling berulang.",
      "parameters": {
        "type": "object",
        "properties": {
          "job_id": {
            "type": "string",
            "description": "ID background job (contoh: 'bg1')."
          },
          "wait": {
            "type": "boolean",
            "description": "true = tunggu blokir sampai job selesai (atau timeoutMs tercapai) lalu kembalikan output baru + exit code akhir."
          },
          "timeoutMs": {
            "type": "number",
            "description": "Batas waktu tunggu dalam milidetik saat wait=true (default: 120000, maks: 600000)."
          }
        },
        "required": [
          "job_id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "job_list",
      "description": "Menampilkan daftar seluruh background job ('bgN') beserta status running/exited di sesi ini.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "job_kill",
      "description": "Menghentikan paksa (kill) background job 'bgN' beserta child process-nya di dalam container sandbox.",
      "parameters": {
        "type": "object",
        "properties": {
          "job_id": {
            "type": "string",
            "description": "ID background job yang akan dihentikan (contoh: 'bg1')."
          }
        },
        "required": [
          "job_id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "process_session",
      "description": "Mengendalikan Sesi Terminal Interaktif (PTY asli) di sandbox Docker. Gunakan khusus untuk CLI interaktif yang meminta konfirmasi [y/N], wizard setup, input stdin/OTP, atau REPL.",
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "start",
              "write",
              "poll",
              "list",
              "kill"
            ],
            "description": "'start': buka PTY baru; 'write': kirim teks/tombol ke stdin; 'poll': baca layar; 'list': daftar PTY; 'kill': tutup PTY."
          },
          "command": {
            "type": "string",
            "description": "Perintah shell untuk action='start'."
          },
          "cwd": {
            "type": "string",
            "description": "Direktori kerja untuk action='start' (default: '/home/AntiGPT')."
          },
          "pty_id": {
            "type": "string",
            "description": "ID sesi PTY (misal 'pty1') untuk 'write', 'poll', atau 'kill'."
          },
          "input": {
            "type": "string",
            "description": "Teks yang dikirim ke stdin pada action='write'."
          },
          "key": {
            "type": "string",
            "enum": [
              "ctrl+c",
              "ctrl+d",
              "enter",
              "tab",
              "escape",
              "up",
              "down",
              "left",
              "right"
            ],
            "description": "Opsional pada action='write': kirim tombol kontrol khusus."
          },
          "press_enter": {
            "type": "boolean",
            "description": "Jika true (default) pada action='write', akhiri input dengan Enter."
          },
          "yield_ms": {
            "type": "number",
            "description": "Waktu tunggu output dalam milidetik (default: 1500, maks: 30000)."
          }
        },
        "required": [
          "action"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "execute_code_rpc",
      "description": "Programmatic Tool Calling: menjalankan 1 skrip JavaScript (async) atau Python di sandbox yang dapat memanggil banyak tool Nroz secara loop/paralel lewat objek global `tools` (misal `await Promise.all(files.map(f => tools.read({ file_path: f })))`) lalu mengembalikan rangkuman akhir dalam SATU langkah!",
      "parameters": {
        "type": "object",
        "properties": {
          "language": {
            "type": "string",
            "enum": [
              "javascript",
              "python"
            ],
            "description": "Bahasa skrip orkestrasi."
          },
          "code": {
            "type": "string",
            "description": "Kode yang memanggil `tools.<nama_tool>({...})` lalu mencetak rangkuman ke stdout."
          },
          "max_tool_calls": {
            "type": "number",
            "description": "Batas panggilan tool dalam skrip (default: 30, maks: 60)."
          },
          "timeout_seconds": {
            "type": "number",
            "description": "Batas waktu eksekusi skrip dalam detik (default: 120, maks: 300)."
          }
        },
        "required": [
          "language",
          "code"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "todo_list",
      "description": "Mengelola checklist rencana kerja terstruktur ('pending', 'in_progress', 'completed', 'cancelled') untuk tugas coding/proyek multi-langkah. Ditampilkan live ke user dan bertahan lintas kompresi konteks.",
      "parameters": {
        "type": "object",
        "properties": {
          "todos": {
            "type": "array",
            "description": "Daftar item tugas. Kosongkan jika hanya ingin membaca daftar saat ini.",
            "items": {
              "type": "object",
              "properties": {
                "id": {
                  "type": "string",
                  "description": "ID singkat unik item (misal '1', 'auth', 'test')"
                },
                "content": {
                  "type": "string",
                  "description": "Deskripsi langkah tugas"
                },
                "status": {
                  "type": "string",
                  "enum": [
                    "pending",
                    "in_progress",
                    "completed",
                    "cancelled"
                  ],
                  "description": "Status item saat ini"
                },
                "parent": {
                  "type": "string",
                  "description": "Opsional. ID item induk."
                }
              },
              "required": [
                "id",
                "content",
                "status"
              ]
            }
          },
          "merge": {
            "type": "boolean",
            "description": "true = update sebagian item menurut 'id'; false (default) = ganti seluruh daftar."
          },
          "clear": {
            "type": "boolean",
            "description": "Set true untuk mengosongkan daftar tugas."
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "delegate_task",
      "description": "Mendelegasikan sub-tugas kompleks/riset panjang ke Subagent Mandiri v3 (gaya DeepSeek Harness `dsh-subagent`: kapasitas dinamis hingga MAX_ACTIVE_SUBAGENTS default 8 / unlimited, unlimited adaptif dengan Doom-Loop Guard, Live Swarm Message Bus `swarm_post`/`swarm_read`, & akses penuh coding/LSP tools). Mendukung 'role' ('planner', 'coder', 'reviewer', 'researcher', 'tester', atau kustom), 'background': true (non-blocking — langsung kembali dengan agent_id untuk dikontrol via list_agents/send_message/wait_agent/interrupt_agent!), 'verify_command' (auto self-correction sebelum pulang), 'resume_id', dan 'use_worktree': true.",
      "parameters": {
        "type": "object",
        "properties": {
          "role": {
            "type": "string",
            "description": "Peran subagent ('planner', 'coder', 'reviewer', 'researcher', 'tester', atau peran kustom)."
          },
          "role_description": {
            "type": "string",
            "description": "Opsional. Spesialisasi tambahan peran ini."
          },
          "task": {
            "type": "string",
            "description": "Instruksi tugas spesifik dan mandiri."
          },
          "background": {
            "type": "boolean",
            "description": "Opsional (default: false). Set true untuk meluncurkan subagent di latar belakang secara non-blocking — tool langsung mengembalikan agent_id sehingga kamu bisa terus bekerja, meluncurkan subagent lain, mengirim arahan mid-turn (`send_message`), atau menunggu hasil dengan `wait_agent`."
          },
          "verify_command": {
            "type": "string",
            "description": "Opsional (sangat disarankan untuk coding/runtime). Perintah Bash verifikasi (mis. 'npm test' atau 'node --check app.js && pytest'). Jika gagal saat subagent hendak melapor selesai, error/traceback otomatis disuapkan balik agar subagent memperbaiki sendiri (hingga 3x) sampai lulus!"
          },
          "verify_cwd": {
            "type": "string",
            "description": "Opsional. Direktori kerja khusus untuk menjalankan verify_command."
          },
          "resume_id": {
            "type": "string",
            "description": "Opsional. ID subagent sebelumnya (misal 'sub_a1b2c3') untuk melanjutkan konteksnya secara cepat (compact resume)."
          },
          "model_override": {
            "type": "string",
            "description": "Opsional. ID model khusus untuk subagent ini."
          },
          "use_worktree": {
            "type": "boolean",
            "description": "Opsional. Jika true, buat Git Worktree terisolasi di '/home/AntiGPT/.worktrees/<id>'."
          },
          "worktree_repo": {
            "type": "string",
            "description": "Opsional. Path repo Git sumber (default: '/home/AntiGPT/project')."
          },
          "max_rounds": {
            "type": "number",
            "description": "Batas langkah subagent (default: 0 = unlimited adaptif dengan Doom-Loop Guard; bisa diisi 1..300)."
          }
        },
        "required": [
          "task"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "delegate_parallel_tasks",
      "description": "Menjalankan beberapa Subagent Mandiri SECARA PARALEL BERSAMAAN sesuai kapasitas slot aktif (default hingga 8 subagent aktif sekaligus, atau unlimited jika MAX_ACTIVE_SUBAGENTS=0) dengan Live Swarm Message Bus (`swarm_post` / `swarm_read` + auto-injection `<swarm-updates>`). Set 'background': true untuk meluncurkan semua non-blocking lalu kendalikan lewat `list_agents` / `send_message` / `wait_agent` / `interrupt_agent`. Aktifkan 'use_worktree': true bila >=2 subagent coder mengedit repo yang sama agar bebas konflik file.",
      "parameters": {
        "type": "object",
        "properties": {
          "background": {
            "type": "boolean",
            "description": "Opsional (default: false). Jika true, luncurkan seluruh subagent di latar belakang secara non-blocking lalu kembali segera dengan daftar agent_id."
          },
          "use_worktree": {
            "type": "boolean",
            "description": "Jika true, setiap subagent mendapat Git Worktree terisolasi masing-masing."
          },
          "worktree_repo": {
            "type": "string",
            "description": "Opsional. Path repo utama untuk worktree (default: '/home/AntiGPT/project')."
          },
          "verify_command": {
            "type": "string",
            "description": "Opsional. Perintah verifikasi default untuk setiap subagent (bisa di-override per item)."
          },
          "tasks": {
            "type": "array",
            "description": "Daftar tugas subagent paralel (jumlah sesuai kebutuhan hingga kapasitas slot aktif MAX_ACTIVE_SUBAGENTS, default 8).",
            "items": {
              "type": "object",
              "properties": {
                "role": {
                  "type": "string",
                  "description": "Peran subagent ('planner', 'coder', 'reviewer', 'researcher', 'tester', dll)."
                },
                "role_description": {
                  "type": "string",
                  "description": "Opsional. Deskripsi spesialisasi."
                },
                "task": {
                  "type": "string",
                  "description": "Instruksi tugas spesifik."
                },
                "verify_command": {
                  "type": "string",
                  "description": "Opsional. Perintah auto-verifikasi sebelum subagent ini pulang."
                },
                "verify_cwd": {
                  "type": "string",
                  "description": "Opsional. Direktori kerja untuk verify_command item ini."
                },
                "resume_id": {
                  "type": "string",
                  "description": "Opsional. ID subagent yang dilanjutkan."
                },
                "model": {
                  "type": "string",
                  "description": "Opsional. Model khusus item ini."
                },
                "use_worktree": {
                  "type": "boolean",
                  "description": "Opsional. Override worktree item ini."
                },
                "max_rounds": {
                  "type": "number",
                  "description": "Batas langkah (default: 0 = unlimited adaptif)."
                }
              },
              "required": [
                "role",
                "task"
              ]
            }
          }
        },
        "required": [
          "tasks"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "list_agents",
      "description": "Menampilkan daftar subagent sesi ini (yang sedang berjalan di background maupun yang sudah selesai/idle/dihentikan), lengkap dengan agent_id, peran, status, ronde, durasi, langkah aktif, worktree, dan sisa slot kapasitas aktif (`X/8`).",
      "parameters": {
        "type": "object",
        "properties": {
          "include_finished": {
            "type": "boolean",
            "description": "Jika true (default), tampilkan juga subagent yang sudah selesai/idle agar bisa dibangunkan lagi lewat send_message atau resume_id."
          }
        }
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "send_message",
      "description": "Mengirim pesan/instruksi langsung ke subagent tertentu berdasarkan `agent_id`. Jika subagent sedang berjalan, pesan otomatis disisipkan sebagai `<direct-message>` sebelum langkah LLM berikutnya (mid-turn steering). Jika subagent sudah selesai/idle dan `wake_if_idle` true (default), subagent otomatis dibangunkan kembali di background dengan pesan tersebut!",
      "parameters": {
        "type": "object",
        "properties": {
          "agent_id": {
            "type": "string",
            "description": "ID subagent tujuan (misal 'sub_a1b2c3')."
          },
          "message": {
            "type": "string",
            "description": "Isi instruksi, koreksi arah, revisi, atau info kontrak yang ingin dikirim langsung ke subagent tersebut."
          },
          "wake_if_idle": {
            "type": "boolean",
            "description": "Default: true. Jika true dan subagent sudah selesai/idle, bangunkan kembali di background untuk menangani pesan ini."
          }
        },
        "required": [
          "agent_id",
          "message"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "wait_agent",
      "description": "Menunggu satu, beberapa, atau seluruh subagent background hingga selesai dan mengembalikan laporan hasil kerjanya. Mendukung mode 'any' (kembali segera begitu subagent pertama selesai agar kamu bisa langsung memproses hasilnya sementara yang lain lanjut bekerja) atau 'all' (tunggu semua target selesai).",
      "parameters": {
        "type": "object",
        "properties": {
          "agent_ids": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Opsional. Daftar agent_id yang ingin ditunggu. Jika dikosongkan, menunggu seluruh subagent yang sedang berjalan di sesi ini."
          },
          "mode": {
            "type": "string",
            "enum": [
              "all",
              "any"
            ],
            "description": "Mode tunggu: 'all' (default, tunggu semua target selesai) atau 'any' (kembali begitu salah satu target selesai lebih dulu)."
          },
          "timeout_seconds": {
            "type": "number",
            "description": "Batas waktu tunggu dalam detik (default: 180, maks: 900). Bila timeout, subagent yang masih berjalan TIDAK dibunuh."
          }
        }
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "interrupt_agent",
      "description": "Menghentikan SATU subagent tertentu yang sedang berjalan secara selektif (tanpa mengganggu saudara lain) dan langsung membebaskan slot kapasitas aktifnya.",
      "parameters": {
        "type": "object",
        "properties": {
          "agent_id": {
            "type": "string",
            "description": "ID subagent yang ingin dihentikan (misal 'sub_a1b2c3')."
          },
          "reason": {
            "type": "string",
            "description": "Opsional. Alasan penghentian (misal 'pendekatan diganti', 'tugas sudah tidak diperlukan')."
          }
        },
        "required": [
          "agent_id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "swarm_post",
      "description": "Memposting kabar koordinasi real-time ke Live Swarm Board (perubahan endpoint/schema/export, keputusan desain, pertanyaan, atau blocker) agar seluruh subagent paralel & Lead langsung menerimanya otomatis di ronde berikutnya.",
      "parameters": {
        "type": "object",
        "properties": {
          "kind": {
            "type": "string",
            "enum": [
              "artifact",
              "decision",
              "question",
              "blocker",
              "status"
            ],
            "description": "Jenis kabar: 'artifact' (endpoint/schema/file jadi), 'decision', 'question', 'blocker', atau 'status'."
          },
          "message": {
            "type": "string",
            "description": "Isi kabar singkat, padat, dan teknis (maks 1200 karakter)."
          },
          "to": {
            "type": "string",
            "description": "Opsional. Target peran atau agent_id (mis. 'frontend', 'reviewer', 'lead')."
          },
          "files": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Opsional. Daftar path file terkait."
          }
        },
        "required": [
          "message"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "swarm_read",
      "description": "Membaca status seluruh subagent aktif (file yang disentuh, worktree, langkah aktif) serta seluruh pesan terbaru di Live Swarm Board sesi ini.",
      "parameters": {
        "type": "object",
        "properties": {
          "kind": {
            "type": "string",
            "enum": [
              "artifact",
              "decision",
              "question",
              "blocker",
              "status"
            ],
            "description": "Opsional. Saring berdasarkan jenis kabar."
          },
          "since_id": {
            "type": "number",
            "description": "Opsional. Hanya ambil pesan dengan nomor ID > since_id."
          },
          "limit": {
            "type": "number",
            "description": "Jumlah pesan maksimal yang ditampilkan (default: 25, maks: 60)."
          }
        }
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "manage_worktree",
      "description": "Mengelola siklus hidup Git Worktree subagent di '/home/AntiGPT/.worktrees/<agent_id>': 'list', 'diff', 'merge' (auto-commit + gabung ke repo utama + bersihkan branch), atau 'cleanup'.",
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "list",
              "diff",
              "merge",
              "cleanup"
            ],
            "description": "Operasi worktree."
          },
          "agent_id": {
            "type": "string",
            "description": "ID subagent pemilik worktree (misal 'sub_a1b2c3', atau 'all' untuk cleanup)."
          },
          "auto_commit": {
            "type": "boolean",
            "description": "Khusus 'merge' (default: true): auto-commit file kerja sebelum merge."
          },
          "commit_message": {
            "type": "string",
            "description": "Opsional. Pesan commit khusus saat merge."
          },
          "cleanup": {
            "type": "boolean",
            "description": "Khusus 'merge' (default: true): hapus worktree setelah merge sukses."
          },
          "force": {
            "type": "boolean",
            "description": "Khusus 'cleanup' (default: false): paksa hapus worktree yang belum di-merge."
          }
        },
        "required": [
          "action"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "web_search",
      "description": "Mencari informasi real-time terbaru di internet melalui Tavily Search API (dengan ringkasan cepat & fallback otomatis). Gunakan topic='news' untuk berita terkini, atau search_depth='advanced' untuk riset teknis mendalam.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Kata kunci pencarian yang spesifik"
          },
          "topic": {
            "type": "string",
            "enum": [
              "general",
              "news",
              "finance"
            ],
            "description": "Kategori pencarian (default: general)"
          },
          "search_depth": {
            "type": "string",
            "enum": [
              "basic",
              "advanced"
            ],
            "description": "Kedalaman riset (default: basic)"
          },
          "time_range": {
            "type": "string",
            "enum": [
              "day",
              "week",
              "month",
              "year"
            ],
            "description": "Filter rentang waktu opsional"
          },
          "max_results": {
            "type": "number",
            "description": "Jumlah hasil (1-10, default: 6)"
          },
          "include_domains": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Batasi hanya pada domain tertentu (opsional)"
          },
          "exclude_domains": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Kecualikan domain tertentu (opsional)"
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "read_url",
      "description": "Mengekstrak halaman web menjadi Markdown bersih terstruktur (mempertahankan heading, blok kode, tautan, & tabel) lengkap dengan SPA rescue dan Spillover Guard.",
      "parameters": {
        "type": "object",
        "properties": {
          "url": {
            "type": "string",
            "description": "URL lengkap yang akan dibaca."
          },
          "extract_goal": {
            "type": "string",
            "description": "Opsional. Topik spesifik yang dicari pada halaman panjang."
          },
          "max_chars": {
            "type": "number",
            "description": "Batas karakter output langsung sebelum dialihkan ke file Spillover (default: 8000, maks: 25000)."
          }
        },
        "required": [
          "url"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "http_request",
      "description": "Membuat HTTP request langsung ke endpoint API REST eksternal (GET, POST, PUT, DELETE).",
      "parameters": {
        "type": "object",
        "properties": {
          "method": {
            "type": "string",
            "enum": [
              "GET",
              "POST",
              "PUT",
              "DELETE"
            ],
            "description": "Metode HTTP."
          },
          "url": {
            "type": "string",
            "description": "URL endpoint tujuan."
          },
          "headers": {
            "type": "object",
            "description": "Header HTTP opsional (key-value)."
          },
          "body": {
            "type": "string",
            "description": "Body request opsional (untuk POST/PUT)."
          }
        },
        "required": [
          "method",
          "url"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "ask_user",
      "description": "Menampilkan popup pertanyaan interaktif di layar AntiGPT user (pilihan opsi maupun isian teks bebas) dan menunggu jawabannya tanpa memutus loop pengerjaan.",
      "parameters": {
        "type": "object",
        "properties": {
          "question": {
            "type": "string",
            "description": "Pertanyaan yang jelas untuk user"
          },
          "options": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Opsional: daftar 2–8 pilihan jawaban tombol (awali '(Recommended) ' untuk opsi rekomendasi)."
          },
          "allow_multiple": {
            "type": "boolean",
            "description": "Set true bila user boleh memilih lebih dari satu opsi."
          }
        },
        "required": [
          "question"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "memory",
      "description": "Mengelola memori terkurasi sesi ini di /home/AntiGPT/.memory/: target='notes' (catatan teknis sesi), 'decisions' (keputusan/pilihan user bernomor #ID), atau 'context' (status & file aktif proyek). Mendukung action='add', 'patch', 'remove', 'read', atau batch 'operations'.",
      "parameters": {
        "type": "object",
        "properties": {
          "target": {
            "type": "string",
            "enum": [
              "notes",
              "decisions",
              "context"
            ],
            "description": "Target file memori sesi (default: 'notes')."
          },
          "action": {
            "type": "string",
            "enum": [
              "add",
              "patch",
              "remove",
              "read"
            ],
            "description": "Operasi memori."
          },
          "content": {
            "type": "string",
            "description": "Isi teks baru ('add') atau pengganti ('patch')."
          },
          "old_text": {
            "type": "string",
            "description": "Substring lama yang diubah ('patch') atau dihapus ('remove')."
          },
          "category": {
            "type": "string",
            "description": "Opsional untuk target='decisions': kategori keputusan."
          },
          "id": {
            "type": "number",
            "description": "Opsional untuk target='decisions': nomor #ID keputusan."
          },
          "supersedes": {
            "type": "number",
            "description": "Opsional untuk target='decisions' action='add': nomor #ID keputusan lama yang digantikan."
          },
          "operations": {
            "type": "array",
            "description": "Opsional: jalankan beberapa operasi memori berurutan.",
            "items": {
              "type": "object",
              "properties": {
                "target": {
                  "type": "string",
                  "enum": [
                    "notes",
                    "decisions",
                    "context"
                  ]
                },
                "action": {
                  "type": "string",
                  "enum": [
                    "add",
                    "patch",
                    "remove",
                    "read"
                  ]
                },
                "content": {
                  "type": "string"
                },
                "old_text": {
                  "type": "string"
                },
                "category": {
                  "type": "string"
                },
                "id": {
                  "type": "number"
                }
              },
              "required": [
                "action"
              ]
            }
          }
        },
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "read_skill",
      "description": "Membaca panduan SOP teknis mendalam dari katalog skill (contoh: 'remotion_video', 'image_generation', 'threejs_3d', 'blender_3d', 'subagent_orchestration', 'web_preview').",
      "parameters": {
        "type": "object",
        "properties": {
          "skill_name": {
            "type": "string",
            "description": "Nama skill yang ingin dibaca dari katalog."
          }
        },
        "required": [
          "skill_name"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "tool_search",
      "description": "Mencari & MENGAKTIFKAN tool spesialis maupun tool MCP yang ditunda (deferred) untuk sesi ini berdasarkan kata kunci kemampuan (contoh query: 'remotion video', 'browser playwright', 'computer_use desktop', 'vision pdf extract', 'tts voice react', 'reminder watchdog schedule', 'media_download', 'web_preview', 'knowledge rag', 'skills_hub').",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Kata kunci kemampuan atau nama tool yang ingin dicari & diaktifkan."
          },
          "activate": {
            "type": "boolean",
            "description": "Jika true (default), otomatis aktifkan skema tool deferred yang cocok untuk sesi ini."
          },
          "limit": {
            "type": "number",
            "description": "Jumlah hasil maksimal (default: 10, maks: 25)."
          }
        },
        "required": []
      }
    }
  }
];

const DEFERRED_TOOL_DEFINITIONS = [
  {
    "type": "function",
    "function": {
      "name": "run_code",
      "description": "Menjalankan snippet cepat JavaScript (Node.js), Python 3, atau Bash di dalam sandbox Docker (timeout 90 detik). Untuk eksekusi proyek/build normal gunakan tool 'bash'.",
      "parameters": {
        "type": "object",
        "properties": {
          "language": {
            "type": "string",
            "enum": [
              "javascript",
              "python",
              "bash"
            ],
            "description": "Bahasa pemrograman yang digunakan"
          },
          "code": {
            "type": "string",
            "description": "Kode sumber yang akan dieksekusi"
          }
        },
        "required": [
          "language",
          "code"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "system_info",
      "description": "Mengambil informasi sistem VPS: hostname, OS, uptime, CPU, memori, dan disk.",
      "parameters": {
        "type": "object",
        "properties": {},
        "required": []
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "vision_analyze",
      "description": "Memeriksa secara VISUAL file gambar (.png, .jpg, .jpeg, .webp, .gif) atau halaman dokumen .pdf di /home/AntiGPT menggunakan Vision AI (QA visual chart/poster/render 3D atau baca scan dokumen).",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Path gambar atau PDF di /home/AntiGPT."
          },
          "question": {
            "type": "string",
            "description": "Pertanyaan atau fokus pemeriksaan visual."
          },
          "page": {
            "type": "number",
            "description": "Nomor halaman (1-based, default 1) jika path berupa .pdf."
          }
        },
        "required": [
          "path"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "extract_document",
      "description": "Mengekstrak teks dan tabel Markdown bersih dari dokumen kantor di /home/AntiGPT (.pdf, .docx, .xlsx, .xlsm, .pptx, .csv, .tsv) lengkap dengan Spillover Guard.",
      "parameters": {
        "type": "object",
        "properties": {
          "path": {
            "type": "string",
            "description": "Path dokumen di /home/AntiGPT."
          },
          "start_page": {
            "type": "number",
            "description": "Opsional (PDF): halaman awal (default 1)."
          },
          "end_page": {
            "type": "number",
            "description": "Opsional (PDF): halaman akhir (0 = sampai akhir)."
          },
          "max_chars": {
            "type": "number",
            "description": "Kuota karakter langsung sebelum sisanya disimpan ke file Spillover (default 10000, maks 30000)."
          }
        },
        "required": [
          "path"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "search_knowledge",
      "description": "Pencarian SEMANTIK (RAG pgvector) atas dokumen upload user, pengetahuan tersimpan ('save_knowledge'), dan arsip percakapan masa lalu berdasarkan makna.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Pertanyaan atau topik yang dicari secara semantik."
          },
          "source": {
            "type": "string",
            "description": "Filter sumber opsional: 'upload', 'chat', 'note', atau kosong untuk semua."
          },
          "limit": {
            "type": "number",
            "description": "Jumlah hasil maksimal (default 6, maks 20)."
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "save_knowledge",
      "description": "Menyimpan informasi penting, dokumentasi API, atau rangkuman riset ke database memori semantik (RAG pgvector) lintas topik.",
      "parameters": {
        "type": "object",
        "properties": {
          "title": {
            "type": "string",
            "description": "Judul pengetahuan."
          },
          "content": {
            "type": "string",
            "description": "Isi lengkap catatan yang diindeks."
          }
        },
        "required": [
          "title",
          "content"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "record_decision",
      "description": "Mencatat keputusan/pilihan user ke .memory/decisions.md (alias khusus untuk tool 'memory' target='decisions').",
      "parameters": {
        "type": "object",
        "properties": {
          "decision": {
            "type": "string",
            "description": "Inti keputusan user."
          },
          "category": {
            "type": "string",
            "description": "Kategori keputusan."
          },
          "supersedes": {
            "type": "number",
            "description": "Opsional. Nomor #ID keputusan lama yang digantikan."
          }
        },
        "required": [
          "decision"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "forget_decision",
      "description": "Mencabut keputusan lama berdasarkan nomor #ID di .memory/decisions.md.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "number",
            "description": "Nomor #ID keputusan yang dicabut."
          },
          "reason": {
            "type": "string",
            "description": "Alasan pencabutan opsional."
          }
        },
        "required": [
          "id"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "update_project_context",
      "description": "Memperbarui ringkasan status proyek terkini di .memory/project_context.md.",
      "parameters": {
        "type": "object",
        "properties": {
          "summary": {
            "type": "string",
            "description": "Ringkasan 1-3 kalimat status proyek."
          },
          "active_files": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "description": "Daftar file aktif."
          },
          "active_services": {
            "type": "string",
            "description": "Layanan/port yang sedang berjalan."
          },
          "status": {
            "type": "string",
            "description": "Fase proyek saat ini."
          }
        },
        "required": [
          "summary"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "search_raw_memory",
      "description": "Mencari kata kunci persis pada arsip obrolan mentah masa lalu di .memory/raw/.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Kata kunci pencarian arsip chat."
          },
          "limit": {
            "type": "number",
            "description": "Batas hasil (default: 5, maks: 20)."
          }
        },
        "required": [
          "query"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "save_skill",
      "description": "Menyimpan SOP teknis, resep coding, atau workflow yang terbukti berhasil ke pustaka skill /home/AntiGPT/skills/.",
      "parameters": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string",
            "description": "Nama unik skill dalam snake_case."
          },
          "description": {
            "type": "string",
            "description": "Deskripsi singkat kapan skill ini dipakai."
          },
          "content": {
            "type": "string",
            "description": "Panduan lengkap dalam format Markdown."
          }
        },
        "required": [
          "name",
          "description",
          "content"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "skills_hub",
      "description": "Mencari, mengaudit keamanan (anti-prompt-injection), meng-install, atau menghapus SKILL.md eksternal dari GitHub ke /home/AntiGPT/skills/.",
      "parameters": {
        "type": "object",
        "properties": {
          "action": {
            "type": "string",
            "enum": [
              "search",
              "install",
              "audit",
              "remove"
            ],
            "description": "Operasi Skills Hub."
          },
          "query": {
            "type": "string",
            "description": "Kata kunci untuk 'search'."
          },
          "source": {
            "type": "string",
            "description": "Repo/path atau URL HTTPS SKILL.md untuk 'install'."
          },
          "name": {
            "type": "string",
            "description": "Nama lokal skill."
          },
          "content": {
            "type": "string",
            "description": "Teks mentah SKILL.md untuk 'audit'."
          }
        },
        "required": [
          "action"
        ]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "sequentialthinking",
      "description": "Bernalar mendalam secara bertahap (Chain-of-Thought terstruktur) untuk arsitektur atau debugging rumit.",
      "parameters": {
        "type": "object",
        "properties": {
          "thought": {
            "type": "string"
          },
          "thoughtNumber": {
            "type": "number"
          },
          "totalThoughts": {
            "type": "number"
          },
          "nextThoughtNeeded": {
            "type": "boolean"
          },
          "isRevision": {
            "type": "boolean"
          },
          "revisesThought": {
            "type": "number"
          }
        },
        "required": [
          "thought",
          "thoughtNumber",
          "totalThoughts",
          "nextThoughtNeeded"
        ]
      }
    }
  }
];

const TOOL_DEFINITIONS = [...CORE_TOOL_DEFINITIONS, ...DEFERRED_TOOL_DEFINITIONS];
const DEFERRED_BUILTIN_TOOL_NAMES = new Set(DEFERRED_TOOL_DEFINITIONS.map((d) => d.function.name));

// Sesi -> Set nama tool builtin deferred yang telah diaktifkan (append-only selama sesi hidup agar prompt-cache stabil)
const activatedBuiltinBySession = new Map();

function isDeferSpecialistToolsEnabled() {
  return String(process.env.DEFER_SPECIALIST_TOOLS || "on").trim().toLowerCase() !== "off";
}

function activateBuiltinToolsForSession(sessionId, toolNames = []) {
  const sid = String(sessionId || "default");
  if (!activatedBuiltinBySession.has(sid)) {
    activatedBuiltinBySession.set(sid, new Set());
  }
  const set = activatedBuiltinBySession.get(sid);
  for (const raw of toolNames) {
    const name = String(raw || "").trim();
    if (name && DEFERRED_BUILTIN_TOOL_NAMES.has(name)) {
      set.add(name);
    }
  }
  return Array.from(set);
}

function clearActivatedBuiltinToolsForSession(sessionId) {
  if (!sessionId) {
    activatedBuiltinBySession.clear();
    return;
  }
  activatedBuiltinBySession.delete(String(sessionId));
}

function getActiveBuiltinToolDefinitions(sessionId = null) {
  if (!isDeferSpecialistToolsEnabled()) {
    return TOOL_DEFINITIONS;
  }
  if (!sessionId) {
    return CORE_TOOL_DEFINITIONS;
  }
  const activeSet = activatedBuiltinBySession.get(String(sessionId));
  if (!activeSet || activeSet.size === 0) {
    return CORE_TOOL_DEFINITIONS;
  }
  const extra = DEFERRED_TOOL_DEFINITIONS.filter((d) => activeSet.has(d.function.name));
  return extra.length > 0 ? [...CORE_TOOL_DEFINITIONS, ...extra] : CORE_TOOL_DEFINITIONS;
}

const KEYWORD_ACTIVATION_RULES = [
  {
    re: /\b(pdf|docx|xlsx|xlsm|excel|pptx|powerpoint|csv|tsv|dokumen|invoice|kontrak|scan|ocr|vision|gambar|foto|poster|chart|diagram|infografis|uploads\/)\b/i,
    builtin: ["vision_analyze", "extract_document"]
  },
  {
    re: /\b(\brag\b|knowledge|pengetahuan|dokumen\s+lama|minggu\s+lalu|kemarin|arsip\s+chat|riwayat\s+obrolan|record_decision|keputusan)\b/i,
    builtin: [
      "search_knowledge",
      "save_knowledge",
      "search_raw_memory",
      "record_decision",
      "forget_decision",
      "update_project_context"
    ]
  },
  {
    re: /\b(save_skill|skills_hub|install\s+skill|\blearn\b|ingat\s+cara\s+ini|system_info|kondisi\s+vps|cek\s+(?:ram|cpu|disk))\b/i,
    builtin: ["save_skill", "skills_hub", "system_info"]
  },
  {
    re: /\b(arsitektur|desain\s+sistem|analisis\s+mendalam|sequential|reasoning\s+bertahap|run_code|sandbox\s+python|sandbox\s+js)\b/i,
    builtin: ["sequentialthinking", "run_code"]
  }
];

function autoActivateDeferredToolsForText(sessionId, text) {
  const raw = String(text || "").trim();
  if (!sessionId || !raw) return { builtin: [], mcpServers: [] };

  const builtinSet = new Set();
  for (const rule of KEYWORD_ACTIVATION_RULES) {
    if (rule.re.test(raw)) {
      for (const b of rule.builtin || []) builtinSet.add(b);
    }
  }

  const builtin = Array.from(builtinSet);
  if (builtin.length > 0) {
    activateBuiltinToolsForSession(sessionId, builtin);
  }
  return { builtin, mcpServers: [] };
}

module.exports = {
  TOOL_DEFINITIONS,
  CORE_TOOL_DEFINITIONS,
  DEFERRED_TOOL_DEFINITIONS,
  DEFERRED_BUILTIN_TOOL_NAMES,
  getActiveBuiltinToolDefinitions,
  activateBuiltinToolsForSession,
  clearActivatedBuiltinToolsForSession,
  autoActivateDeferredToolsForText
};
