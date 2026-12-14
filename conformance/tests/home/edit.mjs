// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// artifact_edit: each change operation, the versioned fields, conflict, "all or none", the rules for a path and the
// limits (pages "The artifact" and "Operations").

import { toolFailure } from '../../lib/session.mjs';
import {
  bodyOf, call, describe, edit, expectError, expectSuccess, fileOf, history, limitOf, marker, mustEdit, pathsOf,
  readBytes, rejectedEdit, sha256, test, utf8, workspace, writeChange,
} from './support/operations.mjs';

const MiB = 1024 * 1024;
const BINARY = Buffer.from([0x89, 0xff, 0x00, 0x80, 0x0a]);

const write = (ws, name, content, more = {}) => ({ op: 'write', path: ws.p(name), content, ...more });
const textOf = async (ctx, ws, name) => (await readBytes(ctx, ws.id, ws.p(name))).toString('utf8');
const newestRecord = async (ctx, ws) => (await history(ctx, ws.id, { limit: 1 })).versions[0];

// Records checks that the edit was accepted and that the file then has this text.
async function expectText(ctx, t, ws, args, name, text, what) {
  const body = expectSuccess(t, await edit(ctx, ws, args), what);
  if (body !== null) t.equal(await textOf(ctx, ws, name), text, `${what}: the file has the expected text`);
  return body;
}

// ---------------------------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------------------------

test('home/edit/write-new-file', '"write" creates a file that is not there, also in a new folder', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  const before = pathsOf(ws.descriptor);
  const path = ws.p('new/folder/file.txt');
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [write(ws, 'new/folder/file.txt', 'Gr\u00fc\u00dfe\n')] }), 'A "write" of a new file');
  if (body === null) return;
  t.equal(pathsOf(body), [...before, path].sort(), 'The new version has the new file and all other files');
  if (fileOf(body, path) !== undefined) t.equal((await readBytes(ctx, ws.id, path)).toString(), 'Gr\u00fc\u00dfe\n', 'The file has the text that the client sent');
});

test('home/edit/write-replaces-file', '"write" replaces the full content of a file that is there', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'A long first content of the file.\n' } });
  await expectText(ctx, t, ws, { changes: [write(ws, 'a.txt', 'short\n')] }, 'a.txt', 'short\n', 'A "write" over a file');
});

test('home/edit/write-utf8', '"encoding": "utf8" gives the same result as no "encoding"', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await expectText(ctx, t, ws, { changes: [write(ws, 'a.txt', 'aGVsbG8=', { encoding: 'utf8' }), write(ws, 'b.txt', 'aGVsbG8=')] }, 'a.txt', 'aGVsbG8=', 'A "write" with "encoding": "utf8"');
  t.equal(await textOf(ctx, ws, 'b.txt'), 'aGVsbG8=', 'With no "encoding", the content is text, also when it looks like base64');
});

test('home/edit/write-base64', '"encoding": "base64" stores the decoded bytes', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [write(ws, 'blob.bin', BINARY.toString('base64'), { encoding: 'base64' })] }), 'A "write" with "encoding": "base64"');
  if (body === null) return;
  t.equal(fileOf(body, ws.p('blob.bin'))?.sha256, sha256(BINARY), 'The stored bytes are the decoded bytes');
});

test('home/edit/write-invalid-base64', 'Content that is not valid base64 is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const [content, why] of [['aGVs bG8=', 'a space'], ['aGVsbG8', 'no "=" at the end'], ['aGVsbG_-', 'the characters of base64url'], ['a', 'one character'], ['aGVsbG8=aGVs', 'text after the end']]) {
    await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'ok.txt', 'ok\n'), write(ws, 'blob.bin', content, { encoding: 'base64' })] }, 'invalid_edit', `Base64 with an error (${why})`, { changeIndex: 1 });
  }
});

// ---------------------------------------------------------------------------------------------
// replace
// ---------------------------------------------------------------------------------------------

const replace = (ws, name, oldText, newText) => ({ op: 'replace', path: ws.p(name), old_text: oldText, new_text: newText });

test('home/edit/replace', '"replace" changes the one position of "old_text" and nothing else', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\ntwo\nthree\n' } });
  await expectText(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'two\nth', '2\nTH')] }, 'a.txt', 'one\n2\nTHree\n', 'A "replace" of text on two lines');
  await expectText(ctx, t, ws, { changes: [replace(ws, 'a.txt', '2\n', '')] }, 'a.txt', 'one\nTHree\n', 'A "replace" with an empty "new_text"');
});

test('home/edit/replace-literal', 'The home uses "old_text" and "new_text" as text, not as a pattern', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'cost: a.c (1)\nabc\n' } });
  await expectText(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'a.c (1)', '$& $1 $$ \\1 $`')] }, 'a.txt', 'cost: $& $1 $$ \\1 $`\nabc\n', 'A "replace" with characters that a pattern uses');
});

test('home/edit/replace-not-there', '"replace" is invalid_edit when "old_text" is not in the file', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'Text\nof a file\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'nothing like this', 'x')] }, 'invalid_edit', 'An "old_text" that is not in the file', { changeIndex: 0 });
});

test('home/edit/replace-two-positions', '"replace" is invalid_edit when "old_text" is in the file more than one time', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'same\nother\nsame\n', 'b.txt': 'aaa\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'same', 'x')] }, 'invalid_edit', 'An "old_text" that occurs two times', { changeIndex: 0 });
  await rejectedEdit(ctx, t, ws, { changes: [replace(ws, 'b.txt', 'aa', 'x')] }, 'invalid_edit', '"aa" in a file with "aaa", where it starts at two positions', { changeIndex: 0 });
});

