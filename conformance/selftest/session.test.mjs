// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/session.mjs and of the command line, against a small fake home that the test starts
// on this computer. The fake home is not a home that conforms: it does only what these tests need.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { clearTests, defineTest, jsonReport, runTests, TestStop, textReport } from '../lib/runner.mjs';
import { readProbeSettings } from '../lib/chrome.mjs';
import {
  ArtifactSetupError, commonWireVersion, createSession, DEFAULT_CLIENT_ID, isKnownNeed, loadFixtureIndex,
  normalizeOrigin, readFixtureCase, SessionError, stopWhenUploadsWait, toolFailure, usableAddress, WIRE_VERSIONS,
} from '../lib/session.mjs';

const SUITE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = path.join(SUITE_ROOT, 'bin', 'pa-conformance.mjs');
const RUNNER_URL = pathToFileURL(path.join(SUITE_ROOT, 'lib', 'runner.mjs')).href;
const TOKEN_A = 'tok-a-7f3c9e1b5d2a4c6e';
const TOKEN_B = 'tok-b-0a9b8c7d6e5f4a3b';
const ALL_TOOLS = ['artifact_describe', 'artifact_read', 'artifact_edit', 'artifact_history', 'artifact_export', 'artifact_create', 'artifact_upload'];

const closers = [];
const temporary = [];
after(async () => {
  for (const close of closers) await close();
  for (const folder of temporary) await rm(folder, { recursive: true, force: true });
});

async function tempDir() {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'pa-conformance-session-'));
  temporary.push(folder);
  return folder;
}

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/**
 * Starts a fake home. `config` changes what it does:
 *   metadata(origin) -> the metadata object;  wellKnown(origin) -> { status, headers, body }
 *   tools: names;  anonymousTools: false -> tools/list needs a token;  extensions: server capabilities
 *   create: 'ok' | 'error' | 'upload-only' (inline base64 is "unsupported") | 'rate-limit-once'
 */
async function startFakeHome(config = {}) {
  const log = { requests: [], creates: [], uploads: new Map(), puts: [], rpc: [] };
  const tokens = new Map([[TOKEN_A, 'a'], [TOKEN_B, 'b']]);
  let origin = '';
  let counter = 0;
  let uploadCounter = 0;
  let rateLimited = false;
  const defaultMetadata = () => ({
    spec_versions: ['0.2'],
    name: 'Fake home',
    mcp: `${origin}/mcp`,
    artifacts: `${origin}/a/`,
    kinds: {
      page: ['text/html'],
      document: ['text/markdown'],
      image: ['image/svg+xml', 'image/png'],
      code: ['text/*'],
      file: ['application/pdf'],
      'com.example/whiteboard': ['application/json'],
    },
    limits: { max_files: 100, max_file_bytes: 10485760, max_artifact_bytes: 52428800, max_inline_bytes: 1000 },
    fetch_hosts: [],
  });
  const tool = name => ({ name, description: `The tool ${name}.`, inputSchema: { type: 'object' } });
  const result = (id, structured, isError = false) => ({
    jsonrpc: '2.0',
    id,
    result: { resultType: 'complete', content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, ...(isError ? { isError: true } : {}) },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const body = await readBody(req);
    log.requests.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null });
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };

    if (url.pathname === '/.well-known/portable-artifact') {
      if (config.wellKnown) {
        const custom = config.wellKnown(origin);
        res.writeHead(custom.status, custom.headers ?? {});
        return res.end(custom.body ?? '');
      }
      return json(200, config.metadata ? config.metadata(origin, defaultMetadata()) : defaultMetadata());
    }
    if (url.pathname === '/elsewhere') return json(200, defaultMetadata());
    if (url.pathname.startsWith('/upload/') && req.method === 'PUT') {
      const upload = log.uploads.get(url.pathname.slice('/upload/'.length));
      log.puts.push({ authorization: req.headers.authorization ?? null, bytes: body, known: upload !== undefined });
      if (!upload) { res.writeHead(404); return res.end(); }
      upload.bytes = body;
      res.writeHead(config.putStatus ?? 204);
      return res.end();
    }
    if (url.pathname !== '/mcp') { res.writeHead(404); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); return res.end(); }

    let message;
    try { message = JSON.parse(body.toString('utf8')); } catch { return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    log.rpc.push({ method: message.method, tool: message.params?.name ?? null, protocol: req.headers['mcp-protocol-version'] ?? null, authorization: req.headers.authorization ?? null });
    const capabilities = { tools: {}, extensions: config.extensions ?? { 'org.portableartifact/artifact': { versions: ['0.2'] } } };
    const user = tokens.get(String(req.headers.authorization ?? '').replace(/^Bearer /, '')) ?? null;
    const challenge = { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` };

    if (message.method === 'server/discover') return json(200, { jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities, ttlMs: 0, cacheScope: 'public' } });
    if (message.method === 'initialize') return json(200, { jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25', capabilities, serverInfo: { name: 'fake-home', version: '0' } } });
    if (message.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
    if (message.method === 'tools/list') {
      if (config.anonymousTools === false && user === null) return json(401, { error: 'invalid_token' }, challenge);
      if (config.echoToken) return json(200, { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: `No list for\n${req.headers.authorization}` } });
      return json(200, { jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', tools: (config.tools ?? ALL_TOOLS).map(tool), ttlMs: 0, cacheScope: 'public' } });
    }
    if (message.method !== 'tools/call') return json(404, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    if (user === null) return json(401, { error: 'invalid_token' }, challenge);

    const args = message.params.arguments ?? {};
    if (message.params.name === 'artifact_upload') {
      if (config.uploadsWait) return json(200, result(message.id, { error: { code: 'too_large', message: 'You have too many uploads that no call used.' } }, true));
      uploadCounter += 1;
      const key = `link-${uploadCounter}-${createHash('sha256').update(String(uploadCounter)).digest('hex').slice(0, 24)}`;
      log.uploads.set(key, { id: `upload-${uploadCounter}`, size: args.size, sha256: args.sha256, user, bytes: null });
      return json(200, result(message.id, { upload: `upload-${uploadCounter}`, url: config.uploadUrl ?? `${origin}/upload/${key}`, expires: '2027-01-01T00:00:00Z' }));
    }
    if (message.params.name === 'artifact_create') {
      log.creates.push({ user, args, protocol: req.headers['mcp-protocol-version'] ?? null });
      if (config.create === 'rate-limit-once' && !rateLimited) {
        rateLimited = true;
        res.writeHead(429, config.retryAfter === null ? {} : { 'retry-after': config.retryAfter ?? '0' });
        return res.end();
      }
      if (config.create === 'error') return json(200, result(message.id, { error: { code: 'invalid_edit', message: 'The entry file is not there.', rule: 'K-ENTRY-1' } }, true));
      if (config.create === 'unsupported') return json(200, result(message.id, { error: { code: 'unsupported', message: 'Not here.' } }, true));
      if (config.create === 'upload-only' && args.files.some(file => file.encoding === 'base64')) {
        return json(200, result(message.id, { error: { code: 'unsupported', message: 'Send a file that is not text through artifact_upload.' } }, true));
      }
      if (config.createResult) return json(200, result(message.id, config.createResult(origin, args, req)));
      counter += 1;
      return json(200, result(message.id, {
        spec: '0.2', id: `${origin}/a/${counter}`, kind: args.kind, title: args.title, entry: args.entry ?? 'index.html', version: 'v1',
        files: args.files.map(file => ({ path: file.path })),
      }));
    }
    return json(200, result(message.id, { error: { code: 'not_found', message: 'No such artifact.' } }, true));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
  closers.push(close);
  return { origin, log, close };
}

async function rejectsSession(promise, kind, pattern) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof SessionError, `expected a SessionError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.kind, kind);
    assert.match(error.message, pattern);
    return true;
  });
}

// ---------------------------------------------------------------------------------------------

