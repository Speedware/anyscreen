import { api } from '../api.js';
import { escapeHtml } from '../utils.js';
import { icon } from '../icons.js';
import { confirmDialog, promptDialog, toast, emptyState } from '../ui.js';
import { openPicker, targetChipsHtml, watchChips } from '../picker.js';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sameIds = (a, b) => a.length === b.length && a.every((id) => b.includes(id));

function tileHtml(group, members, automations, isAdmin) {
  const name = escapeHtml(group.name);
  return `
    <article class="card group-tile" data-group="${escapeHtml(group.id)}">
      <div class="group-tile-head">
        <span class="group-tile-icon">${icon('layers', 18)}</span>
        <div class="group-tile-title">
          ${isAdmin
            ? `<input class="group-name" data-rename value="${name}" aria-label="Group name" autocomplete="off" spellcheck="false" />`
            : `<h2 class="group-name">${name}</h2>`}
          <div class="group-counts">${plural(members.length, 'display')} · ${plural(automations, 'automation')}</div>
        </div>
        ${isAdmin ? `<button type="button" class="icon-btn sm danger-icon" data-delete title="Delete group" aria-label="Delete group ${name}">${icon('trash', 16)}</button>` : ''}
      </div>
      ${members.length
        ? `<div class="target-chips group-members" data-chips>${targetChipsHtml(members.map((d) => ({ name: d.name, kind: 'display' })))}</div>`
        : '<div class="group-members group-empty">No displays yet</div>'}
      ${isAdmin ? `
      <div class="group-tile-foot">
        <button type="button" class="secondary small" data-members>${icon(members.length ? 'pencil' : 'plus', 15)}<span>${members.length ? 'Edit displays' : 'Add displays'}</span></button>
      </div>` : ''}
    </article>
  `;
}

export async function renderGroups(root, { focusGroup } = {}) {
  const [{ groups }, { devices }, { schedules }] = await Promise.all([
    api.get('/groups'),
    api.get('/devices'),
    api.get('/schedules'),
  ]);
  if (!root.isConnected) return;
  const isAdmin = api.getUser()?.role === 'admin';
  const groupNames = new Map(groups.map((g) => [g.id, g.name]));
  const membersOf = (group) => devices.filter((d) => d.groupId === group.id);
  const automationCount = (groupId) => schedules.filter((s) => s.groupIds.includes(groupId)).length;
  const rerender = (options) => renderGroups(root, options).catch((err) => {
    if (root.isConnected) toast(err.message);
  });

  root.innerHTML = `
    <div class="page-header">
      <div class="page-title"><h1>Groups</h1></div>
      ${isAdmin ? `<div class="page-actions"><button type="button" id="create-group">${icon('plus', 18)}<span class="btn-label">Create group</span></button></div>` : ''}
    </div>
    ${groups.length === 0 ? `<div class="card">${emptyState('layers', 'No groups')}</div>` : `
    <div class="groups-grid">
      ${groups.map((g) => tileHtml(g, membersOf(g), automationCount(g.id), isAdmin)).join('')}
    </div>`}
  `;

  root.querySelectorAll('[data-chips]').forEach(watchChips);

  root.querySelector('#create-group')?.addEventListener('click', async () => {
    const name = await promptDialog({ title: 'Create group' });
    if (!name || !root.isConnected) return;
    try {
      const { group } = await api.post('/groups', { name });
      if (root.isConnected) rerender({ focusGroup: group.id });
    } catch (err) {
      toast(err.message);
    }
  });

  root.querySelectorAll('[data-group]').forEach((tile) => {
    const group = groups.find((g) => g.id === tile.dataset.group);
    const input = tile.querySelector('[data-rename]');
    if (!input) return;
    let savedName = group.name;
    let renameTimer = null;

    const rename = async () => {
      clearTimeout(renameTimer);
      const name = input.value.trim();
      if (!name || name === savedName) return;
      try {
        await api.patch(`/groups/${group.id}`, { name });
        savedName = name;
        group.name = name;
      } catch (err) {
        toast(err.message);
      }
    };

    input.addEventListener('input', () => {
      clearTimeout(renameTimer);
      renameTimer = setTimeout(rename, 600);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') input.blur();
      if (e.key === 'Escape') {
        clearTimeout(renameTimer);
        input.value = savedName;
        input.blur();
      }
    });
    input.addEventListener('blur', () => {
      if (!input.value.trim()) input.value = savedName;
      rename();
    });

    tile.querySelector('[data-members]').addEventListener('click', async () => {
      const current = membersOf(group).map((d) => d.id);
      const picked = await openPicker({
        title: `Displays in ${group.name}`,
        searchLabel: 'Search displays',
        emptyText: 'No displays yet',
        sections: [{
          key: 'devices',
          label: 'Displays',
          items: devices.map((d) => {
            const other = d.groupId && d.groupId !== group.id ? groupNames.get(d.groupId) : '';
            return { id: d.id, name: d.name, meta: other, checkedMeta: other ? `Moves from ${other}` : '' };
          }),
        }],
        selected: { devices: current },
      });
      if (!picked || !root.isConnected || sameIds(picked.devices, current)) return;
      const deviceIds = picked.devices;
      try {
        const { disabledSchedules = [] } = await api.patch(`/groups/${group.id}`, { deviceIds, dryRun: true });
        if (!root.isConnected) return;
        if (disabledSchedules.length && !await confirmDialog({
          title: 'Turn off overlapping automations?',
          message: 'With these displays in the group, these automations would overlap with newer ones. Saving turns them off.',
          items: disabledSchedules.map((s) => s.name),
          confirmLabel: 'Turn off and save',
          danger: false,
        })) return;
        if (!root.isConnected) return;
        await api.patch(`/groups/${group.id}`, { deviceIds });
      } catch (err) {
        toast(err.message);
        return;
      }
      if (root.isConnected) rerender({ focusGroup: group.id });
    });

    tile.querySelector('[data-delete]').addEventListener('click', async () => {
      if (!await confirmDialog({ title: 'Delete group?', message: savedName })) return;
      try {
        await api.del(`/groups/${group.id}`);
        if (root.isConnected) rerender();
      } catch (err) {
        toast(err.message);
      }
    });
  });

  if (focusGroup) {
    const target = root.querySelector(`[data-group="${CSS.escape(focusGroup)}"] [data-members]`);
    target?.focus({ preventScroll: true });
    target?.closest('.group-tile').scrollIntoView({ block: 'nearest' });
  }
}
