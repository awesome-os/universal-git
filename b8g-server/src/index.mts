/**
 * @file b8g-server/src/index.mts
 * @description Barrel exports + optional CLI entrypoint for `@awesome-os/universal-git-b8g-server`.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createB8pCasStore } from './cas-store.mts';
import { createUniversalGitDb } from './db.mts';
import { startUniversalGitServer } from './server.mts';

export * from './cas-store.mts';
export * from './db.mts';
export * from './elements.mts';
export * from './ingest.mts';
export * from './notebook-ingest.mts';
export * from './server.mts';
export * from './storage-adapter-git.mts';
export * from './sync-github.mts';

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
  const port = Number(getArg('--port', '8787'));
  const dbPath = getArg('--db', ':memory:');
  const casDir = args.includes('--cas') ? getArg('--cas', '') : undefined;

  const db = createUniversalGitDb(dbPath);
  const cas = createB8pCasStore(casDir || undefined);
  const running = await startUniversalGitServer({ db, cas, port });
  console.log(`universal-git B8P/SQLite server listening at ${running.url}`);
}
