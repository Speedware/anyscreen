import { api } from '../api.js';
import { ws } from '../ws.js';
import { refreshPage } from '../app.js';
import { escapeHtml, formatSize } from '../utils.js';
import { icon, typeIcon } from '../icons.js';
import { openModal, confirmDialog, toast, emptyState, errorBanner } from '../ui.js';

const MAX_UPLOAD_FILES = 15;
const TYPE_LABELS = { image: 'Image', video: 'Video', website: 'Website' };

let pendingRestore = null;

const typeLabel = (type) => TYPE_LABELS[type] ?? type;

function statusBadgeHtml(c) {
  return c.processingStatus === 'processing' ? '<span class="badge processing">Processing</span>' : '';
}

function detailsText(c) {
  return [c.datalens ? 'DataLens' : typeLabel(c.type), c.durationSeconds ? `${c.durationSeconds}s` : null].filter(Boolean).join(' · ');
}

function formatClock(seconds) {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function downloadName(c) {
  const ext = c.url.match(/\.[a-z0-9]+$/i)?.[0] ?? '';
  return ext && !c.name.toLowerCase().endsWith(ext.toLowerCase()) ? c.name + ext : c.name;
}

function rowHtml(c, isAdmin) {
  return `
    <tr class="clickable-row" data-content-row="${escapeHtml(c.id)}">
      <td class="col-name"><div class="cell-main">${typeIcon(c.type, 16)}<button type="button" class="name row-link" data-select>${escapeHtml(c.name)}</button><span data-status>${statusBadgeHtml(c)}</span></div></td>
      <td class="col-details text-dim nowrap">${escapeHtml(detailsText(c))}</td>
      <td class="actions-cell"><div class="row-actions">
        ${c.source === 'upload' ? `<a class="icon-btn sm" href="${escapeHtml(c.url)}" download="${escapeHtml(downloadName(c))}" data-download title="Download" aria-label="Download ${escapeHtml(c.name)}">${icon('download', 16)}</a>` : ''}
        ${isAdmin ? `
          <button type="button" class="icon-btn sm" data-edit="${escapeHtml(c.id)}" title="Edit" aria-label="Edit ${escapeHtml(c.name)}">${icon('pencil', 16)}</button>
          <button type="button" class="icon-btn sm danger-icon" data-delete="${escapeHtml(c.id)}" title="Delete" aria-label="Delete ${escapeHtml(c.name)}">${icon('trash', 16)}</button>
        ` : ''}
      </div></td>
    </tr>
  `;
}

function metaHtml(item, media) {
  const parts = [item.datalens ? 'DataLens' : typeLabel(item.type)];
  if (item.datalens) parts.push(`link refreshes every ${item.datalens.refreshHours} h`);
  if (item.reloadSeconds) parts.push(`auto refresh every ${formatReload(item.reloadSeconds)}`);
  if (media.width && media.height) parts.push(`${media.width} × ${media.height}`);
  if (media.duration) parts.push(formatClock(media.duration));
  else if (item.durationSeconds) parts.push(`${item.durationSeconds}s`);
  return `<span>${escapeHtml(parts.join(' · '))}</span>${statusBadgeHtml(item)}`;
}

function hostOf(url) {
  try {
    return new URL(url, location.href).host;
  } catch {
    return url;
  }
}

function mediaHtml(item) {
  const src = escapeHtml(item.url);
  if (item.type === 'video') return `<video src="${src}" controls preload="metadata" playsinline data-media></video>`;
  if (item.type === 'image') return `<img src="${src}" alt="${escapeHtml(item.name)}" class="zoomable" title="Full screen" data-media data-fullscreen />`;
  return `
    <div class="preview-placeholder">${icon('globe', 22)}<span>${escapeHtml(hostOf(item.url))}</span></div>
    <iframe src="${src}" title="${escapeHtml(item.name)}" data-media></iframe>
  `;
}

function actionsHtml(item) {
  const actions = [];
  if (item.type === 'image' || item.type === 'video') {
    actions.push(`<button type="button" class="secondary small" data-fullscreen>${icon(item.type, 15)}<span>Full screen</span></button>`);
  }
  if (item.type === 'website') {
    actions.push(`<a class="secondary small btn" href="${escapeHtml(item.url)}" target="_blank" rel="noopener">${icon('globe', 15)}<span>Open</span></a>`);
  }
  if (item.source === 'upload') {
    actions.push(`<a class="secondary small btn" href="${escapeHtml(item.url)}" download="${escapeHtml(downloadName(item))}">${icon('download', 15)}<span>Download</span></a>`);
  }
  return actions.join('');
}

function previewHtml(item, withTitle) {
  const source = item.source === 'upload' ? 'Uploaded file' : item.url;
  return `
    <div class="preview-stage" data-stage>${mediaHtml(item)}</div>
    <div class="preview-info">
      ${withTitle ? `<h2 class="preview-title" title="${escapeHtml(item.name)}">${typeIcon(item.type, 16)}<span>${escapeHtml(item.name)}</span></h2>` : ''}
      <div class="preview-meta" data-meta>${metaHtml(item, {})}</div>
      <div class="preview-source" title="${escapeHtml(source)}">${escapeHtml(source)}</div>
      <div class="preview-actions">${actionsHtml(item)}</div>
    </div>
  `;
}

const SITE_WIDTH = 1920;
const SITE_HEIGHT = 1080;

function fitSitePreview(stage, iframe) {
  iframe.style.width = `${SITE_WIDTH}px`;
  iframe.style.height = `${SITE_HEIGHT}px`;
  new ResizeObserver(() => {
    const scale = Math.min(stage.clientWidth / SITE_WIDTH, stage.clientHeight / SITE_HEIGHT);
    const left = (stage.clientWidth - SITE_WIDTH * scale) / 2;
    const top = (stage.clientHeight - SITE_HEIGHT * scale) / 2;
    iframe.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
  }).observe(stage);
}

function bindPreview(container, item) {
  const stage = container.querySelector('[data-stage]');
  const media = stage.querySelector('[data-media]');
  const meta = container.querySelector('[data-meta]');
  const info = {};
  const refreshMeta = () => { meta.innerHTML = metaHtml(item, info); };

  media.addEventListener('error', () => {
    stage.innerHTML = `<div class="preview-error">${icon('alert', 20)}<span>Preview unavailable</span></div>`;
    container.querySelectorAll('button[data-fullscreen]').forEach((btn) => { btn.disabled = true; });
  });
  if (item.type === 'image') {
    media.addEventListener('load', () => {
      if (!media.naturalWidth) return;
      info.width = media.naturalWidth;
      info.height = media.naturalHeight;
      refreshMeta();
    });
  } else if (item.type === 'video') {
    media.addEventListener('loadedmetadata', () => {
      info.width = media.videoWidth;
      info.height = media.videoHeight;
      if (Number.isFinite(media.duration)) info.duration = media.duration;
      refreshMeta();
    });
  } else {
    stage.classList.add('is-loading', 'is-site');
    fitSitePreview(stage, media);
    media.addEventListener('load', () => stage.classList.remove('is-loading'), { once: true });
  }

  container.querySelectorAll('[data-fullscreen]').forEach((el) => el.addEventListener('click', () => {
    if (item.type === 'image') openImageViewer(item);
    else stage.querySelector('video')?.requestFullscreen?.().catch(() => {});
  }));
  return refreshMeta;
}

function openImageViewer(item) {
  const viewer = document.createElement('div');
  viewer.className = 'image-viewer';
  viewer.innerHTML = `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}" />`;
  document.body.appendChild(viewer);

  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
    viewer.remove();
  };
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    close();
  };
  const onFullscreenChange = () => { if (!document.fullscreenElement) close(); };

  viewer.addEventListener('click', close);
  document.addEventListener('keydown', onKey, true);
  viewer.requestFullscreen?.()
    .then(() => document.addEventListener('fullscreenchange', onFullscreenChange))
    .catch(() => {});
}

