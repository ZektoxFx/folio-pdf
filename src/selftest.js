// Engine self-check. Run in the dev server console: (await import('/src/selftest.js')).default()
// Builds fixture files in-browser, runs every non-interactive tool and the editors' run() with synthetic state.
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { TOOLS } from './tools.js';
import { openPdfjs, pageLines, canvasBlob } from './lib.js';

const T = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
const opts = (id, o = {}) => ({ ...Object.fromEntries((T[id].options || []).map((x) => [x.key, x.default])), ...o });
const ctx = { progress: () => {} };
const asFile = (blob, name) => new File([blob], name, { type: blob.type });
const files = (r) => (r.files ? r.files : [].concat(r));
async function pages(r) { const f = files(r)[0]; return (await PDFDocument.load(new Uint8Array(await f.blob.arrayBuffer()), { ignoreEncryption: true })).getPageCount(); }
async function text(r) { const d = await openPdfjs(files(r)[0].blob); return (await pageLines(d, 1)).map((l) => l.text).join(' '); }

async function fixtures() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const c = document.createElement('canvas'); c.width = 1200; c.height = 800;
  const g = c.getContext('2d');
  for (let i = 0; i < 400; i++) { g.fillStyle = `hsl(${i * 7},70%,50%)`; g.fillRect(Math.random() * 1200, Math.random() * 800, 60, 60); }
  const jpg = await pdf.embedJpg(new Uint8Array(await (await canvasBlob(c, 'image/jpeg', 0.98)).arrayBuffer()));
  for (let i = 1; i <= 3; i++) {
    const p = pdf.addPage([595, 842]);
    p.drawText(`Hello page ${i} secret`, { x: 50, y: 780, size: 20, font });
    p.drawText('Name', { x: 50, y: 700, size: 12, font }); p.drawText('Qty', { x: 150, y: 700, size: 12, font }); p.drawText('Price', { x: 250, y: 700, size: 12, font });
    p.drawText('Apple', { x: 50, y: 680, size: 12, font }); p.drawText('3', { x: 150, y: 680, size: 12, font }); p.drawText('1.50', { x: 250, y: 680, size: 12, font });
    p.drawImage(jpg, { x: 50, y: 200, width: 450, height: 300 });
  }
  const a = asFile(new Blob([await pdf.save()], { type: 'application/pdf' }), 'a.pdf');
  const pdf2 = await PDFDocument.load(await pdf.save());
  pdf2.getPage(0).drawText('CHANGED', { x: 300, y: 780, size: 20, font: await pdf2.embedFont(StandardFonts.Helvetica) });
  const b = asFile(new Blob([await pdf2.save()], { type: 'application/pdf' }), 'b.pdf');
  const png = asFile(await canvasBlob(c, 'image/png'), 'pic.png');
  const jpgFile = asFile(await canvasBlob(c, 'image/jpeg'), 'pic.jpg');
  const { Document, Packer, Paragraph, HeadingLevel } = await import('docx');
  const docx = asFile(await Packer.toBlob(new Document({ sections: [{ children: [new Paragraph({ text: 'Docx Title', heading: HeadingLevel.HEADING_1 }), new Paragraph('Body paragraph text.')] }] })), 'w.docx');
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Item', 'Qty'], ['Pen', 4]]), 'Stock');
  const xlsx = asFile(new Blob([XLSX.write(wb, { type: 'array', bookType: 'xlsx' })]), 's.xlsx');
  const { default: P } = await import('pptxgenjs');
  const pp = new P(); const sl = pp.addSlide(); sl.addText('Slide Title', { x: 1, y: 1, w: 8, h: 1, fontSize: 32 }); sl.addImage({ data: c.toDataURL('image/png'), x: 1, y: 2.5, w: 3, h: 2 });
  const pptx = asFile(await pp.write({ outputType: 'blob' }), 'p.pptx');
  return { a, b, png, jpgFile, docx, xlsx, pptx };
}

