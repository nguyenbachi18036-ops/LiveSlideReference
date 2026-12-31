'use strict';
/**
 * Hybrid Stage server: Express (HTTP API + static) + native WebSocket (`ws`) cho
 * đồng bộ trạng thái phòng và signaling WebRTC.
 */
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const { RoomManager } = require('./roomManager');
const { createAuth } = require('./auth');
const { createLiveKit } = require('./livekit');
const { createUploader, createImageUploader, imageInfo, fileInfo, removeFileByUrl, cleanupAll, toEmbedUrl } = require('./uploadHandler');

// ---------------- config ----------------
const PORT = Number(process.env.PORT) || 3000;
// Cổng HTTPS chạy song song với HTTP (share màn hình qua IP LAN bắt buộc HTTPS). HTTPS_PORT=0 để tắt.
const HTTPS_PORT = process.env.HTTPS_PORT === undefined || process.env.HTTPS_PORT === '' ? 3001 : Number(process.env.HTTPS_PORT);
const CERT_DIR = path.join(__dirname, 'certs');
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(ROOT, 'client');
const DATA_DIR = path.resolve(__dirname, process.env.DATA_DIR || 'data');
const UPLOAD_DIR = path.resolve(__dirname, process.env.UPLOAD_DIR || 'uploads');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB) || 500;
const OPERATOR_PASSWORD = process.env.OPERATOR_PASSWORD || '';
if (!OPERATOR_PASSWORD) console.warn('[!] Chưa đặt OPERATOR_PASSWORD trong .env — không thể đăng nhập Operator.');

function iceServers() {
  const list = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((urls) => ({ urls }));
  if (process.env.TURN_SERVER_URL) {
    list.push({
      urls: process.env.TURN_SERVER_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_CREDENTIAL || undefined,
    });
  }
  return list;
}
const VIDEO_BITRATE_KBPS = Number(process.env.VIDEO_BITRATE_KBPS) || 6000;
const SHARE_CODEC = ['vp8', 'h264', 'vp9', 'av1'].includes(process.env.SHARE_CODEC) ? process.env.SHARE_CODEC : 'vp8';

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const rooms = new RoomManager(path.join(DATA_DIR, 'state.json'));
const auth = createAuth({
  dataDir: DATA_DIR,
  operatorPassword: OPERATOR_PASSWORD,
  sessionHours: process.env.SESSION_TTL_HOURS,
  obsDays: process.env.OBS_TOKEN_TTL_DAYS,
});
const livekit = createLiveKit();
const upload = createUploader(UPLOAD_DIR, MAX_UPLOAD_MB);
const uploadImage = createImageUploader(UPLOAD_DIR, 30);

/** TRUST_PROXY: bỏ trống = loopback; số = số lớp proxy; hoặc danh sách IP/CIDR ngăn cách bằng dấu phẩy. "true" không được chấp nhận. */
function trustProxy(v) {
  v = (v || '').trim();
  if (!v) return 'loopback';
  if (/^\d+$/.test(v)) return Number(v);
  if (/^(false|off|no)$/i.test(v)) return false;
  if (/^true$/i.test(v)) {
    console.warn('[!] TRUST_PROXY=true cho phép giả IP — dùng "loopback".');
    return 'loopback';
  }
  return v.split(',').map((x) => x.trim()).filter(Boolean);
}

// ---------------- HTTP ----------------
const app = express();
app.disable('x-powered-by');
// Chỉ tin header X-Forwarded-For do proxy đáng tin gửi tới (mặc định: proxy cùng máy như cloudflared, Caddy, nginx).
// Tin mọi proxy thì ai cũng giả được IP để vượt giới hạn số lần nhập sai PIN.
app.set('trust proxy', trustProxy(process.env.TRUST_PROXY));
app.use(express.json({ limit: '64kb' }));

const sendPage = (name) => (req, res) => res.sendFile(path.join(CLIENT_DIR, name));
app.get('/', sendPage('hall.html'));
app.get('/room/:teamId', sendPage('room.html'));
app.get('/operator', sendPage('operator.html'));
app.get(['/program', '/viewer'], sendPage('program.html'));
app.get('/obs-output', sendPage('obs-output.html')); // OBS Browser Source: nền trong suốt / chroma, không UI

