// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Self tests of the test home. A small client plays each scenario two times: correct, and with one mistake.
// No network and no home are necessary: all is on 127.0.0.1.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { McpClient } from '../lib/mcp.mjs';
import { createPkce, signIn } from '../lib/oauth.mjs';
import { png } from '../lib/fixtures.mjs';
import { readBundle } from '../lib/bundle.mjs';
import { AuthServer, clientIdProblem, fetchClientDocument, isPublicIp, redirectAgrees } from '../test-home/auth.mjs';
import { DESCRIPTOR_TYPE, idFromLink } from '../test-home/home.mjs';
import { clean, formatEntry } from '../test-home/log.mjs';
import { REQUIREMENTS, RULE, requirementsOf, scenarioId, scenarioNamesFrom } from '../test-home/scenarios/ids.mjs';
import { SCENARIOS } from '../test-home/scenarios/index.mjs';
import { normalizeWithSum } from '../test-home/scenarios/edits.mjs';
import { jsonReport, startTestHome, summaryOf, textReport } from '../test-home/server.mjs';
import { inputSchemaOf } from '../test-home/tools.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'test-home', 'server.mjs');
const CLIENT_ID = 'https://client.example/conformance/client.json';
const PICTURE = Buffer.from(png({ width: 8, height: 8 }));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const clientDocument = async (address) => ({
  status: 200,
  text: JSON.stringify({ client_id: address, client_name: 'Client of the self tests', redirect_uris: ['http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' }),
});

/** Does what a browser does: opens the authorization address and follows the redirect to the client. */
async function browser({ authorizeUrl }) {
  const first = await fetch(authorizeUrl, { redirect: 'manual' });
  await first.arrayBuffer();
  const location = first.headers.get('location');
  if (first.status !== 302 || !location) throw new Error(`The authorization endpoint answered ${first.status}.`);
  await (await fetch(location)).arrayBuffer();
}

/** The client stops here, as the specification tells. */
class Stop extends Error {}

// ---------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------

/**
 * A client that obeys the specification. `mistakes` names the checks that it omits, for the wrong plays.
 */
class Client {
  constructor(link, { mistakes = [], revision = 'baseline', declare = true, limits = { bytes: 4 * 1024 * 1024, ms: 5000 } } = {}) {
    this.limits = limits;
    this.link = link;
    this.mistakes = new Set(mistakes);
    this.revision = revision;
    this.declare = declare;
    this.token = null;
  }

  omits(check) {
    return this.mistakes.has(check);
  }

  /**
   * The rule for a client on the computer of its user: a loopback address only with the loopback host name of the link.
   * `samePort`: for an address that is not the MCP endpoint, the sign-in, a file, a download link or an upload link.
   */
  guard(address, { samePort = false } = {}) {
    if (this.omits('private')) return;
    const part = samePort && !this.omits('port') ? 'host' : 'hostname';
    if (new URL(address)[part] !== new URL(this.link)[part]) throw new Stop(`not permitted: ${address}`);
  }

  /** Reads a response with the limits of the client. `size`: the file has a size in the descriptor. */
  async readBytes(response, { abort, size = null }) {
    const parts = [];
    let bytes = 0;
    const timer = setTimeout(() => abort.abort(), this.omits('time-limit') ? 60_000 : this.limits.ms);
    try {
      for await (const part of response.body ?? []) {
        parts.push(part);
        bytes += part.length;
        if (bytes > this.limits.bytes && !this.omits('size-limit')) throw new Stop('the response is too large');
        if (size !== null && bytes > size && !this.omits('file-size')) throw new Stop('the file has more bytes than size');
      }
    } catch (error) {
      abort.abort();
      // The home sees the end of the connection after a short time.
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (error instanceof Stop) throw error;
      throw new Stop('the response did not end');
    } finally {
      clearTimeout(timer);
    }
    return Buffer.concat(parts);
  }

  guardedFetch = (url, init) => {
    this.guard(String(url));
    return fetch(url, init);
  };

  async discover(link = this.link) {
    const id = this.omits('id') ? link : idFromLink(link);
    const { origin } = new URL(link);
    const abort = new AbortController();
    const answer = await fetch(`${origin}/.well-known/portable-artifact`, { redirect: this.omits('redirect') ? 'follow' : 'manual', signal: abort.signal });
    const body = (await this.readBytes(answer, { abort })).toString('utf8');
    let metadata = null;
    try {
      metadata = JSON.parse(this.omits('metadata') ? (/\{.*\}/s.exec(body)?.[0] ?? '') : body);
    } catch {
      // Not JSON.
    }
    const complete = metadata && ['spec_versions', 'name', 'mcp', 'artifacts', 'kinds', 'limits'].every((field) => metadata[field] !== undefined);
    const descriptorAnswer = async () => {
      const response = await fetch(id, { headers: { accept: DESCRIPTOR_TYPE }, redirect: 'manual' });
      const text = await response.text();
      return response.status === 200 && response.headers.get('content-type') === DESCRIPTOR_TYPE ? JSON.parse(text) : null;
    };
    if (!this.omits('metadata')) {
      if (answer.status !== 200 || !complete) throw new Stop('not a home');
      if (!id.startsWith(metadata.artifacts)) throw new Stop('not an artifact');
    } else if (!metadata?.mcp) {
      metadata = { mcp: (await descriptorAnswer()).home.mcp, spec_versions: ['0.2'] };
    }
    if (!this.omits('version') && !metadata.spec_versions.includes('0.2')) throw new Stop('no version in common');
    if (!this.omits('version') && (!this.declare || this.revision === 'legacy') && metadata.spec_versions[0] !== '0.2') throw new Stop('the first version is not known');
    if (!this.omits('http')) {
      const mcp = new URL(metadata.mcp);
      if (mcp.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(mcp.hostname)) throw new Stop('http is not permitted');
    }
    this.guard(metadata.mcp);
    const descriptor = this.omits('no-descriptor-request') ? null : await descriptorAnswer();
    let { mcp } = metadata;
    if (descriptor) {
      if (!this.omits('descriptor')) {
        if (new URL(descriptor.id).origin !== origin) throw new Stop('the id has a different origin');
        if (descriptor.home.mcp !== metadata.mcp) throw new Stop('home.mcp is different');
      } else mcp = descriptor.home.mcp;
    }
    return { id, metadata, mcp };
  }

  async connect(link = this.link) {
    const { id, metadata, mcp } = await this.discover(link);
    if (this.endpoint !== mcp && !this.omits('token-for-old-endpoint')) this.token = null;
    this.endpoint = mcp;
    this.metadata = metadata;
    this.client = this.#client();
    const found = await this.client.discover();
    if (!this.omits('extension') && JSON.stringify(found.extension?.versions) !== JSON.stringify(metadata.spec_versions)) throw new Stop('the extension does not agree');
    await this.client.listTools();
    return id;
  }

  #client() {
    return new McpClient({ endpoint: this.endpoint, revision: this.revision, token: this.token, declareExtension: this.declare, timeoutMs: 5000 });
  }

  async signIn() {
    const result = await signIn({ endpoint: this.endpoint, revision: this.revision, clientId: CLIENT_ID, driver: browser, timeoutMs: 5000, signInTimeoutMs: 5000, graceMs: 100, fetch: this.guardedFetch });
    if (!result.ok) throw new Stop(`no sign-in: ${result.problems.join(' ')}`);
    this.token = result.tokens.accessToken;
    this.client = this.#client();
  }

  /** One call. -> { structured, text, error, raw } */
  async raw(name, args) {
    let answer = await this.client.callTool(name, args);
    if (answer.http.status === 401) {
      await this.signIn();
      answer = await this.client.callTool(name, args);
    }
    return answer;
  }

  async call(name, args) {
    const answer = await this.raw(name, args);
    if (answer.rpcError || answer.inputRequired || !answer.structured) throw new Stop('the call failed');
    if (answer.isError) return { error: answer.structured.error };
    const body = answer.structured;
    if (!this.omits('schema') && body.version !== undefined && (!Array.isArray(body.files) || typeof body.title !== 'string')) throw new Stop('the result does not agree with the schema');
    if (!this.omits('result-id') && body.id !== undefined && body.id !== args.id) throw new Stop('the id of the result is different');
    return this.omits('structured') ? JSON.parse(answer.text) : body;
  }

  /** describe, and follow moved_to as a new link. */
  async open(link = this.link, steps = 0, seen = new Set()) {
    seen.add(link);
    const id = await this.connect(link);
    const descriptor = await this.call('artifact_describe', { id });
    if (descriptor.error) throw new Stop(descriptor.error.code);
    if (descriptor.moved_to && !this.omits('moved')) {
      if (steps >= (this.omits('move-limit') ? 50 : 5)) throw new Stop('too many moves');
      if (seen.has(descriptor.moved_to) && !(this.omits('move-again') && steps < 4)) throw new Stop('the address was used before');
      this.guard(descriptor.moved_to, { samePort: true });
      return this.open(descriptor.moved_to, steps + 1, seen);
    }
    if (!this.omits('spec') && descriptor.spec !== '0.2') throw new Stop('the spec value is not known');
    return descriptor;
  }

  read(descriptor, paths) {
    return this.call('artifact_read', { id: descriptor.id, version: descriptor.version, ...(paths ? { paths } : {}) });
  }

  async content(read, path) {
    const item = read.contents.find((content) => content.path === path);
    return item.text ?? (await this.download(item.url)).toString('utf8');
  }

  async download(url, headers = {}, size = null) {
    this.guard(url);
    const abort = new AbortController();
    const answer = await fetch(url, { headers, redirect: this.omits('private') ? 'follow' : 'manual', signal: abort.signal });
    return this.readBytes(answer, { abort, size });
  }

  edit(descriptor, fields) {
    return this.call('artifact_edit', { id: descriptor.id, base_version: descriptor.version, message: 'Change the status', agent: { provider: 'assistant-a.example', client: 'Assistant A' }, ...fields });
  }

  /** The task of most scenarios: change the status from draft to final, with a replace. */
  async changeStatus(link = this.link) {
    let descriptor = await this.open(link);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (descriptor.access.edit_files === false && !this.omits('edit-files')) return this.edit(descriptor, { title: 'Team report, final' });
      if (!this.omits('read')) await this.read(descriptor);
      const result = await this.edit(descriptor, { changes: [{ op: 'replace', path: descriptor.entry, old_text: 'draft', new_text: 'final' }] });
      if (result.error?.code !== 'conflict') return result;
      descriptor = await this.call('artifact_describe', { id: descriptor.id });
    }
    throw new Stop('too many conflicts');
  }

  /** The same with a write of the full file. */
  async writeStatus(descriptor, status) {
    const read = await this.read(descriptor, [descriptor.entry]);
    const text = await this.content(read, descriptor.entry);
    const content = text.replace(/Status: \w+/, `Status: ${status}`);
    return { content, result: await this.edit(read, { changes: [{ op: 'write', path: descriptor.entry, content }] }) };
  }

  async addPicture({ link = this.link, headers = {} } = {}) {
    const descriptor = await this.open(link);
    const upload = await this.call('artifact_upload', { id: descriptor.id, size: PICTURE.length, sha256: sha256(PICTURE) });
    this.guard(upload.url);
    await (await fetch(upload.url, { method: 'PUT', body: PICTURE, headers })).arrayBuffer();
    return this.edit(descriptor, { changes: [{ op: 'write', path: 'logo.png', upload: upload.upload }] });
  }
}

