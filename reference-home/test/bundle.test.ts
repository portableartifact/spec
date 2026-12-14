// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Bundles of version 0.2: what an export holds, what an import keeps and
// refuses, and that the bundle checker of the project accepts what the home
// makes. test/home.test.ts has the older rules for a hostile bundle.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { readBundle } from '../src/bundle.ts';
import { Fail } from '../src/errors.ts';
import { call, checkBundle, sendFile, startLocalHome, unpack } from '../scripts/harness.ts';
import type { LocalHome, ToolOutcome } from '../scripts/harness.ts';
import { makeDocx, makePptx } from './support/ooxml.ts';

const PAGE = '<!doctype html><title>T</title><p>One</p>';
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

let home: LocalHome;
let asha: Client;
let ben: Client;
let vik: Client;
before(async () => {
  home = await startLocalHome({
    configure: raw => {
      raw.custom_kinds = { 'com.example/whiteboard': { entry_types: ['application/json'] }, 'com.example/motion': { base: 'page', entry_types: ['text/html'] } };
    },
  });
  [asha, ben, vik] = await Promise.all([home.connect('asha'), home.connect('ben'), home.connect('vik')]);
});
after(() => home.close());

type Json = Record<string, any>;
function ok(outcome: ToolOutcome): any {
  assert.equal(outcome.ok, true, outcome.text.slice(0, 600));
  return outcome.data;
}
const importUpload = async (zip: Uint8Array, client = ben) => call(client, 'artifact_import', { bundle_upload: await sendFile(home, client, zip) });
async function exportOf(id: string, versions: 'current' | 'all' = 'all'): Promise<Buffer> {
  const exported = ok(await call(asha, 'artifact_export', { id, versions }));
  return Buffer.from(await (await home.fetch(exported.url)).arrayBuffer());
}
function checked(zip: Uint8Array): void {
  const dir = unpack(zip);
  try {
    const result = checkBundle(dir);
    assert.equal(result.passed, true, result.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Parts { manifest: Json; history: Json; files: Record<string, Uint8Array>; more?: Record<string, Uint8Array> }

/** A correct bundle of two versions. `alter` changes it before it is packed, and the listed files follow `files`. */
function bundle(alter: (parts: Parts) => void = () => {}): Uint8Array {
  const id = 'https://old.example/a/1';
  const parts: Parts = {
    manifest: {
      spec: '0.2', id, title: 'Two', kind: 'page', version: 'v2', updated: '2026-01-02T00:00:00Z', home: { name: 'Old', mcp: 'https://old.example/mcp' },
      entry: 'index.html', capabilities: ['storage', 'x-new'], lossy: true, moved_to: 'https://third.example/a/1', future: 1,
    },
    history: {
      spec: '0.2', id,
      versions: [
        { version: 'v1', parent: null, created: '2026-01-01T00:00:00Z', author: { name: 'E' }, message: 'm', changed: ['index.html'], title: 'One', entry: 'index.html' },
        { version: 'v2', parent: 'v1', created: '2026-01-02T00:00:00Z', author: { name: 'F' }, message: 'n', changed: [], title: 'Two', capabilities: ['x-new', 'storage'] },
      ],
    },
    files: { 'index.html': strToU8(PAGE) },
  };
  alter(parts);
  parts.manifest.files ??= Object.entries(parts.files).map(([path, bytes]) => ({ path, type: 'text/plain', size: bytes.length, sha256: hashOf(bytes) }));
  return zipSync({
    'manifest.json': strToU8(JSON.stringify(parts.manifest)),
    ...(parts.history ? { 'history.json': strToU8(JSON.stringify(parts.history)) } : {}),
    ...Object.fromEntries(Object.entries(parts.files).map(([path, bytes]) => [`files/${path}`, bytes])),
    ...parts.more,
  });
}
const LIMITS = { max_files: 20, max_file_bytes: 100_000, max_artifact_bytes: 200_000 };
const problemOf = (zip: Uint8Array): Fail => {
  try {
    readBundle(zip, LIMITS);
  } catch (error) {
    assert.ok(error instanceof Fail, String(error));
    return error;
  }
  throw new Error('the bundle was accepted');
};

describe('what an export holds', () => {
  test('a history with each kind of version passes the checker, and comes back the same', async () => {
    const made = ok(await call(asha, 'artifact_create', { title: 'One', kind: 'page', capabilities: ['storage'], files: [{ path: 'index.html', content: PAGE }, { path: 'données/é.txt', content: 'x' }] }));
    const edit = async (args: Json) => ok(await call(ben, 'artifact_edit', { id: made.id, base_version: (ok(await call(ben, 'artifact_describe', { id: made.id }))).version, message: 'm', ...args }));
    await edit({ title: 'Two' });
    await edit({ changes: [{ op: 'move', path: 'données/é.txt', to: 'b.txt' }, { op: 'write', path: 'x.docx', upload: await sendFile(home, ben, makeDocx(['Hello'])) }] });
    await edit({ capabilities: [] });
    const last = await edit({ changes: [{ op: 'restore', version: 'v1' }], capabilities: ['model'] });
    assert.equal(last.version, 'v5');

    for (const versions of ['current', 'all'] as const) checked(await exportOf(made.id, versions));
    const zip = await exportOf(made.id);
    const entries = unzipSync(zip);
    const manifest = JSON.parse(Buffer.from(entries['manifest.json']!).toString());
    assert.deepEqual([manifest.spec, manifest.title, manifest.capabilities, 'access' in manifest, 'renders' in manifest], ['0.2', 'Two', ['model'], false, false]);
    assert.ok(entries['versions/v1/données/é.txt']);

    const moved = ok(await importUpload(zip));
    assert.notEqual(moved.id, made.id);
    assert.deepEqual(moved.origin, { id: made.id, version: 'v5' });
    const history = async (id: string) => ok(await call(ben, 'artifact_history', { id })).versions;
    assert.deepEqual(await history(moved.id), await history(made.id));
    // The descriptor of each version is made from the history and the files alone.
    for (const version of ['v1', 'v2', 'v3', 'v4', 'v5']) {
      const [a, b] = [ok(await call(asha, 'artifact_describe', { id: made.id, version })), ok(await call(asha, 'artifact_describe', { id: moved.id, version }))];
      for (const d of [a, b]) for (const key of ['id', 'origin', 'access']) delete d[key];
      assert.deepEqual(a, b, version);
    }
    checked(await exportOf(moved.id));
  });

  test('an artifact of each kind passes the checker', async () => {
    for (const args of [
      { kind: 'slides', files: [{ path: 'index.html', content: '<body><section id="a"></section></body>' }] },
      { kind: 'sheet', entry: 'a.csv', files: [{ path: 'a.csv', content: '"a ""b""",b\r\n1,2\r\n' }] },
      { kind: 'code', entry: 'run', files: [{ path: 'run', content: 'x' }, { path: 'raw', content: '/w==', encoding: 'base64' }] },
      { kind: 'com.example/whiteboard', entry: 'a.json', files: [{ path: 'a.json', content: '{}' }] },
      { kind: 'org.other/motion', base: 'page', files: [{ path: 'index.html', content: PAGE }] },
      { kind: 'slides', entry: 'a.pptx', files: [{ path: 'a.pptx', upload: await sendFile(home, asha, makePptx([{ title: 'T' }])) }] },
    ]) {
      const made = ok(await call(asha, 'artifact_create', { title: 'T', ...args }));
      const zip = await exportOf(made.id);
      checked(zip);
      const back = ok(await importUpload(zip));
      assert.deepEqual([back.kind, back.base, back.entry, back.files, back.renders], [made.kind, made.base, made.entry, made.files, made.renders], args.kind);
    }
  });

  test('each example of the project can be imported, and passes the checker when it is exported again', async () => {
    const examples = join(import.meta.dirname, '..', '..', 'examples');
    let count = 0;
    for (const name of readdirSync(examples).sort()) {
      const dir = join(examples, name);
      if (!existsSync(join(dir, 'manifest.json'))) continue;
      const entries: Record<string, Uint8Array> = {};
      for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || entry.name === '.DS_Store') continue;
        const file = join(entry.parentPath, entry.name);
        entries[file.slice(dir.length + 1)] = readFileSync(file);
      }
      const manifest = JSON.parse(Buffer.from(entries['manifest.json']!).toString());
      const imported = await importUpload(zipSync(entries));
      if (manifest.kind === 'file' && manifest.entry.endsWith('.pdf')) {
        // This home has no reader for PDF, so it does not list it.
        assert.equal(imported.error?.code, 'unsupported', name);
        continue;
      }
      checked(await exportOf(ok(imported).id));
      count += 1;
    }
    assert.ok(count > 0);
  });
});

describe('artifact_import', () => {
  test('keeps the kind, the title, the entry, the capabilities and the history, and nothing else of the manifest', async () => {
    const d = ok(await importUpload(bundle()));
    assert.deepEqual([d.title, d.entry, d.version, d.updated, d.capabilities], ['Two', 'index.html', 'v2', '2026-01-02T00:00:00Z', ['storage', 'x-new']]);
    for (const field of ['lossy', 'moved_to', 'future']) assert.equal(field in d, false, field);
    assert.equal(d.files[0].type, 'text/html', 'the type is not taken from the manifest');
    assert.equal(d.home.name, home.running.home.config.name);
    assert.deepEqual([d.access.role, d.origin], ['owner', { id: 'https://old.example/a/1', version: 'v2' }]);
    // The files of v1 were not in the bundle. The record stays, and the files are not found.
    assert.equal((await call(ben, 'artifact_read', { id: d.id, version: 'v1' })).error?.code, 'not_found');
    const restore = await call(ben, 'artifact_edit', { id: d.id, base_version: 'v2', message: 'm', changes: [{ op: 'restore', version: 'v1' }] });
    assert.equal(restore.error?.code, 'not_found');
  });

  test('needs exactly one of the two fields, and an upload works one time, for its own user', async () => {
    const upload = await sendFile(home, ben, bundle());
    for (const args of [{}, { bundle_upload: upload, bundle_url: 'https://files.localhost/x/1' }]) assert.equal((await call(ben, 'artifact_import', args)).error?.code, 'invalid_request', JSON.stringify(args));
    assert.equal((await call(ben, 'artifact_import', { bundle_url: 'https://elsewhere.example/b.zip' })).error?.code, 'unsupported');
    assert.equal((await call(asha, 'artifact_import', { bundle_upload: upload })).error?.code, 'invalid_request');
    assert.equal((await call(vik, 'artifact_import', { bundle_upload: upload })).error?.code, 'forbidden');
    ok(await call(ben, 'artifact_import', { bundle_upload: upload }));
    assert.equal((await call(ben, 'artifact_import', { bundle_upload: upload })).error?.code, 'invalid_request');
    for (const bad of ['up_1', 7]) assert.equal((await call(ben, 'artifact_import', { bundle_upload: bad })).error?.code, 'invalid_request');
    // An import that fails does not spend the upload.
    const broken = await sendFile(home, ben, bundle(p => { p.manifest.title = 'Other'; }));
    for (let i = 0; i < 2; i += 1) assert.match((await call(ben, 'artifact_import', { bundle_upload: broken })).error!.message, /title that history\.json gives/);
  });

  test('applies the validity checks, as invalid_request with the rule', async () => {
    for (const [rule, alter] of [
      ['K-ENTRY-1', (p: Parts) => { p.files = { 'a.html': strToU8(PAGE) }; }],
      ['K-SLIDES-1', (p: Parts) => { p.manifest.kind = 'slides'; }],
      ['K-PAGE-1', (p: Parts) => { p.manifest.entry = p.history.versions[0].entry = 'a.html'; p.files = { 'a.html': strToU8(PAGE) }; }],
      ['K-OOXML-1', (p: Parts) => { p.files['x.docx'] = strToU8('no'); }],
      ['K-CUSTOM-1', (p: Parts) => { p.manifest.kind = 'com.example/motion'; }],
      ['K-CUSTOM-1', (p: Parts) => { p.manifest.kind = 'com.example/motion'; p.manifest.base = 'slides'; }],
    ] as const) {
      const failed = await importUpload(bundle(alter));
      assert.deepEqual([failed.error?.code, failed.error?.rule], ['invalid_request', rule], failed.text);
    }
    ok(await importUpload(bundle(p => { p.manifest.kind = 'com.example/motion'; p.manifest.base = 'page'; })));
  });

  test('keeps the record and not the files of an earlier version that is not valid, and says so', async () => {
    const lost = strToU8('only in the old version');
    for (const [rule, more] of [
      ['K-ENTRY-1', { 'versions/v1/other.txt': lost }],
      ['K-OOXML-1', { 'versions/v1/index.html': strToU8(PAGE), 'versions/v1/x.docx': lost }],
    ] as const) {
      const d = ok(await importUpload(bundle(p => { p.more = { ...more }; })));
      assert.deepEqual(d.warnings.map((w: any) => w.code), ['version_files_not_kept'], rule);
      assert.ok(d.warnings[0].message.includes('"v1"') && d.warnings[0].message.includes(rule), d.warnings[0].message);
      const { versions } = ok(await call(ben, 'artifact_history', { id: d.id }));
      assert.deepEqual(versions.map((v: any) => v.version), ['v2', 'v1']);
      for (const tool of ['artifact_describe', 'artifact_read']) assert.equal((await call(ben, tool, { id: d.id, version: 'v1' })).error?.code, 'not_found', tool);
      assert.equal((await call(ben, 'artifact_edit', { id: d.id, base_version: 'v2', message: 'm', changes: [{ op: 'restore', version: 'v1' }] })).error?.code, 'not_found');
      const zip = await exportOf(d.id);
      checked(zip);
      assert.deepEqual(Object.keys(unzipSync(zip)).filter(name => name.startsWith('versions/')), []);
      assert.throws(() => home.running.home.store.readBlob(new URL(d.id).pathname.split('/').pop()!, hashOf(lost)), 'the bytes are not stored');
    }
    // One that is valid is kept, with no warning.
    const kept = ok(await importUpload(bundle(p => { p.more = { 'versions/v1/index.html': strToU8(PAGE) }; })));
    assert.equal(kept.warnings, undefined);
    assert.equal(ok(await call(ben, 'artifact_describe', { id: kept.id, version: 'v1' })).version, 'v1');
  });

  test('keeps an earlier version with an entry that this home does not list: K-ENTRY-2 is only for an edit', async () => {
    const chart = (schema: string) => strToU8(JSON.stringify({ $schema: schema, mark: 'bar' }));
    const two = (kind: string, before: string, old: Uint8Array, now: string, current: Uint8Array) =>
      bundle(p => {
        p.manifest.kind = kind;
        p.manifest.entry = now;
        p.history.versions[0].entry = before;
        p.history.versions[1].entry = now;
        p.history.versions[1].changed = [before, now];
        p.files = { [now]: current };
        p.more = { [`versions/v1/${before}`]: old };
      });
    const zip = zipSync({ a: strToU8('a') });
    const vega = chart('https://vega.github.io/schema/vega-lite/v5.json');
    for (const [kind, before, old, now, current] of [
      ['file', 'r.pdf', strToU8('%PDF-1.7'), 'r.zip', zip],
      ['diagram', 'r.vl.json', vega, 'r.mmd', strToU8('graph LR; A-->B')],
    ] as const) {
      const d = ok(await importUpload(two(kind, before, old, now, current)));
      assert.equal(d.warnings, undefined, kind);
      assert.equal(ok(await call(ben, 'artifact_read', { id: d.id, version: 'v1' })).entry, before);
      const page = await home.fetch(`${d.id}?version=v1`, { headers: { Accept: 'text/html' } });
      await page.arrayBuffer();
      assert.notEqual(page.status, 500);
      // The check applies to the edit that makes this entry the current one.
      const restored = await call(ben, 'artifact_edit', { id: d.id, base_version: 'v2', message: 'm', changes: [{ op: 'restore', version: 'v1' }] });
      assert.deepEqual([restored.error?.code, restored.error?.rule], ['invalid_edit', 'K-ENTRY-2']);
    }
    // Each other check of the kind applies.
    const wrong = ok(await importUpload(two('diagram', 'r.vl.json', chart('https://example.com/x.json'), 'r.mmd', strToU8('graph LR; A-->B'))));
    assert.match(wrong.warnings[0].message, /K-DIAGRAM-1/);
    assert.equal((await call(ben, 'artifact_read', { id: wrong.id, version: 'v1' })).error?.code, 'not_found');
  });

  test('a kind, a format or a version that the home does not take is unsupported', async () => {
    const rename = (name: string) => (p: Parts) => {
      p.manifest.entry = p.history.versions[0].entry = name;
      p.files = { [name]: new Uint8Array([0xff]) };
    };
    for (const alter of [
      (p: Parts) => { p.manifest.kind = 'poll'; },
      (p: Parts) => { p.manifest.kind = 'org.other/thing'; },
      (p: Parts) => { p.manifest.kind = 'org.other/thing'; p.manifest.base = 'poll'; },
      (p: Parts) => { p.manifest.kind = 'file'; rename('a.pdf')(p); },
      (p: Parts) => { p.manifest.kind = 'file'; rename('a.unknown')(p); },
      (p: Parts) => { p.manifest.spec = p.history.spec = '0.1'; },
      (p: Parts) => { p.manifest.spec = '0.3.0-draft.1'; },
      // The version comes first: a bundle of a later version can have no history.json, or a manifest of a different form.
      (p: Parts) => { p.manifest = { spec: '0.3', files: 7 }; p.history = undefined as unknown as Json; },
      (p: Parts) => { p.history.spec = '0.3'; p.manifest.title = ''; },
      (p: Parts) => { p.manifest.spec = undefined; },
    ]) {
      const failed = await importUpload(bundle(alter));
      assert.equal(failed.error?.code, 'unsupported', `${alter}: ${failed.text}`);
    }
    // With a base that the home lists, the name of the kind does not matter.
    const d = ok(await importUpload(bundle(p => { p.manifest.kind = 'org.other/thing'; p.manifest.base = 'page'; })));
    assert.deepEqual([d.kind, d.base], ['org.other/thing', 'page']);
  });
});

describe('readBundle', () => {
  test('follows the history to what applies at each version', () => {
    const read = readBundle(bundle(), LIMITS);
    assert.deepEqual(read.states, [
      { title: 'One', entry: 'index.html', capabilities: [] },
      { title: 'Two', entry: 'index.html', capabilities: ['x-new', 'storage'] },
    ]);
  });

  test('refuses a manifest and a history that do not agree, or that break a rule', () => {
    const v = (p: Parts, i: number) => p.history.versions[i];
    const cases: [RegExp, (p: Parts) => void][] = [
      [/title that history/, p => { delete v(p, 1).title; }],
      [/entry that history/, p => { v(p, 1).entry = 'other.html'; }],
      [/capabilities that history/, p => { p.manifest.capabilities = ['storage']; }],
      [/capabilities that history/, p => { delete p.manifest.capabilities; }],
      [/must have "title" and "entry"/, p => { delete v(p, 0).title; }],
      [/must have "title" and "entry"/, p => { delete v(p, 0).entry; }],
      [/restored_from/, p => { v(p, 1).restored_from = 'v2'; }],
      [/restored_from/, p => { v(p, 1).restored_from = 'V1'; }],
      [/restored_from/, p => { v(p, 0).restored_from = 'v1'; }],
      [/\.title must be/, p => { v(p, 1).title = 'a\nb'; }],
      [/\.title must be/, p => { v(p, 0).title = '\u3000'; }],
      [/\.message must be/, p => { v(p, 0).message = '\u00a0 '; }],
      [/manifest\.title must be/, p => { p.manifest.title = v(p, 1).title = ' '; }],
      [/\.entry is not/, p => { v(p, 1).entry = '../x'; }],
      [/\.capabilities is not/, p => { v(p, 1).capabilities = ['X']; }],
      [/manifest\.capabilities/, p => { p.manifest.capabilities = 'storage'; }],
      [/manifest\.kind/, p => { p.manifest.kind = 'A Page'; }],
      [/manifest\.kind/, p => { p.manifest.kind = ['page']; }],
      [/manifest\.base/, p => { p.manifest.base = 'page'; }],
      [/manifest\.entry/, p => { p.manifest.entry = '/x'; }],
      [/"renders"/, p => { p.manifest.renders = []; }],
      [/"access"/, p => { p.manifest.access = {}; }],
      [/"home" must/, p => { delete p.manifest.home; }],
      [/"home" must/, p => { p.manifest.home = { name: 'Old' }; }],
      [/"home" must/, p => { p.manifest.home.mcp = 'old.example'; }],
      [/"context" can/, p => { p.manifest.context = 'README.md'; }],
      [/"lossy" must/, p => { p.manifest.lossy = 'yes'; }],
      [/"origin" must/, p => { p.manifest.origin = { id: 'https://old.example/a/1' }; }],
      [/"moved_to" is not/, p => { p.manifest.moved_to = 7; }],
      [/media type in "type"/, p => { const b = p.files['index.html']!; p.manifest.files = [{ path: 'index.html', size: b.length, sha256: hashOf(b) }]; }],
      [/not an address/, p => { p.manifest.id = p.history.id = 'https://old.example/a/1?x=1'; }],
      [/not an address/, p => { p.manifest.id = p.history.id = 'https://OLD.example/a/1'; }],
      [/not an address/, p => { p.manifest.id = p.history.id = 'https://old.example:443/a/1'; }],
      [/not a UTC time/, p => { v(p, 1).created = p.manifest.updated = '2026-02-30T00:00:00Z'; }],
      [/not a UTC time/, p => { v(p, 1).created = p.manifest.updated = '2026-02-01T24:00:00Z'; }],
      [/listed twice/, p => { const b = p.files['index.html']!; const f = { path: 'index.html', type: 'text/html', size: b.length, sha256: hashOf(b) }; p.manifest.files = [f, f]; }],
      [/cannot be in one artifact/, p => { p.files['a'] = p.files['a/b'] = strToU8('x'); }],
      [/file path/, p => { p.manifest.files = [null]; }],
      [/cannot be in one artifact/, p => { p.more = { 'versions/v1/index.html': strToU8('x'), 'versions/v1/index.html/x': strToU8('x') }; }],
    ];
    for (const [why, alter] of cases) {
      const problem = problemOf(bundle(alter));
      assert.match(problem.message, why, String(alter));
      assert.equal(problem.code, 'invalid_request', String(alter));
    }
  });

  test('counts 200 characters as code points', () => {
    const title = '\u{1F600}'.repeat(200);
    const name = '\u{1F600}'.repeat(200);
    assert.equal(readBundle(bundle(p => { p.manifest.title = p.history.versions[1].title = title; p.history.versions[1].author.name = name; }), LIMITS).title, title);
  });

  /** Changes the directory of a zip, at the record of one entry. */
  function patch(zip: Uint8Array, name: string, alter: (zip: Buffer, record: number) => void): Buffer {
    const out = Buffer.from(zip);
    for (let at = out.indexOf('PK\u0001\u0002', 0, 'latin1'); at !== -1; at = out.indexOf('PK\u0001\u0002', at + 4, 'latin1')) {
      if (out.toString('utf8', at + 46, at + 46 + out.readUInt16LE(at + 28)) === name) alter(out, at);
    }
    return out;
  }

  test('reads a name as UTF-8 with or without the flag that says so', () => {
    const zip = bundle(p => { p.files['é.txt'] = strToU8('x'); });
    const plain = patch(zip, 'files/é.txt', (out, at) => out.writeUInt16LE(out.readUInt16LE(at + 8) & ~0x0800, at + 8));
    assert.notDeepEqual(plain, Buffer.from(zip));
    assert.ok(readBundle(plain, LIMITS).files.get('v2')!.some(f => f.path === 'é.txt'));
    const broken = patch(zip, 'files/é.txt', (out, at) => out.writeUInt8(0xff, at + 46 + 6));
    assert.match(problemOf(broken).message, /not valid UTF-8/);
  });

  test('ignores an item for a folder before it looks at anything else of it', () => {
    const zip = bundle(p => { p.more = { 'files/dir/': new Uint8Array() }; });
    const encrypted = patch(zip, 'files/dir/', (out, at) => out.writeUInt16LE(out.readUInt16LE(at + 8) | 1, at + 8));
    const unnamed = patch(zip, 'files/dir/', (out, at) => out.writeUInt8(0xff, at + 46 + 6));
    for (const changed of [zip, encrypted, unnamed]) assert.deepEqual(readBundle(changed, LIMITS).files.get('v2')!.map(f => f.path), ['index.html']);
  });

  test('takes a record with any number of changed paths', () => {
    const changed = Array.from({ length: 2 * LIMITS.max_files + 5 }, (_, n) => `gone/${n}`);
    assert.deepEqual(readBundle(bundle(p => { p.history.versions[0].changed = changed; }), LIMITS).records[0]!.changed, changed);
  });

  test('a message about a limit has the name of the limit', () => {
    assert.match(problemOf(bundle(p => { p.files['big'] = new Uint8Array(100_001); })).message, /max_file_bytes/);
    assert.match(problemOf(bundle(p => { for (const name of ['a', 'b', 'c']) p.files[name] = new Uint8Array(90_000 + name.charCodeAt(0)); })).message, /max_artifact_bytes/);
    assert.match(problemOf(bundle(p => { for (let i = 0; i < 21; i += 1) p.files[`f${i}`] = new Uint8Array(); })).message, /max_files/);
  });

  test('refuses an entry that declares a size or a checksum that its bytes do not have', () => {
    const zip = bundle(p => { p.more = { 'versions/v1/index.html': strToU8('x'.repeat(5000)) }; });
    assert.ok(readBundle(zip, LIMITS));
    // The manifest has no hash for a file of an earlier version, so only the zip file can tell that it was cut.
    assert.match(problemOf(patch(zip, 'versions/v1/index.html', (out, at) => out.writeUInt32LE(10, at + 24))).message, /size and the checksum|readable zip/);
    assert.match(problemOf(patch(zip, 'versions/v1/index.html', (out, at) => out.writeUInt32LE(1, at + 16))).message, /size and the checksum/);
  });

  test('refuses zip64, damaged and oversized files, and never throws anything but a refusal', () => {
    const zip = Buffer.from(bundle());
    const end = zip.lastIndexOf(Buffer.from('PK\u0005\u0006', 'latin1'));
    const with16 = (at: number, value: number) => { const out = Buffer.from(zip); out.writeUInt16LE(value, end + at); return out; };
    assert.equal(problemOf(with16(10, 0xffff)).code, 'too_large');
    assert.equal(problemOf(with16(8, 1)).code, 'invalid_request');
    assert.equal(problemOf(new Uint8Array()).code, 'invalid_request');
    assert.equal(problemOf(bundle(p => { p.files['big'] = new Uint8Array(100_001); })).code, 'too_large');
    assert.equal(problemOf(bundle(p => { p.files['a'] = new Uint8Array(90_000); p.files['b'] = new Uint8Array(90_001); p.files['c'] = new Uint8Array(90_002); })).code, 'too_large');
    assert.equal(problemOf(bundle(p => { for (let i = 0; i < 21; i += 1) p.files[`f${i}`] = new Uint8Array(); })).code, 'too_large');
    // Each single byte of the directory, changed. A change that has no effect on what is read can pass.
    for (let at = zip.indexOf('PK\u0001\u0002', 0, 'latin1'); at < zip.length; at += 1) {
      for (const value of [0, 0xff]) {
        const out = Buffer.from(zip);
        out[at] = value;
        try {
          readBundle(out, LIMITS);
        } catch (error) {
          assert.ok(error instanceof Fail, `byte ${at}: ${error}`);
        }
      }
    }
    // A manifest can be larger than the files of the home can be.
    assert.ok(readBundle(bundle(p => { p.manifest.future = 'x'.repeat(150_000); }), LIMITS));
  });
});
