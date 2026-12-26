// Obsidian Sync websocket client. BO class @3623300 in app.js (1.16.2).
import path from 'node:path';
import { sha256Hex } from './crypto.js';

const PING_CHECK_MS = 20_000;   // W7e
const PING_AFTER_MS = 10_000;   // U7e
const DEAD_AFTER_MS = 120_000;  // D0e
const REQUEST_TIMEOUT_MS = 60_000;
const PIECE_SIZE = 2 * 1024 * 1024;

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/**
 * Vault host -> websocket URL.
 *
 * Obsidian's own vault hosts (*.obsidian.md) always use wss. Any other host is refused unless
 * `server` (the self-hosted API base URL you signed in to) is given and the vault host has the
 * same hostname; the scheme then follows that URL (http -> ws, https -> wss). This keeps an
 * account token from being sent to a host nobody chose.
 */
export function hostToUrl(host, { allowLocal = false, server = null } = {}) {
  const probe = new URL('wss://' + host);
  if (probe.hostname.endsWith('.obsidian.md')) return probe;
  if (server) {
    const api = new URL(server);
    if (probe.hostname === api.hostname) return new URL((api.protocol === 'http:' ? 'ws://' : 'wss://') + host);
  }
  const local = host.startsWith('127.0.0.1') || host.startsWith('localhost');
  if (local && allowLocal) return new URL('ws://' + host);
  throw new Error('Unable to connect to server.');
}

export class SyncConnection {
  /**
   * @param {object} provider from createProvider()
   * @param {object} [opts]
   * @param {string} [opts.origin] Origin header for the websocket handshake (unverified whether needed)
   * @param {string} [opts.server] self-hosted API base URL; permits vault hosts on that hostname
   * @param {boolean} [opts.allowLocal] permit ws://127.0.0.1 hosts, for tests
   */
  constructor(provider, { origin, allowLocal = false, server = null } = {}) {
    this.provider = provider;
    this.origin = origin;
    this.allowLocal = allowLocal;
    this.server = server;
    this.socket = null;
    this.chain = Promise.resolve();
    this.dataQueue = [];
    this.responsePromise = null;
    this.dataPromise = null;
    this.perFileMax = 199 * 1024 * 1024;
    this.userId = -1;
    this.lastMessageTs = 0;
    this.onPush = () => {};
    this.onReady = () => {};
    this.onDisconnect = null;
  }

  get connected() { return !!this.socket && this.socket.readyState === WebSocket.OPEN; }

