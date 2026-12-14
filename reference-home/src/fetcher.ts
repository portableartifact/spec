// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// A request the home makes to an address that somebody else chose
// (specification: "The bundle", How a home gets a bundle; "Operations", the
// `fetch` change; "Access", the document of a client).
//
// Whoever names the address can name one that only the home can reach: a
// service on this computer, on the network of the home, or the metadata
// service of a cloud. So every such request goes through `fetchPublic`, which
// keeps these rules:
//
//   - https only, and no user name or password in the address;
//   - only the hosts the caller of this function permits;
//   - the name is resolved one time, each address it has must be a public one,
//     and the connection goes to an address that was checked, so that a second
//     lookup cannot give a different answer;
//   - no redirect is followed;
//   - the request carries no cookie, no authorization and nothing else that
//     says who is asking, and a fixed user agent;
//   - reading stops at a size limit and at a time limit;
//   - an error is one of three kinds and has no text from the response in it.
//
// An origin whose address the operator of the home approved (the tests and a
// development home serve files on this computer) is exempt from the first three
// rules and from no other.
//
// Nothing here knows about artifacts, MCP or the errors of the specification:
// the caller turns a `FetchError` into the error its operation gives.

import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

// --- Which addresses are public ------------------------------------------------

// Addresses a home must never fetch from: this computer, private networks and
// the other special-purpose ranges of RFC 6890.
//
// For IPv4 each address outside these ranges is public. For IPv6 it is the
// other way: only `2000::/3` is given out for the public internet, so a list
// of what is not public would never be complete. The ranges below are the ones
// inside it that are special.
const special = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) special.addSubnet(net, bits, 'ipv6');

const unicast = new BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');
/** An IPv4 address written inside an IPv6 one, in each form: `::ffff:10.0.0.1` and `::ffff:a00:1` are the same address. */
const mapped = new BlockList();
mapped.addSubnet('::ffff:0:0', 96, 'ipv6');

/**
 * Whether an IP address is an ordinary public one. An IPv4 address written
 * inside an IPv6 one (`::ffff:10.0.0.1`) is judged as the IPv4 address.
 * Anything that is not an IP address is not public. Each request that a home
 * makes uses this one function.
 */
export function isPublicAddress(address: string): boolean {
  // An address with a zone (`fe80::1%en0`) names an interface of this computer.
  if (typeof address !== 'string' || address.includes('%')) return false;
  const family = isIP(address);
  if (family === 0) return false;
  try {
    if (family === 4) return !special.check(address, 'ipv4');
    // For a mapped address, the list compares the IPv4 address inside it with its IPv4 ranges.
    return (unicast.check(address, 'ipv6') || mapped.check(address, 'ipv6')) && !special.check(address, 'ipv6');
  } catch {
    return false;
  }
}

// --- Errors --------------------------------------------------------------------

/** The three things that can go wrong. A caller needs no other distinction to choose its own error. */
export type FetchErrorCode = 'refused_address' | 'not_fetched' | 'too_large';

/** Why an address was refused before any request was sent. */
export type FetchRefusal = 'not_an_address' | 'not_https' | 'has_credentials' | 'host_not_listed' | 'port_not_permitted' | 'not_public';

const REFUSALS: Record<FetchRefusal, string> = {
  not_an_address: 'The value is not an address. Give a full https address.',
  not_https: 'The address is not an https address. This home fetches only from https addresses.',
  has_credentials: 'The address has a user name or a password in it. This home fetches only from an address without them.',
  host_not_listed: 'The host of the address is not one this home fetches from.',
  port_not_permitted: 'The address has a port. This home fetches from a host in its list only at the usual port of https, 443.',
  not_public: 'The address leads to a computer that is not on the public internet. This home does not send a request to such an address.',
};
const NOT_FETCHED = 'Nothing could be fetched from the address. Check that it gives the file itself, with status 200 and without a redirect, to a request that is not signed in.';

/**
 * Why nothing was fetched.
 *
 * `message` is one of a fixed set of sentences written in this file, safe to
 * give to a caller. It never has text from the response in it, and for
 * `not_fetched` it is the same sentence whatever happened: no answer, a
 * redirect and every status other than 200 look alike from outside.
 */
export class FetchError extends Error {
  readonly code: FetchErrorCode;
  /** Set when `code` is `refused_address`. */
  readonly refusal: FetchRefusal | null;
  /** What happened, for the log of the home only. Never text from the response. */
  readonly detail: string;
  /** Trying again later may work (no answer, or a fault at the other end). Not for a caller. */
  readonly transient: boolean;