test('small helpers: the wire version, the origin and the preconditions', () => {
  assert.deepEqual([...WIRE_VERSIONS], ['0.2']);
  assert.equal(commonWireVersion(['0.2']), '0.2');
  assert.equal(commonWireVersion(['0.3', '0.2']), '0.2');
  assert.equal(commonWireVersion(['0.2.0', '0.1.0-draft.1', '0.3.0-draft.1']), null, 'a draft value matches only the same value');
  assert.equal(commonWireVersion('0.2'), null);
  assert.equal(commonWireVersion(undefined), null);

  assert.equal(normalizeOrigin('https://home.example/some/path?x=1'), 'https://home.example');
  assert.equal(normalizeOrigin('home.example'), 'https://home.example');
  assert.equal(normalizeOrigin('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
  assert.equal(normalizeOrigin('http://localhost:3000'), 'http://localhost:3000');
  for (const bad of ['', 'http://home.example', 'ftp://home.example', 'https://user:pw@home.example', 'https://']) {
    assert.throws(() => normalizeOrigin(bad), error => error instanceof SessionError && error.kind === 'usage' && !error.message.includes('pw@'), bad);
  }

  for (const need of ['create', 'import', 'upload', 'render', 'list', 'second-user', 'oauth', 'fetch', 'runtime', 'kind:slides', 'kind:slides:text/html', 'tool:artifact_storage_read', 'user', 'chrome', 'artifact', 'files-origin']) {
    assert.equal(isKnownNeed(need), true, need);
  }
  for (const need of ['creates', 'tool:', 'kind:', 'tool:<name>', '', null]) assert.equal(isKnownNeed(need), false, String(need));
});

test('toolFailure reads each way in which a tool call can fail', () => {
  const ok = { http: { status: 200 }, rpcError: null, isError: false, structured: { id: 'x' }, raw: {} };
  assert.equal(toolFailure(ok), null);
  assert.match(toolFailure({ http: { status: 401, wwwAuthenticate: { params: { error: 'invalid_token' } } }, rpcError: null }).summary, /HTTP status 401 \(invalid_token\)/);
  assert.match(toolFailure({ http: { status: 200 }, rpcError: { code: -32603, message: 'Internal error' } }).summary, /JSON-RPC error \(code -32603: Internal error\)/);
  assert.deepEqual(toolFailure({ http: { status: 200 }, isError: true, structured: { error: { code: 'invalid_edit', message: 'No.', rule: 'K-PAGE-1' } } }), { code: 'invalid_edit', summary: 'the error invalid_edit, rule K-PAGE-1: No.' });
  assert.equal(toolFailure({ http: { status: 200 }, isError: true, structured: { code: 'conflict', message: 'x' } }).code, 'conflict');
  assert.equal(toolFailure({ http: { status: 200 }, isError: true, structured: { error: 'unsupported' } }).code, 'unsupported');
  assert.equal(toolFailure({ http: { status: 200 }, isError: true, text: 'plain words' }).code, null);
  assert.match(toolFailure({ http: { status: 200 }, inputRequired: true }).summary, /input_required/);
  assert.match(toolFailure({ http: { status: 200 }, raw: null }).summary, /no JSON-RPC response/);
  assert.match(toolFailure(null).summary, /no result/);
});

test('createSession reads the home metadata, the wire version, the tools and the users', async () => {
  const home = await startFakeHome();
  const lines = [];
  const ctx = await createSession({ origin: `${home.origin}/ignored/path`, token: TOKEN_A, only: ['home/x'], log: line => lines.push(line) });

  assert.equal(ctx.origin, home.origin);
  assert.equal(ctx.wire, '0.2');
  assert.equal(ctx.metadata.name, 'Fake home');
  assert.equal(ctx.metadataResponse.status, 200);
  assert.deepEqual(ctx.kinds.page, ['text/html']);
  assert.equal(ctx.limits.max_inline_bytes, 1000);
  assert.equal(ctx.mcpEndpoint, `${home.origin}/mcp`);
  assert.deepEqual(Object.keys(ctx.tools).sort(), [...ALL_TOOLS].sort());
  assert.equal(ctx.tools.artifact_create.name, 'artifact_create');
  assert.equal(ctx.has('artifact_create'), true);
  assert.equal(ctx.has('artifact_render'), false);
  assert.equal(ctx.has('toString'), false);
  assert.equal(ctx.has('__proto__'), false);
  assert.equal(ctx.revision, 'baseline');
  assert.deepEqual(ctx.setup, { problems: [], notes: [] });
  assert.deepEqual(ctx.discovery.extension, { versions: ['0.2'] });
  assert.equal(ctx.clientId, DEFAULT_CLIENT_ID);
  assert.equal(ctx.signInMode, 'none', 'with a token and no --sign-in there is no sign-in');

  // The users.
  assert.deepEqual(ctx.user('a'), { name: 'a', token: TOKEN_A });
  assert.deepEqual(ctx.user(), { name: 'a', token: TOKEN_A });
  assert.deepEqual(ctx.user('none'), { name: 'none', token: null });
  assert.equal(ctx.hasUser('a'), true);
  assert.equal(ctx.hasUser('b'), false);
  assert.deepEqual(ctx.user('b'), { name: 'b', token: null }, 'a user that the run does not have has no token');
  assert.throws(() => ctx.mcp('b'), error => error instanceof TestStop && error.status === 'skip' && /--token-b/.test(error.reason));
  assert.throws(() => ctx.user('c'), TypeError);
  assert.deepEqual(ctx.userSources(), { a: 'given', b: null });
  assert.deepEqual(ctx.secrets(), [TOKEN_A]);

  // The options are there, but not the token.
  assert.deepEqual(ctx.options.only, ['home/x']);
  assert.equal(ctx.options.token, '(present)');
  assert.ok(!JSON.stringify(ctx.options).includes(TOKEN_A));
  assert.ok(!lines.join('\n').includes(TOKEN_A), 'no log line has the token');
  assert.ok(lines.some(line => /Tool list: 7 tools, read with no token/.test(line)));

  // What went on the wire before the first test: no token at all.
  assert.deepEqual(home.log.requests.map(item => item.authorization), home.log.requests.map(() => null));
  assert.deepEqual(home.log.rpc.map(item => item.method), ['server/discover', 'tools/list']);
  assert.equal(home.log.requests[0].path, '/.well-known/portable-artifact');
});

test('the home metadata is read with no redirect', async () => {
  const home = await startFakeHome({ wellKnown: origin => ({ status: 302, headers: { location: `${origin}/elsewhere` } }) });
  await rejectsSession(createSession({ origin: home.origin, token: TOKEN_A }), 'home', /status 302.*redirect to http:\/\/127\.0\.0\.1:\d+\/elsewhere.*does not follow/s);
  assert.deepEqual(home.log.requests.map(item => item.path), ['/.well-known/portable-artifact'], 'the suite did not go to the target of the redirect');
  assert.equal(home.log.requests[0].authorization, null);
});

test('a home with no usable metadata stops the run with a clear message', async () => {
  const notFound = await startFakeHome({ wellKnown: () => ({ status: 404 }) });
  await rejectsSession(createSession({ origin: notFound.origin }), 'home', /Expected status 200 and a JSON object.*status 404/);

  const html = await startFakeHome({ wellKnown: () => ({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' }) });
  await rejectsSession(createSession({ origin: html.origin }), 'home', /Expected a JSON object.*not JSON/);

  const list = await startFakeHome({ wellKnown: () => ({ status: 200, body: '[1,2]' }) });
  await rejectsSession(createSession({ origin: list.origin }), 'home', /not an object/);

  const closed = await startFakeHome();
  await closed.close();
  await rejectsSession(createSession({ origin: closed.origin }), 'home', /could not be read/);

  await rejectsSession(createSession({ origin: 'http://home.example' }), 'usage', /plain http only for an address of this computer/);
  await rejectsSession(createSession({}), 'usage', /Give the origin/);
});

test('the suite and the home must have a wire version in common', async () => {
  const older = await startFakeHome({ metadata: (origin, base) => ({ ...base, spec_versions: ['0.1.0-draft.1', '0.3'] }) });
  await rejectsSession(createSession({ origin: older.origin, token: TOKEN_A }), 'home', /no version of the specification in common.*\["0\.2"\].*\["0\.1\.0-draft\.1","0\.3"\]/s);
  assert.equal(older.log.rpc.length, 0, 'the suite did not use the MCP endpoint of a home with no version in common');

  const none = await startFakeHome({ metadata: (origin, base) => ({ ...base, spec_versions: undefined }) });
  await rejectsSession(createSession({ origin: none.origin }), 'home', /no version of the specification in common.*no list/s);

  const newer = await startFakeHome({ metadata: (origin, base) => ({ ...base, spec_versions: ['0.3', '0.2'] }) });
  assert.equal((await createSession({ origin: newer.origin, signIn: 'none' })).wire, '0.2');
});

test('the MCP endpoint of the metadata must be an https address (or an address of this computer)', async () => {
  for (const mcp of [undefined, 42, 'not an address', 'http://home.example/mcp', 'https://user:pw@home.example/mcp', 'file:///mcp']) {
    const home = await startFakeHome({ metadata: (origin, base) => ({ ...base, mcp }) });
    await rejectsSession(createSession({ origin: home.origin, token: TOKEN_A }), 'home', /"mcp" of the home metadata/);
    assert.deepEqual(home.log.requests.map(item => item.authorization), [null], 'no token went out');
  }
});

test('a token that is not usable is refused, and the message does not show it', async () => {
  const home = await startFakeHome();
  await assert.rejects(createSession({ origin: home.origin, token: 'has a space and-more-text' }), error => error instanceof SessionError && error.kind === 'usage' && /--token/.test(error.message) && !error.message.includes('and-more-text'));
  await rejectsSession(createSession({ origin: home.origin, tokenB: 'line\nbreak' }), 'usage', /--token-b/);
  await rejectsSession(createSession({ origin: home.origin, token: TOKEN_A, revision: 'newest' }), 'usage', /--revision/);
  await rejectsSession(createSession({ origin: home.origin, token: TOKEN_A, signIn: 'magic' }), 'usage', /--sign-in/);
  await rejectsSession(createSession({ origin: home.origin, signIn: 'driver' }), 'usage', /--sign-in-driver/);
});

test('ctx.mcp gives a client for each user and each revision, and the token goes only to the MCP endpoint', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, tokenB: TOKEN_B });
  home.log.requests.length = 0;
  home.log.rpc.length = 0;

  const a = ctx.mcp();
  assert.equal(a.revision, 'baseline');
  assert.equal(a.hasToken, true);
  assert.equal(a.endpoint, `${home.origin}/mcp`);
  assert.equal(ctx.mcp('a'), a, 'the same client comes back');
  assert.notEqual(ctx.mcp('a', 'baseline', { fresh: true }), a);
  assert.equal(ctx.mcp('none').hasToken, false);
  assert.equal(ctx.mcp(null).hasToken, false);
  assert.equal(ctx.mcp('b').hasToken, true);
  assert.equal(ctx.mcp('a', 'legacy').revision, 'legacy');
  assert.equal(ctx.mcp('a', 'baseline', { declareExtension: false }).declareExtension, false);
  assert.throws(() => ctx.mcp('a', 'newest'), TypeError);

  const anonymous = await ctx.mcp('none').callTool('artifact_describe', { id: `${home.origin}/a/1` });
  assert.equal(anonymous.http.status, 401);
  const described = await ctx.mcp('b').callTool('artifact_describe', { id: `${home.origin}/a/1` });
  assert.equal(described.http.status, 200);
  assert.equal(described.isError, true);
  const legacy = await ctx.mcp('a', 'legacy').listTools();
  assert.equal(legacy.tools.length, ALL_TOOLS.length);

  assert.deepEqual(home.log.rpc.map(item => [item.method, item.protocol, item.authorization]), [
    ['tools/call', '2026-07-28', null],
    ['tools/call', '2026-07-28', `Bearer ${TOKEN_B}`],
    ['initialize', null, `Bearer ${TOKEN_A}`],
    ['notifications/initialized', '2025-11-25', `Bearer ${TOKEN_A}`],
    ['tools/list', '2025-11-25', `Bearer ${TOKEN_A}`],
  ]);
  assert.ok(home.log.requests.every(item => item.path === '/mcp'));
  assert.deepEqual(ctx.secrets(), [TOKEN_A, TOKEN_B]);
  ctx.addSecret('another-secret-value');
  assert.ok(ctx.secrets().includes('another-secret-value'));
});

test('--revision legacy makes the legacy revision the default', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, revision: 'legacy' });
  assert.equal(ctx.revision, 'legacy');
  assert.equal(ctx.mcp().revision, 'legacy');
  assert.equal(ctx.mcp('a', 'baseline').revision, 'baseline');
  assert.deepEqual(home.log.rpc.map(item => item.method), ['initialize', 'notifications/initialized', 'tools/list']);
  assert.deepEqual(Object.keys(ctx.tools).sort(), [...ALL_TOOLS].sort());

  const both = await createSession({ origin: home.origin, token: TOKEN_A, revision: 'both' });
  assert.equal(both.revision, 'baseline');
  const legacyView = both.withRevision('legacy');
  assert.equal(legacyView.revision, 'legacy');
  assert.equal(legacyView.mcp().revision, 'legacy');
  assert.equal(legacyView.metadata, both.metadata);
  assert.throws(() => both.withRevision('x'), TypeError);
});

