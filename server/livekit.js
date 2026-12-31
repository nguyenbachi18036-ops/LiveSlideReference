'use strict';
/**
 * LiveKit (SFU): cấp token vào phòng media và đuổi người khỏi phòng khi PIN đổi / đội bị xóa.
 * MEDIA_ENGINE = livekit | p2p. Bỏ trống → livekit nếu đã đặt đủ LIVEKIT_*, ngược lại dùng P2P như cũ.
 */
const { AccessToken, RoomServiceClient, TrackSource } = require('livekit-server-sdk');

// Token chỉ dùng lúc vào phòng; người đang ở trong phòng được LiveKit tự gia hạn.
const TOKEN_TTL_SEC = 5 * 60;

function createLiveKit(env = process.env) {
  const url = (env.LIVEKIT_URL || '').trim();
  const apiKey = (env.LIVEKIT_API_KEY || '').trim();
  const apiSecret = (env.LIVEKIT_API_SECRET || '').trim();
  const room = (env.LIVEKIT_ROOM || '').trim() || 'hybrid-stage';
  const configured = !!(url && apiKey && apiSecret);
  const wanted = (env.MEDIA_ENGINE || '').trim().toLowerCase();

  let engine = configured ? 'livekit' : 'p2p';
  if (wanted === 'p2p') engine = 'p2p';
  else if (wanted === 'livekit' && !configured) {
    console.warn('[!] MEDIA_ENGINE=livekit nhưng thiếu LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET — tạm dùng P2P.');
  } else if (wanted && wanted !== 'livekit') console.warn(`[!] MEDIA_ENGINE="${wanted}" không hợp lệ (livekit | p2p) — dùng ${engine}.`);

  const svc = engine === 'livekit' ? new RoomServiceClient(url.replace(/^ws/i, 'http'), apiKey, apiSecret) : null;
  const teamPrefix = (teamId) => `team:${teamId}:`;

  return {
    engine,
    url,
    room,
    /** conn = { id, role, teamId, name } đã xác thực qua WebSocket. */
    async token(conn) {
      const team = conn.role === 'team';
      const at = new AccessToken(apiKey, apiSecret, {
        identity: team ? teamPrefix(conn.teamId) + conn.id : `${conn.role}:${conn.id}`,
        name: conn.name || conn.role,
        ttl: TOKEN_TTL_SEC,
      });
      at.addGrant({
        room,
        roomJoin: true,
        canPublishData: false,
        // đội: chỉ được phát màn hình + tiếng màn hình; Operator/Program: chỉ được xem
        canPublish: team,
        ...(team ? { canPublishSources: [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] } : {}),
        canSubscribe: !team,
      });
      return { url, token: await at.toJwt() };
    },
    /** Ngắt mọi kết nối LiveKit của một đội. */
    async kickTeam(teamId) {
      if (!svc) return;
      try {
        const list = await svc.listParticipants(room);
        await Promise.all(list.filter((p) => p.identity.startsWith(teamPrefix(teamId))).map((p) => svc.removeParticipant(room, p.identity)));
      } catch (e) {
        if (e.status !== 404) console.warn('[!] LiveKit kickTeam:', e.message); // 404: phòng chưa có ai
      }
    },
  };
}

module.exports = { createLiveKit };
