// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// artifact_create and artifact_list (page "Operations").

import { TestStop } from '../../lib/runner.mjs';
import { toolFailure } from '../../lib/session.mjs';
import { mediaTypeOf } from '../../lib/bundle.mjs';
import {
  baseOf, basesOf, call, describe, edit, expectError, expectSuccess, fileOf, history, limitOf, marker, mustEdit, needSuccess,
  pathsOf, readBytes, sha256, test, upload, workspace,
} from './support/operations.mjs';

const BINARY = Buffer.from([0xff, 0xd8, 0x00, 0x81]);

/** The arguments of a correct artifact_create. `more` replaces or adds fields, and `files` adds files. */
function argsFor(ctx, { files = [], ...more } = {}) {
  const base = baseOf(ctx);
  return { title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: base.entry, content: base.text(marker()) }, ...files], ...more };
}

const create = (ctx, args, user) => call(ctx, 'artifact_create', args, user);

// ---------------------------------------------------------------------------------------------
// artifact_create
// ---------------------------------------------------------------------------------------------

test('home/create/result', 'artifact_create gives the descriptor of the new artifact, and its "id" is an address of the home', '7.4', ['create'], async (ctx, t) => {
  const args = argsFor(ctx, { files: [{ path: 'data/a.txt', content: 'a\n' }] });
  const body = expectSuccess(t, await create(ctx, args), 'artifact_create');
  if (body === null) return;
  for (const field of ['title', 'kind', 'entry']) t.equal(body[field], args[field], `"${field}" is that of the call`);
  t.equal(pathsOf(body), [args.entry, 'data/a.txt'].sort(), '"files" has the files of the call');
  t.ok(typeof body.id === 'string' && typeof ctx.metadata.artifacts === 'string' && body.id.startsWith(ctx.metadata.artifacts) && body.id.length > ctx.metadata.artifacts.length, `"id" starts with "artifacts" of the home metadata (${ctx.metadata.artifacts}). It is ${body.id}.`);
  t.equal((await describe(ctx, body.id)).version, body.version, 'artifact_describe finds the artifact at that "id"');
});

test('home/create/owner', 'The caller becomes the owner', '7.4', ['create'], async (ctx, t) => {
  const body = expectSuccess(t, await create(ctx, argsFor(ctx)), 'artifact_create');
  if (body !== null) t.equal(body.access?.role, 'owner', '"access.role" of the result is "owner"');
});

test('home/create/first-version', 'A new artifact has one version, with the message of the call', '4.3, 7.4', ['create'], async (ctx, t) => {
  const body = expectSuccess(t, await create(ctx, argsFor(ctx, { message: 'The first version' })), 'artifact_create with "message"');
  if (body === null) return;
  const { versions, next } = await history(ctx, body.id);
  t.equal(versions.map(record => record.version), [body.version], 'The history has one record');
  t.ok(next === undefined, 'There is no "next"');
  t.equal({ parent: versions[0]?.parent, message: versions[0]?.message }, { parent: null, message: 'The first version' }, 'The record has no parent, and has the message of the call');
});

test('home/create/default-message', 'When the call has no "message", the home writes one', '7.4', ['create'], async (ctx, t) => {
  const body = expectSuccess(t, await create(ctx, argsFor(ctx)), 'artifact_create with no "message"');
  if (body === null) return;
  const { message } = (await history(ctx, body.id)).versions[0] ?? {};
  t.ok(typeof message === 'string' && message.trim() !== '', `The record has a message. It is ${JSON.stringify(message)}.`);
});

test('home/create/file-forms', 'A file can have text, base64 and the optional "op": "write"', '7.4', ['create'], async (ctx, t) => {
  const body = expectSuccess(t, await create(ctx, argsFor(ctx, {
    files: [{ op: 'write', path: 'a.txt', content: 'a\n' }, { path: 'b.bin', content: BINARY.toString('base64'), encoding: 'base64' }, { path: 'c.txt', content: 'c\n', encoding: 'utf8' }],
  })), 'artifact_create with three forms of a file');
  if (body === null) return;
  t.equal(fileOf(body, 'b.bin')?.sha256, sha256(BINARY), 'The base64 file has the decoded bytes');
  t.equal((await readBytes(ctx, body.id, 'a.txt')).toString(), 'a\n', 'The file with "op": "write" has its text');
  t.equal((await readBytes(ctx, body.id, 'c.txt')).toString(), 'c\n', 'The file with "encoding": "utf8" has its text');
});

