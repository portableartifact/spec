// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Checks on an HTML entry file (specification: "Kinds", validity checks and
// format rules; "How to show an artifact").
//
// Every function here judges the document as an HTML parser builds it, because
// that tree is what a browser shows. The text of the file is not a guide: a
// parser moves, drops and invents elements, and a hostile author uses that.
//
// The input is hostile. No function here throws, and the work is bounded:
//
// - The parser's tree is not kept. Only the element children of the document,
//   of `html` and of `body`, and one kind of `meta` element in `head`, are
//   held; everything deeper is dropped as soon as the parser lets go of it.
//   Nothing below that level decides a rule.
// - Depth is capped at MAX_DEPTH open elements. Browser parsers also stop
//   nesting after a few hundred levels (512 in two engines), so past that point
//   the tree a browser builds is no longer the tree the HTML standard defines,
//   and nobody can say what the slides are.
// - Elements are capped at one per character of input, and never below
//   MIN_ELEMENT_LIMIT. A tag takes three characters or more, so only markup that
//   makes the parser clone elements again and again (formatting elements that
//   are never closed) can reach it. Without the cap such a file costs time that
//   grows with the square of its size. The floor is for small files: 240 font
//   elements left open in one slide are clumsy but a valid deck, and the floor
//   costs less than a second.
//
// With these, time is in proportion to the length of the file, and memory to
// the number of element children of `body` (for the check: of those before
// the first one that fails).

import { Parser, html as spec } from 'parse5';
import type { Token, TreeAdapter, TreeAdapterTypeMap } from 'parse5';

export interface DeckProblem {
  rule: 'K-SLIDES-1' | 'K-SLIDES-2' | 'K-LIMIT-1';
  message: string;
}

