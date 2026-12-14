// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The results and the errors of the operations: the form of a result, the published schemas, the rules for an "id", the
// error codes, and the sequence in which a home does its checks (pages "Architecture" and "Operations").

import { deck } from '../../lib/fixtures.mjs';
import { validateToolResult } from '../../lib/schemas.mjs';
import { toolFailure } from '../../lib/session.mjs';
import { TestStop } from '../../lib/runner.mjs';
import {
  baseOf, bodyOf, call, describe, download, edit, expectError, expectSuccess, fileOf, isObject, limitOf, marker, mustEdit, needSuccess, rejectedEdit, renderSubject,
  sha256, test, upload, utf8, workspace,
} from './support/operations.mjs';

const MANDATORY = ['artifact_describe', 'artifact_read', 'artifact_edit', 'artifact_history', 'artifact_export'];
const OPTIONAL = ['artifact_create', 'artifact_import', 'artifact_list', 'artifact_upload', 'artifact_render'];
const short = tool => tool.replace('artifact_', '');

// ---------------------------------------------------------------------------------------------
// The tool list. tests/home/mcp.mjs has the tests of the tools and the schemas that the home declares.
// ---------------------------------------------------------------------------------------------

test('home/tools/unknown-tool', 'A call of a tool that the home does not list gets the MCP error for an unknown tool', '7', [], async (ctx, t) => {
  const result = await call(ctx, 'artifact_conformance_unknown', {});
  t.ok(isObject(result.rpcError), `The answer is a JSON-RPC error and not a tool result. ${result.rpcError ? '' : `The home answered with ${toolFailure(result)?.summary ?? 'a success'}.`}`.trim());
  if (result.rpcError) t.equal(result.rpcError.code, -32602, 'The code of the error is -32602 (page "Operations", "Failures that are not tool results")');
});

// ---------------------------------------------------------------------------------------------
// The form of a result
// ---------------------------------------------------------------------------------------------

// One correct call of each tool. -> the arguments
async function goodCall(ctx, tool) {
  const bytes = utf8(`${marker()}\n`);
  if (tool === 'artifact_list') return {};
  if (tool === 'artifact_upload') return { size: bytes.length, sha256: sha256(bytes) };
  if (tool === 'artifact_create') {
    const base = baseOf(ctx);
    return { title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: base.entry, content: base.text(marker()) }], agent: { provider: 'assistant-a.example', client: 'Assistant A' } };
  }
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n', 'blob.bin': Buffer.from([0xff, 0x00]) } });
  switch (tool) {
    case 'artifact_edit': return { id: ws.id, base_version: ws.version, message: 'An edit', changes: [{ op: 'write', path: ws.p('a.txt'), content: 'b\n' }] };
    case 'artifact_history':
      await mustEdit(ctx, ws, { agent: { provider: 'assistant-a.example', client: 'Assistant A' }, changes: [{ op: 'write', path: ws.p('a.txt'), content: 'b\n' }] });
      return { id: ws.id };
    case 'artifact_import': {
      if (!ctx.has('artifact_upload')) throw new TestStop('skip', 'The home does not list artifact_upload, so the suite has no way to give it a bundle for a correct artifact_import.');
      const link = needSuccess(await call(ctx, 'artifact_export', { id: ws.id }), 'artifact_export');
      return { bundle_upload: (await upload(ctx, Buffer.from((await download(ctx, link.url)).bytes))).upload };
    }
    case 'artifact_render': {
      const subject = await renderSubject(ctx);
      return { id: subject.id, format: subject.descriptor.renders[0] };
    }
    default: return { id: ws.id };
  }
}

const badCall = { artifact_list: { query: 5 }, artifact_upload: { size: -1 }, artifact_create: {}, artifact_import: {} };
const needsOf = tool => (OPTIONAL.includes(tool) ? [`tool:${tool}`] : []).concat(['artifact_list', 'artifact_upload', 'artifact_create'].includes(tool) ? [] : ['artifact']);

function checkTwoForms(t, result, what) {
  t.ok(isObject(result.structured), `${what}: the result has an object in "structuredContent"`);
  const texts = (result.content ?? []).filter(block => isObject(block) && block.type === 'text');
  t.equal(texts.length, 1, `${what}: the result has one text content block`);
  t.ok(result.textJson !== undefined, `${what}: the text content block holds JSON`);
  if (isObject(result.structured) && result.textJson !== undefined) t.equal(result.textJson, result.structured, `${what}: the text content block holds the same JSON as "structuredContent"`);
}

