require('dotenv').config();

const express = require('express');
const multer = require('multer');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const API_KEY = process.env.API_KEY || '';
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 2000);
const AUTH_DIR = path.join(__dirname, 'auth_info');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const STORE_FILE = path.join(__dirname, 'store.json');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

if (!API_KEY || API_KEY === 'GANTI_DENGAN_KUNCI_ACAK_PANJANG') {
  console.error('[CONFIG] Isi API_KEY di file .env terlebih dahulu.');
  process.exit(1);
}

let sock = null;
let lib = null;
let connectionState = 'starting';
let latestQr = null;
let pairingCode = null;
let pairingRequested = false;
let lastPairingRequestAt = 0;
let lastError = null;
let isSending = false;

const logger = pino({ level: 'silent' });

// ---------- Store ringan (chat & pesan) ----------
const chats = new Map();     // jid -> {jid,name,lastText,lastTs,unread}
const messages = new Map();  // jid -> [simplified]
const raws = new Map();      // "jid|id" -> raw message (untuk unduh media)
const contacts = new Map();  // jid -> {jid,name}
const statuses = new Map();  // status key -> metadata
const MAX_PER_CHAT = 300;
const MAX_RAWS = 400;

function loadStore() {
  try {
    const j = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    for (const c of j.chats || []) chats.set(c.jid, c);
    for (const [jid, list] of Object.entries(j.messages || {})) messages.set(jid, list);
  } catch { /* store belum ada */ }
}
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(STORE_FILE, JSON.stringify({
        chats: [...chats.values()],
        messages: Object.fromEntries(messages)
      }));
    } catch (e) { console.error('[STORE]', e.message); }
  }, 3000);
}
loadStore();

const toNum = (v) => {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v.toNumber === 'function') return v.toNumber();
  return Number(v) || 0;
};

function simplify(m) {
  const root = m?.message;
  if (!root || !m.key?.remoteJid) return null;
  const msg = root.ephemeralMessage?.message || root.viewOnceMessage?.message || root.viewOnceMessageV2?.message || root;
  const base = {
    id: m.key.id,
    jid: m.key.remoteJid,
    fromMe: Boolean(m.key.fromMe),
    ts: toNum(m.messageTimestamp) || Math.floor(Date.now() / 1000),
    sender: m.pushName || '',
    text: '', type: 'text', fileName: '', mimetype: '', size: 0
  };
  if (msg.conversation) return { ...base, text: msg.conversation };
  if (msg.extendedTextMessage) return { ...base, text: msg.extendedTextMessage.text || '' };
  if (msg.imageMessage) return { ...base, type: 'image', text: msg.imageMessage.caption || '', mimetype: msg.imageMessage.mimetype || '', size: toNum(msg.imageMessage.fileLength) };
  if (msg.videoMessage) return { ...base, type: 'video', text: msg.videoMessage.caption || '', mimetype: msg.videoMessage.mimetype || '', size: toNum(msg.videoMessage.fileLength) };
  if (msg.documentMessage) return { ...base, type: 'document', text: msg.documentMessage.caption || '', fileName: msg.documentMessage.fileName || 'dokumen', mimetype: msg.documentMessage.mimetype || '', size: toNum(msg.documentMessage.fileLength) };
  if (msg.audioMessage) return { ...base, type: 'audio', mimetype: msg.audioMessage.mimetype || '', size: toNum(msg.audioMessage.fileLength) };
  if (msg.stickerMessage) return { ...base, type: 'sticker', text: 'Stiker' };
  return null; // protokol/reaksi/dll tidak ditampilkan
}

function preview(s) {
  const label = { image: 'Foto', video: 'Video', document: 'Dokumen', audio: 'Audio', sticker: 'Stiker' }[s.type];
  if (!label) return s.text;
  const name = s.type === 'document' && s.fileName ? ` ${s.fileName}` : '';
  return `[${label}]${name}${s.text ? ' ' + s.text : ''}`;
}

