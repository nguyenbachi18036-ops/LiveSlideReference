// Tiện ích dùng chung cho các trang.
export const STATUS_LABEL = {
  waiting: 'Chờ kiểm tra',
  checking: 'Đang kiểm tra',
  onair: 'ON-AIR',
};
export const SOURCE_LABEL = { webrtc: 'Share màn hình', file: 'File dự phòng', link: 'Link nhúng' };

export async function api(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body && !(body instanceof FormData) ? JSON.stringify(body) : body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Lỗi ' + res.status), { status: res.status });
  return data;
}

/** Upload có tiến độ (fetch chưa hỗ trợ progress upload). */
export function uploadWithProgress(url, file, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || 'Upload lỗi ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error('Mất kết nối khi upload'));
    const fd = new FormData();
    fd.append('file', file);
    xhr.send(fd);
  });
}

export const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');

export const teamTokenKey = (id) => 'hs_team_' + id;
export const OP_TOKEN_KEY = 'hs_operator';
