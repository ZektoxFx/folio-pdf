import './style.css';
import { TOOLS, CATEGORIES } from './tools.js';
import { AI_TOOLS } from './ai.js';
import { mountEditor } from './editor.js';
import { icon, TOOL_ICONS } from './icons.js';
import { sortable } from './sortable.js';
import { cropDialog, applyCrop } from './crop.js';
import { openPdfjs, renderPage, download, fmtSize, esc } from './lib.js';

const ALL = [...TOOLS, ...AI_TOOLS];
const TINT = { Organize: 'var(--orange)', Optimize: 'var(--green)', 'Convert to PDF': 'var(--teal)', 'Convert from PDF': 'var(--blue)', Edit: 'var(--purple)', Security: 'var(--indigo)', AI: 'var(--pink)' };
const app = document.querySelector('#app');
const bar = document.querySelector('#bar');
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const slug = (c) => c.toLowerCase().replace(/\W+/g, '-');
let carry = null;      // result file handed to the next tool
let lastTool = null;   // the card a tool was opened from, so "back" returns to it
let pageObserver = null;

const appIcon = (t, size = 22, cls = '') => `<span class="app-icon ${cls}" style="--tint:${TINT[t.cat]}">${icon(TOOL_ICONS[t.id], size)}</span>`;

// ---------------- Home ----------------
function home() {
  document.title = 'Folio: every PDF tool in your browser';
  setBar(null);
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, ALL.filter((t) => t.cat === c).length]));
  app.innerHTML = `
    <div class="home">
      <nav class="sidebar" aria-label="Categories">
        <a class="side-item on" href="#/" data-cat="all"><span class="dot" style="--tint:var(--label)"></span>All tools<span class="count">${ALL.length}</span></a>
        ${CATEGORIES.map((c) => `<a class="side-item" href="#/" data-cat="${slug(c)}"><span class="dot" style="--tint:${TINT[c]}"></span>${c}<span class="count">${counts[c]}</span></a>`).join('')}
      </nav>
      <div class="home-main">
        <header class="home-head">
          <h1 class="large-title">Every PDF tool.<br><span>Right in your browser.</span></h1>
          <p class="lede">Merge, convert, sign and protect documents without uploading them anywhere. Your files stay on this device.</p>
          <label class="search">${icon('search', 18)}<input type="search" placeholder="Search ${ALL.length} tools" aria-label="Search tools" autocomplete="off"><kbd>/</kbd></label>
        </header>
        ${CATEGORIES.map((c) => `
          <section class="cat" id="cat-${slug(c)}" data-cat="${slug(c)}">
            <h2>${c}</h2>
            <div class="tiles">${ALL.filter((t) => t.cat === c).map((t) => `
              <a class="tool-card" href="#/${t.id}" data-id="${t.id}" data-search="${esc(`${t.name} ${t.desc} ${t.cat}`.toLowerCase())}">
                ${appIcon(t, 24)}
                <span class="tool-text"><span class="tool-name">${t.name}</span><span class="tool-desc">${t.desc}</span></span>
              </a>`).join('')}</div>
          </section>`).join('')}
        <p class="empty" hidden>No tools match “<span></span>”.</p>
        <p class="footnote">Everything runs locally. The AI tools are the one exception: they send the PDF you pick to Anthropic's API using your own key. OCR downloads its language data once.</p>
      </div>
    </div>`;

  // Search filters in place; "/" focuses it, Enter opens the first match.
  const input = app.querySelector('.search input');
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    let shown = 0;
    app.querySelectorAll('.tool-card').forEach((c) => { const hit = !q || c.dataset.search.includes(q); c.hidden = !hit; shown += hit; });
    app.querySelectorAll('.cat').forEach((s) => { s.hidden = ![...s.querySelectorAll('.tool-card')].some((c) => !c.hidden); });
    const empty = app.querySelector('.empty');
    empty.hidden = shown > 0;
    empty.querySelector('span').textContent = input.value;
  };
  input.onkeydown = (e) => { if (e.key === 'Enter') app.querySelector('.tool-card:not([hidden])')?.click(); };

  // Sidebar: jump to a section; scroll-spy keeps the current one highlighted.
  const side = app.querySelector('.sidebar');
  side.onclick = (e) => {
    const a = e.target.closest('.side-item');
    if (!a) return;
    e.preventDefault();
    const target = a.dataset.cat === 'all' ? app : app.querySelector(`#cat-${a.dataset.cat}`);
    if (a.dataset.cat === 'all') scrollTo({ top: 0, behavior: reduced() ? 'auto' : 'smooth' });
    else target.scrollIntoView({ behavior: reduced() ? 'auto' : 'smooth', block: 'start' });
  };
  const mark = (cat) => side.querySelectorAll('.side-item').forEach((a) => {
    a.classList.toggle('on', a.dataset.cat === cat);
    // On narrow screens the sidebar is a horizontal pill strip: keep the active pill in view.
    if (a.dataset.cat === cat && side.scrollWidth > side.clientWidth) side.scrollTo({ left: a.offsetLeft - 16, behavior: reduced() ? 'auto' : 'smooth' });
  });
  pageObserver = new IntersectionObserver((entries) => {
    const top = entries.filter((en) => en.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (top) mark(scrollY < 80 ? 'all' : top.target.dataset.cat);
  }, { rootMargin: '-90px 0px -60% 0px' });
  app.querySelectorAll('.cat').forEach((s) => pageObserver.observe(s));

  // Shared-element transition: the card's icon and name become the tool page header.
  app.querySelector('.home-main').addEventListener('click', (e) => {
    const card = e.target.closest('.tool-card');
    if (card) tagCard(card);
  });
  if (lastTool) {
    const card = app.querySelector(`.tool-card[data-id="${lastTool}"]`);
    if (card) { tagCard(card); card.scrollIntoView({ block: 'center' }); }
  }
}
function tagCard(card) {
  app.querySelectorAll('[style*="view-transition-name"]').forEach((n) => n.style.removeProperty('view-transition-name'));
  card.querySelector('.app-icon').style.viewTransitionName = 'tool-icon';
  card.querySelector('.tool-name').style.viewTransitionName = 'tool-title';
}

