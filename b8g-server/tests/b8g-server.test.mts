import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createB8pCasStore,
  createUniversalGitDb,
  decodeB8pFrame,
  startUniversalGitServer,
} from '../src/index.mts';

test('B8P CAS store round-trips framed objects both in memory and on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'b8p-cas-'));
  try {
    const cas = createB8pCasStore(dir);
    const rec = cas.put('hello-b8p', 'notebook');
    assert.equal(rec.b8pHash.length, 64);
    assert.equal(rec.gitOid.length, 40);
    assert.equal(cas.has(rec.b8pHash), true);
    assert.equal(cas.count(), 1);

    const decoded = decodeB8pFrame(rec.frameBytes);
    assert.equal(decoded.kind, 'notebook');
    assert.equal(new TextDecoder().decode(decoded.payload), 'hello-b8p');

    const loaded = cas.get(rec.b8pHash);
    assert.equal(loaded?.kind, 'notebook');
    assert.equal(new TextDecoder().decode(loaded?.payload), 'hello-b8p');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite DB supports nested orgs, bidirectional Git<->B8P<->Triplet mapping, issues/labels, and notebooks', async () => {
  const db = createUniversalGitDb(':memory:');
  const cas = createB8pCasStore();

  const deepOrg = db.ensureOrgPath('awesome-os/capabilities/ui', 'Nested UI group');
  assert.equal(deepOrg.fullPath, 'awesome-os/capabilities/ui');
  assert.equal(db.listOrgs().length, 3); // awesome-os, awesome-os/capabilities, awesome-os/capabilities/ui

  const blob = cas.put('export const shell = "osmium";', 'blob');
  const triplet = '0.0.0-t9c91c69f.b588c6eb.72b8839b.0';
  db.recordCasObject({
    b8pHash: blob.b8pHash,
    gitOid: blob.gitOid,
    kind: blob.kind,
    byteLength: blob.byteLength,
    triplet,
  });

  assert.equal(db.findByGitOid(blob.gitOid)?.b8pHash, blob.b8pHash);
  assert.equal(db.findByB8pHash(blob.b8pHash)?.gitOid, blob.gitOid);
  assert.equal(db.findByTriplet(triplet).length, 1);

  const repo = db.upsertRepo({
    orgPath: 'awesome-os/capabilities/ui',
    name: 'cap-desktop',
    triplet,
    headCommit: blob.gitOid,
    headB8pHash: blob.b8pHash,
    description: 'Osmium desktop shell',
  });
  db.setRef(repo.id, 'refs/heads/main', blob.gitOid, blob.b8pHash, triplet);

  db.createIssue({
    repoId: repo.id,
    title: 'Align SectiumSurface',
    triplet,
    labels: ['osmium', 'wave-1'],
  });
  const nbBlob = cas.put('# Live Notebook\n\nOK', 'notebook');
  db.upsertNotebook({
    repoId: repo.id,
    path: 'overview.stealify.md',
    title: 'Desktop Overview',
    triplet,
    b8pHash: nbBlob.b8pHash,
    markdown: '# Live Notebook\n\nOK',
  });

  const srv = await startUniversalGitServer({ db, cas, port: 0 });
  try {
    // Nested org filter API
    const reposRes = (await (
      await fetch(`${srv.url}/api/repos?org=awesome-os/capabilities`)
    ).json()) as { repos: Array<{ fullName: string }> };
    assert.equal(reposRes.repos.length, 1);
    assert.equal(reposRes.repos[0].fullName, 'awesome-os/capabilities/ui/cap-desktop');

    // Triplet reverse lookup API
    const tripRes = (await (
      await fetch(`${srv.url}/api/triplets?triplet=${encodeURIComponent(triplet)}`)
    ).json()) as { objects: Array<{ b8pHash: string }> };
    assert.equal(tripRes.objects[0].b8pHash, blob.b8pHash);

    // Issues + label filter API
    const issRes = (await (
      await fetch(`${srv.url}/api/issues?repo=awesome-os/capabilities/ui/cap-desktop&label=osmium`)
    ).json()) as { issues: Array<{ number: number; labels: string[] }> };
    assert.equal(issRes.issues.length, 1);
    assert.deepEqual(issRes.issues[0].labels, ['osmium', 'wave-1']);

    // Git Smart HTTP ref discovery (pkt-line)
    const gitRes = await fetch(
      `${srv.url}/awesome-os/capabilities/ui/cap-desktop.git/info/refs?service=git-upload-pack`,
    );
    assert.equal(gitRes.status, 200);
    assert.equal(gitRes.headers.get('content-type'), 'application/x-git-upload-pack-advertisement');
    const pkt = await gitRes.text();
    assert.ok(pkt.includes('# service=git-upload-pack'));
    assert.ok(pkt.includes(`${blob.gitOid} refs/heads/main`));

    // HTML portal renders nested orgs + notebook preview + osmium-git-graph SVG
    const html = await (await fetch(`${srv.url}/`)).text();
    assert.ok(html.includes('awesome-os/capabilities/ui'));
    assert.ok(html.includes('Desktop Overview'));
    assert.ok(html.includes('overview.stealify.md'));
    assert.ok(html.includes('<osmium-git-graph>'));
    assert.ok(html.includes('aria-label="osmium-git-graph"'));
  } finally {
    await srv.close();
    db.close();
  }
});
