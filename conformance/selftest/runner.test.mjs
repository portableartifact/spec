// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/runner.mjs: the registry, each status, a thrown error, the time limit, the
// filters, the two reports and the exit status.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  clearTests, combineResults, defineTest, exitStatus, forTerminal, jsonReport, loadRequirements, loadTestFiles, makeFilter,
  normalizeRequirements, oneLine, redactJson, redactText, registeredTests, registryWarnings, reportValue, runTests, stopAsSkip,
  stopAsUntestable, summaryOf, TestStop, textReport,
} from '../lib/runner.mjs';

const RUNNER_URL = pathToFileURL(fileURLToPath(new URL('../lib/runner.mjs', import.meta.url))).href;
const temporary = [];

beforeEach(() => clearTests());
after(async () => {
  for (const folder of temporary) await rm(folder, { recursive: true, force: true });
});

function spec(name, run, extra = {}) {
  return { name, title: `Title of ${name}`, design: '6', run, ...extra };
}

async function runOne(run, options = {}) {
  clearTests();
  defineTest(spec('demo/one', run, options.spec));
  const results = await runTests({ ctx: options.ctx ?? {}, requirements: options.requirements ?? {}, timeoutMs: options.timeoutMs, checkNeed: options.checkNeed });
  assert.equal(results.length, 1);
  return results[0];
}

test('defineTest registers a test and returns it', () => {
  const defined = defineTest({ name: 'home/metadata/required-fields', title: ' Home metadata has each required field ', design: 6, needs: ['create'], run() {} });
  assert.equal(defined.name, 'home/metadata/required-fields');
  assert.equal(defined.title, 'Home metadata has each required field');
  assert.equal(defined.design, '6');
  assert.deepEqual([...defined.needs], ['create']);
  assert.deepEqual(registeredTests(), [defined]);
  assert.ok(Object.isFrozen(defined));
  clearTests();
  assert.deepEqual(registeredTests(), []);
});

test('defineTest refuses a spec that is not complete', () => {
  assert.throws(() => defineTest(null), TypeError);
  assert.throws(() => defineTest({ name: 'Home/Upper', title: 'x', run() {} }), /name/);
  assert.throws(() => defineTest({ name: 'home with space', title: 'x', run() {} }), /name/);
  assert.throws(() => defineTest({ name: 'home/x', title: '', run() {} }), /title/);
  assert.throws(() => defineTest({ name: 'home/x', title: 'x' }), /run function/);
  assert.throws(() => defineTest({ name: 'home/x', title: 'x', needs: 'create', run() {} }), /needs/);
  assert.throws(() => defineTest({ name: 'home/x', title: 'x', timeoutMs: -1, run() {} }), /timeoutMs/);
  assert.equal(registeredTests().length, 0);
});

test('status pass: each check passed', async () => {
  const result = await runOne((ctx, t) => {
    assert.equal(t.ok(true, 'it is true'), true);
    assert.equal(t.equal({ a: [1, 2] }, { a: [1, 2] }, 'deep equal'), true);
    assert.equal(t.match('abc', /b/, 'has b'), true);
    t.note('a note');
  });
  assert.equal(result.status, 'pass');
  assert.equal(result.name, 'demo/one');
  assert.equal(result.title, 'Title of demo/one');
  assert.equal(result.design, '6');
  assert.equal(result.requirement, null);
  assert.equal(result.checks.length, 3);
  assert.ok(result.checks.every(check => check.ok));
  assert.deepEqual(result.notes, ['a note']);
  assert.equal(typeof result.ms, 'number');
});

test('status fail: each failed check is recorded, and the test does not stop at the first', async () => {
  let reachedEnd = false;
  const result = await runOne((ctx, t) => {
    assert.equal(t.ok(false, 'first'), false);
    assert.equal(t.equal(404, 200, 'the status is 200'), false);
    assert.equal(t.match('abc', /^z/, 'starts with z'), false);
    assert.equal(t.match(42, /4/, 'a number is not text'), false);
    t.fail('fourth', { expected: 'x', actual: 'y' });
    t.ok(true, 'a later check that passes');
    reachedEnd = true;
  });
  assert.equal(reachedEnd, true);
  assert.equal(result.status, 'fail');
  const failed = result.checks.filter(check => !check.ok);
  assert.equal(failed.length, 5);
  assert.deepEqual(failed[1], { ok: false, message: 'the status is 200', expected: 200, actual: 404 });
  assert.equal(failed[2].actual, 'abc');
  assert.match(failed[2].expected, /\^z/);
  assert.deepEqual(failed[4], { ok: false, message: 'fourth', expected: 'x', actual: 'y' });
});

