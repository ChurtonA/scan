/**
 * Marathon Runner Display System - Server
 * Real-time WebSocket server for QR scan → LED display pipeline
 */

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { parse } = require('csv-parse/sync');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// ─── Data directories ───────────────────────────────────────────────────────
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const PUBLIC_DIR = path.join(__dirname, 'public');

[DATA_DIR, UPLOADS_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// ─── In-memory stores ────────────────────────────────────────────────────────
let participants = {};   // { bibNumber: { bib, name, category, extra, qr } }
let qrIndex = {};        // { qrCodeContent: bibNumber } — secondary lookup by QR value
let settings = {
  displayDuration: 7,    // seconds
  eventName: 'MARATHON EVENT',
  eventSubtitle: '',
  bumperFile: null,
  bumperType: null,      // 'image' | 'video'
  activeBgFile: null,    // background saat scan aktif
  activeBgType: null,    // 'image' | 'video'
  scanCooldown: 0,       // milliseconds between same-bib scans (0 = no limit)
};
let lastScanned = {};    // { bib: timestamp } for cooldown tracking

// Normalize QR/BIB string: hilangkan spasi berlebih, normalisasi dash
function normalizeQr(v) {
  return String(v || '')
    .trim()
    .toUpperCase()
    .replace(/\s*-\s*/g, '-')   // "SR - 0112" → "SR-0112"
    .replace(/\s+/g, ' ')        // multiple spaces → single
    .replace(/^0+([1-9])/, '$1') // strip leading zeros dari angka murni
    .trim();
}

// Build QR index from participants map
function buildQrIndex() {
  qrIndex = {};
  Object.values(participants).forEach(p => {
    const bib = p.bib;
    // Index BIB sendiri
    qrIndex[bib] = bib;
    qrIndex[normalizeQr(bib)] = bib;

    if (p.qr && p.qr.trim()) {
      const rawQr   = p.qr.trim();
      const normQr  = normalizeQr(rawQr);
      qrIndex[rawQr]            = bib;  // exact
      qrIndex[rawQr.toUpperCase()] = bib;  // uppercase
      qrIndex[normQr]           = bib;  // normalized
    }
  });
  console.log(`✓ QR index built: ${Object.keys(qrIndex).length} entries`);
  if (Object.keys(qrIndex).length > 0) {
    console.log('   Sample keys:', Object.keys(qrIndex).slice(0, 6).join(', '));
  }
}

// Lookup participant by QR code content OR BIB number
function findParticipant(scannedValue) {
  const raw  = String(scannedValue || '').trim();
  if (!raw) return null;

  const norm = normalizeQr(raw);

  // Coba semua variasi secara berurutan
  const attempts = [
    raw,                          // exact as-is
    raw.toUpperCase(),            // uppercase
    norm,                         // normalized
    raw.replace(/\s/g, ''),      // tanpa spasi sama sekali
    raw.replace(/\s*-\s*/g,'-'), // normalize dash spasi
  ];

  for (const attempt of attempts) {
    if (qrIndex[attempt]) {
      const bib = qrIndex[attempt];
      if (participants[bib]) return participants[bib];
    }
    // juga cek langsung ke participants map
    if (participants[attempt]) return participants[attempt];
  }

  // Fuzzy: cari qrIndex key yang normalized-nya sama
  for (const [key, bib] of Object.entries(qrIndex)) {
    if (normalizeQr(key) === norm) {
      if (participants[bib]) return participants[bib];
    }
  }

  // Fuzzy: cari di participants langsung
  for (const p of Object.values(participants)) {
    if (normalizeQr(p.bib) === norm) return p;
    if (p.qr && normalizeQr(p.qr) === norm) return p;
  }

  console.log(`[NOT FOUND] raw="${raw}" normalized="${norm}"`);
  return null;
}

// ─── Load persisted data ─────────────────────────────────────────────────────
const PARTICIPANTS_FILE = path.join(DATA_DIR, 'participants.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function loadData() {
  try {
    if (fs.existsSync(PARTICIPANTS_FILE)) {
      participants = JSON.parse(fs.readFileSync(PARTICIPANTS_FILE, 'utf8'));
      console.log(`✓ Loaded ${Object.keys(participants).length} participants`);
      buildQrIndex();
    }
    if (fs.existsSync(SETTINGS_FILE)) {
      settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
      console.log(`✓ Loaded settings`);
    }
  } catch (e) {
    console.error('Error loading data:', e.message);
  }
}

function saveParticipants() {
  fs.writeFileSync(PARTICIPANTS_FILE, JSON.stringify(participants, null, 2));
  buildQrIndex();
}

function saveSettings() {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

loadData();

// ─── File upload config ───────────────────────────────────────────────────────
const csvStorage = multer.memoryStorage();
const csvUpload = multer({ storage: csvStorage });

const bumperStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `bumper${ext}`);
  }
});
const bumperUpload = multer({
  storage: bumperStorage,
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp4', '.webm', '.mov'];
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, allowed.includes(ext));
  }
});

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(PUBLIC_DIR));
app.use('/uploads', express.static(UPLOADS_DIR));

