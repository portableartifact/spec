// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The page runtime (specification: "Page runtime"), as this home serves it.
//
// A page in the sandboxed frame has no origin, so it has no cookies and no
// storage of its own. It asks its host for what it needs with JSON-RPC 2.0
// messages. At the address of an artifact the host is this home, in two parts:
//
//   - HOST_SCRIPT runs in the application page, beside the frame. It decides
//     which window it listens to, gets the approval of the person, and passes
//     each request to the home.
//   - runtimeCall answers a request on the server, for one person and one
//     artifact. RuntimeStorage keeps the data.
//
// This home gives the `storage` capability and never gives `model`.
//
//   <dir>/user-id.key                              the key that user identifiers are made with
//   <dir>/<sha256 of artifact>/shared.json         the `shared` scope of one artifact
//   <dir>/<sha256 of artifact>/user/<sha256>.json  the `user` scope of one person on that artifact
//
// Nothing a page or a client sends is used as a file name.
//
// Like the store, this module uses synchronous file calls on purpose. Node
// runs one piece of JavaScript at a time, so one call (read the file, check the
// revision and the limits, write the file) runs with no other request in
// between. A file is replaced by a rename, so a reader never sees half of one.
// A second process on the same folder cannot tear a file, but one of two
// writes at the same instant can be lost: run one process per data folder.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SPEC_VERSION, SPEC_VERSION_PATTERN, SPEC_VERSIONS } from './version.ts';

// --- Errors ---

/** The values of `data.code` that the specification defines for the page runtime. */
export type RuntimeErrorCode =
  | 'not_given'
  | 'denied'
  | 'rate_limited'
  | 'too_large'
  | 'conflict'
  | 'forbidden'
  | 'invalid_request'
  | 'invalid_output';

/** JSON-RPC 2.0 error numbers this module uses. */
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
/** The number for each failure that has a `data.code` other than `invalid_request`. */
export const RPC_RUNTIME_ERROR = -32000;

/** A JSON-RPC 2.0 error object. */
export interface RpcError {
  code: number;
  message: string;
  data?: { code: RuntimeErrorCode } & Record<string, unknown>;
}

/** A call that the runtime refuses. The message is for the author of the page and for a model. */
export class RuntimeError extends Error {
  /** `data.code` of the JSON-RPC error. `null` only for a method outside the closed set. */
  readonly code: RuntimeErrorCode | null;
  /** The JSON-RPC error number. */
  readonly rpcCode: number;
  readonly extra: Record<string, unknown>;

  constructor(code: RuntimeErrorCode | null, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
    this.rpcCode = code === null ? RPC_METHOD_NOT_FOUND : code === 'invalid_request' ? RPC_INVALID_PARAMS : RPC_RUNTIME_ERROR;
    this.extra = extra;
  }

  /**
   * The body a home tool (`artifact_storage_read`, `artifact_storage_write`)
   * gives for a failed call: the error body of the operations. The tools have
   * their own list of codes, so a code of the page runtime that is not in
   * that list becomes the nearest one that is.
   */
  toJSON(): { error: Record<string, unknown> } {
    return { error: { ...this.extra, code: toolCode(this.code, this.extra['reason']), message: this.message } };
  }
}

/** The code of a failed tool call for a code of the page runtime. */
function toolCode(code: RuntimeErrorCode | null, reason: unknown): string {
  switch (code) {
    case null:
      return 'invalid_request';
    case 'not_given':
      // Nobody is signed in: this caller may not do it. Each other reason: the home does not provide it for this artifact.
      return reason === 'sign_in_required' ? 'forbidden' : 'unsupported';
    case 'denied':
      return 'forbidden';
    default:
      return code;
  }
}

/**
 * Turns anything that was thrown into a JSON-RPC error object. Only a
 * RuntimeError carries its own words: every other failure is a fault in the
 * home, and its text (a file path, a stack) stays in the home.
 */
export function toRpcError(thrown: unknown): RpcError {
  if (thrown instanceof RuntimeError) {
    const error: RpcError = { code: thrown.rpcCode, message: thrown.message };
    if (thrown.code !== null) error.data = { ...thrown.extra, code: thrown.code };
    return error;
  }
  return { code: RPC_INTERNAL_ERROR, message: 'The home could not complete the call. This is a fault in the home. Try again later.' };
}

const invalid = (message: string): RuntimeError => new RuntimeError('invalid_request', message);

// --- Storage ---

export type RuntimeScope = 'user' | 'shared';
export type RuntimeRole = 'viewer' | 'editor' | 'owner';

/** The person a call is made for. `role` is null for a signed-in person who can open the artifact but has no role on it. */
export interface RuntimePerson {
  id: string;
  role: RuntimeRole | null;
}

/**
 * Who asks, and for which artifact. The caller of this module has already
 * decided that this person (or a person who is not signed in, `null`) can
 * open the artifact: nothing here checks that.
 */
export interface StorageCaller {
  /** The home's own identifier of the artifact, the same for each version. */
  artifact: string;
  person: RuntimePerson | null;
}

export interface RuntimeLimits {
  /** The longest key, in bytes of UTF-8. */
  maxKeyBytes: number;
  /** The largest value, in bytes of its JSON text. */
  maxValueBytes: number;
  /** The most that one scope of one artifact holds (for `user`: of one person): the bytes of each key and of each value. */
  maxTotalBytes: number;
}

export const DEFAULT_RUNTIME_LIMITS: RuntimeLimits = { maxKeyBytes: 256, maxValueBytes: 65536, maxTotalBytes: 1048576 };

/**
 * The most keys that one scope of one artifact holds (for `user`: of one
 * person), when the options do not give a number. The page learns it from the
 * capability object. Without it a page can save some hundred thousand keys of
 * one byte in the bytes that maxTotalBytes permits, and the home then reads a
 * file of many megabytes for each call.
 */
export const DEFAULT_MAX_KEYS = 10000;

export interface StorageOptions {
  limits?: Partial<RuntimeLimits>;
  /** The most keys in one scope of one artifact (for `user`: of one person). Default: DEFAULT_MAX_KEYS. */
  maxKeys?: number;
  /**
   * The key that user identifiers are made with, 16 bytes or more. Without
   * it the storage makes one and keeps it in its folder, so the identifiers
   * stay the same when the home starts again.
   */
  secret?: string | Uint8Array;
}

export type StorageValue = { value: unknown; revision: string } | { value: null; revision: null };

export interface StorageList {
  keys: { key: string; revision: string }[];
  /** The cursor for the next part. Absent when there are no more keys. */
  next?: string;
}

