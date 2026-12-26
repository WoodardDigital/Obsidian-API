# Obsidian Sync client

A Node client for Obsidian Sync, reverse engineered from the Android app (Obsidian 1.16.2), for use
with your own account and subscription.

## Status

Works against the real service (checked 2026-12-26), on both the old (version 0) and current
(version 3) encryption schemes: sign-in with 2FA, vault listing and unlock, listing files,
downloading, uploading (including large multi-piece files), folders, rename and delete. An
end-to-end test covers these against a disposable vault. The encryption is also verified offline
against Obsidian's own code, byte for byte.

Live changes made in the Obsidian app arrive while connected. There is also a
self-hosted server and a two-way folder sync. The folder sync has run against both that server and
Obsidian's service; the server has not been tried with the real Obsidian app; see [SELF_HOSTING.md](SELF_HOSTING.md). See [VERIFICATION.md](VERIFICATION.md).

Sign-in is rate-limited by the server at roughly 6 attempts per 15 minutes; the CLI stops at 4.

Sign-up is out of scope and was not investigated.

## Use

Needs Node 22.4 or later (uses the built-in `WebSocket`). No dependencies.

```bash
node cli.js login            # email, password, 2FA code if the account has one
node cli.js vaults
node cli.js connect "My Vault"   # asks for the vault's encryption password
node cli.js ls -l
node cli.js cat "Some note.md"
node cli.js pull ./vault-copy
node cli.js watch
```

Commands that change the remote vault (`push`, `mkdir`, `rm`) refuse to run without `--yes`.
Try them on a throwaway vault first.

The session (account token and derived vault key) is saved in
`~/.config/obsidian-sync-client/state.json` with mode 0600. Passwords are never saved.
`node cli.js logout` signs out and deletes it.

## As a library

```js
import { ObsidianApi, deriveKey, keyHash, createProvider, openVault } from './src/index.js';

const api = new ObsidianApi();
const { token } = await api.signin(email, password, mfaCode);
const { vaults } = await api.listVaults(token);
const v = vaults[0];

const key = await deriveKey(v.password || vaultPassword, v.salt);
await api.accessVault(token, v, keyHash(key, v.salt, v.encryption_version)); // throws on a wrong password

const provider = createProvider(v.encryption_version, key, v.salt);
const { conn, files, version } = await openVault(provider, {
  host: v.host, token, vaultId: v.id,
  onPush: (rec) => console.log('remote change', rec.path),
});

for (const rec of files.values()) {
  if (rec.deleted || rec.folder) continue;
  const data = await conn.pull(rec.uid);       // decrypted Buffer
}
await conn.pushFile('Inbox/new.md', Buffer.from('# hi\n'));
conn.disconnect();
```

Store `version` and pass it back to `openVault` next time to receive only newer records.

`openVault` and `SyncConnection` are the transport. `FolderSync` (`src/folder-sync.js`) is a
two-way reconciliation loop on top of them; [INTEGRATION.md](INTEGRATION.md) describes the app's
own algorithm if you need different behaviour.

## Layout

| Path | What |
|---|---|
| `src/crypto.js` | Key derivation, keyhash, path and content encryption |
| `src/api.js` | Sign-in, vault list, vault access |
| `src/sync.js` | WebSocket client |
| `cli.js` | Command-line tool |
| `test/` | Offline tests, including comparison with the app's own code |
| `e2e/run.js` | End-to-end test against a disposable real vault |
| `REVERSE_ENGINEERING.md` | How the app was taken apart and how each finding was proven |
| `PROTOCOL.md`, `CRYPTO.md` | The findings |
| `INTEGRATION.md` | How to embed this in another project, and the reconciliation loop to build |
| `server/` | Self-hosted sync server |
| `src/folder-sync.js` | Two-way folder sync |
| `SELF_HOSTING.md` | Running your own server and syncing folders through it |
| `VERIFICATION.md` | Evidence status of each claim |

## Tests

```bash
npm test                                   # offline
E2E_VAULT="Some disposable vault" npm run e2e   # against the real service; see VERIFICATION.md
```

The comparison tests read `Obsidian-1.16.2.apk` from this directory (via `unzip`) and are skipped
if it is missing. The APK is Obsidian's and is not included in this repository; put your own copy
of that version here to run them.

## Alternative

Obsidian publishes its own headless client, `obsidian-headless` on npm (0.0.14 when checked on
2026-12-26, licence field `UNLICENSED`, homepage obsidian.md). I confirmed only that the package
exists; I did not install it or check what it covers. If it does what you need, it will track
protocol changes that this client will not.
