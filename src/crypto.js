// Obsidian Sync client-side crypto, matched to app.js from Obsidian 1.16.2.
// Offsets in comments refer to assets/public/app.js in that APK.
import crypto from 'node:crypto';

const SCRYPT_N = 32768, SCRYPT_R = 8, SCRYPT_P = 1, KEY_LEN = 32; // @1714058
const BLOCK = 16;

export const SUPPORTED_ENCRYPTION_VERSION = 3;

const utf8 = (s) => Buffer.from(s, 'utf8');
const hkdf = (key, salt, info) =>
  Buffer.from(crypto.hkdfSync('sha256', key, salt, utf8(info), KEY_LEN));
export const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Password + vault salt string -> 32-byte vault key. Qv() @1714150 */
export function deriveKey(password, salt) {
  const pw = utf8(password.normalize('NFKC'));
  const st = utf8(salt.normalize('NFKC'));
  return new Promise((resolve, reject) => {
    crypto.scrypt(pw, st, KEY_LEN,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 128 * SCRYPT_N * SCRYPT_R * 2 },
      (err, key) => (err ? reject(err) : resolve(key)));
  });
}

/** Keyhash the server checks on /vault/access and on websocket init. XS() @1714560 */
export function keyHash(key, salt, encryptionVersion) {
  switch (encryptionVersion) {
    case 0: return sha256Hex(key);
    case 2:
    case 3: return hkdf(key, utf8(salt), 'ObsidianKeyHash').toString('hex');
    default: throw new Error('Encryption version not supported');
  }
}

/** New vault salt: hex of 16 random bytes, used as a string. ZS() @1716525 */
export const newSalt = () => crypto.randomBytes(16).toString('hex');

// AES-256-GCM, blob = iv(12) || ciphertext || tag(16). yP()/kP() @1334135
function gcmEncrypt(key, data, iv = crypto.randomBytes(12)) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, c.update(data), c.final(), c.getAuthTag()]);
}
function gcmDecrypt(key, blob) {
  if (blob.length < 12) throw new Error('Encrypted data is bad');
  if (blob.length === 12) return Buffer.alloc(0);
  if (blob.length < 28) throw new Error('Encrypted data is bad');
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]);
}

function aesBlock(key, block) {
  const c = crypto.createCipheriv('aes-256-ecb', key, null);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(block), c.final()]);
}

function dbl(block) {
  const out = Buffer.alloc(BLOCK);
  let carry = 0;
  for (let i = BLOCK - 1; i >= 0; i--) {
    out[i] = ((block[i] << 1) | carry) & 0xff;
    carry = block[i] >>> 7;
  }
  if (carry) out[BLOCK - 1] ^= 0x87;
  return out;
}

function xorInto(dst, src) {
  for (let i = 0; i < src.length; i++) dst[i] ^= src[i];
}

/** AES-CMAC (RFC 4493) with a 256-bit key. */
export function cmac(key, msg) {
  const k1 = dbl(aesBlock(key, Buffer.alloc(BLOCK)));
  const k2 = dbl(k1);
  const full = msg.length > 0 && msg.length % BLOCK === 0;
  const n = Math.max(1, Math.ceil(msg.length / BLOCK));
  let x = Buffer.alloc(BLOCK);
  for (let i = 0; i < n - 1; i++) {
    xorInto(x, msg.subarray(i * BLOCK, (i + 1) * BLOCK));
    x = aesBlock(key, x);
  }
  const last = Buffer.alloc(BLOCK);
  const tail = msg.subarray((n - 1) * BLOCK);
  tail.copy(last);
  if (full) xorInto(last, k1);
  else { last[tail.length] = 0x80; xorInto(last, k2); }
  xorInto(x, last);
  return aesBlock(key, x);
}

/**
 * AES-CTR as WebCrypto runs it with `length: 16`: only the low 16 bits of the
 * counter block increment, and they wrap without carrying. The app calls it
 * that way (jS.encryptCtr @1711100), so a standard 128-bit CTR would differ
 * whenever those 16 bits overflow inside one message.
 */
