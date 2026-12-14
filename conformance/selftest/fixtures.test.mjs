// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/fixtures.mjs and of the folder fixtures/.
//
//   1. Each builder gives bytes that a small check of its format accepts. The checks in this file are
//      written apart from the builders: magic bytes, the structure of the file, zip files that a second zip
//      library opens, XML that a second scanner reads.
//   2. Each case is what the index says: a valid case breaks no rule of section 5.1 of the specification, and an
//      invalid case breaks exactly the rule in its name.
//   3. The folder fixtures/ on disk is equal to what the builders make, and index.json agrees with it.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import zlib from 'node:zlib';
import { unzipSync } from 'fflate';

import {
  ALL_KINDS, FIXTURES_DIR, FIXTURES_SPEC, FIXTURE_TEXT, OOXML_FORMATS, OOXML_TWISTS, PERMITTED_ENTRY_TYPES, RULES, VEGA_LITE_SCHEMA,
  allCases, avif, bodyChildren, buildFixture, checkFixtures, code, csv, csvProblem, deck, docx, encryptedOfficeFile, fixtureApplies,
  fixtureIndex, fixtureTree, fixturesCommand, gif, htmlPage, jpeg, listFixtures, loadFixture, loadIndex, markdown, mediaTypeOf, mermaid, mp3,
  mp4, ooxml, pdf, png, pptx, rasterSignatureOk, sha256Hex, slideHtml, svg, validityProblems, vegaLite, wasm, wav, webp, writeFixtures,
  xlsx, xmlCheck, zipFile,
} from '../lib/fixtures.mjs';

const temporary = [];
after(async () => {
  for (const folder of temporary) await rm(folder, { recursive: true, force: true });
});

const utf8 = new TextDecoder('utf-8', { fatal: true });
const text = (bytes) => utf8.decode(bytes);
const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const same = (a, b) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

// ---------------------------------------------------------------------------------------------------------
// Small checks, written apart from the builders
// ---------------------------------------------------------------------------------------------------------

