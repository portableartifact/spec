#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Checks an unpacked Portable Artifact bundle against version 0.2 of the
// specification ("The bundle", "The artifact" and the validity checks of
// "Kinds"). No dependencies. Needs Node.js 18 or later.
//
//   node tools/check-bundle.mjs examples/quarterly-report
//
// Exit code 0 means the bundle passed. Any other code means it did not.
// A failed validity check of a kind starts with its identifier, such as
// "K-SLIDES-2".

import { readFileSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The version of the specification that this tool checks.
const SPEC = '0.2';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const shown = process.argv[2];  // the folder as the user gave it, for the messages
const dir = shown && resolve(shown);
if (!dir) {
  console.error('Usage: node tools/check-bundle.mjs <unpacked-bundle-folder>');
  process.exit(2);
}

const errors = [];
const notes = [];
const fail = message => errors.push(message);
const note = message => notes.push(message);
const isBlank = value => typeof value === 'string' && value.length > 0 && value.trim() === '';

// K-LIMIT-1: the structure of a file is not too deep to examine safely. Each
// home selects its limit. This tool fails at its own limit, and it gives a note
// for a structure that the specification does not recommend a home to accept.
const MAX_LEVELS = 5000;
const SAFE_LEVELS = 256;
const SAFE_BYTES = 1048576;
class LimitError extends Error {}
const tooDeep = () => new LimitError(`the structure has more than ${MAX_LEVELS} levels, which is the limit of this tool`);

// --- A small JSON Schema checker -------------------------------------------
// It supports only the keywords that the descriptor and history schemas use,
// and it stops if a schema uses any other keyword, so nothing goes unchecked.
// "format" is an annotation here: a "pattern" gives the form of a time, and the
// code below makes sure that the date and the time are real.

const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'title', 'description', '$defs', 'format']);
const KEYWORDS = new Set([
  '$ref', 'type', 'const', 'enum', 'pattern', 'minLength', 'maxLength', 'minimum',
  'items', 'prefixItems', 'minItems', 'uniqueItems', 'required', 'properties',
  'anyOf', 'allOf', 'dependentSchemas', 'if', 'then',
]);

const schemaFiles = new Map();
function schemaFile(name) {
  if (!schemaFiles.has(name)) schemaFiles.set(name, JSON.parse(readFileSync(join(repo, 'docs', 'schemas', '0.2', name), 'utf8')));
  return schemaFiles.get(name);
}