export interface ListOptions {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

interface Entry {
  revision: string;
  /** Bytes of the key and of the value, as the total counts them. */
  size: number;
  value: unknown;
}

const SCOPES: readonly RuntimeScope[] = ['user', 'shared'];
const ROLES: readonly string[] = ['viewer', 'editor', 'owner'];
const LIST_DEFAULT = 100;
const LIST_MAX = 1000;
/** A value with more levels than this is too large, so that no later step can run out of stack on one. */
const MAX_DEPTH = 64;
// Not plain text in a key: the control characters, the two separators that are line breaks (U+2028, U+2029), and
// the characters that change the direction of text, which make a list of keys show a different text from the key
// (the marks U+061C, U+200E and U+200F also). The joiners (U+200C, U+200D) stay: text in some languages, and some emoji, need them.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const SECRET_FILE = 'user-id.key';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');
const isMissing = (error: unknown): boolean => error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A key, or a prefix of keys: plain text without control characters. */
function checkKeyText(value: unknown, what: 'key' | 'prefix', limits: RuntimeLimits): string {
  if (typeof value !== 'string') throw invalid(`"${what}" must be a string.`);
  if (what === 'key' && value === '') throw invalid('"key" must not be empty.');
  if (!value.isWellFormed() || CONTROL.test(value)) {
    throw invalid(`"${what}" must be plain text: no control characters (such as a line break or a tab), no character that changes the direction of the text, and no half of a surrogate pair.`);
  }
  if (bytesOf(value) > limits.maxKeyBytes) {
    throw new RuntimeError('too_large', `"${what}" is longer than ${limits.maxKeyBytes} bytes (maxKeyBytes). Use a shorter key.`, {
      limit: 'maxKeyBytes',
      max: limits.maxKeyBytes,
    });
  }
  return value;
}

/** The name of the revision condition in a message: a page and a tool call write it differently. */
const IF_REVISION = '"ifRevision" (in a tool call: "if_revision")';

function checkIfRevision(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || value === '') {
    throw invalid(`${IF_REVISION} must be a revision that a get, a set or a list gave, or null for "the key must not be there". Leave it out to write without a check.`);
  }
  return value;
}

/**
 * The JSON text of a value, after a check that the value is JSON and is not
 * too large. The walk stops as soon as the value has more parts than a value
 * of the permitted size can have, so a huge value costs little.
 */
function jsonText(value: unknown, limits: RuntimeLimits): string {
  const tooLarge = (): RuntimeError =>
    new RuntimeError('too_large', `The value is larger than ${limits.maxValueBytes} bytes of JSON (maxValueBytes). Save less under one key, or divide the data between keys.`, {
      limit: 'maxValueBytes',
      max: limits.maxValueBytes,
    });
  const notJson = (): RuntimeError =>
    invalid('"value" must be JSON: null, true, false, a finite number, a string, an array or an object of these.');
  let parts = 0;
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    parts += 1;
    if (parts > limits.maxValueBytes) throw tooLarge();
    const v = item.value;
    if (v === null || typeof v === 'boolean') continue;
    if (typeof v === 'string') {
      // Each character is one byte or more of the JSON text, so a string this long is too large with no text made.
      parts += v.length;
      if (parts > limits.maxValueBytes) throw tooLarge();
      continue;
    }
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw notJson();
      continue;
    }
    if (item.depth >= MAX_DEPTH) {
      throw new RuntimeError('too_large', `"value" has more than ${MAX_DEPTH} levels, which is the limit of this home. Use a structure with fewer levels.`, { limit: 'maxDepth', max: MAX_DEPTH });
    }
    if (Array.isArray(v)) {
      if (v.length > limits.maxValueBytes) throw tooLarge();
      for (let i = 0; i < v.length; i += 1) stack.push({ value: v[i], depth: item.depth + 1 });
    } else if (isRecord(v)) {
      const keys = Object.keys(v);
      for (const key of keys) {
        parts += key.length + 1;
        if (parts > limits.maxValueBytes) throw tooLarge();
        stack.push({ value: v[key], depth: item.depth + 1 });
      }
    } else {
      throw notJson();
    }
  }
  const text = JSON.stringify(value);
  if (bytesOf(text) > limits.maxValueBytes) throw tooLarge();
  return text;
}

const encodeCursor = (key: string): string => Buffer.from(key, 'utf8').toString('base64url');

