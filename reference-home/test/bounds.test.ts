// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// What one caller can cost everybody else, and what one caller can learn of
// another: time, memory, disk and rate limits, the history of a hostile
// bundle, the scope of a token at each address, and the window that opened a
// page. Each test is for a defect that this home had.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { historySize, readBundle } from '../src/bundle.ts';
import { findOnce } from '../src/home.ts';
import { OAuthServer } from '../src/oauth.ts';
import { Store } from '../src/store.ts';
import { DESCRIPTOR_TYPE } from '../src/pages.ts';
import { MCP_BASELINE, MCP_LEGACY } from '../src/version.ts';
import { PUBLIC_URL, REVISIONS, call, checkBundle, sendFile, startLocalHome, unpack, wireCall, wireRequest } from '../scripts/harness.ts';
import type { LocalHome, LocalOptions, ToolOutcome } from '../scripts/harness.ts';

type Json = Record<string, any>;
const PAGE = '<!doctype html><title>T</title><p>One</p>';
const MB = 1024 * 1024;
const hashOf = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const pathOf = (d: Json): string => new URL(d.id).pathname;

function ok(outcome: ToolOutcome): any {
  assert.equal(outcome.ok, true, outcome.text.slice(0, 600));
  return outcome.data;
}
function fails(outcome: ToolOutcome, code: string): { message: string; [key: string]: unknown } {
  assert.equal(outcome.ok, false, `must fail with ${code}: ${outcome.text.slice(0, 300)}`);
  assert.equal(outcome.error!.code, code, outcome.text.slice(0, 600));
  return outcome.error!;
}

async function start(t: TestContext, options: LocalOptions = {}) {
  const home = await startLocalHome({ ...options, configure: raw => { raw.rate_limit_per_minute = 100_000; options.configure?.(raw); } });
  t.after(() => home.close());
  const [asha, ben, vik] = [await home.connect('asha'), await home.connect('ben'), await home.connect('vik')];
  const make = async (args: Json = {}, client = asha) => ok(await call(client, 'artifact_create', { title: 'T', kind: 'page', files: [{ path: 'index.html', content: PAGE }], ...args }));
  const edit = (d: Json, args: Json, client = ben) => call(client, 'artifact_edit', { id: d.id, base_version: d.version, message: 'm', ...args });
  const exported = (d: Json, versions: string, client = asha) => call(client, 'artifact_export', { id: d.id, versions });
  return { home, asha, ben, vik, make, edit, exported };
}

