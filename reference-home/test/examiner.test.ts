// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The threads that read the files of users (src/examiner.ts): the limits on
// time and memory, the line for each user, what is kept, the total for one
// call, and that the home answers others while a file is read.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { TestContext } from 'node:test';
import { EXAMPLE_CONFIG_PATH, checkConfig } from '../src/config.ts';
import { Fail } from '../src/errors.ts';
import { Busy, EXAMINER_DEFAULTS, Examiner, OfficeTotal, ThreadPool } from '../src/examiner.ts';
import type { ExaminerOptions } from '../src/examiner.ts';
import { Home } from '../src/home.ts';
import type { Caller } from '../src/home.ts';
import { PUBLIC_URL, call, sendFile, startLocalHome } from '../scripts/harness.ts';
import { makeDocx } from './support/ooxml.ts';

const MB = 1024 * 1024;
const LIMITS = { maxUnpackedBytes: 50 * MB, maxEntries: 5000 };
const ASHA: Caller = { id: 'asha', name: 'Asha', role: 'owner' };
const BEN: Caller = { id: 'ben', name: 'Ben', role: 'editor' };
const hashOf = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const examined = (bytes: Uint8Array) => ({ sha256: hashOf(bytes), bytes: () => bytes });

/** A small file whose main part is `megabytes` of empty elements. `tag` makes it a different file. */
function slowDocx(megabytes: number, tag = 'a'): Uint8Array {
  const unit = `<${tag}/>`;
  return makeDocx([], { files: { 'word/document.xml': `<w:document xmlns:w="w"><w:body>${unit.repeat(Math.floor((megabytes * MB) / unit.length))}</w:body></w:document>` } });
}

