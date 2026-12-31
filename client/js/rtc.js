// WebRTC qua simple-peer (window.SimplePeer, nạp bằng <script src="/vendor/simplepeer.min.js">).
// Mô hình: người share (Team Room) là initiator, mở 1 peer cho mỗi viewer (Operator, Program).
// Signaling đi qua WebSocket: webrtc:request → webrtc:offer → webrtc:answer ⇄ webrtc:ice_candidate.

const sigType = (sig) =>
  sig.type === 'offer' ? 'webrtc:offer' : sig.type === 'answer' ? 'webrtc:answer' : 'webrtc:ice_candidate';

/** Nâng bitrate trong SDP (b=AS + x-google-*-bitrate cho Chrome) để tránh bị nén như Zoom. */
export function sdpBitrate(sdp, kbps) {
  const lines = sdp.split('\r\n');
  const out = [];
  let inVideo = false;
  const videoPts = new Set();
  for (const l of lines) {
    if (l.startsWith('m=')) {
      inVideo = l.startsWith('m=video');
      if (inVideo) l.split(' ').slice(3).forEach((p) => videoPts.add(p));
    }
    if (inVideo && l.startsWith('b=')) continue; // bỏ giới hạn cũ
    out.push(l);
    if (inVideo && l.startsWith('c=')) {
      out.push('b=AS:' + kbps, 'b=TIAS:' + kbps * 1000);
    }
  }
  return out
    .map((l) => {
      const m = l.match(/^a=fmtp:(\d+) (.*)$/);
      if (m && videoPts.has(m[1]) && !/apt=/.test(m[2]) && !/x-google/.test(m[2])) {
        return `${l};x-google-start-bitrate=${Math.round(kbps * 0.7)};x-google-max-bitrate=${kbps}`;
      }
      return l;
    })
    .join('\r\n');
}

async function tuneSenders(pc, kbps, hint) {
  for (const s of pc.getSenders()) {
    if (s.track?.kind !== 'video') continue;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = kbps * 1000;
    p.encodings[0].maxFramerate = 60;
    p.encodings[0].priority = 'high';
    p.encodings[0].networkPriority = 'high';
    p.degradationPreference = hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
    try {
      await s.setParameters(p);
    } catch (e) {
      console.warn('setParameters', e);
    }
  }
}

/** Mở hộp thoại share màn hình của trình duyệt (dùng chung cho P2P và LiveKit). */
export async function captureScreen() {
  if (!window.isSecureContext) throw new Error('Share màn hình cần HTTPS — bấm vào thanh đỏ trên cùng để chuyển sang link https://');
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Trình duyệt không hỗ trợ share màn hình (cần Chrome/Edge mới).');
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 60, max: 60 }, width: { ideal: 1920 }, height: { ideal: 1080 }, cursor: 'always' },
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    systemAudio: 'include',
  });
}

/* ======================= Người share (Team Room) ======================= */
export class Sharer {
  constructor(sock, cfg) {
    this.sock = sock;
    this.cfg = cfg; // { iceServers, videoBitrateKbps }
    this.peers = new Map(); // viewerConnId -> { peer, role }
    this.stream = null;
    this.hint = 'detail';
    this.onchange = () => {};
    sock.on('webrtc:request', (m) => this.stream && this._peer(m.from, m.role));
    const relay = (m) => this.peers.get(m.from)?.peer.signal(m.signal);
    sock.on('webrtc:answer', relay);
    sock.on('webrtc:ice_candidate', relay);
    sock.on('webrtc:close', (m) => this._close(m.from));
    sock.on('share:replaced', () => this.stop(false, 'Một thành viên khác đã bắt đầu share, luồng của bạn đã dừng.'));
    // mất kết nối WS → khi nối lại thì đăng ký share lại để viewer xin luồng mới
    sock.on('connection', (on) => {
      if (on && this.stream) {
        for (const id of [...this.peers.keys()]) this._close(id);
        sock.emit('share:start');
      }
    });
  }

