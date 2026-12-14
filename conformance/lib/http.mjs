// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// HTTP for the tests. Each byte that a home sends is hostile, thus:
//   - a redirect is not followed unless the caller asks for that;
//   - the size of a response and the time of a request have limits;
//   - a credential is never sent to a different origin after a redirect;
//   - an error message does not show the query of an address, because a link can be a secret.

import { refusedDestination } from './public-address.mjs';

/** The largest response body that request() reads, when the caller gives no limit. */
export const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/** The time limit of one request (all of it, the body included), when the caller gives none. */
export const DEFAULT_TIMEOUT_MS = 20_000;

/** The largest number of redirects that request() follows with `redirect: 'follow'`. */
export const MAX_REDIRECTS = 5;

// A timer of Node with a longer delay fires at once. A longer limit means this one.
const MAX_TIMER_MS = 2 ** 31 - 1;

const USER_AGENT = 'portable-artifact-conformance/0.2';
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];

/**
 * An error of request() that is not an HTTP status.
 * code: 'bad_url' | 'timeout' | 'too_large' | 'network' | 'bad_redirect' | 'too_many_redirects' | 'bad_json' | 'aborted'
 */
export class HttpError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'HttpError';
    this.code = code;
  }
}

/**
 * An address as text for a message: no user name, no query, no fragment, and no long path segment
 * that looks random. A download link or an upload link is a secret; the report must not show it.
 */
export function safeUrl(url) {
  let parsed;
  try {
    parsed = url instanceof URL ? url : new URL(String(url));
  } catch {
    return '(an address that is not valid)';
  }
  // A value that nobody can guess has 128 bits or more: 22 characters in base64url, 32 in hexadecimal.
  const looksRandom = segment => (segment.length >= 20 && /[0-9]/.test(segment)) || (segment.length >= 20 && /[a-z][A-Z].*[a-z][A-Z]/.test(segment)) || segment.length > 100;
  const segments = parsed.pathname.split('/').map(segment => (looksRandom(segment) ? '[...]' : segment));
  return `${parsed.origin}${segments.join('/')}${parsed.search ? '?[...]' : ''}`;
}

/** True for `localhost`, a name that ends in `.localhost`, and the loopback addresses. */
export function isLoopbackHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127(?:\.[0-9]{1,3}){3}$/.test(host);
}

function toUrl(url) {
  let parsed;
  try {
    parsed = url instanceof URL ? new URL(url.href) : new URL(String(url));
  } catch {
    throw new HttpError('bad_url', 'The address is not a valid URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new HttpError('bad_url', `The suite makes requests only to http and https addresses, not to "${parsed.protocol}".`);
  if (parsed.username !== '' || parsed.password !== '') throw new HttpError('bad_url', 'The suite does not make a request to an address that has a user name or a password in it.');
  return parsed;
}

function toHeaders(headers) {
  const out = new Headers();
  if (headers === undefined || headers === null) return out;
  const entries = headers instanceof Headers ? headers.entries() : Array.isArray(headers) ? headers : Object.entries(headers);
  for (const [name, value] of entries) {
    if (value === undefined || value === null) continue;
    try {
      out.append(name, String(value));
    } catch {
      // The message of the platform shows the value, and the value can be a token.
      throw new TypeError(`request: the header ${JSON.stringify(String(name).slice(0, 60))} has a name or a value that HTTP does not permit.`);
    }
  }
  return out;
}

function toBody(body, headers) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded');
    return body.toString();
  }
  if (typeof body === 'object') {
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    return JSON.stringify(body);
  }
  throw new TypeError('request: the body must be text, bytes, URLSearchParams or an object that becomes JSON.');
}