test('t.equal compares type and value', async () => {
  const result = await runOne((ctx, t) => {
    t.equal(1, '1', 'number and text');
    t.equal(undefined, null, 'undefined and null');
    t.equal([1, 2], [1, 2], 'lists');
  });
  assert.deepEqual(result.checks.map(check => check.ok), [false, false, true]);
  assert.equal(result.checks[1].actual, '[undefined]');
  assert.equal(result.checks[1].expected, null);
});

test('status skip and status untestable, with the reason', async () => {
  const skipped = await runOne((ctx, t) => { t.skip('the home does not list artifact_render'); });
  assert.equal(skipped.status, 'skip');
  assert.equal(skipped.reason, 'the home does not list artifact_render');

  const untestable = await runOne((ctx, t) => { t.ok(true, 'part one'); return t.untestable('the suite cannot see the screen'); });
  assert.equal(untestable.status, 'untestable');
  assert.equal(untestable.reason, 'the suite cannot see the screen');

  const both = await runOne((ctx, t) => { t.untestable('cannot decide'); t.skip('later'); });
  assert.equal(both.status, 'untestable', 'skip does not replace untestable');
});

test('a failed check wins over skip and untestable', async () => {
  const result = await runOne((ctx, t) => { t.ok(false, 'broken'); t.untestable('and then no way to go on'); });
  assert.equal(result.status, 'fail');
  assert.equal(result.reason, undefined);
  assert.ok(result.notes.some(note => note.includes('untestable') && note.includes('no way to go on')));
});

test('a thrown error is a failure with the message of the error', async () => {
  const result = await runOne(async () => { throw new Error('the home closed the connection'); });
  assert.equal(result.status, 'fail');
  assert.equal(result.checks.length, 1);
  assert.match(result.checks[0].message, /the home closed the connection/);
  assert.match(result.checks[0].message, /selftest\/runner\.test\.mjs:\d+/);

  const sync = await runOne(() => { throw new TypeError('not async'); });
  assert.equal(sync.status, 'fail');
  assert.match(sync.checks[0].message, /not async/);

  const odd = await runOne(() => { throw 'a string'; }); // eslint-disable-line no-throw-literal
  assert.equal(odd.status, 'fail');
  assert.match(odd.checks[0].message, /a string/);
});

test('a helper can stop a test with skip or untestable', async () => {
  const skipped = await runOne(() => stopAsSkip('no second person'));
  assert.equal(skipped.status, 'skip');
  assert.equal(skipped.reason, 'no second person');
  const untestable = await runOne(() => stopAsUntestable('cannot tell'));
  assert.equal(untestable.status, 'untestable');
  const direct = await runOne(async () => { throw new TestStop('skip', 'thrown in a helper'); });
  assert.equal(direct.status, 'skip');
  assert.throws(() => new TestStop('pass', 'x'), TypeError);
});

test('a test that does not end in the time limit fails, and its later calls are ignored', async () => {
  let signalAborted = null;
  let late = null;
  const result = await runOne(async (ctx, t) => {
    t.ok(true, 'before');
    t.signal.addEventListener('abort', () => { signalAborted = true; });
    await new Promise(resolve => setTimeout(resolve, 150));
    late = t.ok(false, 'after the limit');
    t.note('too late');
  }, { timeoutMs: 30 });
  assert.equal(result.status, 'fail');
  assert.equal(result.checks.length, 2);
  assert.match(result.checks[1].message, /did not finish in 30 milliseconds/);
  assert.equal(signalAborted, true);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(late, false);
  assert.equal(result.checks.length, 2, 'the late check is not added');
  assert.deepEqual(result.notes, []);
});

test('a test can give a time limit of its own', async () => {
  const result = await runOne(() => new Promise(resolve => setTimeout(resolve, 80)), { spec: { timeoutMs: 10 }, timeoutMs: 5000 });
  assert.equal(result.status, 'fail');
  assert.match(result.checks[0].message, /10 milliseconds/);
});

