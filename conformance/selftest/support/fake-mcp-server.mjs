// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// A small MCP server for the self tests of lib/mcp.mjs and lib/oauth.mjs, written by hand on node:http.
// It serves MCP revisions 2026-07-28 and 2025-11-25 from one endpoint with no session, and it can be told to
// do each wrong thing that the clients of the suite must survive. It is not a home and it is not an example of one.

import { createServer } from 'node:http';

const MODERN = '2026-07-28';
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const PV = 'io.modelcontextprotocol/protocolVersion';
const CC = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO = { name: 'fake-mcp', title: 'Fake MCP server', version: '0.0.1' };
const EXTENSION = 'org.portableartifact/artifact';

const TOOL_NAMES = ['echo', 'fail', 'boom', 'scoped', 'busy', 'ask', 'image-first', 'bad-text', 'no-content', 'progress', 'crlf', 'split', 'nothing', 'unfinished', 'bad-event', 'garbage', 'plain', 'hang', 'big', 'wrong-id', 'héllo'];

function toolList() {
  return TOOL_NAMES.map((name) => ({
    name,
    description: `Fake tool ${name}.`,
    inputSchema: { type: 'object' },
    annotations: { readOnlyHint: true },
  }));
}

/**
 * Starts the server on a free port of 127.0.0.1.
 * -> { origin, endpoint, config, requests, close() }
 * `config` can be changed while the server runs. `requests` has each request: { method, path, headers, body }.
 */
