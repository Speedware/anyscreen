const { v4: uuidv4 } = require('uuid');
const db = require('../db');
const pairingRegistry = require('./pairingRegistry');
const previewCache = require('./previewCache');
const { pushDeviceStatus } = require('./dashboardNamespace');

const MAX_PREVIEW_BYTES = 300 * 1024;
const MAX_PREVIEW_URL_LENGTH = 2048;
const MAX_PREVIEW_TEXT_LENGTH = 300;
const MAX_PREVIEW_SIDE = 16384;
const PREVIEW_DATA_URL = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

function isPreviewImageUrl(url) {
  if (url.startsWith('data:')) return url.length <= MAX_PREVIEW_BYTES && PREVIEW_DATA_URL.test(url);
  if (url.length > MAX_PREVIEW_URL_LENGTH) return false;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

function isPreviewSide(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_PREVIEW_SIDE;
}

function parsePreview(data) {
  if (!data || typeof data !== 'object') return undefined;
  if (data.none === true) return null;
  if (data.idle === true) {
    const message = data.message ?? '';
    if (typeof message !== 'string' || message.length > MAX_PREVIEW_TEXT_LENGTH) return undefined;
    return { type: 'idle', message };
  }
  if (typeof data.site === 'string') {
    if (!data.site || data.site.length > MAX_PREVIEW_TEXT_LENGTH) return undefined;
    return { type: 'site', domain: data.site };
  }
  if (typeof data.url !== 'string' || !isPreviewImageUrl(data.url)) return undefined;
  const hasSize = data.width !== undefined || data.height !== undefined;
  if (hasSize && !(isPreviewSide(data.width) && isPreviewSide(data.height))) return undefined;
  return { type: 'image', url: data.url, width: hasSize ? data.width : null, height: hasSize ? data.height : null };
}

function deviceRoom(deviceId) {
  return `device:${deviceId}`;
}

function getClientIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  const raw = forwarded ? String(forwarded).split(',')[0].trim() : socket.handshake.address;
  if (!raw) return null;
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

function pushToDevice(io, deviceId, event, payload) {
  io.of('/device').to(deviceRoom(deviceId)).emit(event, payload);
}

function notifyAllDevices(io) {
  const devices = db.prepare('SELECT id FROM devices').all();
  for (const device of devices) pushToDevice(io, device.id, 'playlist:update', {});
}

function setup(io) {
  const nsp = io.of('/device');

  nsp.on('connection', (socket) => {
    const { deviceId, token, kind } = socket.handshake.auth || {};

    if (deviceId && token) {
      const device = db.prepare('SELECT * FROM devices WHERE id = ? AND token = ?').get(deviceId, token);
      if (!device) {
        socket.emit('auth:error', { error: 'Unknown device or revoked token' });
        socket.disconnect(true);
        return;
      }
      socket.data.deviceId = device.id;
      socket.join(deviceRoom(device.id));
      db.prepare("UPDATE devices SET status = 'online', last_seen_at = datetime('now'), ip_address = ? WHERE id = ?")
        .run(getClientIp(socket), device.id);
      pushDeviceStatus(io, device.id);
      socket.emit('authenticated', { deviceId: device.id });
      return;
    }

    const { code, expiresAt } = pairingRegistry.register(socket.id, kind === 'android' ? 'android' : 'web');
    socket.data.pairingCode = code;
    socket.emit('pair:code', { code, expiresAt });

    socket.on('pair:check', () => {
      const entry = pairingRegistry.get(socket.data.pairingCode);
      if (!entry) socket.emit('pair:expired');
    });
  });

  nsp.on('connection', (socket) => {
    socket.on('heartbeat', (data = {}) => {
      const deviceId = socket.data.deviceId;
      if (!deviceId) return;
      const telemetry = JSON.stringify(data.telemetry || {});
      const isPlaying = data.playing === false ? 0 : 1;
      db.prepare(`UPDATE devices SET status = 'online', last_seen_at = datetime('now'),
                  current_item_name = ?, current_item_type = ?, telemetry_json = ?, is_playing = ?,
                  ip_address = ? WHERE id = ?`)
        .run(typeof data.itemName === 'string' ? data.itemName.slice(0, 300) : null,
          ['video', 'image', 'website'].includes(data.itemType) ? data.itemType : null,
          telemetry, isPlaying, getClientIp(socket), deviceId);
      pushDeviceStatus(io, deviceId);
    });

    socket.on('preview', (data) => {
      const deviceId = socket.data.deviceId;
      if (!deviceId) return;
      const preview = parsePreview(data);
      if (preview === undefined) return;
      if (preview) previewCache.set(deviceId, preview);
      else previewCache.remove(deviceId);
      io.of('/dashboard').to('org').emit('device:preview', { deviceId, preview });
    });

    socket.on('command:ack', (data = {}) => {
      const deviceId = socket.data.deviceId;
      if (!deviceId) return;
      io.of('/dashboard').to('org').emit('command:result', { deviceId, ...data });
    });

    socket.on('disconnect', () => {
      if (socket.data.pairingCode) pairingRegistry.removeBySocketId(socket.id);
      const deviceId = socket.data.deviceId;
      if (!deviceId) return;
      setTimeout(async () => {
        const stillConnected = await nsp.in(deviceRoom(deviceId)).fetchSockets();
        if (stillConnected.length > 0) return;
        db.prepare("UPDATE devices SET status = 'offline' WHERE id = ?").run(deviceId);
        pushDeviceStatus(io, deviceId);
      }, 1000);
    });
  });
}

function completePairing(io, code, device) {
  const entry = pairingRegistry.get(code);
  if (!entry) return false;
  io.of('/device').to(entry.socketId).emit('pair:success', { deviceId: device.id, token: device.token });
  pairingRegistry.remove(code);
  return true;
}

module.exports = { setup, pushToDevice, deviceRoom, completePairing, notifyAllDevices };
