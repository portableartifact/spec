// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Signing in (specification: "Access", Signing in; "Security and privacy", The home).
//
// The home is its own OAuth 2.1 authorisation server, as the authorisation part
// of the MCP specification (revision 2026-07-28) describes one:
//
//   - a client the home has never seen identifies itself with a Client ID
//     Metadata Document, or registers with Dynamic Client Registration (RFC 7591),
//   - the authorisation code flow with PKCE (S256) and no other,
//   - every token is issued for one resource, the home's MCP endpoint (RFC 8707),
//   - every token carries the scopes that were granted, `artifact.read` and
//     `artifact.write` or one of them,
//   - access tokens are short-lived, and refresh tokens are replaced on each use.
//
// A client the operator registered in advance (`oauth.clients` in the
// configuration) is known without a fetch. No client is refused only because
// the home has not seen it before. A client that cannot be identified, or that
// the home will not serve, is refused with the OAuth error `invalid_client`.
//
// Nothing here knows about HTTP: `http.ts` routes requests to these methods.
// Everything is kept in memory, so restarting the home signs everybody out.
// Tokens and codes are stored as hashes and never logged.
//
// What is NOT real is the sign-in page itself: it asks which of the users in
// the configuration file is there. See `Config.oauth.sign_in`.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import type { AuthInfo, OAuthTokenVerifier } from '@modelcontextprotocol/server';
import type { Config, UserRole } from './config.ts';
import { FetchError, fetchPublic } from './fetcher.ts';
import type { FetchPublicOptions, FetchPublicResult } from './fetcher.ts';
import type { Caller } from './home.ts';
import { isPlainText } from './paths.ts';

// --- Scopes ------------------------------------------------------------------

/** Lets a client get descriptors, file contents, history, bundles, lists and renditions. */
export const SCOPE_READ = 'artifact.read';
/** Lets a client make versions and artifacts, and send files. */
export const SCOPE_WRITE = 'artifact.write';
export type Scope = typeof SCOPE_READ | typeof SCOPE_WRITE;
/** The scopes this home knows, in the order it writes them. Listed in `scopes_supported`. */
export const SCOPES: readonly Scope[] = [SCOPE_READ, SCOPE_WRITE];

/**
 * What a request is granted when it names no scope: every scope the home
 * lists. MCP has a client ask for the scopes in the home's `401`, and for all
 * of `scopes_supported` when the `401` names none, so a request with no
 * `scope` at all comes from a client that follows neither rule. It gets what
 * the second rule would have asked for. The token response always says what
 * was granted, and the role of the person still limits each call.
 */
export const DEFAULT_SCOPES: readonly Scope[] = SCOPES;

const isScope = (value: string): value is Scope => (SCOPES as readonly string[]).includes(value);

/** The scopes in a list of names, each one time, in the order the home writes them. Names it does not know are left out. */
export function knownScopes(names: Iterable<string>): Scope[] {
  const wanted = new Set(names);
  return SCOPES.filter(scope => wanted.has(scope));
}

/**
 * Reads the `scope` parameter of a request. Absent or empty means the default.
 * Scopes this home does not know are ignored, as OAuth permits: the response
 * says what was granted. `null` means the request named only such scopes, so
 * nothing it asked for can be granted.
 */
export function requestedScopes(value: string | null): Scope[] | null {
  const names = (value ?? '').split(' ').filter(Boolean);
  if (names.length === 0) return [...DEFAULT_SCOPES];
  const known = knownScopes(names);
  return known.length > 0 ? known : null;
}

const AUTHORIZE_PATH = '/oauth/authorize';
const TOKEN_PATH = '/oauth/token';
const REGISTER_PATH = '/oauth/register';

const CODE_LIFETIME_S = 60;
const REQUEST_LIFETIME_S = 600;
// A used code is kept while its access lasts, which can be a month. Each one is small, and above this number the oldest go.
const MAX_USED_CODES = 10_000;
const MAX_REGISTERED_CLIENTS = 500;
// More than one address can start within the life of a request under the rate
// limit, so a caller cannot push someone else's sign-in out of the table.
const MAX_PENDING_REQUESTS = 10_000;
const MAX_CACHED_DOCUMENTS = 200;
const MAX_DOCUMENT_FETCHES = 8;
const FAILED_DOCUMENT_SECONDS = 30;
const MAX_REDIRECT_URIS = 20;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// --- Fetching a Client ID Metadata Document ----------------------------------

export interface ClientDocument {
  /** The parsed JSON. */
  document: unknown;
  /** `max-age` from the response's Cache-Control header, if it had one. */
  maxAgeSeconds?: number;
}

/** Fetches the document a URL-shaped client identifier names. Throws `DocumentError` if it cannot. */
export type ClientDocumentFetcher = (url: string) => Promise<ClientDocument>;

/**
 * Why a document could not be had. The message is what a caller is told.
 *
 * The home fetches an address the client chose, under the rules for fetching a
 * bundle (`bundle.mdx`, "Fetching the bundle"), and they draw a line at a
 * response with status 200:
 *
 * - Before it, the error says only that the document could not be fetched: the
 *   same sentence for no answer, a redirect and every other status. What
 *   happened goes in `detail`, for the home's own log, and to nobody else.
 * - After it, the error may name the check that failed, so that the client's
 *   developer can put the document right. It never quotes from the document.
 */