// Resolves "#/$defs/x", "file.schema.json" and "file.schema.json#/$defs/x".
function resolveRef(ref, file) {
  const [target, pointer = ''] = ref.split('#');
  const name = target || file;
  if (!/^[a-z]+\.schema\.json$/.test(name)) throw new Error(`Unsupported $ref ${ref}`);
  let schema = schemaFile(name);
  if (pointer) {
    const def = pointer.match(/^\/\$defs\/([A-Za-z0-9_]+)$/);
    if (!def || !schema.$defs || !schema.$defs[def[1]]) throw new Error(`Unknown $ref ${ref}`);
    schema = schema.$defs[def[1]];
  }
  return [schema, name];
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

// Returns the list of problems that "value" has against "schema".
function validate(schema, value, where, file) {
  const out = [];
  for (const key of Object.keys(schema)) {
    if (!ANNOTATIONS.has(key) && !KEYWORDS.has(key)) {
      throw new Error(`Schema keyword "${key}" at ${where} is not supported by this checker.`);
    }
  }
  if (schema.$ref) {
    const [target, targetFile] = resolveRef(schema.$ref, file);
    out.push(...validate(target, value, where, targetFile));
  }
  const actual = typeOf(value);
  if (schema.type) {
    const allowed = [].concat(schema.type);
    const ok = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
    if (!ok) { out.push(`${where}: expected ${allowed.join(' or ')}, found ${actual}`); return out; }
  }
  if ('const' in schema && value !== schema.const) out.push(`${where}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) out.push(`${where}: must be one of ${schema.enum.join(', ')}`);
  if (actual === 'string') {
    // Lengths are counted in Unicode code points, as JSON Schema and the specification count them.
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) out.push(`${where}: too short`);
    if (schema.maxLength !== undefined && length > schema.maxLength) out.push(`${where}: too long`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) out.push(`${where}: "${value}" is not in the required form`);
  }
  if ((actual === 'integer' || actual === 'number') && schema.minimum !== undefined && value < schema.minimum) {
    out.push(`${where}: must be at least ${schema.minimum}`);
  }
  if (actual === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push(`${where}: needs at least ${schema.minItems} item(s)`);
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) out.push(`${where}: has an item more than one time`);
    const prefix = schema.prefixItems || [];
    value.forEach((item, i) => {
      const sub = i < prefix.length ? prefix[i] : schema.items;
      if (sub) out.push(...validate(sub, item, `${where}[${i}]`, file));
    });
  }
  if (actual === 'object') {
    for (const key of schema.required || []) {
      if (!(key in value)) out.push(`${where}: missing "${key}"`);
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) out.push(...validate(sub, value[key], `${where}.${key}`, file));
    }
    for (const [key, sub] of Object.entries(schema.dependentSchemas || {})) {
      if (key in value) {
        const problems = validate(sub, value, where, file);
        if (problems.length) out.push(`${where}: "${key}" is not permitted here (${problems.join('; ')})`);
      }
    }
  }
  for (const sub of schema.allOf || []) out.push(...validate(sub, value, where, file));
  if (schema.anyOf && !schema.anyOf.some(sub => validate(sub, value, where, file).length === 0)) {
    out.push(`${where}: ${JSON.stringify(value)} is not in one of the permitted forms`);
  }
  if (schema.if && schema.then && validate(schema.if, value, where, file).length === 0) {
    out.push(...validate(schema.then, value, where, file));
  }
  return [...new Set(out)];  // two parts of a schema can find the same problem
}

function readJson(path, label) {
  if (!existsSync(path)) { fail(`${label} is missing`); return null; }
  if (!lstatSync(path).isFile()) { fail(`${label} is not a plain file`); return null; }
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { fail(`${label} is not valid JSON: ${e.message}`); return null; }
}

// "The artifact", Versions: the form of a time. The schema gives the same form.
const TIME_FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

// True for a time with the correct form that is also real. Date.parse moves a
// date such as February 30 to the next month, so the two dates are compared.
function isTime(text) {
  if (typeof text !== 'string' || !TIME_FORM.test(text)) return false;
  const time = Date.parse(text);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text.slice(0, 10);
}

// A time with the correct form that is not real. The schema finds a different form.
const isImpossibleTime = text => typeof text === 'string' && TIME_FORM.test(text) && !isTime(text);

// "The artifact", Files: path rules.
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/u;
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function pathProblem(path) {
  if (typeof path !== 'string' || path.length === 0) return 'is empty';
  if (Buffer.byteLength(path, 'utf8') > 255) return 'is longer than 255 bytes';
  if (path.startsWith('/')) return 'starts with /';
  if (path.includes('\\') || path.includes('\0')) return 'contains a backslash or null byte';
  if (UNSAFE_TEXT.test(path)) return 'contains a control character or a character that changes the direction of text';
  if (path.split('/').some(part => part === '' || part === '.' || part === '..')) return 'has an empty, "." or ".." segment';
  return null;
}

// Paths that cannot live side by side: equal without regard to case, or one
// name that would have to be both a file and a folder.
function clash(path, seen) {
  const folded = path.toLowerCase();
  if (seen.has(folded)) return `paths "${seen.get(folded)}" and "${path}" differ only by case or are duplicates`;
  for (const [otherFolded, other] of seen) {
    if (otherFolded.startsWith(folded + '/') || folded.startsWith(otherFolded + '/')) {
      return `paths "${other}" and "${path}" need the same name to be both a file and a folder`;
    }
  }
  return null;
}

// "Addressing", Addresses for development: http on a loopback host.
const isLoopbackAddress = text => typeof text === 'string' && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(text);

// Lists the plain files under a folder. Anything that is neither a plain file
// nor a folder, such as a link, is a problem: a bundle holds plain files only,
// and a link could point outside it.
function listFiles(base, label, prefix = '') {
  const out = [];
  for (const entry of readdirSync(join(base, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(base, label, rel));
    else if (entry.isFile()) out.push(rel);
    else fail(`${label}/${rel} is not a plain file`);
  }
  return out;
}

// True for a plain file or folder. Does not follow links.
function isPlain(path, kind) {
  if (!existsSync(path)) return false;
  const stat = lstatSync(path);
  return kind === 'file' ? stat.isFile() : stat.isDirectory();
}

// --- Media types ------------------------------------------------------------
// "The artifact", Media types. The longest ending in the table that matches
// wins. The comparison ignores the case of the letters A to Z only. For any
// other ending the type is text/plain if the bytes are valid UTF-8, and
// application/octet-stream if they are not.

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const MERMAID = 'application/vnd.mermaid';
const VEGA_LITE = 'application/vnd.vegalite+json';

const MEDIA_TYPES = new Map();
const endings = (type, ...list) => list.forEach(ending => MEDIA_TYPES.set(ending, type));
endings('text/html', '.html', '.htm');
endings('text/css', '.css');
endings('text/javascript', '.js', '.mjs');
endings('application/json', '.json');
endings('text/markdown', '.md');
endings('text/csv', '.csv');
endings('application/xml', '.xml');
endings('image/svg+xml', '.svg');
endings('image/png', '.png');
endings('image/jpeg', '.jpg', '.jpeg');
endings('image/gif', '.gif');
endings('image/webp', '.webp');
endings('image/avif', '.avif');
endings('image/x-icon', '.ico');
endings('font/woff', '.woff');
endings('font/woff2', '.woff2');
endings('font/ttf', '.ttf');
endings('font/otf', '.otf');
endings('audio/mpeg', '.mp3');
endings('video/mp4', '.mp4');
endings('video/webm', '.webm');
endings('application/wasm', '.wasm');
endings('application/pdf', '.pdf');
endings(DOCX, '.docx');
endings(XLSX, '.xlsx');
endings(PPTX, '.pptx');
endings(MERMAID, '.mmd', '.mermaid');
endings(VEGA_LITE, '.vl.json');
endings('application/x-ipynb+json', '.ipynb');
endings('text/tab-separated-values', '.tsv');
endings('application/yaml', '.yaml', '.yml');
endings('audio/wav', '.wav');
endings('audio/mp4', '.m4a');
endings('audio/ogg', '.ogg');
endings('video/quicktime', '.mov');
endings('application/zip', '.zip');
endings('text/plain', '.txt', '.jsx', '.tsx', '.ts', '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp',
  '.cs', '.php', '.swift', '.kt', '.sh', '.sql', '.toml', '.tex');

function isUtf8(bytes) {
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; }
  catch { return false; }
}

const asciiLower = text => text.replace(/[A-Z]+/g, letters => letters.toLowerCase());

// A byte-order mark at the start of a text file is permitted and is not content.
const withoutMark = text => (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);

function mediaType(path, bytes) {
  const name = asciiLower(path);
  let best = '';
  for (const ending of MEDIA_TYPES.keys()) {
    if (name.endsWith(ending) && ending.length > best.length) best = ending;
  }
  if (best) return MEDIA_TYPES.get(best);
  return isUtf8(bytes) ? 'text/plain' : 'application/octet-stream';
}

// --- Kinds ------------------------------------------------------------------
// "Kinds", Standard kinds: the entry media types that each kind permits. An
// entry of a different type is not permitted in a bundle of that kind. The
// check K-ENTRY-2 itself is only for an edit, and it also uses the list of the
// home, so a message from this tool does not name it.
// null: this tool cannot know the types. For "code" the entry is valid UTF-8
// (K-TEXT-1), with any ending and any media type. For "file" each home lists
// the media types that it accepts.

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const RASTER = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];
const KINDS = {
  page: ['text/html'],
  document: ['text/markdown', DOCX],
  slides: ['text/html', PPTX],
  sheet: ['text/csv', XLSX],
  diagram: [MERMAID, VEGA_LITE],
  image: ['image/svg+xml', ...RASTER],
  code: null,
  file: null,
};

// K-SLIDES-1 and K-SLIDES-2 apply to the tree that an HTML parser makes, with
// scripts on and with scripts off. This function reads the markup one time and
// keeps only what those checks need: the element children of "body", whether
// "body" has text of its own, and the first slide size in "head". It follows
// the rules of the HTML standard that decide those items: which elements open
// "body", which start tags close an open element, which end tags are ignored,
// and which formatting elements (for example an unclosed "b") a parser makes
// again after their parent closes.
//
// It is not a full HTML parser. It does not follow:
// - content that a parser moves out of a "table", and the rules in a "select";
// - a "frameset" that comes after the start of the body;
// - an "id" written with a character reference (it compares the text as written);
// - the escape rules for "<!--" in a "script".
const set = words => new Set(words.split(' '));
const VOID = set('area base basefont bgsound br col embed frame hr img input keygen link meta param source track wbr');
const RAW_TEXT = set('script style textarea title xmp iframe noembed noframes');
const IN_HEAD = set('base basefont bgsound link meta noframes noscript script style template title');
const IN_HEAD_NOSCRIPT = set('basefont bgsound link meta noframes style');
const HEADINGS = set('h1 h2 h3 h4 h5 h6');
const TABLE_PARTS = set('caption col colgroup frame tbody td tfoot th thead tr');
const FORMATTING = set('a b big code em font i nobr s small strike strong tt u');
const MARKERS = set('applet caption marquee object td template th');
const BLOCKS = set('address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form header hgroup hr li listing main menu nav ol p plaintext pre search section summary ul xmp dd dt h1 h2 h3 h4 h5 h6');
const SPECIAL = new Set([...BLOCKS, ...TABLE_PARTS, ...VOID, ...RAW_TEXT, ...set('applet body button head html marquee noscript object select table template')]);
// A parser does not make the open formatting elements again before one of these.
const NO_REMAKE = new Set([...BLOCKS, ...TABLE_PARTS, ...IN_HEAD, ...set('iframe noembed param rb rp rt rtc source table textarea track')]);
const SCOPE_ENDS = set('applet caption html marquee object table td template th');
const P = set('p');
const P_ENDS = new Set([...SCOPE_ENDS, 'button']);
const LI = set('li');
const DD_DT = set('dd dt');
const BUTTON = set('button');
const ITEM_ENDS = new Set([...SPECIAL].filter(word => !['address', 'div', 'p'].includes(word)));
const TABLE_ENDS = set('html table template');
const CELLS_AND_TABLE = set('caption table td template th');
const NONE = new Set();
// Start tags that end SVG or MathML content.
const LEAVES_FOREIGN = set('b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu meta nobr ol p pre ruby s small span strong strike sub sup table tt u ul var');
const SLIDE_SIZE_NAME = 'portable-artifact-slide-size';

function readDeck(html, scripting) {
  const deck = { children: [], text: false, size: null, levels: 0 };
  const stack = [];       // open elements below "body", or below "head"
  let active = [];        // open formatting elements, and those that a parser makes again; null is a marker
  let afterHead = false;  // after </head>, and before "body"
  let inBody = false;
  let i = 0;
  const n = html.length;
  const lower = asciiLower(html);

  const top = () => stack[stack.length - 1];
  // Before "body" starts, only a "template" or a "noscript" in "head" can be open.
  const inTemplate = () => stack[0]?.name === 'template';
  // True in SVG or MathML content, where "script" and "style" are not raw text
  // and "/>" closes an element.
  const foreign = () => stack.length > 0 && top().foreign && !top().integration;
  const clearToMarker = () => { const at = active.lastIndexOf(null); active = active.slice(0, Math.max(at, 0)); };
  const push = (name, isForeign) => {
    const element = { name, open: true, foreign: Boolean(isForeign), attrs: '',
      integration: Boolean(isForeign) && ['foreignobject', 'desc', 'title', 'annotation-xml'].includes(name) };
    stack.push(element);
    if (stack.length > MAX_LEVELS) throw tooDeep();
    deck.levels = Math.max(deck.levels, stack.length + 2);  // below "html" and "body"
    return element;
  };
  const popTo = index => {
    while (stack.length > index) {
      const element = stack.pop();
      element.open = false;
      if (!element.foreign && MARKERS.has(element.name)) clearToMarker();
    }
  };
  // The place of the nearest open element with one of the names, up to the
  // limit that "ends" gives. -1 when there is none.
  const find = (names, ends) => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const element = stack[k];
      if (element.foreign) {
        if (element.integration && ends !== TABLE_ENDS) return -1;
      } else {
        if (names.has(element.name)) return k;
        if (ends.has(element.name)) return -1;
      }
    }
    return -1;
  };
  const close = (names, ends) => { const at = find(names, ends); if (at !== -1) popTo(at); return at !== -1; };
  const child = (name, id) => { if (inBody && stack.length === 0) deck.children.push({ name, id }); };
  const pending = () => {
    let from = active.length;
    while (from > 0 && active[from - 1] !== null && !active[from - 1].open) from--;
    return from;
  };
  const remake = () => {
    for (let k = pending(); k < active.length; k++) {
      child(active[k].name, null);
      const { attrs } = active[k];
      active[k] = push(active[k].name, false);
      active[k].attrs = attrs;
    }
  };
  const text = chunk => {
    if (chunk === '' || foreign()) return;
    const visible = /[^\t\n\f\r \u0000]/.test(chunk.replace(/&(?:#0*(?:9|10|12|13|32)(?![0-9]);?|#[xX]0*(?:9|[aAcCdD]|20)(?![0-9A-Fa-f]);?|Tab;|NewLine;)/g, ' '));
    if (!inBody) {
      if (!visible || inTemplate()) return;
      popTo(0);  // a "noscript" in "head" closes
      inBody = true;
    }
    remake();
    if (visible && stack.length === 0) deck.text = true;
  };

  // The place in "active" of the last formatting element with this name, after the last marker.
  const activeAt = name => {
    for (let k = active.length - 1; k >= 0 && active[k] !== null; k--) if (active[k].name === name) return k;
    return -1;
  };
  // The end tag of a formatting element (the "adoption agency" of the HTML
  // standard). A block that is open in the element stays open. False when the
  // end tag is the same as each other end tag.
  const endFormatting = name => {
    if (top()?.name === name && !top().foreign && !active.includes(top())) { popTo(stack.length - 1); return true; }
    for (let round = 0; round < 8; round++) {
      const at = activeAt(name);
      if (at === -1) return round > 0;
      const element = active[at];
      if (!element.open) { active.splice(at, 1); return true; }
      const from = stack.indexOf(element);
      for (let k = stack.length - 1; k > from; k--) {
        if (stack[k].foreign ? stack[k].integration : SCOPE_ENDS.has(stack[k].name)) return true;  // not in scope: ignored
      }
      let block = from + 1;
      while (block < stack.length && !(stack[block].foreign ? stack[block].integration : SPECIAL.has(stack[block].name))) block++;
      if (block === stack.length) { popTo(from); active.splice(at, 1); return true; }
      // The formatting elements between the two stay open, with a maximum of three.
      const between = stack.slice(from + 1, block);
      const kept = between.filter((other, k) => active.includes(other) && between.length - k <= 3);
      for (const other of between) {
        if (kept.includes(other)) continue;
        other.open = false;
        if (active.includes(other)) active.splice(active.indexOf(other), 1);
      }
      stack.splice(from, block - from + 1, ...kept, stack[block], element);
      active.splice(active.indexOf(element), 1);
      active.splice(kept.length ? active.indexOf(kept[kept.length - 1]) + 1 : Math.min(at, active.length), 0, element);
    }
    return true;
  };

  // Reads the rest of a tag from "pos", after its name. Returns the
  // attributes, the place after ">" and whether the tag ends with "/>".
  const readTag = pos => {
    const attrs = new Map();
    let selfClosing = false;
    for (;;) {
      while (pos < n && /[\s/]/.test(html[pos])) { selfClosing = html[pos] === '/'; pos++; }
      if (pos >= n) return null;
      if (html[pos] === '>') return { attrs, end: pos + 1, selfClosing };
      selfClosing = false;
      let start = pos;
      pos++;
      while (pos < n && !/[\s/>=]/.test(html[pos])) pos++;
      const name = lower.slice(start, pos);
      while (pos < n && /\s/.test(html[pos])) pos++;
      let value = '';
      if (html[pos] === '=') {
        pos++;
        while (pos < n && /\s/.test(html[pos])) pos++;
        if (html[pos] === '"' || html[pos] === "'") {
          const quote = html.indexOf(html[pos], pos + 1);
          if (quote === -1) return null;
          value = html.slice(pos + 1, quote);
          pos = quote + 1;
        } else {
          start = pos;
          while (pos < n && !/[\s>]/.test(html[pos])) pos++;
          value = html.slice(start, pos);
        }
      }
      if (!attrs.has(name)) attrs.set(name, value);
    }
  };

  const endTag = name => {
    if (!inBody && !inTemplate()) {
      const inNoscript = stack.length > 0;
      if (inNoscript && name === 'noscript') popTo(0);
      if (!inNoscript && name === 'head') afterHead = true;
      // One of these end tags starts "body", and a "br" element comes from </br>.
      if (name !== 'br' && (inNoscript || (name !== 'body' && name !== 'html'))) return;
      popTo(0);
      inBody = true;
    }
    if (name === 'body' || name === 'html' || name === 'head') return;
    if (foreign() && (name === 'p' || name === 'br')) while (foreign()) popTo(stack.length - 1);
    for (let k = stack.length - 1; k >= 0 && stack[k].foreign; k--) {
      if (stack[k].name === name) { popTo(k); return; }
    }
    if (name === 'p' && find(P, P_ENDS) === -1) { child('p', null); return; }
    if (name === 'br') { remake(); child('br', null); return; }
    if (HEADINGS.has(name)) { close(HEADINGS, SCOPE_ENDS); return; }
    if (FORMATTING.has(name) && endFormatting(name)) return;
    const names = new Set([name]);
    if (name === 'template') close(names, NONE);
    else if (name === 'table' || TABLE_PARTS.has(name)) close(names, TABLE_ENDS);
    else if (SPECIAL.has(name) && name !== 'noscript') close(names, name === 'p' ? P_ENDS : SCOPE_ENDS);
    else close(names, SPECIAL);
  };

  const closeImplied = name => {
    if (BLOCKS.has(name) || name === 'table') close(P, P_ENDS);
    if (name === 'li') close(LI, ITEM_ENDS);
    if (name === 'dd' || name === 'dt') close(DD_DT, ITEM_ENDS);
    if (name === 'table') {
      // A "table" directly in a "table" closes the first one.
      const at = find(CELLS_AND_TABLE, NONE);
      if (at !== -1 && stack[at].name === 'table') popTo(at);
    }
    if (HEADINGS.has(name) && HEADINGS.has(top()?.name)) popTo(stack.length - 1);
    if ((name === 'option' || name === 'optgroup') && top()?.name === 'option') popTo(stack.length - 1);
    if (name === 'button') close(BUTTON, SCOPE_ENDS);
    if (name === 'a' || name === 'nobr') {
      const at = activeAt(name);
      if (at !== -1) {
        const element = active[at];
        endFormatting(name);
        if (active.includes(element)) active.splice(active.indexOf(element), 1);
        if (element.open && stack.includes(element)) { stack.splice(stack.indexOf(element), 1); element.open = false; }
      }
    }
    const keep = { td: 'tr', th: 'tr', tr: 'tbody thead tfoot', tbody: '', thead: '', tfoot: '', caption: '', colgroup: '' }[name];
    if (keep !== undefined) {
      const at = find(new Set([...set(keep), 'table', 'template']), NONE);
      if (at !== -1) popTo(at + 1);
    }
  };

  while (i < n) {
    const lt = html.indexOf('<', i);
    text(html.slice(i, lt === -1 ? n : lt));
    if (lt === -1) break;
    i = lt;
    if (html.startsWith('<!--', i)) {
      if (html.startsWith('<!-->', i)) { i += 5; continue; }
      if (html.startsWith('<!--->', i)) { i += 6; continue; }
      const end = /--!?>/g;
      end.lastIndex = i + 4;
      if (!end.exec(html)) break;
      i = end.lastIndex;
      continue;
    }
    if (html.startsWith('<![CDATA[', i) && foreign()) {
      const end = html.indexOf(']]>', i);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const isEnd = html[i + 1] === '/';
    const nameStart = i + (isEnd ? 2 : 1);
    if (!/[A-Za-z]/.test(html[nameStart] || '')) {
      if (html[i + 1] === '!' || html[i + 1] === '?' || (isEnd && nameStart < n)) {
        // The doctype, or markup that a parser reads as a comment.
        const end = html.indexOf('>', i);
        if (end === -1) break;
        i = end + 1;
      } else {
        text('<');
        i += 1;
      }
      continue;
    }
    let nameEnd = nameStart;
    while (nameEnd < n && !/[\s/>]/.test(html[nameEnd])) nameEnd++;
    let name = lower.slice(nameStart, nameEnd);
    const tag = readTag(nameEnd);
    if (!tag) break;
    i = tag.end;
    if (isEnd) { endTag(name); continue; }

    if (foreign() && LEAVES_FOREIGN.has(name)) while (foreign()) popTo(stack.length - 1);
    const isForeign = foreign();
    if (!isForeign) {
      if (name === 'html' || name === 'head') continue;
      if (name === 'image') name = 'img';
      if (!inBody && stack.length === 1 && top().name === 'noscript' && !IN_HEAD_NOSCRIPT.has(name)) popTo(0);
      if (name === 'body') { if (stack.length === 0) inBody = true; continue; }
      if (!inBody && stack.length === 0) {
        if (name === 'frameset') return deck;  // the document has no "body"
        if (!IN_HEAD.has(name) || (afterHead && name === 'noscript')) inBody = true;
      }
      if (name === 'frameset') continue;
      if (TABLE_PARTS.has(name) && find(set('table template'), NONE) === -1) continue;  // a parser ignores it
      closeImplied(name);
      if (inBody && !NO_REMAKE.has(name)) remake();
      if (!inBody && stack.length === 0 && name === 'meta' && deck.size === null && asciiLower(tag.attrs.get('name') ?? '') === SLIDE_SIZE_NAME) {
        deck.size = tag.attrs.get('content') ?? '';
      }
    }
    child(name, tag.attrs.get('id') || null);

    if (isForeign || name === 'svg' || name === 'math') {
      if (!tag.selfClosing) push(name, true);
      continue;
    }
    if (VOID.has(name)) continue;
    if (name === 'plaintext') break;
    if (RAW_TEXT.has(name) || (name === 'noscript' && scripting)) {
      // Raw text: go to the end tag of the same name.
      const end = new RegExp(`</${name}[\\s/>]`, 'g');
      end.lastIndex = i;
      const m = end.exec(lower);
      if (!m) break;
      const after = html.indexOf('>', m.index);
      if (after === -1) break;
      i = after + 1;
      continue;
    }
    const element = push(name, false);
    if (MARKERS.has(name)) active.push(null);
    if (FORMATTING.has(name)) {
      element.attrs = JSON.stringify([...tag.attrs].sort());
      // A parser keeps a maximum of three equal elements in this list.
      const equal = active.slice(active.lastIndexOf(null) + 1).filter(other => other.name === name && other.attrs === element.attrs);
      if (equal.length >= 3) active.splice(active.indexOf(equal[0]), 1);
      active.push(element);
    }
  }
  return deck;
}

function slidesProblems(html) {
  const out = new Set();
  const decks = [readDeck(html, true)];
  // Only a "noscript" element makes the two trees different.
  if (/<noscript/i.test(html)) decks.push(readDeck(html, false));
  for (const [index, deck] of decks.entries()) {
    const when = index === 0 ? '' : ' (with scripts off)';
    const other = [...new Set(deck.children.filter(c => !['section', 'script', 'style', 'template'].includes(c.name)).map(c => c.name))];
    if (other.length && (index === 0 || !out.size)) out.add(`K-SLIDES-1: "body" has an element child that is not "section", "script", "style" or "template": ${other.map(name => `<${name}>`).join(', ')}${when}`);
    if (deck.text && (index === 0 || !out.size)) out.add(`K-SLIDES-1: "body" has text of its own that is not in a "section"${when}`);
    const sections = deck.children.filter(c => c.name === 'section');
    if (sections.length === 0) out.add('K-SLIDES-1: "body" has no "section" child, so the deck has no slide');
    const seen = new Set();
    sections.forEach((section, k) => {
      if (section.id === null) out.add(`K-SLIDES-2: slide ${k + 1} (the "section" number ${k + 1} in "body") has no "id"`);
      else if (seen.has(section.id)) out.add(`K-SLIDES-2: two slides have the same "id" "${section.id}"`);
      else seen.add(section.id);
    });
  }
  return { problems: [...out], size: decks[0].size, levels: Math.max(...decks.map(deck => deck.levels)) };
}

// "Kinds", slides: two whole numbers from 64 to 8192 with a lower-case "x"
// between them. For a different value the default applies, so it is no failure.
function slideSizeNote(size) {
  if (size === null) return null;
  const m = /^([1-9][0-9]{1,3})x([1-9][0-9]{1,3})$/.exec(size);
  if (m && [m[1], m[2]].every(side => Number(side) >= 64 && Number(side) <= 8192)) return null;
  return `the slide size "${size}" is not two whole numbers from 64 to 8192 with a lower-case "x" between them, so the default size 1280x720 applies.`;
}

// K-SHEET-1: the quote rules of RFC 4180, and the same number of fields in
// each record. A record ends with CRLF or with LF. A CR with no LF after it is
// text. A blank line is a record with one empty field. The line break after the
// last record is optional. An empty file is a table with no records.
function csvProblem(text) {
  const n = text.length;
  const lineBreak = pos => (text[pos] === '\n' ? 1 : text[pos] === '\r' && text[pos + 1] === '\n' ? 2 : 0);
  let i = 0;
  let record = 1;
  let fields = 0;
  let expected = null;
  if (n === 0) return null;
  for (;;) {
    if (text[i] === '"') {
      i++;
      for (;;) {
        const quote = text.indexOf('"', i);
        if (quote === -1) return `record ${record}: a quoted field has no closing quotation mark`;
        if (text[quote + 1] === '"') { i = quote + 2; continue; }
        i = quote + 1;
        break;
      }
      if (i < n && text[i] !== ',' && !lineBreak(i)) return `record ${record}: there is text after the closing quotation mark of a field`;
    } else {
      while (i < n && text[i] !== ',' && !lineBreak(i)) {
        if (text[i] === '"') return `record ${record}: a quotation mark is in a field that is not quoted`;
        i++;
      }
    }
    fields++;
    if (i < n && text[i] === ',') { i++; continue; }
    if (expected === null) expected = fields;
    else if (fields !== expected) return `record ${record} has ${fields} field(s), but the first record has ${expected}`;
    i += i < n ? lineBreak(i) : 0;
    if (i >= n) return null;
    record++;
    fields = 0;
  }
}

// The number of levels of objects and arrays in JSON text, before the parse.
function jsonLevels(text) {
  let levels = 0;
  let most = 0;
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[[{]|[\]}]/gs)) {
    if (m[0] === '[' || m[0] === '{') most = Math.max(most, ++levels);
    else if (m[0] === ']' || m[0] === '}') levels--;
  }
  return most;
}

// K-DIAGRAM-1: the "$schema" of a Vega-Lite file.
const VEGA_LITE_SCHEMA = /^https?:\/\/vega\.github\.io\/schema\/vega-lite\/v[0-9]+(\.[0-9]+){0,2}(-[0-9A-Za-z.-]+)?\.json$/;

// A small reader for XML. It checks that a document is well-formed: one root
// element, tags that agree, quoted attributes with no name two times, correct
// comments and references. It gives the root name, its namespace, each element
// with its attributes, the encoding in the XML declaration, and whether there
// is a DOCTYPE. It does not read a DTD: when the document names one, it does not
// check the names of entity references. It does not check each character of a
// name against the full tables of the XML standard. With "namespaces", a prefix
// that no element declares is a problem too.
const XML_DECLARATION = /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/;
const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };
const isSpace = c => c === ' ' || c === '\t' || c === '\r' || c === '\n';
const charCode = ref => (ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10));
const isXmlChar = c => c === 9 || c === 10 || c === 13 || (c >= 0x20 && c <= 0xD7FF) || (c >= 0xE000 && c <= 0xFFFD) || (c >= 0x10000 && c <= 0x10FFFF);
const decodeValue = value => value.replace(/[\t\r\n]/g, ' ').replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|\w+);/g, (all, ref) =>
  (ref[0] === '#' ? String.fromCodePoint(charCode(ref)) : XML_ENTITIES[ref] ?? all));

function parseXml(source, { namespaces = false } = {}) {
  const text = withoutMark(source);
  const NAME = /[\p{L}_:][\p{L}\p{N}_:.\-·]*/uy;
  const elements = [];
  const stack = [];
  const scopes = [new Map([['xml', ''], ['xmlns', '']])];  // the namespace of each prefix, for each open element
  let root = null;
  let rootNamespace = null;
  let encoding = null;
  let closed = false;
  let hasDtd = false;
  let readsDtd = false;  // the DOCTYPE names or holds declarations, which can define an entity
  let internalSubset = false;
  let levels = 0;
  let i = 0;
  const n = text.length;
  const lineOf = pos => text.slice(0, pos).split('\n').length;
  const bad = (message, pos = i) => ({ error: `${message} (line ${lineOf(pos)})` });
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/.test(text)) return { error: 'it has a character that XML does not permit' };

  const refProblem = (chunk) => {
    for (const m of chunk.matchAll(/&([^;\s<&]*)(;?)/g)) {
      if (!m[2]) return 'a "&" does not start a reference';
      if (/^#[0-9]+$|^#x[0-9A-Fa-f]+$/.test(m[1])) {
        if (isXmlChar(charCode(m[1]))) continue;
        return `the reference "&${m[1]};" is to a character that XML does not permit`;
      }
      if (Object.hasOwn(XML_ENTITIES, m[1])) continue;
      if (readsDtd && /^[\p{L}_:][\p{L}\p{N}_:.\-]*$/u.test(m[1])) continue;
      return `the reference "&${m[1]};" is not defined`;
    }
    return null;
  };

  if (text.startsWith('<?xml') && isSpace(text[5])) {
    const m = XML_DECLARATION.exec(text);
    if (!m) return bad('the XML declaration is not correct');
    encoding = m[1] ?? m[2] ?? null;
    i = m[0].length;
  }
  while (i < n) {
    const lt = text.indexOf('<', i);
    const chunk = text.slice(i, lt === -1 ? n : lt);
    if (stack.length === 0) {
      if (/[^ \t\r\n]/.test(chunk)) return bad('there is text outside the root element');
    } else {
      if (chunk.includes(']]>')) return bad('"]]>" is in text');
      const problem = refProblem(chunk);
      if (problem) return bad(problem);
    }
    if (lt === -1) { i = n; break; }
    i = lt;
    if (text.startsWith('<!--', i)) {
      const close = text.indexOf('--', i + 4);
      if (close === -1 || text[close + 2] !== '>') return bad('a comment does not end, or has "--" in it');
      i = close + 3;
    } else if (text.startsWith('<![CDATA[', i)) {
      if (stack.length === 0) return bad('a CDATA section is outside the root element');
      const close = text.indexOf(']]>', i);
      if (close === -1) return bad('a CDATA section does not end');
      i = close + 3;
    } else if (text.startsWith('<?', i)) {
      if (/^<\?xml[\s?]/i.test(text.slice(i, i + 6))) return bad('an XML declaration is not at the start');
      const close = text.indexOf('?>', i);
      if (close === -1) return bad('a processing instruction does not end');
      i = close + 2;
    } else if (text.startsWith('<!DOCTYPE', i)) {
      if (root || hasDtd) return bad('a DOCTYPE is in the wrong place');
      hasDtd = true;
      let depth = 0;
      let quote = null;
      let pos = i + 9;
      for (; pos < n; pos++) {
        const c = text[pos];
        if (quote) { if (c === quote) quote = null; continue; }
        if (c === '"' || c === "'") quote = c;
        else if (c === '[') { depth++; internalSubset = true; }
        else if (c === ']') depth--;
        else if (c === '>' && depth === 0) break;
      }
      if (pos >= n) return bad('the DOCTYPE does not end');
      readsDtd = internalSubset || /[ \t\r\n](?:PUBLIC|SYSTEM)[ \t\r\n]/.test(text.slice(i, pos));
      i = pos + 1;
    } else if (text[i + 1] === '/') {
      NAME.lastIndex = i + 2;
      const m = NAME.exec(text);
      if (!m) return bad('an end tag has no name');
      let pos = NAME.lastIndex;
      while (isSpace(text[pos])) pos++;
      if (text[pos] !== '>') return bad(`the end tag </${m[0]}> is not correct`);
      if (stack.pop() !== m[0]) return bad(`the end tag </${m[0]}> does not agree with the start tag`);
      scopes.pop();
      if (stack.length === 0) closed = true;
      i = pos + 1;
    } else {
      NAME.lastIndex = i + 1;
      const m = NAME.exec(text);
      if (!m) return bad('a "<" does not start a tag');
      if (closed) return bad('there is more than one root element');
      const name = m[0];
      const attrs = Object.create(null);
      let pos = NAME.lastIndex;
      for (;;) {
        const space = isSpace(text[pos]);
        while (isSpace(text[pos])) pos++;
        if (pos >= n) return bad(`the tag <${name}> does not end`);
        if (text[pos] === '>' || text.startsWith('/>', pos)) break;
        if (!space) return bad(`the tag <${name}> is not correct`, pos);
        NAME.lastIndex = pos;
        const a = NAME.exec(text);
        if (!a) return bad(`the tag <${name}> has an attribute with no name`, pos);
        pos = NAME.lastIndex;
        while (isSpace(text[pos])) pos++;
        if (text[pos] !== '=') return bad(`the attribute "${a[0]}" has no value`, pos);
        pos++;
        while (isSpace(text[pos])) pos++;
        const q = text[pos];
        if (q !== '"' && q !== "'") return bad(`the value of the attribute "${a[0]}" has no quotation marks`, pos);
        const close = text.indexOf(q, pos + 1);
        if (close === -1) return bad(`the value of the attribute "${a[0]}" does not end`, pos);
        const value = text.slice(pos + 1, close);
        if (value.includes('<')) return bad(`the value of the attribute "${a[0]}" has "<" in it`, pos);
        const problem = refProblem(value);
        if (problem) return bad(problem, pos);
        if (a[0] in attrs) return bad(`the attribute "${a[0]}" is there two times`, pos);
        attrs[a[0]] = decodeValue(value);
        pos = close + 1;
      }
      if (namespaces) {
        let scope = scopes[scopes.length - 1];
        const declared = Object.keys(attrs).filter(key => key === 'xmlns' || key.startsWith('xmlns:'));
        if (declared.length) {
          scope = new Map(scope);
          for (const key of declared) scope.set(key === 'xmlns' ? '' : key.slice(6), attrs[key].trim());
        }
        for (const key of [name, ...Object.keys(attrs)]) {
          const colon = key.indexOf(':');
          if (colon !== -1 && !scope.has(key.slice(0, colon))) return bad(`no element declares the prefix of "${key}"`);
        }
        if (root === null) rootNamespace = scope.get(name.includes(':') ? name.slice(0, name.indexOf(':')) : '') ?? null;
        if (text[pos] === '>') scopes.push(scope);
      }
      if (root === null) root = name;
      elements.push({ name, attrs });
      levels = Math.max(levels, stack.length + 1);
      if (levels > MAX_LEVELS) throw tooDeep();
      if (text[pos] === '>') { stack.push(name); i = pos + 1; }
      else { if (stack.length === 0) closed = true; i = pos + 2; }
    }
  }
  if (stack.length) return { error: `the element <${stack[stack.length - 1]}> has no end tag` };
  if (root === null) return { error: 'it has no root element' };
  return { root, rootNamespace, encoding, hasDtd, internalSubset, levels, elements };
}

// K-IMAGE-2: the first bytes of a raster image agree with its media type.
function rasterProblem(type, bytes) {
  const starts = (...values) => values.every((value, i) => bytes[i] === value);
  const ascii = (from, to) => bytes.subarray(from, to).toString('latin1');
  let ok = true;
  if (type === 'image/png') ok = starts(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A);
  else if (type === 'image/jpeg') ok = starts(0xFF, 0xD8, 0xFF);
  else if (type === 'image/gif') ok = ['GIF87a', 'GIF89a'].includes(ascii(0, 6));
  else if (type === 'image/webp') ok = ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
  else if (type === 'image/avif') {
    // An ISO base media file: a "ftyp" box whose brands include "avif" or "avis".
    const size = bytes.length >= 8 ? bytes.readUInt32BE(0) : 0;
    const brands = ascii(8, Math.min(Math.max(size, 12), bytes.length, 256));
    ok = ascii(4, 8) === 'ftyp' && /avif|avis/.test(brands);
  }
  return ok ? null : `the first bytes are not those of ${type}`;
}

// --- Office Open XML packages -------------------------------------------------
// K-OOXML-1 to K-OOXML-3 for .docx, .xlsx and .pptx files. The zip reader is
// minimal: it reads the central directory, and entries that are stored or
// compressed with Deflate. It does not read zip64. It reads each XML part, and
// each embedded .docx, .xlsx or .pptx package (for example the workbook of a
// chart), to which the same checks apply.

const CRC_TABLE = Array.from({ length: 256 }, (_, k) => {
  let c = k;
  for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

const MAX_PART_BYTES = 64 * 1024 * 1024;  // the most that this tool unpacks of one part

function readZip(bytes) {
  let eocd = -1;
  for (let pos = bytes.length - 22; pos >= Math.max(0, bytes.length - 22 - 65535); pos--) {
    if (bytes.readUInt32LE(pos) === 0x06054B50 && pos + 22 + bytes.readUInt16LE(pos + 20) <= bytes.length) { eocd = pos; break; }
  }
  if (eocd === -1) return { error: 'it is not a zip file' };
  const count = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);
  if (bytes.readUInt16LE(eocd + 4) !== 0 || bytes.readUInt16LE(eocd + 6) !== 0 || bytes.readUInt16LE(eocd + 8) !== count) return { error: 'it is a zip file of more than one part' };
  if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) return { unread: 'it is a zip64 file, which this tool does not read' };
  if (cdOffset + cdSize > eocd) return { error: 'its zip directory is damaged' };
  const entries = new Map();
  const seen = new Map();
  let unpacked = 0;
  let pos = cdOffset;
  for (let k = 0; k < count; k++) {
    if (pos + 46 > eocd || bytes.readUInt32LE(pos) !== 0x02014B50) return { error: 'its zip directory is damaged' };
    const nameLength = bytes.readUInt16LE(pos + 28);
    const entry = {
      flags: bytes.readUInt16LE(pos + 8),
      method: bytes.readUInt16LE(pos + 10),
      crc: bytes.readUInt32LE(pos + 16),
      packed: bytes.readUInt32LE(pos + 20),
      size: bytes.readUInt32LE(pos + 24),
      offset: bytes.readUInt32LE(pos + 42),
    };
    const name = bytes.subarray(pos + 46, pos + 46 + nameLength).toString('utf8');
    if (entry.packed === 0xFFFFFFFF || entry.size === 0xFFFFFFFF || entry.offset === 0xFFFFFFFF) return { unread: 'it is a zip64 file, which this tool does not read' };
    const folded = name.toLowerCase();
    if (seen.has(folded)) return { error: `it has two entries with the same name, or with names that differ only by case: "${seen.get(folded)}" and "${name}"` };
    seen.set(folded, name);
    entries.set(name, entry);
    unpacked += entry.size;
    pos += 46 + nameLength + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
  }
  const readBytes = name => {
    const entry = entries.get(name);
    if (entry.offset + 30 > bytes.length || bytes.readUInt32LE(entry.offset) !== 0x04034B50) throw new Error(`the entry "${name}" is damaged`);
    const start = entry.offset + 30 + bytes.readUInt16LE(entry.offset + 26) + bytes.readUInt16LE(entry.offset + 28);
    const packed = bytes.subarray(start, start + entry.packed);
    if (packed.length !== entry.packed) throw new Error(`the entry "${name}" is damaged`);
    let data;
    if (entry.method === 0) data = packed;
    else if (entry.method === 8) data = inflateRawSync(packed, { maxOutputLength: MAX_PART_BYTES });
    else throw new Error(`the entry "${name}" uses a compression method that this tool does not read`);
    if (data.length !== entry.size || crc32(data) !== entry.crc) throw new Error(`the entry "${name}" is damaged`);
    return data;
  };
  return { entries, readBytes, unpacked };
}

const OOXML_MAIN = {
  [DOCX]: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  [XLSX]: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  [PPTX]: 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml',
};

const MACRO_ENDING = /\.(docm|dotm|xlsm|xltm|xlam|pptm|potm|ppsm|ppam|sldm)$/i;
const MAX_EMBED_DEPTH = 3;  // a package in a package in a package
const MIN_ENTRY_LIMIT = 2000;  // a home does not select a smaller limit on the entries

// The exact types: only these two relationships can have an external target.
const HYPERLINK_TYPES = new Set([
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  'http://purl.oclc.org/ooxml/officeDocument/relationships/hyperlink',
]);

// K-OOXML-3: a target is external when "TargetMode" is there and is not
// "Internal", or when the target has a scheme or starts with // or \\.
function isExternal(attrs) {
  if ('TargetMode' in attrs && attrs.TargetMode !== 'Internal') return true;
  return /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(String(attrs.Target ?? '').replace(/[\u0000- ]+/g, ''));
}

// An XML part is in UTF-8 or UTF-16.
function decodePart(bytes) {
  const encoding = bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le' : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : 'utf-8';
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { throw new Error('it is not in UTF-8 or UTF-16'); }
}

// The name of the part that a relationship of the package gives.
function mainPartName(target) {
  const parts = [];
  for (const part of String(target ?? '').split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

// Returns the problems of one package, each with its rule identifier.
function ooxmlProblems(type, bytes, label, depth = 0) {
  const out = [];
  if (bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') {
    // An encrypted package is an OLE compound file that has a stream with this name.
    return bytes.includes(Buffer.from('EncryptedPackage', 'utf16le'))
      ? ['K-OOXML-2: the file is encrypted']
      : ['K-OOXML-1: it is an OLE compound file (for example a file in an old binary format), and not a zip file'];
  }
  const zip = readZip(bytes);
  if (zip.unread) { note(`${label}: the K-OOXML checks are not applied: ${zip.unread}.`); return []; }
  if (zip.error) return [`K-OOXML-1: ${zip.error}`];
  const names = [...zip.entries.keys()];
  if (depth === 0) {
    note(`${label}: K-OOXML-4 is not checked, because the limits are those of a home. The package has ${names.length} entries and declares ${zip.unpacked} bytes unpacked. `
      + `The limit on the bytes is "max_artifact_bytes" of the home. The limit on the entries is a minimum of ${MIN_ENTRY_LIMIT}.`);
  }
  if (names.some(name => zip.entries.get(name).flags & 1)) return ['K-OOXML-2: the package has an encrypted entry'];
  if (!zip.entries.has('[Content_Types].xml')) return ['K-OOXML-1: the package has no [Content_Types].xml'];

  // Each XML part is well-formed and has no DOCTYPE. A part with a problem gives no elements.
  const xml = name => {
    if (zip.entries.get(name).size > MAX_PART_BYTES) { note(`${label}: the part ${name} is not checked, because it is larger than this tool unpacks.`); return []; }
    let parsed;
    try { parsed = parseXml(decodePart(zip.readBytes(name))); }
    catch (e) {
      out.push(`${e instanceof LimitError ? 'K-LIMIT-1' : 'K-OOXML-1'}: the part "${name}": ${e.message}`);
      return [];
    }
    if (parsed.error) out.push(`K-OOXML-1: the part "${name}" is not well-formed XML: ${parsed.error}`);
    else if (parsed.hasDtd) out.push(`K-OOXML-1: the part "${name}" has a DOCTYPE`);
    else return parsed.elements;
    return [];
  };
  const local = name => name.slice(name.indexOf(':') + 1);
  const bare = value => asciiLower(String(value ?? '').split(';')[0].trim());

  // K-OOXML-1: the XML parts, and the content type of the main part.
  const overrides = new Map();
  const defaults = new Map();
  for (const el of xml('[Content_Types].xml')) {
    if (local(el.name) === 'Override') overrides.set(String(el.attrs.PartName).toLowerCase(), bare(el.attrs.ContentType));
    if (local(el.name) === 'Default') defaults.set(String(el.attrs.Extension).toLowerCase(), bare(el.attrs.ContentType));
  }
  const typeOfPart = name => overrides.get(`/${name.toLowerCase()}`) ?? defaults.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase()) ?? '';
  const relationships = new Map();
  for (const name of names) {
    if (name === '[Content_Types].xml' || name.endsWith('/')) continue;
    if (/\.rels$/i.test(name)) relationships.set(name, xml(name).filter(el => local(el.name) === 'Relationship').map(el => el.attrs));
    // An SVG image in a package is content and not a part of the format.
    else if (/[+/]xml$/.test(typeOfPart(name)) && !typeOfPart(name).startsWith('image/')) xml(name);
  }
  const mains = (relationships.get('_rels/.rels') ?? []).filter(rel => /\/officeDocument$/.test(rel.Type ?? ''));
  if (mains.length !== 1) {
    out.push(`K-OOXML-1: the package has ${mains.length ? 'more than one relationship' : 'no relationship'} to a main part`);
  } else {
    const wanted = mainPartName(mains[0].Target);
    const part = names.find(name => name.toLowerCase() === wanted.toLowerCase());
    if (part === undefined || isExternal(mains[0])) out.push('K-OOXML-1: the main part is not in the package');
    else if (typeOfPart(part) !== OOXML_MAIN[type]) {
      out.push(`K-OOXML-1: the main part /${part} has the content type ${typeOfPart(part) || '(none)'}, but this format needs ${OOXML_MAIN[type]}`);
    }
  }

  // K-OOXML-2: macros, embedded OLE objects and ActiveX controls.
  const allTypes = [...overrides.values(), ...defaults.values()];
  if (names.some(name => /vbaProject/i.test(name)) || allTypes.some(t => /vbaproject|macroenabled/.test(t))) {
    out.push('K-OOXML-2: the package has a macro part (vbaProject) or a macro-enabled content type');
  }
  if (allTypes.some(t => /oleobject/.test(t))) out.push('K-OOXML-2: the package has an embedded OLE part');
  if (names.some(name => /(^|\/)activeX\//i.test(name)) || allTypes.some(t => /activex/.test(t))) out.push('K-OOXML-2: the package has an ActiveX part');

  // K-OOXML-2 and K-OOXML-3: the relationships of each part.
  for (const [name, list] of relationships) {
    for (const rel of list) {
      const relType = String(rel.Type ?? '').trim();
      const last = relType.slice(relType.lastIndexOf('/') + 1);
      if (/^oleObject$/i.test(last)) out.push(`K-OOXML-2: ${name} has a relationship to an embedded OLE object`);
      if (/^(control|activeXControlBinary)$/i.test(last)) out.push(`K-OOXML-2: ${name} has a relationship to an ActiveX control`);
      if (/^vbaProject$/i.test(last)) out.push(`K-OOXML-2: ${name} has a relationship to a macro part`);
      if (isExternal(rel) && !HYPERLINK_TYPES.has(relType)) {
        out.push(`K-OOXML-3: ${name} has a relationship with an external target that is not a hyperlink (${last || 'no type'})`);
      }
    }
  }
  // An embedded package is permitted, and the same checks apply to it.
  for (const name of names) {
    if (MACRO_ENDING.test(name)) out.push(`K-OOXML-2: the embedded file ${name} is a macro-enabled package`);
    const embeddedType = Object.keys(OOXML_MAIN).find(t => t === typeOfPart(name)) ?? (/\.(docx|xlsx|pptx)$/i.test(name) ? mediaType(name, Buffer.alloc(0)) : null);
    if (!embeddedType) continue;
    if (depth >= MAX_EMBED_DEPTH) { out.push(`K-LIMIT-1: the embedded package ${name} is more than ${MAX_EMBED_DEPTH} packages deep, which is the limit of this tool`); continue; }
    if (zip.entries.get(name).size > MAX_PART_BYTES) { note(`${label}: the embedded package ${name} is not checked, because it is larger than this tool unpacks.`); continue; }
    let inner;
    try { inner = zip.readBytes(name); }
    catch (e) { out.push(`K-OOXML-1: ${e.message}`); continue; }
    for (const problem of ooxmlProblems(embeddedType, inner, `${label}: ${name}`, depth + 1)) {
      out.push(problem.replace(/^(K-[A-Z]+-\d): /, `$1: the embedded package ${name}: `));
    }
  }
  return [...new Set(out)];
}

// A note for an entry that a home can reject with K-LIMIT-1.
function limitNote(entry, levels, size) {
  if (levels <= SAFE_LEVELS && size <= SAFE_BYTES) return;
  note(`K-LIMIT-1: ${entry} has ${levels} levels and ${size} bytes. Each home has its own limit on the structure of a file. `
    + `We recommend that a home accepts a file with a maximum of ${SAFE_LEVELS} levels and ${SAFE_BYTES} bytes.`);
}

// The validity checks of "Kinds" for the entry file.
function kindProblems(kind, entry, type, bytes) {
  const out = [];
  const permitted = KINDS[kind];
  if (permitted && !permitted.includes(type)) {
    out.push(`the entry "${entry}" has the media type ${type}, which the kind "${kind}" does not permit (permitted: ${permitted.join(', ')})`);
    return out;
  }
  const deck = kind === 'slides' && type === 'text/html';
  if ((kind === 'page' || deck) && entry !== 'index.html') {
    out.push(`K-PAGE-1: the entry of a ${kind === 'page' ? 'page' : 'deck'} must be index.html, but it is "${entry}"`);
  }
  const isText = kind === 'page' || kind === 'code' || kind === 'diagram' || deck
    || (kind === 'document' && type === 'text/markdown')
    || (kind === 'sheet' && type === 'text/csv')
    || (kind === 'image' && type === 'image/svg+xml');
  if (isText && !isUtf8(bytes)) {
    out.push(`K-TEXT-1: the entry "${entry}" is not valid UTF-8`);
    return out;
  }
  const text = isText ? withoutMark(bytes.toString('utf8')) : '';
  try {
    if (kind === 'page') limitNote(entry, readDeck(text, true).levels, bytes.length);
    if (deck) {
      const { problems, size, levels } = slidesProblems(text);
      out.push(...problems);
      const sizeNote = slideSizeNote(size);
      if (sizeNote) note(`${entry}: ${sizeNote}`);
      limitNote(entry, levels, bytes.length);
    }
    if (kind === 'sheet' && type === 'text/csv') {
      const problem = csvProblem(text);
      if (problem) out.push(`K-SHEET-1: ${entry}: ${problem}`);
    }
    if (kind === 'diagram' && type === VEGA_LITE) {
      const levels = jsonLevels(text);
      if (levels > MAX_LEVELS) throw tooDeep();
      let value;
      try { value = JSON.parse(text); } catch { value = undefined; }
      if (!isObject(value)) out.push(`K-DIAGRAM-1: ${entry} is not a JSON object`);
      else if (typeof value.$schema !== 'string' || !VEGA_LITE_SCHEMA.test(value.$schema)) {
        out.push(`K-DIAGRAM-1: the "$schema" of ${entry} is not the address of a Vega-Lite schema, for example https://vega.github.io/schema/vega-lite/v5.json`);
      }
      limitNote(entry, levels, bytes.length);
    }
    if (kind === 'image' && type === 'image/svg+xml') {
      const parsed = parseXml(text, { namespaces: true });
      if (parsed.error) {
        out.push(`K-IMAGE-1: ${entry} is not well-formed XML: ${parsed.error}`);
      } else {
        if (parsed.encoding !== null && asciiLower(parsed.encoding) !== 'utf-8') out.push(`K-IMAGE-1: the XML declaration of ${entry} gives the encoding "${parsed.encoding}", not UTF-8`);
        if (parsed.internalSubset) out.push(`K-IMAGE-1: the DOCTYPE of ${entry} has an internal subset`);
        if (parsed.root.slice(parsed.root.indexOf(':') + 1) !== 'svg') out.push(`K-IMAGE-1: the root element of ${entry} is <${parsed.root}>, not <svg>`);
        else if (parsed.rootNamespace !== SVG_NAMESPACE) out.push(`K-IMAGE-1: the root element of ${entry} is not in the namespace ${SVG_NAMESPACE}`);
        limitNote(entry, parsed.levels, bytes.length);
      }
    }
  } catch (e) {
    if (!(e instanceof LimitError)) throw e;
    out.push(`K-LIMIT-1: ${entry}: ${e.message}`);
  }
  if (kind === 'image' && RASTER.includes(type)) {
    const problem = rasterProblem(type, bytes);
    if (problem) out.push(`K-IMAGE-2: ${entry}: ${problem}`);
  }
  return out;
}