/** The key a cursor stands for. A cursor comes back from a page or a client, so it is checked like any other input. */
function decodeCursor(cursor: unknown, limits: RuntimeLimits): string {
  const bad = invalid('"cursor" is not a cursor of this home. Use the value of "next" from the list before, unchanged, or leave "cursor" out to start again.');
  // A cursor is the last key of the part before in base64, so its longest form follows from the longest key.
  const longest = Math.ceil(limits.maxKeyBytes / 3) * 4;
  if (typeof cursor !== 'string' || cursor === '' || cursor.length > longest || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw bad;
  const key = Buffer.from(cursor, 'base64url').toString('utf8');
  if (key === '' || encodeCursor(key) !== cursor || CONTROL.test(key)) throw bad;
  return key;
}

/**
 * The data that pages save, in files under one folder. The data belongs to an
 * artifact, not to a version, and is never part of a bundle.
 *
 * Who can do what:
 *
 *   | person                           | `user` scope   | `shared` read | `shared` write, delete |
 *   | not signed in                    | `not_given`    | `not_given`   | `not_given`            |
 *   | signed in, no role               | yes (own data) | yes           | `forbidden`            |
 *   | viewer, editor, owner            | yes (own data) | yes           | yes                    |
 */
export class RuntimeStorage {
  readonly limits: RuntimeLimits;
  /** The most keys in one scope of one artifact (for `user`: of one person). */
  readonly maxKeys: number;
  private readonly root: string;
  private secret: Buffer | null;

  constructor(dir: string, options: StorageOptions = {}) {
    const limits = { ...DEFAULT_RUNTIME_LIMITS, ...options.limits };
    for (const name of ['maxKeyBytes', 'maxValueBytes', 'maxTotalBytes'] as const) {
      if (!Number.isSafeInteger(limits[name]) || limits[name] < 1) throw new Error(`Page runtime storage: ${name} must be a whole number above 0.`);
    }
    this.limits = Object.freeze(limits);
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
    if (!Number.isSafeInteger(this.maxKeys) || this.maxKeys < 1) throw new Error('Page runtime storage: maxKeys must be a whole number above 0.');
    this.root = dir;
    this.secret = options.secret === undefined ? null : Buffer.from(options.secret);
    if (this.secret !== null && this.secret.length < 16) throw new Error('Page runtime storage: the secret must be 16 bytes or more.');
    mkdirSync(dir, { recursive: true });
  }

  get(who: StorageCaller, scope: RuntimeScope, key: string): StorageValue {
    const file = this.file(who, scope, false);
    const entry = this.read(file).get(checkKeyText(key, 'key', this.limits));
    return entry ? { value: entry.value, revision: entry.revision } : { value: null, revision: null };
  }

  /**
   * Saves a value. `ifRevision` left out: no check. A revision: the key must
   * be at that revision. `null`: the key must not be there.
   */
  set(who: StorageCaller, scope: RuntimeScope, key: string, value: unknown, ifRevision?: string | null): { revision: string } {
    const file = this.file(who, scope, true);
    checkKeyText(key, 'key', this.limits);
    const expected = checkIfRevision(ifRevision);
    const size = bytesOf(key) + bytesOf(jsonText(value, this.limits));
    const entries = this.read(file);
    this.checkRevision(entries.get(key), expected);
    if (!entries.has(key) && entries.size >= this.maxKeys) {
      throw new RuntimeError(
        'too_large',
        `The "${scope}" scope holds ${entries.size} keys, and the limit of this home is ${this.maxKeys} keys. Delete keys that are not needed, or keep more data under one key, then try again.`,
        { limit: 'maxKeys', max: this.maxKeys },
      );
    }
    let total = size;
    for (const [other, entry] of entries) if (other !== key) total += entry.size;
    if (total > this.limits.maxTotalBytes) {
      throw new RuntimeError(
        'too_large',
        `With this value the "${scope}" scope holds ${total} bytes, and the limit is ${this.limits.maxTotalBytes} bytes (maxTotalBytes). Delete keys that are not needed, then try again.`,
        { limit: 'maxTotalBytes', max: this.limits.maxTotalBytes },
      );
    }
    const revision = randomBytes(12).toString('base64url');
    entries.set(key, { revision, size, value });
    this.write(file, entries);
    return { revision };
  }

  /** Removes a key. A key that is not there is not an error, unless `ifRevision` names a revision. */
  delete(who: StorageCaller, scope: RuntimeScope, key: string, ifRevision?: string | null): void {
    const file = this.file(who, scope, true);
    checkKeyText(key, 'key', this.limits);
    const expected = checkIfRevision(ifRevision);
    const entries = this.read(file);
    this.checkRevision(entries.get(key), expected);
    if (entries.delete(key)) this.write(file, entries);
  }

  /** Keys in the order of their UTF-16 code units, which does not change between calls. */
  list(who: StorageCaller, scope: RuntimeScope, options: ListOptions = {}): StorageList {
    const file = this.file(who, scope, false);
    const prefix = options.prefix === undefined ? '' : checkKeyText(options.prefix, 'prefix', this.limits);
    const after = options.cursor === undefined ? null : decodeCursor(options.cursor, this.limits);
    let limit = LIST_DEFAULT;
    if (options.limit !== undefined) {
      if (!Number.isSafeInteger(options.limit) || options.limit < 1) throw invalid('"limit" must be a whole number above 0.');
      // A larger number is not an error: the caller gets "next" and asks again.
      limit = Math.min(options.limit, LIST_MAX);
    }
    const entries = this.read(file);
    const names = [...entries.keys()].filter(key => key.startsWith(prefix) && (after === null || key > after)).sort();
    const part = names.slice(0, limit);
    const keys = part.map(key => ({ key, revision: entries.get(key)!.revision }));
    const last = part.at(-1);
    return names.length > part.length && last !== undefined ? { keys, next: encodeCursor(last) } : { keys };
  }

  /** Removes the shared data of an artifact. Only for the owner, who reads it with `list` and `get`. */
  clearShared(who: StorageCaller): void {
    if (who.person?.role !== 'owner') {
      throw new RuntimeError('forbidden', 'Only the owner of the artifact can clear its shared data.');
    }
    rmSync(join(this.artifactDir(who.artifact), 'shared.json'), { force: true });
  }

  /** Removes everything that pages of an artifact saved, for each person. For the home, when the artifact goes. */
  removeArtifact(artifact: string): void {
    rmSync(this.artifactDir(artifact), { recursive: true, force: true });
  }

  /**
   * The identifier a page gets for a person: the same for one person on one
   * artifact, different on each other artifact, and no use to find out who
   * the person is. A keyed hash, so that a page cannot make the identifier
   * of a person it knows the name of.
   */
  userId(artifact: string, personId: string): string {
    // Without this check, each person with no identifier would get the same value.
    if (typeof artifact !== 'string' || artifact === '') throw new Error('Page runtime storage: no artifact.');
    if (typeof personId !== 'string' || personId === '') throw new Error('Page runtime storage: a person without an identifier.');
    const mac = createHmac('sha256', this.key()).update(JSON.stringify(['page-runtime user', artifact, personId])).digest();
    return `u_${mac.subarray(0, 18).toString('base64url')}`;
  }

  private key(): Buffer {
    if (this.secret !== null) return this.secret;
    const file = join(this.root, SECRET_FILE);
    try {
      // `wx` fails when the file is there, so two starts at the same time agree on one key.
      writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const secret = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64url');
    if (secret.length < 16) throw new Error('Page runtime storage: the key file is damaged.');
    this.secret = secret;
    return secret;
  }

  private artifactDir(artifact: string): string {
    if (typeof artifact !== 'string' || artifact === '') throw new Error('Page runtime storage: no artifact.');
    return join(this.root, sha256(artifact));
  }

  /** The file for a scope, after the check that this person can use it this way. */
  private file(who: StorageCaller, scope: RuntimeScope, write: boolean): string {
    if (!SCOPES.includes(scope)) throw invalid('"scope" must be "user" or "shared".');
    const dir = this.artifactDir(who.artifact);
    const person = who.person;
    if (person === null) {
      throw new RuntimeError(
        'not_given',
        'The "storage" capability is not given to a person who is not signed in. Show the page in its reduced form. The person can sign in at the address of the artifact.',
        { reason: 'sign_in_required' },
      );
    }
    if (typeof person.id !== 'string' || person.id === '') throw new Error('Page runtime storage: a person without an identifier.');
    if (scope === 'user') return join(dir, 'user', `${sha256(person.id)}.json`);
    if (write && !ROLES.includes(person.role ?? '')) {
      throw new RuntimeError(
        'forbidden',
        'Only a signed-in person who has a role on the artifact (viewer, editor or owner) can write or delete in the "shared" scope. This person can read it. Use the "user" scope for data of this person only.',
      );
    }
    return join(dir, 'shared.json');
  }

  private checkRevision(entry: Entry | undefined, expected: string | null | undefined): void {
    if (expected === undefined) return;
    const current = entry?.revision ?? null;
    if (current === expected) return;
    // The key is not repeated in the message: it can be any text a page made, and a client can show the message to a model.
    const message =
      expected === null
        ? `The key is there already, and ${IF_REVISION} is null, which asks for a key that is not there.`
        : current === null
          ? `The key is not there, and ${IF_REVISION} names a revision.`
          : `The key changed after the revision that ${IF_REVISION} names.`;
    throw new RuntimeError('conflict', `${message} Get the key again, apply the change to what is there now, then send the write with the new revision.`, {
      current_revision: current,
    });
  }

  private read(file: string): Map<string, Entry> {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if (isMissing(error)) return new Map();
      throw error;
    }
    const entries = new Map<string, Entry>();
    const data: unknown = JSON.parse(text);
    if (!isRecord(data) || !Array.isArray(data['entries'])) throw new Error('Page runtime storage: a data file is damaged.');
    for (const item of data['entries'] as unknown[]) {
      if (!isRecord(item) || typeof item['key'] !== 'string' || typeof item['revision'] !== 'string' || typeof item['size'] !== 'number') {
        throw new Error('Page runtime storage: a data file is damaged.');
      }
      entries.set(item['key'], { revision: item['revision'], size: item['size'], value: item['value'] ?? null });
    }
    return entries;
  }

  private write(file: string, entries: Map<string, Entry>): void {
    if (entries.size === 0) {
      rmSync(file, { force: true });
      return;
    }
    // A list and not an object: a key such as "__proto__" is then only data.
    const list = [...entries].map(([key, entry]) => ({ key, revision: entry.revision, size: entry.size, value: entry.value }));
    mkdirSync(dirname(file), { recursive: true });
    const part = `${file}.${randomBytes(6).toString('hex')}.part`;
    try {
      writeFileSync(part, JSON.stringify({ entries: list }), { mode: 0o600 });
      renameSync(part, file);
    } catch (error) {
      rmSync(part, { force: true });
      throw error;
    }
  }
}

// --- The closed method set ---

export interface RuntimeContext extends StorageCaller {
  storage: RuntimeStorage;
  /** The capabilities that the version shown to the person declares. */
  capabilities: readonly string[];
}

/** The methods a page can call. A host answers each other method with the JSON-RPC error -32601. */
export const RUNTIME_METHODS: readonly string[] = [
  'artifact/initialize',
  'model/generate',
  'storage/get',
  'storage/set',
  'storage/delete',
  'storage/list',
];

export interface StorageCapability extends RuntimeLimits {
  maxKeys: number;
  scopes: RuntimeScope[];
}

export interface InitializeResult {
  specVersion: string;
  capabilities: { model: null; storage: StorageCapability | null };
  /** Why a capability that the page asked for is not given. */
  reasons: Record<string, string>;
  user: { id: string } | null;
}

// The three forms of a capability name: a lower-case word, <reversed domain>/<name>, and an experimental name that starts with "x-".
const CAPABILITY_NAME = /^(?:[a-z][a-z0-9-]*|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z][a-z0-9-]*|x-[a-z0-9.-]+)$/;

