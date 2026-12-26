# Protocol

Source: Obsidian 1.16.2 Android, `assets/public/app.js`. Offsets are character offsets into that
file. Request shapes are **from code**. Response shapes are only what the client reads from them;
anything else about responses is **unverified** until observed live.

## REST: api.obsidian.md

`yr(path, body, opts)` @164400.

- `POST https://api.obsidian.md<path>`, `Content-Type: application/json`, JSON body.
- No auth header. The account token goes in the body as `token`.
- Non-2xx throws `HTTP Error <status>`. A JSON reply containing an `error` key throws with that
  message. **Observed live** (2026-12-26): `POST /user/info` with a bad token returns HTTP 200 and
  `{"error":"Not logged in"}`, with no `Origin` header sent.
- An optional `preflight` flag sends an `OPTIONS` first; no caller of interest uses it.

### Account

| Path | Body | Client reads |
|---|---|---|
| `/user/signin` | `email, password, mfa` | `token, email, name, license` |
| `/user/signout` | `token` | (error `Not logged in` is ignored) |
| `/user/info` | `token` | `email, name, license` |
| `/user/authtoken` | `token` | `token, email, name, license` (exchanges a one-time token from a `sync-setup` link) |
| `/user/forgetpass` | `email, captcha: "captcha"` | |
| `/user/resendconfirmation` | `email, next` | |
| `/user/pow-challenge`, `/user/signup` | | exist; not investigated |

Two-factor (login UI @3506262): `mfa` is a 6-digit string, empty on the first attempt. If the
error text contains `2FA code`, the app shows the code field and retries with the same email and
password; `2FA code is incorrect` means the code was wrong.

### Vaults

| Path | Body | Notes |
|---|---|---|
| `/vault/list` | `token, supported_encryption_version` (3) | returns `limit, vaults[], shared[]` |
| `/vault/access` | `token, vault_uid, keyhash, host, encryption_version` | throws if the keyhash is wrong |
| `/vault/regions` | `token, host?` | returns `regions[]` of `{value, name}` |
| `/vault/create` | `token, name, keyhash, salt, region, encryption_version` | keyhash and salt are null for a managed key |
| `/vault/migrate` | `token, vault_uid, keyhash, salt, region, encryption_version` | |
| `/vault/rename` | `token, vault_uid, name` | |
| `/vault/delete` | `token, vault_uid` | |
| `/vault/share/list` | `token, vault_uid` | |
| `/vault/share/invite` | `token, vault_uid, email` | |
| `/vault/share/remove` | `token, vault_uid, share_uid` | |

Vault entry fields the client uses: `id, name, host, salt, encryption_version, password` (present
only for a managed key), `share_uid` (present on shared vaults). `limit === 0` means no Sync
subscription.

Only `signin`, `signout`, `info`, `list` and `access` are implemented in `src/api.js`.

### Subscription and Publish (not implemented)

`/subscription/list {token}`, `/subscription/business {key}`,
`/subscription/sync/signup-mobile {token}`, and `/publish/list`, `/publish/create`,
`/publish/delete`, `/publish/share/{list,invite,remove,accept}`.

`/api/list`, `/api/upload`, `/api/download`, `/api/remove`, `/api/options`, `/api/password`,
`/api/slug(s)`, `/api/site`, `/api/customurl` are **Obsidian Publish** endpoints on
`publish.obsidian.md` or a site's own host (@168000). They are not part of Sync.

## Connecting to a vault

`connect()` @3607969, `unlock()` @3606421, `setup()` @3644225.

1. `POST /vault/list`, pick the vault.
2. Password = the vault's `password` field if present, otherwise ask the user.
3. `key = scrypt(password, vault.salt)` (see CRYPTO.md).
4. `POST /vault/access` with the keyhash. Success means the password is right.
5. Keep `id, name, key, salt, host, encryption_version`. Open the websocket.

## Sync websocket

Class `BO` @3623300.

### Connection

- URL: `wss://<vault.host>` (`getHost()` @3648900). The hostname must end in `.obsidian.md`
  or the client refuses.
- 120 s connect timeout.
- On open the client sends `init`. Until the server answers, any binary frame, unparseable JSON,
  or a reply without `res: "ok"` aborts the connection.

```json
{"op":"init","token":"<account token>","id":"<vault id>","keyhash":"<hex>",
 "version":<int>,"initial":<bool>,"device":"<name>","encryption_version":3}
```

Reply read by the client: `res` (`"ok"`, or `"err"` / `status: "err"` with `msg`), optional
`perFileMax` (bytes; default 199 MiB), optional `userId`.

Error messages the app matches on: `Your subscription to Obsidian Sync has expired`,
`Vault not found`.

### Framing

- Text frames are JSON. Binary frames are file data.
- One request at a time (a queue). A request is a JSON message; its response is the next JSON
  message that is not `pong`, `ready` or `push`. There are no request ids.
- A response with an `err` field is an error. Request timeout is 60 s, after which the client
  disconnects.
- Binary frames are consumed only by `pull`, in order.

### Keepalive

Every 20 s the client checks the time since the last message from the server: over 10 s it sends
`{"op":"ping"}`, over 120 s it disconnects. The server answers `{"op":"pong"}`.

### Server to client

`{"op":"push", ...}`: one file record. Fields the client uses: `uid, path, hash, size, ctime,
mtime, folder, deleted, device, user`. `path` and `hash` are SIV-encrypted and hex-encoded.
`relatedpath` may be present and is not decoded here. `size` is the encrypted size.

`{"op":"ready","version":<int>}`: the server has sent every record newer than the `version` given
in `init`.

### State the client keeps

