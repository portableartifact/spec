// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Signing in with OAuth 2.1. The client is the official MCP client library with
// its own OAuth support: it finds the authorisation server from the home's 401,
// identifies itself, sends the "browser" to the sign-in page, and redeems the
// code. The browser is played by plain HTTP requests, which read the sign-in
// page and submit its form as a person would.
//
// The library speaks the MCP revision that the harness selects (the baseline,
// or the legacy one with PA_MCP_REVISION=2025-11-25). The tests of scopes send
// the same call under both revisions by hand.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client';
import type { OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client';
import { PUBLIC_URL, REVISIONS, call, sdkClient, startLocalHome, wireCall } from '../scripts/harness.ts';
import type { LocalHome } from '../scripts/harness.ts';
import { EXAMPLE_CONFIG_PATH, checkConfig } from '../src/config.ts';
import { TOOLS, TOOL_SCOPES } from '../src/mcp.ts';
import { DocumentError, OAuthServer, SCOPES, SCOPE_READ, SCOPE_WRITE, fetchClientDocument, isDocumentClientId, requestedScopes } from '../src/oauth.ts';
import type { ClientDocumentFetcher } from '../src/oauth.ts';
import { ARTIFACT_EXTENSION, MCP_BASELINE } from '../src/version.ts';

const MCP = `${PUBLIC_URL}/mcp`;
const PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Plan</title></head><body><p>Draft</p></body></html>\n';

// An assistant that runs on a server, and one that runs on the person's computer.
const HOSTED_REDIRECT = 'https://assistant.example/oauth/callback';
const LOCAL_REDIRECT = 'http://127.0.0.1:53682/callback';
const DOCUMENT_ID = 'https://assistant.example/oauth/client.json';

/** What an MCP client keeps between the steps of signing in. Held in memory, as one session of an assistant would. */
class Session implements OAuthClientProvider {
  readonly redirectUrl: string;
  readonly clientMetadataUrl?: string;
  /** Where the client last sent the browser. */
  sentTo: URL | undefined;
  client: StoredOAuthClientInformation | undefined;
  saved: StoredOAuthTokens | undefined;
  /** Every set of tokens the client was given, oldest first. */
  readonly issued: StoredOAuthTokens[] = [];
  private verifier = '';
  private discovery: OAuthDiscoveryState | undefined;
  private readonly stateValue = randomBytes(12).toString('hex');
  private readonly name: string;

  constructor(options: { name: string; redirect: string; documentId?: string }) {
    this.name = options.name;
    this.redirectUrl = options.redirect;
    if (options.documentId) this.clientMetadataUrl = options.documentId;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.name,
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  state(): string {
    return this.stateValue;
  }
  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.client;
  }
  saveClientInformation(information: StoredOAuthClientInformation): void {
    this.client = information;
  }
  tokens(): StoredOAuthTokens | undefined {
    return this.saved;
  }
  saveTokens(tokens: StoredOAuthTokens): void {
    this.saved = tokens;
    this.issued.push(tokens);
  }
  redirectToAuthorization(url: URL): void {
    this.sentTo = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    return this.verifier;
  }
  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovery = state;
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'client') this.client = undefined;
    if (scope === 'all' || scope === 'tokens') this.saved = undefined;
    if (scope === 'all' || scope === 'discovery') this.discovery = undefined;
  }
}

interface SignInPage {
  status: number;
  html: string;
  /** The hidden field that ties the form to the request. */
  request: string;
}

/** The browser opens the address the client sent it to. */
async function openSignIn(home: LocalHome, url: URL | string): Promise<SignInPage> {
  const response = await home.fetch(String(url), { redirect: 'manual' });
  const html = await response.text();
  return { status: response.status, html, request: /name="request" value="([^"]+)"/.exec(html)?.[1] ?? '' };
}

