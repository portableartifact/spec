#!/usr/bin/env node
// Counts the words in a text file and prints the ten most frequent words.
//
//   node word-count.mjs notes.txt

import { readFileSync } from 'node:fs';
import { words } from './lib/words.mjs';

const path = process.argv[2];
if (!path) {
  console.error('Usage: node word-count.mjs <file>');
  process.exit(2);
}

const counts = new Map();
for (const word of words(readFileSync(path, 'utf8'))) {
  counts.set(word, (counts.get(word) ?? 0) + 1);
}

const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10);

console.log(`${total} words, ${counts.size} different words`);
for (const [word, n] of top) {
  console.log(`${String(n).padStart(6)}  ${word}`);
}
