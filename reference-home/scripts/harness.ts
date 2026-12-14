// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Shared by the tests and the demonstration: starts a home on this computer
// and connects real MCP clients to it over Streamable HTTP.
//
// A home that is shared has https addresses, and normally sits behind something
// that provides them (a reverse proxy or a tunnel). To test that arrangement,
// the home is given the https names below, listens on plain http on 127.0.0.1,
// and `fetch` is wrapped to play the proxy: a request to one of the names goes
// to the local port. Everything else is the real thing.
//
// The home serves two MCP revisions on one endpoint. A test speaks either one
// through the SDK client (`connect(user, revision)`), or by hand with `wire`,
// which builds each header and each field of a request itself, for the tests
// where the bytes on the wire are what is tested.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { unzipSync } from 'fflate';
import { EXAMPLE_CONFIG_PATH, checkConfig } from '../src/config.ts';
import { startHome } from '../src/http.ts';
import type { RunningHome, StartOptions } from '../src/http.ts';
import { ARTIFACT_EXTENSION, MCP_BASELINE, MCP_LEGACY, SPEC_VERSION } from '../src/version.ts';

export const PUBLIC_URL = 'https://home.localhost';
export const CONTENT_URL = 'https://files.localhost';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** An MCP revision the home serves: the baseline, or the legacy one. */
export type McpRevision = typeof MCP_BASELINE | typeof MCP_LEGACY;
export const REVISIONS: readonly McpRevision[] = [MCP_BASELINE, MCP_LEGACY];

/**
 * The revision an SDK client of the harness speaks when a test names none: the
 * baseline. Set PA_MCP_REVISION=2025-11-25 to run a whole suite under the
 * legacy revision in its place.
 */
export const DEFAULT_REVISION: McpRevision = process.env.PA_MCP_REVISION === MCP_LEGACY ? MCP_LEGACY : MCP_BASELINE;

/** What a client that follows the specification declares: the extension, with the version it speaks. */
export const CLIENT_CAPABILITIES = { extensions: { [ARTIFACT_EXTENSION]: { version: SPEC_VERSION } } };

export interface ToolOutcome {
  ok: boolean;
  /** The structured content of the result. For a failure, the specification's `{ error }` body. */
  data: any;
  /** The error object of a failure. */
  error?: { code: string; message: string; [key: string]: unknown };
  /** The text content of the result, which must hold the same JSON. */
  text: string;
}

export interface LocalHome {
  running: RunningHome;
  /** The origin of the home's artifact addresses and MCP endpoint. */
  publicUrl: string;
  /** `fetch`, with the home's two https names sent to its local ports. */
  fetch: typeof fetch;
  /** The test token of a user in config.example.json. */
  tokenOf(user: string): string;
  /** The address of the MCP endpoint. */
  mcpUrl: string;
  /** Connects an MCP client that acts for a user. It speaks `revision`, and no other. Default: `DEFAULT_REVISION`. */
  connect(user: string, revision?: McpRevision): Promise<Client>;
  /** Connects with a given Authorization header value, or none. */
  connectWith(authorization: string | null, revision?: McpRevision): Promise<Client>;
  close(): Promise<void>;
}

export interface LocalOptions {
  /**
   * Use plain `http://localhost` addresses on two free ports, as `npm start`
   * does, with no stand-in for a proxy.
   */
  plain?: boolean;
  /** Changes to the example configuration before it is checked. */
  configure?: (raw: any) => void;
  log?: (line: string) => void;
  /** Stand-ins for the clock and for the fetch of a client's metadata document. */
  start?: Pick<StartOptions, 'now' | 'fetchClientDocument' | 'lookup'>;
  /**
   * Answers the requests of the home to every host that is not its own, such
   * as the host of a `fetch` change. The names then have a public address, so
   * that the home gets as far as the request. Without it, such a request goes
   * out to the network.
   */
  outside?: (url: string, init?: RequestInit) => Response | Promise<Response>;
}

/** A port on this computer that nothing is listening on. */
function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });
}

