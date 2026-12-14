// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The small format checks: CSV (K-SHEET-1), SVG (K-IMAGE-1), raster images
// (K-IMAGE-2) and Vega-Lite (K-DIAGRAM-1).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CSV_DEFAULT_KEPT_FIELDS, csvProblem, parseCsv } from '../src/checks/csv.ts';
import { SaxesParser } from 'saxes';

import { XML_MAX_ATTRIBUTES, XML_MAX_DEPTH, XML_MAX_OPEN_ATTRIBUTES, XML_SMALL_BYTES, rasterProblem, svgProblem as checkSvg, vegaLiteProblem } from '../src/checks/xml.ts';
import { isPlainText } from '../src/paths.ts';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** The message of the SVG check. The tests on the rules call the check itself. */
const svgProblem = (bytes: Uint8Array): string | null => checkSvg(bytes)?.message ?? null;

/** Before the root of a picture: it makes the file larger than the size up to which attributes have no limit. */
const PADDING = `<!--${' '.repeat(XML_SMALL_BYTES)}-->`;

/** A message is for a person and for a model: one line of plain text that ends as a sentence. */
function assertMessage(message: string | null | undefined): asserts message is string {
  assert.equal(typeof message, 'string');
  assert.ok(isPlainText(message as string), `plain text: ${JSON.stringify(message)}`);
  assert.ok((message as string).length > 20 && (message as string).length < 700, `length: ${(message as string).length}`);
}

// ---- CSV ----------------------------------------------------------------------------------------------------------

const CSV_VALID: [name: string, source: string, records: string[][]][] = [
  ['one record, no line break', 'a,b,c', [['a', 'b', 'c']]],
  ['a final LF is optional', 'a,b\n1,2\n', [['a', 'b'], ['1', '2']]],
  ['CRLF ends a record', 'a,b\r\n1,2\r\n', [['a', 'b'], ['1', '2']]],
  ['CRLF and LF in one file', 'a,b\r\n1,2\n3,4', [['a', 'b'], ['1', '2'], ['3', '4']]],
  ['empty fields', 'a,,c\n,,\n', [['a', '', 'c'], ['', '', '']]],
  ['a comma at the end is one more empty field', 'a,b,\n1,2,', [['a', 'b', ''], ['1', '2', '']]],
  ['a quoted field', '"a","b"\n"1","2"', [['a', 'b'], ['1', '2']]],
  ['a comma in a quoted field', 'name,note\n"Doe, Jane","x"', [['name', 'note'], ['Doe, Jane', 'x']]],
  ['a doubled quote in a quoted field', 'a\n"say ""hi"""\n', [['a'], ['say "hi"']]],
  ['a quoted field that is only a doubled quote', '""""', [['"']]],
  ['an empty quoted field', 'a,b\n"",""\n', [['a', 'b'], ['', '']]],
  ['a line break in a quoted field', 'a,b\n"line 1\nline 2","x"\n', [['a', 'b'], ['line 1\nline 2', 'x']]],
  ['CRLF in a quoted field', 'a\n"x\r\ny"\r\n', [['a'], ['x\r\ny']]],
  ['a quoted field at the end of the file', 'a,b\n1,"2"', [['a', 'b'], ['1', '2']]],
  ['a quoted field before CRLF', '"a"\r\n"b"\r\n', [['a'], ['b']]],
  ['spaces are part of a field', ' a , b \n 1 , 2 ', [[' a ', ' b '], [' 1 ', ' 2 ']]],
  ['text that looks like a formula is text', 'a\n=SUM(A1:A9)\n', [['a'], ['=SUM(A1:A9)']]],
  ['other characters', 'naïve,\u{1F600}\né,\t', [['naïve', '\u{1F600}'], ['é', '\t']]],
  ['a byte-order mark is not part of the first field', '﻿a,b\n1,2\n', [['a', 'b'], ['1', '2']]],
  ['a byte-order mark before a quote', '﻿"a",b\n', [['a', 'b']]],
  ['a blank line in a table of one column is an empty field', 'a\n\nb\n', [['a'], [''], ['b']]],
  ['a blank last line in a table of one column', 'a\n\n', [['a'], ['']]],
  ['a file that is one line break', '\n', [['']]],
  ['a file that is one CRLF', '\r\n', [['']]],
  ['a CR with no LF is text', 'a,b\rc,d', [['a', 'b\rc', 'd']]],
  ['a CR at the end of the file is text', 'a,b\r', [['a', 'b\r']]],
  ['two CR before LF: one is text', 'a\r\r\nb\r\r\n', [['a\r'], ['b\r']]],
  ['one field', 'x', [['x']]],
];

for (const [name, source, records] of CSV_VALID) {
  test(`csv valid: ${name}`, () => {
    const result = parseCsv(source);
    assert.deepEqual(result, { ok: true, records, total: records.length });
    assert.equal(csvProblem(source), null);
  });
}

test('csv: an empty file is an empty table', () => {
  assert.deepEqual(parseCsv(''), { ok: true, records: [], total: 0 });
  assert.deepEqual(parseCsv('﻿'), { ok: true, records: [], total: 0 });
  assert.equal(csvProblem(''), null);
});

const CSV_INVALID: [name: string, source: string, record: number, words: RegExp][] = [
  ['a quote in a field without quotes', 'a,b\n1,2"3\n', 2, /does not start with a double quote/],
  ['a quote in the middle of the first field', 'a"b', 1, /field 1.*does not start with a double quote/],
  ['a quote at the end of a field without quotes', 'x\nab"\n', 2, /does not start with a double quote/],
  ['a space before a quoted field', 'a,b\n1, "2"\n', 2, /field 2.*does not start with a double quote/],
  ['text after the closing quote', 'a,b\n"1"x,2\n', 2, /follows the closing double quote/],
  ['a space after the closing quote', 'a,b\n"1" ,2\n', 2, /follows the closing double quote/],
  ['a quote that is not doubled in a quoted field', 'a\n"say "hi""\n', 2, /follows the closing double quote/],
  ['a CR with no LF after the closing quote', 'a\n"x"\rb\n', 2, /follows the closing double quote/],
  ['no closing quote', 'a,b\n"1,2\n3,4\n', 2, /no double quote closes it/],
  ['a file that is one quote', '"', 1, /no double quote closes it/],
  ['a quoted field that ends in a doubled quote only', 'a\n"x""', 2, /no double quote closes it/],
  ['fewer fields', 'a,b,c\n1,2\n', 2, /Record 2 has 2 fields, but record 1 has 3 fields/],
  ['more fields', 'a,b\n1,2\n1,2,3\n', 3, /Record 3 has 3 fields, but record 1 has 2 fields/],
  ['one field against two', 'a,b\nx\n', 2, /Record 2 has 1 field, but record 1 has 2 fields/],
  ['a comma at the end of one record only', 'a,b\n1,2,\n', 2, /Record 2 has 3 fields/],
  ['a blank line in the middle', 'a,b\n\n1,2\n', 2, /Record 2 is a blank line/],
  ['a blank last line', 'a,b\n1,2\n\n', 3, /Record 3 is a blank line.*not two/],
  ['a blank first line', '\na,b\n', 2, /Record 2 has 2 fields, but record 1 has 1 field\b/],
  ['a comma that is not in quotes', 'name,note\nDoe, Jane,x\n', 2, /between double quotes/],
];

for (const [name, source, record, words] of CSV_INVALID) {
  test(`csv invalid: ${name}`, () => {
    const result = parseCsv(source);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.record, record);
    assert.match(result.message, words);
    assertMessage(result.message);
    assert.deepEqual(csvProblem(source), { record, message: result.message });
  });
}

test('csv: the record number counts records, not lines', () => {
  const result = parseCsv('a,b\n"x\ny\nz",2\n3\n');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.record, 3);
});

test('csv: the full file is checked, and no more than the limit is kept', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => `${i},x,y`);
  const source = rows.join('\n');
  const all = parseCsv(source);
  assert.ok(all.ok);
  assert.equal(all.records.length, 1000);
  assert.equal(all.total, 1000);

  const some = parseCsv(source, { maxKeptFields: 10 });
  assert.ok(some.ok);
  assert.deepEqual(some.records, [['0', 'x', 'y'], ['1', 'x', 'y'], ['2', 'x', 'y']], 'only full records, from the start');
  assert.equal(some.total, 1000);

  const none = parseCsv(source, { maxKeptFields: 0 });
  assert.deepEqual(none, { ok: true, records: [], total: 1000 });
  assert.deepEqual(parseCsv(source, { maxKeptFields: Number.NaN }), { ok: true, records: [], total: 1000 });
  const everything = parseCsv(source, { maxKeptFields: Infinity });
  assert.ok(everything.ok && everything.records.length === 1000);

  // A fault after the kept part is still found.
  const bad = parseCsv(`${source}\n1,2`, { maxKeptFields: 10 });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.equal(bad.record, 1001);
});

test('csv: huge input is read in time that grows with its length, and the default keeps a bounded table', () => {
  // Four million fields in one record, then in four million records.
  const wide = ','.repeat(4_000_000);
  const started = performance.now();
  const one = parseCsv(wide);
  assert.ok(one.ok);
  assert.equal(one.total, 1);
  assert.deepEqual(one.records, [], 'a record over the limit is not kept in part');

  const tall = 'x\n'.repeat(4_000_000);
  const many = parseCsv(tall);
  assert.ok(many.ok);
  assert.equal(many.total, 4_000_000);
  assert.equal(many.records.length, CSV_DEFAULT_KEPT_FIELDS, 'no more than the limit');

  // Quotes that never close, and a field of doubled quotes: neither makes the reader go back over the text.
  assert.equal(parseCsv(`"${'a'.repeat(4_000_000)}`).ok, false);
  assert.equal(csvProblem(`"${'""'.repeat(2_000_000)}"`), null);
  assert.equal(csvProblem(tall), null);
  assert.ok(performance.now() - started < 10_000, 'well under ten seconds');
});

// ---- SVG ----------------------------------------------------------------------------------------------------------

const NS = 'xmlns="http://www.w3.org/2000/svg"';

