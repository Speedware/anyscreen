const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const config = require('../config');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { requireDevice } = require('../middleware/deviceAuth');
const { serializeDevice, pushDeviceStatus } = require('../ws/dashboardNamespace');
const { completePairing, pushToDevice, deviceRoom, notifyAllDevices } = require('../ws/deviceNamespace');
const { getPlayableForTarget, resolveActiveTarget, getSchedulesForDevice, disableConflictingSchedules } = require('../services/resolvePlaylist');
const { tick } = require('../services/scheduler');
const pairingRegistry = require('../ws/pairingRegistry');
const previewCache = require('../ws/previewCache');

const router = express.Router();

router.get('/', requireAuth, (req, res) => {
  const devices = db.prepare('SELECT * FROM devices ORDER BY position, created_at').all();
  res.json({ devices: devices.map(serializeDevice) });
});

router.put('/reorder', requireAuth, requireAdmin, (req, res) => {
  const { order } = req.body || {};
  if (!Array.isArray(order) || order.length === 0) return res.status(400).json({ error: 'order must be a non-empty array of device ids' });

  const io = req.app.get('io');
  const update = db.prepare('UPDATE devices SET position = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    order.forEach((id, index) => update.run(index, id));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  io.of('/dashboard').to('org').emit('device:reorder', { order });
  res.json({ ok: true });
});

router.get('/:id', requireAuth, (req, res) => {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'Device not found' });
  res.json({ device: serializeDevice(device) });
});

function nextAutoName() {
  const existing = new Set(db.prepare('SELECT name FROM devices').all().map((d) => d.name));
  let n = 1;
  while (existing.has(`Display ${n}`)) n += 1;
  return `Display ${n}`;
}

router.post('/pair', requireAuth, requireAdmin, (req, res) => {
  const { code } = req.body || {};
  const name = (req.body?.name || '').trim();
  if (!code) return res.status(400).json({ error: 'code is required' });

  const io = req.app.get('io');
  const entry = pairingRegistry.get(code);
  if (!entry) return res.status(404).json({ error: 'Pairing code not found or expired' });

  const id = uuidv4();
  const token = uuidv4();
  const nextPosition = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM devices').get().next;
  db.prepare(`INSERT INTO devices (id, name, kind, token, status, position) VALUES (?, ?, ?, ?, 'offline', ?)`)
    .run(id, name || nextAutoName(), entry.kind, token, nextPosition);

  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  completePairing(io, code, device);
  res.status(201).json({ device: serializeDevice(device) });
});

router.post('/:id/repair', requireAuth, requireAdmin, (req, res) => {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const { code } = req.body || {};
  if (!code) return res.status(400).json({ error: 'code is required' });

  const io = req.app.get('io');
  const entry = pairingRegistry.get(code);
  if (!entry) return res.status(404).json({ error: 'Pairing code not found or expired' });

  const token = uuidv4();
  db.prepare('UPDATE devices SET token = ?, kind = ?, status = ? WHERE id = ?')
    .run(token, entry.kind, 'offline', device.id);

  const updated = db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id);
  completePairing(io, code, updated);
  res.json({ device: serializeDevice(updated) });
});