// ─── WebSocket broadcast ──────────────────────────────────────────────────────
const WS_CLIENTS = new Set();

wss.on('connection', (ws, req) => {
  WS_CLIENTS.add(ws);
  const clientType = new URL(req.url, 'http://localhost').searchParams.get('type') || 'unknown';
  console.log(`WebSocket connected: ${clientType} (${WS_CLIENTS.size} total)`);

  // Send current settings immediately on connect
  ws.send(JSON.stringify({ type: 'SETTINGS', data: settings }));

  // Send current bumper info (standby background)
  if (settings.bumperFile) {
    ws.send(JSON.stringify({ type: 'BUMPER', data: { file: settings.bumperFile, fileType: settings.bumperType } }));
  }

  // Send current active background (scan background)
  if (settings.activeBgFile) {
    ws.send(JSON.stringify({ type: 'ACTIVE_BG', data: { file: settings.activeBgFile, fileType: settings.activeBgType } }));
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      handleWsMessage(ws, msg, clientType);
    } catch (e) {
      console.error('WS parse error:', e.message);
    }
  });

  ws.on('close', () => {
    WS_CLIENTS.delete(ws);
    console.log(`WebSocket disconnected (${WS_CLIENTS.size} remaining)`);
  });

  ws.on('error', (err) => {
    console.error('WS error:', err.message);
    WS_CLIENTS.delete(ws);
  });
});

function broadcast(message, excludeWs = null) {
  const payload = JSON.stringify(message);
  WS_CLIENTS.forEach(client => {
    if (client !== excludeWs && client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  });
}

function handleWsMessage(ws, msg, clientType) {
  if (msg.type === 'SCAN') {
    const rawValue = String(msg.bib || '').trim();
    if (!rawValue) return;

    // Find participant — by QR content first, then by BIB
    const participant = findParticipant(rawValue);
    const displayBib = participant ? participant.bib : rawValue.toUpperCase();

    // Cooldown check (keyed on displayBib)
    if (settings.scanCooldown > 0) {
      const now = Date.now();
      const last = lastScanned[displayBib] || 0;
      if (now - last < settings.scanCooldown) return;
      lastScanned[displayBib] = now;
    } else {
      lastScanned[displayBib] = Date.now();
    }

    const scanResult = {
      type: 'SCAN_RESULT',
      bib: displayBib,
      rawQr: rawValue,
      found: !!participant,
      participant: participant || null,
      timestamp: Date.now(),
      displayDuration: settings.displayDuration,
    };

    // Send result back to scanner
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(scanResult));

    // Broadcast to display screens
    broadcast(scanResult, ws);

    console.log(`[SCAN] QR: "${rawValue}" → BIB: ${displayBib} → ${participant ? participant.name : 'NOT FOUND'}`);
  }
}

