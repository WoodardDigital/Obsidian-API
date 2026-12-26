import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import { ObsidianApi, deriveKey, keyHash, createProvider, newSalt, FolderSync, isSyncablePath } from '../src/index.js';
import { createSyncServer } from '../server/server.js';

async function setup() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'osync-'));
  const srv = createSyncServer({ dataDir: path.join(tmp, 'data') });
  srv.addUser('me@example.com', 'Me', 'pw');
  const addr = await srv.listen(0);
  const server = `http://127.0.0.1:${addr.port}`;
  const api = new ObsidianApi({ baseUrl: server });
  const { token } = await api.signin('me@example.com', 'pw');
  const salt = newSalt(), key = await deriveKey('vault-pw', salt);
  const v = await api.createVault(token, 'T', { keyhash: keyHash(key, salt, 3), salt });
  const provider = createProvider(3, key, salt);
  const client = (name) => new FolderSync({
    dir: path.join(tmp, name), provider, stateFile: path.join(tmp, name + '.state.json'),
    vault: { host: v.host, token, vaultId: v.id, server, device: name },
  });
  const read = (name, p) => fs.readFile(path.join(tmp, name, p), 'utf8');
  const write = async (name, p, text, ageMs = 5000) => {
    const f = path.join(tmp, name, p);
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, text);
    const t = new Date(Date.now() - ageMs); // look settled, so the test need not wait
    await fs.utimes(f, t, t);
  };
  const ls = async (name) => (await fs.readdir(path.join(tmp, name), { recursive: true })).map((x) => x.split(path.sep).join('/')).sort();
  return { tmp, srv, api, token, v, client, read, write, ls, done: async () => { await srv.close(); await fs.rm(tmp, { recursive: true, force: true }); } };
}

test('path filter', () => {
  for (const ok of ['a.md', 'A/b c.md', 'x/y/z']) assert.equal(isSyncablePath(ok), true, ok);
  for (const bad of ['', '/abs', '../x', 'a/../b', 'a//b', '.obsidian/app.json', 'a/.hidden', 'a\\b', 'a/./b']) assert.equal(isSyncablePath(bad), false, bad);
});

test('two folders converge through the self-hosted server', async () => {
  const t = await setup();
  try {
    await t.write('a', 'Notes/One.md', 'one');
    await t.write('a', 'Two.md', 'two');
    await t.write('a', '.obsidian/app.json', '{}');
    await fs.mkdir(path.join(t.tmp, 'a', 'Empty dir'), { recursive: true });
    await t.client('a').syncOnce();
    await t.client('b').syncOnce();
    assert.deepEqual(await t.ls('b'), ['Empty dir', 'Notes', 'Notes/One.md', 'Two.md']); // hidden config not synced
    assert.equal(await t.read('b', 'Notes/One.md'), 'one');

    // edit on b, delete on b, new on b -> a
    await t.write('b', 'Notes/One.md', 'one, edited on b');
    await fs.unlink(path.join(t.tmp, 'b', 'Two.md'));
    await t.write('b', 'Three.md', 'three');
    await t.client('b').syncOnce();
    await t.client('a').syncOnce();
    assert.equal(await t.read('a', 'Notes/One.md'), 'one, edited on b');
    assert.deepEqual((await t.ls('a')).filter((x) => !x.startsWith('.')), ['Empty dir', 'Notes', 'Notes/One.md', 'Three.md']);

    // rename on a (new path + delete) -> b
    await fs.rename(path.join(t.tmp, 'a', 'Three.md'), path.join(t.tmp, 'a', 'Notes', 'Renamed.md'));
    await t.client('a').syncOnce();
    await t.client('b').syncOnce();
    assert.deepEqual(await t.ls('b'), ['Empty dir', 'Notes', 'Notes/One.md', 'Notes/Renamed.md']);

    // conflicting edits: both versions survive on both sides
    await t.write('a', 'Notes/One.md', 'version from a');
    await t.write('b', 'Notes/One.md', 'version from b');
    await t.client('a').syncOnce();
    await t.client('b').syncOnce();
    await t.client('a').syncOnce();
    const onB = await t.ls('b');
    const copy = onB.find((x) => x.includes('Conflicted copy'));
    assert.ok(copy, 'conflicted copy exists');
    assert.equal(await t.read('b', 'Notes/One.md'), 'version from a');
    assert.equal(await t.read('b', copy), 'version from b');
    assert.deepEqual((await t.ls('a')).filter((x) => !x.startsWith('.')), onB);
    assert.equal(await t.read('a', copy), 'version from b');

    // a second run with nothing changed does nothing
    const logs = [];
    const idle = t.client('a'); idle.log = (m) => logs.push(m);
    await idle.syncOnce();
    assert.deepEqual(logs, []);
  } finally { await t.done(); }
});

test('an emptied folder does not wipe the vault', async () => {
  const t = await setup();
  try {
    for (let i = 0; i < 15; i++) await t.write('a', `n${i}.md`, 'x' + i);
    await t.client('a').syncOnce();
    for (let i = 0; i < 15; i++) await fs.unlink(path.join(t.tmp, 'a', `n${i}.md`));
    await assert.rejects(t.client('a').syncOnce(), /Refusing to continue/);
    await t.client('b').syncOnce();
    assert.equal((await t.ls('b')).length, 15);
  } finally { await t.done(); }
});

test('large file and deletion of a remotely changed file', async () => {
  const t = await setup();
  try {
    const big = nodeCrypto.randomBytes(3 * 1024 * 1024 + 17);
    await fs.mkdir(path.join(t.tmp, 'a'), { recursive: true });
    await fs.writeFile(path.join(t.tmp, 'a', 'big.bin'), big);
    const old = new Date(Date.now() - 5000); await fs.utimes(path.join(t.tmp, 'a', 'big.bin'), old, old);
    await t.write('a', 'keep.md', 'v1');
    await t.client('a').syncOnce();
    await t.client('b').syncOnce();
    assert.ok((await fs.readFile(path.join(t.tmp, 'b', 'big.bin'))).equals(big));
    // a deletes keep.md while b edits it: the edit wins and comes back to a
    await fs.unlink(path.join(t.tmp, 'a', 'keep.md'));
    await t.write('b', 'keep.md', 'v2 from b');
    await t.client('a').syncOnce();
    await t.client('b').syncOnce();
    await t.client('a').syncOnce();
    assert.equal(await t.read('a', 'keep.md'), 'v2 from b');
  } finally { await t.done(); }
});

test('a symbolic link inside the folder is not followed', async () => {
  const t = await setup();
  try {
    await t.write('A', 'Linked/secret.md', 'from A');
    await t.client('A').syncOnce();
    // B has a link where the vault has a folder; it points outside the synced folder.
    const outside = path.join(t.tmp, 'outside');
    await fs.mkdir(outside);
    await fs.mkdir(path.join(t.tmp, 'B'));
    await fs.symlink(outside, path.join(t.tmp, 'B', 'Linked'));
    await assert.rejects(t.client('B').syncOnce(), /symbolic link/);
    assert.deepEqual(await fs.readdir(outside), []);
    // Nothing was deleted from the vault as a side effect.
    await t.client('C').syncOnce();
    assert.equal(await t.read('C', 'Linked/secret.md'), 'from A');
  } finally { await t.done(); }
});
