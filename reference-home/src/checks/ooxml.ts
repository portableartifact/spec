// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Checks on Office Open XML files (specification: "Kinds", validity checks
// K-OOXML-1 to K-OOXML-4, and K-LIMIT-1), and their text as Markdown for a model to read
// (specification: "Operations", artifact_render).
//
// Every byte of such a file is hostile. Three things follow:
//
// - The zip directory is read by this file, not by a library, so that the
//   count of entries, the declared sizes, the encryption flags and the names
//   are checked before one byte is inflated. The real output is counted too,
//   and inflating stops at the limit, because a declared size can be false.
// - Where two readers could disagree about what the package holds (two
//   entries with one name, a name in the directory that differs from the name
//   at the data, two directories, two main parts), the file is refused. If
//   not, the checks could look at one part while an office program opens
//   another.
// - No function here throws. A check gives a failure; the Markdown gives a
//   part that says the file could not be read.

import { constants } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';
import { SaxesParser } from 'saxes';
import type { SaxesTagPlain } from 'saxes';
import { Fail as Refusal } from '../errors.ts';
import { EquationReader, joined } from './equation.ts';
import { XmlStructure } from './xml.ts';

export type OoxmlFormat = 'docx' | 'xlsx' | 'pptx';

export interface OoxmlProblem {
  rule: 'K-OOXML-1' | 'K-OOXML-2' | 'K-OOXML-3' | 'K-OOXML-4' | 'K-LIMIT-1';
  message: string;
}

export interface OoxmlLimits {
  /** The largest total size of the unpacked package, in bytes: `max_artifact_bytes` of the home. */
  maxUnpackedBytes: number;
  /** The largest number of entries in the package. */
  maxEntries: number;
}

/** One slide, one worksheet or one document as Markdown. `hidden` is there only for a slide or a worksheet that the file hides. */
export interface OoxmlPart {
  text: string;
  hidden?: boolean;
}

/** Bounds on the Markdown that `ooxmlToMarkdown` gives. Where one cuts the text, the text says so. */
export interface OoxmlMarkdownBounds {
  /**
   * The most parts (worksheets or slides). Without it, the number of entries that a file can have: a file with more
   * parts than that names some of them again and again.
   */
  maxParts: number;
  /** The most characters of one part. */
  maxPartChars: number;
  /** The most characters of all parts together. */
  maxTotalChars: number;
  /** The most rows of one table. For a worksheet, rows with no content are not counted. */
  maxRows: number;
  /** The most columns of one table. */
  maxColumns: number;
  /** The most characters of the text of one table cell, and of one formula. */
  maxCellChars: number;
}

export const OOXML_MARKDOWN_BOUNDS: Readonly<Omit<OoxmlMarkdownBounds, 'maxParts'>> = Object.freeze({
  maxPartChars: 100_000,
  maxTotalChars: 2_000_000,
  maxRows: 1000,
  maxColumns: 50,
  maxCellChars: 1000,
});

const FORMATS: readonly OoxmlFormat[] = ['docx', 'xlsx', 'pptx'];

/** The media type of the file, from the specification's table. */
const PACKAGE_TYPE: Record<OoxmlFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** The content type the main part must have: the one that is not macro-enabled and not a template. */
const MAIN_TYPE: Record<OoxmlFormat, string> = {
  docx: `${PACKAGE_TYPE.docx}.main+xml`,
  xlsx: `${PACKAGE_TYPE.xlsx}.main+xml`,
  pptx: `${PACKAGE_TYPE.pptx}.main+xml`,
};

const NAME: Record<OoxmlFormat, string> = {
  docx: 'word-processing document (.docx)',
  xlsx: 'spreadsheet (.xlsx)',
  pptx: 'presentation (.pptx)',
};

/** A media type without parameters, in lower case. */
function bare(type: string): string {
  return (type.split(';')[0] ?? '').trim().toLowerCase();
}

/** The format for a media type from the specification's table, or null. */
export function ooxmlFormatOf(mediaType: string): OoxmlFormat | null {
  const type = bare(mediaType);
  for (const format of FORMATS) if (PACKAGE_TYPE[format] === type) return format;
  return null;
}

// ------------------------------------------------------------- failures

type Rule = OoxmlProblem['rule'];

/** A failed check. Internal: the exported functions turn it into a result. */
class Fail extends Error {
  rule: Rule;
  constructor(rule: Rule, message: string) {
    super(message);
    this.rule = rule;
  }
}

/** An XML part that cannot be read. The message completes "…: it <message>". */
class XmlFail extends Error {}

/** An XML part with a structure that this home does not read (K-LIMIT-1). The message is whole sentences. */
class XmlTooComplex extends XmlFail {}

/** Thrown by an XML handler that has all it needs, to stop the parser early. */
const STOP = Symbol('stop');

/** What is left of the limits: one budget for a file and all the Office files that are embedded in it, at each level. */
interface Budget {
  entries: number;
  bytes: number;
  limits: OoxmlLimits;
}

/** The format of a package, or null for an embedded Office file that is none of the three formats (for example one slide). */
type PackageFormat = OoxmlFormat | null;

function notPackage(format: PackageFormat, why: string): Fail {
  if (format === null) return new Fail('K-OOXML-1', `This file is not a valid Office file: ${why}. Open it in an office program, save it again, and send that file.`);
  return new Fail('K-OOXML-1', `This file is not a valid ${NAME[format]}: ${why}. Open it in an office program, save it again as a ${NAME[format]}, and send that file.`);
}

function tooManyEntries(budget: Budget): Fail {
  return new Fail('K-OOXML-4', `This file has more than ${budget.limits.maxEntries} entries in its zip package, which is the limit of this home. Remove content (for example embedded files and unused pictures), then send the file again.`);
}

function tooLarge(budget: Budget): Fail {
  return new Fail('K-OOXML-4', `This file is larger than ${budget.limits.maxUnpackedBytes} bytes when it is unpacked, which is the limit of this home ("max_artifact_bytes"). Make it smaller (for example with smaller pictures), then send the file again.`);
}

/**
 * A name from the package, for a message. A name is hostile text that a person
 * and a model will read, so an unusual one is not repeated.
 */
function named(name: string): string {
  return /^[\w .\-/[\]()]{1,100}$/.test(name) ? `the part "${name}"` : 'a part with an unusual name';
}

// ------------------------------------------------------------------ zip

