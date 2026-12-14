// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The checks on Office Open XML files (K-OOXML-1 to K-OOXML-4) and their text
// as Markdown. Every file here is made by the builders in `support/ooxml.ts`.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync, unzipSync } from 'fflate';
import { checkOoxml, ooxmlFormatOf, ooxmlParts, ooxmlToMarkdown, OOXML_MARKDOWN_BOUNDS } from '../src/checks/ooxml.ts';
import type { OoxmlFormat, OoxmlProblem } from '../src/checks/ooxml.ts';
import { Fail } from '../src/errors.ts';
import { MAIN_PART, MAIN_TYPES, REL_TYPES, compoundFile, makeDocx, makePptx, makeXlsx, writeZip } from './support/ooxml.ts';
import type { OoxmlOptions, XlsxCell } from './support/ooxml.ts';

const MIB = 1024 * 1024;
const LIMITS = { maxUnpackedBytes: 4 * MIB, maxEntries: 200 };
const FORMATS: OoxmlFormat[] = ['docx', 'xlsx', 'pptx'];
const FOLDER = { docx: 'word', xlsx: 'xl', pptx: 'ppt' };
const PACKAGE_TYPE = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** A small file of the format, with content in it, and the options given. */
function make(format: OoxmlFormat, options: OoxmlOptions = {}): Uint8Array {
  if (format === 'docx') return makeDocx(['Hello'], options);
  if (format === 'xlsx') return makeXlsx([{ name: 'Data', rows: [['Item', 1]] }], options);
  return makePptx([{ title: 'Plan', body: ['First'] }], options);
}

function check(format: OoxmlFormat, bytes: Uint8Array, limits = LIMITS): OoxmlProblem | null {
  return checkOoxml(format, bytes, limits);
}

/** Asserts the rule of the failure, and that the message is one plain line that says what to do. */
function fails(problem: OoxmlProblem | null, rule: OoxmlProblem['rule'], about?: RegExp): void {
  assert.ok(problem, `expected ${rule}, but the file passed`);
  assert.equal(problem.rule, rule, problem.message);
  assert.match(problem.message, /^[\x20-\x7e]+\.$/, 'the message is one line of plain text that ends with a period');
  assert.match(problem.message, /send/, 'the message says what to do next');
  if (about) assert.match(problem.message, about);
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function utf16(value: string, bigEndian = false): Uint8Array {
  const bytes = new Uint8Array(2 + value.length * 2);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0xfeff, !bigEndian);
  for (let index = 0; index < value.length; index += 1) view.setUint16(2 + index * 2, value.charCodeAt(index), !bigEndian);
  return bytes;
}

