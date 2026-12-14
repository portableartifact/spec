// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Self tests of lib/mcp.mjs against the fake MCP server in selftest/support. No network, no home.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { inspect } from 'node:util';
import { gzipSync } from 'node:zlib';

import {
  BASELINE_REVISION,
  EXTENSION_ID,
  LEGACY_REVISION,
  META_CLIENT_CAPABILITIES,
  META_CLIENT_INFO,
  META_PROTOCOL_VERSION,
  McpClient,
  McpTransportError,
  SseParser,
  boundedFetch,
  encodeMcpHeaderValue,
  parseJson,
  parseWwwAuthenticate,
} from '../lib/mcp.mjs';
import { startFakeMcpServer } from './support/fake-mcp-server.mjs';

const TOKEN = 'secret-token-for-self-test';

function last(server) {
  const list = server.mcpRequests();
  return list[list.length - 1];
}

describe('parseWwwAuthenticate', () => {
  test('gives null when there is no header or no challenge', () => {
    assert.equal(parseWwwAuthenticate(null), null);
    assert.equal(parseWwwAuthenticate(undefined), null);
    assert.equal(parseWwwAuthenticate(''), null);
    assert.equal(parseWwwAuthenticate(' , '), null);
  });

  test('reads the 401 example of the MCP specification, on two lines', () => {
    const parsed = parseWwwAuthenticate('Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource",\n                         scope="files:read"');
    assert.equal(parsed.scheme, 'Bearer');
    assert.deepEqual(parsed.params, {
      resource_metadata: 'https://mcp.example.com/.well-known/oauth-protected-resource',
      scope: 'files:read',
    });
  });

  test('reads a challenge with an error, a description and a scope of two words', () => {
    const parsed = parseWwwAuthenticate(
      'Bearer error="insufficient_scope", error_description="Write access is needed.", scope="artifact.read artifact.write", resource_metadata="https://home.example/.well-known/oauth-protected-resource/mcp"',
    );
    assert.equal(parsed.params.error, 'insufficient_scope');
    assert.equal(parsed.params.error_description, 'Write access is needed.');
    assert.equal(parsed.params.scope, 'artifact.read artifact.write');
    assert.equal(parsed.params.resource_metadata, 'https://home.example/.well-known/oauth-protected-resource/mcp');
  });

  test('selects the Bearer challenge when there are more schemes, and keeps each challenge', () => {
    const parsed = parseWwwAuthenticate('Basic realm="simple", Negotiate, bearer Scope = openid , REALM="a \\"quoted\\" word"');
    assert.equal(parsed.scheme, 'bearer');
    assert.deepEqual(parsed.params, { scope: 'openid', realm: 'a "quoted" word' });
    assert.deepEqual(
      parsed.challenges.map((challenge) => challenge.scheme),
      ['Basic', 'Negotiate', 'bearer'],
    );
    assert.deepEqual(parsed.challenges[0].params, { realm: 'simple' });
  });

  test('reads a token68 value and does not take it for a parameter', () => {
    const parsed = parseWwwAuthenticate('Negotiate dGVzdA==, Bearer scope="x"');
    assert.equal(parsed.challenges[0].scheme, 'Negotiate');
    assert.equal(parsed.challenges[0].token68, 'dGVzdA==');
    assert.equal(parsed.params.scope, 'x');
  });

  test('gives the first challenge when there is no Bearer one, and records a parameter that occurs two times', () => {
    const parsed = parseWwwAuthenticate('Digest realm="a", realm="b", nonce=abc');
    assert.equal(parsed.scheme, 'Digest');
    assert.deepEqual(parsed.params, { realm: 'a', nonce: 'abc' });
    assert.deepEqual(parsed.duplicates, ['realm']);
  });

  test('does not loop or throw on text that is not a challenge', () => {
    for (const text of ['=', '"', 'Bearer "', 'Bearer a=', 'a=b', '\u0000\u0001', 'Bearer ' + 'x='.repeat(50000), '__proto__ __proto__=1']) {
      assert.doesNotThrow(() => parseWwwAuthenticate(text));
    }
    assert.equal({}.polluted, undefined);
  });
});

describe('SseParser', () => {
  test('joins data lines, drops comments, and accepts LF, CRLF and CR', () => {
    const parser = new SseParser();
    const events = [
      ...parser.push(': comment\n\ndata: one\ndata: two\n\n'),
      ...parser.push('event: custom\r\ndata:three\r\n\r\n'),
      ...parser.push('data: four\r\r'),
      ...parser.end(),
    ];
    assert.deepEqual(
      events.map((event) => [event.event, event.data]),
      [
        ['message', 'one\ntwo'],
        ['custom', 'three'],
        ['message', 'four'],
      ],
    );
    assert.equal(parser.unfinished, false);
  });

  test('waits for the rest of a line that is cut', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('da'), []);
    assert.deepEqual(parser.push('ta: {"a"'), []);
    assert.deepEqual(parser.push(':1}\r'), []);
    assert.deepEqual(parser.push('\n\r'), []);
    const events = parser.push('\n');
    assert.equal(events.length, 1);
    assert.equal(events[0].data, '{"a":1}');
  });

  test('reads one long line that comes in many chunks', () => {
    const parser = new SseParser();
    const piece = 'x'.repeat(1000);
    assert.deepEqual(parser.push('data: "'), []);
    for (let i = 0; i < 200; i += 1) assert.deepEqual(parser.push(piece), []);
    assert.deepEqual(parser.push('"\r'), []);
    const events = parser.push('\n\n');
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0].data).length, 200000);
  });

  test('reports an event that the end of the stream cut', () => {
    const parser = new SseParser();
    assert.deepEqual(parser.push('data: {}\n'), []);
    assert.deepEqual(parser.end(), []);
    assert.equal(parser.unfinished, true);
  });
});

