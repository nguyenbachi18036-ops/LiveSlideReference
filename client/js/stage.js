// Stage: bộ dựng scene dùng chung cho Preview / Program monitor (Operator) và Program Output.
// Scene = { teamId, template, slide:{x,y,w,h,z,visible}, face:{x,y,w,h,z,visible}, faceDevice, transition, duration, moveDuration, easing, audio, bgImage }
// transition: 'fade' (mặc định) | 'cut' | 'move' (các khung trượt + co giãn từ vị trí cũ sang vị trí mới; moveDuration 200–800ms, easing xem EASINGS)
// faceDevice = { kind:'camera', deviceId, label } (Zoom Virtual Camera) | { kind:'screen', label:'Display 2' } (capture màn hình, xem faceCapture.js)
// Look (giao diện chung, từ server) = { waitingImage, sceneBg, shadow 0–100, bgBrightness 0–150, bgBlur 0–40 }
// Toạ độ tính theo % khung 16:9.
import { renderPage } from './pdf.js';
import { screenFace } from './faceCapture.js';

// fit: 'contain' = Fit (giữ trọn khung hình, có viền đen) | 'cover' = Fill (phủ kín khung, cắt phần thừa ở giữa)
const S = (x, y, w, h, z = 1, fit = 'contain') => ({ x, y, w, h, z, visible: true, fit });
const F = (x, y, w, h, z = 2, fit = 'cover') => ({ x, y, w, h, z, visible: true, fit });
export const TEMPLATES = {
  pip: { slide: S(0, 0, 100, 100), face: F(74.5, 72.5, 24, 24) },
  sbs: { slide: S(1.5, 17, 65, 65), face: F(68, 29, 30.5, 42) },
  full: { slide: S(0, 0, 100, 100), face: { ...F(74.5, 72.5, 24, 24), visible: false } },
  // Slide 60% trái + mặt 40% phải (tràn viền)
  split60: { slide: S(0, 0, 60, 100), face: F(60, 0, 40, 100) },
  // Mặt 60% trái + slide 40% phải
  face60: { slide: S(60, 0, 40, 100), face: F(0, 0, 60, 100) },
  // Slide toàn màn hình + mặt PiP lớn (~28% bề rộng) góc dưới phải / dưới trái
  pipbr: { slide: S(0, 0, 100, 100), face: F(70.5, 70.5, 28, 28) },
  pipbl: { slide: S(0, 0, 100, 100), face: F(1.5, 70.5, 28, 28) },
  // Mặt toàn màn hình + slide PiP góc dưới phải (slide nằm trên)
  facefull: { slide: S(68.5, 68.5, 30, 30, 2), face: F(0, 0, 100, 100, 1) },
  // Chia đôi 50/50 theo chiều dọc: mỗi bên một khung đứng (hợp camera dọc / mặt cắt dọc)
  split50: { slide: S(0, 0, 50, 100), face: F(50, 0, 50, 100) },
};
export const DEFAULT_FIT = { slide: 'contain', face: 'cover' };
/** Chế độ hiển thị của khung: 'contain' (Fit) | 'cover' (Fill). Mặc định: slide Fit, mặt Fill. */
export const fitOf = (scene, k) => (['contain', 'cover'].includes(scene?.[k]?.fit) ? scene[k].fit : DEFAULT_FIT[k]);

export function defaultScene() {
  return { teamId: null, template: 'pip', ...structuredClone(TEMPLATES.pip), faceDevice: null, transition: 'fade', duration: 500, moveDuration: 500, easing: 'ease-out', audio: true, bgImage: false };
}

// Đường cong chuyển động cho transition "Move" (spring = cubic-bezier vượt đích nhẹ rồi về)
export const EASINGS = {
  'ease-out': 'cubic-bezier(0.22, 1, 0.36, 1)',
  'ease-in-out': 'cubic-bezier(0.65, 0, 0.35, 1)',
  spring: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
};
/** Tham số animation Move từ scene: { duration, easing } (hoặc null nếu không phải Move). */
export function moveAnim(scene) {
  if (scene?.transition !== 'move') return null;
  const duration = Math.max(200, Math.min(800, Number(scene.moveDuration) || 500));
  return { duration, easing: EASINGS[scene.easing] ? scene.easing : 'ease-out' };
}
/** Bản sao scene nhưng khung (vị trí, kích thước, hiện/ẩn) lấy từ scene `from` — điểm bắt đầu của Move. */
export function withRectsOf(scene, from) {
  const s = JSON.parse(JSON.stringify(scene));
  for (const k of ['slide', 'face']) {
    const r = from?.[k];
    if (r) Object.assign(s[k], { x: r.x, y: r.y, w: r.w, h: r.h, visible: r.visible });
  }
  // giữ ảnh nền của bố cục cũ ở điểm bắt đầu (không bị đen khi cắt sang lớp mới)
  if (from) s.bgImage = !!from.bgImage;
  return s;
}

