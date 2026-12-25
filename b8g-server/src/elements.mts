/**
 * @file b8g-server/src/elements.mts
 * @description Osmium-aligned custom element descriptors & SVG Git graph renderer
 * for `universal-git` (`osmium-git-graph`, `osmium-org-tree`, `osmium-issue-list`,
 * `osmium-notebook-preview`).
 *
 * ZERO `node:*` imports — directly reusable inside `cap-desktop`, `cap-b8g-wasi-web`,
 * and `react-native-ugdf`.
 */

export interface GitUiElementDescriptor {
  readonly id: string;
  readonly urn: `urn:b8g:ui:${string}`;
  readonly tagName: string;
  readonly description: string;
}

export const UNIVERSAL_GIT_UI_ELEMENTS: readonly GitUiElementDescriptor[] = [
  {
    id: 'git-graph',
    urn: 'urn:b8g:ui:git-graph',
    tagName: 'osmium-git-graph',
    description: 'Interactive SVG commit/ref/triplet graph renderer.',
  },
  {
    id: 'org-tree',
    urn: 'urn:b8g:ui:org-tree',
    tagName: 'osmium-org-tree',
    description: 'Nested GitLab/Google-style organization & repository tree.',
  },
  {
    id: 'issue-list',
    urn: 'urn:b8g:ui:issue-list',
    tagName: 'osmium-issue-list',
    description: 'Triplet-linked issue & label list element.',
  },
  {
    id: 'notebook-preview',
    urn: 'urn:b8g:ui:notebook-preview',
    tagName: 'osmium-notebook-preview',
    description: 'Inline `*.stealify.md` sovereign notebook preview element.',
  },
] as const;

export interface GitGraphNode {
  readonly id: string;
  readonly label: string;
  readonly refName?: string;
  readonly triplet?: string | null;
  readonly b8pHash?: string | null;
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Renders a deterministic, compact SVG git/ref/triplet graph (`<svg>` string)
 * usable both server-side and inside `osmium-git-graph`.
 */
export function renderGitGraphSvg(nodes: readonly GitGraphNode[]): string {
  const rowH = 38;
  const width = 640;
  const height = Math.max(80, nodes.length * rowH + 36);
  const items = nodes
    .map((n, i) => {
      const y = 26 + i * rowH;
      const line =
        i < nodes.length - 1
          ? `<line x1="28" y1="${y + 8}" x2="28" y2="${y + rowH - 8}" stroke="#38bdf8" stroke-width="2" />`
          : '';
      const badge = n.triplet
        ? `<text x="360" y="${y + 4}" fill="#a78bfa" font-size="11" font-family="ui-monospace,monospace">${esc(n.triplet)}</text>`
        : '';
      const ref = n.refName
        ? `<text x="200" y="${y + 4}" fill="#34d399" font-size="11" font-family="ui-monospace,monospace">${esc(n.refName)}</text>`
        : '';
      const title = [n.label, n.refName, n.triplet, n.b8pHash ? `b8p:${n.b8pHash.slice(0, 12)}` : null]
        .filter(Boolean)
        .join(' · ');
      return `${line}<g><title>${esc(title)}</title><circle cx="28" cy="${y}" r="6" fill="#0ea5e9" stroke="#e2e8f0" stroke-width="1.5" /><text x="46" y="${y + 4}" fill="#e2e8f0" font-size="12" font-family="ui-monospace,monospace">${esc(n.label.slice(0, 18))}</text>${ref}${badge}</g>`;
    })
    .join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="osmium-git-graph">${items || '<text x="24" y="40" fill="#94a3b8" font-size="12">No refs indexed yet.</text>'}</svg>`;
}
