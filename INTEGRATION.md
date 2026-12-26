# Folding this into another project

What you need to embed the client in your own code, and what you still have to build: the part of
the app that decides, per file, whether to upload, download or merge. Protocol details are in
[PROTOCOL.md](PROTOCOL.md); this is the working guide.

## What you get and what you don't

| Provided (`src/`) | Not provided |
|---|---|
| Sign-in, vault list, vault unlock | A local file index |
| Key derivation and all encryption | Change detection on disk |
| WebSocket transport: list, pull, push, delete, history | Deciding upload vs download vs merge |
| Live change notifications | Conflict handling, retries, reconnect |

`src/folder-sync.js` (`FolderSync`) is a working, simplified version of the right-hand column:
keep-both conflicts, no text merge, hidden paths skipped. Use it as is, or as a starting point;
the rest of this guide describes the app's fuller algorithm.

There are no npm dependencies. It needs Node 22.4 or later for the built-in `WebSocket`. To reuse
it, copy `src/` (three files plus `index.js`) or depend on this directory.

## Setup, once per vault

```js
import { ObsidianApi, deriveKey, keyHash, createProvider, openVault } from './src/index.js';

const api = new ObsidianApi({ origin: 'http://localhost' });

// 1. Sign in once and keep the token. Do not sign in per run (see "Rate limits").
const { token } = await api.signin(email, password, totpCode);   // totpCode '' if no 2FA

// 2. Find the vault.
const { vaults, shared } = await api.listVaults(token);
const v = [...vaults, ...shared].find((x) => x.name === 'My Vault');

// 3. Derive the key. A managed-key vault carries its password in the listing.
const key = await deriveKey(v.password ?? userSuppliedPassword, v.salt);

// 4. Have the server confirm it. Throws if the password is wrong.
await api.accessVault(token, v, keyHash(key, v.salt, v.encryption_version));
```

Persist these and you never need the passwords again:

| Value | Why |
|---|---|
| `token` | account session |
| `v.id`, `v.host`, `v.salt`, `v.encryption_version` | to reconnect |
| `key` (32 bytes) | to decrypt; treat it like the password |
| `version` (integer) | where to resume; see below |
| your record of server files | see "State to keep" |

`cli.js` keeps the first three rows in `~/.config/obsidian-sync-client/state.json`; read that file
if you want to reuse a session the CLI already made.

## Connecting

```js
const provider = createProvider(v.encryption_version, key, v.salt);
const { conn, files, version } = await openVault(provider, {
  host: v.host, token, vaultId: v.id,
  version: savedVersion ?? 0,          // 0 = first sync
  device: 'my-tool',                   // shown in the vault's sync history
  origin: 'http://localhost',
  onPush: (rec) => { /* a remote change that arrived after the initial listing */ },
});
```

`openVault` resolves when the server says it has sent everything.

- With `version: 0`, `files` is the whole vault: one record per path, deletions left out by the
  server.
- With a saved `version`, `files` holds **only records newer than that**, including deletions.
  Merge them into the server-file map you saved; do not treat `files` as the full listing.
- Save the returned `version`. After that, the newest `rec.uid` you have processed is the version.

A record looks like this:

```js
{ uid: 42, path: 'Folder/Note.md', hash: '<sha256 hex of plaintext>', size: 274,
  ctime: 1798304741217, mtime: 1798304741217, folder: false, deleted: false,
  device: 'my-laptop', user: 12345 }
```

`path` and `hash` arrive already decrypted. `size` is the **encrypted** size: plaintext length
plus 28, or 0 for an empty file. `uid` increases with every change in the vault and identifies
that exact version of the file.

## Operations

| Call | Does |
|---|---|
| `conn.pull(rec.uid)` | Returns the decrypted `Buffer`, or `null` if that record is a deletion |
| `conn.pushFile(path, buffer, { ctime, mtime, previousPath })` | Upload or overwrite. Times are milliseconds |
| `conn.pushFolder(path)` | Create a folder |
| `conn.remove(path, { folder })` | Delete a file or folder |
| `conn.listHistory(path)` | Versions of one file: `{ items, more }` |
| `conn.listDeleted()` | Deleted entries |
| `conn.size()` | `{ size, limit, ... }` in bytes |
| `conn.disconnect()` | Close |

