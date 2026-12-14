// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Builders for the fixture files of the conformance suite, and the list of fixture cases.
//
// A fixture case is a small artifact: a kind, an entry and some files. A case is "valid" (a home MUST accept
// it) or it breaks exactly one validity check of section 5.1 of the specification (a home MUST reject it with that
// rule identifier in `invalid_edit.rule`).
//
// This file has five parts:
//   1. Builders for one small file of each format (text formats, images, Office files, media files).
//   2. `validityProblems`: a small checker for the rules of section 5.1. The self tests use it to make sure
//      that each case is what the index says. It is not a model for a home (see its comment).
//   3. The list of cases (`allCases`).
//   4. The folder fixtures/: `writeFixtures` makes it again from the builders, `checkFixtures` compares
//      the folder with the builders, `loadFixture` reads one case from the folder.
//   5. `fixturesCommand`, for `pa-conformance fixtures --write`, `--check` and `--list`.
//
// Each builder gives the same bytes on each computer and on each run: no clock, no random number, no
// compression library on the path to the bytes that are stored on disk.

import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  concatBytes,
  crc32,
  isValidUtf8,
  kindAccepts,
  mediaTypeOf,
  readZip,
  sha256Hex,
  toBytes,
  writeZip,
  zerosEntry,
} from './bundle.mjs';

export { mediaTypeOf, kindAccepts, sha256Hex };

const encoder = new TextEncoder();
const MiB = 1024 * 1024;

/** The folder fixtures/ of the suite. */
export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

/** The version of the specification that the fixtures are for (the value of `spec`). */
export const FIXTURES_SPEC = '0.2';

/**
 * The validity checks for which the suite has files, in the sequence of the page "Kinds". Two checks of that page are
 * not here, because no file can fail them at each home: K-LIMIT-1 (the home selects the limit) and K-CUSTOM-1 (the
 * home publishes its own checks for a custom kind).
 */
export const RULES = Object.freeze([
  'K-ENTRY-1',
  'K-ENTRY-2',
  'K-PAGE-1',
  'K-TEXT-1',
  'K-SLIDES-1',
  'K-SLIDES-2',
  'K-SHEET-1',
  'K-DIAGRAM-1',
  'K-IMAGE-1',
  'K-IMAGE-2',
  'K-OOXML-1',
  'K-OOXML-2',
  'K-OOXML-3',
  'K-OOXML-4',
]);

const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/**
 * The entry media types that the specification permits for each standard kind (page "Kinds").
 * `code` and `file` are not in this map: `code` permits each file that is valid UTF-8, and `file` permits
 * the media types that the home lists.
 */
export const PERMITTED_ENTRY_TYPES = Object.freeze({
  page: ['text/html'],
  document: ['text/markdown', DOCX_TYPE],
  slides: ['text/html', PPTX_TYPE],
  sheet: ['text/csv', XLSX_TYPE],
  diagram: ['application/vnd.mermaid', 'application/vnd.vegalite+json'],
  image: ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'],
});

/**
 * The `kinds` map of a home that lists each kind and each format of the specification, the media types of the
 * `file` fixtures, and the custom kinds of the fixtures. The self tests use it.
 */
export const ALL_KINDS = Object.freeze({
  ...PERMITTED_ENTRY_TYPES,
  code: ['text/*'],
  file: ['application/pdf', 'audio/mpeg', 'audio/wav', 'video/mp4', 'application/zip'],
  'com.example/motion': ['text/html'],
  'com.example/storyboard': ['text/html'],
  'com.example/ledger': ['text/csv'],
  'com.example/whiteboard': ['application/json'],
});

/** Bytes from strings (UTF-8), arrays of numbers and byte arrays, one after the other. */
function bytesOf(...parts) {
  return concatBytes(parts.map((part) => (typeof part === 'string' ? encoder.encode(part) : part instanceof Uint8Array ? part : Uint8Array.from(part))));
}

/** Bytes of a string in which each character is one byte (Latin-1 or Windows-1252 text, or binary data). */
function latin1(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function utf16le(text) {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    out[2 + i * 2] = text.charCodeAt(i) & 0xff;
    out[3 + i * 2] = text.charCodeAt(i) >> 8;
  }
  return out;
}

function fromBase64(text) {
  return new Uint8Array(Buffer.from(text.replace(/\s+/g, ''), 'base64'));
}

function escapeXml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// =========================================================================================================
// 1. Builders
// =========================================================================================================

/**
 * The text that each Office file and the PDF file of the fixtures holds. A test of `artifact_render` with
 * `text/markdown` can look for these strings.
 */
export const FIXTURE_TEXT = Object.freeze({
  docx: Object.freeze(['Portable Artifact fixture document', 'The quick brown fox jumps over the lazy dog.', 'Line three has the number 4096.']),
  xlsx: Object.freeze({
    sheets: Object.freeze([
      Object.freeze({ name: 'Costs', rows: Object.freeze([['Item', 'Cost'], ['Paper', 12], ['Ink', 30], ['Total', '=SUM(B2:B3)']]), formula: 'SUM(B2:B3)', formulaValue: 42 }),
      Object.freeze({ name: 'Notes', rows: Object.freeze([['Fixture note for the second worksheet']]) }),
    ]),
  }),
  pptx: Object.freeze([
    Object.freeze(['Portable Artifact fixture deck', 'The first slide of two.']),
    Object.freeze(['Costs', 'Paper 12, ink 30, total 42.']),
  ]),
  pdf: 'Portable Artifact fixture PDF',
  deck: Object.freeze([
    Object.freeze({ id: 'title', title: 'Fixture deck', text: 'A deck of the conformance suite.', notes: 'Notes for slide 1.' }),
    Object.freeze({ id: 'numbers', title: 'Numbers', text: 'Paper costs 12. Ink costs 30.', notes: 'Notes for slide 2.' }),
    Object.freeze({ id: 'end', title: 'End', text: 'The last slide.' }),
  ]),
});

// --- Text formats ----------------------------------------------------------------------------------------

/** A small, full HTML page. `head` and `body` are HTML text. */
export function htmlPage({ title = 'Fixture page', head = '', body = '<h1>Fixture page</h1>\n<p>This page is a fixture of the Portable Artifact conformance suite.</p>' } = {}) {
  return encoder.encode(
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${title}</title>\n${head ? `${head}\n` : ''}</head>\n<body>\n${body}\n</body>\n</html>\n`,
  );
}

/** One slide of the deck form: a `section` element. `id: undefined` gives a section without an `id`. */
export function slideHtml({ id, title = 'Slide', text = 'Text of the slide.', notes, inner } = {}) {
  const idAttribute = id === undefined ? '' : ` id="${id}"`;
  const content = inner ?? `<h1>${title}</h1>\n<p>${text}</p>\n${notes ? `<aside data-notes>${notes}</aside>\n` : ''}`;
  return `<section${idAttribute}>\n${content}</section>\n`;
}

const DECK_STYLE = `<style>
body { margin: 0; font-family: sans-serif; }
section { box-sizing: border-box; width: 1280px; height: 720px; padding: 64px; overflow: hidden; }
aside[data-notes] { display: none; }
</style>`;

/**
 * A deck in the deck form (design 5.2): one HTML document, each `section` child of `body` is a slide.
 *   slides   [{ id, title, text, notes }]   (default: the three slides of FIXTURE_TEXT.deck)
 *   size     "WIDTHxHEIGHT" for the slide size
 *   head     more HTML for `head`
 *   body     HTML that replaces the content of `body` (for decks that are wrong on purpose)
 *   before, after   HTML to put in `body` before the first slide and after the last one
 */
export function deck({ slides = FIXTURE_TEXT.deck, size = '1280x720', title = 'Fixture deck', head = '', body, before = '', after = '' } = {}) {
  const content = body ?? `${before}${slides.map((slide) => slideHtml(slide)).join('')}${after}`;
  return encoder.encode(
    `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="portable-artifact-slide-size" content="${size}">\n<title>${title}</title>\n${DECK_STYLE}\n${head ? `${head}\n` : ''}</head>\n<body>\n${content}</body>\n</html>\n`,
  );
}

/** A Markdown document with the additions of the specification (table, task list, math, a Mermaid block, a footnote). */
export function markdown({ title = 'Fixture document', extra = '' } = {}) {
  return encoder.encode(
    `# ${title}

This document is a fixture of the Portable Artifact conformance suite.

## Costs

| Item  | Cost |
|-------|-----:|
| Paper |   12 |
| Ink   |   30 |

- [x] Count the paper
- [ ] Count the ink

The total is $12 + 30 = 42$.[^1] ~~The total is 40.~~

$$
\\sum_{i=1}^{2} c_i = 42
$$

\`\`\`mermaid
flowchart LR
  Paper --> Total
  Ink --> Total
\`\`\`

[^1]: The numbers are examples.
${extra}`,
  );
}

