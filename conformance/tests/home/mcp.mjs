// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Home tests: the MCP binding (page "Architecture"): the two revisions, the requests that need no token, no session,
// the extension declaration, the list of tools with the published schemas, and the form of each result.

import { isDeepStrictEqual } from 'node:util';

import { request } from '../../lib/http.mjs';
import { BASELINE_REVISION, boundedFetch, EXTENSION_ID, LEGACY_REVISION, McpClient, McpTransportError, META_PROTOCOL_VERSION } from '../../lib/mcp.mjs';
import { defineTest, stopAsSkip } from '../../lib/runner.mjs';
import { compareDeclaredSchema, toolNames, validateToolResult } from '../../lib/schemas.mjs';
import { toolFailure } from '../../lib/session.mjs';
import { isObject, madeUpId, makeSmallArtifact, readableArtifact, readAndEditCalls, show, withRetry } from './discovery.mjs';

const MANDATORY_TOOLS = ['artifact_describe', 'artifact_read', 'artifact_edit', 'artifact_history', 'artifact_export'];
// Design section 7: the tools that do not change data.
const READ_ONLY_TOOLS = ['artifact_describe', 'artifact_read', 'artifact_history', 'artifact_export', 'artifact_list', 'artifact_render', 'artifact_storage_read'];
const WRITE_TOOLS = ['artifact_edit', 'artifact_create', 'artifact_import', 'artifact_upload', 'artifact_storage_write'];
/** A home MUST serve the legacy revision until the end of 28 July 2027, in UTC (page "Architecture"). */
const LEGACY_END = Date.UTC(2027, 6, 29);

const fresh = (ctx, user, revision, options = {}) => ctx.mcp(user, revision, { fresh: true, ...options });

/** The revisions that the home must serve now, and the legacy revision after its end date when the home still serves it. */
export async function servedRevisions(ctx, now = Date.now()) {
  if (now < LEGACY_END) return ['baseline', 'legacy'];
  const answer = await fresh(ctx, 'none', 'legacy').discover();
  return toolFailure(answer) === null && answer.protocolVersion === LEGACY_REVISION ? ['baseline', 'legacy'] : ['baseline'];
}

async function needLegacy(ctx) {
  if (!(await servedRevisions(ctx)).includes('legacy')) stopAsSkip(`The home does not serve the legacy revision ${LEGACY_REVISION}. After 28 July 2027 that is permitted.`);
}

const revisionName = revision => (revision === 'baseline' ? BASELINE_REVISION : LEGACY_REVISION);

// ---------------------------------------------------------------------------------------------
// The two revisions, and the requests that need no token
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/mcp/baseline-discover',
  title: 'The home answers server/discover of the baseline revision with no access token',
  design: '2',
  async run(ctx, t) {
    const answer = await withRetry(() => fresh(ctx, 'none', 'baseline').discover());
    const failure = toolFailure(answer);
    if (!t.ok(failure === null && isObject(answer.result), `server/discover with no access token must get a result. The home gave ${failure?.summary ?? 'no result object'}.`)) return;
    t.ok(answer.supportedVersions?.includes(BASELINE_REVISION) === true, `"supportedVersions" must have ${BASELINE_REVISION}, the baseline revision. The value is ${show(answer.result.supportedVersions)}.`);
    t.ok(answer.capabilities !== null, 'The result must have the "capabilities" of the server.');
  },
});

defineTest({
  name: 'home/mcp/legacy-initialize',
  title: 'The home answers initialize of the legacy revision with no access token',
  design: '2',
  async run(ctx, t) {
    await needLegacy(ctx);
    const answer = await withRetry(() => fresh(ctx, 'none', 'legacy').discover());
    const failure = toolFailure(answer);
    if (!t.ok(failure === null && isObject(answer.result), `initialize with no access token must get a result. The home gave ${failure?.summary ?? 'no result object'}.`)) return;
    t.equal(answer.protocolVersion, LEGACY_REVISION, `The client asked for the legacy revision ${LEGACY_REVISION}. A home must serve it until 28 July 2027, thus "protocolVersion" must be that revision.`);
    t.ok(answer.capabilities !== null, 'The result must have the "capabilities" of the server.');
  },
});