export interface DeckInfo {
  /** One item per `section` child of `body`, in order. Slide N is item N-1. */
  slides: { id: string | null }[];
  /** Slide size in CSS pixels, from the meta element, or 1280 by 720. */
  width: number;
  height: number;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;

// Bounds for one side of a slide, in CSS pixels. 8192 holds an 8K slide (7680 by
// 4320). Below 64 a slide is not a slide, and the scale a host must apply to
// fit it to a screen becomes absurd. A size outside the bounds is the default.
const MIN_SLIDE_SIDE = 64;
const MAX_SLIDE_SIDE = 8192;

const SLIDE_SIZE_NAME = 'portable-artifact-slide-size';

/** The most elements that can be open at one time. See the top of the file. */
const MAX_DEPTH = 512;

/**
 * The element limit of a short file. With one clone of each open formatting
 * element for each tag, a file reaches this number only when it repeats
 * hundreds of clones thousands of times.
 */
const MIN_ELEMENT_LIMIT = 2_000_000;

// Limits for `outsideReferences`, which feeds a warning and nothing else. A
// longer document is read up to the limit, so a reference after it is missed.
const MAX_SCAN_CHARS = 4 * 1024 * 1024;
const MAX_REFERENCES = 100;
const MAX_ADDRESS_CHARS = 2000;
const MAX_TEXT_SLOTS = 2000;

// ---------------------------------------------------------------------------
// The parser, with a tree that keeps almost nothing
// ---------------------------------------------------------------------------

type Attribute = Token.Attribute;

/** The text of a `style` or `script` element, collected for the reference scan. */
interface TextSlot {
  kind: 'css' | 'js' | 'importmap';
  text: string;
}

interface Lite {
  type: 'document' | 'fragment' | 'element' | 'other';
  tag: string;
  ns: spec.NS;
  attrs: Attribute[];
  parent: Lite | null;
  /** Element children. Null for a node whose children are not kept. */
  kids: Lite[] | null;
  /** The content of a `template` element. */
  content: Lite | null;
  mode: spec.DOCUMENT_MODE;
  text: TextSlot | null;
}

type LiteMap = TreeAdapterTypeMap<Lite, Lite, Lite, Lite, Lite, Lite, Lite, Lite, Lite, Lite>;

function lite(type: Lite['type'], tag: string, ns: spec.NS, attrs: Attribute[], kids: Lite[] | null): Lite {
  return { type, tag, ns, attrs, parent: null, kids, content: null, mode: spec.DOCUMENT_MODE.NO_QUIRKS, text: null };
}

// Comments and the doctype decide nothing here, and of the text only one fact
// is kept (see `TreeState`). The parser never reads one back, so one node stands
// for all of them and is never attached.
const OTHER = lite('other', '', spec.NS.HTML, [], null);

/** What one scan wants from the tree. */
interface Plan {
  /**
   * Which element children of `body` are kept.
   * - `none`: the reference scan reads each element when the parser makes it.
   * - `all`: the slide list needs each one.
   * - `checked`: the deck check needs each one only up to the first child that
   *   fails K-SLIDES-1. What the parser puts after that child cannot change
   *   the answer, so it is not kept, and a file of millions of stray elements
   *   costs no memory. The parser does not take a child out of `body` again; if
   *   it ever does, the list is no longer whole, `unsure` is set, and the
   *   caller reads the document again with `all`.
   */
  body: 'none' | 'all' | 'checked';
  /** Called for each element the parser makes. */
  element?(node: Lite): void;
  /** Called when a later `html` or `body` tag adds attributes to the first one. */
  adopted?(node: Lite, attrs: Attribute[]): void;
}

interface TreeState {
  unsure: boolean;
  /** `body` itself has text that is not white space. */
  bodyText: boolean;
}

/** A character that is not white space in HTML. A no-break space is one: a browser shows it as text. */
const NOT_WHITE_SPACE = /[^ \t\n\f\r]/;

const DECK_CHILDREN = new Set(['section', 'script', 'style', 'template']);

function isHtml(node: Lite, tag: string): boolean {
  return node.type === 'element' && node.ns === spec.NS.HTML && node.tag === tag;
}

function attribute(attrs: Attribute[], name: string): string | undefined {
  for (const attr of attrs) {
    if (attr.name === name && attr.prefix === undefined) return attr.value;
  }
  return undefined;
}

// HTML compares the name of a meta element without regard to ASCII case.
function isSlideSizeMeta(node: Lite): boolean {
  return isHtml(node, 'meta') && attribute(node.attrs, 'name')?.toLowerCase() === SLIDE_SIZE_NAME;
}

function liteAdapter(plan: Plan, onElement: (node: Lite) => void): { adapter: TreeAdapter<LiteMap>; state: TreeState } {
  const state: TreeState = { unsure: false, bodyText: false };
  // The attribute names of `html` and `body`, for the tags that repeat them.
  const names = new WeakMap<Lite, Set<string>>();
  // With `checked`: true from the first child of body that fails the rule.
  let cut = false;

  const detach = (node: Lite): void => {
    const parent = node.parent;
    if (parent === null) return;
    node.parent = null;
    const kids = parent.kids;
    if (kids === null) return;
    const at = kids.lastIndexOf(node);
    if (at >= 0) kids.splice(at, 1);
    if (cut && parent.tag === 'body') state.unsure = true;
  };

  const attach = (parent: Lite, node: Lite, before: Lite | null): void => {
    if (node.type === 'other') return;
    if (node.parent !== null) detach(node);
    node.parent = parent;
    const kids = parent.kids;
    if (kids === null) return;
    if (parent.type === 'document') {
      // The `html` element. Its children are few: head, and body or frameset.
      node.kids = [];
    } else if (parent.parent?.type === 'document') {
      if (plan.body !== 'none' && (isHtml(node, 'head') || isHtml(node, 'body'))) node.kids = [];
    } else if (parent.tag === 'head') {
      // Only the element that gives the slide size is ever read from head, and only the first one.
      if (kids.length > 0 || !isSlideSizeMeta(node)) return;
    } else if (plan.body === 'checked') {
      // The list holds the children up to the first one that fails, which is
      // then its last item. The parser inserts before a child only for a table
      // (content that a table throws out), and a table fails the rule, so a
      // reference that is in the list is that last item.
      const fails = !(node.ns === spec.NS.HTML && DECK_CHILDREN.has(node.tag));
      const last = kids.length - 1;
      if (!cut) {
        if (fails) cut = true;
        kids.push(node);
      } else if (before !== null && kids[last] === before) {
        if (fails) kids[last] = node;
        else kids.splice(last, 0, node);
      }
      return;
    }
    const at = before === null ? -1 : kids.lastIndexOf(before);
    if (at >= 0) kids.splice(at, 0, node);
    else kids.push(node);
  };

  // The `body` of the document, and not the one of a template, which is in no document.
  const noteText = (parent: Lite, text: string): void => {
    if (!state.bodyText && isHtml(parent, 'body') && parent.parent?.parent?.type === 'document' && NOT_WHITE_SPACE.test(text)) state.bodyText = true;
  };

  const adapter: TreeAdapter<LiteMap> = {
    createDocument: () => lite('document', '', spec.NS.HTML, [], []),
    createDocumentFragment: () => lite('fragment', '', spec.NS.HTML, [], null),
    createElement(tagName, namespaceURI, attrs) {
      const node = lite('element', tagName, namespaceURI, attrs, null);
      onElement(node);
      return node;
    },
    createCommentNode: () => OTHER,
    createTextNode: () => OTHER,
    appendChild: (parent, node) => attach(parent, node, null),
    insertBefore: (parent, node, reference) => attach(parent, node, reference),
    detachNode: detach,
    setTemplateContent(template, content) {
      template.content = content;
    },
    getTemplateContent(template) {
      template.content ??= lite('fragment', '', spec.NS.HTML, [], null);
      return template.content;
    },
    setDocumentType() {},
    setDocumentMode(document, mode) {
      document.mode = mode;
    },
    // The mode is real state: in quirks mode the parser nests a table in a paragraph.
    getDocumentMode: (document) => document.mode,
    insertText(parent, text) {
      if (parent.text !== null) parent.text.text += text;
      noteText(parent, text);
    },
    // Text that a table throws out goes before the table.
    insertTextBefore: (parent, text) => noteText(parent, text),
    adoptAttributes(recipient, attrs) {
      let known = names.get(recipient);
      if (known === undefined) {
        known = new Set(recipient.attrs.map((attr) => attr.name));
        names.set(recipient, known);
      }
      const added: Attribute[] = [];
      for (const attr of attrs) {
        if (known.has(attr.name)) continue;
        known.add(attr.name);
        added.push(attr);
      }
      if (added.length > 0) plan.adopted?.(recipient, added);
    },
    getFirstChild: (node) => node.kids?.[0] ?? null,
    getChildNodes: (node) => node.kids ?? [],
    getParentNode: (node) => node.parent,
    getAttrList: (element) => element.attrs,
    getTagName: (element) => element.tag,
    getNamespaceURI: (element) => element.ns,
    getTextNodeContent: () => '',
    getCommentNodeContent: () => '',
    getDocumentTypeNodeName: () => '',
    getDocumentTypeNodePublicId: () => '',
    getDocumentTypeNodeSystemId: () => '',
    isTextNode: (node): node is Lite => node.type === 'other',
    isCommentNode: (node): node is Lite => false,
    isDocumentTypeNode: (node): node is Lite => false,
    isElementNode: (node): node is Lite => node.type === 'element',
    setNodeSourceCodeLocation() {},
    getNodeSourceCodeLocation: () => null,
    updateNodeSourceCodeLocation() {},
  };
  return { adapter, state };
}

type HaltReason = 'depth' | 'elements' | 'error';

class Halt extends Error {
  reason: HaltReason;
  constructor(reason: HaltReason) {
    super(reason);
    this.reason = reason;
  }
}

interface Built {
  /** Null when the parse stopped early. */
  document: Lite | null;
  halted: HaltReason | null;
  unsure: boolean;
  bodyText: boolean;
}

/**
 * A browser removes a byte order mark when it decodes the file. A caller that
 * decodes the bytes itself can leave it in, and then the parser sees a character
 * before `<html>`, opens `body` for it, and puts the `title` and `meta` elements
 * of the head in `body`. So the mark is removed here too.
 */
function withoutMark(source: string): string {
  return source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
}

function build(source: string, scripting: boolean, plan: Plan): Built {
  const budget = Math.max(source.length, MIN_ELEMENT_LIMIT);
  let made = 0;
  let parser: Parser<LiteMap> | null = null;
  const { adapter, state } = liteAdapter(plan, (node) => {
    made += 1;
    if (made > budget) throw new Halt('elements');
    // `stackTop` is the index of the deepest open element. Only the parser
    // knows the true depth: it moves elements with all they hold, so a depth
    // that is written on each node of the tree goes stale.
    if (parser !== null && parser.openElements.stackTop + 1 >= MAX_DEPTH) throw new Halt('depth');
    plan.element?.(node);
  });
  try {
    parser = new Parser<LiteMap>({ treeAdapter: adapter, scriptingEnabled: scripting });
    parser.tokenizer.write(source, true);
    return { document: parser.document, halted: null, unsure: state.unsure, bodyText: state.bodyText };
  } catch (error) {
    return { document: null, halted: error instanceof Halt ? error.reason : 'error', unsure: false, bodyText: false };
  }
}

// ---------------------------------------------------------------------------
// The deck form (K-SLIDES-1, K-SLIDES-2)
// ---------------------------------------------------------------------------
//
// What the parser does with the cases an author can use against the check, and
// what the check decides. In each case the answer is the tree, not the text.
//
// - Elements written before `<body>`. Those that belong in `head` (`meta`,
//   `title`, `link`, `style`, `script`, `template`, `base`) go to `head`, with or
//   without a `head` tag, and do not count. Any other element opens `body` at
//   once and becomes its child; the `<body>` tag that follows is then ignored
//   (only its attributes are used). So `<div></div><body><section>` has a `div`
//   as a child of body, the browser shows it, and K-SLIDES-1 fails.
// - Elements written after `</body>` or after `</html>`. The parser goes back
//   into `body` and appends them there. A `section` there is one more slide and
//   needs an id; a `div` there fails K-SLIDES-1; a `script` there is permitted.
//   A comment there is not a child of body and is not an element.
// - A `meta`, `link`, `title` or `base` written after the body started stays in
//   `body` as a child, and fails K-SLIDES-1.
// - A document with no `body` tag, or with no `html` and `head` tags. The parser
//   makes the elements. The children of the body it makes are judged the same
//   way. An empty file has an empty body, and fails for "no section".
// - A frameset document has no `body` element in the tree, and a browser shows
//   frames. It fails K-SLIDES-1. A parser also replaces a body it made itself
//   by a later `frameset` when nothing in that body forbids it (sections with no
//   text do not), so `<section id="a"></section><frameset>` is a frameset
//   document. After a real `<body>` tag, or after text, a `frameset` tag is ignored,
//   the body stays, and the deck is judged by that body.
// - A `section` in a `div`, in another `section`, in a `template` or in SVG is
//   not a child of body: it is not a slide and its id is not checked.
// - Formatting elements that are open when their parent closes (`<section><b>
//   </section>text`) are made again by the parser around what comes next, in
//   `body`. That new `b` is a child of body and fails K-SLIDES-1.
// - `noscript`. As a child of body it fails in every case. In `head`, or in a
//   section, its content is text when scripts are on and elements when scripts
//   are off, and elements that do not belong there move into `body`. The frame
//   runs scripts, but a person or a renderer can have them off, and the format
//   says what the deck shows then. So a document with a `noscript` tag is
//   parsed both ways: it must pass both ways, with the same slides.
// - Text directly in `body` fails K-SLIDES-1, because a browser shows it and it
//   is in no slide. White space is permitted. Text after `</body>`, and text
//   that a table in `body` throws out, is text of `body` too.
// - Two ids that differ only by case are different ids, as in the DOM. An id
//   that is the empty string is no id. Any other string is an id.
// - More than MAX_DEPTH open elements, or markup that makes the parser clone
//   elements without end: K-LIMIT-1 fails, because the home cannot learn what
//   the children of body are within its limits.

interface Child {
  tag: string;
  html: boolean;
  id: string | null;
}

type Deck = { ok: true; children: Child[]; bodyText: boolean; size: string | null } | { ok: false; why: HaltReason | 'no-body' };

function readDeck(source: string, scripting: boolean, body: 'all' | 'checked'): Deck {
  const text = withoutMark(source);
  let built = build(text, scripting, { body });
  if (built.unsure) built = build(text, scripting, { body: 'all' });
  if (built.document === null) return { ok: false, why: built.halted ?? 'error' };
  const root = (built.document.kids ?? []).find((node) => isHtml(node, 'html'));
  const top = root?.kids ?? [];
  const found = top.find((node) => isHtml(node, 'body'));
  if (found === undefined) return { ok: false, why: 'no-body' };

  // The first meta element with the name decides, as a selector would find it,
  // and it is the only kind of child that the tree keeps for `head`. A meta
  // element in `body` is not read: at that level it already fails the deck.
  const meta = top.find((node) => isHtml(node, 'head'))?.kids?.[0];
  const size = meta === undefined ? null : (attribute(meta.attrs, 'content') ?? '');

  const children: Child[] = [];
  for (const node of found.kids ?? []) {
    const id = attribute(node.attrs, 'id');
    children.push({ tag: node.tag, html: node.ns === spec.NS.HTML, id: id === undefined || id === '' ? null : id });
  }
  return { ok: true, children, bodyText: built.bodyText, size };
}

function slidesOf(deck: Deck): { id: string | null }[] {
  if (!deck.ok) return [];
  const slides: { id: string | null }[] = [];
  for (const child of deck.children) {
    if (child.html && child.tag === 'section') slides.push({ id: child.id });
  }
  return slides;
}

/** A tag name or an id, for a message. Content of the file never goes into a message unless it is plain. */
function plain(text: string): string | null {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/.test(text) ? text : null;
}

const HOW_TO_FIX_CHILD =
  'In a deck, the element children of body can only be section (one for each slide), script, style and template. ' +
  'Move the element into a section, or remove it. ' +
  'An HTML parser also puts in body each element that is written after </body>, each element written before <body> that does not belong in head, ' +
  'and each formatting element (such as b, i or a) that is still open when its section closes.';

const HOW_TO_FIX_ID =
  'Give each section child of body an id attribute that is not empty and that no other slide has. Upper case and lower case letters are different.';

const HALT_MESSAGES: Record<HaltReason | 'no-body', string> = {
  'no-body':
    'The document has no body element (it is a frameset document), so it has no slides. ' +
    'Remove the frameset element and put each slide in a section element that is a child of body.',
  depth:
    `Elements are nested more than ${MAX_DEPTH} deep. A browser does not build a tree that deep as it is written, ` +
    'so the home cannot tell which elements are the slides. Use less nesting, and close each element that you open.',
  elements:
    'The markup makes an HTML parser build many more elements than the file has tags. ' +
    `The limit of this home is one element for each character of the file, or ${MIN_ELEMENT_LIMIT} when that is more. ` +
    'This occurs when formatting elements (such as b, i, a or font) are opened again and again and not closed. ' +
    'Close each formatting element in the element where it starts.',
  error: 'The home could not parse the entry as an HTML document. Send the deck as one HTML document in which each slide is a section child of body.',
};

function judge(deck: Deck, scripts: 'on' | 'off'): DeckProblem | null {
  // Shown only for the second parse, which exists only when the file has a noscript tag.
  const note = scripts === 'off' ? ' (This is the document a browser builds when scripts are off: the content of a noscript element is then markup.)' : '';
  if (!deck.ok) return { rule: deck.why === 'depth' || deck.why === 'elements' ? 'K-LIMIT-1' : 'K-SLIDES-1', message: HALT_MESSAGES[deck.why] + note };

  let sections = 0;
  for (const [index, child] of deck.children.entries()) {
    if (child.html && DECK_CHILDREN.has(child.tag)) {
      if (child.tag === 'section') sections += 1;
      continue;
    }
    const name = plain(child.tag);
    const what = name === null ? 'An element with an unusual name' : `A <${name}> element`;
    return { rule: 'K-SLIDES-1', message: `${what} is a child of body (element child ${index + 1}). ${HOW_TO_FIX_CHILD}${note}` };
  }
  if (sections === 0) {
    return {
      rule: 'K-SLIDES-1',
      message:
        'No section element is a child of body, so the deck has no slides. ' +
        `Put each slide in a section element directly in body, not inside a div or a different wrapper.${note}`,
    };
  }

  if (deck.bodyText) {
    return {
      rule: 'K-SLIDES-1',
      message:
        'There is text directly in body, which is in no slide. Put the text in a section, or remove it. ' +
        `An HTML parser also puts in body the text that is written after </body>, and the text in a table that is not in a cell.${note}`,
    };
  }

  const seen = new Map<string, number>();
  let slide = 0;
  for (const child of deck.children) {
    if (!child.html || child.tag !== 'section') continue;
    slide += 1;
    if (child.id === null) {
      return { rule: 'K-SLIDES-2', message: `Slide ${slide} (section child ${slide} of body) has no id, or an empty id. ${HOW_TO_FIX_ID}${note}` };
    }
    const first = seen.get(child.id);
    if (first !== undefined) {
      const id = plain(child.id);
      const shown = id === null ? '' : ` "${id}"`;
      return { rule: 'K-SLIDES-2', message: `Slides ${first} and ${slide} have the same id${shown}. ${HOW_TO_FIX_ID}${note}` };
    }
    seen.set(child.id, slide);
  }
  return null;
}

// The parser treats a tag as `noscript` only when it is written with that name,
// in any case. No other markup depends on whether scripts are on.
const NOSCRIPT_TAG = /<noscript/i;

function sameSlides(a: { id: string | null }[], b: { id: string | null }[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.id !== b[i]?.id) return false;
  }
  return true;
}

