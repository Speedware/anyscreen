const crypto = require('crypto');
const db = require('../db');
const { notifyAllDevices } = require('../ws/deviceNamespace');

const ORIGIN = 'https://datalens.ru';
const SERVICE_MARK = 'YC_DATALENS_EMBEDDING_SERVICE_MARK';
const TOKEN_LIFETIME_S = 10 * 3600;
const CLOCK_SKEW_S = 60;
const CHECK_INTERVAL_MS = 60 * 1000;
const KINDS = ['dash', 'chart'];

class SettingsError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}

const b64url = (value) => Buffer.from(value).toString('base64url');

function readSettings(row) {
  if (!row?.datalens_json) return null;
  try {
    return JSON.parse(row.datalens_json);
  } catch {
    return null;
  }
}

function publicSettings(settings) {
  if (!settings) return null;
  const { kind, embedId, query, refreshHours, refreshedAt, lastError } = settings;
  return { kind, embedId, query, refreshHours, refreshedAt: refreshedAt ?? null, lastError: lastError ?? null };
}

function normalizeSettings(input, previous) {
  if (!input || typeof input !== 'object') throw new SettingsError('DataLens settings are required');
  const kind = input.kind ?? previous?.kind ?? 'dash';
  if (!KINDS.includes(kind)) throw new SettingsError('Object must be a dashboard or a chart');

  const embedId = String(input.embedId ?? previous?.embedId ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(embedId)) throw new SettingsError('Enter the embed ID from the DataLens embed settings');

  const rawKey = typeof input.privateKey === 'string' ? input.privateKey.trim() : '';
  const privateKey = rawKey || previous?.privateKey;
  if (!privateKey) throw new SettingsError('Paste the private key of the DataLens embedding key');
  let key;
  try {
    key = crypto.createPrivateKey(privateKey);
  } catch {
    throw new SettingsError('The private key could not be read; paste the whole key including the BEGIN and END lines');
  }
  if (!['rsa', 'rsa-pss'].includes(key.asymmetricKeyType)) throw new SettingsError('The private key must be an RSA key');

  const rawQuery = String(input.query ?? previous?.query ?? '').trim().replace(/^\?/, '');
  if (rawQuery.length > 2000 || rawQuery.includes('#')) throw new SettingsError('Display parameters must be a query string such as _theme=dark&_no_title=1');
  const query = new URLSearchParams(rawQuery).toString();

  const refreshHours = Number(input.refreshHours ?? previous?.refreshHours ?? 8);
  if (!Number.isInteger(refreshHours) || refreshHours < 1 || refreshHours > 9) {
    throw new SettingsError('The link must be refreshed every 1 to 9 hours');
  }

  return { kind, embedId, privateKey, query, refreshHours };
}

function signToken({ embedId, privateKey }, now = Date.now()) {
  const iat = Math.floor(now / 1000) - CLOCK_SKEW_S;
  const header = b64url(JSON.stringify({ alg: 'PS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ embedId, dlEmbedService: SERVICE_MARK, iat, exp: iat + TOKEN_LIFETIME_S }));
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), {
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  });
  return `${header}.${payload}.${b64url(signature)}`;
}

function buildUrl(settings, now = Date.now()) {
  const query = settings.query ? `?${settings.query}` : '';
  return `${ORIGIN}/embeds/${settings.kind}${query}#dl_embed_token=${signToken(settings, now)}`;
}

function withFreshLink(settings, now = Date.now()) {
  return { url: buildUrl(settings, now), settings: { ...settings, refreshedAt: new Date(now).toISOString(), lastError: null } };
}

function refreshDue(io, now = Date.now()) {
  const rows = db.prepare('SELECT id, name, datalens_json FROM content WHERE datalens_json IS NOT NULL').all();
  const save = db.prepare('UPDATE content SET location = ?, datalens_json = ? WHERE id = ?');
  const saveError = db.prepare('UPDATE content SET datalens_json = ? WHERE id = ?');
  let changed = 0;
  for (const row of rows) {
    const settings = readSettings(row);
    if (!settings) continue;
    const age = now - Date.parse(settings.refreshedAt ?? 0);
    if (Number.isFinite(age) && age >= 0 && age < settings.refreshHours * 3600 * 1000) continue;
    try {
      const fresh = withFreshLink(settings, now);
      save.run(fresh.url, JSON.stringify(fresh.settings), row.id);
      changed += 1;
    } catch (err) {
      if (settings.lastError !== err.message) {
        console.error(`DataLens link refresh failed for "${row.name}": ${err.message}`);
        saveError.run(JSON.stringify({ ...settings, lastError: err.message }), row.id);
      }
    }
  }
  if (changed && io) {
    notifyAllDevices(io);
    io.of('/dashboard').to('org').emit('content:update', {});
  }
  return changed;
}

function start(io) {
  refreshDue(io);
  const timer = setInterval(() => refreshDue(io), CHECK_INTERVAL_MS);
  timer.unref();
  return timer;
}

module.exports = {
  SettingsError,
  readSettings,
  publicSettings,
  normalizeSettings,
  signToken,
  buildUrl,
  withFreshLink,
  refreshDue,
  start,
};
