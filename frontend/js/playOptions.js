import { escapeHtml } from './utils.js';

const CONTENT_GROUPS = [
  { type: 'video', label: 'Videos' },
  { type: 'image', label: 'Images' },
  { type: 'website', label: 'Websites' },
];

export function playOptionsHtml(playlists, content, current, { includeSchedule = false, includeNothing = false } = {}) {
  const option = (value, label) => `<option value="${value}" ${current === value ? 'selected' : ''}>${escapeHtml(label)}</option>`;
  return [
    includeSchedule ? option('schedule', 'Scheduled automation') : '',
    playlists.length ? `<optgroup label="Playlists">${playlists.map((p) => option(`playlist:${p.id}`, p.name)).join('')}</optgroup>` : '',
    ...CONTENT_GROUPS.map(({ type, label }) => {
      const items = content.filter((c) => c.type === type);
      return items.length ? `<optgroup label="${label}">${items.map((c) => option(`content:${c.id}`, c.name)).join('')}</optgroup>` : '';
    }),
    includeNothing ? option('none', 'Nothing') : '',
  ].join('');
}