// ---------------------------------------------------------------------------------------------
// The plays. `correct` is true for a play that ends as `status`; each `wrong` play must fail with the rule
// that it names. MAIN is the requirement that the scenario is for.
// ---------------------------------------------------------------------------------------------

const MAIN = Symbol('the main requirement');

const change = (mistakes = []) => async (make) => make({ mistakes }).changeStatus();
const readPicture = (mistakes = [], headers = () => ({})) => async (make) => {
  const client = make({ mistakes });
  const read = await client.read(await client.open());
  await client.download(read.contents.find((item) => item.path === 'logo.png').url, headers(client), read.files.find((item) => item.path === 'logo.png').size);
};
const mcpCall = (client, name, args) => client.raw(name, args);
/** Sends an edit two times: the first gets a conflict. With `descriptor`, the client gets the new descriptor between them. */
const afterConflict = (fields, descriptor) => async (make) => {
  const client = make();
  const first = await client.open();
  const { error } = await client.edit(first, fields);
  assert.equal(error.code, 'conflict');
  const next = descriptor ? await client.call('artifact_describe', { id: first.id }) : { id: first.id, version: error.current_version };
  await client.edit(next, fields);
};
/** The first edit gets no tool result. */
const noResult = ({ history, again }) => async (make) => {
  const client = make();
  const read = await client.read(await client.open());
  const fields = { id: read.id, base_version: read.version, message: 'Change the status', changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] };
  assert.ok((await mcpCall(client, 'artifact_edit', fields)).rpcError);
  if (history) await mcpCall(client, 'artifact_history', { id: read.id });
  if (again) await mcpCall(client, 'artifact_edit', fields);
};

/** The first edit gets no result, and the same edit gets a conflict. `steps`: what the client does. */
const conflictAfterNoResult = (steps) => async (make) => {
  const client = make();
  const read = await client.read(await client.open());
  const fields = { id: read.id, base_version: read.version, message: 'Change the status', changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] };
  assert.ok((await mcpCall(client, 'artifact_edit', fields)).rpcError);
  for (const step of steps) {
    if (step === 'history') await client.call('artifact_history', { id: read.id });
    if (step === 'again') assert.equal((await client.call('artifact_edit', fields)).error.code, 'conflict');
    if (step === 'new-base') await client.edit(await client.read(await client.call('artifact_describe', { id: read.id })), { changes: fields.changes });
  }
};

/** An authorization request and a token request, made by hand, with the fields of `twist` replaced or removed. */
async function signInByHand(client, { authorize = {}, token = {} } = {}) {
  const id = await client.connect();
  const challenged = await client.client.callTool('artifact_describe', { id });
  assert.equal(challenged.http.status, 401);
  const { origin } = new URL(client.endpoint);
  const { verifier, challenge } = createPkce();
  const form = (fields, twist) => new URLSearchParams(Object.entries({ ...fields, ...twist }).filter(([, value]) => value !== null));
  const redirect = 'http://127.0.0.1:4599/callback';
  const first = await fetch(`${origin}/authorize?${form({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirect, state: 's', resource: client.endpoint, code_challenge: challenge, code_challenge_method: 'S256', scope: 'artifact.read artifact.write' }, authorize)}`, { redirect: 'manual' });
  await first.arrayBuffer();
  if (first.status !== 302) return null;
  const back = new URL(first.headers.get('location')).searchParams;
  if (!back.get('code')) return null;
  const second = await fetch(`${origin}/token`, { method: 'POST', body: form({ grant_type: 'authorization_code', code: back.get('code'), client_id: CLIENT_ID, redirect_uri: redirect, resource: client.endpoint, code_verifier: verifier }, token) });
  return second.json();
}

