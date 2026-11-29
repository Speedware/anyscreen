import { api } from '../api.js';
import { ws } from '../ws.js';
import { navigate, refreshPage } from '../app.js';
import { escapeHtml, formatDateTime, formatSize } from '../utils.js';
import { icon, typeIcon } from '../icons.js';
import { previewInnerHtml } from '../displayPreview.js';
import { openModal, confirmDialog, toast, emptyState, errorBanner } from '../ui.js';
import { playOptionsHtml } from '../playOptions.js';

function playValue(device) {
  if (device.useSchedule) return 'schedule';
  if (device.defaultPlaylistId) return `playlist:${device.defaultPlaylistId}`;
  if (device.defaultContentId) return `content:${device.defaultContentId}`;
  return 'none';
}

function statusMeta(device) {
  if (device.status !== 'online') return { cls: 'offline', label: 'Offline' };
  if (device.telemetry?.isForeground === false) return { cls: 'stalled', label: 'Minimized' };
  if (device.isPlaying === false) return { cls: 'stalled', label: 'Stalled' };
  return { cls: 'online', label: 'Online' };
}

function statusHtml(device) {
  const meta = statusMeta(device);
  const nowPlaying = device.currentItemName
    ? `${device.currentItemType ? typeIcon(device.currentItemType, 16) : ''}<span>${escapeHtml(device.currentItemName)}</span>`
    : '<span class="text-faint">—</span>';
  return `
    <div class="info-grid">
      <div class="info-item"><div class="label">Status</div><div class="value"><span class="badge ${meta.cls}">${meta.label}</span></div></div>
      <div class="info-item"><div class="label">Platform</div><div class="value">${device.kind === 'android' ? 'Android' : 'Web'}</div></div>
      <div class="info-item"><div class="label">IP</div><div class="value">${escapeHtml(device.ipAddress) || '—'}</div></div>
      <div class="info-item"><div class="label">Last seen</div><div class="value">${formatDateTime(device.lastSeenAt)}</div></div>
      <div class="info-item wide"><div class="label">Now playing</div><div class="value">${nowPlaying}</div></div>
    </div>
  `;
}

const gb = (bytes) => `${(bytes / (1024 ** 3)).toFixed(1)}`;
const mb = (bytes) => `${Math.round(bytes / (1024 ** 2))}`;

function statTileHtml(label, value, ratio) {
  const pct = typeof ratio === 'number' && Number.isFinite(ratio) ? Math.max(0, Math.min(100, Math.round(ratio * 100))) : null;
  const level = pct === null ? '' : pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : '';
  return `
    <div class="device-stat">
      <div class="label">${label}</div>
      <div class="value">${value}</div>
      <div class="meter-bar"><div class="meter-fill ${level}" style="width:${pct ?? 0}%"></div></div>
    </div>
  `;
}

function deviceStatsHtml(device) {
  const t = device.telemetry || {};
  const known = (n) => typeof n === 'number' && n >= 0;
  const storage = known(t.storageUsedBytes) && known(t.storageTotalBytes) && t.storageTotalBytes > 0;
  const ram = known(t.ramUsedBytes) && known(t.ramTotalBytes) && t.ramTotalBytes > 0;
  return [
    statTileHtml('Storage', storage ? `${gb(t.storageUsedBytes)} / ${gb(t.storageTotalBytes)} GB` : '—', storage ? t.storageUsedBytes / t.storageTotalBytes : null),
    statTileHtml('RAM', ram ? `${mb(t.ramUsedBytes)} / ${mb(t.ramTotalBytes)} MB` : '—', ram ? t.ramUsedBytes / t.ramTotalBytes : null),
    statTileHtml('Preloaded', known(t.cachedBytesTotal) ? formatSize(t.cachedBytesTotal) : '—',
      known(t.cachedBytesTotal) && storage ? t.cachedBytesTotal / t.storageTotalBytes : null),
  ].join('');
}

