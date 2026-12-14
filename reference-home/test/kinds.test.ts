// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The kind registry and the closed list of validity checks. The checks on a
// deck and on an Office file belong to other modules; these tests pass fakes
// for them, so they test only which check runs, on which file and in which
// sequence.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_KINDS, STANDARD_KINDS, checkKind, defaultEntry, entryTypeListed, isCustomKind, isKindName, kindWarnings, listedAs, rendersFor, rulesKind,
} from '../src/kinds.ts';
import type { KindChecks, KindFailure, KindFiles, KindInput, KindsMap } from '../src/kinds.ts';
import { mediaTypeOf } from '../src/media.ts';
import { isPlainText } from '../src/paths.ts';
import { makeDocx, makePptx, makeXlsx } from './support/ooxml.ts';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const VEGA_LITE = 'application/vnd.vegalite+json';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const NOT_UTF8 = new Uint8Array([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x80]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = text('GIF89a\u0001\u0000');
const WEBP = text('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ');
const AVIF = text('\u0000\u0000\u0000\u0018ftypavif\u0000\u0000\u0000\u0000avifmif1');
const SVG = text('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>');
const VL = text('{"$schema":"https://vega.github.io/schema/vega-lite/v6.json","mark":"bar"}');
const PAGE = text('<!doctype html><title>t</title><p>hello</p>');
const DECK = text('<!doctype html><body><section id="a">one</section><section id="b">two</section></body>');
/** The fakes read the content of an Office file as text: "ok", or the identifier of the rule to fail. */
const OFFICE_OK = text('ok');

type FileMap = Record<string, Uint8Array | string>;

function filesOf(map: FileMap): KindFiles {
  const all = new Map(Object.entries(map).map(([path, content]) => [path, typeof content === 'string' ? text(content) : content]));
  return {
    paths: () => [...all.keys()],
    bytes: path => all.get(path) ?? null,
    type: path => {
      const bytes = all.get(path);
      return bytes ? mediaTypeOf(path, bytes) : null;
    },
  };
}

const LIMITS = { maxUnpackedBytes: 1000, maxEntries: 10 };

function input(kind: string, entry: string, map: FileMap, more: Partial<KindInput> = {}): KindInput {
  return { kind, entry, files: filesOf(map), kinds: DEFAULT_KINDS, limits: LIMITS, ...more };
}

interface Calls { deck: string[]; ooxml: { format: string; content: string; limits: unknown }[]; outside: string[]; custom: string[] }

function fakes(more: Partial<KindChecks> = {}): { checks: Partial<KindChecks>; calls: Calls } {
  const calls: Calls = { deck: [], ooxml: [], outside: [], custom: [] };
  const checks: Partial<KindChecks> = {
    checkDeck(html) {
      calls.deck.push(html);
      if (html.includes('NO-SECTION')) return { rule: 'K-SLIDES-1', message: 'The body has no section element. Add one section for each slide.' };
      if (html.includes('SAME-ID')) return { rule: 'K-SLIDES-2', message: 'Two section elements have the id "a". Give each section its own id.' };
      return null;
    },
    checkOoxml(format, bytes, limits) {
      const content = new TextDecoder().decode(bytes);
      calls.ooxml.push({ format, content, limits });
      const rule = /K-OOXML-[1-4]/.exec(content)?.[0] as 'K-OOXML-1' | 'K-OOXML-2' | 'K-OOXML-3' | 'K-OOXML-4' | undefined;
      return rule ? { rule, message: `The package breaks ${rule}. Save the file again without that part.` } : null;
    },
    outsideReferences(html) {
      calls.outside.push(html);
      return [...html.matchAll(/https?:\/\/[^"' >]+/g)].map(match => match[0]);
    },
    // What a page names and does not have has tests of its own.
    missingReferences: () => [],
    customCheck(given) {
      calls.custom.push(given.kind);
      return null;
    },
    ...more,
  };
  return { checks, calls };
}

function run(given: KindInput, more: Partial<KindChecks> = {}): Promise<KindFailure | null> {
  return checkKind(given, fakes(more).checks);
}

function assertFails(failure: KindFailure | null, rule: string, words?: RegExp): asserts failure is KindFailure {
  assert.ok(failure, `expected ${rule}, and the artifact passed`);
  assert.equal(failure.rule, rule, failure.message);
  assert.ok(isPlainText(failure.message), `plain text: ${JSON.stringify(failure.message)}`);
  assert.ok(failure.message.length > 30 && failure.message.length < 900, `length ${failure.message.length}`);
  if (words) assert.match(failure.message, words);
}

/** A home that lists each format of the specification, and one custom kind. */
const ALL_KINDS: KindsMap = {
  page: ['text/html'],
  document: ['text/markdown', DOCX],
  slides: ['text/html', PPTX],
  sheet: ['text/csv', XLSX],
  diagram: ['application/vnd.mermaid', VEGA_LITE],
  image: ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'],
  code: ['text/*'],
  file: ['application/pdf', 'video/mp4', 'application/zip'],
  'com.example/whiteboard': ['application/json'],
  'com.example/motion': ['text/html'],
};

// ---- the registry -------------------------------------------------------------------------------------------------

test('the standard kinds and the default table of this home', () => {
  assert.deepEqual([...STANDARD_KINDS], ['page', 'document', 'slides', 'sheet', 'diagram', 'image', 'code', 'file']);
  assert.deepEqual(DEFAULT_KINDS, {
    page: ['text/html'],
    document: ['text/markdown', DOCX],
    slides: ['text/html', PPTX],
    sheet: ['text/csv', XLSX],
    diagram: ['application/vnd.mermaid'],
    image: ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'],
    code: ['text/*'],
    file: ['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/ogg', 'video/mp4', 'video/webm', 'video/quicktime', 'application/zip'],
  });
  assert.deepEqual(Object.keys(DEFAULT_KINDS), [...STANDARD_KINDS]);
  // Every caller shares the default: a change to it must fail, not leak into the next request.
  assert.throws(() => { DEFAULT_KINDS['page']?.push('text/plain'); }, TypeError);
  assert.throws(() => { DEFAULT_KINDS['extra'] = []; }, TypeError);
});

test('isKindName and isCustomKind: the two patterns of the specification', () => {
  for (const kind of ['page', 'document', 'file', 'a', 'whiteboard', 'my-kind', 'x9', 'a-']) {
    assert.equal(isKindName(kind), true, kind);
    assert.equal(isCustomKind(kind), false, kind);
  }
  for (const kind of ['com.example/whiteboard', 'org.example.tools/motion-design', 'io.x-y.z9/a1', '9.9/a', 'co.uk/x']) {
    assert.equal(isKindName(kind), true, kind);
    assert.equal(isCustomKind(kind), true, kind);
  }
  for (const kind of ['', 'Page', 'PAGE', '9page', '-page', 'my_kind', 'my kind', 'page ', ' page', 'page\n', 'com.example/', 'com.example/Board', 'com.example/9a',
    'example/board', 'com.example/a/b', 'com..example/a', '.com.example/a', 'com.example./a', 'Com.example/a', '/a', 'com.example', 'com.example/a b',
    'com.example/a\n', 'café', 'com.exämple/a', 'constructor/a', '__proto__']) {
    assert.equal(isKindName(kind), false, JSON.stringify(kind));
    assert.equal(isCustomKind(kind), false, JSON.stringify(kind));
  }
  // A long hostile name is answered at once.
  const started = performance.now();
  assert.equal(isKindName(`${'a.'.repeat(200_000)}/`), false);
  assert.equal(isKindName(`${'a'.repeat(400_000)}!`), false);
  assert.ok(performance.now() - started < 1000);
});

test('entryTypeListed: exact types, and text/* for code and for a custom kind', () => {
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'page', 'text/html'), true);
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'page', 'text/markdown'), false);
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'document', DOCX), true);
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'diagram', VEGA_LITE), false, 'this home does not list Vega-Lite');
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'file', 'application/pdf'), false, 'this home does not list PDF');
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'file', 'video/mp4'), true);
  for (const type of ['text/plain', 'text/javascript', 'text/html', 'text/css', 'application/json', 'application/yaml', 'application/xml',
    'application/x-ipynb+json', 'application/vnd.mermaid', 'image/svg+xml']) {
    assert.equal(entryTypeListed(DEFAULT_KINDS, 'code', type), true, type);
  }
  // For `code` the item is not a pattern for the media type. The type comes from the file name, and text in a
  // file with the name of a picture is a valid entry, so the list includes each type. K-TEXT-1 reads the bytes.
  for (const type of ['image/png', 'application/octet-stream', 'application/zip', 'application/pdf', DOCX, 'font/woff2', 'video/mp4']) {
    assert.equal(entryTypeListed(DEFAULT_KINDS, 'code', type), true, type);
  }
  // Only the item text/* has that meaning. A home that does not list `code`, or lists it with no item, accepts nothing for it.
  assert.equal(entryTypeListed({ code: ['text/plain'] }, 'code', 'image/png'), false);
  assert.equal(entryTypeListed({ code: ['text/plain'] }, 'code', 'text/plain'), true);
  assert.equal(entryTypeListed({ code: [] }, 'code', 'text/plain'), false);
  assert.equal(entryTypeListed({ page: ['text/html'] }, 'code', 'text/plain'), false);
  // text/* has a meaning only as an item of a list. Other items are compared as they are.
  assert.equal(entryTypeListed({ image: ['image/*'] }, 'image', 'image/png'), false);
  assert.equal(entryTypeListed({ image: ['*/*'] }, 'image', 'image/png'), false);
  // A custom kind with the base "code" can list the item too, and there it means the same.
  for (const type of ['text/csv', 'application/json', 'image/png', 'application/octet-stream']) {
    assert.equal(entryTypeListed({ 'com.example/script': ['text/*'] }, 'com.example/script', type), true, type);
  }
  // A map that is not what the type says (a configuration that was not checked) gives false, not a throw.
  assert.equal(entryTypeListed({ page: 'text/html' } as unknown as KindsMap, 'page', 'text/html'), false);
  assert.equal(entryTypeListed(Object.create({ page: ['text/html'] }) as KindsMap, 'page', 'text/html'), false, 'a key from the prototype is not a kind of the home');
  // A kind the home does not list, and names that every object has.
  assert.equal(entryTypeListed(DEFAULT_KINDS, 'whiteboard', 'text/html'), false);
  assert.equal(entryTypeListed({ page: ['text/html'] }, 'slides', 'text/html'), false);
  for (const kind of ['constructor', 'toString', '__proto__', 'hasOwnProperty', '']) {
    assert.equal(entryTypeListed(DEFAULT_KINDS, kind, 'text/html'), false, kind);
  }
});

