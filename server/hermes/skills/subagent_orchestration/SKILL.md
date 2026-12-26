---
name: subagent_orchestration
description: Panduan orkestrasi Subagent v3, background swarm, kontrol hidup (list_agents/send_message/wait_agent/interrupt_agent), SwarmBoard, verify_command, & Git Worktree terisolasi.
---

# Panduan Keahlian: Orkestrasi Subagent v3 & SwarmBoard

Gunakan skill ini untuk tugas besar, paralel, atau multi-langkah agar jendela konteks obrolan utama tetap bersih dan hemat token.

## Tool Orkestrasi Subagent v3
- `delegate_task`:
  - `role`: `"planner"`, `"coder"`, `"reviewer"`, `"researcher"`, `"tester"`, `"general"`, atau peran kustom.
  - `task`: Instruksi tugas spesifik & mandiri.
  - `background`: Set `true` untuk meluncurkan di latar belakang (non-blocking) agar kamu bisa lanjut bekerja atau meluncurkan subagent lain.
  - `verify_command`: Perintah verifikasi otomatis (mis. `npm test` / `pytest`) yang wajib hijau sebelum subagent dianggap selesai.
  - `resume_id`: ID subagent sebelumnya (`sub_xxxxxx`) untuk revisi tanpa mengulang konteks dari nol.
  - `use_worktree`: Set `true` bila beberapa coder mengedit repo yang sama agar bekerja di `/home/AntiGPT/.worktrees/<id>`.
- `delegate_parallel_tasks`: menjalankan beberapa subagent secara paralel bersamaan (mendukung `background: true`, `use_worktree: true`, `verify_command`).
- **Kontrol Hidup Subagent Background:**
  - `list_agents`: lihat slot aktif, status, dan progres setiap subagent.
  - `send_message`: kirim arahan tambahan mid-turn (`<direct-message>`) atau bangunkan subagent idle.
  - `wait_agent`: tunggu subagent selesai (`mode: "any"` atau `"all"`).
  - `interrupt_agent`: hentikan satu subagent tertentu tanpa mengganggu yang lain.
- **Live Swarm Message Bus:**
  - `swarm_post` & `swarm_read`: berbagi kontrak API, keputusan, atau blocker antar-subagent secara real-time (`<swarm-updates>`).
- `manage_worktree`: `list`, `diff`, `merge`, dan `cleanup` untuk Git Worktree subagent.

## Konvensi Folder Kerja
- Simpan proyek dan file hasil akhir yang perlu dilihat/diunduh user di `/home/AntiGPT/project/`.
- Di jawaban akhir Lead Agent, sertakan tautan Markdown relatif `[nama_file.ext](nama_file.ext)` atau `![Judul](gambar.png)`.
