// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// artifact_describe, artifact_read, artifact_history and artifact_export, the media types, the stored bytes and the
// rules for a download link (pages "The artifact" and "Operations").

import { MEDIA_TYPES, readBundle, versionIdProblem, limitsFromHome } from '../../lib/bundle.mjs';
import { TestStop } from '../../lib/runner.mjs';
import {
  call, describe, download, edit, expectError, expectExpires, expectOtherOrigin, expectSuccess, expectTime, expectUnchanged,
  fileOf, history, isObject, itemBytes, limitOf, marker, mustEdit, needSuccess, pathsOf, readBytes, sha256, test, utf8,
  waitForEnd, workspace, writeChange,
} from './support/operations.mjs';

const BINARY = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01, 0xc3, 0x28, 0x0a]);
const NO_VERSION = 'pa-no-such-version';

// ---------------------------------------------------------------------------------------------
// artifact_describe and the descriptor
// ---------------------------------------------------------------------------------------------

test('home/describe/current-descriptor', 'artifact_describe gives the descriptor of the current version', '4.2, 7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const changed = await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('a.txt'), content: 'two\n' }] });
  const body = expectSuccess(t, await call(ctx, 'artifact_describe', { id: ws.id }), 'artifact_describe');
  if (body === null) return;
  t.equal(body.id, ws.id, '"id" is the address of the artifact');
  t.equal(body.version, changed.version, '"version" is the current version');
  t.equal(body.spec, ctx.wire, '"spec" is the version of the specification');
  t.equal(body.kind, ws.kind, '"kind" is the kind of the artifact');
  t.equal(body.entry, ws.entry, '"entry" is the path of the entry file');
  t.equal(body.home?.mcp, ctx.metadata.mcp, '"home.mcp" is the MCP endpoint in the home metadata');
});

test('home/describe/access', 'The descriptor has the role of the caller and the permission to export', '3, 4.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const body = await describe(ctx, ws.id);
  t.ok(isObject(body.access), 'The descriptor that a home sends has the field "access"');
  t.ok(['viewer', 'editor', 'owner'].includes(body.access?.role), `"access.role" is "viewer", "editor" or "owner". The home gave ${JSON.stringify(body.access?.role)}.`);
  t.equal(typeof body.access?.export, 'boolean', '"access.export" is true or false');
  t.ok(body.access?.edit_files === undefined || typeof body.access.edit_files === 'boolean', '"access.edit_files" is absent, true or false');
});

test('home/describe/files', 'The descriptor lists each file of the version, with its size and its hash', '4.2', ['artifact'], async (ctx, t) => {
  const bytes = { 'a.txt': utf8('First file.\n'), 'data/b.json': utf8('{"b": 2}\n'), 'blob.bin': BINARY };
  const ws = await workspace(ctx, { files: bytes });
  const body = await describe(ctx, ws.id);
  for (const name of Object.keys(bytes)) {
    const path = ws.p(name);
    const listed = fileOf(body, path);
    t.ok(listed !== undefined, `"files" has an item for "${path}"`);
    if (listed === undefined) continue;
    const stored = await readBytes(ctx, ws.id, path);
    t.equal(listed.size, stored.length, `"size" of "${path}" is the number of bytes that the home gives`);
    t.equal(listed.sha256, sha256(stored), `"sha256" of "${path}" is the hash of the bytes that the home gives`);
  }
  t.equal(new Set(pathsOf(body)).size, pathsOf(body).length, 'No path is there two times');
});

test('home/describe/previous-version', 'artifact_describe with "version" gives the descriptor of that version', '4.2, 7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const first = ws.descriptor;
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('a.txt'), content: 'two\n' }, { op: 'write', path: ws.p('b.txt'), content: 'new\n' }] });
  const body = expectSuccess(t, await call(ctx, 'artifact_describe', { id: ws.id, version: first.version }), 'artifact_describe of the first version');
  if (body === null) return;
  t.equal(body.version, first.version, '"version" is the version of the call');
  t.equal(body.updated, first.updated, '"updated" is the time of that version');
  t.equal(pathsOf(body), pathsOf(first), '"files" has the files of that version');
  t.equal(fileOf(body, ws.p('a.txt'))?.sha256, fileOf(first, ws.p('a.txt'))?.sha256, 'The hash is that of the file in that version');
});

test('home/describe/unknown-version', 'A version that the artifact does not have is not_found, also when its format is incorrect', '4, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const version of [NO_VERSION, '../v1', '']) {
    expectError(t, await call(ctx, 'artifact_describe', { id: ws.id, version }), 'not_found', `artifact_describe with the version ${JSON.stringify(version)}`);
  }
});

test('home/describe/updated', '"updated" is the time in the version record', '4.2, 4.3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const body = await describe(ctx, ws.id);
  expectTime(t, body.updated, '"updated"');
  const record = (await history(ctx, ws.id, { limit: 1 })).versions[0];
  t.equal(record?.version, body.version, 'The newest record is that of the current version');
  t.equal(body.updated, record?.created, '"updated" is equal to "created" of the record');
});

