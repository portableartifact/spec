// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The pages for people: the page at an artifact's address, which shows the
// artifact in a sandboxed frame beside its history, and two small others.
// Titles, names and messages are written by users and assistants, so every
// value is escaped, and the pages run no script at all.

import type { VersionRecord } from './store.ts';

export const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';

const esc = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

const when = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f5f2; --panel: #ffffff; --ink: #1c1b19; --soft: #6b6862; --line: #dddad3; --accent: #1f5fbf; --warn-bg: #fff4d6; --warn-ink: #6b4a00; --ok: #1a7f4b; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #151514; --panel: #1e1e1c; --ink: #ecebe7; --soft: #a19e96; --line: #33322f; --accent: #8ab4ff; --warn-bg: #3a2f10; --warn-ink: #f2d58a; --ok: #6fd3a0; }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; display: flex; flex-direction: column; }
a { color: var(--accent); }
code { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
header { padding: 12px 20px; border-bottom: 1px solid var(--line); background: var(--panel); display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; }
header h1 { font-size: 17px; margin: 0; font-weight: 650; }
header .meta { color: var(--soft); }
.dev { margin-left: auto; background: var(--warn-bg); color: var(--warn-ink); border-radius: 999px; padding: 2px 10px; font-size: 12px; }
.note { background: var(--warn-bg); color: var(--warn-ink); padding: 8px 20px; font-size: 13px; }
main { flex: 1; min-height: 0; display: flex; }
.frame { flex: 1; min-width: 0; padding: 16px; display: flex; }
.frame iframe, .frame .empty { flex: 1; width: 100%; border: 1px solid var(--line); border-radius: 10px; background: #fff; }
.frame .empty { background: var(--panel); display: grid; place-items: center; padding: 32px; text-align: center; color: var(--soft); }
aside { width: 340px; flex: none; border-left: 1px solid var(--line); background: var(--panel); overflow-y: auto; padding: 16px 18px 24px; }
aside h2 { font-size: 12px; letter-spacing: .06em; text-transform: uppercase; color: var(--soft); margin: 0 0 10px; font-weight: 600; }
ol { list-style: none; margin: 0 0 24px; padding: 0; }
li { border-left: 2px solid var(--line); padding: 0 0 16px 14px; position: relative; }
li::before { content: ""; position: absolute; left: -6px; top: 5px; width: 10px; height: 10px; border-radius: 50%; background: var(--panel); border: 2px solid var(--soft); }
li.shown::before { background: var(--accent); border-color: var(--accent); }
li:last-child { border-left-color: transparent; }
.v { display: flex; gap: 8px; align-items: baseline; }
.v a { font-weight: 650; text-decoration: none; }
.v .tag { font-size: 11px; color: var(--soft); border: 1px solid var(--line); border-radius: 999px; padding: 0 7px; }
.v time { margin-left: auto; color: var(--soft); font-size: 12px; }
.msg { margin: 2px 0 4px; }
.who { color: var(--soft); font-size: 13px; }
.who b { color: var(--ink); font-weight: 600; }
.agent { white-space: nowrap; }
.agent.verified { color: var(--ok); }
.agent.unverified { font-style: italic; }
.paths { color: var(--soft); font-size: 12px; margin-top: 2px; }
.connect p { margin: 0 0 8px; color: var(--soft); font-size: 13px; }
.box { max-width: 560px; margin: 12vh auto; padding: 0 24px; }
.box h1 { font-size: 22px; }
.box p { color: var(--soft); }
@media (max-width: 820px) {
  body { height: auto; }
  main { flex: none; flex-direction: column; }
  .frame { flex: none; height: 75vh; padding: 10px; }
  aside { flex: none; width: auto; border-left: 0; border-top: 1px solid var(--line); }
  .dev { margin-left: 0; }
}
`;

function shell(title: string, head: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
${head}<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

function agentLabel(record: VersionRecord): string {
  const agent = record.author.agent;
  if (!agent) return '';
  const name = esc(agent.client) + (agent.model ? ` (${esc(agent.model)})` : '');
  // Verified and unverified labels are shown differently: an unverified one is
  // only what the client said about itself.
  return agent.verified
    ? ` using <span class="agent verified" title="This home established the assistant's identity itself.">${name} ✓</span>`
    : ` using <span class="agent unverified" title="Unverified: this is what the assistant said about itself.">${name}</span> <span title="Unverified: this is what the assistant said about itself.">(unverified)</span>`;
}

export interface ArtifactPageInput {
  homeName: string;
  mcpUrl: string;
  descriptor: Record<string, any>;
  /** Newest first. */
  history: VersionRecord[];
  /** The version shown in the frame. */
  shown: string;
  /** Address of the entry file on the content origin, or null if it cannot be shown in a browser. */
  frameUrl: string | null;
}

export function artifactPage(input: ArtifactPageInput): string {
  const d = input.descriptor;
  const current = input.history[0]!.version;
  const isCurrent = input.shown === current;

  const items = input.history
    .map(record => {
      const href = record.version === current ? esc(d.id) : `${esc(d.id)}?version=${encodeURIComponent(record.version)}`;
      return `<li${record.version === input.shown ? ' class="shown"' : ''}>
<div class="v"><a href="${href}">${esc(record.version)}</a>${record.version === current ? '<span class="tag">current</span>' : ''}<time datetime="${esc(record.created)}">${esc(when(record.created))}</time></div>
<div class="msg">${esc(record.message)}</div>
<div class="who"><b>${esc(record.author.name)}</b>${agentLabel(record)}</div>
<div class="paths">${record.changed.map(p => `<code>${esc(p)}</code>`).join(', ')}</div>
</li>`;
    })
    .join('\n');

  const frame = input.frameUrl
    ? `<iframe src="${esc(input.frameUrl)}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="${esc(d.title)}"></iframe>`
    : '<div class="empty"><p>This home is set up without link access, so it cannot show the page in a browser.<br>An assistant connected to the home can still read and edit it.</p></div>';

  const head = `<link rel="alternate" type="${DESCRIPTOR_TYPE}" href="${esc(d.id)}">\n`;
  const body = `<header>
<h1>${esc(d.title)}</h1>
<span class="meta">${esc(input.shown)} · ${esc(when(d.updated))} · hosted by ${esc(input.homeName)}</span>
<span class="dev">development home</span>
</header>
${isCurrent ? '' : `<div class="note">You are looking at ${esc(input.shown)}, an earlier version. <a href="${esc(d.id)}">Go to the current version</a>.</div>`}
<main>
<div class="frame">${frame}</div>
<aside>
<h2>History</h2>
<ol>
${items}
</ol>
<div class="connect">
<h2>Edit from your assistant</h2>
<p>Add this home to your assistant as an MCP server, then give it this page's link and say what to change.</p>
<p><code>${esc(input.mcpUrl)}</code></p>
</div>
</aside>
</main>`;
  return shell(`${d.title} · ${input.homeName}`, head, body);
}

/** The one page given for an artifact that does not exist and for one the visitor may not see. */
export function notFoundPage(homeName: string): string {
  return shell(
    `Not found · ${homeName}`,
    '',
    `<div class="box"><h1>Nothing to show here</h1><p>There is no artifact at this address, or you may not see it.</p><p>${esc(homeName)}</p></div>`,
  );
}

export function indexPage(homeName: string, mcpUrl: string): string {
  return shell(
    homeName,
    '',
    `<div class="box"><h1>${esc(homeName)}</h1>
<p>A reference home for the <a href="https://portableartifact.org">Portable Artifact</a> protocol, version 0.1. For development and demonstration only: it signs people in with fixed test tokens, not OAuth.</p>
<p>MCP endpoint: <code>${esc(mcpUrl)}</code></p>
<p>Home metadata: <a href="/.well-known/portable-artifact"><code>/.well-known/portable-artifact</code></a></p></div>`,
  );
}