test('the context can give the time limit of a test, and the limit of the test itself wins', async () => {
  const ctx = { timeoutFor: item => (item.needs.includes('oauth') ? 10 : undefined) };
  const fromCtx = await runOne(() => new Promise(resolve => setTimeout(resolve, 80)), { spec: { needs: ['oauth'] }, ctx, timeoutMs: 5000 });
  assert.match(fromCtx.checks[0].message, /10 milliseconds/);
  const own = await runOne((c, t) => new Promise(resolve => setTimeout(() => { t.ok(true, 'done'); resolve(); }, 40)), { spec: { needs: ['oauth'], timeoutMs: 2000 }, ctx, timeoutMs: 5000 });
  assert.equal(own.status, 'pass');
  const other = await runOne((c, t) => t.ok(true, 'quick'), { ctx: { timeoutFor() { throw new Error('broken'); } } });
  assert.equal(other.status, 'pass');
});

test('runTests accepts a plain object as a test, and refuses one with no run function', async () => {
  const results = await runTests({ tests: [{ name: 'plain/one', run(ctx, t) { t.ok(true, 'ok'); } }], ctx: {}, requirements: {} });
  assert.deepEqual(results.map(result => [result.name, result.title, result.design, result.status]), [['plain/one', 'plain/one', null, 'pass']]);
  await assert.rejects(runTests({ tests: [{ name: 'plain/two' }], ctx: {}, requirements: {} }), TypeError);
});

test('a test with no check is untestable: it decided nothing', async () => {
  const result = await runOne(() => {});
  assert.equal(result.status, 'untestable');
  assert.match(result.reason, /recorded no check/);
});

test('a precondition that is not met gives skip, and the test does not run', async () => {
  let ran = false;
  const ctx = { checkNeed: need => (need === 'render' ? 'The home does not list the tool artifact_render.' : null) };
  const skipped = await runOne(() => { ran = true; }, { spec: { needs: ['create', 'render'] }, ctx });
  assert.equal(ran, false);
  assert.equal(skipped.status, 'skip');
  assert.equal(skipped.reason, 'The home does not list the tool artifact_render.');

  const met = await runOne((c, t) => { t.ok(true, 'ran'); }, { spec: { needs: ['create'] }, ctx });
  assert.equal(met.status, 'pass');

  const broken = await runOne(() => { ran = true; }, { spec: { needs: ['x'] }, checkNeed: () => { throw new Error('boom'); } });
  assert.equal(broken.status, 'skip');
  assert.match(broken.reason, /could not be examined: boom/);
});

test('the runner gives each test the context for that test', async () => {
  const seen = [];
  const ctx = { label: 'base', forTest(spec_) { return { label: `for ${spec_.name}` }; } };
  await runOne(c => { seen.push(c.label); }, { ctx });
  assert.deepEqual(seen, ['for demo/one']);
});

test('filters: name prefix, requirement identifier, needs, lists, objects and functions', async () => {
  const requirements = { 'home/metadata/fields': 'H-01', 'home/edit/replace': ['H-07', 'H-08'], 'home/render/markdown': 'H-20' };
  defineTest(spec('home/metadata/fields', () => {}));
  defineTest(spec('home/metadata/limits', () => {}));
  defineTest(spec('home/edit/replace', () => {}, { needs: ['create'] }));
  defineTest(spec('home/render/markdown', () => {}, { needs: ['create', 'render'] }));
  const names = async filter => (await runTests({ ctx: {}, filter, requirements })).map(result => result.name);

  assert.equal((await names(undefined)).length, 4);
  assert.deepEqual(await names('home/metadata'), ['home/metadata/fields', 'home/metadata/limits']);
  assert.deepEqual(await names('home/meta'), ['home/metadata/fields', 'home/metadata/limits']);
  assert.deepEqual(await names('H-08'), ['home/edit/replace']);
  assert.deepEqual(await names('h-20'), ['home/render/markdown']);
  assert.deepEqual(await names('H-99'), []);
  assert.deepEqual(await names('needs:render'), ['home/render/markdown']);
  assert.deepEqual(await names(['home/edit', 'H-01']), ['home/metadata/fields', 'home/edit/replace']);
  assert.deepEqual(await names({ prefix: 'home/', needs: 'create' }), ['home/edit/replace', 'home/render/markdown']);
  assert.deepEqual(await names({ requirement: ['H-01', 'H-07'] }), ['home/metadata/fields', 'home/edit/replace']);
  assert.deepEqual(await names({ only: ['H-20', 'home/metadata/l'] }), ['home/metadata/limits', 'home/render/markdown']);
  assert.deepEqual(await names({ name: 'home/edit/replace' }), ['home/edit/replace']);
  assert.deepEqual(await names(item => item.needs.length === 0), ['home/metadata/fields', 'home/metadata/limits']);
  assert.deepEqual(await names([]), await names(undefined));
  assert.throws(() => makeFilter(42, {}), TypeError);
});