test('home/edit/replace-empty-old-text', '"replace" with an empty "old_text" is invalid_request', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n', 'empty.txt': '' } });
  for (const name of ['a.txt', 'empty.txt']) await rejectedEdit(ctx, t, ws, { changes: [replace(ws, name, '', 'x')] }, 'invalid_request', `An empty "old_text" for "${name}"`);
});

test('home/edit/replace-exact', '"replace" compares the case, the line ends and the Unicode code points exactly', '7.2', ['artifact'], async (ctx, t) => {
  const content = 'Word\r\nnext\ncafe\u0301\n';
  const ws = await workspace(ctx, { files: { 'a.txt': content } });
  const stored = await textOf(ctx, ws, 'a.txt');
  for (const [text, why] of [['word', 'a different case'], ['Word\nnext', 'LF for a CRLF'], ['café', 'one code point for two']]) {
    if (stored.includes(text)) {
      t.note(`The home stored a normalized form that has this text (${why}), so this case was not examined.`);
      continue;
    }
    await rejectedEdit(ctx, t, ws, { changes: [replace(ws, 'a.txt', text, 'x')] }, 'invalid_edit', `An "old_text" with ${why}`, { changeIndex: 0 });
  }
  if (stored !== content) return;
  await expectText(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'Word\r\n', 'W\r\n')] }, 'a.txt', 'W\r\nnext\ncafe\u0301\n', 'A "replace" in a file with two forms of line end');
});

test('home/edit/replace-keeps-byte-order-mark', '"replace" keeps a byte-order mark at the start of the file', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': '\ufeffone two\n' } });
  if (!(await textOf(ctx, ws, 'a.txt')).startsWith('\ufeff')) return t.untestable('The home stored the file without its byte-order mark, thus there is no mark to keep.');
  await expectText(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'one', '1')] }, 'a.txt', '\ufeff1 two\n', 'A "replace" at the start of a file with a byte-order mark');
});

test('home/edit/replace-not-text', '"replace" on a file that is not valid UTF-8 is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': Buffer.concat([utf8('one '), Buffer.from([0xff, 0xfe]), utf8(' two')]) } });
  await rejectedEdit(ctx, t, ws, { changes: [replace(ws, 'a.txt', 'one', '1')] }, 'invalid_edit', 'A "replace" in a file with bytes that are not valid UTF-8', { changeIndex: 0 });
});

test('home/edit/replace-no-file', '"replace" on a path that is not there is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { changes: [replace(ws, 'nothing.txt', 'a', 'b')] }, 'invalid_edit', 'A "replace" of a file that is not there', { changeIndex: 0 });
});

// ---------------------------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------------------------

test('home/edit/delete', '"delete" removes the file', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
  const before = pathsOf(ws.descriptor);
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [{ op: 'delete', path: ws.p('a.txt') }] }), 'A "delete"');
  if (body !== null) t.equal(pathsOf(body), before.filter(path => path !== ws.p('a.txt')), 'The new version has all the other files, and not that file');
});

test('home/edit/delete-no-file', '"delete" of a path that is not there is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { changes: [{ op: 'delete', path: ws.p('nothing.txt') }] }, 'invalid_edit', 'A "delete" of a file that is not there', { changeIndex: 0 });
});

test('home/edit/delete-entry', '"delete" of the entry file is invalid_edit, also when a subsequent change writes the file again', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  const content = await readBytes(ctx, ws.id, ws.entry);
  const change = { op: 'delete', path: ws.entry };
  await rejectedEdit(ctx, t, ws, { changes: [change] }, 'invalid_edit', 'A "delete" of the entry file');
  const again = { ...(await writeChange(ctx, ws.entry, Buffer.concat([content, utf8('\n')]), { id: ws.id })) };
  await rejectedEdit(ctx, t, ws, { changes: [change, again] }, 'invalid_edit', 'A "delete" of the entry file and then a "write" of it');
  await rejectedEdit(ctx, t, ws, { entry: ws.entry, changes: [change, again] }, 'invalid_edit', 'A "delete" of the entry file in an edit that sets "entry" to the same file');
});

test('home/edit/delete-entry-with-new-entry', '"delete" of the entry file is permitted when the same edit sets "entry" to a different file', '7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, freeEntry: true });
  const { other, text } = ws.base;
  const body = expectSuccess(t, await edit(ctx, ws, { entry: other, changes: [write(ws, other, text(marker())), { op: 'delete', path: ws.entry }] }), 'A "delete" of the entry file with a new "entry"');
  if (body === null) return;
  t.equal(body.entry, other, 'The new version has the new entry');
  t.equal(pathsOf(body), [other], 'The old entry file is not there');
});

// ---------------------------------------------------------------------------------------------
// move
// ---------------------------------------------------------------------------------------------

const move = (ws, path, to) => ({ op: 'move', path: ws.p(path), to: ws.p(to) });

test('home/edit/move', '"move" gives a file a new path and keeps its bytes', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.bin': BINARY } });
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [move(ws, 'a.bin', 'folder/b.bin')] }), 'A "move"');
  if (body === null) return;
  t.ok(fileOf(body, ws.p('a.bin')) === undefined, 'There is no file at the old path');
  t.equal(fileOf(body, ws.p('folder/b.bin'))?.sha256, sha256(BINARY), 'The file at the new path has the same bytes');
});