test('home/create/capabilities', 'artifact_create keeps the capabilities of the call', '4.2, 7.4', ['create'], async (ctx, t) => {
  const body = expectSuccess(t, await create(ctx, argsFor(ctx, { capabilities: ['storage'] })), 'artifact_create with "capabilities"');
  if (body !== null) t.equal(body.capabilities, ['storage'], '"capabilities" of the result is the list of the call');
});

// The kinds for which a call can omit "entry" (page "Operations", artifact_create). The default is index.html.
const DEFAULT_ENTRY_KINDS = ['page', 'slides'];

test('home/create/default-entry', 'With no "entry", the entry is index.html', '7.4, 14.8', ['create'], async (ctx, t) => {
  const kind = DEFAULT_ENTRY_KINDS.find(name => Array.isArray(ctx.kinds[name]) && ctx.kinds[name].includes('text/html'));
  if (kind === undefined) return t.skip('The home lists neither `page` nor `slides` with the deck form. Only these kinds have a default entry.');
  const word = marker();
  const html = `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>${word}</title></head>\n<body>\n<section id="one"><h1>${word}</h1></section>\n</body>\n</html>\n`;
  const body = expectSuccess(t, await create(ctx, { title: word, kind, files: [{ path: 'a.html', content: html }, { path: 'index.html', content: html }] }), `artifact_create of the kind "${kind}" with no "entry"`);
  if (body !== null) t.equal(body.entry, 'index.html', '"entry" of the result is "index.html"');
});

test('home/create/default-entry-not-there', 'For `page` and `slides`, a call with no "entry" and no file index.html is invalid_edit', '7.4, 16', ['create'], async (ctx, t) => {
  const kinds = DEFAULT_ENTRY_KINDS.filter(name => Array.isArray(ctx.kinds[name]) && ctx.kinds[name].includes('text/html'));
  if (kinds.length === 0) return t.skip('The home lists neither `page` nor `slides` with the deck form. Only these kinds have a default entry.');
  for (const kind of kinds) {
    const result = await create(ctx, { title: `Conformance ${marker()}`, kind, files: [{ path: 'notes.txt', content: 'no entry\n' }] });
    expectError(t, result, 'invalid_edit', `artifact_create of the kind "${kind}" with no "entry" and no index.html`);
  }
});

test('home/create/entry-necessary', 'For a kind that is not `page` or `slides`, a call with no "entry" is invalid_request', '7.4, 16', ['create'], async (ctx, t) => {
  const bases = basesOf(ctx, { freeEntry: true });
  if (bases.length === 0) return t.skip('The home lists no kind, other than `page` and `slides`, that the suite can make from text.');
  for (const base of bases) {
    const result = await create(ctx, { title: `Conformance ${marker()}`, kind: base.kind, files: [{ path: base.entry, content: base.text(marker()) }] });
    expectError(t, result, 'invalid_request', `artifact_create of the kind "${base.kind}" with no "entry"`);
  }
});

test('home/create/entry-not-in-files', 'When "files" does not have the entry file, the error is invalid_edit with the rule K-ENTRY-1', '5.1, 7.4', ['create'], async (ctx, t) => {
  const base = baseOf(ctx);
  expectError(t, await create(ctx, { title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: 'notes.txt', content: 'no entry\n' }] }), 'invalid_edit', 'artifact_create with no entry file', { rule: 'K-ENTRY-1' });
});

test('home/create/unknown-kind', 'A kind that the home does not list is unsupported', '5.5, 7.4', ['create'], async (ctx, t) => {
  for (const kind of ['conformance-kind', 'com.example/conformance-kind']) expectError(t, await create(ctx, argsFor(ctx, { kind })), 'unsupported', `artifact_create of the kind "${kind}"`);
});

test('home/create/unknown-kind-and-base', 'A custom kind is unsupported when the home lists neither the kind nor its base', '15.11', ['create'], async (ctx, t) => {
  expectError(t, await create(ctx, argsFor(ctx, { kind: 'com.example/conformance-kind', base: 'conformance-kind' })), 'unsupported', 'artifact_create of a custom kind with a base that the home does not list');
});