/** K-SLIDES-1 and K-SLIDES-2 for a deck, and K-LIMIT-1 when the deck cannot be read within the limits. Null when it passes. */
export function checkDeck(html: string): DeckProblem | null {
  try {
    if (typeof html !== 'string') return { rule: 'K-SLIDES-1', message: HALT_MESSAGES.error };
    const on = readDeck(html, true, 'checked');
    const problem = judge(on, 'on');
    if (problem !== null) return problem;
    if (!NOSCRIPT_TAG.test(html)) return null;

    const off = readDeck(html, false, 'checked');
    const problemOff = judge(off, 'off');
    if (problemOff !== null) return problemOff;
    const slidesOn = slidesOf(on);
    const slidesOff = slidesOf(off);
    if (sameSlides(slidesOn, slidesOff)) return null;
    return {
      rule: 'K-SLIDES-1',
      message:
        `A noscript element changes which section elements are children of body: ${slidesOn.length} with scripts on, ` +
        `${slidesOff.length} with scripts off (or the same number with different ids). The slides must be the same in the two cases. ` +
        'Put only link, meta and style elements in a noscript element in head, close each element in the noscript element where it starts, ' +
        'or remove the noscript element.',
    };
  } catch {
    return { rule: 'K-SLIDES-1', message: HALT_MESSAGES.error };
  }
}

