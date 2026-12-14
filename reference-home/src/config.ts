// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Loads and checks the home's configuration file.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_KINDS, kindsProblem } from './kinds.ts';
import type { CustomKind, KindsMap } from './kinds.ts';
import { SCOPES, configuredClientProblem, knownScopes } from './oauth.ts';
import type { Scope } from './oauth.ts';
import { characters, isPlainText } from './paths.ts';

export type Role = 'viewer' | 'editor' | 'owner';
/** The role of a user on each artifact that a different user made. `none`: the user sees only artifacts that are open to everyone, and their own. */
export type UserRole = Role | 'none';

export interface TokenEntry {
  token: string;
  user: string;
  name: string;
  role: UserRole;
  /**
   * What the token lets a client do when it is sent as a bearer token. Default:
   * every scope. An entry can name fewer, such as `["artifact.read"]`, to make
   * a caller that reads and cannot write. This limits the token only: the same
   * user who signs in through OAuth gets the scopes that sign-in asked for.
   */
  scopes: Scope[];
}

export interface Limits {
  max_files: number;
  max_file_bytes: number;
  max_artifact_bytes: number;
  /** The largest `content` of one `write`, in bytes after it is decoded. A larger file goes through `artifact_upload`. */
  max_inline_bytes: number;
  /** The most changes in one edit. A limit of this home: the specification has none with this name. */
  max_changes: number;
  /** The most entries in the package of one Office file (K-OOXML-4). Also a name of this home. The other limit of that check, the size of the unpacked content, is `max_artifact_bytes`. */
  max_office_entries: number;
  /**
   * The most unpacked bytes and entries of all the Office files of one call together, for an import also those of the
   * earlier versions. Names of this home. Each default is twenty files at the limits of one file.
   */
  max_office_total_bytes: number;
  max_office_total_entries: number;
  /** The limits on one bundle, for an export and for an import: its files, those of the earlier versions included, and their bytes when they are unpacked. The specification has these two names. */
  max_bundle_files: number;
  max_bundle_bytes: number;
  /** The most names in `capabilities`. Also a name of this home. */
  max_capabilities: number;
  /**
   * The history of one artifact: the most versions, and the most bytes of the
   * file `history.json` of its bundle. A reader of a bundle must have the two
   * limits. An edit that goes above one is refused here, so that this home can
   * import each bundle that it exports. Also names of this home.
   */
  max_versions: number;
  max_history_bytes: number;
  /**
   * What one result can hold (specification: "Operations", `artifact_read`).
   * A text file comes as a download link when it is larger than the first, or
   * when the texts of the result would have more than the second, counted as
   * JSON. `artifact_history` gives fewer records for the second. These are not
   * `max_inline_bytes`, which is about the `content` that a client sends. Also
   * names of this home.
   */
  max_read_file_bytes: number;
  max_read_bytes: number;
}

/** The default of `max_bundle_files`: 200 versions of an artifact with 100 files, or 5000 of one with four. */
export const DEFAULT_BUNDLE_FILES = 20_000;

/** The defaults of `max_versions` and `max_history_bytes`. The second has room for some 1400 edits of 200 files with long paths. */
export const DEFAULT_VERSIONS = 10_000;
export const DEFAULT_HISTORY_BYTES = 32 * 1024 * 1024;

/** The least value that a home can have for the number of entries in an Office file (K-OOXML-4). */
const MIN_OFFICE_ENTRIES = 2000;

/** A home that lists the kind `page` must take a file of this size (specification: "Addresses and discovery"). */
const MIN_PAGE_FILE_BYTES = 10 * 1024 * 1024;

