# Verification status

Checked 2026-12-26 against Obsidian 1.16.2 (Android APK).

| Area | Status | Evidence |
|---|---|---|
| scrypt parameters, NFKC, salt as string | From code, tested | `test/crypto.test.js` compares with the app's `Qv` |
| Keyhash, versions 0, 2, 3 | From code, tested | compared with the app's `XS` and `mA` |
| Path and hash encryption (AES-SIV, 16-bit counter) | From code, tested | compared with the app's `deterministicEncodeStr` on 300+ strings, both directions; `ctr16` compared with WebCrypto including wrap |
| Content encryption (AES-GCM blob) | From code, tested | each side decrypts the other's output |
| REST paths and request bodies | From code | quoted in PROTOCOL.md |
| REST error shape, no `Origin` needed for `/user/info` | Observed live | one unauthenticated request |
| Sign-in with wrong credentials | Observed live | `{"error":"Login failed, please double check your email and password."}`, same reply with and without an `Origin` header |
| Sign-in rate limit | Observed live | seventh attempt in about 15 minutes blocked; details in PROTOCOL.md "Rate limits" |
| Sign-in with 2FA code, token, `/user/info` | Observed live | signed in with password and TOTP code sent in the first request |
| `/vault/list` fields, `limit` | Observed live | six vaults listed, versions 0 and 3, own-password and managed-key |
| scrypt key and version 0 keyhash accepted by `/vault/access` | Observed live | a version 0, own-password vault |
| Websocket handshake, `init`, `push` records, `ready` | Observed live | 3,467 live entries listed, paths decrypted; reply carried `perFileMax` 208666624 and `userId` |
| `pull`, multi-piece download, content decryption | Observed live | five files from 1 byte to 37.8 MB; SHA-256 of each decrypted file equals the decrypted record hash; encrypted size is plaintext + 28 |
| `size`, `history`, `deleted`, `usernames` | Observed live | reply keys: `size` → `res, size, limit, vault_size`; `history` → `items, more`, items have `uid, path, relatedpath, size, ts, device, folder, deleted`; `usernames` → map keyed by user id |
| Version 3 keyhash, AES-SIV paths and hashes, content | Observed live | a version 3 managed-key vault: `/vault/access` accepted the keyhash, paths listed and decrypted, uploads read back identical |
| Upload of a new file | Observed live | version 0 vault: one note, confirmed by the owner in the Obsidian app, non-ASCII intact. Version 3 vault: notes, a non-ASCII file name, an empty file |
| Multi-piece upload, content dedupe, folder creation, rename, file and folder delete | Observed live | version 3 vault; 5 MiB file in three pieces read back identical; rename shows in `history` with `relatedpath`. Not yet checked by eye in the Obsidian app |
| Server replies to every kind of push | Observed live | table in PROTOCOL.md |
| Receiving changes made in the Obsidian app while connected (`watch`) | Observed live | 15 pushes received as the owner worked in the app: create, repeated edits, rename (delete of old path plus new path, `relatedpath` set in history), delete; note content read back matched what was typed |
| Whether the server requires an `Origin` header | Unverified | the client sends `http://localhost` by default, as the Android webview does (`capacitor.config.json`: `androidScheme: http`); `OBSIDIAN_ORIGIN` overrides |
| Reconciliation logic | From code | the app's algorithm is described in PROTOCOL.md; `src/folder-sync.js` is a simplified version (keep-both conflicts, no merge), tested against the self-hosted server and, in one-shot passes, against Obsidian's service (below) |
| Self-hosted server | Tested with this client only | passes the same end-to-end script as Obsidian's service; the real Obsidian app has not been pointed at it. See SELF_HOSTING.md |
| Sign-up and proof of work | Not investigated | out of scope |

## How the offline comparison works

`test/bundle-reference.js` unzips `app.js` from the APK, cuts out four slices by string anchor
(byte helpers, the AES-GCM helpers, and the SIV / scrypt / provider classes), and evaluates them
in a `vm` context that exposes only WebCrypto and Node's `scrypt`. The tests then call the app's
own functions and compare. This proves the client computes what the app computes. It does not
prove the server agrees, which is what the live checks are for.

## End-to-end test

`E2E_VAULT="<disposable vault>" npm run e2e` runs folder creation, uploads (including a two-piece
file and a non-ASCII name), rename, read-back on a second connection, history, size, then deletes
what it made. It passed on 2026-12-26 against a version 3 vault: 16 checks, 1 REST call, 18
websocket requests, no sign-ins.

## Folder sync against Obsidian's service

Run on 2026-12-26 against the disposable version 3 vault, with `node cli.js sync <dir> --once --yes`
from two empty scratch folders A and B, reusing the saved session (no sign-ins):

| Step | Result |
|---|---|
| First pass into empty folders | Both downloaded the 5 existing files, including the 5 MiB one and the non-ASCII name; `.obsidian` skipped |
| Idle re-run | "In sync.", nothing sent |
| Create 2 folders and 6 files in A (one empty, one under a hidden folder) | Uploaded, hidden one skipped, B downloaded them, `diff -r` clean |
| Edit, delete and rename in B | Arrived in A as download, removal, and removal plus new file |
| Same file edited on both sides | A kept its version as a "Conflicted copy", took B's, uploaded the copy; B received it |
| Folder and file deleted in A, the file edited in B | Folder removed in B; B kept and re-uploaded the edited file; A got it back |
| End state | `diff -r A B` clean after every step; `ls` on the vault matches |

Not covered live: the continuous (polling) mode, the mass-delete guard, and the Obsidian app
editing the same vault at the same moment.

## Live checks still to run

1. Look at the `Client Tests` folder in the Obsidian app and confirm the large file and the
   renamed note look right there.