test('home/edit/move-changed', '"changed" of a version with a "move" lists the two paths', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  await mustEdit(ctx, ws, { changes: [move(ws, 'a.txt', 'b.txt')] });
  t.equal([...((await newestRecord(ctx, ws))?.changed ?? [])].sort(), [ws.p('a.txt'), ws.p('b.txt')].sort(), '"changed" has the old path and the new path');
});

test('home/edit/move-no-file', '"move" of a path that is not there is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { changes: [move(ws, 'nothing.txt', 'b.txt')] }, 'invalid_edit', 'A "move" of a file that is not there', { changeIndex: 0 });
});

test('home/edit/move-to-existing', '"move" to a path that is there as the edit stands is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [move(ws, 'a.txt', 'b.txt')] }, 'invalid_edit', 'A "move" to a file that is there', { changeIndex: 0 });
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'c.txt', 'c\n'), move(ws, 'a.txt', 'c.txt')] }, 'invalid_edit', 'A "move" to a file that a previous change of the edit wrote', { changeIndex: 1 });
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [{ op: 'delete', path: ws.p('b.txt') }, move(ws, 'a.txt', 'b.txt')] }), 'A "move" to a path that a previous change of the edit made free');
  if (body !== null) t.equal(fileOf(body, ws.p('b.txt'))?.sha256, sha256('a\n'), 'The moved file is at that path');
});

test('home/edit/move-same-path', '"move" to the same path is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'b.txt', 'b\n'), move(ws, 'a.txt', 'a.txt')] }, 'invalid_edit', 'A "move" to the same path', { changeIndex: 1 });
});

test('home/edit/move-entry', '"move" of the entry file is invalid_edit', '7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, freeEntry: true });
  await rejectedEdit(ctx, t, ws, { changes: [move(ws, ws.entry, ws.base.other)] }, 'invalid_edit', 'A "move" of the entry file', { changeIndex: 0 });
});

test('home/edit/move-entry-with-new-entry', '"move" of the entry file is permitted when the same edit sets "entry" to the new path', '17', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, freeEntry: true });
  const body = expectSuccess(t, await edit(ctx, ws, { entry: ws.p(ws.base.other), changes: [move(ws, ws.entry, ws.base.other)] }), 'A "move" of the entry file in an edit that sets "entry" to the new path');
  if (body === null) return;
  t.equal(body.entry, ws.p(ws.base.other), 'The entry is the new path');
  t.ok(fileOf(body, ws.entry) === undefined && fileOf(body, ws.p(ws.base.other)) !== undefined, 'The file is at the new path only');
});

test('home/edit/move-media-type', '"move" to a path with a different media type is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [move(ws, 'a.txt', 'a.css')] }, 'invalid_edit', 'A "move" from .txt to .css', { changeIndex: 0 });
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [move(ws, 'a.txt', 'a.py')] }), 'A "move" from .txt to .py, which have the same media type');
  if (body !== null) t.equal(fileOf(body, ws.p('a.py'))?.type, 'text/plain', 'The media type is the same after the "move"');
});

// ---------------------------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------------------------

const fetchHosts = ctx => (Array.isArray(ctx.metadata.fetch_hosts) ? ctx.metadata.fetch_hosts.filter(host => typeof host === 'string' && host !== '') : []);

test('home/edit/fetch-host-not-listed', '"fetch" from a host that is not in "fetch_hosts" is unsupported', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const addresses = ['https://not-listed.invalid/file.txt', ...fetchHosts(ctx).slice(0, 1).flatMap(host => [`https://${host}.not-listed.invalid/file.txt`, `https://not-listed.invalid/${host}/file.txt`])];
  for (const url of addresses) await rejectedEdit(ctx, t, ws, { changes: [{ op: 'fetch', path: ws.p('a.txt'), url }] }, 'unsupported', `A "fetch" from ${new URL(url).hostname}`);
});

test('home/edit/fetch-incorrect-hash', '"fetch" is invalid_edit when the home cannot get the file or its hash is different', '7.2', ['artifact', 'fetch'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const url = `https://${fetchHosts(ctx)[0]}/`;
  await rejectedEdit(ctx, t, ws, { changes: [{ op: 'fetch', path: ws.p('a.txt'), url, sha256: sha256(marker()) }] }, 'invalid_edit', `A "fetch" of ${url} with a hash that no file there has`, { changeIndex: 0 });
  t.note('The suite knows no file at a host in "fetch_hosts". It did not examine that the home stores the bytes of a correct "fetch".');
});

test('home/edit/fetch-port', '"fetch" from a port that is not 443 is unsupported', '7.2', ['artifact', 'fetch'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const start of [`https://${fetchHosts(ctx)[0]}:8443/`, `http://${fetchHosts(ctx)[0]}/`, `https://user:word@${fetchHosts(ctx)[0]}/`]) {
    await rejectedEdit(ctx, t, ws, { changes: [{ op: 'fetch', path: ws.p('a.txt'), url: `${start}file.txt` }] }, 'unsupported', `A "fetch" of ${start.replace(/\/\/.*@/, '//(a user name and a password)@')}file.txt`);
  }
});

test('home/edit/fetch-same-message', 'Each failure of a "fetch" with the error invalid_edit has the same message', '7.2', ['artifact', 'fetch'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const messages = [];
  for (const path of ['', `conformance-${marker()}.txt`]) {
    const url = `https://${fetchHosts(ctx)[0]}/${path}`;
    const error = expectError(t, await edit(ctx, ws, { changes: [{ op: 'fetch', path: ws.p('a.txt'), url, sha256: sha256(marker()) }] }), 'invalid_edit', `A "fetch" of ${url} with a hash that no file there has`);
    if (error !== null) messages.push(String(error.message).replaceAll(url, 'ADDRESS'));
  }
  if (messages.length === 2) t.equal(messages[1], messages[0], 'A file with a different hash and an address that has possibly no file give the same "message". A different message tells the caller what is at the address');
});

