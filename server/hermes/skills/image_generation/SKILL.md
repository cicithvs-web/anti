---
name: image_generation
description: Panduan pembuatan gambar visual, poster, grafik data, diagram sistem, dan menampilkannya langsung di chat AntiGPT.
---

# Panduan Keahlian: Pembuatan Gambar & Visual (PIL, Matplotlib, SVG)

Skill ini digunakan setiap kali user meminta dibuatkan gambar, ilustrasi, poster, banner, diagram arsitektur, chart data, atau visualisasi statistik.

## Alur Kerja Wajib (2 Langkah)
1. **Langkah 1: Hasilkan & Verifikasi File Gambar di `./project/`**
   - Tulis dan jalankan script generator (`PIL`/`Pillow`, `matplotlib`, `seaborn`, atau SVG) di dalam sandbox.
   - Simpan output file gambar di `/home/AntiGPT/project/<nama_file>.png` (atau `.jpg`, `.webp`, `.svg`).
   - Panggil `vision_analyze({ path: "project/<nama_file>.png" })` untuk memastikan tidak ada teks terpotong, tumpang tindih, atau kontras rusak.

2. **Langkah 2: Tampilkan di Jawaban Akhir dengan Markdown Relatif**
   - Tampilkan langsung di jawaban memakai Markdown relatif: `![Deskripsi gambar](<nama_file>.png)`.
   - Untuk beberapa gambar berurutan dalam grid 2 kolom rapi, tulis `![Gambar 1](a.png)` dan `![Gambar 2](b.png)` dalam satu paragraf tanpa baris kosong pemisah.
   - Jangan gunakan path absolut atau `file://` pada teks jawaban akhir ke user.

## Tips Visualisasi Data & Grafik
- Gunakan `matplotlib.pyplot` / `seaborn` resolusi tajam (`figsize=(10, 6), dpi=220`, `bbox_inches='tight'`).
- Untuk poster/kartu Pillow, gunakan kanvas minimal `1080x1080` atau `1200x800` dan font yang jelas terbaca.
