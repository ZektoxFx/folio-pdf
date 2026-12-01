// Every tool: metadata + options schema + run(files, opts, ctx, editorState).
import {
  PDFDocument, StandardFonts, degrees, rgb, PDFName, PDFRawStream, PDFNumber, PDFArray, PDFString, PDFHexString, LineCapStyle,
} from '@cantoo/pdf-lib';
import { unzlibSync } from 'fflate';
import {
  bytes, baseName, pdfBlob, out, loadPdf, openPdfjs, renderPage, canvasBlob, imageToCanvas, embedImage,
  parsePages, parseGroups, maybeZip, fmtSize, hexToRgb, esc, pageLines,
} from './lib.js';

const PAGES_OPT = { key: 'pages', label: 'Pages', type: 'text', placeholder: 'all, or e.g. 1-3, 5, 8-', default: 'all' };
const save = async (pdf, name) => out(name, pdfBlob(await pdf.save()));

async function subset(src, idx) {
  const d = await PDFDocument.create();
  (await d.copyPages(src, idx)).forEach((p) => d.addPage(p));
  return pdfBlob(await d.save());
}

// ---------- Visual <-> PDF coordinates (handles /Rotate and offset crop boxes) ----------
export function visualSize(page) {
  const { width, height } = page.getCropBox();
  return page.getRotation().angle % 180 ? [height, width] : [width, height];
}
// fx, fy: fractions (0..1) of the page as displayed, from the top-left corner.
export function toPdf(page, fx, fy) {
  const { x, y, width: W, height: H } = page.getCropBox();
  switch (((page.getRotation().angle % 360) + 360) % 360) {
    case 90: return { x: x + fy * W, y: y + fx * H };
    case 180: return { x: x + (1 - fx) * W, y: y + fy * H };
    case 270: return { x: x + (1 - fy) * W, y: y + (1 - fx) * H };
    default: return { x: x + fx * W, y: y + (1 - fy) * H };
  }
}
const pageRot = (page) => ((page.getRotation().angle % 360) + 360) % 360;
// Visual rect (fractions) -> PDF rect {x,y,width,height}
function rectToPdf(page, fx, fy, fw, fh) {
  const a = toPdf(page, fx, fy), b = toPdf(page, fx + fw, fy + fh);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}
// Draw an image so it occupies the visual rect (fractions), upright as the user sees it.
function drawImageVisual(page, img, fx, fy, fw, fh, opts = {}) {
  const [vw, vh] = visualSize(page);
  const p = toPdf(page, fx, fy + fh); // image's own bottom-left corner
  page.drawImage(img, { x: p.x, y: p.y, width: fw * vw, height: fh * vh, rotate: degrees(pageRot(page) + (opts.rotate || 0)), opacity: opts.opacity ?? 1 });
}

// Standard PDF fonts only cover WinAnsi; anything else is drawn as an image.
const WINANSI = /^[\x20-\x7E\xA0-\xFF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ\n\r\t]*$/;
const safeText = (s) => [...s].map((c) => (WINANSI.test(c) ? c : '?')).join('');
const FONTS = { helvetica: StandardFonts.Helvetica, 'helvetica-bold': StandardFonts.HelveticaBold, times: StandardFonts.TimesRoman, courier: StandardFonts.Courier };
export const CSS_FONTS = { helvetica: 'Helvetica, Arial, sans-serif', 'helvetica-bold': 'Helvetica, Arial, sans-serif', times: '"Times New Roman", serif', courier: '"Courier New", monospace' };

// Text box at visual (fx, fy) top-left; size in points.
async function drawTextVisual(pdf, page, text, { fx, fy, size, color = '#000000', font = 'helvetica', opacity = 1 }) {
  const [vw, vh] = visualSize(page);
  const lines = text.replace(/\r/g, '').split('\n');
  if (!WINANSI.test(text)) {
    // Render to a canvas at 4x and embed as PNG so any script works.
    const c = document.createElement('canvas'), ctx = c.getContext('2d'), k = 4;
    const cssFont = `${font === 'helvetica-bold' ? 'bold ' : ''}${size * k}px ${CSS_FONTS[font]}`;
    ctx.font = cssFont;
    c.width = Math.ceil(Math.max(...lines.map((l) => ctx.measureText(l).width)) + 4);
    c.height = Math.ceil(lines.length * size * 1.2 * k);
    ctx.font = cssFont; ctx.fillStyle = color; ctx.textBaseline = 'top';
    lines.forEach((l, i) => ctx.fillText(l, 0, i * size * 1.2 * k + size * 0.1 * k));
    const img = await pdf.embedPng(await bytes(await canvasBlob(c, 'image/png')));
    drawImageVisual(page, img, fx, fy, c.width / k / vw, c.height / k / vh, { opacity });
    return;
  }
  const f = await pdf.embedFont(FONTS[font] || StandardFonts.Helvetica);
  const [r, g, b] = hexToRgb(color);
  lines.forEach((line, i) => {
    const p = toPdf(page, fx, fy + (size * (0.85 + i * 1.2)) / vh);
    page.drawText(line, { x: p.x, y: p.y, size, font: f, color: rgb(r, g, b), rotate: degrees(pageRot(page)), opacity });
  });
}

// ---------- Image stream decoding (compress + extract images) ----------
const nameOf = (v) => (v instanceof PDFArray ? (v.size() === 1 ? v.get(0) : null) : v)?.toString();
function imageInfo(pdf, obj) {
  const d = obj.dict;
  if (d.get(PDFName.of('Subtype'))?.toString() !== '/Image') return null;
  if (d.get(PDFName.of('ImageMask'))?.toString() === 'true' || d.get(PDFName.of('Decode'))) return null;
  if (d.lookup(PDFName.of('BitsPerComponent'))?.asNumber?.() !== 8) return null;
  const filter = nameOf(d.lookup(PDFName.of('Filter')));
  let cs = d.lookup(PDFName.of('ColorSpace')), comps = null;
  if (cs?.toString() === '/DeviceRGB') comps = 3;
  else if (cs?.toString() === '/DeviceGray') comps = 1;
  else if (cs instanceof PDFArray && cs.get(0)?.toString() === '/ICCBased') {
    const n = pdf.context.lookup(cs.get(1))?.dict?.lookup(PDFName.of('N'))?.asNumber?.();
    if (n === 1 || n === 3) comps = n;
  }
  if (!comps || (filter !== '/DCTDecode' && filter !== '/FlateDecode')) return null;
  const parms = d.lookup(PDFName.of('DecodeParms'));
  if (filter === '/FlateDecode' && parms?.lookup?.(PDFName.of('Predictor'))?.asNumber?.() > 1) return null;
  return { filter, comps, w: d.lookup(PDFName.of('Width')).asNumber(), h: d.lookup(PDFName.of('Height')).asNumber() };
}
async function decodeImage(obj, info) {
  if (info.filter === '/DCTDecode') return createImageBitmap(new Blob([obj.contents], { type: 'image/jpeg' }));
  const raw = unzlibSync(obj.contents);
  if (raw.length < info.w * info.h * info.comps) return null;
  const id = new ImageData(info.w, info.h);
  for (let i = 0, j = 0; i < info.w * info.h; i++, j += info.comps) {
    id.data[i * 4] = raw[j];
    id.data[i * 4 + 1] = raw[j + (info.comps === 3 ? 1 : 0)];
    id.data[i * 4 + 2] = raw[j + (info.comps === 3 ? 2 : 0)];
    id.data[i * 4 + 3] = 255;
  }
  return createImageBitmap(id);
}

