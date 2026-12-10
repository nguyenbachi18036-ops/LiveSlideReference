// Capture màn hình làm nguồn khung mặt (vd. Zoom hiện mặt người nói toàn màn hình ở Display 2).
// - Operator: getDisplayMedia() một màn hình → dùng trực tiếp cho Preview/Program monitor,
//   đồng thời gửi sang trang Program Output bằng WebRTC nội bộ (signaling qua WebSocket: face:*).
// - Program Output: nhận luồng, đưa vào screenFace → Stage vẽ ở lớp mặt.
// Window Management API (getScreenDetails) chỉ dùng để liệt kê số màn hình + tên/độ phân giải;
// trình duyệt không cho web tự chọn màn hình, nên sau khi bấm "Display N" vẫn phải chọn đúng màn hình
// trong hộp thoại của Chrome. Sau đó app so độ phân giải để báo nếu chọn nhầm.
import { sdpBitrate } from './rtc.js';

const FACE_KBPS = 15000; // cùng máy → băng thông thoải mái

/** Kho luồng mặt capture dùng chung cho mọi Stage trong trang. */
export const screenFace = {
  stream: null,
  info: null, // { label, width, height }
  listeners: new Set(),
  set(stream, info = null) {
    this.stream = stream;
    this.info = stream ? info : null;
    for (const fn of this.listeners) fn(stream);
  },
  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  },
};

/** Liệt kê màn hình đang cắm. Trả về null nếu trình duyệt không hỗ trợ / bị từ chối quyền. */
export async function listDisplays(onChange) {
  if (!('getScreenDetails' in window)) return { screens: null, reason: 'unsupported' };
  try {
    const d = await window.getScreenDetails();
    const map = () =>
      d.screens
        .slice()
        .sort((a, b) => a.left - b.left || a.top - b.top) // trái → phải giống cách Windows xếp
        .map((s, i) => ({
          index: i + 1,
          label: s.label || '',
          width: Math.round(s.width * (s.devicePixelRatio || 1)),
          height: Math.round(s.height * (s.devicePixelRatio || 1)),
          isPrimary: !!s.isPrimary,
          isInternal: !!s.isInternal,
          isCurrent: s === d.currentScreen,
        }));
    if (onChange) d.addEventListener('screenschange', () => onChange(map()));
    return { screens: map() };
  } catch (e) {
    return { screens: null, reason: e.name === 'NotAllowedError' ? 'denied' : 'error', error: e };
  }
}

/** Mở hộp thoại chọn màn hình của trình duyệt (ưu tiên tab "Toàn màn hình"). Trả về { stream, native:{width,height,surface} }. */
export async function captureDisplay() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Trình duyệt không hỗ trợ capture màn hình (cần Chrome/Edge mới).');
  const stream = await navigator.mediaDevices.getDisplayMedia({
    // không ép kích thước lúc mở để đọc được độ phân giải gốc (dùng đối chiếu Display N), rồi mới hạ xuống ≤1080p
    video: { displaySurface: 'monitor', frameRate: { ideal: 30, max: 30 }, cursor: 'never' },
    audio: false,
    monitorTypeSurfaces: 'include',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'exclude',
  });
  const [v] = stream.getVideoTracks();
  if ('contentHint' in v) v.contentHint = 'motion';
  const st = v.getSettings();
  const native = { width: st.width || 0, height: st.height || 0, surface: st.displaySurface || '' };
  if (native.width > 1920 || native.height > 1080) {
    await v.applyConstraints({ width: { max: 1920 }, height: { max: 1080 }, frameRate: { max: 30 } }).catch(() => {});
  }
  return { stream, native };
}

/* ===================== Operator: gửi luồng sang Program ===================== */
export class FaceSender {
  constructor(sock, cfg) {
    this.sock = sock;
    this.cfg = cfg;
    this.peers = new Map(); // programConnId -> peer
    this.stream = null;
    sock.on('face:request', (m) => this.stream && this._peer(m.from));
    sock.on('face:signal', (m) => this.peers.get(m.from)?.signal(m.signal));
    sock.on('face:close', (m) => this._close(m.from));
    sock.on('connection', (on) => {
      for (const id of [...this.peers.keys()]) this._close(id);
      if (on && this.stream) sock.emit('face:start');
    });
  }

  start(stream) {
    this.stop(false);
    this.stream = stream;
    this.sock.emit('face:start'); // Program nghe được sẽ gửi face:request
  }

  stop(notify = true) {
    for (const id of [...this.peers.keys()]) this._close(id);
    this.stream = null;
    if (notify) this.sock.emit('face:stop');
  }

  _peer(programId) {
    this._close(programId);
    const peer = new window.SimplePeer({
      initiator: true,
      stream: this.stream,
      config: { iceServers: this.cfg.iceServers || [] },
      sdpTransform: (sdp) => sdpBitrate(sdp, FACE_KBPS),
    });
    this.peers.set(programId, peer);
    peer.on('signal', (signal) => this.sock.emit('face:signal', { to: programId, signal }));
    peer.on('connect', async () => {
      for (const s of peer._pc?.getSenders() || []) {
        if (s.track?.kind !== 'video') continue;
        const p = s.getParameters();
        if (!p.encodings?.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = FACE_KBPS * 1000;
        p.degradationPreference = 'maintain-framerate';
        try { await s.setParameters(p); } catch {}
      }
    });
    const gone = () => this.peers.get(programId) === peer && this._close(programId);
    peer.on('close', gone);
    peer.on('error', (e) => { console.warn('face peer', e); gone(); });
  }

  _close(id) {
    const p = this.peers.get(id);
    if (!p) return;
    this.peers.delete(id);
    try { p.destroy(); } catch {}
  }
}

/* ===================== Program Output: nhận luồng ===================== */
export class FaceReceiver {
  constructor(sock, cfg) {
    this.sock = sock;
    this.cfg = cfg;
    this.peer = null;
    this.from = null;
    sock.on('connection', (on) => {
      this._drop();
      if (on) sock.emit('face:request'); // hỏi Operator xem có đang capture không
    });
    if (sock.connected) sock.emit('face:request');
    sock.on('face:start', () => sock.emit('face:request'));
    sock.on('face:stop', (m) => (!m.from || m.from === this.from) && this._drop());
    sock.on('face:signal', (m) => {
      if (m.signal?.type === 'offer') this._accept(m.from);
      if (m.from === this.from) this.peer?.signal(m.signal);
    });
  }

  _accept(from) {
    this._drop();
    this.from = from;
    const peer = (this.peer = new window.SimplePeer({
      initiator: false,
      config: { iceServers: this.cfg.iceServers || [] },
      sdpTransform: (sdp) => sdpBitrate(sdp, FACE_KBPS),
    }));
    peer.on('signal', (signal) => this.sock.emit('face:signal', { to: from, signal }));
    peer.on('stream', (stream) => {
      for (const r of peer._pc?.getReceivers() || []) if ('playoutDelayHint' in r) r.playoutDelayHint = 0;
      screenFace.set(stream);
    });
    const gone = () => this.peer === peer && this._drop();
    peer.on('close', gone);
    peer.on('error', (e) => { console.warn('face peer', e); gone(); });
  }

  _drop() {
    const p = this.peer;
    this.peer = null;
    this.from = null;
    try { p?.destroy(); } catch {}
    if (screenFace.stream) screenFace.set(null);
  }
}
