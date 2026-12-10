const db = require('../db');
const config = require('../config');

const { isActive, localClock, overlaps } = require('./scheduleWindow');

function getSchedulesForDevice(deviceId) {
  return db.prepare(`
    SELECT s.* FROM schedules s
    WHERE s.enabled = 1 AND (
      s.id IN (SELECT schedule_id FROM schedule_devices WHERE device_id = ?)
      OR s.id IN (
        SELECT sg.schedule_id FROM schedule_groups sg
        JOIN devices d ON d.group_id = sg.group_id
        WHERE d.id = ?
      )
    )
    ORDER BY s.updated_at DESC, s.rowid DESC
  `).all(deviceId, deviceId);
}

function disableConflictingSchedules(preferredId, affectedDevices) {
  const schedules = db.prepare(`SELECT * FROM schedules WHERE enabled = 1
    ORDER BY (id = ?) DESC, updated_at DESC, rowid DESC`).all(preferredId ?? null);
  const targets = new Map(schedules.map((s) => [s.id, new Set()]));
  const links = db.prepare(`
    SELECT schedule_id, 'display:' || device_id AS target FROM schedule_devices
    UNION ALL SELECT sg.schedule_id, 'display:' || d.id FROM schedule_groups sg JOIN devices d ON d.group_id = sg.group_id
    UNION ALL SELECT schedule_id, 'group:' || group_id FROM schedule_groups
  `).all();
  const affected = affectedDevices && new Set(affectedDevices.map((id) => `display:${id}`));
  for (const { schedule_id, target } of links) {
    if (!affected || affected.has(target)) targets.get(schedule_id)?.add(target);
  }

  const disable = db.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?');
  const winners = [];
  const disabled = [];
  for (const candidate of schedules) {
    const conflicts = winners.some((winner) => [...targets.get(candidate.id)].some((target) => targets.get(winner.id).has(target))
      && overlaps(winner, candidate));
    if (conflicts) {
      disable.run(candidate.id);
      disabled.push({ id: candidate.id, name: candidate.name });
    } else if (!preferredId || candidate.id === preferredId) {
      winners.push(candidate);
    }
  }
  return disabled;
}

function findActiveSchedule(deviceId, now = new Date()) {
  const clock = localClock(now, config.timezone);
  return getSchedulesForDevice(deviceId).find((schedule) => isActive(schedule, clock)) ?? null;
}

function resolveActiveTarget(deviceId, now = new Date()) {
  const device = db.prepare('SELECT default_playlist_id, default_content_id, use_schedule FROM devices WHERE id = ?').get(deviceId);
  if (!device) return { playlistId: null, contentId: null };
  if (!device.use_schedule) return { playlistId: device.default_playlist_id, contentId: device.default_content_id };
  const schedule = findActiveSchedule(deviceId, now);
  if (!schedule) return { playlistId: null, contentId: null };
  return { playlistId: schedule.playlist_id, contentId: schedule.content_id };
}

function getContentAsPlayable(contentId) {
  if (!contentId) return null;
  const c = db.prepare('SELECT * FROM content WHERE id = ?').get(contentId);
  if (!c) return null;
  return {
    id: null,
    name: c.name,
    items: [{
      itemId: c.id,
      contentId: c.id,
      name: c.name,
      type: c.type,
      url: c.source === 'upload' ? `/uploads/content/${c.location}` : c.location,
      durationSeconds: c.duration_seconds ?? null,
      reloadSeconds: c.type === 'website' ? c.reload_seconds ?? null : null,
    }],
  };
}

function getPlayableForTarget(target, muteAudio) {
  const playable = target.playlistId ? getPlaylistWithItems(target.playlistId) : getContentAsPlayable(target.contentId);
  if (!playable) return null;
  return { ...playable, items: playable.items.map((item) => ({ ...item, muted: item.type === 'video' && !!muteAudio })) };
}

function getPlaylistWithItems(playlistId) {
  if (!playlistId) return null;
  const playlist = db.prepare('SELECT * FROM playlists WHERE id = ?').get(playlistId);
  if (!playlist) return null;
  const items = db.prepare(`
    SELECT pi.id AS item_id, pi.position, pi.duration_override,
           c.id AS content_id, c.name, c.type, c.source, c.location, c.duration_seconds, c.reload_seconds
    FROM playlist_items pi
    JOIN content c ON c.id = pi.content_id
    WHERE pi.playlist_id = ?
    ORDER BY pi.position ASC
  `).all(playlistId);
  return {
    id: playlist.id,
    name: playlist.name,
    items: items.map((i) => ({
      itemId: i.item_id,
      contentId: i.content_id,
      name: i.name,
      type: i.type,
      url: i.source === 'upload' ? `/uploads/content/${i.location}` : i.location,
      durationSeconds: i.duration_override ?? i.duration_seconds ?? null,
      reloadSeconds: i.type === 'website' ? i.reload_seconds ?? null : null,
    })),
  };
}

module.exports = {
  getSchedulesForDevice,
  disableConflictingSchedules,
  findActiveSchedule,
  resolveActiveTarget,
  getPlaylistWithItems,
  getContentAsPlayable,
  getPlayableForTarget,
};