function filesHtml(device, isAdmin) {
  const items = device.telemetry?.cachedItems;
  if (!Array.isArray(items) || items.length === 0) return emptyState('hardDrive', 'No files');
  return `
    <div class="table-wrap">
      <table class="files-table">
        <thead><tr><th>File</th><th class="num">Size</th>${isAdmin ? '<th></th>' : ''}</tr></thead>
        <tbody>
          ${items.map((i) => `
            <tr>
              <td><div class="cell-main">${typeIcon(i.type, 16)}<span class="name">${escapeHtml(i.name)}</span></div></td>
              <td class="num text-dim">${typeof i.sizeBytes === 'number' ? formatSize(i.sizeBytes) : ''}</td>
              ${isAdmin ? `<td class="actions-cell"><div class="row-actions">${i.url ? `<button type="button" class="icon-btn sm danger-icon" title="Delete" aria-label="Delete ${escapeHtml(i.name)}" data-download-url="${escapeHtml(i.url)}">${icon('trash', 16)}</button>` : ''}</div></td>` : ''}
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>
  `;
}

export async function renderDeviceDetail(root, deviceId) {
  const [{ device }, { playlists }, { content }, { groups }] = await Promise.all([
    api.get(`/devices/${deviceId}`),
    api.get('/playlists'),
    api.get('/content'),
    api.get('/groups'),
  ]);
  if (!root.isConnected) return;
  const isAdmin = api.getUser()?.role === 'admin';
  const isAndroid = device.kind === 'android';
  const disabled = isAdmin ? '' : 'disabled';

  root.innerHTML = `
    <div class="page-header display-detail-header">
      <div class="page-title">
        <a href="#/devices" class="back-btn" aria-label="Back to displays" title="Back">${icon('chevronLeft', 20)}</a>
        <h1 id="device-title">${escapeHtml(device.name)}</h1>
      </div>
      ${isAdmin ? `
      <div class="page-actions">
        <button type="button" class="secondary" id="refresh-btn" title="Refresh">${icon('refresh', 16)}<span class="btn-label">Refresh</span></button>
        <button type="button" class="secondary" id="repair-btn" title="Restore">${icon('link', 16)}<span class="btn-label">Restore</span></button>
        <button type="button" class="danger" id="delete-btn" title="Remove">${icon('trash', 16)}<span class="btn-label">Remove</span></button>
      </div>` : ''}
    </div>

    <div class="detail-grid">
      <div class="card display-overview">
        <div class="overview-body">
          <div class="screen-preview detail-preview" id="detail-preview" role="img" aria-label="Display preview">${previewInnerHtml(device.preview)}</div>
          <div id="status-card">${statusHtml(device)}</div>
        </div>
      </div>
      <div class="card display-settings">
        <div class="card-head"><h2>Settings</h2></div>
        <div id="settings-error"></div>
        <form id="settings-form" autocomplete="off">
          <div class="form-grid">
            <div class="field">
              <label for="device-name">Name</label>
              <input id="device-name" name="name" value="${escapeHtml(device.name)}" required ${disabled} />
            </div>
            <div class="field">
              <label for="device-rotation">Rotation</label>
              <select id="device-rotation" name="rotation" ${disabled}>
                ${[0, 90, 180, 270].map((deg) => `<option value="${deg}" ${device.rotation === deg ? 'selected' : ''}>${deg}°</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="device-group">Group</label>
              <select id="device-group" name="groupId" ${disabled}>
                <option value="">No group</option>
                ${groups.map((g) => `<option value="${g.id}" ${device.groupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label for="device-play">Play</label>
              <select id="device-play" name="play" ${disabled}>
                ${playOptionsHtml(playlists, content, playValue(device), { includeSchedule: true, includeNothing: true })}
              </select>
            </div>
            <div class="display-toggles">
              <div class="toggle-row">
                <span class="toggle-label" id="device-autoscale-label">Autoscale</span>
                <label class="switch">
                  <input type="checkbox" role="switch" name="autoscale" aria-labelledby="device-autoscale-label" ${device.autoscale ? 'checked' : ''} ${disabled} />
                  <span class="switch-track"><span class="switch-thumb"></span></span>
                </label>
              </div>
              <div class="toggle-row">
                <span class="toggle-label" id="device-mute-label">Mute audio</span>
                <label class="switch">
                  <input type="checkbox" role="switch" name="muteAudio" aria-labelledby="device-mute-label" ${device.muteAudio ? 'checked' : ''} ${disabled} />
                  <span class="switch-track"><span class="switch-thumb"></span></span>
                </label>
              </div>
            </div>
          </div>
        </form>
      </div>

      ${isAndroid ? `
      <div class="card device-card">
        <div class="card-head">
          <h2>Device</h2>
          ${isAdmin ? `
          <div class="flex-row">
            <button type="button" class="secondary small" id="resume-downloads-btn" title="Resume downloads">${icon('download', 15)}<span>Resume</span></button>
            <button type="button" class="danger small" id="clear-cache-btn" title="Delete all files">${icon('trash', 15)}<span>Delete all</span></button>
          </div>` : ''}
        </div>
        <div class="device-stats" id="device-stats">${deviceStatsHtml(device)}</div>
        <div id="cached-list">${filesHtml(device, isAdmin)}</div>
      </div>` : ''}
    </div>
  `;

  ws.on('command:result', (result) => {
    if (result.deviceId !== deviceId) return;
    if (result.ok === false) toast(result.error || `Command "${result.type}" failed on the display`);
  });

  const previewEl = root.querySelector('#detail-preview');
  const statusEl = root.querySelector('#status-card');

  ws.on('device:preview', ({ deviceId: id, preview }) => {
    if (id === deviceId) previewEl.innerHTML = previewInnerHtml(preview);
  });

  ws.on('device:status', (updated) => {
    if (updated.id !== deviceId) return;
    statusEl.innerHTML = statusHtml(updated);
    const statsEl = root.querySelector('#device-stats');
    if (statsEl) statsEl.innerHTML = deviceStatsHtml(updated);
    const cachedListEl = root.querySelector('#cached-list');
    if (cachedListEl) cachedListEl.innerHTML = filesHtml(updated, isAdmin);
  });

  const form = root.querySelector('#settings-form');
  const settingsError = root.querySelector('#settings-error');
  let saveTimer = null;
  const save = async (fields) => {
    try {
      await api.patch(`/devices/${deviceId}`, fields);
      if (root.isConnected) settingsError.innerHTML = '';
      return true;
    } catch (err) {
      if (root.isConnected) settingsError.innerHTML = errorBanner(err.message);
      return false;
    }
  };

  let savedGroupId = form.groupId.value;
  let groupChange = 0;
  const changeGroup = async () => {
    const select = form.groupId;
    const value = select.value;
    const change = ++groupChange;
    const stale = () => !root.isConnected || change !== groupChange;
    let disabledSchedules = [];
    try {
      ({ disabledSchedules = [] } = await api.patch(`/devices/${deviceId}`, { groupId: value || null, dryRun: true }));
    } catch (err) {
      if (stale()) return;
      settingsError.innerHTML = errorBanner(err.message);
      select.value = savedGroupId;
      return;
    }
    if (stale()) return;
    if (disabledSchedules.length) {
      const displayName = root.querySelector('#device-title').textContent;
      const groupName = select.selectedOptions[0]?.textContent ?? '';
      const confirmed = await confirmDialog({
        title: 'Turn off overlapping schedules?',
        message: `Moving “${displayName}” to “${groupName}” turns off these schedules:`,
        items: disabledSchedules.map((s) => s.name),
        confirmLabel: 'Turn off and move',
        danger: false,
      });
      if (stale()) return;
      if (!confirmed) {
        select.value = savedGroupId;
        return;
      }
    }
    const saved = await save({ groupId: value || null });
    if (stale()) return;
    if (saved) savedGroupId = value;
    else select.value = savedGroupId;
  };

  const saveToggle = async (input, field) => {
    const value = input.checked;
    if (!await save({ [field]: value }) && root.isConnected) input.checked = !value;
  };

  form.name.addEventListener('input', () => {
    const name = form.name.value.trim();
    root.querySelector('#device-title').textContent = name || device.name;
    clearTimeout(saveTimer);
    if (name) saveTimer = setTimeout(() => save({ name }), 500);
  });
  form.rotation.addEventListener('change', () => save({ rotation: form.rotation.value }));
  form.groupId.addEventListener('change', changeGroup);
  form.play.addEventListener('change', () => save({ play: form.play.value }));
  form.autoscale.addEventListener('change', () => saveToggle(form.autoscale, 'autoscale'));
  form.muteAudio.addEventListener('change', () => saveToggle(form.muteAudio, 'muteAudio'));
  form.addEventListener('submit', (e) => e.preventDefault());

  const command = async (type, payload) => {
    try {
      await api.post(`/devices/${deviceId}/command`, { type, payload });
    } catch (err) {
      toast(err.message);
    }
  };

  document.getElementById('delete-btn')?.addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Remove display?', message: device.name, confirmLabel: 'Remove' })) return;
    try {
      await api.del(`/devices/${deviceId}`);
      navigate('/devices');
    } catch (err) {
      toast(err.message);
    }
  });
  document.getElementById('repair-btn')?.addEventListener('click', () => openRepairModal(root, deviceId));
  document.getElementById('refresh-btn')?.addEventListener('click', () => command('refresh'));
  document.getElementById('clear-cache-btn')?.addEventListener('click', async () => {
    if (await confirmDialog({ title: 'Delete all files?', message: 'All downloaded files will be removed from this display.', confirmLabel: 'Delete all' })) command('clear_cache');
  });
  document.getElementById('resume-downloads-btn')?.addEventListener('click', () => command('resume_downloads'));
  document.getElementById('cached-list')?.addEventListener('click', async (e) => {
    const button = e.target.closest('[data-download-url]');
    if (!button) return;
    if (await confirmDialog({ title: 'Delete file?', message: button.closest('tr')?.querySelector('.name')?.textContent ?? '' })) {
      command('delete_download', { url: button.dataset.downloadUrl });
    }
  });
}

function openRepairModal(root, deviceId) {
  const { modal, close } = openModal({
    title: 'Restore display',
    content: `
      <div data-error></div>
      <form id="repair-form" autocomplete="off">
        <div class="field">
          <label for="repair-code">Pairing code</label>
          <input id="repair-code" class="code-input" name="code" required maxlength="6" pattern="\\d{6}" inputmode="numeric" placeholder="000000" autofocus />
        </div>
        <div class="modal-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="submit">Restore</button>
        </div>
      </form>
    `,
  });
  modal.querySelector('#repair-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    try {
      await api.post(`/devices/${deviceId}/repair`, data);
      close();
      refreshPage();
    } catch (err) {
      modal.querySelector('[data-error]').innerHTML = errorBanner(err.message);
    }
  });
}
