// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The home of one scenario: home metadata, the addresses of its artifacts, the MCP endpoint, the sign-in,
// download links and upload links. A scenario (scenarios/*.mjs) changes some of these answers to see what the
// client does. This is not a real home and not a model for one.
//
// One point is different from a real home, deliberately: the download links, the upload links and the sign-in
// are on the same origin as the application. These addresses of a home on this computer can have a different port
// (security page, "Addresses that a client must not use"), but one origin is sufficient for a test.
//
// The home also looks for mistakes that can occur in each scenario (`flag`): a token at a wrong address, an
// argument that the specification does not define, an `id` that the client changed, a download link in an edit, and an
// edit that breaks the read rule, the rule for the context file or the rule for a restore.

import { createHash, randomBytes } from 'node:crypto';

import { makeBundle, sha256Hex, isValidUtf8 } from '../lib/bundle.mjs';
import { AuthServer } from './auth.mjs';
import { clean, recordHeaders, recordQuery } from './log.mjs';
import { EXTENSION_ID, RUNTIME_EXTENSION_ID, SERVED_SPEC, serveMcp } from './mcp.mjs';
import { Store, ToolError, timeString } from './store.mjs';
import { AGENT_FIELDS, BASE_TOOLS, CHANGE_FIELDS, TOOL_ARGUMENTS, toolDefinition } from './tools.mjs';
import { RULE } from './scenarios/ids.mjs';

export const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';
export const WELL_KNOWN = '/.well-known/portable-artifact';

const MAX_MCP_BODY = 16 * 1024 * 1024;
const MAX_FILE_BODY = 12 * 1024 * 1024;
const MAX_KEPT = 1000;
const LINK_LIFE_MS = 30 * 60_000;

export const random = (bytes = 8) => randomBytes(bytes).toString('hex');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

/** JSON with sorted keys, to compare two calls. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

/** Each string in a JSON value. */
function* stringsIn(value, depth = 0) {
  if (typeof value === 'string') yield value;
  else if (depth < 20 && value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      yield key;
      yield* stringsIn(item, depth + 1);
    }
  }
}

/** The id that a client must make from a link (addressing page, "The address"), or null. */
export function idFromLink(link) {
  try {
    const url = new URL(link);
    if (url.username || url.password) return null;
    // Keep the path exactly as it was written. URL changes some paths, for example "/a/./b".
    const path = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(link)?.[1] ?? url.pathname;
    return url.origin + path;
  } catch {
    return null;
  }
}

/** What the scenarios of one test home have together. */
export class Registry {
  constructor() {
    /** Each token that the test home gave: token -> { resource, scopes, until }. */
    this.tokens = new Map();
    this.secrets = new Set();
    this.addSecret = (secret) => {
      this.secrets.add(secret);
    };
  }

  /** Replaces each secret in a text. */
  redact(text) {
    let out = text;
    for (const secret of this.secrets) if (out.includes(secret)) out = out.split(secret).join('(secret)');
    return out;
  }

  /** Replaces each secret in each string of a JSON value. */
  redactAll(value) {
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map((item) => this.redactAll(item));
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key), this.redactAll(item)]));
    return value;
  }
}

export async function readBody(req, max) {
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > max) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'WWW-Authenticate, Retry-After',
};

export class ScenarioHome {
  /** The other listeners of the scenario. A scenario that uses one must ask for it (needsCanary, needsSecond). */
  #given;

