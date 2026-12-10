const express = require('express');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { upload, contentDir, thumbnailDir } = require('../middleware/upload');
const { notifyAllDevices } = require('../ws/deviceNamespace');
const { processUpload } = require('../services/videoProcessing');
const { tick } = require('../services/scheduler');
const datalens = require('../services/datalens');

const router = express.Router();

function serialize(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    source: row.source,
    url: row.source === 'upload' ? `/uploads/content/${row.location}` : row.location,
    durationSeconds: row.duration_seconds,
    thumbnailUrl: row.thumbnail_path ? `/uploads/thumbnails/${row.thumbnail_path}` : null,
    processingStatus: row.processing_status,
    datalens: datalens.publicSettings(datalens.readSettings(row)),
    reloadSeconds: row.type === 'website' ? row.reload_seconds ?? null : null,
    createdAt: row.created_at,
  };
}

const MIN_RELOAD_SECONDS = 10;
const MAX_RELOAD_SECONDS = 7 * 24 * 3600;

function parseReloadSeconds(value) {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < MIN_RELOAD_SECONDS || seconds > MAX_RELOAD_SECONDS) {
    const error = new Error('Auto refresh must be between 10 seconds and 7 days');
    error.statusCode = 400;
    throw error;
  }
  return seconds;
}

function isWebUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

router.get('/', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM content ORDER BY created_at DESC').all();
  res.json({ content: rows.map(serialize) });
});

router.post('/upload', requireAuth, requireAdmin, upload.array('files', 15), (req, res) => {
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'At least one file is required' });
  const { name } = req.body || {};
  const useCustomName = req.files.length === 1 && name;
  const io = req.app.get('io');

  const created = req.files.map((file) => {
    const type = file.mimetype.startsWith('video/') ? 'video' : 'image';
    const id = uuidv4();
    db.prepare(`INSERT INTO content (id, name, type, source, location, duration_seconds, processing_status)
                VALUES (?, ?, ?, 'upload', ?, NULL, ?)`)
      .run(id, useCustomName ? name : file.originalname, type, file.filename,
        type === 'video' ? 'processing' : 'ready');

    if (type === 'video') processUpload(io, id, path.join(contentDir, file.filename));
    return serialize(db.prepare('SELECT * FROM content WHERE id = ?').get(id));
  });

  res.status(201).json({ content: created });
});

router.post('/url', requireAuth, requireAdmin, (req, res) => {
  const { name, type, url } = req.body || {};
  const id = uuidv4();
  const reloadSeconds = parseReloadSeconds(req.body?.reloadSeconds);
  if (req.body?.datalens) {
    if (!name) return res.status(400).json({ error: 'name is required' });
    const fresh = datalens.withFreshLink(datalens.normalizeSettings(req.body.datalens));
    db.prepare(`INSERT INTO content (id, name, type, source, location, duration_seconds, datalens_json, reload_seconds)
                VALUES (?, ?, 'website', 'url', ?, NULL, ?, ?)`)
      .run(id, name, fresh.url, JSON.stringify(fresh.settings), reloadSeconds);
    return res.status(201).json({ content: serialize(db.prepare('SELECT * FROM content WHERE id = ?').get(id)) });
  }
  if (!name || !type || !url) return res.status(400).json({ error: 'name, type and url are required' });
  if (!['video', 'image', 'website'].includes(type)) {
    return res.status(400).json({ error: 'type must be video, image, or website' });
  }
  if (!isWebUrl(url)) return res.status(400).json({ error: 'Enter a link that starts with http:// or https://' });

  db.prepare(`INSERT INTO content (id, name, type, source, location, duration_seconds, reload_seconds)
              VALUES (?, ?, ?, 'url', ?, NULL, ?)`)
    .run(id, name, type, url, type === 'website' ? reloadSeconds : null);

  res.status(201).json({ content: serialize(db.prepare('SELECT * FROM content WHERE id = ?').get(id)) });
});

router.patch('/:id', requireAuth, requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM content WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Content not found' });

  const { name, durationSeconds, url } = req.body || {};
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'name is required' });
  const current = datalens.readSettings(row);
  const reloadSeconds = req.body?.reloadSeconds !== undefined && row.type === 'website'
    ? parseReloadSeconds(req.body.reloadSeconds)
    : row.reload_seconds;
  let location = row.location;
  let datalensJson = row.datalens_json;
  if (current && (req.body?.datalens || req.body?.refreshLink === true)) {
    const fresh = datalens.withFreshLink(datalens.normalizeSettings(req.body.datalens ?? {}, current));
    location = fresh.url;
    datalensJson = JSON.stringify(fresh.settings);
  } else if (url !== undefined) {
    if (row.source !== 'url' || current) return res.status(400).json({ error: 'The link of this item cannot be changed' });
    if (!isWebUrl(url)) return res.status(400).json({ error: 'Enter a link that starts with http:// or https://' });
    location = url;
  }

  db.prepare('UPDATE content SET name = ?, duration_seconds = ?, location = ?, datalens_json = ?, reload_seconds = ? WHERE id = ?').run(
    name !== undefined ? String(name).trim() : row.name,
    durationSeconds !== undefined ? durationSeconds : row.duration_seconds,
    location,
    datalensJson,
    reloadSeconds,
    row.id
  );

  notifyAllDevices(req.app.get('io'));

  res.json({ content: serialize(db.prepare('SELECT * FROM content WHERE id = ?').get(row.id)) });
});

router.delete('/:id', requireAuth, requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM content WHERE id = ?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Content not found' });

  db.prepare('DELETE FROM content WHERE id = ?').run(row.id);

  if (row.source === 'upload') {
    const filePath = path.join(contentDir, row.location);
    fs.rm(filePath, { force: true }, () => {});
  }
  if (row.thumbnail_path) {
    fs.rm(path.join(thumbnailDir, row.thumbnail_path), { force: true }, () => {});
  }
  tick(req.app.get('io'));
  notifyAllDevices(req.app.get('io'));
  res.status(204).end();
});

module.exports = router;
