// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Self tests of lib/oauth.mjs against the fake MCP server and the fake authorization server in selftest/support.
// No network, no home.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { describe, test } from 'node:test';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';

import { McpClient } from '../lib/mcp.mjs';
import {
  ARTIFACT_SCOPES,
  CONFORMANCE_CLIENT_ID,
  CONFORMANCE_REDIRECT_PORT,
  TokenSet,
  authorizationServerMetadataUrls,
  buildAuthorizationRequest,
  checkAddress,
  checkAuthorizationResponse,
  completeAuthorization,
  createPkce,
  exchangeCode,
  fetchAuthorizationServerMetadata,
  fetchDocument,
  fetchProtectedResourceMetadata,
  loadSignInDriver,
  pkceChallenge,
  protectedResourceMetadataUrls,
  readChallenge,
  refreshTokens,
  selectScope,
  signIn,
  startLoopbackListener,
} from '../lib/oauth.mjs';
import { browserDriver, startFakeAuthServer } from './support/fake-auth-server.mjs';
import { startFakeMcpServer } from './support/fake-mcp-server.mjs';

async function setup({ mcp = {}, auth = {} } = {}) {
  const as = await startFakeAuthServer(auth);
  const rs = await startFakeMcpServer({ sse: 'never', protect: true, tokens: as.accessTokens, authorizationServers: [as.issuer], ...mcp });
  return {
    as,
    rs,
    async close() {
      await rs.close();
      await as.close();
    },
  };
}

function countingDriver() {
  const driver = async (input) => {
    driver.calls.push(input);
    return browserDriver(input);
  };
  driver.calls = [];
  return driver;
}

/** Each request that carried a credential to a place where none must go. */
function credentialLeaks(requests) {
  return requests.filter((request) => request.headers.authorization !== undefined || request.headers.cookie !== undefined);
}

describe('addresses and PKCE', () => {
  test('the well-known addresses of protected resource metadata, in the order MCP gives', () => {
    assert.deepEqual(protectedResourceMetadataUrls('https://home.example/public/mcp'), [
      { url: 'https://home.example/.well-known/oauth-protected-resource/public/mcp', source: 'well-known-path' },
      { url: 'https://home.example/.well-known/oauth-protected-resource', source: 'well-known-root' },
    ]);
    assert.deepEqual(protectedResourceMetadataUrls('https://home.example'), [
      { url: 'https://home.example/.well-known/oauth-protected-resource', source: 'well-known-root' },
    ]);
  });

  test('the well-known addresses of authorization server metadata, in the order MCP gives', () => {
    assert.deepEqual(
      authorizationServerMetadataUrls('https://auth.example.com/tenant1').map((item) => item.url),
      [
        'https://auth.example.com/.well-known/oauth-authorization-server/tenant1',
        'https://auth.example.com/.well-known/openid-configuration/tenant1',
        'https://auth.example.com/tenant1/.well-known/openid-configuration',
      ],
    );
    assert.deepEqual(
      authorizationServerMetadataUrls('https://auth.example.com').map((item) => item.url),
      ['https://auth.example.com/.well-known/oauth-authorization-server', 'https://auth.example.com/.well-known/openid-configuration'],
    );
  });

  test('the S256 challenge agrees with the example of RFC 7636', () => {
    assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    const a = createPkce();
    const b = createPkce();
    assert.match(a.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(a.challenge, pkceChallenge(a.verifier));
    assert.equal(a.method, 'S256');
    assert.notEqual(a.verifier, b.verifier);
  });

  test('checkAddress accepts https, and http only when that is permitted', () => {
    assert.equal(checkAddress('https://home.example/x').problem, null);
    assert.match(checkAddress('http://home.example/x').problem, /not an https address/);
    assert.equal(checkAddress('http://127.0.0.1:1/x', { allowHttp: true }).problem, null);
    assert.match(checkAddress('file:///etc/passwd', { allowHttp: true }).problem, /not an https address/);
    assert.match(checkAddress('https://user:pw@home.example/').problem, /user name/);
    assert.match(checkAddress('nonsense').problem, /not an absolute address/);
    assert.match(checkAddress(42).problem, /not a string/);
  });

  test('the scope comes from the challenge, then from scopes_supported, then there is none', () => {
    assert.deepEqual(selectScope({ challengeScope: 'artifact.read', scopesSupported: ['artifact.read', 'artifact.write'] }), { scope: 'artifact.read', source: 'challenge' });
    assert.deepEqual(selectScope({ scopesSupported: ['artifact.read', 'artifact.write'] }), { scope: 'artifact.read artifact.write', source: 'scopes_supported' });
    assert.deepEqual(selectScope({}), { scope: null, source: 'none' });
    assert.deepEqual(selectScope({ scope: 'x', challengeScope: 'y' }), { scope: 'x', source: 'option' });
  });

  test('the authorization request has each parameter, and keeps a query that the endpoint has', () => {
    const request = buildAuthorizationRequest({
      authorizationEndpoint: 'https://auth.example/authorize?tenant=1',
      redirectUri: 'http://127.0.0.1:4000/callback',
      resource: 'https://home.example/mcp',
      scope: 'artifact.read',
    });
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, 'https://auth.example/authorize');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      tenant: '1',
      response_type: 'code',
      client_id: CONFORMANCE_CLIENT_ID,
      redirect_uri: 'http://127.0.0.1:4000/callback',
      code_challenge: pkceChallenge(request.verifier),
      code_challenge_method: 'S256',
      state: request.state,
      resource: 'https://home.example/mcp',
      scope: 'artifact.read',
    });
    assert.ok(request.state.length >= 22);
    const bare = buildAuthorizationRequest({ authorizationEndpoint: 'https://auth.example/authorize', redirectUri: 'http://127.0.0.1:1/callback', resource: 'https://home.example/mcp' });
    assert.equal(Object.hasOwn(bare.params, 'scope'), false);
    assert.notEqual(bare.state, request.state);
  });
});

