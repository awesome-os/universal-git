/**
 * @file b8g-server/src/ingest.mts
 * @description Ingests `awesome-os/infra` (`DEPS.json`, `identity-registry.json`,
 * `org-history-graph.json`) into the SQLite + B8P1 CAS database using nested
 * GitLab/Google-style org paths (`awesome-os/<layer>`, `stealify`, `dockerimages`).
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createB8pCasStore, type B8pCasStore } from './cas-store.mts';
import { createUniversalGitDb, type UniversalGitDb } from './db.mts';

interface DepEntry {
  name: string;
  repo: string;
  layer: string;
  commit: string;
  version: string;
  notes?: string;
}

export interface IngestInfraResult {
  readonly orgs: number;
  readonly repos: number;
  readonly casObjects: number;
  readonly refs: number;
}

function deriveNestedOrgPath(entry: DepEntry): { orgPath: string; repoName: string } {
  const parts = entry.repo.split('/');
  const owner = parts[0] ?? 'awesome-os';
  const repoName = parts[1] ?? entry.name;
  if (owner === 'awesome-os') {
    return { orgPath: `awesome-os/${entry.layer}`, repoName };
  }
  return { orgPath: owner, repoName };
}

export function ingestInfraDir(
  infraDir: string,
  db: UniversalGitDb,
  cas: B8pCasStore,
): IngestInfraResult {
  const depsPath = join(infraDir, 'DEPS.json');
  if (!existsSync(depsPath)) {
    throw new Error(`DEPS.json not found in ${infraDir}`);
  }
  const deps = JSON.parse(readFileSync(depsPath, 'utf8')) as { repos: DepEntry[] };
  let refs = 0;

  for (const entry of deps.repos) {
    const { orgPath, repoName } = deriveNestedOrgPath(entry);
    const metaPayload = JSON.stringify({
      repo: entry.repo,
      layer: entry.layer,
      commit: entry.commit,
      version: entry.version,
      notes: entry.notes ?? '',
    });
    const rec = cas.put(metaPayload, 'artifact');
    const gitOid = entry.commit.length === 40 || entry.commit.length === 64
      ? entry.commit
      : rec.gitOid;
    db.recordCasObject({
      b8pHash: rec.b8pHash,
      gitOid,
      kind: rec.kind,
      byteLength: rec.byteLength,
      triplet: entry.version.startsWith('0.0.0-t') ? entry.version : null,
    });
    const repo = db.upsertRepo({
      orgPath,
      name: repoName,
      triplet: entry.version.startsWith('0.0.0-t') ? entry.version : null,
      headCommit: gitOid,
      headB8pHash: rec.b8pHash,
      description: entry.notes ?? '',
    });
    db.setRef(
      repo.id,
      'refs/heads/main',
      gitOid,
      rec.b8pHash,
      entry.version.startsWith('0.0.0-t') ? entry.version : null,
    );
    refs += 1;
  }

  return {
    orgs: db.listOrgs().length,
    repos: db.listRepos().length,
    casObjects: cas.count(),
    refs,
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
  const infraDir = resolve(getArg('--infra', '../infra'));
  const dbPath = getArg('--db', ':memory:');
  const casDir = args.includes('--cas') ? getArg('--cas', '') : undefined;

  const t0 = performance.now();
  const db = createUniversalGitDb(dbPath);
  const cas = createB8pCasStore(casDir || undefined);
  const result = ingestInfraDir(infraDir, db, cas);
  const ms = (performance.now() - t0).toFixed(2);
  console.log(`[timing] ingest-infra -> ${ms} ms`);
  console.log(JSON.stringify(result, null, 2));
  db.close();
}
