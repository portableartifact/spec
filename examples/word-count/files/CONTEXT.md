# Context for assistants

## Purpose

A command-line script that counts the words in a text file. A writing team uses it to check the length of drafts.

## Structure

- `word-count.mjs` is the entry. It reads the file, counts the words and prints the result.
- `lib/words.mjs` holds the rule for what a word is. Change the rule there and not in the entry.

## Rules

- The script uses only the modules of Node.js. Do not add a dependency.
- Keep the output format: one line with the totals, then one line for each of the ten most frequent words.
- The script needs Node.js 18 or a subsequent version.