// ---------- ICC sRGB v2 profile generator (for PDF/A OutputIntent) ----------
export function srgbIcc() {
  const s15 = (v) => Math.round(v * 65536);
  const tags = [];
  const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
  const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const u16 = (n) => [(n >> 8) & 255, n & 255];
  const xyz = (x, y, z) => [...ascii('XYZ '), 0, 0, 0, 0, ...u32(s15(x)), ...u32(s15(y)), ...u32(s15(z))];
  const desc = 'sRGB IEC61966-2.1';
  tags.push(['desc', [...ascii('desc'), 0, 0, 0, 0, ...u32(desc.length + 1), ...ascii(desc), 0, ...u32(0), ...u32(0), 0, 0, 0, ...Array(67).fill(0)]]);
  tags.push(['cprt', [...ascii('text'), 0, 0, 0, 0, ...ascii('No copyright, use freely'), 0]]);
  tags.push(['wtpt', xyz(0.9642, 1.0, 0.8249)]);
  tags.push(['rXYZ', xyz(0.4361, 0.2225, 0.0139)]);
  tags.push(['gXYZ', xyz(0.3851, 0.7169, 0.0971)]);
  tags.push(['bXYZ', xyz(0.1431, 0.0606, 0.7141)]);
  const curve = [...ascii('curv'), 0, 0, 0, 0, ...u32(256)];
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    curve.push(...u16(Math.round((v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * 65535)));
  }
  tags.push(['rTRC', curve], ['gTRC', curve], ['bTRC', curve]);
  let offset = 128 + 4 + tags.length * 12;
  const table = [], data = [], seen = new Map();
  for (const [sig, d] of tags) {
    if (!seen.has(d)) {
      seen.set(d, offset);
      data.push(...d);
      while (data.length % 4) data.push(0);
      offset = 128 + 4 + tags.length * 12 + data.length;
    }
    table.push(...ascii(sig), ...u32(seen.get(d)), ...u32(d.length));
  }
  const body = [...u32(tags.length), ...table, ...data];
  const size = 128 + body.length;
  const now = new Date();
  const header = [
    ...u32(size), 0, 0, 0, 0, 0x02, 0x10, 0, 0, ...ascii('mntr'), ...ascii('RGB '), ...ascii('XYZ '),
    ...u16(now.getUTCFullYear()), ...u16(now.getUTCMonth() + 1), ...u16(now.getUTCDate()), 0, 0, 0, 0, 0, 0,
    ...ascii('acsp'), ...Array(24).fill(0), ...u32(0), ...u32(s15(0.9642)), ...u32(s15(1)), ...u32(s15(0.8249)),
  ];
  while (header.length < 128) header.push(0);
  return new Uint8Array([...header, ...body]);
}

// ---------- Image -> PDF ----------
const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };
async function imagesToPdf(files, o, filter) {
  const results = [];
  let pdf = await PDFDocument.create();
  for (const f of files) {
    let blob = f;
    if (filter && filter !== 'none') {
      const c = await imageToCanvas(f, 3000);
      const c2 = document.createElement('canvas');
      c2.width = c.width; c2.height = c.height;
      const ctx = c2.getContext('2d');
      ctx.filter = filter === 'gray' ? 'grayscale(1)' : filter === 'bw' ? 'grayscale(1) contrast(1.8) brightness(1.15)' : 'contrast(1.25) saturate(1.1) brightness(1.05)';
      ctx.drawImage(c, 0, 0);
      blob = await canvasBlob(c2, 'image/jpeg', 0.9);
    }
    const img = await embedImage(pdf, blob);
    const m = +o.margin;
    let pw, ph;
    if (o.size === 'fit') [pw, ph] = [img.width * 0.75 + 2 * m, img.height * 0.75 + 2 * m];
    else {
      [pw, ph] = SIZES[o.size];
      const land = o.orientation === 'landscape' || (o.orientation === 'auto' && img.width > img.height);
      if (land) [pw, ph] = [ph, pw];
    }
    const s = Math.min((pw - 2 * m) / img.width, (ph - 2 * m) / img.height);
    const page = pdf.addPage([pw, ph]);
    page.drawImage(img, { x: (pw - img.width * s) / 2, y: (ph - img.height * s) / 2, width: img.width * s, height: img.height * s });
    if (!o.merge) {
      results.push(await save(pdf, `${baseName(f.name)}.pdf`));
      pdf = await PDFDocument.create();
    }
  }
  if (o.merge) results.push(await save(pdf, files.length === 1 ? `${baseName(files[0].name)}.pdf` : 'images.pdf'));
  return maybeZip(results, 'images-pdf.zip');
}
const IMAGE_OPTS = [
  { key: 'size', label: 'Page size', type: 'select', options: [['fit', 'Same as image'], ['a4', 'A4'], ['letter', 'US Letter']], default: 'a4' },
  { key: 'orientation', label: 'Orientation', type: 'select', options: [['auto', 'Auto'], ['portrait', 'Portrait'], ['landscape', 'Landscape']], default: 'auto', showIf: (o) => o.size !== 'fit' },
  { key: 'margin', label: 'Margin', type: 'select', options: [['0', 'No margin'], ['20', 'Small'], ['50', 'Big']], default: '0' },
  { key: 'merge', label: 'Merge all images in one PDF', type: 'checkbox', default: true },
];

// ---------- HTML -> PDF (used by Word, Excel, HTML, Translate) ----------
export async function htmlToPdf(html, { orientation = 'portrait', format = 'a4', margin = 36 } = {}) {
  const { default: html2pdf } = await import('html2pdf.js');
  const el = document.createElement('div');
  el.className = 'doc-render';
  el.style.width = `${(orientation === 'landscape' ? 842 : 595) - 2 * margin}pt`;
  el.innerHTML = html;
  return html2pdf().set({
    margin, image: { type: 'jpeg', quality: 0.95 }, html2canvas: { scale: 2, useCORS: true },
    jsPDF: { unit: 'pt', format, orientation }, pagebreak: { mode: ['css', 'legacy'], avoid: ['tr', 'img', 'h1', 'h2', 'h3'] },
  }).from(el).outputPdf('blob');
}
const DOC_CSS = `<style>.doc-render{font:11pt/1.45 Calibri,Arial,sans-serif;color:#111}.doc-render table{border-collapse:collapse;max-width:100%}
.doc-render td,.doc-render th{border:1px solid #bbb;padding:3px 6px;font-size:9pt;vertical-align:top}.doc-render img{max-width:100%}
.doc-render h1,.doc-render h2{margin:.6em 0 .3em}.doc-render .pb{page-break-before:always}</style>`;