// ─── REST API ─────────────────────────────────────────────────────────────────

// GET all participants
app.get('/api/participants', (req, res) => {
  res.json(Object.values(participants));
});

// GET single participant
app.get('/api/participants/:bib', (req, res) => {
  const bib = req.params.bib.toUpperCase();
  const p = participants[bib];
  if (p) res.json(p);
  else res.status(404).json({ error: 'Not found' });
});

// POST/PUT upsert participant
app.post('/api/participants', (req, res) => {
  const { bib, name, category, extra, qr } = req.body;
  if (!bib || !name) return res.status(400).json({ error: 'bib and name required' });
  const key = String(bib).toUpperCase();
  participants[key] = { bib: key, name, category: category || '', extra: extra || '', qr: qr || '' };
  saveParticipants();
  broadcast({ type: 'PARTICIPANTS_UPDATED', count: Object.keys(participants).length });
  res.json(participants[key]);
});

// PUT update participant
app.put('/api/participants/:bib', (req, res) => {
  const bib = req.params.bib.toUpperCase();
  if (!participants[bib]) return res.status(404).json({ error: 'Not found' });
  const { name, category, extra, qr } = req.body;
  participants[bib] = {
    ...participants[bib],
    name: name || participants[bib].name,
    category: category !== undefined ? category : participants[bib].category,
    extra: extra !== undefined ? extra : participants[bib].extra,
    qr: qr !== undefined ? qr : participants[bib].qr,
  };
  saveParticipants();
  res.json(participants[bib]);
});

// DELETE participant
app.delete('/api/participants/:bib', (req, res) => {
  const bib = req.params.bib.toUpperCase();
  if (!participants[bib]) return res.status(404).json({ error: 'Not found' });
  delete participants[bib];
  saveParticipants();
  broadcast({ type: 'PARTICIPANTS_UPDATED', count: Object.keys(participants).length });
  res.json({ ok: true });
});