const pageText = async (home: LocalHome, path: string, cookie = '') => (await home.fetch(`${PUBLIC_URL}${path}`, { headers: { Accept: 'text/html', ...(cookie ? { Cookie: cookie } : {}) } })).text();
async function signIn(home: LocalHome, user: string): Promise<string> {
  const response = await home.fetch(`${PUBLIC_URL}/sign-in`, { method: 'POST', redirect: 'manual', headers: { Origin: PUBLIC_URL }, body: new URLSearchParams({ user, token: home.tokenOf(user), return: '/' }) });
  assert.equal(response.status, 303);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

/** A bundle with `count` versions, of which only the last has files. */
function longBundle(count: number, name = 'E'): Uint8Array {
  const id = 'https://old.example/a/1';
  const versions = Array.from({ length: count }, (_, i) => ({
    version: `r${i + 1}`, parent: i === 0 ? null : `r${i}`, created: '2026-01-01T00:00:00Z', author: { name }, message: `number ${i + 1}.`, changed: ['index.html'],
    ...(i === 0 ? { title: 'Long', entry: 'index.html' } : {}),
  }));
  const bytes = strToU8(PAGE);
  return zipSync({
    'manifest.json': strToU8(JSON.stringify({
      spec: '0.2', id, title: 'Long', kind: 'page', version: `r${count}`, updated: '2026-01-01T00:00:00Z', home: { name: 'Old', mcp: 'https://old.example/mcp' }, entry: 'index.html',
      files: [{ path: 'index.html', type: 'text/html', size: bytes.length, sha256: hashOf(bytes) }],
    })),
    'history.json': strToU8(JSON.stringify({ spec: '0.2', id, versions })),
    'files/index.html': bytes,
  });
}

/** A request on a connection of its own, whose body the test sends in parts. */
function slowPost(home: LocalHome, user: string, length: number) {
  const req = request({
    port: home.running.appPort, host: '127.0.0.1', path: '/mcp', method: 'POST', agent: false,
    headers: { Authorization: `Bearer ${home.tokenOf(user)}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': length },
  });
  // The home closes the connection of a request that it refuses.
  req.on('error', () => {});
  const answer = new Promise<{ status: number; retry: string | undefined; connection: string | undefined }>(done =>
    req.on('response', res => {
      res.resume();
      done({ status: res.statusCode!, retry: res.headers['retry-after'], connection: res.headers.connection });
    }),
  );
  return { req, answer };
}

describe('replace', () => {
  test('a repetitive file and a long repetitive old_text take little time', async t => {
    const { home, ben, make, edit } = await start(t);
    const d = await make();
    const bytes = Buffer.from('a'.repeat(1_000_000));
    const current = ok(await edit(d, { changes: [{ op: 'write', path: 'a.txt', upload: await sendFile(home, ben, bytes) }] }));
    const at = Date.now();
    const error = fails(await edit(current, { changes: [{ op: 'replace', path: 'a.txt', old_text: 'a'.repeat(500_000), new_text: 'b' }] }), 'invalid_edit');
    assert.ok(Date.now() - at < 3000, `${Date.now() - at} ms`);
    assert.match(error.message, /more than one time/);
    assert.equal(error.change_index, 0);
  });

  test('findOnce gives the same answer as a plain search, and its time follows the lengths', () => {
    const plain = (text: string, pattern: string) => {
      const at = text.indexOf(pattern);
      return { at, again: at !== -1 && text.indexOf(pattern, at + 1) !== -1 };
    };
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const word = (length: number, letters: number) => Array.from({ length }, () => 'abé\u{1F600}'[random(letters)]).join('');
    for (let i = 0; i < 400; i += 1) {
      const unit = word(1 + random(5), 1 + random(4));
      const text = word(random(40), 3) + unit.repeat(200 + random(100)) + word(random(40), 3) + (random(2) ? unit.repeat(300) : '');
      const from = random(text.length);
      const pattern = random(5) === 0 ? unit.repeat(260) + 'z' : text.slice(from, from + 1 + random(600));
      if (pattern !== '') assert.deepEqual(findOnce(text, pattern), plain(text, pattern), `${i}`);
    }
    const start = Date.now();
    const text = 'a'.repeat(10 * MB);
    // The end of the pattern agrees at each place, and its start at none.
    assert.deepEqual(findOnce(text, 'b' + 'a'.repeat(5 * MB)), { at: -1, again: false });
    assert.deepEqual(findOnce(text, 'a'.repeat(5 * MB) + 'b'), { at: -1, again: false });
    assert.deepEqual(findOnce(text, 'a'.repeat(5 * MB)), { at: 0, again: true });
    assert.deepEqual(findOnce(text + 'b', 'a'.repeat(5 * MB) + 'b'), { at: 5 * MB, again: false });
    assert.ok(Date.now() - start < 5000, `${Date.now() - start} ms`);
  });

  test('the home answers others while one long edit runs', async t => {
    const { home, ben, make, edit } = await start(t);
    const bytes = Buffer.concat([Buffer.alloc(4 * MB, 'x\n'), Buffer.from('0')]);
    const d = ok(await edit(await make(), { changes: [{ op: 'write', path: 'a.txt', upload: await sendFile(home, ben, bytes) }] }));
    let running = true;
    const long = edit(d, { changes: Array.from({ length: 100 }, (_, i) => ({ op: 'replace', path: 'a.txt', old_text: `${i}`, new_text: `${i + 1}` })) }).finally(() => (running = false));
    let answers = 0;
    while (running) {
      assert.equal((await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).status, 200);
      if (running) answers += 1;
    }
    ok(await long);
    assert.ok(answers >= 3, `${answers} answers during the edit`);
  });
});

describe('export', () => {
  test('an artifact with a long history keeps its files in a round trip', async t => {
    const { home, asha, ben, vik, make, edit, exported } = await start(t);
    let d = await make({ files: [{ path: 'index.html', content: PAGE }, { path: 'a.txt', content: 'a' }, { path: 'b.txt', content: 'b' }, { path: 'é.txt', content: '0' }] });
    for (let i = 1; i <= 205; i += 1) d = ok(await edit(d, { changes: [{ op: 'write', path: 'é.txt', content: `${i}` }] }));
    const bundle = ok(await exported(d, 'all'));
    const zip = new Uint8Array(await (await home.fetch(bundle.url)).arrayBuffer());
    assert.deepEqual([zip.length, hashOf(zip)], [bundle.size, bundle.sha256]);
    const entries = unzipSync(zip);
    assert.equal(Object.keys(entries).length, 2 + 206 * 4);
    assert.equal(Buffer.from(entries['versions/v6/é.txt']!).toString(), '5');
    const dir = unpack(zip);
    const checked = checkBundle(dir);
    rmSync(dir, { recursive: true, force: true });
    assert.equal(checked.passed, true, checked.output);

    const back = ok(await call(ben, 'artifact_import', { bundle_url: bundle.url }));
    assert.deepEqual(back.files, d.files);
    assert.equal(ok(await call(vik, 'artifact_read', { id: back.id, version: 'v100', paths: ['é.txt'] })).contents[0].text, '99');
    assert.equal(ok(await call(asha, 'artifact_history', { id: back.id, before: 'v3' })).versions.length, 2);
  });

  test('over a limit, the two sides refuse with the name of the limit and with what to do', async t => {
    const { home, ben, make, edit, exported } = await start(t, { configure: raw => { raw.limits.max_bundle_files = 200; } });
    let d = await make({ files: Array.from({ length: 100 }, (_, i) => ({ path: i === 0 ? 'index.html' : `${i}.txt`, content: 'x' })) });
    d = ok(await edit(d, { title: 'B' }));
    ok(await exported(d, 'all'));
    d = ok(await edit(d, { title: 'C' }));
    const error = fails(await exported(d, 'all'), 'too_large');
    assert.match(error.message, /300 files.*200 files \("max_bundle_files"\).*"versions": "current"/);
    ok(await exported(d, 'current'));
    assert.equal((await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json()).limits.max_bundle_files, 200);

    const files = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`versions/v1/${i}`, new Uint8Array(1)]));
    const refused = fails(await call(ben, 'artifact_import', { bundle_upload: await sendFile(home, ben, zipSync(files)) }), 'too_large');
    assert.match(refused.message, /200 files.*"max_bundle_files".*"versions": "current"/);
    const limits = { max_files: 10, max_file_bytes: 1000, max_artifact_bytes: 1000 };
    assert.throws(() => readBundle(zipSync(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`files/${i}`, new Uint8Array(900)]))), limits), /4000 bytes.*"max_bundle_bytes".*"current"/);
  });

  test('is refused by its size before a file is read, also when all versions share the bytes', async t => {
    const { home, asha, vik, make, edit, exported } = await start(t);
    let d = await make();
    const upload = await sendFile(home, asha, Buffer.alloc(9 * MB, 'abcdefg'));
    d = ok(await edit(d, { changes: [{ op: 'write', path: 'big.txt', upload }] }, asha));
    for (let i = 0; i < 30; i += 1) d = ok(await edit(d, { title: `T${i}` }, asha));
    const { store } = home.running.home;
    const read = t.mock.method(store, 'readBlob');
    const error = fails(await exported(d, 'all', vik), 'too_large');
    assert.match(error.message, /"max_bundle_bytes"/);
    assert.equal(read.mock.callCount(), 0);
  });

  test('reads and compresses each content one time', async t => {
    const { home, make, edit, exported } = await start(t);
    let d = await make({ files: [{ path: 'index.html', content: PAGE }, { path: 'a.txt', content: 'same' }, { path: 'b.txt', content: 'same' }] });
    for (let i = 0; i < 10; i += 1) d = ok(await edit(d, { title: `T${i}` }));
    const read = t.mock.method(home.running.home.store, 'readBlob');
    ok(await exported(d, 'all'));
    assert.equal(read.mock.callCount(), 2);
  });

  test('a second call gets a new link to the same bundle, and it goes when its last link ended', async t => {
    let now = Date.parse('2026-12-15T10:00:00Z');
    const { home, asha, vik, make, edit, exported } = await start(t, { start: { now: () => new Date(now) } });
    const dir = join(home.running.home.config.data_dir, 'exports');
    const d = await make();
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => exported(d, 'current', i % 2 ? asha : vik)));
    const links = all.map(ok);
    assert.equal(readdirSync(dir).length, 1);
    now += 400_000;
    const later = ok(await exported(d, 'current', vik));
    assert.equal(later.sha256, links[0].sha256);
    assert.equal(readdirSync(dir).length, 1);
    now += 400_000;
    home.running.home.sweep();
    assert.equal((await home.fetch(links[0].url)).status, 404, 'the first link ended');
    assert.equal((await home.fetch(later.url)).status, 200, 'the second did not');
    const next = ok(await edit(d, { title: 'Other' }));
    assert.notEqual(ok(await exported(next, 'current')).sha256, later.sha256);
    now += 700_000;
    home.running.home.sweep();
    assert.deepEqual(readdirSync(dir), []);
  });

  test('what one user has waiting has a limit, and a different user is not affected', async t => {
    const { home, asha, ben, vik, make, exported } = await start(t, { configure: raw => { Object.assign(raw.limits, { max_artifact_bytes: 10 * MB, max_bundle_bytes: 10 * MB, max_bundle_files: 200, max_history_bytes: MB }); } });
    const bytes = createHash('shake256', { outputLength: 9 * MB }).update('not compressible').digest();
    const made: Json[] = [];
    for (let i = 0; i < 4; i += 1) made.push(await make({ kind: 'file', entry: 'a.zip', files: [{ path: 'a.zip', upload: await sendFile(home, asha, bytes) }] }));
    const results = await Promise.all(made.map(d => exported(d, 'current', vik)));
    assert.deepEqual(results.map(r => r.ok), [true, true, false, false]);
    assert.match(fails(results[2]!, 'too_large').message, /wait/);
    ok(await exported(made[3]!, 'current', ben));
  });

  test('files that an earlier run left are removed at the start', async t => {
    const { home, make, exported } = await start(t);
    const d = await make();
    ok(await exported(d, 'current'));
    const dir = join(home.running.home.config.data_dir, 'exports');
    const [name] = readdirSync(dir);
    const { Exports } = await import('../src/exports.ts');
    new Exports({ dir, maxBytesOfOne: 1, maxBytesOfAll: 1, lifetimeSeconds: 1 });
    assert.equal(existsSync(join(dir, name!)), false);
  });
});

describe('the history in a bundle', () => {
  const limitsOf = async (home: LocalHome) => (await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json()).limits;

  test('an edit above the number of versions is refused, and each bundle before it can be imported', async t => {
    const { home, ben, make, edit, exported } = await start(t, { configure: raw => { raw.limits.max_versions = 5; } });
    assert.equal((await limitsOf(home)).max_versions, 5);
    let d = await make();
    for (let i = 2; i <= 5; i += 1) d = ok(await edit(d, { title: `T${i}` }));
    const error = fails(await edit(d, { title: 'T6' }), 'too_large');
    assert.match(error.message, /5 versions.*"max_versions".*artifact_create/);
    // A wrong base version comes first, as for each other limit.
    fails(await edit({ ...d, version: 'v1' }, { title: 'T6' }), 'conflict');
    for (const versions of ['current', 'all']) {
      const back = ok(await call(ben, 'artifact_import', { bundle_url: ok(await exported(d, versions)).url }));
      assert.equal(back.title, 'T5');
    }
    assert.match(fails(await call(ben, 'artifact_import', { bundle_upload: await sendFile(home, ben, longBundle(6)) }), 'too_large').message, /6 versions.*"max_versions"/);
  });

  test('an edit that makes history.json too large is refused, and each bundle before it can be imported', async t => {
    const max = 60_000;
    const { home, asha, ben, make, edit, exported } = await start(t, { configure: raw => { raw.limits.max_history_bytes = max; } });
    assert.equal((await limitsOf(home)).max_history_bytes, max);
    const files = (n: number) => Array.from({ length: 40 }, (_, i) => ({ path: `${'é'.repeat(40)}/"${i}".txt`, content: `${n}` }));
    let d = await make({ files: [{ path: 'index.html', content: PAGE }, ...files(0)] });
    let error: { message: string } | null = null;
    for (let i = 1; i < 60 && !error; i += 1) {
      const outcome = await edit(d, { changes: files(i).map(f => ({ op: 'write', ...f })) });
      if (outcome.ok) d = outcome.data;
      else error = fails(outcome, 'too_large');
    }
    assert.match(error!.message, /history\.json.*60000 bytes \("max_history_bytes"\).*artifact_create/);
    // The edits that are in the history filled it, and the sum that the home keeps is the real size.
    const bundle = ok(await exported(d, 'current'));
    const zip = new Uint8Array(await (await home.fetch(bundle.url)).arrayBuffer());
    const size = unzipSync(zip)['history.json']!.length;
    assert.ok(size <= max && size > max - 10_000, `${size} bytes`);
    const slug = d.id.split('/').pop();
    assert.equal(historySize(d.id, home.running.home.store.latest(slug).history_bytes!), size);
    const back = ok(await call(ben, 'artifact_import', { bundle_url: bundle.url }));
    assert.deepEqual(back.files, d.files);
    // The history of the import counts for the next edit. A small one can still fit, and a large one does not.
    fails(await edit(back, { changes: files(99).map(f => ({ op: 'write', ...f })) }), 'too_large');

    // A version from before the home kept the sum.
    const versions = join(home.running.home.store.root, 'artifacts', slug, 'versions');
    const newest = join(versions, readdirSync(versions).sort().at(-1)!);
    const { history_bytes: _, ...old } = JSON.parse(readFileSync(newest, 'utf8'));
    writeFileSync(newest, JSON.stringify(old));
    fails(await edit(d, { changes: files(99).map(f => ({ op: 'write', ...f })) }, asha), 'too_large');
  });

  test('a manifest that no bundle could have is refused before it is stored', async t => {
    const { asha, make, edit } = await start(t, { configure: raw => { raw.limits.max_history_bytes = 60_000; } });
    const capabilities = [`x-${'a'.repeat(70_000)}`];
    fails(await call(asha, 'artifact_create', { title: 'T', kind: 'page', capabilities, files: [{ path: 'index.html', content: PAGE }] }), 'too_large');
    const d = await make();
    fails(await edit(d, { capabilities }), 'too_large');
    assert.equal(ok(await call(asha, 'artifact_describe', { id: d.id })).version, 'v1');
  });
});

describe('what a process that stopped left', () => {
  test('goes from "tmp" after some minutes, and what a second process writes now stays', async t => {
    const { home } = await start(t);
    const { root } = home.running.home.store;
    const [old, fresh, part] = ['0123456789abcdef', 'fedcba9876543210', '00000000000000aa'].map(name => join(root, 'tmp', name)) as [string, string, string];
    for (const dir of [old, fresh]) {
      mkdirSync(join(dir, 'blobs'), { recursive: true });
      writeFileSync(join(dir, 'blobs', 'x'), 'x');
    }
    writeFileSync(part, 'x');
    const before = new Date(Date.now() - 11 * 60_000);
    for (const item of [old, part]) utimesSync(item, before, before);
    new Store(root);
    assert.deepEqual([old, fresh, part].map(existsSync), [false, true, false]);
    // The home also looks while it runs.
    utimesSync(fresh, before, before);
    home.running.home.sweep();
    assert.equal(existsSync(fresh), false);
  });
});

describe('answers', () => {
  /** Sends a request and reads nothing of the answer, as a client that stalls does. */
  function stall(port: number, text: string) {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {}).pause();
    socket.write(text);
    return socket;
  }
  const readCall = (home: LocalHome, user: string, id: string): string => {
    const { headers, body } = wireRequest({ revision: MCP_BASELINE, method: 'tools/call', params: { name: 'artifact_read', arguments: { id } } });
    const bytes = JSON.stringify(body);
    const lines = Object.entries({ Host: 'localhost', ...headers, Authorization: `Bearer ${home.tokenOf(user)}`, 'Content-Length': String(Buffer.byteLength(bytes)) });
    return `POST /mcp HTTP/1.1\r\n${lines.map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${bytes}`;
  };

  test('a text file above a limit, and the files above the limit for one result, come as links', async t => {
    const { home, ben, vik, make } = await start(t, { configure: raw => { Object.assign(raw.limits, { max_read_file_bytes: 1000, max_read_bytes: 3000 }); } });
    const limits = (await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json()).limits;
    assert.deepEqual([limits.max_read_file_bytes, limits.max_read_bytes], [1000, 3000]);
    const files = [
      { path: 'index.html', content: PAGE }, { path: 'a.txt', content: 'a'.repeat(1000) }, { path: 'b.txt', content: 'b'.repeat(1001) },
      // 1000 bytes, and 6000 as JSON.
      { path: 'c.txt', upload: await sendFile(home, ben, Buffer.alloc(1000)) }, { path: 'd.txt', content: 'd'.repeat(1000) }, { path: 'e.txt', content: 'e'.repeat(990) }, { path: 'f.txt', content: 'f' },
    ];
    const d = await make({ files }, ben);
    const read = async (args: Json = {}) => ok(await call(vik, 'artifact_read', { id: d.id, ...args })).contents as Json[];
    const all = await read();
    assert.deepEqual(all.map(c => [c.path, 'text' in c]), [['index.html', true], ['a.txt', true], ['b.txt', false], ['c.txt', false], ['d.txt', true], ['e.txt', false], ['f.txt', true]]);
    assert.equal(await (await home.fetch(all[2]!.url)).text(), 'b'.repeat(1001));
    // The client cannot ask for more than the home gives, and it gets the file that did not fit when it asks for it alone.
    assert.equal('url' in (await read({ paths: ['b.txt'], max_inline_bytes: 1_000_000 }))[0]!, true);
    assert.equal((await read({ paths: ['e.txt'] }))[0]!.text, 'e'.repeat(990));
  });

  test('a page of the history is not larger than one result can be, and the client gets the rest with "next"', async t => {
    const { vik, make, edit } = await start(t, { configure: raw => { raw.limits.max_read_bytes = 3000; } });
    let d = await make();
    for (let i = 0; i < 20; i += 1) d = ok(await edit(d, { title: 'é'.repeat(199) + (i % 10) }));
    const seen: string[] = [];
    let before: string | undefined;
    let pages = 0;
    do {
      const page = ok(await call(vik, 'artifact_history', { id: d.id, limit: 200, ...(before ? { before } : {}) }));
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 3500);
      seen.push(...page.versions.map((v: Json) => v.version));
      before = page.next;
      pages += 1;
    } while (before);
    assert.deepEqual(seen, Array.from({ length: 21 }, (_, i) => `v${21 - i}`));
    assert.ok(pages > 3);
  });

  test('that nobody reads have a limit for each user, and an edit that was stored gets its answer', async t => {
    const { home, ben, make, edit } = await start(t, { configure: raw => { raw.limits.max_read_bytes = 4 * MB; } });
    const files = await Promise.all([1, 2, 3].map(async i => ({ path: `${i}.txt`, upload: await sendFile(home, ben, Buffer.alloc(MB - 1000, '"')) })));
    // Each quotation mark is six characters in the answer: two, and four in the text block.
    const d = await make({ files: [{ path: 'index.html', content: PAGE }, ...files] }, ben);
    const stalled: ReturnType<typeof stall>[] = [];
    t.after(() => stalled.forEach(socket => socket.destroy()));
    let refused = 0;
    for (let i = 0; i < 40 && refused === 0; i += 1) {
      stalled.push(stall(home.running.appPort, readCall(home, 'vik', d.id)));
      await new Promise(done => setTimeout(done, 100));
      if ((await wireCall(home, MCP_BASELINE, 'vik', 'artifact_read', { id: d.id })).status === 429) refused = i + 1;
    }
    assert.ok(refused > 0 && refused < 10, `${refused} answers waited`);
    // Others are served, and the home still takes the small calls that fit.
    ok(await edit(d, { title: 'B' }));
    for (const socket of stalled) socket.destroy();
    let status = 0;
    for (let i = 0; i < 100 && status !== 200; i += 1) {
      await new Promise(done => setTimeout(done, 20));
      status = (await wireCall(home, MCP_BASELINE, 'vik', 'artifact_read', { id: d.id })).status;
    }
    assert.equal(status, 200, 'the answer of a connection that ended counts no more');
  });

  test('a connection that takes no bytes closes after some time, and one whose request takes long does not', async t => {
    const { home, ben, make } = await start(t, { configure: raw => { raw.answer_idle_seconds = 1; } });
    const upload = await sendFile(home, ben, Buffer.alloc(10 * MB));
    const d = await make({ kind: 'file', entry: 'a.zip', files: [{ path: 'a.zip', upload }, { path: 'b.txt', upload: await sendFile(home, ben, Buffer.alloc(10 * MB, 'x')) }] }, ben);
    const inner = home.running.home;
    const slug = d.id.split('/').pop();
    const links = ok(await call(ben, 'artifact_read', { id: d.id })).contents.map((c: Json) => new URL(c.url));
    const frame = `/a/${slug}/v/v1`;
    const gets = [...links.map((l: URL) => l.pathname + l.search), `${frame}/files/a.zip`, `${frame}/download/b.txt`];
    const servers: Server[] = [];
    const seen = (message: unknown) => servers.push((message as { server: Server }).server);
    subscribe('http.server.request.start', seen);
    const stalled = gets.map(path => stall(home.running.contentPort, `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
    t.after(() => stalled.forEach(socket => socket.destroy()));
    const connections = () => new Promise<number>(done => servers[0]!.getConnections((_, count) => done(count)));
    while (servers.length < gets.length) await new Promise(done => setTimeout(done, 10));
    unsubscribe('http.server.request.start', seen);
    assert.ok((await connections()) >= gets.length);
    // Only the home knows that a connection is closed: a client that does not read does not see it.
    for (let i = 0; i < 100 && (await connections()) > 0; i += 1) await new Promise(done => setTimeout(done, 100));
    assert.equal(await connections(), 0);

    // Two requests on one connection, the second after an answer that started the time. Its answer takes longer than that.
    const real = inner.export.bind(inner);
    t.mock.method(inner, 'export', async (...args: Parameters<typeof real>) => {
      await new Promise(done => setTimeout(done, 2500));
      return real(...args);
    });
    ok(await call(ben, 'artifact_describe', { id: d.id }));
    ok(await call(ben, 'artifact_export', { id: d.id }));
  });

  test('a file goes out from the disk, whole and in parts', async t => {
    const { home, ben, make } = await start(t);
    const bytes = createHash('shake256', { outputLength: 3 * MB }).update('a file').digest();
    const d = await make({ kind: 'file', entry: 'a.zip', files: [{ path: 'a.zip', upload: await sendFile(home, ben, bytes) }, { path: 'empty.txt', content: '' }] }, ben);
    const base = `${home.running.home.config.content_url}/a/${d.id.split('/').pop()}/v/v1`;
    const get = async (path: string, headers: Record<string, string> = {}, method = 'GET') => {
      const response = await home.fetch(`${base}/${path}`, { method, headers });
      return { status: response.status, length: response.headers.get('content-length'), body: Buffer.from(await response.arrayBuffer()) };
    };
    for (const path of ['files/a.zip', 'download/a.zip']) {
      const whole = await get(path);
      assert.deepEqual([whole.status, whole.length, hashOf(whole.body)], [200, String(bytes.length), hashOf(bytes)], path);
      const head = await get(path, {}, 'HEAD');
      assert.deepEqual([head.status, head.length, head.body.length], [200, String(bytes.length), 0], path);
    }
    const part = await get('files/a.zip', { Range: 'bytes=1000000-2000000' });
    assert.deepEqual([part.status, hashOf(part.body)], [206, hashOf(bytes.subarray(1_000_000, 2_000_001))]);
    assert.deepEqual([(await get('files/empty.txt')).status, (await get('files/empty.txt')).length], [200, '0']);
  });

  test('a PUT has as much time as its link, and a connection that stops in the headers does not', async t => {
    const { home } = await start(t, { configure: raw => { raw.link_seconds = 1200; } });
    const servers: Server[] = [];
    // Each server of this process is on the channel, and a request of an earlier test can still arrive.
    const seen = (message: unknown) => {
      const { server, request } = message as { server: Server; request: IncomingMessage };
      if (request.url === '/u/none/none') servers.push(server);
    };
    subscribe('http.server.request.start', seen);
    t.after(() => unsubscribe('http.server.request.start', seen));
    await home.fetch(`${home.running.home.config.content_url}/u/none/none`, { method: 'PUT', body: 'x' });
    const [server] = servers;
    assert.ok(server!.requestTimeout > 1200_000, `${server!.requestTimeout} ms`);
    assert.ok(server!.headersTimeout > 0 && server!.headersTimeout <= 60_000);
  });
});

describe('a request that Node cannot read', () => {
  /** Writes text on a connection, in parts, and gives all that comes back until the home closes it. */
  async function talk(port: number, parts: string[]): Promise<string> {
    const socket = connect(port, '127.0.0.1');
    let got = '';
    const closed = new Promise<void>(done => socket.on('close', () => done()));
    socket.on('error', () => {}).on('data', data => (got += data.toString('latin1')));
    for (const part of parts) {
      socket.write(part);
      await new Promise(done => setTimeout(done, 100));
    }
    await closed;
    return got;
  }
  const LONG = 'x'.repeat(20_000);

  test('gets an answer with the headers that each address of an artifact has', async t => {
    const { home, make } = await start(t);
    const path = pathOf(await make());
    const port = home.running.appPort;
    const host = 'Host: localhost\r\n';
    for (const [status, text] of [
      [431, `GET ${path}?x=${LONG} HTTP/1.1\r\n${host}\r\n`],
      [431, `GET ${path} HTTP/1.1\r\n${host}X-Long: ${LONG}\r\n\r\n`],
      [400, `GET ${path} HTTP/1.1\r\n${host}bad header\r\n\r\n`],
      [400, `GET ${path} HTTP/1.1\r\n\r\n`],
      [417, `GET ${path} HTTP/1.1\r\n${host}Expect: tea\r\nConnection: close\r\n\r\n`],
    ] as const) {
      const answer = await talk(port, [text]);
      const [head] = answer.split('\r\n\r\n');
      assert.match(head!, new RegExp(`^HTTP/1\\.1 ${status} `), text.slice(0, 80));
      assert.match(head!, /\r\nCross-Origin-Opener-Policy: same-origin(\r\n|$)/, String(status));
      assert.match(head!, /\r\nX-Content-Type-Options: nosniff(\r\n|$)/);
    }
  });

  test('after an answer on the same connection, it gets a whole answer of its own', async t => {
    const { home } = await start(t);
    const answer = await talk(home.running.appPort, ['GET /.well-known/portable-artifact HTTP/1.1\r\nHost: localhost\r\n\r\n', `GET /a/x?${LONG} HTTP/1.1\r\nHost: localhost\r\n\r\n`]);
    const [head, rest] = [answer.slice(0, answer.indexOf('\r\n\r\n')), answer.slice(answer.indexOf('\r\n\r\n') + 4)];
    const length = Number(/content-length: (\d+)/i.exec(head)![1]);
    JSON.parse(rest.slice(0, length));
    assert.match(rest.slice(length), /^HTTP\/1\.1 431 .*\r\n\r\n$/s);
    assert.equal(answer.match(/HTTP\/1\.1 /g)!.length, 2);
  });

  test('never gets one in the middle of an earlier answer, or in its place', async t => {
    const { home, ben, make } = await start(t);
    const d = await make({ kind: 'file', entry: 'a.zip', files: [{ path: 'a.zip', upload: await sendFile(home, ben, Buffer.alloc(10 * MB)) }] }, ben);
    const inner = home.running.home;
    const bad = `GET /a/x?${LONG} HTTP/1.1\r\nHost: localhost\r\n\r\n`;
    // The first answer is a file that the client did not take yet.
    const socket = connect(home.running.contentPort, '127.0.0.1');
    socket.on('error', () => {}).pause();
    socket.write(`GET /a/${d.id.split('/').pop()}/v/v1/files/a.zip HTTP/1.1\r\nHost: localhost\r\n\r\n`);
    await new Promise(done => setTimeout(done, 200));
    socket.write(bad);
    await new Promise(done => setTimeout(done, 200));
    let got = '';
    const closed = new Promise<void>(done => socket.on('close', () => done()));
    socket.on('data', data => (got += data.toString('latin1'))).resume();
    await closed;
    assert.equal(got.match(/HTTP\/1\.1 /g)?.length ?? 0, 1);

    // The first request is whole, and the home still works on it.
    t.mock.method(inner, 'export', () => new Promise(() => {}));
    const { headers, body } = wireRequest({ revision: MCP_BASELINE, method: 'tools/call', params: { name: 'artifact_export', arguments: { id: d.id } } });
    const bytes = JSON.stringify(body);
    const lines = Object.entries({ Host: 'localhost', ...headers, Authorization: `Bearer ${home.tokenOf('ben')}`, 'Content-Length': String(bytes.length) });
    assert.equal(await talk(home.running.appPort, [`POST /mcp HTTP/1.1\r\n${lines.map(([n, v]) => `${n}: ${v}\r\n`).join('')}\r\n${bytes}`, bad]), '');
  });
});

describe('the requests of one caller', () => {
  test('an array of JSON-RPC messages is refused before any call runs', async t => {
    const { home, ben, make } = await start(t);
    const d = await make();
    for (const revision of REVISIONS) {
      const parts = [
        wireRequest({ revision, method: 'tools/call', params: { name: 'artifact_edit', arguments: { id: d.id, base_version: 'v1', message: 'm', title: 'By batch' } } }),
        wireRequest({ revision, method: 'tools/call', params: { name: 'artifact_describe', arguments: { id: d.id } } }),
      ];
      const response = await home.fetch(home.mcpUrl, { method: 'POST', headers: { ...parts[0]!.headers, Authorization: `Bearer ${home.tokenOf('ben')}` }, body: JSON.stringify(parts.map(p => p.body)) });
      assert.equal(response.status, 400, revision);
      assert.equal((await response.json()).error.code, -32600);
    }
    assert.equal(ok(await call(ben, 'artifact_describe', { id: d.id })).version, 'v1');
  });

  test('a viewer, and a token that cannot write, cannot send a large body', async t => {
    const { home, make } = await start(t, { configure: raw => { raw.dev_auth.tokens[2].scopes = ['artifact.read']; } });
    const d = await make();
    // The scope of the token comes first. The tool is the one that the request names, or one that writes.
    for (const [user, refused] of [['vik', 413], ['mei', 403]] as const) {
      const { req, answer } = slowPost(home, user, 74_000_000);
      req.flushHeaders();
      const { status, connection } = await answer;
      assert.deepEqual({ status, connection }, { status: refused, connection: 'close' }, user);
      req.destroy();
      assert.equal((await wireCall(home, MCP_BASELINE, user, 'artifact_describe', { id: d.id })).status, 200);
      // A client that sends all of it gets the answer also.
      const whole = await home.fetch(home.mcpUrl, { method: 'POST', headers: { Authorization: `Bearer ${home.tokenOf(user)}`, 'Content-Type': 'application/json' }, body: 'x'.repeat(3 * MB) });
      assert.equal(whole.status, refused);
      const body = await whole.json();
      if (refused === 413) assert.match(body.error_description, /cannot change an artifact/);
      else assert.equal(body.error, 'insufficient_scope');
    }
  });

  test('the bytes of requests that did not end have a limit for each user', async t => {
    const { home, make } = await start(t, { configure: raw => { raw.limits.max_artifact_bytes = 10 * MB; } });
    const d = await make();
    // One user can have two times the largest body, which is about 15 MB here: three of these parts, and not five.
    const open = Array.from({ length: 5 }, () => slowPost(home, 'ben', 14 * MB));
    const refused: number[] = [];
    for (const { req, answer } of open) {
      void answer.then(a => refused.push(a.status));
      req.write(Buffer.alloc(10 * MB, 32));
    }
    for (let i = 0; i < 500 && refused.length < 2; i += 1) await new Promise(done => setTimeout(done, 10));
    await new Promise(done => setTimeout(done, 100));
    assert.deepEqual([...new Set(refused)], [429]);
    assert.ok(refused.length >= 2 && refused.length < 5, `${refused.length} of them`);
    assert.equal((await wireCall(home, MCP_BASELINE, 'mei', 'artifact_describe', { id: d.id })).status, 200, 'a different user is served');
    for (const { req } of open) {
      const closed = new Promise(done => (req.closed ? done(null) : req.on('close', done)));
      req.destroy();
      await closed;
    }
    let status = 0;
    for (let i = 0; i < 100 && status !== 200; i += 1) {
      await new Promise(done => setTimeout(done, 20));
      status = (await wireCall(home, MCP_BASELINE, 'ben', 'artifact_edit', { id: d.id, base_version: 'v1', message: 'm', title: `T${i}` })).status;
    }
    assert.equal(status, 200, 'the bytes of a connection that ended count no more');
  });
});

describe('the rate limit of visitors', () => {
  const limited: LocalOptions = { configure: raw => { raw.rate_limit_per_minute = 20; } };
  const status = async (home: LocalHome, path: string, headers: Record<string, string> = {}) => (await home.fetch(`${PUBLIC_URL}${path}`, { headers })).status;
  const from = (address: string) => ({ 'X-Forwarded-For': address });

  test('behind the proxy that the operator names, each visitor has a limit of their own', async t => {
    const { home } = await start(t, { configure: raw => { limited.configure!(raw); raw.trusted_proxy_header = 'X-Forwarded-For'; } });
    // The visitor can write any address before the one that the proxy adds.
    for (let i = 0; i < 25; i += 1) await status(home, '/.well-known/portable-artifact', from(`10.0.0.${i}, 198.51.100.1`));
    assert.equal(await status(home, '/', from('203.0.113.9, 198.51.100.1')), 429);
    for (const path of ['/', '/sign-in', '/.well-known/oauth-authorization-server']) assert.equal(await status(home, path, from('198.51.100.1, 203.0.113.9')), 200, path);
  });

  test('without the setting the header means nothing, and a person who signed in has a limit of their own', async t => {
    const { home } = await start(t, limited);
    const cookie = await signIn(home, 'vik');
    for (let i = 0; i < 25; i += 1) await status(home, '/.well-known/portable-artifact', from(`198.51.100.${i}`));
    assert.equal(await status(home, '/', from('203.0.113.9')), 429);
    assert.equal(await status(home, '/', { Cookie: cookie }), 200);
    assert.equal(await status(home, '/', { Cookie: `${cookie}x` }), 429, 'a cookie that is not valid is no person');
  });
});

describe('a long imported history', () => {
  test('costs no request more than the versions it needs', async t => {
    const { home, ben, vik } = await start(t);
    const d = ok(await call(ben, 'artifact_import', { bundle_upload: await sendFile(home, ben, longBundle(3000, 'Asha R.')) }));
    const { store } = home.running.home;
    const all = t.mock.method(store, 'versions');
    const range = t.mock.method(store, 'range');

    const first = await pageText(home, pathOf(d));
    assert.ok(first.length < 100_000, `${first.length} characters`);
    assert.equal(first.match(/<li[^>]*>\n<div class="v">/g)!.length, 50);
    assert.ok(first.includes('number 3000.') && !first.includes('number 2950.'));
    const older = /href="([^"]+)">Older versions/.exec(first)![1]!.replaceAll('&amp;', '&');
    const second = await pageText(home, older.slice(PUBLIC_URL.length));
    assert.ok(second.includes('number 2950.') && !second.includes('number 3000.') && second.includes('Newest versions'));
    const last = await pageText(home, `${pathOf(d)}?version=r3000&history=r3`);
    assert.ok(last.includes('number 1.') && !last.includes('Older versions'));
    assert.ok((await pageText(home, `${pathOf(d)}?history=none`)).includes('number 3000.'));

    const src = /<iframe[^>]* src="([^"]+)"/.exec(first)![1]!;
    assert.equal((await home.fetch(src)).status, 200);
    ok(await call(vik, 'artifact_list'));
    ok(await call(vik, 'artifact_describe', { id: d.id, version: 'r3000' }));
    assert.equal(ok(await call(vik, 'artifact_history', { id: d.id, limit: 3, before: 'r100' })).versions[0].version, 'r99');
    fails(await call(vik, 'artifact_read', { id: d.id, version: 'r7' }), 'not_found');
    const next = ok(await call(ben, 'artifact_edit', { id: d.id, base_version: 'r3000', message: 'm', title: 'New' }));
    assert.equal(next.version, 'v3001');
    assert.equal(ok(await call(vik, 'artifact_describe', { id: d.id, version: 'v3001' })).title, 'New');
    assert.equal(ok(await call(vik, 'artifact_describe', { id: d.id, version: 'r3000' })).title, 'Long');
    assert.equal(all.mock.callCount(), 0, 'no request read the whole history');
    for (const { arguments: [, from, to] } of range.mock.calls) assert.ok(to - from < 50);
  });

  test('the page says which names this home did not verify, and where the bundle says that it comes from', async t => {
    const { home, ben, make } = await start(t);
    const d = ok(await call(ben, 'artifact_import', { bundle_upload: await sendFile(home, ben, longBundle(2, 'Asha R.')) }));
    const imported = await pageText(home, pathOf(d));
    assert.equal(imported.match(/<b>Asha R\.<\/b> <span[^>]*>\(name not verified by this home\)/g)!.length, 2);
    assert.match(imported, /<code>https:\/\/old\.example\/a\/1<\/code>\. This home cannot verify/);
    ok(await call(ben, 'artifact_edit', { id: d.id, base_version: 'r2', message: 'own', title: 'New' }));
    const after = await pageText(home, pathOf(d));
    assert.equal(after.match(/name not verified/g)!.length, 2);
    assert.match(after, /own<\/div>\n<div class="who"><b>Ben O\.<\/b><\/div>/);
    assert.ok(!(await pageText(home, pathOf(await make()))).includes('not verified'));
  });

  test('an identifier is found however it was made, and a new one clashes with none', async t => {
    const { home, ben } = await start(t);
    const id = 'https://old.example/a/1';
    const bytes = strToU8(PAGE);
    const names = ['v9', 'V4', 'v4-2'];
    const versions = names.map((version, i) => ({ version, parent: names[i - 1] ?? null, created: '2026-01-01T00:00:00Z', author: { name: 'E' }, message: version, changed: ['index.html'], ...(i === 0 ? { title: 'T', entry: 'index.html' } : {}) }));
    const zip = zipSync({
      'manifest.json': strToU8(JSON.stringify({ spec: '0.2', id, title: 'T', kind: 'page', version: 'v4-2', updated: '2026-01-01T00:00:00Z', home: { name: 'O', mcp: 'https://old.example/mcp' }, entry: 'index.html', files: [{ path: 'index.html', type: 'text/html', size: bytes.length, sha256: hashOf(bytes) }] })),
      'history.json': strToU8(JSON.stringify({ spec: '0.2', id, versions })),
      'files/index.html': bytes,
    });
    let d = ok(await call(ben, 'artifact_import', { bundle_upload: await sendFile(home, ben, zip) }));
    const made: string[] = [];
    for (let i = 0; i < 7; i += 1) made.push((d = ok(await call(ben, 'artifact_edit', { id: d.id, base_version: d.version, message: 'm', title: `T${i}` }))).version);
    assert.deepEqual(made, ['v4-3', 'v5', 'v6', 'v7', 'v8', 'v9-2', 'v10']);
    const { store } = home.running.home;
    const slug = d.id.split('/').pop();
    assert.deepEqual([...names, ...made].map(v => store.position(slug, v)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const none of ['v1', 'v4', 'v11', 'v0', 'v05', '', 'v5-2', '../v5']) assert.equal(store.position(slug, none), null, none);
    // A data folder from before the list of the first identifiers was kept.
    rmSync(join(store.root, 'artifacts', slug, 'ids.json'));
    assert.equal(store.position(slug, 'v9'), 1);
    assert.equal(store.position(slug, 'v9-2'), 9);
  });

  test('a record that changed nothing the files hold is accepted', async t => {
    const { home, ben } = await start(t);
    const entries = unzipSync(longBundle(3));
    const history = JSON.parse(Buffer.from(entries['history.json']!).toString());
    history.versions[1].changed = [];
    const zip = zipSync({ ...entries, 'history.json': strToU8(JSON.stringify(history)) });
    const d = ok(await call(ben, 'artifact_import', { bundle_upload: await sendFile(home, ben, zip) }));
    assert.deepEqual(ok(await call(ben, 'artifact_history', { id: d.id })).versions[1].changed, []);
  });
});