// ---------------------------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------------------------

const restore = version => [{ op: 'restore', version }];

test('home/edit/restore-files', '"restore" makes the files as they were in that version', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n', 'gone.txt': 'gone\n' } });
  const first = ws.descriptor;
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'two\n'), { op: 'delete', path: ws.p('gone.txt') }, write(ws, 'new.txt', 'new\n')] });
  const second = ws.version;
  const body = expectSuccess(t, await edit(ctx, ws, { changes: restore(first.version) }), 'A "restore" of the first version');
  if (body === null) return;
  t.ok(body.version !== first.version && body.version !== second, 'The result is a new version');
  const files = descriptor => descriptor.files.map(file => `${file.path} ${file.sha256}`).sort();
  t.equal(files(body), files(first), 'The files are those of the first version');
});

test('home/edit/restore-record', 'The record of a "restore" has "restored_from" and the paths that changed', '4.3, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n', 'same.txt': 'same\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'two\n')] });
  await mustEdit(ctx, ws, { changes: restore(first) });
  const record = await newestRecord(ctx, ws);
  t.equal(record?.restored_from, first, '"restored_from" is the identifier of that version');
  t.equal(record?.changed, [ws.p('a.txt')], '"changed" has the paths that are different from the version before');
});

test('home/edit/restore-entry', '"restore" makes the entry as it was in that version', '7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, freeEntry: true });
  const first = ws.version;
  const { entry } = ws;
  const { other, text } = ws.base;
  await mustEdit(ctx, ws, { entry: other, changes: [write(ws, other, text(marker()))] });
  const body = expectSuccess(t, await edit(ctx, ws, { changes: restore(first) }), 'A "restore" of a version with a different entry');
  if (body === null) return;
  t.equal(body.entry, entry, 'The entry is that of the first version');
  t.equal((await newestRecord(ctx, ws))?.entry, entry, 'The record has "entry", because the version changed it');
});

test('home/edit/restore-keeps-title-and-capabilities', '"restore" does not change the title or the capabilities', '7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, title: 'First title', files: { 'a.txt': 'one\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { title: 'Second title', capabilities: ['storage'], changes: [write(ws, 'a.txt', 'two\n')] });
  const body = expectSuccess(t, await edit(ctx, ws, { changes: restore(first) }), 'A "restore" of a version with a different title');
  if (body === null) return;
  t.equal(body.title, 'Second title', 'The title stays');
  t.equal(body.capabilities, ['storage'], 'The capabilities stay');
});

test('home/edit/restore-with-title', '"restore" changes the title when the same call sends "title"', '7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, title: 'First title', files: { 'a.txt': 'one\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'two\n')] });
  const body = expectSuccess(t, await edit(ctx, ws, { title: 'Third title', changes: restore(first) }), 'A "restore" together with "title"');
  if (body === null) return;
  t.equal(body.title, 'Third title', 'The title is that of the call');
  t.equal(fileOf(body, 'a.txt')?.sha256, sha256('one\n'), 'The files are those of that version');
});

test('home/edit/restore-only-change', '"restore" together with a different change, or with "entry", is invalid_request', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'two\n')] });
  for (const changes of [[...restore(first), write(ws, 'b.txt', 'b\n')], [write(ws, 'b.txt', 'b\n'), ...restore(first)], [...restore(first), ...restore(first)]]) {
    await rejectedEdit(ctx, t, ws, { changes }, 'invalid_request', `An edit with the changes ${changes.map(change => change.op).join(' and ')}`);
  }
  await rejectedEdit(ctx, t, ws, { entry: ws.entry, changes: restore(first) }, 'invalid_request', 'An edit with a "restore" and "entry"');
});

test('home/edit/restore-unknown-version', '"restore" of a version that the home does not have is not_found', '7.2, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, { changes: restore('pa-no-such-version') }, 'not_found', 'A "restore" of a version that is not there');
});

test('home/edit/restore-no-effect', '"restore" whose result is equal to the current version is invalid_edit', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const first = ws.version;
  await rejectedEdit(ctx, t, ws, { changes: restore(first) }, 'invalid_edit', 'A "restore" of the current version');
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'two\n')] });
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'one\n')] });
  await rejectedEdit(ctx, t, ws, { changes: restore(first) }, 'invalid_edit', 'A "restore" of a previous version with the same files as the current version');
});

// ---------------------------------------------------------------------------------------------
// Title, entry and capabilities
// ---------------------------------------------------------------------------------------------

test('home/edit/title-only', 'An edit with only "title" makes a version with no file change', '4.2, 4.3, 7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, title: 'First title' });
  const first = ws.descriptor;
  const body = expectSuccess(t, await edit(ctx, ws, { title: 'Second title' }), 'An edit with only "title"');
  if (body === null) return;
  t.ok(body.version !== first.version, 'The edit made a new version');
  t.equal(body.title, 'Second title', 'The new version has the new title');
  const record = await newestRecord(ctx, ws);
  t.equal(record?.changed, [], '"changed" of the record is an empty list');
  t.equal(record?.title, 'Second title', 'The record has the new title');
  t.equal((await describe(ctx, ws.id, first.version)).title, 'First title', 'The descriptor of the first version has the title of that version');
});

