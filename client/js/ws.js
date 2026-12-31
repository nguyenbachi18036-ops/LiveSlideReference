// WebSocket client nhẹ: tự kết nối lại (backoff), hàng đợi khi mất mạng, on/emit theo `type`.
export class Socket {
  constructor(joinPayload) {
    this.join = joinPayload; // gửi lại mỗi lần kết nối (chống reload / rớt mạng)
    this.handlers = new Map();
    this.queue = [];
    this.connected = false;
    this.retry = 0;
    this.id = null;
    this._open();
  }
  _open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = (this.ws = new WebSocket(`${proto}://${location.host}/ws`));
    ws.onopen = () => {
      this.retry = 0;
      ws.send(JSON.stringify({ type: 'room:join', ...this.join }));
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'room:joined') {
        this.id = m.id;
        this.connected = true;
        for (const q of this.queue.splice(0)) ws.send(q);
        this._fire('connection', true);
      }
      this._fire(m.type, m);
    };
    ws.onclose = (e) => {
      const was = this.connected;
      this.connected = false;
      if (was) this._fire('connection', false);
      if (e.code === 4001 || this.stopped) return; // bị kick: không kết nối lại
      const delay = Math.min(8000, 500 * 2 ** this.retry++);
      setTimeout(() => this._open(), delay);
    };
  }
  _fire(type, m) {
    for (const fn of this.handlers.get(type) || []) {
      try { fn(m); } catch (err) { console.error(type, err); }
    }
  }
  on(type, fn) {
    if (!this.handlers.has(type)) this.handlers.set(type, []);
    this.handlers.get(type).push(fn);
    return this;
  }
  off(type, fn) {
    const list = this.handlers.get(type);
    if (list) this.handlers.set(type, list.filter((f) => f !== fn));
  }
  emit(type, data = {}) {
    const s = JSON.stringify({ type, ...data });
    if (this.connected && this.ws.readyState === 1) this.ws.send(s);
    else if (type !== 'webrtc:stats') this.queue.push(s);
  }
  close() {
    this.stopped = true;
    this.ws?.close();
  }
}