// ---------- PPTX -> PDF ----------
async function pptxToPdf(file, ctx) {
  const { default: JSZip } = await import('jszip');
  const z = await JSZip.loadAsync(await file.arrayBuffer());
  const parse = async (p) => (z.file(p) ? new DOMParser().parseFromString(await z.file(p).async('text'), 'application/xml') : null);
  const resolve = (from, rel) => new URL(rel, `http://x/${from}`).pathname.slice(1);
  const relsOf = async (p) => {
    const r = await parse(p.replace(/([^/]+)$/, '_rels/$1.rels'));
    return Object.fromEntries([...(r?.getElementsByTagName('Relationship') || [])].map((e) => [e.getAttribute('Id'), resolve(p, e.getAttribute('Target'))]));
  };
  const EMU = 12700;
  const pres = await parse('ppt/presentation.xml');
  if (!pres) throw new Error('Not a valid .pptx file (old .ppt files are not supported; re-save as .pptx).');
  const sz = pres.getElementsByTagName('p:sldSz')[0];
  const W = +sz.getAttribute('cx') / EMU, H = +sz.getAttribute('cy') / EMU;
  const presRels = await relsOf('ppt/presentation.xml');
  const slides = [...pres.getElementsByTagName('p:sldId')].map((s) => presRels[s.getAttribute('r:id')]);
  const pdf = await PDFDocument.create();
  const fonts = { r: await pdf.embedFont(StandardFonts.Helvetica), b: await pdf.embedFont(StandardFonts.HelveticaBold) };
  const xfrmOf = (el) => {
    const x = el.getElementsByTagName('a:xfrm')[0] || el.getElementsByTagName('p:xfrm')[0];
    const off = x?.getElementsByTagName('a:off')[0], ext = x?.getElementsByTagName('a:ext')[0];
    return off && ext ? { x: +off.getAttribute('x') / EMU, y: +off.getAttribute('y') / EMU, w: +ext.getAttribute('cx') / EMU, h: +ext.getAttribute('cy') / EMU } : null;
  };
  const phOf = (el) => {
    const ph = el.getElementsByTagName('p:ph')[0];
    return ph ? { type: ph.getAttribute('type') || 'body', idx: ph.getAttribute('idx') } : null;
  };
  const findPh = (doc, ph) => {
    if (!doc) return null;
    for (const sp of doc.getElementsByTagName('p:sp')) {
      const p = phOf(sp);
      if (p && ((ph.idx && p.idx === ph.idx) || p.type === ph.type)) { const x = xfrmOf(sp); if (x) return x; }
    }
    return null;
  };
  const color = (el) => {
    const c = el?.getElementsByTagName('a:srgbClr')[0]?.getAttribute('val');
    return c ? rgb(...hexToRgb(`#${c}`)) : null;
  };
  const wrap = (text, font, size, maxW) => {
    const out = [];
    for (const para of text.split('\n')) {
      let line = '';
      for (const word of para.split(' ')) {
        const t = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(t, size) > maxW && line) { out.push(line); line = word; } else line = t;
      }
      out.push(line);
    }
    return out;
  };
  for (const [i, slidePath] of slides.entries()) {
    ctx.progress(`Slide ${i + 1}/${slides.length}`);
    const slide = await parse(slidePath);
    const rels = await relsOf(slidePath);
    const layoutPath = Object.values(rels).find((p) => p.includes('slideLayout'));
    const layout = layoutPath ? await parse(layoutPath) : null;
    const master = layoutPath ? await parse(Object.values(await relsOf(layoutPath)).find((p) => p.includes('slideMaster')) || '') : null;
    const page = pdf.addPage([W, H]);
    const bg = color(slide.getElementsByTagName('p:bg')[0]) || color(layout?.getElementsByTagName('p:bg')[0]) || color(master?.getElementsByTagName('p:bg')[0]);
    if (bg) page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: bg });
    const tree = slide.getElementsByTagName('p:spTree')[0];
    const walk = async (parent) => {
      for (const el of parent.children) {
        if (el.tagName === 'p:grpSp') { await walk(el); continue; }
        const ph = phOf(el);
        let box = xfrmOf(el) || (ph && (findPh(layout, ph) || findPh(master, ph)));
        if (el.tagName === 'p:pic') {
          const target = rels[el.getElementsByTagName('a:blip')[0]?.getAttribute('r:embed')];
          if (!box || !target || !z.file(target) || /\.(emf|wmf|tiff?)$/i.test(target)) continue;
          const ext = target.split('.').pop().toLowerCase();
          try {
            const img = await embedImage(pdf, new Blob([await z.file(target).async('uint8array')], { type: `image/${ext === 'jpg' ? 'jpeg' : ext}` }));
            page.drawImage(img, { x: box.x, y: H - box.y - box.h, width: box.w, height: box.h });
          } catch { /* unsupported image format: skip */ }
          continue;
        }
        if (el.tagName !== 'p:sp' && el.tagName !== 'p:graphicFrame') continue;
        if (!box) box = { x: W * 0.06, y: H * (ph?.type?.includes('itle') ? 0.06 : 0.25), w: W * 0.88, h: H * 0.65 };
        const spPr = el.getElementsByTagName('p:spPr')[0];
        const fill = spPr && [...spPr.children].find((c) => c.tagName === 'a:solidFill');
        if (fill && color(fill)) page.drawRectangle({ x: box.x, y: H - box.y - box.h, width: box.w, height: box.h, color: color(fill) });
        const isTitle = /itle/.test(ph?.type || '');
        let y = box.y + 6;
        const rows = el.tagName === 'p:graphicFrame' ? el.getElementsByTagName('a:tr') : el.getElementsByTagName('a:p');
        for (const p of rows) {
          const runs = [...p.getElementsByTagName('a:r')];
          const text = el.tagName === 'p:graphicFrame'
            ? [...p.getElementsByTagName('a:tc')].map((c) => [...c.getElementsByTagName('a:t')].map((t) => t.textContent).join('')).join('   |   ')
            : runs.map((r) => r.getElementsByTagName('a:t')[0]?.textContent || '').join('');
          const rPr = p.getElementsByTagName('a:rPr')[0];
          const size = rPr?.getAttribute('sz') ? +rPr.getAttribute('sz') / 100 : isTitle ? 32 : el.tagName === 'p:graphicFrame' ? 12 : 18;
          if (!text.trim()) { y += size * 0.6; continue; }
          const font = rPr?.getAttribute('b') === '1' || isTitle ? fonts.b : fonts.r;
          const bullet = ph && ph.type === 'body' && !p.getElementsByTagName('a:buNone')[0] ? '• ' : '';
          const algn = p.getElementsByTagName('a:pPr')[0]?.getAttribute('algn') || (ph?.type === 'ctrTitle' || ph?.type === 'subTitle' ? 'ctr' : 'l');
          const c = color(rPr) || rgb(0.1, 0.1, 0.1);
          for (const line of wrap(safeText(bullet + text), font, size, box.w - 12)) {
            y += size * 1.15;
            const lw = font.widthOfTextAtSize(line, size);
            const x = algn === 'ctr' ? box.x + (box.w - lw) / 2 : algn === 'r' ? box.x + box.w - lw - 6 : box.x + 6;
            page.drawText(line, { x, y: H - y, size, font, color: c });
          }
          y += size * 0.25;
        }
      }
    };
    if (tree) await walk(tree);
  }
  return save(pdf, `${baseName(file.name)}.pdf`);
}

// ---------- Compress ----------
const COMPRESS = { low: { max: 2400, q: 0.82 }, recommended: { max: 1600, q: 0.65 }, extreme: { max: 1000, q: 0.45 } };
async function compressPdf(file, o, ctx) {
  const before = file.size;
  const pdf = await loadPdf(file);
  const lv = COMPRESS[o.level];
  const objs = pdf.context.enumerateIndirectObjects();
  let done = 0;
  for (const [ref, obj] of objs) {
    if (!(obj instanceof PDFRawStream) || obj.contents.length < 20_000) continue;
    const info = imageInfo(pdf, obj);
    if (!info) continue;
    ctx.progress(`Optimizing image ${++done}`);
    try {
      const bmp = await decodeImage(obj, info);
      if (!bmp) continue;
      const s = Math.min(1, lv.max / Math.max(info.w, info.h));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(info.w * s)); c.height = Math.max(1, Math.round(info.h * s));
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(bmp, 0, 0, c.width, c.height);
      const jpg = await bytes(await canvasBlob(c, 'image/jpeg', lv.q));
      if (jpg.length >= obj.contents.length * 0.9) continue;
      const d = obj.dict;
      d.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
      d.delete(PDFName.of('DecodeParms'));
      d.set(PDFName.of('Width'), PDFNumber.of(c.width));
      d.set(PDFName.of('Height'), PDFNumber.of(c.height));
      d.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
      d.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
      d.set(PDFName.of('Length'), PDFNumber.of(jpg.length));
      pdf.context.assign(ref, PDFRawStream.of(d, jpg));
    } catch { /* leave this image untouched */ }
  }
  const outBytes = await pdf.save({ useObjectStreams: true });
  const after = outBytes.length;
  if (after >= before) return { files: [out(file.name, file)], note: `${file.name}: already optimized (${fmtSize(before)}), no smaller version possible at this level.` };
  return { files: [out(`${baseName(file.name)}-compressed.pdf`, pdfBlob(outBytes))], note: `${file.name}: ${fmtSize(before)} → ${fmtSize(after)} (−${Math.round((1 - after / before) * 100)}%)` };
}

// ---------- OCR ----------
const OCR_LANGS = [['eng', 'English'], ['ind', 'Indonesian'], ['msa', 'Malay'], ['spa', 'Spanish'], ['fra', 'French'], ['deu', 'German'], ['por', 'Portuguese'], ['ita', 'Italian'], ['nld', 'Dutch'], ['rus', 'Russian'], ['ara', 'Arabic'], ['hin', 'Hindi'], ['chi_sim', 'Chinese (Simplified)'], ['chi_tra', 'Chinese (Traditional)'], ['jpn', 'Japanese'], ['kor', 'Korean'], ['tha', 'Thai'], ['vie', 'Vietnamese'], ['tur', 'Turkish']];
async function ocrPdf(file, o, ctx) {
  const { createWorker } = await import('tesseract.js');
  ctx.progress('Loading OCR engine (first run downloads language data)…');
  const worker = await createWorker(o.lang);
  try {
    const doc = await openPdfjs(file);
    const src = await loadPdf(file);
    const outPdf = await PDFDocument.create();
    let text = '';
    for (let i = 1; i <= doc.numPages; i++) {
      ctx.progress(`Recognizing page ${i}/${doc.numPages}`);
      const canvas = await renderPage(doc, i, 300 / 72);
      const { data } = await worker.recognize(canvas, {}, { pdf: o.output === 'pdf', text: true });
      text += `${data.text}\n\f`;
      if (o.output !== 'pdf') continue;
      const pagePdf = await PDFDocument.load(new Uint8Array(data.pdf));
      const [p] = await outPdf.copyPages(pagePdf, [0]);
      const [vw, vh] = visualSize(src.getPage(i - 1));
      p.scale(vw / p.getWidth(), vh / p.getHeight());
      outPdf.addPage(p);
    }
    if (o.output === 'txt') return out(`${baseName(file.name)}.txt`, new Blob([text], { type: 'text/plain' }));
    return save(outPdf, `${baseName(file.name)}-ocr.pdf`);
  } finally {
    await worker.terminate();
  }
}