// Thư viện phía client phục vụ từ node_modules (không phụ thuộc CDN cho phần realtime)
const nm = (p) => path.join(__dirname, 'node_modules', p);
const vendorOpts = { maxAge: '7d', immutable: true };
app.get('/vendor/alpine.js', (req, res) => res.sendFile(nm('alpinejs/dist/module.esm.min.js'), vendorOpts));
app.get('/vendor/simplepeer.min.js', (req, res) => res.sendFile(nm('simple-peer/simplepeer.min.js'), vendorOpts));
app.get('/vendor/livekit-client.js', (req, res) => res.sendFile(nm('livekit-client/dist/livekit-client.umd.js'), vendorOpts));
app.use('/vendor/pdfjs', express.static(nm('pdfjs-dist/build'), vendorOpts));
app.use('/vendor/pdfjs-cmaps', express.static(nm('pdfjs-dist/cmaps'), vendorOpts));
app.use('/vendor/pdfjs-fonts', express.static(nm('pdfjs-dist/standard_fonts'), vendorOpts));

app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '1h', acceptRanges: true }));
app.use(express.static(CLIENT_DIR, { index: false, maxAge: 0 }));

// --- API ---
const bearer = (req) => (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
const requireOperator = (req, res, next) =>
  auth.verifyOperator(bearer(req)) ? next() : res.status(401).json({ error: 'Chưa đăng nhập Operator' });
const requireTeamOrOperator = (req, res, next) => {
  const team = rooms.team(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Không tìm thấy đội' });
  const tok = bearer(req);
  if (auth.verifyTeam(tok, team) || auth.verifyOperator(tok)) return next();
  res.status(401).json({ error: 'Phiên đăng nhập hết hạn, vui lòng nhập lại PIN' });
};

// Công khai (chưa đăng nhập) → không trả iceServers vì có mật khẩu TURN; client nhận iceServers qua room:joined sau khi xác thực.
app.get('/api/config', (req, res) => res.json({ httpsPort: httpsServer ? HTTPS_PORT : null }));

app.get('/api/teams', (req, res) => res.json(rooms.viewFor('hall')));

app.post('/api/teams/:teamId/join', (req, res) => {
  const ip = req.ip;
  if (auth.tooMany(ip)) return res.status(429).json({ error: 'Nhập sai quá nhiều lần. Thử lại sau 5 phút.' });
  const team = rooms.team(req.params.teamId);
  if (!team) return res.status(404).json({ error: 'Không tìm thấy đội' });
  if (String(req.body?.pin || '') !== team.pin) {
    auth.fail(ip);
    return res.status(401).json({ error: 'Sai mã PIN' });
  }
  res.json({ token: auth.teamToken(team), team: { id: team.id, name: team.name } });
});

app.post('/api/operator/login', (req, res) => {
  const ip = req.ip;
  if (auth.tooMany(ip)) return res.status(429).json({ error: 'Nhập sai quá nhiều lần. Thử lại sau 5 phút.' });
  if (!auth.checkPassword(req.body?.password || '')) {
    auth.fail(ip);
    return res.status(401).json({ error: 'Sai mật khẩu' });
  }
  res.json({ token: auth.operatorToken() });
});

// Token chỉ-xem để nhúng vào URL OBS Browser Source (OBS không dùng chung localStorage với trình duyệt Operator)
app.get('/api/operator/obs-token', requireOperator, (req, res) => res.json({ token: auth.programToken() }));

app.post('/api/teams/:teamId/upload', requireTeamOrOperator, (req, res) => {
  upload(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `File vượt quá ${MAX_UPLOAD_MB}MB` : err.message;
      return res.status(400).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'Chưa chọn file' });
    const info = fileInfo(req);
    const old = rooms.setFile(req.params.teamId, info);
    if (old) removeFileByUrl(UPLOAD_DIR, old.url);
    broadcastState();
    hub.toRoles(['program'], { type: 'asset:update', teamId: req.params.teamId });
    res.json({ file: info });
  });
});

