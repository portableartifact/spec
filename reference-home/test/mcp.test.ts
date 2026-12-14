// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The MCP binding of the home (specification: "Architecture", MCP revisions and
// The MCP extension; "Operations", Results): what the endpoint answers under
// each of the two MCP revisions it serves.
//
// Most requests here are written by hand and sent with plain `fetch` (`wire`
// in the harness), because the headers and the fields on the wire are what is
// tested. The SDK client, pinned to each revision, shows that a real client
// sees the same.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ProtocolError } from '@modelcontextprotocol/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { CLIENT_CAPABILITIES, PUBLIC_URL, REVISIONS, call, startLocalHome, wire, wireCall } from '../scripts/harness.ts';
import type { LocalHome, McpRevision, WireAnswer } from '../scripts/harness.ts';
import { ANY_OBJECT_SCHEMA, APP_ONLY, TOOLS, TOOL_SCOPES, challengeScopes, declaredExtensions, listedTools, scopeOf } from '../src/mcp.ts';
import type { ToolDef } from '../src/mcp.ts';
import { ARTIFACT_EXTENSION, MCP_BASELINE, MCP_LEGACY, RUNTIME_EXTENSION, SPEC_VERSION, SPEC_VERSIONS } from '../src/version.ts';

const PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Plan</title></head><body><p>Draft</p></body></html>\n';
const NOWHERE = `${PUBLIC_URL}/a/nosuchartifact00`;
const SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

/** The request by which a client of each revision opens. */
const opening = (revision: McpRevision, capabilities: Record<string, unknown> = {}) =>
  revision === MCP_BASELINE
    ? { revision, method: 'server/discover', capabilities }
    : { revision, method: 'initialize', params: { protocolVersion: MCP_LEGACY, capabilities, clientInfo: { name: 'reference-home-wire', version: '0.1.0' } } };

/** The result of a JSON-RPC answer. Fails if the answer is an error. */
function resultOf(answer: WireAnswer): any {
  assert.equal(answer.status, 200, answer.text);
  assert.ok(answer.message?.result, `expected a result, got: ${answer.text}`);
  return answer.message.result;
}

/** The checks that hold for every answer of the endpoint, under either revision. */
function checkAnswer(answer: WireAnswer): WireAnswer {
  assert.equal(answer.headers.get('mcp-session-id'), null, 'the home assigns no session');
  return answer;
}

let home: LocalHome;
/** The same home, with public reads over MCP switched on. */
let open: LocalHome;
let planId: string;
let openPlanId: string;
const logged: string[] = [];

before(async () => {
  home = await startLocalHome({ log: line => logged.push(line), configure: raw => { raw.rate_limit_per_minute = 100_000; } });
  open = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 100_000; raw.dev_auth.anonymous_mcp_read = true; } });
  for (const at of [home, open]) {
    const made = await call(await at.connect('asha'), 'artifact_create', { title: 'Launch plan', kind: 'page', files: [{ path: 'index.html', content: PAGE }] });
    assert.equal(made.ok, true, made.text);
    if (at === home) planId = made.data.id;
    else openPlanId = made.data.id;
  }
});
after(async () => {
  await home.close();
  await open.close();
});

