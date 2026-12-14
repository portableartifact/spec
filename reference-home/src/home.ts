// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The operations of a home (specification: "Operations", "Access", "Conflicts").
// Nothing here knows about HTTP or MCP: each method takes the caller and the
// arguments of a tool, and returns the tool's result or throws a Fail.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isAddress } from './config.ts';
import type { Config, Role } from './config.ts';
import { buildBundle, readBundle, sha256 } from './bundle.ts';
import { Fail } from './errors.ts';
import { VERSION_ID, clashingPath, decodeUtf8, isPlainText, isTextType, mediaType, pathProblem } from './paths.ts';
import { Store } from './store.ts';
import type { Agent, FileEntry, Meta, StoredVersion, VersionRecord } from './store.ts';

/** The signed-in user a call is made for. Null means nobody signed in. */
export interface Caller {
  id: string;
  name: string;
  role: Role;
}

export interface HomeOptions {
  /** Used by `artifact_import` to fetch a bundle. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  now?: () => Date;
}

type Args = Record<string, unknown>;

const LINK_LIFETIME_S = 600;
const KIND = 'page';
const ENTRY = 'index.html';
const CONTEXT = 'CONTEXT.md';
const PAGE_SIZE = 50;

// --- Reading arguments -------------------------------------------------------

function argsObject(args: unknown): Args {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new Fail('invalid_request', 'The arguments must be an object.');
  return args as Args;
}

function text(args: Args, key: string, required: true): string;
function text(args: Args, key: string, required?: false): string | undefined;
function text(args: Args, key: string, required = false): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw new Fail('invalid_request', `"${key}" is required.`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) throw new Fail('invalid_request', `"${key}" must be a non-empty string.`);
  return value;
}

function oneLine(value: string, key: string): string {
  if ([...value].length > 200) throw new Fail('invalid_request', `"${key}" must be at most 200 characters.`);
  if (!isPlainText(value)) throw new Fail('invalid_request', `"${key}" must be one line, without control characters or characters that change the direction of text.`);
  if (!value.trim()) throw new Fail('invalid_request', `"${key}" must not be blank.`);
  return value;
}

function readAgent(args: Args): Agent | undefined {
  const raw = args.agent;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Fail('invalid_request', '"agent" must be an object.');
  const a = raw as Args;
  const field = (key: string, required: boolean): string | undefined => {
    const value = a[key];
    if (value === undefined || value === null) {
      if (required) throw new Fail('invalid_request', `"agent.${key}" is required when "agent" is given.`);
      return undefined;
    }
    if (typeof value !== 'string' || !value.trim() || value.length > 100 || !isPlainText(value)) {
      throw new Fail('invalid_request', `"agent.${key}" must be a short one-line string.`);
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

// --- The working copy of a version's files while an edit is applied ----------

interface Working {
  files: Map<string, FileEntry>;
  /** Contents written by this edit, by hash. */
  fresh: Map<string, Uint8Array>;
}

export class Home {
  readonly config: Config;
  readonly store: Store;
  private readonly key = randomBytes(32);
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(config: Config, options: HomeOptions = {}) {
    this.config = config;
    this.store = new Store(config.data_dir);
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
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
    return {
      spec_versions: ['0.1'],
      name: this.config.name,
      mcp: this.mcpUrl,
      kinds: [KIND],
      limits: { ...this.config.limits },
    };
  }

  // --- Access ---

  /** The role a caller has on an artifact, or null if they may not see it. */
  roleOn(caller: Caller | null, meta: Meta): Role | null {
    if (!caller) return this.config.dev_auth.anonymous_read ? 'viewer' : null;
    return meta.created_by === caller.id ? 'owner' : caller.role;
  }

  private mayExport(caller: Caller | null, role: Role): boolean {
    if (role !== 'viewer') return true;
    return caller !== null && this.config.dev_auth.viewers_may_export;
  }

