// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Builds the context (`ctx`) that each test gets.
//
// createSession() does the steps of a client that sees a home for the first time (design sections
// 0, 2 and 6): it reads the home metadata from /.well-known/portable-artifact of the origin, with no
// redirect; it makes sure that the suite and the home have a version of the specification in common; it gets the
// tool list with no token; and it gets the users of the run (a token from the command line, or a
// sign-in through lib/oauth.mjs).
//
// A token goes only to the MCP endpoint that the home metadata names. No message, no report and
// no log line of this file shows a token.
//
// What a test finds in ctx:
//   ctx.options            the options of the command line (a token shows only as "(present)")
//   ctx.origin             the origin of the home
//   ctx.metadata           the home metadata (parsed); ctx.metadataResponse is the response of request()
//   ctx.kinds, ctx.limits  `kinds` and `limits` of the home metadata ({} when the home has none)
//   ctx.wire               the value of `spec` (the version of the specification) that the home and the suite have in common
//   ctx.mcpEndpoint        the address of the MCP endpoint
//   ctx.tools              the tools of the home, by name; ctx.has(name)
//   ctx.discovery          what McpClient.discover() gave with no token (or null)
//   ctx.user(name)         { name, token } for 'a', 'b' or 'none'; the token is null when the run has none
//   ctx.hasUser(name)      true when the run has a token for 'a' or 'b'
//   ctx.mcp(user = 'a', revision)   an McpClient; the default revision is ctx.revision.
//                          A user that the run does not have stops the test with `skip`.
//   ctx.newArtifact({ kind, files, entry, title, user, base, capabilities, upload })   -> the descriptor
//   ctx.fixture(name)      -> { name, kind, entry, files: [{ path, bytes }], expect, ... }
//   ctx.checkNeed(need)    null, or the reason why a precondition of `needs` is not met
//   ctx.revision           'baseline' or 'legacy': the MCP revision of this run
//   ctx.userBRole          the value of --user-b-role, or null
//   ctx.givenArtifact      the value of --artifact, or null;  ctx.chrome  the value of --chrome, or null
//   ctx.clientId, ctx.signInMode, ctx.signInDriver, ctx.signInResult(user)   for the tests of the sign-in
//   ctx.artifacts          what ctx.newArtifact made in this run;  ctx.setup  { problems, notes } from the start
//   ctx.secrets(), ctx.addSecret(value)   the values that a report must not show

import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { kindAccepts, mediaTypeOf } from './bundle.mjs';
import { isLoopbackHost, request, safeUrl } from './http.mjs';
import { isPublicHost, limitToPublicAddresses, resolvesToPublic } from './public-address.mjs';
import { TestStop } from './runner.mjs';

/** The versions of the specification (the values of `spec`) that this suite tests, in the order of preference. */
export const WIRE_VERSIONS = Object.freeze(['0.2']);
export const WELL_KNOWN_PATH = '/.well-known/portable-artifact';
export const EXTENSION_ID = 'org.portableartifact/artifact';
export const RUNTIME_EXTENSION_ID = 'org.portableartifact/page-runtime';
export const DEFAULT_CLIENT_ID = 'https://portableartifact.org/conformance/client.json';
export const SCOPES = Object.freeze(['artifact.read', 'artifact.write']);

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_FIXTURES_DIR = path.join(SUITE_ROOT, 'fixtures');
const METADATA_MAX_BYTES = 1024 * 1024;
const SETUP_TIMEOUT_MS = 20_000;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const UPLOAD_ANSWER_MAX_BYTES = 64 * 1024;
const MAX_RATE_LIMIT_WAIT_S = 15;

/**
 * The run cannot start.
 * kind 'home': the home did not do what the specification says (the command ends with status 1).
 * kind 'usage': the command line or the suite itself has a problem (the command ends with status 2).
 * `design` is the section of the specification that the message comes from, when there is one.
 */
