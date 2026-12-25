import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  createB8pCasStore,
  createUniversalGitDb,
  decodeB8pFrame,
  parseStealifyNotebookSource,
  startUniversalGitServer,
  syncGitHubRepos,
} from '../src/index.mts';

const execFileAsync = promisify(execFile);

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

    // HTML portal renders nested orgs + notebook preview + osmium-git-graph SVG + interactive issues
    const html = await (await fetch(`${srv.url}/`)).text();
    assert.ok(html.includes('awesome-os/capabilities/ui'));
    assert.ok(html.includes('Desktop Overview'));
    assert.ok(html.includes('overview.stealify.md'));
    assert.ok(html.includes('<osmium-git-graph>'));
    assert.ok(html.includes('aria-label="osmium-git-graph"'));
    assert.ok(html.includes('id="issue-form"'));
    assert.ok(html.includes('class="label-pill"'));
  } finally {
    await srv.close();
    db.close();
  }
});

function pktLine(payload: string): string {
  const len = Buffer.byteLength(payload, 'utf8') + 4;
  return len.toString(16).padStart(4, '0') + payload;
}

test('POST /<org>/<repo>.git/git-receive-pack updates refs and stores raw packfile in B8P1 CAS', async () => {
  const db = createUniversalGitDb(':memory:');
  const cas = createB8pCasStore();

  const repo = db.upsertRepo({
    orgPath: 'awesome-os/core',
    name: 'demo-repo',
    triplet: '0.0.0-t00000002.00000003.00000004.0',
  });
  const oldOid = '0'.repeat(40);
  const newOid = 'a'.repeat(40);
  const packHeader = Buffer.from('PACK\x00\x00\x00\x02\x00\x00\x00\x00synthetic-pack-bytes', 'binary');
  const cmd = pktLine(`${oldOid} ${newOid} refs/heads/main\0report-status\n`);
  const body = Buffer.concat([Buffer.from(`${cmd}0000`, 'utf8'), packHeader]);

  const srv = await startUniversalGitServer({ db, cas, port: 0 });
  try {
    const res = await fetch(`${srv.url}/awesome-os/core/demo-repo.git/git-receive-pack`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-git-receive-pack-request' },
      body,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/x-git-receive-pack-result');
    const resultText = await res.text();
    assert.equal(resultText, `${pktLine('unpack ok\n')}${pktLine('ok refs/heads/main\n')}0000`);

    const refs = db.listRefs(repo.id);
    assert.equal(refs.length, 1);
    assert.equal(refs[0].refName, 'refs/heads/main');
    assert.equal(refs[0].gitOid, newOid);
    assert.ok(refs[0].b8pHash, 'expected packfile b8pHash stored on ref');

    assert.equal(cas.count(), 1);
    const stored = cas.get(refs[0].b8pHash!);
    assert.equal(stored?.kind, 'artifact');
    assert.deepEqual(Buffer.from(stored!.payload), packHeader);

    // Zero-SHA deletes ref
    const delCmd = pktLine(`${newOid} ${oldOid} refs/heads/main\n`);
    const delRes = await fetch(`${srv.url}/awesome-os/core/demo-repo.git/git-receive-pack`, {
      method: 'POST',
      body: Buffer.from(`${delCmd}0000`, 'utf8'),
    });
    assert.equal(delRes.status, 200);
    assert.equal(db.listRefs(repo.id).length, 0);
  } finally {
    await srv.close();
    db.close();
  }
});

test('POST /api/issues and POST /api/notebooks persist records to SQLite and B8P1 CAS', async () => {
  const db = createUniversalGitDb(':memory:');
  const cas = createB8pCasStore();

  const repo = db.upsertRepo({
    orgPath: 'awesome-os/apps',
    name: 'notes',
    triplet: '0.0.0-t11111111.22222222.33333333.0',
  });

  const srv = await startUniversalGitServer({ db, cas, port: 0 });
  try {
    const issueRes = await fetch(`${srv.url}/api/issues`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: repo.fullName,
        title: 'Wire receive-pack',
        body: 'Store packfile frames in B8P1 CAS.',
        triplet: repo.triplet,
        labels: ['git', 'b8p'],
      }),
    });
    assert.equal(issueRes.status, 201);
    const issueJson = (await issueRes.json()) as {
      issue: { number: number; title: string; labels: string[]; state: string };
    };
    assert.equal(issueJson.issue.number, 1);
    assert.equal(issueJson.issue.title, 'Wire receive-pack');
    assert.equal(issueJson.issue.state, 'open');
    assert.deepEqual(issueJson.issue.labels, ['b8p', 'git']);

    const listIssues = db.listIssues(repo.id, { label: 'b8p' });
    assert.equal(listIssues.length, 1);

    const nbRes = await fetch(`${srv.url}/api/notebooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        repo: repo.fullName,
        path: 'guide.stealify.md',
        title: 'Push Guide',
        triplet: repo.triplet,
        markdown: '# Push Guide\n\nRaw packfile framed in B8P1.',
      }),
    });
    assert.equal(nbRes.status, 201);
    const nbJson = (await nbRes.json()) as {
      notebook: { path: string; title: string; b8pHash: string };
      b8pHash: string;
    };
    assert.equal(nbJson.notebook.path, 'guide.stealify.md');
    assert.equal(nbJson.notebook.title, 'Push Guide');
    assert.equal(nbJson.b8pHash, nbJson.notebook.b8pHash);

    const stored = cas.get(nbJson.b8pHash);
    assert.equal(stored?.kind, 'notebook');
    assert.equal(
      new TextDecoder().decode(stored?.payload),
      '# Push Guide\n\nRaw packfile framed in B8P1.',
    );
    assert.equal(db.findByB8pHash(nbJson.b8pHash)?.kind, 'notebook');
  } finally {
    await srv.close();
    db.close();
  }
});

test('persistent SQLite + disk B8P1 CAS survives reopen and serves real git ls-remote', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ugit-persist-'));
  const dbPath = join(dir, 'universal-git.sqlite');
  const casDir = join(dir, 'b8p-cas');
  try {
    const db1 = createUniversalGitDb(dbPath);
    const cas1 = createB8pCasStore(casDir);
    const blob = cas1.put('persist-me', 'blob');
    const repo = db1.upsertRepo({
      orgPath: 'awesome-os/toolchain',
      name: 'persist-demo',
      triplet: '0.0.0-t11223344.55667788.99aabbcc.0',
      headCommit: blob.gitOid,
      headB8pHash: blob.b8pHash,
    });
    db1.setRef(repo.id, 'refs/heads/main', blob.gitOid, blob.b8pHash, repo.triplet);
    db1.close();

    const db2 = createUniversalGitDb(dbPath);
    const cas2 = createB8pCasStore(casDir);
    assert.equal(cas2.has(blob.b8pHash), true);
    const srv = await startUniversalGitServer({ db: db2, cas: cas2, port: 0 });
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['ls-remote', `${srv.url}/awesome-os/toolchain/persist-demo.git`],
        { encoding: 'utf8', timeout: 10000 },
      );
      assert.ok(stdout.includes(blob.gitOid));
      assert.ok(stdout.includes('refs/heads/main'));
    } finally {
      await srv.close();
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseStealifyNotebookSource extracts urn, triplet, forkedFrom, and kernels without execution', () => {
  const sample = `
    export const notebook = defineStealifyNotebook({
      urn: 'urn:b8g:nb:awesome-os/demo',
      title: 'Demo Notebook',
      triplet: '0.0.0-t83251743.3d690ff6.517cde99.0',
      forkedFrom: { urn: 'urn:b8g:nb:awesome-os/base', commit: 'abc1234', hash: 'deadbeef' },
      cells: [
        { kernel: 'node', source: 'x' },
        { kernel: 'wasi', source: 'y' },
        { kernel: 'node', source: 'z' },
      ],
    });
  `;
  const meta = parseStealifyNotebookSource(sample, 'demo.stealify.ts');
  assert.equal(meta.urn, 'urn:b8g:nb:awesome-os/demo');
  assert.equal(meta.title, 'Demo Notebook');
  assert.equal(meta.triplet, '0.0.0-t83251743.3d690ff6.517cde99.0');
  assert.equal(meta.forkedFrom, 'urn:b8g:nb:awesome-os/base');
  assert.deepEqual(meta.kernels, ['node', 'wasi']);
  assert.ok(meta.markdown.includes('Demo Notebook'));
});

test('POST git-upload-pack (ls-refs + want), onPushVerify hook, and syncGitHubRepos', async () => {
  const db = createUniversalGitDb(':memory:');
  const cas = createB8pCasStore();

  // Offline idempotent sync across 3 orgs
  const synced = await syncGitHubRepos(
    ['awesome-os/infra', 'stealify/b8g', 'dockerimages/awesome-os'],
    db,
    cas,
    (full) => {
      const [org, name] = full.split('/');
      return {
        org,
        name,
        defaultBranch: 'main',
        headSha: 'a'.repeat(40),
        triplet: org === 'awesome-os' ? '0.0.0-t00000001.00000002.00000003.0' : null,
        issues: [{ title: `Track ${name}`, labels: [org] }],
      };
    },
  );
  assert.equal(synced.syncedRepos, 3);
  assert.equal(synced.syncedRefs, 3);
  assert.equal(synced.syncedIssues, 3);

  const repo = db.getRepo('awesome-os/infra')!;
  const srv = await startUniversalGitServer({
    db,
    cas,
    port: 0,
    onPushVerify: ({ commands }) =>
      commands.some((c) => c.refName.includes('blocked'))
        ? { ok: false, reason: 'policy-blocked' }
        : { ok: true },
  });
  try {
    // 1. upload-pack ls-refs
    const lsRes = await fetch(`${srv.url}/awesome-os/infra.git/git-upload-pack`, {
      method: 'POST',
      body: '0014command=ls-refs\n0000',
    });
    assert.equal(lsRes.status, 200);
    const lsText = await lsRes.text();
    assert.ok(lsText.includes(`${'a'.repeat(40)} refs/heads/main`));

    // 2. upload-pack want returns NAK + valid PACK v2 header
    const wantRes = await fetch(`${srv.url}/awesome-os/infra.git/git-upload-pack`, {
      method: 'POST',
      body: `0032want ${'a'.repeat(40)}\n00000009done\n`,
    });
    assert.equal(wantRes.status, 200);
    const wantBuf = Buffer.from(await wantRes.arrayBuffer());
    assert.ok(wantBuf.toString('ascii').includes('NAK\nPACK'));

    // 3. onPushVerify rejects blocked ref without mutating SQLite
    const badCmd = `${'0'.repeat(40)} ${'b'.repeat(40)} refs/heads/blocked\n`;
    const pktBad = (badCmd.length + 4).toString(16).padStart(4, '0') + badCmd + '0000';
    const rejRes = await fetch(`${srv.url}/awesome-os/infra.git/git-receive-pack`, {
      method: 'POST',
      body: pktBad,
    });
    assert.equal(rejRes.status, 200);
    const rejText = await rejRes.text();
    assert.ok(rejText.includes('ng refs/heads/blocked policy-blocked'));
    assert.equal(db.listRefs(repo.id).some((r) => r.refName === 'refs/heads/blocked'), false);
  } finally {
    await srv.close();
    db.close();
  }
});