test('encodeMcpHeaderValue keeps plain names and encodes the others', () => {
  assert.equal(encodeMcpHeaderValue('artifact_read'), 'artifact_read');
  assert.equal(encodeMcpHeaderValue('Hello, 世界'), '=?base64?SGVsbG8sIOS4lueVjA==?=');
  assert.equal(encodeMcpHeaderValue(' padded'), `=?base64?${Buffer.from(' padded').toString('base64')}?=`);
  assert.match(encodeMcpHeaderValue('=?base64?abc?='), /^=\?base64\?PT9iYXNlNjQ/);
});

describe('McpClient constructor', () => {
  test('refuses an endpoint or a revision that it cannot use', () => {
    assert.throws(() => new McpClient({ endpoint: 'not an address' }), TypeError);
    assert.throws(() => new McpClient({ endpoint: 'ftp://home.example/mcp' }), TypeError);
    assert.throws(() => new McpClient({ endpoint: 'https://user:pass@home.example/mcp' }), TypeError);
    assert.throws(() => new McpClient({ endpoint: 'https://home.example/mcp', revision: '2026-07-28' }), TypeError);
  });

  test('refuses a token that cannot go in a header, and does not show it', () => {
    try {
      new McpClient({ endpoint: 'https://home.example/mcp', token: 'bad\r\ntoken-value' });
      assert.fail('expected an error');
    } catch (error) {
      assert.ok(error instanceof TypeError);
      assert.ok(!error.message.includes('token-value'));
    }
  });

  test('does not show the token in JSON or in inspect output', () => {
    const client = new McpClient({ endpoint: 'https://home.example/mcp', token: TOKEN });
    assert.equal(client.hasToken, true);
    assert.ok(!JSON.stringify(client).includes(TOKEN));
    assert.ok(!inspect(client, { depth: 5, showHidden: true }).includes(TOKEN));
    assert.equal(client.token, undefined);
  });
});

