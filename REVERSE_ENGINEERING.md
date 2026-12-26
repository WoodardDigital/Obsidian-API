# How Obsidian Sync was reverse engineered

This is the account of how the Sync protocol and its encryption were recovered from the Obsidian
Android app (1.16.2), how a clean client was rebuilt from that, and how each part was proven. The
findings themselves are in [PROTOCOL.md](PROTOCOL.md) and [CRYPTO.md](CRYPTO.md); the evidence
status of every claim is in [VERIFICATION.md](VERIFICATION.md).

The work was done on 2026-12-26.

## 1. Ground rules

- The only authority is the shipped app. Nothing is assumed from how such a protocol "usually"
  works.
- Every claim is labelled **from code** (with the string that locates it), **observed live**, or
  **unverified**.
- A round trip against your own code proves nothing about interoperability. Nothing is called
  working until it has been compared with the app's own code or has talked to the real service.
- Only an existing account is used. Sign-up and its proof of work are out of scope.
- Reads first. Writes only to a disposable vault, apart from one authorised test note.
- Secrets are never printed or logged.

## 2. Taking the app apart

### What the APK is

`Obsidian-1.16.2.apk` is a Capacitor app: a native Android shell around a web app. Unzipping it
gives the whole client as JavaScript under `assets/public/`:

| File | Size | What |
|---|---|---|
| `app.js` | 3.85 MB | The entire app, minified, effectively one line |
| `worker.js` | 200 KB | Worker code |
| `obsidianJSContext.js` | 192 KB | JS context helper |
| `lib/…` | | Third-party libraries (CodeMirror, pdf.js, MathJax and so on) |

`capacitor.config.json` mattered later: `"androidScheme": "http"` means the webview is served from
`http://localhost`, so that is the `Origin` its requests carry, and `appendUserAgent` is
`obsidian/1.16.2`.

No native decompilation was needed. Everything about Sync is in `app.js`.

### Technique

- **Count strings first.** Before reading any code, count the occurrences of candidate
  primitives: `PBKDF2` 0, `scrypt` 3, `HKDF` 7, `AES-SIV` 2, `wss://` 1. That settles the broad
  design (scrypt, HKDF, a deterministic cipher, a websocket) before a line is read.
- **Read by offset.** Ordinary `grep` with context is useless on a 3.85 MB line. Two tiny scripts
  did the work instead: one prints N characters either side of each regex match, one prints a
  character range.
- **Anchor on string literals, not names.** Minified names (`yr`, `TU`, `Qv`) change every build.
  Strings like `"ObsidianKeyHash"`, `"/vault/access"` and `op:"init"` do not. Every finding is
  recorded with the literal that locates it.
- **Follow the callers.** From `"/vault/access"` to the function that calls it, to the modal that
  calls that. This gave the whole connect flow, including the detail that managed-key vaults
  carry their password in the vault listing.
- **Check what a string belongs to.** `/api/upload`, `/api/download` and `/api/list` are in the
  bundle and look like file sync. Reading their caller shows `obs-token` headers and a publish
  site id: they are Obsidian Publish. Sync is the websocket.

### Map of the bundle

Character offsets into `app.js` for 1.16.2:

