import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import { createProvider, sha256Hex } from '../src/crypto.js';
import { SyncConnection, openVault, hostToUrl } from '../src/sync.js';
import { startMockServer } from './mock-server.js';

const SALT = 'feedfacefeedfacefeedfacefeedface';
const provider = () => createProvider(3, Buffer.alloc(32, 7), SALT);
const base = (srv) => ({ host: srv.host, token: 'tok', vaultId: 'vault1', allowLocal: true, origin: 'http://localhost' });

test('only *.obsidian.md hosts are accepted', () => {
  assert.equal(hostToUrl('sync-12.obsidian.md').href, 'wss://sync-12.obsidian.md/');
  assert.throws(() => hostToUrl('evil.example.com'));
  assert.throws(() => hostToUrl('obsidian.md.evil.com'));
  assert.throws(() => hostToUrl('127.0.0.1:3003'));
});

test('a self-hosted server only unlocks its own hostname', () => {
  assert.equal(hostToUrl('sync.example.org', { server: 'https://sync.example.org' }).href, 'wss://sync.example.org/');
  assert.equal(hostToUrl('10.0.0.5:3000', { server: 'http://10.0.0.5:3000' }).href, 'ws://10.0.0.5:3000/');
  assert.equal(hostToUrl('sync-12.obsidian.md', { server: 'http://10.0.0.5:3000' }).href, 'wss://sync-12.obsidian.md/');
  assert.throws(() => hostToUrl('other.example.org', { server: 'https://sync.example.org' }));
  assert.throws(() => hostToUrl('sync.example.org.evil.com', { server: 'https://sync.example.org' }));
});

test('push, list, pull, delete against the mock server', async () => {
  const p = provider();
  const srv = await startMockServer({ keyhash: p.keyHash });
  try {
    const a = await openVault(p, { ...base(srv), device: 'test-a' });
    assert.equal(a.files.size, 0);
    assert.equal(a.version, 0);
    assert.equal(a.conn.userId, 7);
    assert.equal(srv.seenOrigins[0], 'http://localhost');
    assert.equal(a.conn.perFileMax, 5 * 1024 * 1024);

    const small = Buffer.from('# Hello\n');
    const big = nodeCrypto.randomBytes(2 * 1024 * 1024 + 4321); // forces two upload pieces
    await a.conn.pushFile('Notes/Hello.md', small, { ctime: 1, mtime: 2 });
    await a.conn.pushFile('big.BIN', big);
    await a.conn.pushFile('empty.md', Buffer.alloc(0));
    await a.conn.pushFolder('Notes');
    a.conn.disconnect();

    // What reached the server is opaque: no plaintext path, extension in the clear.
    const first = srv.records[0];
    assert.notEqual(first.path, 'Notes/Hello.md');
    assert.equal(first.extension, 'md');
    assert.equal(srv.records[1].extension, 'bin');
    assert.equal(first.data.length, small.length + 28);
    assert.equal(p.decodeStr(first.hash), sha256Hex(small));

    const seen = [];
    const b = await openVault(p, { ...base(srv), onPush: (r) => seen.push(r) });
    assert.deepEqual([...b.files.keys()].sort(), ['Notes', 'Notes/Hello.md', 'big.BIN', 'empty.md']);
    assert.equal(b.version, 4);
    const rec = b.files.get('Notes/Hello.md');
    assert.equal(rec.hash, sha256Hex(small));
    assert.deepEqual(await b.conn.pull(rec.uid), small);
    assert.deepEqual(await b.conn.pull(b.files.get('big.BIN').uid), big);
    assert.equal((await b.conn.pull(b.files.get('empty.md').uid)).length, 0);

    await b.conn.remove('Notes/Hello.md');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].path, 'Notes/Hello.md');
    assert.equal(seen[0].deleted, true);
    assert.equal(await b.conn.pull(seen[0].uid), null);
    assert.equal((await b.conn.listDeleted())[0].path, 'Notes/Hello.md');
    assert.equal((await b.conn.listHistory('Notes/Hello.md')).items.length, 2);
    b.conn.disconnect();

    // Resuming from a version only returns newer records.
    const c = await openVault(p, { ...base(srv), version: 4 });
    assert.deepEqual([...c.files.keys()], ['Notes/Hello.md']);
    assert.equal(srv.seenInits.at(-1).initial, false);
    c.conn.disconnect();
  } finally { await srv.close(); }
});

test('a wrong key is rejected at init', async () => {
  const srv = await startMockServer({ keyhash: provider().keyHash });
  try {
    const wrong = createProvider(3, Buffer.alloc(32, 9), SALT);
    const conn = new SyncConnection(wrong, { allowLocal: true });
    await assert.rejects(conn.connect({ host: srv.host, token: 'tok', vaultId: 'vault1' }), /Failed to authenticate/);
    assert.equal(conn.connected, false);
  } finally { await srv.close(); }
});