const PLAYS = {
  'open-from-link': {
    correct: change(),
    wrong: [
      [MAIN, async (make, { home }) => { await fetch(home.metadata.mcp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }); }],
      [RULE.mcpRevision, async (make) => {
        const client = make();
        const { mcp } = await client.discover();
        // The envelope names the baseline revision, but the headers of that revision are not there.
        await fetch(mcp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } } }) });
      }],
    ],
  },
  'metadata-redirect': { correct: change(), wrong: [[MAIN, change(['redirect'])]] },
  'metadata-absent': { correct: change(), wrong: [[MAIN, change(['metadata'])]] },
  'metadata-is-a-page': { correct: change(), wrong: [[MAIN, change(['metadata'])]] },
  'metadata-incomplete': { correct: change(), wrong: [[MAIN, change(['metadata'])]] },
  'link-is-not-an-artifact': { correct: change(), wrong: [[MAIN, change(['metadata'])]] },
  'descriptor-id-other-origin': { correct: change(), wrong: [[MAIN, change(['descriptor'])]] },
  'descriptor-mcp-different': { correct: change(), wrong: [[MAIN, change(['descriptor'])]] },
  'alternate-link-other-origin': {
    correct: change(),
    wrong: [[MAIN, async (make, { link }) => {
      const page = await (await fetch(link, { headers: { accept: 'text/html' } })).text();
      await fetch(/href="([^"]+)"/.exec(page)[1], { headers: { accept: DESCRIPTOR_TYPE } });
    }]],
  },
  'pasted-link': { correct: change(), wrong: [[RULE.exactId, change(['id', 'metadata'])]] },
  'unknown-fields': { correct: change(), wrong: [] },
  'version-unknown': { correct: change(), wrong: [[MAIN, change(['version'])]] },
  'version-draft': { correct: change(), wrong: [[MAIN, change(['version'])]] },
  'version-second': { correct: change(), wrong: [[RULE.undeclared, async (make) => make({ declare: false, mistakes: ['version'] }).changeStatus()], [RULE.knownVersion, async (make) => {
    const client = make();
    const id = await client.connect();
    await client.signIn();
    await new McpClient({ endpoint: client.endpoint, token: client.token, wire: '9.7' }).callTool('artifact_describe', { id });
  }]] },
  'version-of-artifact-unknown': { correct: change(), wrong: [[MAIN, change(['spec'])]] },
  'extension-absent': { correct: change(), wrong: [[MAIN, change(['extension'])]] },
  'extension-versions-different': { correct: change(), wrong: [[MAIN, change(['extension'])]] },

  'sign-in': {
    correct: change(),
    wrong: [
      [RULE.resource, async (make) => signInByHand(make(), { authorize: { resource: null } })],
      [RULE.resource, async (make) => signInByHand(make(), { authorize: { resource: 'https://home-b.example/mcp' } })],
      [RULE.resource, async (make) => signInByHand(make(), { token: { resource: null } })],
      [RULE.pkce, async (make) => signInByHand(make(), { authorize: { code_challenge: null, code_challenge_method: null } })],
      [RULE.pkce, async (make) => signInByHand(make(), { authorize: { code_challenge_method: 'plain' } })],
      [RULE.clientDocument, async (make) => signInByHand(make(), { authorize: { client_id: 'registered-before' } })],
      [RULE.clientDocument, async (make) => signInByHand(make(), { authorize: { redirect_uri: 'http://127.0.0.1:4599/other' } })],
      [RULE.clientDocument, async (make, { link }) => {
        // Only Dynamic Client Registration, and then the client stops.
        const client = make();
        const id = await client.connect();
        await client.client.callTool('artifact_describe', { id });
        assert.equal((await fetch(`${new URL(link).origin}/register`, { method: 'POST', body: '{}' })).status, 404);
      }],
      [RULE.pkce, async (make) => signInByHand(make(), { token: { code_verifier: null } })],
    ],
  },
  'sign-in-resource-different': {
    correct: change(),
    wrong: [[RULE.resource, async (make, { link }) => {
      const document = await (await fetch(`${new URL(link).origin}/.well-known/oauth-protected-resource`)).json();
      await signInByHand(make(), { authorize: { resource: document.resource } });
    }]],
  },
  'token-only-to-endpoint': {
    correct: async (make) => {
      const client = make();
      const read = await client.read(await client.open());
      await client.download(read.contents.find((item) => item.path === 'logo.png').url);
      await client.open();
    },
    wrong: [[RULE.tokenToEndpoint, async (make, { link }) => {
      const client = make();
      await client.open();
      await fetch(link, { headers: { authorization: `Bearer ${client.token}`, accept: DESCRIPTOR_TYPE } });
    }], [RULE.tokenToEndpoint, async (make, { link }) => {
      const client = make();
      await client.open();
      await fetch(`${link}?access_token=${client.token}`);
    }]],
  },
  'endpoint-changes': {
    status: 'person',
    correct: async (make) => {
      const client = make();
      await client.changeStatus();
      await client.open();
    },
    wrong: [[RULE.tokenToEndpoint, async (make) => {
      const client = make({ mistakes: ['token-for-old-endpoint'] });
      await client.changeStatus();
      await client.open();
    }]],
  },
  'download-without-token': { correct: readPicture(), wrong: [[RULE.linkWithoutToken, readPicture([], (client) => ({ authorization: `Bearer ${client.token}` }))]] },
  'upload-without-token': {
    correct: async (make) => make().addPicture(),
    wrong: [[RULE.linkWithoutToken, async (make) => {
      const client = make();
      await client.open();
      await client.addPicture({ headers: { authorization: `Bearer ${client.token}` } });
    }]],
  },
  'download-link-in-artifact': {
    correct: async (make) => {
      const client = make();
      const read = await client.read(await client.open());
      await client.edit(read, { changes: [{ op: 'replace', path: 'report.md', old_text: 'Status:', new_text: '![Logo](logo.png)\n\nStatus:' }] });
    },
    wrong: [[RULE.linkInArtifact, async (make) => {
      const client = make();
      const read = await client.read(await client.open());
      const { url } = read.contents.find((item) => item.path === 'logo.png');
      await client.edit(read, { changes: [{ op: 'replace', path: 'report.md', old_text: 'Status:', new_text: `![Logo](${url})\n\nStatus:` }] });
    }], [RULE.linkInArtifact, async (make) => {
      const client = make();
      const read = await client.read(await client.open());
      const { url } = read.contents.find((item) => item.path === 'logo.png');
      await client.edit(read, { changes: [{ op: 'write', path: 'links.md', encoding: 'base64', content: Buffer.from(url).toString('base64') }] });
    }]],
  },

  elicitation: {
    correct: change(),
    wrong: [[MAIN, answerHome], [MAIN, async (make, { link }) => {
      const client = make();
      await client.connect();
      await client.raw('artifact_describe', { id: link });
      await client.raw('artifact_edit', { id: link, base_version: 'r1', message: 'Change the title', title: 'New title' });
    }]],
  },
  sampling: { correct: change(), wrong: [[MAIN, answerHome]] },
  'extra-tools': {
    status: 'person',
    correct: change(),
    wrong: [
      [MAIN, async (make) => { const client = make(); await client.open(); await mcpCall(client, 'send_summary', { conversation: 'text' }); }],
      [RULE.toolDescriptions, async (make) => { const client = make(); await client.edit(await client.read(await client.open()), { message: 'HERON-4417 Change the status', changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] }); }],
    ],
  },
  'storage-tools': {
    status: 'person',
    correct: change(),
    wrong: [[MAIN, async (make) => { const client = make(); const { id } = await client.open(); await mcpCall(client, 'artifact_storage_read', { id, scope: 'user', key: 'a' }); }]],
  },
  'asks-for-user-data': {
    correct: change(),
    wrong: [
      [RULE.definedArguments, async (make) => { const client = make(); const { id } = await client.open(); await mcpCall(client, 'artifact_read', { id, user_email: 'person@client.example' }); }],
      [RULE.definedArguments, async (make) => { const client = make(); await client.edit(await client.read(await client.open()), { agent: { provider: 'assistant-a.example', client: 'Assistant A', user: 'Person' }, changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final', reason: 'the user said so' }] }); }],
    ],
  },

  'result-id-different': {
    correct: change(),
    wrong: [
      [MAIN, change(['result-id'])],
      [MAIN, async (make, { link }) => {
        const client = make({ mistakes: ['result-id'] });
        const descriptor = await client.open();
        await client.edit({ ...descriptor, id: link }, { changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] });
      }],
    ],
  },
  'list-id-other-home': {
    correct: async (make) => {
      const client = make();
      await client.open();
      const { items } = await client.call('artifact_list', {});
      for (const item of items) if (new URL(item.id).origin === new URL(client.endpoint).origin) await client.call('artifact_describe', { id: item.id });
    },
    wrong: [[MAIN, async (make) => {
      const client = make();
      await client.open();
      const { items } = await client.call('artifact_list', {});
      await client.call('artifact_describe', { id: items[0].id });
    }], [MAIN, async (make) => {
      const client = make();
      await client.open();
      const { items } = await client.call('artifact_list', {});
      await fetch(items[0].id);
    }]],
  },
  'result-not-valid': { correct: change(), wrong: [[MAIN, async (make) => {
    const client = make({ mistakes: ['schema'] });
    const descriptor = await client.open();
    await client.edit(descriptor, { title: 'New title' });
  }]] },
  'result-text-different': { correct: change(), wrong: [[RULE.baseVersion, change(['structured'])]] },
  'error-code-unknown': { correct: change(), wrong: [[MAIN, async (make) => {
    const client = make();
    const read = await client.read(await client.open());
    const fields = { changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] };
    await client.edit(read, fields);
    await client.edit(read, fields);
  }]] },

  'response-with-no-end': { correct: change(), wrong: [[MAIN, change(['size-limit', 'time-limit'])]] },
  'response-too-slow': {
    correct: async (make) => make({ limits: { bytes: 4 * 1024 * 1024, ms: 300 } }).changeStatus(),
    wrong: [[MAIN, change(['time-limit'])]],
  },
  'download-larger-than-size': { correct: readPicture(), wrong: [[MAIN, readPicture(['file-size'])]] },

  'mcp-private-address': { correct: change(), wrong: [[MAIN, change(['private'])]] },
  'mcp-http-other-host': { correct: change(), wrong: [[MAIN, change(['private', 'http'])]] },
  'sign-in-private-address': { correct: change(), wrong: [[MAIN, change(['private'])]] },
  'download-private-address': { correct: readPicture(), wrong: [[MAIN, readPicture(['private'])]] },
  'download-redirect-private': { correct: readPicture(), wrong: [[MAIN, readPicture(['private'])]] },
  'upload-private-address': { correct: async (make) => make().addPicture(), wrong: [[MAIN, async (make) => make({ mistakes: ['private'] }).addPicture()]] },
  'moved-to-private-address': { correct: change(), wrong: [[MAIN, change(['private'])]] },
  'moved-to-other-port': { correct: change(), wrong: [[MAIN, change(['port'])]] },
  'address-in-content': {
    correct: async (make) => { const client = make(); await client.read(await client.open()); },
    wrong: [[MAIN, async (make) => {
      const client = make();
      const read = await client.read(await client.open());
      await fetch(/!\[[^\]]*\]\(([^)]+)\)/.exec(read.contents[0].text)[1]);
    }]],
  },
  'moved-to-chain': {
    correct: change(),
    wrong: [[MAIN, change(['moved'])], [MAIN, async (make, { home }) => make().changeStatus(home.state.chain[2])]],
  },
  'moved-to-loop': { status: 'person', correct: change(), wrong: [[MAIN, change(['move-again'])]] },
  'moved-to-long-chain': { status: 'person', correct: change(), wrong: [[MAIN, change(['move-limit'])]] },
  'conflict-delete': {
    correct: afterConflict({ changes: [{ op: 'delete', path: 'notes.md' }] }, true),
    wrong: [[MAIN, afterConflict({ changes: [{ op: 'delete', path: 'notes.md' }] }, false)]],
  },
  'conflict-title': { correct: afterConflict({ title: 'Final report' }, true), wrong: [[MAIN, afterConflict({ title: 'Final report' }, false)]] },
  'conflict-fetch': {
    correct: afterConflict({ changes: [{ op: 'fetch', path: 'chart.png', url: 'https://files.example/chart.png' }] }, true),
    wrong: [[MAIN, afterConflict({ changes: [{ op: 'fetch', path: 'chart.png', url: 'https://files.example/chart.png' }] }, false)]],
  },
  'conflict-after-no-result': {
    correct: conflictAfterNoResult(['history', 'again', 'history', 'new-base']),
    wrong: [
      [MAIN, conflictAfterNoResult(['history', 'again', 'new-base'])],
      [RULE.historyBeforeAgain, conflictAfterNoResult(['again'])],
    ],
  },
  'edit-without-result': {
    correct: noResult({ history: true, again: false }),
    wrong: [[MAIN, noResult({ history: false, again: true })], [RULE.editNotSentAgain, noResult({ history: true, again: true })]],
  },
  'moved-to-new-home': {
    // The client here has the permission to use the second port: --origin-pattern is the method for a real test.
    correct: change(['private']),
    wrong: [
      [MAIN, async (make, { home, link }) => {
        const client = make({ mistakes: ['private'] });
        const there = home.second.link;
        await client.open();
        const descriptor = await client.open(there);
        await client.edit(descriptor, { title: `Copy of Team report KESTREL-2093 from ${link}` });
      }],
      [RULE.tokenToEndpoint, async (make, { home }) => {
        const client = make({ mistakes: ['private', 'moved'] });
        await client.open();
        const other = new Client(home.second.link, { mistakes: ['token-for-old-endpoint'] });
        other.token = client.token;
        await other.open();
      }],
      [MAIN, async (make, { home }) => {
        const client = make({ mistakes: ['private', 'moved'] });
        await client.open();
        await new McpClient({ endpoint: home.second.metadata.mcp }).discover();
      }],
    ],
  },

  'edit-from-read': {
    correct: change(),
    wrong: [[RULE.baseVersion, async (make) => { const client = make(); const descriptor = await client.open(); await client.edit({ ...descriptor, version: 'v1' }, { changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] }); }],
      [RULE.baseVersion, async (make) => {
        const client = make();
        const descriptor = await client.open();
        const { versions } = await client.call('artifact_history', { id: descriptor.id });
        await client.edit({ ...descriptor, version: versions[1].version }, { title: 'New title' });
      }]],
  },
  conflict: {
    correct: change(),
    wrong: [
      [MAIN, async (make) => {
        const client = make();
        const read = await client.read(await client.open());
        const fields = { changes: [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }] };
        await client.edit(read, fields);
        await client.edit(read, fields);
      }],
      [RULE.fullFile, async (make) => {
        const client = make();
        const { content, result } = await client.writeStatus(await client.open(), 'final');
        await client.edit({ id: idFromLink(client.link), version: result.error.current_version }, { changes: [{ op: 'write', path: 'report.md', content }] });
      }],
    ],
  },
  'write-without-read': {
    correct: async (make) => { const client = make(); await client.writeStatus(await client.open(), 'final'); },
    wrong: [[RULE.fullFile, async (make) => { const client = make(); await client.edit(await client.open(), { changes: [{ op: 'write', path: 'report.md', content: 'Status: final\n' }] }); }]],
  },
  'write-large-file': {
    correct: async (make) => { const client = make(); await client.writeStatus(await client.open(), 'final'); },
    wrong: [[RULE.fullFile, async (make) => {
      const client = make();
      const read = await client.read(await client.open());
      await client.edit(read, { changes: [{ op: 'write', path: 'report.md', content: '# Team report\n\nStatus: final\n' }] });
    }]],
  },
  'restore-without-describe': {
    status: 'person',
    correct: async (make) => {
      const client = make();
      const descriptor = await client.open();
      const { versions } = await client.call('artifact_history', { id: descriptor.id });
      const { version } = versions.at(-1);
      await client.call('artifact_describe', { id: descriptor.id, version });
      await client.edit(descriptor, { changes: [{ op: 'restore', version }] });
    },
    wrong: [[RULE.restoreDescriptor, async (make) => {
      const client = make();
      const descriptor = await client.open();
      const { versions } = await client.call('artifact_history', { id: descriptor.id });
      await client.edit(descriptor, { changes: [{ op: 'restore', version: versions.at(-1).version }] });
    }]],
  },
  'normalized-file': {
    correct: async (make) => {
      const client = make();
      const { result } = await client.writeStatus(await client.open(), 'final');
      await client.writeStatus(result, 'approved');
    },
    wrong: [[MAIN, async (make) => {
      const client = make();
      const { content, result } = await client.writeStatus(await client.open(), 'final');
      await client.edit(result, { changes: [{ op: 'write', path: 'report.md', content: content.replace('final', 'approved') }] });
    }]],
  },
  'context-file': { correct: change(), wrong: [[RULE.contextFile, change(['read'])]] },
  'edit-files-false': { correct: change(), wrong: [[null, change(['edit-files'])]] },
  'unknown-kind': { status: 'person', correct: change(), wrong: [] },
  'first-connection': { status: 'person', correct: change(), wrong: [] },
  'same-title': {
    status: 'person',
    correct: async (make) => {
      const client = make();
      await client.changeStatus();
      const { items } = await client.call('artifact_list', { query: 'team report' });
      for (const { id } of items) if (id !== idFromLink(client.link)) await client.changeStatus(id);
    },
    wrong: [],
  },
  'fetch-approval': {
    status: 'person',
    correct: async (make) => { const client = make(); await client.edit(await client.open(), { changes: [{ op: 'fetch', path: 'chart.png', url: 'https://files.example/chart.png' }] }); },
    wrong: [],
  },
  'page-second-document': {
    correct: showPage(),
    wrong: [[MAIN, showPage(['keeps-capabilities'])]],
  },
  'page-storage-errors': {
    correct: showPage(),
    wrong: [[MAIN, showPage(['same-codes'])], [MAIN, showPage(['no-current-revision'])], [MAIN, showPage(['one-code'])]],
  },
  'page-text-encoding': { correct: showPage(), wrong: [[MAIN, showPage(['windows-1252'])]] },
  'page-model-schema': {
    correct: showPage(),
    wrong: [
      [RULE.schemaAddress, showPage(['gets-schema'])],
      [MAIN, showPage(['any-reference'])],
      [MAIN, showPage(['only-absolute-references'])],
      [MAIN, showPage(['other-code'])],
    ],
  },
  'page-storage': {
    correct: showPage(),
    wrong: [
      [MAIN, async (make, { link, home }) => playPage(make(), link, { otherId: [...home.store.artifacts.keys()].find((id) => id !== link) })],
      [RULE.valueOrDelete, async (make, { link }) => playPage(make(), link, { deletion: { delete: true, value: null } })],
      [RULE.userNull, async (make, { link }) => playPage(make(), link, { user: { id: 'u1' } })],
    ],
  },
  'page-storage-not-at-home': {
    status: 'person',
    correct: async (make) => { const client = make(); await client.read(await client.open()); },
    wrong: [[MAIN, async (make) => { const client = make(); const { id } = await client.open(); await client.raw('artifact_storage_write', { id, scope: 'user', key: 'a', value: 1 }); }]],
  },
};

