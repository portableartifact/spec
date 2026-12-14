// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The operations of a home (specification: "Operations", "Access", "Conflicts",
// "Page runtime", Home tools). Nothing here knows about HTTP or MCP: each
// method takes the caller and the arguments of a tool, and returns the tool's
// result or throws a Fail (or, for the storage tools, a RuntimeError).
//
// Each method does its checks in the sequence of the specification
// ("Operations", Errors): can the caller see the artifact, can they do this,
// does the home provide it, are the arguments correct, is the base version
// current, can each change be applied, and are the files then valid for the
// kind. The sequence decides which error a call with two faults gets.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { ENTRY_OVERHEAD, bundleLimits, dataProblem, historySize, largestBundle, readBundle, recordBytes, sha256, versionsProblem, writeBundle } from './bundle.ts';
import type { BundleFile, ReadBundle } from './bundle.ts';
import { changeProblem, isFetchFile, newFileProblem } from './changes.ts';
import type { DeckInfo } from './checks/html.ts';
import { markdownOf, ooxmlFormatOf, partsOf } from './checks/ooxml.ts';
import type { OoxmlPart } from './checks/ooxml.ts';
import { isAddress, isLoopback } from './config.ts';
import type { Config, Role, UserRole } from './config.ts';
import { Fail } from './errors.ts';
import { Examiner, OfficeTotal } from './examiner.ts';
import type { Examined, ExaminerOptions } from './examiner.ts';
import { Exports } from './exports.ts';
import { FetchError, fetchPublic } from './fetcher.ts';
import type { FetchLike, NameLookup } from './fetcher.ts';
import { checkKind, defaultEntry, entryTypeListed, isCustomKind, kindWarnings, listedAs, rendersFor, rulesKind } from './kinds.ts';
import type { CustomKind, KindChecks, KindInput, KindWarning } from './kinds.ts';
import { HTML_TYPE, MARKDOWN_TYPE, isUtf8, mediaTypeOf, tableType } from './media.ts';
import { VERSION_ID, capabilitiesProblem, characters, decodeUtf8, isPlainText, pathClash, pathProblem, sameNames } from './paths.ts';
import { RuntimeStorage, artifactStorageRead, artifactStorageWrite } from './runtime.ts';
import type { RuntimeContext } from './runtime.ts';
import { Store } from './store.ts';
import type { Agent, FileEntry, Meta, StoredVersion, VersionRecord } from './store.ts';
import { Uploads } from './uploads.ts';
import { SPEC_VERSION, SPEC_VERSIONS } from './version.ts';

/** The signed-in user a call is made for. Null means nobody signed in. */
export interface Caller {
  id: string;
  name: string;
  role: UserRole;
}

export interface HomeOptions {
  /**
   * Sends the request of an import or of a `fetch` change. For tests. Without
   * it, the connection goes to the address that was checked. Do not pass the
   * platform `fetch` here as a default: it looks the name up a second time.
   */
  fetch?: FetchLike;
  /** Finds the addresses of a host name for such a request. For tests. */
  lookup?: NameLookup;
  now?: () => Date;
  /** The limits of the threads that read the files of users. For tests. */
  examiner?: Partial<ExaminerOptions>;
}

/** What a caller may do with an artifact: `access` of a descriptor. */
interface Access {
  role: Role;
  export: boolean;
  edit_files: boolean;
  user_id?: string;
}

/** A version whose files the home has. */
type KeptVersion = StoredVersion & { files: FileEntry[] };

type Args = Record<string, unknown>;

/** Why an upload that was made with `id` is refused everywhere else: the person agreed to send a file for that artifact. */
const OTHER_ARTIFACT = 'That upload was made for a different artifact: artifact_upload got its "id". Call artifact_upload again, with the "id" of this artifact, or with no "id" for a new artifact or a bundle.';

/** Each way in which a `fetch` fails at the other end, in one sentence. */
const NOT_FETCHED = 'the home did not get the file from "url". Check the address, and "sha256" if you gave it, or send the file with artifact_upload.';

/** What a client can do when the history of an artifact is full. */
const NEW_ARTIFACT = 'The edit was not stored. To continue, make a new artifact with artifact_create from the files of the current version.';

const CONTEXT = 'CONTEXT.md';
const PAGE_SIZE = 50;
/** The most versions of an imported bundle that the warnings name one by one. */
const MAX_DROPPED = 20;
/** One request for a bundle or a file, and all the `fetch` changes of one edit together. */
const FETCH_TIMEOUT_MS = 20_000;
const EDIT_FETCH_TIMEOUT_MS = 60_000;
/** The most characters of text in one result of `artifact_render`. The client asks for the parts after them. */
const RENDER_CHARS = 200_000;

// --- Reading arguments -------------------------------------------------------

function argsObject(args: unknown): Args {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Fail('invalid_request', 'The arguments must be an object.');
  return args as Args;
}

/** Whether a call has an argument. `null` is a value, and of a type that the published input schemas do not permit. */
const has = (args: Args, key: string): boolean => args[key] !== undefined;

/**
 * The `id` of a call. Only its absence is a malformed call: any other value is
 * looked up, and one of the wrong form or type is simply not found, because
 * whether the caller can see the artifact is the first check.
 */
function givenId(args: Args): unknown {
  if (!has(args, 'id')) throw new Fail('invalid_request', '"id" is required.');
  return args.id;
}

/** A version that a call names. Each string is looked up, the empty one included. */
function versionName(args: Args, key: string): string | undefined {
  const value = args[key];
  if (value !== undefined && typeof value !== 'string') throw new Fail('invalid_request', `"${key}" must be a string.`);
  return value;
}

function text(args: Args, key: string, required: true): string;
function text(args: Args, key: string, required?: false): string | undefined;
function text(args: Args, key: string, required = false): string | undefined {
  if (!has(args, key)) {
    if (required) throw new Fail('invalid_request', `"${key}" is required.`);
    return undefined;
  }
  const value = args[key];
  if (typeof value !== 'string' || value.length === 0) throw new Fail('invalid_request', `"${key}" must be a non-empty string.`);
  return value;
}

/** A title or a message: one line of 1 to 200 characters, with a minimum of one that is not white space. */
function oneLine(value: string, key: string): string {
  if (value.trim() === '') throw new Fail('invalid_request', `"${key}" has only white space. Write some text in it.`);
  if (characters(value) > 200) throw new Fail('invalid_request', `"${key}" must be at most 200 characters.`);
  if (!isPlainText(value)) throw new Fail('invalid_request', `"${key}" must be one line, without control characters or characters that change the direction of text.`);
  return value;
}

function wholeNumber(args: Args, key: string, min: number): number | undefined {
  if (!has(args, key)) return undefined;
  const value = args[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min) throw new Fail('invalid_request', `"${key}" must be a whole number of at least ${min}.`);
  return value;
}

function readEntry(args: Args): string | undefined {
  if (!has(args, 'entry')) return undefined;
  const problem = pathProblem(args.entry);
  if (problem) throw new Fail('invalid_request', `"entry" must be the path of a file of the artifact, but it ${problem}.`);
  return args.entry as string;
}

/** The form of the list only. How long it can be is a limit, which is looked at later. */
function readCapabilities(args: Args): string[] | undefined {
  if (!has(args, 'capabilities')) return undefined;
  const problem = capabilitiesProblem(args.capabilities);
  if (problem) throw new Fail('invalid_request', `"capabilities" ${problem}.`);
  return args.capabilities as string[];
}

function readAgent(args: Args): Agent | undefined {
  if (!has(args, 'agent')) return undefined;
  const raw = args.agent;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Fail('invalid_request', '"agent" must be an object.');
  const a = raw as Args;
  const field = (key: string, required: boolean): string | undefined => {
    if (!has(a, key)) {
      if (required) throw new Fail('invalid_request', `"agent.${key}" is required when "agent" is given.`);
      return undefined;
    }
    const value = a[key];
    if (typeof value !== 'string' || value === '' || characters(value) > 100 || !isPlainText(value)) {
      throw new Fail('invalid_request', `"agent.${key}" must be one line of 1 to 100 characters.`);
    }
    return value;
  };
  const provider = field('provider', true)!;
  const client = field('client', true)!;
  const model = field('model', false);
  // The label is only what the client says about itself. This home has no way
  // to establish a client's identity, so it is never marked verified.
  return { provider, client, ...(model ? { model } : {}), verified: false };
}

/** How one change, or one file of a create, is refused when its form is correct and the home cannot apply it. */
const refuser =
  (index: number) =>
  (message: string): never => {
    throw new Fail('invalid_edit', `Change ${index}: ${message}`, { change_index: index });
  };

/**
 * Whether a home never fetches from an address: it is not `https` (a text that
 * is no address included), it has a user name or a password, it has a port
 * other than 443, or its host is not in the list.
 *
 * `development` holds the origins on this computer that a home on this
 * computer also takes, with plain http and any port.
 */
function unlistedFetch(url: string, hosts: readonly string[], development: readonly string[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return true;
  }
  if (target.username !== '' || target.password !== '') return true;
  if (development.includes(target.origin)) return false;
  // `port` is empty for 443, because that is the port of https when an address names none.
  return target.protocol !== 'https:' || target.port !== '' || !hosts.includes(target.hostname);
}