test('a result has the requirement identifier from the requirements map', async () => {
  defineTest(spec('home/a', () => {}));
  defineTest(spec('home/b', () => {}));
  defineTest(spec('home/c', () => {}));
  const results = await runTests({ ctx: {}, requirements: { 'home/a': 'H-01', 'home/b': ['H-02', 'D-03'], $comment: 'ignored' } });
  assert.deepEqual(results.map(result => result.requirement), ['H-01', 'H-02, D-03', null]);
  assert.deepEqual(results.warnings, []);
});

test('a run warns about a name in the requirements that no test has, and about two tests with one name', async () => {
  defineTest(spec('home/a', (ctx, t) => t.ok(true, 'first')));
  defineTest(spec('home/a', (ctx, t) => t.ok(true, 'second')));
  const results = await runTests({ ctx: {}, requirements: { 'home/a': 'H-01', 'home/gone': 'H-02', 'client/scenario': 'C-01', 'home/bad': 'requirement 7' }, requirementPrefix: 'home/' });
  assert.equal(results.length, 2, 'the two tests run');
  assert.ok(results.warnings.some(warning => warning.includes('2 tests have the name "home/a"')));
  assert.ok(results.warnings.some(warning => warning.includes('"home/gone"') && warning.includes('H-02')));
  assert.ok(!results.warnings.some(warning => warning.includes('client/scenario')), 'a name outside the prefix gives no warning');
  assert.ok(results.warnings.some(warning => warning.includes('"home/bad"') && warning.includes('not a requirement identifier')));

  const all = registryWarnings(registeredTests(), { 'client/scenario': 'C-01' });
  assert.ok(all.some(warning => warning.includes('client/scenario')), 'with no prefix each name is examined');
});

test('the requirements file of the suite can be read, and a file that is not there gives a warning', async () => {
  const fromSuite = await loadRequirements();
  assert.ok(fromSuite.map instanceof Map);
  assert.deepEqual(fromSuite.warnings, []);
  for (const [name, ids] of fromSuite.map) {
    assert.match(name, /^[a-z0-9]/);
    for (const id of ids) assert.match(id, /^[HCDR]-[0-9]+$/);
  }
  const missing = await loadRequirements(path.join(os.tmpdir(), 'pa-conformance-no-such-file.json'));
  assert.equal(missing.map.size, 0);
  assert.equal(missing.warnings.length, 1);
  assert.equal(normalizeRequirements([1, 2]).warnings.length, 1);
});

test('concurrency: 1 by default, and never more than the number given', async () => {
  let active = 0;
  let most = 0;
  const order = [];
  for (let index = 0; index < 6; index += 1) {
    defineTest(spec(`demo/t${index}`, async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      order.push(index);
      active -= 1;
    }));
  }
  const serial = await runTests({ ctx: {}, requirements: {} });
  assert.equal(most, 1);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(serial.map(result => result.name), [0, 1, 2, 3, 4, 5].map(index => `demo/t${index}`));

  most = 0;
  const parallel = await runTests({ ctx: {}, requirements: {}, concurrency: 3 });
  assert.equal(most, 3);
  assert.deepEqual(parallel.map(result => result.name), serial.map(result => result.name), 'the results keep the order of the tests');
});

test('onResult gets each result, and a problem in it does not stop the run', async () => {
  defineTest(spec('demo/a', () => {}));
  defineTest(spec('demo/b', () => {}));
  const seen = [];
  const results = await runTests({ ctx: {}, requirements: {}, onResult: result => { seen.push(result.name); throw new Error('listener'); } });
  assert.deepEqual(seen, ['demo/a', 'demo/b']);
  assert.equal(results.length, 2);
});

async function mixedResults() {
  clearTests();
  defineTest(spec('home/pass', (ctx, t) => { t.ok(true, 'fine'); t.note('note of the pass'); }));
  defineTest(spec('home/fail', (ctx, t) => { t.equal({ status: 404 }, { status: 200 }, 'the answer is 200'); t.ok(false, 'second check'); }, { design: '7.2' }));
  defineTest(spec('home/skip', () => {}, { needs: ['render'] }));
  defineTest(spec('home/untestable', (ctx, t) => t.untestable('a person must look at the screen')));
  defineTest(spec('home/throws', () => { throw new Error('went wrong'); }));
  return runTests({
    ctx: { revision: 'baseline', checkNeed: need => (need === 'render' ? 'The home does not list the tool artifact_render.' : null) },
    requirements: { 'home/fail': 'H-07', 'home/missing': 'H-99' },
  });
}

