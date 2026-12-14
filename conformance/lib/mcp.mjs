// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// A small MCP client, written by hand on global fetch, for the two MCP revisions that the specification names
// (page "Architecture"): the baseline revision 2026-07-28 and the legacy revision 2025-11-25, on Streamable HTTP.
//
// It is a tool for tests, so it is different from an ordinary client:
// - It never follows a redirect.
// - It never throws on an HTTP status or on a JSON-RPC error. The caller reads them from the result.
//   It throws McpTransportError only when no HTTP answer came at all (no connection, or no complete answer in time).
// - It sends the access token only to the endpoint it was made for.
// - It keeps a record of what it sent, without the token, so that a test can show it to a person.
// - Every byte that comes back is hostile: the size of a body and the time of a request have limits.

import { refusedDestination } from './public-address.mjs';

export const BASELINE_REVISION = '2026-07-28';
export const LEGACY_REVISION = '2025-11-25';
export const EXTENSION_ID = 'org.portableartifact/artifact';
export const WIRE_VERSION = '0.2';

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

export const DEFAULT_CLIENT_INFO = Object.freeze({ name: 'portable-artifact-conformance', version: '0.2.0' });

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_TOOL_PAGES = 50;
const MAX_TOOLS = 10_000;
const MAX_JSON_LEVELS = 1000;
const REDACTED = '(present)';
// What a home asks for with a request of its own in an answer (legacy revision). The specification (page "Architecture") says that a
// client treats such a request as a failed call.
const INPUT_REQUEST_METHODS = new Set(['sampling/createMessage', 'elicitation/create', 'roots/list']);

/** No HTTP answer came: the connection failed, or the answer was not complete in time. */
export class McpTransportError extends Error {
  constructor(message, { code = null, timedOut = false } = {}) {
    super(message);
    this.name = 'McpTransportError';
    this.code = code;
    this.timedOut = timedOut;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isInputRequest(message) {
  return isObject(message) && Object.hasOwn(message, 'id') && INPUT_REQUEST_METHODS.has(message.method);
}

/** Text of an error of fetch, for a message: with no credential that was sent, on one line, with a limit. */
function errorDetail(detail, headers) {
  let text = String(detail);
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (/^(authorization|proxy-authorization|cookie)$/i.test(name) && typeof value === 'string' && value !== '') text = text.replaceAll(value, REDACTED);
  }
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 300);
}

/**
 * JSON.parse for text that a home sent. It throws SyntaxError also when arrays and objects are more than 1000 levels
 * deep: some megabytes of "[" use all the memory of the process, and JSON.stringify of such a value throws.
 */
export function parseJson(text) {
  let level = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1; // a backslash: the next character is a part of the string
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      level += 1;
      if (level > MAX_JSON_LEVELS) throw new SyntaxError(`The JSON has more than ${MAX_JSON_LEVELS} levels.`);
    } else if (c === 0x5d || c === 0x7d) level -= 1;
  }
  return JSON.parse(text);
}

function addressForMessage(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return 'the address';
  }
}

/**
 * One HTTP exchange with limits. No redirect is followed, no cookie or other credential is added.
 *
 * boundedFetch(url, { method, headers, body, timeoutMs, maxBytes, fetch, onHead })
 *   -> { status, headers (a Headers object), bytes (a Buffer), tooLarge, stoppedEarly }
 *
 * onHead({ status, headers }) can return a function that gets each chunk of the body (a Uint8Array). When that
 * function returns true, the rest of the body is not read.
 * Throws McpTransportError when there is no connection or when the answer is not complete in timeoutMs.
 */
