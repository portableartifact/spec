// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// artifact_upload: the result, the link, the one use of an identifier, and the checks on the bytes (design sections
// 7.3 and 15.5). The last test of this file looks at each result that the tests of the operations got.

import { randomBytes } from 'node:crypto';

import { toolFailure } from '../../lib/session.mjs';
import {
  baseOf, bodyOf, call, download, edit, expectError, expectExpires, expectOtherOrigin, expectSuccess, fileOf, isObject, limitOf,
  marker, mustEdit, needSuccess, putBytes, putWithNoLength, readBytes, rejectedEdit, resultsSeen, sha256, test, upload, utf8, waitForEnd, workspace,
} from './support/operations.mjs';

// The statuses of the upload link: page "Operations", artifact_upload.
const isGood = status => status === 204;
// Bytes that are not valid UTF-8 and that no other test sent.
const newBytes = (size = 600) => Buffer.concat([Buffer.from([0xff, 0x00, 0xfe]), randomBytes(size)]);
const writeUpload = (ws, name, id) => ({ op: 'write', path: ws.p(name), upload: id });

async function newUpload(ctx, bytes, more = {}) {
  return needSuccess(await call(ctx, 'artifact_upload', { size: bytes.length, sha256: sha256(bytes), ...more }), 'artifact_upload');
}

test('home/upload/tool-is-there', 'A home that lists a format that is not text gives artifact_upload', '7', [], async (ctx, t) => {
  const isText = type => /^text\//.test(type) || ['image/svg+xml', 'application/json', 'application/xml', 'application/yaml', 'application/vnd.mermaid', 'application/vnd.vegalite+json', 'application/x-ipynb+json'].includes(type);
  const formats = Object.entries(ctx.kinds).flatMap(([kind, types]) => (Array.isArray(types) ? types.filter(type => typeof type === 'string' && !isText(type)).map(type => `${type} for "${kind}"`) : []));
  if (formats.length === 0) return t.skip('The home metadata lists only text formats, thus artifact_upload is optional.');
  t.ok(ctx.has('artifact_upload'), `The home lists ${formats.slice(0, 3).join(', ')}${formats.length > 3 ? ' and more' : ''}. Such a home MUST give the tool artifact_upload.`);
});

test('home/upload/result', 'artifact_upload gives an identifier, an address and a time', '7.3', ['upload'], async (ctx, t) => {
  const bytes = newBytes();
  const body = expectSuccess(t, await call(ctx, 'artifact_upload', { size: bytes.length, sha256: sha256(bytes) }), 'artifact_upload');
  if (body === null) return;
  t.ok(typeof body.upload === 'string' && body.upload !== '', '"upload" is the identifier of the upload');
  t.ok(typeof body.url === 'string' && URL.canParse(body.url), '"url" is an address');
  expectExpires(t, body, 'The upload link');
});

test('home/upload/not-application-origin', 'The upload link is not at the origin of the application', '7, 7.3', ['upload'], async (ctx, t) => {
  expectOtherOrigin(t, ctx, (await newUpload(ctx, newBytes())).url, 'The link of artifact_upload');
});

test('home/upload/different-links', 'Each call of artifact_upload gives a different identifier and a different link', '7, 7.3', ['upload'], async (ctx, t) => {
  const bytes = newBytes();
  const one = await newUpload(ctx, bytes);
  const two = await newUpload(ctx, bytes);
  t.ok(one.upload !== two.upload, 'The identifiers are different, also for the same size and hash');
  t.ok(one.url !== two.url, 'The links are different');
});

