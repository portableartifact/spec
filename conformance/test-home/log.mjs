// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The record of the requests that a client made to one scenario of the test home.
//
// An entry holds only what a person can read safely in a report:
// - the method and the path (the value of a download link, an upload link and each query value that is not on
//   a short list are replaced by a label),
// - the headers that matter, with the Authorization value replaced by "present" or "absent",
// - the JSON-RPC method and the tool name, with a summary of the arguments (names, identifiers, the paths and
//   the sizes of the changes: never the content of a file),
// - what the home answered (the status, and the error code or the version).
// No token, no code and no code verifier goes into an entry.

/** A string from a client, for a record: no control characters, with a limit on its length. */
export function clean(value, max = 200) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ' ');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

const HEADERS_THAT_MATTER = ['accept', 'content-type', 'mcp-protocol-version', 'mcp-method', 'mcp-name', 'origin'];

/** The headers of a request that go into the record. The Authorization value never does. */
export function recordHeaders(headers) {
  const out = {};
  for (const name of HEADERS_THAT_MATTER) {
    const value = headers[name];
    if (typeof value === 'string') out[name] = clean(value, 200);
  }
  out.authorization = typeof headers.authorization === 'string' && headers.authorization !== '' ? 'present' : 'absent';
  if (typeof headers.cookie === 'string' && headers.cookie !== '') out.cookie = 'present';
  if (typeof headers['mcp-session-id'] === 'string') out['mcp-session-id'] = 'present';
  if (typeof headers['last-event-id'] === 'string') out['last-event-id'] = 'present';
  return out;
}

// The query parameters whose values are not secrets and that a verdict or a person needs to see.
const QUERY_VALUES = new Set(['resource', 'client_id', 'redirect_uri', 'response_type', 'code_challenge_method', 'scope', 'version', 'view']);

/** The query of a request for the record: the names, with the values of the short list only. */
export function recordQuery(searchParams) {
  const out = {};
  let count = 0;
  for (const [name, value] of searchParams) {
    if (count++ >= 30) break;
    const key = clean(name, 60);
    out[key] = QUERY_VALUES.has(name) ? clean(value, 300) : '(present)';
  }
  return out;
}

export class RequestLog {
  constructor() {
    /** @type {object[]} */
    this.entries = [];
  }

  /** Adds an entry and gives it back. The caller fills it while it serves the request. */
  add(fields) {
    const entry = {
      n: this.entries.length + 1,
      at: new Date().toISOString(),
      listener: 'home',
      what: 'other',
      method: null,
      path: null,
      query: {},
      headers: {},
      token: 'none',
      rpc: null,
      call: null,
      oauth: null,
      status: null,
      result: null,
      ...fields,
    };
    this.entries.push(entry);
    return entry;
  }

  get size() {
    return this.entries.length;
  }

  /** The entries that `test` accepts. */
  where(test) {
    return this.entries.filter(test);
  }

  /** The requests of one type: 'home-metadata', 'artifact-address', 'mcp', 'download', 'canary' ... */
  of(what) {
    return this.entries.filter((entry) => entry.what === what);
  }

  /** The POST requests to an MCP endpoint of the scenario. */
  mcp() {
    return this.entries.filter((entry) => entry.what === 'mcp' && entry.method === 'POST');
  }

  /** The JSON-RPC requests with this method (for example 'server/discover', 'initialize', 'tools/list'). */
  rpc(method) {
    return this.entries.filter((entry) => entry.rpc !== null && entry.rpc.kind === 'request' && entry.rpc.method === method);
  }

  /** The tool calls, or the calls of one tool. A call that got HTTP 401 or 403 is in the list too. */
  calls(tool = null) {
    return this.entries.filter((entry) => entry.call !== null && (tool === null || entry.call.tool === tool));
  }

  /** The tool calls that the home served (the token was accepted, or no token was needed). */
  served(tool = null) {
    return this.calls(tool).filter((entry) => entry.status === 200 && entry.result !== null);
  }