// POST upload CSV
app.post('/api/upload-csv', csvUpload.single('csv'), (req, res) => {
  try {
    const content = req.file.buffer.toString('utf8');
    const records = parse(content, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      bom: true,
    });

    let imported = 0;
    let skipped = 0;

    records.forEach(row => {
      // Flexible column detection
      const bib = (row.bib || row.BIB || row.Bib || row.number || row.Number || row.id || row.ID || '').toString().trim().toUpperCase();
      const name = (row.name || row.Name || row.NAME || row.participant || row.Participant || '').toString().trim();

      if (!bib || !name) { skipped++; return; }

      const category = (row.category || row.Category || row.CATEGORY || row.division || row.Division || '').toString().trim();
      const extra = (row.extra || row.Extra || row.note || row.Note || row.team || row.Team || '').toString().trim();
      // QR column: isi QR code yang ter-encode di stiker bib peserta
      const qr = (row.qr || row.QR || row.Qr || row.qrcode || row.QRCode || row.qr_code || row.kode || row.code || '').toString().trim();

      participants[bib] = { bib, name, category, extra, qr };
      imported++;
    });

    saveParticipants();
    broadcast({ type: 'PARTICIPANTS_UPDATED', count: Object.keys(participants).length });
    res.json({ imported, skipped, total: Object.keys(participants).length });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// DELETE clear all participants
app.delete('/api/participants', (req, res) => {
  participants = {};
  saveParticipants();
  broadcast({ type: 'PARTICIPANTS_UPDATED', count: 0 });
  res.json({ ok: true });
});

// GET settings
app.get('/api/settings', (req, res) => {
  res.json(settings);
});

// PUT settings
app.put('/api/settings', (req, res) => {
  const allowed = ['displayDuration', 'eventName', 'eventSubtitle', 'scanCooldown'];
  allowed.forEach(key => {
    if (req.body[key] !== undefined) settings[key] = req.body[key];
  });
  saveSettings();
  broadcast({ type: 'SETTINGS', data: settings });
  res.json(settings);
});

// POST upload bumper image/video (standby background)
app.post('/api/upload-bumper', bumperUpload.single('bumper'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  const isVideo = ['.mp4', '.webm', '.mov'].includes(ext);
  settings.bumperFile = `/uploads/${req.file.filename}`;
  settings.bumperType = isVideo ? 'video' : 'image';
  saveSettings();
  broadcast({ type: 'BUMPER', data: { file: settings.bumperFile, fileType: settings.bumperType } });
  res.json({ file: settings.bumperFile, fileType: settings.bumperType });
});

// POST upload active background (background saat scan)
app.post('/api/upload-active-bg', bumperUpload.single('activeBg'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const ext = path.extname(req.file.originalname).toLowerCase();
  const isVideo = ['.mp4', '.webm', '.mov'].includes(ext);
  settings.activeBgFile = `/uploads/${req.file.filename}`;
  settings.activeBgType = isVideo ? 'video' : 'image';
  saveSettings();
  broadcast({ type: 'ACTIVE_BG', data: { file: settings.activeBgFile, fileType: settings.activeBgType } });
  res.json({ file: settings.activeBgFile, fileType: settings.activeBgType });
});

// POST test scan (admin trigger)
app.post('/api/test-scan', (req, res) => {
  const rawValue = String(req.body.bib || '').trim();
  if (!rawValue) return res.status(400).json({ error: 'bib required' });

  const participant = findParticipant(rawValue);
  const displayBib = participant ? participant.bib : rawValue.toUpperCase();

  const scanResult = {
    type: 'SCAN_RESULT',
    bib: displayBib,
    rawQr: rawValue,
    found: !!participant,
    participant: participant || null,
    timestamp: Date.now(),
    displayDuration: settings.displayDuration,
    isTest: true,
  };

  broadcast(scanResult);
  res.json(scanResult);
});

// GET debug scan — cek nilai QR apakah terdaftar
app.get('/api/debug-scan', (req, res) => {
  const v = String(req.query.v || '').trim();
  const participant = findParticipant(v);
  res.json({
    input: v,
    inputNormalized: normalizeQr(v),
    found: !!participant,
    participant: participant || null,
    allQrKeys: Object.keys(qrIndex),
    allBibs: Object.keys(participants),
    participantCount: Object.keys(participants).length,
    hint: !!participant ? 'OK' : `Coba masukkan nilai QR kamu di kolom "qr" CSV, lalu upload ulang. Atau isi kolom qr dengan: ${v}`,
  });
});

// ─── Page routes ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.redirect('/display'));
app.get('/display', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'display', 'index.html')));
app.get('/scanner', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'scanner', 'index.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(PUBLIC_DIR, 'admin', 'index.html')));

// ─── Start server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  const { networkInterfaces } = require('os');
  const nets = networkInterfaces();
  let localIP = 'localhost';
  for (const name of Object.values(nets)) {
    for (const net of name) {
      if (net.family === 'IPv4' && !net.internal) { localIP = net.address; break; }
    }
  }
  console.log('\n╔══════════════════════════════════════════════╗');
  console.log('║    MARATHON DISPLAY SYSTEM — RUNNING         ║');
  console.log('╠══════════════════════════════════════════════╣');
  console.log(`║  Local:   http://localhost:${PORT}              ║`);
  console.log(`║  Network: http://${localIP}:${PORT}         ║`);
  console.log('╠══════════════════════════════════════════════╣');
  console.log(`║  Display:  /display  (→ LED screen)          ║`);
  console.log(`║  Scanner:  /scanner  (→ operator laptop)     ║`);
  console.log(`║  Admin:    /admin    (→ admin panel)         ║`);
  console.log('╚══════════════════════════════════════════════╝\n');
});
