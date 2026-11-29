import { api } from '../api.js';
import { ws } from '../ws.js';
import { refreshPage } from '../app.js';
import { escapeHtml } from '../utils.js';
import { icon } from '../icons.js';
import { previewInnerHtml } from '../displayPreview.js';
import { makeSortable } from '../sortable.js';
import { openModal, toast, emptyState, errorBanner } from '../ui.js';

let allDevices = [];
let searchQuery = '';

const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0);

function statusMeta(d) {
  if (d.status !== 'online') return { cls: 'offline', label: 'Offline' };
  if (d.telemetry?.isForeground === false) return { cls: 'stalled', label: 'Minimized' };
  if (d.isPlaying === false) return { cls: 'stalled', label: 'Stalled' };
  return { cls: 'online', label: 'Online' };
}

function statsHtml(devices) {
  const online = devices.filter((d) => d.status === 'online').length;
  return `
    <div class="stat-card"><div class="label">Total</div><div class="value">${devices.length}</div></div>
    <div class="stat-card"><div class="label">Online</div><div class="value">${online}</div></div>
    <div class="stat-card"><div class="label">Offline</div><div class="value">${devices.length - online}</div></div>
  `;
}

function cardHtml(d, isAdmin) {
  const meta = statusMeta(d);
  return `
    <div class="screen-card" data-id="${escapeHtml(d.id)}" data-label="${escapeHtml(d.name)}">
      <a class="screen-link" href="#/devices/${encodeURIComponent(d.id)}" draggable="false">
        <div class="screen-preview" data-preview>${previewInnerHtml(d.preview)}</div>
        <div class="screen-footer"><span class="screen-name" data-name>${escapeHtml(d.name)}</span></div>
      </a>
      <span class="badge status-badge ${meta.cls}" data-status>${meta.label}</span>
      ${isAdmin ? `<button type="button" class="drag-handle" aria-label="Reorder ${escapeHtml(d.name)}" title="Drag to reorder">${icon('grip', 18)}</button>` : ''}
    </div>
  `;
}

function matches(d) {
  if (searchQuery && !d.name.toLowerCase().includes(searchQuery.toLowerCase())) return false;
  return true;
}

