// Crop sheet for image tools. The frame tracks the pointer 1:1; corners and edges resize,
// the inside moves it; arrow keys nudge (Shift = resize). Rect is in fractions of the image.
import { icon } from './icons.js';

const ASPECTS = [['free', 'Free'], ['original', 'Original'], ['1', 'Square'], ['a4', 'A4']];
const MIN = 0.04;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export async function cropDialog(file, initial) {
  const bmp = await createImageBitmap(file);
  const W = bmp.width, H = bmp.height;
  const url = URL.createObjectURL(file);
  let r = initial ? { ...initial } : { x: 0, y: 0, w: 1, h: 1 };
  let aspect = 'free';

  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'sheet crop-sheet';
    d.innerHTML = `
      <h3>Crop Image</h3>
      <div class="crop-stage">
        <div class="crop-frame">
          <img src="${url}" alt="" draggable="false">
          <div class="crop-box" tabindex="0" role="group" aria-label="Crop area. Arrow keys move it, Shift plus arrow keys resize it.">
            <i class="thirds"></i>
            ${['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((h) => `<span class="h h-${h}" data-h="${h}"></span>`).join('')}
          </div>
        </div>
      </div>
      <div class="crop-tools">
        <div class="seg" role="radiogroup" aria-label="Aspect ratio" style="--n:${ASPECTS.length};--i:0"><span class="seg-pill"></span>
          ${ASPECTS.map(([v, l], i) => `<button type="button" role="radio" aria-checked="${!i}" data-a="${v}">${l}</button>`).join('')}
        </div>
        <span class="crop-size secondary"></span>
      </div>
      <div class="sheet-actions">
        <button class="btn btn-plain reset">${icon('rotateLeft', 16)}Reset</button>
        <span class="spacer"></span>
        <button class="btn btn-plain cancel">Cancel</button>
        <button class="btn btn-primary crop-ok">Crop</button>
      </div>`;
    document.body.append(d);
    d.showModal();

    const frame = d.querySelector('.crop-frame'), box = d.querySelector('.crop-box'), size = d.querySelector('.crop-size');
    // Fit the image inside the sheet without distorting it.
    const fit = () => {
      const maxW = d.querySelector('.crop-stage').clientWidth - 36, maxH = innerHeight * 0.56;
      const s = Math.min(maxW / W, maxH / H);
      Object.assign(frame.style, { width: `${W * s}px`, height: `${H * s}px` });
    };
    fit();
    addEventListener('resize', fit);

    // Locked aspect expressed in fraction space (w/h of the rect), or null when free.
    const ratio = () => ({ free: null, original: 1, 1: H / W, a4: H / W / Math.SQRT2 })[aspect];
    const draw = () => {
      Object.assign(box.style, { left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });
      box.classList.toggle('locked', !!ratio());
      size.textContent = `${Math.round(r.w * W)} × ${Math.round(r.h * H)} px`;
    };
    // Largest rect of the locked ratio that fits the image, centred on the current crop.
    const applyAspect = () => {
      const k = ratio();
      if (!k) { draw(); return; }
      let w = 1, h = w / k;
      if (h > 1) { h = 1; w = k; }
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      r = { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h };
      box.classList.add('animate');
      draw();
      setTimeout(() => box.classList.remove('animate'), reduced() ? 0 : 450);
    };

    const frac = (e) => { const b = frame.getBoundingClientRect(); return [(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height]; };
    box.onpointerdown = (e) => {
      e.preventDefault();
      box.setPointerCapture(e.pointerId);
      const h = e.target.dataset.h || 'move', s0 = { ...r }, [sx, sy] = frac(e);
      box.onpointermove = (ev) => {
        const [x, y] = frac(ev);
        if (h === 'move') { r.x = clamp(s0.x + x - sx, 0, 1 - s0.w); r.y = clamp(s0.y + y - sy, 0, 1 - s0.h); draw(); return; }
        let x0 = s0.x, y0 = s0.y, x1 = s0.x + s0.w, y1 = s0.y + s0.h;
        if (h.includes('w')) x0 = clamp(s0.x + x - sx, 0, x1 - MIN);
        if (h.includes('e')) x1 = clamp(s0.x + s0.w + x - sx, x0 + MIN, 1);
        if (h.includes('n')) y0 = clamp(s0.y + y - sy, 0, y1 - MIN);
        if (h.includes('s')) y1 = clamp(s0.y + s0.h + y - sy, y0 + MIN, 1);
        const k = ratio();
        if (k) {
          // Width leads; height follows from the anchored opposite corner, shrinking both if it would overflow.
          let w = x1 - x0, hh = w / k;
          const room = h.includes('n') ? y1 : 1 - y0;
          if (hh > room) { hh = room; w = hh * k; }
          if (h.includes('w')) x0 = x1 - w; else x1 = x0 + w;
          if (h.includes('n')) y0 = y1 - hh; else y1 = y0 + hh;
        }
        r = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        draw();
      };
      box.onpointerup = () => { box.onpointermove = null; };
    };
    box.onkeydown = (e) => {
      const step = e.altKey ? 0.002 : 0.01;
      const k = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (!k) return;
      e.preventDefault();
      if (e.shiftKey && !ratio()) { r.w = clamp(r.w + k[0], MIN, 1 - r.x); r.h = clamp(r.h + k[1], MIN, 1 - r.y); }
      else { r.x = clamp(r.x + k[0], 0, 1 - r.w); r.y = clamp(r.y + k[1], 0, 1 - r.h); }
      draw();
    };

    const seg = d.querySelector('.seg');
    seg.onclick = (e) => {
      const b = e.target.closest('[data-a]');
      if (!b) return;
      aspect = b.dataset.a;
      seg.style.setProperty('--i', ASPECTS.findIndex(([v]) => v === aspect));
      seg.querySelectorAll('button').forEach((x) => x.setAttribute('aria-checked', x === b));
      applyAspect();
    };
    d.querySelector('.reset').onclick = () => {
      r = { x: 0, y: 0, w: 1, h: 1 };
      seg.querySelector('[data-a=free]').click();
    };

    const close = (v) => {
      removeEventListener('resize', fit);
      d.classList.add('closing');
      setTimeout(() => { d.close(); d.remove(); URL.revokeObjectURL(url); bmp.close(); resolve(v); }, reduced() ? 0 : 180);
    };
    d.querySelector('.cancel').onclick = () => close(null);
    d.oncancel = (e) => { e.preventDefault(); close(null); };
    d.querySelector('.crop-ok').onclick = () => close({ ...r });
    draw();
    box.focus();
  });
}

const isFull = (r) => r.x < 0.001 && r.y < 0.001 && r.w > 0.999 && r.h > 0.999;

// Returns a File holding just the cropped pixels (remembering the original so it can be re-cropped),
// or the original itself when the crop covers the whole image.
export async function applyCrop(original, r) {
  if (isFull(r)) return original;
  const bmp = await createImageBitmap(original);
  const sx = Math.round(r.x * bmp.width), sy = Math.round(r.y * bmp.height);
  const sw = Math.max(1, Math.round(r.w * bmp.width)), sh = Math.max(1, Math.round(r.h * bmp.height));
  const c = document.createElement('canvas');
  c.width = sw; c.height = sh;
  c.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  bmp.close();
  const lossless = /png|gif|webp|svg/.test(original.type); // keep transparency; photos stay JPEG so the PDF stays small
  const blob = await new Promise((res) => c.toBlob(res, lossless ? 'image/png' : 'image/jpeg', 0.95));
  const f = new File([blob], original.name, { type: blob.type });
  f.original = original;
  f.crop = r;
  return f;
}
