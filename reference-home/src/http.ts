// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The two HTTP servers of the home.
//
//   The application origin (`public_url`) serves the MCP endpoint, the page and
//   the descriptor at each artifact's address, and the home metadata.
//
//   The content origin (`content_url`) serves artifact files and downloads, and
//   nothing else. It is a separate origin so that a page, which anyone with
//   edit access can write, can never reach the application.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { Config } from './config.ts';
import { Home } from './home.ts';
import type { Caller, HomeOptions } from './home.ts';
import { buildMcpServer } from './mcp.ts';
import type { Log } from './mcp.ts';
import { DESCRIPTOR_TYPE, artifactPage, indexPage, notFoundPage } from './pages.ts';
import { isTextType } from './paths.ts';

export interface RunningHome {
  home: Home;
  /** Where the application origin is listening. */
  appPort: number;
  /** Where the content origin is listening. */
  contentPort: number;
  close(): Promise<void>;
}

export interface StartOptions extends HomeOptions {
  log?: Log;
}

const COMMON_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-DNS-Prefetch-Control': 'off' };

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Uint8Array = ''): void {
  res.writeHead(status, { ...COMMON_HEADERS, 'Content-Length': String(Buffer.byteLength(body)), ...headers });
  res.end(body);
}

const json = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) =>
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value));

const html = (res: ServerResponse, status: number, page: string, headers: Record<string, string> = {}) =>
  send(res, status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers }, page);