/** A sequence of numbers that is the same on each run, so that a failure can be repeated. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// ---------------------------------------------------------------- formats

test('ooxmlFormatOf gives the format for the three media types only', () => {
  assert.equal(ooxmlFormatOf(PACKAGE_TYPE.docx), 'docx');
  assert.equal(ooxmlFormatOf(PACKAGE_TYPE.xlsx), 'xlsx');
  assert.equal(ooxmlFormatOf(PACKAGE_TYPE.pptx), 'pptx');
  assert.equal(ooxmlFormatOf(` ${PACKAGE_TYPE.docx.toUpperCase()}; charset=x`), 'docx');
  assert.equal(ooxmlFormatOf('application/zip'), null);
  assert.equal(ooxmlFormatOf('application/vnd.ms-word.document.macroEnabled.12'), null);
  assert.equal(ooxmlFormatOf(MAIN_TYPES.docx.main), null);
  assert.equal(ooxmlFormatOf(''), null);
});

for (const format of FORMATS) {
  // -------------------------------------------------------------- passes

  test(`${format}: a file from the builder passes all four rules`, () => {
    assert.equal(check(format, make(format)), null);
    assert.equal(check(format, format === 'docx' ? makeDocx([]) : format === 'xlsx' ? makeXlsx([]) : makePptx([])), null);
  });

  test(`${format}: a hyperlink is an external relationship that is permitted`, () => {
    assert.equal(check(format, make(format, { hyperlink: true })), null);
    assert.equal(check(format, make(format, { hyperlink: 'mailto:someone@example.com' })), null);
  });

  // ------------------------------------------------------------ K-OOXML-1

  test(`${format}: K-OOXML-1 when the file is not a zip package`, () => {
    fails(check(format, text('This is not an Office file.')), 'K-OOXML-1', /not a zip package/);
    fails(check(format, new Uint8Array(0)), 'K-OOXML-1');
    fails(check(format, new Uint8Array(64)), 'K-OOXML-1');
    // A zip that is not a package: no content types.
    fails(check(format, writeZip([{ name: 'hello.txt', data: text('hello') }])), 'K-OOXML-1', /\[Content_Types\]\.xml/);
    fails(check(format, make(format, { files: { '[Content_Types].xml': null } })), 'K-OOXML-1', /\[Content_Types\]\.xml/);
  });

  test(`${format}: K-OOXML-1 when the main part has a macro-enabled or a template content type`, () => {
    fails(check(format, make(format, { macroEnabledType: true })), 'K-OOXML-1', /macro-enabled/);
    fails(check(format, make(format, { mainContentType: MAIN_TYPES[format].template })), 'K-OOXML-1', /template/);
    fails(check(format, make(format, { mainContentType: 'application/xml' })), 'K-OOXML-1');
    // The content type is compared without regard to case, as media types are.
    assert.equal(check(format, make(format, { mainContentType: MAIN_TYPES[format].main.toUpperCase() })), null);
  });

  test(`${format}: K-OOXML-1 when the file is of a different format`, () => {
    const other = FORMATS[(FORMATS.indexOf(format) + 1) % 3] ?? 'docx';
    fails(check(other, make(format)), 'K-OOXML-1', /main part/);
  });

  test(`${format}: K-OOXML-1 when the main part cannot be found for certain`, () => {
    fails(check(format, make(format, { files: { '_rels/.rels': null } })), 'K-OOXML-1', /_rels\/\.rels/);
    fails(check(format, make(format, { files: { [MAIN_PART[format]]: null } })), 'K-OOXML-1', /main part/);
    // Two main parts: an office program opens one, and it is not known which.
    fails(check(format, make(format, { relationships: [{ from: '', type: REL_TYPES.officeDocument, target: 'other.xml' }] })), 'K-OOXML-1', /more than one main part/);
    const empty = '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';
    fails(check(format, make(format, { files: { '_rels/.rels': empty } })), 'K-OOXML-1', /no main part/);
    const outside = empty.replace('/>', `><Relationship Id="rId1" Type="${REL_TYPES.officeDocument}" Target="https://files.example/main.xml" TargetMode="External"/></Relationships>`);
    fails(check(format, make(format, { files: { '_rels/.rels': outside } })), 'K-OOXML-1', /main part/);
  });

  test(`${format}: K-OOXML-1 when the file is in the old binary format`, () => {
    fails(check(format, make(format, { legacyBinary: true })), 'K-OOXML-1', /old binary/);
  });

  test(`${format}: K-OOXML-1 for a zip that two readers would read in two ways`, () => {
    // A second entry with the name of the main part.
    const again = { name: MAIN_PART[format], data: text('<other/>') };
    fails(check(format, make(format, { zipEntries: [again] })), 'K-OOXML-1', /same name/);
    fails(check(format, make(format, { zipEntries: [{ ...again, name: again.name.toUpperCase() }] })), 'K-OOXML-1', /same name/);
    // The name at the data differs from the name in the directory.
    const renamed = make(format);
    renamed[31] = 0x58;
    fails(check(format, renamed), 'K-OOXML-1', /two different names/);
    // Two content types for one part.
    const types = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + `<Override PartName="/${MAIN_PART[format]}" ContentType="${MAIN_TYPES[format].main}"/>`
      + `<Override PartName="/${MAIN_PART[format]}" ContentType="${MAIN_TYPES[format].macroEnabled}"/></Types>`;
    fails(check(format, make(format, { files: { '[Content_Types].xml': types } })), 'K-OOXML-1', /two content types/);
  });

  test(`${format}: K-OOXML-1 for a damaged zip`, () => {
    const whole = make(format);
    fails(check(format, whole.subarray(0, whole.length - 30)), 'K-OOXML-1');
    fails(check(format, make(format, { zipEntries: [{ name: 'extra.dat', data: text('x'), method: 14 }] })), 'K-OOXML-1', /compression method/);
    // Compressed data that ends too early.
    const packed = deflateSync(new Uint8Array(100_000).fill(7));
    fails(check(format, make(format, { zipEntries: [{ name: 'extra.dat', data: new Uint8Array(100_000).fill(7), packed: packed.subarray(0, packed.length - 20) }] })), 'K-OOXML-1', /cannot be unpacked/);
    // A declared size that is false, but under the limit.
    fails(check(format, make(format, { zipEntries: [{ name: 'extra.dat', data: new Uint8Array(5000), declaredSize: 10 }] })), 'K-OOXML-1', /size/);
  });

  test(`${format}: K-OOXML-1 when an XML part has a DOCTYPE`, () => {
    fails(check(format, make(format, { doctype: true })), 'K-OOXML-1', /DOCTYPE/);
    fails(check(format, make(format, { doctype: '_rels/.rels' })), 'K-OOXML-1', /DOCTYPE/);
    fails(check(format, make(format, { doctype: '[Content_Types].xml' })), 'K-OOXML-1', /DOCTYPE/);
    // Also in a part that the home does not read, behind comments, and in UTF-16.
    const hidden = '<?xml version="1.0"?>\n<!-- a comment with <!DOCTYPE in it is fine -->\n<?target data?>\n<!DOCTYPE x [<!ENTITY a "b">]><x/>';
    fails(check(format, make(format, { files: { [`${FOLDER[format]}/extra.xml`]: hidden } })), 'K-OOXML-1', /DOCTYPE/);
    fails(check(format, make(format, { files: { [`${FOLDER[format]}/extra.xml`]: utf16(hidden) } })), 'K-OOXML-1', /DOCTYPE/);
    fails(check(format, make(format, { files: { [`${FOLDER[format]}/extra.xml`]: utf16(hidden, true) } })), 'K-OOXML-1', /DOCTYPE/);
    const fine = hidden.replace('<!DOCTYPE x [<!ENTITY a "b">]>', '');
    assert.equal(check(format, make(format, { files: { [`${FOLDER[format]}/extra.xml`]: fine } })), null);
    assert.equal(check(format, make(format, { files: { [`${FOLDER[format]}/extra.xml`]: utf16(fine) } })), null);
  });

  test(`${format}: K-OOXML-1 when an XML part is in an encoding that could hide its content`, () => {
    const part = `${FOLDER[format]}/extra.xml`;
    fails(check(format, make(format, { files: { [part]: '<?xml version="1.0" encoding="UTF-7"?><x/>' } })), 'K-OOXML-1', /UTF-8 or UTF-16/);
    fails(check(format, make(format, { files: { '_rels/.rels': '<?xml version="1.0" encoding="ISO-2022-JP"?><Relationships/>' } })), 'K-OOXML-1', /UTF-8 or UTF-16/);
    assert.equal(check(format, make(format, { files: { [part]: '<?xml version="1.0" encoding="utf8"?><x/>' } })), null);
    fails(check(format, make(format, { files: { [part]: new Uint8Array([0x4c, 0x6f, 0xa7, 0x94, 0x93]) } })), 'K-OOXML-1', /UTF-8 or UTF-16/);
    fails(check(format, make(format, { files: { [part]: new Uint8Array([0, 0, 0xfe, 0xff, 0, 0, 0, 0x3c]) } })), 'K-OOXML-1', /UTF-8 or UTF-16/);
    fails(check(format, make(format, { files: { '_rels/.rels': new Uint8Array([0xff, 0xfe, 0x00]) } })), 'K-OOXML-1');
  });

  // ------------------------------------------------------------ K-OOXML-2

  test(`${format}: K-OOXML-2 for a macro part, by name, by content type and by relationship`, () => {
    const folder = FOLDER[format];
    fails(check(format, make(format, { macro: true })), 'K-OOXML-2', /macro/);
    // By name alone.
    fails(check(format, make(format, { files: { [`${folder}/vbaProject.bin`]: new Uint8Array(8) }, contentTypes: { defaults: { bin: 'application/octet-stream' } } })), 'K-OOXML-2', /macro/);
    fails(check(format, make(format, { files: { [`${folder}/VBAPROJECT.BIN`]: new Uint8Array(8) } })), 'K-OOXML-2', /macro/);
    // By content type alone, as an override and as a default.
    fails(check(format, make(format, { files: { [`${folder}/code.bin`]: new Uint8Array(8) }, contentTypes: { overrides: { [`${folder}/code.bin`]: 'application/vnd.ms-office.vbaProject' } } })), 'K-OOXML-2', /macro/);
    fails(check(format, make(format, { files: { [`${folder}/code.dat`]: new Uint8Array(8) }, contentTypes: { defaults: { DAT: 'application/vnd.ms-office.vbaProject' } } })), 'K-OOXML-2', /macro/);
    // By relationship alone.
    fails(check(format, make(format, { relationships: [{ type: REL_TYPES.vbaProject, target: 'code.bin' }] })), 'K-OOXML-2', /macro/);
    // A macro sheet (the old macro language of spreadsheets), and an embedded file that is macro-enabled by its name.
    fails(check(format, make(format, { files: { [`${folder}/macrosheets/sheet1.xml`]: '<x/>' } })), 'K-OOXML-2', /macro/);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Document1.docm`]: new Uint8Array(8) } })), 'K-OOXML-2', /macro/);
    // A default that no part uses is not a macro part.
    assert.equal(check(format, make(format, { contentTypes: { defaults: { bin: 'application/vnd.ms-office.vbaProject' } } })), null);
  });

  test(`${format}: K-OOXML-2 for an embedded OLE object, by name, by content type and by relationship`, () => {
    const folder = FOLDER[format];
    fails(check(format, make(format, { ole: true })), 'K-OOXML-2', /OLE/);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/oleObject1.bin`]: new Uint8Array(8) }, contentTypes: { defaults: { bin: 'application/octet-stream' } } })), 'K-OOXML-2', /OLE/);
    fails(check(format, make(format, { files: { [`${folder}/media/thing.dat`]: new Uint8Array(8) }, contentTypes: { overrides: { [`/${folder}/media/thing.dat`]: 'application/vnd.openxmlformats-officedocument.oleObject' } } })), 'K-OOXML-2', /OLE/);
    fails(check(format, make(format, { relationships: [{ type: REL_TYPES.oleObject, target: 'media/thing.dat' }] })), 'K-OOXML-2', /OLE/);
  });

  test(`${format}: K-OOXML-2 for an ActiveX control, by name, by content type and by relationship`, () => {
    const folder = FOLDER[format];
    fails(check(format, make(format, { activeX: true })), 'K-OOXML-2', /ActiveX/);
    fails(check(format, make(format, { files: { [`${folder}/activeX/activeX1.bin`]: new Uint8Array(8) }, contentTypes: { defaults: { bin: 'application/octet-stream' } } })), 'K-OOXML-2', /ActiveX/);
    fails(check(format, make(format, { files: { [`${folder}/media/thing.dat`]: new Uint8Array(8) }, contentTypes: { overrides: { [`${folder}/media/thing.dat`]: 'application/vnd.ms-office.activeX' } } })), 'K-OOXML-2', /ActiveX/);
    fails(check(format, make(format, { relationships: [{ type: REL_TYPES.control, target: 'media/thing.xml' }] })), 'K-OOXML-2', /ActiveX/);
    fails(check(format, make(format, { relationships: [{ type: REL_TYPES.activeXControlBinary, target: 'media/thing.dat' }] })), 'K-OOXML-2', /ActiveX/);
  });

  test(`${format}: K-OOXML-2 when the file is encrypted`, () => {
    // A file with a password is an OLE compound file, not a zip.
    fails(check(format, make(format, { encrypted: true })), 'K-OOXML-2', /encrypted/);
    // A zip entry with the encryption flag.
    fails(check(format, make(format, { encryptedEntry: true })), 'K-OOXML-2', /encrypted/);
    fails(check(format, make(format, { encryptedEntry: '_rels/.rels' })), 'K-OOXML-2', /encrypted/);
    fails(check(format, make(format, { zipEntries: [{ name: 'extra.dat', data: text('x'), flags: 0x40 }] })), 'K-OOXML-2', /encrypted/);
  });

  test(`${format}: an embedded Office file is checked too`, () => {
    const folder = FOLDER[format];
    const defaults = { xlsx: PACKAGE_TYPE.xlsx, xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12' };
    const data = (options: OoxmlOptions = {}): Uint8Array => makeXlsx([{ name: 'Chart data', rows: [[1, 2]] }], options);
    // The data of a chart is an embedded workbook: permitted.
    assert.equal(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: data() }, contentTypes: { defaults } })), null);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: data({ macro: true }) }, contentTypes: { defaults } })), 'K-OOXML-2', /embedded as/);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: data({ externalRelationship: true }) }, contentTypes: { defaults } })), 'K-OOXML-3', /embedded as/);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: data({ encrypted: true }) }, contentTypes: { defaults } })), 'K-OOXML-2', /encrypted/);
    // An embedded file that is macro-enabled by its name or its content type is a macro part.
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsm`]: data() }, contentTypes: { defaults } })), 'K-OOXML-2', /macro/);
    // The limits count the file and the embedded files together.
    const inner = data({ extraEntries: 150 });
    assert.equal(check('xlsx', inner), null);
    assert.equal(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: inner }, contentTypes: { defaults } })), null);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: inner }, contentTypes: { defaults }, extraEntries: 40 })), 'K-OOXML-4', /entries .* together/);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/Workbook1.xlsx`]: inner, [`${folder}/embeddings/Workbook2.xlsx`]: inner }, contentTypes: { defaults } })), 'K-OOXML-4', /entries .* together/);
    // It comes before each other failure of the two files.
    fails(check(format, make(format, { macro: true, files: { [`${folder}/embeddings/Workbook1.xlsx`]: data({ extraEntries: 190, macro: true }) }, contentTypes: { defaults } })), 'K-OOXML-4');
  });

  // ------------------------------------------------------------ K-OOXML-3

  test(`${format}: K-OOXML-3 for an external relationship that is not a hyperlink`, () => {
    fails(check(format, make(format, { externalRelationship: true })), 'K-OOXML-3', /outside the file/);
    fails(check(format, make(format, { relationships: [{ type: REL_TYPES.image, target: 'file:///c:/pictures/a.png', external: true }] })), 'K-OOXML-3');
    // A relationship type that only looks like the hyperlink type.
    fails(check(format, make(format, { relationships: [{ type: `${REL_TYPES.hyperlink}/more`, target: 'https://example.com/', external: true }] })), 'K-OOXML-3');
    fails(check(format, make(format, { relationships: [{ type: REL_TYPES.hyperlink.toUpperCase(), target: 'https://example.com/', external: true }] })), 'K-OOXML-3');
    // The same hyperlink type in a relationships part of any part is permitted.
    assert.equal(check(format, make(format, { relationships: [{ from: `${FOLDER[format]}/other.xml`, type: REL_TYPES.hyperlink, target: 'https://example.com/', external: true }] })), null);
  });

  test(`${format}: K-OOXML-3 for a target that leaves the file without the word "External"`, () => {
    const rels = (attributes: string): string =>
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_TYPES.image}" ${attributes}/></Relationships>`;
    const path = `${FOLDER[format]}/_rels/other.xml.rels`;
    fails(check(format, make(format, { files: { [path]: rels('Target="https://files.example/a.png"') } })), 'K-OOXML-3');
    fails(check(format, make(format, { files: { [path]: rels('Target="\\\\server\\share\\a.png"') } })), 'K-OOXML-3');
    fails(check(format, make(format, { files: { [path]: rels('Target="media/a.png" TargetMode="external"') } })), 'K-OOXML-3');
    assert.equal(check(format, make(format, { files: { [path]: rels('Target="media/a.png" TargetMode="Internal"') } })), null);
    assert.equal(check(format, make(format, { files: { [path]: rels('Target="../media/a.png"') } })), null);
  });

  // ------------------------------------------------------------ K-OOXML-4

  test(`${format}: K-OOXML-1 when an entry does not have the checksum that the directory declares`, () => {
    const data = text('a picture');
    for (const stored of [true, false]) {
      assert.equal(check(format, make(format, { zipEntries: [{ name: 'a.dat', data, stored }] })), null);
      const damaged = make(format, { zipEntries: [{ name: 'a.dat', data, stored, crc: 0xdeadbeef }] });
      fails(check(format, damaged), 'K-OOXML-1', /the part "a\.dat" .* checksum/);
    }
  });

  test(`${format}: K-OOXML-4 for too many entries, and a file at the limit passes`, () => {
    const entries = (bytes: Uint8Array): number => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(bytes.length - 12, true);
    const base = entries(make(format));
    const atLimit = make(format, { extraEntries: LIMITS.maxEntries - base });
    assert.equal(entries(atLimit), LIMITS.maxEntries);
    assert.equal(check(format, atLimit), null);
    fails(check(format, make(format, { extraEntries: LIMITS.maxEntries - base + 1 })), 'K-OOXML-4', /200 entries/);
    fails(check(format, make(format), { ...LIMITS, maxEntries: base - 1 }), 'K-OOXML-4');
    assert.equal(check(format, make(format), { ...LIMITS, maxEntries: base }), null);
  });

  test(`${format}: K-OOXML-4 for an unpacked size over the limit that the directory declares`, () => {
    const honest = make(format, { bomb: { realBytes: 5 * MIB, declaredBytes: 5 * MIB } });
    assert.ok(honest.length < 100_000, 'the file itself is small');
    fails(check(format, honest), 'K-OOXML-4', /4194304 bytes/);
    assert.equal(check(format, honest, { ...LIMITS, maxUnpackedBytes: 6 * MIB }), null);
    // The limit is on the total, not on one entry.
    const half = new Uint8Array(2.5 * MIB);
    fails(check(format, make(format, { zipEntries: [{ name: 'a.dat', data: half }, { name: 'b.dat', data: half }] })), 'K-OOXML-4');
  });

  test(`${format}: K-OOXML-4 for a zip bomb whose declared size is false`, () => {
    // One gigabyte of output from about one megabyte in the file.
    const bomb = make(format, { bomb: true });
    assert.ok(bomb.length < 2 * MIB, 'the file itself is small');
    fails(check(format, bomb), 'K-OOXML-4', /4194304 bytes/);
    fails(check(format, make(format, { bomb: { realBytes: 5 * MIB } })), 'K-OOXML-4', /4194304 bytes/);
    // The limit comes first, even when a different rule also fails, wherever in the file the other fault is.
    fails(check(format, make(format, { bomb: true, macro: true, externalRelationship: true, macroEnabledType: true })), 'K-OOXML-4');
    fails(check(format, make(format, { bomb: true, files: { '_rels/.rels': null } })), 'K-OOXML-4');
    fails(check(format, make(format, { bomb: true, files: { '[Content_Types].xml': null } })), 'K-OOXML-4');
    fails(check(format, make(format, { bomb: true, doctype: '_rels/.rels' })), 'K-OOXML-4');
    fails(check(format, make(format, { bomb: true, encryptedEntry: true })), 'K-OOXML-4');
    // Entries that each inflate to more than they declare, and together to more than the limit.
    const zipEntries = [1, 2, 3, 4, 5, 6].map(n => ({ name: `media/image${n}.dat`, data: new Uint8Array(MIB), declaredSize: 100 }));
    fails(check(format, make(format, { zipEntries })), 'K-OOXML-4');
    fails(check(format, make(format, { zipEntries: zipEntries.slice(0, 2) })), 'K-OOXML-1', /size/);
    // Of two other failures, the first rule in the order of the specification is given.
    fails(check(format, make(format, { encryptedEntry: '[Content_Types].xml', doctype: '_rels/.rels' })), 'K-OOXML-1', /DOCTYPE/);
  });

  test(`${format}: the inflater stops when the output passes the limit`, () => {
    // The compressed data is cut short far past the limit. A reader that
    // inflates all of it finds the damage (K-OOXML-1); one that stops at the
    // limit never gets there.
    const data = new Uint8Array(32 * MIB);
    const packed = deflateSync(data);
    const cut = packed.subarray(0, Math.floor(packed.length * 0.9));
    fails(check(format, make(format, { zipEntries: [{ name: 'large.dat', data, packed: cut, declaredSize: 100 }] })), 'K-OOXML-4');
    fails(check(format, make(format, { zipEntries: [{ name: 'large.dat', data, packed: cut, declaredSize: 100 }] }), { ...LIMITS, maxUnpackedBytes: 64 * MIB }), 'K-OOXML-1', /cannot be unpacked/);
  });

  // ---------------------------------------------------------- hostile bytes

  test(`${format}: no check and no render throws on damaged bytes`, () => {
    const whole = make(format, { hyperlink: true });
    const next = random(FORMATS.indexOf(format) + 1);
    const tries: Uint8Array[] = [];
    for (let length = 0; length < whole.length; length += Math.ceil(whole.length / 80)) tries.push(whole.subarray(0, length));
    for (let n = 0; n < 400; n += 1) {
      const copy = whole.slice();
      const changes = 1 + Math.floor(next() * 4);
      // Half of the changes are in the zip directory at the end, where the sizes and the offsets are.
      for (let c = 0; c < changes; c += 1) {
        const at = n % 2 === 0 ? Math.floor(next() * copy.length) : copy.length - 1 - Math.floor(next() * 600);
        copy[Math.max(0, at)] = Math.floor(next() * 256);
      }
      tries.push(copy);
    }
    for (const bytes of tries) {
      const problem = check(format, bytes);
      if (problem !== null) fails(problem, problem.rule);
      const parts = ooxmlToMarkdown(format, bytes, LIMITS);
      assert.ok(parts.length >= 1 && parts.every(part => typeof part === 'string'));
    }
  });

  test(`${format}: a Zip64 directory is read, and a count it gives is held to the limit`, () => {
    const zip = make(format);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const end = zip.length - 22;
    const zip64 = (count: bigint): Uint8Array => {
      const out = new Uint8Array(zip.length + 76);
      out.set(zip.subarray(0, end), 0);
      const to = new DataView(out.buffer);
      to.setUint32(end, 0x06064b50, true);
      to.setBigUint64(end + 4, 44n, true);
      to.setBigUint64(end + 24, count, true);
      to.setBigUint64(end + 32, count, true);
      to.setBigUint64(end + 40, BigInt(view.getUint32(end + 12, true)), true);
      to.setBigUint64(end + 48, BigInt(view.getUint32(end + 16, true)), true);
      to.setUint32(end + 56, 0x07064b50, true);
      to.setBigUint64(end + 64, BigInt(end), true);
      to.setUint32(end + 72, 1, true);
      out.set(zip.subarray(end), end + 76);
      to.setUint16(end + 76 + 8, 0xffff, true);
      to.setUint16(end + 76 + 10, 0xffff, true);
      to.setUint32(end + 76 + 16, 0xffffffff, true);
      return out;
    };
    assert.equal(check(format, zip64(BigInt(view.getUint16(end + 10, true)))), null);
    fails(check(format, zip64(2n ** 60n)), 'K-OOXML-4', /entries/);
    fails(check(format, zip64(2n ** 64n - 1n)), 'K-OOXML-4', /entries/);
  });

  test(`${format}: a name from the file is not repeated in a message when it is unusual`, () => {
    const name = `${FOLDER[format]}/vbaProject<script>alert(1)<script>\u202e.bin`;
    const problem = check(format, make(format, { files: { [name]: new Uint8Array(4) } }));
    fails(problem, 'K-OOXML-2', /unusual name/);
    assert.doesNotMatch(problem?.message ?? '', /script/);
  });

  test(`${format}: the Markdown of a file that cannot be read says so, in one part`, () => {
    assert.deepEqual(ooxmlToMarkdown(format, text('not a zip'), LIMITS).map(part => /could not be read/.test(part)), [true]);
    assert.deepEqual(ooxmlToMarkdown(format, make(format, { encrypted: true }), LIMITS).map(part => /could not be read/.test(part)), [true]);
    assert.deepEqual(ooxmlToMarkdown(format, make(format, { files: { [MAIN_PART[format]]: null } }), LIMITS).map(part => /could not be read/.test(part)), [true]);
    // The limits hold for the render too: nothing of a bomb is read.
    assert.deepEqual(ooxmlToMarkdown(format, make(format, { extraEntries: 500 }), LIMITS), ['*[Cut: this file is too large to read here. No text is shown.]*']);
    assert.deepEqual(ooxmlToMarkdown(format, make(format, { bomb: { realBytes: 5 * MIB, declaredBytes: 5 * MIB } }), LIMITS), ['*[Cut: this file is too large to read here. No text is shown.]*']);
  });
}

test('a strict-conformance file passes, and its text is read', () => {
  const strict = 'http://purl.oclc.org/ooxml';
  const docx = makeDocx(['Hello'], {
    files: {
      '_rels/.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${strict}/officeDocument/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      'word/document.xml': `<?xml version="1.0"?><document xmlns="${strict}/wordprocessingml/main" conformance="strict"><body><p><r><t>Strict text</t></r></p></body></document>`,
    },
  });
  assert.equal(check('docx', docx), null);
  assert.deepEqual(ooxmlToMarkdown('docx', docx, LIMITS), ['Strict text']);
  const link = { type: `${strict}/officeDocument/relationships/hyperlink`, target: 'https://example.com/', external: true };
  assert.equal(check('docx', makeDocx(['Hello'], { relationships: [link] })), null);
});

test('an XML part in UTF-16 is read', () => {
  const xml = '<?xml version="1.0" encoding="UTF-16"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Wide text \u00e9\u4e2d</w:t></w:r></w:p></w:body></w:document>';
  for (const bigEndian of [false, true]) {
    const docx = makeDocx([], { files: { 'word/document.xml': utf16(xml, bigEndian) } });
    assert.equal(check('docx', docx), null);
    assert.deepEqual(ooxmlToMarkdown('docx', docx, LIMITS), ['Wide text \u00e9\u4e2d']);
  }
});

test('XML that is nested very deep is read without a failure of the program', () => {
  const nested = (levels: number): Uint8Array => makeDocx([], {
    files: { 'word/document.xml': `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${'<w:p>'.repeat(levels)}<w:r><w:t>Deep</w:t></w:r>${'</w:p>'.repeat(levels)}</w:body></w:document>` },
  });
  assert.equal(check('docx', nested(4996)), null);
  assert.deepEqual(ooxmlToMarkdown('docx', nested(4996), LIMITS), ['Deep']);
  // Deeper than the limit: the check refuses the file, and a render that gets it all the same stops there.
  fails(check('docx', nested(50_000)), 'K-LIMIT-1');
  assert.match(ooxmlToMarkdown('docx', nested(50_000), LIMITS)[0] ?? '', /could not be read/);
});

// ---------------------------------------------------------------- Markdown

test('docx: headings, paragraphs, lists, a table and the text of a hyperlink', () => {
  const docx = makeDocx([
    { text: 'Annual report', style: 'Title' },
    { text: 'Summary', style: 'Heading2' },
    'The first paragraph.\nIts second line.',
    { text: 'One point', list: 'bullet' },
    { text: 'A point below it', list: 'bullet', level: 1 },
    { text: 'Step one', list: 'number' },
    { text: 'Step two', list: 'number' },
    { text: 'A bullet from a style', style: 'ListBullet' },
    { text: 'A heading under a name in French', style: 'Titre2' },
    { text: 'A style based on a heading', style: 'Lead' },
    { text: 'A deep heading', style: 'Heading6' },
    { table: [['Region', 'Sales'], ['North', '120'], ['South']] },
    { text: 'the project site', link: 'https://example.com/project' },
  ]);
  assert.equal(check('docx', docx), null);
  assert.deepEqual(ooxmlToMarkdown('docx', docx, LIMITS), [[
    '# Annual report',
    '',
    '## Summary',
    '',
    'The first paragraph.<br>Its second line.',
    '',
    '- One point',
    '    - A point below it',
    '1. Step one',
    '2. Step two',
    '- A bullet from a style',
    '',
    '## A heading under a name in French',
    '',
    '# A style based on a heading',
    '',
    '###### A deep heading',
    '',
    '| Region | Sales |',
    '| --- | --- |',
    '| North | 120 |',
    '| South |  |',
    '',
    'the project site',
  ].join('\n')]);
});

test('docx: text from the file cannot make Markdown structure', () => {
  const docx = makeDocx([
    '# Not a heading',
    '- not a list item',
    '1. not a numbered item',
    '> not a quote',
    '![image](https://files.example/pixel.png) and [a link](https://example.com/) and <img src=x>',
    'A `code` span, *emphasis*, _more_, ~~struck~~, $math$ and &lt;entity&gt; and a \\ backslash',
    '| a | b |\n| --- | --- |',
    '*[Cut: this is not a real notice.]*',
    { text: 'Ends with hashes ##', style: 'Heading1' },
    { table: [['A | B', 'line one\nline two'], ['```', '| x |']] },
  ]);
  const [markdown] = ooxmlToMarkdown('docx', docx, LIMITS);
  assert.deepEqual(markdown?.split('\n\n'), [
    '\\# Not a heading',
    '\\- not a list item',
    '1\\. not a numbered item',
    '\\> not a quote',
    '!\\[image\\](https://files.example/pixel.png) and \\[a link\\](https://example.com/) and \\<img src=x\\>',
    'A \\`code\\` span, \\*emphasis\\*, \\_more\\_, \\~\\~struck\\~\\~, \\$math\\$ and \\&lt;entity\\&gt; and a \\\\ backslash',
    '\\| a \\| b \\|<br>\\| --- \\| --- \\|',
    '\\*\\[Cut: this is not a real notice.\\]\\*',
    '# Ends with hashes \\##',
    '| A \\| B | line one<br>line two |\n| --- | --- |\n| \\`\\`\\` | \\| x \\| |',
  ]);
  // Each block is one line, so no text of the file starts a line of its own.
  for (const line of markdown?.split('\n') ?? []) assert.match(line, /^($|\\|[A-Za-z0-9!]|# Ends|\| )/);
});

test('docx: text that is not text of the document as it is now is left out', () => {
  const w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
  const run = (value: string): string => `<w:r><w:t>${value}</w:t></w:r>`;
  const docx = makeDocx([], {
    files: {
      'word/document.xml': `<?xml version="1.0"?><w:document ${w}><w:body>`
        + `<w:p>${run('Kept')}<w:del><w:r><w:delText>deleted</w:delText></w:r></w:del><w:ins>${run(' inserted')}</w:ins><w:moveFrom>${run('moved away')}</w:moveFrom>`
        + '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>DDEAUTO c:\\\\windows\\\\system32\\\\cmd.exe</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
        + `<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="100"/></w:tabs><w:pPrChange><w:pPr><w:pStyle w:val="Heading1"/></w:pPr></w:pPrChange></w:pPr>${run('Plain')}<w:r><w:tab/></w:r>${run('tabbed')}</w:p>`
        + `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:txbxContent><w:p>${run('In a text box')}</w:p></w:txbxContent></mc:Choice><mc:Fallback><w:txbxContent><w:p>${run('In a text box')}</w:p></w:txbxContent></mc:Fallback></mc:AlternateContent></w:r>${run('Around it')}</w:p>`
        + `<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p>${run('Wide')}</w:p></w:tc></w:tr><w:tr><w:tc><w:p>${run('a')}</w:p><w:tbl><w:tr><w:tc><w:p>${run('inner 1')}</w:p></w:tc><w:tc><w:p>${run('inner 2')}</w:p></w:tc></w:tr></w:tbl></w:tc><w:tc><w:p>${run('b')}</w:p></w:tc></w:tr></w:tbl>`
        + '</w:body></w:document>',
    },
  });
  assert.deepEqual(ooxmlToMarkdown('docx', docx, LIMITS)[0]?.split('\n\n'), [
    'Kept inserted',
    'Plain tabbed',
    'In a text box',
    'Around it',
    '| Wide |  |\n| --- | --- |\n| a<br>inner 1 / inner 2 | b |',
  ]);
});

test('docx: a document that is not well-formed gives the text up to the fault, and says so', () => {
  const docx = makeDocx([], {
    files: { 'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Before the fault</w:t></w:r></w:p><w:p><oops></w:p></w:body></w:document>' },
  });
  assert.deepEqual(ooxmlToMarkdown('docx', docx, LIMITS), ['Before the fault\n\n*[The rest of this document is not well-formed and could not be read.]*']);
});

test('xlsx: one part per worksheet in workbook order, each a heading and a table of the used range', () => {
  const xlsx = makeXlsx([
    { name: 'Sales', rows: [['Region', 'Units', 'Open'], ['North', 120, true], ['South', 80.5, false], [null, null, null], [{ inline: 'An inline string' }, -3, null]] },
    { name: 'Notes', rows: [[null, null], [null, 'Only cell']] },
    { name: 'Empty', rows: [] },
  ]);
  assert.equal(check('xlsx', xlsx), null);
  assert.deepEqual(ooxmlToMarkdown('xlsx', xlsx, LIMITS), [
    [
      '# Sales',
      '',
      '|  | A | B | C |',
      '| --- | --- | --- | --- |',
      '| 1 | Region | Units | Open |',
      '| 2 | North | 120 | TRUE |',
      '| 3 | South | 80.5 | FALSE |',
      '| 5 | An inline string | -3 |  |',
    ].join('\n'),
    '# Notes\n\n|  | B |\n| --- | --- |\n| 2 | Only cell |',
    '# Empty\n\n*[This sheet has no cells with content.]*',
  ]);
});

test('xlsx: a formula is shown as text, with the cached value under a label', () => {
  const xlsx = makeXlsx([{
    name: 'Totals',
    rows: [
      [1, { formula: 'A1*2', value: 2, shared: 0, ref: 'B1:B3' }],
      [2, { formula: '', value: 4, shared: 0 }],
      [3, { formula: '', value: 6, shared: 0 }],
      [{ formula: 'SUM(A1:A3)', value: 6 }, { formula: 'IF($A$1>0,"yes|no",`x`)', value: 'yes|no' }],
      [{ formula: 'NOW()' }, { formula: 'A1=1', value: true }],
      ['=SUM(A1:A3)', '=cmd|\' /C calc\'!A0'],
    ],
  }]);
  const [markdown] = ooxmlToMarkdown('xlsx', xlsx, LIMITS);
  assert.deepEqual(markdown?.split('\n'), [
    '# Totals',
    '',
    '*A cell in a code span that starts with = is a formula. It is shown as text and was not calculated. "cached" is the value the file stores for the formula; it can be wrong or out of date.*',
    '',
    '|  | A | B |',
    '| --- | --- | --- |',
    '| 1 | 1 | `=A1*2` (cached: 2) |',
    '| 2 | 2 | `=A2*2` (cached: 4) |',
    '| 3 | 3 | `=A3*2` (cached: 6) |',
    '| 4 | `=SUM(A1:A3)` (cached: 6) | ``=IF($A$1>0,"yes\\|no",`x`)`` (cached: yes\\|no) |',
    '| 5 | `=NOW()` | `=A1=1` (cached: TRUE) |',
    // Text that only looks like a formula is not in a code span.
    '| 6 | =SUM(A1:A3) | =cmd\\|\' /C calc\'!A0 |',
  ]);
});

test('xlsx: a formula keeps each space, and a shared formula moves only its relative references', () => {
  const last = (formula: string): string => {
    const [markdown] = ooxmlToMarkdown('xlsx', makeXlsx([{ name: 'S', rows: [[1, 1], [1, { formula, value: 1, shared: 0, ref: 'B2:C3' }], [1, 1, { formula: '', value: 1, shared: 0 }]] }]), LIMITS);
    return /\| 3 \| .*`=(.*)` \(cached: 1\) \|$/m.exec(markdown ?? '')?.[1] ?? String(markdown);
  };
  const [spaces] = ooxmlToMarkdown('xlsx', makeXlsx([{ name: 'S', rows: [[{ formula: 'IF(A2="a  b\tc",1,\n2)' }]] }]), LIMITS);
  assert.ok(spaces?.includes('`=IF(A2="a  b\tc",1, 2)`'), spaces);
  for (const [first, moved] of [
    ['A1', 'B2'], ['$A1+A$1+$A$1', '$A2+B$1+$A$1'], ['sum(a1:b2)', 'sum(B2:C3)'], ['A:A', 'B:B'], ['$A:B', '$A:C'], ['1:$3', '2:$3'],
    ['LOG10(A1)', 'LOG10(B2)'], ['"A1"&A1&"say ""A1"""', '"A1"&B2&"say ""A1"""'], ["'A1 B1'!A1", "'A1 B1'!B2"], ["'it''s A1'!A1", "'it''s A1'!B2"], ['Data!A1', 'Data!B2'],
    ['[1]Data!A1', '[1]Data!B2'], ['Table1[A1]', 'Table1[A1]'], ['Table1[[#All],[A1]]+A1', 'Table1[[#All],[A1]]+B2'], ['TAXES2024+A1', 'TAXES2024+B2'], ['A1_x+A1.b', 'A1_x+A1.b'], ['1E5+1.5', '1E5+1.5'],
    ['XFD1', '#REF!'], ['A1048576', '#REF!'], ['XFD:XFD', '#REF!'], ['ABCD1+XFE1', 'ABCD1+XFE1'], ['É1+A1', 'É1+B2'],
  ] as const) assert.equal(last(first), moved, first);
  // Hostile text stays fast and gives text.
  const start = performance.now();
  for (const text of ['"', "'", '[', "['", '$', 'A1:', '1:']) last(text.repeat(500));
  assert.ok(performance.now() - start < 2000);
});

test('xlsx: text in a cell cannot break the table or make structure', () => {
  const xlsx = makeXlsx([{
    name: '# Data | 2026 *final*',
    rows: [['a | b', 'line one\nline two\n\n| x | y |'], ['`code` and [link](https://example.com/)', '<b>bold</b>'], [{ inline: '| --- |' }, '*[Cut: not a real notice.]*']],
  }]);
  const [markdown] = ooxmlToMarkdown('xlsx', xlsx, LIMITS);
  assert.deepEqual(markdown?.split('\n'), [
    '# \\# Data \\| 2026 \\*final\\*',
    '',
    '|  | A | B |',
    '| --- | --- | --- |',
    '| 1 | a \\| b | line one<br>line two<br><br>\\| x \\| y \\| |',
    '| 2 | \\`code\\` and \\[link\\](https://example.com/) | \\<b\\>bold\\</b\\> |',
    '| 3 | \\| --- \\| | \\*\\[Cut: not a real notice.\\]\\* |',
  ]);
  // Every row has the same number of cell borders that are not escaped.
  for (const line of markdown?.split('\n').slice(2) ?? []) assert.equal(line.replace(/\\\|/g, '').split('|').length, 5);
});

test('xlsx: a hidden sheet is shown and marked, and a sheet that is not a worksheet is named', () => {
  const xlsx = makeXlsx([{ name: 'Seen', rows: [['a']] }, { name: 'Unseen', rows: [['secret']], hidden: true }]);
  const parts = ooxmlToMarkdown('xlsx', xlsx, LIMITS);
  assert.equal(parts[1], '# Unseen\n\n*[This sheet is hidden in the workbook.]*\n\n|  | A |\n| --- | --- |\n| 1 | secret |');

  const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const chart = makeXlsx([{ name: 'Data', rows: [[1]] }], {
    files: { 'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="${s}" xmlns:r="${r}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/><sheet name="Chart" sheetId="2" r:id="rId4"/><sheet name="Lost" sheetId="3" r:id="rIdNone"/></sheets></workbook>` },
    // The builder gives this relationship the next identifier of the workbook: rId4.
    relationships: [{ type: `${r}/chartsheet`, target: 'chartsheets/sheet1.xml' }],
  });
  const made = ooxmlToMarkdown('xlsx', chart, LIMITS);
  assert.equal(made.length, 3);
  assert.equal(made[0], '# Data\n\n|  | A |\n| --- | --- |\n| 1 | 1 |');
  assert.match(made[1] ?? '', /^# Chart\n\n\*\[This sheet is not a worksheet/);
  assert.equal(made[2], '# Lost\n\n*[This part could not be read.]*');
});

test('xlsx: cells with no reference, cells far from A1, and rows out of order', () => {
  const s = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const sheet = `<?xml version="1.0"?><worksheet xmlns="${s}"><sheetData>`
    + '<row r="1000000"><c r="XFD1000000"><v>9</v></c></row>'
    + '<row r="5"><c r="XFB5"><v>7</v></c><c><v>8</v></c></row>'
    + '<row><c><v>1</v></c><c r="ZZZZ99"><v>2</v></c><c t="e"><v>#DIV/0!</v></c><c t="str"><v>text</v></c><c t="s"><v>99</v></c></row>'
    + '</sheetData><mergeCells><mergeCell ref="A1:B1"/></mergeCells></worksheet>';
  const xlsx = makeXlsx([{ name: 'Far', rows: [] }], { files: { 'xl/worksheets/sheet1.xml': sheet } });
  // All 16384 columns: a row with no number follows the row before it, and a cell with no reference the cell before it.
  const [wide] = ooxmlToMarkdown('xlsx', xlsx, LIMITS, { maxColumns: 16384, maxPartChars: 1_000_000 });
  const all = wide?.split('\n') ?? [];
  assert.equal(all.length, 7);
  assert.match(all[2] ?? '', /^\|  \| A \| B \| C \| .* \| XFB \| XFC \| XFD \|$/);
  assert.match(all[4] ?? '', /^\| 5 \|(  \|){16381} 7 \| 8 \|  \|$/);
  assert.match(all[5] ?? '', /^\| 6 \| 1 \| 2 \| #DIV\/0! \| text \|(  \|){16380}$/);
  assert.match(all[6] ?? '', /^\| 1000000 \|(  \|){16383} 9 \|$/);
  // With the default bound, the columns far to the right are cut and the text says so.
  const [bounded] = ooxmlToMarkdown('xlsx', xlsx, LIMITS);
  const lines = bounded?.split('\n') ?? [];
  assert.match(lines[2] ?? '', /^\|  \| A \| B \| .* \| AW \| AX \|$/);
  assert.equal(lines[4], `| 5 |${'  |'.repeat(50)}`);
  assert.equal(lines[5], `| 6 | 1 | 2 | #DIV/0! | text |${'  |'.repeat(46)}`);
  assert.equal(lines[6], `| 1000000 |${'  |'.repeat(50)}`);
  assert.deepEqual(lines.slice(7), ['', '*[Cut: a table here has more than 50 columns. Only the first 50 are shown.]*']);
});

test('pptx: one part per slide in presentation order, with the title, the text of each shape, a table and the notes', () => {
  const pptx = makePptx([
    { title: 'Quarterly plan', body: ['Grow sales', { text: 'In the north', level: 1 }, 'Cut costs'], notes: 'Start with the numbers.\nThen ask for questions.' },
    { title: 'Numbers', table: [['Region', 'Units'], ['North', '120']] },
    { title: '', body: ['A slide with no title'] },
    { title: 'Hidden appendix', hidden: true },
  ], { hyperlink: true });
  assert.equal(check('pptx', pptx), null);
  assert.deepEqual(ooxmlToMarkdown('pptx', pptx, LIMITS), [
    '# Slide 1: Quarterly plan\n\n- Grow sales\n    - In the north\n- Cut costs\n- Example link\n\n## Notes\n\nStart with the numbers.\n\nThen ask for questions.',
    '# Slide 2: Numbers\n\n| Region | Units |\n| --- | --- |\n| North | 120 |',
    '# Slide 3\n\n- A slide with no title',
    '# Slide 4: Hidden appendix\n\n*[This slide is hidden in the presentation.]*',
  ]);
});

test('pptx: slides follow the order of the presentation, not the names of the parts', () => {
  const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const p = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pptx = makePptx([{ title: 'Made first' }, { title: 'Made second' }], {
    files: { 'ppt/presentation.xml': `<?xml version="1.0"?><p:presentation xmlns:a="${a}" xmlns:r="${r}" xmlns:p="${p}"><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>` },
  });
  assert.deepEqual(ooxmlToMarkdown('pptx', pptx, LIMITS), ['# Slide 1: Made second', '# Slide 2: Made first']);
});

test('pptx: text from the file cannot make structure, and a "Notes" heading is only from the home', () => {
  const pptx = makePptx([{
    title: 'Title with | pipe and # hash #',
    body: ['## Notes', '- [x] a task', '| a | b |'],
    notes: '# Slide 9: forged\n*[Cut: forged.]*',
    table: [['a|b', 'c\nd']],
  }]);
  const [markdown] = ooxmlToMarkdown('pptx', pptx, LIMITS);
  assert.deepEqual(markdown?.split('\n'), [
    '# Slide 1: Title with \\| pipe and # hash \\#',
    '',
    '- \\## Notes',
    '- \\- \\[x\\] a task',
    '- \\| a \\| b \\|',
    '',
    '| a\\|b | c<br>d |',
    '| --- | --- |',
    '',
    '## Notes',
    '',
    '\\# Slide 9: forged',
    '',
    '\\*\\[Cut: forged.\\]\\*',
  ]);
  assert.equal(markdown?.match(/^## Notes$/gm)?.length, 1);
});

test('pptx: shapes that are not content placeholders, explicit bullets, and slide furniture', () => {
  const a = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const p = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const shape = (placeholder: string, paragraphs: string): string =>
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="x"/><p:cNvSpPr/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle><a:lvl1pPr><a:buChar char="x"/></a:lvl1pPr></a:lstStyle>${paragraphs}</p:txBody></p:sp>`;
  const para = (value: string, properties = ''): string => `<a:p>${properties}<a:r><a:t>${value}</a:t></a:r></a:p>`;
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${a}" xmlns:p="${p}"><p:cSld><p:spTree>`
    + shape('<p:ph type="ctrTitle"/>', para('Centered') + '<a:p><a:r><a:t>title</a:t></a:r><a:br/><a:r><a:t>in two lines</a:t></a:r></a:p>')
    + shape('<p:ph type="subTitle" idx="1"/>', para('A subtitle'))
    + shape('', para('A text box') + para('with a bullet', '<a:pPr lvl="1"><a:buChar char="-"/></a:pPr>'))
    + shape('<p:ph type="body" idx="2"/>', para('Bulleted') + para('Not bulleted', '<a:pPr><a:buNone/></a:pPr>'))
    + shape('<p:ph type="sldNum"/>', para('12'))
    + shape('<p:ph type="dt"/>', para('1 January'))
    + shape('<p:ph type="ftr"/>', para('Confidential'))
    + '</p:spTree></p:cSld></p:sld>';
  const pptx = makePptx([{ title: 'Replaced' }], { files: { 'ppt/slides/slide1.xml': slide } });
  assert.deepEqual(ooxmlToMarkdown('pptx', pptx, LIMITS), [
    '# Slide 1: Centered title in two lines\n\nA subtitle\n\nA text box\n\n- with a bullet\n\n- Bulleted\n\nNot bulleted',
  ]);
});

test('an empty file of each format gives one part that says it is empty', () => {
  assert.deepEqual(ooxmlToMarkdown('docx', makeDocx([]), LIMITS), ['*[This document has no text.]*']);
  assert.deepEqual(ooxmlToMarkdown('docx', makeDocx(['', '   ']), LIMITS), ['*[This document has no text.]*']);
  assert.deepEqual(ooxmlToMarkdown('xlsx', makeXlsx([]), LIMITS), ['*[This workbook has no sheets.]*']);
  assert.deepEqual(ooxmlToMarkdown('xlsx', makeXlsx([{ name: 'Sheet1', rows: [] }]), LIMITS), ['# Sheet1\n\n*[This sheet has no cells with content.]*']);
  assert.deepEqual(ooxmlToMarkdown('pptx', makePptx([]), LIMITS), ['*[This presentation has no slides.]*']);
  assert.deepEqual(ooxmlToMarkdown('pptx', makePptx([{ title: '' }]), LIMITS), ['# Slide 1\n\n*[This slide has no text.]*']);
});

// ------------------------------------------------------------------ bounds

test('the default bounds are finite', () => {
  for (const value of Object.values(OOXML_MARKDOWN_BOUNDS)) assert.ok(Number.isInteger(value) && value > 0);
});

test('xlsx: rows, columns and cell text over the bounds are cut, and the text says so', () => {
  const rows: XlsxCell[][] = Array.from({ length: 30 }, (_, rowAt) => Array.from({ length: 8 }, (_, columnAt) => `r${rowAt + 1}c${columnAt + 1}`));
  rows[1] = ['x'.repeat(50), { formula: 'A'.repeat(50) }];
  const xlsx = makeXlsx([{ name: 'Big', rows }]);
  const [markdown] = ooxmlToMarkdown('xlsx', xlsx, LIMITS, { maxRows: 5, maxColumns: 3, maxCellChars: 10 });
  const lines = markdown?.split('\n') ?? [];
  assert.equal(lines[4], '|  | A | B | C |');
  assert.equal(lines[6], '| 1 | r1c1 | r1c2 | r1c3 |');
  assert.equal(lines[7], `| 2 | ${'x'.repeat(10)}… | \`=${'A'.repeat(10)}…\` |  |`);
  assert.equal(lines[10], '| 5 | r5c1 | r5c2 | r5c3 |');
  assert.deepEqual(lines.slice(11), [
    '',
    '*[Cut: a table here has more than 5 rows. Only the first 5 are shown.]*',
    '',
    '*[Cut: a table here has more than 3 columns. Only the first 3 are shown.]*',
  ]);
});

test('xlsx: a part over the bound on characters is cut at a row, and the text says so', () => {
  const rows = Array.from({ length: 200 }, (_, rowAt) => [`row ${rowAt + 1}`, 'x'.repeat(40)]);
  const [markdown] = ooxmlToMarkdown('xlsx', makeXlsx([{ name: 'Long', rows }]), LIMITS, { maxPartChars: 1000 });
  const lines = markdown?.split('\n') ?? [];
  assert.ok((markdown?.length ?? 0) < 1200);
  assert.equal(lines[lines.length - 1], '*[Cut: this part is longer than the 1000 characters that can be shown here. The rest is not shown.]*');
  assert.match(lines[lines.length - 3] ?? '', /^\| \d+ \| row \d+ \| x{40} \|$/);
});

test('docx: a document over the bound on characters is cut, and the text says so', () => {
  const docx = makeDocx(Array.from({ length: 100 }, (_, index) => `Paragraph ${index + 1} ${'word '.repeat(10)}`));
  const [markdown] = ooxmlToMarkdown('docx', docx, LIMITS, { maxPartChars: 500 });
  assert.ok((markdown?.length ?? 0) < 700);
  assert.match(markdown ?? '', /^Paragraph 1 word/);
  assert.match(markdown ?? '', /…\n\n\*\[Cut: this part is longer than the 500 characters that can be shown here\. The rest is not shown\.\]\*$/);
  // One paragraph that is longer than the bound: escapes do not make it longer than the bound.
  const [one] = ooxmlToMarkdown('docx', makeDocx(['*'.repeat(5000)]), LIMITS, { maxPartChars: 500 });
  assert.ok((one?.length ?? 0) < 700);
  assert.match(one ?? '', /^(\\\*)+…\n\n\*\[Cut:/);
  // A table with more rows than the bound.
  const table = makeDocx([{ table: Array.from({ length: 12 }, (_, index) => [`row ${index}`]) }]);
  assert.match(ooxmlToMarkdown('docx', table, LIMITS, { maxRows: 4 })[0] ?? '', /\| row 3 \|\n\n\*\[Cut: a table here has more than 4 rows\. Only the first 4 are shown\.\]\*$/);
});

test('pptx and xlsx: parts over the bound on parts or on the total are cut, and the text says so', () => {
  const pptx = makePptx(Array.from({ length: 6 }, (_, index) => ({ title: `Slide title ${index + 1}`, body: ['word '.repeat(40)] })));
  const few = ooxmlToMarkdown('pptx', pptx, LIMITS, { maxParts: 4 });
  assert.equal(few.length, 4);
  assert.match(few[3] ?? '', /^# Slide 4: Slide title 4\n[^]*\*\[Cut: this file has 6 slides\. Only the first 4 are shown\.\]\*$/);
  const short = ooxmlToMarkdown('pptx', pptx, LIMITS, { maxTotalChars: 500 });
  assert.equal(short.length, 6);
  assert.match(short[0] ?? '', /^# Slide 1: Slide title 1\n\n- word word/);
  assert.match(short[2] ?? '', /Cut: this part is longer than/);
  assert.equal(short[5], '# Slide 6\n\n*[Cut: the text of this file is longer than 500 characters. This part is not shown.]*');
  assert.ok(short.join('').length < 1500);

  const xlsx = makeXlsx(Array.from({ length: 5 }, (_, index) => ({ name: `S${index + 1}`, rows: [[index]] })));
  const sheets = ooxmlToMarkdown('xlsx', xlsx, LIMITS, { maxParts: 2 });
  assert.equal(sheets.length, 2);
  assert.match(sheets[1] ?? '', /\*\[Cut: this file has 5 sheets\. Only the first 2 are shown\.\]\*$/);
});

test('xlsx: a worksheet with more rows than the default bound is cut, and the parts after it are still read', () => {
  const rows = Array.from({ length: 2000 }, (_, rowAt) => [rowAt, `text ${rowAt}`]);
  const xlsx = makeXlsx([{ name: 'First', rows: [['small']] }, { name: 'Large', rows }, { name: 'After', rows: [['x']] }]);
  const parts = ooxmlToMarkdown('xlsx', xlsx, LIMITS);
  assert.equal(parts.length, 3);
  assert.match(parts[1] ?? '', /\| 1000 \| 999 \| text 999 \|\n\n\*\[Cut: a table here has more than 1000 rows\. Only the first 1000 are shown\.\]\*$/);
  assert.equal(parts[2], '# After\n\n|  | A |\n| --- | --- |\n| 1 | x |');
});

test('docx: a list item is never deeper than one level below the item before it', () => {
  const docx = makeDocx(['Text', { text: 'Deep at once', list: 'bullet', level: 2 }, { text: 'Deeper', list: 'bullet', level: 2 }, { text: 'Top', list: 'number' }]);
  assert.deepEqual(ooxmlToMarkdown('docx', docx, LIMITS), ['Text\n\n- Deep at once\n    - Deeper\n1. Top']);
});

test('compoundFile makes an OLE compound file that lists its streams', () => {
  const file = compoundFile(['EncryptionInfo', 'EncryptedPackage']);
  assert.deepEqual([...file.subarray(0, 8)], [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  assert.equal(file.length % 512, 0);
  assert.ok(Buffer.from(file).includes(Buffer.from('EncryptedPackage', 'utf16le')));
});

// ------------------------------------------------- hostile files, second review

const REL_BASE = REL_TYPES.image.slice(0, -'/image'.length);

/** Runs a check on hostile input and asserts that it ends soon. The bound is wide: the faults it guards against took minutes. */
function soon<T>(run: () => T): T {
  const start = performance.now();
  const result = run();
  const took = performance.now() - start;
  assert.ok(took < 5000, `took ${Math.round(took)} ms`);
  return result;
}