`version` is the highest record `uid` seen (`onPushedFile` @3648052 sets `version = e.uid`; on
`ready` it is raised to the server's value). It is saved and sent in the next `init`, so the
server replays only newer records. `initial` is true until the first `ready`; while it is true the
client ignores pushed deletions and tags records as `initial`.

### Client to server

**pull** `{"op":"pull","uid":<record uid>}` → `{deleted: true}` or `{size, pieces}` followed by
`pieces` binary frames. Concatenate, then decrypt if non-empty.

**push**

```json
{"op":"push","path":"<siv hex>","relatedpath":"<siv hex or null>","extension":"md",
 "hash":"<siv hex of sha256 hex>","ctime":<ms>,"mtime":<ms>,
 "folder":false,"deleted":false,"size":<encrypted bytes>,"pieces":<n>}
```

- Piece size is 2 MiB of the encrypted blob; `pieces = ceil(size / 2 MiB)`.
- If the reply has `res: "ok"` the client sends no data. Otherwise it sends each piece as a binary
  frame and waits for one JSON reply per piece. **Observed live**:

  | Push | Replies |
  |---|---|
  | Folder, deletion, empty file | `{"res":"ok"}` |
  | File whose content the vault already holds (same hash) | `{"res":"ok"}`, no data wanted |
  | New content, one piece | `{"res":"next"}`, then after the piece `{"op":"ok"}` |
  | New content, three pieces | `{"res":"next"}`, `{"op":"next"}`, `{"op":"next"}`, `{"op":"ok"}` |

  After each accepted push the server sends the record back as a `push` with its new `uid`.
- A folder or a deletion is the same message with `hash: ""`, `ctime: 0`, `mtime: 0`, the
  `folder` / `deleted` flags set, and no `size` or `pieces`.
- A rename is a push of the new path with `relatedpath` set to the old one.
- `extension` is the lowercased text after the last dot of the file name, empty for folders.
- After its own push the client expects the server to echo it as a `push` record and matches it by
  `path, folder, deleted, mtime, hash` so as not to treat it as a remote change.

**Other ops** (each returns one JSON reply):

| Message | Reply fields used |
|---|---|
| `{"op":"deleted","suppressrenames":true}` | `items[]`, each with encrypted `path` |
| `{"op":"history","path":"<siv hex>","last":<uid?>}` | `items[]` with encrypted `path`, `relatedpath` |
| `{"op":"restore","uid":<uid>}` | |
| `{"op":"size"}` | includes `vault_size` |
| `{"op":"usernames"}` | |
| `{"op":"purge"}` | deletes version history; not implemented here |

## Rate limits

**Sign-in** (`/user/signin`), observed 2026-12-26: six failed attempts from one address inside
about 15 minutes were answered normally; the seventh got
`{"error":"Server overloaded, please try again later."}` (HTTP 200). It was still blocked about
five minutes later and had cleared about fifteen minutes after the first block. The exact window,
and whether successful sign-ins count, are unknown. The block applied to a different (fake)
account from the same address, so it is at least partly per address.

Working rule, 75% of the observed ceiling: **at most 4 sign-in attempts per 15 minutes**.
`cli.js login` enforces this locally and refuses a fifth. Sign in once and reuse the saved token;
nothing else in this project signs in.

**Everything else**: no limit observed. The heaviest use so far was 3,467 records listed and
about 45 MB downloaded in one session, and runs of roughly 20 websocket requests in 10 seconds.
That is not evidence there is no limit, only that it was not reached. `e2e/run.js` caps itself at
3 REST calls and 60 websocket requests per run with a pause between requests, and a run uses
about 1 and 18.

## Client sync logic

`_sync()` @3651799. This is what the app does with the transport; `src/` does not implement it.
One call handles at most one file, then the loop calls it again.

State per path: `localFiles[path] = {path, previouspath, ctime, mtime, size, folder, hash,
synchash, synctime}` and `serverFiles[path]` = the last accepted server record. `synchash` is the
hash last uploaded from this device.

**1. Incoming records** (queued by `push` messages), for each record `y` with local file `x` and
previous server record `E`:

- Not allowed by the sync filters, or an illegal file name: accept and skip.
- Local hash equals the record's hash: accept, nothing to do.
- A later queued record exists for the same path: skip this one.
- No local file: download (or nothing, if the record is a deletion).
- Both are folders: apply a deletion only if the local folder is empty.
- Local file unchanged since the last server record (`x.hash === E.hash`): apply the server's
  change, either delete or download.
- Local is a file and remote is a folder: rename the local file to `... (Conflicted copy)`.
- First sync and the server's `mtime` is newer: download.
- Both changed, a `.md` file, and the remote hash differs from `synchash`: three-way merge. Base
  is the previous server record's content, pulled by its `uid`. If the setting is "create
  conflict file" instead, the local text is saved as `<name> (Conflicted copy <device> <time>)`
  and the remote text replaces the file. With no base, the newer `mtime` wins and the local text
  is backed up.
- A JSON file under the config folder: shallow merge, remote keys over local.
- Otherwise: `Rejected server change`, local wins and is uploaded later.

**2. Local changes**, only once `ready` has arrived:

- Server has a path that no longer exists locally: push a deletion, longest path first, files
  before folders.
- Local entry missing on the server, or differing in `ctime`, `mtime`, `size` or `hash`: upload.
  Folders first (shortest path), then the smallest file. Files larger than `perFileMax` are skipped.
- A recently modified file waits before upload: 10 s, 20 s over 10 KiB, 30 s over 100 KiB since
  its last sync (`canSyncLocalFile` @3648700).

**Failures**: a path that fails is retried after `5 s × 2^n`, capped at 5 minutes. Reconnects use
exponential backoff with jitter.

**Downloads** (`syncFileDown` @3661362): the file is re-stat'ed after the pull and the download is
abandoned if it changed locally in the meantime.