test('home/create/format-not-listed', 'An entry format that the home does not list for the kind is unsupported', '5.5, 7.4', ['create'], async (ctx, t) => {
  const base = baseOf(ctx, { freeEntry: true, notCode: true });
  expectError(t, await create(ctx, { title: `Conformance ${marker()}`, kind: base.kind, entry: 'entry.css', files: [{ path: 'entry.css', content: 'a {}\n' }] }), 'unsupported', `artifact_create of the kind "${base.kind}" with a .css file as the entry`);
});

test('home/create/base-of-standard-kind', '"base" with a standard kind is invalid_request', '4.2, 7.4', ['create'], async (ctx, t) => {
  const base = baseOf(ctx);
  expectError(t, await create(ctx, argsFor(ctx, { base: base.kind })), 'invalid_request', `artifact_create of the kind "${base.kind}" with "base"`);
});

test('home/create/invalid-title', 'A title that does not obey the rules is invalid_request', '4.2, 7.4', ['create'], async (ctx, t) => {
  for (const [title, why] of [[undefined, 'no title'], ['', 'an empty title'], ['  ', 'a title of only white space'], ['x'.repeat(201), 'a title of 201 characters'], ['a\nb', 'a title with a line end'], ['a\u202eb', 'a title with a character that changes the direction of text'], [7, 'a title that is a number']]) {
    expectError(t, await create(ctx, argsFor(ctx, { title })), 'invalid_request', `artifact_create with ${why}`);
  }
});

test('home/create/invalid-arguments', 'A mandatory argument that is not there, or an argument with an incorrect format, is invalid_request', '7.4, 7.7', ['create'], async (ctx, t) => {
  const args = argsFor(ctx);
  for (const [change, why] of [
    [{ kind: undefined }, 'no "kind"'], [{ files: undefined }, 'no "files"'], [{ files: [] }, 'an empty "files"'], [{ files: 'a' }, '"files" that is not a list'],
    [{ message: 'x'.repeat(201) }, 'a "message" of 201 characters'], [{ message: '  ' }, 'a "message" of only white space'],
    [{ files: [{ path: 'a.txt' }] }, 'a file with no content'], [{ files: [...args.files, args.files[0]] }, 'two items of "files" with the same path'], [{ agent: { client: 'Assistant A' } }, 'an "agent" with no "provider"'], [{ capabilities: 'storage' }, '"capabilities" that is not a list'],
    [{ entry: '../a.md' }, 'an "entry" that is not a valid path'],
  ]) expectError(t, await create(ctx, { ...args, ...change }), 'invalid_request', `artifact_create with ${why}`);
});

test('home/create/invalid-file', 'A file that does not obey the rules of artifact_edit is invalid_edit', '4, 7.4', ['create'], async (ctx, t) => {
  for (const [files, why] of [
    [[{ path: '../a.txt', content: 'a' }], 'a path with ".."'], [[{ path: 'a\u202e.txt', content: 'a' }], 'a path with a character that changes the direction of text'],
    [[{ path: 'a.bin', content: '***', encoding: 'base64' }], 'content that is not base64'],
    [[{ path: 'a.txt', content: 'a' }, { path: 'A.txt', content: 'b' }], 'two paths that are different only by case'], [[{ path: 'a', content: 'a' }, { path: 'a/b.txt', content: 'b' }], 'a path that is a file and a folder'],
  ]) expectError(t, await create(ctx, argsFor(ctx, { files })), 'invalid_edit', `artifact_create with ${why}`);
});

test('home/create/fetch-host-not-listed', 'A file with "url" from a host that is not in "fetch_hosts" is unsupported', '7.2, 7.4', ['create'], async (ctx, t) => {
  expectError(t, await create(ctx, argsFor(ctx, { files: [{ path: 'a.txt', url: 'https://not-listed.invalid/a.txt' }] })), 'unsupported', 'artifact_create with a file from https://not-listed.invalid');
});

test('home/create/limit-inline-bytes', 'A "content" of artifact_create that is larger than "max_inline_bytes" is too_large', '6, 7.4', ['create'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_inline_bytes');
  if (limit > 16 * 1024 * 1024) return t.untestable(`"max_inline_bytes" is ${limit}. The suite sends a maximum of 16 MiB in one call.`);
  expectError(t, await create(ctx, argsFor(ctx, { files: [{ path: 'big.txt', content: 'a'.repeat(limit + 1) }] })), 'too_large', `artifact_create with a "content" of ${limit + 1} bytes`);
}, 120_000);

