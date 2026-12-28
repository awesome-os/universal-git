import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createB8pCasStore,
  createGitStorageAdapter,
  createUniversalGitDb,
  type StoragePort,
} from '../src/index.mts';

const enc = new TextEncoder();
const dec = new TextDecoder();

test('storage-adapter-git conforms to StoragePort with in-memory fallback', async () => {
  const store: StoragePort = createGitStorageAdapter();
  assert.equal(store.scheme, 'git');

  assert.equal(await store.get('missing'), null);
  assert.equal(await store.has('missing'), false);
  assert.equal(await store.delete('missing'), false);
  assert.deepEqual(await store.list(), []);

  const refA = await store.put('docs/zeta.md', enc.encode('zeta'));
  const refB = await store.put('docs/alpha.md', enc.encode('alpha'));
  const refC = await store.put('src/index.mts', enc.encode('export {};'));
  assert.equal(refA, 'docs/zeta.md');
  assert.equal(refB, 'docs/alpha.md');
  assert.equal(refC, 'src/index.mts');

  assert.equal(await store.has('docs/alpha.md'), true);
  assert.equal(dec.decode((await store.get('docs/alpha.md'))!), 'alpha');
  assert.deepEqual(await store.list(), ['docs/alpha.md', 'docs/zeta.md', 'src/index.mts']);
  assert.deepEqual(await store.list('docs/'), ['docs/alpha.md', 'docs/zeta.md']);
  assert.deepEqual(await store.list('none/'), []);

  // Overwrite
  await store.put('docs/alpha.md', enc.encode('alpha-v2'));
  assert.equal(dec.decode((await store.get('docs/alpha.md'))!), 'alpha-v2');
  assert.deepEqual(await store.list('docs/'), ['docs/alpha.md', 'docs/zeta.md']);

  // Delete
  assert.equal(await store.delete('docs/zeta.md'), true);
  assert.equal(await store.delete('docs/zeta.md'), false);
  assert.equal(await store.has('docs/zeta.md'), false);
  assert.equal(await store.get('docs/zeta.md'), null);
  assert.deepEqual(await store.list('docs/'), ['docs/alpha.md']);
});

test('storage-adapter-git persists across SQLite (UniversalGitDb) and disk B8P1 CAS reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8g-storage-'));
  const dbPath = join(dir, 'meta.sqlite');
  const casDir = join(dir, 'cas');

  try {
    const db1 = createUniversalGitDb(dbPath);
    const cas1 = createB8pCasStore(casDir);
    const store1 = createGitStorageAdapter({ db: db1, casStore: cas1 });

    assert.equal(store1.scheme, 'git');
    await store1.put('cfg/app.json', enc.encode('{"ok":true}'));
    await store1.put('cfg/100%_match.txt', enc.encode('percent'));
    await store1.put('cfg/100X_match.txt', enc.encode('wildcard-trap'));
    await store1.put('blobs/raw.bin', new Uint8Array([0, 1, 2, 255]));
    await store1.put('cfg/app.json', enc.encode('{"ok":true,"v":2}'));
    db1.close();

    // Reopen fresh handles over the same SQLite DB and B8P1 CAS directory
    const db2 = createUniversalGitDb(dbPath);
    const store2 = createGitStorageAdapter({ db: db2, rootDir: casDir });
    try {
      assert.equal(await store2.has('cfg/app.json'), true);
      assert.equal(dec.decode((await store2.get('cfg/app.json'))!), '{"ok":true,"v":2}');
      assert.deepEqual(Array.from((await store2.get('blobs/raw.bin'))!), [0, 1, 2, 255]);
      assert.deepEqual(await store2.list(), [
        'blobs/raw.bin',
        'cfg/100%_match.txt',
        'cfg/100X_match.txt',
        'cfg/app.json',
      ]);
      // Verify LIKE wildcards in prefix are escaped literally
      assert.deepEqual(await store2.list('cfg/100%_'), ['cfg/100%_match.txt']);
      assert.equal(await store2.delete('blobs/raw.bin'), true);
    } finally {
      db2.close();
    }

    // Reopen again to confirm deletion persisted
    const db3 = createUniversalGitDb(dbPath);
    const store3 = createGitStorageAdapter({ db: db3, rootDir: casDir });
    try {
      assert.equal(await store3.has('blobs/raw.bin'), false);
      assert.equal(await store3.get('blobs/raw.bin'), null);
    } finally {
      db3.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage-adapter-git supports raw DatabaseSync handle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8g-storage-raw-'));
  const dbPath = join(dir, 'raw.sqlite');
  const casDir = join(dir, 'cas');

  try {
    const raw1 = new DatabaseSync(dbPath);
    const store1 = createGitStorageAdapter({ db: raw1, rootDir: casDir });
    await store1.put('a/one', enc.encode('1'));
    await store1.put('a/two', enc.encode('2'));
    raw1.close();

    const raw2 = new DatabaseSync(dbPath);
    const store2 = createGitStorageAdapter({ db: raw2, rootDir: casDir });
    try {
      assert.deepEqual(await store2.list('a/'), ['a/one', 'a/two']);
      assert.equal(dec.decode((await store2.get('a/two'))!), '2');
    } finally {
      raw2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