const chatView = (c) => ({
  jid: c.jid,
  name: c.name || c.jid.split('@')[0],
  lastText: c.lastText || '',
  lastTs: c.lastTs || 0,
  unread: c.unread || 0
});

function ingest(m, notify) {
  const s = simplify(m);
  if (!s) return;
  if (s.jid === 'status@broadcast' || s.jid.endsWith('@broadcast') || s.jid.endsWith('@newsletter')) return;

  const list = messages.get(s.jid) || [];
  if (list.some((x) => x.id === s.id)) return;
  list.push(s);
  list.sort((a, b) => a.ts - b.ts);
  if (list.length > MAX_PER_CHAT) list.splice(0, list.length - MAX_PER_CHAT);
  messages.set(s.jid, list);

  if (['image', 'video', 'document', 'audio'].includes(s.type)) {
    raws.set(`${s.jid}|${s.id}`, m);
    if (raws.size > MAX_RAWS) raws.delete(raws.keys().next().value);
  }

  const c = chats.get(s.jid) || { jid: s.jid, name: '', unread: 0 };
  const isGroup = s.jid.endsWith('@g.us');
  if (!c.name && !isGroup && !s.fromMe && s.sender) c.name = s.sender;
  if (!c.name && isGroup && sock?.groupMetadata) {
    sock.groupMetadata(s.jid).then((g) => {
      const cc = chats.get(s.jid);
      if (cc && g?.subject) { cc.name = g.subject; scheduleSave(); }
    }).catch(() => {});
  }
  if (s.ts >= (c.lastTs || 0)) { c.lastText = preview(s); c.lastTs = s.ts; }
  if (!s.fromMe && notify) c.unread = (c.unread || 0) + 1;
  chats.set(s.jid, c);
  scheduleSave();

  if (notify) broadcast({ type: 'message', message: s, chat: chatView(c) });
}

// ---------- SSE ----------
const sseClients = new Set();
function broadcast(obj) {
  const data = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of sseClients) { try { res.write(data); } catch { /* klien putus */ } }
}

// ---------- Upload ----------
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').replace(/[^.\w]/g, '').slice(0, 10);
    cb(null, `${Date.now()}-${crypto.randomBytes(5).toString('hex')}${ext}`);
  }
});
const limits = { fileSize: MAX_UPLOAD_MB * 1024 * 1024 };
const uploadVideo = multer({
  storage, limits,
  fileFilter: (_req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('video/')) return cb(null, true);
    cb(new Error('File harus bertipe video.'));
  }
});
const uploadAny = multer({ storage, limits });

const MIME = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.txt': 'text/plain'
};
const guessMime = (name) => MIME[path.extname(name || '').toLowerCase()] || 'application/octet-stream';
const fixName = (n) => {
  const s = String(n || '').replace(/[\\/\0]/g, '_').trim();
  // multer membaca originalname sebagai latin1; kembalikan ke UTF-8 bila perlu
  try { const u = Buffer.from(s, 'latin1').toString('utf8'); return u.includes('\uFFFD') ? s : u; } catch { return s; }
};

function normalizeJid(raw) {
  const s = String(raw || '').trim();
  if (/^\d{6,20}$/.test(s)) return `${s}@s.whatsapp.net`;
  if (/^[\w.\-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(s)) return s;
  return null;
}

function requireApiKey(req, res, next) {
  const supplied = req.header('x-api-key') || '';
  const a = Buffer.from(supplied);
  const b = Buffer.from(API_KEY);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ ok: false, error: 'API key tidak valid.' });
  }
  next();
}

const ready = () => connectionState === 'connected' && sock;

