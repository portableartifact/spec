// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Loads and checks the home's configuration file.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainText } from './paths.ts';

export type Role = 'viewer' | 'editor' | 'owner';

export interface TokenEntry {
  token: string;
  user: string;
  name: string;
  role: Role;
}

export interface Limits {
  max_files: number;
  max_file_bytes: number;
  max_artifact_bytes: number;
}

export interface Config {
  name: string;
  listen: { host: string; port: number; content_port: number };
  /** Origin of artifact addresses and of the MCP endpoint, without a trailing slash. */
  public_url: string;
  /** Origin that serves artifact files and downloads. Must differ from `public_url`. */
  content_url: string;
  data_dir: string;
  limits: Limits;
  rate_limit_per_minute: number;
  /** Origins `artifact_import` may fetch a bundle from, besides this home's own content origin. */
  import_allowed_origins: string[];
  dev_auth: {
    /** Anyone with the link may open the page, the descriptor and the files. */
    anonymous_read: boolean;
    viewers_may_export: boolean;
    /** Also accept the token as a path segment: /mcp/<token>. For assistants that cannot send a header. */
    allow_token_in_url: boolean;
    tokens: TokenEntry[];
  };
}

/** Tokens in the committed example file start with this. They are public, so they are only accepted on loopback. */
export const EXAMPLE_TOKEN_PREFIX = 'pa-example-';

const here = dirname(fileURLToPath(import.meta.url));
export const EXAMPLE_CONFIG_PATH = resolve(here, '..', 'config.example.json');

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether a URL names this computer, by one of the loopback hosts or a name under `.localhost`. */
export function isLoopback(url: string): boolean {
  const host = new URL(url).hostname;
  return LOOPBACK.has(host) || host.endsWith('.localhost');
}

/**
 * Whether a string is an address as the specification allows: `https`, or for
 * development `http` with the host localhost, 127.0.0.1 or [::1]
 * (specification: "Addressing", Addresses for development).
 */
export function isAddress(value: unknown): value is string {
  if (typeof value !== 'string' || /\s/.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return false;
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  } catch {
    return false;
  }
}

function fail(message: string): never {
  throw new Error(`Configuration: ${message}`);
}

function origin(value: unknown, label: string): string {
  if (typeof value !== 'string') fail(`${label} must be a URL.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(`${label} is not a URL.`);
  }
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    fail(`${label} must be an origin only, such as https://artifacts.example.com.`);
  }
  if (!isAddress(value)) {
    fail(`${label} must use https. Plain http is accepted only with the host localhost, 127.0.0.1 or [::1].`);
  }
  return url.origin;
}

function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) fail(`${label} must be a positive whole number.`);
  return value;
}