  get viewers() {
    return [...this.peers.values()].filter((p) => p.connected).map((p) => p.role);
  }

  async start(hint = 'detail') {
    const stream = await captureScreen();
    this.stream = stream;
    this.setHint(hint);
    const [v] = stream.getVideoTracks();
    v.addEventListener('ended', () => this.stop());
    this.sock.emit('share:start');
    this.onchange();
    return stream;
  }

  setHint(hint) {
    this.hint = hint;
    const v = this.stream?.getVideoTracks()[0];
    if (v && 'contentHint' in v) v.contentHint = hint;
    for (const { peer } of this.peers.values()) if (peer._pc) tuneSenders(peer._pc, this.cfg.videoBitrateKbps, hint);
  }

  stop(notify = true, reason) {
    for (const id of [...this.peers.keys()]) this._close(id);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (notify) this.sock.emit('share:stop');
    this.onchange(reason);
  }

  _peer(viewerId, role) {
    this._close(viewerId);
    const kbps = this.cfg.videoBitrateKbps;
    const peer = new window.SimplePeer({
      initiator: true,
      stream: this.stream,
      config: { iceServers: this.cfg.iceServers },
      sdpTransform: (sdp) => sdpBitrate(sdp, kbps),
    });
    const entry = { peer, role, connected: false };
    this.peers.set(viewerId, entry);
    peer.on('signal', (sig) => this.sock.emit(sigType(sig), { to: viewerId, signal: sig }));
    peer.on('connect', () => {
      entry.connected = true;
      tuneSenders(peer._pc, kbps, this.hint);
      this.onchange();
    });
    peer.on('close', () => this._close(viewerId, peer));
    peer.on('error', (e) => {
      console.warn('peer error', e);
      this._close(viewerId, peer);
    });
  }

  _close(viewerId, onlyPeer) {
    const e = this.peers.get(viewerId);
    if (!e || (onlyPeer && e.peer !== onlyPeer)) return;
    this.peers.delete(viewerId);
    try {
      e.peer.destroy();
    } catch {}
    this.onchange();
  }
}

/** Đọc độ phân giải / fps / Mbps / RTT từ báo cáo getStats() của phía nhận, ghi vào e.stats. */
export function applyInboundStats(e, rep) {
  rep.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') {
      const now = r.timestamp;
      const prev = e._prev;
      const kbps = prev ? Math.round(((r.bytesReceived - prev.bytes) * 8) / (now - prev.t)) : 0;
      e._prev = { bytes: r.bytesReceived, t: now };
      e.stats = {
        w: r.frameWidth || 0,
        h: r.frameHeight || 0,
        fps: Math.round(r.framesPerSecond || 0),
        kbps,
        lost: r.packetsLost || 0,
        rtt: null,
      };
    }
    if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && e.stats) {
      e.stats.rtt = r.currentRoundTripTime ? Math.round(r.currentRoundTripTime * 1000) : null;
    }
  });
}

/* ======================= Người xem (Operator / Program) ======================= */
export class Viewer {
  constructor(sock, cfg, { reportStats = false } = {}) {
    this.sock = sock;
    this.cfg = cfg;
    this.wanted = new Set();
    this.entries = new Map(); // teamId -> { peer, sharerId, stream, requestedAt, stats }
    this.listeners = new Set();
    this.state = null;

    sock.on('webrtc:offer', (m) => this._onOffer(m));
    sock.on('webrtc:ice_candidate', (m) => {
      const e = this.entries.get(m.teamId);
      if (e?.peer && e.sharerId === m.from) e.peer.signal(m.signal);
    });
    sock.on('share:ended', (m) => {
      const e = this.entries.get(m.teamId);
      if (e && (!m.sharerId || e.sharerId === m.sharerId)) this._drop(m.teamId);
    });
    sock.on('webrtc:unavailable', (m) => {
      const e = this.entries.get(m.teamId);
      if (e && !e.peer) e.requestedAt = Date.now() - 5000; // thử lại sớm
    });
    sock.on('connection', (on) => {
      // kết nối WS mới = id mới → mọi peer cũ coi như mất
      for (const id of [...this.entries.keys()]) this._drop(id);
      if (on) this._sync();
    });
    sock.on('room:state_update', (m) => {
      this.state = m.state;
      this._sync();
    });
    this._timer = setInterval(() => this._sync(), 3000);
    if (reportStats) this._statsTimer = setInterval(() => this._collectStats(), 2000);
  }

