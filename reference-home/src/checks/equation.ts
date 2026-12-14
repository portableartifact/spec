// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The equations of a .docx and a .pptx file as one line of text, for the
// Markdown of an Office file (specification: "Operations", artifact_render).
//
// The text of an equation is in small elements, and its structure has the
// meaning: without it, the fraction 1/2 is "12". So this reader writes the
// usual structures with signs, and it writes the parts of each one between
// parentheses:
//
//   fraction          (1)/(2)
//   exponent, index   x^(2)   x_(i)   x_(i)^(2)
//   root              sqrt(x)   root(3, x)
//   sum, integral     ∑_(i=1)^(n)(x)
//   function, limit   sin(x)   lim_(x→0)
//
// It does not guess. For a structure that is not in the list, such as a matrix
// or a letter with an accent, it gives `null`, and the caller writes a notice
// in place of the equation: no text is better than a text with a wrong value.

/** The most characters of one equation. A longer one gets the notice. It also bounds the work: each level copies the text of the level in it. */
const MAX_CHARS = 2000;

interface Node {
  name: string;
  /** The text of this element, from `t` elements. */
  text: string;
  children: { name: string; text: string }[];
  /** From the properties of the structure, by the name of the property. A property with no value has the value ''. */
  properties: Map<string, string>;
}

/** Elements that only hold others: the parts of a structure, and what a word processor puts around text. */
const WRAPPERS = new Set(['oMath', 'r', 'e', 'num', 'den', 'sup', 'sub', 'deg', 'fName', 'lim', 'box', 't', 'ins', 'moveTo', 'smartTag', 'AlternateContent', 'Choice']);

/** Text that needs no parentheses before an exponent: one number or one word. */
const ONE_WORD = /^[\p{L}\p{N}\p{M}.,]*$/u;
const ENDS_WITH_WORD = /[\p{L}\p{N}]$/u;

/** Adds text after text. A fraction after a number gets a space, so that 3½ is "3 (1)/(2)" and not a product. */
export function joined(before: string, next: string): string {
  return ENDS_WITH_WORD.test(before.slice(-2)) && next.startsWith('(') ? `${before} ${next}` : before + next;
}

/** Reads one `oMath` element. The caller gives it each event from that element to its end. */
export class EquationReader {
  private readonly open: Node[] = [];
  private unknown = false;
  private inProperties = 0;

  start(name: string, value: string | null): void {
    if (this.inProperties > 0 || /Pr$/.test(name)) {
      this.inProperties += 1;
      // The first level below the properties of a structure has what is needed here. Deeper there are only fonts.
      if (this.inProperties === 2) this.open.at(-1)?.properties.set(name, value ?? '');
      return;
    }
    this.open.push({ name, text: '', children: [], properties: new Map() });
  }

  text(text: string): void {
    const node = this.open.at(-1);
    if (node?.name !== 't' || this.inProperties > 0 || this.unknown) return;
    node.text += text;
    if (node.text.length > MAX_CHARS) this.unknown = true;
  }

  /** The end of an element. `done` is true for the end of the equation. Its text is null when this reader cannot write it. */
  end(): { done: boolean; text: string | null } {
    if (this.inProperties > 0) {
      this.inProperties -= 1;
      return { done: false, text: null };
    }
    const node = this.open.pop();
    const text = node && !this.unknown ? write(node) : null;
    if (text === null || text.length > MAX_CHARS) this.unknown = true;
    const parent = this.open.at(-1);
    if (!parent) return { done: true, text: this.unknown ? null : text };
    if (!this.unknown && node && text !== '') parent.children.push({ name: node.name, text: text! });
    return { done: false, text: null };
  }
}

/** The text of one element whose children are written, or null for a structure that is not in the list. */
function write(node: Node): string | null {
  const { name, children, properties } = node;
  const part = (wanted: string): string => children.find(child => child.name === wanted)?.text ?? '';
  const scripts = (): string => (part('sub') === '' ? '' : `_(${part('sub')})`) + (part('sup') === '' ? '' : `^(${part('sup')})`);
  const base = (): string => (ONE_WORD.test(part('e')) || /^\([^()]*\)$/.test(part('e')) ? part('e') : `(${part('e')})`);

  if (WRAPPERS.has(name)) return children.reduce((text, child) => joined(text, child.text), node.text);
  // An empty element: a bookmark, or the mark of a spelling error.
  if (children.length === 0) return '';
  if (name === 'f') return properties.get('type') === 'noBar' ? null : `(${part('num')})/(${part('den')})`;
  if (name === 'sSup' || name === 'sSub' || name === 'sSubSup') return base() + scripts();
  if (name === 'rad') return part('deg') === '' ? `sqrt(${part('e')})` : `root(${part('deg')}, ${part('e')})`;
  if (name === 'nary') return `${properties.get('chr') ?? '∫'}${scripts()}(${part('e')})`;
  if (name === 'func') return `${part('fName')}(${part('e')})`;
  if (name === 'limLow') return `${part('e')}_(${part('lim')})`;
  if (name === 'limUpp') return `${part('e')}^(${part('lim')})`;
  if (name === 'd') {
    const inner = children.filter(child => child.name === 'e').map(child => child.text).join(properties.get('sepChr') ?? '|');
    return (properties.get('begChr') ?? '(') + inner + (properties.get('endChr') ?? ')');
  }
  return null;
}
