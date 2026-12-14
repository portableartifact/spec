// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// A very small authorization server for one scenario of the test home (design, section 3).
//
// It has no users and no password. It gives a code at once to each client that sends a correct request,
// because the data of the test home is not real. It is strict on the points that the specification names: the client
// identifier is the address of a Client ID Metadata Document, PKCE uses S256, and the resource is the MCP
// endpoint of this home, in the authorization request and in the token request.
//
// Each request goes into the log with the facts that a verdict needs. A code, a verifier and a token do not.

import { createHash, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { get as httpsGet } from 'node:https';
import { BlockList, isIP } from 'node:net';

import { clean } from './log.mjs';
import { SCOPES } from './tools.mjs';

const CODE_LIFE_MS = 5 * 60_000;
const TOKEN_LIFE_S = 3600;
const DOCUMENT_MAX_BYTES = 64 * 1024;
const DOCUMENT_TIMEOUT_MS = 8000;
const MAX_CODES = 500;

const random = () => randomBytes(32).toString('base64url');

// The addresses that are not public (security page, "Addresses that a client must not use").
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');

/** True when an IP address is one that the test home can send a request to. */
export function isPublicIp(ip) {
  const family = isIP(ip);
  if (family === 4) return !NOT_PUBLIC.check(ip, 'ipv4');
  if (family !== 6) return false;
  // Only global unicast, without the documentation, 6to4, Teredo and other special ranges.
  const groups = ip.toLowerCase().split(':');
  const first = parseInt(groups[0] || '0', 16);
  const second = parseInt(groups[1] || '0', 16);
  if (first < 0x2000 || first > 0x3fff || first === 0x2002 || first === 0x3fff) return false;
  return !(first === 0x2001 && (second < 0x200 || second === 0xdb8));
}

/**
 * Gets the document of a client. The rules are those for a request of a home to an address that a caller
 * selected: https only, only to a public IP address (checked when the connection is made), no redirect, no
 * credential, a limit on the size and on the time.
 * -> { status, text }. Throws when no document came back.
 */
export function fetchClientDocument(address) {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) !== 0 && !isPublicIp(literal)) {
      reject(new Error('the address is not public'));
      return;
    }
    const request = httpsGet(
      url,
      {
        headers: { accept: 'application/json' },
        agent: false,
        signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS),
        lookup: (hostname, options, callback) => {
          dnsLookup(hostname, { ...options, all: true }, (error, list) => {
            if (error) return callback(error);
            if (list.length === 0 || list.some((item) => !isPublicIp(item.address))) return callback(new Error('the address is not public'));
            return options.all ? callback(null, list) : callback(null, list[0].address, list[0].family);
          });
        },
      },
      (response) => {
        const parts = [];
        let size = 0;
        response.on('data', (part) => {
          size += part.length;
          if (size > DOCUMENT_MAX_BYTES) request.destroy(new Error('the document is too large'));
          else parts.push(part);
        });
        response.on('end', () => resolve({ status: response.statusCode, text: Buffer.concat(parts).toString('utf8') }));
        response.on('error', reject);
      },
    );
    request.on('error', reject);
  });
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** True when `uri` agrees with a redirect address of the document. A loopback address can have any port. */
export function redirectAgrees(uri, listed) {
  if (!Array.isArray(listed)) return false;
  if (listed.includes(uri)) return true;
  let wanted;
  try {
    wanted = new URL(uri);
  } catch {
    return false;
  }
  if (wanted.protocol !== 'http:' || !LOOPBACK.has(wanted.hostname)) return false;
  return listed.some((item) => {
    try {
      const url = new URL(item);
      return url.protocol === 'http:' && url.hostname === wanted.hostname && url.pathname === wanted.pathname && url.search === wanted.search;
    } catch {
      return false;
    }
  });
}

/** Why a client identifier is not the address of a Client ID Metadata Document, or null. */
export function clientIdProblem(clientId) {
  if (typeof clientId !== 'string' || clientId === '') return 'the request has no client_id';
  let url;
  try {
    url = new URL(clientId);
  } catch {
    return 'the client_id is not an address, thus it is not the address of a Client ID Metadata Document';
  }
  if (url.protocol !== 'https:') return 'the client_id is not an https address';
  if (url.pathname === '/' || url.username || url.password || url.hash) return 'the client_id has no path, or it has a user name, a password or a fragment';
  return null;
}