test('home/describe/context-file', 'The descriptor has "context" exactly when the artifact has CONTEXT.md at its top level', '4', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, files: { 'docs/CONTEXT.md': '# Not the context file\n' } });
  t.ok((await describe(ctx, ws.id)).context === undefined, 'A file docs/CONTEXT.md is not the context file, thus there is no "context"');
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: 'CONTEXT.md', content: '# Purpose\n\nA test.\n' }] });
  t.equal((await describe(ctx, ws.id)).context, 'CONTEXT.md', 'With the file CONTEXT.md, "context" is "CONTEXT.md"');
  await mustEdit(ctx, ws, { changes: [{ op: 'delete', path: 'CONTEXT.md' }] });
  t.ok((await describe(ctx, ws.id)).context === undefined, 'After the file is removed, there is no "context"');
});

// ---------------------------------------------------------------------------------------------
// Media types
// ---------------------------------------------------------------------------------------------

// Writes the files (a map from name to bytes) in as many edits as max_files permits and compares each type.
async function checkTypes(ctx, t, cases) {
  const room = Math.max(1, Math.min(25, limitOf(ctx, 'max_files') - 5));
  const ws = await workspace(ctx);
  for (let at = 0; at < cases.length; at += room) {
    const part = cases.slice(at, at + room);
    const changes = [];
    for (const item of part) changes.push(await writeChange(ctx, ws.p(item.name), item.bytes, { id: ws.id }));
    const body = await mustEdit(ctx, ws, { changes }, 'artifact_edit that writes the files of the test');
    for (const item of part) t.equal(fileOf(body, ws.p(item.name))?.type, item.type, `The media type of a file with the name "${item.name}"${item.why ? ` (${item.why})` : ''}`);
    await mustEdit(ctx, ws, { changes: part.map(item => ({ op: 'delete', path: ws.p(item.name) })) }, 'artifact_edit that removes the files of the test');
  }
}

test('home/media-types/table', 'The home gives the media type of the table to each ending', '4.1', ['artifact'], async (ctx, t) => {
  // The K-OOXML checks apply to each Office file, thus a text with such a name is not a valid file.
  const office = ['.docx', '.xlsx', '.pptx'];
  const endings = Object.entries(MEDIA_TYPES).filter(([ending]) => !office.includes(ending));
  await checkTypes(ctx, t, endings.map(([ending, type], index) => ({ name: `f${index}${ending}`, bytes: utf8('text\n'), type })));
  t.note('The endings .docx, .xlsx and .pptx are not in this test, because such a file must also be a valid Office file.');
}, 180_000);

test('home/media-types/longest-ending', 'The longest ending that agrees gives the media type', '4.1', ['artifact'], async (ctx, t) => {
  await checkTypes(ctx, t, [
    { name: 'chart.vl.json', bytes: utf8('{}\n'), type: 'application/vnd.vegalite+json', why: '.vl.json is longer than .json' },
    { name: 'chartvl.json', bytes: utf8('{}\n'), type: 'application/json', why: 'the name does not end with .vl.json' },
    { name: 'page.html.txt', bytes: utf8('x\n'), type: 'text/plain', why: 'only the end of the name counts' },
  ]);
});

test('home/media-types/case', 'The case of the file name has no effect on the media type', '4.1', ['artifact'], async (ctx, t) => {
  await checkTypes(ctx, t, [
    { name: 'A.CSS', bytes: utf8('a{}\n'), type: 'text/css' },
    { name: 'B.Vl.Json', bytes: utf8('{}\n'), type: 'application/vnd.vegalite+json' },
  ]);
});

test('home/media-types/other-ending', 'A file with a different ending is text/plain when its bytes are valid UTF-8, and application/octet-stream if not', '4.1', ['artifact'], async (ctx, t) => {
  await checkTypes(ctx, t, [
    { name: 'a.conformance', bytes: utf8('Grüße\n'), type: 'text/plain', why: 'valid UTF-8' },
    { name: 'Makefile', bytes: utf8('all:\n'), type: 'text/plain', why: 'no ending, valid UTF-8' },
    { name: 'b.conformance', bytes: BINARY, type: 'application/octet-stream', why: 'not valid UTF-8' },
    { name: 'data.md/blob', bytes: BINARY, type: 'application/octet-stream', why: 'the ending of a folder does not count' },
  ]);
});

// ---------------------------------------------------------------------------------------------
// artifact_read
// ---------------------------------------------------------------------------------------------

const contentsOf = body => (Array.isArray(body?.contents) ? body.contents : []);
const contentPaths = body => contentsOf(body).map(item => item?.path).sort();

