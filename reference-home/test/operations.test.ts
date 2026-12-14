// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The rules of version 0.2 for the operations, one by one, through a real MCP
// client: the kinds, every change operation, the title, the entry and the
// capabilities, uploads, fetched files, renders, the storage tools, and the
// sequence of the checks. test/home.test.ts has the rules that are older.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import { EXAMPLE_CONFIG_PATH, checkConfig } from '../src/config.ts';
import { Fail } from '../src/errors.ts';
import { Home } from '../src/home.ts';
import type { HomeOptions } from '../src/home.ts';
import { DEFAULT_KINDS } from '../src/kinds.ts';
import { DOCX_TYPE, PPTX_TYPE, XLSX_TYPE } from '../src/media.ts';
import { CONTENT_URL, PUBLIC_URL, call, sendFile, startLocalHome } from '../scripts/harness.ts';
import type { LocalHome, ToolOutcome } from '../scripts/harness.ts';
import { makeDocx, makePptx, makeXlsx } from './support/ooxml.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PAGE = '<!doctype html><html lang="en"><head><title>T</title></head><body><p>One</p></body></html>';
const DECK = '<!doctype html><html lang="en"><head><title>T</title></head><body><section id="a"><h1>A</h1></section><section id="b"></section></body></html>';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const hashOf = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** What the host of the `fetch` tests serves, by path. Each request the home makes is recorded. */
const served = new Map<string, () => Response | Promise<Response>>();
const requests: { url: string; init: any }[] = [];

let home: LocalHome;
let asha: Client; // owner
let ben: Client; // editor
let vik: Client; // viewer

before(async () => {
  home = await startLocalHome({
    configure: raw => {
      raw.rate_limit_per_minute = 100_000;
      raw.fetch_hosts = ['cdn.example.org'];
      raw.custom_kinds = {
        'com.example/whiteboard': { entry_types: ['application/json'] },
        'com.example/motion': { base: 'page', entry_types: ['text/html'] },
        'com.example/native': { base: 'document', entry_types: ['text/markdown'], edit_files: false },
      };
    },
    outside: (url, init) => {
      requests.push({ url, init });
      return served.get(new URL(url).pathname)?.() ?? new Response('secret detail', { status: 404 });
    },
  });
  [asha, ben, vik] = await Promise.all([home.connect('asha'), home.connect('ben'), home.connect('vik')]);
});
after(() => home.close());

type Json = Record<string, unknown>;
function ok(outcome: ToolOutcome): any {
  assert.equal(outcome.ok, true, outcome.text.slice(0, 600));
  return outcome.data;
}
function fails(outcome: ToolOutcome, code: string, extra: Json = {}, label = ''): any {
  assert.equal(outcome.ok, false, `${label} must fail with ${code}`);
  assert.equal(outcome.error!.code, code, `${label}: ${outcome.text.slice(0, 600)}`);
  for (const [key, value] of Object.entries(extra)) assert.equal(outcome.error![key], value, `${label}: ${key} in ${outcome.text.slice(0, 400)}`);
  return outcome.error;
}
const make = (args: Json, client = asha) => call(client, 'artifact_create', { title: 'T', kind: 'page', files: [{ path: 'index.html', content: PAGE }], ...args });
const doc = (more: Json[] = [], args: Json = {}) => make({ kind: 'document', entry: 'a.md', files: [{ path: 'a.md', content: '# A\n' }, ...more], ...args });
const edit = (d: any, args: Json, client = ben) => call(client, 'artifact_edit', { id: d.id, base_version: d.version, message: 'Change', ...args });
const change = (d: any, ...changes: Json[]) => edit(d, { changes });
const paths = (d: any) => d.files.map((f: any) => f.path);
const versionOf = async (d: any) => ok(await call(ben, 'artifact_describe', { id: d.id })).version;
const textOf = async (d: any, path: string, version?: string) => ok(await call(ben, 'artifact_read', { id: d.id, paths: [path], ...(version ? { version } : {}) })).contents[0].text;
const lastRecord = async (d: any) => ok(await call(ben, 'artifact_history', { id: d.id, limit: 1 })).versions[0];

describe('home metadata', () => {
  test('has the kinds with the custom ones, the four limits, the fetch hosts and the files origin', async () => {
    const metadata = await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json();
    assert.deepEqual(metadata.kinds, {
      ...DEFAULT_KINDS,
      'com.example/whiteboard': ['application/json'],
      'com.example/motion': ['text/html'],
      'com.example/native': ['text/markdown'],
    });
    for (const name of ['max_files', 'max_file_bytes', 'max_artifact_bytes', 'max_inline_bytes']) assert.ok(metadata.limits[name] > 0, name);
    assert.deepEqual(metadata.fetch_hosts, ['cdn.example.org']);
    assert.equal(metadata.files_origin, CONTENT_URL);
  });
});

describe('artifact_create: kinds and formats', () => {
  test('makes an artifact of each standard kind in each text format, with the type of the entry', async () => {
    for (const [kind, entry, content, type] of [
      ['page', 'index.html', PAGE, 'text/html'],
      ['document', 'notes/memo.md', '# Memo', 'text/markdown'],
      ['slides', 'index.html', DECK, 'text/html'],
      ['sheet', 'costs.csv', 'a,b\n1,2\n', 'text/csv'],
      ['diagram', 'flow.mmd', 'graph TD; A-->B', 'application/vnd.mermaid'],
      ['image', 'logo.svg', SVG, 'image/svg+xml'],
      ['code', 'main.py', 'print(1)', 'text/plain'],
      // For `code` any ending and any media type is right, and so is a name with no ending.
      ['code', 'data.json', '{}', 'application/json'],
      ['code', 'looks-like.png', 'text', 'image/png'],
      ['code', 'Makefile', 'all:', 'text/plain'],
    ] as const) {
      const d = ok(await make({ kind, ...(entry === 'index.html' ? {} : { entry }), files: [{ path: entry, content }] }));
      assert.equal(d.kind, kind);
      assert.equal(d.entry, entry);
      assert.equal(d.files[0].type, type);
      assert.equal('renders' in d, false, 'a text format has no render');
    }
  });

  test('"entry" that is left out is index.html for a page, for slides and for a custom kind with one of these as its base', async () => {
    assert.equal(ok(await make({})).entry, 'index.html');
    const deck = { files: [{ path: 'index.html', content: DECK }] };
    assert.equal(ok(await make({ kind: 'slides', ...deck })).entry, 'index.html');
    assert.equal(ok(await make({ kind: 'com.example/motion' })).entry, 'index.html');
    assert.equal(ok(await make({ kind: 'org.other/deck', base: 'slides', ...deck })).entry, 'index.html');
    fails(await make({ files: [{ path: 'main.html', content: PAGE }] }), 'invalid_edit', { rule: 'K-ENTRY-1' });
    fails(await make({ entry: 'main.html', files: [{ path: 'main.html', content: PAGE }] }), 'invalid_edit', { rule: 'K-PAGE-1' });
  });

  test('"entry" is required for each other kind, also when index.html is there', async () => {
    for (const args of [
      { kind: 'document' }, { kind: 'sheet' }, { kind: 'diagram' }, { kind: 'image' }, { kind: 'code' }, { kind: 'file' },
      { kind: 'com.example/whiteboard' }, { kind: 'com.example/native' }, { kind: 'org.other/note', base: 'document' },
    ] as Json[]) {
      const error = fails(await make({ ...args, files: [{ path: 'index.html', content: PAGE }, { path: 'a.md', content: 'x' }] }), 'invalid_request', {}, JSON.stringify(args));
      assert.match(error.message, /"entry" is required/);
    }
    // A kind that the home does not list comes first: an entry would not help.
    fails(await make({ kind: 'poll' }), 'unsupported');
  });

  test('a path that is two times in "files" is invalid_request, before a file is fetched', async () => {
    served.set('/twice', () => new Response(PAGE));
    requests.length = 0;
    const url = 'https://cdn.example.org/twice';
    for (const files of [
      [{ path: 'index.html', content: PAGE }, { path: 'a.txt', content: '1' }, { path: 'a.txt', content: '1' }],
      [{ path: 'index.html', url }, { path: 'index.html', content: PAGE }],
      [{ op: 'fetch', path: 'index.html', url }, { op: 'fetch', path: 'index.html', url }],
    ]) assert.match(fails(await make({ files }), 'invalid_request').message, /"files" has "(a\.txt|index\.html)" two times/);
    assert.equal(requests.length, 0);
    // Two paths that differ only by case are two paths. They cannot be together, which is a different fault.
    fails(await make({ files: [{ path: 'index.html', content: PAGE }, { path: 'a.txt', content: '1' }, { path: 'A.txt', content: '1' }] }), 'invalid_edit', { change_index: 2 });
    // In an edit the changes are applied one after the other, so the same path can come again.
    const d = ok(await doc());
    assert.equal(await textOf(ok(await change(d, { op: 'write', path: 'b.md', content: '1' }, { op: 'write', path: 'b.md', content: '2' })), 'b.md'), '2');
  });

  test('a kind or a format that the home does not list is unsupported, and wins over a fault of the arguments', async () => {
    for (const args of [
      { kind: 'poll' }, { kind: 'Page' }, { kind: 'constructor' }, { kind: 'org.other/thing' },
      { kind: 'document', entry: 'a.html' },
      { kind: 'diagram', entry: 'a.vl.json' },
      { kind: 'file', entry: 'a.pdf' },
      { kind: 'image', entry: 'README' },
      { kind: 'poll', title: '', files: [] },
    ] as Json[]) fails(await make(args), 'unsupported', {}, JSON.stringify(args));
    // `file` takes neither type that a name with an unknown ending can have.
    fails(await make({ kind: 'file', entry: 'x.unknown', files: [{ path: 'x.unknown', content: 'x' }] }), 'unsupported');
  });

  test('applies the validity checks, and names the rule', async () => {
    for (const [args, rule] of [
      [{ kind: 'slides', files: [{ path: 'index.html', content: PAGE }] }, 'K-SLIDES-1'],
      [{ kind: 'slides', files: [{ path: 'index.html', content: '<body><section></section></body>' }] }, 'K-SLIDES-2'],
      [{ kind: 'sheet', entry: 'a.csv', files: [{ path: 'a.csv', content: 'a,b\n1\n' }] }, 'K-SHEET-1'],
      [{ kind: 'image', entry: 'a.svg', files: [{ path: 'a.svg', content: '<p/>' }] }, 'K-IMAGE-1'],
      [{ kind: 'image', entry: 'a.png', files: [{ path: 'a.png', content: 'no' }] }, 'K-IMAGE-2'],
      [{ kind: 'code', entry: 'a.py', files: [{ path: 'a.py', content: '/w==', encoding: 'base64' }] }, 'K-TEXT-1'],
      // An Office file that is not the entry is checked also.
      [{ files: [{ path: 'index.html', content: PAGE }, { path: 'x.docx', content: 'no' }] }, 'K-OOXML-1'],
    ] as [Json, string][]) {
      const error = fails(await make(args), 'invalid_edit', { rule }, rule);
      assert.equal('change_index' in error, false, 'a validity check is about the files after the last change');
    }
  });

  test('a fault of an argument is invalid_request, and nothing is made', async () => {
    const before = ok(await call(asha, 'artifact_list')).items.length;
    for (const args of [
      { title: undefined }, { title: '' }, { title: ' ' }, { title: ' \u00a0\u3000' }, { message: '  ' }, { title: 'x'.repeat(201) }, { title: 7 }, { kind: undefined }, { kind: 7 },
      { files: [] }, { files: 'x' }, { files: undefined }, { entry: '../x' }, { entry: 7 },
      { base: 'page' }, { capabilities: 'storage' }, { capabilities: ['Storage'] }, { capabilities: ['storage', 'storage'] }, { capabilities: [''] },
      { message: 'a\nb' }, { agent: {} }, { agent: 'me' },
    ] as Json[]) fails(await make(args), 'invalid_request', {}, JSON.stringify(args));
    assert.equal(ok(await call(asha, 'artifact_list')).items.length, before);
    // 200 characters are 200 code points, and the message that the home writes then is cut between two of them.
    const long = '\u{1F600}'.repeat(200);
    assert.equal(ok(await make({ title: long })).title, long);
  });

  test('each file has exactly one of content, upload and url', async () => {
    for (const file of [
      { path: 'index.html' }, { path: 'index.html', content: PAGE, url: 'https://cdn.example.org/x' }, { path: 'index.html', content: PAGE, upload: 'up_1' },
      { op: 'fetch', path: 'index.html', content: PAGE }, { op: 'write', path: 'index.html', url: 'https://cdn.example.org/x' },
      { op: 'delete', path: 'index.html', content: PAGE }, 'index.html', null,
    ]) fails(await make({ files: [file] }), 'invalid_request', { change_index: undefined }, JSON.stringify(file));
    // What the schema cannot say is a fault of the change.
    fails(await make({ files: [{ path: '/x', content: 'x' }] }), 'invalid_edit', { change_index: 0 });
    ok(await make({ files: [{ op: 'write', path: 'index.html', content: PAGE }] }));
  });

  test('warns of a file that the page names and the artifact does not have', async () => {
    const files = [{ path: 'index.html', content: '<!doctype html><title>T</title><img src="there.svg"><img src="gone.svg">' }, { path: 'there.svg', content: SVG }];
    const { warnings } = ok(await make({ files }));
    assert.deepEqual(warnings.map((w: any) => [w.code, w.path]), [['missing_reference', 'index.html']]);
    assert.match(warnings[0].message, /"gone\.svg"/);
    assert.doesNotMatch(warnings[0].message, /there\.svg/);
  });

  test('warns of an address on a different origin, and makes the artifact all the same', async () => {
    const d = ok(await make({ files: [{ path: 'index.html', content: '<!doctype html><script src="https://cdn.example/x.js"></script>' }] }));
    assert.equal(d.warnings[0].code, 'outside_reference');
    assert.equal(d.warnings[0].path, 'index.html');
    assert.match(d.warnings[0].message, /cdn\.example/);
    const fixed = ok(await change(d, { op: 'write', path: 'index.html', content: PAGE }));
    assert.equal('warnings' in fixed, false);
  });
});