test('home/edit/entry-change', 'An edit can set "entry" to a different file, and the entry is versioned', '4.2, 4.3, 7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true, freeEntry: true });
  const first = ws.descriptor;
  const { other, text } = ws.base;
  await mustEdit(ctx, ws, { changes: [write(ws, other, text(marker()))] });
  const body = expectSuccess(t, await edit(ctx, ws, { entry: other }), 'An edit with only "entry"');
  if (body === null) return;
  t.equal(body.entry, other, 'The new version has the new entry');
  const record = await newestRecord(ctx, ws);
  t.equal({ entry: record?.entry, changed: record?.changed }, { entry: other, changed: [] }, 'The record has the new entry and an empty "changed"');
  t.equal((await describe(ctx, ws.id, first.version)).entry, first.entry, 'The descriptor of the first version has the entry of that version');
});

test('home/edit/entry-not-there', 'An "entry" that is not in the new version is invalid_edit with the rule K-ENTRY-1', '5.1, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  // The same ending as the entry, so the media type is correct for the kind. In a page and in a deck, the name is also
  // not "index.html": the files fail two checks, and the home can name each of them.
  const ending = /\.[A-Za-z0-9]+$/.exec(ws.entry)?.[0] ?? '';
  await rejectedEdit(ctx, t, ws, { entry: ws.p(`nothing${ending}`) }, 'invalid_edit', 'An "entry" that names no file', { rule: ws.entry === 'index.html' ? ['K-ENTRY-1', 'K-PAGE-1'] : 'K-ENTRY-1' });
});

test('home/edit/entry-invalid-path', 'An "entry" that is not a valid path is invalid_request', '7.2, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const entry of ['../report.md', '/report.md', '']) await rejectedEdit(ctx, t, ws, { entry }, 'invalid_request', `The "entry" ${JSON.stringify(entry)}`);
});

test('home/edit/capabilities', 'An edit can set the list of capabilities, and the list is versioned', '4.2, 4.3, 7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const first = ws.version;
  const body = expectSuccess(t, await edit(ctx, ws, { capabilities: ['storage', 'model'] }), 'An edit with only "capabilities"');
  if (body === null) return;
  t.equal([...(body.capabilities ?? [])].sort(), ['model', 'storage'], 'The new version has the new list');
  const record = await newestRecord(ctx, ws);
  t.equal([...(record?.capabilities ?? [])].sort(), ['model', 'storage'], 'The record has the new list');
  t.equal(record?.changed, [], '"changed" of the record is an empty list');
  t.equal((await describe(ctx, ws.id, first)).capabilities ?? [], [], 'The descriptor of the first version has no capability');
  const empty = expectSuccess(t, await edit(ctx, ws, { capabilities: [] }), 'An edit that sets an empty list');
  if (empty !== null) t.equal(empty.capabilities ?? [], [], 'The list replaces the full list that was there');
});

test('home/edit/unknown-capability', 'The home ignores a capability name that it does not know, and does not reject the edit', '4.2, 14', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const body = expectSuccess(t, await edit(ctx, ws, { capabilities: ['storage', 'teleport', 'com.example/whiteboard-sync', 'x-conformance'] }), 'An edit with capability names that no home knows');
  if (body !== null) t.ok((body.capabilities ?? []).includes('storage'), 'The list has the name that this specification defines');
});

test('home/edit/invalid-capabilities', 'A "capabilities" that does not obey the rules is invalid_request', '7.2, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const [capabilities, why] of [['storage', 'a text and not a list'], [['Not A Name'], 'a name with a space'], [[5], 'an item that is not a text'], [['storage', 'storage'], 'the same name two times']]) {
    await rejectedEdit(ctx, t, ws, { capabilities }, 'invalid_request', `"capabilities": ${why}`);
  }
});

const LONG_OK = '\u{1f680}'.repeat(200); // 200 code points, 400 UTF-16 units, 800 bytes
const BAD_TEXTS = [['', 'an empty text'], ['   ', 'only white space'], ['x'.repeat(201), '201 characters'], ['two\nlines', 'a line end'], ['a\u0007b', 'a control character'], ['a\u0085b', 'the control character U+0085'], ['a\u2028b', 'a line separator'], ['a\u202eb', 'a character that changes the direction of text']];

test('home/edit/title-rules', 'A title has 1 to 200 characters, not only white space, and no control character', '4, 4.2, 7.2', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const body = expectSuccess(t, await edit(ctx, ws, { title: LONG_OK }), 'A title of 200 characters that need more than one unit each');
  if (body !== null) t.equal(body.title, LONG_OK, 'The home keeps the full title');
  for (const [title, why] of BAD_TEXTS) await rejectedEdit(ctx, t, ws, { title }, 'invalid_request', `A title with ${why}`);
});

test('home/edit/message-rules', 'A message is mandatory, has a maximum of 200 characters, is not only white space and has no control character', '4, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  expectSuccess(t, await edit(ctx, ws, { message: LONG_OK, changes: [write(ws, 'a.txt', 'a\n')] }), 'A message of 200 characters that need more than one unit each');
  for (const [message, why] of [[undefined, 'no text: the call omits it'], ...BAD_TEXTS]) {
    await rejectedEdit(ctx, t, ws, { message, changes: [write(ws, 'b.txt', `${marker()}\n`)] }, 'invalid_request', `A message with ${why}`);
  }
});