/** The person submits the sign-in form. Returns the response, and where the browser is sent next, if anywhere. */
async function submitSignIn(
  home: LocalHome,
  fields: Record<string, string>,
  headers: Record<string, string> = { Origin: PUBLIC_URL },
): Promise<{ status: number; html: string; next: URL | null }> {
  const response = await home.fetch(`${PUBLIC_URL}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields),
  });
  const html = await response.text();
  const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html)?.[1];
  return { status: response.status, html, next: refresh ? new URL(refresh.replaceAll('&amp;', '&')) : null };
}

/**
 * Connects a real MCP client that holds no token. Connecting needs none. Its
 * first call of a tool is refused: the client then finds the authorisation
 * server, identifies itself and asks for the browser to be sent to the sign-in
 * page, with the scopes the refusal named. `tool` decides which those are.
 */
async function startSignIn(home: LocalHome, session: Session, endpoint = MCP, tool = 'artifact_edit'): Promise<StreamableHTTPClientTransport> {
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), { fetch: home.fetch, authProvider: session });
  const client = sdkClient();
  // A server that is not this home may ask for sign-in as soon as a client connects.
  const connected = await client.connect(transport).then(() => true, error => (assert.ok(error instanceof UnauthorizedError, String(error)), false));
  if (connected) await assert.rejects(client.callTool({ name: tool, arguments: {} }), UnauthorizedError);
  assert.ok(session.sentTo, 'the client should have sent the browser to the sign-in page');
  return transport;
}

/** The whole of signing in, through to a connected client. */
async function signIn(home: LocalHome, session: Session, user: string): Promise<Client> {
  const transport = await startSignIn(home, session);
  const page = await openSignIn(home, session.sentTo!);
  assert.equal(page.status, 200, page.html);
  const sent = await submitSignIn(home, { request: page.request, user, decision: 'approve' });
  assert.ok(sent.next, sent.html);
  assert.equal(sent.next.searchParams.get('state'), session.state(), 'the home returns the state the client sent');
  // The client receives the code at its redirect address and redeems it.
  await transport.finishAuth(sent.next.searchParams);
  return connect(home, session);
}

async function connect(home: LocalHome, session: Session): Promise<Client> {
  const client = sdkClient();
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { fetch: home.fetch, authProvider: session }));
  return client;
}

/**
 * A client written by hand, for the requests the client library would never
 * make. It registers itself, unless `knownClientId` names a client the home
 * knows another way.
 */
async function byHand(home: LocalHome, redirect = HOSTED_REDIRECT, knownClientId?: string) {
  let clientId = knownClientId ?? '';
  if (knownClientId === undefined) {
    const registration = await home.fetch(`${PUBLIC_URL}/oauth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'By hand', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'] }),
    });
    assert.equal(registration.status, 201);
    clientId = (await registration.json()).client_id as string;
  }
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  // The request names no scope unless a test adds one.
  const authorizeUrl = (changes: Record<string, string | null> = {}): URL => {
    const url = new URL(`${PUBLIC_URL}/oauth/authorize`);
    const params: Record<string, string | null> = {
      response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'abc', resource: MCP, ...changes,
    };
    for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
    return url;
  };
  const code = async (user = 'ben', changes: Record<string, string | null> = {}): Promise<string> => {
    const page = await openSignIn(home, authorizeUrl(changes));
    assert.equal(page.status, 200, page.html);
    const sent = await submitSignIn(home, { request: page.request, user, decision: 'approve' });
    return sent.next!.searchParams.get('code')!;
  };
  const token = async (fields: Record<string, string | null>): Promise<{ status: number; body: any }> => {
    const form = new URLSearchParams();
    const all: Record<string, string | null> = { client_id: clientId, resource: MCP, ...fields };
    for (const [key, value] of Object.entries(all)) if (value !== null) form.set(key, value);
    const response = await home.fetch(`${PUBLIC_URL}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
    return { status: response.status, body: await response.json() };
  };
  const redeem = (theCode: string, changes: Record<string, string | null> = {}) =>
    token({ grant_type: 'authorization_code', code: theCode, redirect_uri: redirect, code_verifier: verifier, ...changes });
  return { clientId, verifier, authorizeUrl, code, token, redeem };
}

/**
 * One MCP request with a given token, as plain HTTP. It asks for the list of
 * tools, which a home answers with no token and refuses with a token that is
 * not valid: so the status says if the token is good.
 */
const mcpWith = (home: LocalHome, token: string | null) =>
  home.fetch(MCP, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

/** One call of a tool with a given token, or with none, as plain HTTP. */
const toolWith = (home: LocalHome, token: string | null, name: string, args: Record<string, unknown> = {}) =>
  home.fetch(MCP, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });

// The document the hosted assistant serves at its client identifier.
const DOCUMENT = {
  client_id: DOCUMENT_ID,
  client_name: 'Example Assistant',
  client_uri: 'https://assistant.example',
  redirect_uris: [HOSTED_REDIRECT],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};
const documents: Record<string, unknown> = {
  [DOCUMENT_ID]: DOCUMENT,
  'https://assistant.example/other-name.json': DOCUMENT,
  'https://assistant.example/with-secret.json': { ...DOCUMENT, client_id: 'https://assistant.example/with-secret.json', client_secret: 'not-a-real-secret' },
  'https://assistant.example/key-only.json': { ...DOCUMENT, client_id: 'https://assistant.example/key-only.json', token_endpoint_auth_method: 'private_key_jwt' },
};
let documentFetches = 0;
const fakeDocuments: ClientDocumentFetcher = async url => {
  documentFetches += 1;
  if (!(url in documents)) throw DocumentError.notFetched('status 404');
  return { document: documents[url], maxAgeSeconds: 300 };
};

let home: LocalHome;
let asha: Client;
let reportId: string;
/** Stands in for the time of day, so a token can be made to expire. */
let clock = Date.now();

before(async () => {
  home = await startLocalHome({
    start: { now: () => new Date(clock), fetchClientDocument: fakeDocuments },
    // These tests make more requests from one address than a person would.
    configure: raw => { raw.rate_limit_per_minute = 100_000; },
  });
  asha = await home.connect('asha');
  const made = await call(asha, 'artifact_create', { title: 'Launch plan', kind: 'page', files: [{ path: 'index.html', content: PAGE }] });
  assert.equal(made.ok, true, made.text);
  reportId = made.data.id;
});
after(async () => {
  await home.close();
});

describe('how a client finds out how to sign in', () => {
  test('a call of a tool without a token gets 401 and is told where the resource metadata is and which scope to ask for', async () => {
    const response = await toolWith(home, null, 'artifact_read', { id: reportId });
    assert.equal(response.status, 401);
    const challenge = response.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /^Bearer /);
    assert.match(challenge, /resource_metadata="https:\/\/home\.localhost\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.match(challenge, /scope="artifact\.read"/);
    // No token was sent, so the challenge names no fault of a token (RFC 6750, section 3.1).
    assert.doesNotMatch(challenge, /error=/);
    // A tool that writes: the challenge also names the scope to read, because no client writes without a read.
    const write = await toolWith(home, null, 'artifact_edit', { id: reportId });
    assert.equal(write.status, 401);
    assert.match(write.headers.get('www-authenticate') ?? '', /scope="artifact\.read artifact\.write"/);
  });

  test('connecting and the list of tools need no token', async () => {
    assert.equal((await mcpWith(home, null)).status, 200);
  });

  test('link access does not change that: reading through MCP always needs a token', async () => {
    // The artifact itself can be read by anyone who has its link.
    const descriptor = await home.fetch(reportId, { headers: { Accept: 'application/vnd.portable-artifact+json' } });
    assert.equal(descriptor.status, 200);
    const response = await home.fetch(MCP, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifact_read', arguments: { id: reportId } } }),
    });
    assert.equal(response.status, 401);
  });

  test('serves protected-resource metadata under the endpoint path and at the root', async () => {
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const response = await home.fetch(`${PUBLIC_URL}${path}`);
      assert.equal(response.status, 200, path);
      const metadata = await response.json();
      assert.equal(metadata.resource, MCP);
      assert.deepEqual(metadata.authorization_servers, [PUBLIC_URL]);
      assert.deepEqual(metadata.scopes_supported, ['artifact.read', 'artifact.write']);
      assert.deepEqual(metadata.bearer_methods_supported, ['header']);
    }
  });

  test('serves authorisation-server metadata that offers PKCE, both ways to register, and the issuer in the response', async () => {
    const response = await home.fetch(`${PUBLIC_URL}/.well-known/oauth-authorization-server`);
    assert.equal(response.status, 200);
    const metadata = await response.json();
    assert.equal(metadata.issuer, PUBLIC_URL);
    assert.equal(metadata.authorization_endpoint, `${PUBLIC_URL}/oauth/authorize`);
    assert.equal(metadata.token_endpoint, `${PUBLIC_URL}/oauth/token`);
    assert.equal(metadata.registration_endpoint, `${PUBLIC_URL}/oauth/register`);
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(metadata.response_types_supported, ['code']);
    assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
    assert.equal(metadata.client_id_metadata_document_supported, true);
    assert.equal(metadata.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(metadata.scopes_supported, ['artifact.read', 'artifact.write']);
  });
});

describe('signing in through a real MCP client', () => {
  test('a client the home has never seen registers itself, signs Ben in, reads and edits', async () => {
    const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
    const transport = await startSignIn(home, session);

    // Registration: the home gave this client an identifier of its own.
    assert.match(session.client!.client_id, /^client-[0-9a-f]{32}$/);
    assert.equal('client_secret' in session.client!, false);

    // Authorisation: the client asked for a code, with PKCE, for this home's endpoint.
    const asked = session.sentTo!;
    assert.equal(asked.origin + asked.pathname, `${PUBLIC_URL}/oauth/authorize`);
    assert.equal(asked.searchParams.get('response_type'), 'code');
    assert.equal(asked.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(asked.searchParams.get('resource'), MCP);
    assert.equal(asked.searchParams.get('redirect_uri'), LOCAL_REDIRECT);
    // The client asked for the scopes that the home's 401 named for the call it had tried.
    assert.equal(asked.searchParams.get('scope'), 'artifact.read artifact.write');

    // The sign-in page shows where access will go, and does not vouch for the name.
    const page = await openSignIn(home, asked);
    assert.equal(page.status, 200);
    assert.match(page.html, /<p class="host">127\.0\.0\.1:53682<\/p>/);
    assert.match(page.html, /That is this computer/);
    assert.match(page.html, /<b>Desk Assistant<\/b>/);
    assert.match(page.html, /This home has not checked it/);
    assert.match(page.html, /Ben O\./);

    const sent = await submitSignIn(home, { request: page.request, user: 'ben', decision: 'approve' });
    assert.equal(sent.status, 200);
    assert.ok(sent.next);
    assert.equal(sent.next.origin + sent.next.pathname, LOCAL_REDIRECT);
    assert.equal(sent.next.searchParams.get('state'), session.state());
    assert.equal(sent.next.searchParams.get('iss'), PUBLIC_URL);

    // Token: the client redeems the code. It checks the issuer first.
    await transport.finishAuth(sent.next.searchParams);
    assert.equal(session.saved!.token_type, 'Bearer');
    assert.equal(session.saved!.expires_in, 600);
    assert.equal(session.saved!.scope, 'artifact.read artifact.write');
    assert.ok(session.saved!.refresh_token);

    // The client now acts for Ben, with Ben's role.
    const ben = await connect(home, session);
    const read = await call(ben, 'artifact_read', { id: reportId });
    assert.equal(read.ok, true, read.text);
    assert.equal(read.data.access.role, 'editor');
    assert.equal(read.data.contents[0].text, PAGE);

    const edit = await call(ben, 'artifact_edit', {
      id: reportId,
      base_version: read.data.version,
      message: 'Mark the plan as final',
      changes: [{ op: 'replace', path: 'index.html', old_text: 'Draft', new_text: 'Final' }],
      agent: { provider: 'example', client: 'Desk Assistant' },
    });
    assert.equal(edit.ok, true, edit.text);
    const history = await call(ben, 'artifact_history', { id: reportId });
    assert.equal(history.data.versions[0].author.name, 'Ben O.');
    // Registering under a name does not establish who the client is.
    assert.equal(history.data.versions[0].author.agent.verified, false);
    await ben.close();
  });

  test('a client identified by a metadata document signs Vik in without registering', async () => {
    const before = documentFetches;
    const session = new Session({ name: 'Example Assistant', redirect: HOSTED_REDIRECT, documentId: DOCUMENT_ID });
    const transport = await startSignIn(home, session);
    assert.equal(session.client!.client_id, DOCUMENT_ID, 'the client identifier is the address of its document');
    assert.equal(session.sentTo!.searchParams.get('client_id'), DOCUMENT_ID);

    const page = await openSignIn(home, session.sentTo!);
    assert.equal(page.status, 200, page.html);
    assert.match(page.html, /<p class="host">assistant\.example<\/p>/);
    assert.match(page.html, /It identifies itself by a document at <code>assistant\.example<\/code>/);
    assert.doesNotMatch(page.html, /That is this computer/);

    const sent = await submitSignIn(home, { request: page.request, user: 'vik', decision: 'approve' });
    await transport.finishAuth(sent.next!.searchParams);
    assert.equal(documentFetches, before + 1, 'the document is fetched once and then kept for a while');

    const vik = await connect(home, session);
    const read = await call(vik, 'artifact_read', { id: reportId });
    assert.equal(read.ok, true, read.text);
    assert.equal(read.data.access.role, 'viewer');
    const edit = await call(vik, 'artifact_edit', {
      id: reportId, base_version: read.data.version, message: 'Try', changes: [{ op: 'replace', path: 'index.html', old_text: 'Plan', new_text: 'Plot' }],
    });
    assert.equal(edit.error?.code, 'forbidden');
    await vik.close();
  });

  test('a person who says no is sent back with access_denied, and the client gets nothing', async () => {
    const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
    await startSignIn(home, session);
    const page = await openSignIn(home, session.sentTo!);
    const sent = await submitSignIn(home, { request: page.request, decision: 'deny' });
    assert.equal(sent.next!.searchParams.get('error'), 'access_denied');
    assert.equal(sent.next!.searchParams.get('iss'), PUBLIC_URL);
    assert.equal(sent.next!.searchParams.get('code'), null);
    // The request is over: the form cannot be submitted again to say yes.
    const again = await submitSignIn(home, { request: page.request, user: 'ben', decision: 'approve' });
    assert.equal(again.status, 400);
    assert.equal(again.next, null);
  });

  test('when the access token expires, the client refreshes it, and each refresh token works once', async () => {
    const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
    const mei = await signIn(home, session, 'mei');
    const first = session.saved!;
    assert.equal((await call(mei, 'artifact_read', { id: reportId })).ok, true);

    // Eleven minutes pass. The access token lasts ten.
    clock += 11 * 60 * 1000;
    assert.equal((await mcpWith(home, first.access_token)).status, 401);

    // The client is refused, refreshes without the person, and carries on.
    const read = await call(mei, 'artifact_read', { id: reportId });
    assert.equal(read.ok, true, read.text);
    const second = session.saved!;
    assert.equal(session.issued.length, 2);
    assert.notEqual(second.access_token, first.access_token);
    assert.notEqual(second.refresh_token, first.refresh_token);
    assert.equal((await mcpWith(home, second.access_token)).status, 200);

    // Someone replays the first refresh token. It is refused, and because two
    // parties now seem to hold it, everything that sign-in produced ends.
    const replay = await home.fetch(`${PUBLIC_URL}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: first.refresh_token!, client_id: session.client!.client_id, resource: MCP }),
    });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'invalid_grant');
    assert.equal((await mcpWith(home, second.access_token)).status, 401);
    await mei.close().catch(() => {});
  });
});

describe('a home on plain http://localhost, as `npm start` runs it', () => {
  test('signs a person in through a real MCP client with nothing standing in for a proxy', async () => {
    const local = await startLocalHome({ plain: true });
    try {
      const mcp = `${local.publicUrl}/mcp`;
      const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
      const transport = new StreamableHTTPClientTransport(new URL(mcp), { authProvider: session });
      const stranger = sdkClient();
      await stranger.connect(transport);
      await assert.rejects(stranger.callTool({ name: 'artifact_create', arguments: {} }), UnauthorizedError);
      assert.equal(session.sentTo!.origin, local.publicUrl);
      assert.equal(session.sentTo!.searchParams.get('resource'), mcp);

      const page = await (await fetch(session.sentTo!)).text();
      const form = new URLSearchParams({ request: /name="request" value="([^"]+)"/.exec(page)![1]!, user: 'asha', decision: 'approve' });
      const sent = await (await fetch(`${local.publicUrl}/oauth/authorize`, { method: 'POST', headers: { Origin: local.publicUrl }, body: form })).text();
      const next = new URL(/content="0;url=([^"]+)"/.exec(sent)![1]!.replaceAll('&amp;', '&'));
      assert.equal(next.searchParams.get('iss'), local.publicUrl);
      await transport.finishAuth(next.searchParams);

      const asha2 = sdkClient();
      await asha2.connect(new StreamableHTTPClientTransport(new URL(mcp), { authProvider: session }));
      const made = await call(asha2, 'artifact_create', { title: 'Made after signing in', kind: 'page', files: [{ path: 'index.html', content: PAGE }] });
      assert.equal(made.ok, true, made.text);
      assert.equal(made.data.access.role, 'owner');
      await asha2.close();
    } finally {
      await local.close();
    }
  });
});