  /**
   * Finds an artifact for a caller. An artifact that does not exist and one the
   * caller may not see give the same error.
   */
  private open(caller: Caller | null, id: unknown): { meta: Meta; role: Role; versions: StoredVersion[] } {
    const slug = this.slugOf(id);
    const meta = slug ? this.store.meta(slug) : null;
    const role = meta ? this.roleOn(caller, meta) : null;
    if (!meta || !role) throw new Fail('not_found', 'There is no such artifact, or you may not see it.');
    return { meta, role, versions: this.store.versions(meta.slug) };
  }

  private pick(versions: StoredVersion[], wanted: string | undefined): StoredVersion & { files: FileEntry[] } {
    const version = wanted === undefined ? versions.at(-1) : versions.find(v => v.record.version === wanted);
    if (!version) throw new Fail('not_found', `There is no version "${wanted}" of this artifact.`);
    if (!version.files) throw new Fail('not_found', `The files of version "${version.record.version}" were not kept when this artifact was imported.`);
    return version as StoredVersion & { files: FileEntry[] };
  }

  private descriptor(meta: Meta, version: StoredVersion & { files: FileEntry[] }, access: { role: Role; export: boolean } | null): Record<string, unknown> {
    return {
      spec: '0.1',
      id: this.idFor(meta.slug),
      title: meta.title,
      kind: meta.kind,
      version: version.record.version,
      updated: version.record.created,
      home: { name: this.config.name, mcp: this.mcpUrl },
      entry: meta.entry,
      files: version.files.map(f => ({ path: f.path, type: f.type, size: f.size, sha256: f.sha256 })),
      ...(version.files.some(f => f.path === CONTEXT) ? { context: CONTEXT } : {}),
      ...(access ? { access } : {}),
      ...(meta.origin ? { origin: meta.origin } : {}),
    };
  }