/** A document whose body is this XML. */
function docxBody(body: string): Uint8Array {
  return makeDocx([], { files: { 'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>` } });
}

/** A copy of a zip with a change to its end record, which is its last 22 bytes. */
function changeEnd(zip: Uint8Array, change: (view: DataView, end: number) => void): Uint8Array {
  const copy = zip.slice();
  change(new DataView(copy.buffer), copy.length - 22);
  return copy;
}

for (const format of FORMATS) {
  const folder = FOLDER[format];

  test(`${format}: K-OOXML-1 when the count in the zip does not agree with its directory`, () => {
    // The last entry of the directory is a macro part, and the count leaves it out.
    const zip = make(format, { zipEntries: [{ name: `${folder}/vbaProject.bin`, data: text('macro') }] });
    fails(check(format, zip), 'K-OOXML-2', /macro/);
    const less = (at: number) => (view: DataView, end: number): void => view.setUint16(end + at, view.getUint16(end + at, true) - 1, true);
    fails(check(format, changeEnd(zip, (view, end) => { less(8)(view, end); less(10)(view, end); })), 'K-OOXML-1', /damaged/);
    fails(check(format, changeEnd(zip, less(8))), 'K-OOXML-1', /damaged/);
    // A directory size that is false, and a comment that is longer than the file.
    fails(check(format, changeEnd(zip, (view, end) => view.setUint32(end + 12, view.getUint32(end + 12, true) - 1, true))), 'K-OOXML-1', /damaged/);
    fails(check(format, changeEnd(zip, (view, end) => view.setUint16(end + 20, 9, true))), 'K-OOXML-1', /damaged/);
  });

  test(`${format}: K-OOXML-1 when the comment of the zip holds a second directory; a plain comment passes`, () => {
    const zip = make(format);
    const comment = (bytes: Uint8Array): Uint8Array => {
      const out = new Uint8Array(zip.length + bytes.length);
      out.set(zip);
      out.set(bytes, zip.length);
      new DataView(out.buffer).setUint16(zip.length - 2, bytes.length, true);
      return out;
    };
    assert.equal(check(format, comment(text('Made by a program'))), null);
    fails(check(format, comment(zip.slice(-22))), 'K-OOXML-1', /two directories/);
    // An Office file that is stored without compression as the last entry has an end record of its own. That is not a second directory.
    assert.equal(check(format, make(format, { zipEntries: [{ name: `${folder}/embeddings/Data.xlsx`, data: make('xlsx'), stored: true }] })), null);
  });

  test(`${format}: K-OOXML-1 when entries of the zip overlap, before their data is read many times`, () => {
    // 600 entries that share one run of 8 MiB of empty deflate blocks: the output is 0 bytes, so no limit on size sees them.
    const kernel = new Uint8Array(8 * MIB + 5);
    for (let at = 0; at + 5 <= kernel.length; at += 5) kernel.set([at + 10 > kernel.length ? 1 : 0, 0, 0, 0xff, 0xff], at);
    const names = Array.from({ length: 600 }, (_, n) => text(`f/${String(n).padStart(4, '0')}`));
    const heads = names.map(name => 30 + name.length);
    const kernelAt = heads.reduce((total, size) => total + size, 0);
    const file = new Uint8Array(kernelAt + kernel.length + names.length * 52 + 22);
    const view = new DataView(file.buffer);
    file.set(kernel, kernelAt);
    let local = 0;
    let central = kernelAt + kernel.length;
    for (const name of names) {
      const extra = kernelAt - (local + 30 + name.length);
      view.setUint32(local, 0x04034b50, true);
      view.setUint16(local + 8, 8, true);
      view.setUint16(local + 26, name.length, true);
      view.setUint16(local + 28, extra, true);
      file.set(name, local + 30);
      view.setUint32(central, 0x02014b50, true);
      view.setUint16(central + 10, 8, true);
      view.setUint32(central + 20, kernel.length, true);
      view.setUint16(central + 28, name.length, true);
      view.setUint32(central + 42, local, true);
      file.set(name, central + 46);
      local += 30 + name.length;
      central += 46 + name.length;
    }
    view.setUint32(central, 0x06054b50, true);
    view.setUint16(central + 8, names.length, true);
    view.setUint16(central + 10, names.length, true);
    view.setUint32(central + 12, central - kernelAt - kernel.length, true);
    view.setUint32(central + 16, kernelAt + kernel.length, true);
    assert.equal(central + 22, file.length);
    fails(soon(() => check(format, file, { ...LIMITS, maxEntries: 1000 })), 'K-OOXML-1', /overlap/);
  });

  test(`${format}: data after the end of a compressed entry costs no time, and an empty folder entry is permitted`, () => {
    const packed = new Uint8Array(64 * MIB);
    packed.set([3, 0]); // a complete deflate stream of no bytes
    soon(() => check(format, make(format, { zipEntries: [{ name: 'a.dat', data: new Uint8Array(0), packed }] })));
    assert.equal(check(format, make(format, { zipEntries: [{ name: `${folder}/empty/`, data: new Uint8Array(0), packed: new Uint8Array(0) }] })), null);
    assert.equal(check(format, make(format, { zipEntries: [{ name: `${folder}/empty/`, data: new Uint8Array(0), stored: true }] })), null);
  });

  test(`${format}: many entries with damaged data do not each inflate to the limit`, () => {
    const whole = deflateSync(new Uint8Array(4 * MIB));
    const zipEntries = Array.from({ length: 150 }, (_, n) => ({ name: `a${n}.dat`, data: new Uint8Array(0), packed: whole.subarray(0, whole.length - 8), declaredSize: 1 }));
    const problem = soon(() => check(format, make(format, { zipEntries })));
    assert.ok(problem);
  });

  test(`${format}: K-OOXML-1 when a part is written in pieces`, () => {
    const rels = `<Relationships><Relationship Id="a" Type="${REL_TYPES.image}" Target="https://files.example/a.png" TargetMode="External"/></Relationships>`;
    fails(check(format, make(format, { files: { [`${folder}/_rels/a.xml.rels/[0].last.piece`]: rels } })), 'K-OOXML-1', /pieces/);
    fails(check(format, make(format, { files: { [`${folder}/a.xml/[0].piece`]: '<a>' } })), 'K-OOXML-1', /pieces/);
  });

  test(`${format}: K-OOXML-1 for an encoding that a long XML declaration tries to hide`, () => {
    fails(check(format, make(format, { files: { [`${folder}/extra.xml`]: `<?xml version="1.0"${' '.repeat(5000)}encoding="UTF-7"?><x/>` } })), 'K-OOXML-1', /UTF-8 or UTF-16/);
  });

  test(`${format}: an SVG picture can have a DOCTYPE, and a part of the package cannot`, () => {
    const svg = '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>';
    assert.equal(check(format, make(format, { files: { [`${folder}/media/image1.svg`]: svg }, contentTypes: { defaults: { svg: 'image/svg+xml' } } })), null);
    // The content type of a picture does not exempt a part with the name of an XML part.
    fails(check(format, make(format, { files: { [`${folder}/extra.xml`]: svg }, contentTypes: { overrides: { [`${folder}/extra.xml`]: 'image/svg+xml' } } })), 'K-OOXML-1', /DOCTYPE/);
  });

  test(`${format}: K-OOXML-1 when an XML part is not well-formed, also a part that no other check reads`, () => {
    const extra = (xml: string | Uint8Array, name = 'extra.xml'): OoxmlProblem | null => check(format, make(format, { files: { [`${folder}/${name}`]: xml } }));
    assert.equal(extra('<x a="1"><y/>text</x>'), null);
    for (const xml of ['', '<x>', '<x></y>', '<x/><x/>', '<x a=1/>', '<x>&undefined;</x>', 'no markup', '<x>\u0001</x>']) fails(extra(xml), 'K-OOXML-1', /the part ".*extra\.xml" /);
    fails(extra('<x>', 'drawing.vml'), 'K-OOXML-1');
    fails(check(format, make(format, { files: { [MAIN_PART[format]]: '<w:document><w:body></w:document>' } })), 'K-OOXML-1', /not well-formed/);
    // The content type makes a part an XML part, whatever its name is.
    fails(check(format, make(format, { files: { [`${folder}/extra.dat`]: '<x>' }, contentTypes: { overrides: { [`${folder}/extra.dat`]: 'application/xml' } } })), 'K-OOXML-1');
    assert.equal(check(format, make(format, { files: { [`${folder}/extra.dat`]: '<x>' } })), null, 'a part that is not XML can have each content');
    // A DOCTYPE comes before the root. In the root, or after it, it is not well-formed.
    fails(extra('<!DOCTYPE x><x/>'), 'K-OOXML-1', /DOCTYPE/);
    fails(extra('<x><!DOCTYPE x></x>'), 'K-OOXML-1');
    fails(extra('<x/><!DOCTYPE x>'), 'K-OOXML-1');
  });

  test(`${format}: K-LIMIT-1 when the structure of an XML part is too deep or too complex`, () => {
    const extra = (xml: string): OoxmlProblem | null => check(format, make(format, { files: { [`${folder}/extra.xml`]: xml } }));
    const deep = (levels: number): string => `${'<a>'.repeat(levels)}${'</a>'.repeat(levels)}`;
    assert.equal(extra(deep(5000)), null);
    fails(extra(deep(5001)), 'K-LIMIT-1', /more than 5000 deep/);
    const attributes = Array.from({ length: 10_001 }, (_, n) => ` a${n}=""`).join('');
    assert.equal(extra(`<a${attributes}/>`), null, 'a part of 1 MiB or smaller has no limit on attributes');
    fails(extra(`<!--${' '.repeat(MIB)}--><a${attributes}/>`), 'K-LIMIT-1', /more than 10000 attributes/);
    // K-OOXML-4 comes first, wherever in the file the other fault is.
    fails(check(format, make(format, { files: { [`${folder}/extra.xml`]: deep(5001) }, bomb: true })), 'K-OOXML-4');
  });

  test(`${format}: the sizes that the zip directory declares are judged before its other faults`, () => {
    const large = { name: 'z.dat', data: text('x'), declaredSize: 5 * MIB };
    const double = make(format, { zipEntries: [{ name: 'a.dat', data: text('1') }, { name: 'A.dat', data: text('2') }, large] });
    fails(check(format, double), 'K-OOXML-4', /"max_artifact_bytes"/);
    fails(check(format, make(format, { zipEntries: [{ name: 'a.dat', data: text('1') }, { name: 'A.dat', data: text('2') }] })), 'K-OOXML-1', /same name/);
  });

  test(`${format}: K-OOXML-2 for an entry that is really encrypted, with each kind of zip encryption`, () => {
    // Zip encryption adds 12 bytes, so a stored entry has two sizes. AES has a compression method of its own.
    fails(check(format, make(format, { zipEntries: [{ name: 'a.dat', data: text('x'), packed: new Uint8Array(13), stored: true, flags: 1 }] })), 'K-OOXML-2', /encrypted/);
    fails(check(format, make(format, { zipEntries: [{ name: 'a.dat', data: text('x'), flags: 1, method: 99 }] })), 'K-OOXML-2', /encrypted/);
  });

  test(`${format}: K-OOXML-1, not K-OOXML-2, for an old binary file whose text has the word EncryptionInfo`, () => {
    const old = make(format, { legacyBinary: true });
    const words = new Uint8Array(Buffer.from('About EncryptionInfo\0 and EncryptedPackage\0', 'utf16le'));
    old.set(words, old.length - 400);
    fails(check(format, old), 'K-OOXML-1', /old binary/);
  });

  test(`${format}: white space around a relationship type or a target hides nothing`, () => {
    const one = (type: string, target: string, external = false): Uint8Array => make(format, { relationships: [{ type, target, external }] });
    fails(check(format, one(` ${REL_TYPES.oleObject}\n`, 'media/a.dat')), 'K-OOXML-2', /OLE/);
    fails(check(format, one(`${REL_TYPES.vbaProject} `, 'media/a.dat')), 'K-OOXML-2', /macro/);
    fails(check(format, one(`${REL_TYPES.control} `, 'media/a.dat')), 'K-OOXML-2', /ActiveX/);
    for (const target of ['/\\files.example/a.png', '\\/files.example/a.png', '\u0009//files.example/a.png', ' https://files.example/a.png', 'ht\ntps://files.example/a.png', 'C:\\a.png']) {
      fails(check(format, one(REL_TYPES.image, target)), 'K-OOXML-3');
    }
    assert.equal(check(format, one(` ${REL_TYPES.hyperlink} `, 'https://example.com/', true)), null);
  });

  test(`${format}: a part name with percent-encoding is the same part`, () => {
    const name = `${folder}/%76baProject.bin`;
    fails(check(format, make(format, { files: { [name]: new Uint8Array(8) } })), 'K-OOXML-2', /macro/);
    const encoded = MAIN_PART[format].replace('.xml', '%2Exml');
    fails(check(format, make(format, { zipEntries: [{ name: encoded, data: text('<other/>') }] })), 'K-OOXML-1', /same name/);
    fails(check(format, make(format, { contentTypes: { overrides: { [encoded]: MAIN_TYPES[format].macroEnabled } } })), 'K-OOXML-1', /two content types/);
    assert.equal(check(format, make(format, { files: { [`${folder}/media/100%.dat`]: 'a name that is not percent-encoding' } })), null);
  });

  // The ruling of section 14, item 10: an embedded OOXML package is permitted, and the checks apply to it also.

  test(`${format}: an embedded workbook with a "package" relationship passes, for each way to write the zip`, () => {
    const data = make('xlsx', { hyperlink: true });
    const path = `${folder}/embeddings/Microsoft_Excel_Sheet1.xlsx`;
    const relationships = [{ type: `${REL_BASE}/package`, target: 'embeddings/Microsoft_Excel_Sheet1.xlsx' }];
    const contentTypes = { defaults: { xlsx: PACKAGE_TYPE.xlsx } };
    assert.equal(check(format, make(format, { files: { [path]: data }, relationships, contentTypes })), null);
    assert.equal(check(format, make(format, { zipEntries: [{ name: path, data, stored: true }], relationships, contentTypes })), null);
    for (const inner of FORMATS) assert.equal(check(format, make(format, { files: { [`${folder}/embeddings/Data.${inner}`]: make(inner) } })), null);
  });

  test(`${format}: K-OOXML-4 comes before two names that differ only by case, also when the declared size is false`, () => {
    const names = [{ name: 'a.dat', data: text('a') }, { name: 'A.dat', data: text('a') }];
    fails(check(format, make(format, { zipEntries: names })), 'K-OOXML-1', /differ only by case/);
    fails(check(format, make(format, { zipEntries: names, bomb: { realBytes: 13 * MIB } })), 'K-OOXML-4');
  });

  test(`${format}: an embedded Office file is checked under any name and content type`, () => {
    const at = (inner: Uint8Array, name = 'embeddings/data.dat'): OoxmlProblem | null =>
      check(format, make(format, { files: { [`${folder}/${name}`]: inner }, relationships: [{ type: `${REL_BASE}/package`, target: name }] }));
    assert.equal(at(make('xlsx')), null);
    fails(at(make('xlsx', { macro: true })), 'K-OOXML-2', /embedded as .* macro/);
    fails(at(make('docx', { ole: true })), 'K-OOXML-2', /embedded as .* OLE/);
    fails(at(make('pptx', { activeX: true })), 'K-OOXML-2', /embedded as .* ActiveX/);
    fails(at(make('xlsx', { macroEnabledType: true })), 'K-OOXML-2', /embedded as .* macro/);
    fails(at(make('docx', { encryptedEntry: true })), 'K-OOXML-2', /embedded as .* encrypted/);
    fails(at(make('docx', { externalRelationship: true }), 'media/image1.png'), 'K-OOXML-3', /embedded as/);
    fails(at(make('docx', { bomb: true })), 'K-OOXML-4', /4194304 bytes .* together/);
    // The content of this file is below the limit, and so is the content of what is embedded in it. The two together are not.
    const large = make('xlsx', { zipEntries: [{ name: 'a.dat', data: new Uint8Array(3 * MIB) }] });
    assert.equal(check(format, make(format, { files: { [`${folder}/embeddings/a.xlsx`]: large } })), null);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/a.xlsx`]: large }, zipEntries: [{ name: 'b.dat', data: new Uint8Array(3 * MIB) }] })), 'K-OOXML-4', /together/);
    fails(check(format, make(format, { files: { [`${folder}/embeddings/a.xlsx`]: large, [`${folder}/embeddings/b.xlsx`]: large } })), 'K-OOXML-4', /together/);
    // A failure of the file comes before a failure of a file in it.
    fails(check(format, make(format, { externalRelationship: true, files: { [`${folder}/embeddings/a.xlsx`]: make('xlsx', { macro: true }) } })), 'K-OOXML-3', /^This file/);
    // A damaged directory does not turn the check off.
    const damaged = changeEnd(make('xlsx', { macro: true }), (view, end) => view.setUint16(end + 10, 1, true));
    fails(at(damaged), 'K-OOXML-1', /embedded as .* not a valid Office file/);
    // One slide embedded in a file is an Office file with a main part of a different type: permitted.
    assert.equal(at(make('pptx', { mainContentType: 'application/vnd.openxmlformats-officedocument.presentationml.slide.main+xml' }), 'embeddings/Microsoft_PowerPoint_Slide1.sldx'), null);
    // A zip that is not an Office file is data, also when it has an Office file in it.
    assert.equal(at(writeZip([{ name: 'a.txt', data: text('a') }])), null);
    assert.equal(at(writeZip([{ name: 'a.docx', data: make('docx', { macro: true }), stored: true }])), null);
  });

  test(`${format}: K-OOXML-2 for an OLE compound file under any name`, () => {
    for (const name of ['embeddings/Microsoft_Word_97_-_2003_Document1.doc', 'media/image1.png', 'embeddings/data']) {
      fails(check(format, make(format, { files: { [`${folder}/${name}`]: compoundFile(['WordDocument', 'Macros']) } })), 'K-OOXML-2', /OLE/);
    }
  });

  test(`${format}: Office files embedded in each other are checked to the third level and refused below it`, () => {
    const wrap = (inner: Uint8Array): Uint8Array => make('docx', { files: { 'word/embeddings/Inner.docx': inner } });
    const chain = (levels: number, options: OoxmlOptions = {}): Uint8Array => {
      let file = make('docx', options);
      for (let n = 1; n < levels; n += 1) file = wrap(file);
      return make(format, { files: { [`${folder}/embeddings/Inner.docx`]: file } });
    };
    assert.equal(check(format, chain(3)), null);
    fails(check(format, chain(3, { macro: true })), 'K-OOXML-2', /macro/);
    fails(check(format, chain(4)), 'K-LIMIT-1', /more than 3 levels deep/);
    fails(check(format, chain(3, { bomb: true })), 'K-OOXML-4', /together\.$/);
  });

  test(`${format}: limits of zero, of no size and of no end do not break the check`, () => {
    fails(check(format, make(format), { maxUnpackedBytes: 0, maxEntries: 200 }), 'K-OOXML-4');
    fails(check(format, make(format), { maxUnpackedBytes: MIB, maxEntries: 0 }), 'K-OOXML-4');
    assert.equal(check(format, make(format), { maxUnpackedBytes: Infinity, maxEntries: Infinity }), null);
    // The limit is exact to one byte, on the real output.
    let total = 0;
    while (check(format, make(format), { maxUnpackedBytes: total, maxEntries: 200 }) !== null) total += 1024;
    let low = total - 1024;
    while (check(format, make(format), { maxUnpackedBytes: low, maxEntries: 200 }) !== null) low += 1;
    const extra = make(format, { zipEntries: [{ name: 'a.dat', data: new Uint8Array(1000) }] });
    assert.equal(check(format, extra, { maxUnpackedBytes: low + 1000, maxEntries: 200 }), null);
    fails(check(format, extra, { maxUnpackedBytes: low + 999, maxEntries: 200 }), 'K-OOXML-4');
  });
}

test('docx: a long run of line breaks or of number signs does not take quadratic time', () => {
  const breaks = `<w:p><w:r><w:t>a</w:t>${'<w:br/>'.repeat(90_000)}<w:t>b</w:t></w:r></w:p>`;
  const limits = { maxUnpackedBytes: 64 * MIB, maxEntries: 200 };
  assert.deepEqual(soon(() => ooxmlToMarkdown('docx', docxBody(breaks.repeat(10)), limits)), [Array(10).fill('a<br><br>b').join('\n\n')]);
  const heading = `<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>${'#'.repeat(99_000)}x</w:t></w:r></w:p>`;
  assert.equal(soon(() => ooxmlToMarkdown('docx', docxBody(heading), limits))[0], `# \\${'#'.repeat(99_000)}x`);
});

test('docx: a heading of number signs only is shown as they are', () => {
  assert.deepEqual(ooxmlToMarkdown('docx', makeDocx([{ text: '###', style: 'Heading1' }, { text: '#a#', style: 'Heading1' }]), LIMITS), ['# \\###\n\n# \\#a\\#']);
});

test('docx: tables nested very deep are read in a short time, and a cut in an inner table is said', () => {
  const level = `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>${'y'.repeat(300)}</w:t></w:r></w:p>`;
  const deep = docxBody(`${level.repeat(1600)}${'</w:tc></w:tr></w:tbl>'.repeat(1600)}`);
  // The check refuses a file that is nested deeper than this, so no render gets one.
  assert.equal(check('docx', deep), null);
  const [markdown] = soon(() => ooxmlToMarkdown('docx', deep, { maxUnpackedBytes: 64 * MIB, maxEntries: 200 }));
  assert.match(markdown ?? '', /^\| y{300}<br>y{300}/);
  assert.ok((markdown?.length ?? 0) < 2000);
  const rows = '<w:tr><w:tc><w:p><w:r><w:t>r</w:t></w:r></w:p></w:tc></w:tr>'.repeat(5);
  const inner = docxBody(`<w:tbl><w:tr><w:tc><w:tbl>${rows}</w:tbl></w:tc></w:tr></w:tbl>`);
  assert.deepEqual(ooxmlToMarkdown('docx', inner, LIMITS, { maxRows: 3 }), ['| r<br>r<br>r |\n| --- |\n\n*[Cut: a table here has more than 3 rows. Only the first 3 are shown.]*']);
});

test('xlsx: one long shared string in very many cells does not take minutes, and the cut is said', () => {
  const sheet = (reference: (n: number) => string): string =>
    `<worksheet><sheetData><row r="1">${Array.from({ length: 1_000_000 }, (_, n) => `<c r="${reference(n)}" t="s"><v>0</v></c>`).join('')}</row></sheetData></worksheet>`;
  const limits = { maxUnpackedBytes: 64 * MIB, maxEntries: 200 };
  // In one cell again and again, and in columns that are not shown.
  for (const reference of [() => 'A1', (n: number) => (n === 0 ? 'A1' : 'ZZ1')]) {
    const xlsx = makeXlsx([{ name: 'Many', rows: [['a\nb'.repeat(300)]] }], { files: { 'xl/worksheets/sheet1.xml': sheet(reference) } });
    const [markdown] = soon(() => ooxmlToMarkdown('xlsx', xlsx, limits));
    assert.match(markdown ?? '', /^# Many\n\n\|  \| A \|[^]*\| 1 \| a<br>ba<br>b[^]*\*\[Cut: /);
  }
});

test('pptx: a shape with very many short paragraphs is cut with a notice, not in silence', () => {
  const pptx = makePptx([{ title: 'Many', body: Array.from({ length: 10_050 }, (_, n) => (n === 10_049 ? 'the last one' : 'a')) }]);
  assert.match(ooxmlToMarkdown('pptx', pptx, LIMITS)[0] ?? '', /\n- the last one$/);
  const [cut] = ooxmlToMarkdown('pptx', pptx, LIMITS, { maxPartChars: 100 });
  assert.match(cut ?? '', /\*\[Cut: this part is longer than the 100 characters/);
});

test('a render of a file with damaged or false parts gives a notice for each part and does not throw', () => {
  const xlsx = makeXlsx([{ name: 'Bad', rows: [[1]] }, { name: 'Good', rows: [[2]] }], { files: { 'xl/worksheets/sheet1.xml': null }, zipEntries: [{ name: 'xl/worksheets/sheet1.xml', data: text('<x/>'), packed: new Uint8Array([0xff, 0xff]) }] });
  assert.deepEqual(ooxmlToMarkdown('xlsx', xlsx, LIMITS), ['# Bad\n\n*[This part could not be read.]*', '# Good\n\n|  | A |\n| --- | --- |\n| 1 | 2 |']);
  const false_ = makeXlsx([{ name: 'Large', rows: [[1]] }], { files: { 'xl/worksheets/sheet1.xml': null }, zipEntries: [{ name: 'xl/worksheets/sheet1.xml', data: new Uint8Array(5 * MIB), declaredSize: 10 }] });
  assert.deepEqual(ooxmlToMarkdown('xlsx', false_, LIMITS), ['# Large\n\n*[Cut: the file is too large to read more of it here.]*']);
});

// ------------------------------------------------------------------ parts

test('ooxmlParts refuses a file that cannot be read, where the Markdown has a line that says so', () => {
  const unsupported = (error: unknown) => error instanceof Fail && error.code === 'unsupported';
  assert.throws(() => ooxmlParts('docx', text('not a zip'), LIMITS), unsupported);
  assert.throws(() => ooxmlParts('pptx', makePptx([{ title: 'A' }], { extraEntries: 500 }), LIMITS), unsupported);
});

test('ooxmlParts gives no part for a file with no slide or no sheet', () => {
  assert.deepEqual(ooxmlParts('pptx', makePptx([]), LIMITS), []);
  assert.deepEqual(ooxmlParts('xlsx', makeXlsx([]), LIMITS), []);
});

test('ooxmlParts marks what is hidden, also after the limit of the text', () => {
  const pptx = makePptx([{ title: 'A' }, { title: 'B', hidden: true }, { title: 'C' }]);
  const xlsx = makeXlsx([{ name: 'A', rows: [['a']] }, { name: 'B', rows: [['b']], hidden: true }, { name: 'C', rows: [['c']] }]);
  for (const bounds of [{}, { maxTotalChars: 5 }]) {
    assert.deepEqual(ooxmlParts('pptx', pptx, LIMITS, bounds).map(part => part.hidden === true), [false, true, false]);
    assert.deepEqual(ooxmlParts('xlsx', xlsx, LIMITS, bounds).map(part => part.hidden === true), [false, true, false]);
  }
});

// ---- the structure of text that a plain copy would lose ----

const M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const run = (value: string) => `<m:r><w:rPr><w:rFonts w:ascii="Cambria Math"/></w:rPr><m:t>${value}</m:t></m:r>`;
const wRun = (value: string, properties = '') => `<w:r>${properties && `<w:rPr>${properties}</w:rPr>`}<w:t xml:space="preserve">${value}</w:t></w:r>`;
const raisedRun = (value: string, how = 'superscript') => wRun(value, `<w:vertAlign w:val="${how}"/>`);
const docxOf = (body: string, options: OoxmlOptions = {}) =>
  makeDocx([], { ...options, files: { ...options.files, 'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ${M}><w:body>${body}</w:body></w:document>` } });
const textOf = (body: string) => ooxmlToMarkdown('docx', docxOf(body), LIMITS)[0];
const equation = (content: string) => textOf(`<w:p><m:oMath>${content}</m:oMath></w:p>`);

test('docx: a fraction and a superscript keep their structure', () => {
  const half = `<m:oMath><m:f><m:fPr><m:ctrlPr><w:rPr/></m:ctrlPr></m:fPr><m:num>${run('1')}</m:num><m:den>${run('2')}</m:den></m:f></m:oMath>`;
  assert.equal(textOf(`<w:p>${wRun('Dose: ')}${half}${wRun(' tablet, 10')}${raisedRun('6')}${wRun(' cells')}</w:p>`), 'Dose: (1)/(2) tablet, 10<sup>6</sup> cells');
  // Three and a half is not the product of three and a half.
  assert.equal(textOf(`<w:p>${wRun('3')}${half}</w:p>`), '3 (1)/(2)');
});

test('docx: superscripts and subscripts, in runs side by side, in a heading, in a table, and from a style', () => {
  assert.equal(textOf(`<w:p>${wRun('H')}${raisedRun('2', 'subscript')}${wRun('O, 10')}${raisedRun('-')}${raisedRun('1')}${raisedRun('2')}</w:p>`), 'H<sub>2</sub>O, 10<sup>-12</sup>');
  assert.equal(textOf(`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${wRun('m')}${raisedRun('2')}</w:p>`), '# m<sup>2</sup>');
  assert.match(textOf(`<w:tbl><w:tr><w:tc><w:p>${wRun('m')}${raisedRun('2')}</w:p></w:tc></w:tr></w:tbl>`)!, /^\| m<sup>2<\/sup> \|/);
  // The properties of the mark of a paragraph are not those of its text, and "baseline" is the usual position.
  assert.equal(textOf(`<w:p><w:pPr><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:pPr>${wRun('a')}${raisedRun('b', 'baseline')}</w:p>`), 'ab');
  const styles = `<w:styles xmlns:w="w"><w:style w:type="character" w:styleId="Up"><w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style><w:style w:type="character" w:styleId="Up2"><w:basedOn w:val="Up"/></w:style></w:styles>`;
  assert.deepEqual(ooxmlToMarkdown('docx', docxOf(`<w:p>${wRun('x')}${wRun('2', '<w:rStyle w:val="Up2"/>')}</w:p>`, { files: { 'word/styles.xml': styles } }), LIMITS), ['x<sup>2</sup>']);
});

test('docx: a cut text has the end of each superscript, and the file cannot make a mark of the home', () => {
  const body = `<w:p>${`${wRun('ab')}${raisedRun('2')}`.repeat(400)}</w:p>`;
  const [cut] = ooxmlToMarkdown('docx', docxOf(body), LIMITS, { maxPartChars: 300 });
  assert.ok(cut!.split('…')[0]!.length <= 300);
  assert.equal(cut!.split('<sup>').length, cut!.split('</sup>').length);
  const [cell] = ooxmlToMarkdown('docx', docxOf(`<w:tbl><w:tr><w:tc><w:p>${wRun('a')}${raisedRun('b'.repeat(50))}</w:p></w:tc></w:tr></w:tbl>`), LIMITS, { maxCellChars: 10 });
  assert.match(cell!, /^\| a<sup>b{8}<\/sup>… \|/);
  // XML 1.1 permits these characters, as references.
  const marks = '&#1;&#2;&#3;&#4;&#5;';
  const eleven = `<?xml version="1.1"?><w:document xmlns:w="w" ${M}><w:body><w:p>${wRun(`a${marks}b`)}<m:oMath>${run(`c${marks}`)}</m:oMath></w:p></w:body></w:document>`;
  assert.deepEqual(ooxmlToMarkdown('docx', makeDocx([], { files: { 'word/document.xml': eleven } }), LIMITS), ['abc']);
});

test('docx: the usual structures of an equation, and a notice for each other one', () => {
  const e = (content: string) => `<m:e>${content}</m:e>`;
  const sup = `<m:sup>${run('2')}</m:sup>`;
  const sub = `<m:sub>${run('i')}</m:sub>`;
  for (const [content, expected] of [
    [`<m:sSup>${e(run('x'))}${sup}</m:sSup>`, 'x^(2)'],
    [`<m:sSup>${e(run('a+b'))}${sup}</m:sSup>`, '(a+b)^(2)'],
    [`<m:sSup>${e(`<m:d>${e(run('a+b'))}</m:d>`)}${sup}</m:sSup>`, '(a+b)^(2)'],
    [`<m:sSub>${e(run('x'))}${sub}</m:sSub>`, 'x\\_(i)'],
    [`<m:sSubSup>${e(run('x'))}${sub}${sup}</m:sSubSup>`, 'x\\_(i)^(2)'],
    [`<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/>${e(run('2'))}</m:rad>`, 'sqrt(2)'],
    [`<m:rad><m:deg>${run('3')}</m:deg>${e(run('8'))}</m:rad>`, 'root(3, 8)'],
    [`<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr>${sub}${sup}${e(run('x'))}</m:nary>`, '∑\\_(i)^(2)(x)'],
    [`<m:func><m:fName>${run('sin')}</m:fName>${e(run('x'))}</m:func>`, 'sin(x)'],
    [`<m:d><m:dPr><m:begChr m:val="{"/><m:endChr m:val=""/><m:sepChr m:val=";"/></m:dPr>${e(run('a'))}${e(run('b'))}</m:d>`, '{a;b'],
  ] as const) assert.equal(equation(content), expected);

  const NOTICE = '*[Equation: see the file]*';
  for (const content of [
    `<m:m><m:mr>${e(run('1'))}${e(run('2'))}</m:mr></m:m>`,
    `<m:acc><m:accPr><m:chr m:val="̂"/></m:accPr>${e(run('x'))}</m:acc>`,
    `<m:f><m:fPr><m:type m:val="noBar"/></m:fPr><m:num>${run('4')}</m:num><m:den>${run('2')}</m:den></m:f>`,
    `<m:future>${run('1')}</m:future>`,
    run('x'.repeat(3000)),
  ]) assert.equal(textOf(`<w:p>${wRun('a ')}<m:oMath>${run('1+')}${content}</m:oMath>${wRun(' b')}</w:p>`), `a ${NOTICE} b`);
  // Text of the file that looks like the notice is escaped.
  assert.equal(textOf(`<w:p>${wRun('*[Equation: see the file]*')}</w:p>`), '\\*\\[Equation: see the file\\]\\*');
});

test('docx: an equation with very many levels costs no more than its size', () => {
  const deep = '<m:sSup><m:e>'.repeat(1500) + run('x') + `</m:e><m:sup>${run('2')}</m:sup></m:sSup>`.repeat(1500);
  const start = performance.now();
  assert.equal(equation(deep), '*[Equation: see the file]*');
  assert.ok(performance.now() - start < 2000);
});

test('pptx: superscripts, subscripts and equations keep their structure', () => {
  const slide = new TextDecoder().decode(unzipSync(makePptx([{ title: 'T', body: ['BODY'] }]))['ppt/slides/slide1.xml']);
  const aRun = (value: string, baseline = '') => `<a:r><a:rPr lang="en"${baseline && ` baseline="${baseline}"`}/><a:t>${value}</a:t></a:r>`;
  const content = `${aRun('CO')}${aRun('2', '-25000')}${aRun(', 10')}${aRun('6', '30000')} <m:oMath ${M} xmlns:w="w"><m:f><m:num>${run('1')}</m:num><m:den>${run('2')}</m:den></m:f></m:oMath>`;
  const changed = slide.replace(/<a:r>(?:(?!<a:r>)[^])*BODY<\/a:t><\/a:r>/, content);
  assert.notEqual(changed, slide);
  assert.match(ooxmlToMarkdown('pptx', makePptx([{ title: 'T', body: ['BODY'] }], { files: { 'ppt/slides/slide1.xml': changed } }), LIMITS)[0]!, /- CO<sub>2<\/sub>, 10<sup>6<\/sup>\(1\)\/\(2\)/);
});

// ---- dates ----

/** A workbook with the given rows of `<c>` elements, and one cell format for each number format. */
function sheetOf(cells: string, formats: (number | string)[], properties = ''): Uint8Array {
  const own = formats.map((format, index) => (typeof format === 'string' ? `<numFmt numFmtId="${200 + index}" formatCode="${format}"/>` : '')).join('');
  const xfs = formats.map((format, index) => `<xf numFmtId="${typeof format === 'string' ? 200 + index : format}"/>`).join('');
  const book = new TextDecoder().decode(unzipSync(makeXlsx([{ name: 'S', rows: [] }]))['xl/workbook.xml']).replace('<sheets>', `${properties}<sheets>`);
  return makeXlsx([{ name: 'S', rows: [] }], { files: {
    'xl/workbook.xml': book,
    'xl/styles.xml': `<styleSheet><numFmts>${own}</numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs>${xfs}</cellXfs></styleSheet>`,
    'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1">${cells}</row></sheetData></worksheet>`,
  } });
}
const cellsOf = (bytes: Uint8Array): string[] => ooxmlToMarkdown('xlsx', bytes, LIMITS)[0]!.split('\n').at(-1)!.split(' | ').slice(1).map(cell => cell.replace(/ \|$/, ''));

test('xlsx: a number with the format of a date or a time is in the ISO form, and the sheet says so', () => {
  const date = sheetOf('<c r="A1" t="inlineStr"><is><t>Due date</t></is></c><c r="B1" s="1"><v>46371</v></c>', [0, 14]);
  assert.deepEqual(cellsOf(date), ['Due date', '2026-12-15']);
  assert.match(ooxmlToMarkdown('xlsx', date, LIMITS)[0]!, /written as ISO 8601/);
  assert.deepEqual(cellsOf(sheetOf('<c s="0"><v>44909</v></c>', [14], '<workbookPr date1904="1"/>')), ['2026-12-15']);

  for (const [format, value, expected] of [
    [0, '46371', '46371'], [9, '0.25', '0.25'], ['0.00E+00', '46371', '46371'], ['&quot;day &quot;0', '46371', '46371'], ['[Red]0', '5', '5'], ['0\\d', '5', '5'],
    [22, '46371.75', '2026-12-15T18:00:00'], [14, '46371.75', '2026-12-15T18:00:00'], ['[$-409]d\\-mmm\\-yy;@', '46371', '2026-12-15'],
    [20, '0.5', '12:00:00'], ['h:mm AM/PM', '0.999999', '00:00:00'], [46, '1.5', '36:00:00'], ['[h]:mm', '100', '2400:00:00'],
    // The first days of Excel: day 60 did not exist, and day 0 is no date.
    [14, '1', '1900-01-01'], [14, '59', '1900-02-28'], [14, '60', '60'], [14, '61', '1900-03-01'], [14, '0', '0'], [14, '-1', '-1'], [14, '2958465', '9999-12-31'], [14, '2958466', '2958466'], [14, 'x', 'x'],
  ] as const) assert.deepEqual(cellsOf(sheetOf(`<c s="0"><v>${value}</v></c>`, [format])), [expected], `${format} ${value}`);
});

test('xlsx: a date in a formula, a cell with a format that is not there, and a workbook with no styles', () => {
  assert.deepEqual(cellsOf(sheetOf('<c s="0"><f>TODAY()</f><v>46371</v></c><c s="9"><v>46371</v></c><c t="str" s="0"><v>46371</v></c>', [14])), ['`=TODAY()` (cached: 2026-12-15)', '46371', '46371']);
  const plain = makeXlsx([{ name: 'S', rows: [[46371]] }]);
  assert.doesNotMatch(ooxmlToMarkdown('xlsx', plain, LIMITS)[0]!, /ISO 8601/);
});

test('xlsx: superscripts in the text of a cell', () => {
  const rich = '<r><t>10</t></r><r><rPr><vertAlign val="superscript"/></rPr><t>6</t></r><r><t> cells</t></r>';
  assert.deepEqual(cellsOf(sheetOf(`<c t="inlineStr"><is>${rich}</is></c>`, [0])), ['10<sup>6</sup> cells']);
  const shared = makeXlsx([{ name: 'S', rows: [['a']] }], { files: { 'xl/sharedStrings.xml': `<sst><si>${rich}</si></sst>` } });
  assert.match(ooxmlToMarkdown('xlsx', shared, LIMITS)[0]!, /10<sup>6<\/sup> cells/);
});
