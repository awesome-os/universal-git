/**
 * @file b8g-server/src/server.mts
 * @description Zero-dependency HTTP server exposing:
 *   - Nested-org Web UI & live `*.stealify.md` notebook previewer
 *   - REST API (`/api/orgs`, `/api/repos`, `/api/issues`, `/api/cas`, `/api/triplets`, `/api/notebooks`)
 *   - Git Smart HTTP ref discovery (`/<org/path>/<repo>.git/info/refs?service=git-upload-pack|git-receive-pack`)
 *   - Git Smart HTTP push (`POST /<org/path>/<repo>.git/git-receive-pack`) storing raw packfiles framed in B8P1 CAS
 */
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { B8pCasStore } from './cas-store.mts';
import type { UniversalGitDb } from './db.mts';
import { renderGitGraphSvg, UNIVERSAL_GIT_UI_ELEMENTS } from './elements.mts';

/** Builds a valid empty Git PACK v2 frame (header + 20-byte SHA-1 trailer). */
function buildEmptyPackV2(): Buffer {
  const header = Buffer.alloc(12);
  header.write('PACK', 0, 'ascii');
  header.writeUInt32BE(2, 4); // version 2
  header.writeUInt32BE(0, 8); // 0 objects
  const trailer = createHash('sha1').update(header).digest();
  return Buffer.concat([header, trailer]);
}

function pktLine(payload: string): string {
  const len = Buffer.byteLength(payload, 'utf8') + 4;
  return len.toString(16).padStart(4, '0') + payload;
}

const ZERO_OID_RE = /^0{40}(0{24})?$/;

interface RefUpdateCommand {
  readonly oldOid: string;
  readonly newOid: string;
  readonly refName: string;
}

function parseReceivePackBody(buf: Buffer): { commands: RefUpdateCommand[]; packBytes: Uint8Array } {
  const commands: RefUpdateCommand[] = [];
  let offset = 0;

  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
    if (lenHex === '0000') {
      offset += 4;
      break;
    }
    const len = Number.parseInt(lenHex, 16);
    if (!Number.isFinite(len) || len < 4 || offset + len > buf.length) {
      break;
    }
    const rawLine = buf.subarray(offset + 4, offset + len).toString('utf8');
    offset += len;
    const nulIdx = rawLine.indexOf('\0');
    const cmdPart = (nulIdx >= 0 ? rawLine.slice(0, nulIdx) : rawLine).trim();
    const parts = cmdPart.split(/\s+/);
    if (parts.length >= 3) {
      commands.push({ oldOid: parts[0], newOid: parts[1], refName: parts[2] });
    }
  }

  const packBytes = offset < buf.length ? new Uint8Array(buf.subarray(offset)) : new Uint8Array(0);
  return { commands, packBytes };
}

function readBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = (await readBodyBuffer(req)).toString('utf8').trim();
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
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

export interface PushVerifyContext {
  readonly repoFullName: string;
  readonly commands: readonly RefUpdateCommand[];
  readonly packB8pHash: string | null;
}

export interface PushVerifyResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface UniversalGitServerOptions {
  readonly db: UniversalGitDb;
  readonly cas: B8pCasStore;
  /** Optional lightweight local verification hook invoked on `git-receive-pack` push. */
  readonly onPushVerify?: (ctx: PushVerifyContext) => Promise<PushVerifyResult> | PushVerifyResult;
}

export interface RunningUniversalGitServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