test('home/read/all-files', 'artifact_read with no "paths" gives each file of the current version', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n', 'data/b.txt': 'b\n', 'blob.bin': BINARY } });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id }), 'artifact_read');
  if (body === null) return;
  t.ok(Array.isArray(body.contents), 'The result has the list "contents"');
  t.equal(contentPaths(body), pathsOf(ws.descriptor), '"contents" has one item for each file');
});

test('home/read/descriptor-fields', 'The result of artifact_read has the fields of the descriptor', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.entry] }), 'artifact_read');
  if (body === null) return;
  const descriptor = await describe(ctx, ws.id);
  for (const field of ['spec', 'id', 'title', 'kind', 'version', 'updated', 'home', 'entry', 'access']) t.equal(body[field], descriptor[field], `"${field}" is equal to that of artifact_describe`);
  t.equal(pathsOf(body), pathsOf(descriptor), '"files" has each file of the version, also when the call has "paths"');
});

test('home/read/paths', 'artifact_read gives only the files in "paths"', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('b.txt')] }), 'artifact_read of one file');
  if (body !== null) t.equal(contentPaths(body), [ws.p('b.txt')], '"contents" has only the file that the call named');
});

test('home/read/same-path-two-times', 'A path that is two times in "paths" comes one time', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('a.txt'), ws.p('a.txt')] }), 'artifact_read');
  if (body !== null) t.equal(contentPaths(body), [ws.p('a.txt')], '"contents" has the file one time');
});

test('home/read/empty-paths', 'An empty "paths" gives no contents', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [] }), 'artifact_read with an empty "paths"');
  if (body !== null) t.equal(body.contents, [], '"contents" is an empty list');
});

test('home/read/unknown-path', 'A path that the version does not have is not_found', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('late.txt'), content: 'late\n' }] });
  expectError(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('a.txt'), ws.p('nothing.txt')] }), 'not_found', 'artifact_read with one path that is not there');
  expectError(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('A.TXT')] }), 'not_found', 'artifact_read with a path in a different case');
  expectError(t, await call(ctx, 'artifact_read', { id: ws.id, version: first, paths: [ws.p('late.txt')] }), 'not_found', 'artifact_read of the first version, with a path that only a subsequent version has');
});

test('home/read/unknown-version', 'artifact_read of a version that the artifact does not have is not_found', '7.1, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  expectError(t, await call(ctx, 'artifact_read', { id: ws.id, version: NO_VERSION }), 'not_found', 'artifact_read of a version that is not there');
});

test('home/read/previous-version', 'artifact_read with "version" gives the files of that version', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('a.txt'), content: 'two\n' }] });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, version: first, paths: [ws.p('a.txt')] }), 'artifact_read of the first version');
  if (body === null) return;
  t.equal(body.version, first, '"version" is the version of the call');
  t.equal((await itemBytes(ctx, contentsOf(body)[0])).toString(), 'one\n', 'The file is that of the first version');
});

test('home/read/bytes-and-hash', 'The contents of each file agree with "size" and "sha256" of the descriptor', '4.4, 7.1', ['artifact'], async (ctx, t) => {
  const texts = {
    'bom.txt': '\ufeffWith a byte-order mark\n',
    'crlf.txt': 'one\r\ntwo\rthree\n',
    'unicode.txt': 'e\u0301 é \u{1f680} \u2028 \u202e\n',
    'empty.txt': '',
    'no-line-end.txt': 'no line end',
  };
  const ws = await workspace(ctx, { files: { ...texts, 'blob.bin': BINARY } });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id }), 'artifact_read');
  if (body === null) return;
  for (const item of contentsOf(body)) {
    const listed = fileOf(body, item.path);
    const bytes = await itemBytes(ctx, item);
    t.equal({ size: bytes.length, sha256: sha256(bytes) }, { size: listed?.size, sha256: listed?.sha256 }, `The bytes of "${item.path}" agree with the descriptor`);
  }
  t.equal(contentsOf(body).length, body.files?.length, 'Each file was examined');
});

test('home/read/text-by-bytes', 'A file is a text file when its bytes are valid UTF-8, whatever its media type is', '7.1', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'text.png': 'This is text.\n', 'not-text.txt': BINARY } });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('text.png'), ws.p('not-text.txt')] }), 'artifact_read');
  if (body === null) return;
  const binary = contentsOf(body).find(item => item.path === ws.p('not-text.txt'));
  t.ok(binary?.text === undefined && typeof binary?.url === 'string', 'A .txt file whose bytes are not valid UTF-8 comes as a download link');
  const text = contentsOf(body).find(item => item.path === ws.p('text.png'));
  if (typeof text?.url === 'string' && text.text === undefined) t.untestable('The home gave a text file of 14 bytes as a download link. A home selects the size above which a text file comes as a link, so this can be correct.');
  else t.equal(text?.text, 'This is text.\n', 'A .png file whose bytes are valid UTF-8 comes as text');
});