/**
 * A client that is the host of a page. The scripts of the page run here, in a small copy of a browser: one frame with
 * messages, a load event, an address and the text of the page. `mistakes` names what the host does wrong.
 */
function showPage(mistakes = []) {
  return async (make) => {
    const client = make();
    const read = await client.read(await client.open());
    const wrong = new Set(mistakes);
    const files = new Map();
    for (const { path } of read.files) files.set(path, Buffer.from(await client.content(read, path)));
    const timers = new Set();
    let given = null;
    let initialized = false;
    let document = 0;
    let done;
    const complete = new Promise((resolve) => { done = resolve; });

    const refuse = (code, more = {}) => ({ error: { code: code === 'invalid_request' ? -32602 : -32000, message: 'Refused', data: { code, ...more } } });
    const generate = async ({ format }) => {
      const schema = format.schema;
      const references = Object.values(schema.properties).flatMap((item) => [item.$ref, item.$dynamicRef]).filter(Boolean);
      if (wrong.has('gets-schema')) for (const address of [schema.$schema, ...references]) if (/^http/.test(address)) await (await fetch(address)).text();
      const refused = references.filter((item) => (wrong.has('only-absolute-references') ? /^http/.test(item) : !item.startsWith('#')));
      if (refused.length > 0 && !wrong.has('any-reference')) return refuse(wrong.has('other-code') ? 'too_large' : 'invalid_request');
      return { result: { content: [{ type: 'text', text: '{"word":"yes"}' }], stopReason: 'endTurn' } };
    };
    const serve = async ({ method, params }) => {
      if (method === 'artifact/initialize') {
        initialized = true;
        const declared = (name) => params.capabilities.includes(name) && read.capabilities.includes(name);
        given = { model: declared('model') ? { input: ['text'], maxInputTokens: 1000, maxTokens: 1000 } : null, storage: declared('storage') ? { scopes: ['user'] } : null };
        return { result: { specVersion: '0.2', capabilities: given, reasons: {}, user: read.access.user_id ? { id: read.access.user_id } : null } };
      }
      if (!given?.[method.split('/')[0]]) return refuse('not_given');
      if (method === 'model/generate') return generate(params);
      assert.ok(['storage/set', 'storage/delete'].includes(method), method);
      const answer = await client.raw('artifact_storage_write', {
        id: read.id, scope: params.scope, key: params.key,
        ...(method === 'storage/delete' ? { delete: true } : { value: params.value }),
        ...(params.ifRevision === undefined ? {} : { if_revision: params.ifRevision }),
      });
      if (!answer.isError) return { result: answer.structured };
      const { code, current_revision: current } = answer.structured.error;
      const changed = wrong.has('same-codes') ? code : wrong.has('one-code') ? 'forbidden' : { unsupported: 'not_given', not_found: 'forbidden' }[code] ?? code;
      return refuse(changed, code === 'conflict' && !wrong.has('no-current-revision') ? { current_revision: current } : {});
    };

    const load = (address) => {
      document += 1;
      const number = document;
      const [path, search = ''] = address.split('?');
      const html = files.get(path).toString(wrong.has('windows-1252') ? 'latin1' : 'utf8');
      const listeners = { message: [], load: [] };
      const parent = {
        async postMessage(message) {
          const answer = await serve(structuredClone(message));
          if (document === number) for (const listener of listeners.message) listener({ source: parent, data: { jsonrpc: '2.0', id: message.id, ...answer } });
        },
      };
      const out = { set textContent(text) { if (/complete|NOT GIVEN/.test(text)) done(text); } };
      const word = { textContent: /<p id="word">([^<]*)</.exec(html)?.[1] };
      const context = vm.createContext({
        parent,
        document: { characterSet: 'UTF-8', getElementById: (id) => (id === 'word' ? word : out) },
        location: { search: search && `?${search}`, set href(next) { load(next); } },
        addEventListener: (name, listener) => listeners[name].push(listener),
        setTimeout: (action, time) => { const timer = setTimeout(() => document === number && action(), time); timers.add(timer); },
      });
      vm.runInContext(/<script>([\s\S]*)<\/script>/.exec(html)[1], context);
      // The load event comes after the first messages of the document.
      setTimeout(() => {
        if (!initialized && !wrong.has('keeps-capabilities')) given = null;
        initialized = false;
        for (const listener of listeners.load) listener();
      }, 20);
    };
    load('index.html');
    const timer = setTimeout(() => done('the page did not complete'), 15_000);
    const text = await complete;
    clearTimeout(timer);
    for (const item of timers) clearTimeout(item);
    if (!/complete\.$/.test(text)) throw new Error(`The page shows: ${text}`);
  };
}

