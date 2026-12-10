'use strict';
// Dọn dẹp sau sự kiện: xóa toàn bộ file upload + reset tài liệu/trạng thái các đội (giữ danh sách đội & PIN).
// Chạy khi server đang TẮT:  npm run cleanup        (thêm --all để xóa luôn danh sách đội)
require('dotenv').config({ quiet: true });
const fs = require('fs');
const path = require('path');
const { cleanupAll } = require('../uploadHandler');

const root = path.resolve(__dirname, '..');
const UPLOAD_DIR = path.resolve(root, process.env.UPLOAD_DIR || 'uploads');
const DATA_DIR = path.resolve(root, process.env.DATA_DIR || 'data');
const stateFile = path.join(DATA_DIR, 'state.json');

const n = cleanupAll(UPLOAD_DIR);
console.log(`Đã xóa ${n} thư mục upload trong ${UPLOAD_DIR}`);

if (process.argv.includes('--all')) {
  fs.rmSync(stateFile, { force: true });
  console.log('Đã xóa toàn bộ trạng thái (danh sách đội sẽ được tạo lại mặc định).');
} else if (fs.existsSync(stateFile)) {
  const { RoomManager } = require('../roomManager');
  new RoomManager(stateFile).resetAfterEvent();
  console.log('Đã reset tài liệu & trạng thái các đội.');
}
