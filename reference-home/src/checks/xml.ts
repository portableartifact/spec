// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The checks on a picture and on a Vega-Lite chart (specification: "Kinds",
// validity checks K-IMAGE-1, K-IMAGE-2, K-DIAGRAM-1 and, for XML, K-LIMIT-1).
// Each function gets the bytes of a file as they are, returns what is wrong in
// words for the author, or null, and never throws.

import { SaxesParser } from 'saxes';
import { decodeUtf8 } from '../paths.ts';

export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/**
 * Limits of this home on the XML it reads (K-LIMIT-1). The reader keeps one item for each
 * open element and for each attribute of the element it is in, so without
 * these a file of a few megabytes could make it hold hundreds of megabytes.
 * Browsers stop at a depth of this order too, so a deeper picture is not shown.
 */
export const XML_MAX_DEPTH = 5000;
export const XML_MAX_ATTRIBUTES = 10_000;
/**
 * The largest number of attributes on all open elements together (an element
 * and each element around it). The two limits above do not bound this: 5000
 * open elements with 400 attributes each fit in a file of ten megabytes, and
 * the reader then held two million attributes, which took more than 200
 * megabytes. A real picture has a few hundred.
 */
export const XML_MAX_OPEN_ATTRIBUTES = 100_000;
/**
 * A file up to this size has no limit on its attributes, as the specification
 * recommends: it has no room for enough of them to do harm. The limit on the
 * depth stays, and it is far above the 256 levels of that recommendation.
 */
export const XML_SMALL_BYTES = 1024 * 1024;

/** Counts the open elements of one XML file and their attributes, for a reader that must stop at a limit. */
export class XmlStructure {
  private readonly small: boolean;
  private depth = 0;
  // The attributes of the tag that is being read, of all open elements together, and of each open element.
  private attributes = 0;
  private openAttributes = 0;
  private readonly attributesOf: number[] = [];

  constructor(bytes: number) {
    this.small = bytes <= XML_SMALL_BYTES;
  }

  /** One more attribute of the tag that is being read. Each of the two functions gives the limit that the file passes, in words, or null. */
  attribute(): string | null {
    this.attributes += 1;
    if (this.small) return null;
    if (this.attributes > XML_MAX_ATTRIBUTES) return `An element has more than ${XML_MAX_ATTRIBUTES} attributes, which is the limit of this home. Use fewer attributes on one element.`;
    if (this.openAttributes + this.attributes <= XML_MAX_OPEN_ATTRIBUTES) return null;
    return `An element and the elements around it have more than ${XML_MAX_OPEN_ATTRIBUTES} attributes together, which is the limit of this home. Use fewer attributes, or make the structure less deep.`;
  }

  open(): string | null {
    this.attributesOf.push(this.attributes);
    this.openAttributes += this.attributes;
    this.attributes = 0;
    this.depth += 1;
    return this.depth > XML_MAX_DEPTH ? `The elements are nested more than ${XML_MAX_DEPTH} deep, which is the limit of this home. Make the structure less deep.` : null;
  }

  close(): void {
    this.openAttributes -= this.attributesOf.pop() ?? 0;
    this.depth -= 1;
  }
}

export interface SvgProblem {
  rule: 'K-IMAGE-1' | 'K-LIMIT-1';
  message: string;
}

/** The reader gets the text in pieces, so that it can stop soon after the first problem. */
const CHUNK = 65_536;

/** Whether the text of a DOCTYPE has an internal subset: a `[` that is not inside a quoted literal. */
function hasInternalSubset(doctype: string): boolean {
  let quote = '';
  for (const character of doctype) {
    if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '[') {
      return true;
    }
  }
  return false;
}

/** Text from the file, made safe to put in a message: short, and with no character that a message must not hold. */
function shown(text: string, most = 40): string {
  const plain = text.replace(/[^\x20-\x7E]/g, '?');
  return plain.length > most ? `${plain.slice(0, most)}...` : plain;
}

const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

interface Root { name: string; local: string; uri: string }

/**
 * The local name and the namespace of the root element, from its own tag: no
 * other element can declare the prefix of the root. The value of a declaration
 * is taken as it is written, also with a space at an end. Such a name is a
 * different namespace, and a browser shows no picture then.
 */
function rootOf(name: string, attributes: Record<string, string>): Root {
  const colon = name.indexOf(':');
  if (colon === -1) return { name, local: name, uri: attributes['xmlns'] ?? '' };
  const prefix = name.slice(0, colon);
  return { name, local: name.slice(colon + 1), uri: prefix === 'xml' ? XML_NAMESPACE : prefix === 'xmlns' ? '' : (attributes[`xmlns:${prefix}`] ?? '') };
}

