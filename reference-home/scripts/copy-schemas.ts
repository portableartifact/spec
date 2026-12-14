// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Copies the published schemas of the specification into this home, which
// declares them for its tools and checks itself against them in its tests.
//
//   node scripts/copy-schemas.ts           make schemas/ equal to ../docs/schemas/0.2/
//   node scripts/copy-schemas.ts --check   exit 1 if the two are different
//
// The home reads its own copy, so that it runs without the rest of the
// repository. Never change a file in schemas/ by hand.

import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SPEC_VERSION } from '../src/version.ts';

const home = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLISHED = join(home, '..', 'docs', 'schemas', SPEC_VERSION);
export const COPY = join(home, 'schemas');

function filesOf(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(dir.length + 1).split('\\').join('/'))
    .sort();
}

/** What is different between the published schemas and the copy, one line for each file. Empty when they agree. */
export function differences(): string[] {
  const published = filesOf(PUBLISHED);
  const copied = filesOf(COPY);
  if (published.length === 0) return [`${PUBLISHED} has no files`];
  return [
    ...published.filter(name => !copied.includes(name)).map(name => `${name} is not in the copy`),
    ...copied.filter(name => !published.includes(name)).map(name => `${name} is in the copy only`),
    ...published.filter(name => copied.includes(name) && !readFileSync(join(PUBLISHED, name)).equals(readFileSync(join(COPY, name)))).map(name => `${name} is different`),
  ];
}

if (import.meta.main) {
  if (!process.argv.includes('--check')) {
    const names = filesOf(PUBLISHED);
    if (names.length === 0) throw new Error(`${PUBLISHED} has no files.`);
    rmSync(COPY, { recursive: true, force: true });
    for (const name of names) {
      mkdirSync(dirname(join(COPY, name)), { recursive: true });
      writeFileSync(join(COPY, name), readFileSync(join(PUBLISHED, name)));
    }
    console.log(`Copied ${names.length} files to ${COPY}`);
  }
  const found = differences();
  for (const line of found) console.error(line);
  if (found.length > 0) {
    console.error('Run: node scripts/copy-schemas.ts');
    process.exit(1);
  }
}
