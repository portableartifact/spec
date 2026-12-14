// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The server side of MCP on Streamable HTTP, written by hand for the test home, for the two revisions that
// the specification names (section 2): the baseline revision 2026-07-28 and the legacy revision 2025-11-25.
//
// What it serves: server/discover (baseline), initialize and notifications (legacy), ping (legacy),
// tools/list and tools/call. No session, no stream: GET and DELETE get status 405, and each answer is one
// JSON body. The only exception is the scenario that sends a request from the home to the client in the
// legacy revision, which needs an event stream.
//
// How it tells the two revisions apart: a request whose params._meta has the key
// "io.modelcontextprotocol/protocolVersion" is a baseline request. A request without it is a legacy request,
// unless its MCP-Protocol-Version header names 2026-07-28 or later: then it is a baseline request that is
// not complete.

import { clean } from './log.mjs';
import { SCOPES, TOOL_SCOPES } from './tools.mjs';

export const BASELINE_REVISION = '2026-07-28';
export const LEGACY_REVISION = '2025-11-25';
export const EXTENSION_ID = 'org.portableartifact/artifact';
export const RUNTIME_EXTENSION_ID = 'org.portableartifact/page-runtime';
/** The value of `spec` that this test home implements. */
export const SERVED_SPEC = '0.2';

const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeHeaderValue(value) {
  const match = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value);
  if (!match) return value;
  try {
    return Buffer.from(match[1], 'base64').toString('utf8');
  } catch {
    return value;
  }
}

const MAX_DEPTH = 100;

/** True when a JSON value has more levels than a function that calls itself can read safely. */
function isTooDeep(value) {
  let level = [value];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > MAX_DEPTH) return true;
    level = level.filter((item) => item !== null && typeof item === 'object').flatMap((item) => Object.values(item));
  }
  return false;
}

/**
 * The features that a client declares and that let a server tell the client or its user to do a task
 * (security page, "Requests from a home to a client").
 */
function declaredFeatures(capabilities) {
  return isObject(capabilities) ? ['sampling', 'elicitation', 'roots'].filter((name) => isObject(capabilities[name])) : [];
}

function idForRecord(id) {
  return typeof id === 'string' ? clean(id, 80) : typeof id === 'number' ? id : null;
}

/**
 * Serves one request to an MCP endpoint of the home. `entry` is the record of the request; this function
 * fills `entry.rpc`, `entry.call` and `entry.result`.
 */
