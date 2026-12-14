// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Sign-in to a home as a client that the home did not see before (design section 3; MCP revision 2026-07-28,
// authorization): the 401 challenge, protected resource metadata (RFC 9728), authorization server metadata
// (RFC 8414 and OpenID Connect Discovery), a Client ID Metadata Document as the client identifier, PKCE with S256,
// a redirect address on a loopback listener, resource indicators (RFC 8707), the issuer check (RFC 9207), the
// token request and the refresh request.
//
// Each step is a function that gives a record: what was read, what was sent, what came back, and `problems`,
// a list of sentences for a person. A step does not throw because of what a home sent. `usable` says if the
// sign-in can go on after the step; `ok` says that the step found no problem.
//
// Rules of this module:
// - An address that comes from the home is fetched with no credential and no redirect is followed.
// - An address that comes from the home must be https. http is permitted only on localhost, 127.0.0.1 and [::1], and
//   only when the MCP endpoint itself is http (development).
// - When the MCP endpoint is public, an address that names an IP address that is not public (or localhost) is not
//   used. A host name that resolves to such an IP address is not looked up here: the address is https, thus a server
//   there gets no request unless it has a certificate for that host name.
// - A token, an authorization code and a code verifier are never put in a record. Records show "(present)".

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

import { McpClient, McpTransportError, boundedFetch, parseJson } from './mcp.mjs';
import { isPublicHost } from './public-address.mjs';

export const CONFORMANCE_CLIENT_ID = 'https://portableartifact.org/conformance/client.json';
/** The port on this computer that the suite tries first for the redirect. */
export const CONFORMANCE_REDIRECT_PORT = 49821;
/** The two scopes of the specification (page "Access"). `artifact.write` does not include `artifact.read` (page "How to show an artifact"). */
export const ARTIFACT_SCOPES = Object.freeze(['artifact.read', 'artifact.write']);
export const DEFAULT_PROBE_TOOL = 'artifact_describe';

const REDACTED = '(present)';
const DOCUMENT_MAX_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_LEVELS = 20;
const SECRET_FIELDS = new Set(['access_token', 'refresh_token', 'id_token', 'code', 'code_verifier', 'client_secret']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function base64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

/** Puts "(present)" in place of each secret that occurs in a text. A home can send a secret back in an error. */
function scrub(text, secrets) {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 6) continue;
    out = out.replaceAll(secret, REDACTED).replaceAll(encodeURIComponent(secret.toWellFormed()), REDACTED);
  }
  return out;
}

/** A copy of a JSON value for a record: no secret in it, also not in a deeper level, and a limit on the levels. */
function redact(value, secrets = [], level = 0) {
  if (typeof value === 'string') return scrub(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (level >= MAX_LEVELS) return '(more levels)';
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets, level + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [scrub(key, secrets), SECRET_FIELDS.has(key.toLowerCase()) ? REDACTED : redact(item, secrets, level + 1)]),
  );
}

/** A value from a home, for a message: as JSON (so control characters are escaped), with a limit on its length. */
function show(value, max = 200) {
  let text;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    return '(a value with too many levels)';
  }
  // JSON does not escape the control characters U+007F to U+009F, and a terminal can act on them.
  text = text.replace(/[\u007f-\u009f]/g, ' ');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/** A string from a home, for a record: no control characters, with a limit on its length. */
function clean(text, max) {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, max);
}

function endpointAllowsHttp(endpoint) {
  try {
    return new URL(endpoint).protocol === 'http:';
  } catch {
    return false;
  }
}

function endpointIsPublic(endpoint) {
  try {
    return isPublicHost(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

/**
 * Checks an address that a home gave before the suite uses it.
 * -> { url (a URL object or null), problem (null or a sentence) }
 */
export function checkAddress(value, { allowHttp = false, publicOnly = false, what = 'The address' } = {}) {
  if (typeof value !== 'string' || value === '') return { url: null, problem: `${what} is not a string.` };
  // The URL parser removes or encodes these, so the address that is used would not be the address that was given.
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(value)) return { url: null, problem: `${what} ${show(value)} has a space, a control character or a backslash.` };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { url: null, problem: `${what} ${show(value)} is not an absolute address.` };
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    return { url: null, problem: `${what} ${show(value)} is not an https address.` };
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    return { url: null, problem: `${what} ${show(value)} is not an https address. A home in development can use http only on localhost, 127.0.0.1 or [::1].` };
  }
  if (url.username !== '' || url.password !== '') {
    return { url: null, problem: `${what} contains a user name or a password.` };
  }
  if (publicOnly && !isPublicHost(url.hostname)) {
    return { url: null, problem: `${what} ${show(value)} is not a public address, but the MCP endpoint is public. A client must not send a request to it.` };
  }
  return { url, problem: null };
}

/** A new PKCE pair. -> { verifier, challenge, method: 'S256' } */
export function createPkce() {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: pkceChallenge(verifier), method: 'S256' };
}

