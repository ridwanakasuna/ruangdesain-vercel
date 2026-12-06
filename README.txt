RUANG DESAIN — PAKET VERCEL

Isi paket:
- index.html dan cloud-client.js: aplikasi web
- api/index.js: Vercel Function untuk API
- cloud-setup.html: halaman pemindahan data awal
- package.json: dependensi @vercel/blob

PENTING:
1. Buat proyek Vercel dari folder ini (Root Directory harus folder utama paket).
2. Di proyek Vercel buka Storage > Create Database > Blob.
3. Pilih akses Private, buat store, lalu hubungkan ke proyek ini. Vercel akan menyediakan BLOB_READ_WRITE_TOKEN.
4. Di Settings > Environment Variables, tambahkan BOOTSTRAP_KEY dengan nilai acak yang panjang. Jangan bagikan nilainya.
5. Deploy / redeploy setelah Storage dan variabel lingkungan tersedia.
6. Buka /cloud-setup.html pada domain Vercel.
7. Pilih file backup JSON dari aplikasi lokal, masukkan BOOTSTRAP_KEY yang sama, lalu jalankan setup.
8. Setelah setup berhasil, masuk melalui halaman utama menggunakan akun yang dipindahkan.

KEAMANAN:
- File backup memuat data aplikasi dan password akun untuk proses hashing satu kali. Simpan secara privat dan hapus setelah migrasi berhasil.
- Password akun disimpan sebagai hash scrypt di server.
- Jangan mengirim BOOTSTRAP_KEY, BLOB_READ_WRITE_TOKEN, atau file backup ke orang lain.
- Buat backup data secara berkala.

CATATAN:
- Paket ini menggunakan Vercel Functions dan Vercel Blob Private Storage, bukan Netlify.
- Jika aplikasi menyimpan foto pesanan sebagai data lokal/base64, ukuran payload dapat memengaruhi batas fungsi dan penyimpanan.
- Sistem revision mendeteksi perubahan data yang tidak sinkron, tetapi bukan transaksi database penuh untuk dua penyimpanan bersamaan.
SESI BROWSER:
- Login cloud dibagikan pada seluruh tab dengan origin/domain yang sama.
- Satu browser profile hanya boleh memiliki satu akun aktif; logout pada satu tab mengeluarkan semua tab.
- Token sesi berlaku 30 hari dan diperbarui otomatis saat hampir kedaluwarsa; sesi berakhir saat logout atau validitas habis.
- Domain berbeda mempunyai penyimpanan browser terpisah; gunakan domain yang sama pada semua tab.