// ---------------- Tool page ----------------
function toolPage(tool) {
  document.title = `${tool.name} · Folio`;
  lastTool = tool.id;
  const s = { files: carry && accepts(tool, carry) ? [carry] : [], opts: {}, editor: null, busy: false };
  carry = null;
  for (const o of tool.options || []) s.opts[o.key] = o.default;
  const many = !!tool.multiple, optional = tool.min === 0, croppable = tool.accept.startsWith('image');
  const kind = tool.accept === '.pdf' ? 'PDF' : tool.accept.startsWith('image') ? 'image' : tool.accept.split(',').map((a) => a.replace('.', '').toUpperCase()).join(', ');

  app.innerHTML = `
    <div class="tool">
      <header class="tool-head">
        ${appIcon(tool, 34, 'lg')}
        <div>
          <p class="eyebrow">${tool.cat}</p>
          <h1 style="view-transition-name:tool-title">${tool.name}</h1>
          <p class="lede">${tool.desc}</p>
        </div>
      </header>
      <section class="dropzone" hidden>
        <div class="drop-art">${icon('upload', 34)}</div>
        <h2>Drop ${many ? `${kind} files` : `a ${kind} file`} here</h2>
        <p class="secondary">${tool.min > 1 ? `Add at least ${tool.min} files.` : 'Your files never leave this device.'}</p>
        <div class="drop-actions">
          <button class="btn btn-primary pick">${icon('filePlus', 18)}Choose ${many ? 'Files' : 'File'}</button>
          ${tool.camera ? `<button class="btn btn-tinted cam">${icon('camera', 18)}Use Camera</button>` : ''}
        </div>
      </section>
      <section class="workspace" hidden>
        <div class="canvas"></div>
        <aside class="inspector" aria-label="${tool.name} options">
          <div class="insp-scroll">
            <p class="insp-label">Options</p>
            <form class="opts" onsubmit="return false"></form>
          </div>
          <div class="insp-foot">
            <button class="btn btn-primary btn-large run"><span class="run-label">${tool.name}</span>${icon('arrowRight', 18)}<span class="spinner" aria-hidden="true"></span></button>
            <p class="status" role="status" aria-live="polite"></p>
            <div class="results"></div>
          </div>
        </aside>
      </section>
      <input type="file" class="file-input" accept="${tool.accept}" ${many ? 'multiple' : ''} hidden>
    </div>`;
  app.querySelector('.tool-head .app-icon').style.viewTransitionName = 'tool-icon';
  setBar(tool);

  const $ = (q) => app.querySelector(q);
  const input = $('.file-input'), canvas = $('.canvas'), status = $('.status'), results = $('.results'), runBtn = $('.run');

  const addFiles = (list) => {
    const files = [...list].filter((f) => accepts(tool, f));
    if (!files.length) { toast(`That file type isn't supported here. Choose ${kind} files.`); return; }
    s.files = many ? [...s.files, ...files].slice(0, tool.max || 999) : files.slice(0, 1);
    render();
  };
  input.onchange = () => { addFiles(input.files); input.value = ''; };
  $('.pick').onclick = () => input.click();
  if (tool.camera) $('.cam').onclick = () => camera().then((f) => f && addFiles([f]));
  const zone = $('.dropzone');
  app.ondragover = (e) => { e.preventDefault(); document.body.classList.add('dragging'); zone.classList.add('over'); };
  app.ondragleave = (e) => { if (!e.relatedTarget || !app.contains(e.relatedTarget)) { document.body.classList.remove('dragging'); zone.classList.remove('over'); } };
  app.ondrop = (e) => {
    document.body.classList.remove('dragging'); zone.classList.remove('over');
    if (!e.dataTransfer.files.length) return;
    e.preventDefault(); addFiles(e.dataTransfer.files);
  };

  const canvasBar = (title, extra = '') => `<div class="canvas-bar"><h2>${title}</h2>${extra}${many || (optional && !s.files.length) ? `<button class="btn btn-plain add">${icon('plus', 18)}Add Files</button>` : ''}</div>`;

  async function render() {
    const hasFiles = s.files.length > 0;
    zone.hidden = optional || hasFiles;
    $('.workspace').hidden = !optional && !hasFiles;
    results.innerHTML = ''; status.textContent = '';
    renderOpts();
    if (tool.editor && hasFiles) {
      canvas.innerHTML = `${canvasBar(s.files.length > 1 ? `${s.files.length} files` : esc(s.files[0].name))}<div class="editor-host"><p class="secondary loading-note">Loading pages…</p></div>`;
      canvas.querySelector('.add')?.addEventListener('click', () => input.click());
      try { s.editor = await mountEditor(tool.editor, canvas.querySelector('.editor-host'), s.files); } catch (e) { canvas.querySelector('.editor-host').innerHTML = `<p class="error">${esc(e.message)}</p>`; }
      return;
    }
    const total = s.files.reduce((n, f) => n + f.size, 0);
    canvas.innerHTML = `
      ${canvasBar(hasFiles ? `${s.files.length} ${s.files.length === 1 ? 'file' : 'files'}` : 'Source', hasFiles ? `<span class="secondary">${fmtSize(total)}${many && s.files.length > 1 ? ' · Drag to reorder' : ''}</span>` : '<span class="secondary">Optional: upload an HTML file, or fill in the options.</span>')}
      <div class="files">${s.files.map((f, i) => `
        <div class="file" tabindex="0" data-i="${i}" aria-label="${esc(f.name)}${many ? ', press Alt plus arrow keys to reorder' : ''}">
          <div class="thumb" data-i="${i}"></div>
          <span class="file-name" title="${esc(f.name)}">${esc(f.name)}</span>
          <span class="file-size">${fmtSize(f.size)}</span>
          <button class="remove" aria-label="Remove ${esc(f.name)}">${icon('close', 14)}</button>
          ${croppable ? `<button class="crop-btn${f.crop ? ' on' : ''}" aria-label="Crop ${esc(f.name)}" title="Crop">${icon('crop', 15)}${f.crop ? '<span>Cropped</span>' : ''}</button>` : ''}
        </div>`).join('')}
      </div>`;
    canvas.querySelector('.add')?.addEventListener('click', () => input.click());
    const list = canvas.querySelector('.files');
    list.onclick = async (e) => {
      const b = e.target.closest('.remove, .crop-btn');
      if (!b) return;
      const i = [...list.children].indexOf(b.closest('.file'));
      if (b.classList.contains('remove')) { s.files.splice(i, 1); render(); return; }
      // Always crop from the untouched original, starting from the previous crop.
      const f = s.files[i], original = f.original || f;
      const rect = await cropDialog(original, f.crop);
      if (!rect) return;
      s.files[i] = await applyCrop(original, rect);
      render();
    };
    if (many) sortable(list, { item: '.file', onReorder: (from, to) => s.files.splice(to, 0, s.files.splice(from, 1)[0]) });
    s.files.forEach((f, i) => thumb(f, list.querySelector(`.thumb[data-i="${i}"]`)));
  }

  // Options render as an inset grouped list: segmented controls for short choices,
  // a checkmark list for descriptive choices, switches for on/off.
  function renderOpts(anim) {
    const form = $('.opts');
    const opts = (tool.options || []).filter((o) => !o.showIf || o.showIf(s.opts));
    const summary = `<div class="row"><span>Files</span><span class="secondary">${s.files.length ? `${s.files.length} · ${fmtSize(s.files.reduce((n, f) => n + f.size, 0))}` : 'None yet'}</span></div>`;
    form.innerHTML = `<div class="group">${summary}${opts.map((o) => field(o, s.opts[o.key])).join('')}</div>${opts.filter((o) => o.help).map((o) => `<p class="footnote">${o.help}</p>`).join('')}`;
    if (anim) {
      const seg = form.querySelector(`.seg[data-k="${anim.key}"]`);
      if (seg && !reduced()) { seg.style.setProperty('--i', anim.from); seg.classList.add('still'); void seg.offsetWidth; seg.classList.remove('still'); seg.style.setProperty('--i', anim.to); }
    }
  }
  const set = (k, v, anim) => { s.opts[k] = v; renderOpts(anim); };
  $('.opts').addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    const k = b.closest('[data-k]').dataset.k, o = tool.options.find((x) => x.key === k);
    const from = o.options.findIndex(([v]) => String(v) === String(s.opts[k]));
    set(k, b.dataset.v, { key: k, from, to: o.options.findIndex(([v]) => String(v) === b.dataset.v) });
  });
  $('.opts').addEventListener('input', (e) => {
    const t = e.target, k = t.dataset.k;
    if (!k) return;
    if (t.type === 'checkbox') return set(k, t.checked);
    if (t.type === 'file') return set(k, t.files[0]);
    s.opts[k] = t.value;
    if (t.type === 'range') t.closest('.row').querySelector('output').textContent = `${t.value}%`;
    if (t.tagName === 'SELECT') renderOpts();
  });

  runBtn.onclick = async () => {
    if (s.busy) return;
    if (s.files.length < (tool.min ?? 1)) { toast(`Add at least ${tool.min ?? 1} file${(tool.min ?? 1) > 1 ? 's' : ''} first.`); return; }
    s.busy = true;
    runBtn.classList.add('loading'); runBtn.disabled = true;
    results.innerHTML = '';
    const ctx = { progress: (m) => { status.textContent = m; } };
    ctx.progress('Working…');
    try {
      const t0 = performance.now();
      let r = await tool.run(s.files, s.opts, ctx, s.editor?.state());
      if (!r.files && !r.html) r = { files: [].concat(r) };
      status.textContent = '';
      const files = r.files || [];
      results.innerHTML = `
        <div class="done">
          <div class="done-head"><span class="done-check">${icon('check', 20)}</span><div><b>Done</b><span class="secondary">Finished in ${((performance.now() - t0) / 1000).toFixed(1)}s</span></div></div>
          ${r.note ? `<p class="done-note">${r.note}</p>` : ''}
          ${files.map((f, i) => `<button class="file-row dl" data-i="${i}">${icon(f.name.endsWith('.zip') ? 'archive' : /\.(jpe?g|png)$/.test(f.name) ? 'image' : 'doc', 20)}<span class="fr-name">${esc(f.name)}<small>${fmtSize(f.blob.size)}</small></span>${icon('download', 18)}</button>`).join('')}
          ${files.length === 1 && files[0].name.endsWith('.pdf') ? `<label class="continue"><span>Continue with</span><select class="next"><option value="">Choose a tool…</option>${ALL.filter((t) => t.accept.includes('.pdf') && t.id !== tool.id).map((t) => `<option value="${t.id}">${t.name}</option>`).join('')}</select></label>` : ''}
          <button class="btn btn-plain restart">${icon('rotateLeft', 16)}Start Over</button>
        </div>`;
      results.querySelectorAll('.dl').forEach((b) => { b.onclick = () => download(files[+b.dataset.i]); });
      if (files.length === 1 && !r.html) download(files[0]);
      results.querySelector('.next')?.addEventListener('change', (e) => {
        carry = new File([files[0].blob], files[0].name, { type: 'application/pdf' });
        location.hash = `#/${e.target.value}`;
      });
      results.querySelector('.restart').onclick = () => { s.files = []; s.editor = null; render(); };
      if (r.html) canvas.innerHTML = `<div class="canvas-bar"><h2>Result</h2></div><div class="report">${r.html}</div>`;
    } catch (e) {
      console.error(e);
      status.textContent = '';
      results.innerHTML = `<div class="error" role="alert">${icon('close', 16)}<span>${esc(e.message || String(e))}</span></div>`;
    } finally {
      s.busy = false;
      runBtn.classList.remove('loading'); runBtn.disabled = false;
    }
  };
  render();
}