async function checkSchema(t, tool, result, isError, what) {
  const check = await validateToolResult(tool, result.structured, { isError });
  t.ok(check.valid, `${what}: the result agrees with ${check.schema}. ${check.problems.slice(0, 5).map(problem => `${problem.path} ${problem.message}`).join('; ')}`.trim());
}

for (const tool of [...MANDATORY, ...OPTIONAL]) {
  test(`home/results/two-forms/${short(tool)}`, `A result of ${tool} is in "structuredContent" and, as the same JSON, in one text content block`, '2, 7', needsOf(tool), async (ctx, t) => {
    const result = await call(ctx, tool, await goodCall(ctx, tool));
    if (expectSuccess(t, result, tool) !== null) checkTwoForms(t, result, 'A success');
  });

  test(`home/results/schema/${short(tool)}`, `A result of ${tool} agrees with the published output schema`, '7, 15.4', needsOf(tool), async (ctx, t) => {
    const result = await call(ctx, tool, await goodCall(ctx, tool));
    if (expectSuccess(t, result, tool) !== null) await checkSchema(t, tool, result, false, 'A success');
  });

  test(`home/results/error-body/${short(tool)}`, `An error of ${tool} has "isError", and the error body in the two forms and as the published schema says`, '7.7, 15.4', OPTIONAL.includes(tool) ? [`tool:${tool}`] : [], async (ctx, t) => {
    const result = await call(ctx, tool, badCall[tool] ?? {});
    if (expectError(t, result, 'invalid_request', `${tool} with arguments that are not correct`) === null) return;
    checkTwoForms(t, result, 'An error');
    await checkSchema(t, tool, result, true, 'An error');
  });
}

// ---------------------------------------------------------------------------------------------
// The "id"
// ---------------------------------------------------------------------------------------------

const withId = { artifact_edit: { base_version: 'v1', message: 'An edit', title: 'A title' }, artifact_render: { format: 'text/markdown' } };
const WITH_ID = [...MANDATORY, 'artifact_render'];

function unknownId(ctx) {
  if (typeof ctx.metadata.artifacts !== 'string') throw new TestStop('untestable', 'The home metadata has no "artifacts", so the suite cannot make an "id" of this home.');
  return `${ctx.metadata.artifacts}${marker()}`;
}

for (const tool of WITH_ID) {
  const needs = tool === 'artifact_render' ? ['render'] : [];
  test(`home/errors/unknown-id/${short(tool)}`, `${tool} with an "id" that is not the address of an artifact is not_found`, '7.7', needs, async (ctx, t) => {
    expectError(t, await call(ctx, tool, { id: unknownId(ctx), ...withId[tool] }), 'not_found', `${tool} with an "id" that the home does not have`);
    expectError(t, await call(ctx, tool, { id: 'not an address', ...withId[tool] }), 'not_found', `${tool} with an "id" that is not an address`);
  });

  test(`home/errors/no-id/${short(tool)}`, `${tool} with no "id" is invalid_request`, '7, 7.7', needs, async (ctx, t) => {
    expectError(t, await call(ctx, tool, { ...withId[tool] }), 'invalid_request', `${tool} with no "id"`);
  });
}

test('home/errors/exact-id', 'The home accepts only the exact "id" of an artifact', '7', ['artifact'], async (ctx, t) => {
  const { id } = await workspace(ctx);
  const url = new URL(id);
  const part = url.pathname.split('/').filter(Boolean).at(-1);
  for (const [wrong, why] of [
    [part, 'only the last part of the path'], [url.pathname, 'only the path'], [`${id}/`, 'a "/" after it'], [`${id}?a=1`, 'a query'], [`${id}#a`, 'a fragment'], [`https://other.invalid${url.pathname}`, 'a different host'],
    [id.replace('://', '://user@'), 'a user name'], [` ${id}`, 'a space before it'],
  ]) if (wrong !== id) expectError(t, await call(ctx, 'artifact_describe', { id: wrong }), 'not_found', `artifact_describe with the "id" and ${why}`);
});

// ---------------------------------------------------------------------------------------------
// The permissions
// ---------------------------------------------------------------------------------------------

