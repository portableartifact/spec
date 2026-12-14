// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// What the tests of the operations (pages "The artifact" and "Operations") have in common: a tool call with limits, the checks on a
// success and on an error, and a small artifact to work in. This file has no test: the command loads only the .mjs
// files that are directly in tests/home/.

import { randomBytes, createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import { request } from '../../../lib/http.mjs';
import { defineTest, TestStop } from '../../../lib/runner.mjs';
import { validateToolResult } from '../../../lib/schemas.mjs';
import { stopWhenUploadsWait, toolFailure, usableAddress } from '../../../lib/session.mjs';
import { htmlPage, deck, docx, FIXTURE_TEXT, pdf, pptx, xlsx } from '../../../lib/fixtures.mjs';

export const MAX_DOWNLOAD = 80 * 1024 * 1024;
const MAX_WAIT_S = 15;
const MAX_LOGGED = 200;

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const utf8 = text => Buffer.from(text, 'utf8');
/** A short text that no other test made. */
export const marker = () => `pa${randomBytes(6).toString('hex')}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** defineTest() with the name, the title, the specification section and the preconditions in one line. */
export function test(name, title, design, needs, run, timeoutMs) {
  return defineTest({ name, title, design, needs: ['user', ...needs], run, timeoutMs });
}

// ---------------------------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------------------------

// Each result that the tests of a run got, for the test "home/results/every-result-of-the-run".
// The key is the list ctx.artifacts, which all contexts of one run have in common.
const seen = new WeakMap();

/** { calls, wrong: [{ tool, isError, problems }], wrongCount, withError: the tools whose result has `error` with no isError } for the run of this context. */
export function resultsSeen(ctx) {
  if (!seen.has(ctx.artifacts)) seen.set(ctx.artifacts, { calls: 0, wrong: [], wrongCount: 0, withError: new Set() });
  return seen.get(ctx.artifacts);
}

async function remember(ctx, tool, result) {
  if (result.rpcError || result.http?.status !== 200) return;
  let check;
  try {
    check = await validateToolResult(tool, result.structured, { isError: result.isError });
  } catch (error) {
    if (error instanceof TypeError) return; // a tool with no published schema
    throw error;
  }
  const log = resultsSeen(ctx);
  log.calls += 1;
  if (!result.isError && isObject(result.structured) && Object.hasOwn(result.structured, 'error')) log.withError.add(tool);
  if (check.valid) return;
  log.wrongCount += 1;
  if (log.wrong.length < MAX_LOGGED) log.wrong.push({ tool, isError: result.isError, problems: check.problems.slice(0, 5) });
}

/**
 * One tool call for a user. It waits and tries again after HTTP 429, and it stops the test with `untestable` when the
 * home does not accept the token or the rate of the calls: then the answer says nothing about the operation.
 */
export async function call(ctx, tool, args, user = 'a') {
  const client = ctx.mcp(user);
  for (let attempt = 0; ; attempt += 1) {
    const result = await client.callTool(tool, args);
    const status = result.http?.status;
    if (status === 429) {
      const header = result.http.headers?.get?.('retry-after') ?? '';
      const wait = /^[0-9]+$/.test(header) ? Number(header) : Number.NaN;
      if (attempt < 3 && wait <= MAX_WAIT_S) {
        await sleep(Math.max(wait, 0.2) * 1000);
        continue;
      }
      throw new TestStop('untestable', `The home limits the rate of the calls (HTTP status 429 for ${tool}), so the test could not finish.`);
    }
    if (status === 401 && user !== 'none') throw new TestStop('untestable', `The home answered ${tool} with HTTP status 401: it does not accept the token of user ${user}.`);
    if (status === 403) throw new TestStop('untestable', `The home answered ${tool} with HTTP status 403: the token of user ${user} does not have the scope of the tool.`);
    await remember(ctx, tool, result);
    stopWhenUploadsWait(ctx.metadata, tool, args, result);
    return result;
  }
}

/** The JSON body of a result: the structured content, or the text when the home sent no structured content. */
export function bodyOf(result) {
  if (isObject(result?.structured)) return result.structured;
  return isObject(result?.textJson) ? result.textJson : null;
}

/** Records a check that the call gave a success. -> the body, or null. */
export function expectSuccess(t, result, what) {
  const failure = toolFailure(result);
  const body = failure === null ? bodyOf(result) : null;
  t.ok(body !== null, `${what}: expected a success result with a JSON object. ${failure === null ? (body === null ? 'The result has no JSON object.' : 'It came.') : `The home answered with ${failure.summary}.`}`);
  return body;
}

/** As expectSuccess(), for a step that only prepares the test: an error stops the test. */
export function needSuccess(result, what) {
  const failure = toolFailure(result);
  const body = failure === null ? bodyOf(result) : null;
  if (body === null) throw new Error(`The test could not be prepared. ${what}: ${failure === null ? 'the result has no JSON object' : `the home answered with ${failure.summary}`}.`);
  return body;
}

/**
 * Records checks that the call gave an error of the specification (page "Operations").
 *   codes         one code, or the codes that the specification permits
 *   rule          the identifier that `rule` must have, or a list: the files fail more than one check, and the home
 *                 can select which of these checks `rule` names
 *   changeIndex   a number: `change_index` must have it. null: there must be no `change_index`.
 * -> the object `error` of the body, or null.
 */
export function expectError(t, result, codes, what, { rule, changeIndex } = {}) {
  const list = Array.isArray(codes) ? codes : [codes];
  const wanted = list.map(code => `"${code}"`).join(' or ');
  const failure = toolFailure(result);
  if (failure === null) {
    t.fail(`${what}: expected the error ${wanted}, but the home accepted the call.`);
    return null;
  }
  const error = bodyOf(result)?.error;
  if (!result.isError || !isObject(error)) {
    t.fail(`${what}: expected a tool result with isError and the error ${wanted}. The home answered with ${failure.summary}.`);
    return null;
  }
  t.ok(list.includes(error.code), `${what}: expected the error ${wanted}. The home answered with ${failure.summary}.`);
  if (Array.isArray(rule) && rule.length > 1) t.ok(rule.includes(error.rule), `${what}: "rule" of the error names one of the checks that the files do not obey (${rule.join(', ')}). The home gave ${JSON.stringify(error.rule)?.slice(0, 80)}.`);
  else if (rule !== undefined) t.equal(error.rule, Array.isArray(rule) ? rule[0] : rule, `${what}: "rule" of the error names the validity check`);
  if (typeof changeIndex === 'number') t.equal(error.change_index, changeIndex, `${what}: "change_index" of the error gives the change that is the cause`);
  if (changeIndex === null) t.ok(error.change_index === undefined, `${what}: no one change is the cause, thus the error has no "change_index"`);
  return error;
}

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

/** GET of a download link, with no token and no cookie. Throws when the suite does not use the address. */
export async function download(ctx, url) {
  let target;
  try {
    target = usableAddress(url, ctx.origin);
  } catch (error) {
    throw new Error(`The home gave a link that the suite does not use: ${error.message}.`);
  }
  return request(target, { maxBytes: MAX_DOWNLOAD, timeoutMs: 60_000 });
}

/** The bytes of one item of `contents`: its text, or what its link gives. */
export async function itemBytes(ctx, item) {
  if (typeof item?.text === 'string') return utf8(item.text);
  if (typeof item?.url !== 'string') throw new Error(`An item of "contents" has no "text" and no "url": ${JSON.stringify(item)?.slice(0, 200)}`);
  const answer = await download(ctx, item.url);
  if (answer.status !== 200) throw new Error(`The download link of "${item.path}" answered with status ${answer.status}. Expected 200.`);
  return Buffer.from(answer.bytes);
}

/** The bytes of one file of a version, through artifact_read. Throws when the home does not give them. */
export async function readBytes(ctx, id, path, version) {
  const body = needSuccess(await call(ctx, 'artifact_read', { id, paths: [path], ...(version ? { version } : {}) }), `artifact_read of "${path}"`);
  const item = Array.isArray(body.contents) ? body.contents.find(entry => entry?.path === path) : undefined;
  if (item === undefined) throw new Error(`artifact_read gave no item for "${path}".`);
  return itemBytes(ctx, item);
}

export async function describe(ctx, id, version) {
  return needSuccess(await call(ctx, 'artifact_describe', { id, ...(version ? { version } : {}) }), 'artifact_describe');
}

export async function history(ctx, id, args = {}) {
  const body = needSuccess(await call(ctx, 'artifact_history', { id, ...args }), 'artifact_history');
  if (!Array.isArray(body.versions)) throw new Error('artifact_history gave no list "versions".');
  return body;
}

export const fileOf = (descriptor, path) => (Array.isArray(descriptor?.files) ? descriptor.files.find(file => file?.path === path) : undefined);
export const pathsOf = descriptor => (Array.isArray(descriptor?.files) ? descriptor.files.map(file => file.path).sort() : []);
const stateOf = descriptor => ({
  version: descriptor.version,
  title: descriptor.title,
  entry: descriptor.entry,
  capabilities: descriptor.capabilities ?? [],
  files: (descriptor.files ?? []).map(file => `${file.path} ${file.sha256}`).sort(),
});

/** Records a check that the artifact is as it was in `before` (a descriptor). */
export async function expectUnchanged(ctx, t, before, what) {
  const after = await describe(ctx, before.id);
  t.equal(stateOf(after), stateOf(before), `${what}: the version, the title, the entry, the capabilities and the files are as they were before`);
}

const readableTime = value => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) ? Date.parse(value) : Number.NaN);

/** Records a check that `value` is a time in UTC with "Z". -> milliseconds, or NaN. */
export function expectTime(t, value, what) {
  const time = readableTime(value);
  t.ok(Number.isFinite(time), `${what}: expected a time of RFC 3339 in UTC with "Z". The home gave ${JSON.stringify(value)?.slice(0, 80)}.`);
  return time;
}

/** Records a check that a link has a time in `expires` that is not yet there. */
export function expectExpires(t, holder, what) {
  const time = expectTime(t, holder?.expires, `${what}: "expires"`);
  if (!Number.isFinite(time)) return;
  t.ok(time > Date.now() - 1000, `${what}: "expires" is after the time of the call`);
  if (time > Date.now() + 3_660_000) t.note(`${what}: the link stops more than one hour after the call. We recommend a maximum of one hour (page "Operations").`);
}

/** Records a check that a link is not at the origin of the application of the home. */
export function expectOtherOrigin(t, ctx, url, what) {
  if (!URL.canParse(url)) {
    t.fail(`${what}: expected an address. The home gave ${JSON.stringify(url)?.slice(0, 100)}.`);
    return;
  }
  const origin = new URL(url).origin;
  t.ok(origin !== ctx.origin, `${what}: the link is not at the origin of the application (${ctx.origin}). Its origin is ${origin}.`);
}

/**
 * Waits for the end of a link, when that is soon. -> true when the time is over.
 * When it is not soon, it stops the test with `untestable`.
 */
export async function waitForEnd(holder, what) {
  const end = readableTime(holder?.expires);
  if (!Number.isFinite(end)) throw new Error(`${what}: "expires" is not a time, so the test cannot wait for it.`);
  const wait = end - Date.now();
  if (wait > 45_000) throw new TestStop('untestable', `${what} stops in ${Math.round(wait / 1000)} seconds. The suite waits a maximum of 45 seconds. To test this rule, run the home with a shorter life for its links.`);
  await sleep(Math.max(wait, 0) + 2000);
  return true;
}

/** Sends bytes to an upload link as the specification says: PUT, with no token. -> the response of request(). */
export async function putBytes(ctx, url, bytes) {
  let target;
  try {
    target = usableAddress(url, ctx.origin);
  } catch (error) {
    throw new Error(`The home gave an upload link that the suite does not use: ${error.message}.`);
  }
  return request(target, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: bytes, maxBytes: 1024 * 1024, timeoutMs: 120_000 });
}

/** As putBytes(), but with no Content-Length header: the body goes in chunks. -> { status } */
export async function putWithNoLength(ctx, url, bytes) {
  const target = usableAddress(url, ctx.origin);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(target, { method: 'PUT', agent: false, headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' } }, res => {
      resolve({ status: res.statusCode });
      req.destroy();
    });
    req.setTimeout(30_000, () => req.destroy(new Error('the upload link gave no answer in 30 seconds')));
    req.on('error', error => reject(new Error(`The PUT with no Content-Length got no status: ${error.message}.`)));
    req.end(bytes);
  });
}

/** artifact_upload for these bytes, and the PUT. -> { upload, url, expires } */
export async function upload(ctx, bytes, { id, user = 'a' } = {}) {
  const body = needSuccess(await call(ctx, 'artifact_upload', { size: bytes.length, sha256: sha256(bytes), ...(id ? { id } : {}) }, user), 'artifact_upload');
  const put = await putBytes(ctx, body.url, bytes);
  if (put.status < 200 || put.status > 299) throw new Error(`The test could not be prepared. The upload link answered the PUT of ${bytes.length} bytes with status ${put.status}.`);
  return body;
}

/** A `write` change for these bytes: in the call when the limits permit it, if not through artifact_upload. */
export async function writeChange(ctx, path, bytes, { id } = {}) {
  const limit = Number.isFinite(ctx.limits.max_inline_bytes) ? ctx.limits.max_inline_bytes : Infinity;
  if (bytes.length > limit) {
    if (!ctx.has('artifact_upload')) throw new TestStop('skip', `The test needs a file of ${bytes.length} bytes, which is more than max_inline_bytes (${limit}), and the home does not list the tool artifact_upload.`);
    return { op: 'write', path, upload: (await upload(ctx, bytes, { id })).upload };
  }
  const text = bytes.toString('utf8');
  return utf8(text).equals(bytes) ? { op: 'write', path, content: text } : { op: 'write', path, content: bytes.toString('base64'), encoding: 'base64' };
}

/** A limit of the home metadata, as a number. It stops the test when the home gives none. */
export function limitOf(ctx, name) {
  const value = ctx.limits[name];
  if (!Number.isSafeInteger(value) || value < 1) throw new TestStop('untestable', `"limits" of the home metadata has no usable "${name}", so the suite does not know the limit.`);
  return value;
}

// ---------------------------------------------------------------------------------------------
// An artifact to work in
// ---------------------------------------------------------------------------------------------

// For each kind with a text format: the entry, its media type, and a valid content that has a text of the caller.
const BASES = Object.freeze([
  { kind: 'document', type: 'text/markdown', entry: 'report.md', other: 'second.md', freeEntry: true, text: word => `# Report ${word}\n\nA document of the conformance suite.\n` },
  { kind: 'code', type: 'text/*', entry: 'main.py', other: 'second.py', freeEntry: true, text: word => `# ${word}\nprint("conformance")\n` },
  { kind: 'sheet', type: 'text/csv', entry: 'table.csv', other: 'second.csv', freeEntry: true, text: word => `item,cost\r\n${word},12\r\n` },
  { kind: 'diagram', type: 'application/vnd.mermaid', entry: 'flow.mmd', other: 'second.mmd', freeEntry: true, text: word => `flowchart TD\n  A[${word}] --> B[End]\n` },
  { kind: 'image', type: 'image/svg+xml', entry: 'logo.svg', other: 'second.svg', freeEntry: true, text: word => `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><title>${word}</title></svg>\n` },
  { kind: 'page', type: 'text/html', entry: 'index.html', freeEntry: false, text: word => Buffer.from(htmlPage({ title: word })).toString('utf8') },
  { kind: 'slides', type: 'text/html', entry: 'index.html', freeEntry: false, text: word => Buffer.from(deck({ title: word })).toString('utf8') },
]);