export interface Config {
  name: string;
  listen: { host: string; port: number; content_port: number };
  /** Origin of artifact addresses and of the MCP endpoint, without a trailing slash. */
  public_url: string;
  /** Origin that serves artifact files and downloads. Must differ from `public_url`. */
  content_url: string;
  data_dir: string;
  limits: Limits;
  /** The kinds and the entry formats the home accepts, the custom kinds included: `kinds` of the home metadata. */
  kinds: KindsMap;
  /** What the operator states about each custom kind that the home lists. */
  custom_kinds: Record<string, CustomKind>;
  rate_limit_per_minute: number;
  /** How long a download link and an upload link work, in seconds. */
  link_seconds: number;
  /** After this time, the home closes a connection that takes none of the bytes that wait for it. */
  answer_idle_seconds: number;
  /**
   * The header in which the proxy in front of this home gives the address of
   * the visitor, in lower case, or null. The home uses the last address in it,
   * which is the one that the proxy itself added, for the rate limit of
   * requests with no user. Set it only when each request comes through that
   * proxy: anyone else can write what they want in a header.
   */
  trusted_proxy_header: string | null;
  /**
   * The origins from which `artifact_import` gets a bundle, with this home's
   * own content origin. The home still makes sure that a host name leads to a
   * public address. An origin whose host is an IP address or `localhost` is
   * different: there the operator approved the address itself.
   *
   * A `fetch` change uses an entry only in development: when this home and the
   * entry are both on this computer, and the host is also in `fetch_hosts`.
   */
  import_allowed_origins: string[];
  /** Host names from which a `fetch` change can get a file. Empty: the home does not provide `fetch`. */
  fetch_hosts: string[];
  /** Who can change the title of an artifact. Default: each editor. */
  title_role: 'editor' | 'owner';
  dev_auth: {
    /** Anyone with the link may open the page, the descriptor and the files. */
    anonymous_read: boolean;
    /**
     * Also serve `artifact_describe` and `artifact_read` over MCP to a caller
     * with no token. Any other call without a token gets HTTP 401.
     */
    anonymous_mcp_read: boolean;
    viewers_may_export: boolean;
    /** Accept each user's token as a bearer token on the MCP endpoint. */
    bearer_tokens: boolean;
    tokens: TokenEntry[];
  };
  oauth: OAuthConfig;
}