async function readLimited(response, maxBytes, url) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel(); } catch { /* the connection is closed in each case */ }
    throw new HttpError('too_large', `The response from ${safeUrl(url)} says it has ${declared} bytes. The limit for this request is ${maxBytes} bytes.`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* the connection is closed in each case */ }
      throw new HttpError('too_large', `The response from ${safeUrl(url)} is larger than the limit of ${maxBytes} bytes for this request.`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

function networkMessage(error) {
  const cause = error?.cause;
  const detail = cause?.code ?? cause?.message ?? error?.message ?? 'unknown error';
  return String(detail).slice(0, 300);
}

/**
 * Makes one HTTP request. It does not throw because of an HTTP status.
 *
 *   method      default 'GET'
 *   headers     an object, a list of pairs or a Headers object
 *   body        text, bytes, URLSearchParams, or an object (sent as JSON)
 *   redirect    'manual' (default): a redirect comes back as the response, with its status and
 *               `Location`. 'follow': the suite follows a maximum of MAX_REDIRECTS redirects itself,
 *               and does not send a credential header to a different origin.
 *   maxBytes    the largest body that is read; default DEFAULT_MAX_BYTES
 *   timeoutMs   the time limit for the request, the body included; default DEFAULT_TIMEOUT_MS
 *   signal      an AbortSignal that also stops the request
 *   local       true for a request to a server of the suite itself: limitToPublicAddresses() does not apply
 *
 * -> { status, headers (a Headers object), bytes (a Buffer), text(), json(), url, redirects, ms }
 *    `url` is the address that gave the response. `redirects` is the list of redirects that were
 *    followed, each { status, url, location }.
 *
 * Throws HttpError for: an address that is not usable, no answer, a time limit, a body above the
 * limit, a redirect that is not usable. json() throws HttpError('bad_json') when the body is not JSON.
 */
export async function request(url, { method = 'GET', headers, body, redirect = 'manual', maxBytes = DEFAULT_MAX_BYTES, timeoutMs = DEFAULT_TIMEOUT_MS, signal, local = false } = {}) {
  if (redirect !== 'manual' && redirect !== 'follow') throw new TypeError('request: "redirect" must be "manual" or "follow".');
  if (!(Number.isFinite(maxBytes) && maxBytes >= 0)) throw new TypeError('request: "maxBytes" must be a number that is not negative.');
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw new TypeError('request: "timeoutMs" must be a positive number.');

  let target = toUrl(url);
  let verb = String(method).toUpperCase();
  const sendHeaders = toHeaders(headers);
  if (!sendHeaders.has('user-agent')) sendHeaders.set('user-agent', USER_AGENT);
  let payload = toBody(body, sendHeaders);
  if (payload !== undefined && (verb === 'GET' || verb === 'HEAD')) throw new TypeError(`request: a ${verb} request cannot have a body.`);

  const started = performance.now();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.min(timeoutMs, MAX_TIMER_MS));
  const onOuterAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }

  const redirects = [];
  try {
    for (;;) {
      let response;
      let bytes;
      const refused = local ? null : await refusedDestination(target);
      if (refused !== null) throw new HttpError('not_public', `${safeUrl(target)}: ${refused}`);
      try {
        response = await fetch(target, { method: verb, headers: sendHeaders, body: payload, redirect: 'manual', signal: controller.signal });
        bytes = verb === 'HEAD' ? Buffer.alloc(0) : await readLimited(response, maxBytes, target);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (timedOut) throw new HttpError('timeout', `No complete answer came from ${safeUrl(target)} in ${timeoutMs} milliseconds.`);
        if (controller.signal.aborted) throw new HttpError('aborted', `The request to ${safeUrl(target)} was stopped.`);
        throw new HttpError('network', `The request to ${safeUrl(target)} got no answer: ${networkMessage(error)}`, { cause: error });
      }

      const location = response.headers.get('location');
      if (redirect === 'follow' && isRedirect(response.status) && location !== null) {
        if (redirects.length >= MAX_REDIRECTS) throw new HttpError('too_many_redirects', `The request got more than ${MAX_REDIRECTS} redirects. The last was from ${safeUrl(target)}.`);
        let next;
        try {
          next = toUrl(new URL(location, target));
        } catch {
          throw new HttpError('bad_redirect', `${safeUrl(target)} redirects to an address that the suite does not use.`);
        }
        redirects.push({ status: response.status, url: target.href, location });
        if (next.origin !== target.origin) for (const name of CREDENTIAL_HEADERS) sendHeaders.delete(name);
        if ((response.status === 303 && verb !== 'HEAD') || ((response.status === 301 || response.status === 302) && verb === 'POST')) {
          verb = 'GET';
          payload = undefined;
          sendHeaders.delete('content-type');
        }
        target = next;
        continue;
      }

      const finalUrl = target.href;
      return {
        status: response.status,
        headers: response.headers,
        bytes,
        url: finalUrl,
        redirects,
        ms: Math.round(performance.now() - started),
        text() {
          return new TextDecoder('utf-8').decode(bytes);
        },
        json() {
          try {
            return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
          } catch (error) {
            throw new HttpError('bad_json', `The body of the response from ${safeUrl(finalUrl)} (status ${response.status}, ${bytes.length} bytes) is not JSON: ${String(error?.message ?? error).slice(0, 200)}`);
          }
        },
      };
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onOuterAbort);
  }
}