export async function startLocalHome(options: LocalOptions = {}): Promise<LocalHome> {
  const dataDir = mkdtempSync(join(tmpdir(), 'pa-home-'));
  // Test tokens come from the example configuration committed to the repository.
  const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
  if (options.plain) {
    const [port, contentPort] = [await freePort(), await freePort()];
    raw.listen = { host: '127.0.0.1', port, content_port: contentPort };
    raw.public_url = `http://localhost:${port}`;
    raw.content_url = `http://localhost:${contentPort}`;
  } else {
    raw.listen = { host: '127.0.0.1', port: 0, content_port: 0 };
    raw.public_url = PUBLIC_URL;
    raw.content_url = CONTENT_URL;
  }
  raw.data_dir = dataDir;
  options.configure?.(raw);
  const config = checkConfig(raw, dataDir);

  let running: RunningHome | undefined;
  const proxied: typeof fetch = (input, init) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const port = url.origin === PUBLIC_URL ? running!.appPort : url.origin === CONTENT_URL ? running!.contentPort : null;
    if (port === null) return options.outside ? Promise.resolve(options.outside(url.href, init)) : fetch(input, init);
    const local = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
    return request ? fetch(new Request(local, request), init) : fetch(local, init);
  };
  running = await startHome(config, { fetch: proxied, ...(options.outside ? { lookup: async () => [{ address: '93.184.216.34', family: 4 }] } : {}), log: options.log, ...options.start });

  const clients: Client[] = [];
  const connectWith = async (authorization: string | null, revision: McpRevision = DEFAULT_REVISION): Promise<Client> => {
    const client = sdkClient(revision);
    const transport = new StreamableHTTPClientTransport(new URL(`${config.public_url}/mcp`), {
      fetch: proxied,
      requestInit: authorization ? { headers: { Authorization: authorization } } : {},
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  };
  const tokenOf = (user: string): string => {
    const entry = (raw.dev_auth.tokens as { user: string; token: string }[]).find(t => t.user === user);
    if (!entry) throw new Error(`No user "${user}" in the example configuration.`);
    return entry.token;
  };

  return {
    running,
    publicUrl: config.public_url,
    mcpUrl: `${config.public_url}/mcp`,
    fetch: proxied,
    tokenOf,
    connect: (user, revision) => connectWith(`Bearer ${tokenOf(user)}`, revision),
    connectWith,
    close: async () => {
      await Promise.allSettled(clients.map(c => c.close()));
      await running!.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * An SDK client that speaks one revision and no other. For the baseline it is
 * pinned: it fails if the home does not offer that revision, and never falls
 * back to the legacy handshake. For the legacy revision it opens with
 * `initialize`, as a client written before the baseline does.
 */
export function sdkClient(revision: McpRevision = DEFAULT_REVISION, name = 'reference-home-harness'): Client {
  return new Client(
    { name, version: '0.2.0' },
    { capabilities: CLIENT_CAPABILITIES, versionNegotiation: { mode: revision === MCP_BASELINE ? { pin: MCP_BASELINE } : 'legacy' } },
  );
}

// --- Requests written by hand --------------------------------------------------

export interface WireRequest {
  revision: McpRevision;
  method: string;
  /** The params of the method, without `_meta`. For `tools/call`: `{ name, arguments }`. */
  params?: Record<string, unknown>;
  /** The value of the Authorization header, such as `Bearer <token>`. Default: none. */
  authorization?: string | null;
  /** The JSON-RPC identifier. Default: a new number for each request. Null makes a notification. */
  id?: number | string | null;
  /**
   * Baseline only: the client capabilities in `_meta`. Default: none (`{}`),
   * which is a client that declares nothing.
   */
  capabilities?: Record<string, unknown>;
  /** Baseline only: changes to the `_meta` envelope. A value of undefined removes the key. */
  meta?: Record<string, unknown>;
  /** Changes to the headers. A value of null removes a header this helper would send. */
  headers?: Record<string, string | null>;
}

export interface WireAnswer {
  status: number;
  headers: Headers;
  /** How the body came: one JSON document, an event stream, or neither. */
  form: 'json' | 'event-stream' | 'other';
  /**
   * The JSON-RPC message that answers the request, from either form. For a
   * JSON body that is not JSON-RPC (a 401, a 429), that body. Null if there is none.
   */
  message: any;
  /** Every JSON-RPC message of an event stream, in order. */
  messages: any[];
  /** The body as text. */
  text: string;
}

let nextId = 1;

/** The headers and the body of one MCP request, as the revision defines them. Nothing here comes from the SDK. */
export function wireRequest(request: WireRequest): { headers: Record<string, string>; body: Record<string, unknown> } {
  const id = request.id === undefined ? nextId++ : request.id;
  const headers: Record<string, string | null> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  let params: Record<string, unknown> | undefined = request.params;
  if (request.revision === MCP_BASELINE) {
    // Revision 2026-07-28: each request says what it is in its headers and carries the client's side of the handshake in `_meta`.
    headers['MCP-Protocol-Version'] = MCP_BASELINE;
    headers['Mcp-Method'] = request.method;
    if (request.method === 'tools/call' && typeof request.params?.name === 'string') headers['Mcp-Name'] = request.params.name;
    const meta: Record<string, unknown> = {
      'io.modelcontextprotocol/protocolVersion': MCP_BASELINE,
      'io.modelcontextprotocol/clientInfo': { name: 'reference-home-wire', version: '0.1.0' },
      'io.modelcontextprotocol/clientCapabilities': request.capabilities ?? {},
      ...request.meta,
    };
    for (const key of Object.keys(meta)) if (meta[key] === undefined) delete meta[key];
    params = { ...request.params, _meta: meta };
  } else if (request.method !== 'initialize') {
    // Revision 2025-11-25: the version negotiated by `initialize` goes in a header, and nothing else is added.
    headers['MCP-Protocol-Version'] = MCP_LEGACY;
  }
  if (request.authorization) headers.Authorization = request.authorization;
  Object.assign(headers, request.headers);
  return {
    headers: Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null)),
    body: { jsonrpc: '2.0', ...(id === null ? {} : { id }), method: request.method, ...(params === undefined ? {} : { params }) },
  };
}

/** Reads an answer in either form MCP permits for a request. */
export async function readWireAnswer(response: Response, id?: unknown): Promise<WireAnswer> {
  const text = await response.text();
  const type = (response.headers.get('content-type') ?? '').toLowerCase().split(';')[0]!.trim();
  const messages: any[] = [];
  let message: any = null;
  let form: WireAnswer['form'] = 'other';
  if (type === 'text/event-stream') {
    form = 'event-stream';
    for (const event of text.split(/\r?\n\r?\n/)) {
      // A line that starts with a colon is a comment, which a server sends to keep the stream open.
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, ''));
      if (data.length > 0) messages.push(JSON.parse(data.join('\n')));
    }
    message = messages.find(m => id !== undefined && m.id === id) ?? messages.at(-1) ?? null;
  } else if (type === 'application/json') {
    form = 'json';
    message = JSON.parse(text);
  }
  return { status: response.status, headers: response.headers, form, message, messages, text };
}

