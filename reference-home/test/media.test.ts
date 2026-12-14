// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Media types: each row of the table, the longest-ending rule and the UTF-8 rule.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MEDIA_TABLE, isTextMediaType, isUtf8, mediaTypeOf, tableType } from '../src/media.ts';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const NOT_UTF8 = new Uint8Array([0x66, 0x6f, 0xff, 0x6f]);

// The table of the specification, written a second time here so that a change to the source table shows.
const ROWS: [string[], string][] = [
  [['.html', '.htm'], 'text/html'],
  [['.css'], 'text/css'],
  [['.js', '.mjs'], 'text/javascript'],
  [['.json'], 'application/json'],
  [['.md'], 'text/markdown'],
  [['.txt'], 'text/plain'],
  [['.csv'], 'text/csv'],
  [['.tsv'], 'text/tab-separated-values'],
  [['.xml'], 'application/xml'],
  [['.yaml', '.yml'], 'application/yaml'],
  [['.svg'], 'image/svg+xml'],
  [['.png'], 'image/png'],
  [['.jpg', '.jpeg'], 'image/jpeg'],
  [['.gif'], 'image/gif'],
  [['.webp'], 'image/webp'],
  [['.avif'], 'image/avif'],
  [['.ico'], 'image/x-icon'],
  [['.woff'], 'font/woff'],
  [['.woff2'], 'font/woff2'],
  [['.ttf'], 'font/ttf'],
  [['.otf'], 'font/otf'],
  [['.mp3'], 'audio/mpeg'],
  [['.wav'], 'audio/wav'],
  [['.m4a'], 'audio/mp4'],
  [['.ogg'], 'audio/ogg'],
  [['.mp4'], 'video/mp4'],
  [['.webm'], 'video/webm'],
  [['.mov'], 'video/quicktime'],
  [['.wasm'], 'application/wasm'],
  [['.pdf'], 'application/pdf'],
  [['.zip'], 'application/zip'],
  [['.docx'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  [['.xlsx'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  [['.pptx'], 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  [['.mmd', '.mermaid'], 'application/vnd.mermaid'],
  [['.vl.json'], 'application/vnd.vegalite+json'],
  [['.ipynb'], 'application/x-ipynb+json'],
  [
    ['.jsx', '.tsx', '.ts', '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.cs', '.php', '.swift', '.kt', '.sh', '.sql', '.toml', '.tex'],
    'text/plain',
  ],
];

for (const [endings, type] of ROWS) {
  for (const ending of endings) {
    test(`table: ${ending} is ${type}`, () => {
      assert.equal(tableType(`name${ending}`), type);
      assert.equal(tableType(`folder/sub.folder/name${ending}`), type);
      assert.equal(tableType(`NAME${ending.toUpperCase()}`), type, 'upper case');
      // The table decides, whatever the bytes are.
      assert.equal(mediaTypeOf(`name${ending}`, NOT_UTF8), type);
      assert.equal(mediaTypeOf(`name${ending}`, text('plain text')), type);
    });
  }
}

test('table: the source table has exactly the rows of the specification', () => {
  const expected = new Map(ROWS.flatMap(([endings, type]) => endings.map(ending => [ending, type] as const)));
  assert.equal(MEDIA_TABLE.length, expected.size);
  assert.deepEqual(new Map(MEDIA_TABLE), expected);
  for (const [ending, type] of MEDIA_TABLE) {
    assert.match(ending, /^\.[a-z0-9.]+$/, 'an ending starts with a dot and is lower case');
    assert.equal(type, type.toLowerCase());
    assert.ok(!type.includes(';'), 'no parameters');
  }
});

test('the longest ending that matches wins', () => {
  assert.equal(tableType('chart.vl.json'), 'application/vnd.vegalite+json');
  assert.equal(tableType('data/chart.VL.JSON'), 'application/vnd.vegalite+json');
  assert.equal(tableType('a.b.vl.json'), 'application/vnd.vegalite+json');
  assert.equal(tableType('chart.json'), 'application/json');
  // `vl.json` ends with `.json` but not with `.vl.json`.
  assert.equal(tableType('vl.json'), 'application/json');
  assert.equal(tableType('chartvl.json'), 'application/json');
  assert.equal(tableType('.vl.json'), 'application/vnd.vegalite+json');
});

test('only the end of the file name counts', () => {
  assert.equal(tableType('index.html.md'), 'text/markdown');
  assert.equal(tableType('notes.md.zip'), 'application/zip');
  assert.equal(tableType('report.final.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(tableType('archive.tar.gz'), null);
  assert.equal(tableType('page.html.bak'), null);
  assert.equal(tableType('font.woff2'), 'font/woff2');
  assert.equal(tableType('font.woff'), 'font/woff');
  assert.equal(tableType('a.jsx'), 'text/plain');
  assert.equal(tableType('a.mjs'), 'text/javascript');
  assert.equal(tableType('a.ts'), 'text/plain');
  assert.equal(tableType('a.tsx'), 'text/plain');
});

test('the file name is the last segment of the path', () => {
  assert.equal(tableType('site.html/readme'), null);
  assert.equal(tableType('a.png/b.css'), 'text/css');
  assert.equal(tableType('src/app/main.py'), 'text/plain');
});

test('a file name that is only an ending still ends with it', () => {
  assert.equal(tableType('.html'), 'text/html');
  assert.equal(tableType('docs/.md'), 'text/markdown');
});

test('no ending of the table: null', () => {
  for (const path of ['Makefile', 'LICENSE', 'html', 'a.', 'a..', '.gitignore', 'a.htmlx', 'a.xhtml', 'a.jsonl', 'a.mp', 'a.docm', 'a.xlsm', 'a.pptm', 'a.exe', '']) {
    assert.equal(tableType(path), null, path);
  }
});

test('case: only the letters A to Z fold', () => {
  assert.equal(tableType('A.HtMl'), 'text/html');
  assert.equal(tableType('a.Mermaid'), 'application/vnd.mermaid');
  // U+212A KELVIN SIGN is `k` under the Unicode rules. It is not the letter of `.kt`.
  assert.equal(tableType('a.Kt'), null);
  assert.equal(tableType('a.kt'), 'text/plain');
});

test('any other ending: text/plain when the bytes are valid UTF-8, application/octet-stream when not', () => {
  assert.equal(mediaTypeOf('Makefile', text('all:\n\techo hi\n')), 'text/plain');
  assert.equal(mediaTypeOf('main.zig', text('const std = @import("std");')), 'text/plain');
  assert.equal(mediaTypeOf('notes.unknown', text('café \u{1F600}')), 'text/plain');
  assert.equal(mediaTypeOf('empty', new Uint8Array()), 'text/plain');
  assert.equal(mediaTypeOf('Makefile', NOT_UTF8), 'application/octet-stream');
  assert.equal(mediaTypeOf('data.bin', new Uint8Array([0x00, 0x9f, 0x92, 0x96])), 'application/octet-stream');
  assert.equal(mediaTypeOf('a.htmlx', text('<p>')), 'text/plain');
  // Text that has a null byte is still valid UTF-8.
  assert.equal(mediaTypeOf('data.bin', new Uint8Array([0x61, 0x00, 0x62])), 'text/plain');
});

test('isUtf8', () => {
  assert.equal(isUtf8(new Uint8Array()), true);
  assert.equal(isUtf8(text('plain')), true);
  assert.equal(isUtf8(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])), true, 'a byte-order mark is valid');
  assert.equal(isUtf8(text('\u{10FFFF}')), true, 'the last code point');
  assert.equal(isUtf8(new Uint8Array([0xc3])), false, 'a sequence that stops early');
  assert.equal(isUtf8(new Uint8Array([0x61, 0x80])), false, 'a continuation byte alone');
  assert.equal(isUtf8(new Uint8Array([0xc0, 0x80])), false, 'an overlong form');
  assert.equal(isUtf8(new Uint8Array([0xe0, 0x80, 0xaf])), false, 'an overlong form of three bytes');
  assert.equal(isUtf8(new Uint8Array([0xed, 0xa0, 0x80])), false, 'a surrogate');
  assert.equal(isUtf8(new Uint8Array([0xf4, 0x90, 0x80, 0x80])), false, 'above U+10FFFF');
  assert.equal(isUtf8(new Uint8Array([0xff, 0xfe, 0x61, 0x00])), false, 'UTF-16');
  // A view on a part of a larger buffer is read as that part only.
  const big = new Uint8Array([0xff, 0x61, 0x62, 0xff]);
  assert.equal(isUtf8(big.subarray(1, 3)), true);
});

test('isTextMediaType: the text formats of the table', () => {
  for (const type of ['text/plain', 'text/html', 'text/markdown', 'text/csv', 'text/javascript', 'application/json', 'application/xml',
    'application/yaml', 'application/vnd.mermaid', 'application/vnd.vegalite+json', 'application/x-ipynb+json', 'image/svg+xml']) {
    assert.equal(isTextMediaType(type), true, type);
  }
  for (const type of ['image/png', 'application/octet-stream', 'application/zip', 'application/pdf', 'application/wasm', 'font/woff2', 'audio/mpeg',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '']) {
    assert.equal(isTextMediaType(type), false, type);
  }
});

// ---- review: hostile names, limits, and what the old table gave --------------------------------------------------

test('a hostile file name is answered at once', () => {
  // A path can reach this function before any limit on its length is applied.
  const started = performance.now();
  assert.equal(tableType(`${'.'.repeat(2_000_000)}html`), 'text/html');
  assert.equal(tableType('.'.repeat(2_000_000)), null);
  assert.equal(tableType(`${'a.'.repeat(1_000_000)}vl.json`), 'application/vnd.vegalite+json');
  assert.equal(tableType(`${'a'.repeat(2_000_000)}`), null);
  assert.equal(tableType(`${'x/'.repeat(500_000)}a.MD`), 'text/markdown');
  assert.equal(mediaTypeOf(`${'.'.repeat(2_000_000)}zzz`, text('x')), 'text/plain');
  assert.ok(performance.now() - started < 1500, `took ${performance.now() - started} ms`);
});

test('each row is found at the end of a long name, after other endings of the table', () => {
  for (const [ending, type] of MEDIA_TABLE) {
    assert.equal(tableType(`${'n'.repeat(300)}${ending}`), type, ending);
    for (const [other] of MEDIA_TABLE) {
      // `.vl` + `.json` is the one place where two parts make a longer ending of the table.
      const expected = `${other}${ending}`.endsWith('.vl.json') ? 'application/vnd.vegalite+json' : type;
      assert.equal(tableType(`a${other}${ending}`), expected, `a${other}${ending}`);
    }
  }
});

test('a character after or inside the ending means that the ending does not apply', () => {
  for (const name of ['a.html ', 'a.html.', 'a.html\n', 'a.html\u0000', 'a.html​', 'a.htm​l', 'a．html', 'a.ｈｔｍｌ', 'a.html/',
    'a.html~', 'a.html#x', 'a.html?x=1', 'a.html;x', 'a.html%00', 'a.ſvg', 'a.htmı', 'a. html', 'a.h tml']) {
    assert.equal(tableType(name), null, JSON.stringify(name));
  }
  // The longest ending still wins when the name has an upper-case part and a folder with a dot.
  assert.equal(tableType('v1.2/Chart.Vl.Json'), 'application/vnd.vegalite+json');
  assert.equal(tableType('a.json/chart.vl'), null);
  assert.equal(tableType('a.vl/x.json'), 'application/json');
  // What follows a character that is not part of an ending is read as it is.
  assert.equal(tableType('a.html;.png'), 'image/png');
});

test('the rows the home had before version 0.2 give the same type as before', () => {
  const old = {
    html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', md: 'text/markdown', txt: 'text/plain',
    csv: 'text/csv', xml: 'application/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    avif: 'image/avif', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', mp4: 'video/mp4',
    webm: 'video/webm', wasm: 'application/wasm', pdf: 'application/pdf',
  };
  for (const [ending, type] of Object.entries(old)) {
    assert.equal(tableType(`dir/name.${ending}`), type, ending);
    assert.equal(tableType(`NAME.${ending.toUpperCase()}`), type, ending);
  }
});

test('mediaTypeOf: other encodings and marks, for an ending that is not in the table', () => {
  assert.equal(mediaTypeOf('notes', new Uint8Array([0xef, 0xbb, 0xbf])), 'text/plain', 'only a UTF-8 byte-order mark');
  assert.equal(mediaTypeOf('notes', new Uint8Array([0xff, 0xfe, 0x61, 0x00])), 'application/octet-stream', 'UTF-16, little end first');
  assert.equal(mediaTypeOf('notes', new Uint8Array([0xfe, 0xff, 0x00, 0x61])), 'application/octet-stream', 'UTF-16, big end first');
  assert.equal(mediaTypeOf('notes', new Uint8Array([0x63, 0x61, 0x66, 0xe9])), 'application/octet-stream', 'Latin-1');
  assert.equal(mediaTypeOf('notes', new Uint8Array([0x82, 0xb1, 0x82, 0xf1])), 'application/octet-stream', 'Shift JIS');
  assert.equal(mediaTypeOf('notes', new Uint8Array([0x00, 0x00, 0x00])), 'text/plain', 'null bytes are valid UTF-8');
  // The bytes can be a Buffer, or a view that does not start at the start of its buffer.
  assert.equal(mediaTypeOf('notes', Buffer.from('café', 'utf8')), 'text/plain');
  assert.equal(mediaTypeOf('notes', Buffer.from('café', 'latin1')), 'application/octet-stream');
  const pool = new Uint8Array([0xff, 0xc3, 0xa9, 0xff]);
  assert.equal(mediaTypeOf('notes', new Uint8Array(pool.buffer, 1, 2)), 'text/plain');
  assert.equal(mediaTypeOf('notes', new Uint8Array(pool.buffer, 1, 1)), 'application/octet-stream', 'a view that cuts a character in two');
  // The table wins over the bytes in both directions.
  assert.equal(mediaTypeOf('a.png', text('text')), 'image/png');
  assert.equal(mediaTypeOf('a.txt', new Uint8Array([0xff])), 'text/plain');
});

test('isUtf8: the first and the last sequence of each length, and a long file', () => {
  const valid: number[][] = [
    [0x00], [0x7f], [0xc2, 0x80], [0xdf, 0xbf], [0xe0, 0xa0, 0x80], [0xed, 0x9f, 0xbf], [0xee, 0x80, 0x80], [0xef, 0xbf, 0xbf],
    [0xf0, 0x90, 0x80, 0x80], [0xf4, 0x8f, 0xbf, 0xbf],
  ];
  for (const bytes of valid) assert.equal(isUtf8(Uint8Array.from(bytes)), true, bytes.map(byte => byte.toString(16)).join(' '));
  const invalid: number[][] = [
    [0x80], [0xbf], [0xc0, 0xaf], [0xc1, 0xbf], [0xc2], [0xc2, 0x41], [0xe0, 0x9f, 0xbf], [0xe0, 0xa0], [0xed, 0xa0, 0x80], [0xed, 0xbf, 0xbf],
    [0xf0, 0x8f, 0xbf, 0xbf], [0xf0, 0x90, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xf5, 0x80, 0x80, 0x80], [0xf8, 0x88, 0x80, 0x80, 0x80],
    [0xfc, 0x84, 0x80, 0x80, 0x80, 0x80], [0xfe], [0xff], [0x61, 0xe2, 0x82], [0xe2, 0x82, 0xac, 0xe2],
  ];
  for (const bytes of invalid) assert.equal(isUtf8(Uint8Array.from(bytes)), false, bytes.map(byte => byte.toString(16)).join(' '));
  // A fault in the last byte of a long file is found, and the file is not copied to find it.
  const long = new Uint8Array(8_000_000).fill(0x61);
  assert.equal(isUtf8(long), true);
  long[long.length - 1] = 0xc3;
  assert.equal(isUtf8(long), false);
});

test('isTextMediaType: a name that only looks like a text type', () => {
  for (const type of ['TEXT/HTML', 'text', 'xtext/plain', 'application/jsonx', 'application/json; charset=utf-8', 'image/svg', 'application/xml+zip', ' text/plain']) {
    // Types come from the table, in lower case and with no parameter. These are not types of the table.
    assert.equal(isTextMediaType(type), false, type);
  }
});