/** True for the statuses 301, 302, 303, 307 and 308. */
export function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

// ---------------------------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------------------------

function headersOf(source) {
  if (source === undefined || source === null) return new Headers();
  if (source instanceof Headers) return source;
  if (source.headers !== undefined && source.headers !== null && typeof source.status === 'number') return headersOf(source.headers);
  return toHeaders(source);
}

/** The value of one header, or null. `source` is a response, a Headers object or a plain object. */
export function headerValue(source, name) {
  return headersOf(source).get(name);
}

/** Splits a header value at each comma that is not in a quoted text. Empty items are removed. */
export function splitHeaderList(value) {
  if (value === undefined || value === null) return [];
  const items = [];
  let current = '';
  let quoted = false;
  const text = String(value);
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted && char === '\\' && index + 1 < text.length) {
      current += char + text[index + 1];
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
      current += char;
    } else if (char === ',' && !quoted) {
      items.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  items.push(current.trim());
  return items.filter(item => item !== '');
}

/**
 * The items of a header that is a comma-separated list (`Allow`, `Vary`, `Cache-Control`,
 * `Access-Control-Allow-Methods` and so on), from all header lines of that name.
 * For `Set-Cookie` the result has one item for each cookie.
 */
export function headerList(source, name) {
  const headers = headersOf(source);
  if (String(name).toLowerCase() === 'set-cookie') return typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : splitHeaderList(headers.get(name));
  return splitHeaderList(headers.get(name));
}

function unquote(value) {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/\\(.)/g, '$1');
  return text;
}

/**
 * Parses a `Content-Type` value.
 * -> { type: 'text/html', params: { charset: 'utf-8' } }  The type and the parameter names are in
 *    lower case. A value that is absent or not valid gives { type: null, params: {} }.
 */
export function parseContentType(value) {
  const params = Object.create(null);
  if (typeof value !== 'string') return { type: null, params };
  const parts = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quoted && char === '\\' && index + 1 < value.length) { current += char + value[index + 1]; index += 1; }
    else if (char === '"') { quoted = !quoted; current += char; }
    else if (char === ';' && !quoted) { parts.push(current); current = ''; }
    else current += char;
  }
  parts.push(current);
  const type = parts[0].trim().toLowerCase();
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+*-]+$/.test(type)) return { type: null, params };
  for (const part of parts.slice(1)) {
    const equals = part.indexOf('=');
    if (equals < 1) continue;
    const key = part.slice(0, equals).trim().toLowerCase();
    if (key !== '' && !(key in params)) params[key] = unquote(part.slice(equals + 1));
  }
  return { type, params };
}

// ---------------------------------------------------------------------------------------------
// Content security policy
// ---------------------------------------------------------------------------------------------

function parseOnePolicy(text) {
  const directives = Object.create(null);
  const duplicates = [];
  for (const part of text.split(';')) {
    const tokens = part.trim().split(/[\t\n\f\r ]+/).filter(token => token !== '');
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    // A browser uses the first directive of a name and ignores the others.
    if (name in directives) duplicates.push(name);
    else directives[name] = tokens.slice(1);
  }
  return { directives, duplicates };
}

