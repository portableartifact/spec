// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The rules for a path and for other short text (specification: "The artifact").

/**
 * Characters that text shown to people and read by assistants must not hold:
 * control characters, line breaks, and characters that change the direction of
 * text (specification: "The artifact", Files).
 */
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/u;

/** Whether a string is free of the characters a path, title, message or name must not hold. */
export function isPlainText(value: string): boolean {
  return value.isWellFormed() && !UNSAFE_TEXT.test(value);
}

/** Returns what is wrong with a file path, or null if it is acceptable. */
export function pathProblem(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0) return 'is empty or not a string';
  if (!path.isWellFormed()) return 'is not valid Unicode';
  if (UNSAFE_TEXT.test(path)) return 'contains a control character or a character that changes the direction of text';
  if (Buffer.byteLength(path, 'utf8') > 255) return 'is longer than 255 bytes';
  if (path.startsWith('/')) return 'starts with /';
  if (path.includes('\\') || path.includes('\0')) return 'contains a backslash or a null byte';
  if (path.split('/').some(part => part === '' || part === '.' || part === '..')) return 'has an empty, "." or ".." segment';
  return null;
}

/** The form of a path used to detect two paths that differ only by case. */
export function foldCase(path: string): string {
  return path.toLowerCase();
}

/**
 * Two paths of a list that cannot be in one artifact, or null. Two paths clash
 * if they differ only by case, or if one would have to be both a file and a
 * folder (`a` and `a/b`), which cannot be unpacked from a bundle. The first of
 * the pair is the one that comes later in the list.
 */
export function pathClash(paths: Iterable<string>): [later: string, earlier: string] | null {
  const files = new Map<string, string>();
  // Each folder that a path needs, and a path that needs it. With this, the cost follows the length of the list.
  const folders = new Map<string, string>();
  for (const path of paths) {
    const folded = foldCase(path);
    const other = files.get(folded) ?? folders.get(folded);
    if (other !== undefined) return [path, other];
    files.set(folded, path);
    for (let slash = folded.indexOf('/'); slash !== -1; slash = folded.indexOf('/', slash + 1)) {
      const folder = folded.slice(0, slash);
      const file = files.get(folder);
      if (file !== undefined) return [path, file];
      if (!folders.has(folder)) folders.set(folder, path);
    }
  }
  return null;
}

/** The length of a text in characters. The specification counts Unicode code points. */
export function characters(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

/** The three forms of a capability name (specification: "The artifact", The descriptor). */
const CAPABILITY = /^(?:[a-z][a-z0-9-]*|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z][a-z0-9-]*|x-[a-z0-9.-]+)$/;

/**
 * Returns what is wrong with a list of capability names, or null. A name that
 * this home does not know is not an error: the home keeps it and gives nothing
 * for it.
 */
export function capabilitiesProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return 'is not a list';
  if (value.some(name => typeof name !== 'string' || !CAPABILITY.test(name))) {
    return 'has an item that is not a capability name. A name is a lower-case word such as "storage", "<reversed domain>/<name>", or starts with "x-"';
  }
  if (new Set(value).size !== value.length) return 'has a name two times';
  return null;
}

/** Whether two lists of names are the same. The sequence has no meaning. */
export function sameNames(a: readonly string[], b: readonly string[]): boolean {
  const names = new Set(b);
  return a.length === b.length && a.every(name => names.has(name));
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Decodes bytes as UTF-8, keeping any byte-order mark. Returns null if they are not valid UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

/** Version identifiers: 1 to 64 characters from A-Z a-z 0-9 . _ - that start with a letter or a digit. */
export const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