// ---------- WhatsApp ----------
async function loadBaileys() {
  if (lib) return lib;
  // import() dinamis agar jalan di versi CJS maupun ESM-only
  const mod = await import('@whiskeysockets/baileys');
  const ns = mod.default && typeof mod.default === 'object' ? mod.default : mod;
  lib = {
    makeWASocket: typeof mod.default === 'function' ? mod.default : (ns.default || ns.makeWASocket),
    useMultiFileAuthState: ns.useMultiFileAuthState || mod.useMultiFileAuthState,
    DisconnectReason: ns.DisconnectReason || mod.DisconnectReason,
    downloadMediaMessage: ns.downloadMediaMessage || mod.downloadMediaMessage
  };
  return lib;
}

async function startWhatsApp() {
  const { makeWASocket, useMultiFileAuthState, DisconnectReason } = await loadBaileys();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['Suga WA HD', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', ({ messages: msgs, type }) => {
    for (const m of msgs) {
      if (m.key?.remoteJid === 'status@broadcast' && m.key?.participant) {
        const jid = m.key.participant;
        const id = m.key.id || `${jid}-${toNum(m.messageTimestamp)}`;
        const simplified = simplify({ ...m, key: { ...m.key, remoteJid: jid } });
        if (simplified) {
          const key = `${jid}|${id}`;
          statuses.set(key, { ...simplified, jid, id, sender: m.pushName || contacts.get(jid)?.name || jid.split('@')[0] });
          raws.set(key, m);
          while (statuses.size > 300) {
            const oldest = statuses.keys().next().value;
            statuses.delete(oldest);
            raws.delete(oldest);
          }
        }
      } else ingest(m, type === 'notify');
    }
  });

  const setNames = (list) => {
    for (const c of list || []) {
      const name = c.name || c.notify || c.verifiedName;
      if (!c.id) continue;
      const contact = { jid: c.id, name: name || c.id.split('@')[0] };
      contacts.set(c.id, contact);
      const ch = chats.get(c.id);
      if (ch && name) { ch.name = name; scheduleSave(); }
    }
  };
  sock.ev.on('contacts.upsert', setNames);
  sock.ev.on('contacts.update', setNames);

  // Panggilan: hanya diteruskan ke aplikasi. Backend TIDAK menolak/menjawab panggilan,
  // jadi panggilan tetap berdering di WhatsApp asli.
  sock.ev.on('call', (calls) => {
    for (const c of calls || []) {
      broadcast({
        type: 'call',
        id: c.id,
        from: c.from || c.chatId,
        isVideo: Boolean(c.isVideo),
        isGroup: Boolean(c.isGroup),
        status: c.status
      });
    }
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update;

    if (qr && !pairingRequested) {
      latestQr = qr;
      connectionState = 'qr';
      broadcast({ type: 'connection', connection: connectionState });
      console.log('[WA] QR tersedia.');
    }

    if (connection === 'open') {
      connectionState = 'connected';
      latestQr = null;
      pairingCode = null;
      pairingRequested = false;
      lastError = null;
      broadcast({ type: 'connection', connection: connectionState });
      console.log('[WA] WhatsApp terhubung.');
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      connectionState = loggedOut ? 'logged_out' : 'reconnecting';
      pairingCode = null;
      pairingRequested = false;
      lastError = lastDisconnect?.error?.message || 'Koneksi terputus';
      broadcast({ type: 'connection', connection: connectionState });
      console.log(`[WA] Koneksi ditutup (${statusCode || 'unknown'}).`);

      if (!loggedOut) {
        setTimeout(() => startWhatsApp().catch((err) => {
          lastError = err.message;
          console.error('[WA] Gagal menyambung ulang:', err.message);
        }), 2500);
      }
    }
  });
}

// ---------- API ----------
app.use(express.json());

app.get('/api/status', requireApiKey, (_req, res) => {
  res.json({
    ok: true,
    connection: connectionState,
    connected: connectionState === 'connected',
    hasQr: Boolean(latestQr),
    loginMethod: pairingRequested ? 'pairing_code' : 'qr',
    hasPairingCode: Boolean(pairingCode),
    sending: isSending,
    lastError
  });
});

