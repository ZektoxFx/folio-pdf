// Interactive editors. Each returns { state() } which the tool's run() receives.
// Annotator items use fractions (0..1) of the page as displayed, from the top-left.
import { openPdfjs, renderPage, esc } from './lib.js';
import { CSS_FONTS } from './tools.js';
import { icon } from './icons.js';
import { sortable } from './sortable.js';

export function mountEditor(kind, root, files) {
  return kind === 'organize' ? organize(root, files) : annotator(kind, root, files[0]);
}

// ---------------- Organize: page grid ----------------
// Quarter-turned thumbnails shrink so they still fit the slot they came from.
const viewTransform = (p) => {
  const v = p.view ?? 0, [w, h] = p.size;
  return `rotate(${v}deg) scale(${(((v / 90) % 2) + 2) % 2 ? Math.min(w / h, h / w) : 1})`;
};
async function organize(root, files) {
  root.innerHTML = '<p class="muted">Loading pages…</p>';
  const pages = [];
  for (const [fi, f] of files.entries()) {
    const doc = await openPdfjs(f);
    for (let i = 1; i <= doc.numPages; i++) {
      const c = await renderPage(doc, i, 0.35);
      const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
      pages.push({ file: fi, index: i - 1, rotate: 0, thumb: c.toDataURL('image/jpeg', 0.7), size: [vp.width, vp.height], label: `${files.length > 1 ? `${fi + 1}.` : ''}${i}` });
    }
  }
  const card = (p) => `
      <div class="org-card" tabindex="0" aria-label="${p.blank ? 'Blank page' : `Page ${p.label}`}, press Alt plus arrow keys to move">
        <div class="org-thumb">${p.blank ? '<div class="blank">Blank</div>' : `<img src="${p.thumb}" style="transform:${viewTransform(p)}" alt="" draggable="false">`}</div>
        <span class="org-label">${p.blank ? 'Blank' : p.label}</span>
        <div class="org-tools">
          <button title="Rotate left" aria-label="Rotate left" data-a="rl">${icon('rotateLeft', 15)}</button>
          <button title="Rotate right" aria-label="Rotate right" data-a="rr">${icon('rotate', 15)}</button>
          <button title="Insert blank page after" aria-label="Insert blank page after" data-a="blank">${icon('plus', 15)}</button>
          <button title="Delete page" aria-label="Delete page" data-a="del">${icon('trash', 15)}</button>
        </div>
      </div>`;
  root.innerHTML = `<div class="sub-bar"><span class="secondary count"></span>
      <button class="btn btn-plain" data-a="blank-end">${icon('square', 17)}Blank Page</button>
      <button class="btn btn-plain" data-a="rot-all">${icon('rotate', 17)}Rotate All</button>
      <button class="btn btn-plain" data-a="reverse">${icon('reverse', 17)}Reverse</button></div>
      <div class="org-grid"></div>`;
  const grid = root.querySelector('.org-grid');
  const count = () => { root.querySelector('.count').textContent = `${pages.length} pages · Drag to reorder`; };
  const draw = () => { grid.innerHTML = pages.map(card).join(''); count(); };
  root.onclick = (e) => {
    const b = e.target.closest('button[data-a]');
    if (!b) return;
    const el = b.closest('.org-card'), i = el ? [...grid.children].indexOf(el) : -1, p = pages[i];
    // `view` accumulates so the thumbnail always turns the short way (270° → 360°, not back to 0°).
    const rotate = (q, d) => { q.rotate = (q.rotate + d + 360) % 360; q.view = (q.view ?? 0) + d; };
    ({
      rl: () => rotate(p, -90),
      rr: () => rotate(p, 90),
      del: () => pages.splice(i, 1),
      blank: () => pages.splice(i + 1, 0, { blank: true, size: p.size }),
      'blank-end': () => pages.push({ blank: true, size: pages.at(-1)?.size || [595.28, 841.89] }),
      'rot-all': () => pages.forEach((q) => rotate(q, 90)),
      reverse: () => pages.reverse(),
    })[b.dataset.a]();
    // Rotation animates in place; structural changes redraw.
    const turn = (c, q) => { const img = c.querySelector('img'); if (img) img.style.transform = viewTransform(q, img); };
    if (b.dataset.a === 'rl' || b.dataset.a === 'rr') turn(el, p);
    else if (b.dataset.a === 'rot-all') grid.querySelectorAll('.org-card').forEach((c, k) => turn(c, pages[k]));
    else draw();
  };
  sortable(grid, { item: '.org-card', onReorder: (from, to) => pages.splice(to, 0, pages.splice(from, 1)[0]) });
  draw();
  return { state: () => pages };
}