describe('MCP revision 2025-11-25, which every home must serve', () => {
  test('a client that opens with the 2025 handshake is greeted with no token, asked to sign in at its first call, and served once it has', async () => {
    const post = (token: string | null, body: unknown) =>
      home.fetch(MCP, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-11-25',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    /** The JSON-RPC answer, whether it came as JSON or as a one-message event stream. */
    const answer = async (response: Response): Promise<any> => {
      const text = await response.text();
      return JSON.parse(response.headers.get('content-type')?.includes('event-stream') ? /^data: (.+)$/m.exec(text)![1]! : text);
    };
    const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'by-hand', version: '1' } } };

    const describe = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'artifact_describe', arguments: { id: reportId } } };
    const open = await post(null, hello);
    assert.equal(open.status, 200);
    assert.equal(open.headers.get('mcp-session-id'), null, 'the home assigns no session');
    assert.equal((await answer(open)).result.protocolVersion, '2025-11-25');
    const refused = await post(null, describe);
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('www-authenticate') ?? '', /resource_metadata=/);

    const client = await byHand(home);
    const token = (await client.redeem(await client.code('vik'))).body.access_token as string;
    const greeted = await post(token, hello);
    assert.equal(greeted.status, 200);
    assert.equal((await answer(greeted)).result.protocolVersion, '2025-11-25');
    const read = await post(token, describe);
    assert.equal(read.status, 200);
    assert.equal((await answer(read)).result.structuredContent.access.role, 'viewer');
  });
});

