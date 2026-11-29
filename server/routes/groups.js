const express = require('express');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { tick } = require('../services/scheduler');
const { disableConflictingSchedules } = require('../services/resolvePlaylist');
const { notifyAllDevices } = require('../ws/deviceNamespace');
const { pushDeviceStatus } = require('../ws/dashboardNamespace');

const router = express.Router();

function serialize(row) {
  const deviceIds = db.prepare('SELECT id FROM devices WHERE group_id = ? ORDER BY position, created_at')
    .all(row.id).map((r) => r.id);
  return { id: row.id, name: row.name, deviceIds };
}

function applyChanges(io, deviceIds = []) {
  tick(io);
  notifyAllDevices(io);
  deviceIds.forEach((id) => pushDeviceStatus(io, id));
}

router.get('/', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM device_groups ORDER BY name COLLATE NOCASE').all();
  res.json({ groups: rows.map(serialize) });
});

router.post('/', requireAuth, requireAdmin, (req, res) => {
  const name = (req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  const id = uuidv4();
  db.prepare('INSERT INTO device_groups (id, name) VALUES (?, ?)').run(id, name);
  res.status(201).json({ group: serialize(db.prepare('SELECT * FROM device_groups WHERE id = ?').get(id)) });
});

router.patch('/:id', requireAuth, requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM device_groups WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Group not found' });

  const { name, deviceIds, dryRun } = req.body || {};
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'name is required' });
  if (deviceIds !== undefined && !Array.isArray(deviceIds)) return res.status(400).json({ error: 'deviceIds must be an array' });

  const before = serialize(row).deviceIds;
  const previousMembers = new Set(before);
  const added = (deviceIds || []).filter((id) => !previousMembers.has(id));
  let disabledSchedules = [];
  db.exec('BEGIN');
  try {
    if (name !== undefined) db.prepare('UPDATE device_groups SET name = ? WHERE id = ?').run(String(name).trim(), row.id);
    if (deviceIds !== undefined) {
      db.prepare('UPDATE devices SET group_id = NULL WHERE group_id = ?').run(row.id);
      const assign = db.prepare('UPDATE devices SET group_id = ? WHERE id = ?');
      deviceIds.forEach((deviceId) => assign.run(row.id, deviceId));
      if (added.length) disabledSchedules = disableConflictingSchedules(null, added);
    }
    db.exec(dryRun === true ? 'ROLLBACK' : 'COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  if (dryRun === true) return res.json({ dryRun: true, disabledSchedules });

  applyChanges(req.app.get('io'), [...new Set([...before, ...(deviceIds || [])])]);
  res.json({ group: serialize(db.prepare('SELECT * FROM device_groups WHERE id = ?').get(row.id)), disabledSchedules });
});

router.delete('/:id', requireAuth, requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM device_groups WHERE id = ?').get(req.params.id);
  if (!row) return res.status(204).end();
  const members = serialize(row).deviceIds;
  db.prepare('DELETE FROM device_groups WHERE id = ?').run(row.id);
  applyChanges(req.app.get('io'), members);
  res.status(204).end();
});

module.exports = router;