test('checkNeed names the missing tool or option', async () => {
  const home = await startFakeHome({ metadata: (origin, base) => ({ ...base, fetch_hosts: undefined }) });
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  assert.equal(ctx.checkNeed('create'), null);
  assert.equal(ctx.checkNeed('upload'), null);
  assert.equal(ctx.checkNeed('user'), null);
  assert.equal(ctx.checkNeed('artifact'), null);
  assert.equal(ctx.checkNeed('kind:page'), null);
  assert.equal(ctx.checkNeed('kind:page:text/html'), null);
  assert.equal(ctx.checkNeed('kind:code:text/x-python'), null, 'text/* accepts each text type');
  assert.equal(ctx.checkNeed('kind:com.example/whiteboard'), null);
  assert.equal(ctx.checkNeed('tool:artifact_read'), null);
  assert.match(ctx.checkNeed('render'), /does not list the tool artifact_render/);
  assert.match(ctx.checkNeed('import'), /artifact_import/);
  assert.match(ctx.checkNeed('list'), /artifact_list/);
  assert.match(ctx.checkNeed('tool:artifact_storage_read'), /artifact_storage_read/);
  assert.match(ctx.checkNeed('second-user'), /--token-b/);
  assert.match(ctx.checkNeed('oauth'), /--sign-in manual/);
  assert.match(ctx.checkNeed('fetch'), /fetch_hosts/);
  assert.match(ctx.checkNeed('runtime'), /org\.portableartifact\/page-runtime/);
  assert.match(ctx.checkNeed('files-origin'), /files_origin/);
  assert.match(ctx.checkNeed('chrome'), /--chrome/);
  assert.match(ctx.checkNeed('kind:slides'), /does not list the kind "slides"/);
  assert.match(ctx.checkNeed('kind:image:image/webp'), /does not list image\/webp for the kind "image"/);
  assert.match(ctx.checkNeed('kind:constructor'), /does not list the kind "constructor"/);
  assert.match(ctx.checkNeed('moonlight'), /does not know the precondition "moonlight"/);

  const rich = await startFakeHome({
    tools: [...ALL_TOOLS, 'artifact_render'],
    extensions: { 'org.portableartifact/artifact': { versions: ['0.2'] }, 'org.portableartifact/page-runtime': { version: '0.2' } },
    metadata: (origin, base) => ({ ...base, fetch_hosts: ['files.example'], files_origin: 'https://files.home.example' }),
  });
  const richCtx = await createSession({ origin: rich.origin, token: TOKEN_A, tokenB: TOKEN_B, chrome: '/path/to/chrome', signIn: 'manual' });
  for (const need of ['render', 'second-user', 'oauth', 'fetch', 'runtime', 'files-origin', 'chrome']) assert.equal(richCtx.checkNeed(need), null, need);
  assert.ok(richCtx.timeoutFor({ needs: ['oauth'] }) > 60_000, 'a test in which a person signs in gets more time');
  assert.equal(richCtx.timeoutFor({ needs: ['create'] }), undefined);
  assert.equal(ctx.timeoutFor({ needs: ['oauth'] }), undefined);
  assert.equal(richCtx.chrome, '/path/to/chrome');
});

test('the runner gives skip with the reason when a precondition is not met', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  clearTests();
  let ran = 0;
  defineTest({ name: 'home/render/markdown', title: 'Render', design: '7.6', needs: ['create', 'render'], run() { ran += 1; } });
  defineTest({ name: 'home/access/second', title: 'Second person', design: '3', run(c) { c.mcp('b'); ran += 1; } });
  defineTest({ name: 'home/create/page', title: 'Create', design: '7.4', needs: ['create'], async run(c, t) { t.ok(c.has('artifact_create'), 'listed'); ran += 1; } });
  const results = await runTests({ ctx, requirements: {} });
  clearTests();
  assert.deepEqual(results.map(result => result.status), ['skip', 'skip', 'pass']);
  assert.match(results[0].reason, /does not list the tool artifact_render/);
  assert.match(results[1].reason, /no second person.*--token-b/);
  assert.equal(ran, 1);
  assert.equal(results[0].revision, 'baseline');
});

test('ctx.newArtifact makes an artifact with artifact_create and keeps a list of what it made', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, tokenB: TOKEN_B });
  const html = '<!doctype html><title>Hi</title><p>café</p>';
  const descriptor = await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', bytes: Buffer.from(html, 'utf8') }, { path: 'data.json', text: '{"a":1}' }] });
  assert.equal(descriptor.kind, 'page');
  assert.match(descriptor.id, /\/a\/\d+$/);
  const sent = home.log.creates[0];
  assert.equal(sent.user, 'a');
  assert.equal(sent.args.kind, 'page');
  assert.deepEqual(sent.args.files, [{ path: 'index.html', content: html }, { path: 'data.json', content: '{"a":1}' }]);
  assert.equal(Object.hasOwn(sent.args, 'entry'), false, 'a page has its entry from the kind');
  assert.match(sent.args.title, /^Conformance suite: page [0-9a-f]{8}$/);
  assert.equal(typeof sent.args.message, 'string');

  const second = await ctx.newArtifact({ kind: 'document', files: [{ path: 'notes.md', text: '# Notes' }], title: 'My title', user: 'b', capabilities: ['storage'], base: undefined });
  assert.equal(home.log.creates[1].user, 'b');
  assert.equal(home.log.creates[1].args.entry, 'notes.md');
  assert.equal(home.log.creates[1].args.title, 'My title');
  assert.deepEqual(home.log.creates[1].args.capabilities, ['storage']);

  await ctx.newArtifact({ kind: 'image', entry: 'pic.png', files: [{ path: 'pic.png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]) }] });
  assert.deepEqual(home.log.creates[2].args.files, [{ path: 'pic.png', content: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]).toString('base64'), encoding: 'base64' }]);

  assert.deepEqual(ctx.artifacts.map(item => [item.id, item.kind, item.user, item.test]), [
    [descriptor.id, 'page', 'a', null],
    [second.id, 'document', 'b', null],
    [`${home.origin}/a/3`, 'image', 'a', null],
  ]);

  await assert.rejects(ctx.newArtifact({ kind: 'page', files: [] }), TypeError);
  await assert.rejects(ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html' }] }), TypeError);
  await assert.rejects(ctx.newArtifact({ files: [{ path: 'a', text: '' }] }), TypeError);
});

test('ctx.newArtifact sends a file above max_inline_bytes through artifact_upload, with PUT and no token', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  const big = Buffer.alloc(5000, 0x61);
  const descriptor = await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: '<p>small</p>' }, { path: 'big.txt', bytes: big }] });
  assert.ok(descriptor.id);
  const [upload] = [...home.log.uploads.values()];
  assert.equal(upload.size, 5000);
  assert.equal(upload.sha256, createHash('sha256').update(big).digest('hex'));
  assert.equal(upload.user, 'a');
  assert.equal(home.log.puts.length, 1);
  assert.equal(home.log.puts[0].authorization, null, 'the upload link gets no access token');
  assert.equal(Buffer.compare(home.log.puts[0].bytes, big), 0);
  assert.deepEqual(home.log.creates[0].args.files, [{ path: 'index.html', content: '<p>small</p>' }, { path: 'big.txt', upload: 'upload-1' }]);

  await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: '<p>x</p>' }], upload: 'always' });
  assert.deepEqual(home.log.creates[1].args.files, [{ path: 'index.html', upload: 'upload-2' }]);

  await assert.rejects(ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', bytes: big }], upload: 'never' }), error => error instanceof TestStop && error.status === 'untestable');
});

