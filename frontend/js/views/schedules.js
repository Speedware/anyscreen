import { api } from '../api.js';
import { escapeHtml, formatDays } from '../utils.js';
import { icon } from '../icons.js';
import { openModal, confirmDialog, toast, emptyState, errorBanner } from '../ui.js';
import { playOptionsHtml } from '../playOptions.js';
import { openPicker, targetChipsHtml, watchChips } from '../picker.js';

const DAY_OPTIONS = [
  { label: 'Monday', value: 1 },
  { label: 'Tuesday', value: 2 },
  { label: 'Wednesday', value: 3 },
  { label: 'Thursday', value: 4 },
  { label: 'Friday', value: 5 },
  { label: 'Saturday', value: 6 },
  { label: 'Sunday', value: 0 },
];

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function formatPeriod({ startDate, endDate }) {
  if (!startDate || !endDate) return 'Always';
  const [y1, m1, d1] = startDate.split('-');
  const [y2, m2, d2] = endDate.split('-');
  return y1 === y2 ? `${d1}.${m1} – ${d2}.${m2}.${y2}` : `${d1}.${m1}.${y1} – ${d2}.${m2}.${y2}`;
}

function targetItems(groupIds, deviceIds, { groups, devices }) {
  return [
    ...groups.filter((g) => groupIds.includes(g.id)).map((g) => ({ name: g.name, kind: 'group' })),
    ...devices.filter((d) => deviceIds.includes(d.id)).map((d) => ({ name: d.name, kind: 'display' })),
  ];
}