/**
 * Parses the value of a `Content-Security-Policy` header into directives.
 *
 * A header value can hold more than one policy, with a comma between them (that is also what a
 * Headers object gives for two header lines). A browser applies each policy.
 *
 * -> { policies: [ { directives, duplicates } ], directives, duplicates }
 *    `directives` is an object from directive name (lower case) to the list of its values, in the
 *    order of the header. The `directives` and `duplicates` at the top are those of the first
 *    policy. `duplicates` lists the names that a policy has more than one time (a browser uses the
 *    first). An absent header gives no policy and no directive.
 */
export function parseCsp(value) {
  const policies = [];
  if (typeof value === 'string') {
    for (const text of value.split(',')) {
      if (text.trim() === '') continue;
      policies.push(parseOnePolicy(text));
    }
  }
  const first = policies[0] ?? { directives: Object.create(null), duplicates: [] };
  return { policies, directives: first.directives, duplicates: first.duplicates };
}

function normalizeSource(token) {
  if (/^'(?:nonce|sha256|sha384|sha512)-/i.test(token)) return token;
  if (token.startsWith("'")) return token.toLowerCase();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:$/.test(token)) return token.toLowerCase();
  return token;
}

/**
 * Compares two content security policies, directive by directive. The order of the directives and
 * the order of the values in a directive make no difference. Each argument is a header value or
 * the result of parseCsp(). When the actual header has more than one policy, that is a difference.
 * -> a list of texts, one for each difference; an empty list when the policies agree.
 */
export function diffCsp(actual, expected) {
  const got = typeof actual === 'string' || actual === null || actual === undefined ? parseCsp(actual) : actual;
  const want = typeof expected === 'string' || expected === null || expected === undefined ? parseCsp(expected) : expected;
  const differences = [];
  if (got.policies && got.policies.length === 0) return ['There is no content security policy.'];
  if (got.policies && got.policies.length > 1) differences.push(`The response has ${got.policies.length} policies. The specification gives one.`);
  for (const name of got.duplicates ?? []) differences.push(`The directive ${name} is there more than one time. A browser uses only the first.`);
  const names = new Set([...Object.keys(want.directives), ...Object.keys(got.directives)]);
  for (const name of names) {
    const wantValues = want.directives[name];
    const gotValues = got.directives[name];
    if (wantValues === undefined) { differences.push(`The directive ${name} is not expected: ${name} ${gotValues.join(' ')}`.trim()); continue; }
    if (gotValues === undefined) { differences.push(`The directive ${name} is missing. Expected: ${name} ${wantValues.join(' ')}`.trim()); continue; }
    const wantSet = new Set(wantValues.map(normalizeSource));
    const gotSet = new Set(gotValues.map(normalizeSource));
    const missing = [...wantSet].filter(token => !gotSet.has(token));
    const extra = [...gotSet].filter(token => !wantSet.has(token));
    if (missing.length > 0) differences.push(`The directive ${name} does not have: ${missing.join(' ')}`);
    if (extra.length > 0) differences.push(`The directive ${name} has a value that is not expected: ${extra.join(' ')}`);
  }
  return differences;
}

// ---------------------------------------------------------------------------------------------
// "The same response"
// ---------------------------------------------------------------------------------------------

/**
 * Headers that differ between two responses that are the same for the specification: the time, identifiers
 * of the request, data of caches and proxies, and counters of rate limits.
 */
export const VOLATILE_HEADERS = Object.freeze([
  'date', 'age', 'expires', 'last-modified',
  'connection', 'keep-alive', 'transfer-encoding',
  'x-request-id', 'request-id', 'x-correlation-id', 'x-trace-id', 'traceparent', 'tracestate', 'server-timing',
  'x-runtime', 'x-response-time',
  'cf-ray', 'cf-cache-status', 'x-cache', 'x-cache-hits', 'x-served-by', 'x-timer', 'via',
  'x-amzn-requestid', 'x-amzn-trace-id', 'x-amz-cf-id', 'x-amz-request-id', 'x-amz-id-2', 'x-vercel-id', 'fly-request-id',
  'report-to', 'nel', 'reporting-endpoints',
  'ratelimit', 'ratelimit-remaining', 'ratelimit-reset', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-used',
]);

