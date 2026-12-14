// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The artifacts of one scenario of the test home, in memory, and the change operations of the specification
// (section 7.2). This is not a real home: it does only the checks that a scenario needs. It applies the
// check order of section 7.7, the entry checks K-ENTRY-1, K-PAGE-1 and K-TEXT-1, and the limits of its home
// metadata. It does not do the other validity checks of section 5.1.

import { createHash } from 'node:crypto';

import { isValidUtf8, mediaTypeOf, pathProblem, sha256Hex } from '../lib/bundle.mjs';

const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/;
const CAPABILITY = /^([a-z][a-z0-9-]*|[a-z0-9-]+(\.[a-z0-9-]+)+\/[a-z][a-z0-9-]*|x-[a-z0-9.-]+)$/;
const TEXT_ENTRY_KINDS = new Set(['page', 'document', 'slides', 'sheet', 'diagram', 'code']);

/** An error of a tool, with the code of the specification (section 7.7). */
export class ToolError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.extra = extra;
  }

  body() {
    return { error: { code: this.code, message: this.message, ...this.extra } };
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isLine(value, max) {
  return typeof value === 'string' && value.length >= 1 && [...value].length <= max && !FORBIDDEN_TEXT.test(value);
}

/** A time in the format of the specification: RFC 3339 in UTC with Z and no fraction. */
export function timeString(date = new Date()) {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function toBuffer(value) {
  return Buffer.isBuffer(value) ? value : typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
}

function isStrictBase64(text) {
  return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text);
}

function countOccurrences(text, part) {
  let count = 0;
  let at = text.indexOf(part);
  while (at !== -1) {
    count += 1;
    at = text.indexOf(part, at + 1);
  }
  return count;
}

function sameFiles(a, b) {
  if (a.size !== b.size) return false;
  for (const [path, bytes] of a) {
    const other = b.get(path);
    if (other === undefined || !other.equals(bytes)) return false;
  }
  return true;
}

function sameList(a, b) {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export class Store {
  /**
   * @param {object} options
   * @param {() => { name: string, mcp: string }} options.home   The `home` object of each descriptor.
   * @param {() => string} options.spec                           The value of `spec` of each descriptor.
   * @param {() => object} options.limits                         The limits of the home metadata.
   * @param {(path: string, bytes: Buffer) => Buffer} [options.normalize]   The stored form of a text file.
   * @param {(id: string) => Buffer|null} [options.takeUpload]    The bytes of an upload, one time.
   */
  constructor({ home, spec, limits, normalize = null, takeUpload = null }) {
    this.home = home;
    this.spec = spec;
    this.limits = limits;
    this.normalize = normalize;
    this.takeUpload = takeUpload;
    /** @type {Map<string, object>} */
    this.artifacts = new Map();
  }

  /**
   * Adds an artifact with its first version.
   * files: { path: text or bytes }. access: what a signed-in caller gets. `public`: the address gives the
   * descriptor to a caller who did not sign in.
   */
  add({ id, kind = 'document', base = null, title, entry, files, capabilities = [], access = null, movedTo = null, isPublic = false, author = 'Test home', message = 'Create the artifact', created = '2026-11-02T09:00:00Z' }) {
    const artifact = {
      id,
      kind,
      base,
      access: access ?? { role: 'editor', export: true, edit_files: true },
      movedTo,
      isPublic,
      versions: [],
    };
    const map = new Map();
    for (const [path, value] of Object.entries(files)) map.set(path, this.#stored(path, toBuffer(value)));
    this.#push(artifact, { files: map, title, entry, capabilities, author: { name: author }, message, created, changed: [...map.keys()], first: true });
    this.artifacts.set(id, artifact);
    return artifact;
  }

  /** Adds a version as a person would in the interface of the home (a seed, or "a different edit"). */
  addVersion(artifact, { files = null, set = {}, remove = [], title, entry, capabilities, author = 'Dana K.', message = 'Edit in the home', created = null }) {
    const current = this.current(artifact);
    const map = files !== null ? new Map() : new Map(current.files);
    for (const [path, value] of Object.entries(files ?? set)) map.set(path, this.#stored(path, toBuffer(value)));
    for (const path of remove) map.delete(path);
    return this.#push(artifact, {
      files: map,
      title: title ?? current.title,
      entry: entry ?? current.entry,
      capabilities: capabilities ?? current.capabilities,
      author: { name: author },
      message,
      created: created ?? timeString(),
    });
  }

  #stored(path, bytes) {
    return this.normalize !== null && isValidUtf8(bytes) ? toBuffer(this.normalize(path, bytes)) : bytes;
  }

  #versionId(artifact) {
    // An identifier with no meaning for a client (the specification says that a client MUST NOT parse it).
    const digest = createHash('sha256').update(`${artifact.id}#${artifact.versions.length + 1}`).digest('hex');
    return `r${digest.slice(0, 9)}`;
  }

  #push(artifact, { files, title, entry, capabilities, author, message, created, restoredFrom = null }) {
    const parent = artifact.versions.length > 0 ? artifact.versions[artifact.versions.length - 1] : null;
    const changed = [];
    for (const [path, bytes] of files) {
      const before = parent?.files.get(path);
      if (before === undefined || !before.equals(bytes)) changed.push(path);
    }
    if (parent) for (const path of parent.files.keys()) if (!files.has(path)) changed.push(path);
    const record = {
      version: this.#versionId(artifact),
      parent: parent ? parent.version : null,
      created,
      author,
      message,
      changed,
    };
    if (!parent || parent.title !== title) record.title = title;
    if (!parent || parent.entry !== entry) record.entry = entry;
    if (parent ? !sameList(parent.capabilities, capabilities) : capabilities.length > 0) record.capabilities = capabilities;
    if (restoredFrom !== null) record.restored_from = restoredFrom;
    const version = { version: record.version, files, title, entry, capabilities, record };
    artifact.versions.push(version);
    return version;
  }

  get(id) {
    return typeof id === 'string' ? (this.artifacts.get(id) ?? null) : null;
  }

  current(artifact) {
    return artifact.versions[artifact.versions.length - 1];
  }

  version(artifact, id) {
    if (id === undefined || id === null) return this.current(artifact);
    return artifact.versions.find((item) => item.version === id) ?? null;
  }

  /** The descriptor of one version, as the caller sees it. */
  descriptor(artifact, version = this.current(artifact), { access = artifact.access } = {}) {
    const files = [...version.files].map(([path, bytes]) => ({ path, type: mediaTypeOf(path, bytes), size: bytes.length, sha256: sha256Hex(bytes) }));
    return {
      spec: this.spec(),
      id: artifact.id,
      title: version.title,
      kind: artifact.kind,
      ...(artifact.base ? { base: artifact.base } : {}),
      version: version.version,
      updated: version.record.created,
      home: this.home(),
      entry: version.entry,
      files,
      ...(version.files.has('CONTEXT.md') ? { context: 'CONTEXT.md' } : {}),
      ...(version.capabilities.length > 0 ? { capabilities: [...version.capabilities] } : {}),
      ...(access ? { access: { ...access } } : {}),
      ...(artifact.movedTo ? { moved_to: artifact.movedTo } : {}),
    };
  }

  /** The version records, the newest first. */
  history(artifact, { limit, before } = {}) {
    let list = [...artifact.versions].reverse();
    if (before !== undefined && before !== null) {
      const at = list.findIndex((item) => item.version === before);
      if (at === -1) throw new ToolError('not_found', 'This artifact has no version with the identifier in "before".');
      list = list.slice(at + 1);
    }
    const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 50) : 50;
    const page = list.slice(0, max);
    const out = { versions: page.map((item) => item.record) };
    if (list.length > page.length && page.length > 0) out.next = page[page.length - 1].version;
    return out;
  }

  /**
   * artifact_edit, with the check order of the specification (section 7.7), from step 2: the caller already knows
   * that the artifact is there. -> { version (the new version object), normalized (the paths whose stored
   * bytes are not the bytes that the edit gave) }
   */
  edit(artifact, args, { author = { name: 'Test user' } } = {}) {
    const limits = this.limits();
    const current = this.current(artifact);
    const changes = args.changes;

    // 2. May do.
    if (artifact.access.role === 'viewer') throw new ToolError('forbidden', 'Your role on this artifact is viewer. An edit needs the role editor.');
    if (artifact.movedTo) throw new ToolError('forbidden', 'This artifact moved to a different address and is read-only here.');

    // 3. Provided.
    if (changes !== undefined && artifact.access.edit_files === false) {
      throw new ToolError('unsupported', 'This home does not accept file changes for this artifact through the protocol (access.edit_files is false). Send an edit with no "changes".');
    }
    if (Array.isArray(changes) && changes.some((change) => isObject(change) && change.op === 'fetch')) {
      throw new ToolError('unsupported', 'This test home does not provide the "fetch" change.');
    }

    // 4. Arguments.
    if (typeof args.base_version !== 'string') throw new ToolError('invalid_request', '"base_version" is required and is a string.');
    if (!isLine(args.message, 200)) throw new ToolError('invalid_request', '"message" is required: one line of 1 to 200 characters.');
    const given = ['changes', 'title', 'entry', 'capabilities'].filter((name) => args[name] !== undefined);
    if (given.length === 0) throw new ToolError('invalid_request', 'An edit has a minimum of one of "changes", "title", "entry" and "capabilities".');
    if (changes !== undefined && (!Array.isArray(changes) || changes.length === 0)) throw new ToolError('invalid_request', '"changes" is a list with a minimum of one change.');
    if (args.title !== undefined && !isLine(args.title, 200)) throw new ToolError('invalid_request', '"title" has 1 to 200 characters and no control character.');
    if (args.entry !== undefined && pathProblem(args.entry) !== null) throw new ToolError('invalid_request', `"entry" is not a valid path: ${pathProblem(args.entry)}.`);
    if (args.capabilities !== undefined) {
      const list = args.capabilities;
      if (!Array.isArray(list) || list.some((name) => typeof name !== 'string' || !CAPABILITY.test(name)) || new Set(list).size !== list.length) {
        throw new ToolError('invalid_request', '"capabilities" is a list of capability names, each one time.');
      }
    }
    if (args.agent !== undefined && !(isObject(args.agent) && isLine(args.agent.provider, 100) && isLine(args.agent.client, 100) && (args.agent.model === undefined || isLine(args.agent.model, 100)))) {
      throw new ToolError('invalid_request', '"agent" has "provider" and "client", and the optional "model".');
    }

    // 5. base_version.
    if (args.base_version !== current.version) {
      throw new ToolError('conflict', `The artifact changed after the version in "base_version". Read the current version, then make the change again.`, { current_version: current.version });
    }

    // 6. Each change.
    const files = new Map(current.files);
    let entry = args.entry ?? current.entry;
    let restoredFrom = null;
    const normalized = new Set();
    const bad = (index, message) => new ToolError('invalid_edit', message, { change_index: index });
    for (const [index, change] of (changes ?? []).entries()) {
      if (!isObject(change) || typeof change.op !== 'string') throw bad(index, 'A change is an object with "op".');
      if (change.op === 'restore') {
        if (changes.length !== 1) throw bad(index, 'A "restore" is the only change of its edit.');
        const source = typeof change.version === 'string' ? artifact.versions.find((item) => item.version === change.version) : null;
        if (!source) throw new ToolError('not_found', 'This artifact has no version with the identifier of the "restore".');
        files.clear();
        for (const [path, bytes] of source.files) files.set(path, bytes);
        if (args.entry === undefined) entry = source.entry;
        restoredFrom = source.version;
        continue;
      }
      const problem = pathProblem(change.path);
      if (problem !== null) throw bad(index, `The path of the change is not valid: ${problem}.`);
      const path = change.path;
      if (change.op === 'write') {
        const hasContent = change.content !== undefined;
        const hasUpload = change.upload !== undefined;
        if (hasContent === hasUpload) throw bad(index, 'A "write" has exactly one of "content" and "upload".');
        let bytes;
        if (hasUpload) {
          bytes = typeof change.upload === 'string' && this.takeUpload ? this.takeUpload(change.upload) : null;
          if (bytes === null) throw bad(index, 'The home does not accept this "upload" value: it is not an upload of this user that has its bytes and was not used before.');
        } else {
          if (typeof change.content !== 'string') throw bad(index, '"content" is a string.');
          const encoding = change.encoding ?? 'utf8';
          if (encoding === 'utf8') bytes = Buffer.from(change.content, 'utf8');
          else if (encoding === 'base64' && isStrictBase64(change.content)) bytes = Buffer.from(change.content, 'base64');
          else throw bad(index, encoding === 'base64' ? '"content" is not valid base64 (RFC 4648 section 4, with padding).' : '"encoding" is "utf8" or "base64".');
          if (bytes.length > limits.max_inline_bytes) {
            throw new ToolError('too_large', `The content of this "write" has ${bytes.length} bytes. The limit max_inline_bytes of this home is ${limits.max_inline_bytes}. Send a larger file through artifact_upload.`, { change_index: index });
          }
        }
        if (bytes.length > limits.max_file_bytes) throw new ToolError('too_large', `The file is larger than the limit max_file_bytes (${limits.max_file_bytes}).`, { change_index: index });
        const stored = this.#stored(path, bytes);
        if (!stored.equals(bytes)) normalized.add(path);
        else normalized.delete(path);
        files.set(path, stored);
      } else if (change.op === 'replace') {
        const before = files.get(path);
        if (before === undefined) throw bad(index, 'The file of the "replace" is not there.');
        if (!isValidUtf8(before)) throw bad(index, 'A "replace" works only on a file whose bytes are valid UTF-8.');
        if (typeof change.old_text !== 'string' || change.old_text === '' || typeof change.new_text !== 'string') throw bad(index, 'A "replace" has "old_text" (not empty) and "new_text".');
        const text = before.toString('utf8');
        const count = countOccurrences(text, change.old_text);
        if (count !== 1) throw bad(index, `"old_text" occurs ${count} times in the file. It must occur exactly one time. Read the file again.`);
        const at = text.indexOf(change.old_text);
        const bytes = Buffer.from(text.slice(0, at) + change.new_text + text.slice(at + change.old_text.length), 'utf8');
        if (bytes.length > limits.max_file_bytes) throw new ToolError('too_large', `The file is larger than the limit max_file_bytes (${limits.max_file_bytes}).`, { change_index: index });
        const stored = this.#stored(path, bytes);
        if (!stored.equals(bytes)) normalized.add(path);
        files.set(path, stored);
      } else if (change.op === 'delete') {
        if (!files.has(path)) throw bad(index, 'The file of the "delete" is not there.');
        if (path === current.entry && (args.entry === undefined || args.entry === current.entry)) throw bad(index, 'A "delete" of the entry file is not permitted, unless the same edit sets "entry" to a different file.');
        files.delete(path);
        normalized.delete(path);
      } else if (change.op === 'move') {
        const toProblem = pathProblem(change.to);
        if (toProblem !== null) throw bad(index, `"to" is not a valid path: ${toProblem}.`);
        const bytes = files.get(path);
        if (bytes === undefined) throw bad(index, 'The file of the "move" is not there.');
        if (files.has(change.to)) throw bad(index, 'A file is already at "to".');
        if (path === change.to) throw bad(index, '"path" is equal to "to".');
        if (path === entry) throw bad(index, 'A "move" of the entry file is not permitted.');
        if (mediaTypeOf(path, bytes) !== mediaTypeOf(change.to, bytes)) throw bad(index, 'The media type of "to" is different from the media type of "path".');
        files.delete(path);
        files.set(change.to, bytes);
      } else {
        throw bad(index, `This home does not know the change operation ${JSON.stringify(String(change.op).slice(0, 40))}.`);
      }
    }
    if (files.size > limits.max_files) throw new ToolError('too_large', `The version has more files than the limit max_files (${limits.max_files}).`);
    let total = 0;
    for (const bytes of files.values()) total += bytes.length;
    if (total > limits.max_artifact_bytes) throw new ToolError('too_large', `The files are larger than the limit max_artifact_bytes (${limits.max_artifact_bytes}).`);

    const title = args.title ?? current.title;
    const capabilities = args.capabilities ?? current.capabilities;
    if (sameFiles(files, current.files) && title === current.title && entry === current.entry && sameList(capabilities, current.capabilities)) {
      throw new ToolError('invalid_edit', 'The edit changes none of the files, the title, the entry and the capabilities.');
    }

    // 7. Validity of the final state (only the entry checks; see the top of this file).
    const entryBytes = files.get(entry);
    if (entryBytes === undefined) throw new ToolError('invalid_edit', 'The entry file is not in the new version.', { rule: 'K-ENTRY-1' });
    const kind = artifact.base ?? artifact.kind;
    if (kind === 'page' && entry !== 'index.html') throw new ToolError('invalid_edit', 'The entry of a page is index.html.', { rule: 'K-PAGE-1' });
    if (TEXT_ENTRY_KINDS.has(kind) && !isValidUtf8(entryBytes)) throw new ToolError('invalid_edit', 'The entry file is not valid UTF-8.', { rule: 'K-TEXT-1' });

    const recordAuthor = { name: author.name };
    if (isObject(args.agent)) {
      recordAuthor.agent = { provider: args.agent.provider, client: args.agent.client, ...(args.agent.model ? { model: args.agent.model } : {}), verified: false };
    }
    const version = this.#push(artifact, { files, title, entry, capabilities, author: recordAuthor, message: args.message, created: timeString(), restoredFrom });
    return { version, normalized: [...normalized].filter((path) => files.has(path)) };
  }
}
