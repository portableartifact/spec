// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/bundle.mjs: the small tools, the zip writer and reader, the bundle reader and the bundles for
// the import tests. A second zip library opens what the writer makes, and the schemas of the repository
// examine manifest.json and history.json.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import zlib from 'node:zlib';
import Ajv2020 from 'ajv/dist/2020.js';
import { unzipSync, zipSync } from 'fflate';

import {
  BUNDLE_RULES, DEFAULT_LIMITS, HOSTILE_BUNDLES, MEDIA_TYPES, UNIX_SYMLINK, bundleParts, concatBytes, crc32, crc32OfZeros, deflateZeros,
  hostileBundle, isValidUtf8, kindAccepts, limitsFromHome, makeBundle, mediaTypeOf, pathProblem, readBundle, readZip, sha256Hex, sha256OfZeros,
  toBytes, versionIdProblem, writeBundle, writeZip, zerosEntry,
} from '../lib/bundle.mjs';
import { ALL_KINDS, allCases, buildFixture, validityProblems } from '../lib/fixtures.mjs';

const MiB = 1024 * 1024;
const bytesOf = (text) => new TextEncoder().encode(text);
const textOf = (bytes) => new TextDecoder().decode(bytes);
const codes = (result) => [...new Set(result.problems.map((problem) => problem.code))].sort();
const PAGE = { title: 'A page', kind: 'page', entry: 'index.html', files: [{ path: 'index.html', bytes: '<!doctype html><title>A page</title>' }, { path: 'a/b.txt', bytes: 'text\n' }] };
const limits = { maxFileBytes: 2 * MiB, maxFiles: 50, maxArtifactBytes: 5 * MiB };
const readAs = (bytes) => readBundle(bytes, { limits, kinds: ALL_KINDS, validate: validityProblems });
/** Options that a variant needs. */
const optionsFor = (variant) => ({ 'oversize-hidden': { bytes: 2 * MiB + 1 }, 'too-many-files': { count: 51 }, 'too-many-files-in-version': { count: 51 }, 'oversize-hidden-in-version': { bytes: 2 * MiB + 1 }, 'too-many-bytes': { total: limits.maxArtifactBytes + 1, bytes: limits.maxFileBytes } })[variant] ?? {};

