#!/usr/bin/env node
// End-to-end test against the real Obsidian Sync service.
//
//   E2E_VAULT="Obsidian-Sync-Testing" npm run e2e
//
// Uses the session saved by `cli.js login` and `cli.js connect`. It never signs in, so it
// cannot touch the sign-in rate limit. It works only inside a new folder "E2E <timestamp>"
// and deletes that folder's contents when it finishes. It refuses to run unless the
// connected vault's name equals E2E_VAULT.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { ObsidianApi, createProvider, openVault, sha256Hex } from '../src/index.js';

// Budget. No limit has been observed on vault operations, so this is a self-imposed
// ceiling to keep a run small; see PROTOCOL.md "Rate limits".
const MAX_REST_CALLS = 3;
const MAX_WS_REQUESTS = 60;
const PAUSE_MS = 250;

const stateDir = process.env.OBSIDIAN_SYNC_STATE_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'obsidian-sync-client');
const profile = process.env.OBSIDIAN_SYNC_PROFILE;
const state = JSON.parse(await fs.readFile(path.join(stateDir, profile ? `state-${profile}.json` : 'state.json'), 'utf8'));
const v = state.vault;
if (!process.env.E2E_VAULT) throw new Error('Set E2E_VAULT to the name of a disposable vault.');
if (!v || v.name !== process.env.E2E_VAULT) {
  throw new Error(`Connected vault is "${v?.name}", not "${process.env.E2E_VAULT}". Run: node cli.js connect "${process.env.E2E_VAULT}"`);
}
const origin = process.env.OBSIDIAN_ORIGIN === 'none' ? undefined : (process.env.OBSIDIAN_ORIGIN || 'http://localhost');

let rest = 0, ws = 0, failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const op = async (fn) => {
  if (++ws > MAX_WS_REQUESTS) throw new Error('Request budget reached; stopping.');
  await sleep(PAUSE_MS);
  return fn();
};
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
};

const api = new ObsidianApi({ origin, baseUrl: state.server || undefined });
rest++;
const info = await api.userInfo(state.token);
check('token still valid', !!info.email);

const provider = createProvider(v.encryption_version, Buffer.from(v.key, 'hex'), v.salt);
const opts = { host: v.host, token: state.token, vaultId: v.id, origin, server: state.server, device: 'sync-client e2e' };
const echoes = [];
const a = await openVault(provider, { ...opts, onPush: (r) => echoes.push(r) });
check(`connected (encryption v${v.encryption_version}), ${a.files.size} records`, true);

const dir = 'E2E ' + new Date().toISOString().replace(/[:.]/g, '-');
const note = Buffer.from('# e2e\n\ncafé, naïve, 日本語, ✓\n');
const large = crypto.randomBytes(2 * 1024 * 1024 + 4096); // two pieces
const now = Date.now();
const created = [];
const waitEcho = async (pred) => {
  for (let i = 0; i < 40; i++) { const r = echoes.find(pred); if (r) return r; await sleep(100); }
  return null;
};

try {
  await op(() => a.conn.pushFolder(dir));
  check('create folder', !!(await waitEcho((r) => r.path === dir && r.folder && !r.deleted)));

  for (const [name, data] of [['Note.md', note], ['Ünïcödé 日本語.md', note], ['Empty.md', Buffer.alloc(0)], ['large.bin', large]]) {
    const p = `${dir}/${name}`;
    await op(() => a.conn.pushFile(p, data, { ctime: now, mtime: now }));
    created.push(p);
    const echo = await waitEcho((r) => r.path === p && !r.deleted);
    check(`upload ${name} (${data.length} bytes)`, !!echo && echo.hash === (data.length ? sha256Hex(data) : echo.hash));
  }

  const renamed = `${dir}/Renamed.md`;
  await op(() => a.conn.pushFile(renamed, note, { ctime: now, mtime: now, previousPath: `${dir}/Note.md` }));
  await op(() => a.conn.remove(`${dir}/Note.md`));
  created.push(renamed);
  check('rename', !!(await waitEcho((r) => r.path === `${dir}/Note.md` && r.deleted)));

  // A second connection must see the same state and decrypt the same bytes.
  const b = await openVault(provider, opts);
  try {
    for (const [name, data] of [['Renamed.md', note], ['Ünïcödé 日本語.md', note], ['Empty.md', Buffer.alloc(0)], ['large.bin', large]]) {
      const rec = b.files.get(`${dir}/${name}`);
      const got = rec && !rec.deleted ? await op(() => b.conn.pull(rec.uid)) : null;
      check(`read back ${name}`, !!got && got.equals(data));
    }
    const gone = b.files.get(`${dir}/Note.md`);
    check('old name is gone', !gone || gone.deleted);
    const hist = await op(() => b.conn.listHistory(renamed));
    check('history records the rename', hist.items.some((i) => i.relatedpath === `${dir}/Note.md`));
    const size = await op(() => b.conn.size());
    check('size reply', Number.isFinite(size.size) && Number.isFinite(size.limit));
  } finally { b.conn.disconnect(); }
} finally {
  // Clean up everything this run created.
  for (const p of created.filter((x) => x !== `${dir}/Note.md`)) {
    try { await op(() => a.conn.remove(p)); } catch (err) { check('cleanup ' + p, false, err.message); }
  }
  try { await op(() => a.conn.remove(dir, { folder: true })); } catch (err) { check('cleanup folder', false, err.message); }
  await sleep(500);
  a.conn.disconnect();
}

const c = await openVault(provider, opts);
c.conn.disconnect();
const left = [...c.files.values()].filter((r) => !r.deleted && (r.path === dir || r.path.startsWith(dir + '/')));
check('cleanup left nothing behind', left.length === 0, left.map((r) => r.path).join(', '));

console.log(`\n${failed ? failed + ' FAILED' : 'all passed'}; REST calls ${rest}/${MAX_REST_CALLS}, websocket requests ${ws}/${MAX_WS_REQUESTS}, sign-ins 0`);
process.exit(failed ? 1 : 0);