| Offset | Minified name | What it is |
|---|---|---|
| 164400 | `yr` | REST client: POST JSON to `api.obsidian.md`, throw on an `error` key |
| 164700 to 166700 | `YZ`, `HE`, `nJ`, `a4`, … | One small function per REST endpoint |
| 168000 | `z0`, `yJ`, `kJ` | Obsidian Publish API (`/api/*`) |
| 1101844 | `Ac`, `Qr`, `Rr`, `wC`, `ba` | Byte helpers: UTF-8 encode/decode, hex encode/decode |
| 1334043 | `Fse`, `yP`, `kP`, `Ua`, `oS` | AES-GCM encrypt/decrypt, SHA-256 |
| 1710324 | `GS`, `Wr`, `jS`, `KS`, `$S`, `YS` | AES-SIV: block type, CTR, CBC-as-CMAC, CMAC, SIV |
| 1714058 | `Qv` | scrypt key derivation |
| 1714440 | `gue`, `XS` | Pick an encryption provider; compute a keyhash |
| 1715024 | `MU` | Encryption version 0 provider |
| 1716290 | `TU` | Encryption version 2/3 provider |
| 1716525 | `ZS`, `mA`, `LU` | New salt; password to keyhash; vault access check |
| 3506262 | | Login UI, including the 2FA retry |
| 3606421 | `YQ` | "Unlock encrypted vault" modal |
| 3607969 | `kE.connect` | Connect to a remote vault |
| 3621607 | | Sync file filter (what is allowed to sync) |
| 3623300 | `BO` | The websocket client |
| 3644225 | `NO.setup` | Sync plugin: store vault id, key, salt, host |
| 3648052 | `onPushedFile` | Handle a pushed record; version tracking |
| 3651099 | `asyncGetServer` | Connect and reconnect logic |
| 3651799 | `_sync` | The reconciliation loop |
| 3661362 | `syncFileDown` | Download one file safely |

## 3. What was found

**Getting in.** `POST /user/signin` with email, password and a 2FA code returns an account token.
`POST /vault/list` returns the vaults, each with an id, a host, a salt and an encryption version.
A managed-key vault also carries its password in that listing.

**Getting the key.** scrypt (N=32768, r=8, p=1) over the password and salt gives a 32-byte vault
key. A keyhash derived from that key goes to `POST /vault/access`; the server says yes or no
without ever seeing the key.

**Talking to the vault.** Open `wss://<vault host>`, send `init` with the token, vault id, keyhash
and the last version seen. The server replies `ok`, streams one `push` message per file record,
then says `ready`. After that it is request and response: `pull` a record by its uid and receive
binary frames; `push` a record and, if the server wants the data, send it in 2 MiB pieces.

**What is encrypted.** File paths and content hashes are encrypted deterministically (AES-SIV in
the current scheme), which is what lets the server match and deduplicate without reading
anything. Content is AES-256-GCM. What the server still sees: each file's extension, encrypted
size and timestamps, whether a record is a folder or a deletion, and device names.

### The detail that would have caused rare, baffling bugs

The app runs AES-CTR inside AES-SIV with WebCrypto's `length: 16`, meaning only the low 16 bits of
the counter increment, and they wrap without carrying. A textbook SIV uses a full-width counter.
The two agree except when those 16 bits overflow in the middle of a string, about one path in
several thousand. A standard library would have produced a client that worked in every test and
then, occasionally, could not find a file. The client reproduces the app's behaviour and has a
test for the wrap.

## 4. Rebuilding the client

Plain Node, ES modules, no dependencies (Node 22.4+ has `WebSocket` built in).

| File | What |
|---|---|
| `src/crypto.js` | scrypt, keyhash, AES-CMAC, the 16-bit CTR, AES-SIV, GCM blobs, providers for versions 0 and 2/3 |
| `src/api.js` | Sign-in, sign-out, user info, vault list, vault access, vault create |
| `src/sync.js` | The websocket client and `openVault()` |
| `src/folder-sync.js` | Two-way sync between a folder and a vault |
| `cli.js` | Command-line tool |
| `server/` | Self-hosted sync server |
| `test/` | Offline tests and a mock vault server |
| `e2e/run.js` | Live end-to-end test |

Safety choices built in:

- The websocket client refuses any host not ending in `.obsidian.md`, as the app does, so a token
  cannot be sent elsewhere. A self-hosted server unlocks its own hostname only.
- Server-supplied paths that are absolute or contain `..` are rejected, so a hostile record cannot
  write outside the target folder. Tested with a planted `../escape.md`. The folder sync also
  stops rather than write through a symbolic link.
- Commands that change a vault refuse to run without `--yes`.
- Passwords are prompted with echo off or read from the environment, and never stored. The
  session file holds the token and the derived key, mode 0600.