test('home/read/max-inline-bytes', 'A text file that is larger than "max_inline_bytes" of the call comes as a download link', '7.1', ['artifact'], async (ctx, t) => {
  const long = 'é'.repeat(60); // 120 bytes, 60 characters: the size counts bytes
  const ws = await workspace(ctx, { files: { 'long.txt': long, 'short.txt': 'short\n' } });
  const body = expectSuccess(t, await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('long.txt'), ws.p('short.txt')], max_inline_bytes: 100 }), 'artifact_read with "max_inline_bytes": 100');
  if (body === null) return;
  const item = contentsOf(body).find(entry => entry.path === ws.p('long.txt'));
  t.ok(item?.text === undefined && typeof item?.url === 'string', 'A text file of 120 bytes comes as a link');
  if (typeof item?.url === 'string') t.equal(sha256(await itemBytes(ctx, { path: item.path, url: item.url })), sha256(utf8(long)), 'The link gives the file');
});

test('home/read/invalid-arguments', 'An argument of artifact_read with an incorrect format is invalid_request', '7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  expectError(t, await call(ctx, 'artifact_read', { id: ws.id, paths: ws.entry }), 'invalid_request', '"paths" that is a text and not a list');
  expectError(t, await call(ctx, 'artifact_read', { id: ws.id, max_inline_bytes: -1 }), 'invalid_request', '"max_inline_bytes" of -1');
});

// ---------------------------------------------------------------------------------------------
// Stored bytes
// ---------------------------------------------------------------------------------------------

test('home/bytes/same-on-each-read', 'The bytes of a version are the same on each read, also after an edit', '4.4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\r\n', 'blob.bin': BINARY } });
  const first = ws.version;
  const names = ['a.txt', 'blob.bin'];
  const before = [];
  for (const name of names) before.push(sha256(await readBytes(ctx, ws.id, ws.p(name), first)));
  await mustEdit(ctx, ws, { changes: names.map(name => ({ op: 'write', path: ws.p(name), content: 'changed\n' })) });
  for (const [index, name] of names.entries()) t.equal(sha256(await readBytes(ctx, ws.id, ws.p(name), first)), before[index], `"${name}" of the first version has the same bytes after the edit`);
});

test('home/bytes/write-what-was-read', 'When a client writes the exact bytes that it read, the stored bytes do not change', '4.4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.json': '{"b":1,\r\n  "a":2 }  \n\n\n', 'b.md': '\ufeffTitle\n=====\n\n*  item\t\n' } });
  const changes = [{ op: 'write', path: ws.p('other.txt'), content: `${marker()}\n` }];
  const expected = new Map();
  for (const path of [ws.p('a.json'), ws.p('b.md'), ws.entry]) {
    const bytes = await readBytes(ctx, ws.id, path);
    expected.set(path, sha256(bytes));
    changes.push(await writeChange(ctx, path, bytes, { id: ws.id }));
  }
  const body = expectSuccess(t, await edit(ctx, ws, { changes }), 'artifact_edit that writes back what the client read');
  if (body === null) return;
  for (const [path, hash] of expected) t.equal(fileOf(body, path)?.sha256, hash, `The stored bytes of "${path}" are equal to those that the client read and wrote`);
});

test('home/bytes/binary-exact', 'The home stores the bytes of a file that is not text exactly as the client sent them', '4.4, 7.2', ['artifact'], async (ctx, t) => {
  const bytes = Buffer.from(Array.from({ length: 1024 }, (_, index) => (index * 7) & 0xff));
  const ws = await workspace(ctx, { files: { 'blob.bin': bytes } });
  t.equal(fileOf(await describe(ctx, ws.id), ws.p('blob.bin'))?.sha256, sha256(bytes), 'The hash in the descriptor is that of the bytes that the client sent. Only a text file can have a normalized form.');
  t.equal(sha256(await readBytes(ctx, ws.id, ws.p('blob.bin'))), sha256(bytes), 'The home gives the bytes that the client sent');
});

test('home/bytes/version-does-not-change', 'A version does not change after the home creates it', '4, 4.4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  const first = await describe(ctx, ws.id);
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('a.txt'), content: 'two\n' }, { op: 'delete', path: ws.p('b.txt') }] });
  const again = await describe(ctx, ws.id, first.version);
  const strip = descriptor => ({ title: descriptor.title, entry: descriptor.entry, updated: descriptor.updated, files: [...descriptor.files].map(file => `${file.path} ${file.size} ${file.sha256}`).sort() });
  t.equal(strip(again), strip(first), 'The descriptor of the first version is the same after a subsequent edit');
});

// ---------------------------------------------------------------------------------------------
// Download links
// ---------------------------------------------------------------------------------------------

