// Share màn hình qua LiveKit (SFU): người share gửi MỘT luồng lên máy chủ, Operator / Program / OBS nhận từ máy chủ.
// Cùng giao diện với Sharer / Viewer (P2P) trong rtc.js. Chỉ được nạp khi máy chủ bật LiveKit.
import { captureScreen, applyInboundStats } from './rtc.js';

const LK = await new Promise((resolve, reject) => {
  if (window.LivekitClient) return resolve(window.LivekitClient);
  const s = document.createElement('script');
  s.src = '/vendor/livekit-client.js';
  s.onload = () => resolve(window.LivekitClient);
  s.onerror = () => reject(new Error('Không tải được thư viện LiveKit'));
  document.head.appendChild(s);
});
const { Room, RoomEvent, Track, DisconnectReason, AudioPresets } = LK;

const backoff = (n) => Math.min(8000, 500 * 2 ** n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Xin token qua WebSocket (máy chủ cấp theo vai trò đã xác thực). */
function requestToken(sock) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      sock.off('livekit:token', got);
      fn(v);
    };
    const got = (m) => (m.error ? done(reject, new Error(m.error)) : done(resolve, m));
    const timer = setTimeout(() => done(reject, new Error('Máy chủ không phản hồi, kiểm tra kết nối mạng')), 10000);
    sock.on('livekit:token', got);
    sock.emit('livekit:token');
  });
}

/* ======================= Người share (Team Room) ======================= */
export class LiveKitSharer {
  constructor(sock, cfg) {
    this.sock = sock;
    this.cfg = cfg; // { videoBitrateKbps, shareCodec }
    this.stream = null;
    this.room = null;
    this.hint = 'detail';
    this.watching = new Map(); // viewerConnId -> role
    this.onchange = () => {};
    sock.on('share:viewing', (m) => {
      if (m.on) this.watching.set(m.from, m.role);
      else this.watching.delete(m.from);
      this.onchange();
    });
    sock.on('webrtc:close', (m) => this.watching.delete(m.from) && this.onchange());
    sock.on('share:replaced', () => this.stop(false, 'Một thành viên khác đã bắt đầu share, luồng của bạn đã dừng.'));
    // WS rớt rồi nối lại: hình vẫn chạy qua LiveKit, chỉ cần đăng ký lại trạng thái "đang share"
    sock.on('connection', (on) => {
      if (on && this.room) sock.emit('share:start');
    });
  }

  get viewers() {
    return this.stream ? [...this.watching.values()] : [];
  }

  async start(hint = 'detail') {
    const stream = await captureScreen();
    this.stream = stream;
    this.setHint(hint);
    stream.getVideoTracks()[0].addEventListener('ended', () => this.stream === stream && this.stop());
    try {
      await this._publish(stream);
    } catch (e) {
      if (this.stream === stream) this.stop();
      throw new Error('Không kết nối được máy chủ LiveKit: ' + e.message);
    }
    this.onchange();
    return stream;
  }

  async _publish(stream) {
    const { url, token } = await requestToken(this.sock);
    if (this.stream !== stream) return; // đã bấm dừng trong lúc chờ
    const room = new Room({ dynacast: true, adaptiveStream: false });
    try {
      await room.connect(url, token, { autoSubscribe: false });
      if (this.stream !== stream) return room.disconnect(false);
      const [video] = stream.getVideoTracks();
      const [audio] = stream.getAudioTracks();
      await room.localParticipant.publishTrack(video, {
        source: Track.Source.ScreenShare,
        videoCodec: this.cfg.shareCodec || 'vp8',
        screenShareEncoding: { maxBitrate: this.cfg.videoBitrateKbps * 1000, maxFramerate: 60, priority: 'high' },
        simulcast: false, // mọi nơi xem đều cần bản nét nhất → chỉ gửi một luồng
        scalabilityMode: 'L1T3', // chỉ có tác dụng với vp9 / av1
        degradationPreference: this._degradation(),
        stopMicTrackOnMute: false,
      });
      if (audio) {
        await room.localParticipant.publishTrack(audio, {
          source: Track.Source.ScreenShareAudio,
          audioPreset: AudioPresets.musicHighQualityStereo,
          dtx: false,
          red: false,
        });
      }
    } catch (e) {
      room.disconnect(false);
      throw e;
    }
    if (this.stream !== stream) return room.disconnect(false);
    this.room = room;
    room.on(RoomEvent.Disconnected, (reason) => this.room === room && this._lost(stream, reason));
    // rớt ngay giữa lúc phát xong và lúc gắn sự kiện
    if (room.state === 'disconnected') return this._lost(stream);
    this.sock.emit('share:start');
  }