function listen(server: HttpServer, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port));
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

  // --- Development sign-in: fixed bearer tokens ---
  // Tokens are looked up by hash and never logged or echoed.
  const hash = (token: string) => createHash('sha256').update(token).digest('hex');
  const users = new Map<string, Caller>(auth.tokens.map(t => [hash(t.token), { id: t.user, name: t.name, role: t.role }]));

  function bearer(req: IncomingMessage): Caller | null {
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer +(\S+)$/i.exec(header) : null;
    return match ? (users.get(hash(match[1]!)) ?? null) : null;
  }

  // --- Rate limit: a fixed window per caller ---
  const windows = new Map<string, { start: number; count: number }>();
  function overLimit(key: string): boolean {
    const now = Date.now();
    const window = windows.get(key);
    if (!window || now - window.start >= 60_000) {
      if (windows.size > 10_000) windows.clear();
      windows.set(key, { start: now, count: 1 });
      return false;
    }
    window.count += 1;
    return window.count > config.rate_limit_per_minute;
  }

  // --- MCP ---
  // An edit carries whole files, base64 included, so the body limit follows the artifact limit.
  const maxBody = Math.ceil(config.limits.max_artifact_bytes * 1.4) + 1024 * 1024;
  const mcp = createMcpHandler(ctx => buildMcpServer(home, (ctx.authInfo?.extra?.caller as Caller | undefined) ?? null, log), {
    maxRequestBodySize: maxBody,
    onerror: error => log(`mcp transport error: ${error.message}`),
  });
  const mcpNode = toNodeHandler(mcp, { maxRequestBodySize: maxBody, onerror: error => log(`mcp adapter error: ${error.message}`) });

  // Requests must name a host this home answers to, and a browser page on
  // another site may not call the endpoint.
  const hostnames = [...new Set([new URL(config.public_url).hostname, 'localhost', '127.0.0.1', '[::1]'])];
  const validHost = hostHeaderValidation(hostnames);
  const validOrigin = originValidation(hostnames);

  async function handleMcp(req: IncomingMessage, res: ServerResponse, pathToken: string | null): Promise<void> {
    if (!validHost(req, res) || !validOrigin(req, res)) return;
    const caller = pathToken !== null ? (users.get(hash(pathToken)) ?? null) : bearer(req);
    if (!caller) {
      // Real OAuth 2.1, with the discovery documents MCP clients look for, is not implemented.
      json(
        res,
        401,
        { error: 'invalid_token', error_description: 'This development home needs one of its configured bearer tokens.' },
        { 'WWW-Authenticate': 'Bearer realm="Portable Artifact reference home (development tokens)", error="invalid_token"' },
      );
      return;
    }
    if (overLimit(`user:${caller.id}`)) {
      json(res, 429, { error: 'rate_limited', error_description: 'Too many requests. Try again in a minute.' }, { 'Retry-After': '60' });
      return;
    }
    const info: AuthInfo = {
      token: 'development-token',
      clientId: 'development',
      scopes: [],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      extra: { caller },
    };
    (req as IncomingMessage & { auth?: AuthInfo }).auth = info;
    await mcpNode(req, res);
  }

  // --- The application origin ---
  const pageHeaders = (frameOrigin: string | null) => ({
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-src ${frameOrigin ?? "'none'"}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    Vary: 'Accept, Authorization',
  });

  async function handleApp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://home.invalid');
    const path = url.pathname;

    if (path === '/mcp') return handleMcp(req, res, null);
    if (path.startsWith('/mcp/')) {
      const token = path.slice('/mcp/'.length);
      if (!auth.allow_token_in_url || !token || token.includes('/')) return json(res, 404, { error: 'not_found' });
      return handleMcp(req, res, token);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
    if (overLimit(`ip:${req.socket.remoteAddress ?? ''}`)) return json(res, 429, { error: 'rate_limited' }, { 'Retry-After': '60' });

    if (path === '/.well-known/portable-artifact') {
      return json(res, 200, home.metadata(), { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=300' });
    }

    if (path === '/') return html(res, 200, indexPage(config.name, home.mcpUrl), pageHeaders(null));

    const match = /^\/a\/([a-z0-9]{8,40})$/.exec(path);
    if (match) {
      const wantsDescriptor = String(req.headers.accept ?? '').toLowerCase().includes(DESCRIPTOR_TYPE);
      const caller = bearer(req);
      const view = home.view(caller, match[1]!, wantsDescriptor ? undefined : (url.searchParams.get('version') ?? undefined));
      // An artifact that does not exist and one the caller may not see get the same response.
      if (!view) {
        return wantsDescriptor
          ? send(res, 404, { 'Content-Type': `${DESCRIPTOR_TYPE}; charset=utf-8`, 'Cache-Control': 'no-store', Vary: 'Accept, Authorization' }, JSON.stringify({ error: { code: 'not_found', message: 'There is no such artifact, or you may not see it.' } }))
          : html(res, 404, notFoundPage(config.name), pageHeaders(null));
      }
      if (wantsDescriptor) {
        return send(res, 200, { 'Content-Type': `${DESCRIPTOR_TYPE}; charset=utf-8`, 'Cache-Control': 'no-store', Vary: 'Accept, Authorization' }, JSON.stringify(view.descriptor));
      }
      const frameUrl = auth.anonymous_read
        ? `${config.content_url}/a/${view.meta.slug}/v/${encodeURIComponent(view.shown)}/${view.meta.entry}`
        : null;
      const page = artifactPage({ homeName: config.name, mcpUrl: home.mcpUrl, descriptor: view.descriptor, history: view.history, shown: view.shown, frameUrl });
      return html(res, 200, page, pageHeaders(frameUrl ? config.content_url : null));
    }

    return html(res, 404, notFoundPage(config.name), pageHeaders(null));
  }

  // --- The content origin ---
  function handleContent(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://content.invalid');
    const missing = () => send(res, 404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }, 'Not found');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { Allow: 'GET, HEAD' });
    if (overLimit(`ip:${req.socket.remoteAddress ?? ''}`)) return send(res, 429, { 'Retry-After': '60' });

    let parts: string[];
    try {
      parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    } catch {
      return missing();
    }

    // /a/<slug>/v/<version>/<path>: a file of one version, shown in the sandboxed frame.
    if (parts[0] === 'a' && parts[2] === 'v' && parts.length >= 5) {
      const [, slug, , version] = parts as [string, string, string, string];
      const file = home.publicFile(slug, version, parts.slice(4).join('/'));
      if (!file) return missing();
      // The page may use its own files and inline code, and nothing else. The
      // `sandbox` directive gives it an origin of its own even if someone opens
      // this address directly, so two artifacts can never read each other.
      const own = `${config.content_url}/a/${slug}/v/${encodeURIComponent(version)}/`;
      const policy = [
        "default-src 'none'",
        `script-src 'unsafe-inline' ${own}`,
        `style-src 'unsafe-inline' ${own}`,
        `img-src data: blob: ${own}`,
        `font-src data: ${own}`,
        `media-src data: blob: ${own}`,
        `connect-src ${own}`,
        "form-action 'none'",
        "base-uri 'none'",
        // Asks the browser to refuse WebRTC, the one route out that the rest of
        // this policy does not cover. Chrome does not act on it yet and logs
        // that it does not know the directive.
        "webrtc 'block'",
        'sandbox allow-scripts',
      ].join('; ');
      return send(
        res,
        200,
        {
          'Content-Type': isTextType(file.type) || file.type === 'text/javascript' ? `${file.type}; charset=utf-8` : file.type,
          'Content-Security-Policy': policy,
          // A sandboxed page has no origin of its own to match, so its own scripts and data need this to load.
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=31536000, immutable',
        },
        file.bytes,
      );
    }

    const download = (bytes: Uint8Array, type: string) =>
      send(res, 200, { 'Content-Type': type, 'Content-Disposition': 'attachment', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-store' }, bytes);

    // /f/<slug>/<sha256>/<name>?exp&sig: a short-lived link from artifact_read.
    if (parts[0] === 'f' && parts.length === 4) {
      const [, slug, sha] = parts as [string, string, string];
      if (!home.checkLink('f', [slug, sha], url.searchParams.get('exp'), url.searchParams.get('sig'))) return missing();
      if (!home.store.meta(slug) || !home.store.hasBlob(slug, sha)) return missing();
      return download(home.store.readBlob(slug, sha), 'application/octet-stream');
    }

    // /x/<export>/<name>?exp&sig: a short-lived link from artifact_export.
    if (parts[0] === 'x' && parts.length === 3) {
      const exportId = parts[1]!;
      if (!home.checkLink('x', [exportId], url.searchParams.get('exp'), url.searchParams.get('sig'))) return missing();
      const bytes = home.store.readExport(exportId);
      return bytes ? download(bytes, 'application/zip') : missing();
    }

    return missing();
  }

  const guard = (handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) => (req: IncomingMessage, res: ServerResponse) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch(error => {
        log(`fault: ${(error as Error).stack ?? error}`);
        if (!res.headersSent) json(res, 500, { error: 'server_error' });
        else res.destroy();
      });
  };

  const appServer = createServer(guard(handleApp));
  const contentServer = createServer(guard(handleContent));
  const appPort = await listen(appServer, config.listen.port, config.listen.host);
  const contentPort = await listen(contentServer, config.listen.content_port, config.listen.host);

  return {
    home,
    appPort,
    contentPort,
    close: async () => {
      await Promise.all([close(appServer), close(contentServer), mcp.close()]);
    },
  };
}