function homeOf(t: TestContext, examiner: Partial<ExaminerOptions> = {}, limits: Record<string, number> = {}): Home {
  const dir = mkdtempSync(join(tmpdir(), 'pa-examiner-'));
  const raw = { ...JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8')), data_dir: dir };
  raw.limits = { ...raw.limits, ...limits };
  const home = new Home(checkConfig(raw, dir), { examiner });
  t.after(() => {
    home.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return home;
}

async function failure(work: Promise<unknown>): Promise<Fail> {
  const error = await work.then(() => assert.fail('It must fail.'), e => e);
  assert.ok(error instanceof Fail, String(error?.stack ?? error));
  return error;
}
const inline = (path: string, bytes: Uint8Array) => ({ path, content: base64(bytes), encoding: 'base64' });
const create = (home: Home, files: object[], entry = 'a.md', caller = ASHA) =>
  home.create(caller, { title: 'T', kind: 'document', entry, files: entry === 'a.md' ? [{ path: 'a.md', content: 'x' }, ...files] : files }) as Promise<any>;

describe('the limits of a thread', () => {
  test('a task over the time limit is stopped, and the next task gets a new thread', async t => {
    const pool = new ThreadPool({ ...EXAMINER_DEFAULTS, threads: 1, timeoutMs: 400 });
    t.after(() => pool.close());
    const slow = slowDocx(45);
    const started = performance.now();
    assert.deepEqual(await pool.run('a', 'checkOffice', () => ({ format: 'docx', bytes: slow.slice(), limits: LIMITS })), { over: 'more than 0.4 seconds' });
    assert.ok(performance.now() - started < 2000);
    assert.deepEqual(await pool.run('a', 'checkDeck', () => ({ html: '<!doctype html><section id="a"></section>' })), { answer: null });
  });

  test('a task over the memory limit is stopped, and the next task gets a new thread', async t => {
    const pool = new ThreadPool({ ...EXAMINER_DEFAULTS, threads: 1, memoryMb: 16 });
    t.after(() => pool.close());
    const html = `<!doctype html>${'<b>'.repeat(200)}${'<i a=""></i>'.repeat(900_000)}`;
    assert.deepEqual(await pool.run('a', 'checkDeck', () => ({ html })), { over: 'more than 16 MB of memory' });
    assert.deepEqual(await pool.run('a', 'checkDeck', () => ({ html: '<!doctype html><section id="a"></section>' })), { answer: null });
  });

  test('at a limit, a check gives K-LIMIT-1 and a render gives the cause, and neither answer is kept', async t => {
    const examiner = new Examiner(LIMITS, { timeoutMs: 400 });
    t.after(() => examiner.close());
    const slow = examined(slowDocx(45));
    for (let i = 0; i < 2; i += 1) {
      const started = performance.now();
      const { problem, bytes, entries } = await examiner.checkOffice('a', 'docx', slow);
      assert.equal(problem?.rule, 'K-LIMIT-1');
      assert.match(problem!.message, /more than 0\.4 seconds/);
      assert.deepEqual([bytes, entries], [LIMITS.maxUnpackedBytes, LIMITS.maxEntries]);
      assert.deepEqual(await examiner.readOffice('a', 'docx', slow), { failure: 'stopped', limit: 'more than 0.4 seconds' });
      assert.ok(performance.now() - started > 700, 'each one was tried again');
    }
  });

  test('the home answers `invalid_edit` with K-LIMIT-1, and `unsupported` for a render', async t => {
    const home = homeOf(t);
    const slow = slowDocx(45);
    const made = await create(home, [inline('a.docx', slow)], 'a.docx');
    // The same data, and a home whose threads have less time.
    const hasty = new Home(home.config, { examiner: { timeoutMs: 400 } });
    t.after(() => hasty.close());
    const refused = await failure(create(hasty, [inline('b.docx', slow)]));
    assert.deepEqual([refused.code, refused.extra?.rule], ['invalid_edit', 'K-LIMIT-1']);
    const render = await failure(hasty.render(ASHA, { id: made.id, format: 'text/markdown' }));
    assert.equal(render.code, 'unsupported');
    assert.match(render.message, /more than 0\.4 seconds/);
    const file = home.store.latest(home.slugOf(made.id)!).files!.find(f => f.path === 'a.docx')!;
    assert.match((await hasty.officeText(home.slugOf(made.id)!, file))!.join(), /more than 0\.4 seconds/);
  });

  test('an ordinary file of 1 MiB with 256 levels passes', async t => {
    const home = homeOf(t);
    const xml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${'<w:x>'.repeat(254)}${'</w:x>'.repeat(254)}`;
    const end = '</w:body></w:document>';
    const word = '<w:p><w:r><w:t>Some text</w:t></w:r></w:p>';
    const bytes = makeDocx([], { files: { 'word/document.xml': xml + word.repeat(Math.floor((MB - xml.length - end.length) / word.length)) + end } });
    const made = await create(home, [inline('a.docx', bytes)], 'a.docx');
    assert.ok(((await home.render(ASHA, { id: made.id, format: 'text/markdown' })).parts_total as number) > 0);
  });
});

describe('the line for a thread', () => {
  test('a user cannot have more than the limit of tasks that wait, and the others get their turn first', async t => {
    const pool = new ThreadPool({ ...EXAMINER_DEFAULTS, threads: 1, maxWaiting: 3 });
    t.after(() => pool.close());
    const order: string[] = [];
    const run = (user: string) => pool.run(user, 'checkDeck', () => ({ html: '<!doctype html><section id="a"></section>' })).then(() => order.push(user));
    const first = [run('a'), run('a'), run('a'), run('a')];
    await assert.rejects(run('a'), Busy);
    await Promise.all([...first, run('b')]);
    assert.equal(order.indexOf('b'), 1, order.join());
    assert.equal(order.length, 5);
  });

  test('one user has one thread at a time, so a second user does not wait for the first', async t => {
    const pool = new ThreadPool({ ...EXAMINER_DEFAULTS, threads: 2 });
    t.after(() => pool.close());
    let left = 2;
    const slow = [1, 2].map(() => pool.run('a', 'checkOffice', () => ({ format: 'docx', bytes: slowDocx(10), limits: LIMITS })).then(() => (left -= 1)));
    await pool.run('b', 'checkDeck', () => ({ html: '<!doctype html><section id="a"></section>' }));
    assert.equal(left, 2);
    await Promise.all(slow);
  });

  test('over HTTP the answer is 429 with Retry-After', async t => {
    const home = await startLocalHome();
    t.after(() => home.close());
    t.mock.method(home.running.home, 'create', async () => { throw new Busy(); });
    const response = await home.fetch(home.mcpUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${home.tokenOf('asha')}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifact_create', arguments: { title: 'T', kind: 'document', files: [{ path: 'index.md', content: 'x' }] } } }),
    });
    assert.equal(response.status, 429, await response.text());
    assert.ok(Number(response.headers.get('retry-after')) > 0);
  });

  test('a home that closes refuses the tasks that did not end', async () => {
    const examiner = new Examiner(LIMITS);
    const work = [slowDocx(45), slowDocx(44)].map(bytes => assert.rejects(examiner.checkOffice('a', 'docx', examined(bytes)), /closed/));
    examiner.close();
    await Promise.all(work);
    await assert.rejects(examiner.checkDeck('a', 'x', ''), /closed/);
  });

  test('a thread with no task does not keep the process alive, also when nobody closes the home', () => {
    const script = `
      import { Examiner } from ${JSON.stringify(new URL('../src/examiner.ts', import.meta.url).href)};
      console.log(await new Examiner({ maxUnpackedBytes: 1, maxEntries: 1 }).checkDeck('a', 'x', '<!doctype html><section id="a"></section>'));`;
    const ended = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 20_000, encoding: 'utf8' });
    assert.deepEqual([ended.status, ended.stdout.trim()], [0, 'null'], ended.stderr);
  });
});

describe('what is kept', () => {
  test('a file is read one time for each question, by all users, and at each path', async t => {
    const examiner = new Examiner(LIMITS);
    t.after(() => examiner.close());
    const bytes = makeDocx(['Hello']);
    let reads = 0;
    const file = { sha256: hashOf(bytes), bytes: () => { reads += 1; return bytes; } };
    const [one, two] = await Promise.all([examiner.checkOffice('a', 'docx', file), examiner.checkOffice('a', 'docx', file)]);
    assert.equal(one, two);
    await examiner.checkOffice('b', 'docx', file);
    assert.equal(reads, 1);
    const text = await examiner.readOffice('a', 'docx', file);
    assert.ok('parts' in text && text.parts[0]!.text.includes('Hello'));
    assert.equal(await examiner.readOffice('b', 'docx', file), text);
    assert.equal(reads, 2);
    // The same bytes under the name of a different format are a different question.
    assert.notEqual((await examiner.checkOffice('a', 'xlsx', file)).problem, null);
    assert.equal(bytes.length > 0, true, 'the bytes of the caller did not move to the thread');
  });

  test('a later edit of a different file, and a second render, do not read the Office file again', async t => {
    const home = homeOf(t);
    const made = await create(home, [inline('a.docx', slowDocx(20))]);
    const started = performance.now();
    await home.edit(ASHA, { id: made.id, base_version: 'v1', message: 'm', changes: [{ op: 'replace', path: 'a.md', old_text: 'x', new_text: 'y' }] });
    assert.ok(performance.now() - started < 200, `${performance.now() - started} ms`);
    const entry = await create(home, [inline('a.docx', slowDocx(20))], 'a.docx');
    await home.render(ASHA, { id: entry.id, format: 'text/markdown' });
    const again = performance.now();
    await home.render(ASHA, { id: entry.id, format: 'text/markdown' });
    assert.ok(performance.now() - again < 200);
  });
});

/** Limits under which three files of 4 MB are too much for one call. */
const SMALL = { max_file_bytes: 10 * MB, max_artifact_bytes: 10 * MB, max_office_total_bytes: 10 * MB };

describe('the total for one call', () => {
  test('counts each file one time, and gives the limit', () => {
    const total = new OfficeTotal({ max_office_total_bytes: 100, max_office_total_entries: 10 });
    total.add('docx', 'one', { bytes: 60, entries: 2 });
    total.add('docx', 'one', { bytes: 60, entries: 2 });
    total.add('docx', 'two', { bytes: 40, entries: 8 });
    for (const [cost, name] of [[{ bytes: 1, entries: 0 }, /100 bytes.*max_office_total_bytes/]] as const) {
      assert.throws(() => total.add('docx', 'three', cost), (e: unknown) => e instanceof Fail && e.code === 'too_large' && name.test(e.message));
    }
    const entries = new OfficeTotal({ max_office_total_bytes: 100, max_office_total_entries: 10 });
    assert.throws(() => entries.add('docx', 'one', { bytes: 1, entries: 11 }), /10 entries.*max_office_total_entries/);
  });

  test('a create over the total is `too_large`, also when the home knows each file already', async t => {
    const home = homeOf(t, {}, SMALL);
    const files = ['a', 'b', 'c'].map(tag => inline(`${tag}.docx`, slowDocx(4, tag)));
    await create(home, files.slice(0, 2));
    await create(home, files.slice(2));
    const error = await failure(create(home, files));
    assert.equal(error.code, 'too_large');
    assert.match(error.message, /10485760.*max_office_total_bytes/);
    assert.equal(error.extra?.rule, undefined);
  });

  test('counts also the files of the earlier versions: an import refuses them, and the home does not export what it would refuse', async t => {
    const small = await startLocalHome({ configure: raw => { raw.limits = { ...raw.limits, ...SMALL }; } });
    t.after(() => small.close());
    const large = await startLocalHome();
    t.after(() => large.close());
    const files = ['a', 'b', 'c'].map(tag => slowDocx(4, tag));
    /** An artifact with one Office file that has different bytes in each of three versions. */
    const made = async (home: typeof small) => {
      const asha = await home.connect('asha');
      let d = (await call(asha, 'artifact_create', { title: 'T', kind: 'document', entry: 'a.docx', files: [inline('a.docx', files[0]!)] })).data;
      for (const bytes of files.slice(1)) {
        d = (await call(asha, 'artifact_edit', { id: d.id, base_version: d.version, message: 'm', changes: [{ op: 'write', ...inline('a.docx', bytes) }] })).data;
        assert.ok(d.version, JSON.stringify(d));
      }
      const bundle = async (versions: string) => {
        const { data } = await call(asha, 'artifact_export', { id: d.id, versions });
        return new Uint8Array(await (await home.fetch(data.url)).arrayBuffer());
      };
      return { asha, id: d.id, bundle };
    };
    const [there, here] = [await made(large), await made(small)];
    const refused = await call(here.asha, 'artifact_import', { bundle_upload: await sendFile(small, here.asha, await there.bundle('all')) });
    assert.equal(refused.error?.code, 'too_large', refused.text);
    assert.match(refused.error!.message, /"versions": "current"/);

    const kept = await call(here.asha, 'artifact_export', { id: here.id, versions: 'all' });
    assert.equal(kept.error?.code, 'too_large', kept.text);
    assert.match(kept.error!.message, /max_office_total_bytes.*"versions": "current"/);
    const taken = await call(here.asha, 'artifact_import', { bundle_upload: await sendFile(small, here.asha, await here.bundle('current')) });
    assert.ok(taken.ok, taken.text);
  });
});

describe('other calls while a file is read', () => {
  test('the metadata of the home answers in less than 200 ms, and a second user is served', async t => {
    const home = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 100_000; } });
    t.after(() => home.close());
    const [asha, ben] = await Promise.all([home.connect('asha'), home.connect('ben')]);
    const files = [{ path: 'a.md', content: 'x' }, ...['a', 'b', 'c'].map(tag => inline(`${tag}.docx`, slowDocx(10, tag)))];
    let running = true;
    const slow = call(asha, 'artifact_create', { title: 'T', kind: 'document', entry: 'a.md', files }).finally(() => (running = false));
    const small = call(ben, 'artifact_create', { title: 'T', kind: 'document', entry: 'a.docx', files: [inline('a.docx', makeDocx(['Hello']))] }).then(made => ({ made, first: running }));
    let worst = 0;
    while (running) {
      const started = performance.now();
      assert.equal((await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).status, 200);
      worst = Math.max(worst, performance.now() - started);
      await new Promise(next => setTimeout(next, 10));
    }
    assert.ok(worst < 200, `${worst} ms`);
    assert.ok((await slow).ok);
    const { made, first } = await small;
    assert.ok(made.ok, made.text);
    assert.ok(first, 'the second user did not wait for the first');
  });

  test('the page of a large deck does not stop the other answers, and the deck is read one time', async t => {
    const home = await startLocalHome();
    t.after(() => home.close());
    const asha = await home.connect('asha');
    const html = `<!doctype html><section id="a">${'<br>'.repeat(2_500_000)}</section><section id="b"></section>`;
    const { data: d } = await call(asha, 'artifact_create', { title: 'T', kind: 'slides', files: [{ path: 'index.html', upload: await sendFile(home, asha, Buffer.from(html)) }] });
    let running = true;
    const page = home.fetch(d.id).then(answer => answer.text()).finally(() => (running = false));
    let worst = 0;
    while (running) {
      const started = performance.now();
      await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).text();
      worst = Math.max(worst, performance.now() - started);
      await new Promise(next => setTimeout(next, 5));
    }
    assert.ok(worst < 150, `${worst} ms`);
    assert.match(await page, /"slides":\["a","b"\]/);
    const again = performance.now();
    await (await home.fetch(d.id)).text();
    assert.ok(performance.now() - again < 150);
  });

  test('two edits of one version at the same time: one is stored and one is a conflict', async t => {
    const home = homeOf(t);
    const made = await create(home, [inline('a.docx', makeDocx(['One']))], 'a.docx');
    const edit = (caller: Caller, bytes: Uint8Array) => home.edit(caller, { id: made.id, base_version: 'v1', message: 'm', changes: [{ op: 'write', ...inline('a.docx', bytes) }] }) as Promise<any>;
    // The slow edit starts first and ends last.
    const slow = edit(ASHA, slowDocx(10));
    const quick = edit(BEN, makeDocx(['Two']));
    assert.equal((await quick).version, 'v2');
    const lost = await failure(slow);
    assert.deepEqual([lost.code, lost.extra?.current_version], ['conflict', 'v2']);
    assert.equal(home.store.count(home.slugOf(made.id)!), 2);
  });

  test('two imports of one upload at the same time: one takes it', async t => {
    const home = await startLocalHome();
    t.after(() => home.close());
    const asha = await home.connect('asha');
    const { data: d } = await call(asha, 'artifact_create', { title: 'T', kind: 'document', entry: 'a.docx', files: [inline('a.docx', makeDocx(['One']))] });
    const { data: out } = await call(asha, 'artifact_export', { id: d.id });
    const upload = await sendFile(home, asha, new Uint8Array(await (await home.fetch(out.url)).arrayBuffer()));
    const both = await Promise.all([1, 2].map(() => call(asha, 'artifact_import', { bundle_upload: upload })));
    assert.deepEqual(both.map(one => one.ok).sort(), [false, true]);
    assert.equal(both.find(one => !one.ok)!.error!.code, 'invalid_request');
  });
});