// The content is exactly WIDTHxHEIGHT: two whole numbers in decimal with no
// sign, no leading zero, no space and no unit, and a lower-case "x" between
// them. One strict form means two homes do not read the same value two ways.
const SLIDE_SIZE = /^([1-9][0-9]{0,5})x([1-9][0-9]{0,5})$/;

function slideSize(content: string | null): { width: number; height: number } {
  const match = content === null ? null : SLIDE_SIZE.exec(content);
  if (match !== null) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    const inBounds = (side: number): boolean => side >= MIN_SLIDE_SIDE && side <= MAX_SLIDE_SIDE;
    if (inBounds(width) && inBounds(height)) return { width, height };
  }
  return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
}

/** What a host knows of a document that is not a deck, or that it could not read. */
export const NO_DECK: DeckInfo = { slides: [], width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };

/**
 * The slides and the slide size of a deck, for the host that shows it. Never throws: a document that is not a deck has no slides.
 *
 * The slides are the `section` children of `body`, also when the document fails
 * a deck rule for a different reason (a slide with no id is in the list, with
 * `id: null`). A document that the parser could not read within the limits of
 * this file has no slides. The size is the default unless the first meta
 * element in `head` with the name `portable-artifact-slide-size` has a content
 * of the form `WIDTHxHEIGHT` with each side from 64 to 8192.
 */