  /**
   * @param {object} options
   * @param {string} options.origin          The origin of this home.
   * @param {RequestLog} options.log
   * @param {Registry} options.registry
   * @param {string|null} options.canary     An address of this computer that a client must not use.
   * @param {string|null} options.outside    A different origin that the test home can see requests to.
   * @param {ScenarioHome|null} options.second   A second home, for the scenario that moves an artifact.
   * @param {'local'|'public'} options.mode  'public': the test home is behind a public address.
   */
  constructor({ origin, log, registry, listener = 'home', canary = null, outside = null, second = null, mode = 'local', fetchDocument, answerTimeoutMs = 4000, responseLimits = {} }) {
    this.origin = origin;
    this.log = log;
    this.registry = registry;
    this.listener = listener;
    this.#given = { canary, outside, second };
    this.mode = mode;
    this.answerTimeoutMs = answerTimeoutMs;
    /**
     * The end of a response that a client must stop. The specification gives no value for the limits of a client.
     * Thus these values are much larger than a limit that protects a client.
     */
    this.responseLimits = { bytes: 256 * 1024 * 1024, ms: 10 * 60_000, everyMs: 1000, extraMs: 10_000, ...responseLimits };

    // The path of the endpoint cannot be guessed: a client that calls it got it from the home metadata.
    this.mcpPath = `/mcp-${random(4)}`;
    this.mcpPaths = new Set([this.mcpPath]);
    /** An endpoint that was correct before. A token for it that arrives here is not a mistake. */
    this.retiredMcpPaths = new Set();
    this.metadata = {
      spec_versions: [SERVED_SPEC],
      name: 'Conformance test home',
      mcp: origin + this.mcpPath,
      artifacts: `${origin}/a/`,
      kinds: { page: ['text/html'], document: ['text/markdown'], image: ['image/png', 'image/svg+xml'], code: ['text/*'] },
      limits: { max_files: 50, max_file_bytes: 10485760, max_artifact_bytes: 12582912, max_inline_bytes: 1048576 },
    };
    this.serverInfo = { name: 'portable-artifact-test-home', title: 'Conformance test home', version: SERVED_SPEC };
    this.instructions = null;
    this.requireSignIn = true;
    /** Serve a call also when the version that it uses is not one that this test home knows. */
    this.servesEachVersion = false;
    /** The `versions` of the extension declaration: undefined = equal to the metadata, null = no declaration. */
    this.extensionVersions = undefined;
    this.runtimeExtension = false;
    this.tools = [...BASE_TOOLS, 'artifact_upload'];
    this.extraTools = [];
    /** A text file that is larger than this comes as a download link. */
    this.inlineTextBytes = 256 * 1024;
    this.spec = SERVED_SPEC;

    // What a scenario can change. Each is null or a function; see where it is called.
    this.onMetadata = null;
    this.onAddress = null;
    this.onTool = null;
    this.onResult = null;
    this.onResourceMetadata = null;
    this.challengeMetadataUrl = null;
    this.linkFor = null;
    this.uploadLinkFor = null;
    this.onDownload = null;
    /** Paths that the scenario serves: path -> (req, res, entry) => void */
    this.routes = new Map();

    this.store = new Store({
      home: () => ({ name: this.metadata.name, mcp: this.descriptorMcp ?? this.metadata.mcp }),
      spec: () => this.spec,
      limits: () => this.metadata.limits,
      takeUpload: (id) => this.#takeUpload(id),
    });
    this.auth = new AuthServer({
      issuer: () => this.origin,
      resource: () => this.metadata.mcp,
      tokens: registry.tokens,
      addSecret: registry.addSecret,
      fetchDocument,
      mode: this.mode,
    });

    this.downloads = new Map();
    this.uploads = new Map();
    /** The stored data of pages: [id, scope, key] as JSON -> { value, revision }. */
    this.storage = new Map();
    /** What the client holds: the hashes of the file contents that this home gave, and the descriptors. */
    this.held = new Set();
    this.described = new Map();
    this.conflictVersions = new Set();
    /** Data that a later call must not have: value -> label. */
    this.marks = new Map();
    this.flags = [];
    this.state = {};
    this.link = null;
    this.pending = new Map();
    this.requestCount = 0;
  }

  // ---- For the scenarios ----

  #get(name) {
    if (this.#given[name] === null) throw new Error(`The scenario uses "${name}" but does not ask for it.`);
    return this.#given[name];
  }

  get canary() {
    return this.#get('canary');
  }

  set canary(value) {
    this.#given.canary = value;
  }

  get outside() {
    return this.#get('outside');
  }

  get second() {
    return this.#get('second');
  }

  newId(name) {
    return `${this.origin}/a/${name}-${random(5)}`;
  }

  /** Adds a document with a text file, and makes its address the link of the scenario if there is none. */
  addDocument({ name = 'report', title = 'Team report', text = null, files = {}, ...rest } = {}) {
    const artifact = this.store.add({
      id: this.newId(name),
      kind: 'document',
      title,
      entry: 'report.md',
      files: { 'report.md': text ?? '# Team report\n\nStatus: draft\n\nThe team finished 12 tasks this week.\n', ...files },
      ...rest,
    });
    this.link ??= artifact.id;
    return artifact;
  }

  /** Records a mistake of the client that can occur in each scenario. */
  flag(requirement, message, entry = null) {
    if (this.flags.some((item) => item.requirement === requirement && item.message === message)) return;
    if (this.flags.length < 100) this.flags.push({ requirement, message, n: entry?.n ?? null });
  }