test('home/upload/put-and-write', 'The bytes that a client sends with PUT and no token can be used in a "write"', '7.2, 7.3', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const bytes = newBytes();
  const link = await newUpload(ctx, bytes, { id: ws.id });
  const put = await putBytes(ctx, link.url, bytes);
  t.ok(isGood(put.status), `PUT of the bytes with no access token is accepted. The status is ${put.status}.`);
  if (!isGood(put.status)) return;
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [writeUpload(ws, 'logo.bin', link.upload)] }), 'A "write" with "upload"');
  if (body === null) return;
  t.equal({ size: fileOf(body, ws.p('logo.bin'))?.size, sha256: fileOf(body, ws.p('logo.bin'))?.sha256 }, { size: bytes.length, sha256: sha256(bytes) }, 'The stored file has the size and the hash of the bytes that the client sent');
  t.equal(sha256(await readBytes(ctx, ws.id, ws.p('logo.bin'))), sha256(bytes), 'artifact_read gives those bytes');
});

test('home/upload/larger-than-inline', 'A file that is larger than "max_inline_bytes" goes through artifact_upload', '7.2, 7.3', ['upload', 'artifact'], async (ctx, t) => {
  const size = limitOf(ctx, 'max_inline_bytes') + 1;
  if (size > limitOf(ctx, 'max_file_bytes')) return t.skip('"max_inline_bytes" is not smaller than "max_file_bytes", so no file is between the two limits.');
  if (size > 20 * 1024 * 1024) return t.untestable(`"max_inline_bytes" is ${size - 1}. The suite sends a maximum of 20 MiB for this test.`);
  const ws = await workspace(ctx);
  const bytes = newBytes(size - 3);
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [writeUpload(ws, 'big.bin', (await upload(ctx, bytes, { id: ws.id })).upload)] }), `A "write" with an upload of ${size} bytes`);
  if (body !== null) t.equal(fileOf(body, ws.p('big.bin'))?.sha256, sha256(bytes), 'The stored bytes are those that the client sent');
}, 180_000);

test('home/upload/empty-file', 'An upload can have the size 0', '7.3', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const bytes = Buffer.alloc(0);
  const answer = expectSuccess(t, await call(ctx, 'artifact_upload', { size: 0, sha256: sha256(bytes) }), 'artifact_upload with "size": 0');
  if (answer === null) return;
  const put = await putBytes(ctx, answer.url, bytes);
  t.ok(isGood(put.status), `PUT of an empty body is accepted. The status is ${put.status}.`);
  if (!isGood(put.status)) return;
  const body = expectSuccess(t, await edit(ctx, ws, { changes: [writeUpload(ws, 'empty.txt', answer.upload)] }), 'A "write" with an empty upload');
  if (body !== null) t.equal(fileOf(body, ws.p('empty.txt'))?.size, 0, 'The stored file is empty');
});

test('home/upload/link-one-time', 'The upload link accepts the bytes one time only', '7, 7.3', ['upload'], async (ctx, t) => {
  const bytes = newBytes();
  const link = await newUpload(ctx, bytes);
  t.ok(isGood((await putBytes(ctx, link.url, bytes)).status), 'The first PUT is accepted');
  const second = await putBytes(ctx, link.url, bytes);
  t.equal(second.status, 409, 'The home answers a second PUT to the same link with status 409');
});

test('home/upload/identifier-one-time', 'A value of "upload" works one time only', '7.3, 15.5', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const { upload: first } = await upload(ctx, newBytes(), { id: ws.id });
  await mustEdit(ctx, ws, { changes: [writeUpload(ws, 'one.bin', first)] });
  await rejectedEdit(ctx, t, ws, { changes: [writeUpload(ws, 'two.bin', first)] }, 'invalid_edit', 'A second edit with the same "upload"', { changeIndex: 0 });
});

test('home/upload/identifier-two-times-in-one-edit', 'A value of "upload" does not work in two changes of one edit', '7.3, 15.5', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const { upload: id } = await upload(ctx, newBytes(), { id: ws.id });
  await rejectedEdit(ctx, t, ws, { changes: [writeUpload(ws, 'one.bin', id), writeUpload(ws, 'two.bin', id)] }, 'invalid_edit', 'One edit with the same "upload" in two changes', { changeIndex: 1 });
});