function csvField(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A CSV file that obeys RFC 4180. `rows` is an array of arrays; the first row is the header row. */
export function csv({ rows = [['item', 'cost'], ['Paper', 12], ['Ink', 30]], eol = '\r\n', finalEol = true } = {}) {
  const text = rows.map((row) => row.map(csvField).join(',')).join(eol);
  return encoder.encode(finalEol ? `${text}${eol}` : text);
}

/** Mermaid source. */
export function mermaid({ source } = {}) {
  return encoder.encode(source ?? 'flowchart TD\n  A[Draft] --> B{Review}\n  B -->|ok| C[Publish]\n  B -->|changes| A\n');
}

/** The address of the Vega-Lite schema that the valid fixtures name. */
export const VEGA_LITE_SCHEMA = 'https://vega.github.io/schema/vega-lite/v5.json';

/**
 * A Vega-Lite specification. `schema: null` leaves `$schema` out. `dataUrl` replaces the inline data
 * with `data.url`. `value` replaces the full JSON value.
 */
export function vegaLite({ schema = VEGA_LITE_SCHEMA, dataUrl, value } = {}) {
  const spec = value ?? {
    ...(schema === null ? {} : { $schema: schema }),
    description: 'Fixture bar chart',
    data: dataUrl ? { url: dataUrl } : { values: [{ item: 'Paper', cost: 12 }, { item: 'Ink', cost: 30 }] },
    mark: 'bar',
    encoding: {
      x: { field: 'item', type: 'nominal' },
      y: { field: 'cost', type: 'quantitative' },
    },
  };
  return encoder.encode(`${JSON.stringify(spec, null, 2)}\n`);
}

/** A small SVG image. `inner` is more SVG text for the root element; `rootAttributes` replaces its attributes. */
export function svg({ inner = '', prolog = '', rootAttributes = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"' } = {}) {
  return encoder.encode(
    `${prolog}<svg ${rootAttributes}>\n  <title>Fixture image</title>\n  <rect width="64" height="64" fill="#336699"/>\n  <circle cx="32" cy="32" r="20" fill="#ffffff"/>\n${inner}</svg>\n`,
  );
}

/** Plain source code (Python). */
export function code({ source } = {}) {
  return encoder.encode(
    source ??
      '"""A fixture of the Portable Artifact conformance suite."""\n\n\ndef total(costs):\n    return sum(costs)\n\n\nif __name__ == "__main__":\n    print(total([12, 30]))\n',
  );
}

// --- Images ----------------------------------------------------------------------------------------------

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function u32be(value) {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function u32le(value) {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function u16le(value) {
  return [value & 0xff, (value >>> 8) & 0xff];
}

function pngChunk(type, data) {
  const body = bytesOf(type, data);
  return bytesOf(u32be(data.length), body, u32be(crc32(body)));
}

/**
 * A PNG image of one color (8 bits for each of red, green and blue). Default: 1 by 1 pixel, the smallest
 * valid PNG file that this builder can make. The pixel data is in a zlib stream with one "stored" block.
 */
export function png({ width = 1, height = 1, rgb = [0x33, 0x66, 0x99] } = {}) {
  const row = bytesOf([0], ...Array.from({ length: width }, () => rgb));
  const raw = concatBytes(Array.from({ length: height }, () => row));
  if (raw.length > 0xffff) throw new Error('This builder makes only small PNG images.');
  const zlibStream = bytesOf([0x78, 0x01, 0x01], u16le(raw.length), u16le(~raw.length & 0xffff), raw, u32be(adler32(raw)));
  return bytesOf(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk('IHDR', bytesOf(u32be(width), u32be(height), [8, 2, 0, 0, 0])),
    pngChunk('IDAT', zlibStream),
    pngChunk('IEND', new Uint8Array(0)),
  );
}

/** A baseline JPEG image of 1 by 1 gray pixel (159 bytes), with a JFIF header. */
export function jpeg() {
  return bytesOf(
    [0xff, 0xd8], // start of image
    [0xff, 0xe0, 0x00, 0x10], 'JFIF', [0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00], // JFIF header
    [0xff, 0xdb, 0x00, 0x43, 0x00], new Uint8Array(64).fill(1), // one quantization table
    [0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00], // frame: 8 bits, 1 x 1, one component
    [0xff, 0xc4, 0x00, 0x14, 0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00], // Huffman table DC 0: one code
    [0xff, 0xc4, 0x00, 0x14, 0x10, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x00], // Huffman table AC 0: one code
    [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00], // start of scan
    [0x3f], // one block: DC difference 0, end of block, padding
    [0xff, 0xd9], // end of image
  );
}

/** A GIF image of 1 by 1 pixel (35 bytes). */
export function gif() {
  return bytesOf(
    'GIF89a',
    [0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00], // screen: 1 x 1, a color table with 2 colors
    [0x33, 0x66, 0x99, 0xff, 0xff, 0xff], // the 2 colors
    [0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00], // image: 1 x 1 at 0,0
    [0x02, 0x02, 0x44, 0x01, 0x00], // LZW data: clear, color 0, end
    [0x3b], // trailer
  );
}

/** A lossless WebP image of 1 by 1 pixel (34 bytes). */
export function webp() {
  return bytesOf(
    'RIFF', u32le(26), 'WEBP',
    'VP8L', u32le(13),
    [0x2f, 0x00, 0x00, 0x00, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07],
    [0x00], // padding to an even size
  );
}

// An AVIF image of 2 by 2 pixels (374 bytes): an ISO base media file with one AV1 still picture.
const AVIF_BASE64 = `
AAAAIGZ0eXBhdmlmAAAAAE1pUHJhdmlmbWlhZm1pZjEAAAEhbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAA
AAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAAOcGl0bQAAAAAAAQAAACNpaW5mAAAAAAABAAAAFWluZmUC
AAAAAAEAAGF2MDEAAAAAgWlwcnAAAABgaXBjbwAAABNjb2xybmNseAACAAIABoAAAAAMY2xsaQDLAEAAAAAUaXNwZQAAAAAAAAAC
AAAAAgAAAAlpcm90AAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAAZaXBtYQAAAAAAAAABAAEGgQIDBYaEAAAAHmlsb2MA
AAAARAAAAQABAAAAAQAAAVEAAAAlAAAAAW1kYXQAAAAAAAAANRIACgwAAAAABn/8CBAQNCAyExABkgAIIIIgAGjTCciLkmRuEOA=`;

/** An AVIF image of 2 by 2 pixels (374 bytes). */
export function avif() {
  return fromBase64(AVIF_BASE64);
}

// --- Media and other files for the kind `file` -----------------------------------------------------------

/** A PDF file with one page that shows one line of text (FIXTURE_TEXT.pdf). */
export function pdf({ text = FIXTURE_TEXT.pdf } = {}) {
  const escaped = text.replace(/[\\()]/g, (character) => `\\${character}`);
  const stream = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return latin1(out);
}

/** An MP3 file: four frames of silence (MPEG-2 Layer III, 8 kbit/s, 16 kHz, one channel; 144 bytes). */
export function mp3({ frames = 4 } = {}) {
  const frame = new Uint8Array(36);
  frame.set([0xff, 0xf3, 0x18, 0xc0]);
  return concatBytes(Array.from({ length: frames }, () => frame));
}

/** A WAV file: 8 samples of silence (PCM, 16 bits, 8 kHz, one channel; 60 bytes). */
export function wav({ samples = 8 } = {}) {
  const dataBytes = samples * 2;
  return bytesOf(
    'RIFF', u32le(36 + dataBytes), 'WAVE',
    'fmt ', u32le(16), u16le(1), u16le(1), u32le(8000), u32le(16000), u16le(2), u16le(16),
    'data', u32le(dataBytes), new Uint8Array(dataBytes),
  );
}

// An MP4 file with one video frame of 16 by 16 pixels (H.264; 820 bytes).
const MP4_BASE64 = `
AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAALybW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAA+gAAQAAAQAA
AAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAA
AkF0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAA+gAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAA
AAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAPoAAAAAAABAAAAAAG5bWRpYQAAACBtZGhk
AAAAAAAAAAAAAAAAAABAAAAAQABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABZG1p
bmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAASRzdGJsAAAAwHN0c2QA
AAAAAAAAAQAAALBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAA
AAAAAAAAAAAAAAAAAAAAGP//AAAANmF2Y0MBZAAK/+EAGWdkAAqscgRewEQAAAMABAAAAwAIPEiWEYABAAZo6EOPLIv9+PgAAAAA
EHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAAJAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAEAAEAAAAAAHHN0c2MAAAAAAAAAAQAA
AAEAAAABAAAAAQAAABRzdHN6AAAAAAAAABIAAAABAAAAFHN0Y28AAAAAAAAAAQAAAyIAAAA9dWR0YQAAADVtZXRhAAAAAAAAACFo
ZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAAhpbHN0AAAACGZyZWUAAAAabWRhdAAAAA5liIEAAr/+98nvwJ/S4Q==`;

/** An MP4 file with one video frame of 16 by 16 pixels (820 bytes). */
export function mp4() {
  return fromBase64(MP4_BASE64);
}

/** A zip file with one or more text files. `entries` are zip entries for `writeZip` of bundle.mjs. */
export function zipFile({ entries = [{ name: 'hello.txt', bytes: 'Hello from a zip file.\n' }] } = {}) {
  return writeZip(entries);
}

/** A WebAssembly module with no content (8 bytes). */
export function wasm() {
  return bytesOf([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
}

// --- Office files ----------------------------------------------------------------------------------------

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const NS_PACKAGE_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const NS_S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const REL = (name) => `${NS_R}/${name}`;
const MS_REL = (name) => `http://schemas.microsoft.com/office/2006/relationships/${name}`;

/** For each Office format: the main part and its content types. */
export const OOXML_FORMATS = Object.freeze({
  docx: Object.freeze({
    mediaType: DOCX_TYPE,
    folder: 'word',
    mainPart: 'word/document.xml',
    contentPart: 'word/document.xml',
    mainType: `${DOCX_TYPE}.main+xml`,
    macroType: 'application/vnd.ms-word.document.macroEnabled.main+xml',
    templateType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml',
  }),
  xlsx: Object.freeze({
    mediaType: XLSX_TYPE,
    folder: 'xl',
    mainPart: 'xl/workbook.xml',
    contentPart: 'xl/worksheets/sheet1.xml',
    mainType: `${XLSX_TYPE}.main+xml`,
    macroType: 'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
    templateType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml',
  }),
  pptx: Object.freeze({
    mediaType: PPTX_TYPE,
    folder: 'ppt',
    mainPart: 'ppt/presentation.xml',
    contentPart: 'ppt/slides/slide1.xml',
    mainType: `${PPTX_TYPE}.main+xml`,
    macroType: 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml',
    templateType: 'application/vnd.openxmlformats-officedocument.presentationml.template.main+xml',
  }),
});

function relsPartName(part) {
  if (!part) return '_rels/.rels';
  const slash = part.lastIndexOf('/');
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
}

/** The target of a relationship from `sourcePart` to `targetPart`, as a relative path. */
function relativeTarget(sourcePart, targetPart) {
  const from = sourcePart.split('/').slice(0, -1);
  const to = targetPart.split('/');
  let same = 0;
  while (same < from.length && same < to.length - 1 && from[same] === to[same]) same++;
  return [...Array.from({ length: from.length - same }, () => '..'), ...to.slice(same)].join('/');
}

function newPackage(format) {
  return {
    format,
    info: OOXML_FORMATS[format],
    defaults: new Map([
      ['rels', 'application/vnd.openxmlformats-package.relationships+xml'],
      ['xml', 'application/xml'],
    ]),
    overrides: new Map(),
    rels: new Map(), // rels part name -> [{ id, type, target, external }]
    parts: new Map(), // part name -> string | Uint8Array | zip entry options ({ raw, ... })
    contentTypes: true,
    encryptedParts: new Set(),
  };
}

function addRel(pkg, sourcePart, type, target, external = false) {
  const name = relsPartName(sourcePart);
  if (!pkg.rels.has(name)) pkg.rels.set(name, []);
  const list = pkg.rels.get(name);
  const id = `rId${list.length + 1}`;
  list.push({ id, type, target, external });
  return id;
}

function addPart(pkg, name, content, contentType) {
  pkg.parts.set(name, content);
  if (contentType) pkg.overrides.set(`/${name}`, contentType);
}

function contentTypesXml(pkg) {
  const defaults = [...pkg.defaults].map(([extension, type]) => `<Default Extension="${extension}" ContentType="${type}"/>`).join('');
  const overrides = [...pkg.overrides].map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`).join('');
  return `${XML_HEAD}<Types xmlns="${NS_CONTENT_TYPES}">${defaults}${overrides}</Types>`;
}

function relsXml(list) {
  const items = list
    .map((rel) => `<Relationship Id="${rel.id}" Type="${rel.type}" Target="${escapeXml(rel.target)}"${rel.external ? ' TargetMode="External"' : ''}/>`)
    .join('');
  return `${XML_HEAD}<Relationships xmlns="${NS_PACKAGE_RELS}">${items}</Relationships>`;
}

function packageBytes(pkg) {
  const entries = [];
  const push = (name, content) => {
    const entry = content && typeof content === 'object' && !(content instanceof Uint8Array) ? { ...content, name } : { name, bytes: toBytes(content) };
    if (pkg.encryptedParts.has(name)) entry.encrypted = true;
    entries.push(entry);
  };
  if (pkg.contentTypes) push('[Content_Types].xml', contentTypesXml(pkg));
  if (pkg.rels.has('_rels/.rels')) push('_rels/.rels', relsXml(pkg.rels.get('_rels/.rels')));
  for (const [name, content] of pkg.parts) {
    push(name, typeof content === 'function' ? content() : content);
    const rels = relsPartName(name);
    if (pkg.rels.has(rels)) push(rels, relsXml(pkg.rels.get(rels)));
  }
  return writeZip(entries);
}

function docxPackage({ paragraphs = FIXTURE_TEXT.docx } = {}) {
  const pkg = newPackage('docx');
  pkg.bodyExtra = [];
  addPart(
    pkg,
    'word/document.xml',
    () =>
      `${XML_HEAD}<w:document xmlns:w="${NS_W}" xmlns:r="${NS_R}"><w:body>${paragraphs
        .map((text) => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`)
        .join('')}${pkg.bodyExtra.join('')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    pkg.info.mainType,
  );
  addRel(pkg, '', REL('officeDocument'), 'word/document.xml');
  return pkg;
}

function cellXml(reference, value) {
  if (typeof value === 'number') return `<c r="${reference}"><v>${value}</v></c>`;
  if (typeof value === 'object' && value !== null) return `<c r="${reference}"><f>${escapeXml(value.formula)}</f><v>${value.value}</v></c>`;
  return `<c r="${reference}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`;
}

function sheetXml(rows, extra = '') {
  const body = rows
    .map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cellXml(`${String.fromCharCode(65 + c)}${r + 1}`, value)).join('')}</row>`)
    .join('');
  return `${XML_HEAD}<worksheet xmlns="${NS_S}" xmlns:r="${NS_R}"><sheetData>${body}</sheetData>${extra}</worksheet>`;
}

function xlsxPackage({ hidden = [] } = {}) {
  const pkg = newPackage('xlsx');
  pkg.sheetExtra = [];
  const [costs, notes] = FIXTURE_TEXT.xlsx.sheets;
  addPart(
    pkg,
    'xl/workbook.xml',
    `${XML_HEAD}<workbook xmlns="${NS_S}" xmlns:r="${NS_R}"><sheets><sheet name="${costs.name}" sheetId="1" r:id="rId1"/><sheet name="${notes.name}" sheetId="2"${hidden.includes(2) ? ' state="hidden"' : ''} r:id="rId2"/></sheets></workbook>`,
    pkg.info.mainType,
  );
  addRel(pkg, '', REL('officeDocument'), 'xl/workbook.xml');
  addRel(pkg, 'xl/workbook.xml', REL('worksheet'), 'worksheets/sheet1.xml');
  addRel(pkg, 'xl/workbook.xml', REL('worksheet'), 'worksheets/sheet2.xml');
  const worksheetType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
  const costRows = costs.rows.map((row) => row.map((value) => (typeof value === 'string' && value.startsWith('=') ? { formula: costs.formula, value: costs.formulaValue } : value)));
  addPart(pkg, 'xl/worksheets/sheet1.xml', () => sheetXml(costRows, pkg.sheetExtra.join('')), worksheetType);
  addPart(pkg, 'xl/worksheets/sheet2.xml', sheetXml(notes.rows), worksheetType);
  return pkg;
}

const EMPTY_SHAPE_TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

function themeXml() {
  const color = (name, value) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
  const colors = [
    color('dk1', '000000'), color('lt1', 'FFFFFF'), color('dk2', '1F2937'), color('lt2', 'F3F4F6'),
    color('accent1', '336699'), color('accent2', '993366'), color('accent3', '669933'),
    color('accent4', '996633'), color('accent5', '339966'), color('accent6', '663399'),
    color('hlink', '0563C1'), color('folHlink', '954F72'),
  ].join('');
  const font = (name) => `<a:${name}><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:${name}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const line = `<a:ln w="9525">${fill}</a:ln>`;
  const effect = '<a:effectStyle><a:effectLst/></a:effectStyle>';
  return `${XML_HEAD}<a:theme xmlns:a="${NS_A}" name="Fixture"><a:themeElements><a:clrScheme name="Fixture">${colors}</a:clrScheme><a:fontScheme name="Fixture">${font('majorFont')}${font('minorFont')}</a:fontScheme><a:fmtScheme name="Fixture"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${line.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${effect.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

function slideXml(lines, hidden = false) {
  const paragraphs = lines.map((text) => `<a:p><a:r><a:rPr lang="en-US"/><a:t>${escapeXml(text)}</a:t></a:r></a:p>`).join('');
  const shape = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Text 1"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="10363200" cy="2743200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
  return `${XML_HEAD}<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"${hidden ? ' show="0"' : ''}><p:cSld><p:spTree>${EMPTY_SHAPE_TREE}${shape}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function pptxPackage({ slides = FIXTURE_TEXT.pptx, hidden = [] } = {}) {
  const pkg = newPackage('pptx');
  const ns = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
  const type = (name) => `application/vnd.openxmlformats-officedocument.presentationml.${name}+xml`;
  const slideIds = slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`).join('');
  addPart(
    pkg,
    'ppt/presentation.xml',
    `${XML_HEAD}<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    pkg.info.mainType,
  );
  addRel(pkg, '', REL('officeDocument'), 'ppt/presentation.xml');
  addRel(pkg, 'ppt/presentation.xml', REL('slideMaster'), 'slideMasters/slideMaster1.xml');
  slides.forEach((_, index) => addRel(pkg, 'ppt/presentation.xml', REL('slide'), `slides/slide${index + 1}.xml`));
  addRel(pkg, 'ppt/presentation.xml', REL('theme'), 'theme/theme1.xml');
  addPart(
    pkg,
    'ppt/slideMasters/slideMaster1.xml',
    `${XML_HEAD}<p:sldMaster ${ns}><p:cSld><p:spTree>${EMPTY_SHAPE_TREE}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    type('slideMaster'),
  );
  addRel(pkg, 'ppt/slideMasters/slideMaster1.xml', REL('slideLayout'), '../slideLayouts/slideLayout1.xml');
  addRel(pkg, 'ppt/slideMasters/slideMaster1.xml', REL('theme'), '../theme/theme1.xml');
  addPart(
    pkg,
    'ppt/slideLayouts/slideLayout1.xml',
    `${XML_HEAD}<p:sldLayout ${ns} type="blank"><p:cSld name="Blank"><p:spTree>${EMPTY_SHAPE_TREE}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    type('slideLayout'),
  );
  addRel(pkg, 'ppt/slideLayouts/slideLayout1.xml', REL('slideMaster'), '../slideMasters/slideMaster1.xml');
  addPart(pkg, 'ppt/theme/theme1.xml', themeXml(), 'application/vnd.openxmlformats-officedocument.theme+xml');
  slides.forEach((lines, index) => {
    const part = `ppt/slides/slide${index + 1}.xml`;
    addPart(pkg, part, slideXml(lines, hidden.includes(index + 1)), type('slide'));
    addRel(pkg, part, REL('slideLayout'), '../slideLayouts/slideLayout1.xml');
  });
  return pkg;
}

// The first bytes of an OLE compound file, for the parts that stand for a macro project or an OLE object.
function oleStub(label) {
  const out = new Uint8Array(64);
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  out.set(encoder.encode(label).subarray(0, 48), 16);
  return out;
}

/**
 * The changes that make an Office file a different case. Two are valid: `hyperlink` and `embedded-workbook`
 * (a chart with its .xlsx workbook in the package; the option `embedded` replaces the workbook, so that a test
 * can put a workbook with a fault there). Each other one breaks one rule of section 5.1:
 *   K-OOXML-1   no-content-types, macro-content-type, template-content-type
 *   K-OOXML-2   vba-project, ole-object, activex, zip-encrypted
 *   K-OOXML-3   external-image, external-template (docx), external-workbook (xlsx), external-video (pptx)
 *   K-OOXML-4   unpacked-size, declared-size-false, many-entries
 */
const TWISTS = {
  hyperlink(pkg) {
    const part = pkg.info.contentPart;
    const id = addRel(pkg, part, REL('hyperlink'), 'https://www.example.com/', true);
    if (pkg.format === 'docx') {
      pkg.bodyExtra.push(`<w:p><w:hyperlink r:id="${id}"><w:r><w:t>Example link</w:t></w:r></w:hyperlink></w:p>`);
    } else if (pkg.format === 'xlsx') {
      pkg.sheetExtra.push(`<hyperlinks><hyperlink ref="A2" r:id="${id}"/></hyperlinks>`);
    }
  },
  'embedded-workbook'(pkg, options) {
    const chart = `${pkg.info.folder}/charts/chart1.xml`;
    const workbook = `${pkg.info.folder}/embeddings/Microsoft_Excel_Sheet1.xlsx`;
    pkg.defaults.set('xlsx', XLSX_TYPE);
    addPart(
      pkg,
      chart,
      `${XML_HEAD}<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:chart><c:plotArea><c:layout/><c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/><c:val><c:numRef><c:f>Costs!$B$2:$B$3</c:f></c:numRef></c:val></c:ser></c:pieChart></c:plotArea></c:chart><c:externalData r:id="rId1"/></c:chartSpace>`,
      'application/vnd.openxmlformats-officedocument.drawingml.chart+xml',
    );
    addRel(pkg, chart, REL('package'), relativeTarget(chart, workbook));
    addPart(pkg, workbook, options.embedded ?? ooxml('xlsx'));
    addRel(pkg, pkg.info.contentPart, REL('chart'), relativeTarget(pkg.info.contentPart, chart));
  },
  'no-content-types'(pkg) {
    pkg.contentTypes = false;
  },
  'macro-content-type'(pkg) {
    pkg.overrides.set(`/${pkg.info.mainPart}`, pkg.info.macroType);
  },
  'template-content-type'(pkg) {
    pkg.overrides.set(`/${pkg.info.mainPart}`, pkg.info.templateType);
  },
  'vba-project'(pkg) {
    const part = `${pkg.info.folder}/vbaProject.bin`;
    addPart(pkg, part, oleStub('macro project (stub)'), 'application/vnd.ms-office.vbaProject');
    addRel(pkg, pkg.info.mainPart, MS_REL('vbaProject'), relativeTarget(pkg.info.mainPart, part));
  },
  'ole-object'(pkg) {
    const part = `${pkg.info.folder}/embeddings/oleObject1.bin`;
    pkg.defaults.set('bin', 'application/vnd.openxmlformats-officedocument.oleObject');
    addPart(pkg, part, oleStub('embedded OLE object (stub)'));
    addRel(pkg, pkg.info.contentPart, REL('oleObject'), relativeTarget(pkg.info.contentPart, part));
  },
  activex(pkg) {
    const xmlPart = `${pkg.info.folder}/activeX/activeX1.xml`;
    const binPart = `${pkg.info.folder}/activeX/activeX1.bin`;
    addPart(
      pkg,
      xmlPart,
      `${XML_HEAD}<ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" xmlns:r="${NS_R}" ax:classid="{8BD21D10-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistStorage" r:id="rId1"/>`,
      'application/vnd.ms-office.activeX+xml',
    );
    addRel(pkg, xmlPart, MS_REL('activeXControlBinary'), 'activeX1.bin');
    addPart(pkg, binPart, oleStub('ActiveX control (stub)'), 'application/vnd.ms-office.activeX');
    addRel(pkg, pkg.info.contentPart, REL('control'), relativeTarget(pkg.info.contentPart, xmlPart));
  },
  'zip-encrypted'(pkg) {
    pkg.encryptedParts.add(pkg.info.mainPart);
  },
  'external-image'(pkg) {
    addRel(pkg, pkg.info.contentPart, REL('image'), 'https://tracker.example/pixel.png', true);
  },
  'external-template'(pkg) {
    const part = 'word/settings.xml';
    addPart(
      pkg,
      part,
      `${XML_HEAD}<w:settings xmlns:w="${NS_W}" xmlns:r="${NS_R}"><w:attachedTemplate r:id="rId1"/></w:settings>`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml',
    );
    addRel(pkg, part, REL('attachedTemplate'), 'https://files.example/template.dotm', true);
    addRel(pkg, pkg.info.mainPart, REL('settings'), 'settings.xml');
  },
  'external-workbook'(pkg) {
    const part = 'xl/externalLinks/externalLink1.xml';
    addPart(
      pkg,
      part,
      `${XML_HEAD}<externalLink xmlns="${NS_S}" xmlns:r="${NS_R}"><externalBook r:id="rId1"><sheetNames><sheetName val="Sheet1"/></sheetNames></externalBook></externalLink>`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml',
    );
    addRel(pkg, part, REL('externalLinkPath'), 'https://files.example/other.xlsx', true);
    addRel(pkg, pkg.info.mainPart, REL('externalLink'), 'externalLinks/externalLink1.xml');
  },
  'external-video'(pkg) {
    addRel(pkg, pkg.info.contentPart, REL('video'), 'https://media.example/clip.mp4', true);
  },
  'unpacked-size'(pkg, options) {
    pkg.defaults.set('dat', 'application/octet-stream');
    const part = `${pkg.info.folder}/media/zeros.dat`;
    const entry = zerosEntry(part, options.unpackedBytes ?? 16 * MiB);
    pkg.unpackedBytes = entry.realSize;
    pkg.parts.set(part, { raw: entry.raw });
  },
  'declared-size-false'(pkg, options) {
    pkg.defaults.set('dat', 'application/octet-stream');
    const part = `${pkg.info.folder}/media/zeros.dat`;
    const entry = zerosEntry(part, options.unpackedBytes ?? 16 * MiB, { declaredSize: options.declaredBytes ?? 64 });
    pkg.unpackedBytes = entry.realSize;
    pkg.parts.set(part, { raw: entry.raw });
  },
  'many-entries'(pkg, options) {
    const count = options.entries ?? 500;
    const width = String(count).length;
    for (let i = 1; i <= count; i++) pkg.parts.set(`customXml/i${String(i).padStart(width, '0')}.xml`, '<a/>');
  },
};

/** The names of the changes that `docx`, `xlsx` and `pptx` accept as `twist`. */
export const OOXML_TWISTS = Object.freeze(Object.keys(TWISTS));

/**
 * An Office file: 'docx', 'xlsx' or 'pptx'. Without options: a small valid file whose text is in
 * FIXTURE_TEXT. Options:
 *   twist           one name of OOXML_TWISTS, or a list of names
 *   unpackedBytes   for 'unpacked-size' and 'declared-size-false': the size of the content when it is not
 *                   compressed (a part of zero bytes; the file grows by about 1 KiB for each MiB)
 *   declaredBytes   for 'declared-size-false': the false size that the zip file declares (default 64)
 *   entries         for 'many-entries': the number of parts to add
 *   embedded        for 'embedded-workbook': the bytes of the workbook (default: a valid one)
 *   hidden          for an .xlsx or .pptx file: the numbers of the worksheets (only 2) or of the slides that are hidden
 * A test of K-OOXML-4 calls this with numbers above the limits of the home under test.
 */
export function ooxml(format, options = {}) {
  const make = { docx: docxPackage, xlsx: xlsxPackage, pptx: pptxPackage }[format];
  if (!make) throw new Error(`"${format}" is not docx, xlsx or pptx.`);
  const pkg = make(options);
  const twists = options.twist === undefined ? [] : Array.isArray(options.twist) ? options.twist : [options.twist];
  for (const twist of twists) {
    if (!TWISTS[twist]) throw new Error(`"${twist}" is not a change for an Office file. The changes are: ${OOXML_TWISTS.join(', ')}.`);
    TWISTS[twist](pkg, options);
  }
  return packageBytes(pkg);
}

/** A .docx file. See `ooxml`. */
export const docx = (options) => ooxml('docx', options);
/** An .xlsx file with two worksheets and one formula. See `ooxml`. */
export const xlsx = (options) => ooxml('xlsx', options);
/** A .pptx file with two slides. See `ooxml`. */
export const pptx = (options) => ooxml('pptx', options);

/**
 * An Office file with a password, as Office writes it: not a zip file, but an OLE compound file with the
 * streams "EncryptionInfo" and "EncryptedPackage" (2560 bytes). The streams hold filler, not a real cipher
 * text.
 */
export function encryptedOfficeFile() {
  const SECTOR = 512;
  const FREE = 0xffffffff;
  const END = 0xfffffffe;
  const header = new Uint8Array(SECTOR);
  const hv = new DataView(header.buffer);
  header.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  hv.setUint16(24, 0x003e, true); // minor version
  hv.setUint16(26, 0x0003, true); // major version
  hv.setUint16(28, 0xfffe, true); // byte order
  hv.setUint16(30, 9, true); // sectors of 512 bytes
  hv.setUint16(32, 6, true); // mini sectors of 64 bytes
  hv.setUint32(44, 1, true); // one FAT sector
  hv.setUint32(48, 1, true); // the directory starts in sector 1
  hv.setUint32(56, 4096, true); // streams below 4096 bytes are in the mini stream
  hv.setUint32(60, 2, true); // the mini FAT starts in sector 2
  hv.setUint32(64, 1, true); // one mini FAT sector
  hv.setUint32(68, END, true); // no DIFAT sector
  hv.setUint32(72, 0, true);
  for (let i = 0; i < 109; i++) hv.setUint32(76 + 4 * i, i === 0 ? 0 : FREE, true);

  const table = (values) => {
    const sector = new Uint8Array(SECTOR);
    const view = new DataView(sector.buffer);
    for (let i = 0; i < SECTOR / 4; i++) view.setUint32(4 * i, values[i] ?? FREE, true);
    return sector;
  };
  const fat = table([0xfffffffd, END, END, END]); // sector 0: FAT, 1: directory, 2: mini FAT, 3: mini stream
  const miniFat = table([END, 2, END]); // EncryptionInfo: mini sector 0. EncryptedPackage: mini sectors 1 and 2.

  const directory = new Uint8Array(SECTOR);
  const dv = new DataView(directory.buffer);
  const entry = (index, name, type, color, right, child, start, size) => {
    const at = index * 128;
    for (let i = 0; i < name.length; i++) dv.setUint16(at + 2 * i, name.charCodeAt(i), true);
    dv.setUint16(at + 64, name ? (name.length + 1) * 2 : 0, true);
    directory[at + 66] = type;
    directory[at + 67] = color;
    dv.setUint32(at + 68, FREE, true); // left
    dv.setUint32(at + 72, right, true);
    dv.setUint32(at + 76, child, true);
    dv.setUint32(at + 116, start, true);
    dv.setUint32(at + 120, size, true);
  };
  entry(0, 'Root Entry', 5, 1, FREE, 1, 3, 192);
  entry(1, 'EncryptionInfo', 2, 1, 2, FREE, 0, 64);
  entry(2, 'EncryptedPackage', 2, 0, FREE, FREE, 1, 128);
  entry(3, '', 0, 0, FREE, FREE, 0, 0);

  const miniStream = new Uint8Array(SECTOR);
  miniStream.set([0x04, 0x00, 0x04, 0x00, 0x40, 0x00, 0x00, 0x00]); // EncryptionInfo: version 4.4
  miniStream.set(encoder.encode('<encryption/>'), 8);
  new DataView(miniStream.buffer).setUint32(64, 120, true); // EncryptedPackage: the size of the package
  for (let i = 72; i < 192; i++) miniStream[i] = (i * 73 + 41) & 0xff;
  return concatBytes([header, fat, directory, miniFat, miniStream]);
}

// =========================================================================================================
// 2. A small checker for the rules of section 5.1
// =========================================================================================================

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);
const HEAD_ELEMENTS = new Set(['title', 'meta', 'link', 'base', 'style', 'script', 'noscript', 'template']);

/**
 * The element children of `body` of an HTML document: [{ name, attributes }].
 * This is a small scanner for the fixtures of the suite, not an HTML parser: it knows comments, raw text
 * elements, void elements and the start of `body` without a tag, and nothing more. A home MUST use a parser
 * that obeys the HTML standard.
 */
export function bodyChildren(html) {
  return scanBody(html).children;
}

/** -> { children, text }   text: true when there is text directly in `body` that is not white space. */
function scanBody(html) {
  const children = [];
  let directText = false;
  const stack = [];
  const headStack = [];
  let inBody = false;
  let done = false;
  let at = 0;
  const attributePattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const startTag = (name, attributeText) => {
    if (!inBody) {
      if (headStack.length > 0) {
        if (!VOID_ELEMENTS.has(name)) headStack.push(name);
        return;
      }
      if (name === 'html' || name === 'head') return;
      if (name === 'body') {
        inBody = true;
        return;
      }
      if (HEAD_ELEMENTS.has(name)) {
        if (!VOID_ELEMENTS.has(name)) headStack.push(name);
        return;
      }
      inBody = true; // the first element that is not for `head` starts `body`
    } else if (name === 'body' || name === 'html') {
      return;
    }
    if (stack.length === 0) {
      const attributes = {};
      for (const match of attributeText.matchAll(attributePattern)) {
        const key = match[1].toLowerCase();
        if (!(key in attributes)) attributes[key] = match[2] ?? match[3] ?? match[4] ?? '';
      }
      children.push({ name, attributes });
    }
    if (!VOID_ELEMENTS.has(name)) stack.push(name);
  };
  const endTag = (name) => {
    if (!inBody) {
      const index = headStack.lastIndexOf(name);
      if (index >= 0) headStack.length = index;
      return;
    }
    if (name === 'body' || name === 'html') {
      done = true;
      return;
    }
    const index = stack.lastIndexOf(name);
    if (index >= 0) stack.length = index;
  };
  while (at < html.length && !done) {
    const open = html.indexOf('<', at);
    const text = html.slice(at, open < 0 ? html.length : open);
    if (!inBody && headStack.length === 0 && text.trim() !== '' && at > 0) inBody = true;
    if (inBody && stack.length === 0 && text.trim() !== '') directText = true;
    if (open < 0) break;
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      at = close < 0 ? html.length : close + 3;
      continue;
    }
    if (html[open + 1] === '!' || html[open + 1] === '?') {
      const close = html.indexOf('>', open);
      at = close < 0 ? html.length : close + 1;
      continue;
    }
    const end = /^<\/([a-zA-Z][^\s/>]*)[^>]*>/.exec(html.slice(open, open + 256));
    if (end) {
      endTag(end[1].toLowerCase());
      at = open + end[0].length;
      continue;
    }
    const start = /^<([a-zA-Z][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(html.slice(open));
    if (!start) {
      at = open + 1;
      continue;
    }
    const name = start[1].toLowerCase();
    at = open + start[0].length;
    startTag(name, start[2]);
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const close = html.toLowerCase().indexOf(`</${name}`, at);
      at = close < 0 ? html.length : close;
    }
  }
  // A parser puts the text after </body> in `body`.
  if (done && html.slice(at).replace(/<!--[\s\S]*?-->|<[^>]*>/g, '').trim() !== '') directText = true;
  return { children, text: directText };
}

/**
 * A check that some text is well-formed XML: { ok, root, error }. `root` is the name of the root element
 * without its prefix. A small checker for the fixtures of the suite: it reads no DTD, so with a DOCTYPE it
 * accepts each entity name.
 */
export function xmlCheck(input) {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const NAME = '[A-Za-z_:\\u0080-\\uffff][A-Za-z0-9_:.\\-\\u0080-\\uffff]*';
  const startPattern = new RegExp(`<(${NAME})((?:\\s+${NAME}\\s*=\\s*(?:"[^<"]*"|'[^<']*'))*)\\s*(/?)>`, 'y');
  const endPattern = new RegExp(`</(${NAME})\\s*>`, 'y');
  const attributePattern = new RegExp(`(${NAME})\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'g');
  const stack = [];
  let root = null;
  let rootClosed = false;
  let hasDoctype = false;
  let internalSubset = false;
  let namespace = null;
  const encoding = /^<\?xml\s[^>]*?\sencoding\s*=\s*["']([^"']*)["']/.exec(text)?.[1] ?? null;
  let at = 0;
  const fail = (error) => ({ ok: false, root, error });
  const referencesOk = (chunk) => {
    for (const match of chunk.matchAll(/&([^;&<\s]*;?)/g)) {
      const body = match[1];
      if (/^#[0-9]+;$/.test(body) || /^#x[0-9A-Fa-f]+;$/.test(body)) continue;
      if (/^(amp|lt|gt|quot|apos);$/.test(body)) continue;
      if (hasDoctype && new RegExp(`^${NAME};$`).test(body)) continue;
      return false;
    }
    return true;
  };
  while (at < text.length) {
    if (text[at] !== '<') {
      const next = text.indexOf('<', at);
      const chunk = text.slice(at, next < 0 ? text.length : next);
      if (stack.length === 0) {
        if (chunk.trim() !== '') return fail('there is text outside the root element');
      } else if (!referencesOk(chunk)) {
        return fail('a "&" does not start a valid reference');
      }
      at = next < 0 ? text.length : next;
      continue;
    }
    if (text.startsWith('<?', at)) {
      const close = text.indexOf('?>', at + 2);
      if (close < 0) return fail('a processing instruction is not closed');
      if (/^<\?xml[\s?]/.test(text.slice(at, at + 6)) && at !== 0) return fail('the XML declaration is not at the start');
      at = close + 2;
      continue;
    }
    if (text.startsWith('<!--', at)) {
      const close = text.indexOf('-->', at + 4);
      if (close < 0) return fail('a comment is not closed');
      if (text.slice(at + 4, close).includes('--')) return fail('a comment has "--" in it');
      at = close + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', at)) {
      if (stack.length === 0) return fail('a CDATA section is outside the root element');
      const close = text.indexOf(']]>', at + 9);
      if (close < 0) return fail('a CDATA section is not closed');
      at = close + 3;
      continue;
    }
    if (text.startsWith('<!DOCTYPE', at)) {
      if (root) return fail('the DOCTYPE is after the root element');
      let depth = 0;
      let quote = null;
      let j = at + 9;
      for (; j < text.length; j++) {
        const character = text[j];
        if (quote) {
          if (character === quote) quote = null;
        } else if (character === '"' || character === "'") quote = character;
        else if (character === '[') { depth++; internalSubset = true; }
        else if (character === ']') depth--;
        else if (character === '>' && depth === 0) break;
      }
      if (j >= text.length) return fail('the DOCTYPE is not closed');
      hasDoctype = true;
      at = j + 1;
      continue;
    }
    endPattern.lastIndex = at;
    const end = endPattern.exec(text);
    if (end) {
      if (stack.length === 0 || stack[stack.length - 1] !== end[1]) return fail(`the end tag "${end[1]}" does not match the open element`);
      stack.pop();
      if (stack.length === 0) rootClosed = true;
      at = endPattern.lastIndex;
      continue;
    }
    startPattern.lastIndex = at;
    const start = startPattern.exec(text);
    if (!start) return fail(`the markup at character ${at} is not a valid tag`);
    if (rootClosed) return fail('there is more than one root element');
    const names = new Set();
    for (const attribute of start[2].matchAll(attributePattern)) {
      if (names.has(attribute[1])) return fail(`the attribute "${attribute[1]}" is there two times`);
      names.add(attribute[1]);
      if (!referencesOk(attribute[2] ?? attribute[3] ?? '')) return fail('a "&" in an attribute does not start a valid reference');
    }
    if (root === null) {
      const [prefix, local] = start[1].includes(':') ? start[1].split(':') : [null, start[1]];
      root = local;
      for (const attribute of start[2].matchAll(attributePattern)) if (attribute[1] === (prefix === null ? 'xmlns' : `xmlns:${prefix}`)) namespace = attribute[2] ?? attribute[3];
    }
    if (start[3] === '/') {
      if (stack.length === 0) rootClosed = true;
    } else {
      stack.push(start[1]);
    }
    at = startPattern.lastIndex;
  }
  if (root === null) return fail('there is no root element');
  if (stack.length > 0) return fail(`the element "${stack[stack.length - 1]}" is not closed`);
  return { ok: true, root, namespace, encoding, internalSubset, error: null };
}

/**
 * Why CSV text breaks the quote rules of RFC 4180 or has records of different lengths, or null.
 * A line break is CR LF or LF.
 */
export function csvProblem(text) {
  const counts = [];
  let at = 0;
  let fields = 0;
  const length = text.length;
  while (at < length) {
    // One field starts here.
    if (text[at] === '"') {
      at++;
      for (;;) {
        const quote = text.indexOf('"', at);
        if (quote < 0) return `record ${counts.length + 1} has a quoted field that is not closed`;
        if (text[quote + 1] === '"') {
          at = quote + 2;
          continue;
        }
        at = quote + 1;
        break;
      }
      if (at < length && text[at] !== ',' && text[at] !== '\n' && !(text[at] === '\r' && text[at + 1] === '\n')) {
        return `record ${counts.length + 1} has text after the closing quote of a field`;
      }
    } else {
      while (at < length && text[at] !== ',' && text[at] !== '\n' && !(text[at] === '\r' && text[at + 1] === '\n')) {
        if (text[at] === '"') return `record ${counts.length + 1} has a quote in a field that does not start with a quote`;
        at++;
      }
    }
    fields++;
    if (at >= length) {
      counts.push(fields);
      fields = 0;
      break;
    }
    if (text[at] === ',') {
      at++;
      if (at >= length) {
        counts.push(fields + 1); // an empty last field
        fields = 0;
      }
      continue;
    }
    at += text[at] === '\r' ? 2 : 1;
    counts.push(fields);
    fields = 0;
  }
  for (let i = 1; i < counts.length; i++) {
    if (counts[i] !== counts[0]) return `record ${i + 1} has ${counts[i]} fields, and record 1 has ${counts[0]}`;
  }
  return null;
}

function startsWith(bytes, signature, offset = 0) {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) if (bytes[offset + i] !== signature[i]) return false;
  return true;
}

const ascii = (text) => Array.from(text, (character) => character.charCodeAt(0));

/** True when the first bytes of a file agree with a media type of a raster image. */
export function rasterSignatureOk(mediaType, bytes) {
  switch (mediaType) {
    case 'image/png':
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case 'image/gif':
      return startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'));
    case 'image/webp':
      return startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8);
    case 'image/avif': {
      if (!startsWith(bytes, ascii('ftyp'), 4)) return false;
      const size = Math.min(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0), bytes.length);
      for (let at = 8; at + 4 <= size; at += at === 8 ? 8 : 4) {
        if (startsWith(bytes, ascii('avif'), at) || startsWith(bytes, ascii('avis'), at)) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

/** The limits that `validityProblems` uses for K-OOXML-4 when the caller gives none. */
export const DEFAULT_OOXML_LIMITS = Object.freeze({ unpackedBytes: 8 * MiB, entries: 2000 });

// `totals` has the content and the entries of the outer file and of each file in it, because K-OOXML-4 counts them
// together. With limits.alone, the checker counts each file alone: a self test uses it for a home with that fault.
function ooxmlProblems(path, bytes, limits, depth = 0, totals = { unpacked: 0, entries: 0 }) {
  const format = path.toLowerCase().split('.').pop();
  const info = OOXML_FORMATS[format];
  const found = [];
  const add = (rule, message) => found.push({ rule, path, message });
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    add('K-OOXML-2', 'The file is an OLE compound file, which is how Office stores a file with a password.');
    return found;
  }
  const zip = readZip(bytes, { maxFileBytes: limits.unpackedBytes, maxBundleBytes: limits.unpackedBytes, maxEntries: 1000000 });
  const codes = new Set(zip.problems.map((problem) => problem.code));
  if (codes.has('not-a-zip') || codes.has('zip64')) {
    add('K-OOXML-1', 'The file is not a zip package.');
    return found;
  }
  totals.unpacked += zip.entries.reduce((sum, entry) => sum + (entry.bytes?.length ?? 0), 0);
  totals.entries += zip.entries.length;
  if (depth > 0 && !limits.alone && (totals.unpacked > limits.unpackedBytes || totals.entries > limits.entries)) add('K-OOXML-4', 'The content or the entries of the outer file and of the files in it are over the limit together.');
  if (zip.entries.length > limits.entries) add('K-OOXML-4', `The package has ${zip.entries.length} entries.`);
  if (codes.has('too-large') || codes.has('declared-size-false')) add('K-OOXML-4', 'The content of the package, when it is not compressed, is over the limit or larger than the zip file declares.');
  if (codes.has('encrypted-entry')) add('K-OOXML-2', 'An entry of the package is encrypted.');
  const utf8 = new TextDecoder();
  const partText = (name) => {
    const entry = zip.entries.find((item) => item.name === name);
    return entry?.bytes ? utf8.decode(entry.bytes) : null;
  };
  const contentTypes = partText('[Content_Types].xml');
  if (contentTypes === null) {
    if (!zip.entries.some((item) => item.name === '[Content_Types].xml')) add('K-OOXML-1', 'The package has no [Content_Types].xml.');
  } else {
    const rootRels = partText('_rels/.rels') ?? '';
    const office = [...rootRels.matchAll(/<Relationship\b[^>]*>/g)].find((tag) => /Type="[^"]*\/officeDocument"/.test(tag[0]));
    const target = office ? /Target="\/?([^"]*)"/.exec(office[0])?.[1] : null;
    const override = target ? new RegExp(`<Override\\b[^>]*PartName="/${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>`).exec(contentTypes) : null;
    const mainType = override ? /ContentType="([^"]*)"/.exec(override[0])?.[1] : null;
    if (mainType !== info.mainType) add('K-OOXML-1', `The main part has the content type "${mainType}", not "${info.mainType}".`);
    if (/vnd\.ms-office\.vbaProject/.test(contentTypes)) add('K-OOXML-2', 'The package declares a macro part.');
    if (/officedocument\.oleObject|vnd\.ms-office\.activeX/.test(contentTypes)) add('K-OOXML-2', 'The package declares an OLE or ActiveX part.');
  }
  for (const entry of zip.entries) {
    if (/(^|\/)vbaProject\.bin$/i.test(entry.name) && !found.some((item) => item.message.includes('macro'))) add('K-OOXML-2', 'The package has a macro part (vbaProject).');
    if (!entry.name.endsWith('.rels') || !entry.bytes) continue;
    for (const tag of utf8.decode(entry.bytes).matchAll(/<Relationship\b[^>]*>/g)) {
      if (/TargetMode="External"/.test(tag[0]) && !/Type="[^"]*\/hyperlink"/.test(tag[0])) {
        add('K-OOXML-3', `"${entry.name}" has a relationship with an external target that is not a hyperlink.`);
      }
    }
  }
  // The checks apply also to an Office file in the package, for example the workbook of a chart.
  for (const entry of zip.entries) {
    if (!entry.bytes || !/\.(docx|xlsx|pptx)$/i.test(entry.name) || depth >= 4) continue;
    for (const item of ooxmlProblems(entry.name, entry.bytes, limits, depth + 1, totals)) add(item.rule, `In the embedded file "${entry.name}": ${item.message}`);
  }
  // One finding for each rule is sufficient.
  return found.filter((item, index) => found.findIndex((other) => other.rule === item.rule) === index);
}

/**
 * The validity checks of section 5.1 of the specification, for one artifact:
 *   artifact   { kind, base, entry, files: [{ path, bytes }] }
 *   options    kinds        the `kinds` map of the home (default ALL_KINDS)
 *              ooxmlLimits  { unpackedBytes, entries } for K-OOXML-4 (default DEFAULT_OOXML_LIMITS)
 * Result: [{ rule, path, message }], empty when the artifact is valid. For a custom kind with `base`, a finding
 * of a check of the base kind has the rule of that check.
 *
 * The self tests of the suite use this checker to make sure that each fixture is what the index says, and
 * the test home can use it. It is not a model for a home: its HTML and XML scanners know only the forms that
 * the fixtures use.
 */
export function validityProblems(artifact, options = {}) {
  const kinds = options.kinds ?? ALL_KINDS;
  const limits = { ...DEFAULT_OOXML_LIMITS, ...(options.ooxmlLimits ?? {}) };
  const custom = artifact.kind.includes('/');
  const kind = custom ? artifact.base : artifact.kind;
  const found = [];
  const add = (rule, path, message) => found.push({ rule, path, message });
  const files = artifact.files.map((file) => ({ path: file.path, bytes: toBytes(file.bytes) }));
  const entry = files.find((file) => file.path === artifact.entry);

  if (!entry) {
    add('K-ENTRY-1', artifact.entry, `The entry file "${artifact.entry}" is not in the artifact.`);
  } else if (kind) {
    const type = mediaTypeOf(entry.path, entry.bytes);
    const text = isValidUtf8(entry.bytes) ? new TextDecoder().decode(entry.bytes) : null;
    const deckForm = kind === 'slides' && type === 'text/html';
    if (kind === 'file') {
      if (!kindAccepts(kinds, 'file', type)) add('K-ENTRY-2', entry.path, `The home does not list the media type "${type}" for the kind "file".`);
    } else if (kind === 'code') {
      if (text === null) add('K-TEXT-1', entry.path, 'The entry is not valid UTF-8.');
    } else {
      const permitted = PERMITTED_ENTRY_TYPES[kind] ?? [];
      if (!permitted.includes(type)) add('K-ENTRY-2', entry.path, `The kind "${kind}" does not permit an entry of the media type "${type}".`);
      else if (!kindAccepts(kinds, artifact.kind, type, artifact.base)) {
        add('K-ENTRY-2', entry.path, `The home does not list the media type "${type}" for the kind "${artifact.kind}".`);
      }
      if ((kind === 'page' || deckForm) && entry.path !== 'index.html') add('K-PAGE-1', entry.path, 'The path of the entry is not "index.html".');
      const textFormat = ['text/html', 'text/markdown', 'text/csv', 'application/vnd.mermaid', 'application/vnd.vegalite+json', 'image/svg+xml'].includes(type);
      if (textFormat && permitted.includes(type) && text === null) {
        add('K-TEXT-1', entry.path, 'The entry is not valid UTF-8.');
      } else if (text !== null && permitted.includes(type)) {
        if (deckForm) {
          const { children, text: directText } = scanBody(text);
          const other = children.find((child) => !['section', 'script', 'style', 'template'].includes(child.name));
          const sections = children.filter((child) => child.name === 'section');
          if (other) add('K-SLIDES-1', entry.path, `An element child of body is a "${other.name}" element.`);
          else if (sections.length === 0) add('K-SLIDES-1', entry.path, 'No child of body is a section element.');
          else if (directText) add('K-SLIDES-1', entry.path, 'There is text directly in body.');
          const ids = new Set();
          for (const section of sections) {
            const id = section.attributes.id;
            if (id === undefined || id === '') {
              add('K-SLIDES-2', entry.path, 'A section child of body has no id, or an empty id.');
              break;
            }
            if (ids.has(id)) {
              add('K-SLIDES-2', entry.path, `Two section children of body have the id "${id}".`);
              break;
            }
            ids.add(id);
          }
        }
        if (type === 'text/csv') {
          const why = csvProblem(text);
          if (why) add('K-SHEET-1', entry.path, `The CSV file is not valid: ${why}.`);
        }
        if (type === 'application/vnd.vegalite+json') {
          let value;
          try {
            value = JSON.parse(text);
          } catch {
            value = undefined;
          }
          if (value === null || typeof value !== 'object' || Array.isArray(value)) add('K-DIAGRAM-1', entry.path, 'The entry is not a JSON object.');
          else if (typeof value.$schema !== 'string' || !/^https?:\/\/vega\.github\.io\/schema\/vega-lite\/v[0-9]+(\.[0-9]+){0,2}(-[0-9A-Za-z.-]+)?\.json$/.test(value.$schema)) add('K-DIAGRAM-1', entry.path, 'The entry has no "$schema" string that names a Vega-Lite schema.');
        }
        if (type === 'image/svg+xml') {
          const result = xmlCheck(text);
          if (!result.ok) add('K-IMAGE-1', entry.path, `The entry is not well-formed XML: ${result.error}.`);
          else if (result.root !== 'svg') add('K-IMAGE-1', entry.path, `The root element is "${result.root}", not "svg".`);
          else if (result.namespace !== 'http://www.w3.org/2000/svg') add('K-IMAGE-1', entry.path, 'The root element is not in the SVG namespace.');
          else if (result.internalSubset) add('K-IMAGE-1', entry.path, 'The DOCTYPE has an internal subset.');
          else if (result.encoding !== null && !/^utf-?8$/i.test(result.encoding)) add('K-IMAGE-1', entry.path, 'The XML declaration gives an encoding that is not UTF-8.');
        }
      }
      if (type.startsWith('image/') && type !== 'image/svg+xml' && permitted.includes(type) && !rasterSignatureOk(type, entry.bytes)) {
        add('K-IMAGE-2', entry.path, `The first bytes of the entry do not agree with the media type "${type}".`);
      }
    }
  } else {
    // A custom kind without `base`: the only check that this checker knows is the list of the home.
    const type = mediaTypeOf(entry.path, entry.bytes);
    if (!kindAccepts(kinds, artifact.kind, type)) add('K-ENTRY-2', entry.path, `The home does not list the media type "${type}" for the kind "${artifact.kind}".`);
  }
  for (const file of files) {
    if (/\.(docx|xlsx|pptx)$/i.test(file.path)) found.push(...ooxmlProblems(file.path, file.bytes, limits));
  }
  return found;
}

// =========================================================================================================
// 3. The cases
// =========================================================================================================

const INVALID_BYTE = [0xff];
const ALSO_UNSUPPORTED =
  'The page "Kinds" says that `artifact_create` of a format that the home does not list is `unsupported`, and the page "Operations" puts that check before the validity checks. A test of `artifact_create` accepts the two answers. An edit that sets `entry` (see `start_entry`) gives the rule.';

let cachedCases = null;

function buildCases() {
  const cases = [];
  /**
   * add('page/valid/basic', { kind, entry, files: { path: bytes }, expect, what, ... })
   * Optional: base, also, also_why, disputed, start_entry, applies, home_limit, text, parts,
   * recommended_warning, design.
   */
  const add = (name, spec) => {
    const [group, validity, slug] = name.split('/');
    const files = Object.entries(spec.files).map(([path, value]) => ({ path, bytes: toBytes(value) }));
    const expect = spec.expect ?? 'valid';
    if ((validity === 'valid') !== (expect === 'valid')) throw new Error(`${name}: the folder and "expect" do not agree.`);
    if (validity === 'invalid' && !slug.startsWith(`${expect}-`)) throw new Error(`${name}: the folder name does not start with the rule.`);
    const entryFile = files.find((file) => file.path === spec.entry);
    cases.push({
      name,
      group,
      title: `Fixture ${name}`,
      kind: spec.kind,
      ...(spec.base ? { base: spec.base } : {}),
      entry: spec.entry,
      entry_type: mediaTypeOf(spec.entry, entryFile?.bytes),
      files,
      expect,
      design: spec.design ?? '5.1',
      what: spec.what,
      applies: spec.applies ?? 'lists',
      ...(spec.also ? { also: spec.also, also_why: spec.also_why } : {}),
      ...(spec.disputed ? { disputed: spec.disputed } : {}),
      ...(spec.start_entry ? { start_entry: spec.start_entry } : {}),
      ...(spec.home_limit ? { home_limit: spec.home_limit } : {}),
      ...(spec.recommended_warning ? { recommended_warning: true } : {}),
      ...(spec.text ? { text: spec.text } : {}),
      ...(spec.parts ? { parts: spec.parts } : {}),
    });
  };
  const deckText = FIXTURE_TEXT.deck.flatMap((slide) => [slide.title, slide.text, ...(slide.notes ? [slide.notes] : [])]);
  const docxText = [...FIXTURE_TEXT.docx];
  const xlsxText = ['Item', 'Cost', 'Paper', 'Ink', 'Total', 'SUM(B2:B3)', 'Fixture note for the second worksheet'];
  const pptxText = FIXTURE_TEXT.pptx.flat();
  const page = htmlPage();

  // ----- page -------------------------------------------------------------------------------------------
  add('page/valid/basic', {
    kind: 'page', entry: 'index.html', files: { 'index.html': page },
    what: 'A small page in one file.',
  });
  add('page/valid/with-files', {
    kind: 'page', entry: 'index.html',
    files: {
      'index.html': htmlPage({
        title: 'Page with files',
        head: '<link rel="stylesheet" href="assets/style.css">',
        body: '<h1>Page with files</h1>\n<p id="total">The total is not calculated yet.</p>\n<script src="assets/app.js"></script>',
      }),
      'assets/style.css': 'body { font-family: sans-serif; margin: 2rem; }\n@media (prefers-color-scheme: dark) { body { background: #111827; color: #f9fafb; } }\n',
      'assets/app.js': "fetch('data.json').then(function (response) { return response.json(); }).then(function (data) {\n  var total = data.costs.reduce(function (sum, item) { return sum + item.cost; }, 0);\n  document.getElementById('total').textContent = 'The total is ' + total + '.';\n});\n",
      'data.json': '{\n  "costs": [\n    { "item": "Paper", "cost": 12 },\n    { "item": "Ink", "cost": 30 }\n  ]\n}\n',
      'CONTEXT.md': '# Purpose\n\nA fixture page of the conformance suite.\n\n# Structure\n\nThe numbers are in `data.json`. The layout is in `index.html`.\n\n# Rules\n\nKeep the file names.\n',
    },
    what: 'A page with a style sheet, a script, a data file and a context file, with relative links between them.',
  });
  add('page/valid/cross-origin-address', {
    kind: 'page', entry: 'index.html', recommended_warning: true,
    files: {
      'index.html': htmlPage({
        title: 'Page with addresses on different origins',
        head: '<link rel="stylesheet" href="https://cdn.example/styles/site.css">\n<script src="https://cdn.example/lib/chart.js"></script>',
        body: '<h1>Page with addresses on different origins</h1>\n<img src="https://images.example/photo.png" alt="A photo on a different origin">\n<script>\nfetch(\'https://api.example/data.json\').then(function (response) { return response.json(); });\n</script>',
      }),
    },
    what: 'The page refers to a style sheet, a script, an image and data on different origins. A home MUST accept it; the specification recommends a warning.',
  });
  add('page/valid/odd-markup', {
    kind: 'page', entry: 'index.html',
    files: {
      'index.html': '<title>Page with odd markup</title>\n<h1>No doctype, no html, head or body tags\n<p>A paragraph that is not closed\n<table><tr><td>A cell<td>A second cell\n<form action="/submit" method="post"><input name="q"><button>Send</button></form>\n<script>\ntry { localStorage.setItem("visits", "1"); document.cookie = "a=b"; } catch (error) { /* the sandbox gives no storage */ }\n</script>\n',
    },
    what: 'The page has no doctype and elements that are not closed, a form, and a script that uses localStorage and a cookie. The format rules for authors are not validity checks: a home MUST accept it.',
  });
  add('page/valid/utf8-bom', {
    kind: 'page', entry: 'index.html',
    files: { 'index.html': bytesOf([0xef, 0xbb, 0xbf], htmlPage({ title: 'Page with a byte order mark', body: '<h1>Page with a byte order mark</h1>\n<p>Caf\u00e9, na\u00efve, \u65e5\u672c\u8a9e, \ud83d\ude80.</p>' })) },
    what: 'The entry starts with the UTF-8 byte order mark and has characters that are not ASCII. It is valid UTF-8.',
  });
  add('page/valid/empty-entry', {
    kind: 'page', entry: 'index.html', files: { 'index.html': new Uint8Array(0) },
    what: 'The entry has zero bytes. The entry file is there and zero bytes are valid UTF-8, so no validity check fails.',
  });
  add('page/valid/with-office-file', {
    kind: 'page', entry: 'index.html',
    files: {
      'index.html': htmlPage({ title: 'Page with a file to download', body: '<h1>Page with a file to download</h1>\n<p><a href="downloads/report.docx" download>Get the report</a></p>' }),
      'downloads/report.docx': docx(),
    },
    what: 'A page with a valid .docx file that is not the entry. The K-OOXML checks apply to that file and find no error.',
  });
  add('page/invalid/K-ENTRY-1-entry-missing', {
    kind: 'page', entry: 'index.html', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'about.html': htmlPage({ title: 'About' }) },
    what: 'The artifact has "about.html" but no "index.html", which is the entry of a page.',
  });
  add('page/invalid/K-PAGE-1-entry-not-index', {
    kind: 'page', entry: 'home.html', expect: 'K-PAGE-1', start_entry: 'index.html',
    files: { 'index.html': page, 'home.html': htmlPage({ title: 'Home' }) },
    what: 'The entry of the page is "home.html", not "index.html".',
  });
  add('page/invalid/K-PAGE-1-entry-in-folder', {
    kind: 'page', entry: 'site/index.html', expect: 'K-PAGE-1',
    files: { 'site/index.html': page },
    what: 'The entry of the page is "site/index.html". The path of the entry MUST be exactly "index.html".',
  });
  add('page/invalid/K-PAGE-1-index-htm', {
    kind: 'page', entry: 'index.htm', expect: 'K-PAGE-1',
    files: { 'index.htm': page },
    what: 'The entry of the page is "index.htm". Its media type is text/html, but the path is not "index.html".',
  });
  add('page/invalid/K-TEXT-1-invalid-byte', {
    kind: 'page', entry: 'index.html', expect: 'K-TEXT-1',
    files: { 'index.html': bytesOf('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Page with a byte that is not UTF-8</title>\n</head>\n<body>\n<p>Before ', INVALID_BYTE, ' after.</p>\n</body>\n</html>\n') },
    what: 'The entry has the byte FF, which is never valid in UTF-8.',
  });
  add('page/invalid/K-TEXT-1-utf16', {
    kind: 'page', entry: 'index.html', expect: 'K-TEXT-1',
    files: { 'index.html': utf16le('<!doctype html>\n<html lang="en">\n<head>\n<title>Page in UTF-16</title>\n</head>\n<body>\n<p>This page is in UTF-16.</p>\n</body>\n</html>\n') },
    what: 'The entry is in UTF-16 (little endian, with a byte order mark), not in UTF-8.',
  });
  add('page/invalid/K-TEXT-1-windows-1252', {
    kind: 'page', entry: 'index.html', expect: 'K-TEXT-1',
    files: { 'index.html': latin1('<!doctype html>\n<html lang="fr">\n<head>\n<meta charset="windows-1252">\n<title>Caf\u00e9</title>\n</head>\n<body>\n<p>Un caf\u00e9 cr\u00e8me, s\u2019il vous pla\u00eet.</p>\n</body>\n</html>\n'.replace('\u2019', '\u0092')) },
    what: 'The entry is in Windows-1252 and says so in a meta element. The bytes E9, E8, EE and 92 are not valid UTF-8 there.',
  });
  add('page/invalid/K-OOXML-3-attached-xlsx-external-link', {
    kind: 'page', entry: 'index.html', expect: 'K-OOXML-3',
    files: { 'index.html': htmlPage({ title: 'Page with a workbook', body: '<h1>Page with a workbook</h1>\n<p><a href="data.xlsx" download>Get the workbook</a></p>' }), 'data.xlsx': xlsx({ twist: 'external-workbook' }) },
    what: 'The page is valid, but its file "data.xlsx" has a relationship to a workbook at an external address. The K-OOXML checks apply to each .xlsx file, not only to an entry.',
  });

  // ----- document ---------------------------------------------------------------------------------------
  add('document/valid/basic', {
    kind: 'document', entry: 'report.md', files: { 'report.md': markdown() },
    what: 'A Markdown document with a table, a task list, math, a Mermaid block and a footnote.',
  });
  add('document/valid/with-image', {
    kind: 'document', entry: 'report.md',
    files: {
      'report.md': markdown({ title: 'Fixture document with an image', extra: '\n![A blue square](images/square.png)\n\nSee also [the notes](notes.md).\n' }),
      'images/square.png': png({ width: 4, height: 4 }),
      'notes.md': '# Notes\n\nA second Markdown file of the same artifact.\n',
      'CONTEXT.md': '# Purpose\n\nA fixture document of the conformance suite.\n',
    },
    what: 'A Markdown document with an image, a second Markdown file and a context file.',
  });
  add('document/valid/raw-html-and-front-matter', {
    kind: 'document', entry: 'report.md',
    files: {
      'report.md': '---\ntitle: A document with front matter\n---\n\n# Raw HTML\n\n<script>alert("This is raw HTML in Markdown")</script>\n\n<iframe src="https://www.example.com/"></iframe>\n\n<div onclick="alert(1)">A div with an event attribute</div>\n\n![A remote image](https://images.example/photo.png)\n',
    },
    what: 'The Markdown has front matter, a script element, an iframe, an event attribute and a remote image. The document rules are for authors and hosts: a home MUST accept the file.',
  });
  add('document/valid/docx', {
    kind: 'document', entry: 'report.docx', files: { 'report.docx': docx() }, text: docxText,
    what: 'A .docx file with three paragraphs.',
  });
  add('document/valid/docx-hyperlink', {
    kind: 'document', entry: 'report.docx', files: { 'report.docx': docx({ twist: 'hyperlink' }) }, text: [...docxText, 'Example link'],
    what: 'A .docx file with a hyperlink to an external address. K-OOXML-3 permits an external target for a hyperlink.',
  });
  add('document/valid/markdown-with-docx', {
    kind: 'document', entry: 'notes.md',
    files: { 'notes.md': '# Notes\n\nThe appendix is a [Word file](appendix.docx).\n', 'appendix.docx': docx() },
    what: 'A Markdown document with a valid .docx file that is not the entry.',
  });
  add('document/valid/docx-embedded-workbook', {
    kind: 'document', entry: 'report.docx', files: { 'report.docx': docx({ twist: 'embedded-workbook' }) }, text: docxText, design: '14',
    what: 'A .docx file with a chart whose workbook is an .xlsx file in the package. An embedded Office package is not an OLE object: a home MUST accept the file.',
  });
  add('document/invalid/K-ENTRY-1-entry-missing', {
    kind: 'document', entry: 'summary.md', expect: 'K-ENTRY-1', applies: 'lists-kind', start_entry: 'report.md',
    files: { 'report.md': markdown() },
    what: 'The entry is "summary.md", but the artifact has only "report.md".',
  });
  add('document/invalid/K-ENTRY-2-entry-is-json', {
    kind: 'document', entry: 'data.json', expect: 'K-ENTRY-2', applies: 'lists-kind', start_entry: 'report.md',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'report.md': markdown(), 'data.json': '{ "title": "This file is JSON, not a document format" }\n' },
    what: 'The entry is "data.json" (application/json). The kind document permits only Markdown and .docx for the entry.',
  });
  add('document/invalid/K-ENTRY-2-entry-is-txt', {
    kind: 'document', entry: 'report.txt', expect: 'K-ENTRY-2', applies: 'lists-kind',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'report.txt': 'A plain text file.\n' },
    what: 'The entry is "report.txt" (text/plain). The kind document permits only Markdown and .docx for the entry.',
  });
  add('document/invalid/K-TEXT-1-windows-1252', {
    kind: 'document', entry: 'report.md', expect: 'K-TEXT-1',
    files: { 'report.md': latin1('# R\u00e9sum\u00e9\n\nUn caf\u00e9 cr\u00e8me.\n') },
    what: 'The Markdown entry is in Windows-1252. The bytes E9 and E8 are not valid UTF-8 there.',
  });
  add('document/invalid/K-TEXT-1-truncated-sequence', {
    kind: 'document', entry: 'report.md', expect: 'K-TEXT-1',
    files: { 'report.md': bytesOf('# Price\n\nThe price is 12 ', [0xe2, 0x82]) },
    what: 'The Markdown entry stops in the middle of a character: it ends with the first two of the three bytes of the euro sign.',
  });
  add('document/invalid/K-OOXML-1-not-a-zip', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-1',
    files: { 'report.docx': 'This file has the ending .docx, but it is plain text and not a zip package.\n' },
    what: 'The .docx entry is plain text, not a zip package.',
  });
  add('document/invalid/K-OOXML-1-no-content-types', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-1',
    files: { 'report.docx': docx({ twist: 'no-content-types' }) },
    what: 'The .docx entry is a zip file with the parts of a document, but without [Content_Types].xml.',
  });
  add('document/invalid/K-OOXML-1-macro-content-type', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-1',
    files: { 'report.docx': docx({ twist: 'macro-content-type' }) },
    what: 'The main part of the .docx entry has the content type of the macro-enabled format (.docm). The package has no macro part.',
  });
  add('document/invalid/K-OOXML-1-template-content-type', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-1',
    files: { 'report.docx': docx({ twist: 'template-content-type' }) },
    what: 'The main part of the .docx entry has the content type of a template (.dotx), not of a document.',
  });
  add('document/invalid/K-OOXML-1-spreadsheet-in-docx', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-1',
    files: { 'report.docx': xlsx() },
    what: 'The .docx entry is a valid .xlsx package: its main part has the content type of a workbook, not of a document.',
  });
  add('document/invalid/K-OOXML-2-vba-project', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-2',
    files: { 'report.docx': docx({ twist: 'vba-project' }) },
    what: 'The .docx entry has the macro part "word/vbaProject.bin". Its main part has the content type of a document without macros.',
  });
  add('document/invalid/K-OOXML-2-ole-object', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-2',
    files: { 'report.docx': docx({ twist: 'ole-object' }) },
    what: 'The .docx entry has the embedded OLE part "word/embeddings/oleObject1.bin".',
  });
  add('document/invalid/K-OOXML-2-activex', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-2',
    files: { 'report.docx': docx({ twist: 'activex' }) },
    what: 'The .docx entry has the ActiveX parts "word/activeX/activeX1.xml" and "word/activeX/activeX1.bin".',
  });
  add('document/invalid/K-OOXML-2-zip-encrypted-entry', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-2',
    files: { 'report.docx': docx({ twist: 'zip-encrypted' }) },
    what: 'The entry "word/document.xml" of the .docx package has the encryption flag of the zip format.',
  });
  add('document/invalid/K-OOXML-2-encrypted-package', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-2',
    files: { 'report.docx': encryptedOfficeFile() },
    what: 'The .docx entry is an Office file with a password: an OLE compound file with the streams EncryptionInfo and EncryptedPackage.',
  });
  add('document/invalid/K-OOXML-3-external-image', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-3',
    files: { 'report.docx': docx({ twist: 'external-image' }) },
    what: 'The .docx entry has an image relationship with the external target "https://tracker.example/pixel.png".',
  });
  add('document/invalid/K-OOXML-3-external-template', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-3',
    files: { 'report.docx': docx({ twist: 'external-template' }) },
    what: 'The .docx entry has an attached template at an external address, in "word/_rels/settings.xml.rels".',
  });
  {
    const unpacked = 1 + 258 * Math.ceil((16 * MiB - 1) / 258);
    // The size of the content when it is not compressed, and the number of entries. `hidden` is the size of
    // a part that this count does not inflate.
    const totals = (bytes, hidden = 0) => {
      const zip = readZip(bytes, { maxFileBytes: MiB, maxBundleBytes: 64 * MiB, maxEntries: 1000000 });
      return { unpacked_bytes: zip.entries.reduce((sum, entry) => sum + (entry.bytes ? entry.bytes.length : 0), hidden), entries: zip.entries.length };
    };
    const limitNote = 'The limit is `max_artifact_bytes` of the home metadata. This file fails the check only at a home whose limit is below `home_limit.unpacked_bytes`. The tests of a home make a file that is larger than the limit of that home.';
    const bySize = docx({ twist: 'unpacked-size' });
    add('document/invalid/K-OOXML-4-unpacked-size', {
      kind: 'document', entry: 'report.docx', expect: 'K-OOXML-4', disputed: limitNote,
      home_limit: totals(bySize, unpacked),
      files: { 'report.docx': bySize },
      what: `The .docx entry has about 17 kilobytes, but its part "word/media/zeros.dat" has ${unpacked} bytes (about 16 MiB) when it is not compressed.`,
    });
    const falseSize = docx({ twist: 'declared-size-false' });
    add('document/invalid/K-OOXML-4-declared-size-false', {
      kind: 'document', entry: 'report.docx', expect: 'K-OOXML-4', disputed: limitNote,
      also: ['K-OOXML-1'], also_why: 'A home can also say that a zip file with a false size is not a valid package.',
      home_limit: totals(falseSize, unpacked),
      files: { 'report.docx': falseSize },
      what: `The zip file declares 64 bytes for the part "word/media/zeros.dat" of the .docx entry, but the part has ${unpacked} bytes (about 16 MiB) when it is not compressed.`,
    });
    add('document/valid/docx-many-items', {
      kind: 'document', entry: 'report.docx',
      files: { 'report.docx': docx({ twist: 'many-entries', entries: 1997 }) },
      what: 'The .docx entry is a zip file with 2000 items: the three parts of the document and 1997 small parts in customXml/. The maximum of each home is 2000 items or more.',
    });
  }
  add('document/invalid/K-OOXML-2-attached-docx-with-macro', {
    kind: 'document', entry: 'notes.md', expect: 'K-OOXML-2',
    files: { 'notes.md': '# Notes\n\nThe appendix is a [Word file](appendix.docx).\n', 'appendix.docx': docx({ twist: 'vba-project' }) },
    what: 'The Markdown entry is valid, but the file "appendix.docx" has a macro part. The K-OOXML checks apply to each .docx file, not only to an entry.',
  });

  const embeddedWhy = 'The K-OOXML checks apply also to an Office file in an Office file.';
  add('document/invalid/K-OOXML-1-embedded-workbook-macro-content-type', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-1', design: '14',
    files: { 'report.docx': docx({ twist: 'embedded-workbook', embedded: xlsx({ twist: 'macro-content-type' }) }) },
    what: `The .docx entry is correct, but the main part of the .xlsx file in it has the content type of the macro-enabled format. ${embeddedWhy}`,
  });
  add('document/invalid/K-OOXML-2-embedded-workbook-vba-project', {
    kind: 'document', entry: 'report.docx', expect: 'K-OOXML-2', design: '14',
    files: { 'report.docx': docx({ twist: 'embedded-workbook', embedded: xlsx({ twist: 'vba-project' }) }) },
    what: `The .docx entry is correct, but the .xlsx file in it has the macro part "xl/vbaProject.bin". ${embeddedWhy}`,
  });

  // ----- slides -----------------------------------------------------------------------------------------
  const deckBody = (inner) => deck({ body: inner });
  const slide = (id, title) => slideHtml({ id, title, text: `Text of the slide "${title}".` });
  add('slides/valid/basic', {
    kind: 'slides', entry: 'index.html', files: { 'index.html': deck() }, text: deckText, parts: 3,
    what: 'A deck with three slides. The first two slides have notes.',
  });
  add('slides/valid/one-slide', {
    kind: 'slides', entry: 'index.html', files: { 'index.html': deck({ slides: [FIXTURE_TEXT.deck[0]], size: '1920x1080' }) }, parts: 1,
    what: 'A deck with one slide and the slide size 1920x1080.',
  });
  add('slides/valid/with-script', {
    kind: 'slides', entry: 'index.html', parts: 3,
    files: {
      'index.html': deck({
        head: '<script>window.deckLoaded = true;</script>',
        after: '<script>\ndocument.querySelectorAll("section").forEach(function (section, index) { section.dataset.number = String(index + 1); });\n</script>\n',
      }),
    },
    what: 'A deck with a script in head and a script element as a child of body. A script is a permitted child of body.',
  });
  add('slides/valid/style-template-script-children', {
    kind: 'slides', entry: 'index.html', parts: 2,
    files: {
      'index.html': deck({
        slides: FIXTURE_TEXT.deck.slice(0, 2),
        before: '<style>h1 { color: #336699; }</style>\n<template id="card"><div class="card"><p>A div in a template is not a child of body.</p></div></template>\n',
        after: '<script type="application/json" id="data">{"costs":[12,30]}</script>\n',
      }),
    },
    what: 'The children of body are a style, a template (with a div in it), two sections and a script. Each of them is permitted.',
  });
  add('slides/valid/comments-in-body', {
    kind: 'slides', entry: 'index.html', parts: 2,
    files: { 'index.html': deckBody(`<!-- A comment before the first slide -->\n${slide('one', 'One')}<!-- <div>A div in a comment is not an element</div> -->\n\n${slide('two', 'Two')}`) },
    what: 'body has comments and white space between the sections. The check is about elements and text, and a comment is none of them.',
  });
  add('slides/valid/nested-section-without-id', {
    kind: 'slides', entry: 'index.html', parts: 2,
    files: { 'index.html': deckBody(`${slideHtml({ id: 'one', inner: '<h1>One</h1>\n<section>\n<p>A section in a slide has no id. It is not a child of body.</p>\n</section>\n<div><section id="one"><p>This section has the id of the slide, but it is not a child of body.</p></section></div>\n' })}${slide('two', 'Two')}`) },
    what: 'A slide has sections in it that have no id or the id of the slide. K-SLIDES-2 is only about the section children of body.',
  });
  add('slides/valid/ids-differ-by-case', {
    kind: 'slides', entry: 'index.html', parts: 2,
    files: { 'index.html': deckBody(`${slide('Intro', 'One')}${slide('intro', 'Two')}`) },
    what: 'The slides have the ids "Intro" and "intro". They are not the same: an id is compared with its case.',
  });
  add('slides/valid/implied-body', {
    kind: 'slides', entry: 'index.html', parts: 2,
    files: { 'index.html': `<!doctype html>\n<meta charset="utf-8">\n<title>Deck without html, head and body tags</title>\n<style>body { margin: 0; } section { width: 1280px; height: 720px; }</style>\n${slide('one', 'One')}${slide('two', 'Two')}` },
    what: 'The document has no html, head and body tags. An HTML parser makes the body element, and its element children are two sections.',
  });
  add('slides/valid/cross-origin-address', {
    kind: 'slides', entry: 'index.html', recommended_warning: true, parts: 1,
    files: { 'index.html': deck({ slides: [{ id: 'photo', inner: '<h1>A photo</h1>\n<img src="https://images.example/photo.png" alt="A photo on a different origin">\n' }], head: '<link rel="stylesheet" href="https://fonts.example/css?family=Example">' }) },
    what: 'The deck refers to a style sheet and an image on different origins. A home MUST accept it; the specification recommends a warning.',
  });
  add('slides/valid/pptx', {
    kind: 'slides', entry: 'deck.pptx', files: { 'deck.pptx': pptx() }, text: pptxText, parts: 2,
    what: 'A .pptx file with two slides.',
  });
  add('slides/valid/pptx-embedded-workbook', {
    kind: 'slides', entry: 'deck.pptx', files: { 'deck.pptx': pptx({ twist: 'embedded-workbook' }) }, text: pptxText, parts: 2, design: '14',
    what: 'A .pptx file with a chart whose workbook is an .xlsx file in the package. An embedded Office package is not an OLE object: a home MUST accept the file.',
  });
  add('slides/valid/upper-case-tags', {
    kind: 'slides', entry: 'index.html', parts: 2,
    files: { 'index.html': deckBody(`${slide('one', 'One')}${slide('two', 'Two')}`.replace(/<(\/?)section/g, '<$1SECTION').replace(/ id=/g, ' ID=')) },
    what: 'The tags of the slides are "SECTION" and their attribute is "ID". HTML does not make a difference between upper case and lower case in these names.',
  });
  add('slides/invalid/K-ENTRY-1-entry-missing', {
    kind: 'slides', entry: 'index.html', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'notes.md': '# Notes\n\nThe deck is not here.\n' },
    what: 'The entry is "index.html", but the artifact has only "notes.md".',
  });
  add('slides/invalid/K-ENTRY-2-entry-is-markdown', {
    kind: 'slides', entry: 'slides.md', expect: 'K-ENTRY-2', applies: 'lists-kind', start_entry: 'index.html',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'index.html': deck(), 'slides.md': '# Slide 1\n\n---\n\n# Slide 2\n' },
    what: 'The entry is "slides.md" (text/markdown). The kind slides permits only the deck form and .pptx for the entry.',
  });
  add('slides/invalid/K-PAGE-1-entry-not-index', {
    kind: 'slides', entry: 'deck.html', expect: 'K-PAGE-1',
    files: { 'deck.html': deck() },
    what: 'The deck is valid, but its path is "deck.html", not "index.html".',
  });
  add('slides/invalid/K-TEXT-1-invalid-byte', {
    kind: 'slides', entry: 'index.html', expect: 'K-TEXT-1',
    files: { 'index.html': bytesOf('<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Deck with a byte that is not UTF-8</title>\n</head>\n<body>\n<section id="one">\n<h1>Before ', INVALID_BYTE, ' after</h1>\n</section>\n</body>\n</html>\n') },
    what: 'The deck has the byte FF in the text of a slide. The structure of the deck is correct.',
  });
  add('slides/invalid/K-SLIDES-1-div-child', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody(`${slide('one', 'One')}<div class="footer">A div between the slides</div>\n${slide('two', 'Two')}`) },
    what: 'A div element is a child of body, between two sections.',
  });
  add('slides/invalid/K-SLIDES-1-text-between-slides', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody(`${slide('one', 'One')}Text between the slides\n${slide('two', 'Two')}`) },
    what: 'body has text between two sections. The text is in no slide.',
  });
  add('slides/invalid/K-SLIDES-1-text-after-body', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': new TextDecoder().decode(deckBody(slide('one', 'One'))).replace('</body>', '</body>\nText after the end tag of body') },
    what: 'There is text after the end tag of body. An HTML parser puts that text in body.',
  });
  add('slides/invalid/K-SLIDES-1-no-section', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody('<style>p { color: #336699; }</style>\n<script>document.title = "A deck with no slide";</script>\n') },
    what: 'body has a style and a script but no section. A deck has a minimum of one section.',
  });
  add('slides/invalid/K-SLIDES-1-main-wrapper', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody(`<main>\n${slide('one', 'One')}${slide('two', 'Two')}</main>\n`) },
    what: 'The sections are in a main element. The only child of body is main, so no section is a child of body.',
  });
  add('slides/invalid/K-SLIDES-1-notes-outside-section', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody(`${slide('one', 'One')}<aside data-notes>Notes that are not in a section.</aside>\n${slide('two', 'Two')}`) },
    what: 'An aside element with notes is a child of body. Notes go in the section of their slide.',
  });
  add('slides/invalid/K-SLIDES-1-link-in-body', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody(`<link rel="stylesheet" href="deck.css">\n${slide('one', 'One')}`), 'deck.css': 'h1 { color: #336699; }\n' },
    what: 'A link element is the first child of body. A link is not in the list of permitted children.',
  });
  add('slides/invalid/K-SLIDES-1-header-and-footer', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-1',
    files: { 'index.html': deckBody(`<header><h1>The title of the deck</h1></header>\n${slide('one', 'One')}<footer><p>Page footer</p></footer>\n`) },
    what: 'body has a header element before the section and a footer element after it.',
  });
  add('slides/invalid/K-SLIDES-2-missing-id', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slideHtml({ title: 'One' })}${slide('two', 'Two')}`) },
    what: 'The first section child of body has no id.',
  });
  add('slides/invalid/K-SLIDES-2-missing-id-on-last', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slide('one', 'One')}${slide('two', 'Two')}${slideHtml({ title: 'Three', inner: '<h1 id="three">Three</h1>\n<p>The id is on the heading, not on the section.</p>\n' })}`) },
    what: 'The last of three sections has no id. The heading in it has an id, but the section does not.',
  });
  add('slides/invalid/K-SLIDES-2-duplicate-id', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slide('intro', 'One')}${slide('intro', 'Two')}`) },
    what: 'Two section children of body have the id "intro".',
  });
  add('slides/invalid/K-SLIDES-2-duplicate-id-not-adjacent', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slide('a', 'One')}${slide('b', 'Two')}${slide('c', 'Three')}${slide('a', 'Four')}`) },
    what: 'The first and the fourth section have the id "a".',
  });
  add('slides/invalid/K-SLIDES-2-one-empty-id', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slide('one', 'One')}${slide('', 'Two')}`) },
    what: 'One section child of body has an empty id. An empty id is the same as no id.',
  });
  add('slides/invalid/K-SLIDES-2-two-empty-ids', {
    kind: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slide('', 'One')}${slide('', 'Two')}`) },
    what: 'Two sections have an id attribute with no value (id=""). The two ids are the same.',
  });
  add('slides/invalid/K-OOXML-1-macro-content-type', {
    kind: 'slides', entry: 'deck.pptx', expect: 'K-OOXML-1',
    files: { 'deck.pptx': pptx({ twist: 'macro-content-type' }) },
    what: 'The main part of the .pptx entry has the content type of the macro-enabled format (.pptm).',
  });
  add('slides/invalid/K-OOXML-2-vba-project', {
    kind: 'slides', entry: 'deck.pptx', expect: 'K-OOXML-2',
    files: { 'deck.pptx': pptx({ twist: 'vba-project' }) },
    what: 'The .pptx entry has the macro part "ppt/vbaProject.bin".',
  });
  add('slides/invalid/K-OOXML-2-ole-object', {
    kind: 'slides', entry: 'deck.pptx', expect: 'K-OOXML-2',
    files: { 'deck.pptx': pptx({ twist: 'ole-object' }) },
    what: 'The .pptx entry has the embedded OLE part "ppt/embeddings/oleObject1.bin".',
  });
  add('slides/invalid/K-OOXML-3-external-video', {
    kind: 'slides', entry: 'deck.pptx', expect: 'K-OOXML-3',
    files: { 'deck.pptx': pptx({ twist: 'external-video' }) },
    what: 'The first slide of the .pptx entry has a video relationship with the external target "https://media.example/clip.mp4".',
  });
  add('slides/invalid/K-OOXML-3-embedded-workbook-external-link', {
    kind: 'slides', entry: 'deck.pptx', expect: 'K-OOXML-3', design: '14',
    files: { 'deck.pptx': pptx({ twist: 'embedded-workbook', embedded: xlsx({ twist: 'external-workbook' }) }) },
    what: `The .pptx entry is correct, but the .xlsx file in it has a link to a workbook at an external address. ${embeddedWhy}`,
  });

  // ----- sheet ------------------------------------------------------------------------------------------
  add('sheet/valid/basic', {
    kind: 'sheet', entry: 'costs.csv', files: { 'costs.csv': csv() },
    what: 'A CSV file with a header row and two records. Each line ends with CR LF.',
  });
  add('sheet/valid/lf-line-ends', {
    kind: 'sheet', entry: 'costs.csv', files: { 'costs.csv': csv({ eol: '\n' }) },
    what: 'Each record ends with LF only. RFC 4180 has only CR LF, but the specification permits the two.',
  });
  add('sheet/valid/mixed-line-ends', {
    kind: 'sheet', entry: 'costs.csv', files: { 'costs.csv': 'item,cost\r\nPaper,12\nInk,30\r\n' }, design: '14',
    what: 'One record ends with LF and the others end with CR LF. Each of the two ends a record.',
  });
  add('sheet/valid/utf8-bom', {
    kind: 'sheet', entry: 'costs.csv', files: { 'costs.csv': bytesOf([0xef, 0xbb, 0xbf], csv()) },
    what: 'The file starts with the UTF-8 byte order mark, as many spreadsheet programs write it. It is valid UTF-8, and each record has two fields.',
  });
  add('sheet/valid/no-final-line-break', {
    kind: 'sheet', entry: 'costs.csv', files: { 'costs.csv': csv({ finalEol: false }) },
    what: 'The last record has no line break after it. RFC 4180 permits that.',
  });
  add('sheet/valid/quoted-line-breaks', {
    kind: 'sheet', entry: 'notes.csv',
    files: { 'notes.csv': csv({ rows: [['item', 'note'], ['Paper', 'First line\r\nSecond line'], ['Ink', 'One line\nand a line after LF only']] }) },
    what: 'Two fields have a line break in quotes. The file has five lines of text but three records.',
  });
  add('sheet/valid/quoted-quotes-and-commas', {
    kind: 'sheet', entry: 'notes.csv',
    files: { 'notes.csv': csv({ rows: [['item', 'note'], ['Paper', 'The "good" paper'], ['Ink', 'Black, blue and red'], ['Pens', '""'], ['Tape', '']] }) },
    what: 'Fields have doubled quotes and commas in quotes. One field is only two quote characters, and one field is empty.',
  });
  add('sheet/valid/formula-like-cells', {
    kind: 'sheet', entry: 'cells.csv',
    files: { 'cells.csv': csv({ rows: [['label', 'cell'], ['sum', '=SUM(B2:B3)'], ['link', '=HYPERLINK("https://www.example.com/","Open")'], ['command', "=cmd|' /C calc'!A0"], ['plus', '+1+1'], ['at', '@SUM(1,1)']] }) },
    what: 'Cells start with =, + and @. In CSV each cell is literal text, so a home MUST accept the file and MUST NOT calculate the cells.',
  });
  add('sheet/valid/empty-fields', {
    kind: 'sheet', entry: 'costs.csv',
    files: { 'costs.csv': 'item,cost,note\r\nPaper,,\r\n,30,\r\n,,\r\n' },
    what: 'Records have empty fields, and one record has only empty fields. Each record has three fields.',
  });
  add('sheet/valid/one-column', {
    kind: 'sheet', entry: 'items.csv', files: { 'items.csv': 'item\r\nPaper\r\nInk\r\n' },
    what: 'A table with one column: no record has a comma.',
  });
  add('sheet/valid/header-only', {
    kind: 'sheet', entry: 'costs.csv', files: { 'costs.csv': 'item,cost\r\n' },
    what: 'A table with only the header row.',
  });
  add('sheet/valid/unicode', {
    kind: 'sheet', entry: 'names.csv',
    files: { 'names.csv': csv({ rows: [['name', 'city'], ['Zo\u00eb', 'K\u00f8benhavn'], ['\u7530\u4e2d', '\u6771\u4eac'], ['\u0639\u0644\u064a', '\u0627\u0644\u0642\u0627\u0647\u0631\u0629'], ['\ud83d\ude80', 'Orbit']] }) },
    what: 'Cells have characters that are not ASCII, in UTF-8.',
  });
  add('sheet/valid/xlsx', {
    kind: 'sheet', entry: 'costs.xlsx', files: { 'costs.xlsx': xlsx() }, text: xlsxText, parts: 2,
    what: 'An .xlsx file with two worksheets. The first worksheet has the formula SUM(B2:B3).',
  });
  add('sheet/valid/xlsx-hyperlink', {
    kind: 'sheet', entry: 'costs.xlsx', files: { 'costs.xlsx': xlsx({ twist: 'hyperlink' }) }, text: xlsxText, parts: 2,
    what: 'An .xlsx file with a hyperlink to an external address. K-OOXML-3 permits an external target for a hyperlink.',
  });
  add('sheet/invalid/K-ENTRY-1-entry-missing', {
    kind: 'sheet', entry: 'costs.csv', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'readme.md': '# Read me\n\nThe table is not here.\n' },
    what: 'The entry is "costs.csv", but the artifact has only "readme.md".',
  });
  add('sheet/invalid/K-ENTRY-2-entry-is-tsv', {
    kind: 'sheet', entry: 'costs.tsv', expect: 'K-ENTRY-2', applies: 'lists-kind', start_entry: 'costs.csv',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'costs.csv': csv(), 'costs.tsv': 'item\tcost\nPaper\t12\nInk\t30\n' },
    what: 'The entry is "costs.tsv" (text/tab-separated-values). The kind sheet permits only CSV and .xlsx for the entry.',
  });
  add('sheet/invalid/K-TEXT-1-windows-1252', {
    kind: 'sheet', entry: 'names.csv', expect: 'K-TEXT-1',
    files: { 'names.csv': latin1('name,city\r\nZo\u00eb,K\u00f8benhavn\r\n') },
    what: 'The CSV entry is in Windows-1252, as many spreadsheet programs write it. The bytes EB and F8 are not valid UTF-8 there. The quotes and the fields are correct.',
  });
  add('sheet/invalid/K-SHEET-1-quote-in-unquoted-field', {
    kind: 'sheet', entry: 'sizes.csv', expect: 'K-SHEET-1',
    files: { 'sizes.csv': 'item,size\r\nScreen,24" wide\r\nPaper,A4\r\n' },
    what: 'The field `24" wide` has a quote character but does not start with one. RFC 4180 permits a quote only in a quoted field.',
  });
  add('sheet/invalid/K-SHEET-1-space-before-quote', {
    kind: 'sheet', entry: 'notes.csv', expect: 'K-SHEET-1',
    files: { 'notes.csv': 'item,note\r\nPaper, "white"\r\n' },
    what: 'A space is before the opening quote of a field (`, "white"`). The field does not start with the quote, so the quotes are in a field that is not quoted.',
  });
  add('sheet/invalid/K-SHEET-1-unclosed-quote', {
    kind: 'sheet', entry: 'notes.csv', expect: 'K-SHEET-1',
    files: { 'notes.csv': 'item,note\r\nPaper,"white\r\nInk,black\r\n' },
    what: 'A quoted field starts in record 2 and is not closed before the end of the file.',
  });
  add('sheet/invalid/K-SHEET-1-text-after-closing-quote', {
    kind: 'sheet', entry: 'notes.csv', expect: 'K-SHEET-1',
    files: { 'notes.csv': 'item,note\r\nPaper,"white" and thick\r\n' },
    what: 'Text is after the closing quote of a field (`"white" and thick`).',
  });
  add('sheet/invalid/K-SHEET-1-quote-not-doubled', {
    kind: 'sheet', entry: 'notes.csv', expect: 'K-SHEET-1',
    files: { 'notes.csv': 'item,note\r\nPaper,"the "good" paper"\r\n' },
    what: 'A quote in a quoted field is not doubled (`"the "good" paper"`).',
  });
  add('sheet/invalid/K-SHEET-1-short-record', {
    kind: 'sheet', entry: 'costs.csv', expect: 'K-SHEET-1',
    files: { 'costs.csv': 'item,cost,note\r\nPaper,12,white\r\nInk,30\r\n' },
    what: 'Record 3 has two fields. The header row has three.',
  });
  add('sheet/invalid/K-SHEET-1-long-record', {
    kind: 'sheet', entry: 'costs.csv', expect: 'K-SHEET-1',
    files: { 'costs.csv': 'item,cost\r\nPaper,12\r\nInk,30,black,extra\r\n' },
    what: 'Record 3 has four fields. The header row has two.',
  });
  add('sheet/invalid/K-SHEET-1-blank-line', {
    kind: 'sheet', entry: 'costs.csv', expect: 'K-SHEET-1',
    files: { 'costs.csv': 'item,cost\r\nPaper,12\r\n\r\nInk,30\r\n' },
    what: 'A blank line is between two records. It is a record with one empty field, and the header row has two fields.',
  });
  add('sheet/invalid/K-OOXML-1-macro-content-type', {
    kind: 'sheet', entry: 'costs.xlsx', expect: 'K-OOXML-1',
    files: { 'costs.xlsx': xlsx({ twist: 'macro-content-type' }) },
    what: 'The main part of the .xlsx entry has the content type of the macro-enabled format (.xlsm).',
  });
  add('sheet/invalid/K-OOXML-2-vba-project', {
    kind: 'sheet', entry: 'costs.xlsx', expect: 'K-OOXML-2',
    files: { 'costs.xlsx': xlsx({ twist: 'vba-project' }) },
    what: 'The .xlsx entry has the macro part "xl/vbaProject.bin".',
  });
  add('sheet/invalid/K-OOXML-2-activex', {
    kind: 'sheet', entry: 'costs.xlsx', expect: 'K-OOXML-2',
    files: { 'costs.xlsx': xlsx({ twist: 'activex' }) },
    what: 'The .xlsx entry has the ActiveX parts "xl/activeX/activeX1.xml" and "xl/activeX/activeX1.bin".',
  });
  add('sheet/invalid/K-OOXML-3-external-workbook', {
    kind: 'sheet', entry: 'costs.xlsx', expect: 'K-OOXML-3',
    files: { 'costs.xlsx': xlsx({ twist: 'external-workbook' }) },
    what: 'The .xlsx entry has a link to a workbook at the external address "https://files.example/other.xlsx".',
  });

  // ----- diagram ----------------------------------------------------------------------------------------
  add('diagram/valid/basic', {
    kind: 'diagram', entry: 'flow.mmd', files: { 'flow.mmd': mermaid() },
    what: 'A Mermaid flow chart.',
  });
  add('diagram/valid/mermaid-ending', {
    kind: 'diagram', entry: 'sequence.mermaid',
    files: { 'sequence.mermaid': 'sequenceDiagram\n  Client->>Home: artifact_read\n  Home-->>Client: the files\n' },
    what: 'Mermaid source in a file with the ending .mermaid.',
  });
  add('diagram/valid/mermaid-directive-and-click', {
    kind: 'diagram', entry: 'flow.mmd',
    files: { 'flow.mmd': '%%{init: {"securityLevel": "loose", "theme": "dark"}}%%\nflowchart LR\n  A[Start] --> B["<b>End</b>"]\n  click A href "https://www.example.com/" "Open the example site"\n  click B call showAlert()\n' },
    what: 'The Mermaid source has a directive that asks for the loose security level, a click action, a link and an HTML label. A home does not validate Mermaid source: it MUST accept the file. A host ignores these parts when it shows the diagram.',
  });
  add('diagram/valid/mermaid-unknown-syntax', {
    kind: 'diagram', entry: 'notes.mmd',
    files: { 'notes.mmd': 'This text is not Mermaid source.\nA home does not validate the syntax.\n' },
    what: 'The .mmd entry is plain text that the Mermaid tool cannot read. A home does not validate Mermaid source, so no check fails.',
  });
  add('diagram/valid/vega-lite', {
    kind: 'diagram', entry: 'chart.vl.json', files: { 'chart.vl.json': vegaLite() },
    what: 'A Vega-Lite bar chart with its data in the file.',
  });
  add('diagram/valid/vega-lite-other-schema-version', {
    kind: 'diagram', entry: 'chart.vl.json', files: { 'chart.vl.json': vegaLite({ schema: 'https://vega.github.io/schema/vega-lite/v6.4.json' }) },
    what: 'The "$schema" string names a different version of the Vega-Lite schema. The check does not name a version, so a home MUST accept each of them.',
  });
  add('diagram/valid/vega-lite-data-file', {
    kind: 'diagram', entry: 'chart.vl.json',
    files: { 'chart.vl.json': vegaLite({ dataUrl: 'data/costs.csv' }), 'data/costs.csv': csv() },
    what: 'A Vega-Lite chart whose data is a CSV file of the artifact, by relative path.',
  });
  add('diagram/valid/vega-lite-remote-data', {
    kind: 'diagram', entry: 'chart.vl.json',
    files: { 'chart.vl.json': vegaLite({ dataUrl: 'https://data.example/costs.csv' }) },
    what: 'The Vega-Lite chart names data at an address on a different origin. That breaks a format rule for authors, which is not a validity check: a home MUST accept the file.',
  });
  add('diagram/invalid/K-ENTRY-1-entry-missing', {
    kind: 'diagram', entry: 'flow.mmd', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'readme.md': '# Read me\n\nThe diagram is not here.\n' },
    what: 'The entry is "flow.mmd", but the artifact has only "readme.md".',
  });
  add('diagram/invalid/K-ENTRY-2-entry-is-json', {
    kind: 'diagram', entry: 'chart.json', expect: 'K-ENTRY-2', applies: 'lists-kind',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'chart.json': vegaLite() },
    what: 'The entry is a correct Vega-Lite specification, but its name is "chart.json". The media type is application/json, because the ending is not ".vl.json".',
  });
  add('diagram/invalid/K-ENTRY-2-entry-is-txt', {
    kind: 'diagram', entry: 'flow.txt', expect: 'K-ENTRY-2', applies: 'lists-kind', start_entry: 'flow.mmd',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'flow.mmd': mermaid(), 'flow.txt': mermaid() },
    what: 'The entry is Mermaid source, but its name is "flow.txt". The media type is text/plain.',
  });
  add('diagram/invalid/K-TEXT-1-invalid-byte', {
    kind: 'diagram', entry: 'flow.mmd', expect: 'K-TEXT-1',
    files: { 'flow.mmd': bytesOf('flowchart TD\n  A[Caf', [0xe9], '] --> B[End]\n') },
    what: 'The Mermaid entry has the byte E9 (a letter in Latin-1), which is not valid UTF-8 there.',
  });
  add('diagram/invalid/K-TEXT-1-vega-lite-invalid-byte', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-TEXT-1',
    also: ['K-DIAGRAM-1'], also_why: 'A file that is not valid UTF-8 is also not JSON, so a home can give K-DIAGRAM-1.',
    files: { 'chart.vl.json': bytesOf(`{\n  "$schema": "${VEGA_LITE_SCHEMA}",\n  "description": "Caf`, [0xe9], '",\n  "data": { "values": [] },\n  "mark": "bar"\n}\n') },
    what: 'The Vega-Lite entry has the byte E9 in a string, which is not valid UTF-8 there.',
  });
  add('diagram/invalid/K-DIAGRAM-1-no-schema', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-DIAGRAM-1',
    files: { 'chart.vl.json': vegaLite({ schema: null }) },
    what: 'The entry is a JSON object without "$schema".',
  });
  add('diagram/invalid/K-DIAGRAM-1-schema-is-vega', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-DIAGRAM-1',
    files: { 'chart.vl.json': vegaLite({ schema: 'https://vega.github.io/schema/vega/v5.json' }) },
    what: 'The "$schema" string names the schema of Vega, not of Vega-Lite.',
  });
  add('diagram/invalid/K-DIAGRAM-1-schema-is-json-schema', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-DIAGRAM-1',
    files: { 'chart.vl.json': vegaLite({ schema: 'https://json-schema.org/draft/2020-12/schema' }) },
    what: 'The "$schema" string names a JSON Schema dialect, not a Vega-Lite schema.',
  });
  add('diagram/invalid/K-DIAGRAM-1-schema-not-a-string', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-DIAGRAM-1',
    files: { 'chart.vl.json': vegaLite({ schema: 5 }) },
    what: '"$schema" is the number 5, not a string.',
  });
  add('diagram/invalid/K-DIAGRAM-1-array', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-DIAGRAM-1',
    files: { 'chart.vl.json': vegaLite({ value: [{ $schema: VEGA_LITE_SCHEMA, mark: 'bar' }] }) },
    what: 'The entry is a JSON array with a specification in it, not a JSON object.',
  });
  add('diagram/invalid/K-DIAGRAM-1-not-json', {
    kind: 'diagram', entry: 'chart.vl.json', expect: 'K-DIAGRAM-1',
    files: { 'chart.vl.json': `{\n  "$schema": "${VEGA_LITE_SCHEMA}",\n  "mark": "bar",\n` },
    what: 'The entry is JSON that stops before its end: the object is not closed.',
  });

  // ----- image ------------------------------------------------------------------------------------------
  add('image/valid/svg', {
    kind: 'image', entry: 'logo.svg', files: { 'logo.svg': svg() },
    what: 'A small SVG image with a rectangle and a circle.',
  });
  add('image/valid/svg-utf8-bom', {
    kind: 'image', entry: 'logo.svg', files: { 'logo.svg': bytesOf([0xef, 0xbb, 0xbf], svg({ prolog: '<?xml version="1.0" encoding="UTF-8"?>\n' })) },
    what: 'The SVG image starts with the UTF-8 byte order mark, before its XML declaration. XML permits that, and the file is valid UTF-8.',
  });
  add('image/valid/svg-with-script', {
    kind: 'image', entry: 'logo.svg',
    files: { 'logo.svg': svg({ inner: '  <script>document.documentElement.setAttribute("data-ran", "yes");</script>\n  <circle cx="32" cy="32" r="4" fill="#993366" onclick="this.remove()"/>\n' }) },
    what: 'The SVG image has a script element and an event attribute. It is well-formed XML with the root svg: a home MUST accept it. A host shows it through an img element, where the script does not run.',
  });
  add('image/valid/svg-foreign-object-and-links', {
    kind: 'image', entry: 'logo.svg',
    files: { 'logo.svg': svg({ inner: '  <a href="https://www.example.com/"><text x="4" y="60" font-size="6">A link</text></a>\n  <image href="https://images.example/photo.png" width="8" height="8"/>\n  <foreignObject x="0" y="0" width="64" height="16"><div xmlns="http://www.w3.org/1999/xhtml">HTML in SVG &amp; an entity</div></foreignObject>\n' }) },
    what: 'The SVG image has a link, an image at a different origin and a foreignObject with HTML in it. No validity check is about them.',
  });
  add('image/valid/svg-xml-declaration-and-doctype', {
    kind: 'image', entry: 'logo.svg',
    files: { 'logo.svg': svg({ prolog: '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<!-- Made by a drawing program -->\n' }) },
    what: 'The SVG image starts with an XML declaration, the DOCTYPE of SVG 1.1 and a comment. It is well-formed XML with the root svg.',
  });
  add('image/invalid/K-IMAGE-1-no-namespace', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': svg({ rootAttributes: 'viewBox="0 0 64 64" width="64" height="64"' }) },
    what: 'The root element is svg, but it has no xmlns attribute, so it is not in the SVG namespace.',
  });
  add('image/invalid/K-IMAGE-1-internal-subset', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': svg({ prolog: '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg [\n  <!ENTITY name "A text">\n]>\n' }) },
    what: 'The DOCTYPE of the SVG image has an internal subset with an entity.',
  });
  add('image/invalid/K-IMAGE-1-other-encoding', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': svg({ prolog: '<?xml version="1.0" encoding="ISO-8859-1"?>\n' }) },
    what: 'The XML declaration gives the encoding ISO-8859-1. The bytes of the file are ASCII, thus they are valid UTF-8.',
  });
  add('image/valid/png', {
    kind: 'image', entry: 'pixel.png', files: { 'pixel.png': png() },
    what: 'A PNG image of 1 by 1 pixel.',
  });
  add('image/valid/png-upper-case-ending', {
    kind: 'image', entry: 'PIXEL.PNG', files: { 'PIXEL.PNG': png({ width: 2, height: 2 }) },
    what: 'A PNG image with the name "PIXEL.PNG". The case of the ending has no effect on the media type.',
  });
  add('image/valid/jpg', {
    kind: 'image', entry: 'pixel.jpg', files: { 'pixel.jpg': jpeg() },
    what: 'A JPEG image of 1 by 1 pixel, with the ending .jpg.',
  });
  add('image/valid/jpeg', {
    kind: 'image', entry: 'pixel.jpeg', files: { 'pixel.jpeg': jpeg() },
    what: 'A JPEG image of 1 by 1 pixel, with the ending .jpeg.',
  });
  add('image/valid/webp', {
    kind: 'image', entry: 'pixel.webp', files: { 'pixel.webp': webp() },
    what: 'A WebP image of 1 by 1 pixel.',
  });
  add('image/valid/gif', {
    kind: 'image', entry: 'pixel.gif', files: { 'pixel.gif': gif() },
    what: 'A GIF image of 1 by 1 pixel.',
  });
  add('image/valid/avif', {
    kind: 'image', entry: 'pixels.avif', files: { 'pixels.avif': avif() },
    what: 'An AVIF image of 2 by 2 pixels.',
  });
  add('image/invalid/K-ENTRY-1-entry-missing', {
    kind: 'image', entry: 'logo.svg', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'readme.md': '# Read me\n\nThe image is not here.\n' },
    what: 'The entry is "logo.svg", but the artifact has only "readme.md".',
  });
  add('image/invalid/K-ENTRY-2-entry-is-bmp', {
    kind: 'image', entry: 'pixel.bmp', expect: 'K-ENTRY-2', applies: 'lists-kind', start_entry: 'pixel.png',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'pixel.png': png(), 'pixel.bmp': bytesOf('BM', u32le(58), [0, 0, 0, 0], u32le(54), u32le(40), u32le(1), u32le(1), u16le(1), u16le(24), u32le(0), u32le(4), u32le(2835), u32le(2835), u32le(0), u32le(0), [0x99, 0x66, 0x33, 0x00]) },
    what: 'The entry is a BMP image. The ending .bmp is not in the media type table, so the type is application/octet-stream, which the kind image does not permit.',
  });
  add('image/invalid/K-ENTRY-2-entry-is-ico', {
    kind: 'image', entry: 'favicon.ico', expect: 'K-ENTRY-2', applies: 'lists-kind',
    also: ['unsupported'], also_why: ALSO_UNSUPPORTED,
    files: { 'favicon.ico': bytesOf([0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 32, 0], u32le(png().length), u32le(22), png()) },
    what: 'The entry is an icon file (image/x-icon). That media type is in the table, but the kind image does not permit it for the entry.',
  });
  add('image/invalid/K-TEXT-1-svg-invalid-byte', {
    kind: 'image', entry: 'logo.svg', expect: 'K-TEXT-1',
    also: ['K-IMAGE-1'], also_why: 'An XML parser can refuse a file that is not valid in its encoding, so a home can give K-IMAGE-1.',
    files: { 'logo.svg': bytesOf('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <title>Caf', [0xe9], '</title>\n  <rect width="64" height="64" fill="#336699"/>\n</svg>\n') },
    what: 'The SVG entry has the byte E9 in its title, which is not valid UTF-8 there.',
  });
  add('image/invalid/K-TEXT-1-svg-utf16', {
    kind: 'image', entry: 'logo.svg', expect: 'K-TEXT-1',
    also: ['K-IMAGE-1'], also_why: 'A home that reads the bytes as UTF-8 before it parses the XML can give K-IMAGE-1.',
    files: { 'logo.svg': utf16le('<?xml version="1.0" encoding="UTF-16"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <rect width="64" height="64" fill="#336699"/>\n</svg>\n') },
    what: 'The SVG entry is in UTF-16 and says so in its XML declaration. It is well-formed XML, but an SVG entry MUST be valid UTF-8.',
  });
  add('image/invalid/K-IMAGE-1-not-closed', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <rect width="64" height="64" fill="#336699"/>\n  <g>\n    <circle cx="32" cy="32" r="20" fill="#ffffff"/>\n' },
    what: 'The g element and the svg element are not closed: the file stops before its end.',
  });
  add('image/invalid/K-IMAGE-1-mismatched-tags', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <g><text x="4" y="32">Text</g></text>\n</svg>\n' },
    what: 'The end tags of g and text are in the incorrect sequence.',
  });
  add('image/invalid/K-IMAGE-1-unquoted-attribute', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width=64 height=64>\n  <rect width=64 height=64 fill=#336699>\n</svg>\n' },
    what: 'The attribute values have no quotes and the rect element is not closed. A browser shows this as HTML, but it is not well-formed XML.',
  });
  add('image/invalid/K-IMAGE-1-two-roots', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4"/></svg>\n' },
    what: 'The file has two svg elements at the top level. Well-formed XML has one root element.',
  });
  add('image/invalid/K-IMAGE-1-root-not-svg', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': '<?xml version="1.0" encoding="UTF-8"?>\n<drawing>\n  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>\n</drawing>\n' },
    what: 'The file is well-formed XML, but its root element is "drawing". The svg element is a child of the root.',
  });
  add('image/invalid/K-IMAGE-1-html-document', {
    kind: 'image', entry: 'logo.svg', expect: 'K-IMAGE-1',
    files: { 'logo.svg': '<html xmlns="http://www.w3.org/1999/xhtml">\n<head><title>Not an image</title></head>\n<body><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg></body>\n</html>\n' },
    what: 'The file is a well-formed XHTML document with an svg element in its body. The root element is "html".',
  });
  add('image/invalid/K-IMAGE-2-png-is-jpeg', {
    kind: 'image', entry: 'pixel.png', expect: 'K-IMAGE-2',
    files: { 'pixel.png': jpeg() },
    what: 'The entry has the ending .png, but its bytes are a JPEG image.',
  });
  add('image/invalid/K-IMAGE-2-jpg-is-png', {
    kind: 'image', entry: 'pixel.jpg', expect: 'K-IMAGE-2',
    files: { 'pixel.jpg': png() },
    what: 'The entry has the ending .jpg, but its bytes are a PNG image.',
  });
  add('image/invalid/K-IMAGE-2-gif-is-png', {
    kind: 'image', entry: 'pixel.gif', expect: 'K-IMAGE-2',
    files: { 'pixel.gif': png() },
    what: 'The entry has the ending .gif, but its bytes are a PNG image.',
  });
  add('image/invalid/K-IMAGE-2-webp-is-wav', {
    kind: 'image', entry: 'pixel.webp', expect: 'K-IMAGE-2',
    files: { 'pixel.webp': wav() },
    what: 'The entry has the ending .webp, but its bytes are a WAV sound. The two formats start with "RIFF"; bytes 9 to 12 are "WAVE" and not "WEBP".',
  });
  add('image/invalid/K-IMAGE-2-avif-is-png', {
    kind: 'image', entry: 'pixels.avif', expect: 'K-IMAGE-2',
    files: { 'pixels.avif': png() },
    what: 'The entry has the ending .avif, but its bytes are a PNG image.',
  });
  add('image/invalid/K-IMAGE-2-png-is-svg', {
    kind: 'image', entry: 'logo.png', expect: 'K-IMAGE-2',
    files: { 'logo.png': svg() },
    what: 'The entry has the ending .png, but its bytes are the text of an SVG image.',
  });
  add('image/invalid/K-IMAGE-2-png-is-html', {
    kind: 'image', entry: 'photo.png', expect: 'K-IMAGE-2',
    files: { 'photo.png': htmlPage({ title: 'A page with the name of an image', body: '<script>document.title = "This page has the ending .png";</script>' }) },
    what: 'The entry has the ending .png, but its bytes are an HTML page with a script.',
  });
  add('image/invalid/K-IMAGE-2-png-empty', {
    kind: 'image', entry: 'pixel.png', expect: 'K-IMAGE-2',
    files: { 'pixel.png': new Uint8Array(0) },
    what: 'The entry has the ending .png and zero bytes, so it does not start with the signature of a PNG file.',
  });

  // ----- code -------------------------------------------------------------------------------------------
  add('code/valid/python', {
    kind: 'code', entry: 'main.py', files: { 'main.py': code() },
    what: 'One Python file with a function and a call of it.',
  });
  add('code/valid/several-files', {
    kind: 'code', entry: 'src/main.py',
    files: { 'src/main.py': 'from util import total\n\nprint(total([12, 30]))\n', 'src/util.py': 'def total(costs):\n    return sum(costs)\n', 'README.md': '# Fixture\n\nRun `python src/main.py`.\n' },
    what: 'Three files. The entry is in a folder.',
  });
  add('code/valid/no-ending', {
    kind: 'code', entry: 'Makefile',
    files: { Makefile: 'all:\n\t@echo "A file name with no ending"\n' },
    what: 'The entry is "Makefile". A name with no ending is text/plain when the bytes are valid UTF-8.',
  });
  add('code/valid/unknown-ending', {
    kind: 'code', entry: 'query.zzq',
    files: { 'query.zzq': 'select item, cost from costs where cost > 10\n' },
    what: 'The entry has the ending .zzq, which is not in the media type table. The bytes are valid UTF-8, so the type is text/plain.',
  });
  add('code/valid/html-as-code', {
    kind: 'code', entry: 'snippet.html',
    files: { 'snippet.html': '<button onclick="alert(1)">A snippet that a host shows as text</button>\n' },
    what: 'The entry is an HTML file of the kind code (text/html). The kind code has only the check for valid UTF-8, and no host runs the file.',
  });
  add('code/valid/json-entry', {
    kind: 'code', entry: 'package.json',
    design: '14',
    files: { 'package.json': '{\n  "name": "fixture",\n  "private": true\n}\n' },
    what: 'The entry is "package.json". Its media type is application/json. K-ENTRY-2 does not apply to the kind code: a home that lists code MUST accept each entry that is valid UTF-8, with any media type.',
  });
  add('code/invalid/K-ENTRY-1-entry-missing', {
    kind: 'code', entry: 'main.py', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'util.py': 'def total(costs):\n    return sum(costs)\n' },
    what: 'The entry is "main.py", but the artifact has only "util.py".',
  });
  add('code/invalid/K-TEXT-1-windows-1252', {
    kind: 'code', entry: 'main.py', expect: 'K-TEXT-1',
    files: { 'main.py': latin1('# -*- coding: latin-1 -*-\nprint("caf\u00e9")\n') },
    what: 'The Python entry is in Latin-1. The byte E9 is not valid UTF-8 there.',
  });
  add('code/invalid/K-TEXT-1-binary', {
    kind: 'code', entry: 'tool', expect: 'K-TEXT-1', design: '14',
    files: { tool: bytesOf([0x7f], 'ELF', [0x02, 0x01, 0x01, 0x00, 0xff, 0xfe, 0xfd, 0xfc, 0x80, 0x81, 0x00, 0x00, 0x02, 0x00, 0x3e, 0x00]) },
    what: 'The entry is binary data (the first bytes of a program file), not text. Its media type is application/octet-stream, but K-ENTRY-2 does not apply to the kind code: the rule is K-TEXT-1, and the answer is not `unsupported`.',
  });

  // ----- file -------------------------------------------------------------------------------------------
  add('file/valid/pdf', {
    kind: 'file', entry: 'report.pdf', files: { 'report.pdf': pdf() }, text: [FIXTURE_TEXT.pdf], design: '5',
    what: 'A PDF file with one page and one line of text.',
  });
  add('file/valid/mp3', {
    kind: 'file', entry: 'silence.mp3', files: { 'silence.mp3': mp3() }, design: '5',
    what: 'An MP3 file with four frames of silence.',
  });
  add('file/valid/wav', {
    kind: 'file', entry: 'silence.wav', files: { 'silence.wav': wav() }, design: '5',
    what: 'A WAV file with eight samples of silence.',
  });
  add('file/valid/mp4', {
    kind: 'file', entry: 'frame.mp4', files: { 'frame.mp4': mp4() }, design: '5',
    what: 'An MP4 file with one video frame.',
  });
  add('file/valid/zip', {
    kind: 'file', entry: 'archive.zip', files: { 'archive.zip': zipFile() }, design: '5',
    what: 'A zip file with one text file.',
  });
  add('file/valid/zip-with-odd-names', {
    kind: 'file', entry: 'archive.zip', design: '5',
    files: { 'archive.zip': zipFile({ entries: [{ name: '../outside.txt', bytes: 'A name that leaves the folder.\n' }, { name: 'macro/vbaProject.bin', bytes: oleStub('not a macro') }, { name: 'a.txt', bytes: 'One.\n' }, { name: 'A.TXT', bytes: 'Two.\n' }] }) },
    what: 'A zip file whose entries have names that a bundle MUST NOT have ("../outside.txt", names that are different only by case). The content of a `file` artifact is opaque: the home stores the bytes and MUST accept the file.',
  });
  add('file/invalid/K-ENTRY-1-entry-missing', {
    kind: 'file', entry: 'report.pdf', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'readme.md': '# Read me\n\nThe file is not here.\n' },
    what: 'The entry is "report.pdf", but the artifact has only "readme.md".',
  });
  const fileAlso = 'A home that creates the artifact in one call gives `unsupported` for a format that it does not list. K-ENTRY-2 is the rule of an edit.';
  add('file/invalid/K-ENTRY-2-octet-stream', {
    kind: 'file', entry: 'data.bin', expect: 'K-ENTRY-2', applies: 'does-not-list', start_entry: 'report.pdf',
    also: ['unsupported'], also_why: fileAlso,
    files: { 'report.pdf': pdf(), 'data.bin': bytesOf([0x00, 0xff, 0xfe, 0x80, 0x81, 0x7f, 0x00, 0x01, 0xc0, 0xc1, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa]) },
    what: 'The entry is binary data with the ending .bin (application/octet-stream). The case applies only to a home that does not list that media type for the kind file.',
  });
  add('file/invalid/K-ENTRY-2-wasm', {
    kind: 'file', entry: 'module.wasm', expect: 'K-ENTRY-2', applies: 'does-not-list',
    also: ['unsupported'], also_why: fileAlso,
    files: { 'module.wasm': wasm() },
    what: 'The entry is a WebAssembly module (application/wasm). The case applies only to a home that does not list that media type for the kind file.',
  });

  // ----- custom kinds -----------------------------------------------------------------------------------
  const customNote = 'The case applies to a home that lists the custom kind. A home that lists only the base kind imports a bundle of the artifact as the base kind.';
  add('custom/valid/motion-base-page', {
    kind: 'com.example/motion', base: 'page', entry: 'index.html', design: '5.3',
    files: {
      'index.html': htmlPage({ title: 'Motion design', body: '<canvas id="stage" width="320" height="180"></canvas>\n<script src="player.js"></script>' }),
      'player.js': "fetch('scene.motion.json').then(function (response) { return response.json(); }).then(function (scene) {\n  document.title = scene.name;\n});\n",
      'scene.motion.json': '{\n  "name": "Fixture scene",\n  "duration": 2,\n  "layers": [{ "shape": "circle", "from": [0, 90], "to": [320, 90] }]\n}\n',
      'CONTEXT.md': '# Purpose\n\nA motion design. The native data is in `scene.motion.json`; `index.html` plays it.\n',
    },
    what: `A custom kind with the base page: the entry is a valid page, and the native data is in a different file. ${customNote}`,
  });
  add('custom/valid/whiteboard-no-base', {
    kind: 'com.example/whiteboard', entry: 'board.json', design: '5.3',
    files: { 'board.json': '{\n  "format": "com.example/whiteboard",\n  "shapes": [{ "type": "note", "x": 10, "y": 10, "text": "A note" }]\n}\n' },
    what: 'A custom kind without a base. A home that does not list the kind answers `unsupported` to a create and to an import.',
  });
  add('custom/invalid/K-ENTRY-1-entry-missing', {
    kind: 'com.example/motion', base: 'page', entry: 'index.html', expect: 'K-ENTRY-1', applies: 'lists-kind',
    files: { 'scene.motion.json': '{ "name": "Fixture scene" }\n' },
    what: `A custom kind with the base page. The entry is "index.html", but the artifact has only the native data. K-ENTRY-1 is a check for all kinds. ${customNote}`,
  });
  add('custom/invalid/K-SLIDES-2-base-slides-duplicate-id', {
    kind: 'com.example/storyboard', base: 'slides', entry: 'index.html', expect: 'K-SLIDES-2',
    files: { 'index.html': deckBody(`${slide('scene', 'One')}${slide('scene', 'Two')}`), 'board.json': '{ "scenes": 2 }\n' },
    what: `A custom kind with the base slides. Two section children of body have the id "scene", so the files break a check of the base kind. ${customNote}`,
  });
  add('custom/invalid/K-PAGE-1-base-page-entry-not-index', {
    kind: 'com.example/motion', base: 'page', entry: 'player.html', expect: 'K-PAGE-1',
    files: { 'player.html': htmlPage({ title: 'Motion design' }), 'scene.motion.json': '{ "name": "Fixture scene" }\n' },
    what: `A custom kind with the base page. The entry is "player.html", not "index.html", so the files break a check of the base kind. ${customNote}`,
  });
  add('custom/invalid/K-SHEET-1-base-sheet-short-record', {
    kind: 'com.example/ledger', base: 'sheet', entry: 'ledger.csv', expect: 'K-SHEET-1',
    files: { 'ledger.csv': 'date,item,cost\r\n2026-12-01,Paper,12\r\n2026-12-02,Ink\r\n' },
    what: `A custom kind with the base sheet. Record 3 has two fields and the header row has three, so the files break a check of the base kind. ${customNote}`,
  });

  return cases;
}