// ---------------- Annotator: Sign / Edit / Redact / Crop ----------------
const MODES = {
  edit: [['select', 'cursor', 'Select'], ['text', 'text', 'Text'], ['draw', 'pencil', 'Draw'], ['rect', 'rect', 'Shape'], ['highlight', 'highlighter', 'Highlight'], ['whiteout', 'eraser', 'Whiteout'], ['image', 'image', 'Image']],
  sign: [['signature', 'signature', 'Signature'], ['initials', 'initials', 'Initials'], ['text', 'text', 'Text'], ['date', 'calendar', 'Date'], ['image', 'image', 'Stamp'], ['select', 'cursor', 'Select']],
  redact: [['redact', 'redact', 'Mark Area'], ['select', 'cursor', 'Select']],
  crop: [['crop', 'crop', 'Select Area']],
};
const RECTS = new Set(['rect', 'highlight', 'whiteout', 'redact', 'crop']);

async function annotator(kind, root, file) {
  const doc = await openPdfjs(file);
  const items = [];
  const st = { mode: MODES[kind][0][0], color: kind === 'edit' ? '#d0302f' : '#1a237e', size: 14, font: 'helvetica', pending: null, outline: false };
  if (kind === 'sign') st.mode = 'select';
  const dims = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
    dims.push([vp.width, vp.height]);
  }

  root.innerHTML = `
    <div class="ann-bar" role="toolbar" aria-label="Tools">
      <div class="tool-seg">${MODES[kind].map(([m, ic, l]) => `<button class="tbtn" data-mode="${m}" title="${l}">${icon(ic, 18)}<span>${l}</span></button>`).join('')}</div>
      ${kind === 'edit' || kind === 'sign' ? `
        <span class="sep"></span>
        <label class="swatch" title="Color"><input type="color" data-k="color" value="${st.color}" aria-label="Color"><i style="background:${st.color}"></i></label>
        <label class="tl" title="Size"><input type="number" data-k="size" value="${st.size}" min="4" max="200" aria-label="Font size"><span>pt</span></label>
        <label class="tl"><select data-k="font" aria-label="Font">${Object.keys(CSS_FONTS).map((f) => `<option value="${f}">${f.replace('-', ' ').replace(/^\w/, (c) => c.toUpperCase())}</option>`).join('')}</select></label>
        ${kind === 'edit' ? '<label class="tl check"><input type="checkbox" class="switch sm" data-k="outline">Outline</label>' : ''}` : ''}
      ${kind === 'redact' ? `<span class="sep"></span><label class="find">${icon('search', 16)}<input class="search" placeholder="Find text to redact" aria-label="Text to redact"></label><button class="tbtn" data-act="find"><span>Mark All</span></button>` : ''}
      <span class="spacer"></span>
      <button class="tbtn icon-only" data-act="undo" title="Undo" aria-label="Undo">${icon('undo', 18)}</button>
      <button class="tbtn icon-only" data-act="clear" title="Clear all" aria-label="Clear all">${icon('trash', 18)}</button>
      <input type="file" accept="image/*" hidden class="img-input">
    </div>
    <p class="ann-hint secondary" aria-live="polite"></p>
    <div class="ann-pages">${dims.map(([w, h], i) => `
      <div class="ann-page" data-p="${i}" style="aspect-ratio:${w}/${h}">
        <canvas></canvas><svg class="ink" viewBox="0 0 1 1" preserveAspectRatio="none"></svg><div class="layer"></div>
        <span class="pno">${i + 1}</span>
      </div>`).join('')}</div>`;
  const bar = root.querySelector('.ann-bar'), hint = root.querySelector('.ann-hint');
  const pageEls = [...root.querySelectorAll('.ann-page')];

  // Lazy page rendering.
  const io = new IntersectionObserver(async (entries) => {
    for (const en of entries) {
      if (!en.isIntersecting || en.target.dataset.done) continue;
      en.target.dataset.done = 1;
      const i = +en.target.dataset.p;
      const scale = (en.target.clientWidth * Math.min(devicePixelRatio, 2)) / dims[i][0];
      const c = await renderPage(doc, i + 1, scale);
      en.target.querySelector('canvas').replaceWith(c);
    }
  }, { rootMargin: '400px' });
  pageEls.forEach((el) => io.observe(el));

  const HINTS = {
    select: 'Drag items to move them, use the corner to resize, × to delete.', text: 'Click on the page where the text should go, then type.', date: 'Click on the page to place today\'s date.',
    draw: 'Draw freehand on the page.', rect: 'Drag to draw a rectangle.', highlight: 'Drag over the area to highlight.', whiteout: 'Drag over content to hide it with white.',
    image: 'Click on the page to place the image.', place: 'Click on the page to place it.', redact: 'Drag over anything you want permanently removed, or search for text.',
    crop: 'Drag to select the area to keep.', signature: '', initials: '',
  };
  const setMode = (m) => {
    st.mode = m;
    bar.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === m || (m === 'place' && b.dataset.mode === st.placeFrom)));
    hint.textContent = HINTS[m] || '';
    root.classList.toggle('drawing', m !== 'select');
  };

  const frac = (e, el) => { const r = el.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  const pageOf = (i) => pageEls[i];
  let selected = null;

  function renderItem(it) {
    it.el?.remove();
    const pg = pageOf(it.page);
    if (it.type === 'path') {
      const pl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      pl.setAttribute('points', it.points.map((p) => p.join(',')).join(' '));
      pl.setAttribute('stroke', it.color);
      pl.style.strokeWidth = `${it.width * 100}cqw`;
      pg.querySelector('.ink').append(pl);
      it.el = pl;
      return;
    }
    const el = document.createElement('div');
    el.className = `item it-${it.type}${selected === it ? ' sel' : ''}`;
    Object.assign(el.style, { left: `${it.x * 100}%`, top: `${it.y * 100}%` });
    if (it.type !== 'text') Object.assign(el.style, { width: `${it.w * 100}%`, height: `${it.h * 100}%` });
    if (it.type === 'image') el.innerHTML = `<img src="${it.src}" alt="" draggable="false">`;
    if (RECTS.has(it.type)) {
      if (it.type === 'rect') el.style[it.outline ? 'border' : 'background'] = it.outline ? `2px solid ${it.color}` : it.color;
      if (it.type === 'highlight') el.style.background = `${it.color}59`;
    }
    if (it.type === 'text') {
      el.innerHTML = '<span class="grip" title="Drag to move">⠿</span><div class="txt" contenteditable="true" spellcheck="false"></div>';
      const t = el.querySelector('.txt');
      t.textContent = it.text;
      Object.assign(t.style, { fontSize: `${it.size * 100}cqh`, color: it.color, fontFamily: CSS_FONTS[it.font], fontWeight: it.font === 'helvetica-bold' ? 700 : 400 });
      t.oninput = () => { it.text = t.innerText.replace(/\n$/, ''); };
      t.onfocus = () => select(it);
      t.onblur = () => { if (!it.text.trim()) remove(it); };
    }
    el.insertAdjacentHTML('beforeend', '<button class="x" aria-label="Delete">×</button><span class="rs"></span>');
    pg.querySelector('.layer').append(el);
    it.el = el;
    el.onpointerdown = (e) => {
      if (e.target.classList.contains('x')) { remove(it); e.stopPropagation(); return; }
      if (e.target.classList.contains('txt')) { e.stopPropagation(); return; }
      e.stopPropagation(); e.preventDefault();
      select(it);
      const resizing = e.target.classList.contains('rs');
      const layer = pg.querySelector('.layer');
      const [sx, sy] = frac(e, layer), o = { ...it };
      el.setPointerCapture(e.pointerId);
      el.onpointermove = (ev) => {
        const [x, y] = frac(ev, layer);
        if (resizing && it.type === 'text') it.size = Math.max(0.005, o.size + (y - sy) * 0.5);
        else if (resizing) {
          it.w = Math.max(0.01, o.w + x - sx);
          it.h = it.type === 'image' ? it.w * (o.h / o.w) : Math.max(0.005, o.h + y - sy);
        } else { it.x = o.x + x - sx; it.y = o.y + y - sy; }
        renderItem(it);
      };
      el.onpointerup = () => { el.onpointermove = null; };
    };
  }
  function select(it) {
    selected = it;
    root.querySelectorAll('.item.sel').forEach((e) => e.classList.remove('sel'));
    it?.el?.classList?.add('sel');
  }
  function remove(it) {
    const i = items.indexOf(it);
    if (i >= 0) items.splice(i, 1);
    it.el?.remove();
    if (selected === it) selected = null;
  }
  function add(it) {
    items.push(it);
    renderItem(it);
    return it;
  }
  function addText(page, x, y, text) {
    const it = add({ type: 'text', page, x, y, text, size: st.size / dims[page][1], color: st.color, font: st.font });
    select(it);
    const t = it.el.querySelector('.txt');
    t.focus();
    if (text) getSelection().selectAllChildren(t);
    return it;
  }

  // Page interactions.
  root.querySelectorAll('.layer').forEach((layer) => {
    const page = +layer.parentElement.dataset.p;
    layer.onpointerdown = (e) => {
      const [x, y] = frac(e, layer);
      if (st.mode === 'select') { select(null); document.activeElement?.blur?.(); return; }
      e.preventDefault();
      if (st.mode === 'text') { addText(page, x, y - 0.01, ''); return; }
      if (st.mode === 'date') { addText(page, x, y - 0.01, new Date().toLocaleDateString()); setMode('select'); return; }
      if (st.mode === 'place') {
        const [pw, ph] = dims[page];
        const w = Math.min(0.3, st.pending.w / pw), h = (w * pw * st.pending.ratio) / ph;
        select(add({ type: 'image', page, x: x - w / 2, y: y - h / 2, w, h, src: st.pending.src }));
        setMode('select');
        return;
      }
      layer.setPointerCapture(e.pointerId);
      let it;
      if (st.mode === 'draw') {
        it = add({ type: 'path', page, points: [[x, y]], color: st.color, width: Math.max(1, st.size / 6) / dims[page][0] });
        layer.onpointermove = (ev) => { it.points.push(frac(ev, layer)); renderItem(it); };
      } else if (RECTS.has(st.mode)) {
        if (st.mode === 'crop') items.splice(0).forEach((i) => i.el?.remove());
        it = add({ type: st.mode, page, x, y, w: 0, h: 0, color: st.mode === 'redact' ? '#000000' : st.color, outline: st.outline });
        layer.onpointermove = (ev) => {
          const [x2, y2] = frac(ev, layer);
          Object.assign(it, { x: Math.min(x, x2), y: Math.min(y, y2), w: Math.abs(x2 - x), h: Math.abs(y2 - y) });
          renderItem(it);
        };
      }
      layer.onpointerup = () => {
        layer.onpointermove = null;
        if (it && it.type !== 'path' && (it.w < 0.005 || it.h < 0.003)) remove(it);
        if (it && it.type === 'path' && it.points.length < 2) remove(it);
      };
    };
  });

  // Toolbar.
  const imgInput = bar.querySelector('.img-input');
  const placeImage = (src, from) => {
    const img = new Image();
    img.onload = () => { st.pending = { src, ratio: img.naturalHeight / img.naturalWidth, w: Math.min(img.naturalWidth * 0.75, 200) }; st.placeFrom = from; setMode('place'); };
    img.src = src;
  };
  imgInput.onchange = () => {
    const f = imgInput.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => placeImage(r.result, 'image');
    r.readAsDataURL(f);
    imgInput.value = '';
  };
  bar.onclick = async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.mode === 'image') { imgInput.click(); return; }
    if (b.dataset.mode === 'signature' || b.dataset.mode === 'initials') {
      const src = await signatureDialog(b.dataset.mode, st.color);
      if (src) placeImage(src, b.dataset.mode);
      return;
    }
    if (b.dataset.mode) { setMode(b.dataset.mode); return; }
    if (b.dataset.act === 'undo') { const it = items.at(-1); if (it) remove(it); }
    if (b.dataset.act === 'clear') items.slice().forEach(remove);
    if (b.dataset.act === 'find') {
      const q = bar.querySelector('.search').value.trim().toLowerCase();
      if (!q) return;
      let n = 0;
      for (let i = 0; i < doc.numPages; i++) {
        const page = await doc.getPage(i + 1), vp = page.getViewport({ scale: 1 });
        for (const t of (await page.getTextContent()).items) {
          const s = t.str.toLowerCase();
          // Box the match in PDF space (along the text's own direction), then map all 4 corners
          // to the displayed page so rotated pages and rotated text are covered too.
          const [a, b, c, d, e, f] = t.transform;
          const size = Math.hypot(c, d) || 10, dl = Math.hypot(a, b) || 1;
          const dir = [a / dl, b / dl], up = [c / size, d / size];
          const cw = t.width / Math.max(1, t.str.length);
          for (let k = s.indexOf(q); k >= 0; k = s.indexOf(q, k + 1)) {
            const pts = [];
            for (const along of [cw * k - 1, cw * (k + q.length) + 1]) {
              for (const h of [-0.3 * size, 1.05 * size]) pts.push(vp.convertToViewportPoint(e + dir[0] * along + up[0] * h, f + dir[1] * along + up[1] * h));
            }
            const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
            add({ type: 'redact', page: i, x: Math.min(...xs) / vp.width, y: Math.min(...ys) / vp.height, w: (Math.max(...xs) - Math.min(...xs)) / vp.width, h: (Math.max(...ys) - Math.min(...ys)) / vp.height, color: '#000000' });
            n++;
          }
        }
      }
      hint.textContent = n ? `Marked ${n} match(es). Review them, then click Redact.` : 'No matches found (scanned pages need OCR first).';
    }
  };
  bar.oninput = (e) => {
    const k = e.target.dataset.k;
    if (!k) return;
    st[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'number' ? +e.target.value : e.target.value;
    if (k === 'color') e.target.nextElementSibling.style.background = st.color;
    if (!selected) return;
    if (k === 'size' && selected.type === 'text') selected.size = st.size / dims[selected.page][1];
    else if (k === 'color' || k === 'font' || k === 'outline') selected[k] = st[k];
    renderItem(selected);
    if (selected.type === 'text') selected.el.querySelector('.txt').focus();
  };
  setMode(st.mode);
  if (kind === 'sign') hint.textContent = 'Create your signature, then click on the page to place it. Add dates, initials or text the same way.';
  return { state: () => items.map(({ el, ...it }) => it).filter((it) => it.type !== 'text' || it.text.trim()) };
}