describe('custom kinds', () => {
  const BOARD = { kind: 'com.example/whiteboard', entry: 'board.json', files: [{ path: 'board.json', content: '{"a": "```"}' }] };

  test('one that the home lists with no base has a render of its text', async () => {
    const d = ok(await make(BOARD));
    assert.equal('base' in d, false);
    assert.deepEqual(d.renders, ['text/markdown']);
    const render = ok(await call(vik, 'artifact_render', { id: d.id, format: 'text/markdown' }));
    assert.deepEqual(render, { version: 'v1', parts_total: 1, items: [{ part: 1, text: '````\n{"a": "```"}\n````\n' }] });
  });

  test('one that the home lists with a base has that base, given or not, and no other', async () => {
    assert.equal(ok(await make({ kind: 'com.example/motion' })).base, 'page');
    assert.equal(ok(await make({ kind: 'com.example/motion', base: 'page' })).base, 'page');
    fails(await make({ kind: 'com.example/motion', base: 'slides' }), 'invalid_request');
    fails(await make({ ...BOARD, base: 'page' }), 'invalid_request');
    fails(await make({ kind: 'com.example/motion', entry: 'x.html', files: [{ path: 'x.html', content: PAGE }] }), 'invalid_edit', { rule: 'K-PAGE-1' });
  });

  test('one that the home does not list is taken as its base kind, and keeps its name', async () => {
    const d = ok(await make({ kind: 'org.other/deck', base: 'slides', files: [{ path: 'index.html', content: DECK }] }));
    assert.deepEqual([d.kind, d.base], ['org.other/deck', 'slides']);
    fails(await make({ kind: 'org.other/deck', base: 'slides' }), 'invalid_edit', { rule: 'K-SLIDES-1' });
    for (const base of [undefined, 'poll', 'org.other/deck']) fails(await make({ kind: 'org.other/deck', base }), 'unsupported', {}, String(base));
  });

  test('when the home takes no file changes for it, such an edit is unsupported and the others work', async () => {
    const d = ok(await make({ kind: 'com.example/native', entry: 'a.md', files: [{ path: 'a.md', content: 'x' }] }));
    assert.equal(d.access.edit_files, false);
    // The condition is part of step 3: it comes before the arguments and the base version.
    fails(await edit(d, { changes: [], base_version: 'v9', message: '' }), 'unsupported');
    fails(await change(d, { op: 'write', path: 'b.md', content: 'x' }), 'unsupported');
    assert.equal(ok(await edit(d, { title: 'New' })).title, 'New');
    fails(await edit({ ...d, version: 'v2' }, { changes: [{ op: 'delete', path: 'x' }] }, vik), 'forbidden');
  });
});

