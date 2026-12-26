// Two-way sync between a local folder and a vault, following the app's reconciliation
// loop (_sync() @3651799 in app.js 1.16.2) with these deliberate differences:
//   - conflicts keep both versions; there is no text merge
//   - hidden paths (any segment starting with ".") are never synced, so .obsidian is left alone
//   - renames are sent as a new file plus a deletion (the server dedupes the content)
import fs from 'node:fs/promises';
import path from 'node:path';
import { SyncConnection } from './sync.js';
import { sha256Hex } from './crypto.js';

const SETTLE_MS = 2000; // leave a file alone until it has been still this long
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** True if a vault path is safe to map under a local directory and is not hidden. */
export function isSyncablePath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || p.includes('\\') || path.posix.isAbsolute(p)) return false;
  return p.split('/').every((seg) => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.'));
}

export class FolderSync {
  /**
   * @param {object} o
   * @param {string} o.dir local folder
   * @param {object} o.provider from createProvider()
   * @param {object} o.vault { host, token, vaultId, origin?, server?, device?, allowLocal? }
   * @param {string} o.stateFile where to keep the sync index
   * @param {boolean} [o.allowMassDelete] permit a first pass that would delete most of the vault
   * @param {(msg:string)=>void} [o.log]
   */
  constructor({ dir, provider, vault, stateFile, allowMassDelete = false, log = () => {}, pollMs = 3000 }) {
    this.dir = path.resolve(dir);
    this.provider = provider;
    this.vault = vault;
    this.stateFile = stateFile;
    this.allowMassDelete = allowMassDelete;
    this.log = log;
    this.pollMs = pollMs;
    this.device = vault.device || 'sync-client';
    this.state = { version: 0, server: {}, local: {} };
    this.queue = [];
    this.ready = false;
    this.readyVersion = 0;
    this.conn = null;
    this.firstPass = true;
    this.stopped = false;
  }

  abs(p) { return path.join(this.dir, ...p.split('/')); }

  /**
   * Stop before writing to or removing a path that passes through a symbolic link, which could
   * lead outside the synced folder. Stopping is deliberate: skipping the record instead would
   * make the next pass see the file as deleted locally and delete it from the vault.
   */
  async refuseSymlinks(p) {
    let cur = this.dir;
    for (const seg of p.split('/')) {
      cur = path.join(cur, seg);
      const st = await fs.lstat(cur).catch(() => null);
      if (!st) return;
      if (st.isSymbolicLink()) throw new Error(`Refusing to continue: ${path.relative(this.dir, cur)} is a symbolic link, and ${p} would be written through it`);
    }
  }