// ---------- PDF -> Office ----------
async function pdfToWord(file, o, ctx) {
  const { Document, Packer, Paragraph, TextRun, ImageRun } = await import('docx');
  const doc = await openPdfjs(file);
  const sections = [];
  if (o.mode === 'layout') {
    for (let i = 1; i <= doc.numPages; i++) {
      ctx.progress(`Page ${i}/${doc.numPages}`);
      const c = await renderPage(doc, i, 2);
      const w = c.width / 2, h = c.height / 2; // points
      sections.push({
        properties: { page: { size: { width: w * 20, height: h * 20 }, margin: { top: 0, bottom: 0, left: 0, right: 0, header: 0, footer: 0 } } },
        children: [new Paragraph({ children: [new ImageRun({ type: 'jpg', data: await bytes(await canvasBlob(c)), transformation: { width: (w * 96) / 72, height: (h * 96) / 72 - 1 } })] })],
      });
    }
  } else {
    const children = [];
    for (let i = 1; i <= doc.numPages; i++) {
      ctx.progress(`Page ${i}/${doc.numPages}`);
      const lines = await pageLines(doc, i);
      const sizes = lines.map((l) => l.size).sort((a, b) => a - b);
      const body = sizes[Math.floor(sizes.length / 2)] || 11;
      let para = null;
      const flush = () => { if (para) children.push(new Paragraph({ pageBreakBefore: para.first, spacing: { after: 120 }, children: [new TextRun({ text: para.text, size: Math.round(para.size * 2), bold: para.size > body * 1.2 })] })); para = null; };
      lines.forEach((l, k) => {
        const prev = lines[k - 1];
        const sameBlock = para && prev && l.y - prev.y < l.size * 1.8 && Math.abs(l.size - para.size) < 1;
        if (sameBlock) para.text += (para.text.endsWith('-') ? '' : ' ') + l.text;
        else { flush(); para = { text: l.text, size: l.size, first: k === 0 && i > 1 }; }
      });
      flush();
      if (!lines.length) children.push(new Paragraph({ pageBreakBefore: i > 1, children: [new TextRun({ text: '[No text on this page. Run OCR first for scanned pages.]', italics: true })] }));
    }
    sections.push({ children });
  }
  return out(`${baseName(file.name)}.docx`, await Packer.toBlob(new Document({ sections })));
}

async function pdfToPpt(file, o, ctx) {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const doc = await openPdfjs(file);
  const pptx = new PptxGenJS();
  const vp0 = (await doc.getPage(1)).getViewport({ scale: 1 });
  const W = vp0.width / 72, H = vp0.height / 72;
  pptx.defineLayout({ name: 'PDF', width: W, height: H });
  pptx.layout = 'PDF';
  for (let i = 1; i <= doc.numPages; i++) {
    ctx.progress(`Page ${i}/${doc.numPages}`);
    const c = await renderPage(doc, i, 2);
    const s = Math.min(W / (c.width / 144), H / (c.height / 144));
    const w = (c.width / 144) * s, h = (c.height / 144) * s;
    const slide = pptx.addSlide();
    slide.addImage({ data: c.toDataURL('image/jpeg', 0.9), x: (W - w) / 2, y: (H - h) / 2, w, h });
    const lines = await pageLines(doc, i);
    if (lines.length) slide.addNotes(lines.map((l) => l.text).join('\n'));
  }
  return out(`${baseName(file.name)}.pptx`, await pptx.write({ outputType: 'blob' }));
}