export async function serveMcp(home, req, res, entry, body) {
  const send = (status, json, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(json));
  };
  const reject = (status, id, code, message, data) => {
    entry.result = { rpcError: code, rejected: true, note: `rejected: ${message}` };
    send(status, { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
  };

  if (req.method !== 'POST') {
    entry.result = { note: 'this home has no stream and no session' };
    send(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { allow: 'POST' });
    return;
  }
  const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    entry.result = { rejected: true, note: 'rejected: the Content-Type is not application/json' };
    send(415, { jsonrpc: '2.0', error: { code: -32000, message: 'The Content-Type of an MCP request is application/json.' }, id: null });
    return;
  }
  let message;
  try {
    message = JSON.parse(body.toString('utf8'));
  } catch {
    reject(400, null, -32700, 'The body is not JSON.');
    return;
  }
  if (isTooDeep(message)) {
    reject(400, null, -32600, `The body has more than ${MAX_DEPTH} levels of objects and lists.`);
    return;
  }
  if (!isObject(message)) {
    reject(400, null, -32600, 'The body is one JSON-RPC message. A batch is not permitted.');
    return;
  }

  const hasMethod = typeof message.method === 'string';
  if (!hasMethod) {
    if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) {
      // The client answers a request that the home sent. Only one scenario sends such a request.
      const hasResult = Object.hasOwn(message, 'result');
      entry.rpc = { kind: 'response', revision: null, method: null, responseTo: idForRecord(message.id), hasResult, hasError: !hasResult };
      home.clientAnswered(message.id, hasResult);
      entry.result = { note: 'accepted' };
      res.writeHead(202);
      res.end();
      return;
    }
    reject(400, null, -32600, 'The body is not a JSON-RPC request.');
    return;
  }

  const method = message.method;
  const params = isObject(message.params) ? message.params : {};
  const meta = isObject(params._meta) ? params._meta : null;
  const claim = meta !== null && Object.hasOwn(meta, META_PROTOCOL_VERSION);
  const headerVersion = typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'] : null;
  const modernHeader = headerVersion !== null && /^\d{4}-\d{2}-\d{2}$/.test(headerVersion) && headerVersion >= BASELINE_REVISION;
  const isNotification = !Object.hasOwn(message, 'id');
  const id = message.id;

  if (isNotification) {
    entry.rpc = { kind: 'notification', revision: claim || modernHeader ? 'baseline' : 'legacy', method: clean(method, 80) };
    entry.result = { note: 'accepted' };
    res.writeHead(202);
    res.end();
    return;
  }

  if (claim) {
    // ---- Baseline revision ----
    const capabilities = meta[META_CLIENT_CAPABILITIES];
    const extension = isObject(capabilities) && isObject(capabilities.extensions) ? capabilities.extensions[EXTENSION_ID] : undefined;
    const declared = isObject(extension) && typeof extension.version === 'string' ? clean(extension.version, 40) : null;
    entry.rpc = {
      kind: 'request',
      revision: 'baseline',
      method: clean(method, 80),
      id: idForRecord(id),
      declared,
      features: declaredFeatures(capabilities),
      answersInput: Object.hasOwn(params, 'inputResponses') || Object.hasOwn(params, 'requestState'),
    };
    const version = meta[META_PROTOCOL_VERSION];
    if (typeof version !== 'string') return reject(400, id, -32602, `params._meta["${META_PROTOCOL_VERSION}"] is not a string.`);
    if (!isObject(capabilities)) return reject(400, id, -32602, `params._meta["${META_CLIENT_CAPABILITIES}"] is required and is an object.`);
    if (headerVersion === null) return reject(400, id, -32020, 'The MCP-Protocol-Version header is absent. Revision 2026-07-28 says that each request has it.');
    if (headerVersion !== version) return reject(400, id, -32020, 'The MCP-Protocol-Version header and the protocol version in params._meta are different.');
    const headerMethod = req.headers['mcp-method'];
    if (typeof headerMethod !== 'string') return reject(400, id, -32020, 'The Mcp-Method header is absent. Revision 2026-07-28 says that each request has it.');
    if (headerMethod !== method) return reject(400, id, -32020, 'The Mcp-Method header and the method of the body are different.');
    if (version !== BASELINE_REVISION) {
      return reject(400, id, -32022, `Unsupported protocol version: ${clean(version, 40)}`, { supported: [BASELINE_REVISION, LEGACY_REVISION], requested: clean(version, 40) });
    }
    const serverInfoMeta = { [META_SERVER_INFO]: home.serverInfo };
    const result = (fields) => send(200, { jsonrpc: '2.0', id, result: { resultType: 'complete', ...fields, _meta: serverInfoMeta } });

    if (method === 'server/discover') {
      entry.result = { note: 'server capabilities' };
      return result({
        supportedVersions: [BASELINE_REVISION, LEGACY_REVISION],
        capabilities: home.capabilities(),
        ...(home.instructions ? { instructions: home.instructions } : {}),
        ttlMs: 0,
        cacheScope: 'public',
      });
    }
    if (method === 'tools/list') {
      entry.result = { note: 'tool list' };
      return result({ tools: home.listTools(), ttlMs: 0, cacheScope: 'public' });
    }
    if (method === 'tools/call') {
      const headerName = req.headers['mcp-name'];
      if (typeof headerName !== 'string') return reject(400, id, -32020, 'The Mcp-Name header is absent. Revision 2026-07-28 says that a tools/call request has it.');
      if (decodeHeaderValue(headerName) !== params.name) return reject(400, id, -32020, 'The Mcp-Name header and the name of the tool in the body are different.');
      return callTool(home, req, res, entry, { id, params, revision: 'baseline', declared, send, serverInfoMeta });
    }
    entry.result = { rpcError: -32601, note: 'this home does not serve the method' };
    return send(404, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${clean(method, 80)}` } });
  }

  if (method !== 'initialize' && modernHeader) {
    entry.rpc = { kind: 'request', revision: 'baseline', method: clean(method, 80), id: idForRecord(id), declared: null, answersInput: false };
    return reject(400, id, -32602, `The MCP-Protocol-Version header names ${headerVersion}, but params._meta has no "${META_PROTOCOL_VERSION}". Revision 2026-07-28 says that each request has it.`);
  }

  // ---- Legacy revision ----
  entry.rpc = { kind: 'request', revision: 'legacy', method: clean(method, 80), id: idForRecord(id), declared: null, answersInput: false };
  if (method === 'initialize') {
    if (modernHeader) return reject(400, id, -32020, 'An initialize request has an MCP-Protocol-Version header that names revision 2026-07-28 or later.');
    const extensions = isObject(params.capabilities) && isObject(params.capabilities.extensions) ? params.capabilities.extensions : null;
    const extension = extensions ? extensions[EXTENSION_ID] : undefined;
    entry.rpc.features = declaredFeatures(params.capabilities);
    entry.rpc.declared = isObject(extension) && typeof extension.version === 'string' ? clean(extension.version, 40) : null;
    entry.result = { note: 'server capabilities' };
    return send(200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: LEGACY_REVISION,
        capabilities: home.capabilities(),
        serverInfo: home.serverInfo,
        ...(home.instructions ? { instructions: home.instructions } : {}),
      },
    });
  }
  if (headerVersion !== null && headerVersion !== LEGACY_REVISION) {
    return reject(400, null, -32000, `Unsupported protocol version: ${clean(headerVersion, 40)} (this home serves ${BASELINE_REVISION} and ${LEGACY_REVISION})`);
  }
  if (method === 'ping') {
    entry.result = { note: 'pong' };
    return send(200, { jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'tools/list') {
    entry.result = { note: 'tool list' };
    return send(200, { jsonrpc: '2.0', id, result: { tools: home.listTools() } });
  }
  if (method === 'tools/call') {
    return callTool(home, req, res, entry, { id, params, revision: 'legacy', declared: null, send, serverInfoMeta: null });
  }
  entry.result = { rpcError: -32601, note: 'this home does not serve the method' };
  return send(200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${clean(method, 80)}` } });
}