test('ctx.newArtifact uses artifact_upload for a file that is not text when the home needs it', async () => {
  const home = await startFakeHome({ create: 'upload-only' });
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
  const descriptor = await ctx.newArtifact({ kind: 'image', entry: 'pic.png', files: [{ path: 'pic.png', bytes: png }] });
  assert.ok(descriptor.id);
  assert.equal(home.log.creates.length, 2, 'one call with the bytes, then one with the upload');
  assert.equal(home.log.creates[0].args.files[0].encoding, 'base64');
  assert.deepEqual(home.log.creates[1].args.files, [{ path: 'pic.png', upload: 'upload-1' }]);
  assert.equal(Buffer.compare(home.log.puts[0].bytes, png), 0);
  assert.match(ctx.artifacts[0].notes[0], /artifact_upload/);
});

test('ctx.newArtifact gives skip when the home cannot make the artifact by design', async () => {
  const noCreate = await startFakeHome({ tools: ALL_TOOLS.filter(name => name !== 'artifact_create') });
  const first = await createSession({ origin: noCreate.origin, token: TOKEN_A });
  await assert.rejects(first.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] }), error => error instanceof TestStop && error.status === 'skip' && /does not list the tool artifact_create/.test(error.reason));

  const noUpload = await startFakeHome({ tools: ALL_TOOLS.filter(name => name !== 'artifact_upload') });
  const second = await createSession({ origin: noUpload.origin, token: TOKEN_A });
  await assert.rejects(second.newArtifact({ kind: 'page', files: [{ path: 'index.html', bytes: Buffer.alloc(2000, 0x20) }] }), error => error instanceof TestStop && error.status === 'skip' && /artifact_upload/.test(error.reason) && /max_inline_bytes \(1000\)/.test(error.reason));
  await assert.rejects(second.newArtifact({ kind: 'slides', files: [{ path: 'index.html', text: 'x' }] }), error => error instanceof TestStop && error.status === 'skip' && /does not list the kind "slides"/.test(error.reason));
  await assert.rejects(second.newArtifact({ kind: 'image', files: [{ path: 'pic.webp', bytes: Buffer.from('RIFF') }] }), error => error instanceof TestStop && error.status === 'skip' && /does not list image\/webp for the kind "image"/.test(error.reason));
  assert.equal(noUpload.log.creates.length, 0);

  const noUser = await createSession({ origin: noUpload.origin, signIn: 'none' });
  await assert.rejects(noUser.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] }), error => error instanceof TestStop && error.status === 'skip' && /--token/.test(error.reason));
});

test('ctx.newArtifact fails with a clear error when the home refuses a create that it must accept', async () => {
  const home = await startFakeHome({ create: 'error' });
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  await assert.rejects(ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] }), error => {
    assert.ok(error instanceof ArtifactSetupError);
    assert.equal(error.code, 'invalid_edit');
    assert.match(error.message, /could not make an artifact of kind "page".*invalid_edit, rule K-ENTRY-1: The entry file is not there\..*page "Operations"/);
    assert.equal(error.result.isError, true);
    return true;
  });
  assert.deepEqual(ctx.artifacts, []);

  const unsupported = await startFakeHome({ create: 'unsupported' });
  const other = await createSession({ origin: unsupported.origin, token: TOKEN_A });
  await assert.rejects(other.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] }), error => error instanceof ArtifactSetupError && error.code === 'unsupported', 'a listed kind and format that the home refuses is a failure');
  await assert.rejects(other.newArtifact({ kind: 'com.example/whiteboard', entry: 'board.wb', files: [{ path: 'board.wb', text: '{}' }] }), error => error instanceof TestStop && error.status === 'skip' && /does not list text\/plain/.test(error.reason), 'an ending that is not in the table gives text/plain for UTF-8 (design 4.1)');

  const badPut = await startFakeHome({ putStatus: 500 });
  const third = await createSession({ origin: badPut.origin, token: TOKEN_A });
  await assert.rejects(third.newArtifact({ kind: 'page', files: [{ path: 'index.html', bytes: Buffer.alloc(3000, 0x20) }] }), error => error instanceof ArtifactSetupError && /status 500/.test(error.message) && !/link-/.test(error.message));
});

test('ctx.newArtifact waits and tries again after a rate limit with a short Retry-After', async () => {
  const home = await startFakeHome({ create: 'rate-limit-once' });
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  const descriptor = await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] });
  assert.ok(descriptor.id);
  assert.equal(home.log.creates.length, 2);
});

test('a home that does not answer tools/list with no token: the run goes on with the token, and says so', async () => {
  const home = await startFakeHome({ anonymousTools: false });
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  assert.equal(ctx.setup.problems.length, 1);
  assert.match(ctx.setup.problems[0], /tools\/list with no token did not give a tool list: HTTP status 401.*MUST answer tools\/list without an access token \(page "Architecture"\)/);
  assert.equal(ctx.has('artifact_create'), true);

  const none = await createSession({ origin: home.origin, signIn: 'none' });
  assert.equal(none.has('artifact_create'), false);
  assert.match(none.checkNeed('create'), /could not read the tool list/);
});

test('the extension declaration is compared with spec_versions', async () => {
  const differs = await startFakeHome({ extensions: { 'org.portableartifact/artifact': { versions: ['0.2', '0.3'] } } });
  const ctx = await createSession({ origin: differs.origin, token: TOKEN_A });
  assert.match(ctx.setup.notes[0], /"versions" of the extension .* is different from "spec_versions"/);
  const absent = await startFakeHome({ extensions: {} });
  assert.match((await createSession({ origin: absent.origin, token: TOKEN_A })).setup.notes[0], /do not declare the extension/);
});

test('with no token the session signs in through OAuth, for the MCP endpoint and with the client identifier', async () => {
  const home = await startFakeHome();
  const calls = [];
  const lines = [];
  const signIn = async args => {
    calls.push(args);
    args.print('Open this address: https://auth.home.example/authorize?state=1');
    return { ok: true, problems: [], steps: { challenge: { ok: true } }, tokens: { accessToken: args.user === 'a' ? TOKEN_A : TOKEN_B, refreshToken: 'refresh-token-abcdef' } };
  };
  const ctx = await createSession({ origin: home.origin, signInB: true, clientId: 'https://client.example/id.json', print: line => lines.push(line) }, { signIn });
  assert.equal(ctx.signInMode, 'manual');
  assert.deepEqual(calls.map(call => [call.user, call.endpoint, call.clientId, call.mode, call.revision, call.driver]), [
    ['a', `${home.origin}/mcp`, 'https://client.example/id.json', 'manual', 'baseline', null],
    ['b', `${home.origin}/mcp`, 'https://client.example/id.json', 'manual', 'baseline', null],
  ]);
  assert.equal(ctx.user('a').token, TOKEN_A);
  assert.equal(ctx.user('b').token, TOKEN_B);
  assert.deepEqual(ctx.userSources(), { a: 'sign-in', b: 'sign-in' });
  assert.deepEqual(ctx.signInResult('a').steps, { challenge: { ok: true } });
  assert.ok(ctx.secrets().includes('refresh-token-abcdef'));
  assert.equal(ctx.checkNeed('oauth'), null);
  assert.deepEqual(lines, ['Open this address: https://auth.home.example/authorize?state=1', 'Open this address: https://auth.home.example/authorize?state=1']);
  assert.equal(ctx.clientId, 'https://client.example/id.json');
});