test('home/errors/not-visible', 'An artifact that the caller cannot see is not_found, as an artifact that is not there', '7.7', ['create', 'second-user'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const result = await call(ctx, 'artifact_describe', { id: ws.id }, 'b');
  if (toolFailure(result) === null) return t.skip('User b can see a new artifact of user a at this home.');
  const error = expectError(t, result, 'not_found', 'artifact_describe by user b, of an artifact that only user a can open');
  const other = bodyOf(await call(ctx, 'artifact_describe', { id: unknownId(ctx) }, 'b'))?.error;
  const plain = value => ({ ...value, message: String(value?.message).replaceAll(ws.id, 'ID').replace(/https?:\/\/\S+?(?=["'.,)]?(\s|$))/g, 'ID') });
  if (error !== null) t.equal(plain(error), plain(other), 'The error is the same as that for an artifact that is not there');
  // The check of the permission comes first, also when the call has other errors.
  expectError(t, await call(ctx, 'artifact_edit', { id: ws.id, changes: [] }, 'b'), 'not_found', 'artifact_edit by user b, with arguments that are not correct');
});

test('home/errors/forbidden', 'A caller who can see the artifact but cannot edit it gets forbidden, also when the call has other errors', '3, 7.2, 7.7', ['artifact'], async (ctx, t) => {
  const candidates = [];
  if (ctx.givenArtifact) candidates.push([ctx.givenArtifact, 'a'], [ctx.givenArtifact, 'b']);
  if (ctx.has('artifact_create') && ctx.hasUser('b')) candidates.push([(await workspace(ctx, { create: true })).id, 'b']);
  for (const [id, user] of candidates) {
    if (!['a', 'b'].includes(user) || !ctx.hasUser(user)) continue;
    const body = bodyOf(await call(ctx, 'artifact_describe', { id }, user));
    if (body?.access?.role !== 'viewer') continue;
    for (const [args, what] of [
      [{ base_version: body.version, message: 'An edit', changes: [{ op: 'write', path: 'pa.txt', content: 'x' }] }, 'a correct edit'],
      [{ base_version: body.version, message: 'An edit', title: 'A title' }, 'a title change'],
      [{ base_version: 'pa-no-such-version', message: 'An edit', title: 'A title' }, 'a "base_version" that is not current'],
      [{ changes: [] }, 'arguments that are not correct'],
      [{ base_version: body.version, message: 'An edit', changes: [{ op: 'fetch', path: 'pa.txt', url: 'https://not-listed.invalid/a' }] }, 'a "fetch" that the home does not give'],
    ]) expectError(t, await call(ctx, 'artifact_edit', { id, ...args }, user), 'forbidden', `artifact_edit by a user with the role "viewer", with ${what}`);
    return;
  }
  t.skip('The run has no user with the role "viewer" in an artifact. The protocol has no operation that gives a role. Use --artifact with an artifact in which user a or user b is a viewer.');
});

test('home/errors/export-not-permitted', 'artifact_export is forbidden exactly when "access.export" is false', '3, 7.5', ['artifact'], async (ctx, t) => {
  const ids = ctx.givenArtifact ? [ctx.givenArtifact] : [(await workspace(ctx)).id];
  for (const id of ids) {
    for (const user of ['a', 'b'].filter(name => ctx.hasUser(name))) {
      const answer = await call(ctx, 'artifact_describe', { id }, user);
      if (toolFailure(answer) !== null) continue;
      const result = await call(ctx, 'artifact_export', { id }, user);
      if (bodyOf(answer)?.access?.export === false) expectError(t, result, 'forbidden', `artifact_export by user ${user}, whose "access.export" is false`);
      else expectSuccess(t, result, `artifact_export by user ${user}, whose "access.export" is not false`);
    }
  }
});

test('home/errors/edit-files-false', 'When "access.edit_files" is false, an edit with "changes" is unsupported', '3, 7.2', [], async (ctx, t) => {
  if (!ctx.givenArtifact) return t.skip('The suite can examine this rule only with --artifact and an artifact whose "access.edit_files" is false.');
  const body = await describe(ctx, ctx.givenArtifact);
  if (body.access?.edit_files !== false || body.access.role === 'viewer') return t.skip('"access.edit_files" of the artifact of --artifact is not false, or the role of user a is "viewer".');
  expectError(t, await call(ctx, 'artifact_edit', { id: body.id, base_version: body.version, message: 'An edit', changes: [{ op: 'write', path: 'pa.txt', content: 'x' }] }), 'unsupported', 'An edit with "changes"');
});

// ---------------------------------------------------------------------------------------------
// The sequence of the checks. In each test, the call has two errors.
// ---------------------------------------------------------------------------------------------

const FETCH = ws => ({ op: 'fetch', path: ws.p('f.txt'), url: 'https://not-listed.invalid/f.txt' });
const STALE = 'pa-no-such-version';

test('home/errors/order/not-found-first', 'not_found comes before each other error', '7.7', [], async (ctx, t) => {
  const id = unknownId(ctx);
  for (const [args, what] of [
    [{ changes: [] }, 'arguments that are not correct'],
    [{ base_version: 'v1', message: 'An edit', changes: [{ op: 'fetch', path: 'a.txt', url: 'https://not-listed.invalid/a' }] }, 'a "fetch" that the home does not give'],
    [{ base_version: STALE, message: 'An edit', changes: [{ op: 'append' }] }, 'a change that is not correct'],
  ]) expectError(t, await call(ctx, 'artifact_edit', { id, ...args }), 'not_found', `artifact_edit of an artifact that is not there, with ${what}`);
  expectError(t, await call(ctx, 'artifact_read', { id, paths: 5 }), 'not_found', 'artifact_read of an artifact that is not there, with "paths" that is not a list');
  expectError(t, await call(ctx, 'artifact_export', { id, versions: 'newest' }), 'not_found', 'artifact_export of an artifact that is not there, with an incorrect "versions"');
});

test('home/errors/order/unsupported-before-invalid-request', 'unsupported comes before invalid_request', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { message: undefined, changes: [FETCH(ws)] }, 'unsupported', 'An edit with a "fetch" that the home does not give and no "message"');
});

test('home/errors/order/unsupported-before-invalid-request-in-create', 'A kind that the home does not list is unsupported, also when a different argument is not correct', '7, 7.7', ['create'], async (ctx, t) => {
  expectError(t, await call(ctx, 'artifact_create', { title: '', kind: 'conformance-kind', files: [] }), 'unsupported', 'artifact_create of a kind that the home does not list, with an empty title and no file');
});

test('home/errors/order/unsupported-before-conflict', 'unsupported comes before conflict', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { base_version: STALE, changes: [FETCH(ws)] }, 'unsupported', 'An edit with a "fetch" that the home does not give, from a version that is not current');
});

test('home/errors/order/unsupported-before-invalid-edit', 'unsupported comes before invalid_edit, also when a previous change fails', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { changes: [{ op: 'delete', path: ws.p('nothing.txt') }, FETCH(ws)] }, 'unsupported', 'An edit whose first change fails and whose second change is a "fetch" that the home does not give');
});