  /** LiveKit tự nối lại khi mạng chập chờn; tới đây là đã mất hẳn → vào phòng lại với token mới, giữ nguyên luồng capture. */
  async _lost(stream, reason) {
    this.room = null;
    if (reason === DisconnectReason.PARTICIPANT_REMOVED) return this.stop(true, 'Kỹ thuật viên đã ngắt luồng share của bạn.');
    this.onchange('Mất kết nối, đang nối lại…');
    for (let n = 0; this.stream === stream; n++) {
      await sleep(backoff(n));
      if (this.stream !== stream) return;
      try {
        await this._publish(stream);
        return this.onchange('');
      } catch (e) {
        console.warn('LiveKit nối lại', e);
      }
    }
  }

  _degradation() {
    return this.hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
  }

  setHint(hint) {
    this.hint = hint;
    const v = this.stream?.getVideoTracks()[0];
    if (v && 'contentHint' in v) v.contentHint = hint;
    this.room?.localParticipant.getTrackPublication(Track.Source.ScreenShare)?.track?.setDegradationPreference(this._degradation());
  }

  stop(notify = true, reason) {
    const { room, stream } = this;
    this.room = null;
    this.stream = null;
    stream?.getTracks().forEach((t) => t.stop());
    room?.disconnect();
    if (notify) this.sock.emit('share:stop');
    this.onchange(reason);
  }
}

/* ======================= Người xem (Operator / Program / OBS) ======================= */
export class LiveKitViewer {
  constructor(sock, cfg, { reportStats = false } = {}) {
    this.sock = sock;
    this.cfg = cfg;
    this.wanted = new Set();
    this.entries = new Map(); // teamId -> { identity, stream, video, audio, stats }
    this.listeners = new Set();
    this.state = null;
    this.room = null;
    this._connecting = false;
    this._asked = new WeakMap(); // publication -> đã xin nhận luồng hay chưa

    sock.on('room:state_update', (m) => {
      this.state = m.state;
      this._sync();
    });
    // WS rớt không ảnh hưởng hình (hình đi qua LiveKit). Nối lại → có id mới, báo lại cho đội biết ai đang xem.
    sock.on('connection', (on) => {
      if (!on) return;
      for (const [teamId, e] of this.entries) if (e.stream) this._viewing(teamId, true);
      this._sync();
    });
    if (reportStats) setInterval(() => this._collectStats(), 2000);
    this._connect();
  }

  async _connect() {
    if (this._connecting) return;
    this._connecting = true;
    for (let n = 0; !this.room; n++) {
      const room = new Room({ adaptiveStream: false });
      try {
        const { url, token } = await requestToken(this.sock);
        const sync = () => this._sync();
        room
          .on(RoomEvent.TrackPublished, sync)
          .on(RoomEvent.TrackUnpublished, sync)
          .on(RoomEvent.ParticipantConnected, sync)
          .on(RoomEvent.ParticipantDisconnected, sync)
          .on(RoomEvent.TrackSubscribed, sync)
          .on(RoomEvent.TrackUnsubscribed, sync)
          .on(RoomEvent.Reconnected, sync)
          .on(RoomEvent.Disconnected, () => {
            if (this.room !== room) return;
            this.room = null;
            this._sync();
            this._connect();
          });
        await room.connect(url, token, { autoSubscribe: false });
        this.room = room;
      } catch (e) {
        console.warn('LiveKit', e);
        room.disconnect().catch(() => {});
        await sleep(backoff(n));
      }
    }
    this._connecting = false;
    this._sync();
  }

