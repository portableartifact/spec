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

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { unzipSync } from 'fflate';
import { EXAMPLE_CONFIG_PATH, checkConfig } from '../src/config.ts';
import { startHome } from '../src/http.ts';
import type { RunningHome } from '../src/http.ts';

export const PUBLIC_URL = 'https://home.localhost';
export const CONTENT_URL = 'https://files.localhost';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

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
  /** Connects an MCP client that acts for a user. */
  connect(user: string): Promise<Client>;
  /** Connects with a given Authorization header value, or none. */
  connectWith(authorization: string | null): Promise<Client>;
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
    if (port === null) return fetch(input, init);
    const local = `http://127.0.0.1:${port}${url.pathname}${url.search}`;
    return request ? fetch(new Request(local, request), init) : fetch(local, init);
  };
  running = await startHome(config, { fetch: proxied, log: options.log });

  const clients: Client[] = [];
  const connectWith = async (authorization: string | null): Promise<Client> => {
    const client = new Client({ name: 'reference-home-harness', version: '0.1.0' });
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
    fetch: proxied,
    tokenOf,
    connect: user => connectWith(`Bearer ${tokenOf(user)}`),
    connectWith,
    close: async () => {
      await Promise.allSettled(clients.map(c => c.close()));
      await running!.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Calls a tool and returns its outcome in one shape, whether it succeeded or failed. */
export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const result = await client.callTool({ name, arguments: args });
  const first = (result.content as { type: string; text?: string }[] | undefined)?.[0];
  const data = result.structuredContent as any;
  return { ok: result.isError !== true, data, error: result.isError ? data?.error : undefined, text: first?.text ?? '' };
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
