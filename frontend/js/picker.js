import { openModal } from './ui.js';
import { icon } from './icons.js';
import { escapeHtml } from './utils.js';

let pickerCount = 0;
const coarsePointer = window.matchMedia('(pointer: coarse)');
const fold = (text) => String(text ?? '').toLocaleLowerCase().trim().replace(/\s+/g, ' ');
const wordsOf = (text) => fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const PAGE_STEP = 8;

function rowHtml(sectionKey, item, checked) {
  const meta = item.meta ? `<span class="picker-meta${item.checkedMeta ? ' if-unchecked' : ''}">${escapeHtml(item.meta)}</span>` : '';
  const checkedMeta = item.checkedMeta ? `<span class="picker-meta if-checked">${escapeHtml(item.checkedMeta)}</span>` : '';
  return `
    <label class="picker-row">
      <input type="checkbox" value="${escapeHtml(item.id)}" data-section="${escapeHtml(sectionKey)}" tabindex="-1" ${checked ? 'checked' : ''} />
      <span class="picker-name">${escapeHtml(item.name)}</span>${meta}${checkedMeta}
    </label>`;
}

function sectionHtml(section, chosen, headingId) {
  const ordered = [
    ...section.items.filter((item) => chosen.has(item.id)),
    ...section.items.filter((item) => !chosen.has(item.id)),
  ];
  return `
    <div class="picker-section" role="group" aria-labelledby="${headingId}">
      <div class="picker-heading">
        <span id="${headingId}">${escapeHtml(section.label)}</span>
        <button type="button" class="picker-all" data-all>Select all</button>
      </div>
      ${ordered.map((item) => rowHtml(section.key, item, chosen.has(item.id))).join('')}
    </div>`;
}

export function openPicker({ title, sections, selected = {}, searchLabel = 'Search', emptyText = 'Nothing to choose' }) {
  const uid = `picker-${++pickerCount}`;
  const filled = sections.filter((section) => section.items.length);
  const content = `
    <div class="picker">
      <div class="picker-search">
        <input type="search" placeholder="${escapeHtml(searchLabel)}" aria-label="${escapeHtml(searchLabel)}" aria-controls="${uid}-list" autocomplete="off" spellcheck="false" enterkeyhint="search" autofocus />
      </div>
      <div class="picker-list" id="${uid}-list">
        ${filled.map((section, index) => sectionHtml(section, new Set(selected[section.key] ?? []), `${uid}-section-${index}`)).join('')}
        <div class="picker-empty" hidden></div>
      </div>
      <div class="picker-footer">
        <span class="picker-count" role="status"></span>
        <button type="button" class="ghost small picker-clear" data-clear>Clear</button>
        <div class="picker-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="button" data-done>Done</button>
        </div>
      </div>
    </div>
  `;

  return new Promise((resolve) => {
    let result = null;
    const { modal, close } = openModal({ title, content, onClose: () => resolve(result) });
    modal.classList.add('picker-modal');
    const search = modal.querySelector('.picker-search input');
    const list = modal.querySelector('.picker-list');
    const empty = modal.querySelector('.picker-empty');
    const count = modal.querySelector('.picker-count');
    const clear = modal.querySelector('[data-clear]');
    const groups = [...list.querySelectorAll('.picker-section')].map((el) => ({
      el,
      all: el.querySelector('[data-all]'),
      rows: [...el.querySelectorAll('.picker-row')].map((row) => {
        const name = row.querySelector('.picker-name').textContent;
        return { row, input: row.querySelector('input'), text: fold(name), words: wordsOf(name) };
      }),
    }));
    const rows = groups.flatMap((group) => group.rows);
    let active = null;

    const shownInputs = () => rows.filter(({ row }) => !row.hidden).map(({ input }) => input);

    const setActive = (input) => {
      if (active) active.tabIndex = -1;
      active = input ?? null;
      if (active) active.tabIndex = 0;
    };

    const focusRow = (input) => {
      setActive(input);
      input.focus({ preventScroll: true });
      input.closest('.picker-row').scrollIntoView({ block: 'nearest' });
    };

    const sync = () => {
      const total = rows.filter(({ input }) => input.checked).length;
      count.textContent = `${total} selected`;
      clear.disabled = total === 0;
      groups.forEach(({ all, rows: own }) => {
        const shown = own.filter(({ row }) => !row.hidden);
        all.textContent = shown.length && shown.every(({ input }) => input.checked) ? 'Deselect all' : 'Select all';
      });
    };

    const filter = () => {
      const query = fold(search.value);
      const terms = wordsOf(query);
      const matches = ({ text, words }) => text.includes(query)
        || (terms.length > 0 && terms.every((term) => words.some((word) => word.startsWith(term))));
      rows.forEach((entry) => { entry.row.hidden = !matches(entry); });
      groups.forEach(({ el, rows: own }) => { el.hidden = own.every(({ row }) => row.hidden); });
      const anyShown = rows.some(({ row }) => !row.hidden);
      empty.hidden = anyShown;
      empty.textContent = rows.length ? 'Nothing found' : emptyText;
      list.scrollTop = 0;
      if (!active || active.closest('.picker-row').hidden) setActive(shownInputs()[0]);
      sync();
    };

    search.addEventListener('input', filter);
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (coarsePointer.matches) search.blur();
      } else if (e.key === 'ArrowDown') {
        const target = active ?? shownInputs()[0];
        if (!target) return;
        e.preventDefault();
        focusRow(target);
      }
    });

    list.addEventListener('change', sync);
    list.addEventListener('focusin', (e) => {
      if (e.target.matches('.picker-row input')) setActive(e.target);
    });
    list.addEventListener('click', (e) => {
      const all = e.target.closest('[data-all]');
      if (!all) return;
      const own = groups.find((group) => group.all === all).rows.filter(({ row }) => !row.hidden);
      const checked = !own.every(({ input }) => input.checked);
      own.forEach(({ input }) => { input.checked = checked; });
      sync();
    });
    list.addEventListener('keydown', (e) => {
      if (!e.target.matches('.picker-row input')) return;
      const shown = shownInputs();
      const index = shown.indexOf(e.target);
      const steps = { ArrowDown: 1, ArrowUp: -1, PageDown: PAGE_STEP, PageUp: -PAGE_STEP };
      let next = null;
      if (e.key === 'ArrowUp' && index === 0) {
        e.preventDefault();
        search.focus();
        return;
      }
      if (e.key in steps) next = shown[Math.max(0, Math.min(shown.length - 1, index + steps[e.key]))];
      else if (e.key === 'Home') next = shown[0];
      else if (e.key === 'End') next = shown[shown.length - 1];
      else if (e.key === 'Enter') {
        e.preventDefault();
        e.target.click();
        return;
      } else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        search.focus();
        search.setSelectionRange(search.value.length, search.value.length);
        return;
      } else return;
      e.preventDefault();
      if (next) focusRow(next);
    });

    clear.addEventListener('click', () => {
      rows.forEach(({ input }) => { input.checked = false; });
      sync();
      search.focus();
    });

    modal.querySelector('[data-done]').addEventListener('click', () => {
      result = Object.fromEntries(sections.map(({ key, items }) => {
        const checked = new Set(rows.filter(({ input }) => input.checked && input.dataset.section === key).map(({ input }) => input.value));
        return [key, items.filter((item) => checked.has(item.id)).map((item) => item.id)];
      }));
      close();
    });

    filter();
    modal.style.height = `${modal.offsetHeight}px`;
  });
}