function paramsOf(params: unknown, method: string): Record<string, unknown> {
  if (!isRecord(params)) throw invalid(`"params" of ${method} must be an object.`);
  return params;
}

/** Why this home does not give a capability to the page that a person looks at, or null when it does. `storage` is the only one it has. */
function whyNot(context: RuntimeContext, name: string): string | null {
  // A name this home does not know.
  if (name !== 'storage' && name !== 'model') return 'not_supported';
  // This comes first: what the shown version of the artifact does not declare is not given, whatever the home has.
  if (!context.capabilities.includes(name)) return 'not_declared';
  if (name === 'model') return 'not_supported';
  return context.person === null ? 'sign_in_required' : null;
}

/** Each capability that the shown version declares and this home does not give, with the reason. For the application page. */
export function notGiven(context: RuntimeContext): { name: string; reason: string }[] {
  return context.capabilities.flatMap(name => {
    const reason = whyNot(context, name);
    return reason === null ? [] : [{ name, reason }];
  });
}

function initialize(context: RuntimeContext, params: unknown): InitializeResult {
  const input = paramsOf(params, 'artifact/initialize');
  const version = input['specVersion'];
  if (typeof version !== 'string' || version.length > 32 || !SPEC_VERSION_PATTERN.test(version)) {
    throw invalid(`"specVersion" must be the version of the specification that the page was written for, for example "${SPEC_VERSION}".`);
  }
  const names = input['capabilities'];
  // No limit on the number or on the length of the names: the limit on the body of the request bounds the two.
  if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && CAPABILITY_NAME.test(name))) {
    throw invalid('"capabilities" must be a list of the capability names that the page wants, for example ["storage"]. Send [] when the page wants none.');
  }
  const asked = new Set(names as string[]);
  // A page written for a version that this home does not implement gets no capability: the two could mean different things by one name.
  const implemented = SPEC_VERSIONS.includes(version);
  const reasons: [string, string][] = [];
  let storage: StorageCapability | null = null;
  for (const name of asked) {
    const reason = implemented ? whyNot(context, name) : 'not_supported';
    if (reason !== null) reasons.push([name, reason]);
    else storage = { ...context.storage.limits, maxKeys: context.storage.maxKeys, scopes: [...SCOPES] };
  }
  return {
    specVersion: SPEC_VERSION,
    capabilities: { model: null, storage },
    reasons: Object.fromEntries(reasons),
    user: context.person === null ? null : { id: context.storage.userId(context.artifact, context.person.id) },
  };
}

function needStorage(context: RuntimeContext): void {
  if (context.capabilities.includes('storage')) return;
  throw new RuntimeError(
    'not_given',
    'The "storage" capability is not given, because the version of the artifact that is shown does not declare it. Add "storage" to "capabilities" of the artifact with an edit, then load the page again.',
    { reason: 'not_declared' },
  );
}

function scopeOf(input: Record<string, unknown>): RuntimeScope {
  const scope = input['scope'];
  if (scope !== 'user' && scope !== 'shared') throw invalid('"scope" must be "user" or "shared".');
  return scope;
}

function storageGet(context: RuntimeContext, input: Record<string, unknown>): StorageValue {
  needStorage(context);
  return context.storage.get(context, scopeOf(input), input['key'] as string);
}

function storageSet(context: RuntimeContext, input: Record<string, unknown>): { revision: string } {
  needStorage(context);
  const scope = scopeOf(input);
  if (input['value'] === undefined) throw invalid('"value" is required: the JSON value to save. To remove a key, use storage/delete.');
  return context.storage.set(context, scope, input['key'] as string, input['value'], input['ifRevision'] as string | null | undefined);
}

function storageDelete(context: RuntimeContext, input: Record<string, unknown>): Record<string, never> {
  needStorage(context);
  context.storage.delete(context, scopeOf(input), input['key'] as string, input['ifRevision'] as string | null | undefined);
  return {};
}

function storageList(context: RuntimeContext, input: Record<string, unknown>): StorageList {
  needStorage(context);
  const scope = scopeOf(input);
  return context.storage.list(context, scope, {
    prefix: input['prefix'] as string | undefined,
    cursor: input['cursor'] as string | undefined,
    limit: input['limit'] as number | undefined,
  });
}

/**
 * Answers one request of a page, for the person and the artifact of the
 * context. Gives the result, or throws a RuntimeError; `toRpcError` makes
 * the JSON-RPC error object from whatever was thrown.
 *
 * The call keeps nothing between requests. The rule that a page gets a
 * capability only after it asked for it in `artifact/initialize` is kept by
 * the host (HOST_SCRIPT here), which sees every request of one frame.
 */
export function runtimeCall(context: RuntimeContext, method: string, params: unknown): unknown {
  switch (method) {
    case 'artifact/initialize':
      return initialize(context, params);
    case 'model/generate':
      throw new RuntimeError('not_given', 'The "model" capability is not given: this home has no model. The page must work without it.', {
        reason: 'not_supported',
      });
    case 'storage/get':
      return storageGet(context, paramsOf(params, method));
    case 'storage/set':
      return storageSet(context, paramsOf(params, method));
    case 'storage/delete':
      return storageDelete(context, paramsOf(params, method));
    case 'storage/list':
      return storageList(context, paramsOf(params, method));
    default:
      // The name is not repeated in the message: it can be any text a page made.
      throw new RuntimeError(null, `Method not found. This host answers only: ${RUNTIME_METHODS.join(', ')}.`);
  }
}

/**
 * The body of the answer to the POST that HOST_SCRIPT sends: `{ result }` or
 * `{ error }`, for the body `{ method, params, user? }`. Never throws.
 *
 * `user` is the identifier of the person that the host script got with its last
 * `artifact/initialize`. The approval that it has is from that person. When a
 * different person signed in in the same browser after that, the cookie is
 * from the different person, who approved nothing: the call is refused.
 *
 * The page gets no word of a fault in the home (a data file that cannot be
 * read, a context that is wrong). `onFault` gets what was thrown, so that the
 * home can put it in its own log: without it nobody learns of the fault.
 */