test('home/create/new-id-each-time', 'Two equal calls of artifact_create make two artifacts', '4, 7.4', ['create'], async (ctx, t) => {
  const args = argsFor(ctx);
  const one = needSuccess(await create(ctx, args), 'artifact_create');
  const two = expectSuccess(t, await create(ctx, args), 'The second artifact_create with the same arguments');
  if (two === null) return;
  t.ok(one.id !== two.id, 'The two artifacts have different identifiers');
});

// ---------------------------------------------------------------------------------------------
// artifact_list
// ---------------------------------------------------------------------------------------------

test('home/create/limit-files', 'An artifact_create with more files than "max_files" is too_large', '6, 7.4', ['create'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_files');
  if (limit > 5000) return t.untestable(`"max_files" is ${limit}. The suite sends a maximum of 5001 files in one call.`);
  const files = Array.from({ length: limit }, (_, index) => ({ path: `many/f${index}.txt`, content: `${index}\n` }));
  expectError(t, await create(ctx, argsFor(ctx, { files })), 'too_large', `artifact_create with ${limit + 1} files`);
}, 180_000);

test('home/create/limit-artifact-bytes', 'An artifact_create with more bytes than "max_artifact_bytes" is too_large', '6, 7.4', ['create', 'upload'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_artifact_bytes');
  const each = Math.min(limitOf(ctx, 'max_file_bytes'), limit);
  const most = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(ctx.origin).hostname) ? 70 * 1024 * 1024 : 20 * 1024 * 1024;
  if (limit + each > most) return t.untestable(`"max_artifact_bytes" is ${limit}. The suite sends a maximum of ${most} bytes for this test.`);
  const count = Math.ceil(limit / each) + (limit % each === 0 ? 1 : 0);
  if (count + 1 > limitOf(ctx, 'max_files')) return t.untestable('"max_files" and "max_file_bytes" do not permit an artifact of "max_artifact_bytes".');
  const files = [];
  for (let index = 0; index < count; index += 1) files.push({ path: `part${index}.txt`, upload: (await upload(ctx, Buffer.alloc(each, 0x61 + (index % 26)))).upload });
  expectError(t, await create(ctx, argsFor(ctx, { files })), 'too_large', `artifact_create with more than ${limit} bytes in all, and no file that is larger than "max_file_bytes"`);
}, 600_000);

/**
 * The items of artifact_list, from as many pages as necessary, up to a limit.
 * enough(items) can stop the reading. -> { items, complete }
 */
async function listAll(ctx, args = {}, { user = 'a', enough = () => false } = {}) {
  const items = [];
  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 100; page += 1) {
    const body = needSuccess(await call(ctx, 'artifact_list', { ...args, ...(cursor === undefined ? {} : { cursor }) }, user), 'artifact_list');
    if (!Array.isArray(body.items)) throw new Error('artifact_list gave no list "items".');
    items.push(...body.items);
    if (body.next === undefined) return { items, complete: true };
    if (enough(items)) return { items, complete: false };
    if (cursors.has(body.next)) throw new Error('artifact_list gave the same "next" two times, so its pages have no end.');
    cursors.add(body.next);
    cursor = body.next;
  }
  throw new TestStop('untestable', 'artifact_list has more than 100 pages. The suite stopped.');
}

const has = (items, id) => items.some(item => item?.id === id);

test('home/list/item', 'artifact_list has an artifact of the caller, with the fields of the specification', '7.4', ['list', 'create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const { items } = await listAll(ctx, {}, { enough: list => has(list, ws.id) });
  const item = items.find(entry => entry?.id === ws.id);
  t.ok(item !== undefined, 'The list has the artifact that the caller made');
  if (item === undefined) return;
  const descriptor = await describe(ctx, ws.id);
  for (const field of ['title', 'kind', 'updated', 'access']) t.equal(item[field], descriptor[field], `"${field}" of the item is that of the descriptor`);
  t.equal(item.entry_type, mediaTypeOf(ws.entry, await readBytes(ctx, ws.id, ws.entry)), '"entry_type" is the media type of the entry file');
});

