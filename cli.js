#!/usr/bin/env node
// Command-line front end for the Obsidian Sync client. Run `node cli.js help`.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { ObsidianApi, ApiError, deriveKey, keyHash, createProvider, openVault, newSalt, FolderSync, OBSIDIAN_API } from './src/index.js';

const STATE_DIR = process.env.OBSIDIAN_SYNC_STATE_DIR ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'obsidian-sync-client');
const cliFlag = (name) => process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const PROFILE = cliFlag('profile') || process.env.OBSIDIAN_SYNC_PROFILE || '';
if (PROFILE && !/^[\w.-]+$/.test(PROFILE)) { console.error('Error: profile names may use letters, digits, ".", "_" and "-".'); process.exit(2); }
const STATE_FILE = path.join(STATE_DIR, PROFILE ? `state-${PROFILE}.json` : 'state.json');
// The Android app runs in a webview served from http://localhost (capacitor.config.json),
// so that is the Origin its requests carry. Set OBSIDIAN_ORIGIN=none to send no Origin.
const ORIGIN = process.env.OBSIDIAN_ORIGIN === 'none' ? undefined : (process.env.OBSIDIAN_ORIGIN || 'http://localhost');
const apiFor = (state) => new ObsidianApi({ origin: ORIGIN, userAgent: process.env.OBSIDIAN_USER_AGENT, baseUrl: state.server || OBSIDIAN_API });

const HELP = `Obsidian Sync client (reverse engineered from Obsidian 1.16.2)

Account
  login [--server=URL]      sign in (prompts; supports 2FA). --server points at a self-hosted
                            server instead of Obsidian's
  logout                    sign out and delete the saved session
  whoami                    show the signed-in account
  vaults                    list remote vaults

Vault (read-only)
  connect <name|id>         unlock a vault with its encryption password and save the key
  create-vault <name>       create a remote vault with your own password, or --managed
                            (self-hosted servers; needs --yes on Obsidian's)
  ls [-l]                   list files in the vault
  cat <path>                print one file
  pull <dir>                download the whole vault into <dir>
  watch                     print changes as the server pushes them
  history <path>            list versions of a file
  deleted                   list deleted files
  size                      show vault usage

Vault (writes; each needs --yes)
  push <local> <remote>     upload a file
  mkdir <remote>            create a folder
  rm <remote> [--folder]    delete a file or folder
  sync <dir> [--once]       two-way sync of a local folder with the vault; needs --yes
                            (hidden paths such as .obsidian are never synced)

Options
  --profile=NAME            use a separate saved session (also OBSIDIAN_SYNC_PROFILE), e.g. one
                            for Obsidian's service and one for a self-hosted server

Environment
  OBSIDIAN_EMAIL, OBSIDIAN_PASSWORD, OBSIDIAN_MFA, OBSIDIAN_VAULT_PASSWORD
                            used instead of prompting when set
  OBSIDIAN_ORIGIN           Origin header to send (default http://localhost, as the Android app; "none" to omit)
  OBSIDIAN_USER_AGENT       User-Agent header to send (default: Node's)
  OBSIDIAN_SYNC_STATE_DIR   where the session is saved (default ${STATE_DIR})

The saved session holds the account token and the derived vault key, mode 0600.
Passwords are never saved.`;

async function loadState() {
  try { return JSON.parse(await fs.readFile(STATE_FILE, 'utf8')); } catch { return {}; }
}
async function saveState(state) {
  await fs.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fs.chmod(STATE_FILE, 0o600);
}