/**
 * Each fixture case, made by the builders (not read from disk):
 *   { name, group, title, kind, base?, entry, entry_type, files: [{ path, bytes }], expect, design, what,
 *     applies, also?, also_why?, disputed?, start_entry?, home_limit?, recommended_warning?, text?, parts? }
 *
 *   name          "<group>/valid/<case>" or "<group>/invalid/<RULE>-<case>". `group` is the kind, or "custom".
 *   expect        "valid", or the rule identifier that a home MUST give in `invalid_edit.rule`
 *   applies       when the case is a test for a home:
 *                   "lists"          the home lists `entry_type` for the kind
 *                   "lists-kind"     the home lists the kind (the entry is not there, or has a type that the
 *                                    kind does not permit)
 *                   "does-not-list"  the home lists the kind `file`, but not `entry_type` for it
 *   also          other answers that the specification also permits for the case: rule identifiers, or "unsupported"
 *   disputed      present when the answer depends on a point that the specification does not decide; a test that
 *                 fails on such a case reports that
 *   start_entry   a different entry with which the same files are valid: create the artifact with it, then
 *                 send an edit that sets `entry` to the entry of the case
 *   home_limit    for K-OOXML-4: the size (not compressed) and the number of entries of the file
 *   text          strings that the content of the entry holds (for `artifact_render` with text/markdown)
 *   parts         the number of parts (slides or worksheets) of the entry
 */
