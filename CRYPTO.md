# Encryption

Everything here is **from code**: Obsidian 1.16.2 Android, `assets/public/app.js`. Offsets are
character offsets into that file. The implementation in `src/crypto.js` is tested byte for byte
against these functions (`test/crypto.test.js`).

## Vault key

`Qv(password, salt)` @1714150

```js
async function Qv(o,t){o=o.normalize("NFKC"),t=t.normalize("NFKC"); ...
  e.scrypt(Buffer.from(o,"utf8"),Buffer.from(t,"utf8"),mue,nIe, ...)
// mue=32, CU=32768, SU=8, fue=1, nIe={N:CU,r:SU,p:fue,maxmem:128*CU*SU*2}
```

- scrypt, N = 32768, r = 8, p = 1, 32-byte output.
- Password and salt are both NFKC-normalised, then UTF-8 encoded.
- The salt is a **string**. A new one is the hex of 16 random bytes (`ZS()` @1716525), and that
  32-character string is what gets hashed. It is never decoded to bytes.
- The salt comes from the vault's entry in `/vault/list`.
- The password is either the one the user chose, or, for a vault with a managed key, the
  `password` field that `/vault/list` returns for that vault (`connect()` @3607969).

The 32-byte result is the vault key. The app stores it; it does not store the password.

## Encryption versions

`gue(version, key, salt)` @1714440 picks the scheme. Version 0 is legacy, 2 and 3 share one
implementation, 1 does not exist. The app declares support for up to 3 (`Fp=3, QS=3`) and creates
new vaults as 3. A vault's version is the `encryption_version` in its `/vault/list` entry.

## Keyhash

`XS(key, salt, version)` @1714560. Sent to `/vault/access`, `/vault/create` and in the websocket
`init`; it lets the server reject a wrong password without knowing the key.

| Version | Keyhash |
|---|---|
| 0 | hex( SHA-256(key) ) |
| 2, 3 | hex( HKDF-SHA-256(ikm = key, salt = UTF-8(salt string), info = `ObsidianKeyHash`, 32 bytes) ) |

64 hex characters, no truncation.

## Versions 2 and 3

`TU.init(key, salt, version)` @1716290. Four subkeys, all HKDF-SHA-256 from the vault key, 32 bytes:

| Subkey | HKDF salt | HKDF info | Used for |
|---|---|---|---|
| keyhash | UTF-8(salt string) | `ObsidianKeyHash` | exported as the keyhash |
| SIV MAC | UTF-8(salt string) | `ObsidianAesSivMac` | AES-CMAC in S2V |
| SIV encryption | UTF-8(salt string) | `ObsidianAesSivEnc` | AES-CTR |
| content | empty | `ObsidianAesGcm` | AES-256-GCM |

### File content

`yP` / `kP` @1334135. AES-256-GCM, random 12-byte IV, no associated data.

```
blob = IV (12 bytes) || ciphertext || tag (16 bytes)
```

- Empty content is not encrypted at all: a zero-length file is pushed as zero bytes
  (`push()` @3627590: `l.byteLength>0&&(l=await ...encrypt(l))`), and a zero-length download is
  returned as is.
- On decrypt, a blob shorter than 12 bytes is an error and a blob of exactly 12 bytes decodes to
  empty.
- The whole file is one GCM message. It is split into 2 MiB pieces only for transport.

### Paths and hashes

`deterministicEncodeStr` / `deterministicDecodeStr` on `TU`, backed by `YS` @1713100.

AES-SIV as in RFC 5297 with **no associated data**, output hex-encoded:

```
V  = S2V(macKey, plaintext)              # 16 bytes
Q  = V with bit 63 and bit 31 cleared    # pue(): o[len-8]&=127, o[len-4]&=127
C  = AES-CTR(encKey, counter = Q, plaintext)
out = hex( V || C )
```

- S2V with a single string: `D = CMAC(0^128)`; if the plaintext is 16 bytes or longer,
  `T = plaintext` with its last 16 bytes XORed with `D`; otherwise `T = dbl(D) XOR pad(plaintext)`;
  `V = CMAC(T)`.
- CMAC is built from AES-CBC with a zero IV (`KS.encryptBlock`), which is AES-CMAC with a
  256-bit key.
- **Counter width.** The app calls WebCrypto with `{name:"AES-CTR", counter, length:16}`
  (`jS.encryptCtr`), so only the low 16 bits of the counter block increment and they wrap without
  carry. Standard 128-bit CTR gives different output whenever those bits overflow inside one
  string (roughly blocks/65536 of the time). `ctr16()` reproduces the app's behaviour and is tested
  against WebCrypto including the wrap.

Used for: file `path`, `relatedpath` (previous path on rename), and the content `hash`.

The content hash is `hex(SHA-256(plaintext bytes))` (`Ua()` @1334614, called in `_sync` before
`push`), and that 64-character string is then SIV-encrypted like a path.

Being deterministic, equal paths and equal file contents produce equal ciphertexts for the server.

### What the server sees in the clear

From the `push` message: the file's lowercased `extension`, `ctime`, `mtime`, encrypted `size`,
`folder` and `deleted` flags, and the device name.

## Version 0

`MU` @1715024.

- Content: AES-256-GCM with the vault key itself, same blob layout.
- Paths and hashes: AES-256-GCM with the vault key and IV = first 12 bytes of
  SHA-256(UTF-8 plaintext), blob hex-encoded.