export class DocumentError extends Error {
  /** Trying again later may work, so a copy the home already holds stays in use. Not shown to a caller. */
  readonly transient: boolean;
  /** What happened, for the home's log only. */
  readonly detail: string | null;
  /** The home itself is short of room. This is the one failure a caller is told to retry. */
  readonly busy: boolean;
  constructor(message: string, options: { transient?: boolean; detail?: string; busy?: boolean } = {}) {
    super(message);
    this.name = 'DocumentError';
    this.transient = options.transient ?? false;
    this.detail = options.detail ?? null;
    this.busy = options.busy ?? false;
  }
  /** No document came back. A caller is told that much and no more. */
  static notFetched(detail: string, transient = false): DocumentError {
    return new DocumentError(NOT_FETCHED, { transient, detail });
  }
  /**
   * A response with status 200 arrived and failed a check. `check` is a whole
   * sentence written here, with nothing in it taken from the response.
   */
  static failedCheck(check: string): DocumentError {
    return new DocumentError(`Its document was fetched, but this home cannot use it. ${check}`, { detail: check });
  }
}

const NOT_FETCHED = 'Its document could not be fetched.';

const DOCUMENT_MAX_BYTES = 16 * 1024;
const DOCUMENT_TIMEOUT_MS = 5000;

/**
 * The real fetch. `fetchPublic` keeps the rules for a request to an address
 * that somebody else chose (`bundle.mdx`, "Fetching the bundle"), which
 * `access.mdx` applies to this request too: `https` and public addresses only,
 * no redirect, no content coding, a small body, a short wait, and nothing that
 * says who is asking. `options` is for tests.
 */
export async function fetchClientDocument(url: string, options: Partial<Pick<FetchPublicOptions, 'fetch' | 'lookup'>> = {}): Promise<ClientDocument> {
  let found: FetchPublicResult;
  try {
    found = await fetchPublic(url, { hosts: 'any', accept: 'application/json', maxBytes: DOCUMENT_MAX_BYTES, timeoutMs: DOCUMENT_TIMEOUT_MS, ...options });
  } catch (error) {
    if (!(error instanceof FetchError)) throw error;
    if (error.code === 'too_large') throw DocumentError.failedCheck(`It is larger than ${DOCUMENT_MAX_BYTES} bytes.`);
    // The caller did not sign in. To tell that a name has an address that is not
    // public would let each person ask which names the network of the home has,
    // so this is the same as no answer. Only the log has the reason.
    if (error.refusal === 'not_public') throw DocumentError.notFetched(error.detail);
    if (error.refusal !== null) throw new DocumentError('The client identifier is not an https address of a document.');
    throw DocumentError.notFetched(error.detail, error.transient);
  }
  if (!/json/i.test(found.contentType ?? '')) throw DocumentError.failedCheck('It is not served with a JSON media type.');
  let document: unknown;
  try {
    document = JSON.parse(Buffer.from(found.bytes).toString('utf8'));
  } catch {
    throw DocumentError.failedCheck('It is not valid JSON.');
  }
  return { document, ...(found.maxAgeSeconds !== null ? { maxAgeSeconds: found.maxAgeSeconds } : {}) };
}

// --- Records -----------------------------------------------------------------

export interface ClientRecord {
  client_id: string;
  /**
   * How the home came to know the client: it registered itself here, it is
   * identified by a document at its own address, or the operator put its
   * document in the configuration. None of them says who it is.
   */
  source: 'registered' | 'document' | 'configured';
  /** The name the client gave itself. Never proof of anything. */
  name: string | null;
  redirect_uris: string[];
  /** Whether the client asked to be able to refresh its access. */
  refresh: boolean;
  registered_at: number;
}

interface PendingRequest {
  client: ClientRecord;
  redirect_uri: string;
  state: string | null;
  challenge: string;
  scopes: Scope[];
  expires: number;
}

interface Grant {
  user: string;
  client_id: string;
  resource: string;
  /** What the person gave. A refresh can ask for fewer, never for more. */
  scopes: Scope[];
  /** When the person signed in. A grant ends `refresh_token_days` after this, however often it is refreshed. */
  ends: number;
}

interface Code {
  client_id: string;
  redirect_uri: string;
  challenge: string;
  user: string;
  refresh: boolean;
  scopes: Scope[];
  expires: number;
  /** Set once the code has been used: the grant it produced. A second use ends that grant, so the code is kept as long as the grant. */
  grant?: string;
}

interface AccessToken {
  grant: string;
  scopes: Scope[];
  expires: number;
}

interface RefreshToken {
  grant: string;
  /** Set once the token has been used. Using it again ends the grant. */
  used: boolean;
}