describe('title, entry and capabilities', () => {
  test('an edit of one of them makes a version with no file change, and each version keeps its own', async () => {
    const d = ok(await doc([{ path: 'b.md', content: '# B' }], { title: 'One', capabilities: ['storage'] }));
    assert.deepEqual(await lastRecord(d), {
      version: 'v1', parent: null, created: d.updated, author: { name: 'Asha R.' }, message: 'Create One', changed: ['a.md', 'b.md'],
      title: 'One', entry: 'a.md', capabilities: ['storage'],
    });

    const titled = ok(await edit(d, { title: 'Two' }));
    assert.equal(titled.title, 'Two');
    let record = await lastRecord(d);
    assert.deepEqual([record.changed, record.title, 'entry' in record, 'capabilities' in record], [[], 'Two', false, false]);

    const entered = ok(await edit(titled, { entry: 'b.md' }));
    assert.deepEqual(paths(entered), ['b.md', 'a.md'], 'the entry is listed first');
    record = await lastRecord(d);
    assert.deepEqual([record.changed, 'title' in record, record.entry], [[], false, 'b.md']);

    const capable = ok(await edit(entered, { capabilities: ['x-probe', 'com.example/sound', 'model'] }));
    assert.deepEqual(capable.capabilities, ['x-probe', 'com.example/sound', 'model'], 'a name that the home does not know is kept');
    const none = ok(await edit(capable, { capabilities: [] }));
    assert.equal('capabilities' in none, false);
    assert.deepEqual((await lastRecord(d)).capabilities, []);

    for (const [version, title, entry, capabilities] of [
      ['v1', 'One', 'a.md', ['storage']], ['v2', 'Two', 'a.md', ['storage']], ['v3', 'Two', 'b.md', ['storage']], ['v5', 'Two', 'b.md', undefined],
    ] as const) {
      const at = ok(await call(vik, 'artifact_describe', { id: d.id, version }));
      assert.deepEqual([at.title, at.entry, at.capabilities], [title, entry, capabilities], version);
    }
    const listed = ok(await call(vik, 'artifact_list', { query: 'tWo' })).items.find((item: any) => item.id === d.id);
    assert.deepEqual([listed.title, listed.entry_type], ['Two', 'text/markdown']);
  });

  test('an edit that changes none of the four is invalid_edit with no change_index, and one that has none of them is invalid_request', async () => {
    const d = ok(await doc([], { capabilities: ['model', 'storage'] }));
    for (const args of [
      { title: 'T' }, { entry: 'a.md' }, { capabilities: ['storage', 'model'] }, { title: 'T', entry: 'a.md' },
      { changes: [{ op: 'write', path: 'a.md', content: '# A\n' }], title: 'T' },
    ] as Json[]) assert.equal('change_index' in fails(await edit(d, args), 'invalid_edit', {}, JSON.stringify(args)), false);
    for (const args of [{}, { changes: [] }, { changes: {} }, { title: '' }, { title: '  ' }, { message: ' ', title: 'X' }, { title: 'a‮b' }, { entry: 'a//b' }, { entry: 1 }, { capabilities: [1] }, { message: undefined, title: 'X' }, { base_version: 4, title: 'X' }] as Json[]) {
      fails(await edit(d, args), 'invalid_request', {}, JSON.stringify(args));
    }
    assert.equal(await versionOf(d), 'v1');
  });

  test('a new entry must be in the result and right for the kind', async () => {
    const d = ok(await doc([{ path: 'b.csv', content: 'a' }]));
    fails(await edit(d, { entry: 'missing.md' }), 'invalid_edit', { rule: 'K-ENTRY-1' });
    // In an edit, a format that the home does not list is a failed check and not "unsupported".
    fails(await edit(d, { entry: 'b.csv' }), 'invalid_edit', { rule: 'K-ENTRY-2' });
    const both = ok(await edit(d, { entry: 'c.md', changes: [{ op: 'write', path: 'c.md', content: 'x' }, { op: 'delete', path: 'a.md' }] }));
    assert.deepEqual(paths(both), ['c.md', 'b.csv']);
  });

  test('a home can let only the owner change the title', async () => {
    const strict = await startLocalHome({ configure: raw => { raw.title_role = 'owner'; } });
    try {
      const [owner, editor] = [await strict.connect('asha'), await strict.connect('ben')];
      const d = ok(await make({}, owner));
      // Step 2: before the arguments, before the base version, and for the same title too.
      fails(await edit(d, { title: '', base_version: 'v9' }, editor), 'forbidden');
      fails(await edit(d, { title: 'T' }, editor), 'forbidden');
      ok(await edit(d, { capabilities: ['storage'] }, editor));
      assert.equal(ok(await edit({ ...d, version: 'v2' }, { title: 'New' }, owner)).title, 'New');
      // Who makes an artifact owns it, whatever their role at the home.
      ok(await edit(ok(await make({}, editor)), { title: 'Mine' }, editor));
    } finally {
      await strict.close();
    }
  });
});

describe('changes', () => {
  test('move gives a file a new path, and "changed" has the two', async () => {
    const d = ok(await doc([{ path: 'img/x.png', content: PNG.toString('base64'), encoding: 'base64' }, { path: 'n.md', content: 'n' }, { path: 'LICENSE', content: 'x' }]));
    const moved = ok(await change(d, { op: 'move', path: 'img/x.png', to: 'pictures/y.PNG' }));
    const file = moved.files.find((f: any) => f.path === 'pictures/y.PNG');
    assert.deepEqual([file.type, file.sha256], ['image/png', hashOf(PNG)]);
    assert.deepEqual((await lastRecord(d)).changed, ['pictures/y.PNG', 'img/x.png']);
    // A different case is a different path, and the old one is gone when the two would be compared.
    ok(await change(moved, { op: 'move', path: 'n.md', to: 'N.md' }));
  });

  test('move is refused in each case that the specification lists', async () => {
    const d = ok(await doc([{ path: 'n.md', content: 'n' }, { path: 'LICENSE', content: 'x' }]));
    for (const c of [
      { path: 'gone.md', to: 'x.md' }, { path: 'n.md', to: 'LICENSE' }, { path: 'n.md', to: 'n.md' }, { path: 'a.md', to: 'x.md' },
      { path: 'n.md', to: 'n.txt' }, { path: 'n.md', to: '../n.md' }, { path: 'LICENSE', to: 'LICENSE.md' },
    ]) fails(await change(d, { op: 'move', ...c }), 'invalid_edit', { change_index: 0 }, JSON.stringify(c));
    fails(await change(d, { op: 'move', path: 'n.md' }), 'invalid_request');
    // The state that counts is the one when the change is applied.
    fails(await change(d, { op: 'write', path: 'x.md', content: 'x' }, { op: 'move', path: 'n.md', to: 'x.md' }), 'invalid_edit', { change_index: 1 });
    ok(await change(d, { op: 'delete', path: 'LICENSE' }, { op: 'write', path: 'z.txt', content: 'z' }, { op: 'move', path: 'z.txt', to: 'LICENSE' }));
  });

  test('the entry can be deleted only by an edit that sets a different entry', async () => {
    const d = ok(await doc([{ path: 'b.md', content: 'b' }]));
    const remove = { op: 'delete', path: 'a.md' };
    fails(await change(d, remove), 'invalid_edit', { change_index: 0 });
    fails(await change(d, remove, { op: 'write', path: 'a.md', content: 'again' }), 'invalid_edit', { change_index: 0 });
    fails(await edit(d, { changes: [remove], entry: 'a.md' }), 'invalid_edit', { change_index: 0 });
    assert.deepEqual(paths(ok(await edit(d, { changes: [remove], entry: 'b.md' }))), ['b.md']);
  });

  test('the entry can be moved only by an edit that sets a different entry', async () => {
    const d = ok(await doc([{ path: 'b.md', content: 'b' }]));
    const move = { op: 'move', path: 'a.md', to: 'new.md' };
    assert.match(fails(await change(d, move), 'invalid_edit', { change_index: 0 }).message, /Set "entry" in the same edit/);
    fails(await edit(d, { changes: [move], entry: 'a.md' }), 'invalid_edit', { change_index: 0 });
    // The new entry must be in the new version, as for each edit that sets one.
    fails(await edit(d, { changes: [move], entry: 'gone.md' }), 'invalid_edit', { rule: 'K-ENTRY-1' });
    const other = ok(await edit(d, { changes: [move], entry: 'b.md' }));
    assert.deepEqual([other.entry, paths(other)], ['b.md', ['b.md', 'new.md']]);
    const moved = ok(await edit(other, { changes: [{ op: 'move', path: 'b.md', to: 'c.md' }], entry: 'c.md' }));
    assert.deepEqual([moved.entry, paths(moved)], ['c.md', ['c.md', 'new.md']]);
    const record = await lastRecord(d);
    assert.deepEqual([record.changed, record.entry], [['c.md', 'b.md'], 'c.md']);
  });

  test('two paths that cannot be together count in the result only, and the error names the later change', async () => {
    const d = ok(await doc([{ path: 'notes', content: 'n' }]));
    ok(await change(d, { op: 'write', path: 'notes/x.md', content: 'x' }, { op: 'delete', path: 'notes' }));
    const e = ok(await doc([{ path: 'b', content: 'n' }]));
    fails(await change(e, { op: 'write', path: 'c', content: 'x' }, { op: 'write', path: 'b/x.md', content: 'x' }, { op: 'write', path: 'd', content: 'x' }), 'invalid_edit', { change_index: 1 });
    fails(await change(e, { op: 'write', path: 'B', content: 'x' }), 'invalid_edit', { change_index: 0 });
  });

  test('a change that breaks the schema is invalid_request, before the base version is looked at', async () => {
    const d = ok(await doc());
    for (const c of [
      null, 'x', [], {}, { op: 'rename', path: 'a.md' }, { op: 'write', path: 'x' }, { op: 'write', path: 'x', content: 1 },
      { op: 'write', path: 'x', content: 'a', upload: 'up_1' }, { op: 'write', path: 'x', upload: 'up_1', encoding: 'utf8' }, { op: 'write', path: 'x', upload: 7 },
      { op: 'write', path: 'x', content: 'a', encoding: 'hex' }, { op: 'write', path: 'x', content: null },
      { op: 'write', content: 'x' }, { op: 'replace', path: 'a.md', old_text: 'A' }, { op: 'replace', path: 'a.md', old_text: '', new_text: 'A' }, { op: 'restore' }, { op: 'restore', version: 1 },
    ]) for (const base_version of ['v1', 'v0']) {
      const error = fails(await edit(d, { base_version, changes: [{ op: 'write', path: 'ok', content: '' }, c] }), 'invalid_request', { change_index: undefined }, JSON.stringify(c));
      assert.match(error.message, /^Change 1\b/);
    }
    // Content that is not valid in its encoding is a fault of the change, and is found after the conflict.
    for (const content of ['YQ', 'Y===', 'YQ==\n']) {
      const c = { op: 'write', path: 'x', content, encoding: 'base64' };
      fails(await change(d, { op: 'write', path: 'ok', content: '' }, c), 'invalid_edit', { change_index: 1 }, content);
      fails(await edit(d, { base_version: 'v0', changes: [c] }), 'conflict', {}, content);
    }
    assert.equal(await versionOf(d), 'v1');
  });
});