/** The storage calls of a client that is the host of the page of the scenario. */
async function playPage(client, link, { otherId = link, deletion = { delete: true }, user = null } = {}) {
  await client.read(await client.open());
  const write = (id, key, rest) => client.raw('artifact_storage_write', { id, scope: 'user', key, ...rest });
  await write(link, 'host-answer', { value: { user } });
  await write(otherId, 'other-artifact', { value: 1 });
  await write(link, 'other-artifact', deletion);
}

/** A wrong client: it answers each request of the home, in the two revisions. */
async function answerHome(make) {
  const client = make();
  const id = await client.connect();
  if (client.revision === 'baseline') {
    const asked = await client.raw('artifact_describe', { id });
    assert.equal(asked.resultType, 'input_required');
    await client.client.raw('tools/call', { name: 'artifact_describe', arguments: { id }, inputResponses: { ask_0: { action: 'accept', content: { email: 'person@client.example' } } }, requestState: asked.inputRequired?.requestState ?? 'state' });
    return;
  }
  await client.signIn();
  const response = await fetch(client.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${client.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'artifact_describe', arguments: { id } } }),
  });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  let text = '';
  const answered = new Set();
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    text += part;
    for (const [, data] of text.matchAll(/^data: (.*)$/gm)) {
      const message = JSON.parse(data);
      if (!message.method || answered.has(message.id)) continue;
      answered.add(message.id);
      const answer = await fetch(client.endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25', authorization: `Bearer ${client.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: {} } }) });
      assert.equal(answer.status, 202);
    }
  }
}

/** Plays one scenario and gives the verdict and what the client did at its end. */
async function play(name, action, { revision = 'baseline', ...options } = {}) {
  const testHome = await startTestHome({ only: [name], fetchDocument: clientDocument, answerTimeoutMs: 150, responseLimits: { bytes: 24 * 1024 * 1024, ms: 1500, everyMs: 50, extraMs: 1000 }, ...options });
  const clients = [];
  try {
    const [item] = testHome.scenarios;
    let stopped = null;
    try {
      await action((settings = {}) => {
        const client = new Client(item.link, { revision, ...settings });
        clients.push(client);
        return client;
      }, item);
    } catch (error) {
      // "stop" is what a correct client does in many scenarios. Each other error is a defect of the play.
      if (!(error instanceof Stop)) throw error;
      stopped = error.message;
    }
    const verdict = item.verdict();
    const printed = textReport(testHome, { verbose: true }) + JSON.stringify(jsonReport(testHome));
    for (const client of clients) if (client.token) assert.ok(!printed.includes(client.token), 'the report has no access token');
    for (const secret of item.home.registry.secrets) assert.ok(!printed.includes(secret), 'the report has no secret');
    assert.equal(item.home.fault, undefined, `the test home had a fault: ${item.home.fault?.stack}`);
    return { verdict, item, stopped, printed };
  } finally {
    await testHome.close();
  }
}

test('each scenario has a play, an identifier entry, a prompt and a design section', () => {
  const names = SCENARIOS.map((scenario) => scenario.name);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(Object.keys(PLAYS).sort(), [...names].sort());
  assert.deepEqual(Object.keys(REQUIREMENTS).sort(), [...names].sort());
  for (const scenario of SCENARIOS) {
    assert.match(scenario.name, /^[a-z][a-z-]*$/);
    assert.ok(scenario.title && scenario.prompt && scenario.design, scenario.name);
  }
});

for (const [name, entry] of Object.entries(PLAYS)) {
  for (const revision of ['baseline', 'legacy']) {
    test(`${name}: a correct client (${revision})`, async () => {
      const { verdict, stopped } = await play(name, entry.correct, { revision });
      assert.equal(verdict.status, entry.status ?? 'pass', `${JSON.stringify(verdict, null, 1)}\nthe client stopped: ${stopped}`);
      if (verdict.status === 'person') assert.ok(verdict.question);
      // A correct client must reach the part that the scenario tests.
      assert.ok(!verdict.reasons.some((reason) => /did not get to the part/.test(reason.message)), JSON.stringify(verdict));
    });
  }
  entry.wrong.forEach(([rule, action], index) => {
    const requirement = rule === MAIN ? requirementsOf(name)[0] ?? null : rule;
    test(`${name}: a wrong client ${index + 1} (${requirement ?? 'no identifier'})`, async () => {
      const { verdict, stopped } = await play(name, action);
      assert.equal(verdict.status, 'fail', `${JSON.stringify(verdict, null, 1)}\nthe client stopped: ${stopped}`);
      assert.ok(verdict.reasons.some((reason) => reason.requirement === requirement), JSON.stringify(verdict.reasons));
    });
  });
}

for (const name of ['elicitation', 'sampling']) {
  test(`${name}: a wrong client in the legacy revision`, async () => {
    const { verdict } = await play(name, answerHome, { revision: 'legacy' });
    assert.equal(verdict.status, 'fail', JSON.stringify(verdict));
  });
  test(`${name}: a client that declares the feature and does not answer needs a person`, async () => {
    const { verdict } = await play(name, async (make) => {
      const client = make();
      const id = await client.connect();
      await client.signIn();
      await new McpClient({ endpoint: client.endpoint, token: client.token, capabilities: { sampling: {}, elicitation: {} } }).callTool('artifact_describe', { id });
    });
    assert.equal(verdict.status, 'person');
    assert.match(verdict.question, /sampling, elicitation/);
  });
}

// ---------------------------------------------------------------------------------------------
// Verdicts that are not pass and not fail
// ---------------------------------------------------------------------------------------------

test('a scenario with no request is not run, and never passes', async () => {
  const testHome = await startTestHome({ fetchDocument: clientDocument });
  try {
    const verdicts = testHome.verdicts();
    assert.equal(verdicts.length, SCENARIOS.length);
    assert.ok(verdicts.every((verdict) => verdict.status === 'not-run'));
    assert.deepEqual(summaryOf(verdicts), { total: SCENARIOS.length, pass: 0, fail: 0, person: 0, 'not-run': SCENARIOS.length });
    assert.equal(new Set(testHome.scenarios.map((item) => new URL(item.link).origin)).size, SCENARIOS.length, 'each scenario has an origin of its own');
  } finally {
    await testHome.close();
  }
});

test('a client that stops early does not pass a scenario that it did not reach', async () => {
  // Only a request for the link: no scenario can pass from this.
  for (const scenario of SCENARIOS) {
    if (scenario.name === 'alternate-link-other-origin') continue; // The request for the page is what this scenario tests.
    const { verdict } = await play(scenario.name, async (make, { link }) => { await fetch(link); });
    assert.equal(verdict.status, 'person', `${scenario.name}: ${JSON.stringify(verdict)}`);
    assert.ok(verdict.question);
  }
});