describe('baseline revision (2026-07-28)', () => {
  let server;
  before(async () => {
    server = await startFakeMcpServer({ sse: 'never', tokens: new Set([TOKEN]) });
  });
  after(async () => server.close());

  test('discover sends the headers and the _meta envelope, and reads the result', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const found = await client.discover();
    const sent = last(server);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers['content-type'], 'application/json');
    assert.equal(sent.headers.accept, 'application/json, text/event-stream');
    assert.equal(sent.headers['mcp-protocol-version'], BASELINE_REVISION);
    assert.equal(sent.headers['mcp-method'], 'server/discover');
    assert.equal(sent.headers['mcp-name'], undefined);
    assert.equal(sent.headers.authorization, undefined);
    assert.equal(sent.headers['mcp-session-id'], undefined);
    assert.equal(sent.body.jsonrpc, '2.0');
    assert.equal(sent.body.method, 'server/discover');
    assert.equal(typeof sent.body.id, 'number');
    const meta = sent.body.params._meta;
    assert.equal(meta[META_PROTOCOL_VERSION], BASELINE_REVISION);
    assert.deepEqual(meta[META_CLIENT_INFO], { name: 'portable-artifact-conformance', version: '0.2.0' });
    assert.deepEqual(meta[META_CLIENT_CAPABILITIES], { extensions: { [EXTENSION_ID]: { version: '0.2' } } });

    assert.equal(found.revision, 'baseline');
    assert.equal(found.http.status, 200);
    assert.equal(found.http.contentType, 'application/json');
    assert.equal(found.rpcError, null);
    assert.deepEqual(found.supportedVersions, [BASELINE_REVISION]);
    assert.deepEqual(found.extension, { versions: ['0.2'] });
    assert.deepEqual(found.extensions, { [EXTENSION_ID]: { versions: ['0.2'] } });
    assert.equal(found.serverInfo.name, 'fake-mcp');
    assert.equal(found.instructions, 'Fake instructions.');
    assert.equal(found.sessionIdAssigned, false);
    assert.equal(found.protocolVersion, null);
    assert.equal(client.sessionIdSeen, false);
  });

  test('declareExtension: false declares no extension; `wire` sets the version', async () => {
    await new McpClient({ endpoint: server.endpoint, declareExtension: false }).discover();
    assert.deepEqual(last(server).body.params._meta[META_CLIENT_CAPABILITIES], {});
    await new McpClient({ endpoint: server.endpoint, wire: '0.3.0-draft.1' }).discover();
    assert.deepEqual(last(server).body.params._meta[META_CLIENT_CAPABILITIES].extensions, { [EXTENSION_ID]: { version: '0.3.0-draft.1' } });
  });

  test('listTools gives the tools and the HTTP answer', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const listed = await client.listTools();
    assert.equal(listed.http.status, 200);
    assert.equal(listed.rpcError, null);
    assert.ok(listed.tools.length > 10);
    assert.ok(listed.tools.some((tool) => tool.name === 'echo'));
    assert.equal(listed.result.cacheScope, 'public');
    assert.equal(listed.pages.length, 1);
    assert.equal(last(server).headers['mcp-method'], 'tools/list');
  });

  test('listTools reads each page', async () => {
    server.config.pageSize = 4;
    try {
      const client = new McpClient({ endpoint: server.endpoint });
      const all = await client.listTools();
      assert.ok(all.pages.length > 2);
      assert.equal(all.truncated, false);
      assert.equal(new Set(all.tools.map((tool) => tool.name)).size, all.tools.length);
      assert.equal(last(server).body.params.cursor !== undefined, true);
      assert.equal(last(server).body.params._meta[META_PROTOCOL_VERSION], BASELINE_REVISION);
    } finally {
      server.config.pageSize = 0;
    }
  });

  test('callTool sends Mcp-Name and the token, and gives each part of the result', async () => {
    const client = new McpClient({ endpoint: server.endpoint, token: TOKEN });
    const called = await client.callTool('echo', { text: 'hi' });
    const sent = last(server);
    assert.equal(sent.headers['mcp-method'], 'tools/call');
    assert.equal(sent.headers['mcp-name'], 'echo');
    assert.equal(sent.headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(sent.body.params.arguments, { text: 'hi' });
    assert.equal(sent.body.params.name, 'echo');
    assert.equal(sent.body.params._meta[META_PROTOCOL_VERSION], BASELINE_REVISION);

    assert.equal(called.http.status, 200);
    assert.equal(called.http.wwwAuthenticate, null);
    assert.equal(called.http.headers.get('content-type'), 'application/json');
    assert.equal(called.rpcError, null);
    assert.equal(called.isError, false);
    assert.deepEqual(called.structured, { echo: { text: 'hi' }, authorized: true });
    assert.equal(called.text, JSON.stringify(called.structured));
    assert.deepEqual(called.textJson, called.structured);
    assert.equal(called.content.length, 1);
    assert.equal(called.resultType, 'complete');
    assert.equal(called.inputRequired, false);
    assert.equal(called.raw.jsonrpc, '2.0');
    assert.equal(called.raw.id, sent.body.id);
    assert.equal(called.problem, null);

    // What the client records of its own request has no token in it.
    assert.equal(called.request.headers.authorization, '(present)');
    assert.ok(!JSON.stringify(called.request).includes(TOKEN));
    assert.ok(!inspect(called, { depth: 8 }).includes(TOKEN));
  });

  test('callTool uses a new id for each request', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const a = await client.callTool('echo', {});
    const b = await client.callTool('echo', {});
    assert.notEqual(a.raw.id, b.raw.id);
  });

  test('callTool sends a name that is not plain ASCII in the base64 form', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const called = await client.callTool('héllo', {});
    assert.equal(last(server).headers['mcp-name'], `=?base64?${Buffer.from('héllo').toString('base64')}?=`);
    assert.equal(called.http.status, 200);
    assert.equal(called.rpcError, null);
  });

  test('a tool error is a result with isError, not a throw', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('fail', {});
    assert.equal(called.http.status, 200);
    assert.equal(called.isError, true);
    assert.equal(called.structured.error.code, 'not_found');
    assert.equal(called.textJson.error.code, 'not_found');
    assert.equal(called.rpcError, null);
  });

  test('`text` is the first text block, also when a different block comes first', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('image-first', {});
    assert.equal(called.content.length, 3);
    assert.equal(called.content[0].type, 'image');
    assert.equal(called.text, '{"ok":true}');
    assert.deepEqual(called.textJson, { ok: true });
  });

  test('text that is not JSON gives textJson undefined; structured content can be null', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('bad-text', {});
    assert.equal(called.text, 'this is not JSON');
    assert.equal(called.textJson, undefined);
    assert.equal(called.structured, null);
  });

  test('a result with no content and no structured content is shown as it is', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('no-content', {});
    assert.equal(called.content, null);
    assert.equal(called.text, null);
    assert.equal(called.structured, undefined);
    assert.equal(called.isError, false);
  });

  test('a JSON-RPC error is in rpcError', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const fault = await client.callTool('boom', {});
    assert.equal(fault.http.status, 200);
    assert.equal(fault.rpcError.code, -32603);
    assert.equal(fault.isError, false);
    assert.equal(fault.content, null);
    assert.equal(fault.structured, undefined);

    const unknown = await client.callTool('no-such-tool', {});
    assert.equal(unknown.rpcError.code, -32602);

    const gone = await client.raw('ping');
    assert.equal(gone.http.status, 404);
    assert.equal(gone.rpcError.code, -32601);
    assert.equal(gone.result, undefined);
  });

  test('an input_required result is recognized', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('ask', {});
    assert.equal(called.resultType, 'input_required');
    assert.equal(called.inputRequired, true);
    assert.equal(called.content, null);
  });

  test('401 gives the status and the parsed challenge', async () => {
    server.config.protect = true;
    try {
      const none = await new McpClient({ endpoint: server.endpoint }).callTool('echo', {});
      assert.equal(none.http.status, 401);
      assert.equal(none.http.wwwAuthenticate.scheme, 'Bearer');
      assert.equal(none.http.wwwAuthenticate.params.resource_metadata, `${server.origin}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(none.http.wwwAuthenticate.params.scope, 'artifact.read artifact.write');
      assert.equal(none.http.wwwAuthenticate.params.error, undefined);
      assert.equal(none.rpcError, null);
      assert.equal(none.raw, null);
      assert.equal(none.isError, false);
      assert.equal(none.structured, undefined);

      const wrong = await new McpClient({ endpoint: server.endpoint, token: 'a-token-the-server-does-not-know' }).callTool('echo', {});
      assert.equal(wrong.http.status, 401);
      assert.equal(wrong.http.wwwAuthenticate.params.error, 'invalid_token');

      const good = await new McpClient({ endpoint: server.endpoint, token: TOKEN }).callTool('echo', {});
      assert.equal(good.http.status, 200);
      assert.equal(good.structured.authorized, true);

      // discover and tools/list need no token.
      const open = new McpClient({ endpoint: server.endpoint });
      assert.equal((await open.discover()).http.status, 200);
      assert.equal((await open.listTools()).http.status, 200);
    } finally {
      server.config.protect = false;
    }
  });

  test('403 and 429 give the status and the headers', async () => {
    const client = new McpClient({ endpoint: server.endpoint, token: TOKEN });
    const forbidden = await client.callTool('scoped', {});
    assert.equal(forbidden.http.status, 403);
    assert.equal(forbidden.http.wwwAuthenticate.params.error, 'insufficient_scope');
    assert.equal(forbidden.http.wwwAuthenticate.params.scope, 'artifact.write');
    assert.equal(forbidden.rpcError, null);

    const limited = await client.callTool('busy', {});
    assert.equal(limited.http.status, 429);
    assert.equal(limited.http.headers.get('retry-after'), '7');
    assert.equal(limited.rpcError, null);
    assert.equal(limited.bodyKind, 'other');
  });

  test('a redirect is not followed, and the token does not go to the other address', async () => {
    const other = await startFakeMcpServer({ sse: 'never' });
    server.config.redirectTo = other.endpoint;
    try {
      const called = await new McpClient({ endpoint: server.endpoint, token: TOKEN }).callTool('echo', {});
      assert.equal(called.http.status, 307);
      assert.equal(called.http.headers.get('location'), other.endpoint);
      assert.equal(called.raw, null);
      assert.equal(other.requests.length, 0);
    } finally {
      server.config.redirectTo = null;
      await other.close();
    }
  });

  test('a body that is not what the Content-Type says gives a problem, not a throw', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const garbage = await client.callTool('garbage', {});
    assert.equal(garbage.http.status, 200);
    assert.equal(garbage.raw, null);
    assert.match(garbage.problem, /not valid JSON/);

    const plain = await client.callTool('plain', {});
    assert.equal(plain.http.contentType, 'text/plain');
    assert.equal(plain.bodyKind, 'other');
    assert.deepEqual(plain.structured, { plain: true });

    const wrongId = await client.raw('tools/call', { name: 'wrong-id', arguments: {} });
    assert.equal(wrongId.idMatches, false);
    assert.equal(wrongId.raw.id, 'not-the-id');
  });

  test('a body over the size limit gives a problem', async () => {
    const client = new McpClient({ endpoint: server.endpoint, maxBytes: 10000 });
    const called = await client.callTool('big', {});
    assert.equal(called.http.status, 200);
    assert.equal(called.raw, null);
    assert.match(called.problem, /larger than 10000 bytes/);
    const roomy = await client.callTool('big', {}, { maxBytes: 1000000 });
    assert.equal(roomy.text.length, 300000);
  });

  test('no answer in time throws McpTransportError, with no token in the message', async () => {
    const client = new McpClient({ endpoint: server.endpoint, token: TOKEN, timeoutMs: 150 });
    await assert.rejects(client.callTool('hang', {}), (error) => {
      assert.ok(error instanceof McpTransportError);
      assert.equal(error.timedOut, true);
      assert.match(error.message, /150 ms/);
      assert.ok(!inspect(error, { depth: 6 }).includes(TOKEN));
      return true;
    });
  });

  test('no connection throws McpTransportError', async () => {
    const gone = await startFakeMcpServer();
    await gone.close();
    await assert.rejects(new McpClient({ endpoint: gone.endpoint, token: TOKEN }).discover(), (error) => {
      assert.ok(error instanceof McpTransportError);
      assert.equal(error.timedOut, false);
      assert.ok(!inspect(error, { depth: 6 }).includes(TOKEN));
      return true;
    });
  });

  describe('requests that are wrong deliberately', () => {
    test('no MCP-Protocol-Version header', async () => {
      const client = new McpClient({ endpoint: server.endpoint });
      const answer = await client.send({ method: 'tools/list', headers: { 'MCP-Protocol-Version': null } });
      assert.equal(last(server).headers['mcp-protocol-version'], undefined);
      assert.equal(answer.http.status, 400);
      assert.equal(answer.rpcError.code, -32020);
    });

    test('header and envelope versions differ', async () => {
      const client = new McpClient({ endpoint: server.endpoint });
      const answer = await client.send({ method: 'tools/list', headers: { 'mcp-protocol-version': '2025-11-25' } });
      assert.equal(answer.http.status, 400);
      assert.equal(answer.rpcError.code, -32020);
    });

    test('a version that the server does not serve', async () => {
      const client = new McpClient({ endpoint: server.endpoint });
      const answer = await client.send({
        method: 'tools/list',
        headers: { 'mcp-protocol-version': '2027-01-01' },
        meta: { [META_PROTOCOL_VERSION]: '2027-01-01' },
      });
      assert.equal(answer.http.status, 400);
      assert.equal(answer.rpcError.code, -32022);
      assert.deepEqual(answer.rpcError.data.supported, [BASELINE_REVISION]);
    });

    test('a _meta key removed, and no _meta at all', async () => {
      const client = new McpClient({ endpoint: server.endpoint });
      const noCapabilities = await client.send({ method: 'tools/list', meta: { [META_CLIENT_CAPABILITIES]: null } });
      assert.equal(Object.hasOwn(last(server).body.params._meta, META_CLIENT_CAPABILITIES), false);
      assert.equal(noCapabilities.http.status, 400);
      assert.equal(noCapabilities.rpcError.code, -32602);

      const noMeta = await client.send({ method: 'tools/list', meta: false });
      assert.equal(last(server).body.params._meta, undefined);
      assert.equal(noMeta.http.status, 400);
      assert.equal(noMeta.rpcError.code, -32602);
    });

    test('Mcp-Method and Mcp-Name that disagree with the body', async () => {
      const client = new McpClient({ endpoint: server.endpoint });
      const method = await client.send({ method: 'tools/list', headers: { 'Mcp-Method': 'tools/call' } });
      assert.equal(method.rpcError.code, -32020);
      const name = await client.send({ method: 'tools/call', params: { name: 'echo', arguments: {} }, headers: { 'mcp-name': 'fail' } });
      assert.equal(name.http.status, 400);
      assert.equal(name.rpcError.code, -32020);
      const absent = await client.send({ method: 'tools/call', params: { name: 'echo', arguments: {} }, headers: { 'mcp-name': null } });
      assert.equal(last(server).headers['mcp-name'], undefined);
      assert.equal(absent.rpcError.code, -32020);
    });

    test('a body that is not JSON, and a batch', async () => {
      const client = new McpClient({ endpoint: server.endpoint });
      const text = await client.send({ method: 'tools/list', body: '{not json' });
      assert.equal(last(server).body, '{not json');
      assert.equal(text.http.status, 400);
      assert.equal(text.rpcError.code, -32700);
      assert.equal(text.idMatches, false);

      const batch = await client.send({ method: 'tools/list', json: [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }] });
      assert.ok(Array.isArray(last(server).body));
      assert.equal(batch.http.status, 400);
      assert.equal(batch.rpcError.code, -32600);
    });

    test('an id of the caller, a notification, and GET', async () => {
      const client = new McpClient({ endpoint: server.endpoint, token: TOKEN });
      const named = await client.send({ method: 'tools/list', id: 'my-id' });
      assert.equal(named.raw.id, 'my-id');
      assert.equal(named.idMatches, true);

      const note = await client.notify('notifications/cancelled', { requestId: 1 });
      assert.equal(Object.hasOwn(last(server).body, 'id'), false);
      assert.equal(note.http.status, 202);
      assert.equal(note.bodyKind, 'empty');
      assert.equal(note.problem, null);

      const got = await client.send({ httpMethod: 'GET' });
      assert.equal(last(server).method, 'GET');
      assert.equal(last(server).headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(got.http.status, 405);
      assert.equal(got.http.headers.get('allow'), 'POST');
      assert.equal(got.request.body, null);

      const withoutToken = await client.send({ method: 'tools/list', headers: { authorization: null } });
      assert.equal(last(server).headers.authorization, undefined);
      assert.equal(withoutToken.request.headers.authorization, undefined);
    });
  });
});

describe('event-stream bodies', () => {
  let server;
  before(async () => {
    server = await startFakeMcpServer({ sse: 'always' });
  });
  after(async () => server.close());

  test('baseline: each answer as an event stream', async () => {
    const client = new McpClient({ endpoint: server.endpoint });
    const found = await client.discover();
    assert.equal(found.http.contentType, 'text/event-stream');
    assert.deepEqual(found.supportedVersions, [BASELINE_REVISION]);
    const listed = await client.listTools();
    assert.ok(listed.tools.length > 10);
    const called = await client.callTool('echo', { n: 1 });
    assert.equal(called.bodyKind, 'event-stream');
    assert.deepEqual(called.structured.echo, { n: 1 });
    assert.equal(called.resultType, 'complete');
    const fault = await client.callTool('boom', {});
    assert.equal(fault.rpcError.code, -32603);
  });

  test('comments, other events, notifications and requests from the server before the result', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('progress', {});
    assert.deepEqual(called.structured, { done: true });
    assert.equal(called.problem, null);
    // The two messages before the result are kept. A request from the server is among them, so a test can see it.
    assert.deepEqual(
      called.messages.map((message) => message.method),
      ['notifications/progress', 'elicitation/create'],
    );
  });

  test('CRLF line ends and a byte order mark', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('crlf', {});
    assert.deepEqual(called.structured, { eol: 'crlf' });
  });

  test('a stream that comes in pieces, cut inside a line end and inside a character', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('split', {});
    assert.deepEqual(called.structured, { word: 'héllo' });
    assert.equal(called.problem, null);
  });

  test('a stream that ends with no response', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('nothing', {});
    assert.equal(called.http.status, 200);
    assert.equal(called.raw, null);
    assert.match(called.problem, /ended with no response for request id/);
    assert.equal(called.messages.length, 1);
  });

  test('a stream that ends inside the event', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('unfinished', {});
    assert.equal(called.raw, null);
    assert.match(called.problem, /not complete/);
  });

  test('an event whose data is not JSON', async () => {
    const called = await new McpClient({ endpoint: server.endpoint }).callTool('bad-event', {});
    assert.equal(called.raw, null);
    assert.match(called.problem, /not JSON/);
  });

  test('an error status with a JSON body is read as JSON also on a server that streams', async () => {
    const answer = await new McpClient({ endpoint: server.endpoint }).send({ method: 'tools/list', meta: false });
    assert.equal(answer.http.status, 400);
    assert.equal(answer.bodyKind, 'json');
    assert.equal(answer.rpcError.code, -32602);
  });
});

for (const sse of ['legacy', 'never']) {
  describe(`legacy revision (2025-11-25), ${sse === 'legacy' ? 'event-stream' : 'JSON'} bodies`, () => {
    let server;
    before(async () => {
      server = await startFakeMcpServer({ sse, tokens: new Set([TOKEN]) });
    });
    after(async () => server.close());

    test('the handshake is done one time, and later requests have the legacy form', async () => {
      const from = server.mcpRequests().length;
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy', token: TOKEN });
      const found = await client.discover();
      const again = await client.discover();
      const listed = await client.listTools();
      const called = await client.callTool('echo', { text: 'hi' });
      const pinged = await client.raw('ping');
      const sent = server.mcpRequests().slice(from);

      assert.deepEqual(
        sent.map((request) => request.body.method),
        ['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'ping'],
      );

      const [initialize, initialized, list, call] = sent;
      assert.equal(initialize.headers['mcp-protocol-version'], undefined);
      assert.equal(initialize.headers.accept, 'application/json, text/event-stream');
      assert.equal(initialize.headers.authorization, `Bearer ${TOKEN}`);
      assert.deepEqual(initialize.body.params, {
        protocolVersion: LEGACY_REVISION,
        capabilities: { extensions: { [EXTENSION_ID]: { version: '0.2' } } },
        clientInfo: { name: 'portable-artifact-conformance', version: '0.2.0' },
      });
      assert.equal(Object.hasOwn(initialized.body, 'id'), false);
      assert.equal(initialized.headers['mcp-protocol-version'], LEGACY_REVISION);
      for (const request of [list, call]) {
        assert.equal(request.headers['mcp-protocol-version'], LEGACY_REVISION);
        assert.equal(request.headers['mcp-method'], undefined);
        assert.equal(request.headers['mcp-name'], undefined);
        assert.equal(request.headers['mcp-session-id'], undefined);
        assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(request.body.params._meta, undefined);
      }
      assert.deepEqual(list.body.params, {});
      assert.deepEqual(call.body.params, { name: 'echo', arguments: { text: 'hi' } });

      assert.equal(found.revision, 'legacy');
      assert.equal(found.protocolVersion, LEGACY_REVISION);
      assert.equal(found.supportedVersions, null);
      assert.deepEqual(found.extension, { versions: ['0.2'] });
      assert.equal(found.serverInfo.name, 'fake-mcp');
      assert.equal(found.initialized.http.status, 202);
      assert.equal(found.sessionIdAssigned, false);
      assert.equal(found.http.contentType, sse === 'legacy' ? 'text/event-stream' : 'application/json');
      assert.equal(again.raw, found.raw);
      assert.equal(client.handshake.sessionIdAssigned, false);
      assert.equal(client.sessionId, null);
      assert.equal(client.sessionIdSeen, false);

      assert.ok(listed.tools.some((tool) => tool.name === 'echo'));
      assert.deepEqual(called.structured, { echo: { text: 'hi' }, authorized: true });
      assert.equal(called.bodyKind, sse === 'legacy' ? 'event-stream' : 'json');
      assert.equal(called.resultType, null); // the legacy revision has no resultType
      assert.equal(called.inputRequired, false);
      assert.deepEqual(pinged.result, {});
    });

    test('a call with no discover before it does the handshake first', async () => {
      const from = server.mcpRequests().length;
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy', declareExtension: false });
      const [a, b] = await Promise.all([client.callTool('echo', {}), client.callTool('echo', {})]);
      assert.equal(a.http.status, 200);
      assert.equal(b.http.status, 200);
      const methods = server.mcpRequests().slice(from).map((request) => request.body.method);
      assert.equal(methods.filter((method) => method === 'initialize').length, 1);
      assert.equal(methods.filter((method) => method === 'notifications/initialized').length, 1);
      assert.deepEqual(server.mcpRequests()[from].body.params.capabilities, {});
    });

    test('handshake: false sends the request alone', async () => {
      const from = server.mcpRequests().length;
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
      const listed = await client.raw('tools/list', {}, { handshake: false });
      assert.equal(listed.http.status, 200);
      assert.equal(server.mcpRequests().length, from + 1);
      assert.equal(client.handshake, null);
    });

    test('errors: 401, a JSON-RPC error, an unknown method, a wrong version header', async () => {
      server.config.protect = true;
      try {
        const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
        const found = await client.discover();
        assert.equal(found.http.status, 200);
        const denied = await client.callTool('echo', {});
        assert.equal(denied.http.status, 401);
        assert.ok(denied.http.wwwAuthenticate.params.resource_metadata);
      } finally {
        server.config.protect = false;
      }
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
      assert.equal((await client.callTool('boom', {})).rpcError.code, -32603);
      assert.equal((await client.callTool('fail', {})).isError, true);
      assert.equal((await client.raw('server/discover', {})).rpcError.code, -32601);
      const wrong = await client.send({ method: 'tools/list', params: {}, headers: { 'mcp-protocol-version': '1999-01-01' } });
      assert.equal(wrong.http.status, 400);
      assert.equal(wrong.idMatches, false);
      const got = await client.send({ httpMethod: 'GET' });
      assert.equal(got.http.status, 405);
    });
  });
}

describe('legacy revision: session identifiers and versions', () => {
  test('a server that assigns a session identifier is seen, and the identifier is sent back', async () => {
    const server = await startFakeMcpServer({ assignSession: 'session-1234' });
    try {
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
      const found = await client.discover();
      assert.equal(found.sessionIdAssigned, true);
      assert.equal(found.sessionId, 'session-1234');
      assert.equal(client.handshake.sessionIdAssigned, true);
      assert.equal(client.sessionId, 'session-1234');
      assert.equal(client.sessionIdSeen, true);
      await client.listTools();
      const sent = server.mcpRequests();
      assert.equal(sent[0].headers['mcp-session-id'], undefined); // initialize
      assert.equal(sent[1].headers['mcp-session-id'], 'session-1234'); // notifications/initialized
      assert.equal(sent[2].headers['mcp-session-id'], 'session-1234'); // tools/list
    } finally {
      await server.close();
    }
  });

  test('a baseline answer with a session identifier is seen, and nothing is sent back', async () => {
    const server = await startFakeMcpServer({ sse: 'never', assignSession: 'session-9', sessionOnEveryAnswer: true });
    try {
      const client = new McpClient({ endpoint: server.endpoint });
      const called = await client.callTool('echo', {});
      assert.equal(called.http.sessionId, 'session-9');
      assert.equal(client.sessionIdSeen, true);
      await client.callTool('echo', {});
      assert.equal(last(server).headers['mcp-session-id'], undefined);
    } finally {
      await server.close();
    }
  });

  test('the version that the server answers goes in the header of later requests', async () => {
    const server = await startFakeMcpServer({ legacyVersion: '2025-06-18' });
    try {
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
      const found = await client.discover();
      assert.equal(found.protocolVersion, '2025-06-18');
      await client.listTools();
      assert.equal(last(server).headers['mcp-protocol-version'], '2025-06-18');
    } finally {
      await server.close();
    }
  });

  test('a version that is not a date does not go in a header', async () => {
    const server = await startFakeMcpServer({ legacyVersion: 'x\r\nInjected: 1' });
    try {
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
      const found = await client.discover();
      assert.equal(found.protocolVersion, 'x\r\nInjected: 1');
      await client.listTools();
      assert.equal(last(server).headers['mcp-protocol-version'], LEGACY_REVISION);
      assert.equal(last(server).headers.injected, undefined);
    } finally {
      await server.close();
    }
  });

  test('a failed initialize is not followed by notifications/initialized, and is not sent again', async () => {
    const server = await startFakeMcpServer({ redirectTo: 'http://127.0.0.1:9/elsewhere' });
    try {
      const client = new McpClient({ endpoint: server.endpoint, revision: 'legacy' });
      const found = await client.discover();
      assert.equal(found.http.status, 307);
      assert.equal(found.initialized, null);
      const called = await client.callTool('echo', {});
      assert.equal(called.http.status, 307);
      assert.deepEqual(
        server.mcpRequests().map((request) => request.body.method),
        ['initialize', 'tools/call'],
      );
    } finally {
      await server.close();
    }
  });
});

describe('boundedFetch', () => {
  test('sends no credential, follows no redirect, and stops at the size limit', async () => {
    const server = await startFakeMcpServer({ resourceMetadataRedirect: 'http://127.0.0.1:9/elsewhere' });
    try {
      const answer = await boundedFetch(`${server.origin}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(answer.status, 302);
      assert.equal(answer.headers.get('location'), 'http://127.0.0.1:9/elsewhere');
      const sent = server.requests[server.requests.length - 1];
      assert.equal(sent.headers.authorization, undefined);
      assert.equal(sent.headers.cookie, undefined);

      server.config.resourceMetadataRedirect = null;
      const small = await boundedFetch(`${server.origin}/.well-known/oauth-protected-resource/mcp`, { maxBytes: 10 });
      assert.equal(small.tooLarge, true);
      assert.ok(small.bytes.length <= 10);
    } finally {
      await server.close();
    }
  });
});