const SVG_VALID: [name: string, source: string][] = [
  ['the smallest picture', `<svg ${NS}/>`],
  ['a picture with shapes', `<svg ${NS} viewBox="0 0 10 10"><rect width="10" height="10" fill="#fff"/><circle cx="5" cy="5" r="4"/></svg>`],
  ['an XML declaration', `<?xml version="1.0" encoding="UTF-8"?>\n<svg ${NS}></svg>\n`],
  ['a byte-order mark', `﻿<?xml version="1.0"?><svg ${NS}/>`],
  ['a comment and a processing instruction before the root', `<!-- made by a program -->\n<?xml-stylesheet href="a.css"?>\n<svg ${NS}/>`],
  ['a DOCTYPE with only identifiers', `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg ${NS}/>`],
  ['a DOCTYPE with only a name', `<!DOCTYPE svg><svg ${NS}/>`],
  ['a bracket in a quoted identifier is not an internal subset', `<!DOCTYPE svg SYSTEM "http://example.com/[1].dtd"><svg ${NS}/>`],
  ['the namespace on a prefix', '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:g><svg:path d="M0 0"/></svg:g></svg:svg>'],
  ['a prefix of any name', '<s:svg xmlns:s="http://www.w3.org/2000/svg"/>'],
  ['other namespaces inside', `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:i="http://example.com/ns"><use xlink:href="#a"/><i:data i:x="1"/><metadata><x xmlns="urn:other"/></metadata></svg>`],
  ['the xml prefix needs no declaration', `<svg ${NS} xml:space="preserve" xml:lang="en"><text>a  b</text></svg>`],
  ['predefined entities and character references', `<svg ${NS}><text>&lt;a&gt; &amp; &quot;b&quot; &apos;c&apos; &#169; &#x1F600;</text></svg>`],
  ['CDATA with a style', `<svg ${NS}><style><![CDATA[ a > b { fill: red } ]]></style></svg>`],
  ['a script is not a reason to refuse', `<svg ${NS} onload="x()"><script>alert(1)</script><a href="http://example.com/">x</a></svg>`],
  ['an address on a different origin is not a reason to refuse', `<svg ${NS}><image href="https://example.com/a.png"/></svg>`],
  ['XML 1.1', `<?xml version="1.1"?><svg ${NS}/>`],
  ['text in other scripts', `<svg ${NS}><title>图 \u{1F600} café</title></svg>`],
  ['a prefix that nothing declares, on an element that is not the root', `<svg ${NS}><x:g/></svg>`],
  ['a prefix that nothing declares, on an attribute', `<svg ${NS} inkscape:version="1"/>`],
  ['white space after the root', `<svg ${NS}></svg>\n\n  <!-- end -->\n`],
];

for (const [name, source] of SVG_VALID) {
  test(`svg valid: ${name}`, () => {
    assert.equal(svgProblem(text(source)), null);
  });
}

const SVG_INVALID: [name: string, source: string | Uint8Array, words: RegExp][] = [
  ['an empty file', '', /not well-formed XML.*root element/],
  ['plain text', 'a picture of a cat', /not well-formed XML/],
  ['an element that is not closed', `<svg ${NS}><g></svg>`, /not well-formed XML \(line 1, column \d+: unexpected close tag\)/],
  ['a root that is not closed', `<svg ${NS}><g/>`, /not well-formed XML.*unclosed tag/],
  ['two roots', `<svg ${NS}/><svg ${NS}/>`, /not well-formed XML.*one root/],
  ['text after the root', `<svg ${NS}/>tail`, /not well-formed XML/],
  ['an attribute with no quotes', `<svg ${NS} width=10/>`, /not well-formed XML/],
  ['an attribute two times', `<svg ${NS} id="a" id="b"/>`, /not well-formed XML.*duplicate attribute/],
  ['an ampersand that is not escaped', `<svg ${NS}><text>a & b</text></svg>`, /not well-formed XML/],
  ['an entity that XML does not define', `<svg ${NS}><text>a&nbsp;b</text></svg>`, /not well-formed XML.*undefined entity/],
  ['a "<" in an attribute', `<svg ${NS} a="<"/>`, /not well-formed XML/],
  ['a control character', `<svg ${NS}>\u0001</svg>`, /not well-formed XML.*disallowed character/],
  ['a root prefix with no namespace', '<svg:svg/>', /not in the SVG namespace/],
  ['the error is on a later line', `<svg ${NS}>\n<g>\n</svg>`, /line 3, column/],
  ['HTML tags that are not closed', `<svg ${NS}><br></svg>`, /not well-formed XML/],
  ['a comment that is not closed', `<svg ${NS}><!-- </svg>`, /not well-formed XML/],
  ['an XML declaration that is not first', `\n<?xml version="1.0"?><svg ${NS}/>`, /not well-formed XML/],
  ['a root with a different name', '<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>', /root element is <html>, not <svg>/],
  ['svg inside a different root', `<g ${NS}><svg/></g>`, /root element is <g>, not <svg>/],
  ['the name in upper case', `<SVG ${NS}/>`, /root element is <SVG>, not <svg>/],
  ['a root with no namespace', '<svg viewBox="0 0 1 1"><rect/></svg>', /not in the SVG namespace\. Add xmlns="http:\/\/www\.w3\.org\/2000\/svg"/],
  ['a root in a different namespace', '<svg xmlns="http://www.w3.org/1999/xhtml"/>', /is in the namespace "http:\/\/www\.w3\.org\/1999\/xhtml"/],
  ['a prefix for a different namespace', '<x:svg xmlns:x="urn:example"/>', /is in the namespace "urn:example"/],
  ['a DOCTYPE with entity declarations', `<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;">]><svg ${NS}><text>&b;</text></svg>`, /DOCTYPE with an internal subset/],
  ['a DOCTYPE with an external entity', `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg ${NS}>&x;</svg>`, /DOCTYPE with an internal subset/],
  ['a DOCTYPE with an empty internal subset', `<!DOCTYPE svg []><svg ${NS}/>`, /DOCTYPE with an internal subset/],
  ['identifiers and then an internal subset', `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [<!ATTLIST svg x CDATA "1">]><svg ${NS}/>`, /DOCTYPE with an internal subset/],
  ['a parameter entity', `<!DOCTYPE svg [<!ENTITY % p "<!ENTITY q 'r'>"> %p;]><svg ${NS}/>`, /DOCTYPE with an internal subset/],
  ['bytes that are not UTF-8', new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0xff, 0x2f, 0x3e]), /not valid UTF-8/],
  ['UTF-16', new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x73, 0x00]), /not valid UTF-8/],
  ['a PNG file with the wrong name', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), /not valid UTF-8/],
];

for (const [name, source, words] of SVG_INVALID) {
  test(`svg invalid: ${name}`, () => {
    const problem = svgProblem(typeof source === 'string' ? text(source) : source);
    assertMessage(problem);
    assert.match(problem, words);
  });
}