  constructor(code: FetchErrorCode, message: string, options: { refusal?: FetchRefusal; detail?: string; transient?: boolean } = {}) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
    this.refusal = options.refusal ?? null;
    this.detail = options.detail ?? code;
    this.transient = options.transient ?? false;
  }
}

function refused(refusal: FetchRefusal): FetchError {
  return new FetchError('refused_address', REFUSALS[refusal], { refusal, detail: refusal });
}

function notFetched(detail: string, transient = false): FetchError {
  return new FetchError('not_fetched', NOT_FETCHED, { detail, transient });
}

function tooLarge(maxBytes: number): FetchError {
  return new FetchError('too_large', `The file at the address is larger than ${maxBytes} bytes, the most this home fetches in one request.`, { detail: `more than ${maxBytes} bytes` });
}

// An error from the network is a thing the other end can shape, so only its
// code goes in the log, and only when it has the form of a system error code.
function detailOf(error: unknown): string {
  for (const source of [error, (error as { cause?: unknown } | null)?.cause]) {
    const code = (source as { code?: unknown } | null | undefined)?.code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return `no response (${code})`;
  }
  return 'no response';
}

// --- What a test can replace -----------------------------------------------------

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Gives every address a host name has. Rejects when the name has none. */
export type NameLookup = (hostname: string) => Promise<readonly { address: string; family: number }[]>;

/** What `fetchPublic` asks of the function that sends the request. Every field is fixed. */
export interface FetchInit {
  method: 'GET';
  headers: Record<string, string>;
  redirect: 'manual';
  credentials: 'omit';
  signal: AbortSignal;
}

/** The part of a response `fetchPublic` reads. A `Response` of the platform is one. */
export interface FetchResponse {
  status: number;
  redirected?: boolean;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
}

/**
 * Sends one GET request. `pinned` holds the addresses that were checked for
 * the host of `url`: the function must connect to one of them and must not
 * resolve the name again. It is empty for an origin the operator allowed,
 * which has no check to keep.
 *
 * The `fetch` of the platform fits this type and ignores `pinned`: it resolves
 * the name a second time by itself. So `fetchPublic` never gives it a request
 * to an address that was checked (see `senderFor`). A test that replaces the
 * request passes a function of its own.
 */
export type FetchLike = (url: string, init: FetchInit, pinned: readonly ResolvedAddress[]) => Promise<FetchResponse>;

export interface FetchPublicOptions {
  /**
   * The host names the home fetches from, compared exactly and in lower case
   * (an international name in its `xn--` form), or `'any'` for every host
   * with a public address. A list is a list of names: it permits only port 443.
   */
  hosts: readonly string[] | 'any';
  /**
   * More places the home fetches from, each with its scheme, its host and its
   * port. Every rule holds for them, the check of the address included.
   */
  origins?: readonly string[];
  /**
   * Origins whose address the operator approved even though it is not public, such as
   * `http://localhost:8788`. For these, plain http is accepted, the host list
   * is not asked, and the address is not checked. Every other rule holds.
   */
  allowedOrigins?: readonly string[];
  /** The response body can have this many bytes and no more. */
  maxBytes: number;
  /** The whole fetch, from the name lookup to the last byte, can take this long. */
  timeoutMs: number;
  /** The `Accept` header. It says what kind of file is wanted and nothing about who asks. */
  accept?: string;
  /**
   * For tests: sends the request in place of `pinnedFetch`. Leave it out in a
   * running home. If the `fetch` of the platform itself is given here, it is
   * used only for an origin the operator allowed; a request to an address
   * that was checked still goes through `pinnedFetch`.
   */
  fetch?: FetchLike;
  /** For tests: resolves a name in place of the resolver of the system. */
  lookup?: NameLookup;
}

export interface FetchPublicResult {
  bytes: Uint8Array;
  /** The media type the response gave, with its parameters, or null when it gave none that is well formed. */
  contentType: string | null;
  /** `max-age` of the `Cache-Control` header of the response, when it had one. */
  maxAgeSeconds: number | null;
}

/** The one user agent of every such request: it says what kind of program asks, and nothing about the home or a person. */
export const FETCH_USER_AGENT = 'portable-artifact-home';

const systemLookup: NameLookup = hostname => dnsLookup(hostname, { all: true });

// --- The request -----------------------------------------------------------------

/**
 * The real request: `node:http` and `node:https`, with the name lookup of the
 * connection replaced by the addresses that were already checked. The host
 * name still goes in the `Host` header and in the TLS handshake, so the
 * certificate is checked against the name.
 */