test('a sign-in driver signs in both users; a sign-in that fails is a problem, not a crash', async () => {
  const home = await startFakeHome();
  const driver = async () => {};
  const seen = [];
  const signIn = async args => {
    seen.push([args.user, args.mode, args.driver === driver]);
    if (args.user === 'b') return { ok: false, failedStep: 'token', problems: ['token: The token endpoint answered HTTP 400 with the error "invalid_client".'], tokens: null };
    return { ok: true, tokens: { accessToken: TOKEN_A } };
  };
  const ctx = await createSession({ origin: home.origin, signIn: 'driver' }, { signIn, signInDriver: driver });
  assert.deepEqual(seen, [['a', 'driver', true], ['b', 'driver', true]]);
  assert.equal(ctx.hasUser('a'), true);
  assert.equal(ctx.hasUser('b'), false);
  assert.equal(ctx.setup.problems.length, 1);
  assert.match(ctx.setup.problems[0], /User b could not sign in.*stopped at the step "token".*invalid_client/);
  assert.equal(ctx.signInResult('b').failedStep, 'token');

  const broken = await createSession({ origin: home.origin }, { signIn: async () => { throw new Error('no browser'); } });
  assert.equal(broken.hasUser('a'), false);
  assert.match(broken.setup.problems[0], /User a could not sign in.*no browser/);
  const empty = await createSession({ origin: home.origin }, { signIn: async () => ({ ok: true, tokens: null }) });
  assert.match(empty.setup.problems[0], /no access token/);
});

test('ctx.fixture reads a case of fixtures/index.json with the bytes of each file', async () => {
  const root = await tempDir();
  const folder = path.join(root, 'fixtures');
  await mkdir(path.join(folder, 'page', 'valid', 'basic', 'img'), { recursive: true });
  const html = Buffer.from('<p>fixture</p>');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  await writeFile(path.join(folder, 'page', 'valid', 'basic', 'index.html'), html);
  await writeFile(path.join(folder, 'page', 'valid', 'basic', 'img', 'logo.png'), png);
  await writeFile(path.join(root, 'outside.html'), 'a file that is not in the fixtures folder');
  const described = (filePath, bytes, type) => ({ path: filePath, file: `page/valid/basic/${filePath}`, type, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  await writeFile(path.join(folder, 'index.json'), JSON.stringify({
    spec: '0.2',
    cases: [
      { name: 'page/valid/basic', title: 'Fixture page/valid/basic', kind: 'page', entry: 'index.html', entry_type: 'text/html', files: [described('index.html', html, 'text/html'), described('img/logo.png', png, 'image/png')], expect: 'valid' },
      { name: 'page/invalid/K-ENTRY-1-escape', kind: 'page', entry: 'index.html', files: [{ path: 'index.html', file: '../outside.html' }], expect: 'K-ENTRY-1' },
      { name: 'page/invalid/K-TEXT-1-changed', kind: 'page', entry: 'index.html', files: [{ ...described('index.html', html, 'text/html'), sha256: '0'.repeat(64) }], expect: 'K-TEXT-1' },
      { name: 'document/valid/inline', kind: 'document', entry: 'a.md', files: [{ path: 'a.md', text: '# A' }], expect: 'valid' },
      { name: 'document/valid/short-path', kind: 'document', entry: 'index.html', files: [{ path: 'index.html', file: 'index.html' }], expect: 'valid' },
    ],
  }));

  const index = await loadFixtureIndex(folder);
  assert.deepEqual([...index.keys()], ['page/valid/basic', 'page/invalid/K-ENTRY-1-escape', 'page/invalid/K-TEXT-1-changed', 'document/valid/inline', 'document/valid/short-path']);

  // ctx.fixture, as a test uses it. (With lib/fixtures.mjs in the suite, its loadFixture() does the reading.)
  const home = await startFakeHome();
  for (const deps of [{ fixturesDir: folder }, { fixturesDir: folder, loadFixture: null }]) {
    const ctx = await createSession({ origin: home.origin, token: TOKEN_A }, deps);
    const basic = await ctx.fixture('page/valid/basic');
    assert.equal(basic.name, 'page/valid/basic');
    assert.equal(basic.kind, 'page');
    assert.equal(basic.entry, 'index.html');
    assert.equal(basic.expect, 'valid');
    assert.deepEqual(basic.files.map(file => [file.path, file.type, file.size]), [['index.html', 'text/html', 14], ['img/logo.png', 'image/png', 4]]);
    assert.equal(Buffer.from(basic.files[0].bytes).toString('utf8'), '<p>fixture</p>');
    assert.deepEqual([...basic.files[1].bytes], [0x89, 0x50, 0x4e, 0x47]);
    await assert.rejects(ctx.fixture('no/such/case'), /no fixture with the name "no\/such\/case"/i);
    await assert.rejects(ctx.fixture('page/invalid/K-TEXT-1-changed'), /not the file that fixtures\/index\.json describes/);

    // A fixture goes to ctx.newArtifact as it is.
    home.log.creates.length = 0;
    const descriptor = await ctx.newArtifact(basic);
    assert.equal(descriptor.kind, 'page');
    assert.deepEqual(home.log.creates[0].args.files, [{ path: 'index.html', content: '<p>fixture</p>' }, { path: 'img/logo.png', content: png.toString('base64'), encoding: 'base64' }]);
    assert.equal(home.log.creates[0].args.entry, 'index.html');
    assert.equal(home.log.creates[0].args.title, 'Fixture page/valid/basic');
  }

  // A session can get a different loader.
  const custom = await createSession({ origin: home.origin, token: TOKEN_A }, { fixturesDir: folder, loadFixture: async (name, { dir }) => ({ name, dir }) });
  assert.deepEqual(await custom.fixture('x/y'), { name: 'x/y', dir: folder });

  // The reader of the session itself.
  const basic = await readFixtureCase(folder, 'page/valid/basic', index.get('page/valid/basic'));
  assert.equal(basic.files[1].sha256, createHash('sha256').update(png).digest('hex'));
  assert.equal((await readFixtureCase(folder, 'document/valid/inline', index.get('document/valid/inline'))).files[0].bytes.toString(), '# A');
  await writeFile(path.join(folder, 'document-index.html'), 'x');
  await assert.rejects(readFixtureCase(folder, 'page/invalid/K-ENTRY-1-escape', index.get('page/invalid/K-ENTRY-1-escape')), error => error instanceof SessionError && /not in fixtures/.test(error.message), 'a file outside the fixtures folder is not read');
  await assert.rejects(readFixtureCase(folder, 'document/valid/short-path', index.get('document/valid/short-path')), /not in fixtures/);
  await assert.rejects(readFixtureCase(folder, 'x', { files: [{ path: 'a' }] }), /does not say where the file "a" is on disk/);

  // Other forms of the index, and no index at all.
  const mapForm = await tempDir();
  await writeFile(path.join(mapForm, 'index.json'), JSON.stringify({ 'code/valid/py': { kind: 'code', entry: 'a.py', files: [{ path: 'a.py', text: 'print(1)' }] }, $comment: 'x' }));
  assert.deepEqual([...(await loadFixtureIndex(mapForm)).keys()], ['code/valid/py']);
  assert.equal((await loadFixtureIndex(await tempDir())).size, 0);
  await writeFile(path.join(mapForm, 'index.json'), '{ not json');
  await assert.rejects(loadFixtureIndex(mapForm), SessionError);
});

test('ctx.forTest records the test of each artifact, and which tests used the default revision', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A, revision: 'both' });
  clearTests();
  defineTest({ name: 'home/uses-default', title: 'Default revision', design: '2', async run(c, t) { t.equal(c.mcp().revision, c.revision, 'default'); await c.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] }); } });
  defineTest({ name: 'home/names-revision', title: 'Named revision', design: '2', async run(c, t) { const { mcp } = c; t.equal(mcp('none', 'legacy').revision, 'legacy', 'named'); } });
  const first = await runTests({ ctx, requirements: {} });
  assert.deepEqual(first.map(result => result.status), ['pass', 'pass']);
  assert.deepEqual([...ctx.usedDefaultRevision], ['home/uses-default']);
  assert.deepEqual(ctx.artifacts.map(item => item.test), ['home/uses-default']);
  assert.match(home.log.creates[0].args.title, /^Conformance suite: home\/uses-default [0-9a-f]{8}$/);
  assert.equal(home.log.creates[0].protocol, '2026-07-28');

  const second = await runTests({ ctx: ctx.withRevision('legacy'), requirements: {}, filter: item => ctx.usedDefaultRevision.has(item.name) });
  clearTests();
  assert.deepEqual(second.map(result => [result.name, result.status, result.revision]), [['home/uses-default', 'pass', 'legacy']]);
  assert.equal(home.log.creates[1].protocol, '2025-11-25', 'the artifact of the second run was made over the legacy revision');
});

test('a report of a run with a session never shows the token', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  clearTests();
  defineTest({ name: 'home/leak', title: 'A test that tries to show the token', design: '3', run(c, t) {
    t.equal(c.user('a'), { name: 'a', token: 'other' }, `user a is ${c.user('a').token}`);
    t.note(`Authorization: Bearer ${c.user('a').token}`);
    throw new Error(`failed with ${c.user('a').token}`);
  } });
  const results = await runTests({ ctx, requirements: {} });
  clearTests();
  assert.equal(results[0].status, 'fail');
  const all = textReport(results) + JSON.stringify(jsonReport(results));
  assert.ok(!all.includes(TOKEN_A));
  assert.ok(all.includes('[secret]'));
});

// ---------------------------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------------------------

function cli(args, env = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, PA_CONFORMANCE_TOKEN: '', PA_CONFORMANCE_TOKEN_B: '', ...env }, timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