test('home/edit/agent-rules', 'An "agent" that does not obey the rules is invalid_request', '4, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const [agent, why] of [
    [{ client: 'Assistant A' }, 'no "provider"'],
    [{ provider: 'assistant-a.example' }, 'no "client"'],
    [{ provider: 'assistant-a.example', client: 'x'.repeat(101) }, 'a "client" of 101 characters'],
    [{ provider: 'assistant-a.example', client: 'A\u202eB' }, 'a character that changes the direction of text'],
    ['Assistant A', 'a text and not an object'],
  ]) await rejectedEdit(ctx, t, ws, { agent, changes: [write(ws, 'b.txt', `${marker()}\n`)] }, 'invalid_request', `An "agent" with ${why}`);
});

// ---------------------------------------------------------------------------------------------
// All edits
// ---------------------------------------------------------------------------------------------

test('home/edit/result', 'The result of artifact_edit is the descriptor of the new version, and that version is the current one', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const before = ws.version;
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [write(ws, 'a.txt', 'a\n')] }), 'artifact_edit');
  if (body === null) return;
  t.ok(body.version !== before, 'The version is a new one');
  const now = await describe(ctx, ws.id);
  for (const field of ['id', 'version', 'title', 'kind', 'entry', 'updated']) t.equal(now[field], body[field], `"${field}" of artifact_describe is that of the result`);
  t.equal(pathsOf(now), pathsOf(body), '"files" of artifact_describe is that of the result');
  t.equal((await newestRecord(ctx, ws))?.parent, before, 'The parent of the new version is the version that it replaced');
});

test('home/edit/in-sequence', 'The home applies the changes in sequence, each to the result of the one before it', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  await expectText(ctx, t, ws, {
    changes: [
      replace(ws, 'a.txt', 'one', 'two'),
      replace(ws, 'a.txt', 'two', 'three'),
      move(ws, 'a.txt', 'b.txt'),
      replace(ws, 'b.txt', 'three', 'four'),
      write(ws, 'a.txt', 'again\n'),
    ],
  }, 'b.txt', 'four\n', 'An edit in which each change needs the one before it');
  if (fileOf(ws.descriptor, ws.p('a.txt')) !== undefined) t.equal(await textOf(ctx, ws, 'a.txt'), 'again\n', 'The last change wrote a new file at the old path');
});

test('home/edit/all-or-none', 'When one change fails, the home applies none, and "change_index" gives that change', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  await rejectedEdit(ctx, t, ws, {
    changes: [write(ws, 'b.txt', 'b\n'), replace(ws, 'a.txt', 'one', 'two'), { op: 'delete', path: ws.p('nothing.txt') }, write(ws, 'c.txt', 'c\n')],
  }, 'invalid_edit', 'An edit whose third change fails', { changeIndex: 2 });
});

test('home/edit/no-effect', 'An edit that changes nothing is invalid_edit with no "change_index"', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const { title, entry, capabilities = [] } = ws.descriptor;
  const cases = [
    [{ changes: [write(ws, 'a.txt', 'one\n')] }, 'A "write" of the bytes that are there'],
    [{ changes: [write(ws, 'b.txt', 'b\n'), { op: 'delete', path: ws.p('b.txt') }] }, 'A "write" of a file and then a "delete" of it'],
    [{ changes: [replace(ws, 'a.txt', 'one', 'one')] }, 'A "replace" with the same text'],
    [{ entry }, 'The "entry" that the artifact has'],
    [{ capabilities }, 'The "capabilities" that the artifact has'],
  ];
  if (ws.descriptor.access?.role === 'owner') cases.push([{ title }, 'The "title" that the artifact has']);
  for (const [args, what] of cases) await rejectedEdit(ctx, t, ws, args, 'invalid_edit', what, { changeIndex: null });
});

test('home/edit/nothing-to-do', 'A call with no changes, title, entry or capabilities is invalid_request, and an empty "changes" too', '7.2, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  await rejectedEdit(ctx, t, ws, {}, 'invalid_request', 'A call with none of the four fields');
  await rejectedEdit(ctx, t, ws, { changes: [] }, 'invalid_request', 'A call with an empty "changes"');
  await rejectedEdit(ctx, t, ws, { changes: write(ws, 'a.txt', 'a\n') }, 'invalid_request', 'A call whose "changes" is not a list');
});

test('home/edit/incorrect-change', 'A change with an incorrect format is invalid_request', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  const path = ws.p('b.txt');
  for (const [change, why] of [
    [{ op: 'append', path, content: 'x' }, 'an unknown "op"'],
    [{ path, content: 'x' }, 'no "op"'],
    [{ op: 'write', content: 'x' }, 'no "path"'],
    [{ op: 'write', path }, 'a "write" with no "content" and no "upload"'],
    [{ op: 'write', path, content: 'x', upload: 'up_1' }, 'a "write" with "content" and "upload"'],
    [{ op: 'write', path, content: 5 }, 'a "content" that is not text'],
    [{ op: 'write', path, content: 'x', encoding: 'latin1' }, 'an unknown "encoding"'],
    [{ op: 'replace', path: ws.p('a.txt'), old_text: 'a' }, 'a "replace" with no "new_text"'],
    [{ op: 'move', path: ws.p('a.txt') }, 'a "move" with no "to"'],
    ['write', 'a text and not an object'],
    [null, 'null'],
  ]) await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'ok.txt', 'ok\n'), change] }, 'invalid_request', `A change with ${why}`);
});

// ---------------------------------------------------------------------------------------------
// Conflict
// ---------------------------------------------------------------------------------------------

