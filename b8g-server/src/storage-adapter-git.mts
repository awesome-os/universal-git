/**
 * @file b8g-server/src/storage-adapter-git.mts
 * @description `StoragePort`-conformant adapter backed by universal-git's
 * `B8P1` CAS store (`cas-store.mts`) and SQLite index (`db.mts`), with an
 * in-memory `Map` fallback when no `db` is supplied.
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import type { DatabaseSync } from 'node:sqlite';
import { createB8pCasStore } from './cas-store.mts';
import type { B8pCasStore } from './cas-store.mts';
import type { UniversalGitDb } from './db.mts';

/**
 * 1:1 structural match with `awesome-os/infra/src/storage-port.mts`.
 * Intentionally carries zero `node:*` imports.
 */
export interface StoragePort {
  readonly scheme: string;
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, bytes: Uint8Array): Promise<string>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  list(prefix?: string): Promise<string[]>;
}

export interface GitStorageAdapterOptions {
  readonly casStore?: B8pCasStore;
  readonly db?: UniversalGitDb | DatabaseSync;
  readonly rootDir?: string;
}

interface StorageIndex {
  put(key: string, sha256: string, bytes: number): void;
  getSha256(key: string): string | null;
  delete(key: string): boolean;
  list(prefix?: string): string[];
}

const STORAGE_ENTRIES_SCHEMA = `
CREATE TABLE IF NOT EXISTS b8g_storage_entries (
  key TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL
);
`;

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function isUniversalGitDb(db: UniversalGitDb | DatabaseSync): db is UniversalGitDb {
  return (
    typeof (db as UniversalGitDb).putStorageEntry === 'function' &&
    typeof (db as UniversalGitDb).getStorageEntry === 'function' &&
    typeof (db as UniversalGitDb).deleteStorageEntry === 'function' &&
    typeof (db as UniversalGitDb).listStorageKeys === 'function'
  );
}

function createIndex(db?: UniversalGitDb | DatabaseSync): StorageIndex {
  if (!db) {
    const map = new Map<string, { sha256: string; bytes: number }>();
    return {
      put(key, sha256, bytes) {
        map.set(key, { sha256, bytes });
      },
      getSha256(key) {
        return map.get(key)?.sha256 ?? null;
      },
      delete(key) {
        return map.delete(key);
      },
      list(prefix) {
        const keys = Array.from(map.keys());
        const filtered = prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
        return filtered.sort();
      },
    };
  }

  if (isUniversalGitDb(db)) {
    return {
      put(key, sha256, bytes) {
        db.putStorageEntry(key, sha256, bytes);
      },
      getSha256(key) {
        return db.getStorageEntry(key)?.sha256 ?? null;
      },
      delete(key) {
        return db.deleteStorageEntry(key);
      },
      list(prefix) {
        return db.listStorageKeys(prefix);
      },
    };
  }

  db.exec(STORAGE_ENTRIES_SCHEMA);
  return {
    put(key, sha256, bytes) {
      db.prepare(`
        INSERT INTO b8g_storage_entries (key, sha256, bytes)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          sha256 = excluded.sha256,
          bytes = excluded.bytes
      `).run(key, sha256, bytes);
    },
    getSha256(key) {
      const row = db
        .prepare('SELECT sha256 FROM b8g_storage_entries WHERE key = ?')
        .get(key) as { sha256: string } | undefined;
      return row ? String(row.sha256) : null;
    },
    delete(key) {
      const res = db.prepare('DELETE FROM b8g_storage_entries WHERE key = ?').run(key);
      return Number(res.changes) > 0;
    },
    list(prefix) {
      if (!prefix) {
        const rows = db
          .prepare('SELECT key FROM b8g_storage_entries ORDER BY key ASC')
          .all() as Array<{ key: string }>;
        return rows.map((r) => String(r.key));
      }
      const rows = db
        .prepare("SELECT key FROM b8g_storage_entries WHERE key LIKE ? ESCAPE '\\' ORDER BY key ASC")
        .all(`${escapeLikePrefix(prefix)}%`) as Array<{ key: string }>;
      return rows.map((r) => String(r.key));
    },
  };
}

/**
 * Creates a `StoragePort` adapter with `scheme: 'git'` backed by `B8P1` CAS
 * (`cas-store.mts`) and a `key -> sha256` SQLite index (or in-memory `Map`
 * fallback when `db` is omitted).
 */
export function createGitStorageAdapter(options: GitStorageAdapterOptions = {}): StoragePort {
  const casStore = options.casStore ?? createB8pCasStore(options.rootDir);
  const index = createIndex(options.db);

  return {
    scheme: 'git',
    async get(key: string): Promise<Uint8Array | null> {
      const sha256 = index.getSha256(key);
      if (!sha256) return null;
      const entry = casStore.get(sha256);
      return entry ? entry.payload : null;
    },
    async put(key: string, bytes: Uint8Array): Promise<string> {
      const rec = casStore.put(bytes, 'blob');
      index.put(key, rec.b8pHash, bytes.byteLength);
      return key;
    },
    async has(key: string): Promise<boolean> {
      const sha256 = index.getSha256(key);
      if (!sha256) return false;
      return casStore.has(sha256);
    },
    async delete(key: string): Promise<boolean> {
      return index.delete(key);
    },
    async list(prefix?: string): Promise<string[]> {
      return index.list(prefix);
    },
  };
}