router.patch('/:id', requireAuth, requireAdmin, (req, res) => {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const { name, rotation, groupId, play, autoscale, muteAudio, dryRun } = req.body || {};
  if (muteAudio !== undefined && typeof muteAudio !== 'boolean') return res.status(400).json({ error: 'muteAudio must be a boolean' });
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'name is required' });
  if (rotation !== undefined && ![0, 90, 180, 270].includes(Number(rotation))) {
    return res.status(400).json({ error: 'rotation must be one of 0, 90, 180, 270' });
  }
  if (groupId && !db.prepare('SELECT 1 FROM device_groups WHERE id = ?').get(groupId)) {
    return res.status(400).json({ error: 'Group not found' });
  }

  let useSchedule = device.use_schedule;
  let playlistId = device.default_playlist_id;
  let contentId = device.default_content_id;
  if (play !== undefined) {
    const match = /^(schedule|playlist|content|none)(?::(.+))?$/.exec(String(play || 'none'));
    if (!match) return res.status(400).json({ error: 'play must be schedule, playlist:<id>, content:<id> or none' });
    const [, kind, id] = match;
    useSchedule = kind === 'schedule' ? 1 : 0;
    playlistId = kind === 'playlist' ? id : null;
    contentId = kind === 'content' ? id : null;
    if (playlistId && !db.prepare('SELECT 1 FROM playlists WHERE id = ?').get(playlistId)) {
      return res.status(400).json({ error: 'Playlist not found' });
    }
    if (contentId && !db.prepare('SELECT 1 FROM content WHERE id = ?').get(contentId)) {
      return res.status(400).json({ error: 'File not found' });
    }
  }

  const groupChanged = groupId !== undefined && (groupId || null) !== device.group_id;
  let disabledSchedules = [];
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE devices SET name = ?, rotation = ?, group_id = ?, use_schedule = ?, default_playlist_id = ?,
                default_content_id = ?, autoscale = ?, mute_audio = ? WHERE id = ?`)
      .run(
        name !== undefined ? String(name).trim() : device.name,
        rotation !== undefined ? Number(rotation) : device.rotation,
        groupId !== undefined ? (groupId || null) : device.group_id,
        useSchedule,
        playlistId,
        contentId,
        autoscale !== undefined ? (autoscale ? 1 : 0) : device.autoscale,
        muteAudio !== undefined ? Number(muteAudio) : device.mute_audio,
        device.id
      );
    if (groupChanged && groupId) disabledSchedules = disableConflictingSchedules(null, [device.id]);
    db.exec(dryRun === true ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  if (dryRun === true) return res.json({ dryRun: true, disabledSchedules });

  const target = resolveActiveTarget(device.id);
  db.prepare('UPDATE devices SET current_playlist_id = ?, current_content_id = ? WHERE id = ?')
    .run(target.playlistId, target.contentId, device.id);

  const io = req.app.get('io');
  if (groupChanged) {
    tick(io);
    notifyAllDevices(io);
  } else {
    pushToDevice(io, device.id, 'playlist:update', target);
  }
  pushDeviceStatus(io, device.id);

  res.json({ device: serializeDevice(db.prepare('SELECT * FROM devices WHERE id = ?').get(device.id)), disabledSchedules });
});

router.delete('/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM devices WHERE id = ?').run(req.params.id);
  previewCache.remove(req.params.id);
  res.status(204).end();
});

router.post('/:id/command', requireAuth, requireAdmin, async (req, res) => {
  const device = db.prepare('SELECT * FROM devices WHERE id = ?').get(req.params.id);
  if (!device) return res.status(404).json({ error: 'Device not found' });

  const { type, payload } = req.body || {};
  const androidOnly = ['delete_download', 'resume_downloads'];
  const universal = ['refresh', 'clear_cache'];
  if (![...androidOnly, ...universal].includes(type)) {
    return res.status(400).json({ error: `type must be one of ${[...androidOnly, ...universal].join(', ')}` });
  }
  if (androidOnly.includes(type) && device.kind !== 'android') {
    return res.status(400).json({ error: 'Download management is only available on Android TV players' });
  }

  if (type === 'delete_download' && (typeof payload?.url !== 'string' || payload.url.length > 4096)) {
    return res.status(400).json({ error: 'A download URL is required' });
  }

  const io = req.app.get('io');
  const connectedSockets = await io.of('/device').in(deviceRoom(device.id)).fetchSockets();
  if (connectedSockets.length === 0) {
    if (device.status === 'online') {
      db.prepare("UPDATE devices SET status = 'offline' WHERE id = ?").run(device.id);
      pushDeviceStatus(io, device.id);
    }
    return res.status(409).json({ error: 'Device is not currently connected' });
  }
  pushToDevice(io, device.id, 'command', { type, payload: payload || {} });
  res.status(202).json({ sent: true });
});

router.get('/me/playlist', requireDevice, (req, res) => {
  const playlist = getPlayableForTarget({
    playlistId: req.device.current_playlist_id,
    contentId: req.device.current_content_id,
  }, req.device.mute_audio);
  res.json({
    playlist,
    useSchedule: !!req.device.use_schedule,
    rotation: req.device.rotation,
    autoscale: !!req.device.autoscale,
  });
});

router.get('/me/schedule-plan', requireDevice, (req, res) => {
  const useSchedule = !!req.device.use_schedule;
  const schedules = !useSchedule ? [] : getSchedulesForDevice(req.device.id).map((s) => {
    let daysOfWeek = [];
    try { daysOfWeek = JSON.parse(s.days_of_week); } catch { }
    return {
      id: s.id,
      daysOfWeek,
      startTime: s.start_time,
      endTime: s.end_time,
      timezone: config.timezone,
      startDate: s.start_date,
      endDate: s.end_date,
      updatedAt: s.updated_at,
      playable: getPlayableForTarget({ playlistId: s.playlist_id, contentId: s.content_id }, req.device.mute_audio),
    };
  });
  const defaultPlayable = useSchedule ? null : getPlayableForTarget({
    playlistId: req.device.default_playlist_id,
    contentId: req.device.default_content_id,
  }, req.device.mute_audio);
  res.json({
    schedules,
    default: defaultPlayable,
    useSchedule,
    rotation: req.device.rotation,
    autoscale: !!req.device.autoscale,
  });
});

module.exports = router;