defineTest({
  name: 'home/mcp/legacy-initialized',
  title: 'The home accepts the notification notifications/initialized with no access token',
  design: '2',
  async run(ctx, t) {
    await needLegacy(ctx);
    const answer = await withRetry(() => fresh(ctx, 'none', 'legacy').notify('notifications/initialized', undefined, { handshake: false }));
    t.equal(answer.http.status, 202, 'notifications/initialized with no access token must get the status 202, which MCP gives for a notification that the server accepts (page "Architecture", "Requests with no access token").');
  },
});

for (const revision of ['baseline', 'legacy']) {
  defineTest({
    name: `home/mcp/${revision}-tools-list`,
    title: `The home answers tools/list of the ${revision} revision with no access token`,
    design: '2',
    async run(ctx, t) {
      if (revision === 'legacy') await needLegacy(ctx);
      const answer = await withRetry(() => fresh(ctx, 'none', revision).listTools());
      const failure = toolFailure(answer);
      if (!t.ok(failure === null && Array.isArray(answer.result?.tools), `tools/list with no access token must get a list of tools (MCP ${revisionName(revision)}). The home gave ${failure?.summary ?? 'a result with no "tools" list'}.`)) return;
      t.ok(answer.tools.length > 0, 'The list of tools must not be empty: a home gives a minimum of five tools.');
      if (answer.truncated) t.note('The suite did not read the full list of tools: it has too many pages or tools, or a cursor came two times.');
    },
  });

  defineTest({
    name: `home/mcp/${revision}-extension`,
    title: `The home declares the extension in the result of ${revision === 'baseline' ? 'server/discover' : 'initialize'}, with the versions of its home metadata`,
    design: '2',
    async run(ctx, t) {
      if (revision === 'legacy') await needLegacy(ctx);
      const answer = await withRetry(() => fresh(ctx, 'none', revision).discover());
      if (!t.ok(answer.extension !== null, `The "extensions" of the server capabilities must have "${EXTENSION_ID}" with an object of settings. If not, a client must not use the home.`)) return;
      t.equal(answer.extension.versions, ctx.metadata.spec_versions, `"versions" of the extension ${EXTENSION_ID} must be equal to "spec_versions" of the home metadata: the same values in the same order. If not, a client must not use the home.`);
    },
  });
}

defineTest({
  name: 'home/mcp/unknown-revision',
  title: 'A request in a revision that the home does not serve gets the MCP error that names the revisions that it serves',
  design: '2',
  async run(ctx, t) {
    const unknown = '2999-01-01';
    const answer = await withRetry(() => fresh(ctx, 'none', 'baseline').raw('tools/list', {}, {
      headers: { 'mcp-protocol-version': unknown },
      meta: { [META_PROTOCOL_VERSION]: unknown },
    }));
    t.equal(answer.http.status, 400, `MCP ${BASELINE_REVISION} says that a request with the revision ${unknown}, which no server has, gets HTTP 400.`);
    t.equal(answer.rpcError?.code ?? null, -32022, 'The JSON-RPC error must have the code -32022 (unsupported protocol version). A client uses it to select a revision.');
    const supported = answer.rpcError?.data?.supported;
    t.ok(Array.isArray(supported) && supported.includes(BASELINE_REVISION), `"data.supported" of the error must have ${BASELINE_REVISION}. The value is ${show(supported)}.`);
  },
});