describe('who sees what', () => {
  test('a request for a descriptor gets one answer at each address with no artifact, whatever the form of the address', async t => {
    const { home, make } = await start(t, { configure: raw => { raw.dev_auth.anonymous_read = false; } });
    const hidden = pathOf(await make());
    const ask = async (path: string, accept: string, method = 'GET') => {
      const response = await home.fetch(`${PUBLIC_URL}${path}`, { method, headers: { Accept: accept } });
      const headers = Object.fromEntries([...response.headers].filter(([name]) => !['date', 'connection', 'keep-alive'].includes(name)));
      return { status: response.status, headers, body: await response.text() };
    };
    for (const [accept, type] of [[DESCRIPTOR_TYPE, `${DESCRIPTOR_TYPE}; charset=utf-8`], ['text/html', 'text/html; charset=utf-8']] as const) {
      const first = await ask(hidden, accept);
      assert.deepEqual([first.status, first.headers['content-type']], [404, type]);
      for (const path of ['/a/zzzzzzzzzzzzzzzz', '/a/nope', '/a/ZZZZZZZZZZZZZZZZ', '/a/', `${hidden}/`, `${hidden}/more`, `${hidden}/data`, `${hidden}/runtime`]) {
        assert.deepEqual(await ask(path, accept), first, `${accept} ${path}`);
        assert.deepEqual(await ask(path, accept, 'HEAD'), { ...first, body: '' }, `${accept} HEAD ${path}`);
      }
    }
  });

  test('no token reads anything at the address of an artifact, and one with no artifact.read reads nothing at all', async t => {
    const { home, make } = await start(t, { configure: raw => { raw.dev_auth.anonymous_read = false; raw.dev_auth.tokens[1].scopes = ['artifact.write']; } });
    const d = await make();
    const at = (user: string) => home.fetch(d.id, { headers: { Accept: DESCRIPTOR_TYPE, Authorization: `Bearer ${home.tokenOf(user)}` } });
    assert.equal((await at('ben')).status, 404);
    assert.equal((await at('vik')).status, 404);
    assert.equal((await wireCall(home, MCP_LEGACY, 'vik', 'artifact_describe', { id: d.id })).status, 200);
    assert.equal((await wireCall(home, MCP_LEGACY, 'ben', 'artifact_describe', { id: d.id })).status, 403);
  });

  test('no page of the home keeps a link to the window that opened it, also the page for what is not there', async t => {
    const { home, make } = await start(t, { configure: raw => { raw.dev_auth.anonymous_read = false; } });
    const d = await make();
    const cookie = await signIn(home, 'asha');
    for (const [path, status] of [[pathOf(d), 200], ['/a/0000000000000000', 404], [`${pathOf(d)}/data`, 200], ['/a/0000000000000000/data', 404], ['/', 200], ['/sign-in', 200]] as const) {
      const response = await home.fetch(`${PUBLIC_URL}${path}`, { headers: { Cookie: cookie } });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin', path);
    }
  });

  test('each answer from the address of an artifact has the same Cross-Origin-Opener-Policy, whether the artifact is there or not', async t => {
    const { home, make } = await start(t, { configure: raw => { raw.dev_auth.anonymous_read = false; } });
    const there = pathOf(await make());
    const nowhere = '/a/0000000000000000';
    const answer = async (path: string, init: RequestInit = {}) => {
      const response = await home.fetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', ...init });
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin', `${init.method ?? 'GET'} ${path}: ${response.status}`);
      return response.status;
    };
    const descriptor = { Accept: DESCRIPTOR_TYPE };
    const asha = { Authorization: `Bearer ${home.tokenOf('asha')}` };
    const cookie = { Cookie: await signIn(home, 'asha') };
    assert.deepEqual([await answer(there), await answer(nowhere)], [404, 404], 'a person who is not signed in cannot open it');
    assert.deepEqual([await answer(there, { headers: cookie }), await answer(nowhere, { headers: cookie })], [200, 404]);
    assert.equal(await answer(`${there}?version=v99`, { headers: cookie }), 404);
    assert.deepEqual([await answer(there, { headers: { ...descriptor, ...asha } }), await answer(there, { headers: descriptor }), await answer(nowhere, { headers: descriptor })], [404, 404, 404]);
    for (const path of [there, nowhere]) {
      assert.equal(await answer(path, { method: 'DELETE' }), 405);
      assert.equal(await answer(`${path}/runtime`, { method: 'POST' }), 403);
      assert.equal(await answer(`${path}/data`, { method: 'POST' }), 403);
      assert.equal(await answer(`${path}/data`, { method: 'PUT' }), 405);
    }
    assert.equal(await answer('/a/NOT-AN-ADDRESS'), 404);
    // The sign-in page of OAuth is opened by a client, which needs the link to its window when the person comes back.
    assert.equal((await home.fetch(`${PUBLIC_URL}/oauth/authorize`)).headers.get('cross-origin-opener-policy'), null);

    const { home: slow } = await start(t, { configure: raw => { raw.rate_limit_per_minute = 2; } });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const response = await slow.fetch(`${PUBLIC_URL}${nowhere}`);
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
      statuses.push(response.status);
    }
    assert.equal(statuses.at(-1), 429);
  });

  test('the PUT of an upload needs a Content-Length, and one that goes silent is stopped at the time in "expires"', async t => {
    let now = Date.now();
    const { home, ben } = await start(t, { start: { now: () => new Date(now) } });
    const body = Buffer.from('one file');
    const asked = ok(await call(ben, 'artifact_upload', { size: body.length, sha256: hashOf(body) }));
    const { pathname } = new URL(asked.url);
    /** Sends a PUT with a body that the test ends or does not end. */
    const put = (headers: Record<string, string>, part: Uint8Array, end: boolean) =>
      new Promise<{ status: number; connection: string | undefined }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: home.running.contentPort, method: 'PUT', path: pathname, headers: { Host: new URL(asked.url).host, ...headers } }, res => {
          res.resume();
          resolve({ status: res.statusCode!, connection: res.headers.connection });
          res.on('end', () => req.destroy());
        });
        req.on('error', reject);
        req.write(part);
        if (end) req.end();
      });
    assert.equal((await put({ 'Transfer-Encoding': 'chunked' }, body, true)).status, 400);
    now = Date.parse(asked.expires) - 500;
    const silent = put({ 'Content-Length': String(body.length) }, body.subarray(0, 3), false);
    // The home holds the first part now. A moment before its time the link is in use, and at its time the request is ended.
    await new Promise(done => setTimeout(done, 100));
    assert.equal((await home.fetch(asked.url, { method: 'PUT', body })).status, 409);
    now = Date.parse(asked.expires);
    assert.equal((await home.fetch(asked.url, { method: 'PUT', body })).status, 404);
    assert.deepEqual(await silent, { status: 404, connection: 'close' });
    assert.deepEqual(readdirSync(join(home.running.home.config.data_dir, 'uploads')), []);
  });

  test('an upload made for one artifact works for no other, for no new one, and not as a bundle', async t => {
    const { home, ben, make, edit } = await start(t);
    const [a, b] = [await make(), await make()];
    const upload = await sendFile(home, ben, longBundle(1), a.id);
    const write = { op: 'write', path: 'l.zip', upload };
    assert.equal(fails(await edit(b, { changes: [write] }), 'invalid_edit').change_index, 0);
    fails(await call(ben, 'artifact_create', { title: 'T', kind: 'file', entry: 'l.zip', files: [{ path: 'l.zip', upload }] }), 'invalid_edit');
    assert.match(fails(await call(ben, 'artifact_import', { bundle_upload: upload }), 'invalid_request').message, /different artifact/);
    ok(await edit(a, { changes: [write] }));
    ok(await edit(b, { changes: [{ ...write, upload: await sendFile(home, ben, longBundle(1)) }] }));
  });

  test('artifact_upload looks at its arguments before it looks at the limit for a file', async t => {
    const { ben, make } = await start(t);
    const { id } = await make();
    for (const more of [{}, { id }]) {
      fails(await call(ben, 'artifact_upload', { ...more, size: 1e12 }), 'invalid_request');
      fails(await call(ben, 'artifact_upload', { ...more, size: 1e12, sha256: 'x' }), 'invalid_request');
      fails(await call(ben, 'artifact_upload', { ...more, size: 1e12, sha256: hashOf('') }), 'too_large');
    }
    assert.match(fails(await call(ben, 'artifact_upload', { id, size: 20 * MB, sha256: hashOf('') }), 'too_large').message, /"max_file_bytes"/);
  });

  test('a download has the media type of the descriptor, the policy of the frame and the directive sandbox', async t => {
    const { home, asha, make } = await start(t);
    const d = await make();
    const { url } = ok(await call(asha, 'artifact_read', { id: d.id, max_inline_bytes: 1 })).contents[0];
    const response = await home.fetch(url);
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('content-disposition'), 'attachment');
    assert.match(response.headers.get('content-security-policy')!, /^default-src 'none'; script-src https:\/\/files\.localhost\/f\/[0-9a-f]+\/ .*; base-uri 'none'; sandbox allow-scripts allow-forms allow-modals allow-pointer-lock$/);
    // The name gives the type, so nobody can change it.
    assert.equal((await home.fetch(url.replace('index.html', 'index.svg'))).status, 404);
  });
});