export function createUniversalGitHttpServer(opts: UniversalGitServerOptions): http.Server {
  const { db, cas } = opts;

  return http.createServer(async (req, res) => {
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

    // Git Smart HTTP receive-pack: POST /<org/path>/<repo>.git/git-receive-pack
    // Parses pkt-line ref updates, stores raw trailing packfile bytes framed in B8P1 CAS (kind: 'artifact'),
    // updates/deletes SQLite refs, and returns pkt-line `unpack ok` + `ok <refName>`.
    // Note: individual delta-object inflation inside packfiles is a future enhancement.
    const receivePackMatch = /^\/(.+?)\.git\/git-receive-pack$/.exec(pathname);
    if (receivePackMatch && req.method === 'POST') {
      const fullName = receivePackMatch[1];
      const repo = db.getRepo(fullName);
      if (!repo) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end(`Repository not found: ${fullName}\n`);
        return;
      }
      const body = await readBodyBuffer(req);
      const { commands, packBytes } = parseReceivePackBody(body);

      let packB8pHash: string | null = null;
      if (packBytes.byteLength > 0) {
        const rec = cas.put(packBytes, 'artifact');
        packB8pHash = rec.b8pHash;
        db.recordCasObject({
          b8pHash: rec.b8pHash,
          gitOid: rec.gitOid,
          kind: rec.kind,
          byteLength: rec.byteLength,
          triplet: repo.triplet,
        });
      }

      const verifyResult = opts.onPushVerify
        ? await opts.onPushVerify({ repoFullName: repo.fullName, commands, packB8pHash })
        : { ok: true };

      const responseChunks: string[] = [pktLine('unpack ok\n')];
      for (const cmd of commands) {
        if (!verifyResult.ok) {
          responseChunks.push(pktLine(`ng ${cmd.refName} ${verifyResult.reason ?? 'verify-failed'}\n`));
          continue;
        }
        if (ZERO_OID_RE.test(cmd.newOid)) {
          db.deleteRef(repo.id, cmd.refName);
        } else {
          db.setRef(repo.id, cmd.refName, cmd.newOid, packB8pHash, repo.triplet);
        }
        responseChunks.push(pktLine(`ok ${cmd.refName}\n`));
      }
      responseChunks.push('0000');

      res.writeHead(200, {
        'content-type': 'application/x-git-receive-pack-result',
        'cache-control': 'no-cache',
      });
      res.end(responseChunks.join(''));
      return;
    }

    // Git Smart HTTP upload-pack: POST /<org/path>/<repo>.git/git-upload-pack
    // Supports `command=ls-refs` (v2) and `want <oid>` (returning NAK + stored B8P1 pack bytes or valid empty PACK v2).
    const uploadPackMatch = /^\/(.+?)\.git\/git-upload-pack$/.exec(pathname);
    if (uploadPackMatch && req.method === 'POST') {
      const fullName = uploadPackMatch[1];
      const repo = db.getRepo(fullName);
      if (!repo) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end(`Repository not found: ${fullName}\n`);
        return;
      }
      const reqText = (await readBodyBuffer(req)).toString('utf8');
      const refs = db.listRefs(repo.id);

      if (reqText.includes('command=ls-refs')) {
        const out = refs.map((r) => pktLine(`${r.gitOid} ${r.refName}\n`)).join('') + '0000';
        res.writeHead(200, {
          'content-type': 'application/x-git-upload-pack-result',
          'cache-control': 'no-cache',
        });
        res.end(out);
        return;
      }

      const wantMatch = /want\s+([0-9a-f]{40,64})/i.exec(reqText);
      let packBytes: Buffer | null = null;
      if (wantMatch) {
        const refWithPack = refs.find((r) => r.gitOid === wantMatch[1] && r.b8pHash);
        const mapped = refWithPack?.b8pHash
          ? cas.get(refWithPack.b8pHash)
          : (() => {
              const row = db.findByGitOid(wantMatch[1]);
              return row ? cas.get(row.b8pHash) : null;
            })();
        if (mapped && mapped.payload.byteLength >= 4 && Buffer.from(mapped.payload.subarray(0, 4)).toString('ascii') === 'PACK') {
          packBytes = Buffer.from(mapped.payload);
        }
      }

      const nak = Buffer.from(pktLine('NAK\n'), 'ascii');
      const payload = packBytes ?? buildEmptyPackV2();
      res.writeHead(200, {
        'content-type': 'application/x-git-upload-pack-result',
        'cache-control': 'no-cache',
      });
      res.end(Buffer.concat([nak, payload]));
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
      if (req.method === 'POST') {
        let payload: Record<string, unknown> | null;
        try {
          payload = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body.' });
          return;
        }
        const repoName = typeof payload?.repo === 'string' ? payload.repo : '';
        const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
        if (!repoName || !title) {
          sendJson(res, 400, { error: 'Fields "repo" and "title" are required.' });
          return;
        }
        const repo = db.getRepo(repoName);
        if (!repo) {
          sendJson(res, 404, { error: `Unknown repo: ${repoName}` });
          return;
        }
        const body = typeof payload?.body === 'string' ? payload.body : '';
        const triplet = typeof payload?.triplet === 'string' ? payload.triplet : null;
        const labels = Array.isArray(payload?.labels)
          ? payload.labels.filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
          : [];
        const issue = db.createIssue({ repoId: repo.id, title, body, triplet, labels });
        sendJson(res, 201, { issue });
        return;
      }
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
      if (req.method === 'POST') {
        let payload: Record<string, unknown> | null;
        try {
          payload = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body.' });
          return;
        }
        const repoName = typeof payload?.repo === 'string' ? payload.repo : '';
        const nbPath = typeof payload?.path === 'string' ? payload.path.trim() : '';
        const title = typeof payload?.title === 'string' ? payload.title.trim() : '';
        const markdown = typeof payload?.markdown === 'string' ? payload.markdown : null;
        if (!repoName || !nbPath || !title || markdown === null) {
          sendJson(res, 400, { error: 'Fields "repo", "path", "title", and "markdown" are required.' });
          return;
        }
        const repo = db.getRepo(repoName);
        if (!repo) {
          sendJson(res, 404, { error: `Unknown repo: ${repoName}` });
          return;
        }
        const triplet = typeof payload?.triplet === 'string' ? payload.triplet : null;
        const rec = cas.put(markdown, 'notebook');
        db.recordCasObject({
          b8pHash: rec.b8pHash,
          gitOid: rec.gitOid,
          kind: rec.kind,
          byteLength: rec.byteLength,
          triplet,
        });
        const notebook = db.upsertNotebook({
          repoId: repo.id,
          path: nbPath,
          title,
          triplet,
          b8pHash: rec.b8pHash,
          markdown,
        });
        sendJson(res, 201, { notebook, b8pHash: rec.b8pHash });
        return;
      }
      const repoName = parsed.searchParams.get('repo');
      const repo = repoName ? db.getRepo(repoName) : null;
      sendJson(res, 200, { notebooks: db.listNotebooks(repo?.id) });
      return;
    }

    // Minimal HTML portal with Osmium custom element tags & inline SVG git graph
    const orgs = db.listOrgs();
    const repos = db.listRepos();
    const notebooks = db.listNotebooks();
    const issuesByRepo = repos.flatMap((r) =>
      db.listIssues(r.id).map((issue) => ({ repoFullName: r.fullName, issue })),
    );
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
    const issueListHtml =
      issuesByRepo
        .map(({ repoFullName, issue }) => {
          const labelLinks = issue.labels
            .map(
              (l) =>
                `<a class="label-pill" href="/api/issues?repo=${encodeURIComponent(repoFullName)}&amp;label=${encodeURIComponent(l)}">${escapeHtml(l)}</a>`,
            )
            .join(' ');
          return `<li><strong>#${issue.number}</strong> ${escapeHtml(issue.title)} <small><code>${escapeHtml(repoFullName)}</code></small> ${labelLinks}</li>`;
        })
        .join('') || '<li><em>No issues yet.</em></li>';
    const repoOptionsHtml = repos
      .map((r) => `<option value="${escapeHtml(r.fullName)}">${escapeHtml(r.fullName)}</option>`)
      .join('');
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
  .label-pill { display: inline-block; background: #1e293b; border: 1px solid #38bdf8; border-radius: 999px; padding: 1px 7px; font-size: 11px; text-decoration: none; margin-left: 4px; }
  .issue-form { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  .issue-form input, .issue-form select, .issue-form button { background: #070b16; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 5px 8px; font-size: 12px; }
  .issue-form button { background: #0284c7; border-color: #38bdf8; cursor: pointer; }
  osmium-git-graph, osmium-org-tree, osmium-issue-list, osmium-notebook-preview { display: block; }
</style>
</head>
<body>
  <h1>universal-git · B8P CAS &amp; SemVer-Triplet Control Plane</h1>
  <div class="sub">Nested orgs (GitLab/Google style) · SQLite (<code>node:sqlite</code>) · B8P1 CAS (${cas.count()} objects) · Elements: ${elementsBar} · <a href="/api/orgs">/api/orgs</a> · <a href="/api/repos">/api/repos</a> · <a href="/api/cas">/api/cas</a> · <a href="/api/notebooks">/api/notebooks</a></div>
  <div class="card" style="margin-bottom:14px">
    <h2>Git &amp; Triplet Graph (<code>osmium-git-graph</code>)</h2>
    <osmium-git-graph>${graphSvg}
      <osmium-issue-list style="margin-top:12px">
        <ul>${issueListHtml}</ul>
        <form id="issue-form" class="issue-form" action="/api/issues" method="post">
          <select name="repo" aria-label="Repository">${repoOptionsHtml}</select>
          <input name="title" placeholder="New issue title" required />
          <input name="labels" placeholder="Labels (comma-separated)" />
          <button type="submit">Create Issue</button>
          <span id="issue-status" style="font-size:12px;color:#34d399"></span>
        </form>
      </osmium-issue-list>
    </osmium-git-graph>
  </div>
  <div class="grid">
    <div class="card"><h2>Nested Orgs (${orgs.length})</h2><osmium-org-tree><ul>${orgs.map((o) => `<li><code>${escapeHtml(o.fullPath)}</code></li>`).join('')}</ul></osmium-org-tree></div>
    <div class="card"><h2>Repos (${repos.length})</h2><ul>${repos.map((r) => `<li><code>${escapeHtml(r.fullName)}</code> ${r.triplet ? `<small>${escapeHtml(r.triplet)}</small>` : ''}</li>`).join('')}</ul></div>
    <div class="card"><h2>Notebooks (${notebooks.length})</h2><osmium-notebook-preview>${notebooks.map((n) => `<div><strong>${escapeHtml(n.title)}</strong> (<code>${escapeHtml(n.path)}</code>)<pre>${escapeHtml(n.markdown)}</pre></div>`).join('') || '<em>No notebooks indexed yet.</em>'}</osmium-notebook-preview></div>
  </div>
  <script>
    const form = document.getElementById('issue-form');
    if (form) {
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(form);
        const labels = String(fd.get('labels') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const status = document.getElementById('issue-status');
        const res = await fetch('/api/issues', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ repo: fd.get('repo'), title: fd.get('title'), labels }),
        });
        if (res.ok) {
          if (status) status.textContent = 'Created! Reloading...';
          location.reload();
        } else if (status) {
          status.textContent = 'Failed: ' + res.status;
        }
      });
    }
  </script>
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