app.get('/api/events', requireApiKey, (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ type: 'connection', connection: connectionState })}\n\n`);
  sseClients.add(res);
  const t = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, 20000);
  req.on('close', () => { clearInterval(t); sseClients.delete(res); });
});

app.get('/api/qr', requireApiKey, (_req, res) => {
  if (connectionState === 'connected') return res.json({ ok: true, connected: true, qr: null });
  if (!latestQr) {
    return res.status(202).json({
      ok: false, connection: connectionState,
      message: 'QR belum tersedia. Tunggu beberapa detik lalu coba lagi.'
    });
  }
  res.json({ ok: true, connected: false, qr: latestQr });
});

// Login dengan nomor telepon + pairing code (cocok bila WhatsApp ada di HP yang sama).
app.post('/api/pairing-code', requireApiKey, async (req, res) => {
  const phoneNumber = String(req.body?.phoneNumber || '').replace(/\D/g, '');

  if (!/^\d{8,15}$/.test(phoneNumber)) {
    return res.status(400).json({
      ok: false,
      error: 'Nomor tidak valid. Gunakan format internasional tanpa +, contoh 6281234567890.'
    });
  }
  if (connectionState === 'connected') {
    return res.status(409).json({ ok: false, error: 'WhatsApp sudah terhubung.' });
  }
  if (!sock || typeof sock.requestPairingCode !== 'function') {
    return res.status(503).json({ ok: false, error: 'Koneksi WhatsApp belum siap. Coba lagi sebentar.' });
  }

  const now = Date.now();
  const remainingMs = 60_000 - (now - lastPairingRequestAt);
  if (remainingMs > 0) {
    return res.status(429).json({ ok: false, error: `Tunggu ${Math.ceil(remainingMs / 1000)} detik sebelum meminta kode baru.` });
  }

  try {
    lastPairingRequestAt = now;
    pairingRequested = true;
    latestQr = null;
    const code = await sock.requestPairingCode(phoneNumber);
    pairingCode = code;
    connectionState = 'pairing';
    return res.json({
      ok: true, connected: false, pairingCode: code,
      message: 'Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon, lalu masukkan kode ini.'
    });
  } catch (err) {
    pairingRequested = false;
    pairingCode = null;
    lastError = err?.message || 'Gagal meminta pairing code.';
    return res.status(500).json({ ok: false, error: lastError });
  }
});

app.get('/api/chats', requireApiKey, (_req, res) => {
  const list = [...chats.values()].map(chatView).sort((a, b) => b.lastTs - a.lastTs);
  res.json({ ok: true, chats: list });
});

app.get('/api/chats/:jid/messages', requireApiKey, (req, res) => {
  const jid = normalizeJid(req.params.jid);
  if (!jid) return res.status(400).json({ ok: false, error: 'JID tidak valid.' });
  const limit = Math.min(Number(req.query.limit) || 100, MAX_PER_CHAT);
  res.json({ ok: true, messages: (messages.get(jid) || []).slice(-limit) });
});

app.post('/api/chats/:jid/read', requireApiKey, (req, res) => {
  const jid = normalizeJid(req.params.jid);
  const c = jid && chats.get(jid);
  if (c) { c.unread = 0; scheduleSave(); }
  res.json({ ok: true });
});

app.post('/api/chats/:jid/text', requireApiKey, async (req, res) => {
  try {
    const jid = normalizeJid(req.params.jid);
    const text = String(req.body?.text || '').slice(0, 20000);
    if (!jid) return res.status(400).json({ ok: false, error: 'JID tidak valid.' });
    if (!text.trim()) return res.status(400).json({ ok: false, error: 'Pesan kosong.' });
    if (!ready()) return res.status(409).json({ ok: false, error: 'WhatsApp belum terhubung.' });
    const sent = await sock.sendMessage(jid, { text });
    ingest(sent, false);
    res.json({ ok: true, message: simplify(sent) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Gagal mengirim pesan.' });
  }
});

// Kirim file dari chat.
// asMedia=true: foto/video dikirim sebagai pesan media (tampil & bisa diputar di chat, seperti WA Web);
// file diteruskan apa adanya, backend tidak meng-encode ulang. Selain itu dikirim sebagai dokumen.
app.post('/api/chats/:jid/file', requireApiKey, uploadAny.single('file'), async (req, res) => {
  const filePath = req.file?.path;
  try {
    const jid = normalizeJid(req.params.jid);
    if (!jid) return res.status(400).json({ ok: false, error: 'JID tidak valid.' });
    if (!filePath) return res.status(400).json({ ok: false, error: 'File belum dipilih.' });
    if (!ready()) return res.status(409).json({ ok: false, error: 'WhatsApp belum terhubung.' });

    const fileName = fixName(req.body.fileName || req.file.originalname) || 'file';
    const mimetype = req.file.mimetype && req.file.mimetype !== 'application/octet-stream'
      ? req.file.mimetype : guessMime(fileName);
    const caption = String(req.body.caption || '').slice(0, 700);
    const asMedia = req.body.asMedia === 'true';
    let content;
    if (asMedia && mimetype.startsWith('video/')) content = { video: { url: filePath }, mimetype, caption };
    else if (asMedia && mimetype.startsWith('image/')) content = { image: { url: filePath }, mimetype, caption };
    else content = { document: { url: filePath }, mimetype, fileName, caption };

    const sent = await sock.sendMessage(jid, content);
    ingest(sent, false);
    res.json({ ok: true, message: simplify(sent), bytes: req.file.size });
  } catch (err) {
    console.error('[FILE]', err);
    res.status(500).json({ ok: false, error: err.message || 'Gagal mengirim file.' });
  } finally {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
});

app.get('/api/media/:jid/:id', requireApiKey, async (req, res) => {
  const raw = raws.get(`${req.params.jid}|${req.params.id}`);
  if (!raw || !ready()) {
    return res.status(404).json({ ok: false, error: 'Media tidak tersedia (hanya pesan sejak backend berjalan).' });
  }
  try {
    const { downloadMediaMessage } = await loadBaileys();
    const s = simplify(raw);
    const stream = await downloadMediaMessage(raw, 'stream', {}, {
      logger, reuploadRequest: sock.updateMediaMessage
    });
    res.set('Content-Type', s?.mimetype || 'application/octet-stream');
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Gagal mengunduh media.' });
  }
});

// Privasi Status akun WhatsApp (kategori resmi yang dilaporkan Baileys).
app.get('/api/privacy/status', requireApiKey, async (_req, res) => {
  if (!ready()) return res.status(409).json({ ok: false, error: 'WhatsApp belum terhubung.' });
  try {
    if (typeof sock.fetchPrivacySettings !== 'function') {
      return res.status(501).json({ ok: false, error: 'Versi Baileys ini tidak menyediakan pembacaan privasi.' });
    }
    const settings = await sock.fetchPrivacySettings(true);
    const value = settings?.status ?? null;
    res.json({ ok: true, category: 'status', value, source: 'whatsapp_account', supported: Boolean(value) });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message || 'Gagal membaca privasi Status WhatsApp.' });
  }
});

app.post('/api/privacy/status', requireApiKey, async (req, res) => {
  if (!ready()) return res.status(409).json({ ok: false, error: 'WhatsApp belum terhubung.' });
  const value = String(req.body?.value || '');
  const allowed = new Set(['all', 'contacts', 'contact_blacklist', 'none']);
  if (!allowed.has(value)) return res.status(400).json({ ok: false, error: 'Nilai privasi Status tidak valid.' });
  try {
    if (typeof sock.updateStatusPrivacy !== 'function' || typeof sock.fetchPrivacySettings !== 'function') {
      return res.status(501).json({ ok: false, error: 'Versi Baileys ini tidak mendukung pengaturan privasi Status.' });
    }
    await sock.updateStatusPrivacy(value);
    const settings = await sock.fetchPrivacySettings(true);
    const confirmed = settings?.status ?? null;
    if (confirmed !== value) {
      return res.status(502).json({ ok: false, error: 'WhatsApp belum mengonfirmasi perubahan privasi Status.', value: confirmed });
    }
    res.json({ ok: true, category: 'status', value: confirmed, source: 'whatsapp_account', confirmed: true });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message || 'Gagal mengubah privasi Status WhatsApp.' });
  }
});

// Daftar kontak yang diketahui dari sinkronisasi WhatsApp
app.get('/api/contacts', requireApiKey, (_req, res) => {
  const list = [...contacts.values()].filter(c => c.jid.endsWith('@s.whatsapp.net'))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ ok: true, contacts: list });
});

app.get('/api/statuses', requireApiKey, (_req, res) => {
  const list = [...statuses.values()].sort((a, b) => b.ts - a.ts);
  res.json({ ok: true, statuses: list });
});

app.get('/api/statuses/:jid/:id/media', requireApiKey, async (req, res) => {
  const raw = raws.get(`${req.params.jid}|${req.params.id}`);
  if (!raw) return res.status(404).json({ ok: false, error: 'Media status tidak tersedia.' });
  try {
    const buffer = await lib.downloadMediaMessage(raw, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
    const msg = raw.message?.imageMessage || raw.message?.videoMessage || {};
    res.setHeader('Content-Type', msg.mimetype || 'application/octet-stream');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Gagal mengambil media status.' });
  }
});

// Status (video HD)
app.post('/api/upload', requireApiKey, uploadVideo.single('video'), async (req, res) => {
  const filePath = req.file?.path;

  try {
    if (!filePath) return res.status(400).json({ ok: false, error: 'Video belum dipilih.' });
    if (!ready()) return res.status(409).json({ ok: false, error: 'WhatsApp belum terhubung.' });
    if (isSending) return res.status(429).json({ ok: false, error: 'Sedang ada proses upload lain.' });

    let requested = req.body.recipientJids;
    if (typeof requested === 'string') {
      try { requested = JSON.parse(requested); } catch { requested = null; }
    }
    if (!Array.isArray(requested)) requested = null;
    const recipients = (requested || (process.env.STATUS_JIDS || '').split(','))
      .map((j) => String(j).trim()).filter((j) => /^\d+@s\.whatsapp\.net$/.test(j));
    if (recipients.length === 0) {
      return res.status(400).json({ ok: false, error: 'Pilih minimal satu kontak penerima status dari aplikasi.' });
    }

    isSending = true;
    const caption = String(req.body.caption || '').slice(0, 700);

    await sock.sendMessage(
      'status@broadcast',
      { video: { url: filePath }, mimetype: req.file.mimetype || 'video/mp4', caption },
      { statusJidList: recipients }
    );

    res.json({
      ok: true,
      message: 'Permintaan pengiriman Status berhasil diteruskan ke WhatsApp.',
      filename: req.file.originalname,
      bytes: req.file.size
    });
  } catch (err) {
    console.error('[UPLOAD]', err);
    res.status(500).json({ ok: false, error: err.message || 'Upload gagal.' });
  } finally {
    isSending = false;
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
});

app.use((err, _req, res, _next) => {
  res.status(400).json({ ok: false, error: err.message || 'Permintaan tidak valid.' });
});

app.listen(PORT, HOST, () => {
  console.log(`[API] Suga WA HD berjalan di http://${HOST}:${PORT}`);
  startWhatsApp().catch((err) => {
    lastError = err.message;
    connectionState = 'error';
    console.error('[WA] Gagal memulai:', err);
  });
});