// ---------------------------------------------------------------------------------------------
// No session
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/mcp/no-session-id',
  title: 'The home sends no Mcp-Session-Id header',
  design: '2',
  async run(ctx, t) {
    await needLegacy(ctx);
    const users = ctx.hasUser('a') ? ['none', 'a'] : ['none'];
    for (const user of users) {
      for (const revision of ['legacy', 'baseline']) {
        const client = fresh(ctx, user, revision);
        await withRetry(() => client.discover());
        await withRetry(() => client.listTools());
        await withRetry(() => client.callTool('artifact_describe', { id: madeUpId(ctx) }));
        t.ok(!client.sessionIdSeen, `No answer to a caller ${user === 'none' ? 'with no token' : 'with a token'} must have an Mcp-Session-Id header, in the ${revision} revision. No operation of a home uses a session.`);
      }
    }
  },
});

// The status of a GET request. The body can be a stream with no end, so only the start of the answer counts.
async function statusOfGet(ctx, revision, token) {
  let head = null;
  const headers = { accept: 'text/event-stream', 'mcp-protocol-version': revisionName(revision) };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  try {
    await boundedFetch(ctx.mcpEndpoint, { headers, timeoutMs: 5000, maxBytes: 64 * 1024, onHead: answer => { head = answer; return () => true; } });
  } catch (error) {
    if (!(error instanceof McpTransportError) || head === null) throw error;
  }
  return head;
}

defineTest({
  name: 'home/mcp/get-405',
  title: 'A GET request to the MCP endpoint gets the status 405 in each revision',
  design: '2',
  async run(ctx, t) {
    for (const revision of ['baseline', 'legacy']) for (const user of ctx.hasUser('a') ? ['none', 'a'] : ['none']) {
      const answer = await withRetry(() => statusOfGet(ctx, revision, ctx.user(user).token));
      t.equal(answer.status, 405, `A GET request to the MCP endpoint with the ${revision} revision and ${user === 'none' ? 'no token' : 'a token'} must get the status 405: a home has no session, so it has no stream to give.`);
    }
  },
});

defineTest({
  name: 'home/mcp/other-methods-405',
  title: 'A PUT, a PATCH and a DELETE request to the MCP endpoint get the status 405 in each revision',
  design: '2',
  async run(ctx, t) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    for (const revision of ['baseline', 'legacy']) for (const user of ctx.hasUser('a') ? ['none', 'a'] : ['none']) {
      const { token } = ctx.user(user);
      const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': revisionName(revision), ...(token === null ? {} : { authorization: `Bearer ${token}` }) };
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        const answer = await withRetry(() => request(ctx.mcpEndpoint, { method, headers, ...(method === 'DELETE' ? {} : { body }) }));
        t.equal(answer.status, 405, `A ${method} request to the MCP endpoint with the ${revision} revision and ${user === 'none' ? 'no token' : 'a token'} must get the status 405.`);
      }
    }
  },
});

defineTest({
  name: 'home/mcp/each-call-alone',
  title: 'The home serves a request of the legacy revision with no initialize before it',
  design: '2',
  async run(ctx, t) {
    await needLegacy(ctx);
    const listed = await withRetry(() => fresh(ctx, 'none', 'legacy').raw('tools/list', {}, { handshake: false }));
    const failure = toolFailure(listed);
    t.ok(failure === null && Array.isArray(listed.result?.tools), `No operation depends on a session, so tools/list must get a list also when the client sent no initialize. The home gave ${failure?.summary ?? 'a result with no "tools" list'}.`);
    if (!ctx.hasUser('a')) return t.note('The run has no token, so the suite did not send a tool call with no initialize before it.');
    const called = await withRetry(() => fresh(ctx, 'a', 'legacy').callTool('artifact_describe', { id: madeUpId(ctx) }, { handshake: false }));
    t.equal(toolFailure(called)?.code ?? null, 'not_found', `A home must serve each tool call with only that request. artifact_describe for an id that is not there must give "not_found" also with no initialize before it. The home gave ${toolFailure(called)?.summary ?? 'a result with no error'}.`);
  },
});