describe('one endpoint, two revisions, no session', () => {
  test(`revision ${MCP_BASELINE}: server/discover says what the home is`, async () => {
    const answer = checkAnswer(await wire(home, opening(MCP_BASELINE)));
    assert.equal(answer.form, 'json');
    const result = resultOf(answer);
    assert.equal(result.resultType, 'complete');
    assert.ok(result.supportedVersions.includes(MCP_BASELINE));
    assert.ok(result.capabilities.tools);
    assert.equal(result[`_meta`][SERVER_INFO].name, 'portable-artifact-reference-home');
    assert.equal(typeof result.instructions, 'string');
    // The revision has no handshake: the answer carries neither of the fields of one.
    assert.equal('protocolVersion' in result, false);
    assert.equal('serverInfo' in result, false);
  });

  test(`revision ${MCP_LEGACY}: initialize is answered with that revision, and with no session identifier`, async () => {
    const answer = checkAnswer(await wire(home, opening(MCP_LEGACY)));
    const result = resultOf(answer);
    assert.equal(result.protocolVersion, MCP_LEGACY);
    assert.equal(result.serverInfo.name, 'portable-artifact-reference-home');
    assert.ok(result.capabilities.tools);
    assert.equal('resultType' in result, false);
    // The notification that ends the handshake is accepted, and nothing is kept of it.
    const done = checkAnswer(await wire(home, { revision: MCP_LEGACY, method: 'notifications/initialized', id: null }));
    assert.equal(done.status, 202);
    assert.equal(done.text, '');
  });

  test('no request depends on an earlier one: a call is served with no handshake before it', async () => {
    for (const revision of REVISIONS) {
      const fresh = await startLocalHome();
      try {
        // The first request this home ever gets is a call of a tool.
        const list = checkAnswer(await wireCall(fresh, revision, 'asha', 'artifact_list'));
        assert.deepEqual(resultOf(list).structuredContent.items, [], revision);
      } finally {
        await fresh.close();
      }
    }
  });

  test('GET and DELETE on the endpoint get 405, with a token and without one', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      for (const authorization of [null, `Bearer ${home.tokenOf('asha')}`, 'Bearer not-a-token-of-this-home']) {
        const response = await home.fetch(home.mcpUrl, {
          method,
          headers: { Accept: 'text/event-stream', 'MCP-Protocol-Version': MCP_LEGACY, ...(authorization ? { Authorization: authorization } : {}) },
        });
        assert.equal(response.status, 405, `${method} ${authorization}`);
        assert.equal(response.headers.get('allow'), 'POST');
        assert.equal(response.headers.get('mcp-session-id'), null);
        assert.equal(response.headers.get('www-authenticate'), null);
      }
    }
  });

  test('a session identifier that a client sends is not used and not answered', async () => {
    for (const revision of REVISIONS) {
      const answer = checkAnswer(await wireCall(home, revision, 'asha', 'artifact_describe', { id: planId }, { headers: { 'Mcp-Session-Id': 'made-up-by-the-client' } }));
      assert.equal(resultOf(answer).structuredContent.id, planId, revision);
    }
  });

  test('the home serves these two revisions and tells a client that asks for another', async () => {
    // Baseline: a version the home does not serve is an error that names the ones it does.
    const future = await wire(home, {
      revision: MCP_BASELINE,
      method: 'tools/list',
      headers: { 'MCP-Protocol-Version': '2027-01-01' },
      meta: { 'io.modelcontextprotocol/protocolVersion': '2027-01-01' },
    });
    assert.equal(future.status, 400);
    assert.equal(future.message.error.code, -32022);
    assert.ok(future.message.error.data.supported.includes(MCP_BASELINE));

    // Legacy: `initialize` for an older revision is offered 2025-11-25, and a later request under the older one is refused.
    const older = await wire(home, { revision: MCP_LEGACY, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } } });
    assert.equal(resultOf(older).protocolVersion, MCP_LEGACY);
    const refused = await wire(home, { revision: MCP_LEGACY, method: 'tools/list', headers: { 'MCP-Protocol-Version': '2025-06-18' } });
    assert.equal(refused.status, 400);
  });

  test('the SDK client, pinned to each revision, connects, lists and calls', async () => {
    for (const revision of REVISIONS) {
      const client = await home.connect('asha', revision);
      assert.equal(client.getNegotiatedProtocolVersion(), revision);
      assert.equal((await client.listTools()).tools.length, TOOLS.length);
      const described = await call(client, 'artifact_describe', { id: planId });
      assert.equal(described.ok, true, described.text);
      assert.equal(described.data.id, planId);
      await client.close();
    }
  });

  test('a body that is not JSON is answered as MCP defines, not as a fault', async () => {
    for (const revision of REVISIONS) {
      const { headers } = { headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${home.tokenOf('asha')}`, ...(revision === MCP_LEGACY ? { 'MCP-Protocol-Version': MCP_LEGACY } : {}) } };
      const response = await home.fetch(home.mcpUrl, { method: 'POST', headers, body: '{"jsonrpc": "2.0", "id": 1, "method": ' });
      assert.equal(response.status, 400, revision);
      assert.equal((await response.json()).error.code, -32700);
    }
  });

  test('a large edit passes through the endpoint under both revisions', async () => {
    for (const revision of REVISIONS) {
      const version = resultOf(await wireCall(home, revision, 'asha', 'artifact_describe', { id: planId })).structuredContent.version;
      const content = `${revision} `.repeat(40_000);
      const edit = await wireCall(home, revision, 'asha', 'artifact_edit', { id: planId, base_version: version, message: `A large file under ${revision}`, changes: [{ op: 'write', path: 'data/large.txt', content }] });
      assert.equal(resultOf(edit).isError, undefined, edit.text.slice(0, 300));
      const read = resultOf(await wireCall(home, revision, 'asha', 'artifact_read', { id: planId, paths: ['data/large.txt'] }));
      assert.equal(read.structuredContent.contents[0].text, content);
    }
  });
});

describe('what a home answers with no access token', () => {
  test('server/discover, initialize and tools/list, whatever the configuration says about public reads', async () => {
    for (const at of [home, open]) {
      for (const revision of REVISIONS) {
        const hello = checkAnswer(await wire(at, opening(revision)));
        assert.ok(resultOf(hello).capabilities.extensions[ARTIFACT_EXTENSION], revision);
        const list = checkAnswer(await wire(at, { revision, method: 'tools/list' }));
        assert.equal(resultOf(list).tools.length, TOOLS.length, revision);
        assert.equal(hello.headers.get('www-authenticate'), null);
      }
    }
  });

  test('the same requests with a token that is not valid get 401: a bad token is never ignored', async () => {
    for (const revision of REVISIONS) {
      for (const request of [opening(revision), { revision, method: 'tools/list' }]) {
        const answer = await wire(home, { ...request, authorization: 'Bearer not-a-token-of-this-home' });
        assert.equal(answer.status, 401, `${revision} ${request.method}`);
        assert.match(answer.headers.get('www-authenticate') ?? '', /^Bearer error="invalid_token"/);
        assert.match(answer.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/home\.localhost\/\.well-known\/oauth-protected-resource\/mcp"/);
      }
    }
  });

  test('the 401 for a tool that writes names the two scopes, also when the token is not valid and when the request is large', async () => {
    const scopeOfAnswer = (answer: WireAnswer) => {
      assert.equal(answer.status, 401);
      return /scope="([^"]*)"/.exec(answer.headers.get('www-authenticate') ?? '')?.[1];
    };
    const large = { id: planId, changes: [{ op: 'write', path: 'a.txt', content: 'x'.repeat(100_000) }] };
    for (const revision of REVISIONS) {
      for (const user of [null, 'Bearer not-a-token-of-this-home']) {
        for (const { tool } of TOOLS) {
          const expected = scopeOf(tool.name) === 'artifact.write' ? 'artifact.read artifact.write' : 'artifact.read';
          assert.equal(scopeOfAnswer(await wireCall(home, revision, user, tool.name, { id: planId })), expected, `${tool.name} ${user}`);
        }
        assert.equal(scopeOfAnswer(await wireCall(home, revision, user, 'artifact_edit', large)), 'artifact.read artifact.write', `large, ${revision} ${user}`);
      }
    }
    // Revision 2026-07-28 names the tool in a header, so the home knows it without the body.
    assert.equal(scopeOfAnswer(await wireCall(home, MCP_BASELINE, null, 'artifact_read', { id: planId, paths: ['x'.repeat(100_000)] })), 'artifact.read');
  });

  test('a call of a tool gets 401 with WWW-Authenticate, the scope and resource_metadata, the same if the artifact is there or not', async () => {
    for (const revision of REVISIONS) {
      // This home serves no public read over MCP: a link that anyone can open is still not read here without a token.
      const there = checkAnswer(await wireCall(home, revision, null, 'artifact_read', { id: planId }));
      const notThere = await wireCall(home, revision, null, 'artifact_read', { id: NOWHERE });
      for (const answer of [there, notThere]) {
        assert.equal(answer.status, 401, revision);
        const challenge = answer.headers.get('www-authenticate') ?? '';
        assert.match(challenge, /^Bearer /);
        assert.match(challenge, /scope="artifact\.read"/);
        assert.match(challenge, /resource_metadata="https:\/\/home\.localhost\/\.well-known\/oauth-protected-resource\/mcp"/);
        assert.equal(answer.headers.get('cache-control'), 'no-store');
      }
      assert.equal(notThere.text, there.text);
      assert.equal(notThere.headers.get('www-authenticate'), there.headers.get('www-authenticate'));

      // Each other tool, and a tool the home does not have: no token, no answer.
      for (const { tool } of TOOLS) {
        const answer = await wireCall(home, revision, null, tool.name, { id: planId });
        assert.equal(answer.status, 401, tool.name);
        assert.match(answer.headers.get('www-authenticate') ?? '', new RegExp(`scope="${challengeScopes(tool.name).join(' ').replaceAll('.', '\\.')}"`), tool.name);
      }
      assert.equal((await wireCall(home, revision, null, 'no_such_tool')).status, 401);
      // A request that is none of the open ones.
      assert.equal((await wire(home, { revision, method: 'resources/list' })).status, 401);
    }
  });

  test('where the configuration permits it, a public read is served, and a refusal is still a 401 that tells nothing', async () => {
    for (const revision of REVISIONS) {
      const read = checkAnswer(await wireCall(open, revision, null, 'artifact_read', { id: openPlanId }));
      const result = resultOf(read);
      assert.equal(result.structuredContent.contents[0].text, PAGE, revision);
      assert.deepEqual(result.structuredContent.access, { role: 'viewer', export: false, edit_files: true }, 'no user_id: nobody signed in');
      assert.equal(resultOf(await wireCall(open, revision, null, 'artifact_describe', { id: openPlanId })).structuredContent.id, openPlanId);

      // not_found for an artifact that is not there, and for a version that is not there of one that is.
      const refusals = [
        await wireCall(open, revision, null, 'artifact_read', { id: NOWHERE }),
        await wireCall(open, revision, null, 'artifact_read', { id: openPlanId, version: 'v99' }),
        await wireCall(open, revision, null, 'artifact_describe', { id: NOWHERE }),
      ];
      for (const refusal of refusals) {
        assert.equal(refusal.status, 401, revision);
        assert.equal(refusal.text, refusals[0]!.text);
        assert.equal(refusal.headers.get('www-authenticate'), refusals[0]!.headers.get('www-authenticate'));
        assert.match(refusal.headers.get('www-authenticate') ?? '', /scope="artifact\.read".*resource_metadata=/);
      }
      // Only the two tools that read are open. History, export and the list need a token even here.
      for (const tool of ['artifact_history', 'artifact_export', 'artifact_list', 'artifact_edit']) {
        assert.equal((await wireCall(open, revision, null, tool, { id: openPlanId })).status, 401, tool);
      }
      // A call that is wrong in another way is answered as a result, as for a caller with a token.
      const malformed = resultOf(await wireCall(open, revision, null, 'artifact_read', { id: openPlanId, paths: 'index.html' }));
      assert.equal(malformed.isError, true);
      assert.equal(malformed.structuredContent.error.code, 'invalid_request');
    }
  });
});

describe('the extensions a home declares', () => {
  test('both, in the extensions map of its capabilities, under both revisions', async () => {
    for (const revision of REVISIONS) {
      const { extensions } = resultOf(await wire(home, opening(revision))).capabilities;
      assert.deepEqual(extensions[ARTIFACT_EXTENSION], { versions: [...SPEC_VERSIONS] }, revision);
      assert.deepEqual(extensions[RUNTIME_EXTENSION], { version: SPEC_VERSION }, revision);
      assert.deepEqual(extensions, declaredExtensions());
    }
    assert.equal(ARTIFACT_EXTENSION, 'org.portableartifact/artifact');
    assert.equal(RUNTIME_EXTENSION, 'org.portableartifact/page-runtime');
    assert.deepEqual(SPEC_VERSIONS, ['0.2']);
  });

  test('the versions are those of spec_versions in the home metadata', async () => {
    const metadata = await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json();
    assert.deepEqual(metadata.spec_versions, [...SPEC_VERSIONS]);
    for (const revision of REVISIONS) {
      assert.deepEqual(resultOf(await wire(home, opening(revision))).capabilities.extensions[ARTIFACT_EXTENSION].versions, metadata.spec_versions, revision);
    }
  });

  test('the SDK client of each revision sees them, and sends its own declaration', async () => {
    for (const revision of REVISIONS) {
      const client = await home.connect('asha', revision);
      assert.deepEqual(client.getServerCapabilities()?.extensions, declaredExtensions(), revision);
      await client.close();
    }
    assert.deepEqual(CLIENT_CAPABILITIES.extensions[ARTIFACT_EXTENSION], { version: SPEC_VERSION });
  });

  test('a client that declares nothing is served', async () => {
    for (const revision of REVISIONS) {
      // `wire` sends empty client capabilities unless a test gives some.
      assert.equal(resultOf(await wire(home, { revision, method: 'tools/list' })).tools.length, TOOLS.length);
      const described = resultOf(await wireCall(home, revision, 'asha', 'artifact_describe', { id: planId }));
      assert.equal(described.structuredContent.id, planId, revision);
    }
  });

  test('a request that states a listed version is served; a request that states another version is an error of the protocol that names the versions of the home', async () => {
    const declaring = (settings: unknown) => ({ capabilities: { extensions: { [ARTIFACT_EXTENSION]: settings } } });
    for (const settings of [{ version: SPEC_VERSION }, {}, { other: true }]) {
      const served = resultOf(await wireCall(home, MCP_BASELINE, 'asha', 'artifact_describe', { id: planId }, declaring(settings)));
      assert.equal(served.structuredContent.id, planId, JSON.stringify(settings));
      assert.equal(resultOf(await wire(home, { revision: MCP_BASELINE, method: 'tools/list', ...declaring(settings) })).tools.length, TOOLS.length);
    }
    const before = resultOf(await wireCall(home, MCP_BASELINE, 'asha', 'artifact_describe', { id: planId })).structuredContent.version;
    for (const settings of [{ version: '0.3' }, { version: '0.1.0-draft.1' }, { version: `9.${'9'.repeat(100)}` }, { version: 2 }, { version: ['0.2'] }]) {
      const calls = [
        await wireCall(home, MCP_BASELINE, 'asha', 'artifact_describe', { id: planId }, declaring(settings)),
        await wireCall(home, MCP_BASELINE, 'asha', 'artifact_edit', { id: planId, base_version: before, message: 'x', changes: [{ op: 'write', path: 'x.txt', content: 'x' }] }, declaring(settings)),
      ];
      for (const answer of calls) {
        assert.equal(answer.message.result, undefined, JSON.stringify(settings));
        assert.equal(answer.message.error.code, -32602);
        assert.match(answer.message.error.message, /It serves: 0\.2/);
        assert.deepEqual(answer.message.error.data, { supported: [...SPEC_VERSIONS], requested: settings.version }, 'the value that the client declared, unchanged');
      }
      assert.equal(resultOf(await wire(home, { revision: MCP_BASELINE, method: 'tools/list', ...declaring(settings) })).tools.length, TOOLS.length, 'the list is served whatever the version');
      // The way to learn what the home serves stays open to such a client.
      assert.deepEqual(resultOf(await wire(home, { revision: MCP_BASELINE, method: 'server/discover', ...declaring(settings) })).capabilities.extensions[ARTIFACT_EXTENSION], { versions: [...SPEC_VERSIONS] });
    }
    assert.equal(resultOf(await wireCall(home, MCP_BASELINE, 'asha', 'artifact_describe', { id: planId })).structuredContent.version, before, 'the refused edit made no version');
  });

  test(`under ${MCP_LEGACY} a call cannot state a version: initialize answers with the versions of the home, and the client decides`, async () => {
    const hello = await wire(home, opening(MCP_LEGACY, { extensions: { [ARTIFACT_EXTENSION]: { version: '0.3' } } }));
    assert.deepEqual(resultOf(hello).capabilities.extensions[ARTIFACT_EXTENSION], { versions: [...SPEC_VERSIONS] });
    // What a client puts in `_meta` all the same has no meaning under this revision.
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [ARTIFACT_EXTENSION]: { version: '0.3' } } } };
    const params = { name: 'artifact_describe', arguments: { id: planId }, _meta };
    const described = await wire(home, { revision: MCP_LEGACY, method: 'tools/call', params, authorization: `Bearer ${home.tokenOf('asha')}` });
    assert.equal(resultOf(described).structuredContent.id, planId);
  });

  test('the home asks nothing of a client: it declares only tools and its extensions', async () => {
    for (const revision of REVISIONS) {
      assert.deepEqual(Object.keys(resultOf(await wire(home, opening(revision))).capabilities).sort(), ['extensions', 'tools'], revision);
    }
  });
});

describe('the list of tools', () => {
  test('is the same under both revisions, for every caller, and each tool has an output schema', async () => {
    const lists: unknown[] = [];
    for (const revision of REVISIONS) {
      for (const user of [null, 'asha', 'vik']) {
        const result = resultOf(checkAnswer(await wire(home, { revision, method: 'tools/list', authorization: user ? `Bearer ${home.tokenOf(user)}` : null })));
        lists.push(result.tools);
        for (const tool of result.tools) {
          assert.equal(tool.outputSchema?.type, 'object', `${tool.name} under ${revision}`);
          assert.equal(tool.inputSchema.type, 'object');
          assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
        }
      }
    }
    for (const list of lists) assert.deepEqual(list, lists[0]);
    assert.deepEqual((lists[0] as { name: string }[]).map(t => t.name), TOOLS.map(t => t.tool.name), 'in the order the home defines them');
    assert.deepEqual(lists[0], JSON.parse(JSON.stringify(listedTools())));
  });

  test(`says how long it can be kept (${MCP_BASELINE}): five minutes, by any cache, as for server/discover`, async () => {
    for (const method of ['tools/list', 'server/discover']) {
      const result = resultOf(await wire(home, { revision: MCP_BASELINE, method }));
      assert.equal(result.resultType, 'complete');
      assert.equal(result.ttlMs, 300_000, method);
      assert.equal(result.cacheScope, 'public', method);
    }
    // The legacy revision has no such fields.
    const legacy = resultOf(await wire(home, { revision: MCP_LEGACY, method: 'tools/list' }));
    assert.equal('ttlMs' in legacy, false);
    assert.equal('cacheScope' in legacy, false);
  });

  test('a tool can carry an output schema of its own and a mark that it is not for a model', async () => {
    const probe: ToolDef = {
      tool: {
        name: 'test_probe',
        description: 'A tool that exists for one test.',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'] },
        _meta: APP_ONLY,
      },
      run: () => ({ pong: true }),
    };
    TOOLS.push(probe, { tool: { name: 'test_plain', inputSchema: { type: 'object' } }, run: () => ({}) });
    try {
      for (const revision of REVISIONS) {
        const tools: any[] = resultOf(await wire(home, { revision, method: 'tools/list' })).tools;
        const listed = tools.find(t => t.name === 'test_probe');
        assert.deepEqual(listed._meta, { ui: { visibility: ['app'] } }, revision);
        assert.deepEqual(listed.outputSchema, probe.tool.outputSchema, revision);
        assert.deepEqual(tools.find(t => t.name === 'test_plain').outputSchema, ANY_OBJECT_SCHEMA, 'a tool that names no schema gets the one that admits any object');
        assert.equal(tools.find(t => t.name === 'artifact_read')._meta, undefined);
        assert.deepEqual(resultOf(await wireCall(home, revision, 'asha', 'test_probe')).structuredContent, { pong: true });
      }
      // A tool with no entry in the table of scopes needs the scope to write.
      assert.equal(TOOL_SCOPES.test_probe, undefined);
      assert.equal(scopeOf('test_probe'), 'artifact.write');
    } finally {
      TOOLS.splice(-2);
    }
  });

  test('an output schema whose root is not an object is a fault of the home, found at the first list and told to nobody', async () => {
    TOOLS.push({ tool: { name: 'test_wrong', inputSchema: { type: 'object' }, outputSchema: { anyOf: [{ type: 'object' }] } as never }, run: () => ({}) });
    try {
      assert.throws(() => listedTools(), /test_wrong must have "type": "object"/);
      for (const revision of REVISIONS) {
        const answer = await wire(home, { revision, method: 'tools/list' });
        assert.equal(answer.message.error.code, -32603, revision);
        assert.equal(answer.message.error.message, 'The home could not complete the call.');
        assert.doesNotMatch(answer.text, /test_wrong|schema/);
      }
      assert.ok(logged.some(line => line.includes('tools/list FAULT') && line.includes('test_wrong')));
    } finally {
      TOOLS.pop();
    }
  });
});

describe('a call of a tool', () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false });

  /** What every result of a tool has, as a result or as a failure: structured content, one text block with the same JSON, and a shape its schema admits. */
  function checkResult(result: any, schema: object, revision: McpRevision, label: string): void {
    assert.equal(typeof result.structuredContent, 'object', label);
    assert.equal(result.content.length, 1, `${label}: one content block`);
    assert.equal(result.content[0].type, 'text');
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, `${label}: the text is the same JSON`);
    // A published schema has an `$id`, and Ajv takes each one a single time.
    const validate = ajv.getSchema((schema as { $id?: string }).$id ?? '') ?? ajv.compile(schema);
    assert.equal(validate(result.structuredContent), true, `${label}: ${ajv.errorsText(validate.errors)}`);
    if (revision === MCP_BASELINE) {
      assert.equal(result.resultType, 'complete', label);
      assert.equal(result._meta[SERVER_INFO].name, 'portable-artifact-reference-home');
    } else {
      assert.equal('resultType' in result, false, label);
    }
  }

  test('gives structured content and one text block with the same JSON, for a result and for a failure, under both revisions', async () => {
    for (const revision of REVISIONS) {
      const schemas = Object.fromEntries((resultOf(await wire(home, { revision, method: 'tools/list' })).tools as any[]).map(t => [t.name, t.outputSchema]));
      const made = resultOf(checkAnswer(await wireCall(home, revision, 'asha', 'artifact_create', { title: `Made under ${revision}`, kind: 'page', files: [{ path: 'index.html', content: PAGE }] })));
      const id = made.structuredContent.id;
      checkResult(made, schemas.artifact_create, revision, 'artifact_create');
      const calls: [string, Record<string, unknown>, 'ok' | string][] = [
        ['artifact_describe', { id }, 'ok'],
        ['artifact_read', { id }, 'ok'],
        ['artifact_edit', { id, base_version: 'v1', message: 'Finish', changes: [{ op: 'replace', path: 'index.html', old_text: 'Draft', new_text: 'Final' }] }, 'ok'],
        ['artifact_history', { id }, 'ok'],
        ['artifact_export', { id }, 'ok'],
        ['artifact_list', {}, 'ok'],
        // Failures of a tool are results too, so that a model can read them.
        ['artifact_describe', { id: NOWHERE }, 'not_found'],
        ['artifact_edit', { id, base_version: 'v1', message: 'Late', changes: [{ op: 'write', path: 'a.txt', content: 'a' }] }, 'conflict'],
        ['artifact_edit', { id, base_version: 'v2', message: 'Gone', changes: [{ op: 'replace', path: 'index.html', old_text: 'not there', new_text: 'x' }] }, 'invalid_edit'],
        ['artifact_read', { id, paths: 'index.html' }, 'invalid_request'],
        ['artifact_import', { bundle_url: 'https://elsewhere.example/bundle.zip' }, 'unsupported'],
      ];
      for (const [name, args, expected] of calls) {
        const answer = checkAnswer(await wireCall(home, revision, 'asha', name, args));
        const result = resultOf(answer);
        checkResult(result, schemas[name], revision, `${name} (${expected}) under ${revision}`);
        if (expected === 'ok') assert.equal(result.isError, undefined, answer.text.slice(0, 300));
        else {
          assert.equal(result.isError, true, `${name}: ${answer.text.slice(0, 300)}`);
          assert.equal(result.structuredContent.error.code, expected);
          assert.equal(typeof result.structuredContent.error.message, 'string');
        }
      }
      // A viewer who may not edit: forbidden, as a result.
      const forbidden = resultOf(await wireCall(home, revision, 'vik', 'artifact_edit', { id, base_version: 'v2', message: 'Try', changes: [{ op: 'write', path: 'a.txt', content: 'a' }] }));
      checkResult(forbidden, schemas.artifact_edit, revision, 'artifact_edit (forbidden)');
      assert.equal(forbidden.structuredContent.error.code, 'forbidden');
    }
  });

  test('is not checked against the output schema by the home or by the SDK on the server: a result that does not fit goes out, and a client that holds the schema refuses it', async () => {
    // This records what happens today, for whoever gives the tools their real schemas. Only this test suite stands between a wrong result and the wire.
    TOOLS.push({
      tool: { name: 'test_mismatch', inputSchema: { type: 'object' }, outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'] } },
      run: () => ({ pong: 'no' }),
    });
    try {
      for (const revision of REVISIONS) {
        const answer = await wireCall(home, revision, 'asha', 'test_mismatch');
        assert.deepEqual(resultOf(answer).structuredContent, { pong: 'no' }, `${revision}: sent as it is`);
        const client = await home.connect('asha', revision);
        // A client that never asked for the list has no schema to check against.
        assert.deepEqual((await call(client, 'test_mismatch')).data, { pong: 'no' });
        // One that has the list refuses the result, and its caller gets an error in place of it.
        await client.listTools();
        await assert.rejects(call(client, 'test_mismatch'), (error: unknown) => error instanceof ProtocolError && error.code === -32602 && /does not match the tool's output schema/.test(error.message));
        await client.close();
      }
    } finally {
      TOOLS.pop();
    }
  });

  test('of a tool the home does not list fails as MCP defines for an unknown tool, not as a result', async () => {
    for (const revision of REVISIONS) {
      for (const name of ['artifact_delete', 'no_such_tool', 'ARTIFACT_READ']) {
        const answer = checkAnswer(await wireCall(home, revision, 'asha', name, { id: planId }));
        assert.equal(answer.status, 200, revision);
        assert.equal(answer.message.result, undefined, answer.text);
        assert.equal(answer.message.error.code, -32602, name);
        assert.match(answer.message.error.message, /^Unknown tool: /);
      }
      // What a real client sees: an error of the protocol, with the code MCP gives for it.
      const client = await home.connect('asha', revision);
      await assert.rejects(call(client, 'no_such_tool'), (error: unknown) => error instanceof ProtocolError && error.code === -32602);
      await client.close();
    }
  });

  test('whose answer the MCP handler cannot write gets a JSON-RPC error, and not an empty answer', async () => {
    const inner = home.running.home;
    const real = inner.describe;
    // Node has no string above some 512 MB, and an answer holds a result two times. This result fails in the same place
    // with fewer bytes: it can be written as the text block, and not a second time as part of the message.
    inner.describe = () => {
      let times = 0;
      return { toJSON: () => { if ((times += 1) > 1) throw new RangeError('Invalid string length'); return {}; } };
    };
    try {
      for (const revision of REVISIONS) {
        const answer = await wireCall(home, revision, 'asha', 'artifact_describe', { id: planId }, { id: 'the-call' });
        assert.deepEqual(answer.message, { jsonrpc: '2.0', id: 'the-call', error: { code: -32603, message: 'The home could not complete the call.' } }, revision);
      }
    } finally {
      inner.describe = real;
    }
  });

  test('that meets a fault in the home gets a JSON-RPC error that reveals nothing, and the detail goes to the log', async () => {
    const inner = home.running.home;
    const real = inner.describe;
    inner.describe = () => {
      throw new Error('SECRET-DETAIL: could not open /private/var/data/artifacts.db for user root');
    };
    try {
      for (const revision of REVISIONS) {
        const answer = checkAnswer(await wireCall(home, revision, 'asha', 'artifact_describe', { id: planId }));
        assert.equal(answer.message.result, undefined, revision);
        assert.deepEqual(answer.message.error, { code: -32603, message: 'The home could not complete the call.' });
        assert.doesNotMatch(answer.text, /SECRET|private|artifacts\.db|root|at .*\.ts/);
        const client = await home.connect('asha', revision);
        await assert.rejects(call(client, 'artifact_describe', { id: planId }), (error: unknown) => error instanceof ProtocolError && error.code === -32603 && !/SECRET/.test(error.message));
        await client.close();
      }
    } finally {
      inner.describe = real;
    }
    assert.ok(logged.some(line => line.includes('artifact_describe FAULT') && line.includes('SECRET-DETAIL')), 'whoever runs the home can find out what happened');
    assert.equal(resultOf(await wireCall(home, MCP_BASELINE, 'asha', 'artifact_describe', { id: planId })).structuredContent.id, planId);
  });
});

describe('a rate limit', () => {
  test('is HTTP 429 with Retry-After, for a caller with a token and for one with none, under both revisions', async () => {
    for (const revision of REVISIONS) {
      const limited = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 3; } });
      try {
        // With a token, the limit is counted for the user.
        const withToken: WireAnswer[] = [];
        for (let i = 0; i < 5; i += 1) withToken.push(await wireCall(limited, revision, 'asha', 'artifact_list'));
        assert.deepEqual(withToken.map(a => a.status), [200, 200, 200, 429, 429], revision);
        // Another user is not held back by the first one.
        assert.equal((await wireCall(limited, revision, 'ben', 'artifact_list')).status, 200);
        // With no token, it is counted for the address the request came from.
        const without: WireAnswer[] = [];
        for (let i = 0; i < 5; i += 1) without.push(await wire(limited, { revision, method: 'tools/list' }));
        assert.deepEqual(without.map(a => a.status), [200, 200, 200, 429, 429], revision);
        for (const answer of [withToken[3]!, without[3]!]) {
          assert.match(answer.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
          assert.equal(answer.message.error, 'rate_limited');
          assert.equal(answer.message.jsonrpc, undefined, 'the limit is an answer of HTTP, not of JSON-RPC');
          assert.equal(answer.headers.get('mcp-session-id'), null);
        }
      } finally {
        await limited.close();
      }
    }
  });

  test('also stops a caller who tries one token after another', async () => {
    const limited = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 3; } });
    try {
      const tries: WireAnswer[] = [];
      for (let i = 0; i < 5; i += 1) tries.push(await wireCall(limited, MCP_BASELINE, `Bearer pa-example-token-guess-number-${i}`, 'artifact_list'));
      assert.deepEqual(tries.map(a => a.status), [401, 401, 401, 429, 429]);
      assert.match(tries[4]!.headers.get('retry-after') ?? '', /^[1-9][0-9]*$/);
      // A good token gets the same answer from there. With a different one, the status would tell which token is good.
      const good = await wireCall(limited, MCP_BASELINE, 'asha', 'artifact_list');
      assert.deepEqual([good.status, good.text], [429, tries[4]!.text]);
    } finally {
      await limited.close();
    }
  });

  test('a caller who tries tokens stops nobody at a different address, and a visitor of the pages stops nobody who signed in', async () => {
    const limited = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 3; raw.trusted_proxy_header = 'X-Forwarded-For'; } });
    try {
      const from = (address: string) => ({ headers: { 'X-Forwarded-For': address } });
      for (let i = 0; i < 5; i += 1) await wireCall(limited, MCP_BASELINE, `Bearer pa-example-token-guess-number-${i}`, 'artifact_list', {}, from('198.51.100.1'));
      assert.equal((await wireCall(limited, MCP_BASELINE, 'asha', 'artifact_list', {}, from('198.51.100.1'))).status, 429);
      assert.equal((await wireCall(limited, MCP_BASELINE, 'asha', 'artifact_list', {}, from('198.51.100.2'))).status, 200);
      for (let i = 0; i < 5; i += 1) await limited.fetch(`${limited.publicUrl}/`, from('198.51.100.3'));
      assert.equal((await limited.fetch(`${limited.publicUrl}/`, from('198.51.100.3'))).status, 429);
      assert.equal((await wireCall(limited, MCP_BASELINE, 'ben', 'artifact_list', {}, from('198.51.100.3'))).status, 200);
    } finally {
      await limited.close();
    }
  });
});