test('defaultEntry: index.html for a page, for slides and for a custom kind with one of these as its base', () => {
  for (const [kind, base] of [['page'], ['slides'], ['com.example/motion', 'page'], ['com.example/talk', 'slides']] as const) assert.equal(defaultEntry(kind, base), 'index.html', kind);
  for (const [kind, base] of [['document'], ['sheet'], ['diagram'], ['image'], ['code'], ['file'], ['com.example/whiteboard'], ['com.example/note', 'document'], ['document', 'page'], ['']] as const) {
    assert.equal(defaultEntry(kind, base), null, kind);
  }
});

test('rulesKind and listedAs: which rules apply, and under which kind the home takes an artifact', () => {
  assert.equal(rulesKind('page'), 'page');
  assert.equal(rulesKind('page', 'slides'), 'page', 'base has no meaning for a standard kind');
  assert.equal(rulesKind('com.example/motion', 'page'), 'page');
  assert.equal(rulesKind('com.example/whiteboard'), null);
  assert.equal(rulesKind('com.example/x', 'com.example/y'), null);
  assert.equal(rulesKind('com.example/x', 'whiteboard'), null);
  assert.equal(rulesKind('whiteboard', 'page'), null, 'not a standard kind and not a custom kind');

  assert.equal(listedAs(ALL_KINDS, 'page'), 'page');
  assert.equal(listedAs(ALL_KINDS, 'com.example/whiteboard'), 'com.example/whiteboard');
  assert.equal(listedAs(ALL_KINDS, 'com.example/motion', 'page'), 'com.example/motion');
  assert.equal(listedAs(DEFAULT_KINDS, 'com.example/motion', 'page'), 'page', 'not listed, with base: taken as the base kind');
  assert.equal(listedAs(DEFAULT_KINDS, 'com.example/whiteboard'), null, 'not listed, no base: unsupported');
  assert.equal(listedAs({ document: ['text/markdown'] }, 'com.example/motion', 'page'), null, 'the base kind is not listed');
  assert.equal(listedAs({ document: ['text/markdown'] }, 'page'), null);
  assert.equal(listedAs(DEFAULT_KINDS, 'constructor'), null);
  assert.equal(listedAs(DEFAULT_KINDS, 'com.example/x', 'constructor'), null);
});

test('rendersFor: Markdown for the three Office formats, nothing for the rest', async () => {
  assert.deepEqual(rendersFor('document', DOCX), ['text/markdown']);
  assert.deepEqual(rendersFor('sheet', XLSX), ['text/markdown']);
  assert.deepEqual(rendersFor('slides', PPTX), ['text/markdown']);
  assert.deepEqual(rendersFor('com.example/report', DOCX), ['text/markdown']);
  for (const [kind, type] of [['page', 'text/html'], ['slides', 'text/html'], ['document', 'text/markdown'], ['sheet', 'text/csv'], ['image', 'image/png'],
    ['image', 'image/svg+xml'], ['diagram', 'application/vnd.mermaid'], ['code', 'text/plain'], ['file', 'video/mp4'], ['file', 'application/pdf'],
    ['file', 'application/zip'], ['document', 'constructor'], ['document', '']] as const) {
    assert.deepEqual(rendersFor(kind, type), [], `${kind} ${type}`);
  }
  assert.ok(!STANDARD_KINDS.some(kind => rendersFor(kind, 'text/html').includes('image/png')));
});

// ---- artifacts that pass ------------------------------------------------------------------------------------------