export async function startFakeMcpServer(options = {}) {
  const config = {
    path: '/mcp',
    sse: 'legacy', // which answers are event streams: 'never' | 'always' | 'legacy'
    assignSession: null, // a string: send it as Mcp-Session-Id on the answer to initialize
    sessionOnEveryAnswer: false,
    legacyVersion: '2025-11-25', // the version in the answer to initialize
    tokens: new Set(), // the access tokens that are valid
    protect: false, // tools/call needs a valid token
    challenge: 'full', // 'full' | 'no-resource-metadata' | 'none'
    challengeScope: 'artifact.read artifact.write',
    resourceMetadataUrl: null, // the value of resource_metadata in the challenge; default: the well-known path address
    resourceMetadataAt: ['path'], // where the document is served: 'path', 'root'
    resourceMetadata: null, // the document, or null for the default one
    resourceMetadataRedirect: null, // answer the metadata request with a redirect to this address
    authorizationServers: [],
    scopesSupported: ['artifact.read', 'artifact.write'],
    redirectTo: null, // answer each request on the endpoint with 307 to this address
    pageSize: 0,
    extensionVersions: ['0.2'],
    ...options,
  };
  const requests = [];
  let origin = '';

  const metadataDocument = () =>
    config.resourceMetadata ?? {
      resource: `${origin}${config.path}`,
      authorization_servers: config.authorizationServers,
      scopes_supported: config.scopesSupported ?? undefined,
      bearer_methods_supported: ['header'],
    };

  const capabilities = () => ({ tools: {}, extensions: { [EXTENSION]: { versions: config.extensionVersions } } });

  function challengeHeader(error) {
    if (config.challenge === 'none') return null;
    const parts = [];
    if (error) parts.push(`error="${error}"`);
    if (config.challengeScope) parts.push(`scope="${config.challengeScope}"`);
    if (config.challenge === 'full') {
      parts.push(`resource_metadata="${config.resourceMetadataUrl ?? `${origin}/.well-known/oauth-protected-resource${config.path}`}"`);
    }
    return `Bearer ${parts.join(', ')}`;
  }

  function sendJson(res, status, value, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(value));
  }

  function sendEvents(res, messages, { eol = '\n', headers = {}, prefix = '' } = {}) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', ...headers });
    res.end(prefix + messages.map((message) => `event: message${eol}data: ${JSON.stringify(message)}${eol}${eol}`).join(''));
  }

  function reply(res, era, status, message, headers = {}) {
    const stream = status === 200 && (config.sse === 'always' || (config.sse === 'legacy' && era === 'legacy'));
    if (stream) sendEvents(res, [message], { headers });
    else sendJson(res, status, message, headers);
  }

  const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

  function stamp(era, result, cacheable = false) {
    if (era === 'legacy') return result;
    return {
      resultType: 'complete',
      ...result,
      ...(cacheable ? { ttlMs: 60000, cacheScope: 'public' } : {}),
      _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
    };
  }

  function bearer(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string') return { present: false, valid: false };
    const match = /^Bearer (.+)$/.exec(header);
    return { present: true, valid: match !== null && config.tokens.has(match[1]) };
  }

  function callTool(req, res, era, id, params) {
    const name = params.name;
    const args = params.arguments ?? {};
    const ok = (result) => reply(res, era, 200, { jsonrpc: '2.0', id, result: stamp(era, result) });
    const text = (value) => ({ type: 'text', text: JSON.stringify(value) });
    switch (name) {
      case 'echo':
      case 'héllo': {
        const out = { echo: args, authorized: bearer(req).valid };
        return ok({ content: [text(out)], structuredContent: out });
      }
      case 'fail': {
        const out = { error: { code: 'not_found', message: 'There is no such artifact.' } };
        return ok({ content: [text(out)], structuredContent: out, isError: true });
      }
      case 'boom':
        return reply(res, era, 200, rpcError(id, -32603, 'The server could not complete the call.'));
      case 'scoped':
        res.writeHead(403, {
          'WWW-Authenticate': `Bearer error="insufficient_scope", error_description="Write access is needed.", scope="artifact.write", resource_metadata="${origin}/.well-known/oauth-protected-resource${config.path}"`,
          'Content-Type': 'application/json',
        });
        return res.end(JSON.stringify({ error: 'insufficient_scope', error_description: 'Write access is needed.' }));
      case 'busy':
        res.writeHead(429, { 'Retry-After': '7', 'Content-Type': 'text/plain' });
        return res.end('Too many requests.');
      case 'ask':
        if (era === 'legacy') return ok({ content: [{ type: 'text', text: 'This server cannot ask for input.' }], isError: true });
        return sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            resultType: 'input_required',
            inputRequests: { who: { method: 'elicitation/create', params: { mode: 'form', message: 'Who are you?', requestedSchema: { type: 'object' } } } },
            requestState: 'state-1',
          },
        });
      case 'image-first': {
        const out = { ok: true };
        return ok({ content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, text(out), { type: 'text', text: 'second' }], structuredContent: out });
      }
      case 'bad-text':
        return ok({ content: [{ type: 'text', text: 'this is not JSON' }], structuredContent: null });
      case 'no-content':
        return ok({});
      case 'progress':
        return sendEvents(
          res,
          [
            { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 't', progress: 1 } },
            { jsonrpc: '2.0', id: 'server-1', method: 'elicitation/create', params: {} },
            { jsonrpc: '2.0', id, result: stamp(era, { content: [text({ done: true })], structuredContent: { done: true } }) },
            { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'after the result' } },
          ],
          { prefix: ': keep-alive\n\nevent: ping\ndata: {}\n\n' },
        );
      case 'crlf':
        return sendEvents(res, [{ jsonrpc: '2.0', id, result: stamp(era, { content: [text({ eol: 'crlf' })], structuredContent: { eol: 'crlf' } }) }], { eol: '\r\n', prefix: '﻿' });
      case 'split': {
        // One event in three writes: the cuts are inside a line, between CR and LF, and inside a character.
        const body = Buffer.from(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: stamp(era, { content: [text({ word: 'héllo' })], structuredContent: { word: 'héllo' } }) })}\r\n\r\n`, 'utf8');
        const cr = body.indexOf(0x0d) + 1; // after the first CR, before its LF
        const accent = body.indexOf(0xc3) + 1; // between the two bytes of the accented letter
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        res.write(body.subarray(0, cr));
        setTimeout(() => res.write(body.subarray(cr, accent)), 15);
        setTimeout(() => res.end(body.subarray(accent)), 30);
        return undefined;
      }
      case 'nothing':
        return sendEvents(res, [{ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'no result follows' } }]);
      case 'unfinished':
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: {} })}\n`);
      case 'bad-event':
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.end('event: message\ndata: {not json\n\n');
      case 'garbage':
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{not json');
      case 'plain':
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id, result: stamp(era, { content: [text({ plain: true })], structuredContent: { plain: true } }) }));
      case 'hang':
        return undefined; // never answers; the connection closes with the server
      case 'big':
        return sendJson(res, 200, { jsonrpc: '2.0', id, result: stamp(era, { content: [{ type: 'text', text: 'x'.repeat(300000) }] }) });
      case 'wrong-id':
        return sendJson(res, 200, { jsonrpc: '2.0', id: 'not-the-id', result: stamp(era, { content: [] }) });
      default:
        return reply(res, era, 200, rpcError(id, -32602, `Unknown tool: ${name}`));
    }
  }

  function dispatch(req, res, era, message) {
    const { id, method } = message;
    const params = message.params ?? {};
    if (method === 'tools/call' && config.protect && !bearer(req).valid) {
      const header = challengeHeader(bearer(req).present ? 'invalid_token' : null);
      res.writeHead(401, { ...(header ? { 'WWW-Authenticate': header } : {}), 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'invalid_token', error_description: 'Sign in to do that.' }));
    }
    switch (method) {
      case 'server/discover':
        if (era === 'legacy') break;
        return reply(res, era, 200, {
          jsonrpc: '2.0',
          id,
          result: stamp(era, { supportedVersions: [MODERN], capabilities: capabilities(), instructions: 'Fake instructions.' }, true),
        });
      case 'initialize': {
        if (era !== 'legacy') break;
        const headers = config.assignSession ? { 'Mcp-Session-Id': config.assignSession } : {};
        return reply(
          res,
          era,
          200,
          { jsonrpc: '2.0', id, result: { protocolVersion: config.legacyVersion, capabilities: capabilities(), serverInfo: SERVER_INFO, instructions: 'Fake instructions.' } },
          headers,
        );
      }
      case 'ping':
        if (era !== 'legacy') break;
        return reply(res, era, 200, { jsonrpc: '2.0', id, result: {} });
      case 'tools/list': {
        const all = toolList();
        if (config.pageSize > 0) {
          const from = params.cursor === undefined ? 0 : Number(params.cursor);
          const next = from + config.pageSize;
          const result = { tools: all.slice(from, next), ...(next < all.length ? { nextCursor: String(next) } : {}) };
          return reply(res, era, 200, { jsonrpc: '2.0', id, result: stamp(era, result, true) });
        }
        return reply(res, era, 200, { jsonrpc: '2.0', id, result: stamp(era, { tools: all }, true) });
      }
      case 'tools/call':
        if (typeof params.name !== 'string') return reply(res, era, 200, rpcError(id, -32602, 'tools/call needs a name.'));
        return callTool(req, res, era, id, params);
      default:
        break;
    }
    return sendJson(res, era === 'legacy' ? 200 : 404, rpcError(id, -32601, `Method not found: ${method}`));
  }

  function decodeHeaderValue(value) {
    const match = typeof value === 'string' ? /^=\?base64\?(.*)\?=$/.exec(value) : null;
    return match ? Buffer.from(match[1], 'base64').toString('utf8') : value;
  }

  function handleMcp(req, res, bodyText) {
    if (config.redirectTo) {
      res.writeHead(307, { Location: config.redirectTo });
      return res.end();
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, { Allow: 'POST' });
    }
    let message;
    try {
      message = JSON.parse(bodyText);
    } catch {
      return sendJson(res, 400, rpcError(null, -32700, 'Parse error'));
    }
    if (Array.isArray(message) || message === null || typeof message !== 'object') {
      return sendJson(res, 400, rpcError(null, -32600, 'Invalid Request'));
    }
    const sessionHeaders = config.sessionOnEveryAnswer && config.assignSession ? { 'Mcp-Session-Id': config.assignSession } : {};
    for (const [name, value] of Object.entries(sessionHeaders)) res.setHeader(name, value);

    const headerVersion = req.headers['mcp-protocol-version'];
    const meta = message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params._meta : undefined;
    const claim = meta !== null && typeof meta === 'object' && Object.hasOwn(meta, PV);
    const isNotification = !Object.hasOwn(message, 'id');

    if (isNotification) {
      res.writeHead(202);
      return res.end();
    }
    const id = message.id;

    if (claim) {
      if (typeof meta[PV] !== 'string' || meta[CC] === null || typeof meta[CC] !== 'object') {
        return sendJson(res, 400, rpcError(id, -32602, 'Invalid _meta envelope.'));
      }
      if (headerVersion !== meta[PV]) return sendJson(res, 400, rpcError(id, -32020, 'The MCP-Protocol-Version header and the body disagree.'));
      if (req.headers['mcp-method'] !== message.method) return sendJson(res, 400, rpcError(id, -32020, 'The Mcp-Method header and the body disagree.'));
      if (meta[PV] !== MODERN) {
        return sendJson(res, 400, rpcError(id, -32022, `Unsupported protocol version: ${meta[PV]}`, { supported: [MODERN], requested: meta[PV] }));
      }
      if (message.method === 'tools/call' && decodeHeaderValue(req.headers['mcp-name']) !== message.params.name) {
        return sendJson(res, 400, rpcError(id, -32020, 'The Mcp-Name header and the body disagree.'));
      }
      return dispatch(req, res, 'modern', message);
    }
    if (message.method === 'initialize') return dispatch(req, res, 'legacy', message);
    if (typeof headerVersion === 'string' && headerVersion >= MODERN) {
      return sendJson(res, 400, rpcError(id, -32602, 'Invalid _meta envelope: missing.'));
    }
    if (headerVersion !== undefined && !LEGACY_VERSIONS.includes(headerVersion)) {
      return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: `Bad Request: Unsupported protocol version: ${headerVersion}` }, id: null });
    }
    return dispatch(req, res, 'legacy', message);
  }

  const server = createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 1024 * 1024) chunks.push(chunk);
    });
    req.on('end', () => {
      const url = new URL(req.url ?? '/', origin);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = bodyText;
      try {
        body = JSON.parse(bodyText);
      } catch {
        // keep the text
      }
      requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, body });

      const metadataPaths = [];
      if (config.resourceMetadataAt.includes('path')) metadataPaths.push(`/.well-known/oauth-protected-resource${config.path}`);
      if (config.resourceMetadataAt.includes('root')) metadataPaths.push('/.well-known/oauth-protected-resource');
      if (req.method === 'GET' && metadataPaths.includes(url.pathname)) {
        if (config.resourceMetadataRedirect) {
          res.writeHead(302, { Location: config.resourceMetadataRedirect });
          return res.end();
        }
        return sendJson(res, 200, metadataDocument());
      }
      if (url.pathname !== config.path) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found.');
      }
      return handleMcp(req, res, bodyText);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    endpoint: `${origin}${config.path}`,
    config,
    requests,
    /** The requests that came to the MCP endpoint. */
    mcpRequests: () => requests.filter((request) => request.path === config.path),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