test('home/upload/incorrect-bytes', 'Bytes that do not agree with "size" and "sha256" cannot be used', '7.3', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const bytes = newBytes();
  const other = Buffer.from(bytes);
  other[10] ^= 0xff;
  // The statuses: 422 for a different hash; 400 when Content-Length is not `size`.
  for (const [sent, why, statuses] of [[other, 'the same size and a different hash', [422]], [bytes.subarray(0, 100), 'a smaller size', [400]], [Buffer.concat([bytes, bytes]), 'a larger size', [400]]]) {
    const link = await newUpload(ctx, bytes, { id: ws.id });
    let status = 'no answer';
    try {
      ({ status } = await putBytes(ctx, link.url, sent));
      t.ok(statuses.includes(status), `The PUT of bytes with ${why} gets the status ${statuses.join(' or ')}. The status is ${status}.`);
    } catch (error) {
      if (error?.name !== 'HttpError') throw error;
      t.note(`The home closed the connection during the PUT of bytes with ${why}.`);
    }
    await rejectedEdit(ctx, t, ws, { changes: [writeUpload(ws, 'wrong.bin', link.upload)] }, 'invalid_edit', `A "write" after a PUT of bytes with ${why} (status of the PUT: ${status})`, { changeIndex: 0 });
  }
});

test('home/upload/no-length', 'A PUT with no Content-Length gets the status 400 and does not use the link', '7.3', ['upload'], async (ctx, t) => {
  const bytes = newBytes();
  const link = await newUpload(ctx, bytes);
  const first = await putWithNoLength(ctx, link.url, bytes);
  t.equal(first.status, 400, 'The PUT gives no length, so its status is 400');
  if (first.status !== 400) return;
  t.equal((await putBytes(ctx, link.url, bytes)).status, 204, 'After the status 400, the link is not used: a PUT with the correct length gets the status 204');
});

test('home/upload/link-after-failure', 'A PUT whose bytes have a different hash uses the link', '7, 7.3', ['upload'], async (ctx, t) => {
  const bytes = newBytes();
  const other = Buffer.from(bytes);
  other[10] ^= 0xff;
  const link = await newUpload(ctx, bytes);
  t.equal((await putBytes(ctx, link.url, other)).status, 422, 'The first PUT has the correct length and a different hash, so its status is 422');
  t.equal((await putBytes(ctx, link.url, bytes)).status, 409, 'The home read the body of the first PUT, so the link is used: the second PUT gets the status 409');
});

test('home/upload/no-bytes', 'An upload whose bytes did not come cannot be used', '7.3', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const link = await newUpload(ctx, newBytes(), { id: ws.id });
  await rejectedEdit(ctx, t, ws, { changes: [writeUpload(ws, 'a.bin', link.upload)] }, 'invalid_edit', 'A "write" before the PUT', { changeIndex: 0 });
});

test('home/upload/unknown-identifier', 'A value of "upload" that the home did not give is invalid_edit', '7.3', ['artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  // For a home with no artifact_upload, the specification does not say which of the two codes applies.
  const given = ctx.has('artifact_upload');
  await rejectedEdit(ctx, t, ws, { changes: [writeUpload(ws, 'a.bin', `up_${marker()}`)] }, given ? 'invalid_edit' : ['invalid_edit', 'unsupported'], 'A "write" with an unknown "upload"', given ? { changeIndex: 0 } : {});
});