describe('what the published schemas permit', () => {
  test('a title or a message of white space is refused; an agent field of spaces and an empty cursor are not', async t => {
    const { asha, make, edit } = await start(t);
    const d = await make({ agent: { provider: ' ', client: ' ', model: ' ' } });
    ok(await call(asha, 'artifact_list', { cursor: '' }));
    for (const blank of ['', ' ', '   ', '\u00a0', '\u2003\u3000']) {
      assert.equal(fails(await edit(d, { title: blank }), 'invalid_request').message.includes('"title"'), true);
      assert.equal(fails(await edit(d, { title: 'x', message: blank }), 'invalid_request').message.includes('"message"'), true);
      fails(await call(asha, 'artifact_create', { title: blank, kind: 'page', files: [{ path: 'index.html', content: PAGE }] }), 'invalid_request');
    }
    fails(await edit(d, { title: 'x', agent: { provider: '', client: 'c' } }), 'invalid_request');
    // White space around text stays as the client wrote it.
    assert.equal(ok(await edit(d, { title: ' x ' })).title, ' x ');
  });

  test('a list of capabilities over the limit is too_large, and the home metadata has the limit', async t => {
    const { home, make, asha } = await start(t);
    const names = (count: number) => Array.from({ length: count }, (_, i) => `x-${i}`);
    assert.equal((await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json()).limits.max_capabilities, 64);
    await make({ capabilities: names(64) });
    assert.match(fails(await call(asha, 'artifact_create', { title: 'T', kind: 'page', capabilities: names(65), files: [{ path: 'index.html', content: PAGE }] }), 'too_large').message, /64 \("max_capabilities"\)/);
  });
});