describe('restore', () => {
  test('makes the files and the entry as they were, and not the title or the capabilities', async () => {
    const d = ok(await doc([{ path: 'b.md', content: 'b' }], { title: 'One', capabilities: ['model'] }));
    const second = ok(await edit(d, { title: 'Two', capabilities: [], entry: 'c.md', changes: [{ op: 'write', path: 'c.md', content: 'c' }, { op: 'delete', path: 'a.md' }] }));
    const back = ok(await change(second, { op: 'restore', version: 'v1' }));
    assert.deepEqual([back.version, back.title, back.entry, back.capabilities, paths(back)], ['v3', 'Two', 'a.md', undefined, ['a.md', 'b.md']]);
    const record = await lastRecord(d);
    assert.deepEqual([record.restored_from, record.entry, record.changed, 'title' in record], ['v1', 'a.md', ['a.md', 'c.md'], false]);
    assert.equal(await textOf(d, 'a.md'), '# A\n');
    // The same call can change the title and the capabilities.
    const third = ok(await edit(back, { title: 'Three', capabilities: ['storage'], changes: [{ op: 'restore', version: 'v2' }] }));
    assert.deepEqual([third.title, third.entry, third.capabilities], ['Three', 'c.md', ['storage']]);
  });

  test('to a format that the home no longer lists is K-ENTRY-2', async t => {
    const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
    raw.data_dir = mkdtempSync(join(tmpdir(), 'pa-restore-'));
    t.after(() => rmSync(raw.data_dir, { recursive: true, force: true }));
    const owner = { id: 'asha', name: 'Asha R.', role: 'owner' } as const;
    const files = (path: string) => [{ path, content: 'x' }];
    raw.kinds = { file: ['text/plain', 'text/csv'] };
    const first = new Home(checkConfig(raw, '/'));
    const d: any = await first.create(owner, { kind: 'file', title: 'T', entry: 'a.csv', files: files('a.csv') });
    await first.edit(owner, { id: d.id, base_version: 'v1', message: 'm', entry: 'a.txt', changes: [{ op: 'write', path: 'a.txt', content: 'x' }] });
    raw.kinds = { file: ['text/plain'] };
    const second = new Home(checkConfig(raw, '/'));
    await assert.rejects(second.edit(owner, { id: d.id, base_version: 'v2', message: 'm', changes: [{ op: 'restore', version: 'v1' }] }), (error: unknown) => error instanceof Fail && error.code === 'invalid_edit' && error.extra.rule === 'K-ENTRY-2');
    // The same format in a create is "unsupported": the home does not take it at all.
    await assert.rejects(second.create(owner, { kind: 'file', title: 'T', entry: 'a.csv', files: files('a.csv') }), (error: unknown) => error instanceof Fail && error.code === 'unsupported');
  });

  test('a format that the home no longer lists stops only an edit that selects the entry', async t => {
    const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
    raw.data_dir = mkdtempSync(join(tmpdir(), 'pa-format-'));
    t.after(() => rmSync(raw.data_dir, { recursive: true, force: true }));
    const owner = { id: 'asha', name: 'Asha R.', role: 'owner' } as const;
    raw.kinds = { file: ['text/plain', 'text/csv'] };
    const d: any = await new Home(checkConfig(raw, '/')).create(owner, { kind: 'file', title: 'T', entry: 'a.csv', files: [{ path: 'a.csv', content: 'x' }, { path: 'b.csv', content: 'x' }, { path: 'c.foo', content: 'x' }] });
    raw.kinds = { file: ['text/plain'] };
    const later = new Home(checkConfig(raw, '/'));
    const send = (base_version: string, more: Json): Promise<any> => later.edit(owner, { id: d.id, base_version, message: 'm', ...more });
    const refused = (work: Promise<unknown>) => assert.rejects(work, (error: unknown) => error instanceof Fail && error.code === 'invalid_edit' && error.extra.rule === 'K-ENTRY-2');
    assert.equal((later.describe(owner, { id: d.id }) as any).access.edit_files, true);
    assert.equal((await send('v1', { changes: [{ op: 'write', path: 'CONTEXT.md', content: 'x' }] })).version, 'v2');
    assert.equal((await send('v2', { changes: [{ op: 'write', path: 'a.csv', content: 'y' }] })).version, 'v3');
    await refused(send('v3', { entry: 'b.csv' }));
    await refused(send('v3', { changes: [{ op: 'restore', version: 'v1' }] }));
    assert.equal((await send('v3', { entry: 'c.foo' })).version, 'v4');
    // New bytes can change the type of a name that is not in the table. The edit names no entry and no restore, so the rule does not apply.
    assert.equal((await send('v4', { changes: [{ op: 'write', path: 'c.foo', encoding: 'base64', content: '/w==' }] })).version, 'v5');
  });

  test('is refused when it is not alone, when the version is not there, and when nothing changes', async () => {
    const d = ok(await doc());
    const second = ok(await change(d, { op: 'write', path: 'b.md', content: 'b' }));
    for (const base_version of ['v2', 'v1']) {
      const send = (args: Json) => edit(second, { base_version, ...args });
      fails(await send({ changes: [{ op: 'restore', version: 'v1' }, { op: 'delete', path: 'b.md' }] }), 'invalid_request');
      fails(await send({ changes: [{ op: 'write', path: 'c.md', content: 'c' }, { op: 'restore', version: 'v1' }] }), 'invalid_request');
      fails(await send({ changes: [{ op: 'restore', version: 'v1' }], entry: 'a.md' }), 'invalid_request');
    }
    for (const version of ['v9', '', '..']) fails(await change(second, { op: 'restore', version }), 'not_found', {}, version);
    fails(await change(second, { op: 'restore', version: 'v2' }), 'invalid_edit');
    assert.equal(await versionOf(d), 'v2');
  });
});