test('home/list/newest-change-first', 'The artifact with the newest change is first', '7.4', ['list', 'create'], async (ctx, t) => {
  const one = await workspace(ctx, { create: true });
  await new Promise(resolve => setTimeout(resolve, 1100)); // a time of the home can have whole seconds only
  const two = await workspace(ctx, { create: true });
  const order = async () => {
    const { items } = await listAll(ctx, {}, { enough: list => has(list, one.id) && has(list, two.id) });
    const times = items.map(item => Date.parse(item?.updated));
    for (let index = 1; index < times.length; index += 1) if (!(times[index - 1] >= times[index])) return `"updated" of the item ${index + 1} is after that of the item before it`;
    return items.map(item => item.id).filter(id => id === one.id || id === two.id);
  };
  t.equal(await order(), [two.id, one.id], 'The artifact that was made last comes before the other');
  await new Promise(resolve => setTimeout(resolve, 1100));
  await mustEdit(ctx, one, { changes: [{ op: 'write', path: 'a.txt', content: 'a\n' }] });
  t.equal(await order(), [one.id, two.id], 'After an edit of the other artifact, that one comes first');
});

test('home/list/query', '"query" gives the artifacts with that text in the title, and case has no effect', '7.4', ['list', 'create'], async (ctx, t) => {
  const word = marker();
  const ws = await workspace(ctx, { create: true, title: `Report ${word} end` });
  const other = await workspace(ctx, { create: true, title: 'A different artifact' });
  for (const query of [word, word.toUpperCase()]) {
    const { items } = await listAll(ctx, { query });
    t.ok(has(items, ws.id), `With the query ${JSON.stringify(query)}, the list has the artifact`);
    t.ok(!has(items, other.id), `With the query ${JSON.stringify(query)}, the list does not have an artifact without that text`);
  }
});

test('home/list/query-is-text', 'The characters of "query" have no other meaning', '7.4', ['list', 'create'], async (ctx, t) => {
  const word = marker();
  const ws = await workspace(ctx, { create: true, title: `100%_${word}` });
  const other = await workspace(ctx, { create: true, title: `100xy${word}` });
  const { items } = await listAll(ctx, { query: `100%_${word}` });
  t.ok(has(items, ws.id), 'The list has the artifact whose title has the characters "%" and "_"');
  t.ok(!has(items, other.id), 'The list does not have an artifact that has other characters at their positions');
});

test('home/list/query-no-result', 'A "query" that no title has gives an empty list', '7.4', ['list'], async (ctx, t) => {
  const body = expectSuccess(t, await call(ctx, 'artifact_list', { query: marker() }), 'artifact_list with a query that no artifact has');
  if (body !== null) t.equal({ items: body.items, next: body.next }, { items: [], next: undefined }, 'The list is empty, and there is no "next"');
});

test('home/list/current-title', 'The list has the current title of an artifact', '7.4', ['list', 'create'], async (ctx, t) => {
  const word = marker();
  const ws = await workspace(ctx, { create: true, title: 'Before' });
  needSuccess(await edit(ctx, ws, { title: `After ${word}` }), 'artifact_edit with "title"');
  const { items } = await listAll(ctx, { query: word });
  t.equal(items.find(item => item.id === ws.id)?.title, `After ${word}`, 'A query with the new title finds the artifact, with the new title');
});

test('home/list/pages', 'The pages of the list have no artifact two times', '7.4', ['list', 'create'], async (ctx, t) => {
  const made = [];
  for (let index = 0; index < 3; index += 1) made.push((await workspace(ctx, { create: true })).id);
  const { items, complete } = await listAll(ctx);
  t.ok(complete, 'The last page has no "next"');
  for (const id of made) t.ok(has(items, id), 'The pages together have each artifact that the test made');
  t.equal(new Set(items.map(item => item.id)).size, items.length, 'No artifact is there two times');
});

test('home/list/other-user', 'The list has only the artifacts that the caller can open', '7.4', ['list', 'create', 'second-user'], async (ctx, t) => {
  const word = marker();
  const ws = await workspace(ctx, { create: true, title: `Private ${word}` });
  if (toolFailure(await call(ctx, 'artifact_describe', { id: ws.id }, 'b')) === null) return t.skip('User b can open a new artifact of user a at this home.');
  const { items } = await listAll(ctx, { query: word }, { user: 'b' });
  t.ok(!has(items, ws.id), 'The list of user b does not have an artifact of user a that user b cannot open');
});

test('home/list/invalid-arguments', 'A "query" that is not text is invalid_request', '7.7', ['list'], async (ctx, t) => {
  expectError(t, await call(ctx, 'artifact_list', { query: 5 }), 'invalid_request', 'artifact_list with a "query" that is a number');
});