async function pdfToExcel(file, o, ctx) {
  const XLSX = await import('xlsx');
  const doc = await openPdfjs(file);
  const wb = XLSX.utils.book_new();
  const all = [];
  for (let i = 1; i <= doc.numPages; i++) {
    ctx.progress(`Page ${i}/${doc.numPages}`);
    const lines = await pageLines(doc, i);
    // Split each line into cells at big gaps, then snap cell x-starts to shared column positions.
    const rows = lines.map((l) => {
      const cells = [];
      l.items.forEach((it, k) => {
        const prev = l.items[k - 1];
        if (prev && it.x - (prev.x + prev.w) < it.size * 0.9) cells[cells.length - 1].text += (it.x - (prev.x + prev.w) > it.size * 0.15 ? ' ' : '') + it.str;
        else cells.push({ x: it.x, text: it.str });
      });
      return cells;
    });
    const cols = [];
    rows.flat().map((c) => c.x).sort((a, b) => a - b).forEach((x) => { if (!cols.length || x - cols[cols.length - 1] > 12) cols.push(x); });
    const aoa = rows.map((cells) => {
      const r = [];
      for (const c of cells) {
        let ci = 0;
        while (ci + 1 < cols.length && cols[ci + 1] <= c.x + 6) ci++;
        while (r[ci] !== undefined) ci++;
        const t = c.text.trim();
        r[ci] = /^-?[\d.,]+$/.test(t) && !Number.isNaN(+t.replace(/,/g, '')) ? +t.replace(/,/g, '') : t;
      }
      return Array.from(r, (v) => v ?? '');
    });
    if (o.sheets === 'page') XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa.length ? aoa : [['(no text on this page)']]), `Page ${i}`);
    else all.push(...aoa, []);
  }
  if (o.sheets !== 'page') XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(all), 'Sheet1');
  return out(`${baseName(file.name)}.xlsx`, new Blob([XLSX.write(wb, { type: 'array', bookType: 'xlsx' })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
}

// ---------- PDF/A ----------
async function toPdfA(file, o, ctx) {
  let pdf;
  if (o.rasterize) {
    const doc = await openPdfjs(file);
    pdf = await PDFDocument.create({ updateMetadata: false });
    for (let i = 1; i <= doc.numPages; i++) {
      ctx.progress(`Page ${i}/${doc.numPages}`);
      const c = await renderPage(doc, i, 2);
      const img = await pdf.embedJpg(await bytes(await canvasBlob(c)));
      pdf.addPage([c.width / 2, c.height / 2]).drawImage(img, { x: 0, y: 0, width: c.width / 2, height: c.height / 2 });
    }
  } else pdf = await loadPdf(file, { updateMetadata: false });
  const [part, conf] = o.level.split('');
  const now = new Date();
  const title = pdf.getTitle() || baseName(file.name);
  pdf.setTitle(title); pdf.setProducer('Folio PDF'); pdf.setCreator('Folio PDF');
  pdf.setCreationDate(now); pdf.setModificationDate(now);
  const iso = now.toISOString().replace(/\.\d+Z$/, 'Z');
  const xmp = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
<pdfaid:part>${part}</pdfaid:part><pdfaid:conformance>${conf.toUpperCase()}</pdfaid:conformance>
<dc:format>application/pdf</dc:format><dc:title><rdf:Alt><rdf:li xml:lang="x-default">${esc(title)}</rdf:li></rdf:Alt></dc:title>
<xmp:CreateDate>${iso}</xmp:CreateDate><xmp:ModifyDate>${iso}</xmp:ModifyDate><xmp:CreatorTool>Folio PDF</xmp:CreatorTool><pdf:Producer>Folio PDF</pdf:Producer>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;
  const xmpBytes = new TextEncoder().encode(xmp);
  const meta = pdf.context.stream(xmpBytes, { Type: 'Metadata', Subtype: 'XML', Length: xmpBytes.length });
  pdf.catalog.set(PDFName.of('Metadata'), pdf.context.register(meta));
  const icc = pdf.context.register(pdf.context.flateStream(srgbIcc(), { N: 3 }));
  const intent = pdf.context.obj({ Type: 'OutputIntent', S: 'GTS_PDFA1', OutputConditionIdentifier: PDFString.of('sRGB IEC61966-2.1'), Info: PDFString.of('sRGB IEC61966-2.1'), DestOutputProfile: icc });
  pdf.catalog.set(PDFName.of('OutputIntents'), pdf.context.obj([intent]));
  const id = PDFHexString.of([...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join(''));
  pdf.context.trailerInfo.ID = pdf.context.obj([id, id]);
  return { files: [out(`${baseName(file.name)}-pdfa.pdf`, pdfBlob(await pdf.save({ useObjectStreams: part !== '1' })))], note: o.rasterize ? 'Pages were flattened to images, so every font and color is self-contained.' : 'PDF/A metadata and sRGB color profile added. If the original uses non-embedded fonts, tick "Flatten pages" for strict compliance.' };
}

// ---------- Compare ----------
async function comparePdfs([a, b], o, ctx) {
  const [da, db] = [await openPdfjs(a), await openPdfjs(b)];
  const n = Math.max(da.numPages, db.numPages);
  let html = '', changes = 0;
  if (o.mode === 'visual') {
    for (let i = 1; i <= n; i++) {
      ctx.progress(`Page ${i}/${n}`);
      const ca = i <= da.numPages ? await renderPage(da, i, 1.2) : null;
      const cb = i <= db.numPages ? await renderPage(db, i, 1.2) : null;
      const W = Math.max(ca?.width || 0, cb?.width || 0), H = Math.max(ca?.height || 0, cb?.height || 0);
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const g = c.getContext('2d');
      const get = (cv) => { const t = document.createElement('canvas'); t.width = W; t.height = H; const tg = t.getContext('2d'); tg.fillStyle = '#fff'; tg.fillRect(0, 0, W, H); if (cv) tg.drawImage(cv, 0, 0); return tg.getImageData(0, 0, W, H); };
      const A = get(ca), B = get(cb), D = g.createImageData(W, H);
      let diff = 0;
      for (let p = 0; p < A.data.length; p += 4) {
        const d = Math.abs(A.data[p] - B.data[p]) + Math.abs(A.data[p + 1] - B.data[p + 1]) + Math.abs(A.data[p + 2] - B.data[p + 2]);
        const grey = 255 - (255 - (A.data[p] + A.data[p + 1] + A.data[p + 2]) / 3) * 0.35;
        if (d > 60) { diff++; D.data.set([230, 40, 60, 255], p); } else D.data.set([grey, grey, grey, 255], p);
      }
      g.putImageData(D, 0, 0);
      if (diff) changes++;
      html += `<div class="cmp-page"><h4>Page ${i} ${diff ? `<span class="badge red">${diff.toLocaleString()} px changed</span>` : '<span class="badge">identical</span>'}</h4><img src="${c.toDataURL('image/png')}" alt="Difference map for page ${i}"></div>`;
    }
    return { html: `<p class="note">${changes} of ${n} page(s) differ. Red marks changed pixels.</p>${html}` };
  }
  const { diffWords } = await import('diff');
  for (let i = 1; i <= n; i++) {
    ctx.progress(`Page ${i}/${n}`);
    const ta = i <= da.numPages ? (await pageLines(da, i)).map((l) => l.text).join('\n') : '';
    const tb = i <= db.numPages ? (await pageLines(db, i)).map((l) => l.text).join('\n') : '';
    const parts = diffWords(ta, tb);
    const left = parts.filter((p) => !p.added).map((p) => (p.removed ? `<del>${esc(p.value)}</del>` : esc(p.value))).join('');
    const right = parts.filter((p) => !p.removed).map((p) => (p.added ? `<ins>${esc(p.value)}</ins>` : esc(p.value))).join('');
    const count = parts.filter((p) => p.added || p.removed).length;
    changes += count;
    html += `<div class="cmp-page"><h4>Page ${i} ${count ? `<span class="badge red">${count} change(s)</span>` : '<span class="badge">no text changes</span>'}</h4>
      <div class="cmp-cols"><div><b>${esc(a.name)}</b><pre>${left}</pre></div><div><b>${esc(b.name)}</b><pre>${right}</pre></div></div></div>`;
  }
  return { html: `<p class="note">${changes} text change(s) across ${n} page(s). <del>Removed</del> <ins>Added</ins></p>${html}` };
}

// ---------- Rasterize selected pages with black boxes (true redaction) ----------
async function redactPdf(file, o, ctx, items) {
  if (!items?.length) throw new Error('Mark at least one area to redact.');
  const src = await loadPdf(file);
  const doc = await openPdfjs(file);
  const outPdf = await PDFDocument.create();
  const byPage = Object.groupBy(items, (it) => it.page);
  for (let i = 0; i < src.getPageCount(); i++) {
    if (!byPage[i]) { const [p] = await outPdf.copyPages(src, [i]); outPdf.addPage(p); continue; }
    ctx.progress(`Redacting page ${i + 1}`);
    const c = await renderPage(doc, i + 1, +o.dpi / 72);
    const g = c.getContext('2d');
    g.fillStyle = o.color;
    for (const r of byPage[i]) g.fillRect(r.x * c.width, r.y * c.height, r.w * c.width, r.h * c.height);
    const img = await outPdf.embedJpg(await bytes(await canvasBlob(c, 'image/jpeg', 0.9)));
    const [vw, vh] = visualSize(src.getPage(i));
    outPdf.addPage([vw, vh]).drawImage(img, { x: 0, y: 0, width: vw, height: vh });
  }
  return { files: [await save(outPdf, `${baseName(file.name)}-redacted.pdf`)], note: 'Redacted pages were flattened: the hidden text is permanently removed, not just covered.' };
}

// ---------- Overlay items (Sign / Edit) ----------
async function applyItems(file, items, suffix) {
  if (!items?.length) throw new Error('Add something to the page first.');
  const pdf = await loadPdf(file);
  for (const it of items) {
    const page = pdf.getPage(it.page);
    const [vw, vh] = visualSize(page);
    if (it.type === 'image') {
      const img = await embedImage(pdf, await (await fetch(it.src)).blob());
      drawImageVisual(page, img, it.x, it.y, it.w, it.h);
    } else if (it.type === 'text') {
      if (it.text.trim()) await drawTextVisual(pdf, page, it.text, { fx: it.x, fy: it.y, size: it.size * vh, color: it.color, font: it.font });
    } else if (it.type === 'rect' || it.type === 'whiteout' || it.type === 'highlight') {
      const r = rectToPdf(page, it.x, it.y, it.w, it.h);
      const [cr, cg, cb] = hexToRgb(it.type === 'whiteout' ? '#ffffff' : it.color);
      page.drawRectangle({ ...r, color: it.type === 'rect' && it.outline ? undefined : rgb(cr, cg, cb), borderColor: it.outline ? rgb(cr, cg, cb) : undefined, borderWidth: it.outline ? 2 : 0, opacity: it.type === 'highlight' ? 0.35 : 1, borderOpacity: 1 });
    } else if (it.type === 'path') {
      const [cr, cg, cb] = hexToRgb(it.color);
      for (let k = 1; k < it.points.length; k++) {
        const [x1, y1] = it.points[k - 1], [x2, y2] = it.points[k];
        page.drawLine({ start: toPdf(page, x1, y1), end: toPdf(page, x2, y2), thickness: it.width * vw, color: rgb(cr, cg, cb), lineCap: LineCapStyle.Round });
      }
    }
  }
  return save(pdf, `${baseName(file.name)}-${suffix}.pdf`);
}

// ---------- Tool registry ----------
export const CATEGORIES = ['Organize', 'Optimize', 'Convert to PDF', 'Convert from PDF', 'Edit', 'Security', 'AI'];

export const TOOLS = [
  // ORGANIZE
  {
    id: 'merge', name: 'Merge PDF', cat: 'Organize', glyph: 'MRG', desc: 'Combine several PDFs into one, in the order you choose.', accept: '.pdf', multiple: true, min: 2,
    run: async (files) => {
      const d = await PDFDocument.create();
      for (const f of files) { const s = await loadPdf(f); (await d.copyPages(s, s.getPageIndices())).forEach((p) => d.addPage(p)); }
      return save(d, 'merged.pdf');
    },
  },
  {
    id: 'split', name: 'Split PDF', cat: 'Organize', glyph: 'SPL', desc: 'Split by custom ranges, every N pages, or into single pages.', accept: '.pdf',
    options: [
      { key: 'mode', label: 'Split mode', type: 'select', options: [['ranges', 'Custom ranges'], ['every', 'Fixed: every N pages'], ['single', 'Every page as its own PDF']], default: 'ranges' },
      { key: 'ranges', label: 'Ranges (one PDF per range)', type: 'text', default: '1-2', placeholder: 'e.g. 1-3, 4-6, 7-', showIf: (o) => o.mode === 'ranges' },
      { key: 'n', label: 'Pages per file', type: 'number', default: 2, min: 1, showIf: (o) => o.mode === 'every' },
      { key: 'merge', label: 'Merge all ranges into one PDF', type: 'checkbox', default: false, showIf: (o) => o.mode === 'ranges' },
    ],
    run: async ([f], o) => {
      const src = await loadPdf(f), total = src.getPageCount();
      let groups = o.mode === 'ranges' ? parseGroups(o.ranges, total) : [];
      if (o.mode === 'every') for (let i = 0; i < total; i += +o.n) groups.push([...Array(Math.min(+o.n, total - i)).keys()].map((k) => k + i));
      if (o.mode === 'single') groups = [...Array(total).keys()].map((i) => [i]);
      if (o.mode === 'ranges' && o.merge) return out(`${baseName(f.name)}-extract.pdf`, await subset(src, groups.flat()));
      const files = [];
      for (const g of groups) files.push(out(`${baseName(f.name)}-${g[0] + 1}${g.length > 1 ? `-${g.at(-1) + 1}` : ''}.pdf`, await subset(src, g)));
      return maybeZip(files, `${baseName(f.name)}-split.zip`);
    },
  },
  {
    id: 'remove-pages', name: 'Remove pages', cat: 'Organize', glyph: 'DEL', desc: 'Delete the pages you don\'t need.', accept: '.pdf',
    options: [{ ...PAGES_OPT, label: 'Pages to remove', default: '', placeholder: 'e.g. 2, 5-7' }],
    run: async ([f], o) => {
      const src = await loadPdf(f);
      const drop = new Set(parsePages(o.pages || 'x', src.getPageCount()));
      const keep = src.getPageIndices().filter((i) => !drop.has(i));
      if (!keep.length) throw new Error('You can\'t remove every page.');
      return out(`${baseName(f.name)}-removed.pdf`, await subset(src, keep));
    },
  },
  {
    id: 'extract-pages', name: 'Extract pages', cat: 'Organize', glyph: 'EXT', desc: 'Pull selected pages out into a new PDF.', accept: '.pdf',
    options: [{ ...PAGES_OPT, label: 'Pages to extract', default: '1' }, { key: 'separate', label: 'Save each page as a separate PDF', type: 'checkbox', default: false }],
    run: async ([f], o) => {
      const src = await loadPdf(f), idx = parsePages(o.pages, src.getPageCount());
      if (!o.separate) return out(`${baseName(f.name)}-extract.pdf`, await subset(src, idx));
      const files = [];
      for (const i of idx) files.push(out(`${baseName(f.name)}-page-${i + 1}.pdf`, await subset(src, [i])));
      return maybeZip(files, `${baseName(f.name)}-pages.zip`);
    },
  },
  {
    id: 'organize', name: 'Organize PDF', cat: 'Organize', glyph: 'ORG', desc: 'Reorder, rotate, delete and add blank pages visually. Combine several files.', accept: '.pdf', multiple: true, editor: 'organize',
    run: async (files, o, ctx, pages) => {
      if (!pages?.length) throw new Error('No pages left.');
      const srcs = await Promise.all(files.map((f) => loadPdf(f)));
      const d = await PDFDocument.create();
      for (const p of pages) {
        if (p.blank) { d.addPage(p.size); continue; }
        const [cp] = await d.copyPages(srcs[p.file], [p.index]);
        cp.setRotation(degrees((cp.getRotation().angle + p.rotate) % 360));
        d.addPage(cp);
      }
      return save(d, `${baseName(files[0].name)}-organized.pdf`);
    },
  },
  {
    id: 'scan', name: 'Scan to PDF', cat: 'Organize', glyph: 'SCN', desc: 'Capture documents with your camera and turn them into a clean PDF.', accept: 'image/*', multiple: true, camera: true,
    options: [{ key: 'filter', label: 'Enhance', type: 'select', options: [['auto', 'Auto (sharper contrast)'], ['gray', 'Grayscale'], ['bw', 'Black & white document'], ['none', 'Original colors']], default: 'auto' }, ...IMAGE_OPTS.map((x) => (x.key === 'margin' ? { ...x, default: '20' } : x))],
    run: (files, o) => imagesToPdf(files, o, o.filter),
  },

  // OPTIMIZE
  {
    id: 'compress', name: 'Compress PDF', cat: 'Optimize', glyph: 'CMP', desc: 'Shrink file size by re-encoding images, keeping text sharp.', accept: '.pdf', multiple: true,
    options: [{ key: 'level', label: 'Compression level', type: 'select', options: [['extreme', 'Extreme: smallest, lower quality'], ['recommended', 'Recommended: good quality, good compression'], ['low', 'Less compression: high quality']], default: 'recommended' }],
    run: async (files, o, ctx) => {
      const res = []; const notes = [];
      for (const f of files) { const r = await compressPdf(f, o, ctx); res.push(...r.files); notes.push(r.note); }
      return { files: [await maybeZip(res, 'compressed.zip')], note: notes.join('<br>') };
    },
  },
  {
    id: 'repair', name: 'Repair PDF', cat: 'Optimize', glyph: 'FIX', desc: 'Recover data from a damaged or corrupt PDF.', accept: '.pdf',
    run: async ([f], o, ctx) => {
      const b = await bytes(f);
      try {
        const pdf = await PDFDocument.load(b, { throwOnInvalidObject: false, ignoreEncryption: true });
        const fixed = await pdf.save();
        const check = await openPdfjs(fixed);
        await renderPage(check, 1, 0.2);
        return { files: [out(`${baseName(f.name)}-repaired.pdf`, pdfBlob(fixed))], note: `Rebuilt the file structure (${check.numPages} pages recovered).` };
      } catch {
        ctx.progress('Structure is badly damaged; rebuilding pages from their rendered content…');
        const doc = await openPdfjs(b);
        const pdf = await PDFDocument.create();
        let ok = 0;
        for (let i = 1; i <= doc.numPages; i++) {
          try {
            const c = await renderPage(doc, i, 2);
            const img = await pdf.embedJpg(await bytes(await canvasBlob(c)));
            pdf.addPage([c.width / 2, c.height / 2]).drawImage(img, { x: 0, y: 0, width: c.width / 2, height: c.height / 2 });
            ok++;
          } catch { /* unrecoverable page */ }
        }
        if (!ok) throw new Error('This file is too damaged to recover.');
        return { files: [await save(pdf, `${baseName(f.name)}-repaired.pdf`)], note: `Recovered ${ok} of ${doc.numPages} pages as images. Run OCR to make the text selectable again.` };
      }
    },
  },
  {
    id: 'ocr', name: 'OCR PDF', cat: 'Optimize', glyph: 'OCR', desc: 'Make scanned PDFs searchable and selectable.', accept: '.pdf',
    options: [
      { key: 'lang', label: 'Document language', type: 'select', options: OCR_LANGS, default: 'eng' },
      { key: 'output', label: 'Output', type: 'select', options: [['pdf', 'Searchable PDF'], ['txt', 'Plain text (.txt)']], default: 'pdf' },
    ],
    run: ([f], o, ctx) => ocrPdf(f, o, ctx),
  },

  // CONVERT TO PDF
  { id: 'jpg-to-pdf', name: 'JPG to PDF', cat: 'Convert to PDF', glyph: 'JPG', desc: 'Turn JPG, PNG, WEBP, GIF and other images into PDF.', accept: 'image/*', multiple: true, options: IMAGE_OPTS, run: (files, o) => imagesToPdf(files, o) },
  {
    id: 'word-to-pdf', name: 'Word to PDF', cat: 'Convert to PDF', glyph: 'DOC', desc: 'Convert DOCX documents to PDF.', accept: '.docx', multiple: true,
    options: [{ key: 'orientation', label: 'Orientation', type: 'select', options: [['portrait', 'Portrait'], ['landscape', 'Landscape']], default: 'portrait' }],
    run: async (files, o, ctx) => {
      const mammoth = (await import('mammoth')).default;
      const res = [];
      for (const f of files) {
        ctx.progress(`Converting ${f.name}`);
        const { value } = await mammoth.convertToHtml({ arrayBuffer: await f.arrayBuffer() });
        res.push(out(`${baseName(f.name)}.pdf`, await htmlToPdf(DOC_CSS + value, o)));
      }
      return maybeZip(res, 'word-to-pdf.zip');
    },
  },
  {
    id: 'ppt-to-pdf', name: 'PowerPoint to PDF', cat: 'Convert to PDF', glyph: 'PPT', desc: 'Convert PPTX slideshows to PDF.', accept: '.pptx', multiple: true,
    run: async (files, o, ctx) => { const r = []; for (const f of files) r.push(await pptxToPdf(f, ctx)); return maybeZip(r, 'ppt-to-pdf.zip'); },
  },
  {
    id: 'excel-to-pdf', name: 'Excel to PDF', cat: 'Convert to PDF', glyph: 'XLS', desc: 'Convert XLSX, XLS, ODS and CSV spreadsheets to PDF.', accept: '.xlsx,.xls,.ods,.csv', multiple: true,
    options: [{ key: 'orientation', label: 'Orientation', type: 'select', options: [['landscape', 'Landscape'], ['portrait', 'Portrait']], default: 'landscape' }],
    run: async (files, o, ctx) => {
      const XLSX = await import('xlsx');
      const res = [];
      for (const f of files) {
        ctx.progress(`Converting ${f.name}`);
        const wb = XLSX.read(await f.arrayBuffer());
        const html = wb.SheetNames.map((n, i) => `<h2 class="${i ? 'pb' : ''}">${esc(n)}</h2>${XLSX.utils.sheet_to_html(wb.Sheets[n], { header: '', footer: '' })}`).join('');
        res.push(out(`${baseName(f.name)}.pdf`, await htmlToPdf(DOC_CSS + html, { ...o, margin: 24 })));
      }
      return maybeZip(res, 'excel-to-pdf.zip');
    },
  },
  {
    id: 'html-to-pdf', name: 'HTML to PDF', cat: 'Convert to PDF', glyph: 'WEB', desc: 'Convert a web page or HTML file to PDF.', accept: '.html,.htm', multiple: false, min: 0,
    options: [
      { key: 'url', label: 'Web page URL (optional)', type: 'text', placeholder: 'https://example.com', default: '' },
      { key: 'html', label: 'Or paste HTML (optional)', type: 'textarea', default: '' },
      { key: 'orientation', label: 'Orientation', type: 'select', options: [['portrait', 'Portrait'], ['landscape', 'Landscape']], default: 'portrait' },
    ],
    run: async (files, o) => {
      let html = o.html, name = 'page';
      if (files[0]) { html = await files[0].text(); name = baseName(files[0].name); } else if (o.url) {
        try { html = await (await fetch(o.url)).text(); } catch { throw new Error('That website blocks access from other sites. Open it in your browser, save it with Ctrl+S as "Webpage, HTML only", then upload the .html file here.'); }
        html = `<base href="${esc(o.url)}">${html}`;
        name = new URL(o.url).hostname;
      }
      if (!html?.trim()) throw new Error('Upload an HTML file, paste HTML, or enter a URL.');
      return out(`${name}.pdf`, await htmlToPdf(html, o));
    },
  },

  // CONVERT FROM PDF
  {
    id: 'pdf-to-jpg', name: 'PDF to JPG', cat: 'Convert from PDF', glyph: 'IMG', desc: 'Turn each page into an image, or extract the images inside.', accept: '.pdf',
    options: [
      { key: 'mode', label: 'Mode', type: 'select', options: [['pages', 'Page to image'], ['extract', 'Extract embedded images']], default: 'pages' },
      { key: 'format', label: 'Format', type: 'select', options: [['jpeg', 'JPG'], ['png', 'PNG']], default: 'jpeg', showIf: (o) => o.mode === 'pages' },
      { key: 'dpi', label: 'Quality', type: 'select', options: [['72', 'Low (72 dpi)'], ['150', 'Normal (150 dpi)'], ['300', 'High (300 dpi)']], default: '150', showIf: (o) => o.mode === 'pages' },
      { ...PAGES_OPT, showIf: (o) => o.mode === 'pages' },
    ],
    run: async ([f], o, ctx) => {
      const res = [];
      if (o.mode === 'extract') {
        const pdf = await loadPdf(f);
        let n = 0;
        for (const [, obj] of pdf.context.enumerateIndirectObjects()) {
          if (!(obj instanceof PDFRawStream)) continue;
          const info = imageInfo(pdf, obj);
          if (!info) continue;
          n++;
          if (info.filter === '/DCTDecode') { res.push(out(`image-${n}.jpg`, new Blob([obj.contents], { type: 'image/jpeg' }))); continue; }
          const bmp = await decodeImage(obj, info);
          if (!bmp) continue;
          const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
          c.getContext('2d').drawImage(bmp, 0, 0);
          res.push(out(`image-${n}.png`, await canvasBlob(c, 'image/png')));
        }
        if (!res.length) throw new Error('No extractable images found in this PDF.');
        return maybeZip(res, `${baseName(f.name)}-images.zip`);
      }
      const doc = await openPdfjs(f);
      const ext = o.format === 'png' ? 'png' : 'jpg';
      for (const i of parsePages(o.pages, doc.numPages)) {
        ctx.progress(`Page ${i + 1}/${doc.numPages}`);
        res.push(out(`${baseName(f.name)}-${i + 1}.${ext}`, await canvasBlob(await renderPage(doc, i + 1, +o.dpi / 72), `image/${o.format}`, 0.9)));
      }
      return maybeZip(res, `${baseName(f.name)}-images.zip`);
    },
  },
  {
    id: 'pdf-to-word', name: 'PDF to Word', cat: 'Convert from PDF', glyph: 'W', desc: 'Convert PDF into an editable DOCX document.', accept: '.pdf',
    options: [{ key: 'mode', label: 'Conversion', type: 'select', options: [['text', 'Editable text (recommended)'], ['layout', 'Exact look (pages as images)']], default: 'text' }],
    run: ([f], o, ctx) => pdfToWord(f, o, ctx),
  },
  { id: 'pdf-to-ppt', name: 'PDF to PowerPoint', cat: 'Convert from PDF', glyph: 'P', desc: 'Turn each PDF page into a PPTX slide. Page text goes into the speaker notes.', accept: '.pdf', run: ([f], o, ctx) => pdfToPpt(f, o, ctx) },
  {
    id: 'pdf-to-excel', name: 'PDF to Excel', cat: 'Convert from PDF', glyph: 'X', desc: 'Pull tables out of a PDF into an XLSX spreadsheet.', accept: '.pdf',
    options: [{ key: 'sheets', label: 'Sheets', type: 'select', options: [['page', 'One sheet per page'], ['one', 'Everything in one sheet']], default: 'page' }],
    run: ([f], o, ctx) => pdfToExcel(f, o, ctx),
  },
  {
    id: 'pdf-to-pdfa', name: 'PDF to PDF/A', cat: 'Convert from PDF', glyph: 'A', desc: 'Convert to PDF/A for long-term archiving.', accept: '.pdf',
    options: [
      { key: 'level', label: 'Conformance', type: 'select', options: [['2b', 'PDF/A-2b (recommended)'], ['1b', 'PDF/A-1b'], ['3b', 'PDF/A-3b']], default: '2b' },
      { key: 'rasterize', label: 'Flatten pages (guarantees embedded fonts, text no longer selectable)', type: 'checkbox', default: false },
    ],
    run: ([f], o, ctx) => toPdfA(f, o, ctx),
  },

  // EDIT
  {
    id: 'rotate', name: 'Rotate PDF', cat: 'Edit', glyph: 'ROT', desc: 'Rotate all or selected pages.', accept: '.pdf', multiple: true,
    options: [{ key: 'angle', label: 'Rotation', type: 'select', options: [['90', '90° clockwise'], ['180', '180°'], ['270', '90° counter-clockwise']], default: '90' }, PAGES_OPT],
    run: async (files, o) => {
      const res = [];
      for (const f of files) {
        const pdf = await loadPdf(f);
        for (const i of parsePages(o.pages, pdf.getPageCount())) { const p = pdf.getPage(i); p.setRotation(degrees((p.getRotation().angle + +o.angle) % 360)); }
        res.push(await save(pdf, `${baseName(f.name)}-rotated.pdf`));
      }
      return maybeZip(res, 'rotated.zip');
    },
  },
  {
    id: 'page-numbers', name: 'Add page numbers', cat: 'Edit', glyph: '123', desc: 'Number your pages with the position, style and range you choose.', accept: '.pdf',
    options: [
      { key: 'position', label: 'Position', type: 'select', options: [['bc', 'Bottom center'], ['br', 'Bottom right'], ['bl', 'Bottom left'], ['tc', 'Top center'], ['tr', 'Top right'], ['tl', 'Top left']], default: 'bc' },
      { key: 'format', label: 'Text', type: 'select', options: [['{n}', '1'], ['Page {n}', 'Page 1'], ['{n} of {total}', '1 of 10'], ['Page {n} of {total}', 'Page 1 of 10'], ['- {n} -', '- 1 -']], default: '{n}' },
      { key: 'start', label: 'First number', type: 'number', default: 1 },
      { ...PAGES_OPT, label: 'Pages to number' },
      { key: 'size', label: 'Font size', type: 'number', default: 11, min: 4 },
      { key: 'color', label: 'Color', type: 'color', default: '#222222' },
      { key: 'margin', label: 'Margin', type: 'select', options: [['18', 'Small'], ['30', 'Recommended'], ['50', 'Big']], default: '30' },
    ],
    run: async ([f], o) => {
      const pdf = await loadPdf(f), font = await pdf.embedFont(StandardFonts.Helvetica);
      const idx = parsePages(o.pages, pdf.getPageCount());
      const [r, g, b] = hexToRgb(o.color), size = +o.size, m = +o.margin;
      idx.forEach((i, k) => {
        const page = pdf.getPage(i), [vw, vh] = visualSize(page);
        const text = safeText(o.format.replace('{n}', +o.start + k).replace('{total}', idx.length + +o.start - 1));
        const tw = font.widthOfTextAtSize(text, size);
        const px = o.position[1] === 'l' ? m : o.position[1] === 'r' ? vw - m - tw : (vw - tw) / 2;
        const py = o.position[0] === 't' ? m + size * 0.8 : vh - m;
        const p = toPdf(page, px / vw, py / vh);
        page.drawText(text, { x: p.x, y: p.y, size, font, color: rgb(r, g, b), rotate: degrees(pageRot(page)) });
      });
      return save(pdf, `${baseName(f.name)}-numbered.pdf`);
    },
  },
  {
    id: 'watermark', name: 'Add watermark', cat: 'Edit', glyph: 'WM', desc: 'Stamp text or an image over your PDF.', accept: '.pdf',
    options: [
      { key: 'kind', label: 'Watermark type', type: 'select', options: [['text', 'Text'], ['image', 'Image']], default: 'text' },
      { key: 'text', label: 'Text', type: 'text', default: 'CONFIDENTIAL', showIf: (o) => o.kind === 'text' },
      { key: 'font', label: 'Font', type: 'select', options: [['helvetica-bold', 'Helvetica Bold'], ['helvetica', 'Helvetica'], ['times', 'Times'], ['courier', 'Courier']], default: 'helvetica-bold', showIf: (o) => o.kind === 'text' },
      { key: 'size', label: 'Font size', type: 'number', default: 48, min: 6, showIf: (o) => o.kind === 'text' },
      { key: 'color', label: 'Color', type: 'color', default: '#d0302f', showIf: (o) => o.kind === 'text' },
      { key: 'image', label: 'Image', type: 'file', accept: 'image/*', showIf: (o) => o.kind === 'image' },
      { key: 'scale', label: 'Image width (% of page)', type: 'number', default: 40, min: 1, max: 100, showIf: (o) => o.kind === 'image' },
      { key: 'position', label: 'Position', type: 'select', options: [['mc', 'Center'], ['tile', 'Tiled (mosaic)'], ['tl', 'Top left'], ['tc', 'Top center'], ['tr', 'Top right'], ['ml', 'Middle left'], ['mr', 'Middle right'], ['bl', 'Bottom left'], ['bc', 'Bottom center'], ['br', 'Bottom right']], default: 'mc' },
      { key: 'rotation', label: 'Rotation', type: 'select', options: [['0', '0°'], ['45', '45°'], ['-45', '-45°'], ['90', '90°']], default: '45' },
      { key: 'opacity', label: 'Opacity (%)', type: 'range', default: 35, min: 5, max: 100 },
      { key: 'layer', label: 'Layer', type: 'select', options: [['over', 'Over the content'], ['under', 'Below the content']], default: 'over' },
      PAGES_OPT,
    ],
    run: async ([f], o) => {
      const pdf = await loadPdf(f);
      const th = (+o.rotation * Math.PI) / 180, op = +o.opacity / 100;
      let font, img, text;
      if (o.kind === 'image') { if (!o.image) throw new Error('Choose a watermark image.'); img = await embedImage(pdf, o.image); } else {
        font = await pdf.embedFont(FONTS[o.font]); text = safeText(o.text || ' ');
      }
      const [r, g, b] = hexToRgb(o.color);
      for (const i of parsePages(o.pages, pdf.getPageCount())) {
        const page = pdf.getPage(i), [vw, vh] = visualSize(page);
        const w = img ? (vw * +o.scale) / 100 : font.widthOfTextAtSize(text, +o.size);
        const h = img ? (w * img.height) / img.width : +o.size * 0.72;
        const bw = Math.abs(w * Math.cos(th)) + Math.abs(h * Math.sin(th)), bh = Math.abs(w * Math.sin(th)) + Math.abs(h * Math.cos(th));
        const pad = 24;
        const centers = [];
        if (o.position === 'tile') {
          for (let y = bh / 2; y < vh + bh; y += bh + 60) for (let x = bw / 2; x < vw + bw; x += bw + 60) centers.push([x, y]);
        } else {
          const cx = { l: pad + bw / 2, c: vw / 2, r: vw - pad - bw / 2 }[o.position[1]];
          const cy = { t: pad + bh / 2, m: vh / 2, b: vh - pad - bh / 2 }[o.position[0]];
          centers.push([cx, cy]);
        }
        const draws = centers.map(([cx, cy]) => {
          // Anchor = center minus the rotated half-diagonal (visual y-up frame).
          const ax = cx - (Math.cos(th) * w) / 2 + (Math.sin(th) * h) / 2;
          const ay = vh - cy - (Math.sin(th) * w) / 2 - (Math.cos(th) * h) / 2;
          const p = toPdf(page, ax / vw, (vh - ay) / vh);
          const rotate = degrees(pageRot(page) + +o.rotation);
          return () => (img ? page.drawImage(img, { x: p.x, y: p.y, width: w, height: h, rotate, opacity: op })
            : page.drawText(text, { x: p.x, y: p.y, size: +o.size, font, color: rgb(r, g, b), rotate, opacity: op }));
        });
        if (o.layer === 'under') {
          // pdf-lib appends one new content stream per page; move it in front of the original content.
          draws.forEach((d) => d());
          const contents = page.node.Contents();
          if (contents instanceof PDFArray && contents.size() > 1) {
            const added = contents.get(contents.size() - 1);
            contents.remove(contents.size() - 1);
            contents.insert(0, added);
          }
        } else draws.forEach((d) => d());
      }
      return save(pdf, `${baseName(f.name)}-watermarked.pdf`);
    },
  },
  {
    id: 'crop', name: 'Crop PDF', cat: 'Edit', glyph: 'CRP', desc: 'Trim margins or select an area to keep.', accept: '.pdf', editor: 'crop',
    options: [{ key: 'all', label: 'Apply this crop to every page', type: 'checkbox', default: true }],
    run: async ([f], o, ctx, items) => {
      const r0 = items?.[0];
      if (!r0) throw new Error('Drag on a page to select the area to keep.');
      const pdf = await loadPdf(f);
      const idx = o.all ? pdf.getPageIndices() : [r0.page];
      for (const i of idx) {
        const page = pdf.getPage(i), r = rectToPdf(page, r0.x, r0.y, r0.w, r0.h);
        page.setCropBox(r.x, r.y, r.width, r.height);
        page.setMediaBox(r.x, r.y, r.width, r.height);
      }
      return save(pdf, `${baseName(f.name)}-cropped.pdf`);
    },
  },
  { id: 'edit', name: 'Edit PDF', cat: 'Edit', glyph: 'EDT', desc: 'Add text, images, shapes, highlights, freehand drawings and whiteout.', accept: '.pdf', editor: 'edit', run: ([f], o, ctx, items) => applyItems(f, items, 'edited') },

  // SECURITY
  {
    id: 'unlock', name: 'Unlock PDF', cat: 'Security', glyph: 'UNL', desc: 'Remove the password and restrictions from a PDF you have access to.', accept: '.pdf',
    options: [{ key: 'password', label: 'Password (leave empty if it only has restrictions)', type: 'password', default: '' }],
    run: async ([f], o) => {
      let pdf;
      try { pdf = await PDFDocument.load(await bytes(f), { password: o.password }); } catch (e) {
        throw new Error(/password/i.test(e.message) ? 'Wrong password.' : `Could not unlock: ${e.message}`);
      }
      return save(pdf, `${baseName(f.name)}-unlocked.pdf`);
    },
  },
  {
    id: 'protect', name: 'Protect PDF', cat: 'Security', glyph: 'PWD', desc: 'Encrypt your PDF with a password (AES-256).', accept: '.pdf',
    options: [
      { key: 'password', label: 'Password', type: 'password', default: '' },
      { key: 'confirm', label: 'Repeat password', type: 'password', default: '' },
      { key: 'print', label: 'Allow printing', type: 'checkbox', default: true },
      { key: 'copy', label: 'Allow copying text', type: 'checkbox', default: true },
      { key: 'modify', label: 'Allow editing', type: 'checkbox', default: false },
    ],
    run: async ([f], o) => {
      if (!o.password) throw new Error('Enter a password.');
      if (o.password !== o.confirm) throw new Error('The passwords don\'t match.');
      const pdf = await loadPdf(f);
      const owner = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
      pdf.encrypt({
        userPassword: o.password, ownerPassword: owner,
        permissions: { printing: o.print ? 'highResolution' : false, copying: o.copy, modifying: o.modify, annotating: o.modify, fillingForms: true, contentAccessibility: true, documentAssembly: o.modify },
      });
      return save(pdf, `${baseName(f.name)}-protected.pdf`);
    },
  },
  { id: 'sign', name: 'Sign PDF', cat: 'Security', glyph: 'SIG', desc: 'Draw, type or upload your signature and place it, along with dates, initials and text.', accept: '.pdf', editor: 'sign', run: ([f], o, ctx, items) => applyItems(f, items, 'signed') },
  {
    id: 'redact', name: 'Redact PDF', cat: 'Security', glyph: 'RED', desc: 'Permanently black out sensitive text and areas.', accept: '.pdf', editor: 'redact',
    options: [
      { key: 'color', label: 'Box color', type: 'color', default: '#000000' },
      { key: 'dpi', label: 'Output quality', type: 'select', options: [['150', 'Normal (150 dpi)'], ['220', 'High (220 dpi)'], ['300', 'Very high (300 dpi)']], default: '220' },
    ],
    run: (files, o, ctx, items) => redactPdf(files[0], o, ctx, items),
  },
  {
    id: 'compare', name: 'Compare PDF', cat: 'Security', glyph: 'CMP', desc: 'Spot the differences between two versions of a document.', accept: '.pdf', multiple: true, min: 2, max: 2,
    options: [{ key: 'mode', label: 'Compare', type: 'select', options: [['text', 'Text changes'], ['visual', 'Visual overlay (pixel differences)']], default: 'text' }],
    run: (files, o, ctx) => comparePdfs(files, o, ctx),
  },
];