export async function boundedFetch(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = 1024 * 1024,
    fetch: fetchImpl = globalThis.fetch,
    onHead,
  } = options;
  const refused = await refusedDestination(new URL(url));
  if (refused !== null) throw new McpTransportError(refused);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  let stoppedEarly = false;
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    const sink = onHead ? onHead({ status: response.status, headers: response.headers }) : null;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (total + value.byteLength > maxBytes) {
            tooLarge = true;
            break;
          }
          total += value.byteLength;
          chunks.push(value);
          if (typeof sink === 'function' && sink(value) === true) {
            stoppedEarly = true;
            break;
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    }
    return { status: response.status, headers: response.headers, bytes: Buffer.concat(chunks), tooLarge, stoppedEarly };
  } catch (error) {
    if (error instanceof McpTransportError) throw error;
    const where = addressForMessage(url);
    if (timedOut) {
      throw new McpTransportError(`No complete answer came from ${where} in ${timeoutMs} ms.`, { timedOut: true });
    }
    const code = error?.cause?.code ?? error?.code ?? null;
    const detail = code ?? error?.cause?.message ?? error?.message ?? 'unknown error';
    throw new McpTransportError(`The request to ${where} failed: ${errorDetail(detail, headers)}.`, { code });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parses a WWW-Authenticate header value (RFC 9110, RFC 6750).
 * -> null when there is no value or no challenge in it; if not,
 *    { scheme, params, token68, duplicates, challenges, raw }
 * The top-level fields are those of the Bearer challenge, or of the first challenge when there is no Bearer one.
 * Parameter names are in lower case. `challenges` has each challenge of the header in order.
 */
export function parseWwwAuthenticate(value) {
  if (typeof value !== 'string') return null;
  const input = value.slice(0, 16 * 1024);
  const n = input.length;
  const isSpace = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  const isWordChar = (c) => /[A-Za-z0-9!#$%&'*+\-.^_`|~/:]/.test(c);
  const challenges = [];
  let current = null;
  let i = 0;
  while (i < n) {
    let comma = false;
    while (i < n && (isSpace(input[i]) || input[i] === ',')) {
      if (input[i] === ',') comma = true;
      i += 1;
    }
    if (i >= n) break;
    const start = i;
    while (i < n && isWordChar(input[i])) i += 1;
    if (i === start) {
      i += 1; // a character that fits nowhere
      continue;
    }
    const word = input.slice(start, i);
    let j = i;
    while (j < n && isSpace(input[j])) j += 1;
    const fresh = current !== null && current.token68 === null && Object.keys(current.params).length === 0;
    if (j < n && input[j] === '=') {
      let k = j + 1;
      while (k < n && isSpace(input[k])) k += 1;
      const hasValue = k < n && input[k] !== '=' && input[k] !== ',';
      if (hasValue && current !== null) {
        let text = '';
        if (input[k] === '"') {
          k += 1;
          while (k < n && input[k] !== '"') {
            if (input[k] === '\\' && k + 1 < n) k += 1;
            text += input[k];
            k += 1;
          }
          i = Math.min(k + 1, n);
        } else {
          const from = k;
          while (k < n && !isSpace(input[k]) && input[k] !== ',') k += 1;
          text = input.slice(from, k);
          i = k;
        }
        const name = word.toLowerCase();
        if (name === '__proto__') continue;
        if (Object.hasOwn(current.params, name)) current.duplicates.push(name);
        else current.params[name] = text;
        continue;
      }
      if (!hasValue && fresh && !comma) {
        let e = j;
        while (e < n && input[e] === '=') e += 1;
        current.token68 = word + input.slice(j, e);
        i = e;
        continue;
      }
      if (current !== null) {
        const name = word.toLowerCase();
        if (name !== '__proto__' && !Object.hasOwn(current.params, name)) current.params[name] = '';
        i = j + 1;
        continue;
      }
    } else if (fresh && !comma) {
      current.token68 = word;
      continue;
    }
    current = { scheme: word, params: {}, token68: null, duplicates: [] };
    challenges.push(current);
  }
  if (challenges.length === 0) return null;
  const chosen = challenges.find((c) => c.scheme.toLowerCase() === 'bearer') ?? challenges[0];
  return {
    scheme: chosen.scheme,
    params: chosen.params,
    token68: chosen.token68,
    duplicates: chosen.duplicates,
    challenges,
    raw: value,
  };
}

/**
 * The value of an Mcp-Name or Mcp-Param-* header (baseline revision). A value that is not plain visible ASCII,
 * that starts or ends with a space, or that looks like the marker itself goes as =?base64?...?=.
 */
export function encodeMcpHeaderValue(value) {
  const text = String(value);
  const plain = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/.test(text) && !/^=\?base64\?.*\?=$/.test(text);
  return plain ? text : `=?base64?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

/**
 * Incremental reader of a text/event-stream body. push(text) gives the events that are complete.
 * An event is { event, data, id }. Lines that start with ":" are comments and are dropped.
 */
export class SseParser {
  #pending = []; // the parts of a line that has no end yet
  #heldCr = false; // the last chunk ended with CR: it can be the first half of CRLF
  #data = [];
  #event = '';
  #id = null;
  #first = true;
  /** True when the stream ended inside an event (no blank line after its last line). */
  unfinished = false;

  push(text) {
    let chunk = text;
    if (this.#first && chunk.length > 0) {
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      this.#first = false;
    }
    if (this.#heldCr) chunk = `\r${chunk}`;
    this.#heldCr = chunk.endsWith('\r');
    if (this.#heldCr) chunk = chunk.slice(0, -1);
    const events = [];
    const lineEnd = /\r\n|\n|\r/g;
    let from = 0;
    // Only the new chunk is searched, and the parts of a line are joined one time: a line of many megabytes that
    // comes in small chunks must not cost more than its length.
    for (let match = lineEnd.exec(chunk); match !== null; match = lineEnd.exec(chunk)) {
      const event = this.#line(this.#takePending(chunk.slice(from, match.index)));
      from = match.index + match[0].length;
      if (event) events.push(event);
    }
    if (from < chunk.length) this.#pending.push(chunk.slice(from));
    return events;
  }

  /** Call at the end of the stream. Gives the events that a final CR completed. */
  end() {
    const events = [];
    if (this.#heldCr) {
      this.#heldCr = false;
      const event = this.#line(this.#takePending(''));
      if (event) events.push(event);
    }
    this.unfinished = this.#pending.length > 0 || this.#data.length > 0;
    return events;
  }

  #takePending(rest) {
    if (this.#pending.length === 0) return rest;
    const line = this.#pending.join('') + rest;
    this.#pending = [];
    return line;
  }

  #line(line) {
    if (line === '') {
      const data = this.#data;
      const event = { event: this.#event || 'message', data: data.join('\n'), id: this.#id };
      this.#data = [];
      this.#event = '';
      return data.length > 0 ? event : null;
    }
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.#data.push(value);
    else if (field === 'event') this.#event = value;
    else if (field === 'id' && !value.includes('\0')) this.#id = value;
    return null;
  }
}

function isRpcResponse(message) {
  return isObject(message) && (Object.hasOwn(message, 'result') || isObject(message.error));
}

function isResponseFor(message, id) {
  return id !== null && id !== undefined && isRpcResponse(message) && message.id === id;
}

function mediaType(headers) {
  const value = headers.get('content-type');
  if (typeof value !== 'string') return null;
  return value.split(';')[0].trim().toLowerCase() || null;
}

function isVisibleAscii(value) {
  return typeof value === 'string' && /^[\x21-\x7e]+$/.test(value);
}

export class McpClient {
  #token;
  #fetch;
  #nextId = 1;
  #handshakePromise = null;
  #legacyVersion = LEGACY_REVISION;
  #sessionId = null;

  /**
   * @param {object} options
   * @param {string} options.endpoint            The MCP endpoint of the home. The only address this client talks to.
   * @param {'baseline'|'legacy'} [options.revision]   'baseline' is 2026-07-28, 'legacy' is 2025-11-25.
   * @param {string|null} [options.token]        The access token, or null for a call without one.
   * @param {boolean} [options.declareExtension] Declare org.portableartifact/artifact in the client capabilities.
   * @param {string} [options.wire]              The wire version to declare. Default "0.2".
   * @param {object} [options.clientInfo]        { name, version }
   * @param {object} [options.capabilities]      Other client capabilities to declare.
   * @param {number} [options.timeoutMs]         Time limit of one request. Default 30000.
   * @param {number} [options.maxBytes]          Size limit of one answer. Default 64 MiB.
   * @param {Function} [options.fetch]           A fetch to use in place of the global one.
   */
  constructor({
    endpoint,
    revision = 'baseline',
    token = null,
    declareExtension = true,
    wire = WIRE_VERSION,
    clientInfo = DEFAULT_CLIENT_INFO,
    capabilities = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    fetch: fetchImpl = globalThis.fetch,
  } = {}) {
    let url;
    try {
      url = new URL(endpoint);
    } catch {
      throw new TypeError('McpClient: "endpoint" must be an absolute address.');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new TypeError('McpClient: "endpoint" must be an http or https address.');
    }
    if (url.username !== '' || url.password !== '') {
      throw new TypeError('McpClient: "endpoint" must not contain a user name or a password.');
    }
    if (revision !== 'baseline' && revision !== 'legacy') {
      throw new TypeError('McpClient: "revision" must be "baseline" or "legacy".');
    }
    if (token !== null && token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token))) {
      // The message does not show the value.
      throw new TypeError('McpClient: "token" must be null or a string of visible ASCII characters.');
    }
    url.hash = '';
    this.endpoint = url.href;
    this.revision = revision;
    this.protocolVersion = revision === 'baseline' ? BASELINE_REVISION : LEGACY_REVISION;
    this.declareExtension = declareExtension === true;
    this.wire = wire;
    this.clientInfo = { ...clientInfo };
    this.capabilities = { ...capabilities };
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.#token = token ?? null;
    this.#fetch = fetchImpl;
    /** Legacy revision: what the one-time handshake gave. null before it. */
    this.handshake = null;
    /** True when any answer on this client carried an Mcp-Session-Id header. A home MUST NOT send one. */
    this.sessionIdSeen = false;
  }

  /** True when this client sends an access token. The token itself cannot be read back. */
  get hasToken() {
    return this.#token !== null;
  }

  /** The session identifier that the server assigned in its answer to initialize, or null. */
  get sessionId() {
    return this.#sessionId;
  }

  /** The client capabilities that each request (baseline) or the initialize request (legacy) declares. */
  clientCapabilities() {
    const capabilities = { ...this.capabilities };
    if (this.declareExtension) {
      capabilities.extensions = { ...(capabilities.extensions ?? {}), [EXTENSION_ID]: { version: this.wire } };
    }
    return capabilities;
  }

  toJSON() {
    return {
      endpoint: this.endpoint,
      revision: this.revision,
      token: this.hasToken ? REDACTED : null,
      declareExtension: this.declareExtension,
      wire: this.wire,
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.toJSON();
  }

  /**
   * Baseline: sends server/discover. Legacy: does initialize and notifications/initialized (one time for the life
   * of this client; a second call gives the same answer).
   * -> { revision, http, rpcError, result, raw, problem, protocolVersion, supportedVersions, capabilities,
   *      extensions, extension, serverInfo, instructions, sessionId, sessionIdAssigned, initialized }
   * `extension` is the settings object of org.portableartifact/artifact in the server capabilities, or null.
   */
  async discover(options = {}) {
    if (this.revision === 'legacy') {
      const handshake = await this.#ensureHandshake(options);
      const response = handshake.initialize;
      return this.#describeDiscovery(response, {
        protocolVersion: handshake.protocolVersion,
        supportedVersions: null,
        serverInfo: isObject(response.result) && isObject(response.result.serverInfo) ? response.result.serverInfo : null,
        initialized: handshake.initialized,
      });
    }
    const response = await this.send({ ...options, method: 'server/discover', params: {} });
    const result = isObject(response.result) ? response.result : null;
    const meta = result && isObject(result._meta) ? result._meta : null;
    return this.#describeDiscovery(response, {
      protocolVersion: null,
      supportedVersions: result && Array.isArray(result.supportedVersions) ? result.supportedVersions : null,
      serverInfo: meta && isObject(meta[META_SERVER_INFO]) ? meta[META_SERVER_INFO] : null,
      initialized: null,
    });
  }

  #describeDiscovery(response, extra) {
    const result = isObject(response.result) ? response.result : null;
    const capabilities = result && isObject(result.capabilities) ? result.capabilities : null;
    const extensions = capabilities && isObject(capabilities.extensions) ? capabilities.extensions : null;
    return {
      revision: this.revision,
      http: response.http,
      rpcError: response.rpcError,
      result: response.result,
      raw: response.raw,
      problem: response.problem,
      idMatches: response.idMatches,
      request: response.request,
      capabilities,
      extensions,
      extension: extensions && isObject(extensions[EXTENSION_ID]) ? extensions[EXTENSION_ID] : null,
      instructions: result && typeof result.instructions === 'string' ? result.instructions : null,
      sessionId: response.http.sessionId,
      sessionIdAssigned: response.http.sessionId !== null,
      ...extra,
    };
  }

  /**
   * tools/list, with each next page. It stops, with truncated: true, after 50 pages or 10000 tools, when the pages
   * together are larger than maxBytes, when they take more than two times timeoutMs, or when a cursor comes again.
   * -> { http, tools, rpcError, result, raw, problem, pages, truncated }
   * http, rpcError, result, raw and problem are those of the last page that was read. `pages` has each answer.
   */
  async listTools(options = {}) {
    const tools = [];
    const pages = [];
    const seen = new Set();
    let cursor;
    let last;
    let truncated = false;
    let size = 0;
    const started = performance.now();
    for (;;) {
      last = await this.raw('tools/list', cursor === undefined ? {} : { cursor }, options);
      pages.push(last);
      const result = isObject(last.result) ? last.result : null;
      size += last.bodyText.length;
      if (result && Array.isArray(result.tools)) {
        for (const tool of result.tools) {
          if (tools.length >= MAX_TOOLS) {
            truncated = true;
            break;
          }
          tools.push(tool);
        }
      }
      if (truncated) break;
      const next = result ? result.nextCursor : undefined;
      if (typeof next !== 'string' || next === '') break;
      const tooMuch = size >= (options.maxBytes ?? this.maxBytes) || performance.now() - started >= 2 * (options.timeoutMs ?? this.timeoutMs);
      if (seen.has(next) || pages.length >= MAX_TOOL_PAGES || tooMuch) {
        truncated = true;
        break;
      }
      seen.add(next);
      cursor = next;
    }
    return {
      http: last.http,
      tools,
      rpcError: last.rpcError,
      result: last.result,
      raw: last.raw,
      problem: last.problem,
      request: last.request,
      pages,
      truncated,
    };
  }

  /**
   * tools/call. Never throws on 401, 403, 429, another HTTP status or a JSON-RPC error.
   * -> { http: { status, headers, wwwAuthenticate, contentType, sessionId }, rpcError, isError, structured, text,
   *      textJson, content, resultType, inputRequired, result, raw, messages, idMatches, problem, request }
   * structured    structuredContent of the result (undefined when there is none)
   * text          the text of the first content block of type "text" (null when there is none)
   * textJson      that text parsed as JSON (undefined when it is not JSON)
   * content       the full content list (null when the result has none)
   * resultType    as sent (null when absent; a client treats absent as "complete")
   * inputRequired true when the home asked for input, which the specification does not permit (page "Architecture"): an
   *               input_required result, or a sampling, elicitation or roots request in the event stream
   * idMatches     false when the response has an id that is not the id of the request
   */
  async callTool(name, args = {}, options = {}) {
    const response = await this.raw('tools/call', { name, arguments: args }, options);
    const result = isObject(response.result) ? response.result : null;
    const content = result && Array.isArray(result.content) ? result.content : null;
    const block = content ? content.find((item) => isObject(item) && item.type === 'text' && typeof item.text === 'string') : undefined;
    const text = block ? block.text : null;
    let textJson;
    if (text !== null) {
      try {
        textJson = parseJson(text);
      } catch {
        textJson = undefined;
      }
    }
    return {
      http: response.http,
      rpcError: response.rpcError,
      isError: result !== null && result.isError === true,
      structured: result !== null && Object.hasOwn(result, 'structuredContent') ? result.structuredContent : undefined,
      text,
      textJson,
      content,
      resultType: response.resultType,
      inputRequired: response.resultType === 'input_required' || response.messages.some(isInputRequest),
      result: response.result,
      raw: response.raw,
      messages: response.messages,
      bodyKind: response.bodyKind,
      idMatches: response.idMatches,
      problem: response.problem,
      request: response.request,
    };
  }

  /**
   * Any JSON-RPC request, with the correct headers and envelope of the revision.
   * -> { http: { status, headers, wwwAuthenticate, contentType, sessionId }, bodyKind, bodyText, json, raw,
   *      messages, result, rpcError, resultType, idMatches, problem, request }
   * raw        the JSON-RPC response message (null when none came)
   * messages   the other JSON-RPC messages: those that came before the response in an event stream (notifications,
   *            requests from the server), or the other members of a body that is a JSON array
   * json       the body parsed as JSON, when it is JSON (also when it is not a JSON-RPC message)
   * bodyKind   'json' | 'event-stream' | 'empty' | 'other', from the Content-Type and the body
   * problem    null, or a sentence that says why the body gave no response message
   * request    what was sent: { httpMethod, url, headers, body, id }; the Authorization value is not in it
   * `options` takes the same fields as send().
   */
  async raw(method, params, options = {}) {
    return this.send({ ...options, method, params });
  }

  /** A JSON-RPC notification (no id). The server answers 202 with no body. */
  async notify(method, params, options = {}) {
    return this.send({ ...options, method, params, notification: true });
  }

  /**
   * One request that the caller can make wrong deliberately, for tests of the protocol.
   *
   * @param {object} spec
   * @param {string} [spec.method]        JSON-RPC method.
   * @param {*} [spec.params]             JSON-RPC params. Baseline: the _meta envelope is added when this is an
   *                                      object or absent; keys that the caller put in params._meta stay.
   * @param {string|number|null} [spec.id]   The id to send. Default: the next number.
   * @param {boolean} [spec.notification] Send no id.
   * @param {object} [spec.headers]       Header names to values. A value replaces the default one; null removes
   *                                      the header (for example { 'mcp-method': null } or { authorization: null }).
   *                                      fetch adds "Accept: *\/*" itself when Accept is removed.
   * @param {object|false} [spec.meta]    Baseline: _meta keys to values. A value replaces the default one; null
   *                                      removes the key; `false` sends no _meta at all.
   * @param {*} [spec.json]               A JSON value to send as the body in place of the JSON-RPC message
   *                                      (for example an array, to send a batch).
   * @param {string|Uint8Array} [spec.body]   Bytes to send as the body, as they are.
   * @param {string} [spec.httpMethod]    Default POST. GET and DELETE go with no body.
   * @param {boolean} [spec.handshake]    Legacy: false sends this request with no initialize before it.
   * @param {number} [spec.timeoutMs]     @param {number} [spec.maxBytes]
   */
  async send(spec = {}) {
    const httpMethod = String(spec.httpMethod ?? 'POST').toUpperCase();
    if (
      this.revision === 'legacy' &&
      spec.handshake !== false &&
      httpMethod === 'POST' &&
      spec.method !== 'initialize' &&
      spec.body === undefined &&
      spec.json === undefined
    ) {
      await this.#ensureHandshake({ timeoutMs: spec.timeoutMs, maxBytes: spec.maxBytes });
    }
    return this.#exchange(this.#build({ ...spec, httpMethod }), spec);
  }

  async #ensureHandshake(options = {}) {
    if (this.#handshakePromise === null) {
      this.#handshakePromise = this.#doHandshake(options).catch((error) => {
        this.#handshakePromise = null; // no answer came: the next call tries again
        throw error;
      });
    }
    return this.#handshakePromise;
  }

  async #doHandshake({ timeoutMs, maxBytes } = {}) {
    const limits = { timeoutMs, maxBytes };
    const initialize = await this.#exchange(
      this.#build({
        httpMethod: 'POST',
        method: 'initialize',
        params: { protocolVersion: LEGACY_REVISION, capabilities: this.clientCapabilities(), clientInfo: this.clientInfo },
      }),
      limits,
    );
    const result = isObject(initialize.result) ? initialize.result : null;
    const version = result && typeof result.protocolVersion === 'string' ? result.protocolVersion : null;
    if (version !== null && /^\d{4}-\d{2}-\d{2}$/.test(version)) this.#legacyVersion = version;
    const sessionId = initialize.http.sessionId;
    if (isVisibleAscii(sessionId)) this.#sessionId = sessionId;
    let initialized = null;
    if (result !== null) {
      initialized = await this.#exchange(
        this.#build({ httpMethod: 'POST', method: 'notifications/initialized', notification: true }),
        limits,
      );
    }
    this.handshake = {
      initialize,
      initialized,
      protocolVersion: version,
      sessionId,
      sessionIdAssigned: sessionId !== null,
    };
    return this.handshake;
  }

  #build(spec) {
    const baseline = this.revision === 'baseline';
    const { httpMethod, method } = spec;
    const headers = {};
    let id = null;
    let bodyText = null;
    let bodyRecord = null;

    if (httpMethod === 'POST') {
      headers['content-type'] = 'application/json';
      headers.accept = 'application/json, text/event-stream';
    } else {
      headers.accept = 'text/event-stream';
    }

    let params = spec.params;
    if (baseline) {
      headers['mcp-protocol-version'] = BASELINE_REVISION;
      if (typeof method === 'string') headers['mcp-method'] = method;
      if (!spec.notification && (params === undefined || isObject(params))) {
        params = { ...(params ?? {}) };
        if (spec.meta === false) {
          delete params._meta;
        } else {
          const meta = {
            [META_PROTOCOL_VERSION]: BASELINE_REVISION,
            [META_CLIENT_INFO]: this.clientInfo,
            [META_CLIENT_CAPABILITIES]: this.clientCapabilities(),
            ...(isObject(params._meta) ? params._meta : {}),
          };
          for (const [key, value] of Object.entries(isObject(spec.meta) ? spec.meta : {})) {
            if (value === null) delete meta[key];
            else meta[key] = value;
          }
          params._meta = meta;
        }
      }
      if (isObject(params)) {
        const named = method === 'tools/call' || method === 'prompts/get' ? params.name : method === 'resources/read' ? params.uri : undefined;
        if (typeof named === 'string') headers['mcp-name'] = encodeMcpHeaderValue(named);
      }
    } else {
      if (method !== 'initialize') headers['mcp-protocol-version'] = this.#legacyVersion;
      if (this.#sessionId !== null && method !== 'initialize') headers['mcp-session-id'] = this.#sessionId;
    }

    if (httpMethod === 'POST') {
      if (spec.body !== undefined) {
        bodyText = spec.body;
        bodyRecord = typeof spec.body === 'string' ? spec.body : `(${spec.body.byteLength} bytes)`;
        id = spec.id ?? null;
      } else if (spec.json !== undefined) {
        bodyText = JSON.stringify(spec.json);
        bodyRecord = spec.json;
        id = spec.id ?? null;
      } else {
        const message = { jsonrpc: '2.0' };
        if (!spec.notification) {
          id = Object.hasOwn(spec, 'id') && spec.id !== undefined ? spec.id : this.#nextId++;
          message.id = id;
        }
        if (method !== undefined) message.method = method;
        if (params !== undefined) message.params = params;
        bodyText = JSON.stringify(message);
        bodyRecord = message;
      }
    }

    if (this.#token !== null) headers.authorization = `Bearer ${this.#token}`;
    for (const [name, value] of Object.entries(spec.headers ?? {})) {
      const key = name.toLowerCase();
      if (value === null || value === undefined) delete headers[key];
      else headers[key] = String(value);
    }

    const recorded = { ...headers };
    if (Object.hasOwn(recorded, 'authorization')) recorded.authorization = REDACTED;
    return {
      httpMethod,
      headers,
      body: bodyText,
      id,
      batch: Array.isArray(spec.json),
      record: { httpMethod, url: this.endpoint, headers: recorded, body: bodyRecord, id },
      label: typeof method === 'string' ? method : httpMethod,
    };
  }

  async #fetchOnce(stream, options) {
    try {
      return await boundedFetch(this.endpoint, options);
    } catch (error) {
      // A home that asks for input and then waits for it never gives the response: say why the time ran out.
      const asked = error instanceof McpTransportError ? stream.messages.find(isInputRequest) : undefined;
      if (asked) error.message += ` Before that, the home sent the request "${asked.method}". The specification (page "Architecture") does not permit that a home needs such a request.`;
      throw error;
    }
  }

  async #exchange(built, { timeoutMs, maxBytes } = {}) {
    const id = built.id;
    const stream = { active: false, response: null, messages: [], problems: [], otherEvents: 0 };
    const parser = new SseParser();
    const decoder = new TextDecoder('utf-8');
    const takeEvents = (events) => {
      for (const event of events) {
        if (stream.response !== null) break; // what comes after the response is not read
        if (event.data === '') continue; // the first event of a 2025-11-25 stream can be empty: it only gives an event id
        if (event.event !== 'message') {
          stream.otherEvents += 1;
          continue;
        }
        let message;
        try {
          message = parseJson(event.data);
        } catch {
          stream.problems.push(`An event of the stream has data that is not JSON, or that has more than ${MAX_JSON_LEVELS} levels.`);
          continue;
        }
        if (stream.response === null && isResponseFor(message, id)) stream.response = message;
        else stream.messages.push(message);
      }
    };

    const exchange = await this.#fetchOnce(stream, {
      method: built.httpMethod,
      headers: built.headers,
      body: built.body ?? undefined,
      timeoutMs: timeoutMs ?? this.timeoutMs,
      maxBytes: maxBytes ?? this.maxBytes,
      fetch: this.#fetch,
      onHead: ({ headers }) => {
        if (mediaType(headers) !== 'text/event-stream') return null;
        stream.active = true;
        return (chunk) => {
          takeEvents(parser.push(decoder.decode(chunk, { stream: true })));
          return stream.response !== null;
        };
      },
    });

    const contentType = mediaType(exchange.headers);
    const sessionId = exchange.headers.get('mcp-session-id');
    if (sessionId !== null) this.sessionIdSeen = true;
    const http = {
      status: exchange.status,
      headers: exchange.headers,
      wwwAuthenticate: parseWwwAuthenticate(exchange.headers.get('www-authenticate')),
      contentType,
      sessionId,
    };

    const bodyText = new TextDecoder('utf-8').decode(exchange.bytes);
    let bodyKind = 'other';
    let json;
    let raw = null;
    let messages = [];
    let problem = null;
    const limit = maxBytes ?? this.maxBytes;

    if (stream.active) {
      bodyKind = 'event-stream';
      if (!exchange.stoppedEarly && !exchange.tooLarge) takeEvents([...parser.push(decoder.decode()), ...parser.end()]);
      raw = stream.response;
      messages = stream.messages;
      if (raw === null && id !== null) {
        // JSON-RPC: an error for a request whose id the server could not read has the id null.
        raw = messages.find((message) => isObject(message) && isObject(message.error) && message.id === null) ?? null;
        if (raw !== null) messages = messages.filter((message) => message !== raw);
      }
      if (raw === null) {
        if (exchange.tooLarge) problem = `The event stream is larger than ${limit} bytes and gave no response for the request.`;
        else if (stream.problems.length > 0) problem = stream.problems[0];
        else if (parser.unfinished) problem = 'The event stream ended inside an event: there is no blank line after its last line, so the event is not complete.';
        else if (id === null) problem = null;
        else problem = `The event stream ended with no response for request id ${JSON.stringify(id)}.`;
      }
    } else if (exchange.tooLarge) {
      problem = `The body is larger than ${limit} bytes.`;
    } else if (bodyText.length === 0) {
      bodyKind = 'empty';
    } else {
      const saysJson = contentType === 'application/json' || (contentType !== null && contentType.endsWith('+json'));
      if (saysJson) bodyKind = 'json';
      if (saysJson || /^\s*[[{]/.test(bodyText)) {
        try {
          // JSON between systems is UTF-8 (RFC 8259). With replacement characters a test would compare wrong text.
          new TextDecoder('utf-8', { fatal: true }).decode(exchange.bytes);
          try {
            json = parseJson(bodyText);
          } catch {
            if (saysJson) problem = 'The Content-Type is JSON, but the body is not valid JSON, or it has more than 1000 levels.';
          }
        } catch {
          problem = 'The body is JSON, but its bytes are not valid UTF-8.';
        }
      }
      if (Array.isArray(json)) {
        // Only a batch can get a list. A list as the answer to one request is not what MCP permits.
        if (built.batch) raw = json.find((message) => isResponseFor(message, id)) ?? null;
        else problem = 'The body is a JSON array. The answer to one request is one JSON object.';
        messages = json.filter((message) => message !== raw);
      } else if (isRpcResponse(json)) {
        raw = json;
      }
    }

    const hasResult = raw !== null && Object.hasOwn(raw, 'result');
    const result = hasResult ? raw.result : undefined;
    return {
      http,
      bodyKind,
      bodyText,
      json,
      raw,
      messages,
      result,
      rpcError: raw !== null && isObject(raw.error) ? raw.error : null,
      resultType: isObject(result) && Object.hasOwn(result, 'resultType') ? result.resultType : null,
      idMatches: raw !== null && id !== null && raw.id === id,
      problem,
      request: built.record,
    };
  }
}