/** Each kind of the home that the suite can make from text. */
export function basesOf(ctx, { freeEntry = false, notCode = false } = {}) {
  return BASES.filter(base => Array.isArray(ctx.kinds[base.kind]) && (base.kind === 'code' || ctx.kinds[base.kind].includes(base.type)) && (!freeEntry || base.freeEntry) && (!notCode || base.kind !== 'code'));
}

/** The first kind of the home that the suite can make from text, or a TestStop. */
export function baseOf(ctx, { freeEntry = false, notCode = false } = {}) {
  const [found] = basesOf(ctx, { freeEntry, notCode });
  if (found === undefined) {
    throw new TestStop('skip', `The home lists no kind with a text format${freeEntry ? ' in which the entry can have a name that the author selects' : ''}${notCode ? ', other than "code",' : ''} that the suite can use for this test.`);
  }
  return found;
}

// The folder of the suite in an artifact that the person named with --artifact.
const FOLDER = 'pa-conformance';

/**
 * An artifact with the files of the test, to edit freely:
 *   - at a home with artifact_create: a new artifact;
 *   - at a home without it: the artifact of --artifact, with the files in the folder "pa-conformance".
 * options: { files: { name: text or bytes }, title, capabilities, freeEntry, notCode, create }
 *   create  true: the test needs an artifact of its own, and cannot use that of --artifact
 * -> { id, version, descriptor, entry, kind, base, p(name) }   p() gives the path of a file of the test
 */