export default async function selftest() {
  const F = await fixtures();
  const results = [];
  const check = async (name, fn) => {
    try { const v = await fn(); results.push([name, v === true ? 'ok' : `FAIL: ${v}`]); } catch (e) { results.push([name, `ERROR: ${e.message}`]); console.error(name, e); }
  };
  const run = (id, f, o, state) => T[id].run(f, opts(id, o), ctx, state);

  await check('merge', async () => (await pages(await run('merge', [F.a, F.b]))) === 6 || 'pages');
  await check('split ranges', async () => files(await run('split', [F.a], { ranges: '1, 2-3' }))[0].name.endsWith('.zip') || 'zip');
  await check('split merge', async () => (await pages(await run('split', [F.a], { ranges: '1,3', merge: true }))) === 2 || 'pages');
  await check('remove', async () => (await pages(await run('remove-pages', [F.a], { pages: '2' }))) === 2 || 'pages');
  await check('extract', async () => (await pages(await run('extract-pages', [F.a], { pages: '2-3' }))) === 2 || 'pages');
  await check('organize', async () => (await pages(await run('organize', [F.a, F.b], {}, [{ file: 1, index: 0, rotate: 90 }, { blank: true, size: [300, 300] }, { file: 0, index: 2, rotate: 0 }]))) === 3 || 'pages');
  await check('scan', async () => (await pages(await run('scan', [F.jpgFile, F.png]))) === 2 || 'pages');
  await check('compress', async () => { const r = await run('compress', [F.a]); const sz = r.files[0].blob.size; return sz < F.a.size || `size ${sz} vs ${F.a.size}: ${r.note}`; });
  await check('repair', async () => (await pages(await run('repair', [F.a]))) === 3 || 'pages');
  await check('jpg-to-pdf', async () => (await pages(await run('jpg-to-pdf', [F.jpgFile, F.png]))) === 2 || 'pages');
  await check('word-to-pdf', async () => (await pages(await run('word-to-pdf', [F.docx]))) >= 1 || 'pages');
  await check('excel-to-pdf', async () => (await pages(await run('excel-to-pdf', [F.xlsx]))) >= 1 || 'pages');
  await check('ppt-to-pdf', async () => { const r = await run('ppt-to-pdf', [F.pptx]); return (await text(r)).includes('Slide Title') || `text: ${await text(r)}`; });
  await check('html-to-pdf', async () => (await pages(await run('html-to-pdf', [], { html: '<h1>Hi</h1><p>Para</p>' }))) >= 1 || 'pages');
  await check('pdf-to-jpg pages', async () => files(await run('pdf-to-jpg', [F.a], { pages: '1' }))[0].blob.type === 'image/jpeg' || 'type');
  await check('pdf-to-jpg extract', async () => files(await run('pdf-to-jpg', [F.a], { mode: 'extract' }))[0].name.endsWith('.jpg') || 'name');
  await check('pdf-to-word', async () => files(await run('pdf-to-word', [F.a]))[0].blob.size > 1000 || 'size');
  await check('pdf-to-word layout', async () => files(await run('pdf-to-word', [F.a], { mode: 'layout' }))[0].blob.size > 1000 || 'size');
  await check('pdf-to-ppt', async () => files(await run('pdf-to-ppt', [F.a]))[0].blob.size > 1000 || 'size');
  await check('pdf-to-excel', async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(await files(await run('pdf-to-excel', [F.a]))[0].blob.arrayBuffer());
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
    return JSON.stringify(rows).includes('["Name","Qty","Price"],["Apple",3,1.5]') || JSON.stringify(rows);
  });
  await check('pdf-to-pdfa', async () => {
    const r = await run('pdf-to-pdfa', [F.a]);
    const s = new TextDecoder('latin1').decode(new Uint8Array(await r.files[0].blob.arrayBuffer()));
    return (s.includes('pdfaid:part') && s.includes('/OutputIntents') && /\/ID\s*\[/.test(s)) || 'markers missing';
  });
  await check('rotate', async () => { const r = await run('rotate', [F.a], { pages: '1' }); const d = await PDFDocument.load(new Uint8Array(await r.blob.arrayBuffer())); return d.getPage(0).getRotation().angle === 90 || 'angle'; });
  await check('page-numbers', async () => (await text(await run('page-numbers', [F.a], { format: 'Page {n} of {total}' }))).includes('Page 1 of 3') || 'text');
  await check('watermark text', async () => (await text(await run('watermark', [F.a], { text: 'DRAFT', rotation: '0' }))).includes('DRAFT') || 'text');
  await check('watermark under', async () => (await pages(await run('watermark', [F.a], { layer: 'under', position: 'tile' }))) === 3 || 'pages');
  await check('watermark image', async () => (await pages(await run('watermark', [F.a], { kind: 'image', image: F.png }))) === 3 || 'pages');
  await check('crop', async () => { const r = await run('crop', [F.a], {}, [{ page: 0, x: 0.1, y: 0.1, w: 0.5, h: 0.5 }]); const p = (await PDFDocument.load(new Uint8Array(await r.blob.arrayBuffer()))).getPage(2).getCropBox(); return (Math.abs(p.width - 297.5) < 1 && Math.abs(p.y - 336.8) < 1) || JSON.stringify(p); });
  await check('edit', async () => {
    const r = await run('edit', [F.a], {}, [{ type: 'text', page: 0, x: 0.1, y: 0.5, text: 'Edited here', size: 0.02, color: '#ff0000', font: 'helvetica' }, { type: 'text', page: 0, x: 0.1, y: 0.6, text: 'Unicode ✓ 日本', size: 0.02, color: '#000000', font: 'helvetica' }, { type: 'rect', page: 0, x: 0.5, y: 0.5, w: 0.1, h: 0.1, color: '#00ff00' }, { type: 'whiteout', page: 1, x: 0, y: 0, w: 0.2, h: 0.1 }, { type: 'highlight', page: 0, x: 0.1, y: 0.1, w: 0.3, h: 0.05, color: '#ffeb3b' }, { type: 'path', page: 0, points: [[0.1, 0.1], [0.2, 0.2], [0.3, 0.1]], color: '#0000ff', width: 0.004 }]);
    return (await text(r)).includes('Edited here') || await text(r);
  });
  await check('sign', async () => {
    const c = document.createElement('canvas'); c.width = 200; c.height = 60; c.getContext('2d').fillRect(10, 20, 180, 5);
    return (await pages(await run('sign', [F.a], {}, [{ type: 'image', page: 2, x: 0.6, y: 0.8, w: 0.3, h: 0.09, src: c.toDataURL('image/png') }]))) === 3 || 'pages';
  });
  await check('redact', async () => {
    const r = await run('redact', [F.a], {}, [{ page: 0, x: 0, y: 0, w: 1, h: 0.1, type: 'redact' }]);
    const d = await openPdfjs(r.files[0].blob);
    const t1 = (await pageLines(d, 1)).map((l) => l.text).join(' '), t2 = (await pageLines(d, 2)).map((l) => l.text).join(' ');
    return (!t1.includes('secret') && t2.includes('secret')) || `p1="${t1}" p2="${t2}"`;
  });
  await check('protect+unlock', async () => {
    const r = await run('protect', [F.a], { password: 'pw123', confirm: 'pw123' });
    const enc = asFile(r.blob, 'enc.pdf');
    try { await openPdfjs(enc); return 'opened without password'; } catch { /* expected */ }
    const ok = await openPdfjs(enc, 'pw123');
    if (ok.numPages !== 3) return 'pages after decrypt';
    try { await run('unlock', [enc], { password: 'wrong' }); return 'wrong password accepted'; } catch { /* expected */ }
    const u = await run('unlock', [enc], { password: 'pw123' });
    const d = await openPdfjs(u.blob);
    return ((await pageLines(d, 1)).some((l) => l.text.includes('Hello page 1'))) || 'unlocked text missing';
  });
  await check('compare text', async () => (await run('compare', [F.a, F.b])).html.includes('<ins>') || 'no ins');
  await check('compare visual', async () => (await run('compare', [F.a, F.b], { mode: 'visual' })).html.includes('px changed') || 'no diff');
  console.table(results);
  return results;
}