test('svg: the billion laughs file is refused before anything expands', () => {
  const entities = Array.from({ length: 9 }, (_, i) => `<!ENTITY l${i + 1} "${`&l${i};`.repeat(10)}">`).join('');
  const source = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY l0 "lol">${entities}]><svg ${NS}><text>&l9;</text></svg>`;
  const started = performance.now();
  assert.match(svgProblem(text(source)) ?? '', /internal subset/);
  assert.ok(performance.now() - started < 1000);
});

test('svg: text from the file in a message is short and plain', () => {
  const name = `x${'y'.repeat(500)}`;
  const problem = svgProblem(text(`<${name} xmlns="urn:‮${'z'.repeat(500)}"/>`));
  assertMessage(problem);
  const odd = svgProblem(text('<svg xmlns="urn:‮abc\u0007"/>'));
  assertMessage(odd);
});

test('svg: limits on depth and on attributes, each with a message that names the limit', () => {
  const deepOk = `<svg ${NS}>${'<g>'.repeat(XML_MAX_DEPTH - 1)}${'</g>'.repeat(XML_MAX_DEPTH - 1)}</svg>`;
  assert.equal(svgProblem(text(deepOk)), null);
  const deep = `<svg ${NS}>${'<g>'.repeat(XML_MAX_DEPTH)}${'</g>'.repeat(XML_MAX_DEPTH)}</svg>`;
  assert.match(svgProblem(text(deep)) ?? '', new RegExp(`nested more than ${XML_MAX_DEPTH} deep`));

  const attributes = (count: number): string => Array.from({ length: count }, (_, i) => `a${i}="1"`).join(' ');
  assert.equal(svgProblem(text(`${PADDING}<svg ${NS} ${attributes(XML_MAX_ATTRIBUTES - 1)}/>`)), null);
  assert.match(svgProblem(text(`${PADDING}<svg ${NS} ${attributes(XML_MAX_ATTRIBUTES + 5)}/>`)) ?? '', new RegExp(`more than ${XML_MAX_ATTRIBUTES} attributes`));
  // Each limit has the identifier for a structure that is too complex. A fault of the markup has the one of the picture.
  assert.equal(checkSvg(text(deep))?.rule, 'K-LIMIT-1');
  assert.equal(checkSvg(text(`${PADDING}<svg ${NS} ${attributes(XML_MAX_ATTRIBUTES + 5)}/>`))?.rule, 'K-LIMIT-1');
  assert.equal(checkSvg(text('<svg>'))?.rule, 'K-IMAGE-1');
  // A file of 1 MiB or smaller is not refused for its attributes.
  assert.equal(checkSvg(text(`<svg ${NS} ${attributes(XML_MAX_ATTRIBUTES + 5)}/>`)), null);
  assert.equal(checkSvg(text(`<svg ${NS}>${`<g ${attributes(1000)}>`.repeat(101)}${'</g>'.repeat(101)}</svg>`)), null);
  // Many elements with few attributes each are fine: the count is for one element.
  assert.equal(svgProblem(text(`<svg ${NS}>${'<rect x="1" y="2" width="3" height="4"/>'.repeat(20_000)}</svg>`)), null);
});

test('svg: hostile input is read in bounded time and never throws', () => {
  const started = performance.now();
  // Millions of open tags: the reader stops at the depth limit, not at the end.
  assert.match(svgProblem(text(`<svg ${NS}>${'<g>'.repeat(2_000_000)}`)) ?? '', /nested more than/);
  // One element with a million attributes.
  const many = Array.from({ length: 1_000_000 }, (_, i) => `a${i}=""`).join(' ');
  assert.match(svgProblem(text(`<svg ${NS} ${many}/>`)) ?? '', /attributes/);
  // A large picture that is valid: a long attribute value and a long text.
  assert.equal(svgProblem(text(`<svg ${NS}><image href="data:image/png;base64,${'A'.repeat(4_000_000)}"/><text>${'t'.repeat(1_000_000)}</text></svg>`)), null);
  // A surrogate pair at each place where the text is cut in pieces.
  assert.equal(svgProblem(text(`<svg ${NS}><text>${'\u{1F600}'.repeat(100_000)}</text></svg>`)), null);
  assert.equal(svgProblem(text(`<svg ${NS}><text>a${'\u{1F600}'.repeat(100_000)}</text></svg>`)), null);
  for (const source of ['<', '<svg', '<svg ', `<svg ${NS}`, '<!DOCTYPE', '<!DOCTYPE svg [', '<![CDATA[', '&', '<?xml', '</svg>', '<svg xmlns=""/>', '\u0000', '<a:b:c/>']) {
    assertMessage(svgProblem(text(source)));
  }
  assert.ok(performance.now() - started < 20_000);
});

// ---- raster images ------------------------------------------------------------------------------------------------

const bytesOf = (...parts: (string | number[])[]): Uint8Array =>
  Uint8Array.from(parts.flatMap(part => (typeof part === 'string' ? Array.from(part, character => character.charCodeAt(0)) : part)));

const PNG = bytesOf([0x89], 'PNG\r\n', [0x1a, 0x0a, 0, 0, 0, 13], 'IHDR');
const JPEG = bytesOf([0xff, 0xd8, 0xff, 0xe0, 0, 16], 'JFIF');
const JPEG_EXIF = bytesOf([0xff, 0xd8, 0xff, 0xe1, 0, 16], 'Exif');
const GIF89 = bytesOf('GIF89a', [1, 0, 1, 0]);
const GIF87 = bytesOf('GIF87a', [1, 0, 1, 0]);
const WEBP = bytesOf('RIFF', [0x24, 0, 0, 0], 'WEBPVP8 ');
const AVIF = bytesOf([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0], 'avifmif1miaf');
const AVIF_SEQUENCE = bytesOf([0, 0, 0, 0x1c], 'ftypavis', [0, 0, 0, 0], 'avismsf1miaf');
const AVIF_COMPATIBLE = bytesOf([0, 0, 0, 0x1c], 'ftypmif1', [0, 0, 0, 0], 'mif1avifmiaf');
const HEIC = bytesOf([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic');
const MP4 = bytesOf([0, 0, 0, 0x18], 'ftypisom', [0, 0, 2, 0], 'isomiso2');
const WAV = bytesOf('RIFF', [0x24, 0, 0, 0], 'WAVEfmt ');

const RASTER_VALID: [type: string, name: string, bytes: Uint8Array][] = [
  ['image/png', 'PNG', PNG],
  ['image/jpeg', 'JPEG with JFIF', JPEG],
  ['image/jpeg', 'JPEG with Exif', JPEG_EXIF],
  ['image/gif', 'GIF89a', GIF89],
  ['image/gif', 'GIF87a', GIF87],
  ['image/webp', 'WebP', WEBP],
  ['image/avif', 'AVIF', AVIF],
  ['image/avif', 'AVIF sequence', AVIF_SEQUENCE],
  ['image/avif', 'AVIF as a compatible brand', AVIF_COMPATIBLE],
];

for (const [type, name, bytes] of RASTER_VALID) {
  test(`raster valid: ${name} as ${type}`, () => {
    assert.equal(rasterProblem(type, bytes), null);
  });
}

test('raster invalid: each format against the bytes of each other format', () => {
  const samples: [string, Uint8Array, RegExp][] = [
    ['image/png', PNG, /PNG image/],
    ['image/jpeg', JPEG, /JPEG image/],
    ['image/gif', GIF89, /GIF image/],
    ['image/webp', WEBP, /WebP image/],
    ['image/avif', AVIF, /AVIF image/],
  ];
  for (const [type] of samples) {
    for (const [otherType, bytes, otherName] of samples) {
      if (type === otherType) continue;
      const problem = rasterProblem(type, bytes);
      assertMessage(problem);
      assert.match(problem, new RegExp(`media type ${type}`));
      assert.match(problem, new RegExp(`The bytes are those of an? ${otherName.source}`), `${otherType} named as ${type}`);
      assert.ok(!/\ba AVIF\b|\ban (PNG|JPEG|GIF|WebP)\b/.test(problem), problem);
    }
  }
});

const RASTER_INVALID: [type: string, name: string, bytes: Uint8Array, words: RegExp][] = [
  ['image/png', 'an empty file', new Uint8Array(), /file is empty/],
  ['image/jpeg', 'an empty file', new Uint8Array(), /file is empty/],
  ['image/avif', 'an empty file', new Uint8Array(), /file is empty/],
  ['image/png', 'a PNG signature that stops early', PNG.subarray(0, 7), /does not start with the bytes of a PNG image/],
  ['image/png', 'a PNG signature with a changed line break', bytesOf([0x89], 'PNG\n', [0x1a, 0x0a, 0x0a]), /does not start with/],
  ['image/png', 'text', text('not a picture'), /does not start with the bytes of a PNG image/],
  ['image/png', 'the base64 text of a PNG, not decoded', text('iVBORw0KGgoAAAANSUhEUgAA'), /base64/],
  ['image/png', 'an SVG file', text('<svg xmlns="http://www.w3.org/2000/svg"/>'), /does not start with/],
  ['image/jpeg', 'two bytes of the JPEG signature', new Uint8Array([0xff, 0xd8]), /JPEG image/],
  ['image/gif', 'GIF with an unknown version', bytesOf('GIF90a'), /GIF image/],
  ['image/gif', 'gif in lower case', bytesOf('gif89a'), /GIF image/],
  ['image/webp', 'RIFF that is audio', WAV, /WebP image/],
  ['image/webp', 'RIFF and nothing more', bytesOf('RIFF', [0, 0, 0, 0]), /WebP image/],
  ['image/avif', 'HEIC', HEIC, /AVIF image/],
  ['image/avif', 'MP4 video', MP4, /AVIF image/],
  ['image/avif', 'ftyp at the wrong place', bytesOf('ftypavif', [0, 0, 0, 0]), /AVIF image/],
  ['image/avif', 'avif after the end of the ftyp box', bytesOf([0, 0, 0, 0x14], 'ftypmif1', [0, 0, 0, 0], 'mif1', 'avif'), /AVIF image/],
  ['image/avif', 'a box that says it is longer than the file', bytesOf([0xff, 0xff, 0xff, 0xff], 'ftypmif1', [0, 0, 0, 0], 'mif1'), /AVIF image/],
];

for (const [type, name, bytes, words] of RASTER_INVALID) {
  test(`raster invalid: ${name} as ${type}`, () => {
    const problem = rasterProblem(type, bytes);
    assertMessage(problem);
    assert.match(problem, words);
  });
}

test('raster: a media type that is not a raster format has nothing to compare', () => {
  assert.equal(rasterProblem('image/svg+xml', text('<svg/>')), null);
  assert.equal(rasterProblem('text/plain', PNG), null);
  assert.equal(rasterProblem('image/x-icon', new Uint8Array()), null);
  assert.equal(rasterProblem('constructor', PNG), null);
});

test('raster: an ftyp box with a huge size and a long file is read only at its start', () => {
  const big = new Uint8Array(8_000_000);
  big.set(bytesOf([0x7f, 0xff, 0xff, 0xff], 'ftypmif1', [0, 0, 0, 0]));
  big.set(bytesOf('avif'), 4_000_000);
  const started = performance.now();
  assertMessage(rasterProblem('image/avif', big));
  assert.ok(performance.now() - started < 500);
});

// ---- Vega-Lite ----------------------------------------------------------------------------------------------------

const VL_VALID: [name: string, source: string][] = [
  ['a major version', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.json","mark":"bar"}'],
  ['version 5', '{"$schema":"https://vega.github.io/schema/vega-lite/v5.json"}'],
  ['a full version', '{"$schema":"https://vega.github.io/schema/vega-lite/v5.17.0.json","data":{"url":"data.csv"}}'],
  ['a minor version', '{"$schema":"https://vega.github.io/schema/vega-lite/v4.8.json"}'],
  ['a pre-release version', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.0.0-next.1.json"}'],
  ['the http form', '{"$schema":"http://vega.github.io/schema/vega-lite/v5.json"}'],
  ['white space and other fields first', '\n{\n  "mark": "line",\n  "$schema": "https://vega.github.io/schema/vega-lite/v6.json"\n}\n'],
  ['a byte-order mark', '﻿{"$schema":"https://vega.github.io/schema/vega-lite/v6.json"}'],
  ['the content of the chart is not checked', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.json","mark":42,"data":{"url":"https://example.com/x.csv"}}'],
];

for (const [name, source] of VL_VALID) {
  test(`vega-lite valid: ${name}`, () => {
    assert.equal(vegaLiteProblem(text(source)), null);
  });
}

const VL_INVALID: [name: string, source: string | Uint8Array, words: RegExp][] = [
  ['an empty file', '', /not valid JSON/],
  ['not JSON', 'mark: bar', /not valid JSON/],
  ['JSON with a comment', '{ // chart\n"$schema":"https://vega.github.io/schema/vega-lite/v6.json"}', /not valid JSON/],
  ['JSON with a comma after the last item', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.json",}', /not valid JSON/],
  ['JSON that stops early', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.json"', /not valid JSON/],
  ['an array', '[{"$schema":"https://vega.github.io/schema/vega-lite/v6.json"}]', /top level is not an object/],
  ['a string', '"https://vega.github.io/schema/vega-lite/v6.json"', /top level is not an object/],
  ['null', 'null', /top level is not an object/],
  ['a number', '42', /top level is not an object/],
  ['no $schema', '{"mark":"bar"}', /no "\$schema" string/],
  ['an empty object', '{}', /no "\$schema" string/],
  ['$schema is not a string', '{"$schema":6}', /no "\$schema" string/],
  ['$schema is null', '{"$schema":null}', /no "\$schema" string/],
  ['$schema only in a nested object', '{"spec":{"$schema":"https://vega.github.io/schema/vega-lite/v6.json"}}', /no "\$schema" string/],
  ['schema with no dollar sign', '{"schema":"https://vega.github.io/schema/vega-lite/v6.json"}', /no "\$schema" string/],
  ['a Vega schema', '{"$schema":"https://vega.github.io/schema/vega/v5.json"}', /names a Vega schema, not a Vega-Lite schema/],
  ['a JSON Schema address', '{"$schema":"https://json-schema.org/draft/2020-12/schema"}', /does not name a Vega-Lite schema/],
  ['an empty string', '{"$schema":""}', /does not name a Vega-Lite schema/],
  ['only the words', '{"$schema":"vega-lite"}', /does not name a Vega-Lite schema/],
  ['the address of a different host', '{"$schema":"https://example.com/schema/vega-lite/v6.json"}', /does not name a Vega-Lite schema/],
  ['the address as a part of a longer one', '{"$schema":"https://evil.example/?https://vega.github.io/schema/vega-lite/v6.json"}', /does not name a Vega-Lite schema/],
  ['no version', '{"$schema":"https://vega.github.io/schema/vega-lite/"}', /does not name a Vega-Lite schema/],
  ['a path past the schema', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.json/x"}', /does not name a Vega-Lite schema/],
  ['$schema two times: the last one counts', '{"$schema":"https://vega.github.io/schema/vega-lite/v6.json","$schema":"x"}', /does not name a Vega-Lite schema/],
  ['$schema from the prototype is not a field', '{"__proto__":{"$schema":"https://vega.github.io/schema/vega-lite/v6.json"}}', /no "\$schema" string/],
  ['bytes that are not UTF-8', new Uint8Array([0x7b, 0xff, 0x7d]), /not valid UTF-8/],
];

for (const [name, source, words] of VL_INVALID) {
  test(`vega-lite invalid: ${name}`, () => {
    const problem = vegaLiteProblem(typeof source === 'string' ? text(source) : source);
    assertMessage(problem);
    assert.match(problem, words);
  });
}

test('vega-lite: hostile input never throws, and text from the file in a message is short and plain', () => {
  assertMessage(vegaLiteProblem(text(`{"$schema":"\\u202e${'x'.repeat(5000)}"}`)));
  // Deep nesting: a failure or a pass, not a crash.
  const deep = `${'['.repeat(200_000)}${']'.repeat(200_000)}`;
  assertMessage(vegaLiteProblem(text(deep)));
  const deepInside = `{"$schema":"https://vega.github.io/schema/vega-lite/v6.json","x":${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}}`;
  const result = vegaLiteProblem(text(deepInside));
  assert.ok(result === null || typeof result === 'string');
});

// ==== review: more hostile input ===================================================================================

/** A small generator of numbers, so that a test with random input gives the same input on each run. */
function numbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

// ---- CSV, more ----------------------------------------------------------------------------------------------------

const CSV_VALID_MORE: [name: string, source: string, records: string[][]][] = [
  ['a doubled quote between text', '"a""b"', [['a"b']]],
  ['a field that is two doubled quotes', '""""""', [['""']]],
  ['an empty quoted field at the end of the file', 'a,""', [['a', '']]],
  ['a comma after a quoted field at the end of the file', '"a",', [['a', '']]],
  ['only a comma', ',', [['', '']]],
  ['only commas on two lines', ',\n,', [['', ''], ['', '']]],
  ['two CRLF: two records of one empty field', '\r\n\r\n', [[''], ['']]],
  ['blank lines in a table of one column', 'a\n\n\n', [['a'], [''], ['']]],
  ['a quoted line break alone', '"\n"', [['\n']]],
  ['a CR in a quoted field', '"a\r"', [['a\r']]],
  ['a CR before the end of the file is text of the last field', 'a,b\n1,2\r', [['a', 'b'], ['1', '2\r']]],
  ['a file with CR line ends only is one record', 'a,b\r1,2\r3,4', [['a', 'b\r1', '2\r3', '4']]],
  ['the Unicode line separators do not end a record', 'a b,c d\u0085e', [['a b', 'c d\u0085e']]],
  ['a null character is text', 'a\u0000b,c', [['a\u0000b', 'c']]],
  ['a byte-order mark that is not at the start is text', 'x,﻿y', [['x', '﻿y']]],
  ['only the first byte-order mark is dropped', '﻿﻿a', [['﻿a']]],
  ['a semicolon and a tab are not separators', 'a;b\tc\n1;2\t3', [['a;b\tc'], ['1;2\t3']]],
  ['a single quote has no meaning', "'a,b'", [["'a", "b'"]]],
  ['a backslash does not escape', 'a\\,b', [['a\\', 'b']]],
  ['quoted fields with a comma and with CRLF', '"a,b"\r\n"c\r\nd"', [['a,b'], ['c\r\nd']]],
  ['empty quoted fields beside empty fields', '"",\n,""', [['', ''], ['', '']]],
  ['a byte-order mark and then a line break', '﻿\n', [['']]],
  ['a very long field', `${'x'.repeat(100_000)},y`, [['x'.repeat(100_000), 'y']]],
];

for (const [name, source, records] of CSV_VALID_MORE) {
  test(`csv valid: ${name}`, () => {
    assert.deepEqual(parseCsv(source), { ok: true, records, total: records.length });
    assert.equal(csvProblem(source), null);
  });
}

const CSV_INVALID_MORE: [name: string, source: string, record: number, words: RegExp][] = [
  ['two quoted fields with a space between', '"a" "b"', 1, /field 1: text follows the closing double quote/],
  ['text after a quoted field that is not the first', 'a,"b"c', 1, /field 2: text follows the closing double quote/],
  ['a CR at the end of the file after a closing quote', '"a"\r', 1, /follows the closing double quote/],
  ['two CR after a closing quote', '"a"\r\r\n', 1, /follows the closing double quote/],
  ['a quoted field that ends in a doubled quote', '"a""', 1, /no double quote closes it/],
  ['a quote at the end of a later field', 'a,b\n"c",d"\n', 2, /field 2: a double quote is in a field that does not start/],
  ['a single quote does not open a field', '\'a\',"b', 1, /field 2.*no double quote closes it/],
  ['a blank line before the last line break, with CRLF', 'a,b\r\n\r\n', 2, /Record 2 is a blank line/],
  ['a line that names the separator for a spreadsheet program', 'sep=,\na\n', 2, /Record 2 has 1 field, but record 1 has 2 fields/],
  ['a line of spaces in a table of two columns', 'a,b\n  \n', 2, /Record 2 has 1 field, but record 1 has 2 fields/],
  ['a quote after a byte-order mark that is not the first', '﻿﻿"a"', 1, /does not start with a double quote/],
  ['the fault is in the last of many records', `${'a,b\n'.repeat(50_000)}a,b,c`, 50_001, /Record 50001 has 3 fields/],
  ['a quoted field that takes the rest of the file', `a,b\n1,"${'x\n'.repeat(1000)}`, 2, /field 2.*no double quote closes it/],
];

