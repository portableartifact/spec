// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of the page runtime (page "Page runtime"): an optional extension.
//
//   1. The declaration of the extension, and the two storage tools. No browser is necessary.
//   2. The home as the host of a page: what it answers to the probe page. These tests use the browser of --chrome
//      through the observation of display.mjs, with a person who did not sign in.

import { readBundle } from '../../lib/bundle.mjs';
import { defineTest, stopAsSkip, stopAsUntestable } from '../../lib/runner.mjs';
import { validateToolResult } from '../../lib/schemas.mjs';
import { RUNTIME_EXTENSION_ID } from '../../lib/session.mjs';
import { call, download, expectRefusal, isObject, must, oncePerRun, sameJson } from './bundle.mjs';
import { judgeItem, observation, PROBE_NEEDS } from './display.mjs';

const READ = 'artifact_storage_read';
const WRITE = 'artifact_storage_write';
const TOOLS = [`tool:${READ}`, `tool:${WRITE}`];
const STORAGE_NEEDS = ['user', ...TOOLS, 'artifact'];
const isRevision = value => typeof value === 'string' && value.length > 0;

// ---------------------------------------------------------------------------------------------
// The declaration
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/runtime/declaration',
  title: 'A home that provides the page runtime declares the extension with the settings { "version": "0.2" }',
  design: '15',
  async run(ctx, t) {
    const settings = isObject(ctx.discovery?.extensions) ? ctx.discovery.extensions[RUNTIME_EXTENSION_ID] : undefined;
    if (settings === undefined && !ctx.has(READ) && !ctx.has(WRITE)) return t.skip('The home does not declare the page runtime and has no storage tool. The extension is optional.');
    if (!t.ok(isObject(settings), `The server capabilities declare ${RUNTIME_EXTENSION_ID}. A home that gives the storage tools MUST declare it.`)) return undefined;
    return t.equal(settings.version, '0.2', '`version` in the settings of the extension is "0.2".');
  },
});