export function deckInfo(html: string): DeckInfo {
  try {
    if (typeof html === 'string') {
      // The frame runs scripts, so this is the tree with scripts on. For a deck
      // that passed `checkDeck` the slides are the same with scripts off.
      const deck = readDeck(html, true, 'all');
      if (deck.ok) return { slides: slidesOf(deck), ...slideSize(deck.size) };
    }
  } catch {
    // Fall through to the answer for a document that is not a deck.
  }
  return { ...NO_DECK, slides: [] };
}

// ---------------------------------------------------------------------------
// Addresses on a different origin
// ---------------------------------------------------------------------------

// An address is "outside" when a browser resolves it to a host of its own
// choice: one of the four network schemes, or two slashes at the start. The
// home cannot know here which origin serves the files, so an absolute address
// of that origin counts too; an author of a portable page does not write one.
//
// A browser reads a backslash as a slash in these schemes, and takes
// `https:host/x` (no slashes) as an address on `host` when the page itself has a
// different scheme. Both forms count: to warn one time too many costs nothing.
const OUTSIDE = /^(?:(?:https?|wss?):[/\\]*|[/\\]{2,})[^/\\?#]/i;

/** The address as a browser reads it (no outer spaces, no tabs or line breaks), when it is outside; if not, null. */
function outsideAddress(raw: string): string | null {
  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) <= 0x20) start += 1;
  // Only h, w, a slash or a backslash can start one. This keeps a data: address of megabytes cheap.
  const first = raw.charCodeAt(start);
  if (first !== 0x68 && first !== 0x48 && first !== 0x77 && first !== 0x57 && first !== 0x2f && first !== 0x5c) return null;
  const address = raw.slice(start, start + MAX_ADDRESS_CHARS).replace(/[\t\n\r]/g, '');
  if (!OUTSIDE.test(address)) return null;
  let end = address.length;
  while (end > 0 && address.charCodeAt(end - 1) <= 0x20) end -= 1;
  return address.slice(0, end);
}

const isSpace = (code: number): boolean => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;

// --- CSS: url(...), @import and image-set(...) ---

const isNameChar = (code: number): boolean =>
  (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x5f || code >= 0x80;

const isHex = (code: number): boolean => (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66) || (code >= 0x41 && code <= 0x46);

/** Reads a CSS escape. `at` is the index of the backslash. */
function readEscape(css: string, at: number): { value: string; end: number } {
  let end = at + 1;
  if (end >= css.length) return { value: '', end };
  const code = css.charCodeAt(end);
  if (code === 0x0a || code === 0x0c) return { value: '', end: end + 1 };
  if (code === 0x0d) return { value: '', end: css.charCodeAt(end + 1) === 0x0a ? end + 2 : end + 1 };
  if (!isHex(code)) {
    const point = css.codePointAt(end) ?? code;
    return { value: String.fromCodePoint(point), end: end + (point > 0xffff ? 2 : 1) };
  }
  let digits = 0;
  while (digits < 6 && end < css.length && isHex(css.charCodeAt(end))) {
    end += 1;
    digits += 1;
  }
  const point = Number.parseInt(css.slice(end - digits, end), 16);
  if (end < css.length && isSpace(css.charCodeAt(end))) end += 1;
  const valid = point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff);
  return { value: valid ? String.fromCodePoint(point) : '�', end };
}

/** Reads a CSS string. `at` is the index of the opening quote. A string cut by a line break has no value. */
function readString(css: string, at: number): { value: string; end: number } {
  const quote = css.charCodeAt(at);
  const parts: string[] = [];
  let from = at + 1;
  let i = from;
  while (i < css.length) {
    const code = css.charCodeAt(i);
    if (code === quote) {
      parts.push(css.slice(from, i));
      return { value: parts.join(''), end: i + 1 };
    }
    if (code === 0x0a || code === 0x0c || code === 0x0d) return { value: '', end: i };
    if (code === 0x5c) {
      parts.push(css.slice(from, i));
      const escape = readEscape(css, i);
      parts.push(escape.value);
      i = escape.end;
      from = i;
      continue;
    }
    i += 1;
  }
  parts.push(css.slice(from));
  return { value: parts.join(''), end: css.length };
}

/** Reads what follows `url(`. `at` is the index after the parenthesis. Returns the index after the closing one. */
function readUrl(css: string, at: number, emit: (address: string) => void): number {
  let i = at;
  while (i < css.length && isSpace(css.charCodeAt(i))) i += 1;
  const first = css.charCodeAt(i);
  if (first === 0x22 || first === 0x27) {
    const text = readString(css, i);
    emit(text.value);
    const close = css.indexOf(')', text.end);
    return close < 0 ? css.length : close + 1;
  }
  const parts: string[] = [];
  let from = i;
  let bad = false;
  while (i < css.length) {
    const code = css.charCodeAt(i);
    if (code === 0x29) break;
    if (code === 0x5c) {
      parts.push(css.slice(from, i));
      const escape = readEscape(css, i);
      parts.push(escape.value);
      i = escape.end;
      from = i;
      continue;
    }
    // A quote, a parenthesis or a space in the middle makes the whole url() invalid: a browser loads nothing.
    if (code === 0x22 || code === 0x27 || code === 0x28) bad = true;
    if (isSpace(code)) {
      let rest = i;
      while (rest < css.length && isSpace(css.charCodeAt(rest))) rest += 1;
      if (rest < css.length && css.charCodeAt(rest) !== 0x29) bad = true;
      parts.push(css.slice(from, i));
      from = rest;
      i = rest;
      continue;
    }
    i += 1;
  }
  parts.push(css.slice(from, i));
  if (!bad) emit(parts.join(''));
  const close = css.indexOf(')', i);
  return close < 0 ? css.length : close + 1;
}

