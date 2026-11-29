const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const config = require('../config');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { tick } = require('../services/scheduler');
const { isDate, hasShow } = require('../services/scheduleWindow');
const { disableConflictingSchedules } = require('../services/resolvePlaylist');
const { notifyAllDevices } = require('../ws/deviceNamespace');

const router = express.Router();

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function serialize(row) {
  const deviceIds = db.prepare('SELECT device_id FROM schedule_devices WHERE schedule_id = ?')
    .all(row.id).map((r) => r.device_id);
  const groupIds = db.prepare('SELECT group_id FROM schedule_groups WHERE schedule_id = ?')
    .all(row.id).map((r) => r.group_id);
  let days = [];
  try { days = JSON.parse(row.days_of_week); } catch { }
  return {
    id: row.id,
    name: row.name,
    playlistId: row.playlist_id,
    contentId: row.content_id,
    daysOfWeek: days,
    startTime: row.start_time,
    endTime: row.end_time,
    startDate: row.start_date,
    endDate: row.end_date,
    enabled: !!row.enabled,
    deviceIds,
    groupIds,
  };
}

function validate(body) {
  const { name, playlistId, contentId, daysOfWeek, startTime, endTime, startDate, endDate, deviceIds, groupIds } = body || {};
  if (!name) return 'name is required';
  if (!!playlistId === !!contentId) return 'choose a playlist or a file';
  if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0 || daysOfWeek.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) {
    return 'choose at least one day';
  }
  if (!TIME_RE.test(startTime) || !TIME_RE.test(endTime)) return 'startTime/endTime must be HH:MM (24h)';
  if (startTime >= endTime) return 'End time must be later than start time';
  if ((startDate != null || endDate != null) && (!isDate(startDate) || !isDate(endDate) || startDate > endDate)) {
    return 'Choose a valid date range';
  }
  if (startDate != null && !hasShow({
    days_of_week: JSON.stringify(daysOfWeek), start_time: startTime, end_time: endTime, start_date: startDate, end_date: endDate,
  })) {
    return 'No show fits into the chosen dates and week days';
  }
  if (!Array.isArray(deviceIds) || !Array.isArray(groupIds)) return 'deviceIds and groupIds must be arrays';
  if (deviceIds.length === 0 && groupIds.length === 0) return 'choose at least one group or display';
  return null;
}

function saveTargets(scheduleId, deviceIds, groupIds) {
  db.prepare('DELETE FROM schedule_devices WHERE schedule_id = ?').run(scheduleId);
  db.prepare('DELETE FROM schedule_groups WHERE schedule_id = ?').run(scheduleId);
  const linkDevice = db.prepare('INSERT INTO schedule_devices (schedule_id, device_id) VALUES (?, ?)');
  deviceIds.forEach((deviceId) => linkDevice.run(scheduleId, deviceId));
  const linkGroup = db.prepare('INSERT INTO schedule_groups (schedule_id, group_id) VALUES (?, ?)');
  groupIds.forEach((groupId) => linkGroup.run(scheduleId, groupId));
}

function applyChanges(io) {
  tick(io);
  notifyAllDevices(io);
}

router.get('/', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM schedules ORDER BY created_at').all();
  res.json({ schedules: rows.map(serialize) });
});

router.get('/:id', requireAuth, (req, res) => {
  const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Schedule not found' });
  res.json({ schedule: serialize(row) });
});

router.post('/', requireAuth, requireAdmin, (req, res) => {
  const { dryRun, ...fields } = req.body || {};
  const body = { deviceIds: [], groupIds: [], ...fields };
  const error = validate(body);
  if (error) return res.status(400).json({ error });
  const { name, playlistId, contentId, daysOfWeek, startTime, endTime, startDate, endDate, enabled, deviceIds, groupIds } = body;

  const id = uuidv4();
  let disabledSchedules = [];
  db.exec('BEGIN');
  try {
    db.prepare(`INSERT INTO schedules (id, name, playlist_id, content_id, days_of_week, start_time,
                end_time, start_date, end_date, timezone, enabled, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))`)
      .run(id, name, playlistId || null, contentId || null, JSON.stringify(daysOfWeek), startTime, endTime,
        startDate ?? null, endDate ?? null, config.timezone, enabled === false ? 0 : 1);
    saveTargets(id, deviceIds, groupIds);
    if (enabled !== false) disabledSchedules = disableConflictingSchedules(id);
    db.exec(dryRun === true ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  if (dryRun === true) return res.json({ dryRun: true, disabledSchedules });
  applyChanges(req.app.get('io'));
  res.status(201).json({ schedule: serialize(db.prepare('SELECT * FROM schedules WHERE id = ?').get(id)), disabledSchedules });
});

router.patch('/:id', requireAuth, requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Schedule not found' });

  const { dryRun, ...changes } = req.body || {};
  const merged = { ...serialize(row), ...changes };
  const error = validate(merged);
  if (error) return res.status(400).json({ error });

  let disabledSchedules = [];
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE schedules SET name = ?, playlist_id = ?, content_id = ?, days_of_week = ?,
                start_time = ?, end_time = ?, start_date = ?, end_date = ?, timezone = ?, enabled = ?,
                updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?`)
      .run(merged.name, merged.playlistId || null, merged.contentId || null, JSON.stringify(merged.daysOfWeek),
        merged.startTime, merged.endTime, merged.startDate ?? null, merged.endDate ?? null, config.timezone, merged.enabled ? 1 : 0, row.id);
    saveTargets(row.id, merged.deviceIds, merged.groupIds);
    if (merged.enabled) disabledSchedules = disableConflictingSchedules(row.id);
    db.exec(dryRun === true ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  if (dryRun === true) return res.json({ dryRun: true, disabledSchedules });
  applyChanges(req.app.get('io'));
  res.json({ schedule: serialize(db.prepare('SELECT * FROM schedules WHERE id = ?').get(row.id)), disabledSchedules });
});

router.delete('/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM schedules WHERE id = ?').run(req.params.id);
  applyChanges(req.app.get('io'));
  res.status(204).end();
});

module.exports = router;
