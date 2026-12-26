import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { deriveKey, keyHash, createProvider, cmac, ctr16, newSalt } from '../src/crypto.js';
import { loadBundleCrypto } from './bundle-reference.js';

const ref = loadBundleCrypto();
const skip = ref ? false : 'Obsidian-1.16.2.apk not present';
const buf = (ab) => Buffer.from(ab);
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);

const SALT = '0123456789abcdef0123456789abcdef';
const STRINGS = [
  '', 'a', 'note.md', 'exactly16bytes!!', 'seventeen bytes!!',
  'Daily/2026-12-26.md', 'Ünïcödé/日本語のノート.md', '.obsidian/plugins/x/data.json',
  'a'.repeat(31), 'b'.repeat(32), 'c'.repeat(33), 'deep/'.repeat(60) + 'file.canvas',
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
];

test('AES-CMAC matches the NIST SP 800-38B AES-256 examples', () => {
  const key = Buffer.from('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4', 'hex');
  assert.equal(cmac(key, Buffer.alloc(0)).toString('hex'), '028962f61b7bf89efc6b551f4667d983');
  assert.equal(cmac(key, Buffer.from('6bc1bee22e409f96e93d7e117393172a', 'hex')).toString('hex'),
    '28a7023f452e8f82bd4bf28d8c37c35c');
});

test('ctr16 matches WebCrypto AES-CTR with a 16-bit counter, including wrap', async () => {
  const raw = nodeCrypto.randomBytes(32);
  const key = await nodeCrypto.webcrypto.subtle.importKey('raw', raw, 'AES-CTR', false, ['encrypt']);
  const data = nodeCrypto.randomBytes(16 * 5 + 7);
  for (const tail of ['0000', 'fffe', 'ffff', '7fff']) {
    const counter = Buffer.concat([nodeCrypto.randomBytes(14), Buffer.from(tail, 'hex')]);
    const want = buf(await nodeCrypto.webcrypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 16 }, key, data));
    assert.deepEqual(ctr16(raw, counter, data), want, 'counter tail ' + tail);
  }
});

test('scrypt key derivation matches the app', { skip }, async () => {
  for (const pw of ['correct horse battery staple', 'ｆｕｌｌｗｉｄｔｈ①é pässwörd']) {
    assert.deepEqual(await deriveKey(pw, SALT), buf(await ref.Qv(pw, SALT)));
  }
});

test('keyhash matches the app for versions 0, 2 and 3', { skip }, async () => {
  const key = await deriveKey('pw', SALT);
  for (const v of [0, 2, 3]) assert.equal(keyHash(key, SALT, v), await ref.XS(ab(key), SALT, v));
  assert.equal(keyHash(key, SALT, 3), await ref.mA('pw', SALT, 3));
});

for (const v of [0, 2, 3]) {
  test(`version ${v}: provider matches the app`, { skip }, async () => {
    const key = nodeCrypto.randomBytes(32);
    const mine = createProvider(v, key, SALT);
    const theirs = await ref.gue(v, ab(key), SALT);
    assert.equal(mine.keyHash, theirs.keyHash);
    for (const s of STRINGS) {
      const enc = await theirs.deterministicEncodeStr(s);
      assert.equal(mine.encodeStr(s), enc, 'encode ' + JSON.stringify(s));
      assert.equal(mine.decodeStr(enc), s);
      assert.equal(await theirs.deterministicDecodeStr(mine.encodeStr(s)), s);
    }
    for (const n of [1, 15, 16, 17, 1000, 70000]) {
      const data = nodeCrypto.randomBytes(n);
      assert.deepEqual(buf(await theirs.decrypt(ab(mine.encrypt(data)))), data);
      assert.deepEqual(mine.decrypt(buf(await theirs.encrypt(ab(data)))), data);
    }
  });
}

test('version 3: many random strings encode identically', { skip }, async () => {
  const key = nodeCrypto.randomBytes(32);
  const salt = newSalt();
  const mine = createProvider(3, key, salt);
  const theirs = await ref.gue(3, ab(key), salt);
  for (let i = 0; i < 300; i++) {
    const s = nodeCrypto.randomBytes(i % 90).toString('base64');
    assert.equal(mine.encodeStr(s), await theirs.deterministicEncodeStr(s));
  }
});

test('tampered data is rejected', () => {
  const p = createProvider(3, nodeCrypto.randomBytes(32), SALT);
  const blob = p.encrypt(Buffer.from('hello'));
  blob[blob.length - 1] ^= 1;
  assert.throws(() => p.decrypt(blob));
  const hex = p.encodeStr('note.md');
  const bad = (hex[0] === '0' ? '1' : '0') + hex.slice(1);
  assert.throws(() => p.decodeStr(bad), /verification failure/);
  assert.equal(p.decrypt(Buffer.alloc(12)).length, 0);
});