async function linkOf(ctx, name = 'blob.bin', bytes = BINARY) {
  const ws = await workspace(ctx, { files: { [name]: bytes } });
  const body = needSuccess(await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p(name)] }), 'artifact_read');
  const item = contentsOf(body)[0];
  if (typeof item?.url !== 'string') throw new Error('artifact_read gave no "url" for a file that is not valid UTF-8 (page "Operations").');
  return { ws, item };
}

test('home/links/no-sign-in', 'A download link gives the file with no token and no cookie', '7', ['artifact'], async (ctx, t) => {
  const { item } = await linkOf(ctx);
  const answer = await download(ctx, item.url);
  t.equal(answer.status, 200, 'GET of the link with no sign-in has the status 200');
  if (answer.status === 200) t.equal(sha256(answer.bytes), sha256(BINARY), 'The body is the file');
});

test('home/links/expires', 'A download link has a time in "expires"', '7, 7.1', ['artifact'], async (ctx, t) => {
  const { item } = await linkOf(ctx);
  expectExpires(t, item, 'The link of artifact_read');
});

test('home/links/not-application-origin', 'A download link is not at the origin of the application', '7', ['artifact'], async (ctx, t) => {
  const { ws, item } = await linkOf(ctx);
  expectOtherOrigin(t, ctx, item.url, 'The link of artifact_read');
  t.ok(item.url !== ws.id && !item.url.startsWith(`${ws.id}/`), 'The link is not the "id" of the artifact or an address below it');
});

test('home/links/one-file-each', 'The links of two files are different, and each gives its own file', '7', ['artifact'], async (ctx, t) => {
  const other = Buffer.from([0xff, 0x01, 0x02]);
  const ws = await workspace(ctx, { files: { 'a.bin': BINARY, 'b.bin': other } });
  const body = needSuccess(await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('a.bin'), ws.p('b.bin')] }), 'artifact_read');
  const link = name => contentsOf(body).find(item => item.path === ws.p(name))?.url;
  t.ok(link('a.bin') !== link('b.bin'), 'The two links are different');
  for (const name of ['a.bin', 'b.bin']) t.ok(link(name) !== ws.id, `The link of "${name}" is not the id of the artifact`);
  for (const [name, bytes] of [['a.bin', BINARY], ['b.bin', other]]) {
    const answer = await download(ctx, link(name));
    t.equal({ status: answer.status, sha256: sha256(answer.bytes) }, { status: 200, sha256: sha256(bytes) }, `The link of "${name}" gives that file`);
  }
});

test('home/links/stops', 'A download link stops at the time in "expires"', '7', ['artifact'], async (ctx, t) => {
  const { item } = await linkOf(ctx);
  t.equal((await download(ctx, item.url)).status, 200, 'Before "expires", the link gives the file');
  await waitForEnd(item, 'The download link');
  const answer = await download(ctx, item.url);
  t.ok(answer.status < 200 || answer.status > 299, `After "expires", the link does not give the file. The status is ${answer.status}.`);
}, 120_000);

test('home/links/export-stops', 'The download link of a bundle stops at the time in "expires"', '7, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const link = needSuccess(await call(ctx, 'artifact_export', { id: ws.id }), 'artifact_export');
  t.equal((await download(ctx, link.url)).status, 200, 'Before "expires", the link gives the bundle');
  await waitForEnd(link, 'The link of artifact_export');
  const answer = await download(ctx, link.url);
  t.ok(answer.status < 200 || answer.status > 299, `After "expires", the link does not give the bundle. The status is ${answer.status}.`);
}, 120_000);

// The parts of a link that can be its secret: each part of the path and each value of the query with 12 characters or more.
function longParts(link) {
  const url = new URL(link);
  const parts = url.pathname.split('/').map((text, index) => ({ key: `path ${index}`, text, put: value => { const next = new URL(link); next.pathname = url.pathname.split('/').map((item, at) => (at === index ? value : item)).join('/'); return next.href; } }));
  for (const [name, text] of url.searchParams) parts.push({ key: `query ${name}`, text, put: value => { const next = new URL(link); next.searchParams.set(name, value); return next.href; } });
  return parts.filter(part => part.text.length >= 12);
}

// The same text with a different character in its middle. The last character of a base64 value can have bits that do not count.
function oneCharacterDifferent(text) {
  for (let at = Math.floor(text.length / 2); at < text.length; at += 1) if (/[A-Za-z0-9]/.test(text[at])) return `${text.slice(0, at)}${{ 0: '1', a: 'b', A: 'B' }[text[at]] ?? (/[0-9]/.test(text[at]) ? '0' : /[a-z]/.test(text[at]) ? 'a' : 'A')}${text.slice(at + 1)}`;
  return null;
}

const gaveBytes = answer => answer.status >= 200 && answer.status <= 299;