defineTest({
  name: 'home/mcp/no-request-to-client',
  title: 'The home serves each tool call without a request to the client',
  design: '2',
  needs: ['user', 'artifact'],
  timeoutMs: 180_000,
  async run(ctx, t) {
    // The client says that it can give input, so a home that uses such a request does it here.
    const own = ctx.has('artifact_create');
    const artifact = own ? await makeSmallArtifact(ctx) : await readableArtifact(ctx);
    if (!own) t.note('The home has no artifact_create. The suite does not change the artifact of --artifact, so it did not call artifact_edit.');
    let version = artifact.version;
    for (const revision of await servedRevisions(ctx)) {
      const client = new McpClient({
        endpoint: ctx.mcpEndpoint,
        revision,
        token: ctx.user('a').token,
        wire: ctx.wire,
        capabilities: { elicitation: revision === 'baseline' ? { form: {} } : {}, sampling: {}, roots: {} },
        timeoutMs: 20_000,
      });
      for (const [tool, args] of readAndEditCalls(version)) {
        if (tool === 'artifact_edit') {
          if (!own) continue;
          args.changes[0].content = `Made by the conformance suite in MCP ${revisionName(revision)}.\n`;
        }
        let result;
        try {
          result = await withRetry(() => client.callTool(tool, { id: artifact.id, ...args }));
        } catch (error) {
          if (!(error instanceof McpTransportError)) throw error;
          t.fail(`${tool} (MCP ${revisionName(revision)}) got no complete answer. ${error.message}`);
          continue;
        }
        t.ok(!result.inputRequired, `${tool} (MCP ${revisionName(revision)}) must end without a request from the home to the client: no "input_required" result, and no sampling, elicitation or roots request.`);
        const failure = toolFailure(result);
        if (failure !== null && !result.inputRequired) t.note(`${tool} (MCP ${revisionName(revision)}) gave ${failure.summary}. This test looks only for a request to the client.`);
        else if (tool === 'artifact_edit' && typeof result.structured?.version === 'string') version = result.structured.version;
      }
    }
  },
});

// ---------------------------------------------------------------------------------------------
// The declaration of a client, and what the home does not know
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/mcp/client-without-extension',
  title: 'The home serves the tools to a client that does not declare the extension',
  design: '2',
  needs: ['user'],
  async run(ctx, t) {
    for (const revision of await servedRevisions(ctx)) {
      const client = fresh(ctx, 'a', revision, { declareExtension: false });
      const listed = await withRetry(() => client.listTools());
      t.ok(toolFailure(listed) === null && listed.tools.some(tool => tool?.name === 'artifact_describe'), `tools/list must give the tools of the home to a client that declares nothing (MCP ${revisionName(revision)}).`);
      const result = await withRetry(() => client.callTool('artifact_describe', { id: madeUpId(ctx) }));
      const failure = toolFailure(result);
      t.equal(failure?.code ?? null, 'not_found', `The home must serve a tool call of a client that declares nothing (MCP ${revisionName(revision)}). artifact_describe for an id that is not there must give "not_found". The home gave ${failure?.summary ?? 'a result with no error'}.`);
    }
  },
});