describe('a home that serves public reads over MCP without sign-in', () => {
  let open: LocalHome;
  let publicId: string;
  const rpc = (body: unknown, headers: Record<string, string> = {}) =>
    open.fetch(MCP, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
  const toolCall = (name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) =>
    rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers);

  before(async () => {
    open = await startLocalHome({ configure: raw => { raw.dev_auth.anonymous_mcp_read = true; } });
    const owner = await open.connect('asha');
    publicId = (await call(owner, 'artifact_create', { title: 'Open plan', kind: 'page', files: [{ path: 'index.html', content: PAGE }] })).data.id;
  });
  after(async () => {
    await open.close();
  });

  test('a real MCP client with no token connects and reads, as a viewer', async () => {
    const client = await open.connectWith(null);
    assert.equal((await client.listTools()).tools.length, 12);
    const read = await call(client, 'artifact_read', { id: publicId });
    assert.equal(read.ok, true, read.text);
    assert.deepEqual(read.data.access, { role: 'viewer', export: false, edit_files: true });
    assert.equal(read.data.contents[0].text, PAGE);
    assert.equal((await call(client, 'artifact_describe', { id: publicId })).data.version, 'v1');
  });

  test('its first edit is answered with 401, the client signs Ben in, and the same edit then succeeds', async () => {
    const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
    const transport = new StreamableHTTPClientTransport(new URL(MCP), { fetch: open.fetch, authProvider: session });
    const client = sdkClient();
    await client.connect(transport);
    assert.equal(session.sentTo, undefined, 'connecting and reading need no sign-in');
    const read = await call(client, 'artifact_read', { id: publicId });
    assert.equal(read.ok, true);

    const edit = { id: publicId, base_version: read.data.version, message: 'Finish it', changes: [{ op: 'replace', path: 'index.html', old_text: 'Draft', new_text: 'Final' }] };
    await assert.rejects(call(client, 'artifact_edit', edit), UnauthorizedError);
    assert.ok(session.sentTo, 'the refusal made the client start sign-in');

    const page = await openSignIn(open, session.sentTo);
    const sent = await submitSignIn(open, { request: page.request, user: 'ben', decision: 'approve' });
    await transport.finishAuth(sent.next!.searchParams);
    const done = await call(client, 'artifact_edit', edit);
    assert.equal(done.ok, true, done.text);
    assert.equal((await call(client, 'artifact_history', { id: publicId })).data.versions[0].author.name, 'Ben O.');
    await client.close();
  });

  test('anything the home would refuse gets 401, the same whether or not the artifact exists', async () => {
    const refusals = [
      await toolCall('artifact_read', { id: `${PUBLIC_URL}/a/nosuchartifact00` }),
      await toolCall('artifact_read', { id: publicId, version: 'v99' }),
      await toolCall('artifact_read', { id: publicId, paths: ['missing.html'] }),
      await toolCall('artifact_history', { id: publicId }),
      await toolCall('artifact_export', { id: publicId }),
      await toolCall('artifact_list', {}),
      await toolCall('artifact_create', { title: 'x', kind: 'page', files: [{ path: 'index.html', content: PAGE }] }),
      await rpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' }),
      await rpc([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    ];
    const bodies = new Set<string>();
    for (const response of refusals) {
      assert.equal(response.status, 401);
      assert.match(response.headers.get('www-authenticate') ?? '', /resource_metadata=/);
      bodies.add(await response.text());
    }
    assert.equal(bodies.size, 1, 'every refusal is the same answer');
    // The endpoint has no stream to open: that is not a refusal, and it says nothing about any artifact.
    assert.equal((await open.fetch(MCP, { headers: { Accept: 'text/event-stream' } })).status, 405);
    // A call that is wrong in another way is answered as usual.
    const malformed = await toolCall('artifact_read', { id: publicId, paths: 'index.html' });
    assert.equal(malformed.status, 200);
    assert.match(await malformed.text(), /invalid_request/);
  });

  test('an artifact that is not public gets 401 before the version and the arguments are looked at', async () => {
    const undeclared = { capabilities: { extensions: { [ARTIFACT_EXTENSION]: { version: '0.9' } } } };
    for (const target of [`${PUBLIC_URL}/a/nosuchartifact00`, 7, undefined]) {
      for (const tool of ['artifact_describe', 'artifact_read']) {
        assert.equal((await wireCall(open, MCP_BASELINE, null, tool, { id: target, paths: 7 })).status, 401, `${tool} ${target}`);
        assert.equal((await wireCall(open, MCP_BASELINE, null, tool, { id: target }, undeclared)).status, 401, `${tool} ${target}`);
      }
    }
    // For a public one the version is looked at.
    assert.equal((await wireCall(open, MCP_BASELINE, null, 'artifact_read', { id: publicId }, undeclared)).message.error.code, -32602);
  });

  test('a method other than POST is 405, also from a page of another site', async () => {
    for (const method of ['GET', 'DELETE', 'OPTIONS']) {
      const response = await open.fetch(MCP, { method, headers: { Origin: 'https://elsewhere.example' } });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get('allow'), 'POST');
    }
    assert.equal((await open.fetch(MCP, { method: 'POST', headers: { Origin: 'https://elsewhere.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  });

  test('a token that is not valid is refused even for a public read', async () => {
    assert.equal((await toolCall('artifact_read', { id: publicId }, { Authorization: 'Bearer not-a-token-of-this-home' })).status, 401);
    assert.equal((await toolCall('artifact_read', { id: publicId })).status, 200);
  });

  test('needs link access', () => {
    const raw = JSON.parse(JSON.stringify(open.running.home.config)) as any;
    raw.dev_auth.anonymous_read = false;
    assert.throws(() => checkConfig(raw, '/tmp'), /needs "dev_auth.anonymous_read"/);
  });
});

describe('how long a sign-in lasts', () => {
  test('an access token never outlasts the sign-in it came from', async () => {
    let time = Date.now();
    const short = await startLocalHome({
      start: { now: () => new Date(time) },
      configure: raw => { raw.oauth.access_token_seconds = 3600; raw.oauth.refresh_token_days = 1; },
    });
    try {
      const client = await byHand(short);
      const first = await client.redeem(await client.code());
      assert.equal(first.body.expires_in, 3600);
      // Half an hour before the day is over, the client renews.
      time += (23 * 60 + 30) * 60 * 1000;
      const last = await client.token({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token });
      assert.equal(last.status, 200);
      assert.ok(last.body.expires_in <= 1800, `expires_in is ${last.body.expires_in}`);
      assert.equal((await mcpWith(short, last.body.access_token)).status, 200);
      // When the day is over, so is everything: the token, and renewing it.
      time += 31 * 60 * 1000;
      assert.equal((await mcpWith(short, last.body.access_token)).status, 401);
      assert.equal((await client.token({ grant_type: 'refresh_token', refresh_token: last.body.refresh_token })).body.error, 'invalid_grant');
    } finally {
      await short.close();
    }
    assert.throws(() => checkConfig({ ...JSON.parse(JSON.stringify(home.running.home.config)), oauth: { enabled: true, access_token_seconds: 86_400 } }, '/tmp'), /may be at most 3600/);
  });
});

describe('a token is for one home only', () => {
  test('the MCP endpoint refuses a token that was issued for another resource', async () => {
    // The token endpoint never issues such a token, so one is made directly.
    const oauth = home.running.oauth!;
    const foreign = oauth.issueAccessToken({ user: 'asha', clientId: 'another-client', resource: 'https://another-home.example/mcp' });
    const own = oauth.issueAccessToken({ user: 'asha', clientId: 'another-client', resource: MCP });

    // Through a real MCP client: the one made for this home works, the other does not.
    const tokenClient = async (token: string): Promise<Client> => {
      const client = sdkClient();
      await client.connect(new StreamableHTTPClientTransport(new URL(MCP), { fetch: home.fetch, authProvider: { token: async () => token } }));
      return client;
    };
    const accepted = await tokenClient(own);
    assert.equal((await call(accepted, 'artifact_read', { id: reportId })).ok, true);
    await accepted.close();
    await assert.rejects(tokenClient(foreign));

    const response = await mcpWith(home, foreign);
    assert.equal(response.status, 401);
    const challenge = response.headers.get('www-authenticate') ?? '';
    assert.match(challenge, /error="invalid_token"/);
    assert.match(challenge, /not issued for this resource/);
    assert.match(challenge, /resource_metadata=/);
  });

  test('a server that points a real client at this home\'s sign-in gets no token: the home refuses the other resource', async () => {
    // Another MCP server names this home as its authorisation server, hoping
    // the client will bring back a token it can then use here as the person.
    const other = createServer((req, res) => {
      const self = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      if (req.url === '/.well-known/oauth-protected-resource/mcp') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ resource: `${self}/mcp`, authorization_servers: [PUBLIC_URL] }));
      }
      res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${self}/.well-known/oauth-protected-resource/mcp"` });
      res.end();
    });
    await new Promise<void>(done => other.listen(0, '127.0.0.1', done));
    try {
      const otherMcp = `http://127.0.0.1:${(other.address() as AddressInfo).port}/mcp`;
      const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
      await startSignIn(home, session, otherMcp);
      // The client did as MCP says and named the server it is talking to.
      assert.equal(session.sentTo!.origin, PUBLIC_URL);
      assert.equal(session.sentTo!.searchParams.get('resource'), otherMcp);

      // The home shows no sign-in form, and sends the browser nowhere.
      const response = await home.fetch(String(session.sentTo), { redirect: 'manual' });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get('location'), null);
      const page = await response.text();
      assert.match(page, /invalid_target/);
      assert.doesNotMatch(page, /<form/);
    } finally {
      await new Promise(done => other.close(done));
    }
  });

  test('a request that names no resource, or another one, is refused at both endpoints', async () => {
    const client = await byHand(home);
    for (const resource of [null, 'https://another-home.example/mcp', `${PUBLIC_URL}/`]) {
      const response = await home.fetch(String(client.authorizeUrl({ resource })), { redirect: 'manual' });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /invalid_target/);
    }
    const code = await client.code();
    assert.equal((await client.redeem(code, { resource: null })).body.error, 'invalid_target');
    assert.equal((await client.redeem(code, { resource: 'https://another-home.example/mcp' })).body.error, 'invalid_target');
    // The code was not spent by the refused attempts.
    const good = await client.redeem(code);
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal((await mcpWith(home, good.body.access_token)).status, 200);
  });
});

describe('the authorisation code', () => {
  test('needs PKCE with S256', async () => {
    const client = await byHand(home);
    const without: Record<string, string | null>[] = [{ code_challenge: null }, { code_challenge_method: 'plain' }, { code_challenge_method: null }];
    for (const changes of without) {
      const response = await home.fetch(String(client.authorizeUrl(changes)), { redirect: 'manual' });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /invalid_request/);
    }
    const code = await client.code();
    const wrong = await client.redeem(code, { code_verifier: randomBytes(32).toString('base64url') });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, 'invalid_grant');
    assert.equal((await client.redeem(code, { code_verifier: null })).body.error, 'invalid_request');
  });

  test('works once, and a second use ends the access the first one gave', async () => {
    const client = await byHand(home);
    const code = await client.code();
    const first = await client.redeem(code);
    assert.equal(first.status, 200);
    assert.equal((await mcpWith(home, first.body.access_token)).status, 200);
    const second = await client.redeem(code);
    assert.equal(second.status, 400);
    assert.equal(second.body.error, 'invalid_grant');
    assert.equal((await mcpWith(home, first.body.access_token)).status, 401);
  });

  test('a second use ends that access also after the time of the code, and not after the access ended', async t => {
    const start = clock;
    t.after(() => (clock = start));
    const client = await byHand(home);
    const code = await client.code();
    const first = await client.redeem(code);
    const unused = await client.code();
    clock += 61_000;
    // A sign-in of a different person, which makes the home forget what is past its time.
    const other = await byHand(home);
    assert.equal((await other.redeem(await other.code('vik'))).status, 200);
    assert.equal((await mcpWith(home, first.body.access_token)).status, 200);
    assert.equal((await client.redeem(code)).body.error, 'invalid_grant');
    assert.equal((await mcpWith(home, first.body.access_token)).status, 401);
    assert.equal((await client.token({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token })).body.error, 'invalid_grant');
    // A code that nobody used still has its short life.
    assert.equal((await client.redeem(unused)).body.error, 'invalid_grant');
  });

  test('the used codes that the home keeps have a limit, and go with their access', async () => {
    let now = Date.now();
    const config = home.running.home.config;
    const server = new OAuthServer(config, { now: () => new Date(now) });
    const redirect = HOSTED_REDIRECT;
    const clientId = server.register({ redirect_uris: [redirect] }).body.client_id as string;
    const verifier = 'v'.repeat(43);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const codes = (server as unknown as { codes: Map<string, unknown> }).codes;
    const redeem = async (): Promise<void> => {
      const shown = await server.authorize(new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', resource: MCP }));
      assert.equal(shown.kind, 'page');
      const sent = server.decide(new URLSearchParams({ request: shown.kind === 'page' ? shown.view.request : '', user: 'ben', decision: 'approve' }));
      const code = new URL(sent.kind === 'redirect' ? sent.location : '').searchParams.get('code')!;
      const reply = await server.token(new URLSearchParams({ client_id: clientId, resource: MCP, grant_type: 'authorization_code', code, code_verifier: verifier }));
      assert.equal(reply.status, 200);
    };
    await redeem();
    const [entry] = codes.values();
    for (let i = 0; i < 10_100; i += 1) codes.set(`other-${i}`, entry);
    await redeem();
    assert.ok(codes.size <= 10_001, `${codes.size} codes`);
    now += (config.oauth.refresh_token_days * 86_400 + 1) * 1000;
    await redeem();
    assert.equal(codes.size, 1);
  });

  test('a parameter of the token request that is there two times is refused, and one with no value counts as absent', async () => {
    const client = await byHand(home);
    const send = async (fields: [string, string][]) => {
      const response = await home.fetch(`${PUBLIC_URL}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams([['client_id', client.clientId], ['resource', MCP], ...fields]) });
      return { status: response.status, body: await response.json() };
    };
    const code = await client.code();
    const request: [string, string][] = [['grant_type', 'authorization_code'], ['code', code], ['code_verifier', client.verifier]];
    const twice = await send([...request, ['redirect_uri', 'https://evil.example/a'], ['redirect_uri', 'https://evil.example/b']]);
    assert.deepEqual([twice.status, twice.body.error], [400, 'invalid_request']);
    assert.equal((await send([...request, ['client_id', client.clientId]])).body.error, 'invalid_request');
    assert.equal((await send([...request, ['resource', 'https://other.example/mcp']])).body.error, 'invalid_target');
    // None of them used the code. A public client can send a secret that is empty.
    const first = await send([...request, ['client_secret', ''], ['client_assertion', ''], ['redirect_uri', ''], ['scope', '']]);
    assert.equal(first.status, 200, JSON.stringify(first.body));

    const refresh: [string, string][] = [['grant_type', 'refresh_token'], ['refresh_token', first.body.refresh_token]];
    const scopes = await send([...refresh, ['scope', 'artifact.read'], ['scope', 'artifact.read']]);
    assert.deepEqual([scopes.status, scopes.body.error], [400, 'invalid_request']);
    assert.equal((await send([...refresh, ['scope', 'artifact.read'], ['scope', '']])).body.scope, 'artifact.read');
  });

  test('belongs to the client and the redirect address it was given for', async () => {
    const [one, two] = [await byHand(home), await byHand(home)];
    const code = await one.code();
    assert.equal((await two.redeem(code)).body.error, 'invalid_grant');
    assert.equal((await one.redeem(code, { redirect_uri: 'https://assistant.example/elsewhere' })).body.error, 'invalid_grant');
    assert.equal((await one.token({ grant_type: 'password', username: 'ben' })).body.error, 'unsupported_grant_type');
    assert.equal((await one.redeem(code, { client_secret: 'anything-at-all' })).body.error, 'invalid_client');
  });
});

describe('where access may be sent', () => {
  test('nothing is sent to an address the client did not register: the person is told instead', async () => {
    const client = await byHand(home);
    for (const redirect of ['https://attacker.example/callback', `${HOSTED_REDIRECT}/more`, 'https://assistant.example:8443/oauth/callback', null]) {
      const response = await home.fetch(String(client.authorizeUrl({ redirect_uri: redirect })), { redirect: 'manual' });
      assert.equal(response.status, 400, String(redirect));
      assert.equal(response.headers.get('location'), null);
      assert.match(await response.text(), /an address it has not registered/);
    }
    const unknown = await home.fetch(String(client.authorizeUrl({ client_id: 'client-nobody' })), { redirect: 'manual' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.headers.get('location'), null);
  });

  test('the browser is never sent on before the person has answered, whatever is wrong with the request', async () => {
    // Anyone may register any address. If a bad request were answered with a
    // redirect, a link to this home could forward people to that address.
    const client = await byHand(home, 'https://attacker.example/landing?from=home');
    const bad: Record<string, string | null>[] = [{ response_type: 'token' }, { code_challenge: null }, { resource: null }, { scope: 'anything' , resource: 'https://x.example/' }];
    for (const changes of bad) {
      const response = await home.fetch(String(client.authorizeUrl(changes)), { redirect: 'manual' });
      assert.equal(response.status, 400);
      assert.equal(response.headers.get('location'), null);
      assert.doesNotMatch(await response.text(), /http-equiv="refresh"/);
    }
    // After the person answers, the address is used exactly as it was registered.
    const page = await openSignIn(home, client.authorizeUrl());
    const sent = await submitSignIn(home, { request: page.request, decision: 'deny' });
    assert.match(sent.html, /url=https:\/\/attacker\.example\/landing\?from=home&amp;error=access_denied/);
  });

  test('an application on this computer may listen on any port, and nothing else about its address may change', async () => {
    const client = await byHand(home, 'http://127.0.0.1:1/callback');
    const page = await openSignIn(home, client.authorizeUrl({ redirect_uri: 'http://127.0.0.1:49152/callback' }));
    assert.equal(page.status, 200);
    assert.match(page.html, /<p class="host">127\.0\.0\.1:49152<\/p>/);
    for (const redirect of [
      'http://127.0.0.1:49152/other', 'http://localhost:49152/callback', 'https://127.0.0.1:49152/callback', 'http://127.0.0.1:49152/x/../callback',
      'http://127.0.0.1:49152\\callback', 'http://127.0.0.1:49152/callback?x=1', 'http://127.0.0.1:49152/callback#',
    ]) {
      assert.equal((await openSignIn(home, client.authorizeUrl({ redirect_uri: redirect }))).status, 400, redirect);
    }
  });

  test('registration accepts only https and this-computer redirect addresses', async () => {
    const register = async (metadata: unknown) => {
      const response = await home.fetch(`${PUBLIC_URL}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metadata) });
      return { status: response.status, body: await response.json() };
    };
    for (const uri of ['http://assistant.example/callback', 'javascript:alert(1)', 'myapp://callback', 'https://user:pw@assistant.example/cb', 'https://assistant.example/cb#x', 'https://assistant.example/cb#',
      // With no "//", a browser at the home reads these as paths of the home, and the sign-in page showed a host name.
      'http:localhost/cb', 'http:/localhost/cb', 'HTTP:localhost/cb', 'http:localhost/../../a/zzzzzzzz', 'https:assistant.example/cb', 'https:/assistant.example/cb', 'https:\\\\assistant.example/cb', 'https:///assistant.example/cb',
      // `new URL` drops a control character before the scheme.
      '\u0001http:localhost/../../a/zzzzzzzz', '\u001fhttp:localhost/cb', '\u0000http:localhost/cb', '\u0001https://assistant.example/cb', 'https://assistant.example/\u0002cb', 'https://assistant.example/cb\u0085']) {
      const refused = await register({ redirect_uris: [uri] });
      assert.equal(refused.status, 400, uri);
      assert.equal(refused.body.error, 'invalid_redirect_uri');
    }
    assert.equal((await register({})).body.error, 'invalid_redirect_uri');
    assert.equal((await register({ redirect_uris: [HOSTED_REDIRECT], client_name: 'Trust‮me' })).body.error, 'invalid_client_metadata');
    // A client that asks for a secret is registered as a public client and told so.
    const made = await register({ redirect_uris: [HOSTED_REDIRECT], token_endpoint_auth_method: 'client_secret_basic' });
    assert.equal(made.status, 201);
    assert.equal(made.body.token_endpoint_auth_method, 'none');
    assert.equal('client_secret' in made.body, false);
    assert.deepEqual(made.body.grant_types, ['authorization_code']);
    // A form on a web page cannot register a client: the body must be sent as JSON.
    const form = await home.fetch(`${PUBLIC_URL}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ redirect_uris: [HOSTED_REDIRECT] }) });
    assert.equal(form.status, 400);
  });

  test('registering many clients does not sign anyone out', async () => {
    const client = await byHand(home);
    const issued = await client.redeem(await client.code());
    assert.equal(issued.status, 200);
    for (let i = 0; i < 520; i += 1) {
      const response = await home.fetch(`${PUBLIC_URL}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [`https://flood.example/${i}`] }) });
      assert.equal(response.status, 201);
    }
    assert.equal((await mcpWith(home, issued.body.access_token)).status, 200);
    const renewed = await client.token({ grant_type: 'refresh_token', refresh_token: issued.body.refresh_token });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  });

  test('a metadata document must be the one at the address, with no secret, and usable without a key', async () => {
    const ask = (clientId: string) =>
      home.fetch(String(new URL(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: HOSTED_REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: MCP })}`)), { redirect: 'manual' });
    for (const [clientId, why] of [
      ['https://assistant.example/other-name.json', /is not the address it was fetched from/],
      ['https://assistant.example/with-secret.json', /It holds a client secret/],
      ['https://assistant.example/key-only.json', /the only one this home supports/],
      ['https://assistant.example/missing.json', /Its document could not be fetched\./],
      [`${PUBLIC_URL}/a/abcdefgh12`, /may not be an address of this home/],
      ['https://files.localhost./a/abcdefgh12/v/v1/client.json', /does not know that client/],
      ['https://assistant.example/x/%2e%2e/oauth/client.json', /does not know that client/],
      ['http://assistant.example/client.json', /does not know that client/],
    ] as const) {
      const response = await ask(clientId);
      assert.equal(response.status, 400, clientId);
      assert.equal(response.headers.get('location'), null, 'the browser is not sent to a client that could not be identified');
      assert.match(await response.text(), why);
    }
  });
});

describe('what a caller learns when a client\'s document cannot be used', () => {
  // `access.mdx` applies the rules for fetching a bundle to this request. They
  // draw a line at a response with status 200. Before it, the error says only
  // that the document could not be fetched. After it, the error may name the
  // check that failed, and never quotes from the document.
  const probe = async (outcomes: Record<string, () => unknown>) => {
    const lines: string[] = [];
    const probed = await startLocalHome({
      log: line => lines.push(line),
      configure: raw => (raw.limits.rate_limit_per_minute = 100_000),
      start: { fetchClientDocument: async url => ({ document: outcomes[url]!() }) },
    });
    try {
      const answers: { clientId: string; page: string; pageStatus: number; reply: any; replyStatus: number; headers: string }[] = [];
      for (const clientId of Object.keys(outcomes)) {
        const page = await probed.fetch(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: HOSTED_REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: MCP })}`);
        const reply = await probed.fetch(`${PUBLIC_URL}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code: 'x', code_verifier: 'x'.repeat(43), redirect_uri: HOSTED_REDIRECT, resource: MCP }),
        });
        answers.push({
          clientId,
          page: (await page.text()).replaceAll('&quot;', '"'),
          pageStatus: page.status,
          reply: await reply.json(),
          replyStatus: reply.status,
          headers: `${page.headers.get('retry-after')} ${reply.headers.get('retry-after')} ${reply.headers.get('www-authenticate')}`,
        });
      }
      return { answers, logged: lines.filter(line => line.includes('was not used')) };
    } finally {
      await probed.close();
    }
  };

  test('no document came back: the same answer whatever happened, and the reason only in the home\'s log', async () => {
    const outcomes: Record<string, () => unknown> = {
      'https://probe.example/404.json': () => { throw DocumentError.notFetched('status 404'); },
      'https://probe.example/403.json': () => { throw DocumentError.notFetched('status 403'); },
      'https://probe.example/500.json': () => { throw DocumentError.notFetched('status 500', true); },
      'https://probe.example/302.json': () => { throw DocumentError.notFetched('status 302'); },
      'https://probe.example/silent.json': () => { throw DocumentError.notFetched('no response: the connection failed or took too long', true); },
      'https://probe.example/broken.json': () => { throw DocumentError.notFetched('the connection broke while the response was read', true); },
      'https://probe.example/crash.json': () => { throw new Error('something inside the fetch broke'); },
    };
    const { answers, logged } = await probe(outcomes);
    assert.equal(new Set(answers.map(a => `${a.pageStatus} ${a.page}`)).size, 1, 'the page is the same for every outcome');
    assert.equal(new Set(answers.map(a => `${a.replyStatus} ${JSON.stringify(a.reply)}`)).size, 1, 'the token endpoint answers the same for every outcome');
    assert.equal(new Set(answers.map(a => a.headers)).size, 1, 'and so are the headers that could tell them apart');
    const [first] = answers;
    assert.equal(first!.pageStatus, 400);
    assert.match(first!.page, /Its document could not be fetched\./);
    assert.equal(first!.replyStatus, 401);
    assert.equal(first!.reply.error, 'invalid_client');
    assert.equal(first!.reply.error_description, 'Its document could not be fetched.');
    assert.doesNotMatch(first!.headers, /\d/, 'no Retry-After: a caller is not told that the address may answer later');
    for (const said of [first!.page, JSON.stringify(first!.reply)]) assert.doesNotMatch(said, /status|40[34]|500|302|response|connection|too long|probe\.example/i);

    // Whoever runs the home can still find out what happened.
    assert.equal(logged.length, Object.keys(outcomes).length);
    assert.ok(logged.some(line => line.includes('https://probe.example/404.json') && line.includes('status 404')));
    assert.ok(logged.some(line => line.includes('https://probe.example/302.json') && line.includes('status 302')));
  });

  test('a document arrived: the failed check is named, and nothing in the document is quoted', async () => {
    const at = (name: string) => `https://probe.example/${name}.json`;
    // Each document carries a value that must never be repeated to anyone.
    const outcomes: Record<string, [() => unknown, RegExp]> = {
      [at('large')]: [() => { throw DocumentError.failedCheck('It is larger than 16384 bytes.'); }, /It is larger than 16384 bytes\./],
      [at('type')]: [() => { throw DocumentError.failedCheck('It is not served with a JSON media type.'); }, /It is not served with a JSON media type\./],
      [at('syntax')]: [() => { throw DocumentError.failedCheck('It is not valid JSON.'); }, /It is not valid JSON\./],
      [at('list')]: [() => ['QUOTED-item'], /It is not a JSON object\./],
      [at('other')]: [() => ({ ...DOCUMENT, client_id: 'https://quoted-elsewhere.example/client.json' }), /Its "client_id" is not the address it was fetched from\./],
      [at('secret')]: [() => ({ ...DOCUMENT, client_id: at('secret'), client_secret: 'QUOTED-not-a-real-secret' }), /It holds a client secret\./],
      [at('name')]: [() => ({ ...DOCUMENT, client_id: at('name'), client_name: 'QUOTED name\nsecond line' }), /It needs a "client_name" of one line and at most 100 characters\./],
      [at('no-redirects')]: [() => ({ ...DOCUMENT, client_id: at('no-redirects'), redirect_uris: [] }), /"redirect_uris" must be a list with at least one address\./],
      [at('redirects')]: [() => ({ ...DOCUMENT, client_id: at('redirects'), redirect_uris: ['ftp://quoted-internal.example/path'] }), /A redirect address must use https, or http with the host localhost/],
      [at('key')]: [() => ({ ...DOCUMENT, client_id: at('key'), token_endpoint_auth_method: 'QUOTED_private_key_jwt' }), /It does not allow the client authentication method "none"/],
      [at('grants')]: [() => ({ ...DOCUMENT, client_id: at('grants'), grant_types: ['QUOTED_grant'] }), /Its "grant_types" does not include "authorization_code"\./],
      [at('responses')]: [() => ({ ...DOCUMENT, client_id: at('responses'), response_types: ['QUOTED_token'] }), /Its "response_types" does not include "code"\./],
    };
    const { answers, logged } = await probe(Object.fromEntries(Object.entries(outcomes).map(([id, [outcome]]) => [id, outcome])));
    for (const answer of answers) {
      const check = outcomes[answer.clientId]![1];
      assert.equal(answer.pageStatus, 400, answer.clientId);
      assert.match(answer.page, /Its document was fetched, but this home cannot use it\./, answer.clientId);
      assert.match(answer.page, check, answer.clientId);
      assert.equal(answer.replyStatus, 401, answer.clientId);
      assert.equal(answer.reply.error, 'invalid_client', answer.clientId);
      assert.match(answer.reply.error_description, check, answer.clientId);
      for (const said of [answer.page, JSON.stringify(answer.reply)]) assert.doesNotMatch(said, /quoted/i, `${answer.clientId}: nothing from the document is repeated`);
    }
    assert.equal(new Set(answers.map(a => a.page)).size, answers.length, 'each check has its own words');
    assert.equal(logged.length, answers.length);
    assert.ok(!logged.some(line => /quoted/i.test(line)), 'nothing from the document is logged either');
  });

  test('the answer does not tell that a name has an address that is not public', async () => {
    const real = await startLocalHome({ start: { fetchClientDocument } });
    try {
      const said = new Set<string>();
      for (const clientId of ['https://127.0.0.1/client.json', 'https://localhost/client.json', 'https://169.254.169.254/latest/meta-data', 'https://no-such-host.invalid/client.json']) {
        const page = await real.fetch(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: HOSTED_REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: MCP })}`);
        assert.equal(page.status, 400, clientId);
        const text = await page.text();
        assert.match(text, /could not be fetched/, clientId);
        said.add(text.replaceAll(new URL(clientId).host, 'HOST').replaceAll(clientId, 'ID').replace(/HOST\/[a-z./-]+/g, 'HOST'));
      }
      assert.equal(said.size, 1, 'a name on the network of the home and a name that is not there get the same page');
    } finally {
      await real.close();
    }
  });
});

describe('how often a client\'s document is fetched', () => {
  test('many requests at once for one client make one fetch, and a failure is not tried again at once', async () => {
    let fetches = 0;
    let release: () => void = () => {};
    const slow = await startLocalHome({
      start: {
        fetchClientDocument: async url => {
          fetches += 1;
          await new Promise<void>(done => (release = done));
          if (url !== DOCUMENT_ID) throw DocumentError.notFetched('status 404');
          return { document: DOCUMENT };
        },
      },
    });
    try {
      const ask = (clientId: string) =>
        slow.fetch(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: HOSTED_REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: MCP })}`);
      const together = [ask(DOCUMENT_ID), ask(DOCUMENT_ID), ask(DOCUMENT_ID)];
      while (fetches === 0) await new Promise(done => setTimeout(done, 5));
      await new Promise(done => setTimeout(done, 30));
      release();
      assert.deepEqual((await Promise.all(together)).map(r => r.status), [200, 200, 200]);
      assert.equal(fetches, 1);

      const missing = 'https://assistant.example/missing.json';
      const first = ask(missing);
      while (fetches === 1) await new Promise(done => setTimeout(done, 5));
      release();
      assert.equal((await first).status, 400);
      assert.equal((await ask(missing)).status, 400);
      assert.equal(fetches, 2, 'the second request for a document that just failed made no fetch');
    } finally {
      await slow.close();
    }
  });
});