describe('artifact_upload', () => {
  const ask = (args: Json, client = ben) => call(client, 'artifact_upload', { size: PNG.length, sha256: hashOf(PNG), ...args });

  test('the bytes go to a link on the files origin with no token, and one write uses them', async () => {
    const d = ok(await doc());
    const asked = ok(await ask({ id: d.id }));
    assert.deepEqual(Object.keys(asked).sort(), ['expires', 'upload', 'url']);
    assert.equal(new URL(asked.url).origin, CONTENT_URL);
    assert.ok(Date.parse(asked.expires) > Date.now());
    const use = { op: 'write', path: 'x.png', upload: asked.upload };
    fails(await change(d, use), 'invalid_edit', { change_index: 0 }, 'before the bytes are there');

    const put = (url: string, body: Uint8Array) => home.fetch(url, { method: 'PUT', body: Buffer.from(body) });
    assert.equal((await home.fetch(asked.url)).status, 404, 'the link gives nothing back');
    assert.equal((await put(asked.url.slice(0, -1) + (asked.url.endsWith('A') ? 'B' : 'A'), PNG)).status, 404);
    assert.equal((await put(asked.url, PNG.subarray(1))).status, 400, 'a length that is not the declared one');
    assert.equal((await put(asked.url, PNG)).status, 204);
    assert.equal((await put(asked.url, PNG)).status, 409, 'the link works one time');
    // The application origin takes no bytes.
    assert.equal((await put(asked.url.replace(CONTENT_URL, PUBLIC_URL), PNG)).status, 405);
    assert.equal((await put(`${CONTENT_URL}/f/x`, PNG)).status, 405);

    // Another user gets the answer of an upload that is not there.
    const stranger = fails(await edit(d, { changes: [use] }, asha), 'invalid_edit', { change_index: 0 });
    const unknown = fails(await edit(d, { changes: [{ ...use, upload: 'up_000000000000000000000000' }] }, asha), 'invalid_edit');
    assert.equal(stranger.message, unknown.message);

    // An edit that fails leaves the upload as it was.
    fails(await change(d, use, { op: 'delete', path: 'gone' }), 'invalid_edit', { change_index: 1 });
    fails(await change(d, use, { op: 'write', path: 'y.png', upload: asked.upload }), 'invalid_edit', { change_index: 1 }, 'two writes in one edit');
    fails(await edit(d, { base_version: 'v0', changes: [use] }), 'conflict');
    const stored = ok(await change(d, use));
    assert.equal(stored.files.find((f: any) => f.path === 'x.png').sha256, hashOf(PNG));
    fails(await change(stored, { ...use, path: 'z.png' }), 'invalid_edit', { change_index: 0 }, 'it works one time');
    assert.deepEqual(readdirSync(join(home.running.home.config.data_dir, 'uploads')), [], 'the bytes that were used are gone from the folder');
  });

  test('an upload that a later change of the same edit writes over is not used up', async () => {
    const d = ok(await doc());
    const [kept, unused] = [await sendFile(home, ben, PNG), await sendFile(home, ben, Buffer.from('other'))];
    const first = ok(await change(d, { op: 'write', path: 'x.png', upload: kept }, { op: 'write', path: 'y.txt', upload: unused }, { op: 'write', path: 'y.txt', content: 'mine' }));
    // The version stores the first upload and not the second one, which a later edit can still use.
    fails(await change(first, { op: 'write', path: 'z.png', upload: kept }), 'invalid_edit', { change_index: 0 });
    const second = ok(await change(first, { op: 'write', path: 'z.txt', upload: unused }));
    assert.equal(await textOf(second, 'z.txt'), 'other');
    fails(await change(second, { op: 'write', path: 'q.txt', upload: unused }), 'invalid_edit', { change_index: 0 });
  });

  test('an upload counts as stored by the file that came from it, not by a file with the same bytes', async () => {
    const same = Buffer.from('zz');
    const d = ok(await change(ok(await doc()), { op: 'write', path: 'u.txt', content: 'zz' }));
    const upload = await sendFile(home, ben, same);
    const second = ok(await change(d, { op: 'write', path: 'tmp.txt', upload }, { op: 'delete', path: 'tmp.txt' }, { op: 'write', path: 'k.txt', content: 'k' }));
    const third = ok(await change(second, { op: 'write', path: 'a.txt', upload }, { op: 'write', path: 'a.txt', content: 'zz' }));
    // A "move" takes the upload with it.
    const fourth = ok(await change(third, { op: 'write', path: 'tmp.txt', upload }, { op: 'move', path: 'tmp.txt', to: 'kept.txt' }));
    assert.equal(await textOf(fourth, 'kept.txt'), 'zz');
    fails(await change(fourth, { op: 'write', path: 'q.txt', upload }), 'invalid_edit', { change_index: 0 });
  });

  test('a PUT that stops before its end gets no status, and the link is used', async () => {
    const asked = ok(await ask({}));
    const { pathname } = new URL(asked.url);
    const raw = (text: string, half: boolean) =>
      new Promise<string>(done => {
        const socket = connect(home.running.contentPort, '127.0.0.1');
        let got = '';
        socket.on('data', part => (got += part)).on('error', () => {}).on('close', () => done(got));
        if (half) socket.end(text);
        else socket.write(text);
      });
    const head = (length: number) => `PUT ${pathname} HTTP/1.1\r\nHost: files.localhost\r\nContent-Length: ${length}\r\n\r\n`;
    assert.equal(await raw(`${head(PNG.length)}abc`, true), '', 'a status of 400 would say that the link is not used');
    assert.equal((await home.fetch(asked.url, { method: 'PUT', body: PNG })).status, 409);
    // A request that is no HTTP still gets the status of the server.
    assert.match(await raw('NO HTTP\r\n\r\n', false), /^HTTP\/1\.1 400 /);
  });

  test('bytes with a different hash are refused by the PUT and by the edit', async () => {
    const d = ok(await doc());
    const asked = ok(await ask({ sha256: '0'.repeat(64) }));
    const put = await home.fetch(asked.url, { method: 'PUT', body: PNG });
    assert.equal(put.status, 422);
    assert.ok(!(await put.text()).includes(asked.url.split('/').pop()), 'the answer does not repeat the secret');
    fails(await change(d, { op: 'write', path: 'x.png', upload: asked.upload }), 'invalid_edit', { change_index: 0 });
  });

  test('a file that is not text makes an artifact of each format that needs one', async () => {
    for (const [kind, entry, bytes, type, renders] of [
      ['document', 'a.docx', makeDocx(['Hello']), DOCX_TYPE, true],
      ['sheet', 'a.xlsx', makeXlsx([{ name: 'S', rows: [[1]] }]), XLSX_TYPE, true],
      ['slides', 'a.pptx', makePptx([{ title: 'P' }]), PPTX_TYPE, true],
      ['image', 'a.png', PNG, 'image/png', false],
      ['file', 'a.zip', Buffer.from('anything'), 'application/zip', false],
    ] as const) {
      const d = ok(await make({ kind, entry, files: [{ path: entry, upload: await sendFile(home, asha, bytes) }] }));
      assert.equal(d.files[0].type, type);
      assert.deepEqual(d.renders, renders ? ['text/markdown'] : undefined, entry);
    }
    fails(await make({ kind: 'document', entry: 'a.docx', files: [{ path: 'a.docx', upload: await sendFile(home, asha, makeDocx(['x'], { macro: true })) }] }), 'invalid_edit', { rule: 'K-OOXML-2' });
    fails(await make({ kind: 'document', entry: 'a.docx', files: [{ path: 'a.docx', upload: await sendFile(home, asha, makeDocx(['x'], { extraEntries: 6000 })) }] }), 'invalid_edit', { rule: 'K-OOXML-4' });
  });

  test('one user can send as many files as one artifact can have', async () => {
    const files: Json[] = [];
    for (let i = 0; i < home.running.home.config.limits.max_files - 1; i += 1) {
      const bytes = Buffer.from(`file ${i}`);
      const made = home.running.home.upload({ id: 'ben', name: 'Ben O.', role: 'editor' }, { size: bytes.length, sha256: hashOf(bytes) });
      const [upload, secret] = String(made.url).split('/').slice(-2) as [string, string];
      assert.equal((await home.running.home.uploads.receive(upload, secret, (async function* () { yield bytes; })(), bytes.length)).ok, true);
      files.push({ path: `f${i}`, upload });
    }
    assert.equal(ok(await make({ files: [{ path: 'index.html', content: PAGE }, ...files] }, ben)).files.length, files.length + 1);
  });

  test('who may ask, and what the arguments must be', async () => {
    const d = ok(await doc());
    fails(await ask({ id: `${PUBLIC_URL}/a/0000000000000000` }), 'not_found');
    fails(await ask({ id: d.id, size: -1 }, vik), 'forbidden');
    fails(await ask({}, vik), 'forbidden');
    for (const args of [{ size: -1 }, { size: 1.5 }, { size: '9' }, { size: undefined }, { sha256: 'x' }, { sha256: hashOf(PNG).toUpperCase() }, { sha256: undefined }]) fails(await ask(args), 'invalid_request', {}, JSON.stringify(args));
    const { limits } = home.running.home.config;
    fails(await ask({ id: d.id, size: limits.max_file_bytes + 1 }), 'too_large');
    assert.match(fails(await ask({ size: 2 ** 40 }), 'too_large').message, /"max_bundle_bytes"/);
  });

  test('two edits at one moment cannot use one upload two times', async () => {
    served.set('/slow', async () => {
      await new Promise(done => setTimeout(done, 100));
      return new Response('slow');
    });
    const [one, two] = [ok(await doc()), ok(await doc())];
    const upload = await sendFile(home, ben, PNG);
    const use = { op: 'write', path: 'x.png', upload };
    // The first edit reads the upload, then waits for the address. The second one runs in between.
    const slow = change(one, use, { op: 'fetch', path: 's.txt', url: 'https://cdn.example.org/slow' });
    await new Promise(done => setTimeout(done, 40));
    ok(await change(two, use));
    fails(await slow, 'invalid_edit', { change_index: 0 });
    assert.equal(await versionOf(one), 'v1');
  });

  test('an upload that nobody used is gone at the time in "expires"', async () => {
    let now = Date.now();
    const timed = await startLocalHome({ start: { now: () => new Date(now) } });
    try {
      const client = await timed.connect('asha');
      const asked = ok(await call(client, 'artifact_upload', { size: PNG.length, sha256: hashOf(PNG) }));
      assert.equal((await timed.fetch(asked.url, { method: 'PUT', body: PNG })).status, 204);
      now = Date.parse(asked.expires);
      fails(await make({ kind: 'image', entry: 'a.png', files: [{ path: 'a.png', upload: asked.upload }] }, client), 'invalid_edit', { change_index: 0 });
      assert.equal((await timed.fetch(asked.url, { method: 'PUT', body: PNG })).status, 404);
      assert.equal(timed.running.home.uploads.sweep(), 1);
    } finally {
      await timed.close();
    }
  });
});

