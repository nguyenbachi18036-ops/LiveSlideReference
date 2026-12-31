import Alpine from '/vendor/alpine.js';
import { Socket } from './ws.js';
import { api, uploadWithProgress, OP_TOKEN_KEY } from './common.js';
import { createViewer } from './media.js';
import { Stage, TEMPLATES, defaultScene, fitOf, listCameras, moveAnim, withRectsOf } from './stage.js';
import { screenFace, listDisplays, captureDisplay, FaceSender } from './faceCapture.js';

const clone = (o) => JSON.parse(JSON.stringify(o));
// Các đối tượng nặng giữ ngoài Alpine (không cần reactive)
let sock, viewer, previewStage, programStage, faceSender;

Alpine.data('operator', () => ({
  token: localStorage.getItem(OP_TOKEN_KEY) || '',
  password: '',
  loginError: '',
  online: false,
  state: { teams: [], ticker: '', previewTeamId: null, programScene: null, look: null },
  // Giao diện Program: thanh trượt giữ giá trị cục bộ để kéo mượt, gửi lên server realtime
  lookShadow: 0,
  lookBrightness: 100,
  lookBlur: 0,
  lookUploading: '',
  lookError: '',
  _lookDragging: false,
  tickerInput: '',
  editMode: false,
  newTeam: { name: '', pin: '' },
  scene: Object.assign(defaultScene(), JSON.parse(localStorage.getItem('hs_scene') || '{}')),
  easings: [
    { id: 'ease-out', label: 'Ease-out' },
    { id: 'ease-in-out', label: 'Ease-in-out' },
    { id: 'spring', label: 'Spring' },
  ],
  cameras: [],
  faceDeviceId: '',
  // Capture màn hình làm khung mặt
  displays: null, // [{ index, label, width, height, isPrimary, isCurrent }] từ getScreenDetails(), null = không liệt kê được
  displaysNote: '',
  displayPicker: false,
  capturing: false,
  captureLabel: '',
  captureWarn: '',
  _prevCamera: null,
  previewStats: '',
  programStats: '',
  error: '',
  templates: [
    { id: 'pip', label: 'Slide lớn + mặt nhỏ' },
    { id: 'sbs', label: 'Side-by-side' },
    { id: 'full', label: 'Slide toàn màn hình' },
    { id: 'split60', label: 'Slide 60 | Mặt 40' },
    { id: 'face60', label: 'Mặt 60 | Slide 40' },
    { id: 'pipbr', label: 'Slide + mặt lớn ↘' },
    { id: 'pipbl', label: 'Slide + mặt lớn ↙' },
    { id: 'facefull', label: 'Mặt toàn màn hình + slide ↘' },
    { id: 'split50', label: 'Chia đôi 50/50' },
  ],
  fits: [
    { id: 'contain', label: 'Fit', hint: 'Giữ trọn khung hình, có viền đen' },
    { id: 'cover', label: 'Fill', hint: 'Phủ kín khung, cắt phần thừa ở giữa' },
  ],
  sources: [
    { id: 'webrtc', label: 'WebRTC' },
    { id: 'file', label: 'File PDF/MP4' },
    { id: 'link', label: 'Link nhúng' },
  ],
  _lastPreviewId: null,
  _lastProgramAt: null,

  get teams() { return this.state.teams; },
  get previewId() { return this.state.previewTeamId; },
  get programId() { return this.state.programScene?.teamId || null; },
  get previewTeam() { return this.teams.find((t) => t.id === this.previewId) || null; },
  get programTeam() { return this.teams.find((t) => t.id === this.programId) || null; },

  init() {
    this.faceDeviceId = this.scene.faceDevice?.deviceId || '';
    if (this.token) this.connect();
  },

  async login() {
    this.loginError = '';
    try {
      const { token } = await api('/api/operator/login', { method: 'POST', body: { password: this.password } });
      localStorage.setItem(OP_TOKEN_KEY, token);
      this.token = token;
      this.password = '';
      this.connect();
    } catch (e) {
      this.loginError = e.message;
    }
  },
  logout() {
    localStorage.removeItem(OP_TOKEN_KEY);
    location.reload();
  },

  connect() {
    sock = new Socket({ role: 'operator', token: this.token });
    sock.on('connection', (v) => (this.online = v));
    sock.on('room:kicked', () => this.logout());
    sock.on('error', (m) => (this.error = m.message));
    let creating = false;
    sock.on('room:joined', async (m) => {
      if (viewer || creating) return;
      creating = true;
      try {
        viewer = await createViewer(sock, m, { reportStats: true });
      } catch (e) {
        creating = false;
        this.error = e.message + ' — tải lại trang để thử lại.';
        return;
      }
      previewStage = new Stage(this.$refs.preview, { viewer, editable: true, muted: true, onEdit: () => this.saveScene() });
      programStage = new Stage(this.$refs.program, { viewer, muted: true });
      faceSender = new FaceSender(sock, { iceServers: m.iceServers });
      this.onState();
    });
    sock.on('room:state_update', (m) => {
      this.state = m.state;
      if (!this._lookDragging && m.state.look) {
        this.lookShadow = m.state.look.shadow;
        this.lookBrightness = m.state.look.bgBrightness;
        this.lookBlur = m.state.look.bgBlur ?? 0;
      }
      if (document.activeElement?.placeholder?.startsWith('Thông báo') !== true) this.tickerInput = m.state.ticker;
      this.onState();
    });
    sock.on('operator:media', (m) => programStage?.media(m.action));
    setInterval(() => {
      const f = (s) => (s ? `${s.w}×${s.h} ${s.fps}fps ${(s.kbps / 1000).toFixed(1)}Mbps${s.rtt != null ? ' ' + s.rtt + 'ms' : ''}` : '');
      const pv = this.previewTeam, pg = this.programTeam;
      this.previewStats = pv?.activeSource === 'webrtc' ? f(viewer?.stats(pv.id)) : '';
      this.programStats = pg?.activeSource === 'webrtc' ? f(viewer?.stats(pg.id)) : '';
    }, 1000);
    this.loadCameras(false);
  },

  onState() {
    if (!viewer) return;
    viewer.keepOnly([this.previewId, this.programId]);
    previewStage.setLook(this.localLook());
    programStage.setLook(this.state.look);
    // Preview
    const pv = this.previewTeam;
    if (this.previewId !== this._lastPreviewId) {
      this._lastPreviewId = this.previewId;
      previewStage.set(this.scene, pv ? clone(pv) : null);
    } else if (pv) previewStage.update(clone(pv));
    // Program monitor
    const ps = this.state.programScene;
    const pg = this.programTeam;
    if ((ps?.at || null) !== this._lastProgramAt) {
      this._lastProgramAt = ps?.at || null;
      // Move: monitor Program cũng trượt khung giống Program Output
      programStage.set(ps ? clone(ps) : null, pg ? clone(pg) : null, moveAnim(ps));
    } else if (pg) programStage.update(clone(pg));
  },

  // ---------- Scene composer ----------
  applyTemplate(id) {
    const t = TEMPLATES[id];
    const faceVisible = id === 'full' ? false : true;
    // giữ lựa chọn Fit/Fill Operator đã chọn cho từng khung khi đổi bố cục
    const keep = { slide: this.scene.slide?.fit, face: this.scene.face?.fit };
    // ảnh nền tùy chỉnh mặc định bật cho Side-by-side
    Object.assign(this.scene, clone(t), { template: id, bgImage: id === 'sbs' });
    this.scene.face.visible = faceVisible;
    for (const k of ['slide', 'face']) if (keep[k]) this.scene[k].fit = keep[k];
    // Move đang chọn → Preview trượt khung sang bố cục mới để Operator thấy trước hiệu ứng
    this.sceneChanged(moveAnim(this.scene));
  },
  fitOf(k) { return fitOf(this.scene, k); },
  /** Fit / Fill cho khung slide hoặc mặt (cũng bấm được trên nút FIT/FILL khi rê chuột vào khung trên Preview). */
  setFit(k, fit) {
    this.scene[k].fit = fit;
    this.sceneChanged();
  },
  sceneChanged(anim = null) {
    this.saveScene();
    previewStage?.set(this.scene, this.previewTeam ? clone(this.previewTeam) : null, anim);
  },
  /** Xem thử Move trên Preview: đặt khung về bố cục đang lên sóng rồi trượt tới bố cục Preview (đúng như khi PUSH). */
  previewMove() {
    if (!previewStage) return;
    const team = this.previewTeam ? clone(this.previewTeam) : null;
    const from = this.state.programScene || defaultScene();
    previewStage.set(withRectsOf(this.scene, from), team);
    requestAnimationFrame(() => previewStage.set(this.scene, team, moveAnim({ ...this.scene, transition: 'move' })));
  },
  saveScene() {
    localStorage.setItem('hs_scene', JSON.stringify(this.scene));
  },
  async loadCameras(ask) {
    try {
      if (ask) {
        const s = await navigator.mediaDevices.getUserMedia({ video: true });
        s.getTracks().forEach((t) => t.stop());
      }
      this.cameras = (await listCameras()).filter((c) => c.deviceId);
      if (!this.faceDeviceId) {
        const zoom = this.cameras.find((c) => /zoom/i.test(c.label));
        if (zoom) {
          this.faceDeviceId = zoom.deviceId;
          this.pickCamera();
        }
      }
    } catch (e) {
      this.error = 'Không truy cập được camera: ' + e.message;
    }
  },
  pickCamera() {
    const c = this.cameras.find((x) => x.deviceId === this.faceDeviceId);
    if (c && this.capturing) this.stopCapture(false);
    this.scene.faceDevice = c ? { kind: 'camera', deviceId: c.deviceId, label: c.label } : null;
    this.sceneChanged();
  },

  // ---------- Capture màn hình làm khung mặt (Zoom hiện mặt người nói ở màn hình phụ) ----------
  async openDisplayPicker() {
    this.error = '';
    this.captureWarn = '';
    this.displayPicker = true;
    this.displaysNote = 'Đang dò màn hình…';
    const r = await listDisplays((list) => (this.displays = list));
    this.displays = r.screens;
    this.displaysNote = r.screens
      ? ''
      : r.reason === 'unsupported'
        ? 'Trình duyệt không hỗ trợ liệt kê màn hình — bấm nút bên dưới và chọn màn hình trong hộp thoại của trình duyệt.'
        : 'Chưa được cấp quyền "Quản lý cửa sổ" (biểu tượng ổ khóa cạnh địa chỉ → Cho phép) — vẫn có thể chọn màn hình trong hộp thoại của trình duyệt.';
  },
  async captureScreen(d) {
    this.error = '';
    this.captureWarn = '';
    let res;
    try {
      res = await captureDisplay();
    } catch (e) {
      if (e.name !== 'NotAllowedError') this.error = 'Không capture được màn hình: ' + e.message;
      return;
    }
    const { stream, native } = res;
    this.displayPicker = false;
    // đối chiếu độ phân giải để đoán màn hình đã chọn trong hộp thoại Chrome
    const same = (this.displays || []).filter((x) => x.width === native.width && x.height === native.height);
    let label = d ? 'Display ' + d.index : '';
    if (native.surface && native.surface !== 'monitor') {
      this.captureWarn = 'Bạn đã chọn một cửa sổ/tab chứ không phải cả màn hình — vẫn dùng được, nhưng nên chọn tab "Toàn màn hình".';
      label = 'Cửa sổ';
    } else if (d && same.length && !same.some((x) => x.index === d.index)) {
      const guess = same.length === 1 ? same[0] : null;
      this.captureWarn = `Màn hình vừa chọn (${native.width}×${native.height}) không khớp Display ${d.index} (${d.width}×${d.height})` + (guess ? ` — có vẻ là Display ${guess.index}.` : '.') + ' Bấm "Đổi màn hình" nếu nhầm.';
      if (guess) label = 'Display ' + guess.index;
    } else if (!d) {
      label = same.length === 1 ? 'Display ' + same[0].index : 'Màn hình';
    }
    label += ` (${native.width}×${native.height})`;

    // dừng luồng cũ (không đổi scene), dùng luồng mới
    this._releaseCapture();
    const [track] = stream.getVideoTracks();
    track.addEventListener('ended', () => screenFace.stream === stream && this.stopCapture());
    screenFace.set(stream, { label, ...native });
    faceSender?.start(stream);
    this.capturing = true;
    this.captureLabel = label;
    if (this.scene.faceDevice?.kind !== 'screen') this._prevCamera = this.scene.faceDevice || null;
    this.scene.faceDevice = { kind: 'screen', deviceId: '', label };
    this.faceDeviceId = '';
    if (!this.scene.face.visible) this.scene.face.visible = true;
    this.sceneChanged();
  },
  _releaseCapture() {
    const s = screenFace.stream;
    if (!s) return;
    faceSender?.stop();
    screenFace.set(null);
    s.getTracks().forEach((t) => t.stop());
  },
  stopCapture(restore = true) {
    this._releaseCapture();
    this.capturing = false;
    this.captureLabel = '';
    this.captureWarn = '';
    if (restore && this.scene.faceDevice?.kind === 'screen') {
      // trả lại camera Zoom đã chọn trước đó (nếu có)
      this.scene.faceDevice = this._prevCamera;
      this.faceDeviceId = this._prevCamera?.deviceId || '';
      this.sceneChanged();
    }
  },

  // ---------- Giao diện Program: ảnh chờ, ảnh nền, đổ bóng, độ sáng, làm mờ ----------
  localLook() {
    return this.state.look ? { ...this.state.look, shadow: this.lookShadow, bgBrightness: this.lookBrightness, bgBlur: this.lookBlur } : null;
  },
  lookInput() {
    this._lookDragging = true;
    clearTimeout(this._lookTimer);
    this._lookTimer = setTimeout(() => (this._lookDragging = false), 600);
    previewStage?.setLook(this.localLook());
    sock.emit('operator:look', { shadow: this.lookShadow, bgBrightness: this.lookBrightness, bgBlur: this.lookBlur });
  },
  async uploadLook(kind, e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    this.lookError = '';
    if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) return (this.lookError = 'Chỉ nhận ảnh PNG, JPG, WEBP hoặc GIF');
    this.lookUploading = kind;
    try {
      await uploadWithProgress(`/api/look/${kind}/upload`, f, this.token);
    } catch (err) {
      this.lookError = err.message;
    } finally {
      this.lookUploading = '';
    }
  },
  async removeLook(kind) {
    this.lookError = '';
    await api('/api/look/' + kind, { method: 'DELETE', token: this.token }).catch((err) => (this.lookError = err.message));
  },

  // ---------- Điều khiển ----------
  knock(teamId) {
    sock.emit('operator:knock', { teamId });
  },
  moveTeam(teamId, dir) {
    sock.emit('operator:move_team', { teamId, dir });
  },
  setStatus(teamId, status) {
    sock.emit('operator:set_status', { teamId, status });
  },
  push() {
    if (!this.previewId) return;
    this.error = '';
    sock.emit('operator:push_program', { scene: { ...clone(this.scene), teamId: this.previewId } });
  },
  cutToBlack() {
    sock.emit('operator:push_program', { scene: null });
  },
  switchSource(teamId, source) {
    sock.emit('operator:switch_source', { teamId, source });
  },
  slide(teamId, delta) {
    sock.emit('slide:change', { teamId, delta });
  },
  mediaCmd(action) {
    sock.emit('operator:media', { teamId: this.programId, action });
  },
  previewMedia(action) {
    previewStage?.media(action);
  },
  sendTicker() {
    sock.emit('ticker:update', { text: this.tickerInput.trim() });
  },
  sourceAvailable(t, s) {
    if (!t) return false;
    if (s === 'webrtc') return true;
    if (s === 'file') return !!t.assets?.file;
    return !!t.assets?.link;
  },
  isPdf(t) { return t?.activeSource === 'file' && t.assets?.file?.kind === 'pdf'; },
  isMp4(t) { return t?.activeSource === 'file' && t.assets?.file?.kind === 'mp4'; },
  backupLabel(t) {
    const a = t.assets || {};
    return [a.file && a.file.kind.toUpperCase(), a.link && 'Link'].filter(Boolean).join(' + ');
  },

  // ---------- Quản lý đội ----------
  async addTeam() {
    try {
      await api('/api/teams', { method: 'POST', token: this.token, body: this.newTeam });
      this.newTeam = { name: '', pin: '' };
    } catch (e) { alert(e.message); }
  },
  async patchTeam(id, body) {
    try { await api('/api/teams/' + id, { method: 'PATCH', token: this.token, body }); }
    catch (e) { alert(e.message); }
  },
  async removeTeam(t) {
    if (!confirm(`Xóa đội "${t.name}" và file dự phòng của đội?`)) return;
    await api('/api/teams/' + t.id, { method: 'DELETE', token: this.token }).catch((e) => alert(e.message));
  },
  async cleanup() {
    if (!confirm('Dọn dẹp sau sự kiện: XÓA toàn bộ file upload, link, reset trạng thái các đội và cắt Program về đen. Tiếp tục?')) return;
    const r = await api('/api/cleanup', { method: 'POST', token: this.token }).catch((e) => alert(e.message));
    if (r) alert('Đã dọn dẹp ' + r.removed + ' thư mục upload.');
  },
  openProgram() {
    window.open('/program', 'hs_program', 'popup,width=1280,height=720');
  },

  // ---------- OBS Output: URL Browser Source có token chỉ-xem ----------
  obs: { open: false, token: '', bg: 'transparent', copied: false, error: '' },
  obsBgs: [
    { id: 'transparent', label: 'Trong suốt' },
    { id: 'black', label: 'Đen' },
    { id: 'green', label: 'Xanh lá (chroma)' },
  ],
  get obsUrl() {
    if (!this.obs.token) return '';
    const q = new URLSearchParams({ token: this.obs.token });
    if (this.obs.bg !== 'transparent') q.set('bg', this.obs.bg);
    return `${location.origin}/obs-output?${q}`;
  },
  async openObs() {
    this.obs.open = true;
    this.obs.copied = false;
    this.obs.error = '';
    try {
      this.obs.token = (await api('/api/operator/obs-token', { token: this.token })).token;
    } catch (e) {
      this.obs.error = e.message;
    }
  },
  previewObs() {
    if (this.obsUrl) window.open(this.obsUrl, 'hs_obs', 'popup,width=1280,height=720');
  },
  async copyObsUrl() {
    if (!this.obsUrl) return;
    try {
      await navigator.clipboard.writeText(this.obsUrl);
    } catch {
      // http qua IP LAN không có Clipboard API → chọn sẵn để Ctrl+C
      const i = document.createElement('textarea');
      i.value = this.obsUrl;
      document.body.appendChild(i);
      i.select();
      document.execCommand('copy');
      i.remove();
    }
    this.obs.copied = true;
    setTimeout(() => (this.obs.copied = false), 1500);
  },

  onKey(e) {
    if (!this.token || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); return this.push(); }
    if (e.ctrlKey && e.key === '.') { e.preventDefault(); return this.cutToBlack(); }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      const t = this.teams[Number(e.key) - 1];
      if (t) this.knock(t.id);
    }
    if (this.isPdf(this.programTeam) && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      this.slide(this.programId, e.key === 'ArrowRight' ? 1 : -1);
    }
  },
}));

Alpine.start();