interface Entry {
  /** The name as the zip directory gives it. */
  name: string;
  /** The name with forward slashes, no leading slash, no percent-encoding, in lower case: two names that are equal in this form name one part. */
  key: string;
  /** 0 (stored) or 8 (deflate). */
  method: number;
  packed: number;
  /** The unpacked size the directory declares. */
  size: number;
  /** The CRC-32 of the unpacked data that the directory declares. */
  crc: number;
  /** Where the data starts in the file. */
  start: number;
  encrypted: boolean;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_END64 = 0x06064b50;
const SIG_LOCATOR64 = 0x07064b50;
/** Bits 0, 6 and 13 of the flags: encrypted, strong encryption, encrypted directory. */
const ENCRYPTION_FLAGS = 0x2041;
/** The compression method that WinZip writes for an entry it encrypted with AES. */
const METHOD_AES = 99;
/** Deflate expands data at most this many times. */
const DEFLATE_MOST = 1032;

const UTF8_NAME = new TextDecoder('utf-8');
const LATIN1_NAME = new TextDecoder('latin1');

function percentDecoded(text: string): string {
  if (!text.includes('%')) return text;
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function partKey(name: string): string {
  return percentDecoded(name).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

/**
 * Reads the zip directory and applies the limits to what it declares. Nothing
 * is inflated here. Throws K-OOXML-4 as soon as a limit is passed, and
 * K-OOXML-1 for a directory that cannot be followed. Names that two readers
 * could understand in different ways are given to `distrust`: the entries can
 * still be inflated, and K-OOXML-4 comes before that failure.
 */
function readDirectory(zip: Uint8Array, budget: Budget, format: PackageFormat, distrust: (fail: Fail) => void): Entry[] {
  const damaged = (): Fail => notPackage(format, 'its zip directory is damaged');
  if (zip.length < 22) throw notPackage(format, 'it is not a zip package');
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const u16 = (at: number): number => view.getUint16(at, true);
  const u32 = (at: number): number => view.getUint32(at, true);
  const u64 = (at: number): number => {
    const value = view.getBigUint64(at, true);
    // A number this large is over every limit; "infinite" keeps the comparisons simple.
    return value > BigInt(Number.MAX_SAFE_INTEGER) ? Infinity : Number(value);
  };

  let end = zip.length - 22;
  const lowest = Math.max(0, end - 0xffff);
  while (end >= lowest && u32(end) !== SIG_END) end -= 1;
  if (end < lowest) throw notPackage(format, 'it is not a zip package');
  if (end + 22 + u16(end + 20) > zip.length) throw damaged();
  // The comment of a zip can hold what looks like the end of a different zip.
  // Some readers take the first such record and some take the last.
  for (let earlier = end - 1; earlier >= lowest; earlier -= 1) {
    if (u32(earlier) === SIG_END && earlier + 22 + u16(earlier + 20) > end) throw notPackage(format, 'its zip package has two directories');
  }
  let count = u16(end + 10);
  let size = u32(end + 12);
  let at = u32(end + 16);
  if (u16(end + 8) !== count) throw damaged();
  /** Where the directory ends: at the record that follows it. */
  let stop = end;
  if (end >= 20 && u32(end - 20) === SIG_LOCATOR64) {
    const record = u64(end - 12);
    if (record + 56 > end || u32(record) !== SIG_END64) throw damaged();
    const old = { count, size, at };
    count = u64(record + 32);
    size = u64(record + 40);
    at = u64(record + 48);
    // A value of all ones means "see the Zip64 record". Any other value must say the same as that record.
    const agrees = (old.count === 0xffff || old.count === count) && (old.size === 0xffffffff || old.size === size) && (old.at === 0xffffffff || old.at === at);
    if (!agrees && count <= budget.entries) throw damaged();
    stop = record;
  }
  if (count > budget.entries) throw tooManyEntries(budget);
  budget.entries -= count;
  // Some readers stop at the count and others at the end of the directory, so the two must agree:
  // if not, an entry after the last counted one is seen by only some of them.
  if (at + size !== stop || at + count * 46 > stop) throw damaged();
  const directory = at;

  /** One record of the directory. Throws when there is none at `from`. */
  const recordAt = (from: number) => {
    if (from + 46 > stop || u32(from) !== SIG_CENTRAL) throw damaged();
    let packed = u32(from + 20);
    let size = u32(from + 24);
    const nameLength = u16(from + 28);
    const extraLength = u16(from + 30);
    let local = u32(from + 42);
    const nameAt = from + 46;
    const extraAt = nameAt + nameLength;
    const next = extraAt + extraLength + u16(from + 32);
    if (next > stop) throw damaged();

    if (size === 0xffffffff || packed === 0xffffffff || local === 0xffffffff) {
      // The real values are in the Zip64 extra field, in this order, only for the fields that are all ones.
      let field = extraAt;
      let found = false;
      while (field + 4 <= extraAt + extraLength && !found) {
        const fieldEnd = field + 4 + u16(field + 2);
        if (fieldEnd > extraAt + extraLength) throw damaged();
        if (u16(field) === 1) {
          let value = field + 4;
          const take = (): number => {
            if (value + 8 > fieldEnd) throw damaged();
            value += 8;
            return u64(value - 8);
          };
          if (size === 0xffffffff) size = take();
          if (packed === 0xffffffff) packed = take();
          if (local === 0xffffffff) local = take();
          found = true;
        }
        field = fieldEnd;
      }
      if (!found) throw damaged();
    }

    return { flags: u16(from + 8), method: u16(from + 10), crc: u32(from + 16), packed, size, local, nameLength, nameAt, extraAt, next };
  };

  // K-OOXML-4 comes before each other rule, so the declared sizes are added up before anything else about an entry is
  // judged. Only a directory that cannot be followed comes before it, because it gives no sizes to add up.
  let declared = 0;
  for (let index = 0, from = at; index < count; index += 1) {
    const record = recordAt(from);
    declared += record.size;
    if (declared > budget.bytes) throw tooLarge(budget);
    from = record.next;
  }

  const entries: Entry[] = [];
  const spans: { from: number; to: number }[] = [];
  const keys = new Set<string>();
  for (let index = 0; index < count; index += 1) {
    const { flags, method, crc, packed, size, local, nameLength, nameAt, extraAt, next } = recordAt(at);
    if (nameLength === 0) throw damaged();
    if (local + 30 > zip.length || u32(local) !== SIG_LOCAL) throw damaged();
    const encrypted = ((flags | u16(local + 6)) & ENCRYPTION_FLAGS) !== 0 || method === METHOD_AES;
    // An encrypted entry has a method and a size of its own, and it is not inflated: K-OOXML-2 refuses it later.
    if (!encrypted) {
      if (method !== 0 && method !== 8) throw notPackage(format, 'an entry of its zip package uses a compression method that an Office file does not permit');
      if (method === 0 && packed !== size) throw damaged();
      if (u16(local + 8) !== method) throw damaged();
    }
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + packed > zip.length) throw damaged();
    // A reader that walks the file from the start uses the name at the data;
    // a reader that uses the directory uses the name there. They must agree.
    let sameName = u16(local + 26) === nameLength;
    for (let n = 0; sameName && n < nameLength; n += 1) sameName = zip[local + 30 + n] === zip[nameAt + n];
    if (!sameName) distrust(notPackage(format, 'an entry of its zip package has two different names'));

    const name = (flags & 0x0800 ? UTF8_NAME : LATIN1_NAME).decode(zip.subarray(nameAt, extraAt));
    const key = partKey(name);
    if (keys.has(key)) distrust(notPackage(format, 'two entries of its zip package have the same name, or names that differ only by case'));
    keys.add(key);
    entries.push({ name, key, method, crc, packed, size, start, encrypted });
    spans.push({ from: local, to: start + packed });
    at = next;
  }
  if (at !== stop) throw damaged();
  // Entries that share their data make a small file cost the time of a very
  // large one, also when nothing comes out of the data that a limit could count.
  spans.sort((a, b) => a.from - b.from);
  spans.forEach((span, index) => {
    if (span.to > (spans[index + 1]?.from ?? directory)) throw notPackage(format, 'entries of its zip package overlap');
  });
  return entries;
}

/** An entry whose data is damaged. How much was inflated before the damage is not known. */
class Damaged extends Fail {}

/**
 * The bytes of an entry. The real output is taken from the budget. Throws
 * K-OOXML-4 as soon as the output passes what is left, however small the
 * declared size is.
 */
function unpack(zip: Uint8Array, entry: Entry, budget: Budget, format: PackageFormat): Uint8Array {
  const data = zip.subarray(entry.start, entry.start + entry.packed);
  if (entry.method === 0) {
    if (data.length > budget.bytes) throw tooLarge(budget);
    budget.bytes -= data.length;
    return whole(data, entry, format);
  }
  // Some writers give a folder the method "deflate" and no data at all.
  if (data.length === 0 && entry.size === 0) return data;
  let all: Uint8Array;
  try {
    all = inflateRawSync(data, {
      maxOutputLength: Math.max(1, Math.min(Math.floor(budget.bytes), constants.MAX_LENGTH)),
      chunkSize: Math.max(1024, Math.min(entry.size + 1, 1024 * 1024)),
    });
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
      budget.bytes = 0;
      throw tooLarge(budget);
    }
    budget.bytes = Math.max(0, budget.bytes - data.length * DEFLATE_MOST);
    throw new Damaged('K-OOXML-1', notPackage(format, `${named(entry.name)} of its zip package cannot be unpacked`).message);
  }
  if (all.length > budget.bytes) throw tooLarge(budget);
  budget.bytes -= all.length;
  // A size that is false but small is not a limit problem; it is a zip that readers do not agree on.
  if (all.length !== entry.size) throw notPackage(format, `${named(entry.name)} of its zip package does not have the size that the zip directory declares`);
  return whole(all, entry, format);
}

/** The data of an entry, when it has the checksum that the directory declares. If not, a zip tool tells that the file is damaged. */
function whole(data: Uint8Array, entry: Entry, format: PackageFormat): Uint8Array {
  if (crc32(data) !== entry.crc) throw notPackage(format, `${named(entry.name)} of its zip package does not have the checksum that the zip directory declares, so the file is damaged`);
  return data;
}

// ------------------------------------------------------------------ XML

type XmlEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';

/**
 * The encoding of an XML part, from its first bytes. An Office file permits
 * only UTF-8 and UTF-16. Any other encoding gives null: a part in an encoding
 * this code cannot follow could hide a DOCTYPE from it.
 */
function xmlEncoding(bytes: Uint8Array): XmlEncoding | null {
  const [a, b, c, d] = [bytes[0], bytes[1], bytes[2], bytes[3]];
  if (a === 0xff && b === 0xfe) return c === 0 && d === 0 ? null : 'utf-16le';
  if (a === 0xfe && b === 0xff) return 'utf-16be';
  if (a === 0 && b === 0) return null;
  if (a === 0x3c && b === 0) return c === 0 && d === 0 ? null : 'utf-16le';
  if (a === 0 && b === 0x3c) return 'utf-16be';
  if (a === 0x4c && b === 0x6f && c === 0xa7 && d === 0x94) return null;
  return 'utf-8';
}

function encodingAgrees(declared: string, real: XmlEncoding): boolean {
  const name = declared.toLowerCase().replace('utf8', 'utf-8').replace('utf16', 'utf-16');
  return real === 'utf-8' ? name === 'utf-8' : name === 'utf-16' || name === real;
}

const NO_DOCTYPE = 'has a DOCTYPE declaration, which an Office file must not have';
const WRONG_ENCODING = 'is not in UTF-8 or UTF-16';

interface XmlEvents {
  /** `name` is the local name: the namespace prefix is the writer's choice and is not used. */
  open?(name: string, tag: SaxesTagPlain): void;
  close?(name: string): void;
  text?(text: string): void;
}

/** The name of an element or an attribute without its namespace prefix. */
function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

/**
 * Parses one XML part and calls the handlers. Refuses a DOCTYPE, so no entity
 * is ever defined by the file. Throws XmlFail for a part that is not
 * well-formed, and XmlTooComplex for one that passes a limit on its structure,
 * because the parser holds each open element. Text that the parser reports is never put in a message.
 *
 * The parser does not resolve namespaces: when it does, each name costs a
 * walk up all open elements, and a part that nests elements very deep then
 * takes minutes. Elements are matched by local name, whatever the namespace.
 * For the checks that is the strict reading: an element in an unusual
 * namespace is still seen.
 */
function readXml(bytes: Uint8Array, events: XmlEvents): void {
  const encoding = xmlEncoding(bytes);
  if (encoding === null) throw new XmlFail(WRONG_ENCODING);
  const parser = new SaxesParser<{ xmlns: false; position: false }>({ xmlns: false, position: false });
  parser.on('error', () => {
    throw new XmlFail('is not well-formed XML');
  });
  parser.on('doctype', () => {
    throw new XmlFail(NO_DOCTYPE);
  });
  parser.on('xmldecl', declaration => {
    if (declaration.encoding !== undefined && !encodingAgrees(declaration.encoding, encoding)) throw new XmlFail(WRONG_ENCODING);
  });
  const structure = new XmlStructure(bytes.length);
  const within = (problem: string | null): void => {
    if (problem !== null) throw new XmlTooComplex(problem);
  };
  parser.on('attribute', () => within(structure.attribute()));
  parser.on('opentag', tag => {
    within(structure.open());
    events.open?.(localName(tag.name), tag);
  });
  parser.on('closetag', tag => {
    structure.close();
    events.close?.(localName(tag.name));
  });
  parser.on('text', text => events.text?.(text));
  parser.on('cdata', text => events.text?.(text));
  try {
    const decoder = new TextDecoder(encoding, { fatal: true });
    const step = 65536;
    for (let at = 0; at < bytes.length; at += step) parser.write(decoder.decode(bytes.subarray(at, at + step), { stream: true }));
    parser.write(decoder.decode());
    parser.close();
  } catch (error) {
    if (error === STOP) return;
    if (error instanceof XmlFail || error instanceof Fail) throw error;
    throw new XmlFail('is not valid XML text');
  }
}

/** The value of the attribute with this local name, whatever its prefix. */
function attr(tag: SaxesTagPlain, local: string): string | null {
  for (const name in tag.attributes) {
    if (localName(name) === local && !name.startsWith('xmlns:')) return tag.attributes[name] ?? null;
  }
  return null;
}

/**
 * The `r:id` of an element: the `id` attribute that has a prefix. An element
 * can also have a plain `id`, which is a different thing.
 */
function relationshipId(tag: SaxesTagPlain): string | null {
  for (const name in tag.attributes) {
    if (name.endsWith(':id') && !name.startsWith('xml:') && !name.startsWith('xmlns:')) return tag.attributes[name] ?? null;
  }
  return null;
}

function toInt(text: string | null | undefined): number | null {
  return text !== null && text !== undefined && /^[0-9]{1,9}$/.test(text) ? Number(text) : null;
}

// ------------------------------------------------- the parts of a package

interface Relationship {
  id: string;
  type: string;
  target: string;
  /** True when the target is not a part of this package. */
  external: boolean;
}

/**
 * A target that leaves the package whatever `TargetMode` says: an address with
 * a scheme (also a Windows drive), or a network path.
 */
const OUTSIDE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;

function readRelationships(bytes: Uint8Array): Relationship[] {
  const list: Relationship[] = [];
  readXml(bytes, {
    open(name, tag) {
      if (name !== 'Relationship') return;
      const mode = tag.attributes.TargetMode;
      const target = (tag.attributes.Target ?? '').trim();
      list.push({
        id: tag.attributes.Id ?? '',
        // The schema removes white space around an address, so an office program sees the type without it.
        type: (tag.attributes.Type ?? '').trim(),
        target,
        // Any mode other than the exact word "Internal" is taken as external: the safe reading of a value that is not in the schema.
        external: (mode !== undefined && mode !== 'Internal') || OUTSIDE_TARGET.test(target.replace(/[\u0000-\u0020]+/g, '')),
      });
    },
  });
  return list;
}

/** The last segment of a relationship type, in lower case: the transitional and the strict forms of a type end the same. */
function kindOf(relationshipType: string): string {
  return relationshipType.slice(relationshipType.lastIndexOf('/') + 1).toLowerCase();
}

/** The entry key of the relationships part of a part; `''` is the package. */
function relationshipsKey(source: string): string {
  const at = source.lastIndexOf('/');
  return `${source.slice(0, at + 1)}_rels/${source.slice(at + 1)}.rels`;
}

/** The entry key a relationship target names, from the part that holds the relationship. */
function resolveTarget(source: string, target: string): string {
  const path = percentDecoded(target.split(/[?#]/)[0] ?? '').replace(/\\/g, '/');
  const segments = path.startsWith('/') ? [] : source.split('/').slice(0, -1);
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments.join('/').toLowerCase();
}

interface ContentTypes {
  /** The content type of an entry, in lower case, or `''`. */
  of(key: string): string;
}

function readContentTypes(bytes: Uint8Array, format: PackageFormat): ContentTypes {
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  const set = (map: Map<string, string>, key: string, type: string): void => {
    // Two types for one part: an office program takes one, and it is not known which.
    if (map.has(key) && map.get(key) !== type) throw notPackage(format, '"[Content_Types].xml" gives two content types for the same part');
    map.set(key, type);
  };
  readXml(bytes, {
    open(name, tag) {
      const type = bare(tag.attributes.ContentType ?? '');
      if (name === 'Default') set(defaults, (tag.attributes.Extension ?? '').trim().toLowerCase(), type);
      else if (name === 'Override') set(overrides, partKey((tag.attributes.PartName ?? '').trim()), type);
    },
  });
  return {
    of(key) {
      const file = key.slice(key.lastIndexOf('/') + 1);
      const dot = file.lastIndexOf('.');
      return overrides.get(key) ?? (dot >= 0 ? defaults.get(file.slice(dot + 1)) : undefined) ?? '';
    },
  };
}

// --------------------------------------------------------------- checks

const COMPOUND_FILE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function isCompoundFile(bytes: Uint8Array): boolean {
  return COMPOUND_FILE.every((byte, index) => bytes[index] === byte);
}

/**
 * Whether an OLE compound file holds a stream of an encrypted Office file. The
 * names of the streams are in the directory of the file, as UTF-16 that ends
 * with a zero, in records of 128 bytes. The same words in the text of an old
 * binary document are not at the start of a record.
 */
function holdsEncryption(bytes: Uint8Array): boolean {
  const all = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return ['EncryptedPackage\0', 'EncryptionInfo\0'].some(name => {
    const word = Buffer.from(name, 'utf16le');
    for (let at = all.indexOf(word); at >= 0; at = all.indexOf(word, at + 1)) if (at % 128 === 0) return true;
    return false;
  });
}

const CONTENT_TYPES = '[content_types].xml';

/**
 * Whether the bytes are a zip that holds a "[Content_Types].xml", whatever the
 * name and the content type of the part that holds them say. It is a search
 * for the name and not a read of the zip directory, so that a package with a
 * damaged directory is also seen, and is then refused.
 */
function looksLikePackage(bytes: Uint8Array): boolean {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) return false;
  for (let at = 4; at < bytes.length; at += 1) {
    if (bytes[at] !== 0x5b) continue;
    let same = 1;
    while (same < CONTENT_TYPES.length) {
      const byte = bytes[at + same] ?? 0;
      if ((byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte) !== CONTENT_TYPES.charCodeAt(same)) break;
      same += 1;
    }
    if (same === CONTENT_TYPES.length) return true;
  }
  return false;
}

/** Embedded Office files are checked too, to this depth. Real files have one level (the data of a chart). */
const MAX_NESTING = 3;

const MACRO_NAME = /(^|\/)(vba(project|data)[^/]*|(intl)?macrosheets\/[^/]*)$/;
const MACRO_TYPE = /vbaproject|vbadata|macrosheet|macroenabled/;
const MACRO_RELATIONSHIPS = new Set(['vbaproject', 'vbaprojectsignature', 'wordvbadata', 'xlmacrosheet', 'xlintlmacrosheet']);
const OLE_NAME = /(^|\/)(embeddings\/[^/]*\.bin|oleobject[^/]*)$/;
const OLE_TYPE = /oleobject/;
const OLE_RELATIONSHIPS = new Set(['oleobject']);
const ACTIVEX_NAME = /(^|\/)activex\/[^/]*$/;
const ACTIVEX_TYPE = /activex/;
const ACTIVEX_RELATIONSHIPS = new Set(['control', 'activexcontrolbinary']);
/** The parts of one part that is written in pieces (OPC "interleaving"). Office programs do not write them. */
const PIECE_NAME = /\/\[\d+\](\.last)?\.piece$/;
const MACRO_FILE_ENDING = /\.(docm|dotm|xlsm|xltm|xlam|xlsb|pptm|potm|ppsm|ppam|sldm)$/;

function forbidden(what: 'macro' | 'ole' | 'activex', where: string): Fail {
  if (what === 'macro') {
    return new Fail('K-OOXML-2', `This file has a macro part (${where}). A home does not accept an Office file with macros. Save the file without macros, then send it again.`);
  }
  if (what === 'ole') {
    return new Fail('K-OOXML-2', `This file has an embedded OLE object (${where}). Remove the embedded object, or put a picture in its place, then send the file again.`);
  }
  return new Fail('K-OOXML-2', `This file has an ActiveX control (${where}). Remove the control, then send the file again.`);
}

/** A relationship type as text for a message: its last segment, when that is a plain word. */
function relationshipName(type: string): string {
  const last = type.slice(type.lastIndexOf('/') + 1);
  return /^[A-Za-z0-9]{1,40}$/.test(last) ? `a relationship of the type "${last}"` : 'a relationship';
}

function wrongMainType(format: OoxmlFormat, type: string): Fail {
  const other = FORMATS.find(item => MAIN_TYPE[item] === type);
  const has = type === '' ? 'has no content type'
    : /macroenabled/.test(type) ? 'has the content type of a macro-enabled file'
    : /template/.test(type) ? 'has the content type of a template'
    : /slideshow/.test(type) ? 'has the content type of a slide show (.ppsx)'
    : other ? `has the content type of a ${NAME[other]}`
    : 'has a content type that is not known here';
  return new Fail('K-OOXML-1', `The main part of this file ${has}, not that of a ${NAME[format]}. Save the file as a ${NAME[format]} (not as a template, and without macros), then send that file.`);
}

/** The exact types: a type that only looks like the hyperlink type gets no exception. */
const HYPERLINK_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink',
]);

/**
 * The four checks on one package. `format` is null for an embedded Office file
 * that is none of the three formats: K-OOXML-1 has no main part type for it,
 * and the other checks apply.
 */
function checkPackage(format: PackageFormat, zip: Uint8Array, budget: Budget, depth: number): void {
  if (format !== null && isCompoundFile(zip)) {
    // An office program writes a file with a password as an OLE compound file, not as a zip.
    if (holdsEncryption(zip)) {
      throw new Fail('K-OOXML-2', 'This file is encrypted (it has a password to open it). Remove the password in an office program, save the file, then send it again.');
    }
    throw new Fail('K-OOXML-1', `This file is in the old binary Office format, not a ${NAME[format]}. Open it in an office program, save it as a ${NAME[format]}, and send that file.`);
  }

  const held: { fail: Fail | null } = { fail: null };
  const hold = (fail: Fail): void => {
    if (fail.rule === 'K-OOXML-4' || fail instanceof Damaged) throw fail;
    if (!held.fail || fail.rule < held.fail.rule) held.fail = fail;
  };
  // K-OOXML-4 on what the directory declares, then K-OOXML-1 on the zip itself.
  const entries = readDirectory(zip, budget, format, hold);
  const byKey = new Map(entries.map(entry => [entry.key, entry]));
  const typesEntry = byKey.get(CONTENT_TYPES);
  // A plain zip that holds an Office file somewhere inside it is not itself an Office file.
  if (format === null && !typesEntry) return;

  // Every entry is now inflated, also those that no check reads: only the
  // real output shows the real size, and K-OOXML-4 is thrown at once. A
  // different failure that is found on the way is held until all entries are
  // inflated, so that a file over a limit gets K-OOXML-4 wherever in the file
  // its other faults are. The exception is data that cannot be inflated: such
  // a zip is as unreadable as one with a damaged directory, and the file is
  // refused at that point. Of the held failures, the first rule in the order of
  // the specification is given.
  const unreadable = (entry: Entry, error: unknown): Fail => {
    if (error instanceof Fail) return error;
    if (error instanceof XmlTooComplex) return new Fail('K-LIMIT-1', `This home cannot examine ${named(entry.name)} of this file. ${error.message} Then send the file again.`);
    return notPackage(format, `${named(entry.name)} ${error instanceof XmlFail ? error.message : 'cannot be read'}`);
  };

  let types: ContentTypes = { of: () => '' };
  if (!typesEntry) hold(notPackage(format, 'its zip package has no "[Content_Types].xml"'));
  else if (!typesEntry.encrypted) {
    try {
      types = readContentTypes(unpack(zip, typesEntry, budget, format), format);
    } catch (error) {
      hold(unreadable(typesEntry, error));
    }
  }

  if (entries.some(entry => PIECE_NAME.test(entry.key))) hold(notPackage(format, 'one of its parts is written in pieces, which an office program does not read'));

  const relationships = new Map<string, Relationship[]>();
  const embedded: Embedded[] = [];
  const compound: Entry[] = [];
  for (const entry of entries) {
    if (entry.encrypted) {
      // The data of such an entry is not deflate data, so it is not inflated.
      hold(new Fail('K-OOXML-2', 'This file has an encrypted entry in its zip package. Save the file without a password and without encryption, then send it again.'));
      continue;
    }
    if (entry === typesEntry) continue;
    const type = types.of(entry.key);
    const isRelationships = entry.key.endsWith('.rels');
    // A picture in SVG is content, not an XML part of the package format: it can have a DOCTYPE, and no check reads it.
    const isXml = isRelationships || /\.(xml|vml)$/.test(entry.key) || (/[+/]xml$/.test(type) && !type.startsWith('image/'));
    const innerFormat = ooxmlFormatOf(type) ?? FORMATS.find(other => entry.key.endsWith(`.${other}`)) ?? null;
    try {
      const bytes = unpack(zip, entry, budget, format);
      if (isRelationships) relationships.set(entry.key, readRelationships(bytes));
      // Read to its end, also when no other check needs it: each XML part is well-formed and has no DOCTYPE.
      else if (isXml) readXml(bytes, {});
      // The name and the content type are the choice of the writer, so the first bytes also count.
      if (innerFormat !== null || looksLikePackage(bytes)) embedded.push({ entry, bytes, format: innerFormat });
      else if (isCompoundFile(bytes)) compound.push(entry);
    } catch (error) {
      hold(unreadable(entry, error));
    }
  }
  // The embedded Office files take from the same budget, so they are inflated
  // before a different failure of this file is given.
  const inner = checkEmbedded(embedded, budget, depth);
  if (held.fail) throw held.fail;

  // K-OOXML-1: one main part, in the package, with the content type of the format.
  let mainEntry: Entry | undefined;
  if (format !== null) {
    const root = relationships.get('_rels/.rels');
    if (!root) throw notPackage(format, 'its zip package has no "_rels/.rels"');
    const mains = root.filter(relationship => kindOf(relationship.type) === 'officedocument');
    if (mains.length === 0) throw notPackage(format, '"_rels/.rels" names no main part');
    if (mains.length > 1) throw notPackage(format, '"_rels/.rels" names more than one main part');
    const main = mains[0];
    if (!main || main.external) throw notPackage(format, 'its main part is not in the file');
    const mainKey = resolveTarget('', main.target);
    mainEntry = byKey.get(mainKey);
    if (!mainEntry) throw notPackage(format, 'the main part that "_rels/.rels" names is not in the file');
    const mainType = types.of(mainEntry.key);
    if (mainType !== MAIN_TYPE[format]) throw wrongMainType(format, mainType);
  }

  // K-OOXML-2: by part name, by content type, by relationship type, then by the first bytes.
  for (const entry of entries) {
    const type = types.of(entry.key);
    const where = named(entry.name);
    if (entry !== mainEntry && (MACRO_NAME.test(entry.key) || MACRO_TYPE.test(type) || MACRO_FILE_ENDING.test(entry.key))) throw forbidden('macro', where);
    if (OLE_NAME.test(entry.key) || OLE_TYPE.test(type)) throw forbidden('ole', where);
    if (ACTIVEX_NAME.test(entry.key) || ACTIVEX_TYPE.test(type)) throw forbidden('activex', where);
  }
  for (const [key, list] of relationships) {
    const where = `a relationship in ${named(byKey.get(key)?.name ?? '')}`;
    for (const relationship of list) {
      const kind = kindOf(relationship.type);
      if (MACRO_RELATIONSHIPS.has(kind)) throw forbidden('macro', where);
      if (OLE_RELATIONSHIPS.has(kind)) throw forbidden('ole', where);
      if (ACTIVEX_RELATIONSHIPS.has(kind)) throw forbidden('activex', where);
    }
  }

  // An OLE compound file is an OLE object under any name, also an Office file in the old binary format, which can hold macros.
  for (const entry of compound) throw forbidden('ole', named(entry.name));

  // K-OOXML-3: only a hyperlink can point out of the package.
  for (const [key, list] of relationships) {
    for (const relationship of list) {
      if (!relationship.external || HYPERLINK_TYPES.has(relationship.type)) continue;
      throw new Fail('K-OOXML-3', `This file has a link to content outside the file that is not a hyperlink: ${relationshipName(relationship.type)} in ${named(byKey.get(key)?.name ?? '')}. `
        + 'Put the content in the file (for example embed the picture) or remove the link (for example a linked template or a link to another workbook), then send the file again.');
    }
  }

  if (inner) throw inner;
}

interface Embedded {
  entry: Entry;
  bytes: Uint8Array;
  format: PackageFormat;
}

/**
 * Checks the Office files that are embedded in one package, and gives the
 * first failure or null. Their content and their entries count in the limits
 * of the file that holds them, so K-OOXML-4 is thrown at once.
 */
function checkEmbedded(embedded: Embedded[], budget: Budget, depth: number): Fail | null {
  let first: Fail | null = null;
  for (const item of embedded) {
    if (depth >= MAX_NESTING) {
      return new Fail('K-LIMIT-1', `This file has Office files embedded in each other more than ${MAX_NESTING} levels deep, which is more than this home unpacks. Remove the embedded files, then send the file again.`);
    }
    try {
      checkPackage(item.format, item.bytes, budget, depth + 1);
    } catch (error) {
      if (!(error instanceof Fail)) throw error;
      if (error.rule === 'K-OOXML-4') throw depth > 0 ? error : new Fail(error.rule, `${error.message} The limit is for the file and all the Office files that are embedded in it together.`);
      first ??= new Fail(error.rule, `The Office file embedded as ${named(item.entry.name)} is not acceptable. ${error.message}`);
      // What the damaged data would unpack to is not known, so the budget tells nothing about the files after it.
      if (error instanceof Damaged) return first;
    }
  }
  return first;
}

/**
 * K-OOXML-1 to K-OOXML-4 and K-LIMIT-1. Null when the file passes them. Never throws on hostile input.
 *
 * The first failure in the order of the specification is given, with one
 * exception that safety needs: K-OOXML-4 is given as soon as a limit is
 * passed, before the rest of the file is read, also when a different rule
 * fails too. Only a file that is not a zip package a reader can follow (a
 * damaged directory or damaged compressed data, or an OLE compound file)
 * fails before that. A failure of the file comes before a failure of an Office
 * file that is embedded in it, whatever the name and content type of that one
 * say. The limits apply to what the zip directory declares and to what the data
 * really inflates to; a file at exactly a limit passes. There is one total for
 * the file and all the Office files in it, to `MAX_NESTING` levels; a file with
 * more levels fails K-LIMIT-1.
 *
 * Time and memory: each byte is inflated one time at most (no two entries share
 * data), to `maxUnpackedBytes` of output together.
 */
export function checkOoxml(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits): OoxmlProblem | null {
  return examineOoxml(format, bytes, limits).problem;
}

/** The answer of `checkOoxml`, and what the check cost: the entries and the unpacked bytes of the file and of all the Office files in it. */
export interface OoxmlExamined {
  problem: OoxmlProblem | null;
  entries: number;
  bytes: number;
}

/** The same check, for a caller that has one total for many files. */
export function examineOoxml(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits): OoxmlExamined {
  const budget: Budget = { entries: limits.maxEntries, bytes: limits.maxUnpackedBytes, limits };
  let problem: OoxmlProblem | null = null;
  try {
    checkPackage(format, bytes, budget, 0);
  } catch (error) {
    const fail = error instanceof Fail ? error : notPackage(format, 'it cannot be read');
    problem = { rule: fail.rule, message: fail.message };
  }
  return { problem, entries: limits.maxEntries - budget.entries, bytes: limits.maxUnpackedBytes - budget.bytes };
}

// ------------------------------------------------------------- Markdown
//
// The text is for a model and it is untrusted. Text from the file can never
// make Markdown structure: every character that could start a link, an image,
// a code span, a table cell, emphasis, HTML or a block is escaped. So a
// heading, a table row, a "Notes" label and a "[Cut: …]" notice in the output
// are always from this code. A line break inside a paragraph or a cell is
// written as `<br>`, so each block is one line.

interface Out {
  text: string;
  last: 'item' | 'block' | null;
  /** The depth of the last list item, or -1 after a block that is not one. */
  depth: number;
  /** True when something did not fit. */
  cut: boolean;
  max: number;
}

function newOut(max: number, start = ''): Out {
  return { text: start, last: start === '' ? null : 'block', depth: -1, cut: false, max };
}

function note(text: string): string {
  return `*[${text}]*`;
}

/**
 * Marks of this code in the text of a paragraph or a cell: the start and the
 * end of a superscript and of a subscript, and an equation that cannot be
 * written. `inline` makes markup of them, after it escapes the text of the
 * file. The file cannot make one: `unmarked` takes these characters out of its text.
 */
const MARKS = { sup: ['\u0001', '\u0002'], sub: ['\u0003', '\u0004'], equation: '\u0005' } as const;

type Raised = 'sup' | 'sub' | null;

/** Text of the file with no character that is a mark. XML 1.0 has no such characters, but XML 1.1 has. */
function unmarked(text: string): string {
  return text.replace(/[\u0001-\u0005]/g, '');
}

/** Adds text of the file, as a superscript or a subscript when the run is one: without that, 10 with the exponent 6 is "106". */
function withText(raw: string, text: string, raised: Raised): string {
  const plain = unmarked(text);
  if (raised === null || plain.trim() === '') return raw + plain;
  const [start, end] = MARKS[raised];
  // Two runs side by side are one superscript.
  return raw.endsWith(end) ? raw.slice(0, -1) + plain + end : raw + start + plain + end;
}

/** Adds an equation that `EquationReader` read. */
function withEquation(raw: string, equation: string | null): string {
  return equation === null ? raw + MARKS.equation : joined(raw, unmarked(equation));
}

/** Text from the file with white space made plain. A line break stays as `\n`, and so do the marks. */
function tidy(raw: string): string {
  return raw
    .replace(/\u000b/g, '\n')
    .replace(/[\u0000\u0006-\u0008\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .join('\n')
    // Long runs go first: the search for a run at the end takes quadratic time on a long run that is not at the end.
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

/** The first `max` characters, never half of a character pair. A superscript or a subscript that is cut gets its end. */
function clip(raw: string, max: number): string {
  if (max <= 0) return '';
  if (raw.length <= max) return raw;
  const code = raw.charCodeAt(max - 1);
  const cut = raw.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
  for (const [start, end] of [MARKS.sup, MARKS.sub]) if (cut.lastIndexOf(start) > cut.lastIndexOf(end)) return cut + end;
  return cut;
}

const MARKUP: Readonly<Record<string, string>> = {
  [MARKS.sup[0]]: '<sup>', [MARKS.sup[1]]: '</sup>', [MARKS.sub[0]]: '<sub>', [MARKS.sub[1]]: '</sub>', [MARKS.equation]: '*[Equation: see the file]*',
};

/** Escapes text for use inside a paragraph, a heading, a list item or a table cell. */
function inline(raw: string): string {
  return raw
    .replace(/[\\`*_[\]<>|~$]/g, '\\$&')
    .replace(/&(?=#?\w{1,32};)/g, '\\&')
    .replace(/\n/g, '<br>')
    .replace(/[\u0001-\u0005]/g, mark => MARKUP[mark] ?? '');
}

/** Escapes what would make escaped text start a different kind of block. */
function atBlockStart(text: string): string {
  if (/^[#+=-]/.test(text)) return `\\${text}`;
  return text.replace(/^(\d{1,9})([.)])/, '$1\\$2');
}

/** Escaped text for the line of a heading. A run of `#` at the end would be taken as the closing mark of the heading. */
function headingText(raw: string): string {
  const text = inline(raw.replace(/\n/g, ' '));
  let end = text.length;
  while (end > 0 && text[end - 1] === '#') end -= 1;
  return atBlockStart(end < text.length ? `${text.slice(0, end)}\\${text.slice(end)}` : text);
}

/**
 * Text in a code span, for a table cell. Used for formulas, so that `*`, `$`
 * and `_` stay readable. Each line break becomes one space, because a cell is
 * one line. Other white space stays: in a string of a formula it has a meaning.
 */
function codeSpan(raw: string): string {
  const text = raw.replace(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/g, ' ').replace(/\|/g, '\\|');
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * Adds one block of text from the file. A block that does not fit is cut to
 * what fits, and parsing stops.
 */
function put(out: Out, prefix: string, raw: string, kind: 'item' | 'block', heading = false): void {
  const gap = out.text === '' ? '' : out.last === 'item' && kind === 'item' ? '\n' : '\n\n';
  const render = (text: string): string => prefix + (heading ? headingText(text) : atBlockStart(inline(text)));
  const block = render(raw);
  const room = out.max - out.text.length - gap.length;
  if (block.length <= room) {
    out.text += gap + block;
    out.last = kind;
    if (kind === 'block') out.depth = -1;
    return;
  }
  // Each character becomes four at most ("<br>"), so this piece is sure to fit. A mark becomes more, so with marks there can be a second cut.
  let most = Math.floor((room - prefix.length - 3) / 4);
  let piece = tidy(clip(raw, most));
  while (piece !== '' && render(piece).length >= room) piece = tidy(clip(raw, (most = Math.floor(most / 2))));
  if (piece !== '') out.text += `${gap}${render(piece)}…`;
  out.cut = true;
  throw STOP;
}

/**
 * Adds one list item. An item is never more than one level below the item
 * before it, and the first item of a list is at the top level: a line that
 * starts with four spaces and has no list above it would be a code block.
 */
function putItem(out: Out, depth: number, marker: string, raw: string): void {
  const shown = Math.min(depth, out.last === 'item' ? out.depth + 1 : 0);
  put(out, '    '.repeat(shown) + marker, raw, 'item');
  out.depth = shown;
}

/** Adds text made by this code (a heading, a label, a notice). It always fits: the bound is for text from the file. */
function putOwn(out: Out, text: string): void {
  out.text += (out.text === '' ? '' : '\n\n') + text;
  out.last = 'block';
  out.depth = -1;
}

function row(cells: string[]): string {
  return `| ${cells.join(' | ')} |`;
}

/**
 * Adds a table of cells that are already escaped; the first row is the header
 * row. Rows that do not fit are left out, and parsing stops.
 */
function putTable(out: Out, rows: string[][]): void {
  const header = rows[0];
  if (!header || header.length === 0) return;
  const lines = [row(header), row(header.map(() => '---'))];
  let room = out.max - out.text.length - 2 - lines.reduce((total, line) => total + line.length + 1, 0);
  let full = room < 0;
  for (let index = 1; index < rows.length && !full; index += 1) {
    const line = row(rows[index] ?? []);
    room -= line.length + 1;
    if (room < 0) full = true;
    else lines.push(line);
  }
  if (!full || lines.length > 2) putOwn(out, lines.join('\n'));
  if (full) {
    out.cut = true;
    throw STOP;
  }
}

/** Rows of raw text as rows of escaped cells, all of one width. */
function tableCells(rows: string[][], bounds: OoxmlMarkdownBounds): { cells: string[][]; moreColumns: boolean } {
  let widest = 0;
  for (const cells of rows) widest = Math.max(widest, cells.length);
  const width = Math.min(widest, bounds.maxColumns);
  const cell = (raw: string): string => inline(clip(raw, bounds.maxCellChars)) + (raw.length > bounds.maxCellChars ? '…' : '');
  return {
    cells: rows.map(cells => Array.from({ length: width }, (_, index) => cell(cells[index] ?? ''))),
    moreColumns: widest > width,
  };
}

function cutNotes(out: Out, bounds: OoxmlMarkdownBounds, moreRows: boolean, moreColumns: boolean): void {
  if (moreRows) putOwn(out, note(`Cut: a table here has more than ${bounds.maxRows} rows. Only the first ${bounds.maxRows} are shown.`));
  if (moreColumns) putOwn(out, note(`Cut: a table here has more than ${bounds.maxColumns} columns. Only the first ${bounds.maxColumns} are shown.`));
  if (out.cut) putOwn(out, note(`Cut: this part is longer than the ${out.max} characters that can be shown here. The rest is not shown.`));
}

/** A package opened for reading parts one at a time, under the limits. */
interface Pack {
  format: OoxmlFormat;
  zip: Uint8Array;
  byKey: Map<string, Entry>;
  budget: Budget;
  bounds: OoxmlMarkdownBounds;
  /** Characters still permitted for all parts together. */
  charsLeft: number;
}

/** The bytes of a part, or null when it is not there. Read a part one time only: each read is taken from the budget. */
function readPart(pack: Pack, key: string | null): Uint8Array | null {
  const entry = key === null ? undefined : pack.byKey.get(key);
  if (!entry) return null;
  if (entry.encrypted) throw new XmlFail('is encrypted');
  return unpack(pack.zip, entry, pack.budget, pack.format);
}

function relationshipsOf(pack: Pack, source: string): Relationship[] {
  const bytes = readPart(pack, relationshipsKey(source));
  return bytes ? readRelationships(bytes) : [];
}

/** Relationships by identifier; the first one counts. */
function byIdentifier(relationships: Relationship[]): Map<string | null, Relationship> {
  const map = new Map<string | null, Relationship>();
  for (const item of relationships) if (item.id !== '' && !map.has(item.id)) map.set(item.id, item);
  return map;
}

function targetOf(source: string, relationship: Relationship | undefined): string | null {
  return relationship && !relationship.external ? resolveTarget(source, relationship.target) : null;
}

/** Runs a reader of file content; a part that is not well-formed gives what was read up to the fault. Returns false then. */
function lenient(read: () => void): boolean {
  try {
    read();
    return true;
  } catch (error) {
    if (error instanceof XmlFail) return false;
    throw error;
  }
}

// docx

interface DocxStyle {
  /** Superscript or subscript, for a style of characters. */
  raised?: Raised;
  name: string;
  basedOn: string | null;
  outline: number | null;
  numId: string | null;
  ilvl: number;
}

function readStyles(bytes: Uint8Array | null): Map<string, DocxStyle> {
  const styles = new Map<string, DocxStyle>();
  if (!bytes) return styles;
  const state: { id: string | null; style: DocxStyle | null } = { id: null, style: null };
  lenient(() => readXml(bytes, {
    open(name, tag) {
      if (name === 'style') {
        const type = attr(tag, 'type');
        state.id = attr(tag, 'styleId');
        state.style = type === null || type === 'paragraph' || type === 'character' ? { name: '', basedOn: null, outline: null, numId: null, ilvl: 0 } : null;
        return;
      }
      const style = state.style;
      if (!style) return;
      if (name === 'name') style.name = attr(tag, 'val') ?? '';
      else if (name === 'basedOn') style.basedOn = attr(tag, 'val');
      else if (name === 'outlineLvl') style.outline = toInt(attr(tag, 'val'));
      else if (name === 'numId') style.numId = attr(tag, 'val');
      else if (name === 'ilvl') style.ilvl = toInt(attr(tag, 'val')) ?? 0;
      else if (name === 'vertAlign') style.raised = raisedBy(tag);
    },
    close(name) {
      if (name !== 'style') return;
      if (state.id !== null && state.style && styles.size < 5000) styles.set(state.id, state.style);
      state.id = null;
      state.style = null;
    },
  }));
  return styles;
}

/** The value of a `vertAlign` element, in a document and in a workbook. */
function raisedBy(tag: SaxesTagPlain): Raised {
  const value = attr(tag, 'val');
  return value === 'superscript' ? 'sup' : value === 'subscript' ? 'sub' : null;
}

/** Whether a style of characters, or a style that it is based on, raises or lowers the text. */
function raisedByStyle(styles: Map<string, DocxStyle>, id: string | null): Raised {
  for (let at = id, hop = 0; at !== null && hop < 12; hop += 1) {
    const style = styles.get(at);
    if (!style) return null;
    if (style.raised !== undefined) return style.raised;
    at = style.basedOn;
  }
  return null;
}

/** The heading level that a style name means. The name in the file is the English one in every language of the interface. */
function headingOfName(name: string): number | null {
  const match = /^heading ?([1-9])$/i.exec(name.trim());
  if (match) return Number(match[1]);
  return /^title$/i.test(name.trim()) ? 1 : null;
}

interface StyleFacts {
  level: number | null;
  numId: string | null;
  ilvl: number;
  /** A list that only the name of the style shows, when the file has no style table. */
  list: 'bullet' | 'number' | null;
}

function styleFacts(styles: Map<string, DocxStyle>, id: string | null): StyleFacts {
  const facts: StyleFacts = { level: null, numId: null, ilvl: 0, list: null };
  let at = id;
  for (let hop = 0; at !== null && hop < 12; hop += 1) {
    const style = styles.get(at);
    if (!style) {
      facts.level ??= headingOfName(at);
      if (facts.numId === null) facts.list = /^list ?bullet/i.test(at) ? 'bullet' : /^list ?number/i.test(at) ? 'number' : null;
      break;
    }
    facts.level ??= headingOfName(style.name) ?? (style.outline !== null && style.outline <= 8 ? style.outline + 1 : null);
    if (facts.numId === null && style.numId !== null) {
      facts.numId = style.numId;
      facts.ilvl = style.ilvl;
    }
    at = style.basedOn;
  }
  return facts;
}

/** Whether a list level has bullets (true) or numbers (false). */
type BulletTest = (numId: string, ilvl: number) => boolean;

function readNumbering(bytes: Uint8Array | null): BulletTest {
  const formats = new Map<string, Map<number, string>>();
  const abstractOf = new Map<string, string>();
  if (bytes) {
    const state: { abstract: string | null; level: number | null; num: string | null } = { abstract: null, level: null, num: null };
    lenient(() => readXml(bytes, {
      open(name, tag) {
        if (name === 'abstractNum') state.abstract = attr(tag, 'abstractNumId');
        else if (name === 'num') state.num = attr(tag, 'numId');
        else if (name === 'lvl') state.level = toInt(attr(tag, 'ilvl'));
        else if (name === 'abstractNumId' && state.num !== null && abstractOf.size < 5000) abstractOf.set(state.num, attr(tag, 'val') ?? '');
        else if (name === 'numFmt' && state.abstract !== null && state.level !== null && formats.size < 5000) {
          const levels = formats.get(state.abstract) ?? new Map<number, string>();
          formats.set(state.abstract, levels);
          levels.set(state.level, attr(tag, 'val') ?? '');
        }
      },
      close(name) {
        if (name === 'abstractNum') state.abstract = null;
        else if (name === 'num') state.num = null;
        else if (name === 'lvl') state.level = null;
      },
    }));
  }
  return (numId, ilvl) => {
    const format = formats.get(abstractOf.get(numId) ?? '')?.get(ilvl);
    return format === undefined || format === 'bullet' || format === 'none';
  };
}

/**
 * Subtrees of a document that hold no text of the document as it is now:
 * the fallback copy of a drawing, old properties and deleted or moved-away
 * text of tracked changes, and phonetic guide text.
 */
const DOCX_SKIPPED = new Set(['Fallback', 'pPrChange', 'rPrChange', 'del', 'moveFrom', 'rt']);

interface TextTable {
  rows: string[][];
  row: string[] | null;
  cell: string[] | null;
  span: number;
  moreRows: boolean;
}

function newTable(): TextTable {
  return { rows: [], row: null, cell: null, span: 1, moreRows: false };
}

function closeCell(table: TextTable, bounds: OoxmlMarkdownBounds): void {
  if (!table.row || !table.cell) return;
  // No more text is kept than can be shown: in tables nested very deep, each level would copy all of it again.
  const content = clip(table.cell.join('\n'), bounds.maxCellChars + 1);
  // One more than the bound is kept, so that the cut is seen and said.
  for (let n = 0; n < table.span && table.row.length <= bounds.maxColumns; n += 1) table.row.push(n === 0 ? content : '');
  table.cell = null;
}

function closeRow(table: TextTable, bounds: OoxmlMarkdownBounds): void {
  if (!table.row) return;
  if (table.rows.length < bounds.maxRows) table.rows.push(table.row);
  else table.moreRows = true;
  table.row = null;
}

function docxMarkdown(pack: Pack): string[] {
  const bounds = pack.bounds;
  const main = mainPart(pack);
  const bytes = readPart(pack, main);
  if (main === null || !bytes) throw new XmlFail('has no main part');
  const relationships = relationshipsOf(pack, main);
  const related = (kind: string): Uint8Array | null =>
    readPart(pack, targetOf(main, relationships.find(relationship => kindOf(relationship.type) === kind)));
  const styles = readStyles(related('styles'));
  const isBullet = readNumbering(related('numbering'));

  interface Paragraph { raw: string; style: string | null; numId: string | null; ilvl: number; outline: number | null }
  const out = newOut(Math.min(bounds.maxPartChars, pack.charsLeft));
  const paragraphs: Paragraph[] = [];
  const tables: TextTable[] = [];
  const counters = new Map<string, number[]>();
  const state: { skip: number; inText: boolean; inProperties: boolean; raised: Raised; equation: EquationReader | null; moreRows: boolean; moreColumns: boolean } =
    { skip: 0, inText: false, inProperties: false, raised: null, equation: null, moreRows: false, moreColumns: false };

  const emit = (paragraph: Paragraph, raw: string): void => {
    const facts = styleFacts(styles, paragraph.style);
    const level = paragraph.outline !== null && paragraph.outline <= 8 ? paragraph.outline + 1 : facts.level;
    if (level !== null) {
      put(out, `${'#'.repeat(Math.min(level, 6))} `, raw, 'block', true);
      return;
    }
    const numId = paragraph.numId ?? facts.numId;
    const depth = Math.min(paragraph.numId !== null ? paragraph.ilvl : facts.ilvl, 8);
    // The number "0" turns off the list that a style gives.
    const list = numId !== null ? (numId === '0' ? null : isBullet(numId, depth) ? 'bullet' : 'number') : facts.list;
    if (list === null) {
      put(out, '', raw, 'block');
      return;
    }
    let marker = '- ';
    if (list === 'number') {
      const counts = counters.get(numId ?? '') ?? [];
      counters.set(numId ?? '', counts);
      counts[depth] = (counts[depth] ?? 0) + 1;
      counts.length = depth + 1;
      marker = `${counts[depth]}. `;
    }
    putItem(out, depth, marker, raw);
  };

  const complete = lenient(() => readXml(bytes, {
    open(name, tag) {
      if (state.skip > 0) {
        state.skip += 1;
        return;
      }
      if (DOCX_SKIPPED.has(name)) {
        state.skip = 1;
        return;
      }
      if (state.equation || name === 'oMath') {
        state.equation ??= new EquationReader();
        state.equation.start(name, attr(tag, 'val'));
        return;
      }
      const paragraph = paragraphs[paragraphs.length - 1];
      const table = tables[tables.length - 1];
      const add = (text: string): void => {
        if (paragraph && paragraph.raw.length < bounds.maxPartChars) paragraph.raw = withText(paragraph.raw, text, state.raised);
      };
      if (name === 'p') {
        paragraphs.push({ raw: '', style: null, numId: null, ilvl: 0, outline: null });
        state.inProperties = false;
      } else if (name === 'pPr') state.inProperties = paragraph !== undefined;
      else if (state.inProperties && paragraph) {
        if (name === 'pStyle') paragraph.style = attr(tag, 'val');
        else if (name === 'numId') paragraph.numId = attr(tag, 'val');
        else if (name === 'ilvl') paragraph.ilvl = toInt(attr(tag, 'val')) ?? 0;
        else if (name === 'outlineLvl') paragraph.outline = toInt(attr(tag, 'val'));
      } else if (name === 'r') state.raised = null;
      else if (name === 'rStyle') state.raised = raisedByStyle(styles, attr(tag, 'val'));
      else if (name === 'vertAlign') state.raised = raisedBy(tag);
      else if (name === 't') state.inText = paragraph !== undefined;
      else if (name === 'tab') add(' ');
      else if (name === 'br' || name === 'cr') add('\n');
      else if (name === 'noBreakHyphen') add('-');
      else if (name === 'tbl') tables.push(newTable());
      else if (name === 'tr' && table) table.row = [];
      else if (name === 'tc' && table) {
        table.cell = [];
        table.span = 1;
      } else if (name === 'gridSpan' && table?.cell) table.span = Math.max(1, toInt(attr(tag, 'val')) ?? 1);
    },
    text(text) {
      const paragraph = paragraphs[paragraphs.length - 1];
      if (state.equation && state.skip === 0) state.equation.text(text);
      else if (state.inText && state.skip === 0 && paragraph && paragraph.raw.length < bounds.maxPartChars) paragraph.raw = withText(paragraph.raw, text.replace(/[\t\r\n]+/g, ' '), state.raised);
    },
    close(name) {
      if (state.skip > 0) {
        state.skip -= 1;
        return;
      }
      if (state.equation) {
        const { done, text } = state.equation.end();
        const paragraph = paragraphs[paragraphs.length - 1];
        if (done) state.equation = null;
        if (done && paragraph && paragraph.raw.length < bounds.maxPartChars) paragraph.raw = withEquation(paragraph.raw, text);
        return;
      }
      const table = tables[tables.length - 1];
      if (name === 't') state.inText = false;
      else if (name === 'r') state.raised = null;
      // Each equation of a group is on a line of its own.
      else if (name === 'oMathPara') paragraphs[paragraphs.length - 1]!.raw += '\n';
      else if (name === 'pPr') state.inProperties = false;
      else if (name === 'p') {
        const paragraph = paragraphs.pop();
        if (!paragraph) return;
        const raw = tidy(paragraph.raw);
        if (raw === '') return;
        // Text in a cell is plain: a heading or a list inside a table cell cannot be written in a Markdown table.
        if (table?.cell) table.cell.push(raw);
        else emit(paragraph, raw);
      } else if (name === 'tc' && table) closeCell(table, bounds);
      else if (name === 'tr' && table) closeRow(table, bounds);
      else if (name === 'tbl') {
        const done = tables.pop();
        if (!done) return;
        const parent = tables[tables.length - 1];
        state.moreRows ||= done.moreRows;
        if (parent?.cell) {
          // A table in a cell: its text stays in the cell, one row per line.
          for (const cells of done.rows) parent.cell.push(cells.filter(cell => cell !== '').join(' / '));
          return;
        }
        const made = tableCells(done.rows, bounds);
        state.moreColumns ||= made.moreColumns;
        putTable(out, made.cells);
      }
    },
  }));

  if (out.text === '' && complete) return [note('This document has no text.')];
  cutNotes(out, bounds, state.moreRows, state.moreColumns);
  if (!complete) putOwn(out, note('The rest of this document is not well-formed and could not be read.'));
  return [out.text];
}

/** The entry key of the main part, from the root relationships. */
function mainPart(pack: Pack): string | null {
  const root = relationshipsOf(pack, '');
  return targetOf('', root.find(relationship => kindOf(relationship.type) === 'officedocument'));
}

// xlsx

function columnName(column: number): string {
  let name = '';
  for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** The column and the row of a cell reference such as `B7`, counted from 1, or null. */
function parseReference(reference: string | undefined): { column: number; row: number } | null {
  const match = /^\$?([A-Za-z]{1,3})\$?([0-9]{1,7})$/.exec(reference ?? '');
  if (!match) return null;
  let column = 0;
  for (const letter of (match[1] ?? '').toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
  const rowNumber = Number(match[2]);
  return column >= 1 && column <= 16384 && rowNumber >= 1 && rowNumber <= 1048576 ? { column, row: rowNumber } : null;
}

const LAST_COLUMN = 16384;
const LAST_ROW = 1048576;

/** The number of a column name, or null when a worksheet has no such column. */
function columnNumber(name: string): number | null {
  return parseReference(`${name}1`)?.column ?? null;
}

/**
 * The pieces of a formula that decide what is a reference: a string, a quoted
 * sheet name, the part in square brackets (a table column, or the number of a
 * different workbook), a range of full columns or full rows, and a word.
 */
const FORMULA_PIECE = /"(?:[^"]|"")*"|'(?:[^']|'')*'|\[(?:'.|[^\]'])*\]|(?<![\p{L}\p{N}_.\\$])(?:\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[0-9]{1,7}:\$?[0-9]{1,7})(?![\p{L}\p{N}_.\\$(!])|[\p{L}\p{N}_.\\$]+(?=([(!])?)/gsu;

/**
 * The formula of a cell that uses the shared formula of a cell `columns` to
 * the left and `rows` above it: each relative reference moves by that much,
 * and one with `$` stays. Strings, names, functions and sheet names stay.
 */
function movedFormula(formula: string, columns: number, rows: number): string {
  const column = (text: string): string | null => {
    if (text.startsWith('$')) return text;
    const from = columnNumber(text);
    const to = (from ?? -Infinity) + columns;
    return from !== null && to >= 1 && to <= LAST_COLUMN ? columnName(to) : null;
  };
  const row = (text: string): string | null => {
    if (text.startsWith('$')) return text;
    const to = Number(text) + rows;
    return to >= 1 && to <= LAST_ROW ? String(to) : null;
  };
  const range = (parts: string[], move: (text: string) => string | null): string => {
    const moved = parts.map(move);
    return moved.includes(null) ? '#REF!' : moved.join(':');
  };
  return formula.replace(FORMULA_PIECE, (piece: string, after: string | undefined) => {
    if (/^["'[]/.test(piece) || after !== undefined) return piece;
    if (piece.includes(':')) {
      const parts = piece.split(':');
      if (/[0-9]/.test(piece)) return range(parts, row);
      return parts.every(part => columnNumber(part.replace('$', '')) !== null) ? range(parts, column) : piece;
    }
    const cell = parseReference(piece) && /^(\$?[A-Za-z]+)(\$?[0-9]+)$/.exec(piece);
    if (!cell) return piece;
    const [to, at] = [column(cell[1]!), row(cell[2]!)];
    return to === null || at === null ? '#REF!' : to + at;
  });
}

/** The shared strings of a workbook, made plain here one time: a small file can use one string in millions of cells. */
function readSharedStrings(bytes: Uint8Array | null, bounds: OoxmlMarkdownBounds): string[] {
  const strings: string[] = [];
  if (!bytes) return strings;
  const state: { current: string | null; inText: boolean; raised: Raised; skip: number } = { current: null, inText: false, raised: null, skip: 0 };
  lenient(() => readXml(bytes, {
    open(name, tag) {
      if (state.skip > 0) state.skip += 1;
      // Phonetic guide text is not the text of the cell.
      else if (name === 'rPh') state.skip = 1;
      else if (name === 'si') state.current = '';
      else if (name === 'r') state.raised = null;
      else if (name === 'vertAlign') state.raised = raisedBy(tag);
      else if (name === 't') state.inText = state.current !== null;
    },
    text(text) {
      if (state.inText && state.skip === 0 && state.current !== null && state.current.length <= bounds.maxCellChars) state.current = withText(state.current, text, state.raised);
    },
    close(name) {
      if (state.skip > 0) state.skip -= 1;
      else if (name === 't') state.inText = false;
      else if (name === 'si') {
        strings.push(tidy(state.current ?? ''));
        state.current = null;
        state.raised = null;
      }
    },
  }));
  return strings;
}

/**
 * Which cell formats of a workbook are a date or a time. A worksheet stores a
 * date as the number of days from a first day, and only the format of the cell
 * tells that the number is a date.
 */
class DateFormats {
  /** For each cell format (`s` of a cell): the number format of a date or a time, or null. */
  private readonly formats: (string | null)[] = [];
  private readonly date1904: boolean;

  constructor(styles: Uint8Array | null, date1904: boolean) {
    this.date1904 = date1904;
    if (!styles) return;
    const own = new Map<number, string>();
    let inCells = false;
    lenient(() => readXml(styles, {
      open: (name, tag) => {
        const id = toInt(tag.attributes.numFmtId) ?? 0;
        if (name === 'numFmt' && own.size < 10_000) own.set(id, (tag.attributes.formatCode ?? '').slice(0, 300));
        else if (name === 'cellXfs') inCells = true;
        // An office program permits some 65,000 cell formats.
        else if (name === 'xf' && inCells && this.formats.length < 100_000) this.formats.push(dateFormat(own.get(id) ?? BUILT_IN_DATES.get(id) ?? ''));
      },
      close: name => {
        if (name === 'cellXfs') throw STOP;
      },
    }));
  }

  /** The value of a cell in the form of ISO 8601 when its format is a date or a time. Null for each other cell. */
  written(value: string, style: number): string | null {
    const format = this.formats[style];
    if (!format || !/^[0-9]{1,7}(\.[0-9]+)?(E-[0-9]+)?$/i.test(value)) return null;
    const seconds = Math.round(Number(value) * 86_400);
    const clock = (hours: number): string => [hours, Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, '0')).join(':');
    // `[h]` counts the hours past 24: it is a length of time.
    if (format.includes('[')) return clock(Math.floor(seconds / 3600));
    const time = clock(Math.floor(seconds / 3600) % 24);
    if (Number(value) < 1 && !/[yd]/.test(format)) return time;
    let day = Math.floor(seconds / 86_400);
    if (!this.date1904) {
      // Excel has a 29 February 1900, which did not exist, at day 60. The days before it are one day later than the sum gives.
      if (day === 0 || day === 60) return null;
      if (day < 60) day += 1;
    }
    const date = new Date(Date.UTC(this.date1904 ? 1904 : 1899, this.date1904 ? 0 : 11, (this.date1904 ? 1 : 30) + day));
    if (date.getUTCFullYear() > 9999) return null;
    // The time is there when the format shows it, and when the value has one that the format does not show.
    return date.toISOString().slice(0, 10) + (/[hs]/.test(format) || seconds % 86_400 !== 0 ? `T${time}` : '');
  }
}

/** The number formats that have a number and no text in the file. 27 to 36 and 50 to 58 are dates in the languages of East Asia. */
const BUILT_IN_DATES: ReadonlyMap<number, string> = new Map([
  ...[14, 15, 16, 17, 27, 28, 29, 30, 31, 36, 50, 51, 52, 53, 54, 57, 58].map(id => [id, 'yyyy-mm-dd'] as const),
  ...[18, 19, 20, 21, 32, 33, 34, 35, 45, 47, 55, 56].map(id => [id, 'hh:mm:ss'] as const),
  [22, 'yyyy-mm-dd hh:mm'],
  [46, '[h]:mm:ss'],
]);

/** The letters of a number format when it is a date or a time, or null. Text in quotes, escaped characters, colours and languages are not part of them. */
function dateFormat(code: string): string | null {
  const letters = (code.split(';')[0] ?? '').toLowerCase().replace(/"[^"]*"?|\\.|[_*]./g, '').replace(/\[(?!(?:h+|m+|s+)\])[^\]]*\]/g, '');
  return /[ymdhs]/.test(letters) && !letters.includes('general') ? letters : null;
}

const DATE_LEGEND = '*A date or a time is written as ISO 8601, such as 2026-12-31 or 08:30:00. The file stores it as a number and can show it in a different form.*';

const FORMULA_LEGEND = '*A cell in a code span that starts with = is a formula. It is shown as text and was not calculated. '
  + '"cached" is the value the file stores for the formula; it can be wrong or out of date.*';

/**
 * The cells of one worksheet as a table. The header row has the column
 * letters and the first column has the row numbers, so each cell has its
 * address and a formula can be followed. Rows with no content are left out.
 *
 * A formula is shown as text in a code span, `=SUM(A1:A3)`, and never
 * calculated. The value the file stores for it follows as "(cached: 6)": a
 * reader needs it to know what the sheet shows, and the label says it is not
 * a result this home vouches for. A cell that reuses a shared formula has no
 * formula text of its own in the file: it gets the text of the first cell, with
 * the relative references moved (see `movedFormula`).
 */
function worksheetTable(bytes: Uint8Array, strings: string[], dates: DateFormats, out: Out, bounds: OoxmlMarkdownBounds): { complete: boolean; hasFormula: boolean; moreRows: boolean; moreColumns: boolean } {
  interface Cell { column: number; type: string; style: number; raised: Raised; isFormula: boolean; formula: string; shared: string | null; value: string; inlineText: string }
  const rows: { number: number; cells: Map<number, string> }[] = [];
  const masters = new Map<string, { formula: string; column: number; row: number }>();
  const state: { rowNumber: number; column: number; cells: Map<number, string> | null; cell: Cell | null; mode: 'f' | 'v' | 't' | null; skip: number } =
    { rowNumber: 0, column: 0, cells: null, cell: null, mode: null, skip: 0 };
  const seen = { first: Infinity, last: 0, hasFormula: false, hasDate: false, moreRows: false, chars: 0 };
  const max = bounds.maxCellChars;

  const finish = (cell: Cell, cells: Map<number, string>): void => {
    let value = cell.value;
    if (cell.type === 's') value = strings[toInt(value.trim()) ?? -1] ?? '';
    else if (cell.type === 'inlineStr' || (value === '' && cell.inlineText !== '')) value = cell.inlineText;
    else if (cell.type === 'b') value = value.trim() === '1' ? 'TRUE' : value.trim() === '0' ? 'FALSE' : value;
    if (cell.type !== 's') value = tidy(value);
    const moment = cell.type === 'n' ? dates.written(value, cell.style) : null;
    if (moment !== null) {
      value = moment;
      seen.hasDate = true;
    }
    if (value === '' && !cell.isFormula) return;
    seen.first = Math.min(seen.first, cell.column);
    seen.last = Math.max(seen.last, cell.column);
    if (cell.isFormula && cell.formula !== '' && cell.shared !== null && masters.size < 10_000 && !masters.has(cell.shared)) {
      masters.set(cell.shared, { formula: cell.formula, column: cell.column, row: state.rowNumber });
    }
    // Columns at or past this one cannot be in the shown range, whatever comes later.
    if (cell.column >= seen.first + bounds.maxColumns) return;

    let shown = inline(clip(value, max)) + (value.length > max ? '…' : '');
    if (cell.isFormula) {
      seen.hasFormula = true;
      const master = cell.shared !== null ? masters.get(cell.shared) : undefined;
      const own = cell.formula !== '' || master === undefined ? cell.formula : movedFormula(clip(master.formula, max + 1), cell.column - master.column, state.rowNumber - master.row);
      const formula = own !== '' ? codeSpan(`=${clip(own, max)}${own.length > max ? '…' : ''}`) : '*formula*';
      shown = value === '' ? formula : `${formula} (cached: ${shown})`;
    }
    cells.set(cell.column, shown);
    seen.chars += shown.length;
    if (cells.size > bounds.maxColumns * 2) {
      for (const column of cells.keys()) if (column >= seen.first + bounds.maxColumns) cells.delete(column);
    }
  };

  const complete = lenient(() => readXml(bytes, {
    open(name, tag) {
      if (state.skip > 0) state.skip += 1;
      else if (name === 'rPh') state.skip = 1;
      else if (name === 'row') {
        const given = toInt(tag.attributes.r);
        state.rowNumber = given !== null && given >= 1 && given <= 1048576 ? given : state.rowNumber + 1;
        state.column = 0;
        state.cells = new Map();
      } else if (name === 'c' && state.cells) {
        state.column = parseReference(tag.attributes.r)?.column ?? state.column + 1;
        state.cell = { column: state.column, type: tag.attributes.t ?? 'n', style: toInt(tag.attributes.s) ?? 0, raised: null, isFormula: false, formula: '', shared: null, value: '', inlineText: '' };
      } else if (name === 'f' && state.cell) {
        state.cell.isFormula = true;
        if (tag.attributes.t === 'shared') state.cell.shared = tag.attributes.si ?? null;
        state.mode = 'f';
      } else if (name === 'v' && state.cell) state.mode = 'v';
      else if (name === 't' && state.cell) state.mode = 't';
      else if (name === 'r' && state.cell) state.cell.raised = null;
      else if (name === 'vertAlign' && state.cell) state.cell.raised = raisedBy(tag);
    },
    text(text) {
      const cell = state.cell;
      if (!cell || state.skip > 0) return;
      if (state.mode === 'f' && cell.formula.length <= max) cell.formula += unmarked(text);
      else if (state.mode === 'v' && cell.value.length <= max) cell.value += unmarked(text);
      else if (state.mode === 't' && cell.inlineText.length <= max) cell.inlineText = withText(cell.inlineText, text, cell.raised);
    },
    close(name) {
      if (state.skip > 0) state.skip -= 1;
      else if (name === 'f' || name === 'v' || name === 't') state.mode = null;
      else if (name === 'c') {
        if (state.cell && state.cells) finish(state.cell, state.cells);
        state.cell = null;
        // Far more text than can be shown: cells that repeat one long shared string make it from almost no data.
        if (state.cells && seen.chars > out.max * 4) {
          rows.push({ number: state.rowNumber, cells: state.cells });
          throw STOP;
        }
      } else if (name === 'row') {
        if (state.cells && state.cells.size > 0) {
          if (rows.length >= bounds.maxRows) {
            seen.moreRows = true;
            throw STOP;
          }
          rows.push({ number: state.rowNumber, cells: state.cells });
        }
        state.cells = null;
      } else if (name === 'sheetData') throw STOP;
    },
  }));

  if (seen.chars > out.max * 4) out.cut = true;
  const result = { complete, hasFormula: seen.hasFormula, moreRows: seen.moreRows, moreColumns: false };
  if (rows.length === 0) return result;
  const last = Math.min(seen.last, seen.first + bounds.maxColumns - 1);
  result.moreColumns = seen.last > last;
  const columns: number[] = [];
  for (let column = seen.first; column <= last; column += 1) columns.push(column);
  rows.sort((a, b) => a.number - b.number);
  const table = [['', ...columns.map(columnName)], ...rows.map(item => [String(item.number), ...columns.map(column => item.cells.get(column) ?? '')])];
  if (result.hasFormula) putOwn(out, FORMULA_LEGEND);
  if (seen.hasDate) putOwn(out, DATE_LEGEND);
  try {
    putTable(out, table);
  } catch (error) {
    if (error !== STOP) throw error;
  }
  return result;
}

/** Runs the reader of one part (a worksheet or a slide). A part that fails gives its heading and a notice, not a failure of the whole file. */
function partText(pack: Pack, heading: string, fill: (out: Out) => void): string {
  if (pack.charsLeft <= 0) return `${heading}\n\n${note(`Cut: the text of this file is longer than ${pack.bounds.maxTotalChars} characters. This part is not shown.`)}`;
  const out = newOut(Math.min(pack.bounds.maxPartChars, pack.charsLeft), heading);
  try {
    fill(out);
  } catch (error) {
    if (error === STOP) out.cut = true;
    else if (error instanceof Fail && error.rule === 'K-OOXML-4') putOwn(out, note('Cut: the file is too large to read more of it here.'));
    else if (error instanceof Fail || error instanceof XmlFail) putOwn(out, note('This part could not be read.'));
    else throw error;
  }
  pack.charsLeft -= out.text.length;
  return out.text;
}

function morePartsNote(parts: OoxmlPart[], total: number, pack: Pack, what: string): void {
  if (total <= pack.bounds.maxParts || parts.length === 0) return;
  parts[parts.length - 1]!.text += `\n\n${note(`Cut: this file has ${total} ${what}. Only the first ${pack.bounds.maxParts} are shown.`)}`;
}

function xlsxMarkdown(pack: Pack): OoxmlPart[] {
  const bounds = pack.bounds;
  const main = mainPart(pack);
  const bytes = readPart(pack, main);
  if (main === null || !bytes) throw new XmlFail('has no main part');
  const sheets: { name: string; id: string | null; hidden: boolean }[] = [];
  const state = { inSheets: false, total: 0, date1904: false };
  readXml(bytes, {
    open(name, tag) {
      if (name === 'workbookPr') state.date1904 = ['1', 'true', 'on'].includes(tag.attributes.date1904 ?? '');
      else if (name === 'sheets') state.inSheets = true;
      else if (name === 'sheet' && state.inSheets) {
        state.total += 1;
        if (sheets.length < bounds.maxParts) {
          sheets.push({ name: tag.attributes.name ?? '', id: relationshipId(tag), hidden: (tag.attributes.state ?? 'visible') !== 'visible' });
        }
      }
    },
    close(name) {
      if (name === 'sheets') throw STOP;
    },
  });
  if (sheets.length === 0) return [];

  const relationships = relationshipsOf(pack, main);
  const strings = readSharedStrings(readPart(pack, targetOf(main, relationships.find(relationship => kindOf(relationship.type) === 'sharedstrings'))), bounds);
  const dates = new DateFormats(readPart(pack, targetOf(main, relationships.find(relationship => kindOf(relationship.type) === 'styles'))), state.date1904);
  const byId = byIdentifier(relationships);
  const parts = sheets.map(sheet => {
    const heading = `# ${headingText(tidy(clip(unmarked(sheet.name), 200))) || 'Sheet'}`;
    const text = partText(pack, heading, out => {
      if (sheet.hidden) putOwn(out, note('This sheet is hidden in the workbook.'));
      const relationship = byId.get(sheet.id);
      if (relationship && kindOf(relationship.type) !== 'worksheet') {
        putOwn(out, note('This sheet is not a worksheet (for example it is a chart sheet). It has no cells.'));
        return;
      }
      const sheetBytes = readPart(pack, targetOf(main, relationship));
      if (!sheetBytes) throw new XmlFail('is not in the file');
      const before = out.text.length;
      const result = worksheetTable(sheetBytes, strings, dates, out, bounds);
      if (out.text.length === before && result.complete) putOwn(out, note('This sheet has no cells with content.'));
      cutNotes(out, bounds, result.moreRows, result.moreColumns);
      if (!result.complete) putOwn(out, note('The rest of this sheet is not well-formed and could not be read.'));
    });
    return sheet.hidden ? { text, hidden: true } : { text };
  });
  morePartsNote(parts, state.total, pack, 'sheets');
  return parts;
}

// pptx

interface SlideParagraph { raw: string; level: number; bullet: boolean | null }
interface SlideShape { kind: 'shape'; placeholder: string | null; paragraphs: SlideParagraph[] }
interface SlideTable { kind: 'table'; rows: string[][]; moreRows: boolean }
interface SlideContent { hidden: boolean; blocks: (SlideShape | SlideTable)[]; complete: boolean }

/** Placeholders whose text is not content of the slide: the date, the slide number, header and footer, the picture of the slide on a notes page. */
const PPTX_FURNITURE = new Set(['dt', 'sldNum', 'ftr', 'hdr', 'sldImg']);
const PPTX_TITLES = new Set(['title', 'ctrTitle']);

const isHiddenSlide = (tag: Parameters<typeof attr>[0]): boolean => ['0', 'false'].includes((tag.attributes.show ?? '1').trim());

const raisedBySign = (distance: number): Raised => (distance > 0 ? 'sup' : distance < 0 ? 'sub' : null);

/** The shapes and tables of a slide or of a notes page, in the order of the file. */
function readSlide(bytes: Uint8Array, bounds: OoxmlMarkdownBounds): SlideContent {
  const content: SlideContent = { hidden: false, blocks: [], complete: true };
  const state: { shape: SlideShape | null; table: TextTable | null; paragraph: SlideParagraph | null; inText: boolean; raised: Raised; equation: EquationReader | null; skip: number } =
    { shape: null, table: null, paragraph: null, inText: false, raised: null, equation: null, skip: 0 };
  content.complete = lenient(() => readXml(bytes, {
    open(name, tag) {
      if (state.skip > 0) state.skip += 1;
      // The fallback of an alternate content block repeats the same shapes.
      else if (name === 'Fallback') state.skip = 1;
      else if (state.equation || (name === 'oMath' && state.paragraph)) {
        state.equation ??= new EquationReader();
        state.equation.start(name, attr(tag, 'val'));
      }
      else if (name === 'sld') content.hidden = isHiddenSlide(tag);
      else if (name === 'sp') state.shape = { kind: 'shape', placeholder: null, paragraphs: [] };
      else if (name === 'ph' && state.shape) state.shape.placeholder = tag.attributes.type ?? 'obj';
      else if (name === 'tbl') state.table = newTable();
      else if (name === 'tr' && state.table) state.table.row = [];
      else if (name === 'tc' && state.table) {
        state.table.cell = [];
        state.table.span = Math.max(1, toInt(tag.attributes.gridSpan) ?? 1);
      } else if (name === 'p' && (state.shape || state.table?.cell)) state.paragraph = { raw: '', level: 0, bullet: null };
      else if (!state.paragraph) return;
      else if (name === 'pPr') state.paragraph.level = Math.min(toInt(tag.attributes.lvl) ?? 0, 8);
      else if (name === 'buNone') state.paragraph.bullet = false;
      else if (name === 'buChar' || name === 'buAutoNum' || name === 'buBlip') state.paragraph.bullet = true;
      else if (name === 'br') state.paragraph.raw += '\n';
      else if (name === 'r' || name === 'fld') state.raised = null;
      // The distance from the line of the text, in thousandths of a percent of its size.
      else if (name === 'rPr') state.raised = /^-?[0-9]{1,9}%?$/.test(tag.attributes.baseline ?? '') ? raisedBySign(parseInt(tag.attributes.baseline ?? '', 10)) : null;
      else if (name === 't') state.inText = true;
    },
    text(text) {
      const paragraph = state.paragraph;
      if (state.equation && state.skip === 0) state.equation.text(text);
      else if (state.inText && state.skip === 0 && paragraph && paragraph.raw.length < bounds.maxPartChars) paragraph.raw = withText(paragraph.raw, text.replace(/[\t\r\n]+/g, ' '), state.raised);
    },
    close(name) {
      if (state.skip > 0) state.skip -= 1;
      else if (state.equation) {
        const { done, text } = state.equation.end();
        if (done) state.equation = null;
        if (done && state.paragraph && state.paragraph.raw.length < bounds.maxPartChars) state.paragraph.raw = withEquation(state.paragraph.raw, text);
      } else if (name === 't') state.inText = false;
      else if (name === 'p' && state.paragraph) {
        const raw = tidy(state.paragraph.raw);
        if (raw !== '') {
          if (state.table?.cell) state.table.cell.push(raw);
          else if (state.shape && state.shape.paragraphs.length <= bounds.maxPartChars) state.shape.paragraphs.push({ ...state.paragraph, raw });
        }
        state.paragraph = null;
      } else if (name === 'tc' && state.table) closeCell(state.table, bounds);
      else if (name === 'tr' && state.table) closeRow(state.table, bounds);
      else if (name === 'tbl' && state.table) {
        content.blocks.push({ kind: 'table', rows: state.table.rows, moreRows: state.table.moreRows });
        state.table = null;
      } else if (name === 'sp' && state.shape) {
        content.blocks.push(state.shape);
        state.shape = null;
      }
    },
  }));
  return content;
}

function putShape(out: Out, shape: SlideShape, bulletsByDefault: boolean): void {
  // The items of one shape are one list; the next shape starts a new one.
  if (out.last === 'item') out.last = 'block';
  for (const paragraph of shape.paragraphs) {
    if (paragraph.bullet ?? bulletsByDefault) putItem(out, paragraph.level, '- ', paragraph.raw);
    else put(out, '', paragraph.raw, 'block');
  }
}

/** Whether a slide is hidden, from its first element alone: for a slide whose text is not read. */
function slideIsHidden(bytes: Uint8Array): boolean {
  let hidden = false;
  lenient(() => readXml(bytes, {
    open(name, tag) {
      hidden = name === 'sld' && isHiddenSlide(tag);
      throw STOP;
    },
  }));
  return hidden;
}

function pptxMarkdown(pack: Pack): OoxmlPart[] {
  const bounds = pack.bounds;
  const main = mainPart(pack);
  const bytes = readPart(pack, main);
  if (main === null || !bytes) throw new XmlFail('has no main part');
  const ids: (string | null)[] = [];
  const state = { inList: false, total: 0 };
  readXml(bytes, {
    open(name, tag) {
      if (name === 'sldIdLst') state.inList = true;
      else if (name === 'sldId' && state.inList) {
        state.total += 1;
        if (ids.length < bounds.maxParts) ids.push(relationshipId(tag));
      }
    },
    close(name) {
      if (name === 'sldIdLst') throw STOP;
    },
  });
  if (ids.length === 0) return [];

  const byId = byIdentifier(relationshipsOf(pack, main));
  const parts = ids.map((id, index) => {
    const key = targetOf(main, byId.get(id));
    // The slide is read before its heading is known, so a failure here is caught by hand.
    let slide: SlideContent | null = null;
    let failure: unknown = null;
    let hidden = false;
    try {
      const slideBytes = readPart(pack, key);
      // After the limit on the text of the file, a slide gives no text, and a reader still learns that it is hidden.
      if (slideBytes && pack.charsLeft > 0) slide = readSlide(slideBytes, bounds);
      hidden = slide?.hidden ?? (slideBytes !== null && slideIsHidden(slideBytes));
    } catch (error) {
      if (!(error instanceof Fail) && !(error instanceof XmlFail)) throw error;
      failure = error;
    }
    const titleShape = slide?.blocks.find((block): block is SlideShape => block.kind === 'shape' && PPTX_TITLES.has(block.placeholder ?? ''));
    const title = clip((titleShape?.paragraphs ?? []).map(paragraph => paragraph.raw.replace(/\n/g, ' ')).join(' '), 300);
    const heading = `# Slide ${index + 1}${title === '' ? '' : `: ${headingText(title)}`}`;
    const text = partText(pack, heading, out => {
      if (failure !== null) throw failure;
      if (!slide || key === null) throw new XmlFail('is not in the file');
      if (slide.hidden) putOwn(out, note('This slide is hidden in the presentation.'));
      const start = out.text.length;
      const cut = { moreRows: false, moreColumns: false };
      try {
        for (const block of slide.blocks) {
          if (block === titleShape) continue;
          if (block.kind === 'table') {
            const made = tableCells(block.rows, bounds);
            cut.moreRows ||= block.moreRows;
            cut.moreColumns ||= made.moreColumns;
            putTable(out, made.cells);
          } else if (!PPTX_FURNITURE.has(block.placeholder ?? '')) {
            // A content placeholder has bullets unless a paragraph turns them off; other shapes have none unless a paragraph turns them on.
            putShape(out, block, block.placeholder === 'body' || block.placeholder === 'obj');
          }
        }
        const notesKey = targetOf(key, relationshipsOf(pack, key).find(relationship => kindOf(relationship.type) === 'notesslide'));
        const notesBytes = readPart(pack, notesKey);
        const notes = notesBytes ? readSlide(notesBytes, bounds) : null;
        const noteShapes = (notes?.blocks ?? []).filter((block): block is SlideShape => block.kind === 'shape' && block.placeholder === 'body' && block.paragraphs.length > 0);
        if (noteShapes.length > 0) {
          putOwn(out, '## Notes');
          for (const shape of noteShapes) putShape(out, shape, false);
        }
        if (notes && !notes.complete) putOwn(out, note('The notes of this slide are not well-formed and could not be read in full.'));
      } catch (error) {
        if (error !== STOP) throw error;
      }
      if (out.text.length === start && title === '' && slide.complete) putOwn(out, note('This slide has no text.'));
      cutNotes(out, bounds, cut.moreRows, cut.moreColumns);
      if (!slide.complete) putOwn(out, note('The rest of this slide is not well-formed and could not be read.'));
    });
    return hidden ? { text, hidden: true } : { text };
  });
  morePartsNote(parts, state.total, pack, 'slides');
  return parts;
}

/**
 * The text of a file as Markdown, for `artifact_render` with `text/markdown`.
 * One part per slide (with its notes), one per worksheet, and one for a
 * document. A presentation with no slides and a workbook with no sheets have
 * no parts. Throws `unsupported`, with the cause, when the file as a whole
 * cannot be read: it is damaged or encrypted, or it is larger than a limit. A
 * fault in one slide or one worksheet is a notice in that part.
 *
 * - docx: the body of the document. Headings from the heading styles (by the
 *   name of the style, its outline level, or the style it is based on),
 *   paragraphs, lists, tables. A hyperlink gives its text, not its address.
 *   Headers, footers, footnotes and comments are not given. An equation is one
 *   line of text (see `EquationReader`), also in a slide.
 * - xlsx: per worksheet, a heading with the name of the sheet and a table of
 *   the cells that have content. A formula is shown as text and is not
 *   calculated; the value the file stores for it follows under the label
 *   "cached" (see `worksheetTable`). A date and a time are in the form of ISO
 *   8601 (see `DateFormats`). Each other number is as the file stores it: no
 *   number format is applied, so 25 % is 0.25.
 * - pptx: per slide, the heading "Slide N" with the title, the text of each
 *   shape, tables, and the speaker notes under the heading "Notes".
 *
 * The text is untrusted content of the artifact. Text from the file is
 * escaped so that it cannot make Markdown structure. The result is bounded by
 * `bounds` (default `OOXML_MARKDOWN_BOUNDS`), and it says where it was cut.
 */
export function ooxmlParts(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits, bounds: Partial<OoxmlMarkdownBounds> = {}): OoxmlPart[] {
  return partsOf(format, readOoxml(format, bytes, limits, bounds));
}

/**
 * The same text for a person who looks at the artifact: one text for each part,
 * and a notice in place of it where there is nothing to show. Never throws.
 */
export function ooxmlToMarkdown(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits, bounds: Partial<OoxmlMarkdownBounds> = {}): string[] {
  return markdownOf(format, readOoxml(format, bytes, limits, bounds));
}

/**
 * The parts of a file, or why there are none. `limit` is for a reader that was
 * stopped from outside: it tells the limit in words, such as "more than 30 seconds".
 */
export type OoxmlReading = { parts: OoxmlPart[] } | { failure: 'too-large' | 'unreadable' } | { failure: 'stopped'; limit: string };

/** Reads a file one time, for the two functions below. A plain object, so that it can come from a different thread. Never throws. */
export function readOoxml(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits, bounds: Partial<OoxmlMarkdownBounds> = {}): OoxmlReading {
  try {
    return { parts: readParts(format, bytes, limits, bounds) };
  } catch (error) {
    return { failure: isTooLarge(error) ? 'too-large' : 'unreadable' };
  }
}

/** A reading as `artifact_render` gives it (see `ooxmlParts`). */
export function partsOf(format: OoxmlFormat, reading: OoxmlReading): OoxmlPart[] {
  if ('parts' in reading) return reading.parts;
  const why =
    reading.failure === 'too-large' ? 'This home cannot read this file: it is above a limit of the home on the entries or the bytes of an Office file.'
    : reading.failure === 'stopped' ? `This home stopped the read of this file: it needs ${reading.limit}, which is the limit of this home.`
    : `This home cannot read this file as a ${NAME[format]}: it is damaged or encrypted.`;
  throw new Refusal('unsupported', `${why} Get the file itself with artifact_read.`);
}

/** A reading as the frame shows it (see `ooxmlToMarkdown`). */
export function markdownOf(format: OoxmlFormat, reading: OoxmlReading): string[] {
  if ('parts' in reading) {
    return reading.parts.length > 0 ? reading.parts.map(part => part.text) : [note(format === 'pptx' ? 'This presentation has no slides.' : 'This workbook has no sheets.')];
  }
  if (reading.failure === 'too-large') return [note('Cut: this file is too large to read here. No text is shown.')];
  if (reading.failure === 'stopped') return [note(`Cut: the read of this file needs ${reading.limit}, which is the limit of this home. No text is shown.`)];
  return [note(`This file could not be read as a ${NAME[format]}. No text is shown.`)];
}

const isTooLarge = (error: unknown): boolean => error instanceof Fail && error.rule === 'K-OOXML-4';

function readParts(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits, bounds: Partial<OoxmlMarkdownBounds>): OoxmlPart[] {
  const use = { ...OOXML_MARKDOWN_BOUNDS, maxParts: limits.maxEntries, ...bounds };
  if (isCompoundFile(bytes)) throw new XmlFail('is not a zip package');
  const budget: Budget = { entries: limits.maxEntries, bytes: limits.maxUnpackedBytes, limits };
  const entries = readDirectory(bytes, budget, format, fail => { throw fail; });
  const pack: Pack = { format, zip: bytes, byKey: new Map(entries.map(entry => [entry.key, entry])), budget, bounds: use, charsLeft: use.maxTotalChars };
  return format === 'docx' ? docxMarkdown(pack).map(text => ({ text })) : format === 'xlsx' ? xlsxMarkdown(pack) : pptxMarkdown(pack);
}
