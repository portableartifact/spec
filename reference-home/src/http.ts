// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The two HTTP servers of the home.
//
//   The application origin (`public_url`) serves the MCP endpoint, the page and
//   the descriptor at each artifact's address, the home metadata, the sign-in
//   of people to these pages, the requests of the page runtime, and, when
//   OAuth is switched on, the authorisation server and its sign-in page.
//
//   The content origin (`content_url`) serves artifact files and downloads, takes
//   the bytes of uploads, and does nothing else. It is a separate origin so
//   that a page, which anyone with edit access can write, can never reach the
//   application. It never looks at a cookie. What the frame of an artifact
//   loads is in frame.ts.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { hostHeaderValidation, originValidation } from '@modelcontextprotocol/node';
import {
  OAuthError,
  OAuthErrorCode,
  bearerAuthChallengeResponse,
  buildOAuthProtectedResourceMetadata,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  verifyBearerToken,
} from '@modelcontextprotocol/server';
import type { AuthInfo, OAuthMetadata } from '@modelcontextprotocol/server';
import { isLoopback } from './config.ts';
import type { Config } from './config.ts';
import { Fail } from './errors.ts';
import { Busy } from './examiner.ts';
import { FrameFiles, NO_FEATURES, downloadHeaders } from './frame.ts';
import { Home } from './home.ts';
import type { Caller, HomeOptions } from './home.ts';
import { FAULT, PUBLIC_READ_TOOLS, buildMcpServer, challengeScopes, lacksScope, scopeOf } from './mcp.ts';
import type { Log, McpCaller } from './mcp.ts';
import { mediaTypeOf } from './media.ts';
import { OAuthServer, SCOPES, SCOPE_READ, SCOPE_WRITE } from './oauth.ts';
import type { AuthorizeOutcome, ClientDocumentFetcher, Scope } from './oauth.ts';
import { DESCRIPTOR_TYPE, artifactPage, dataPage, indexPage, leavingPage, notFoundPage, pagePolicy, refusedPage, signInPage, signInProblemPage, webSignInPage } from './pages.ts';
import { RUNTIME_HEADER, RuntimeError, notGiven, runtimeAnswer } from './runtime.ts';
import { WebSessions, safeReturn } from './session.ts';
import type { StoredBytes } from './store.ts';

export interface RunningHome {
  home: Home;
  /** The authorisation server, or null when OAuth is switched off. */
  oauth: OAuthServer | null;
  /** Where the application origin is listening. */
  appPort: number;
  /** Where the content origin is listening. */
  contentPort: number;
  close(): Promise<void>;
}

export interface StartOptions extends HomeOptions {
  log?: Log;
  /** Used to fetch a Client ID Metadata Document. Defaults to a fetch that reaches public https addresses only. */
  fetchClientDocument?: ClientDocumentFetcher;
}

// Not `no-referrer` on a page of the application: a browser then sends `Origin: null` with each form and each
// request of the page itself, and the home could not tell them from those of a different site.
const PAGE_HEADERS = { 'Referrer-Policy': 'same-origin', 'Permissions-Policy': NO_FEATURES };

/** The most bytes in one request of the page runtime. Its host script sends at most 400000 characters. */
const MAX_RUNTIME_BODY = 1_600_000;

/** The most bytes in one MCP request of a caller who cannot send a file: a viewer, or a token with no `artifact.write`. */
const MAX_READER_BODY = 1024 * 1024;

/**
 * Closes the link between a page of the home and a window that opened it. With
 * the link, a site that opens an artifact's address in a new window gets the
 * messages that a hostile page in the frame sends to `top.opener`, and counts
 * the frames to learn whether the person can see the artifact. Thus each
 * answer from an address below `/a/` has it, with the same value: also the one
 * for what is not there, and a refusal or a fault. The other pages of the home
 * have it too. The sign-in page of OAuth does not have it:
 * it holds nothing of an artifact, and a client in a browser that opens it in
 * a new window needs the link when the person comes back.
 */
const NO_OPENER = { 'Cross-Origin-Opener-Policy': 'same-origin' };

const COMMON_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-DNS-Prefetch-Control': 'off' };

/** Requests whose body passed its limit. */
const overrun = new WeakSet<IncomingMessage>();
/** How long the home still takes, and throws away, the rest of such a body. A client that is told at once and cut off can lose the answer. */
const LINGER_MS = 500;

/** Bytes that the home holds in memory at one time, for each user or address, and for all of them together. */
class Held {
  private readonly by = new Map<string, number>();
  all = 0;

  of(key: string): number {
    return this.by.get(key) ?? 0;
  }

  /** Adds bytes, or takes them off when the number is negative. */
  add(key: string, bytes: number): void {
    this.all += bytes;
    const now = this.of(key) + bytes;
    if (now > 0) this.by.set(key, now);
    else this.by.delete(key);
  }
}

/** A path that no page and no file has. */
const NO_PATH = '/-';

/**
 * The address in a request. An address has one form only: a home must not take
 * two different strings as the `id` of one artifact. The URL parser reads
 * `//x/a/<slug>` as a host and a path, and it takes `.` and `..` out of a path.
 * So when the path that it gives is not the text of the request, nothing is at
 * that address. HTTP also lets a request give the full address: then the part
 * before the path must be that of the `Host` header.
 */
function addressIn(req: IncomingMessage): URL {
  const origin = `http://${req.headers.host}`;
  const given = req.url ?? '';
  const text = given.startsWith(`${origin}/`) ? given.slice(origin.length) : given;
  const none = new URL(NO_PATH, 'http://home.invalid');
  if (!text.startsWith('/') || text.startsWith('//')) return none;
  const url = new URL(text, none);
  return url.pathname === text.split('?', 1)[0] ? url : none;
}

function listen(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
  });
}

/**
 * Reads a request body of at most `max` bytes. Resolves to null when it is
 * larger, at once and with nothing of it kept, or when `take`, which is called
 * with the size of each part, says no.
 */