  /** Đăng ký nhận luồng của đội. */
  want(teamId) {
    if (!teamId || this.wanted.has(teamId)) return this.get(teamId);
    this.wanted.add(teamId);
    this._sync();
    return this.get(teamId);
  }
  unwant(teamId) {
    this.wanted.delete(teamId);
    this._drop(teamId);
  }
  /** Chỉ giữ các đội trong danh sách. */
  keepOnly(ids) {
    const keep = new Set(ids.filter(Boolean));
    for (const id of [...this.wanted]) if (!keep.has(id)) this.unwant(id);
    for (const id of keep) this.want(id);
  }
  get(teamId) {
    return this.entries.get(teamId)?.stream || null;
  }
  stats(teamId) {
    return this.entries.get(teamId)?.stats || null;
  }
  onStream(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  _fire(teamId, stream) {
    for (const fn of this.listeners) fn(teamId, stream);
  }

  _sync() {
    if (!this.state || !this.sock.connected) return;
    for (const teamId of this.wanted) {
      const t = this.state.teams.find((x) => x.id === teamId);
      const e = this.entries.get(teamId);
      if (!t || !t.sharing || !t.sharerId) {
        if (e) this._drop(teamId);
        continue;
      }
      const stale = e && e.sharerId !== t.sharerId;
      const stuck = e && !e.stream && Date.now() - e.requestedAt > 10000;
      if (!e || stale || stuck) {
        if (e) this._drop(teamId);
        this.entries.set(teamId, { peer: null, sharerId: t.sharerId, stream: null, requestedAt: Date.now() });
        this.sock.emit('webrtc:request', { teamId });
      }
    }
  }

  _onOffer(m) {
    if (!this.wanted.has(m.teamId)) return this.sock.emit('webrtc:close', { to: m.from });
    let e = this.entries.get(m.teamId);
    if (e?.peer) this._drop(m.teamId, true);
    e = { peer: null, sharerId: m.from, stream: null, requestedAt: Date.now() };
    this.entries.set(m.teamId, e);
    const kbps = this.cfg.videoBitrateKbps;
    const peer = new window.SimplePeer({
      initiator: false,
      config: { iceServers: this.cfg.iceServers },
      sdpTransform: (sdp) => sdpBitrate(sdp, kbps),
    });
    e.peer = peer;
    peer.on('signal', (sig) => this.sock.emit(sigType(sig), { to: m.from, signal: sig }));
    peer.on('stream', (stream) => {
      e.stream = stream;
      // giảm trễ tối đa: không giữ buffer phát lại
      for (const r of peer._pc?.getReceivers() || []) if ('playoutDelayHint' in r) r.playoutDelayHint = 0;
      this._fire(m.teamId, stream);
    });
    const gone = () => {
      if (this.entries.get(m.teamId)?.peer === peer) this._drop(m.teamId);
    };
    peer.on('close', gone);
    peer.on('error', (err) => {
      console.warn('viewer peer error', err);
      gone();
    });
    peer.signal(m.signal);
  }

  _drop(teamId, silent) {
    const e = this.entries.get(teamId);
    if (!e) return;
    this.entries.delete(teamId);
    try {
      e.peer?.destroy();
    } catch {}
    if (e.stream && !silent) this._fire(teamId, null);
  }

  async _collectStats() {
    for (const [teamId, e] of this.entries) {
      const pc = e.peer?._pc;
      if (!pc || !e.stream) continue;
      try {
        const rep = await pc.getStats();
        applyInboundStats(e, rep);
        if (e.stats) this.sock.emit('webrtc:stats', { teamId, stats: e.stats });
      } catch {}
    }
  }
}