- `cli.js login` refuses a fifth sign-in attempt in 15 minutes (section 7).

## 5. Proving the encryption offline

The strongest check available without a server: **run Obsidian's own code and compare.**

`test/bundle-reference.js` unzips `app.js` from the APK at test time, cuts out four slices by
string anchor (the byte helpers, the GCM helpers, and the SIV / scrypt / provider classes), and
evaluates them in a Node `vm` context that exposes only WebCrypto and Node's scrypt. The tests
then call the app's real functions and compare with the clean implementation:

| Test | Result |
|---|---|
| AES-CMAC against the NIST SP 800-38B AES-256 examples | pass |
| 16-bit CTR against WebCrypto, counters ending `0000`, `7fff`, `fffe`, `ffff` | pass |
| scrypt key vs the app's `Qv`, including a full-width Unicode password | pass |
| Keyhash vs the app's `XS` for versions 0, 2, 3 | pass |
| Path encryption vs the app, 13 chosen strings plus 300 random, both directions | pass |
| Content encryption: each side decrypts the other's output, 1 byte to 70 KB | pass |
| Tampered ciphertext is rejected | pass |

This proves the client computes exactly what the app computes. It does not prove the server
agrees, which is what the live tests were for.

A mock vault server (`test/mock-server.js`) exercised the client's framing: connect, list,
multi-piece upload and download, delete, resume from a version, wrong-key rejection. Its replies
were guesses at first and were later corrected to match the real server.

## 6. Live testing, in order

### Sign-in

A wrong password gets `{"error":"Login failed, please double check your email and password."}`,
the same with and without an `Origin` header. With the right password, the 2FA code can be sent in
the first request; the server does not require an empty first attempt.

### Reading a long-standing vault (version 0, own password)

| Check | Result |
|---|---|
| `/vault/list` | A mix of version 0 and version 3 vaults, own-password and managed-key |
| `/vault/access` with the derived keyhash | Accepted. First end-to-end proof of the scrypt derivation |
| Websocket handshake, `init`, listing, `ready` | 3,467 live entries listed and their paths decrypted |
| Download 5 files, 1 byte to 37.8 MB | SHA-256 of each decrypted file equals the server's (decrypted) hash. Encrypted size is always plaintext + 28 |
| `size`, `history`, `deleted`, `usernames` | All answered |

Only counts, sizes and pass/fail were printed during these checks, never note names or contents.

### First write

One new test note was uploaded to that vault after checking no file of that name existed. It read
back identical, and the owner confirmed it in the Obsidian app with a non-ASCII line intact. This
also revealed the server's real replies to an upload.

### A disposable vault (version 3, managed key)

| Operation | Server replies | Result |
|---|---|---|
| Unlock, list | | Keyhash accepted, AES-SIV paths decrypted |
| Create folder | `{"res":"ok"}` | ok |
| Upload note | `{"res":"next"}` then `{"op":"ok"}` | read back identical |
| Upload note with non-ASCII name | `{"res":"ok"}` (same content already held) | read back identical |
| Upload empty file | `{"res":"ok"}` | 0 bytes back |
| Upload 5 MiB in three pieces | `{"res":"next"}`, `{"op":"next"}` ×2, `{"op":"ok"}` | read back identical |
| Upload the same 5 MiB under another name | `{"res":"ok"}`, no data sent | deduplicated by hash |
| Rename (push new path with old path attached, then delete old) | `{"res":"ok"}` each | history shows the old name |
| Delete file, delete folder | `{"res":"ok"}` | gone |

Then the end-to-end script (`npm run e2e`) ran the same set in a fresh timestamped folder, read
everything back on a second connection and cleaned up: 16 of 16 checks, 1 REST call, 18 websocket
requests, no sign-ins.

### Live changes from the app

With `node cli.js watch` running, the owner worked in the test vault in the Obsidian app for about
a minute. The client received 15 pushes: a note created, renamed and edited, another note renamed,
a settings file changed, a file deleted. The note downloaded through the client matched what had
been typed.