// --- Checks -----------------------------------------------------------------

const descriptorSchema = schemaFile('descriptor.schema.json');
const historySchema = schemaFile('history.schema.json');

const manifest = readJson(join(dir, 'manifest.json'), 'manifest.json');
const history = readJson(join(dir, 'history.json'), 'history.json');

if (manifest) {
  validate(descriptorSchema, manifest, 'manifest', 'descriptor.schema.json').forEach(fail);
  if (typeof manifest.spec === 'string' && manifest.spec !== SPEC) fail(`manifest.spec is "${manifest.spec}", but this tool checks version "${SPEC}" only`);
  if (isObject(manifest) && 'access' in manifest) fail('manifest: "access" must not appear in a bundle');
  if (isObject(manifest) && 'renders' in manifest) fail('manifest: "renders" must not appear in a bundle');
  if (isImpossibleTime(manifest.updated)) fail(`manifest.updated: "${manifest.updated}" is not a real time`);
  if (Array.isArray(manifest.capabilities) && manifest.capabilities.some(name => typeof name === 'string' && name.startsWith('x-'))) {
    note('this artifact declares an experimental capability (a name that starts with "x-").');
  }

  const files = Array.isArray(manifest.files) ? manifest.files.filter(isObject) : [];
  const seen = new Map();
  const contents = new Map();
  for (const file of files) {
    const problem = pathProblem(file.path);
    if (problem) { fail(`file path "${file.path}" ${problem}`); continue; }
    const clashing = clash(file.path, seen);
    if (clashing) fail(clashing);
    seen.set(file.path.toLowerCase(), file.path);

    const onDisk = join(dir, 'files', file.path);
    if (!isPlain(onDisk, 'file')) { fail(`files/${file.path} is listed but missing, or is not a plain file`); continue; }
    const bytes = readFileSync(onDisk);
    contents.set(file.path, bytes);
    if (bytes.length !== file.size) fail(`files/${file.path}: size is ${bytes.length}, manifest says ${file.size}`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== file.sha256) fail(`files/${file.path}: sha256 does not match the manifest`);
    const type = mediaType(file.path, bytes);
    if (typeof file.type === 'string' && file.type !== type) fail(`files/${file.path}: the manifest gives the media type ${file.type}, but the name and the bytes of the file give ${type}`);
    // K-OOXML applies to each Office file, as an entry or not.
    if (type in OOXML_MAIN) ooxmlProblems(type, bytes, `files/${file.path}`).forEach(problem => fail(problem.replace(/^(K-[A-Z]+-\d): /, `$1: files/${file.path}: `)));
  }

  const listed = new Set(files.map(f => f.path));
  // The descriptor has "context" exactly when the artifact has a context file.
  if (manifest.context && !listed.has(manifest.context)) fail(`context "${manifest.context}" is not in files`);
  if (manifest.context === undefined && listed.has('CONTEXT.md')) fail('files has "CONTEXT.md", but manifest.json has no "context"');

  // "Kinds", Validity checks. A custom kind with "base" obeys the checks of the base kind.
  const kind = typeof manifest.kind === 'string' ? manifest.kind : '';
  const custom = kind.includes('/');
  const checkedKind = custom ? manifest.base : kind;
  if (typeof manifest.entry === 'string') {
    if (!listed.has(manifest.entry)) {
      fail(`K-ENTRY-1: the entry "${manifest.entry}" is not in files`);
    } else if (contents.has(manifest.entry)) {
      const bytes = contents.get(manifest.entry);
      if (typeof checkedKind === 'string' && checkedKind in KINDS) {
        kindProblems(checkedKind, manifest.entry, mediaType(manifest.entry, bytes), bytes).forEach(fail);
        if (checkedKind === 'file') note(`each home lists the media types that it accepts for the kind "file". A home that does not list ${mediaType(manifest.entry, bytes)} does not accept this bundle.`);
      } else if (!custom && kind) {
        note(`version ${SPEC} does not define the kind "${kind}", so the checks of the kind are not applied.`);
      }
      if (custom) note(`K-CUSTOM-1 is not checked: this tool does not know the checks of the custom kind "${kind}".${typeof manifest.base === 'string' ? ` The checks of the base kind "${manifest.base}" are applied.` : ''}`);
    }
  }

  if (isPlain(join(dir, 'files'), 'folder')) {
    for (const extra of listFiles(join(dir, 'files'), 'files')) {
      if (!listed.has(extra)) fail(`files/${extra} is present but not listed in the manifest`);
    }
  } else {
    fail('the files/ folder is missing');
  }
}

