'use strict';
/**
 * Upload file dự phòng (PDF / MP4) bằng multer, lưu tại UPLOAD_DIR/<teamId>/.
 * Upload mới sẽ ghi đè (xóa) file cũ của đội.
 */
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const ALLOWED = {
  'application/pdf': { ext: '.pdf', kind: 'pdf' },
  'video/mp4': { ext: '.mp4', kind: 'mp4' },
};

function createUploader(uploadDir, maxMB) {
  const storage = multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(uploadDir, req.params.teamId);
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename(req, file, cb) {
      const { ext } = ALLOWED[file.mimetype];
      cb(null, `${Date.now()}${ext}`);
    },
  });
  return multer({
    storage,
    limits: { fileSize: maxMB * 1024 * 1024, files: 1 },
    fileFilter(req, file, cb) {
      if (ALLOWED[file.mimetype]) cb(null, true);
      else cb(new Error('Chỉ chấp nhận file PDF hoặc MP4'));
    },
  }).single('file');
}

// Ảnh giao diện Program (ảnh chờ, ảnh nền Side-by-side) — lưu tại UPLOAD_DIR/_look/,
// thư mục này được giữ lại khi "Dọn dẹp sau sự kiện".
const LOOK_DIR = '_look';
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };

function createImageUploader(uploadDir, maxMB = 30) {
  const storage = multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(uploadDir, LOOK_DIR);
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename(req, file, cb) {
      cb(null, `${req.params.kind}-${Date.now()}${IMAGE_TYPES[file.mimetype]}`);
    },
  });
  return multer({
    storage,
    limits: { fileSize: maxMB * 1024 * 1024, files: 1 },
    fileFilter(req, file, cb) {
      if (IMAGE_TYPES[file.mimetype]) cb(null, true);
      else cb(new Error('Chỉ chấp nhận ảnh PNG, JPG, WEBP hoặc GIF'));
    },
  }).single('file');
}

function imageInfo(req) {
  const f = req.file;
  return {
    url: `/uploads/${LOOK_DIR}/${f.filename}`,
    name: Buffer.from(f.originalname, 'latin1').toString('utf8').slice(0, 120),
    size: f.size,
    at: Date.now(),
  };
}

function fileInfo(req) {
  const f = req.file;
  // multer giải mã tên file theo latin1 → đổi lại UTF-8 để giữ tiếng Việt
  const original = Buffer.from(f.originalname, 'latin1').toString('utf8');
  return {
    url: `/uploads/${req.params.teamId}/${f.filename}`,
    name: original.slice(0, 120),
    kind: ALLOWED[f.mimetype].kind,
    size: f.size,
    at: Date.now(),
  };
}

function removeFileByUrl(uploadDir, url) {
  if (!url || !url.startsWith('/uploads/')) return;
  const p = path.join(uploadDir, url.slice('/uploads/'.length));
  if (!p.startsWith(path.resolve(uploadDir))) return;
  fs.rm(p, { force: true }, () => {});
}

function cleanupAll(uploadDir) {
  if (!fs.existsSync(uploadDir)) return 0;
  let n = 0;
  for (const entry of fs.readdirSync(uploadDir)) {
    if (entry === '.gitkeep' || entry === LOOK_DIR) continue;
    fs.rmSync(path.join(uploadDir, entry), { recursive: true, force: true });
    n++;
  }
  return n;
}

/** Chuyển link Google Slides / Canva sang dạng nhúng. */
function toEmbedUrl(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const host = u.hostname;
  if (host === 'docs.google.com' && u.pathname.includes('/presentation/')) {
    const m = u.pathname.match(/\/presentation\/d\/(e\/)?([^/]+)/);
    if (!m) return null;
    const base = `https://docs.google.com/presentation/d/${m[1] || ''}${m[2]}/embed`;
    return { url: u.href, embed: `${base}?start=false&loop=false&delayms=600000&rm=minimal`, provider: 'gslides' };
  }
  if (host.endsWith('canva.com')) {
    const m = u.pathname.match(/\/design\/([^/]+)\/([^/]+)/);
    if (!m) return null;
    return { url: u.href, embed: `https://www.canva.com/design/${m[1]}/${m[2]}/view?embed`, provider: 'canva' };
  }
  return { url: u.href, embed: u.href, provider: 'other' };
}

module.exports = { createUploader, createImageUploader, imageInfo, fileInfo, removeFileByUrl, cleanupAll, toEmbedUrl };
