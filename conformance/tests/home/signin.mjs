// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Home tests: authorization (page "Access"): the 401 for a request with no valid token, the metadata of the
// resource and of the authorization server, registration with a Client ID Metadata Document, the sign-in of the
// conformance client, the scopes, and one token for one home.
//
// Some tests sign a person in again, to get a token with one scope or for a different resource. They need the
// sign-in of the run (--sign-in manual or --sign-in-driver). No message of this file has a token or a code.

import { randomBytes } from 'node:crypto';

import { headerList, isRedirect, parseContentType, parseCsp, request, safeUrl } from '../../lib/http.mjs';
import { McpClient } from '../../lib/mcp.mjs';
import {
  ARTIFACT_SCOPES, buildAuthorizationRequest, checkAddress, checkAuthorizationResponse, completeAuthorization, CONFORMANCE_CLIENT_ID,
  CONFORMANCE_REDIRECT_PORT, exchangeCode, fetchAuthorizationServerMetadata, fetchProtectedResourceMetadata, readChallenge,
  signIn, startLoopbackListener,
} from '../../lib/oauth.mjs';
import { defineTest, stopAsSkip, stopAsUntestable } from '../../lib/runner.mjs';
import { toolFailure } from '../../lib/session.mjs';
import { checkSameAnswer, cutOut, hiddenArtifact, isObject, madeUpId, makeSmallArtifact, publicArtifact, readAndEditCalls, show, withRetry } from './discovery.mjs';
import { servedRevisions } from './mcp.mjs';

const DRIVER_TIME_MS = 40_000;
const MISSING_CLIENT_ID = 'https://portableartifact.org/conformance/no-such-client.json';
const NO_BYTES_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** The MCP endpoint of a different home. For a home on this computer or in a private network, it is on the same host. */
function otherResource(ctx) {
  if (checkAddress(ctx.mcpEndpoint, { allowHttp: true, publicOnly: true }).problem === null) return 'https://other-home.example/mcp';
  const { protocol, hostname } = new URL(ctx.mcpEndpoint);
  return `${protocol}//${hostname}:9/mcp`;
}

function clientWith(ctx, token, revision) {
  return new McpClient({ endpoint: ctx.mcpEndpoint, revision, token, wire: ctx.wire });
}

function madeUpToken(ctx) {
  const token = `conformance-not-valid-${randomBytes(16).toString('hex')}`;
  ctx.addSecret(token);
  return token;
}

/** The optional tools that write, with arguments that agree with their input schemas. No token permits these calls. */
function writeCalls(ctx, id = madeUpId(ctx)) {
  const calls = [
    ['artifact_create', { title: 'Made by the conformance suite', kind: 'page', files: [{ path: 'index.html', content: '<!doctype html><title>Conformance</title>' }] }],
    ['artifact_import', { bundle_url: 'https://portableartifact.org/conformance/no-such-bundle.zip' }],
    ['artifact_upload', { size: 0, sha256: NO_BYTES_SHA256 }],
    ['artifact_storage_write', { id, scope: 'user', key: 'conformance', value: 1 }],
  ];
  return calls.filter(([tool]) => ctx.has(tool));
}

/** The optional tools that only read, with arguments that agree with their input schemas. */
function optionalReadCalls(ctx, id) {
  const calls = [
    ['artifact_list', {}],
    ['artifact_render', { id, format: 'text/markdown' }],
    ['artifact_storage_read', { id, scope: 'user', key: 'conformance' }],
  ];
  return calls.filter(([tool]) => ctx.has(tool));
}

// ---------------------------------------------------------------------------------------------
// Requests with no valid token
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/auth/no-token-401',
  title: 'A tool call with no token that would be not_found or forbidden gets HTTP 401',
  design: '3',
  async run(ctx, t) {
    for (const revision of await servedRevisions(ctx)) {
      const client = clientWith(ctx, null, revision);
      const id = madeUpId(ctx);
      const calls = [...readAndEditCalls().map(([tool, args]) => [tool, { id, ...args }]), ...optionalReadCalls(ctx, id), ...writeCalls(ctx, id)];
      for (const [tool, args] of calls) {
        const result = await withRetry(() => client.callTool(tool, args));
        t.equal(result.http.status, 401, `${tool} with no access token must get HTTP 401, which starts the sign-in (MCP ${client.protocolVersion}). ${toolFailure(result)?.code ? `The home gave the error "${toolFailure(result).code}" in a tool result.` : ''}`.trim());
      }
    }
  },
});

defineTest({
  name: 'home/auth/challenge',
  title: 'The 401 response has a WWW-Authenticate header with resource_metadata and the scope of the tool',
  design: '3',
  async run(ctx, t) {
    for (const revision of await servedRevisions(ctx)) {
      const client = clientWith(ctx, null, revision);
      const { http } = await withRetry(() => client.callTool('artifact_describe', { id: madeUpId(ctx) }));
      if (http.status !== 401) {
        t.untestable(`The home answered the call with HTTP ${http.status}, not 401, so there is no challenge to examine. See home/auth/no-token-401.`);
        continue;
      }
      const challenge = http.wwwAuthenticate;
      if (!t.ok(challenge !== null, `The 401 response must have a WWW-Authenticate header (MCP ${client.protocolVersion}).`)) continue;
      t.equal(challenge.scheme.toLowerCase(), 'bearer', 'The scheme of the challenge must be Bearer.');
      const value = challenge.params.resource_metadata;
      const checked = checkAddress(value, { allowHttp: ctx.mcpEndpoint.startsWith('http:'), what: '"resource_metadata"' });
      t.ok(checked.problem === null, `The challenge must have "resource_metadata" with the address of the protected resource metadata. ${checked.problem ?? ''}`.trim());
      const scopes = (challenge.params.scope ?? '').split(' ');
      t.ok(scopes.includes('artifact.read'), `The challenge for a tool that reads must have the parameter "scope" with artifact.read. The value is ${show(challenge.params.scope ?? null)}.`);
      const write = await withRetry(() => client.callTool('artifact_edit', { id: madeUpId(ctx), ...readAndEditCalls().at(-1)[1] }));
      if (write.http.status !== 401) continue;
      const named = (write.http.wwwAuthenticate?.params.scope ?? '').split(' ');
      t.ok(ARTIFACT_SCOPES.every(scope => named.includes(scope)), `The challenge for a tool that writes must have the parameter "scope" with the two scopes. The value is ${show(write.http.wwwAuthenticate?.params.scope ?? null)}.`);
    }
  },
});