test('home/upload/other-user', 'Only the user who made an upload can use it', '7.3', ['upload', 'create', 'second-user'], async (ctx, t) => {
  const bytes = newBytes();
  const { upload: id } = await upload(ctx, bytes);
  const base = baseOf(ctx);
  const args = { title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: base.entry, content: base.text(marker()) }, { path: 'a.bin', upload: id }] };
  const refused = await call(ctx, 'artifact_create', args, 'b');
  if (toolFailure(refused)?.code === 'forbidden') return t.skip('User b is not permitted to create an artifact at this home, so the suite has no call in which user b can use the upload.');
  const error = expectError(t, refused, 'invalid_edit', 'artifact_create by user b, with the upload of user a');
  if (error !== null) {
    const unknown = `up_${marker()}`;
    const same = await call(ctx, 'artifact_create', { ...args, files: [args.files[0], { path: 'a.bin', upload: unknown }] }, 'b');
    const other = bodyOf(same)?.error;
    const plain = (value, name) => ({ code: value?.code, message: String(value?.message).replaceAll(name, 'UPLOAD') });
    t.equal(plain(error, id), plain(other, unknown), 'The error must be the same as that for an "upload" that the home does not know. The message must not tell that the upload is from a different user');
  }
  const own = expectSuccess(t, await call(ctx, 'artifact_create', args), 'artifact_create by user a, with the same upload');
  if (own !== null) t.equal(fileOf(own, 'a.bin')?.sha256, sha256(bytes), 'The upload continues to work for user a');
});

test('home/upload/for-one-artifact', 'An upload that was made for one artifact works only in an edit of that artifact', '7.3', ['upload', 'create'], async (ctx, t) => {
  const bytes = newBytes();
  const own = await workspace(ctx, { create: true });
  const other = await workspace(ctx, { create: true });
  if (own.id === other.id) return t.untestable('The suite could not get two artifacts.');
  const { upload: id } = await upload(ctx, bytes, { id: own.id });
  expectError(t, await edit(ctx, other, { changes: [writeUpload(other, 'a.bin', id)] }), 'invalid_edit', 'An edit of a different artifact, with the upload of the first artifact');
  const body = expectSuccess(t, await edit(ctx, own, { changes: [writeUpload(own, 'a.bin', id)] }), 'An edit of the first artifact, with the same upload');
  if (body !== null) t.equal(fileOf(body, own.p('a.bin'))?.sha256, sha256(bytes), 'The upload continues to work for its artifact');
});

test('home/upload/for-one-artifact-in-create', 'An upload that was made for one artifact does not work in artifact_create or in artifact_import', '7.3', ['upload', 'create'], async (ctx, t) => {
  const ws = await workspace(ctx, { create: true });
  const base = baseOf(ctx);
  const { upload: id } = await upload(ctx, newBytes(), { id: ws.id });
  expectError(t, await call(ctx, 'artifact_create', {
    title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: base.entry, content: base.text(marker()) }, { path: 'a.bin', upload: id }],
  }), 'invalid_edit', 'artifact_create with an upload that was made with the "id" of an artifact');
  if (!ctx.has('artifact_import')) return;
  // The bundle is correct, so the upload is the only cause of the error.
  const answer = await download(ctx, needSuccess(await call(ctx, 'artifact_export', { id: ws.id }), 'artifact_export').url);
  if (answer.status !== 200) throw new Error(`The link of artifact_export answered with status ${answer.status}.`);
  const bundle = await upload(ctx, Buffer.from(answer.bytes), { id: ws.id });
  expectError(t, await call(ctx, 'artifact_import', { bundle_upload: bundle.upload }), 'invalid_request', 'artifact_import of a correct bundle whose upload was made with the "id" of an artifact');
});

test('home/upload/identifier-two-times-in-one-create', 'A value of "upload" does not work in two files of one artifact_create', '7.3, 15.5', ['upload', 'create'], async (ctx, t) => {
  const { upload: id } = await upload(ctx, newBytes());
  const base = baseOf(ctx);
  expectError(t, await call(ctx, 'artifact_create', {
    title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: base.entry, content: base.text(marker()) }, { path: 'a.bin', upload: id }, { path: 'b.bin', upload: id }],
  }), 'invalid_edit', 'artifact_create with the same "upload" in two files');
});

