const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const START_DISTANCE = 4;

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let liveRegion = null;
function announce(text) {
  if (!text) return;
  if (!liveRegion || !liveRegion.isConnected) {
    liveRegion = document.createElement('div');
    liveRegion.className = 'sr-only';
    liveRegion.setAttribute('aria-live', 'assertive');
    document.body.appendChild(liveRegion);
  }
  liveRegion.textContent = '';
  requestAnimationFrame(() => { liveRegion.textContent = text; });
}

function scrollParentOf(el) {
  for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return document.scrollingElement || document.documentElement;
}

const instances = new Set();

export function destroySortables() {
  [...instances].forEach((instance) => instance.destroy());
}

function suppressNextClick() {
  const handler = (e) => { e.preventDefault(); e.stopPropagation(); };
  window.addEventListener('click', handler, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('click', handler, true), 0);
}

export function makeSortable(container, {
  items: itemSelector,
  handle: handleSelector,
  axis = 'both',
  duration = 240,
  getId = (el) => el.dataset.id,
  getLabel = (el) => el.dataset.label || '',
  onSort,
  onDragEnd,
} = {}) {
  let pending = null;
  let drag = null;
  let settle = null;
  let destroyed = false;

  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';

  const itemsOf = () => [...container.children].filter((el) => el.matches(itemSelector));

  function animateLayout(mutate, still = null) {
    const els = itemsOf();
    if (reducedMotion()) { mutate(); return; }
    const first = els.map((el) => el.getBoundingClientRect());
    els.forEach((el) => el.getAnimations().forEach((a) => a.cancel()));
    mutate();
    els.forEach((el, i) => {
      if (!el.isConnected || el === still) return;
      const last = el.getBoundingClientRect();
      const dx = first[i].left - last.left;
      const dy = first[i].top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }], { duration, easing: EASE });
    });
  }

  function moveTo(item, index, { animate = true, still = null } = {}) {
    const els = itemsOf();
    const others = els.filter((el) => el !== item);
    const target = Math.max(0, Math.min(index, others.length));
    if (els.indexOf(item) === target) return false;
    const ref = others[target] ?? others[others.length - 1].nextSibling;
    const mutate = () => container.insertBefore(item, ref);
    if (animate) animateLayout(mutate, still);
    else mutate();
    return true;
  }

  function layoutBox(el) {
    return { left: el.offsetLeft, top: el.offsetTop, right: el.offsetLeft + el.offsetWidth, bottom: el.offsetTop + el.offsetHeight };
  }

  function containerPoint(x, y) {
    const r = container.getBoundingClientRect();
    return { x: x - r.left - container.clientLeft, y: y - r.top - container.clientTop };
  }

  function desiredIndex(point) {
    const els = itemsOf();
    const from = els.indexOf(drag.item);
    const others = els.filter((el) => el !== drag.item);
    if (!others.length) return from;

    if (axis === 'y') {
      return others.filter((el) => {
        const box = layoutBox(el);
        return point.y > (box.top + box.bottom) / 2;
      }).length;
    }

    for (let i = 0; i < els.length; i++) {
      if (els[i] === drag.item) continue;
      const box = layoutBox(els[i]);
      const insetX = (box.right - box.left) * 0.12;
      const insetY = (box.bottom - box.top) * 0.12;
      if (point.x >= box.left + insetX && point.x <= box.right - insetX
        && point.y >= box.top + insetY && point.y <= box.bottom - insetY) return i;
    }
    const last = layoutBox(others[others.length - 1]);
    if (point.y > last.bottom || (point.y >= last.top && point.x > last.right)) return others.length;
    if (point.y < layoutBox(others[0]).top) return 0;
    return from;
  }

  function ghostLeft() {
    return axis === 'y' ? drag.originLeft : drag.x - drag.offsetX;
  }

  function positionGhost() {
    drag.ghost.style.left = `${ghostLeft()}px`;
    drag.ghost.style.top = `${drag.y - drag.offsetY}px`;
  }

  function reorderNow() {
    if (!drag) return;
    const point = containerPoint(ghostLeft() + drag.width / 2, drag.y - drag.offsetY + drag.height / 2);
    moveTo(drag.item, desiredIndex(point));
  }

  function scheduleReorder() {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      if (!drag) return;
      drag.frame = 0;
      reorderNow();
    });
  }

  function autoScroll() {
    if (!drag) return;
    const sp = drag.scrollParent;
    const isDoc = sp === document.scrollingElement || sp === document.documentElement;
    const top = isDoc ? 0 : sp.getBoundingClientRect().top;
    const bottom = isDoc ? window.innerHeight : sp.getBoundingClientRect().bottom;
    const zone = isDoc ? 110 : 72;
    let speed = 0;
    if (drag.y < top + zone) speed = -Math.ceil((top + zone - drag.y) / 4);
    else if (drag.y > bottom - zone) speed = Math.ceil((drag.y - bottom + zone) / 4);
    if (speed) {
      const before = sp.scrollTop;
      sp.scrollTop = before + speed;
      if (sp.scrollTop !== before) reorderNow();
    }
    drag.raf = requestAnimationFrame(autoScroll);
  }

  function addWindowListeners() {
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  }

  function removeWindowListeners() {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerCancel);
  }

  function onPointerDown(e) {
    if (destroyed || drag || pending) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const handle = e.target.closest(handleSelector);
    if (!handle || !container.contains(handle)) return;
    const item = handle.closest(itemSelector);
    if (!item || item.parentElement !== container) return;
    e.preventDefault();
    pending = { item, handle, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY };
    try { container.setPointerCapture(e.pointerId); } catch { }
    addWindowListeners();
  }

  function start() {
    settle?.();
    const { item, handle, pointerId, startX, startY } = pending;
    pending = null;
    const rect = item.getBoundingClientRect();
    const ghost = item.cloneNode(true);
    const sourceFields = item.querySelectorAll('input, select, textarea');
    ghost.querySelectorAll('input, select, textarea').forEach((field, i) => {
      if (sourceFields[i]) field.value = sourceFields[i].value;
    });
    ghost.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
    ghost.classList.add('sortable-ghost');
    ghost.setAttribute('aria-hidden', 'true');
    Object.assign(ghost.style, {
      position: 'fixed',
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      margin: '0',
      zIndex: '1000',
      pointerEvents: 'none',
      boxSizing: 'border-box',
    });
    document.body.appendChild(ghost);
    item.classList.add('sortable-placeholder');
    document.body.classList.add('is-sorting');
    const scrollParent = scrollParentOf(container);
    drag = {
      item,
      handle,
      pointerId,
      ghost,
      scrollParent,
      overflowAnchor: scrollParent.style.overflowAnchor,
      from: itemsOf().indexOf(item),
      offsetX: startX - rect.left,
      offsetY: startY - rect.top,
      originLeft: rect.left,
      width: rect.width,
      height: rect.height,
      x: startX,
      y: startY,
      raf: 0,
      frame: 0,
    };
    scrollParent.style.overflowAnchor = 'none';
    drag.raf = requestAnimationFrame(autoScroll);
    window.addEventListener('keydown', onDragKey, true);
  }

  function onPointerMove(e) {
    if (pending && e.pointerId === pending.pointerId) {
      if (Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY) < START_DISTANCE) return;
      start();
    }
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    if (!container.isConnected) { destroy(); return; }
    drag.x = e.clientX;
    drag.y = e.clientY;
    positionGhost();
    scheduleReorder();
  }

  function endPending(pointerId) {
    pending = null;
    removeWindowListeners();
    try { container.releasePointerCapture(pointerId); } catch { }
    onDragEnd?.();
  }

  function onPointerUp(e) {
    if (pending && e.pointerId === pending.pointerId) { endPending(e.pointerId); return; }
    if (!drag || e.pointerId !== drag.pointerId) return;
    if (!container.isConnected) { destroy(); return; }
    drag.x = e.clientX;
    drag.y = e.clientY;
    positionGhost();
    cancelAnimationFrame(drag.frame);
    drag.frame = 0;
    reorderNow();
    finish(false);
  }

  function onPointerCancel(e) {
    if (pending && e.pointerId === pending.pointerId) { endPending(e.pointerId); return; }
    if (drag && e.pointerId === drag.pointerId) finish(true);
  }

  function onDragKey(e) {
    if (e.key !== 'Escape' || !drag) return;
    e.preventDefault();
    e.stopPropagation();
    finish(true);
  }

  function finish(cancelled, immediate = false) {
    const d = drag;
    drag = null;
    cancelAnimationFrame(d.raf);
    cancelAnimationFrame(d.frame);
    window.removeEventListener('keydown', onDragKey, true);
    removeWindowListeners();
    d.scrollParent.style.overflowAnchor = d.overflowAnchor;
    try { container.releasePointerCapture(d.pointerId); } catch { }
    if (cancelled) moveTo(d.item, d.from, { animate: !immediate });
    if (immediate) {
      d.ghost.remove();
      d.item.classList.remove('sortable-placeholder');
      document.body.classList.remove('is-sorting');
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const targetLeft = containerRect.left + container.clientLeft + d.item.offsetLeft;
    const targetTop = containerRect.top + container.clientTop + d.item.offsetTop;
    document.body.classList.remove('is-sorting');
    suppressNextClick();

    const done = () => {
      if (settle !== done) return;
      settle = null;
      d.ghost.remove();
      d.item.classList.remove('sortable-placeholder');
      if (!destroyed) onDragEnd?.();
    };
    settle = done;
    if (reducedMotion()) {
      done();
    } else {
      const lifted = getComputedStyle(d.ghost).transform;
      const landing = d.ghost.animate([
        { left: d.ghost.style.left, top: d.ghost.style.top, transform: lifted === 'none' ? 'scale(1)' : lifted },
        { left: `${targetLeft}px`, top: `${targetTop}px`, transform: 'scale(1)' },
      ], { duration: 200, easing: EASE, fill: 'forwards' });
      landing.onfinish = done;
      landing.oncancel = done;
    }

    const els = itemsOf();
    const to = els.indexOf(d.item);
    if (!cancelled && to !== d.from) {
      announce(`${getLabel(d.item)} — ${to + 1} / ${els.length}`);
      onSort?.(els.map(getId), getId(d.item));
    }
  }

  function onKeyDown(e) {
    if (destroyed || drag || pending) return;
    const handle = e.target.closest?.(handleSelector);
    if (!handle || !container.contains(handle)) return;
    const item = handle.closest(itemSelector);
    const els = itemsOf();
    const from = els.indexOf(item);
    if (from < 0) return;
    const cols = axis === 'y' ? 1 : Math.max(1, els.filter((el) => el.offsetTop === els[0].offsetTop).length);
    const targets = { ArrowUp: from - cols, ArrowDown: from + cols, Home: 0, End: els.length - 1 };
    if (axis !== 'y') {
      targets.ArrowLeft = from - 1;
      targets.ArrowRight = from + 1;
    }
    if (!(e.key in targets)) return;
    e.preventDefault();
    const to = Math.max(0, Math.min(els.length - 1, targets[e.key]));
    if (to === from) return;
    moveTo(item, to, { still: item });
    handle.focus({ preventScroll: true });
    handle.scrollIntoView({ block: 'nearest' });
    announce(`${getLabel(item)} — ${to + 1} / ${els.length}`);
    onSort?.(itemsOf().map(getId), getId(item));
  }

  function applyOrder(ids) {
    if (drag || pending) return false;
    const els = itemsOf();
    if (!els.length) return true;
    const byId = new Map(els.map((el) => [getId(el), el]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
    const finalOrder = [...ordered, ...els.filter((el) => !ordered.includes(el))];
    if (finalOrder.every((el, i) => el === els[i])) return true;
    const anchor = els[els.length - 1].nextSibling;
    animateLayout(() => finalOrder.forEach((el) => container.insertBefore(el, anchor)));
    return true;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    instances.delete(instance);
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('keydown', onKeyDown);
    container.removeEventListener('lostpointercapture', onPointerCancel);
    if (pending) {
      const { pointerId } = pending;
      pending = null;
      try { container.releasePointerCapture(pointerId); } catch { }
    }
    removeWindowListeners();
    if (drag) finish(true, true);
    settle?.();
  }

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('keydown', onKeyDown);
  container.addEventListener('lostpointercapture', onPointerCancel);

  const instance = {
    isDragging: () => !!drag || !!pending,
    applyOrder,
    animate: animateLayout,
    destroy,
  };
  instances.add(instance);
  return instance;
}