const PASSING: [name: string, kind: string, entry: string, files: FileMap][] = [
  ['page', 'page', 'index.html', { 'index.html': PAGE, 'app.js': 'x()', 'data/a.json': '{}' }],
  ['document, Markdown', 'document', 'notes.md', { 'notes.md': '# Title\n', 'img/a.png': PNG }],
  ['document, Markdown in a folder', 'document', 'docs/Read Me.MD', { 'docs/Read Me.MD': 'text' }],
  ['document, .docx', 'document', 'report.docx', { 'report.docx': OFFICE_OK }],
  ['slides, deck form', 'slides', 'index.html', { 'index.html': DECK, 'a.css': 'p{}' }],
  ['slides, .pptx', 'slides', 'talk/deck.pptx', { 'talk/deck.pptx': OFFICE_OK }],
  ['sheet, CSV', 'sheet', 'costs.csv', { 'costs.csv': 'item,cost\n"Tea, green",4\n' }],
  ['sheet, .xlsx', 'sheet', 'costs.xlsx', { 'costs.xlsx': OFFICE_OK }],
  ['diagram, Mermaid', 'diagram', 'flow.mmd', { 'flow.mmd': 'graph TD; A-->B;' }],
  ['diagram, .mermaid', 'diagram', 'flow.mermaid', { 'flow.mermaid': 'graph TD; A-->B;' }],
  ['diagram, Vega-Lite', 'diagram', 'chart.vl.json', { 'chart.vl.json': VL, 'data.csv': 'a\n1\n' }],
  ['image, SVG', 'image', 'logo.svg', { 'logo.svg': SVG }],
  ['image, PNG', 'image', 'logo.png', { 'logo.png': PNG }],
  ['image, .jpg', 'image', 'photo.jpg', { 'photo.jpg': JPEG }],
  ['image, .jpeg', 'image', 'photo.JPEG', { 'photo.JPEG': JPEG }],
  ['image, WebP', 'image', 'photo.webp', { 'photo.webp': WEBP }],
  ['image, GIF', 'image', 'photo.gif', { 'photo.gif': GIF }],
  ['image, AVIF', 'image', 'photo.avif', { 'photo.avif': AVIF }],
  ['code, a known ending', 'code', 'src/main.py', { 'src/main.py': 'print(1)\n', 'README.md': 'x' }],
  ['code, an ending that is not in the table', 'code', 'main.zig', { 'main.zig': 'const a = 1;' }],
  ['code, no ending', 'code', 'Makefile', { Makefile: 'all:\n' }],
  ['code, JSON', 'code', 'package.json', { 'package.json': '{}' }],
  ['code, YAML', 'code', 'config.yml', { 'config.yml': 'a: 1\n' }],
  ['code, HTML source', 'code', 'snippet.html', { 'snippet.html': '<p>' }],
  ['code, an empty file', 'code', 'empty.txt', { 'empty.txt': '' }],
  ['file, PDF', 'file', 'paper.pdf', { 'paper.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff]) }],
  ['file, video', 'file', 'clip.mp4', { 'clip.mp4': new Uint8Array([0, 0, 0, 0x18, 0xff]) }],
  ['file, archive', 'file', 'all.zip', { 'all.zip': new Uint8Array([0x50, 0x4b, 3, 4]) }],
  ['custom kind without base', 'com.example/whiteboard', 'board.json', { 'board.json': '{"shapes":[]}' }],
];

for (const [name, kind, entry, map] of PASSING) {
  test(`passes: ${name}`, async () => {
    assert.equal(await run(input(kind, entry, map, { kinds: ALL_KINDS })), null);
  });
}

test('passes: each format that this home lists by default', async () => {
  const files: FileMap = {
    'index.html': PAGE, 'notes.md': '# a', 'report.docx': OFFICE_OK, 'deck.pptx': OFFICE_OK, 'costs.csv': 'a,b\n1,2\n', 'costs.xlsx': OFFICE_OK,
    'flow.mmd': 'graph TD;', 'a.svg': SVG, 'a.png': PNG, 'a.jpg': JPEG, 'a.webp': WEBP, 'a.gif': GIF, 'a.avif': AVIF, 'main.rs': 'fn main() {}',
    'a.mp3': NOT_UTF8, 'a.wav': NOT_UTF8, 'a.m4a': NOT_UTF8, 'a.ogg': NOT_UTF8, 'a.mp4': NOT_UTF8, 'a.webm': NOT_UTF8, 'a.mov': NOT_UTF8, 'a.zip': NOT_UTF8,
  };
  const entries: [string, string][] = [
    ['page', 'index.html'], ['document', 'notes.md'], ['document', 'report.docx'], ['slides', 'deck.pptx'], ['sheet', 'costs.csv'], ['sheet', 'costs.xlsx'],
    ['diagram', 'flow.mmd'], ['image', 'a.svg'], ['image', 'a.png'], ['image', 'a.jpg'], ['image', 'a.webp'], ['image', 'a.gif'], ['image', 'a.avif'],
    ['code', 'main.rs'], ['file', 'a.mp3'], ['file', 'a.wav'], ['file', 'a.m4a'], ['file', 'a.ogg'], ['file', 'a.mp4'], ['file', 'a.webm'], ['file', 'a.mov'],
    ['file', 'a.zip'],
  ];
  for (const [kind, entry] of entries) assert.equal(await run(input(kind, entry, files)), null, `${kind} ${entry}`);
  // The deck form too. The files above have a page at index.html, and the fake deck check accepts it.
  assert.equal(await run(input('slides', 'index.html', files)), null);
});

test('the checks of this module need no fake: an artifact with no deck and no Office file', async () => {
  assert.equal(await checkKind(input('page', 'index.html', { 'index.html': PAGE })), null);
  assert.equal(await checkKind(input('sheet', 'a.csv', { 'a.csv': 'a,b\n1,2\n' })), null);
  assertFails(await checkKind(input('sheet', 'a.csv', { 'a.csv': 'a,b\n1\n' })), 'K-SHEET-1');
  assert.deepEqual(await kindWarnings(input('document', 'a.md', { 'a.md': 'see https://example.com/' })), []);
});

// ---- K-ENTRY-1 ----------------------------------------------------------------------------------------------------

test('K-ENTRY-1: the entry file is not there, for each kind', async () => {
  const cases: [string, string][] = [
    ['page', 'index.html'], ['document', 'notes.md'], ['slides', 'index.html'], ['sheet', 'a.csv'], ['diagram', 'a.mmd'], ['image', 'a.svg'], ['code', 'a.py'],
    ['file', 'a.mp4'], ['com.example/whiteboard', 'board.json'], ['com.example/unknown', 'x.bin'],
  ];
  for (const [kind, entry] of cases) {
    const failure = await run(input(kind, entry, { 'other.txt': 'x' }, { kinds: ALL_KINDS }));
    assertFails(failure, 'K-ENTRY-1', /is not in the artifact/);
    assert.equal(failure.path, entry);
    assert.match(failure.message, /"other\.txt"/, 'the message names what the artifact has');
  }
  assertFails(await run(input('page', 'index.html', {})), 'K-ENTRY-1');
  // The path is compared exactly: case counts.
  assertFails(await run(input('page', 'index.html', { 'Index.html': PAGE })), 'K-ENTRY-1');
  // Many files: the message names a few of them.
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}.txt`, 'x']));
  assertFails(await run(input('document', 'gone.md', many)), 'K-ENTRY-1', /and more/);
});

// ---- K-ENTRY-2 ----------------------------------------------------------------------------------------------------

test('K-ENTRY-2: a media type that the kind does not permit', async () => {
  const cases: [kind: string, entry: string, content: Uint8Array | string, words: RegExp][] = [
    ['page', 'notes.md', '# a', /text\/markdown.*the kind "page" does not permit/],
    ['page', 'index.htmlx', PAGE, /text\/plain/],
    ['document', 'notes.txt', 'a', /\.md file or a \.docx file/],
    ['document', 'index.html', PAGE, /the kind "document" does not permit/],
    ['document', 'deck.pptx', OFFICE_OK, /the kind "document" does not permit/],
    ['slides', 'deck.md', '# a', /deck form or a \.pptx file/],
    ['slides', 'deck.docx', OFFICE_OK, /does not permit/],
    ['sheet', 'data.tsv', 'a\tb', /text\/tab-separated-values.*\.csv file or an \.xlsx file/],
    ['sheet', 'data.json', '[]', /does not permit/],
    ['diagram', 'chart.json', VL, /application\/json.*\.vl\.json/],
    ['diagram', 'flow.txt', 'graph TD;', /does not permit/],
    ['diagram', 'flow.svg', SVG, /does not permit/],
    ['image', 'logo.ico', PNG, /image\/x-icon/],
    ['image', 'logo.pdf', PNG, /does not permit/],
    ['image', 'logo', PNG, /application\/octet-stream/],
  ];
  for (const [kind, entry, content, words] of cases) {
    const failure = await run(input(kind, entry, { [entry]: content }, { kinds: ALL_KINDS }));
    assertFails(failure, 'K-ENTRY-2', words);
    assert.equal(failure.path, entry);
  }
});

test('K-ENTRY-2: a format of the kind that the home does not list', async () => {
  // This home by default: no Vega-Lite.
  assertFails(await run(input('diagram', 'chart.vl.json', { 'chart.vl.json': VL })), 'K-ENTRY-2', /does not accept that format for the kind "diagram". It accepts: application\/vnd\.mermaid\./);
  // A home that lists only the base formats.
  const base: KindsMap = { document: ['text/markdown'], slides: ['text/html'], sheet: ['text/csv'], image: ['image/svg+xml', 'image/png'] };
  assert.equal(await run(input('document', 'a.md', { 'a.md': 'x' }, { kinds: base })), null);
  assertFails(await run(input('document', 'a.docx', { 'a.docx': OFFICE_OK }, { kinds: base })), 'K-ENTRY-2', /does not accept that format/);
  assertFails(await run(input('slides', 'a.pptx', { 'a.pptx': OFFICE_OK }, { kinds: base })), 'K-ENTRY-2');
  assertFails(await run(input('sheet', 'a.xlsx', { 'a.xlsx': OFFICE_OK }, { kinds: base })), 'K-ENTRY-2');
  assertFails(await run(input('image', 'a.avif', { 'a.avif': AVIF }, { kinds: base })), 'K-ENTRY-2', /image\/svg\+xml, image\/png/);
  assert.equal(await run(input('image', 'a.png', { 'a.png': PNG }, { kinds: base })), null);
  // A home cannot widen a kind: a type in its list that the kind does not permit is still refused.
  const wide: KindsMap = { page: ['text/html', 'text/markdown'] };
  assertFails(await run(input('page', 'a.md', { 'a.md': 'x' }, { kinds: wide })), 'K-ENTRY-2', /does not permit/);
});

test('K-ENTRY-2: a kind that the home does not list', async () => {
  const few: KindsMap = { page: ['text/html'], document: ['text/markdown'] };
  assertFails(await run(input('slides', 'index.html', { 'index.html': DECK }, { kinds: few })), 'K-ENTRY-2', /does not list the kind "slides".*page, document/);
  assertFails(await run(input('whiteboard', 'a.json', { 'a.json': '{}' })), 'K-ENTRY-2', /does not list the kind "whiteboard"/);
  assertFails(await run(input('com.example/whiteboard', 'a.json', { 'a.json': '{}' })), 'K-ENTRY-2', /does not list/);
  assertFails(await run(input('constructor', 'a.json', { 'a.json': '{}' })), 'K-ENTRY-2');
  // A hostile kind in the message stays plain and short.
  assertFails(await run(input(`x‮\n${'y'.repeat(5000)}`, 'a.json', { 'a.json': '{}' })), 'K-ENTRY-2');
});

test('K-ENTRY-2 does not refuse a code entry for its media type: any ending is permitted and listed', async () => {
  // The design: for `code` the entry is valid UTF-8, with any ending and any media type.
  const names = ['logo.png', 'archive.zip', 'paper.pdf', 'clip.mp4', 'font.woff2', 'lib.wasm', 'index.html', 'chart.vl.json', 'a.svg', 'data.bin', 'no-ending',
    '.gitignore', 'deep/er/Dockerfile', 'weird.name.with.many.dots', 'UPPER.PNG'];
  for (const entry of names) {
    for (const kinds of [DEFAULT_KINDS, ALL_KINDS, { code: ['text/*'] }]) {
      assert.equal(await run(input('code', entry, { [entry]: 'text in a file with any name' }, { kinds })), null, entry);
      assert.equal(await run(input('code', entry, { [entry]: '' }, { kinds })), null, `${entry}, empty`);
      // Bytes that are not text: the fault is K-TEXT-1, whatever the name says the file is.
      const failure = await run(input('code', entry, { [entry]: NOT_UTF8 }, { kinds }));
      assertFails(failure, 'K-TEXT-1', /is not valid UTF-8/);
      assert.equal(failure.path, entry);
    }
  }
  // A real picture as a code entry is not text.
  assertFails(await run(input('code', 'logo.png', { 'logo.png': PNG })), 'K-TEXT-1');
  // The stored type that the home gives has no effect on the answer for `code`.
  const typed: KindFiles = { paths: () => ['x'], bytes: () => text('x = 1'), type: () => 'application/octet-stream' };
  assert.equal(await run({ kind: 'code', entry: 'x', files: typed, kinds: DEFAULT_KINDS, limits: LIMITS }), null);
  // A custom kind that the home does not list, with the base `code`, is taken as `code`.
  assert.equal(await run(input('com.example/snippet', 'logo.png', { 'logo.png': 'text' }, { base: 'code' })), null);
  assertFails(await run(input('com.example/snippet', 'logo.png', { 'logo.png': NOT_UTF8 }, { base: 'code' })), 'K-TEXT-1');
  // A custom kind with the base `code` that the home lists has the list of the home for that kind.
  const kinds: KindsMap = { 'com.example/script': ['text/*'], 'com.example/config': ['application/json'] };
  assert.equal(await run(input('com.example/script', 'a.py', { 'a.py': 'x' }, { kinds, base: 'code' })), null);
  assert.equal(await run(input('com.example/script', 'main.zig', { 'main.zig': 'x' }, { kinds, base: 'code' })), null);
  assertFails(await run(input('com.example/script', 'main.zig', { 'main.zig': NOT_UTF8 }, { kinds, base: 'code' })), 'K-TEXT-1');
  // "text/*" in its list includes each media type, as it does for `code`: the name does not tell if a file is text.
  assert.equal(await run(input('com.example/script', 'logo.png', { 'logo.png': 'x' }, { kinds, base: 'code' })), null);
  assertFails(await run(input('com.example/script', 'logo.png', { 'logo.png': PNG }, { kinds, base: 'code' })), 'K-TEXT-1');
  assert.equal(await run(input('com.example/config', 'a.json', { 'a.json': '{' }, { kinds, base: 'code' })), null);
  assertFails(await run(input('com.example/config', 'a.yaml', { 'a.yaml': 'a: 1' }, { kinds, base: 'code' })), 'K-ENTRY-2');
  // A home that does not list `code` at all accepts no entry for it.
  assertFails(await run(input('code', 'a.py', { 'a.py': 'x' }, { kinds: { page: ['text/html'] } })), 'K-ENTRY-2', /does not list the kind "code"/);
});

test('a code entry with the name of an Office file: K-ENTRY-2 passes, K-TEXT-1 and the Office rules still apply', async () => {
  const { checks, calls } = fakes();
  // The fake Office check accepts the content "ok". The real one refuses text, because it is not a zip package.
  assert.equal(await checkKind(input('code', 'a.docx', { 'a.docx': OFFICE_OK }), checks), null);
  assert.deepEqual(calls.ooxml.map(call => call.format), ['docx']);
  assertFails(await run(input('code', 'a.docx', { 'a.docx': 'K-OOXML-1' })), 'K-OOXML-1');
  assertFails(await run(input('code', 'a.docx', { 'a.docx': NOT_UTF8 })), 'K-TEXT-1');
});

// ---- K-PAGE-1 -----------------------------------------------------------------------------------------------------

test('K-PAGE-1: the entry of a page and of a deck is index.html', async () => {
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE })), null);
  for (const entry of ['main.html', 'index.htm', 'Index.html', 'INDEX.HTML', 'app/index.html', 'index.html/index.html', 'home.HTML']) {
    const failure = await run(input('page', entry, { [entry]: PAGE, 'other.css': '' }));
    assertFails(failure, 'K-PAGE-1', /must be the file "index\.html" at the top level/);
    assert.equal(failure.path, entry);
  }
  assert.equal(await run(input('slides', 'index.html', { 'index.html': DECK })), null);
  for (const entry of ['deck.html', 'slides/index.html', 'index.htm']) {
    assertFails(await run(input('slides', entry, { [entry]: DECK })), 'K-PAGE-1', /a deck in the HTML form/);
  }
  // Not the deck form: the rule does not apply.
  assert.equal(await run(input('slides', 'talk.pptx', { 'talk.pptx': OFFICE_OK })), null);
  // Not a page: an HTML entry of a different kind can have any name.
  assert.equal(await run(input('code', 'main.html', { 'main.html': PAGE })), null);
});

// ---- K-TEXT-1 -----------------------------------------------------------------------------------------------------

test('K-TEXT-1: the text formats the rule names must be valid UTF-8', async () => {
  const cases: [string, string][] = [
    ['page', 'index.html'], ['document', 'notes.md'], ['slides', 'index.html'], ['sheet', 'a.csv'], ['diagram', 'a.mmd'], ['diagram', 'a.vl.json'],
    ['image', 'a.svg'], ['code', 'a.py'], ['code', 'a.json'], ['code', 'main.zig'], ['code', 'Makefile'],
  ];
  for (const [kind, entry] of cases) {
    const failure = await run(input(kind, entry, { [entry]: NOT_UTF8 }, { kinds: ALL_KINDS }));
    assertFails(failure, 'K-TEXT-1', /is not valid UTF-8/);
    assert.equal(failure.path, entry);
  }
  // UTF-16 with a byte-order mark is not UTF-8.
  assertFails(await run(input('document', 'a.md', { 'a.md': new Uint8Array([0xff, 0xfe, 0x23, 0x00, 0x20, 0x00]) })), 'K-TEXT-1');
  // A UTF-8 byte-order mark, an empty file and text in other scripts are valid.
  assert.equal(await run(input('document', 'a.md', { 'a.md': new Uint8Array([0xef, 0xbb, 0xbf, 0x23, 0x20, 0x61]) })), null);
  assert.equal(await run(input('document', 'a.md', { 'a.md': '' })), null);
  assert.equal(await run(input('code', 'a.txt', { 'a.txt': '你好 \u{1F600}' })), null);
});

test('K-TEXT-1: not for the formats that are not text, and not for a file that is not the entry', async () => {
  for (const [kind, entry] of [['document', 'a.docx'], ['slides', 'a.pptx'], ['sheet', 'a.xlsx'], ['file', 'a.mp4'], ['file', 'a.zip']] as const) {
    assert.equal(await run(input(kind, entry, { [entry]: NOT_UTF8 })), null, `${kind} ${entry}`);
  }
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE, 'app.js': NOT_UTF8, 'notes.md': NOT_UTF8, 'a.csv': NOT_UTF8 })), null);
  // A custom kind without base has only the checks that the home publishes for it.
  assert.equal(await run(input('com.example/whiteboard', 'board.json', { 'board.json': NOT_UTF8 }, { kinds: ALL_KINDS })), null);
});

// ---- K-SLIDES-1, K-SLIDES-2 ---------------------------------------------------------------------------------------

test('K-SLIDES-1 and K-SLIDES-2: the deck check runs on a deck, and only on a deck', async () => {
  const good = fakes();
  assert.equal(await checkKind(input('slides', 'index.html', { 'index.html': DECK }), good.checks), null);
  assert.deepEqual(good.calls.deck, [new TextDecoder().decode(DECK)]);

  const one = await run(input('slides', 'index.html', { 'index.html': '<body>NO-SECTION<div></div></body>' }));
  assertFails(one, 'K-SLIDES-1', /^"index\.html": The body has no section element/);
  assert.equal(one.path, 'index.html');
  assertFails(await run(input('slides', 'index.html', { 'index.html': '<body>SAME-ID</body>' })), 'K-SLIDES-2', /Two section elements have the id/);

  // The same content as a page, as a .pptx deck and as a file that is not the entry: the deck check does not run.
  const others = fakes();
  assert.equal(await checkKind(input('page', 'index.html', { 'index.html': 'NO-SECTION SAME-ID' }), others.checks), null);
  assert.equal(await checkKind(input('slides', 'a.pptx', { 'a.pptx': OFFICE_OK, 'index.html': 'NO-SECTION' }), others.checks), null);
  assert.equal(await checkKind(input('code', 'index.html', { 'index.html': 'NO-SECTION' }), others.checks), null);
  assert.deepEqual(others.calls.deck, []);

  // A byte-order mark is not part of the document that the deck check gets.
  const marked = fakes();
  await checkKind(input('slides', 'index.html', { 'index.html': `﻿<body></body>` }), marked.checks);
  assert.deepEqual(marked.calls.deck, ['<body></body>']);
});

// ---- K-SHEET-1 ----------------------------------------------------------------------------------------------------

test('K-SHEET-1: a CSV sheet obeys the quote rules and has records of one length', async () => {
  assert.equal(await run(input('sheet', 'a.csv', { 'a.csv': 'name,note\r\n"Doe, Jane","said ""hi"""\r\n' })), null);
  assert.equal(await run(input('sheet', 'a.csv', { 'a.csv': '' })), null, 'an empty table');
  const quote = await run(input('sheet', 'a.csv', { 'a.csv': 'a,b\n1,2"\n' }));
  assertFails(quote, 'K-SHEET-1', /^"a\.csv": Record 2, field 2: a double quote/);
  assert.equal(quote.path, 'a.csv');
  assertFails(await run(input('sheet', 'a.csv', { 'a.csv': 'a,b\n1,2,3\n' })), 'K-SHEET-1', /Record 2 has 3 fields, but record 1 has 2 fields/);
  assertFails(await run(input('sheet', 'a.csv', { 'a.csv': 'a,b\n"1,2\n' })), 'K-SHEET-1', /no double quote closes it/);
  // Only for the CSV entry of a sheet.
  assert.equal(await run(input('sheet', 'a.xlsx', { 'a.xlsx': OFFICE_OK, 'bad.csv': 'a,b\n1\n' })), null);
  assert.equal(await run(input('code', 'bad.csv', { 'bad.csv': 'a,b\n1"\n' })), null);
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE, 'bad.csv': 'a,b\n1\n' })), null);
});

// ---- K-DIAGRAM-1 --------------------------------------------------------------------------------------------------

test('K-DIAGRAM-1: a Vega-Lite entry is a JSON object with a Vega-Lite $schema', async () => {
  assert.equal(await run(input('diagram', 'c.vl.json', { 'c.vl.json': VL }, { kinds: ALL_KINDS })), null);
  const none = await run(input('diagram', 'c.vl.json', { 'c.vl.json': '{"mark":"bar"}' }, { kinds: ALL_KINDS }));
  assertFails(none, 'K-DIAGRAM-1', /^"c\.vl\.json": The object has no "\$schema" string/);
  assert.equal(none.path, 'c.vl.json');
  assertFails(await run(input('diagram', 'c.vl.json', { 'c.vl.json': '[1]' }, { kinds: ALL_KINDS })), 'K-DIAGRAM-1', /not an object/);
  assertFails(await run(input('diagram', 'c.vl.json', { 'c.vl.json': '{' }, { kinds: ALL_KINDS })), 'K-DIAGRAM-1', /not valid JSON/);
  assertFails(await run(input('diagram', 'c.vl.json', { 'c.vl.json': '{"$schema":"https://vega.github.io/schema/vega/v5.json"}' }, { kinds: ALL_KINDS })), 'K-DIAGRAM-1');
  // Mermaid source is not validated by the home.
  assert.equal(await run(input('diagram', 'a.mmd', { 'a.mmd': 'this is not a diagram {{{' })), null);
  assert.equal(await run(input('diagram', 'a.mmd', { 'a.mmd': '' })), null);
  // Only for the entry of a diagram.
  assert.equal(await run(input('code', 'c.vl.json', { 'c.vl.json': '{}' })), null);
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE, 'c.vl.json': 'x' })), null);
});

// ---- K-IMAGE-1, K-IMAGE-2 -----------------------------------------------------------------------------------------

test('K-IMAGE-1: an SVG entry is well-formed XML with the root svg', async () => {
  assert.equal(await run(input('image', 'a.svg', { 'a.svg': SVG })), null);
  const open = await run(input('image', 'a.svg', { 'a.svg': '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>' }));
  assertFails(open, 'K-IMAGE-1', /^"a\.svg": The file is not well-formed XML/);
  assert.equal(open.path, 'a.svg');
  assertFails(await run(input('image', 'a.svg', { 'a.svg': '<html xmlns="http://www.w3.org/1999/xhtml"/>' })), 'K-IMAGE-1', /root element is <html>/);
  assertFails(await run(input('image', 'a.svg', { 'a.svg': '<svg/>' })), 'K-IMAGE-1', /SVG namespace/);
  assertFails(await run(input('image', 'a.svg', { 'a.svg': '' })), 'K-IMAGE-1');
  assertFails(await run(input('image', 'a.svg', { 'a.svg': '<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg"/>' })), 'K-IMAGE-1', /DOCTYPE/);
  // Only for the entry of an image.
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE, 'bad.svg': '<svg>' })), null);
  assert.equal(await run(input('code', 'bad.svg', { 'bad.svg': '<svg>' })), null);
});

test('K-IMAGE-2: the first bytes of a raster entry agree with its media type', async () => {
  const samples: [string, Uint8Array][] = [['a.png', PNG], ['a.jpg', JPEG], ['a.jpeg', JPEG], ['a.gif', GIF], ['a.webp', WEBP], ['a.avif', AVIF]];
  for (const [entry, bytes] of samples) {
    assert.equal(await run(input('image', entry, { [entry]: bytes })), null, entry);
    for (const [other, otherBytes] of samples) {
      if (mediaTypeOf(entry, bytes) === mediaTypeOf(other, otherBytes)) continue;
      const failure = await run(input('image', entry, { [entry]: otherBytes }));
      assertFails(failure, 'K-IMAGE-2', /does not start with the bytes of/);
      assert.equal(failure.path, entry);
    }
    assertFails(await run(input('image', entry, { [entry]: '' })), 'K-IMAGE-2', /is empty/);
    assertFails(await run(input('image', entry, { [entry]: SVG })), 'K-IMAGE-2');
  }
  // Only for the entry of an image.
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE, 'logo.png': 'not a picture' })), null);
  assert.equal(await run(input('document', 'a.md', { 'a.md': '![x](x.jpg)', 'x.jpg': PNG })), null);
});

// ---- K-OOXML-1 to K-OOXML-4 ---------------------------------------------------------------------------------------

test('K-OOXML-1 to K-OOXML-4: each Office file of the artifact, the entry or not, of any kind', async () => {
  for (const rule of ['K-OOXML-1', 'K-OOXML-2', 'K-OOXML-3', 'K-OOXML-4']) {
    // As the entry.
    for (const [kind, entry] of [['document', 'a.docx'], ['sheet', 'a.xlsx'], ['slides', 'a.pptx']] as const) {
      const failure = await run(input(kind, entry, { [entry]: rule }));
      assertFails(failure, rule, new RegExp(`^"${entry.replace('.', '\\.')}": The package breaks ${rule}`));
      assert.equal(failure.path, entry);
    }
    // As a file that is not the entry, in a kind that has nothing to do with Office files.
    const cases: [string, string, FileMap][] = [
      ['page', 'index.html', { 'index.html': PAGE }],
      ['document', 'a.md', { 'a.md': 'x' }],
      ['document', 'good.docx', { 'good.docx': OFFICE_OK }],
      ['code', 'a.py', { 'a.py': 'x' }],
      ['image', 'a.png', { 'a.png': PNG }],
      ['file', 'a.zip', { 'a.zip': 'x' }],
      ['com.example/whiteboard', 'board.json', { 'board.json': '{}' }],
    ];
    for (const [kind, entry, map] of cases) {
      for (const attached of ['data/extra.xlsx', 'x.DOCX', 'slides.pptx']) {
        const failure = await run(input(kind, entry, { ...map, [attached]: rule }, { kinds: ALL_KINDS }));
        assertFails(failure, rule);
        assert.equal(failure.path, attached, 'the failure names the file at fault');
        assert.ok(failure.message.startsWith(`"${attached}": `));
      }
    }
  }
});

test('K-OOXML: the format and the limits of the home go to the check; other files do not', async () => {
  const { checks, calls } = fakes();
  const limits = { maxUnpackedBytes: 123_456, maxEntries: 77 };
  const map: FileMap = {
    'index.html': PAGE, 'z.pptx': 'ok z', 'b/a.xlsx': 'ok a', 'c.docx': 'ok c', 'macro.docm': 'K-OOXML-2', 'a.xlsm': 'K-OOXML-2', 'docx': 'K-OOXML-1',
    'notes.docx.txt': 'K-OOXML-1', 'a.zip': 'K-OOXML-1',
  };
  assert.equal(await checkKind(input('page', 'index.html', map, { limits }), checks), null);
  assert.deepEqual(calls.ooxml, [
    { format: 'xlsx', content: 'ok a', limits },
    { format: 'docx', content: 'ok c', limits },
    { format: 'pptx', content: 'ok z', limits },
  ]);
});

test('K-OOXML: the entry first, then the other files by path, so the failure is always the same one', async () => {
  const map: FileMap = { 'z.docx': 'K-OOXML-4', 'm.docx': 'K-OOXML-1', 'a.docx': 'K-OOXML-3', 'b.xlsx': 'K-OOXML-2' };
  const asEntry = await run(input('document', 'm.docx', map));
  assertFails(asEntry, 'K-OOXML-1');
  assert.equal(asEntry.path, 'm.docx');
  const other = await run(input('document', 'notes.md', { ...map, 'notes.md': 'x' }));
  assertFails(other, 'K-OOXML-3');
  assert.equal(other.path, 'a.docx');
  // The sequence of the files in the store has no effect.
  const reversed = Object.fromEntries(Object.entries({ ...map, 'notes.md': 'x' }).reverse());
  assert.deepEqual(await run(input('document', 'notes.md', reversed)), other);
});

// ---- the kind "file" ------------------------------------------------------------------------------------------------

test('the entry of a file is of a media type in the list of the home, and that is K-ENTRY-2', async () => {
  assert.equal(await run(input('file', 'clip.mp4', { 'clip.mp4': NOT_UTF8 })), null);
  const pdf = await run(input('file', 'paper.pdf', { 'paper.pdf': '%PDF-1.7' }));
  assertFails(pdf, 'K-ENTRY-2', /application\/pdf\. This home does not accept that format for the kind "file"\. It accepts: audio\/mpeg, /);
  assert.equal(pdf.path, 'paper.pdf');
  assertFails(await run(input('file', 'index.html', { 'index.html': PAGE })), 'K-ENTRY-2');
  assertFails(await run(input('file', 'data.bin', { 'data.bin': NOT_UTF8 })), 'K-ENTRY-2', /application\/octet-stream/);
  assertFails(await run(input('file', 'notes', { notes: 'text' })), 'K-ENTRY-2', /text\/plain/);
  assertFails(await run(input('file', 'a.docx', { 'a.docx': OFFICE_OK })), 'K-ENTRY-2');
  // The list is the one the home gives.
  assert.equal(await run(input('file', 'paper.pdf', { 'paper.pdf': '%PDF-1.7' }, { kinds: ALL_KINDS })), null);
  assertFails(await run(input('file', 'a.mp3', { 'a.mp3': 'x' }, { kinds: ALL_KINDS })), 'K-ENTRY-2');
  assertFails(await run(input('file', 'a.mp3', { 'a.mp3': 'x' }, { kinds: { file: [] } })), 'K-ENTRY-2', /It accepts: none/);
  // The list for `file` has no effect on a different kind.
  assert.equal(await run(input('image', 'a.png', { 'a.png': PNG }, { kinds: { image: ['image/png'], file: [] } })), null);
});

// ---- K-CUSTOM-1 and custom kinds ----------------------------------------------------------------------------------

test('custom kind without base, listed: only the entry rules and the checks the home publishes', async () => {
  const { checks, calls } = fakes();
  const good = input('com.example/whiteboard', 'board.json', { 'board.json': '{"shapes":[]}', 'thumb.png': 'not a picture' }, { kinds: ALL_KINDS });
  assert.equal(await checkKind(good, checks), null);
  assert.deepEqual(calls.custom, ['com.example/whiteboard']);
  assert.deepEqual(calls.deck, []);

  // K-ENTRY-2: the list of the home for the kind.
  assertFails(await run(input('com.example/whiteboard', 'board.yaml', { 'board.yaml': 'a: 1' }, { kinds: ALL_KINDS })), 'K-ENTRY-2', /application\/yaml.*It accepts: application\/json/);
  // No check of a standard kind applies: not UTF-8, not index.html.
  assert.equal(await run(input('com.example/whiteboard', 'deep/board.json', { 'deep/board.json': NOT_UTF8 }, { kinds: ALL_KINDS })), null);
});

test('K-CUSTOM-1: a check that the home publishes for the kind fails', async () => {
  const customCheck = (given: KindInput): string | null => {
    const bytes = given.files.bytes(given.entry);
    return bytes && new TextDecoder().decode(bytes).includes('"shapes"') ? null : 'A whiteboard file must have a "shapes" list at the top level. Add "shapes": [].';
  };
  const kinds = ALL_KINDS;
  assert.equal(await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{"shapes":[]}' }, { kinds }), { customCheck }), null);
  const failure = await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}' }, { kinds }), { customCheck });
  assertFails(failure, 'K-CUSTOM-1', /must have a "shapes" list/);
  assert.equal(failure.path, 'board.json');
  // The published check is for custom kinds only, and only for a kind that the home lists.
  assert.equal(await run(input('page', 'index.html', { 'index.html': PAGE }, { kinds }), { customCheck: () => 'never' }), null);
  assert.equal(await run(input('com.example/other', 'index.html', { 'index.html': PAGE }, { kinds, base: 'page' }), { customCheck: () => 'never' }), null);
});

test('K-CUSTOM-1: a base that is not a standard kind', async () => {
  for (const base of ['com.example/other', 'whiteboard', 'Page', '']) {
    const failure = await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}' }, { kinds: ALL_KINDS, base }));
    assertFails(failure, 'K-CUSTOM-1', /is not a standard kind.*page, document, slides, sheet, diagram, image, code, file/);
  }
});

test('custom kind with base, listed: the checks of the base kind also apply, each under its own identifier', async () => {
  const kinds: KindsMap = {
    ...ALL_KINDS,
    'com.example/talk': ['text/html', PPTX],
    'com.example/table': ['text/csv'],
    'com.example/drawing': ['image/svg+xml', 'image/png'],
    'com.example/chart': [VEGA_LITE],
    'com.example/script': ['text/*'],
    'com.example/bundle': ['application/zip', 'application/pdf', 'audio/mpeg'],
    'com.example/memo': ['text/markdown', DOCX, 'application/json'],
  };
  const motion = (entry: string, map: FileMap): KindInput => input('com.example/motion', entry, map, { kinds, base: 'page' });
  assert.equal(await run(motion('index.html', { 'index.html': PAGE, 'scene.json': '{}' })), null);
  assertFails(await run(motion('scene.html', { 'scene.html': PAGE })), 'K-PAGE-1');
  assertFails(await run(motion('index.html', { 'index.html': NOT_UTF8 })), 'K-TEXT-1');
  assertFails(await run(motion('index.html', {})), 'K-ENTRY-1');
  assertFails(await run(motion('index.html', { 'index.html': PAGE, 'x.xlsx': 'K-OOXML-2' })), 'K-OOXML-2');

  const talk = (entry: string, map: FileMap): KindInput => input('com.example/talk', entry, map, { kinds, base: 'slides' });
  assert.equal(await run(talk('index.html', { 'index.html': DECK })), null);
  assert.equal(await run(talk('a.pptx', { 'a.pptx': OFFICE_OK })), null);
  assertFails(await run(talk('index.html', { 'index.html': 'NO-SECTION' })), 'K-SLIDES-1');
  assertFails(await run(talk('index.html', { 'index.html': 'SAME-ID' })), 'K-SLIDES-2');
  assertFails(await run(talk('deck.html', { 'deck.html': DECK })), 'K-PAGE-1');
  assertFails(await run(talk('a.pptx', { 'a.pptx': 'K-OOXML-1' })), 'K-OOXML-1');

  assertFails(await run(input('com.example/table', 'a.csv', { 'a.csv': 'a,b\n1\n' }, { kinds, base: 'sheet' })), 'K-SHEET-1');
  assert.equal(await run(input('com.example/table', 'a.csv', { 'a.csv': 'a,b\n1,2\n' }, { kinds, base: 'sheet' })), null);
  assertFails(await run(input('com.example/drawing', 'a.svg', { 'a.svg': '<svg>' }, { kinds, base: 'image' })), 'K-IMAGE-1');
  assertFails(await run(input('com.example/drawing', 'a.png', { 'a.png': JPEG }, { kinds, base: 'image' })), 'K-IMAGE-2');
  assert.equal(await run(input('com.example/drawing', 'a.png', { 'a.png': PNG }, { kinds, base: 'image' })), null);
  assertFails(await run(input('com.example/chart', 'a.vl.json', { 'a.vl.json': '{}' }, { kinds, base: 'diagram' })), 'K-DIAGRAM-1');
  assert.equal(await run(input('com.example/chart', 'a.vl.json', { 'a.vl.json': VL }, { kinds, base: 'diagram' })), null);
  assertFails(await run(input('com.example/script', 'a.py', { 'a.py': NOT_UTF8 }, { kinds, base: 'code' })), 'K-TEXT-1');
  assert.equal(await run(input('com.example/script', 'a.py', { 'a.py': 'x = 1' }, { kinds, base: 'code' })), null);
  // Base `file`: only the list of the home for the custom kind counts, and not its list for `file`, which has no audio here.
  assert.equal(await run(input('com.example/bundle', 'a.zip', { 'a.zip': 'x' }, { kinds, base: 'file' })), null);
  assertFails(await run(input('com.example/bundle', 'a.mp4', { 'a.mp4': 'x' }, { kinds, base: 'file' })), 'K-ENTRY-2');
  const sound: KindsMap = { ...kinds, 'com.example/sound': ['audio/mpeg'] };
  assert.equal(await run(input('com.example/sound', 'a.mp3', { 'a.mp3': 'x' }, { kinds: sound, base: 'file' })), null);

  // K-ENTRY-2 has two halves for such a kind: what the base kind permits, and what the home lists for the custom kind.
  const notPermitted = await run(input('com.example/memo', 'a.json', { 'a.json': '{}' }, { kinds, base: 'document' }));
  assertFails(notPermitted, 'K-ENTRY-2', /the kind "com\.example\/memo" \(base kind "document"\) does not permit/);
  const notListed = await run(input('com.example/motion', 'index.html', { 'index.html': PAGE }, { kinds: { ...kinds, 'com.example/motion': ['application/json'] }, base: 'page' }));
  assertFails(notListed, 'K-ENTRY-2', /does not accept that format for the kind "com\.example\/motion"/);
  // The home lists the custom kind and not its base kind: the list for the custom kind is what counts.
  const only: KindsMap = { 'com.example/motion': ['text/html'] };
  assert.equal(await run(input('com.example/motion', 'index.html', { 'index.html': PAGE }, { kinds: only, base: 'page' })), null);
  assertFails(await run(input('com.example/motion', 'x.html', { 'x.html': PAGE }, { kinds: only, base: 'page' })), 'K-PAGE-1');
});

test('custom kind with base, not listed: checked as its base kind', async () => {
  const motion = (entry: string, map: FileMap, base = 'page'): KindInput => input('com.example/motion', entry, map, { base });
  const { checks, calls } = fakes({ customCheck: () => 'The home has no check for this kind, so this must not run.' });
  assert.equal(await checkKind(motion('index.html', { 'index.html': PAGE, 'scene.json': '{}' }), checks), null);
  assert.deepEqual(calls.custom, []);
  assertFails(await run(motion('scene.html', { 'scene.html': PAGE })), 'K-PAGE-1');
  assertFails(await run(motion('index.html', { 'index.html': NOT_UTF8 })), 'K-TEXT-1');
  assertFails(await run(motion('scene.json', { 'scene.json': '{}' })), 'K-ENTRY-2', /base kind "page"/);
  assertFails(await run(motion('index.html', { 'index.html': 'NO-SECTION' }, 'slides')), 'K-SLIDES-1');
  assertFails(await run(motion('a.csv', { 'a.csv': 'a\n"' }, 'sheet')), 'K-SHEET-1');
  assertFails(await run(motion('a.pdf', { 'a.pdf': 'x' }, 'file')), 'K-ENTRY-2', /for the kind "file"/);
  assert.equal(await run(motion('a.mp4', { 'a.mp4': 'x' }, 'file')), null);
  // What the home lists for the base kind applies: this home does not list Vega-Lite.
  assertFails(await run(motion('a.vl.json', { 'a.vl.json': VL }, 'diagram')), 'K-ENTRY-2', /does not accept that format for the kind "diagram"/);
  // The home does not list the base kind.
  assertFails(await run(input('com.example/motion', 'index.html', { 'index.html': PAGE }, { base: 'page', kinds: { document: ['text/markdown'] } })), 'K-ENTRY-2', /does not list/);
});

test('custom kind without base, not listed: the home has no rules for it and does not accept it', async () => {
  assertFails(await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}' })), 'K-ENTRY-2', /does not list the kind "com\.example\/whiteboard"/);
  assertFails(await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}' }, { base: 'whiteboard' })), 'K-ENTRY-2');
});

// ---- the sequence, and the closed list ----------------------------------------------------------------------------

test('the first failure in the sequence of the specification', async () => {
  const kinds = ALL_KINDS;
  // K-ENTRY-1 before all: nothing else is known of a file that is not there.
  assertFails(await run(input('slides', 'deck.html', { 'x.docx': 'K-OOXML-1' }, { kinds })), 'K-ENTRY-1');
  // K-ENTRY-2 before K-PAGE-1 and K-TEXT-1.
  assertFails(await run(input('page', 'main.md', { 'main.md': NOT_UTF8 }, { kinds })), 'K-ENTRY-2');
  // K-PAGE-1 before K-TEXT-1 before K-SLIDES-1.
  assertFails(await run(input('slides', 'deck.html', { 'deck.html': NOT_UTF8 }, { kinds })), 'K-PAGE-1');
  assertFails(await run(input('slides', 'index.html', { 'index.html': NOT_UTF8 }, { kinds })), 'K-TEXT-1');
  // K-SLIDES-1 before K-SLIDES-2 is the business of the deck check. K-SLIDES before K-OOXML.
  assertFails(await run(input('slides', 'index.html', { 'index.html': 'SAME-ID', 'x.pptx': 'K-OOXML-1' }, { kinds })), 'K-SLIDES-2');
  // K-TEXT-1 before K-SHEET-1, K-DIAGRAM-1 and K-IMAGE-1.
  assertFails(await run(input('sheet', 'a.csv', { 'a.csv': new Uint8Array([0x22, 0xff]) }, { kinds })), 'K-TEXT-1');
  assertFails(await run(input('diagram', 'a.vl.json', { 'a.vl.json': NOT_UTF8 }, { kinds })), 'K-TEXT-1');
  assertFails(await run(input('image', 'a.svg', { 'a.svg': NOT_UTF8 }, { kinds })), 'K-TEXT-1');
  // K-SHEET-1, K-DIAGRAM-1, K-IMAGE-1 and K-IMAGE-2 before K-OOXML.
  assertFails(await run(input('sheet', 'a.csv', { 'a.csv': 'a\n"', 'x.xlsx': 'K-OOXML-1' }, { kinds })), 'K-SHEET-1');
  assertFails(await run(input('diagram', 'a.vl.json', { 'a.vl.json': '{}', 'x.xlsx': 'K-OOXML-1' }, { kinds })), 'K-DIAGRAM-1');
  assertFails(await run(input('image', 'a.svg', { 'a.svg': '<svg>', 'x.xlsx': 'K-OOXML-1' }, { kinds })), 'K-IMAGE-1');
  assertFails(await run(input('image', 'a.png', { 'a.png': 'x', 'x.xlsx': 'K-OOXML-1' }, { kinds })), 'K-IMAGE-2');
  // K-ENTRY-2 before K-OOXML before K-CUSTOM-1.
  assertFails(await run(input('file', 'a.mp3', { 'a.mp3': 'x', 'x.xlsx': 'K-OOXML-3' }, { kinds })), 'K-ENTRY-2');
  assertFails(await run(input('file', 'a.zip', { 'a.zip': 'x', 'x.xlsx': 'K-OOXML-3' }, { kinds })), 'K-OOXML-3');
  assertFails(await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}', 'x.docx': 'K-OOXML-2' }, { kinds }), { customCheck: () => 'This custom check always fails.' }), 'K-OOXML-2');
});

test('the list is closed: content that is poor, and not against a rule, passes', async () => {
  const cases: [string, string, FileMap][] = [
    ['page', 'index.html', { 'index.html': '' }],
    ['page', 'index.html', { 'index.html': 'no markup at all' }],
    ['page', 'index.html', { 'index.html': '<script src="https://cdn.example/x.js"></script><<<>>>' }],
    ['page', 'index.html', { 'index.html': PAGE, 'broken.json': '{', 'broken.svg': '<svg', 'broken.png': 'x', 'a.md': NOT_UTF8, 'evil.exe': NOT_UTF8 }],
    ['document', 'a.md', { 'a.md': '---\nfront: matter\n---\n<script>alert(1)</script>\n![x](https://example.com/x.png)' }],
    ['diagram', 'a.mmd', { 'a.mmd': '%%{init: {"securityLevel":"loose"}}%%\nnot mermaid' }],
    ['code', 'a.js', { 'a.js': 'syntax error ((((' }],
    ['code', 'a.json', { 'a.json': '{ not json' }],
    ['sheet', 'a.csv', { 'a.csv': 'link\n"=HYPERLINK(""http://example.com"")"\n=1+1\n' }],
    ['image', 'a.svg', { 'a.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><foreignObject/></svg>' }],
    ['file', 'a.zip', { 'a.zip': 'not a zip file' }],
    ['file', 'a.mp4', { 'a.mp4': '' }],
  ];
  for (const [kind, entry, map] of cases) assert.equal(await run(input(kind, entry, map)), null, `${kind} ${entry}`);
});

test('a hostile path in a message is short and plain', async () => {
  const entry = `a‮\u0007${'b'.repeat(240)}.txt`;
  const failure = await run(input('document', entry, { [entry]: 'x' }));
  assertFails(failure, 'K-ENTRY-2');
  assert.equal(failure.path, entry, 'the path field is the path as it is');
  const gone = await run(input('document', entry, { 'x y.md': 'x' }));
  assertFails(gone, 'K-ENTRY-1');
});

// ---- warnings -----------------------------------------------------------------------------------------------------

test('kindWarnings: a page or a deck that refers to an address on a different origin', async () => {
  const page = '<link href="https://fonts.example/a.css" rel="stylesheet"><script src="https://cdn.example/lib.js"></script><img src="logo.png">';
  const { checks, calls } = fakes();
  const warnings = await kindWarnings(input('page', 'index.html', { 'index.html': page }), checks);
  assert.equal(warnings.length, 1);
  const [warning] = warnings;
  assert.ok(warning);
  assert.equal(warning.code, 'outside_reference');
  assert.equal(warning.path, 'index.html');
  assert.match(warning.message, /"https:\/\/fonts\.example\/a\.css", "https:\/\/cdn\.example\/lib\.js"/);
  assert.match(warning.message, /sandbox.*blocks.*relative path/);
  assert.ok(isPlainText(warning.message));
  assert.deepEqual(calls.outside, [page]);

  const deck = await kindWarnings(input('slides', 'index.html', { 'index.html': '<section id="a"><img src="http://img.example/a.png"></section>' }), checks);
  assert.equal(deck.length, 1);
  assert.match(deck[0]?.message ?? '', /refers to an address on a different origin: "http:\/\/img\.example\/a\.png"\./);

  // A custom kind with the base page, listed or not.
  assert.equal((await kindWarnings(input('com.example/motion', 'index.html', { 'index.html': page }, { base: 'page' }), checks)).length, 1);
  assert.equal((await kindWarnings(input('com.example/motion', 'index.html', { 'index.html': page }, { base: 'page', kinds: ALL_KINDS }), checks)).length, 1);
});

test('kindWarnings: nothing for a page with only its own files, and nothing for other kinds and formats', async () => {
  const { checks, calls } = fakes();
  assert.deepEqual(await kindWarnings(input('page', 'index.html', { 'index.html': '<script src="app.js"></script><img src="img/a.png">' }), checks), []);
  assert.equal(calls.outside.length, 1);
  const address = 'see https://example.com/x';
  const others: [string, string, FileMap, Partial<KindInput>?][] = [
    ['document', 'a.md', { 'a.md': address }],
    ['code', 'index.html', { 'index.html': `<a href="${address}">` }],
    ['slides', 'a.pptx', { 'a.pptx': address, 'index.html': address }],
    ['image', 'a.svg', { 'a.svg': address }],
    ['file', 'a.zip', { 'a.zip': address }],
    ['com.example/whiteboard', 'index.html', { 'index.html': address }, { kinds: ALL_KINDS }],
    ['page', 'index.html', {}],
    ['page', 'index.html', { 'index.html': NOT_UTF8 }],
    // Only the entry document is read.
    ['page', 'index.html', { 'index.html': PAGE, 'other.html': address }],
  ];
  for (const [kind, entry, map, more] of others) assert.deepEqual(await kindWarnings(input(kind, entry, map, more), checks), [], `${kind} ${entry}`);
  assert.equal(calls.outside.length, 2, 'only the page with its own files and the last page were read');
});

test('kindWarnings: a page or a deck that names a file that the artifact does not have', async () => {
  const page = '<script src="app.js"></script><img src="img/gone.png?x=1#y"><a href="next.html">next</a><a href="#top">top</a>';
  const [warning, ...rest] = await kindWarnings(input('page', 'index.html', { 'index.html': page, 'app.js': '' }));
  assert.deepEqual(rest, []);
  assert.equal(warning?.code, 'missing_reference');
  assert.equal(warning.path, 'index.html');
  assert.match(warning.message, /files that are not in the artifact: "img\/gone\.png", "next\.html"/);
  assert.equal((await kindWarnings(input('slides', 'index.html', { 'index.html': '<section id="a"><img src="a.png"></section>' }))).length, 1);
  assert.deepEqual(await kindWarnings(input('code', 'index.html', { 'index.html': page })), []);
});

test('kindWarnings: the same address one time, a bounded message, and never a throw', async () => {
  const many = Array.from({ length: 40 }, (_, i) => `<img src="https://img.example/${i % 20}.png">`).join('');
  const [warning] = await kindWarnings(input('page', 'index.html', { 'index.html': many }), fakes().checks);
  assert.ok(warning);
  assert.match(warning.message, /"https:\/\/img\.example\/4\.png" and 15 more\./);
  assert.ok(!warning.message.includes('/5.png'));

  const hostile = await kindWarnings(input('page', 'index.html', { 'index.html': PAGE }), { outsideReferences: () => [`https://x.example/‮\n${'a'.repeat(5000)}`] });
  assert.equal(hostile.length, 1);
  assert.ok(isPlainText(hostile[0]?.message ?? '\n'));
  assert.ok((hostile[0]?.message.length ?? 9999) < 600);

  // A caller asks for warnings after it stored the version: a fault in the reader must not undo that.
  const thrown = await kindWarnings(input('page', 'index.html', { 'index.html': PAGE }), { outsideReferences: () => { throw new Error('reader fault'); } });
  assert.deepEqual(thrown, []);
  const broken: KindFiles = { paths: () => [], type: () => 'text/html', bytes: () => { throw new Error('store fault'); } };
  assert.deepEqual(await kindWarnings({ kind: 'page', entry: 'index.html', files: broken, kinds: DEFAULT_KINDS, limits: LIMITS }), []);
});

// ==== review: the real checks of the other modules, and more hostile input =========================================

const REAL_LIMITS = { maxUnpackedBytes: 5_000_000, maxEntries: 200 };

test('K-SLIDES-1 and K-SLIDES-2 with the real deck check: a deck that passes and a deck that fails each rule', async () => {
  const deck = (body: string): KindInput => input('slides', 'index.html', { 'index.html': `<!doctype html><html><head><title>t</title></head><body>${body}</body></html>` });
  assert.equal(await checkKind(deck('<section id="one"><h1>One</h1></section><section id="two"><p>Two</p></section><script>x()</script><style>p{}</style><template><div></div></template>')), null);
  const div = await checkKind(deck('<section id="one"></section><div>not a slide</div>'));
  assertFails(div, 'K-SLIDES-1');
  assert.equal(div.path, 'index.html');
  assertFails(await checkKind(deck('<p>no slide at all</p>')), 'K-SLIDES-1');
  assertFails(await checkKind(deck('')), 'K-SLIDES-1');
  assertFails(await checkKind(deck('<section id="a"></section><section id="a"></section>')), 'K-SLIDES-2');
  assertFails(await checkKind(deck('<section id="a"></section><section></section>')), 'K-SLIDES-2');
  // A byte-order mark at the start of the file is not content of the body.
  assert.equal(await checkKind(input('slides', 'index.html', { 'index.html': '﻿<!doctype html><body><section id="a">x</section></body>' })), null);
  // The same documents as a page: the deck rules are not rules of a page.
  assert.equal(await checkKind(input('page', 'index.html', { 'index.html': '<body><div>not a slide</div></body>' })), null);
  // A custom kind with the base `slides`, listed or not.
  assertFails(await checkKind(input('com.example/talk', 'index.html', { 'index.html': '<body><div></div></body>' }, { base: 'slides' })), 'K-SLIDES-1');
  const kinds: KindsMap = { 'com.example/talk': ['text/html'] };
  assertFails(await checkKind(input('com.example/talk', 'index.html', { 'index.html': '<body><div></div></body>' }, { base: 'slides', kinds })), 'K-SLIDES-1');
});

test('kindWarnings with the real reader of a page: an address on a different origin, and none', async () => {
  const outside = await kindWarnings(input('page', 'index.html', { 'index.html': '<script src="https://cdn.example/lib.js"></script><img src="logo.png"><a href="https://example.com/">a link is not a resource</a>', 'logo.png': 'x' }));
  assert.equal(outside.length, 1);
  assert.equal(outside[0]?.code, 'outside_reference');
  assert.equal(outside[0]?.path, 'index.html');
  assert.match(outside[0]?.message ?? '', /"https:\/\/cdn\.example\/lib\.js"/);
  assert.ok(!(outside[0]?.message ?? '').includes('https://example.com/'));
  assert.deepEqual(await kindWarnings(input('page', 'index.html', { 'index.html': '<script src="app.js"></script><img src="img/logo.png"><link rel="stylesheet" href="./a.css">', 'app.js': '', 'img/logo.png': 'x', 'a.css': '' })), []);
  const deck = await kindWarnings(input('slides', 'index.html', { 'index.html': '<body><section id="a"><img src="http://img.example/a.png"></section></body>' }));
  assert.equal(deck.length, 1);
  // A warning is not a failure: the same page passes the validity checks.
  assert.equal(await checkKind(input('page', 'index.html', { 'index.html': '<script src="https://cdn.example/lib.js"></script>' })), null);
  // A large page with very many addresses: one warning of a bounded size, in bounded time.
  const started = performance.now();
  const many = await kindWarnings(input('page', 'index.html', { 'index.html': Array.from({ length: 100_000 }, (_, i) => `<img src="https://img${i}.example/a.png">`).join('') }));
  assert.equal(many.length, 1);
  assert.ok((many[0]?.message.length ?? 9999) < 900);
  assert.ok(isPlainText(many[0]?.message ?? '\n'));
  assert.ok(performance.now() - started < 5000);
});

test('K-OOXML-1 to K-OOXML-4 with the real Office check: files that pass and files that fail each rule', async () => {
  const good: [string, string, Uint8Array][] = [
    ['document', 'report.docx', makeDocx(['Hello'])],
    ['sheet', 'costs.xlsx', makeXlsx([{ name: 'Data', rows: [['item', 'cost'], ['tea', 4]] }])],
    ['slides', 'talk.pptx', makePptx([{ title: 'Plan', body: ['First'] }])],
  ];
  for (const [kind, entry, bytes] of good) {
    assert.equal(await checkKind(input(kind, entry, { [entry]: bytes }, { limits: REAL_LIMITS })), null, entry);
    // The same file beside the entry of a kind that has nothing to do with Office files.
    assert.equal(await checkKind(input('page', 'index.html', { 'index.html': PAGE, [`files/${entry}`]: bytes }, { limits: REAL_LIMITS })), null, entry);
  }
  // A hyperlink is the one external relationship that the rules permit.
  assert.equal(await checkKind(input('document', 'a.docx', { 'a.docx': makeDocx(['Hello'], { hyperlink: 'https://example.com/' }) }, { limits: REAL_LIMITS })), null);

  const bad: [rule: string, name: string, make: (format: 'docx' | 'xlsx' | 'pptx') => Uint8Array][] = [
    ['K-OOXML-1', 'text that is not a zip package', () => text('this is not an Office file')],
    ['K-OOXML-1', 'an empty file', () => new Uint8Array()],
    ['K-OOXML-1', 'a macro-enabled main part', format => build(format, { macroEnabledType: true })],
    ['K-OOXML-1', 'no content types part', format => build(format, { files: { '[Content_Types].xml': null } })],
    ['K-OOXML-2', 'a macro part', format => build(format, { macro: true })],
    ['K-OOXML-2', 'an embedded OLE object', format => build(format, { ole: true })],
    ['K-OOXML-2', 'an ActiveX control', format => build(format, { activeX: true })],
    ['K-OOXML-2', 'an encrypted file', format => build(format, { encrypted: true })],
    ['K-OOXML-3', 'an external relationship that is not a hyperlink', format => build(format, { externalRelationship: true })],
    ['K-OOXML-4', 'more entries than the home permits', format => build(format, { extraEntries: REAL_LIMITS.maxEntries + 1 })],
    ['K-OOXML-4', 'an entry that unpacks to more than its declared size', format => build(format, { bomb: { realBytes: REAL_LIMITS.maxUnpackedBytes + 1_000_000 } })],
  ];
  const entries = { docx: ['document', 'a.docx'], xlsx: ['sheet', 'a.xlsx'], pptx: ['slides', 'a.pptx'] } as const;
  for (const [rule, name, make] of bad) {
    for (const format of ['docx', 'xlsx', 'pptx'] as const) {
      const [kind, entry] = entries[format];
      const bytes = make(format);
      const asEntry = await checkKind(input(kind, entry, { [entry]: bytes }, { limits: REAL_LIMITS }));
      assertFails(asEntry, rule);
      assert.equal(asEntry.path, entry, `${name}, ${format}`);
      // Not the entry, in an artifact of a different kind.
      const attached = await checkKind(input('document', 'notes.md', { 'notes.md': '# notes', [`attached/Copy.${format.toUpperCase()}`]: bytes }, { limits: REAL_LIMITS }));
      assertFails(attached, rule);
      assert.equal(attached.path, `attached/Copy.${format.toUpperCase()}`, `${name}, ${format}`);
    }
  }
  // The limits are the ones in the input: the file that passed above fails K-OOXML-4 at a home with smaller limits.
  assertFails(await checkKind(input('document', 'report.docx', { 'report.docx': makeDocx(['Hello']) }, { limits: { maxUnpackedBytes: 5_000_000, maxEntries: 2 } })), 'K-OOXML-4');
  assertFails(await checkKind(input('document', 'report.docx', { 'report.docx': makeDocx(['Hello']) }, { limits: { maxUnpackedBytes: 50, maxEntries: 200 } })), 'K-OOXML-4');
  // A file of one Office format under the name of a different one is not the format that the name says.
  assertFails(await checkKind(input('document', 'a.docx', { 'a.docx': makeXlsx([{ name: 'Data', rows: [[1]] }]) }, { limits: REAL_LIMITS })), 'K-OOXML-1');
});

function build(format: 'docx' | 'xlsx' | 'pptx', options: Parameters<typeof makeDocx>[1]): Uint8Array {
  if (format === 'docx') return makeDocx(['Hello'], options);
  if (format === 'xlsx') return makeXlsx([{ name: 'Data', rows: [['a', 1]] }], options);
  return makePptx([{ title: 'Plan' }], options);
}

test('each rule gives a message with words for the author: what is wrong, where, and what to do', async () => {
  const failures: (KindFailure | null)[] = [
    await run(input('page', 'index.html', {})),
    await run(input('page', 'notes.md', { 'notes.md': 'x' })),
    await run(input('diagram', 'a.vl.json', { 'a.vl.json': VL })),
    await run(input('whiteboard', 'a.json', { 'a.json': '{}' })),
    await run(input('page', 'main.html', { 'main.html': PAGE })),
    await run(input('code', 'a.py', { 'a.py': NOT_UTF8 })),
    await checkKind(input('slides', 'index.html', { 'index.html': '<body><div></div></body>' })),
    await checkKind(input('slides', 'index.html', { 'index.html': '<body><section id="a"></section><section id="a"></section></body>' })),
    await run(input('sheet', 'a.csv', { 'a.csv': 'a,b\n1\n' })),
    await run(input('diagram', 'a.vl.json', { 'a.vl.json': '{}' }, { kinds: ALL_KINDS })),
    await run(input('image', 'a.svg', { 'a.svg': '<svg>' })),
    await run(input('image', 'a.png', { 'a.png': JPEG })),
    await checkKind(input('document', 'a.docx', { 'a.docx': 'not a package' }, { limits: REAL_LIMITS })),
    await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}' }, { kinds: ALL_KINDS, base: 'board' })),
  ];
  const rules = failures.map(failure => failure?.rule);
  assert.deepEqual(rules, ['K-ENTRY-1', 'K-ENTRY-2', 'K-ENTRY-2', 'K-ENTRY-2', 'K-PAGE-1', 'K-TEXT-1', 'K-SLIDES-1', 'K-SLIDES-2', 'K-SHEET-1', 'K-DIAGRAM-1', 'K-IMAGE-1',
    'K-IMAGE-2', 'K-OOXML-1', 'K-CUSTOM-1']);
  for (const failure of failures) {
    assert.ok(failure);
    assert.ok(isPlainText(failure.message), failure.message);
    assert.match(failure.message, /[.)]$/, 'ends as a sentence');
    // More than one sentence: the fault, and then what to do.
    assert.ok(failure.message.split(/[.:] /).length >= 2, failure.message);
    assert.ok(failure.message.length < 900, `${failure.rule}: ${failure.message.length} characters`);
  }
});