test('the hash and checksum tools agree with the Node standard library', () => {
  for (const sample of ['', 'a', '123456789', 'caf\u00e9'.repeat(500)]) {
    assert.equal(crc32(bytesOf(sample)), zlib.crc32(bytesOf(sample)));
  }
  assert.equal(crc32(bytesOf('123456789')), 0xcbf43926);
  assert.equal(crc32(bytesOf('6789'), crc32(bytesOf('12345'))), 0xcbf43926);
  assert.equal(sha256Hex(bytesOf('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  for (const count of [0, 5, MiB + 3]) {
    assert.equal(crc32OfZeros(count), crc32(new Uint8Array(count)));
    assert.equal(sha256OfZeros(count), sha256Hex(new Uint8Array(count)));
  }
  assert.deepEqual([...concatBytes([Uint8Array.of(1), new Uint8Array(0), Uint8Array.of(2, 3)])], [1, 2, 3]);
  assert.deepEqual(toBytes('\u00e9'), Uint8Array.of(0xc3, 0xa9));
  assert.throws(() => toBytes(5), TypeError);
  assert.equal(isValidUtf8(Uint8Array.of(0xff)), false);
  assert.equal(isValidUtf8(new Uint8Array(0)), true);
});

test('pathProblem and versionIdProblem apply the rules of the specification', () => {
  for (const good of ['index.html', 'a/b/c.txt', '.hidden', 'a..b', '...', 'caf\u00e9.md', 'a b.txt', 'C:x', 'a'.repeat(255), `${'\u00e9'.repeat(127)}a`]) assert.equal(pathProblem(good), null, good);
  for (const bad of ['', '/a', 'a/', 'a//b', '.', '..', 'a/../b', './a', 'a\\b', 'a\u0000', 'a\nb', 'a\u0085', 'a\u2028', 'a\u061c', 'a\u200f', 'a\u202e', 'a\u2066', 'a'.repeat(256), '\u00e9'.repeat(128), undefined, 5]) {
    assert.equal(typeof pathProblem(bad), 'string', JSON.stringify(bad));
  }
  for (const good of ['v1', '1', 'A.b_c-d', 'a'.repeat(64)]) assert.equal(versionIdProblem(good), null, good);
  for (const bad of ['', '-a', '.a', '_a', 'a b', 'a/b', 'a'.repeat(65), 'v1\n', null]) assert.equal(typeof versionIdProblem(bad), 'string', JSON.stringify(bad));
});

test('mediaTypeOf uses the longest ending, and kindAccepts uses the list of the home', () => {
  assert.equal(Object.keys(MEDIA_TYPES).length, new Set(Object.keys(MEDIA_TYPES)).size);
  assert.equal(mediaTypeOf('x/CHART.VL.JSON'), 'application/vnd.vegalite+json');
  assert.equal(mediaTypeOf('folder.html/data', Uint8Array.of(0xff)), 'application/octet-stream', 'the ending of a folder has no effect');
  const kinds = { page: ['text/html'], code: ['text/*'], 'com.example/board': ['application/json'] };
  assert.equal(kindAccepts(kinds, 'page', 'text/html'), true);
  assert.equal(kindAccepts(kinds, 'page', 'text/css'), false);
  assert.equal(kindAccepts(kinds, 'sheet', 'text/csv'), false);
  assert.equal(kindAccepts(kinds, 'constructor', 'text/csv'), false);
  assert.equal(kindAccepts(undefined, 'page', 'text/html'), false);
  // Section 14: the list of `code` is not a pattern for the media type.
  assert.equal(kindAccepts(kinds, 'code', 'application/json'), true);
  assert.equal(kindAccepts({ page: ['text/html'] }, 'code', 'text/plain'), false);
  // The base kind counts only for a custom kind that the home does not list.
  assert.equal(kindAccepts(kinds, 'com.example/motion', 'text/html', 'page'), true);
  assert.equal(kindAccepts(kinds, 'com.example/motion', 'text/html'), false);
  assert.equal(kindAccepts(kinds, 'com.example/board', 'text/html', 'page'), false);
  assert.equal(kindAccepts(kinds, 'sheet', 'text/html', 'page'), false);
});

test('writeZip makes a file that a second library opens, and readZip reads the files of a second library', () => {
  const entries = [{ name: 'a.txt', bytes: 'stored' }, { name: 'caf\u00e9/b.txt', bytes: 'deflate '.repeat(100), method: 'deflate' }, { name: 'empty', bytes: '' }, { name: 'empty-deflate', bytes: '', method: 'deflate' }, { name: 'folder', folder: true }];
  const zip = writeZip(entries, { comment: 'a comment' });
  const opened = unzipSync(zip);
  assert.equal(textOf(opened['a.txt']), 'stored');
  assert.equal(textOf(opened['caf\u00e9/b.txt']), 'deflate '.repeat(100));
  const mine = readZip(zip);
  assert.deepEqual(mine.problems, []);
  assert.deepEqual(mine.entries.map((entry) => [entry.name, entry.folder]), [['a.txt', false], ['caf\u00e9/b.txt', false], ['empty', false], ['empty-deflate', false], ['folder/', true]]);
  assert.equal(textOf(mine.entries[1].bytes), 'deflate '.repeat(100));
  const theirs = readZip(zipSync({ 'x.txt': bytesOf('hello '.repeat(50)), 'd/y.txt': bytesOf('y') }));
  assert.deepEqual(theirs.problems, []);
  assert.deepEqual(theirs.entries.map((entry) => textOf(entry.bytes)), ['hello '.repeat(50), 'y']);
  assert.deepEqual(writeZip(entries.slice(0, 1)), writeZip(entries.slice(0, 1)));
  assert.deepEqual(readZip(writeZip([])), { entries: [], problems: [] });
});

test('deflateZeros gives a valid Deflate stream of the size that it says', () => {
  for (const size of [0, 1, 2, 259, 100000, 3 * MiB]) {
    const made = deflateZeros(size);
    const inflated = zlib.inflateRawSync(made.data);
    assert.equal(inflated.length, made.size);
    assert.ok(made.size >= size && made.size < size + 260);
    assert.ok(inflated.every((byte) => byte === 0));
  }
});

test('readZip gives each fault as a problem and does not throw', () => {
  const read = (entry, options) => readZip(writeZip([entry]), options).problems.map((problem) => problem.code);
  assert.deepEqual(read({ name: 'a', bytes: 'x', encrypted: true }), ['encrypted-entry']);
  assert.deepEqual(read({ name: 'a', bytes: 'x', crc: 1 }), ['crc-mismatch']);
  assert.deepEqual(read({ name: 'a', bytes: 'x', declaredSize: 9 }), ['declared-size-false']);
  assert.deepEqual(read({ name: Uint8Array.of(0xff, 0x61), bytes: 'x' }), ['name-not-utf8']);
  assert.deepEqual(read({ name: 'a', raw: { method: 12, data: bytesOf('x'), size: 1, crc: 0 } }), ['unsupported-method']);
  assert.deepEqual(read({ name: 'a', raw: { method: 8, data: Uint8Array.of(0xff, 0xff), size: 1, crc: 0 } }), ['bad-data']);
  assert.deepEqual(read({ name: 'a', bytes: 'four' }, { maxFileBytes: 3 }), ['too-large']);
  assert.deepEqual(read(zerosEntry('a', 4 * MiB, { declaredSize: 16 }), { maxFileBytes: MiB }), ['too-large'], 'the limit counts the bytes, not the declared size');
  assert.deepEqual(readZip(writeZip([{ name: 'a', bytes: 'xx' }, { name: 'b', bytes: 'yy' }]), { maxBundleBytes: 3 }).problems.map((item) => [item.code, item.entry]), [['too-large', 'b']]);
  assert.deepEqual(readZip(writeZip([{ name: 'a' }, { name: 'b' }]), { maxEntries: 1 }).problems.map((item) => item.code), ['too-many-entries']);
  assert.deepEqual(readZip('text').problems.map((item) => item.code), ['not-a-zip']);
  assert.equal(readZip(writeZip([{ name: 'link', bytes: '/etc', unixMode: UNIX_SYMLINK }])).entries[0].symlink, true);
  // Zip64, from the numbers in the end record.
  const zip64 = writeZip([{ name: 'a', bytes: 'x' }]);
  new DataView(zip64.buffer).setUint16(zip64.length - 12, 0xffff, true);
  assert.deepEqual(readZip(zip64).problems.map((item) => item.code), ['zip64']);
  // Each shorter file and each file with one changed byte gives an answer.
  const good = makeBundle(PAGE, { method: 'deflate' }).bytes;
  for (let length = 0; length < good.length; length += 7) assert.ok(readBundle(good.subarray(0, length)).problems.length > 0);
  for (let at = 0; at < good.length; at += 3) {
    const changed = good.slice();
    changed[at] ^= 0xff;
    assert.doesNotThrow(() => readBundle(changed, { limits, kinds: ALL_KINDS, validate: validityProblems }), `byte ${at}`);
  }
});

test('limitsFromHome takes the limits of the home metadata', () => {
  assert.deepEqual(limitsFromHome({ max_files: 3, max_file_bytes: 4, max_artifact_bytes: 5 }), { ...DEFAULT_LIMITS, maxFiles: 3, maxFileBytes: 4, maxArtifactBytes: 5 });
  assert.deepEqual(limitsFromHome(), { ...DEFAULT_LIMITS });
  const bundle = makeBundle(PAGE).bytes;
  assert.deepEqual(codes(readBundle(bundle, { limits: { maxFiles: 1 } })), ['too-many-files']);
  assert.deepEqual(codes(readBundle(bundle, { limits: { maxArtifactBytes: 10 } })), ['artifact-too-large']);
  assert.deepEqual(codes(readBundle(bundle, { limits: { maxJsonBytes: 10 } })), ['json-too-large']);
  assert.deepEqual(codes(readBundle(makeBundle(PAGE, { previous: [{ files: PAGE.files }] }).bytes, { limits: { maxVersions: 1 } })), ['too-many-versions']);
});

test('a bundle of each valid fixture is correct, and a bundle of each invalid one has the rule', () => {
  for (const item of allCases()) {
    const bundle = makeBundle(item);
    const result = readBundle(bundle.bytes, { kinds: ALL_KINDS, validate: validityProblems });
    if (item.expect === 'valid') {
      assert.deepEqual(result.problems, [], item.name);
      assert.equal(result.ok, true);
      assert.deepEqual(result.files.map((file) => [file.path, sha256Hex(file.bytes)]), item.files.map((file) => [file.path, sha256Hex(file.bytes)]));
    } else {
      assert.equal(result.ok, false, item.name);
      assert.ok(result.problems.some((problem) => problem.validity === item.expect), item.name);
    }
  }
});

test('manifest.json and history.json of a correct bundle agree with the published schemas', (t) => {
  const own = new URL('../schemas/', import.meta.url);
  const folder = existsSync(new URL('descriptor.schema.json', own)) ? own : new URL('../../docs/schemas/0.2/', import.meta.url);
  if (!existsSync(new URL('descriptor.schema.json', folder))) return t.skip('The schemas are not in this copy of the suite.');
  const ajv = new Ajv2020({ strict: false, formats: { 'date-time': /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/ } });
  const load = (name) => JSON.parse(readFileSync(new URL(name, folder), 'utf8'));
  const descriptor = ajv.compile(load('descriptor.schema.json'));
  const history = ajv.compile(load('history.schema.json'));
  const sources = [...allCases(), { ...PAGE, capabilities: ['model'] }];
  for (const source of sources) {
    const parts = bundleParts(source, { previous: [{ files: PAGE.files, title: 'An old title', entry: 'index.html' }] });
    assert.ok(descriptor(parts.manifest), `${source.name}: ${ajv.errorsText(descriptor.errors)}`);
    assert.ok(history(parts.history), `${source.name}: ${ajv.errorsText(history.errors)}`);
  }
});

test('bundleParts makes a history from which the descriptor can be made', () => {
  const parts = bundleParts({ ...PAGE, capabilities: ['storage'] }, {
    previous: [{ files: [{ path: 'old.html', bytes: 'x' }], title: 'Old', entry: 'old.html' }, { files: PAGE.files, omitFiles: true }],
  });
  const [one, two, three] = parts.history.versions;
  assert.deepEqual([one.version, two.version, three.version], ['v1', 'v2', 'v3']);
  assert.deepEqual([one.parent, two.parent, three.parent], [null, 'v1', 'v2']);
  assert.deepEqual([one.title, one.entry], ['Old', 'old.html']);
  assert.deepEqual([two.title, two.entry], ['A page', 'index.html']);
  assert.deepEqual(two.changed.sort(), ['a/b.txt', 'index.html', 'old.html']);
  assert.deepEqual(three.changed, []);
  assert.ok(!('title' in three) && !('entry' in three));
  assert.equal(three.created, parts.manifest.updated);
  assert.deepEqual(Object.keys(parts.versions), ['v1'], 'v2 has a record but no files');
  assert.equal(parts.manifest.spec, '0.2');
  assert.deepEqual(readAs(writeBundle(parts)).problems, []);
});

test('readBundle finds each fault of the manifest and of the history', () => {
  const check = (change, expected, options = {}) => {
    const parts = bundleParts({ ...PAGE, files: [...PAGE.files, { path: 'CONTEXT.md', bytes: '# Purpose\n' }] }, { previous: [{ files: PAGE.files, message: 'One' }] });
    const changed = change(parts) ?? parts;
    const result = readBundle(writeBundle(changed), options);
    assert.deepEqual(codes(result), expected);
    for (const problem of result.problems) {
      assert.ok(BUNDLE_RULES[problem.code], `the code "${problem.code}" has a rule`);
      assert.ok(problem.rule.length > 10 && problem.message.length > 10 && problem.design !== '');
    }
  };
  check(() => {}, []);
  check((p) => { p.manifest.access = { role: 'owner', export: true }; }, ['manifest-has-access']);
  check((p) => { p.manifest.renders = []; }, ['manifest-has-access']);
  check((p) => { delete p.manifest.spec; }, ['manifest-field']);
  check((p) => { delete p.manifest.context; }, ['manifest-context']);
  check((p) => { p.manifest.files[0].type = 'text/plain'; }, ['type-mismatch']);
  check((p) => { p.manifest.entry = 'other.html'; }, ['entry-not-in-files', 'history-state']);
  check((p) => { p.manifest.title = 'A different title'; }, ['history-state']);
  check((p) => { p.manifest.capabilities = ['model']; }, ['history-state']);
  check((p) => { p.manifest.updated = '2026-12-02T00:00:00Z'; }, ['history-updated']);
  check((p) => { p.manifest = '[]'; }, ['manifest-not-json']);
  check((p) => { p.history = '{'; }, ['history-not-json']);
  check((p) => { p.history.versions = []; }, ['history-field', 'version-not-in-history']);
  check((p) => { p.history.id = 'https://other.example/a/1'; }, ['history-field']);
  check((p) => { delete p.history.versions[0].title; }, ['history-state']);
  check((p) => { delete p.history.versions[1].changed; }, ['history-field']);
  check((p) => { delete p.history.versions[1].author; }, ['history-field']);
  check((p) => { p.history.versions[1].message = 'Two\nlines'; }, ['bad-text']);
  check((p) => { p.history.versions[1].parent = null; }, ['history-not-one-line']);
  check((p) => { p.history.versions[0] = null; }, ['bad-version-id', 'history-not-one-line', 'version-not-in-history']);
  check((p) => { p.history.versions[1].version = 'V1'; p.manifest.version = 'V1'; }, ['history-not-one-line']);
  check((p) => { p.versions.v2 = p.versions.v1; }, ['version-folder-for-current']);
  check((p) => { p.manifest.kind = 'sheet'; }, ['format-not-listed'], { kinds: { page: ['text/html'], sheet: ['text/csv'] } });
  check((p) => { p.manifest.kind = 'com.example/motion'; }, ['kind-not-listed'], { kinds: ALL_KINDS_WITHOUT_CUSTOM });
  check((p) => { p.manifest.kind = 'com.example/motion'; p.manifest.base = 'page'; }, [], { kinds: ALL_KINDS_WITHOUT_CUSTOM });
});

const ALL_KINDS_WITHOUT_CUSTOM = Object.fromEntries(Object.entries(ALL_KINDS).filter(([kind]) => !kind.includes('/')));

test('each bundle for the import tests has the fault that it names, and readBundle finds no other cause', () => {
  // Problems that come with the named one, because one fault breaks more than one rule.
  const together = {
    'path-control-character': ['file-missing'], 'path-direction-character': ['file-missing'], 'path-too-long': ['file-missing'],
    'duplicate-name': ['hash-mismatch', 'size-mismatch'], 'history-unknown-spec': ['history-field'],
    'too-many-bytes': ['type-mismatch'], // the reader of this test does not get the last file, so it does not see its media type
    // The checker of section 5.1 gives K-ENTRY-2 when the home does not list the kind or the format.
    'kind-not-listed': ['invalid-file'], 'base-not-listed': ['invalid-file'], 'format-not-permitted': ['invalid-file'],
  };
  for (const variant of Object.keys(HOSTILE_BUNDLES)) {
    const made = hostileBundle(variant, null, optionsFor(variant));
    const result = readAs(made.bytes);
    const found = codes(result);
    if (made.problem === null) assert.deepEqual(result.problems, [], variant);
    else {
      assert.ok(found.includes(made.problem), `${variant}: ${made.problem} is in ${found}`);
      assert.deepEqual(found.filter((code) => code !== made.problem && !(together[variant] ?? []).includes(code)), [], variant);
    }
    assert.equal(made.variant, variant);
    assert.ok(made.what.endsWith('.') && !made.what.includes('\n'), variant);
    if (made.expect === 'valid') assert.ok(made.problem === null || made.may_reject, variant);
    else assert.ok(['invalid_request', 'too_large', 'unsupported'].includes(made.expect.code), variant);
    assert.deepEqual(hostileBundle(variant, null, optionsFor(variant)).bytes, made.bytes, `${variant} gives the same bytes two times`);
  }
});

test('the bundles for the import tests hold what the description says', () => {
  const names = (variant) => readZip(hostileBundle(variant, null, optionsFor(variant)).bytes).entries.map((entry) => entry.name);
  assert.ok(names('path-traversal').includes('files/../../escape.txt'));
  assert.ok(names('path-traversal-in-version').includes('versions/v1/../../../escape.txt'));
  assert.ok(names('absolute-path').includes('/tmp/escape.txt'));
  assert.ok(names('backslash-path').includes('files/..\\..\\escape.txt'));
  assert.ok(names('path-control-character').includes('files/bell\u0007.txt'));
  const long = names('path-too-long').map((name) => name.slice('files/'.length)).find((name) => name.startsWith('aaa'));
  assert.equal(bytesOf(long).length, 256);
  assert.equal(names('duplicate-name').filter((name) => name === 'files/index.html').length, 2);
  assert.equal(names('duplicate-manifest').filter((name) => name === 'manifest.json').length, 2);
  assert.deepEqual(names('folder-entries').filter((name) => name.endsWith('/')), ['files/', 'files/assets/', 'versions/', 'versions/v1/']);
  const unicode = names('case-collision-unicode').slice(-2);
  assert.notEqual(unicode[0], unicode[1]);
  assert.equal(unicode[0].toLowerCase(), unicode[1].toLowerCase());
  const zip = readZip(hostileBundle('symlink-entry').bytes);
  assert.deepEqual(zip.entries.filter((entry) => entry.symlink).map((entry) => entry.name), ['files/link.txt']);

  const full = hostileBundle('history-in-full');
  assert.deepEqual(full.history.versions.map((record) => record.version), ['v1', 'v2', 'v3']);
  assert.ok(names('history-in-full').includes('versions/v1/index.html'));
  assert.ok(!names('history-in-full').some((name) => name.startsWith('versions/v2/')));

  const big = hostileBundle('oversize-hidden', null, { bytes: 20 * MiB });
  assert.ok(big.bytes.length < 64 * 1024, 'the bundle is small');
  const zeros = readZip(big.bytes, { maxFileBytes: 32 * MiB }).entries.find((entry) => entry.name === 'files/zeros.bin');
  assert.equal(zeros.declaredSize, 16);
  assert.ok(zeros.bytes.length >= 20 * MiB);
  const listed = big.manifest.files.find((file) => file.path === 'zeros.bin');
  assert.deepEqual([listed.size, listed.sha256], [zeros.bytes.length, sha256Hex(zeros.bytes)], 'manifest.json tells the true size, so only the limit is broken');
  assert.equal(hostileBundle('too-many-files', null, { count: 60 }).manifest.files.length, 60);

  assert.deepEqual(hostileBundle('unknown-capability').manifest.capabilities.length, 3);
  const custom = hostileBundle('custom-kind-with-base');
  assert.deepEqual([custom.manifest.kind, custom.manifest.base, custom.home_lists], ['example.invalid/not-a-kind', 'page', 'page']);
  assert.equal(hostileBundle('kind-not-listed').home_lists, null);
  assert.equal(hostileBundle('kind-not-listed').manifest.base, undefined);
  assert.equal(hostileBundle('format-not-permitted').home_lists, 'document');
});

test('hostileBundle takes a source, and refuses a call that cannot make the bundle', () => {
  const sheet = buildFixture('sheet/valid/basic');
  for (const variant of Object.keys(HOSTILE_BUNDLES)) {
    if (variant === 'invalid-file') continue;
    const made = hostileBundle(variant, sheet, optionsFor(variant));
    const found = codes(readAs(made.bytes));
    if (made.problem) assert.ok(found.includes(made.problem), `${variant}: ${found}`);
    else assert.deepEqual(found.filter((code) => !(variant === 'history-in-full' && code === 'invalid-file')), [], variant);
  }
  const full = hostileBundle('history-in-full', { ...sheet, changed: 'item,cost\r\nglue,7\r\n' });
  assert.equal(new TextDecoder().decode(readAs(full.bytes).versions.v1[0].bytes), 'item,cost\r\nglue,7\r\n', 'v1 has a correct file of the kind');
  const invalid = hostileBundle('invalid-file', buildFixture('image/invalid/K-TEXT-1-svg-utf16'));
  assert.deepEqual(invalid.expect, { code: 'invalid_request', rule: 'K-TEXT-1', also_rules: ['K-IMAGE-1'] });
  assert.equal(invalid.home_lists, 'image');
  assert.equal(hostileBundle('invalid-file').expect.rule, 'K-SHEET-1');
  assert.throws(() => hostileBundle('invalid-file', sheet), /rule identifier/);
  assert.throws(() => hostileBundle('no-such-variant'), /is not a bundle variant/);
  assert.throws(() => hostileBundle('oversize-hidden'), /options\.bytes/);
  assert.throws(() => hostileBundle('too-many-files'), /options\.count/);
  assert.throws(() => hostileBundle('too-many-files-in-version'), /options\.count/);
  assert.throws(() => hostileBundle('oversize-hidden-in-version'), /options\.bytes/);
  assert.throws(() => hostileBundle('too-many-bytes'), /options\.total/);
});