// ---------------- Signature pad ----------------
const SIG_COLORS = ['#111111', '#1a237e', '#c62828'];
const SIG_FONTS = ['"Segoe Script", "Brush Script MT", cursive', '"Ink Free", "Bradley Hand", cursive', '"Lucida Handwriting", "Apple Chancery", cursive', '"Gabriola", "Snell Roundhand", cursive'];
function trim(canvas) {
  const g = canvas.getContext('2d'), { data, width, height } = g.getImageData(0, 0, canvas.width, canvas.height);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) return null;
  const c = document.createElement('canvas');
  c.width = x1 - x0 + 8; c.height = y1 - y0 + 8;
  c.getContext('2d').drawImage(canvas, x0 - 4, y0 - 4, c.width, c.height, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}
function signatureDialog(kind, color) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'sheet sig-dialog';
    d.innerHTML = `<h3>${kind === 'initials' ? 'Your Initials' : 'Your Signature'}</h3>
      <div class="seg tabs" role="tablist" style="--n:3;--i:0"><span class="seg-pill"></span><button type="button" role="tab" data-t="draw" aria-selected="true">Draw</button><button type="button" role="tab" data-t="type" aria-selected="false">Type</button><button type="button" role="tab" data-t="upload" aria-selected="false">Upload</button></div>
      <div class="pane" data-t="draw"><canvas width="640" height="220" class="pad" aria-label="Signature drawing area"></canvas><button class="btn btn-plain clear">Clear</button></div>
      <div class="pane" data-t="type" hidden><input class="typed" placeholder="${kind === 'initials' ? 'AB' : 'Your name'}" aria-label="Type your ${kind}">
        <div class="fonts">${SIG_FONTS.map((f, i) => `<label><input type="radio" name="sf" value="${i}" ${i ? '' : 'checked'}><span style="font-family:${esc(f)}">Signature</span></label>`).join('')}</div></div>
      <div class="pane" data-t="upload" hidden><label class="upload-pick">${icon('upload', 22)}<span class="up-name">Choose a photo or scan</span><input type="file" accept="image/*" class="up"></label><p class="secondary">Signature on white paper works best. The background is removed automatically.</p></div>
      <div class="sig-colors" role="radiogroup" aria-label="Ink color">${SIG_COLORS.map((c) => `<label><input type="radio" name="sc" value="${c}" ${c === (SIG_COLORS.includes(color) ? color : SIG_COLORS[0]) ? 'checked' : ''} aria-label="${{ '#111111': 'Black', '#1a237e': 'Blue', '#c62828': 'Red' }[c]}"><i style="background:${c}"></i></label>`).join('')}</div>
      <div class="sheet-actions"><button class="btn btn-plain cancel">Cancel</button><button class="btn btn-primary ok">Use ${kind === 'initials' ? 'Initials' : 'Signature'}</button></div>`;
    document.body.append(d);
    d.showModal();
    let tab = 'draw', upload = null;
    const pad = d.querySelector('.pad'), g = pad.getContext('2d');
    const col = () => d.querySelector('[name=sc]:checked').value;
    g.lineWidth = 3.2; g.lineCap = g.lineJoin = 'round';
    pad.onpointerdown = (e) => {
      pad.setPointerCapture(e.pointerId);
      const r = pad.getBoundingClientRect(), k = pad.width / r.width;
      g.strokeStyle = col(); g.beginPath(); g.moveTo((e.clientX - r.left) * k, (e.clientY - r.top) * k);
      pad.onpointermove = (ev) => { g.lineTo((ev.clientX - r.left) * k, (ev.clientY - r.top) * k); g.stroke(); };
    };
    pad.onpointerup = () => { pad.onpointermove = null; };
    d.querySelector('.clear').onclick = () => g.clearRect(0, 0, pad.width, pad.height);
    d.querySelector('.up').onchange = (e) => { upload = e.target.files[0]; d.querySelector('.up-name').textContent = upload?.name || 'Choose a photo or scan'; };
    d.querySelector('.typed').oninput = (e) => d.querySelectorAll('.fonts span').forEach((s) => { s.textContent = e.target.value || 'Signature'; });
    const tabs = d.querySelector('.tabs');
    tabs.onclick = (e) => {
      const t = e.target.closest('[data-t]')?.dataset.t;
      if (!t) return;
      tab = t;
      const btns = [...tabs.querySelectorAll('button')];
      tabs.style.setProperty('--i', btns.findIndex((b) => b.dataset.t === t));
      btns.forEach((b) => b.setAttribute('aria-selected', b.dataset.t === t));
      d.querySelectorAll('.pane').forEach((p) => { p.hidden = p.dataset.t !== t; });
    };
    // Dismiss with the same motion it arrived with, then resolve.
    const close = (v) => {
      d.classList.add('closing');
      setTimeout(() => { d.close(); d.remove(); resolve(v); }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180);
    };
    d.querySelector('.cancel').onclick = () => close(null);
    d.oncancel = (e) => { e.preventDefault(); close(null); };
    d.querySelector('.ok').onclick = async () => {
      if (tab === 'draw') return close(trim(pad));
      if (tab === 'type') {
        const text = d.querySelector('.typed').value.trim();
        if (!text) return;
        const c = document.createElement('canvas'), cg = c.getContext('2d');
        const font = `96px ${SIG_FONTS[+d.querySelector('[name=sf]:checked').value]}`;
        cg.font = font; c.width = cg.measureText(text).width + 40; c.height = 160;
        cg.font = font; cg.fillStyle = col(); cg.textBaseline = 'middle'; cg.fillText(text, 20, 80);
        return close(trim(c));
      }
      if (!upload) return;
      // Knock out the paper background so the signature sits cleanly on the page.
      const bmp = await createImageBitmap(upload);
      const s = Math.min(1, 900 / bmp.width), c = document.createElement('canvas');
      c.width = bmp.width * s; c.height = bmp.height * s;
      const cg = c.getContext('2d');
      cg.drawImage(bmp, 0, 0, c.width, c.height);
      const id = cg.getImageData(0, 0, c.width, c.height);
      for (let i = 0; i < id.data.length; i += 4) {
        const l = (id.data[i] + id.data[i + 1] + id.data[i + 2]) / 3;
        id.data[i + 3] = l > 200 ? 0 : 255 - l;
      }
      cg.putImageData(id, 0, 0);
      close(trim(c));
    };
  });
}