export async function renderContent(root) {
  const { content } = await api.get('/content');
  if (!root.isConnected) return;
  const restore = pendingRestore;
  pendingRestore = null;
  const isAdmin = api.getUser()?.role === 'admin';
  const byId = (id) => content.find((c) => c.id === id);
  let selectedId = null;
  let pane = null;
  let dialog = null;

  root.innerHTML = `
    <div class="page-header">
      <div class="page-title"><h1>Content</h1></div>
      ${isAdmin ? `
      <div class="page-actions">
        <button type="button" class="secondary" id="add-url" title="Add URL">${icon('globe', 17)}<span class="btn-label">Add URL</span></button>
        <button type="button" id="upload-file" title="Upload">${icon('upload', 17)}<span class="btn-label">Upload</span></button>
      </div>` : ''}
    </div>
    <div class="content-layout${content.length ? '' : ' is-empty'}">
      <div class="card flush content-list">
        ${content.length === 0 ? emptyState('image', 'No content') : `
        <div class="table-wrap" data-list>
          <table class="content-table">
            <thead><tr><th class="col-name">Name</th><th class="col-details">Details</th><th class="actions-cell"></th></tr></thead>
            <tbody>${content.map((c) => rowHtml(c, isAdmin)).join('')}</tbody>
          </table>
        </div>`}
      </div>
      ${content.length ? '<aside class="card content-preview" id="content-preview" aria-label="Preview"></aside>' : ''}
    </div>
  `;

  const listEl = root.querySelector('[data-list]');
  const tbody = listEl?.querySelector('tbody');
  const paneEl = root.querySelector('#content-preview');
  const paneVisible = () => !!paneEl && getComputedStyle(paneEl).display !== 'none';

  const reload = () => {
    if (!root.isConnected) return;
    const active = document.activeElement;
    const focusRow = tbody?.contains(active) ? active.closest('[data-content-row]')?.dataset.contentRow : null;
    const focusControl = focusRow ? ['data-select', 'data-edit', 'data-delete', 'data-download'].find((attr) => active.hasAttribute(attr)) : null;
    pendingRestore = { selectedId, scrollTop: listEl?.scrollTop ?? 0, focusRow, focusControl };
    refreshPage();
  };

  root.querySelector('#upload-file')?.addEventListener('click', () => openUploadModal(reload));
  root.querySelector('#add-url')?.addEventListener('click', () => openUrlModal(reload));

  function renderPane() {
    if (!paneEl) return;
    const item = paneVisible() ? byId(selectedId) : null;
    if ((item?.id ?? null) === (pane?.id ?? null) && paneEl.firstElementChild) return;
    if (item) {
      paneEl.innerHTML = previewHtml(item, true);
      pane = { id: item.id, refreshMeta: bindPreview(paneEl, item) };
    } else {
      paneEl.innerHTML = emptyState('image', 'Select a file to preview');
      pane = null;
    }
  }

  function openPreviewDialog(item) {
    const { modal, close } = openModal({
      title: item.name,
      content: previewHtml(item, false),
      wide: true,
      onClose: () => { if (dialog?.close === close) dialog = null; },
    });
    modal.classList.add('content-preview-modal');
    dialog = { id: item.id, close, refreshMeta: bindPreview(modal, item) };
  }

  function select(id, { open = true } = {}) {
    const item = byId(id);
    if (!item) return;
    selectedId = id;
    tbody.querySelector('tr.selected')?.classList.remove('selected');
    tbody.querySelector('[data-select][aria-current]')?.removeAttribute('aria-current');
    const row = tbody.querySelector(`tr[data-content-row="${CSS.escape(id)}"]`);
    row?.classList.add('selected');
    row?.querySelector('[data-select]')?.setAttribute('aria-current', 'true');
    if (paneVisible()) renderPane();
    else if (open) openPreviewDialog(item);
  }

  async function removeItem(item) {
    if (!item || !await confirmDialog({ title: 'Delete file?', message: item.name })) return;
    try {
      await api.del(`/content/${item.id}`);
      reload();
    } catch (err) {
      toast(err.message);
    }
  }

  tbody?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      openEditModal(byId(editBtn.dataset.edit), reload);
      return;
    }
    const deleteBtn = e.target.closest('[data-delete]');
    if (deleteBtn) {
      removeItem(byId(deleteBtn.dataset.delete));
      return;
    }
    if (e.target.closest('a, button:not([data-select])')) return;
    const row = e.target.closest('[data-content-row]');
    if (row) select(row.dataset.contentRow);
  });

  tbody?.addEventListener('keydown', (e) => {
    const current = e.target.closest('[data-select]');
    if (!current || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    const rows = [...tbody.rows];
    const index = rows.indexOf(current.closest('tr'));
    const target = { ArrowDown: rows[index + 1], ArrowUp: rows[index - 1], Home: rows[0], End: rows.at(-1) }[e.key];
    if (!target) return;
    target.querySelector('[data-select]').focus();
    if (paneVisible()) select(target.dataset.contentRow);
  });

  if (restore?.selectedId && byId(restore.selectedId)) select(restore.selectedId, { open: false });
  if (listEl && restore) listEl.scrollTop = restore.scrollTop;
  if (restore?.focusControl) {
    tbody?.querySelector(`tr[data-content-row="${CSS.escape(restore.focusRow)}"] [${restore.focusControl}]`)?.focus({ preventScroll: true });
  }
  renderPane();

  if (paneEl) {
    let wide = paneVisible();
    const observer = new ResizeObserver(() => {
      if (!root.isConnected) {
        observer.disconnect();
        return;
      }
      const visible = paneVisible();
      if (visible === wide) return;
      wide = visible;
      if (visible) dialog?.close();
      renderPane();
    });
    observer.observe(root);
  }

  ws.on('content:status', ({ id, status }) => {
    const item = byId(id);
    if (!item || !root.isConnected) return;
    item.processingStatus = status;
    const cell = tbody?.querySelector(`tr[data-content-row="${CSS.escape(id)}"] [data-status]`);
    if (cell) cell.innerHTML = statusBadgeHtml(item);
    if (pane?.id === id) pane.refreshMeta();
    if (dialog?.id === id) dialog.refreshMeta();
  });
}