// "The bundle": a bundle holds nothing but these four names.
for (const entry of readdirSync(dir)) {
  if (!['manifest.json', 'history.json', 'files', 'versions'].includes(entry)) fail(`"${entry}" does not belong in a bundle`);
}

// "The bundle", Earlier versions: one folder per earlier version in the history.
if (existsSync(join(dir, 'versions'))) {
  if (!isPlain(join(dir, 'versions'), 'folder')) {
    fail('versions is not a folder');
  } else {
    const records = history && Array.isArray(history.versions) ? history.versions : [];
    const earlier = new Set(records.slice(0, -1).map(record => record && record.version));
    for (const entry of readdirSync(join(dir, 'versions'), { withFileTypes: true })) {
      const label = `versions/${entry.name}`;
      if (!entry.isDirectory()) { fail(`${label} is not a folder`); continue; }
      if (!VERSION_ID.test(entry.name)) { fail(`${label} is not named after a version identifier`); continue; }
      if (!earlier.has(entry.name)) { fail(`${label} is not an earlier version in history.json`); continue; }
      const seen = new Map();
      for (const path of listFiles(join(dir, 'versions', entry.name), label)) {
        const problem = pathProblem(path);
        if (problem) { fail(`${label}: file path "${path}" ${problem}`); continue; }
        const clashing = clash(path, seen);
        if (clashing) fail(`${label}: ${clashing}`);
        seen.set(path.toLowerCase(), path);
      }
    }
  }
}