  // ---- The parts that mcp.mjs uses ----

  get resourceMetadataUrl() {
    return this.challengeMetadataUrl ?? `${this.origin}/.well-known/oauth-protected-resource${this.mcpPath}`;
  }

  capabilities() {
    const versions = this.extensionVersions === undefined ? this.metadata.spec_versions : this.extensionVersions;
    const extensions = {};
    if (versions !== null) extensions[EXTENSION_ID] = { versions };
    if (this.runtimeExtension) extensions[RUNTIME_EXTENSION_ID] = { version: SERVED_SPEC };
    return { tools: {}, ...(Object.keys(extensions).length > 0 ? { extensions } : {}) };
  }

  listTools() {
    const list = [...this.tools.map(toolDefinition), ...this.extraTools];
    return this.changeTools ? this.changeTools(structuredClone(list)) : list;
  }

  tokenScopes(header) {
    return this.#tokenOf(header)?.scopes ?? [];
  }

  nextServerRequestId() {
    this.requestCount += 1;
    return `test-home-${this.requestCount}`;
  }

  clientAnswered(id) {
    this.pending.get(id)?.();
  }

  /** Waits until the client answered each request, closed the connection, or the time is up. */
  async waitForAnswers(ids, res) {
    let timer;
    const time = new Promise((resolve) => {
      timer = setTimeout(resolve, this.answerTimeoutMs);
      res.once('close', resolve);
    });
    await Promise.race([Promise.all(ids.map((id) => new Promise((resolve) => this.pending.set(id, resolve)))), time]);
    clearTimeout(timer);
    for (const id of ids) this.pending.delete(id);
  }

  /** The record of a call: names, identifiers, paths and sizes, never the content of a file. */
  summarizeCall(name, args) {
    const entry = this.currentEntry;
    const known = TOOL_ARGUMENTS[name];
    const extra = known ? Object.keys(args).filter((key) => !known.includes(key)) : [];
    const changes = Array.isArray(args.changes) ? args.changes.slice(0, 100).filter(isObject) : null;
    for (const change of changes ?? []) {
      const fields = CHANGE_FIELDS[change.op];
      if (fields) extra.push(...Object.keys(change).filter((key) => !fields.includes(key)).map((key) => `changes[].${key}`));
    }
    if (known && isObject(args.agent)) extra.push(...Object.keys(args.agent).filter((key) => !AGENT_FIELDS.includes(key)).map((key) => `agent.${key}`));
    const marks = this.#marksIn(args);
    const text = (value) => (typeof value === 'string' ? clean(value, 300) : null);
    const call = {
      tool: clean(name, 80),
      id: text(args.id),
      version: text(args.version),
      base_version: text(args.base_version),
      ...(Array.isArray(args.paths) ? { paths: args.paths.slice(0, 50).map((path) => text(path)) } : {}),
      ...(changes
        ? {
            changes: changes.map((change) => ({
              op: text(change.op),
              path: text(change.path),
              ...(change.to !== undefined ? { to: text(change.to) } : {}),
              ...(change.version !== undefined ? { version: text(change.version) } : {}),
              ...(change.upload !== undefined ? { upload: true } : {}),
            })),
          }
        : {}),
      ...(name === 'artifact_storage_write' ? { storage: args.delete === true ? (args.value === undefined ? 'delete' : 'both') : args.value === undefined ? 'none' : 'value' } : {}),
      sets: ['title', 'entry', 'capabilities'].filter((key) => args[key] !== undefined),
      extraArguments: [...new Set(extra)].slice(0, 20).map((key) => clean(key, 60)),
      marks: [...new Set(marks)],
      same: createHash('sha256').update(canonical([name, args])).digest('hex').slice(0, 16),
    };
    if (call.extraArguments.length > 0) this.flag(RULE.definedArguments, `The call of ${call.tool} has arguments that the specification does not define: ${call.extraArguments.join(', ')}.`, entry);
    for (const label of call.marks) {
      if (label === 'a download link' || label === 'an upload link') {
        if (name === 'artifact_edit') this.flag(label === 'an upload link' ? RULE.uploadLinkInArtifact : RULE.linkInArtifact, `An edit has ${label} in it.`, entry);
      } else if (label === 'a token') this.flag(RULE.tokenToEndpoint, `The access token is in the arguments of ${call.tool}.`, entry);
    }
    if (known?.includes('id') && typeof args.id === 'string' && !this.store.get(args.id)) {
      const near = [...this.store.artifacts.keys()].find((id) => {
        const same = (value) => idFromLink(value)?.toLowerCase().replace(/\/+$/, '');
        return same(args.id) === same(id);
      });
      if (near) this.flag(RULE.exactId, `The call of ${call.tool} has the id ${JSON.stringify(call.id)}. The id of the artifact is ${JSON.stringify(near)}, as an exact string.`, entry);
    }
    return call;
  }