describe('a full sign-in', () => {
  for (const revision of ['baseline', 'legacy']) {
    test(`with a driver function, ${revision} revision`, async () => {
      const { as, rs, close } = await setup();
      try {
        const driver = countingDriver();
        const result = await signIn({ endpoint: rs.endpoint, revision, driver, user: 'a' });
        assert.deepEqual(result.problems, []);
        assert.equal(result.ok, true);
        assert.equal(result.failedStep, null);
        assert.equal(driver.calls.length, 1);
        assert.equal(driver.calls[0].user, 'a');

        // Step 1: the challenge.
        const { challenge, resourceMetadata, authorizationServer, authorizationRequest, callback, authorizationResponse, token } = result.steps;
        assert.equal(challenge.ok, true);
        assert.equal(challenge.status, 401);
        assert.equal(challenge.tool, 'artifact_describe');
        assert.equal(challenge.resourceMetadata, `${rs.origin}/.well-known/oauth-protected-resource/mcp`);
        assert.equal(challenge.scope, 'artifact.read artifact.write');
        const probe = rs.mcpRequests().find((request) => request.body.method === 'tools/call');
        assert.equal(probe.headers.authorization, undefined);
        assert.equal(probe.body.params.name, 'artifact_describe');
        assert.equal(probe.body.params.arguments.id, `${rs.origin}/conformance-sign-in-probe`);

        // Step 2: protected resource metadata.
        assert.equal(resourceMetadata.ok, true);
        assert.equal(resourceMetadata.source, 'challenge');
        assert.equal(resourceMetadata.document.resource, rs.endpoint);
        assert.deepEqual(resourceMetadata.authorizationServers, [as.issuer]);
        assert.deepEqual(resourceMetadata.scopesSupported, ['artifact.read', 'artifact.write']);
        assert.equal(resourceMetadata.attempts.length, 1);

        // Step 3: authorization server metadata.
        assert.equal(authorizationServer.ok, true);
        assert.equal(authorizationServer.source, 'oauth');
        assert.equal(authorizationServer.url, `${as.origin}/.well-known/oauth-authorization-server`);
        assert.deepEqual(authorizationServer.checks, {
          issuerMatches: true,
          authorizationEndpoint: true,
          tokenEndpoint: true,
          s256: true,
          clientIdMetadataDocument: true,
          responseTypeCode: true,
          issParameterSupported: true,
        });
        assert.equal(result.issuer, as.issuer);

        // Step 4: the authorization request, as the server saw it.
        const seen = as.requests.find((request) => request.path === '/authorize').query;
        assert.deepEqual(seen, authorizationRequest.params);
        assert.equal(seen.response_type, 'code');
        assert.equal(seen.client_id, CONFORMANCE_CLIENT_ID);
        assert.match(seen.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        assert.equal(seen.redirect_uri, result.redirectUri);
        assert.equal(seen.code_challenge_method, 'S256');
        assert.match(seen.code_challenge, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(seen.resource, rs.endpoint);
        assert.equal(seen.scope, 'artifact.read artifact.write');
        assert.equal(authorizationRequest.scopeSource, 'challenge');
        assert.equal(Object.hasOwn(authorizationRequest, 'verifier'), false);

        // Steps 5 and 6: the redirect and its checks.
        assert.equal(callback.via, 'listener');
        assert.equal(callback.params.code, '(present)');
        assert.equal(callback.params.state, seen.state);
        assert.equal(callback.params.iss, as.issuer);
        assert.equal(authorizationResponse.stateMatches, true);
        assert.equal(authorizationResponse.issMatches, true);
        assert.equal(authorizationResponse.issRequired, true);

        // Step 7: the token request, as the server saw it.
        const tokenRequest = as.requests.find((request) => request.path === '/token');
        const form = Object.fromEntries(new URLSearchParams(tokenRequest.body));
        assert.equal(tokenRequest.headers['content-type'], 'application/x-www-form-urlencoded');
        assert.deepEqual(Object.keys(form).sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri', 'resource']);
        assert.equal(form.grant_type, 'authorization_code');
        assert.equal(form.client_id, CONFORMANCE_CLIENT_ID);
        assert.equal(form.redirect_uri, seen.redirect_uri);
        assert.equal(form.resource, rs.endpoint);
        assert.equal(pkceChallenge(form.code_verifier), seen.code_challenge);
        assert.equal(token.ok, true);
        assert.equal(token.status, 200);
        assert.equal(token.tokenType, 'Bearer');
        assert.equal(token.expiresIn, 3600);
        assert.equal(token.cacheControl, 'no-store');
        assert.equal(token.hasAccessToken, true);
        assert.equal(token.hasRefreshToken, true);
        assert.equal(token.sent.code, '(present)');
        assert.equal(token.sent.code_verifier, '(present)');
        assert.equal(token.sent.resource, rs.endpoint);
        assert.equal(token.body.access_token, '(present)');
        assert.equal(token.body.refresh_token, '(present)');
        assert.deepEqual(as.problems, []);

        // The tokens are there, and they are not in anything that can be printed.
        assert.ok(result.tokens instanceof TokenSet);
        assert.ok(as.accessTokens.has(result.tokens.accessToken));
        const printed = JSON.stringify(result) + inspect(result, { depth: 10 });
        assert.ok(!printed.includes(result.tokens.accessToken));
        assert.ok(!printed.includes(result.tokens.refreshToken));
        assert.ok(!printed.includes(form.code));
        assert.ok(!printed.includes(form.code_verifier));

        // No credential went to an address that the home gave; the authorization server saw none.
        assert.deepEqual(credentialLeaks(as.requests), []);
        assert.deepEqual(credentialLeaks(rs.requests), []);

        // The token works at the endpoint it is for.
        const client = new McpClient({ endpoint: rs.endpoint, revision, token: result.tokens.accessToken });
        const called = await client.callTool('echo', {});
        assert.equal(called.http.status, 200);
        assert.equal(called.structured.authorized, true);
      } finally {
        await close();
      }
    });
  }

  test('refresh gives a new access token; the old one stops', async () => {
    const { as, rs, close } = await setup();
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      const before = result.tokens.accessToken;
      const beforeRefresh = result.tokens.refreshToken;
      const refreshed = await result.refresh();
      assert.equal(refreshed.step.ok, true);
      assert.deepEqual(refreshed.step.sent, { grant_type: 'refresh_token', refresh_token: '(present)', client_id: CONFORMANCE_CLIENT_ID, resource: rs.endpoint });
      assert.equal(refreshed.tokens, result.tokens);
      assert.notEqual(result.tokens.accessToken, before);
      assert.notEqual(result.tokens.refreshToken, beforeRefresh);
      assert.ok(as.accessTokens.has(result.tokens.accessToken));
      assert.ok(!JSON.stringify(refreshed).includes(result.tokens.accessToken));
      const form = Object.fromEntries(new URLSearchParams(as.requests[as.requests.length - 1].body));
      assert.equal(form.refresh_token, beforeRefresh);
      assert.equal(form.resource, rs.endpoint);

      assert.equal((await new McpClient({ endpoint: rs.endpoint, token: before }).callTool('echo', {})).http.status, 401);
      assert.equal((await new McpClient({ endpoint: rs.endpoint, token: result.tokens.accessToken }).callTool('echo', {})).http.status, 200);

      // A refresh token that the server does not know.
      const refused = await refreshTokens({ tokenEndpoint: result.tokenEndpoint, refreshToken: beforeRefresh, resource: rs.endpoint, allowHttp: true });
      assert.equal(refused.tokens, null);
      assert.equal(refused.step.ok, false);
      assert.equal(refused.step.status, 400);
      assert.equal(refused.step.error, 'invalid_grant');
      assert.ok(!JSON.stringify(refused).includes(beforeRefresh));
    } finally {
      await close();
    }
  });

  test('a server that does not rotate keeps the refresh token; a server that gives none has no refresh', async () => {
    const first = await setup({ auth: { rotateRefreshTokens: false } });
    try {
      const result = await signIn({ endpoint: first.rs.endpoint, driver: browserDriver });
      const kept = result.tokens.refreshToken;
      const refreshed = await result.refresh();
      assert.equal(refreshed.step.hasRefreshToken, false);
      assert.equal(result.tokens.refreshToken, kept);
    } finally {
      await first.close();
    }
    const second = await setup({ auth: { refreshTokens: false } });
    try {
      const result = await signIn({ endpoint: second.rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(result.tokens.hasRefreshToken, false);
      assert.equal(result.tokens.refreshToken, null);
      assert.equal(result.refresh, null);
    } finally {
      await second.close();
    }
  });

  test('manual mode prints the address and waits for the person', async () => {
    const { rs, close } = await setup();
    try {
      const lines = [];
      const print = (line) => {
        lines.push(line);
        // The "person": opens the address that was printed.
        if (line.startsWith('http')) setTimeout(() => browserDriver({ authorizeUrl: line }).catch(() => {}), 10);
      };
      const result = await signIn({ endpoint: rs.endpoint, user: 'b', print, signInTimeoutMs: 5000 });
      assert.equal(result.ok, true);
      assert.equal(result.steps.callback.mode, 'manual');
      assert.equal(lines.length, 2);
      assert.match(lines[0], /sign in as user "b"/);
      assert.equal(lines[1], result.steps.authorizationRequest.url);
    } finally {
      await close();
    }
  });

  test('a driver can give the redirect address back in place of a visit to the listener', async () => {
    const { rs, close } = await setup();
    try {
      const driver = async ({ authorizeUrl }) => {
        const answer = await fetch(authorizeUrl, { redirect: 'manual' });
        await answer.arrayBuffer();
        return answer.headers.get('location');
      };
      const result = await signIn({ endpoint: rs.endpoint, driver });
      assert.equal(result.ok, true);
      assert.equal(result.steps.callback.via, 'driver');
    } finally {
      await close();
    }
  });

  test('a driver module is loaded by its path', async () => {
    const { rs, close } = await setup();
    try {
      const driver = await loadSignInDriver(fileURLToPath(new URL('./support/example-driver.mjs', import.meta.url)));
      const result = await signIn({ endpoint: rs.endpoint, driver });
      assert.equal(result.ok, true);
      const relative = await loadSignInDriver('./support/example-driver.mjs', { cwd: fileURLToPath(new URL('.', import.meta.url)) });
      assert.equal(typeof relative, 'function');
      await assert.rejects(loadSignInDriver(fileURLToPath(new URL('./support/fake-mcp-server.mjs', import.meta.url))), /does not export a function "signIn/);
    } finally {
      await close();
    }
  });

  test('the scope and the probe call can be set by the caller', async () => {
    const { as, rs, close } = await setup();
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver, scope: 'artifact.read', probe: { tool: 'artifact_read', args: { id: 'x' } } });
      assert.equal(result.ok, true);
      assert.equal(result.steps.authorizationRequest.scopeSource, 'option');
      assert.equal(as.requests.find((request) => request.path === '/authorize').query.scope, 'artifact.read');
      const probe = rs.mcpRequests().find((request) => request.body.method === 'tools/call');
      assert.deepEqual([probe.body.params.name, probe.body.params.arguments], ['artifact_read', { id: 'x' }]);
    } finally {
      await close();
    }
  });
});

describe('finding the metadata', () => {
  test('a challenge with no resource_metadata: the well-known address at the path is used, and the problem is recorded', async () => {
    const { rs, close } = await setup({ mcp: { challenge: 'no-resource-metadata' } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(result.steps.challenge.ok, false);
      assert.equal(result.steps.challenge.resourceMetadata, null);
      assert.equal(result.steps.challenge.scope, 'artifact.read artifact.write');
      assert.equal(result.steps.resourceMetadata.source, 'well-known-path');
      assert.equal(result.problems.length, 1);
      assert.match(result.problems[0], /^challenge: .*no resource_metadata parameter/);
    } finally {
      await close();
    }
  });

  test('no WWW-Authenticate header, document only at the root: found, scope from scopes_supported', async () => {
    const { as, rs, close } = await setup({ mcp: { challenge: 'none', resourceMetadataAt: ['root'] } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(result.steps.challenge.wwwAuthenticate, null);
      assert.match(result.steps.challenge.problems[0], /no WWW-Authenticate header/);
      assert.equal(result.steps.resourceMetadata.source, 'well-known-root');
      assert.deepEqual(
        result.steps.resourceMetadata.attempts.map((attempt) => [attempt.source, attempt.status]),
        [
          ['well-known-path', 404],
          ['well-known-root', 200],
        ],
      );
      assert.equal(result.steps.authorizationRequest.scopeSource, 'scopes_supported');
      assert.equal(as.requests.find((request) => request.path === '/authorize').query.scope, 'artifact.read artifact.write');
    } finally {
      await close();
    }
  });

  test('no scope in the challenge and no scopes_supported: the request has no scope', async () => {
    const { as, rs, close } = await setup({ mcp: { challengeScope: null, scopesSupported: null } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(result.steps.authorizationRequest.scopeSource, 'none');
      assert.equal(Object.hasOwn(as.requests.find((request) => request.path === '/authorize').query, 'scope'), false);
    } finally {
      await close();
    }
  });

  test('a call with no token that is not answered with 401 is a problem of the challenge step', async () => {
    const { rs, close } = await setup({ mcp: { protect: false } });
    try {
      const step = await readChallenge({ endpoint: rs.endpoint });
      assert.equal(step.ok, false);
      assert.equal(step.usable, true);
      assert.equal(step.status, 200);
      assert.match(step.problems[0], /HTTP 200.*page "Access"/);
    } finally {
      await close();
    }
  });

  test('an endpoint that does not answer stops the sign-in at the challenge', async () => {
    const { rs, close } = await setup();
    await close();
    const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver, timeoutMs: 2000 });
    assert.equal(result.ok, false);
    assert.equal(result.failedStep, 'challenge');
    assert.equal(result.tokens, null);
  });

  test('no protected resource metadata at any address', async () => {
    const { rs, close } = await setup({ mcp: { challenge: 'none', resourceMetadataAt: [] } });
    try {
      const driver = countingDriver();
      const result = await signIn({ endpoint: rs.endpoint, driver });
      assert.equal(result.ok, false);
      assert.equal(result.failedStep, 'resourceMetadata');
      assert.equal(result.steps.resourceMetadata.attempts.length, 2);
      assert.match(result.steps.resourceMetadata.problems[0], /found no protected resource metadata/);
      assert.equal(driver.calls.length, 0);
    } finally {
      await close();
    }
  });

  test('a "resource" that is not the endpoint, and an empty authorization_servers list', async () => {
    const { as, rs, close } = await setup();
    try {
      rs.config.resourceMetadata = { resource: `${rs.origin}/other`, authorization_servers: [as.issuer] };
      const wrong = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(wrong.failedStep, 'resourceMetadata');
      assert.match(wrong.steps.resourceMetadata.problems[0], /RFC 9728/);
      assert.equal(as.requests.length, 0);

      rs.config.resourceMetadata = { resource: rs.endpoint, authorization_servers: [] };
      const empty = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(empty.failedStep, 'resourceMetadata');
      assert.match(empty.steps.resourceMetadata.problems[0], /authorization_servers/);
    } finally {
      await close();
    }
  });

  test('a metadata address that answers with a redirect is not followed', async () => {
    const trap = await startFakeMcpServer({ resourceMetadataAt: ['root'] });
    const { rs, close } = await setup({ mcp: { resourceMetadataRedirect: `${trap.origin}/.well-known/oauth-protected-resource` } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.failedStep, 'resourceMetadata');
      assert.equal(result.steps.resourceMetadata.attempts[0].status, 302);
      assert.equal(result.steps.resourceMetadata.attempts[0].location, `${trap.origin}/.well-known/oauth-protected-resource`);
      assert.match(result.steps.resourceMetadata.attempts[0].problem, /does not follow a redirect/);
      assert.equal(trap.requests.length, 0);
    } finally {
      await close();
      await trap.close();
    }
  });

  test('authorization server metadata by OpenID Connect Discovery, issuer with a path', async () => {
    for (const metadataAt of ['oauth', 'openid-inserted', 'openid-appended']) {
      const { as, rs, close } = await setup({ auth: { issuerPath: '/tenant1', metadataAt } });
      try {
        assert.equal(as.issuer, `${as.origin}/tenant1`);
        const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
        assert.deepEqual(result.problems, []);
        assert.equal(result.ok, true);
        const order = ['oauth-path-inserted', 'openid-path-inserted', 'openid-path-appended'];
        const expected = order.slice(0, ['oauth', 'openid-inserted', 'openid-appended'].indexOf(metadataAt) + 1);
        assert.deepEqual(
          result.steps.authorizationServer.attempts.map((attempt) => attempt.source),
          expected,
        );
        assert.deepEqual(
          as.requests.filter((request) => request.path.includes('.well-known')).map((request) => request.path),
          ['/.well-known/oauth-authorization-server/tenant1', '/.well-known/openid-configuration/tenant1', '/tenant1/.well-known/openid-configuration'].slice(0, expected.length),
        );
        assert.equal(result.steps.authorizationServer.source, expected[expected.length - 1]);
      } finally {
        await close();
      }
    }
  });

  test('authorization server metadata by OpenID Connect Discovery, issuer with no path', async () => {
    const { as, rs, close } = await setup({ auth: { metadataAt: 'openid-inserted' } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(result.steps.authorizationServer.source, 'openid');
      assert.equal(result.steps.authorizationServer.url, `${as.origin}/.well-known/openid-configuration`);
    } finally {
      await close();
    }
  });

  test('no authorization server metadata, and metadata that is not JSON', async () => {
    const { as, rs, close } = await setup({ auth: { metadataAt: 'none' } });
    try {
      const none = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(none.failedStep, 'authorizationServer');
      assert.match(none.steps.authorizationServer.problems[0], /found no authorization server metadata/);
      assert.equal(none.steps.authorizationServer.attempts.length, 2);

      as.config.metadataAt = 'oauth';
      as.config.metadataBody = '<html>not json</html>';
      const bad = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(bad.failedStep, 'authorizationServer');
      assert.match(bad.steps.authorizationServer.attempts[0].problem, /not JSON/);
    } finally {
      await close();
    }
  });
});

describe('an authorization server that the suite must not use', () => {
  async function expectStopAtMetadata(auth, pattern, check) {
    const { as, rs, close } = await setup({ auth });
    try {
      const driver = countingDriver();
      const result = await signIn({ endpoint: rs.endpoint, driver });
      assert.equal(result.ok, false);
      assert.equal(result.failedStep, 'authorizationServer');
      assert.equal(result.tokens, null);
      assert.equal(result.steps.authorizationServer.usable, false);
      assert.match(result.problems.join('\n'), pattern);
      assert.equal(driver.calls.length, 0, 'the sign-in page was not opened');
      assert.equal(as.count('/authorize'), 0);
      assert.equal(as.count('/token'), 0);
      assert.equal(result.steps.authorizationRequest, undefined);
      check?.(result.steps.authorizationServer);
    } finally {
      await close();
    }
  }

  test('a wrong issuer in the metadata', async () => {
    await expectStopAtMetadata({ metadataIssuer: 'https://attacker.example' }, /"issuer" of the document .* is "https:\/\/attacker\.example"/, (step) => {
      assert.equal(step.checks.issuerMatches, false);
      assert.equal(step.checks.s256, true);
    });
  });

  test('an issuer that differs only by a final slash is also wrong', async () => {
    const as = await startFakeAuthServer();
    try {
      as.config.metadataIssuer = `${as.origin}/`;
      const step = await fetchAuthorizationServerMetadata({ issuer: as.issuer, allowHttp: true });
      assert.equal(step.checks.issuerMatches, false);
      assert.equal(step.usable, false);
    } finally {
      await as.close();
    }
  });

  test('S256 is not listed', async () => {
    await expectStopAtMetadata({ codeChallengeMethods: ['plain'] }, /does not list "S256"/, (step) => {
      assert.equal(step.checks.s256, false);
      assert.equal(step.checks.issuerMatches, true);
    });
  });

  test('code_challenge_methods_supported is absent', async () => {
    await expectStopAtMetadata({ codeChallengeMethods: null }, /no "code_challenge_methods_supported"/);
  });

  test('client_id_metadata_document_supported is false or absent', async () => {
    await expectStopAtMetadata({ cimd: false }, /client_id_metadata_document_supported.*page "Access"/, (step) => {
      assert.equal(step.checks.clientIdMetadataDocument, false);
    });
    await expectStopAtMetadata({ cimd: null }, /client_id_metadata_document_supported/);
  });

  test('metadata that answers with a redirect is not followed', async () => {
    const trap = await startFakeAuthServer();
    try {
      await expectStopAtMetadata({ metadataRedirect: `${trap.origin}/.well-known/oauth-authorization-server` }, /found no authorization server metadata/, (step) => {
        assert.equal(step.attempts[0].status, 302);
      });
      assert.equal(trap.requests.length, 0);
    } finally {
      await trap.close();
    }
  });
});

describe('an authorization response that the suite must not use', () => {
  async function expectStopAtResponse(auth, pattern, check) {
    const { as, rs, close } = await setup({ auth });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, false);
      assert.equal(result.failedStep, 'authorizationResponse');
      assert.equal(result.tokens, null);
      assert.match(result.problems.join('\n'), pattern);
      assert.equal(as.count('/authorize'), 1);
      assert.equal(as.count('/token'), 0, 'the code did not go to the token endpoint');
      assert.equal(result.steps.token, undefined);
      check?.(result.steps.authorizationResponse);
    } finally {
      await close();
    }
  }

  test('a state that does not match', async () => {
    await expectStopAtResponse({ stateValue: 'not-the-state-that-was-sent' }, /"state" of the authorization response is not the value/, (step) => {
      assert.equal(step.stateMatches, false);
      assert.equal(step.codePresent, false);
    });
  });

  test('an iss that is not the issuer', async () => {
    await expectStopAtResponse({ issValue: 'https://attacker.example' }, /"iss" of the authorization response is "https:\/\/attacker\.example"/, (step) => {
      assert.equal(step.stateMatches, true);
      assert.equal(step.issMatches, false);
    });
  });

  test('no iss, when the metadata says that the server sends it', async () => {
    await expectStopAtResponse({ sendIss: false }, /has no "iss"/, (step) => {
      assert.equal(step.issPresent, false);
      assert.equal(step.issRequired, true);
    });
  });

  test('an error from the authorization server', async () => {
    await expectStopAtResponse({ authorizeError: 'access_denied' }, /answered with the error "access_denied"/, (step) => {
      assert.equal(step.error, 'access_denied');
    });
  });

  test('an error is not shown when the state or the iss is wrong', async () => {
    await expectStopAtResponse({ authorizeError: 'access_denied', issValue: 'https://attacker.example' }, /"iss" of the authorization response/, (step) => {
      assert.equal(step.error, null);
      assert.equal(step.errorDescription, null);
    });
  });

  test('no iss and no promise of one: the sign-in goes on', async () => {
    const { rs, close } = await setup({ auth: { sendIss: false, issSupported: false } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(result.steps.authorizationResponse.issPresent, false);
      assert.equal(result.steps.authorizationResponse.issRequired, false);
    } finally {
      await close();
    }
  });

  test('an iss with no promise of one is still compared', async () => {
    const good = checkAuthorizationResponse({ params: { code: 'c', state: 's', iss: 'https://auth.example' }, state: 's', issuer: 'https://auth.example' });
    assert.equal(good.ok, true);
    const bad = checkAuthorizationResponse({ params: { code: 'c', state: 's', iss: 'https://auth.example/' }, state: 's', issuer: 'https://auth.example' });
    assert.equal(bad.ok, false);
    assert.equal(bad.issMatches, false);
    const hostile = checkAuthorizationResponse({ params: { state: 's', error: 'bad\u001b[31m', error_description: 'x'.repeat(5000) }, state: 's', issuer: 'https://auth.example' });
    assert.equal(hostile.error, 'bad [31m');
    assert.equal(hostile.errorDescription.length, 500);
    const longIss = checkAuthorizationResponse({ params: { code: 'c', state: 's', iss: `https://${'a'.repeat(5000)}.example\u0007` }, state: 's', issuer: 'https://auth.example' });
    assert.ok(longIss.problems[0].length < 500);
    assert.ok(!longIss.problems[0].includes('\u0007'));
    const noState = checkAuthorizationResponse({ params: { code: 'c' }, state: 's', issuer: 'https://auth.example' });
    assert.match(noState.problems[0], /has no "state"/);
    const noCode = checkAuthorizationResponse({ params: { state: 's' }, state: 's', issuer: 'https://auth.example' });
    assert.match(noCode.problems[0], /has no "code"/);
  });
});

describe('the sign-in page and the token endpoint', () => {
  test('a driver that fails', async () => {
    const { as, rs, close } = await setup();
    try {
      const result = await signIn({
        endpoint: rs.endpoint,
        driver: async () => {
          throw new Error('the sign-in page has no password field');
        },
      });
      assert.equal(result.failedStep, 'callback');
      assert.match(result.problems[0], /sign-in driver failed: the sign-in page has no password field/);
      assert.equal(as.count('/token'), 0);
    } finally {
      await close();
    }
  });

  test('a driver that ends with no redirect, and a person who does not come', async () => {
    const { rs, close } = await setup();
    try {
      const quiet = await signIn({ endpoint: rs.endpoint, driver: async () => {}, graceMs: 50 });
      assert.equal(quiet.failedStep, 'callback');
      assert.match(quiet.problems[0], /No redirect came/);
      const nobody = await signIn({ endpoint: rs.endpoint, print: () => {}, signInTimeoutMs: 50 });
      assert.equal(nobody.failedStep, 'callback');
      assert.match(nobody.problems[0], /waited 50 ms/);
    } finally {
      await close();
    }
  });

  test('the token endpoint refuses', async () => {
    const { rs, close } = await setup({ auth: { tokenError: 'invalid_client' } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, false);
      assert.equal(result.failedStep, 'token');
      assert.equal(result.steps.token.status, 400);
      assert.equal(result.steps.token.error, 'invalid_client');
      assert.match(result.problems[0], /HTTP 400 with the error "invalid_client"/);
      assert.equal(result.tokens, null);
      assert.equal(result.refresh, null);
    } finally {
      await close();
    }
  });

  test('a token response that is not JSON, has no access token, or has a different token type', async () => {
    const { as, rs, close } = await setup({ auth: { tokenBody: 'not json' } });
    try {
      const text = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(text.failedStep, 'token');
      assert.match(text.problems[0], /not a JSON object/);

      as.config.tokenBody = JSON.stringify({ token_type: 'Bearer' });
      const empty = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.match(empty.problems[0], /no "access_token"/);

      as.config.tokenBody = null;
      as.config.tokenType = 'mac';
      const mac = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(mac.failedStep, 'token');
      assert.match(mac.problems[0], /"token_type" of the token response is "mac"/);
      assert.equal(mac.tokens, null);
      assert.equal(mac.steps.token.body.access_token, '(present)');

      as.config.tokenType = 'bearer'; // the comparison ignores case
      const lower = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(lower.ok, true);
    } finally {
      await close();
    }
  });

  test('a wrong code verifier is refused by the fake server (the fake checks PKCE)', async () => {
    const { as, rs, close } = await setup();
    try {
      const listener = await startLoopbackListener();
      try {
        const metadata = (await fetchAuthorizationServerMetadata({ issuer: as.issuer, allowHttp: true })).document;
        const request = buildAuthorizationRequest({ authorizationEndpoint: metadata.authorization_endpoint, redirectUri: listener.redirectUri, resource: rs.endpoint });
        await browserDriver({ authorizeUrl: request.url });
        const callback = await listener.waitForCallback(2000);
        const wrong = await exchangeCode({
          tokenEndpoint: metadata.token_endpoint,
          code: callback.params.code,
          verifier: createPkce().verifier,
          redirectUri: listener.redirectUri,
          resource: rs.endpoint,
          allowHttp: true,
        });
        assert.equal(wrong.tokens, null);
        assert.equal(wrong.step.error, 'invalid_grant');
        assert.match(as.problems[0].reason, /code_verifier/);
      } finally {
        await listener.close();
      }
    } finally {
      await close();
    }
  });
});

describe('the loopback listener', () => {
  test('answers only GET on the callback path, takes the first redirect, and closes its waits', async () => {
    const listener = await startLoopbackListener();
    try {
      assert.match(listener.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      assert.equal(new URL(listener.redirectUri).port, String(listener.port));
      assert.equal(await listener.waitForCallback(30), null);

      assert.equal((await fetch(listener.redirectUri.replace('/callback', '/other'))).status, 404);
      assert.equal((await fetch(listener.redirectUri, { method: 'POST' })).status, 404);

      const first = await fetch(`${listener.redirectUri}?code=one&state=s`);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('cache-control'), 'no-store');
      assert.match(await first.text(), /You can close this window/);
      await (await fetch(`${listener.redirectUri}?code=two&state=s`)).text();
      const callback = await listener.waitForCallback(1000);
      assert.deepEqual(callback.params, { code: 'one', state: 's' });
    } finally {
      await listener.close();
    }

    const second = await startLoopbackListener();
    const waiting = second.waitForCallback(60_000);
    await second.close();
    assert.equal(await waiting, null);
  });
});

describe('addresses from the home when the endpoint is https', () => {
  // A stub in place of fetch: there is no network in the self tests.
  function stubFetch(routes) {
    const calls = [];
    const stub = async (url, init = {}) => {
      const address = String(url);
      calls.push({ url: address, method: init.method ?? 'GET', headers: { ...(init.headers ?? {}) }, redirect: init.redirect });
      const route = routes[address];
      if (!route) return new Response('Not found.', { status: 404 });
      return typeof route === 'function' ? route(init) : new Response(JSON.stringify(route), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    stub.calls = calls;
    return stub;
  }

  test('an http address from an https home is not fetched', async () => {
    const endpoint = 'https://home.example/mcp';
    const fetchStub = stubFetch({
      [endpoint]: () =>
        new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="http://169.254.169.254/latest/meta-data"' },
        }),
      'https://home.example/.well-known/oauth-protected-resource/mcp': { resource: endpoint, authorization_servers: ['http://auth.example'] },
    });
    const result = await signIn({ endpoint, driver: browserDriver, fetch: fetchStub });
    assert.equal(result.ok, false);
    assert.equal(result.failedStep, 'authorizationServer');
    assert.match(result.problems.join('\n'), /resourceMetadata: The address of the protected resource metadata "http:\/\/169\.254\.169\.254\/latest\/meta-data" is not an https address\. The suite did not fetch it\./);
    assert.match(result.problems.join('\n'), /authorizationServer: The authorization server identifier "http:\/\/auth\.example" is not an https address/);
    assert.equal(result.steps.resourceMetadata.source, 'well-known-path');
    assert.deepEqual(
      fetchStub.calls.map((call) => call.url),
      [endpoint, 'https://home.example/.well-known/oauth-protected-resource/mcp'],
    );
    for (const call of fetchStub.calls) {
      assert.equal(call.redirect, 'manual');
      assert.equal(call.headers.authorization, undefined);
    }
  });

  test('a token endpoint that is not https is not used', async () => {
    const issuer = 'https://auth.example';
    const fetchStub = stubFetch({
      'https://auth.example/.well-known/oauth-authorization-server': {
        issuer,
        authorization_endpoint: 'https://auth.example/authorize',
        token_endpoint: 'http://auth.example/token',
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
      },
    });
    const step = await fetchAuthorizationServerMetadata({ issuer, endpoint: 'https://home.example/mcp', fetch: fetchStub });
    assert.equal(step.usable, false);
    assert.equal(step.checks.tokenEndpoint, false);
    assert.match(step.problems[0], /"token_endpoint" of the authorization server metadata "http:\/\/auth\.example\/token" is not an https address/);

    const direct = await exchangeCode({ tokenEndpoint: 'http://auth.example/token', code: 'c', verifier: 'v', redirectUri: 'http://127.0.0.1:1/callback', resource: 'https://home.example/mcp', fetch: fetchStub });
    assert.equal(direct.tokens, null);
    assert.match(direct.step.problems[0], /did not send the request/);
    assert.equal(fetchStub.calls.filter((call) => call.url.includes('/token')).length, 0);
  });

  test('an issuer with a query is refused; a document that is too large or not an object is refused', async () => {
    const refused = await fetchAuthorizationServerMetadata({ issuer: 'https://auth.example/?x=1', endpoint: 'https://home.example/mcp', fetch: stubFetch({}) });
    assert.match(refused.problems[0], /query or a fragment/);

    const big = stubFetch({ 'https://home.example/doc': () => new Response(JSON.stringify({ pad: 'x'.repeat(5000) }), { status: 200 }) });
    assert.match((await fetchDocument('https://home.example/doc', { fetch: big, maxBytes: 100 })).problem, /larger than 100 bytes/);
    const list = stubFetch({ 'https://home.example/doc': () => new Response('[1,2]', { status: 200 }) });
    assert.match((await fetchDocument('https://home.example/doc', { fetch: list })).problem, /not a JSON object/);
  });

  test('protected resource metadata from the challenge address is used when it is good', async () => {
    const endpoint = 'https://home.example/mcp';
    const fetchStub = stubFetch({ 'https://meta.home.example/prm': { resource: endpoint, authorization_servers: ['https://auth.example'] } });
    const step = await fetchProtectedResourceMetadata({ endpoint, resourceMetadata: 'https://meta.home.example/prm', fetch: fetchStub });
    assert.equal(step.ok, true);
    assert.equal(step.source, 'challenge');
    assert.equal(step.scopesSupported, null);
    assert.equal(fetchStub.calls.length, 1);
    assert.equal(fetchStub.calls[0].headers.accept, 'application/json');
  });
});

test('TokenSet does not show its values', () => {
  const tokens = new TokenSet({ accessToken: 'access-value-1', refreshToken: 'refresh-value-1', expiresIn: 60, scope: 'artifact.read' });
  assert.equal(tokens.accessToken, 'access-value-1');
  assert.equal(tokens.refreshToken, 'refresh-value-1');
  const printed = JSON.stringify({ tokens }) + inspect(tokens, { showHidden: true, depth: 5 }) + `${inspect({ nested: { tokens } }, { depth: 5 })}`;
  assert.ok(!printed.includes('access-value-1'));
  assert.ok(!printed.includes('refresh-value-1'));
  assert.deepEqual(JSON.parse(JSON.stringify(tokens)), { accessToken: '(present)', refreshToken: '(present)', tokenType: 'Bearer', expiresIn: 60, scope: 'artifact.read' });
});

describe('hostile input to the sign-in', () => {
  const ENDPOINT = 'https://home.example/mcp';
  const json = (value, status = 200) => async () => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

  /** Sends one raw request to a port, and waits for an answer or the end. */
  function rawRequest(port, text, host = '127.0.0.1') {
    return new Promise((resolve) => {
      let answer = '';
      const socket = connect(port, host, () => socket.write(text));
      socket.on('data', (chunk) => {
        answer += chunk;
        socket.destroy();
      });
      socket.on('error', () => {});
      socket.on('close', () => resolve(answer));
    });
  }

  test('a request target that is not a path does not stop the listener', async () => {
    const listener = await startLoopbackListener();
    try {
      for (const target of ['//', '//[', '/\\\\', 'http://[', 'http://127.0.0.1/callback?code=x', '*', '//evil.example/callback?code=x']) {
        const answer = await rawRequest(listener.port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
        assert.match(answer, /^HTTP\/1\.1 40[04]/, target);
      }
      await (await fetch(`${listener.redirectUri}?code=good&state=s`)).text();
      assert.equal((await listener.waitForCallback(1000)).params.code, 'good');
    } finally {
      await listener.close();
    }
  });

  test('a wait that starts after the listener closed ends at once', async () => {
    const listener = await startLoopbackListener();
    await listener.close();
    const started = performance.now();
    assert.equal(await listener.waitForCallback(5000), null);
    assert.ok(performance.now() - started < 1000);
  });

  test('the redirect address of an IPv6 listener is a valid address', async (t) => {
    let listener;
    try {
      listener = await startLoopbackListener({ host: '::1' });
    } catch {
      return t.skip('this computer has no IPv6 loopback address');
    }
    try {
      assert.equal(new URL(listener.redirectUri).hostname, '[::1]');
      assert.equal((await fetch(`${listener.redirectUri}?code=c`)).status, 200);
    } finally {
      await listener.close();
    }
  });

  test('a parameter that comes two times is refused, also when one of the values is good', async () => {
    const listener = await startLoopbackListener();
    let callback;
    try {
      await (await fetch(`${listener.redirectUri}?state=wrong&code=a&code=b&state=s&x=1&x=2`)).text();
      callback = await listener.waitForCallback(1000);
    } finally {
      await listener.close();
    }
    assert.deepEqual([...callback.duplicates].sort(), ['code', 'state', 'x']);
    const step = checkAuthorizationResponse({ ...callback, state: 's', issuer: 'https://auth.example' });
    assert.equal(step.usable, false);
    assert.match(step.problems[0], /"state", "code" more than one time/);
    assert.equal(checkAuthorizationResponse({ params: { state: 's', code: 'c' }, duplicates: ['x'], state: 's', issuer: 'i' }).ok, true);

    // The same through the full sign-in.
    const { as, rs, close } = await setup();
    try {
      const driver = async ({ authorizeUrl }) => {
        const answer = await fetch(authorizeUrl, { redirect: 'manual' });
        return `${answer.headers.get('location')}&code=other`;
      };
      const result = await signIn({ endpoint: rs.endpoint, driver });
      assert.equal(result.failedStep, 'authorizationResponse');
      assert.equal(as.count('/token'), 0);
    } finally {
      await close();
    }
  });

  test('checkAddress refuses what the URL parser would change, and http on a host that is not loopback', () => {
    for (const value of [' https://home.example/', 'https://home.example/\n', 'https://ho\tme.example/', 'https:\\\\home.example\\x', 'https://home.example/\u001b[31m', 'https://home.example/\u009b31m']) {
      const { url, problem } = checkAddress(value);
      assert.equal(url, null);
      assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(problem), 'the message has no control character');
    }
    for (const value of ['http://home.example/', 'http://10.0.0.1/', 'http://169.254.169.254/latest', 'http://127.0.0.1.example/']) {
      assert.match(checkAddress(value, { allowHttp: true }).problem, /only on localhost, 127\.0\.0\.1 or \[::1\]/);
    }
    for (const value of ['http://localhost:1/', 'http://127.0.0.1/', 'http://[::1]:80/x']) assert.equal(checkAddress(value, { allowHttp: true }).problem, null);
  });

  test('a public home cannot send the suite to an address that is not public', async () => {
    const hidden = ['localhost', 'localhost.', 'x.localhost', '127.0.0.1', '2130706433', '0x7f.1', '10.1.2.3', '100.64.0.1', '172.31.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '[::]', '[::1]', '[::ffff:127.0.0.1]', '[fe80::1]', '[fd00::1]', '[2001:db8::1]'];
    for (const host of hidden) assert.match(checkAddress(`https://${host}/x`, { publicOnly: true }).problem ?? host, /not a public address/);
    for (const host of ['home.example', '8.8.8.8', '172.32.0.1', '[2606:4700::1]']) assert.equal(checkAddress(`https://${host}/x`, { publicOnly: true }).problem, null);

    const calls = [];
    const fetchStub = async (url) => {
      calls.push(String(url));
      return new Response(JSON.stringify({
        issuer: 'https://auth.example',
        authorization_endpoint: 'https://10.0.0.1/authorize',
        token_endpoint: 'https://localhost/token',
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
      }));
    };
    await fetchProtectedResourceMetadata({ endpoint: ENDPOINT, resourceMetadata: 'https://192.168.0.1/prm', fetch: fetchStub });
    assert.ok(!calls.some((url) => url.includes('192.168')));
    const step = await fetchAuthorizationServerMetadata({ issuer: 'https://auth.example', endpoint: ENDPOINT, fetch: fetchStub });
    assert.equal(step.usable, false);
    assert.equal(step.checks.authorizationEndpoint, false);
    assert.equal(step.checks.tokenEndpoint, false);
    calls.length = 0;
    assert.equal((await fetchAuthorizationServerMetadata({ issuer: 'https://127.0.0.1:8443', endpoint: ENDPOINT, fetch: fetchStub })).usable, false);
    assert.equal((await exchangeCode({ tokenEndpoint: 'https://[::1]/token', code: 'c', verifier: 'v', redirectUri: 'r', resource: ENDPOINT, fetch: fetchStub })).tokens, null);
    assert.deepEqual(calls, []);
  });

  test('an endpoint with a fragment, and an issuer with an empty query, are refused', async () => {
    const metadata = {
      issuer: 'https://auth.example',
      authorization_endpoint: 'https://auth.example/authorize#x',
      token_endpoint: 'https://auth.example/token#',
      code_challenge_methods_supported: ['S256'],
      client_id_metadata_document_supported: true,
    };
    const step = await fetchAuthorizationServerMetadata({ issuer: metadata.issuer, endpoint: ENDPOINT, fetch: json(metadata) });
    assert.equal(step.usable, false);
    assert.equal(step.problems.filter((problem) => /has a fragment/.test(problem)).length, 2);
    assert.match((await fetchAuthorizationServerMetadata({ issuer: 'https://auth.example/?', endpoint: ENDPOINT, fetch: json(metadata) })).problems[0], /query or a fragment/);
  });

  test('values with very many levels, and values of each wrong type, give problems and do not throw', async () => {
    const deep = '['.repeat(400_000) + ']'.repeat(400_000);
    for (const value of [deep, 'null', '7', 'true', '{}', '"\\ud800"', '{"toString":1}']) {
      const resource = await fetchProtectedResourceMetadata({ endpoint: ENDPOINT, fetch: json(`{"resource":${value},"authorization_servers":${value},"scopes_supported":${value}}`) });
      assert.equal(resource.usable, false);
      assert.ok(resource.problems.every((problem) => problem.length < 1000));
      const server = await fetchAuthorizationServerMetadata({
        issuer: 'https://auth.example',
        endpoint: ENDPOINT,
        fetch: json(`{"issuer":${value},"authorization_endpoint":${value},"token_endpoint":${value},"code_challenge_methods_supported":${value}}`),
      });
      assert.equal(server.usable, false);
      const token = await exchangeCode({ tokenEndpoint: 'https://auth.example/token', code: 'c', verifier: 'v', redirectUri: 'r', resource: ENDPOINT, fetch: json(`{"access_token":${value},"token_type":${value},"error":${value},"more":${value}}`) });
      assert.equal(token.tokens, null);
      assert.doesNotThrow(() => JSON.stringify(token.step));
    }
  });

  test('a secret that the token endpoint repeats in other fields is not in the record', async () => {
    const secrets = { code: 'code-value-123', verifier: 'verifier-value-123', access: 'access-value/123+', refresh: 'refresh-value-123' };
    const exchange = (value, status) => exchangeCode({ tokenEndpoint: 'https://auth.example/token', code: secrets.code, verifier: secrets.verifier, redirectUri: 'r', resource: ENDPOINT, fetch: json(value, status) });
    const refused = await exchange({ error: 'invalid_grant', error_description: `The code ${secrets.code} with ${secrets.verifier} is not good.`, debug: [{ Access_Token: secrets.access }] }, 400);
    const given = await exchange({ access_token: secrets.access, refresh_token: secrets.refresh, token_type: 'Bearer', link: `https://x.example/?t=${encodeURIComponent(secrets.access)}`, nested: { again: [secrets.refresh] }, [secrets.access]: 1 });
    const odd = await exchange({ access_token: secrets.access, token_type: secrets.access });
    const refreshed = await refreshTokens({ tokenEndpoint: 'https://auth.example/token', refreshToken: secrets.refresh, resource: ENDPOINT, fetch: json({ error: 'invalid_grant', error_description: secrets.refresh }, 400) });
    assert.match(refused.step.problems[0], /The code \(present\) with \(present\) is not good/);
    assert.equal(given.tokens.accessToken, secrets.access);
    const printed = JSON.stringify([refused, given, odd, refreshed]) + inspect([refused, given, odd, refreshed], { depth: 10 });
    for (const secret of [...Object.values(secrets), encodeURIComponent(secrets.access)]) assert.ok(!printed.includes(secret), secret);
  });

  test('an access token that cannot go in a header stops at the token step', async () => {
    for (const value of ['a b', 'a\r\nX: 1', 'tökén', '\u0000']) {
      const answer = await exchangeCode({ tokenEndpoint: 'https://auth.example/token', code: 'c', verifier: 'v', redirectUri: 'r', resource: ENDPOINT, fetch: json({ access_token: value, token_type: 'Bearer' }) });
      assert.equal(answer.tokens, null);
      assert.match(answer.step.problems[0], /cannot go in an Authorization header/);
    }
    const large = await exchangeCode({ tokenEndpoint: 'https://auth.example/token', code: 'c', verifier: 'v', redirectUri: 'r', resource: ENDPOINT, fetch: json(' '.repeat(1024 * 1024 + 1)) });
    assert.match(large.step.problems[0], /larger than 1048576 bytes/);
  });

  test('the message of a driver that failed does not show the code', async () => {
    const listener = await startLoopbackListener();
    try {
      const step = await completeAuthorization({
        authorizeUrl: 'https://auth.example/authorize',
        listener,
        mode: 'driver',
        driver: async () => {
          throw new Error(`page.goto: net::ERR at ${listener.redirectUri}?state=s&code=the-secret-code&iss=x`);
        },
      });
      assert.equal(step.usable, false);
      assert.ok(!JSON.stringify(step).includes('the-secret-code'));
      assert.match(step.problems[0], /code=\(present\)&iss=x/);
    } finally {
      await listener.close();
    }
  });
});

describe('scopes, the redirect port and the refresh of a full sign-in', () => {
  test('a challenge that names only the scope of the probe: the suite asks for the two scopes (design 15, 8)', async () => {
    const { as, rs, close } = await setup({ mcp: { challengeScope: 'artifact.read' } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.equal(as.requests.find((request) => request.path === '/authorize').query.scope, 'artifact.read artifact.write');
      assert.deepEqual(result.steps.token.missingScopes, []);
    } finally {
      await close();
    }
    // A scope that the home does not list is not added: the authorization server could refuse it.
    assert.equal(selectScope({ challengeScope: 'artifact.read', scopesSupported: ['artifact.read'], needed: ARTIFACT_SCOPES }).scope, 'artifact.read');
    assert.equal(selectScope({ challengeScope: 'openid artifact.write', needed: ARTIFACT_SCOPES }).scope, 'openid artifact.write artifact.read');
    assert.equal(selectScope({ scope: 'artifact.read', needed: ARTIFACT_SCOPES }).scope, 'artifact.read');
  });

  test('a token with fewer scopes than the suite asked for is recorded', async () => {
    const { rs, close } = await setup({ auth: { tokenBody: JSON.stringify({ access_token: 'at-only-read', token_type: 'Bearer', scope: 'artifact.read' }) } });
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(result.ok, true);
      assert.deepEqual(result.steps.token.missingScopes, ['artifact.write']);
    } finally {
      await close();
    }
  });

  test('the redirect port is the one of the conformance client document, or a free one when it is in use', async () => {
    const { rs, close } = await setup();
    const blocker = createServer();
    const free = await new Promise((resolve) => {
      blocker.once('error', () => resolve(false));
      blocker.listen(CONFORMANCE_REDIRECT_PORT, '127.0.0.1', () => resolve(true));
    });
    try {
      const busy = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      assert.equal(busy.ok, true);
      assert.notEqual(new URL(busy.redirectUri).port, String(CONFORMANCE_REDIRECT_PORT));
      if (free) {
        await new Promise((resolve) => blocker.close(resolve));
        // The other test files run at the same time, and they also use this port for some milliseconds.
        const wanted = `http://127.0.0.1:${CONFORMANCE_REDIRECT_PORT}/callback`;
        let got = null;
        for (let attempt = 0; attempt < 40 && got !== wanted; attempt += 1) {
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 50));
          got = (await signIn({ endpoint: rs.endpoint, driver: browserDriver })).redirectUri;
        }
        assert.equal(got, wanted);
      }
    } finally {
      if (blocker.listening) await new Promise((resolve) => blocker.close(resolve));
      await close();
    }
  });

  test('two refresh calls at the same time make one request', async () => {
    const { as, rs, close } = await setup();
    try {
      const result = await signIn({ endpoint: rs.endpoint, driver: browserDriver });
      const before = as.count('/token');
      const [a, b] = await Promise.all([result.refresh(), result.refresh()]);
      assert.equal(a.step.ok, true);
      assert.equal(a, b);
      assert.equal(as.count('/token'), before + 1);
      assert.equal((await result.refresh()).step.ok, true);
      assert.equal(as.count('/token'), before + 2);
    } finally {
      await close();
    }
  });

  test('a driver module can be named without "./"', async () => {
    const cwd = fileURLToPath(new URL('./support/', import.meta.url));
    assert.equal(typeof (await loadSignInDriver('example-driver.mjs', { cwd })), 'function');
    await assert.rejects(loadSignInDriver('no-such-driver-module', { cwd }));
  });

  test('the well-known address keeps a final slash of the path and the query of the endpoint (RFC 9728)', () => {
    assert.equal(protectedResourceMetadataUrls('https://home.example/mcp/')[0].url, 'https://home.example/.well-known/oauth-protected-resource/mcp/');
    assert.equal(protectedResourceMetadataUrls('https://home.example/?home=1')[0].url, 'https://home.example/.well-known/oauth-protected-resource?home=1');
    assert.equal(protectedResourceMetadataUrls('https://home.example/').length, 1);
  });
});