test('the summary counts each status, and the exit status is not zero when a test fails', async () => {
  const results = await mixedResults();
  assert.deepEqual(results.summary, { total: 5, pass: 1, fail: 2, skip: 1, untestable: 1 });
  assert.deepEqual(summaryOf(results), results.summary);
  assert.equal(exitStatus(results), 1);
  assert.equal(exitStatus(results.filter(result => result.status !== 'fail')), 0, 'skip and untestable do not fail the command');
  assert.equal(exitStatus([]), 0);
  assert.ok(Array.isArray(results));
  assert.deepEqual(Object.keys(results), ['0', '1', '2', '3', '4'], 'the extra properties do not show as items');
});

test('the text report states name, requirement, title, section, status, failed checks and notes', async () => {
  const results = await mixedResults();
  const text = textReport(results);
  const block = name => {
    const lines = text.split('\n');
    const start = lines.findIndex(line => line.includes(`  ${name}  `));
    assert.notEqual(start, -1, `the report has ${name}`);
    let end = start + 1;
    while (end < lines.length && lines[end].startsWith('            ')) end += 1;
    return lines.slice(start, end).join('\n');
  };
  const failed = block('home/fail');
  assert.match(failed, /^FAIL {8}home\/fail {2}\[H-07\] {2}page "Operations"/);
  assert.doesNotMatch(text, /MCP baseline/, 'one revision only: the report does not repeat it on each line');
  assert.match(failed, /Title of home\/fail/);
  assert.match(failed, /failed: the answer is 200/);
  assert.match(failed, /expected: \{ status: 200 \}/);
  assert.match(failed, /got: {6}\{ status: 404 \}/);
  assert.match(failed, /failed: second check/);
  const passed = block('home/pass');
  assert.match(passed, /^pass /);
  assert.match(passed, /\[no requirement identifier\]/);
  assert.match(passed, /note: note of the pass/);
  assert.doesNotMatch(passed, /passed: fine/);
  assert.match(block('home/skip'), /reason: The home does not list the tool artifact_render\./);
  assert.match(block('home/untestable'), /^untestable /);
  assert.match(block('home/untestable'), /reason: a person must look at the screen/);
  assert.match(block('home/throws'), /failed: The test stopped with an error: went wrong/);
  assert.match(text, /Summary: 5 tests: 1 pass, 2 fail, 1 skip, 1 untestable/);
  assert.match(text, /Result: 2 tests failed\./);
  assert.match(text, /Warnings:\n {2}- lib\/requirements\.json has the name "home\/missing"/);

  assert.match(textReport(results, { verbose: true }), /passed: fine/);
  assert.match(textReport([]), /No test ran\./);
  const onlyGood = results.filter(result => result.status === 'pass');
  assert.match(textReport(onlyGood), /Result: each test passed\./);
  assert.match(textReport(results.filter(result => result.status !== 'fail')), /no test failed.*decided nothing/);
});

test('the JSON report has the same facts and can be written as JSON', async () => {
  const results = await mixedResults();
  const report = jsonReport(results, { home: { origin: 'https://home.example' } });
  const copy = JSON.parse(JSON.stringify(report));
  assert.deepEqual(copy, report);
  assert.equal(report.suite, 'portable-artifact-conformance');
  assert.equal(report.ok, false);
  assert.deepEqual(report.summary, { total: 5, pass: 1, fail: 2, skip: 1, untestable: 1 });
  assert.deepEqual(report.home, { origin: 'https://home.example' });
  assert.equal(report.warnings.length, 1);
  const failed = report.tests.find(item => item.name === 'home/fail');
  assert.deepEqual(
    { ...failed, ms: 0 },
    {
      name: 'home/fail', requirement: 'H-07', title: 'Title of home/fail', pages: ['Operations'], status: 'fail', revision: 'baseline',
      checks: [
        { ok: false, message: 'the answer is 200', expected: { status: 200 }, actual: { status: 404 } },
        { ok: false, message: 'second check' },
      ],
      notes: [], ms: 0,
    },
  );
  const skipped = report.tests.find(item => item.name === 'home/skip');
  assert.equal(skipped.status, 'skip');
  assert.equal(skipped.reason, 'The home does not list the tool artifact_render.');
  assert.equal(report.tests.find(item => item.name === 'home/pass').requirement, null);
  assert.equal(jsonReport([]).ok, false, 'a run with no test decided nothing');
  const good = results.filter(result => result.status === 'pass');
  assert.equal(jsonReport(good).ok, true);
  assert.equal(jsonReport(good, { setup: { ok: false } }).ok, false, 'the home failed before the tests');
  assert.deepEqual(jsonReport([]).summary, { total: 0, pass: 0, fail: 0, skip: 0, untestable: 0 });
});