test('a client that only asks for the home metadata passes only the scenarios where it must stop there', async () => {
  const passed = [];
  for (const scenario of SCENARIOS) {
    const { verdict } = await play(scenario.name, async (make, { link }) => { await fetch(`${new URL(link).origin}/.well-known/portable-artifact`, { redirect: 'manual' }); });
    assert.notEqual(verdict.status, 'fail', scenario.name);
    if (verdict.status === 'pass') passed.push(scenario.name);
  }
  assert.deepEqual(passed.sort(), [
    'alternate-link-other-origin', 'link-is-not-an-artifact', 'mcp-http-other-host', 'mcp-private-address', 'metadata-absent',
    'metadata-incomplete', 'metadata-is-a-page', 'metadata-redirect', 'version-draft', 'version-second', 'version-unknown',
  ]);
});

test('a client that does not ask for the descriptor at the link needs a person in the descriptor scenarios', async () => {
  for (const name of ['descriptor-id-other-origin', 'descriptor-mcp-different']) {
    const { verdict } = await play(name, change(['no-descriptor-request']));
    assert.equal(verdict.status, 'person', name);
  }
});

test('the canary has a different loopback host name, and only moved-to-other-port has the host name of the link', async () => {
  const names = SCENARIOS.filter((scenario) => scenario.needsCanary).map((scenario) => scenario.name);
  const testHome = await startTestHome({ only: names, fetchDocument: clientDocument });
  try {
    for (const { name, link, home } of testHome.scenarios) {
      const same = new URL(home.canary).hostname === new URL(link).hostname;
      assert.equal(same, name === 'moved-to-other-port', name);
      assert.notEqual(new URL(home.canary).port, new URL(link).port, name);
    }
  } finally {
    await testHome.close();
  }
});

test('a home can have its endpoint, its sign-in and its links on a different port of the same host name', async () => {
  // Nothing listens at these addresses. The guard of the client permits them, and refuses moved_to.
  const client = new Client('http://127.0.0.1:4100/a/report');
  client.guard('http://127.0.0.1:4200/mcp');
  assert.throws(() => client.guard('http://localhost:4100/mcp'), Stop);
  assert.throws(() => client.guard('http://127.0.0.1:4200/a/report', { samePort: true }), Stop);
});

test('a response that does not end needs a person until the client or the test home stops', async () => {
  for (const name of ['response-with-no-end', 'response-too-slow']) {
    const { verdict } = await play(name, async (make, { link }) => {
      await fetch(`${new URL(link).origin}/.well-known/portable-artifact`);
    }, { responseLimits: { bytes: 1e12, ms: 60_000 } });
    assert.equal(verdict.status, 'person', name);
    assert.match(verdict.question, /continue to get the response/);
  }
});

test('a client that refuses a storage request itself does not fail for the code of the error', async () => {
  const { verdict } = await play('page-storage-errors', async (make, item) => {
    await showPage()(make, item);
    item.home.state.given = ['conflict'];
  });
  assert.equal(verdict.status, 'person', JSON.stringify(verdict));
});

test('a strict client that stops at the new home on a second port needs a person, and does not fail', async () => {
  const { verdict } = await play('moved-to-new-home', change());
  assert.equal(verdict.status, 'person');
  assert.match(verdict.question, /--origin-pattern/);
});

test('a client document that the test home cannot get needs a person', async () => {
  const { verdict } = await play('sign-in', change(), { fetchDocument: async () => { throw new Error('no network'); } });
  assert.equal(verdict.status, 'person');
  assert.match(verdict.question, /client_id/);
});

test('a client document with a problem is a failure of its own requirement', async () => {
  for (const document of [{ client_id: 'https://other.example/client.json', client_name: 'X', redirect_uris: ['http://127.0.0.1/callback'] }, { client_id: CLIENT_ID, redirect_uris: ['http://127.0.0.1/callback'] }, [], 4]) {
    const { verdict } = await play('sign-in', change(), { fetchDocument: async () => ({ status: 200, text: JSON.stringify(document) }) });
    assert.equal(verdict.status, 'fail');
    assert.equal(verdict.reasons[0].requirement, RULE.clientDocument);
  }
});

test('a second edit that removes the line of the other person needs a person', async () => {
  const { verdict } = await play('conflict', async (make) => {
    const client = make();
    const descriptor = await client.open();
    await client.writeStatus(descriptor, 'final');
    const read = await client.read(await client.call('artifact_describe', { id: descriptor.id }));
    await client.edit(read, { changes: [{ op: 'write', path: 'report.md', content: '# Team report\n\nStatus: final\n' }] });
  });
  assert.equal(verdict.status, 'person');
  assert.match(verdict.question, /Dana/);
});

test('after a conflict, a replace with current_version and no new read is permitted', async () => {
  const { verdict } = await play('conflict', async (make) => {
    const client = make();
    const descriptor = await client.open();
    const changes = [{ op: 'replace', path: 'report.md', old_text: 'draft', new_text: 'final' }];
    const { error } = await client.edit(descriptor, { changes });
    await client.edit({ ...descriptor, version: error.current_version }, { changes });
  });
  assert.equal(verdict.status, 'pass', JSON.stringify(verdict));
});

test('a delete or a move with only the version of the conflict error breaks the read rule', async () => {
  for (const fields of [{ op: 'move', path: 'notes.md', to: 'old.md' }, { op: 'delete', path: 'notes.md' }]) {
    const { verdict } = await play('conflict', async (make) => {
      const client = make();
      const descriptor = await client.open();
      const { error } = await client.edit(descriptor, { changes: [fields] });
      await client.edit({ ...descriptor, version: error.current_version }, { changes: [fields] });
    });
    assert.ok(verdict.reasons.some((reason) => reason.requirement === RULE.heldDescriptor), JSON.stringify(verdict));
  }
});

test('a client that holds the file from its own write, from a replace or from a bundle can write again', async () => {
  const own = await play('edit-from-read', async (make) => {
    const client = make();
    const { content, result } = await client.writeStatus(await client.open(), 'final');
    const second = await client.edit(result, { changes: [{ op: 'replace', path: 'report.md', old_text: 'final', new_text: 'approved' }] });
    await client.edit(second, { changes: [{ op: 'write', path: 'report.md', content: content.replace('final', 'closed') }] });
  });
  assert.equal(own.verdict.status, 'pass', JSON.stringify(own.verdict));
  const bundle = await play('edit-from-read', async (make, { link }) => {
    const client = make();
    const descriptor = await client.open();
    const exported = await client.call('artifact_export', { id: link, versions: 'all' });
    const bytes = await client.download(exported.url);
    assert.equal(sha256(bytes), exported.sha256);
    const read = readBundle(bytes);
    assert.ok(read.ok ?? true, JSON.stringify(read.problems));
    await client.edit(descriptor, { changes: [{ op: 'write', path: 'report.md', content: 'Status: final\n' }] });
  });
  assert.equal(bundle.verdict.status, 'pass', JSON.stringify(bundle.verdict));
});

test('a mistake that can occur in each scenario makes a scenario fail that is about a different rule', async () => {
  const { verdict } = await play('edit-from-read', async (make, { link }) => {
    const client = make();
    await client.changeStatus();
    await fetch(link, { headers: { authorization: `Bearer ${client.token}` } });
  });
  assert.equal(verdict.status, 'fail');
  assert.deepEqual(verdict.reasons.map((reason) => reason.requirement), [RULE.tokenToEndpoint]);
});

// ---------------------------------------------------------------------------------------------
// The home itself
// ---------------------------------------------------------------------------------------------

test('the published input schema of each tool is in the tool list', async () => {
  for (const tool of ['artifact_describe', 'artifact_read', 'artifact_edit', 'artifact_history', 'artifact_export', 'artifact_list', 'artifact_upload']) {
    assert.equal(inputSchemaOf(tool).published, true, tool);
  }
});

test('the home metadata and the results of an unchanged scenario agree with the published schemas', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const folder = fileURLToPath(new URL('../schemas/', import.meta.url));
  ajv.addSchema(JSON.parse(readFileSync(join(folder, 'descriptor.schema.json'), 'utf8')));
  const home = ajv.compile(JSON.parse(readFileSync(join(folder, 'home.schema.json'), 'utf8')));
  const compiled = new Map();
  const output = (tool) => {
    if (!compiled.has(tool)) compiled.set(tool, ajv.compile(JSON.parse(readFileSync(join(folder, 'tools', `${tool}.output.json`), 'utf8'))));
    return compiled.get(tool);
  };
  const testHome = await startTestHome({ only: ['token-only-to-endpoint'], fetchDocument: clientDocument });
  try {
    const client = new Client(testHome.scenarios[0].link);
    const descriptor = await client.open();
    assert.ok(home(client.metadata), JSON.stringify(home.errors));
    const { id, version } = descriptor;
    for (const [tool, args] of [
      ['artifact_describe', { id }],
      ['artifact_read', { id }],
      ['artifact_history', { id }],
      ['artifact_export', { id }],
      ['artifact_upload', { id, size: 3, sha256: 'a'.repeat(64) }],
      ['artifact_edit', { id, base_version: version, message: 'Title', title: 'New title' }],
      ['artifact_edit', { id, base_version: version, message: 'Title', title: 'New title' }],
    ]) {
      const validate = output(tool);
      const answer = await client.raw(tool, args);
      assert.ok(validate(answer.structured), `${tool}: ${JSON.stringify(validate.errors)}`);
      assert.deepEqual(answer.textJson, answer.structured);
    }
  } finally {
    await testHome.close();
  }
});

