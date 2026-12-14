// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Builders for small Office Open XML files, for tests. With no options a
// builder gives a file that has the shape an office program accepts: content
// types, root relationships, a main part and the parts the main part needs.
// Each option of `OoxmlOptions` adds one thing that a validity check of the
// home refuses (or, for `hyperlink`, one thing it must accept).
//
//   makeDocx(['Hello'])                                   a valid document
//   makeDocx(['Hello'], { macro: true })                  fails K-OOXML-2
//   makeXlsx([{ name: 'Data', rows: [[1, 2, { formula: 'SUM(A1:B1)', value: 3 }]] }])
//   makePptx([{ title: 'Plan', body: ['First'], notes: 'Say hello' }], { bomb: true })
//
// The zip writer here is separate from the one the home uses, because a test
// must be able to write things no honest writer does: a false size, an
// encryption flag, two entries with one name.

import { constants, deflateRawSync } from 'node:zlib';
import { deflateSync } from 'fflate';

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MS_REL = 'http://schemas.microsoft.com/office/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export type OoxmlFormatName = 'docx' | 'xlsx' | 'pptx';

/** Relationship types, for the `relationships` option and for assertions. */
export const REL_TYPES = {
  officeDocument: `${REL}/officeDocument`,
  hyperlink: `${REL}/hyperlink`,
  image: `${REL}/image`,
  oleObject: `${REL}/oleObject`,
  control: `${REL}/control`,
  attachedTemplate: `${REL}/attachedTemplate`,
  externalLinkPath: `${REL}/externalLinkPath`,
  vbaProject: `${MS_REL}/vbaProject`,
  activeXControlBinary: `${MS_REL}/activeXControlBinary`,
} as const;

/** Content types of the main part: the one each format requires, and two that K-OOXML-1 refuses. */
export const MAIN_TYPES: Record<OoxmlFormatName, { main: string; macroEnabled: string; template: string }> = {
  docx: {
    main: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
    macroEnabled: 'application/vnd.ms-word.document.macroEnabled.main+xml',
    template: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml',
  },
  xlsx: {
    main: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
    macroEnabled: 'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
    template: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template.main+xml',
  },
  pptx: {
    main: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
    macroEnabled: 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml',
    template: 'application/vnd.openxmlformats-officedocument.presentationml.template.main+xml',
  },
};

/** The path in the package of the main part of each format, as these builders write it. */
export const MAIN_PART: Record<OoxmlFormatName, string> = {
  docx: 'word/document.xml',
  xlsx: 'xl/workbook.xml',
  pptx: 'ppt/presentation.xml',
};

/**
 * What a builder adds to, or changes in, the file. All options are off by
 * default, and they can be combined. The rule each one breaks is named.
 */
export interface OoxmlOptions {
  /**
   * K-OOXML-2. Adds a macro part (`word/vbaProject.bin`, `xl/…`, `ppt/…`), with
   * its content type and its relationship from the main part.
   */
  macro?: boolean;
  /**
   * K-OOXML-2. Adds an embedded OLE object (`…/embeddings/oleObject1.bin`), with
   * its content type and an `oleObject` relationship from the document, the
   * first worksheet or the first slide.
   */
  ole?: boolean;
  /**
   * K-OOXML-2. Adds an ActiveX control (`…/activeX/activeX1.xml` and its
   * binary), with the content types and a `control` relationship.
   */
  activeX?: boolean;
  /**
   * K-OOXML-3. Adds a relationship with `TargetMode="External"` that is not a
   * hyperlink, in the place a real file has one: an attached template (docx),
   * a link to another workbook (xlsx), a linked picture (pptx). A string sets
   * the address.
   */
  externalRelationship?: boolean | string;
  /**
   * Permitted, no rule fails. Adds a hyperlink with visible text to the
   * document, the first worksheet or the first slide: an external relationship
   * of the hyperlink type. A string sets the address.
   */
  hyperlink?: boolean | string;
  /** K-OOXML-1. Gives the main part the macro-enabled content type (.docm, .xlsm, .pptm). */
  macroEnabledType?: boolean;
  /** K-OOXML-1 for any value but the format's own. Sets the content type of the main part, for example `MAIN_TYPES.docx.template`. */
  mainContentType?: string;
  /**
   * K-OOXML-2. The result is not a zip: it is an OLE compound file with the
   * streams `EncryptionInfo` and `EncryptedPackage`, which is what an office
   * program writes when a file has a password.
   */
  encrypted?: boolean;
  /**
   * K-OOXML-1. The result is an OLE compound file with no encryption streams:
   * a file in the old binary format (.doc, .xls, .ppt) under a new name.
   */
  legacyBinary?: boolean;
  /**
   * K-OOXML-2. Sets the encryption flag of one zip entry (the bytes stay
   * readable; only the flag is set). `true` marks the main part; a string
   * names the entry.
   */
  encryptedEntry?: boolean | string;
  /**
   * K-OOXML-4 when the total passes the home's limit. Adds this number of
   * small entries (`filler/0001.dat`, …). A file with no options has between
   * 7 and about 20 entries.
   */
  extraEntries?: number;
  /**
   * K-OOXML-4. Adds one entry of zero bytes that inflates to `realBytes`
   * (default 1 GiB, from about 1 MiB in the file) while the zip directory
   * declares `declaredBytes` (default 100): a zip bomb whose declared size is
   * false. Give `declaredBytes` equal to `realBytes` for an honest large
   * entry. `true` uses the defaults. The real bytes are never in memory here;
   * a check that inflates all of them takes seconds and a gigabyte.
   */
  bomb?: boolean | { realBytes?: number; declaredBytes?: number };
  /**
   * K-OOXML-1. Puts a DOCTYPE declaration with an entity in one XML part.
   * `true` uses the main part; a string names the part.
   */
  doctype?: boolean | string;
  /**
   * Adds or replaces raw entries by path (for example `'word/vbaProject.bin'`),
   * after everything else is built. `null` removes an entry, for example
   * `{ '[Content_Types].xml': null }` (K-OOXML-1).
   */
  files?: Record<string, string | Uint8Array | null>;
  /**
   * Adds zip entries as given, after all others, with no change to the content
   * types. Use it for what only a hostile writer makes: a second entry with a
   * name that is already there, a false size, compressed bytes that are cut
   * short, a compression method that is not deflate.
   */
  zipEntries?: ZipEntry[];
  /** Adds content types: `defaults` by file ending (no dot), `overrides` by part name (with or without the leading slash). */
  contentTypes?: { defaults?: Record<string, string>; overrides?: Record<string, string> };
  /**
   * Adds relationships. `from` is the source part (default: the main part;
   * `''` is the package itself, that is `_rels/.rels`). `target` is written as
   * given. `external: true` writes `TargetMode="External"`.
   */
  relationships?: { type: string; target: string; external?: boolean; from?: string }[];
}