/** What the sign-in page needs to show. */
export interface SignInView {
  request: string;
  clientName: string | null;
  /** A client from the configuration is shown as `document`: its identifier is the address of its document. */
  clientSource: 'registered' | 'document';
  /** The operator of this home put the client's document in the configuration. The home did not fetch it. */
  clientConfigured: boolean;
  /** For a client identified by a document: the host that serves the document. */
  clientHost: string | null;
  /** What the client asked for, and gets if the person says yes. */
  scopes: Scope[];
  /** The host of the address where the client will receive access. */
  redirectHost: string;
  /** The redirect address is on this computer, so any program here could be the one asking. */
  redirectIsLocal: boolean;
  /** The origin the browser is sent to afterwards, for the page's content security policy. */
  redirectOrigin: string;
  users: { id: string; name: string; role: UserRole }[];
  needsToken: boolean;
  /** Shown above the form after a wrong token. */
  problem?: string;
}

export type AuthorizeOutcome =
  | { kind: 'page'; view: SignInView }
  /** Only after the person has said yes or no on the sign-in page. */
  | { kind: 'redirect'; location: string }
  /** Shown to the person. The browser is not sent on to the client's address. */
  | { kind: 'error'; status: number; message: string };

export interface JsonReply {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface OAuthOptions {
  now?: () => Date;
  fetchClientDocument?: ClientDocumentFetcher;
  log?: (line: string) => void;
}

// --- Helpers -----------------------------------------------------------------

const hash = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const secret = (): string => randomBytes(32).toString('base64url');
const sameHash = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

const oauthError = (status: number, error: string, description: string): JsonReply => ({
  status,
  body: { error, error_description: description },
  headers: { 'Cache-Control': 'no-store' },
});

/**
 * Whether a redirect address is one a client may use: `https`, or `http` on
 * this computer (MCP: "All redirect URIs MUST be either localhost or use HTTPS").
 */
function redirectProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2000 || /\s/.test(value)) return 'is not a URL';
  // `new URL` reads a host in `https:host/path` too, and the sign-in page would show that host. But a browser that is at
  // an https address reads this text as a path of the same site, so the person would approve one place and go to another.
  if (/^https?:/i.test(value) && !/^https?:\/\/[^/\\]/i.test(value)) return 'has no "//" and host name after its scheme';
  // `new URL` drops a control character before the scheme, and that would go around the check above.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return 'has a control character';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'is not a URL';
  }
  if (value.includes('#')) return 'has a fragment';
  if (url.username || url.password) return 'has a user name or password';
  if (url.protocol === 'https:') return null;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return 'must use https, or http with the host localhost, 127.0.0.1 or [::1]';
}

const isLocalRedirect = (uri: string): boolean => {
  const url = new URL(uri);
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
};

/**
 * Whether the redirect address of a request is one the client registered. The
 * match is exact, except that an application on this computer may listen on any
 * port, since it cannot know which will be free (OAuth 2.1, loopback redirection).
 */
function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  // Everything but the port is compared as written, character for character.
  const withoutPort = (uri: string): string | null => {
    const parts = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d{1,5})?((?:[/?].*)?)$/.exec(uri);
    return parts ? `${parts[1]}${parts[2]}` : null;
  };
  const expected = withoutPort(registered);
  return expected !== null && redirectProblem(requested) === null && withoutPort(requested) === expected;
}

/** A client's own name, if it is fit to show. `undefined` means it was given and is not. */
function shownName(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || [...value].length > 100 || !isPlainText(value)) return undefined;
  return value.trim();
}

function redirectList(value: unknown): string[] | string {
  if (!Array.isArray(value) || value.length === 0) return '"redirect_uris" must be a list with at least one address.';
  if (value.length > MAX_REDIRECT_URIS) return `"redirect_uris" may hold at most ${MAX_REDIRECT_URIS} addresses.`;
  for (const uri of value) {
    const problem = redirectProblem(uri);
    if (problem) return `A redirect address ${problem}.`;
  }
  return value as string[];
}

/**
 * The parameters of a request that have a value. OAuth 2.1: one that is sent
 * without a value counts as one that is not there.
 */
const withValue = (params: URLSearchParams): URLSearchParams => new URLSearchParams([...params].filter(([, value]) => value !== ''));

/** The first parameter that is there more than one time, which OAuth 2.1 does not permit, or undefined. */
const repeated = (params: URLSearchParams): string | undefined => [...new Set(params.keys())].find(key => params.getAll(key).length > 1);

const wantsRefresh = (grantTypes: unknown): boolean => Array.isArray(grantTypes) && grantTypes.includes('refresh_token');

/**
 * Whether a client identifier has the form of a Client ID Metadata Document
 * address: `https`, a path other than `/`, no fragment, no user name, and no
 * `.` or `..` segment. It is never normalised: one that is not already in its
 * normal form, such as one that names port 443, is not accepted.
 */