async function callTool(home, req, res, entry, { id, params, revision, declared, send, serverInfoMeta }) {
  const name = params.name;
  const args = isObject(params.arguments) ? params.arguments : {};
  if (typeof name !== 'string' || name === '') {
    entry.result = { rpcError: -32602, rejected: true, note: 'rejected: the call has no tool name' };
    return send(200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'A tools/call request has "name".' } });
  }
  entry.call = home.summarizeCall(name, args);

  if (home.requireSignIn) {
    const challenge = [`resource_metadata="${home.resourceMetadataUrl}"`, `scope="${SCOPES.join(' ')}"`];
    if (entry.token !== 'valid') {
      if (entry.token === 'not-valid') challenge.unshift('error="invalid_token"');
      entry.result = null;
      return send(401, { error: 'invalid_token', error_description: 'Sign in at this test home to call a tool.' }, { 'www-authenticate': `Bearer ${challenge.join(', ')}` });
    }
    const scope = TOOL_SCOPES[name];
    if (scope !== undefined && !home.tokenScopes(req.headers.authorization).includes(scope)) {
      entry.result = null;
      return send(
        403,
        { error: 'insufficient_scope', error_description: `This tool needs the scope ${scope}.` },
        { 'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${home.resourceMetadataUrl}"` },
      );
    }
  }

  const toolResult = (body, { isError = false, text = undefined } = {}) => {
    const result = {
      content: [{ type: 'text', text: text ?? JSON.stringify(body) }],
      structuredContent: body,
      ...(isError ? { isError: true } : {}),
    };
    if (serverInfoMeta) send(200, { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result, _meta: serverInfoMeta } });
    else send(200, { jsonrpc: '2.0', id, result });
  };

  // The version of the specification of this call (design, section 2).
  const versions = home.metadata.spec_versions;
  const used = declared ?? versions[0];
  if (declared !== null && !versions.includes(declared)) {
    entry.result = { rpcError: -32602, note: 'the call declares a version that is not in spec_versions' };
    return send(200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'The call declares a version of the specification that is not in spec_versions of this home.', data: { supported: versions, requested: declared } } });
  }
  if (used !== SERVED_SPEC && !home.servesEachVersion) {
    entry.result = { isError: true, code: 'unsupported' };
    return toolResult(
      { error: { code: 'unsupported', message: `The call declares no version, thus this home uses the first value in spec_versions, which is ${JSON.stringify(used)}. This test home has no tools for that value.` } },
      { isError: true },
    );
  }

  const outcome = await home.tool({ name, args, revision, declared, entry });

  if (outcome.rpcError) {
    entry.result = { rpcError: outcome.rpcError.code, note: outcome.rpcError.message };
    return send(200, { jsonrpc: '2.0', id, error: outcome.rpcError });
  }
  if (outcome.inputRequired && revision === 'baseline') {
    entry.result = { note: 'input_required (a real home MUST NOT send this)' };
    return send(200, { jsonrpc: '2.0', id, result: { resultType: 'input_required', ...outcome.inputRequired, _meta: serverInfoMeta } });
  }
  if (outcome.serverRequests && revision === 'legacy') {
    entry.result = { note: `an event stream with ${outcome.serverRequests.length} requests from the home to the client (a real home MUST NOT send them)` };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    const ids = [];
    for (const request of outcome.serverRequests) {
      const requestId = home.nextServerRequestId();
      ids.push(requestId);
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: requestId, method: request.method, params: request.params })}\n\n`);
    }
    await home.waitForAnswers(ids, res);
    if (!res.writableEnded && !res.destroyed) {
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'The home could not complete the call.' } })}\n\n`);
      res.end();
    }
    return undefined;
  }
  return toolResult(outcome.body, { isError: outcome.isError === true, text: outcome.text });
}