async function testsFolder(files) {
  const folder = await tempDir();
  for (const [name, body] of Object.entries(files)) {
    await writeFile(path.join(folder, name), `import { defineTest } from ${JSON.stringify(RUNNER_URL)};\n${body}\n`);
  }
  return folder;
}

const PASSING = `
defineTest({ name: 'home/metadata/name', title: 'The home metadata has a name', design: '6', run(ctx, t) { t.equal(typeof ctx.metadata.name, 'string', 'name is text'); } });
defineTest({ name: 'home/mcp/tools-with-token', title: 'tools/list works with a token', design: '2', async run(ctx, t) { const listed = await ctx.mcp().listTools(); t.equal(listed.http.status, 200, 'status 200'); } });
defineTest({ name: 'home/mcp/discover-baseline', title: 'server/discover works', design: '2', async run(ctx, t) { const found = await ctx.mcp('none', 'baseline').discover(); t.equal(found.http.status, 200, 'status 200'); } });
defineTest({ name: 'home/render/markdown', title: 'Render gives Markdown', design: '7.6', needs: ['render'], run() { throw new Error('must not run'); } });
defineTest({ name: 'home/create/page', title: 'A page can be made', design: '7.4', needs: ['create'], async run(ctx, t) { const d = await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: '<p>x</p>' }] }); t.equal(d.kind, 'page', 'kind'); } });
`;
const FAILING = `
defineTest({ name: 'home/zz/fails', title: 'A test that fails', design: '7.2', run(ctx, t) { t.equal(ctx.metadata.name, 'Other home', 'the name is "Other home"'); t.note('token ' + ctx.user('a').token); } });
`;

test('command "home": exit status 0 when no test fails, text report and JSON report', async () => {
  const home = await startFakeHome();
  const folder = await testsFolder({ 'a.mjs': PASSING });
  const jsonFile = path.join(folder, 'report.json');
  const run = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--json', jsonFile]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Home: http:\/\/127\.0\.0\.1:\d+\n/);
  assert.match(run.stdout, /Version of the specification: 0\.2/);
  assert.match(run.stdout, /User a: a token is present \(given to the command\)/);
  assert.match(run.stdout, /User b: none/);
  assert.match(run.stdout, /pass {8}home\/metadata\/name {2}\[no requirement identifier\] {2}(?:page )?"Addresses and discovery"/);
  assert.match(run.stdout, /skip {8}home\/render\/markdown/);
  assert.match(run.stdout, /reason: The home does not list the tool artifact_render\./);
  assert.match(run.stdout, /Summary: 5 tests: 4 pass, 0 fail, 1 skip, 0 untestable/);
  assert.match(run.stdout, /Artifacts that this run made at the home \(1\)\..*no operation that deletes/);
  assert.match(run.stdout, /\/a\/1 {2}\(kind page, user a, test home\/create\/page\)/);
  assert.match(run.stderr, /pass {8}home\/metadata\/name/);
  assert.ok(!(run.stdout + run.stderr).includes(TOKEN_A), 'the token is not in the output');

  const report = JSON.parse(await readFile(jsonFile, 'utf8'));
  assert.equal(report.ok, true);
  assert.equal(report.exit_status, 0);
  assert.deepEqual(report.summary, { total: 5, pass: 4, fail: 0, skip: 1, untestable: 0 });
  assert.equal(report.home.origin, home.origin);
  assert.equal(report.spec_version, '0.2');
  assert.deepEqual(report.users, { a: { present: true, source: 'given' }, b: { present: false, source: null } });
  assert.equal(report.artifacts.length, 1);
  assert.equal(report.artifacts[0].test, 'home/create/page');
  assert.deepEqual(report.tests.map(item => item.name), ['home/metadata/name', 'home/mcp/tools-with-token', 'home/mcp/discover-baseline', 'home/render/markdown', 'home/create/page']);
  assert.ok(!JSON.stringify(report).includes(TOKEN_A));
});

test('command "home": exit status 1 when a test fails; --only selects tests; the token comes from the environment', async () => {
  const home = await startFakeHome();
  const folder = await testsFolder({ 'a.mjs': PASSING, 'b.mjs': FAILING });
  const failed = await cli(['home', home.origin, '--tests', folder, '--quiet', '--sign-in', 'none'], { PA_CONFORMANCE_TOKEN: TOKEN_A });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /FAIL {8}home\/zz\/fails {2}\[no requirement identifier\] {2}(?:page )?"Operations"/);
  assert.match(failed.stdout, /failed: the name is "Other home"\n\s+expected: "Other home"\n\s+got: {6}"Fake home"/);
  assert.match(failed.stdout, /note: token \[secret\]/);
  assert.match(failed.stdout, /Result: 1 test failed\./);
  assert.equal(failed.stderr, '', '--quiet shows no progress');
  assert.ok(!failed.stdout.includes(TOKEN_A));

  const only = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--only', 'home/metadata', '--only=home/mcp/tools', '--quiet']);
  assert.equal(only.status, 0);
  assert.match(only.stdout, /Summary: 2 tests: 2 pass/);
  assert.doesNotMatch(only.stdout, /home\/zz\/fails/);

  const nothing = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--only', 'home/no-such-test', '--quiet']);
  assert.equal(nothing.status, 2, 'a value of --only that selects nothing is a problem of the command');
  assert.match(nothing.stdout, /No test ran\./);
  assert.match(nothing.stdout, /No test has a name that starts with a value of --only/);

  const verbose = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--only', 'home/metadata', '--verbose', '--quiet']);
  assert.match(verbose.stdout, /passed: name is text/);
});