function openUploadModal(onDone) {
  const { modal, close } = openModal({
    title: 'Upload',
    content: `
      <div data-error></div>
      <form id="upload-form">
        <div class="field">
          <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Choose files">
            <input type="file" name="files" accept="video/*,image/*" id="upload-input" multiple hidden />
            <div id="dropzone-prompt">
              <div class="dropzone-icon">${icon('upload', 22)}</div>
              <div>Drop files or browse</div>
              <div class="text-faint" style="font-size:12px">Up to ${MAX_UPLOAD_FILES}</div>
            </div>
            <div id="dropzone-file" class="dropzone-file" hidden>
              <div id="dropzone-filelist" class="dropzone-filelist"></div>
              <button type="button" class="secondary small" id="dropzone-clear">Change</button>
            </div>
          </div>
        </div>
        <div class="field" id="name-field">
          <label for="upload-name">Name</label>
          <input id="upload-name" name="name" autocomplete="off" />
        </div>
        <div class="field" id="progress-field" hidden>
          <div class="progress-bar"><div class="progress-fill" id="progress-fill"></div></div>
          <div class="text-dim" id="progress-label" style="margin-top:8px;font-size:12px"></div>
        </div>
        <div class="modal-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="submit" id="upload-submit">Upload</button>
        </div>
      </form>
    `,
  });

  const dropzone = modal.querySelector('#dropzone');
  const fileInput = modal.querySelector('#upload-input');
  const promptEl = modal.querySelector('#dropzone-prompt');
  const fileEl = modal.querySelector('#dropzone-file');
  const filelistEl = modal.querySelector('#dropzone-filelist');
  const nameField = modal.querySelector('#name-field');
  const progressField = modal.querySelector('#progress-field');
  const progressFill = modal.querySelector('#progress-fill');
  const progressLabel = modal.querySelector('#progress-label');
  const submitBtn = modal.querySelector('#upload-submit');
  const errorBox = modal.querySelector('[data-error]');

  function selectFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    if (files.length > MAX_UPLOAD_FILES) {
      errorBox.innerHTML = errorBanner(`Choose at most ${MAX_UPLOAD_FILES} files at once (selected ${files.length}).`);
      return;
    }
    errorBox.innerHTML = '';

    const transfer = new DataTransfer();
    files.forEach((f) => transfer.items.add(f));
    fileInput.files = transfer.files;

    promptEl.hidden = true;
    fileEl.hidden = false;
    const heading = files.length === 1 ? '1 file' : `${files.length} files`;
    filelistEl.innerHTML = `<div style="margin-bottom:4px;font-weight:600">${heading}</div>`
      + files.map((f) => `<div>${escapeHtml(f.name)} <span class="text-faint">${formatSize(f.size)}</span></div>`).join('');

    nameField.hidden = files.length !== 1;
  }

  dropzone.addEventListener('click', (e) => {
    if (e.target.closest('#dropzone-clear')) return;
    fileInput.click();
  });
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  fileInput.addEventListener('change', () => selectFiles(fileInput.files));

  ['dragover', 'dragenter'].forEach((evt) => dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  }));
  ['dragleave', 'dragend'].forEach((evt) => dropzone.addEventListener(evt, () => dropzone.classList.remove('dragover')));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    selectFiles(e.dataTransfer.files);
  });

  modal.querySelector('#dropzone-clear').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.value = '';
    promptEl.hidden = false;
    fileEl.hidden = true;
    nameField.hidden = false;
  });

  modal.querySelector('#upload-form').addEventListener('submit', (e) => {
    e.preventDefault();
    errorBox.innerHTML = '';
    if (!fileInput.files.length) {
      errorBox.innerHTML = errorBanner('Choose at least one file first');
      return;
    }

    const formData = new FormData(e.target);
    const fileCount = fileInput.files.length;
    submitBtn.disabled = true;
    progressField.hidden = false;
    progressFill.style.width = '0%';
    progressLabel.textContent = `Uploading ${fileCount} file${fileCount > 1 ? 's' : ''}…`;

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/content/upload');
    const token = api.getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.addEventListener('progress', (evt) => {
      if (!evt.lengthComputable) return;
      const pct = Math.round((evt.loaded / evt.total) * 100);
      progressFill.style.width = `${pct}%`;
      progressLabel.textContent = `Uploading ${fileCount} file${fileCount > 1 ? 's' : ''}… ${pct}%`;
    });

    xhr.addEventListener('load', () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch { }
      if (xhr.status >= 200 && xhr.status < 300) {
        close();
        onDone();
      } else {
        submitBtn.disabled = false;
        progressField.hidden = true;
        errorBox.innerHTML = errorBanner(data.error || `Upload failed (${xhr.status})`);
      }
    });

    xhr.addEventListener('error', () => {
      submitBtn.disabled = false;
      progressField.hidden = true;
      errorBox.innerHTML = errorBanner('Network error during upload');
    });

    xhr.send(formData);
  });
}