for (const [name, source, record, words] of CSV_INVALID_MORE) {
  test(`csv invalid: ${name}`, () => {
    const result = parseCsv(source);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.record, record);
    assert.match(result.message, words);
    assertMessage(result.message);
    assert.deepEqual(csvProblem(source), { record, message: result.message });
  });
}

test('csv: text of the file does not come back in a message', () => {
  const secret = 'SECRET‮value';
  for (const source of [`a,b\n${secret},"x"y\n`, `a,b\n${secret}"\n`, `a,b\n"${secret}\n`, `a,b\n${secret}\n`]) {
    const result = parseCsv(source);
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(!result.message.includes('SECRET'), result.message);
  }
});

test('csv: the number of kept fields, at each odd value', () => {
  const source = 'a\nb\nc\nd\n';
  const kept = (maxKeptFields: number): number => {
    const result = parseCsv(source, { maxKeptFields });
    assert.ok(result.ok);
    assert.equal(result.total, 4, 'the count is of the full file');
    return result.records.length;
  };
  assert.equal(kept(1), 1);
  assert.equal(kept(2), 2);
  assert.equal(kept(4), 4);
  assert.equal(kept(5), 4);
  assert.equal(kept(-1), 0);
  assert.equal(kept(-Infinity), 0);
  assert.equal(kept(Number.MAX_SAFE_INTEGER), 4);
  // A record that does not fit is dropped as a whole, and so is each record after it, also a shorter one.
  const mixed = parseCsv('a,b,c\n1,2,3\n', { maxKeptFields: 5 });
  assert.deepEqual(mixed, { ok: true, records: [['a', 'b', 'c']], total: 2 });
});

test('csv: random text gives the same answer from the check and from the reader, and never a throw', () => {
  const next = numbers(20260214);
  const parts = ['"', '""', ',', '\n', '\r\n', '\r', 'a', 'b c', ' ', '﻿', '1', '"x"', '"x,y"', '"x\ny"'];
  for (let i = 0; i < 20_000; i++) {
    const source = Array.from({ length: 1 + Math.floor(next() * 12) }, () => parts[Math.floor(next() * parts.length)] ?? '').join('');
    const result = parseCsv(source);
    const problem = csvProblem(source);
    assert.equal(result.ok, problem === null, JSON.stringify(source));
    if (result.ok) {
      assert.equal(result.records.length, result.total, JSON.stringify(source));
      const width = result.records[0]?.length ?? 0;
      assert.ok(result.records.every(record => record.length === width && record.length > 0), JSON.stringify(source));
      // A table that passed is the same table after it is written again with every field in quotes.
      const again = result.records.map(record => record.map(field => `"${field.replaceAll('"', '""')}"`).join(',')).join('\n');
      const second = parseCsv(again);
      // One record of one empty field is written as `""`, which reads back as itself; no table writes as the empty text.
      assert.deepEqual(second.ok ? second.records : null, result.records, JSON.stringify(source));
    } else {
      assert.ok(result.record >= 1);
      assertMessage(result.message);
    }
  }
});