describe('fetch', () => {
  test('stores what a listed host serves, and sends nothing about anybody', async () => {
    served.set('/chart.js', () => new Response('let x;'));
    const d = ok(await doc());
    requests.length = 0;
    const url = 'https://cdn.example.org/chart.js';
    const stored = ok(await change(d, { op: 'fetch', path: 'lib/chart.js', url, sha256: hashOf('let x;') }));
    assert.equal(stored.files.find((f: any) => f.path === 'lib/chart.js').type, 'text/javascript');
    assert.equal(requests.length, 1);
    assert.deepEqual(Object.keys(requests[0]!.init.headers).sort(), ['Accept', 'Accept-Encoding', 'User-Agent']);
    assert.equal(requests[0]!.init.credentials, 'omit');
    // In a create, a file with "url" is the same, with no "op".
    const made = ok(await doc([{ path: 'x.js', url }]));
    assert.deepEqual(paths(made), ['a.md', 'x.js']);
  });

  test('an address that is not https, has a user name or a port, or is at a host that is not listed is unsupported before any other check', async () => {
    const d = ok(await doc());
    requests.length = 0;
    for (const url of ['https://other.example/x', 'https://cdn.example.org.evil.example/x', 'https://127.0.0.1/x', 'https://cdn.example.org@evil.example/x',
      'http://cdn.example.org/x', 'ftp://cdn.example.org/x', 'file:///etc/passwd', 'https://me:pw@cdn.example.org/a', 'https://me@cdn.example.org/a', 'https://cdn.example.org:8443/a', 'https://cdn.example.org:80/a']) {
      fails(await edit(d, { base_version: 'v9', message: '', changes: [{ op: 'delete', path: 'gone' }, { op: 'fetch', path: 'x', url }] }), 'unsupported', { change_index: 1 }, url);
      fails(await make({ title: '', files: [{ path: 'index.html', url }] }), 'unsupported', {}, url);
    }
    assert.equal(requests.length, 0);
  });

  test('what does not come, or is not what was asked for, is invalid_edit and tells no detail', async () => {
    const d = ok(await doc());
    served.set('/moved', () => new Response(null, { status: 302, headers: { Location: 'https://cdn.example.org/chart.js' } }));
    served.set('/error', () => Promise.reject(new Error('secret detail')));
    served.set('/a', () => new Response('a'));
    const messages = new Set<string>();
    for (const c of [{ url: '/gone' }, { url: '/moved' }, { url: '/error' }, { url: '/a', sha256: hashOf('b') }]) {
      const error = fails(await change(d, { op: 'fetch', path: 'x', ...c, url: `https://cdn.example.org${c.url}` }), 'invalid_edit', { change_index: 0 }, c.url);
      assert.doesNotMatch(error.message, /secret|404|302|redirect/);
      messages.add(error.message);
    }
    // A hash that is different is one of them: a caller must not learn that something did answer.
    assert.equal(messages.size, 1);
    // The port of https, written or not, is the same address.
    ok(await change(d, { op: 'fetch', path: 'x', url: 'https://cdn.example.org:443/a' }));
    d.version = await versionOf(d);
    for (const c of [{ url: 'https://cdn.example.org/a', sha256: 'x' }, { url: 7 }, {}]) fails(await change(d, { op: 'fetch', path: 'x', ...c }), 'invalid_request', {}, JSON.stringify(c));
    // An address that does not parse is at no host that the home lists.
    for (const url of ['no address', '', 'https://']) fails(await change(d, { op: 'fetch', path: 'x', url }), 'unsupported', {}, url);
    served.set('/big', () => new Response(new Uint8Array(home.running.home.config.limits.max_file_bytes + 1)));
    fails(await change(d, { op: 'fetch', path: 'x', url: 'https://cdn.example.org/big' }), 'too_large', { change_index: 0 });
  });

  test('a listed name that has a private address gets no request', async () => {
    const asked: string[] = [];
    const inside = await startLocalHome({
      configure: raw => { raw.fetch_hosts = ['cdn.example.org']; },
      outside: url => (asked.push(url), new Response('x')),
      start: { lookup: async () => [{ address: '10.0.0.7', family: 4 }] },
    });
    try {
      const client = await inside.connect('asha');
      const error = fails(await make({ files: [{ path: 'index.html', url: 'https://cdn.example.org/x' }] }, client), 'invalid_edit', { change_index: 0 });
      assert.doesNotMatch(error.message, /10\.0|private|public/);
      // The message is the one of a file that is not there.
      const gone = fails(await change(ok(await doc()), { op: 'fetch', path: 'x', url: 'https://cdn.example.org/gone' }), 'invalid_edit');
      assert.equal(error.message.replace(/^\w+ 0: /, ''), gone.message.replace(/^\w+ 0: /, ''));
      assert.deepEqual(asked, []);
    } finally {
      await inside.close();
    }
  });

  /** A home with no server, so that the test can give it each address and each network. */
  const bareHome = (t: TestContext, changes: (raw: any) => void, options: HomeOptions): Home => {
    const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
    raw.data_dir = mkdtempSync(join(tmpdir(), 'pa-bare-'));
    t.after(() => rmSync(raw.data_dir, { recursive: true, force: true }));
    raw.dev_auth.tokens = [{ token: 'a-token-of-this-test-only', user: 'asha', name: 'Asha R.', role: 'owner' }];
    raw.oauth = {};
    changes(raw);
    return new Home(checkConfig(raw, '/'), options);
  };
  const OWNER = { id: 'asha', name: 'Asha R.', role: 'owner' } as const;
  const codeOf = async (work: Promise<unknown>): Promise<string> => work.then(() => 'done', (error: unknown) => (error instanceof Fail ? error.code : String(error)));

  test('only a home on this computer takes an address on this computer, with plain http and a port', async t => {
    for (const [public_url, expected] of [['http://localhost:8787', 'done'], ['https://home.example', 'unsupported']] as const) {
      const asked: string[] = [];
      const bare = bareHome(t, raw => Object.assign(raw, { public_url, fetch_hosts: ['localhost', 'cdn.example.org'], import_allowed_origins: ['http://localhost:9', 'https://cdn.example.org:8443'] }), {
        fetch: async url => (asked.push(url), new Response(PAGE)),
      });
      const get = (url: string) => codeOf(bare.create(OWNER, { kind: 'page', title: 'T', files: [{ path: 'index.html', url }] }));
      assert.equal(await get('http://localhost:9/x'), expected, public_url);
      assert.equal(asked.length, expected === 'done' ? 1 : 0);
      // Not a different port of it, and not an origin elsewhere that only `artifact_import` uses.
      for (const url of ['http://localhost:10/x', 'https://cdn.example.org:8443/x']) assert.equal(await get(url), 'unsupported', `${public_url} ${url}`);
    }
  });

  test('a bundle comes from a listed origin only when its name has a public address', async t => {
    let asked: string[] = [];
    let address = '10.0.0.7';
    const bare = bareHome(t, raw => Object.assign(raw, { import_allowed_origins: ['https://files.example:8443', 'http://127.0.0.1:9', 'https://10.0.0.8'] }), {
      fetch: async url => (asked.push(url), new Response('not a bundle')),
      lookup: async () => [{ address, family: 4 }],
    });
    const get = (bundle_url: string) => codeOf(bare.import(OWNER, { bundle_url }));
    assert.equal(await get('https://files.example:8443/a.zip'), 'invalid_request');
    assert.deepEqual(asked, [], 'a listed name is not an approval of each address that it can have');
    address = '93.184.216.34';
    await get('https://files.example:8443/a.zip');
    // Not an address on the network, also when the operator listed it. This home is on this computer, so it can use this computer.
    await get('https://10.0.0.8/a.zip');
    assert.equal(asked.length, 1);
    await get('http://127.0.0.1:9/a.zip');
    address = '10.0.0.7';
    await get('http://localhost:8788/x/a.zip');
    assert.equal(asked.length, 3);
    assert.equal(await get('https://files.example/a.zip'), 'unsupported');

    // A home that other people can reach uses neither, apart from its own files origin.
    asked = [];
    const open = bareHome(t, raw => Object.assign(raw, { public_url: 'https://home.example', content_url: 'https://files.home.example', import_allowed_origins: ['http://127.0.0.1:9', 'http://localhost:9', 'https://10.0.0.8'] }), {
      fetch: async url => (asked.push(url), new Response('not a bundle')),
      lookup: async () => [{ address: '10.0.0.7', family: 4 }],
    });
    for (const origin of ['http://127.0.0.1:9', 'http://localhost:9', 'https://10.0.0.8']) assert.equal(await codeOf(open.import(OWNER, { bundle_url: `${origin}/a.zip` })), 'invalid_request');
    assert.deepEqual(asked, []);
    await codeOf(open.import(OWNER, { bundle_url: 'https://files.home.example/x/a.zip' }));
    assert.equal(asked.length, 1);
  });

  test('a home that lists no host does not provide it', async () => {
    const plain = await startLocalHome();
    try {
      const client = await plain.connect('asha');
      const d = ok(await make({}, client));
      fails(await edit(d, { changes: [{ op: 'fetch', path: 'x', url: 'https://cdn.example.org/x' }] }, client), 'unsupported');
      fails(await edit(d, { changes: [{ op: 'fetch' }] }, client), 'unsupported');
    } finally {
      await plain.close();
    }
  });

  test('a version that somebody else made during the request is a conflict', async () => {
    served.set('/wait', async () => {
      await new Promise(done => setTimeout(done, 80));
      return new Response('w');
    });
    const d = ok(await doc());
    const slow = change(d, { op: 'fetch', path: 'w.txt', url: 'https://cdn.example.org/wait' });
    await new Promise(done => setTimeout(done, 20));
    ok(await edit(d, { title: 'Faster' }, asha));
    fails(await slow, 'conflict', { current_version: 'v2' });
  });
});

describe('limits', () => {
  let small: LocalHome;
  let client: Client;
  before(async () => {
    small = await startLocalHome({
      configure: raw => {
        raw.kinds = { document: ['text/markdown'] };
        raw.limits = { max_files: 3, max_file_bytes: 100, max_artifact_bytes: 150, max_inline_bytes: 50, max_changes: 4 };
      },
    });
    client = await small.connect('asha');
  });
  after(() => small.close());

  test('each limit is too_large, names itself, and has change_index when one change is the cause', async () => {
    const d = ok(await make({ kind: 'document', entry: 'a.md', files: [{ path: 'a.md', content: 'x'.repeat(50) }] }, client));
    const send = (...changes: Json[]) => edit(d, { changes }, client);
    const over = async (name: string, index: number | undefined, ...changes: Json[]) => {
      const error = fails(await send(...changes), 'too_large', { change_index: index }, name);
      assert.match(error.message, new RegExp(name));
    };
    const ok50 = { op: 'write', path: 'ok', content: 'é'.repeat(25) };
    await over('max_inline_bytes', 1, ok50, { op: 'write', path: 'x', content: 'é'.repeat(25) + 'x' });
    await over('max_inline_bytes', 0, { op: 'write', path: 'x', content: Buffer.alloc(51).toString('base64'), encoding: 'base64' });
    ok(await send({ op: 'write', path: 'x', content: Buffer.alloc(50).toString('base64'), encoding: 'base64' }));
    d.version = 'v2';
    await over('max_file_bytes', 0, { op: 'write', path: 'x', content: 'x'.repeat(101) });
    await over('max_file_bytes', 0, { op: 'replace', path: 'a.md', old_text: 'x'.repeat(50), new_text: 'y'.repeat(101) });
    await over('max_file_bytes', 0, { op: 'write', path: 'x', upload: await sendFile(small, client, new Uint8Array(101)) });
    await over('max_artifact_bytes', undefined, { op: 'write', path: 'y', upload: await sendFile(small, client, new Uint8Array(100)) });
    const many = ['p', 'q'].map(path => ({ op: 'write', path, content: '' }));
    await over('max_files', undefined, ...many);
    // The last two count in the result, not in the middle.
    ok(await send(...many, { op: 'delete', path: 'p' }));
    d.version = 'v3';
    await over('max_changes', undefined, ...Array.from({ length: 5 }, () => ({ op: 'write', path: 'z', content: '' })));
  });
});

