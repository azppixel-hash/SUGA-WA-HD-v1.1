# Suga WA HD

Aplikasi Android (Kotlin + Jetpack Compose) + backend lokal Node.js/Baileys (dari `SugaWAHD-Starter`).

- **Chat** seperti WA Web: daftar chat, bubble, kirim teks, notifikasi pesan masuk.
- **Foto & video kualitas asli**: dikirim sebagai pesan media (tampil/diputar di chat, seperti WA Web), file diteruskan tanpa di-encode ulang oleh app/backend. File lain dikirim sebagai dokumen.
- **Status HD**: unggah video dengan pilihan penerima per unggahan; daftar status kontak yang diterima sesi tertaut dapat dilihat. Bagian Privasi Status membaca kategori privasi akun WhatsApp dari sesi tertaut dan dapat mengubah kategori melalui Baileys.
- **4 tab ala ViewPager** (swipe kiri/kanan) dengan pil indikator yang mengikuti jari + melebar saat swipe.
- **Panggilan**: tidak ditangani app. Panggilan masuk (suara/video) → langsung membuka WhatsApp asli bila app di layar, atau notifikasi layar-penuh/heads-up "ketuk untuk menjawab di WhatsApp" bila app di latar. Tombol telepon/video di chat juga membuka WhatsApp.

## 1. Backend (Termux)
```bash
pkg update && pkg upgrade && pkg install nodejs-lts
cd backend
cp .env.example .env && nano .env     # isi API_KEY panjang & acak (STATUS_JIDS opsional sebagai fallback)
npm install
npm start
```
Backend hanya bind `127.0.0.1`. Jangan dibuka ke internet.

## 2. Build APK
- **Android Studio**: buka folder `android/`, tunggu Gradle sync, `Build > Build APK(s)`.
- **GitHub Actions**: push repo ini, jalankan workflow *Build APK*, unduh artifact `app-debug.apk`.
- **CLI** (butuh JDK 17 + Android SDK + Gradle 8.9): `cd android && gradle assembleDebug`

## 3. Pakai
1. Buka app → tab **Setelan** → isi URL (`http://127.0.0.1:8787`) & API key sama dengan `.env` → Simpan.
2. Tab **Tautkan** → masukkan nomor → *Minta kode pairing* → masukkan kode di WhatsApp › Perangkat tertaut › Tautkan dengan nomor telepon. (QR tidak bisa dipindai dari layar HP yang sama; pakai kode pairing.)
3. Izinkan notifikasi. Matikan penghematan baterai untuk Termux & app ini agar backend/SSE tidak dimatikan sistem.

## Perubahan dari starter
- Perbaikan bug: regex pairing code di `server.js` asli (`\\D`, `\\d`) salah, sehingga nomor selalu ditolak.
- Endpoint baru: `/api/events` (SSE), `/api/chats`, `/api/chats/:jid/messages|text|file|read`, `/api/media/:jid/:id`, `/api/contacts`, `/api/statuses`, `/api/statuses/:jid/:id/media`.
- Batas upload dinaikkan (`MAX_UPLOAD_MB`, default 2000) dan upload file tidak lagi dibatasi tipe video.
- Backend meneruskan event panggilan tetapi **tidak menolak/menjawab** panggilan.

## Privasi Status akun WhatsApp
- `GET /api/privacy/status` memanggil `sock.fetchPrivacySettings(true)` dan mengembalikan kategori `status` dari akun tertaut.
- `POST /api/privacy/status` menerima `all`, `contacts`, `contact_blacklist`, atau `none`, menjalankan `sock.updateStatusPrivacy(value)`, lalu membaca ulang untuk memastikan nilai yang dikembalikan cocok.
- API Baileys yang dipakai tidak mengekspos daftar JID kontak yang dikecualikan/dipilih khusus untuk kategori Status. Karena itu daftar nama pengecualian tetap harus dikelola di WhatsApp resmi. Pilihan penerima pada saat unggah SugaWAHD (`statusJidList`) tetap merupakan pilihan per unggahan dan tidak boleh dianggap sebagai salinan daftar pengecualian akun.

## Catatan jujur
- Baileys tidak resmi; bisa melanggar ketentuan WhatsApp & akun bisa dibatasi. Pakai akun uji.
- "Tanpa kompresi" dijamin di sisi app/backend (tidak ada re-encode). WhatsApp tetap dapat memproses media di sisinya, dan video sebaiknya MP4 (H.264/AAC) agar bisa diputar penerima.
- Daftar kontak berasal dari kontak yang telah disinkronkan oleh sesi Baileys. Status hanya dapat dilihat jika event status diterima backend saat sesi aktif; status lama yang tidak pernah diterima tidak bisa diminta ulang dari sini. Media status yang sudah tidak tersedia di WhatsApp dapat gagal diunduh.
- Android 10+ membatasi app latar membuka activity, jadi saat app tidak di layar peralihan ke WhatsApp lewat notifikasi (ketuk), bukan otomatis.
- Kode Android ditulis tanpa bisa dikompilasi di lingkungan ini; kemungkinan ada kesalahan kecil saat build pertama.

- Ikon Android memakai logo percakapan datar dan monogram S.HD.
# SUGA-WA-HD-v1.1