// ---- SVG, more ----------------------------------------------------------------------------------------------------

test('svg: many elements at a great depth are read in time that grows with the size of the file', () => {
  // The reader's own namespace lookup goes up all open elements for each element. With that lookup, each of these
  // files took more than ten seconds.
  const depth = XML_MAX_DEPTH - 1;
  const open = '<g>'.repeat(depth - 1);
  const close = '</g>'.repeat(depth - 1);
  const started = performance.now();
  assert.equal(svgProblem(text(`<svg ${NS}>${open}${'<a/>'.repeat(300_000)}${close}</svg>`)), null);
  assert.equal(svgProblem(text(`<svg ${NS} xmlns:x="urn:x">${open}${'<a x:b=""/>'.repeat(150_000)}${close}</svg>`)), null);
  assert.equal(svgProblem(text(`<svg ${NS}>${open}${'<a xmlns:p="urn:p" p:b=""/>'.repeat(100_000)}${close}</svg>`)), null);
  // One level less around these, because each has a child.
  assert.equal(svgProblem(text(`<svg ${NS}>${open.slice(3)}${'<p:a xmlns:p="urn:p"><p:b/></p:a>'.repeat(60_000)}${close.slice(4)}</svg>`)), null);
  assert.ok(performance.now() - started < 6000, `took ${Math.round(performance.now() - started)} ms`);
});

test('svg: one element with many namespace declarations and many attributes with a prefix', () => {
  const count = Math.floor((XML_MAX_ATTRIBUTES - 2) / 2);
  const declarations = Array.from({ length: count }, (_, i) => `xmlns:p${i}="urn:${i}"`).join(' ');
  const attributes = Array.from({ length: count }, (_, i) => `p${i}:a="1"`).join(' ');
  const started = performance.now();
  for (let i = 0; i < 20; i++) assert.equal(svgProblem(text(`<svg ${NS} ${declarations} ${attributes}/>`)), null);
  assert.ok(performance.now() - started < 5000);
});

test('svg: the limit on the attributes of all open elements together', () => {
  const each = 1000;
  const levels = XML_MAX_OPEN_ATTRIBUTES / each;
  const attributes = (count: number): string => Array.from({ length: count }, (_, i) => ` a${i}=""`).join('');
  const nested = (count: number, inside: string): string => `${`<g${attributes(each)}>`.repeat(count)}${inside}${'</g>'.repeat(count)}`;
  // The root has its namespace and 999 more; each of the 99 elements in it has 1000: exactly the limit.
  const atLimit = (inside: string): string => `${PADDING}<svg ${NS}${attributes(each - 1)}>${nested(levels - 1, inside)}</svg>`;
  assert.equal(svgProblem(text(atLimit(''))), null);
  assert.equal(svgProblem(text(atLimit('<rect/><rect/>'))), null, 'an element with no attribute adds nothing');
  const over = svgProblem(text(atLimit('<rect x=""/>')));
  assertMessage(over);
  assert.match(over, new RegExp(`more than ${XML_MAX_OPEN_ATTRIBUTES} attributes together`));
  // An element that is closed does not count: two branches of half the limit each, and many small elements after them.
  const half = nested(levels / 2 - 1, '<rect x=""/>');
  assert.equal(svgProblem(text(`<svg ${NS}>${half}${half}${half}${'<rect x="" y=""/>'.repeat(50_000)}</svg>`)), null);
  // The reader holds no more than the limit: a file that is at the depth limit with many attributes on each element is
  // refused when it passes the limit, in bounded time.
  const started = performance.now();
  const hostile = `<svg ${NS}>${`<g${attributes(300)}>`.repeat(XML_MAX_DEPTH - 2)}`;
  assert.match(svgProblem(text(hostile)) ?? '', /attributes together/);
  assert.ok(performance.now() - started < 5000);
});

const SVG_NAMESPACE_CASES: [name: string, source: string, words: RegExp | null][] = [
  ['a prefix declared on the parent', `<svg ${NS}><a xmlns:p="urn:p"><p:b p:c="1"/></a></svg>`, null],
  ['a prefix declared on the element that uses it, after the use', '<s:svg s:a="1" xmlns:s="http://www.w3.org/2000/svg"/>', null],
  ['a prefix declared on an element that is closed', `<svg ${NS}><a xmlns:p="urn:p"/><p:b/></svg>`, null],
  ['a prefix declared on an empty element, used by the next one in an attribute', `<svg ${NS}><a xmlns:p="urn:p"/><b p:c="1"/></svg>`, null],
  ['a prefix declared on a child, used by the parent after the child', `<svg ${NS}><a><b xmlns:p="urn:p"/><p:c/></a></svg>`, null],
  ['a prefix declared two levels up', `<svg ${NS} xmlns:p="urn:p"><a><b><p:c/></b></a></svg>`, null],
  ['a prefix declared again on a child, and the outer one after it', `<svg ${NS} xmlns:p="urn:1"><a xmlns:p="urn:2"><p:b/></a><p:c/></svg>`, null],
  ['the default namespace removed on a child, and back after it', `<svg ${NS}><g xmlns=""><x/></g><g/></svg>`, null],
  ['the root prefix stands for SVG only on a child', '<s:svg xmlns:s="urn:other"><s:g xmlns:s="http://www.w3.org/2000/svg"/></s:svg>', /is in the namespace "urn:other"/],
  ['the default namespace is SVG only on a child', '<svg><g xmlns="http://www.w3.org/2000/svg"/></svg>', /not in the SVG namespace\. Add xmlns/],
  ['the default namespace does not apply to a root with a prefix', '<s:svg xmlns="http://www.w3.org/2000/svg" xmlns:s="urn:s"/>', /is in the namespace "urn:s"/],
  ['the xml prefix on the root', '<xml:svg/>', /is in the namespace "http:\/\/www\.w3\.org\/XML\/1998\/namespace"/],
  ['a prefix removed in XML 1.0', `<svg ${NS} xmlns:a="urn:a"><g xmlns:a=""/></svg>`, null],
  ['a prefix removed in XML 1.1 and then used', `<?xml version="1.1"?><svg ${NS} xmlns:a="urn:a"><g xmlns:a=""><a:b/></g></svg>`, null],
  ['a prefix removed in XML 1.1, and in force again after the element', `<?xml version="1.1"?><svg ${NS} xmlns:a="urn:a"><g xmlns:a=""/><a:b/></svg>`, null],
  ['the xml prefix bound to a different name', `<svg ${NS} xmlns:xml="urn:x"/>`, null],
  ['the xmlns prefix declared', `<svg ${NS} xmlns:xmlns="urn:x"/>`, null],
  ['a name with two colons', `<svg ${NS} xmlns:a="urn:a"><a:b:c/></svg>`, null],
  ['space around the namespace name', '<svg xmlns=" http://www.w3.org/2000/svg "/>', /is in the namespace " http:\/\/www\.w3\.org\/2000\/svg "/],
  ['a line break after the namespace name', '<svg xmlns="http://www.w3.org/2000/svg\n"/>', /not in the SVG namespace/],
  ['space around the namespace name of a prefix', '<s:svg xmlns:s="http://www.w3.org/2000/svg "/>', /not in the SVG namespace/],
  ['the namespace name in upper case', '<svg xmlns="HTTP://WWW.W3.ORG/2000/SVG"/>', /is in the namespace/],
  ['the namespace name with a slash at the end', '<svg xmlns="http://www.w3.org/2000/svg/"/>', /is in the namespace/],
  ['the namespace name with https', '<svg xmlns="https://www.w3.org/2000/svg"/>', /is in the namespace/],
  ['the namespace name written with a character reference', '<svg xmlns="http://www.w3.org/2000/&#115;vg"/>', null],
  ['two prefixes for one namespace, with the same local name', `<svg ${NS} xmlns:a="urn:x" xmlns:b="urn:x" a:k="1" b:k="2"/>`, null],
  ['the xmlns prefix on the root', '<xmlns:svg xmlns:xmlns="http://www.w3.org/2000/svg"/>', /not in the SVG namespace/],
  ['the namespace declared two times', `<svg ${NS} ${NS}/>`, /duplicate attribute/],
];

for (const [name, source, words] of SVG_NAMESPACE_CASES) {
  test(`svg namespaces: ${name}`, () => {
    const problem = svgProblem(text(source));
    if (words === null) {
      assert.equal(problem, null);
    } else {
      assertMessage(problem);
      assert.match(problem, words);
    }
  });
}

/** What the XML reader says of a document: the first error that XML 1.0 defines, and the root with its own namespace lookup. */
function plainRead(source: string): { error: { line: string; column: string } | null; svgRoot: boolean } {
  let error: { line: string; column: string } | null = null;
  let svgRoot: boolean | null = null;
  const names = new SaxesParser({ xmlns: true });
  names.on('error', () => {});
  const parser = new SaxesParser({ xmlns: false, position: true });
  parser.on('error', fault => {
    const where = /^(\d+):(\d+): /.exec(fault.message);
    error ??= { line: where?.[1] ?? '?', column: where?.[2] ?? '?' };
  });
  names.on('opentag', tag => {
    svgRoot ??= tag.local === 'svg' && tag.uri === 'http://www.w3.org/2000/svg';
  });
  names.write(source).close();
  parser.write(source).close();
  return { error, svgRoot: svgRoot ?? false };
}