test('home/upload/size-of-a-bundle', 'A call with no "id" accepts the size of a bundle, also when it is larger than the limit for one file', '7.3', ['upload', 'import'], async (ctx, t) => {
  const file = limitOf(ctx, 'max_file_bytes');
  const total = limitOf(ctx, 'max_artifact_bytes');
  if (total <= file) return t.skip('"max_artifact_bytes" is not larger than "max_file_bytes", so no size is between the two limits.');
  expectSuccess(t, await call(ctx, 'artifact_upload', { size: total, sha256: sha256(marker()) }), `artifact_upload with a "size" of ${total} bytes, which is "max_artifact_bytes". A bundle can have the files of an artifact of that size`);
});

test('home/upload/in-create', 'A file of artifact_create can come from an upload', '7.3, 7.4', ['upload', 'create'], async (ctx, t) => {
  const bytes = newBytes();
  const { upload: id } = await upload(ctx, bytes);
  const base = baseOf(ctx);
  const body = expectSuccess(t, await call(ctx, 'artifact_create', {
    title: `Conformance ${marker()}`, kind: base.kind, entry: base.entry, files: [{ path: base.entry, content: base.text(marker()) }, { path: 'a.bin', upload: id }],
  }), 'artifact_create with a file that has "upload"');
  if (body !== null) t.equal(fileOf(body, 'a.bin')?.sha256, sha256(bytes), 'The stored bytes are those of the upload');
});

test('home/upload/in-import', '"bundle_upload" takes a bundle from an upload, one time only', '7.3, 7.4', ['upload', 'import', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx, { files: { 'a.txt': `${marker()}\n` } });
  const answer = await download(ctx, needSuccess(await call(ctx, 'artifact_export', { id: ws.id }), 'artifact_export').url);
  if (answer.status !== 200) throw new Error(`The link of artifact_export answered with status ${answer.status}.`);
  const { upload: id } = await upload(ctx, Buffer.from(answer.bytes));
  const body = expectSuccess(t, await call(ctx, 'artifact_import', { bundle_upload: id }), 'artifact_import with "bundle_upload"');
  if (body === null) return;
  t.ok(body.id !== ws.id, 'The result is a new artifact');
  t.equal(fileOf(body, ws.p('a.txt'))?.sha256, fileOf(ws.descriptor, ws.p('a.txt'))?.sha256, 'The new artifact has the files of the bundle');
  expectError(t, await call(ctx, 'artifact_import', { bundle_upload: id }), 'invalid_request', 'A second artifact_import with the same "bundle_upload"');
});

test('home/upload/import-unknown-identifier', 'A "bundle_upload" that the home did not give is invalid_request', '7.3, 7.4', ['upload', 'import'], async (ctx, t) => {
  expectError(t, await call(ctx, 'artifact_import', { bundle_upload: `up_${marker()}` }), 'invalid_request', 'artifact_import with an unknown "bundle_upload"');
});

test('home/upload/import-one-argument', 'artifact_import needs exactly one of "bundle_url" and "bundle_upload"', '7.4', ['import', 'upload'], async (ctx, t) => {
  expectError(t, await call(ctx, 'artifact_import', {}), 'invalid_request', 'artifact_import with none of the two fields');
  // The home does the check for "unsupported" first, and it can refuse this address.
  expectError(t, await call(ctx, 'artifact_import', { bundle_url: 'https://not-listed.invalid/bundle.zip', bundle_upload: 'up_1' }), ['invalid_request', 'unsupported'], 'artifact_import with the two fields');
});

test('home/upload/too-large', 'A "size" that is larger than each limit of the home is too_large', '7.3', ['upload'], async (ctx, t) => {
  expectError(t, await call(ctx, 'artifact_upload', { size: 2 ** 50, sha256: sha256('x') }), 'too_large', 'artifact_upload with a size of 2^50 bytes');
});

test('home/upload/too-large-for-artifact', 'With "id", a "size" that is larger than "max_file_bytes" is too_large', '7.3', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const size = limitOf(ctx, 'max_file_bytes') + 1;
  expectError(t, await call(ctx, 'artifact_upload', { id: ws.id, size, sha256: sha256('x') }), 'too_large', `artifact_upload for an artifact, with a size of ${size} bytes`);
});