export async function workspace(ctx, { files = {}, title, capabilities, freeEntry, notCode, create = false } = {}) {
  const list = Object.entries(files).map(([name, content]) => ({ name, bytes: typeof content === 'string' ? utf8(content) : Buffer.from(content) }));
  if (ctx.has('artifact_create')) {
    const base = baseOf(ctx, { freeEntry, notCode });
    const word = marker();
    const descriptor = await ctx.newArtifact({
      kind: base.kind,
      entry: base.entry,
      title,
      capabilities,
      files: [{ path: base.entry, text: base.text(word) }, ...list.map(file => ({ path: file.name, bytes: file.bytes }))],
    });
    return { id: descriptor.id, version: descriptor.version, descriptor, entry: base.entry, kind: base.kind, base, word, p: name => name };
  }
  if (create || freeEntry || notCode || title !== undefined || capabilities !== undefined || !ctx.givenArtifact) {
    throw new TestStop('skip', 'The home does not list the tool artifact_create, and this test needs an artifact of its own.');
  }
  const before = await describe(ctx, ctx.givenArtifact);
  if (!['editor', 'owner'].includes(before.access?.role) || before.access?.edit_files === false) {
    throw new TestStop('skip', 'The run has no artifact whose files user a can edit: the role in the artifact of --artifact is not "editor" or "owner", or "edit_files" is false.');
  }
  const p = name => `${FOLDER}/${name}`;
  const wanted = [{ name: 'run.txt', bytes: utf8(`${marker()}\n`) }, ...list];
  const changes = pathsOf(before).filter(path => path.startsWith(`${FOLDER}/`) && path !== before.entry).map(path => ({ op: 'delete', path }));
  for (const file of wanted) changes.push(await writeChange(ctx, p(file.name), file.bytes, { id: before.id }));
  const descriptor = needSuccess(await call(ctx, 'artifact_edit', { id: before.id, base_version: before.version, message: 'The conformance suite prepares a test.', changes }), 'artifact_edit in the artifact of --artifact');
  return { id: descriptor.id, version: descriptor.version, descriptor, entry: descriptor.entry, kind: descriptor.kind, base: null, word: null, p };
}