describe('hostile answers', () => {
  const ENDPOINT = 'https://home.example/mcp';
  const EVENTS = { 'content-type': 'text/event-stream' };

  /** A client whose answers are these bodies, in order (the last one again and again). */
  function clientFor(bodies, { headers = { 'content-type': 'application/json' }, status = 200, ...options } = {}) {
    const list = Array.isArray(bodies) ? bodies : [bodies];
    let count = 0;
    const client = new McpClient({
      endpoint: ENDPOINT,
      ...options,
      fetch: async () => new Response(list[Math.min(count++, list.length - 1)], { status, headers }),
    });
    return { client, count: () => count };
  }

  test('a tool list with very many entries is cut, and does not throw', async () => {
    const { client } = clientFor(`{"jsonrpc":"2.0","id":1,"result":{"tools":[${'0,'.repeat(300_000)}0]}}`);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 10_000);
    assert.equal(listed.truncated, true);
  });

  test('tool pages that do not end: a cursor that comes again, 50 pages, and the size of all the pages', async () => {
    const page = (cursor, pad = '') => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 't' }], nextCursor: cursor, pad } });
    const same = clientFor(page('again'));
    assert.equal((await same.client.listTools()).truncated, true);
    assert.equal(same.count(), 2);

    const endless = clientFor(Array.from({ length: 80 }, (_, index) => page(`c${index}`)));
    const listed = await endless.client.listTools();
    assert.equal(listed.truncated, true);
    assert.equal(endless.count(), 50);

    const large = clientFor(Array.from({ length: 80 }, (_, index) => page(`c${index}`, 'x'.repeat(40_000))), { maxBytes: 100_000 });
    assert.equal((await large.client.listTools()).truncated, true);
    assert.equal(large.count(), 3);
  });

  test('a result of the wrong shape does not throw', async () => {
    for (const result of ['null', '[]', '7', '"text"', '{}', '{"tools":{},"nextCursor":5}', '{"content":[null,7,{"type":"text"}],"isError":"true"}', '{"capabilities":[],"_meta":null}']) {
      const body = `{"jsonrpc":"2.0","id":1,"result":${result}}`;
      assert.deepEqual((await clientFor(body).client.listTools()).tools, []);
      const called = await clientFor(body).client.callTool('x');
      assert.equal(called.isError, false);
      assert.equal(called.text, null);
      assert.equal((await clientFor(body).client.discover()).extension, null);
      assert.equal((await clientFor(body, { revision: 'legacy' }).client.discover()).extension, null);
    }
  });

  test('JSON with very many levels is a problem: to parse it can use all the memory', async () => {
    assert.equal(parseJson('['.repeat(1000) + ']'.repeat(1000)).length, 1);
    assert.throws(() => parseJson('['.repeat(1001) + ']'.repeat(1001)), SyntaxError);
    assert.throws(() => parseJson('{"a":'.repeat(1001) + '1' + '}'.repeat(1001)), SyntaxError);
    assert.equal(parseJson(JSON.stringify('["\\'.repeat(5000))).length, 15000); // brackets in a string are not levels
    assert.equal(parseJson(`[${'[],'.repeat(5000)}[]]`).length, 5001);

    const deep = '['.repeat(500_000) + ']'.repeat(500_000);
    const body = `{"jsonrpc":"2.0","id":1,"result":{"structuredContent":${deep}}}`;
    for (const called of [await clientFor(body).client.callTool('x'), await clientFor(`data: ${body}\n\n`, { headers: EVENTS }).client.callTool('x')]) {
      assert.equal(called.raw, null);
      assert.match(called.problem, /more than 1000 levels/);
    }
    const text = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: deep.slice(490_000, 510_000) }] } });
    assert.equal((await clientFor(text).client.callTool('x')).textJson, undefined);
  });

  test('JSON that is not valid UTF-8 is a problem, and not text with replacement characters', async () => {
    const body = Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"x":"'), Buffer.from([0xe9]), Buffer.from('"}}')]);
    const answer = await clientFor(body).client.raw('x');
    assert.equal(answer.raw, null);
    assert.match(answer.problem, /not valid UTF-8/);
  });

  test('a JSON array is not an answer to one request, but it can answer a batch', async () => {
    const body = '[{"jsonrpc":"2.0","id":1,"result":{}}]';
    const single = await clientFor(body).client.raw('x');
    assert.equal(single.raw, null);
    assert.equal(single.messages.length, 1);
    assert.match(single.problem, /JSON array/);
    const batch = await clientFor(body).client.send({ json: [{ jsonrpc: '2.0', id: 1, method: 'x' }], id: 1 });
    assert.equal(batch.idMatches, true);
    assert.equal(batch.problem, null);
  });

  test('callTool and discover show that the id of the response is wrong', async () => {
    const body = '{"jsonrpc":"2.0","id":"1","result":{}}'; // the text "1" is not the number 1
    assert.equal((await clientFor(body).client.callTool('x')).idMatches, false);
    assert.equal((await clientFor(body).client.discover()).idMatches, false);
    assert.equal((await clientFor('{"jsonrpc":"2.0","id":1,"result":{}}').client.callTool('x')).idMatches, true);
  });

  test('a line of many megabytes in small chunks takes time in proportion to its length', async () => {
    // 24 MB in chunks of 4 KB. A search or a copy of the full line for each chunk takes many seconds.
    const chunk = Buffer.alloc(4096, 0x61);
    const parts = [Buffer.from('data: {"jsonrpc":"2.0","id":1,"result":{"x":"'), ...Array(6000).fill(chunk), Buffer.from('"}}\n\n')];
    let index = 0;
    const stream = new ReadableStream({
      pull(controller) {
        if (index >= parts.length) controller.close();
        else controller.enqueue(parts[index++]);
      },
    });
    const answer = await clientFor(stream, { headers: EVENTS, timeoutMs: 4000 }).client.raw('x');
    assert.equal(answer.result.x.length, 6000 * 4096);
  });

  test('the parser gives the same events for each way to cut the text', () => {
    const text = 'event: a\r\ndata: 1\r\ndata: 2\r\n\r\n: c\rdata: 3\r\rdata: 4\n\ndata\n\nid: 7\ndata:  5\n\n';
    const whole = new SseParser();
    const expected = [...whole.push(text), ...whole.end()];
    assert.deepEqual(expected.map((event) => event.data), ['1\n2', '3', '4', '', ' 5']);
    for (const size of [1, 2, 3, 5, 7, 11]) {
      const parser = new SseParser();
      const events = [];
      for (let at = 0; at < text.length; at += size) events.push(...parser.push(text.slice(at, at + size)), ...parser.push(''));
      events.push(...parser.end());
      assert.deepEqual(events, expected, `pieces of ${size}`);
      assert.equal(parser.unfinished, false);
    }
  });

  test('the empty first event that revision 2025-11-25 permits is not data that is wrong', async () => {
    const good = await clientFor('id: 1\ndata:\n\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n', { headers: EVENTS }).client.raw('x');
    assert.deepEqual(good.result, {});
    const none = await clientFor('id: 1\ndata:\n\n', { headers: EVENTS }).client.raw('x');
    assert.match(none.problem, /ended with no response/);
  });

  test('an error with the id null in an event stream is the answer; a result with the id null is not', async () => {
    const error = await clientFor('data: {"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"m"}}\n\n', { headers: EVENTS }).client.raw('x');
    assert.equal(error.rpcError.code, -32700);
    assert.equal(error.idMatches, false);
    assert.equal(error.messages.length, 0);
    const result = await clientFor('data: {"jsonrpc":"2.0","id":null,"result":{}}\n\n', { headers: EVENTS }).client.raw('x');
    assert.equal(result.raw, null);
  });

  test('a request of the home for input is seen, also when the home then waits for the answer', async () => {
    const asks = 'data: {"jsonrpc":"2.0","id":"s1","method":"elicitation/create","params":{}}\n\n';
    const response = 'data: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n';
    assert.equal((await clientFor(asks + response, { headers: EVENTS }).client.callTool('x')).inputRequired, true);
    const ping = asks.replace('elicitation/create', 'ping');
    assert.equal((await clientFor(ping + response, { headers: EVENTS }).client.callTool('x')).inputRequired, false);

    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, EVENTS);
      res.write(asks);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new McpClient({ endpoint: `http://127.0.0.1:${server.address().port}/mcp`, timeoutMs: 200 });
      await assert.rejects(client.callTool('x'), (error) => {
        assert.ok(error instanceof McpTransportError);
        assert.equal(error.timedOut, true);
        assert.match(error.message, /the home sent the request "elicitation\/create".*page "Architecture"/);
        return true;
      });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a small compressed body that becomes very large stops at the limit; a body that does not end stops in time', async () => {
    const bomb = gzipSync(Buffer.alloc(50_000_000));
    const server = createServer((req, res) => {
      req.resume();
      if (req.url === '/bomb') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        return res.end(bomb);
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      const timer = setInterval(() => res.write(' '), 10);
      return res.on('close', () => clearInterval(timer));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const answer = await boundedFetch(`${origin}/bomb`, { maxBytes: 100_000 });
      assert.equal(answer.tooLarge, true);
      assert.ok(answer.bytes.length <= 100_000);
      await assert.rejects(boundedFetch(`${origin}/drip`, { timeoutMs: 150 }), (error) => error instanceof McpTransportError && error.timedOut);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a body of exactly the limit is read; one byte more is not', async () => {
    const at = async (maxBytes) => boundedFetch(ENDPOINT, { maxBytes, fetch: async () => new Response('x'.repeat(1000)) });
    assert.equal((await at(1000)).tooLarge, false);
    assert.equal((await at(999)).tooLarge, true);
  });

  test('an error of fetch that repeats the Authorization value does not show it', async () => {
    const client = new McpClient({
      endpoint: ENDPOINT,
      token: TOKEN,
      fetch: async (url, init) => {
        throw new TypeError(`bad\u001b[31m header ${init.headers.authorization}`);
      },
    });
    await assert.rejects(client.discover(), (error) => {
      assert.ok(!error.message.includes(TOKEN));
      assert.ok(!error.message.includes('\u001b'));
      assert.match(error.message, /\(present\)/);
      return true;
    });
  });
});
