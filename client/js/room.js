import Alpine from '/vendor/alpine.js';
import { Socket } from './ws.js';
import { api, uploadWithProgress, fmtSize, teamTokenKey, STATUS_LABEL } from './common.js';
import { createSharer } from './media.js';
import { renderPage } from './pdf.js';

const teamId = decodeURIComponent(location.pathname.split('/')[2] || '');
const token = localStorage.getItem(teamTokenKey(teamId));
const userName = localStorage.getItem('hs_name') || '';
if (!token || !userName) location.replace('/?team=' + encodeURIComponent(teamId));

Alpine.data('room', () => ({
  team: null,
  ticker: '',
  online: false,
  userName,
  knockBanner: false,
  // share
  sharer: null,
  sharing: false,
  busyShare: false,
  shareError: '',
  hint: 'detail',
  viewers: [],
  localInfo: '',
  remoteStats: '',
  // tài liệu
  drag: false,
  progress: null,
  uploadError: '',
  linkInput: '',
  linkError: '',
  pdfError: '',
  lastBy: '',
  _assetKey: '',

  get status() { return this.team?.status || 'waiting'; },
  get statusText() {
    return { waiting: 'Chờ kiểm tra', checking: 'Kỹ thuật viên đang kiểm tra', onair: 'ON-AIR — Đang phát trực tiếp' }[this.status];
  },
  get file() { return this.team?.assets?.file || null; },
  get link() { return this.team?.assets?.link || null; },
  fmtSize,

  init() {
    if (!token) return;
    const sock = (this.sock = new Socket({ role: 'team', teamId, token, userName }));
    sock.on('connection', (v) => (this.online = v));
    sock.on('room:kicked', (m) => {
      localStorage.removeItem(teamTokenKey(teamId));
      alert(m.reason || 'Phiên đã hết hạn');
      location.replace('/?team=' + encodeURIComponent(teamId));
    });
    let creating = false;
    sock.on('room:joined', async (m) => {
      if (!this.sharer && !creating) {
        creating = true;
        try {
          const sharer = await createSharer(sock, m);
          sharer.__v_skip = true; // Alpine không bọc Proxy quanh đối tượng WebRTC / LiveKit (so sánh === sẽ sai)
          this.sharer = sharer;
        } catch (e) {
          this.shareError = e.message + ' — tải lại trang để thử lại.';
          return;
        } finally {
          creating = false;
        }
        this.sharer.onchange = (reason) => {
          this.sharing = !!this.sharer.stream;
          this.viewers = this.sharer.viewers;
          if (reason !== undefined) this.shareError = reason;
          if (!this.sharing) {
            this.$refs.local.srcObject = null;
            this.remoteStats = '';
          }
        };
      }
    });
    sock.on('room:state_update', (m) => {
      const prev = this.team?.status;
      this.ticker = m.state.ticker;
      this.team = m.state.teams.find((t) => t.id === teamId) || null;
      if (!this.team) return;
      if (this.team.status === 'checking' && prev && prev !== 'checking') this.knockBanner = true;
      if (this.team.status !== 'checking') this.knockBanner = false;
      if (this.linkInput === '' && this.link) this.linkInput = this.link.url;
      this.renderAsset();
    });
    sock.on('operator:knock', () => {
      this.knockBanner = true;
      try { navigator.vibrate?.(200); } catch {}
    });
    sock.on('slide:change', (m) => {
      this.lastBy = m.by ? `Trang ${m.page} — chuyển bởi ${m.by}` : '';
    });
    sock.on('webrtc:stats', (m) => {
      if (m.role !== 'operator' && this.remoteStats) return; // ưu tiên số liệu Operator
      const s = m.stats;
      this.remoteStats = `${s.w}×${s.h} · ${s.fps}fps · ${(s.kbps / 1000).toFixed(1)} Mbps${s.rtt != null ? ' · RTT ' + s.rtt + 'ms' : ''}`;
    });
    // cập nhật thông số luồng local
    setInterval(() => {
      const v = this.sharer?.stream?.getVideoTracks()[0];
      if (v) {
        const st = v.getSettings();
        const a = this.sharer.stream.getAudioTracks().length ? ' · có âm thanh' : ' · không âm thanh';
        this.localInfo = `${st.width}×${st.height} @ ${Math.round(st.frameRate || 0)}fps${a}`;
      }
    }, 1000);
    window.addEventListener('resize', () => { this._assetKey = ''; this.renderAsset(); });
  },

  async startShare() {
    this.shareError = '';
    this.busyShare = true;
    try {
      const stream = await this.sharer.start(this.hint);
      this.$refs.local.srcObject = stream;
    } catch (e) {
      if (e.name !== 'NotAllowedError') this.shareError = e.message;
    } finally {
      this.busyShare = false;
    }
  },
  stopShare() {
    this.sharer.stop();
  },

  // ---- tài liệu ----
  async pick(f) {
    if (!f) return;
    this.uploadError = '';
    if (!['application/pdf', 'video/mp4'].includes(f.type)) return (this.uploadError = 'Chỉ nhận file PDF hoặc MP4');
    this.progress = 0;
    try {
      await uploadWithProgress(`/api/teams/${teamId}/upload`, f, token, (p) => (this.progress = p));
    } catch (e) {
      this.uploadError = e.message;
    } finally {
      this.progress = null;
    }
  },
  async removeFile() {
    if (!confirm('Xóa file dự phòng?')) return;
    await api(`/api/teams/${teamId}/file`, { method: 'DELETE', token }).catch((e) => alert(e.message));
  },
  async saveLink() {
    this.linkError = '';
    try {
      await api(`/api/teams/${teamId}/link`, { method: 'POST', token, body: { url: this.linkInput.trim() } });
    } catch (e) {
      this.linkError = e.message;
    }
  },

  async renderAsset() {
    const f = this.file;
    const key = f ? `${f.url}#${this.team.page}` : this.link ? this.link.embed : '';
    if (key === this._assetKey) return;
    this._assetKey = key;
    this.pdfError = '';
    await this.$nextTick();
    if (f?.kind === 'pdf') {
      try {
        const n = await renderPage(this.$refs.pdf, f.url, this.team.page);
        if (n && n !== this.team.pageCount) this.sock.emit('slide:meta', { teamId, url: f.url, pageCount: n });
      } catch (e) {
        this.pdfError = 'Không đọc được PDF: ' + e.message;
      }
    } else if (f?.kind === 'mp4') {
      if (!this.$refs.mp4.src.endsWith(f.url)) this.$refs.mp4.src = f.url;
    } else if (this.link) {
      if (this.$refs.link.src !== this.link.embed) this.$refs.link.src = this.link.embed;
    }
  },
  go(delta) {
    this.sock.emit('slide:change', { teamId, delta });
  },
  onKey(e) {
    if (this.file?.kind !== 'pdf' || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') this.go(1);
    if (e.key === 'ArrowLeft' || e.key === 'PageUp') this.go(-1);
  },
}));

Alpine.start();