/**
 * The text of a file as Markdown: as it is, or in a code block whose fence no
 * line of the text can close. A byte-order mark is not content, and the caller
 * took it off.
 */
function asMarkdown(type: string, content: string): string {
  if (type === MARKDOWN_TYPE) return content;
  let longest = 2;
  for (const run of content.matchAll(/`{3,}/g)) longest = Math.max(longest, run[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${content}${content.endsWith('\n') ? '' : '\n'}${fence}\n`;
}

/** Above this length, a search with `indexOf` can cost the length of the text for each few characters of the pattern. */
const SHORT_PATTERN = 256;

/**
 * Where `pattern` starts in `text`, and whether it starts at a second place
 * also, one that overlaps the first included. The time follows the two
 * lengths, whatever the texts are: a file of one repeated character and a long
 * part of it must not stop the home.
 */
export function findOnce(text: string, pattern: string): { at: number; again: boolean } {
  if (pattern.length <= SHORT_PATTERN) {
    const at = text.indexOf(pattern);
    return { at, again: at !== -1 && text.indexOf(pattern, at + 1) !== -1 };
  }
  // Knuth, Morris and Pratt: `back[i]` is how much of the pattern still fits when the characters up to `i` did.
  const back = new Int32Array(pattern.length);
  for (let i = 1, fits = 0; i < pattern.length; i += 1) {
    const code = pattern.charCodeAt(i);
    while (fits > 0 && pattern.charCodeAt(fits) !== code) fits = back[fits - 1]!;
    if (pattern.charCodeAt(fits) === code) fits += 1;
    back[i] = fits;
  }
  let at = -1;
  for (let i = 0, fits = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    while (fits > 0 && pattern.charCodeAt(fits) !== code) fits = back[fits - 1]!;
    if (pattern.charCodeAt(fits) === code) fits += 1;
    if (fits < pattern.length) continue;
    if (at !== -1) return { at, again: true };
    at = i - pattern.length + 1;
    fits = back[fits - 1]!;
  }
  return { at, again: false };
}

/** How long one edit works before the home answers other requests. */
const TURN_MS = 40;

// --- The working copy of a version's files while an edit is applied ----------

interface Working {
  /** The user who makes the edit: only their uploads can be used. */
  owner: string;
  /** Null for an artifact that is being created. */
  slug: string | null;
  files: Map<string, FileEntry>;
  /** Contents written by this edit that a file of the working copy has, by hash. */
  fresh: Map<string, Uint8Array>;
  /** The entry file now, and the one the call asks for, if it does. */
  entry: string;
  wantedEntry: string | undefined;
  /** The last change that wrote each path, so that a fault of two paths together can name one. */
  writtenBy: Map<string, number>;
  /** Uploads that this edit uses, with the change that uses each. */
  uploads: Map<string, number>;
  /** The upload that each path has its bytes from, while no later change wrote over the file or deleted it. */
  uploadAt: Map<string, string>;
  /** Bytes that this edit got with `fetch`, and the time at which it stops waiting for more. */
  fetched: number;
  deadline: number;
  restoredFrom: string | undefined;
}

/** The input of the validity checks, with the hash of each file: the examiner keeps its answers by hash. */
type CheckedInput = KindInput & { hash(path: string): string };

/** One page of the history of an artifact, for a person. */
export interface HistoryPage {
  current: string;
  /** Newest first. */
  items: { record: VersionRecord; first: boolean; imported: boolean }[];
  /** Whether this page starts with the current version, and whether there are older records after it. */
  newest: boolean;
  older: boolean;
}

export class Home {
  readonly config: Config;
  readonly store: Store;
  readonly uploads: Uploads;
  readonly exports: Exports;
  /** The data of the page runtime, and the source of `access.user_id`. */
  readonly runtime: RuntimeStorage;
  /** The threads that read the files of users. */
  private readonly examiner: Examiner;
  /** The largest bundle the home takes, from a link or from an upload. */
  private readonly maxBundleBytes: number;
  private readonly key = randomBytes(32);
  private readonly options: HomeOptions;
  private readonly now: () => Date;

  constructor(config: Config, options: HomeOptions = {}) {
    this.config = config;
    this.options = options;
    this.now = options.now ?? (() => new Date());
    // First: it refuses a data folder that a different version of the home wrote.
    this.store = new Store(config.data_dir);
    this.examiner = new Examiner({ maxUnpackedBytes: config.limits.max_artifact_bytes, maxEntries: config.limits.max_office_entries }, options.examiner);
    this.maxBundleBytes = largestBundle(config.limits);
    this.uploads = new Uploads({
      dir: join(config.data_dir, 'uploads'),
      // An upload can hold a file or a bundle, and nobody knows which until a call uses it.
      maxBytes: this.maxBundleBytes,
      maxPendingBytes: this.maxBundleBytes * 2,
      // One create can need an upload for each of its files.
      maxPending: config.limits.max_files + 20,
      lifetimeSeconds: config.link_seconds,
      now: this.now,
    });
    this.exports = new Exports({
      dir: join(config.data_dir, 'exports'),
      maxBytesOfOne: this.maxBundleBytes * 2,
      maxBytesOfAll: this.maxBundleBytes * 8,
      lifetimeSeconds: config.link_seconds,
      now: this.now,
    });
    this.runtime = new RuntimeStorage(join(config.data_dir, 'runtime'));
  }

  /** Removes what waits only for the next call, and stops the threads. For the end of a run. */
  close(): void {
    this.examiner.close();
    this.uploads.clear();
    this.exports.clear();
  }

  /** Removes the uploads and the exports whose time ended, also when nobody asks for a new one, and what a process that stopped left. */
  sweep(): void {
    this.store.sweep();
    this.uploads.sweep();
    this.exports.sweep();
  }

  // --- Addresses ---

  get mcpUrl(): string {
    return `${this.config.public_url}/mcp`;
  }

  idFor(slug: string): string {
    return `${this.config.public_url}/a/${slug}`;
  }

  /** The address component of an `id`, or null if the `id` is not one of this home's. */
  slugOf(id: unknown): string | null {
    if (typeof id !== 'string') return null;
    const prefix = `${this.config.public_url}/a/`;
    if (!id.startsWith(prefix)) return null;
    const slug = id.slice(prefix.length);
    return /^[a-z0-9]{8,40}$/.test(slug) ? slug : null;
  }

  /** The home metadata served at /.well-known/portable-artifact. */
  metadata(): Record<string, unknown> {
    const { config } = this;
    return {
      spec_versions: [...SPEC_VERSIONS],
      name: config.name,
      mcp: this.mcpUrl,
      artifacts: this.idFor(''),
      kinds: config.kinds,
      limits: { ...config.limits },
      ...(config.fetch_hosts.length > 0 ? { fetch_hosts: config.fetch_hosts } : {}),
      files_origin: config.content_url,
    };
  }

  // --- Access ---

  /** The role a caller has on an artifact, or null if they may not see it. */
  roleOn(caller: Caller | null, meta: Meta): Role | null {
    return this.givenRole(caller, meta) ?? (this.config.dev_auth.anonymous_read ? 'viewer' : null);
  }

  /** The role that a person was given, or null for a visitor and for a person who has none. */
  private givenRole(caller: Caller | null, meta: Meta): Role | null {
    if (!caller) return null;
    if (meta.created_by === caller.id) return 'owner';
    return caller.role === 'none' ? null : caller.role;
  }

  private mayExport(caller: Caller | null, role: Role): boolean {
    if (role !== 'viewer') return true;
    return caller !== null && caller.role !== 'none' && this.config.dev_auth.viewers_may_export;
  }

  private customKind(kind: string): CustomKind | undefined {
    return Object.hasOwn(this.config.custom_kinds, kind) ? this.config.custom_kinds[kind] : undefined;
  }

  /**
   * Whether the home takes file changes for an artifact. It does not when the
   * operator says so for a custom kind, and when the home no longer lists the
   * kind: then it cannot check what an edit makes.
   */
  private takesFiles(meta: Meta): boolean {
    return listedAs(this.config.kinds, meta.kind, meta.base) !== null && this.customKind(meta.kind)?.edit_files !== false;
  }

  private accessOf(caller: Caller | null, meta: Meta, role: Role): Access {
    return {
      role,
      export: this.mayExport(caller, role),
      edit_files: this.takesFiles(meta),
      ...(caller ? { user_id: this.runtime.userId(meta.slug, caller.id) } : {}),
    };
  }

  /**
   * Finds an artifact for a caller. An artifact that does not exist and one the
   * caller may not see give the same error.
   */
  private open(caller: Caller | null, id: unknown): { meta: Meta; role: Role } {
    const slug = this.slugOf(id);
    const meta = slug ? this.store.meta(slug) : null;
    const role = meta ? this.roleOn(caller, meta) : null;
    if (!meta || !role) throw new Fail('not_found', 'There is no such artifact, or you may not see it.');
    return { meta, role };
  }

  private pick(slug: string, wanted: unknown): KeptVersion {
    const version = wanted === undefined ? this.store.latest(slug) : typeof wanted === 'string' ? this.store.find(slug, wanted) : null;
    if (!version) throw new Fail('not_found', `There is no version "${typeof wanted === 'string' && VERSION_ID.test(wanted) ? wanted : 'of that name'}" of this artifact.`);
    if (!version.files) throw new Fail('not_found', `The files of version "${version.record.version}" were not kept when this artifact was imported.`);
    return version as KeptVersion;
  }

  /** The descriptor of a version. With no `access` it is the manifest of a bundle, which has no `renders` either. */
  private descriptor(meta: Meta, version: KeptVersion, access: Access | null): Record<string, unknown> {
    const renders = access ? this.rendersOf(meta, version) : [];
    return {
      spec: SPEC_VERSION,
      id: this.idFor(meta.slug),
      title: version.title,
      kind: meta.kind,
      ...(meta.base !== undefined ? { base: meta.base } : {}),
      version: version.record.version,
      updated: version.record.created,
      home: { name: this.config.name, mcp: this.mcpUrl },
      entry: version.entry,
      files: version.files.map(f => ({ path: f.path, type: f.type, size: f.size, sha256: f.sha256 })),
      ...(version.files.some(f => f.path === CONTEXT) ? { context: CONTEXT } : {}),
      ...(version.capabilities.length > 0 ? { capabilities: version.capabilities } : {}),
      ...(renders.length > 0 ? { renders } : {}),
      ...(access ? { access } : {}),
      ...(meta.origin ? { origin: meta.origin } : {}),
    };
  }

  private entryFile(version: KeptVersion): FileEntry | undefined {
    return version.files.find(f => f.path === version.entry);
  }

  private rendersOf(meta: Meta, version: KeptVersion): string[] {
    const entry = this.entryFile(version);
    if (!entry) return [];
    const renders = rendersFor(meta.kind, entry.type, meta.base);
    // The type of a file follows from its name. Text for a model is made from each entry that is not an Office file only when its bytes are text.
    return renders.length > 0 && !ooxmlFormatOf(entry.type) && !isUtf8(this.store.readBlob(meta.slug, entry.sha256)) ? [] : renders;
  }

  // --- Short-lived download links ---

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('hex');
  }

  /** `name` is in the signature: the home takes the media type of a file from it. */
  private link(kind: 'f' | 'x', parts: string[], name: string): { url: string; expires: string } {
    const exp = Math.floor(this.now().getTime() / 1000) + this.config.link_seconds;
    const sig = this.sign([kind, ...parts, name, exp].join(':'));
    return {
      url: `${this.config.content_url}/${kind}/${parts.join('/')}/${encodeURIComponent(name)}?exp=${exp}&sig=${sig}`,
      expires: new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
  }

  /** Checks the signature and expiry of a download link. The last of `parts` is the name. */
  checkLink(kind: 'f' | 'x', parts: string[], exp: string | null, sig: string | null): boolean {
    if (!exp || !sig || !/^\d+$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) return false;
    if (Number(exp) * 1000 < this.now().getTime()) return false;
    const expected = this.sign([kind, ...parts, exp].join(':'));
    return timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'));
  }

  // --- Times and identifiers ---

  /** The time of a new version: now, to the second, and never before the version it follows. */
  private stamp(previous?: string): string {
    const now = this.now().toISOString().replace(/\.\d{3}Z$/, 'Z');
    return previous && Date.parse(previous) > Date.parse(now) ? previous : now;
  }

  // --- Applying changes ---

  private bytesOf(work: Working, file: FileEntry): Uint8Array {
    return work.fresh.get(file.sha256) ?? this.store.readBlob(work.slug!, file.sha256);
  }

  /** Forgets the contents that no file of the working copy has any more, so that a long edit does not hold each step in memory. */
  private release(work: Working, hash: string | undefined): void {
    if (hash === undefined || !work.fresh.has(hash)) return;
    for (const file of work.files.values()) if (file.sha256 === hash) return;
    work.fresh.delete(hash);
  }

  private fileLimit(path: string, size: number, index: number): void {
    const max = this.config.limits.max_file_bytes;
    if (size > max) throw new Fail('too_large', `"${path}" is ${size} bytes. The limit for one file is ${max} ("max_file_bytes").`, { change_index: index });
  }

  private put(work: Working, path: string, bytes: Uint8Array, index: number): void {
    this.fileLimit(path, bytes.length, index);
    const before = work.files.get(path)?.sha256;
    const hash = sha256(bytes);
    work.fresh.set(hash, bytes);
    work.files.set(path, { path, type: mediaTypeOf(path, bytes), size: bytes.length, sha256: hash });
    work.writtenBy.set(path, index);
    work.uploadAt.delete(path);
    this.release(work, before);
  }

  /** Puts an upload of the caller at a path, for one `write` or one file of a create. */
  private putUpload(work: Working, path: string, upload: unknown, index: number): void {
    const refuse = refuser(index);
    const found = this.uploads.peek(work.owner, upload);
    if (!found.ok) return refuse(found.message);
    if (found.artifact !== null && (work.slug === null || found.artifact !== this.idFor(work.slug))) refuse(OTHER_ARTIFACT);
    if (work.uploads.has(found.upload)) refuse('an earlier change of this edit uses the same upload. An upload works one time.');
    this.fileLimit(path, found.size, index);
    work.uploads.set(found.upload, index);
    this.put(work, path, found.bytes(), index);
    work.uploadAt.set(path, found.upload);
  }

  /**
   * Gets the bytes of a `fetch` change. Except for a file that is too large,
   * each failure has one message, also a hash that is different: the caller
   * must not learn what answers on the network of the home.
   */
  private async fetchedBytes(work: Working, c: Args, index: number): Promise<Uint8Array> {
    const { limits, fetch_hosts } = this.config;
    const refuse = refuser(index);
    // An edit can fetch a file and then replace it. This bounds what one call can make the home receive.
    const left = limits.max_artifact_bytes * 2 - work.fetched;
    const tooLarge = (): never => {
      if (left >= limits.max_file_bytes) throw new Fail('too_large', `The file at the address in change ${index} is larger than ${limits.max_file_bytes} bytes, the limit for one file ("max_file_bytes").`, { change_index: index });
      throw new Fail('too_large', `The files that this edit fetches are larger than this home permits. An artifact has at most ${limits.max_artifact_bytes} bytes ("max_artifact_bytes").`, { change_index: index });
    };
    if (left <= 0) tooLarge();
    let bytes: Uint8Array;
    try {
      ({ bytes } = await fetchPublic(c.url as string, {
        hosts: fetch_hosts,
        allowedOrigins: this.developmentOrigins(),
        maxBytes: Math.min(limits.max_file_bytes, left),
        timeoutMs: Math.max(1, Math.min(FETCH_TIMEOUT_MS, work.deadline - Date.now())),
        fetch: this.options.fetch,
        lookup: this.options.lookup,
      }));
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      if (error.code === 'too_large') return tooLarge();
      return refuse(NOT_FETCHED);
    }
    work.fetched += bytes.length;
    if (has(c, 'sha256') && sha256(bytes) !== c.sha256) refuse(NOT_FETCHED);
    return bytes;
  }

  /**
   * The origins on this computer that a `fetch` can use, so that a person can
   * try the change with a home and a file server on one computer. None for a
   * home that other people can reach.
   */
  private developmentOrigins(): string[] {
    const { public_url, fetch_hosts, import_allowed_origins } = this.config;
    if (!isLoopback(public_url)) return [];
    return import_allowed_origins.filter(origin => isLoopback(origin) && fetch_hosts.includes(new URL(origin).hostname));
  }

  private hostRefusal(index: number): Fail {
    const { fetch_hosts } = this.config;
    return new Fail(
      'unsupported',
      fetch_hosts.length === 0
        ? 'This home does not provide the "fetch" change. Send the bytes of the file with artifact_upload.'
        : `This home fetches files only from an https address with no user name and no port, at one of these hosts: ${fetch_hosts.join(', ')}. Send the bytes of the file with artifact_upload.`,
      { change_index: index },
    );
  }

  /** The part of the checks that comes before the arguments: is there a `fetch` that this home does not provide? */
  private refuseUnlistedFetch(changes: unknown, isFetch: (change: Args) => boolean): void {
    if (!Array.isArray(changes)) return;
    const { fetch_hosts } = this.config;
    for (const [index, change] of changes.entries()) {
      if (typeof change !== 'object' || change === null || !isFetch(change as Args)) continue;
      const { url } = change as Args;
      // A `fetch` with no `url`, or with one that is not a string, does not agree with the schema. That is found later.
      if (fetch_hosts.length === 0 || (typeof url === 'string' && unlistedFetch(url, fetch_hosts, this.developmentOrigins()))) throw this.hostRefusal(index);
    }
  }

  private inlineBytes(c: Args, path: string, index: number): Uint8Array {
    const refuse = refuser(index);
    const encoding = c.encoding ?? 'utf8';
    const content = c.content as string;
    const max = this.config.limits.max_inline_bytes;
    // The size is known before the content is decoded: four characters of base64 are three bytes.
    const size = encoding === 'base64' ? Math.floor((content.length * 3) / 4) - (content.endsWith('==') ? 2 : content.endsWith('=') ? 1 : 0) : Buffer.byteLength(content, 'utf8');
    this.fileLimit(path, size, index);
    if (size > max) {
      throw new Fail('too_large', `The content of "${path}" is ${size} bytes. This home takes at most ${max} bytes in a call ("max_inline_bytes"). Send the file with artifact_upload and give its "upload" in the change.`, { change_index: index });
    }
    if (encoding === 'base64') {
      // The decoder of the platform skips what is not base64, so the text is checked first.
      const padding = /={0,2}$/.exec(content.slice(-2))![0].length;
      if (content.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(content.slice(0, content.length - padding))) refuse('"content" is not valid base64.');
      return Buffer.from(content, 'base64');
    }
    if (!content.isWellFormed()) refuse('"content" is not valid Unicode.');
    return Buffer.from(content, 'utf8');
  }

  /** Applies one change, whose form was checked, to the working copy, or throws `invalid_edit` with its index. */
  private async apply(work: Working, c: Args, index: number): Promise<void> {
    const refuse = refuser(index);
    const { op } = c;
    if (op === 'restore') {
      const source = this.pick(work.slug!, c.version);
      work.files = new Map(source.files.map(f => [f.path, f] as const));
      work.entry = source.entry;
      work.restoredFrom = source.record.version;
      return;
    }
    const problem = pathProblem(c.path);
    if (problem) refuse(`the path ${problem}.`);
    const path = c.path as string;

    if (op === 'write') {
      if (has(c, 'upload')) return this.putUpload(work, path, c.upload, index);
      return this.put(work, path, this.inlineBytes(c, path, index), index);
    }
    if (op === 'fetch') return this.put(work, path, await this.fetchedBytes(work, c, index), index);

    const existing = work.files.get(path);
    if (!existing) return refuse(`there is no file "${path}".`);

    if (op === 'delete') {
      if (this.staysEntry(work, path)) refuse('the entry file cannot be deleted. To use a different entry, set "entry" in the same edit.');
      work.files.delete(path);
      work.uploadAt.delete(path);
      this.release(work, existing.sha256);
      return;
    }

    if (op === 'move') {
      const toProblem = pathProblem(c.to);
      if (toProblem) refuse(`the path in "to" ${toProblem}.`);
      const to = c.to as string;
      if (to === path) refuse('"to" is the same path as "path".');
      if (this.staysEntry(work, path)) refuse('the entry file cannot be moved when the entry stays the same. Set "entry" in the same edit, for example to the path in "to".');
      if (work.files.has(to)) refuse(`there is a file "${to}" already.`);
      // The type can follow from the bytes, but only for an ending that is not in the table.
      const type = tableType(to) ?? mediaTypeOf(to, this.bytesOf(work, existing));
      if (type !== existing.type) refuse(`"${to}" would have the media type ${type}, but "${path}" has ${existing.type}. A "move" does not change the type of a file.`);
      work.files.delete(path);
      work.files.set(to, { ...existing, path: to });
      work.writtenBy.set(to, index);
      const upload = work.uploadAt.get(path);
      if (upload !== undefined) work.uploadAt.set(to, upload);
      work.uploadAt.delete(path);
      return;
    }

    // replace
    const oldText = c.old_text as string;
    const newText = c.new_text as string;
    if (!oldText.isWellFormed() || !newText.isWellFormed()) refuse('"old_text" and "new_text" must be valid Unicode.');
    const current = decodeUtf8(this.bytesOf(work, existing));
    if (current === null) return refuse(`"${path}" is not a text file, so text in it cannot be replaced.`);
    const { at, again } = findOnce(current, oldText);
    if (at === -1) refuse(`"old_text" does not occur in "${path}". Read the file again and copy the text exactly.`);
    if (again) refuse(`"old_text" occurs more than one time in "${path}". It must occur exactly once: include more of the surrounding text.`);
    this.put(work, path, Buffer.from(current.slice(0, at) + newText + current.slice(at + oldText.length), 'utf8'), index);
  }

  /** Whether a path is the entry file, and the edit sets no different entry: then the file cannot go away. */
  private staysEntry(work: Working, path: string): boolean {
    return path === work.entry && (work.wantedEntry === undefined || work.wantedEntry === work.entry);
  }

  private async applyAll(work: Working, changes: readonly Args[]): Promise<void> {
    const max = this.config.limits.max_changes;
    if (changes.length > max) throw new Fail('too_large', `The call has ${changes.length} changes. The limit is ${max} ("max_changes").`);
    let turn = performance.now();
    for (const [index, change] of changes.entries()) {
      await this.apply(work, change, index);
      // Two thousand changes to a large file take long. Nothing is stored until `commit`, which looks at the base version again.
      if (performance.now() - turn < TURN_MS) continue;
      await new Promise(resolve => setImmediate(resolve));
      turn = performance.now();
    }
    this.checkTogether(work);
  }

  /** The rules about the files together. They apply to the result, so a change in the middle of an edit can break them for a moment. */
  private checkTogether(work: Working): void {
    const { limits } = this.config;
    if (work.files.size > limits.max_files) throw new Fail('too_large', `The artifact would have ${work.files.size} files. The limit is ${limits.max_files} ("max_files").`);
    const clash = pathClash(work.files.keys());
    if (clash) {
      const index = Math.max(work.writtenBy.get(clash[0]) ?? -1, work.writtenBy.get(clash[1]) ?? -1);
      throw new Fail('invalid_edit', `"${clash[0]}" cannot exist beside "${clash[1]}": the two differ only by case, or one would be both a file and a folder.`, index >= 0 ? { change_index: index } : {});
    }
    let total = 0;
    for (const file of work.files.values()) total += file.size;
    if (total > limits.max_artifact_bytes) throw new Fail('too_large', `The artifact would be ${total} bytes. The limit is ${limits.max_artifact_bytes} ("max_artifact_bytes").`);
  }

  private newWorking(owner: string, entry: string, wantedEntry: string | undefined, from?: { slug: string; files: FileEntry[] }): Working {
    return {
      owner,
      slug: from?.slug ?? null,
      files: new Map((from?.files ?? []).map(f => [f.path, f] as const)),
      fresh: new Map(),
      entry,
      wantedEntry,
      writtenBy: new Map(),
      uploads: new Map(),
      uploadAt: new Map(),
      fetched: 0,
      deadline: Date.now() + EDIT_FETCH_TIMEOUT_MS,
      restoredFrom: undefined,
    };
  }

  /**
   * The uploads that are a file of the result. A later change of the same edit can write over the others or delete
   * them. The hash of a file does not tell this: a different file of the artifact can have the same bytes.
   */
  private storedUploads(work: Working): [upload: string, index: number][] {
    const stored = new Set(work.uploadAt.values());
    return [...work.uploads].filter(([upload]) => stored.has(upload));
  }

  /**
   * The uploads of an edit, looked at again just before the version is stored.
   * A `fetch`, and an edit that takes long, let other calls run in between, and
   * one of them can have used an upload that works one time. After this, nothing waits until `spend`.
   */
  private holdUploads(work: Working): void {
    for (const [upload, index] of this.storedUploads(work)) {
      const found = this.uploads.peek(work.owner, upload);
      if (!found.ok) throw new Fail('invalid_edit', `Change ${index}: ${found.message}`, { change_index: index });
    }
  }

  /** Uses up the uploads that the new version stores, and no other. */
  private spend(work: Working): void {
    for (const [upload] of this.storedUploads(work)) this.uploads.consume(work.owner, upload);
  }

  // --- Kinds ---

  private kindInput(kind: string, base: string | undefined, entry: string, files: Iterable<FileEntry>, bytes: (file: FileEntry) => Uint8Array): CheckedInput {
    const { limits, kinds } = this.config;
    const byPath = new Map([...files].map(f => [f.path, f] as const));
    return {
      kind,
      ...(base !== undefined ? { base } : {}),
      entry,
      files: {
        paths: () => [...byPath.keys()],
        type: path => byPath.get(path)?.type ?? null,
        bytes: path => {
          const file = byPath.get(path);
          return file ? bytes(file) : null;
        },
      },
      kinds,
      limits: { maxUnpackedBytes: limits.max_artifact_bytes, maxEntries: limits.max_office_entries },
      hash: path => byPath.get(path)!.sha256,
    };
  }

  /**
   * The checks that can take long, in the threads of the examiner. `total`
   * counts the Office files of the call. Other calls run while a check waits
   * for its thread, so what the store said before it must be asked again after it.
   */
  private checksFor(caller: Caller, total: OfficeTotal, input: CheckedInput): Partial<KindChecks> {
    const { examiner } = this;
    const user = `user:${caller.id}`;
    // Two questions about one document, and one task.
    let scan: ReturnType<Examiner['references']> | undefined;
    const references = (html: string) => (scan ??= examiner.references(user, html, input.entry, input.files.paths()));
    return {
      checkDeck: (html, path) => examiner.checkDeck(user, input.hash(path), html),
      checkSvg: (bytes, path) => examiner.checkSvg(user, { sha256: input.hash(path), bytes: () => bytes }),
      checkOoxml: async (format, bytes, _limits, path) => {
        const sha256 = input.hash(path);
        const examined = await examiner.checkOffice(user, format, { sha256, bytes: () => bytes });
        total.add(format, sha256, examined);
        return examined.problem;
      },
      outsideReferences: async html => (await references(html)).outside,
      missingReferences: async html => (await references(html)).missing,
    };
  }

  /** The limit on the capability names. Like each limit, it comes after the form of the arguments and the base version. */
  private capabilityLimit(names: readonly string[] | undefined): void {
    const { max_capabilities: max } = this.config.limits;
    if (names && names.length > max) throw new Fail('too_large', `"capabilities" has ${names.length} names. The limit is ${max} ("max_capabilities").`);
  }

  /**
   * The limits on the history, which each bundle of an artifact has in full. An
   * artifact that went above one could not leave this home, also not for this
   * home itself. So the call that would do this is refused, and nothing is
   * stored. Fills `history_bytes` of the new versions, which follow `before`.
   */
  private fitsBundle(meta: Meta, before: StoredVersion | null, added: StoredVersion[]): void {
    let sum = before === null ? 0 : (before.history_bytes ?? this.store.versions(meta.slug).reduce((of, v) => of + recordBytes(v.record), 0));
    for (const version of added) version.history_bytes = sum += recordBytes(version.record);
    const last = added.at(-1) as KeptVersion;
    const problem =
      dataProblem('history.json', historySize(this.idFor(meta.slug), sum), this.config.limits) ??
      dataProblem('manifest.json', Buffer.byteLength(JSON.stringify(this.descriptor(meta, last, null), null, 2)) + 1, this.config.limits);
    if (problem) throw new Fail('too_large', `${problem} ${before === null ? 'The artifact was not stored.' : NEW_ARTIFACT}`);
  }

  /** Applies the validity checks to the files as they will be stored, and gives the warnings. */
  private async checkValid(code: 'invalid_edit' | 'invalid_request', caller: Caller, input: CheckedInput, total = new OfficeTotal(this.config.limits)): Promise<{ warnings?: KindWarning[] }> {
    const checks = this.checksFor(caller, total, input);
    const failure = await checkKind(input, checks);
    if (failure) throw new Fail(code, failure.message, { rule: failure.rule });
    const warnings = await kindWarnings(input, checks);
    return warnings.length > 0 ? { warnings } : {};
  }

  /**
   * Refuses a kind or a format that the home does not list. `type` is null
   * when only the bytes can tell it, and undefined when the call names no
   * entry that could have one.
   */
  private refuseUnlisted(kind: string, base: string | undefined, type: string | null | undefined, hint = ''): void {
    const { kinds } = this.config;
    const key = listedAs(kinds, kind, base);
    if (key === null) {
      const name = isPlainText(kind) ? kind.slice(0, 100) : 'in the call';
      const why = isCustomKind(kind) && base === undefined ? ' The kind is a custom kind, and the artifact has no "base" by which this home could take it.' : '';
      throw new Fail('unsupported', `This home does not list the kind "${name}".${why} It lists: ${Object.keys(kinds).join(', ')}.`);
    }
    if (type === undefined) return;
    // With an ending that is not in the table, the type is one of two, and the bytes decide.
    const types = type === null ? ['text/plain', 'application/octet-stream'] : [type];
    if (!types.some(t => entryTypeListed(kinds, key, t))) {
      throw new Fail('unsupported', `This home does not take an entry of the type ${types[0]} for the kind "${key}". It takes: ${kinds[key]!.join(', ')}. The type comes from the name of the entry file${hint}.`);
    }
  }

  /** Lists files in a stable order: the entry first, then by path. */
  private ordered(files: Iterable<FileEntry>, entry: string): FileEntry[] {
    return [...files].sort((a, b) => (a.path === entry ? -1 : b.path === entry ? 1 : a.path < b.path ? -1 : 1));
  }

  // --- Tools ---

  describe(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta, role } = this.open(caller, givenId(args));
    const version = this.pick(meta.slug, versionName(args, 'version'));
    return this.descriptor(meta, version, this.accessOf(caller, meta, role));
  }

  read(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta, role } = this.open(caller, givenId(args));
    const wantedVersion = versionName(args, 'version');
    const { max_read_file_bytes: largest, max_read_bytes: together } = this.config.limits;
    // The client can ask for a smaller size than the one of this home, and not for a larger one.
    const inline = Math.min(wholeNumber(args, 'max_inline_bytes', 0) ?? Infinity, largest);
    if (has(args, 'paths') && (!Array.isArray(args.paths) || args.paths.some(p => typeof p !== 'string'))) throw new Fail('invalid_request', '"paths" must be an array of strings.');
    const version = this.pick(meta.slug, wantedVersion);
    let wanted = version.files;
    if (has(args, 'paths')) {
      const byPath = new Map(version.files.map(f => [f.path, f] as const));
      wanted = [...new Set(args.paths as string[])].map(path => {
        const file = byPath.get(path);
        if (!file) throw new Fail('not_found', `Version "${version.record.version}" has no file ${isPlainText(path) ? `"${path.slice(0, 255)}"` : 'with one of the paths in the call'}.`);
        return file;
      });
    }
    let left = together;
    const contents = wanted.map(file => {
      // A file is text when its bytes are valid UTF-8, whatever its media type.
      const asText = file.size > Math.min(inline, left) ? null : decodeUtf8(this.store.readBlob(meta.slug, file.sha256));
      // Counted as JSON, because one character such as a quotation mark or a control character can become six there. A
      // text that does not fit comes as a link, and a smaller one after it can still fit.
      const size = asText === null ? 0 : Buffer.byteLength(JSON.stringify(asText));
      if (asText !== null && size <= left) {
        left -= size;
        return { path: file.path, text: asText };
      }
      const name = file.path.slice(file.path.lastIndexOf('/') + 1);
      return { path: file.path, ...this.link('f', [meta.slug, file.sha256], name) };
    });
    return { ...this.descriptor(meta, version, this.accessOf(caller, meta, role)), contents };
  }

  async edit(caller: Caller | null, rawArgs: unknown): Promise<Record<string, unknown>> {
    const args = argsObject(rawArgs);
    const { meta, role } = this.open(caller, givenId(args));
    if (!caller || role === 'viewer') throw new Fail('forbidden', 'You can view this artifact but may not edit it.');
    if (has(args, 'title') && role !== 'owner' && this.config.title_role === 'owner') {
      throw new Fail('forbidden', 'At this home only the owner of an artifact can change its title. Send the edit again without "title".');
    }

    if (has(args, 'changes') && !this.takesFiles(meta)) {
      throw new Fail('unsupported', 'This home does not take file changes for this artifact ("access.edit_files" is false). An edit of the title or of the capabilities is possible.');
    }
    this.refuseUnlistedFetch(args.changes, c => c.op === 'fetch');

    const base = versionName(args, 'base_version');
    if (base === undefined) throw new Fail('invalid_request', '"base_version" is required.');
    const message = oneLine(text(args, 'message', true), 'message');
    const agent = readAgent(args);
    const title = has(args, 'title') ? oneLine(text(args, 'title', true), 'title') : undefined;
    const entry = readEntry(args);
    const capabilities = readCapabilities(args);
    const { changes } = args;
    if (changes !== undefined && (!Array.isArray(changes) || changes.length === 0)) throw new Fail('invalid_request', '"changes" must hold at least one change.');
    if (changes === undefined && title === undefined && entry === undefined && capabilities === undefined) {
      throw new Fail('invalid_request', 'An edit needs at least one of "changes", "title", "entry" and "capabilities".');
    }
    for (const [index, change] of (changes ?? []).entries()) {
      const problem = changeProblem(change);
      if (problem) throw new Fail('invalid_request', `Change ${index}: ${problem}.`);
    }
    if (changes?.some((change: Args) => change.op === 'restore')) {
      if (changes.length !== 1) throw new Fail('invalid_request', 'A "restore" must be the only change in an edit.');
      if (entry !== undefined) throw new Fail('invalid_request', 'A "restore" sets the entry, so an edit that has one cannot also have "entry".');
    }

    const current = this.store.latest(meta.slug);
    const conflict = () =>
      new Fail('conflict', `The artifact changed since ${VERSION_ID.test(base) ? base : 'the version you named'}. Read the current version and work out your changes again.`, {
        current_version: this.store.latest(meta.slug).record.version,
      });
    if (base !== current.record.version) throw conflict();
    const tooMany = versionsProblem(current.seq + 1, this.config.limits);
    if (tooMany) throw new Fail('too_large', `${tooMany} ${NEW_ARTIFACT}`);
    this.capabilityLimit(capabilities);
    const before = this.pick(meta.slug, undefined);

    // Every change is applied to a copy in memory. Nothing is stored until all of them have succeeded.
    const work = this.newWorking(caller.id, before.entry, entry, { slug: meta.slug, files: before.files });
    if (changes !== undefined) await this.applyAll(work, changes as Args[]);

    const next = { title: title ?? before.title, entry: entry ?? work.entry, capabilities: capabilities ?? before.capabilities };
    const old = new Map(before.files.map(f => [f.path, f.sha256] as const));
    const changed = new Set([...old.keys(), ...work.files.keys()].filter(path => old.get(path) !== work.files.get(path)?.sha256));
    const changedFields = {
      ...(next.title !== before.title ? { title: next.title } : {}),
      ...(next.entry !== before.entry ? { entry: next.entry } : {}),
      ...(!sameNames(next.capabilities, before.capabilities) ? { capabilities: next.capabilities } : {}),
    };
    if (changed.size === 0 && Object.keys(changedFields).length === 0) {
      throw new Fail('invalid_edit', 'This edit leaves the files, the title, the entry and the capabilities as they were. An edit must change at least one of them.');
    }

    const files = this.ordered(work.files.values(), next.entry);
    // With the same files and the same entry, the checks have the answer they had when the files were stored.
    // K-ENTRY-2 looks at the list of the home only for an edit that selects the entry: with `entry`, or with a `restore`.
    const entryKept = entry === undefined && work.restoredFrom === undefined;
    const found =
      changed.size > 0 || next.entry !== before.entry
        ? await this.checkValid('invalid_edit', caller, { ...this.kindInput(meta.kind, meta.base, next.entry, files, f => this.bytesOf(work, f)), entryKept })
        : {};
    // Other calls ran while the files were fetched and checked, and one of them can have stored a version. From here to
    // the end nothing waits. `commit` still has the last word, because a different process can also store one.
    if (this.store.latest(meta.slug).record.version !== base) throw conflict();

    const seq = current.seq + 1;
    const record: VersionRecord = {
      version: this.store.versionId(meta.slug, seq),
      parent: current.record.version,
      created: this.stamp(current.record.created),
      author: { name: caller.name, ...(agent ? { agent } : {}) },
      message,
      // Paths in the order the files are listed, then the paths that were removed.
      changed: [...files.map(f => f.path).filter(p => changed.has(p)), ...[...changed].filter(p => !work.files.has(p)).sort()],
      ...changedFields,
      ...(work.restoredFrom !== undefined ? { restored_from: work.restoredFrom } : {}),
    };
    const version: KeptVersion = { seq, record, files, ...next };
    this.fitsBundle(meta, current, [version]);
    this.holdUploads(work);
    if (!this.store.commit(meta.slug, version, work.fresh)) throw conflict();
    this.spend(work);
    return { ...this.descriptor(meta, version, this.accessOf(caller, meta, role)), ...found };
  }

  history(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta } = this.open(caller, givenId(args));
    const limit = Math.min(wholeNumber(args, 'limit', 1) ?? PAGE_SIZE, 200);
    const before = versionName(args, 'before');
    let end = this.store.count(meta.slug);
    if (before !== undefined) {
      const position = this.store.position(meta.slug, before);
      if (position === null) throw new Fail('not_found', 'There is no such version of this artifact.');
      end = position - 1;
    }
    const page: VersionRecord[] = [];
    let size = 0;
    let seq = end;
    for (; seq >= 1 && page.length < limit; seq -= 1) {
      const [{ record }] = this.store.range(meta.slug, seq, seq) as [StoredVersion];
      size += Buffer.byteLength(JSON.stringify(record));
      // A record names each path that changed, so a page of them can be large. One record always goes out, or a client could never get past it.
      if (page.length > 0 && size > this.config.limits.max_read_bytes) break;
      page.push(record);
    }
    // `next` is the oldest record in this page: pass it as `before` to get the records older than it.
    return { versions: page, ...(seq >= 1 && page.length > 0 ? { next: page.at(-1)!.version } : {}) };
  }

  async export(caller: Caller | null, rawArgs: unknown): Promise<Record<string, unknown>> {
    const args = argsObject(rawArgs);
    const { meta, role } = this.open(caller, givenId(args));
    if (!caller || !this.mayExport(caller, role)) throw new Fail('forbidden', 'The owner has not allowed viewers to export this artifact.');
    const which = has(args, 'versions') ? args.versions : 'current';
    if (which !== 'current' && which !== 'all') throw new Fail('invalid_request', '"versions" must be "current" or "all".');

    const { slug } = meta;
    const version = this.pick(slug, undefined);
    const manifest = this.descriptor(meta, version, null);
    // What a bundle holds follows from these three, because no version ever changes.
    const key = [slug, version.record.version, which].join(' ');
    if (which === 'all') await this.fitsImport(caller, slug);
    const made = await this.exports.give(caller.id, key, () => {
      // The sizes are in the version files, so nothing large is read before the limits are checked.
      // An edit can have stored a newer version while the limits were looked at. It is not part of this bundle.
      const versions = this.store.versions(slug).filter(v => v.seq <= version.seq);
      const kept = versions.filter((v): v is KeptVersion => v.files !== null && (which === 'all' || v.seq === version.seq));
      const files = kept.reduce((sum, v) => sum + v.files.length, 0);
      const bytes = kept.reduce((sum, v) => sum + v.files.reduce((of, f) => of + f.size, 0), 0);
      const most = bundleLimits(this.config.limits);
      if (files > most.files || bytes > most.bytes) {
        throw new Fail('too_large', `A bundle with the files of all versions would have ${files} files and ${bytes} bytes. This home makes and takes a bundle with at most ${most.files} files ("max_bundle_files") and ${most.bytes} bytes ("max_bundle_bytes"). Export with "versions": "current": that bundle has the full history, and the files of the current version.`);
      }
      const history = { spec: SPEC_VERSION, id: this.idFor(slug), versions: versions.map(v => v.record) };
      // Only for an artifact from before the operator made a limit smaller: no edit goes above one of them.
      const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value, null, 2)) + 1;
      const [manifestBytes, historyBytes] = [sizeOf(manifest), sizeOf(history)];
      const problem = versionsProblem(versions.length, this.config.limits) ?? dataProblem('history.json', historyBytes, this.config.limits) ?? dataProblem('manifest.json', manifestBytes, this.config.limits);
      if (problem) throw new Fail('too_large', problem);
      const load = (v: KeptVersion) => new Map<string, BundleFile>(v.files.map(f => [f.path, { sha256: f.sha256, bytes: () => this.store.readBlob(slug, f.sha256) }]));
      const earlier = new Map(kept.filter(v => v.seq !== version.seq).map(v => [v.record.version, load(v)] as const));
      return { most: bytes + manifestBytes + historyBytes + (files + 2) * ENTRY_OVERHEAD + 100, make: () => writeBundle({ manifest, history, files: load(version), earlier }) };
    });
    const name = `${slug}-${version.record.version}.artifact.zip`;
    return { ...this.link('x', [made.id], name), size: made.size, sha256: made.sha256 };
  }

  /**
   * The limit on the Office files of all versions together, which an import
   * has. So this home makes no bundle that it would refuse. The examiner knows
   * what the files cost from the time when they were stored, or reads them
   * again after a start of the home.
   */
  private async fitsImport(caller: Caller, slug: string): Promise<void> {
    const total = new OfficeTotal(this.config.limits);
    const seen = new Set<string>();
    for (const { files } of this.store.versions(slug)) {
      for (const file of files ?? []) {
        const format = ooxmlFormatOf(file.type);
        if (!format || seen.has(`${format} ${file.sha256}`)) continue;
        seen.add(`${format} ${file.sha256}`);
        total.add(format, file.sha256, await this.examiner.checkOffice(`user:${caller.id}`, format, this.stored(slug, file)));
      }
    }
  }

  /** Whether this caller may create artifacts here. A home-wide rule: the specification leaves it to the home. */
  private mayCreate(caller: Caller | null): caller is Caller {
    return caller !== null && caller.role !== 'viewer';
  }

  async create(caller: Caller | null, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (!this.mayCreate(caller)) throw new Fail('forbidden', 'You may not create artifacts at this home.');
    const args = argsObject(rawArgs);

    // First what the home does not give: the kind, the format, the address of a `fetch`. A kind, a base or an entry
    // that is not there or has the wrong type is a fault of the arguments, which comes after that.
    const named = (key: string): string | undefined => (typeof args[key] === 'string' && args[key] !== '' ? (args[key] as string) : undefined);
    const own = this.customKind(named('kind') ?? '');
    const base = named('base') ?? own?.base;
    const otherwise = defaultEntry(named('kind') ?? '', base);
    const entryArgument = has(args, 'entry') ? args.entry : otherwise;
    if (named('kind') !== undefined && (!has(args, 'base') || named('base') !== undefined)) {
      // The entry decides the format by its name.
      this.refuseUnlisted(named('kind')!, base, pathProblem(entryArgument) === null ? tableType(entryArgument as string) : undefined, has(args, 'entry') ? '' : `, which is "${otherwise}" when the call does not give "entry"`);
    }
    this.refuseUnlistedFetch(args.files, isFetchFile);

    const kind = text(args, 'kind', true);
    text(args, 'base');
    if (!has(args, 'entry') && otherwise === null) {
      throw new Fail('invalid_request', '"entry" is required for this kind: the path of the file that the artifact shows. Only a page and slides have a default, "index.html".');
    }
    if (base !== undefined && !isCustomKind(kind)) throw new Fail('invalid_request', '"base" is only for a custom kind. Leave it out.');
    if (own && base !== own.base) throw new Fail('invalid_request', own.base === undefined ? `At this home the kind "${kind}" has no "base". Leave it out.` : `At this home the kind "${kind}" has the base "${own.base}".`);
    const title = oneLine(text(args, 'title', true), 'title');
    const message = oneLine(text(args, 'message') ?? [...`Create ${title}`].slice(0, 200).join(''), 'message');
    const agent = readAgent(args);
    const capabilities = readCapabilities(args) ?? [];
    const entry = readEntry(args) ?? otherwise!;
    if (!Array.isArray(args.files) || args.files.length === 0) throw new Fail('invalid_request', '"files" must hold at least one file.');
    const paths = new Set<string>();
    for (const [index, file] of (args.files as Args[]).entries()) {
      const problem = newFileProblem(file);
      if (problem) throw new Fail('invalid_request', `File ${index}: ${problem}.`);
      const path = file.path as string;
      if (paths.has(path)) throw new Fail('invalid_request', `"files" has ${pathProblem(path) === null ? `"${path}"` : 'one path'} two times. Give each path one time.`);
      paths.add(path);
    }
    this.capabilityLimit(capabilities);

    const work = this.newWorking(caller.id, entry, undefined);
    await this.applyAll(work, (args.files as Args[]).map(file => ({ ...file, op: isFetchFile(file) ? 'fetch' : 'write' })));
    const files = this.ordered(work.files.values(), entry);
    const entryFile = work.files.get(entry);
    if (entryFile) this.refuseUnlisted(kind, base, entryFile.type);
    const found = await this.checkValid('invalid_edit', caller, this.kindInput(kind, base, entry, files, f => this.bytesOf(work, f)));

    const meta: Meta = { slug: this.store.newSlug(), kind, ...(base !== undefined ? { base } : {}), created_by: caller.id };
    const record: VersionRecord = {
      version: 'v1',
      parent: null,
      created: this.stamp(),
      author: { name: caller.name, ...(agent ? { agent } : {}) },
      message,
      changed: files.map(f => f.path),
      title,
      entry,
      ...(capabilities.length > 0 ? { capabilities } : {}),
    };
    const first: KeptVersion = { seq: 1, record, files, title, entry, capabilities };
    this.fitsBundle(meta, null, [first]);
    this.holdUploads(work);
    this.store.create(meta, [first], work.fresh);
    this.spend(work);
    return { ...this.descriptor(meta, first, this.accessOf(caller, meta, 'owner')), ...found };
  }

  list(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    if (!caller) throw new Fail('forbidden', 'Sign in to list artifacts.');
    const args = argsObject(rawArgs ?? {});
    const query = args.query === '' ? undefined : text(args, 'query')?.toLowerCase();
    let offset = 0;
    // An empty string is the same as none, as for "query": the specification has no rule against one.
    const cursor = args.cursor === '' ? undefined : text(args, 'cursor');
    if (cursor !== undefined) {
      if (!/^\d{1,9}$/.test(cursor)) throw new Fail('invalid_request', '"cursor" is not one this home gave out.');
      offset = Number(cursor);
    }
    const found: { at: number; item: Record<string, unknown> & { id: string } }[] = [];
    for (const slug of this.store.listSlugs()) {
      const meta = this.store.meta(slug);
      const role = meta ? this.roleOn(caller, meta) : null;
      if (!meta || !role) continue;
      const current = this.pick(slug, undefined);
      if (query && !current.title.toLowerCase().includes(query)) continue;
      const updated = current.record.created;
      found.push({
        at: Date.parse(updated),
        item: {
          id: this.idFor(slug),
          title: current.title,
          kind: meta.kind,
          entry_type: this.entryFile(current)!.type,
          updated,
          access: this.accessOf(caller, meta, role),
        },
      });
    }
    found.sort((a, b) => b.at - a.at || (a.item.id < b.item.id ? -1 : 1));
    const page = found.slice(offset, offset + PAGE_SIZE).map(f => f.item);
    return { items: page, ...(offset + PAGE_SIZE < found.length ? { next: String(offset + PAGE_SIZE) } : {}) };
  }

  async import(caller: Caller | null, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (!this.mayCreate(caller)) throw new Fail('forbidden', 'You may not import artifacts at this home.');
    const args = argsObject(rawArgs);

    // The home is asked to fetch a URL of the caller's choosing. To keep that
    // from being used to reach other services, only listed origins are fetched.
    const { bundle_url: url, bundle_upload: upload } = args;
    const allowed = [...new Set([this.config.content_url, ...this.config.import_allowed_origins])];
    if (has(args, 'bundle_url')) {
      if (typeof url !== 'string') throw new Fail('invalid_request', '"bundle_url" must be a string.');
      if (!isAddress(url)) throw new Fail('unsupported', '"bundle_url" must be an https address.');
      if (!allowed.includes(new URL(url).origin)) {
        throw new Fail('unsupported', `This home imports bundles only from: ${allowed.join(', ')}. Send the bundle with artifact_upload and give its "upload" as "bundle_upload", or ask the operator of the home to add the origin to "import_allowed_origins".`);
      }
    }
    if (has(args, 'bundle_url') === has(args, 'bundle_upload')) throw new Fail('invalid_request', 'Give exactly one of "bundle_url" and "bundle_upload".');

    let zip: Uint8Array;
    if (has(args, 'bundle_url')) {
      zip = await this.fetchBundle(url as string, allowed);
    } else {
      const found = this.uploads.peek(caller.id, upload);
      if (!found.ok) throw new Fail('invalid_request', found.message);
      if (found.artifact !== null) throw new Fail('invalid_request', OTHER_ARTIFACT);
      zip = found.bytes();
    }

    const bundle = readBundle(zip, this.config.limits, (kind, base, entryType) => this.refuseUnlisted(kind, base, entryType));
    const { kind, base, entry, title, capabilities, origin, records, states } = bundle;
    const own = this.customKind(kind);
    if (own && own.base !== base) {
      throw new Fail('invalid_request', `The bundle is not acceptable: at this home an artifact of the kind "${kind}" has ${own.base === undefined ? 'no "base"' : `the base "${own.base}"`}.`, { rule: 'K-CUSTOM-1' });
    }
    const current = bundle.files.get(origin.version)!;
    // One total for the exported version and all the versions before it.
    const total = new OfficeTotal(this.config.limits);
    const found = await this.checkValid('invalid_request', caller, { ...this.kindInput(kind, base, entry, current, f => bundle.blobs.get(f.sha256)!), importing: true }, total);

    const { files: kept, dropped } = await this.earlierFiles(caller, bundle, total);
    // Other calls can run while the versions are checked, and one of them can have used the upload.
    if (has(args, 'bundle_upload')) {
      const still = this.uploads.peek(caller.id, upload);
      if (!still.ok) throw new Fail('invalid_request', still.message);
    }
    // From here to the end nothing waits.
    const versions: StoredVersion[] = records.map((record, i) => ({ seq: i + 1, record, files: kept.get(record.version) ?? null, ...states[i]! }));
    const used = new Set([...kept.values()].flat().map(file => file.sha256));
    const last: KeptVersion = { seq: records.length, record: records.at(-1)!, files: current, title, entry, capabilities };
    // Access does not travel with a bundle: whoever imports it becomes the owner.
    const meta: Meta = { slug: this.store.newSlug(), kind, ...(base !== undefined ? { base } : {}), created_by: caller.id, origin };
    // The bundle can have been written with less white space, or with a shorter address, than this home writes.
    this.fitsBundle(meta, null, versions);
    this.store.create(meta, versions, new Map([...bundle.blobs].filter(([hash]) => used.has(hash))));
    if (has(args, 'bundle_upload')) this.uploads.consume(caller.id, upload);
    const warnings = [...(found.warnings ?? []), ...dropped];
    return { ...this.descriptor(meta, last, this.accessOf(caller, meta, 'owner')), ...(warnings.length > 0 ? { warnings } : {}) };
  }

  /**
   * The files that the home keeps from a bundle, by version: those of the
   * exported version, and those of each earlier version that passes the
   * validity checks with the entry of that version. A fault in an earlier
   * version does not refuse the bundle. Its record stays, with no files, and
   * the caller is told. A bundle whose Office files are together above the
   * limit of the home is refused: that is a limit on the bundle, and not a fault in one version.
   */
  private async earlierFiles(caller: Caller, bundle: ReadBundle, total: OfficeTotal): Promise<{ files: Map<string, FileEntry[]>; dropped: KindWarning[] }> {
    const { kind, base, origin, records, states, blobs } = bundle;
    const files = new Map(bundle.files);
    const dropped: KindWarning[] = [];
    let turn = performance.now();
    for (const [i, { version }] of records.entries()) {
      const own = files.get(version);
      if (!own || version === origin.version) continue;
      const input = { ...this.kindInput(kind, base, states[i]!.entry, own, f => blobs.get(f.sha256)!), importing: true };
      // Versions share most of their files, and the examiner reads each file one time.
      const failure = await checkKind(input, this.checksFor(caller, total, input));
      if (failure) {
        files.delete(version);
        dropped.push({ code: 'version_files_not_kept', message: `The files of version "${version}" are not kept, because they are not valid (${failure.rule}): ${failure.message} The record of the version stays in the history.` });
      }
      if (performance.now() - turn < TURN_MS) continue;
      await new Promise(resolve => setImmediate(resolve));
      turn = performance.now();
    }
    if (dropped.length <= MAX_DROPPED) return { files, dropped };
    const more = dropped.length - MAX_DROPPED;
    return { files, dropped: [...dropped.slice(0, MAX_DROPPED), { code: 'version_files_not_kept', message: `The files of ${more} more versions are not kept, because they are not valid.` }] };
  }

  private bundleLimit(): string {
    return `The files in a bundle can have at most ${this.config.limits.max_bundle_bytes} bytes together ("max_bundle_bytes").`;
  }

  private async fetchBundle(url: string, allowed: string[]): Promise<Uint8Array> {
    try {
      const { bytes } = await fetchPublic(url, {
        hosts: [],
        origins: allowed,
        // Each other origin must have a public address, also one that the operator listed. The content origin is this
        // home itself, which can be on a private network behind its proxy. A home that only this computer can reach
        // can also use a listed origin on this computer, as for a `fetch`.
        allowedOrigins: allowed.filter(origin => origin === this.config.content_url || (isLoopback(this.config.public_url) && isLoopback(origin))),
        maxBytes: this.maxBundleBytes,
        timeoutMs: FETCH_TIMEOUT_MS,
        fetch: this.options.fetch,
        lookup: this.options.lookup,
      });
      return bytes;
    } catch (error) {
      if (!(error instanceof FetchError)) throw error;
      if (error.code === 'too_large') throw new Fail('too_large', `The bundle is larger than this home takes. ${this.bundleLimit()}`);
      throw new Fail('invalid_request', 'The home did not get a bundle from "bundle_url". Export links are short-lived: export again and retry.');
    }
  }

  upload(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { max_file_bytes } = this.config.limits;
    if (has(args, 'id')) {
      const { role } = this.open(caller, args.id);
      if (!caller || role === 'viewer') throw new Fail('forbidden', 'You can view this artifact but may not edit it, so you may not send a file for it.');
    } else if (!this.mayCreate(caller)) {
      throw new Fail('forbidden', 'You may not send files to this home.');
    }
    // With an `id` it is a file for an artifact, and not a bundle.
    const made = has(args, 'id')
      ? this.uploads.create(caller!.id, args.size, args.sha256, args.id as string, { bytes: max_file_bytes, message: `The limit for one file is ${max_file_bytes} ("max_file_bytes").` })
      : this.uploads.create(caller!.id, args.size, args.sha256, undefined, { bytes: this.maxBundleBytes, message: this.bundleLimit() });
    if (!made.ok) throw new Fail(made.reason === 'invalid' ? 'invalid_request' : 'too_large', made.message);
    // The secret is in the link and nowhere else.
    return { upload: made.upload, url: `${this.config.content_url}/u/${made.upload}/${made.secret}`, expires: made.expires };
  }

  async render(caller: Caller | null, rawArgs: unknown): Promise<Record<string, unknown>> {
    const args = argsObject(rawArgs);
    const { meta } = this.open(caller, givenId(args));
    const version = this.pick(meta.slug, versionName(args, 'version'));
    const renders = this.rendersOf(meta, version);
    if (typeof args.format === 'string' && !renders.includes(args.format)) {
      throw new Fail('unsupported', renders.length > 0 ? `This home renders this artifact only as: ${renders.join(', ')}.` : 'This home has no render of this artifact. Read its files with artifact_read.');
    }
    text(args, 'format', true);
    const from = wholeNumber(args, 'from', 1) ?? 1;
    const count = wholeNumber(args, 'count', 1) ?? Infinity;
    wholeNumber(args, 'width', 1);
    if (has(args, 'inline') && typeof args.inline !== 'boolean') throw new Fail('invalid_request', '"inline" must be true or false.');

    const entry = this.entryFile(version)!;
    const office = ooxmlFormatOf(entry.type);
    // An entry that is not an Office file is text here: for each other one, `renders` has nothing.
    const parts: OoxmlPart[] = office
      ? partsOf(office, await this.examiner.readOffice(caller ? `user:${caller.id}` : 'visitors', office, this.stored(meta.slug, entry)))
      : [{ text: asMarkdown(entry.type, this.store.readBlob(meta.slug, entry.sha256).toString('utf8').replace(/^\uFEFF/, '')) }];
    const items: ({ part: number } & OoxmlPart)[] = [];
    let size = 0;
    for (let part = from; part <= parts.length && items.length < count; part += 1) {
      size += parts[part - 1]!.text.length;
      // One part always goes out, however long it is. If not, a client could never get past it.
      if (items.length > 0 && size > RENDER_CHARS) break;
      items.push({ part, ...parts[part - 1]! });
    }
    return { version: version.record.version, parts_total: parts.length, items };
  }

  private stored(slug: string, file: FileEntry): Examined {
    return { sha256: file.sha256, bytes: () => this.store.readBlob(slug, file.sha256) };
  }

  /**
   * The text of an Office file for the frame, one Markdown text for each part.
   * Undefined for each other file. The address of a frame names no person, so
   * the artifact has the place of the user in the line for a thread.
   */
  async officeText(slug: string, file: FileEntry): Promise<string[] | undefined> {
    const format = ooxmlFormatOf(file.type);
    return format ? markdownOf(format, await this.examiner.readOffice(`artifact:${slug}`, format, this.stored(slug, file))) : undefined;
  }

  /** The slides and the size of a deck, for the page that shows it. Also here the artifact has the place of the user. */
  deckInfo(slug: string, file: FileEntry): Promise<DeckInfo> {
    return this.examiner.deckInfo(`artifact:${slug}`, this.stored(slug, file));
  }

  // --- The page runtime ---

  /**
   * What the page runtime needs to act for a person on one version of an
   * artifact, or null when they may not see it. The runtime is for a page and
   * for a deck in its HTML form. For each other artifact the declared names
   * count as none. `person` is null for a visitor who did not sign in.
   */
  runtimeContext(caller: Caller | null, slug: string, wanted?: string): RuntimeContext | null {
    const shown = this.visible(caller, slug, wanted);
    return shown && this.contextOf(caller, shown.meta, shown.version);
  }

  private contextOf(caller: Caller | null, meta: Meta, version: KeptVersion): RuntimeContext {
    const rules = rulesKind(meta.kind, meta.base);
    const runs = (rules === 'page' || rules === 'slides') && this.entryFile(version)?.type === HTML_TYPE;
    return { storage: this.runtime, artifact: meta.slug, capabilities: runs ? version.capabilities : [], person: caller ? { id: caller.id, role: this.givenRole(caller, meta) } : null };
  }

  /** The checks of the two storage tools that come before their arguments. The tools act on the current version. */
  private storageContext(caller: Caller | null, args: Args): RuntimeContext {
    const { meta } = this.open(caller, givenId(args));
    const context = this.contextOf(caller, meta, this.pick(meta.slug, undefined));
    if (!context.capabilities.includes('storage')) throw new Fail('unsupported', 'The current version of this artifact is not a page that declares the "storage" capability.');
    return context;
  }

  storageRead(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    return { ...artifactStorageRead(this.storageContext(caller, args), args) };
  }

  storageWrite(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    return { ...artifactStorageWrite(this.storageContext(caller, args), args) };
  }

  // --- For the HTTP side ---

  private visible(caller: Caller | null, slug: string, wanted?: string): { meta: Meta; role: Role; version: KeptVersion } | null {
    try {
      const opened = this.open(caller, this.idFor(slug));
      return { ...opened, version: this.pick(slug, wanted) };
    } catch (error) {
      if (error instanceof Fail) return null;
      throw error;
    }
  }

  /** Whether a caller with no token can see the artifact that an `id` argument names. */
  isPublic(id: unknown): boolean {
    const slug = this.slugOf(id);
    return slug !== null && this.visible(null, slug) !== null;
  }

  /** What a browser or a client asking for the descriptor may see at an artifact's address. */
  view(caller: Caller | null, slug: string, wanted?: string): { meta: Meta; descriptor: Record<string, unknown>; shown: string; entry: string } | null {
    const shown = this.visible(caller, slug, wanted);
    if (!shown) return null;
    const { meta, role, version } = shown;
    return { meta, descriptor: this.descriptor(meta, version, this.accessOf(caller, meta, role)), shown: version.record.version, entry: version.entry };
  }

  /**
   * One page of the history, newest first, for the page of an artifact that
   * `view` gave. `before` is the oldest version of the page before it. An
   * identifier that is not there gives the newest records.
   */
  historyPage(meta: Meta, before: string | null): HistoryPage {
    const count = this.store.count(meta.slug);
    const from = before === null ? null : this.store.position(meta.slug, before);
    const end = from === null ? count : from - 1;
    const first = Math.max(1, end - PAGE_SIZE + 1);
    // This home did not see the versions up to `origin.version` being made, so it cannot say who made them.
    const imported = meta.origin ? (this.store.position(meta.slug, meta.origin.version) ?? 0) : 0;
    return {
      current: this.store.latest(meta.slug).record.version,
      items: this.store.range(meta.slug, first, end).reverse().map(v => ({ record: v.record, first: v.seq === 1, imported: v.seq <= imported })),
      newest: end === count,
      older: first > 1,
    };
  }
}