test('a store that answers in an odd way gives a failure or a pass, as the files are', async () => {
  // The store does not know the type of a file that it has: the type follows from the name and the bytes.
  const noType: KindFiles = { paths: () => ['index.html'], bytes: path => (path === 'index.html' ? PAGE : null), type: () => null };
  assert.equal(await run({ kind: 'page', entry: 'index.html', files: noType, kinds: DEFAULT_KINDS, limits: LIMITS }), null);
  assertFails(await run({ kind: 'document', entry: 'index.html', files: noType, kinds: DEFAULT_KINDS, limits: LIMITS }), 'K-ENTRY-2');
  // A path in the list with no bytes (a file that was removed while the check ran) is not an Office file to check.
  const { checks, calls } = fakes();
  const gone: KindFiles = { paths: () => ['index.html', 'gone.docx'], bytes: path => (path === 'index.html' ? PAGE : null), type: path => (path === 'index.html' ? 'text/html' : null) };
  assert.equal(await checkKind({ kind: 'page', entry: 'index.html', files: gone, kinds: DEFAULT_KINDS, limits: LIMITS }, checks), null);
  assert.deepEqual(calls.ooxml, []);
  // The entry is in the list of paths: it is checked one time, not two.
  const once = fakes();
  assert.equal(await checkKind(input('document', 'a.docx', { 'a.docx': OFFICE_OK, 'b.docx': OFFICE_OK }), once.checks), null);
  assert.equal(once.calls.ooxml.length, 2);
  // The entry is not in the list of paths, and its bytes are there: it is still checked.
  const unlisted: KindFiles = { paths: () => [], bytes: () => text('K-OOXML-2'), type: () => DOCX };
  assertFails(await run({ kind: 'document', entry: 'a.docx', files: unlisted, kinds: DEFAULT_KINDS, limits: LIMITS }), 'K-OOXML-2');
});