// ---------- Camera mặt (Zoom Virtual Camera / capture card) ----------
const faceCache = new Map();
export async function listCameras() {
  const devs = await navigator.mediaDevices.enumerateDevices();
  return devs.filter((d) => d.kind === 'videoinput');
}
export function getFaceStream(dev) {
  if (!dev?.deviceId && !dev?.label) return Promise.resolve(null);
  const key = dev.deviceId || dev.label;
  if (faceCache.has(key)) return faceCache.get(key);
  const p = (async () => {
    let id = dev.deviceId;
    // deviceId có thể khác giữa các profile trình duyệt → dò lại theo tên
    const cams = await listCameras().catch(() => []);
    if (!cams.some((c) => c.deviceId === id) && dev.label) id = cams.find((c) => c.label === dev.label)?.deviceId || id;
    return navigator.mediaDevices.getUserMedia({
      video: { deviceId: id ? { exact: id } : undefined, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
      audio: false,
    });
  })();
  p.catch(() => faceCache.delete(key));
  faceCache.set(key, p);
  return p;
}

const pct = (v) => v + '%';
const once = (el, ev, ms) => new Promise((r) => { const t = setTimeout(r, ms); el.addEventListener(ev, () => { clearTimeout(t); r(); }, { once: true }); });

export class Stage {
  /**
   * @param {HTMLElement} el
   * @param {{ viewer, clean?:boolean, editable?:boolean, muted?:boolean, onEdit?:Function }} opts
   *   clean: không hiện chữ placeholder (Program Output)
   *   muted: luôn tắt tiếng (preview)
   */
  constructor(el, opts) {
    this.el = el;
    this.opts = opts;
    this.scene = null;
    this.team = null;
    this.slideKey = '';
    el.classList.add('stage');
    if (opts.editable) el.classList.add('editable');
    el.innerHTML = '';
    this.look = opts.look || null;
    // Lớp nền: ảnh nền Side-by-side khi có scene, ảnh chờ khi không có đội lên sóng
    this.bgEl = document.createElement('div');
    this.bgEl.className = 'bg';
    Object.assign(this.bgEl.style, { position: 'absolute', inset: '0', zIndex: '0', pointerEvents: 'none', overflow: 'hidden' });
    this.bgImg = document.createElement('img');
    this.bgImg.alt = '';
    Object.assign(this.bgImg.style, { width: '100%', height: '100%', objectFit: 'cover', display: 'none' });
    this.bgEl.appendChild(this.bgImg);
    el.appendChild(this.bgEl);
    this.slideEl = this._layer('slide', 'SLIDE');
    this.faceEl = this._layer('face', 'MẶT (ZOOM)');
    this.unsub = opts.viewer?.onStream((teamId, stream) => {
      if (teamId === this.team?.id && this._source() === 'webrtc') {
        this.slideKey = '';
        this._buildSlide();
      }
    });
    // luồng capture màn hình (lớp mặt) đổi → dựng lại lớp mặt
    this.unsubFace = screenFace.on(() => {
      if (this.scene?.faceDevice?.kind !== 'screen') return;
      this.faceKey = null;
      this.layout();
      this._buildFace();
    });
    this._ro = new ResizeObserver(() => {
      this._applyShadow();
      this._applyBgFilter();
      if (this._source() === 'file' && this.team?.assets?.file?.kind === 'pdf') this._renderPdf();
    });
    this._ro.observe(el);
  }

  _layer(name, label) {
    const d = document.createElement('div');
    d.className = 'layer';
    d.dataset.layer = name;
    d.dataset.label = label;
    this.el.appendChild(d);
    if (this.opts.editable) this._makeEditable(d, name);
    return d;
  }

  _source() {
    return this.team?.activeSource || 'webrtc';
  }

  /**
   * Đặt scene + dữ liệu đội; trả về Promise khi nội dung đã sẵn sàng hiển thị.
   * anim = { duration, easing } → các khung trượt/co giãn từ vị trí hiện tại sang vị trí mới (transition Move).
   */
  set(scene, team, anim = null) {
    const hadScene = !!this.scene;
    this.scene = scene;
    const teamChanged = team?.id !== this.team?.id;
    this.team = team;
    if (teamChanged) this.slideKey = '';
    const a = hadScene && scene ? anim : null;
    this._holdBg(a);
    this.layout(a);
    const p1 = this._buildSlide();
    const p2 = this._buildFace();
    const p3 = this._applyLook();
    return Promise.all([p1, p2, p3]);
  }

  /** Cập nhật giao diện chung (ảnh chờ, ảnh nền, đổ bóng, độ sáng). */
  setLook(look) {
    this.look = look || null;
    this._applyLook();
  }

  /**
   * Move: nếu bố cục mới không dùng ảnh nền (vd. Side-by-side → Slide lớn + mặt nhỏ) thì giữ ảnh nền đang hiện
   * suốt quá trình trượt khung (không lộ nền đen phía sau), hết animation mới mờ dần ảnh nền đi.
   */
  _holdBg(anim) {
    const cur = this.bgImg.dataset.url || '';
    const s = this.scene;
    const want = s?.bgImage ? this.look?.sceneBg?.url || '' : '';
    clearTimeout(this._bgHoldTimer);
    this.bgEl.style.transition = 'none';
    this.bgEl.style.opacity = '';
    if (!anim || !s || !cur || want === cur || want) {
      this._bgHold = null;
      return;
    }
    this._bgHold = cur;
    this._bgHoldTimer = setTimeout(() => {
      // khung đã tới vị trí mới → mờ dần ảnh nền cũ rồi mới bỏ hẳn
      this.bgEl.style.transition = 'opacity 250ms ease-out';
      this.bgEl.style.opacity = '0';
      this._bgHoldTimer = setTimeout(() => {
        this._bgHold = null;
        this.bgEl.style.transition = 'none';
        this._applyLook();
        this.bgEl.style.opacity = '';
      }, 270);
    }, anim.duration + 60);
  }

  _applyLook() {
    const l = this.look || {};
    const s = this.scene;
    const img = !s ? l.waitingImage : s.bgImage ? l.sceneBg : null;
    // đang giữ ảnh nền cũ trong lúc Move
    const url = s && this._bgHold ? this._bgHold : img?.url || '';
    let ready = Promise.resolve();
    if (this.bgImg.dataset.url !== url) {
      this.bgImg.dataset.url = url;
      if (url) {
        ready = once(this.bgImg, 'load', 1500);
        this.bgImg.src = url;
      } else this.bgImg.removeAttribute('src');
    }
    this.bgImg.style.display = url ? '' : 'none';
    this._applyBgFilter();
    this._applyShadow();
    return ready;
  }

  _applyBgFilter() {
    // độ sáng + làm mờ chỉ áp cho ảnh nền Side-by-side, ảnh chờ giữ nguyên
    const l = this.look || {};
    const on = !!(this.scene && this.bgImg.dataset.url);
    const br = on ? (l.bgBrightness ?? 100) : 100;
    // độ mờ lưu theo khung 1920 px → quy đổi theo bề rộng thực để monitor nhỏ và Program giống nhau
    const w = this.el.clientWidth || 1920;
    const bl = on ? ((l.bgBlur || 0) * w) / 1920 : 0;
    const f = [];
    if (br !== 100) f.push(`brightness(${br / 100})`);
    if (bl > 0) f.push(`blur(${bl.toFixed(1)}px)`);
    this.bgImg.style.filter = f.join(' ');
    // phóng nhẹ ảnh để mép mờ (trong suốt) nằm ngoài khung, không lộ viền đen
    this.bgImg.style.transform = bl > 0 ? `scale(${(1 + (bl * 3) / Math.max(1, Math.min(w, this.el.clientHeight || w))).toFixed(3)})` : '';
  }

  _applyShadow() {
    const k = this.scene ? (this.look?.shadow || 0) / 100 : 0;
    let v = '';
    if (k > 0) {
      // tính theo bề rộng khung để monitor nhỏ và Program lớn trông giống nhau
      const w = this.el.clientWidth || 1920;
      const blur = Math.round(w * 0.035 * k);
      const off = Math.round(w * 0.008 * k);
      v = `0 ${off}px ${blur}px rgba(0,0,0,${(0.35 + 0.5 * k).toFixed(2)})`;
    }
    this.slideEl.style.boxShadow = v;
    this.faceEl.style.boxShadow = v;
  }

  /** Cập nhật khi state đội đổi (trang, nguồn, tài liệu). */
  update(team) {
    if (!this.scene) return;
    const oldPage = this.team?.page;
    this.team = team;
    const p = this._buildSlide();
    if (this._source() === 'file' && team?.assets?.file?.kind === 'pdf' && team.page !== oldPage) this._renderPdf();
    return p;
  }

  /**
   * Đặt vị trí các khung theo scene. anim = { duration, easing }: tween left/top/width/height (CSS transition,
   * chạy trên compositor nên mượt cả khi đang phát video); khung xuất hiện/biến mất thì mờ dần tại chỗ.
   */
  layout(anim = null) {
    const s = this.scene;
    clearTimeout(this._animTimer);
    if (!s) {
      this._pdfFit = null;
      // không có scene (màn hình chờ / đen): ẩn khung để lộ ảnh chờ
      for (const el of [this.slideEl, this.faceEl]) Object.assign(el.style, { transition: 'none', opacity: '', display: 'none' });
      return;
    }
    // Program sạch: ẩn hẳn khung mặt nếu chưa chọn camera (tránh ô đen)
    const noFace = this.opts.clean && (!s.faceDevice || (s.faceDevice.kind === 'screen' && !screenFace.stream));
    // Fit / Fill từng khung (CSS object-fit theo data-fit, xem app.css)
    for (const k of ['slide', 'face']) this[k + 'El'].dataset.fit = fitOf(s, k);
    this.faceBtn && this._syncFitBtns();
    if (this._pdfFit !== fitOf(s, 'slide')) {
      this._pdfFit = fitOf(s, 'slide');
      if (this._source() === 'file' && this.team?.assets?.file?.kind === 'pdf') this._renderPdf();
    }
    const ms = anim?.duration || 0;
    const ease = EASINGS[anim?.easing] || EASINGS['ease-out'];
    // chốt style hiện tại làm điểm bắt đầu tween (khung vừa được đặt ở vị trí cũ trong cùng frame vẫn trượt đúng)
    if (ms) this.el.offsetWidth;
    for (const [el, r, hide] of [[this.slideEl, s.slide, false], [this.faceEl, s.face, noFace]]) {
      const show = r.visible !== false && !hide;
      const wasShown = el.style.display !== 'none';
      if (!ms) {
        Object.assign(el.style, { transition: 'none', opacity: '', left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h), zIndex: r.z ?? 1, display: show ? '' : 'none' });
        continue;
      }
      el.style.zIndex = r.z ?? 1;
      if (show && !wasShown) {
        // khung mới xuất hiện: đặt sẵn ở vị trí đích rồi mờ dần vào
        Object.assign(el.style, { transition: 'none', opacity: '0', display: '', left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) });
        el.offsetWidth; // reflow
        Object.assign(el.style, { transition: `opacity ${ms}ms ${EASINGS['ease-in-out']}`, opacity: '1' });
      } else if (!show && wasShown) {
        // khung biến mất: mờ dần tại chỗ rồi ẩn
        Object.assign(el.style, { transition: `opacity ${ms}ms ${EASINGS['ease-in-out']}`, opacity: '0' });
      } else if (show) {
        el.style.transition = ['left', 'top', 'width', 'height'].map((p) => `${p} ${ms}ms ${ease}`).join(', ') + `, opacity ${ms}ms linear`;
        Object.assign(el.style, { opacity: '1', left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) });
      }
    }
    this._animTimer = setTimeout(() => {
      // kết thúc: chốt trạng thái cuối, bỏ transition (để kéo-thả trên Preview không bị trễ), vẽ lại PDF đúng kích thước mới
      for (const [el, r, hide] of [[this.slideEl, s.slide, false], [this.faceEl, s.face, noFace]]) {
        const show = r.visible !== false && !hide;
        Object.assign(el.style, { transition: 'none', opacity: '', display: show ? '' : 'none' });
      }
      if (this._source() === 'file' && this.team?.assets?.file?.kind === 'pdf') this._renderPdf();
      this.opts.onAnimEnd?.();
    }, ms + 60);
  }

  _placeholder(text) {
    this.slideEl.innerHTML = '';
    if (this.opts.clean || !text) return;
    const p = document.createElement('div');
    p.className = 'placeholder';
    p.textContent = text;
    this.slideEl.appendChild(p);
  }

  _buildSlide() {
    const t = this.team;
    const src = this._source();
    const f = t?.assets?.file;
    const link = t?.assets?.link;
    const stream = src === 'webrtc' && t ? this.opts.viewer?.get(t.id) : null;
    const key = !t
      ? 'none'
      : src === 'webrtc'
        ? 'rtc:' + t.id + ':' + (stream?.id || (t.sharing ? 'pending' : 'none'))
        : src === 'file'
          ? 'file:' + (f?.url || 'none')
          : 'link:' + (link?.embed || 'none');
    const audio = !this.opts.muted && this.scene?.audio !== false;
    if (key === this.slideKey) {
      const v = this.slideEl.querySelector('video');
      if (v) v.muted = !audio;
      return Promise.resolve();
    }
    this.slideKey = key;
    this.slideEl.innerHTML = '';
    if (!t) return this._placeholder('Chưa chọn đội'), Promise.resolve();

    if (src === 'webrtc') {
      if (!stream) return this._placeholder(t.sharing ? 'Đang kết nối luồng share…' : 'Đội chưa share màn hình'), Promise.resolve();
      const v = document.createElement('video');
      v.className = 'contain';
      v.autoplay = true;
      v.playsInline = true;
      v.muted = !audio;
      v.srcObject = stream;
      this.slideEl.appendChild(v);
      this._play(v);
      return once(v, 'loadeddata', 1200);
    }
    if (src === 'file') {
      if (!f) return this._placeholder('Đội chưa có file dự phòng'), Promise.resolve();
      if (f.kind === 'pdf') {
        const c = document.createElement('canvas');
        this.slideEl.appendChild(c);
        return Promise.race([this._renderPdf(), new Promise((r) => setTimeout(r, 2500))]);
      }
      const v = document.createElement('video');
      v.className = 'contain';
      v.playsInline = true;
      v.preload = 'auto';
      v.muted = !audio;
      v.src = f.url;
      this.slideEl.appendChild(v);
      return once(v, 'loadeddata', 2000);
    }
    if (!link) return this._placeholder('Đội chưa có link dự phòng'), Promise.resolve();
    const fr = document.createElement('iframe');
    fr.src = link.embed;
    fr.allow = 'autoplay; fullscreen';
    this.slideEl.appendChild(fr);
    return once(fr, 'load', 2500);
  }

  async _renderPdf() {
    const c = this.slideEl.querySelector('canvas');
    const f = this.team?.assets?.file;
    if (!c || !f) return;
    try {
      await renderPage(c, f.url, this.team.page || 1, { cover: fitOf(this.scene, 'slide') === 'cover' });
    } catch (e) {
      console.warn('pdf', e);
      if (!this.opts.clean) this._placeholder('Không đọc được PDF');
    }
  }

  async _buildFace() {
    const s = this.scene;
    const want = s?.face?.visible ? s.faceDevice : null;
    const isScreen = want?.kind === 'screen';
    const key = !want ? '' : isScreen ? 'screen:' + (screenFace.stream?.id || 'none') : want.deviceId || want.label;
    if (key === this.faceKey) return;
    this.faceKey = key;
    this.faceEl.innerHTML = '';
    if (isScreen) {
      const stream = screenFace.stream;
      if (!stream) {
        if (!this.opts.clean) {
          const p = document.createElement('div');
          p.className = 'placeholder';
          p.textContent = 'Chưa capture màn hình (' + (want.label || 'Display') + ')';
          this.faceEl.appendChild(p);
        }
        return;
      }
      const v = document.createElement('video');
      v.className = 'cover';
      v.autoplay = true;
      v.playsInline = true;
      v.muted = true;
      v.srcObject = stream;
      this.faceEl.appendChild(v);
      this._play(v);
      await once(v, 'loadeddata', 1000);
      return;
    }
    if (!want) {
      if (s?.face?.visible && !this.opts.clean) {
        const p = document.createElement('div');
        p.className = 'placeholder';
        p.textContent = 'Chọn camera Zoom';
        this.faceEl.appendChild(p);
      }
      return;
    }
    try {
      const stream = await getFaceStream(want);
      if (this.faceKey !== key) return;
      const v = document.createElement('video');
      v.className = 'cover';
      v.autoplay = true;
      v.playsInline = true;
      v.muted = true;
      v.srcObject = stream;
      this.faceEl.appendChild(v);
      this._play(v);
      await once(v, 'loadeddata', 1000);
    } catch (e) {
      console.warn('face cam', e);
      if (!this.opts.clean) {
        const p = document.createElement('div');
        p.className = 'placeholder';
        p.textContent = 'Không mở được camera: ' + e.name;
        this.faceEl.appendChild(p);
      }
    }
  }

  _play(v) {
    v.play().catch(() => {
      // chính sách autoplay chặn tiếng → phát không tiếng, bật lại khi có thao tác
      v.muted = true;
      v.play().catch(() => {});
      Stage.needsGesture = true;
    });
  }

  /** Điều khiển video MP4 dự phòng. */
  media(action) {
    if (this._source() !== 'file') return;
    const v = this.slideEl.querySelector('video');
    if (!v) return;
    if (action === 'play') this._play(v);
    if (action === 'pause') v.pause();
    if (action === 'restart') { v.currentTime = 0; this._play(v); }
  }

  /** Bật tiếng sau khi người dùng click (autoplay policy). */
  unmute() {
    const v = this.slideEl.querySelector('video');
    if (v && !this.opts.muted && this.scene?.audio !== false) v.muted = false;
  }

  _syncFitBtns() {
    for (const k of ['slide', 'face']) {
      const b = this[k + 'Btn'];
      if (!b) continue;
      const cover = fitOf(this.scene, k) === 'cover';
      b.textContent = cover ? 'FILL' : 'FIT';
      b.title = cover ? 'Fill: phủ kín khung, cắt phần thừa — bấm để chuyển sang Fit' : 'Fit: giữ trọn khung hình (có viền đen) — bấm để chuyển sang Fill';
    }
  }

  _makeEditable(d, name) {
    const handle = document.createElement('div');
    handle.className = 'handle';
    // nút Fit/Fill: hiện khi rê chuột hoặc khung đang chọn
    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'fitbtn';
    this[name + 'Btn'] = fitBtn;
    fitBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    fitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!this.scene?.[name]) return;
      this.scene[name].fit = fitOf(this.scene, name) === 'cover' ? 'contain' : 'cover';
      this.layout();
      this.opts.onEdit?.(this.scene);
    });
    d.append(fitBtn, handle);
    this._syncFitBtns();
    // giữ handle + nút khi nội dung layer bị dựng lại
    new MutationObserver(() => {
      if (d.lastChild !== handle || handle.previousSibling !== fitBtn) d.append(fitBtn, handle);
    }).observe(d, { childList: true });

    d.addEventListener('pointerdown', (e) => {
      if (!this.scene) return;
      e.preventDefault();
      const resize = e.target === handle;
      const box = this.el.getBoundingClientRect();
      const r0 = { ...this.scene[name] };
      const sx = e.clientX, sy = e.clientY;
      this.el.querySelectorAll('.layer').forEach((l) => l.classList.toggle('selected', l === d));
      d.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const dx = ((ev.clientX - sx) / box.width) * 100;
        const dy = ((ev.clientY - sy) / box.height) * 100;
        const r = this.scene[name];
        if (resize) {
          r.w = Math.max(5, Math.min(100 - r0.x, r0.w + dx));
          // Shift: giữ tỉ lệ 16:9
          r.h = ev.shiftKey ? r.w : Math.max(5, Math.min(100 - r0.y, r0.h + dy));
        } else {
          r.x = snap(Math.max(-r0.w + 5, Math.min(95, r0.x + dx)), r0.w);
          r.y = snap(Math.max(-r0.h + 5, Math.min(95, r0.y + dy)), r0.h);
        }
        this.scene.template = 'custom';
        this.layout();
      };
      const up = () => {
        d.removeEventListener('pointermove', move);
        d.removeEventListener('pointerup', up);
        if (this.team?.assets?.file?.kind === 'pdf') this._renderPdf();
        this.opts.onEdit?.(this.scene);
      };
      d.addEventListener('pointermove', move);
      d.addEventListener('pointerup', up);
    });
  }

  destroy() {
    this.unsub?.();
    this.unsubFace?.();
    this._ro.disconnect();
    this.el.innerHTML = '';
  }
}

// hít mép khung (0 / 100) và căn giữa trong khoảng 1%
function snap(v, size) {
  for (const t of [0, 100 - size, (100 - size) / 2]) if (Math.abs(v - t) < 1) return t;
  return v;
}
