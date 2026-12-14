#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors.
//
// Checks pages against the writing rules that this project takes from
// ASD-STE100, Simplified Technical English (STE), Issue 9.
//
// The tool checks these rules:
//   - the length of each sentence (25 words, or 20 words in a numbered step);
//   - the length of each paragraph (6 sentences);
//   - contractions, semicolons and Latin abbreviations;
//   - with --dictionary: each word. A word must be an approved word of STE,
//     or a technical noun or technical verb of this project (tools/ste-terms.json).
//   - without --dictionary: a short list of common words that STE does not
//     approve, and the "-ing" form.
// A person must check the other rules. This tool is not an official STE checker.
//
// The STE dictionary is not in this repository, because its license does not
// permit that. ASD supplies the standard at no cost: https://www.asd-ste100.org
// The dictionary file is JSON: { "approved": { "word": ["v"] }, "notApproved": { "word": "alternative" } }
//
// Usage: node tools/check-ste.mjs [--dictionary file.json] [--terms file.json] [--all] [--words] [path ...]
//   No path: checks docs/. --all also prints items for a person to review.
//   --words prints each unknown word one time, with a count.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let showReview = false;
let wordSummary = false;
let dictPath = process.env.STE_DICTIONARY;
const moreTerms = [];
const roots = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--all') showReview = true;
  else if (args[i] === '--words') wordSummary = true;
  else if (args[i] === '--dictionary') dictPath = args[++i];
  else if (args[i] === '--terms') moreTerms.push(args[++i]);
  else roots.push(args[i]);
}
if (roots.length === 0) roots.push(join(repo, 'docs'));

const MAX_WORDS = 25;
const MAX_WORDS_STEP = 20;
const MAX_SENTENCES = 6;

const terms = JSON.parse(readFileSync(join(repo, 'tools', 'ste-terms.json'), 'utf8'));
// --terms file.json adds terms for one run, in the same form as tools/ste-terms.json.
for (const path of moreTerms) {
  const more = JSON.parse(readFileSync(resolve(path), 'utf8'));
  for (const key of ['nouns', 'verbs', 'names', 'other']) terms[key].push(...(more[key] ?? []));
}
const dictionary = dictPath ? JSON.parse(readFileSync(resolve(dictPath), 'utf8')) : null;

