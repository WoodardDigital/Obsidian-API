// Self-hosted server speaking the Obsidian Sync protocol documented in PROTOCOL.md.
// It stores only what clients send: encrypted paths, encrypted hashes and encrypted file
// blobs. It cannot read vault contents for vaults that use their own password.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acceptWebSocket } from './ws.js';
import { deriveKey, keyHash, newSalt } from '../src/crypto.js';

const PIECE_SIZE = 2 * 1024 * 1024;
const LOGIN_FAILED = 'Login failed, please double check your email and password.';
const SIGNIN_WINDOW_MS = 15 * 60 * 1000, SIGNIN_MAX_FAILS = 6;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pwsalt BLOB NOT NULL, pwhash BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS vaults (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, keyhash TEXT NOT NULL, password TEXT, encryption_version INTEGER NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS records (uid INTEGER PRIMARY KEY AUTOINCREMENT, vault_id TEXT NOT NULL, path TEXT NOT NULL, relatedpath TEXT, extension TEXT, hash TEXT, ctime INTEGER, mtime INTEGER, folder INTEGER NOT NULL, deleted INTEGER NOT NULL, size INTEGER NOT NULL, blob_uid INTEGER, device TEXT, user_id INTEGER, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS records_vault_path ON records (vault_id, path, uid);
CREATE INDEX IF NOT EXISTS records_vault_hash ON records (vault_id, hash);
`;

const hashPassword = (password, salt) => crypto.scryptSync(password.normalize('NFKC'), salt, 32);

export function createSyncServer({
  dataDir,
  publicHost = null,          // host[:port] clients should open the websocket on; default: the request's Host header
  perFileMax = 208666624,
  vaultLimit = 10,
  storageLimit = 10 * 1024 * 1024 * 1024,
  log = () => {},
} = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  fs.mkdirSync(path.join(dataDir, 'blobs'), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'sync.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);
  const live = new Map();        // vault id -> Set of connections
  const signinFails = new Map(); // address -> timestamps

  // ---- accounts -------------------------------------------------------------
  function addUser(email, name, password) {
    const salt = crypto.randomBytes(16);
    q('INSERT INTO users (email, name, pwsalt, pwhash) VALUES (?, ?, ?, ?)').run(email, name, salt, hashPassword(password, salt));
  }
  function setPassword(email, password) {
    const salt = crypto.randomBytes(16);
    const r = q('UPDATE users SET pwsalt = ?, pwhash = ? WHERE email = ?').run(salt, hashPassword(password, salt), email);
    if (!r.changes) throw new Error('No such user');
    q('DELETE FROM tokens WHERE user_id = (SELECT id FROM users WHERE email = ?)').run(email);
  }
  const listUsers = () => q('SELECT id, email, name FROM users ORDER BY id').all();
  const userForToken = (token) => (typeof token === 'string' && token
    ? q('SELECT u.id, u.email, u.name FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?').get(token) : undefined);

  // ---- REST -----------------------------------------------------------------
  const apiError = (error) => Object.assign(new Error(error), { api: true });
  const requireUser = (body) => { const u = userForToken(body.token); if (!u) throw apiError('Not logged in'); return u; };
  const requireVault = (user, id) => {
    const v = q('SELECT * FROM vaults WHERE id = ? AND user_id = ?').get(String(id), user.id);
    if (!v) throw apiError('Vault not found');
    return v;
  };
  const vaultOut = (v, host) => {
    const out = { id: v.id, name: v.name, host, salt: v.salt, encryption_version: v.encryption_version, created: v.created };
    if (v.password) out.password = v.password; // managed key: the server holds the password, as Obsidian's does
    return out;
  };

  const routes = {
    '/user/signin': (body, ctx) => {
      const fails = (signinFails.get(ctx.address) || []).filter((t) => Date.now() - t < SIGNIN_WINDOW_MS);
      if (fails.length >= SIGNIN_MAX_FAILS) throw apiError('Server overloaded, please try again later.');
      const u = typeof body.email === 'string' && q('SELECT * FROM users WHERE email = ?').get(body.email);
      const ok = u && typeof body.password === 'string' &&
        crypto.timingSafeEqual(hashPassword(body.password, Buffer.from(u.pwsalt)), Buffer.from(u.pwhash));
      if (!ok) { fails.push(Date.now()); signinFails.set(ctx.address, fails); throw apiError(LOGIN_FAILED); }
      const token = crypto.randomBytes(32).toString('hex');
      q('INSERT INTO tokens (token, user_id, created) VALUES (?, ?, ?)').run(token, u.id, Date.now());
      return { token, email: u.email, name: u.name, license: '' };
    },
    '/user/signout': (body) => { requireUser(body); q('DELETE FROM tokens WHERE token = ?').run(body.token); return {}; },
    '/user/info': (body) => { const u = requireUser(body); return { email: u.email, name: u.name, license: '' }; },
    '/vault/regions': (body) => { requireUser(body); return { regions: [{ value: 'self', name: 'Self-hosted' }] }; },
    '/vault/list': (body, ctx) => {
      const u = requireUser(body);
      const vaults = q('SELECT * FROM vaults WHERE user_id = ? ORDER BY created').all(u.id).map((v) => vaultOut(v, ctx.host));
      return { limit: vaultLimit, vaults, shared: [] };
    },
    '/vault/create': async (body, ctx) => {
      const u = requireUser(body);
      if (typeof body.name !== 'string' || !body.name.trim()) throw apiError('Vault name cannot be empty');
      if (q('SELECT COUNT(*) AS n FROM vaults WHERE user_id = ?').get(u.id).n >= vaultLimit) throw apiError('Vault limit reached');
      const version = body.encryption_version ?? 3;
      if (![0, 2, 3].includes(version)) throw apiError('Encryption version not supported');
      let { salt, keyhash } = body, password = null;
      if (!keyhash) { // managed key: generate the password and salt here
        password = crypto.randomBytes(24).toString('base64url');
        salt = newSalt();
        keyhash = keyHash(await deriveKey(password, salt), salt, version);
      } else if (typeof salt !== 'string' || typeof keyhash !== 'string') throw apiError('Invalid vault parameters');
      const v = { id: crypto.randomBytes(16).toString('hex'), user_id: u.id, name: body.name.trim(), salt, keyhash, password, encryption_version: version, created: Date.now() };
      q('INSERT INTO vaults (id, user_id, name, salt, keyhash, password, encryption_version, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(v.id, v.user_id, v.name, v.salt, v.keyhash, v.password, v.encryption_version, v.created);
      return vaultOut(v, ctx.host);
    },
    '/vault/access': (body) => {
      const v = requireVault(requireUser(body), body.vault_uid);
      if (body.keyhash !== v.keyhash) throw apiError('Invalid encryption key');
      return {};
    },
    '/vault/rename': (body) => {
      const v = requireVault(requireUser(body), body.vault_uid);
      if (typeof body.name !== 'string' || !body.name.trim()) throw apiError('Vault name cannot be empty');
      q('UPDATE vaults SET name = ? WHERE id = ?').run(body.name.trim(), v.id);
      return {};
    },
    '/vault/delete': (body) => {
      const v = requireVault(requireUser(body), body.vault_uid);
      for (const c of live.get(v.id) || []) c.ws.close(1000);
      q('DELETE FROM records WHERE vault_id = ?').run(v.id);
      q('DELETE FROM vaults WHERE id = ?').run(v.id);
      fs.rmSync(path.join(dataDir, 'blobs', v.id), { recursive: true, force: true });
      return {};
    },
  };

  async function onRequest(req, res) {
    const origin = req.headers.origin;
    const cors = origin ? {
      'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin',
    } : {};
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...cors });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };
    if (req.method === 'OPTIONS') return send(204);
    const route = routes[new URL(req.url, 'http://x').pathname];
    if (req.method !== 'POST' || !route) return send(404, { error: 'Not found' });
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 64 * 1024) return send(413, { error: 'Request too large' }); chunks.push(c); }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'Invalid JSON' }); }
    if (!body || typeof body !== 'object') return send(400, { error: 'Invalid JSON' });
    try {
      send(200, await route(body, { host: publicHost || req.headers.host, address: req.socket.remoteAddress }));
    } catch (err) {
      if (err.api) return send(200, { error: err.message }); // errors travel as HTTP 200, like Obsidian's API
      log('error', err);
      send(500, { error: 'Internal error' });
    }
  }

  // ---- websocket ------------------------------------------------------------
  const blobPath = (vaultId, uid) => path.join(dataDir, 'blobs', vaultId, String(uid));
  const pushOut = (r) => ({
    op: 'push', path: r.path, hash: r.hash || '', size: r.size, ctime: r.ctime || 0, mtime: r.mtime || 0,
    folder: !!r.folder, deleted: !!r.deleted, uid: r.uid, device: r.device || '', user: r.user_id,
  });
  const latestPerPath = (vaultId, afterUid = 0) => {
    const m = new Map();
    for (const r of q('SELECT * FROM records WHERE vault_id = ? AND uid > ? ORDER BY uid').all(vaultId, afterUid)) m.set(r.path, r);
    return [...m.values()];
  };
  const maxUid = (vaultId) => q('SELECT MAX(uid) AS m FROM records WHERE vault_id = ?').get(vaultId).m || 0;

  function insertRecord(c, meta, blobUid = null, data = null) {
    const r = q(`INSERT INTO records (vault_id, path, relatedpath, extension, hash, ctime, mtime, folder, deleted, size, blob_uid, device, user_id, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.vault.id, meta.path, meta.relatedpath ?? null, meta.extension ?? '',
      meta.hash ?? '', meta.ctime ?? 0, meta.mtime ?? 0, meta.folder ? 1 : 0, meta.deleted ? 1 : 0, meta.size ?? 0, blobUid, c.device, c.user.id, Date.now());
    const uid = Number(r.lastInsertRowid);
    if (data) {
      fs.mkdirSync(path.join(dataDir, 'blobs', c.vault.id), { recursive: true, mode: 0o700 });
      fs.writeFileSync(blobPath(c.vault.id, uid), data, { mode: 0o600 });
      q('UPDATE records SET blob_uid = ? WHERE uid = ?').run(uid, uid);
    }
    const rec = q('SELECT * FROM records WHERE uid = ?').get(uid);
    for (const other of live.get(c.vault.id) || []) other.ws.sendJson(pushOut(rec));
    return rec;
  }

  const ops = {
    pull(c, m) {
      const r = q('SELECT * FROM records WHERE uid = ? AND vault_id = ?').get(Number(m.uid), c.vault.id);
      if (!r) return c.ws.sendJson({ err: 'File not found' });
      if (r.deleted) return c.ws.sendJson({ deleted: true });
      const data = r.blob_uid ? fs.readFileSync(blobPath(c.vault.id, r.blob_uid)) : Buffer.alloc(0);
      const pieces = Math.ceil(data.length / PIECE_SIZE);
      c.ws.sendJson({ hash: r.hash, size: data.length, pieces });
      for (let i = 0; i < pieces; i++) c.ws.sendBinary(data.subarray(i * PIECE_SIZE, (i + 1) * PIECE_SIZE));
    },
    push(c, m) {
      if (typeof m.path !== 'string' || !m.path) return c.ws.sendJson({ err: 'Invalid path' });
      const meta = {
        path: m.path, relatedpath: typeof m.relatedpath === 'string' ? m.relatedpath : null,
        extension: typeof m.extension === 'string' ? m.extension.slice(0, 32) : '', hash: typeof m.hash === 'string' ? m.hash : '',
        ctime: Number(m.ctime) || 0, mtime: Number(m.mtime) || 0, folder: !!m.folder, deleted: !!m.deleted, size: 0,
      };
      const size = Number(m.size) || 0, pieces = Number(m.pieces) || 0;
      if (meta.folder || meta.deleted || size === 0) { insertRecord(c, meta); return c.ws.sendJson({ res: 'ok' }); }
      if (!Number.isInteger(size) || size < 0 || size > perFileMax) return c.ws.sendJson({ err: 'File too large' });
      if (pieces !== Math.ceil(size / PIECE_SIZE)) return c.ws.sendJson({ err: 'Invalid piece count' });
      const used = q('SELECT COALESCE(SUM(size), 0) AS n FROM records WHERE vault_id = ? AND blob_uid = uid').get(c.vault.id).n;
      meta.size = size;
      // Same content already stored in this vault: take the record, skip the transfer.
      const known = meta.hash && q('SELECT blob_uid FROM records WHERE vault_id = ? AND hash = ? AND size = ? AND blob_uid IS NOT NULL LIMIT 1').get(c.vault.id, meta.hash, size);
      if (known) { insertRecord(c, meta, known.blob_uid); return c.ws.sendJson({ res: 'ok' }); }
      if (used + size > storageLimit) return c.ws.sendJson({ err: 'Vault storage limit reached' });
      c.pending = { meta, left: pieces, size, got: 0, chunks: [] };
      c.ws.sendJson({ res: 'next' });
    },
    deleted(c) {
      c.ws.sendJson({ items: latestPerPath(c.vault.id).filter((r) => r.deleted).map((r) => ({ uid: r.uid, path: r.path, size: r.size, ts: r.ts, device: r.device, folder: !!r.folder, deleted: true })) });
    },
    history(c, m) {
      const last = Number(m.last) || Number.MAX_SAFE_INTEGER;
      const rows = q('SELECT * FROM records WHERE vault_id = ? AND path = ? AND uid < ? ORDER BY uid DESC LIMIT 51').all(c.vault.id, String(m.path), last);
      c.ws.sendJson({
        items: rows.slice(0, 50).map((r) => ({ uid: r.uid, path: r.path, relatedpath: r.relatedpath, size: r.size, ts: r.ts, device: r.device, folder: !!r.folder, deleted: !!r.deleted })),
        more: rows.length > 50,
      });
    },
    restore(c, m) {
      const r = q('SELECT * FROM records WHERE uid = ? AND vault_id = ?').get(Number(m.uid), c.vault.id);
      if (!r || r.deleted) return c.ws.sendJson({ err: 'File not found' });
      insertRecord(c, { ...r, folder: !!r.folder, deleted: false }, r.blob_uid);
      c.ws.sendJson({ res: 'ok' });
    },
    size(c) {
      const n = q('SELECT COALESCE(SUM(size), 0) AS n FROM records WHERE vault_id = ? AND blob_uid = uid').get(c.vault.id).n;
      c.ws.sendJson({ res: 'ok', size: n, limit: storageLimit, vault_size: n });
    },
    usernames(c) { c.ws.sendJson({ [c.user.id]: c.user.name }); },
    purge(c) { c.ws.sendJson({ err: 'Not supported by this server' }); },
  };

  function onUpgrade(req, socket) {
    const c = { ws: null, user: null, vault: null, device: '', pending: null };
    c.ws = acceptWebSocket(req, socket, {
      onText(text) {
        let m;
        try { m = JSON.parse(text); } catch { return c.ws.close(1007); }
        if (m.op === 'ping') return c.ws.sendJson({ op: 'pong' });
        if (!c.vault) {
          if (m.op !== 'init') return c.ws.sendJson({ res: 'err', msg: 'Not initialized' });
          const user = userForToken(m.token);
          const vault = user && q('SELECT * FROM vaults WHERE id = ? AND user_id = ?').get(String(m.id), user.id);
          if (!user) return c.ws.sendJson({ res: 'err', msg: 'Not logged in' });
          if (!vault) return c.ws.sendJson({ res: 'err', msg: 'Vault not found' });
          if (m.keyhash !== vault.keyhash || m.encryption_version !== vault.encryption_version) return c.ws.sendJson({ res: 'err', msg: 'Invalid encryption key' });
          Object.assign(c, { user, vault, device: typeof m.device === 'string' ? m.device.slice(0, 100) : '' });
          c.ws.sendJson({ res: 'ok', perFileMax, userId: user.id });
          const version = Number(m.version) || 0;
          for (const r of latestPerPath(vault.id, version)) if (!(m.initial && r.deleted)) c.ws.sendJson(pushOut(r));
          c.ws.sendJson({ op: 'ready', version: Math.max(version, maxUid(vault.id)) });
          if (!live.has(vault.id)) live.set(vault.id, new Set());
          live.get(vault.id).add(c);
          return;
        }
        if (c.pending) { c.pending = null; return c.ws.sendJson({ err: 'Upload interrupted' }); }
        const op = Object.hasOwn(ops, m.op) && ops[m.op];
        if (!op) return c.ws.sendJson({ err: 'Unknown operation' });
        op(c, m);
      },
      onBinary(data) {
        const p = c.pending;
        if (!p) return c.ws.sendJson({ err: 'Unexpected data' });
        p.chunks.push(data); p.got += data.length;
        if (p.got > p.size) { c.pending = null; return c.ws.sendJson({ err: 'Too much data' }); }
        if (--p.left > 0) return c.ws.sendJson({ op: 'next' });
        c.pending = null;
        if (p.got !== p.size) return c.ws.sendJson({ err: 'Size mismatch' });
        c.ws.sendJson({ op: 'ok' });
        insertRecord(c, p.meta, null, Buffer.concat(p.chunks));
      },
      onError: (err) => log('error', err),
      onClose() { if (c.vault) live.get(c.vault.id)?.delete(c); },
    });
  }

  const server = http.createServer((req, res) => { onRequest(req, res).catch((err) => { log('error', err); try { res.destroy(); } catch {} }); });
  server.on('upgrade', onUpgrade);

  return {
    server, addUser, setPassword, listUsers,
    listen: (port = 0, host = '127.0.0.1') => new Promise((resolve) => server.listen(port, host, () => resolve(server.address()))),
    close: () => new Promise((resolve) => {
      for (const set of live.values()) for (const c of set) c.ws.close(1001);
      server.closeAllConnections?.();
      server.close(() => { db.close(); resolve(); });
    }),
  };
}