defineTest({
  name: 'home/mcp/client-unknown-version',
  title: 'The home rejects a tool call that declares a version that is not in spec_versions',
  design: '2',
  needs: ['user'],
  async run(ctx, t) {
    const listed = Array.isArray(ctx.metadata.spec_versions) ? ctx.metadata.spec_versions : [];
    const id = madeUpId(ctx);
    const otherTools = readAndEditCalls().filter(([tool]) => tool !== 'artifact_describe').map(([tool, args]) => [tool, { id, ...args }]);
    if (ctx.has('artifact_list')) otherTools.push(['artifact_list', {}]);
    if (ctx.has('artifact_upload')) otherTools.push(['artifact_upload', { size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }]);
    for (const version of ['999.0', '0.2.0-draft.1'].filter(value => !listed.includes(value))) {
      const client = new McpClient({ endpoint: ctx.mcpEndpoint, revision: 'baseline', token: ctx.user('a').token, wire: version });
      const where = '(page "Architecture", "The declaration of a client")';
      for (const [tool, args] of otherTools) {
        const other = await withRetry(() => client.callTool(tool, args));
        t.equal(other.rpcError?.code ?? null, -32602, `${tool} in a call that declares the version ${version} must also get the JSON-RPC error -32602 ${where}. The home gave ${toolFailure(other)?.summary ?? 'a result with no error'}.`);
      }
      const result = await withRetry(() => client.callTool('artifact_describe', { id: madeUpId(ctx) }));
      const got = isObject(result.rpcError) ? `the JSON-RPC error ${JSON.stringify(result.rpcError.code)}` : toolFailure(result)?.summary ?? 'a result with no error';
      if (!t.ok(result.rpcError?.code === -32602, `A call that declares the version ${version}, which is not in "spec_versions", must get the JSON-RPC error -32602 ${where}. The home gave ${got}.`)) continue;
      const data = isObject(result.rpcError.data) ? result.rpcError.data : {};
      t.equal(data.supported, listed, `\`data.supported\` of the error is the list "spec_versions" of the home ${where}.`);
      t.equal(data.requested, version, `\`data.requested\` of the error is the version that the call declared ${where}.`);
    }
  },
});

defineTest({
  name: 'home/mcp/unknown-argument-ignored',
  title: 'The home ignores an argument that it does not know',
  design: '0',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id } = await readableArtifact(ctx);
    const result = await withRetry(() => ctx.mcp('a').callTool('artifact_describe', { id, 'x-conformance': { a: 1 }, conformance_unknown: 'value' }));
    const failure = toolFailure(result);
    t.ok(failure === null, `artifact_describe with two arguments that this version does not define must give the same result as without them. The home gave ${failure?.summary ?? 'a result'}.`);
    if (failure === null) t.equal(result.structured?.id, id, 'The result must be the descriptor of the artifact.');
  },
});

// ---------------------------------------------------------------------------------------------
// The list of tools
// ---------------------------------------------------------------------------------------------

/** The tools of the home in each revision, by name: [[revision, Map]]. */
async function toolsOfEachRevision(ctx) {
  const out = [];
  for (const revision of await servedRevisions(ctx)) {
    const listed = await withRetry(() => fresh(ctx, 'none', revision).listTools());
    const tools = new Map();
    for (const tool of listed.tools) if (isObject(tool) && typeof tool.name === 'string' && !tools.has(tool.name)) tools.set(tool.name, tool);
    out.push([revision, tools]);
  }
  return out;
}

defineTest({
  name: 'home/mcp/tools-mandatory',
  title: 'The home lists the five mandatory tools in each revision',
  design: '7',
  async run(ctx, t) {
    for (const [revision, tools] of await toolsOfEachRevision(ctx)) {
      for (const name of MANDATORY_TOOLS) t.ok(tools.has(name), `tools/list must have the tool ${name} (MCP ${revisionName(revision)}).`);
    }
  },
});

defineTest({
  name: 'home/mcp/tools-read-only-hint',
  title: 'Each tool that does not change data has the annotation readOnlyHint: true',
  design: '7',
  async run(ctx, t) {
    for (const [revision, tools] of await toolsOfEachRevision(ctx)) {
      for (const name of READ_ONLY_TOOLS) {
        if (tools.has(name)) t.equal(tools.get(name).annotations?.readOnlyHint, true, `${name} does not change data, so its annotation "readOnlyHint" must be true (MCP ${revisionName(revision)}).`);
      }
      for (const name of WRITE_TOOLS) {
        if (tools.get(name)?.annotations?.readOnlyHint === true) t.note(`${name} changes data, but it has "readOnlyHint: true". A client can then call it with no approval from its user.`);
      }
    }
  },
});