/** The S256 code challenge of a code verifier (RFC 7636). */
export function pkceChallenge(verifier) {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

/**
 * The well-known addresses of the protected resource metadata of an MCP endpoint, in the order MCP gives:
 * at the path of the endpoint, then at the root. -> [ { url, source } ]
 */
export function protectedResourceMetadataUrls(endpoint) {
  const url = new URL(endpoint);
  const list = [];
  // RFC 9728 (section 3.1) removes only the slash that comes directly after the host.
  const path = url.pathname === '/' ? '' : url.pathname;
  if (path !== '' || url.search !== '') {
    list.push({ url: `${url.origin}/.well-known/oauth-protected-resource${path}${url.search}`, source: 'well-known-path' });
  }
  list.push({ url: `${url.origin}/.well-known/oauth-protected-resource`, source: 'well-known-root' });
  return list;
}

/**
 * The well-known addresses of the metadata of an authorization server, in the order MCP gives
 * (RFC 8414, then OpenID Connect Discovery). -> [ { url, source } ]
 */
export function authorizationServerMetadataUrls(issuer) {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '') {
    return [
      { url: `${url.origin}/.well-known/oauth-authorization-server`, source: 'oauth' },
      { url: `${url.origin}/.well-known/openid-configuration`, source: 'openid' },
    ];
  }
  return [
    { url: `${url.origin}/.well-known/oauth-authorization-server${path}`, source: 'oauth-path-inserted' },
    { url: `${url.origin}/.well-known/openid-configuration${path}`, source: 'openid-path-inserted' },
    { url: `${url.origin}${path}/.well-known/openid-configuration`, source: 'openid-path-appended' },
  ];
}

/**
 * GET of one JSON document from an address that a home gave. No credential, no redirect.
 * -> { url, status, contentType, location, document, problem }   status 0 means that no answer came.
 */
export async function fetchDocument(url, { fetch: fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DOCUMENT_MAX_BYTES } = {}) {
  const attempt = { url, status: 0, contentType: null, location: null, document: null, problem: null };
  let answer;
  try {
    answer = await boundedFetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      timeoutMs,
      maxBytes,
      fetch: fetchImpl,
    });
  } catch (error) {
    if (!(error instanceof McpTransportError)) throw error;
    attempt.problem = error.message;
    return attempt;
  }
  attempt.status = answer.status;
  attempt.contentType = answer.headers.get('content-type');
  if (answer.status >= 300 && answer.status < 400) {
    attempt.location = answer.headers.get('location');
    attempt.problem = `The answer is a redirect (HTTP ${answer.status}). The suite does not follow a redirect from this address.`;
    return attempt;
  }
  if (answer.status !== 200) {
    attempt.problem = `The answer is HTTP ${answer.status}, not 200.`;
    return attempt;
  }
  if (answer.tooLarge) {
    attempt.problem = `The document is larger than ${maxBytes} bytes.`;
    return attempt;
  }
  let parsed;
  try {
    parsed = parseJson(new TextDecoder('utf-8', { fatal: true }).decode(answer.bytes));
  } catch {
    attempt.problem = 'The body is not JSON in UTF-8, or it has too many levels.';
    return attempt;
  }
  if (!isObject(parsed)) {
    attempt.problem = 'The document is not a JSON object.';
    return attempt;
  }
  attempt.document = parsed;
  return attempt;
}

/**
 * Step 1. Sends one tool call with no access token and reads the challenge.
 * -> { ok, usable, problems, status, wwwAuthenticate, resourceMetadata, scope, error, tool }
 * The specification (page "Access") says that such a call gets HTTP 401 with WWW-Authenticate and resource_metadata.
 * `usable` is false only when no HTTP answer came: the sign-in can go on from the well-known addresses.
 */