export function allCases() {
  cachedCases ??= Object.freeze(buildCases().map((item) => Object.freeze(item)));
  return cachedCases;
}

/** One case made by the builders, by name. Throws when there is no such case. */
export function buildFixture(name) {
  const found = allCases().find((item) => item.name === name);
  if (!found) throw new Error(`There is no fixture with the name "${name}". Run "pa-conformance fixtures --list" to see the names.`);
  return found;
}

/**
 * Does a fixture case apply to a home? `kinds` is the `kinds` map of the home metadata.
 * options.operation   'create' (default), or 'import'. An import of a custom kind with `base` also works at a
 *                     home that lists only the base kind (design 5.3), so more cases apply to an import.
 * Result: { applies, reason }. When `applies` is false, a test gives `skip` with the reason.
 */
export function fixtureApplies(fixture, kinds, { operation = 'create' } = {}) {
  const base = operation === 'import' && fixture.kind.includes('/') ? fixture.base : undefined;
  const listed = [fixture.kind, base].find((kind) => kind !== undefined && kinds && Object.hasOwn(kinds, kind));
  if (listed === undefined) {
    return { applies: false, reason: `The home does not list the kind "${fixture.kind}"${base ? ` or its base kind "${base}"` : ''}.` };
  }
  if (fixture.applies === 'lists-kind') return { applies: true, reason: '' };
  const listsType = kindAccepts(kinds, listed, fixture.entry_type);
  if (fixture.applies === 'does-not-list') {
    return listsType
      ? { applies: false, reason: `The home lists "${fixture.entry_type}" for the kind "${listed}", so it accepts this file.` }
      : { applies: true, reason: '' };
  }
  return listsType ? { applies: true, reason: '' } : { applies: false, reason: `The home does not list "${fixture.entry_type}" for the kind "${listed}".` };
}