export const pinnedFetch: FetchLike = (url, init, pinned) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) return callback(null, pinned.map(a => ({ address: a.address, family: a.family })));
      callback(null, pinned[0]!.address, pinned[0]!.family);
    };
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(
      target,
      // No agent: a connection is never shared with a different request, so a
      // connection that was made for one checked address serves only this fetch.
      { method: init.method, headers: init.headers, agent: false, signal: init.signal, ...(pinned.length > 0 ? { lookup } : {}) },
      res => {
        // After the response began, a broken connection shows as a failed read.
        res.on('error', () => {});
        // The bytes are stored as a file and compared with a hash, so they must
        // be the file itself. This request asked for no encoding.
        const encoding = String(res.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
        // `chunked` is how the bytes travel and is taken off by the platform.
        // Any other transfer coding (`gzip, chunked`) would be left in the bytes.
        const transfer = String(res.headers['transfer-encoding'] ?? 'chunked').trim().toLowerCase();
        if ((encoding !== 'identity' && encoding !== '') || transfer !== 'chunked') {
          res.destroy();
          return reject(Object.assign(new Error('encoded response'), { code: 'ERR_CONTENT_ENCODING' }));
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: {
            get: name => {
              const value = res.headers[name.toLowerCase()];
              return value === undefined ? null : Array.isArray(value) ? value.join(', ') : value;
            },
          },
          body: res,
        });
      },
    );
    req.on('error', reject);
    req.end();
  });

// A home that keeps "the given `fetch`, or the one of the platform" in one
// field and passes it on would, without this, send every request with the
// `fetch` of the platform. That one looks the name up again, so a name server
// could answer the check with a public address and the request with a private
// one. The connection must go to the address that was checked.
function senderFor(given: FetchLike | undefined, pinned: readonly ResolvedAddress[]): FetchLike {
  if (given === undefined) return pinnedFetch;
  if (pinned.length > 0 && (given as unknown) === (globalThis as { fetch?: unknown }).fetch) return pinnedFetch;
  return given;
}

class TimedOut extends Error {}

/** Waits for `work`, but no longer than the signal allows. */
function within<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // The work can fail after nobody waits for it any more.
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new TimedOut());
    const stop = () => reject(new TimedOut());
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function mediaTypeOf(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  const token = "[A-Za-z0-9!#$&^_.+'*%`|~-]+";
  return trimmed.length <= 255 && new RegExp(`^${token}/${token}(\\s*;[\\x20-\\x7e]*)?$`).test(trimmed) ? trimmed : null;
}

function maxAgeOf(value: string | null): number | null {
  const found = /(?:^|,)\s*max-age=(\d{1,9})\s*(?:,|$)/i.exec(value ?? '');
  return found ? Number(found[1]) : null;
}

// The list comes from a configuration file. A value that is not a list, and
// an item that is not text, permit nothing: a mistake there must not open the
// home to every host, and must not end the fetch with an error of a kind the
// caller does not expect.
function hostListed(hosts: unknown, host: string): boolean {
  if (hosts === 'any') return true;
  return Array.isArray(hosts) && hosts.some(listed => typeof listed === 'string' && listed.toLowerCase() === host);
}

// The longest wait a timer of the platform can keep. A longer one is set to 1 millisecond, without an error.
const LONGEST_TIMER_MS = 2 ** 31 - 1;

function originsOf(list: readonly string[] | undefined): Set<string> {
  const origins = new Set<string>();
  // As for the host list: a value that is not a list allows nothing.
  for (const entry of Array.isArray(list) ? list : []) {
    try {
      const url = new URL(entry);
      if (url.protocol === 'https:' || url.protocol === 'http:') origins.add(url.origin);
    } catch {
      // An entry that is not an address allows nothing.
    }
  }
  return origins;
}

/**
 * Fetches one file from an address that somebody else chose, under the rules
 * at the top of this file. Gives the bytes and the content type, or throws a
 * `FetchError` and nothing else.
 */
