import { api } from '../api.js';
import { navigate, refreshPage } from '../app.js';
import { escapeHtml } from '../utils.js';
import { icon, typeIcon } from '../icons.js';
import { makeSortable } from '../sortable.js';
import { confirmDialog, promptDialog, toast, emptyState } from '../ui.js';
import { playOptionsHtml } from '../playOptions.js';

export async function renderPlaylists(root, playlistId) {
  const isAdmin = api.getUser()?.role === 'admin';
  if (playlistId) return renderEditor(root, playlistId, isAdmin);

  const { playlists } = await api.get('/playlists');
  if (!root.isConnected) return;
  root.innerHTML = `
    <div class="page-header">
      <div class="page-title"><h1>Playlists</h1></div>
      ${isAdmin ? `<div class="page-actions"><button type="button" id="create-playlist">${icon('plus', 18)}<span class="btn-label">Create playlist</span></button></div>` : ''}
    </div>
    ${playlists.length === 0 ? `<div class="card">${emptyState('playlist', 'No playlists')}</div>` : `
    <div class="card flush">
      <div class="table-wrap">
        <table>
          <thead><tr><th>Name</th><th class="num">Items</th>${isAdmin ? '<th></th>' : ''}</tr></thead>
          <tbody>
            ${playlists.map((p) => `
              <tr class="clickable-row" data-playlist-row="${p.id}">
                <td><div class="cell-main"><span class="type-icon">${icon('playlist', 16)}</span><a class="name row-link" href="#/playlists/${encodeURIComponent(p.id)}">${escapeHtml(p.name)}</a></div></td>
                <td class="num text-dim">${p.items.length}</td>
                ${isAdmin ? `<td class="actions-cell"><div class="row-actions">
                  <button type="button" class="icon-btn sm danger-icon" data-delete="${p.id}" title="Delete" aria-label="Delete ${escapeHtml(p.name)}">${icon('trash', 16)}</button>
                </div></td>` : ''}
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>`}
  `;

  document.getElementById('create-playlist')?.addEventListener('click', async () => {
    const name = await promptDialog({ title: 'Create playlist' });
    if (!name) return;
    try {
      const { playlist } = await api.post('/playlists', { name });
      navigate(`/playlists/${playlist.id}`);
    } catch (err) {
      toast(err.message);
    }
  });

  root.querySelectorAll('[data-playlist-row]').forEach((row) =>
    row.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      navigate(`/playlists/${row.dataset.playlistRow}`);
    }));

  root.querySelectorAll('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.closest('tr').querySelector('.name').textContent;
      if (!await confirmDialog({ title: 'Delete playlist?', message: name })) return;
      try {
        await api.del(`/playlists/${btn.dataset.delete}`);
        renderPlaylists(root);
      } catch (err) {
        toast(err.message);
      }
    }));
}

const defaultDuration = (type) => (type === 'website' ? 30 : 10);

function itemHtml(item, isAdmin) {
  const disabled = isAdmin ? '' : 'disabled';
  return `
    <li class="pl-item" data-id="${escapeHtml(item.contentId)}" data-label="${escapeHtml(item.name)}">
      ${typeIcon(item.type, 16)}
      <span class="pl-name">${escapeHtml(item.name)}</span>
      ${item.type === 'video'
        ? '<span class="pl-meta">Full length</span>'
        : `<label class="pl-duration"><input type="number" min="1" data-duration value="${item.durationOverride}" aria-label="Duration of ${escapeHtml(item.name)}, seconds" ${disabled} /><span>sec</span></label>`}
      ${isAdmin ? `
        <button type="button" class="icon-btn sm danger-icon" data-remove title="Remove" aria-label="Remove ${escapeHtml(item.name)}">${icon('trash', 16)}</button>
        <button type="button" class="drag-handle" title="Drag to reorder" aria-label="Reorder ${escapeHtml(item.name)}">${icon('grip', 18)}</button>
      ` : ''}
    </li>
  `;
}

async function renderEditor(root, playlistId, isAdmin) {
  const [{ playlist }, { content }] = await Promise.all([
    api.get(`/playlists/${playlistId}`),
    api.get('/content'),
  ]);
  if (!root.isConnected) return;

  let items = playlist.items.map((item) => ({
    contentId: item.contentId,
    name: item.name,
    type: item.type,
    durationOverride: item.type === 'video' ? null : item.durationSeconds ?? defaultDuration(item.type),
  }));

  root.innerHTML = `
    <div class="page-header">
      <div class="page-title">
        <a href="#/playlists" class="back-btn" aria-label="Back to playlists" title="Back">${icon('chevronLeft', 20)}</a>
        <h1>${escapeHtml(playlist.name)}</h1>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Items<span class="count" id="items-count">${items.length}</span></h2></div>
      <div id="items-empty"></div>
      <ul class="pl-list" id="items-list">${items.map((item) => itemHtml(item, isAdmin)).join('')}</ul>
    </div>

    ${isAdmin ? `
    <div class="card">
      <div class="card-head"><h2>Add content</h2></div>
      <div id="add-content"></div>
    </div>` : ''}
  `;

  const list = root.querySelector('#items-list');
  const addContent = root.querySelector('#add-content');
  let queued = null;
  let saving = false;

  const syncCount = () => {
    root.querySelector('#items-count').textContent = items.length;
    root.querySelector('#items-empty').innerHTML = items.length === 0 ? emptyState('playlist', 'No items') : '';
  };

  const renderPicker = () => {
    if (!addContent) return;
    const available = content.filter((c) => !items.some((i) => i.contentId === c.id));
    const previous = addContent.querySelector('select')?.value;
    addContent.innerHTML = available.length === 0 ? '<div class="text-faint">Nothing to add</div>' : `
      <div class="add-row">
        <select id="content-picker" aria-label="Content">${playOptionsHtml([], available, previous ?? '')}</select>
        <button type="button" id="add-item">${icon('plus', 18)}<span class="btn-label">Add</span></button>
      </div>`;
  };

  const save = async () => {
    queued = items.map(({ contentId, durationOverride }) => ({ contentId, durationOverride }));
    if (saving) return;
    saving = true;
    while (queued) {
      const body = queued;
      queued = null;
      try {
        await api.put(`/playlists/${playlistId}/items`, { items: body });
      } catch (err) {
        if (queued || !root.isConnected) continue;
        toast(err.message);
        refreshPage();
      }
    }
    saving = false;
  };

  syncCount();
  renderPicker();

  const sortable = isAdmin ? makeSortable(list, {
    items: '.pl-item',
    handle: '.drag-handle',
    axis: 'y',
    onSort: (ids) => {
      items = ids.map((id) => items.find((i) => i.contentId === id)).filter(Boolean);
      save();
    },
  }) : null;

  list.addEventListener('change', (e) => {
    if (!e.target.matches('[data-duration]')) return;
    const item = items.find((i) => i.contentId === e.target.closest('.pl-item').dataset.id);
    const seconds = Math.round(Number(e.target.value));
    item.durationOverride = seconds >= 1 ? seconds : defaultDuration(item.type);
    e.target.value = item.durationOverride;
    save();
  });

  list.addEventListener('click', (e) => {
    const remove = e.target.closest('[data-remove]');
    if (!remove) return;
    const li = remove.closest('.pl-item');
    items = items.filter((i) => i.contentId !== li.dataset.id);
    sortable.animate(() => li.remove());
    syncCount();
    renderPicker();
    save();
  });

  addContent?.addEventListener('click', (e) => {
    if (!e.target.closest('#add-item')) return;
    const [, contentId] = (addContent.querySelector('#content-picker').value || '').split(':');
    const selected = content.find((c) => c.id === contentId);
    if (!selected || items.some((i) => i.contentId === contentId)) return;
    const item = {
      contentId,
      name: selected.name,
      type: selected.type,
      durationOverride: selected.type === 'video' ? null : defaultDuration(selected.type),
    };
    items.push(item);
    list.insertAdjacentHTML('beforeend', itemHtml(item, isAdmin));
    syncCount();
    renderPicker();
    save();
  });
}
