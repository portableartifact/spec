// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The form of one change of `artifact_edit` and of one file of
// `artifact_create`: what the published input schemas say about them
// (specification: "Operations", The two codes for an incorrect call). A fault
// here is `invalid_request`, and the home finds it before it looks at
// `base_version`. What a schema cannot say (the rules for a path, content that
// is not valid in its encoding, text that is not in the file) is not looked at
// here: that is `invalid_edit`, when the change is applied.
//
// test/schemas.test.ts compares the two functions with the schemas.

import { characters } from './paths.ts';

type Fields = Record<string, unknown>;

/** The fields that each `op` must have, all of them strings. `write` has two forms and is looked at apart. */
const NEEDS: ReadonlyMap<unknown, readonly string[]> = new Map([
  ['write', ['path']],
  ['replace', ['path', 'old_text', 'new_text']],
  ['delete', ['path']],
  ['move', ['path', 'to']],
  ['fetch', ['path', 'url']],
  ['restore', ['version']],
]);

const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

function encodingProblem(c: Fields): string | null {
  if (c.encoding === undefined) return null;
  if (c.encoding !== 'utf8' && c.encoding !== 'base64') return '"encoding" must be "utf8" or "base64"';
  return c.content === undefined ? '"encoding" goes only with "content"' : null;
}

const contentProblem = (c: Fields): string | null => (c.content !== undefined && typeof c.content !== 'string' ? '"content" must be a string' : null);

function uploadProblem(c: Fields): string | null {
  if (c.upload === undefined) return null;
  return typeof c.upload !== 'string' || c.upload === '' || characters(c.upload) > 255 ? '"upload" must be a string of 1 to 255 characters' : null;
}

const hashProblem = (c: Fields): string | null =>
  c.sha256 !== undefined && (typeof c.sha256 !== 'string' || !SHA256.test(c.sha256)) ? '"sha256" must be 64 lower-case hexadecimal characters' : null;

/** What is wrong with the form of a change, or null. */
export function changeProblem(change: unknown): string | null {
  if (!isObject(change)) return 'it must be an object';
  const needs = NEEDS.get(change.op);
  if (!needs) return '"op" must be "write", "replace", "delete", "move", "fetch" or "restore"';
  for (const field of needs) if (typeof change[field] !== 'string') return `"${field}" is required for "${change.op}", and must be a string`;
  if (change.op === 'replace' && change.old_text === '') return '"old_text" must not be empty';
  if (change.op === 'fetch') return hashProblem(change);
  if (change.op !== 'write') return null;
  if ((change.content === undefined) === (change.upload === undefined)) return 'a "write" must have exactly one of "content" and "upload"';
  return contentProblem(change) ?? uploadProblem(change) ?? encodingProblem(change);
}

/** Whether a file of `artifact_create` is a `fetch`: it says so, or it has no `op` and has a `url`. */
export const isFetchFile = (file: Fields): boolean => file.op === 'fetch' || (file.op === undefined && file.url !== undefined);

/** What is wrong with the form of a file of `artifact_create`, or null. Here `op` can be left out. */
export function newFileProblem(file: unknown): string | null {
  if (!isObject(file)) return 'it must be an object';
  if (file.op !== undefined && file.op !== 'write' && file.op !== 'fetch') return '"op" can be only "write" or "fetch" here, and can be left out';
  if (typeof file.path !== 'string') return '"path" is required, and must be a string';
  // A field that does not go with the `op` is one that the home does not know there, so only those that go with it count.
  const sources = (file.op === 'fetch' ? ['url'] : file.op === 'write' ? ['content', 'upload'] : ['content', 'upload', 'url']).filter(key => file[key] !== undefined);
  if (sources.length !== 1) return file.op === 'fetch' ? 'a "fetch" must have "url"' : `it must have exactly one of "content"${file.op === 'write' ? ' and "upload"' : ', "upload" and "url"'}`;
  if (file.url !== undefined && typeof file.url !== 'string') return '"url" must be a string';
  return contentProblem(file) ?? uploadProblem(file) ?? encodingProblem(file) ?? hashProblem(file);
}