All calls on one connection run one at a time, in order. Paths use `/` and are relative to the
vault root, with no leading slash.

To rename, push the file at the new path with `previousPath` set to the old one, then `remove`
the old path. That is what the app does, and it is what makes the rename show in history.

## Things observed live that will bite you

- **Your own pushes come back.** Every accepted push is echoed to `onPush` with its new `uid`.
  Remember what you just pushed (`path`, `folder`, `deleted`, `mtime`, `hash`) and drop the
  matching echo, or you will download your own upload.
- **A rename arrives as two records**: a deletion of the old path and a new record at the new
  path, about 100 ms apart. Nothing in the push ties them together; only `listHistory` shows the
  old name. If you care about renames, match a deletion to a new record with the same `hash`.
- **The app uploads in bursts.** It waits about 10 seconds after an edit, so a note being typed
  produces a new record roughly every 10 seconds. Debounce before acting on a change.
- **The app syncs its settings too.** Expect records under `.obsidian/`. Decide whether you want
  them; the app itself never syncs `workspace.json` or `workspace-mobile.json`.
- **Identical content is not re-sent.** If the vault already holds a file with the same hash, the
  server accepts the push without the data. Nothing to do; it just makes those pushes instant.
- **Never trust a path from the server as a local path.** Reject absolute paths and any `..`,
  empty or `.` segment before writing to disk. `localTarget()` in `cli.js` is a version of this
  that you can copy.
- **Folders are records.** A folder exists on the server only if someone pushed it. Uploading
  `A/B.md` does not create `A`; push the folder first, shortest path first.
- **Deleting a folder does not delete its contents.** Delete files first, deepest first.
- **A dropped connection rejects whatever was in flight.** `conn.onDisconnect` fires; reconnect
  with your saved `version` and you get what you missed.

## State to keep

The app keeps two maps keyed by path and saves both:

```
local[path]  = { path, folder, size, ctime, mtime, hash, synchash, synctime, previouspath }
server[path] = the last server record you accepted for that path
```

- `hash` is the SHA-256 hex of the file's current bytes (`sha256Hex(buffer)`). Clear it whenever
  `mtime` or `size` changes on disk and recompute it lazily.
- `synchash` is the hash you last uploaded from this device. It is how you tell "the server
  changed this" from "this is my own upload coming back".
- `previouspath` is set when you notice a local rename, and cleared once pushed.

`server[path]` is your record of what the server has. A file is in sync when `local` and
`server` agree on `folder`, and for files on `hash`.

## The reconciliation loop

This is the app's algorithm (`_sync()` at offset 3651799 in the 1.16.2 bundle), reduced to what
a second client needs. Run it repeatedly; each pass does **one** thing and returns true if there
may be more to do.

### Pass 1: incoming records

Queue every record from `files` and `onPush`. For the next queued record `r`, with `l =
local[r.path]` and `s = server[r.path]`:

1. A later record for the same path is already queued: drop this one.
2. `l` exists, both are files, and `l.hash === r.hash`: nothing to transfer. Accept.
3. No `l`: if `r.deleted`, accept; otherwise download, then accept.
4. Both folders: if `r.deleted` and the local folder is empty, remove it. Accept.
5. `s` exists and the local file is unchanged since `s` (`l.hash === s.hash`, or both folders):
   the server simply moved on. Delete locally if `r.deleted`, otherwise download. Accept.
6. Local is a file and `r` is a folder: rename the local file aside
   (`name (Conflicted copy).ext`) and try again.
7. First sync of this vault and `r.mtime > l.mtime`: download. Accept.
8. **Real conflict**: both sides changed. Pick a policy:
   - *Keep both*: save the local text as `name (Conflicted copy <device> <yyyymmddHHMM>).ext`,
     then write the server's version to the original path.
   - *Merge* (what the app does by default for `.md`): pull the base (`s.uid`, if `s` exists and
     is not a deletion) and the new version (`r.uid`), and three-way merge base, local and
     remote. With no base, take whichever has the newer `mtime` and back up the other.
   - *Local wins*: accept the record without downloading; pass 2 will upload yours.

"Accept" means `server[r.path] = r`, update `l.synctime`, save state.

