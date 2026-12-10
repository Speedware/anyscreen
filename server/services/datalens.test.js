const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anyscreen-datalens-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
const db = require('../db');
const datalens = require('./datalens');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString());

test('builds a signed PS256 embed link that DataLens accepts', () => {
  const settings = datalens.normalizeSettings({ kind: 'dash', embedId: 'ieez7abc', privateKey, query: '?_theme=dark&_no_title=1' });
  const now = Date.UTC(2026, 11, 10, 9, 0, 0);
  const url = new URL(datalens.buildUrl(settings, now));
  assert.equal(url.origin + url.pathname, 'https://datalens.ru/embeds/dash');
  assert.equal(url.search, '?_theme=dark&_no_title=1');
  assert.ok(url.hash.startsWith('#dl_embed_token='));

  const [header, payload, signature] = url.hash.slice('#dl_embed_token='.length).split('.');
  assert.deepEqual(decode(header), { alg: 'PS256', typ: 'JWT' });
  const claims = decode(payload);
  assert.equal(claims.embedId, 'ieez7abc');
  assert.equal(claims.dlEmbedService, 'YC_DATALENS_EMBEDDING_SERVICE_MARK');
  assert.equal(claims.exp - claims.iat, 36000);
  assert.ok(claims.iat <= now / 1000 && claims.exp > now / 1000 + 9.9 * 3600);
  assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${payload}`), {
    key: publicKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }, Buffer.from(signature, 'base64url')));
});

test('validates settings and keeps the stored key when none is given', () => {
  assert.throws(() => datalens.normalizeSettings({ embedId: 'x', privateKey: 'nope' }), /private key/);
  assert.throws(() => datalens.normalizeSettings({ embedId: 'bad id', privateKey }), /embed ID/);
  assert.throws(() => datalens.normalizeSettings({ embedId: 'x', privateKey, refreshHours: 10 }), /1 to 9 hours/);
  assert.throws(() => datalens.normalizeSettings({ embedId: 'x', privateKey, query: 'a=1#b' }), /query string/);
  const previous = datalens.normalizeSettings({ kind: 'chart', embedId: 'x', privateKey });
  const next = datalens.normalizeSettings({ embedId: 'y', privateKey: '' }, previous);
  assert.equal(next.privateKey, privateKey.trim());
  assert.equal(next.kind, 'chart');
  assert.equal(next.refreshHours, 8);
  assert.equal(datalens.publicSettings(next).privateKey, undefined);
});

test('refreshes only links that are due', () => {
  const settings = datalens.normalizeSettings({ embedId: 'due', privateKey, refreshHours: 8 });
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const insert = db.prepare(`INSERT INTO content (id, name, type, source, location, datalens_json)
                             VALUES (?, ?, 'website', 'url', 'old', ?)`);
  insert.run('old', 'Old', JSON.stringify({ ...settings, refreshedAt: new Date(now - 8 * 3600 * 1000).toISOString() }));
  insert.run('fresh', 'Fresh', JSON.stringify({ ...settings, refreshedAt: new Date(now - 3600 * 1000).toISOString() }));
  assert.equal(datalens.refreshDue(null, now), 1);
  const row = (id) => db.prepare('SELECT location, datalens_json FROM content WHERE id = ?').get(id);
  assert.match(row('old').location, /^https:\/\/datalens\.ru\/embeds\/dash#dl_embed_token=/);
  assert.equal(JSON.parse(row('old').datalens_json).refreshedAt, new Date(now).toISOString());
  assert.equal(row('fresh').location, 'old');
  assert.equal(datalens.refreshDue(null, now + 60 * 1000), 0);
});