export async function readChallenge({ endpoint, revision = 'baseline', tool = DEFAULT_PROBE_TOOL, args, fetch: fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const step = {
    ok: false,
    usable: true,
    problems: [],
    tool,
    status: 0,
    wwwAuthenticate: null,
    resourceMetadata: null,
    scope: null,
    error: null,
  };
  const callArgs = args ?? { id: new URL('/conformance-sign-in-probe', endpoint).href };
  let answer;
  try {
    const client = new McpClient({ endpoint, revision, token: null, timeoutMs, fetch: fetchImpl });
    answer = await client.callTool(tool, callArgs);
  } catch (error) {
    if (!(error instanceof McpTransportError)) throw error;
    step.usable = false;
    step.problems.push(error.message);
    return step;
  }
  step.status = answer.http.status;
  step.wwwAuthenticate = answer.http.wwwAuthenticate;
  const challenge = answer.http.wwwAuthenticate;
  if (answer.http.status !== 401) {
    step.problems.push(
      `The home answered a "${tool}" call that has no access token with HTTP ${answer.http.status}. ` +
        'The specification (page "Access") says that the answer is HTTP 401 with a WWW-Authenticate header.',
    );
  }
  if (challenge === null) {
    step.problems.push('The answer has no WWW-Authenticate header. The specification (page "Access") says that the 401 answer has one, with resource_metadata.');
  } else {
    if (challenge.scheme.toLowerCase() !== 'bearer') {
      step.problems.push(`The WWW-Authenticate header has the scheme ${show(challenge.scheme, 60)}, not "Bearer".`);
    }
    if (typeof challenge.params.resource_metadata === 'string' && challenge.params.resource_metadata !== '') {
      step.resourceMetadata = challenge.params.resource_metadata;
    } else {
      step.problems.push('The WWW-Authenticate header has no resource_metadata parameter. The specification (page "Access") says that it has one.');
    }
    if (typeof challenge.params.scope === 'string' && challenge.params.scope.trim() !== '') step.scope = challenge.params.scope.trim();
    if (typeof challenge.params.error === 'string') step.error = challenge.params.error;
  }
  step.ok = step.problems.length === 0;
  return step;
}

/**
 * Step 2. Reads the protected resource metadata (RFC 9728): from the address in the challenge when there is one,
 * then from the well-known address at the path of the endpoint, then from the well-known address at the root.
 * -> { ok, usable, problems, url, source, document, attempts, resource, authorizationServers, scopesSupported }
 * `attempts` has each address that was tried, in order: { url, source, status, problem, ... }.
 */
export async function fetchProtectedResourceMetadata({ endpoint, resourceMetadata = null, fetch: fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const allowHttp = endpointAllowsHttp(endpoint);
  const publicOnly = endpointIsPublic(endpoint);
  const step = {
    ok: false,
    usable: false,
    problems: [],
    url: null,
    source: null,
    document: null,
    attempts: [],
    resource: endpoint,
    authorizationServers: [],
    scopesSupported: null,
  };
  const candidates = [];
  if (resourceMetadata !== null && resourceMetadata !== undefined) candidates.push({ url: resourceMetadata, source: 'challenge' });
  candidates.push(...protectedResourceMetadataUrls(endpoint));

  for (const candidate of candidates) {
    if (step.attempts.some((attempt) => attempt.url === candidate.url)) continue;
    const checked = checkAddress(candidate.url, { allowHttp, publicOnly, what: 'The address of the protected resource metadata' });
    if (checked.problem !== null) {
      step.attempts.push({ url: clean(String(candidate.url), 200), source: candidate.source, status: 0, document: null, problem: checked.problem });
      if (candidate.source === 'challenge') step.problems.push(`${checked.problem} The suite did not fetch it.`);
      continue;
    }
    const attempt = { source: candidate.source, ...(await fetchDocument(candidate.url, { fetch: fetchImpl, timeoutMs })) };
    step.attempts.push(attempt);
    if (attempt.document !== null) {
      step.url = candidate.url;
      step.source = candidate.source;
      step.document = attempt.document;
      break;
    }
    if (candidate.source === 'challenge') {
      step.problems.push(`The address in resource_metadata (${clean(String(candidate.url), 300)}) did not give the protected resource metadata. ${attempt.problem}`);
    }
  }

  if (step.document === null) {
    step.problems.push(
      'The suite found no protected resource metadata (RFC 9728). It tried: ' +
        step.attempts.map((attempt) => `${attempt.url} (${attempt.problem})`).join('; '),
    );
    return step;
  }

  const document = step.document;
  let usable = true;
  if (document.resource !== endpoint) {
    usable = false;
    step.problems.push(
      `The "resource" of the protected resource metadata is ${show(document.resource)}, but the MCP endpoint is ${show(endpoint)}. ` +
        'RFC 9728 (section 3.3) says that they are identical; if not, a client does not use the document.',
    );
  }
  const servers = Array.isArray(document.authorization_servers) ? document.authorization_servers.filter((item) => typeof item === 'string' && item !== '') : [];
  if (servers.length === 0) {
    usable = false;
    step.problems.push('The protected resource metadata has no "authorization_servers" list with a minimum of one entry. MCP says that it has one.');
  }
  step.authorizationServers = servers;
  if (Array.isArray(document.scopes_supported)) {
    step.scopesSupported = document.scopes_supported.filter((item) => typeof item === 'string' && item !== '');
  }
  step.usable = usable;
  step.ok = step.problems.length === 0;
  return step;
}

/**
 * Step 3. Reads the metadata of the authorization server and checks it.
 * -> { ok, usable, problems, issuer, url, source, document, attempts, checks }
 * checks = { issuerMatches, authorizationEndpoint, tokenEndpoint, s256, clientIdMetadataDocument,
 *            responseTypeCode, issParameterSupported }
 * `usable` is false when the issuer is different, when S256 is not listed, when
 * client_id_metadata_document_supported is not true, or when an endpoint is missing.
 */
export async function fetchAuthorizationServerMetadata({ issuer, endpoint = null, allowHttp, fetch: fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const publicOnly = endpoint !== null && endpointIsPublic(endpoint);
  const httpAllowed = allowHttp ?? (endpoint !== null && endpointAllowsHttp(endpoint));
  const step = {
    ok: false,
    usable: false,
    problems: [],
    issuer,
    url: null,
    source: null,
    document: null,
    attempts: [],
    checks: {
      issuerMatches: false,
      authorizationEndpoint: false,
      tokenEndpoint: false,
      s256: false,
      clientIdMetadataDocument: false,
      responseTypeCode: false,
      issParameterSupported: false,
    },
  };
  const checked = checkAddress(issuer, { allowHttp: httpAllowed, publicOnly, what: 'The authorization server identifier' });
  if (checked.problem !== null) {
    step.problems.push(`${checked.problem} The suite did not fetch its metadata.`);
    return step;
  }
  if (/[?#]/.test(issuer)) {
    step.problems.push(`The authorization server identifier ${show(issuer)} has a query or a fragment. RFC 8414 does not permit that.`);
    return step;
  }

  for (const candidate of authorizationServerMetadataUrls(issuer)) {
    const attempt = { source: candidate.source, ...(await fetchDocument(candidate.url, { fetch: fetchImpl, timeoutMs })) };
    step.attempts.push(attempt);
    if (attempt.document !== null) {
      step.url = candidate.url;
      step.source = candidate.source;
      step.document = attempt.document;
      break;
    }
  }
  if (step.document === null) {
    step.problems.push(
      `The suite found no authorization server metadata for ${show(issuer)} (RFC 8414 or OpenID Connect Discovery). It tried: ` +
        step.attempts.map((attempt) => `${attempt.url} (${attempt.problem})`).join('; '),
    );
    return step;
  }

  const document = step.document;
  const checks = step.checks;
  checks.issuerMatches = document.issuer === issuer;
  if (!checks.issuerMatches) {
    step.problems.push(
      `The "issuer" of the document at ${step.url} is ${show(document.issuer)}, but the protected resource metadata names ${show(issuer)}. ` +
        'MCP (authorization server discovery) says that they are identical; if not, a client does not use the document.',
    );
  }
  for (const [field, key] of [
    ['authorization_endpoint', 'authorizationEndpoint'],
    ['token_endpoint', 'tokenEndpoint'],
  ]) {
    const address = checkAddress(document[field], { allowHttp: httpAllowed, publicOnly, what: `"${field}" of the authorization server metadata` });
    const problem = address.problem ?? (document[field].includes('#') ? `"${field}" of the authorization server metadata has a fragment. OAuth 2.1 does not permit that.` : null);
    checks[key] = problem === null;
    if (problem !== null) step.problems.push(problem);
  }
  const methods = document.code_challenge_methods_supported;
  checks.s256 = Array.isArray(methods) && methods.includes('S256');
  if (!checks.s256) {
    step.problems.push(
      Array.isArray(methods)
        ? `"code_challenge_methods_supported" is ${show(methods)}: it does not list "S256". The specification (page "Access") says that sign-in uses PKCE with S256.`
        : 'The authorization server metadata has no "code_challenge_methods_supported". MCP says that a client then does not go on. The specification (page "Access") says that sign-in uses PKCE with S256.',
    );
  }
  checks.clientIdMetadataDocument = document.client_id_metadata_document_supported === true;
  if (!checks.clientIdMetadataDocument) {
    step.problems.push(
      '"client_id_metadata_document_supported" is not true in the authorization server metadata. ' +
        'The specification (page "Access") says that the authorization server of a home accepts Client ID Metadata Documents and advertises that. ' +
        'To run the other tests against this home, give the suite an access token.',
    );
  }
  checks.responseTypeCode = Array.isArray(document.response_types_supported) && document.response_types_supported.includes('code');
  checks.issParameterSupported = document.authorization_response_iss_parameter_supported === true;
  step.usable = checks.issuerMatches && checks.authorizationEndpoint && checks.tokenEndpoint && checks.s256 && checks.clientIdMetadataDocument;
  step.ok = step.problems.length === 0;
  return step;
}

/**
 * Which scope to ask for (MCP, "Scope Selection Strategy"): the scope of the challenge; if there is none, each
 * entry of scopes_supported of the protected resource metadata; if there is none, no scope parameter.
 * `needed` has scopes that the caller must have too: each one that the challenge does not name is added, unless
 * scopes_supported shows that the server does not know it. The call that draws the challenge only reads, thus its
 * challenge can name artifact.read alone, and artifact.write does not include artifact.read (page "How to show an artifact").
 * -> { scope (a string or null), source: 'option' | 'challenge' | 'scopes_supported' | 'none' }
 */
export function selectScope({ scope = null, challengeScope = null, scopesSupported = null, needed = [] } = {}) {
  if (typeof scope === 'string' && scope.trim() !== '') return { scope: scope.trim(), source: 'option' };
  if (typeof challengeScope === 'string' && challengeScope.trim() !== '') {
    const names = new Set(challengeScope.trim().split(/ +/));
    for (const name of needed) if (!Array.isArray(scopesSupported) || scopesSupported.includes(name)) names.add(name);
    return { scope: [...names].join(' '), source: 'challenge' };
  }
  if (Array.isArray(scopesSupported) && scopesSupported.length > 0) return { scope: scopesSupported.join(' '), source: 'scopes_supported' };
  return { scope: null, source: 'none' };
}

/**
 * Step 4. Builds the authorization request.
 * -> { url, endpoint, params, state, verifier, scopeSource }
 * params = { response_type, client_id, redirect_uri, code_challenge, code_challenge_method, state, resource, scope? }
 * Keep `verifier` out of reports: it is a secret until the token request.
 */
export function buildAuthorizationRequest({ authorizationEndpoint, clientId = CONFORMANCE_CLIENT_ID, redirectUri, resource, scope = null, scopeSource = scope ? 'option' : 'none', state, pkce } = {}) {
  const pair = pkce ?? createPkce();
  const stateValue = state ?? base64url(randomBytes(24));
  const params = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: pair.challenge,
    code_challenge_method: 'S256',
    state: stateValue,
    resource,
  };
  if (typeof scope === 'string' && scope !== '') params.scope = scope;
  const url = new URL(authorizationEndpoint);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return { url: url.href, endpoint: authorizationEndpoint, params, state: stateValue, verifier: pair.verifier, scopeSource };
}

/**
 * Opens the loopback listener for the redirect of the authorization server.
 * -> { redirectUri, port, waitForCallback(timeoutMs), close() }
 * waitForCallback gives { url, params, duplicates } (params is a plain object; duplicates lists the names that came
 * more than one time) for the first request to the callback path, or null when none came in time.
 */
export async function startLoopbackListener({ host = '127.0.0.1', port = 0, path = '/callback' } = {}) {
  let deliver;
  const arrived = new Promise((resolve) => {
    deliver = resolve;
  });
  let received = false;
  let closed = false;
  const hostInUrl = host.includes(':') ? `[${host}]` : host;
  const server = createServer((req, res) => {
    // Each program on this computer, and each page in the browser, can send a request here: a target that is not
    // a path (for example "*") must not stop the suite.
    let url = null;
    try {
      if (req.url.startsWith('/')) url = new URL(`http://${hostInUrl}${req.url}`);
    } catch {
      url = null;
    }
    const headers = {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    };
    if (req.method !== 'GET' || url === null || url.pathname !== path) {
      res.writeHead(404, headers);
      res.end('Not found.\n');
      return;
    }
    res.writeHead(200, headers);
    res.end('The conformance suite received the answer of the sign-in. You can close this window.\n');
    if (!received) {
      received = true;
      deliver(readCallback(url));
    }
  });
  server.maxHeadersCount = 100;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const actualPort = server.address().port;
  const waits = new Set();
  return {
    redirectUri: `http://${hostInUrl}:${actualPort}${path}`,
    port: actualPort,
    async waitForCallback(timeoutMs = 300_000) {
      if (closed && !received) return null; // no timer: it would keep the process alive
      const wait = { timer: null, stop: null };
      const timeout = new Promise((resolve) => {
        wait.stop = () => resolve(null);
        wait.timer = setTimeout(wait.stop, timeoutMs);
      });
      waits.add(wait);
      try {
        return await Promise.race([arrived, timeout]);
      } finally {
        clearTimeout(wait.timer);
        waits.delete(wait);
      }
    },
    /** Closes the listener. Each wait that is still open ends with null. */
    async close() {
      closed = true;
      for (const wait of waits) {
        clearTimeout(wait.timer);
        wait.stop();
      }
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function readCallback(url) {
  const names = [...url.searchParams.keys()];
  return {
    url: url.pathname + url.search,
    params: Object.fromEntries(url.searchParams),
    duplicates: [...new Set(names.filter((name, index) => names.indexOf(name) !== index))],
  };
}

function callbackFromDriver(value, redirectUri) {
  const text = typeof value === 'string' ? value : value instanceof URL ? value.href : isObject(value) ? (value.redirectUrl ?? value.callbackUrl ?? null) : null;
  if (typeof text !== 'string') return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const expected = new URL(redirectUri);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) return null;
  return readCallback(url);
}

/**
 * Step 5. Lets a person or a driver complete the sign-in and waits for the redirect.
 * mode 'manual': print(line) shows the address for a person to open.
 * mode 'driver': driver({ authorizeUrl, user }) does the sign-in. The redirect comes to the listener, or the
 *                driver gives the redirect address back (a string, a URL, or { redirectUrl }).
 * -> { ok, usable, problems, mode, via, received, params }   (`params` shows "(present)" for the code)
 *    and, not for reports, `secret: { params, duplicates }` with the real values.
 */
export async function completeAuthorization({ authorizeUrl, listener, mode = 'manual', driver = null, user = 'a', print, timeoutMs, graceMs = 10_000 } = {}) {
  const step = { ok: false, usable: false, problems: [], mode, via: null, received: false, params: null };
  const limit = timeoutMs ?? (mode === 'driver' ? 120_000 : 300_000);
  let callback = null;
  if (mode === 'driver') {
    if (typeof driver !== 'function') {
      step.problems.push('The sign-in mode is "driver", but there is no driver function.');
      return { ...step, secret: null };
    }
    const fromListener = listener.waitForCallback(limit).then((value) => (value ? { via: 'listener', value } : null));
    let driverError = null;
    const fromDriver = (async () => driver({ authorizeUrl, user }))().then(
      (value) => {
        const given = callbackFromDriver(value, listener.redirectUri);
        if (given) return { via: 'driver', value: given };
        // The driver ended and gave no redirect address: give the redirect a short time to come to the listener.
        return listener.waitForCallback(graceMs).then((late) => (late ? { via: 'listener', value: late } : null));
      },
      (error) => {
        driverError = error;
        return null;
      },
    );
    const first = await Promise.race([fromListener, fromDriver]);
    if (first) {
      callback = first.value;
      step.via = first.via;
    } else if (driverError !== null) {
      // The message can have the redirect address in it, and the code is a secret.
      const message = String(driverError?.message ?? driverError).replace(/([?&#](?:code|access_token|id_token)=)[^&#\s"']*/g, `$1${REDACTED}`);
      step.problems.push(`The sign-in driver failed: ${clean(message, 1000)}`);
    }
  } else {
    const show = print ?? ((line) => process.stderr.write(`${line}\n`));
    show(`Open this address in a browser and sign in as user "${user}":`);
    show(authorizeUrl);
    callback = await listener.waitForCallback(limit);
    if (callback) step.via = 'listener';
  }
  if (!callback) {
    if (step.problems.length === 0) {
      step.problems.push(`No redirect came to ${listener.redirectUri} from the authorization server. The suite waited ${mode === 'driver' ? 'for the driver' : `${limit} ms`}.`);
    }
    return { ...step, secret: null };
  }
  step.received = true;
  step.usable = true;
  step.ok = true;
  step.params = redact(callback.params, [callback.params.code]);
  return { ...step, secret: { params: callback.params, duplicates: callback.duplicates ?? [] } };
}

/**
 * Step 6. Checks the authorization response before the code goes to a token endpoint: `state` is the one that
 * was sent; `iss`, when present, is identical to the recorded issuer; `iss` is present when the metadata says
 * that the server sends it (RFC 9207, as MCP 2026-07-28 applies it); there is a code and no error. A parameter that
 * came more than one time (`duplicates`) is an error in OAuth: the suite does not select one of the values.
 * -> { ok, usable, problems, stateMatches, issPresent, issMatches, issRequired, error, errorDescription, codePresent }
 */
export function checkAuthorizationResponse({ params, state, issuer, issParameterSupported = false, duplicates = [] } = {}) {
  const step = {
    ok: false,
    usable: false,
    problems: [],
    stateMatches: false,
    issPresent: false,
    issMatches: null,
    issRequired: issParameterSupported === true,
    error: null,
    errorDescription: null,
    codePresent: false,
  };
  const given = isObject(params) ? params : {};
  const repeated = ['state', 'iss', 'code', 'error'].filter((name) => duplicates.includes(name));
  if (repeated.length > 0) {
    step.problems.push(`The authorization response has ${repeated.map((name) => `"${name}"`).join(', ')} more than one time. OAuth does not permit that. The suite did not use the response.`);
  }
  step.stateMatches = typeof given.state === 'string' && given.state === state;
  if (!step.stateMatches) {
    step.problems.push(
      typeof given.state === 'string'
        ? 'The "state" of the authorization response is not the value that the suite sent. The suite did not use the response.'
        : 'The authorization response has no "state". The suite sent one, and the server must give it back. The suite did not use the response.',
    );
  }
  step.issPresent = typeof given.iss === 'string';
  if (step.issPresent) {
    step.issMatches = given.iss === issuer;
    if (!step.issMatches) {
      step.problems.push(`The "iss" of the authorization response is ${show(given.iss)}, but the issuer is ${show(issuer)}. The suite did not use the response.`);
    }
  } else if (step.issRequired) {
    step.problems.push(
      'The authorization response has no "iss", but the metadata has authorization_response_iss_parameter_supported: true. MCP says that a client then rejects the response.',
    );
  }
  if (step.problems.length > 0) return step; // On a mismatch a client does not act on, or show, the error fields.

  if (typeof given.error === 'string') {
    step.error = clean(given.error, 200);
    step.errorDescription = typeof given.error_description === 'string' ? clean(given.error_description, 500) : null;
    step.problems.push(`The authorization server answered with the error "${step.error}"${step.errorDescription ? ` (${step.errorDescription})` : ''}.`);
    return step;
  }
  step.codePresent = typeof given.code === 'string' && given.code !== '';
  if (!step.codePresent) {
    step.problems.push('The authorization response has no "code".');
    return step;
  }
  step.usable = true;
  step.ok = true;
  return step;
}

/** The tokens of one sign-in. The values do not show in JSON, in console.log or in an error message. */
export class TokenSet {
  #accessToken;
  #refreshToken;

  constructor({ accessToken, refreshToken = null, tokenType = 'Bearer', expiresIn = null, scope = null } = {}) {
    this.#accessToken = accessToken;
    this.#refreshToken = refreshToken;
    this.tokenType = tokenType;
    this.expiresIn = expiresIn;
    this.scope = scope;
    this.obtainedAt = Date.now();
  }

  get accessToken() {
    return this.#accessToken;
  }

  get refreshToken() {
    return this.#refreshToken;
  }

  get hasRefreshToken() {
    return typeof this.#refreshToken === 'string' && this.#refreshToken !== '';
  }

  toJSON() {
    return {
      accessToken: REDACTED,
      refreshToken: this.hasRefreshToken ? REDACTED : null,
      tokenType: this.tokenType,
      expiresIn: this.expiresIn,
      scope: this.scope,
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.toJSON();
  }
}

async function tokenRequest({ tokenEndpoint, fields, allowHttp, fetch: fetchImpl, timeoutMs, previousRefreshToken = null }) {
  const step = {
    ok: false,
    usable: false,
    problems: [],
    url: tokenEndpoint,
    sent: redact(fields),
    status: 0,
    contentType: null,
    cacheControl: null,
    body: null,
    error: null,
    errorDescription: null,
    tokenType: null,
    expiresIn: null,
    scope: null,
    hasAccessToken: false,
    hasRefreshToken: false,
    missingScopes: [],
  };
  const checked = checkAddress(tokenEndpoint, { allowHttp, publicOnly: endpointIsPublic(fields.resource), what: 'The token endpoint' });
  if (checked.problem !== null) {
    step.problems.push(`${checked.problem} The suite did not send the request.`);
    return { step, tokens: null };
  }
  let answer;
  try {
    answer = await boundedFetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(fields).toString(),
      timeoutMs,
      maxBytes: DOCUMENT_MAX_BYTES,
      fetch: fetchImpl,
    });
  } catch (error) {
    if (!(error instanceof McpTransportError)) throw error;
    step.problems.push(error.message);
    return { step, tokens: null };
  }
  step.status = answer.status;
  step.contentType = answer.headers.get('content-type');
  step.cacheControl = answer.headers.get('cache-control');
  let body = null;
  if (!answer.tooLarge) {
    try {
      const parsed = parseJson(new TextDecoder('utf-8', { fatal: true }).decode(answer.bytes));
      if (isObject(parsed)) body = parsed;
    } catch {
      body = null;
    }
  }
  // What the record gets: the body with no secret in it, in each field (a home can repeat a secret in a message).
  let safe = {};
  if (body !== null) {
    safe = redact(body, [fields.code, fields.code_verifier, fields.refresh_token, body.access_token, body.refresh_token, body.id_token]);
    step.body = safe;
    if (typeof safe.error === 'string') step.error = clean(safe.error, 200);
    if (typeof safe.error_description === 'string') step.errorDescription = clean(safe.error_description, 500);
  }
  if (answer.status >= 300 && answer.status < 400) {
    step.problems.push(`The token endpoint answered with a redirect (HTTP ${answer.status}). The suite does not follow it.`);
    return { step, tokens: null };
  }
  if (answer.status !== 200) {
    step.problems.push(
      `The token endpoint answered HTTP ${answer.status}` +
        (step.error ? ` with the error "${step.error}"${step.errorDescription ? ` (${step.errorDescription})` : ''}.` : '.'),
    );
    return { step, tokens: null };
  }
  if (answer.tooLarge) {
    step.problems.push(`The token endpoint answered HTTP 200, but the body is larger than ${DOCUMENT_MAX_BYTES} bytes.`);
    return { step, tokens: null };
  }
  if (body === null) {
    step.problems.push('The token endpoint answered HTTP 200, but the body is not a JSON object.');
    return { step, tokens: null };
  }
  step.hasAccessToken = typeof body.access_token === 'string' && body.access_token !== '';
  step.hasRefreshToken = typeof body.refresh_token === 'string' && body.refresh_token !== '';
  step.tokenType = typeof body.token_type === 'string' ? body.token_type : null;
  step.expiresIn = typeof body.expires_in === 'number' ? body.expires_in : null;
  step.scope = typeof body.scope === 'string' ? body.scope : null;
  if (!step.hasAccessToken) step.problems.push('The token response has no "access_token".');
  else if (!/^[\x21-\x7e]+$/.test(body.access_token)) {
    step.problems.push('The "access_token" of the token response has a character that cannot go in an Authorization header.');
  }
  if (step.tokenType === null || step.tokenType.toLowerCase() !== 'bearer') {
    step.problems.push(`The "token_type" of the token response is ${show(safe.token_type)}, not "Bearer".`);
    step.tokenType = typeof safe.token_type === 'string' ? safe.token_type : null;
  }
  if (step.problems.length > 0) return { step, tokens: null };
  step.usable = true;
  step.ok = true;
  const tokens = new TokenSet({
    accessToken: body.access_token,
    refreshToken: step.hasRefreshToken ? body.refresh_token : previousRefreshToken,
    tokenType: step.tokenType,
    expiresIn: step.expiresIn,
    scope: step.scope,
  });
  return { step, tokens };
}

/**
 * Step 7. Exchanges the code at the token endpoint, with the code verifier and the resource.
 * -> { step, tokens }   step = { ok, usable, problems, url, sent, status, contentType, cacheControl, body, error,
 *                                errorDescription, tokenType, expiresIn, scope, hasAccessToken, hasRefreshToken }
 * step.missingScopes (from signIn only) lists the scopes that the suite asked for and that `scope` does not have.
 * `sent` and `body` show "(present)" in place of each secret. `tokens` is a TokenSet, or null.
 */
export async function exchangeCode({ tokenEndpoint, code, verifier, clientId = CONFORMANCE_CLIENT_ID, redirectUri, resource, allowHttp = false, fetch: fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return tokenRequest({
    tokenEndpoint,
    fields: {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      // A test of the rule for "resource" sends a request that has none.
      ...(resource === undefined ? {} : { resource }),
    },
    allowHttp,
    fetch: fetchImpl,
    timeoutMs,
  });
}

/**
 * Gets a new access token with a refresh token. The refresh token goes only to `tokenEndpoint`.
 * -> { step, tokens }   as exchangeCode. When the answer has no new refresh token, `tokens` keeps the old one.
 */
export async function refreshTokens({ tokenEndpoint, refreshToken, clientId = CONFORMANCE_CLIENT_ID, resource, scope = null, allowHttp = false, fetch: fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const fields = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, resource };
  if (typeof scope === 'string' && scope !== '') fields.scope = scope;
  return tokenRequest({ tokenEndpoint, fields, allowHttp, fetch: fetchImpl, timeoutMs, previousRefreshToken: refreshToken });
}

// The conformance client document names loopback addresses with no port. An authorization server must permit any port
// of a loopback address (RFC 8252, section 7.3). The suite asks for one fixed port first: an operator can then see
// which address it uses, and an earlier copy of the document names that port.
async function openListener(options, clientId) {
  if (options.port === undefined && clientId === CONFORMANCE_CLIENT_ID) {
    try {
      return await startLoopbackListener({ ...options, port: CONFORMANCE_REDIRECT_PORT });
    } catch {
      // The port is in use: a free port.
    }
  }
  return startLoopbackListener(options);
}

/**
 * The full sign-in.
 *
 * @param {object} options
 * @param {string} options.endpoint         The MCP endpoint of the home. It is also the `resource`.
 * @param {'baseline'|'legacy'} [options.revision]   The MCP revision of the call that gets the challenge.
 * @param {string} [options.clientId]       The address of the Client ID Metadata Document.
 * @param {string} [options.user]           'a' or 'b': the person who signs in.
 * @param {Function} [options.driver]       async ({ authorizeUrl, user }) => ...   Without it, a person signs in.
 * @param {'manual'|'driver'} [options.mode]
 * @param {Function} [options.print]        (line) => void, for the manual mode. Default: standard error.
 * @param {string} [options.scope]          The scope to ask for, in place of the selection that MCP gives.
 * @param {object} [options.probe]          { tool, args }: the tool call that gets the 401 challenge.
 * @param {Function} [options.selectAuthorizationServer]   (list) => issuer. Default: the first.
 * @param {object} [options.listener]       { host, port, path } of the loopback listener. With no port and the
 *                                          conformance client: port 49821; a free port when
 *                                          that one is in use.
 * @param {number} [options.timeoutMs]      Time limit of each HTTP request.
 * @param {number} [options.signInTimeoutMs]   How long to wait for the redirect.
 * @param {Function} [options.fetch]
 *
 * -> { ok, failedStep, problems, steps, tokens, resource, clientId, issuer, redirectUri, tokenEndpoint, refresh }
 * steps = { challenge, resourceMetadata, authorizationServer, authorizationRequest, callback,
 *           authorizationResponse, token }   (a step that was not reached is absent)
 * problems  each problem of each step, with the name of the step in front.
 * ok        true when the sign-in gave an access token. A sign-in can be ok and still have problems (for example
 *           a challenge with no resource_metadata): a conformance test reads `steps`.
 * tokens    a TokenSet (tokens.accessToken, tokens.refreshToken), or null.
 * refresh   async () => { step, tokens }, when there is a refresh token; it also replaces `tokens` of this result.
 *           Two calls at the same time make one request: a refresh token can be good for one use only.
 */
export async function signIn({
  endpoint,
  revision = 'baseline',
  clientId = CONFORMANCE_CLIENT_ID,
  user = 'a',
  driver = null,
  mode = driver ? 'driver' : 'manual',
  print,
  scope = null,
  probe = {},
  selectAuthorizationServer = (list) => list[0],
  listener: listenerOptions = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signInTimeoutMs,
  graceMs,
  fetch: fetchImpl,
} = {}) {
  const resource = String(endpoint);
  const allowHttp = endpointAllowsHttp(resource);
  const result = {
    ok: false,
    failedStep: null,
    problems: [],
    steps: {},
    tokens: null,
    resource,
    clientId,
    issuer: null,
    redirectUri: null,
    tokenEndpoint: null,
    refresh: null,
  };
  const record = (name, step) => {
    result.steps[name] = step;
    for (const problem of step.problems) result.problems.push(`${name}: ${problem}`);
    if (!step.usable) result.failedStep = name;
    return step.usable;
  };

  const challenge = await readChallenge({ endpoint: resource, revision, tool: probe.tool, args: probe.args, fetch: fetchImpl, timeoutMs });
  if (!record('challenge', challenge)) return result;

  const resourceMetadata = await fetchProtectedResourceMetadata({ endpoint: resource, resourceMetadata: challenge.resourceMetadata, fetch: fetchImpl, timeoutMs });
  if (!record('resourceMetadata', resourceMetadata)) return result;

  const issuer = selectAuthorizationServer(resourceMetadata.authorizationServers);
  result.issuer = issuer;
  const authorizationServer = await fetchAuthorizationServerMetadata({ issuer, endpoint: resource, allowHttp, fetch: fetchImpl, timeoutMs });
  if (!record('authorizationServer', authorizationServer)) return result;
  const metadata = authorizationServer.document;
  result.tokenEndpoint = metadata.token_endpoint;

  const listener = await openListener(listenerOptions, clientId);
  result.redirectUri = listener.redirectUri;
  try {
    const chosen = selectScope({ scope, challengeScope: challenge.scope, scopesSupported: resourceMetadata.scopesSupported, needed: ARTIFACT_SCOPES });
    const request = buildAuthorizationRequest({
      authorizationEndpoint: metadata.authorization_endpoint,
      clientId,
      redirectUri: listener.redirectUri,
      resource,
      scope: chosen.scope,
      scopeSource: chosen.source,
    });
    record('authorizationRequest', {
      ok: true,
      usable: true,
      problems: [],
      url: request.url,
      endpoint: request.endpoint,
      params: request.params,
      scopeSource: request.scopeSource,
    });

    const { secret, ...callback } = await completeAuthorization({
      authorizeUrl: request.url,
      listener,
      mode,
      driver,
      user,
      print,
      timeoutMs: signInTimeoutMs,
      graceMs,
    });
    if (!record('callback', callback)) return result;

    const response = checkAuthorizationResponse({
      params: secret.params,
      duplicates: secret.duplicates,
      state: request.state,
      issuer,
      issParameterSupported: authorizationServer.checks.issParameterSupported,
    });
    if (!record('authorizationResponse', response)) return result;

    const { step, tokens } = await exchangeCode({
      tokenEndpoint: metadata.token_endpoint,
      code: secret.params.code,
      verifier: request.verifier,
      clientId,
      redirectUri: listener.redirectUri,
      resource,
      allowHttp,
      fetch: fetchImpl,
      timeoutMs,
    });
    if (step.usable && step.scope !== null && chosen.scope !== null) {
      const granted = step.scope.split(' ');
      step.missingScopes = chosen.scope.split(' ').filter((name) => !granted.includes(name));
    }
    if (!record('token', step)) return result;
    result.tokens = tokens;
    result.ok = true;
    if (tokens.hasRefreshToken) {
      let running = null;
      const refreshOnce = async () => {
        const refreshed = await refreshTokens({
          tokenEndpoint: metadata.token_endpoint,
          refreshToken: result.tokens.refreshToken,
          clientId,
          resource,
          allowHttp,
          fetch: fetchImpl,
          timeoutMs,
        });
        if (refreshed.tokens !== null) result.tokens = refreshed.tokens;
        return refreshed;
      };
      result.refresh = () => {
        running ??= refreshOnce().finally(() => {
          running = null;
        });
        return running;
      };
    }
    return result;
  } finally {
    await listener.close();
  }
}

/**
 * Loads the module that `--sign-in-driver <module>` names and gives its `signIn` function:
 * async function signIn({ authorizeUrl, user }).
 */
export async function loadSignInDriver(specifier, { cwd = process.cwd() } = {}) {
  // "driver.mjs" with no "./" is a file too, when it is there; if not, it is the name of a package.
  const isPath = specifier.startsWith('.') || specifier.startsWith('/') || /^[A-Za-z]:[\\/]/.test(specifier) || (!/^[a-z][a-z0-9+.-]+:/i.test(specifier) && existsSync(resolvePath(cwd, specifier)));
  const target = isPath ? pathToFileURL(resolvePath(cwd, specifier)).href : specifier;
  const loaded = await import(target);
  const driver = typeof loaded.signIn === 'function' ? loaded.signIn : typeof loaded.default?.signIn === 'function' ? loaded.default.signIn : null;
  if (driver === null) {
    throw new Error(`The sign-in driver module "${specifier}" does not export a function "signIn({ authorizeUrl, user })".`);
  }
  return driver;
}