function skipSpaceAndComments(css: string, at: number): number {
  let i = at;
  for (;;) {
    while (i < css.length && isSpace(css.charCodeAt(i))) i += 1;
    if (css.charCodeAt(i) !== 0x2f || css.charCodeAt(i + 1) !== 0x2a) return i;
    const end = css.indexOf('*/', i + 2);
    if (end < 0) return css.length;
    i = end + 2;
  }
}

/**
 * The addresses a style sheet or a `style` attribute loads: `url(...)`,
 * `@import "..."` and the strings of `image-set(...)`. One pass, no
 * backtracking. A string anywhere else (`content`, an attribute selector) is
 * text, not an address. So is the name in `@namespace`: it looks like an
 * address (`http://www.w3.org/2000/svg`), and a browser loads nothing for it.
 */
function cssAddresses(css: string, give: (address: string) => void): void {
  let namespace = false;
  const emit = (address: string): void => {
    if (!namespace) give(address);
  };
  let i = 0;
  let depth = 0;
  // The parenthesis depth inside an open image-set(...), where a string is an address; -1 outside one.
  let imageSet = -1;
  while (i < css.length) {
    const code = css.charCodeAt(i);
    if (code === 0x2f && css.charCodeAt(i + 1) === 0x2a) {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 2;
    } else if (code === 0x22 || code === 0x27) {
      const text = readString(css, i);
      if (imageSet >= 0) emit(text.value);
      i = text.end;
    } else if (code === 0x5c) {
      i += 2;
    } else if (code === 0x28) {
      depth += 1;
      i += 1;
    } else if (code === 0x29) {
      if (depth > 0) depth -= 1;
      if (depth < imageSet) imageSet = -1;
      i += 1;
    } else if (code === 0x40) {
      const start = i + 1;
      i = start;
      while (i < css.length && isNameChar(css.charCodeAt(i))) i += 1;
      if (i - start === 9 && css.slice(start, i).toLowerCase() === 'namespace') {
        namespace = true;
      } else if (i - start === 6 && css.slice(start, i).toLowerCase() === 'import') {
        i = skipSpaceAndComments(css, i);
        const quote = css.charCodeAt(i);
        if (quote === 0x22 || quote === 0x27) {
          const text = readString(css, i);
          emit(text.value);
          i = text.end;
        }
        // `@import url(...)` is read as a url() by the next turn of the loop.
      }
    } else if (isNameChar(code)) {
      // A number takes its unit with it, so the "url" in "12url(" is not a function name.
      const start = i;
      const number = code >= 0x30 && code <= 0x39;
      i += 1;
      while (i < css.length && (isNameChar(css.charCodeAt(i)) || (number && css.charCodeAt(i) === 0x2e))) i += 1;
      if (css.charCodeAt(i) !== 0x28 || i - start > 20) continue;
      const name = css.slice(start, i).toLowerCase();
      if (name === 'url') {
        i = readUrl(css, i + 1, emit);
      } else if (name === 'image-set' || name === '-webkit-image-set') {
        depth += 1;
        imageSet = depth;
        i += 1;
      }
    } else {
      // The end of the at-rule, or of the block that a broken one swallows.
      if (code === 0x3b || code === 0x7d) namespace = false;
      i += 1;
    }
  }
}

// --- srcset ---

/** The addresses of a `srcset` value, split as the HTML standard splits it. */
function srcsetAddresses(value: string, emit: (address: string) => void): void {
  let i = 0;
  while (i < value.length) {
    while (i < value.length && (isSpace(value.charCodeAt(i)) || value.charCodeAt(i) === 0x2c)) i += 1;
    if (i >= value.length) return;
    const start = i;
    while (i < value.length && !isSpace(value.charCodeAt(i))) i += 1;
    let end = i;
    if (value.charCodeAt(end - 1) === 0x2c) {
      // A comma at the end of the address ends the candidate: it has no descriptors.
      while (end > start && value.charCodeAt(end - 1) === 0x2c) end -= 1;
    } else {
      // Descriptors run to the next comma that is not in parentheses.
      let inParens = false;
      while (i < value.length) {
        const code = value.charCodeAt(i);
        i += 1;
        if (code === 0x28) inParens = true;
        else if (code === 0x29) inParens = false;
        else if (code === 0x2c && !inParens) break;
      }
    }
    emit(value.slice(start, end));
  }
}

// --- meta refresh ---

/** The address in the content of `<meta http-equiv="refresh">`, or undefined when it has none. */
function refreshAddress(content: string): string | undefined {
  let i = 0;
  const skipSpace = (): void => {
    while (i < content.length && isSpace(content.charCodeAt(i))) i += 1;
  };
  skipSpace();
  const timeStart = i;
  while (i < content.length && ((content.charCodeAt(i) >= 0x30 && content.charCodeAt(i) <= 0x39) || content.charCodeAt(i) === 0x2e)) i += 1;
  if (i === timeStart || i >= content.length) return undefined;
  const afterTime = content.charCodeAt(i);
  if (afterTime !== 0x3b && afterTime !== 0x2c && !isSpace(afterTime)) return undefined;
  skipSpace();
  if (content.charCodeAt(i) === 0x3b || content.charCodeAt(i) === 0x2c) i += 1;
  skipSpace();
  // "url=" is optional. Without the "=" the three letters are the start of the address.
  if (content.slice(i, i + 3).toLowerCase() === 'url') {
    let j = i + 3;
    while (j < content.length && isSpace(content.charCodeAt(j))) j += 1;
    if (content.charCodeAt(j) === 0x3d) {
      i = j + 1;
      skipSpace();
    }
  }
  const quote = content.charCodeAt(i);
  if (quote === 0x22 || quote === 0x27) {
    const close = content.indexOf(content.charAt(i), i + 1);
    return content.slice(i + 1, close < 0 ? content.length : close);
  }
  return i < content.length ? content.slice(i) : undefined;
}