export function isDocumentClientId(clientId: string): boolean {
  if (!clientId.startsWith('https://') || clientId.length > 2000 || /[\s#]/.test(clientId)) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.username || url.password || url.pathname === '/' || url.hostname.endsWith('.')) return false;
  // The identifier must already be written the way a URL parser would write
  // it. That rules out `.` and `..` segments however they are spelled, and
  // means the address fetched is exactly the identifier.
  return url.href === clientId;
}

/**
 * Checks a Client ID Metadata Document and makes a client record of it. The
 * same checks apply to a document the home fetched and to one the operator put
 * in the configuration. Throws `DocumentError` with the check that failed.
 */
export function clientFromDocument(clientId: string, document: unknown, source: 'document' | 'configured', registeredAt: number): ClientRecord {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) throw DocumentError.failedCheck('It is not a JSON object.');
  const d = document as Record<string, unknown>;
  if (d.client_id !== clientId) throw DocumentError.failedCheck('Its "client_id" is not the address it was fetched from.');
  if ('client_secret' in d || 'client_secret_expires_at' in d) throw DocumentError.failedCheck('It holds a client secret.');
  const name = shownName(d.client_name);
  if (!name) throw DocumentError.failedCheck('It needs a "client_name" of one line and at most 100 characters.');
  const redirects = redirectList(d.redirect_uris);
  if (typeof redirects === 'string') throw DocumentError.failedCheck(redirects);
  // This home has public clients only. A document that allows no other way to
  // authenticate than a key or a secret cannot be used here.
  const methods = d.token_endpoint_auth_methods_supported;
  const method = d.token_endpoint_auth_method;
  const allowsNone = Array.isArray(methods) ? methods.includes('none') : method === undefined || method === 'none';
  if (!allowsNone) throw DocumentError.failedCheck('It does not allow the client authentication method "none", the only one this home supports.');
  if (d.grant_types !== undefined && !(Array.isArray(d.grant_types) && d.grant_types.includes('authorization_code'))) {
    throw DocumentError.failedCheck('Its "grant_types" does not include "authorization_code".');
  }
  if (d.response_types !== undefined && !(Array.isArray(d.response_types) && d.response_types.includes('code'))) {
    throw DocumentError.failedCheck('Its "response_types" does not include "code".');
  }
  return { client_id: clientId, source, name, redirect_uris: redirects, refresh: wantsRefresh(d.grant_types), registered_at: registeredAt };
}

/**
 * What is wrong with an entry of `oauth.clients` in the configuration, or
 * null. The key is the client identifier, and it has the form of a document
 * address, because that is what the project and a client publish.
 */
export function configuredClientProblem(clientId: string, document: unknown): string | null {
  if (!isDocumentClientId(clientId)) return 'the key must be the client identifier: an https address with a path, written in its normal form.';
  try {
    clientFromDocument(clientId, document, 'configured', 0);
    return null;
  } catch (error) {
    // The words of a failed check speak of a fetch. For the operator, only the check matters.
    return error instanceof DocumentError && error.detail ? error.detail.replace('the address it was fetched from', 'the key it is listed under') : 'the document cannot be used.';
  }
}

// --- The authorisation server ------------------------------------------------

export class OAuthServer {
  readonly issuer: string;
  /** The one resource tokens are issued for: the home's MCP endpoint. */
  readonly resource: string;
  readonly verifier: OAuthTokenVerifier;

  private readonly config: Config;
  private readonly now: () => number;
  private readonly fetchDocument: ClientDocumentFetcher;
  private readonly log: (line: string) => void;
  private readonly users: Map<string, Caller & { tokenHash: string }>;

  private readonly registered = new Map<string, ClientRecord>();
  /** Clients whose document the operator put in the configuration. Never fetched, never forgotten. */
  private readonly configured = new Map<string, ClientRecord>();
  private readonly documents = new Map<string, { client: ClientRecord; freshUntil: number }>();
  /** Fetches under way, so that many requests for one client make one fetch. */
  private readonly fetching = new Map<string, Promise<ClientRecord>>();
  /** Clients whose document could not be had a moment ago, so that asking again does not fetch again. */
  private readonly failed = new Map<string, { error: DocumentError; until: number }>();
  /** The address that each registration came from. */
  private readonly registeredFrom = new Map<string, string>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly codes = new Map<string, Code>();
  private readonly grants = new Map<string, Grant>();
  private readonly access = new Map<string, AccessToken>();
  private readonly refresh = new Map<string, RefreshToken>();

  constructor(config: Config, options: OAuthOptions = {}) {
    this.config = config;
    this.issuer = config.public_url;
    this.resource = `${config.public_url}/mcp`;
    const clock = options.now ?? (() => new Date());
    this.now = () => Math.floor(clock().getTime() / 1000);
    this.fetchDocument = options.fetchClientDocument ?? fetchClientDocument;
    this.log = options.log ?? (() => {});
    this.users = new Map(config.dev_auth.tokens.map(t => [t.user, { id: t.user, name: t.name, role: t.role, tokenHash: hash(t.token) }]));
    this.verifier = { verifyAccessToken: async token => this.verify(token) };
    for (const [clientId, document] of Object.entries(config.oauth.clients)) {
      // The configuration was checked when it was loaded. This guards a caller that built one by hand.
      const problem = configuredClientProblem(clientId, document) ?? (this.isOwnAddress(clientId) ? 'a client identifier may not be an address of this home.' : null);
      if (problem) throw new Error(`Configuration: "oauth.clients" entry ${JSON.stringify(clientId)}: ${problem}`);
      this.configured.set(clientId, clientFromDocument(clientId, document, 'configured', this.now()));
    }
  }

  /** A document on one of this home's own origins could pass for the home itself. */
  private isOwnAddress(clientId: string): boolean {
    const origin = new URL(clientId).origin;
    return origin === this.config.public_url || origin === this.config.content_url;
  }

  // --- Discovery documents ---

  /** Authorisation server metadata (RFC 8414), served at /.well-known/oauth-authorization-server. */
  metadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}${AUTHORIZE_PATH}`,
      token_endpoint: `${this.issuer}${TOKEN_PATH}`,
      registration_endpoint: `${this.issuer}${REGISTER_PATH}`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...SCOPES],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    };
  }

  // --- Clients ---

  /**
   * Dynamic Client Registration (RFC 7591): any client may register, under any
   * name. `address` is where the request came from, so that one sender who
   * registers again and again makes room from its own registrations.
   */
  register(body: unknown, address = ''): JsonReply {
    const bad = (description: string, error = 'invalid_client_metadata') => oauthError(400, error, description);
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('The body must be a JSON object.');
    const m = body as Record<string, unknown>;

    const redirects = redirectList(m.redirect_uris);
    if (typeof redirects === 'string') return bad(redirects, 'invalid_redirect_uri');
    const name = shownName(m.client_name);
    if (name === undefined) return bad('"client_name" must be one line of at most 100 characters.');
    if (m.grant_types !== undefined && !(Array.isArray(m.grant_types) && m.grant_types.includes('authorization_code'))) {
      return bad('"grant_types" must include "authorization_code".');
    }
    if (m.response_types !== undefined && !(Array.isArray(m.response_types) && m.response_types.includes('code'))) {
      return bad('"response_types" must include "code".');
    }

    if (this.registered.size >= MAX_REGISTERED_CLIENTS) {
      // Registration is open to anyone, so an old registration makes room, but
      // never one that somebody is signed in through: otherwise anyone could
      // sign everyone else out by registering often enough. The same for one
      // that has a code it did not use yet.
      this.sweep();
      const inUse = new Set([...this.grants.values(), ...this.codes.values()].map(g => g.client_id));
      const idle = this.leastMissed([...this.registered.keys()].filter(id => !inUse.has(id)));
      if (idle === undefined) return oauthError(503, 'temporarily_unavailable', 'This home cannot register another client at the moment.');
      this.registeredFrom.delete(idle);
      this.registered.delete(idle);
    }
    const client: ClientRecord = {
      client_id: `client-${randomBytes(16).toString('hex')}`,
      source: 'registered',
      name,
      redirect_uris: redirects,
      refresh: wantsRefresh(m.grant_types),
      registered_at: this.now(),
    };
    this.registered.set(client.client_id, client);
    this.registeredFrom.set(client.client_id, address);
    this.log(`oauth: a client registered itself (redirects to ${[...new Set(redirects.map(u => new URL(u).host))].join(', ')})`);
    return {
      status: 201,
      headers: { 'Cache-Control': 'no-store' },
      body: {
        client_id: client.client_id,
        client_id_issued_at: client.registered_at,
        ...(name ? { client_name: name } : {}),
        redirect_uris: redirects,
        grant_types: client.refresh ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
        response_types: ['code'],
        // Every client here is a public one: there are no client secrets. A
        // client that asked for another method is told what it got.
        token_endpoint_auth_method: 'none',
        // What the client can ask for. Each sign-in grants what its request names.
        scope: SCOPES.join(' '),
      },
    };
  }

  /**
   * The registration to remove: one from the address that has the most of
   * them, so that a sender who registers again and again removes its own. Of
   * those, the oldest whose person is not on the sign-in page at this time,
   * and one whose person is there only when there is no other.
   */
  private leastMissed(ids: string[]): string | undefined {
    const from = (id: string): string => this.registeredFrom.get(id) ?? '';
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(from(id), (counts.get(from(id)) ?? 0) + 1);
    const most = Math.max(0, ...counts.values());
    const address = [...counts].find(([, count]) => count === most)?.[0];
    const theirs = ids.filter(id => from(id) === address);
    const onPage = new Set([...this.pending.values()].map(p => p.client.client_id));
    return theirs.find(id => !onPage.has(id)) ?? theirs[0];
  }

  /** Finds a client by its identifier. Throws `DocumentError` if it cannot be found or fetched. */
  private async client(clientId: string): Promise<ClientRecord> {
    // Pre-registered clients first, as MCP orders the ways a client is known.
    const known = this.configured.get(clientId) ?? this.registered.get(clientId);
    if (known) return known;
    // From here on the client is one this home has not seen. That alone is
    // never a reason to refuse it: an identifier that is the address of a
    // document is fetched. One that is neither registered nor such an address
    // names nobody.
    if (!isDocumentClientId(clientId)) throw new DocumentError('This home does not know that client.');
    if (this.isOwnAddress(clientId)) throw new DocumentError('A client identifier may not be an address of this home.');

    const cached = this.documents.get(clientId);
    if (cached && cached.freshUntil > this.now()) return cached.client;
    const recent = this.failed.get(clientId);
    if (recent && recent.until > this.now()) {
      if (cached && recent.error.transient) return cached.client;
      throw recent.error;
    }
    const under_way = this.fetching.get(clientId);
    if (under_way) return under_way;
    // Anyone can name any address as a client, and each new one costs a fetch.
    if (this.fetching.size >= MAX_DOCUMENT_FETCHES) throw new DocumentError('This home is busy. Try again in a moment.', { busy: true });

    const fetch = (async (): Promise<ClientRecord> => {
      try {
        const fetched = await this.fetchDocument(clientId);
        const client = clientFromDocument(clientId, fetched.document, 'document', this.now());
        // Kept for at least a minute and at most a day, whatever the response said.
        const keep = Math.min(Math.max(fetched.maxAgeSeconds ?? 600, 60), 86_400);
        if (this.documents.size >= MAX_CACHED_DOCUMENTS && !cached) this.documents.delete(this.documents.keys().next().value!);
        this.documents.set(clientId, { client, freshUntil: this.now() + keep });
        this.failed.delete(clientId);
        return client;
      } catch (error) {
        const failure = error instanceof DocumentError ? error : DocumentError.notFetched('the fetch failed', true);
        // For whoever runs the home. The caller gets `failure.message` only.
        if (failure.detail) this.log(`oauth: the document at ${clientId} was not used: ${failure.detail}`);
        if (this.failed.size >= MAX_CACHED_DOCUMENTS) this.failed.delete(this.failed.keys().next().value!);
        this.failed.set(clientId, { error: failure, until: this.now() + FAILED_DOCUMENT_SECONDS });
        // A network fault does not undo what was known. A bad document does.
        if (cached && failure.transient) return cached.client;
        this.documents.delete(clientId);
        throw failure;
      } finally {
        this.fetching.delete(clientId);
      }
    })();
    this.fetching.set(clientId, fetch);
    return fetch;
  }

  // --- The authorisation endpoint ---

  private back(redirectUri: string, state: string | null, params: Record<string, string>): AuthorizeOutcome {
    const added = new URLSearchParams(params);
    if (state !== null) added.set('state', state);
    // RFC 9207: says which authorisation server answered, so a client that
    // talks to several cannot be made to mix them up.
    added.set('iss', this.issuer);
    // The address is used as the client wrote it, with the answer added to it.
    return { kind: 'redirect', location: `${redirectUri}${redirectUri.includes('?') ? '&' : '?'}${added}` };
  }

  private view(request: string, pending: PendingRequest, problem?: string): AuthorizeOutcome {
    const redirect = new URL(pending.redirect_uri);
    return {
      kind: 'page',
      view: {
        request,
        clientName: pending.client.name,
        clientSource: pending.client.source === 'registered' ? 'registered' : 'document',
        clientConfigured: pending.client.source === 'configured',
        clientHost: pending.client.source === 'registered' ? null : new URL(pending.client.client_id).host,
        scopes: pending.scopes,
        redirectHost: redirect.host,
        redirectIsLocal: isLocalRedirect(pending.redirect_uri),
        redirectOrigin: redirect.origin,
        users: [...this.users.values()].map(u => ({ id: u.id, name: u.name, role: u.role })),
        needsToken: this.config.oauth.sign_in === 'token',
        ...(problem ? { problem } : {}),
      },
    };
  }

  /** GET /oauth/authorize: checks the request and returns the sign-in page. */
  async authorize(query: URLSearchParams): Promise<AuthorizeOutcome> {
    const params = withValue(query);
    const one = (key: string): string | null => params.get(key);
    const twice = repeated(params);
    if (twice !== undefined) return { kind: 'error', status: 400, message: `The request names "${twice}" more than once.` };

    // Until the client and its redirect address are known to belong together,
    // nothing is sent to that address: the person is told instead.
    const clientId = one('client_id');
    if (!clientId) return { kind: 'error', status: 400, message: 'The request does not say which application is asking.' };
    let client: ClientRecord;
    try {
      client = await this.client(clientId);
    } catch (error) {
      const failure = error as DocumentError;
      // `invalid_client` is the OAuth error for a client that is refused. Here it
      // goes to the person, in a page, because nothing is sent to the address
      // of a client that is not known.
      return {
        kind: 'error',
        status: failure.busy ? 503 : 400,
        message: failure.busy
          ? `This home could not identify the application that is asking. ${failure.message}`
          : `This home could not identify the application that is asking (invalid_client). ${failure.message}`,
      };
    }
    const redirectUri = one('redirect_uri');
    if (!redirectUri || !client.redirect_uris.some(registered => redirectMatches(registered, redirectUri))) {
      return { kind: 'error', status: 400, message: 'The application asked for access to be sent to an address it has not registered.' };
    }

    // A request that is wrong in another way is also answered with a page. Any
    // client may register any redirect address, so sending the browser there
    // before the person has chosen anything would let this home be used to
    // forward people to an address of someone else's choosing.
    const state = one('state');
    const refuse = (error: string, description: string): AuthorizeOutcome => ({ kind: 'error', status: 400, message: `The application's request cannot be served (${error}). ${description}` });
    if (one('response_type') !== 'code') return refuse('unsupported_response_type', 'Only the response type "code" is supported.');
    const challenge = one('code_challenge');
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || one('code_challenge_method') !== 'S256') {
      return refuse('invalid_request', 'PKCE is required: send "code_challenge" with "code_challenge_method=S256".');
    }
    // A token is issued for this home's MCP endpoint and nothing else. A request
    // that names another resource, or none, came by way of another server.
    if (one('resource') !== this.resource) {
      return refuse('invalid_target', `"resource" must be this home's MCP endpoint, ${this.resource}.`);
    }
    const scopes = requestedScopes(one('scope'));
    if (!scopes) return refuse('invalid_scope', `This home has the scopes ${SCOPES.join(' and ')}. The request names neither.`);

    this.sweep();
    if (this.pending.size >= MAX_PENDING_REQUESTS) this.pending.delete(this.pending.keys().next().value!);
    const request = secret();
    const pending: PendingRequest = { client, redirect_uri: redirectUri, state, challenge, scopes, expires: this.now() + REQUEST_LIFETIME_S };
    this.pending.set(hash(request), pending);
    return this.view(request, pending);
  }

  /** POST /oauth/authorize: what the person chose on the sign-in page. */
  decide(form: URLSearchParams): AuthorizeOutcome {
    const request = form.get('request') ?? '';
    const pending = this.pending.get(hash(request));
    if (!pending || pending.expires < this.now()) {
      this.pending.delete(hash(request));
      return { kind: 'error', status: 400, message: 'This sign-in request has ended. Go back to your assistant and connect again.' };
    }
    if (form.get('decision') !== 'approve') {
      this.pending.delete(hash(request));
      return this.back(pending.redirect_uri, pending.state, { error: 'access_denied', error_description: 'The person did not give access.' });
    }
    const user = this.users.get(form.get('user') ?? '');
    if (!user) return this.view(request, pending, 'Choose who you are.');
    if (this.config.oauth.sign_in === 'token' && !sameHash(hash(form.get('token') ?? ''), user.tokenHash)) {
      return this.view(request, pending, 'That is not the token of the user you chose.');
    }

    this.pending.delete(hash(request));
    const code = secret();
    this.codes.set(hash(code), {
      client_id: pending.client.client_id,
      redirect_uri: pending.redirect_uri,
      challenge: pending.challenge,
      user: user.id,
      refresh: pending.client.refresh,
      scopes: pending.scopes,
      expires: this.now() + CODE_LIFETIME_S,
    });
    this.log(`oauth: ${user.id} gave access to a client that receives it at ${new URL(pending.redirect_uri).host}`);
    return this.back(pending.redirect_uri, pending.state, { code });
  }

  // --- The token endpoint ---

  /** POST /oauth/token. */
  async token(body: URLSearchParams): Promise<JsonReply> {
    const form = withValue(body);
    const one = (key: string): string | null => form.get(key);
    // Read as absent, a second `scope` would give more than the client asked for, and a second `redirect_uri` would not
    // be compared. RFC 8707 permits more than one `resource`: that is a request for a token that this home does not give.
    const twice = repeated(form);
    if (twice === 'resource') return oauthError(400, 'invalid_target', `A token of this home is for one resource: send "resource" one time, as ${this.resource}.`);
    if (twice !== undefined) return oauthError(400, 'invalid_request', `The request has a parameter more than one time${['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri', 'refresh_token', 'scope'].includes(twice) ? `: "${twice}"` : ''}.`);
    const clientId = one('client_id');
    if (!clientId) return oauthError(400, 'invalid_request', '"client_id" is required.');
    if (form.has('client_secret') || form.has('client_assertion')) {
      return oauthError(401, 'invalid_client', 'This home has public clients only: send no client secret or assertion.');
    }
    try {
      await this.client(clientId);
    } catch (error) {
      const failure = error as DocumentError;
      return failure.busy
        ? { status: 503, body: { error: 'temporarily_unavailable', error_description: failure.message }, headers: { 'Retry-After': '30', 'Cache-Control': 'no-store' } }
        : oauthError(401, 'invalid_client', failure.message);
    }
    if (one('resource') !== this.resource) {
      return oauthError(400, 'invalid_target', `"resource" must be this home's MCP endpoint, ${this.resource}.`);
    }

    this.sweep();
    const grantType = one('grant_type');
    if (grantType === 'authorization_code') return this.redeemCode(clientId, one('code'), one('redirect_uri'), one('code_verifier'));
    if (grantType === 'refresh_token') return this.redeemRefresh(clientId, one('refresh_token'), one('scope'));
    return oauthError(400, 'unsupported_grant_type', 'Only "authorization_code" and "refresh_token" are supported.');
  }

  private redeemCode(clientId: string, code: string | null, redirectUri: string | null, verifier: string | null): JsonReply {
    const invalid = (description: string) => oauthError(400, 'invalid_grant', description);
    const entry = code ? this.codes.get(hash(code)) : undefined;
    if (entry?.grant) {
      // A code used twice may have been stolen. Whatever it produced the first time ends now. This comes before the
      // time of the code: a thief who was first keeps access for days, and the real client can come after that minute.
      this.grants.delete(entry.grant);
      return invalid('The authorisation code has already been used.');
    }
    if (!entry || entry.expires < this.now()) return invalid('The authorisation code is not valid or has expired.');
    if (entry.client_id !== clientId) return invalid('The authorisation code was given to another client.');
    if (redirectUri !== null && redirectUri !== entry.redirect_uri) return invalid('"redirect_uri" is not the one the code was sent to.');
    if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(400, 'invalid_request', '"code_verifier" is required.');
    const expected = createHash('sha256').update(verifier).digest();
    if (!timingSafeEqual(expected, Buffer.from(entry.challenge, 'base64url'))) return invalid('"code_verifier" does not match the challenge.');

    const grant = secret();
    entry.grant = grant;
    this.grants.set(grant, {
      user: entry.user,
      client_id: clientId,
      resource: this.resource,
      scopes: entry.scopes,
      ends: this.now() + this.config.oauth.refresh_token_days * 86_400,
    });
    return this.tokens(grant, entry.refresh, entry.scopes);
  }

  private redeemRefresh(clientId: string, token: string | null, scope: string | null): JsonReply {
    const invalid = (description: string) => oauthError(400, 'invalid_grant', description);
    const entry = token ? this.refresh.get(hash(token)) : undefined;
    const grant = entry ? this.grants.get(entry.grant) : undefined;
    if (!entry || !grant || grant.ends < this.now()) return invalid('The refresh token is not valid or has expired. Sign in again.');
    if (grant.client_id !== clientId) return invalid('The refresh token was given to another client.');
    if (entry.used) {
      // Each refresh token works once. A second use means two parties hold it.
      this.grants.delete(entry.grant);
      return invalid('The refresh token has already been used. Sign in again.');
    }
    if (!this.users.has(grant.user)) return invalid('That user is no longer at this home.');
    // A refresh can ask for fewer scopes than the person gave, never for one more (OAuth 2.1, 4.3.1).
    const names = (scope ?? '').split(' ').filter(Boolean);
    if (names.some(name => !(grant.scopes as string[]).includes(name))) {
      return oauthError(400, 'invalid_scope', `The person gave ${grant.scopes.join(' and ')}. A refresh cannot ask for more: sign in again.`);
    }
    entry.used = true;
    return this.tokens(entry.grant, true, names.length > 0 ? knownScopes(names) : grant.scopes);
  }

  private tokens(grant: string, withRefresh: boolean, scopes: Scope[]): JsonReply {
    const accessToken = secret();
    // An access token never lasts longer than the sign-in it came from.
    const lifetime = Math.max(1, Math.min(this.config.oauth.access_token_seconds, this.grants.get(grant)!.ends - this.now()));
    this.access.set(hash(accessToken), { grant, scopes, expires: this.now() + lifetime });
    // `scope` is always there, so a client never has to guess what it was given.
    const body: Record<string, unknown> = { access_token: accessToken, token_type: 'Bearer', expires_in: lifetime, scope: scopes.join(' ') };
    if (withRefresh) {
      const refreshToken = secret();
      this.refresh.set(hash(refreshToken), { grant, used: false });
      body.refresh_token = refreshToken;
    }
    return { status: 200, body, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } };
  }

  // --- Checking a token on the MCP endpoint ---

  private verify(token: string): AuthInfo {
    const refuse = (message: string): never => {
      throw new OAuthError(OAuthErrorCode.InvalidToken, message);
    };
    const entry = this.access.get(hash(token));
    const grant = entry ? this.grants.get(entry.grant) : undefined;
    if (!entry || !grant) return refuse('The access token is not valid.');
    if (entry.expires <= this.now() || grant.ends <= this.now()) return refuse('The access token has expired.');
    const user = this.users.get(grant.user);
    if (!user) return refuse('The access token is not valid.');
    const caller: Caller = { id: user.id, name: user.name, role: user.role };
    // `resource` is what the token was issued for. The MCP endpoint compares it
    // with its own address and refuses the token if they differ.
    return { token, clientId: grant.client_id, scopes: [...entry.scopes], expiresAt: entry.expires, resource: new URL(grant.resource), extra: { caller } };
  }

  /**
   * Issues an access token outside the sign-in flow. The token endpoint never
   * names any resource but this home's MCP endpoint, so this is the only way to
   * make a token for another one. It exists for the tests, which use it to show
   * that the MCP endpoint refuses such a token. `scopes` defaults to both.
   */
  issueAccessToken(input: { user: string; clientId: string; resource: string; scopes?: readonly Scope[] }): string {
    const grant = secret();
    const scopes = knownScopes(input.scopes ?? DEFAULT_SCOPES);
    this.grants.set(grant, { user: input.user, client_id: input.clientId, resource: input.resource, scopes, ends: this.now() + 3600 });
    return this.tokens(grant, false, scopes).body.access_token as string;
  }

  // --- Housekeeping ---

  /** Forgets what has expired, and the tokens of grants that have ended. */
  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.pending) if (entry.expires < now) this.pending.delete(key);
    for (const [key, grant] of this.grants) if (grant.ends < now) this.grants.delete(key);
    const used: string[] = [];
    for (const [key, entry] of this.codes) {
      if (entry.grant === undefined ? entry.expires < now : !this.grants.has(entry.grant)) this.codes.delete(key);
      else if (entry.grant !== undefined) used.push(key);
    }
    // A code without its record is refused as one that is not valid: only the end of the grant is lost.
    for (const key of used.slice(0, Math.max(0, used.length - MAX_USED_CODES))) this.codes.delete(key);
    for (const [key, entry] of this.access) if (entry.expires < now || !this.grants.has(entry.grant)) this.access.delete(key);
    for (const [key, entry] of this.refresh) if (!this.grants.has(entry.grant)) this.refresh.delete(key);
  }
}