test('home/errors/order/invalid-request-before-conflict', 'invalid_request comes before conflict', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const changes = [{ op: 'write', path: ws.p('a.txt'), content: 'a\n' }];
  await rejectedEdit(ctx, t, ws, { base_version: STALE, message: undefined, changes }, 'invalid_request', 'An edit with no "message", from a version that is not current');
  await rejectedEdit(ctx, t, ws, { base_version: STALE, changes: [] }, 'invalid_request', 'An edit with an empty "changes", from a version that is not current');
  await rejectedEdit(ctx, t, ws, { base_version: STALE, changes: [{ op: 'append', path: ws.p('a.txt') }] }, 'invalid_request', 'An edit with an unknown "op", from a version that is not current');
  await rejectedEdit(ctx, t, ws, { base_version: STALE, title: 'x'.repeat(201) }, 'invalid_request', 'An edit with a title of 201 characters, from a version that is not current');
});

test('home/errors/order/invalid-request-before-invalid-edit', 'invalid_request comes before invalid_edit', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { message: 'two\nlines', changes: [{ op: 'delete', path: ws.p('nothing.txt') }] }, 'invalid_request', 'An edit with an incorrect "message" and a change that fails');
});

test('home/errors/order/conflict-before-changes', 'conflict comes before the errors of a change', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const [changes, what] of [
    [[{ op: 'delete', path: ws.p('nothing.txt') }], 'a "delete" of a file that is not there'], [[{ op: 'write', path: '../a.txt', content: 'a' }], 'an incorrect path'], [[{ op: 'restore', version: 'pa-nothing' }], 'a "restore" of an unknown version'],
  ]) await rejectedEdit(ctx, t, ws, { base_version: STALE, changes }, 'conflict', `An edit from a version that is not current, with ${what}`);
});

test('home/errors/order/conflict-before-limits', 'conflict comes before too_large', '7, 7.7', ['artifact'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_inline_bytes');
  if (limit > 16 * 1024 * 1024) return t.untestable(`"max_inline_bytes" is ${limit}. The suite sends a maximum of 16 MiB in one call.`);
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { base_version: STALE, changes: [{ op: 'write', path: ws.p('big.txt'), content: 'a'.repeat(limit + 1) }] }, 'conflict', 'An edit from a version that is not current, with a file that is too large');
}, 120_000);