export function ctr16(key, counter, data) {
  const out = Buffer.alloc(data.length);
  const block = Buffer.from(counter);
  let low = block.readUInt16BE(14);
  for (let off = 0; off < data.length; off += BLOCK) {
    block.writeUInt16BE(low, 14);
    const ks = aesBlock(key, block);
    const n = Math.min(BLOCK, data.length - off);
    for (let i = 0; i < n; i++) out[off + i] = data[off + i] ^ ks[i];
    low = (low + 1) & 0xffff;
  }
  return out;
}

/** AES-SIV (RFC 5297) with no associated data. YS @1713100 */
export class AesSiv {
  constructor(macKey, encKey) { this.macKey = macKey; this.encKey = encKey; }

  s2v(plain) {
    const d = cmac(this.macKey, Buffer.alloc(BLOCK));
    let t;
    if (plain.length >= BLOCK) {
      t = Buffer.from(plain);
      xorInto(t.subarray(t.length - BLOCK), d);
    } else {
      t = Buffer.alloc(BLOCK);
      plain.copy(t);
      t[plain.length] = 0x80;
      xorInto(t, dbl(d));
    }
    return cmac(this.macKey, t);
  }

  static counterFrom(v) {
    const q = Buffer.from(v);
    q[q.length - 8] &= 0x7f;
    q[q.length - 4] &= 0x7f;
    return q;
  }

  seal(plain) {
    const v = this.s2v(plain);
    return Buffer.concat([v, ctr16(this.encKey, AesSiv.counterFrom(v), plain)]);
  }

  open(sealed) {
    if (sealed.length < BLOCK) throw new Error('AES-SIV: ciphertext is truncated');
    const v = sealed.subarray(0, BLOCK);
    const plain = ctr16(this.encKey, AesSiv.counterFrom(v), sealed.subarray(BLOCK));
    const check = this.s2v(plain);
    if (!crypto.timingSafeEqual(check, v)) throw new Error('AES-SIV: ciphertext verification failure!');
    return plain;
  }
}

/** Encryption version 0 (legacy). MU @1715024 */
class ProviderV0 {
  constructor(key) {
    this.encryptionVersion = 0;
    this.keyHash = sha256Hex(key);
    this.key = key;
  }
  encodeStr(str) {
    const data = utf8(str);
    const iv = crypto.createHash('sha256').update(data).digest().subarray(0, 12);
    return gcmEncrypt(this.key, data, iv).toString('hex');
  }
  decodeStr(hex) { return gcmDecrypt(this.key, Buffer.from(hex, 'hex')).toString('utf8'); }
  encrypt(data) { return gcmEncrypt(this.key, data); }
  decrypt(blob) { return gcmDecrypt(this.key, blob); }
}

/** Encryption versions 2 and 3. TU @1716290 */
class ProviderV2 {
  constructor(key, salt, version) {
    const s = utf8(salt);
    this.encryptionVersion = version;
    this.keyHash = hkdf(key, s, 'ObsidianKeyHash').toString('hex');
    this.siv = new AesSiv(hkdf(key, s, 'ObsidianAesSivMac'), hkdf(key, s, 'ObsidianAesSivEnc'));
    this.gcmKey = hkdf(key, Buffer.alloc(0), 'ObsidianAesGcm');
  }
  /** Deterministic encryption for paths and content hashes. */
  encodeStr(str) { return this.siv.seal(utf8(str)).toString('hex'); }
  decodeStr(hex) { return this.siv.open(Buffer.from(hex, 'hex')).toString('utf8'); }
  encrypt(data) { return gcmEncrypt(this.gcmKey, data); }
  decrypt(blob) { return gcmDecrypt(this.gcmKey, blob); }
}

/** gue() @1714440 */
export function createProvider(encryptionVersion, key, salt) {
  if (key.length !== KEY_LEN) throw new Error('Invalid encryption key');
  switch (encryptionVersion) {
    case 0: return new ProviderV0(key);
    case 2:
    case 3: return new ProviderV2(key, salt, encryptionVersion);
    default: throw new Error('Encryption version not supported');
  }
}