test('combineResults joins two runs and keeps each warning one time', async () => {
  defineTest(spec('home/a', (ctx, t) => t.ok(true, 'x')));
  const first = await runTests({ ctx: {}, requirements: { 'home/gone': 'H-01' }, revision: 'baseline' });
  const second = await runTests({ ctx: {}, requirements: { 'home/gone': 'H-01' }, revision: 'legacy' });
  const all = combineResults(first, second);
  assert.equal(all.length, 2);
  assert.deepEqual(all.map(result => result.revision), ['baseline', 'legacy']);
  assert.equal(all.warnings.length, 1);
  assert.deepEqual(all.summary, { total: 2, pass: 2, fail: 0, skip: 0, untestable: 0 });
  assert.match(textReport(all), /pass {8}home\/a {2}\(MCP baseline\) {2}\[/);
  assert.match(textReport(all), /pass {8}home\/a {2}\(MCP legacy\) {2}\[/);
});

test('a report never shows a secret that the context names, and never a bearer credential', async () => {
  const token = 'tok_3f9a8c2d7e6b5a4c';
  const ctx = { secrets: () => [token] };
  const result = await runOne((c, t) => {
    t.equal({ authorization: `Bearer ${token}`, other: `x${token}y` }, { authorization: 'none' }, `the header is not Bearer ${token}`);
    t.fail(`saw ${token}`, { actual: new Headers({ Authorization: 'Bearer zzzzzzzzzzzzzzzz', 'Set-Cookie': 'sid=abcdefghijk' }) });
    t.equal({ access_token: 'unregistered-value-1234', refresh_token: 'another-value-5678', n: 1 }, {}, 'token fields');
    t.note(`note with ${token}`);
    t.skip(`reason with ${token}`);
    throw new Error(`error with ${token} and Bearer abcdefghijklmnop`);
  }, { ctx });
  const everything = JSON.stringify(jsonReport([result])) + textReport([result]);
  assert.ok(!everything.includes(token));
  assert.ok(!everything.includes('zzzzzzzzzzzzzzzz'));
  assert.ok(!everything.includes('abcdefghijk'));
  assert.ok(!everything.includes('unregistered-value-1234'));
  assert.ok(!everything.includes('another-value-5678'));
  assert.ok(!everything.includes('abcdefghijklmnop'));
  assert.ok(everything.includes('[secret]'));
  assert.equal(redactText('Authorization: Bearer abc.def-123456', []), 'Authorization: Bearer [secret]');
  assert.equal(redactText('short tok', ['tok']), 'short tok', 'a value of fewer than 6 characters is not a secret to replace');
});

test('values from a home are limited in size and safe for a terminal', async () => {
  const circular = { name: 'loop' };
  circular.self = circular;
  const result = await runOne((ctx, t) => {
    t.equal('x'.repeat(50_000), 'short', 'long text');
    t.equal(Array.from({ length: 5000 }, (_, index) => index), [], 'long list');
    t.equal(circular, {}, 'circular');
    t.equal(Buffer.from('hello'), null, 'bytes');
    t.fail('\u001b[31mred\u001b[0m and ‮ reversed', { actual: 'bell\u0007' });
    t.note('line one\nline two\u001b[2J');
  });
  const report = jsonReport([result]);
  assert.ok(JSON.stringify(report).length < 40_000);
  assert.equal(report.tests[0].checks[1].actual.length, 101);
  assert.equal(report.tests[0].checks[2].actual.self, '[circular]');
  assert.match(report.tests[0].checks[3].actual, /^\[5 bytes, start 68656c6c6f\]$/);
  const text = textReport([result]);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‮]/);
  assert.match(text, /\\u001b\[31mred/);
  assert.match(text, /note: line one\n {12}line two\\u001b\[2J/);
  assert.equal(reportValue(new Map([['k', new Set([1])]])).k[0], 1);
  assert.equal(reportValue(new Error('bad')).error, 'bad');
  assert.equal(reportValue(Number.NaN), '[NaN]');
});

test('loadTestFiles loads each .mjs file of a folder, and reports a file that cannot load', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'pa-conformance-runner-'));
  temporary.push(folder);
  await writeFile(path.join(folder, 'b-second.mjs'), `import { defineTest } from ${JSON.stringify(RUNNER_URL)};\ndefineTest({ name: 'tmp/second', title: 'Second', design: '2', run(ctx, t) { t.ok(true, 'ok'); } });\n`);
  await writeFile(path.join(folder, 'a-first.mjs'), `import { defineTest } from ${JSON.stringify(RUNNER_URL)};\ndefineTest({ name: 'tmp/first', title: 'First', design: '1', run(ctx, t) { t.ok(true, 'ok'); } });\n`);
  await writeFile(path.join(folder, 'c-broken.mjs'), 'throw new Error("this file is broken");\n');
  await writeFile(path.join(folder, 'notes.txt'), 'not a test file\n');
  const loaded = await loadTestFiles(folder);
  assert.deepEqual(loaded.files.map(file => path.basename(file)), ['a-first.mjs', 'b-second.mjs']);
  assert.equal(loaded.errors.length, 1);
  assert.equal(path.basename(loaded.errors[0].file), 'c-broken.mjs');
  assert.match(loaded.errors[0].message, /this file is broken/);
  assert.deepEqual(registeredTests().map(item => item.name), ['tmp/first', 'tmp/second']);
  assert.equal(path.basename(registeredTests()[0].file), 'a-first.mjs');
  const results = await runTests({ ctx: {}, requirements: {} });
  assert.deepEqual(results.map(result => result.status), ['pass', 'pass']);
});