test('command "home": --revision both runs a test again over the legacy revision only when it used the default', async () => {
  const home = await startFakeHome();
  const folder = await testsFolder({ 'a.mjs': PASSING });
  const jsonFile = path.join(folder, 'both.json');
  const run = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--revision', 'both', '--json', jsonFile, '--quiet']);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /MCP revision: baseline \(2026-07-28\) and legacy \(2025-11-25\)/);
  assert.match(run.stdout, /pass {8}home\/mcp\/tools-with-token {2}\(MCP legacy\) {2}\[/);
  const report = JSON.parse(await readFile(jsonFile, 'utf8'));
  assert.deepEqual(report.tests.map(item => `${item.name} ${item.revision} ${item.status}`), [
    'home/metadata/name baseline pass',
    'home/mcp/tools-with-token baseline pass',
    'home/mcp/discover-baseline baseline pass',
    'home/render/markdown baseline skip',
    'home/create/page baseline pass',
    'home/mcp/tools-with-token legacy pass',
  ]);
  assert.ok(home.log.rpc.some(item => item.method === 'tools/list' && item.protocol === '2025-11-25' && item.authorization !== null));
});

test('command "home": a home that fails before the tests gives exit status 1 and a clear message', async () => {
  const redirecting = await startFakeHome({ wellKnown: origin => ({ status: 301, headers: { location: `${origin}/elsewhere` } }) });
  const folder = await testsFolder({ 'a.mjs': PASSING });
  const jsonFile = path.join(folder, 'stopped.json');
  const run = await cli(['home', redirecting.origin, '--token', TOKEN_A, '--tests', folder, '--json', jsonFile]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /The run stopped before the tests\./);
  assert.match(run.stderr, /status 301.*does not follow a redirect/);
  assert.match(run.stderr, /See the page "Addresses and discovery" of the specification/);
  const report = JSON.parse(await readFile(jsonFile, 'utf8'));
  assert.equal(report.setup.ok, false);
  assert.equal(report.ok, false);
  assert.equal(report.summary.total, 0);

  const noAnonymous = await startFakeHome({ anonymousTools: false });
  const second = await cli(['home', noAnonymous.origin, '--token', TOKEN_A, '--tests', folder, '--only', 'home/metadata', '--quiet']);
  assert.equal(second.status, 1, 'a problem before the tests is a failure of the home');
  assert.match(second.stdout, /Problems before the tests:\n {2}- tools\/list with no token did not give a tool list/);
  assert.match(second.stdout, /Summary: 1 test: 1 pass/);
  assert.match(second.stdout, /the home had problems before the tests/);
});

test('command "home": problems of the command line give exit status 2, and no message shows a value', async () => {
  const home = await startFakeHome();
  const noOrigin = await cli(['home']);
  assert.equal(noOrigin.status, 2);
  assert.match(noOrigin.stderr, /Give the origin of the home/);

  const unknown = await cli(['home', home.origin, '--tokn=super-secret-value-123']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option "--tokn"/);
  assert.ok(!(unknown.stdout + unknown.stderr).includes('super-secret-value-123'));

  const twoPositionals = await cli(['home', home.origin, 'super-secret-value-123']);
  assert.equal(twoPositionals.status, 2);
  assert.ok(!(twoPositionals.stdout + twoPositionals.stderr).includes('super-secret-value-123'));

  const badToken = await cli(['home', home.origin, '--token', 'bad token-with-space-123']);
  assert.equal(badToken.status, 2);
  assert.match(badToken.stderr, /--token is not a token/);
  assert.ok(!(badToken.stdout + badToken.stderr).includes('token-with-space-123'));

  assert.equal((await cli(['home', home.origin, '--token'])).status, 2);
  assert.equal((await cli(['home', home.origin, '--revision', 'newest'])).status, 2);
  assert.equal((await cli(['home', home.origin, '--sign-in', 'magic'])).status, 2);
  assert.equal((await cli(['home', home.origin, '--concurrency', '0'])).status, 2);
  for (const bad of ['https://127.0.0.1:20700', 'http://home.example:20700', 'http://127.0.0.1', 'http://127.0.0.1:80', 'http://127.0.0.1:70000', 'http://127.0.0.1:20700/a']) assert.equal((await cli(['home', home.origin, '--bundle-origin', bad])).status, 2, bad);
  assert.equal((await cli(['home', home.origin, '--tests', path.join(os.tmpdir(), 'pa-no-such-folder')])).status, 2);
  assert.equal((await cli(['home', 'http://home.example', '--token', TOKEN_A])).status, 2);
  assert.equal((await cli(['frobnicate'])).status, 2);
  assert.equal((await cli([])).status, 2);
  assert.equal((await cli(['--help'])).status, 0);
});

test('command "home": works with a folder that has no test, and reports a test file that cannot load', async () => {
  const home = await startFakeHome();
  const empty = await tempDir();
  const none = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', empty, '--quiet']);
  assert.equal(none.status, 2, 'a run with no test says nothing about the home');
  assert.match(none.stdout, /Summary: 0 tests: 0 pass, 0 fail, 0 skip, 0 untestable\nNo test ran\./);

  const folder = await testsFolder({ 'a.mjs': PASSING, 'broken.mjs': 'throw new Error("broken file");' });
  const run = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--only', 'home/metadata', '--quiet']);
  assert.equal(run.status, 2, 'no test failed, but a file did not load');
  assert.match(run.stderr, /broken\.mjs could not be loaded: broken file/);
  assert.match(run.stdout, /Warnings:\n {2}- The test file .*broken\.mjs could not be loaded, so its tests did not run/);
});

test('command "list": each test with requirement identifier, title, section and preconditions, as text and as JSON', async () => {
  const folder = await testsFolder({ 'a.mjs': PASSING, 'b.mjs': `${FAILING}\ndefineTest({ name: 'home/zz/odd', title: 'Odd need', design: '1', needs: ['moonlight'], run() {} });` });
  const text = await cli(['list', '--tests', folder]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /home\/render\/markdown {2}\[no requirement identifier\] {2}(?:page )?"Operations" {2}needs: render\n {4}Render gives Markdown/);
  assert.match(text.stdout, /7 tests\. 7 with no requirement identifier/);
  assert.match(text.stdout, /precondition "moonlight", which the suite does not know/);

  const json = await cli(['list', '--json', '--tests', folder]);
  assert.equal(json.status, 0);
  const listed = JSON.parse(json.stdout);
  assert.equal(listed.tests.length, 7);
  assert.deepEqual(listed.tests[3], { name: 'home/render/markdown', requirement: null, title: 'Render gives Markdown', pages: ['Operations'], needs: ['render'], file: listed.tests[3].file });
  assert.equal(listed.without_requirement, 7);
  assert.equal(typeof listed.needs.create, 'string');

  const real = await cli(['list', '--json']);
  assert.equal(real.status === 0 || real.status === 2, true, 'the tests of the suite load, or the command says which file did not');
  assert.ok(Array.isArray(JSON.parse(real.stdout).tests));
});

test('commands "fixtures --list", "fixtures --json" and "probe" do not change a file and do not need a home', async () => {
  // "fixtures" with no option makes the folder fixtures/ again (lib/fixtures.mjs owns that); this test does not run it.
  const listed = await cli(['fixtures', '--list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /cases?\./);
  const asJson = await cli(['fixtures', '--json']);
  assert.equal(asJson.status, 0, asJson.stderr);
  assert.ok(Array.isArray(JSON.parse(asJson.stdout).fixtures));

  const probe = await cli(['probe']);
  assert.ok(probe.status === 0 || probe.status === 2);
  assert.match(probe.stdout + probe.stderr, /probe/);
});

test('command "probe" puts the probe page at the home, or uses --artifact', async t => {
  const hasProbe = await readFile(path.join(SUITE_ROOT, 'fixtures', 'probe', 'index.html')).then(() => true, () => false);
  if (!hasProbe) return t.skip('fixtures/probe/index.html is not there yet');
  const home = await startFakeHome({ metadata: (origin, base) => ({ ...base, limits: { ...base.limits, max_inline_bytes: 10_000_000 } }) });
  const made = await cli(['probe', home.origin, '--token', TOKEN_A, '--quiet']);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /The probe is at: http:\/\/127\.0\.0\.1:\d+\/a\/1\n/);
  assert.match(made.stdout, /Open the address in a browser/);
  assert.equal(home.log.creates[0].args.kind, 'page');
  assert.deepEqual(home.log.creates[0].args.capabilities, ['storage', 'x-conformance-unknown']);
  const page = home.log.creates[0].args.files.find(file => file.path === 'index.html');
  const settings = readProbeSettings(page.encoding === 'base64' ? Buffer.from(page.content, 'base64').toString('utf8') : page.content);
  assert.deepEqual(settings.declared, ['storage', 'x-conformance-unknown'], 'the page knows what its descriptor declares');
  assert.match(settings.target, /^http:\/\/127\.0\.0\.1:2[0-9]{4}\/$/, 'the command "home" can listen at this address');

  const given = await cli(['probe', home.origin, '--token', TOKEN_A, '--artifact', `${home.origin}/a/77`, '--quiet']);
  assert.equal(given.status, 0);
  assert.match(given.stdout, /\/a\/77 \(given with --artifact\)/);
  assert.equal(home.log.creates.length, 1);

  const noCreate = await startFakeHome({ tools: ['artifact_describe'] });
  const cannot = await cli(['probe', noCreate.origin, '--token', TOKEN_A, '--quiet']);
  assert.equal(cannot.status, 2);
  assert.match(cannot.stderr, /cannot put the probe at this home.*artifact_create/s);
  assert.ok(!(made.stdout + made.stderr + cannot.stderr).includes(TOKEN_A));
});

// ---------------------------------------------------------------------------------------------
// Hostile homes and boundary values
// ---------------------------------------------------------------------------------------------

test('a redirect of the home metadata to a text that is not an address is a problem of the home', async () => {
  const home = await startFakeHome({ wellKnown: () => ({ status: 302, headers: { location: 'http://[' } }) });
  await rejectsSession(createSession({ origin: home.origin }), 'home', /status 302.*an address that is not valid/s);
});

test('large and odd home metadata gives a short message', async () => {
  const versions = await startFakeHome({ metadata: (origin, base) => ({ ...base, spec_versions: ['x'.repeat(400_000)] }) });
  await assert.rejects(createSession({ origin: versions.origin }), error => error.kind === 'home' && error.message.length < 1500);
  const large = await startFakeHome({ wellKnown: () => ({ status: 200, body: `{"a":"${'x'.repeat(1_200_000)}"}` }) });
  await rejectsSession(createSession({ origin: large.origin }), 'home', /could not be read.*limit of 1048576 bytes|says it has/s);
  const deep = await startFakeHome({ wellKnown: () => ({ status: 200, body: `${'['.repeat(100_000)}${']'.repeat(100_000)}` }) });
  await rejectsSession(createSession({ origin: deep.origin }), 'home', /not an object/);
  const odd = await startFakeHome({ metadata: (origin, base) => ({ ...base, kinds: ['page'], limits: null, fetch_hosts: 'all', files_origin: 7 }) });
  const ctx = await createSession({ origin: odd.origin, signIn: 'none' });
  assert.deepEqual([ctx.kinds, ctx.limits], [{}, {}]);
  for (const need of ['kind:page', 'fetch', 'files-origin']) assert.equal(typeof ctx.checkNeed(need), 'string', need);
});

test('a home that is not on this computer cannot send the suite to a server of this computer', () => {
  assert.equal(usableAddress('https://files.home.example/u/1', 'https://home.example').host, 'files.home.example');
  assert.equal(usableAddress('http://127.0.0.1:81/u', 'http://localhost:80').port, '81');
  for (const address of ['http://127.0.0.1:81/u', 'https://localhost/u', 'http://[::1]/u', 'http://x.localhost/', 'http://files.home.example/', 'https://a:b@files.home.example/', 'file:///etc/hosts', 'javascript:1', '', null, {}]) {
    assert.throws(() => usableAddress(address, 'https://home.example'), Error, String(address));
  }
});

test('an upload link that the suite does not use stops the create, and no byte goes out', async () => {
  for (const uploadUrl of ['http://files.home.example/u/1', 'file:///tmp/x', 'not an address', 'https://user:pw@files.home.example/']) {
    const home = await startFakeHome({ uploadUrl });
    const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
    await assert.rejects(ctx.newArtifact({ kind: 'page', upload: 'always', files: [{ path: 'index.html', text: 'x' }] }), error => error instanceof ArtifactSetupError && /link that the suite does not use/.test(error.message) && !error.message.includes('pw'));
    assert.equal(home.log.puts.length, 0);
  }
});

test('max_inline_bytes: a file of exactly that size goes in the call, one byte more goes through an upload', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: '\u00e9'.repeat(500) }] });
  await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: `${'\u00e9'.repeat(500)}x` }] });
  assert.deepEqual(home.log.creates.map(item => Object.keys(item.args.files[0])), [['path', 'content'], ['path', 'upload']]);
});