function field(o, v) {
  const id = `o-${o.key}`;
  if (o.type === 'checkbox') return `<label class="row" for="${id}"><span>${o.label}</span><input type="checkbox" class="switch" role="switch" id="${id}" data-k="${o.key}" ${v ? 'checked' : ''}></label>`;
  if (o.type === 'select') {
    const i = o.options.findIndex(([val]) => String(val) === String(v));
    if (o.options.length <= 3 && o.options.every(([, l]) => l.length <= 14)) {
      return `<div class="row stack"><span>${o.label}</span><div class="seg" role="radiogroup" aria-label="${esc(o.label)}" data-k="${o.key}" style="--n:${o.options.length};--i:${i}"><span class="seg-pill"></span>${o.options.map(([val, l]) => `<button type="button" role="radio" aria-checked="${String(val) === String(v)}" data-v="${val}">${l}</button>`).join('')}</div></div>`;
    }
    if (o.options.length <= 4 && o.options.some(([, l]) => l.includes(':') || l.length > 22)) {
      return `<div class="row stack"><span>${o.label}</span><div class="choices" role="radiogroup" aria-label="${esc(o.label)}" data-k="${o.key}">${o.options.map(([val, l]) => {
        const [title, sub] = l.split(/:\s*/);
        return `<button type="button" class="choice" role="radio" aria-checked="${String(val) === String(v)}" data-v="${val}"><span><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</span>${icon('check', 18)}</button>`;
      }).join('')}</div></div>`;
    }
    return `<label class="row" for="${id}"><span>${o.label}</span><span class="select">${`<select id="${id}" data-k="${o.key}">${o.options.map(([val, l]) => `<option value="${val}" ${String(val) === String(v) ? 'selected' : ''}>${l}</option>`).join('')}</select>`}${icon('chevronDown', 14)}</span></label>`;
  }
  if (o.type === 'textarea') return `<label class="row stack" for="${id}"><span>${o.label}</span><textarea id="${id}" data-k="${o.key}" rows="5" placeholder="<h1>Hello</h1>">${esc(v || '')}</textarea></label>`;
  if (o.type === 'range') return `<label class="row stack" for="${id}"><span>${o.label}<output>${v}%</output></span><input type="range" id="${id}" data-k="${o.key}" value="${v}" min="${o.min}" max="${o.max}"></label>`;
  if (o.type === 'color') return `<label class="row" for="${id}"><span>${o.label}</span><input type="color" id="${id}" data-k="${o.key}" value="${v}"></label>`;
  if (o.type === 'file') return `<label class="row" for="${id}"><span>${o.label}</span><span class="file-pick">${v ? esc(v.name) : 'Choose…'}<input type="file" id="${id}" data-k="${o.key}" accept="${o.accept}"></span></label>`;
  const attrs = `id="${id}" data-k="${o.key}" value="${esc(v ?? '')}" ${o.placeholder ? `placeholder="${esc(o.placeholder)}"` : ''} ${o.min !== undefined ? `min="${o.min}"` : ''} ${o.max !== undefined ? `max="${o.max}"` : ''} ${o.type === 'password' ? 'autocomplete="off"' : ''}`;
  return o.type === 'number'
    ? `<label class="row" for="${id}"><span>${o.label}</span><input type="number" class="num" ${attrs}></label>`
    : `<label class="row stack" for="${id}"><span>${o.label}</span><input type="${o.type}" class="text" ${attrs}></label>`;
}