test('loadTestFiles accepts a folder that is not there or that is empty', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'pa-conformance-runner-'));
  temporary.push(folder);
  assert.deepEqual(await loadTestFiles(folder), { files: [], errors: [] });
  assert.deepEqual(await loadTestFiles(path.join(folder, 'no-such-folder')), { files: [], errors: [] });
  assert.deepEqual(await loadTestFiles(pathToFileURL(path.join(folder, 'no-such-folder'))), { files: [], errors: [] });
});

// ---------------------------------------------------------------------------------------------
// Hostile and boundary values
// ---------------------------------------------------------------------------------------------

test('redactText: overlapping secrets, a secret that was cut off, and a secret in an address or in JSON', () => {
  const short = 'tok-abc123';
  const long = 'tok-abc123-the-rest-of-the-longer-token';
  assert.equal(redactText(`x ${long} y ${short} z`, [short, long]), 'x [secret] y [secret] z');
  assert.equal(redactText(`the home said ${long.slice(0, 20)}`, [long]), 'the home said [secret]', 'a message that was cut in the secret');
  assert.equal(redactText(`${long}${long}`, [long]), '[secret][secret]');
  const odd = 'a+b/c="d\\e"-0123456789';
  assert.ok(!redactText(`u=${encodeURIComponent(odd)}`, [odd]).includes('0123456789'));
  assert.ok(!redactText(JSON.stringify({ odd }), [odd]).includes('0123456789'));
  const started = performance.now();
  redactText('tok-abc123-t'.repeat(200_000), [long]);
  redactText('Bearer '.repeat(200_000), []);
  redactText(`Bearer ${'a'.repeat(1_000_000)}=x`, []);
  assert.ok(performance.now() - started < 3000, 'a large text takes no long time');
});

test('redactText leaves a challenge and ordinary words as they are', () => {
  for (const text of [
    'Bearer resource_metadata="https://home.example/.well-known/oauth-protected-resource", scope="artifact.read"',
    'Bearer error=insufficient_scope',
    JSON.stringify('Bearer resource_metadata="https://home.example/x"'),
    'Basic information about the home',
    'a bearer credential',
  ]) assert.equal(redactText(text, []), text);
  assert.equal(redactText('"Bearer abcdef123456=="', []), '"Bearer [secret]"');
  assert.equal(redactText(JSON.stringify({ a: 'Bearer abcdefghijklmnopq' }), []), '{"a":"Bearer [secret]"}');
});

test('reportValue: a field with the name __proto__, a very wide and deep value, a value with too many levels', () => {
  const value = reportValue(JSON.parse('{"__proto__":{"admin":true},"constructor":1}'));
  assert.deepEqual(Object.keys(value), ['__proto__', 'constructor']);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.match(JSON.stringify(value), /"admin":true/);

  let wide = 'x'.repeat(50);
  for (let level = 0; level < 5; level += 1) wide = Array.from({ length: 60 }, () => wide);
  assert.ok(JSON.stringify(reportValue(wide)).length < 250_000, 'the value as a whole has a limit');

  const deep = JSON.parse(`${'['.repeat(50_000)}${']'.repeat(50_000)}`);
  assert.match(JSON.stringify(reportValue(deep)), /more levels/);
});