describe('what the application page adds to the frame', () => {
  test('names each declared capability that is not given, with a link only to sign in, whatever the page asks', async t => {
    const { home, make } = await start(t);
    const d = await make({ capabilities: ['model', 'storage'] });
    const part = (text: string) => /<div class="part" id="not-given">(.*?)<\/div>/s.exec(text)?.[1] ?? '';
    const visitor = part(await pageText(home, pathOf(d)));
    assert.match(visitor, /<b>model<\/b> \(this home does not provide it\), <b>storage<\/b> \(<a href="\/sign-in\?return=([^"]*)">sign in<\/a>/);
    assert.deepEqual([...visitor.matchAll(/href="([^"]*)"/g)].map(m => m[1]), [`/sign-in?return=${encodeURIComponent(pathOf(d))}`], 'no link to the address that the person is at');
    const person = part(await pageText(home, pathOf(d), await signIn(home, 'vik')));
    assert.ok(person.includes('model') && !person.includes('storage') && !person.includes('href'));
    assert.equal(part(await pageText(home, pathOf(await make()))), '');
  });

  test('lists the images and the links of a document on other sites, as links with the full address', async t => {
    const { home, make } = await start(t);
    const source = '![r](https://x.example/a.png) <img src="http://x.example/b.png?a=1&b=2"> [e](https://e.example/) //no https://auto.example/z ![p](//p.example/c.png) [m](mailto:a@b.example) [j](javascript:alert(1)) [r](/root) [l](b.md) ![s](https://x.example/a.png)\n';
    const d = await make({ kind: 'document', entry: 'a.md', files: [{ path: 'a.md', content: source }, { path: 'b.md', content: '[q](https://q.example/"><b>)' }] });
    const text = await pageText(home, pathOf(d));
    const list = /<div class="part" id="outside">(.*?)<\/div>/s.exec(text)![1]!;
    const links = [...list.matchAll(/<a href="([^"]*)" target="_blank" rel="noopener noreferrer nofollow"><code>([^<]*)<\/code><\/a>/g)];
    assert.ok(links.every(([, href, shown]) => href === shown));
    const expected = ['https://x.example/a.png', 'http://x.example/b.png?a=1&amp;b=2', 'https://e.example/', 'https://auto.example/z', 'https://p.example/c.png'];
    assert.deepEqual(links.slice(0, 5).map(l => l[1]), expected);
    assert.ok(links.slice(5).every(l => l[1]!.startsWith('https://q.example/')), String(links.slice(5)));
    assert.ok(!list.includes('<b>'));
    assert.ok(!(await pageText(home, pathOf(await make()))).includes('id="outside"'));
  });
});

describe('self-registration of clients', () => {
  const body = { redirect_uris: ['https://assistant.example/cb'] };
  async function server(t: TestContext) {
    const { home } = await start(t);
    const resource = home.mcpUrl;
    const oauth = new OAuthServer(home.running.home.config, {});
    const open = (client_id: string) =>
      oauth.authorize(new URLSearchParams({ response_type: 'code', client_id, redirect_uri: body.redirect_uris[0]!, code_challenge: createHash('sha256').update('v'.repeat(50)).digest('base64url'), code_challenge_method: 'S256', resource }));
    return { oauth, open, resource };
  }

  test('a flood does not remove a client whose person is at the sign-in page, or that holds a code', async t => {
    const { oauth, open, resource } = await server(t);
    const id = (oauth.register(body, 'one').body as Json).client_id;
    const page = await open(id);
    assert.equal(page.kind, 'page');
    for (let i = 0; i < 600; i += 1) assert.equal(oauth.register(body, 'one').status, 201);
    const back: any = oauth.decide(new URLSearchParams({ request: (page as any).view.request, user: 'ben', decision: 'approve' }));
    const code = new URL(back.location).searchParams.get('code')!;
    for (let i = 0; i < 600; i += 1) oauth.register(body, 'one');
    const issued = await oauth.token(new URLSearchParams({ grant_type: 'authorization_code', code, client_id: id, redirect_uri: body.redirect_uris[0]!, code_verifier: 'v'.repeat(50), resource }));
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
  });

  test('a flood removes the registrations of its own address first, and cannot block a new client', async t => {
    const { oauth, open } = await server(t);
    const id = (oauth.register(body, 'victim').body as Json).client_id;
    for (let i = 0; i < 1200; i += 1) await open((oauth.register(body, 'flood').body as Json).client_id);
    assert.equal((await open(id)).kind, 'page', 'the idle client of a different address is still there');
    const late = oauth.register(body, 'late');
    assert.equal(late.status, 201);
    assert.equal((await open((late.body as Json).client_id)).kind, 'page');
  });
});