app.delete('/api/teams/:teamId/file', requireTeamOrOperator, (req, res) => {
  const old = rooms.setFile(req.params.teamId, null);
  if (old) removeFileByUrl(UPLOAD_DIR, old.url);
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/teams/:teamId/link', requireTeamOrOperator, (req, res) => {
  const raw = req.body?.url;
  if (!raw) {
    rooms.setLink(req.params.teamId, null);
    broadcastState();
    return res.json({ link: null });
  }
  const link = toEmbedUrl(raw);
  if (!link) return res.status(400).json({ error: 'Link không hợp lệ (cần https://, Google Slides hoặc Canva)' });
  rooms.setLink(req.params.teamId, link);
  broadcastState();
  res.json({ link });
});

// Giao diện Program (Operator): ảnh chờ khi chưa có đội lên sóng + ảnh nền bố cục Side-by-side
const LOOK_KINDS = ['waiting', 'background'];
app.post('/api/look/:kind/upload', requireOperator, (req, res) => {
  if (!LOOK_KINDS.includes(req.params.kind)) return res.status(404).json({ error: 'Không hỗ trợ' });
  uploadImage(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Ảnh vượt quá 30MB' : err.message });
    if (!req.file) return res.status(400).json({ error: 'Chưa chọn ảnh' });
    const info = imageInfo(req);
    const old = rooms.setLookImage(req.params.kind, info);
    if (old) removeFileByUrl(UPLOAD_DIR, old.url);
    broadcastState();
    res.json({ image: info });
  });
});
app.delete('/api/look/:kind', requireOperator, (req, res) => {
  if (!LOOK_KINDS.includes(req.params.kind)) return res.status(404).json({ error: 'Không hỗ trợ' });
  const old = rooms.setLookImage(req.params.kind, null);
  if (old) removeFileByUrl(UPLOAD_DIR, old.url);
  broadcastState();
  res.json({ ok: true });
});

