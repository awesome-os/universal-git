/**
 * @file b8g-server/src/notebook-ingest.mts
 * @description Ingests `*.stealify.ts` sovereign notebooks (static metadata +
 * cell kernels/hashes) into `b8g-server` SQLite + `B8P1` CAS without executing
 * untrusted code.
 *
 * Zero npm dependencies, erasableSyntaxOnly TypeScript (.mts).
 */
import { readFileSync } from 'node:fs';
import type { B8pCasStore } from './cas-store.mts';
import type { NotebookRow, UniversalGitDb } from './db.mts';

export interface ParsedStealifyNotebookMeta {
  readonly urn: string | null;
  readonly title: string;
  readonly triplet: string | null;
  readonly forkedFrom: string | null;
  readonly kernels: readonly string[];
  readonly markdown: string;
}

export function parseStealifyNotebookSource(src: string, fallbackTitle: string): ParsedStealifyNotebookMeta {
  const grab = (re: RegExp) => re.exec(src)?.[1] ?? null;
  const urn = grab(/urn:\s*['"]([^'"]+)['"]/);
  const title = grab(/title:\s*['"]([^'"]+)['"]/) ?? fallbackTitle;
  const triplet = grab(/triplet:\s*['"](0\.0\.0-t[0-9a-f]{8}\.[0-9a-f]{8}\.[0-9a-f]{8}\.\d+)['"]/);
  const forkedFrom = /forkedFrom:\s*null/.test(src)
    ? null
    : grab(/forkedFrom:\s*\{[^}]*urn:\s*['"]([^'"]+)['"]/);
  const kernels = Array.from(
    new Set(Array.from(src.matchAll(/kernel:\s*['"]([a-z0-9-]+)['"]/g)).map((m) => m[1])),
  ).sort();

  const header = [
    `# ${title}`,
    '',
    `- **URN:** \`${urn ?? 'n/a'}\``,
    `- **Triplet:** \`${triplet ?? 'n/a'}\``,
    `- **Kernels:** ${kernels.length ? kernels.map((k) => `\`${k}\``).join(', ') : 'none'}`,
    `- **Forked From:** \`${forkedFrom ?? 'null'}\``,
  ].join('\n');

  return { urn, title, triplet, forkedFrom, kernels, markdown: header };
}

export function ingestStealifyNotebookFile(
  filePath: string,
  guestPath: string,
  repoId: number,
  db: UniversalGitDb,
  cas: B8pCasStore,
): { notebook: NotebookRow; meta: ParsedStealifyNotebookMeta } {
  const src = readFileSync(filePath, 'utf8');
  const meta = parseStealifyNotebookSource(src, guestPath);
  const rec = cas.put(src, 'notebook');
  db.recordCasObject({
    b8pHash: rec.b8pHash,
    gitOid: rec.gitOid,
    kind: 'notebook',
    byteLength: rec.byteLength,
    triplet: meta.triplet,
  });
  const notebook = db.upsertNotebook({
    repoId,
    path: guestPath,
    title: meta.title,
    triplet: meta.triplet,
    b8pHash: rec.b8pHash,
    markdown: meta.markdown,
  });
  return { notebook, meta };
}