export class SessionError extends Error {
  constructor(kind, message, { design = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SessionError';
    this.kind = kind;
    this.design = design;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The first version of the suite that the home also lists, or null. A draft value matches only the same value. */
export function commonWireVersion(homeVersions, suiteVersions = WIRE_VERSIONS) {
  if (!Array.isArray(homeVersions)) return null;
  for (const version of suiteVersions) if (homeVersions.includes(version)) return version;
  return null;
}

/**
 * The origin of the home from what the person typed. `home.example` means `https://home.example`.
 * Plain http is accepted only for an address of this computer.
 */
export function normalizeOrigin(input) {
  if (typeof input !== 'string' || input.trim() === '') throw new SessionError('usage', 'Give the origin of the home, for example https://home.example .');
  const text = /^[a-z][a-z0-9+.-]*:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new SessionError('usage', 'The origin of the home is not a valid address. Give it in the form https://home.example .');
  }
  if (url.username !== '' || url.password !== '') throw new SessionError('usage', 'The origin of the home must not have a user name or a password in it.');
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new SessionError('usage', `The suite uses plain http only for an address of this computer (localhost, 127.0.0.1). Give the https origin of ${url.hostname}.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new SessionError('usage', 'The origin of the home must be an https address.');
  return url.origin;
}

/**
 * The address of a link that a home gave, when the suite can use it: https, or http on this computer.
 * A home that is not on this computer cannot send the suite to a server of this computer.
 * Throws an Error with a short reason.
 */
export function usableAddress(value, homeOrigin) {
  let url;
  try {
    if (typeof value !== 'string') throw new TypeError('not text');
    url = new URL(value);
  } catch {
    throw new Error('it is not an address');
  }
  if (url.username !== '' || url.password !== '') throw new Error('it has a user name or a password in it');
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('it is not an https address');
  const home = new URL(homeOrigin).hostname;
  if ((loopback && !isLoopbackHost(home)) || (isPublicHost(home) && !isPublicHost(url.hostname))) {
    throw new Error('it is an address of this computer or of a private network, and the home is not there');
  }
  return url;
}

function checkToken(value, option) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^[\x21-\x7e]+$/.test(value)) {
    // The message does not show the value.
    throw new SessionError('usage', `The value of ${option} is not a token: a token has only visible ASCII characters and no space.`);
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Preconditions ("needs")
// ---------------------------------------------------------------------------------------------

const TOOL_NEEDS = Object.freeze({
  create: 'artifact_create',
  import: 'artifact_import',
  upload: 'artifact_upload',
  render: 'artifact_render',
  list: 'artifact_list',
});

/** The preconditions that a test can list in `needs`, each with what it means. */
export const NEEDS = Object.freeze({
  create: 'the home lists the tool artifact_create',
  import: 'the home lists the tool artifact_import',
  upload: 'the home lists the tool artifact_upload',
  render: 'the home lists the tool artifact_render',
  list: 'the home lists the tool artifact_list',
  'tool:<name>': 'the home lists the tool <name>',
  user: 'the run has a token for the first person (user a)',
  'second-user': 'the run has a token for a second person (user b)',
  oauth: 'the run can sign in through OAuth (--sign-in manual, or --sign-in-driver)',
  fetch: 'the home metadata has fetch_hosts with a minimum of one host',
  runtime: 'the home declares the page runtime extension in its server capabilities',
  'files-origin': 'the home metadata has files_origin',
  chrome: 'the run has --chrome <path>',
  artifact: 'the suite can get an artifact: the home lists artifact_create, or the run has --artifact <id>',
  'kind:<kind>': 'the home lists the kind in its home metadata',
  'kind:<kind>:<media type>': 'the home lists the media type as an entry format of the kind',
});

/** True when checkNeed() of a session knows this precondition. */
export function isKnownNeed(need) {
  if (typeof need !== 'string') return false;
  if (Object.hasOwn(NEEDS, need) && !need.includes('<')) return true;
  return /^tool:[A-Za-z0-9_.-]+$/.test(need) || /^kind:[a-z0-9./-]+(?::[A-Za-z0-9!#$&^_.+*-]+\/[A-Za-z0-9!#$&^_.+*-]+)?$/.test(need);
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/**
 * Reads fixtures/index.json and gives a Map from case name to case.
 * The index can be a list of cases that each have `name`, an object with `cases` (a list or a map),
 * or a map from name to case. A case has `kind`, `entry`, `files` (each with `path` and the file on
 * disk in `file`) and `expect`.
 * A folder with no index.json gives an empty Map.
 */
export async function loadFixtureIndex(dir = DEFAULT_FIXTURES_DIR) {
  const cases = new Map();
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path.join(dir, 'index.json'), 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return cases;
    throw new SessionError('usage', `fixtures/index.json could not be read: ${error.message}`);
  }
  let source = parsed;
  if (isObject(parsed) && (Array.isArray(parsed.cases) || isObject(parsed.cases))) source = parsed.cases;
  else if (isObject(parsed) && (Array.isArray(parsed.fixtures) || isObject(parsed.fixtures))) source = parsed.fixtures;
  if (Array.isArray(source)) {
    for (const item of source) {
      const name = isObject(item) ? item.name ?? item.id : undefined;
      if (typeof name === 'string' && !cases.has(name)) cases.set(name, item);
    }
  } else if (isObject(source)) {
    for (const [name, item] of Object.entries(source)) {
      if (name.startsWith('$') || !isObject(item)) continue;
      cases.set(typeof item.name === 'string' ? item.name : name, item);
    }
  }
  return cases;
}

/**
 * Reads one case of an index that loadFixtureIndex() gave: the fields of the case, with `files` as
 * [{ path, bytes, type?, size?, sha256? }]. A file must be in the fixtures folder. When the index
 * gives `size` or `sha256` for a file, the file on disk must agree.
 */
export async function readFixtureCase(dir, name, item) {
  const root = path.resolve(dir);
  const list = Array.isArray(item.files) ? item.files : [];
  const files = [];
  for (const file of list) {
    if (!isObject(file) || typeof file.path !== 'string') throw new SessionError('usage', `The fixture "${name}" has a file with no path.`);
    let bytes;
    if (typeof file.text === 'string') bytes = Buffer.from(file.text, 'utf8');
    else if (typeof file.base64 === 'string') bytes = Buffer.from(file.base64, 'base64');
    else {
      const onDisk = file.file ?? file.source ?? file.disk;
      if (typeof onDisk !== 'string') throw new SessionError('usage', `The fixture "${name}" does not say where the file "${file.path}" is on disk.`);
      const candidates = [path.resolve(root, onDisk), path.resolve(root, name, onDisk)];
      let lastError = null;
      for (const candidate of candidates) {
        if (candidate !== root && !candidate.startsWith(root + path.sep)) continue; // never outside fixtures/
        try {
          bytes = await readFile(candidate);
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (bytes === undefined) throw new SessionError('usage', `The fixture "${name}" names the file "${onDisk}", which is not in fixtures/${lastError ? ` (${lastError.code ?? lastError.message})` : ''}.`);
    }
    if ((typeof file.size === 'number' && file.size !== bytes.length) || (typeof file.sha256 === 'string' && file.sha256 !== sha256Hex(bytes))) {
      throw new SessionError('usage', `The file "${file.path}" of the fixture "${name}" is not the file that fixtures/index.json describes. Run "pa-conformance fixtures" to make the fixture files again.`);
    }
    const entry = { path: file.path, bytes };
    for (const key of ['type', 'size', 'sha256']) if (file[key] !== undefined) entry[key] = file[key];
    files.push(entry);
  }
  const { files: _files, ...rest } = item;
  return { ...rest, name, kind: item.kind, entry: item.entry, files, expect: item.expect };
}

// ---------------------------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------------------------

/**
 * Says why a result of McpClient.callTool() is not a success, or gives null when it is one.
 * -> null | { code, summary }   `code` is the error code of the specification (for example 'unsupported')
 *    when the home gave one; `summary` is a sentence for a report.
 */
export function toolFailure(result) {
  if (!isObject(result)) return { code: null, summary: 'no result came back' };
  const status = result.http?.status;
  if (result.rpcError) {
    return { code: null, summary: `a JSON-RPC error (code ${String(result.rpcError.code).slice(0, 40)}: ${String(result.rpcError.message ?? '').slice(0, 300)}), HTTP status ${status}` };
  }
  if (typeof status === 'number' && (status < 200 || status > 299)) {
    const challenge = result.http?.wwwAuthenticate?.params?.error;
    return { code: null, summary: `HTTP status ${status}${challenge ? ` (${String(challenge).slice(0, 100)})` : ''}` };
  }
  if (result.isError) {
    const body = isObject(result.structured) ? result.structured : isObject(result.textJson) ? result.textJson : {};
    const inner = isObject(body.error) ? body.error : body;
    const given = typeof inner.code === 'string' ? inner.code : typeof body.error === 'string' ? body.error : null;
    const code = given === null ? null : given.slice(0, 100);
    const message = typeof inner.message === 'string' ? inner.message : typeof result.text === 'string' && code === null ? result.text : '';
    const rule = typeof inner.rule === 'string' ? `, rule ${inner.rule.slice(0, 100)}` : '';
    return { code, summary: `the error ${code ?? '(no code)'}${rule}${message ? `: ${message.slice(0, 300)}` : ''}` };
  }
  if (result.inputRequired) return { code: null, summary: 'an input_required result, which the specification does not permit (page "Architecture")' };
  if (result.problem) return { code: null, summary: String(result.problem).slice(0, 500) };
  if (Object.hasOwn(result, 'raw') && (result.raw === null || result.raw === undefined)) return { code: null, summary: `an answer with no JSON-RPC response in it (HTTP status ${status})` };
  return null;
}

/**
 * Stops a test with "untestable" when artifact_upload gives `too_large` for a file that is in the limits of the home.
 * The specification permits that when the user has too many uploads that no call used. A run leaves such uploads,
 * because a call that the home rejects does not use an upload. The suite cannot tell this cause from a different one.
 */
export function stopWhenUploadsWait(metadata, name, args, result) {
  if (name !== 'artifact_upload' || toolFailure(result)?.code !== 'too_large') return;
  const limit = metadata?.limits?.max_file_bytes;
  if (!Number.isFinite(limit) || !Number.isFinite(args?.size) || args.size > limit) return;
  throw new TestStop('untestable', `The suite could not upload a file: artifact_upload answered "too_large" for ${args.size} bytes, and "max_file_bytes" is ${limit}. The probable cause is that the user has too many uploads that no call used. Run the test again after these uploads expire, or use a higher limit for the run.`);
}

/** The suite could not make an artifact that a test needs. `code` is the error code of the home, `result` the tool result. */
export class ArtifactSetupError extends Error {
  constructor(message, { code = null, result = null } = {}) {
    super(message);
    this.name = 'ArtifactSetupError';
    this.code = code;
    this.result = result;
  }
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function isUtf8(bytes) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function toBytes(file, index) {
  if (!isObject(file) || typeof file.path !== 'string' || file.path === '') throw new TypeError(`ctx.newArtifact: file ${index + 1} has no path.`);
  if (file.bytes instanceof Uint8Array) return Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
  if (typeof file.text === 'string') return Buffer.from(file.text, 'utf8');
  if (typeof file.content === 'string') return file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
  throw new TypeError(`ctx.newArtifact: the file "${file.path}" needs "bytes" (a Buffer) or "text" (a string).`);
}

// The seconds of a Retry-After header: a number, or a date (RFC 9110). NaN when there is none.
function retryAfterSeconds(value) {
  if (typeof value !== 'string' || value.trim() === '') return Number.NaN;
  if (/^[0-9]+$/.test(value.trim())) return Number(value);
  // Date.parse() also takes texts such as "-1". A date of HTTP ends with GMT.
  return / GMT$/.test(value.trim()) ? Math.max(0, (Date.parse(value) - Date.now()) / 1000) : Number.NaN;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------------------------

// lib/oauth.mjs does the sign-in. The session calls its signIn() and reads the access token from
// what comes back. This is the one place that knows the names of that module.
async function loadOauth() {
  try {
    return await import('./oauth.mjs');
  } catch (error) {
    throw new SessionError('usage', `lib/oauth.mjs could not be loaded: ${error.message}`);
  }
}

function tokenFrom(answer) {
  if (typeof answer === 'string') return answer;
  if (!isObject(answer)) return null;
  for (const key of ['token', 'accessToken', 'access_token']) if (typeof answer[key] === 'string' && answer[key] !== '') return answer[key];
  if (isObject(answer.tokens)) return tokenFrom(answer.tokens);
  return null;
}

// ---------------------------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------------------------

/**
 * Builds the context for a run.
 *
 * options (the command line gives them):
 *   origin         the origin of the home
 *   token, tokenB  access tokens for user a and user b
 *   clientId       the client identifier for sign-in; default DEFAULT_CLIENT_ID
 *   signIn         'manual' | 'driver' | 'none'; default: 'driver' with signInDriver, 'none' with a token, if not 'manual'
 *   signInDriver   the path of a module that exports async signIn({ authorizeUrl, user })
 *   signInB        true: also sign in a second person when there is no tokenB
 *   revision       'baseline' | 'legacy' | 'both': the MCP revision that ctx.mcp() uses by default ('both' starts with baseline)
 *   artifact       the identifier of an artifact that is there, for a home with no artifact_create
 *   userBRole      'none' | 'given': the role of user b on that artifact (--user-b-role)
 *   comparePersons true: look if the two tokens are of one person; then the run has no user b
 *   chrome         the path of a Chrome for the probe
 *   log            a function that gets one line of progress at a time (no line has a secret)
 *   print          a function that gets each line that a person must see for a manual sign-in; default: log
 *
 * deps (for the tests of the suite): { McpClient, signIn, signInDriver, request, fixturesDir, loadFixture }
 *   loadFixture: a function (name, { dir }) in place of loadFixture of lib/fixtures.mjs; null: the reader of this file
 *
 * Throws SessionError when the run cannot start.
 */
export async function createSession(options = {}, deps = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const httpRequest = deps.request ?? request;
  const fixturesDir = deps.fixturesDir ?? options.fixturesDir ?? DEFAULT_FIXTURES_DIR;
  const setup = { problems: [], notes: [] };

  const origin = normalizeOrigin(options.origin);
  if (options.revision !== undefined && !['baseline', 'legacy', 'both'].includes(options.revision)) {
    throw new SessionError('usage', '--revision must be "baseline", "legacy" or "both".');
  }
  const defaultRevision = options.revision === 'legacy' ? 'legacy' : 'baseline';
  const tokens = { a: checkToken(options.token, '--token'), b: checkToken(options.tokenB, '--token-b') };
  const sources = { a: tokens.a ? 'given' : null, b: tokens.b ? 'given' : null };
  const extraSecrets = [];

  let signInMode = options.signIn;
  if (signInMode === undefined || signInMode === null) signInMode = options.signInDriver ? 'driver' : tokens.a ? 'none' : 'manual';
  if (!['manual', 'driver', 'none'].includes(signInMode)) throw new SessionError('usage', '--sign-in must be "manual", "driver" or "none".');
  if (signInMode === 'driver' && !options.signInDriver && typeof deps.signInDriver !== 'function') {
    throw new SessionError('usage', '--sign-in driver needs --sign-in-driver <module>.');
  }
  const clientId = options.clientId ?? DEFAULT_CLIENT_ID;

  // A home with a public address must not send the suite to a private network. The name of a home that is in a private
  // network gives a private address: then its other addresses can be there too.
  limitToPublicAddresses(deps.request === undefined && await resolvesToPublic(new URL(origin).hostname, deps.lookup ? { lookup: deps.lookup } : {}), { lookup: deps.lookup });

  // 1. The home metadata (page "Addresses and discovery"). No redirect is followed.
  const metadataUrl = `${origin}${WELL_KNOWN_PATH}`;
  let metadataResponse;
  try {
    metadataResponse = await httpRequest(metadataUrl, { headers: { accept: 'application/json' }, redirect: 'manual', maxBytes: METADATA_MAX_BYTES, timeoutMs: SETUP_TIMEOUT_MS });
  } catch (error) {
    throw new SessionError('home', `The home metadata could not be read from ${metadataUrl}. ${error.message}`, { design: '6', cause: error });
  }
  if (metadataResponse.status !== 200) {
    const location = metadataResponse.headers.get('location');
    const redirect = location !== null && metadataResponse.status >= 300 && metadataResponse.status < 400 ? ` It is a redirect to ${safeUrl(URL.canParse(location, metadataUrl) ? new URL(location, metadataUrl) : location)}; the suite does not follow a redirect for the home metadata.` : '';
    throw new SessionError('home', `Expected status 200 and a JSON object from ${metadataUrl}. The answer has status ${metadataResponse.status}.${redirect}`, { design: '6' });
  }
  let metadata;
  try {
    metadata = metadataResponse.json();
  } catch (error) {
    throw new SessionError('home', `Expected a JSON object from ${metadataUrl}. ${error.message}`, { design: '6', cause: error });
  }
  if (!isObject(metadata)) throw new SessionError('home', `Expected a JSON object from ${metadataUrl}. The body is JSON, but it is not an object.`, { design: '6' });
  log(`Home metadata: read from ${metadataUrl}`);

  // 2. A version of the specification in common (page "Specification").
  const wire = commonWireVersion(metadata.spec_versions);
  if (wire === null) {
    const listed = Array.isArray(metadata.spec_versions) ? JSON.stringify(metadata.spec_versions.slice(0, 20)).slice(0, 300) : 'no list';
    throw new SessionError('home', `The suite and the home have no version of the specification in common. The suite tests ${JSON.stringify(WIRE_VERSIONS)}. "spec_versions" of the home metadata is ${listed}. A client uses a home only if they have one value in common.`, { design: '0' });
  }
  log(`Version of the specification: ${wire}`);

  // 3. The MCP endpoint (page "Architecture"). It is the only address that gets a token.
  let endpoint;
  try {
    endpoint = usableAddress(metadata.mcp, origin);
  } catch (error) {
    throw new SessionError('home', `"mcp" of the home metadata must be the https address of the MCP endpoint of the home. The home metadata has ${typeof metadata.mcp === 'string' ? safeUrl(metadata.mcp) : `a value of type ${metadata.mcp === null ? 'null' : typeof metadata.mcp}`}: ${error.message}.`, { design: '6' });
  }
  endpoint.hash = '';
  const mcpEndpoint = endpoint.href;
  if (endpoint.origin !== origin) setup.notes.push(`The MCP endpoint (${endpoint.origin}) is on a different origin from the home (${origin}). The tokens of the run go only to that endpoint.`);

  let McpClient = deps.McpClient;
  if (typeof McpClient !== 'function') {
    try {
      ({ McpClient } = await import('./mcp.mjs'));
    } catch (error) {
      throw new SessionError('usage', `lib/mcp.mjs could not be loaded: ${error.message}`);
    }
  }

  let onePerson = null;
  const clients = new Map();
  const tokenOf = user => {
    if (user === 'none' || user === null) return null;
    if (user !== 'a' && user !== 'b') throw new TypeError(`ctx: the user must be 'a', 'b' or 'none', not ${JSON.stringify(user)}.`);
    if (tokens[user] === null) {
      throw new TestStop('skip', user === 'a'
        ? 'The run has no token for the first person (user a). Give --token <token>, or sign in with --sign-in manual or --sign-in-driver <module>.'
        : onePerson ?? 'The run has no second person (user b). Give --token-b <token>, or use --sign-in-b.');
    }
    return tokens[user];
  };
  const mcpFor = (user = 'a', revision = defaultRevision, { declareExtension = true, fresh = false } = {}) => {
    if (revision !== 'baseline' && revision !== 'legacy') throw new TypeError(`ctx.mcp: the revision must be 'baseline' or 'legacy', not ${JSON.stringify(revision)}.`);
    const name = user === null ? 'none' : user;
    const token = tokenOf(name);
    const key = `${name}|${revision}|${declareExtension === true}`;
    if (!fresh && clients.has(key)) return clients.get(key);
    const client = new McpClient({ endpoint: mcpEndpoint, revision, token, declareExtension: declareExtension === true, wire });
    if (!fresh) clients.set(key, client);
    return client;
  };

  // 4. The server capabilities and the tool list, with no token (page "Architecture").
  const tools = Object.create(null);
  let toolsSource = null;
  let discovery = null;
  const readTools = async (user, label) => {
    let listed;
    try {
      listed = await mcpFor(user).listTools();
    } catch (error) {
      return `tools/list ${label} got no answer: ${error.message}`;
    }
    const failure = toolFailure(listed);
    const hasList = Array.isArray(listed.tools) && (!Object.hasOwn(listed, 'result') || Array.isArray(listed.result?.tools));
    if (failure !== null || !hasList || listed.http?.status !== 200) {
      return `tools/list ${label} did not give a tool list: ${failure ? failure.summary : `HTTP status ${listed.http?.status}`}.`;
    }
    for (const tool of listed.tools) if (isObject(tool) && typeof tool.name === 'string' && !(tool.name in tools)) tools[tool.name] = tool;
    toolsSource = user === 'none' ? 'no token' : `the token of user ${user}`;
    return null;
  };
  try {
    discovery = await mcpFor('none').discover();
    const failure = toolFailure(discovery);
    if (failure !== null) setup.problems.push(`The home did not answer ${defaultRevision === 'legacy' ? 'initialize' : 'server/discover'} with no token: ${failure.summary}. A home MUST answer it without an access token (page "Architecture").`);
  } catch (error) {
    setup.problems.push(`${defaultRevision === 'legacy' ? 'initialize' : 'server/discover'} with no token got no answer: ${error.message}`);
  }
  const anonymousProblem = await readTools('none', 'with no token');
  if (anonymousProblem !== null) setup.problems.push(`${anonymousProblem} A home MUST answer tools/list without an access token (page "Architecture").`);
  else log(`Tool list: ${Object.keys(tools).length} tools, read with no token`);

  const declared = isObject(discovery?.extension) ? discovery.extension.versions : undefined;
  if (discovery !== null && toolFailure(discovery) === null) {
    if (!Array.isArray(declared)) setup.notes.push(`The server capabilities do not declare the extension ${EXTENSION_ID} with a "versions" list (page "Architecture").`);
    else if (JSON.stringify(declared) !== JSON.stringify(metadata.spec_versions)) setup.notes.push(`"versions" of the extension ${EXTENSION_ID} is different from "spec_versions" of the home metadata (page "Architecture").`);
  }

  // 5. The users.
  let signInDriver = typeof deps.signInDriver === 'function' ? deps.signInDriver : null;
  if (signInMode === 'driver' && signInDriver === null) {
    try {
      signInDriver = await (await loadOauth()).loadSignInDriver(String(options.signInDriver));
    } catch (error) {
      if (error instanceof SessionError) throw error;
      throw new SessionError('usage', `The sign-in driver could not be loaded: ${error.message}`);
    }
  }
  const signInResults = { a: null, b: null };
  const signIn = async user => {
    const perform = typeof deps.signIn === 'function' ? deps.signIn : (await loadOauth()).signIn;
    const answer = await perform({
      endpoint: mcpEndpoint,
      revision: defaultRevision,
      clientId,
      user,
      mode: signInMode,
      // The suite reads and writes, and artifact.write does not include artifact.read.
      scope: SCOPES.join(' '),
      driver: signInMode === 'driver' ? signInDriver : null,
      print: typeof options.print === 'function' ? line => options.print(String(line)) : line => log(String(line)),
      signInTimeoutMs: options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS,
    });
    signInResults[user] = isObject(answer) ? answer : null;
    if (isObject(answer) && answer.ok === false) {
      const problems = Array.isArray(answer.problems) ? answer.problems.filter(item => typeof item === 'string').slice(0, 5).join(' ') : '';
      throw new Error(`the sign-in stopped${typeof answer.failedStep === 'string' ? ` at the step "${answer.failedStep}"` : ''}. ${problems}`.trim());
    }
    const token = tokenFrom(answer);
    if (token === null || !/^[\x21-\x7e]+$/.test(token)) throw new Error('the sign-in ended with no access token');
    const refresh = isObject(answer) && isObject(answer.tokens) ? answer.tokens.refreshToken : null;
    if (typeof refresh === 'string' && refresh.length >= 6) extraSecrets.push(refresh);
    return token;
  };
  const signInUser = async user => {
    log(`User ${user}: sign-in through OAuth (${signInMode})`);
    try {
      tokens[user] = await signIn(user);
      sources[user] = 'sign-in';
      log(`User ${user}: signed in`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setup.problems.push(`User ${user} could not sign in through OAuth with the client ${clientId}: ${message}`);
      log(`User ${user}: the sign-in failed`);
    }
  };
  if (tokens.a === null && signInMode !== 'none') await signInUser('a');
  else if (tokens.a !== null) log('User a: token given');
  else log('User a: no token and no sign-in. Only the tests that need no person can run.');
  if (tokens.b === null && signInMode !== 'none' && (options.signInB === true || (signInMode === 'driver' && sources.a === 'sign-in'))) await signInUser('b');
  else if (tokens.b !== null) log('User b: token given');

  if (toolsSource === null && tokens.a !== null) {
    const problem = await readTools('a', 'with the token of user a');
    if (problem !== null) setup.problems.push(problem);
    else log(`Tool list: ${Object.keys(tools).length} tools, read with the token of user a`);
  }

  // 6. The context.
  const artifacts = [];
  const usedDefaultRevision = new Set();
  let fixtureIndex = null;
  const has = name => typeof name === 'string' && name in tools;
  const kinds = isObject(metadata.kinds) ? metadata.kinds : {};
  const limits = isObject(metadata.limits) ? metadata.limits : {};

  const checkNeed = need => {
    if (typeof need !== 'string') return 'A precondition must be text.';
    const noTools = toolsSource === null ? ' (The suite could not read the tool list of the home.)' : '';
    if (Object.hasOwn(TOOL_NEEDS, need)) return has(TOOL_NEEDS[need]) ? null : `The home does not list the tool ${TOOL_NEEDS[need]}.${noTools}`;
    if (need.startsWith('tool:')) return has(need.slice(5)) ? null : `The home does not list the tool ${need.slice(5)}.${noTools}`;
    if (need === 'user' || need === 'user:a' || need === 'token') return tokens.a !== null ? null : 'The run has no token for the first person (user a). Give --token <token>, or sign in with --sign-in manual or --sign-in-driver <module>.';
    if (need === 'second-user' || need === 'user:b') return tokens.b !== null ? null : onePerson ?? 'The run has no second person (user b). Give --token-b <token>, or use --sign-in-b.';
    if (need === 'oauth') return signInMode !== 'none' ? null : 'The run has no sign-in through OAuth. Use --sign-in manual, or --sign-in-driver <module>.';
    if (need === 'fetch') return Array.isArray(metadata.fetch_hosts) && metadata.fetch_hosts.length > 0 ? null : 'The home metadata has no fetch_hosts: the home does not provide the "fetch" change.';
    if (need === 'runtime') {
      if (discovery === null || !isObject(discovery.capabilities)) return 'The suite could not read the server capabilities of the home, so it cannot see the page runtime extension.';
      return isObject(discovery.extensions) && isObject(discovery.extensions[RUNTIME_EXTENSION_ID]) ? null : `The home does not declare the extension ${RUNTIME_EXTENSION_ID} in its server capabilities.`;
    }
    if (need === 'files-origin') return typeof metadata.files_origin === 'string' && metadata.files_origin !== '' ? null : 'The home metadata has no files_origin.';
    if (need === 'chrome') return options.chrome ? null : 'The run has no browser. Give --chrome <path>.';
    if (need === 'artifact') {
      if (options.artifact) return null;
      if (!has('artifact_create')) return `The home does not list the tool artifact_create, and the run has no --artifact <id>.${noTools}`;
      return null;
    }
    if (need.startsWith('kind:')) {
      const rest = need.slice(5);
      const colon = rest.indexOf(':');
      const kind = colon === -1 ? rest : rest.slice(0, colon);
      if (!Object.hasOwn(kinds, kind)) return `The home does not list the kind "${kind}" in "kinds" of its home metadata.`;
      if (colon !== -1 && !kindAccepts(kinds, kind, rest.slice(colon + 1))) return `The home does not list ${rest.slice(colon + 1)} for the kind "${kind}" in its home metadata.`;
      return null;
    }
    return `The suite does not know the precondition "${need}".`;
  };

  const callWithRateLimit = async (client, name, args) => {
    for (let attempt = 0; ; attempt += 1) {
      const result = await client.callTool(name, args);
      const retryAfter = retryAfterSeconds(result.http?.headers?.get?.('retry-after'));
      if (result.http?.status !== 429) {
        stopWhenUploadsWait(metadata, name, args, result);
        return result;
      }
      if (attempt >= 2 || !Number.isFinite(retryAfter) || retryAfter > MAX_RATE_LIMIT_WAIT_S) {
        // A rate limit says nothing about the rule of the test, thus it is not a failure of the home.
        throw new TestStop('untestable', `The suite could not prepare the test: the home limits the rate of the calls (HTTP status 429 for ${name}). Use a higher limit for the run.`);
      }
      await sleep(Math.max(retryAfter, 0.2) * 1000);
    }
  };

  const uploadFile = async (client, file) => {
    const answer = await callWithRateLimit(client, 'artifact_upload', { size: file.bytes.length, sha256: sha256Hex(file.bytes) });
    const failure = toolFailure(answer);
    const body = isObject(answer.structured) ? answer.structured : answer.textJson;
    if (failure !== null || !isObject(body) || typeof body.upload !== 'string' || typeof body.url !== 'string') {
      throw new ArtifactSetupError(`The suite could not upload the file "${file.path}" (${file.bytes.length} bytes). artifact_upload answered with ${failure ? failure.summary : 'a result that has no "upload" and "url"'} (page "Operations").`, { code: failure?.code ?? null, result: answer });
    }
    let target;
    try {
      target = usableAddress(body.url, origin);
    } catch (error) {
      throw new ArtifactSetupError(`artifact_upload gave a link that the suite does not use, for the file "${file.path}": ${error.message} (page "Operations").`, { result: answer });
    }
    // The bytes go with PUT and with no access token (page "Operations").
    let put;
    try {
      put = await httpRequest(target, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: file.bytes, redirect: 'manual', maxBytes: UPLOAD_ANSWER_MAX_BYTES, timeoutMs: 60_000 });
    } catch (error) {
      throw new ArtifactSetupError(`The suite could not send the file "${file.path}" to the upload link: ${error.message}`, { result: answer });
    }
    if (put.status < 200 || put.status > 299) {
      throw new ArtifactSetupError(`The upload link answered the PUT of the file "${file.path}" (${file.bytes.length} bytes) with status ${put.status}. Expected a 2xx status (page "Operations").`, { result: answer });
    }
    return body.upload;
  };

  const newArtifact = async (input = {}, { test = null, revision = defaultRevision } = {}) => {
    if (!isObject(input)) throw new TypeError('ctx.newArtifact: give an object { kind, files, entry, title, user }.');
    const { kind, entry, base, capabilities, agent } = input;
    const user = input.user ?? 'a';
    const uploadMode = input.upload ?? 'auto';
    if (typeof kind !== 'string' || kind === '') throw new TypeError('ctx.newArtifact: "kind" must be text.');
    if (!Array.isArray(input.files) || input.files.length === 0) throw new TypeError('ctx.newArtifact: "files" must be a list with a minimum of one file.');
    if (!['auto', 'always', 'never'].includes(uploadMode)) throw new TypeError('ctx.newArtifact: "upload" must be "auto", "always" or "never".');
    const files = input.files.map((file, index) => {
      const bytes = toBytes(file, index);
      return { path: file.path, bytes, text: isUtf8(bytes) };
    });

    if (!has('artifact_create')) throw new TestStop('skip', `The home does not list the tool artifact_create, so the suite cannot make an artifact for this test.${toolsSource === null ? ' (The suite could not read the tool list of the home.)' : ''}`);
    // A custom kind with "base" can be made at a home that lists only the base kind.
    const viaBase = !Object.hasOwn(kinds, kind) && kind.includes('/') && typeof base === 'string' && Object.hasOwn(kinds, base);
    if (!Object.hasOwn(kinds, kind) && !viaBase) throw new TestStop('skip', `The home does not list the kind "${kind}"${typeof base === 'string' ? ` or its base kind "${base}"` : ''} in "kinds" of its home metadata.`);
    const entryPath = typeof entry === 'string' ? entry : files.length === 1 ? files[0].path : files.some(file => file.path === 'index.html') ? 'index.html' : null;
    if (entryPath === null) throw new TypeError('ctx.newArtifact: there is more than one file and none has the path index.html. Give "entry".');
    const entryFile = files.find(file => file.path === entryPath);
    const entryType = entryFile === undefined ? null : mediaTypeOf(entryPath, entryFile.bytes);
    const accepting = viaBase ? base : kind;
    if (entryType !== null && Array.isArray(kinds[accepting]) && !kindAccepts(kinds, accepting, entryType)) {
      throw new TestStop('skip', `The home does not list ${entryType} for the kind "${kind}" in its home metadata, so the suite cannot make this artifact there.`);
    }
    const client = mcpFor(user, revision);

    const maxInline = Number.isFinite(limits.max_inline_bytes) ? limits.max_inline_bytes : Infinity;
    const notes = [];
    const build = async uploadBinary => {
      const out = [];
      for (const file of files) {
        const tooBig = file.bytes.length > maxInline;
        const byUpload = uploadMode === 'always' || (uploadMode !== 'never' && (tooBig || (uploadBinary && !file.text)));
        if (tooBig && uploadMode === 'never') throw new TestStop('untestable', `The file "${file.path}" has ${file.bytes.length} bytes, more than max_inline_bytes (${maxInline}), and the test asked for no upload.`);
        if (byUpload) {
          if (!has('artifact_upload')) {
            throw new TestStop('skip', tooBig
              ? `The home does not list the tool artifact_upload, and the file "${file.path}" has ${file.bytes.length} bytes, more than max_inline_bytes (${maxInline}).`
              : `The home does not list the tool artifact_upload, which this test uses for the file "${file.path}".`);
          }
          out.push({ path: file.path, upload: await uploadFile(client, file) });
        } else if (file.text) {
          out.push({ path: file.path, content: file.bytes.toString('utf8') });
        } else {
          out.push({ path: file.path, content: file.bytes.toString('base64'), encoding: 'base64' });
        }
      }
      return out;
    };

    const title = typeof input.title === 'string' ? input.title : `Conformance suite: ${test ?? kind} ${randomBytes(4).toString('hex')}`.slice(0, 200);
    const args = { title, kind, files: await build(false) };
    if (typeof entry === 'string') args.entry = entry;
    else if (kind !== 'page' && files.length === 1) args.entry = files[0].path;
    if (base !== undefined) args.base = base;
    if (capabilities !== undefined) args.capabilities = capabilities;
    args.message = typeof input.message === 'string' ? input.message : 'Made by the conformance suite.';
    if (agent !== undefined) args.agent = agent;

    let result = await callWithRateLimit(client, 'artifact_create', args);
    let failure = toolFailure(result);
    const hasInlineBinary = args.files.some(file => file.encoding === 'base64');
    if (failure !== null && hasInlineBinary && uploadMode === 'auto' && has('artifact_upload') && ['too_large', 'unsupported', 'invalid_request', 'invalid_edit'].includes(failure.code)) {
      // The home did not take the bytes in the call. Send the files that are not text through artifact_upload.
      notes.push(`artifact_create did not take a file that is not text in the call (${failure.code}); the suite sent it through artifact_upload.`);
      args.files = await build(true);
      result = await callWithRateLimit(client, 'artifact_create', args);
      failure = toolFailure(result);
    }
    if (failure !== null) {
      if (failure.code === 'unsupported' && viaBase) {
        throw new TestStop('untestable', `artifact_create answered "unsupported" for the custom kind "${kind}" with the base "${base}". The home lists the base kind but not the custom kind, and the specification does not say clearly that artifact_create must accept it (page "Kinds").`);
      }
      if (failure.code === 'unsupported' && entryType === null) {
        throw new TestStop('untestable', `artifact_create answered "unsupported" for an artifact of kind "${kind}" with the entry "${entryPath}". The suite cannot tell if the home lists this format.`);
      }
      throw new ArtifactSetupError(`The suite could not make an artifact of kind "${kind}" for this test. artifact_create answered with ${failure.summary} (page "Operations").`, { code: failure.code, result });
    }
    const descriptor = isObject(result.structured) ? result.structured : isObject(result.textJson) ? result.textJson : null;
    if (descriptor === null || typeof descriptor.id !== 'string' || descriptor.id === '') {
      throw new ArtifactSetupError('artifact_create gave a result that is not a descriptor: there is no structured content with an "id" (pages "Architecture" and "Operations").', { result });
    }
    artifacts.push({ id: descriptor.id, kind, title, user, test, version: typeof descriptor.version === 'string' ? descriptor.version : null, notes });
    return descriptor;
  };

  // lib/fixtures.mjs owns the fixture files. When it is there, its loadFixture() gives the value of
  // ctx.fixture(); if not, the reader of this file does the same work.
  let fixtureLoader;
  const fixture = async name => {
    if (fixtureLoader === undefined) {
      fixtureLoader = typeof deps.loadFixture === 'function' ? deps.loadFixture : null;
      if (fixtureLoader === null && deps.loadFixture !== null) {
        try {
          const module = await import('./fixtures.mjs');
          if (typeof module.loadFixture === 'function') fixtureLoader = module.loadFixture;
        } catch (error) {
          if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
        }
      }
    }
    if (fixtureLoader !== null) return fixtureLoader(name, { dir: fixturesDir });
    if (fixtureIndex === null) fixtureIndex = await loadFixtureIndex(fixturesDir);
    const item = fixtureIndex.get(name);
    if (item === undefined) throw new Error(`There is no fixture with the name "${name}" in fixtures/index.json.`);
    return readFixtureCase(fixturesDir, name, item);
  };

  // 7. Are the two tokens of two persons? A browser that is still signed in gives the same person two times.
  const samePerson = async () => {
    if (tokens.a === tokens.b) return true;
    let id = options.artifact;
    const fresh = has('artifact_create');
    if (fresh) {
      const small = [['page', 'text/html', 'index.html', '<!doctype html>\n<html lang="en"><head><title>Two persons</title></head><body><h1>Two persons</h1></body></html>\n'], ['document', 'text/markdown', 'notes.md', '# Two persons\n'], ['sheet', 'text/csv', 'table.csv', 'a,b\n1,2\n'], ['code', 'text/plain', 'notes.txt', 'Two persons\n']]
        .find(([kind, type]) => Array.isArray(kinds[kind]) && kindAccepts(kinds, kind, type));
      if (small !== undefined) id = (await newArtifact({ kind: small[0], entry: small[2], files: [{ path: small[2], text: small[3] }], title: 'Conformance suite: two persons' }, { test: 'the start of the run' })).id;
    }
    if (typeof id !== 'string' || id === '') return false;
    const seen = [];
    for (const user of ['a', 'b']) {
      const answer = await mcpFor(user).callTool('artifact_describe', { id });
      if (toolFailure(answer) !== null || !isObject(answer.structured?.access)) return false;
      seen.push(answer.structured.access);
    }
    const [one, two] = seen;
    if (one.role !== two.role || one.user_id !== two.user_id) return false;
    return typeof one.user_id === 'string' || (fresh && one.role === 'owner');
  };
  if (options.comparePersons === true && tokens.a !== null && tokens.b !== null) {
    let same = false;
    try {
      same = await samePerson();
    } catch (error) {
      setup.notes.push(`The suite could not compare the two persons: ${error.reason ?? error.message}`);
    }
    if (same) {
      onePerson = 'User a and user b are the same person, so the run has no second person. Sign out at the home, or use a private window, before the sign-in of user b.';
      setup.notes.push(`${onePerson} The tests that need a second person get "skip".`);
      extraSecrets.push(tokens.b);
      tokens.b = null;
      sources.b = null;
    }
  }

  const shared = {
    options: Object.freeze({ ...options, token: options.token ? '(present)' : undefined, tokenB: options.tokenB ? '(present)' : undefined, log: undefined, print: undefined }),
    origin,
    metadata,
    metadataResponse,
    kinds,
    limits,
    tools,
    wire,
    mcpEndpoint,
    discovery,
    setup,
    artifacts,
    usedDefaultRevision,
    clientId,
    signInMode,
    signInDriver,
    givenArtifact: typeof options.artifact === 'string' && options.artifact !== '' ? options.artifact : null,
    /** 'none', 'given' or null: the role of user b on the artifact of --artifact, as the person who runs the suite says. */
    userBRole: options.userBRole ?? null,
    chrome: typeof options.chrome === 'string' && options.chrome !== '' ? options.chrome : null,
    /** True when the home lists this tool. */
    has,
    /** True when the run has a token for this user ('a' or 'b'). */
    hasUser: user => (user === 'a' || user === 'b') && tokens[user] !== null,
    /**
     * { name, token }. The token is null for 'none', and for a user that the run does not have.
     * (ctx.mcp and ctx.newArtifact for a user that the run does not have stop the test with `skip`.)
     */
    user: (user = 'a') => {
      const name = user === null ? 'none' : user;
      if (name !== 'a' && name !== 'b' && name !== 'none') throw new TypeError(`ctx.user: the user must be 'a', 'b' or 'none', not ${JSON.stringify(user)}.`);
      return Object.freeze({ name, token: name === 'none' ? null : tokens[name] });
    },
    /** What lib/oauth.mjs gave for the sign-in of this user (its steps and problems), or null when the user did not sign in. */
    signInResult: (user = 'a') => signInResults[user] ?? null,
    /** How each user got a token: { a: 'given' | 'sign-in' | null, b: ... }. Never the token itself. */
    userSources: () => ({ ...sources }),
    /** null when the precondition is met; if not, the reason, which names the missing tool or option. */
    checkNeed,
    /** A longer time limit for a test in which a person signs in. The runner calls it for a test with no limit of its own. */
    timeoutFor: test => (signInMode === 'manual' && Array.isArray(test?.needs) && test.needs.includes('oauth') ? (options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS) + 60_000 : undefined),
    /** The values that a report must not show. */
    secrets: () => [tokens.a, tokens.b, ...extraSecrets].filter(value => typeof value === 'string'),
    /** Adds a value that a report must not show (for example a token that a test got). */
    addSecret: value => { if (typeof value === 'string' && value.length >= 6) extraSecrets.push(value); },
    /** One case of fixtures/index.json: { name, kind, entry, files: [{ path, bytes }], expect, ... }. */
    fixture,
    async close() {},
  };

  const view = ({ revision, test }) => {
    const ctx = Object.create(shared);
    ctx.revision = revision;
    ctx.test = test;
    /** An McpClient for a user ('a', 'b' or 'none') and a revision ('baseline' or 'legacy'). */
    ctx.mcp = (user = 'a', rev, extra) => {
      if ((rev === undefined || rev === null) && test !== null) usedDefaultRevision.add(test);
      return mcpFor(user, rev ?? revision, extra);
    };
    /** Makes an artifact through artifact_create and gives its descriptor. The run keeps a list of what it made. */
    ctx.newArtifact = input => newArtifact(input, { test, revision });
    /** The context for one test. The runner calls it. */
    ctx.forTest = spec => view({ revision, test: spec?.name ?? null });
    /** The same context with a different default MCP revision. */
    ctx.withRevision = rev => {
      if (rev !== 'baseline' && rev !== 'legacy') throw new TypeError("ctx.withRevision: the revision must be 'baseline' or 'legacy'.");
      return view({ revision: rev, test });
    };
    return ctx;
  };
  return view({ revision: defaultRevision, test: null });
}