export function runtimeAnswer(context: RuntimeContext, body: unknown, onFault?: (fault: unknown) => void): { result: unknown } | { error: RpcError } {
  if (!isRecord(body) || typeof body['method'] !== 'string') {
    return { error: { code: RPC_INVALID_REQUEST, message: 'The body must be a JSON object with "method" (a string) and "params". Send the request again in that form.' } };
  }
  try {
    if (body['user'] !== undefined && body['method'] !== 'artifact/initialize') {
      const user = context.person === null ? null : context.storage.userId(context.artifact, context.person.id);
      if (body['user'] !== user) {
        throw new RuntimeError('forbidden', 'The person who is signed in to the home changed after the page sent artifact/initialize. Send artifact/initialize again, or load the page again.');
      }
    }
    return { result: runtimeCall(context, body['method'], body['params'] ?? {}) };
  } catch (error) {
    if (!(error instanceof RuntimeError) && onFault) {
      try {
        onFault(error);
      } catch {
        // A log that fails must not take the answer from the page.
      }
    }
    return { error: toRpcError(error) };
  }
}

// --- The two home tools of the extension, for a client that is the host ---

function toolArgs(args: unknown, tool: string): Record<string, unknown> {
  if (!isRecord(args)) throw invalid(`The arguments of ${tool} must be an object.`);
  // The integration finds the artifact from `id` and makes the context. Here `id` is only checked to be there.
  if (typeof args['id'] !== 'string' || args['id'] === '') throw invalid('"id" is required: the address of the artifact whose page the client shows.');
  return args;
}

/**
 * `artifact_storage_read`: `{ id, scope, key }` gives `{ value, revision }`;
 * `{ id, scope, prefix?, cursor?, limit? }` gives `{ keys, next? }`.
 * Throws a RuntimeError, as `runtimeCall` does.
 */
export function artifactStorageRead(context: RuntimeContext, args: unknown): StorageValue | StorageList {
  const input = toolArgs(args, 'artifact_storage_read');
  if (input['key'] === undefined) return storageList(context, input);
  if (input['prefix'] !== undefined || input['cursor'] !== undefined || input['limit'] !== undefined) {
    throw invalid('Send "key" to read one value, or "prefix", "cursor" and "limit" to list keys. Do not send the two forms in one call.');
  }
  return storageGet(context, input);
}

/**
 * `artifact_storage_write`: `{ id, scope, key, value, if_revision? }` gives
 * `{ revision }`; `{ id, scope, key, delete: true, if_revision? }` gives `{}`.
 */
export function artifactStorageWrite(context: RuntimeContext, args: unknown): { revision: string } | Record<string, never> {
  const input = toolArgs(args, 'artifact_storage_write');
  const remove = input['delete'];
  if (remove !== undefined && typeof remove !== 'boolean') throw invalid('"delete" must be true or false.');
  if (remove === true && input['value'] !== undefined) throw invalid('Send "value" to save, or "delete": true to remove the key. Do not send the two in one call.');
  if (remove !== true && input['value'] === undefined) throw invalid('Send "value" (the JSON value to save) or "delete": true.');
  const params = { scope: input['scope'], key: input['key'], value: input['value'], ifRevision: input['if_revision'] };
  return remove === true ? storageDelete(context, params) : storageSet(context, params);
}

// --- The host script ---

/** The `id` of the JSON block that HOST_SCRIPT reads its settings from. */
export const HOST_SETTINGS_ID = 'pa-runtime-settings';

/**
 * The header on each POST of HOST_SCRIPT. A form on a different site cannot
 * set a header, and a script on a different site cannot send one without a
 * preflight that the home does not allow. The handler of the POST MUST
 * refuse a request without it.
 */
export const RUNTIME_HEADER = 'x-portable-artifact-runtime';

export interface HostSettings {
  /** The `id` of the frame element that shows the artifact. */
  frame: string;
  /** Where the script sends each request: an address on the origin of the application page. */
  endpoint: string;
  /** The address of the artifact. */
  address: string;
  /** Where a person signs in and comes back to this page: an address on the origin of the application page. */
  signIn: string;
  /** The capabilities that the shown version declares. */
  capabilities: readonly string[];
}

/**
 * The settings as a `script` element of type `application/json`, safe to put
 * in the application page: no character of a setting can end the element.
 */
export function hostSettingsBlock(settings: HostSettings): string {
  const json = JSON.stringify({
    frame: settings.frame,
    endpoint: settings.endpoint,
    address: settings.address,
    signIn: settings.signIn,
    capabilities: [...settings.capabilities],
  }).replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `<script type="application/json" id="${HOST_SETTINGS_ID}">${json}</script>`;
}

/**
 * The code that the home puts in its application page, beside the frame of
 * the artifact. It can be an inline script or a file: it has no `import`, and
 * it does not contain the text that ends a script element.
 *
 * It trusts the application page and the home. It trusts nothing that comes
 * in a message: it reads a message as data, never runs any of it, and never
 * puts any of it in the page.
 */