describe('the sign-in page', () => {
  test('accepts its form only from itself', async () => {
    const client = await byHand(home);
    const page = await openSignIn(home, client.authorizeUrl());
    const fields = { request: page.request, user: 'ben', decision: 'approve' };
    assert.equal((await submitSignIn(home, fields, { Origin: 'https://attacker.example' })).status, 403);
    assert.equal((await submitSignIn(home, fields, { Origin: 'null' })).status, 403);
    const unknownUser = await submitSignIn(home, { ...fields, user: 'nobody' });
    assert.equal(unknownUser.next, null);
    assert.match(unknownUser.html, /Choose who you are/);
    assert.ok((await submitSignIn(home, fields)).next);
  });

  test('cannot be framed, runs no script, and posts only to this home', async () => {
    const client = await byHand(home);
    const response = await home.fetch(String(client.authorizeUrl()), { redirect: 'manual' });
    const policy = response.headers.get('content-security-policy') ?? '';
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /form-action 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await response.text(), /<script/);
  });

  test('can ask for the user\'s own token, which the assistant never sees', async () => {
    const strict = await startLocalHome({ configure: raw => { raw.oauth.sign_in = 'token'; raw.dev_auth.bearer_tokens = false; } });
    try {
      // The token is no longer a way in by itself.
      assert.equal((await mcpWith(strict, strict.tokenOf('ben'))).status, 401);

      const client = await byHand(strict);
      const page = await openSignIn(strict, client.authorizeUrl());
      assert.match(page.html, /<input type="password" name="token"/);
      const fields = { request: page.request, user: 'ben', decision: 'approve' };
      for (const token of ['', 'pa-example-token-guess-wrong', strict.tokenOf('asha')]) {
        const refused = await submitSignIn(strict, { ...fields, token });
        assert.equal(refused.next, null);
        assert.match(refused.html, /not the token of the user you chose/);
      }
      const sent = await submitSignIn(strict, { ...fields, token: strict.tokenOf('ben') });
      const issued = await client.redeem(sent.next!.searchParams.get('code')!);
      assert.equal(issued.status, 200);
      assert.equal((await mcpWith(strict, issued.body.access_token)).status, 200);
    } finally {
      await strict.close();
    }
  });
});