// The forms of the technical nouns and technical verbs of this project.
const known = new Set();
// A term of two or more words makes each of its words known.
const each = list => list.flatMap(t => t.toLowerCase().split(/[\s]+/));
for (const n of each([...terms.nouns, ...terms.names, ...terms.other])) known.add(n);
for (const w of each(terms.nouns)) {
  known.add(/(s|x|z|ch|sh)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`);
}
for (const v of terms.verbs) {
  const [base, ...forms] = v.toLowerCase().split('/');
  known.add(base);
  known.add(/(s|x|z|ch|sh)$/.test(base) ? `${base}es` : /[^aeiou]y$/.test(base) ? `${base.slice(0, -1)}ies` : `${base}s`);
  if (forms.length) for (const f of forms) known.add(f);
  else known.add(base.endsWith('e') ? `${base}d` : /[^aeiou]y$/.test(base) ? `${base.slice(0, -1)}ied` : `${base}ed`);
}

// Common words that STE does not approve. Used when there is no dictionary.
const WORDS = [
  [/\bshould\b/i, 'use MUST, or "We recommend that"'],
  [/\bshall\b/i, 'use MUST'],
  [/\bmay\b(?! 20\d\d)|\bMAY\b/, 'use CAN'],
  [/\bmight\b|\bcould\b|\bwould\b/i, 'use "can" or the present tense'],
  [/\butili[sz]e[sd]?\b/i, 'use "use"'],
  [/\bvia\b/i, 'use "through" or "with"'],
  [/\bin order to\b/i, 'use "to"'],
  [/\bprior to\b/i, 'use "before"'],
  [/\bensure[sd]?\b/i, 'use "make sure"'],
  [/\bhence\b|\btherefore\b/i, 'use "thus" or "as a result"'],
  [/\bhowever\b|\bwhereas\b|\bthough\b/i, 'use "but"'],
  [/\bwhether\b/i, 'use "if"'],
  [/\bsuch as\b/i, 'use "for example"'],
  [/\bperform(s|ed)?\b/i, 'use "do"'],
  [/\bobtain(s|ed)?\b/i, 'use "get"'],
  [/\badditional(ly)?\b/i, 'use "more" or "also"'],
];
// Checked with or without a dictionary.
const ALWAYS = [
  [/\be\.g\.|\bi\.e\.|\betc\b\.?/i, 'do not use Latin abbreviations'],
  [/\b\w+n['’]t\b|\b(it|that|there|what|who)['’]s\b|\b\w+['’](re|ve|ll)\b/i, 'do not use contractions'],
  [/;/, 'do not use a semicolon'],
  [/\b(has|have|had) (not )?(been|\w+ed)\b/i, 'do not use the perfect tense'],
];
const ING_OK = new Set(['string', 'thing', 'nothing', 'anything', 'everything', 'something', 'during', 'missing', 'remaining', 'opening']);

function files(path) {
  const s = statSync(path);
  if (s.isFile()) return /\.(mdx|md)$/.test(path) ? [path] : [];
  return readdirSync(path)
    .filter(n => n !== 'node_modules' && !n.startsWith('.'))
    .flatMap(n => files(join(path, n)));
}

// Turns one page into blocks of text. Each block has a kind:
// "para", "item" (a list item), "cell" (a table cell) or "head".
function blocks(source) {
  const front = source.match(/^---\n([\s\S]*?)\n---\n/);
  let text = source.replace(/^---\n[\s\S]*?\n---\n/, m => '\n'.repeat(m.split('\n').length - 1));
  text = text.replace(/```[\s\S]*?```/g, m => '\n'.repeat(m.split('\n').length - 1));
  text = text.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  text = text.replace(/<img[^>]*>/g, '');
  text = text.replace(/<\/?[A-Za-z][^>]*>/g, '');
  const out = [];
  if (front) {
    for (const key of ['title', 'description']) {
      const m = front[1].match(new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm'));
      if (m) out.push({ kind: key === 'title' ? 'head' : 'para', text: m[1], line: 1 });
    }
  }
  let para = [];
  let line = 0;
  const flush = () => {
    if (para.length) out.push({ kind: 'para', text: para.map(p => p.text).join(' '), line: para[0].line });
    para = [];
  };
  for (const raw of text.split('\n')) {
    line += 1;
    const l = raw.trim();
    if (l === '') { flush(); continue; }
    if (/^#{1,6}\s/.test(l)) { flush(); out.push({ kind: 'head', text: l.replace(/^#+\s*/, ''), line }); continue; }
    if (/^\|/.test(l)) {
      flush();
      if (/^\|[\s:|-]+\|$/.test(l)) continue;
      for (const cell of l.split(/(?<!\\)\|/).slice(1, -1)) out.push({ kind: 'cell', text: cell.trim(), line });
      continue;
    }
    const item = l.match(/^([-*]|\d+\.)\s+(.*)$/);
    if (item) { flush(); out.push({ kind: 'item', text: item[2], line, numbered: /^\d/.test(item[1]) }); continue; }
    if (out.length && out[out.length - 1].kind === 'item' && /^\s{2,}\S/.test(raw) && para.length === 0) {
      out[out.length - 1].text += ' ' + l;
      continue;
    }
    para.push({ text: l, line });
  }
  flush();
  return out;
}

// Removes markup. Text in code marks, and text in quotation marks, becomes
// one word, because STE counts quoted text as one word.
function plain(text) {
  return text
    .replace(/`[^`]*`/g, 'CODE')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\bhttps?:\/\/\S+|\b[\w-]+(\.[a-z][\w-]*)+(\/\S*)?/g, 'CODE') // an address or a file name is one word
    .replace(/"[^"]*"|“[^”]*”/g, 'CODE')
    .replace(/\*\*|__|\*(?=\S)|(?<=\S)\*/g, '')
    .replace(/\\\|/g, '|')
    .replace(/\s+/g, ' ')
    .trim();
}

function sentences(text) {
  const parts = [];
  const cut = /([.?!:])(\)?)\s+(?=[A-Z0-9(\[]|CODE)/g;
  let last = 0;
  let m;
  while ((m = cut.exec(text)) !== null) {
    const end = m.index + m[1].length + m[2].length;
    const piece = text.slice(last, end);
    if (/(^|\s)([A-Z]|No|Fig)\.$/.test(piece)) continue;
    parts.push(piece.trim());
    last = end;
  }
  parts.push(text.slice(last).trim());
  return parts.filter(p => /[A-Za-z]/.test(p));
}

// Counts words as STE does: text in parentheses is one word in the sentence
// that contains it, and a group of words with hyphens is one word.
function count(sentence) {
  const s = sentence.replace(/\([^)]*\)/g, ' PAREN ');
  return s.split(/\s+/).filter(w => /[A-Za-z0-9]/.test(w)).length;
}