/** A block of a document: plain text, or text with a style, a list level or a link, or a table. */
export type DocxBlock =
  | string
  | {
      text: string;
      /**
       * A style identifier of the built `styles.xml`: `Heading1` to `Heading6`,
       * `Title`, `ListBullet`, `ListNumber`, `Titre2` (a "heading 2" under a
       * name in French) or `Lead` (based on `Heading1`).
       */
      style?: string;
      /** Makes the paragraph a list item with direct numbering. */
      list?: 'bullet' | 'number';
      /** List level, from 0. */
      level?: number;
      /** Makes the text a hyperlink to this address. */
      link?: string;
    }
  | { table: string[][] };

/** A cell: text (a shared string), a number, a boolean, nothing, an inline string, or a formula with an optional cached value. */
export type XlsxCell =
  | string
  | number
  | boolean
  | null
  | { inline: string }
  | {
      /** The formula without the leading `=`. Empty for a cell that only refers to a shared formula. */
      formula: string;
      /** The cached value the file stores for the formula. */
      value?: string | number | boolean;
      /** Makes it a shared formula with this index. The cell that holds the formula text also gives `ref`. */
      shared?: number;
      /** The range of a shared formula, for example `B1:B3`. */
      ref?: string;
    };

export interface XlsxSheet {
  name: string;
  rows: XlsxCell[][];
  hidden?: boolean;
}

export interface PptxSlide {
  title: string;
  /** Paragraphs of the content placeholder. `level` indents a paragraph. */
  body?: (string | { text: string; level?: number })[];
  /** Speaker notes. A line break starts a new paragraph. */
  notes?: string;
  /** A table on the slide; the first row is the header row. */
  table?: string[][];
  hidden?: boolean;
}

// ---------------------------------------------------------------- package

interface Rel { id: string; type: string; target: string; external?: boolean }

interface Draft {
  format: OoxmlFormatName;
  /** Path to bytes or text, in the order the entries are written. */
  parts: Map<string, string | Uint8Array>;
  /** Content type by part path, written as `Override`. */
  overrides: Map<string, string>;
  /** Content type by file ending, written as `Default`. */
  defaults: Map<string, string>;
  /** Relationships by source part; `''` is the package. */
  rels: Map<string, Rel[]>;
  /** The part that carries links and objects: the document, the first sheet or the first slide. */
  host: string;
}