test('a kinds map with odd keys and values, and a base on a standard kind', async () => {
  const page = { 'index.html': PAGE };
  // `base` has a meaning only for a custom kind.
  assert.equal(await run(input('page', 'index.html', page, { base: 'slides' })), null);
  assert.equal(await run(input('page', 'index.html', { 'index.html': '<div>not a deck</div>' }, { base: 'slides' }), { checkDeck: () => ({ rule: 'K-SLIDES-1', message: 'This must not run for a page.' }) }), null);
  assert.equal((await run(input('document', 'a.md', { 'a.md': NOT_UTF8 }, { base: 'file' })))?.rule, 'K-TEXT-1');
  // Names that every object has are not kinds of the home and not base kinds.
  for (const kind of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    assertFails(await run(input(kind, 'index.html', page)), 'K-ENTRY-2', /does not list/);
    assertFails(await run(input('com.example/x', 'index.html', page, { base: kind })), 'K-ENTRY-2', /does not list/);
    assertFails(await run(input('com.example/whiteboard', 'board.json', { 'board.json': '{}' }, { base: kind, kinds: ALL_KINDS })), 'K-CUSTOM-1');
  }
  // A map with no prototype, an empty map, and a list that is not a list.
  assert.equal(await run(input('page', 'index.html', page, { kinds: Object.assign(Object.create(null) as KindsMap, { page: ['text/html'] }) })), null);
  assertFails(await run(input('page', 'index.html', page, { kinds: {} })), 'K-ENTRY-2', /The kinds of this home are: none\./);
  // A value that is not a list (a configuration that was not checked) is a failure for the author, not a throw.
  assertFails(await run(input('page', 'index.html', page, { kinds: { page: 'text/html' } as unknown as KindsMap })), 'K-ENTRY-2', /It accepts: none\./);
  assertFails(await run(input('page', 'index.html', page, { kinds: { page: null } as unknown as KindsMap })), 'K-ENTRY-2', /It accepts: none\./);
  assertFails(await run(input('file', 'a.mp4', { 'a.mp4': 'x' }, { kinds: { file: { 0: 'video/mp4' } } as unknown as KindsMap })), 'K-ENTRY-2', /It accepts: none\./);
  assertFails(await run(input('page', 'index.html', page, { kinds: { page: [] } })), 'K-ENTRY-2', /It accepts: none\./);
  // A kind in the map that is not a standard kind and not a custom kind has only the list of the home.
  const odd: KindsMap = { whiteboard: ['application/json'] };
  assert.equal(await run(input('whiteboard', 'a.json', { 'a.json': NOT_UTF8 }, { kinds: odd })), null);
  assertFails(await run(input('whiteboard', 'a.md', { 'a.md': 'x' }, { kinds: odd })), 'K-ENTRY-2');
});

