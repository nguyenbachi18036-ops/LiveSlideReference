// pdf.js được lazy-load: chỉ tải (~470KB) khi thực sự có file PDF cần hiển thị.
let libPromise = null;
function pdfjs() {
  if (!libPromise) {
    libPromise = import('/vendor/pdfjs/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
      return lib;
    });
  }
  return libPromise;
}

const docs = new Map(); // url -> Promise<PDFDocumentProxy>
export function loadPdf(url) {
  if (!docs.has(url)) {
    const p = pdfjs().then(
      (lib) =>
        lib.getDocument({
          url,
          cMapUrl: '/vendor/pdfjs-cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/vendor/pdfjs-fonts/',
        }).promise
    );
    p.catch(() => docs.delete(url));
    docs.set(url, p);
  }
  return docs.get(url);
}

// Cache trang đã render (canvas offscreen) để chuyển slide tức thì
const cache = new Map();
const CACHE_MAX = 12;

async function renderToBuffer(url, pageNum, w, h, cover = false) {
  const key = `${url}|${pageNum}|${w}x${h}|${cover ? 'cover' : 'contain'}`;
  if (cache.has(key)) return cache.get(key);
  const job = (async () => {
    const doc = await loadPdf(url);
    const n = Math.min(Math.max(1, pageNum), doc.numPages);
    const page = await doc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    // contain: vừa trong khung; cover: phủ kín khung (canvas lớn hơn, CSS object-fit: cover cắt phần thừa)
    const scale = (cover ? Math.max : Math.min)(w / vp1.width, h / vp1.height);
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.floor(vp.width));
    c.height = Math.max(1, Math.floor(vp.height));
    await page.render({ canvasContext: c.getContext('2d', { alpha: false }), viewport: vp, canvas: c }).promise;
    return c;
  })();
  cache.set(key, job);
  job.catch(() => cache.delete(key));
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  return job;
}

/**
 * Vẽ trang `pageNum` của `url` vào `canvas`, vừa khít khung hiển thị hiện tại (theo devicePixelRatio).
 * cover = true: render đủ lớn để phủ kín khung (chế độ Fill).
 * Trả về số trang của tài liệu. Tự render trước trang kế tiếp vào cache.
 */
export async function renderPage(canvas, url, pageNum, { prefetch = true, cover = false } = {}) {
  const box = canvas.parentElement?.getBoundingClientRect() || { width: 1280, height: 720 };
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(320, Math.round(box.width * dpr));
  const h = Math.max(180, Math.round(box.height * dpr));
  const token = (canvas._renderToken = (canvas._renderToken || 0) + 1);
  const buf = await renderToBuffer(url, pageNum, w, h, cover);
  if (token !== canvas._renderToken) return; // đã có lệnh vẽ mới hơn
  canvas.width = buf.width;
  canvas.height = buf.height;
  canvas.getContext('2d', { alpha: false }).drawImage(buf, 0, 0);
  const doc = await loadPdf(url);
  if (prefetch && pageNum < doc.numPages) renderToBuffer(url, pageNum + 1, w, h, cover).catch(() => {});
  return doc.numPages;
}

export async function pageCount(url) {
  return (await loadPdf(url)).numPages;
}