// ---------------------------------------------------------------------------------------------
// An artifact to render
// ---------------------------------------------------------------------------------------------

const OFFICE = 'application/vnd.openxmlformats-officedocument.';
// The formats that a home can render when it does not render text formats. A home MUST give text/markdown for each of
// them that it lists (for PDF: in the kind `file`). text: a text that is in the file. other(): a different correct file.
const RENDERABLE = Object.freeze([
  { kind: 'document', type: `${OFFICE}wordprocessingml.document`, entry: 'report.docx', bytes: () => docx(), text: FIXTURE_TEXT.docx[0], other: () => docx({ paragraphs: ['A different text of the conformance suite.'] }) },
  { kind: 'slides', type: `${OFFICE}presentationml.presentation`, entry: 'deck.pptx', bytes: () => pptx(), text: FIXTURE_TEXT.pptx[0][1], other: () => pptx({ slides: [['A different deck', 'Only one slide.']] }) },
  { kind: 'sheet', type: `${OFFICE}spreadsheetml.sheet`, entry: 'costs.xlsx', bytes: () => xlsx(), text: 'Paper' },
  { kind: 'file', type: 'application/pdf', entry: 'report.pdf', bytes: () => pdf(), text: FIXTURE_TEXT.pdf, other: () => pdf({ text: 'A different text' }) },
]);
const rendersOf = descriptor => (Array.isArray(descriptor?.renders) ? descriptor.renders.filter(item => typeof item === 'string') : []);
const subjects = new WeakMap(); // session -> Map of a format -> a promise of a subject

