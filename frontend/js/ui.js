import { icon } from './icons.js';
import { escapeHtml } from './utils.js';

const openModals = new Set();
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function closeAllModals() {
  [...openModals].reverse().forEach((close) => close());
}

export function openModal({ title, content, wide = false, onClose } = {}) {
  const previousFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
      <div class="modal-header">
        <h2>${escapeHtml(title)}</h2>
        <button type="button" class="icon-btn modal-close" aria-label="Close">${icon('x', 18)}</button>
      </div>
      <div class="modal-body">${content}</div>
    </div>
  `;
  const inerted = [...document.body.children].filter((el) => !el.inert && !el.classList.contains('toast-stack'));
  document.body.appendChild(overlay);
  inerted.forEach((el) => { el.inert = true; });
  const modal = overlay.querySelector('.modal');
  let closed = false;

  const close = () => {
    if (closed) return;
    closed = true;
    openModals.delete(close);
    inerted.forEach((el) => { el.inert = false; });
    document.removeEventListener('keydown', onKey);
    overlay.classList.add('is-closing');
    setTimeout(() => overlay.remove(), 160);
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    onClose?.();
  };
  const onKey = (e) => {
    const open = document.querySelectorAll('.modal-overlay:not(.is-closing)');
    if (open[open.length - 1] !== overlay) return;
    if (e.key === 'Escape') {
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = [...modal.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const outside = !modal.contains(document.activeElement);
    if (e.shiftKey && (outside || document.activeElement === first)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (outside || document.activeElement === last)) {
      e.preventDefault();
      first.focus();
    }
  };

  openModals.add(close);
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('pointerdown', (e) => {
    if (e.target === overlay) overlay.dataset.backdropPress = '1';
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && overlay.dataset.backdropPress) close();
    delete overlay.dataset.backdropPress;
  });
  overlay.querySelector('.modal-close').addEventListener('click', close);
  overlay.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', close));

  const autofocus = modal.querySelector('[autofocus]') || modal.querySelector('input:not([type=hidden]):not([disabled]), select, textarea');
  requestAnimationFrame(() => (autofocus || modal.querySelector('.modal-close')).focus({ preventScroll: true }));

  return { overlay, modal, body: modal.querySelector('.modal-body'), close };
}

export function confirmDialog({ title, message = '', items = [], confirmLabel = 'Delete', danger = true } = {}) {
  return new Promise((resolve) => {
    let result = false;
    const { modal, close } = openModal({
      title,
      content: `
        ${message ? `<p class="dialog-message">${escapeHtml(message)}</p>` : ''}
        ${items.length ? `<ul class="dialog-list">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>` : ''}
        <div class="modal-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="button" class="${danger ? 'danger solid' : ''}" data-confirm>${escapeHtml(confirmLabel)}</button>
        </div>
      `,
      onClose: () => resolve(result),
    });
    const confirmBtn = modal.querySelector('[data-confirm]');
    confirmBtn.addEventListener('click', () => { result = true; close(); });
    const initial = danger ? modal.querySelector('[data-close]') : confirmBtn;
    requestAnimationFrame(() => initial.focus({ preventScroll: true }));
  });
}

export function promptDialog({ title, label = 'Name', value = '', confirmLabel = 'Create' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const { modal, close } = openModal({
      title,
      content: `
        <form data-prompt>
          <div class="field">
            <label for="prompt-value">${escapeHtml(label)}</label>
            <input id="prompt-value" name="value" value="${escapeHtml(value)}" required autofocus autocomplete="off" />
          </div>
          <div class="modal-actions">
            <button type="button" class="secondary" data-close>Cancel</button>
            <button type="submit">${escapeHtml(confirmLabel)}</button>
          </div>
        </form>
      `,
      onClose: () => resolve(result),
    });
    modal.querySelector('[data-prompt]').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = e.target.value.value.trim();
      if (!text) return;
      result = text;
      close();
    });
  });
}

function toastStack() {
  let stack = document.querySelector('.toast-stack');
  if (!stack) {
    stack = document.createElement('div');
    stack.className = 'toast-stack';
    stack.setAttribute('role', 'status');
    stack.setAttribute('aria-live', 'polite');
    document.body.appendChild(stack);
  }
  return stack;
}

export function toast(message, type = 'error') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'success' ? 'checkCircle' : 'alert', 18)}<span>${escapeHtml(message)}</span>`;
  toastStack().appendChild(el);
  const dismiss = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 200);
  };
  el.addEventListener('click', dismiss);
  setTimeout(dismiss, type === 'error' ? 5000 : 3000);
}

export function emptyState(iconName, text) {
  return `<div class="empty-state"><span class="empty-icon">${icon(iconName, 22)}</span><span>${escapeHtml(text)}</span></div>`;
}

export function errorBanner(message) {
  return `<div class="error-banner">${icon('alert', 18)}<span>${escapeHtml(message)}</span></div>`;
}
