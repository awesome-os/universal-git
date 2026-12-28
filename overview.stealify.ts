/**
 * @file overview.stealify.ts
 * @description Self-contained, zero-dependency sovereign notebook for `universal-git` (`b8g-server`).
 *
 * URN:     urn:b8g:nb:awesome-os/universal-git
 * Version: 0.0.0-t00000001.00000001.00000001.0
 * Commit:  7f72b41
 *
 * Run directly with:
 *   node overview.stealify.ts
 */

export const NOTEBOOK_META = {
  urn: 'urn:b8g:nb:awesome-os/universal-git',
  package: '@awesome-os/universal-git-b8g-server',
  version: '0.0.0-t00000001.00000001.00000001.0',
  commit: '7f72b41',
  casMagic: 'B8P1',
  storageScheme: 'git-b8p',
  sqliteTable: 'b8g_storage_entries',
  nodeEngine: '>=22.13',
} as const;

export const B8G_SERVER_MODULES = [
  'cas-store.mts',
  'db.mts',
  'elements.mts',
  'index.mts',
  'ingest.mts',
  'notebook-ingest.mts',
  'server.mts',
  'storage-adapter-git.mts',
  'sync-github.mts',
] as const;

export interface MiniStoragePort {
  readonly scheme: string;
  get(key: string): Uint8Array | null;
  put(key: string, bytes: Uint8Array): string;
  has(key: string): boolean;
  delete(key: string): boolean;
  list(prefix?: string): string[];
}

export interface NotebookSummary {
  urn: string;
  package: string;
  version: string;
  commit: string;
  casMagic: string;
  storageScheme: string;
  storedKeys: string[];
  roundTripMatches: boolean;
  deletedOk: boolean;
  modules: readonly string[];
  exports: readonly string[];
}

function createInMemoryStorageDemo(): MiniStoragePort {
  const blobs = new Map<string, Uint8Array>();
  return {
    scheme: NOTEBOOK_META.storageScheme,
    get(key) {
      return blobs.get(key) ?? null;
    },
    put(key, bytes) {
      blobs.set(key, new Uint8Array(bytes));
      return key;
    },
    has(key) {
      return blobs.has(key);
    },
    delete(key) {
      return blobs.delete(key);
    },
    list(prefix = '') {
      return [...blobs.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

export function runNotebook(): NotebookSummary {
  const store = createInMemoryStorageDemo();
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const payload = 'B8P1:universal-git-notebook-check';
  store.put('nb/overview.md', enc.encode(payload));
  store.put('refs/heads/main', enc.encode(NOTEBOOK_META.commit));
  const roundTrip = store.get('nb/overview.md');
  const roundTripMatches = roundTrip !== null && dec.decode(roundTrip) === payload;
  const storedKeys = store.list('nb/');
  const deletedOk = store.delete('nb/overview.md') && !store.has('nb/overview.md');

  return {
    urn: NOTEBOOK_META.urn,
    package: NOTEBOOK_META.package,
    version: NOTEBOOK_META.version,
    commit: NOTEBOOK_META.commit,
    casMagic: NOTEBOOK_META.casMagic,
    storageScheme: store.scheme,
    storedKeys,
    roundTripMatches,
    deletedOk,
    modules: B8G_SERVER_MODULES,
    exports: ['.', './cas-store', './db', './server', './storage-adapter-git'],
  };
}

const summary = runNotebook();
console.log(JSON.stringify(summary, null, 2));