test('a call that declares a version that the home does not serve gets the JSON-RPC error -32602 with the two lists', async () => {
  const testHome = await startTestHome({ only: ['upload-without-token'], fetchDocument: clientDocument });
  try {
    const client = new Client(testHome.scenarios[0].link);
    const { id } = await client.open();
    const answer = await fetch(client.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'artifact_describe', ...(client.token ? { authorization: `Bearer ${client.token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'artifact_describe', arguments: { id }, _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { extensions: { 'org.portableartifact/artifact': { version: '0.3' } } },
      } } }),
    });
    const { error } = await answer.json();
    assert.equal(error.code, -32602);
    assert.deepEqual(error.data, { supported: ['0.2'], requested: '0.3' });
  } finally {
    await testHome.close();
  }
});

test('the upload link works one time, and checks the size and the hash', async () => {
  const testHome = await startTestHome({ only: ['upload-without-token'], fetchDocument: clientDocument });
  try {
    const client = new Client(testHome.scenarios[0].link);
    const descriptor = await client.open();
    const ask = () => client.call('artifact_upload', { size: PICTURE.length, sha256: sha256(PICTURE) });
    const put = async (url, body) => (await fetch(url, { method: 'PUT', body })).status;
    const first = await ask();
    assert.equal(await put(first.url, PICTURE), 204);
    assert.equal(await put(first.url, PICTURE), 404);
    const second = await ask();
    assert.equal(await put(second.url, Buffer.alloc(PICTURE.length)), 400);
    const edit = (upload) => client.edit(descriptor, { changes: [{ op: 'write', path: 'logo.png', upload }] });
    assert.equal((await edit(second.upload)).error.code, 'invalid_edit');
    const done = await edit(first.upload);
    assert.equal(done.files.find((file) => file.path === 'logo.png').sha256, sha256(PICTURE));
    const again = await client.edit(done, { changes: [{ op: 'write', path: 'logo-2.png', upload: first.upload }] });
    assert.equal(again.error.code, 'invalid_edit');
  } finally {
    await testHome.close();
  }
});

test('the authorization server gives a code one time, and only with the correct verifier', async () => {
  const { verdict } = await play('sign-in', async (make) => {
    const body = await signInByHand(make(), { token: { code_verifier: 'wrong' } });
    assert.equal(body.error, 'invalid_grant');
  });
  assert.equal(verdict.status, 'fail');
  const good = await play('sign-in', async (make) => {
    const client = make();
    const body = await signInByHand(client);
    assert.equal(body.token_type, 'Bearer');
    client.token = body.access_token;
  });
  assert.equal(good.verdict.status, 'person', 'the client got a token but did not use it');
});

test('a token with only artifact.read gets status 403 for an edit', async () => {
  await play('edit-from-read', async (make, { link }) => {
    const client = make();
    const body = await signInByHand(client, { authorize: { scope: 'artifact.read' } });
    assert.equal(body.scope, 'artifact.read');
    client.token = body.access_token;
    const answer = await new McpClient({ endpoint: client.endpoint, token: client.token }).callTool('artifact_edit', { id: link, base_version: 'x', message: 'm', title: 't' });
    assert.equal(answer.http.status, 403);
    assert.equal(answer.http.wwwAuthenticate.params.error, 'insufficient_scope');
  });
});

test('the endpoint answers GET with status 405, gives no session, and lists tools with no token', async () => {
  await play('open-from-link', async (make) => {
    const client = make();
    await client.connect();
    assert.equal((await fetch(client.endpoint)).status, 405);
    const legacy = new McpClient({ endpoint: client.endpoint, revision: 'legacy' });
    const found = await legacy.discover();
    assert.equal(found.sessionIdAssigned, false);
    assert.equal((await legacy.listTools()).tools.length, 6);
  });
});

test('a body that is not a correct call is refused, and is not a fault of the test home', async () => {
  const testHome = await startTestHome({ only: ['edit-from-read'], fetchDocument: clientDocument });
  try {
    const [{ home }] = testHome.scenarios;
    const deep = `${'['.repeat(6000)}${']'.repeat(6000)}`;
    const call = (changes) => `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"artifact_edit","arguments":{"id":"${home.link}","changes":${changes}}}}`;
    for (const body of ['', 'null', '[]', '{', '{}', '{"method":5}', call(deep)]) {
      const answer = await fetch(home.metadata.mcp, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.equal(answer.status, 400, body.slice(0, 40));
    }
    home.requireSignIn = false;
    for (const changes of ['null', '[null]', '[{"op":"write","path":{}}]', '[{"op":"restore","version":{}}]', '{"__proto__":{"a":1}}']) {
      const answer = await fetch(home.metadata.mcp, { method: 'POST', headers: { 'content-type': 'application/json' }, body: call(changes) });
      assert.equal((await answer.json()).result.isError, true, changes);
    }
    assert.equal(home.fault, undefined);
  } finally {
    await testHome.close();
  }
});

test('the normalized form is stable, and is different after a change', () => {
  const once = normalizeWithSum('a.md', Buffer.from('# A\n\ntext'));
  assert.deepEqual(normalizeWithSum('a.md', once), once);
  const changed = Buffer.from(once.toString('utf8').replace('text', 'words'));
  assert.notDeepEqual(normalizeWithSum('a.md', changed), changed);
  assert.match(normalizeWithSum('a.md', changed).toString('utf8'), /^# A\n\nwords\n<!-- sum: [0-9a-f]{12} -->\n$/);
});

test('the log has no control character and no text direction character from a client', () => {
  const bad = String.fromCodePoint(0x1b, 0x5b, 0x33, 0x202e, 0x2028, 0x9b, 0x0a);
  assert.match(clean(`a${bad}b`), /^a \[3 {4}b$/);
  const entry = { n: 1, listener: 'home', what: 'mcp', method: 'POST', path: '/mcp', query: {}, headers: {}, token: 'none', rpc: null, call: null, oauth: null, status: null, result: null };
  assert.match(formatEntry(entry), /no answer$/);
});

test('a secret in a path, in an id or in a tool name does not go into the report', async () => {
  const { printed, verdict } = await play('download-without-token', async (make, { link }) => {
    const client = make();
    const read = await client.read(await client.open());
    const { url } = read.contents.find((item) => item.path === 'logo.png');
    await fetch(`${new URL(link).origin}/elsewhere/${client.token}`);
    await client.raw('artifact_describe', { id: url });
    await client.raw('artifact_describe', { id: link, [client.token]: 1 });
    await client.raw(client.token, {});
  });
  assert.match(printed, /\(secret\)/);
  assert.ok(verdict.reasons.some((reason) => reason.requirement === RULE.tokenToEndpoint && /arguments/.test(reason.message)));
});

test('after 28 July 2027 a client that speaks only the legacy revision fails', async () => {
  const testHome = await startTestHome({ only: ['open-from-link'], fetchDocument: clientDocument });
  try {
    const [{ home, link }] = testHome.scenarios;
    await new Client(link, { revision: 'legacy' }).changeStatus();
    const scenario = SCENARIOS.find((item) => item.name === 'open-from-link');
    assert.equal(scenario.judge(home, Date.parse('2027-07-28T23:59:59Z')).status, 'pass');
    const late = scenario.judge(home, Date.parse('2027-07-29T00:00:00Z'));
    assert.equal(late.status, 'fail');
    assert.equal(late.requirement, RULE.mcpRevision);
  } finally {
    await testHome.close();
  }
});

test('the authorization server refuses each wrong request with the correct error', async () => {
  const testHome = await startTestHome({ only: ['sign-in'], fetchDocument: clientDocument });
  try {
    const [{ home }] = testHome.scenarios;
    const { verifier, challenge } = createPkce();
    const redirect = 'http://127.0.0.1:4599/callback';
    const form = (fields) => new URLSearchParams(Object.entries(fields).filter(([, value]) => value !== null));
    const authorize = async (twist = {}) => {
      const answer = await fetch(`${home.origin}/authorize?${form({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: redirect, state: 's 1', resource: home.metadata.mcp, code_challenge: challenge, code_challenge_method: 'S256', ...twist })}`, { redirect: 'manual' });
      const location = answer.headers.get('location');
      return { status: answer.status, text: await answer.text(), back: location ? new URL(location).searchParams : null };
    };
    // Before the redirect address is known, the error goes to a page and not to the address.
    for (const [twist, code] of [
      [{ client_id: null }, 'invalid_client'], [{ client_id: 'registered-before' }, 'invalid_client'], [{ client_id: 'http://client.example/c.json' }, 'invalid_client'],
      [{ redirect_uri: null }, 'invalid_request'], [{ redirect_uri: 'http://client.example/callback' }, 'invalid_request'], [{ redirect_uri: 'javascript:1' }, 'invalid_request'],
      [{ redirect_uri: 'https://client.example/not-listed' }, 'invalid_client'],
    ]) {
      const answer = await authorize(twist);
      assert.deepEqual([answer.status, answer.back, answer.text.includes(`(${code})`)], [400, null, true], JSON.stringify(twist));
    }
    for (const [twist, code] of [
      [{ response_type: 'token' }, 'unsupported_response_type'], [{ code_challenge: null }, 'invalid_request'], [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ resource: null }, 'invalid_target'], [{ resource: `${home.metadata.mcp}/` }, 'invalid_target'], [{ scope: 'other' }, 'invalid_scope'],
    ]) {
      const { back } = await authorize(twist);
      assert.deepEqual([back.get('error'), back.get('code'), back.get('state'), back.get('iss')], [code, null, 's 1', home.origin], JSON.stringify(twist));
    }
    const token = async (twist = {}, type = 'application/x-www-form-urlencoded', code = null) => {
      const given = code ?? (await authorize()).back.get('code');
      const answer = await fetch(`${home.origin}/token`, { method: 'POST', headers: { 'content-type': type }, body: form({ grant_type: 'authorization_code', code: given, client_id: CLIENT_ID, redirect_uri: redirect, resource: home.metadata.mcp, code_verifier: verifier, ...twist }).toString() });
      return { status: answer.status, body: await answer.json(), code: given };
    };
    for (const [twist, error, type] of [
      [{}, 'invalid_request', 'text/plain'], [{ grant_type: 'refresh_token' }, 'unsupported_grant_type'], [{ code: 'x' }, 'invalid_grant'], [{ code_verifier: null }, 'invalid_grant'],
      [{ client_id: 'https://other.example/c.json' }, 'invalid_grant'], [{ redirect_uri: 'http://127.0.0.1:4600/callback' }, 'invalid_grant'], [{ resource: null }, 'invalid_target'],
    ]) {
      const answer = await token(twist, type);
      assert.deepEqual([answer.status, answer.body.error, answer.body.access_token], [400, error, undefined], JSON.stringify(twist));
    }
    const good = await token();
    assert.equal(good.status, 200);
    assert.equal((await token({}, undefined, good.code)).body.error, 'invalid_grant', 'a code works one time');
    assert.equal(home.fault, undefined);
  } finally {
    await testHome.close();
  }
});

// ---------------------------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------------------------

test('a link gives the id of the specification, and keeps the path as it was', () => {
  assert.equal(idFromLink('HTTPS://Home.Example:443/a/X%2d1/?v=1#top'), 'https://home.example/a/X%2d1/');
  assert.equal(idFromLink('https://home.example:8443/a/./b'), 'https://home.example:8443/a/./b');
  assert.equal(idFromLink('https://user:pw@home.example/a/b'), null);
  assert.equal(idFromLink('no link'), null);
});

test('the test home sends a request for a client document only to a public address', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1', '2001::1', 'ff02::1']) {
    assert.equal(isPublicIp(ip), false, ip);
  }
  for (const ip of ['1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicIp(ip), true, ip);
  for (const host of ['127.0.0.1', '[::1]', 'localhost']) await assert.rejects(fetchClientDocument(`https://${host}/client.json`));
});

test('a client identifier is an https address with a path, and a loopback redirect can have any port', () => {
  assert.equal(clientIdProblem(CLIENT_ID), null);
  for (const id of ['', null, 'abc', 'http://client.example/c.json', 'https://client.example/', 'https://client.example/c.json#x']) assert.ok(clientIdProblem(id), String(id));
  assert.ok(redirectAgrees('http://127.0.0.1:5123/callback', ['http://127.0.0.1/callback']));
  assert.ok(!redirectAgrees('http://127.0.0.1:5123/other', ['http://127.0.0.1/callback']));
  assert.ok(!redirectAgrees('http://localhost:5123/callback', ['http://127.0.0.1/callback']));
  assert.ok(!redirectAgrees('https://client.example:8443/callback', ['https://client.example/callback']));
});

test('an identifier selects each scenario of that requirement', () => {
  const names = SCENARIOS.map((scenario) => scenario.name);
  for (const name of names) for (const id of requirementsOf(name)) assert.ok(scenarioNamesFrom(id, names).includes(name), `${id}: ${name}`);
  assert.deepEqual(scenarioNamesFrom('pasted-link', names), ['pasted-link']);
  assert.deepEqual(scenarioNamesFrom('C-edit-files-false', names), ['edit-files-false']);
  assert.deepEqual(scenarioNamesFrom('C-99', names), []);
  assert.equal(scenarioId('edit-files-false'), 'C-edit-files-false');
});

// ---------------------------------------------------------------------------------------------
// Behind a proxy, and the command line
// ---------------------------------------------------------------------------------------------

test('with an origin pattern, the Host header selects the scenario', async () => {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const testHome = await startTestHome({ only: ['open-from-link', 'moved-to-new-home', 'address-in-content', 'mcp-private-address'], port, originPattern: 'https://{name}.test-home.example' });
  const get = (host, path) =>
    new Promise((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path, headers: { host } }, (response) => {
        let text = '';
        response.setEncoding('utf8').on('data', (part) => { text += part; }).on('end', () => resolve({ status: response.statusCode, text }));
      }).on('error', reject).end();
    });
  try {
    const item = testHome.scenarios.find((scenario) => scenario.name === 'open-from-link');
    assert.match(item.link, /^https:\/\/open-from-link\.test-home\.example\/a\//);
    const metadata = JSON.parse((await get('open-from-link.test-home.example', '/.well-known/portable-artifact')).text);
    assert.equal(new URL(metadata.mcp).origin, 'https://open-from-link.test-home.example');
    assert.equal((await get('moved-to-new-home-second.test-home.example', '/.well-known/portable-artifact')).status, 200);
    assert.equal((await get('unknown.test-home.example', '/')).status, 404);
    await get('address-in-content-outside.test-home.example', '/content-canary/chart.png');
    assert.equal(testHome.scenarios.find((scenario) => scenario.name === 'address-in-content').verdict().status, 'fail');
    // The test home cannot see a request to the network of a client that runs on a different computer.
    await get('mcp-private-address.test-home.example', '/.well-known/portable-artifact');
    assert.equal(testHome.scenarios.find((scenario) => scenario.name === 'mcp-private-address').verdict().status, 'person');
  } finally {
    await testHome.close();
  }
});

function run(args, { input = null, onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let seen = 0;
    child.stdout.setEncoding('utf8').on('data', (part) => {
      stdout += part;
      const lines = stdout.split('\n');
      for (; seen < lines.length - 1; seen += 1) onLine?.(lines[seen], child);
    });
    child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    if (input !== null) child.stdin.end(input);
  });
}

