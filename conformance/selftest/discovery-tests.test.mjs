// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Proves that each test of tests/home/discovery.mjs, mcp.mjs and signin.mjs can pass and can fail.
//
// The file starts a small fake home on this computer. With no fault, each test must pass. Then the fake does one
// thing wrong at a time (`faults`), and the test of that rule must fail with a message about it. The fake is
// written from the specification. It is not a home that conforms in all points, and not a model for one.
// Nothing here uses the network: the requests to portableartifact.org get their answers in this process.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

import { clearTests, jsonReport, registeredTests, runTests } from '../lib/runner.mjs';
import { createSession, DEFAULT_CLIENT_ID } from '../lib/session.mjs';
import { toolSchema } from '../lib/schemas.mjs';

clearTests();
const helpers = await import('../tests/home/discovery.mjs');
const { servedRevisions } = await import('../tests/home/mcp.mjs');
await import('../tests/home/signin.mjs');
const TESTS = registeredTests();

const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';
const PV = 'io.modelcontextprotocol/protocolVersion';
const CC = 'io.modelcontextprotocol/clientCapabilities';
const EXTENSION = 'org.portableartifact/artifact';
const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';
const TOKEN_A = 'tok-a-3c5e7f9b1d2a4c6e8f';
const TOKEN_B = 'tok-b-9d8c7b6a5f4e3d2c1b';
const READS = ['artifact_describe', 'artifact_read', 'artifact_history', 'artifact_export', 'artifact_list', 'artifact_render', 'artifact_storage_read'];
const WRITES = ['artifact_edit', 'artifact_create', 'artifact_import', 'artifact_upload', 'artifact_storage_write'];
const CLIENT_DOCUMENT = JSON.stringify({ client_id: DEFAULT_CLIENT_ID, client_name: 'Portable Artifact conformance client', redirect_uris: ['http://127.0.0.1/callback'] });

const schemas = new Map();
for (const name of [...READS, ...WRITES]) schemas.set(name, { input: await toolSchema(name, 'input'), output: await toolSchema(name, 'output') });

// ---------------------------------------------------------------------------------------------
// The answers for portableartifact.org
// ---------------------------------------------------------------------------------------------

const realFetch = globalThis.fetch;
const site = { document: CLIENT_DOCUMENT, missingStatus: 404 };
before(() => {
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === '127.0.0.1') return realFetch(input, init);
    if (url.href === DEFAULT_CLIENT_ID && site.document !== null) return Promise.resolve(new Response(site.document, { headers: { 'content-type': 'application/json' } }));
    if (url.hostname === 'portableartifact.org') return Promise.resolve(new Response('nothing', { status: site.missingStatus }));
    return Promise.reject(new Error(`a self test asked for ${url.origin}`));
  };
});
const closers = [];
after(async () => {
  globalThis.fetch = realFetch;
  for (const close of closers) await close();
});