/** Checks a parsed configuration object. `baseDir` resolves a relative `data_dir`. */
export function checkConfig(raw: unknown, baseDir: string): Config {
  if (typeof raw !== 'object' || raw === null) fail('the file must hold a JSON object.');
  const c = raw as Record<string, any>;

  const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : fail('"name" is required.');
  const listen = c.listen ?? {};
  const host = typeof listen.host === 'string' ? listen.host : '127.0.0.1';
  const port = Number.isInteger(listen.port) && listen.port >= 0 ? listen.port : fail('"listen.port" is required.');
  const contentPort =
    Number.isInteger(listen.content_port) && listen.content_port >= 0 ? listen.content_port : fail('"listen.content_port" is required.');
  if (port !== 0 && port === contentPort) fail('"listen.port" and "listen.content_port" must differ.');

  const publicUrl = origin(c.public_url, '"public_url"');
  const contentUrl = origin(c.content_url, '"content_url"');
  if (publicUrl === contentUrl) {
    fail('"content_url" must be a different origin from "public_url": artifact files are never served from the application\'s origin.');
  }

  const dataDir = typeof c.data_dir === 'string' && c.data_dir ? c.data_dir : fail('"data_dir" is required.');
  const limits = c.limits ?? {};
  const auth = c.dev_auth ?? fail('"dev_auth" is required.');
  if (!Array.isArray(auth.tokens) || auth.tokens.length === 0) fail('"dev_auth.tokens" needs at least one entry.');

  const tokens: TokenEntry[] = [];
  const seenTokens = new Set<string>();
  const seenUsers = new Set<string>();
  const seenNames = new Set<string>();
  for (const [i, entry] of (auth.tokens as any[]).entries()) {
    const at = `"dev_auth.tokens[${i}]"`;
    if (typeof entry?.token !== 'string' || entry.token.length < 16 || /\s/.test(entry.token)) {
      fail(`${at}.token must be at least 16 characters with no spaces.`);
    }
    if (typeof entry.user !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry.user)) fail(`${at}.user must be a short lowercase identifier.`);
    if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 100 || !isPlainText(entry.name)) fail(`${at}.name must be a display name.`);
    // Two people with the same display name could edit under each other's name.
    if (seenNames.has(entry.name.trim().toLowerCase())) fail(`${at}.name is used twice. Give each user a different display name.`);
    seenNames.add(entry.name.trim().toLowerCase());
    if (!['viewer', 'editor', 'owner'].includes(entry.role)) fail(`${at}.role must be viewer, editor or owner.`);
    if (seenTokens.has(entry.token)) fail(`${at}.token is used twice.`);
    if (seenUsers.has(entry.user)) fail(`${at}.user is used twice. One token per user.`);
    seenTokens.add(entry.token);
    seenUsers.add(entry.user);
    tokens.push({ token: entry.token, user: entry.user, name: entry.name.trim(), role: entry.role });
  }

  const localOnly = isLoopback(publicUrl) && ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (!localOnly && tokens.some(t => t.token.startsWith(EXAMPLE_TOKEN_PREFIX))) {
    fail(
      `the tokens that start with "${EXAMPLE_TOKEN_PREFIX}" are published in this repository, so they are accepted only when ` +
        '"public_url" is localhost and "listen.host" is 127.0.0.1. Copy config.example.json to config.json and replace every token with a random one.',
    );
  }

  const importAllowed: string[] = [];
  for (const entry of Array.isArray(c.import_allowed_origins) ? c.import_allowed_origins : []) {
    importAllowed.push(origin(entry, '"import_allowed_origins" entry'));
  }

  return {
    name,
    listen: { host, port, content_port: contentPort },
    public_url: publicUrl,
    content_url: contentUrl,
    data_dir: isAbsolute(dataDir) ? dataDir : join(baseDir, dataDir),
    limits: {
      max_files: positiveInt(limits.max_files ?? 200, '"limits.max_files"'),
      max_file_bytes: positiveInt(limits.max_file_bytes ?? 10 * 1024 * 1024, '"limits.max_file_bytes"'),
      max_artifact_bytes: positiveInt(limits.max_artifact_bytes ?? 50 * 1024 * 1024, '"limits.max_artifact_bytes"'),
    },
    rate_limit_per_minute: positiveInt(c.rate_limit_per_minute ?? 240, '"rate_limit_per_minute"'),
    import_allowed_origins: importAllowed,
    dev_auth: {
      anonymous_read: auth.anonymous_read !== false,
      viewers_may_export: auth.viewers_may_export !== false,
      allow_token_in_url: auth.allow_token_in_url === true,
      tokens,
    },
  };
}

export interface LoadedConfig {
  config: Config;
  path: string;
  isExample: boolean;
}

/**
 * Reads the configuration: the file named by PA_HOME_CONFIG, else ./config.json,
 * else the committed example file with its public test tokens.
 */
export function loadConfig(explicitPath?: string): LoadedConfig {
  const fromEnv = explicitPath ?? process.env.PA_HOME_CONFIG;
  const local = resolve(here, '..', 'config.json');
  const path = fromEnv ? resolve(fromEnv) : existsSync(local) ? local : EXAMPLE_CONFIG_PATH;
  if (!existsSync(path)) fail(`${path} does not exist.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  return { config: checkConfig(raw, dirname(path)), path, isExample: path === EXAMPLE_CONFIG_PATH };
}
