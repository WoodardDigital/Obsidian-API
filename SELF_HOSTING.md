# Self-hosted sync

A server that speaks the Obsidian Sync protocol, plus a client and a two-way folder sync that
use it. Your notes go to a machine you run instead of to Obsidian's service.

## What this is and is not

- **Is:** `server/` (the server), `cli.js` (the client, pointed at your server with
  `--server=URL`), and `cli.js sync <dir>` (keeps a local folder and a vault in step).
- **Is not:** something the stock Obsidian app can connect to. The app has `api.obsidian.md` and
  a `*.obsidian.md` host check built in, so it would need a modified build to use another server.
  That was left out of scope. The server follows the protocol the app uses, but **the real app
  has never been pointed at it**; only this project's client has.

The folder sync works directly on the files of a vault folder, so the practical setup is: each
machine runs `cli.js sync` on its vault folder, and Obsidian on that machine just opens the folder
as a normal local vault.

## Quick start

On the machine that will host it:

```bash
cd "~/Git Repos/Reverse-Engineering/Obsidian"
SYNC_DATA_DIR=/srv/obsidian-sync node server/cli.js add-user you@example.com "Your Name"
SYNC_DATA_DIR=/srv/obsidian-sync node server/cli.js serve      # http://127.0.0.1:3000
```

On each client:

```bash
node cli.js --profile=home login --server=http://127.0.0.1:3000
node cli.js --profile=home create-vault "Home Vault"       # asks for an encryption password
node cli.js --profile=home connect "Home Vault"
node cli.js --profile=home sync ~/Notes --yes               # runs until Ctrl-C; --once to exit when in sync
```

`--profile=home` keeps this session separate from the one for Obsidian's own service
(`state-home.json` beside `state.json`). A profile remembers which server it belongs to.

## Server

| Setting | Default | Meaning |
|---|---|---|
| `SYNC_DATA_DIR` | `./sync-data` | SQLite database (`sync.db`) and `blobs/` |
| `SYNC_PORT` | `3000` | Listen port |
| `SYNC_BIND` | `127.0.0.1` | Listen address |
| `SYNC_PUBLIC_HOST` | the request's `Host` header | `host[:port]` that clients open the websocket on. Set it when a proxy changes the host |
| `SYNC_USER_PASSWORD` | prompt | Password for `add-user` / `passwd` without a terminal |

Commands: `serve`, `add-user <email> <name>`, `passwd <email>`, `users`. There is no self-service
sign-up; accounts exist only if you add them.

Needs Node 22.5 or later (built-in SQLite; Node prints an "experimental" warning for it on some
versions). No npm dependencies.

### TLS and exposure

The server listens on plain HTTP and binds to localhost by default. Over plain HTTP the account
password and token travel unencrypted, so for anything beyond one machine or a trusted LAN, put
it behind a reverse proxy that terminates TLS and forwards both normal requests and websocket
upgrades to it. Then:

- sign in with `--server=https://sync.example.org`
- set `SYNC_PUBLIC_HOST=sync.example.org` if the proxy does not pass the original `Host` header

The client picks `ws://` or `wss://` from the server URL you signed in to, and will only open a
vault websocket on that same hostname (or on `*.obsidian.md`).

### What the server stores, and what it can read

| Stored | Readable by whoever runs the server |
|---|---|
| File contents | No (AES-256-GCM, key never leaves the client) |
| File paths and content hashes | No (encrypted; equal paths or contents give equal ciphertext) |
| File extension, encrypted size, timestamps, folder/deleted flags, device name | Yes |
| Account email, name, scrypt password hash, session tokens | Yes |
| **Managed-key vaults: the vault password** | **Yes** |

A managed-key vault (`create-vault --managed`) has its password generated and kept by the server
and handed to any signed-in client of that account, exactly as Obsidian's service does. Use your
own password if the server should not be able to read the vault.

### Behaviour

- Speaks the REST calls `signin`, `signout`, `info`, `vault/list`, `vault/create`,
  `vault/access`, `vault/rename`, `vault/delete`, `vault/regions`, and the websocket ops `init`,
  `ping`, `push`, `pull`, `deleted`, `history`, `restore`, `size`, `usernames`.
- Replies follow what Obsidian's server was observed to send, including skipping the transfer
  when the vault already holds the same content.
- Keeps every version of every file (that is what `history` and `restore` read). `purge` is not
  implemented, so storage only grows; the default cap is 10 GiB per vault.
- Sign-in: 6 failures per address per 15 minutes, then `Server overloaded, please try again later.`
- No 2FA (the `mfa` field is ignored), no shared vaults, no Publish, no subscriptions.
- Tokens do not expire. `passwd` signs every session out.

### Backups

Stop the server (or accept a possibly mid-write copy) and copy the whole data directory. The
blobs are useless without the vault password, and the vault password is useless without the
blobs' salt in `sync.db`; back up both, and keep the password somewhere else.

## Folder sync

`node cli.js sync <dir> --yes` (add `--once` to stop when both sides agree).

- Two-way: new and changed files go up, remote changes come down, deletions travel both ways.
- **Conflicts keep both.** If a file changed on both sides, the remote version takes the path and
  yours is saved beside it as `name (Conflicted copy <device> <yyyymmddHHMM>).ext`, which then
  syncs like any other file. There is no text merge.
- **A changed file beats a deletion.** If one side deleted a file the other side edited, the edit
  survives.
- **Symbolic links are not followed.** Links in the folder are ignored when scanning, and the sync
  stops rather than write or delete through one.
- **Hidden paths are never synced**: anything with a path segment starting with `.`, which
  includes `.obsidian` and `.trash`. Each machine keeps its own Obsidian settings.
- A file is left alone until it has been unmodified for 2 seconds.
- Renames are sent as a new file plus a deletion. The server recognises the content and does not
  transfer it again, but history does not link the two names.
- **Mass-delete guard.** If, at startup, more than half of the previously synced entries (and
  more than 10) are missing from the folder, it stops rather than delete them remotely. Pointing
  it at the wrong or an unmounted folder is the usual cause. `--allow-mass-delete` overrides.
- The sync index lives in the state directory as `sync-<vault id>-<folder hash>.json`. Deleting
  it makes the next run treat the folder as never synced: identical files are matched up, and
  files that differ are kept as conflicts.
- It polls the folder every 3 seconds and reconnects with backoff if the connection drops.

It also works against Obsidian's own service: on 2026-12-26 it was run in `--once` passes
against a disposable version 3 vault from two folders, and they converged through create, edit,
delete, rename, folder delete, a conflicting edit and an edit against a deletion (see
VERIFICATION). The continuous mode and the mass-delete guard have only run against the
self-hosted server. Try it on a disposable vault before trusting it with a
real one, and never on a folder that the Obsidian app is also syncing with its built-in Sync.

## How it was checked

| Check | Result |
|---|---|
| Two folders converge through the server: create, edit, delete, rename, conflict, idle re-run | pass (`test/folder-sync.test.js`) |
| Emptied folder refuses to wipe the vault | pass |
| 3 MiB file through two clients; edit beats delete | pass |
| Server run as a separate process, driven by the CLI: add user, sign in, create own-password and managed vaults, wrong password rejected, two folders synced | pass |
| The same end-to-end script that passes against Obsidian's service (`npm run e2e`), against this server | 16 of 16 |
| Sign-in lockout | 6 failures answered, 7th blocked |
| Database and blob store searched for a note's plaintext | not found |
| The real Obsidian app against this server | **not attempted** |
