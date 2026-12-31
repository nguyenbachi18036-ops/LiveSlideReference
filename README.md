# Hybrid Stage

Web app cho cuộc thi thuyết trình **hybrid**: thí sinh ở xa share màn hình qua **WebRTC** về hiện trường (tới 60fps, bitrate cao), thay vì qua Zoom (vốn nén slide rất nặng). Luồng hình đi qua máy chủ **LiveKit** nếu đã cấu hình, hoặc đi thẳng P2P như bản cũ. Zoom chỉ còn dùng cho **mặt + tiếng**.

```
Thí sinh (Team Room) ──WebRTC 60fps──► Operator Dashboard (Preview + Scene Composer)
                     └─WebRTC────────► Program Output (fullscreen) ──HDMI──► GoStream / LED
Zoom Virtual Camera (máy hiện trường) ─► ghép lớp "mặt" trong Scene Composer / Program
```

| Trang | Đường dẫn | Ai dùng |
|---|---|---|
| Sảnh chờ | `/` | Thí sinh: chọn đội, nhập PIN 4 số |
| Phòng đội | `/room/:teamId` | Thí sinh: share màn hình, nộp PDF/MP4/link dự phòng, đồng bộ slide |
| Operator Dashboard | `/operator` | Kỹ thuật viên (mật khẩu tĩnh) |
| Program Output | `/program` (alias `/viewer`) | Màn hình sạch xuất HDMI |
| OBS Output | `/obs-output?token=…&bg=…` | Program cho OBS Browser Source (nền trong suốt / đen / xanh chroma) |

## Công nghệ
- **Server**: Node.js ≥ 18, Express 5, WebSocket thuần (`ws`), `multer`. Trạng thái giữ trong RAM + ghi `server/data/state.json` (chống reload/restart).
- **Client**: HTML + Alpine.js (ESM) + Tailwind (build sẵn thành `client/css/tw.css`, ~5KB gzip), vanilla JS modules.
- **WebRTC**: LiveKit (`livekit-client` + `livekit-server-sdk`), hoặc P2P bằng `simple-peer` (signaling qua WebSocket, STUN Google mặc định, TURN qua biến môi trường). Chọn bằng `MEDIA_ENGINE`.
- **PDF**: `pdf.js`, chỉ tải khi có PDF (lazy `import()`), render trước trang kế tiếp để chuyển slide tức thì.
- Thư viện client được phục vụ từ `node_modules` (`/vendor/*`) → không phụ thuộc CDN khi chạy.

Dung lượng JS tải ban đầu (gzip): Alpine ~17KB + simple-peer ~30KB + code app ~15KB + CSS ~6KB ≈ **70KB**. Program Output không dùng Alpine/Tailwind.

## Chạy development

```bash
cd hybrid-stage-app/server
cp .env.example .env          # đặt OPERATOR_PASSWORD
npm install
npm run dev                   # http://localhost:3000 (tự reload khi sửa server)
```

- `localhost` được trình duyệt coi là "secure context" nên share màn hình chạy được không cần HTTPS.
- Sửa giao diện có dùng class Tailwind mới → chạy `npm run build:css` (hoặc `npm run watch:css` khi đang code).
- Lần chạy đầu tạo sẵn 2 đội mẫu: **Đội 01 / PIN 1234**, **Đội 02 / PIN 5678**. Sửa/xóa/thêm trong Operator → nút **Sửa**.

### HTTPS trong mạng LAN (tự động)
Server luôn chạy thêm HTTPS ở cổng `3001` (đổi bằng `HTTPS_PORT`, `0` = tắt) với chứng chỉ self-signed tự tạo trong `server/certs/`. Máy khác trong LAN mở `https://<IP-máy-chủ>:3001/`, lần đầu bấm **Nâng cao → Tiếp tục truy cập** là share màn hình được. Nếu thí sinh lỡ mở link `http://IP:3000`, Phòng đội hiện thanh đỏ để chuyển sang HTTPS (giữ nguyên đăng nhập PIN).

### HTTPS trong mạng LAN (mkcert, không còn cảnh báo)
Máy khác trong LAN truy cập bằng IP **bắt buộc HTTPS** mới share màn hình / mở camera được.

```bash
# cài mkcert: https://github.com/FiloSottile/mkcert
mkcert -install
mkcert -key-file key.pem -cert-file cert.pem localhost 127.0.0.1 192.168.1.50   # IP máy chủ
```
Trong `.env`: `SSL_KEY=./key.pem` và `SSL_CERT=./cert.pem` → server tự chạy HTTPS. (Máy khác cần cài CA của mkcert, hoặc dùng Cloudflare Tunnel bên dưới.)

## LiveKit (khuyến nghị)
Với LiveKit, thí sinh chỉ gửi **một** luồng lên máy chủ, còn Operator, Program và OBS cùng nhận từ đó. Hình vẫn chạy khi máy chủ Hybrid Stage khởi động lại giữa chừng.

