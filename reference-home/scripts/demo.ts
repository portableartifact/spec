// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The specification's worked example ("An example, start to finish"), run for
// real against a home: three people, three assistants, one artifact.
//
//   npm run demo                                   start a home, run, stop it
//   npm run demo -- --home http://localhost:8787   run against a home started with `npm start`,
//                                                  and leave the artifact there to open in a browser
//
// Each "assistant" is an MCP client connected over Streamable HTTP with a
// different user's token. No model is involved: the edits are scripted.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Client } from '@modelcontextprotocol/client';
import { EXAMPLE_CONFIG_PATH } from '../src/config.ts';
import { call, checkBundle, sdkClient, startLocalHome, unpack } from './harness.ts';
import type { LocalHome, ToolOutcome } from './harness.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const example = (name: string) => readFileSync(join(repo, 'examples', 'quarterly-report', 'files', name), 'utf8');

/** Replaces text that must occur exactly once, as `replace` requires. */
function swap(text: string, from: string, to: string): string {
  assert.equal(text.split(from).length - 1, 1, `expected exactly one "${from.slice(0, 40)}…"`);
  return text.replace(from, () => to);
}

// The finished report is the example in this repository. The demonstration
// starts from an earlier draft of it (provisional figures, no risks section)
// and has the three assistants bring it to the finished state.
const FINAL_PAGE = example('index.html');
const FINAL_CONTEXT = example('CONTEXT.md');

const RISKS = FINAL_PAGE.slice(FINAL_PAGE.indexOf('  <section id="risks">'), FINAL_PAGE.indexOf('  <footer id="source">'));
const FIGURES: [provisional: string, final: string][] = [
  [
    '"summary": "Revenue grew about 11% on the previous quarter, led by North America. Figures are provisional."',
    '"summary": "Revenue grew 12.4% on the previous quarter, led by North America. All figures are final."',
  ],
  ['{ "label": "Revenue", "value": "$4.76m", "note": "+11% vs Q2" }', '{ "label": "Revenue", "value": "$4.82m", "note": "+12.4% vs Q2" }'],
  ['{ "name": "North America", "revenue": 2.35 }', '{ "name": "North America", "revenue": 2.41 }'],
  ['"source": "Source: finance export, provisional."', '"source": "Source: finance export, final Q3 close."'],
];
const CONTEXT_RISKS: [before: string, after: string][] = [
  ['- Sections, in order: headline tiles, revenue by region.\n', '- Sections, in order: headline tiles, revenue by region, risks to watch.\n- The risks section is plain HTML. Each risk is one `<li>` with a title and one sentence.\n'],
  ['- Keep it to one page.\n', '- Keep it to one page, with at most three risks.\n'],
];

let draftPage = swap(FINAL_PAGE, RISKS, '');
for (const [provisional, final] of FIGURES) draftPage = swap(draftPage, final, provisional);
let draftContext = FINAL_CONTEXT;
for (const [before, after] of CONTEXT_RISKS) draftContext = swap(draftContext, after, before);

// --- Output ---

const say = (line = '') => console.log(line);
let stepNumber = 0;
const step = (title: string) => say(`\n${++stepNumber}. ${title}`);
const show = (label: string, value: unknown) => say(`     ${label.padEnd(16)} ${typeof value === 'string' ? value : JSON.stringify(value)}`);

function expectOk(outcome: ToolOutcome): any {
  if (!outcome.ok) throw new Error(`Expected success, got: ${outcome.text}`);
  return outcome.data;
}

// --- Connect ---

const homeFlag = process.argv.indexOf('--home');
const remote = homeFlag === -1 ? null : process.argv[homeFlag + 1]?.replace(/\/$/, '');
if (homeFlag !== -1 && !remote) throw new Error('Usage: npm run demo -- --home http://localhost:8787');

let local: LocalHome | null = null;
let mcpUrl: string;
let doFetch: typeof fetch = fetch;
const clients: Client[] = [];
let connect: (user: string) => Promise<Client>;