test('svg namespaces: random documents get the root that the XML reader finds with its own lookup', () => {
  const next = numbers(7);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const prefixes = ['', '', 'a', 'b', 's'] as const;
  const names = ['http://www.w3.org/2000/svg', 'urn:a', 'urn:b', ''] as const;
  const element = (depth: number): string => {
    const prefix = pick(prefixes);
    const name = `${prefix === '' ? '' : `${prefix}:`}${depth === 0 && next() < 0.8 ? 'svg' : pick(['g', 'svg', 'x'])}`;
    const attributes: string[] = [];
    if (depth === 0 && next() < 0.7) attributes.push(`xmlns${prefix === '' ? '' : `:${prefix}`}="http://www.w3.org/2000/svg"`);
    while (next() < 0.35) {
      const declared = pick(prefixes);
      attributes.push(`xmlns${declared === '' ? '' : `:${declared}`}="${pick(names)}"`);
    }
    while (next() < 0.3) {
      const used = pick(prefixes);
      attributes.push(`${used === '' ? '' : `${used}:`}${pick(['k', 'm'])}="1"`);
    }
    // The sequence of the attributes is random, so a declaration can come after its use.
    attributes.sort(() => next() - 0.5);
    const start = `<${name}${attributes.map(attribute => ` ${attribute}`).join('')}`;
    if (depth > 5 || next() < 0.3) return `${start}/>`;
    const children = Array.from({ length: Math.floor(next() * 4) }, () => element(depth + 1)).join('');
    return `${start}>${children}</${name}>`;
  };
  let passed = 0;
  let refused = 0;
  for (let i = 0; i < 3000; i++) {
    const version = next() < 0.2 ? '<?xml version="1.1"?>' : '';
    // In some documents the text is cut in pieces inside the tags, as it is for a large file.
    const padding = next() < 0.04 ? `<!--${'-x'.repeat(Math.floor((65_536 - version.length - Math.floor(next() * 400)) / 2))} -->` : '';
    const source = `${version}${padding}${element(0)}`;
    const expected = plainRead(source);
    const problem = svgProblem(text(source));
    if (expected.error !== null) {
      assert.match(problem ?? '', new RegExp(`^The file is not well-formed XML \\(line ${expected.error.line}, column ${expected.error.column}: `), source.slice(-300));
      refused += 1;
    } else if (expected.svgRoot) {
      assert.equal(problem, null, source.slice(-300));
      passed += 1;
    } else {
      assert.match(problem ?? '', /^The root element /, source.slice(-300));
      refused += 1;
    }
  }
  // The generator must make both sorts of document, or the test shows nothing.
  assert.ok(passed > 200 && refused > 200, `${passed} passed, ${refused} refused`);
});

test('svg: a tag that is cut at each place where the reader gets the text in pieces', () => {
  const tag = `<svg:svg xmlns:svg="http://www.w3.org/2000/svg" xmlns:p="urn:p" p:a="&lt;\u{1F600}"><p:b p:c="d"/><![CDATA[x]]></svg:svg>`;
  for (let before = 65_536 - tag.length - 2; before <= 65_536 + 2; before++) {
    const source = `<!--${'c'.repeat(before - 7)}-->${tag}`;
    assert.equal(svgProblem(text(source)), null, `${before} characters before the tag`);
  }
});

const SVG_DOCTYPE_CASES: [name: string, source: string, words: RegExp | null][] = [
  ['a DOCTYPE after the root', `<svg ${NS}/><!DOCTYPE svg>`, /not well-formed XML/],
  ['a DOCTYPE inside the root', `<svg ${NS}><!DOCTYPE svg [<!ENTITY a "b">]></svg>`, /not well-formed XML|DOCTYPE/],
  ['two DOCTYPE declarations, the second with entities', `<!DOCTYPE svg><!DOCTYPE svg [<!ENTITY a "b">]><svg ${NS}>&a;</svg>`, /not well-formed XML|DOCTYPE/],
  ['doctype in lower case', `<!doctype svg><svg ${NS}/>`, /not well-formed XML/],
  ['a ">" in a quoted identifier', `<!DOCTYPE svg SYSTEM "a>b"><svg ${NS}/>`, null],
  ['a "[" in an identifier with single quotes', `<!DOCTYPE svg SYSTEM 'a[b'><svg ${NS}/>`, null],
  ['a single quote inside double quotes, then an internal subset', `<!DOCTYPE svg SYSTEM "a'" [<!ENTITY a "b">]><svg ${NS}>&a;</svg>`, /internal subset/],
  ['a double quote inside single quotes, then an internal subset', `<!DOCTYPE svg SYSTEM 'a"' [<!ENTITY a 'b'>]><svg ${NS}>&a;</svg>`, /internal subset/],
  ['two identifiers with odd quotes, then an internal subset', `<!DOCTYPE svg PUBLIC "'" '"' [<!ENTITY a "b">]><svg ${NS}>&a;</svg>`, /internal subset/],
  ['an internal subset with only a comment', `<!DOCTYPE svg [<!-- ' -->]><svg ${NS}/>`, /internal subset/],
  ['an internal subset with a quote that is not closed', `<!DOCTYPE svg [<!ENTITY a "]><svg ${NS}/>`, /internal subset|not well-formed XML/],
  ['an entity declaration with no brackets', `<!DOCTYPE svg <!ENTITY a "b">><svg ${NS}/>`, /internal subset|not well-formed XML/],
  ['an entity that only the external DTD has', `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg ${NS} a="&nbsp;">&nbsp;</svg>`, null],
  ['the same file with standalone="yes"', `<?xml version="1.0" standalone="yes"?><!DOCTYPE svg SYSTEM "svg11.dtd"><svg ${NS}>&nbsp;</svg>`, /undefined entity/],
  ['the same file with standalone="no"', `<?xml version="1.0" standalone="no"?><!DOCTYPE svg SYSTEM "svg11.dtd"><svg ${NS}>&nbsp;</svg>`, null],
  ['an entity with a DOCTYPE that has no DTD', `<!DOCTYPE svg><svg ${NS}>&nbsp;</svg>`, /undefined entity/],
  ['a bad reference in a file with an external DTD', `<!DOCTYPE svg SYSTEM "svg11.dtd"><svg ${NS}>a & b</svg>`, /not well-formed XML/],
  ['an entity that the external DTD can have, and then an error', `<!DOCTYPE svg SYSTEM "svg11.dtd"><svg ${NS}>&nbsp;<g></svg>`, /unexpected close tag/],
  ['an external DTD at a different address is not fetched and not refused', `<!DOCTYPE svg SYSTEM "https://dtd.example/x.dtd"><svg ${NS}/>`, null],
  ['an entity reference to itself is not expanded', `<svg ${NS}>&amp;amp;&#38;#38;</svg>`, null],
  ['a character reference to a null character', `<svg ${NS}>&#0;</svg>`, /not well-formed XML/],
  ['a character reference to a surrogate', `<svg ${NS}>&#xD800;</svg>`, /not well-formed XML/],
  ['a character reference above the last code point', `<svg ${NS}>&#x110000;</svg>`, /not well-formed XML/],
  ['"]]>" in text', `<svg ${NS}>a]]>b</svg>`, /not well-formed XML/],
  ['two hyphens in a comment', `<svg ${NS}><!-- a -- b --></svg>`, /not well-formed XML/],
  ['an XML declaration inside the root', `<svg ${NS}><?xml version="1.0"?></svg>`, /not well-formed XML/],
  ['XML version 2.0', `<?xml version="2.0"?><svg ${NS}/>`, /not well-formed XML/],
  ['the closing tag in a different case', `<svg ${NS}></SVG>`, /not well-formed XML/],
  ['an attribute with no value', `<svg ${NS} hidden/>`, /not well-formed XML/],
  ['a second byte-order mark', `﻿﻿<svg ${NS}/>`, /not well-formed XML/],
  ['only a byte-order mark', '﻿', /not well-formed XML/],
  ['only an XML declaration', '<?xml version="1.0"?>', /not well-formed XML/],
  ['only a comment', '<!-- svg -->', /not well-formed XML/],
  ['a standalone declaration', `<?xml version="1.0" standalone="yes"?><svg ${NS}/>`, null],
  // A program that obeys the declaration reads different characters, also when the bytes are valid UTF-8.
  ['a declaration of a different encoding', `<?xml version="1.0" encoding="ISO-8859-1"?><svg ${NS}><title>café</title></svg>`, /gives the encoding "ISO-8859-1".*must be in UTF-8/],
  ['a declaration of UTF-16 on a file in UTF-8', `<?xml version="1.0" encoding="UTF-16"?><svg ${NS}/>`, /gives the encoding "UTF-16"/],
  ['a declaration of UTF-8 in lower case', `<?xml version="1.0" encoding="utf-8"?><svg ${NS}/>`, null],
  ['a declaration of UTF-8 in mixed case', `<?xml version='1.0' encoding='Utf-8' standalone='no'?><svg ${NS}/>`, null],
  ['attribute values in single quotes, and line breaks in the tag', `<svg\n\txmlns='http://www.w3.org/2000/svg'\n/>`, null],
  ['HTML in a foreignObject, in its own namespace', `<svg ${NS}><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">a<br/></div></foreignObject></svg>`, null],
];

for (const [name, source, words] of SVG_DOCTYPE_CASES) {
  test(`svg markup: ${name}`, () => {
    const problem = svgProblem(text(source));
    if (words === null) {
      assert.equal(problem, null);
    } else {
      assertMessage(problem);
      assert.match(problem, words);
    }
  });
}