/**
 * K-IMAGE-1: the file is well-formed XML in UTF-8 and its root element is
 * `svg`. K-LIMIT-1: the structure is one that this home can read safely.
 *
 * "Root element is `svg`" is read with XML namespaces: the local name is `svg`
 * and the namespace is the SVG namespace, so `<svg:svg xmlns:svg="...">`
 * passes, and `<svg>` with no `xmlns` does not (no browser shows that file as
 * a picture). For each other element the check is only that the XML is
 * well-formed, as XML 1.0 defines it. The rules for prefixes are in a different
 * standard, so a prefix that nothing declares is no reason to refuse the file.
 *
 * A DOCTYPE with an internal subset is refused. Entity declarations live
 * there, and a few of them can make a small file expand to gigabytes in the
 * program that shows the picture. A DOCTYPE that has only a name and
 * identifiers, as drawing programs write, is accepted. If it names an external
 * DTD, an entity that the file does not declare can be in that DTD. XML 1.0
 * makes it an error only with `standalone="yes"`. This home never reads the DTD.
 *
 * An XML declaration can name an encoding. One that is not UTF-8 is refused,
 * also when the bytes are valid UTF-8: a program that obeys the declaration
 * reads different characters than one that does not.
 */
export function svgProblem(bytes: Uint8Array): SvgProblem | null {
  const broken = (message: string): SvgProblem => ({ rule: 'K-IMAGE-1', message });
  const text = decodeUtf8(bytes);
  if (text === null) return broken('The file is not valid UTF-8. Save the SVG file with the UTF-8 encoding.');

  // In one object, because the handlers of the reader set them and the code after the reader reads them.
  const state: { problem: SvgProblem | null; root: Root | null } = { problem: null, root: null };
  const structure = new XmlStructure(bytes.length);
  const tooComplex = (message: string | null): void => {
    if (message !== null && state.problem === null) state.problem = { rule: 'K-LIMIT-1', message };
  };
  let standalone = false;
  let externalDtd = false;

  try {
    // No handler for text, comments or CDATA: the reader then does not collect them.
    const parser = new SaxesParser<{ xmlns: false; position: true }>({ xmlns: false, position: true });
    parser.on('error', error => {
      if (state.problem !== null) return;
      if (externalDtd && !standalone && error.message.endsWith(': undefined entity.')) return;
      const where = /^(\d+):(\d+): (.*)$/s.exec(error.message);
      const detail = where ? `line ${where[1]}, column ${where[2]}: ${shown((where[3] ?? '').replace(/\.$/, ''), 80)}` : shown(error.message, 80);
      state.problem = broken(`The file is not well-formed XML (${detail}). Correct the markup: one root element, each element closed in the correct sequence, each attribute value in quotes, and "&" written as "&amp;".`);
    });
    parser.on('doctype', doctype => {
      externalDtd = /^\s*[^\s"']+\s+(?:PUBLIC|SYSTEM)\s/.test(doctype);
      if (state.problem === null && (hasInternalSubset(doctype) || /<!ENTITY/i.test(doctype))) {
        state.problem = broken(
          'The file has a DOCTYPE with an internal subset (the part between "[" and "]"). This home does not accept one, because entity declarations can make a small file expand to a very large one. Remove the DOCTYPE, and write each entity as the character it stands for.',
        );
      }
    });
    parser.on('xmldecl', declaration => {
      standalone = declaration.standalone === 'yes';
      if (state.problem !== null || declaration.encoding === undefined || declaration.encoding.toLowerCase() === 'utf-8') return;
      state.problem = broken(`The XML declaration gives the encoding "${shown(declaration.encoding)}". An SVG file must be in UTF-8. Save the file with the UTF-8 encoding, and write encoding="UTF-8" in the declaration or remove it.`);
    });
    parser.on('attribute', () => {
      tooComplex(structure.attribute());
    });
    parser.on('opentag', tag => {
      state.root ??= rootOf(tag.name, tag.attributes);
      tooComplex(structure.open());
    });
    parser.on('closetag', () => {
      structure.close();
    });

    for (let at = 0; at < text.length && state.problem === null; ) {
      let end = Math.min(at + CHUNK, text.length);
      // Do not cut a surrogate pair in two.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end += 1;
      parser.write(text.slice(at, end));
      at = end;
    }
    // The end of the file is where a missing root and an element that is not closed show.
    if (state.problem === null) parser.close();
  } catch {
    if (state.problem === null) state.problem = broken('The file is not well-formed XML. Correct the markup so that an XML reader can read it.');
  }

  if (state.problem !== null) return state.problem;
  // The reader reports a file with no element as an error, so this is only for a reader that did not.
  const found = state.root;
  if (found === null) return broken('The file has no root element. An SVG file has one root element, <svg xmlns="http://www.w3.org/2000/svg">.');
  if (found.local !== 'svg') {
    return broken(`The root element is <${shown(found.name)}>, not <svg>. The root element of an SVG file must be <svg xmlns="${SVG_NAMESPACE}">.`);
  }
  if (found.uri !== SVG_NAMESPACE) {
    return broken(found.uri === ''
      ? `The root element <${shown(found.name)}> is not in the SVG namespace. Add xmlns="${SVG_NAMESPACE}" to it.`
      : `The root element <${shown(found.name)}> is in the namespace "${shown(found.uri)}", not in the SVG namespace. Use xmlns="${SVG_NAMESPACE}".`);
  }
  return null;
}

function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
}