/**
 * An artifact whose descriptor has "renders" (with this format, when the call gives one), or a TestStop.
 *   1. the artifact that workspace() gives; 2. a deck; 3. a file of each other format that the home lists.
 * -> { id, version, descriptor, kind, entry, text, other }   text: a text that the Markdown must have, or null.
 *    other: gives a different correct entry file, or null.
 * The tests that only read use one artifact together. `fresh` makes one that the test can edit.
 */
export async function renderSubject(ctx, format, { fresh = false } = {}) {
  const make = async () => {
    const good = descriptor => (format === undefined ? rendersOf(descriptor).length > 0 : rendersOf(descriptor).includes(format));
    const ws = await workspace(ctx);
    const seen = [`"${ws.entry}" (kind "${ws.kind}")`];
    if (good(ws.descriptor)) {
      // A home can read the text of an image or of the head of a page in a different way.
      return { ...ws, text: ['document', 'code', 'sheet'].includes(ws.kind) ? ws.word : null, other: ws.base === null ? null : () => utf8(ws.base.text('later')) };
    }
    if (ctx.has('artifact_create')) {
      const deckForm = { kind: 'slides', type: 'text/html', entry: 'index.html', bytes: () => deck(), text: FIXTURE_TEXT.deck[0].text, other: () => deck({ title: 'Later', slides: [{ id: 'later', title: 'Later', text: 'A different deck.' }] }) };
      for (const item of [deckForm, ...RENDERABLE]) {
        if (item.kind === ws.kind && item.entry === ws.entry) continue;
        if (!Array.isArray(ctx.kinds[item.kind]) || !ctx.kinds[item.kind].includes(item.type)) continue;
        const descriptor = await ctx.newArtifact({ kind: item.kind, entry: item.entry, files: [{ path: item.entry, bytes: Buffer.from(item.bytes()) }] });
        seen.push(`"${item.entry}" (kind "${item.kind}")`);
        if (good(descriptor)) return { id: descriptor.id, version: descriptor.version, descriptor, kind: item.kind, entry: item.entry, text: item.text, other: item.other ?? null, p: name => name };
      }
    }
    throw new TestStop('skip', `No artifact of the suite has "renders"${format === undefined ? '' : ` with "${format}"`}. The suite looked at: ${seen.join(', ')}.`);
  };
  if (fresh) return make();
  if (!subjects.has(ctx)) subjects.set(ctx, new Map());
  const known = subjects.get(ctx);
  if (!known.has(format)) known.set(format, make());
  return known.get(format);
}

/**
 * artifact_edit on a workspace. `args` gets id, base_version and message unless it has them (a value of undefined
 * leaves the field out). A success moves the workspace to the new version.
 */
export async function edit(ctx, ws, args) {
  const result = await call(ctx, 'artifact_edit', { id: ws.id, base_version: ws.version, message: 'An edit of the conformance suite.', ...args });
  const body = toolFailure(result) === null ? bodyOf(result) : null;
  if (body !== null && typeof body.version === 'string') {
    ws.version = body.version;
    ws.descriptor = body;
  }
  return result;
}

/** edit() for a step that only prepares the test. -> the descriptor */
export async function mustEdit(ctx, ws, args, what = 'artifact_edit') {
  return needSuccess(await edit(ctx, ws, args), what);
}

/** An edit that the home must reject with this error, and that must leave the artifact as it was. */
export async function rejectedEdit(ctx, t, ws, args, codes, what, options) {
  const before = ws.descriptor;
  const error = expectError(t, await edit(ctx, ws, args), codes, what, options);
  if (error !== null) await expectUnchanged(ctx, t, before, what);
  return error;
}