test('svg: each sort of markup that does not end, at a large size, is refused in bounded time', () => {
  const size = 3_000_000;
  const started = performance.now();
  const sources = [
    `<svg ${NS}><!--${'-a'.repeat(size / 2)}`,
    `<svg ${NS}><![CDATA[${']]'.repeat(size / 2)}`,
    `<svg ${NS}><?a ${'?'.repeat(size)}`,
    `<svg ${NS}>&${'a'.repeat(size)}`,
    `<svg ${NS} a="${'<'.repeat(size)}`,
    `<svg ${NS}><${'a'.repeat(size)}`,
    `<!DOCTYPE svg PUBLIC "${'a'.repeat(size)}`,
    `<!DOCTYPE svg [${'<!ENTITY a "b">'.repeat(size / 15)}`,
    `${'<'.repeat(size)}`,
    `<svg ${NS}>${'&;'.repeat(size / 2)}</svg>`,
    `<svg ${NS}>${'</g>'.repeat(size / 4)}`,
    `<svg ${NS}>${'<a></b>'.repeat(size / 7)}</svg>`,
  ];
  for (const source of sources) assertMessage(svgProblem(text(source)));
  // Large and valid: many entities, many character references, many line breaks, many small elements with a namespace each.
  assert.equal(svgProblem(text(`<svg ${NS}>${'&amp;'.repeat(size / 5)}</svg>`)), null);
  assert.equal(svgProblem(text(`<svg ${NS}>${'&#x41;'.repeat(size / 6)}</svg>`)), null);
  assert.equal(svgProblem(text(`<svg ${NS}>${'\r\n'.repeat(size / 2)}</svg>`)), null);
  assert.equal(svgProblem(text(`<svg ${NS}>${Array.from({ length: 60_000 }, (_, i) => `<a xmlns:p${i}="urn:${i}"/>`).join('')}</svg>`)), null);
  assert.ok(performance.now() - started < 20_000, `took ${Math.round(performance.now() - started)} ms`);
});

// ---- raster images, more ------------------------------------------------------------------------------------------

test('raster: a file that is exactly the signature passes, and one byte less does not', () => {
  const exact: [string, Uint8Array][] = [
    ['image/png', bytesOf([0x89], 'PNG\r\n', [0x1a, 0x0a])],
    ['image/jpeg', bytesOf([0xff, 0xd8, 0xff])],
    ['image/gif', bytesOf('GIF89a')],
    ['image/gif', bytesOf('GIF87a')],
    ['image/webp', bytesOf('RIFF', [0, 0, 0, 0], 'WEBP')],
    ['image/avif', bytesOf([0, 0, 0, 0x0c], 'ftypavif')],
  ];
  for (const [type, bytes] of exact) {
    assert.equal(rasterProblem(type, bytes), null, type);
    assertMessage(rasterProblem(type, bytes.subarray(0, bytes.length - 1)));
    assertMessage(rasterProblem(type, bytes.subarray(1)));
    // A view that does not start at the start of its buffer is read from its own start.
    const pool = new Uint8Array(bytes.length + 4);
    pool.set(bytes, 2);
    assert.equal(rasterProblem(type, pool.subarray(2, 2 + bytes.length)), null, type);
    assertMessage(rasterProblem(type, pool));
  }
});

test('raster: where AVIF can be named in the ftyp box', () => {
  // The last compatible brand of the box counts. A brand that starts between two brands does not.
  assert.equal(rasterProblem('image/avif', bytesOf([0, 0, 0, 0x18], 'ftypmif1', [0, 0, 0, 0], 'miafavif')), null);
  assertMessage(rasterProblem('image/avif', bytesOf([0, 0, 0, 0x18], 'ftypmif1', [0, 0, 0, 0], 'xavifxxx')));
  // The minor version is not a brand.
  assertMessage(rasterProblem('image/avif', bytesOf([0, 0, 0, 0x14], 'ftypmif1', 'avif', 'mif1')));
  // A box that is cut by the end of the file: only what is there is read.
  assertMessage(rasterProblem('image/avif', bytesOf([0, 0, 0, 0x20], 'ftypmif1', [0, 0, 0, 0], 'mi')));
  assert.equal(rasterProblem('image/avif', bytesOf([0, 0, 0, 0x20], 'ftypmif1', [0, 0, 0, 0], 'avif')), null);
  // Other formats with the same box are named by the message of a different type only when they are one of the five.
  assert.match(rasterProblem('image/png', bytesOf([0, 0, 0, 0x18], 'ftypavif', [0, 0, 0, 0], 'avifmif1')) ?? '', /bytes are those of an AVIF image/);
});

test('raster: a file that is a picture and something else passes, because only the first bytes are the rule', () => {
  const polyglot = bytesOf([0x89], 'PNG\r\n', [0x1a, 0x0a], '<script>alert(1)</script>');
  assert.equal(rasterProblem('image/png', polyglot), null);
  const gif = bytesOf('GIF89a', '/*<svg onload=x()>*/=1;');
  assert.equal(rasterProblem('image/gif', gif), null);
});

// ---- Vega-Lite, more ----------------------------------------------------------------------------------------------

const VL_GOOD = 'https://vega.github.io/schema/vega-lite/v6.json';

const VL_VALID_MORE: [name: string, source: string][] = [
  ['the name written with an escape', `{"\\u0024schema":"${VL_GOOD}"}`],
  ['the name written with an escape in the middle', `{"$sch\\u0065ma":"${VL_GOOD}"}`],
  ['the name written with escapes only', `{"\\u0024\\u0073\\u0063\\u0068\\u0065\\u006d\\u0061":"${VL_GOOD}"}`],
  ['the name written with upper-case hex digits', `{"\\u0024\\u0073\\u0063\\u0068\\u0065\\u006D\\u0061":"${VL_GOOD}"}`],
  ['the address written with escaped slashes', `{"$schema":"https:\\/\\/vega.github.io\\/schema\\/vega-lite\\/v6.json"}`],
  ['the address written with a character escape', `{"$schema":"https://vega.github.io/schema/vega-lite/v6.jso\\u006e"}`],
  ['$schema two times, the last one names Vega-Lite', `{"$schema":1,"$schema":"${VL_GOOD}"}`],
  ['$schema two times, the first one written with an escape', `{"\\u0024schema":"x","$schema":"${VL_GOOD}"}`],
  ['$schema after a nested object that has a different $schema', `{"a":{"$schema":1},"b":[{"$schema":"x"}],"$schema":"${VL_GOOD}"}`],
  ['$schema before deep content', `{"$schema":"${VL_GOOD}","a":[[[{"b":{"c":[1,2,{"$schema":"x"}]}}]]]}`],
  ['all white space that JSON has', `\t\r\n {\t\r\n "$schema"\t\r\n :\t\r\n "${VL_GOOD}"\t\r\n ,\t\r\n "a"\t\r\n :\t\r\n [\t\r\n ]\t\r\n }\t\r\n `],
  ['each form of number', `{"$schema":"${VL_GOOD}","n":[0,-0,1,-1,10,1.5,-0.5,1e5,1E5,1e+5,1e-5,0.0e0,123456789012345678901234567890,1e999]}`],
  ['each escape in a string', `{"$schema":"${VL_GOOD}","s":"\\"\\\\\\/\\b\\f\\n\\r\\t\\u00e9\\uD83D\\uDE00\\ud800"}`],
  ['characters that JavaScript source does not take in a string', `{"$schema":"${VL_GOOD}","s":"  \u007f﻿"}`],
  ['the literals', `{"$schema":"${VL_GOOD}","a":true,"b":false,"c":null,"d":[true,false,null]}`],
  ['a name that is like a property of every object', `{"__proto__":1,"constructor":2,"toString":3,"$schema":"${VL_GOOD}"}`],
  ['an empty name', `{"":1,"$schema":"${VL_GOOD}"}`],
];

for (const [name, source] of VL_VALID_MORE) {
  test(`vega-lite valid: ${name}`, () => {
    assert.doesNotThrow(() => JSON.parse(source), 'the case itself must be JSON');
    assert.equal(vegaLiteProblem(text(source)), null);
  });
}