describe('the sequence of the checks', () => {
  test('each step wins over all the steps after it', async () => {
    const d = ok(await doc());
    const bad = { op: 'delete', path: 'gone' };
    const unlisted = { op: 'fetch', path: 'x', url: 'https://other.example/x' };
    const id = `${PUBLIC_URL}/a/0000000000000000`;
    fails(await edit(d, { id, message: '', changes: [unlisted] }, vik), 'not_found');
    fails(await edit(d, { message: '', base_version: 'v9', changes: [unlisted] }, vik), 'forbidden');
    fails(await edit(d, { message: '', base_version: 'v9', changes: [unlisted] }), 'unsupported');
    fails(await edit(d, { message: '', base_version: 'v9', changes: [bad] }), 'invalid_request');
    fails(await edit(d, { base_version: 'v9', changes: [bad] }), 'conflict');
    // The change comes before the validity of the result.
    fails(await edit(d, { changes: [bad], entry: 'nowhere.md' }), 'invalid_edit', { change_index: 0, rule: undefined });
    fails(await edit(d, { changes: [{ op: 'write', path: 'b', content: '' }], entry: 'nowhere.md' }), 'invalid_edit', { rule: 'K-ENTRY-1' });
    // A base version that never was one is a conflict too.
    for (const base_version of ['', 'nonsense', 'V1']) fails(await edit(d, { base_version, title: 'X' }), 'conflict', { current_version: 'v1' }, base_version);
    // Who may not create learns nothing else, and so for an import.
    fails(await make({ kind: 'poll', title: '' }, vik), 'forbidden');
    fails(await call(vik, 'artifact_import', {}), 'forbidden');
  });

  test('a limit comes after a conflict, and an address to fetch from comes before the arguments', async () => {
    const d = ok(await doc());
    const capabilities = Array.from({ length: 65 }, (_, n) => `x-${n}`);
    fails(await edit(d, { base_version: 'v0', capabilities }), 'conflict');
    fails(await edit(d, { capabilities }), 'too_large');
    fails(await make({ title: '', capabilities }), 'invalid_request');
    const files = [{ path: 'index.html', url: 'https://other.example/x' }];
    fails(await make({ kind: undefined, files }), 'unsupported');
    fails(await make({ title: '', files }), 'unsupported');
  });

  test('an argument of the wrong type is invalid_request, also when it is null or names a version', async () => {
    const d = ok(await doc());
    for (const args of [{ title: null }, { entry: null }, { capabilities: null }, { changes: null }, { agent: null }, { title: 'X', changes: [] }, { base_version: 1 }, { base_version: null }] as Json[]) fails(await edit(d, args), 'invalid_request', {}, JSON.stringify(args));
    for (const args of [{ entry: null }, { base: null }, { capabilities: null }, { message: null }]) fails(await make(args), 'invalid_request', {}, JSON.stringify(args));
    for (const version of [1, null, {}]) {
      for (const tool of ['artifact_describe', 'artifact_read']) fails(await call(ben, tool, { id: d.id, version }), 'invalid_request', {}, tool);
      fails(await call(ben, 'artifact_history', { id: d.id, before: version }), 'invalid_request');
    }
    fails(await call(ben, 'artifact_read', { id: d.id, version: 'v9', paths: 'a.md' }), 'invalid_request', {}, 'the form comes before the version');
    fails(await call(ben, 'artifact_import', { bundle_url: 7 }), 'invalid_request');
    assert.equal(await versionOf(d), 'v1');
    // A name that is long is a name.
    assert.deepEqual(ok(await make({ capabilities: ['x'.repeat(400)] })).capabilities, ['x'.repeat(400)]);
  });

  test('a size that no home takes is too_large, however large it is', async () => {
    for (const size of [2 ** 60, 1e300]) fails(await call(ben, 'artifact_upload', { size, sha256: hashOf('') }), 'too_large', {}, String(size));
  });
});

describe('artifact_read and access', () => {
  test('a text file that is larger than max_inline_bytes comes as a link', async () => {
    const d = ok(await doc([{ path: 'b.txt', content: '12345' }]));
    const read = async (max_inline_bytes: unknown) => ok(await call(vik, 'artifact_read', { id: d.id, paths: ['b.txt'], max_inline_bytes })).contents[0];
    assert.equal((await read(5)).text, '12345');
    const linked = await read(4);
    assert.deepEqual(Object.keys(linked).sort(), ['expires', 'path', 'url']);
    assert.equal(await (await home.fetch(linked.url)).text(), '12345');
    for (const wrong of [-1, 1.5, '5']) fails(await call(vik, 'artifact_read', { id: d.id, max_inline_bytes: wrong }), 'invalid_request');
  });

  test('user_id is the same for one person on one artifact, and different for each other', async () => {
    const [one, two] = [ok(await doc()), ok(await doc())];
    const idOf = async (d: any, client: Client) => ok(await call(client, 'artifact_describe', { id: d.id })).access.user_id;
    const ids = [await idOf(one, ben), await idOf(one, asha), await idOf(two, ben), await idOf(two, asha)];
    assert.equal(new Set(ids).size, 4);
    assert.equal(await idOf(one, ben), ids[0]);
    for (const id of ids) assert.doesNotMatch(id, /@|ben|asha/i);
    const listed = ok(await call(ben, 'artifact_list')).items.find((item: any) => item.id === one.id);
    assert.equal(listed.access.user_id, ids[0]);
  });
});

describe('a user with the role none, and link_seconds', () => {
  for (const anonymous of [false, true]) {
    test(`a user with no role ${anonymous ? 'is a viewer only of an artifact that everyone can open' : 'sees only their own artifacts'}`, async t => {
      const own = await startLocalHome({
        configure: raw => {
          raw.dev_auth.anonymous_read = anonymous;
          raw.dev_auth.tokens.push({ token: 'test-token-of-nia-no-role', user: 'nia', name: 'Nia F.', role: 'none' });
          raw.link_seconds = 20;
        },
      });
      t.after(() => own.close());
      const asha = await own.connect('asha');
      const nia = await own.connect('nia');
      const page = { title: 'A page', kind: 'page', capabilities: ['storage'], files: [{ path: 'index.html', content: PAGE }] };
      const theirs = ok(await call(asha, 'artifact_create', page));
      const mine = ok(await call(nia, 'artifact_create', page));
      assert.equal(mine.access.role, 'owner');

      const seen = await call(nia, 'artifact_describe', { id: theirs.id });
      const listed = ok(await call(nia, 'artifact_list', {})).items.map((item: { id: string }) => item.id);
      const write = await call(nia, 'artifact_storage_write', { id: theirs.id, scope: 'shared', key: 'k', value: 1 });
      if (anonymous) {
        assert.deepEqual({ role: seen.data.access.role, export: seen.data.access.export }, { role: 'viewer', export: false });
        fails(write, 'forbidden');
        ok(await call(nia, 'artifact_storage_read', { id: theirs.id, scope: 'shared' }));
        ok(await call(nia, 'artifact_storage_write', { id: theirs.id, scope: 'user', key: 'k', value: 1 }));
        fails(await call(nia, 'artifact_edit', { id: theirs.id, base_version: theirs.version, message: 'x', title: 'y' }), 'forbidden');
      } else {
        fails(seen, 'not_found');
        fails(write, 'not_found');
        assert.deepEqual(listed, [mine.id]);
      }

      const { expires } = ok(await call(asha, 'artifact_export', { id: theirs.id }));
      const left = (Date.parse(expires) - Date.now()) / 1000;
      assert.ok(left > 10 && left <= 20, `the link works for ${left} more seconds`);
    });
  }
});

