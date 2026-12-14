// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// File path rules (specification: "The artifact", Files) and media types.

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
 * Returns the existing path that `path` cannot live beside, or null.
 * Two paths clash if they differ only by case, or if one would have to be both
 * a file and a folder (`a` and `a/b`), which cannot be unpacked from a bundle.
 */
export function clashingPath(path: string, existing: Iterable<string>): string | null {
  const folded = foldCase(path);
  for (const other of existing) {
    if (other === path) continue;
    const otherFolded = foldCase(other);
    if (otherFolded === folded) return other;
    if (otherFolded.startsWith(folded + '/') || folded.startsWith(otherFolded + '/')) return other;
  }
  return null;
}

const TYPES: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  wasm: 'application/wasm',
  pdf: 'application/pdf',
};

/**
 * The media type of a file. The protocol gives a client no way to state it, so
 * the home works it out from the file name.
 */
export function mediaType(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return TYPES[ext] ?? 'application/octet-stream';
}

/** Whether a media type is one whose content `artifact_read` returns inline as text. */
export function isTextType(type: string): boolean {
  return (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'application/xml' ||
    type === 'image/svg+xml' ||
    type.endsWith('+json') ||
    type.endsWith('+xml')
  );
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