test('home/upload/invalid-arguments', 'An argument of artifact_upload that is not there or has an incorrect format is invalid_request', '7.3, 7.7', ['upload'], async (ctx, t) => {
  const good = { size: 3, sha256: sha256('abc') };
  for (const [args, why] of [
    [{ sha256: good.sha256 }, 'no "size"'], [{ size: 3 }, 'no "sha256"'], [{ ...good, size: -1 }, 'a "size" of -1'], [{ ...good, size: 1.5 }, 'a "size" of 1.5'],
    [{ ...good, size: '3' }, 'a "size" that is text'], [{ ...good, sha256: 'abc' }, 'a "sha256" of 3 characters'], [{ ...good, sha256: good.sha256.toUpperCase() }, 'a "sha256" in upper case'],
  ]) expectError(t, await call(ctx, 'artifact_upload', args), 'invalid_request', `artifact_upload with ${why}`);
});

test('home/upload/unknown-artifact', 'artifact_upload with an "id" that is not there is not_found', '7.3, 7.7', ['upload'], async (ctx, t) => {
  if (typeof ctx.metadata.artifacts !== 'string') return t.untestable('The home metadata has no "artifacts", so the suite cannot make an "id" of this home.');
  expectError(t, await call(ctx, 'artifact_upload', { id: `${ctx.metadata.artifacts}${marker()}`, size: 3, sha256: sha256('abc') }), 'not_found', 'artifact_upload for an artifact that is not there');
});

test('home/upload/link-stops', 'The upload link stops at the time in "expires"', '7, 7.3', ['upload'], async (ctx, t) => {
  const bytes = newBytes();
  const link = await newUpload(ctx, bytes);
  await waitForEnd(link, 'The upload link');
  const put = await putBytes(ctx, link.url, bytes);
  t.equal(put.status, 404, 'After "expires", the home answers the PUT with status 404');
}, 120_000);

test('home/upload/unused-is-removed', 'The home removes an upload that no call used at the time in "expires"', '7.3', ['upload', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  const link = await upload(ctx, utf8(`${marker()}\n`), { id: ws.id });
  await waitForEnd(link, 'The upload');
  await rejectedEdit(ctx, t, ws, { changes: [writeUpload(ws, 'late.txt', link.upload)] }, 'invalid_edit', 'A "write" with the upload after "expires"', { changeIndex: 0 });
}, 120_000);

// This test is the last one of the last file, in the sequence in which the command loads the files.
test('home/results/no-error-field', 'A result of a call without an error has no field "error"', '7', [], async (ctx, t) => {
  const log = resultsSeen(ctx);
  if (log.calls === 0 && ctx.has('artifact_list') && ctx.hasUser('a')) await call(ctx, 'artifact_list', {});
  if (log.calls === 0) return t.untestable('No other test of the operations ran before this one, so there is no result to examine.');
  t.equal([...log.withError], [], `The tools that gave a field "error" in a result without "isError", in ${log.calls} results`);
});

test('home/results/every-result-of-the-run', 'Each result that the tests of the operations got agrees with the published output schema', '7, 15.4', [], async (ctx, t) => {
  const log = resultsSeen(ctx);
  if (log.calls === 0) {
    // The test runs alone: one call gives it something to examine.
    const answer = await call(ctx, 'artifact_describe', { id: ctx.givenArtifact ?? `${ctx.metadata.artifacts}${marker()}` });
    if (!isObject(bodyOf(answer))) return t.untestable('No other test ran before this one, and artifact_describe gave no result.');
    t.note('No other test ran before this one. It examined one call only.');
  }
  t.equal(log.wrongCount, 0, `Of ${log.calls} tool results, the number that does not agree with the published output schema of the tool`);
  for (const item of log.wrong.slice(0, 20)) {
    t.fail(`${item.tool}, ${item.isError ? 'an error' : 'a success'}: ${item.problems.map(problem => `${problem.path} ${problem.message}`).join('; ')}`);
  }
});