test('a custom kind with "base" can be made at a home that lists only the base kind', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  const files = [{ path: 'index.html', text: 'x' }];
  assert.equal((await ctx.newArtifact({ kind: 'com.example/motion', base: 'page', files })).kind, 'com.example/motion');
  assert.equal(home.log.creates[0].args.base, 'page');
  await assert.rejects(ctx.newArtifact({ kind: 'com.example/motion', base: 'slides', files }), error => error instanceof TestStop && error.status === 'skip' && /or its base kind "slides"/.test(error.reason));
  await assert.rejects(ctx.newArtifact({ kind: 'com.example/motion', base: 'page', entry: 'a.md', files: [{ path: 'a.md', text: 'x' }] }), error => error instanceof TestStop && /does not list text\/markdown/.test(error.reason));
  const refuses = await createSession({ origin: (await startFakeHome({ create: 'unsupported' })).origin, token: TOKEN_A });
  await assert.rejects(refuses.newArtifact({ kind: 'com.example/motion', base: 'page', files }), error => error instanceof TestStop && error.status === 'untestable');
});

test('kind "code" takes an entry with any ending and any media type', async () => {
  const home = await startFakeHome();
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  for (const name of ['data.json', 'a.yaml', 'Makefile', 'x.html']) await ctx.newArtifact({ kind: 'code', files: [{ path: name, text: '{}' }] });
  assert.deepEqual(home.log.creates.map(item => item.args.entry), ['data.json', 'a.yaml', 'Makefile', 'x.html']);
  assert.equal(ctx.checkNeed('kind:code:application/json'), null);
  await assert.rejects(ctx.newArtifact({ kind: 'code', files: [{ path: 'a.py', text: '1' }, { path: 'b.py', text: '2' }] }), /Give "entry"/);
});

test('a rate limit: the suite waits only when Retry-After gives a short time', async () => {
  for (const [retryAfter, calls] of [[null, 1], ['', 1], ['soon', 1], ['3600', 1], ['-1', 1], [new Date(Date.now() - 5000).toUTCString(), 2]]) {
    const home = await startFakeHome({ create: 'rate-limit-once', retryAfter });
    const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
    const made = ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: 'x' }] });
    if (calls === 1) await assert.rejects(made, error => error instanceof TestStop && error.status === 'untestable' && /HTTP status 429/.test(error.reason), String(retryAfter));
    else await made;
    assert.equal(home.log.creates.length, calls, String(retryAfter));
  }
});

test('too many uploads that no call used: "untestable", and not a failure of the home', async () => {
  const home = await startFakeHome({ uploadsWait: true });
  const ctx = await createSession({ origin: home.origin, token: TOKEN_A });
  await assert.rejects(ctx.newArtifact({ kind: 'page', upload: 'always', files: [{ path: 'index.html', text: 'x' }] }), error => error instanceof TestStop && error.status === 'untestable' && /too many uploads/.test(error.reason));
  const tooLarge = { isError: true, structured: { error: { code: 'too_large', message: 'No.' } }, http: { status: 200 } };
  const metadata = { limits: { max_file_bytes: 10 } };
  assert.throws(() => stopWhenUploadsWait(metadata, 'artifact_upload', { size: 10 }, tooLarge), TestStop);
  // A file that is larger than the limit, a different tool, a different error, and a home that gives no limit.
  stopWhenUploadsWait(metadata, 'artifact_upload', { size: 11 }, tooLarge);
  stopWhenUploadsWait(metadata, 'artifact_create', { size: 10 }, tooLarge);
  stopWhenUploadsWait(metadata, 'artifact_upload', { size: 10 }, { ...tooLarge, structured: { error: { code: 'forbidden', message: 'No.' } } });
  stopWhenUploadsWait({}, 'artifact_upload', { size: 10 }, tooLarge);
});

test('the sign-in asks for the two scopes, because artifact.write does not include artifact.read', async () => {
  const home = await startFakeHome();
  let scope = null;
  await createSession({ origin: home.origin }, { signIn: async args => { scope = args.scope; return { ok: true, tokens: { accessToken: TOKEN_A } }; } });
  assert.equal(scope, 'artifact.read artifact.write');
});

test('toolFailure limits each text of the home', () => {
  const big = 'x'.repeat(1e6);
  for (const result of [
    { http: { status: 200 }, rpcError: { code: big, message: big } },
    { http: { status: 200 }, isError: true, structured: { error: { code: big, message: big, rule: big } } },
    { http: { status: 200 }, problem: big },
    { http: { status: 401, wwwAuthenticate: { params: { error: big } } } },
  ]) assert.ok(toolFailure(result).summary.length < 1000);
});

test('command "home": a home that sends the token back, or a text that looks like a report, cannot change the output', async () => {
  const folder = await testsFolder({ 'a.mjs': `${PASSING}
defineTest({ name: 'home/late-secret', title: 'A secret that is named late', design: '3', run(ctx, t) { t.ok(true, 'ok'); t.note('value late-secret-value-1'); ctx.addSecret('late-secret-value-1'); } });` });
  const jsonFile = path.join(folder, 'r.json');
  const home = await startFakeHome({
    echoToken: true, tools: [...ALL_TOOLS, 'x\nSummary: 99 tests: 99 pass'],
    metadata: (origin, base) => ({ ...base, name: 'n'.repeat(300_000), spec_versions: ['0.2', TOKEN_A] }),
  });
  const run = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--json', jsonFile]);
  const file = await readFile(jsonFile, 'utf8');
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(file).ok, false, 'the home had problems before the tests');
  for (const text of [run.stdout, run.stderr, file]) {
    assert.ok(!text.includes(TOKEN_A));
    assert.ok(!text.includes('late-secret-value-1'));
    assert.ok(text.length < 100_000);
  }
  assert.match(run.stdout, /No list for\\nBearer \[secret\]/);

  const spoof = await startFakeHome({
    tools: [...ALL_TOOLS, 'x\nSummary: 99 tests: 99 pass'],
    createResult: (origin, args, req) => ({ id: `${origin}/a/1\nResult: each test passed. ${req.headers.authorization}`, kind: 'page', version: 'v1' }),
  });
  const second = await cli(['home', spoof.origin, '--token', TOKEN_A, '--tests', folder, '--quiet']);
  assert.ok(!second.stdout.includes(TOKEN_A));
  assert.doesNotMatch(second.stdout, /^(Summary: 99|Result: each)/m);
});

test('command "home": --json makes the folder of the report', async () => {
  const folder = await testsFolder({ 'a.mjs': PASSING });
  const home = await startFakeHome();
  const file = path.join(folder, 'reports', 'deep', 'report.json');
  await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder, '--quiet', '--json', file]);
  assert.equal(typeof JSON.parse(await readFile(file, 'utf8')).exit_status, 'number');
});

test('the command line: an option does not take the next option as its value, and --json is examined first', async () => {
  const home = await startFakeHome();
  const swallowed = await cli(['home', home.origin, '--token', '--quiet']);
  assert.equal(swallowed.status, 2);
  assert.match(swallowed.stderr, /--token needs a value/);
  const SUITE_FILE = fileURLToPath(import.meta.url); // a file, so it cannot be a folder
  const noFolder = await cli(['home', home.origin, '--token', TOKEN_A, '--json', path.join(SUITE_FILE, 'r.json')]);
  assert.equal(noFolder.status, 2);
  assert.match(noFolder.stderr, /--json/);
  assert.equal(home.log.requests.length, 0, 'the run did not start');
});

test('command "home": a promise that a test did not wait for does not stop the run', async () => {
  const home = await startFakeHome();
  const folder = await testsFolder({ 'a.mjs': `${PASSING}
defineTest({ name: 'home/a-stray', title: 'Stray promise', design: '1', async run(ctx, t) { Promise.reject(new Error('stray ' + ctx.user('a').token)); await new Promise(r => setTimeout(r, 20)); t.ok(true, 'ok'); } });` });
  const run = await cli(['home', home.origin, '--token', TOKEN_A, '--tests', folder]);
  assert.equal(run.status, 2, 'the suite has a problem; no test failed');
  assert.match(run.stdout, /Summary: 6 tests: 5 pass/);
  assert.match(run.stderr, /no test waited for: stray \[secret\]/);
});

test('command "probe": the browser gets only an address of the home', async () => {
  for (const id of ['file:///etc/hosts', 'https://elsewhere.example/a/1', 'javascript:alert(1)']) {
    const home = await startFakeHome({ createResult: () => ({ id, kind: 'page', version: 'v1' }) });
    const run = await cli(['probe', home.origin, '--token', TOKEN_A, '--chrome', '/no/such/chrome']);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /does not open this address in the browser/);
  }
});

test('command "schemas" compares the copy of the published schemas', async () => {
  assert.match((await cli(['schemas'])).stdout, /tools\/artifact_edit\.input\.json\n[\s\S]*\d+ schemas\./);
  assert.equal((await cli(['schemas', '--check', '--write'])).status, 2);
  assert.equal((await cli(['schemas', 'x'])).status, 2);
});