function bodyOf(response) {
  if (response?.bytes instanceof Uint8Array) return response.bytes;
  if (typeof response?.body === 'string') return Buffer.from(response.body, 'utf8');
  if (response?.body instanceof Uint8Array) return response.body;
  return null;
}

function parseJsonObject(bytes) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function describeBody(bytes) {
  const text = new TextDecoder('utf-8').decode(bytes.subarray(0, 300));
  // eslint-disable-next-line no-control-regex
  return `${bytes.length} bytes: ${JSON.stringify(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?'))}${bytes.length > 300 ? ' ...' : ''}`;
}

/**
 * Compares two responses for the rules of the specification that say "the answer is the same" (for
 * example: a request with no valid token gets the same answer if the artifact is there or not).
 *
 * It compares the status, each header that is not in the ignore list, and the bytes of the body.
 * It does not compare the time that an answer took.
 *
 *   ignoreHeaders   more header names to ignore, added to VOLATILE_HEADERS
 *   ignoreJsonKeys  when the two bodies are JSON objects, top-level fields to ignore (for example
 *                   ['id'] for JSON-RPC answers to requests that had different identifiers)
 *   compareBody     false to compare only the status and the headers
 *
 * Each argument is a result of request(), or an object with `status` and `headers` (and `bytes` if
 * it has a body). When one of the two has no bytes, the bodies are not compared and `bodyCompared`
 * is false.
 *
 * -> { same, differences: [text], bodyCompared }
 */
export function sameResponse(a, b, { ignoreHeaders = [], ignoreJsonKeys = [], compareBody = true } = {}) {
  const differences = [];
  if (a?.status !== b?.status) differences.push(`The status is ${a?.status} in the first response and ${b?.status} in the second.`);

  const ignored = new Set([...VOLATILE_HEADERS, ...ignoreHeaders].map(name => String(name).toLowerCase()));
  // When the bodies are compared, the length says nothing more. With ignoreJsonKeys it is also not
  // the same for two bodies that are the same for the caller (the identifiers 9 and 10).
  if (compareBody && bodyOf(a) !== null && bodyOf(b) !== null) ignored.add('content-length');
  const first = headersOf(a?.headers);
  const second = headersOf(b?.headers);
  const names = new Set([...first.keys(), ...second.keys()]);
  for (const name of [...names].sort()) {
    if (ignored.has(name)) continue;
    const one = first.get(name);
    const two = second.get(name);
    if (one === two) continue;
    if (one === null) differences.push(`The header ${name} is only in the second response.`);
    else if (two === null) differences.push(`The header ${name} is only in the first response.`);
    else if (name === 'set-cookie') differences.push('The header set-cookie has different values.');
    else differences.push(`The header ${name} is ${JSON.stringify(one.slice(0, 300))} in the first response and ${JSON.stringify(two.slice(0, 300))} in the second.`);
  }

  let bodyCompared = false;
  if (compareBody) {
    const one = bodyOf(a);
    const two = bodyOf(b);
    if (one !== null && two !== null) {
      bodyCompared = true;
      let equal = Buffer.compare(one, two) === 0;
      if (!equal && ignoreJsonKeys.length > 0) {
        const left = parseJsonObject(one);
        const right = parseJsonObject(two);
        if (left !== undefined && right !== undefined) {
          for (const key of ignoreJsonKeys) { delete left[key]; delete right[key]; }
          try {
            equal = stableJson(left) === stableJson(right);
          } catch {
            equal = false; // JSON with too many levels: the bytes differ, and that is the answer
          }
        }
      }
      if (!equal) differences.push(`The bodies are different. First: ${describeBody(one)}. Second: ${describeBody(two)}.`);
    }
  }
  return { same: differences.length === 0, differences, bodyCompared };
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
