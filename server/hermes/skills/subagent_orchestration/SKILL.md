---
name: subagent_orchestration
description: Panduan orkestrasi & pendelegasian tugas ke Subagent mandiri dengan peran dinamis dan Git Worktree terisolasi.
---

# Panduan Keahlian: Orkestrasi Subagent Mandiri

Skill ini digunakan ketika user memberikan tugas besar, kompleks, atau multi-langkah teknis beruntun. Sebagai Lead Agent, kamu dapat mendelegasikan sub-tugas ke Subagent agar jendela konteks chat utama tetap bersih dan hemat token.

## Tool Orkestrasi
- `delegate_task`:
  - `role`: `"coder"`, `"researcher"`, `"tester"`, `"general"`, atau peran kustom apa pun (mis. `"Security Auditor"`, `"Data Analyst"`).
  - `task`: Instruksi tugas spesifik & mandiri.
  - `resume_id`: ID subagent sebelumnya (`sub_xxxxxx`) bila ingin meminta revisi tanpa mengulang konteks dari nol.
  - `use_worktree`: Set `true` bila beberapa subagent mengedit repo yang sama agar bekerja di `/home/AntiGPT/.worktrees/<id>`.
- `delegate_parallel_tasks`: menjalankan 2–4 subagent secara paralel bersamaan.
- `manage_worktree`: `list`, `diff`, `merge` (auto-commit + merge ke repo utama + hapus worktree), dan `cleanup`.

## Konvensi Folder Kerja
- Simpan proyek dan file hasil akhir yang perlu dilihat/diunduh user di `/home/AntiGPT/project/`.
- Di jawaban akhir Lead Agent, sertakan tautan Markdown relatif `[nama_file.ext](nama_file.ext)` atau `![Judul](gambar.png)`.