const VL_INVALID_MORE: [name: string, source: string, words: RegExp][] = [
  ['$schema two times, the last one is not a string', `{"$schema":"${VL_GOOD}","$schema":1}`, /no "\$schema" string/],
  ['$schema two times, the last one is an object with a good $schema', `{"$schema":"${VL_GOOD}","$schema":{"$schema":"${VL_GOOD}"}}`, /no "\$schema" string/],
  ['$schema two times, the last one is written with an escape', `{"$schema":"${VL_GOOD}","\\u0024schema":"x"}`, /does not name a Vega-Lite schema/],
  ['$schema is an array of the address', `{"$schema":["${VL_GOOD}"]}`, /no "\$schema" string/],
  ['$schema only in an array at the top', `[{"$schema":"${VL_GOOD}"}]`, /top level is not an object/],
  ['a name that is $schema with a space', `{"$schema ":"${VL_GOOD}"}`, /no "\$schema" string/],
  ['a name that is $schema in upper case', `{"$SCHEMA":"${VL_GOOD}"}`, /no "\$schema" string/],
  ['a name with an escaped backslash that only looks like an escape', `{"\\\\u0024schema":"${VL_GOOD}"}`, /no "\$schema" string/],
  ['the address with a space at the end', `{"$schema":"${VL_GOOD} "}`, /does not name a Vega-Lite schema/],
  ['the address with a line break at the end', `{"$schema":"${VL_GOOD}\\n"}`, /does not name a Vega-Lite schema/],
  ['the address with a fragment', `{"$schema":"${VL_GOOD}#"}`, /does not name a Vega-Lite schema/],
  ['the address with a query', `{"$schema":"${VL_GOOD}?x"}`, /does not name a Vega-Lite schema/],
  ['the address with a user name', '{"$schema":"https://vega.github.io@evil.example/schema/vega-lite/v6.json"}', /does not name a Vega-Lite schema/],
  ['the address with the host as a part of a longer host', '{"$schema":"https://vega.github.io.evil.example/schema/vega-lite/v6.json"}', /does not name a Vega-Lite schema/],
  ['the address with a host in upper case', '{"$schema":"https://VEGA.github.io/schema/vega-lite/v6.json"}', /does not name a Vega-Lite schema/],
  ['a version with four numbers', '{"$schema":"https://vega.github.io/schema/vega-lite/v1.2.3.4.json"}', /does not name a Vega-Lite schema/],
  ['a version with no number', '{"$schema":"https://vega.github.io/schema/vega-lite/v.json"}', /does not name a Vega-Lite schema/],
  ['a path that goes up', '{"$schema":"https://vega.github.io/schema/vega-lite/../vega/v5.json"}', /does not name a Vega-Lite schema/],
  ['two objects', `{"$schema":"${VL_GOOD}"}{}`, /not valid JSON/],
  ['text after the object', `{"$schema":"${VL_GOOD}"} x`, /not valid JSON/],
  ['a null character after the object', `{"$schema":"${VL_GOOD}"}\u0000`, /not valid JSON/],
  ['a byte-order mark after the first', `﻿﻿{"$schema":"${VL_GOOD}"}`, /not valid JSON/],
  ['a no-break space as white space', ` {"$schema":"${VL_GOOD}"}`, /not valid JSON/],
  ['a form feed as white space', `\f{"$schema":"${VL_GOOD}"}`, /not valid JSON/],
  ['single quotes', `{'$schema':'${VL_GOOD}'}`, /not valid JSON/],
  ['a name with no quotes', `{$schema:"${VL_GOOD}"}`, /not valid JSON/],
  ['a number with a zero first', `{"$schema":"${VL_GOOD}","n":01}`, /not valid JSON/],
  ['a number that ends with a point', `{"$schema":"${VL_GOOD}","n":1.}`, /not valid JSON/],
  ['a number that starts with a point', `{"$schema":"${VL_GOOD}","n":.5}`, /not valid JSON/],
  ['a number with a plus sign', `{"$schema":"${VL_GOOD}","n":+1}`, /not valid JSON/],
  ['a number with an exponent and no digit', `{"$schema":"${VL_GOOD}","n":1e}`, /not valid JSON/],
  ['a number in hex', `{"$schema":"${VL_GOOD}","n":0x10}`, /not valid JSON/],
  ['a minus sign alone', `{"$schema":"${VL_GOOD}","n":-}`, /not valid JSON/],
  ['NaN', `{"$schema":"${VL_GOOD}","n":NaN}`, /not valid JSON/],
  ['undefined', `{"$schema":"${VL_GOOD}","n":undefined}`, /not valid JSON/],
  ['a literal in upper case', `{"$schema":"${VL_GOOD}","n":True}`, /not valid JSON/],
  ['a literal that goes on', `{"$schema":"${VL_GOOD}","n":nullx}`, /not valid JSON/],
  ['a tab in a string', `{"$schema":"${VL_GOOD}","s":"a\tb"}`, /not valid JSON/],
  ['a line break in a string', `{"$schema":"${VL_GOOD}","s":"a\nb"}`, /not valid JSON/],
  ['an escape that JSON does not have', `{"$schema":"${VL_GOOD}","s":"\\x41"}`, /not valid JSON/],
  ['a character escape with three digits', `{"$schema":"${VL_GOOD}","s":"\\u12"}`, /not valid JSON/],
  ['a character escape with a letter that is not hex', `{"$schema":"${VL_GOOD}","s":"\\u00zz"}`, /not valid JSON/],
  ['a string that ends in a backslash', `{"$schema":"${VL_GOOD}","s":"\\`, /not valid JSON/],
  ['a string that is not closed', `{"$schema":"${VL_GOOD}","s":"abc`, /not valid JSON/],
  ['a name with no value', `{"$schema":"${VL_GOOD}","a"}`, /not valid JSON/],
  ['a name with a colon and no value', `{"$schema":"${VL_GOOD}","a":}`, /not valid JSON/],
  ['two commas', `{"$schema":"${VL_GOOD}",,"a":1}`, /not valid JSON/],
  ['a comma first', `{,"$schema":"${VL_GOOD}"}`, /not valid JSON/],
  ['an array closed as an object', `{"$schema":"${VL_GOOD}","a":[1}}`, /not valid JSON/],
  ['an object closed as an array', `{"$schema":"${VL_GOOD}"]`, /not valid JSON/],
  ['one closing bracket too many', `{"$schema":"${VL_GOOD}"}}`, /not valid JSON/],
  ['a value that is not a name in an object', `{1:"${VL_GOOD}"}`, /not valid JSON/],
  ['a comma after the last item of an array', `{"$schema":"${VL_GOOD}","a":[1,]}`, /not valid JSON/],
  ['white space only', ' \n\t ', /not valid JSON/],
  ['a block comment', `/* chart */{"$schema":"${VL_GOOD}"}`, /not valid JSON/],
];

for (const [name, source, words] of VL_INVALID_MORE) {
  test(`vega-lite invalid: ${name}`, () => {
    const problem = vegaLiteProblem(text(source));
    assertMessage(problem);
    assert.match(problem, words);
    // The check and the JSON reader of the platform agree on what is JSON.
    const strict = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
    let json = true;
    try { JSON.parse(strict); } catch { json = false; }
    assert.equal(/not valid JSON/.test(problem), !json);
  });
}

/** What the check must answer for a text, worked out with the JSON reader of the platform. */
function vegaLiteExpected(source: string): 'ok' | 'not-json' | 'not-object' | 'no-schema' | 'other-schema' {
  let value: unknown;
  try {
    value = JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
  } catch {
    return 'not-json';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not-object';
  const schema = Object.hasOwn(value, '$schema') ? (value as Record<string, unknown>)['$schema'] : undefined;
  if (typeof schema !== 'string') return 'no-schema';
  return /^https?:\/\/vega\.github\.io\/schema\/vega-lite\/v[0-9]+(\.[0-9]+){0,2}(-[0-9A-Za-z.-]+)?\.json$/.test(schema) ? 'ok' : 'other-schema';
}

function vegaLiteAnswer(source: string): string {
  const problem = vegaLiteProblem(text(source));
  if (problem === null) return 'ok';
  if (problem.startsWith('The file is not valid JSON')) return 'not-json';
  if (problem.includes('top level is not an object')) return 'not-object';
  if (problem.startsWith('The object has no "$schema" string')) return 'no-schema';
  return 'other-schema';
}

test('vega-lite: random text gets the answer that the JSON reader of the platform leads to', () => {
  const next = numbers(99);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const atoms = ['{', '}', '[', ']', ',', ':', '"', '"$schema"', '"\\u0024schema"', '"$sch\\u0065ma"', `"${VL_GOOD}"`, '"a"', '""', '"\\n"', '"\\x"', '"\\u12"',
    '"\\uD800"', '"\t"', '1', '-', '0', '01', '-0', '1.5', '1.', '.5', '1e5', '1E+5', '1e', '-1.0e-2', 'true', 'false', 'null', 'tru', 'nul', ' ', '\n', '\t', '\r',
    '\f', ' ', '﻿', '//', 'NaN', "'a'", '\\', ' ', '" "', '+1', '0x1', '"__proto__"'];
  const value = (depth: number): string => {
    const roll = next();
    if (depth > 4 || roll < 0.35) return pick(['1', '"a"', `"${VL_GOOD}"`, 'true', 'null', '-0.5e3', '""', '"\\u0041\\n"', '0', '[]', '{}']);
    if (roll < 0.65) return `[${Array.from({ length: Math.floor(next() * 4) }, () => value(depth + 1)).join(pick([',', ' , ', ',\n']))}]`;
    const members = Array.from({ length: Math.floor(next() * 4) }, () =>
      `${pick(['"$schema"', '"a"', '"b"', '"\\u0024schema"', '"__proto__"', '"$schema "', '"$Schema"'])}${pick([':', ' : '])}${value(depth + 1)}`);
    return `{${members.join(',')}}`;
  };
  const seen = new Set<string>();
  for (let i = 0; i < 40_000; i++) {
    let source: string;
    const roll = next();
    if (roll < 0.3) {
      source = Array.from({ length: 1 + Math.floor(next() * 8) }, () => pick(atoms)).join('');
    } else {
      source = value(0);
      if (roll < 0.6) {
        const at = Math.floor(next() * (source.length + 1));
        const change = next();
        source = change < 0.4 ? source.slice(0, at) + pick(atoms) + source.slice(at) : change < 0.8 ? source.slice(0, at) + source.slice(at + 1) : source.slice(0, at);
      }
    }
    const expected = vegaLiteExpected(source);
    assert.equal(vegaLiteAnswer(source), expected, JSON.stringify(source));
    seen.add(expected);
  }
  assert.equal(seen.size, 5, 'the generator made each sort of answer');
});

test('vega-lite: a hostile file of a large size is read in bounded time, with no object made for each of its values', () => {
  const started = performance.now();
  // Each of these made the JSON reader of the platform hold 150 to 300 megabytes for a moment.
  assert.match(vegaLiteProblem(text(`{"a":[${'[],'.repeat(3_000_000)}[]]}`)) ?? '', /no "\$schema" string/);
  assert.match(vegaLiteProblem(text(`{"a":[${'{},'.repeat(3_000_000)}{}]}`)) ?? '', /no "\$schema" string/);
  assert.match(vegaLiteProblem(text(`${'['.repeat(4_000_000)}${']'.repeat(4_000_000)}`)) ?? '', /top level is not an object/);
  assert.match(vegaLiteProblem(text(`${'['.repeat(4_000_000)}`)) ?? '', /not valid JSON/);
  assert.equal(vegaLiteProblem(text(`{"$schema":"${VL_GOOD}","x":${'{"a":'.repeat(1_000_000)}1${'}'.repeat(1_000_000)}}`)), null);
  assert.equal(vegaLiteProblem(text(`{"x":${'[{"$schema":1,"a":'.repeat(500_000)}1${'}]'.repeat(500_000)},"$schema":"${VL_GOOD}"}`)), null);
  // A long name and a long value: neither is `$schema`, and neither is copied to find that out.
  assert.match(vegaLiteProblem(text(`{"${'\\u0024'.repeat(1_000_000)}":1}`)) ?? '', /no "\$schema" string/);
  assert.match(vegaLiteProblem(text(`{"$schema":"${VL_GOOD}${'x'.repeat(4_000_000)}"}`)) ?? '', /does not name a Vega-Lite schema/);
  assert.match(vegaLiteProblem(text(`{"$schema":"https://vega.github.io/schema/vega-lite/v1-${'.'.repeat(4_000_000)}"}`)) ?? '', /does not name a Vega-Lite schema/);
  assert.ok(performance.now() - started < 10_000, `took ${Math.round(performance.now() - started)} ms`);
});
