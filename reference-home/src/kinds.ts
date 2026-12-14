// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The kinds this home knows and the validity checks of a kind (specification:
// "Kinds"). The list of checks is closed: a home must not refuse an artifact
// of a standard kind for a content reason that is not in the list, so nothing
// here looks at content past what a rule names.

import { decodeUtf8, isPlainText } from './paths.ts';
import {
  CSV_TYPE, DOCX_TYPE, HTML_TYPE, MARKDOWN_TYPE, MERMAID_TYPE, PPTX_TYPE, RASTER_TYPES, SVG_TYPE, VEGA_LITE_TYPE, XLSX_TYPE,
  isTextMediaType, isUtf8, mediaTypeOf, tableType,
} from './media.ts';
import { csvProblem } from './checks/csv.ts';
import { rasterProblem, svgProblem, vegaLiteProblem } from './checks/xml.ts';
import type { SvgProblem } from './checks/xml.ts';
import { checkDeck, missingReferences, outsideReferences } from './checks/html.ts';
import type { DeckProblem } from './checks/html.ts';
import { checkOoxml } from './checks/ooxml.ts';
import type { OoxmlFormat, OoxmlLimits, OoxmlProblem } from './checks/ooxml.ts';

export const STANDARD_KINDS: readonly string[] = ['page', 'document', 'slides', 'sheet', 'diagram', 'image', 'code', 'file'];

/** Home metadata `kinds`: for each kind the home lists, the media types it accepts for the entry. */
export type KindsMap = Record<string, string[]>;

function frozen(map: KindsMap): KindsMap {
  for (const list of Object.values(map)) Object.freeze(list);
  return Object.freeze(map);
}

/**
 * What this home lists when the configuration says nothing. Frozen, because
 * every caller shares it: a configuration that lists fewer kinds makes its
 * own map.
 */