defineTest({
  name: 'home/runtime/both-storage-tools',
  title: 'A home that has one of the two storage tools has the two',
  design: '9',
  async run(ctx, t) {
    if (!ctx.has(READ) && !ctx.has(WRITE)) return t.skip('The home has no storage tool. Storage is optional.');
    for (const name of [READ, WRITE]) t.ok(ctx.has(name), `The home lists the tool ${name}.`);
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// The storage tools
// ---------------------------------------------------------------------------------------------

const runId = Math.random().toString(36).slice(2, 10);
let count = 0;

/** The artifact that the storage tests use: a page (or a deck) that declares `storage`. */
const storageArtifact = oncePerRun('storage-artifact', async ctx => {
  if (!ctx.has('artifact_create')) {
    const given = must(await call(ctx, 'artifact_describe', { id: ctx.givenArtifact }), 'artifact_describe of the artifact of --artifact');
    return declaresStorage(given) ? { id: ctx.givenArtifact } : stopAsUntestable(NOT_DECLARED);
  }
  for (const [kind, body] of [['page', '<h1>Storage</h1>'], ['slides', '<section id="one"><h1>Storage</h1></section>']]) {
    if (!Object.hasOwn(ctx.kinds, kind)) continue;
    return ctx.newArtifact({ kind, entry: 'index.html', capabilities: ['storage'], title: 'Conformance suite: storage', files: [{ path: 'index.html', text: `<!doctype html>\n<html lang="en"><head><title>Storage</title></head><body>${body}</body></html>\n` }] });
  }
  return stopAsSkip('The home lists none of the kinds `page` and `slides`. The page runtime applies only to them.');
});

/** A missing precondition of the artifact of --artifact is not a failure of the home. */
const NOT_DECLARED = 'The artifact of --artifact does not declare the capability `storage`, so the home has no storage for it. Give an artifact of the kind `page` or `slides` that declares it, for example the one that the command "pa-conformance probe <origin>" makes.';
const declaresStorage = descriptor => Array.isArray(descriptor?.capabilities) && descriptor.capabilities.includes('storage');

/**
 * The two tools for one artifact, with keys of this test only. Each call gives what call() of bundle.mjs gives.
 * cleanUp() deletes the keys that the test wrote: the artifact can be one of a person (--artifact).
 */
async function storageOf(ctx, { id, user = 'a' } = {}) {
  const artifact = id ?? (await storageArtifact(ctx)).id;
  count += 1;
  const prefix = `conformance-${runId}/${count}/`;
  const written = new Map();
  return {
    id: artifact,
    prefix,
    key: name => prefix + name,
    get: (name, { scope = 'user', as = user } = {}) => call(ctx, READ, { id: artifact, scope, key: prefix + name }, as),
    list: ({ scope = 'user', as = user, under = '', ...rest } = {}) => call(ctx, READ, { id: artifact, scope, prefix: prefix + under, ...rest }, as),
    write(name, fields, { scope = 'user', as = user } = {}) {
      written.set(`${scope} ${as} ${name}`, { scope, as, name });
      return call(ctx, WRITE, { id: artifact, scope, key: prefix + name, ...fields }, as);
    },
    async cleanUp() {
      for (const { scope, as, name } of written.values()) await call(ctx, WRITE, { id: artifact, scope, key: prefix + name, delete: true }, as).catch(() => {});
    },
  };
}

const storageTest = (name, title, check, { needs = [], design = '9' } = {}) => defineTest({
  name: `home/runtime/storage/${name}`,
  title,
  design,
  needs: [...STORAGE_NEEDS, ...needs],
  async run(ctx, t) {
    const store = await storageOf(ctx);
    try {
      return await check(store, t, ctx);
    } finally {
      await store.cleanUp();
    }
  },
});

storageTest('absent-key', 'A key that is not there gives null for `value` and for `revision`', async (store, t) => {
  const got = must(await store.get('not-there'), READ);
  t.ok(Object.hasOwn(got, 'value') && got.value === null, '`value` is there and is null.');
  t.ok(Object.hasOwn(got, 'revision') && got.revision === null, '`revision` is there and is null.');
}, { design: '14' });

const VALUES = [['text', 'A text with "quotes", é and \u{1f642}'], ['number', 12.5], ['false', false], ['zero', 0], ['empty-text', ''], ['list', [1, [2, null], { a: 'b' }]], ['object', { theme: 'dark', nested: { list: [], empty: {} } }]];

for (const scope of ['user', 'shared']) {
  storageTest(`set-and-get-${scope}`, `A JSON value that the home stored in the scope \`${scope}\` comes back as it was, with the revision of the write`, async (store, t) => {
    for (const [name, value] of VALUES) {
      const set = must(await store.write(name, { value }, { scope }), WRITE);
      t.ok(isRevision(set.revision), `${name}: the write gives a \`revision\` that is text and not empty.`);
      const got = must(await store.get(name, { scope }), READ);
      t.ok(sameJson(got.value, value), `${name}: the value is the value of the write.`);
      t.equal(got.revision, set.revision, `${name}: \`revision\` is that of the write.`);
    }
  });
}

storageTest('stored-null', 'A key whose stored value is null has a revision', async (store, t) => {
  must(await store.write('null-value', { value: null }), WRITE);
  const got = must(await store.get('null-value'), READ);
  t.equal(got.value, null, 'The value is null.');
  t.ok(isRevision(got.revision), '`revision` is text and not empty, because the key is there.');
}, { design: '14' });

storageTest('new-revision-for-each-write', 'The revision of a key changes with each write', async (store, t) => {
  const revisions = [];
  for (const value of [1, 2, 2]) revisions.push(must(await store.write('counter', { value }), WRITE).revision);
  t.equal(new Set(revisions).size, 3, 'Three writes of one key give three different revisions, also when the value is the same.');
});

storageTest('if-revision-agrees', 'A write and a delete with the current revision in `if_revision` go through', async (store, t) => {
  const first = must(await store.write('key', { value: 1 }), WRITE);
  const second = await store.write('key', { value: 2, if_revision: first.revision });
  if (!t.ok(second.ok, `The write with the current revision is accepted. The home answered with ${second.summary}.`)) return;
  t.equal(must(await store.get('key'), READ).value, 2, 'The value is that of the second write.');
  const removed = await store.write('key', { delete: true, if_revision: second.body.revision });
  t.ok(removed.ok, `The delete with the current revision is accepted. The home answered with ${removed.summary}.`);
  t.equal(must(await store.get('key'), READ).revision, null, 'The key is not there after the delete.');
});

/** A conflict: the code, `current_revision`, no `current_version`, and no effect. */
async function expectConflict(store, t, got, current, what) {
  if (!expectRefusal(t, got, { codes: ['conflict'], what, design: '9 and 14' })) return;
  t.ok(Object.hasOwn(got.error, 'current_revision') && got.error.current_revision === current, `${what} \`current_revision\` in the error is ${current === null ? 'null, because the key is not there' : 'the revision that the key has'}.`);
  t.ok(!Object.hasOwn(got.error, 'current_version'), `${what} The error has no \`current_version\`.`);
}

storageTest('if-revision-differs', 'A write or a delete with an old revision is `conflict` with `current_revision`, and has no effect', async (store, t) => {
  const old = must(await store.write('key', { value: 'one' }), WRITE).revision;
  const current = must(await store.write('key', { value: 'two' }), WRITE).revision;
  await expectConflict(store, t, await store.write('key', { value: 'three', if_revision: old }), current, 'A write with an old revision.');
  await expectConflict(store, t, await store.write('key', { delete: true, if_revision: old }), current, 'A delete with an old revision.');
  const got = must(await store.get('key'), READ);
  t.equal(got.value, 'two', 'The value did not change.');
  t.equal(got.revision, current, 'The revision did not change.');
});

storageTest('if-revision-null', '`if_revision` null writes only when the key is not there', async (store, t) => {
  const first = await store.write('key', { value: 'one', if_revision: null });
  if (!t.ok(first.ok, `The write of a key that is not there is accepted. The home answered with ${first.summary}.`)) return;
  await expectConflict(store, t, await store.write('key', { value: 'two', if_revision: null }), first.body.revision, 'A write with `if_revision` null of a key that is there.');
  t.equal(must(await store.get('key'), READ).value, 'one', 'The value did not change.');
});

storageTest('if-revision-of-absent-key', 'A write with a revision for a key that is not there is `conflict`, with `current_revision` null', async (store, t) => {
  const old = must(await store.write('key', { value: 1 }), WRITE).revision;
  must(await store.write('key', { delete: true }), `${WRITE} with delete`);
  await expectConflict(store, t, await store.write('key', { value: 2, if_revision: old }), null, 'A write with a revision of a key that was deleted.');
  t.equal(must(await store.get('key'), READ).revision, null, 'The key is not there.');
}, { design: '14' });

storageTest('delete', 'A delete removes the key and gives an empty object', async (store, t) => {
  must(await store.write('key', { value: 1 }), WRITE);
  const got = must(await store.write('key', { delete: true }), `${WRITE} with delete`);
  t.ok(!Object.hasOwn(got, 'revision') && !Object.hasOwn(got, 'value'), 'The result of a delete has no `revision` and no `value`.');
  const after = must(await store.get('key'), READ);
  t.equal([after.value, after.revision], [null, null], 'The key is not there after the delete.');
}, { design: '14' });

const keysOf = body => (Array.isArray(body.keys) ? body.keys : []).map(item => item?.key);

storageTest('list', 'A list has the keys that start with the prefix, in the sequence of their code units, each with its revision', async (store, t) => {
  const revisions = {};
  for (const name of ['votes/red', 'votes/blue', 'other', 'votes/Zero']) revisions[store.key(name)] = must(await store.write(name, { value: 1 }), WRITE).revision;
  const all = must(await store.list(), READ);
  t.equal(keysOf(all).sort(), Object.keys(revisions).sort(), 'The list with the prefix of the keys has each key.');
  t.equal(keysOf(all), Object.keys(revisions).sort(), 'The keys are in the sequence of their UTF-16 code units: an upper-case letter comes before each lower-case letter.');
  const votes = must(await store.list({ under: 'votes/' }), READ);
  t.equal(keysOf(votes).sort(), [store.key('votes/blue'), store.key('votes/red'), store.key('votes/Zero')].sort(), 'The list with a longer prefix has only the keys that start with it.');
  for (const item of votes.keys ?? []) t.equal(item.revision, revisions[item.key], `"${item.key}" has its revision.`);
});

storageTest('list-pages', 'A list with `limit` gives the other keys through `next` and `cursor`', async (store, t) => {
  const names = ['a', 'b', 'c', 'd', 'e'];
  for (const name of names) must(await store.write(name, { value: name }), WRITE);
  const seen = [];
  let cursor;
  for (let page = 0; page < 10; page += 1) {
    const got = must(await store.list({ limit: 2, ...(cursor === undefined ? {} : { cursor }) }), READ);
    const keys = keysOf(got);
    if (!t.ok(keys.length <= 2, `Page ${page + 1} has a maximum of 2 keys, as \`limit\` tells.`)) return;
    seen.push(...keys);
    if (got.next === undefined) break;
    if (!t.ok(typeof got.next === 'string' && got.next !== '' && got.next !== cursor, '`next` is text that is not empty, and is different on each page.')) return;
    cursor = got.next;
  }
  t.equal(seen.sort(), names.map(store.key), 'All the pages together have each key one time.');
});

storageTest('scopes-apart', 'One key in the scopes `user` and `shared` has two values', async (store, t) => {
  must(await store.write('key', { value: 'mine' }), WRITE);
  t.equal(must(await store.get('key', { scope: 'shared' }), READ).revision, null, 'After a write in `user`, the key is not there in `shared`.');
  must(await store.write('key', { value: 'ours' }, { scope: 'shared' }), WRITE);
  t.equal(must(await store.get('key'), READ).value, 'mine', 'The value in `user` did not change.');
  t.equal(must(await store.get('key', { scope: 'shared' }), READ).value, 'ours', 'The value in `shared` is that of its own write.');
  t.equal(keysOf(must(await store.list({ scope: 'shared' }), READ)), [store.key('key')], 'The list of `shared` has its key.');
});

storageTest('value-or-delete', 'A write has exactly one of `value` and `delete: true`', async (store, t) => {
  expectRefusal(t, await store.write('key', { value: 1, delete: true }), { codes: ['invalid_request'], what: 'A write with `value` and `delete: true`.', design: '14' });
  expectRefusal(t, await store.write('key', {}), { codes: ['invalid_request'], what: 'A write with no `value` and no `delete`.', design: '14' });
  t.equal(must(await store.get('key'), READ).revision, null, 'The two calls wrote nothing.');
}, { design: '14' });

storageTest('incorrect-arguments', 'A call with an unknown scope, with a key that is not permitted, or with `key` and `prefix` together is `invalid_request`', async (store, t, ctx) => {
  expectRefusal(t, await call(ctx, READ, { id: store.id, scope: 'owner', key: store.key('key') }), { codes: ['invalid_request'], what: 'A read with the scope "owner".', design: '14' });
  expectRefusal(t, await call(ctx, WRITE, { id: store.id, scope: 'owner', key: store.key('key'), value: 1 }), { codes: ['invalid_request'], what: 'A write with the scope "owner".', design: '14' });
  expectRefusal(t, await call(ctx, WRITE, { id: store.id, scope: 'user', value: 1 }), { codes: ['invalid_request'], what: 'A write with no `key`.', design: '14' });
  // One or two of each range of the page "Artifacts", "Files".
  const refused = [0x00, 0x07, 0x1f, 0x7f, 0x80, 0x9f, 0x2028, 0x2029, 0x061c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069];
  for (const [key, why] of [['', 'an empty key'], ...refused.map(code => [store.key(`a${String.fromCodePoint(code)}b`), `a key with the character U+${code.toString(16).toUpperCase().padStart(4, '0')}`])]) {
    expectRefusal(t, await call(ctx, WRITE, { id: store.id, scope: 'user', key, value: 1 }), { codes: ['invalid_request'], what: `A write with ${why}.`, design: '14' });
  }
  for (const more of [{ prefix: store.key('') }, { limit: 1 }, { cursor: store.key('a') }]) expectRefusal(t, await call(ctx, READ, { id: store.id, scope: 'user', key: store.key('key'), ...more }), { codes: ['invalid_request'], what: `A read with \`key\` and \`${Object.keys(more)[0]}\`.`, design: '14' });
}, { design: '14' });

storageTest('unknown-artifact', 'A call for an artifact that is not there is `not_found`', async (store, t, ctx) => {
  const id = `${ctx.metadata.artifacts}conformance-no-such-artifact-${runId}`;
  expectRefusal(t, await call(ctx, READ, { id, scope: 'user', key: 'key' }), { codes: ['not_found'], what: `${READ} for an \`id\` that the home does not have.`, design: '14' });
  expectRefusal(t, await call(ctx, WRITE, { id, scope: 'user', key: 'key', value: 1 }), { codes: ['not_found'], what: `${WRITE} for an \`id\` that the home does not have.`, design: '14' });
}, { design: '14' });

storageTest('published-schema', 'Each result of the storage tools agrees with the published output schema', async (store, t) => {
  const examine = async (tool, got, what) => {
    const checked = await validateToolResult(tool, got.result.structured, { isError: got.result.isError });
    t.ok(checked.valid, `${what}: the structured content agrees with ${checked.schema}. ${checked.problems.map(item => `${item.path} ${item.message}`).join('; ')}`.trim());
  };
  await examine(READ, await store.get('not-there'), 'A read of a key that is not there');
  await examine(WRITE, await store.write('key', { value: { a: 1 } }), 'A write');
  await examine(READ, await store.get('key'), 'A read');
  await examine(READ, await store.list({ limit: 1 }), 'A list');
  await examine(WRITE, await store.write('key', { value: 2, if_revision: null }), 'A conflict');
  await examine(WRITE, await store.write('key', { value: 2, delete: true }), 'A call that is not correct');
  await examine(WRITE, await store.write('key', { delete: true }), 'A delete');
}, { design: '15' });

storageTest('not-a-part-of-a-version', 'The stored data belongs to the artifact, and a new version does not change it', async (store, t, ctx) => {
  const before = must(await store.write('key', { value: 'stays' }), WRITE);
  const { version } = must(await call(ctx, 'artifact_describe', { id: store.id }), 'artifact_describe');
  must(await call(ctx, 'artifact_edit', { id: store.id, base_version: version, message: 'A new version', changes: [{ op: 'write', path: `note-${count}.txt`, content: `A file. ${store.prefix}\n` }] }), 'artifact_edit');
  const after = must(await store.get('key'), READ);
  t.equal([after.value, after.revision], ['stays', before.revision], 'The value and its revision are the same after an edit.');
  const now = must(await call(ctx, 'artifact_describe', { id: store.id }), 'artifact_describe');
  must(await store.write('key', { value: 'again' }), WRITE);
  t.equal(must(await call(ctx, 'artifact_describe', { id: store.id }), 'artifact_describe').version, now.version, 'A write to the storage makes no version.');
}, { needs: ['create'] });

storageTest('not-in-a-bundle', 'The stored data is not in a bundle', async (store, t, ctx) => {
  const secret = `conformance-stored-${Math.random().toString(36).slice(2)}`;
  must(await store.write('marker', { value: secret }), WRITE);
  must(await store.write('marker', { value: secret }, { scope: 'shared' }), WRITE);
  const got = must(await call(ctx, 'artifact_export', { id: store.id, versions: 'all' }), 'artifact_export');
  const response = await download(ctx, got.url, { what: 'The link of the bundle' });
  if (response.status !== 200) throw new Error(`The link of the bundle answered with status ${response.status}. Expected 200.`);
  const bundle = readBundle(new Uint8Array(response.bytes));
  if (bundle.entries.length === 0) throw new Error(`The suite could not read the bundle: ${bundle.problems[0]?.message ?? 'it has no entry'}`);
  t.equal(bundle.problems.filter(problem => problem.code === 'unknown-entry').map(problem => problem.entry), [], 'The bundle has no entry for the stored data.');
  const texts = [JSON.stringify(bundle.manifest), JSON.stringify(bundle.history), ...[...bundle.files, ...Object.values(bundle.versions).flat()].map(file => Buffer.from(file.bytes ?? []).toString('latin1'))];
  t.ok(!texts.some(text => text.includes(secret) || text.includes(store.key('marker'))), 'No file of the bundle has the stored value or its key.');
}, { design: '10' });

storageTest('not-declared', 'A call for an artifact that does not declare `storage` is `unsupported`', async (store, t, ctx) => {
  const kind = Object.hasOwn(ctx.kinds, 'page') ? 'page' : 'slides';
  const made = await ctx.newArtifact({ kind, title: 'Conformance suite: no storage', files: [{ path: 'index.html', text: '<!doctype html>\n<html lang="en"><head><title>No storage</title></head><body><section id="one"><h1>No storage</h1></section></body></html>\n' }] });
  for (const scope of ['user', 'shared']) {
    expectRefusal(t, await call(ctx, READ, { id: made.id, scope, key: 'key' }), { codes: ['unsupported'], what: `${READ} in \`${scope}\` for an artifact with no \`storage\` in its capabilities.`, design: '16, item 42' });
    expectRefusal(t, await call(ctx, WRITE, { id: made.id, scope, key: 'key', value: 1 }), { codes: ['unsupported'], what: `${WRITE} in \`${scope}\` for an artifact with no \`storage\` in its capabilities.`, design: '16, item 42' });
  }
}, { needs: ['create'], design: '16' });

storageTest('removed-from-the-capabilities', 'After an edit removes `storage` from the capabilities, a call is `unsupported`', async (store, t, ctx) => {
  const made = await ctx.newArtifact({ kind: Object.hasOwn(ctx.kinds, 'page') ? 'page' : 'slides', capabilities: ['storage'], title: 'Conformance suite: storage, then none', files: [{ path: 'index.html', text: '<!doctype html>\n<html lang="en"><head><title>Storage</title></head><body><section id="one"><h1>Storage</h1></section></body></html>\n' }] });
  must(await call(ctx, WRITE, { id: made.id, scope: 'user', key: 'key', value: 1 }), WRITE);
  must(await call(ctx, WRITE, { id: made.id, scope: 'user', key: 'key', delete: true }), WRITE);
  must(await call(ctx, 'artifact_edit', { id: made.id, base_version: made.version, capabilities: [], message: 'No storage' }), 'artifact_edit');
  expectRefusal(t, await call(ctx, READ, { id: made.id, scope: 'user', key: 'key' }), { codes: ['unsupported'], what: `${READ} when the current version does not declare \`storage\`.`, design: '16, item 42' });
  expectRefusal(t, await call(ctx, WRITE, { id: made.id, scope: 'user', key: 'key', value: 2 }), { codes: ['unsupported'], what: `${WRITE} when the current version does not declare \`storage\`.`, design: '16, item 42' });
}, { needs: ['create'], design: '16' });

// ---------- who has access ----------

storageTest('no-sign-in', 'A read and a write with no access token get HTTP status 401', async (store, t) => {
  for (const scope of ['user', 'shared']) {
    const wrote = await store.write('no-token', { value: 1 }, { scope, as: 'none' });
    t.equal(wrote.status, 401, `A write in \`${scope}\` with no token gets status 401 (pages "Access" and "Page runtime").`);
    t.equal(must(await store.get('no-token', { scope }), READ).revision, null, `The call with no token wrote nothing in \`${scope}\`.`);
  }
});

const describeAs = (ctx, id, user) => call(ctx, 'artifact_describe', { id }, user);

storageTest('shared-needs-a-role', 'The home refuses a `shared` write by a person who has no role on the artifact', async (store, t, ctx) => {
  const seen = await describeAs(ctx, store.id, 'b');
  if (seen.ok) return t.untestable('The second person can open this artifact, and the specification does not say if such a person has a role. The suite needs an artifact that the second person cannot open.');
  for (const fields of [{ value: 'by a stranger' }, { delete: true }]) {
    expectRefusal(t, await store.write('stranger', fields, { scope: 'shared', as: 'b' }), { codes: ['not_found', 'forbidden'], what: `A \`shared\` ${fields.delete ? 'delete' : 'write'} by a person who cannot open the artifact.`, design: '9' });
  }
  expectRefusal(t, await store.get('stranger', { scope: 'shared', as: 'b' }), { codes: ['not_found'], what: 'A `shared` read by a person who cannot open the artifact.', design: '9 and 7.7' });
  t.equal(must(await store.get('stranger', { scope: 'shared' }), READ).revision, null, 'The calls of that person wrote nothing.');
  return undefined;
}, { needs: ['second-user'] });

/** Two people who can open one artifact: only --artifact can give that, because the protocol has no tool to share. */
async function sharedStore(ctx) {
  if (ctx.givenArtifact) {
    const [a, b] = [await describeAs(ctx, ctx.givenArtifact, 'a'), await describeAs(ctx, ctx.givenArtifact, 'b')];
    if (a.ok && b.ok) {
      if (!declaresStorage(a.body)) return stopAsUntestable(NOT_DECLARED);
      return storageOf(ctx, { id: ctx.givenArtifact });
    }
  }
  return stopAsUntestable('The suite has no artifact that the two persons can open: the protocol has no tool that shares an artifact. Share an artifact with the second person in the interface of the home, and give it with --artifact <id>.');
}

const twoPeople = (name, title, check) => defineTest({
  name: `home/runtime/storage/${name}`,
  title,
  design: '9',
  needs: ['user', 'second-user', ...TOOLS],
  async run(ctx, t) {
    const store = await sharedStore(ctx);
    try {
      return await check(store, t, ctx);
    } finally {
      await store.cleanUp();
    }
  },
});

twoPeople('user-data-of-one-person', 'The `user` data of a person is not there for a different person', async (store, t) => {
  for (const [one, other] of [['a', 'b'], ['b', 'a']]) {
    const key = `private-${one}`;
    must(await store.write(key, { value: `of ${one}` }, { as: one }), WRITE);
    const got = must(await store.get(key, { as: other }), READ);
    t.equal([got.value, got.revision], [null, null], `The key that user ${one} wrote is not there for user ${other}.`);
    t.ok(!keysOf(must(await store.list({ as: other }), READ)).includes(store.key(key)), `The list of user ${other} does not have the key of user ${one}.`);
  }
});

twoPeople('user-data-is-not-changed-by-others', 'A write or a delete by a different person does not change the `user` data of a person', async (store, t) => {
  must(await store.write('key', { value: 'of a' }, { as: 'a' }), WRITE);
  must(await store.write('key', { value: 'of b' }, { as: 'b' }), WRITE);
  t.equal(must(await store.get('key', { as: 'a' }), READ).value, 'of a', 'The value of user a did not change when user b wrote the same key.');
  must(await store.write('key', { delete: true }, { as: 'b' }), `${WRITE} with delete`);
  t.equal(must(await store.get('key', { as: 'a' }), READ).value, 'of a', 'The value of user a is there after user b deleted the same key.');
});

twoPeople('shared-data-for-all', 'Each person who can open the artifact reads the `shared` data', async (store, t) => {
  must(await store.write('key', { value: 'for all' }, { scope: 'shared', as: 'a' }), WRITE);
  t.equal(must(await store.get('key', { scope: 'shared', as: 'b' }), READ).value, 'for all', 'User b reads the value that user a wrote.');
});

twoPeople('public-is-no-role', 'A `shared` write or delete by a person who can open the artifact only because it is public is `forbidden`', async (store, t, ctx) => {
  if (ctx.userBRole === 'given') return t.skip('The run has "--user-b-role given", so user b can write the `shared` data.');
  if (must(await describeAs(ctx, store.id, 'b'), 'artifact_describe').access?.role !== 'viewer') return t.untestable('User b has a role other than `viewer` on the artifact of --artifact.');
  must(await store.write('shared', { value: 'of a' }, { scope: 'shared', as: 'a' }), WRITE);
  const wrote = await store.write('shared', { value: 'of b' }, { scope: 'shared', as: 'b' });
  if (wrote.ok && ctx.userBRole === null) return t.untestable('User b could write. That is correct only if the owner gave user b a role, and the role `viewer` in `access` does not tell that. Use "--user-b-role none" if the person can open the artifact only because it is public.');
  expectRefusal(t, wrote, { codes: ['forbidden'], what: 'A `shared` write by a person who has no role.', design: '9' });
  expectRefusal(t, await store.write('shared', { delete: true }, { scope: 'shared', as: 'b' }), { codes: ['forbidden'], what: 'A `shared` delete by a person who has no role.', design: '9' });
  t.equal(must(await store.get('shared', { scope: 'shared' }), READ).value, 'of a', 'The value did not change.');
  return undefined;
});

// ---------------------------------------------------------------------------------------------
// The home as the host of a page
// ---------------------------------------------------------------------------------------------

const hostTest = (name, title, check, design = '9') => defineTest({
  name: `home/runtime/host/${name}`,
  title,
  design,
  needs: PROBE_NEEDS,
  timeoutMs: 240_000,
  run: async (ctx, t) => check(t, await observation(ctx), ctx),
});

hostTest('initialize', 'The home answers `artifact/initialize` of a page in 3 seconds, with a correct result', (t, seen) => judgeItem(t, seen, 'runtime-initialize'));
hostTest('unknown-method', 'The home answers a method that is not in the closed set with the error -32601', (t, seen) => judgeItem(t, seen, 'runtime-unknown-method'));
hostTest('tools-call', 'The home does not serve `tools/call` from the frame of an artifact', (t, seen) => judgeItem(t, seen, 'runtime-tools-call'));
hostTest('storage-get', 'The home answers `storage/get` with two nulls for an absent key, or with `not_given`', (t, seen) => judgeItem(t, seen, 'runtime-storage-get'), '14');
hostTest('unknown-capability', 'The home ignores the name of a capability that it does not know: it does not give it, and the reason is `not_supported`', (t, seen) => judgeItem(t, seen, 'runtime-unknown-capability'));
hostTest('other-window', 'The home ignores a message that comes from a window that is not the frame of the artifact', (t, seen) => judgeItem(t, seen, 'runtime-other-window'));
hostTest('response-only-to-frame', 'The home sends the response only to the window of the frame that sent the request', (t, seen) => {
  if (seen.isTop) return t.untestable('The content of the artifact is not in a frame.');
  const { channel } = seen;
  if (!isObject(channel) || typeof channel.answered !== 'boolean') return t.untestable(`The suite could not listen in the windows around the frame. ${channel?.problem ?? ''}`);
  if (channel.others.length > 0) return t.fail(`The response to \`artifact/initialize\` also came to ${channel.others.join(' and ')}.`);
  if (!channel.answered) return t.untestable('The page got no response to `artifact/initialize`. See the test home/runtime/host/initialize.');
  return t.ok(true, 'The page got the response. No window around the frame and no different frame got it.');
});
hostTest('incorrect-params', 'The home answers incorrect params with the error -32602 and `data.code` "invalid_request"', (t, seen) => judgeItem(t, seen, 'runtime-incorrect-params'), '15');

/** The result of artifact/initialize that the page got, or a stop. */
function initializeResult(seen) {
  const answer = seen.result?.runtime?.initialize;
  if (!isObject(answer) || answer.outcome !== 'result' || !isObject(answer.result)) stopAsUntestable('The page got no result of `artifact/initialize`. See the test home/runtime/host/initialize.');
  return answer.result;
}

hostTest('only-declared-capabilities', 'The home gives only capabilities that the descriptor of the shown version declares', (t, seen) => {
  const { capabilities, reasons } = initializeResult(seen);
  const declared = Array.isArray(seen.descriptor?.capabilities) ? seen.descriptor.capabilities : [];
  const other = ['model', 'storage'].filter(name => !declared.includes(name));
  if (other.length === 0) return t.untestable('The artifact declares `model` and `storage`, so there is no capability that the home must not give.');
  for (const name of other) {
    t.ok((capabilities?.[name] ?? null) === null, `The home does not give "${name}", which the descriptor does not declare.`);
    t.ok(['not_declared', 'not_supported'].includes(reasons?.[name]), `The reason for "${name}" is \`not_declared\` (or \`not_supported\`, when the home does not have it at all).`);
  }
  return undefined;
}, '15');

hostTest('no-user-without-sign-in', 'A page that a person opens with no sign-in gets `user` null and no scope of `storage`', (t, seen) => {
  const { capabilities, reasons, user } = initializeResult(seen);
  t.equal(user, null, '`user` is null. The browser of the suite did not sign in.');
  const scopes = capabilities?.storage?.scopes;
  t.ok(!(Array.isArray(scopes) && scopes.includes('user')), 'The home does not give the scope `user` to a person who is not signed in.');
  // Page "Page runtime", "Scopes": neither scope without sign-in, and the reason is `sign_in_required`.
  t.ok((capabilities?.storage ?? null) === null, `The \`storage\` capability is null: the home gives no scope, also not \`shared\`, to a person who is not signed in (page "Page runtime", "Scopes").${Array.isArray(scopes) ? ` The home gave the scopes ${JSON.stringify(scopes).slice(0, 100)}.` : ''}`);
  if (declaresStorage(seen.descriptor) && (capabilities?.storage ?? null) === null) {
    t.ok(['sign_in_required', 'not_supported'].includes(reasons?.storage), `The reason for \`storage\` is \`sign_in_required\` (or \`not_supported\`, when the home does not have it at all). It is ${JSON.stringify(reasons?.storage ?? null).slice(0, 80)}.`);
  }
}, '16');
