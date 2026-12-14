// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// `user_id` in the `access` field of a descriptor (page "Access", "The `access` field"). It is optional, so a home that
// does not give it gets `skip`. The tests read it through MCP. They cannot compare it with `user.id` of the page
// runtime: the browser of the suite does not sign in, so the pages that it opens always get `user` null.

import { TestStop } from '../../lib/runner.mjs';
import { toolFailure } from '../../lib/session.mjs';
import { bodyOf, call, expectSuccess, isObject, marker, mustEdit, needSuccess, test, workspace } from './support/operations.mjs';

const idOf = (descriptor, what) => {
  if (!isObject(descriptor?.access) || !Object.hasOwn(descriptor.access, 'user_id')) throw new TestStop('skip', `\`access\` of ${what} has no \`user_id\`. This part is optional.`);
  return descriptor.access.user_id;
};
const describeAs = async (ctx, id, user) => needSuccess(await call(ctx, 'artifact_describe', { id }, user), `artifact_describe by user ${user}`);

test('home/access/user-id/form', '`user_id` is text that is not empty and that is not an email address', '3', ['artifact'], async (ctx, t) => {
  const { id } = await workspace(ctx);
  for (const user of ctx.hasUser('b') && ctx.givenArtifact ? ['a', 'b'] : ['a']) {
    const answer = await call(ctx, 'artifact_describe', { id: user === 'a' ? id : ctx.givenArtifact }, user);
    if (user === 'b' && toolFailure(answer) !== null) continue;
    const value = idOf(needSuccess(answer, 'artifact_describe'), 'the descriptor');
    if (!t.ok(typeof value === 'string' && value !== '', `\`user_id\` of user ${user} is text that is not empty.`)) continue;
    // The value itself is not in the report: at a home with this fault it is the address of a person.
    t.ok(!/[^\s@]@[^\s@]/.test(value) && !/[^\s@]%40[^\s@]/i.test(value), `\`user_id\` of user ${user} is not an email address.`);
  }
});

test('home/access/user-id/stable', '`user_id` stays the same for one person on one artifact', '3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const first = idOf(await describeAs(ctx, ws.id, 'a'), 'the descriptor');
  t.ok(idOf(await describeAs(ctx, ws.id, 'a'), 'the descriptor') === first, 'A second call of artifact_describe gives the same value.');
  const read = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [] }), 'artifact_read');
  if (read !== null && isObject(read.access) && Object.hasOwn(read.access, 'user_id')) t.ok(read.access.user_id === first, 'artifact_read gives the same value.');
  const before = ws.version;
  const edited = await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p(`${marker()}.txt`), content: 'A new version.\n' }] });
  if (isObject(edited.access) && Object.hasOwn(edited.access, 'user_id')) t.ok(edited.access.user_id === first, 'The result of artifact_edit gives the same value.');
  t.ok(idOf(await describeAs(ctx, ws.id, 'a'), 'the descriptor after an edit') === first, 'After an edit, the value is the same.');
  const previous = needSuccess(await call(ctx, 'artifact_describe', { id: ws.id, version: before }), 'artifact_describe of the previous version');
  t.ok(idOf(previous, 'the descriptor of the previous version') === first, 'The descriptor of the previous version has the same value.');
});

test('home/access/user-id/different-on-each-artifact', '`user_id` of one person is different on each artifact', '3', ['create'], async (ctx, t) => {
  const values = [];
  for (let count = 0; count < 3; count += 1) values.push(idOf((await workspace(ctx, { create: true })).descriptor, 'the descriptor'));
  t.equal(new Set(values).size, 3, 'Three artifacts of user a have three different values.');
});

test('home/access/user-id/one-for-each-person', 'Two persons have two different values of `user_id` on one artifact', '3', ['second-user'], async (ctx, t) => {
  const seen = ctx.givenArtifact ? { a: await call(ctx, 'artifact_describe', { id: ctx.givenArtifact }, 'a'), b: await call(ctx, 'artifact_describe', { id: ctx.givenArtifact }, 'b') } : null;
  if (seen === null || toolFailure(seen.a) !== null || toolFailure(seen.b) !== null) {
    return t.untestable('The suite has no artifact that the two persons can open: the protocol has no tool that shares an artifact. Share an artifact with the second person in the interface of the home, and give it with --artifact <id>.');
  }
  return t.ok(idOf(bodyOf(seen.a), 'the descriptor for user a') !== idOf(bodyOf(seen.b), 'the descriptor for user b'), 'The value of user a is different from that of user b: it identifies the caller.');
});

test('home/access/user-id/not-without-sign-in', 'A caller who did not sign in gets no `user_id`', '3', [], async (ctx, t) => {
  if (!ctx.givenArtifact) return t.skip('The run has no artifact that a person can open with no sign-in. Make one public in the interface of the home, and give it with --artifact <id>.');
  const answer = await call(ctx, 'artifact_describe', { id: ctx.givenArtifact }, 'none');
  if (toolFailure(answer) !== null) return t.skip('The artifact of --artifact is not public: a caller who did not sign in cannot read it.');
  const body = needSuccess(answer, 'artifact_describe with no access token');
  return t.ok(!isObject(body.access) || !Object.hasOwn(body.access, 'user_id'), '`access` for a caller with no access token has no `user_id`. The home gives it only for a caller who signed in.');
});