export const DEFAULT_KINDS: KindsMap = frozen({
  page: [HTML_TYPE],
  document: [MARKDOWN_TYPE, DOCX_TYPE],
  slides: [HTML_TYPE, PPTX_TYPE],
  sheet: [CSV_TYPE, XLSX_TYPE],
  // No Vega-Lite: this home has no viewer for it.
  diagram: [MERMAID_TYPE],
  image: [SVG_TYPE, 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'],
  code: ['text/*'],
  // No PDF: the home would have to give its text for a model, and it has no reader for PDF.
  file: ['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/ogg', 'video/mp4', 'video/webm', 'video/quicktime', 'application/zip'],
});

/** A custom kind in the configuration of the home. */
export interface CustomKind {
  base?: string;
  entry_types: string[];
  /** False when this home takes no file changes for the kind through the protocol (`access.edit_files`). */
  edit_files?: boolean;
}

const STANDARD_NAME = /^[a-z][a-z0-9-]*$/;
const CUSTOM_NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+\/[a-z][a-z0-9-]*$/;

/** Whether a string has the form of a kind: a lower-case word, or `<reversed domain>/<name>`. */
export function isKindName(kind: string): boolean {
  return STANDARD_NAME.test(kind) || CUSTOM_NAME.test(kind);
}

/** Whether a string has the form of a custom kind, for example `com.example/whiteboard`. */
export function isCustomKind(kind: string): boolean {
  return CUSTOM_NAME.test(kind);
}

/**
 * Whether the home lists a media type for the entry of a kind.
 *
 * `text/*` is only in the list of `code` and of a custom kind with the base
 * `code`. It is not a pattern for the media type: it tells that the home
 * accepts each entry that is valid UTF-8, with any ending. The media type
 * comes from the file name only, so it cannot tell if a file is text: text in
 * a file with the name `notes.png` is a valid `code` entry, and the check on
 * the bytes is K-TEXT-1. So the item includes each media type.
 */
export function entryTypeListed(kinds: KindsMap, kind: string, mediaType: string): boolean {
  // The kind can come from a tool argument: `constructor` must not find a property of every object.
  const list = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
  if (!Array.isArray(list)) return false;
  return list.some(item => item === mediaType || item === 'text/*');
}

/**
 * The list of the home for a kind, for a message. Empty when the home does
 * not list the kind, and when the value in the map is not a list (the map
 * comes from a configuration, and a check must not throw on one that is wrong).
 */
function listedTypes(kinds: KindsMap, kind: string): string[] {
  const list: unknown = Object.hasOwn(kinds, kind) ? kinds[kind] : undefined;
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * The standard kind whose rules the files obey: the kind itself, or the
 * `base` of a custom kind. Null for a custom kind with no `base` (or with a
 * `base` that is not a standard kind) and for a name this version does not
 * define.
 */
export function rulesKind(kind: string, base?: string): string | null {
  if (STANDARD_KINDS.includes(kind)) return kind;
  if (isCustomKind(kind) && base !== undefined && STANDARD_KINDS.includes(base)) return base;
  return null;
}

/**
 * The entry when `artifact_create` names none: `index.html` for `page`, for
 * `slides` and for a custom kind with one of these as its base. Null for each
 * other kind, where the caller must name the entry.
 */
export function defaultEntry(kind: string, base?: string): string | null {
  const rules = rulesKind(kind, base);
  return rules === 'page' || rules === 'slides' ? 'index.html' : null;
}

/**
 * The key of the `kinds` map under which the home takes an artifact: its kind
 * when the home lists it; for a custom kind that the home does not list, its
 * `base` when the home lists that (the home then imports and shows the
 * artifact as its base kind). Null when the home does not take the artifact:
 * a create or an import of it is `unsupported`.
 */
export function listedAs(kinds: KindsMap, kind: string, base?: string): string | null {
  if (Object.hasOwn(kinds, kind)) return kind;
  if (isCustomKind(kind) && base !== undefined && STANDARD_KINDS.includes(base) && Object.hasOwn(kinds, base)) return base;
  return null;
}

/** The files of the artifact as they would be stored. */
export interface KindFiles {
  paths(): string[];
  /** The media type the home gives the file, or null when the file is not there. */
  type(path: string): string | null;
  bytes(path: string): Uint8Array | null;
}

export interface KindInput {
  kind: string;
  /** From the descriptor, only for a custom kind. */
  base?: string;
  entry: string;
  files: KindFiles;
  kinds: KindsMap;
  /**
   * The edit did not select the entry: it set no `entry`, and it is no
   * `restore`. The home took that entry before, so its list is not applied
   * again, also when the operator removed the format from the list.
   */
  entryKept?: boolean;
  /**
   * The files come from a bundle. K-ENTRY-2 is only for an edit: for the
   * exported version of a bundle, a format that the home does not list is
   * `unsupported`, and a previous version can have an entry of each format.
   */
  importing?: boolean;
  /** The limits of the home on one Office file (K-OOXML-4). */
  limits: { maxUnpackedBytes: number; maxEntries: number };
}

export interface KindFailure { rule: string; message: string; path?: string }
export interface KindWarning { code: string; path?: string; message: string }

type Soon<Value> = Value | Promise<Value>;

/**
 * The checks that can take long, or that live in other modules. A caller
 * passes only the ones it replaces: the home runs them in a different thread
 * (see `src/examiner.ts`), and a test passes fakes. `path` is the file in the
 * artifact. The checks that are not here take less than 200 ms for the
 * largest file.
 */
export interface KindChecks {
  checkDeck(html: string, path: string): Soon<DeckProblem | null>;
  checkSvg(bytes: Uint8Array, path: string): Soon<SvgProblem | null>;
  checkOoxml(format: OoxmlFormat, bytes: Uint8Array, limits: OoxmlLimits, path: string): Soon<OoxmlProblem | null>;
  outsideReferences(html: string): Soon<string[]>;
  missingReferences(html: string, entry: string, has: (path: string) => boolean): Soon<string[]>;
  /**
   * K-CUSTOM-1: the checks the home publishes for a custom kind that it
   * lists. Returns what is wrong, or null. This home publishes none past the
   * entry media types, so the default accepts.
   */
  customCheck(input: KindInput): string | null;
}

const REAL_CHECKS: KindChecks = { checkDeck, checkSvg: svgProblem, checkOoxml, outsideReferences, missingReferences, customCheck: () => null };

// A map, not an object: a media type such as `constructor` must find nothing.
const OOXML_FORMATS: ReadonlyMap<string, OoxmlFormat> = new Map([[DOCX_TYPE, 'docx'], [XLSX_TYPE, 'xlsx'], [PPTX_TYPE, 'pptx']]);

/** The entry media types each standard kind permits, whatever a home lists. `code` and `file` permit each type. */
const PERMITTED: Readonly<Record<string, readonly string[]>> = {
  page: [HTML_TYPE],
  document: [MARKDOWN_TYPE, DOCX_TYPE],
  slides: [HTML_TYPE, PPTX_TYPE],
  sheet: [CSV_TYPE, XLSX_TYPE],
  diagram: [MERMAID_TYPE, VEGA_LITE_TYPE],
  image: [SVG_TYPE, ...RASTER_TYPES],
};

const ENTRY_IN_WORDS: Readonly<Record<string, string>> = {
  page: 'the HTML file "index.html"',
  document: 'a .md file or a .docx file',
  slides: '"index.html" in the deck form or a .pptx file',
  sheet: 'a .csv file or an .xlsx file',
  diagram: 'a .mmd file (Mermaid) or a .vl.json file (Vega-Lite)',
  image: 'an .svg, .png, .jpg, .jpeg, .webp, .gif or .avif file',
};

function kindPermits(rules: string, mediaType: string): boolean {
  // `file` takes each type that the home lists. `code` takes a file with any ending and any media type:
  // what makes an entry source code is that its bytes are text, and that is K-TEXT-1.
  if (rules === 'file' || rules === 'code') return true;
  return Object.hasOwn(PERMITTED, rules) && (PERMITTED[rules]?.includes(mediaType) ?? false);
}

/** A path, a kind or an address between quotes for a message: short, and with no character that a message must not hold. */
function quoted(text: string): string {
  const plain = isPlainText(text) ? text : text.replace(/[^\x20-\x7E]/g, '?');
  const short = plain.length > 120 ? `${plain.slice(0, 120)}...` : plain;
  return `"${short}"`;
}

function withoutMark(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function kindInWords(kind: string, rules: string | null): string {
  return rules !== null && rules !== kind ? `the kind ${quoted(kind)} (base kind "${rules}")` : `the kind ${quoted(kind)}`;
}

/**
 * Applies each validity check that the kind has to the files as they are, in
 * the sequence of the specification, and returns the first failure, or null.
 *
 * A custom kind with `base` gets the checks of the base kind, each under its
 * own identifier. A custom kind that the home does not list but that has
 * `base` is checked as its base kind.
 *
 * The caller answers `unsupported` for a kind or a format that the home does
 * not list on a create or an import, before it comes here; the same condition
 * found here (after an edit that sets a new `entry`, or after a `restore`) is
 * K-ENTRY-2. With `importing`, K-ENTRY-2 is not applied at all. For the kind `file`, the list of the home is the only rule.
 *
 * For `code`, K-ENTRY-2 cannot fail on the media type: the kind permits each
 * type and the list `["text/*"]` includes each type. The entry of `code` is
 * checked by K-TEXT-1 only.
 */
export async function checkKind(input: KindInput, checks: Partial<KindChecks> = {}): Promise<KindFailure | null> {
  const use: KindChecks = { ...REAL_CHECKS, ...checks };
  const { kind, entry, files, kinds } = input;

  // K-ENTRY-1
  const bytes = files.bytes(entry);
  if (bytes === null) {
    const others = files.paths().slice(0, 5).map(quoted).join(', ');
    return {
      rule: 'K-ENTRY-1',
      path: entry,
      message: `The entry file ${quoted(entry)} is not in the artifact. Write that file in the same edit, or set "entry" to a file that is there${others ? ` (the artifact has ${others}${files.paths().length > 5 ? ' and more' : ''})` : ''}.`,
    };
  }

  const rules = rulesKind(kind, input.base);
  const listKey = listedAs(kinds, kind, input.base);
  const storedType = files.type(entry) ?? mediaTypeOf(entry, bytes);
  // The rules of `code` take a file with any ending. For an ending that is not in the table the type follows from
  // the bytes, and bytes that are not text are a K-TEXT-1 failure, not a wrong format. This matters for a custom
  // kind with the base `code` that the home lists with types of its own; for `code` itself each type is listed.
  const type = rules === 'code' && tableType(entry) === null ? 'text/plain' : storedType;

  // K-ENTRY-2
  if (listKey === null && !input.importing) {
    return {
      rule: 'K-ENTRY-2',
      path: entry,
      message: `This home does not list ${kindInWords(kind, rules)}, so it accepts no entry for it. The kinds of this home are: ${Object.keys(kinds).join(', ') || 'none'}. Make the artifact at a home that lists the kind, or make a new artifact of one of these kinds.`,
    };
  }
  if (!input.importing && rules !== null && !kindPermits(rules, type)) {
    return {
      rule: 'K-ENTRY-2',
      path: entry,
      message: `The entry ${quoted(entry)} has the media type ${type}, which ${kindInWords(kind, rules)} does not permit. The entry of this kind is ${ENTRY_IN_WORDS[rules] ?? 'a file of a permitted type'}. Set "entry" to such a file. The media type comes from the ending of the file name.`,
    };
  }
  if (!input.importing && !input.entryKept && listKey !== null && !entryTypeListed(kinds, listKey, type)) {
    return {
      rule: 'K-ENTRY-2',
      path: entry,
      message: `The entry ${quoted(entry)} has the media type ${type}. This home does not accept that format for the kind "${listKey}". It accepts: ${listedTypes(kinds, listKey).join(', ') || 'none'}. Use one of these formats for the entry.`,
    };
  }

  const deck = rules === 'slides' && type === HTML_TYPE;

  // K-PAGE-1
  if ((rules === 'page' || deck) && entry !== 'index.html') {
    return {
      rule: 'K-PAGE-1',
      path: entry,
      message: `The entry of ${rules === 'page' ? 'a page' : 'a deck in the HTML form'} must be the file "index.html" at the top level, but the entry is ${quoted(entry)}. Write the document as "index.html" and set "entry" to "index.html".`,
    };
  }

  // K-TEXT-1
  const textEntry =
    rules === 'page' || rules === 'code' || rules === 'diagram' || deck ||
    (rules === 'document' && type === MARKDOWN_TYPE) ||
    (rules === 'sheet' && type === CSV_TYPE) ||
    (rules === 'image' && type === SVG_TYPE);
  if (textEntry && !isUtf8(bytes)) {
    return {
      rule: 'K-TEXT-1',
      path: entry,
      message: `The entry ${quoted(entry)} is not valid UTF-8. This format is text: save the file with the UTF-8 encoding. If the file is not text (a picture, an archive), give it a kind and a file name for what it is.`,
    };
  }
  const entryProblem = (rule: string, message: string): KindFailure => ({ rule, path: entry, message: `${quoted(entry)}: ${message}` });

  // K-SLIDES-1, K-SLIDES-2, K-LIMIT-1
  if (deck) {
    const problem = await use.checkDeck(withoutMark(decodeUtf8(bytes) ?? ''), entry);
    if (problem) return entryProblem(problem.rule, problem.message);
  }

  // K-SHEET-1
  if (rules === 'sheet' && type === CSV_TYPE) {
    const problem = csvProblem(decodeUtf8(bytes) ?? '');
    if (problem) return entryProblem('K-SHEET-1', problem.message);
  }

  // K-DIAGRAM-1
  if (rules === 'diagram' && type === VEGA_LITE_TYPE) {
    const problem = vegaLiteProblem(bytes);
    if (problem) return entryProblem('K-DIAGRAM-1', problem);
  }

  // K-IMAGE-1, K-IMAGE-2. Here and for a deck and an Office file, K-LIMIT-1 comes from the reader that stopped at a limit.
  if (rules === 'image') {
    if (type === SVG_TYPE) {
      const problem = await use.checkSvg(bytes, entry);
      if (problem) return entryProblem(problem.rule, problem.message);
    } else {
      const problem = rasterProblem(type, bytes);
      if (problem) return entryProblem('K-IMAGE-2', problem);
    }
  }

  // K-OOXML-1 to K-OOXML-4: each Office file of the artifact, of any kind, the entry or not. The entry first,
  // then the others by path, so that the same files always give the same failure.
  const others = files.paths().filter(path => path !== entry).sort();
  for (const path of [entry, ...others]) {
    const format = OOXML_FORMATS.get((path === entry ? storedType : files.type(path)) ?? tableType(path) ?? '');
    if (format === undefined) continue;
    const content = path === entry ? bytes : files.bytes(path);
    if (content === null) continue;
    const problem = await use.checkOoxml(format, content, input.limits, path);
    if (problem) return { rule: problem.rule, path, message: `${quoted(path)}: ${problem.message}` };
  }

  // K-CUSTOM-1
  if (isCustomKind(kind)) {
    if (input.base !== undefined && rules === null) {
      return {
        rule: 'K-CUSTOM-1',
        message: `The artifact has the base kind ${quoted(input.base)}, which is not a standard kind, so its checks cannot be applied. "base" must be one of: ${STANDARD_KINDS.join(', ')}.`,
      };
    }
    // A kind that the home takes only as its base kind has no checks of its own here.
    if (listKey === kind) {
      const problem = use.customCheck(input);
      if (problem) return { rule: 'K-CUSTOM-1', path: entry, message: problem };
    }
  }

  return null;
}

/** The most addresses one warning names. The rest are counted. */
const WARNING_ADDRESSES = 5;

/**
 * Findings that do not stop the operation. This home gives two, for a page or
 * a deck: it refers to an address on a different origin, which the sandbox of
 * the frame will block, or to a file that is not in the version. Only the
 * entry document is read. Never throws, because a warning must not stop what
 * the checks let through.
 */
export async function kindWarnings(input: KindInput, checks: Partial<KindChecks> = {}): Promise<KindWarning[]> {
  try {
    const use: KindChecks = { ...REAL_CHECKS, ...checks };
    const { entry, files } = input;
    const rules = rulesKind(input.kind, input.base);
    const bytes = files.bytes(entry);
    if (bytes === null) return [];
    const type = files.type(entry) ?? mediaTypeOf(entry, bytes);
    if (type !== HTML_TYPE || (rules !== 'page' && rules !== 'slides')) return [];
    const html = decodeUtf8(bytes);
    if (html === null) return [];
    const listed = (items: string[]): string =>
      items.slice(0, WARNING_ADDRESSES).map(quoted).join(', ') + (items.length > WARNING_ADDRESSES ? ` and ${items.length - WARNING_ADDRESSES} more` : '');
    const warnings: KindWarning[] = [];
    const addresses = [...new Set(await use.outsideReferences(withoutMark(html)))];
    if (addresses.length > 0) warnings.push({
      code: 'outside_reference',
      path: entry,
      message: `${quoted(entry)} refers to ${addresses.length === 1 ? 'an address' : 'addresses'} on a different origin: ${listed(addresses)}. The sandbox that shows the artifact blocks each request to a different origin, so that content will not load. Put each such file in the artifact and refer to it with a relative path.`,
    });
    const paths = new Set(files.paths());
    const missing = await use.missingReferences(withoutMark(html), entry, path => paths.has(path));
    if (missing.length > 0) warnings.push({
      code: 'missing_reference',
      path: entry,
      message: `${quoted(entry)} refers to ${missing.length === 1 ? 'a file that is' : 'files that are'} not in the artifact: ${listed(missing)}. Add each such file, or correct the reference.`,
    });
    return warnings;
  } catch {
    return [];
  }
}

/**
 * The media types that `artifact_render` gives for an artifact: its text as
 * Markdown, for a model to read. That is for an Office file, and for a custom
 * kind with no `base`, which no other home or client can show. This home makes
 * no pictures, so `image/png` is never in the list.
 */
export function rendersFor(kind: string, entryType: string, base?: string): string[] {
  const alone = isCustomKind(kind) && base === undefined && isTextMediaType(entryType);
  return OOXML_FORMATS.has(entryType) || alone ? ['text/markdown'] : [];
}

/**
 * What is wrong with the kinds that a configuration lists, or null. `kinds`
 * holds the standard kinds and the custom kinds together, as in the home
 * metadata. A home must accept the base format of each kind it lists, and must
 * have a render and a way to show each format, so a list that this home cannot
 * honor is refused when it starts and not when somebody makes an artifact.
 */
export function kindsProblem(kinds: KindsMap, custom: Readonly<Record<string, CustomKind>>): string | null {
  const BASE_FORMATS: Readonly<Record<string, readonly string[]>> = {
    page: [HTML_TYPE], document: [MARKDOWN_TYPE], slides: [HTML_TYPE], sheet: [CSV_TYPE], diagram: [MERMAID_TYPE], image: [SVG_TYPE, 'image/png'],
  };
  if (Object.keys(kinds).length === 0) return 'the home must list at least one kind.';
  for (const [kind, types] of Object.entries(kinds)) {
    const at = `the kind ${quoted(kind)}`;
    if (!Array.isArray(types) || types.length === 0 || types.some(type => typeof type !== 'string' || !/^[a-z0-9.+-]+\/([a-z0-9.+-]+|\*)$/.test(type)) || new Set(types).size !== types.length) {
      return `${at} needs a list of media types, each one time and in lower case.`;
    }
    const own = Object.hasOwn(custom, kind) ? custom[kind] : undefined;
    if (!own && !STANDARD_KINDS.includes(kind)) return `${at} is not a standard kind (${STANDARD_KINDS.join(', ')}). List a custom kind under "custom_kinds".`;
    if (own && !isCustomKind(kind)) return `${at} is not the name of a custom kind, such as "com.example/whiteboard".`;
    if (own?.base !== undefined && !STANDARD_KINDS.includes(own.base)) return `the "base" of ${at} must be one of ${STANDARD_KINDS.join(', ')}.`;
    if (kind === 'code') {
      if (types.length !== 1 || types[0] !== 'text/*') return 'the list of the kind "code" is always ["text/*"].';
      continue;
    }
    const missing = (BASE_FORMATS[kind] ?? []).filter(type => !types.includes(type));
    if (missing.length > 0) return `${at} must include its base format: ${missing.join(', ')}.`;

    const rules = own ? own.base : kind;
    for (const type of types) {
      if (type === VEGA_LITE_TYPE && rules === 'diagram') return 'this home has no viewer for Vega-Lite, so it cannot list that format.';
      if (type === 'application/pdf') return 'this home has no reader for PDF, so it cannot give its text to a model, which a home that lists PDF must do.';
      if (type.endsWith('/*')) {
        // `text/*` means "each text, with any file name", and only the rules of `code` say what that is.
        if (type === 'text/*' && rules === 'code') continue;
        return `${at} must name each media type. Only "code" and a custom kind with the base "code" can list "text/*".`;
      }
      if (rules === undefined) {
        if (rendersFor(kind, type).length === 0) return `${at} has no "base", so the home must give its text to a model, and it cannot do that for ${type}.`;
      } else if (!kindPermits(rules, type)) return `the rules of the kind "${rules}" do not permit ${type}, which ${at} lists.`;
    }
  }
  return null;
}