function unknownWords(sentence) {
  const out = [];
  for (const token of sentence.match(/[A-Za-z][A-Za-z'’-]*/g) ?? []) {
    if (token === 'CODE' || token === 'PAREN') continue;
    if (/^[A-Z0-9-]{2,}s?$/.test(token)) continue; // an abbreviation, or MUST and CAN
    const whole = token.toLowerCase().replace(/['’]s$/, '').replace(/^-+|-+$/g, '');
    if (!whole) continue;
    if (ok(whole)) continue;
    const parts = whole.split('-');
    if (parts.length > 1 && parts.every(p => p === '' || ok(p))) continue;
    out.push(whole);
  }
  return out;
}

function ok(w) {
  if (known.has(w)) return true;
  if (/^[a-z]$/.test(w)) return true;
  const approved = dictionary.approved;
  if (approved[w]) return true;
  // The plural of an approved noun.
  const singular = w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.endsWith('es') && approved[w.slice(0, -2)] ? w.slice(0, -2) : w.endsWith('s') ? w.slice(0, -1) : null;
  if (singular && approved[singular]?.includes('n')) return true;
  return false;
}

const problems = [];
const review = [];
const unknown = new Map();
let checked = 0;
let total = 0;

for (const root of roots) {
  for (const file of files(resolve(root))) {
    const name = relative(repo, file);
    if (/specification\/[^/]+\/schema\.mdx$/.test(name)) continue; // made from the schemas
    checked += 1;
    for (const b of blocks(readFileSync(file, 'utf8'))) {
      const text = plain(b.text);
      if (!text) continue;
      const where = `${name}:${b.line}`;
      const list = b.kind === 'head' ? [text] : sentences(text);
      if (b.kind === 'para' && list.length > MAX_SENTENCES) {
        problems.push(`${where}: paragraph has ${list.length} sentences (limit ${MAX_SENTENCES})`);
      }
      for (const s of list) {
        total += 1;
        const n = count(s);
        const limit = b.kind === 'item' && b.numbered ? MAX_WORDS_STEP : MAX_WORDS;
        if (b.kind !== 'head' && n > limit) {
          problems.push(`${where}: sentence has ${n} words (limit ${limit}): "${s.slice(0, 70)}…"`);
        }
        for (const [re, fix] of ALWAYS) {
          const hit = s.match(re);
          if (hit) problems.push(`${where}: "${hit[0]}": ${fix}`);
        }
        if (dictionary) {
          for (const w of unknownWords(s)) {
            unknown.set(w, (unknown.get(w) ?? 0) + 1);
            if (!wordSummary) {
              const alt = dictionary.notApproved[w];
              problems.push(`${where}: "${w}" is not an approved word or a project term${alt ? ` (STE: ${alt})` : ''}`);
            }
          }
        } else {
          for (const [re, fix] of WORDS) {
            const hit = s.match(re);
            if (hit) problems.push(`${where}: "${hit[0]}" is not approved; ${fix}`);
          }
          for (const w of s.match(/\b[A-Za-z]+ing\b/g) ?? []) {
            if (!ING_OK.has(w.toLowerCase()) && !known.has(w.toLowerCase())) {
              problems.push(`${where}: "-ing" form "${w}"; use a noun, an infinitive or a clause`);
            }
          }
        }
        const passive = s.match(/\b(is|are|was|were|be)\s+(not\s+)?(\w+ly\s+)?(\w{3,}ed|given|written|sent|shown|made|kept|known|held|found|done|seen|put)\b(?=\s+by\b)/i);
        if (passive) review.push(`${where}: possible passive voice with an agent: "${passive[0]} by"`);
      }
    }
  }
}

if (showReview) for (const r of review) console.log(`review  ${r}`);
if (wordSummary) {
  for (const [w, n] of [...unknown].sort((a, b) => b[1] - a[1])) {
    const alt = dictionary.notApproved[w];
    console.log(`${String(n).padStart(4)}  ${w}${alt ? `   (STE: ${alt})` : ''}`);
    problems.push(w);
  }
} else {
  for (const p of problems) console.log(`problem ${p}`);
}
if (!dictionary) console.log('No dictionary: the words were checked against a short list only.');
console.log(`${checked} pages, ${total} sentences, ${problems.length} problems, ${review.length} items to review.`);
process.exit(problems.length ? 1 : 0);