const REFRESH_HOURS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const RELOAD_UNITS = [{ value: 1, label: 'seconds' }, { value: 60, label: 'minutes' }, { value: 3600, label: 'hours' }];

function splitReload(seconds) {
  if (!seconds) return { amount: '', unit: 60 };
  const unit = [...RELOAD_UNITS].reverse().find((u) => seconds % u.value === 0) ?? RELOAD_UNITS[0];
  return { amount: seconds / unit.value, unit: unit.value };
}

function reloadFieldHtml(seconds) {
  const { amount, unit } = splitReload(seconds);
  return `
    <div class="field">
      <label for="reload-amount">Auto refresh</label>
      <div class="field-row reload-row">
        <input id="reload-amount" name="reloadAmount" type="number" min="1" step="1" inputmode="numeric" value="${amount}" placeholder="Off" />
        <select name="reloadUnit" aria-label="Auto refresh unit">
          ${RELOAD_UNITS.map((u) => `<option value="${u.value}" ${u.value === unit ? 'selected' : ''}>${u.label}</option>`).join('')}
        </select>
      </div>
    </div>
  `;
}

function readReload(form) {
  const amount = Number(form.reloadAmount.value);
  if (!form.reloadAmount.value.trim() || !amount) return null;
  return Math.round(amount * Number(form.reloadUnit.value));
}

