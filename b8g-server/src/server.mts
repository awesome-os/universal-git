/**
 * @file b8g-server/src/server.mts
 * @description Zero-dependency HTTP server exposing:
 *   - Nested-org Web UI & live `*.stealify.md` notebook previewer
 *   - REST API (`/api/orgs`, `/api/repos`, `/api/issues`, `/api/cas`, `/api/triplets`, `/api/notebooks`)
 *   - Git Smart HTTP ref discovery (`/<org/path>/<repo>.git/info/refs?service=git-upload-pack|git-receive-pack`)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { B8pCasStore } from './cas-store.mts';
import type { UniversalGitDb } from './db.mts';
import { renderGitGraphSvg, UNIVERSAL_GIT_UI_ELEMENTS } from './elements.mts';

function pktLine(payload: string): string {
  const len = payload.length + 4;
  return len.toString(16).padStart(4, '0') + payload;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

export interface UniversalGitServerOptions {
  readonly db: UniversalGitDb;
  readonly cas: B8pCasStore;
}

export interface RunningUniversalGitServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

export function createUniversalGitHttpServer(opts: UniversalGitServerOptions): http.Server {
  const { db, cas } = opts;

  return http.createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(parsed.pathname);

    // Git Smart HTTP ref advertisement: /<org/path>/<repo>.git/info/refs?service=...
    const gitRefsMatch = /^\/(.+?)\.git\/info\/refs$/.exec(pathname);
    if (gitRefsMatch && req.method === 'GET') {
      const fullName = gitRefsMatch[1];
      const service = parsed.searchParams.get('service') ?? 'git-upload-pack';
      const repo = db.getRepo(fullName);
      if (!repo) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end(`Repository not found: ${fullName}\n`);
        return;
      }
      const refs = db.listRefs(repo.id);
      const chunks: string[] = [pktLine(`# service=${service}\n`), '0000'];
      const caps = 'report-status delete-refs agent=universal-git-b8g/1.0';
      if (refs.length === 0) {
        chunks.push(pktLine(`${'0'.repeat(40)} capabilities^{}\0${caps}\n`));
      } else {
        refs.forEach((r, idx) => {
          const line =
            idx === 0
              ? `${r.gitOid} ${r.refName}\0${caps}\n`
              : `${r.gitOid} ${r.refName}\n`;
          chunks.push(pktLine(line));
        });
      }
      chunks.push('0000');
      res.writeHead(200, {
        'content-type': `application/x-${service}-advertisement`,
        'cache-control': 'no-cache',
      });
      res.end(chunks.join(''));
      return;
    }

    // JSON APIs
    if (pathname === '/api/orgs') {
      sendJson(res, 200, { orgs: db.listOrgs() });
      return;
    }
    if (pathname === '/api/repos') {
      const orgFilter = parsed.searchParams.get('org') ?? undefined;
      sendJson(res, 200, { repos: db.listRepos(orgFilter) });
      return;
    }
    if (pathname === '/api/cas') {
      const gitOid = parsed.searchParams.get('gitOid');
      const b8pHash = parsed.searchParams.get('b8pHash');
      if (gitOid) {
        sendJson(res, 200, { match: db.findByGitOid(gitOid) });
        return;
      }
      if (b8pHash) {
        sendJson(res, 200, { match: db.findByB8pHash(b8pHash) });
        return;
      }
      sendJson(res, 200, { count: cas.count(), hashes: cas.listHashes() });
      return;
    }
    if (pathname === '/api/triplets') {
      const triplet = parsed.searchParams.get('triplet');
      if (!triplet) {
        sendJson(res, 400, { error: 'Query param "triplet" is required.' });
        return;
      }
      sendJson(res, 200, { triplet, objects: db.findByTriplet(triplet) });
      return;
    }
    if (pathname === '/api/issues') {
      const repoName = parsed.searchParams.get('repo');
      if (!repoName) {
        sendJson(res, 400, { error: 'Query param "repo" is required.' });
        return;
      }
      const repo = db.getRepo(repoName);
      if (!repo) {
        sendJson(res, 404, { error: `Unknown repo: ${repoName}` });
        return;
      }
      const state = parsed.searchParams.get('state') as 'open' | 'closed' | null;
      const label = parsed.searchParams.get('label') ?? undefined;
      sendJson(res, 200, { issues: db.listIssues(repo.id, { state: state ?? undefined, label }) });
      return;
    }
    if (pathname === '/api/notebooks') {
      const repoName = parsed.searchParams.get('repo');
      const repo = repoName ? db.getRepo(repoName) : null;
      sendJson(res, 200, { notebooks: db.listNotebooks(repo?.id) });
      return;
    }

    // Minimal HTML portal with Osmium custom element tags & inline SVG git graph
    const orgs = db.listOrgs();
    const repos = db.listRepos();
    const notebooks = db.listNotebooks();
    const graphNodes = repos.flatMap((r) =>
      db.listRefs(r.id).map((ref) => ({
        id: `${r.fullName}:${ref.refName}`,
        label: r.name,
        refName: ref.refName,
        triplet: ref.triplet,
        b8pHash: ref.b8pHash,
      })),
    );
    const graphSvg = renderGitGraphSvg(graphNodes);
    const elementsBar = UNIVERSAL_GIT_UI_ELEMENTS.map(
      (el) => `<code>${escapeHtml(el.tagName)}</code>`,
    ).join(' · ');
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>universal-git · B8P CAS &amp; Triplet Server</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0b1020; color: #e2e8f0; margin: 0; padding: 24px; }
  h1 { margin: 0 0 6px; font-size: 20px; }
  .sub { color: #94a3b8; font-size: 13px; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
  .card { background: #11182c; border: 1px solid #1f2a44; border-radius: 10px; padding: 14px; }
  .card h2 { margin: 0 0 8px; font-size: 14px; color: #38bdf8; }
  ul { margin: 0; padding-left: 18px; font-size: 13px; }
  code, pre { font-family: ui-monospace, monospace; font-size: 12px; color: #cbd5e1; }
  pre { background: #070b16; padding: 10px; border-radius: 6px; overflow: auto; }
  a { color: #7dd3fc; }
  osmium-git-graph, osmium-org-tree, osmium-notebook-preview { display: block; }
</style>
</head>
<body>
  <h1>universal-git · B8P CAS &amp; SemVer-Triplet Control Plane</h1>
  <div class="sub">Nested orgs (GitLab/Google style) · SQLite (<code>node:sqlite</code>) · B8P1 CAS (${cas.count()} objects) · Elements: ${elementsBar} · <a href="/api/orgs">/api/orgs</a> · <a href="/api/repos">/api/repos</a> · <a href="/api/cas">/api/cas</a> · <a href="/api/notebooks">/api/notebooks</a></div>
  <div class="card" style="margin-bottom:14px"><h2>Git &amp; Triplet Graph (<code>osmium-git-graph</code>)</h2><osmium-git-graph>${graphSvg}</osmium-git-graph></div>
  <div class="grid">
    <div class="card"><h2>Nested Orgs (${orgs.length})</h2><osmium-org-tree><ul>${orgs.map((o) => `<li><code>${escapeHtml(o.fullPath)}</code></li>`).join('')}</ul></osmium-org-tree></div>
    <div class="card"><h2>Repos (${repos.length})</h2><ul>${repos.map((r) => `<li><code>${escapeHtml(r.fullName)}</code> ${r.triplet ? `<small>${escapeHtml(r.triplet)}</small>` : ''}</li>`).join('')}</ul></div>
    <div class="card"><h2>Notebooks (${notebooks.length})</h2><osmium-notebook-preview>${notebooks.map((n) => `<div><strong>${escapeHtml(n.title)}</strong> (<code>${escapeHtml(n.path)}</code>)<pre>${escapeHtml(n.markdown)}</pre></div>`).join('') || '<em>No notebooks indexed yet.</em>'}</osmium-notebook-preview></div>
  </div>
</body>
</html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
}

export async function startUniversalGitServer(
  opts: UniversalGitServerOptions & { port?: number; host?: string },
): Promise<RunningUniversalGitServer> {
  const srv = createUniversalGitHttpServer(opts);
  const host = opts.host ?? '127.0.0.1';
  await new Promise<void>((resolve) => srv.listen(opts.port ?? 0, host, () => resolve()));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://${host}:${port}`,
    port,
    close: () => new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve()))),
  };
}