1. Tạo dự án tại [cloud.livekit.io](https://cloud.livekit.io) (gói miễn phí đủ để thử), vào **Settings → Keys** tạo khóa.
2. Điền vào `server/.env` rồi khởi động lại server:
```
LIVEKIT_URL=wss://ten-du-an.livekit.cloud
LIVEKIT_API_KEY=...
LIVEKIT_API_SECRET=...
```
3. Cửa sổ server in `Truyền hình qua LiveKit: ...` là đã bật. Chưa điền thì app tự dùng P2P.

- **Có sự cố LiveKit:** đặt `MEDIA_ENGINE=p2p`, khởi động lại server, các trang tải lại (F5).
- **Tự dựng máy chủ:** theo [hướng dẫn của LiveKit](https://docs.livekit.io/transport/self-hosting/vm.md), cần tên miền và chứng chỉ thật. App chỉ cần đổi 3 dòng trên.
- **Thử trên máy phát triển:** chạy `livekit-server --dev`, đặt `LIVEKIT_URL=ws://localhost:7880`, khóa `devkey`, bí mật `secret`.
- `LIVEKIT_API_SECRET` chỉ nằm trên server. Trình duyệt nhận token hạn 5 phút, đội chỉ được phát màn hình, Program/OBS chỉ được xem.

## Deploy cho sự kiện (Cloudflare Tunnel — khuyến nghị)
Thí sinh ở xa cần một URL HTTPS công khai. Cách nhanh nhất: chạy server trên máy hiện trường + Cloudflare Tunnel.

```bash
cd hybrid-stage-app/server && npm ci --omit=dev && npm start
# cửa sổ khác:
cloudflared tunnel --url http://localhost:3000          # URL tạm *.trycloudflare.com
# hoặc tunnel cố định với domain riêng:
cloudflared tunnel login
cloudflared tunnel create hybrid-stage
cloudflared tunnel route dns hybrid-stage stage.ten-mien.vn
cloudflared tunnel run --url http://localhost:3000 hybrid-stage
```
Cloudflare hỗ trợ WebSocket sẵn. Tunnel chỉ chở trang web và lệnh điều khiển; luồng video đi qua LiveKit, hoặc đi thẳng peer-to-peer (hay qua TURN) ở kiểu P2P.

Chạy nền bằng `pm2 start index.js --name hybrid-stage` hoặc systemd nếu cần.

### TURN server (chỉ cần cho kiểu P2P)
Thí sinh dùng 4G / mạng công ty có firewall thường không kết nối P2P được. Đặt trong `.env`:
```
TURN_SERVER_URL=turn:turn.example.com:3478,turns:turn.example.com:443?transport=tcp
TURN_USERNAME=...
TURN_CREDENTIAL=...
```
Có thể dùng Metered / Cloudflare Calls TURN / tự dựng coturn.

## Quy trình vận hành tại hiện trường
1. **Máy hiện trường** (có Zoom + màn hình ngoài nối HDMI → GoStream):
   - Mở Zoom, bật **Zoom Virtual Camera** (hoặc capture card nhận tín hiệu Zoom) để có nguồn "mặt".
   - Mở `/operator`, đăng nhập. Bấm **↻ Quét camera** và chọn camera Zoom (tự chọn nếu tên có chữ "Zoom").
   - Bấm **↗ Mở Program Output**, kéo cửa sổ sang màn hình ngoài, bấm **F** (hoặc double-click) để fullscreen. Program dùng chung đăng nhập với Operator trên cùng trình duyệt.
   - Nên chạy Chrome với `--autoplay-policy=no-user-gesture-required` để Program phát tiếng ngay; nếu không, click 1 lần vào cửa sổ Program để bật tiếng.
   - **Đưa vào OBS Studio** (thay cho/song song với HDMI): bấm **🎥 OBS Output** → chọn nền → **Copy URL**. Trong OBS: *Sources → + → Browser*, dán URL, Width 1920 × Height 1080, bật *Control audio via OBS*, bỏ *Shutdown source when not visible*. URL chứa token **chỉ-xem** (`pg.…`, không điều khiển được Operator), tự hết hạn khi đổi `OPERATOR_PASSWORD`. Nền mặc định trong suốt: phần không có slide/mặt xuyên thấu để chồng lên camera trong OBS; `bg=black` / `bg=green` / `bg=#rrggbb` cho nền màu.
2. **Thí sinh** vào `/`, chọn đội, nhập tên + PIN → Team Room. Nộp file PDF/MP4 hoặc link Canva/Google Slides dự phòng, rồi **Bắt đầu Share Màn Hình** (chọn tab trình chiếu, tick "Chia sẻ âm thanh" nếu có video).
3. **Kỹ thuật viên**:
   - **Gõ cửa** (phím `1`–`9`) đội sắp thi → xem ở PREVIEW, đội nhận thông báo, đèn chuyển vàng. Program **không bị ảnh hưởng**, đồng thời Program **preload ngầm** PDF/MP4 + giữ sẵn kết nối WebRTC của đội đó.
   - Chọn bố cục (Slide lớn + mặt nhỏ / Side-by-side / Toàn màn hình), kéo thả lớp để chỉnh vị trí, kéo góc xanh để đổi kích thước (giữ Shift: tỉ lệ 16:9).
   - **PUSH TO PROGRAM** (`Ctrl+Enter`) với transition Fade/Cut. Đèn đội chuyển đỏ nhấp nháy ON-AIR.
   - Mạng thí sinh giật → **Nguồn PGM**: chuyển tức thì sang File PDF/MP4 hoặc Link. Dùng **◀ Prev / Next ▶** (hoặc phím ←/→) để lật slide giúp đội.
   - **Cắt đen** (`Ctrl+.`) giữa các phần thi. Nếu đã đặt **Ảnh chờ**, Program hiện ảnh chờ thay cho màn hình đen.
   - Mục **Giao diện Program**: upload **Ảnh chờ** và **Ảnh nền** (Side-by-side, bật ô "Ảnh nền" trong Bố cục), kéo **Đổ bóng** để tách khung slide/mặt khỏi nền, kéo **Sáng nền** để làm tối nền quá sáng. Thay đổi lên Program ngay lập tức.
4. Sau sự kiện: **Dọn dẹp sau sự kiện** trên Operator, hoặc tắt server rồi `npm run cleanup` (`--all` để xóa luôn danh sách đội). Ảnh chờ / ảnh nền (`uploads/_look/`) được giữ lại.

## Biến môi trường
Xem `server/.env.example`. Quan trọng: `OPERATOR_PASSWORD` (bắt buộc), `LIVEKIT_*`, `MEDIA_ENGINE`, `SHARE_CODEC`, `SESSION_TTL_HOURS` (mặc định 72 giờ), `OBS_TOKEN_TTL_DAYS` (mặc định 30 ngày, hết hạn thì copy lại URL OBS), `TRUST_PROXY`, `TURN_*`, `VIDEO_BITRATE_KBPS` (mặc định 6000), `MAX_UPLOAD_MB` (mặc định 500).

## Sự kiện WebSocket
Tin nhắn JSON `{ "type": "...", ...payload }` qua `/ws`.

| Sự kiện | Chiều | Payload |
|---|---|---|
| `room:join` | client → server | `{ role: hall\|team\|operator\|program, teamId?, token?, userName? }` |
| `room:joined` | server → client | `{ id, role, mediaEngine, iceServers, videoBitrateKbps, shareCodec }` (Sảnh chỉ nhận `id`, `role`) |
| `room:state_update` | server → client | `{ state }` (lọc theo vai trò; chỉ Operator thấy PIN) |
| `operator:knock` | op → server → team, program | `{ teamId }` |
| `operator:push_program` | op → server → program, op | `{ scene }` (`null` = màn đen) |
| `operator:switch_source` | op → server | `{ teamId, source: webrtc\|file\|link }` |
| `operator:media` | op → program | `{ teamId, action: play\|pause\|restart }` (MP4) |
| `slide:change` | team/op → mọi bên | `{ teamId, page }` hoặc `{ teamId, delta: ±1 }` |
| `ticker:update` | op → server | `{ text }` |
| `share:start` / `share:stop` | team → server | |
| `livekit:token` | team/op/program ⇄ server | xin và nhận `{ url, token }` vào phòng LiveKit |
| `share:viewing` | op/program → team | `{ teamId, on }` |
| `webrtc:request` | op/program → người share | `{ teamId }` |
| `webrtc:offer` / `webrtc:answer` / `webrtc:ice_candidate` | relay | `{ to, signal }` → `{ from, teamId, signal }` |
| `webrtc:stats` | viewer → team | `{ teamId, stats }` (độ phân giải / fps / Mbps hiển thị cho đội) |

## Cấu trúc thư mục
```
hybrid-stage-app/
├── server/
│   ├── index.js           # Express + WebSocket hub + API
│   ├── roomManager.js     # trạng thái phòng, knock / on-air, ghi JSON
│   ├── uploadHandler.js   # multer PDF/MP4, chuyển link Canva/Google Slides sang embed
│   ├── livekit.js        # chọn LiveKit / P2P, cấp token LiveKit
│   ├── test/              # npm test
│   ├── auth.js            # token HMAC cho đội (PIN) và operator
│   ├── scripts/cleanup.js # dọn dẹp sau sự kiện
│   ├── tailwind.css       # nguồn Tailwind → client/css/tw.css
│   ├── data/              # state.json, secret.key (tự tạo)
│   └── uploads/           # file dự phòng của các đội
└── client/
    ├── hall.html  room.html  operator.html  program.html
    ├── css/  (tw.css build sẵn, app.css)
    └── js/   (ws, media → livekit | rtc, stage, pdf, common + 1 file mỗi trang)
```

## Giới hạn đã biết
- Người share gửi 1 luồng ~6 Mbps khi dùng LiveKit. Ở kiểu P2P phải gửi riêng cho từng nơi xem (Operator, Program, OBS). Thí sinh mạng yếu: giảm `VIDEO_BITRATE_KBPS`.
- Link Canva / Google Slides chạy trong iframe: không điều khiển Prev/Next từ xa được (giới hạn của nhà cung cấp); dùng PDF khi cần Operator lật slide hộ.
- Share màn hình chỉ chạy trên trình duyệt desktop (Chrome/Edge khuyến nghị).