/** A second XML scanner: the name of the root element, or an error when the text is not well-formed. */
function xmlRoot(input) {
  const token = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>[]*>|<\/([^\s<>/]+)\s*>|<([^\s<>/!?=]+)((?:\s+[^\s<>/=]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|[^<]+|</g;
  const open = [];
  let root = null;
  let closed = false;
  for (const match of input.matchAll(token)) {
    const [whole, endName, startName, , selfClosing] = match;
    if (whole === '<') throw new Error(`a "<" at character ${match.index} does not start a tag`);
    if (endName !== undefined) {
      if (open.pop() !== endName) throw new Error(`the end tag "${endName}" does not match`);
      if (open.length === 0) closed = true;
    } else if (startName !== undefined) {
      if (closed) throw new Error('a second root element');
      root ??= startName;
      if (selfClosing !== '/') open.push(startName);
      else if (open.length === 0) closed = true;
    } else if (!whole.startsWith('<') && open.length === 0 && whole.trim() !== '') {
      throw new Error('text outside the root element');
    } else if (!whole.startsWith('<') && /&(?!(?:amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)/.test(whole)) {
      throw new Error('a "&" that is not a reference');
    }
  }
  if (root === null) throw new Error('no root element');
  if (open.length > 0) throw new Error(`"${open[open.length - 1]}" is not closed`);
  return root;
}

/** A second CSV reader (RFC 4180): the records, or an error. */
function parseCsv(input) {
  const records = [];
  let record = [];
  let field = '';
  let state = 'start'; // start | plain | quoted | after-quote
  const endField = () => { record.push(field); field = ''; state = 'start'; };
  const endRecord = () => { endField(); records.push(record); record = []; };
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    const lineBreak = c === '\n' || (c === '\r' && input[i + 1] === '\n');
    if (state === 'quoted') {
      if (c !== '"') field += c;
      else if (input[i + 1] === '"') { field += '"'; i++; } else state = 'after-quote';
      continue;
    }
    if (lineBreak) {
      if (c === '\r') i++;
      endRecord();
      continue;
    }
    if (c === ',') { endField(); continue; }
    if (state === 'after-quote') throw new Error('text after a closing quote');
    if (c === '"') {
      if (state !== 'start') throw new Error('a quote in a field that is not quoted');
      state = 'quoted';
      continue;
    }
    field += c;
    state = 'plain';
  }
  if (state === 'quoted') throw new Error('a quoted field is not closed');
  if (state !== 'start' || record.length > 0) endRecord();
  for (const item of records) if (item.length !== records[0].length) throw new Error('records of different lengths');
  return records;
}

/** The boxes at the top level of an ISO base media file: [{ type, size }]. Throws when the sizes are wrong. */
function isoBoxes(bytes) {
  const boxes = [];
  let at = 0;
  while (at < bytes.length) {
    assert.ok(at + 8 <= bytes.length, 'a box header is inside the file');
    let size = view(bytes).getUint32(at);
    const type = ascii(bytes, at + 4, at + 8);
    if (size === 1) size = Number(view(bytes).getBigUint64(at + 8));
    assert.ok(size >= 8 && at + size <= bytes.length, `the box "${type}" is inside the file`);
    boxes.push({ type, size, at });
    at += size;
  }
  return boxes;
}

/** Open an Office file with the second zip library and check the rules of the package format. */
function checkPackage(bytes, format) {
  const info = OOXML_FORMATS[format];
  const parts = unzipSync(bytes);
  const names = Object.keys(parts);
  assert.equal(names[0], '[Content_Types].xml', 'the content types are the first entry');
  const xml = {};
  for (const name of names) {
    if (name.endsWith('.xml') || name.endsWith('.rels')) {
      xml[name] = text(parts[name]);
      assert.doesNotThrow(() => xmlRoot(xml[name]), `"${name}" is well-formed XML`);
    }
  }
  assert.equal(xmlRoot(xml['[Content_Types].xml']), 'Types');
  const attributes = (tag) => Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const defaults = new Map();
  const overrides = new Map();
  for (const tag of xml['[Content_Types].xml'].matchAll(/<(Default|Override)\b[^>]*>/g)) {
    const a = attributes(tag[0]);
    if (tag[1] === 'Default') defaults.set(a.Extension.toLowerCase(), a.ContentType);
    else overrides.set(a.PartName, a.ContentType);
  }
  // Each part has a content type.
  for (const name of names) {
    if (name === '[Content_Types].xml') continue;
    const extension = name.split('.').pop().toLowerCase();
    assert.ok(overrides.has(`/${name}`) || defaults.has(extension), `the part "${name}" has a content type`);
  }
  for (const part of overrides.keys()) assert.ok(names.includes(part.slice(1)), `the override "${part}" names a part of the package`);
  // The root relationship gives the main part, with the content type of the format.
  assert.equal(xmlRoot(xml['_rels/.rels']), 'Relationships');
  const rootRels = [...xml['_rels/.rels'].matchAll(/<Relationship\b[^>]*>/g)].map((m) => attributes(m[0]));
  const office = rootRels.find((rel) => rel.Type.endsWith('/officeDocument'));
  assert.ok(office, 'the package has a relationship to its main part');
  assert.equal(office.Target, info.mainPart);
  assert.equal(overrides.get(`/${info.mainPart}`), info.mainType);
  // Each relationship that is not external names a part of the package, and identifiers are unique.
  const external = [];
  for (const name of names.filter((item) => item.endsWith('.rels'))) {
    const source = name === '_rels/.rels' ? '' : name.replace('_rels/', '').replace(/\.rels$/, '');
    if (source !== '') assert.ok(names.includes(source), `"${name}" belongs to a part of the package`);
    const ids = new Set();
    for (const tag of xml[name].matchAll(/<Relationship\b[^>]*>/g)) {
      const rel = attributes(tag[0]);
      assert.ok(!ids.has(rel.Id), `the identifier "${rel.Id}" is used one time in "${name}"`);
      ids.add(rel.Id);
      if (rel.TargetMode === 'External') {
        external.push({ source: name, ...rel });
        continue;
      }
      const base = source.split('/').slice(0, -1);
      const resolved = rel.Target.startsWith('/') ? rel.Target.slice(1).split('/') : [...base];
      if (!rel.Target.startsWith('/')) {
        for (const segment of rel.Target.split('/')) {
          if (segment === '..') resolved.pop();
          else resolved.push(segment);
        }
      }
      assert.ok(names.includes(resolved.join('/')), `the target "${rel.Target}" of "${name}" is a part of the package`);
    }
  }
  return { parts, names, xml, overrides, defaults, external };
}

function xmlText(xmlString, tagName) {
  return [...xmlString.matchAll(new RegExp(`<${tagName}(?:\\s[^>]*)?>([^<]*)</${tagName}>`, 'g'))].map((m) => m[1].replace(/&amp;/g, '&'));
}

// ---------------------------------------------------------------------------------------------------------
// 1. The builders
// ---------------------------------------------------------------------------------------------------------

test('each builder gives the same bytes on each call', () => {
  const builders = { htmlPage, deck, markdown, csv, mermaid, vegaLite, svg, code, png, jpeg, gif, webp, avif, pdf, mp3, wav, mp4, zipFile, wasm, docx, xlsx, pptx, encryptedOfficeFile };
  for (const [name, build] of Object.entries(builders)) {
    const first = build();
    assert.ok(first instanceof Uint8Array, `${name} gives a byte array`);
    assert.ok(first.length > 0, `${name} gives a file that is not empty`);
    assert.ok(same(first, build()), `${name} gives the same bytes two times`);
  }
  for (const twist of OOXML_TWISTS) {
    const format = twist === 'external-template' ? 'docx' : twist === 'external-workbook' ? 'xlsx' : twist === 'external-video' ? 'pptx' : 'docx';
    assert.ok(same(ooxml(format, { twist }), ooxml(format, { twist })), `the change "${twist}" gives the same bytes two times`);
  }
});

test('the text builders give valid UTF-8 in the form of their format', () => {
  const page = text(htmlPage({ title: 'A title', body: '<p>Body</p>' }));
  assert.match(page, /^<!doctype html>\n<html lang="en">/);
  assert.match(page, /<title>A title<\/title>/);
  assert.match(page, /<body>\n<p>Body<\/p>\n<\/body>\n<\/html>\n$/);

  const document = text(markdown());
  assert.match(document, /^# Fixture document\n/);
  assert.match(document, /\| Paper \|/);
  assert.match(document, /```mermaid\n/);
  assert.match(document, /\$\$\n/);
  assert.match(document, /\[\^1\]: /);
  assert.ok(!document.startsWith('---'), 'a document has no front matter');

  assert.match(text(mermaid()), /^flowchart TD\n/);
  assert.match(text(code()), /def total\(costs\):/);

  const chart = JSON.parse(text(vegaLite()));
  assert.equal(chart.$schema, VEGA_LITE_SCHEMA);
  assert.match(chart.$schema, /\/vega-lite\//);
  assert.equal(chart.data.values.length, 2);
  assert.equal(JSON.parse(text(vegaLite({ dataUrl: 'data/costs.csv' }))).data.url, 'data/costs.csv');
  assert.ok(!('$schema' in JSON.parse(text(vegaLite({ schema: null })))));

  const image = text(svg());
  assert.equal(xmlRoot(image), 'svg');
  assert.match(image, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
});

test('csv() quotes a field only when RFC 4180 makes it necessary, and a second reader gets the same cells', () => {
  const rows = [['item', 'note'], ['Paper', 'The "good" paper'], ['Ink', 'Black, blue'], ['Pens', 'Line one\r\nLine two'], ['Tape', '']];
  const output = text(csv({ rows }));
  assert.deepEqual(parseCsv(output), rows);
  assert.ok(output.includes('"The ""good"" paper"'));
  assert.ok(output.startsWith('item,note\r\nPaper,'));
  assert.ok(output.endsWith('\r\n'));
  assert.ok(!text(csv({ finalEol: false })).endsWith('\n'));
  assert.deepEqual(parseCsv(text(csv({ eol: '\n' }))), [['item', 'cost'], ['Paper', '12'], ['Ink', '30']]);
});

test('deck() gives the deck form: section children of body with ids, a slide size, notes in the sections', () => {
  const html = text(deck());
  assert.match(html, /<meta name="portable-artifact-slide-size" content="1280x720">/);
  assert.match(html, /body \{ margin: 0;/);
  // A check apart from the scanner of the library: with the comments, scripts and styles removed, the body
  // of this deck is only sections that are not nested.
  const body = /<body>\n([\s\S]*)<\/body>/.exec(html)[1];
  const top = body.split(/(?<=<\/section>\n)/);
  assert.equal(top.length, FIXTURE_TEXT.deck.length);
  const ids = top.map((part) => /^<section id="([^"]+)">\n/.exec(part)?.[1]);
  assert.deepEqual(ids, FIXTURE_TEXT.deck.map((slide) => slide.id));
  assert.equal(new Set(ids).size, ids.length);
  top.forEach((part, index) => {
    const slide = FIXTURE_TEXT.deck[index];
    assert.ok(part.includes(`<h1>${slide.title}</h1>`));
    if (slide.notes) assert.ok(part.includes(`<aside data-notes>${slide.notes}</aside>`));
    else assert.ok(!part.includes('data-notes'));
  });
  assert.match(text(deck({ size: '1920x1080' })), /content="1920x1080"/);
  assert.equal(slideHtml({ title: 'No id' }).startsWith('<section>\n'), true);
  assert.equal(slideHtml({ id: '' }).startsWith('<section id="">\n'), true);
  // The scanner of the library gives the same answer.
  assert.deepEqual(bodyChildren(html).map((child) => [child.name, child.attributes.id]), FIXTURE_TEXT.deck.map((slide) => ['section', slide.id]));
});

test('png() gives a PNG file: signature, chunks with a correct CRC, pixel data of the declared size', () => {
  for (const [width, height] of [[1, 1], [4, 4], [3, 7]]) {
    const bytes = png({ width, height, rgb: [1, 2, 3] });
    assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks = [];
    for (let at = 8; at < bytes.length;) {
      const length = view(bytes).getUint32(at);
      const type = ascii(bytes, at + 4, at + 8);
      const data = bytes.subarray(at + 8, at + 8 + length);
      assert.equal(view(bytes).getUint32(at + 8 + length), zlib.crc32(bytes.subarray(at + 4, at + 8 + length)), `the CRC of the chunk ${type}`);
      chunks.push({ type, data });
      at += 12 + length;
    }
    assert.deepEqual(chunks.map((chunk) => chunk.type), ['IHDR', 'IDAT', 'IEND']);
    const header = chunks[0].data;
    assert.equal(view(header).getUint32(0), width);
    assert.equal(view(header).getUint32(4), height);
    assert.deepEqual([...header.subarray(8)], [8, 2, 0, 0, 0]);
    const raw = zlib.inflateSync(chunks[1].data);
    assert.equal(raw.length, height * (1 + 3 * width));
    assert.deepEqual([...raw.subarray(0, 4)], [0, 1, 2, 3]);
  }
  assert.ok(png().length < 80);
  assert.throws(() => png({ width: 400, height: 400 }), /small/);
});

test('jpeg() gives a JPEG file: the segments from the start marker to the end marker', () => {
  const bytes = jpeg();
  assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  const markers = [];
  let at = 2;
  let frame = null;
  for (;;) {
    assert.equal(bytes[at], 0xff, 'a segment starts with FF');
    const marker = bytes[at + 1];
    const length = view(bytes).getUint16(at + 2);
    markers.push(marker);
    if (marker === 0xc0) frame = bytes.subarray(at + 4, at + 2 + length);
    at += 2 + length;
    if (marker === 0xda) break;
  }
  assert.deepEqual(markers, [0xe0, 0xdb, 0xc0, 0xc4, 0xc4, 0xda]);
  assert.equal(ascii(bytes, 6, 10), 'JFIF');
  assert.deepEqual([...frame.subarray(0, 6)], [8, 0, 1, 0, 1, 1], '8 bits, 1 by 1 pixel, one component');
  assert.deepEqual([...bytes.subarray(at)], [0x3f, 0xff, 0xd9], 'one byte of data, then the end marker');
});

test('gif() and webp() give files with the correct header, sizes and end', () => {
  const g = gif();
  assert.equal(ascii(g, 0, 6), 'GIF89a');
  assert.equal(view(g).getUint16(6, true), 1);
  assert.equal(view(g).getUint16(8, true), 1);
  assert.equal(g[13 + 6], 0x2c, 'the image descriptor is after the color table of 2 colors');
  assert.equal(g[g.length - 1], 0x3b);
  assert.equal(g.length, 35);

  const w = webp();
  assert.equal(ascii(w, 0, 4), 'RIFF');
  assert.equal(view(w).getUint32(4, true), w.length - 8);
  assert.equal(ascii(w, 8, 16), 'WEBPVP8L');
  assert.equal(view(w).getUint32(16, true), 13);
  assert.equal(w[20], 0x2f, 'the signature of the lossless format');
  assert.equal(w.length % 2, 0);
});

test('avif() and mp4() give ISO base media files whose boxes fill the file', () => {
  const a = avif();
  const aBoxes = isoBoxes(a);
  assert.deepEqual(aBoxes.map((box) => box.type), ['ftyp', 'meta', 'mdat']);
  assert.equal(ascii(a, 8, 12), 'avif');
  assert.ok(ascii(a, 0, a.length).includes('av01'));
  assert.equal(a.length, 374);

  const m = mp4();
  const mBoxes = isoBoxes(m);
  assert.deepEqual(mBoxes.map((box) => box.type), ['ftyp', 'moov', 'free', 'mdat']);
  assert.equal(ascii(m, 8, 12), 'isom');
  assert.ok(ascii(m, 0, m.length).includes('avc1'));
  assert.equal(m.length, 820);
});

test('wav() and mp3() give sound files with correct headers', () => {
  const w = wav({ samples: 8 });
  assert.equal(ascii(w, 0, 4), 'RIFF');
  assert.equal(view(w).getUint32(4, true), w.length - 8);
  assert.equal(ascii(w, 8, 16), 'WAVEfmt ');
  assert.equal(view(w).getUint16(20, true), 1, 'PCM');
  assert.equal(view(w).getUint16(22, true), 1, 'one channel');
  assert.equal(view(w).getUint32(24, true), 8000);
  assert.equal(view(w).getUint32(28, true), 16000, 'the byte rate is the sample rate times the block size');
  assert.equal(ascii(w, 36, 40), 'data');
  assert.equal(view(w).getUint32(40, true), 16);
  assert.equal(w.length, 60);

  const m = mp3({ frames: 4 });
  // MPEG-2 Layer III, 8 kbit/s, 16 kHz: a frame has 72 * 8000 / 16000 = 36 bytes.
  assert.equal(m.length, 4 * 36);
  for (let at = 0; at < m.length; at += 36) {
    assert.equal(m[at], 0xff);
    assert.equal(m[at + 1] & 0xe0, 0xe0, 'the sync bits');
    assert.equal((m[at + 1] >> 3) & 3, 2, 'MPEG-2');
    assert.equal((m[at + 1] >> 1) & 3, 1, 'Layer III');
    assert.equal(m[at + 2] >> 4, 1, 'the first bit rate of the table');
    assert.equal((m[at + 2] >> 2) & 3, 2, '16 kHz');
  }
});

test('pdf() gives a PDF file whose table of objects has correct offsets', () => {
  const bytes = pdf();
  const latin = ascii(bytes, 0, bytes.length);
  assert.ok(latin.startsWith('%PDF-1.4\n'));
  assert.ok(latin.endsWith('%%EOF\n'));
  assert.ok(bytes[10] >= 0x80, 'the second line has bytes that show that the file is binary');
  const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(latin)[1]);
  assert.equal(latin.slice(start, start + 5), 'xref\n');
  const table = /xref\n0 (\d+)\n((?:\d{10} \d{5} [fn] \n)+)trailer/.exec(latin.slice(start));
  const lines = table[2].match(/[^\n]*\n/g);
  assert.equal(lines.length, Number(table[1]));
  assert.ok(lines.every((line) => line.length === 20), 'each line of the table has 20 bytes');
  lines.slice(1).forEach((line, index) => {
    const offset = Number(line.slice(0, 10));
    assert.ok(latin.slice(offset).startsWith(`${index + 1} 0 obj\n`), `object ${index + 1} is at its offset`);
  });
  const stream = /<< \/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/.exec(latin);
  assert.equal(stream[2].length, Number(stream[1]));
  assert.ok(stream[2].includes(`(${FIXTURE_TEXT.pdf}) Tj`));
  assert.ok(text(pdf({ text: 'A (b) \\ c' }).subarray(0, 9)).startsWith('%PDF'));
  assert.ok(ascii(pdf({ text: 'A (b) c' }), 0, 2000).includes('(A \\(b\\) c) Tj'));
});

test('zipFile() and wasm() give files that open', () => {
  const files = unzipSync(zipFile());
  assert.deepEqual(Object.keys(files), ['hello.txt']);
  assert.equal(text(files['hello.txt']), 'Hello from a zip file.\n');
  assert.deepEqual([...wasm()], [0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
});

test('docx() gives a package with a main part of the document type and the known text', () => {
  const { names, xml, external } = checkPackage(docx(), 'docx');
  assert.deepEqual(names, ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
  assert.equal(xmlRoot(xml['word/document.xml']), 'w:document');
  assert.deepEqual(xmlText(xml['word/document.xml'], 'w:t'), [...FIXTURE_TEXT.docx]);
  assert.deepEqual(external, []);
});

test('xlsx() gives a package with two worksheets, the known cells and one formula', () => {
  const { names, xml, external } = checkPackage(xlsx(), 'xlsx');
  assert.ok(names.includes('xl/worksheets/sheet1.xml') && names.includes('xl/worksheets/sheet2.xml'));
  assert.equal(xmlRoot(xml['xl/workbook.xml']), 'workbook');
  const sheetNames = [...xml['xl/workbook.xml'].matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(sheetNames, FIXTURE_TEXT.xlsx.sheets.map((sheet) => sheet.name));
  const one = xml['xl/worksheets/sheet1.xml'];
  assert.deepEqual(xmlText(one, 't'), ['Item', 'Cost', 'Paper', 'Ink', 'Total']);
  assert.deepEqual(xmlText(one, 'f'), [FIXTURE_TEXT.xlsx.sheets[0].formula]);
  assert.deepEqual(xmlText(one, 'v'), ['12', '30', String(FIXTURE_TEXT.xlsx.sheets[0].formulaValue)]);
  assert.deepEqual(xmlText(xml['xl/worksheets/sheet2.xml'], 't'), ['Fixture note for the second worksheet']);
  assert.deepEqual(external, []);
});

test('pptx() gives a package with two slides, a master, a layout, a theme and the known text', () => {
  const { names, xml, external } = checkPackage(pptx(), 'pptx');
  for (const part of ['ppt/presentation.xml', 'ppt/slideMasters/slideMaster1.xml', 'ppt/slideLayouts/slideLayout1.xml', 'ppt/theme/theme1.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide2.xml']) {
    assert.ok(names.includes(part), `the package has "${part}"`);
  }
  assert.equal((xml['ppt/presentation.xml'].match(/<p:sldId /g) ?? []).length, 2);
  assert.deepEqual(xmlText(xml['ppt/slides/slide1.xml'], 'a:t'), [...FIXTURE_TEXT.pptx[0]]);
  assert.deepEqual(xmlText(xml['ppt/slides/slide2.xml'], 'a:t'), [...FIXTURE_TEXT.pptx[1]]);
  assert.deepEqual(external, []);
});

test('each change of an Office file does what its name says, and nothing more', () => {
  // A hyperlink: the only external relationship is of the hyperlink type.
  for (const format of ['docx', 'xlsx']) {
    const { external } = checkPackage(ooxml(format, { twist: 'hyperlink' }), format);
    assert.equal(external.length, 1);
    assert.ok(external[0].Type.endsWith('/hyperlink'));
  }
  // The content type of the main part.
  for (const format of ['docx', 'xlsx', 'pptx']) {
    const info = OOXML_FORMATS[format];
    const macro = unzipSync(ooxml(format, { twist: 'macro-content-type' }));
    assert.ok(text(macro['[Content_Types].xml']).includes(`PartName="/${info.mainPart}" ContentType="${info.macroType}"`));
    assert.ok(!Object.keys(macro).some((name) => /vbaProject/.test(name)), 'no macro part');
    const template = unzipSync(ooxml(format, { twist: 'template-content-type' }));
    assert.ok(text(template['[Content_Types].xml']).includes(`ContentType="${info.templateType}"`));
    assert.ok(!('[Content_Types].xml' in unzipSync(ooxml(format, { twist: 'no-content-types' }))));
    // A macro part, with the content type of the format without macros for the main part.
    const vba = checkPackage(ooxml(format, { twist: 'vba-project' }), format);
    assert.ok(vba.names.includes(`${info.folder}/vbaProject.bin`));
    assert.equal(vba.overrides.get(`/${info.folder}/vbaProject.bin`), 'application/vnd.ms-office.vbaProject');
    const ole = checkPackage(ooxml(format, { twist: 'ole-object' }), format);
    assert.ok(ole.names.includes(`${info.folder}/embeddings/oleObject1.bin`));
    assert.equal(ole.defaults.get('bin'), 'application/vnd.openxmlformats-officedocument.oleObject');
    const activex = checkPackage(ooxml(format, { twist: 'activex' }), format);
    assert.ok(activex.names.includes(`${info.folder}/activeX/activeX1.xml`) && activex.names.includes(`${info.folder}/activeX/activeX1.bin`));
    const image = checkPackage(ooxml(format, { twist: 'external-image' }), format);
    assert.equal(image.external.length, 1);
    assert.ok(image.external[0].Type.endsWith('/image'));
  }
  const template = checkPackage(docx({ twist: 'external-template' }), 'docx');
  assert.deepEqual(template.external.map((rel) => [rel.source, rel.Type.split('/').pop()]), [['word/_rels/settings.xml.rels', 'attachedTemplate']]);
  const workbook = checkPackage(xlsx({ twist: 'external-workbook' }), 'xlsx');
  assert.deepEqual(workbook.external.map((rel) => [rel.source, rel.Type.split('/').pop()]), [['xl/externalLinks/_rels/externalLink1.xml.rels', 'externalLinkPath']]);
  const video = checkPackage(pptx({ twist: 'external-video' }), 'pptx');
  assert.deepEqual(video.external.map((rel) => [rel.source, rel.Type.split('/').pop()]), [['ppt/slides/_rels/slide1.xml.rels', 'video']]);
  // A chart with its workbook: the workbook is a correct package, not an OLE object.
  for (const format of ['docx', 'xlsx', 'pptx']) {
    const outer = checkPackage(ooxml(format, { twist: 'embedded-workbook' }), format);
    const inner = outer.parts[`${OOXML_FORMATS[format].folder}/embeddings/Microsoft_Excel_Sheet1.xlsx`];
    assert.ok(same(inner, xlsx()));
    checkPackage(inner, 'xlsx');
    assert.deepEqual(outer.external, []);
    assert.ok(!JSON.stringify([...outer.defaults, ...outer.overrides]).includes('oleObject'));
  }
  assert.throws(() => ooxml('odt'), /docx, xlsx or pptx/);
  assert.throws(() => docx({ twist: 'no-such-change' }), /not a change/);
});

test('the encrypted entry of an Office file has the encryption flag in the two headers of the zip file', () => {
  const bytes = docx({ twist: 'zip-encrypted' });
  const name = Buffer.from('word/document.xml');
  const flags = [];
  for (let at = Buffer.from(bytes).indexOf(name); at >= 0; at = Buffer.from(bytes).indexOf(name, at + 1)) {
    const local = view(bytes).getUint32(at - 30, true) === 0x04034b50;
    const central = at >= 46 && view(bytes).getUint32(at - 46, true) === 0x02014b50;
    if (local) flags.push(view(bytes).getUint16(at - 30 + 6, true) & 1);
    else if (central) flags.push(view(bytes).getUint16(at - 46 + 8, true) & 1);
  }
  assert.deepEqual(flags, [1, 1]);
});

test('the Office files for K-OOXML-4 inflate to the size that the caller gives, from a small file', () => {
  const MiB = 1024 * 1024;
  const bySize = docx({ twist: 'unpacked-size', unpackedBytes: 3 * MiB });
  assert.ok(bySize.length < 8000, `a file of ${bySize.length} bytes`);
  const parts = unzipSync(bySize);
  const zeros = parts['word/media/zeros.dat'];
  assert.ok(zeros.length >= 3 * MiB && zeros.length < 3 * MiB + 258);
  assert.ok(zeros.every((byte) => byte === 0));

  // A false size: the two headers declare 100 bytes, and the data inflates to 2 MiB.
  const falseSize = xlsx({ twist: 'declared-size-false', unpackedBytes: 2 * MiB, declaredBytes: 100 });
  const name = Buffer.from('xl/media/zeros.dat');
  const at = Buffer.from(falseSize).indexOf(name);
  assert.equal(view(falseSize).getUint32(at - 30, true), 0x04034b50);
  assert.equal(view(falseSize).getUint32(at - 30 + 22, true), 100, 'the declared size');
  const compressed = view(falseSize).getUint32(at - 30 + 18, true);
  const inflated = zlib.inflateRawSync(falseSize.subarray(at + name.length, at + name.length + compressed));
  assert.ok(inflated.length >= 2 * MiB);

  const many = pptx({ twist: 'many-entries', entries: 40 });
  assert.equal(Object.keys(unzipSync(many)).length, Object.keys(unzipSync(pptx())).length + 40);
});

test('encryptedOfficeFile() gives an OLE compound file with the two streams of an encrypted package', () => {
  const bytes = encryptedOfficeFile();
  assert.deepEqual([...bytes.subarray(0, 8)], [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  assert.equal(bytes.length, 5 * 512);
  assert.equal(view(bytes).getUint16(28, true), 0xfffe, 'the byte order mark');
  assert.equal(view(bytes).getUint16(30, true), 9, 'sectors of 512 bytes');
  const directoryAt = 512 * (1 + view(bytes).getUint32(48, true));
  const names = [0, 1, 2].map((index) => {
    const at = directoryAt + index * 128;
    const length = view(bytes).getUint16(at + 64, true);
    return Buffer.from(bytes.subarray(at, at + length - 2)).toString('utf16le');
  });
  assert.deepEqual(names, ['Root Entry', 'EncryptionInfo', 'EncryptedPackage']);
  assert.ok(!rasterSignatureOk('image/png', bytes));
});

// ---------------------------------------------------------------------------------------------------------
// The checker of the library
// ---------------------------------------------------------------------------------------------------------

test('mediaTypeOf follows the table of the specification: the longest ending, case ignored, UTF-8 for other endings', () => {
  const cases = {
    'index.html': 'text/html', 'INDEX.HTM': 'text/html', 'a/b/report.md': 'text/markdown', 'chart.vl.json': 'application/vnd.vegalite+json',
    'chart.json': 'application/json', 'CHART.VL.JSON': 'application/vnd.vegalite+json', 'flow.mmd': 'application/vnd.mermaid',
    'flow.mermaid': 'application/vnd.mermaid', 'a.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'a.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'a.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'a.ipynb': 'application/x-ipynb+json',
    'a.tsv': 'text/tab-separated-values', 'a.yaml': 'application/yaml', 'a.yml': 'application/yaml', 'a.wav': 'audio/wav', 'a.m4a': 'audio/mp4',
    'a.ogg': 'audio/ogg', 'a.mov': 'video/quicktime', 'a.zip': 'application/zip', 'a.py': 'text/plain', 'a.tsx': 'text/plain', 'a.jpeg': 'image/jpeg',
    'a.jpg': 'image/jpeg', 'a.avif': 'image/avif', 'a.svg': 'image/svg+xml', 'a.pdf': 'application/pdf', 'a.mp3': 'audio/mpeg', 'a.mp4': 'video/mp4',
    'a.wasm': 'application/wasm', 'a.woff2': 'font/woff2', 'a.mjs': 'text/javascript',
  };
  for (const [name, type] of Object.entries(cases)) assert.equal(mediaTypeOf(name), type, name);
  assert.equal(mediaTypeOf('Makefile', new TextEncoder().encode('all:\n')), 'text/plain');
  assert.equal(mediaTypeOf('notes.zzq', new TextEncoder().encode('text')), 'text/plain');
  assert.equal(mediaTypeOf('data.bin', Uint8Array.of(0xff, 0x00)), 'application/octet-stream');
  assert.equal(mediaTypeOf('data.bin'), 'application/octet-stream');
  assert.equal(mediaTypeOf('html'), 'application/octet-stream', 'a name without a dot has no ending');
});

test('the scanners of the library agree with the second scanners of this file', () => {
  const wellFormed = ['<a/>', '<?xml version="1.0"?>\n<a b="1"><c>x &amp; y</c><!-- note --><![CDATA[ <raw> ]]></a>\n', text(svg()), '<x:svg xmlns:x="urn:x"/>'];
  for (const input of wellFormed) {
    assert.equal(xmlCheck(input).ok, true, input);
    assert.doesNotThrow(() => xmlRoot(input), input);
  }
  assert.equal(xmlCheck('<x:svg xmlns:x="urn:x"/>').root, 'svg');
  const broken = ['', 'text', '<a>', '<a></b>', '<a><b></a></b>', '<a/><b/>', '<a b=1/>', '<a b="1" b="2"/>', '<a>&nbsp;</a>', '<a>x & y</a>', 'x<a/>', '<a/>x', '<a><!-- a -- b --></a>', '<a b="<"/>', ' <?xml version="1.0"?><a/>'];
  for (const input of broken) assert.equal(xmlCheck(input).ok, false, JSON.stringify(input));
  assert.equal(xmlCheck('<!DOCTYPE a [<!ENTITY nbsp "&#160;">]><a>&nbsp;</a>').ok, true);

  const goodCsv = ['a,b\r\n1,2\r\n', 'a,b\n1,2', 'a\r\n', '"a ""x""","b\r\nc"\r\n1,2\r\n', 'a,b,c\r\n,,\r\n', ''];
  for (const input of goodCsv) {
    assert.equal(csvProblem(input), null, JSON.stringify(input));
    assert.doesNotThrow(() => parseCsv(input), JSON.stringify(input));
  }
  const badCsv = ['a,b\r\n1\r\n', 'a\r\n1,2\r\n', 'a,b"c\r\n', 'a, "b"\r\n', '"a\r\n', '"a"b\r\n', '"a "b" c"\r\n'];
  for (const input of badCsv) {
    assert.notEqual(csvProblem(input), null, JSON.stringify(input));
    assert.throws(() => parseCsv(input), JSON.stringify(input));
  }

  const children = (html) => bodyChildren(html).map((child) => child.name);
  assert.deepEqual(children('<!doctype html><html><head><title>t</title><style>section{}</style></head><body><section id="a"><div><section></section></div></section><script>var s = "<div>";</script></body></html>'), ['section', 'script']);
  assert.deepEqual(children('<!doctype html><title>t</title><section id=a></section><template><div></div></template>'), ['section', 'template']);
  assert.deepEqual(children('<body><!-- <div></div> --><section id="a"><img src="x.png"><br></section><div></div></body><p>after</p>'), ['section', 'div']);
  assert.deepEqual(bodyChildren('<body><section ID="x" class=\'c\' data-a=b hidden></section></body>')[0].attributes, { id: 'x', class: 'c', 'data-a': 'b', hidden: '' });
});

test('rasterSignatureOk knows each image format of the specification from its first bytes', () => {
  const files = { 'image/png': png(), 'image/jpeg': jpeg(), 'image/gif': gif(), 'image/webp': webp(), 'image/avif': avif() };
  for (const [type, bytes] of Object.entries(files)) {
    for (const [other, otherBytes] of Object.entries(files)) {
      assert.equal(rasterSignatureOk(type, otherBytes), type === other, `${other} bytes as ${type}`);
    }
    assert.equal(rasterSignatureOk(type, new Uint8Array(0)), false);
    assert.equal(rasterSignatureOk(type, bytes.subarray(0, 2)), false);
  }
  assert.equal(rasterSignatureOk('image/webp', wav()), false, 'a WAV file starts with RIFF but is not WebP');
  assert.equal(rasterSignatureOk('image/avif', mp4()), false, 'an MP4 file has an ftyp box but no AVIF brand');
});

// ---------------------------------------------------------------------------------------------------------
// 2. The cases
// ---------------------------------------------------------------------------------------------------------

test('each case has the fields of the index, a name that agrees with them, and small files', () => {
  const names = new Set();
  let total = 0;
  for (const item of allCases()) {
    assert.match(item.name, /^(page|document|slides|sheet|diagram|image|code|file|custom)\/(valid\/[a-z0-9-]+|invalid\/K-[A-Z]+-[0-9]+-[a-z0-9-]+)$/);
    assert.ok(!names.has(item.name), `the name "${item.name}" is used one time`);
    names.add(item.name);
    const [group, validity] = item.name.split('/');
    if (group === 'custom') assert.match(item.kind, /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[a-z][a-z0-9-]*$/, 'a custom kind has the form of the specification');
    else assert.equal(item.kind, group);
    if (item.base !== undefined) assert.ok(group === 'custom' && Object.hasOwn(PERMITTED_ENTRY_TYPES, item.base), 'only a custom kind has a base, and it is a standard kind');
    if (validity === 'valid') assert.equal(item.expect, 'valid');
    else {
      assert.ok(RULES.includes(item.expect), `"${item.expect}" is a rule of the specification`);
      assert.ok(item.name.split('/')[2].startsWith(`${item.expect}-`));
    }
    assert.match(item.design, /^(5(\.[1-5])?|14)$/);
    assert.ok(typeof item.what === 'string' && item.what.length > 20 && !item.what.includes('\n') && item.what.endsWith('.'), `"what" of ${item.name} is one line`);
    assert.ok(['lists', 'lists-kind', 'does-not-list'].includes(item.applies));
    assert.ok(item.title.length >= 1 && item.title.length <= 200);
    assert.ok(item.files.length >= 1);
    const paths = new Set();
    for (const file of item.files) {
      assert.ok(file.bytes instanceof Uint8Array);
      assert.ok(!paths.has(file.path.toLowerCase()), 'no two paths of a case are different only by case');
      paths.add(file.path.toLowerCase());
      assert.ok(!file.path.startsWith('/') && !file.path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'));
      assert.ok(file.bytes.length <= (item.name === 'document/valid/docx-many-items' ? 256 : 64) * 1024, `"${item.name}/${file.path}" has ${file.bytes.length} bytes: keep each fixture file small`);
      total += file.bytes.length;
    }
    const entry = item.files.find((file) => file.path === item.entry);
    assert.equal(item.entry_type, mediaTypeOf(item.entry, entry?.bytes));
    if (item.also) {
      assert.ok(item.expect !== 'valid' && typeof item.also_why === 'string' && item.also_why.length > 20);
      for (const other of item.also) assert.ok(other === 'unsupported' || (RULES.includes(other) && other !== item.expect));
    }
    if (item.expect === 'K-ENTRY-2') assert.ok(item.also.includes('unsupported'), 'a create of a format that is not listed is `unsupported`');
    if (item.start_entry) assert.ok(item.files.some((file) => file.path === item.start_entry), 'the start entry is a file of the case');
    if (item.expect === 'K-OOXML-4') assert.ok(Number.isInteger(item.home_limit.unpacked_bytes) && Number.isInteger(item.home_limit.entries));
  }
  assert.ok(total < 512 * 1024, `the fixture files have ${total} bytes in all`);
});

test('a valid case breaks no rule of section 5.1, and an invalid case breaks exactly the rule in its name', () => {
  for (const item of allCases()) {
    const found = validityProblems(item);
    const rules = [...new Set(found.map((finding) => finding.rule))];
    if (item.expect === 'valid') assert.deepEqual(rules, [], `${item.name} is valid, but the checker found: ${JSON.stringify(found)}`);
    else assert.deepEqual(rules, [item.expect], `${item.name} breaks ${item.expect} and no other rule; the checker found: ${JSON.stringify(found)}`);
    for (const finding of found) {
      assert.ok(typeof finding.message === 'string' && finding.message.length > 10);
    }
  }
});

test('a case with `start_entry` is valid with that entry', () => {
  const cases = allCases().filter((item) => item.start_entry);
  assert.ok(cases.length >= 3);
  for (const item of cases) {
    assert.deepEqual(validityProblems({ ...item, entry: item.start_entry }), [], `${item.name} with the entry "${item.start_entry}"`);
  }
});

test('the text cases are valid UTF-8, and each K-TEXT-1 case is not', () => {
  const textTypes = new Set(['text/html', 'text/markdown', 'text/csv', 'application/vnd.mermaid', 'application/vnd.vegalite+json', 'image/svg+xml', 'text/plain']);
  let invalid = 0;
  for (const item of allCases()) {
    const entry = item.files.find((file) => file.path === item.entry);
    if (!entry) continue;
    if (item.expect === 'K-TEXT-1') {
      assert.throws(() => text(entry.bytes), `${item.name} is not valid UTF-8`);
      invalid++;
    } else if (textTypes.has(item.entry_type) && !item.name.includes('K-IMAGE-2')) {
      assert.doesNotThrow(() => text(entry.bytes), `${item.name} is valid UTF-8`);
    }
  }
  assert.ok(invalid >= 8);
});

test('the second scanners of this file agree with the index for the CSV, SVG and image cases', () => {
  for (const item of allCases()) {
    const entry = item.files.find((file) => file.path === item.entry);
    if (!entry) continue;
    if (item.kind === 'sheet' && item.entry_type === 'text/csv' && item.expect !== 'K-TEXT-1') {
      if (item.expect === 'valid') assert.doesNotThrow(() => parseCsv(text(entry.bytes)), item.name);
      else assert.throws(() => parseCsv(text(entry.bytes)), item.name);
    }
    if (item.kind === 'image' && item.entry_type === 'image/svg+xml' && item.expect !== 'K-TEXT-1') {
      const root = () => xmlRoot(text(entry.bytes));
      if (item.expect === 'valid') assert.equal(root(), 'svg', item.name);
      else if (/-(no-namespace|internal-subset|other-encoding)$/.test(item.name)) {
        // Well-formed, with the root svg: the fault is a different one.
        const source = text(entry.bytes);
        assert.ok(!source.includes('xmlns="http://www.w3.org/2000/svg"') || /<!DOCTYPE[^>]*\[/.test(source) || source.includes('encoding="ISO-8859-1"'), item.name);
      } else {
        let name = null;
        try { name = root(); } catch { name = null; }
        assert.notEqual(name, 'svg', `${item.name}: not well-formed, or the root is not svg`);
      }
    }
    if (item.kind === 'diagram' && item.entry_type === 'application/vnd.vegalite+json' && item.expect !== 'K-TEXT-1') {
      let value;
      try { value = JSON.parse(text(entry.bytes)); } catch { value = undefined; }
      const good = value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.$schema === 'string' && value.$schema.includes('/vega-lite/');
      assert.equal(good, item.expect === 'valid', item.name);
    }
  }
});

test('the Office cases: each valid file is a correct package, and each invalid file has the fault of its name', () => {
  const formatOf = (name) => name.split('.').pop();
  let seen = 0;
  for (const item of allCases()) {
    for (const file of item.files) {
      if (!/\.(docx|xlsx|pptx)$/.test(file.path)) continue;
      seen++;
      const rule = item.expect.startsWith('K-OOXML') ? item.expect : null;
      const format = formatOf(file.path);
      if (rule === null) {
        const { external } = checkPackage(file.bytes, format);
        assert.ok(external.every((rel) => rel.Type.endsWith('/hyperlink')), `${item.name}: only a hyperlink has an external target`);
        continue;
      }
      const slug = item.name.split('/')[2];
      if (slug.includes('embedded-workbook')) {
        // The outer package is correct. The fault is in the workbook.
        const { parts, external } = checkPackage(file.bytes, format);
        assert.deepEqual(external, [], item.name);
        const inner = Object.entries(parts).find(([name]) => name.endsWith('.xlsx'))[1];
        if (rule === 'K-OOXML-3') assert.ok(checkPackage(inner, 'xlsx').external.some((rel) => rel.Type.endsWith('/externalLinkPath')));
        else if (rule === 'K-OOXML-2') assert.ok('xl/vbaProject.bin' in unzipSync(inner));
        else assert.ok(text(unzipSync(inner)['[Content_Types].xml']).includes(OOXML_FORMATS.xlsx.macroType));
        continue;
      }
      if (slug.includes('not-a-zip')) assert.throws(() => unzipSync(file.bytes));
      else if (slug.includes('encrypted-package')) assert.deepEqual([...file.bytes.subarray(0, 4)], [0xd0, 0xcf, 0x11, 0xe0]);
      else if (rule === 'K-OOXML-3') {
        const { external } = checkPackage(file.bytes, format);
        assert.ok(external.some((rel) => !rel.Type.endsWith('/hyperlink')), `${item.name} has an external target that is not a hyperlink`);
      } else if (slug.includes('vba-project') || slug.includes('with-macro')) {
        assert.ok(Object.keys(unzipSync(file.bytes)).some((name) => name.endsWith('/vbaProject.bin')));
      } else if (slug.includes('many-items')) {
        assert.equal(Object.keys(unzipSync(file.bytes)).length, 503);
      }
    }
  }
  assert.ok(seen >= 30);
});

test('the K-OOXML-4 cases have the sizes that the index gives', () => {
  const bySize = buildFixture('document/invalid/K-OOXML-4-unpacked-size');
  const parts = unzipSync(bySize.files[0].bytes);
  const total = Object.values(parts).reduce((sum, part) => sum + part.length, 0);
  assert.equal(total, bySize.home_limit.unpacked_bytes);
  assert.equal(Object.keys(parts).length, bySize.home_limit.entries);
  assert.ok(total > 16 * 1024 * 1024);
  assert.ok(bySize.files[0].bytes.length < 20000);
  const falseSize = buildFixture('document/invalid/K-OOXML-4-declared-size-false');
  assert.equal(falseSize.home_limit.unpacked_bytes, bySize.home_limit.unpacked_bytes);
  // With limits above the sizes of the files, the checker of the library finds no K-OOXML-4 for the first case.
  // The second case has a false size, which is a fault at each limit.
  const high = { ooxmlLimits: { unpackedBytes: 64 * 1024 * 1024, entries: 5000 } };
  assert.deepEqual(validityProblems(bySize, high), []);
  assert.deepEqual(validityProblems(buildFixture('document/valid/docx-many-items')), []);
  assert.deepEqual(validityProblems(buildFixture('document/valid/docx-many-items'), { ooxmlLimits: { entries: 500 } }).map((finding) => finding.rule), ['K-OOXML-4']);
  assert.deepEqual(validityProblems(falseSize, high).map((finding) => finding.rule), ['K-OOXML-4']);
});

test('the checker finds the rules for other lists of a home, and in files that no case has', () => {
  const rules = (artifact, options) => validityProblems(artifact, options).map((finding) => finding.rule);
  const motion = buildFixture('custom/valid/motion-base-page');
  assert.deepEqual(rules(motion, { kinds: { page: ['text/html'] } }), [], 'the list of the base kind is used');
  assert.deepEqual(rules(buildFixture('custom/valid/whiteboard-no-base'), { kinds: { 'com.example/whiteboard': ['text/html'] } }), ['K-ENTRY-2']);
  assert.deepEqual(rules(buildFixture('document/valid/docx'), { kinds: { document: ['text/markdown'] } }), ['K-ENTRY-2']);
  // A fault two levels down.
  const deep = docx({ twist: 'embedded-workbook', embedded: xlsx({ twist: 'embedded-workbook', embedded: xlsx({ twist: 'activex' }) }) });
  assert.deepEqual(rules({ kind: 'document', entry: 'a.docx', files: [{ path: 'a.docx', bytes: deep }] }), ['K-OOXML-2']);
  // The words of the specification: the software that shows an artifact is a host.
  for (const item of allCases()) assert.ok(!/\bviewer|wire version/i.test(JSON.stringify([item.what, item.disputed, item.also_why])), item.name);
});

test('the cases cover each rule, each kind, each format and the odd cases that a home MUST accept', () => {
  const cases = allCases();
  for (const rule of RULES) {
    assert.ok(cases.some((item) => item.expect === rule), `there is an invalid case for ${rule}`);
  }
  const several = { 'K-SLIDES-1': 4, 'K-SLIDES-2': 4, 'K-SHEET-1': 5, 'K-OOXML-2': 5, 'K-OOXML-3': 4, 'K-OOXML-4': 2, 'K-OOXML-1': 4, 'K-IMAGE-1': 4, 'K-IMAGE-2': 5, 'K-TEXT-1': 6, 'K-DIAGRAM-1': 4 };
  for (const [rule, minimum] of Object.entries(several)) {
    const count = cases.filter((item) => item.expect === rule).length;
    assert.ok(count >= minimum, `${rule} has ${count} cases; it has several ways to fail`);
  }
  // A valid case for each kind and each entry format of the specification.
  const valid = cases.filter((item) => item.expect === 'valid');
  for (const [kind, types] of Object.entries(PERMITTED_ENTRY_TYPES)) {
    for (const type of types) assert.ok(valid.some((item) => item.kind === kind && item.entry_type === type), `a valid ${kind} with the entry type ${type}`);
  }
  assert.ok(valid.some((item) => item.kind === 'code'));
  for (const type of ALL_KINDS.file) assert.ok(valid.some((item) => item.kind === 'file' && item.entry_type === type), `a valid file of the type ${type}`);
  for (const ending of ['.jpg', '.jpeg', '.mmd', '.mermaid', '.vl.json', '.svg', '.png', '.webp', '.gif', '.avif', '.docx', '.xlsx', '.pptx', '.csv', '.md']) {
    assert.ok(valid.some((item) => item.entry.toLowerCase().endsWith(ending)), `a valid case with the ending ${ending}`);
  }
  assert.ok(valid.some((item) => item.kind.includes('/') && item.base), 'a valid custom kind with a base');
  assert.ok(valid.some((item) => item.kind.includes('/') && !item.base), 'a valid custom kind without a base');
  assert.ok(cases.some((item) => item.expect === 'K-SLIDES-2' && item.kind.includes('/') && item.base), 'an invalid custom kind with a base: the identifier is that of the check of the base kind');
  // The cases that look odd.
  const entryText = (name) => {
    const item = buildFixture(name);
    return text(item.files.find((file) => file.path === item.entry).bytes);
  };
  assert.match(entryText('page/valid/cross-origin-address'), /src="https:\/\/cdn\.example\//);
  assert.match(entryText('slides/valid/with-script'), /<\/section>\n<script>/);
  assert.match(entryText('sheet/valid/quoted-line-breaks'), /"First line\r\nSecond line"/);
  assert.match(entryText('image/valid/svg-with-script'), /<script>/);
  // A file that is not the entry is also checked.
  assert.ok(cases.some((item) => item.expect.startsWith('K-OOXML') && !/\.(docx|xlsx|pptx)$/.test(item.entry)));
  // The parts of the rules that the task names.
  for (const word of ['div-child', 'duplicate-id', 'missing-id', 'unclosed-quote', 'short-record', 'vba-project', 'ole-object', 'activex', 'external-image', 'encrypted', 'declared-size-false', 'many-items', 'embedded-workbook']) {
    assert.ok(cases.some((item) => item.name.includes(word)), `a case for "${word}"`);
  }
});

test('fixtureApplies tells when a case is a test for a home', () => {
  const home = { page: ['text/html'], document: ['text/markdown'], code: ['text/*'], file: ['application/pdf'] };
  const applies = (name) => fixtureApplies(buildFixture(name), home);
  assert.equal(applies('page/valid/basic').applies, true);
  assert.equal(applies('document/valid/basic').applies, true);
  assert.deepEqual(applies('document/valid/docx'), { applies: false, reason: 'The home does not list "application/vnd.openxmlformats-officedocument.wordprocessingml.document" for the kind "document".' });
  assert.deepEqual(applies('slides/valid/basic'), { applies: false, reason: 'The home does not list the kind "slides".' });
  assert.equal(applies('document/invalid/K-ENTRY-2-entry-is-json').applies, true, 'a type that the kind does not permit: the home lists the kind');
  assert.equal(applies('document/invalid/K-OOXML-2-attached-docx-with-macro').applies, true, 'the entry is Markdown');
  assert.equal(applies('code/valid/python').applies, true);
  assert.equal(applies('code/valid/html-as-code').applies, true, '"text/*" matches text/html');
  assert.equal(applies('file/valid/pdf').applies, true);
  assert.equal(applies('file/valid/mp4').applies, false);
  assert.equal(applies('file/invalid/K-ENTRY-2-wasm').applies, true);
  assert.equal(fixtureApplies(buildFixture('file/invalid/K-ENTRY-2-wasm'), { file: ['application/wasm'] }).applies, false);
  assert.equal(fixtureApplies(buildFixture('page/valid/basic'), undefined).applies, false);
  // The list of `code` is not a pattern: each media type is accepted, and the
  // check for valid UTF-8 finds a binary file.
  assert.equal(applies('code/valid/json-entry').applies, true);
  assert.equal(applies('code/invalid/K-TEXT-1-binary').applies, true);
  assert.equal(buildFixture('code/valid/json-entry').disputed, undefined);
  assert.equal(buildFixture('code/invalid/K-TEXT-1-binary').also, undefined, 'K-ENTRY-2 and `unsupported` are not correct answers for code');
  // ALL_KINDS lists no type of a "does-not-list" case, so each case applies to a home with that map.
  for (const item of allCases()) assert.equal(fixtureApplies(item, ALL_KINDS).applies, true, item.name);
  // A custom kind with a base: a home that lists only the base kind is tested with an import.
  const custom = buildFixture('custom/valid/motion-base-page');
  assert.equal(fixtureApplies(custom, home).applies, false);
  assert.equal(fixtureApplies(custom, home, { operation: 'import' }).applies, true);
  assert.equal(fixtureApplies(custom, { document: ['text/markdown'] }, { operation: 'import' }).applies, false);
  assert.equal(fixtureApplies(buildFixture('custom/valid/whiteboard-no-base'), home, { operation: 'import' }).applies, false);
});

// ---------------------------------------------------------------------------------------------------------
// 3. The folder fixtures/
// ---------------------------------------------------------------------------------------------------------

test('the folder fixtures/ on disk is equal to what the builders make', async () => {
  const result = await checkFixtures();
  assert.deepEqual(result.problems, [], 'Run "pa-conformance fixtures --write" (fixturesCommand of lib/fixtures.mjs) to make the folder again.');
  assert.equal(result.ok, true);
});

test('fixtures/index.json agrees with the files on disk', async () => {
  const index = JSON.parse(await readFile(path.join(FIXTURES_DIR, 'index.json'), 'utf8'));
  assert.deepEqual(index, JSON.parse(JSON.stringify(fixtureIndex())));
  assert.equal(index.spec, FIXTURES_SPEC);
  assert.equal(index.spec, '0.2');
  assert.deepEqual(index.rules, [...RULES]);
  assert.equal(index.cases.length, allCases().length);
  const listed = new Set();
  for (const item of index.cases) {
    for (const field of ['name', 'title', 'kind', 'entry', 'entry_type', 'expect', 'design', 'what', 'applies']) assert.equal(typeof item[field], 'string', `${item.name} has "${field}"`);
    assert.ok(Object.keys(item).every((key) => Object.hasOwn(index.fields, key)), `each field of ${item.name} is described in "fields"`);
    for (const file of item.files) {
      assert.equal(file.file, `${item.name}/${file.path}`);
      const bytes = await readFile(path.join(FIXTURES_DIR, ...file.file.split('/')));
      assert.equal(bytes.length, file.size, file.file);
      assert.equal(sha256Hex(bytes), file.sha256, file.file);
      assert.equal(file.type, mediaTypeOf(file.path, bytes), file.file);
      listed.add(file.file);
    }
  }
  // Each folder of a case is in the index, and has no other file.
  for (const group of ['page', 'document', 'slides', 'sheet', 'diagram', 'image', 'code', 'file', 'custom']) {
    for (const validity of await readdir(path.join(FIXTURES_DIR, group))) {
      assert.ok(['valid', 'invalid'].includes(validity), `fixtures/${group}/${validity}`);
      for (const folder of await readdir(path.join(FIXTURES_DIR, group, validity))) {
        assert.ok(index.cases.some((item) => item.name === `${group}/${validity}/${folder}`), `the folder fixtures/${group}/${validity}/${folder} is a case of the index`);
      }
    }
  }
  assert.equal(listed.size + 2, fixtureTree().size, 'the tree is the listed files, index.json and .gitattributes');
});

test('loadFixture reads a case from disk with the bytes of the builders', async () => {
  for (const name of ['page/valid/with-files', 'document/invalid/K-OOXML-2-vba-project', 'image/valid/avif', 'custom/invalid/K-SLIDES-2-base-slides-duplicate-id', 'page/invalid/K-ENTRY-1-entry-missing']) {
    const onDisk = await loadFixture(name);
    const built = buildFixture(name);
    assert.equal(onDisk.name, name);
    assert.equal(onDisk.kind, built.kind);
    assert.equal(onDisk.base, built.base);
    assert.equal(onDisk.entry, built.entry);
    assert.equal(onDisk.expect, built.expect);
    assert.deepEqual(onDisk.files.map((file) => file.path), built.files.map((file) => file.path));
    onDisk.files.forEach((file, index) => {
      assert.ok(file.bytes instanceof Uint8Array);
      assert.ok(same(file.bytes, built.files[index].bytes), `${name}/${file.path}`);
      assert.equal(file.type, mediaTypeOf(file.path, file.bytes));
    });
  }
  await assert.rejects(loadFixture('page/valid/no-such-case'), /There is no fixture with the name/);
  assert.throws(() => buildFixture('page/valid/no-such-case'), /There is no fixture with the name/);
  assert.ok((await listFixtures({ expect: 'K-ENTRY-2' })).includes('file/invalid/K-ENTRY-2-wasm'));
  assert.equal((await listFixtures({ group: 'custom' })).length, 6);
  assert.equal((await listFixtures({ kind: 'slides', expect: 'valid' })).length, 12);
  assert.equal((await loadIndex()).cases.length, allCases().length);
});

test('writeFixtures makes the folder again, removes old files and leaves the folder of the probe', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-fixtures-'));
  temporary.push(dir);
  // A folder that a different part of the suite owns, and an old case that the builders do not make.
  await mkdir(path.join(dir, 'probe'), { recursive: true });
  await writeFile(path.join(dir, 'probe', 'index.html'), 'the probe page');
  await mkdir(path.join(dir, 'page', 'valid', 'old-case'), { recursive: true });
  await writeFile(path.join(dir, 'page', 'valid', 'old-case', 'index.html'), 'old');

  const written = await writeFixtures({ dir });
  assert.equal(written.cases, allCases().length);
  assert.equal(written.files, fixtureTree().size);
  assert.deepEqual(await checkFixtures({ dir }), { ok: true, problems: [] });
  assert.equal(await readFile(path.join(dir, 'probe', 'index.html'), 'utf8'), 'the probe page');
  await assert.rejects(readFile(path.join(dir, 'page', 'valid', 'old-case', 'index.html')), { code: 'ENOENT' });
  assert.ok((await readFile(path.join(dir, '.gitattributes'), 'utf8')).includes('/page/** -text'));

  // A file that changed, a file that is not there, and a file that the builders do not make.
  await writeFile(path.join(dir, 'page', 'valid', 'basic', 'index.html'), 'changed');
  await unlink(path.join(dir, 'sheet', 'valid', 'basic', 'costs.csv'));
  await writeFile(path.join(dir, 'image', 'valid', 'png', 'extra.txt'), 'extra');
  const check = await checkFixtures({ dir });
  assert.equal(check.ok, false);
  assert.deepEqual(
    check.problems.sort((a, b) => a.path.localeCompare(b.path)),
    [
      { path: 'image/valid/png/extra.txt', problem: 'extra' },
      { path: 'page/valid/basic/index.html', problem: 'different' },
      { path: 'sheet/valid/basic/costs.csv', problem: 'missing' },
    ],
  );
  await assert.rejects(loadFixture('page/valid/basic', { dir }), /is not the file that fixtures\/index\.json describes/);
  await assert.rejects(loadFixture('sheet/valid/basic', { dir }), /is not there/);

  // The command gives the same answers.
  const lines = [];
  const io = { dir, write: (line) => lines.push(line) };
  assert.equal(await fixturesCommand(['--check'], io), 1);
  assert.match(lines.join(''), /different\s+page\/valid\/basic\/index\.html/);
  assert.equal(await fixturesCommand(['--write'], io), 0);
  assert.equal(await fixturesCommand(['--check'], io), 0);
  assert.equal((await loadFixture('page/valid/basic', { dir })).files[0].path, 'index.html');
  assert.equal(await readFile(path.join(dir, 'probe', 'index.html'), 'utf8'), 'the probe page');

  const empty = await mkdtemp(path.join(os.tmpdir(), 'pa-fixtures-empty-'));
  temporary.push(empty);
  await assert.rejects(loadIndex({ dir: empty }), /fixtures --write/);
  const missing = await checkFixtures({ dir: empty });
  assert.equal(missing.problems.length, fixtureTree().size);
  assert.ok(missing.problems.every((problem) => problem.problem === 'missing'));
});

test('fixturesCommand lists the cases and refuses an option that it does not know', async () => {
  const lines = [];
  const io = { stdout: { write: (line) => lines.push(line) } };
  assert.equal(await fixturesCommand(['--list'], io), 0);
  const output = lines.join('');
  for (const item of allCases()) assert.ok(output.includes(item.name));
  assert.match(output, new RegExp(`\\n${allCases().length} cases\\.\\n$`));
  lines.length = 0;
  assert.equal(await fixturesCommand(['--delete-everything'], io), 2);
  assert.match(lines.join(''), /is not an option of this command/);
  lines.length = 0;
  assert.equal(await fixturesCommand(['--help'], io), 0);
  assert.match(lines.join(''), /Usage: pa-conformance fixtures/);
});