function ascii(text: string): number[] {
  return Array.from(text, character => character.charCodeAt(0));
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = ascii('GIF87a');
const GIF89 = ascii('GIF89a');
const RIFF = ascii('RIFF');
const WEBP = ascii('WEBP');
const FTYP = ascii('ftyp');
const AVIF_BRANDS = [ascii('avif'), ascii('avis')];

/**
 * Whether the file starts with an ISO media `ftyp` box that names AVIF, as
 * the major brand or as one of the compatible brands (a still picture often
 * has the major brand `mif1` and lists `avif` after it).
 */
function isAvif(bytes: Uint8Array): boolean {
  if (!startsWith(bytes, FTYP, 4)) return false;
  const size = ((bytes[0] ?? 0) * 0x1000000) + ((bytes[1] ?? 0) << 16) + ((bytes[2] ?? 0) << 8) + (bytes[3] ?? 0);
  // The box gives its own size. Read no more than a real `ftyp` box needs, whatever it says.
  const end = Math.min(size, bytes.length, 1024);
  if (AVIF_BRANDS.some(brand => startsWith(bytes, brand, 8))) return true;
  for (let at = 16; at + 4 <= end; at += 4) {
    if (AVIF_BRANDS.some(brand => startsWith(bytes, brand, at))) return true;
  }
  return false;
}

const RASTER: readonly { type: string; name: string; test(bytes: Uint8Array): boolean }[] = [
  { type: 'image/png', name: 'PNG', test: bytes => startsWith(bytes, PNG) },
  { type: 'image/jpeg', name: 'JPEG', test: bytes => startsWith(bytes, JPEG) },
  { type: 'image/gif', name: 'GIF', test: bytes => startsWith(bytes, GIF87) || startsWith(bytes, GIF89) },
  { type: 'image/webp', name: 'WebP', test: bytes => startsWith(bytes, RIFF) && startsWith(bytes, WEBP, 8) },
  { type: 'image/avif', name: 'AVIF', test: isAvif },
];

/** "a PNG", "an AVIF": the name of a format as a message says it. */
function withArticle(name: string): string {
  return `${name === 'AVIF' ? 'an' : 'a'} ${name}`;
}

/**
 * K-IMAGE-2: the first bytes agree with the media type. For a media type that
 * is not one of the five raster formats there is nothing to compare, and the
 * result is null. Only the start of the file is read: the check does not tell
 * that the rest of the picture is good.
 */
export function rasterProblem(mediaType: string, bytes: Uint8Array): string | null {
  const format = RASTER.find(item => item.type === mediaType);
  if (format === undefined || format.test(bytes)) return null;
  if (bytes.length === 0) return `The file is empty. Write the bytes of the ${format.name} image to it.`;
  const real = RASTER.find(item => item.test(bytes));
  const looks = real ? ` The bytes are those of ${withArticle(real.name)} image.` : '';
  return `The file name gives the media type ${format.type}, but the file does not start with the bytes of ${withArticle(format.name)} image.${looks} Give the file the ending of its real format, or write the image again as ${format.name}. If the content came through base64, make sure that it was decoded correctly.`;
}

/**
 * A `$schema` value that names a Vega-Lite schema: the address form that the
 * Vega project publishes, `https://vega.github.io/schema/vega-lite/v6.json`,
 * with a version of one to three numbers and an optional pre-release part.
 */
const VEGA_LITE_SCHEMA = /^https?:\/\/vega\.github\.io\/schema\/vega-lite\/v[0-9]+(\.[0-9]+){0,2}(-[0-9A-Za-z.-]+)?\.json$/;
const VEGA_SCHEMA = /^https?:\/\/vega\.github\.io\/schema\/vega\//;
const VEGA_LITE_EXAMPLE = 'https://vega.github.io/schema/vega-lite/v6.json';

/**
 * What the check needs to know of a JSON text: `valid` is false when it is not
 * JSON; `object` tells that the top level is an object; `schema` is the
 * `$schema` member of that object when it is a string, null when it is a
 * different value, and undefined when the object has none.
 */
type JsonFacts = { valid: false } | { valid: true; object: boolean; schema: string | null | undefined };

const INVALID_JSON: JsonFacts = { valid: false };

/**
 * The longest a name can be in the file and still be `$schema`: each of its
 * seven characters written as an escape of six characters, and two quotes.
 */
const SCHEMA_NAME_MOST = 7 * 6 + 2;

function isHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** The index after the string that starts with the quote at `from`, or -1 when it is not a JSON string. */
function jsonStringEnd(text: string, from: number): number {
  const length = text.length;
  let at = from + 1;
  while (at < length) {
    const code = text.charCodeAt(at);
    if (code === 0x22) return at + 1;
    if (code < 0x20) return -1;
    if (code !== 0x5c) {
      at += 1;
      continue;
    }
    const escaped = text.charCodeAt(at + 1);
    if (escaped === 0x75) {
      // \uXXXX
      if (at + 6 > length) return -1;
      for (let i = at + 2; i < at + 6; i++) {
        if (!isHexDigit(text.charCodeAt(i))) return -1;
      }
      at += 6;
    } else if (escaped === 0x22 || escaped === 0x5c || escaped === 0x2f || escaped === 0x62 || escaped === 0x66 || escaped === 0x6e || escaped === 0x72 || escaped === 0x74) {
      at += 2;
    } else {
      return -1;
    }
  }
  return -1;
}

/** The index after the number that starts at `from`, or -1 when it is not a JSON number. */
function jsonNumberEnd(text: string, from: number): number {
  let at = from;
  if (text.charCodeAt(at) === 0x2d) at += 1;
  const first = text.charCodeAt(at);
  if (!isDigit(first)) return -1;
  at += 1;
  // A number does not start with a zero that has a digit after it.
  if (first !== 0x30) while (isDigit(text.charCodeAt(at))) at += 1;
  if (text.charCodeAt(at) === 0x2e) {
    at += 1;
    if (!isDigit(text.charCodeAt(at))) return -1;
    while (isDigit(text.charCodeAt(at))) at += 1;
  }
  const exponent = text.charCodeAt(at);
  if (exponent === 0x65 || exponent === 0x45) {
    at += 1;
    const sign = text.charCodeAt(at);
    if (sign === 0x2b || sign === 0x2d) at += 1;
    if (!isDigit(text.charCodeAt(at))) return -1;
    while (isDigit(text.charCodeAt(at))) at += 1;
  }
  return at;
}

/**
 * Reads a JSON text from start to end and builds nothing from it.
 *
 * The JSON reader of the platform makes an object for each value. A hostile
 * file of ten megabytes (millions of empty arrays, or arrays nested millions
 * deep) then takes 150 to 300 megabytes for a moment, for a check that needs
 * one string. This reader keeps one byte for each open array or object, and
 * accepts and refuses exactly the texts that the platform reader does.
 */
function jsonFacts(text: string): JsonFacts {
  const length = text.length;
  let at = 0;
  // One byte for each open container: 1 for an object, 0 for an array.
  let open = new Uint8Array(64);
  let depth = 0;
  let topIsObject = false;
  let schema: string | null | undefined;
  // True from a `$schema` name of the top-level object to the value that follows it.
  let schemaNext = false;

  const space = (): void => {
    for (; at < length; at++) {
      const code = text.charCodeAt(at);
      if (code !== 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) return;
    }
  };

  const push = (kind: 0 | 1): void => {
    if (depth === open.length) {
      const larger = new Uint8Array(open.length * 2);
      larger.set(open);
      open = larger;
    }
    open[depth] = kind;
    depth += 1;
  };

  /** A member name and its colon, from the quote at `at`. False when the text is not that. */
  const name = (): boolean => {
    if (text.charCodeAt(at) !== 0x22) return false;
    const end = jsonStringEnd(text, at);
    if (end === -1) return false;
    if (depth === 1) {
      const token = end - at <= SCHEMA_NAME_MOST ? text.slice(at, end) : '';
      // The token is a valid JSON string, so the platform reader can turn its escapes into characters.
      schemaNext = token === '"$schema"' || (token.includes('\\') && JSON.parse(token) === '$schema');
    }
    at = end;
    space();
    if (text.charCodeAt(at) !== 0x3a) return false;
    at += 1;
    return true;
  };

  for (;;) {
    // A value.
    space();
    const code = at < length ? text.charCodeAt(at) : -1;
    const isSchemaValue = schemaNext && depth === 1;
    if (isSchemaValue) {
      schemaNext = false;
      // When the same name is there two times, the last one counts, as for the platform reader.
      schema = null;
    }
    let opened = false;
    if (code === 0x7b) {
      if (depth === 0) topIsObject = true;
      push(1);
      at += 1;
      space();
      if (text.charCodeAt(at) === 0x7d) {
        at += 1;
        depth -= 1;
      } else {
        if (!name()) return INVALID_JSON;
        opened = true;
      }
    } else if (code === 0x5b) {
      push(0);
      at += 1;
      space();
      if (text.charCodeAt(at) === 0x5d) {
        at += 1;
        depth -= 1;
      } else {
        opened = true;
      }
    } else if (code === 0x22) {
      const end = jsonStringEnd(text, at);
      if (end === -1) return INVALID_JSON;
      if (isSchemaValue) schema = JSON.parse(text.slice(at, end)) as string;
      at = end;
    } else if (code === 0x2d || isDigit(code)) {
      at = jsonNumberEnd(text, at);
      if (at === -1) return INVALID_JSON;
    } else if (code === 0x74 && text.startsWith('true', at)) {
      at += 4;
    } else if (code === 0x66 && text.startsWith('false', at)) {
      at += 5;
    } else if (code === 0x6e && text.startsWith('null', at)) {
      at += 4;
    } else {
      return INVALID_JSON;
    }
    if (opened) continue;

    // After a value: close each container that ends here, until a comma asks for one more value.
    for (;;) {
      space();
      if (depth === 0) return at === length ? { valid: true, object: topIsObject, schema } : INVALID_JSON;
      const next = at < length ? text.charCodeAt(at) : -1;
      const inObject = open[depth - 1] === 1;
      if (next === 0x2c) {
        at += 1;
        if (inObject) {
          space();
          if (!name()) return INVALID_JSON;
        }
        break;
      }
      if (next !== (inObject ? 0x7d : 0x5d)) return INVALID_JSON;
      at += 1;
      depth -= 1;
    }
  }
}

/**
 * K-DIAGRAM-1: the file is a JSON object with a `$schema` string that names a
 * Vega-Lite schema. Nothing else of the chart is checked.
 */
export function vegaLiteProblem(bytes: Uint8Array): string | null {
  const decoded = decodeUtf8(bytes);
  if (decoded === null) return 'The file is not valid UTF-8. Save the Vega-Lite file with the UTF-8 encoding.';
  // A browser drops one byte-order mark before it reads JSON, so the check does too.
  const text = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  let facts: JsonFacts;
  try {
    facts = jsonFacts(text);
  } catch {
    facts = INVALID_JSON;
  }
  if (!facts.valid) {
    // No part of the file is quoted: a message must not carry text that the author of the file selected.
    return 'The file is not valid JSON. A Vega-Lite file is one JSON object. Correct the syntax (double quotes around each name, no comments, no comma after the last item).';
  }
  if (!facts.object) {
    return `The file is valid JSON, but its top level is not an object. A Vega-Lite file is one JSON object with a "$schema" field, for example "${VEGA_LITE_EXAMPLE}".`;
  }
  const schema = facts.schema;
  if (typeof schema !== 'string') {
    return `The object has no "$schema" string. Add "$schema": "${VEGA_LITE_EXAMPLE}" (with the version of Vega-Lite that the chart uses) at the top level.`;
  }
  if (VEGA_LITE_SCHEMA.test(schema)) return null;
  if (VEGA_SCHEMA.test(schema)) {
    return `"$schema" names a Vega schema, not a Vega-Lite schema. A diagram of this format is a Vega-Lite chart: write it in Vega-Lite and set "$schema" to an address such as "${VEGA_LITE_EXAMPLE}".`;
  }
  return `"$schema" is "${shown(schema)}", which does not name a Vega-Lite schema. Set it to an address of the form "${VEGA_LITE_EXAMPLE}".`;
}
