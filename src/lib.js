// Shared helpers: loading, rendering, page ranges, zipping, downloads.
import { PDFDocument } from '@cantoo/pdf-lib';
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { zipSync } from 'fflate';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
export { pdfjs };

export const bytes = async (f) => new Uint8Array(await f.arrayBuffer());
export const baseName = (n) => n.replace(/\.[^.]+$/, '');
export const pdfBlob = (b) => new Blob([b], { type: 'application/pdf' });
export const out = (name, blob) => ({ name, blob });

export async function loadPdf(file, opts = {}) {
  try {
    return await PDFDocument.load(await bytes(file), opts);
  } catch (e) {
    if (/encrypt/i.test(e.message)) throw new Error(`"${file.name}" is password-protected. Use "Unlock PDF" first.`);
    throw new Error(`Could not read "${file.name}": ${e.message}. Try "Repair PDF".`);
  }
}

// pdf.js transfers the buffer it is given, so always hand it a copy.
export async function openPdfjs(fileOrBytes, password) {
  const data = fileOrBytes instanceof Uint8Array ? fileOrBytes.slice() : await bytes(fileOrBytes);
  return pdfjs.getDocument({ data, password }).promise;
}

export async function renderPage(doc, pageNo, scale = 1.5) {
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, viewport: vp }).promise;
  return canvas;
}

export const canvasBlob = (canvas, type = 'image/jpeg', q = 0.92) =>
  new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Canvas encode failed'))), type, q));

// Decode any browser-supported image (honours EXIF orientation) to a canvas.
export async function imageToCanvas(blob, maxSide = Infinity) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s);
  c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c;
}

// Embed any image blob into a pdf-lib document. PNG-like stays PNG (keeps alpha); everything else -> JPEG.
export async function embedImage(pdf, blob) {
  const c = await imageToCanvas(blob);
  const png = /png|gif|webp|svg/.test(blob.type);
  const b = await bytes(await canvasBlob(c, png ? 'image/png' : 'image/jpeg', 0.92));
  return png ? pdf.embedPng(b) : pdf.embedJpg(b);
}

// "1-3, 5, 8-" -> [0,1,2,4,7,8,...] (0-based). Empty / "all" -> every page.
export function parsePages(str, total) {
  return parseGroups(str, total).flat().filter((v, i, a) => a.indexOf(v) === i);
}

// "1-3, 4-6" -> [[0,1,2],[3,4,5]]
export function parseGroups(str, total) {
  const s = (str || '').trim().toLowerCase();
  if (!s || s === 'all') return [[...Array(total).keys()]];
  return s.split(/[,;]+/).filter((p) => p.trim()).map((part) => {
    const m = part.trim().match(/^(\d*)\s*(-?)\s*(\d*)$/);
    if (!m || (!m[1] && !m[3])) throw new Error(`Invalid page range "${part.trim()}"`);
    const a = m[1] ? +m[1] : 1;
    const b = m[2] ? (m[3] ? +m[3] : total) : a;
    if (a < 1 || b > total || a > b) throw new Error(`Page range "${part.trim()}" is outside 1-${total}`);
    return Array.from({ length: b - a + 1 }, (_, i) => a - 1 + i);
  });
}

export async function zip(files, name) {
  const entries = {};
  for (const f of files) {
    let n = f.name, i = 1;
    while (entries[n]) n = f.name.replace(/(\.[^.]+)?$/, `-${i++}$1`);
    entries[n] = [await bytes(f.blob), { level: 0 }];
  }
  return out(name, new Blob([zipSync(entries)], { type: 'application/zip' }));
}

export const maybeZip = async (files, name) => (files.length > 1 ? zip(files, name) : files[0]);

export function download({ name, blob }) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

export const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);

export const hexToRgb = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Group pdf.js text items into lines (by baseline), sorted top-to-bottom, left-to-right.
// Coordinates are in PDF points with y measured from the top of the page.
export async function pageLines(doc, pageNo) {
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = tc.items.filter((it) => it.str && it.str.trim()).map((it) => {
    const [x, y] = vp.convertToViewportPoint(it.transform[4], it.transform[5]);
    return { str: it.str, x, y, w: it.width, size: Math.hypot(it.transform[2], it.transform[3]) || 10 };
  });
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const it of items) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < it.size * 0.5);
    if (line) line.items.push(it);
    else lines.push({ y: it.y, items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.size = Math.max(...l.items.map((i) => i.size));
    l.text = l.items.reduce((t, it, i) => {
      const prev = l.items[i - 1];
      const gap = prev ? it.x - (prev.x + prev.w) : 0;
      return t + (prev && gap > it.size * 0.15 && !t.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str;
    }, '');
  }
  lines.sort((a, b) => a.y - b.y);
  lines.width = vp.width;
  lines.height = vp.height;
  return lines;
}