export const HOST_SCRIPT: string = String.raw`(function () {
  'use strict';

  var SETTINGS_ID = ${JSON.stringify(HOST_SETTINGS_ID)};
  var HEADER = ${JSON.stringify(RUNTIME_HEADER)};

  // The closed method set, each method with the capability it is part of.
  var METHODS = {
    'artifact/initialize': '',
    'model/generate': 'model',
    'storage/get': 'storage',
    'storage/set': 'storage',
    'storage/delete': 'storage',
    'storage/list': 'storage'
  };

  // Bounds. A page is hostile: it can send any message, any number of times.
  var MAX_BODY_CHARS = 400000;
  // A value that the home accepts has 64 levels at most, inside params.
  var MAX_DEPTH = 80;
  // The places for requests that wait for the home or for the person. A page that reads some hundreds of keys with one
  // Promise.all gets all of them. Each request above that is answered at once with rate_limited.
  var MAX_QUEUE = 512;
  // All the waiting requests together, so that many large ones do not fill the memory.
  var MAX_QUEUE_CHARS = 32 * MAX_BODY_CHARS;
  // The buttons of the approval do nothing at first, so that a click that was meant for the page cannot land on them.
  var BUTTON_DELAY_MS = 700;
  var APPROVAL_PREFIX = 'pa-runtime-shared-approval ';

  var REASONS = {
    not_declared: 'This version of the artifact does not declare it.',
    not_supported: 'This home does not provide it.',
    sign_in_required: 'It needs a person who is signed in to this home.',
    plan_required: 'Your plan at this home does not include it.',
    declined: 'It was declined.',
    rate_limited: 'Its limit was reached. Try again later.'
  };

  var settings = null;
  var settingsBad = false;
  // The frame element of the artifact, and the window in it that the channel is bound to.
  var frame = null;
  var bound = null;
  // What the page asked for in its last artifact/initialize, which of that the home lets it use, and who the
  // home said the person is.
  var asked = Object.create(null);
  var usable = Object.create(null);
  var userId = null;
  var noticed = Object.create(null);
  var queue = [];
  var waiting = [];
  var busy = false;
  var granted = Object.create(null);
  var refused = Object.create(null);
  var approvalBar = null;
  var noticeArea = null;
  // Each request has a number. A request with a number below "floor" is from a document that is no longer in the frame.
  var count = 0;
  var floor = 0;
  // The number of the artifact/initialize that "usable" comes from.
  var givenBy = 0;
  // The number of the first artifact/initialize after the previous load event of the frame, or 0 when there was none.
  var askedAt = 0;
  // What stops the request that is on its way to the home.
  var flight = null;
  var requests = bucket(600, 20);

  function has(object, name) {
    return Object.prototype.hasOwnProperty.call(object, name);
  }

  // A number of permitted events that fills again with time.
  function bucket(burst, perSecond) {
    var tokens = burst;
    var last = Date.now();
    return function () {
      var now = Date.now();
      tokens = Math.min(burst, tokens + ((now - last) / 1000) * perSecond);
      last = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    };
  }

  function loadSettings() {
    if (settings || settingsBad) return settings;
    var block = document.getElementById(SETTINGS_ID);
    if (!block) return null;
    try {
      var raw = JSON.parse(block.textContent || '');
      var endpoint = new URL(String(raw.endpoint), window.location.href);
      var address = new URL(String(raw.address));
      // The cookie of the person goes with each request, so the requests go only to the home itself.
      if (endpoint.origin !== window.location.origin) throw new Error('endpoint');
      var signIn = new URL(String(raw.signIn), window.location.href);
      if (signIn.origin !== window.location.origin) throw new Error('signIn');
      if (address.protocol !== 'https:' && address.protocol !== 'http:') throw new Error('address');
      if (typeof raw.frame !== 'string' || raw.frame === '') throw new Error('frame');
      var declared = Object.create(null);
      var names = Array.isArray(raw.capabilities) ? raw.capabilities : [];
      for (var i = 0; i < names.length; i += 1) {
        if (typeof names[i] === 'string') declared[names[i]] = true;
      }
      settings = { frame: raw.frame, endpoint: endpoint.href, address: address.href, signIn: signIn.href, declared: declared };
    } catch (error) {
      // Settings that are wrong give a host that answers nothing. That is the safe failure.
      settingsBad = true;
    }
    return settings;
  }

  // Ends all that the host does for requests before number "from": they get no answer, a question to the person is
  // closed, a request that is on its way to the home is stopped, and the page has only what a later one gave it.
  function endBefore(from) {
    function stays(request) {
      return request.number >= from;
    }
    floor = from;
    queue = queue.filter(stays);
    waiting = waiting.filter(stays);
    if (waiting.length === 0) removeApprovalBar();
    if (givenBy < from) {
      asked = Object.create(null);
      usable = Object.create(null);
      userId = null;
    }
    if (flight && !stays(flight.request)) flight.stop.abort();
  }

  function forget() {
    endBefore(count + 1);
    askedAt = 0;
    noticed = Object.create(null);
  }

  // What the host gives is for one document in the frame. The host cannot look into the frame, so it goes by the load
  // event of the frame element (specification: "Page runtime", The document in the frame).
  //
  // Most documents send artifact/initialize before their load event. So what the host gave ends at a load event only
  // if no artifact/initialize came after the load event before it. If one came, it is from the document that loaded
  // now, or from the document before it: the host cannot see the difference. Both are files of one artifact, shown to
  // one person. All that is older than that artifact/initialize ends.
  function onLoad() {
    if (!artifactFrame()) return;
    var asks = askedAt;
    askedAt = 0;
    endBefore(asks || count + 1);
    closeQuestion();
  }

  // Closes the question to the person, which is no refusal: the next shared write shows it again.
  function closeQuestion() {
    var held = waiting;
    waiting = [];
    removeApprovalBar();
    for (var i = 0; i < held.length; i += 1) {
      answer(held[i], 'error', fault(-32000, 'denied', 'The person did not decide before the frame loaded a document, and the question is closed. Send the request again to ask the person again.'));
    }
  }

  // The frame element of the artifact, if it is in the page at this moment.
  function artifactFrame() {
    var current = loadSettings();
    if (!current) return null;
    var element = document.getElementById(current.frame);
    if (!element || element.tagName !== 'IFRAME' || !element.isConnected) return null;
    var view = element.contentWindow;
    if (element !== frame || view !== bound) {
      // A new frame element is a new showing of the artifact, and so is the same element with a new window (an
      // element that was taken out of the page and put back gets one). Nothing of the window before applies to it.
      if (element !== frame) {
        element.addEventListener('load', function () {
          if (element === frame) onLoad();
        });
      }
      frame = element;
      bound = view;
      forget();
    }
    return element;
  }

  // The frame element, while it is in the page and still shows the window that the channel is bound to.
  function boundFrame() {
    var element = frame;
    if (!element || !element.isConnected || !bound || element.contentWindow !== bound) return null;
    return element;
  }

  // True while the window that sent the request is the window that the channel is bound to, with the same document.
  function current(request) {
    return !!boundFrame() && request.source === bound && request.number >= floor;
  }

  function fault(code, dataCode, message) {
    var error = { code: code, message: message };
    if (dataCode) error.data = { code: dataCode };
    return error;
  }

  // Sends an answer, and only to the window that sent the request, if the frame still shows that window.
  function answer(request, member, value) {
    var element = boundFrame();
    if (!element) return;
    var target = element.contentWindow;
    if (!target || target !== request.source) return;
    if (!current(request)) return;
    var message = { jsonrpc: '2.0', id: request.id };
    message[member] = value;
    try {
      // The sandboxed frame has an opaque origin, which no target origin can name. The window object is the address.
      target.postMessage(message, '*');
    } catch (error) {
      // Nothing to do: the window went away.
    }
  }

  // An answer that needs no work from the home. Each request gets one, also in a flood: a page that waits for an answer
  // that never comes cannot know that it must send the request again. The host keeps nothing for such an answer, and it
  // sends one small message for one message, so a flood costs the host no more than the page.
  function refuse(request, code, dataCode, message) {
    answer(request, 'error', fault(code, dataCode, message));
  }

  // Whether there is a place for one more request, with a text of this length.
  function hasPlace(size) {
    var held = queue.concat(waiting);
    for (var i = 0; i < held.length; i += 1) size += held[i].size;
    return held.length < MAX_QUEUE && size <= MAX_QUEUE_CHARS;
  }

  function namesOf(list) {
    var names = [];
    for (var i = 0; i < list.length; i += 1) {
      if (typeof list[i] === 'string') names.push(list[i]);
    }
    return names;
  }

  // The members of a message that say what it is, as a plain JSON copy. The host reads no member from the message
  // itself: what it checks and what it uses are then the same, whatever the message is made of. Of a member that the
  // host does not use, only its presence is kept, so that no large text is made here.
  function envelope(message) {
    try {
      return JSON.parse(
        JSON.stringify(message, function (name, value) {
          if (name === '' && value === message) return value;
          if (name === 'jsonrpc' || name === 'id' || name === 'method') return typeof value === 'object' ? null : value;
          if (name === 'result' || name === 'error') return value === undefined ? undefined : true;
          return undefined;
        })
      );
    } catch (error) {
      return null;
    }
  }

  // Looks at params before any text is made from it. Gives '' for plain JSON data of a size that the host
  // accepts, and if not, the data.code of the refusal.
  //
  // A browser copies more than JSON into a message: a typed array of any size, a Map, a Date, a String object,
  // an object that contains itself. As JSON text, a typed array is one member for each byte, and the object
  // new String("shared") is the string "shared". So the walk has a budget that ends it early, and it refuses each
  // value that would be a different thing in the text for the home than in the message.
  function inspect(params) {
    var budget = MAX_BODY_CHARS;
    var values = [params];
    var depths = [0];
    // The objects and lists that hold the value that the walk is at, from the outside in.
    var holders = [];
    while (values.length > 0) {
      var value = values.pop();
      var depth = depths.pop();
      budget -= 1;
      if (budget < 0) return 'too_large';
      // JSON has no undefined. As JSON text, such a member is lost, and an item of a list becomes null.
      if (value === undefined) return 'invalid_request';
      if (value === null || typeof value === 'boolean') continue;
      if (typeof value === 'number') {
        if (!isFinite(value)) return 'invalid_request';
        continue;
      }
      if (typeof value === 'string') {
        budget -= value.length;
        if (budget < 0) return 'too_large';
        continue;
      }
      if (typeof value !== 'object') return 'invalid_request';
      var i;
      // A value that contains itself is not JSON. Each other value with too many levels is only too large.
      for (i = 0; i < depth; i += 1) if (holders[i] === value) return 'invalid_request';
      if (depth >= MAX_DEPTH) return 'too_large';
      holders[depth] = value;
      if (Array.isArray(value)) {
        if (value.length > budget) return 'too_large';
        for (i = 0; i < value.length; i += 1) {
          values.push(value[i]);
          depths.push(depth + 1);
        }
        continue;
      }
      if (Object.prototype.toString.call(value) !== '[object Object]') return 'invalid_request';
      var keys = Object.keys(value);
      if (keys.length > budget) return 'too_large';
      for (i = 0; i < keys.length; i += 1) {
        budget -= keys[i].length;
        if (budget < 0) return 'too_large';
        values.push(value[keys[i]]);
        depths.push(depth + 1);
      }
    }
    return '';
  }

  function onMessage(event) {
    var element = artifactFrame();
    if (!element) return;
    var source = element.contentWindow;
    // The binding of the channel: the window that sent the message is the window in the artifact frame.
    // event.origin is not used. The frame has an opaque origin ("null"), which each sandboxed frame has.
    if (!source || event.source !== source) return;

    var message = event.data;
    // A message is an object, not the JSON text of one.
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
    var data = envelope(message);
    if (typeof data !== 'object' || data === null) return;
    var id = data.id;
    var idOk = typeof id === 'string' || (typeof id === 'number' && isFinite(id));
    // No usable id: a notification, or not a request. There is nothing to answer.
    if (!idOk) return;
    if (has(data, 'result') || has(data, 'error')) return;
    // A message with no sign of JSON-RPC is for a different listener.
    if (!has(data, 'jsonrpc') && typeof data.method !== 'string') return;

    count += 1;
    var request = { number: count, source: source, id: id, method: '', params: null, scope: null, names: [], size: 0 };
    // The answer has the same id. Only a request with an id of a bounded size waits in the queue.
    if (typeof id === 'string' && id.length > MAX_BODY_CHARS) {
      refuse(request, -32000, 'too_large', 'The "id" of the request is too large for this host. Send a short "id".');
      return;
    }
    if (data.jsonrpc !== '2.0') {
      refuse(request, -32600, null, 'Not a JSON-RPC 2.0 request: "jsonrpc" must be "2.0".');
      return;
    }
    var method = data.method;
    if (typeof method !== 'string') {
      refuse(request, -32600, null, 'Not a JSON-RPC 2.0 request: "method" must be a string.');
      return;
    }
    if (!has(METHODS, method)) {
      refuse(request, -32601, null, 'Method not found. This host answers only artifact/initialize, model/generate, storage/get, storage/set, storage/delete and storage/list.');
      return;
    }
    // The refusals above say what is wrong with the message, whatever the number of messages. From here on, a request
    // costs the host more work, so the number of them has a limit.
    if (!requests()) {
      refuse(request, -32000, 'rate_limited', 'Too many requests. Wait a moment, then send the request again.');
      return;
    }
    var problem = '';
    var text = '';
    var sent = null;
    try {
      // "params" is read one time. The copy is then what the home gets, and the host decides on that copy.
      var params = message.params;
      if (params === undefined) params = {};
      if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        refuse(request, -32602, 'invalid_request', '"params" must be an object.');
        return;
      }
      problem = inspect(params);
      if (!problem) {
        text = JSON.stringify(params);
        sent = JSON.parse(text);
      }
    } catch (error) {
      problem = 'invalid_request';
    }
    if (!problem && text.length > MAX_BODY_CHARS) problem = 'too_large';
    if (problem === 'too_large') {
      refuse(request, -32000, 'too_large', 'The request is too large for this host. Send less in one request, with ' + MAX_DEPTH + ' levels at most in "params".');
      return;
    }
    if (problem || typeof sent !== 'object' || sent === null) {
      refuse(request, -32602, 'invalid_request', '"params" must be plain JSON data: objects, lists, strings, finite numbers, true, false and null. Leave out a field that has no value. A value cannot contain itself.');
      return;
    }
    if (!hasPlace(text.length)) {
      refuse(request, -32000, 'rate_limited', 'Too many requests wait for an answer. Wait for the answers, then send the request again.');
      return;
    }
    request.method = method;
    request.params = sent;
    request.size = text.length;
    request.scope = typeof sent.scope === 'string' ? sent.scope : null;
    if (method === 'artifact/initialize') {
      if (Array.isArray(sent.capabilities)) request.names = namesOf(sent.capabilities);
      if (!askedAt) askedAt = request.number;
    }
    queue.push(request);
    pump();
  }

  // Requests are served one at a time and in order, so that a page reads what it wrote a moment before. They are
  // served in a hidden window also: a page often saves at the moment its tab goes to the background. The requests
  // that a host stops there are those of a model, which this home does not give.
  function pump() {
    while (!busy) {
      if (!boundFrame()) {
        forget();
        return;
      }
      if (queue.length === 0) return;
      start(queue.shift());
    }
  }

  function start(request) {
    var capability = METHODS[request.method];
    if (capability && !usable[capability]) {
      answer(request, 'error', fault(-32000, 'not_given', 'The "' + capability + '" capability is not given to this page. The artifact must declare it, the page must ask for it with artifact/initialize before it calls this method, and the answer to artifact/initialize must give it. What the host gave ends when the frame loads a different document, which must send artifact/initialize for itself.'));
      return;
    }
    var changesShared = request.scope === 'shared' && (request.method === 'storage/set' || request.method === 'storage/delete');
    // Without a signed-in person the home refuses the write, so there is nothing to ask the person.
    if (changesShared && userId) {
      var state = approval();
      if (state === 'no') {
        answer(request, 'error', fault(-32000, 'denied', 'The person did not allow this page to save shared data. Do not ask again in this visit. The "user" scope needs no approval.'));
        return;
      }
      if (state !== 'yes') {
        waiting.push(request);
        showApprovalBar();
        return;
      }
    }
    forward(request);
  }

  function forward(request) {
    busy = true;
    flight = { request: request, stop: new window.AbortController() };
    var headers = { 'Content-Type': 'application/json' };
    headers[HEADER] = '1';
    var body = { method: request.method, params: request.params };
    // The person that the approval is from. The home refuses the call if a different person is signed in now.
    if (request.method !== 'artifact/initialize') body.user = userId;
    window
      .fetch(settings.endpoint, {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal: flight.stop.signal,
        headers: headers,
        body: JSON.stringify(body)
      })
      .then(function (response) {
        if (response.status === 429) return { error: fault(-32000, 'rate_limited', 'The home got too many requests. Wait a moment, then send the request again.') };
        if (response.status === 401 || response.status === 403) return { error: fault(-32000, 'forbidden', 'The home refused the call. The person can sign in at the address of the artifact and load the page again.') };
        if (!response.ok) return null;
        return response.json();
      })
      .then(
        function (reply) {
          finish(request, reply);
        },
        function () {
          finish(request, null);
        }
      );
  }

  function finish(request, reply) {
    busy = false;
    flight = null;
    try {
      deliver(request, reply);
    } finally {
      pump();
    }
  }

  function deliver(request, reply) {
    // The frame shows a different window or document now, or is gone: the answer has nobody to go to, and what it says of
    // the page that asked says nothing of the page that is there.
    if (!current(request)) return;
    if (reply && typeof reply === 'object' && reply.error && typeof reply.error === 'object') {
      var error = {
        code: typeof reply.error.code === 'number' ? reply.error.code : -32603,
        message: String(reply.error.message || '').slice(0, 1000)
      };
      if (reply.error.data && typeof reply.error.data === 'object') error.data = reply.error.data;
      answer(request, 'error', error);
      return;
    }
    if (!reply || typeof reply !== 'object' || !has(reply, 'result')) {
      answer(request, 'error', fault(-32603, null, 'The home did not answer the call. Try again later.'));
      return;
    }
    // The answer goes first, so that a fault while the notice is made cannot keep it from the page.
    answer(request, 'result', reply.result);
    if (request.method === 'artifact/initialize') initialized(request, reply.result);
  }

  function initialized(request, result) {
    givenBy = request.number;
    var next = Object.create(null);
    for (var i = 0; i < request.names.length; i += 1) next[request.names[i]] = true;
    asked = next;
    var ok = result && typeof result === 'object';
    userId = ok && result.user && typeof result.user.id === 'string' ? result.user.id : null;
    var given = ok && result.capabilities && typeof result.capabilities === 'object' ? result.capabilities : {};
    var reasons = ok && result.reasons && typeof result.reasons === 'object' ? result.reasons : {};
    var nextUsable = Object.create(null);
    // The names come from the settings of the home, not from the page.
    for (var name in settings.declared) {
      if (!asked[name]) continue;
      var isGiven = has(given, name) && given[name] !== null && given[name] !== undefined;
      var reason = has(reasons, name) && typeof reasons[name] === 'string' ? reasons[name] : '';
      // The methods of a capability are for a page that the home gave it to.
      if (isGiven) nextUsable[name] = true;
      if (!isGiven && !noticed[name]) {
        noticed[name] = true;
        showNotice(name, reason);
      }
    }
    usable = nextUsable;
  }

  // --- What the person sees. Each node is made here and filled with text: no markup from anywhere. ---

  function area() {
    if (noticeArea && noticeArea.isConnected) return noticeArea;
    noticeArea = document.createElement('div');
    noticeArea.className = 'pa-runtime-notices';
    noticeArea.setAttribute('role', 'region');
    noticeArea.setAttribute('aria-label', 'Messages from this home about the page in the frame');
    var style = noticeArea.style;
    style.position = 'fixed';
    style.left = '12px';
    style.right = '12px';
    style.bottom = '12px';
    style.zIndex = '2147483647';
    style.display = 'grid';
    style.gap = '8px';
    style.justifyItems = 'center';
    style.pointerEvents = 'none';
    (document.body || document.documentElement).appendChild(noticeArea);
    return noticeArea;
  }

  function card(role) {
    var box = document.createElement('div');
    box.className = 'pa-runtime-notice';
    box.setAttribute('role', role);
    var style = box.style;
    style.pointerEvents = 'auto';
    style.maxWidth = '640px';
    style.padding = '10px 14px';
    style.border = '1px solid #767676';
    style.borderRadius = '8px';
    style.background = '#ffffff';
    style.color = '#111111';
    style.font = '14px/1.45 system-ui, sans-serif';
    style.boxShadow = '0 4px 16px rgba(0, 0, 0, 0.25)';
    return box;
  }

  function button(label) {
    var element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.style.margin = '8px 8px 0 0';
    element.style.font = 'inherit';
    return element;
  }

  function showNotice(name, reason) {
    var box = card('status');
    var text = document.createElement('span');
    text.textContent =
      'The page in the frame asked for "' + name + '" and did not get it. ' +
      (has(REASONS, reason) ? REASONS[reason] : 'It is not available at this time.') +
      ' The page works without it, in a reduced form. ';
    var close = button('Close');
    close.addEventListener('click', function () {
      box.remove();
    });
    box.appendChild(text);
    // The person is at the address of the artifact here, so there is no other place to send them, but for this one.
    if (reason === 'sign_in_required') {
      var link = document.createElement('a');
      link.href = settings.signIn;
      link.textContent = 'Sign in to this home';
      box.appendChild(link);
    }
    box.appendChild(document.createElement('br'));
    box.appendChild(close);
    area().appendChild(box);
  }

  function approvalKey() {
    return APPROVAL_PREFIX + settings.address + ' ' + userId;
  }

  // 'yes', 'no', or '' when the person was not asked yet. One answer for each person and each artifact.
  function approval() {
    var key = approvalKey();
    if (refused[key]) return 'no';
    if (granted[key]) return 'yes';
    try {
      if (window.localStorage.getItem(key) === 'yes') {
        granted[key] = true;
        return 'yes';
      }
    } catch (error) {
      // No storage in this browser: the answer is kept for this visit only.
    }
    return '';
  }

  function removeApprovalBar() {
    if (approvalBar) approvalBar.remove();
    approvalBar = null;
  }

  function showApprovalBar() {
    if (approvalBar && approvalBar.isConnected) return;
    var box = card('alertdialog');
    var text = document.createElement('span');
    text.textContent =
      'The page in the frame wants to save shared data. Each signed-in person who can open this artifact can read what the page saves. The page can also put the private data that it keeps for you in the shared data. Do you allow this page to save shared data?';
    var allow = button('Allow');
    var deny = button('Do not allow');
    allow.disabled = true;
    deny.disabled = true;
    window.setTimeout(function () {
      allow.disabled = false;
      deny.disabled = false;
    }, BUTTON_DELAY_MS);
    allow.addEventListener('click', function (event) {
      if (event.isTrusted) decide(true);
    });
    deny.addEventListener('click', function (event) {
      if (event.isTrusted) decide(false);
    });
    box.appendChild(text);
    box.appendChild(document.createElement('br'));
    box.appendChild(allow);
    box.appendChild(deny);
    approvalBar = box;
    area().appendChild(box);
  }

  function decide(allowed) {
    var key = approvalKey();
    var held = waiting;
    waiting = [];
    removeApprovalBar();
    if (allowed) {
      granted[key] = true;
      try {
        window.localStorage.setItem(key, 'yes');
      } catch (error) {
        // Kept for this visit only.
      }
      // The requests that waited go first, in the order the page sent them.
      queue = held.concat(queue);
      pump();
      return;
    }
    // A refusal is kept until the application page loads again, so that the page in the frame cannot ask
    // again and again, and the person can still change the answer later.
    refused[key] = true;
    for (var i = 0; i < held.length; i += 1) {
      answer(held[i], 'error', fault(-32000, 'denied', 'The person did not allow this page to save shared data. Do not ask again in this visit. The "user" scope needs no approval.'));
    }
  }

  // The frame comes into the page after this script. From then on, the host sees at once when it goes or is replaced:
  // all that it does for the page in the frame ends at that moment.
  new window.MutationObserver(function () {
    if (!artifactFrame() && bound) {
      bound = null;
      forget();
    }
  }).observe(document, { childList: true, subtree: true });
  window.addEventListener('message', onMessage);
})();
`;
