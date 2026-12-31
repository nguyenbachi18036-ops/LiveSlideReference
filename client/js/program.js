// Program Output: màn hình sạch xuất HDMI → GoStream / LED. Không UI, nền #000 (hoặc ảnh chờ khi chưa có đội lên sóng).
// Nhận lệnh từ Operator qua WebSocket, dựng scene với transition, preload đội được gõ cửa.
import { Socket } from './ws.js';
import { api, OP_TOKEN_KEY } from './common.js';
import { createViewer } from './media.js';
import { Stage, moveAnim, withRectsOf } from './stage.js';
import { loadPdf } from './pdf.js';
import { FaceReceiver } from './faceCapture.js';

// /obs-output (OBS Browser Source): OBS không dùng chung localStorage với trình duyệt → nhận token chỉ-xem qua ?token=
const OBS = location.pathname.startsWith('/obs-output');
const urlToken = new URLSearchParams(location.search).get('token');
const token = urlToken || localStorage.getItem(OP_TOKEN_KEY);
const $ = (s) => document.querySelector(s);

if (!token) showLogin();
else start();

function showLogin() {
  const box = $('#login');
  box.style.display = 'flex';
  box.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const { token } = await api('/api/operator/login', { method: 'POST', body: { password: box.querySelector('input').value } });
      localStorage.setItem(OP_TOKEN_KEY, token);
      // URL có token cũ/sai → bỏ token khỏi URL để dùng token vừa đăng nhập
      const u = new URL(location.href);
      u.searchParams.delete('token');
      location.replace(u.href);
    } catch (err) {
      box.querySelector('input').value = '';
      box.querySelector('input').placeholder = err.message;
    }
  };
}