export interface OAuthConfig {
  /** Run an OAuth 2.1 authorisation server, so an MCP client can sign a user in by itself. */
  enabled: boolean;
  /**
   * How the development sign-in page learns who is there. `pick`: the person
   * chooses a user, with no proof. `token`: they also type that user's token.
   */
  sign_in: 'pick' | 'token';
  access_token_seconds: number;
  refresh_token_days: number;
  /**
   * Client documents that the operator registers in advance, keyed by client
   * identifier. Each value is a Client ID Metadata Document, as the client
   * would publish it at that address. The home uses it and never fetches the
   * address, so a client is known here before its document is published.
   */
  clients: Record<string, Record<string, unknown>>;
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
 * Whether a string can be the `id` of an artifact: an address in its one
 * normal form (scheme and host in lower case, no port that is the default),
 * with no query and no fragment.
 */
export function isArtifactId(value: unknown): value is string {
  if (!isAddress(value) || /[?#]/.test(value)) return false;
  const { origin: normal } = new URL(value);
  return value === normal || value.startsWith(`${normal}/`);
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

function atMost(limit: number, value: number, label: string): number {
  if (value > limit) fail(`${label} may be at most ${limit}.`);
  return value;
}

/** Checks a parsed configuration object. `baseDir` resolves a relative `data_dir`. */
export function checkConfig(raw: unknown, baseDir: string): Config {
  if (typeof raw !== 'object' || raw === null) fail('the file must hold a JSON object.');
  const c = raw as Record<string, any>;

  const name = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : fail('"name" is required.');
  if (characters(name) > 200 || !isPlainText(name)) fail('"name" must be one line of at most 200 characters.');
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
    if (!['none', 'viewer', 'editor', 'owner'].includes(entry.role)) fail(`${at}.role must be none, viewer, editor or owner.`);
    if (seenTokens.has(entry.token)) fail(`${at}.token is used twice.`);
    if (seenUsers.has(entry.user)) fail(`${at}.user is used twice. One token per user.`);
    seenTokens.add(entry.token);
    seenUsers.add(entry.user);
    let scopes: Scope[] = [...SCOPES];
    if (entry.scopes !== undefined) {
      const named: unknown[] = Array.isArray(entry.scopes) ? entry.scopes : [];
      scopes = knownScopes(named.filter(s => typeof s === 'string'));
      if (named.length === 0 || scopes.length !== new Set(named).size) fail(`${at}.scopes must be a list with one or more of ${SCOPES.join(', ')}. Leave it out for all of them.`);
    }
    tokens.push({ token: entry.token, user: entry.user, name: entry.name.trim(), role: entry.role, scopes });
  }

  const localOnly = isLoopback(publicUrl) && ['127.0.0.1', '::1', 'localhost'].includes(host);
  if (!localOnly && tokens.some(t => t.token.startsWith(EXAMPLE_TOKEN_PREFIX))) {
    fail(
      `the tokens that start with "${EXAMPLE_TOKEN_PREFIX}" are published in this repository, so they are accepted only when ` +
        '"public_url" is localhost and "listen.host" is 127.0.0.1. Copy config.example.json to config.json and replace every token with a random one.',
    );
  }

  if (auth.anonymous_mcp_read === true && auth.anonymous_read === false) {
    fail('"dev_auth.anonymous_mcp_read" needs "dev_auth.anonymous_read": without link access there is nothing to read without signing in.');
  }
  const bearerTokens = auth.bearer_tokens !== false;
  // An earlier version of this home had it. Who still sets it must hear that such an address no longer works.
  if (auth.allow_token_in_url === true) fail('"dev_auth.allow_token_in_url" is not there any more: a home finds who calls only from the token in the Authorization header. Remove it.');

  const o = c.oauth ?? {};
  if (typeof o !== 'object' || Array.isArray(o)) fail('"oauth" must be an object.');
  const oauthEnabled = o.enabled === true;
  if (!oauthEnabled && !bearerTokens) fail('nobody could sign in: switch on "oauth.enabled" or "dev_auth.bearer_tokens".');
  if (o.sign_in !== undefined && o.sign_in !== 'pick' && o.sign_in !== 'token') fail('"oauth.sign_in" must be "pick" or "token".');
  const signIn: 'pick' | 'token' = o.sign_in ?? (localOnly ? 'pick' : 'token');
  if (oauthEnabled && signIn === 'pick' && !localOnly) {
    fail(
      '"oauth.sign_in": "pick" lets whoever opens the sign-in page choose any user, so it is accepted only when "public_url" is ' +
        'localhost and "listen.host" is 127.0.0.1. Use "token": the person then types their own token on the sign-in page.',
    );
  }

  const clients: Record<string, Record<string, unknown>> = {};
  if (o.clients !== undefined && (typeof o.clients !== 'object' || o.clients === null || Array.isArray(o.clients))) {
    fail('"oauth.clients" must be an object: each key a client identifier, each value that client\'s metadata document.');
  }
  for (const [clientId, document] of Object.entries((o.clients ?? {}) as Record<string, unknown>)) {
    const at = `"oauth.clients" entry ${JSON.stringify(clientId)}`;
    const problem = configuredClientProblem(clientId, document);
    if (problem) fail(`${at}: ${problem}`);
    const from = new URL(clientId).origin;
    if (from === publicUrl || from === contentUrl) fail(`${at}: a client identifier may not be an address of this home.`);
    clients[clientId] = document as Record<string, unknown>;
  }

  const importAllowed: string[] = [];
  for (const entry of Array.isArray(c.import_allowed_origins) ? c.import_allowed_origins : []) {
    importAllowed.push(origin(entry, '"import_allowed_origins" entry'));
  }

  const fetchHosts: string[] = [];
  if (c.fetch_hosts !== undefined && !Array.isArray(c.fetch_hosts)) fail('"fetch_hosts" must be a list of host names.');
  for (const entry of (c.fetch_hosts ?? []) as unknown[]) {
    if (typeof entry !== 'string' || entry.length > 253 || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(entry)) {
      fail('each item of "fetch_hosts" must be a host name in lower case, with no scheme, port or path, such as cdn.example.org.');
    }
    if (!fetchHosts.includes(entry)) fetchHosts.push(entry);
  }
  if (c.title_role !== undefined && c.title_role !== 'editor' && c.title_role !== 'owner') fail('"title_role" must be "editor" or "owner".');

  const custom: Record<string, CustomKind> = {};
  if (c.custom_kinds !== undefined && (typeof c.custom_kinds !== 'object' || c.custom_kinds === null || Array.isArray(c.custom_kinds))) {
    fail('"custom_kinds" must be an object: each key the name of a kind, each value { "entry_types", "base"?, "edit_files"? }.');
  }
  for (const [kind, raw] of Object.entries((c.custom_kinds ?? {}) as Record<string, any>)) {
    if (typeof raw !== 'object' || raw === null || !Array.isArray(raw.entry_types)) fail(`the custom kind ${JSON.stringify(kind)} needs "entry_types", a list of media types.`);
    if (raw.edit_files !== undefined && typeof raw.edit_files !== 'boolean') fail(`"edit_files" of the custom kind ${JSON.stringify(kind)} must be true or false.`);
    custom[kind] = { entry_types: raw.entry_types, ...(raw.base !== undefined ? { base: raw.base } : {}), ...(raw.edit_files === false ? { edit_files: false } : {}) };
  }
  if (c.kinds !== undefined && (typeof c.kinds !== 'object' || c.kinds === null || Array.isArray(c.kinds))) {
    fail('"kinds" must be an object: each key a standard kind, each value the media types the home accepts for its entry.');
  }
  const kinds: KindsMap = { ...((c.kinds ?? DEFAULT_KINDS) as KindsMap) };
  for (const [kind, own] of Object.entries(custom)) {
    if (Object.hasOwn(kinds, kind)) fail(`the kind ${JSON.stringify(kind)} is in "kinds" and in "custom_kinds". Keep it in "custom_kinds".`);
    kinds[kind] = own.entry_types;
  }
  const kindsFault = kindsProblem(kinds, custom);
  if (kindsFault) fail(`"kinds": ${kindsFault}`);

  const limit = (key: keyof Limits, otherwise: number) => positiveInt(limits[key] ?? otherwise, `"limits.${key}"`);
  const maxFileBytes = limit('max_file_bytes', MIN_PAGE_FILE_BYTES);
  if (Object.hasOwn(kinds, 'page') && maxFileBytes < MIN_PAGE_FILE_BYTES) {
    fail(`"limits.max_file_bytes" must be at least ${MIN_PAGE_FILE_BYTES} at a home that lists the kind "page".`);
  }

  const maxOfficeEntries = limit('max_office_entries', 5000);
  if (maxOfficeEntries < MIN_OFFICE_ENTRIES) fail(`"limits.max_office_entries" must be at least ${MIN_OFFICE_ENTRIES}.`);

  const maxOfficeTotalEntries = limit('max_office_total_entries', maxOfficeEntries * 20);
  if (maxOfficeTotalEntries < maxOfficeEntries) fail('"limits.max_office_total_entries" must be at least "limits.max_office_entries".');

  const maxFiles = limit('max_files', 200);
  const maxArtifactBytes = limit('max_artifact_bytes', 50 * 1024 * 1024);
  const maxOfficeTotalBytes = limit('max_office_total_bytes', maxArtifactBytes * 20);
  if (maxOfficeTotalBytes < maxArtifactBytes) fail('"limits.max_office_total_bytes" must be at least "limits.max_artifact_bytes".');
  // Above these two values a bundle needs the zip64 format, which this home does not write and does not read.
  const maxBundleFiles = atMost(60_000, limit('max_bundle_files', Math.max(DEFAULT_BUNDLE_FILES, maxFiles)), '"limits.max_bundle_files"');
  const maxBundleBytes = atMost(3_000_000_000, limit('max_bundle_bytes', Math.min(3_000_000_000, maxArtifactBytes * 4)), '"limits.max_bundle_bytes"');
  // So that the current version of each artifact can always be exported.
  if (maxBundleFiles < maxFiles) fail('"limits.max_bundle_files" must be at least "limits.max_files".');
  if (maxBundleBytes < maxArtifactBytes) fail('"limits.max_bundle_bytes" must be at least "limits.max_artifact_bytes".');

  if (c.trusted_proxy_header !== undefined && c.trusted_proxy_header !== null && (typeof c.trusted_proxy_header !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(c.trusted_proxy_header))) {
    fail('"trusted_proxy_header" must be the name of a header, such as "X-Forwarded-For", or null.');
  }

  return {
    name,
    listen: { host, port, content_port: contentPort },
    public_url: publicUrl,
    content_url: contentUrl,
    data_dir: isAbsolute(dataDir) ? dataDir : join(baseDir, dataDir),
    limits: {
      max_files: maxFiles,
      max_file_bytes: maxFileBytes,
      max_artifact_bytes: maxArtifactBytes,
      max_inline_bytes: atMost(maxFileBytes, limit('max_inline_bytes', Math.min(1024 * 1024, maxFileBytes)), '"limits.max_inline_bytes"'),
      max_changes: limit('max_changes', 2000),
      max_office_entries: maxOfficeEntries,
      max_office_total_bytes: maxOfficeTotalBytes,
      max_office_total_entries: maxOfficeTotalEntries,
      max_bundle_files: maxBundleFiles,
      max_bundle_bytes: maxBundleBytes,
      max_capabilities: limit('max_capabilities', 64),
      // A version has a file of its own, whose name has six digits. An import reads the whole history into memory.
      max_versions: atMost(100_000, limit('max_versions', DEFAULT_VERSIONS), '"limits.max_versions"'),
      max_history_bytes: atMost(256 * 1024 * 1024, limit('max_history_bytes', DEFAULT_HISTORY_BYTES), '"limits.max_history_bytes"'),
      max_read_file_bytes: limit('max_read_file_bytes', 1024 * 1024),
      // A result goes out two times, the second time as JSON in JSON. Node has no string that is longer than some 512 MB.
      max_read_bytes: atMost(64 * 1024 * 1024, limit('max_read_bytes', 4 * 1024 * 1024), '"limits.max_read_bytes"'),
    },
    rate_limit_per_minute: positiveInt(c.rate_limit_per_minute ?? 240, '"rate_limit_per_minute"'),
    link_seconds: atMost(3600, positiveInt(c.link_seconds ?? 600, '"link_seconds"'), '"link_seconds"'),
    answer_idle_seconds: atMost(3600, positiveInt(c.answer_idle_seconds ?? 30, '"answer_idle_seconds"'), '"answer_idle_seconds"'),
    trusted_proxy_header: c.trusted_proxy_header ? c.trusted_proxy_header.toLowerCase() : null,
    kinds,
    custom_kinds: custom,
    import_allowed_origins: importAllowed,
    fetch_hosts: fetchHosts,
    title_role: c.title_role ?? 'editor',
    dev_auth: {
      anonymous_read: auth.anonymous_read !== false,
      anonymous_mcp_read: auth.anonymous_mcp_read === true,
      viewers_may_export: auth.viewers_may_export !== false,
      bearer_tokens: bearerTokens,
      tokens,
    },
    oauth: {
      enabled: oauthEnabled,
      sign_in: signIn,
      access_token_seconds: atMost(3600, positiveInt(o.access_token_seconds ?? 600, '"oauth.access_token_seconds"'), '"oauth.access_token_seconds"'),
      refresh_token_days: atMost(365, positiveInt(o.refresh_token_days ?? 30, '"oauth.refresh_token_days"'), '"oauth.refresh_token_days"'),
      clients,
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