async function checkDeclaredSchemas(ctx, t, part) {
  const field = `${part}Schema`;
  const published = await toolNames();
  let declared = 0;
  for (const [revision, tools] of await toolsOfEachRevision(ctx)) {
    for (const name of published) {
      const tool = tools.get(name);
      if (tool === undefined || (part === 'output' && !Object.hasOwn(tool, field))) continue;
      declared += 1;
      const result = await compareDeclaredSchema(name, part, tool[field]);
      t.ok(result.sameRules, `"${field}" of ${name} (MCP ${revisionName(revision)}) must be the published schema https://portableartifact.org/schemas/0.2/tools/${name}.${part}.json .${result.sameRules ? '' : ` Differences: ${result.differences.slice(0, 5).map(item => `${item.path}: ${item.message}`).join('; ')}`}`);
      if (result.sameRules && !result.same) t.note(`"${field}" of ${name} (MCP ${revisionName(revision)}) has the rules of the published schema, but a text for people in it is different (${result.differences[0].path}).`);
    }
  }
  return declared;
}

defineTest({
  name: 'home/mcp/tools-input-schema',
  title: 'The home declares the published input schema of each tool',
  design: '15, 4',
  async run(ctx, t) {
    const count = await checkDeclaredSchemas(ctx, t, 'input');
    if (count === 0) t.untestable('The home lists no tool of this specification, so there is no schema to compare.');
  },
});

defineTest({
  name: 'home/mcp/tools-output-schema',
  title: 'Each output schema that the home declares is the published one',
  design: '15, 4',
  async run(ctx, t) {
    const count = await checkDeclaredSchemas(ctx, t, 'output');
    if (count === 0) t.skip('The home declares no output schema for a tool of this specification. The declaration is optional.');
  },
});

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

// The results of the tools that only read, and one error.
async function sampleResults(ctx) {
  const { id } = await readableArtifact(ctx);
  const client = ctx.mcp('a');
  const out = [];
  for (const tool of ['artifact_describe', 'artifact_read', 'artifact_history', 'artifact_export']) {
    out.push({ label: tool, tool, result: await withRetry(() => client.callTool(tool, { id })) });
  }
  out.push({ label: 'artifact_describe for an id that is not there', tool: 'artifact_describe', result: await withRetry(() => client.callTool('artifact_describe', { id: madeUpId(ctx, id) })) });
  return out;
}

function hasToolResult(t, label, result) {
  if (isObject(result.result)) return true;
  return t.fail(`${label} must give an MCP tool result. The home gave ${toolFailure(result)?.summary ?? 'a result that is not an object'}.`);
}

defineTest({
  name: 'home/results/two-forms',
  title: 'Each tool result has the structured content and one text block with the same JSON',
  design: '2',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const { label, result } of await sampleResults(ctx)) {
      if (!hasToolResult(t, label, result)) continue;
      if (!t.ok(isObject(result.structured), `The result of ${label} must have "structuredContent" with a JSON object.`)) continue;
      const blocks = (result.content ?? []).filter(item => isObject(item) && item.type === 'text');
      t.equal(blocks.length, 1, `The result of ${label} must have one text content block.`);
      t.ok(isDeepStrictEqual(result.textJson, result.structured), `The text block of ${label} must hold the same JSON as "structuredContent". Some clients give only the text to the model. The text starts with ${show(result.text, 120)}.`);
    }
  },
});

defineTest({
  name: 'home/results/output-schema',
  title: 'Each tool result agrees with the published output schema, declared or not',
  design: '15, 4',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const { label, tool, result } of await sampleResults(ctx)) {
      if (!hasToolResult(t, label, result)) continue;
      const checked = await validateToolResult(tool, result.structured, { isError: result.isError });
      t.ok(checked.valid, `The structured content of ${label} must agree with ${checked.schema}.${checked.valid ? '' : ` ${checked.problems.map(problem => `${problem.path}: ${problem.message}`).join('; ')}`}`);
      if (result.isError && label === tool) t.note(`${label} gave ${toolFailure(result)?.summary}. The suite examined the error body only.`);
    }
  },
});