function readBody(req: IncomingMessage, max: number, take: (bytes: number) => boolean = () => true): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] | null = [];
    let size = 0;
    const refuse = () => {
      chunks = null;
      overrun.add(req);
      resolve(null);
    };
    // After a refusal this goes on and throws the parts away, until `send` closes the connection.
    req.on('data', (chunk: Buffer) => {
      if (!chunks) return;
      size += chunk.length;
      if (size > max || !take(chunk.length)) refuse();
      else chunks.push(chunk);
    });
    req.on('end', () => chunks && resolve(Buffer.concat(chunks)));
    req.on('error', error => chunks && reject(error));
    if (Number(req.headers['content-length'] ?? 0) > max) refuse();
  });
}

const close = (server: HttpServer) =>
  new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

export async function startHome(config: Config, options: StartOptions = {}): Promise<RunningHome> {
  const home = new Home(config, options);
  const log: Log = options.log ?? (() => {});
  const auth = config.dev_auth;

  // --- Answers ---

  /**
   * Starts an answer. From here on, the connection closes when the client takes
   * no byte for some time: without this, a client that does not read keeps what
   * waits for it. Node starts the time again at each part that goes out, so a
   * slow client gets its answer. The time does not count while a request
   * arrives or while the home works on it.
   */
  function startAnswer(res: ServerResponse, status: number, headers: Record<string, string>): void {
    res.writeHead(status, { ...COMMON_HEADERS, ...headers });
    res.setTimeout(config.answer_idle_seconds * 1000);
  }

  function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Uint8Array = ''): void {
    const cut = overrun.has(res.req) && !res.req.readableEnded;
    startAnswer(res, status, { 'Content-Length': String(Buffer.byteLength(body)), ...headers, ...(cut ? { Connection: 'close' } : {}) });
    if (!cut) {
      res.end(body);
      return;
    }
    // The client gets the whole answer now. The end of the response closes the connection.
    res.write(body);
    const timer = setTimeout(() => res.end(), LINGER_MS);
    res.req.once('close', () => clearTimeout(timer)).once('end', () => res.end());
  }

  /** Sends bytes from the disk as a stream, so that a slow reader does not hold them in memory. */
  function sendStored(res: ServerResponse, status: number, headers: Record<string, string>, { file, start, size }: StoredBytes): void {
    startAnswer(res, status, { 'Content-Length': String(size), ...headers });
    if (res.req.method === 'HEAD' || size === 0) return void res.end();
    // A client that goes away in the middle is not a fault of the home.
    pipeline(createReadStream(file, { start, end: start + size - 1 }), res).catch(error => log(`file not sent whole: ${(error as Error).message}`));
  }

  const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) =>
    send(res, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value));

  const html = (res: ServerResponse, status: number, page: string, headers: Record<string, string> = {}) =>
    send(res, status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...PAGE_HEADERS, ...headers }, page);

  // --- Development sign-in: fixed bearer tokens ---
  // Tokens are looked up by hash and never logged or echoed.
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  const users = new Map<string, Caller>(auth.tokens.map(t => [hash(t.token), { id: t.user, name: t.name, role: t.role }]));
  // What each token lets a client do on the MCP endpoint. An entry in the configuration can name fewer than all.
  const tokenScopes = new Map<string, Scope[]>(auth.tokens.map(t => [hash(t.token), t.scopes]));

  /**
   * The address a request came from, for the rate limit. Behind a proxy each
   * connection comes from the proxy, so the operator can name the header in
   * which that proxy gives the address. Only the last address in it counts:
   * the visitor can have sent the others.
   */
  function addressOf(req: IncomingMessage): string {
    const header = config.trusted_proxy_header === null ? undefined : req.headers[config.trusted_proxy_header];
    const last = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').at(-1)!.trim();
    return isIP(last) ? last : (req.socket.remoteAddress ?? '');
  }

  // --- Rate limit: a fixed window per caller ---
  const windows = new Map<string, { start: number; count: number }>();
  function overLimit(key: string, times = 1): boolean {
    const now = Date.now();
    const window = windows.get(key);
    if (!window || now - window.start >= 60_000) {
      if (windows.size > 10_000) windows.clear();
      windows.set(key, { start: now, count: 1 });
      return false;
    }
    window.count += 1;
    return window.count > config.rate_limit_per_minute * times;
  }
  /** Whether the next request would go above the limit. Counts nothing. */
  function atLimit(key: string): boolean {
    const window = windows.get(key);
    return window !== undefined && Date.now() - window.start < 60_000 && window.count >= config.rate_limit_per_minute;
  }

  // --- The bytes that the home holds at one time ---
  /** Of MCP requests that did not end. */
  const held = new Held();

  /**
   * Of answers that wait for a client to take them. An answer of `artifact_read`
   * holds its text two times, the second time as JSON in JSON, where each
   * quotation mark and each backslash is two characters. So the largest one has
   * some three times `max_read_bytes`. One caller can have four of those waiting.
   */
  const waiting = new Held();
  const maxWaiting = config.limits.max_read_bytes * 3 * 4;
  const maxWaitingOfAll = maxWaiting * 4;
  /** One answer always fits when nothing waits, however long it is: without that, nobody could ever get it. */
  const answerFits = (key: string, bytes: number): boolean =>
    (waiting.of(key) === 0 || waiting.of(key) + bytes <= maxWaiting) && (waiting.all === 0 || waiting.all + bytes <= maxWaitingOfAll);
  /** Counts an answer until its last byte went out or its connection closed. Call it before the answer is sent. */
  function holdAnswer(res: ServerResponse, key: string, bytes: number): void {
    if (bytes === 0 || res.destroyed) return;
    waiting.add(key, bytes);
    res.once('close', () => waiting.add(key, -bytes));
  }
  const TAKE_ANSWERS = 'This home holds as many bytes of answers that were not read as it can. Read them, then send the request again.';

  // --- MCP ---
  // An edit carries whole files, base64 included, so the body limit follows the artifact limit.
  const maxBody = Math.ceil(config.limits.max_artifact_bytes * 1.4) + 1024 * 1024;
  // The SDK serves both MCP revisions from this one handler: a request with the
  // per-request `_meta` of revision 2026-07-28 is served under it, and any
  // other request under 2025-11-25, each by a server object of its own. It
  // assigns no session identifier and keeps nothing between requests.
  const mcp = createMcpHandler(ctx => buildMcpServer(home, (ctx.authInfo?.extra?.who as McpCaller | undefined) ?? { caller: null, scopes: [] }, log), {
    maxRequestBodySize: maxBody,
    onerror: error => log(`mcp transport error: ${error.message}`),
  });

  // Requests must name a host this home answers to, and a browser page on
  // another site may not call the endpoint.
  const hostnames = [...new Set([new URL(config.public_url).hostname, 'localhost', '127.0.0.1', '[::1]'])];
  const validHost = hostHeaderValidation(hostnames);
  const validOrigin = originValidation(hostnames);

  // --- OAuth 2.1: the home as its own authorisation server ---
  const oauth = config.oauth.enabled
    ? new OAuthServer(config, { now: options.now, fetchClientDocument: options.fetchClientDocument, log })
    : null;
  const mcpResource = new URL(home.mcpUrl);
  // Where a client that was refused finds out how to sign in (RFC 9728).
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpResource);
  const resourceMetadata = oauth
    ? {
        ...buildOAuthProtectedResourceMetadata({
          oauthMetadata: oauth.metadata() as OAuthMetadata,
          resourceServerUrl: mcpResource,
          scopesSupported: [...SCOPES],
          resourceName: config.name,
          // Plain http is accepted only on this computer, which the configuration has already checked.
          dangerouslyAllowInsecureIssuerUrl: isLoopback(config.public_url),
        }),
        bearer_methods_supported: ['header'],
      }
    : null;

  const DEVELOPMENT_REALM = 'Portable Artifact reference home (development tokens)';
  const quoted = (value: string) => value.replace(/[\\"]/g, '\\$&');

  /**
   * Answers 401: the request has no valid token and the home will not serve
   * it without one. With OAuth on, the answer says where a client learns how
   * to sign in, which is what makes it start. `scope` is what the client asks
   * for when it does.
   *
   * `error` is the fault of a token that was sent. A request that carried no
   * token gets a challenge with no error code (RFC 6750, section 3.1), as in
   * the example of the MCP specification.
   *
   * With OAuth off there is no metadata to point at, and a client cannot learn
   * how to sign in. That does not conform to the specification, which is one
   * reason why a home with only development tokens is for development.
   */
  async function askForSignIn(res: ServerResponse, error: OAuthError | null, tool: string | null): Promise<void> {
    const scopes = challengeScopes(tool);
    const headers = { 'Cache-Control': 'no-store' };
    if (oauth && error) {
      const refusal = bearerAuthChallengeResponse(error, { requiredScopes: scopes, resourceMetadataUrl });
      return send(res, refusal.status, { ...Object.fromEntries(refusal.headers), ...headers }, await refusal.text());
    }
    const where = oauth ? `resource_metadata="${quoted(resourceMetadataUrl)}"` : `realm="${DEVELOPMENT_REALM}"`;
    const fault = error ? `error="invalid_token", error_description="${quoted(error.message)}", ` : '';
    const how = oauth ? 'Sign in to this home to do that.' : 'This development home needs one of its configured bearer tokens.';
    json(
      res,
      401,
      error ? { error: 'invalid_token', error_description: error.message } : { error: 'unauthorized', error_description: how },
      { 'WWW-Authenticate': `Bearer ${fault}scope="${scopes.join(' ')}", ${where}`, ...headers },
    );
  }

  /**
   * Answers 403: the token is valid and does not have the scope of the tool
   * (MCP: a scope that is found missing when a request is served). The
   * challenge names the scopes of the tool and those that the token has.
   */
  async function askForScope(res: ServerResponse, caller: Caller, tool: string, granted: readonly string[]): Promise<void> {
    log(`${caller.id} ${tool} insufficient_scope`);
    const scopes = challengeScopes(tool, granted);
    const message = `The access token does not let a client call ${tool}. Ask the person for access with the scopes: ${scopes.join(' ')}.`;
    const headers = { 'Cache-Control': 'no-store' };
    if (oauth) {
      const refusal = bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InsufficientScope, message), { requiredScopes: scopes, resourceMetadataUrl });
      return send(res, refusal.status, { ...Object.fromEntries(refusal.headers), ...headers }, await refusal.text());
    }
    json(
      res,
      403,
      { error: 'insufficient_scope', error_description: message },
      { 'WWW-Authenticate': `Bearer error="insufficient_scope", error_description="${quoted(message)}", scope="${scopes.join(' ')}", realm="${DEVELOPMENT_REALM}"`, ...headers },
    );
  }
  const invalidToken = (message: string) => new OAuthError(OAuthErrorCode.InvalidToken, message);

  // What every caller may ask for with no token, whatever the configuration
  // says about public reads: the requests by which a client connects and
  // learns what the home is (`server/discover` under revision 2026-07-28;
  // `initialize`, the notification after it and `ping` under 2025-11-25), and
  // the list of tools. None of them touches an artifact.
  const OPEN_METHODS = new Set(['server/discover', 'initialize', 'notifications/initialized', 'ping', 'tools/list']);

  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  /** The name of the tool that a message calls, or null when it is no call of a tool. */
  const calledTool = (message: unknown): string | null =>
    isObject(message) && message.method === 'tools/call' && isObject(message.params) && typeof message.params.name === 'string' ? message.params.name : null;
  /**
   * The tool of a request whose body is too large to read. Revision 2026-07-28
   * gives the name in a header. Without it: what makes a request this large is
   * the content of files, so it is a call of a tool that writes.
   */
  const toolOfLarge = (req: IncomingMessage): string => {
    const named = req.headers['mcp-name'];
    return typeof named === 'string' ? named : 'artifact_edit';
  };

  /**
   * Hands one request to the MCP handler and sends the answer. The whole
   * answer is read before any of it is sent, so that a refusal found while the
   * request was served can become a 401 in place of it. `holder` is the user or
   * the address for which the answer counts while it waits.
   */
  async function serveMcp(req: IncomingMessage, res: ServerResponse, raw: Buffer, caller: Caller | null, scopes: readonly string[], holder: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(raw.toString('utf8'));
    } catch {
      // The MCP handler answers a body that is not JSON.
    }
    // Neither revision has batches. One would get past the rate limit, which counts requests, and one 403 would hide what its other calls did.
    if (Array.isArray(message)) return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one JSON-RPC message in each request, not an array of them.' } });
    // Before anything looks at the arguments, also at whether they are an object.
    const tool = calledTool(message);
    if (caller && tool !== null && lacksScope(tool, scopes)) return askForScope(res, caller, tool, scopes);
    // Before the call runs: an edit that was stored must not get an answer that says to send it again.
    if (!answerFits(holder, 1)) return rateLimited(res, TAKE_ANSWERS, 5);
    let signIn: string | null = null;
    let busy: string | null = null;
    let unsent = () => {};
    const notSent = new Promise<null>(resolve => (unsent = () => resolve(null)));
    const who: McpCaller = { caller, scopes, onRefused: name => (signIn = name), onBusy: why => (busy = why), onUnsent: () => unsent() };

    // The handler gets the headers that MCP defines and nothing that says who
    // the caller is: the token has been checked here and is not passed on.
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string' && !['content-length', 'authorization', 'cookie'].includes(name)) headers.set(name, value);
    }
    const gone = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) gone.abort();
    });
    const request = new Request(home.mcpUrl, { method: 'POST', headers, signal: gone.signal, ...(message === undefined ? { body: raw.toString('utf8') } : {}) });
    const answer = mcp.fetch(request, {
      ...(message === undefined ? {} : { parsedBody: message }),
      // The way to hand `who` to the factory above. Nothing reads the other fields.
      authInfo: { token: '', clientId: '', scopes: [...scopes], extra: { who } },
    });
    const whole = answer.then(async response => ({ response, body: Buffer.from(await response.arrayBuffer()) }));
    const got = await Promise.race([whole, notSent]);
    if (res.destroyed) return;
    if (signIn !== null) return askForSignIn(res, null, signIn);
    if (busy !== null) return rateLimited(res, busy, 5);
    // A request that has an `id` gets a message. Without this, the client would see no result and no error, or wait for ever.
    if (isObject(message) && message.id !== undefined && (got === null || (got.response.ok && got.body.length === 0))) {
      log(`${caller?.id ?? 'anonymous'} ${tool ?? String(message.method)} FAULT the MCP handler gave no answer`);
      // Ends what the handler still holds for the request.
      whole.catch(() => {});
      gone.abort();
      return json(res, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32603, message: FAULT } }, { 'Cache-Control': 'no-store' });
    }
    const { response, body } = got ?? (await whole);
    // Calls that run at the same time can together make more than fits. A call that changed something always gets its answer, and that is a small one.
    if (!answerFits(holder, body.length) && (tool === null || scopeOf(tool) === SCOPE_READ)) return rateLimited(res, TAKE_ANSWERS, 5);
    holdAnswer(res, holder, body.length);
    send(res, response.status, Object.fromEntries(response.headers), body);
  }

  const rateLimited = (res: ServerResponse, why = 'Too many requests. Try again in a minute.', seconds = 60) =>
    json(res, 429, { error: 'rate_limited', error_description: why }, { 'Retry-After': String(seconds) });

  /**
   * Reads a request that has no valid token as far as the answer needs it: the
   * method, the tool of a call, whose scopes the 401 names, and the artifact
   * that the call is about. Such a request is small if the home serves it at
   * all, so no more than 64 KiB is read.
   */
  async function readUnsigned(req: IncomingMessage): Promise<{ raw: Buffer | null; method: string | null; tool: string | null; id?: unknown }> {
    const raw = await readBody(req, 64 * 1024);
    if (!raw) return { raw, method: null, tool: toolOfLarge(req) };
    let message: unknown = null;
    try {
      message = JSON.parse(raw.toString('utf8'));
    } catch {
      // Not JSON: treated like any other request that cannot be served without a token.
    }
    if (!isObject(message)) return { raw, method: null, tool: null };
    const given = isObject(message.params) ? message.params.arguments : undefined;
    return { raw, method: typeof message.method === 'string' ? message.method : null, tool: calledTool(message), id: isObject(given) ? given.id : undefined };
  }

  /**
   * A request to the MCP endpoint with no token at all. It is answered if it
   * is one of the open requests above. A call of a tool is answered only for
   * a public read, where the configuration permits that
   * (`anonymous_mcp_read`), and only if the artifact is public. That is found
   * before each other check of the call, also before the one of the version of
   * the specification that it declares. Everything else gets 401, the same for
   * an artifact that is not there and for one that needs sign-in.
   */
  async function handleAnonymousMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = `ip:${addressOf(req)}`;
    if (overLimit(address)) return rateLimited(res);
    const { raw, method, tool, id } = await readUnsigned(req);
    const open = method !== null && (OPEN_METHODS.has(method) || (tool !== null && auth.anonymous_mcp_read && PUBLIC_READ_TOOLS.has(tool) && home.isPublic(id)));
    if (!open || !raw) return askForSignIn(res, null, tool);
    await serveMcp(req, res, raw, null, [], address);
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The home offers no stream and no session under either revision, so the
    // endpoint has one method. This comes before each other check, because it
    // says nothing about any artifact.
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed', error_description: 'This endpoint answers POST only.' }, { Allow: 'POST' });
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    if (req.headers.authorization === undefined) return handleAnonymousMcp(req, res);

    // A token was sent. It must be valid, whatever the request asks for.
    let caller: Caller | null = null;
    let scopes: readonly string[] = [];
    // A token that is not valid counts against the address it came from, so that tokens cannot be tried without end. An
    // address over the limit gets the same answer for each token, and the home looks at none: if not, the status would
    // still tell which one is correct. The count is apart from that of the pages, so that a visitor who loads many
    // pages does not stop the people who signed in behind the same address.
    const tries = `wrong-token:${addressOf(req)}`;
    if (atLimit(tries)) return rateLimited(res);
    const refuseToken = async (error: OAuthError) => (overLimit(tries) ? rateLimited(res) : askForSignIn(res, error, (await readUnsigned(req)).tool));
    const sent = auth.bearer_tokens ? (/^Bearer +(\S+)$/i.exec(req.headers.authorization)?.[1] ?? null) : null;
    const developer = sent !== null ? users.get(hash(sent)) : undefined;
    if (developer) {
      caller = developer;
      scopes = tokenScopes.get(hash(sent!)) ?? [];
    } else if (oauth) {
      try {
        const info: AuthInfo = await verifyBearerToken(req.headers.authorization, { verifier: oauth.verifier, expectedResource: mcpResource, resourceMetadataUrl });
        caller = info.extra!.caller as Caller;
        scopes = info.scopes;
      } catch (error) {
        // Anything but a refusal of the token is a fault in this home, and is answered as one.
        if (!(error instanceof OAuthError)) throw error;
        return refuseToken(error);
      }
    }
    if (!caller) return refuseToken(invalidToken('The token is not one of this home.'));
    if (overLimit(`user:${caller.id}`)) return rateLimited(res);
    const { id } = caller;
    // Only an edit, a create and an upload of content in a call are large.
    const max = caller.role === 'viewer' || !scopes.includes(SCOPE_WRITE) ? Math.min(MAX_READER_BODY, maxBody) : maxBody;
    let mine = 0;
    let full = false;
    const fits = (bytes: number) => held.of(id) + bytes <= max * 2 && held.all + bytes <= maxBody * 6;
    const take = (bytes: number): boolean => {
      if (!fits(bytes)) {
        full = true;
        return false;
      }
      held.add(id, bytes);
      mine += bytes;
      return true;
    };
    try {
      const raw = await readBody(req, max, take);
      if (full) return rateLimited(res, 'This home holds as much of the requests that did not end as it can. Wait for the answers, then send the request again.', 5);
      if (!raw && lacksScope(toolOfLarge(req), scopes)) return askForScope(res, caller, toolOfLarge(req), scopes);
      if (!raw) return json(res, 413, { error: 'too_large', error_description: `The request is larger than ${max} bytes.${max < maxBody ? ' This caller cannot change an artifact, so no request of it needs to be larger.' : ''}` });
      await serveMcp(req, res, raw, caller, scopes, `user:${id}`);
    } finally {
      held.add(id, -mine);
    }
  }

  // The sign-in page posts to itself and loads nothing. It leaves for the
  // client's redirect address through the page `leavingPage`, not through a
  // redirect, so `form-action 'self'` holds whatever that address is.
  const signInHeaders = {
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
  };

  function sendOutcome(res: ServerResponse, outcome: AuthorizeOutcome): void {
    if (outcome.kind === 'page') return html(res, 200, signInPage(config.name, outcome.view), signInHeaders);
    if (outcome.kind === 'error') return html(res, outcome.status, signInProblemPage(config.name, outcome.message), signInHeaders);
    html(res, 200, leavingPage(config.name, outcome.location), signInHeaders);
  }

  const FORM_TYPE = 'application/x-www-form-urlencoded';
  const hasType = (req: IncomingMessage, type: string) => String(req.headers['content-type'] ?? '').toLowerCase().split(';')[0]!.trim() === type;

  /** The authorisation server's endpoints. Returns false if the path is not one of them. */
  async function handleOAuth(req: IncomingMessage, res: ServerResponse, url: URL, server: OAuthServer): Promise<boolean> {
    const path = url.pathname;
    if (!['/oauth/authorize', '/oauth/token', '/oauth/register'].includes(path)) return false;
    if (!validHost(req, res)) return true;
    if (overLimit(`ip:${addressOf(req)}`)) {
      json(res, 429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      return true;
    }
    const post = req.method === 'POST';

    if (path === '/oauth/authorize') {
      if (req.method === 'GET') {
        sendOutcome(res, await server.authorize(url.searchParams));
        return true;
      }
      if (!post) {
        json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, POST' });
        return true;
      }
      // Only this home's own sign-in page may submit the form.
      const from = req.headers.origin;
      if (!hasType(req, FORM_TYPE) || (from !== undefined && from !== config.public_url)) {
        html(res, 403, signInProblemPage(config.name, 'That request did not come from this home\'s sign-in page.'), signInHeaders);
        return true;
      }
      const body = await readBody(req, 16 * 1024);
      if (!body) {
        html(res, 413, signInProblemPage(config.name, 'That request is too large.'), signInHeaders);
        return true;
      }
      sendOutcome(res, server.decide(new URLSearchParams(body.toString('utf8'))));
      return true;
    }

    // The two endpoints a client calls directly. A page in a browser may not.
    if (!validOrigin(req, res)) return true;
    if (!post) {
      json(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      return true;
    }
    const body = await readBody(req, 64 * 1024);
    if (!body) {
      json(res, 413, { error: 'invalid_request', error_description: 'The request is too large.' });
      return true;
    }
    if (path === '/oauth/token') {
      if (!hasType(req, FORM_TYPE)) {
        json(res, 400, { error: 'invalid_request', error_description: `The body must be ${FORM_TYPE}.` });
        return true;
      }
      const reply = await server.token(new URLSearchParams(body.toString('utf8')));
      json(res, reply.status, reply.body, reply.headers);
      return true;
    }
    if (!hasType(req, 'application/json')) {
      json(res, 400, { error: 'invalid_client_metadata', error_description: 'The body must be application/json.' });
      return true;
    }
    let metadata: unknown;
    try {
      metadata = JSON.parse(body.toString('utf8'));
    } catch {
      json(res, 400, { error: 'invalid_client_metadata', error_description: 'The body must be JSON.' });
      return true;
    }
    const reply = server.register(metadata, addressOf(req));
    json(res, reply.status, reply.body, reply.headers);
    return true;
  }

  // --- The application origin ---
  const sessions = new WebSessions(config, options.now);
  /** Sends what a frame loads: a file from the disk, or a document that this home made, which counts while it waits. */
  const sendFrame = (res: ServerResponse, status: number, headers: Record<string, string>, body: string | Uint8Array | StoredBytes = ''): void => {
    if (typeof body === 'object' && 'file' in body) return sendStored(res, status, headers, body);
    const [key, bytes] = [`ip:${addressOf(res.req)}`, Buffer.byteLength(body)];
    if (bytes > 0 && !answerFits(key, bytes)) return send(res, 429, { 'Retry-After': '5', 'Cache-Control': 'no-store' });
    holdAnswer(res, key, bytes);
    send(res, status, headers, body);
  };
  const frames = new FrameFiles(home, sendFrame, options.now);
  const page = (res: ServerResponse, status: number, body: string, policy = pagePolicy(), headers: Record<string, string> = {}) =>
    html(res, status, body, { 'Content-Security-Policy': policy, 'X-Frame-Options': 'DENY', ...NO_OPENER, Vary: 'Accept, Cookie', ...headers });
  /** Whether the `Accept` header asks for the descriptor, and not for the page. */
  const wantsDescriptor = (req: IncomingMessage): boolean => (req.method === 'GET' || req.method === 'HEAD') && String(req.headers.accept ?? '').toLowerCase().includes(DESCRIPTOR_TYPE);
  const DESCRIPTOR_HEADERS = { 'Content-Type': `${DESCRIPTOR_TYPE}; charset=utf-8`, 'Cache-Control': 'no-store', ...NO_OPENER, Vary: 'Accept' };
  // Nothing in this answer depends on the address, or on whether there is an artifact. Only the `Accept` header selects
  // one of the two forms, also at an address that has not the form of one of an artifact.
  const nothingHere = (res: ServerResponse, person: Caller | null) =>
    wantsDescriptor(res.req)
      ? send(res, 404, DESCRIPTOR_HEADERS, JSON.stringify({ error: { code: 'not_found', message: 'There is no such artifact, or you may not see it.' } }))
      : page(res, 404, notFoundPage(config.name, person));

  /** The limit on the home's own pages: for each person who signed in, and for each address of a visitor. */
  const pagesOverLimit = (req: IncomingMessage): boolean => {
    const person = sessions.caller(req);
    return overLimit(person ? `page:${person.id}` : `ip:${addressOf(req)}`);
  };

  /** Reads a form that one of this home's own pages sent. Answers the request and gives null when it is something else. */
  async function ownForm(req: IncomingMessage, res: ServerResponse): Promise<URLSearchParams | null> {
    if (!validHost(req, res)) return null;
    if (!sessions.isOwnPage(req) || !hasType(req, FORM_TYPE)) {
      page(res, 403, refusedPage(config.name, `That request did not come from a page of this home. Open ${config.public_url} and try again.`));
      return null;
    }
    const body = await readBody(req, 16 * 1024);
    if (!body) {
      page(res, 413, refusedPage(config.name, 'That request is too large.'));
      return null;
    }
    return new URLSearchParams(body.toString('utf8'));
  }
  const goTo = (res: ServerResponse, path: string, headers: Record<string, string> = {}) => send(res, 303, { Location: path, 'Cache-Control': 'no-store', ...headers });

  /** The sign-in of a person to the home's own pages. */
  async function handleSignIn(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const show = (back: string, problem?: string) =>
      page(res, 200, webSignInPage(config.name, { users: sessions.people(), needsToken: sessions.needsToken, back, ...(problem ? { problem } : {}) }));
    if (req.method !== 'POST') {
      // The page for an artifact that is not there cannot say where it is, because it is the same at each address.
      // The browser says it: the address of a page of this home comes with a request from that page.
      let back = url.searchParams.get('return');
      const from = req.headers.referer;
      if (back === null && from?.startsWith(`${config.public_url}/`)) back = from.slice(config.public_url.length);
      return show(safeReturn(back));
    }
    const form = await ownForm(req, res);
    if (!form) return;
    const back = safeReturn(form.get('return'));
    const result = sessions.signIn(form.get('user'), form.get('token'));
    return 'problem' in result ? show(back, result.problem) : goTo(res, back, { 'Set-Cookie': result.cookie });
  }

  /** One request of the page runtime, from HOST_SCRIPT in the page of an artifact. */
  async function handleRuntime(req: IncomingMessage, res: ServerResponse, slug: string, url: URL): Promise<void> {
    if (!validHost(req, res)) return;
    const refuse = (status: number, error: string, headers: Record<string, string> = {}) => json(res, status, { error }, { 'Cache-Control': 'no-store', ...headers });
    // Three signs that the script of the home's own page sent this, and not a page on a different site or the page in the frame.
    if (req.headers[RUNTIME_HEADER] !== '1' || !sessions.isOwnPage(req) || !hasType(req, 'application/json')) return refuse(403, 'forbidden');
    const person = sessions.caller(req);
    // A limit of its own, so that a page that asks without end does not keep the person from the rest of the home.
    if (overLimit(person ? `runtime:${person.id}` : `runtime-ip:${addressOf(req)}`, 2)) return refuse(429, 'rate_limited', { 'Retry-After': '60' });
    const raw = await readBody(req, MAX_RUNTIME_BODY);
    if (!raw) return refuse(413, 'too_large');
    const context = home.runtimeContext(person, slug, url.searchParams.get('version') ?? undefined);
    if (!context) return refuse(403, 'forbidden');
    let body: unknown;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      return refuse(400, 'invalid_request');
    }
    json(res, 200, runtimeAnswer(context, body, fault => log(`fault in the page runtime: ${(fault as Error)?.stack ?? fault}`)), { 'Cache-Control': 'no-store' });
  }

  /** Where the owner of an artifact reads and clears the shared data of its pages. For each other person this page is not there. */
  async function handleData(req: IncomingMessage, res: ServerResponse, slug: string, url: URL): Promise<void> {
    const person = sessions.caller(req);
    const view = person && home.view(person, slug);
    const form = req.method === 'POST' ? await ownForm(req, res) : null;
    if (req.method === 'POST' && !form) return;
    if (!person || !view || home.roleOn(person, view.meta) !== 'owner') return nothingHere(res, person);
    const who = { artifact: view.meta.slug, person: { id: person.id, role: 'owner' as const } };
    const artifactPath = `/a/${slug}`;
    const dataPath = `${artifactPath}/data`;
    if (form) {
      if (form.get('confirm') !== 'yes') return goTo(res, dataPath);
      home.runtime.clearShared(who);
      return goTo(res, `${dataPath}?cleared=1`);
    }
    try {
      const { keys, next } = home.runtime.list(who, 'shared', { limit: 25, cursor: url.searchParams.get('cursor') ?? undefined });
      const entries = keys.map(({ key }) => ({ key, value: home.runtime.get(who, 'shared', key).value }));
      page(res, 200, dataPage({ homeName: config.name, title: String(view.descriptor.title), artifactPath, dataPath, entries, next, cleared: url.searchParams.has('cleared') && keys.length === 0 }));
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      // A cursor that this home did not make.
      goTo(res, dataPath);
    }
  }

  function handleIndex(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const person = sessions.caller(req);
    const cursor = url.searchParams.get('cursor');
    let listed: { items?: unknown; next?: unknown } = {};
    try {
      if (person) listed = home.list(person, cursor ? { cursor } : {});
    } catch (error) {
      if (!(error instanceof Fail)) throw error;
    }
    page(
      res,
      200,
      indexPage({
        homeName: config.name,
        mcpUrl: home.mcpUrl,
        oauth: oauth !== null,
        person,
        items: (listed.items ?? []) as { id: string; title: string; kind: string; updated: string }[],
        next: listed.next as string | undefined,
      }),
    );
  }

  async function handleApp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = addressIn(req);
    const path = url.pathname;
    // Here and not in each answer, so that no answer can be without it.
    if (path.startsWith('/a/')) for (const [name, value] of Object.entries(NO_OPENER)) res.setHeader(name, value);
    // HTTP/1.1 needs this answer. Node can give it, but then without the header above.
    if (req.headers.host === undefined && req.httpVersion === '1.1') return json(res, 400, { error: 'invalid_request' }, { Connection: 'close' });

    if (path === '/mcp') return handleMcp(req, res);
    if (path.startsWith('/mcp/')) return json(res, 404, { error: 'not_found' });
    if (oauth && (await handleOAuth(req, res, url, oauth))) return;

    const inArtifact = /^\/a\/([a-z0-9]{8,40})\/(runtime|data)$/.exec(path);
    if (inArtifact?.[2] === 'runtime' && req.method === 'POST') return handleRuntime(req, res, inArtifact[1]!, url);
    if (path === '/sign-in' || path === '/sign-out' || inArtifact?.[2] === 'data') {
      const permitted = path === '/sign-out' ? ['POST'] : ['GET', 'HEAD', 'POST'];
      if (!permitted.includes(req.method ?? '')) return json(res, 405, { error: 'method_not_allowed' }, { Allow: permitted.join(', ') });
      // A sign-in counts by address, also in a browser that has a session, so that tokens cannot be tried without end.
      const over = path === '/sign-in' && req.method === 'POST' ? overLimit(`ip:${addressOf(req)}`) : pagesOverLimit(req);
      if (over) return json(res, 429, { error: 'rate_limited' }, { 'Retry-After': '60' });
      if (inArtifact) return handleData(req, res, inArtifact[1]!, url);
      if (path === '/sign-in') return handleSignIn(req, res, url);
      const form = await ownForm(req, res);
      return form ? goTo(res, safeReturn(form.get('return')), { 'Set-Cookie': sessions.signOut(req) }) : undefined;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
    if (pagesOverLimit(req)) return json(res, 429, { error: 'rate_limited' }, { 'Retry-After': '60' });

    if (path === '/.well-known/portable-artifact') {
      return json(res, 200, home.metadata(), { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=300' });
    }

    // The documents by which an MCP client finds the authorisation server. A
    // client asks for the first under the endpoint's path, then at the root.
    if (oauth) {
      const open = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=300' };
      if (path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-protected-resource') return json(res, 200, resourceMetadata, open);
      if (path === '/.well-known/oauth-authorization-server') return json(res, 200, oauth.metadata(), open);
    }

    if (path === '/') return handleIndex(req, res, url);

    const match = /^\/a\/([a-z0-9]{8,40})$/.exec(path);
    if (match) {
      const asDescriptor = wantsDescriptor(req);
      // The descriptor at this address is for a public artifact only, and follows from no cookie and no token: a client
      // sends its token to the MCP endpoint and nowhere else. A browser shows the page to the person who signed in.
      const person = asDescriptor ? null : sessions.caller(req);
      const view = home.view(person, match[1]!, asDescriptor ? undefined : (url.searchParams.get('version') ?? undefined));
      // An artifact that does not exist and one the caller may not see get the same response.
      if (!view) return nothingHere(res, person);
      if (asDescriptor) return send(res, 200, DESCRIPTOR_HEADERS, JSON.stringify(view.descriptor));
      const frame = await frames.view(view.meta.slug, view.shown);
      if (!frame) throw new Error(`The entry file of ${view.meta.slug} ${view.shown} is not there.`);
      const address = `/a/${view.meta.slug}`;
      const context = home.runtimeContext(person, view.meta.slug, view.shown);
      let dataPath: string | null = null;
      if (person && home.roleOn(person, view.meta) === 'owner') {
        const who = { artifact: view.meta.slug, person: { id: person.id, role: 'owner' as const } };
        // Also for an artifact that no longer declares storage, while there is data.
        const declared = context?.capabilities.includes('storage');
        if (declared || home.runtime.list(who, 'shared', { limit: 1 }).keys.length > 0) dataPath = `${address}/data`;
      }
      const history = home.historyPage(view.meta, url.searchParams.get('history'));
      const body = artifactPage({
        homeName: config.name,
        mcpUrl: home.mcpUrl,
        descriptor: view.descriptor,
        history,
        notGiven: context ? notGiven(context) : [],
        shown: view.shown,
        frame,
        person,
        path: view.shown === history.current ? address : `${address}?version=${view.shown}`,
        dataPath,
      });
      return page(res, 200, body, pagePolicy(frame));
    }

    return nothingHere(res, sessions.caller(req));
  }

  // --- The content origin ---
  async function handleContent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = addressIn(req);
    // A page in the frame can look for a file that is not there, so it may read this answer too.
    const missing = () => send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' }, 'Not found');

    // /u/<upload>/<secret>: the link from artifact_upload. The address is the only credential, and an access token
    // that comes with it is not looked at. Each other address takes no bytes.
    const upload = /^\/u\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'PUT' && upload) {
      // The rest of a body that is refused is not read, so the connection cannot be used again.
      const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
        send(res, status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close', ...headers }, message);
      if (overLimit(`ip:${addressOf(req)}`)) return refuse(429, 'Too many requests. Try again in a minute.', { 'Retry-After': '60' });
      const length = req.headers['content-length'];
      const taken = await home.uploads.receive(upload[1]!, upload[2]!, req, length === undefined ? null : Number(length));
      if (res.destroyed) return;
      if (taken.ok) return send(res, 204, { 'Cache-Control': 'no-store' });
      return taken.status === null ? void res.destroy() : refuse(taken.status, taken.message);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { Allow: upload ? 'PUT' : 'GET, HEAD' });
    // One artifact can have hundreds of files, so the limit is higher here, and apart from the one of the application.
    if (overLimit(`files:${addressOf(req)}`, 20)) return send(res, 429, { 'Retry-After': '60' });

    let parts: string[];
    try {
      parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    } catch {
      return missing();
    }

    if (await frames.respond(req, res, parts)) return;

    // /f/<slug>/<sha256>/<name>?exp&sig: a short-lived link from artifact_read.
    if (parts[0] === 'f' && parts.length === 4) {
      const [, slug, sha, name] = parts as [string, string, string, string];
      if (!home.checkLink('f', [slug, sha, name], url.searchParams.get('exp'), url.searchParams.get('sig'))) return missing();
      if (!home.store.meta(slug) || !home.store.hasBlob(slug, sha)) return missing();
      // The bytes are only looked at here, for the media type. They go out from the disk.
      const bytes = home.store.readBlob(slug, sha);
      return sendStored(res, 200, downloadHeaders(`${config.content_url}/f/${slug}/`, mediaTypeOf(name, bytes), bytes), home.store.blobPart(slug, sha, 0, bytes.length));
    }

    // /x/<export>/<name>?exp&sig: a short-lived link from artifact_export.
    if (parts[0] === 'x' && parts.length === 3) {
      const [, exportId, name] = parts as [string, string, string];
      if (!home.checkLink('x', [exportId, name], url.searchParams.get('exp'), url.searchParams.get('sig'))) return missing();
      const bundle = home.exports.read(exportId);
      if (!bundle) return missing();
      return sendStored(res, 200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' }, bundle);
    }

    return missing();
  }

  /** For each connection: the answers that are not finished, and the answer to its last request. */
  const answering = new WeakMap<Duplex, { open: Set<ServerResponse>; last: ServerResponse }>();
  const guard = (handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) => (req: IncomingMessage, res: ServerResponse) => {
    const open = (answering.get(req.socket)?.open ?? new Set<ServerResponse>()).add(res);
    answering.set(req.socket, { open, last: res });
    const ended = () => open.delete(res);
    res.once('finish', ended).once('close', ended);
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(error => {
        if (error instanceof Busy && !res.headersSent) return rateLimited(res, error.message, 5);
        log(`fault: ${(error as Error).stack ?? error}`);
        if (!res.headersSent) json(res, 500, { error: 'server_error' });
        else res.destroy();
      });
  };

  /**
   * Answers what Node cannot read as a request, for example a header that is
   * too long. No handler of the home sees it, so the headers that each answer
   * must have are here also. These bytes go on the connection as they are, so
   * this first makes sure that a client reads them as the answer to that
   * request: not in the middle of an earlier answer, not in the place of one
   * that did not start, and not as a second answer to a request whose body
   * still arrives. In those cases the connection only closes.
   */
  const answered = new WeakSet<Duplex>();
  const unreadable = (headers: Record<string, string>, takesAnswer: (res: ServerResponse) => boolean = () => true) => (error: NodeJS.ErrnoException, socket: Duplex) => {
    // What still arrives after this answer gives the same error again.
    if (answered.has(socket)) return;
    const { open, last } = answering.get(socket) ?? { open: new Set(), last: null };
    // While the last request is not complete, the fault is in its body. After that, it is in a request that no handler saw.
    const inBody = last !== null && !last.req.complete;
    const own = inBody ? open.size === 1 && !last.headersSent && takesAnswer(last) : open.size === 0;
    if (!socket.writable || error.code === 'ECONNRESET' || !own) return void socket.destroy();
    answered.add(socket);
    const status = error.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : '400 Bad Request';
    const lines = Object.entries({ ...COMMON_HEADERS, 'Cache-Control': 'no-store', ...headers, 'Content-Length': '0', Connection: 'close' }).map(([name, value]) => `${name}: ${value}\r\n`);
    socket.end(`HTTP/1.1 ${status}\r\n${lines.join('')}\r\n`);
    // Not at once: a client that still sends can lose an answer when the connection is cut.
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
  };

  const appServer = createServer({ requireHostHeader: false }, guard(handleApp));
  // The address is not known here. It can be that of an artifact, so each such answer has the header of those.
  appServer.on('clientError', unreadable(NO_OPENER));
  // Without this, Node answers 417 to an `Expect` header that it does not know, also with no header of the home.
  appServer.on('checkExpectation', guard((_req, res) => json(res, 417, { error: 'expectation_failed' }, NO_OPENER)));

  const contentServer = createServer(guard(handleContent));
  // For a PUT whose body stopped, or has more bytes than its length, a status such as 400 would say that the upload
  // link is not used.
  contentServer.on('clientError', unreadable({}, res => res.req.method !== 'PUT'));
  // Node cuts a request that takes more than five minutes. A PUT can take as long as its link works, and `Uploads` stops
  // it at that time. The limit of Node stays for each other request that does not end. Its limit for the headers stays too.
  contentServer.requestTimeout = (config.link_seconds + 60) * 1000;

  const appPort = await listen(appServer, config.listen.port, config.listen.host);
  const contentPort = await listen(contentServer, config.listen.content_port, config.listen.host);

  // An upload that nobody used, and a bundle whose links ended, go at their time, also when nobody makes a new one.
  const sweeper = setInterval(() => home.sweep(), 60_000);
  sweeper.unref();

  return {
    home,
    oauth,
    appPort,
    contentPort,
    close: async () => {
      clearInterval(sweeper);
      await Promise.all([close(appServer), close(contentServer), mcp.close()]);
      home.close();
    },
  };
}