describe('switching sign-in on and off', () => {
  test('with OAuth off, the home serves none of it and the development tokens still work', async () => {
    const plain = await startLocalHome({ configure: raw => { delete raw.oauth; } });
    try {
      for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/oauth/authorize']) {
        assert.equal((await plain.fetch(`${PUBLIC_URL}${path}`)).status, 404, path);
      }
      const refused = await toolWith(plain, null, 'artifact_list');
      assert.equal(refused.status, 401);
      assert.doesNotMatch(refused.headers.get('www-authenticate') ?? '', /resource_metadata/);
      // A home with only development tokens has nothing to point at. For this reason it does not conform, and is for development.
      assert.match(refused.headers.get('www-authenticate') ?? '', /^Bearer scope="artifact\.read", realm=/);
      const wrong = await toolWith(plain, 'pa-example-token-nobody-at-all', 'artifact_list');
      assert.equal(wrong.status, 401);
      assert.match(wrong.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
      assert.equal(plain.running.oauth, null);
      assert.equal((await mcpWith(plain, plain.tokenOf('asha'))).status, 200);
    } finally {
      await plain.close();
    }
  });

  test('the configuration refuses a sign-in page without proof on a home others can reach', () => {
    const raw = (changes: (c: any) => void) => {
      const c: any = {
        name: 'Test', listen: { host: '127.0.0.1', port: 1, content_port: 2 }, public_url: 'https://artifacts.example.com', content_url: 'https://files.example.com',
        data_dir: './data', dev_auth: { tokens: [{ token: randomBytes(24).toString('hex'), user: 'asha', name: 'Asha R.', role: 'owner' }] }, oauth: { enabled: true },
      };
      changes(c);
      return c;
    };
    assert.equal(checkConfig(raw(() => {}), '/tmp').oauth.sign_in, 'token');
    assert.throws(() => checkConfig(raw(c => { c.oauth.sign_in = 'pick'; }), '/tmp'), /lets whoever opens the sign-in page choose any user/);
    assert.throws(() => checkConfig(raw(c => { c.oauth.enabled = false; c.dev_auth.bearer_tokens = false; }), '/tmp'), /nobody could sign in/);
    assert.equal(checkConfig(raw(c => { delete c.oauth; }), '/tmp').oauth.enabled, false);
    assert.equal(checkConfig(raw(c => { c.public_url = 'http://localhost:8787'; c.content_url = 'http://localhost:8788'; }), '/tmp').oauth.sign_in, 'pick');
  });
});

describe('fetching a client\'s metadata document', () => {
  test('recognises a client identifier that is a document address', () => {
    for (const id of ['https://assistant.example/client.json', 'https://assistant.example:8443/oauth/client', 'https://assistant.example/a?b=c']) assert.equal(isDocumentClientId(id), true, id);
    for (const id of [
      'https://assistant.example', 'https://assistant.example/', 'http://assistant.example/client.json', 'https://assistant.example/a/../client.json',
      'https://assistant.example/./client.json', 'https://assistant.example/client.json#x', 'https://user@assistant.example/client.json', 'client-0123',
      'https://assistant.example/a/%2e%2e/client.json', 'https://assistant.example/a\\..\\client.json', 'https://assistant.example./client.json',
      'https://assistant.example:443/client.json', 'https://ASSISTANT.example/client.json',
    ]) assert.equal(isDocumentClientId(id), false, id);
  });

  test('the real fetch refuses an address on this computer before it connects', async () => {
    for (const url of ['https://127.0.0.1/client.json', 'https://[::1]/client.json', 'https://localhost/client.json', 'https://169.254.169.254/latest/meta-data']) {
      await assert.rejects(fetchClientDocument(url), (error: unknown) => error instanceof DocumentError && error.message === 'Its document could not be fetched.' && !error.transient, url);
    }
  });

  test('the real fetch connects to the address that it examined, asks for no content coding and refuses one', async () => {
    const URL_OF = 'https://assistant.example/client.json';
    const sent: { headers: Record<string, string>; pinned: unknown }[] = [];
    const get = (response: () => Response, address = '93.184.216.34') =>
      fetchClientDocument(URL_OF, {
        lookup: async () => [{ address, family: 4 }],
        fetch: async (_url, init, pinned) => (sent.push({ headers: init.headers, pinned }), response()),
      });
    const json = (headers: Record<string, string> = {}, body = '{"client_id":"x"}') => () => new Response(body, { headers: { 'Content-Type': 'application/json', ...headers } });

    assert.deepEqual(await get(json({ 'Cache-Control': 'max-age=60' })), { document: { client_id: 'x' }, maxAgeSeconds: 60 });
    assert.equal(sent[0]!.headers['Accept-Encoding'], 'identity');
    assert.deepEqual(sent[0]!.pinned, [{ address: '93.184.216.34', family: 4 }]);

    const refusal = async (response: () => Response, address?: string) => {
      const error = await get(response, address).then(() => null, (e: unknown) => e);
      assert.ok(error instanceof DocumentError);
      return error.message;
    };
    assert.match(await refusal(json({ 'Content-Encoding': 'gzip' })), /could not be fetched/);
    assert.match(await refusal(() => new Response('', { status: 404 })), /could not be fetched/);
    assert.match(await refusal(json({ 'Content-Type': 'text/html' })), /not served with a JSON media type/);
    assert.match(await refusal(json({}, 'x'.repeat(17 * 1024))), /larger than 16384 bytes/);
    assert.match(await refusal(json({}, '{')), /not valid JSON/);
    const before = sent.length;
    assert.equal(await refusal(json(), '10.0.0.7'), await refusal(() => new Response('', { status: 404 })));
    assert.equal(sent.length, before + 1, 'no request goes to an address that is not public');
  });
});