function start() {
  const sock = new Socket({ role: 'program', token });
  let viewer = null;
  let stages = [];
  let front = 0;
  let preload = null;
  let state = null;
  let lastAt = undefined;
  let seq = 0;
  let knockedId = null;

  const teamOf = (id) => (id && state?.teams.find((t) => t.id === id)) || null;
  const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : null);

  sock.on('room:kicked', () => {
    if (!urlToken) localStorage.removeItem(OP_TOKEN_KEY);
    sock.close();
    showLogin();
  });

  let creating = false;
  sock.on('room:joined', async (m) => {
    if (viewer || creating) return;
    creating = true;
    try {
      viewer = await createViewer(sock, m);
    } catch (e) {
      console.error(e);
      return setTimeout(() => location.reload(), 3000); // Program không có ai ngồi trước máy → tự tải lại
    }
    stages = [new Stage($('#stageA'), { viewer, clean: true }), new Stage($('#stageB'), { viewer, clean: true })];
    stages[0].el.classList.add('front');
    preload = new Stage($('#preload'), { viewer, clean: true, muted: true });
    // khung mặt từ capture màn hình trên máy Operator (WebRTC nội bộ)
    new FaceReceiver(sock, { iceServers: m.iceServers });
    if (state) onState();
  });

  sock.on('room:state_update', (m) => {
    state = m.state;
    if (viewer) onState();
  });

  // Gõ cửa → preload ngầm tài liệu + luồng WebRTC của đội sắp lên sóng
  sock.on('operator:knock', (m) => {
    knockedId = m.teamId;
    if (viewer) onState();
  });
  sock.on('asset:update', (m) => {
    const t = teamOf(m.teamId);
    if (t?.assets?.file?.kind === 'pdf') loadPdf(t.assets.file.url).catch(() => {});
  });
  sock.on('operator:media', (m) => {
    if (m.teamId === state?.programScene?.teamId) stages[front].media(m.action);
  });

  function onState() {
    // giao diện chung: ảnh chờ khi chưa có đội lên sóng, ảnh nền Side-by-side, đổ bóng, độ sáng
    for (const st of stages) st.setLook(state.look);
    const scene = state.programScene || null;
    const pgmId = scene?.teamId || null;
    const pvwId = state.previewTeamId || knockedId;
    viewer.keepOnly([pgmId, pvwId]);

    // preload đội đang preview (nếu khác đội on-air): render sẵn PDF đúng kích thước, giữ sẵn kết nối WebRTC
    const pv = teamOf(pvwId);
    if (pv && pv.id !== pgmId) {
      preload.set({ teamId: pv.id, slide: { x: 0, y: 0, w: 100, h: 100, z: 1 }, face: { visible: false, x: 0, y: 0, w: 1, h: 1 } }, clone(pv));
      const f = pv.assets?.file;
      if (f?.kind === 'mp4') fetch(f.url, { headers: { Range: 'bytes=0-4000000' } }).catch(() => {}); // làm nóng cache
    } else preload.set(null, null);

    const at = scene?.at || null;
    if (at !== lastAt) {
      lastAt = at;
      transition(scene, clone(teamOf(pgmId)));
    } else if (pgmId) {
      stages[front].update(clone(teamOf(pgmId)));
    }
  }

  async function transition(scene, team) {
    const my = ++seq;
    const backIdx = 1 - front;
    const back = stages[backIdx];
    const cur = stages[front];
    // Move: các khung trượt + co giãn từ vị trí đang lên sóng sang bố cục mới
    const anim = moveAnim(scene);
    if (anim && cur.scene) {
      if (cur.team?.id === scene.teamId) {
        // cùng đội: tween ngay trên lớp đang lên sóng (video/PDF không bị dựng lại)
        cur.set(scene, team, anim);
        return;
      }
      // đội khác: dựng nội dung mới ở lớp sau tại đúng vị trí khung cũ, cắt sang, rồi tween tới vị trí mới
      await Promise.race([back.set(withRectsOf(scene, cur.scene), team), new Promise((r) => setTimeout(r, 1500))]);
      if (my !== seq) return;
      back.el.style.transition = 'none';
      back.el.style.zIndex = 2;
      cur.el.style.zIndex = 1;
      back.el.classList.add('front');
      front = backIdx;
      back.set(scene, team, anim);
      setTimeout(() => {
        if (my !== seq) return;
        cur.el.classList.remove('front');
        cur.set(null, null);
      }, 50);
      return;
    }
    // dựng scene mới ở lớp sau, chờ nội dung sẵn sàng (tối đa 1.5s)
    await Promise.race([back.set(scene, team), new Promise((r) => setTimeout(r, 1500))]);
    if (my !== seq) return; // đã có lệnh mới hơn
    if (OBS) back.unmute(); // OBS cho autoplay có tiếng → tiếng MP4 vào thẳng mixer OBS
    // Fade dùng duration; Move từ màn hình đen/ảnh chờ (chưa có khung để trượt) → fade theo thời lượng Move; Cut = 0; về đen: fade nhẹ
    const dur = !scene ? 400 : scene.transition === 'fade' ? scene.duration : anim ? anim.duration : 0;
    back.el.style.zIndex = 2;
    cur.el.style.zIndex = 1;
    back.el.style.transition = dur ? `opacity ${dur}ms ease-in-out` : 'none';
    back.el.offsetWidth; // reflow
    back.el.classList.add('front');
    front = backIdx;
    setTimeout(() => {
      if (my !== seq) return;
      cur.el.style.transition = 'none';
      cur.el.classList.remove('front');
      cur.set(null, null); // giải phóng lớp cũ
    }, dur + 50);
  }

  // Autoplay có tiếng cần 1 thao tác người dùng (hoặc chạy Chrome với --autoplay-policy=no-user-gesture-required)
  const unmute = () => stages.forEach((s) => s.unmute());
  addEventListener('pointerdown', unmute);
  addEventListener('keydown', (e) => {
    unmute();
    if (e.key === 'f' || e.key === 'F') toggleFs();
  });
  addEventListener('dblclick', toggleFs);
  function toggleFs() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  }

  // Giữ màn hình luôn sáng
  async function wake() {
    try { await navigator.wakeLock?.request('screen'); } catch {}
  }
  wake();
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && wake());
}