export async function renderDevices(root) {
  const { devices } = await api.get('/devices');
  if (!root.isConnected) return;
  allDevices = devices;
  const isAdmin = api.getUser()?.role === 'admin';
  let pendingRefresh = false;
  let confirmedOrder = [...allDevices].sort(byPosition).map((d) => d.id);
  let queuedOrder = null;
  let saving = false;
  const ownOrders = [];

  root.innerHTML = `
    <div class="page-header">
      <div class="page-title"><h1>Displays</h1></div>
      ${isAdmin ? `<div class="page-actions"><button type="button" id="add-display">${icon('plus', 18)}<span class="btn-label">Add display</span></button></div>` : ''}
    </div>
    <div class="stat-row" id="stats">${statsHtml(allDevices)}</div>
    <div class="toolbar">
      <input type="search" class="search" id="search-input" placeholder="Search" value="${escapeHtml(searchQuery)}" aria-label="Search displays" />
    </div>
    <div id="grid-empty"></div>
    <div class="screen-grid" id="screen-grid"></div>
  `;
  const grid = document.getElementById('screen-grid');
  const empty = document.getElementById('grid-empty');

  const sortable = isAdmin ? makeSortable(grid, {
    items: '.screen-card',
    handle: '.drag-handle',
    onSort: (visibleIds) => persistOrder(visibleIds),
    onDragEnd: () => { if (pendingRefresh) renderGrid(); },
  }) : null;

  function renderGrid() {
    if (sortable?.isDragging()) {
      pendingRefresh = true;
      return;
    }
    pendingRefresh = false;
    const visible = allDevices.filter(matches).sort(byPosition);
    if (!allDevices.length) empty.innerHTML = emptyState('monitor', 'No displays');
    else if (!visible.length) empty.innerHTML = emptyState('monitor', 'Nothing found');
    else empty.innerHTML = '';
    grid.hidden = visible.length === 0;
    grid.innerHTML = visible.map((d) => cardHtml(d, isAdmin)).join('');
  }

  function applyPositions(order) {
    order.forEach((id, index) => {
      const dev = allDevices.find((d) => d.id === id);
      if (dev) dev.position = index;
    });
  }

  function showOrder() {
    const visibleIds = allDevices.filter(matches).sort(byPosition).map((d) => d.id);
    if (!sortable?.applyOrder(visibleIds)) renderGrid();
  }

  function persistOrder(visibleIds) {
    const visibleSet = new Set(visibleIds);
    let next = 0;
    queuedOrder = [...allDevices].sort(byPosition).map((d) => (visibleSet.has(d.id) ? visibleIds[next++] : d.id));
    applyPositions(queuedOrder);
    if (!saving) flushOrder();
  }

  async function flushOrder() {
    saving = true;
    while (queuedOrder) {
      const order = queuedOrder;
      const key = order.join(',');
      queuedOrder = null;
      ownOrders.push(key);
      try {
        await api.put('/devices/reorder', { order });
        confirmedOrder = order;
      } catch (err) {
        ownOrders.splice(ownOrders.indexOf(key), 1);
        if (queuedOrder || !root.isConnected) continue;
        toast(err.message);
        try {
          const { devices: fresh } = await api.get('/devices');
          confirmedOrder = fresh.sort(byPosition).map((d) => d.id);
        } catch { }
        if (!queuedOrder) {
          applyPositions(confirmedOrder);
          showOrder();
        }
      }
    }
    saving = false;
  }

  function updateCard(d) {
    const card = grid.querySelector(`[data-id="${CSS.escape(d.id)}"]`);
    const shouldShow = matches(d);
    if (!card || !shouldShow) {
      if (!!card !== shouldShow) renderGrid();
      return;
    }
    const meta = statusMeta(d);
    const badge = card.querySelector('[data-status]');
    badge.className = `badge status-badge ${meta.cls}`;
    badge.textContent = meta.label;
    card.dataset.label = d.name;
    card.querySelector('[data-name]').textContent = d.name;
    card.querySelector('.drag-handle')?.setAttribute('aria-label', `Reorder ${d.name}`);
  }

  renderGrid();

  document.getElementById('search-input').addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderGrid();
  });
  document.getElementById('add-display')?.addEventListener('click', () => openPairModal());

  ws.on('device:status', (device) => {
    const idx = allDevices.findIndex((d) => d.id === device.id);
    let merged;
    if (idx >= 0) {
      const { position, ...rest } = device;
      merged = { ...allDevices[idx], ...rest };
      allDevices[idx] = merged;
    } else {
      merged = device;
      allDevices.push(device);
    }
    document.getElementById('stats').innerHTML = statsHtml(allDevices);
    updateCard(merged);
  });

  ws.on('device:reorder', ({ order }) => {
    const own = ownOrders.indexOf(order.join(','));
    if (own >= 0) {
      ownOrders.splice(own, 1);
      return;
    }
    if (saving) return;
    confirmedOrder = order;
    applyPositions(order);
    showOrder();
  });

  ws.on('device:preview', ({ deviceId, preview }) => {
    const dev = allDevices.find((d) => d.id === deviceId);
    if (dev) dev.preview = preview;
    const previewEl = grid.querySelector(`[data-id="${CSS.escape(deviceId)}"] [data-preview]`);
    if (previewEl) previewEl.innerHTML = previewInnerHtml(preview);
  });
}

function openPairModal() {
  const { modal, close } = openModal({
    title: 'Add display',
    content: `
      <div data-error></div>
      <form id="pair-form" autocomplete="off">
        <div class="field">
          <label for="pair-code">Pairing code</label>
          <input id="pair-code" class="code-input" name="code" required maxlength="6" pattern="\\d{6}" inputmode="numeric" placeholder="000000" autofocus />
        </div>
        <div class="field">
          <label for="pair-name">Name</label>
          <input id="pair-name" name="name" />
        </div>
        <div class="modal-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="submit">Pair</button>
        </div>
      </form>
    `,
  });
  modal.querySelector('#pair-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    try {
      await api.post('/devices/pair', data);
      close();
      refreshPage();
    } catch (err) {
      modal.querySelector('[data-error]').innerHTML = errorBanner(err.message);
    }
  });
}
