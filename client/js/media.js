// Chọn đường truyền theo cấu hình máy chủ (room:joined.mediaEngine): LiveKit (SFU) hoặc P2P (simple-peer).
// Hai bên có cùng giao diện Sharer / Viewer nên các trang không cần biết đang dùng loại nào.
import { Sharer, Viewer } from './rtc.js';

const load = (cfg) => (cfg.mediaEngine === 'livekit' ? import('./livekit.js') : null);

export async function createSharer(sock, cfg) {
  const lk = await load(cfg);
  return lk ? new lk.LiveKitSharer(sock, cfg) : new Sharer(sock, cfg);
}

export async function createViewer(sock, cfg, opts) {
  const lk = await load(cfg);
  return lk ? new lk.LiveKitViewer(sock, cfg, opts) : new Viewer(sock, cfg, opts);
}