defineTest({
  name: 'home/auth/invalid-token-401',
  title: 'Each request with a token that is not valid gets HTTP 401: a tool call, tools/list, and server/discover or initialize',
  design: '3',
  async run(ctx, t) {
    const token = madeUpToken(ctx);
    for (const revision of await servedRevisions(ctx)) {
      const client = clientWith(ctx, token, revision);
      const first = await withRetry(() => clientWith(ctx, token, revision).discover());
      t.equal(first.http.status, 401, `${revision === 'legacy' ? 'initialize' : 'server/discover'} with a token that the home did not give must get HTTP 401 (MCP ${client.protocolVersion}). The rule applies to each request that has a token, also when the request needs none.`);
      const listed = await withRetry(() => client.raw('tools/list', {}, { handshake: false }));
      t.equal(listed.http.status, 401, `tools/list with a token that the home did not give must get HTTP 401 (MCP ${client.protocolVersion}).`);
      const result = await withRetry(() => client.callTool('artifact_describe', { id: madeUpId(ctx) }, { handshake: false }));
      t.equal(result.http.status, 401, `artifact_describe with a token that the home did not give must get HTTP 401 (MCP ${client.protocolVersion}).`);
      if (result.http.status === 401) t.ok(result.http.wwwAuthenticate !== null, 'The 401 response must have a WWW-Authenticate header.');
    }
  },
});

defineTest({
  name: 'home/auth/token-before-arguments',
  title: 'With no valid token, HTTP 401 comes before the check of the arguments and before the check of the declared version',
  design: '3',
  async run(ctx, t) {
    for (const [token, label] of [[null, 'no token'], [madeUpToken(ctx), 'a token that is not valid']]) {
      const client = clientWith(ctx, token, 'baseline');
      for (const tool of ['artifact_describe', 'artifact_edit']) {
        const bare = await withRetry(() => client.callTool(tool, {}));
        t.equal(bare.http.status, 401, `${tool} with ${label} and no arguments must get HTTP 401, not invalid_request.`);
      }
      const other = new McpClient({ endpoint: ctx.mcpEndpoint, revision: 'baseline', token, wire: '999.0' });
      const declared = await withRetry(() => other.callTool('artifact_describe', { id: madeUpId(ctx) }));
      t.equal(declared.http.status, 401, `artifact_describe with ${label}, which declares a version that the home does not serve, must get HTTP 401, not the JSON-RPC error -32602.`);
    }
  },
});

defineTest({
  name: 'home/auth/token-only-in-the-header',
  title: 'The home does not accept a token in the query of the address or in a cookie',
  design: '3',
  needs: ['user'],
  async run(ctx, t) {
    const { token } = ctx.user('a');
    const id = madeUpId(ctx);
    const control = await withRetry(() => clientWith(ctx, token, 'baseline').callTool('artifact_describe', { id }));
    if (control.http.status !== 200) return t.untestable(`The home answered a call with the token in the Authorization header with HTTP ${control.http.status}, so the suite cannot examine a token in a different place.`);
    const address = new URL(ctx.mcpEndpoint);
    address.searchParams.set('access_token', token);
    const query = await withRetry(() => new McpClient({ endpoint: address.href, revision: 'baseline', token: null, wire: ctx.wire }).callTool('artifact_describe', { id }));
    t.ok(query.http.status >= 400, `A call with a correct token only in the query ("access_token") must not be served: the home identifies the caller only from the Authorization header. The home answered with HTTP ${query.http.status}.`);
    const cookie = ['access_token', 'token', 'session', 'Authorization'].map(name => `${name}=${token}`).join('; ');
    const withCookie = await withRetry(() => clientWith(ctx, null, 'baseline').raw('tools/call', { name: 'artifact_describe', arguments: { id } }, { headers: { cookie } }));
    t.equal(withCookie.http.status, 401, 'A call with a correct token only in a cookie has no access token, so it must get HTTP 401.');
    t.note('The suite has no cookie of the application of the home. It sent the token in cookies with four usual names.');
    return undefined;
  },
});

defineTest({
  name: 'home/auth/no-token-same-answer',
  title: 'With no valid token, the answer is the same if the artifact is there or not',
  design: '3',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id, version, missingId } = await hiddenArtifact(ctx);
    const calls = readAndEditCalls(version);
    const cases = [
      ...calls.map(([tool, args]) => ({ tool, args, revision: 'baseline', token: null })),
      { tool: 'artifact_describe', args: {}, revision: 'baseline', token: madeUpToken(ctx) },
    ];
    if ((await servedRevisions(ctx)).includes('legacy')) cases.push({ tool: 'artifact_describe', args: {}, revision: 'legacy', token: null });
    for (const { tool, args, revision, token } of cases) {
      const client = clientWith(ctx, token, revision);
      const label = `${tool} with ${token === null ? 'no token' : 'a token that is not valid'} (MCP ${client.protocolVersion})`;
      const send = async address => {
        // The same JSON-RPC id in each call, so that it makes no difference in the body.
        const answer = await withRetry(() => client.raw('tools/call', { name: tool, arguments: { id: address, ...args } }, { id: 1, handshake: false }));
        return { ...answer.http, bytes: Buffer.from(answer.bodyText, 'utf8') };
      };
      const { first } = await checkSameAnswer(t, { id, missingId, send, label });
      t.equal(first.status, 401, `${label}: the artifact is private, so the answer must be HTTP 401.`);
    }
    t.note('The suite does not compare the time that the two answers take.');
  },
});

defineTest({
  name: 'home/auth/public-artifact-tools',
  title: 'For a caller with no token, the home serves no tool other than artifact_describe and artifact_read, also for a public artifact',
  design: '3',
  async run(ctx, t) {
    const { id } = await publicArtifact(ctx);
    const client = clientWith(ctx, null, (await servedRevisions(ctx))[0]);
    const only = new Set(['artifact_describe', 'artifact_read']);
    for (const [tool, args] of [...readAndEditCalls().filter(([name]) => !only.has(name)).map(([name, more]) => [name, { id, ...more }]), ...optionalReadCalls(ctx, id), ...writeCalls(ctx, id)]) {
      const result = await withRetry(() => client.callTool(tool, args));
      t.equal(result.http.status, 401, `${tool} for a public artifact with no access token must get HTTP 401.`);
    }
  },
});