  /** The edits that made a version. */
  edits() {
    return this.served('artifact_edit').filter((entry) => entry.result.version);
  }

  /** The requests that came to the canary listener of the scenario. */
  canary() {
    return this.entries.filter((entry) => entry.listener === 'canary');
  }

  toJSON() {
    return this.entries;
  }
}

function describeCall(call) {
  const parts = [];
  if (call.id !== null) parts.push(`id ${JSON.stringify(call.id)}`);
  if (call.version !== null) parts.push(`version ${JSON.stringify(call.version)}`);
  if (call.base_version !== null) parts.push(`base_version ${JSON.stringify(call.base_version)}`);
  if (Array.isArray(call.paths)) parts.push(`paths ${JSON.stringify(call.paths)}`);
  if (Array.isArray(call.changes) && call.changes.length > 0) {
    parts.push(
      `changes [${call.changes
        .map((change) => `${change.op ?? '?'} ${change.op === 'restore' ? JSON.stringify(change.version) : JSON.stringify(change.path)}${change.to ? ` -> ${JSON.stringify(change.to)}` : ''}`)
        .join(', ')}]`,
    );
  }
  if (Array.isArray(call.sets) && call.sets.length > 0) parts.push(`sets ${call.sets.join(', ')}`);
  if (call.extraArguments.length > 0) parts.push(`arguments that the specification does not define: ${call.extraArguments.join(', ')}`);
  if (call.marks.length > 0) parts.push(`holds the mark of: ${call.marks.join(', ')}`);
  return parts.join('; ');
}

function describeResult(entry) {
  const result = entry.result;
  if (result === null) return '';
  if (result.note) return result.note;
  if (result.rpcError !== undefined) return `JSON-RPC error ${result.rpcError}`;
  if (result.isError) return `error ${result.code ?? '?'}`;
  if (result.version) return `version ${result.version}`;
  return 'result';
}

/** One line of the report for one entry. */
export function formatEntry(entry) {
  const where = entry.listener === 'canary' ? 'CANARY ' : entry.listener === 'second' ? 'SECOND HOME ' : '';
  let line = `${String(entry.n).padStart(4)}  ${where}${entry.method} ${entry.path}`;
  const query = Object.entries(entry.query);
  if (query.length > 0) line += `?${query.map(([name, value]) => `${name}=${value}`).join('&')}`;
  line += `  authorization: ${entry.headers.authorization ?? 'absent'}`;
  if (entry.token === 'not-valid') line += ' (not a token that this home gave)';
  if (entry.token === 'misplaced') line += ' (a token for a different address)';
  if (entry.headers.cookie) line += '  cookie: present';
  if (entry.headers.accept && entry.what === 'artifact-address') line += `  accept: ${entry.headers.accept}`;
  if (entry.rpc !== null) {
    const rpc = entry.rpc;
    line += `  [${rpc.revision ?? 'no revision'}] `;
    if (rpc.kind === 'response') line += `a JSON-RPC ${rpc.hasResult ? 'result' : 'error'} for the request ${JSON.stringify(rpc.responseTo)} of the home`;
    else line += `${rpc.method ?? '(no method)'}${rpc.kind === 'notification' ? ' (notification)' : ''}`;
    if (rpc.declared !== undefined && rpc.declared !== null) line += ` (declares version ${rpc.declared})`;
    if (rpc.features?.length > 0) line += ` (declares ${rpc.features.join(', ')})`;
    if (rpc.answersInput) line += ' (carries inputResponses or requestState)';
  }
  if (entry.call !== null) {
    line += ` ${entry.call.tool}`;
    const detail = describeCall(entry.call);
    if (detail) line += ` {${detail}}`;
  }
  if (entry.oauth !== null) {
    const parts = Object.entries(entry.oauth)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
    if (parts.length > 0) line += `  {${parts.join('; ')}}`;
  }
  line += `  -> ${entry.status ?? 'no answer'}`;
  const result = describeResult(entry);
  if (result) line += ` ${result}`;
  return line;
}