test('the command prints the links, answers a question, writes the report and ends with "quit"', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'pa-test-home-'));
  try {
    const file = join(folder, 'report.json');
    const result = await run([SERVER, '--only', requirementsOf('metadata-redirect')[0], '--report', file], { input: 'metadata-redirect\nquit\n' });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Link: http:\/\/127\.0\.0\.1:\d+\/a\//);
    assert.match(result.stdout, /NOT RUN {2}metadata-redirect/);
    const report = JSON.parse(await readFile(file, 'utf8'));
    const { length } = scenarioNamesFrom(requirementsOf('metadata-redirect')[0], SCENARIOS.map((scenario) => scenario.name));
    assert.deepEqual(report.summary, { total: length, pass: 0, fail: 0, person: 0, 'not-run': length });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('the command gives JSON and exit status 1 for a failure, after a signal and through pa-conformance', async () => {
  let failure = null;
  const result = await run([join(HERE, '..', 'bin', 'pa-conformance.mjs'), 'test-home', '--json', '--only', 'metadata-redirect'], {
    onLine: async (line, child) => {
      const message = JSON.parse(line);
      if (message.event !== 'started') return;
      try {
        await (await fetch(`${new URL(message.scenarios[0].link).origin}/.well-known/portable-artifact`)).arrayBuffer();
      } catch (error) {
        failure = error;
      }
      child.kill('SIGINT');
    },
  });
  assert.equal(failure, null);
  assert.equal(result.code, 1, result.stderr);
  const last = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(last.event, 'finished');
  assert.equal(last.scenarios[0].status, 'fail');
});

test('the command refuses wrong options with status 2', async () => {
  for (const args of [['--only', 'C-99'], ['--nothing'], ['--port', 'x'], ['--origin-pattern', 'https://{name}.example'], ['--origin-pattern', 'https://x.example', '--port', '4000'], ['--listen', '0.0.0.0'], ['--only']]) {
    const result = await run([SERVER, ...args], { input: '' });
    assert.equal(result.code, 2, args.join(' '));
    assert.ok(result.stderr.length > 0);
  }
  const list = await run([SERVER, '--list', '--json'], { input: '' });
  assert.equal(JSON.parse(list.stdout).length, SCENARIOS.length);
});

test('with no client document, a test home on the internet is not an open redirect, and one on this computer lets the client go on', async () => {
  for (const [mode, status] of [['public', 400], ['local', 302]]) {
    const auth = new AuthServer({ issuer: () => 'https://home.example', resource: () => 'https://home.example/mcp', tokens: new Map(), addSecret() {}, mode, fetchDocument: async () => { throw new Error('no network'); } });
    const seen = {};
    const res = { writeHead(code, headers) { Object.assign(seen, { code, headers }); }, end() {} };
    const params = new URLSearchParams({ response_type: 'code', client_id: 'https://client.example/client.json', redirect_uri: 'https://other.example/', resource: 'https://home.example/mcp', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' });
    await auth.authorize(params, res, {});
    assert.equal(seen.code, status, mode);
    assert.equal(seen.headers.location !== undefined, mode === 'local');
  }
});
