/**
 * @file b8g-server/src/sync-github.mts
 * @description Bidirectional GitHub -> SQLite/B8P1 CAS sync utility mapping
 * `awesome-os/*`, `stealify/*`, and `dockerimages/*` repositories, refs, issues,
 * and labels into `universal-git`.
 *
 * Accepts an injectable `fetchRepoSnapshot` so unit tests run 100% offline.
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createB8pCasStore, type B8pCasStore } from './cas-store.mts';
import { createUniversalGitDb, type UniversalGitDb } from './db.mts';

export interface GitHubIssueSnapshot {
  readonly title: string;
  readonly body?: string;
  readonly labels?: readonly string[];
}

export interface GitHubRepoSnapshot {
  readonly org: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly headSha: string;
  readonly triplet?: string | null;
  readonly description?: string;
  readonly issues?: readonly GitHubIssueSnapshot[];
}

export interface SyncGitHubResult {
  readonly syncedRepos: number;
  readonly syncedRefs: number;
  readonly syncedIssues: number;
  readonly casObjects: number;
}

export function fetchGitHubRepoSnapshotViaGh(fullRepo: string): GitHubRepoSnapshot {
  const [org, name] = fullRepo.split('/');
  const info = JSON.parse(
    execFileSync(
      'gh',
      ['api', `repos/${fullRepo}`, '--jq', '{default_branch, description}'],
      { encoding: 'utf8' },
    ),
  ) as { default_branch: string; description: string | null };
  const headSha = execFileSync(
    'gh',
    ['api', `repos/${fullRepo}/commits/HEAD`, '--jq', '.sha'],
    { encoding: 'utf8' },
  ).trim();
  const rawIssues = JSON.parse(
    execFileSync(
      'gh',
      ['issue', 'list', '--repo', fullRepo, '--state', 'open', '--limit', '20', '--json', 'title,body,labels'],
      { encoding: 'utf8' },
    ),
  ) as Array<{ title: string; body?: string; labels?: Array<{ name: string }> }>;

  return {
    org,
    name,
    defaultBranch: info.default_branch ?? 'main',
    headSha,
    description: info.description ?? '',
    issues: rawIssues.map((i) => ({
      title: i.title,
      body: i.body ?? '',
      labels: (i.labels ?? []).map((l) => l.name),
    })),
  };
}

export async function syncGitHubRepos(
  repoNames: readonly string[],
  db: UniversalGitDb,
  cas: B8pCasStore,
  fetchSnapshot: (fullRepo: string) => Promise<GitHubRepoSnapshot> | GitHubRepoSnapshot = fetchGitHubRepoSnapshotViaGh,
): Promise<SyncGitHubResult> {
  let syncedRepos = 0;
  let syncedRefs = 0;
  let syncedIssues = 0;

  for (const fullRepo of repoNames) {
    const snap = await fetchSnapshot(fullRepo);
    const metaPayload = JSON.stringify({
      org: snap.org,
      name: snap.name,
      defaultBranch: snap.defaultBranch,
      headSha: snap.headSha,
      triplet: snap.triplet ?? null,
    });
    const rec = cas.put(metaPayload, 'artifact', snap.headSha);
    db.recordCasObject({
      b8pHash: rec.b8pHash,
      gitOid: snap.headSha,
      kind: rec.kind,
      byteLength: rec.byteLength,
      triplet: snap.triplet ?? null,
    });
    const repo = db.upsertRepo({
      orgPath: snap.org,
      name: snap.name,
      defaultBranch: snap.defaultBranch,
      triplet: snap.triplet ?? null,
      headCommit: snap.headSha,
      headB8pHash: rec.b8pHash,
      description: snap.description ?? '',
    });
    db.setRef(
      repo.id,
      `refs/heads/${snap.defaultBranch}`,
      snap.headSha,
      rec.b8pHash,
      snap.triplet ?? null,
    );
    syncedRepos += 1;
    syncedRefs += 1;

    const existingTitles = new Set(db.listIssues(repo.id).map((i) => i.title));
    for (const iss of snap.issues ?? []) {
      if (existingTitles.has(iss.title)) continue;
      db.createIssue({
        repoId: repo.id,
        title: iss.title,
        body: iss.body ?? '',
        triplet: snap.triplet ?? null,
        labels: iss.labels ?? [],
      });
      syncedIssues += 1;
    }
  }

  return {
    syncedRepos,
    syncedRefs,
    syncedIssues,
    casObjects: cas.count(),
  };
}

function isEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  const args = process.argv.slice(2);
  const getArg = (flag: string, fallback: string) => {
    const i = args.indexOf(flag);
    return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
  };
  const reposArg = getArg('--repos', 'awesome-os/universal-git');
  const dbPath = getArg('--db', ':memory:');
  const casDir = args.includes('--cas') ? getArg('--cas', '') : undefined;

  const t0 = performance.now();
  const db = createUniversalGitDb(dbPath);
  const cas = createB8pCasStore(casDir || undefined);
  const result = await syncGitHubRepos(
    reposArg.split(',').map((s) => s.trim()).filter(Boolean),
    db,
    cas,
  );
  console.log(`[timing] sync-github -> ${(performance.now() - t0).toFixed(2)} ms`);
  console.log(JSON.stringify(result, null, 2));
  db.close();
}