/** Sends one MCP request written by hand to the home's endpoint, with plain `fetch`. */
export async function wire(home: LocalHome, request: WireRequest): Promise<WireAnswer> {
  const { headers, body } = wireRequest(request);
  const response = await home.fetch(home.mcpUrl, { method: 'POST', headers, body: JSON.stringify(body) });
  return readWireAnswer(response, body.id);
}

/** Calls a tool by hand. `user` is a user of the example configuration, an Authorization header value, or null for no token. */
export function wireCall(home: LocalHome, revision: McpRevision, user: string | null, name: string, args: Record<string, unknown> = {}, more: Partial<WireRequest> = {}): Promise<WireAnswer> {
  const authorization = user === null ? null : user.includes(' ') ? user : `Bearer ${home.tokenOf(user)}`;
  return wire(home, { revision, method: 'tools/call', params: { name, arguments: args }, authorization, ...more });
}

/** Calls a tool and returns its outcome in one shape, whether it succeeded or failed. */
export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const result = await client.callTool({ name, arguments: args });
  const first = (result.content as { type: string; text?: string }[] | undefined)?.[0];
  const data = result.structuredContent as any;
  return { ok: result.isError !== true, data, error: result.isError ? data?.error : undefined, text: first?.text ?? '' };
}

/**
 * Sends a file as a client does: `artifact_upload`, and then an HTTP PUT of
 * the bytes by the code of the client, with no access token. Returns the
 * identifier for a `write`, a create or an import.
 */
export async function sendFile(home: LocalHome, client: Client, bytes: Uint8Array, id?: string): Promise<string> {
  const asked = await call(client, 'artifact_upload', { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), ...(id ? { id } : {}) });
  if (!asked.ok) throw new Error(`artifact_upload: ${asked.text}`);
  const put = await home.fetch(asked.data.url, { method: 'PUT', body: Buffer.from(bytes) });
  if (put.status !== 204) throw new Error(`PUT: ${put.status} ${await put.text()}`);
  return asked.data.upload as string;
}

/** Unpacks a bundle into a new folder and returns the folder. */
export function unpack(zip: Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), 'pa-bundle-'));
  for (const [name, bytes] of Object.entries(unzipSync(zip))) {
    if (name.endsWith('/')) continue;
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  return dir;
}

/** Runs the repository's bundle checker on an unpacked bundle. */
export function checkBundle(dir: string): { passed: boolean; output: string } {
  const run = spawnSync(process.execPath, [join(repo, 'tools', 'check-bundle.mjs'), dir], { encoding: 'utf8' });
  return { passed: run.status === 0, output: (run.stdout + run.stderr).trim() };
}