describe('scopes', () => {
  const editOf = (id: string, base: string) => ({ id, base_version: base, message: 'Try', changes: [{ op: 'write', path: 'note.txt', content: 'x' }] });
  const currentVersion = async (): Promise<string> => (await call(asha, 'artifact_describe', { id: reportId })).data.version;

  test('each tool has one scope: artifact.read if it changes no data, artifact.write if it does', () => {
    for (const { tool } of TOOLS) {
      const scope = TOOL_SCOPES[tool.name];
      assert.ok(scope, `${tool.name} has no entry in TOOL_SCOPES`);
      assert.equal(scope, tool.annotations?.readOnlyHint === true ? SCOPE_READ : SCOPE_WRITE, tool.name);
    }
    // The table of the specification ("Access", Scopes), the tools a later change adds included.
    for (const name of ['describe', 'read', 'history', 'export', 'list', 'render']) assert.equal(TOOL_SCOPES[`artifact_${name}`], 'artifact.read', name);
    for (const name of ['edit', 'create', 'import', 'upload']) assert.equal(TOOL_SCOPES[`artifact_${name}`], 'artifact.write', name);
    assert.deepEqual(SCOPES, ['artifact.read', 'artifact.write']);
  });

  test('a sign-in that asks for artifact.read gets a token that reads, and its edit gets 403 with insufficient_scope, on both revisions', async () => {
    const client = await byHand(home);
    const issued = await client.redeem(await client.code('ben', { scope: 'artifact.read' }));
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    assert.equal(issued.body.scope, 'artifact.read', 'the token response says what was granted');
    const bearer = `Bearer ${issued.body.access_token}`;
    for (const revision of REVISIONS) {
      const read = await wireCall(home, revision, bearer, 'artifact_read', { id: reportId });
      assert.equal(read.status, 200, revision);
      assert.equal(read.message.result.structuredContent.access.role, 'editor', 'the role is Ben\'s: a scope gives a client less, never more');

      const before = await currentVersion();
      const edit = await wireCall(home, revision, bearer, 'artifact_edit', editOf(reportId, before));
      assert.equal(edit.status, 403, revision);
      const challenge = edit.headers.get('www-authenticate') ?? '';
      assert.match(challenge, /^Bearer error="insufficient_scope"/);
      assert.match(challenge, /scope="artifact\.read artifact\.write"/, 'the scope of the tool, with the scope the token has');
      assert.match(challenge, /resource_metadata="https:\/\/home\.localhost\/\.well-known\/oauth-protected-resource\/mcp"/);
      assert.equal(edit.message.error, 'insufficient_scope');
      assert.equal(await currentVersion(), before, 'the tool did not run');

      // The tool does not run, so the answer says nothing about any artifact.
      const nowhere = await wireCall(home, revision, bearer, 'artifact_edit', editOf(`${PUBLIC_URL}/a/nosuchartifact00`, 'v1'));
      assert.equal(nowhere.status, 403);
      assert.equal(nowhere.text, edit.text);
      assert.equal(nowhere.headers.get('www-authenticate'), challenge);
      for (const tool of ['artifact_create', 'artifact_import']) assert.equal((await wireCall(home, revision, bearer, tool, {})).status, 403, tool);
      for (const tool of ['artifact_describe', 'artifact_history', 'artifact_export', 'artifact_list']) {
        assert.equal((await wireCall(home, revision, bearer, tool, { id: reportId })).status, 200, tool);
      }
    }
  });

  test('a token with artifact.write alone makes an artifact and cannot read one', async () => {
    const token = home.running.oauth!.issueAccessToken({ user: 'asha', clientId: 'writer', resource: MCP, scopes: [SCOPE_WRITE] });
    for (const revision of REVISIONS) {
      const made = await wireCall(home, revision, `Bearer ${token}`, 'artifact_create', { title: 'Written blind', kind: 'page', files: [{ path: 'index.html', content: PAGE }] });
      assert.equal(made.status, 200, made.text);
      assert.equal(made.message.result.isError, undefined, made.text);
      const read = await wireCall(home, revision, `Bearer ${token}`, 'artifact_read', { id: made.message.result.structuredContent.id });
      assert.equal(read.status, 403);
      assert.match(read.headers.get('www-authenticate') ?? '', /error="insufficient_scope".*scope="artifact\.read artifact\.write"/, 'also the scope that the token has, so that the new one can do both');
    }
  });

  test('a missing scope is found before anything else in the call is looked at', async () => {
    const reader = `Bearer ${home.running.oauth!.issueAccessToken({ user: 'ben', clientId: 'reader', resource: MCP, scopes: ['artifact.read'] })}`;
    const refused = (answer: { status: number; headers: Headers; message: any }, label: string) => {
      assert.equal(answer.status, 403, label);
      assert.match(answer.headers.get('www-authenticate') ?? '', /error="insufficient_scope".*scope="artifact\.read artifact\.write"/, label);
    };
    for (const revision of REVISIONS) {
      for (const given of ['text', ['a'], null, 7]) {
        refused(await wireCall(home, revision, reader, 'artifact_edit', {}, { params: { name: 'artifact_edit', arguments: given } }), `${revision} ${JSON.stringify(given)}`);
      }
      refused(await wireCall(home, revision, reader, 'artifact_edit', { id: reportId, changes: [{ op: 'write', path: 'x', content: 'x'.repeat(1_200_000) }] }), `${revision} large`);
    }
    refused(await wireCall(home, MCP_BASELINE, reader, 'artifact_edit', {}, { capabilities: { extensions: { [ARTIFACT_EXTENSION]: { version: '0.9' } } } }), 'a version that the home does not serve');
    // A tool that the home does not have is an error of the protocol, and not a matter of scopes.
    assert.notEqual((await wireCall(home, MCP_BASELINE, reader, 'artifact_none')).status, 403);
  });

  test('a request that names no scope is given both, and scopes the home does not know are left out', async () => {
    assert.deepEqual(requestedScopes(null), ['artifact.read', 'artifact.write']);
    assert.deepEqual(requestedScopes(''), ['artifact.read', 'artifact.write']);
    assert.deepEqual(requestedScopes('artifact.write artifact.read artifact.read'), ['artifact.read', 'artifact.write']);
    assert.deepEqual(requestedScopes('openid artifact.write'), ['artifact.write']);
    assert.equal(requestedScopes('openid profile'), null);

    const client = await byHand(home);
    assert.equal((await client.redeem(await client.code('ben'))).body.scope, 'artifact.read artifact.write');
    assert.equal((await client.redeem(await client.code('ben', { scope: 'offline_access artifact.write' }))).body.scope, 'artifact.write');
    // A request for scopes of which the home knows none is refused, and the browser is not sent on.
    const refused = await home.fetch(String(client.authorizeUrl({ scope: 'openid profile' })), { redirect: 'manual' });
    assert.equal(refused.status, 400);
    assert.equal(refused.headers.get('location'), null);
    assert.match(await refused.text(), /invalid_scope/);
  });

  test('a refresh keeps the scopes, can ask for fewer and cannot ask for more', async () => {
    const client = await byHand(home);
    const first = await client.redeem(await client.code('ben', { scope: 'artifact.read' }));
    const same = await client.token({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token });
    assert.equal(same.status, 200, JSON.stringify(same.body));
    assert.equal(same.body.scope, 'artifact.read');
    const more = await client.token({ grant_type: 'refresh_token', refresh_token: same.body.refresh_token, scope: 'artifact.read artifact.write' });
    assert.equal(more.status, 400);
    assert.equal(more.body.error, 'invalid_scope');
    // The refused request did not spend the refresh token.
    assert.equal((await client.token({ grant_type: 'refresh_token', refresh_token: same.body.refresh_token })).status, 200);

    const both = await client.redeem(await client.code('ben'));
    const fewer = await client.token({ grant_type: 'refresh_token', refresh_token: both.body.refresh_token, scope: 'artifact.read' });
    assert.equal(fewer.body.scope, 'artifact.read');
    assert.equal((await toolWith(home, fewer.body.access_token, 'artifact_edit', editOf(reportId, 'v1'))).status, 403);
    // The sign-in itself still holds both: the next refresh that names none gets them back.
    assert.equal((await client.token({ grant_type: 'refresh_token', refresh_token: fewer.body.refresh_token })).body.scope, 'artifact.read artifact.write');
  });

  test('a real MCP client that signed in to read asks the person again when its first edit is refused, and then edits', async () => {
    const session = new Session({ name: 'Desk Assistant', redirect: LOCAL_REDIRECT });
    const first = await startSignIn(home, session, MCP, 'artifact_read');
    assert.equal(session.sentTo!.searchParams.get('scope'), 'artifact.read', 'the 401 for a read named artifact.read alone');
    let page = await openSignIn(home, session.sentTo!);
    let sent = await submitSignIn(home, { request: page.request, user: 'ben', decision: 'approve' });
    await first.finishAuth(sent.next!.searchParams);
    assert.equal(session.saved!.scope, 'artifact.read');

    const transport = new StreamableHTTPClientTransport(new URL(MCP), { fetch: home.fetch, authProvider: session });
    const ben = sdkClient();
    await ben.connect(transport);
    const read = await call(ben, 'artifact_read', { id: reportId });
    assert.equal(read.ok, true, read.text);

    // The edit gets 403. The client sends the browser back for both scopes.
    session.sentTo = undefined;
    const edit = { id: reportId, base_version: read.data.version, message: 'Add a note', changes: [{ op: 'write', path: 'note.txt', content: 'x' }] };
    await assert.rejects(call(ben, 'artifact_edit', edit), UnauthorizedError);
    assert.ok(session.sentTo, 'the 403 made the client ask for more');
    assert.equal(new Set((session.sentTo as URL).searchParams.get('scope')!.split(' ')).size, 2);
    assert.match((session.sentTo as URL).searchParams.get('scope')!, /artifact\.write/);
    page = await openSignIn(home, session.sentTo);
    sent = await submitSignIn(home, { request: page.request, user: 'ben', decision: 'approve' });
    await transport.finishAuth(sent.next!.searchParams);
    assert.equal(session.saved!.scope, 'artifact.read artifact.write');
    const done = await call(ben, 'artifact_edit', edit);
    assert.equal(done.ok, true, done.text);
    await ben.close();
  });

  test('a development token can name fewer scopes, with and without OAuth', async () => {
    for (const oauth of [true, false]) {
      const limited = await startLocalHome({
        configure: raw => {
          raw.dev_auth.tokens.find((t: { user: string }) => t.user === 'ben').scopes = ['artifact.read'];
          if (!oauth) delete raw.oauth;
        },
      });
      try {
        const owner = await limited.connect('asha');
        const made = await call(owner, 'artifact_create', { title: 'Plan', kind: 'page', files: [{ path: 'index.html', content: PAGE }] });
        assert.equal(made.ok, true, made.text);
        for (const revision of REVISIONS) {
          assert.equal((await wireCall(limited, revision, 'ben', 'artifact_read', { id: made.data.id })).status, 200);
          const edit = await wireCall(limited, revision, 'ben', 'artifact_edit', editOf(made.data.id, 'v1'));
          assert.equal(edit.status, 403);
          const challenge = edit.headers.get('www-authenticate') ?? '';
          assert.match(challenge, /^Bearer error="insufficient_scope"/);
          assert.match(challenge, /scope="artifact\.read artifact\.write"/);
          assert.equal(/resource_metadata=/.test(challenge), oauth, 'with OAuth off there is no metadata to point at');
          // The other development tokens have both scopes.
          assert.equal((await wireCall(limited, revision, 'mei', 'artifact_edit', editOf(made.data.id, 'v1'))).status, 200);
        }
        // The SDK client, which holds a fixed token and cannot ask for more, reports the refusal.
        const ben = await limited.connect('ben');
        await assert.rejects(call(ben, 'artifact_edit', editOf(made.data.id, 'v1')), /insufficient|scope|403/i);
      } finally {
        await limited.close();
      }
    }
  });

  test('the configuration refuses a token entry whose scopes are not a list of known scopes', () => {
    const raw = (scopes: unknown) => {
      const c = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
      c.dev_auth.tokens[0].scopes = scopes;
      return c;
    };
    assert.deepEqual(checkConfig(raw(['artifact.write', 'artifact.read']), '/tmp').dev_auth.tokens[0]!.scopes, ['artifact.read', 'artifact.write']);
    assert.deepEqual(checkConfig(raw(['artifact.read']), '/tmp').dev_auth.tokens[0]!.scopes, ['artifact.read']);
    assert.deepEqual(checkConfig(raw(undefined), '/tmp').dev_auth.tokens[0]!.scopes, ['artifact.read', 'artifact.write']);
    for (const bad of [[], ['artifact.admin'], ['artifact.read', 'artifacts'], 'artifact.read', [7]]) {
      assert.throws(() => checkConfig(raw(bad), '/tmp'), /scopes must be a list/, JSON.stringify(bad));
    }
  });
});