// ---------------------------------------------------------------------------------------------
// The fake home
// ---------------------------------------------------------------------------------------------

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function startFakeHome() {
  const faults = {};
  const requests = [];
  const artifacts = new Map();
  const tokens = new Map([
    [TOKEN_A, { user: 'a', scope: 'artifact.read artifact.write' }],
    [TOKEN_B, { user: 'b', scope: 'artifact.read artifact.write' }],
  ]);
  const codes = new Map();
  let origin = '';

  const metadata = () => {
    const value = {
      spec_versions: ['0.2'],
      name: 'Fake home',
      mcp: `${origin}/mcp`,
      artifacts: `${origin}/a/`,
      kinds: { page: ['text/html'], document: ['text/markdown'], image: ['image/svg+xml', 'image/png'], code: ['text/*'] },
      limits: { max_files: 100, max_file_bytes: 10485760, max_artifact_bytes: 52428800, max_inline_bytes: 1048576 },
    };
    return faults.metadata ? faults.metadata(value) : value;
  };

  function addArtifact({ title, kind, entry, files }, owner, isPublic = false) {
    const id = `${origin}/a/${randomBytes(8).toString('hex')}`;
    artifacts.set(id, { id, title, kind, entry, files, owner, isPublic, version: 1 });
    return artifacts.get(id);
  }

  function descriptorOf(artifact, user) {
    const value = {
      spec: '0.2',
      id: artifact.id,
      title: artifact.title,
      kind: artifact.kind,
      version: `v${artifact.version}`,
      updated: '2026-12-14T10:00:00Z',
      home: { name: 'Fake home', mcp: faults.otherMcp ? `${origin}/other` : `${origin}/mcp` },
      entry: artifact.entry,
      files: artifact.files.map(file => ({ path: file.path, type: file.path.endsWith('.html') ? 'text/html' : 'text/plain', size: Buffer.byteLength(file.content), sha256: sha256(file.content) })),
      access: { role: user === artifact.owner ? 'owner' : 'viewer', export: true },
    };
    if (faults.idForm) value.id = faults.idForm(value.id);
    if (faults.badDescriptor) delete value.files;
    return value;
  }

  // --- the address of an artifact

  function openAddress(req, res, path) {
    const artifact = artifacts.get(`${origin}${path}`);
    const visible = artifact?.isPublic === true || (artifact !== undefined && faults.allPublic);
    const wantsDescriptor = !faults.ignoresAccept && (req.headers.accept ?? '').includes(DESCRIPTOR_TYPE);
    const headers = { 'Cache-Control': 'no-store', ...(faults.referrer ? { 'Referrer-Policy': faults.referrer } : { 'Referrer-Policy': 'no-referrer, strict-origin-when-cross-origin' }), ...(faults.noOpener === (wantsDescriptor ? 'descriptor' : 'page') ? {} : { 'Cross-Origin-Opener-Policy': 'same-origin' }), ...(faults.noVary === (wantsDescriptor ? 'descriptor' : 'page') ? {} : { Vary: 'Accept, Cookie' }) };
    if (!visible && artifact !== undefined && faults.hidden) return faults.hidden(res, { wantsDescriptor, headers, path });
    if (wantsDescriptor) {
      if (!visible) {
        res.writeHead(faults.missingStatus ?? 404, { ...headers, ...(faults.descriptorCache ? { 'Cache-Control': faults.descriptorCache } : {}), 'Content-Type': 'application/json' });
        return res.end('{"error":{"code":"not_found","message":"There is no such artifact."}}');
      }
      res.writeHead(200, { ...headers, 'Content-Type': faults.descriptorType ?? DESCRIPTOR_TYPE });
      return res.end(JSON.stringify(descriptorOf(artifact, null)));
    }
    if (faults.cache !== undefined) delete headers['Cache-Control'];
    if (faults.cache) headers['Cache-Control'] = faults.cache;
    if (faults.pageRedirect) {
      res.writeHead(302, { ...headers, Location: '/sign-in' });
      return res.end();
    }
    res.writeHead(visible ? 200 : 404, { ...headers, 'Content-Type': faults.pageType ?? 'text/html; charset=utf-8', 'Content-Security-Policy': `script-src 'nonce-${randomBytes(12).toString('hex')}'${faults.ancestors ?? "; frame-ancestors 'none'"}`, 'X-Request-Id': randomBytes(6).toString('hex') });
    if (!visible) return res.end(`<!doctype html><title>Sign in</title><p>Sign in to see this page.</p>${faults.echoAddress ? `<a href="/sign-in?to=${encodeURIComponent(path)}">Sign in</a>` : ''}<input type="hidden" value="${randomBytes(12).toString('hex')}">`);
    const link = `<link rel="alternate" type="${DESCRIPTOR_TYPE}"\n href="${artifact.id}">`;
    return res.end(`<!doctype html><title>Page</title>${faults.link ? faults.link(link) : link}<p>An artifact.</p>`);
  }

  // --- MCP

  function toolList(era) {
    return [...READS, ...WRITES].filter(name => !(faults.withoutTools ?? []).includes(name)).map(name => {
      const item = { name, inputSchema: schemas.get(name).input, outputSchema: schemas.get(name).output, annotations: { readOnlyHint: READS.includes(name) } };
      return faults.tool ? faults.tool(structuredClone(item), era) : item;
    });
  }

  class ToolError extends Error {
    constructor(code, more = {}) {
      super(code);
      this.body = { error: { code, message: `The error is ${code}.`, ...more } };
    }
  }

  function runTool(name, args, caller) {
    if (faults.extraArguments && Object.keys(args).some(key => /conformance/.test(key))) throw new ToolError('invalid_request');
    if (name === 'artifact_list') return { items: [] };
    if (name === 'artifact_upload' && args.id === undefined) return { upload: 'up-1', url: `${origin}/up/1`, expires: '2026-12-14T11:00:00Z' };
    if (name === 'artifact_import') throw new ToolError('unsupported');
    if (name === 'artifact_create') return descriptorOf(addArtifact({ title: args.title, kind: args.kind, entry: args.entry ?? 'index.html', files: args.files }, caller.user), caller.user);
    const wanted = faults.findId ? faults.findId(args.id, artifacts) : args.id;
    const artifact = artifacts.get(wanted);
    if (artifact === undefined) throw new ToolError(faults.missingCode ?? 'not_found');
    if (!artifact.isPublic && artifact.owner !== caller.user && !faults.seenByAll) throw new ToolError(faults.hiddenUploadCode && name === 'artifact_upload' ? faults.hiddenUploadCode : faults.hiddenCode ?? 'not_found');
    const descriptor = descriptorOf(artifact, caller.user);
    if (['artifact_upload', 'artifact_render', 'artifact_storage_read', 'artifact_storage_write'].includes(name)) return {};
    if (name === 'artifact_describe') return descriptor;
    if (name === 'artifact_read') return { ...descriptor, contents: artifact.files.map(file => ({ path: file.path, text: file.content })) };
    if (name === 'artifact_history') return { versions: [{ version: 'v1', parent: null, created: '2026-12-14T10:00:00Z', author: { name: 'Person A', ...(faults.verifies ? { agent: { provider: 'portableartifact.org', client: 'x', verified: true } } : {}) }, message: 'Made.', changed: artifact.files.map(file => file.path), title: artifact.title, entry: artifact.entry }] };
    if (name === 'artifact_export') return { url: `${origin}/download/1`, expires: '2026-12-14T11:00:00Z', size: 1, sha256: sha256('x') };
    if (args.base_version !== `v${artifact.version}`) throw new ToolError('conflict', { current_version: `v${artifact.version}` });
    artifact.version += 1;
    return descriptorOf(artifact, caller.user);
  }

  const challenge = (more = '') => `Bearer ${more}resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;

  function callTool(req, res, era, message, send) {
    const { name, arguments: args = {} } = message.params;
    const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? (faults.tokenInQuery ? new URL(req.url, origin).searchParams.get('access_token') : undefined) ?? (faults.tokenInCookie ? /\btoken=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] : undefined) ?? undefined;
    if (faults.argumentsFirst && !tokens.has(given) && args.id === undefined) return send({ content: [], structuredContent: { error: { code: 'invalid_request', message: 'No id.' } }, isError: true });
    if (faults.versionFirst && message.params._meta?.[CC]?.extensions?.[EXTENSION]?.version === '999.0') return send({ error: { code: -32602, message: 'Not supported.', data: { supported: ['0.2'], requested: '999.0' } } }, true);
    const caller = tokens.get(given) ?? (faults.acceptsAnyToken && given !== undefined ? { user: 'x', scope: 'artifact.read artifact.write' } : undefined);
    if (caller === undefined && faults.publicTool === name) return send({ content: [], structuredContent: {} });
    if (caller === undefined && faults.publicHistory && name === 'artifact_history') return send({ content: [], structuredContent: { versions: [] } });
    if (caller === undefined) {
      const artifact = artifacts.get(args.id);
      if (faults.no401) return send({ content: [{ type: 'text', text: '{"error":{"code":"not_found","message":"No."}}' }], structuredContent: { error: { code: 'not_found', message: 'No.' } }, isError: true });
      const header = faults.challenge === undefined ? challenge(`${faults.tellsIfThere && artifact !== undefined ? 'error="insufficient_scope", ' : ''}${faults.noScope ? '' : `scope="${READS.includes(name) ? 'artifact.read' : faults.oneScope ? 'artifact.write' : 'artifact.read artifact.write'}", `}`) : faults.challenge;
      res.writeHead(401, { ...(header === null ? {} : { 'WWW-Authenticate': header }), 'Content-Type': 'application/json' });
      return res.end('{"error":"invalid_token"}');
    }
    const needed = READS.includes(name) ? 'artifact.read' : 'artifact.write';
    const scopes = caller.scope.split(' ');
    if (faults.argumentsBeforeScope && args.id === undefined && !['artifact_list', 'artifact_create', 'artifact_upload', 'artifact_import'].includes(name)) return send({ content: [], structuredContent: { error: { code: 'invalid_request', message: 'No id.' } }, isError: true });
    if (!scopes.includes(needed) && !(faults.noScopeCheck === name) && !(faults.writeIncludesRead && scopes.includes('artifact.write')) && !(faults.readIncludesWrite && needed === 'artifact.write')) {
      res.writeHead(403, { 'WWW-Authenticate': challenge(faults.noScopeError ? '' : `error="insufficient_scope", ${faults.noScope ? '' : `scope="${needed === 'artifact.write' || !faults.forgetsHeld ? 'artifact.read artifact.write' : needed}", `}`), 'Content-Type': 'application/json' });
      return res.end('{"error":"insufficient_scope"}');
    }
    const declared = message.params._meta?.[CC]?.extensions?.[EXTENSION];
    if (declared === undefined && era === 'modern' && faults.needsDeclaration) return send({ error: { code: -32602, message: 'Declare the extension.' } }, true);
    if (declared !== undefined && declared.version !== '0.2' && faults.unknownVersion !== 'served' && faults.servesUnknownVersion !== name) {
      if (faults.unknownVersion !== 'unsupported') return send({ error: { code: -32602, message: 'Not supported.', ...(faults.unknownVersion === 'no-data' ? {} : { data: { supported: ['0.2'], requested: faults.unknownVersion === 'other-requested' ? '0.2' : declared.version } }) } }, true);
      const body = { error: { code: 'unsupported', message: 'The home does not serve this version.' } };
      return send({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: true });
    }
    if (faults.asks && name === faults.asks && era === 'modern' && message.params._meta[CC].elicitation) return send({ resultType: 'input_required', inputRequests: { q: { method: 'elicitation/create', params: {} } }, requestState: 's' });
    if (faults.asks && name === faults.asks && era === 'legacy') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: 's1', method: 'elicitation/create', params: {} })}\n\n`);
      return res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [], structuredContent: {} } })}\n\n`);
    }
    let body;
    let isError = false;
    try {
      body = runTool(name, args, caller);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      body = error.body;
      isError = true;
    }
    if (faults.body) body = faults.body(body, name, isError);
    const result = { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, ...(isError ? { isError: true } : {}) };
    return send(faults.result ? faults.result(result, isError) : result);
  }

  function mcp(req, res, text) {
    if (req.method !== 'POST') {
      if (faults.deletes && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      if (faults.getStream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.write(': open\n\n');
      }
      res.writeHead(405, { Allow: 'POST' });
      return res.end();
    }
    const message = JSON.parse(text);
    const claimed = message.params?._meta?.[PV];
    const era = claimed === undefined ? 'legacy' : 'modern';
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (bearer !== undefined && !tokens.has(bearer) && message.method !== 'tools/call' && faults.badTokenServed !== message.method) {
      res.writeHead(401, { 'WWW-Authenticate': challenge() });
      return res.end();
    }
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...value }));
    };
    const send = (result, whole = false) => reply(200, whole ? result : { result: era === 'modern' ? { resultType: 'complete', ...result } : result });
    if (faults.rateLimit > 0) {
      faults.rateLimit -= 1;
      res.writeHead(429, { 'Retry-After': '0' });
      return res.end();
    }
    if (faults.session) res.setHeader('Mcp-Session-Id', 'session-1');
    if (claimed !== undefined && claimed !== MODERN && !faults.anyRevision) return reply(400, { error: { code: -32022, message: 'No.', data: { supported: [MODERN], requested: claimed } } });
    if (era === 'modern' && faults.noBaseline) return reply(400, { error: { code: -32022, message: 'No.', data: { supported: [LEGACY] } } });
    if (era === 'legacy' && faults.noLegacy) return reply(400, { error: { code: -32022, message: 'No.', data: { supported: [MODERN] } } });
    if (era === 'legacy' && faults.needsHandshake && message.method !== 'initialize' && !message.method.startsWith('notifications/') && !requests.some(item => item.initialize && Date.now() - item.at < faults.needsHandshake)) {
      return reply(400, { error: { code: -32000, message: 'Send initialize.' } });
    }
    if (faults.closed === message.method && req.headers.authorization === undefined) {
      res.writeHead(401, { 'WWW-Authenticate': challenge() });
      return res.end();
    }
    const capabilities = { tools: {}, extensions: { [EXTENSION]: { versions: ['0.2'] } } };
    if (faults.extension === null) delete capabilities.extensions;
    else if (faults.extension) capabilities.extensions[EXTENSION] = faults.extension;
    if (!('id' in message)) {
      res.writeHead(202);
      return res.end();
    }
    switch (message.method) {
      case 'server/discover': return send({ supportedVersions: faults.supportedVersions ?? [MODERN], capabilities, ttlMs: 0, cacheScope: 'public' });
      case 'initialize': return send({ protocolVersion: faults.legacyAnswer ?? LEGACY, capabilities, serverInfo: { name: 'fake', version: '1' } });
      case 'tools/list': return send({ tools: faults.emptyList ? [] : toolList(era), ttlMs: 0, cacheScope: 'public' });
      case 'tools/call': return callTool(req, res, era, message, send);
      default: return reply(era === 'modern' ? 404 : 200, { error: { code: -32601, message: 'Unknown method.' } });
    }
  }

  // --- sign-in. The header "x-person" stands for the cookie of a person who signed in.

  function authorize(req, res, query) {
    const refuse = text => {
      res.writeHead(faults.refuseStatus ?? 400, { 'Content-Type': faults.refuseType ?? 'text/html' });
      res.end(`<title>Error</title><p>${text}</p>`);
    };
    const redirect = values => {
      const target = new URL(query.get('redirect_uri'));
      for (const [key, value] of Object.entries(values)) target.searchParams.set(key, value);
      target.searchParams.set('state', query.get('state'));
      res.writeHead(302, { Location: target.href });
      res.end();
    };
    if (query.get('client_id') !== DEFAULT_CLIENT_ID) {
      if (faults.sendsUnknownClientBack) return redirect({ error: 'invalid_client' });
      if (faults.checksClientLater) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<title>Sign in</title>'); }
      return refuse(faults.tellsDetail ? 'invalid_client: the document answered with 404 Not Found.' : 'invalid_client: the server got no document.');
    }
    if (faults.refusesNewClient) return refuse('invalid_client: unknown client.');
    if (faults.samePortOnly && query.get('redirect_uri') !== 'http://127.0.0.1/callback') return refuse('The redirect address is not in the document.');
    if (faults.errorToAnyAddress && !query.get('redirect_uri').startsWith('http://127.0.0.1')) return redirect({ error: 'invalid_request' });
    if (!/^http:\/\/127\.0\.0\.1(:\d+)?\/callback$/.test(query.get('redirect_uri')) && !faults.anyRedirect) return refuse(faults.documentText ? 'The client "Portable Artifact conformance client" does not have this address.' : 'The document does not have this redirect address.');
    if (query.get('resource') !== `${origin}/mcp` && !faults.anyResource && !faults.lateResource) return redirect({ error: faults.resourceError ?? 'invalid_target' });
    if (query.get('scope') === null && faults.needsScope) return redirect({ error: 'invalid_scope' });
    if (req.headers['x-person'] === undefined) {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Referrer-Policy': faults.signInReferrer ?? 'same-origin', ...(faults.signInPolicy === null ? {} : { 'Content-Security-Policy': `default-src 'none'; frame-ancestors ${faults.signInPolicy ?? "'none'"}` }) });
      return res.end('<title>Sign in</title>');
    }
    const code = `code-${randomBytes(8).toString('hex')}`;
    codes.set(code, { user: 'a', scope: faults.bothScopes ? 'artifact.read artifact.write' : query.get('scope') ?? (faults.defaultScope || 'artifact.read artifact.write'), challenge: query.get('code_challenge'), works: query.get('resource') === `${origin}/mcp` || faults.anyResource === 'works' });
    return redirect({ code });
  }

  function token(res, form) {
    const refuse = error => { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error })); };
    if (form.get('client_id') !== null && form.get('client_id') !== DEFAULT_CLIENT_ID && !faults.codeBeforeClient) return refuse(faults.clientError ?? 'invalid_client');
    const grant = codes.get(form.get('code'));
    if (grant !== undefined && form.get('resource') !== `${origin}/mcp` && !faults.tokenAnyResource && !faults.anyResource) return refuse('invalid_target');
    const ok = grant !== undefined && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === (faults.noVerifier ? createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') : grant.challenge) && !faults.tokenFails;
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json' });
    if (!ok) return res.end('{"error":"invalid_grant"}');
    const value = `at-${randomBytes(12).toString('hex')}`;
    if (grant.works) tokens.set(value, grant);
    return res.end(JSON.stringify({ access_token: value, token_type: 'Bearer', expires_in: 600, scope: grant.scope }));
  }

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const text = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, path: url.pathname, at: Date.now(), initialize: text.includes('"initialize"') });
      const json = value => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/.well-known/portable-artifact') {
        if (faults.wellKnown) return faults.wellKnown(res);
        return json(metadata());
      }
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp' && !faults.noResourceMetadata) {
        const value = { resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['artifact.read', 'artifact.write'] };
        return json(faults.resource ? faults.resource(value) : value);
      }
      if (url.pathname === '/.well-known/oauth-authorization-server' && !faults.noServerMetadata) {
        const value = { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true };
        return json(faults.server ? faults.server(value) : value);
      }
      if (url.pathname === '/authorize') return authorize(req, res, url.searchParams);
      if (faults.allowsCredentials === url.pathname) res.setHeader('Access-Control-Allow-Credentials', 'true');
      if (url.pathname === '/token') return token(res, new URLSearchParams(text));
      if (url.pathname === '/mcp') return mcp(req, res, text);
      if (url.pathname.startsWith('/a/')) return openAddress(req, res, url.pathname);
      res.writeHead(404);
      return res.end();
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const open = addArtifact({ title: 'Public', kind: 'page', entry: 'index.html', files: [{ path: 'index.html', content: '<p>Public</p>' }] }, 'b', true);
  return { origin, faults, artifacts, requests, publicId: open.id, setFaults(value) { for (const key of Object.keys(faults)) delete faults[key]; Object.assign(faults, value); } };
}

async function signInDriver({ authorizeUrl }) {
  const first = await realFetch(authorizeUrl, { redirect: 'manual', headers: { 'x-person': 'a' } });
  const location = first.headers.get('location');
  await first.arrayBuffer();
  if (location === null) throw new Error(`The sign-in page answered with HTTP ${first.status}.`);
  await (await realFetch(location)).arrayBuffer();
}

// The session starts with no fault, and the faults come before the tests: a real run would stop at some of them.
async function run(home, names, { faults = {}, options = {}, before: prepare } = {}) {
  home.setFaults({});
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, tokenB: TOKEN_B, artifact: home.publicId, signIn: 'driver', ...options }, { signInDriver });
  if (faults.metadata) {
    const changed = faults.metadata({ ...ctx.metadata }); // ctx.kinds and ctx.limits are the same objects
    for (const key of Object.keys(ctx.metadata)) delete ctx.metadata[key];
    Object.assign(ctx.metadata, changed);
  }
  if (prepare) await prepare(ctx);
  home.setFaults(faults);
  try {
    return await runTests({ tests: TESTS.filter(item => names === null || names.includes(item.name)), ctx, requirements: {}, timeoutMs: 20_000 });
  } finally {
    home.setFaults({});
    await ctx.close();
  }
}

const failures = result => result.checks.filter(check => !check.ok).map(check => check.message).join('\n');
const why = result => `${result.name}: ${result.status} ${result.reason ?? ''}\n${failures(result)}`;

// ---------------------------------------------------------------------------------------------
// With no fault, each test passes
// ---------------------------------------------------------------------------------------------

const home = await startFakeHome();

test('the three files register their tests with names of their own', () => {
  assert.ok(TESTS.length > 40);
  assert.equal(new Set(TESTS.map(item => item.name)).size, TESTS.length);
  for (const item of TESTS) assert.ok(item.name.startsWith('home/') && item.design, item.name);
});

test('each test passes at a fake home with no fault', async () => {
  const results = await run(home, null);
  for (const result of results) assert.equal(result.status, 'pass', why(result));
});

test('each test that uses the default revision also passes in the legacy revision', async () => {
  const results = await run(home, null, { options: { revision: 'legacy' } });
  for (const result of results) assert.equal(result.status, 'pass', why(result));
});

test('with no token, no test fails, and the others say what is missing', async () => {
  const results = await run(home, null, { options: { token: undefined, tokenB: undefined, artifact: undefined, signIn: 'none' } });
  for (const result of results) {
    assert.ok(['pass', 'skip'].includes(result.status), why(result));
    if (result.status === 'skip') assert.ok(result.reason.length > 20, result.name);
  }
  assert.ok(results.summary.pass > 15);
  assert.ok(results.summary.skip > 10);
});

// ---------------------------------------------------------------------------------------------
// One fault at a time: [the test, the fault, what the message must say]
// ---------------------------------------------------------------------------------------------

const without = (...keys) => value => { for (const key of keys) delete value[key]; return value; };
const with_ = more => value => ({ ...value, ...more });
const same = status => (res, { headers }) => { res.writeHead(status, { ...headers, 'Content-Type': 'application/json' }); res.end('{"error":{"code":"forbidden","message":"Sign in."}}'); };

const CASES = [
  ['home/metadata/served', { wellKnown: res => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('{}'); } }, /application\/json/],
  ['home/metadata/served', { wellKnown: res => { res.writeHead(302, { Location: '/sign-in' }); res.end(); } }, /status 200/],
  ['home/metadata/required-fields', { metadata: without('kinds') }, /"kinds"/],
  ['home/metadata/schema', { metadata: with_({ name: '' }) }, /\/name/],
  ['home/metadata/artifacts-address', { metadata: value => ({ ...value, artifacts: value.artifacts.slice(0, -1) }) }, /last character/],
  ['home/metadata/artifacts-address', { metadata: with_({ artifacts: 'https://other-home.example/a/' }) }, /origin/],
  ['home/metadata/page-file-limit', { metadata: value => { value.limits.max_file_bytes = 10485759; return value; } }, /10485760/],
  ['home/metadata/base-formats', { metadata: value => { value.kinds.image = ['image/png']; return value; } }, /image\/svg\+xml/],
  ['home/metadata/code-list', { metadata: value => { value.kinds.code = ['text/plain']; return value; } }, /"text\/\*"/],

  ['home/address/id-format', { idForm: id => `${id}?version=1` }, /no query/],
  ['home/address/id-format', { idForm: id => id.replace('http:', 'HTTP:') }, /lower case/],
  ['home/address/id-exact-string', { findId: id => String(id).replace(/\/$/, '') }, /"\/" at the end/],
  ['home/address/id-exact-string', { findId: id => String(id).split(/[?#]/)[0] }, /with a query/],
  ['home/address/id-exact-string', { findId: (id, all) => [...all.keys()].find(key => key === id || key.endsWith(`/${id}`)) }, /only the last part/],
  ['home/address/id-exact-string', { findId: id => { try { return decodeURIComponent(id); } catch { return id; } } }, /percent code/],
  ['home/address/unknown-id-not-found', { missingCode: 'invalid_request' }, /"not_found"/],
  ['home/address/descriptor', { descriptorType: 'application/json' }, /media type/],
  ['home/address/descriptor', { badDescriptor: true }, /must agree/],
  ['home/address/descriptor', { ignoresAccept: true }, /media type/],
  ['home/address/descriptor-names-the-home', { otherMcp: true }, /home\.mcp/],
  ['home/address/page-link-element', { link: () => '' }, /no such element/],
  ['home/address/page-link-element', { link: text => `<!-- ${text} -->` }, /no such element/],
  ['home/address/page-link-element', { link: text => text.replace('/a/', '/b/') }, /the href/],
  ['home/address/other-accept-gets-page', { pageType: 'application/json' }, /page for people/],
  ['home/address/vary-accept', { noVary: 'page' }, /page response/],
  ['home/address/vary-accept', { noVary: 'descriptor' }, /descriptor response/],
  ['home/address/opener-policy', { noOpener: 'page' }, /page for an artifact that is not there/],
  ['home/address/opener-policy', { noOpener: 'descriptor' }, /descriptor response/],
  ['home/address/id-exact-string', { findId: (id, all) => [...all.keys()].find(key => key.toLowerCase() === String(id).toLowerCase() && key.slice(0, 12) === String(id).slice(0, 12)) }, /the case of one letter/],
  ['home/address/referrer-policy', { referrer: 'no-referrer' }, /different from "no-referrer"/],
  ['home/address/frame-ancestors', { ancestors: '' }, /must have a Content-Security-Policy/],
  ['home/address/frame-ancestors', { ancestors: '; frame-ancestors https:' }, /origins that the home selected/],
  ['home/address/no-shared-cache', { cache: 'public, max-age=60' }, /shared cache/],
  ['home/address/no-shared-cache', { cache: null }, /shared cache/],
  ['home/address/no-shared-cache', { descriptorCache: 'max-age=60' }, /descriptor response/],
  ['home/address/missing-descriptor-404', { missingStatus: 403 }, /404/],
  ['home/address/hidden-descriptor-same', { hidden: same(403) }, /must be the same/],
  ['home/address/hidden-descriptor-same', { hidden: same(404) }, /must be the same/],
  ['home/address/hidden-page-same', { hidden: (res, { headers, wantsDescriptor }) => { res.writeHead(wantsDescriptor ? 404 : 403, { ...headers, 'Content-Type': 'text/html' }); res.end('<p>Ask for access.</p>'); } }, /must be the same/],
  ['home/address/hidden-tool-result-same', { hiddenCode: 'forbidden' }, /must be the same/],
  ['home/address/hidden-tool-result-same', { hiddenUploadCode: 'forbidden' }, /artifact_upload/],
  ['home/address/hidden-tool-result-same', { hiddenCode: 'forbidden', missingCode: 'forbidden' }, /"not_found"/],

  ['home/mcp/baseline-discover', { closed: 'server/discover' }, /HTTP status 401/],
  ['home/mcp/baseline-discover', { supportedVersions: [LEGACY] }, /supportedVersions/],
  ['home/mcp/legacy-initialize', { closed: 'initialize' }, /HTTP status 401/],
  ['home/mcp/legacy-initialize', { legacyAnswer: '2025-06-18' }, /protocolVersion/],
  ['home/mcp/legacy-initialize', { noLegacy: true }, /initialize/],
  ['home/mcp/legacy-initialized', { closed: 'notifications/initialized' }, /202/],
  ['home/mcp/baseline-tools-list', { closed: 'tools/list' }, /HTTP status 401/],
  ['home/mcp/baseline-tools-list', { emptyList: true }, /must not be empty/],
  ['home/mcp/legacy-tools-list', { closed: 'tools/list' }, /HTTP status 401/],
  ['home/mcp/baseline-extension', { extension: null }, /extensions/],
  ['home/mcp/baseline-extension', { extension: { versions: ['0.2', '0.3'] } }, /spec_versions/],
  ['home/mcp/legacy-extension', { extension: null }, /extensions/],
  ['home/mcp/legacy-extension', { extension: { version: '0.2' } }, /spec_versions/],
  ['home/mcp/unknown-revision', { anyRevision: true }, /400/],
  ['home/mcp/unknown-revision', { noBaseline: true, anyRevision: true }, /data\.supported/],
  ['home/mcp/no-session-id', { session: true }, /Mcp-Session-Id/],
  ['home/mcp/get-405', { getStream: true }, /405/],
  ['home/mcp/other-methods-405', { deletes: true }, /DELETE/],
  ['home/mcp/client-unknown-version', { servesUnknownVersion: 'artifact_edit' }, /artifact_edit/],
  ['home/mcp/client-unknown-version', { servesUnknownVersion: 'artifact_list' }, /artifact_list/],
  ['home/mcp/each-call-alone', { needsHandshake: 1 }, /no initialize/],
  ['home/mcp/no-request-to-client', { asks: 'artifact_read' }, /artifact_read.*2026-07-28[\s\S]*artifact_read.*2025-11-25/],
  ['home/mcp/no-request-to-client', { asks: 'artifact_edit' }, /artifact_edit/],
  ['home/mcp/client-without-extension', { needsDeclaration: true }, /declares nothing/],
  ['home/mcp/client-unknown-version', { unknownVersion: 'served' }, /-32602/],
  ['home/mcp/client-unknown-version', { unknownVersion: 'unsupported' }, /-32602/],
  ['home/mcp/client-unknown-version', { unknownVersion: 'no-data' }, /data\.supported/],
  ['home/mcp/client-unknown-version', { unknownVersion: 'other-requested' }, /data\.requested/],
  ['home/mcp/unknown-argument-ignored', { extraArguments: true }, /does not define/],
  ['home/mcp/tools-mandatory', { withoutTools: ['artifact_export'] }, /artifact_export/],
  ['home/mcp/tools-mandatory', { tool: (item, era) => (era === 'legacy' && item.name === 'artifact_read' ? { ...item, name: 'read' } : item) }, /artifact_read.*2025-11-25/],
  ['home/mcp/tools-read-only-hint', { tool: item => { if (item.name === 'artifact_list') delete item.annotations; return item; } }, /artifact_list/],
  ['home/mcp/tools-read-only-hint', { tool: item => { if (item.name === 'artifact_storage_read') item.annotations.readOnlyHint = false; return item; } }, /artifact_storage_read/],
  ['home/mcp/tools-input-schema', { tool: item => { if (item.name === 'artifact_edit') item.inputSchema.required = ['id']; return item; } }, /artifact_edit/],
  ['home/mcp/tools-input-schema', { tool: without('inputSchema') }, /declares no schema/],
  ['home/mcp/tools-output-schema', { tool: item => { if (item.name === 'artifact_read') item.outputSchema = { type: 'object' }; return item; } }, /artifact_read/],
  ['home/results/two-forms', { result: value => ({ content: value.content, ...(value.isError ? { isError: true } : {}) }) }, /structuredContent/],
  ['home/results/two-forms', { result: value => ({ ...value, content: [] }) }, /one text content block/],
  ['home/results/two-forms', { result: (value, isError) => (isError ? { ...value, content: [{ type: 'text', text: 'There is no such artifact.' }] } : value) }, /id that is not there must hold the same JSON/],
  ['home/results/output-schema', { body: (value, name) => (name === 'artifact_history' ? { records: value.versions } : value) }, /artifact_history/],
  ['home/results/output-schema', { body: (value, name, isError) => (isError ? { code: 'not_found' } : value) }, /id that is not there/],

  ['home/auth/no-token-401', { no401: true }, /"not_found"/],
  ['home/auth/challenge', { challenge: null }, /WWW-Authenticate/],
  ['home/auth/challenge', { challenge: 'Bearer scope="artifact.read"' }, /resource_metadata/],
  ['home/auth/challenge', { noScope: true }, /with artifact\.read/],
  ['home/auth/challenge', { oneScope: true }, /the two scopes/],
  ['home/auth/read-scope-cannot-write', { noScope: true }, /parameter "scope"/],
  ['home/auth/challenge', { challenge: 'Basic realm="x"' }, /Bearer/],
  ...['server/discover', 'initialize', 'tools/list'].map(method => ['home/auth/invalid-token-401', { badTokenServed: method }, new RegExp(`${method} with a token that the home did not give`)]),
  ['home/auth/token-before-arguments', { argumentsFirst: true }, /no arguments must get HTTP 401/],
  ['home/auth/token-before-arguments', { versionFirst: true }, /-32602/],
  ['home/auth/token-only-in-the-header', { tokenInQuery: true }, /in the query/],
  ['home/auth/token-only-in-the-header', { tokenInCookie: true }, /in a cookie/],
  ['home/auth/client-document-missing', { refuseType: 'application/json' }, /page for the person/],
  ['home/auth/sign-in-page-frame', { signInPolicy: null }, /must have a Content-Security-Policy/],
  ['home/auth/sign-in-page-frame', { signInPolicy: '*' }, /origins that the home selected/],
  ['home/auth/sign-in-page-frame', { signInReferrer: 'no-referrer' }, /Referrer-Policy/],
  ['home/auth/client-refused-at-token-endpoint', { clientError: 'invalid_request' }, /invalid_client/],
  ['home/auth/redirect-address-not-permitted', { errorToAnyAddress: true }, /must not send the person there/],
  ['home/auth/redirect-address-not-permitted', { documentText: true }, /client_name/],
  ['home/auth/pkce-verifier', { noVerifier: true }, /must get no token/],
  ['home/auth/resource-necessary', { tokenAnyResource: true }, /A token request with no "resource"/],
  ['home/auth/resource-necessary', { anyResource: 'works' }, /gave a token/],
  ['home/auth/resource-necessary', { resourceError: 'invalid_request' }, /authorization request with no "resource"/],
  ['home/auth/no-scope-is-two-scopes', { needsScope: true }, /no "scope" is correct/],
  ['home/auth/no-scope-is-two-scopes', { defaultScope: 'artifact.read' }, /artifact_edit/],
  ['home/auth/loopback-client-not-verified', { verifies: true }, /verified/],
  ...['artifact_list', 'artifact_render', 'artifact_storage_read', 'artifact_create'].map(tool => ['home/auth/public-artifact-tools', { publicTool: tool }, new RegExp(tool)]),
  ['home/auth/write-scope-cannot-read', { noScopeCheck: 'artifact_render' }, /artifact_render/],
  ['home/auth/write-scope-cannot-read', { noScopeCheck: 'artifact_storage_read' }, /artifact_storage_read/],
  ['home/auth/write-scope-cannot-read', { argumentsBeforeScope: true }, /no arguments/],
  ['home/auth/write-scope-cannot-read', { forgetsHeld: true }, /artifact\.read and artifact\.write/],
  ['home/auth/read-scope-cannot-write', { noScopeCheck: 'artifact_storage_write' }, /artifact_storage_write/],
  ['home/auth/invalid-token-401', { acceptsAnyToken: true }, /HTTP 401/],
  ['home/auth/no-credentials-header', { allowsCredentials: '/mcp' }, /MCP endpoint to OPTIONS/],
  ['home/auth/no-credentials-header', { allowsCredentials: '/token' }, /token endpoint to POST/],
  ['home/auth/public-artifact-tools', { publicHistory: true }, /artifact_history for a public artifact/],
  ['home/auth/no-token-same-answer', { tellsIfThere: true }, /must be the same/],
  ['home/auth/protected-resource-metadata', { noResourceMetadata: true }, /RFC 9728/],
  ['home/auth/protected-resource-metadata', { resource: with_({ resource: 'https://other-home.example/mcp' }) }, /"resource"/],
  ['home/auth/protected-resource-metadata', { resource: with_({ authorization_servers: [] }) }, /authorization_servers/],
  ['home/auth/scopes-supported', { resource: with_({ scopes_supported: ['artifact.read'] }) }, /artifact\.write/],
  ['home/auth/authorization-server-metadata', { noServerMetadata: true }, /RFC 8414/],
  ['home/auth/authorization-server-metadata', { server: with_({ issuer: 'https://other-home.example' }) }, /"issuer"/],
  ['home/auth/authorization-server-metadata', { server: without('token_endpoint') }, /token_endpoint/],
  ['home/auth/pkce-s256', { server: with_({ code_challenge_methods_supported: ['plain'] }) }, /S256/],
  ['home/auth/client-documents-advertised', { server: without('client_id_metadata_document_supported') }, /client_id_metadata_document_supported/],
  ['home/auth/new-client-accepted', { refusesNewClient: true }, /did not see before/],
  ['home/auth/new-client-accepted', { refusesNewClient: true, refuseStatus: 200 }, /invalid_client/],
  ['home/auth/loopback-any-port', { samePortOnly: true }, /53917/],
  ['home/auth/client-document-missing', { sendsUnknownClientBack: true }, /redirect address/],
  ['home/auth/client-error-no-detail', { tellsDetail: true }, /no document came back/],
  ['home/auth/sign-in', { refusesNewClient: true }, /complete the sign-in/, { token: undefined }],
  ['home/auth/sign-in', { tokenFails: true }, /invalid_grant/],
  ['home/auth/read-scope-cannot-write', { readIncludesWrite: true }, /artifact_edit/],
  ['home/auth/read-scope-cannot-write', { noScopeError: true }, /insufficient_scope/],
  ['home/auth/write-scope-cannot-read', { writeIncludesRead: true }, /artifact_describe/],
  ['home/auth/token-for-other-resource', { anyResource: 'works' }, /different resource/],
];

test('there is a fault for each test', () => {
  const covered = new Set(CASES.map(([name]) => name));
  assert.deepEqual(TESTS.map(item => item.name).filter(name => !covered.has(name)), []);
});

for (const [name, faults, message] of CASES) {
  test(`${name} fails: ${Object.keys(faults).join(', ')} (${message})`, async () => {
    // The artifact of the run is made before the fault, as at a home that has only this one fault.
    const needsArtifact = TESTS.find(item => item.name === name).needs.includes('artifact');
    const [result] = await run(home, [name], { faults, before: needsArtifact && !faults.idForm && !faults.otherMcp ? helpers.readableArtifact : undefined });
    assert.equal(result.status, 'fail', why(result));
    assert.match(failures(result), message);
  });
}

// ---------------------------------------------------------------------------------------------
// When the suite cannot decide, the test says so
// ---------------------------------------------------------------------------------------------

const UNDECIDED = [
  ['home/address/hidden-page-same', { allPublic: true }, /public/],
  ['home/address/hidden-tool-result-same', { seenByAll: true }, /User b can describe/],
  ['home/address/other-accept-gets-page', { pageRedirect: true }, /redirect/],
  ['home/auth/client-document-missing', { checksClientLater: true }, /cannot tell/],
  ['home/auth/read-scope-cannot-write', { bothScopes: true }, /one scope/],
  ['home/auth/client-refused-at-token-endpoint', { codeBeforeClient: true }, /the code before the client/],
  ['home/auth/redirect-address-not-permitted', { anyRedirect: true }, /sign-in page/],
  ['home/auth/scopes-supported', { noResourceMetadata: true }, /no protected resource metadata/],
  ['home/auth/challenge', { no401: true }, /not 401/],
  ['home/mcp/baseline-discover', { rateLimit: 10 }, /429/],
];
for (const [name, faults, reason] of UNDECIDED) {
  test(`${name} is untestable: ${Object.keys(faults).join(', ')}`, async () => {
    const [result] = await run(home, [name], { faults, before: TESTS.find(item => item.name === name).needs.includes('artifact') ? helpers.readableArtifact : undefined });
    assert.equal(result.status, 'untestable', why(result));
    assert.match(result.reason, reason);
  });
}

test('an output schema that the home does not declare gives skip', async () => {
  const [result] = await run(home, ['home/mcp/tools-output-schema'], { faults: { tool: without('outputSchema') } });
  assert.equal(result.status, 'skip', why(result));
});

test('a refusal of the client says nothing when nobody can get the client document', async () => {
  site.document = null;
  try {
    const [result] = await run(home, ['home/auth/new-client-accepted'], { faults: { refusesNewClient: true } });
    assert.equal(result.status, 'untestable', why(result));
    assert.match(result.reason, /could not read/);
  } finally {
    site.document = CLIENT_DOCUMENT;
  }
});

test('a driver that does not complete the sign-in does not make the home fail', async () => {
  home.setFaults({});
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, signIn: 'driver' }, { signInDriver: async () => { throw new Error('the button is not there'); } });
  const [result] = await runTests({ tests: TESTS.filter(item => item.name === 'home/auth/sign-in'), ctx, requirements: {} });
  assert.equal(result.status, 'untestable', why(result));
  assert.match(result.reason, /the button is not there/);
});

// ---------------------------------------------------------------------------------------------
// What must not count as a failure
// ---------------------------------------------------------------------------------------------

test('a page that repeats the address that was asked passes, with a note', async () => {
  const [result] = await run(home, ['home/address/hidden-page-same'], { faults: { echoAddress: true } });
  assert.equal(result.status, 'pass', why(result));
  assert.equal(result.notes.length, 1);
});

test('a text for people in a declared schema passes, with a note', async () => {
  const [result] = await run(home, ['home/mcp/tools-input-schema'], { faults: { tool: item => { item.inputSchema.description = 'Other text.'; return item; } } });
  assert.equal(result.status, 'pass', why(result));
  assert.match(result.notes.join('\n'), /text for people/);
});

test('one rate limit with Retry-After does not change the result', async () => {
  const [result] = await run(home, ['home/mcp/baseline-discover'], { faults: { rateLimit: 1 } });
  assert.equal(result.status, 'pass', why(result));
});

test('a token for a different resource that the home refuses passes', async () => {
  const [result] = await run(home, ['home/auth/token-for-other-resource'], { faults: { anyResource: 'refused at the home' } });
  assert.equal(result.status, 'pass', why(result));
  assert.equal(result.checks.length, 1);
  assert.match(result.checks[0].message, /HTTP 401/);
});

test('after 28 July 2027 a home can stop the legacy revision', async () => {
  home.setFaults({});
  const ctx = await createSession({ origin: home.origin, signIn: 'none' });
  const last = Date.UTC(2027, 6, 28, 23, 59, 59);
  assert.deepEqual(await servedRevisions(ctx, last + 1000), ['baseline', 'legacy']);
  home.setFaults({ noLegacy: true });
  assert.deepEqual(await servedRevisions(ctx, last), ['baseline', 'legacy']);
  assert.deepEqual(await servedRevisions(ctx, last + 1000), ['baseline']);
  home.setFaults({});
});

// ---------------------------------------------------------------------------------------------
// The helpers
// ---------------------------------------------------------------------------------------------

test('compareAnswers: only a part that changes on each request is not a difference', () => {
  const answer = (body, headers = {}) => ({ status: 200, headers: new Headers(headers), bytes: Buffer.from(body) });
  const compare = (first, again, missing) => helpers.compareAnswers({ first, again, missing, id: 'https://home.example/a/aaaa1111', missingId: 'https://home.example/a/bbbb2222' });
  assert.equal(compare(answer('x'), answer('x'), answer('x')).same, true);
  assert.equal(compare(answer('n=abcd1234 x'), answer('n=efgh5678 x'), answer('n=ijkl9012 x')).same, true);
  assert.equal(compare(answer('n=abcd1234 x'), answer('n=efgh5678 x'), answer('n=ijkl9012 y')).same, false);
  assert.equal(compare(answer('n=abcd1234'), answer('n=abcd1234'), answer('n=ijkl9012')).same, false);
  assert.equal(compare(answer('x', { etag: 'a' }), answer('x', { etag: 'a' }), answer('x')).same, false);
  assert.equal(compare(answer('x'), answer('x'), answer('x', { 'x-more': '1' })).same, false);
  assert.equal(compare(answer('go to /a/aaaa1111'), answer('go to /a/aaaa1111'), answer('go to /a/bbbb2222')).same, true);
  assert.equal(compare({ ...answer('x'), status: 403 }, { ...answer('x'), status: 403 }, answer('x')).same, false);
});

test('madeUpId keeps the form of an id and gives a different one', () => {
  const ctx = { origin: 'https://home.example', metadata: { artifacts: 'https://home.example/a/' } };
  const id = 'https://home.example/a/7f3c9e21-ABCD';
  const made = helpers.madeUpId(ctx, id);
  assert.notEqual(made, id);
  assert.match(made, /^https:\/\/home\.example\/a\/[0-9][a-z][0-9][a-z][0-9][a-z][0-9]{2}-[A-Z]{4}$/);
  assert.match(helpers.madeUpId(ctx, 'https://home.example/a/7'), /conformance-/);
  assert.match(helpers.madeUpId(ctx), /^https:\/\/home\.example\/a\/conformance-/);
});

test('alternateLinks reads the element, and not a comment, a script or a text', () => {
  const links = html => helpers.alternateLinks({ status: 200, headers: new Headers({ 'content-type': 'text/html' }), bytes: Buffer.from(html) });
  const type = `type="${DESCRIPTOR_TYPE}"`;
  assert.deepEqual(links(`<LINK href='https://home.example/a/1?a&amp;b' ${type} rel="x Alternate">`), ['https://home.example/a/1?a&b']);
  assert.deepEqual(links(`<script>"<link rel=alternate ${type} href=x>"</script><!-- <link rel=alternate ${type} href=y> -->`), []);
  assert.deepEqual(links(`<link rel=stylesheet ${type} href=x><link rel=alternate type=text/html href=y>`), []);
  const started = Date.now();
  for (const part of ['<link "', '<link ', '<link a ', '<!--', '<script', '<link a="b" ']) links(part.repeat(80_000));
  assert.ok(Date.now() - started < 5000, 'a hostile page must not stop the suite');
});

test('no report has a token of the run or of a test', async () => {
  home.setFaults({});
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, tokenB: TOKEN_B, signIn: 'driver' }, { signInDriver });
  const names = ['home/auth/read-scope-cannot-write', 'home/auth/sign-in', 'home/auth/invalid-token-401'];
  const results = await runTests({ tests: TESTS.filter(item => names.includes(item.name)), ctx, requirements: {} });
  const text = JSON.stringify(jsonReport(results));
  assert.ok(ctx.secrets().length > 3, 'the tokens that the tests got are secrets of the run');
  for (const secret of ctx.secrets()) assert.ok(!text.includes(secret));
  assert.ok(!/\bat-[0-9a-f]{12}/.test(text) && !/code-[0-9a-f]{8}/.test(text));
});

const PUBLISHED_CLIENT = new URL('../../docs/conformance/client.json', import.meta.url);
test('the suite reads the published client document that the repository has', { skip: existsSync(PUBLISHED_CLIENT) ? false : 'docs/conformance/client.json is not there' }, () => {
  const published = JSON.parse(readFileSync(PUBLISHED_CLIENT, 'utf8'));
  assert.equal(published.client_id, DEFAULT_CLIENT_ID);
  assert.ok(published.redirect_uris.includes('http://127.0.0.1/callback'), 'the address of the tests of signin.mjs');
});