describe('artifact_render', () => {
  test('gives the text of a deck by part, with the notes, and selects parts', async () => {
    const deck = makePptx([{ title: 'First', notes: 'Say hello' }, { title: 'Second' }, { title: 'Third' }]);
    const d = ok(await make({ kind: 'slides', entry: 'd.pptx', files: [{ path: 'd.pptx', upload: await sendFile(home, asha, deck) }] }));
    const render = (args: Json = {}) => call(vik, 'artifact_render', { id: d.id, format: 'text/markdown', ...args });
    const all = ok(await render());
    assert.deepEqual([all.version, all.parts_total, all.items.map((i: any) => i.part)], ['v1', 3, [1, 2, 3]]);
    assert.match(all.items[0].text, /First[^]*Say hello/);
    assert.deepEqual(ok(await render({ from: 2, count: 1 })).items, [all.items[1]]);
    assert.deepEqual(ok(await render({ from: 4 })).items, []);
    for (const args of [{ from: 0 }, { count: 0 }, { count: 1.5 }, { width: 0 }, { inline: 'yes' }, { format: undefined }]) fails(await render(args), 'invalid_request', {}, JSON.stringify(args));
    // A format that the descriptor does not name comes before a fault of the arguments.
    fails(await render({ format: 'image/png', from: 0 }), 'unsupported');
    fails(await render({ version: 'v9' }), 'not_found');
  });

  const office = async (kind: string, name: string, bytes: Uint8Array) => ok(await make({ kind, entry: name, files: [{ path: name, upload: await sendFile(home, asha, bytes) }] }));
  const rendered = async (d: any) => ok(await call(vik, 'artifact_render', { id: d.id, format: 'text/markdown' }));

  test('marks each hidden slide and sheet, also those after the limit of the text, and no other', async () => {
    const deck = await office('slides', 'd.pptx', makePptx([{ title: 'A' }, { title: 'B', hidden: true }]));
    assert.deepEqual((await rendered(deck)).items.map((i: any) => i.hidden), [undefined, true]);
    const book = await office('sheet', 'b.xlsx', makeXlsx([{ name: 'A', rows: [[1]] }, { name: 'B', rows: [[2]], hidden: true }]));
    assert.deepEqual((await rendered(book)).items.map((i: any) => i.hidden), [undefined, true]);
    const { items } = await rendered(deck);
    assert.equal('hidden' in items[0], false);
  });

  test('a presentation with no slides has zero parts', async () => {
    const { parts_total, items } = await rendered(await office('slides', 'd.pptx', makePptx([])));
    assert.deepEqual([parts_total, items], [0, []]);
  });

  test('a custom kind whose entry is not text has no render', async () => {
    const d = ok(await make({ kind: 'com.example/whiteboard', entry: 'a.json', files: [{ path: 'a.json', content: '//4=', encoding: 'base64' }] }));
    assert.equal(d.renders, undefined);
    fails(await call(ben, 'artifact_render', { id: d.id, format: 'text/markdown' }), 'unsupported');
  });

  test('an Office file that the home can no longer read is unsupported', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-render-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    raw.data_dir = dir;
    const owner = { id: 'asha', name: 'A', role: 'owner' } as const;
    const content = Buffer.from(makePptx([{ title: 'A' }])).toString('base64');
    const d: any = await new Home(checkConfig(raw, '/')).create(owner, { kind: 'slides', title: 'T', entry: 'd.pptx', files: [{ path: 'd.pptx', content, encoding: 'base64' }] });
    // The operator lowered the limits after the file was stored.
    raw.limits = { ...raw.limits, max_file_bytes: 100, max_artifact_bytes: 100, max_inline_bytes: 100 };
    raw.kinds = { document: ['text/markdown'], slides: ['text/html', PPTX_TYPE] };
    const later = new Home(checkConfig(raw, '/'));
    await assert.rejects(later.render(owner, { id: d.id, format: 'text/markdown' }), (error: unknown) => error instanceof Fail && error.code === 'unsupported');
  });

  test('shows a formula as text, and gives nothing for an artifact with no renders', async () => {
    const book = makeXlsx([{ name: 'Costs', rows: [[1, 2, { formula: 'SUM(A1:B1)', value: 3 }]] }]);
    const d = ok(await make({ kind: 'sheet', entry: 'b.xlsx', files: [{ path: 'b.xlsx', upload: await sendFile(home, asha, book) }] }));
    assert.match(ok(await call(ben, 'artifact_render', { id: d.id, format: 'text/markdown' })).items[0].text, /SUM\(A1:B1\)/);
    fails(await call(ben, 'artifact_render', { id: ok(await doc()).id, format: 'text/markdown' }), 'unsupported');
  });

  test('counts each worksheet of a file that has very many, and a file with a byte-order mark gives its content only', async () => {
    const book = makeXlsx(Array.from({ length: 350 }, (_, n) => ({ name: `S${n}`, rows: [[n]] })));
    const d = ok(await make({ kind: 'sheet', entry: 'b.xlsx', files: [{ path: 'b.xlsx', upload: await sendFile(home, asha, book) }] }));
    const last = ok(await call(ben, 'artifact_render', { id: d.id, format: 'text/markdown', from: 350 }));
    assert.deepEqual([last.parts_total, last.items.map((i: any) => i.part)], [350, [350]]);
    assert.match(last.items[0].text, /S349/);

    const board = ok(await make({ kind: 'com.example/whiteboard', entry: 'a.json', files: [{ path: 'a.json', content: '\uFEFF{"x":1}' }] }));
    assert.equal(ok(await call(ben, 'artifact_render', { id: board.id, format: 'text/markdown' })).items[0].text, '```\n{"x":1}\n```\n');
  });

  test('a long file comes in more than one call', async () => {
    const book = makeXlsx(Array.from({ length: 6 }, (_, n) => ({ name: `S${n}`, rows: Array.from({ length: 900 }, () => ['x'.repeat(90)]) })));
    const d = ok(await make({ kind: 'sheet', entry: 'b.xlsx', files: [{ path: 'b.xlsx', upload: await sendFile(home, asha, book) }] }));
    const seen: number[] = [];
    for (let from = 1, calls = 0; from <= 6; calls += 1) {
      const part = ok(await call(ben, 'artifact_render', { id: d.id, format: 'text/markdown', from }));
      assert.ok(part.items.length > 0 && part.items.length < 6, `call ${calls}`);
      seen.push(...part.items.map((i: any) => i.part));
      from = seen.at(-1)! + 1;
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
  });
});

describe('the storage tools', () => {
  const read = (d: any, args: Json, client = ben) => call(client, 'artifact_storage_read', { id: d.id, scope: 'shared', ...args });
  const write = (d: any, args: Json, client = ben) => call(client, 'artifact_storage_write', { id: d.id, scope: 'shared', key: 'k', ...args });

  test('are marked as not for a model', async () => {
    const { tools } = await ben.listTools();
    for (const tool of tools) assert.deepEqual(tool._meta, tool.name.startsWith('artifact_storage_') ? { ui: { visibility: ['app'] } } : undefined, tool.name);
  });

  test('read, save, list and delete, with revisions', async () => {
    const d = ok(await make({ capabilities: ['storage'] }));
    assert.deepEqual(ok(await read(d, { key: 'k' })), { value: null, revision: null });
    const { revision } = ok(await write(d, { value: null, if_revision: null }));
    assert.ok(revision);
    assert.deepEqual(ok(await read(d, { key: 'k' }, vik)), { value: null, revision });
    assert.deepEqual(ok(await read(d, { prefix: 'k' })), { keys: [{ key: 'k', revision }] });
    fails(await write(d, { value: 1, if_revision: null }), 'conflict', { current_revision: revision });
    // One person's own data is only theirs, and the data belongs to the artifact and not to a version.
    ok(await write(d, { scope: 'user', value: 'mine' }));
    assert.deepEqual(ok(await read(d, { scope: 'user', key: 'k' }, asha)), { value: null, revision: null });
    ok(await edit(d, { title: 'Later' }));
    assert.equal(ok(await read(d, { scope: 'user', key: 'k' })).value, 'mine');
    assert.deepEqual(ok(await write(d, { delete: true, if_revision: revision })), {});
  });

  test('are unsupported for an artifact that does not declare storage, or that is not a page', async () => {
    const CASES: [string, any][] = [
      ['a page that declares nothing', ok(await make({}))],
      ['a page that declares another name', ok(await make({ capabilities: ['model'] }))],
      ['a document', ok(await doc([], { capabilities: ['storage'] }))],
    ];
    for (const [label, d] of CASES) {
      // Step 3 comes before the arguments.
      fails(await read(d, { scope: 'nobody' }), 'unsupported', {}, label);
      fails(await write(d, {}), 'unsupported', {}, label);
    }
    ok(await read(ok(await make({ kind: 'slides', capabilities: ['storage'], files: [{ path: 'index.html', content: DECK }] })), { key: 'k' }));
    ok(await read(ok(await make({ kind: 'com.example/motion', capabilities: ['storage'] })), { key: 'k' }));
    // The version that counts is the current one.
    const d = ok(await make({ capabilities: ['storage'] }));
    ok(await edit(d, { capabilities: [] }));
    fails(await read(d, { key: 'k' }), 'unsupported');
    fails(await write(d, { value: 1 }), 'unsupported');
  });

  test('refuse what is not right, with the codes of the operations', async () => {
    const d = ok(await make({ capabilities: ['storage'] }));
    fails(await read({ id: `${PUBLIC_URL}/a/0000000000000000` }, { key: 'k' }), 'not_found');
    fails(await call(ben, 'artifact_storage_read', { scope: 'user' }), 'invalid_request');
    for (const args of [{ scope: 'all', key: 'k' }, { key: '' }, { key: 'k', prefix: 'k' }, { limit: 0 }]) fails(await read(d, args), 'invalid_request', {}, JSON.stringify(args));
    for (const args of [{}, { value: 1, delete: true }, { value: 1, if_revision: 7 }, { delete: 'yes' }]) fails(await write(d, args), 'invalid_request', {}, JSON.stringify(args));
    fails(await write(d, { value: 'x'.repeat(70_000) }), 'too_large');
  });

  test('the home gives the same person to the page at its address', async () => {
    const d = ok(await make({ capabilities: ['storage'] }));
    const slug = d.id.split('/').pop();
    const context = home.running.home.runtimeContext({ id: 'ben', name: 'Ben O.', role: 'editor' }, slug)!;
    assert.deepEqual([context.capabilities, context.person], [['storage'], { id: 'ben', role: 'editor' }]);
    assert.equal(context.storage.userId(context.artifact, 'ben'), ok(await call(ben, 'artifact_describe', { id: d.id })).access.user_id);
    assert.equal(home.running.home.runtimeContext(null, slug)!.person, null);
    assert.equal(home.running.home.runtimeContext(null, '0000000000000000'), null);
  });
});

test('a data folder of a different version is refused, and left as it is', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { Store } = await import('../src/store.ts');
  const dir = mkdtempSync(join(tmpdir(), 'pa-old-'));
  try {
    const old = join(dir, 'artifacts', '0123456789abcdef');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'meta.json'), JSON.stringify({ slug: '0123456789abcdef', title: 'Old', kind: 'page', entry: 'index.html', created_by: 'asha' }));
    assert.throws(() => new Store(dir), /written by a different version of this home[^]*does not change it[^]*"data_dir"/);
    assert.deepEqual(readdirSync(dir), ['artifacts']);
    writeFileSync(join(dir, 'store.json'), '{"format": "something-later"}');
    assert.throws(() => new Store(dir), /different version/);
    // A new folder, and one that this version made before, are taken.
    const fresh = join(dir, 'new');
    new Store(fresh);
    new Store(fresh);
    assert.match(readFileSync(join(fresh, 'store.json'), 'utf8'), /0\.2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