export async function fetchPublic(url: string, options: FetchPublicOptions): Promise<FetchPublicResult> {
  const { maxBytes, timeoutMs } = options;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new TypeError('fetchPublic: "maxBytes" must be a whole number that is not negative.');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('fetchPublic: "timeoutMs" must be a positive number.');

  // --- The address, before anything is sent.
  if (typeof url !== 'string' || url.length > 8192 || /\s/.test(url)) throw refused('not_an_address');
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw refused('not_an_address');
  }
  if (target.username !== '' || target.password !== '') throw refused('has_credentials');
  const operatorAllowed = (target.protocol === 'https:' || target.protocol === 'http:') && originsOf(options.allowedOrigins).has(target.origin);
  const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!operatorAllowed) {
    if (target.protocol !== 'https:') throw refused('not_https');
    if (!originsOf(options.origins).has(target.origin)) {
      if (!hostListed(options.hosts, host)) throw refused('host_not_listed');
      // A listed name is not an approval of each service on that computer. (`port` is empty for 443.)
      if (options.hosts !== 'any' && target.port !== '') throw refused('port_not_permitted');
    }
  }
  // A fragment is for the reader of a document and is never sent.
  target.hash = '';

  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), Math.min(timeoutMs, LONGEST_TIMER_MS));
  try {
    // --- The name. The rule is about what it resolves to now, not about how it reads.
    let pinned: ResolvedAddress[] = [];
    if (!operatorAllowed) {
      let found: readonly { address: string; family: number }[];
      if (isIP(host) !== 0) {
        found = [{ address: host, family: isIP(host) }];
      } else {
        try {
          found = await within((options.lookup ?? systemLookup)(host), stop.signal);
        } catch (error) {
          throw notFetched(error instanceof TimedOut ? 'the name lookup took too long' : 'the name has no address', true);
        }
      }
      if (!Array.isArray(found) || found.length === 0) throw notFetched('the name has no address', true);
      // One address that is not public refuses the name: the connection could go to any of them.
      if (found.some(a => typeof a?.address !== 'string' || !isPublicAddress(a.address))) throw refused('not_public');
      pinned = found.map(a => ({ address: a.address, family: isIP(a.address) === 6 ? 6 : 4 }));
    }

    // --- The request. These are all the headers: none of them is a credential.
    const init: FetchInit = {
      method: 'GET',
      headers: { Accept: options.accept ?? '*/*', 'Accept-Encoding': 'identity', 'User-Agent': FETCH_USER_AGENT },
      redirect: 'manual',
      credentials: 'omit',
      signal: stop.signal,
    };
    const response = await within(senderFor(options.fetch, pinned)(target.href, init, pinned), stop.signal);
    const status = Number(response.status);
    // This is where a redirect ends: it is not followed, and one that a
    // replaced `fetch` followed all the same is not used.
    if (response.redirected === true) throw notFetched('a redirect was followed');
    if (status !== 200) throw notFetched(`status ${Number.isInteger(status) ? status : 'unknown'}`, status >= 500 || status === 429);
    // The request asked for the file as it is. A request function that takes
    // an encoding off by itself would give bytes that are not the bytes the
    // address serves, and one that leaves it on would give bytes that are not
    // the file. `pinnedFetch` refuses the same thing before this point.
    const encoding = response.headers.get('content-encoding');
    if (encoding !== null && !/^\s*(identity)?\s*$/i.test(String(encoding))) throw notFetched('the response was encoded');

    // --- The body. A length the response declares saves the reading; the count decides.
    const declared = response.headers.get('content-length');
    if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > maxBytes) throw tooLarge(maxBytes);
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      const reader = response.body[Symbol.asyncIterator]();
      try {
        for (;;) {
          const step = await within(Promise.resolve(reader.next()), stop.signal);
          if (step.done) break;
          const chunk: unknown = step.value;
          if (!(chunk instanceof Uint8Array)) throw notFetched('the body was not bytes');
          // A piece with no bytes adds nothing, and a body made of them must not fill the memory.
          if (chunk.byteLength === 0) continue;
          size += chunk.byteLength;
          if (size > maxBytes) throw tooLarge(maxBytes);
          chunks.push(chunk);
        }
      } finally {
        // Whatever ended the reading, the rest of the response is not wanted.
        try {
          void Promise.resolve(reader.return?.()).catch(() => {});
        } catch {
          // A reader that cannot stop is stopped by the signal below.
        }
      }
    }
    return {
      bytes: new Uint8Array(Buffer.concat(chunks, size)),
      contentType: mediaTypeOf(response.headers.get('content-type')),
      maxAgeSeconds: maxAgeOf(response.headers.get('cache-control')),
    };
  } catch (error) {
    if (error instanceof FetchError) throw error;
    // Only the timer has stopped the fetch at this point.
    if (error instanceof TimedOut || stop.signal.aborted) throw notFetched('the fetch took too long', true);
    throw notFetched(detailOf(error), true);
  } finally {
    clearTimeout(timer);
    // Closes the connection in every case: after the last byte, at the size
    // limit, and for a response whose body was never read.
    stop.abort();
  }
}