// Quản lý đội (Operator)
app.post('/api/teams', requireOperator, (req, res) => {
  try {
    const t = rooms.addTeam(req.body?.name, req.body?.pin);
    broadcastState();
    res.json({ team: t });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.patch('/api/teams/:teamId', requireOperator, (req, res) => {
  try {
    rooms.updateTeam(req.params.teamId, req.body || {});
    if (req.body?.pin !== undefined) hub.kickTeam(req.params.teamId); // PIN đổi → token cũ vô hiệu
    broadcastState();
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.delete('/api/teams/:teamId', requireOperator, (req, res) => {
  const t = rooms.team(req.params.teamId);
  if (t?.assets.file) removeFileByUrl(UPLOAD_DIR, t.assets.file.url);
  hub.kickTeam(req.params.teamId);
  rooms.removeTeam(req.params.teamId);
  broadcastState();
  res.json({ ok: true });
});
app.post('/api/cleanup', requireOperator, (req, res) => {
  const n = cleanupAll(UPLOAD_DIR);
  rooms.resetAfterEvent();
  broadcastState();
  hub.toRoles(['program'], { type: 'operator:push_program', scene: null });
  res.json({ ok: true, removed: n });
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Lỗi máy chủ' });
});

// ---------------- server: HTTP + HTTPS song song ----------------
/** Lấy key/cert: ưu tiên SSL_KEY/SSL_CERT trong .env (mkcert…), nếu không thì tự sinh chứng chỉ self-signed vào server/certs/. */
async function loadOrCreateCert() {
  if (process.env.SSL_KEY && process.env.SSL_CERT) {
    return { key: fs.readFileSync(process.env.SSL_KEY), cert: fs.readFileSync(process.env.SSL_CERT), source: 'file .env' };
  }
  const keyFile = path.join(CERT_DIR, 'key.pem');
  const certFile = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    const cert = fs.readFileSync(certFile);
    let ok = false;
    try {
      const x = new crypto.X509Certificate(cert);
      // dùng lại nếu còn hạn > 1 ngày và vẫn chứa IP LAN hiện tại (đổi mạng → tạo lại)
      ok = Date.parse(x.validTo) > Date.now() + 86400_000 && lanAddresses().every((ip) => x.checkIP(ip));
    } catch {}
    if (ok) return { key: fs.readFileSync(keyFile), cert, source: 'server/certs (self-signed)' };
  }
  const selfsigned = require('selfsigned');
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...lanAddresses().map((ip) => ({ type: 7, ip })),
  ];
  const notAfterDate = new Date();
  notAfterDate.setDate(notAfterDate.getDate() + 825);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Hybrid Stage (LAN)' }], {
    keySize: 2048,
    notAfterDate,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(keyFile, pems.private);
  fs.writeFileSync(certFile, pems.cert);
  console.log('[i] Đã tạo chứng chỉ self-signed mới trong server/certs/');
  return { key: pems.private, cert: pems.cert, source: 'server/certs (self-signed, vừa tạo)' };
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(require('os').networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

const server = http.createServer(app);
let httpsServer = null; // tạo trong start() vì sinh chứng chỉ là bất đồng bộ

// ---------------- WebSocket hub (dùng chung cho cả HTTP và HTTPS) ----------------
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
function attachWs(srv) {
  srv.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
}
attachWs(server);
const conns = new Map(); // id -> { id, ws, role, teamId, name }

const hub = {
  send(c, msg) {
    if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(msg));
  },
  toRoles(roles, msg) {
    for (const c of conns.values()) if (roles.includes(c.role)) this.send(c, msg);
  },
  toTeam(teamId, msg, exceptId) {
    for (const c of conns.values()) if (c.role === 'team' && c.teamId === teamId && c.id !== exceptId) this.send(c, msg);
  },
  kickTeam(teamId) {
    for (const c of conns.values()) {
      if (c.role === 'team' && c.teamId === teamId) {
        this.send(c, { type: 'room:kicked', reason: 'PIN đã thay đổi hoặc đội đã bị xóa' });
        c.ws.close(4001, 'kicked');
      }
    }
    livekit.kickTeam(teamId);
  },
};

let stateTimer = null;
function broadcastState() {
  // gom nhiều thay đổi liên tiếp trong 30ms thành 1 lần gửi
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    const cache = new Map();
    for (const c of conns.values()) {
      if (!c.role) continue;
      const key = c.role + ':' + (c.role === 'team' ? c.teamId : '');
      if (!cache.has(key)) cache.set(key, JSON.stringify({ type: 'room:state_update', state: rooms.viewFor(c.role, c.teamId) }));
      if (c.ws.readyState === 1) c.ws.send(cache.get(key));
    }
  }, 30);
}

const isOp = (c) => c.role === 'operator';
const isViewer = (c) => c.role === 'operator' || c.role === 'program';
const canControlTeam = (c, teamId) => isOp(c) || (c.role === 'team' && c.teamId === teamId);

const handlers = {
  'room:join'(c, m) {
    const role = m.role;
    if (role === 'hall') {
      c.role = 'hall';
    } else if (role === 'team') {
      const team = rooms.team(m.teamId);
      if (!auth.verifyTeam(m.token, team)) return hub.send(c, { type: 'room:kicked', reason: 'Sai hoặc hết hạn PIN' });
      c.role = 'team';
      c.teamId = team.id;
      c.name = String(m.userName || '').slice(0, 40) || 'Thành viên';
      rooms.addMember(team.id, c.id);
    } else if (role === 'operator') {
      if (!auth.verifyOperator(m.token)) return hub.send(c, { type: 'room:kicked', reason: 'auth' });
      c.role = role;
    } else if (role === 'program') {
      if (!auth.verifyProgram(m.token)) return hub.send(c, { type: 'room:kicked', reason: 'auth' });
      c.role = role;
    } else return;
    hub.send(c, {
      type: 'room:joined',
      id: c.id,
      role: c.role,
      teamId: c.teamId,
      // Sảnh chờ chưa đăng nhập → không gửi cấu hình media (có mật khẩu TURN)
      ...(c.role === 'hall' ? {} : { mediaEngine: livekit.engine, iceServers: iceServers(), videoBitrateKbps: VIDEO_BITRATE_KBPS, shareCodec: SHARE_CODEC }),
    });
    hub.send(c, { type: 'room:state_update', state: rooms.viewFor(c.role, c.teamId) });
    broadcastState();
  },

  // ---- operator ----
  'operator:knock'(c, m) {
    if (!isOp(c)) return;
    const t = rooms.knock(m.teamId);
    if (!t) return;
    hub.toTeam(t.id, { type: 'operator:knock', teamId: t.id });
    hub.toRoles(['program'], { type: 'operator:knock', teamId: t.id }); // Program preload ngầm
    broadcastState();
  },
  'operator:push_program'(c, m) {
    if (!isOp(c)) return;
    try {
      const scene = m.scene ? sanitizeScene(m.scene) : null;
      const { prevId, nextId } = rooms.pushProgram(scene);
      hub.toRoles(['program', 'operator'], { type: 'operator:push_program', scene: rooms.state.programScene });
      if (prevId && prevId !== nextId) hub.toTeam(prevId, { type: 'onair:off' });
      if (nextId) hub.toTeam(nextId, { type: 'onair:on' });
      broadcastState();
    } catch (e) {
      hub.send(c, { type: 'error', message: e.message });
    }
  },
  'operator:switch_source'(c, m) {
    if (!isOp(c)) return;
    if (rooms.switchSource(m.teamId, m.source)) {
      hub.toRoles(['program', 'operator'], { type: 'operator:switch_source', teamId: m.teamId, source: m.source });
      broadcastState();
    }
  },
  'operator:set_status'(c, m) {
    if (!isOp(c)) return;
    rooms.setStatus(m.teamId, m.status);
    broadcastState();
  },
  'operator:move_team'(c, m) {
    if (!isOp(c)) return;
    rooms.moveTeam(m.teamId, m.dir);
    broadcastState();
  },
  'operator:media'(c, m) {
    // điều khiển video MP4 dự phòng trên Program: play / pause / restart
    if (!isOp(c)) return;
    if (!['play', 'pause', 'restart'].includes(m.action)) return;
    hub.toRoles(['program', 'operator'], { type: 'operator:media', teamId: m.teamId, action: m.action });
  },
  'operator:look'(c, m) {
    // đổ bóng khung slide/mặt + độ sáng + độ mờ ảnh nền (kéo thanh trượt → cập nhật realtime)
    if (!isOp(c)) return;
    rooms.setLook({ shadow: m.shadow, bgBrightness: m.bgBrightness, bgBlur: m.bgBlur });
    broadcastState();
  },
  'ticker:update'(c, m) {
    if (!isOp(c)) return;
    rooms.setTicker(m.text);
    broadcastState();
  },

  // ---- slide sync ----
  'slide:change'(c, m) {
    if (!canControlTeam(c, m.teamId)) return;
    const t = rooms.team(m.teamId);
    if (!t) return;
    let page = m.page;
    if (m.delta) page = t.page + (m.delta > 0 ? 1 : -1);
    rooms.setPage(m.teamId, page);
    const msg = { type: 'slide:change', teamId: t.id, page: t.page, by: c.role === 'operator' ? 'Kỹ thuật viên' : c.name };
    hub.toTeam(t.id, msg);
    hub.toRoles(['operator', 'program'], msg);
    broadcastState();
  },
  'slide:meta'(c, m) {
    if (!canControlTeam(c, m.teamId)) return;
    const t = rooms.team(m.teamId);
    if (!t || t.assets.file?.url !== m.url) return; // bỏ qua meta của file cũ
    if (t.pageCount !== m.pageCount) {
      rooms.setPageCount(m.teamId, m.pageCount);
      broadcastState();
    }
  },

  // ---- LiveKit ----
  async 'livekit:token'(c) {
    if (livekit.engine !== 'livekit' || !['team', 'operator', 'program'].includes(c.role)) return;
    try {
      hub.send(c, { type: 'livekit:token', ...(await livekit.token(c)) });
    } catch (e) {
      console.error('LiveKit token', e);
      hub.send(c, { type: 'livekit:token', error: 'Máy chủ không cấp được quyền vào phòng LiveKit' });
    }
  },
  // Operator/Program báo đang nhận luồng của đội → đội thấy ai đang xem
  'share:viewing'(c, m) {
    if (isViewer(c) && rooms.team(m.teamId)) hub.toTeam(m.teamId, { type: 'share:viewing', from: c.id, role: c.role, on: !!m.on });
  },

  // ---- WebRTC share ----
  'share:start'(c) {
    if (c.role !== 'team') return;
    const prev = rooms.sharers.get(c.teamId);
    if (prev && prev !== c.id) hub.send(conns.get(prev), { type: 'share:replaced' });
    rooms.sharers.set(c.teamId, c.id);
    broadcastState();
  },
  'share:stop'(c) {
    if (c.role !== 'team') return;
    if (rooms.sharers.get(c.teamId) === c.id) {
      rooms.sharers.delete(c.teamId);
      hub.toRoles(['operator', 'program'], { type: 'share:ended', teamId: c.teamId, sharerId: c.id });
      broadcastState();
    }
  },
  // viewer (operator/program) xin luồng của đội → chuyển cho người đang share
  'webrtc:request'(c, m) {
    if (!isViewer(c)) return;
    const sharerId = rooms.sharers.get(m.teamId);
    const s = sharerId && conns.get(sharerId);
    if (!s) return hub.send(c, { type: 'webrtc:unavailable', teamId: m.teamId });
    hub.send(s, { type: 'webrtc:request', from: c.id, role: c.role });
  },
  'webrtc:offer': relaySignal,
  'webrtc:answer': relaySignal,
  'webrtc:ice_candidate': relaySignal,
  'webrtc:close': relaySignal,
  // Capture màn hình làm khung mặt: Operator (máy chạy Zoom) gửi luồng sang Program Output bằng WebRTC nội bộ
  'face:start'(c) {
    if (isOp(c)) hub.toRoles(['program'], { type: 'face:start', from: c.id });
  },
  'face:stop'(c) {
    if (isOp(c)) hub.toRoles(['program'], { type: 'face:stop', from: c.id });
  },
  'face:request'(c) {
    if (c.role === 'program') hub.toRoles(['operator'], { type: 'face:request', from: c.id });
  },
  'face:signal'(c, m) {
    const target = conns.get(m.to);
    if (!target) return;
    const ok = (isOp(c) && target.role === 'program') || (c.role === 'program' && isOp(target));
    if (ok) hub.send(target, { type: 'face:signal', from: c.id, signal: m.signal });
  },
  'webrtc:stats'(c, m) {
    // viewer báo chất lượng nhận → hiển thị cho đội
    if (!isViewer(c)) return;
    const t = rooms.team(m.teamId);
    if (t) hub.toTeam(t.id, { type: 'webrtc:stats', role: c.role, stats: m.stats });
  },
};

function relaySignal(c, m) {
  const target = conns.get(m.to);
  if (!target) return;
  // chỉ cho phép signaling giữa người share (team) ↔ viewer (operator/program)
  const ok = (c.role === 'team' && isViewer(target)) || (isViewer(c) && target.role === 'team');
  if (!ok) return;
  const teamId = c.role === 'team' ? c.teamId : target.teamId;
  hub.send(target, { type: m.type, from: c.id, teamId, signal: m.signal });
}

function sanitizeScene(s) {
  const rect = (r, def) => {
    r = r || def;
    const n = (v, d) => (Number.isFinite(Number(v)) ? Math.max(-50, Math.min(150, Number(v))) : d);
    return { x: n(r.x, def.x), y: n(r.y, def.y), w: Math.max(1, n(r.w, def.w)), h: Math.max(1, n(r.h, def.h)), z: n(r.z, def.z) };
  };
  return {
    teamId: String(s.teamId || ''),
    template: ['pip', 'sbs', 'full', 'split60', 'face60', 'pipbr', 'pipbl', 'facefull', 'split50', 'custom'].includes(s.template) ? s.template : 'custom',
    // fit: 'contain' (Fit, viền đen) | 'cover' (Fill, cắt giữa) — mặc định slide Fit, mặt Fill
    slide: { ...rect(s.slide, { x: 0, y: 0, w: 100, h: 100, z: 1 }), visible: s.slide?.visible !== false, fit: s.slide?.fit === 'cover' ? 'cover' : 'contain' },
    face: { ...rect(s.face, { x: 74, y: 73, w: 24, h: 24, z: 2 }), visible: !!s.face?.visible, fit: s.face?.fit === 'contain' ? 'contain' : 'cover' },
    faceDevice: s.faceDevice
      ? { kind: s.faceDevice.kind === 'screen' ? 'screen' : 'camera', deviceId: String(s.faceDevice.deviceId || ''), label: String(s.faceDevice.label || '') }
      : null,
    background: /^#[0-9a-f]{6}$/i.test(s.background || '') ? s.background : '#000000',
    transition: ['cut', 'move'].includes(s.transition) ? s.transition : 'fade',
    duration: Math.max(0, Math.min(3000, Number(s.duration) || 500)),
    moveDuration: Math.max(200, Math.min(800, Number(s.moveDuration) || 500)), // Move: thời lượng trượt khung
    easing: ['ease-out', 'ease-in-out', 'spring'].includes(s.easing) ? s.easing : 'ease-out',
    audio: s.audio !== false,
    bgImage: !!s.bgImage, // dùng ảnh nền tùy chỉnh (mặc định bật với bố cục Side-by-side)
  };
}

wss.on('connection', (ws) => {
  const c = { id: crypto.randomUUID().slice(0, 8), ws, role: null, teamId: null, name: '' };
  conns.set(c.id, c);
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    const h = handlers[m?.type];
    if (!h) return;
    if (!c.role && m.type !== 'room:join') return;
    try {
      h(c, m);
    } catch (e) {
      console.error('WS handler error', m.type, e);
    }
  });
  ws.on('close', () => {
    conns.delete(c.id);
    const wasSharer = [...rooms.sharers.entries()].find(([, id]) => id === c.id);
    if (rooms.removeConn(c.id)) {
      if (wasSharer) hub.toRoles(['operator', 'program'], { type: 'share:ended', teamId: wasSharer[0], sharerId: c.id });
    }
    // viewer rời đi → báo cho các sharer đóng peer tương ứng
    if (isViewer(c)) for (const s of conns.values()) if (s.role === 'team') hub.send(s, { type: 'webrtc:close', from: c.id });
    if (isOp(c)) hub.toRoles(['program'], { type: 'face:stop', from: c.id });
    if (c.role === 'program') hub.toRoles(['operator'], { type: 'face:close', from: c.id });
    broadcastState();
  });
});

// heartbeat: phát hiện kết nối chết (mạng 4G rớt…)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15_000);

async function start() {
  server.listen(PORT, HOST, () => {
    console.log(livekit.engine === 'livekit' ? `Truyền hình qua LiveKit: ${livekit.url} (phòng "${livekit.room}")` : 'Truyền hình kiểu P2P (chưa cấu hình LiveKit)');
    console.log(`Hybrid Stage chạy tại http://localhost:${PORT}`);
    console.log(`  Hall      http://localhost:${PORT}/`);
    console.log(`  Operator  http://localhost:${PORT}/operator`);
    console.log(`  Program   http://localhost:${PORT}/program`);
    console.log(`  OBS       http://localhost:${PORT}/obs-output  (lấy URL có token ở nút "OBS Output" trong Operator)`);
  });
  if (!(HTTPS_PORT > 0)) return;
  let creds;
  try {
    creds = await loadOrCreateCert();
  } catch (e) {
    return console.warn('[!] Không bật được HTTPS (' + e.message + ') — chỉ chạy HTTP.');
  }
  const srv = https.createServer({ key: creds.key, cert: creds.cert }, app);
  attachWs(srv);
  srv.on('error', (e) => {
    httpsServer = null;
    console.warn(`[!] HTTPS cổng ${HTTPS_PORT} lỗi: ${e.message} — chỉ chạy HTTP.`);
  });
  srv.listen(HTTPS_PORT, HOST, () => {
    httpsServer = srv;
    console.log(`HTTPS (${creds.source}) tại https://localhost:${HTTPS_PORT}`);
    for (const ip of lanAddresses()) console.log(`  Máy khác trong LAN: https://${ip}:${HTTPS_PORT}/  (share màn hình dùng link này)`);
    console.log('  Lần đầu mở, trình duyệt cảnh báo chứng chỉ → bấm "Nâng cao" → "Tiếp tục truy cập".');
  });
}
start();

function shutdown() {
  rooms.save(true);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