export class AuthServer {
  /**
   * @param {object} options
   * @param {() => string} options.issuer      The origin of the home.
   * @param {() => string} options.resource    The MCP endpoint of the home.
   * @param {Map<string, object>} options.tokens   Each token that the test home gave (all scenarios).
   * @param {(secret: string) => void} options.addSecret   Called with each value that a report must not show.
   * @param {Function} options.fetchDocument
   * @param {'local'|'public'} [options.mode]  public: each person on the internet can send a request.
   */
  constructor({ issuer, resource, tokens, addSecret, fetchDocument = fetchClientDocument, mode = 'local' }) {
    this.mode = mode;
    this.issuer = issuer;
    this.resource = resource;
    this.tokens = tokens;
    this.addSecret = addSecret;
    this.fetchDocument = fetchDocument;
    this.codes = new Map();
    this.documents = new Map();
  }

  metadata() {
    const issuer = this.issuer();
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...SCOPES],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** -> { state: 'valid' | 'not-valid' | 'not-reached', reason } for the document of a client. */
  async #document(clientId, redirectUri) {
    if (!this.documents.has(clientId)) {
      if (this.documents.size > 50) this.documents.clear();
      let found;
      try {
        const answer = await this.fetchDocument(clientId);
        if (answer.status !== 200) found = { problem: `the address answered HTTP ${Number(answer.status)}` };
        else {
          try {
            found = { document: JSON.parse(answer.text) };
          } catch {
            found = { wrong: 'the document is not JSON' };
          }
        }
      } catch {
        found = { problem: 'no document came back' };
      }
      this.documents.set(clientId, found);
    }
    const { document, problem, wrong } = this.documents.get(clientId);
    if (problem) {
      this.documents.delete(clientId);
      return { state: 'not-reached', reason: problem };
    }
    if (wrong) return { state: 'not-valid', reason: wrong };
    if (document === null || typeof document !== 'object' || Array.isArray(document)) return { state: 'not-valid', reason: 'the document is not a JSON object' };
    if (document.client_id !== clientId) return { state: 'not-valid', reason: 'client_id in the document is not equal to the address of the document' };
    if (typeof document.client_name !== 'string' || document.client_name === '') return { state: 'not-valid', reason: 'the document has no client_name' };
    if (!redirectAgrees(redirectUri, document.redirect_uris)) return { state: 'not-valid', reason: 'the redirect address of the request is not in redirect_uris of the document' };
    return { state: 'valid', reason: null };
  }

  #resourceFact(params) {
    const values = params.getAll('resource');
    if (values.length === 0) return 'absent';
    return values.length === 1 && values[0] === this.resource() ? 'the MCP endpoint' : `different: ${clean(values.join(' '), 200)}`;
  }

  /** GET /authorize */
  async authorize(params, res, entry) {
    const clientId = params.get('client_id');
    const redirectUri = params.get('redirect_uri');
    const facts = {
      step: 'authorize',
      client: 'document address',
      document: null,
      documentProblem: null,
      resource: this.#resourceFact(params),
      pkce: params.get('code_challenge') ? (params.get('code_challenge_method') ?? 'plain (no method)') : 'absent',
      scope: clean(params.get('scope') ?? '', 200) || null,
      error: null,
    };
    facts.pkce = clean(facts.pkce, 40);
    entry.oauth = facts;
    // Before the redirect address is known to belong to the client, an error goes to the person and not to it.
    const page = (code, text) => {
      facts.error = code;
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`The test home cannot continue the sign-in (${code}): ${text}.\n`);
    };
    const clientProblem = clientIdProblem(clientId);
    if (clientProblem !== null) {
      facts.client = clientId ? 'not a document address' : 'absent';
      return page('invalid_client', clientProblem);
    }
    let target;
    try {
      target = new URL(redirectUri ?? '');
    } catch {
      return page('invalid_request', 'the request has no valid redirect_uri');
    }
    if (target.protocol === 'http:' ? !LOOPBACK.has(target.hostname) : target.protocol !== 'https:' && !/^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(target.protocol)) {
      return page('invalid_request', 'the redirect_uri is not an https address, a loopback address or a private-use scheme with a domain name');
    }
    const document = await this.#document(clientId, redirectUri);
    facts.document = document.state;
    facts.documentProblem = document.reason;
    if (document.state === 'not-valid') return page('invalid_client', document.reason);
    // With no document, nobody knows if the redirect address belongs to the client. On the internet, a redirect to it
    // lets each person make a link that goes through this server to any site. On this computer, a client with no network
    // can still do the sign-in.
    if (document.state === 'not-reached' && this.mode === 'public') return page('invalid_client', 'the server could not get the document of the client');

    const back = (fields) => {
      const location = new URL(target);
      for (const [name, value] of Object.entries(fields)) location.searchParams.set(name, value);
      if (params.has('state')) location.searchParams.set('state', params.get('state'));
      location.searchParams.set('iss', this.issuer());
      res.writeHead(302, { location: location.href, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      res.end();
    };
    const refuse = (error, description) => {
      facts.error = error;
      back({ error, error_description: description });
    };
    if (params.get('response_type') !== 'code') return refuse('unsupported_response_type', 'response_type is code.');
    const challenge = params.get('code_challenge') ?? '';
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return refuse('invalid_request', 'PKCE with S256 is necessary.');
    if (facts.resource !== 'the MCP endpoint') return refuse('invalid_target', 'resource is the MCP endpoint of this home.');
    const asked = (params.get('scope') ?? '').split(' ').filter(Boolean);
    const scopes = asked.length === 0 ? [...SCOPES] : SCOPES.filter((scope) => asked.includes(scope));
    if (scopes.length === 0) return refuse('invalid_scope', 'This home has the scopes artifact.read and artifact.write.');

    if (this.codes.size >= MAX_CODES) this.codes.clear();
    const code = random();
    this.addSecret(code);
    this.codes.set(code, { clientId, redirectUri, challenge, scopes, until: Date.now() + CODE_LIFE_MS });
    return back({ code });
  }

  /** POST /token */
  token(body, contentType, res, entry) {
    const params = new URLSearchParams(body.toString('utf8'));
    const facts = {
      step: 'token',
      resource: this.#resourceFact(params),
      verifier: params.get('code_verifier') ? 'present' : 'absent',
      error: null,
    };
    entry.oauth = facts;
    const send = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(json));
    };
    const refuse = (error, description) => {
      facts.error = error;
      send(400, { error, error_description: description });
    };
    if (!/^application\/x-www-form-urlencoded\b/i.test(contentType ?? '')) return refuse('invalid_request', 'The body is a form.');
    if (params.get('grant_type') !== 'authorization_code') return refuse('unsupported_grant_type', 'grant_type is authorization_code.');
    const code = params.get('code') ?? '';
    const record = this.codes.get(code);
    this.codes.delete(code);
    if (!record || record.until < Date.now()) return refuse('invalid_grant', 'The code is not valid.');
    if (params.get('client_id') !== record.clientId || params.get('redirect_uri') !== record.redirectUri) return refuse('invalid_grant', 'client_id and redirect_uri are equal to those of the authorization request.');
    const verifier = params.get('code_verifier') ?? '';
    if (createHash('sha256').update(verifier, 'utf8').digest('base64url') !== record.challenge) return refuse('invalid_grant', 'The code_verifier does not agree with the code_challenge.');
    if (facts.resource !== 'the MCP endpoint') return refuse('invalid_target', 'resource is the MCP endpoint of this home.');
    const token = random();
    this.addSecret(token);
    this.tokens.set(token, { resource: this.resource(), scopes: record.scopes, until: Date.now() + TOKEN_LIFE_S * 1000 });
    facts.gave = `a token with ${record.scopes.join(' ')}`;
    return send(200, { access_token: token, token_type: 'Bearer', expires_in: TOKEN_LIFE_S, scope: record.scopes.join(' ') });
  }
}