export async function renderSchedules(root) {
  const route = location.hash;
  const isCurrentPage = () => root.isConnected && location.hash === route;
  const [{ schedules }, { playlists }, { content }, { devices }, { groups }] = await Promise.all([
    api.get('/schedules'),
    api.get('/playlists'),
    api.get('/content'),
    api.get('/devices'),
    api.get('/groups'),
  ]);
  if (!isCurrentPage()) return;

  const isAdmin = api.getUser()?.role === 'admin';
  const data = { playlists, content, devices, groups };
  const targetName = (s) => {
    if (s.playlistId) return playlists.find((p) => p.id === s.playlistId)?.name ?? '—';
    return content.find((c) => c.id === s.contentId)?.name ?? '—';
  };
  const audience = (s) => {
    const items = targetItems(s.groupIds, s.deviceIds, data);
    return items.length ? `<div class="target-chips">${targetChipsHtml(items, { limit: 3 })}</div>` : '<span class="text-faint">—</span>';
  };

  root.innerHTML = `
    <div class="page-header">
      <div class="page-title"><h1>Schedules</h1></div>
      ${isAdmin ? `<div class="page-actions"><button type="button" id="create-schedule" aria-label="Create schedule">${icon('plus', 18)}<span class="btn-label">Create schedule</span></button></div>` : ''}
    </div>
    ${schedules.length === 0 ? `<div class="card">${emptyState('calendar', 'No schedules')}</div>` : `
    <div class="card flush">
      <div class="table-wrap">
        <table class="schedules-table">
          <thead><tr><th>Name</th><th>Play</th><th>Period</th><th>Week</th><th>Time</th><th>Groups / Displays</th><th>Status</th>${isAdmin ? '<th></th>' : ''}</tr></thead>
          <tbody>
            ${schedules.map((s) => `
              <tr class="${isAdmin ? 'clickable-row' : ''}" data-edit="${s.id}">
                <td><div class="cell-main"><span class="type-icon">${icon('calendar', 16)}</span><span class="name">${escapeHtml(s.name)}</span></div></td>
                <td class="text-dim nowrap">${escapeHtml(targetName(s))}</td>
                <td class="text-dim nowrap">${escapeHtml(formatPeriod(s))}</td>
                <td class="text-dim nowrap">${formatDays(s.daysOfWeek)}</td>
                <td class="nowrap">${s.startTime}–${s.endTime}</td>
                <td class="schedule-targets-cell">${audience(s)}</td>
                <td><span class="badge${s.enabled ? ' online' : ''}">${s.enabled ? 'Enabled' : 'Disabled'}</span></td>
                ${isAdmin ? `<td class="actions-cell"><div class="row-actions">
                  <button type="button" class="icon-btn sm" data-edit-btn title="Edit" aria-label="Edit ${escapeHtml(s.name)}">${icon('pencil', 16)}</button>
                  <button type="button" class="icon-btn sm danger-icon" data-delete="${s.id}" title="Delete" aria-label="Delete ${escapeHtml(s.name)}">${icon('trash', 16)}</button>
                </div></td>` : ''}
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>`}
  `;

  const refresh = async () => {
    if (!isCurrentPage()) return;
    try {
      await renderSchedules(root);
    } catch (err) {
      if (isCurrentPage()) toast(`Could not refresh schedules: ${err.message}`);
    }
  };

  root.querySelector('#create-schedule')?.addEventListener('click', () => openForm(null, data, refresh));

  if (isAdmin) {
    root.querySelectorAll('tr[data-edit]').forEach((row) =>
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-delete]')) return;
        openForm(schedules.find((s) => s.id === row.dataset.edit), data, refresh);
      }));
  }

  root.querySelectorAll('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const schedule = schedules.find((s) => s.id === btn.dataset.delete);
      if (!await confirmDialog({ title: 'Delete schedule?', message: schedule?.name ?? '' })) return;
      try {
        await api.del(`/schedules/${btn.dataset.delete}`);
        await refresh();
      } catch (err) {
        toast(err.message);
      }
    }));
}

function openForm(schedule, { playlists, content, devices, groups }, refresh) {
  const isEdit = !!schedule;
  const selectedDays = new Set(schedule?.daysOfWeek ?? DAY_OPTIONS.map(({ value }) => value));
  const hasDateRange = !!(schedule?.startDate && schedule?.endDate);
  const current = schedule?.playlistId ? `playlist:${schedule.playlistId}` : schedule?.contentId ? `content:${schedule.contentId}` : '';
  const targets = {
    groups: (schedule?.groupIds ?? []).filter((id) => groups.some((g) => g.id === id)),
    devices: (schedule?.deviceIds ?? []).filter((id) => devices.some((d) => d.id === id)),
  };
  let closed = false;

  const { modal, close } = openModal({
    title: isEdit ? 'Edit schedule' : 'Create schedule',
    content: `
      <form id="schedule-form" autocomplete="off">
        <div data-error role="alert" tabindex="-1"></div>
        <div class="schedule-field-grid schedule-primary-fields">
          <div class="field">
            <label for="schedule-name">Name</label>
            <input id="schedule-name" name="name" value="${escapeHtml(schedule?.name ?? '')}" required autofocus />
          </div>
          <div class="field">
            <label for="schedule-play">Play</label>
            <select id="schedule-play" name="play" required>
              <option value="" disabled ${current ? '' : 'selected'}>Choose…</option>
              ${playOptionsHtml(playlists, content, current)}
            </select>
          </div>
        </div>
        <fieldset class="field schedule-fieldset">
          <legend class="field-label">Week</legend>
          <div class="chip-group schedule-days">
            ${DAY_OPTIONS.map(({ label, value }) => `
              <label class="chip-toggle">
                <input type="checkbox" name="day" value="${value}" aria-label="${label}" ${selectedDays.has(value) ? 'checked' : ''} />
                <span>${label.slice(0, 3)}</span>
              </label>
            `).join('')}
          </div>
        </fieldset>
        <div class="schedule-field-grid schedule-timing">
          <div class="field schedule-period">
            <label for="schedule-period">Period</label>
            <select id="schedule-period" name="period">
              <option value="always">Always</option>
              <option value="date-range" ${hasDateRange ? 'selected' : ''}>Date range</option>
            </select>
          </div>
          <div class="field">
            <label for="schedule-start">Start time</label>
            <input id="schedule-start" name="startTime" type="time" value="${escapeHtml(schedule?.startTime ?? '09:00')}" required />
          </div>
          <div class="field">
            <label for="schedule-end">End time</label>
            <input id="schedule-end" name="endTime" type="time" value="${escapeHtml(schedule?.endTime ?? '21:00')}" required />
          </div>
        </div>
        <fieldset class="schedule-fieldset schedule-field-grid" data-date-range ${hasDateRange ? '' : 'hidden disabled'}>
          <legend class="sr-only">Date range</legend>
          <div class="field">
            <label for="schedule-start-date">Start date</label>
            <input id="schedule-start-date" name="startDate" type="date" max="9999-12-31" value="${escapeHtml(schedule?.startDate ?? '')}" required />
          </div>
          <div class="field">
            <label for="schedule-end-date">End date</label>
            <input id="schedule-end-date" name="endDate" type="date" max="9999-12-31" min="${escapeHtml(schedule?.startDate ?? '')}" value="${escapeHtml(schedule?.endDate ?? '')}" required />
          </div>
        </fieldset>
        <div class="field">
          <span class="field-label" id="schedule-targets-label">Groups / Displays</span>
          <button type="button" class="target-field" id="schedule-targets" aria-haspopup="dialog" aria-labelledby="schedule-targets-label schedule-targets-summary">
            <span class="target-chips" data-chips></span>
            <span class="target-placeholder" data-placeholder>Choose groups or displays</span>
            <span class="target-action" data-action></span>
          </button>
          <span class="sr-only" id="schedule-targets-summary" data-summary></span>
        </div>
        <div class="schedule-footer">
          <div class="toggle-row">
            <span class="toggle-label" id="schedule-enabled-label">Enabled</span>
            <label class="switch">
              <input type="checkbox" name="enabled" aria-labelledby="schedule-enabled-label" ${schedule?.enabled !== false ? 'checked' : ''} />
              <span class="switch-track"><span class="switch-thumb"></span></span>
            </label>
          </div>
          <div class="modal-actions">
            <button type="button" class="secondary" data-close>Cancel</button>
            <button type="submit">${isEdit ? 'Save' : 'Create'}</button>
          </div>
        </div>
      </form>
    `,
    onClose: () => { closed = true; },
  });

  modal.classList.add('schedule-modal');
  const form = modal.querySelector('#schedule-form');
  const { period, startDate, endDate } = form.elements;
  const dateRange = form.querySelector('[data-date-range]');
  const submit = form.querySelector('button[type=submit]');
  const error = form.querySelector('[data-error]');
  const field = form.querySelector('#schedule-targets');
  const chips = field.querySelector('[data-chips]');
  const placeholder = field.querySelector('[data-placeholder]');
  const action = field.querySelector('[data-action]');
  const summary = form.querySelector('[data-summary]');
  const groupNames = new Map(groups.map((g) => [g.id, g.name]));

  const showError = (message) => {
    error.innerHTML = errorBanner(message);
    error.focus();
  };

  const renderTargets = () => {
    const items = targetItems(targets.groups, targets.devices, { groups, devices });
    const counts = [
      targets.groups.length ? plural(targets.groups.length, 'group') : '',
      targets.devices.length ? plural(targets.devices.length, 'display') : '',
    ].filter(Boolean);
    chips.innerHTML = targetChipsHtml(items);
    chips.hidden = !items.length;
    placeholder.hidden = !!items.length;
    action.innerHTML = items.length ? `${icon('pencil', 14)}<span>Edit</span>` : `${icon('plus', 14)}<span>Choose</span>`;
    summary.textContent = counts.length ? `${counts.join(', ')} selected` : 'None selected';
    watchChips(chips);
  };

  period.addEventListener('change', () => {
    dateRange.hidden = dateRange.disabled = period.value !== 'date-range';
  });
  startDate.addEventListener('input', () => { endDate.min = startDate.value; });

  field.addEventListener('click', async () => {
    const picked = await openPicker({
      title: 'Groups and displays',
      searchLabel: 'Search groups or displays',
      emptyText: 'No groups or displays yet',
      sections: [
        { key: 'groups', label: 'Groups', items: groups.map((g) => ({ id: g.id, name: g.name, meta: plural(g.deviceIds.length, 'display') })) },
        { key: 'devices', label: 'Displays', items: devices.map((d) => ({ id: d.id, name: d.name, meta: groupNames.get(d.groupId) ?? '' })) },
      ],
      selected: targets,
    });
    if (!picked || closed) return;
    targets.groups = picked.groups;
    targets.devices = picked.devices;
    renderTargets();
    if (targets.groups.length || targets.devices.length) error.replaceChildren();
  });

  renderTargets();

  const send = (body) => (isEdit ? api.patch(`/schedules/${schedule.id}`, body) : api.post('/schedules', body));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    const fields = new FormData(form);
    const [kind, id] = fields.get('play').split(':');
    const payload = {
      name: fields.get('name'),
      playlistId: kind === 'playlist' ? id : null,
      contentId: kind === 'content' ? id : null,
      daysOfWeek: fields.getAll('day').map(Number),
      startTime: fields.get('startTime'),
      endTime: fields.get('endTime'),
      startDate: fields.get('startDate'),
      endDate: fields.get('endDate'),
      groupIds: [...targets.groups],
      deviceIds: [...targets.devices],
      enabled: fields.has('enabled'),
    };
    if (!payload.daysOfWeek.length) return showError('Choose at least one day.');
    if (payload.startTime >= payload.endTime) return showError('End time must be later than start time. Use 23:59 for the end of the day.');
    if (!payload.groupIds.length && !payload.deviceIds.length) return showError('Choose at least one group or display.');

    error.replaceChildren();
    submit.disabled = true;
    try {
      const { disabledSchedules = [] } = await send({ ...payload, dryRun: true });
      if (closed) return;
      if (disabledSchedules.length) {
        submit.disabled = false;
        const confirmed = await confirmDialog({
          title: 'Turn off overlapping automations?',
          message: 'These automations play on the same displays at the same time. Saving turns them off.',
          items: disabledSchedules.map((s) => s.name),
          confirmLabel: 'Turn off and save',
          danger: false,
        });
        if (closed) return;
        if (!confirmed) {
          if (!modal.contains(document.activeElement)) submit.focus({ preventScroll: true });
          return;
        }
        submit.disabled = true;
      }
      await send(payload);
    } catch (err) {
      submit.disabled = false;
      if (!closed) showError(err.message);
      return;
    }
    close();
    await refresh();
  });
}