function formatReload(seconds) {
  const { amount, unit } = splitReload(seconds);
  return `${amount} ${{ 1: 's', 60: 'min', 3600: 'h' }[unit]}`;
}

function datalensFieldsHtml(settings, editing) {
  const kind = settings?.kind ?? 'dash';
  const hours = settings?.refreshHours ?? 8;
  return `
    <div class="field-row">
      <div class="field">
        <label for="dl-kind">Object</label>
        <select id="dl-kind" name="dlKind">
          <option value="dash" ${kind === 'dash' ? 'selected' : ''}>Dashboard</option>
          <option value="chart" ${kind === 'chart' ? 'selected' : ''}>Chart</option>
        </select>
      </div>
      <div class="field">
        <label for="dl-refresh">Refresh link every</label>
        <select id="dl-refresh" name="dlRefresh">
          ${REFRESH_HOURS.map((h) => `<option value="${h}" ${h === hours ? 'selected' : ''}>${h} h</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="field">
      <label for="dl-embed">Embed ID</label>
      <input id="dl-embed" name="dlEmbedId" value="${escapeHtml(settings?.embedId ?? '')}" required spellcheck="false" />
    </div>
    <div class="field">
      <label for="dl-key">Private key</label>
      <textarea id="dl-key" name="dlKey" class="key-input" rows="5" spellcheck="false" ${editing ? '' : 'required'}
        placeholder="${editing ? 'Leave empty to keep the current key' : '-----BEGIN PRIVATE KEY-----'}"></textarea>
    </div>
    <div class="field">
      <label for="dl-query">Display parameters</label>
      <input id="dl-query" name="dlQuery" value="${escapeHtml(settings?.query ?? '')}" placeholder="_theme=dark&amp;_no_title=1" spellcheck="false" />
    </div>
  `;
}

function datalensPayload(form) {
  return {
    kind: form.dlKind.value,
    embedId: form.dlEmbedId.value.trim(),
    privateKey: form.dlKey.value.trim(),
    query: form.dlQuery.value.trim(),
    refreshHours: Number(form.dlRefresh.value),
  };
}

function setSectionEnabled(section, enabled) {
  section.hidden = !enabled;
  section.querySelectorAll('input, select, textarea').forEach((el) => { el.disabled = !enabled; });
}

function openUrlModal(onDone) {
  const { modal, close } = openModal({
    title: 'Add URL',
    content: `
      <div data-error></div>
      <form id="url-form" autocomplete="off">
        <div class="field">
          <label for="url-type">Type</label>
          <select name="type" id="url-type">
            <option value="website">Website</option>
            <option value="video">Video</option>
            <option value="image">Image</option>
            <option value="datalens">DataLens dashboard</option>
          </select>
        </div>
        <div class="field">
          <label for="url-name">Name</label>
          <input id="url-name" name="name" required autofocus />
        </div>
        <div data-plain>
          <div class="field">
            <label for="url-value">URL</label>
            <input id="url-value" name="url" type="url" required placeholder="https://" />
          </div>
        </div>
        <div data-datalens hidden>${datalensFieldsHtml(null, false)}</div>
        <div data-reload>${reloadFieldHtml(null)}</div>
        <div class="modal-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="submit">Add</button>
        </div>
      </form>
    `,
  });

  const form = modal.querySelector('#url-form');
  const sync = () => {
    const isDatalens = form.type.value === 'datalens';
    setSectionEnabled(form.querySelector('[data-plain]'), !isDatalens);
    setSectionEnabled(form.querySelector('[data-datalens]'), isDatalens);
    setSectionEnabled(form.querySelector('[data-reload]'), isDatalens || form.type.value === 'website');
  };
  form.type.addEventListener('change', sync);
  sync();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = form.name.value.trim();
    const payload = form.type.value === 'datalens'
      ? { name, datalens: datalensPayload(form) }
      : { name, type: form.type.value, url: form.url.value.trim() };
    if (form.type.value === 'datalens' || form.type.value === 'website') payload.reloadSeconds = readReload(form);
    try {
      await api.post('/content/url', payload);
      close();
      onDone();
    } catch (err) {
      modal.querySelector('[data-error]').innerHTML = errorBanner(err.message);
    }
  });
}

function refreshedText(settings) {
  if (settings.lastError) return `Last refresh failed: ${settings.lastError}`;
  if (!settings.refreshedAt) return 'Not refreshed yet';
  return `Link refreshed ${new Date(settings.refreshedAt).toLocaleString()}`;
}

function openEditModal(item, onDone) {
  if (!item) return;
  const settings = item.datalens;
  const editableUrl = item.source === 'url' && !settings;
  const { modal, close } = openModal({
    title: 'Edit',
    content: `
      <div data-error></div>
      <form id="edit-form" autocomplete="off">
        <div class="field">
          <label for="edit-name">Name</label>
          <input id="edit-name" name="name" value="${escapeHtml(item.name)}" required autofocus />
        </div>
        ${editableUrl ? `
        <div class="field">
          <label for="edit-url">URL</label>
          <input id="edit-url" name="url" type="url" value="${escapeHtml(item.url)}" required spellcheck="false" />
        </div>` : ''}
        ${item.type === 'website' ? reloadFieldHtml(item.reloadSeconds) : ''}
        ${settings ? `
        ${datalensFieldsHtml(settings, true)}
        <p class="form-note${settings.lastError ? ' is-error' : ''}">${escapeHtml(refreshedText(settings))}</p>` : ''}
        <div class="modal-actions">
          <button type="button" class="secondary" data-close>Cancel</button>
          <button type="submit">${settings ? 'Save and refresh link' : 'Save'}</button>
        </div>
      </form>
    `,
  });
  const form = modal.querySelector('#edit-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = { name: form.name.value.trim() };
    if (editableUrl) payload.url = form.url.value.trim();
    if (settings) payload.datalens = datalensPayload(form);
    if (item.type === 'website') payload.reloadSeconds = readReload(form);
    try {
      await api.patch(`/content/${item.id}`, payload);
      close();
      onDone();
    } catch (err) {
      modal.querySelector('[data-error]').innerHTML = errorBanner(err.message);
    }
  });
}