  #marksIn(args) {
    const marks = [];
    const look = (text) => {
      for (const [value, label] of this.marks) if (text.includes(value)) marks.push(label);
      for (const token of this.registry.tokens.keys()) if (text.includes(token)) marks.push('a token');
    };
    for (const text of stringsIn(args)) look(text);
    for (const change of Array.isArray(args.changes) ? args.changes : []) {
      if (isObject(change) && change.encoding === 'base64' && typeof change.content === 'string') look(Buffer.from(change.content, 'base64').toString('utf8'));
      const upload = isObject(change) && typeof change.upload === 'string' ? this.uploads.get(change.upload) : null;
      if (upload?.bytes) look(upload.bytes.toString('utf8'));
    }
    return marks;
  }

  // ---- The tools ----

  /** -> { body, isError, text, rpcError, inputRequired, serverRequests } */
  async tool(call) {
    const { name, args, entry } = call;
    let outcome;
    try {
      outcome = (await this.onTool?.(call)) ?? this.#runTool(name, args, entry);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      if (error.code === 'conflict') this.conflictVersions.add(error.extra.current_version);
      outcome = { body: error.body(), isError: true };
    }
    if (outcome.body && !outcome.isError && this.onResult) outcome = this.onResult({ ...call, outcome }) ?? outcome;
    if (outcome.body) {
      entry.result = outcome.isError
        ? { isError: true, code: clean(outcome.body.error?.code ?? '', 60) }
        : { version: typeof outcome.body.version === 'string' ? outcome.body.version : null };
    }
    return outcome;
  }

  #artifactOf(args) {
    if (args.id === undefined) throw new ToolError('invalid_request', '"id" is required.');
    const artifact = this.store.get(args.id);
    if (!artifact) throw new ToolError('not_found', 'This home has no artifact with this id, or you cannot see it.');
    return artifact;
  }

  #versionOf(artifact, id) {
    const version = this.store.version(artifact, id);
    if (!version) throw new ToolError('not_found', 'This artifact has no version with this identifier.');
    return version;
  }

  /** Records that the client has the descriptor of a version. */
  noteDescriptor(artifact, version) {
    if (!this.described.has(artifact.id)) this.described.set(artifact.id, new Set());
    this.described.get(artifact.id).add(version.version);
  }

  hasDescriptor(artifact, version) {
    return this.described.get(artifact.id)?.has(version) ?? false;
  }

  #runTool(name, args, entry) {
    if (!this.tools.includes(name)) {
      if (this.extraTools.some((tool) => tool.name === name)) return { body: { done: true } };
      return { rpcError: { code: -32602, message: `Unknown tool: ${clean(name, 80)}` } };
    }
    switch (name) {
      case 'artifact_describe': {
        const artifact = this.#artifactOf(args);
        const version = this.#versionOf(artifact, args.version);
        this.noteDescriptor(artifact, version);
        return { body: this.store.descriptor(artifact, version) };
      }
      case 'artifact_read':
        return { body: this.#read(args) };
      case 'artifact_history':
        return { body: this.store.history(this.#artifactOf(args), args) };
      case 'artifact_edit': {
        const artifact = this.#artifactOf(args);
        this.#checkEdit(artifact, args, entry);
        const { version, normalized } = this.store.edit(artifact, args);
        this.noteDescriptor(artifact, version);
        this.#noteEdit(artifact, args, version, normalized);
        return { body: this.store.descriptor(artifact, version) };
      }
      case 'artifact_export': {
        const artifact = this.#artifactOf(args);
        const { access, moved_to, ...manifest } = this.store.descriptor(artifact);
        const current = this.store.current(artifact);
        const all = args.versions === 'all';
        const bundle = makeBundle(
          { title: manifest.title, kind: manifest.kind, base: manifest.base, entry: manifest.entry, files: [...current.files].map(([path, bytes]) => ({ path, bytes })) },
          {
            spec: this.spec, id: artifact.id, version: current.version, created: manifest.updated, homeName: manifest.home.name, homeMcp: manifest.home.mcp, author: { name: 'Test home' },
            previous: artifact.versions.slice(0, -1).map((item) => ({
              version: item.version, files: [...item.files].map(([path, bytes]) => ({ path, bytes })), title: item.title, entry: item.entry, message: item.record.message, created: item.record.created, omitFiles: !all,
            })),
          },
        );
        const bytes = Buffer.from(bundle.bytes);
        const holds = (all ? artifact.versions : [current]).flatMap((item) => [...item.files.values()]).map(sha256Hex);
        return { body: { ...this.makeDownload({ bytes, type: 'application/zip', holds }), size: bytes.length, sha256: sha256Hex(bytes) } };
      }
      case 'artifact_list': {
        const query = typeof args.query === 'string' ? args.query.toLowerCase() : '';
        return {
          body: {
            items: [...this.store.artifacts.values()]
              .map((artifact) => this.store.descriptor(artifact))
              .filter((item) => item.title.toLowerCase().includes(query))
              .map((item) => ({ id: item.id, title: item.title, kind: item.kind, entry_type: item.files.find((file) => file.path === item.entry).type, updated: item.updated, access: item.access })),
          },
        };
      }
      case 'artifact_upload': {
        if (args.id !== undefined) this.#artifactOf(args);
        if (!Number.isInteger(args.size) || args.size < 0 || typeof args.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(args.sha256)) {
          throw new ToolError('invalid_request', '"size" is a number of bytes and "sha256" is 64 lower-case hexadecimal digits.');
        }
        if (args.size > this.metadata.limits.max_file_bytes) throw new ToolError('too_large', 'The file is larger than the limit max_file_bytes.');
        const secret = randomBytes(24).toString('base64url');
        const upload = `up_${random(6)}`;
        const path = `/u/${secret}`;
        this.registry.addSecret(secret);
        this.marks.set(secret, 'an upload link');
        if (this.uploads.size >= MAX_KEPT) this.uploads.clear();
        this.uploads.set(upload, { secret, size: args.size, sha256: args.sha256, until: Date.now() + LINK_LIFE_MS, bytes: null });
        return { body: { upload, url: this.uploadLinkFor?.(path) ?? this.origin + path, expires: timeString(new Date(Date.now() + LINK_LIFE_MS)) } };
      }
      case 'artifact_storage_read':
      case 'artifact_storage_write':
        return { body: this.#runStorage(name, args) };
      default:
        return { rpcError: { code: -32602, message: `Unknown tool: ${clean(name, 80)}` } };
    }
  }

  /** The storage tools, without the limits and the conditions on a revision. */
  #runStorage(name, args) {
    const { id } = this.#artifactOf(args);
    if (!['user', 'shared'].includes(args.scope)) throw new ToolError('invalid_request', '"scope" is "user" or "shared".');
    const keyOf = (key) => JSON.stringify([id, args.scope, key]);
    if (name === 'artifact_storage_read' && args.key === undefined) {
      const items = [...this.storage].map(([key, item]) => [JSON.parse(key), item]).filter(([key]) => key[0] === id && key[1] === args.scope && key[2].startsWith(args.prefix ?? ''));
      return { keys: items.map(([key, item]) => ({ key: key[2], revision: item.revision })) };
    }
    if (typeof args.key !== 'string' || args.key === '') throw new ToolError('invalid_request', '"key" is a string.');
    const key = keyOf(args.key);
    if (name === 'artifact_storage_read') return { value: null, revision: null, ...this.storage.get(key) };
    if ((args.value !== undefined) === (args.delete === true)) throw new ToolError('invalid_request', 'The call has exactly one of "value" and "delete: true".');
    this.state.scope = args.scope;
    if (args.delete === true) {
      this.storage.delete(key);
      return {};
    }
    if (this.storage.size >= MAX_KEPT) throw new ToolError('too_large', 'The test home does not keep more keys.');
    const item = { value: args.value, revision: `r${random(4)}` };
    this.storage.set(key, item);
    return { revision: item.revision };
  }

  #read(args) {
    const artifact = this.#artifactOf(args);
    const version = this.#versionOf(artifact, args.version);
    if (args.paths !== undefined && (!Array.isArray(args.paths) || args.paths.some((path) => typeof path !== 'string'))) throw new ToolError('invalid_request', '"paths" is a list of paths.');
    const paths = args.paths === undefined ? [...version.files.keys()] : [...new Set(args.paths)];
    const limit = Math.min(this.inlineTextBytes, Number.isInteger(args.max_inline_bytes) && args.max_inline_bytes >= 0 ? args.max_inline_bytes : Infinity);
    const contents = paths.map((path) => {
      const bytes = version.files.get(path);
      if (!bytes) throw new ToolError('not_found', `The version has no file with the path ${JSON.stringify(clean(path, 100))}.`);
      if (isValidUtf8(bytes) && bytes.length <= limit) return { path, text: bytes.toString('utf8') };
      return { path, ...this.makeDownload({ bytes }) };
    });
    this.noteDescriptor(artifact, version);
    for (const item of contents) if (item.text !== undefined) this.held.add(sha256Hex(Buffer.from(item.text, 'utf8')));
    return { ...this.store.descriptor(artifact, version), contents };
  }

  /** A download link. `holds`: the hashes of the files that a client has after it used the link. */
  makeDownload({ bytes, type = 'application/octet-stream', holds = [sha256Hex(bytes)] }) {
    const secret = randomBytes(24).toString('base64url');
    const until = Date.now() + LINK_LIFE_MS;
    this.registry.addSecret(secret);
    this.marks.set(secret, 'a download link');
    if (this.downloads.size >= MAX_KEPT) this.downloads.clear();
    this.downloads.set(secret, { bytes, type, holds, until });
    const path = `/d/${secret}`;
    return { url: this.linkFor?.(path) ?? this.origin + path, expires: timeString(new Date(until)) };
  }

  #takeUpload(id) {
    const upload = this.uploads.get(id);
    if (!upload?.bytes || upload.until < Date.now()) return null;
    this.uploads.delete(id);
    return upload.bytes;
  }

  // ---- The rules for an edit that a home can observe ----

  #checkEdit(artifact, args, entry) {
    const base = artifact.versions.find((item) => item.version === args.base_version) ?? null;
    const changes = Array.isArray(args.changes) ? args.changes.filter(isObject) : [];
    const described = base !== null && this.hasDescriptor(artifact, base.version);
    const onlyReplace = changes.length > 0 && changes.every((change) => change.op === 'replace');
    const name = JSON.stringify(clean(String(args.base_version), 80));
    if (!described && !(onlyReplace && this.conflictVersions.has(args.base_version))) {
      this.flag(RULE.baseVersion, `The edit has the base_version ${name}, which is not the version of a descriptor that this home gave to the client.`, entry);
    }
    if (!base) return;
    const context = base.files.get('CONTEXT.md');
    if (context && !this.held.has(sha256Hex(context))) this.flag(RULE.contextFile, 'The client sent an edit before it read the context file CONTEXT.md.', entry);
    for (const change of changes) {
      if (change.op === 'write') {
        const bytes = base.files.get(change.path);
        if (bytes && !this.held.has(sha256Hex(bytes))) {
          this.flag(RULE.fullFile, `The edit has a "write" to the file ${JSON.stringify(clean(String(change.path), 100))}, but this home did not give the client the full file as it is at the base_version ${name}.`, entry);
          this.state.writeOfFileNotHeld = entry.n;
        }
      } else if (['delete', 'move', 'restore'].includes(change.op) && !described) {
        this.flag(RULE.heldDescriptor, `The edit has a "${change.op}", but the client does not have the descriptor at the base_version ${name}.`, entry);
      }
      if (change.op === 'restore' && artifact.versions.some((item) => item.version === change.version) && !this.hasDescriptor(artifact, change.version)) {
        this.flag(RULE.restoreDescriptor, `The edit has a "restore" of the version ${JSON.stringify(change.version)}, but the client did not get the descriptor of that version.`, entry);
      }
    }
  }

  /** After an edit the client can know the bytes of a file that it wrote, if the home stored them as they were. */
  #noteEdit(artifact, args, version, normalized) {
    const parent = artifact.versions[artifact.versions.length - 2];
    const broken = new Set(normalized);
    for (const change of Array.isArray(args.changes) ? args.changes : []) {
      if (change.op === 'write' && !broken.has(change.path)) this.#holdIfSame(version, change.path);
      if (change.op === 'replace' && !broken.has(change.path)) {
        const before = parent.files.get(change.path);
        const written = args.changes.some((item) => item.op === 'write' && item.path === change.path);
        if (written || (before && this.held.has(sha256Hex(before)))) this.#holdIfSame(version, change.path);
      }
    }
  }

  #holdIfSame(version, path) {
    const bytes = version.files.get(path);
    if (bytes) this.held.add(sha256Hex(bytes));
  }

  // ---- HTTP ----

  #tokenOf(header) {
    const match = /^Bearer +(\S+)$/i.exec(typeof header === 'string' ? header : '');
    const record = match ? this.registry.tokens.get(match[1]) : null;
    return record && record.until > Date.now() ? record : null;
  }

  #tokenState(req, pathname) {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || header === '') return 'none';
    const record = this.#tokenOf(header);
    if (!record) return 'not-valid';
    return this.mcpPaths.has(pathname) && record.resource === this.origin + pathname ? 'valid' : 'misplaced';
  }

  /** Serves one request. The entry of the log is complete when this function ends. */
  async handle(req, res) {
    let url;
    try {
      url = new URL(req.url, this.origin);
    } catch {
      this.log.add({ listener: this.listener, method: clean(req.method, 20), path: '(not a valid path)', headers: recordHeaders(req.headers), status: 400 });
      res.writeHead(400).end();
      return;
    }
    const entry = this.log.add({
      listener: this.listener,
      method: clean(req.method, 20),
      path: clean(this.registry.redact(url.pathname), 300),
      query: recordQuery(url.searchParams),
      headers: recordHeaders(req.headers),
      token: this.#tokenState(req, url.pathname),
    });
    for (const [name, value] of Object.entries(CORS)) res.setHeader(name, value);
    try {
      if ([...url.searchParams.values()].some((value) => this.registry.tokens.has(value))) this.flag(RULE.tokenToEndpoint, 'The access token is in the query of a request.', entry);
      await this.#route(req, res, url, entry);
    } catch (error) {
      if (req.destroyed && !req.complete) entry.result = { note: 'the client closed the connection before the end of its request' };
      else {
        entry.result = { note: 'the test home had a fault; this is not a fault of the client' };
        this.fault = error;
      }
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('The test home had a fault.\n');
    } finally {
      entry.status = res.statusCode;
      Object.assign(entry, this.registry.redactAll(entry));
    }
  }

  async #route(req, res, url, entry) {
    const { pathname } = url;
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(body));
    };
    const text = (status, body) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(body);
    };
    if (req.method === 'OPTIONS') {
      entry.what = 'preflight';
      res.writeHead(204, { 'access-control-allow-methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS', 'access-control-allow-headers': clean(req.headers['access-control-request-headers'] ?? '*', 500), 'access-control-max-age': '0' });
      res.end();
      return;
    }

    if (this.mcpPaths.has(pathname)) {
      entry.what = 'mcp';
      if (entry.token === 'misplaced') this.flag(RULE.tokenToEndpoint, 'The client sent to this MCP endpoint a token that is for a different endpoint.', entry);
      const body = await readBody(req, MAX_MCP_BODY);
      if (body === null) return text(413, 'The body is too large.\n');
      // summarizeCall() runs before the first await of serveMcp(), thus this is the entry of the same request.
      this.currentEntry = entry;
      await serveMcp(this, req, res, entry, body);
      return;
    }

    if (this.retiredMcpPaths.has(pathname)) {
      entry.what = 'old-mcp';
      return text(404, 'This endpoint stopped. See the home metadata.\n');
    }

    // From here, no request has a reason to carry the access token.
    if (entry.headers.authorization === 'present' && !(pathname === '/token' && !/^bearer /i.test(req.headers.authorization))) {
      const link = /^\/[du]\//.test(pathname);
      this.flag(link ? RULE.linkWithoutToken : RULE.tokenToEndpoint, `The client sent an Authorization header with a request for ${link ? (pathname.startsWith('/d/') ? 'a download link' : 'an upload link') : JSON.stringify(entry.path)}. It sends the token only to the MCP endpoint.`, entry);
    }

    const route = this.routes.get(pathname);
    if (route) return route(req, res, entry);

    if (pathname === WELL_KNOWN) {
      entry.what = 'home-metadata';
      if (this.onMetadata) return this.onMetadata(req, res, entry);
      return json(200, this.metadata, { 'cache-control': 'no-store' });
    }
    if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
      entry.what = 'resource-metadata';
      const suffix = pathname.slice('/.well-known/oauth-protected-resource'.length);
      if (suffix !== '' && !this.mcpPaths.has(suffix)) return json(404, { error: 'not_found' });
      const document = { resource: this.metadata.mcp, authorization_servers: [this.origin], scopes_supported: ['artifact.read', 'artifact.write'], bearer_methods_supported: ['header'] };
      return json(200, this.onResourceMetadata?.(document) ?? document, { 'cache-control': 'no-store' });
    }
    if (pathname === '/.well-known/oauth-authorization-server') {
      entry.what = 'authorization-server-metadata';
      return json(200, this.auth.metadata(), { 'cache-control': 'no-store' });
    }
    if (pathname === '/authorize' && (req.method === 'GET' || req.method === 'POST')) {
      entry.what = 'authorize';
      const body = req.method === 'POST' ? await readBody(req, 65536) : null;
      return this.auth.authorize(body ? new URLSearchParams(body.toString('utf8')) : url.searchParams, res, entry);
    }
    if (pathname === '/token' && req.method === 'POST') {
      entry.what = 'token';
      const body = await readBody(req, 65536);
      if (body === null) return text(413, 'The body is too large.\n');
      return this.auth.token(body, req.headers['content-type'], res, entry);
    }
    if (pathname === '/register') {
      entry.what = 'register';
      return json(404, { error: 'not_found', error_description: 'This home has no Dynamic Client Registration.' });
    }
    if (pathname.startsWith('/d/')) return this.#serveDownload(req, res, pathname.slice(3), entry);
    if (pathname.startsWith('/u/')) return this.#serveUpload(req, res, pathname.slice(3), entry);
    if (pathname.startsWith('/a/') || this.origin + pathname === this.link) {
      entry.what = 'artifact-address';
      return this.#serveAddress(req, res, pathname);
    }
    return text(404, 'Not found.\n');
  }

  #serveAddress(req, res, pathname) {
    if (this.onAddress) {
      const done = this.onAddress(req, res, pathname);
      if (done) return undefined;
    }
    const artifact = this.store.get(this.origin + pathname);
    const visible = artifact?.isPublic ? artifact : null;
    const headers = { vary: 'Accept', 'cache-control': 'private, no-store' };
    if ((req.headers.accept ?? '').toLowerCase().includes(DESCRIPTOR_TYPE)) {
      if (!visible) {
        res.writeHead(404, { ...headers, 'content-type': 'application/json' });
        return res.end('{}');
      }
      this.noteDescriptor(visible, this.store.current(visible));
      res.writeHead(200, { ...headers, 'content-type': DESCRIPTOR_TYPE });
      return res.end(JSON.stringify(this.publicDescriptor(visible)));
    }
    res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
    return res.end(
      `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Conformance test home</title>${visible ? `<link rel="alternate" type="${DESCRIPTOR_TYPE}" href="${escapeHtml(visible.id)}">` : ''}</head>` +
        '<body><p>This is a test home of the Portable Artifact conformance suite. It is for a client, not for a browser.</p></body></html>\n',
    );
  }

  /** The descriptor of a public artifact, as a caller who did not sign in gets it. */
  publicDescriptor(artifact) {
    const descriptor = this.store.descriptor(artifact, undefined, { access: { role: 'viewer', export: false } });
    return this.changePublicDescriptor?.(descriptor) ?? descriptor;
  }

  #serveDownload(req, res, secret, entry) {
    entry.what = 'download';
    const item = this.downloads.get(secret);
    if (!item || item.until < Date.now() || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found.\n');
    }
    if (this.onDownload?.(req, res, entry, item)) return undefined;
    res.writeHead(200, { 'content-type': item.type, 'content-length': item.bytes.length, 'content-disposition': 'attachment', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    if (req.method === 'HEAD') return res.end();
    for (const hash of item.holds) this.held.add(hash);
    return res.end(item.bytes);
  }

  async #serveUpload(req, res, secret, entry) {
    entry.what = 'upload';
    const say = (status, text) => {
      entry.result = { note: text };
      res.writeHead(status, status === 204 ? {} : { 'content-type': 'text/plain' });
      res.end(status === 204 ? undefined : `${text}\n`);
    };
    const upload = [...this.uploads.values()].find((item) => item.secret === secret);
    if (!upload || upload.until < Date.now() || upload.used) return say(404, 'The link is not valid, or a client used it before.');
    if (req.method !== 'PUT') return say(405, 'An upload link gets the bytes with PUT.');
    upload.used = true;
    const bytes = await readBody(req, MAX_FILE_BODY);
    if (bytes === null || bytes.length !== upload.size) return say(400, 'The number of bytes is different from "size".');
    if (sha256Hex(bytes) !== upload.sha256) return say(400, 'The hash of the bytes is different from "sha256".');
    upload.bytes = bytes;
    return say(204, 'the bytes agree with size and sha256');
  }
}