To download: `pull(r.uid)`, write the file, set its `mtime` from the record, and set
`l.hash = l.synchash = r.hash`. Before writing, stat the file again; if it changed while you were
downloading, abandon and retry later.

### Pass 2: outgoing changes

Only after the server has said it is ready (that is, after `openVault` has resolved).

1. A path in `server` that is not deleted and has no `local` entry: you deleted it locally.
   `remove()` it. Do files before folders, longest path first.
2. A `local` entry with no `server` entry, or a deleted one, or one that differs: upload it.
   Folders first (shortest path), then files, smallest first.
   - Before uploading a file, compute its hash. If it equals `server[path].hash`, there is
     nothing to send; just record it.
   - After `pushFile`, set `l.synchash = l.hash` and clear `l.previouspath`.
   - Skip files larger than `conn.perFileMax` (208,666,624 bytes on the vaults tested).
3. Leave a recently modified file alone for a while so you don't upload half-written text: the
   app waits 10 s, 20 s for files over 10 KiB, 30 s over 100 KiB.

### Failures

- A path that fails: retry it after `5 s × 2^attempts`, capped at 5 minutes. Keep going with
  other paths.
- Connection lost: reconnect with exponential backoff and jitter, passing the saved `version`.
- `Failed to authenticate: ...` on connect: the token or key is no longer valid. Messages
  containing `Your subscription to Obsidian Sync has expired` or `Vault not found` are permanent;
  stop.

### If you only need one direction

- **Mirror the vault locally, read-only**: pass 1 only, with rule 8 replaced by "download".
  Never call a push method. This is what `cli.js pull` plus `cli.js watch` amount to.
- **Publish local files into the vault**: pass 2 only, for the paths you own. Keep them in their
  own folder so you never collide with notes edited in the app.

## Rate limits

- **Sign-in is limited.** Six failed attempts from one address in about 15 minutes were answered;
  the seventh got `Server overloaded, please try again later.` and the block lasted somewhere
  between 5 and 15 minutes. Budget **4 attempts per 15 minutes** and reuse the token. A token was
  still valid after an hour of use here; its real lifetime is unknown.
- **Nothing else showed a limit**, up to a 3,467-entry listing, about 45 MB of downloads and
  about 20 requests in 10 seconds. That was never pushed to failure, so pace bulk work: a short
  pause between requests costs little.

## Testing your integration

- `npm test` checks the encryption against Obsidian's own code and the client against a mock
  server (`test/mock-server.js`), which you can also point your own code at with
  `allowLocal: true`.
- `E2E_VAULT="<disposable vault>" npm run e2e` runs against the real service inside a
  timestamped folder and cleans up after itself.
- Develop against a disposable vault. "Obsidian-Sync-Testing" on this account exists for that.

## Limits of what is known

- Everything was derived from Obsidian 1.16.2 and checked against the live service on
  2026-12-26. The protocol is not public and can change without notice.
- The three-way merge the app uses for conflicting notes was not extracted. Bring your own, or
  use the keep-both policy.
- Shared vaults, vault creation, and version history restore were not exercised.

## Security notes for embedding

- **Keep the token and the vault key in a real secret store.** `cli.js` writes them to a JSON file
  protected only by file permissions. A host application should call the library directly and
  hold both in the OS keyring or its own secret storage. The vault key decrypts everything.
- **Never log** the token, the key, the keyhash or the vault password. A managed-key vault's
  password arrives in the `/vault/list` reply, so do not log that reply either.
- **Paths from the server are untrusted.** `isSyncablePath()` rejects absolute paths, `..`,
  backslashes and hidden segments; apply it (or your own check) before writing any file.
  `FolderSync` also stops rather than write or delete through a symbolic link.
- **The client only connects to `*.obsidian.md`**, or to the one hostname of a self-hosted server
  you configured. Require `https` for a self-hosted server that is not on localhost; the client
  will use plain `http`/`ws` if that is the URL it is given.
- **Respect the sign-in limit** (PROTOCOL.md, "Rate limits"): sign in once and reuse the token.
- **The self-hosted server is not hardened**: no TLS of its own, no 2FA, tokens that do not expire,
  and it has only ever been driven by this client. See SELF_HOSTING.md.
- This is an unofficial client for a private protocol, written against Obsidian 1.16.2. It can
  break when the service changes.