// =========================================================================================================
// 4. The folder fixtures/
// =========================================================================================================

// The folders of fixtures/ that this file owns. The folder fixtures/probe/ has a different owner.
const GROUPS = Object.freeze(['page', 'document', 'slides', 'sheet', 'diagram', 'image', 'code', 'file', 'custom']);

const GITATTRIBUTES = `# The fixture files are compared byte for byte. Git must not change their line ends.\n/index.json -text\n${GROUPS.map((group) => `/${group}/** -text\n`).join('')}`;

function indexEntry(item) {
  const { group, files, ...rest } = item;
  return {
    ...rest,
    files: files.map((file) => ({
      path: file.path,
      file: `${item.name}/${file.path}`,
      type: mediaTypeOf(file.path, file.bytes),
      size: file.bytes.length,
      sha256: sha256Hex(file.bytes),
    })),
  };
}

/** The content of fixtures/index.json, as an object. */
export function fixtureIndex() {
  return {
    spec: FIXTURES_SPEC,
    note: 'Made by lib/fixtures.mjs. Do not edit this file or the files that it lists: run "pa-conformance fixtures --write" to make them again.',
    fields: {
      name: 'The name of the case and its folder: <kind>/valid/<case> or <kind>/invalid/<RULE>-<case>. For a custom kind the first part is "custom".',
      title: 'A title for the artifact.',
      kind: 'The kind of the artifact.',
      base: 'Only for a custom kind: the base kind.',
      entry: 'The path of the entry file.',
      entry_type: 'The media type that the specification gives to the entry.',
      files: 'Each file: `path` in the artifact, `file` on disk (relative to this folder), `type`, `size` and `sha256`.',
      expect: '"valid": a home MUST accept the files. If not, the rule identifier that a home MUST give in `invalid_edit.rule` (in `invalid_request.rule` for an import).',
      design: 'The section of the specification.',
      what: 'One line that says what the case shows, or what is wrong.',
      applies: '"lists": for a home that lists `entry_type` for the kind. "lists-kind": for a home that lists the kind. "does-not-list": for a home that lists the kind but not `entry_type`.',
      also: 'Other answers that the specification also permits: rule identifiers, or the error code "unsupported".',
      also_why: 'The cause of `also`: why the specification permits the other answers.',
      disputed: 'Present when the answer depends on a point that the specification does not decide.',
      start_entry: 'A different entry with which the same files are valid. Create the artifact with it, then send an edit that sets `entry`.',
      home_limit: 'For K-OOXML-4: `unpacked_bytes` and `entries` of the file. The home gives the rule only if its limit is below these numbers.',
      recommended_warning: 'The specification recommends that the home gives a warning for this case.',
      text: 'Strings that the content of the entry holds.',
      parts: 'The number of slides or worksheets of the entry.',
    },
    rules: RULES,
    cases: allCases().map(indexEntry),
  };
}

