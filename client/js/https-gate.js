// Share màn hình (getDisplayMedia) chỉ chạy trong "secure context": HTTPS hoặc localhost.
// - Trang HTTPS: nhận lại token + tên đã chuyển sang từ trang HTTP (localStorage tách riêng theo cổng/giao thức).
// - Trang HTTP qua IP LAN: hiện banner mời chuyển sang https://<cùng host>:<cổng HTTPS>.
// Script thường (không phải module), nạp trong <head> TRƯỚC room.js để token có sẵn khi room.js đọc.
(function () {
  var HANDOFF = 'hs_handoff=';
  var h = location.hash.slice(1);
  if (window.isSecureContext && h.indexOf(HANDOFF) === 0) {
    try {
      var data = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(h.slice(HANDOFF.length))))));
      for (var k in data) if (/^hs_/.test(k) && typeof data[k] === 'string') localStorage.setItem(k, data[k]);
    } catch (e) {}
    history.replaceState(null, '', location.pathname + location.search);
    return;
  }
  if (window.isSecureContext) return;

  function handoffHash() {
    var data = {};
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (/^hs_/.test(k)) data[k] = localStorage.getItem(k);
    }
    return '#' + HANDOFF + encodeURIComponent(btoa(unescape(encodeURIComponent(JSON.stringify(data)))));
  }

  function show(port) {
    var url = 'https://' + location.hostname + ':' + port + location.pathname + location.search;
    var bar = document.createElement('a');
    bar.id = 'https-banner';
    bar.href = url;
    bar.addEventListener('click', function () { bar.href = url + handoffHash(); });
    bar.style.cssText =
      'display:block;position:sticky;top:0;z-index:9999;background:#dc2626;color:#fff;padding:12px 16px;' +
      'font:600 15px/1.4 system-ui,sans-serif;text-align:center;text-decoration:none;box-shadow:0 2px 8px rgba(0,0,0,.4)';
    bar.innerHTML =
      '⚠ Share màn hình yêu cầu HTTPS — <u>click để chuyển sang ' + url.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</u>' +
      '<div style="font-weight:400;font-size:13px;opacity:.9;margin-top:2px">Nếu trình duyệt báo "Kết nối không riêng tư": bấm Nâng cao → Tiếp tục truy cập (chứng chỉ tự ký của máy chủ sự kiện).</div>';
    var put = function () { document.body.insertBefore(bar, document.body.firstChild); };
    if (document.body) put(); else document.addEventListener('DOMContentLoaded', put);
  }

  fetch('/api/config')
    .then(function (r) { return r.json(); })
    .then(function (c) { if (c.httpsPort) show(c.httpsPort); })
    .catch(function () {});
})();