function x(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function draft(format: OoxmlFormatName): Draft {
  const made: Draft = {
    format,
    parts: new Map(),
    overrides: new Map(),
    defaults: new Map([
      ['rels', 'application/vnd.openxmlformats-package.relationships+xml'],
      ['xml', 'application/xml'],
    ]),
    rels: new Map(),
    host: MAIN_PART[format],
  };
  relate(made, '', REL_TYPES.officeDocument, MAIN_PART[format]);
  made.overrides.set(MAIN_PART[format], MAIN_TYPES[format].main);
  return made;
}

function part(made: Draft, path: string, content: string | Uint8Array, type?: string): void {
  made.parts.set(path, content);
  if (type !== undefined) made.overrides.set(path, type);
}

/** Adds a relationship and returns its identifier. */
function relate(made: Draft, from: string, type: string, target: string, external = false): string {
  const list = made.rels.get(from) ?? [];
  made.rels.set(from, list);
  const id = `rId${list.length + 1}`;
  list.push({ id, type, target, ...(external ? { external } : {}) });
  return id;
}

/** The relative address of the part `to`, as a relationship of the part `from` writes it. */
function relative(from: string, to: string): string {
  const base = from.split('/').slice(0, -1);
  const goal = to.split('/');
  let same = 0;
  while (same < base.length && same < goal.length - 1 && base[same] === goal[same]) same += 1;
  return [...base.slice(same).map(() => '..'), ...goal.slice(same)].join('/');
}

function relsPath(from: string): string {
  if (from === '') return '_rels/.rels';
  const at = from.lastIndexOf('/');
  return `${from.slice(0, at + 1)}_rels/${from.slice(at + 1)}.rels`;
}

function relsXml(list: Rel[]): string {
  const items = list.map(rel =>
    `<Relationship Id="${x(rel.id)}" Type="${x(rel.type)}" Target="${x(rel.target)}"${rel.external ? ' TargetMode="External"' : ''}/>`);
  return `${XML}<Relationships xmlns="${PACKAGE_REL_NS}">${items.join('')}</Relationships>`;
}

function typesXml(made: Draft): string {
  const defaults = [...made.defaults].map(([ending, type]) => `<Default Extension="${x(ending)}" ContentType="${x(type)}"/>`);
  const overrides = [...made.overrides].map(([path, type]) => `<Override PartName="/${x(path.replace(/^\//, ''))}" ContentType="${x(type)}"/>`);
  return `${XML}<Types xmlns="${TYPES_NS}">${defaults.join('')}${overrides.join('')}</Types>`;
}

const FOLDER: Record<OoxmlFormatName, string> = { docx: 'word', xlsx: 'xl', pptx: 'ppt' };

/** Applies the options and writes the file. */
function finish(made: Draft, options: OoxmlOptions): Uint8Array {
  const main = MAIN_PART[made.format];
  const folder = FOLDER[made.format];

  if (options.macro) {
    part(made, `${folder}/vbaProject.bin`, compoundFile(['PROJECT', 'VBA']));
    made.defaults.set('bin', 'application/vnd.ms-office.vbaProject');
    relate(made, main, REL_TYPES.vbaProject, 'vbaProject.bin');
  }
  if (options.ole) {
    const path = `${folder}/embeddings/oleObject1.bin`;
    part(made, path, compoundFile(['\u0001Ole', 'CONTENTS']), 'application/vnd.openxmlformats-officedocument.oleObject');
    relate(made, made.host, REL_TYPES.oleObject, relative(made.host, path));
  }
  if (options.activeX) {
    const control = `${folder}/activeX/activeX1.xml`;
    const binary = `${folder}/activeX/activeX1.bin`;
    part(made, control, `${XML}<ax:ocx ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistStorage" r:id="rId1" xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" xmlns:r="${REL}"/>`, 'application/vnd.ms-office.activeX+xml');
    part(made, binary, compoundFile(['contents']), 'application/vnd.ms-office.activeX');
    relate(made, control, REL_TYPES.activeXControlBinary, 'activeX1.bin');
    relate(made, made.host, REL_TYPES.control, relative(made.host, control));
  }
  if (options.externalRelationship) {
    const given = typeof options.externalRelationship === 'string' ? options.externalRelationship : null;
    if (made.format === 'docx') {
      const id = relate(made, 'word/settings.xml', REL_TYPES.attachedTemplate, given ?? 'https://files.example/template.dotm', true);
      part(made, 'word/settings.xml', `${XML}<w:settings xmlns:w="${W_NS}" xmlns:r="${REL}"><w:attachedTemplate r:id="${id}"/></w:settings>`);
    } else if (made.format === 'xlsx') {
      const path = 'xl/externalLinks/externalLink1.xml';
      const id = relate(made, path, REL_TYPES.externalLinkPath, given ?? 'https://files.example/book.xlsx', true);
      part(made, path, `${XML}<externalLink xmlns="${S_NS}" xmlns:r="${REL}"><externalBook r:id="${id}"><sheetNames><sheetName val="Sheet1"/></sheetNames></externalBook></externalLink>`,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.externalLink+xml');
      relate(made, main, `${REL}/externalLink`, 'externalLinks/externalLink1.xml');
    } else {
      relate(made, made.host, REL_TYPES.image, given ?? 'https://files.example/picture.png', true);
    }
  }
  if (options.macroEnabledType) made.overrides.set(main, MAIN_TYPES[made.format].macroEnabled);
  if (options.mainContentType !== undefined) made.overrides.set(main, options.mainContentType);
  for (const [ending, type] of Object.entries(options.contentTypes?.defaults ?? {})) made.defaults.set(ending, type);
  for (const [path, type] of Object.entries(options.contentTypes?.overrides ?? {})) made.overrides.set(path.replace(/^\//, ''), type);
  for (const rel of options.relationships ?? []) relate(made, rel.from ?? main, rel.type, rel.target, rel.external === true);

  const files = new Map<string, string | Uint8Array>();
  files.set('[Content_Types].xml', typesXml(made));
  files.set('_rels/.rels', relsXml(made.rels.get('') ?? []));
  for (const [path, content] of made.parts) {
    files.set(path, content);
    const list = made.rels.get(path);
    if (list) files.set(relsPath(path), relsXml(list));
  }
  // A relationship can come from a part that this builder did not write.
  for (const [from, list] of made.rels) if (!files.has(relsPath(from))) files.set(relsPath(from), relsXml(list));

  if (options.doctype) {
    const path = typeof options.doctype === 'string' ? options.doctype : main;
    const content = files.get(path);
    if (typeof content !== 'string') throw new Error(`doctype: no XML part at ${path}`);
    files.set(path, content.replace(XML, `${XML}<!DOCTYPE part [<!ENTITY greeting "hello">]>\n`));
  }
  for (const [path, content] of Object.entries(options.files ?? {})) {
    if (content === null) files.delete(path);
    else files.set(path, content);
  }

  const entries: ZipEntry[] = [...files].map(([name, content]) => ({ name, data: bytesOf(content) }));
  for (let index = 1; index <= (options.extraEntries ?? 0); index += 1) {
    entries.push({ name: `filler/${String(index).padStart(4, '0')}.dat`, data: new Uint8Array(1) });
  }
  if (options.bomb) {
    const given = options.bomb === true ? {} : options.bomb;
    const realBytes = given.realBytes ?? 1024 * 1024 * 1024;
    // An honest large entry has the checksum of its zeros. For a false one the size is already wrong.
    const crc = given.declaredBytes === realBytes ? { crc: crc32(new Uint8Array(realBytes)) } : {};
    entries.push({ name: `${folder}/media/large.dat`, data: new Uint8Array(0), packed: deflatedZeros(realBytes), declaredSize: given.declaredBytes ?? 100, ...crc });
  }
  entries.push(...(options.zipEntries ?? []));
  if (options.encryptedEntry) {
    const name = typeof options.encryptedEntry === 'string' ? options.encryptedEntry : main;
    const entry = entries.find(item => item.name === name);
    if (!entry) throw new Error(`encryptedEntry: no entry at ${name}`);
    entry.flags = 1;
  }

  if (options.encrypted) return compoundFile(['EncryptionInfo', 'EncryptedPackage']);
  if (options.legacyBinary) return compoundFile([made.format === 'docx' ? 'WordDocument' : made.format === 'xlsx' ? 'Workbook' : 'PowerPoint Document']);
  return writeZip(entries);
}

/**
 * A deflate stream that inflates to this number of zero bytes, made without
 * the bytes themselves: one compressed block of 1 MiB that ends on a byte
 * border and needs no earlier data is written as many times as needed.
 */
function deflatedZeros(length: number): Uint8Array {
  const BLOCK = 1024 * 1024;
  const block = (size: number): Uint8Array => deflateRawSync(new Uint8Array(size), { finishFlush: constants.Z_FULL_FLUSH });
  const full = block(BLOCK);
  const chunks: Uint8Array[] = Array.from({ length: Math.floor(length / BLOCK) }, () => full);
  if (length % BLOCK > 0) chunks.push(block(length % BLOCK));
  // An empty last block ends the stream.
  chunks.push(new Uint8Array([0x03, 0x00]));
  return concat(chunks);
}

function bytesOf(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? new TextEncoder().encode(content) : content;
}

// ---------------------------------------------------------------- docx

/**
 * A word-processing document. Each item is a paragraph of plain text, or a
 * `DocxBlock` for a heading, a list item, a hyperlink or a table. A line break
 * in a text becomes a line break in the paragraph.
 */
export function makeDocx(paragraphs: DocxBlock[], options: OoxmlOptions = {}): Uint8Array {
  const made = draft('docx');
  const main = MAIN_PART.docx;
  const blocks = [...paragraphs];
  if (options.hyperlink) {
    blocks.push({ text: 'Example link', link: typeof options.hyperlink === 'string' ? options.hyperlink : 'https://example.com/' });
  }

  const run = (text: string): string =>
    `<w:r>${text.split('\n').map(line => `<w:t xml:space="preserve">${x(line)}</w:t>`).join('<w:br/>')}</w:r>`;
  const body = blocks.map(block => {
    if (typeof block === 'string') return `<w:p>${run(block)}</w:p>`;
    if ('table' in block) {
      const columns = Math.max(1, ...block.table.map(row => row.length));
      const grid = Array.from({ length: columns }, () => '<w:gridCol w:w="2400"/>').join('');
      const rows = block.table.map(row =>
        `<w:tr>${row.map(cell => `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr><w:p>${run(cell)}</w:p></w:tc>`).join('')}</w:tr>`);
      // A table is followed by a paragraph, as a word processor writes it.
      return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows.join('')}</w:tbl><w:p/>`;
    }
    const properties = [
      block.style !== undefined ? `<w:pStyle w:val="${x(block.style)}"/>` : '',
      block.list !== undefined ? `<w:numPr><w:ilvl w:val="${block.level ?? 0}"/><w:numId w:val="${block.list === 'bullet' ? 1 : 2}"/></w:numPr>` : '',
    ].join('');
    const content = block.link !== undefined
      ? `<w:hyperlink r:id="${relate(made, main, REL_TYPES.hyperlink, block.link, true)}">${run(block.text)}</w:hyperlink>`
      : run(block.text);
    return `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}${content}</w:p>`;
  });
  part(made, main, `${XML}<w:document xmlns:w="${W_NS}" xmlns:r="${REL}"><w:body>${body.join('')}`
    + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
    + '</w:body></w:document>');

  const style = (id: string, name: string, more: string): string =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${more}</w:style>`;
  const headings = [1, 2, 3, 4, 5, 6].map(level =>
    style(`Heading${level}`, `heading ${level}`, `<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/></w:rPr>`));
  part(made, 'word/styles.xml', `${XML}<w:styles xmlns:w="${W_NS}">`
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + headings.join('')
    + style('Title', 'Title', '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:rPr><w:sz w:val="56"/></w:rPr>')
    + style('Titre2', 'heading 2', '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>')
    + style('Lead', 'Lead', '<w:basedOn w:val="Heading1"/><w:next w:val="Normal"/>')
    + style('ListBullet', 'List Bullet', '<w:basedOn w:val="Normal"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>')
    + style('ListNumber', 'List Number', '<w:basedOn w:val="Normal"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>')
    + '</w:styles>', 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml');
  relate(made, main, `${REL}/styles`, 'styles.xml');

  const levels = (format: string, text: (level: number) => string): string => [0, 1, 2].map(level =>
    `<w:lvl w:ilvl="${level}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text(level)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 * (level + 1)}" w:hanging="360"/></w:pPr></w:lvl>`).join('');
  part(made, 'word/numbering.xml', `${XML}<w:numbering xmlns:w="${W_NS}">`
    + `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels('bullet', () => '•')}</w:abstractNum>`
    + `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels('decimal', level => `%${level + 1}.`)}</w:abstractNum>`
    + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
    + '</w:numbering>', 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml');
  relate(made, main, `${REL}/numbering`, 'numbering.xml');

  part(made, 'word/settings.xml', `${XML}<w:settings xmlns:w="${W_NS}"/>`, 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml');
  relate(made, main, `${REL}/settings`, 'settings.xml');
  return finish(made, options);
}

// ---------------------------------------------------------------- xlsx

function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/**
 * A workbook, with one worksheet per item, in order. A text cell is a shared
 * string; a number and a boolean are values; `null` leaves the cell out; an
 * object is an inline string or a formula. A spreadsheet program needs a
 * minimum of one sheet; a workbook with none can still be built, for tests.
 */
export function makeXlsx(sheets: XlsxSheet[], options: OoxmlOptions = {}): Uint8Array {
  const made = draft('xlsx');
  const main = MAIN_PART.xlsx;
  const strings: string[] = [];
  const stringIndex = new Map<string, number>();
  const shared = (text: string): number => {
    const known = stringIndex.get(text);
    if (known !== undefined) return known;
    stringIndex.set(text, strings.length);
    strings.push(text);
    return strings.length - 1;
  };

  const sheetItems: string[] = [];
  const sheetParts: [string, string][] = [];
  sheets.forEach((sheet, sheetAt) => {
    const path = `xl/worksheets/sheet${sheetAt + 1}.xml`;
    if (sheetAt === 0) made.host = path;
    const id = relate(made, main, `${REL}/worksheet`, `worksheets/sheet${sheetAt + 1}.xml`);
    sheetItems.push(`<sheet name="${x(sheet.name)}" sheetId="${sheetAt + 1}"${sheet.hidden ? ' state="hidden"' : ''} r:id="${id}"/>`);
    let widest = 0;
    const rows = sheet.rows.map((row, rowAt) => {
      widest = Math.max(widest, row.length);
      const cells = row.map((cell, columnAt) => {
        const ref = `${columnName(columnAt)}${rowAt + 1}`;
        if (cell === null) return '';
        if (typeof cell === 'string') return `<c r="${ref}" t="s"><v>${shared(cell)}</v></c>`;
        if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
        if (typeof cell === 'boolean') return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`;
        if ('inline' in cell) return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${x(cell.inline)}</t></is></c>`;
        const attributes = cell.shared !== undefined ? ` t="shared" si="${cell.shared}"${cell.ref !== undefined ? ` ref="${x(cell.ref)}"` : ''}` : '';
        const formula = cell.formula === '' ? `<f${attributes}/>` : `<f${attributes}>${x(cell.formula)}</f>`;
        const type = typeof cell.value === 'string' ? ' t="str"' : typeof cell.value === 'boolean' ? ' t="b"' : '';
        const value = cell.value === undefined ? '' : `<v>${typeof cell.value === 'boolean' ? (cell.value ? 1 : 0) : x(String(cell.value))}</v>`;
        return `<c r="${ref}"${type}>${formula}${value}</c>`;
      });
      return `<row r="${rowAt + 1}">${cells.join('')}</row>`;
    });
    const dimension = sheet.rows.length > 0 && widest > 0 ? `A1:${columnName(widest - 1)}${sheet.rows.length}` : 'A1';
    let links = '';
    if (sheetAt === 0 && options.hyperlink) {
      const address = typeof options.hyperlink === 'string' ? options.hyperlink : 'https://example.com/';
      links = `<hyperlinks><hyperlink ref="A1" r:id="${relate(made, path, REL_TYPES.hyperlink, address, true)}"/></hyperlinks>`;
    }
    sheetParts.push([path, `${XML}<worksheet xmlns="${S_NS}" xmlns:r="${REL}"><dimension ref="${dimension}"/><sheetData>${rows.join('')}</sheetData>${links}</worksheet>`]);
  });

  part(made, main, `${XML}<workbook xmlns="${S_NS}" xmlns:r="${REL}"><sheets>${sheetItems.join('')}</sheets></workbook>`);
  for (const [path, content] of sheetParts) part(made, path, content, 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml');
  part(made, 'xl/styles.xml', `${XML}<styleSheet xmlns="${S_NS}">`
    + '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>', 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml');
  relate(made, main, `${REL}/styles`, 'styles.xml');
  part(made, 'xl/sharedStrings.xml', `${XML}<sst xmlns="${S_NS}" count="${strings.length}" uniqueCount="${strings.length}">`
    + strings.map(text => `<si><t xml:space="preserve">${x(text)}</t></si>`).join('')
    + '</sst>', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml');
  relate(made, main, `${REL}/sharedStrings`, 'sharedStrings.xml');
  return finish(made, options);
}

// ---------------------------------------------------------------- pptx

const TREE_START = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
const COLOR_MAP = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
const P_ROOT = `xmlns:a="${A_NS}" xmlns:r="${REL}" xmlns:p="${P_NS}"`;

function themeXml(): string {
  const color = (name: string, value: string): string => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
  const three = (item: string): string => item.repeat(3);
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  return `${XML}<a:theme xmlns:a="${A_NS}" name="Office Theme"><a:themeElements>`
    + '<a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
    + color('dk2', '44546A') + color('lt2', 'E7E6E6') + color('accent1', '4472C4') + color('accent2', 'ED7D31') + color('accent3', 'A5A5A5')
    + color('accent4', 'FFC000') + color('accent5', '5B9BD5') + color('accent6', '70AD47') + color('hlink', '0563C1') + color('folHlink', '954F72')
    + '</a:clrScheme>'
    + '<a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>'
    + '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
    + `<a:fmtScheme name="Office"><a:fillStyleLst>${three(fill)}</a:fillStyleLst>`
    + `<a:lnStyleLst>${three(`<a:ln w="6350">${fill}</a:ln>`)}</a:lnStyleLst>`
    + `<a:effectStyleLst>${three('<a:effectStyle><a:effectLst/></a:effectStyle>')}</a:effectStyleLst>`
    + `<a:bgFillStyleLst>${three(fill)}</a:bgFillStyleLst></a:fmtScheme>`
    + '</a:themeElements></a:theme>';
}

function textShape(id: number, name: string, placeholder: string, paragraphs: string[]): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:spPr/>`
    + `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs.length > 0 ? paragraphs.join('') : '<a:p/>'}</p:txBody></p:sp>`;
}

function textParagraph(text: string, level = 0, link?: string): string {
  const lines = text.split('\n').map(line => `<a:r><a:rPr lang="en-US"${link === undefined ? '/>' : `><a:hlinkClick r:id="${link}"/></a:rPr>`}<a:t>${x(line)}</a:t></a:r>`);
  return `<a:p>${level > 0 ? `<a:pPr lvl="${level}"/>` : ''}${lines.join('<a:br/>')}</a:p>`;
}

/**
 * A presentation, with one slide per item, in order: a title, the paragraphs
 * of a content placeholder, an optional table and optional speaker notes. The
 * file has the slide master, the slide layout and the theme that a
 * presentation program needs to open it.
 */
export function makePptx(slides: PptxSlide[], options: OoxmlOptions = {}): Uint8Array {
  const made = draft('pptx');
  const main = MAIN_PART.pptx;
  const masterId = relate(made, main, `${REL}/slideMaster`, 'slideMasters/slideMaster1.xml');
  const withNotes = slides.some(slide => slide.notes !== undefined);
  const slideIds: string[] = [];
  const slideParts: [string, string, string][] = [];

  slides.forEach((slide, at) => {
    const path = `ppt/slides/slide${at + 1}.xml`;
    if (at === 0) made.host = path;
    slideIds.push(`<p:sldId id="${256 + at}" r:id="${relate(made, main, `${REL}/slide`, `slides/slide${at + 1}.xml`)}"/>`);
    relate(made, path, `${REL}/slideLayout`, '../slideLayouts/slideLayout1.xml');
    const body = (slide.body ?? []).map(item => (typeof item === 'string' ? textParagraph(item) : textParagraph(item.text, item.level ?? 0)));
    if (at === 0 && options.hyperlink) {
      const address = typeof options.hyperlink === 'string' ? options.hyperlink : 'https://example.com/';
      body.push(textParagraph('Example link', 0, relate(made, path, REL_TYPES.hyperlink, address, true)));
    }
    let shapes = textShape(2, 'Title 1', '<p:ph type="title"/>', [textParagraph(slide.title)])
      + textShape(3, 'Content Placeholder 2', '<p:ph idx="1"/>', body);
    if (slide.table) {
      const columns = Math.max(1, ...slide.table.map(row => row.length));
      const grid = Array.from({ length: columns }, () => '<a:gridCol w="2032000"/>').join('');
      const rows = slide.table.map(row =>
        `<a:tr h="370840">${row.map(cell => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${textParagraph(cell)}</a:txBody><a:tcPr/></a:tc>`).join('')}</a:tr>`);
      shapes += '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="Table 3"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>'
        + '<p:xfrm><a:off x="838200" y="1825625"/><a:ext cx="6096000" cy="741680"/></p:xfrm>'
        + `<a:graphic><a:graphicData uri="${A_NS.replace('/main', '/table')}"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${grid}</a:tblGrid>${rows.join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    }
    slideParts.push([path, `${XML}<p:sld ${P_ROOT}${slide.hidden ? ' show="0"' : ''}><p:cSld><p:spTree>${TREE_START}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`,
      'application/vnd.openxmlformats-officedocument.presentationml.slide+xml']);

    if (slide.notes !== undefined) {
      const notesPath = `ppt/notesSlides/notesSlide${at + 1}.xml`;
      relate(made, path, `${REL}/notesSlide`, `../notesSlides/notesSlide${at + 1}.xml`);
      relate(made, notesPath, `${REL}/notesMaster`, '../notesMasters/notesMaster1.xml');
      relate(made, notesPath, `${REL}/slide`, `../slides/slide${at + 1}.xml`);
      const image = '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>';
      const text = textShape(3, 'Notes Placeholder 2', '<p:ph type="body" idx="1"/>', slide.notes.split('\n').map(line => textParagraph(line)));
      slideParts.push([notesPath, `${XML}<p:notes ${P_ROOT}><p:cSld><p:spTree>${TREE_START}${image}${text}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`,
        'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml']);
    }
  });

  const notesMasterId = withNotes ? relate(made, main, `${REL}/notesMaster`, 'notesMasters/notesMaster1.xml') : null;
  relate(made, main, `${REL}/theme`, 'theme/theme1.xml');
  part(made, main, `${XML}<p:presentation ${P_ROOT}>`
    + `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="${masterId}"/></p:sldMasterIdLst>`
    + (notesMasterId !== null ? `<p:notesMasterIdLst><p:notesMasterId r:id="${notesMasterId}"/></p:notesMasterIdLst>` : '')
    + (slideIds.length > 0 ? `<p:sldIdLst>${slideIds.join('')}</p:sldIdLst>` : '')
    + '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>');

  const background = '<p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>';
  part(made, 'ppt/slideMasters/slideMaster1.xml', `${XML}<p:sldMaster ${P_ROOT}><p:cSld>${background}<p:spTree>${TREE_START}</p:spTree></p:cSld>${COLOR_MAP}`
    + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
    'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml');
  relate(made, 'ppt/slideMasters/slideMaster1.xml', `${REL}/slideLayout`, '../slideLayouts/slideLayout1.xml');
  relate(made, 'ppt/slideMasters/slideMaster1.xml', `${REL}/theme`, '../theme/theme1.xml');
  part(made, 'ppt/slideLayouts/slideLayout1.xml', `${XML}<p:sldLayout ${P_ROOT} type="obj"><p:cSld name="Title and Content"><p:spTree>${TREE_START}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml');
  relate(made, 'ppt/slideLayouts/slideLayout1.xml', `${REL}/slideMaster`, '../slideMasters/slideMaster1.xml');
  part(made, 'ppt/theme/theme1.xml', themeXml(), 'application/vnd.openxmlformats-officedocument.theme+xml');
  if (withNotes) {
    part(made, 'ppt/notesMasters/notesMaster1.xml', `${XML}<p:notesMaster ${P_ROOT}><p:cSld>${background}<p:spTree>${TREE_START}</p:spTree></p:cSld>${COLOR_MAP}</p:notesMaster>`,
      'application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml');
    relate(made, 'ppt/notesMasters/notesMaster1.xml', `${REL}/theme`, '../theme/theme2.xml');
    part(made, 'ppt/theme/theme2.xml', themeXml(), 'application/vnd.openxmlformats-officedocument.theme+xml');
  }
  for (const [path, content, type] of slideParts) part(made, path, content, type);
  return finish(made, options);
}

// ---------------------------------------------------------------- zip

/** One entry for `writeZip`. The optional fields write things an honest zip writer never does. */
export interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** General purpose flags of the entry; bit 0 (the value 1) is "encrypted". */
  flags?: number;
  /** The unpacked size to declare, in place of the true one. */
  declaredSize?: number;
  /** Store the bytes without compression. */
  stored?: boolean;
  /** The compressed bytes to write, in place of the deflated `data` (which still gives the size and the checksum). */
  packed?: Uint8Array;
  /** The compression method to declare, in place of 0 (stored) or 8 (deflate). */
  method?: number;
  /** The checksum to declare, in place of that of `data`. */
  crc?: number;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(data: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of data) value = (CRC_TABLE[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/**
 * Writes a zip file from the entries, in order. It does no checks: two entries
 * can have one name, and `flags` and `declaredSize` are written as given. Use
 * it to make a package by hand when the builders do not give the case you need.
 */
export function writeZip(entries: ZipEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.name);
    const packed = entry.packed ?? (entry.stored ? entry.data : deflateSync(entry.data));
    const size = entry.declaredSize ?? entry.data.length;
    // Bit 11 says the name is UTF-8.
    const flags = (entry.flags ?? 0) | 0x0800;
    const local = new Uint8Array(30 + name.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, flags, true);
    view.setUint16(8, entry.method ?? (entry.stored ? 0 : 8), true);
    view.setUint16(12, 0x21, true); // 1 January 1980, the first date a zip can hold
    view.setUint32(14, entry.crc ?? crc32(entry.data), true);
    view.setUint32(18, packed.length, true);
    view.setUint32(22, size, true);
    view.setUint16(26, name.length, true);
    local.set(name, 30);

    const header = new Uint8Array(46 + name.length);
    const headerView = new DataView(header.buffer);
    headerView.setUint32(0, 0x02014b50, true);
    headerView.setUint16(4, 20, true);
    header.set(local.subarray(4, 30), 6);
    headerView.setUint32(42, offset, true);
    header.set(name, 46);

    chunks.push(local, packed);
    central.push(header);
    offset += local.length + packed.length;
  }
  const centralSize = central.reduce((total, header) => total + header.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true);
  return concat([...chunks, ...central, end]);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all;
}

// ---------------------------------------------------------------- OLE compound file

/**
 * An OLE compound file (the container of the old binary Office formats and of
 * an encrypted Office file) with one stream of 4096 bytes per name. The header,
 * the allocation table and the directory are as the format defines them, so a
 * reader that lists the streams finds these names.
 */
export function compoundFile(streamNames: string[]): Uint8Array {
  const SECTOR = 512;
  const STREAM_SECTORS = 8; // 4096 bytes: the smallest stream that is not kept in the mini stream
  const END = 0xfffffffe;
  const FREE = 0xffffffff;
  const directorySectors = Math.ceil((streamNames.length + 1) / 4);
  const firstStream = 1 + directorySectors;
  const total = firstStream + streamNames.length * STREAM_SECTORS;
  if (total > 128) throw new Error('compoundFile: too many streams for one allocation sector');
  const file = new Uint8Array(SECTOR * (1 + total));
  const view = new DataView(file.buffer);

  file.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  view.setUint16(24, 0x003e, true); // minor version
  view.setUint16(26, 3, true); // major version
  view.setUint16(28, 0xfffe, true); // byte order
  view.setUint16(30, 9, true); // sector size: 2^9
  view.setUint16(32, 6, true); // mini sector size: 2^6
  view.setUint32(44, 1, true); // allocation sectors
  view.setUint32(48, 1, true); // first directory sector
  view.setUint32(56, 4096, true); // mini stream cutoff
  view.setUint32(60, END, true); // no mini allocation table
  view.setUint32(68, END, true); // no more allocation sector lists
  view.setUint32(76, 0, true); // the allocation table is sector 0
  for (let at = 80; at < SECTOR; at += 4) view.setUint32(at, FREE, true);

  // Sector 0: the allocation table. Sector N of the file is at SECTOR * (N + 1).
  const table = SECTOR;
  for (let sector = 0; sector < 128; sector += 1) view.setUint32(table + sector * 4, FREE, true);
  view.setUint32(table, 0xfffffffd, true); // this sector holds the table
  for (let sector = 1; sector <= directorySectors; sector += 1) {
    view.setUint32(table + sector * 4, sector === directorySectors ? END : sector + 1, true);
  }
  streamNames.forEach((_, index) => {
    const start = firstStream + index * STREAM_SECTORS;
    for (let n = 0; n < STREAM_SECTORS; n += 1) view.setUint32(table + (start + n) * 4, n === STREAM_SECTORS - 1 ? END : start + n + 1, true);
  });

  // The directory: the root entry, then the streams as a chain of right siblings.
  const directory = SECTOR * 2;
  for (let entry = 0; entry < directorySectors * 4; entry += 1) {
    const at = directory + entry * 128;
    view.setUint32(at + 68, FREE, true);
    view.setUint32(at + 72, FREE, true);
    view.setUint32(at + 76, FREE, true);
  }
  const writeEntry = (index: number, name: string, type: number, start: number, size: number): void => {
    const at = directory + index * 128;
    for (let n = 0; n < name.length; n += 1) view.setUint16(at + n * 2, name.charCodeAt(n), true);
    view.setUint16(at + 64, (name.length + 1) * 2, true);
    file[at + 66] = type;
    file[at + 67] = 1; // black
    view.setUint32(at + 116, start, true);
    view.setUint32(at + 120, size, true);
  };
  writeEntry(0, 'Root Entry', 5, END, 0);
  if (streamNames.length > 0) view.setUint32(directory + 76, 1, true);
  streamNames.forEach((name, index) => {
    writeEntry(index + 1, name, 2, firstStream + index * STREAM_SECTORS, STREAM_SECTORS * SECTOR);
    if (index + 1 < streamNames.length) view.setUint32(directory + (index + 1) * 128 + 72, index + 2, true);
  });
  return file;
}