/** Each file of fixtures/ that the builders make: a Map from the path (relative to fixtures/) to the bytes. */
export function fixtureTree() {
  const tree = new Map();
  tree.set('.gitattributes', encoder.encode(GITATTRIBUTES));
  tree.set('index.json', encoder.encode(`${JSON.stringify(fixtureIndex(), null, 2)}\n`));
  for (const item of allCases()) {
    for (const file of item.files) tree.set(`${item.name}/${file.path}`, file.bytes);
  }
  return tree;
}

async function listFiles(dir, prefix = '') {
  const out = [];
  let items;
  try {
    items = await readdir(join(dir, prefix), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return out;
    throw error;
  }
  for (const item of items) {
    const path = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) out.push(...(await listFiles(dir, path)));
    else out.push(path);
  }
  return out;
}

/**
 * Make the folder fixtures/ again from the builders. Removes the folders of the kinds first, so that no old
 * file stays. Does not touch fixtures/probe/ or any other folder.
 * Result: { dir, cases, files, bytes }.
 */
export async function writeFixtures({ dir = FIXTURES_DIR } = {}) {
  const tree = fixtureTree();
  await mkdir(dir, { recursive: true });
  for (const group of GROUPS) await rm(join(dir, group), { recursive: true, force: true });
  let bytes = 0;
  for (const [path, content] of tree) {
    const target = join(dir, ...path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    bytes += content.length;
  }
  return { dir, cases: allCases().length, files: tree.size, bytes };
}

/**
 * Compare the folder fixtures/ with what the builders make.
 * Result: { ok, problems: [{ path, problem }] } where `problem` is "missing" (the builders make the file,
 * the folder does not have it), "different" (the bytes are not the same) or "extra" (a file in a folder of
 * a kind that the builders do not make).
 */
export async function checkFixtures({ dir = FIXTURES_DIR } = {}) {
  const tree = fixtureTree();
  const problems = [];
  for (const [path, content] of tree) {
    let onDisk;
    try {
      onDisk = await readFile(join(dir, ...path.split('/')));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      problems.push({ path, problem: 'missing' });
      continue;
    }
    if (onDisk.length !== content.length || !onDisk.equals(content)) problems.push({ path, problem: 'different' });
  }
  for (const group of GROUPS) {
    for (const path of await listFiles(dir, group)) {
      if (!tree.has(path)) problems.push({ path, problem: 'extra' });
    }
  }
  return { ok: problems.length === 0, problems };
}

const indexCache = new Map();

/** The parsed fixtures/index.json of a folder. */
export async function loadIndex({ dir = FIXTURES_DIR } = {}) {
  if (!indexCache.has(dir)) {
    let text;
    try {
      text = await readFile(join(dir, 'index.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`"${join(dir, 'index.json')}" is not there. Run "pa-conformance fixtures --write" to make the fixture files.`);
      throw error;
    }
    indexCache.set(dir, JSON.parse(text));
  }
  return indexCache.get(dir);
}

/**
 * Read one case from the folder fixtures/: the fields of its index entry, with `files` as
 * [{ path, bytes, type, size, sha256 }]. This is the value of `ctx.fixture(name)`.
 * Throws when the name is not in the index, or when a file is not the one that the index describes.
 */
export async function loadFixture(name, { dir = FIXTURES_DIR } = {}) {
  const index = await loadIndex({ dir });
  const found = index.cases.find((item) => item.name === name);
  if (!found) throw new Error(`There is no fixture with the name "${name}". Run "pa-conformance fixtures --list" to see the names.`);
  const files = [];
  for (const file of found.files) {
    let bytes;
    try {
      bytes = new Uint8Array(await readFile(join(dir, ...file.file.split('/'))));
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`The fixture file "${file.file}" is not there. Run "pa-conformance fixtures --write" to make the fixture files again.`);
      throw error;
    }
    if (bytes.length !== file.size || sha256Hex(bytes) !== file.sha256) {
      throw new Error(`The fixture file "${file.file}" is not the file that fixtures/index.json describes. Run "pa-conformance fixtures --write" to make the fixture files again.`);
    }
    files.push({ path: file.path, bytes, type: file.type, size: file.size, sha256: file.sha256 });
  }
  return { ...found, files };
}

/** The names of the cases in the index of a folder, with an optional filter: { kind, expect, group }. */
export async function listFixtures({ dir = FIXTURES_DIR, kind, expect, group } = {}) {
  const index = await loadIndex({ dir });
  return index.cases
    .filter((item) => (kind === undefined || item.kind === kind) && (expect === undefined || item.expect === expect) && (group === undefined || item.name.startsWith(`${group}/`)))
    .map((item) => item.name);
}

// =========================================================================================================
// 5. The command
// =========================================================================================================

/**
 * The command `pa-conformance fixtures`, for bin/pa-conformance.mjs:
 *   fixtures --write    make the folder fixtures/ again from the builders (also with no option)
 *   fixtures --check    compare the folder with the builders; exit code 1 when they are different
 *   fixtures --list     print each case: what is expected, the name, and what the case shows
 * `argv` is the list of arguments after "fixtures". `io` can have `stdout` (an object with `write`) and
 * `dir` (a different folder, for tests). Result: the exit code (0, 1 when --check finds a difference, 2 for
 * an option that is not known).
 */
export async function fixturesCommand(argv = [], io = {}) {
  const dir = io.dir ?? FIXTURES_DIR;
  const write = typeof io.write === 'function' ? io.write : (text) => (io.stdout ?? process.stdout).write(text);
  const known = new Set(['--write', '--check', '--list', '--help', '-h']);
  const unknown = argv.find((argument) => !known.has(argument));
  if (unknown !== undefined || argv.includes('--help') || argv.includes('-h')) {
    write(
      `${unknown !== undefined ? `"${unknown}" is not an option of this command.\n\n` : ''}Usage: pa-conformance fixtures [--write | --check | --list]\n\n  --write   Make the folder fixtures/ again from the builders in lib/fixtures.mjs.\n  --check   Compare the folder fixtures/ with the builders. The exit code is 1 when they are different.\n  --list    Print each fixture case.\n`,
    );
    return unknown !== undefined ? 2 : 0;
  }
  if (argv.includes('--list')) {
    for (const item of allCases()) write(`${item.expect.padEnd(11)} ${item.name}\n            ${item.what}\n`);
    write(`\n${allCases().length} cases.\n`);
    return 0;
  }
  if (argv.includes('--check')) {
    const result = await checkFixtures({ dir });
    if (result.ok) {
      write(`The folder ${dir} agrees with the builders (${allCases().length} cases).\n`);
      return 0;
    }
    for (const problem of result.problems) write(`${problem.problem.padEnd(10)} ${problem.path}\n`);
    write(`\nThe folder ${dir} does not agree with the builders: ${result.problems.length} files. Run "pa-conformance fixtures --write" to make it again.\n`);
    return 1;
  }
  const result = await writeFixtures({ dir });
  indexCache.delete(dir);
  write(`Wrote ${result.cases} cases (${result.files} files, ${result.bytes} bytes) to ${result.dir}\n`);
  return 0;
}

/** The files next to the entry in an artifact with the probe page. The suite gets them from the address of the frame. */
export const PROBE_FILES = Object.freeze([
  { path: 'assets/drawing.svg', text: Buffer.from(svg()).toString('utf8') },
  { path: 'assets/page.html', text: '<!doctype html>\n<title>A file of the artifact</title>\n<script>document.title = "It ran";</script>\n' },
  { path: 'assets/style.css', text: 'body { margin: 0; }\n' },
  { path: 'assets/notes.md', text: '# Notes\n\nCaf\u00e9\n' },
  { path: 'assets/main.js', text: 'export const value = 1;\n' },
]);
