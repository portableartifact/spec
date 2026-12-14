// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// A small OAuth authorization server for the self tests of lib/oauth.mjs, written by hand on node:http.
// It has metadata (RFC 8414 or OpenID Connect Discovery), an authorization endpoint that signs the "person" in
// at once and redirects, and a token endpoint with PKCE S256 and refresh tokens. It can be told to do each wrong
// thing that the sign-in code of the suite must catch. It is not an example of an authorization server.

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

/**
 * Starts the server on a free port of 127.0.0.1.
 * -> { origin, issuer, config, requests, accessTokens, problems, count(path), close() }
 * `accessTokens` is the Set of the access tokens that are valid now: give it to the fake MCP server as `tokens`.
 * `problems` has each request that the server refused, with the reason.
 */
export async function startFakeAuthServer(options = {}) {
  const config = {
    issuerPath: '', // for example '/tenant1'
    metadataAt: 'oauth', // which well-known address answers: 'oauth' | 'openid-inserted' | 'openid-appended' | 'none'
    metadataIssuer: null, // the "issuer" value of the document, when it must be wrong
    metadataRedirect: null, // answer the metadata request with a redirect to this address
    metadataBody: null, // a string to send as the metadata body, as it is
    codeChallengeMethods: ['S256'], // null leaves the field out
    cimd: true, // client_id_metadata_document_supported
    issSupported: true, // authorization_response_iss_parameter_supported
    sendIss: true,
    issValue: null, // the "iss" of the redirect, when it must be wrong
    stateValue: null, // the "state" of the redirect, when it must be wrong
    authorizeError: null, // for example 'access_denied'
    tokenError: null, // for example 'invalid_grant'
    tokenStatus: null,
    tokenBody: null, // a string to send as the token response, as it is
    tokenType: 'Bearer',
    refreshTokens: true,
    rotateRefreshTokens: true,
    ...options,
  };
  const requests = [];
  const problems = [];
  const accessTokens = new Set();
  const codes = new Map();
  const refreshTokens = new Map();
  let origin = '';
  const issuer = () => `${origin}${config.issuerPath}`;

  function metadataPath() {
    const path = config.issuerPath;
    if (config.metadataAt === 'oauth') return `/.well-known/oauth-authorization-server${path}`;
    if (config.metadataAt === 'openid-inserted') return `/.well-known/openid-configuration${path}`;
    if (config.metadataAt === 'openid-appended') return `${path}/.well-known/openid-configuration`;
    return null;
  }

  function metadata() {
    return {
      issuer: config.metadataIssuer ?? issuer(),
      authorization_endpoint: `${issuer()}/authorize`,
      token_endpoint: `${issuer()}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      ...(config.codeChallengeMethods === null ? {} : { code_challenge_methods_supported: config.codeChallengeMethods }),
      ...(config.cimd === null ? {} : { client_id_metadata_document_supported: config.cimd }),
      ...(config.issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
      scopes_supported: ['artifact.read', 'artifact.write'],
    };
  }

  function sendJson(res, status, value, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(value));
  }

  function refuse(res, where, reason) {
    problems.push({ where, reason });
    if (where === 'authorize') {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end(`Bad authorization request: ${reason}`);
    }
    return sendJson(res, 400, { error: 'invalid_grant', error_description: reason });
  }

  function authorize(res, url) {
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri') ?? '';
    if (q.get('response_type') !== 'code') return refuse(res, 'authorize', 'response_type is not "code"');
    if (!/^https:\/\/[^/]+\/.+/.test(q.get('client_id') ?? '')) return refuse(res, 'authorize', 'client_id is not an https address with a path');
    if (!/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirectUri)) return refuse(res, 'authorize', 'redirect_uri is not a loopback callback address');
    if (!/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '')) return refuse(res, 'authorize', 'code_challenge is not 43 base64url characters');
    if (q.get('code_challenge_method') !== 'S256') return refuse(res, 'authorize', 'code_challenge_method is not "S256"');
    if (!q.get('state')) return refuse(res, 'authorize', 'there is no state');
    if (!q.get('resource')) return refuse(res, 'authorize', 'there is no resource');

    const target = new URL(redirectUri);
    if (config.authorizeError) {
      target.searchParams.set('error', config.authorizeError);
      target.searchParams.set('error_description', 'The person said no.');
    } else {
      const code = randomBytes(16).toString('hex');
      codes.set(code, {
        challenge: q.get('code_challenge'),
        clientId: q.get('client_id'),
        redirectUri,
        resource: q.get('resource'),
        scope: q.get('scope'),
      });
      target.searchParams.set('code', code);
    }
    target.searchParams.set('state', config.stateValue ?? q.get('state'));
    if (config.sendIss) target.searchParams.set('iss', config.issValue ?? issuer());
    res.writeHead(302, { Location: target.href });
    return res.end();
  }

  function issue(res, grant) {
    const accessToken = `at-${randomBytes(12).toString('hex')}`;
    accessTokens.add(accessToken);
    const body = { access_token: accessToken, token_type: config.tokenType, expires_in: 3600 };
    if (grant.scope) body.scope = grant.scope;
    if (config.refreshTokens && (grant.fresh || config.rotateRefreshTokens)) {
      const refreshToken = `rt-${randomBytes(12).toString('hex')}`;
      refreshTokens.set(refreshToken, { clientId: grant.clientId, resource: grant.resource, scope: grant.scope, accessToken });
      body.refresh_token = refreshToken;
    }
    return sendJson(res, 200, body);
  }

  function token(res, form) {
    if (config.tokenBody !== null) {
      res.writeHead(config.tokenStatus ?? 200, { 'Content-Type': 'application/json' });
      return res.end(config.tokenBody);
    }
    if (config.tokenError) return sendJson(res, config.tokenStatus ?? 400, { error: config.tokenError, error_description: 'The server refused the request.' });
    const grantType = form.get('grant_type');
    if (grantType === 'authorization_code') {
      const grant = codes.get(form.get('code') ?? '');
      if (!grant) return refuse(res, 'token', 'the code is not known or was used before');
      codes.delete(form.get('code'));
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '', 'ascii').digest('base64url');
      if (challenge !== grant.challenge) return refuse(res, 'token', 'code_verifier does not agree with code_challenge');
      if (form.get('client_id') !== grant.clientId) return refuse(res, 'token', 'client_id is different');
      if (form.get('redirect_uri') !== grant.redirectUri) return refuse(res, 'token', 'redirect_uri is different');
      if (form.get('resource') !== grant.resource) return refuse(res, 'token', 'resource is different');
      return issue(res, { ...grant, fresh: true });
    }
    if (grantType === 'refresh_token') {
      const refreshToken = form.get('refresh_token') ?? '';
      const grant = refreshTokens.get(refreshToken);
      if (!grant) return refuse(res, 'token', 'the refresh token is not known');
      if (form.get('client_id') !== grant.clientId) return refuse(res, 'token', 'client_id is different');
      if (form.get('resource') !== grant.resource) return refuse(res, 'token', 'resource is different');
      accessTokens.delete(grant.accessToken);
      if (config.rotateRefreshTokens) refreshTokens.delete(refreshToken);
      return issue(res, { ...grant, fresh: false });
    }
    return sendJson(res, 400, { error: 'unsupported_grant_type' });
  }

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', origin);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: { ...req.headers }, body: bodyText });

      if (req.method === 'GET' && url.pathname === metadataPath()) {
        if (config.metadataRedirect) {
          res.writeHead(302, { Location: config.metadataRedirect });
          return res.end();
        }
        if (config.metadataBody !== null) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(config.metadataBody);
        }
        return sendJson(res, 200, metadata());
      }
      if (req.method === 'GET' && url.pathname === `${config.issuerPath}/authorize`) return authorize(res, url);
      if (req.method === 'POST' && url.pathname === `${config.issuerPath}/token`) return token(res, new URLSearchParams(bodyText));
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found.');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;

  return {
    origin,
    get issuer() {
      return issuer();
    },
    config,
    requests,
    accessTokens,
    problems,
    count: (path) => requests.filter((request) => request.path === path).length,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A sign-in driver for the self tests: it does what a browser does. It opens the authorization address, and
 * follows the redirect to the loopback listener of the suite.
 */
export async function browserDriver({ authorizeUrl }) {
  const first = await fetch(authorizeUrl, { redirect: 'manual' });
  const location = first.headers.get('location');
  await first.arrayBuffer();
  if (first.status !== 302 || !location) throw new Error(`The authorization endpoint answered HTTP ${first.status} with no redirect.`);
  const second = await fetch(location);
  await second.arrayBuffer();
}