test('home/errors/order/changes-before-validity', 'The errors of a change come before the validity checks', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const error = await rejectedEdit(ctx, t, ws, { entry: ws.p('nothing.md'), changes: [{ op: 'delete', path: ws.p('nothing.txt') }] }, 'invalid_edit', 'An edit whose change fails and whose "entry" is not there', { changeIndex: 0 });
  if (error !== null) t.ok(error.rule === undefined, 'A change is the cause, thus the error has no "rule"');
});

test('home/errors/order/unknown-op-is-not-unsupported', 'An "op" that the specification does not define is invalid_request, not unsupported', '7, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { changes: [{ op: 'patch', path: ws.p('a.txt') }] }, 'invalid_request', 'An edit with the "op" "patch"');
});

// ---------------------------------------------------------------------------------------------
// The validity checks in an edit
// ---------------------------------------------------------------------------------------------

test('home/errors/validity-rule', 'When the files are not valid for the kind, the error is invalid_edit with "rule", and the artifact does not change', '5.1, 7.2, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  if (!['document', 'code', 'sheet', 'diagram', 'page', 'slides'].includes(ws.kind)) return t.skip(`The check K-TEXT-1 does not apply alone to the kind "${ws.kind}".`);
  const type = fileOf(ws.descriptor, ws.entry)?.type;
  if (ws.kind !== 'code' && !['text/markdown', 'text/csv', 'application/vnd.mermaid', 'text/html'].includes(type)) return t.skip(`The check K-TEXT-1 does not apply to an entry with the media type ${JSON.stringify(type)?.slice(0, 80)}.`);
  // One byte is the only fault. The text of a deck is in its sections, so the file obeys K-SLIDES-1 and K-SLIDES-2.
  const word = marker();
  const bytes = ws.kind === 'slides' ? Buffer.from(deck({ slides: [{ id: 'one', title: 'One', text: word }] })) : utf8(`${word}\n`);
  bytes[bytes.indexOf(word) + 1] = 0xff;
  await rejectedEdit(ctx, t, ws, { changes: [{ op: 'write', path: ws.entry, content: bytes.toString('base64'), encoding: 'base64' }] }, 'invalid_edit', 'An entry that is not valid UTF-8', { rule: 'K-TEXT-1' });
});

test('home/errors/entry-format-in-edit', 'In artifact_edit, an entry with a format that the home does not list is invalid_edit with the rule K-ENTRY-2', '5.1, 7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, freeEntry: true, notCode: true });
  await rejectedEdit(ctx, t, ws, { entry: 'entry.css', changes: [{ op: 'write', path: 'entry.css', content: 'a {}\n' }] }, 'invalid_edit', `A .css file as the entry of the kind "${ws.kind}"`, { rule: 'K-ENTRY-2' });
});

test('home/errors/validity-after-last-change', 'The validity checks apply to the files after the last change only', '5.1, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  if (ws.base === null) return t.skip('The suite does not write over the entry of the artifact of --artifact.');
  const final = ws.base.text(marker());
  const bad = { op: 'write', path: ws.entry, content: Buffer.from([0xff]).toString('base64'), encoding: 'base64' };
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [bad, { op: 'write', path: ws.entry, content: final }] }), 'An edit in which the entry is not valid between two changes');
  if (body !== null) t.equal(fileOf(body, ws.entry)?.size, Buffer.byteLength(final), 'The entry has the content of the last change');
});

// ---------------------------------------------------------------------------------------------
// Names that the home does not know
// ---------------------------------------------------------------------------------------------

test('home/errors/unknown-arguments', 'The home ignores an argument and a field that it does not know', '0, 7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const tool of ['artifact_describe', 'artifact_read', 'artifact_history', 'artifact_export']) expectSuccess(t, await call(ctx, tool, { id: ws.id, 'x-conformance': { a: 1 }, later: true }), `${tool} with two unknown arguments`);
  const body = expectSuccess(t, await edit(ctx, ws, {
    later: true,
    agent: { provider: 'assistant-a.example', client: 'Assistant A', 'x-more': 1 },
    changes: [{ op: 'write', path: ws.p('a.txt'), content: 'a\n', mode: '0644', type: 'text/css' }],
  }), 'artifact_edit with an unknown argument, and unknown fields in "agent" and in a change');
  if (body !== null) t.equal(fileOf(body, ws.p('a.txt'))?.type, 'text/plain', 'The media type comes from the name of the file. A client cannot give it.');
});