if (history) {
  validate(historySchema, history, 'history', 'history.schema.json').forEach(fail);
  const versions = Array.isArray(history.versions) ? history.versions.filter(isObject) : [];
  const ids = new Set();
  // "The artifact", Versions: the title, the entry and the capabilities in
  // force are those of the last record that has the field.
  const current = { title: undefined, entry: undefined, capabilities: [] };
  versions.forEach((record, i) => {
    const foldedId = String(record.version).toLowerCase();
    if (ids.has(foldedId)) fail(`history: version "${record.version}" appears twice, or differs from another only by case`);
    const expectedParent = i === 0 ? null : versions[i - 1].version;
    if (record.parent !== expectedParent) {
      fail(`history: version "${record.version}" has parent ${JSON.stringify(record.parent)}, expected ${JSON.stringify(expectedParent)}`);
    }
    if (isImpossibleTime(record.created)) fail(`history: version "${record.version}" has the "created" time "${record.created}", which is not a real time`);
    if (i > 0 && isTime(record.created) && isTime(versions[i - 1].created) && Date.parse(record.created) < Date.parse(versions[i - 1].created)) {
      fail(`history: version "${record.version}" is older than the version before it`);
    }
    if ('restored_from' in record && !ids.has(String(record.restored_from).toLowerCase())) {
      fail(`history: version "${record.version}" has "restored_from" "${record.restored_from}", which is not an earlier version`);
    }
    const changesFields = ['title', 'entry', 'capabilities'].some(field => field in record);
    if (Array.isArray(record.changed) && record.changed.length === 0 && !changesFields) {
      fail(`history: version "${record.version}" changes no file, and it does not change the title, the entry or the capabilities`);
    }
    for (const field of ['title', 'entry', 'capabilities']) if (field in record) current[field] = record[field];
    for (const field of ['title', 'message']) {
      if (isBlank(record[field])) fail(`history: version "${record.version}" has a "${field}" that has only white space`);
    }
    ids.add(foldedId);
  });
  if (manifest && isBlank(manifest.title)) fail('manifest.title has only white space');
  if (manifest && versions.length) {
    const last = versions[versions.length - 1];
    if (history.spec !== manifest.spec) fail('history.spec does not match manifest.spec');
    if (history.id !== manifest.id) fail('history.id does not match manifest.id');
    if (last.version !== manifest.version) fail(`the last version in history is "${last.version}", but the manifest describes "${manifest.version}"`);
    if (last.created !== manifest.updated) fail('manifest.updated does not match the last version\'s "created" time');
    if (current.title !== undefined && current.title !== manifest.title) fail(`the title in force in history is "${current.title}", but manifest.title is "${manifest.title}"`);
    if (current.entry !== undefined && current.entry !== manifest.entry) fail(`the entry in force in history is "${current.entry}", but manifest.entry is "${manifest.entry}"`);
    const sorted = list => JSON.stringify([...(Array.isArray(list) ? list : [])].sort());
    if (sorted(current.capabilities) !== sorted(manifest.capabilities)) fail('the capabilities in force in history do not match manifest.capabilities');
  }
}

for (const message of notes) console.warn(`Note: ${message}`);
if (!errors.length && manifest && [manifest.id, manifest.home && manifest.home.mcp].some(isLoopbackAddress)) {
  console.warn('Note: this bundle comes from a home on a loopback address, which is for development only.');
}

if (errors.length) {
  console.error(`FAILED: ${errors.length} problem(s) in ${shown}`);
  for (const message of errors) console.error('  - ' + message);
  process.exit(1);
}
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
console.log(`OK: ${shown} is a valid Portable Artifact ${SPEC} bundle (kind ${manifest.kind}, ${plural(manifest.files.length, 'file')}, ${plural(history.versions.length, 'version')}).`);