if (remote) {
  // Against a running home: sign in with the example configuration's test tokens.
  const tokens = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8')).dev_auth.tokens as { user: string; token: string }[];
  mcpUrl = `${remote}/mcp`;
  connect = async user => {
    const token = tokens.find(t => t.user === user)!.token;
    const client = sdkClient(undefined, 'reference-home-demo');
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    clients.push(client);
    return client;
  };
} else {
  local = await startLocalHome();
  mcpUrl = `${local.running.home.config.public_url}/mcp`;
  doFetch = local.fetch;
  connect = local.connect;
}

try {
  say('Portable Artifact 0.2, a proposal: three people, three assistants, one artifact');
  say(`Home: ${mcpUrl}${local ? '  (started for this run on 127.0.0.1; https names are stood in for by the harness)' : ''}`);

  const asha = await connect('asha'); // owner, using "Assistant A"
  const ben = await connect('ben'); // editor, using "Assistant B"
  const mei = await connect('mei'); // editor, using "Assistant C"
  const vik = await connect('vik'); // viewer

  step('Asha asks assistant A for a Q3 revenue report. It creates the artifact.');
  const created = expectOk(
    await call(asha, 'artifact_create', {
      title: 'Q3 revenue report',
      kind: 'page',
      message: 'Create Q3 revenue report',
      agent: { provider: 'assistant-a.example', client: 'Assistant A' },
      files: [
        { path: 'index.html', content: draftPage },
        { path: 'CONTEXT.md', content: draftContext },
      ],
    }),
  );
  const id: string = created.id;
  show('artifact_create', `${created.version}  ${id}`);
  show('files', created.files.map((f: any) => `${f.path} (${f.size} bytes)`).join(', '));
  show('access', created.access);

  step('Ben pastes the link into assistant B. It finds the home from the link.');
  const descriptor = await (await doFetch(id, { headers: { Accept: 'application/vnd.portable-artifact+json' } })).json();
  show('GET id', `descriptor: "${descriptor.title}", ${descriptor.kind}, ${descriptor.version}, home.mcp ${descriptor.home.mcp}`);
  const metadata = await (await doFetch(new URL('/.well-known/portable-artifact', id))).json();
  show('GET well-known', `${metadata.name}, spec ${metadata.spec_versions.join(',')}, kinds ${Object.keys(metadata.kinds).join(',')}`);

  step('Assistant B reads the artifact and its context file, then updates the figures.');
  const benRead = expectOk(await call(ben, 'artifact_read', { id }));
  show('artifact_read', `${benRead.version}, role ${benRead.access.role}, context file ${benRead.context}`);
  // Mei's assistant reads the same version at about the same time.
  const meiRead = expectOk(await call(mei, 'artifact_read', { id }));
  const benEdit = expectOk(
    await call(ben, 'artifact_edit', {
      id,
      base_version: benRead.version,
      message: 'Update figures to the final Q3 close',
      agent: { provider: 'assistant-b.example', client: 'Assistant B' },
      changes: FIGURES.map(([provisional, final]) => ({ op: 'replace', path: 'index.html', old_text: provisional, new_text: final })),
    }),
  );
  show('artifact_edit', `base ${benRead.version} -> ${benEdit.version}  (4 replace changes to the JSON block)`);

  step('Mei, in assistant C, had also read v1. Her edit is based on it.');
  const risksChanges = [
    { op: 'replace', path: 'index.html', old_text: '  <footer id="source">', new_text: `${RISKS}  <footer id="source">` },
    ...CONTEXT_RISKS.map(([before, after]) => ({ op: 'replace', path: 'CONTEXT.md', old_text: before, new_text: after })),
  ];
  const meiEdit = { id, message: 'Add risks section', agent: { provider: 'assistant-c.example', client: 'Assistant C' } };
  const rejected = await call(mei, 'artifact_edit', { ...meiEdit, base_version: meiRead.version, changes: risksChanges });
  assert.equal(rejected.error?.code, 'conflict');
  show('artifact_edit', `base ${meiRead.version} -> REJECTED`);
  show('error', rejected.error);
  show('nothing changed', `current version is still ${expectOk(await call(mei, 'artifact_describe', { id })).version}`);

  step('Assistant C reads the current version, makes Mei\'s change again against it, and sends it.');
  const meiReread = expectOk(await call(mei, 'artifact_read', { id, version: rejected.error!.current_version }));
  const page = meiReread.contents.find((c: any) => c.path === 'index.html').text as string;
  assert.ok(page.includes('$4.82m'), 'what Mei\'s assistant read now has Ben\'s figures');
  const accepted = expectOk(await call(mei, 'artifact_edit', { ...meiEdit, base_version: meiReread.version, changes: risksChanges }));
  show('artifact_read', `${meiReread.version} (has Ben's figures)`);
  show('artifact_edit', `base ${meiReread.version} -> ${accepted.version}`);

  step('Vik can view the artifact but not change it.');
  const vikRead = expectOk(await call(vik, 'artifact_read', { id, paths: ['CONTEXT.md'] }));
  show('artifact_read', `ok, role ${vikRead.access.role}`);
  const refused = await call(vik, 'artifact_edit', {
    id,
    base_version: vikRead.version,
    message: 'Raise the revenue figure',
    changes: [{ op: 'replace', path: 'index.html', old_text: '$4.82m', new_text: '$9.99m' }],
  });
  assert.equal(refused.error?.code, 'forbidden');
  show('artifact_edit', 'REJECTED');
  show('error', refused.error);

  step('Asha opens the link. The history shows who did what, and with which assistant.');
  const history = expectOk(await call(asha, 'artifact_history', { id }));
  for (const v of [...history.versions].reverse()) {
    const agent = v.author.agent ? `${v.author.agent.client} (${v.author.agent.verified ? 'verified' : 'unverified'})` : 'no assistant named';
    say(`     ${v.version.padEnd(3)} ${v.created}  ${v.author.name.padEnd(8)} ${agent.padEnd(22)} ${v.message}  [${v.changed.join(', ')}]`);
  }
  assert.deepEqual(history.versions.map((v: any) => v.author.name), ['Mei T.', 'Ben O.', 'Asha R.']);
  const final = expectOk(await call(asha, 'artifact_read', { id }));
  const text = (path: string) => final.contents.find((c: any) => c.path === path).text as string;
  assert.equal(text('index.html'), FINAL_PAGE);
  assert.equal(text('CONTEXT.md'), FINAL_CONTEXT);
  show('result', 'index.html and CONTEXT.md are now byte for byte the files in examples/quarterly-report/files');
  const first = expectOk(await call(asha, 'artifact_read', { id, version: 'v1', paths: ['index.html'] }));
  assert.equal(first.contents[0].text, draftPage);
  show('v1', 'still reads back exactly as Asha\'s assistant wrote it');
  const html = await (await doFetch(id, { headers: { Accept: 'text/html' } })).text();
  assert.ok(html.includes('rel="alternate" type="application/vnd.portable-artifact+json"'));
  show('GET id (html)', 'a page for people, with the artifact in a sandboxed frame and a link to the descriptor');

  step('Asha exports the artifact with every version, and the bundle checker checks it.');
  const exported = expectOk(await call(asha, 'artifact_export', { id, versions: 'all' }));
  const zip = Buffer.from(await (await doFetch(exported.url)).arrayBuffer());
  assert.equal(zip.length, exported.size);
  assert.equal(createHash('sha256').update(zip).digest('hex'), exported.sha256);
  show('artifact_export', `${exported.size} bytes, sha256 ${exported.sha256.slice(0, 16)}…, link expires ${exported.expires}`);
  const dir = unpack(zip);
  const check = checkBundle(dir);
  rmSync(dir, { recursive: true, force: true });
  show('check-bundle', check.output.replace(dir, '<unpacked bundle>').replaceAll('\n', '\n' + ' '.repeat(22)));
  assert.equal(check.passed, true);

  step('Mei imports the bundle as a new artifact. The history comes with it.');
  const imported = await call(mei, 'artifact_import', { bundle_url: exported.url });
  if (imported.ok) {
    show('artifact_import', `${imported.data.version}  ${imported.data.id}`);
    show('origin', imported.data.origin);
    show('access', imported.data.access);
    const moved = expectOk(await call(mei, 'artifact_history', { id: imported.data.id }));
    show('history', moved.versions.map((v: any) => `${v.version} ${v.author.name}`).reverse().join(' · '));
  } else {
    show('artifact_import', imported.error);
  }

  say('\nDone. Every step above was a real MCP call over Streamable HTTP.');
  if (remote) say(`Open the artifact in a browser: ${id}`);
} finally {
  await Promise.allSettled(clients.map(c => c.close()));
  await local?.close();
}