test('home/edit/conflict', 'An edit from a version that is not current is a conflict with "current_version"', '7.2, 7.7', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'one\n' } });
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [write(ws, 'a.txt', 'two\n')] });
  // The two changes do not touch the same file: a home does not merge edits.
  const error = await rejectedEdit(ctx, t, ws, { base_version: first, changes: [write(ws, 'b.txt', 'b\n')] }, 'conflict', 'An edit from the version before the current one');
  if (error !== null) t.equal(error.current_version, ws.version, '"current_version" is the current version');
});

test('home/edit/conflict-unknown-version', 'A "base_version" that was not a version of the artifact is a conflict', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const version of ['pa-no-such-version', 'not a version']) {
    const error = await rejectedEdit(ctx, t, ws, { base_version: version, changes: [write(ws, 'b.txt', 'b\n')] }, 'conflict', `An edit with the "base_version" ${JSON.stringify(version)}`);
    if (error !== null) t.equal(error.current_version, ws.version, '"current_version" is the current version');
  }
});

test('home/edit/conflict-at-same-time', 'Of two edits that come at the same time from one version, the home accepts one only', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const args = name => ({ id: ws.id, base_version: ws.version, message: `Edit ${name}`, changes: [write(ws, `${name}.txt`, `${name}\n`)] });
  const results = await Promise.all(['a', 'b', 'c', 'd'].map(name => call(ctx, 'artifact_edit', args(name))));
  const accepted = results.filter(result => toolFailure(result) === null);
  t.equal(accepted.length, 1, 'The home accepted one of the four edits');
  for (const result of results.filter(item => toolFailure(item) !== null)) expectError(t, result, 'conflict', 'Each other edit');
  if (accepted.length !== 1) return;
  const now = await describe(ctx, ws.id);
  t.equal(now.version, bodyOf(accepted[0])?.version, 'The current version is that of the accepted edit');
  t.equal(pathsOf(now).length, pathsOf(ws.descriptor).length + 1, 'The artifact has the file of that edit only');
});

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------

test('home/edit/path-rules', 'A "write" to a path that does not obey the rules is invalid_edit', '4, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  for (const [path, why] of [
    ['', 'an empty path'], ['/a.txt', 'a "/" at the start'], ['a/', 'a "/" at the end'], ['a//b.txt', 'an empty segment'],
    ['./a.txt', 'the segment "."'], ['../a.txt', 'the segment ".."'], ['a/../b.txt', 'the segment ".." in the middle'], ['a\\b.txt', 'the character \\'],
    ['a\u0000.txt', 'a null byte'], ['a\n.txt', 'a control character'], ['a\u202e.txt', 'a character that changes the direction of text'], ['a\u2028.txt', 'a line separator'],
    [`${'é'.repeat(126)}.txt`, '256 bytes'],
  ]) await rejectedEdit(ctx, t, ws, { changes: [{ op: 'write', path, content: 'x\n' }] }, 'invalid_edit', `A path with ${why}`, { changeIndex: 0 });
});

test('home/edit/path-rules-of-move', 'A "move" to a path that does not obey the rules is invalid_edit', '4, 7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  for (const to of ['../b.txt', '/b.txt', 'b\u202e.txt', 'a\\b.txt', 'a\u0000b.txt']) await rejectedEdit(ctx, t, ws, { changes: [{ op: 'move', path: ws.p('a.txt'), to }] }, 'invalid_edit', `A "move" to ${JSON.stringify(to)}`, { changeIndex: 0 });
});

test('home/edit/path-accepted', 'The home accepts each path that obeys the rules, and keeps it exactly', '4', ['create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const paths = [`${'é'.repeat(125)}a.txt`, 'cafe\u0301.txt', 'café.txt', 'with space & #1?.txt', '.hidden', '...', 'a/b/c/d/e.txt', '\u{1f680}.txt', '100%25.txt'];
  const body = expectSuccess(t, await edit(ctx, ws, { changes: paths.map((path, index) => ({ op: 'write', path, content: `${index}\n` })) }), 'An edit that writes files with unusual paths');
  if (body === null) return;
  for (const [index, path] of paths.entries()) {
    t.ok(fileOf(body, path) !== undefined, `The version has the path ${JSON.stringify(path)} (${Buffer.byteLength(path)} bytes)`);
    if (fileOf(body, path) !== undefined) t.equal((await readBytes(ctx, ws.id, path)).toString(), `${index}\n`, `artifact_read gives the file ${JSON.stringify(path)}`);
  }
});

test('home/edit/paths-different-by-case', 'Two paths that are different only by case are invalid_edit', '4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'notes.txt': 'a\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'Notes.TXT', 'b\n')] }, 'invalid_edit', 'A path that is there in a different case');
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'É.txt', '1\n'), write(ws, 'é.txt', '2\n')] }, 'invalid_edit', 'Two paths with "É" and "é"');
});

test('home/edit/file-and-folder', 'A path that is a file and also a folder is invalid_edit', '4', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { notes: 'a file\n' } });
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'notes/a.md', 'a\n')] }, 'invalid_edit', 'A file in a folder with the name of a file');
});

test('home/edit/paths-after-last-change', 'The rules for two paths together apply to the files after the last change', '7.2', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'notes.txt': 'a\n' } });
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [write(ws, 'NOTES.txt', 'b\n'), { op: 'delete', path: ws.p('notes.txt') }] }), 'An edit that writes a path in a different case and then removes the first path');
  if (body !== null) t.ok(fileOf(body, ws.p('NOTES.txt')) !== undefined && fileOf(body, ws.p('notes.txt')) === undefined, 'The new version has only the new path');
});

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