  // --- Short-lived download links ---

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('hex');
  }

  private link(kind: 'f' | 'x', parts: string[], name: string): { url: string; expires: string } {
    const exp = Math.floor(this.now().getTime() / 1000) + LINK_LIFETIME_S;
    const sig = this.sign([kind, ...parts, exp].join(':'));
    return {
      url: `${this.config.content_url}/${kind}/${parts.join('/')}/${encodeURIComponent(name)}?exp=${exp}&sig=${sig}`,
      expires: new Date(exp * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
  }

  /** Checks the signature and expiry of a download link. */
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

  /** An identifier for the version at position `seq` that no earlier version uses. */
  private versionId(seq: number, versions: StoredVersion[]): string {
    const used = new Set(versions.map(v => v.record.version.toLowerCase()));
    let candidate = `v${seq}`;
    for (let n = 2; used.has(candidate); n++) candidate = `v${seq}-${n}`;
    return candidate;
  }

  // --- Applying changes ---

  private bytesOf(slug: string | null, work: Working, entry: FileEntry): Uint8Array {
    return work.fresh.get(entry.sha256) ?? this.store.readBlob(slug!, entry.sha256);
  }

  private put(work: Working, path: string, bytes: Uint8Array, index: number): void {
    const { limits } = this.config;
    if (bytes.length > limits.max_file_bytes) {
      throw new Fail('too_large', `"${path}" is ${bytes.length} bytes. The limit for one file is ${limits.max_file_bytes}.`, { change_index: index });
    }
    if (!work.files.has(path)) {
      const clash = clashingPath(path, work.files.keys());
      if (clash) {
        throw new Fail('invalid_edit', `"${path}" cannot exist beside "${clash}": the two differ only by case, or one would be both a file and a folder.`, {
          change_index: index,
        });
      }
    }
    const hash = sha256(bytes);
    work.fresh.set(hash, bytes);
    work.files.set(path, { path, type: mediaType(path), size: bytes.length, sha256: hash });
  }

  /** Applies one change to the working copy, or throws `invalid_edit` with its index. */
  private apply(slug: string | null, work: Working, change: unknown, index: number, only?: 'write'): void {
    const refuse = (message: string): never => {
      throw new Fail('invalid_edit', `Change ${index}: ${message}`, { change_index: index });
    };
    if (typeof change !== 'object' || change === null || Array.isArray(change)) refuse('it must be an object.');
    const c = change as Args;
    const op = only && c.op === undefined ? only : c.op;
    if (op !== 'write' && op !== 'replace' && op !== 'delete') refuse('"op" must be "write", "replace" or "delete".');
    if (only && op !== only) refuse(`only "${only}" is allowed here.`);
    const problem = pathProblem(c.path);
    if (problem) refuse(`the path ${problem}.`);
    const path = c.path as string;

    if (op === 'write') {
      if (typeof c.content !== 'string') refuse('"content" must be a string.');
      const content = c.content as string;
      const encoding = c.encoding ?? 'utf8';
      let bytes: Uint8Array;
      if (encoding === 'utf8') {
        if (!content.isWellFormed()) refuse('"content" is not valid Unicode.');
        bytes = Buffer.from(content, 'utf8');
      } else if (encoding === 'base64') {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) refuse('"content" is not valid base64.');
        bytes = Buffer.from(content, 'base64');
      } else {
        return refuse('"encoding" must be "utf8" or "base64".');
      }
      this.put(work, path, bytes, index);
      return;
    }

    const existing = work.files.get(path);
    if (!existing) return refuse(`there is no file "${path}".`);

    if (op === 'delete') {
      if (path === ENTRY) refuse('the entry file cannot be deleted.');
      work.files.delete(path);
      return;
    }

    // replace
    if (typeof c.old_text !== 'string' || typeof c.new_text !== 'string') refuse('"old_text" and "new_text" must be strings.');
    const oldText = c.old_text as string;
    const newText = c.new_text as string;
    if (oldText.length === 0) refuse('"old_text" must not be empty.');
    if (!oldText.isWellFormed() || !newText.isWellFormed()) refuse('"old_text" and "new_text" must be valid Unicode.');
    const current = decodeUtf8(this.bytesOf(slug, work, existing));
    if (current === null) return refuse(`"${path}" is not a text file, so text in it cannot be replaced.`);
    // Count every place the text starts, overlapping ones included.
    let count = 0;
    for (let at = current.indexOf(oldText); at !== -1; at = current.indexOf(oldText, at + 1)) count += 1;
    if (count !== 1) {
      refuse(
        count === 0
          ? `"old_text" does not occur in "${path}". Read the file again and copy the text exactly.`
          : `"old_text" occurs ${count} times in "${path}". It must occur exactly once: include more of the surrounding text.`,
      );
    }
    const at = current.indexOf(oldText);
    const next = current.slice(0, at) + newText + current.slice(at + oldText.length);
    this.put(work, path, Buffer.from(next, 'utf8'), index);
  }

  private checkTotals(work: Working): void {
    const { limits } = this.config;
    if (work.files.size > limits.max_files) throw new Fail('too_large', `The artifact would have ${work.files.size} files. The limit is ${limits.max_files}.`);
    let total = 0;
    for (const file of work.files.values()) total += file.size;
    if (total > limits.max_artifact_bytes) throw new Fail('too_large', `The artifact would be ${total} bytes. The limit is ${limits.max_artifact_bytes}.`);
  }

  /** Lists files in a stable order: the entry first, then by path. */
  private ordered(files: Map<string, FileEntry>): FileEntry[] {
    return [...files.values()].sort((a, b) => (a.path === ENTRY ? -1 : b.path === ENTRY ? 1 : a.path < b.path ? -1 : 1));
  }

  // --- Tools ---

  describe(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta, role, versions } = this.open(caller, text(args, 'id', true));
    const version = this.pick(versions, text(args, 'version'));
    return this.descriptor(meta, version, { role, export: this.mayExport(caller, role) });
  }

  read(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta, role, versions } = this.open(caller, text(args, 'id', true));
    const version = this.pick(versions, text(args, 'version'));
    let wanted = version.files;
    if (args.paths !== undefined && args.paths !== null) {
      if (!Array.isArray(args.paths) || args.paths.some(p => typeof p !== 'string')) throw new Fail('invalid_request', '"paths" must be an array of strings.');
      wanted = [...new Set(args.paths as string[])].map(path => {
        const file = version.files.find(f => f.path === path);
        if (!file) throw new Fail('not_found', `Version "${version.record.version}" has no file "${path}".`);
        return file;
      });
    }
    const contents = wanted.map(file => {
      const bytes = this.store.readBlob(meta.slug, file.sha256);
      const asText = isTextType(file.type) ? decodeUtf8(bytes) : null;
      if (asText !== null) return { path: file.path, text: asText };
      const name = file.path.slice(file.path.lastIndexOf('/') + 1);
      return { path: file.path, ...this.link('f', [meta.slug, file.sha256], name) };
    });
    return { ...this.descriptor(meta, version, { role, export: this.mayExport(caller, role) }), contents };
  }

  edit(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta, role, versions } = this.open(caller, text(args, 'id', true));
    if (!caller || role === 'viewer') throw new Fail('forbidden', 'You can view this artifact but may not edit it.');

    const base = text(args, 'base_version', true);
    const message = oneLine(text(args, 'message', true), 'message');
    const agent = readAgent(args);
    if (!Array.isArray(args.changes) || args.changes.length === 0) throw new Fail('invalid_request', '"changes" must hold at least one change.');

    const current = versions.at(-1)!;
    const conflict = () =>
      new Fail('conflict', `The artifact changed since ${VERSION_ID.test(base) ? base : 'the version you named'}. Read the current version and work out your changes again.`, {
        current_version: this.store.versions(meta.slug).at(-1)!.record.version,
      });
    if (base !== current.record.version) throw conflict();
    if (!current.files) throw new Fail('unsupported', 'The current version has no files.');

    // Every change is applied to a copy in memory. Nothing is stored until all of them have succeeded.
    const before = new Map(current.files.map(f => [f.path, f] as const));
    const work: Working = { files: new Map(before), fresh: new Map() };
    args.changes.forEach((change, index) => this.apply(meta.slug, work, change, index));
    this.checkTotals(work);

    const changed: string[] = [];
    for (const path of new Set([...before.keys(), ...work.files.keys()])) {
      if (before.get(path)?.sha256 !== work.files.get(path)?.sha256) changed.push(path);
    }
    if (changed.length === 0) throw new Fail('invalid_edit', 'These changes leave every file as it was. An edit must change at least one file.');

    const files = this.ordered(work.files);
    // Paths in the order the files are listed, then the paths that were removed.
    const changedInOrder = [...files.map(f => f.path).filter(p => changed.includes(p)), ...changed.filter(p => !work.files.has(p)).sort()];

    const seq = current.seq + 1;
    const record: VersionRecord = {
      version: this.versionId(seq, versions),
      parent: current.record.version,
      created: this.stamp(current.record.created),
      author: { name: caller.name, ...(agent ? { agent } : {}) },
      message,
      changed: changedInOrder,
    };
    const needed = new Map([...work.fresh].filter(([hash]) => files.some(f => f.sha256 === hash)));
    const next: StoredVersion = { seq, record, files };
    if (!this.store.commit(meta.slug, next, needed)) throw conflict();
    return this.descriptor(meta, { ...next, files }, { role, export: true });
  }

  history(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { versions } = this.open(caller, text(args, 'id', true));
    let limit = PAGE_SIZE;
    if (args.limit !== undefined && args.limit !== null) {
      if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1) throw new Fail('invalid_request', '"limit" must be a whole number of at least 1.');
      limit = Math.min(args.limit, 200);
    }
    let end = versions.length;
    const before = text(args, 'before');
    if (before !== undefined) {
      end = versions.findIndex(v => v.record.version === before);
      if (end === -1) throw new Fail('not_found', `There is no version "${before}" of this artifact.`);
    }
    const start = Math.max(0, end - limit);
    const page = versions.slice(start, end).reverse().map(v => v.record);
    // `next` is the identifier to pass as `before` to get the page that follows.
    return { versions: page, ...(start > 0 && page.length > 0 ? { next: page.at(-1)!.version } : {}) };
  }

  export(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    const args = argsObject(rawArgs);
    const { meta, role, versions } = this.open(caller, text(args, 'id', true));
    if (!this.mayExport(caller, role)) throw new Fail('forbidden', 'The owner has not allowed viewers to export this artifact.');
    const which = args.versions ?? 'current';
    if (which !== 'current' && which !== 'all') throw new Fail('invalid_request', '"versions" must be "current" or "all".');

    const version = this.pick(versions, undefined);
    const load = (files: FileEntry[]) => new Map(files.map(f => [f.path, this.store.readBlob(meta.slug, f.sha256)] as const));
    const earlier = new Map<string, Map<string, Uint8Array>>();
    if (which === 'all') {
      for (const v of versions.slice(0, -1)) if (v.files) earlier.set(v.record.version, load(v.files));
    }
    const zip = buildBundle({
      manifest: this.descriptor(meta, version, null),
      history: { spec: '0.1', id: this.idFor(meta.slug), versions: versions.map(v => v.record) },
      files: load(version.files),
      earlier,
    });
    this.store.sweepExports(LINK_LIFETIME_S * 1000);
    const exportId = this.store.saveExport(zip);
    const name = `${meta.slug}-${version.record.version}.artifact.zip`;
    return { ...this.link('x', [exportId], name), size: zip.length, sha256: sha256(zip) };
  }

  /** Whether this caller may create artifacts here. A home-wide rule: the specification leaves it to the home. */
  private mayCreate(caller: Caller | null): caller is Caller {
    return caller !== null && caller.role !== 'viewer';
  }

  create(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    if (!this.mayCreate(caller)) throw new Fail('forbidden', 'You may not create artifacts at this home.');
    const args = argsObject(rawArgs);
    const title = text(args, 'title', true).trim();
    if ([...title].length < 1 || [...title].length > 200) throw new Fail('invalid_request', '"title" must be 1 to 200 characters.');
    if (!isPlainText(title)) throw new Fail('invalid_request', '"title" must not contain control characters or characters that change the direction of text.');
    const kind = text(args, 'kind', true);
    if (kind !== KIND) throw new Fail('unsupported', `This home does not support the kind "${kind}". It supports: ${KIND}.`);
    const message = oneLine(text(args, 'message') ?? `Create ${title}`.slice(0, 200), 'message');
    const agent = readAgent(args);
    if (!Array.isArray(args.files) || args.files.length === 0) throw new Fail('invalid_request', '"files" must hold at least one file.');

    const work: Working = { files: new Map(), fresh: new Map() };
    args.files.forEach((file, index) => this.apply(null, work, file, index, 'write'));
    if (!work.files.has(ENTRY)) throw new Fail('invalid_edit', `A page needs an entry file named ${ENTRY}.`);
    this.checkTotals(work);

    const files = this.ordered(work.files);
    const meta: Meta = { slug: this.store.newSlug(), title, kind, entry: ENTRY, created_by: caller.id };
    const record: VersionRecord = {
      version: 'v1',
      parent: null,
      created: this.stamp(),
      author: { name: caller.name, ...(agent ? { agent } : {}) },
      message,
      changed: files.map(f => f.path),
    };
    const first: StoredVersion = { seq: 1, record, files };
    this.store.create(meta, [first], new Map([...work.fresh].filter(([hash]) => files.some(f => f.sha256 === hash))));
    return this.descriptor(meta, { ...first, files }, { role: 'owner', export: true });
  }

  list(caller: Caller | null, rawArgs: unknown): Record<string, unknown> {
    if (!caller) throw new Fail('forbidden', 'Sign in to list artifacts.');
    const args = argsObject(rawArgs ?? {});
    const query = text(args, 'query')?.toLowerCase();
    let offset = 0;
    const cursor = text(args, 'cursor');
    if (cursor !== undefined) {
      if (!/^\d{1,9}$/.test(cursor)) throw new Fail('invalid_request', '"cursor" is not one this home gave out.');
      offset = Number(cursor);
    }
    const items: Record<string, unknown>[] = [];
    for (const slug of this.store.listSlugs()) {
      const meta = this.store.meta(slug);
      const role = meta ? this.roleOn(caller, meta) : null;
      if (!meta || !role) continue;
      if (query && !meta.title.toLowerCase().includes(query)) continue;
      const current = this.store.versions(slug).at(-1)!;
      items.push({
        id: this.idFor(slug),
        title: meta.title,
        kind: meta.kind,
        updated: current.record.created,
        access: { role, export: this.mayExport(caller, role) },
      });
    }
    items.sort((a, b) => (a.updated === b.updated ? (a.id! < b.id! ? -1 : 1) : a.updated! > b.updated! ? -1 : 1));
    const page = items.slice(offset, offset + PAGE_SIZE);
    return { items: page, ...(offset + PAGE_SIZE < items.length ? { next: String(offset + PAGE_SIZE) } : {}) };
  }

  async import(caller: Caller | null, rawArgs: unknown): Promise<Record<string, unknown>> {
    if (!this.mayCreate(caller)) throw new Fail('forbidden', 'You may not import artifacts at this home.');
    const args = argsObject(rawArgs);
    const bundleUrl = text(args, 'bundle_url', true);

    // The home is asked to fetch a URL of the caller's choosing. To keep that
    // from being used to reach other services, only listed origins are fetched.
    let url: URL;
    try {
      url = new URL(bundleUrl);
    } catch {
      throw new Fail('invalid_request', '"bundle_url" is not a URL.');
    }
    if (!isAddress(bundleUrl)) throw new Fail('unsupported', '"bundle_url" must be an https address.');
    const allowed = new Set([this.config.content_url, ...this.config.import_allowed_origins]);
    if (!allowed.has(url.origin)) {
      throw new Fail('unsupported', `This home imports bundles only from: ${[...allowed].join(', ')}. Ask its operator to add ${url.origin} to "import_allowed_origins".`);
    }

    const { limits } = this.config;
    const cap = limits.max_artifact_bytes * 4 + 1024 * 1024;
    let zip: Uint8Array;
    try {
      const response = await this.fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
      if (!response.ok || !response.body) throw new Error(`status ${response.status}`);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > cap) throw new Fail('too_large', 'The bundle is too large.');
        chunks.push(chunk);
      }
      zip = Buffer.concat(chunks);
    } catch (error) {
      if (error instanceof Fail) throw error;
      throw new Fail('invalid_request', 'The bundle could not be fetched from "bundle_url". Export links are short-lived: export again and retry.');
    }

    const bundle = readBundle(zip, limits);
    const versions: StoredVersion[] = bundle.records.map((record, i) => ({ seq: i + 1, record, files: bundle.files.get(record.version) ?? null }));
    // Access does not travel with a bundle: whoever imports it becomes the owner.
    const meta: Meta = { slug: this.store.newSlug(), title: bundle.title, kind: KIND, entry: ENTRY, created_by: caller.id, origin: bundle.origin };
    this.store.create(meta, versions, bundle.blobs);
    return this.descriptor(meta, this.pick(versions, undefined), { role: 'owner', export: true });
  }

  // --- For the HTTP side ---

  /** What a browser or a client asking for the descriptor may see at an artifact's address. */
  view(caller: Caller | null, slug: string, wanted?: string): { meta: Meta; descriptor: Record<string, unknown>; history: VersionRecord[]; shown: string } | null {
    try {
      const { meta, role, versions } = this.open(caller, this.idFor(slug));
      const version = this.pick(versions, wanted);
      return {
        meta,
        descriptor: this.descriptor(meta, version, { role, export: this.mayExport(caller, role) }),
        history: versions.map(v => v.record).reverse(),
        shown: version.record.version,
      };
    } catch (error) {
      if (error instanceof Fail) return null;
      throw error;
    }
  }

  /** A file of a version, for anyone with the link. Null unless link access is on. */
  publicFile(slug: string, versionId: string, path: string): { bytes: Buffer; type: string } | null {
    if (!this.config.dev_auth.anonymous_read) return null;
    const meta = this.store.meta(slug);
    if (!meta) return null;
    const version = this.store.versions(slug).find(v => v.record.version === versionId);
    const file = version?.files?.find(f => f.path === path);
    return file ? { bytes: this.store.readBlob(slug, file.sha256), type: file.type } : null;
  }
}