test('home/links/not-valid', 'A link with a different secret does not give the bytes, and the secret of one link does not open a different file', '7', ['artifact'], async (ctx, t) => {
  const other = Buffer.from([0xff, 0x01, 0x02, 0x03]);
  const ws = await workspace(ctx, { files: { 'a.bin': BINARY, 'b.bin': other } });
  const body = needSuccess(await call(ctx, 'artifact_read', { id: ws.id, paths: [ws.p('a.bin'), ws.p('b.bin')] }), 'artifact_read');
  const link = name => contentsOf(body).find(item => item.path === ws.p(name))?.url;
  const [one, two] = [link('a.bin'), link('b.bin')];
  if (![one, two].every(value => typeof value === 'string' && URL.canParse(value))) throw new Error('artifact_read gave no link for a file that is not text.');
  if (!gaveBytes(await download(ctx, one))) throw new Error('The link does not give the file, so the suite cannot examine a link that is not valid.');
  // A name of a file in the link can be without a function, so a change there says nothing. A change of the secret must stop the link.
  const secrets = [];
  for (const part of longParts(one)) {
    const changed = oneCharacterDifferent(part.text);
    if (changed !== null && !gaveBytes(await download(ctx, part.put(changed)))) secrets.push(part);
  }
  if (!t.ok(secrets.length > 0, `A link is not valid when one character of its secret is different, and the home must not send the bytes. The suite changed one character in each part of the link with 12 characters or more (${longParts(one).length} parts), and the home sent the bytes each time.`)) return;
  const parts = longParts(two);
  const different = secrets.map(part => [part, parts.find(item => item.key === part.key)]).filter(([part, pair]) => pair !== undefined && pair.text !== part.text);
  for (const [part, pair] of different) {
    const answer = await download(ctx, part.put(pair.text));
    // A link with only one such part is the link of the second file then, and it can give that file.
    const permitted = !gaveBytes(answer) || (different.length === 1 && sha256(answer.bytes) === sha256(other));
    t.ok(permitted, `The link of "a.bin" with the secret of the link of "b.bin" must not give bytes that the link of "b.bin" does not give. A link gives access to one file only. The status is ${answer.status}.`);
  }
});

// ---------------------------------------------------------------------------------------------
// artifact_history and the version records
// ---------------------------------------------------------------------------------------------

async function threeVersions(ctx) {
  const ws = await workspace(ctx, { files: { 'a.txt': '0\n' } });
  const ids = [ws.version];
  for (let number = 1; number <= 3; number += 1) {
    await mustEdit(ctx, ws, { message: `Edit ${number}`, changes: [{ op: 'write', path: ws.p('a.txt'), content: `${number}\n` }] });
    ids.push(ws.version);
  }
  return { ws, ids }; // the first version of the test first
}

// All records, newest first, with a limit on the number of the calls.
async function allRecords(ctx, t, id, limit) {
  const records = [];
  let before;
  for (let page = 0; page < 50; page += 1) {
    const body = await history(ctx, id, { ...(limit ? { limit } : {}), ...(before ? { before } : {}) });
    records.push(...body.versions);
    if (body.next === undefined) return records;
    t.equal(body.next, body.versions.at(-1)?.version, '"next" is the identifier of the last record of the result');
    if (body.versions.length === 0 || body.next === before) throw new Error('artifact_history gives "next", but no more records.');
    before = body.next;
  }
  throw new TestStop('untestable', 'The history has more than 50 pages. The suite stopped.');
}

test('home/history/newest-first', 'artifact_history gives the records with the newest first, in one line', '4, 7', ['artifact'], async (ctx, t) => {
  const { ws, ids } = await threeVersions(ctx);
  const records = await allRecords(ctx, t, ws.id);
  t.equal(records.slice(0, ids.length).map(record => record.version), [...ids].reverse(), 'The versions of this test are in the sequence newest to oldest');
  records.forEach((record, index) => {
    t.equal(record.parent, index === records.length - 1 ? null : records[index + 1].version, `"parent" of the version ${record.version} is the version before it (null for the first version)`);
  });
});

test('home/history/times', 'Each record has a time in UTC that is not before the time of its parent', '4', ['artifact'], async (ctx, t) => {
  const { ws } = await threeVersions(ctx);
  const records = await allRecords(ctx, t, ws.id);
  const times = records.map(record => expectTime(t, record.created, `"created" of the version ${record.version}`));
  for (let index = 1; index < times.length; index += 1) t.ok(times[index - 1] >= times[index], `The version ${records[index - 1].version} is not older than its parent`);
});

test('home/history/version-identifiers', 'Each version identifier obeys the rules and is unique, also when the case has no effect', '4', ['artifact'], async (ctx, t) => {
  const { ws } = await threeVersions(ctx);
  const ids = (await allRecords(ctx, t, ws.id)).map(record => record.version);
  for (const id of ids) t.equal(versionIdProblem(id), null, `The identifier ${JSON.stringify(id)} has 1 to 64 of the permitted characters and starts with a letter or a digit`);
  t.equal(new Set(ids.map(id => String(id).toLowerCase())).size, ids.length, 'No two identifiers are the same or different only by case');
});

