/**
 * @file b8g-server/src/db.mts
 * @description Cross-platform SQLite metadata layer (`node:sqlite` `DatabaseSync`)
 * supporting nested orgs/groups (GitLab/Google style), repos, refs, bidirectional
 * Git OID ↔ B8P CAS ↔ SemVer-Triplet mappings, issues, labels, and notebook previews.
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { DatabaseSync } from 'node:sqlite';
import type { B8pObjectKind } from './cas-store.mts';

export interface OrgRow {
  readonly id: number;
  readonly fullPath: string; // e.g. "awesome-os/capabilities/ui"
  readonly name: string;
  readonly parentId: number | null;
  readonly description: string;
}

export interface RepoRow {
  readonly id: number;
  readonly orgId: number;
  readonly orgPath: string;
  readonly name: string;
  readonly fullName: string; // e.g. "awesome-os/capabilities/ui/cap-desktop"
  readonly defaultBranch: string;
  readonly triplet: string | null;
  readonly headCommit: string | null;
  readonly headB8pHash: string | null;
  readonly description: string;
}

export interface RefRow {
  readonly repoId: number;
  readonly refName: string;
  readonly gitOid: string;
  readonly b8pHash: string | null;
  readonly triplet: string | null;
}

export interface CasMapRow {
  readonly b8pHash: string;
  readonly gitOid: string;
  readonly kind: B8pObjectKind;
  readonly byteLength: number;
  readonly triplet: string | null;
}

export interface IssueRow {
  readonly id: number;
  readonly repoId: number;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: 'open' | 'closed';
  readonly triplet: string | null;
  readonly labels: readonly string[];
}

export interface NotebookRow {
  readonly id: number;
  readonly repoId: number;
  readonly path: string;
  readonly title: string;
  readonly triplet: string | null;
  readonly b8pHash: string;
  readonly markdown: string;
}

export interface StorageEntryRow {
  readonly key: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface UniversalGitDb {
  ensureOrgPath(fullPath: string, description?: string): OrgRow;
  listOrgs(): OrgRow[];
  upsertRepo(input: {
    orgPath: string;
    name: string;
    defaultBranch?: string;
    triplet?: string | null;
    headCommit?: string | null;
    headB8pHash?: string | null;
    description?: string;
  }): RepoRow;
  getRepo(fullName: string): RepoRow | null;
  listRepos(orgPathPrefix?: string): RepoRow[];
  setRef(repoId: number, refName: string, gitOid: string, b8pHash?: string | null, triplet?: string | null): void;
  deleteRef(repoId: number, refName: string): void;
  listRefs(repoId: number): RefRow[];
  recordCasObject(row: CasMapRow): void;
  findByGitOid(gitOid: string): CasMapRow | null;
  findByB8pHash(b8pHash: string): CasMapRow | null;
  findByTriplet(triplet: string): CasMapRow[];
  ensureLabel(name: string, color?: string): number;
  createIssue(input: {
    repoId: number;
    title: string;
    body?: string;
    triplet?: string | null;
    labels?: readonly string[];
  }): IssueRow;
  listIssues(repoId: number, opts?: { state?: 'open' | 'closed'; label?: string }): IssueRow[];
  upsertNotebook(input: {
    repoId: number;
    path: string;
    title: string;
    triplet?: string | null;
    b8pHash: string;
    markdown: string;
  }): NotebookRow;
  listNotebooks(repoId?: number): NotebookRow[];
  putStorageEntry(key: string, sha256: string, bytes: number): void;
  getStorageEntry(key: string): StorageEntryRow | null;
  hasStorageEntry(key: string): boolean;
  deleteStorageEntry(key: string): boolean;
  listStorageKeys(prefix?: string): string[];
  close(): void;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS orgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  full_path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES orgs(id),
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  full_name TEXT NOT NULL UNIQUE,
  default_branch TEXT NOT NULL DEFAULT 'main',
  triplet TEXT,
  head_commit TEXT,
  head_b8p_hash TEXT,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS refs (
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  ref_name TEXT NOT NULL,
  git_oid TEXT NOT NULL,
  b8p_hash TEXT,
  triplet TEXT,
  PRIMARY KEY (repo_id, ref_name)
);

CREATE TABLE IF NOT EXISTS cas_objects (
  b8p_hash TEXT PRIMARY KEY,
  git_oid TEXT NOT NULL,
  kind TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  triplet TEXT
);
CREATE INDEX IF NOT EXISTS idx_cas_git_oid ON cas_objects(git_oid);
CREATE INDEX IF NOT EXISTS idx_cas_triplet ON cas_objects(triplet);

CREATE TABLE IF NOT EXISTS labels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#38bdf8'
);

CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  triplet TEXT,
  UNIQUE (repo_id, number)
);

CREATE TABLE IF NOT EXISTS issue_labels (
  issue_id INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  label_id INTEGER NOT NULL REFERENCES labels(id) ON DELETE CASCADE,
  PRIMARY KEY (issue_id, label_id)
);

CREATE TABLE IF NOT EXISTS notebooks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  path TEXT NOT NULL,
  title TEXT NOT NULL,
  triplet TEXT,
  b8p_hash TEXT NOT NULL,
  markdown TEXT NOT NULL,
  UNIQUE (repo_id, path)
);

CREATE TABLE IF NOT EXISTS b8g_storage_entries (
  key TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL
);
`;

function normPath(raw: string): string {
  return raw.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

export function createUniversalGitDb(filename = ':memory:'): UniversalGitDb {
  const db = new DatabaseSync(filename);
  db.exec(SCHEMA);

  const selectOrgByPath = db.prepare('SELECT id, full_path, name, parent_id, description FROM orgs WHERE full_path = ?');
  const insertOrg = db.prepare('INSERT INTO orgs (full_path, name, parent_id, description) VALUES (?, ?, ?, ?)');

  function mapOrg(r: Record<string, unknown>): OrgRow {
    return {
      id: Number(r.id),
      fullPath: String(r.full_path),
      name: String(r.name),
      parentId: r.parent_id === null ? null : Number(r.parent_id),
      description: String(r.description),
    };
  }

  function ensureOrgPath(rawPath: string, description = ''): OrgRow {
    const clean = normPath(rawPath);
    if (!clean) throw new Error('Organization path cannot be empty.');
    const parts = clean.split('/');
    let parentId: number | null = null;
    let currentPath = '';
    let lastRow: OrgRow | null = null;

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const existing = selectOrgByPath.get(currentPath) as Record<string, unknown> | undefined;
      if (existing) {
        lastRow = mapOrg(existing);
        parentId = lastRow.id;
      } else {
        const desc = i === parts.length - 1 ? description : '';
        const res = insertOrg.run(currentPath, part, parentId, desc);
        const created = Number(res.lastInsertRowid);
        lastRow = { id: created, fullPath: currentPath, name: part, parentId, description: desc };
        parentId = created;
      }
    }
    return lastRow!;
  }

  function mapRepo(r: Record<string, unknown>): RepoRow {
    return {
      id: Number(r.id),
      orgId: Number(r.org_id),
      orgPath: String(r.org_path),
      name: String(r.name),
      fullName: String(r.full_name),
      defaultBranch: String(r.default_branch),
      triplet: r.triplet === null ? null : String(r.triplet),
      headCommit: r.head_commit === null ? null : String(r.head_commit),
      headB8pHash: r.head_b8p_hash === null ? null : String(r.head_b8p_hash),
      description: String(r.description),
    };
  }

  function upsertRepo(input: {
    orgPath: string;
    name: string;
    defaultBranch?: string;
    triplet?: string | null;
    headCommit?: string | null;
    headB8pHash?: string | null;
    description?: string;
  }): RepoRow {
    const org = ensureOrgPath(input.orgPath);
    const fullName = `${org.fullPath}/${input.name}`;
    db.prepare(`
      INSERT INTO repos (org_id, name, full_name, default_branch, triplet, head_commit, head_b8p_hash, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(full_name) DO UPDATE SET
        default_branch = excluded.default_branch,
        triplet = COALESCE(excluded.triplet, repos.triplet),
        head_commit = COALESCE(excluded.head_commit, repos.head_commit),
        head_b8p_hash = COALESCE(excluded.head_b8p_hash, repos.head_b8p_hash),
        description = CASE WHEN excluded.description != '' THEN excluded.description ELSE repos.description END
    `).run(
      org.id,
      input.name,
      fullName,
      input.defaultBranch ?? 'main',
      input.triplet ?? null,
      input.headCommit ?? null,
      input.headB8pHash ?? null,
      input.description ?? '',
    );
    return getRepo(fullName)!;
  }

  function getRepo(fullName: string): RepoRow | null {
    const r = db
      .prepare(`
        SELECT r.*, o.full_path AS org_path
        FROM repos r JOIN orgs o ON o.id = r.org_id
        WHERE r.full_name = ?
      `)
      .get(normPath(fullName)) as Record<string, unknown> | undefined;
    return r ? mapRepo(r) : null;
  }

  function listRepos(orgPathPrefix?: string): RepoRow[] {
    if (!orgPathPrefix) {
      return (
        db
          .prepare('SELECT r.*, o.full_path AS org_path FROM repos r JOIN orgs o ON o.id = r.org_id ORDER BY r.full_name')
          .all() as Record<string, unknown>[]
      ).map(mapRepo);
    }
    const clean = normPath(orgPathPrefix);
    return (
      db
        .prepare(`
          SELECT r.*, o.full_path AS org_path FROM repos r JOIN orgs o ON o.id = r.org_id
          WHERE o.full_path = ? OR o.full_path LIKE ?
          ORDER BY r.full_name
        `)
        .all(clean, `${clean}/%`) as Record<string, unknown>[]
    ).map(mapRepo);
  }

  function ensureLabel(name: string, color = '#38bdf8'): number {
    db.prepare('INSERT OR IGNORE INTO labels (name, color) VALUES (?, ?)').run(name, color);
    const row = db.prepare('SELECT id FROM labels WHERE name = ?').get(name) as { id: number };
    return Number(row.id);
  }

  function getIssueLabels(issueId: number): string[] {
    const rows = db
      .prepare(`
        SELECT l.name FROM labels l
        JOIN issue_labels il ON il.label_id = l.id
        WHERE il.issue_id = ?
        ORDER BY l.name
      `)
      .all(issueId) as Array<{ name: string }>;
    return rows.map((x) => x.name);
  }

  function mapCas(r: Record<string, unknown>): CasMapRow {
    return {
      b8pHash: String(r.b8p_hash),
      gitOid: String(r.git_oid),
      kind: String(r.kind) as B8pObjectKind,
      byteLength: Number(r.byte_length),
      triplet: r.triplet === null ? null : String(r.triplet),
    };
  }

  return {
    ensureOrgPath,
    listOrgs: () =>
      (db.prepare('SELECT * FROM orgs ORDER BY full_path').all() as Record<string, unknown>[]).map(mapOrg),
    upsertRepo,
    getRepo,
    listRepos,
    setRef(repoId, refName, gitOid, b8pHash = null, triplet = null) {
      db.prepare(`
        INSERT INTO refs (repo_id, ref_name, git_oid, b8p_hash, triplet)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, ref_name) DO UPDATE SET
          git_oid = excluded.git_oid,
          b8p_hash = excluded.b8p_hash,
          triplet = excluded.triplet
      `).run(repoId, refName, gitOid, b8pHash, triplet);
    },
    deleteRef(repoId, refName) {
      db.prepare('DELETE FROM refs WHERE repo_id = ? AND ref_name = ?').run(repoId, refName);
    },
    listRefs(repoId) {
      return (
        db.prepare('SELECT * FROM refs WHERE repo_id = ? ORDER BY ref_name').all(repoId) as Record<
          string,
          unknown
        >[]
      ).map((r) => ({
        repoId: Number(r.repo_id),
        refName: String(r.ref_name),
        gitOid: String(r.git_oid),
        b8pHash: r.b8p_hash === null ? null : String(r.b8p_hash),
        triplet: r.triplet === null ? null : String(r.triplet),
      }));
    },
    recordCasObject(row) {
      db.prepare(`
        INSERT INTO cas_objects (b8p_hash, git_oid, kind, byte_length, triplet)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(b8p_hash) DO UPDATE SET
          git_oid = excluded.git_oid,
          triplet = COALESCE(excluded.triplet, cas_objects.triplet)
      `).run(row.b8pHash, row.gitOid, row.kind, row.byteLength, row.triplet);
    },
    findByGitOid(gitOid) {
      const r = db.prepare('SELECT * FROM cas_objects WHERE git_oid = ? LIMIT 1').get(gitOid) as
        | Record<string, unknown>
        | undefined;
      return r ? mapCas(r) : null;
    },
    findByB8pHash(b8pHash) {
      const r = db.prepare('SELECT * FROM cas_objects WHERE b8p_hash = ?').get(b8pHash) as
        | Record<string, unknown>
        | undefined;
      return r ? mapCas(r) : null;
    },
    findByTriplet(triplet) {
      return (
        db.prepare('SELECT * FROM cas_objects WHERE triplet = ? ORDER BY b8p_hash').all(triplet) as Record<
          string,
          unknown
        >[]
      ).map(mapCas);
    },
    ensureLabel,
    createIssue(input) {
      const maxRow = db
        .prepare('SELECT COALESCE(MAX(number), 0) AS m FROM issues WHERE repo_id = ?')
        .get(input.repoId) as { m: number };
      const num = Number(maxRow.m) + 1;
      const res = db
        .prepare('INSERT INTO issues (repo_id, number, title, body, state, triplet) VALUES (?, ?, ?, ?, ?, ?)')
        .run(input.repoId, num, input.title, input.body ?? '', 'open', input.triplet ?? null);
      const id = Number(res.lastInsertRowid);
      for (const lbl of input.labels ?? []) {
        const lid = ensureLabel(lbl);
        db.prepare('INSERT OR IGNORE INTO issue_labels (issue_id, label_id) VALUES (?, ?)').run(id, lid);
      }
      return {
        id,
        repoId: input.repoId,
        number: num,
        title: input.title,
        body: input.body ?? '',
        state: 'open',
        triplet: input.triplet ?? null,
        labels: getIssueLabels(id),
      };
    },
    listIssues(repoId, opts = {}) {
      let sql = 'SELECT DISTINCT i.* FROM issues i';
      const params: Array<string | number> = [];
      if (opts.label) {
        sql += ' JOIN issue_labels il ON il.issue_id = i.id JOIN labels l ON l.id = il.label_id';
      }
      sql += ' WHERE i.repo_id = ?';
      params.push(repoId);
      if (opts.state) {
        sql += ' AND i.state = ?';
        params.push(opts.state);
      }
      if (opts.label) {
        sql += ' AND l.name = ?';
        params.push(opts.label);
      }
      sql += ' ORDER BY i.number';
      return (db.prepare(sql).all(...params) as Record<string, unknown>[]).map((r) => {
        const id = Number(r.id);
        return {
          id,
          repoId: Number(r.repo_id),
          number: Number(r.number),
          title: String(r.title),
          body: String(r.body),
          state: String(r.state) as 'open' | 'closed',
          triplet: r.triplet === null ? null : String(r.triplet),
          labels: getIssueLabels(id),
        };
      });
    },
    upsertNotebook(input) {
      db.prepare(`
        INSERT INTO notebooks (repo_id, path, title, triplet, b8p_hash, markdown)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id, path) DO UPDATE SET
          title = excluded.title,
          triplet = COALESCE(excluded.triplet, notebooks.triplet),
          b8p_hash = excluded.b8p_hash,
          markdown = excluded.markdown
      `).run(input.repoId, input.path, input.title, input.triplet ?? null, input.b8pHash, input.markdown);
      const row = db
        .prepare('SELECT * FROM notebooks WHERE repo_id = ? AND path = ?')
        .get(input.repoId, input.path) as Record<string, unknown>;
      return {
        id: Number(row.id),
        repoId: Number(row.repo_id),
        path: String(row.path),
        title: String(row.title),
        triplet: row.triplet === null ? null : String(row.triplet),
        b8pHash: String(row.b8p_hash),
        markdown: String(row.markdown),
      };
    },
    listNotebooks(repoId) {
      const rows = (
        repoId !== undefined
          ? db.prepare('SELECT * FROM notebooks WHERE repo_id = ? ORDER BY path').all(repoId)
          : db.prepare('SELECT * FROM notebooks ORDER BY repo_id, path').all()
      ) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: Number(row.id),
        repoId: Number(row.repo_id),
        path: String(row.path),
        title: String(row.title),
        triplet: row.triplet === null ? null : String(row.triplet),
        b8pHash: String(row.b8p_hash),
        markdown: String(row.markdown),
      }));
    },
    putStorageEntry(key, sha256, bytes) {
      db.prepare(`
        INSERT INTO b8g_storage_entries (key, sha256, bytes)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          sha256 = excluded.sha256,
          bytes = excluded.bytes
      `).run(key, sha256, bytes);
    },
    getStorageEntry(key) {
      const row = db
        .prepare('SELECT key, sha256, bytes FROM b8g_storage_entries WHERE key = ?')
        .get(key) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        key: String(row.key),
        sha256: String(row.sha256),
        bytes: Number(row.bytes),
      };
    },
    hasStorageEntry(key) {
      const row = db
        .prepare('SELECT 1 AS found FROM b8g_storage_entries WHERE key = ? LIMIT 1')
        .get(key) as { found: number } | undefined;
      return row !== undefined;
    },
    deleteStorageEntry(key) {
      const res = db.prepare('DELETE FROM b8g_storage_entries WHERE key = ?').run(key);
      return Number(res.changes) > 0;
    },
    listStorageKeys(prefix) {
      if (!prefix) {
        const rows = db
          .prepare('SELECT key FROM b8g_storage_entries ORDER BY key ASC')
          .all() as Array<{ key: string }>;
        return rows.map((r) => String(r.key));
      }
      const escaped = prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const rows = db
        .prepare("SELECT key FROM b8g_storage_entries WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC")
        .all(`${escaped}%`) as Array<{ key: string }>;
      return rows.map((r) => String(r.key));
    },
    close: () => db.close(),
  };
}