// ---------------- Chrome ----------------
function setBar(tool) {
  bar.querySelector('.bar-back').hidden = !tool;
  bar.querySelector('.brand').hidden = !!tool;
  const title = bar.querySelector('.bar-title');
  title.textContent = tool?.name || '';
  title.classList.remove('show');
  if (!tool) return;
  // The bar title appears once the large page title scrolls under the bar.
  pageObserver = new IntersectionObserver(([en]) => title.classList.toggle('show', !en.isIntersecting), { rootMargin: '-60px 0px 0px 0px' });
  pageObserver.observe(app.querySelector('.tool-head h1'));
}
addEventListener('scroll', () => bar.classList.toggle('scrolled', scrollY > 4), { passive: true });

let toastTimer;
function toast(msg) {
  let t = document.querySelector('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'alert'); document.body.append(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

function accepts(tool, f) {
  const ext = `.${f.name.split('.').pop().toLowerCase()}`;
  return tool.accept.split(',').some((a) => (a.endsWith('/*') ? f.type.startsWith(a.slice(0, -1)) : a === ext));
}

const thumbCache = new WeakMap();
async function thumb(f, el) {
  if (!el) return;
  try {
    let url = thumbCache.get(f);
    if (!url) {
      if (f.type.startsWith('image/')) url = URL.createObjectURL(f);
      else if (f.name.toLowerCase().endsWith('.pdf')) url = (await renderPage(await openPdfjs(f), 1, 0.5)).toDataURL('image/jpeg', 0.75);
      if (url) thumbCache.set(f, url);
    }
    el.innerHTML = url ? `<img src="${url}" alt="" draggable="false">` : `<span class="ext">${esc(f.name.split('.').pop().toUpperCase())}</span>`;
  } catch {
    el.innerHTML = `<span class="ext" title="Password-protected">${icon('lock', 28)}</span>`;
  }
}

// Live camera capture for Scan to PDF. Resolves with a JPEG File, or null.
async function camera() {
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1920 } } }); } catch {
    toast('Camera not available. You can still add photos of your documents.');
    return null;
  }
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'sheet cam-sheet';
    d.innerHTML = `<h3>Scan a page</h3><video autoplay playsinline></video><div class="sheet-actions"><button class="btn btn-plain">Cancel</button><button class="btn btn-primary">${icon('camera', 18)}Capture</button></div>`;
    document.body.append(d);
    d.showModal();
    const v = d.querySelector('video');
    v.srcObject = stream;
    const close = (f) => { stream.getTracks().forEach((t) => t.stop()); d.remove(); resolve(f); };
    d.querySelector('.btn-plain').onclick = () => close(null);
    d.oncancel = () => close(null);
    d.querySelector('.btn-primary').onclick = () => {
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      c.toBlob((b) => close(new File([b], `scan-${Date.now()}.jpg`, { type: 'image/jpeg' })), 'image/jpeg', 0.92);
    };
  });
}

// ---------------- Routing ----------------
function route() {
  pageObserver?.disconnect();
  const id = location.hash.replace(/^#\/?/, '');
  const tool = ALL.find((t) => t.id === id);
  document.body.classList.remove('dragging');
  app.ondragover = app.ondrop = app.ondragleave = null;
  scrollTo(0, 0);
  if (tool) toolPage(tool); else home();
}
addEventListener('hashchange', () => {
  if (document.startViewTransition && !reduced()) document.startViewTransition(route);
  else route();
});
addEventListener('keydown', (e) => {
  if (e.key === '/' && !e.target.closest('input, textarea, select, [contenteditable]')) {
    const s = app.querySelector('.search input');
    if (s) { e.preventDefault(); s.focus(); }
  }
});
route();