test('home/history/limit', '"limit" is the maximum number of records, and "next" tells that there are more', '7', ['artifact'], async (ctx, t) => {
  const { ws, ids } = await threeVersions(ctx);
  const body = expectSuccess(t, await call(ctx, 'artifact_history', { id: ws.id, limit: 2 }), 'artifact_history with "limit": 2');
  if (body === null) return;
  const got = (body.versions ?? []).map(record => record.version);
  t.ok(got.length >= 1 && got.length <= 2, `The result has 1 or 2 records. It has ${got.length}.`);
  t.equal(got, [...ids].reverse().slice(0, got.length), 'The records are the newest');
  t.equal(body.next, got.at(-1), '"next" is the identifier of the last record of this result');
});

test('home/history/before', '"before" gives only the versions that came before that version', '7', ['artifact'], async (ctx, t) => {
  const { ws, ids } = await threeVersions(ctx);
  const body = expectSuccess(t, await call(ctx, 'artifact_history', { id: ws.id, before: ids[2] }), 'artifact_history with "before"');
  if (body === null) return;
  const got = (body.versions ?? []).map(record => record.version);
  t.equal(got[0], ids[1], 'The first record is the version immediately before that version');
  t.ok(!got.includes(ids[2]) && !got.includes(ids[3]), 'The result does not have that version or a subsequent version');
});

test('home/history/pages', 'The pages of the history give each record one time, and the last page has no "next"', '7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': '0\n' } });
  const ids = [ws.version];
  for (let number = 1; number <= 4; number += 1) ids.push((await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('a.txt'), content: `${number}\n` }] })).version);
  const got = (await allRecords(ctx, t, ws.id, ctx.has('artifact_create') ? 2 : 20)).map(record => record.version);
  t.equal(got.slice(0, ids.length), [...ids].reverse(), 'The pages together give each version, in sequence');
  t.equal(new Set(got).size, got.length, 'No record is there two times');
});

test('home/history/unknown-before', 'A "before" that the artifact does not have is not_found', '7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const before of [NO_VERSION, 'not/a/version']) expectError(t, await call(ctx, 'artifact_history', { id: ws.id, before }), 'not_found', `artifact_history with "before": ${JSON.stringify(before)}`);
});

test('home/history/first-record', 'The first record has the title, the entry and, if there are any, the capabilities', '4.3', ['create'], async (ctx, t) => {
  for (const capabilities of [undefined, ['storage']]) {
    const ws = await workspace(ctx, { create: true, capabilities });
    const record = (await history(ctx, ws.id)).versions.at(-1);
    const label = capabilities === undefined ? 'with no capability' : 'with the capability "storage"';
    t.equal(record?.parent, null, `An artifact ${label}: "parent" of the first record is null`);
    t.equal(record?.title, ws.descriptor.title, `An artifact ${label}: the first record has the title`);
    t.equal(record?.entry, ws.entry, `An artifact ${label}: the first record has the entry`);
    t.equal(record?.capabilities, capabilities, `An artifact ${label}: "capabilities" of the first record`);
    t.equal([...(record?.changed ?? [])].sort(), pathsOf(ws.descriptor), `An artifact ${label}: "changed" of the first record has each file`);
  }
});

test('home/history/only-changed-fields', 'A record has "title", "entry" and "capabilities" only when that version changed them', '4.3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const { title, entry, capabilities = [] } = ws.descriptor;
  // The fields are in the call, but with the value that they have.
  await mustEdit(ctx, ws, { title, entry, capabilities, changes: [{ op: 'write', path: ws.p('a.txt'), content: 'two\n' }] });
  const record = (await history(ctx, ws.id, { limit: 1 })).versions[0];
  for (const field of ['title', 'entry', 'capabilities', 'restored_from']) t.ok(record[field] === undefined, `The version did not change "${field}", thus its record does not have that field`);
});

test('home/history/changed-paths', '"changed" has the paths that the version added, changed or removed, and no other path', '4, 4.3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'same.txt': 'same\n', 'edit.txt': 'one\n', 'gone.txt': 'gone\n', 'rewritten.txt': 'r\n' } });
  await mustEdit(ctx, ws, {
    changes: [
      { op: 'write', path: ws.p('edit.txt'), content: 'two\n' },
      { op: 'delete', path: ws.p('gone.txt') },
      { op: 'write', path: ws.p('new.txt'), content: 'new\n' },
      { op: 'write', path: ws.p('short-life.txt'), content: 'x\n' },
      { op: 'delete', path: ws.p('short-life.txt') },
      { op: 'write', path: ws.p('rewritten.txt'), content: 'r\n' },
    ],
  });
  const record = (await history(ctx, ws.id, { limit: 1 })).versions[0];
  t.equal([...(record?.changed ?? [])].sort(), ['edit.txt', 'gone.txt', 'new.txt'].map(ws.p).sort(), 'A file that one edit wrote and removed, and a file with the same bytes as before, are not in the list');
});