  async loadState() {
    try {
      const s = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
      if (s.dir && s.dir !== this.dir) throw new Error(`State file belongs to ${s.dir}, not ${this.dir}`);
      this.state = { version: s.version || 0, server: s.server || {}, local: s.local || {} };
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }

  async saveState() {
    await fs.mkdir(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    const tmp = this.stateFile + '.tmp';
    await fs.writeFile(tmp, JSON.stringify({ dir: this.dir, ...this.state }), { mode: 0o600 });
    await fs.rename(tmp, this.stateFile);
  }

  async connect() {
    this.ready = false;
    this.queue = [];
    const { host, token, vaultId, origin, server, allowLocal } = this.vault;
    this.conn = new SyncConnection(this.provider, { origin, server, allowLocal });
    await this.conn.connect({
      host, token, vaultId, device: this.device,
      version: this.state.version, initial: this.state.version === 0,
      onPush: (r) => this.queue.push(r),
      onReady: (v) => { this.ready = true; this.readyVersion = v; },
    });
    for (let i = 0; !this.ready; i++) {
      if (!this.conn.connected) throw new Error('Disconnected before the server was ready');
      if (i > 1200) throw new Error('Timed out waiting for the server to be ready');
      await sleep(50);
    }
  }

  /** Walk the folder and bring state.local in line with what is on disk. */
  async scan() {
    const seen = new Set();
    const walk = async (rel) => {
      const entries = await fs.readdir(rel ? this.abs(rel) : this.dir, { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith('.') || e.name.includes('\\')) continue;
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          seen.add(p);
          const l = this.state.local[p];
          if (!l || !l.folder) this.state.local[p] = { folder: true };
          await walk(p);
        } else if (e.isFile()) {
          let st;
          try { st = await fs.stat(this.abs(p)); } catch { continue; }
          seen.add(p);
          const mtime = Math.ceil(st.mtimeMs), ctime = Math.ceil(st.birthtimeMs) || mtime;
          const l = this.state.local[p];
          if (!l || l.folder || l.mtime !== mtime || l.size !== st.size) {
            this.state.local[p] = { folder: false, size: st.size, mtime, ctime, hash: '' };
          }
        }
      }
    };
    await walk('');
    for (const p of Object.keys(this.state.local)) if (!seen.has(p)) delete this.state.local[p];
  }

  async hashOf(p) {
    const l = this.state.local[p];
    if (!l || l.folder) return '';
    if (!l.hash) l.hash = sha256Hex(await fs.readFile(this.abs(p)));
    return l.hash;
  }

  accept(r) {
    this.state.server[r.path] = {
      path: r.path, uid: r.uid, hash: r.hash || '', size: r.size || 0, mtime: r.mtime || 0, ctime: r.ctime || 0,
      folder: !!r.folder, deleted: !!r.deleted,
    };
    if (r.uid > this.state.version) this.state.version = r.uid;
  }

  async download(r) {
    await this.refuseSymlinks(r.path);
    const target = this.abs(r.path);
    if (r.folder) { await fs.mkdir(target, { recursive: true }); this.state.local[r.path] = { folder: true }; return; }
    const before = await fs.stat(target).catch(() => null);
    const data = await this.conn.pull(r.uid);
    if (data === null) return;
    const after = await fs.stat(target).catch(() => null);
    if ((before?.mtimeMs ?? 0) !== (after?.mtimeMs ?? 0) || (before?.size ?? -1) !== (after?.size ?? -1)) {
      throw new Error('Download cancelled because the file changed locally');
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.sync-tmp`);
    await fs.writeFile(tmp, data);
    if (r.mtime) await fs.utimes(tmp, new Date(), new Date(r.mtime));
    await fs.rename(tmp, target);
    const st = await fs.stat(target);
    this.state.local[r.path] = { folder: false, size: st.size, mtime: Math.ceil(st.mtimeMs), ctime: r.ctime || Math.ceil(st.mtimeMs), hash: sha256Hex(data) };
    this.log(`downloaded  ${r.path}`);
  }

  async conflictedName(p) {
    const ext = path.posix.extname(p), base = p.slice(0, p.length - ext.length);
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`;
    const dev = this.device.replace(/[\\/:*?"<>|]/g, '');
    for (let i = 0; ; i++) {
      const name = `${base} (Conflicted copy ${dev} ${stamp}${i ? ' ' + i : ''})${ext}`;
      if (!(await fs.stat(this.abs(name)).catch(() => null))) return name;
    }
  }

  /** Handle one record from the server. Mirrors the first half of the app's _sync(). */
  async incoming(r) {
    const p = r.path;
    if (r.decodeError || !isSyncablePath(p)) {
      if (r.uid > this.state.version) this.state.version = r.uid;
      return;
    }
    if (this.queue.some((later) => later.path === p)) return; // a newer record supersedes this one
    const l = this.state.local[p], s = this.state.server[p];
    const lhash = l && !l.folder ? await this.hashOf(p) : '';

    if (l && !l.folder && !r.folder && !r.deleted && lhash === r.hash) return this.accept(r);
    if (!l) {
      if (!r.deleted) await this.download(r);
      return this.accept(r);
    }
    if (l.folder && r.folder) {
      if (r.deleted) await this.removeLocal(p, true);
      return this.accept(r);
    }
    const unchanged = s && !s.deleted && ((l.folder && s.folder) || (!l.folder && !s.folder && lhash === s.hash));
    if (unchanged) {
      if (r.deleted) await this.removeLocal(p, l.folder);
      else {
        if (l.folder !== !!r.folder) await this.removeLocal(p, l.folder);
        if (!this.state.local[p] || !l.folder || !r.folder) await this.download(r);
      }
      return this.accept(r);
    }
    // Both sides changed.
    if (r.deleted) { this.log(`kept local  ${p} (deleted remotely, changed here)`); return this.accept(r); }
    if (l.folder) { this.log(`kept local folder ${p} (remote has a file of that name)`); return this.accept(r); }
    const aside = await this.conflictedName(p);
    await this.refuseSymlinks(p);
    await fs.rename(this.abs(p), this.abs(aside));
    delete this.state.local[p];
    this.log(`conflict    ${p}: local version kept as ${aside}`);
    await this.download(r);
    this.accept(r);
  }

  async removeLocal(p, folder) {
    await this.refuseSymlinks(p);
    try {
      if (folder) await fs.rmdir(this.abs(p)); // only if empty
      else await fs.unlink(this.abs(p));
      delete this.state.local[p];
      this.log(`removed     ${p}`);
    } catch (err) {
      if (err.code === 'ENOENT') delete this.state.local[p];
      else if (err.code !== 'ENOTEMPTY') throw err;
    }
  }

  /** Push one local change. Returns true if it did something. Mirrors the second half of _sync(). */
  async outgoing() {
    const { local, server } = this.state;
    const gone = Object.values(server).filter((s) => !s.deleted && !local[s.path] && isSyncablePath(s.path));
    if (this.firstPass) {
      const liveCount = Object.values(server).filter((s) => !s.deleted).length;
      if (!this.allowMassDelete && gone.length > 10 && gone.length > liveCount / 2) {
        throw new Error(`Refusing to continue: ${gone.length} of ${liveCount} synced entries are missing from ${this.dir}. ` +
          'If that is intended, run again with --allow-mass-delete.');
      }
      this.firstPass = false;
    }
    const goneFile = gone.filter((s) => !s.folder).sort((a, b) => b.path.length - a.path.length)[0];
    const target = goneFile || gone.filter((s) => s.folder).sort((a, b) => b.path.length - a.path.length)[0];
    if (target) {
      await this.conn.remove(target.path, { folder: target.folder });
      target.deleted = true;
      this.log(`deleted remote ${target.path}`);
      return true;
    }

    let folder = null, file = null, waiting = false;
    const now = Date.now();
    for (const [p, l] of Object.entries(local)) {
      const s = server[p];
      if (s && !s.deleted && l.folder === s.folder && (l.folder || (l.hash && l.hash === s.hash))) continue;
      if (l.folder) { if (!folder || p.length < folder.length) folder = p; continue; }
      if (now - l.mtime < SETTLE_MS) { waiting = true; continue; }
      if (l.size > this.conn.perFileMax) continue;
      if (!file || l.size < local[file].size) file = p;
    }
    if (folder) {
      await this.conn.pushFolder(folder);
      server[folder] = { path: folder, uid: 0, hash: '', size: 0, mtime: 0, ctime: 0, folder: true, deleted: false };
      this.log(`created remote folder ${folder}`);
      return true;
    }
    if (file) {
      const l = local[file], s = server[file];
      const data = await fs.readFile(this.abs(file));
      const st = await fs.stat(this.abs(file));
      if (Math.ceil(st.mtimeMs) !== l.mtime || st.size !== l.size) return true; // changed under us; rescan
      l.hash = sha256Hex(data);
      if (s && !s.deleted && !s.folder && s.hash === l.hash) return true;      // same content after all
      await this.conn.pushFile(file, data, { ctime: l.ctime, mtime: l.mtime });
      server[file] = { path: file, uid: s?.uid || 0, hash: l.hash, size: data.length, mtime: l.mtime, ctime: l.ctime, folder: false, deleted: false };
      this.log(`uploaded    ${file}`);
      return true;
    }
    return waiting;
  }

  async drain() {
    let did = false;
    while (this.queue.length) {
      const r = this.queue.shift();
      try { await this.incoming(r); did = true; } catch (err) {
        if (/changed locally/.test(err.message)) { this.log(`retry later ${r.path}: ${err.message}`); await this.scan(); this.queue.push(r); break; }
        throw err;
      }
    }
    if (!this.queue.length && this.ready && this.readyVersion > this.state.version) this.state.version = this.readyVersion;
    return did;
  }

  /** One full pass: everything the server sent, then every local change. */
  async pass() {
    let did = false;
    for (let guard = 0; guard < 100000; guard++) {
      await this.scan();
      const a = await this.drain();
      const b = await this.outgoing();
      did = did || a || b;
      if (!a && !b && !this.queue.length) break;
      if (!a && b && !this.queue.length) await sleep(20);
    }
    await this.saveState();
    return did;
  }

  /** Sync until both sides agree, then disconnect. */
  async syncOnce() {
    await this.loadState();
    await fs.mkdir(this.dir, { recursive: true });
    await this.connect();
    try {
      for (let quiet = 0; quiet < 2;) {
        const did = await this.pass();
        await sleep(did ? 300 : 700); // let the server echo our own pushes back
        quiet = did || this.queue.length ? 0 : quiet + 1;
      }
      await this.saveState();
    } finally { this.conn.disconnect(); }
  }

  /** Sync continuously, reconnecting with backoff, until stop() is called. */
  async run() {
    await this.loadState();
    await fs.mkdir(this.dir, { recursive: true });
    let fails = 0;
    while (!this.stopped) {
      try {
        await this.connect();
        this.log('connected');
        fails = 0;
        while (!this.stopped && this.conn.connected) {
          await this.pass();
          for (let waited = 0; waited < this.pollMs && !this.queue.length && !this.stopped; waited += 100) await sleep(100);
        }
      } catch (err) {
        if (/Refusing to continue|State file belongs|Vault not found|subscription/.test(err.message)) throw err;
        this.log('error: ' + err.message);
      } finally { this.conn?.disconnect(); await this.saveState().catch(() => {}); }
      if (this.stopped) break;
      const wait = Math.min(300000, 5000 * 2 ** fails++);
      this.log(`reconnecting in ${Math.round(wait / 1000)}s`);
      for (let w = 0; w < wait && !this.stopped; w += 200) await sleep(200);
    }
  }

  stop() { this.stopped = true; }
}