export function targetChipsHtml(items, { limit = Infinity } = {}) {
  const shown = items.slice(0, limit);
  const rest = items.slice(shown.length);
  const chip = ({ name, kind }) => `
    <span class="target-chip is-${kind === 'group' ? 'group' : 'display'}" title="${escapeHtml(name)}">${icon(kind === 'group' ? 'layers' : 'monitor', 13)}<span>${escapeHtml(name)}</span></span>`;
  const more = Number.isFinite(limit)
    ? (rest.length ? `<span class="target-chip is-more" title="${escapeHtml(rest.map(({ name }) => name).join(', '))}">+${rest.length}</span>` : '')
    : '<span class="target-chip is-more" hidden></span>';
  return shown.map(chip).join('') + more;
}

const fittedWidths = new WeakMap();

export function fitChips(list, lines = 2) {
  fittedWidths.set(list, list.clientWidth);
  const more = list.querySelector('.target-chip.is-more');
  const chips = [...list.querySelectorAll('.target-chip:not(.is-more)')];
  if (!more) return;
  chips.forEach((chip) => { chip.hidden = false; });
  more.hidden = true;
  if (!list.clientWidth || !chips.length) return;
  const rowTops = [...new Set(chips.map((chip) => chip.offsetTop))];
  if (rowTops.length <= lines) return;
  const lastTop = rowTops[lines - 1];
  let visible = chips.findIndex((chip) => chip.offsetTop > lastTop);
  const apply = () => {
    chips.forEach((chip, index) => { chip.hidden = index >= visible; });
    more.hidden = false;
    more.textContent = `+${chips.length - visible}`;
  };
  apply();
  while (visible > 0 && more.offsetTop > lastTop) {
    visible -= 1;
    apply();
  }
  more.title = chips.slice(visible).map((chip) => chip.textContent.trim()).join(', ');
}

const chipObserver = new ResizeObserver((entries) => {
  requestAnimationFrame(() => entries.forEach(({ target }) => {
    if (!target.isConnected) chipObserver.unobserve(target);
    else if (fittedWidths.get(target) !== target.clientWidth) fitChips(target);
  }));
});

export function watchChips(list) {
  fitChips(list);
  chipObserver.observe(list);
}