  /**
   * @param {object} p
   * @param {string} p.host vault host from /vault/list
   * @param {string} p.token account token
   * @param {string} p.vaultId
   * @param {number} [p.version] uid of the last record already seen; 0 for none
   * @param {boolean} [p.initial] true on a first sync: server sends the current file set
   * @param {string} [p.device] device name shown in the vault's history
   * @param {(record:object)=>void} [p.onPush] called for every server push, path and hash decrypted
   * @param {(version:number)=>void} [p.onReady] called when the server has sent everything newer than `version`
   */
  connect({ host, token, vaultId, version = 0, initial = true, device = 'sync-client', onPush, onReady }) {
    if (this.socket) return Promise.resolve();
    if (onPush) this.onPush = onPush;
    if (onReady) this.onReady = onReady;
    const url = hostToUrl(host, { allowLocal: this.allowLocal, server: this.server });
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; this.disconnect(); reject(err); } };
      const ws = this.socket = this.origin
        ? new WebSocket(url, { headers: { Origin: this.origin } })
        : new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const timer = setTimeout(() => {
        if (ws.readyState === WebSocket.CONNECTING) fail(new Error('Unable to connect to server.'));
      }, DEAD_AFTER_MS);
      ws.onclose = (ev) => { clearTimeout(timer); fail(new Error('Disconnected. Code: ' + ev.code)); };
      ws.onerror = () => { clearTimeout(timer); fail(new Error('The connection to the server has encountered an error.')); };
      ws.onopen = () => {
        clearTimeout(timer);
        this.lastMessageTs = Date.now();
        this.heartbeat = setInterval(() => {
          const idle = Date.now() - this.lastMessageTs;
          if (idle > DEAD_AFTER_MS) return this.disconnect();
          if (idle > PING_AFTER_MS) this.send({ op: 'ping' });
        }, PING_CHECK_MS);
        this.send({
          op: 'init', token, id: vaultId, keyhash: this.provider.keyHash, version, initial, device,
          encryption_version: this.provider.encryptionVersion,
        });
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return fail(new Error('Server returned binary'));
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return fail(new Error('Server JSON failed to parse')); }
        if (msg.op === 'pong') return;
        if (msg.status === 'err' || msg.res === 'err') return fail(new Error('Failed to authenticate: ' + msg.msg));
        if (msg.res !== 'ok') return fail(new Error('Did not respond to login request: ' + ev.data));
        if (Object.hasOwn(msg, 'perFileMax')) {
          if (!Number.isInteger(msg.perFileMax) || msg.perFileMax < 0) {
            return fail(new Error('Unexpected value from server for max file size'));
          }
          this.perFileMax = msg.perFileMax;
        }
        if (msg.userId) this.userId = msg.userId;
        settled = true;
        ws.onmessage = (e) => this.#onMessage(e);
        ws.onclose = () => this.disconnect();
        ws.onerror = () => this.disconnect();
        ws.onopen = null;
        resolve();
      };
    });
  }

  disconnect() {
    const had = !!this.socket;
    if (this.socket) { try { this.socket.close(); } catch {} this.socket = null; }
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    for (const k of ['responsePromise', 'dataPromise']) {
      if (this[k]) { this[k].reject(new Error('Disconnected')); this[k] = null; }
    }
    if (had && this.onDisconnect) this.onDisconnect();
  }

  #onMessage(ev) {
    this.lastMessageTs = Date.now();
    if (typeof ev.data !== 'string') {
      const buf = Buffer.from(ev.data);
      const p = this.dataPromise;
      if (p) { this.dataPromise = null; p.resolve(buf); } else this.dataQueue.push(buf);
      return;
    }
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return this.disconnect(); }
    if (msg.op === 'pong') return;
    if (msg.op === 'ready') return void this.onReady(msg.version);
    if (msg.op === 'push') return this.#onServerPush(msg);
    const p = this.responsePromise;
    if (p) { this.responsePromise = null; p.resolve(msg); }
  }

  #onServerPush(msg) {
    try {
      msg.path = this.provider.decodeStr(msg.path);
      if (msg.hash) msg.hash = this.provider.decodeStr(msg.hash);
    } catch (err) {
      msg.decodeError = err.message;
    }
    this.onPush(msg);
  }

  send(obj) { this.#socket().send(JSON.stringify(obj)); }
  #socket() { if (!this.socket) throw new Error('Disconnected'); return this.socket; }
  #response() { return (this.responsePromise = deferred()).promise; }
  #data() {
    if (this.dataQueue.length > 0) return Promise.resolve(this.dataQueue.shift());
    return (this.dataPromise = deferred()).promise;
  }

  /** Requests are strictly one at a time, as in the app. */
  #queue(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  async #request(obj, timeout = REQUEST_TIMEOUT_MS) {
    this.send(obj);
    const waiting = this.#response();
    let timer;
    const timedOut = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('Timeout')), timeout); });
    try {
      const res = await Promise.race([waiting, timedOut]);
      if (res.err) throw new Error(res.err);
      return res;
    } catch (err) {
      if (err.message === 'Timeout') this.disconnect();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Download one record's content by uid. Returns a Buffer, or null if the record is a deletion. */
  pull(uid) {
    return this.#queue(async () => {
      this.dataQueue.length = 0;
      const res = await this.#request({ op: 'pull', uid });
      if (res.deleted) return null;
      const parts = [];
      for (let i = 0; i < res.pieces; i++) parts.push(await this.#data());
      const blob = Buffer.concat(parts);
      if (blob.length !== res.size) throw new Error(`Size mismatch: expected ${res.size}, got ${blob.length}`);
      return blob.length > 0 ? this.provider.decrypt(blob) : blob;
    });
  }

  #pushMeta(filePath, { previousPath = null, folder, deleted }) {
    return this.#queue(async () => {
      await this.#request({
        op: 'push', path: this.provider.encodeStr(filePath),
        relatedpath: previousPath ? this.provider.encodeStr(previousPath) : null,
        extension: folder ? '' : extensionOf(filePath),
        hash: '', ctime: 0, mtime: 0, folder, deleted,
      });
    });
  }

  /** Upload a file. `data` is the plaintext Buffer. */
  pushFile(filePath, data, { ctime = Date.now(), mtime = Date.now(), previousPath = null } = {}) {
    return this.#queue(async () => {
      const hash = this.provider.encodeStr(sha256Hex(data));
      const blob = data.length > 0 ? this.provider.encrypt(data) : data;
      if (blob.length > this.perFileMax) throw new Error('File too large to sync');
      const pieces = Math.ceil(blob.length / PIECE_SIZE);
      const res = await this.#request({
        op: 'push', path: this.provider.encodeStr(filePath),
        relatedpath: previousPath ? this.provider.encodeStr(previousPath) : null,
        extension: extensionOf(filePath), hash, ctime, mtime,
        folder: false, deleted: false, size: blob.length, pieces,
      });
      if (res.res === 'ok') return; // server needs no data
      for (let i = 0; i < pieces; i++) {
        const piece = blob.subarray(i * PIECE_SIZE, Math.min(blob.length, (i + 1) * PIECE_SIZE));
        const waiting = this.#response();
        this.#socket().send(piece);
        const r = await waiting;
        if (r.err) throw new Error(r.err);
      }
    });
  }

  pushFolder(folderPath, { previousPath = null } = {}) {
    return this.#pushMeta(folderPath, { previousPath, folder: true, deleted: false });
  }

  /** Mark a file or folder deleted on the server. */
  remove(filePath, { folder = false } = {}) {
    return this.#pushMeta(filePath, { folder, deleted: true });
  }

  listDeleted() {
    return this.#queue(async () => {
      const { items } = await this.#request({ op: 'deleted', suppressrenames: true });
      for (const it of items) it.path = this.provider.decodeStr(it.path);
      return items;
    });
  }

  listHistory(filePath, last) {
    return this.#queue(async () => {
      const res = await this.#request({ op: 'history', path: this.provider.encodeStr(filePath), last });
      for (const it of res.items) {
        it.path = this.provider.decodeStr(it.path);
        if (it.relatedpath) it.relatedpath = this.provider.decodeStr(it.relatedpath);
      }
      return res;
    });
  }

  size() { return this.#queue(() => this.#request({ op: 'size' })); }
  usernames() { return this.#queue(() => this.#request({ op: 'usernames' })); }
}

/** Lowercased extension without the dot, as the app's ve(me(path)) @3627300. */
function extensionOf(filePath) {
  const base = path.posix.basename(filePath);
  const dot = base.lastIndexOf('.');
  return dot === -1 || dot === base.length - 1 || dot === 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/**
 * Connect and collect the server's file records until it reports ready.
 * Returns the connection (still open, still delivering pushes to `onPush`),
 * the current record per path, and the version to resume from next time.
 */
export async function openVault(provider, { host, token, vaultId, version = 0, device, onPush, ...opts }) {
  const conn = new SyncConnection(provider, opts);
  const files = new Map();
  const ready = deferred();
  let isReady = false;
  conn.onDisconnect = () => ready.reject(new Error('Disconnected before the server was ready'));
  await conn.connect({
    host, token, vaultId, version, initial: version === 0, device,
    onPush: (rec) => {
      if (!rec.decodeError) files.set(rec.path, rec);
      if (isReady && onPush) onPush(rec);
    },
    onReady: (v) => { isReady = true; ready.resolve(v); },
  });
  const newVersion = await ready.promise;
  conn.onDisconnect = null;
  return { conn, files, version: newVersion };
}