defineTest({
  name: 'home/auth/no-credentials-header',
  title: 'The MCP endpoint and the token endpoint send no header Access-Control-Allow-Credentials',
  design: '3',
  async run(ctx, t) {
    const origin = 'https://browser-client.example';
    const ask = async (label, address, options) => {
      const answer = await withRetry(() => request(address, options));
      t.ok(answer.headers.get('access-control-allow-credentials') === null, `${label} (status ${answer.status}) must not have the header Access-Control-Allow-Credentials.`);
    };
    const preflight = { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } };
    const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    await ask('The answer of the MCP endpoint to OPTIONS', ctx.mcpEndpoint, preflight);
    await ask('The answer of the MCP endpoint to POST', ctx.mcpEndpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: list });
    const servers = (await authorizationServers(ctx)).filter(server => typeof server.document?.token_endpoint === 'string');
    if (servers.length === 0) return t.note('The suite found no token endpoint. Only the MCP endpoint was examined. See home/auth/authorization-server-metadata.');
    for (const server of servers) {
      const checked = checkAddress(server.document.token_endpoint, { allowHttp: ctx.mcpEndpoint.startsWith('http:'), what: '"token_endpoint"' });
      if (checked.problem !== null) { t.note(`The suite does not use the token endpoint. ${checked.problem}`); continue; }
      await ask('The answer of the token endpoint to OPTIONS', server.document.token_endpoint, preflight);
      await ask('The answer of the token endpoint to POST', server.document.token_endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code' });
      const complete = new URLSearchParams({ grant_type: 'authorization_code', code: `conformance-${randomBytes(8).toString('hex')}`, redirect_uri: NAMED_REDIRECT, client_id: ctx.clientId, code_verifier: randomBytes(32).toString('hex'), resource: ctx.mcpEndpoint });
      await ask('The answer of the token endpoint to a POST with each parameter', server.document.token_endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: complete.toString() });
    }
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------------------------

/** Protected resource metadata, found as a client finds it. */
async function resourceMetadata(ctx) {
  const challenge = await readChallenge({ endpoint: ctx.mcpEndpoint });
  return fetchProtectedResourceMetadata({ endpoint: ctx.mcpEndpoint, resourceMetadata: challenge.resourceMetadata });
}

/** The metadata of each authorization server that the home names (a maximum of 5). */
async function authorizationServers(ctx) {
  const resource = await resourceMetadata(ctx);
  if (resource.document === null) stopAsUntestable('The suite found no protected resource metadata, so it does not know the authorization server. See home/auth/protected-resource-metadata.');
  if (resource.authorizationServers.length === 0) stopAsUntestable('The protected resource metadata names no authorization server. See home/auth/protected-resource-metadata.');
  const out = [];
  for (const issuer of resource.authorizationServers.slice(0, 5)) out.push(await fetchAuthorizationServerMetadata({ issuer, endpoint: ctx.mcpEndpoint }));
  return out;
}

async function readableAuthorizationServers(ctx) {
  const found = (await authorizationServers(ctx)).filter(server => server.document !== null);
  if (found.length === 0) stopAsUntestable('The suite could not read the metadata of an authorization server. See home/auth/authorization-server-metadata.');
  return found;
}

defineTest({
  name: 'home/auth/protected-resource-metadata',
  title: 'The home publishes protected resource metadata for its MCP endpoint',
  design: '3',
  async run(ctx, t) {
    const step = await resourceMetadata(ctx);
    if (!t.ok(step.document !== null, `The home must publish protected resource metadata (RFC 9728). ${step.document === null ? step.problems.join(' ') : ''}`.trim())) return;
    t.ok([ctx.metadata.mcp, ctx.mcpEndpoint].includes(step.document.resource), `"resource" must be the MCP endpoint of the home, ${show(ctx.metadata.mcp)}. The value is ${show(step.document.resource)}.`);
    t.ok(step.authorizationServers.length > 0, '"authorization_servers" must name a minimum of one authorization server.');
  },
});

defineTest({
  name: 'home/auth/scopes-supported',
  title: 'The protected resource metadata lists the scopes artifact.read and artifact.write',
  design: '3',
  async run(ctx, t) {
    const step = await resourceMetadata(ctx);
    if (step.document === null) return t.untestable('The suite found no protected resource metadata. See home/auth/protected-resource-metadata.');
    for (const scope of ARTIFACT_SCOPES) t.ok(step.scopesSupported?.includes(scope) === true, `"scopes_supported" must have "${scope}". The value is ${show(step.document.scopes_supported)}.`);
  },
});

defineTest({
  name: 'home/auth/authorization-server-metadata',
  title: 'Each authorization server of the home publishes its metadata, with the issuer and the endpoints',
  design: '3',
  async run(ctx, t) {
    for (const server of await authorizationServers(ctx)) {
      if (!t.ok(server.document !== null, `The authorization server ${show(server.issuer)} must publish metadata as RFC 8414 or OpenID Connect Discovery defines. ${server.document === null ? server.problems.join(' ') : ''}`.trim())) continue;
      t.equal(server.document.issuer, server.issuer, '"issuer" of the metadata must be identical to the value in "authorization_servers" of the protected resource metadata.');
      t.ok(server.checks.authorizationEndpoint, `"authorization_endpoint" must be an https address with no fragment. The value is ${show(server.document.authorization_endpoint)}.`);
      t.ok(server.checks.tokenEndpoint, `"token_endpoint" must be an https address with no fragment. The value is ${show(server.document.token_endpoint)}.`);
    }
  },
});

defineTest({
  name: 'home/auth/pkce-s256',
  title: 'The authorization server advertises the PKCE method S256',
  design: '3',
  async run(ctx, t) {
    for (const server of await readableAuthorizationServers(ctx)) {
      t.ok(server.checks.s256, `"code_challenge_methods_supported" of ${show(server.issuer)} must have "S256". A client must use that method, and it does not continue when the list does not have it. The value is ${show(server.document.code_challenge_methods_supported)}.`);
    }
  },
});

defineTest({
  name: 'home/auth/client-documents-advertised',
  title: 'The authorization server advertises that it accepts Client ID Metadata Documents',
  design: '3',
  async run(ctx, t) {
    for (const server of await readableAuthorizationServers(ctx)) {
      t.equal(server.document.client_id_metadata_document_supported, true, `"client_id_metadata_document_supported" of ${show(server.issuer)} must be true. A client that the home did not see before looks for that value.`);
    }
  },
});

// ---------------------------------------------------------------------------------------------
// Registration and sign-in
// ---------------------------------------------------------------------------------------------

async function usableAuthorizationServer(ctx) {
  const server = (await readableAuthorizationServers(ctx))[0];
  if (!server.checks.authorizationEndpoint) stopAsUntestable('The authorization server metadata has no "authorization_endpoint" that the suite can use. See home/auth/authorization-server-metadata.');
  return server;
}

/**
 * Sends the authorization request of a client as a browser does, with no person and no cookie, and reads what the
 * server does with the client. No sign-in happens.
 * -> { state: 'accepted' | 'refused' | 'unclear', detail, answer, toClient }
 */
async function askAuthorization(ctx, { clientId, redirectUri }) {
  const server = await usableAuthorizationServer(ctx);
  const asked = buildAuthorizationRequest({ authorizationEndpoint: server.document.authorization_endpoint, clientId, redirectUri, resource: ctx.mcpEndpoint, scope: ARTIFACT_SCOPES.join(' ') });
  return readAuthorizationAnswer(asked.url, redirectUri);
}

async function readAuthorizationAnswer(url, redirectUri) {
  const answer = await withRetry(() => request(url, { headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' }, maxBytes: 4 * 1024 * 1024 }));
  const { status } = answer;
  if (isRedirect(status)) {
    const location = answer.headers.get('location') ?? '';
    const target = URL.canParse(location, url) ? new URL(location, url) : null;
    if (target === null) return { state: 'unclear', detail: `HTTP ${status} with a Location that is not an address`, answer, toClient: false };
    const back = new URL(redirectUri);
    if (target.origin === back.origin && target.pathname === back.pathname) {
      const error = target.searchParams.get('error');
      return error === null
        ? { state: 'accepted', detail: `HTTP ${status} with a redirect to the client`, answer, toClient: true }
        : { state: 'refused', detail: `a redirect to the client with the error ${show(error, 80)}`, answer, toClient: true };
    }
    return { state: 'accepted', detail: `HTTP ${status} with a redirect to ${safeUrl(target)}`, answer, toClient: false };
  }
  if (status >= 200 && status < 300) {
    return /\binvalid_client\b/.test(answer.text())
      ? { state: 'refused', detail: `HTTP ${status} with a page that has the error "invalid_client"`, answer, toClient: false }
      : { state: 'accepted', detail: `HTTP ${status}`, answer, toClient: false };
  }
  // 401 and 403 can come from a different protection of the site, for example one that stops programs.
  if (status >= 400 && status < 500 && status !== 401 && status !== 403) return { state: 'refused', detail: `HTTP ${status}`, answer, toClient: false };
  return { state: 'unclear', detail: `HTTP ${status}`, answer, toClient: false };
}

// The reason why a refusal says nothing about the home, or null: the document is not there for anybody.
async function documentProblem() {
  try {
    const answer = await request(CONFORMANCE_CLIENT_ID, { headers: { accept: 'application/json' }, maxBytes: 64 * 1024 });
    if (answer.status !== 200) return `The document answered the suite with HTTP ${answer.status}.`;
    return answer.json().client_id === CONFORMANCE_CLIENT_ID ? null : 'The document that the suite got has a different "client_id".';
  } catch (error) {
    return error.message;
  }
}

// The client document names this address, with no port. A program uses a free port in place of it.
const NAMED_REDIRECT = 'http://127.0.0.1/callback';
const ANY_PORT = 53917;
// "client_name" of the published client document (docs/conformance/client.json).
const CLIENT_NAME = 'Portable Artifact conformance client';

defineTest({
  name: 'home/auth/new-client-accepted',
  title: 'The authorization server does not refuse the authorization request of the conformance client',
  design: '3',
  async run(ctx, t) {
    const answer = await askAuthorization(ctx, { clientId: CONFORMANCE_CLIENT_ID, redirectUri: NAMED_REDIRECT });
    if (answer.state === 'refused') {
      const problem = await documentProblem();
      if (problem !== null) return t.untestable(`The authorization server refused the request (${answer.detail}), but the suite also could not read ${CONFORMANCE_CLIENT_ID}. ${problem}`);
      if (ctx.clientId !== CONFORMANCE_CLIENT_ID) return t.untestable(`The authorization server refused the conformance client (${answer.detail}). The run uses a different client (--client-id), so possibly this home cannot get a document from the internet. A home must accept ${CONFORMANCE_CLIENT_ID} when it can.`);
    }
    if (answer.state === 'unclear') return t.untestable(`The authorization endpoint answered with ${answer.detail}. The suite cannot tell if that is about the client.`);
    t.ok(answer.state === 'accepted', `The authorization server must not refuse a client that it did not see before. The client is ${CONFORMANCE_CLIENT_ID}. The answer was ${answer.detail}. The authorization server must be able to get that document from the internet.`);
    t.note('The suite sent the request with no person. The test home/auth/sign-in completes a sign-in.');
  },
});

defineTest({
  name: 'home/auth/loopback-any-port',
  title: 'The authorization server accepts the loopback redirect address of the client with any port',
  design: '3',
  async run(ctx, t) {
    const named = await askAuthorization(ctx, { clientId: CONFORMANCE_CLIENT_ID, redirectUri: NAMED_REDIRECT });
    if (named.state !== 'accepted') return t.untestable(`The authorization server did not accept the address that the document names (${named.detail}). See home/auth/new-client-accepted.`);
    const other = await askAuthorization(ctx, { clientId: CONFORMANCE_CLIENT_ID, redirectUri: `http://127.0.0.1:${ANY_PORT}/callback` });
    if (other.state === 'unclear') return t.untestable(`The authorization endpoint answered with ${other.detail} for an address with a port.`);
    t.ok(other.state === 'accepted', `OAuth 2.1 says that the port of a loopback redirect address can be different for each request, because a program gets a free port when it starts. The authorization server accepted ${NAMED_REDIRECT} and refused the same address with the port ${ANY_PORT} (${other.detail}).`);
  },
});

/** Stops the test when the suite cannot be sure that MISSING_CLIENT_ID gives no document. */
async function needNoDocument() {
  let found;
  try {
    found = await request(MISSING_CLIENT_ID, { maxBytes: 64 * 1024 });
  } catch (error) {
    if (error?.code === 'too_large') stopAsUntestable(`${MISSING_CLIENT_ID} gives a large answer, and the test needs an address with no document.`);
    return stopAsUntestable(`The suite could not make sure that ${MISSING_CLIENT_ID} gives no document. ${error.message}`);
  }
  if (found.status !== 404) stopAsUntestable(`The test needs an address that answers with HTTP 404, and ${MISSING_CLIENT_ID} answered with HTTP ${found.status}.`);
}

/** The answer to a client whose document is not there. */
async function askWithoutDocument(ctx) {
  await needNoDocument();
  return askAuthorization(ctx, { clientId: MISSING_CLIENT_ID, redirectUri: NAMED_REDIRECT });
}

defineTest({
  name: 'home/auth/client-document-missing',
  title: 'The authorization server sends nobody to the redirect address of a client that has no document',
  design: '3',
  async run(ctx, t) {
    const answer = await askWithoutDocument(ctx);
    if (answer.toClient) {
      return t.fail(`The address ${MISSING_CLIENT_ID} gives no document, so the authorization server does not know the redirect addresses of that client. It must not send the person to the redirect address of the request. The answer was ${answer.detail}.`);
    }
    if (answer.state !== 'refused') return t.untestable(`The authorization endpoint answered with ${answer.detail}. The suite cannot tell if that is an error page, or a sign-in page that comes before the check of the client.`);
    t.ok(true, `The authorization server refused a client that has no document (${answer.detail}).`);
    const type = parseContentType(answer.answer.headers.get('content-type')).type;
    t.ok(type === 'text/html' || type === 'application/xhtml+xml', `At the authorization endpoint, the refusal of a client must be a page for the person. The media type of the answer is ${show(type)}.`);
  },
});

defineTest({
  name: 'home/auth/client-error-no-detail',
  title: 'The error for a client that has no document gives no detail of the response that the server got',
  design: '3',
  async run(ctx, t) {
    const answer = await askWithoutDocument(ctx);
    if (answer.state !== 'refused' || answer.toClient) return t.untestable(`The authorization endpoint answered with ${answer.detail}. The suite found no error page to examine.`);
    if (answer.answer.status === 404) return t.untestable('The error page itself has the status 404, so the suite cannot tell if a "404" in it is about the document.');
    const type = parseContentType(answer.answer.headers.get('content-type')).type;
    let text = answer.answer.text().slice(0, 200_000);
    if (type === 'text/html') text = cutOut(cutOut(text, '<script', '</script'), '<style', '</style').replace(/<[^<>]{0,2000}>/g, ' ');
    t.ok(!/(?<![\w.:/#-])404(?![\w-])/.test(text), `${MISSING_CLIENT_ID} answered with HTTP 404. The error must tell only that no document came back. It must not give a detail of the response, for example its status, because a person can use that to examine a private network (page "Access", "Registration").`);
  },
});

defineTest({
  name: 'home/auth/sign-in-page-frame',
  title: 'The sign-in page of the home has a content security policy with the directive "frame-ancestors", and not "Referrer-Policy: no-referrer"',
  design: '8',
  async run(ctx, t) {
    let answer = (await askAuthorization(ctx, { clientId: CONFORMANCE_CLIENT_ID, redirectUri: NAMED_REDIRECT })).answer;
    let address = new URL((await usableAuthorizationServer(ctx)).document.authorization_endpoint);
    const own = new Set([new URL(ctx.origin).origin, new URL(ctx.mcpEndpoint).origin]);
    for (let step = 0; step < 4 && isRedirect(answer.status); step += 1) {
      const location = answer.headers.get('location') ?? '';
      if (!URL.canParse(location, address)) break;
      address = new URL(location, address);
      if (!own.has(address.origin)) break;
      const url = address;
      answer = await withRetry(() => request(url, { headers: { accept: 'text/html' }, maxBytes: 4 * 1024 * 1024 }));
    }
    if (!own.has(address.origin)) return t.untestable(`The sign-in page is at ${address.origin}, which is not the origin of the home. The suite cannot tell if that page is of the home. Examine its header Content-Security-Policy.`);
    if (answer.status !== 200 || parseContentType(answer.headers.get('content-type')).type !== 'text/html') return t.untestable(`The suite got no sign-in page with a request that has no cookie: HTTP ${answer.status}.`);
    const lists = parseCsp(answer.headers.get('content-security-policy') ?? '').policies.map(policy => policy.directives['frame-ancestors']).filter(item => item !== undefined);
    if (t.ok(lists.length > 0, 'The sign-in page must have a Content-Security-Policy header with the directive "frame-ancestors". Without it, a different site can put the page in a frame.')) {
      t.ok(lists.some(list => !list.some(item => ['*', 'http:', 'https:'].includes(item))), '"frame-ancestors" of the sign-in page must name only origins that the home selected.');
    }
    const value = headerList(answer.headers, 'referrer-policy').map(item => item.trim().toLowerCase()).at(-1) ?? null;
    return t.ok(value !== 'no-referrer', 'The sign-in page must have a Referrer-Policy that is different from "no-referrer".');
  },
});

defineTest({
  name: 'home/auth/client-refused-at-token-endpoint',
  title: 'At the token endpoint, the error for a client that has no document is invalid_client',
  design: '3',
  async run(ctx, t) {
    const server = await usableAuthorizationServer(ctx);
    if (!server.checks.tokenEndpoint) return t.untestable('The authorization server metadata has no "token_endpoint" that the suite can use.');
    await needNoDocument();
    const { step, tokens } = await exchangeCode({ tokenEndpoint: server.document.token_endpoint, code: `conformance-${randomBytes(16).toString('hex')}`, verifier: randomBytes(32).toString('hex'), clientId: MISSING_CLIENT_ID, redirectUri: NAMED_REDIRECT, resource: ctx.mcpEndpoint, allowHttp: ctx.mcpEndpoint.startsWith('http:') });
    ctx.addSecret(tokens?.accessToken);
    ctx.addSecret(tokens?.refreshToken);
    if (step.error === 'invalid_grant') return t.untestable('The token endpoint answered with "invalid_grant": it examined the code before the client. The suite has no correct code of a client that has no document.');
    return t.equal(step.error, 'invalid_client', `The token endpoint must refuse the client ${MISSING_CLIENT_ID}, which has no document, with the OAuth error "invalid_client".`);
  },
});

defineTest({
  name: 'home/auth/redirect-address-not-permitted',
  title: 'The authorization server refuses a redirect address that the client document does not have, and puts no text of the document in the error',
  design: '3',
  async run(ctx, t) {
    const named = await askAuthorization(ctx, { clientId: CONFORMANCE_CLIENT_ID, redirectUri: NAMED_REDIRECT });
    if (named.state !== 'accepted') return t.untestable(`The authorization server did not accept the address that the document names (${named.detail}). See home/auth/new-client-accepted.`);
    const unclear = [];
    let read = 0;
    for (const redirectUri of ['com.example.conformance:/callback', 'http://conformance.example/callback', 'https://conformance.example/callback']) {
      const answer = await askAuthorization(ctx, { clientId: CONFORMANCE_CLIENT_ID, redirectUri });
      const location = answer.answer.headers.get('location') ?? '';
      if (!t.ok(!location.startsWith(redirectUri), `The client document does not have the redirect address ${redirectUri}. The authorization server must not send the person there.`)) continue;
      if (answer.state !== 'refused') { unclear.push(`${redirectUri}: ${answer.detail}`); continue; }
      t.ok(true, `The authorization server refuses the redirect address ${redirectUri} (${answer.detail}).`);
      read += 1;
      t.ok(!answer.answer.text().includes(CLIENT_NAME), `The error for the redirect address ${redirectUri} must have no text from the client document. It has the "client_name" of the document.`);
    }
    if (unclear.length > 0) t.untestable(`The suite cannot tell if these answers are an error page, or a sign-in page that comes before the check of the redirect address. ${unclear.join('; ')}.`);
    if (read > 0) t.note('The published client document has only loopback addresses. The suite did not examine a document that lists an address with a different scheme.');
    return undefined;
  },
});

defineTest({
  name: 'home/auth/sign-in',
  title: 'The home completes the sign-in of the conformance client',
  design: '3',
  needs: ['oauth'],
  async run(ctx, t) {
    if (ctx.clientId !== CONFORMANCE_CLIENT_ID) return t.untestable(`The run signs in with a different client (--client-id). A home must complete the sign-in of ${CONFORMANCE_CLIENT_ID}. Run the suite again without --client-id.`);
    const result = ctx.signInResult('a') ?? await signInAgain(ctx, {});
    if (!Array.isArray(result.problems) || !isObject(result.steps)) return t.untestable('The sign-in of this run gave no record of its steps.');
    if (!result.ok && result.failedStep === 'callback') {
      const asked = result.steps.authorizationRequest;
      const look = await readAuthorizationAnswer(asked.url, asked.params.redirect_uri);
      if (look.state !== 'refused') return t.untestable(`No answer came back to the suite from the sign-in. ${result.steps.callback.problems.join(' ')} The person or the driver possibly did not complete the steps, so the suite cannot tell if the home did something wrong.`);
      const problem = await documentProblem();
      if (problem !== null) return t.untestable(`The authorization server refused the request (${look.detail}), but the suite also could not read ${CONFORMANCE_CLIENT_ID}. ${problem}`);
      return t.fail(`The home must complete the sign-in of a client that uses ${CONFORMANCE_CLIENT_ID}. The authorization server refused the request: ${look.detail}.`);
    }
    if (!result.ok && result.steps.authorizationResponse?.error === 'access_denied') return t.untestable('The authorization server answered with "access_denied": the person or the driver refused the access.');
    t.ok(result.ok, `The home must complete the sign-in of a client that uses ${CONFORMANCE_CLIENT_ID}. ${result.ok ? '' : `It stopped at the step "${result.failedStep}". ${result.problems.slice(0, 5).join(' ')}`}`.trim());
    if (result.ok) for (const problem of result.problems.slice(0, 5)) t.note(`The sign-in gave a token, but a step had a problem. ${problem}`);
  },
});

// ---------------------------------------------------------------------------------------------
// Tokens with one scope, and tokens for a different resource
// ---------------------------------------------------------------------------------------------

const waitTime = ctx => (ctx.signInMode === 'driver' ? Math.min(ctx.options.signInTimeoutMs ?? DRIVER_TIME_MS, DRIVER_TIME_MS) : ctx.options.signInTimeoutMs);

async function signInAgain(ctx, { scope = ARTIFACT_SCOPES.join(' ') }) {
  const result = await signIn({
    endpoint: ctx.mcpEndpoint,
    clientId: ctx.clientId,
    user: 'a',
    mode: ctx.signInMode,
    driver: ctx.signInDriver,
    scope,
    signInTimeoutMs: waitTime(ctx),
    graceMs: 5000,
  });
  ctx.addSecret(result.tokens?.accessToken);
  ctx.addSecret(result.tokens?.refreshToken);
  return result;
}

/** A token with only this scope. The test is untestable when the server gives a different one. */
async function tokenWithOnly(ctx, scope) {
  const result = await signInAgain(ctx, { scope });
  if (!result.ok) stopAsUntestable(`The suite could not get a token with only the scope ${scope}. The sign-in stopped at the step "${result.failedStep}". ${result.problems.slice(0, 3).join(' ')}`);
  // RFC 6749, section 5.1: with no "scope" in the answer, the scope is the one that the client asked for.
  const given = (result.tokens.scope ?? scope).split(' ').filter(name => ARTIFACT_SCOPES.includes(name));
  if (given.length !== 1 || given[0] !== scope) stopAsUntestable(`The suite asked for the scope ${scope}, and the authorization server gave ${show(result.tokens.scope)}. The suite needs a token with one scope for this test.`);
  return result.tokens.accessToken;
}

async function checkInsufficientScope(ctx, t, token, calls, held) {
  for (const revision of await servedRevisions(ctx)) {
    const client = clientWith(ctx, token, revision);
    for (const [tool, args, needed] of calls) {
      const result = await withRetry(() => client.callTool(tool, args));
      const label = `${tool}${Object.keys(args).length === 0 && tool !== 'artifact_list' ? ' with no arguments,' : ''} with a token that has only ${held} (MCP ${client.protocolVersion})`;
      if (!t.equal(result.http.status, 403, `${label} must get HTTP 403, because the tool needs the scope ${needed}.`)) continue;
      const challenge = result.http.wwwAuthenticate;
      t.equal(challenge?.params.error ?? null, 'insufficient_scope', `${label}: the WWW-Authenticate header of the 403 response must have error="insufficient_scope".`);
      // A tool that writes: the two scopes. And with 403, also each scope that the token has.
      const wanted = needed === 'artifact.write' ? ARTIFACT_SCOPES : ARTIFACT_SCOPES.filter(scope => scope === needed || scope === held);
      const named = (challenge?.params.scope ?? '').split(' ');
      t.ok(wanted.every(scope => named.includes(scope)), `${label}: the parameter "scope" of the challenge must name ${wanted.join(' and ')}. The value is ${show(challenge?.params.scope ?? null)}.`);
    }
  }
}

defineTest({
  name: 'home/auth/read-scope-cannot-write',
  title: 'A token with only artifact.read gets HTTP 403 for each tool that writes',
  design: '3',
  needs: ['oauth'],
  async run(ctx, t) {
    const token = await tokenWithOnly(ctx, 'artifact.read');
    const id = madeUpId(ctx);
    const read = await withRetry(() => clientWith(ctx, token, 'baseline').callTool('artifact_describe', { id }));
    if (read.http.status === 401) return t.untestable('The home does not accept the new token: artifact_describe got HTTP 401. Thus the suite cannot examine its scope.');
    t.ok(read.http.status !== 403, 'A token with artifact.read must be sufficient for artifact_describe.');
    const edit = readAndEditCalls().find(([tool]) => tool === 'artifact_edit');
    const calls = [[edit[0], { id, ...edit[1] }, 'artifact.write'], [edit[0], {}, 'artifact.write'], ...writeCalls(ctx, id).map(([tool, args]) => [tool, args, 'artifact.write'])];
    await checkInsufficientScope(ctx, t, token, calls, 'artifact.read');
  },
});

defineTest({
  name: 'home/auth/write-scope-cannot-read',
  title: 'A token with only artifact.write gets HTTP 403 for each tool that reads',
  design: '15, 8',
  needs: ['oauth'],
  async run(ctx, t) {
    const token = await tokenWithOnly(ctx, 'artifact.write');
    const id = madeUpId(ctx);
    const calls = readAndEditCalls().filter(([tool]) => tool !== 'artifact_edit').map(([tool, args]) => [tool, { id, ...args }, 'artifact.read']);
    calls.push(['artifact_describe', {}, 'artifact.read'], ...optionalReadCalls(ctx, id).map(([tool, args]) => [tool, args, 'artifact.read']));
    const probe = await withRetry(() => clientWith(ctx, token, 'baseline').callTool('artifact_describe', { id }));
    if (probe.http.status === 401) return t.untestable('The home does not accept the new token: artifact_describe got HTTP 401. Thus the suite cannot examine its scope.');
    await checkInsufficientScope(ctx, t, token, calls, 'artifact.write');
  },
});

defineTest({
  name: 'home/auth/token-for-other-resource',
  title: 'A token that a client asked for with a different resource does not work at the home',
  design: '3',
  needs: ['oauth'],
  async run(ctx, t) {
    const server = await usableAuthorizationServer(ctx);
    if (!server.checks.tokenEndpoint) return t.untestable('The authorization server metadata has no "token_endpoint" that the suite can use.');
    const other = otherResource(ctx);
    const rule = 'The authorization server must give a token for the MCP endpoint of the home only, and the home must refuse a token for a different resource.';
    const allowHttp = ctx.mcpEndpoint.startsWith('http:');
    const listener = await startLoopbackListener({ port: CONFORMANCE_REDIRECT_PORT }).catch(() => startLoopbackListener());
    try {
      const asked = buildAuthorizationRequest({ authorizationEndpoint: server.document.authorization_endpoint, clientId: ctx.clientId, redirectUri: listener.redirectUri, resource: other, scope: ARTIFACT_SCOPES.join(' ') });
      const look = await readAuthorizationAnswer(asked.url, listener.redirectUri);
      if (look.state === 'refused') {
        // Make sure that the resource is the reason, and not the client.
        const correct = buildAuthorizationRequest({ authorizationEndpoint: server.document.authorization_endpoint, clientId: ctx.clientId, redirectUri: listener.redirectUri, resource: ctx.mcpEndpoint, scope: ARTIFACT_SCOPES.join(' ') });
        const same = await readAuthorizationAnswer(correct.url, listener.redirectUri);
        if (same.state !== 'accepted') return t.untestable(`The authorization server also refuses the correct request (${same.detail}), so the suite cannot examine the resource.`);
        t.ok(true, `The authorization server refuses a request for the resource ${other} (${look.detail}).`);
        return t.note('No token for a different resource came, so the suite could not send one to the home.');
      }
      const { secret, ...callback } = await completeAuthorization({ authorizeUrl: asked.url, listener, mode: ctx.signInMode, driver: ctx.signInDriver, user: 'a', timeoutMs: waitTime(ctx), graceMs: 5000 });
      if (secret === null) return t.untestable(`No answer came back from the sign-in for the resource ${other}. ${callback.problems.join(' ')} The authorization server possibly refused the request after the sign-in.`);
      ctx.addSecret(secret.params.code);
      const response = checkAuthorizationResponse({ params: secret.params, duplicates: secret.duplicates, state: asked.state, issuer: server.issuer, issParameterSupported: server.checks.issParameterSupported });
      if (response.error === 'access_denied') return t.untestable('The authorization server answered with "access_denied": the person or the driver refused the access.');
      if (response.error !== null) return t.ok(true, `The authorization server refuses the resource ${other} with the error ${show(response.error, 80)}.`);
      if (!response.usable) return t.untestable(`The suite cannot use the authorization response. ${response.problems.join(' ')}`);
      const { step, tokens } = await exchangeCode({ tokenEndpoint: server.document.token_endpoint, code: secret.params.code, verifier: asked.verifier, clientId: ctx.clientId, redirectUri: listener.redirectUri, resource: other, allowHttp });
      if (tokens === null) {
        if (step.error !== null) return t.ok(true, `The token endpoint refuses the resource ${other} with the error ${show(step.error, 80)}.`);
        return t.untestable(`The token endpoint gave no token and no OAuth error. ${step.problems.join(' ')}`);
      }
      ctx.addSecret(tokens.accessToken);
      ctx.addSecret(tokens.refreshToken);
      const result = await withRetry(() => clientWith(ctx, tokens.accessToken, 'baseline').callTool('artifact_describe', { id: madeUpId(ctx) }));
      t.equal(result.http.status, 401, `${rule} The client asked for the resource ${other} and got a token, and the home must answer that token with HTTP 401. If it does not, a hostile home can get a token for this home.`);
    } finally {
      await listener.close();
    }
  },
});

// ---------------------------------------------------------------------------------------------
// The parts of an authorization request and of a token request. Each case needs a sign-in of its own, because an
// authorization server can stop a code after one incorrect request. Thus a program must do the sign-in.
// ---------------------------------------------------------------------------------------------

function needDriver(ctx) {
  if (ctx.signInMode !== 'driver') stopAsSkip('The test needs some sign-ins of its own, so a program must do them. Use --sign-in-driver <file>.');
}

/**
 * One authorization request that `change(searchParams)` changed, up to the code.
 * -> { refused: text } when the server gave no code, or { code, verifier, redirectUri, server }
 */
async function codeFor(ctx, change = () => {}) {
  needDriver(ctx);
  const server = await usableAuthorizationServer(ctx);
  if (!server.checks.tokenEndpoint) stopAsUntestable('The authorization server metadata has no "token_endpoint" that the suite can use.');
  const listener = await startLoopbackListener({ port: CONFORMANCE_REDIRECT_PORT }).catch(() => startLoopbackListener());
  try {
    const asked = buildAuthorizationRequest({ authorizationEndpoint: server.document.authorization_endpoint, clientId: ctx.clientId, redirectUri: listener.redirectUri, resource: ctx.mcpEndpoint, scope: ARTIFACT_SCOPES.join(' ') });
    const url = new URL(asked.url);
    change(url.searchParams);
    const look = await readAuthorizationAnswer(url.href, listener.redirectUri);
    if (look.state === 'refused') {
      const location = look.toClient ? new URL(look.answer.headers.get('location'), url) : null;
      return { refused: look.detail, error: location?.searchParams.get('error') ?? (/\binvalid_target\b/.test(look.answer.text()) ? 'invalid_target' : null) };
    }
    const { secret, problems } = await completeAuthorization({ authorizeUrl: url.href, listener, mode: ctx.signInMode, driver: ctx.signInDriver, user: 'a', timeoutMs: waitTime(ctx), graceMs: 5000 });
    if (secret === null) return { refused: null, problems };
    if (typeof secret.params.error === 'string') return { refused: `a redirect to the client with the error ${show(secret.params.error, 80)}`, error: secret.params.error };
    if (typeof secret.params.code !== 'string') return { refused: null, problems: ['The redirect to the client has no "code" and no "error".'] };
    ctx.addSecret(secret.params.code);
    return { code: secret.params.code, verifier: asked.verifier, redirectUri: listener.redirectUri, server };
  } finally {
    await listener.close();
  }
}

/** A code of a correct request. The test is untestable when none came. */
async function correctCode(ctx) {
  const got = await codeFor(ctx);
  if (got.code === undefined) stopAsUntestable(`The suite could not get an authorization code with a correct request. ${got.refused ?? got.problems.join(' ')} See home/auth/sign-in.`);
  return got;
}

/** The token request for a code. `change(fields)` can change it. -> { step, tokens } */
async function tokenFor(ctx, got, fields = {}) {
  const answer = await exchangeCode({ tokenEndpoint: got.server.document.token_endpoint, code: got.code, verifier: got.verifier, clientId: ctx.clientId, redirectUri: got.redirectUri, resource: ctx.mcpEndpoint, allowHttp: ctx.mcpEndpoint.startsWith('http:'), ...fields });
  ctx.addSecret(answer.tokens?.accessToken);
  ctx.addSecret(answer.tokens?.refreshToken);
  return answer;
}

defineTest({
  name: 'home/auth/pkce-verifier',
  title: 'The token endpoint gives no token for a code with an incorrect PKCE verifier',
  design: '3',
  needs: ['oauth'],
  timeoutMs: 180_000,
  async run(ctx, t) {
    const { step, tokens } = await tokenFor(ctx, await correctCode(ctx), { verifier: randomBytes(32).toString('hex') });
    if (!t.ok(tokens === null, 'A token request with a "code_verifier" that does not agree with the "code_challenge" must get no token. If it does, each program that sees the code can use it.')) return;
    t.ok(step.error !== null, `The answer must be an OAuth error. The token endpoint answered with ${step.error === null ? `no OAuth error. ${step.problems.slice(0, 2).join(' ')}` : `the error ${show(step.error, 80)}`}.`);
  },
});

defineTest({
  name: 'home/auth/resource-necessary',
  title: 'The authorization server refuses, with invalid_target, a request with no resource or with an incorrect resource',
  design: '3',
  needs: ['oauth'],
  timeoutMs: 240_000,
  async run(ctx, t) {
    const incorrect = `${ctx.mcpEndpoint}/`;
    for (const [value, what] of [[undefined, 'no "resource"'], [incorrect, 'a "resource" that has one more character than "mcp" of the home metadata']]) {
      const got = await codeFor(ctx, params => { if (value === undefined) params.delete('resource'); else params.set('resource', value); });
      if (got.code !== undefined) {
        // The server can do the check at the token endpoint. Then this request also has the incorrect resource.
        const { step, tokens } = await tokenFor(ctx, got, { resource: value });
        t.ok(tokens === null && step.error === 'invalid_target', `An authorization request and a token request with ${what} must get the OAuth error "invalid_target" and no token. ${tokens === null ? `The token endpoint gave the error ${show(step.error, 80)}.` : 'The token endpoint gave a token.'}`);
      } else if (got.refused === null) t.untestable(`No answer came back from the sign-in for an authorization request with ${what}. ${got.problems.join(' ')}`);
      else if (got.error === null) t.note(`The authorization server refuses an authorization request with ${what} (${got.refused}). The page does not have the text "invalid_target".`);
      else t.equal(got.error, 'invalid_target', `The error for an authorization request with ${what}`);
      const token = await tokenFor(ctx, await correctCode(ctx), { resource: value });
      t.ok(token.tokens === null && token.step.error === 'invalid_target', `A token request with ${what} must get the OAuth error "invalid_target" and no token. ${token.tokens === null ? `The token endpoint gave the error ${show(token.step.error, 80)}.` : 'The token endpoint gave a token.'}`);
    }
  },
});

defineTest({
  name: 'home/auth/no-scope-is-two-scopes',
  title: 'For an authorization request that names no scope, the token has the two scopes',
  design: '3, 8',
  needs: ['oauth'],
  timeoutMs: 180_000,
  async run(ctx, t) {
    const got = await codeFor(ctx, params => params.delete('scope'));
    if (got.code === undefined) {
      if (got.refused === null) return t.untestable(`No answer came back from the sign-in for an authorization request with no "scope". ${got.problems.join(' ')}`);
      return t.fail(`An authorization request with no "scope" is correct: the authorization server must use the two scopes. The answer was ${got.refused}.`);
    }
    const { step, tokens } = await tokenFor(ctx, got);
    if (tokens === null) return t.untestable(`The token endpoint gave no token. ${step.problems.slice(0, 3).join(' ')} See home/auth/sign-in.`);
    const client = clientWith(ctx, tokens.accessToken, 'baseline');
    const id = madeUpId(ctx);
    for (const [tool, args] of readAndEditCalls().filter(([name]) => ['artifact_describe', 'artifact_edit'].includes(name))) {
      const { http } = await withRetry(() => client.callTool(tool, { id, ...args }));
      t.ok(http.status !== 403 && http.status !== 401, `The token of a request with no "scope" must be sufficient for ${tool}. The home answered with HTTP ${http.status}.`);
    }
    return undefined;
  },
});

defineTest({
  name: 'home/auth/loopback-client-not-verified',
  title: 'The home does not set `verified` to true for the conformance client, which signs in with a loopback redirect address',
  design: '3',
  needs: ['oauth', 'create'],
  async run(ctx, t) {
    // A token that the user gave can come from a different client, so the version must come from a sign-in of this run.
    const result = ctx.signInResult('a') ?? (ctx.signInMode === 'driver' ? await signInAgain(ctx, {}) : null);
    if (result === null) return t.skip('The token of user a did not come from a sign-in of this run, so the suite does not know how that client signed in.');
    if (!result.ok) return t.untestable(`The sign-in stopped at the step "${result.failedStep}". See home/auth/sign-in.`);
    const { id, version } = await makeSmallArtifact(ctx);
    const client = clientWith(ctx, result.tokens.accessToken, 'baseline');
    const edit = await withRetry(() => client.callTool('artifact_edit', { id, base_version: version, title: 'Edited after a sign-in with a loopback address', message: 'Made by the conformance suite.' }));
    if (toolFailure(edit) !== null) return t.untestable(`The suite could not make a version with the token of the sign-in: ${toolFailure(edit).summary}.`);
    const history = await withRetry(() => client.callTool('artifact_history', { id }));
    const records = history.structured?.versions;
    if (!Array.isArray(records)) return t.untestable(`artifact_history gave ${toolFailure(history)?.summary ?? 'no list "versions"'}.`);
    const agent = records[0]?.author?.agent;
    return t.ok(agent?.verified !== true, 'Each program on a computer can sign in with the same client document and the same loopback address. Thus `author.agent.verified` must not be true only because of the document.');
  },
});