describe('a client that the home did not see before', () => {
  const askFor = (at: LocalHome, clientId: string) =>
    at.fetch(`${PUBLIC_URL}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: HOSTED_REDIRECT, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: MCP })}`, { redirect: 'manual' });

  test('is never refused for that alone, however many new clients come', async () => {
    let fetches = 0;
    const busy = await startLocalHome({
      configure: raw => { raw.rate_limit_per_minute = 100_000; },
      start: { fetchClientDocument: async url => (fetches += 1, { document: { ...DOCUMENT, client_id: url } }) },
    });
    try {
      // More new clients than the home keeps documents for. Each one gets the sign-in page.
      for (let i = 0; i < 260; i += 1) assert.equal((await askFor(busy, `https://client-${i}.example/client.json`)).status, 200, `client ${i}`);
      assert.equal(fetches, 260);
      // The first one was forgotten to make room. It is fetched again, not refused.
      assert.equal((await askFor(busy, 'https://client-0.example/client.json')).status, 200);
      assert.equal(fetches, 261);
      // And a new client goes all the way to a token.
      const client = await byHand(busy, HOSTED_REDIRECT, 'https://never-seen.example/client.json');
      const issued = await client.redeem(await client.code('mei'));
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      assert.equal((await mcpWith(busy, issued.body.access_token)).status, 200);
    } finally {
      await busy.close();
    }
  });

  test('a client the home will not serve is refused with invalid_client', async () => {
    const tokenFor = async (clientId: string) => {
      const response = await home.fetch(`${PUBLIC_URL}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code: 'x', code_verifier: 'x'.repeat(43), redirect_uri: HOSTED_REDIRECT, resource: MCP }),
      });
      return { status: response.status, body: await response.json() };
    };
    for (const clientId of [
      `${PUBLIC_URL}/a/abcdefgh12`, // an address of this home: a rule of the home
      'https://assistant.example/with-secret.json', // a document the home cannot use
      'client-nobody', // not registered, and not the address of a document
    ]) {
      const reply = await tokenFor(clientId);
      assert.equal(reply.status, 401, clientId);
      assert.equal(reply.body.error, 'invalid_client', clientId);
      const page = await askFor(home, clientId);
      assert.equal(page.status, 400, clientId);
      assert.equal(page.headers.get('location'), null);
      assert.match(await page.text(), /\(invalid_client\)/, clientId);
    }
  });
});

describe('clients that the operator registers in advance', () => {
  const CONFORMANCE_ID = 'https://portableartifact.org/conformance/client.json';
  const example = () => JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));

  test('config.example.json registers the conformance client, with the document the project publishes at that address', () => {
    // The project publishes the document from this file of the site.
    const published = JSON.parse(readFileSync(new URL('../../docs/conformance/client.json', import.meta.url), 'utf8'));
    assert.deepEqual(example().oauth.clients, { [CONFORMANCE_ID]: published });
    assert.equal(published.application_type, 'native');
    assert.equal(isDocumentClientId(CONFORMANCE_ID), true);
  });

  test('the conformance client signs a person in at a loopback address on any port, and the home fetches nothing', async () => {
    const before = documentFetches;
    for (const redirect of ['http://127.0.0.1:49200/callback', 'http://[::1]:8123/callback', 'http://127.0.0.1/callback']) {
      const client = await byHand(home, redirect, CONFORMANCE_ID);
      const page = await openSignIn(home, client.authorizeUrl({ scope: 'artifact.read artifact.write' }));
      assert.equal(page.status, 200, `${redirect}: ${page.html}`);
      assert.match(page.html, /<b>Portable Artifact conformance client<\/b>/);
      assert.match(page.html, /That is this computer/);
      const sent = await submitSignIn(home, { request: page.request, user: 'mei', decision: 'approve' });
      assert.equal(sent.next!.origin + sent.next!.pathname, redirect);
      const issued = await client.redeem(sent.next!.searchParams.get('code')!);
      assert.equal(issued.status, 200, JSON.stringify(issued.body));
      assert.equal(issued.body.scope, 'artifact.read artifact.write');
      assert.ok(issued.body.refresh_token, 'the document asks for refresh_token');
      const read = await toolWith(home, issued.body.access_token, 'artifact_describe', { id: reportId });
      assert.equal(read.status, 200);
    }
    assert.equal(documentFetches, before, 'a client registered in advance is never fetched');

    // Nothing else about the address can change: not the path, the scheme or the name of the host.
    const client = await byHand(home, 'http://127.0.0.1:49200/callback', CONFORMANCE_ID);
    for (const redirect of ['http://127.0.0.1:49200/other', 'http://localhost:49200/callback', 'http://localhost/callback', 'http://client.localhost:49200/callback', 'https://127.0.0.1:49200/callback', 'https://portableartifact.org/callback']) {
      assert.equal((await openSignIn(home, client.authorizeUrl({ redirect_uri: redirect }))).status, 400, redirect);
    }
  });

  test('the configuration refuses an entry that is not a document the home can use', () => {
    const withClient = (clientId: string, document: unknown) => {
      const c = example();
      c.oauth.clients = { [clientId]: document };
      return c;
    };
    const good = example().oauth.clients[CONFORMANCE_ID];
    assert.deepEqual(Object.keys(checkConfig(example(), '/tmp').oauth.clients), [CONFORMANCE_ID]);
    assert.deepEqual(checkConfig((c => (delete c.oauth.clients, c))(example()), '/tmp').oauth.clients, {});
    for (const [clientId, document, why] of [
      ['conformance', good, /the key must be the client identifier/],
      ['http://portableartifact.org/conformance/client.json', good, /the key must be the client identifier/],
      ['https://other.example/client.json', good, /Its "client_id" is not the key it is listed under/],
      [CONFORMANCE_ID, { ...good, client_secret: 'not-a-real-secret' }, /It holds a client secret/],
      [CONFORMANCE_ID, { ...good, redirect_uris: ['http://assistant.example/callback'] }, /A redirect address must use https/],
      [CONFORMANCE_ID, { ...good, token_endpoint_auth_method: 'private_key_jwt' }, /authentication method "none"/],
      [CONFORMANCE_ID, [good], /It is not a JSON object/],
      ['http://localhost:8787/client.json', { ...good, client_id: 'http://localhost:8787/client.json' }, /the key must be the client identifier/],
    ] as const) {
      assert.throws(() => checkConfig(withClient(clientId, document), '/tmp'), why, clientId);
    }
    const own = example();
    own.public_url = 'https://home.localhost';
    own.content_url = 'https://files.localhost';
    own.oauth.clients = { 'https://home.localhost/client.json': { ...good, client_id: 'https://home.localhost/client.json' } };
    assert.throws(() => checkConfig(own, '/tmp'), /may not be an address of this home/);
    assert.throws(() => checkConfig({ ...example(), oauth: { enabled: true, clients: [] } }, '/tmp'), /"oauth.clients" must be an object/);
  });
});