// --- scripts in the document ---

// A module that a script names by a full address: `import ... from "..."`,
// `export ... from "..."`, `import "..."` and `import("...")`. Source code is
// not parsed; the pattern looks only at the address that follows the
// keyword, and no part of it can match the same text two ways, so the time is
// in proportion to the length. Text in a comment that looks the same is
// reported too, which is acceptable for a warning.
const MODULE_ADDRESS = /\b(?:from\s*|import\s*(?:\(\s*)?)(["'`])([^"'`\\\n]{1,2100})\1/g;

function scriptAddresses(source: string, emit: (address: string) => void): void {
  MODULE_ADDRESS.lastIndex = 0;
  for (let match = MODULE_ADDRESS.exec(source); match !== null; match = MODULE_ADDRESS.exec(source)) {
    if (match[2] !== undefined) emit(match[2]);
  }
}

function importMapAddresses(source: string, emit: (address: string) => void): void {
  let map: unknown;
  try {
    map = JSON.parse(source);
  } catch {
    return;
  }
  const values = (table: unknown): void => {
    if (typeof table !== 'object' || table === null || Array.isArray(table)) return;
    for (const value of Object.values(table)) {
      if (typeof value === 'string') emit(value);
    }
  };
  if (typeof map !== 'object' || map === null) return;
  const { imports, scopes } = map as { imports?: unknown; scopes?: unknown };
  values(imports);
  if (typeof scopes === 'object' && scopes !== null && !Array.isArray(scopes)) {
    for (const scope of Object.values(scopes)) values(scope);
  }
}

/** What the text of a script element is, by its `type`; null when it is data that loads nothing. */
function scriptKind(type: string | undefined): TextSlot['kind'] | null {
  const value = (type ?? '').trim().toLowerCase();
  if (value === 'importmap') return 'importmap';
  if (value === '' || value === 'module' || value.endsWith('javascript') || value.endsWith('ecmascript')) return 'js';
  // Source that a compiler in the page turns into a script (a page can compile JSX in the browser).
  if (value === 'text/babel' || value === 'text/jsx' || value === 'text/typescript') return 'js';
  return null;
}

// --- elements ---

// The `rel` values with which a `link` element fetches its address. A link with
// other values (`canonical`, `alternate`, `author`, `next`) is a pointer for a
// person or a tool, and the browser loads nothing.
const LOADING_RELS = new Set([
  'stylesheet',
  'icon',
  'apple-touch-icon',
  'apple-touch-icon-precomposed',
  'mask-icon',
  'preload',
  'modulepreload',
  'prefetch',
  'prerender',
  'preconnect',
  'dns-prefetch',
  'manifest',
]);

const SVG_LINKING = new Set(['image', 'use', 'feImage', 'script']);
// Presentation attributes of SVG that can hold `url(...)`.
const SVG_PAINT = new Set(['fill', 'stroke', 'filter', 'mask', 'clip-path', 'marker-start', 'marker-mid', 'marker-end', 'cursor']);

/**
 * The addresses on a different origin that an HTML document loads or links as a
 * resource (scripts, styles, images, fonts, media, frames). Used only for the
 * warning the specification recommends: the sandbox blocks them.
 *
 * Each address is given one time, in the order of the document, as it is
 * written (without outer spaces). An address counts when it starts with
 * `http:`, `https:`, `ws:`, `wss:` or `//`. A relative path, a fragment, and a
 * `data:`, `blob:` or `about:` address do not count.
 *
 * What is looked at: `src` of script, img, source, video, audio, track, iframe,
 * frame, embed and image inputs; `srcset` of img and source; `poster`; `data` of
 * object; `href` of base and of a link that loads (style sheet, icon, preload,
 * manifest and so on), and its `imagesrcset`; the `background` attribute;
 * `href` of image, use, feImage and script in inline SVG; `url(...)`, `@import`
 * and `image-set(...)` in style elements, style attributes and SVG paint
 * attributes; meta refresh; an import map; and a module address after `import`
 * or `from` in an inline script. A link that a person follows (`a`, `area`,
 * `form`) is not a resource.
 *
 * The tree is the one a browser builds with scripts on, so the content of a
 * `noscript` element does not count. The content of a `template` element does:
 * it loads nothing until a script copies it, but that is what it is there for.
 *
 * Limits: the first MAX_SCAN_CHARS characters are read, a maximum of
 * MAX_REFERENCES addresses is given, and an address is cut at
 * MAX_ADDRESS_CHARS characters. Never throws.
 */
export function outsideReferences(html: string): string[] {
  try {
    if (typeof html !== 'string') return [];
    return scanReferences(withoutMark(html.length > MAX_SCAN_CHARS ? html.slice(0, MAX_SCAN_CHARS) : html), outsideAddress);
  } catch {
    return [];
  }
}

/**
 * The relative paths of an HTML document at `entry` that name no file of the
 * artifact, as `has` tells. Each is given one time, as the path of the file
 * that is not there (or as it is written, when it leads out of the artifact).
 * Looked at are the same places as for `outsideReferences`, with the same
 * limits, and the links that a person follows (`a` and `area`). Never throws.
 *
 * Not given: a reference with a `{` or a `$`, which a script fills in, a
 * module name that does not start with a dot, a folder, and each reference of
 * a document that has a `base` element with an address.
 */
export function missingReferences(html: string, entry: string, has: (path: string) => boolean): string[] {
  try {
    if (typeof html !== 'string') return [];
    const folder = entry.split('/').slice(0, -1);
    let based = false;
    const missing = (raw: string): string | null => {
      if (raw.length > MAX_ADDRESS_CHARS) return null;
      const address = raw.trim().replace(/[\t\n\r]/g, '').replace(/[?#].*$/s, '');
      if (address === '' || /^(?:[/\\]|[a-z][a-z0-9+.-]*:)/i.test(address) || /[{}$]/.test(address) || address.endsWith('/')) return null;
      const path = [...folder];
      for (const part of address.replace(/\\/g, '/').split('/')) {
        if (part === '' || part === '.') continue;
        if (part !== '..') path.push(part);
        else if (path.pop() === undefined) return address;
      }
      // `.` and `a/..` name a folder.
      if (/(?:^|[/\\])\.\.?$/.test(address)) return null;
      const written = path.join('/');
      let decoded = written;
      try {
        decoded = decodeURIComponent(written);
      } catch {
        // Not a correct escape. Then only the text as it is written can be a path.
      }
      return has(decoded) || has(written) ? null : decoded;
    };
    const found = scanReferences(withoutMark(html.length > MAX_SCAN_CHARS ? html.slice(0, MAX_SCAN_CHARS) : html), missing, {
      links: true,
      base: () => (based = true),
      module: address => /^\.\.?\//.test(address),
    });
    return based ? [] : found;
  } catch {
    return [];
  }
}

/** What a scan for relative references does besides the one for addresses outside. */
interface ScanOptions {
  /** Whether a link that a person follows counts. */
  links?: boolean;
  /** Called for a `base` element with an address, which then does not count itself. */
  base?(): void;
  /** Whether an address in a module script or an import map is one, and not the name of a module. */
  module?(address: string): boolean;
}

/** The references for which `pick` gives a text, each text one time. */
function scanReferences(source: string, pick: (raw: string) => string | null, options: ScanOptions = {}): string[] {
  // Plain addresses and text slots, in the order the parser met them. The text
  // of a style or script element arrives after the element is made, so a slot
  // holds its place until the end.
  const order: ({ address: string } | TextSlot)[] = [];
  const seen = new Set<string>();
  let slots = 0;

  const add = (raw: string | undefined): void => {
    if (raw === undefined || seen.size >= MAX_REFERENCES) return;
    const address = pick(raw);
    if (address === null || seen.has(address)) return;
    seen.add(address);
    order.push({ address });
  };
  const addCss = (css: string | undefined): void => {
    if (css !== undefined && css !== '') cssAddresses(css, add);
  };
  const addSrcset = (value: string | undefined): void => {
    if (value !== undefined) srcsetAddresses(value, add);
  };
  const slot = (node: Lite, kind: TextSlot['kind']): void => {
    if (slots >= MAX_TEXT_SLOTS) return;
    slots += 1;
    node.text = { kind, text: '' };
    order.push(node.text);
  };

  // `node` is null for attributes that a repeated `html` or `body` tag adds to the first one.
  const look = (tag: string, ns: spec.NS, attrs: Attribute[], node: Lite | null): void => {
    const get = (name: string): string | undefined => attribute(attrs, name);
    if (ns === spec.NS.HTML) {
      switch (tag) {
        case 'script': {
          add(get('src'));
          // A script with `src` does not run its own text.
          const kind = get('src') === undefined ? scriptKind(get('type')) : null;
          if (node !== null && kind !== null) slot(node, kind);
          break;
        }
        case 'style':
          if (node !== null) slot(node, 'css');
          break;
        case 'link': {
          const rels = (get('rel') ?? '').toLowerCase().split(/[ \t\n\f\r]+/);
          if (rels.some((rel) => LOADING_RELS.has(rel))) {
            add(get('href'));
            addSrcset(get('imagesrcset'));
          }
          break;
        }
        case 'img':
        case 'source':
          add(get('src'));
          addSrcset(get('srcset'));
          break;
        case 'video':
          add(get('src'));
          add(get('poster'));
          break;
        case 'audio':
        case 'track':
        case 'iframe':
        case 'frame':
        case 'embed':
          add(get('src'));
          break;
        case 'input':
          if (get('type')?.trim().toLowerCase() === 'image') add(get('src'));
          break;
        case 'object':
          add(get('data'));
          break;
        case 'base':
          if (!options.base) add(get('href'));
          else if (get('href') !== undefined) options.base();
          break;
        case 'a':
        case 'area':
          if (options.links) add(get('href'));
          break;
        case 'body':
        case 'table':
        case 'td':
        case 'th':
          add(get('background'));
          break;
        case 'meta':
          if (get('http-equiv')?.trim().toLowerCase() === 'refresh') add(refreshAddress(get('content') ?? ''));
          break;
        default:
          break;
      }
    } else if (ns === spec.NS.SVG) {
      if (SVG_LINKING.has(tag)) {
        // `href` and the older `xlink:href`. The parser gives the two the name `href`.
        for (const attr of attrs) {
          if (attr.name === 'href') add(attr.value);
        }
      }
      if (node !== null && tag === 'style') slot(node, 'css');
      if (node !== null && tag === 'script' && !attrs.some((attr) => attr.name === 'href')) {
        const kind = scriptKind(get('type'));
        if (kind !== null) slot(node, kind);
      }
      for (const attr of attrs) {
        if (attr.prefix === undefined && SVG_PAINT.has(attr.name)) addCss(attr.value);
      }
    }
    addCss(get('style'));
  };

  // A parse that stops early still gives what it found up to there.
  build(source, true, {
    body: 'none',
    element: (node) => look(node.tag, node.ns, node.attrs, node),
    adopted: (node, attrs) => look(node.tag, node.ns, attrs, null),
  });

  const result: string[] = [];
  const given = new Set<string>();
  const take = (address: string | null): void => {
    if (address === null || result.length >= MAX_REFERENCES || given.has(address)) return;
    given.add(address);
    result.push(address);
  };
  const give = (raw: string): void => take(pick(raw));
  const giveModule = (raw: string): void => {
    if (!options.module || options.module(raw)) give(raw);
  };
  for (const item of order) {
    if (result.length >= MAX_REFERENCES) break;
    if ('address' in item) take(item.address);
    else if (item.kind === 'css') cssAddresses(item.text, give);
    else if (item.kind === 'js') scriptAddresses(item.text, giveModule);
    else importMapAddresses(item.text, giveModule);
  }
  return result;
}