function prompt(question, { hidden = false } = {}) {
  if (!process.stdin.isTTY) throw new Error(`Cannot prompt for "${question.trim()}" without a terminal; set the environment variable instead.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(question); };
  return new Promise((resolve) => rl.question(question, (answer) => {
    rl.close();
    if (hidden) process.stdout.write('\n');
    resolve(answer);
  }));
}

// The server stopped accepting sign-ins after 6 failed attempts from one address within
// about 15 minutes (observed 2026-12-26). Stay at 75% of that: 4 attempts per 15 minutes.
const SIGNIN_WINDOW_MS = 15 * 60 * 1000, SIGNIN_MAX = 4;
async function countSigninAttempt() {
  const state = await loadState();
  const recent = (state.signinAttempts || []).filter((t) => Date.now() - t < SIGNIN_WINDOW_MS);
  if (recent.length >= SIGNIN_MAX) {
    const wait = Math.ceil((SIGNIN_WINDOW_MS - (Date.now() - recent[0])) / 60000);
    throw new Error(`Stopping: ${SIGNIN_MAX} sign-in attempts in the last 15 minutes, and the server blocks at about 6. Try again in ${wait} min.`);
  }
  await saveState({ ...state, signinAttempts: [...recent, Date.now()] });
}

function requireToken(state) {
  if (!state.token) throw new Error('Not signed in. Run: node cli.js login');
  return state.token;
}
function requireVault(state) {
  requireToken(state);
  if (!state.vault) throw new Error('No vault connected. Run: node cli.js connect <name>');
  return state.vault;
}

async function open(state, opts = {}) {
  const v = requireVault(state);
  const provider = createProvider(v.encryption_version, Buffer.from(v.key, 'hex'), v.salt);
  return openVault(provider, {
    host: v.host, token: state.token, vaultId: v.id, origin: ORIGIN, server: state.server,
    allowLocal: process.env.OBSIDIAN_SYNC_ALLOW_LOCAL === '1', // tests only
    device: state.device || os.hostname() + ' (sync-client)', ...opts,
  });
}

/** Resolve a vault path under a local directory, refusing anything that would escape it. */
function localTarget(root, vaultPath) {
  const parts = vaultPath.split('/');
  if (path.isAbsolute(vaultPath) || parts.some((p) => p === '..' || p === '' || p === '.' || p.includes('\0') || p.includes('\\'))) {
    throw new Error('Unsafe path from server: ' + JSON.stringify(vaultPath));
  }
  const target = path.resolve(root, ...parts);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error('Unsafe path from server: ' + JSON.stringify(vaultPath));
  return target;
}

const live = (files) => [...files.values()].filter((r) => !r.deleted).sort((a, b) => a.path.localeCompare(b.path));

const commands = {
  async login() {
    let state = await loadState();
    const server = cliFlag('server');
    if (server) { // without the flag, a profile keeps the server it was created for
      const next = new URL(server).origin;
      if (next !== state.server) state = { server: next, signinAttempts: state.signinAttempts }; // other server: old session does not apply
      await saveState(state);
    }
    const api = apiFor(state);
    const email = process.env.OBSIDIAN_EMAIL || await prompt('Email: ');
    const password = process.env.OBSIDIAN_PASSWORD || await prompt('Password: ', { hidden: true });
    let mfa = process.env.OBSIDIAN_MFA || '';
    let res;
    for (;;) {
      await countSigninAttempt();
      try { res = await api.signin(email, password, mfa); break; } catch (err) {
        if (!(err instanceof ApiError) || !err.needsMfa || process.env.OBSIDIAN_MFA) throw err;
        if (mfa) console.log(err.error);
        mfa = await prompt('2FA code: ');
      }
    }
    if (!res.token) throw new Error('Sign-in returned no token');
    await saveState({ ...(await loadState()), token: res.token, email: res.email, name: res.name });
    console.log(`Signed in as ${res.email}` + (state.server ? ` on ${state.server}` : ''));
  },

  async logout() {
    const state = await loadState();
    if (state.token) {
      try { await apiFor(state).signout(state.token); } catch (err) { if (err.message !== 'Not logged in') throw err; }
    }
    await fs.rm(STATE_FILE, { force: true });
    console.log('Signed out.');
  },

  async whoami() {
    const state = await loadState();
    const info = await apiFor(state).userInfo(requireToken(state));
    console.log(`${info.name} <${info.email}>` + (state.server ? ` on ${state.server}` : ''));
  },

  async vaults() {
    const state = await loadState();
    const { limit, vaults = [], shared = [] } = await apiFor(state).listVaults(requireToken(state));
    console.log(`Vault limit: ${limit}`);
    for (const [label, list] of [['Own', vaults], ['Shared', shared]]) {
      for (const v of list) {
        const mark = state.vault?.id === v.id ? '*' : ' ';
        console.log(`${mark} ${label.padEnd(6)} ${v.name}  id=${v.id}  host=${v.host}  enc=v${v.encryption_version}  ${v.password ? 'managed key' : 'own password'}`);
      }
    }
  },

  async connect(args) {
    const want = args[0];
    if (!want) throw new Error('Usage: connect <name|id>');
    const state = await loadState();
    const token = requireToken(state);
    const api = apiFor(state);
    const { vaults = [], shared = [] } = await api.listVaults(token);
    const matches = [...vaults, ...shared].filter((v) => v.id === want || v.name === want);
    if (matches.length !== 1) throw new Error(matches.length ? `"${want}" matches more than one vault; use its id.` : `No vault named "${want}".`);
    const v = matches[0];
    // A vault with a managed key carries its password in the listing (connect() @3607969).
    const password = v.password || process.env.OBSIDIAN_VAULT_PASSWORD || await prompt(`Encryption password for "${v.name}": `, { hidden: true });
    const key = await deriveKey(password, v.salt);
    await api.accessVault(token, v, keyHash(key, v.salt, v.encryption_version));
    await saveState({
      ...state,
      vault: { id: v.id, name: v.name, host: v.host, salt: v.salt, encryption_version: v.encryption_version, key: key.toString('hex') },
    });
    console.log(`Connected to "${v.name}". The server accepted the key.`);
  },

  async ls(args) {
    const { conn, files, version } = await open(await loadState());
    conn.disconnect();
    for (const r of live(files)) {
      if (args.includes('-l')) {
        const when = r.mtime ? new Date(r.mtime).toISOString() : '-'.padEnd(24);
        console.log(`${String(r.uid).padStart(10)} ${String(r.folder ? '' : r.size).padStart(10)} ${when} ${r.path}${r.folder ? '/' : ''}`);
      } else console.log(r.path + (r.folder ? '/' : ''));
    }
    console.error(`${live(files).length} entries, version ${version}`);
  },

  async cat(args) {
    if (!args[0]) throw new Error('Usage: cat <path>');
    const { conn, files } = await open(await loadState());
    try {
      const rec = files.get(args[0]);
      if (!rec || rec.deleted || rec.folder) throw new Error('No such file: ' + args[0]);
      process.stdout.write(await conn.pull(rec.uid));
    } finally { conn.disconnect(); }
  },

  async pull(args) {
    if (!args[0]) throw new Error('Usage: pull <dir>');
    const root = path.resolve(args[0]);
    await fs.mkdir(root, { recursive: true });
    const { conn, files, version } = await open(await loadState());
    let count = 0, skipped = 0;
    try {
      for (const rec of live(files)) {
        let target;
        try { target = localTarget(root, rec.path); } catch (err) { console.error('Skipped: ' + err.message); skipped++; continue; }
        if (rec.folder) { await fs.mkdir(target, { recursive: true }); continue; }
        const data = await conn.pull(rec.uid);
        if (data === null) continue;
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, data);
        if (rec.mtime) await fs.utimes(target, new Date(), new Date(rec.mtime));
        count++;
      }
    } finally { conn.disconnect(); }
    console.log(`Downloaded ${count} files to ${root} (version ${version})${skipped ? `, skipped ${skipped}` : ''}`);
  },

  async watch() {
    const { files, version } = await open(await loadState(), {
      onPush: (r) => console.log(`${new Date().toISOString()} ${r.deleted ? 'deleted ' : r.folder ? 'folder  ' : 'changed '} ${r.path}  uid=${r.uid} device=${r.device ?? ''}`),
    });
    console.error(`Watching (${live(files).length} entries, version ${version}). Ctrl-C to stop.`);
    await new Promise(() => {});
  },

  async history(args) {
    if (!args[0]) throw new Error('Usage: history <path>');
    const { conn } = await open(await loadState());
    try {
      const { items } = await conn.listHistory(args[0]);
      for (const it of items) console.log(JSON.stringify(it));
    } finally { conn.disconnect(); }
  },

  async deleted() {
    const { conn } = await open(await loadState());
    try { for (const it of await conn.listDeleted()) console.log(JSON.stringify(it)); } finally { conn.disconnect(); }
  },

  async size() {
    const { conn } = await open(await loadState());
    try { console.log(JSON.stringify(await conn.size())); } finally { conn.disconnect(); }
  },

  async push(args, flags) {
    const [local, remote] = args;
    if (!local || !remote) throw new Error('Usage: push <local> <remote> --yes');
    confirmWrite(flags, `upload ${local} as "${remote}"`);
    const data = await fs.readFile(local);
    const st = await fs.stat(local);
    const { conn } = await open(await loadState());
    try { await conn.pushFile(remote, data, { ctime: Math.ceil(st.birthtimeMs), mtime: Math.ceil(st.mtimeMs) }); } finally { conn.disconnect(); }
    console.log(`Uploaded ${remote} (${data.length} bytes)`);
  },

  async mkdir(args, flags) {
    if (!args[0]) throw new Error('Usage: mkdir <remote> --yes');
    confirmWrite(flags, `create folder "${args[0]}"`);
    const { conn } = await open(await loadState());
    try { await conn.pushFolder(args[0]); } finally { conn.disconnect(); }
    console.log('Created ' + args[0]);
  },

  async rm(args, flags) {
    if (!args[0]) throw new Error('Usage: rm <remote> [--folder] --yes');
    confirmWrite(flags, `delete "${args[0]}"`);
    const { conn, files } = await open(await loadState());
    try {
      const rec = files.get(args[0]);
      if (!rec || rec.deleted) throw new Error('No such entry: ' + args[0]);
      if (!!rec.folder !== flags.has('--folder')) throw new Error(rec.folder ? 'That is a folder; pass --folder.' : 'That is a file; drop --folder.');
      await conn.remove(args[0], { folder: !!rec.folder });
    } finally { conn.disconnect(); }
    console.log('Deleted ' + args[0]);
  },

  async 'create-vault'(args, flags) {
    if (!args[0]) throw new Error('Usage: create-vault <name> [--managed]');
    const state = await loadState();
    const token = requireToken(state);
    if (!state.server) confirmWrite(flags, `create a vault named "${args[0]}" on your Obsidian account`);
    let opts = {};
    if (!flags.has('--managed')) {
      const password = process.env.OBSIDIAN_VAULT_PASSWORD || await prompt('New encryption password: ', { hidden: true });
      if (!password) throw new Error('Password cannot be empty');
      const salt = newSalt();
      opts = { salt, keyhash: keyHash(await deriveKey(password, salt), salt, 3) };
    }
    const v = await apiFor(state).createVault(token, args[0], opts);
    console.log(`Created vault "${args[0]}" (id ${v.id}). Run: node cli.js connect "${args[0]}"`);
  },

  async sync(args, flags) {
    if (!args[0]) throw new Error('Usage: sync <dir> [--once] --yes');
    const state = await loadState();
    const v = requireVault(state);
    const dir = path.resolve(args[0]);
    if (!flags.has('--yes')) throw new Error(`This would sync ${dir} both ways with "${v.name}": files can be added, changed and deleted on both sides. Re-run with --yes to do it.`);
    const tag = crypto.createHash('sha256').update(dir).digest('hex').slice(0, 10);
    const fsync = new FolderSync({
      dir, provider: createProvider(v.encryption_version, Buffer.from(v.key, 'hex'), v.salt),
      stateFile: path.join(STATE_DIR, `sync-${v.id}-${tag}.json`),
      vault: { host: v.host, token: state.token, vaultId: v.id, origin: ORIGIN, server: state.server,
        device: state.device || os.hostname() + ' (sync-client)', allowLocal: process.env.OBSIDIAN_SYNC_ALLOW_LOCAL === '1' },
      allowMassDelete: flags.has('--allow-mass-delete'),
      log: (m) => console.log(`${new Date().toISOString()} ${m}`),
    });
    if (flags.has('--once')) { await fsync.syncOnce(); console.log('In sync.'); return; }
    process.on('SIGINT', () => fsync.stop());
    process.on('SIGTERM', () => fsync.stop());
    console.error(`Syncing ${dir} with "${v.name}". Ctrl-C to stop.`);
    await fsync.run();
  },

  async help() { console.log(HELP); },
};

function confirmWrite(flags, what) {
  if (!flags.has('--yes')) throw new Error(`This would ${what} in the remote vault. Re-run with --yes to do it.`);
}

const [name = 'help', ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const args = rest.filter((a) => !a.startsWith('--'));
const command = commands[name];
if (!command) { console.error(`Unknown command "${name}".\n`); console.log(HELP); process.exit(2); }
command(args, flags).then(() => process.exit(0), (err) => {
  console.error('Error: ' + (err instanceof ApiError ? err.error : err.message));
  process.exit(1);
});