test('home/history/message', 'The record has the message of the edit', '4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const message = `Grüße \u{1f680} "${marker()}" <b>`;
  await mustEdit(ctx, ws, { message, changes: [{ op: 'write', path: ws.p('a.txt'), content: 'a\n' }] });
  t.equal((await history(ctx, ws.id, { limit: 1 })).versions[0]?.message, message, '"message" is the text that the client sent');
});

async function agentOf(ctx, ws, agent) {
  await mustEdit(ctx, ws, { agent, changes: [{ op: 'write', path: ws.p('agent.txt'), content: `${marker()}\n` }] });
  return (await history(ctx, ws.id, { limit: 1 })).versions[0]?.author;
}

test('home/history/agent', 'The record has the "agent" of the call, with "verified": false', '3, 4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const agent = { provider: 'assistant-a.example', client: 'Assistant A', model: 'model-1' };
  const author = await agentOf(ctx, ws, agent);
  t.ok(typeof author?.name === 'string' && author.name !== '', 'The home sets "author.name"');
  if (author?.agent?.verified === true) {
    t.untestable('The home says that it verified the identity of this client. Then the agent comes from the record of the home. Use a client that the home did not see before.');
    return;
  }
  t.equal({ provider: author?.agent?.provider, client: author?.agent?.client, model: author?.agent?.model, verified: author?.agent?.verified }, { ...agent, verified: false }, '"author.agent" has what the client sent, and "verified" is false');
});

test('home/history/agent-verified-ignored', 'The home ignores "verified" in the "agent" of a call', '3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const agent = { provider: 'assistant-a.example', client: 'Assistant A' };
  const plain = await agentOf(ctx, ws, agent);
  if (plain?.agent?.verified === true) {
    t.untestable('The home says that it verified the identity of this client, also without "verified" in the call. Use a client that the home did not see before.');
    return;
  }
  t.equal((await agentOf(ctx, ws, { ...agent, verified: true }))?.agent?.verified, false, 'A client sent "verified": true, and the record has "verified": false');
});

test('home/history/no-agent', 'When the client sent no "agent" and the home did not verify it, the record has no agent', '3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const author = await agentOf(ctx, ws, undefined);
  t.ok(author?.agent === undefined || author.agent.verified === true, 'The record has no "author.agent", unless the home verified the client');
});

// ---------------------------------------------------------------------------------------------
// artifact_export: the link and the arguments. tests/home/bundle.mjs has the tests of the bundle and of its size and hash.
// ---------------------------------------------------------------------------------------------

async function exported(ctx, t, args) {
  const body = expectSuccess(t, await call(ctx, 'artifact_export', args), 'artifact_export');
  if (body === null) return null;
  const answer = await download(ctx, body.url);
  t.equal(answer.status, 200, 'The link gives the bundle with no sign-in');
  if (answer.status !== 200) return null;
  const bundle = readBundle(answer.bytes, { limits: { ...limitsFromHome(ctx.limits) } });
  if (bundle.manifest === null) t.fail(`The link gives a zip file with manifest.json. The reader found: ${bundle.problems.slice(0, 3).map(problem => problem.message).join(' ')}`);
  return { body, bytes: Buffer.from(answer.bytes), bundle };
}

test('home/export/link', 'The link of artifact_export obeys the rules for a download link', '7, 7.5', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const body = expectSuccess(t, await call(ctx, 'artifact_export', { id: ws.id }), 'artifact_export');
  if (body === null) return;
  expectExpires(t, body, 'The link of artifact_export');
  expectOtherOrigin(t, ctx, body.url, 'The link of artifact_export');
});

test('home/export/current-only', 'With no "versions", the bundle has the files of the current version only', '7.5', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('a.txt'), content: 'two\n' }] });
  for (const args of [{}, { versions: 'current' }]) {
    const got = await exported(ctx, t, { id: ws.id, ...args });
    if (got === null) return;
    const label = args.versions === undefined ? 'With no "versions"' : 'With "versions": "current"';
    t.equal(Object.keys(got.bundle.versions), [], `${label}, versions/ has no files`);
    t.equal(got.bundle.manifest?.version, ws.version, `${label}, the bundle has the current version`);
  }
});

test('home/export/invalid-versions', 'A "versions" that is not "current" or "all" is invalid_request', '7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  expectError(t, await call(ctx, 'artifact_export', { id: ws.id, versions: 'newest' }), 'invalid_request', 'artifact_export with "versions": "newest"');
});

test('home/read/no-change', 'The tools that only read make no version', '7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const tool of ['artifact_describe', 'artifact_read', 'artifact_history', 'artifact_export']) expectSuccess(t, await call(ctx, tool, { id: ws.id }), tool);
  await expectUnchanged(ctx, t, ws.descriptor, 'After calls of the tools that only read');
});