// The most bytes that the suite sends for one test of a limit.
const budget = ctx => (['localhost', '127.0.0.1', '[::1]'].includes(new URL(ctx.origin).hostname) ? 70 * MiB : 20 * MiB);

test('home/edit/limit-inline-bytes', 'A "content" that is larger than "max_inline_bytes" after it is decoded is too_large', '6, 7.2', ['artifact'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_inline_bytes');
  if (limit > 16 * MiB) return t.untestable(`"max_inline_bytes" is ${limit}. The suite sends a maximum of 16 MiB in one call.`);
  const ws = await workspace(ctx, { files: { 'a.txt': 'a\n' } });
  const bytes = Buffer.alloc(limit + 1, 0x61);
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'ok.txt', 'ok\n'), write(ws, 'big.txt', bytes.toString())] }, 'too_large', `A "content" of ${limit + 1} bytes`, { changeIndex: 1 });
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'ok.txt', 'ok\n'), write(ws, 'big.txt', bytes.toString('base64'), { encoding: 'base64' })] }, 'too_large', `A base64 "content" of ${limit + 1} bytes when it is decoded`, { changeIndex: 1 });
}, 120_000);

test('home/edit/limit-inline-bytes-permitted', 'A base64 "content" of exactly "max_inline_bytes" after it is decoded is accepted', '6, 7.2', ['artifact'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_inline_bytes');
  if (limit > 16 * MiB) return t.untestable(`"max_inline_bytes" is ${limit}. The suite sends a maximum of 16 MiB in one call.`);
  if (limit > limitOf(ctx, 'max_file_bytes') || limit + 100_000 > limitOf(ctx, 'max_artifact_bytes')) return t.untestable('"max_inline_bytes" is not smaller than the other limits, so a different limit can be the cause of an error.');
  const ws = await workspace(ctx);
  const bytes = Buffer.alloc(limit, 0xff);
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [write(ws, 'big.bin', bytes.toString('base64'), { encoding: 'base64' })] }), `A base64 "content" of ${limit} bytes when it is decoded`);
  if (body !== null) t.equal(fileOf(body, ws.p('big.bin'))?.size, limit, 'The home stored the full file');
}, 120_000);

test('home/edit/limit-files', 'An edit that gives more files than "max_files" is too_large', '6, 7.2', ['create'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_files');
  if (limit > 5000) return t.untestable(`"max_files" is ${limit}. The suite writes a maximum of 5000 files in one edit.`);
  const ws = await workspace(ctx, { create: true });
  const files = count => Array.from({ length: count }, (_, index) => write(ws, `many/f${index}.txt`, `${index}\n`));
  await rejectedEdit(ctx, t, ws, { changes: files(limit) }, 'too_large', `An edit that gives ${limit + 1} files`);
  if (limit > 1) expectSuccess(t, await edit(ctx, ws, { changes: files(limit - 1) }), `An edit that gives ${limit} files, which is the limit`);
}, 180_000);

test('home/edit/limit-file-bytes', 'A change that makes a file larger than "max_file_bytes" is too_large', '6, 7.2', ['artifact'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_file_bytes');
  if (limit > budget(ctx)) return t.untestable(`"max_file_bytes" is ${limit}. The suite sends a maximum of ${budget(ctx)} bytes for this test.`);
  if (limit + 100_000 > limitOf(ctx, 'max_artifact_bytes')) return t.untestable('"max_artifact_bytes" is not larger than "max_file_bytes", so the suite cannot tell which limit is the cause of an error.');
  const ws = await workspace(ctx);
  const bytes = Buffer.alloc(limit, 0x61);
  bytes[0] = 0x62;
  // The file has exactly the limit. Then a "replace" makes it one byte larger.
  await mustEdit(ctx, ws, { changes: [await writeChange(ctx, ws.p('big.txt'), bytes, { id: ws.id })] }, `artifact_edit with a file of ${limit} bytes, which is "max_file_bytes"`);
  await rejectedEdit(ctx, t, ws, { changes: [write(ws, 'ok.txt', 'ok\n'), replace(ws, 'big.txt', 'b', 'bb')] }, 'too_large', `A "replace" that gives a file of ${limit + 1} bytes`, { changeIndex: 1 });
}, 300_000);

test('home/edit/limit-artifact-bytes', 'An edit that gives more bytes than "max_artifact_bytes" is too_large', '6, 7.2', ['create'], async (ctx, t) => {
  const limit = limitOf(ctx, 'max_artifact_bytes');
  const each = Math.min(limitOf(ctx, 'max_file_bytes'), limit);
  if (limit > budget(ctx)) return t.untestable(`"max_artifact_bytes" is ${limit}. The suite sends a maximum of ${budget(ctx)} bytes for this test.`);
  if (Math.ceil(limit / each) + 1 >= limitOf(ctx, 'max_files')) return t.untestable('"max_files" and "max_file_bytes" do not permit an artifact of "max_artifact_bytes".');
  const ws = await workspace(ctx, { create: true });
  let total = ws.descriptor.files.reduce((sum, file) => sum + file.size, 0);
  for (let index = 0; total <= limit; index += 1) {
    const change = await writeChange(ctx, ws.p(`part${index}.txt`), Buffer.alloc(each, 0x61 + (index % 26)), { id: ws.id });
    if (total + each > limit) {
      await rejectedEdit(ctx, t, ws, { changes: [change] }, 'too_large', `An edit that gives ${total + each} bytes in all. The limit is ${limit}.`);
      return;
    }
    await mustEdit(ctx, ws, { changes: [change] });
    total += each;
  }
}, 600_000);
