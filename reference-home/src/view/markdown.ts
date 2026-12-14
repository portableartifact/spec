// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Markdown to HTML under the document rules (specification: "Kinds", format
// rules; "How to show an artifact", rules for each format).
//
// The Markdown source is hostile. The output is safe by construction:
//
// - No text of the source is ever written as markup. Raw HTML is read by a
//   small strict reader; a tag on the allowed list is written again from its
//   name and its checked attribute values, and every other character is escaped.
// - No address of the source is ever written into `href` or `src`. A link or an
//   image gets an address only from the two functions of the caller (a file of
//   the artifact, the viewer document of a Markdown file) or is a fragment made
//   from letters and digits. An address on another site is shown as text.
// - Math is rendered by KaTeX to MathML only, with `trust` off.
// - Before the result is returned, an HTML parser reads it and every element
//   and attribute is compared with a fixed list. If one is not on the list
//   (a defect in this file or in a library), the source is shown as plain text.

import katex from 'katex';
import MarkdownIt from 'markdown-it';
import type { MarkdownIt as Markdown, RendererRule, StateBlock, StateCore, StateInline, Token } from 'markdown-it';
import footnote from 'markdown-it-footnote';
import { defaultTreeAdapter, html as htmlNames, parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';

export interface MarkdownOptions {
  /**
   * The address of a file of the artifact, or null when there is no such file.
   * `path` is the relative path as the document wrote it, with percent escapes
   * decoded and without a query or a fragment (for example `../img/a.png`).
   * The caller resolves it against the folder of the document.
   */
  fileUrl(path: string): string | null;
  /**
   * The address of the viewer document of a different Markdown file of the
   * artifact, or null. `path` is as for `fileUrl` and always ends in `.md`.
   * Without this function a link to a Markdown file is shown as text.
   */
  viewUrl?(path: string): string | null;
  /**
   * Called with each address outside the artifact that a link or an image
   * names. The output shows such an address as text, because the frame can
   * open no other site. The host shows a link to it outside the frame.
   */
  outside?(address: string): void;
  /**
   * A prefix for each `id` in the output, so that two rendered texts can be in
   * one document. Letters, digits, `-` and `_` only; other characters are dropped.
   */
  idPrefix?: string;
}

/** A source longer than this is shown as plain text: the time to render must have a bound. */
export const MAX_MARKDOWN_CHARS = 1_000_000;
const MAX_MATH_FORMULAS = 2000;
const MAX_MATH_CHARS = 10_000;
/** The characters of all formulas of one text together. One megabyte of formulas makes up to forty megabytes of MathML. */
const MAX_MATH_TOTAL_CHARS = 200_000;
/**
 * The tokens that all formulas of one text together can get from macros that a
 * formula defines (`\def`, `\newcommand`, `\tag` and the like). KaTeX counts
 * the number of expansions and not their size, so without this bound one
 * formula of ten kilobytes makes tens of megabytes of output.
 */
const MAX_MATH_MACRO_TOKENS = 200_000;
/**
 * The characters of all addresses and image titles of one text together. A
 * link reference definition is written one time and used many times, so without
 * this bound a text of fifty kilobytes makes a hundred megabytes of output.
 */
const MAX_ADDRESS_CHARS = 4_000_000;

// ---------------------------------------------------------------------------
// Text helpers

// An HTML parser drops U+0000 from text without a word. The character below shows that something was there.
const ESCAPES: Record<string, string> = { '\0': '\uFFFD', '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text for an element body or a quoted attribute value. */
export function escapeHtml(text: string): string {
  return text.replace(/[\0&<>"']/g, ch => ESCAPES[ch] ?? ch);
}

/** A character reference that the reader of raw HTML keeps as it is. In text it can only make a character, never markup. */
const CHARACTER_REFERENCE = /^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;

/** Text between the tags of raw HTML: character references stay, everything else that can start markup is escaped. */
function escapeRawText(text: string): string {
  return text.replace(/[&<>"']/g, (ch, offset: number) => {
    if (ch === '&' && CHARACTER_REFERENCE.test(text.slice(offset, offset + 40))) return '&';
    return ESCAPES[ch] ?? ch;
  });
}

function decodePercent(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

/** The part of an `id` made from a heading or a fragment: lower case, spaces as `-`, letters, digits, `-` and `_` only. */
function slugOf(text: string): string {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/\s/gu, '-')
    .replace(/[^\p{L}\p{N}\p{M}_-]/gu, '');
  // Not cut: two long headings can differ only at the end, and a link must go to the correct one.
  return cleaned === '' ? 'section' : cleaned;
}

// ---------------------------------------------------------------------------
// Addresses

/**
 * The scheme of an address, in lower case, or null for a relative reference.
 * Everything before a colon that comes before the first `/`, `?` or `#` counts
 * as a scheme, also when it is not a valid one (`java%0Ascript:`): what is not
 * exactly an accepted scheme is refused.
 */
function schemeOf(address: string): string | null {
  const end = address.search(/[/?#]/);
  const head = end < 0 ? address : address.slice(0, end);
  const colon = head.indexOf(':');
  return colon < 0 ? null : head.slice(0, colon).toLowerCase();
}

/**
 * Schemes a link or an image can name. They are shown as text; no scheme is
 * ever written into `href` or `src`. With `data:` the address is the content,
 * which is not loaded either: the person sees the alternative text and the
 * address.
 */
const SHOWN_SCHEMES = new Set(['http', 'https', 'mailto', 'data']);
/** An address that is longer than this is shown in a box that scrolls. A `data:` address can be a whole picture. */
const LONG_ADDRESS_CHARS = 500;

function acceptedAddress(address: string): boolean {
  const scheme = schemeOf(address);
  return scheme === null || SHOWN_SCHEMES.has(scheme);
}

type Target =
  | { kind: 'fragment'; fragment: string }
  | { kind: 'file'; path: string; fragment: string | null }
  /** Another site, or an address that is not a relative path to a file. Never loaded, never a link. */
  | { kind: 'outside' };

function targetOf(address: string): Target {
  // An address that starts with `/` (or `//`) is resolved against the origin
  // that serves the files, which also serves other things. It is not a file
  // of the artifact "by relative path".
  if (schemeOf(address) !== null || address.startsWith('/')) return { kind: 'outside' };
  const hash = address.indexOf('#');
  const fragment = hash < 0 ? null : (decodePercent(address.slice(hash + 1)) ?? '');
  const beforeHash = hash < 0 ? address : address.slice(0, hash);
  if (beforeHash === '') return fragment === null ? { kind: 'outside' } : { kind: 'fragment', fragment };
  const query = beforeHash.indexOf('?');
  const path = decodePercent(query < 0 ? beforeHash : beforeHash.slice(0, query));
  if (path === null || path === '') return { kind: 'outside' };
  return { kind: 'file', path, fragment };
}

/**
 * Whether an address that the caller gave can be written into `href` or `src`.
 * The caller is the home, not the artifact, but a mistake there must not turn
 * into a script address.
 */
function callerAddressOk(address: unknown): address is string {
  if (typeof address !== 'string' || address === '') return false;
  if (/[\u0000- \u007F\\]/.test(address)) return false;
  const scheme = schemeOf(address);
  return scheme === null || scheme === 'http' || scheme === 'https';
}

// ---------------------------------------------------------------------------
// State of one render

interface LinkFrame {
  close: string;
}

interface RenderState {
  options: MarkdownOptions;
  idPrefix: string;
  hasMermaid: boolean;
  /** Each address written into `href` or `src`. The final check accepts no other. */
  addresses: Set<string>;
  links: LinkFrame[];
  /** Raw phrasing elements open in the inline content being rendered, innermost last. */
  inlineOpen: string[];
  /** The raw elements of the other kinds that are open, innermost last. */
  blockOpen: string[];
  mathLeft: number;
  /** What is left of `MAX_MATH_TOTAL_CHARS`. */
  mathCharsLeft: number;
  /** What is left of `MAX_MATH_MACRO_TOKENS`. */
  mathMacroLeft: number;
  /** What is left of `MAX_ADDRESS_CHARS`. */
  addressCharsLeft: number;
  ids: Set<string>;
  idCounts: Map<string, number>;
  /** The line from which a search for the end of a `$$` block already failed, and where that search stopped. */
  mathBlockFail: { from: number; to: number } | null;
}

const STATE = Symbol('render state');

function stateOf(env: unknown): RenderState {
  const state = (env as Record<symbol, unknown> | undefined)?.[STATE];
  if (state === undefined) throw new Error('render state is missing');
  return state as RenderState;
}

// ---------------------------------------------------------------------------
// Links and images

/** Takes the length of an address or a title from the budget. Over the budget, the source is shown as plain text. */
function chargeAddress(state: RenderState, length: number): void {
  state.addressCharsLeft -= length;
  if (state.addressCharsLeft < 0) throw new RangeError('the addresses of the document make too much text');
}

/** The text of inline content without its markup: for the name of a heading and to compare a link with its address. */
function plainText(tokens: readonly Token[]): string {
  let text = '';
  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'code_inline' || token.type === 'math_inline') text += token.content;
    else if (token.type === 'softbreak' || token.type === 'hardbreak') text += ' ';
    else if (token.children) text += plainText(token.children);
  }
  return text;
}

/** The alternative text of an image. Raw HTML stays as it is written, because the result is an attribute value. */
function altText(tokens: readonly Token[]): string {
  let text = '';
  for (const token of tokens) {
    if (token.type === 'softbreak' || token.type === 'hardbreak') text += '\n';
    else if (token.type === 'image') text += altText(token.children ?? []);
    else if (token.type === 'text' || token.type === 'code_inline' || token.type === 'math_inline' || token.type === 'html_inline') text += token.content;
  }
  return text;
}

function fragmentHref(state: RenderState, fragment: string): string {
  // An empty fragment is the top of the document.
  return fragment === '' ? '#' : '#' + encodeURIComponent(`${state.idPrefix}h-${slugOf(fragment)}`);
}

function callAddress(fn: ((path: string) => string | null) | undefined, self: MarkdownOptions, path: string): string | null {
  if (typeof fn !== 'function') return null;
  try {
    const address = fn.call(self, path);
    return callerAddressOk(address) ? address : null;
  } catch {
    return null;
  }
}

/** Tells the caller of an address that the document only shows as text. A fault of the caller changes nothing in the document. */
function tellOutside(state: RenderState, address: string): void {
  // A `data:` address is no place that the host can link to.
  if (schemeOf(address) === 'data') return;
  try {
    state.options.outside?.(address);
  } catch {
    // The document does not depend on the answer.
  }
}

/** The text of a link that does not navigate: its text, then the address for the person to read. */
function shownAddress(address: string): string {
  return `<span class="address${address.length > LONG_ADDRESS_CHARS ? ' long' : ''}">(${escapeHtml(address)})</span>`;
}

const linkOpen: RendererRule = (tokens, idx, _options, env) => {
  const state = stateOf(env);
  const token = tokens[idx] as Token;
  const href = String(token.attrGet('href') ?? '');
  chargeAddress(state, href.length);
  const target = targetOf(href);

  let navigate: string | null = null;
  if (target.kind === 'fragment') {
    navigate = fragmentHref(state, target.fragment);
  } else if (target.kind === 'file' && /\.md$/i.test(target.path)) {
    const address = callAddress(state.options.viewUrl, state.options, target.path);
    if (address !== null) {
      chargeAddress(state, address.length);
      // The other document is rendered with no prefix for its ids.
      const fragment = target.fragment === null || target.fragment === '' || address.includes('#') ? '' : '#' + encodeURIComponent(`h-${slugOf(target.fragment)}`);
      navigate = address + fragment;
      state.addresses.add(navigate);
    }
  }
  if (target.kind === 'outside') tellOutside(state, href);
  if (navigate !== null) {
    state.links.push({ close: '</a>' });
    return `<a href="${escapeHtml(navigate)}">`;
  }

  // The frame cannot open another site, and a link that fails without a word
  // is worse than no link: show the text and the address, and navigate nowhere.
  let depth = 0;
  let end = idx + 1;
  for (; end < tokens.length; end++) {
    const type = (tokens[end] as Token).type;
    if (type === 'link_open') depth++;
    else if (type === 'link_close' && depth-- === 0) break;
  }
  const text = plainText(tokens.slice(idx + 1, end)).trim();
  const isAddress = token.markup === 'autolink' || token.markup === 'linkify' || text === href || `mailto:${text}` === href;
  if (isAddress) {
    state.links.push({ close: '</span>' });
    return '<span class="address">';
  }
  state.links.push({ close: `</span> ${shownAddress(href)}` });
  return '<span class="link-text">';
};

const linkClose: RendererRule = (_tokens, _idx, _options, env) => stateOf(env).links.pop()?.close ?? '';

interface ImageExtras {
  title?: string | null;
  width?: string | null;
  height?: string | null;
}

/** An image of the artifact as an `img` element, or the alternative text and the address when it is not loaded. */
function imageHtml(state: RenderState, src: string, alt: string, extras: ImageExtras): string {
  chargeAddress(state, src.length + (extras.title?.length ?? 0));
  const target = targetOf(src);
  if (target.kind === 'file') {
    const address = callAddress(state.options.fileUrl, state.options, target.path);
    if (address !== null) {
      chargeAddress(state, address.length);
      state.addresses.add(address);
      let attrs = ` src="${escapeHtml(address)}" alt="${escapeHtml(alt)}"`;
      if (extras.title) attrs += ` title="${escapeHtml(extras.title)}"`;
      if (extras.width) attrs += ` width="${extras.width}"`;
      if (extras.height) attrs += ` height="${extras.height}"`;
      return `<img${attrs} loading="lazy">`;
    }
  }
  // A remote image is not loaded (the viewer must not tell another site that
  // the document was opened), and a file that is not there cannot be.
  if (target.kind === 'outside') tellOutside(state, src);
  const label = alt === '' ? '' : `${escapeHtml(alt)} `;
  return `<span class="image-link">${label}${shownAddress(src)}</span>`;
}

const image: RendererRule = (tokens, idx, _options, env) => {
  const token = tokens[idx] as Token;
  const alt = altText(token.children ?? []);
  const title = token.attrGet('title');
  return imageHtml(stateOf(env), String(token.attrGet('src') ?? ''), alt, { title: title === null ? null : String(title) });
};

// ---------------------------------------------------------------------------
// Raw HTML

interface RawElement {
  /** Has no end tag. */
  empty?: true;
  /** Phrasing content: this file closes it at the end of the paragraph, so that it cannot run into what follows. */
  phrasing?: true;
}

const RAW_ELEMENTS: Record<string, RawElement> = {
  br: { empty: true },
  img: { empty: true },
  sub: { phrasing: true },
  sup: { phrasing: true },
  kbd: { phrasing: true },
  mark: { phrasing: true },
  u: { phrasing: true },
  details: {},
  summary: {},
  table: {},
  thead: {},
  tbody: {},
  tr: {},
  td: {},
  th: {},
};

/**
 * Ends each raw element that is open from `depth` on. Only a table needs an end
 * tag for that: an HTML parser ends everything inside a table with it, and lets
 * no end tag from outside reach into an open one.
 */
function endRaw(state: RenderState, depth: number): string {
  let out = '';
  while (state.blockOpen.length > depth) if (state.blockOpen.pop() === 'table') out += '</table>';
  return out;
}

// The forms of CommonMark 0.31.2, section 6.6. A tag that does not have exactly
// this form is not a tag here, and is shown as text.
const ATTRIBUTE = String.raw`\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>` + '`' + String.raw`]+|'[^']*'|"[^"]*"))?`;
const OPEN_TAG = new RegExp(String.raw`<([A-Za-z][A-Za-z0-9-]*)((?:${ATTRIBUTE})*)\s*/?>`, 'y');
const CLOSE_TAG = /<\/([A-Za-z][A-Za-z0-9-]*)\s*>/y;
const ATTRIBUTE_PARTS = new RegExp(String.raw`\s+([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:([^\s"'=<>` + '`' + String.raw`]+)|'([^']*)'|"([^"]*)"))?`, 'g');

/**
 * Where a comment, a CDATA section, a processing instruction or a declaration that starts at `at` ends, or -1.
 * `noEnd` holds the end marks that are known not to come again in `raw`.
 */
function specialEnd(raw: string, at: number, noEnd: Set<string>): number {
  let terminator: string;
  let from: number;
  if (raw.startsWith('<!--', at)) {
    terminator = '-->';
    from = at + 4;
    // `<!-->` and `<!--->` are complete comments for an HTML parser.
    if (raw.startsWith('>', from)) return from + 1;
    if (raw.startsWith('->', from)) return from + 2;
  } else if (raw.startsWith('<![CDATA[', at)) {
    terminator = ']]>';
    from = at + 9;
  } else if (raw.startsWith('<?', at)) {
    terminator = '?>';
    from = at + 2;
  } else if (raw.startsWith('<!', at)) {
    terminator = '>';
    from = at + 2;
  } else {
    return -1;
  }
  // When one search for an end mark fails, each later search for it fails too.
  // Without this note, a text of many `<!--` is searched to its end many times.
  if (noEnd.has(terminator)) return -1;
  const end = raw.indexOf(terminator, from);
  if (end < 0) noEnd.add(terminator);
  return end < 0 ? -1 : end + terminator.length;
}

/** The attributes of a start tag, names in lower case, values with character references decoded. The first of two wins, as in a browser. */
function rawAttributes(text: string): Map<string, string> {
  const attrs = new Map<string, string>();
  ATTRIBUTE_PARTS.lastIndex = 0;
  for (let match = ATTRIBUTE_PARTS.exec(text); match !== null; match = ATTRIBUTE_PARTS.exec(text)) {
    const name = (match[1] as string).toLowerCase();
    if (attrs.has(name)) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    // Without a backslash in it, `unescapeAll` decodes one character reference and nothing else.
    attrs.set(name, value.replace(/&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g, ref => markdown.utils.unescapeAll(ref)));
  }
  return attrs;
}

function spanValue(value: string | undefined): string | null {
  if (value === undefined || !/^[0-9]{1,4}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= 1000 ? String(n) : null;
}

function sizeValue(value: string | undefined): string | null {
  return value !== undefined && /^[0-9]{1,5}$/.test(value) ? String(Number(value)) : null;
}

/** The start tag of an allowed element, written again from checked values. Null: show the source tag as text. */
function rawStartTag(state: RenderState, name: string, attrs: Map<string, string>): string | null {
  if (name === 'img') {
    const src = attrs.get('src');
    if (src === undefined || src.trim() === '') return null;
    const normalized = markdown.normalizeLink(src.trim());
    if (!acceptedAddress(normalized)) return null;
    return imageHtml(state, normalized, attrs.get('alt') ?? '', { width: sizeValue(attrs.get('width')), height: sizeValue(attrs.get('height')) });
  }
  if (name === 'td' || name === 'th') {
    let out = `<${name}`;
    const colspan = spanValue(attrs.get('colspan'));
    const rowspan = spanValue(attrs.get('rowspan'));
    const align = attrs.get('align')?.trim().toLowerCase();
    if (colspan !== null) out += ` colspan="${colspan}"`;
    if (rowspan !== null) out += ` rowspan="${rowspan}"`;
    if (align === 'left' || align === 'center' || align === 'right') out += ` align="${align}"`;
    return out + '>';
  }
  // Every other allowed element has no attribute: an event handler, a style, a class or an id is dropped.
  return `<${name}>`;
}

/**
 * Raw HTML as safe markup. `open` is the list of raw phrasing elements that are
 * open at this point; the caller closes what is left in it.
 */
function sanitizeRaw(raw: string, state: RenderState, open: string[]): { html: string; passed: boolean } {
  let out = '';
  let passed = false;
  let at = 0;
  const noEnd = new Set<string>();
  while (at < raw.length) {
    const lt = raw.indexOf('<', at);
    if (lt < 0) {
      out += escapeRawText(raw.slice(at));
      break;
    }
    out += escapeRawText(raw.slice(at, lt));

    const special = specialEnd(raw, lt, noEnd);
    if (special > 0) {
      out += escapeHtml(raw.slice(lt, special));
      at = special;
      continue;
    }

    CLOSE_TAG.lastIndex = lt;
    const close = CLOSE_TAG.exec(raw);
    if (close !== null) {
      const name = (close[1] as string).toLowerCase();
      const element = Object.hasOwn(RAW_ELEMENTS, name) ? RAW_ELEMENTS[name] : undefined;
      let written = false;
      if (element !== undefined && !element.empty) {
        if (element.phrasing) {
          const depth = open.lastIndexOf(name);
          if (depth >= 0) {
            while (open.length > depth) out += `</${open.pop() as string}>`;
            written = true;
          }
        } else {
          const depth = state.blockOpen.lastIndexOf(name);
          if (depth >= 0) {
            // What was opened inside it ends with it.
            while (open.length > 0) out += `</${open.pop() as string}>`;
            out += endRaw(state, depth + 1);
            state.blockOpen.pop();
            out += `</${name}>`;
            written = true;
          }
        }
      }
      // An end tag with no start tag of ours does nothing useful, and it could
      // close an element that this renderer opened: it is text.
      if (written) passed = true;
      else out += escapeHtml(close[0]);
      at = lt + close[0].length;
      continue;
    }

    OPEN_TAG.lastIndex = lt;
    const start = OPEN_TAG.exec(raw);
    if (start !== null) {
      const name = (start[1] as string).toLowerCase();
      const element = Object.hasOwn(RAW_ELEMENTS, name) ? RAW_ELEMENTS[name] : undefined;
      const tag = element === undefined ? null : rawStartTag(state, name, rawAttributes(start[2] ?? ''));
      if (element === undefined || tag === null) {
        out += escapeHtml(start[0]);
      } else {
        out += tag;
        passed = true;
        if (element.phrasing) open.push(name);
        else if (!element.empty) state.blockOpen.push(name);
      }
      at = lt + start[0].length;
      continue;
    }

    out += '&lt;';
    at = lt + 1;
  }
  return { html: out, passed };
}

const htmlInline: RendererRule = (tokens, idx, _options, env) => {
  const state = stateOf(env);
  return sanitizeRaw((tokens[idx] as Token).content, state, state.inlineOpen).html;
};

const htmlBlock: RendererRule = (tokens, idx, _options, env) => {
  const open: string[] = [];
  const { html, passed } = sanitizeRaw((tokens[idx] as Token).content, stateOf(env), open);
  let closing = '';
  while (open.length > 0) closing += `</${open.pop() as string}>`;
  // A block with nothing allowed in it is only text: give it a paragraph that keeps its lines.
  if (!passed) return `<p class="raw-html">${html.replace(/\n+$/, '')}</p>\n`;
  return closing === '' ? html : html.replace(/\n*$/, '') + closing + '\n';
};

// ---------------------------------------------------------------------------
// Math

/** The macro of a formula as KaTeX keeps it after `\def`, `\newcommand` or `\let`. */
interface MacroBody {
  tokens: { text: string }[];
  unexpandable?: boolean;
}

/** The part of the macro expander of KaTeX that this file uses. */
interface MacroExpander {
  consumeArgs(count: number): unknown;
  popToken(): unknown;
}

/** The forms a macro has in the `macros` setting of KaTeX. */
type MacroValue = string | object | ((expander: MacroExpander) => string | object);
type MacroTable = Record<string, MacroValue>;

/**
 * The commands that print to the terminal in LaTeX. KaTeX writes their text to
 * the console, which here is the log of the home: a document must not write
 * lines into it. These take the same argument and do nothing.
 */
const SILENT_MACROS: MacroTable = {
  '\\message': expander => (expander.consumeArgs(1), ''),
  '\\errmessage': expander => (expander.consumeArgs(1), ''),
  '\\show': expander => (expander.popToken(), ''),
};

function isMacroBody(value: unknown): value is MacroBody {
  return typeof value === 'object' && value !== null && Array.isArray((value as { tokens?: unknown }).tokens);
}

/**
 * Whether one expansion of the macro can write an argument more than one time.
 * The tokens are in the order of KaTeX (last first), and this reads them as
 * the expansion in KaTeX does: `##` is one `#`, `#` and a digit is an argument.
 */
function repeatsArgument(tokens: readonly { text: string }[]): boolean {
  const seen = new Set<string>();
  for (let i = tokens.length - 1; i > 0; i--) {
    if (tokens[i]?.text !== '#') continue;
    const next = tokens[--i]?.text ?? '';
    if (next === '#') continue;
    if (seen.has(next)) return true;
    seen.add(next);
  }
  return false;
}

/**
 * The object KaTeX gets as its `macros` setting for one formula. KaTeX writes
 * each macro that the formula defines into this object, and reads it from
 * there each time the macro is used. The object puts a count on each use, so
 * that the tokens a formula gets from its own macros have a bound:
 *
 * - a macro with no argument, or with each argument one time, adds only its
 *   own tokens, and each use takes that number from the budget of the text;
 * - a macro that writes an argument two times can double the text on each
 *   use (`\def\d#1{\d{#1#1}}`), and no count of uses stops that: it is refused.
 *
 * The error is not a `ParseError`, so KaTeX does not catch it, and the
 * formula is shown as its source.
 */
function boundedMacros(state: RenderState): MacroTable {
  const charge = (cost: number): void => {
    state.mathMacroLeft -= Math.max(1, cost);
    if (state.mathMacroLeft < 0) throw new RangeError('the macros of the formulas make too much text');
  };
  const guarded = (value: MacroValue): MacroValue => {
    if (typeof value === 'string') {
      return () => {
        charge(value.length);
        return value;
      };
    }
    // A name that `\let` made equal to one token that is not a macro. KaTeX reads the mark from the object itself.
    if (isMacroBody(value) && value.unexpandable !== true) {
      if (repeatsArgument(value.tokens)) throw new RangeError('a macro of the formula writes an argument more than one time');
      return () => {
        charge(value.tokens.length);
        return value;
      };
    }
    // A function is a value this object made before (KaTeX puts an old value back at the end of a group).
    return value;
  };
  return new Proxy<MacroTable>(
    { ...SILENT_MACROS },
    {
      set(target, name, value: MacroValue) {
        if (typeof name === 'string') target[name] = guarded(value);
        return true;
      },
      defineProperty() {
        return false;
      },
    },
  );
}

/** The MathML elements that hold text. An HTML parser reads an element inside one of them as an HTML element. */
const MATHML_TEXT_ELEMENTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
const MATHML_TAG = /<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:\s+[^\s"=<>/]+(?:="[^"]*")?)*)\s*(\/?)>/g;

/**
 * The markup of KaTeX with each `mi`, `mo`, `mn`, `ms` and `mtext` that has
 * an element inside it written as `mrow`.
 *
 * KaTeX writes, for example, `<mo><mover>…</mover></mo>` for `\overset`. In a
 * document that a browser reads as HTML, an element inside `mo` is not
 * MathML: the browser shows the two parts side by side, and the final check
 * of this file refuses the output. As an `mrow` the same content is MathML.
 */
function mathmlForHtml(markup: string): string {
  interface Open {
    name: string;
    /** Where the name is in the start tag. */
    at: number;
    rename: boolean;
  }
  const open: Open[] = [];
  const edits: { at: number; length: number }[] = [];
  MATHML_TAG.lastIndex = 0;
  for (let tag = MATHML_TAG.exec(markup); tag !== null; tag = MATHML_TAG.exec(markup)) {
    const name = tag[2] as string;
    if (tag[1] === '/') {
      const top = open.pop();
      // Not the form KaTeX writes. The final check decides about the text as it is.
      if (top === undefined || top.name !== name) return markup;
      if (top.rename) edits.push({ at: top.at, length: name.length }, { at: tag.index + 2, length: name.length });
      continue;
    }
    const parent = open[open.length - 1];
    if (parent !== undefined && MATHML_TEXT_ELEMENTS.has(parent.name)) parent.rename = true;
    if (tag[4] !== '/') open.push({ name, at: tag.index + 1, rename: false });
  }
  if (open.length > 0 || edits.length === 0) return markup;
  edits.sort((a, b) => a.at - b.at);
  let out = '';
  let from = 0;
  for (const edit of edits) {
    out += markup.slice(from, edit.at) + 'mrow';
    from = edit.at + edit.length;
  }
  return out + markup.slice(from);
}

function mathHtml(state: RenderState, tex: string, display: boolean): string {
  const source = (): string => {
    const mark = display ? '$$' : '$';
    return `<code class="math-source">${escapeHtml(mark + tex + mark)}</code>`;
  };
  if (state.mathLeft <= 0 || tex.length > MAX_MATH_CHARS || tex.length > state.mathCharsLeft) return source();
  state.mathLeft--;
  state.mathCharsLeft -= tex.length;
  try {
    return mathmlForHtml(
      katex.renderToString(tex, {
        displayMode: display,
        // MathML only: the HTML output of KaTeX needs its style sheet and its fonts.
        output: 'mathml',
        // No \href, \url, \includegraphics, \htmlClass, \htmlId, \htmlStyle, \htmlData.
        trust: false,
        throwOnError: false,
        errorColor: '#cc0000',
        strict: 'ignore',
        // The default of KaTeX. It is a count of expansions, and `boundedMacros` puts the bound on their size.
        maxExpand: 1000,
        maxSize: 50,
        // A new object for each formula: a \gdef in one formula must not change the next one.
        macros: boundedMacros(state),
        globalGroup: false,
      }),
    );
  } catch {
    // `throwOnError: false` covers parse errors only. Very deep nesting ends
    // in a RangeError, and so does a formula over the bound on macros.
    return source();
  }
}

/** White space as Unicode has it, a no-break space also. */
function isWhite(code: number): boolean {
  return /\s/.test(String.fromCharCode(code));
}

/** `$…$` and `$$…$$` inside a paragraph. The rules for `$` are those of Pandoc, so that "$5 and $10" is not math. */
function mathInline(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const start = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(start) !== 0x24) return false;
  const display = start + 1 < max && src.charCodeAt(start + 1) === 0x24;
  const width = display ? 2 : 1;
  const from = start + width;
  if (from >= max) return false;
  if (!display && isWhite(src.charCodeAt(from))) return false;

  let end = -1;
  for (let pos = from; pos < max; pos++) {
    const code = src.charCodeAt(pos);
    if (code === 0x5c) {
      pos++;
    } else if (code === 0x24 && (!display || (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24))) {
      end = pos;
      break;
    }
  }
  if (end <= from) return false;
  if (!display) {
    if (isWhite(src.charCodeAt(end - 1))) return false;
    const after = end + 1 < max ? src.charCodeAt(end + 1) : 0;
    if (after >= 0x30 && after <= 0x39) return false;
  }
  const content = src.slice(from, end);
  if (content.trim() === '') return false;

  if (!silent) {
    const token = state.push('math_inline', 'math', 0);
    token.content = content;
    token.markup = display ? '$$' : '$';
  }
  state.pos = end + width;
  return true;
}

/** A `$$` block. It is a block of its own because a formula often has lines that start with `+`, `-` or `=`. */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if ((state.sCount[startLine] as number) - state.blkIndent >= 4) return false;
  const src = state.src;
  const lineText = (line: number): string => src.slice((state.bMarks[line] as number) + (state.tShift[line] as number), state.eMarks[line] as number);
  const first = lineText(startLine);
  if (!first.startsWith('$$')) return false;

  const lines: string[] = [];
  let next = -1;
  const opening = first.slice(2).trimEnd();
  if (opening.endsWith('$$')) {
    const inner = opening.slice(0, -2);
    // `$$a$$ and $$b$$` on one line is two formulas in a paragraph.
    if (inner.trim() === '' || inner.includes('$$')) return false;
    lines.push(inner);
    next = startLine + 1;
  } else {
    if (opening.includes('$$')) return false;
    const render = stateOf(state.env);
    const failed = render.mathBlockFail;
    if (failed !== null && startLine > failed.from && startLine < failed.to) return false;
    lines.push(opening);
    let line = startLine + 1;
    for (; line < endLine; line++) {
      if ((state.sCount[line] as number) < state.blkIndent && !state.isEmpty(line)) break;
      const text = lineText(line).trimEnd();
      if (text.endsWith('$$')) {
        lines.push(text.slice(0, -2));
        next = line + 1;
        break;
      }
      lines.push(text);
    }
    if (next < 0) {
      // No end. Without this note, a text of many `$$` lines makes each of them search to the end again.
      render.mathBlockFail = { from: startLine, to: line };
      return false;
    }
  }
  const content = lines.join('\n');
  if (content.trim() === '') return false;
  if (silent) return true;

  const token = state.push('math_block', 'math', 0);
  token.block = true;
  token.content = content;
  token.markup = '$$';
  token.map = [startLine, next];
  state.line = next;
  return true;
}

// ---------------------------------------------------------------------------
// Strikethrough

// Two marks for the code of markdown-it that pairs delimiters, so that one
// tilde pairs only with one, and two only with two. The second is no real marker.
const TWO_TILDES = 0x7e;
const ONE_TILDE = 0x17e;

/**
 * GFM strikethrough: text between one or two tildes, the same number on each
 * side. Three or more tildes are text. The rule of markdown-it knows only two.
 */
function strikethrough(state: StateInline, silent: boolean): boolean {
  if (silent || state.src.charCodeAt(state.pos) !== 0x7e) return false;
  const run = state.scanDelims(state.pos, true);
  const token = state.push('text', '', 0);
  token.content = '~'.repeat(run.length);
  if (run.length <= 2) {
    state.delimiters.push({
      marker: run.length === 2 ? TWO_TILDES : ONE_TILDE,
      // Turns off the "rule of three", which is for emphasis only.
      length: 0,
      token: state.tokens.length - 1,
      end: -1,
      open: run.can_open,
      close: run.can_close,
    });
  }
  state.pos += run.length;
  return true;
}

function strikethroughPairs(state: StateInline): boolean {
  for (const delimiters of [state.delimiters, ...state.tokens_meta.map(meta => meta?.delimiters)]) {
    for (const opener of delimiters ?? []) {
      if ((opener.marker !== TWO_TILDES && opener.marker !== ONE_TILDE) || opener.end < 0) continue;
      const closer = delimiters?.[opener.end];
      if (closer === undefined) continue;
      for (const [at, nesting] of [[opener.token, 1], [closer.token, -1]] as const) {
        const token = state.tokens[at] as Token;
        token.type = nesting === 1 ? 's_open' : 's_close';
        token.tag = 's';
        token.nesting = nesting;
        token.markup = token.content;
        token.content = '';
      }
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Headings, task lists, code, footnotes

function headingIds(core: StateCore): void {
  const state = stateOf(core.env);
  const tokens = core.tokens;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as Token;
    if (token.type !== 'heading_open') continue;
    const inline = tokens[i + 1];
    const base = slugOf(inline !== undefined && inline.type === 'inline' ? plainText(inline.children ?? []) : '');
    let slug = base;
    // The search for a free name starts where the last one for this heading text ended.
    let n = state.idCounts.get(base) ?? 0;
    while (state.ids.has(slug)) slug = `${base}-${++n}`;
    state.idCounts.set(base, n);
    state.ids.add(slug);
    // The prefix `h-` keeps an id apart from the ids of footnotes and from
    // every name a script of the viewer reads from `window` or `document`.
    token.attrSet('id', `${state.idPrefix}h-${slug}`);
  }
}

/** GFM task list items: `- [ ] text` and `- [x] text`. The box is shown and cannot be changed. */
function taskLists(core: StateCore): void {
  const tokens = core.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i] as Token;
    if (inline.type !== 'inline' || (tokens[i - 1] as Token).type !== 'paragraph_open' || (tokens[i - 2] as Token).type !== 'list_item_open') continue;
    const first = inline.children?.[0];
    if (first === undefined || first.type !== 'text') continue;
    const match = /^\[([ xX])\](?:\s+|$)/.exec(first.content);
    if (match === null) continue;
    first.content = first.content.slice(match[0].length);
    const box = new core.Token('task_box', 'input', 0);
    box.meta = { checked: match[1] !== ' ' };
    (inline.children as Token[]).unshift(box);
    (tokens[i - 2] as Token).attrJoin('class', 'task-list-item');
  }
}

const taskBox: RendererRule = (tokens, idx) => `<input type="checkbox" disabled${(tokens[idx] as Token).meta?.checked === true ? ' checked' : ''}> `;

const fence: RendererRule = (tokens, idx, _options, env) => {
  const token = tokens[idx] as Token;
  const language = markdown.utils.unescapeAll(token.info).trim().split(/\s+/)[0] ?? '';
  if (language.toLowerCase() === 'mermaid') {
    stateOf(env).hasMermaid = true;
    // Not the class `mermaid`: the Mermaid script must render nothing on its
    // own, before the script of the viewer has set the strict configuration.
    return `<pre class="diagram" data-diagram="mermaid">${escapeHtml(token.content)}</pre>\n`;
  }
  const name = /^[A-Za-z0-9_+#.-]{1,40}$/.test(language) ? ` class="language-${language}"` : '';
  return `<pre><code${name}>${escapeHtml(token.content)}</code></pre>\n`;
};

interface FootnoteItem {
  label?: string;
  count?: number;
  /** Only for the inline form, which is off here. */
  tokens?: Token[];
  content?: string;
}

/**
 * Moves the text of each footnote to the end of the document. It takes the
 * place of the rule of the same name in markdown-it-footnote, which copies the
 * full list of tokens one time for each footnote: forty thousand footnotes
 * (less than one megabyte) took sixteen seconds there. This one reads each
 * token one time. A definition inside a definition keeps its own text.
 */
function footnoteTail(core: StateCore): void {
  const footnotes = (core.env as { footnotes?: { list?: FootnoteItem[] } } | undefined)?.footnotes;
  if (footnotes === undefined || footnotes === null) return;

  const bodies = new Map<string, Token[]>();
  const kept: Token[] = [];
  const open: { label: string; tokens: Token[] }[] = [];
  for (const token of core.tokens) {
    if (token.type === 'footnote_reference_open') {
      open.push({ label: String((token.meta as { label?: unknown } | null)?.label), tokens: [] });
    } else if (token.type === 'footnote_reference_close') {
      const done = open.pop();
      if (done !== undefined) bodies.set(done.label, done.tokens);
    } else {
      (open[open.length - 1]?.tokens ?? kept).push(token);
    }
  }
  core.tokens = kept;

  const list = footnotes.list;
  if (!Array.isArray(list)) return;
  kept.push(new core.Token('footnote_block_open', '', 1));
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item === undefined) continue;
    const start = new core.Token('footnote_open', '', 1);
    start.meta = { id: i, label: item.label };
    kept.push(start);

    if (Array.isArray(item.tokens)) {
      const paragraphOpen = new core.Token('paragraph_open', 'p', 1);
      paragraphOpen.block = true;
      const inline = new core.Token('inline', '', 0);
      inline.children = item.tokens;
      inline.content = String(item.content ?? '');
      const paragraphClose = new core.Token('paragraph_close', 'p', -1);
      paragraphClose.block = true;
      kept.push(paragraphOpen, inline, paragraphClose);
    } else if (typeof item.label === 'string') {
      for (const token of bodies.get(item.label) ?? []) kept.push(token);
    }

    // The links back to the references go inside the last paragraph of the footnote.
    const last = kept[kept.length - 1];
    const lastParagraph = last !== undefined && last.type === 'paragraph_close' ? (kept.pop() as Token) : null;
    const count = typeof item.count === 'number' && item.count > 0 ? item.count : 1;
    for (let sub = 0; sub < count; sub++) {
      const anchor = new core.Token('footnote_anchor', '', 0);
      anchor.meta = { id: i, subId: sub, label: item.label };
      kept.push(anchor);
    }
    if (lastParagraph !== null) kept.push(lastParagraph);
    kept.push(new core.Token('footnote_close', '', -1));
  }
  kept.push(new core.Token('footnote_block_close', '', -1));
}

function footnoteNumber(token: Token): { n: number; sub: number } {
  const id = Number(token.meta?.id);
  const sub = Number(token.meta?.subId);
  return { n: Number.isSafeInteger(id) && id >= 0 ? id + 1 : 0, sub: Number.isSafeInteger(sub) && sub > 0 ? sub : 0 };
}

const footnoteRef: RendererRule = (tokens, idx, _options, env) => {
  const prefix = stateOf(env).idPrefix;
  const { n, sub } = footnoteNumber(tokens[idx] as Token);
  const suffix = sub > 0 ? `-${sub}` : '';
  const caption = sub > 0 ? `[${n}:${sub}]` : `[${n}]`;
  return `<sup class="footnote-ref"><a href="#${prefix}fn-${n}" id="${prefix}fnref-${n}${suffix}">${caption}</a></sup>`;
};

const footnoteOpen: RendererRule = (tokens, idx, _options, env) => {
  const { n } = footnoteNumber(tokens[idx] as Token);
  return `<li id="${stateOf(env).idPrefix}fn-${n}" class="footnote-item">`;
};

const footnoteAnchor: RendererRule = (tokens, idx, _options, env) => {
  const { n, sub } = footnoteNumber(tokens[idx] as Token);
  const suffix = sub > 0 ? `-${sub}` : '';
  // U+FE0E asks for the text form of the arrow, not the emoji form.
  return ` <a href="#${stateOf(env).idPrefix}fnref-${n}${suffix}" class="footnote-backref">↩︎</a>`;
};

// ---------------------------------------------------------------------------
// The parser

/**
 * How many characters after `www.` at `pos` are part of an extended www
 * autolink, or 0 when there is no link (GFM 0.29, section 6.9).
 */
function wwwLength(text: string, pos: number): number {
  const before = text[pos - 'www.'.length - 1];
  if (before !== undefined && !/[\s*_~(]/.test(before)) return 0;
  const rest = /^[^\s<]*/.exec(text.slice(pos))![0];
  // The domain: parts of letters, digits, `-` and `_` between periods, and no `_` in the last two parts.
  const domain = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/u.exec(rest)?.[0];
  if (domain === undefined || `www.${domain}`.split('.').slice(-2).some(part => part.includes('_'))) return 0;
  let end = rest.length;
  let open = 0;
  for (const ch of rest) open += ch === '(' ? 1 : ch === ')' ? -1 : 0;
  // What ends the sentence around the link is not part of it.
  while (end > domain.length) {
    const last = rest[end - 1]!;
    if (/[?!.,:*_~]/.test(last)) end -= 1;
    else if (last === ')' && open < 0) {
      end -= 1;
      open += 1;
    } else if (last === ';') {
      const reference = /&[A-Za-z0-9]{1,32};$/.exec(rest.slice(Math.max(0, end - 40), end));
      if (reference === null) break;
      end -= reference[0].length;
    } else break;
  }
  return Math.max(end, domain.length);
}

function createMarkdown(): Markdown {
  // `html: true` only makes the parser find raw HTML as CommonMark defines it.
  // The two rules that would write it out are replaced below.
  const md = new MarkdownIt('default', { html: true, linkify: true, typographer: false, breaks: false, xhtmlOut: false });
  md.validateLink = acceptedAddress;
  // GFM makes a link from a text that starts with `www.`. The general search for host names stays off: with it, a file
  // name such as README.md is a link to a different site.
  md.linkify.add('www.', { validate: wwwLength, normalize: match => void (match.url = `http://${match.url}`) });
  md.use(footnote as unknown as (md: Markdown) => void);
  // `^[text]` is not a GFM footnote, and it would take text such as "x^[1]".
  md.inline.ruler.disable('footnote_inline');
  md.core.ruler.at('footnote_tail', footnoteTail);

  md.inline.ruler.after('escape', 'math_inline', mathInline);
  md.inline.ruler.at('strikethrough', strikethrough);
  md.inline.ruler2.at('strikethrough', strikethroughPairs);
  md.block.ruler.before('fence', 'math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.core.ruler.push('heading_ids', headingIds);
  md.core.ruler.push('task_lists', taskLists);

  // At its nesting limit, the parser leaves out all that is inside: no more than 49 lists or 99 quotes, one in the
  // other. CommonMark has no such limit, so a person would not see a text that is in the file. The document is then shown
  // as plain text, with a note (see `renderMarkdown`). The limit itself stays: it keeps the stack of the home small.
  const tokenize = md.block.tokenize.bind(md.block);
  md.block.tokenize = (state, startLine, endLine) => {
    if (state.level >= md.options.maxNesting!) {
      const line = state.skipEmptyLines(startLine);
      if (line < endLine && state.sCount[line]! >= state.blkIndent) throw new RangeError('the blocks of the document have too many levels');
    }
    tokenize(state, startLine, endLine);
  };

  const rules = md.renderer.rules;
  rules.html_inline = htmlInline;
  rules.html_block = htmlBlock;
  rules.link_open = linkOpen;
  rules.link_close = linkClose;
  rules.image = image;
  rules.fence = fence;
  rules.task_box = taskBox;
  rules.math_inline = (tokens, idx, _options, env) => mathHtml(stateOf(env), (tokens[idx] as Token).content, (tokens[idx] as Token).markup === '$$');
  rules.math_block = (tokens, idx, _options, env) => `<p class="math-block">${mathHtml(stateOf(env), (tokens[idx] as Token).content, true)}</p>\n`;
  rules.footnote_ref = footnoteRef;
  rules.footnote_block_open = () => '<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n';
  rules.footnote_block_close = () => '</ol>\n</section>\n';
  rules.footnote_open = footnoteOpen;
  rules.footnote_close = () => '</li>\n';
  rules.footnote_anchor = footnoteAnchor;

  // A raw phrasing element that the source did not close ends with its
  // paragraph, heading or table cell. If it did not, an open `u` would go on
  // into everything that follows, also outside the rendered text. A raw table
  // that starts in the middle of a paragraph ends with it also. One that starts
  // a block of its own can hold blocks of Markdown, so it ends with the document.
  const renderInline = md.renderer.renderInline.bind(md.renderer);
  md.renderer.renderInline = (tokens, options, env) => {
    const state = stateOf(env);
    const outer = state.inlineOpen;
    state.inlineOpen = [];
    const depth = state.blockOpen.length;
    let out = renderInline(tokens, options, env);
    while (state.inlineOpen.length > 0) out += `</${state.inlineOpen.pop() as string}>`;
    state.inlineOpen = outer;
    const table = state.blockOpen.indexOf('table', depth);
    return table < 0 ? out : out + endRaw(state, table);
  };
  return md;
}

const markdown = createMarkdown();

// ---------------------------------------------------------------------------
// The final check

type Check = (value: string, addresses: ReadonlySet<string>) => boolean;

const anyText: Check = () => true;
const className: Check = value => /^[A-Za-z0-9_+#. -]{0,120}$/.test(value);
const idValue: Check = value => value !== '' && !/[^\p{L}\p{N}\p{M}_-]/u.test(value);
const integer: Check = value => /^[0-9]{1,5}$/.test(value);
/** CommonMark permits nine digits in the number of a list item. */
const listStart: Check = value => /^[0-9]{1,9}$/.test(value);
const empty: Check = value => value === '';
const oneOf =
  (...values: string[]): Check =>
  value =>
    values.includes(value);

const NO_ATTRIBUTES: Record<string, Check> = {};
const CLASS_ONLY: Record<string, Check> = { class: className };
const CELL: Record<string, Check> = {
  style: value => /^text-align:(left|center|right)$/.test(value),
  colspan: integer,
  rowspan: integer,
  align: oneOf('left', 'center', 'right'),
};
const HEADING: Record<string, Check> = { id: idValue };

/** Each HTML element the renderer can write, and each attribute it can have. */
const HTML_ALLOWED: Record<string, Record<string, Check>> = {
  a: { href: (value, addresses) => value.startsWith('#') || addresses.has(value), id: idValue, class: className },
  img: { src: (value, addresses) => addresses.has(value), alt: anyText, title: anyText, width: integer, height: integer, loading: oneOf('lazy') },
  input: { type: oneOf('checkbox'), disabled: empty, checked: empty },
  span: { class: className, title: anyText, style: oneOf('color:#cc0000') },
  p: CLASS_ONLY,
  pre: { class: className, 'data-diagram': oneOf('mermaid') },
  code: CLASS_ONLY,
  ol: { class: className, start: listStart },
  ul: CLASS_ONLY,
  li: { class: className, id: idValue },
  sup: CLASS_ONLY,
  section: CLASS_ONLY,
  hr: CLASS_ONLY,
  td: CELL,
  th: CELL,
  h1: HEADING,
  h2: HEADING,
  h3: HEADING,
  h4: HEADING,
  h5: HEADING,
  h6: HEADING,
  blockquote: NO_ATTRIBUTES,
  br: NO_ATTRIBUTES,
  em: NO_ATTRIBUTES,
  strong: NO_ATTRIBUTES,
  s: NO_ATTRIBUTES,
  table: NO_ATTRIBUTES,
  thead: NO_ATTRIBUTES,
  tbody: NO_ATTRIBUTES,
  tr: NO_ATTRIBUTES,
  sub: NO_ATTRIBUTES,
  kbd: NO_ATTRIBUTES,
  mark: NO_ATTRIBUTES,
  u: NO_ATTRIBUTES,
  details: NO_ATTRIBUTES,
  summary: NO_ATTRIBUTES,
};

/** The MathML elements KaTeX writes. `annotation-xml` is not one of them: it can hold HTML. */
const MATHML_ELEMENTS = new Set([
  'math', 'semantics', 'annotation', 'mrow', 'mi', 'mn', 'mo', 'mtext', 'mspace', 'msup', 'msub', 'msubsup', 'mfrac',
  'mroot', 'msqrt', 'mover', 'munder', 'munderover', 'mtable', 'mtr', 'mtd', 'mlabeledtr', 'mstyle', 'mpadded',
  'mphantom', 'menclose',
]);

/** The MathML attributes KaTeX writes. None of them holds an address. */
const MATHML_ATTRIBUTES = new Set([
  'xmlns', 'display', 'encoding', 'class', 'style', 'mathvariant', 'mathcolor', 'mathbackground', 'mathsize',
  'displaystyle', 'scriptlevel', 'stretchy', 'fence', 'separator', 'largeop', 'movablelimits', 'symmetric', 'form',
  'minsize', 'maxsize', 'lspace', 'rspace', 'width', 'height', 'depth', 'voffset', 'linethickness', 'linebreak',
  'accent', 'accentunder', 'notation', 'columnalign', 'rowalign', 'columnspacing', 'rowspacing', 'columnlines',
  'rowlines', 'side', 'align', 'title',
]);

const MATHML_VALUE = /^[A-Za-z0-9 #%.,:;()+/_-]*$/;

/**
 * What is wrong with rendered Markdown, or null. The text is read as a browser
 * reads it inside a `div`; each element must be on the fixed list, with only
 * its listed attributes, and each `href` and `src` must be a fragment or one
 * of `addresses`.
 */
export function markdownHtmlProblem(html: string, addresses: ReadonlySet<string> = new Set()): string | null {
  const context = defaultTreeAdapter.createElement('div', htmlNames.NS.HTML, []);
  const fragment = parseFragment(context, html, {});
  const stack: { node: DefaultTreeAdapterTypes.ChildNode; inMath: boolean }[] = [];
  for (const node of fragment.childNodes) stack.push({ node, inMath: false });
  while (stack.length > 0) {
    const { node, inMath } = stack.pop() as (typeof stack)[number];
    if (node.nodeName === '#text') continue;
    if (!('tagName' in node)) return `a node of the type ${node.nodeName} is in the output`;
    const name = node.tagName;
    let math = inMath;
    if (node.namespaceURI === htmlNames.NS.MATHML) {
      if (!MATHML_ELEMENTS.has(name)) return `the MathML element ${name} is not allowed`;
      for (const attr of node.attrs) {
        if (!MATHML_ATTRIBUTES.has(attr.name)) return `the attribute ${attr.name} of the MathML element ${name} is not allowed`;
        if (attr.name !== 'title' && attr.name !== 'xmlns' && !MATHML_VALUE.test(attr.value)) return `the attribute ${attr.name} of the MathML element ${name} has a value that is not allowed`;
        if (/url\s*\(|expression|@import/i.test(attr.value)) return `the attribute ${attr.name} of the MathML element ${name} has a value that is not allowed`;
      }
      math = true;
    } else if (node.namespaceURI === htmlNames.NS.HTML) {
      // Text inside `mtext` and the like can hold HTML elements. KaTeX never writes one there.
      if (inMath) return `the HTML element ${name} is inside MathML`;
      const allowed = Object.hasOwn(HTML_ALLOWED, name) ? HTML_ALLOWED[name] : undefined;
      if (allowed === undefined) return `the element ${name} is not allowed`;
      for (const attr of node.attrs) {
        const check = Object.hasOwn(allowed, attr.name) ? allowed[attr.name] : undefined;
        if (check === undefined) return `the attribute ${attr.name} of the element ${name} is not allowed`;
        if (!check(attr.value, addresses)) return `the attribute ${attr.name} of the element ${name} has a value that is not allowed`;
      }
    } else {
      return `the element ${name} is in a namespace that is not allowed`;
    }
    for (const child of node.childNodes) stack.push({ node: child, inMath: math });
  }
  return null;
}

// ---------------------------------------------------------------------------

function plain(source: string, note: string): { html: string; hasMermaid: boolean } {
  // An HTML parser drops one line break right after `<pre>`: this one, so that a first empty line of the source stays.
  return { html: `<p class="note">${escapeHtml(note)}</p>\n<pre class="plain">\n${escapeHtml(source)}</pre>\n`, hasMermaid: false };
}

/**
 * Markdown as HTML for the sandboxed frame. Never throws. `hasMermaid` is true
 * when the output has a `pre` element with `data-diagram="mermaid"`, which the
 * script of the viewer draws.
 */
export function renderMarkdown(source: string, options: MarkdownOptions): { html: string; hasMermaid: boolean } {
  // A byte-order mark is not part of the text. If it stays, a `#` after it does not start a heading.
  const text = typeof source === 'string' ? source.toWellFormed().replace(/^\uFEFF/, '') : '';
  if (text.length > MAX_MARKDOWN_CHARS) {
    return plain(text, 'This document is too large to show with its layout. This is its text.');
  }
  const state: RenderState = {
    options,
    idPrefix: typeof options.idPrefix === 'string' ? options.idPrefix.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) : '',
    hasMermaid: false,
    addresses: new Set(),
    links: [],
    inlineOpen: [],
    blockOpen: [],
    mathLeft: MAX_MATH_FORMULAS,
    mathCharsLeft: MAX_MATH_TOTAL_CHARS,
    mathMacroLeft: MAX_MATH_MACRO_TOKENS,
    addressCharsLeft: MAX_ADDRESS_CHARS,
    ids: new Set(),
    idCounts: new Map(),
    mathBlockFail: null,
  };
  try {
    const html = markdown.render(text, { [STATE]: state }) + endRaw(state, 0);
    if (markdownHtmlProblem(html, state.addresses) === null) return { html, hasMermaid: state.hasMermaid };
  } catch {
    // Fall through: a text that makes the parser fail is shown as it is.
  }
  return plain(text, 'This document cannot be shown with its layout. This is its text.');
}