  want(teamId) {
    if (teamId && !this.wanted.has(teamId)) {
      this.wanted.add(teamId);
      this._sync();
    }
    return this.get(teamId);
  }
  unwant(teamId) {
    if (this.wanted.delete(teamId)) this._sync();
  }
  /** Chỉ giữ các đội trong danh sách. */
  keepOnly(ids) {
    const keep = new Set(ids.filter(Boolean));
    if (keep.size === this.wanted.size && [...keep].every((id) => this.wanted.has(id))) return;
    this.wanted = keep;
    this._sync();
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
  _viewing(teamId, on) {
    this.sock.emit('share:viewing', { teamId, on });
  }

  /** Người đang share của đội: ưu tiên người máy chủ ghi nhận, nếu không có thì người phát gần nhất. */
  _sharer(teamId) {
    const prefix = `team:${teamId}:`;
    const list = [...(this.room?.remoteParticipants.values() || [])].filter(
      (p) => p.identity.startsWith(prefix) && p.getTrackPublication(Track.Source.ScreenShare)
    );
    const official = this.state?.teams.find((t) => t.id === teamId)?.sharerId;
    return list.find((p) => p.identity === prefix + official) || list.sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0))[0] || null;
  }

  /** Đưa đăng ký nhận luồng về đúng với danh sách đội cần xem. Gọi lại bao nhiêu lần cũng được. */
  _sync() {
    const chosen = new Map();
    for (const teamId of this.wanted) {
      const p = this._sharer(teamId);
      if (p) chosen.set(p.identity, teamId);
    }
    for (const p of this.room?.remoteParticipants.values() || []) {
      const on = chosen.has(p.identity);
      for (const pub of p.trackPublications.values()) {
        if ((this._asked.get(pub) || false) === on) continue;
        this._asked.set(pub, on);
        pub.setSubscribed(on);
      }
    }
    const byTeam = new Map([...chosen].map(([identity, teamId]) => [teamId, this.room.remoteParticipants.get(identity)]));
    for (const teamId of new Set([...this.entries.keys(), ...byTeam.keys()])) this._refresh(teamId, byTeam.get(teamId));
  }

  /** Dựng lại MediaStream khi track hình/tiếng của đội thay đổi. */
  _refresh(teamId, p) {
    const old = this.entries.get(teamId);
    const videoTrack = p?.getTrackPublication(Track.Source.ScreenShare)?.track;
    const audioTrack = p?.getTrackPublication(Track.Source.ScreenShareAudio)?.track;
    const video = videoTrack?.mediaStreamTrack || null;
    const audio = audioTrack?.mediaStreamTrack || null;
    if (!video) {
      if (!old) return;
      this.entries.delete(teamId);
      this._viewing(teamId, false);
      this._fire(teamId, null);
      return;
    }
    if (old?.video === video) {
      // tiếng tới sau hoặc mất đi: sửa ngay trên stream đang phát, không dựng lại <video>
      if (old.audio !== audio) {
        if (old.audio) old.stream.removeTrack(old.audio);
        if (audio) old.stream.addTrack(audio);
        old.audio = audio;
      }
      return;
    }
    // giảm trễ tối đa: không giữ buffer phát lại
    videoTrack.setPlayoutDelay(0);
    audioTrack?.setPlayoutDelay(0);
    const e = { video, audio, receiver: videoTrack.receiver, stream: new MediaStream(audio ? [video, audio] : [video]), stats: null };
    this.entries.set(teamId, e);
    this._viewing(teamId, true);
    this._fire(teamId, e.stream);
  }

  async _collectStats() {
    for (const [teamId, e] of this.entries) {
      try {
        applyInboundStats(e, await e.receiver.getStats());
        if (e.stats) this.sock.emit('webrtc:stats', { teamId, stats: e.stats });
      } catch {}
    }
  }
}