test('an artifact with very many files is checked in bounded time', async () => {
  const many: FileMap = { 'index.html': PAGE };
  for (let i = 0; i < 30_000; i++) many[`data/${i}.txt`] = 'x';
  for (let i = 0; i < 200; i++) many[`office/${i}.docx`] = OFFICE_OK;
  const { checks, calls } = fakes();
  const started = performance.now();
  assert.equal(await checkKind(input('page', 'index.html', many), checks), null);
  assert.equal(calls.ooxml.length, 200);
  assertFails(await run(input('page', 'gone.html', many)), 'K-ENTRY-1', /and more/);
  assert.ok(performance.now() - started < 3000);
});

test('the entry of each standard kind at the limit of what the rule says', async () => {
  // K-PAGE-1 compares the full path, and nothing but the path.
  for (const entry of ['index.html ', ' index.html', 'index.html.', './index.html', 'index.html/', '/index.html', 'INDEX.html', 'index.HTML']) {
    const failure = await run(input('page', entry, { [entry]: PAGE }));
    assert.ok(failure, JSON.stringify(entry));
    assert.ok(failure.rule === 'K-PAGE-1' || failure.rule === 'K-ENTRY-2', `${JSON.stringify(entry)}: ${failure.rule}`);
  }
  // K-TEXT-1 is on the bytes: a mark at the start, null bytes and characters that are not assigned are all valid UTF-8.
  assert.equal(await run(input('page', 'index.html', { 'index.html': new Uint8Array([0xef, 0xbb, 0xbf]) })), null);
  assert.equal(await run(input('code', 'a.txt', { 'a.txt': new Uint8Array([0x00, 0x00, 0xf4, 0x8f, 0xbf, 0xbf]) })), null);
  assertFails(await run(input('code', 'a.txt', { 'a.txt': new Uint8Array([0xf4, 0x90, 0x80, 0x80]) })), 'K-TEXT-1');
  assertFails(await run(input('page', 'index.html', { 'index.html': new Uint8Array([0xc0, 0xbc, 0x73]) })), 'K-TEXT-1', /UTF-8/);
  // K-IMAGE-1 reads the SVG namespace as it is written; K-IMAGE-2 reads only the first bytes.
  assertFails(await run(input('image', 'a.svg', { 'a.svg': '<svg xmlns=" http://www.w3.org/2000/svg "/>' })), 'K-IMAGE-1');
  assert.equal(await run(input('image', 'a.png', { 'a.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) })), null);
  assertFails(await run(input('image', 'a.png', { 'a.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]) })), 'K-IMAGE-2');
  // K-SHEET-1 and K-DIAGRAM-1 take a file with a byte-order mark, as spreadsheet programs write it.
  assert.equal(await run(input('sheet', 'a.csv', { 'a.csv': '﻿"a",b\r\n1,2\r\n' })), null);
  assert.equal(await run(input('diagram', 'a.vl.json', { 'a.vl.json': `﻿${new TextDecoder().decode(VL)}` }, { kinds: ALL_KINDS })), null);
});