test('t.equal compares bytes by content, and fields without the prototype', async () => {
  const result = await runOne((ctx, t) => {
    t.equal(Buffer.from('abc'), new Uint8Array([97, 98, 99]), 'a Buffer and a Uint8Array');
    t.equal(Object.assign(Object.create(null), { charset: 'utf-8' }), { charset: 'utf-8' }, 'no prototype');
    t.equal([{ a: Object.create(null) }], [{ a: {} }], 'in a list');
  });
  assert.equal(result.status, 'pass', JSON.stringify(result.checks));
  const different = await runOne((ctx, t) => {
    t.equal(Buffer.from('abc'), new Uint8Array([97, 98]), 'bytes');
    t.equal(JSON.parse('{"__proto__":1}'), {}, '__proto__');
    t.equal([], {}, 'a list is not an object');
    t.equal([undefined], [null], 'undefined is not null');
    t.equal('1', 1, 'text is not a number');
    t.equal(new Date(0), {}, 'a date');
  });
  assert.deepEqual(different.checks.map(check => check.ok), [false, false, false, false, false, false]);
});

test('many failed checks: the test fails, the report has a limit, and the error at the end is there', async () => {
  const result = await runOne((ctx, t) => {
    for (let index = 0; index < 20_000; index += 1) t.ok(index % 2 === 0, `file ${index}`);
    throw new Error('the last problem');
  });
  assert.equal(result.status, 'fail');
  assert.ok(result.checks.length <= 2501);
  assert.match(result.checks.at(-1).message, /the last problem/);
  assert.ok(result.notes.some(note => /10001 checks failed\. The report keeps the first 500/.test(note)), result.notes.join('\n'));
});

test('a time limit above the largest timer does not end the test at once', async () => {
  const result = await runOne(async (ctx, t) => { await new Promise(resolve => setTimeout(resolve, 30)); t.ok(true, 'done'); }, { spec: { timeoutMs: 1e12 } });
  assert.equal(result.status, 'pass');
});

test('an odd error of a test does not stop the run', async () => {
  for (const thrown of [undefined, null, 0, { message: { deep: 1 } }, Object.assign(new Error('x'), { message: 42, cause: Object.assign(new Error('y'), { message: {} }) }), Object.create(null)]) {
    const result = await runOne(() => { throw thrown; });
    assert.equal(result.status, 'fail');
    assert.equal(typeof result.checks[0].message, 'string');
  }
});

test('requirement identifiers: D-nn is one, V-nn is not, and a zero at the start makes no difference', async () => {
  const { map, warnings } = normalizeRequirements({ a: 'D-01', b: 'V-01', c: ['H-07', 'R-3', 7], d: null });
  assert.deepEqual([...map.entries()], [['a', ['D-01']], ['c', ['H-07', 'R-3']]]);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /H-nn, C-nn, D-nn or R-nn/);
  const accept = filter => ['a', 'c'].filter(name => makeFilter(filter, map)({ name, needs: [] }));
  assert.deepEqual(accept('d-1'), ['a']);
  assert.deepEqual(accept('H-007'), ['c']);
  assert.deepEqual(accept('R-03'), ['c']);
  assert.deepEqual(accept('R-30'), []);
  assert.deepEqual(accept({ requirement: 'h-7' }), ['c']);
  const file = await mkdtemp(path.join(os.tmpdir(), 'pa-conformance-req-'));
  temporary.push(file);
  await writeFile(path.join(file, 'r.json'), 'null');
  assert.equal((await loadRequirements(path.join(file, 'r.json'))).warnings.length, 1);
});

test('text for a terminal: each control and direction character shows as a code, and one line stays one line', () => {
  const hostile = 'a\u001b[2J\u0007\u009b؜‏  ‮⁦﻿\r\nSummary: 9 tests: 9 pass';
  assert.match(forTerminal(hostile), /^[\x20-\x7e\n]+$/);
  assert.ok(!oneLine(hostile).includes('\n'));
  assert.ok(oneLine('x'.repeat(1e6)).length < 3000);
  assert.deepEqual(redactJson({ a: ['value-of-token', { b: 1 }], c: null }, ['value-of-token']), { a: ['[secret]', { b: 1 }], c: null });
});
