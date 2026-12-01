// Pointer-driven reordering. The item tracks the pointer 1:1 (keeping the grab offset),
// neighbours glide out of the way (FLIP, starting from their on-screen position so it is
// interruptible), and the dropped item settles into its slot with a spring.
// Keyboard: Alt + Arrow keys move the focused item.
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function flip(nodes, mutate) {
  const before = new Map(nodes.map((n) => [n, n.getBoundingClientRect()]));
  mutate();
  for (const n of nodes) {
    const a = before.get(n);
    n.style.transition = 'none';
    n.style.transform = 'none';
    const b = n.getBoundingClientRect();
    const dx = a.left - b.left, dy = a.top - b.top;
    if (!dx && !dy) { n.style.transform = ''; continue; }
    n.style.transform = `translate(${dx}px, ${dy}px)`;
    void n.offsetWidth; // commit the inverted position before animating back
    n.dataset.moving = '1';
    n.style.transition = reduced() ? 'none' : 'transform .45s var(--spring)';
    n.style.transform = '';
    setTimeout(() => delete n.dataset.moving, reduced() ? 0 : 260);
  }
}

export function sortable(container, { item, ignore = 'button, input, select, a, label', onReorder }) {
  const all = () => [...container.querySelectorAll(item)];

  container.addEventListener('pointerdown', (e) => {
    const el = e.target.closest(item);
    if (!el || e.button !== 0 || e.target.closest(ignore)) return;
    const from = all().indexOf(el);
    const sx = e.clientX, sy = e.clientY;
    let dragging = false, grabX = 0, grabY = 0;

    const follow = (x, y) => {
      el.style.transform = 'none';
      const r = el.getBoundingClientRect();
      el.style.transform = `translate(${x - grabX - r.left}px, ${y - grabY - r.top}px) scale(1.04)`;
    };
    const move = (ev) => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return; // hysteresis before committing to a drag
        dragging = true;
        const r = el.getBoundingClientRect();
        grabX = sx - r.left; grabY = sy - r.top;
        el.style.transition = 'box-shadow .2s, opacity .2s';
        el.classList.add('lifted');
        container.classList.add('sorting');
      }
      ev.preventDefault();
      const target = all().find((o) => {
        if (o === el || o.dataset.moving) return false;
        const r = o.getBoundingClientRect();
        return ev.clientX > r.left && ev.clientX < r.right && ev.clientY > r.top && ev.clientY < r.bottom;
      });
      if (target) {
        const list = all(), ti = list.indexOf(target), ei = list.indexOf(el);
        flip(list.filter((o) => o !== el), () => container.insertBefore(el, ti > ei ? target.nextSibling : target));
      }
      follow(ev.clientX, ev.clientY);
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      if (!dragging) return;
      const to = all().indexOf(el);
      el.classList.remove('lifted');
      el.style.transition = reduced() ? 'none' : 'transform .55s var(--spring-bounce), box-shadow .3s';
      el.style.transform = '';
      setTimeout(() => { el.style.transition = ''; container.classList.remove('sorting'); }, 560);
      if (to !== from) onReorder(from, to);
    };
    addEventListener('pointermove', move, { passive: false });
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  });

  container.addEventListener('keydown', (e) => {
    const el = e.target.closest(item);
    if (!el || !e.altKey || !/^Arrow/.test(e.key)) return;
    const list = all(), i = list.indexOf(el), j = /Left|Up/.test(e.key) ? i - 1 : i + 1;
    if (j < 0 || j >= list.length) return;
    e.preventDefault();
    flip(list, () => container.insertBefore(el, j > i ? list[j].nextSibling : list[j]));
    el.focus();
    onReorder(i, j);
  });
}