What this showed about the app's behaviour: it uploads a file being edited about every 10
seconds; a rename reaches other clients as a deletion plus a new record about 100 ms apart; and
the app syncs its own settings files.

### Folder sync

Two empty folders were synced to the disposable vault in one-shot passes and stayed identical to
each other and to the vault through create, edit, delete, rename, folder delete, a conflicting
edit and an edit against a deletion. The table is in VERIFICATION.md.

## 7. The rate limit

Found by accident while debugging a failed sign-in.

- Six sign-in attempts in a few minutes were all answered normally.
- The seventh got `{"error":"Server overloaded, please try again later."}` with HTTP 200.
- It was still blocked about five minutes later, for a different account name too, so the block
  is at least partly per address.
- About fifteen minutes after the first block, a sign-in succeeded.

The exact window and whether successful sign-ins count are unknown; it was not measured further,
on purpose.

**Rule adopted: 75% of the observed ceiling, so at most 4 sign-in attempts per 15 minutes.**
`cli.js login` enforces it. The end-to-end test never signs in. Nothing else showed a limit, up to
a 3,467-entry listing, about 45 MB of downloads, and about 20 requests in 10 seconds, but that was
never pushed to failure.

## 8. Self-hosted sync

The stretch goal: could this talk to a server of one's own? A modified APK would need two changes
(the API base URL, assembled at offset 164100, and the websocket's refusal of any host not ending
in `.obsidian.md`, at 3624775). That was not built. The goal was instead met as an application
that uses a dedicated server, which needs no modified app.

| Piece | What it is |
|---|---|
| `server/ws.js` | A small websocket server (handshake and framing), no dependencies |
| `server/server.js` | The sync server: accounts, vaults, records and blobs in SQLite plus files |
| `server/cli.js` | `serve`, `add-user`, `passwd`, `users` |
| `src/folder-sync.js` | Two-way sync between a folder and a vault |
| CLI additions | `login --server=URL`, `--profile=NAME`, `create-vault`, `sync <dir>` |

The server was written from the protocol notes and from the replies Obsidian's server had been
observed to send, so the existing client and its end-to-end test doubled as the server's test
suite. It passes the same 16 end-to-end checks.

- **The server never sees plaintext** for own-password vaults; it stores what clients send. A
  search of its database and blob store for a note's text found nothing. Managed-key vaults are
  the exception: the server generates and keeps their password, as Obsidian's does.
- **The client will not send a token to a host nobody chose.**
- **The folder sync refuses to mass-delete.** If most of the previously synced files are missing
  at startup (wrong or unmounted folder), it stops instead of deleting them from the vault.
- **Conflicts keep both versions.** No merge was attempted.

Details are in [SELF_HOSTING.md](SELF_HOSTING.md).

## 9. Mistakes worth knowing about

- **Trusting a self-test.** Encrypting and decrypting with your own code always passes. Only the
  comparison with the app's code and the real server meant anything.
- **Assuming REST.** Finding `/api/upload` in the bundle is not the same as it being Sync.
- **Guessing the cause of a login failure.** It looked like missing 2FA support or a missing
  header. It was a mistyped password. Probing to find out cost a rate-limit lockout.
- **A vault that did not exist.** "Create a vault" in the app makes a local vault only. The remote
  one has to be created under Settings → Sync.

## 10. Limits

- **Not proven:** the real Obsidian app has never been pointed at the self-hosted server. The
  folder sync's continuous mode has only run against the self-hosted server.
- **Not built:** the app's three-way merge of conflicting notes. Its reconciliation loop is
  described in PROTOCOL.md and INTEGRATION.md.
- **Not exercised against Obsidian's service:** shared vaults, creating or deleting vaults,
  restoring an old version, purge.
- **Version drift.** All of this is Obsidian 1.16.2 on 2026-12-26. The protocol is private and can
  change.
