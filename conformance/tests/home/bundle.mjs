// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of the bundle: export, import, bundles that a home must refuse, and the way back to a home
// (pages "The bundle", "Kinds" and "Operations").
//
// The first part of this file has the small tools that the content tests share. kinds.mjs, display.mjs and
// runtime.mjs import them from here, because this file is the first of the four that the command loads.

import {
  hostileBundle, isValidUtf8, kindAccepts, limitsFromHome, makeBundle, mediaTypeOf, readBundle, sha256Hex, toBytes,
} from '../../lib/bundle.mjs';
import { buildFixture, docx, fixtureApplies, listFixtures, loadFixture, RULES, validityProblems, xlsx } from '../../lib/fixtures.mjs';
import { isLoopbackHost, request } from '../../lib/http.mjs';
import { defineTest, stopAsSkip, stopAsUntestable } from '../../lib/runner.mjs';
import { validateDocument } from '../../lib/schemas.mjs';
import { stopWhenUploadsWait, toolFailure, usableAddress } from '../../lib/session.mjs';
import { pageText } from '../../lib/pages.mjs';

// ---------------------------------------------------------------------------------------------
// Tools that the content tests share
// ---------------------------------------------------------------------------------------------

const MAX_WAIT_S = 15;
const DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const list = values => values.map(value => `\`${value}\``).join(' or ');

/**
 * Calls a tool of the home and gives what a test needs:
 *   { ok, body, error, code, rule, status, summary, result }
 * ok is true for a success result with an object in it. `error` is the error body of the specification.
 * A home that answers 429 gets more time. When it still answers 429, the test is untestable: a rate limit
 * says nothing about the rule of the test.
 */
export async function call(ctx, name, args, user = 'a') {
  const client = ctx.mcp(user);
  for (let attempt = 0; ; attempt += 1) {
    const result = await client.callTool(name, args);
    const status = result.http?.status ?? null;
    if (status === 429) {
      const wait = Number(result.http?.headers?.get?.('retry-after'));
      if (attempt < 3 && Number.isFinite(wait) && wait <= MAX_WAIT_S) {
        await sleep(Math.max(wait, 0.2) * 1000);
        continue;
      }
      stopAsUntestable(`The home answered ${name} with HTTP status 429 (a rate limit), also after the suite waited. Run the test again later, or raise the limit for the run.`);
    }
    stopWhenUploadsWait(ctx.metadata, name, args, result);
    const failure = toolFailure(result);
    const body = isObject(result.structured) ? result.structured : isObject(result.textJson) ? result.textJson : null;
    const error = failure !== null && isObject(body?.error) ? body.error : null;
    return {
      ok: failure === null && body !== null,
      body,
      error,
      code: failure?.code ?? null,
      rule: typeof error?.rule === 'string' ? error.rule : null,
      status,
      summary: failure?.summary ?? (body === null ? 'a result with no JSON object in it' : 'a success result'),
      result,
    };
  }
}

/** The body of a call that a test needs to go well. Throws (the test fails) when it did not. */
export function must(got, what) {
  if (!got.ok) throw new Error(`${what}: expected a success result. The home answered with ${got.summary}.`);
  return got.body;
}

/**
 * Records that a home refused a call as the specification says.
 *   codes   the error codes that the specification permits here
 *   rules   the rule identifiers that the specification permits here; without it, `rule` is not examined
 */
export function expectRefusal(t, got, { codes, rules, what, design }) {
  const where = pageText(design) === '' ? '' : `(${pageText(design)})`;
  const wanted = `${list(codes)}${rules ? ` with \`rule\` ${list(rules)}` : ''}`;
  if (got.ok) return t.fail(`${what} Expected the error ${wanted} ${where}. The home accepted it.`);
  if (!t.ok(codes.includes(got.code), `${what} Expected the error ${wanted} ${where}. The home answered with ${got.summary}.`)) return false;
  if (!rules) return true;
  return t.ok(rules.includes(got.rule), `${what} Expected \`rule\` ${list(rules)} in the error ${where}. The home gave ${got.rule === null ? 'no `rule`' : `\`${got.rule}\``}.`);
}

/** The result of `make()`, made one time for each run of the suite. */
export function oncePerRun(name, make) {
  const cache = new WeakMap();
  return ctx => {
    const key = ctx.artifacts; // the same list in each view of one session
    if (!cache.has(key)) cache.set(key, new Map());
    const values = cache.get(key);
    if (!values.has(name)) values.set(name, Promise.resolve().then(() => make(ctx)));
    return values.get(name);
  };
}

export function remember(ctx, descriptor, { user = 'a', note } = {}) {
  ctx.artifacts.push({
    id: String(descriptor.id), kind: descriptor.kind, title: descriptor.title, user, test: ctx.test ?? null,
    version: descriptor.version ?? null, notes: note ? [note] : [],
  });
}

/** GET of a link that the home gave, with no token and no cookie. */
export async function download(ctx, link, { headers, maxBytes = DOWNLOAD_MAX_BYTES, what = 'The link' } = {}) {
  let url;
  try {
    url = usableAddress(link, ctx.origin);
  } catch (error) {
    throw new Error(`${what} that the home gave cannot be used: ${error.message}.`);
  }
  return request(url, { headers, maxBytes, timeoutMs: DOWNLOAD_TIMEOUT_MS });
}

/** The bytes of each file of a version, through artifact_read: Map path -> Buffer. */
export async function readFiles(ctx, id, { version, paths, user = 'a' } = {}) {
  const got = must(await call(ctx, 'artifact_read', { id, ...(version ? { version } : {}), ...(paths ? { paths } : {}) }, user), 'artifact_read');
  const files = new Map();
  for (const item of Array.isArray(got.contents) ? got.contents : []) {
    if (!isObject(item) || typeof item.path !== 'string') continue;
    if (typeof item.text === 'string') {
      files.set(item.path, Buffer.from(item.text, 'utf8'));
    } else {
      const response = await download(ctx, item.url, { what: `The download link of "${item.path}"` });
      if (response.status !== 200) throw new Error(`The download link of "${item.path}" answered with status ${response.status}. Expected 200.`);
      files.set(item.path, response.bytes);
    }
  }
  return files;
}

/** Sends bytes through artifact_upload and PUT. -> { upload } or, when the home refused the size, { refused: got } */
export async function upload(ctx, bytes, user = 'a') {
  const got = await call(ctx, 'artifact_upload', { size: bytes.length, sha256: sha256Hex(bytes) }, user);
  if (got.code === 'too_large') return { refused: got };
  const body = must(got, 'artifact_upload');
  let target;
  try {
    target = usableAddress(body.url, ctx.origin);
  } catch (error) {
    throw new Error(`The upload link that the home gave cannot be used: ${error.message}.`);
  }
  const put = await request(target, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' }, timeoutMs: 60_000 });
  if (put.status < 200 || put.status > 299) throw new Error(`The upload link answered the PUT of ${bytes.length} bytes with status ${put.status}. Expected a 2xx status (page "Operations").`);
  return { upload: body.upload };
}

/** Files as `write` items: text in the call, other bytes as base64, and a file above max_inline_bytes by upload. */
export async function writeItems(ctx, files, user = 'a') {
  const most = Number.isFinite(ctx.limits.max_inline_bytes) ? ctx.limits.max_inline_bytes : Infinity;
  const items = [];
  for (const { path, bytes: value } of files) {
    const bytes = Buffer.from(toBytes(value));
    if (bytes.length > most) {
      if (!ctx.has('artifact_upload')) stopAsSkip(`The file "${path}" has ${bytes.length} bytes, more than max_inline_bytes (${most}), and the home does not list artifact_upload.`);
      const sent = await upload(ctx, bytes, user);
      if (sent.refused) throw new Error(`artifact_upload refused ${bytes.length} bytes: ${sent.refused.summary}.`);
      items.push({ path, upload: sent.upload });
    } else if (isValidUtf8(bytes)) items.push({ path, content: decoder.decode(bytes) });
    else items.push({ path, content: bytes.toString('base64'), encoding: 'base64' });
  }
  return items;
}

/** artifact_create with the files of a fixture, with no check before the call. */
export async function createFrom(ctx, fixture, { entry = fixture.entry, user = 'a' } = {}) {
  const got = await call(ctx, 'artifact_create', {
    title: fixture.title ?? 'Conformance suite', kind: fixture.kind, ...(fixture.base ? { base: fixture.base } : {}),
    entry, files: await writeItems(ctx, fixture.files, user), message: 'Made by the conformance suite.',
    ...(fixture.capabilities ? { capabilities: fixture.capabilities } : {}),
  }, user);
  if (got.ok && typeof got.body.id === 'string') remember(ctx, got.body, { user });
  return got;
}

/** artifact_import of bundle bytes, by upload. */
export async function importBytes(ctx, bytes, user = 'a') {
  const sent = await upload(ctx, bytes, user);
  if (sent.refused) return sent.refused;
  const got = await call(ctx, 'artifact_import', { bundle_upload: sent.upload }, user);
  if (got.ok && typeof got.body.id === 'string') remember(ctx, got.body, { user });
  return got;
}

/** Deep equality of two JSON values; the sequence of the fields of an object has no meaning. */
export function sameJson(a, b) {
  const sort = value => (Array.isArray(value) ? value.map(sort)
    : isObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value);
  return JSON.stringify(sort(a)) === JSON.stringify(sort(b));
}

const byPath = files => [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

/** Records that two sets of files are equal: the same paths and the same bytes. */
export function sameFiles(t, actual, expected, what) {
  t.equal([...actual.keys()].sort(), [...expected.keys()].sort(), `${what}: the paths are the same.`);
  for (const [path, bytes] of expected) {
    if (actual.has(path)) t.ok(actual.get(path) !== null && Buffer.compare(Buffer.from(actual.get(path)), Buffer.from(bytes)) === 0, `${what}: the bytes of "${path}" are the same.`);
  }
}

/** The cases that apply to a home, one for each kind: enough to see that an operation applies a check. */
export function onePerKind(cases) {
  const seen = new Set();
  return cases.filter(item => !seen.has(item.kind) && seen.add(item.kind));
}

const toMap = files => new Map(files.map(({ path, bytes }) => [path, Buffer.from(toBytes(bytes))]));

// ---------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------

// The text artifact of the first kind that the home lists, with a second version. Each item: the fixture, and the new entry.
const SUBJECTS = [
  ['page/valid/with-files', text => text.replace('</body>', '<p>Version 2</p>\n</body>')],
  ['document/valid/with-image', text => `${text}\nVersion 2.\n`],
  ['code/valid/several-files', text => `${text}\n# version 2\n`],
  ['sheet/valid/basic', text => `${text}Glue,7\r\n`],
  ['diagram/valid/basic', text => `${text}%% version 2\n`],
  ['slides/valid/basic', text => text.replace('</body>', '<section id="version-2"><h2>Version 2</h2></section>\n</body>')],
  ['image/valid/svg', text => text.replace('</svg>', '<!-- version 2 --></svg>')],
];

/** A small valid artifact of a kind that the home lists, as { title, kind, entry, files, changed }, or a stop with `skip`. */
export async function textSubject(ctx) {
  for (const [name, change] of SUBJECTS) {
    const fixture = await loadFixture(name);
    if (!fixtureApplies(fixture, ctx.kinds).applies) continue;
    const entry = fixture.files.find(file => file.path === fixture.entry);
    return { ...fixture, changed: change(decoder.decode(entry.bytes)) };
  }
  return stopAsSkip('The home lists no standard kind with a text format that the suite can use.');
}

async function exportBundle(ctx, id, versions) {
  const got = must(await call(ctx, 'artifact_export', { id, versions }), `artifact_export with versions "${versions}"`);
  const response = await download(ctx, got.url, { what: 'The link of the bundle' });
  if (response.status !== 200) throw new Error(`The link of the bundle answered with status ${response.status}. Expected 200 (page "Operations").`);
  const bytes = new Uint8Array(response.bytes);
  return { got, bytes, bundle: readBundle(bytes, { limits: limitsFromHome(ctx.limits) }) };
}

/**
 * The artifact that the export tests use, with two versions and its two bundles. When the home has no
 * artifact_create, it is the artifact of --artifact as it is.
 */
export const exported = oncePerRun('exported', async ctx => {
  let id;
  if (ctx.has('artifact_create')) {
    const subject = await textSubject(ctx);
    const made = await ctx.newArtifact({ kind: subject.kind, entry: subject.entry, files: subject.files, title: 'Conformance suite: export' });
    id = made.id;
    must(await call(ctx, 'artifact_edit', {
      id, base_version: made.version, message: 'Second version', title: 'Conformance suite: export, second title',
      changes: [{ op: 'write', path: subject.entry, content: subject.changed }, { op: 'write', path: 'notes/second.txt', content: 'A file of version 2.\n' }],
    }), 'artifact_edit for the second version');
  } else if (ctx.givenArtifact) id = ctx.givenArtifact;
  else stopAsSkip('The home does not list artifact_create, and the run has no --artifact <id>, so there is no artifact to export.');
  const descriptor = must(await call(ctx, 'artifact_describe', { id }), 'artifact_describe');
  if (descriptor.access?.export === false) stopAsSkip('`access.export` of the artifact is false: the person of this run cannot export it.');
  return { id, descriptor, current: await exportBundle(ctx, id, 'current'), all: await exportBundle(ctx, id, 'all') };
});

const ZIP_CODES = ['not-a-zip', 'name-not-utf8', 'unsupported-method', 'bad-data', 'crc-mismatch', 'declared-size-false', 'encrypted-entry'];
const LAYOUT_CODES = ['duplicate-name', 'case-collision', 'unknown-entry', 'path-leaves-folder', 'bad-path', 'file-folder-clash', 'bad-version-id', 'version-not-in-history', 'version-folder-for-current'];
const MANIFEST_CODES = ['manifest-missing', 'manifest-not-json', 'manifest-field', 'bad-text', 'manifest-context'];
const HISTORY_CODES = ['history-missing', 'history-not-json', 'history-field', 'history-last-record', 'history-updated', 'history-not-one-line', 'history-state'];
const FILE_CODES = ['file-missing', 'file-not-in-manifest', 'size-mismatch', 'hash-mismatch', 'type-mismatch', 'entry-not-in-files'];

/** Records that a bundle has none of these problems. Gives false when the bundle could not be read. */
function noProblems(t, { bundle }, codes, label, rule) {
  const unread = bundle.problems.find(problem => ['zip64', 'too-many-entries'].includes(problem.code));
  if (unread) stopAsUntestable(`The suite cannot examine ${label}: ${unread.message}`);
  const found = bundle.problems.filter(problem => codes.includes(problem.code));
  for (const problem of found) t.fail(`${label}: ${problem.message} ${problem.rule} (${pageText(problem.design) || 'specification'})`);
  if (found.length === 0) t.ok(true, `${label}: ${rule}`);
  return bundle.entries.length > 0;
}

const bundlesOf = data => [[data.current, 'the bundle with versions "current"'], [data.all, 'the bundle with versions "all"']];

defineTest({
  name: 'home/bundle/export/size-and-hash',
  title: '`size` and `sha256` in the result of artifact_export are those of the bundle that the link gives',
  design: '7.5',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const [one, label] of bundlesOf(await exported(ctx))) {
      t.equal(one.got.size, one.bytes.length, `\`size\` is the size of ${label}.`);
      t.equal(one.got.sha256, sha256Hex(one.bytes), `\`sha256\` is the hash of ${label}.`);
    }
  },
});

defineTest({
  name: 'home/bundle/export/zip-file',
  title: 'An exported bundle is a zip file with names in UTF-8, stored or Deflate entries and no encrypted entry',
  design: '10',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const [one, label] of bundlesOf(await exported(ctx))) noProblems(t, one, ZIP_CODES, label, 'the zip file obeys the rules of a bundle.');
  },
});

defineTest({
  name: 'home/bundle/export/layout',
  title: 'An exported bundle holds only manifest.json, history.json, files/ and the folders of previous versions in versions/',
  design: '10',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const [one, label] of bundlesOf(await exported(ctx))) {
      if (!noProblems(t, one, LAYOUT_CODES, label, 'each entry has a place and a name that the specification permits.')) t.fail(`${label} has no entry that the suite can read.`);
    }
  },
});

// The fields of a descriptor that do not depend on the caller.
const MANIFEST_FIELDS = ['spec', 'id', 'title', 'kind', 'base', 'version', 'updated', 'home', 'entry', 'context', 'capabilities', 'lossy', 'origin', 'moved_to'];

defineTest({
  name: 'home/bundle/export/manifest',
  title: 'manifest.json of an exported bundle is the descriptor of the exported version',
  design: '7.5',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const data = await exported(ctx);
    for (const [one, label] of bundlesOf(data)) {
      noProblems(t, one, MANIFEST_CODES, label, 'manifest.json is there and has the required fields.');
      const manifest = one.bundle.manifest;
      if (manifest === null) { t.fail(`${label} has no manifest.json that the suite can read.`); continue; }
      const checked = await validateDocument('descriptor', manifest);
      t.ok(checked.valid, `manifest.json of ${label} agrees with the published schema of the descriptor. ${checked.problems.map(item => `${item.path} ${item.message}`).join('; ')}`.trim());
      for (const field of MANIFEST_FIELDS) {
        t.ok(sameJson(manifest[field] ?? null, data.descriptor[field] ?? null), `"${field}" in manifest.json of ${label} is the value that artifact_describe gives.`);
      }
      const items = files => byPath((Array.isArray(files) ? files : []).map(({ path, type, size, sha256 }) => ({ path, type, size, sha256 })));
      t.equal(items(manifest.files), items(data.descriptor.files), `"files" in manifest.json of ${label} has the items that artifact_describe gives.`);
    }
  },
});

defineTest({
  name: 'home/bundle/export/manifest-without-access',
  title: 'manifest.json of an exported bundle does not have `access` or `renders`',
  design: '7.5',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const [one, label] of bundlesOf(await exported(ctx))) {
      if (one.bundle.manifest === null) { t.fail(`${label} has no manifest.json that the suite can read.`); continue; }
      for (const field of ['access', 'renders']) t.ok(!Object.hasOwn(one.bundle.manifest, field), `manifest.json of ${label} does not have the field "${field}" (pages "Operations" and "The bundle").`);
    }
  },
});

async function allRecords(ctx, id) {
  const records = [];
  let before;
  for (let page = 0; page < 200; page += 1) {
    const got = must(await call(ctx, 'artifact_history', { id, ...(before ? { before } : {}) }), 'artifact_history');
    records.push(...(Array.isArray(got.versions) ? got.versions : []));
    if (typeof got.next !== 'string' || got.next === before) return records;
    before = got.next;
  }
  return stopAsUntestable('The artifact has more version records than the suite reads.');
}

defineTest({
  name: 'home/bundle/export/history',
  title: 'history.json of an exported bundle has each version record, the first version first, and ends with the exported version',
  design: '10',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const data = await exported(ctx);
    const records = (await allRecords(ctx, data.id)).reverse();
    for (const [one, label] of bundlesOf(data)) {
      noProblems(t, one, HISTORY_CODES, label, 'history.json obeys the rules for the history.');
      const history = one.bundle.history;
      if (history === null) { t.fail(`${label} has no history.json that the suite can read.`); continue; }
      const checked = await validateDocument('history', history);
      t.ok(checked.valid, `history.json of ${label} agrees with the published schema. ${checked.problems.map(item => `${item.path} ${item.message}`).join('; ')}`.trim());
      const versions = Array.isArray(history.versions) ? history.versions : [];
      t.equal(versions.map(record => record?.version), records.map(record => record.version), `history.json of ${label} has the versions that artifact_history gives, the first version first.`);
      for (const record of records) {
        const same = versions.find(item => item?.version === record.version);
        if (same) t.ok(sameJson(same, record), `The record of the version "${record.version}" in history.json of ${label} is the record that artifact_history gives.`);
      }
    }
  },
});

defineTest({
  name: 'home/bundle/export/files',
  title: 'files/ of an exported bundle holds exactly the files of manifest.json, with the bytes that artifact_read gives',
  design: '10',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const data = await exported(ctx);
    const read = await readFiles(ctx, data.id, { version: data.descriptor.version });
    for (const [one, label] of bundlesOf(data)) {
      noProblems(t, one, FILE_CODES, label, 'files/ agrees with manifest.json in paths, sizes, hashes and media types.');
      sameFiles(t, new Map(one.bundle.files.map(file => [file.path, file.bytes])), read, `files/ of ${label} and artifact_read`);
    }
  },
});

defineTest({
  name: 'home/bundle/export/previous-versions',
  title: 'A bundle with versions "all" holds the files of each previous version that the home has',
  design: '7.5',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const data = await exported(ctx);
    const previous = (await allRecords(ctx, data.id)).filter(record => record.version !== data.descriptor.version);
    if (previous.length === 0) return t.untestable('The artifact has only one version, so there is no previous version to export.');
    for (const { version } of previous.slice(0, 20)) {
      const there = await call(ctx, 'artifact_read', { id: data.id, version, paths: [] });
      if (there.code === 'not_found') {
        t.ok(!Object.hasOwn(data.all.bundle.versions, version), `The home does not have the files of the version "${version}", and the bundle has no folder for it.`);
        continue;
      }
      must(there, `artifact_read of the version "${version}"`);
      const read = await readFiles(ctx, data.id, { version });
      if (!t.ok(Object.hasOwn(data.all.bundle.versions, version), `The bundle with versions "all" has the folder versions/${version}/ (page "Operations").`)) continue;
      sameFiles(t, new Map(data.all.bundle.versions[version].map(file => [file.path, file.bytes])), read, `versions/${version}/ and artifact_read of that version`);
    }
  },
});

// ---------------------------------------------------------------------------------------------
// Import: bundles that the home must refuse
// ---------------------------------------------------------------------------------------------

const IMPORT_NEEDS = ['user', 'import', 'upload'];

const PLAIN_PAGE = Object.freeze({
  title: 'Import test page',
  kind: 'page',
  entry: 'index.html',
  files: [
    { path: 'index.html', bytes: '<!doctype html>\n<html lang="en">\n<title>Import test page</title>\n<p>A home imports this page from a bundle.</p>\n</html>\n' },
    { path: 'notes.txt', bytes: 'A second file of the import test.\n' },
  ],
});

/** The small artifact that the import tests put in a bundle: a page, or the first other kind that the home lists. */
export async function importSource(ctx) {
  if (Object.hasOwn(ctx.kinds, 'page')) return PLAIN_PAGE;
  const { title, kind, entry, files, changed } = await textSubject(ctx);
  return { title, kind, entry, changed, files: [...files.filter(file => file.path === entry), PLAIN_PAGE.files[1]] };
}

/** Does the home import a bundle with no fault? If it does not, a refusal of a bundle with a fault proves nothing. */
const control = oncePerRun('import-control', async ctx => importBytes(ctx, makeBundle(await importSource(ctx)).bytes));

async function needControl(ctx) {
  const got = await control(ctx);
  if (!got.ok) stopAsUntestable(`The home refused also a bundle with no fault (${got.summary}), so the suite cannot tell why it refuses this one. See the test home/bundle/import/correct-bundle.`);
}

defineTest({
  name: 'home/bundle/import/correct-bundle',
  title: 'The home imports a bundle that obeys each rule',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const got = await control(ctx);
    t.ok(got.ok, `Expected the descriptor of the new artifact from artifact_import (pages "Operations" and "The bundle"). The home answered with ${got.summary}.`);
  },
});

const REFUSED = {
  'unknown-entry': 'an entry at the top level that is not a part of a bundle',
  'unknown-folder': 'an entry in a folder that is not files/ or versions/',
  'version-file-without-folder': 'a file in versions/ that is not in the folder of a version',
  'path-traversal': 'a path in files/ that leaves the folder',
  'path-traversal-top': 'a name that starts with ../',
  'path-traversal-in-version': 'a path in versions/ that leaves the folder',
  'absolute-path': 'a name that starts with /',
  'backslash-path': 'a path with the character \\',
  'dot-segment': 'a path with the segment "."',
  'path-control-character': 'a path with a control character',
  'path-direction-character': 'a path with a character that changes the direction of text',
  'path-too-long': 'a path of 256 bytes',
  'file-folder-clash': 'a path that is a file and also a folder',
  'case-collision': 'two names that are different only by case',
  'case-collision-unicode': 'two names that are different only by the case of a letter that is not ASCII',
  'case-collision-in-version': 'two names in versions/ that are different only by case',
  'duplicate-name': 'two entries with the same name',
  'duplicate-manifest': 'two entries with the name manifest.json',
  'encrypted-entry': 'an encrypted entry',
  'manifest-hash-wrong': 'a hash in manifest.json that is not the hash of the file',
  'manifest-size-wrong': 'a size in manifest.json that is not the size of the file',
  'file-not-in-manifest': 'a file that manifest.json does not list',
  'file-missing': 'a file of manifest.json that is not in files/',
  'manifest-missing': 'no manifest.json',
  'manifest-not-json': 'a manifest.json that is not JSON',
  'history-missing': 'no history.json',
  'history-last-record': 'a last version record that is not the exported version',
  'unknown-spec': 'a value of `spec` that is not a version of the specification',
  'history-unknown-spec': 'a value of `spec` in history.json that is not a version of the specification',
  'history-other-id': 'an `id` in history.json that is not the `id` in manifest.json',
  'history-other-time': 'a last version record whose time is not `updated` of manifest.json',
  'history-other-title': 'a history that gives a title different from manifest.json',
  'history-other-entry': 'a history that gives an entry different from manifest.json',
  'history-other-capabilities': 'a history that gives capabilities different from manifest.json',
  'history-first-parent': 'a first version record whose parent is not null',
  'history-other-parent': 'a version record whose parent is not the record before it',
  'history-version-two-times': 'two version identifiers that are different only by case',
  'history-message-direction-character': 'a message with a character that changes the direction of text',
  'history-author-direction-character': 'a name of an author with a character that changes the direction of text',
  'duplicate-capability': 'the same name two times in `capabilities`',
  'file-folder-clash-in-version': 'a path in versions/ that is a file and also a folder',
  'version-not-in-history': 'a folder for a version that history.json does not list',
  'bad-version-id': 'a version identifier that the specification does not permit',
  'title-direction-character': 'a title with a character that changes the direction of text',
  'not-a-zip': 'bytes that are not a zip file',
};

async function refuseVariant(ctx, t, variant, options) {
  const made = hostileBundle(variant, await importSource(ctx), options);
  await needControl(ctx);
  const got = await importBytes(ctx, made.bytes);
  expectRefusal(t, got, { codes: [made.expect.code, ...(made.expect.also ?? [])], rules: undefined, what: made.what, design: made.design });
}

for (const [variant, text] of Object.entries(REFUSED)) {
  defineTest({
    name: `home/bundle/refuse/${variant}`,
    title: `The home refuses a bundle with ${text}`,
    design: '10',
    needs: IMPORT_NEEDS,
    run: (ctx, t) => refuseVariant(ctx, t, variant),
  });
}

const MOST_HIDDEN_BYTES = 1024 * 1024 * 1024;
const MOST_FILES = 20_000;

defineTest({
  name: 'home/bundle/refuse/oversize-hidden',
  title: 'The home applies max_file_bytes to the bytes that it gets, and not to the size that the zip file declares',
  design: '10',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const limit = ctx.limits.max_file_bytes;
    if (!Number.isFinite(limit)) return t.untestable('The home metadata has no number in limits.max_file_bytes.');
    if (limit >= MOST_HIDDEN_BYTES) return t.untestable(`max_file_bytes of the home is ${limit}. The suite makes a file of ${MOST_HIDDEN_BYTES} bytes at most.`);
    return refuseVariant(ctx, t, 'oversize-hidden', { bytes: limit + 1 });
  },
});

defineTest({
  name: 'home/bundle/refuse/too-many-files',
  title: 'The home refuses a bundle with more files than max_files',
  design: '10',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const limit = ctx.limits.max_files;
    if (!Number.isFinite(limit)) return t.untestable('The home metadata has no number in limits.max_files.');
    if (limit >= MOST_FILES) return t.untestable(`max_files of the home is ${limit}. The suite makes a bundle with ${MOST_FILES} files at most.`);
    return refuseVariant(ctx, t, 'too-many-files', { count: limit + 1 });
  },
});

defineTest({
  name: 'home/bundle/refuse/limits-of-a-previous-version',
  title: 'The home applies max_files and max_file_bytes also to the files of a previous version in a bundle',
  design: '10',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const { max_files: files, max_file_bytes: bytes } = ctx.limits;
    if (!Number.isFinite(files) || files >= MOST_FILES) return t.untestable(`max_files of the home is ${files}. The suite makes a bundle with ${MOST_FILES} files at most.`);
    if (!Number.isFinite(bytes) || bytes >= MOST_HIDDEN_BYTES) return t.untestable(`max_file_bytes of the home is ${bytes}. The suite makes a file of ${MOST_HIDDEN_BYTES} bytes at most.`);
    await refuseVariant(ctx, t, 'too-many-files-in-version', { count: files + 1 });
    return refuseVariant(ctx, t, 'oversize-hidden-in-version', { bytes: bytes + 1 });
  },
});

defineTest({
  name: 'home/bundle/refuse/too-many-bytes',
  title: 'The home refuses a bundle whose files together are larger than max_artifact_bytes',
  design: '10',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const { max_artifact_bytes: total, max_file_bytes: bytes, max_files: files } = ctx.limits;
    if (![total, bytes, files].every(Number.isFinite)) return t.untestable('The home metadata has no number in one of the limits max_artifact_bytes, max_file_bytes and max_files.');
    if (total >= MOST_HIDDEN_BYTES) return t.untestable(`max_artifact_bytes of the home is ${total}. The suite makes files of ${MOST_HIDDEN_BYTES} bytes in all at most.`);
    if (bytes < 4096 || total / (bytes - 2048) + 4 > files) return t.untestable('"max_files" and "max_file_bytes" do not permit files of "max_artifact_bytes" in all.');
    return refuseVariant(ctx, t, 'too-many-bytes', { total: total + 1, bytes });
  },
});

defineTest({
  name: 'home/bundle/refuse/limits-of-all-versions',
  title: 'The home applies max_bundle_files and max_bundle_bytes to the files of all versions together',
  design: '10',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const { max_bundle_files: files, max_files: each } = ctx.limits;
    if (!Number.isFinite(files)) return t.skip('The home metadata has no max_bundle_files. This limit is optional.');
    if (files >= MOST_FILES || !Number.isFinite(each)) return t.untestable(`max_bundle_files of the home is ${files}. The suite makes a bundle with ${MOST_FILES} files at most.`);
    const source = await importSource(ctx);
    const most = Math.max(each - source.files.length, 1);
    const previous = [];
    for (let left = files + 1, step = 0; left > 0; step += 1) {
      const count = Math.min(most, left);
      previous.push({ files: [source.files[0], ...Array.from({ length: count }, (_, i) => ({ path: `more/${step}-${i}.txt`, bytes: `${i}\n` }))], message: `Version ${step + 1}`, created: new Date(Date.UTC(2026, 9, 1) + step * 1000).toISOString().replace('.000Z', 'Z') });
      left -= count;
    }
    await needControl(ctx);
    expectRefusal(t, await importBytes(ctx, makeBundle(source, { previous, method: 'deflate' }).bytes), { codes: ['too_large'], rules: undefined, what: `The versions of a bundle have more than ${files} files together, which is "max_bundle_files", and no version has more than "max_files".`, design: '10' });
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// Import: kinds, formats and validity checks
// ---------------------------------------------------------------------------------------------

const unsupportedImport = (variant, title, design) => defineTest({
  name: `home/bundle/unsupported/${variant}`,
  title,
  design,
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const made = hostileBundle(variant, await importSource(ctx));
    await needControl(ctx);
    expectRefusal(t, await importBytes(ctx, made.bytes), { codes: ['unsupported'], what: made.what, design });
  },
});
unsupportedImport('kind-not-listed', 'The import of a custom kind without `base` that the home does not list is `unsupported`', '5.3');
unsupportedImport('base-not-listed', 'The import of a custom kind is `unsupported` when the home lists neither that kind nor its base kind', '15');

defineTest({
  name: 'home/bundle/unsupported/format-not-listed',
  title: 'The import of a format that the home does not list for the kind is `unsupported`',
  design: '5.5',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const cases = onePerKind(await unlistedFormats(ctx));
    if (cases.length === 0) return t.skip('The home lists each format that the suite has for its kinds.');
    await needControl(ctx);
    for (const fixture of cases) {
      const got = await importBytes(ctx, makeBundle(fixture).bytes);
      expectRefusal(t, got, { codes: ['unsupported'], what: `A bundle of the kind "${fixture.kind}" with the entry "${fixture.entry}" (${fixture.entry_type}), which the home does not list.`, design: '5.5 and 7.7' });
    }
    return undefined;
  },
});

/** Files that are correct or not, whose entry has a media type that the home does not list for a kind that it lists. */
export async function unlistedFormats(ctx) {
  const out = [];
  for (const name of await listFixtures()) {
    const fixture = buildFixture(name);
    if (fixture.kind === 'code' || fixture.kind.includes('/') || !Object.hasOwn(ctx.kinds, fixture.kind)) continue;
    const isFormatCase = fixture.expect === 'K-ENTRY-2';
    if (fixture.expect !== 'valid' && !isFormatCase) continue;
    const listed = ctx.kinds[fixture.kind];
    if (Array.isArray(listed) && !listed.includes(fixture.entry_type)) out.push(await loadFixture(name));
  }
  return out;
}

const LARGEST_UNPACKED = 512 * 1024 * 1024;

/** A fixture for K-OOXML-4 with content that is larger than `max_artifact_bytes` of this home (page "Kinds"), or null. */
function aboveTheLimit(ctx, fixture) {
  const limit = ctx.metadata?.limits?.max_artifact_bytes;
  const size = limit + 1024 * 1024;
  if (!Number.isSafeInteger(limit) || size > LARGEST_UNPACKED) return null;
  const twist = fixture.name.slice(fixture.name.indexOf('K-OOXML-4-') + 'K-OOXML-4-'.length);
  const { disputed: _decided, ...rest } = fixture;
  return { ...rest, files: [{ path: fixture.entry, bytes: docx({ twist, unpackedBytes: size }) }], what: `A .docx file whose content is ${size} bytes when it is not compressed (${twist}). "max_artifact_bytes" of the home is ${limit}.` };
}

/** The same fixture, but the outer file and the workbook in it are each below the limit, and only together above it. */
function aboveTheLimitTogether(ctx, fixture) {
  const limit = ctx.metadata.limits.max_artifact_bytes;
  const half = Math.ceil(limit / 2) + 64 * 1024;
  if (half + 1024 * 1024 >= limit) return null;
  const { disputed: _decided, ...rest } = fixture;
  return {
    ...rest, name: `${fixture.name}-with-workbook`,
    files: [{ path: fixture.entry, bytes: docx({ twist: ['unpacked-size', 'embedded-workbook'], unpackedBytes: half, embedded: xlsx({ twist: 'unpacked-size', unpackedBytes: half }) }) }],
    what: `A .docx file and the .xlsx file in it have ${half} bytes of content each when they are not compressed. Each is below "max_artifact_bytes" of the home (${limit}), and the two together are above it.`,
  };
}

/** The fixtures that break one rule and that apply to a home. */
export async function casesOfRule(ctx, rule, operation) {
  const out = [];
  for (const name of await listFixtures({ expect: rule })) {
    const fixture = buildFixture(name);
    // With no entry file, a home can still see from the ending that it does not list the format, and say so first.
    if (rule === 'K-ENTRY-1' && !kindAccepts(ctx.kinds, fixture.kind, fixture.entry_type, operation === 'import' ? fixture.base : undefined)) continue;
    if (!fixtureApplies(fixture, ctx.kinds, { operation }).applies) continue;
    if (rule === 'K-OOXML-4') {
      const made = aboveTheLimit(ctx, fixture);
      if (made !== null) out.push(made);
      const contained = made !== null && fixture.name.endsWith('-unpacked-size') ? aboveTheLimitTogether(ctx, fixture) : null;
      if (contained !== null) out.push(contained);
    } else out.push(await loadFixture(name));
  }
  return out;
}

/** The rule identifiers that the specification permits for a fixture: its rule, and the others that the fixture lists. */
export const rulesOf = fixture => [fixture.expect, ...(fixture.also ?? []).filter(item => item.startsWith('K-'))];

/** The rules that have a test for each operation. K-ENTRY-2 is only for an edit (page "Operations"). */
export const CONTENT_RULES = RULES.filter(rule => rule !== 'K-ENTRY-2');

/**
 * Examines one invalid fixture after a call. A fixture whose answer depends on a point that the specification does not
 * decide (`disputed`) never fails a test: it goes into `open`.
 */
export function judgeInvalid(t, got, fixture, code, open) {
  const correct = !got.ok && got.code === code && rulesOf(fixture).includes(got.rule);
  if (!correct && fixture.disputed) {
    open.push(`${fixture.name}: the home answered with ${got.summary}. ${fixture.disputed}`);
    return;
  }
  expectRefusal(t, got, { codes: [code], rules: rulesOf(fixture), what: `${fixture.name}: ${fixture.what}`, design: fixture.design ?? '5.1' });
}

for (const rule of CONTENT_RULES) {
  defineTest({
    name: `home/bundle/import-check/${rule.toLowerCase()}`,
    title: `An import of files that fail the check ${rule} is \`invalid_request\` with that rule`,
    design: '5.1',
    needs: IMPORT_NEEDS,
    timeoutMs: 180_000,
    async run(ctx, t) {
      const cases = onePerKind(await casesOfRule(ctx, rule, 'import'));
      if (cases.length === 0) return t.skip(`No fixture for ${rule} applies to the kinds and formats of this home.`);
      await needControl(ctx);
      const open = [];
      for (const fixture of cases) judgeInvalid(t, await importBytes(ctx, makeBundle(fixture).bytes), fixture, 'invalid_request', open);
      if (open.length > 0) t.untestable(open.join(' '));
      return undefined;
    },
  });
}

defineTest({
  name: 'home/bundle/unsupported/no-upload-tool',
  title: 'An import with `bundle_upload` is `unsupported` at a home that does not provide artifact_upload',
  design: '15',
  needs: ['user', 'import'],
  async run(ctx, t) {
    if (ctx.has('artifact_upload')) return t.skip('The home lists artifact_upload.');
    return expectRefusal(t, await call(ctx, 'artifact_import', { bundle_upload: 'conformance-no-such-upload' }), { codes: ['unsupported'], what: 'artifact_import with `bundle_upload`.', design: '15' });
  },
});

// ---------------------------------------------------------------------------------------------
// Import: what the new home keeps, and what it does not keep
// ---------------------------------------------------------------------------------------------

/** Imports a bundle that the home must accept. -> { made, imported (the result of artifact_import), descriptor } */
async function importVariant(ctx, variant, { options } = {}) {
  const made = hostileBundle(variant, await importSource(ctx), options);
  const got = await importBytes(ctx, made.bytes);
  if (!got.ok) {
    if (made.may_reject && got.code === 'invalid_request') stopAsUntestable(`The home refused the bundle, which the specification permits here. ${made.what}`);
    throw new Error(`${made.what} Expected an import with success (${pageText(made.design) || 'specification'}). The home answered with ${got.summary}.`);
  }
  return { made, imported: got.body, descriptor: must(await call(ctx, 'artifact_describe', { id: got.body.id }), 'artifact_describe of the imported artifact') };
}

const FULL_OPTIONS = { id: 'https://home.example/a/conformance-history' };
/** One import of a bundle with three versions: v1 with files, v2 with no files, v3 current. */
const fullImport = oncePerRun('full-import', ctx => importVariant(ctx, 'history-in-full', { options: FULL_OPTIONS }));

defineTest({
  name: 'home/bundle/import/keeps-the-artifact',
  title: 'An import keeps `kind`, `entry`, `title`, the media types and the bytes of each file, for each kind that the home lists',
  design: '10',
  needs: IMPORT_NEEDS,
  timeoutMs: 180_000,
  async run(ctx, t) {
    const cases = [];
    for (const name of await listFixtures({ expect: 'valid' })) {
      const fixture = buildFixture(name);
      if (!fixture.disputed && !fixture.kind.includes('/') && fixtureApplies(fixture, ctx.kinds, { operation: 'import' }).applies) cases.push(fixture);
    }
    // The case with the most files of each kind says the most.
    const best = onePerKind(cases.sort((a, b) => b.files.length - a.files.length));
    if (best.length === 0) return t.skip('No valid fixture applies to the kinds of this home.');
    for (const fixture of best) {
      const got = await importBytes(ctx, makeBundle(fixture).bytes);
      if (!t.ok(got.ok, `${fixture.name}: expected an import with success. The home answered with ${got.summary}.`)) continue;
      for (const field of ['kind', 'entry', 'title']) t.equal(got.body[field], fixture[field], `${fixture.name}: the new artifact has the same "${field}".`);
      t.equal(byPath(got.body.files ?? []).map(file => [file.path, file.type]), byPath(fixture.files).map(file => [file.path, mediaTypeOf(file.path, file.bytes)]), `${fixture.name}: the new artifact has the same paths and media types.`);
      sameFiles(t, await readFiles(ctx, got.body.id), toMap(fixture.files), fixture.name);
    }
    return undefined;
  },
});

defineTest({
  name: 'home/bundle/import/keeps-capabilities',
  title: 'An import keeps the list of capabilities, also the names that the home does not know',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, descriptor } = await importVariant(ctx, 'unknown-capability');
    t.equal([...(descriptor.capabilities ?? [])].sort(), [...made.manifest.capabilities].sort(), '`capabilities` of the new artifact is the list of manifest.json.');
  },
});

defineTest({
  name: 'home/bundle/import/custom-kind-with-base',
  title: 'A home that lists only the base kind imports a custom kind, and keeps `kind`, `base` and the files',
  design: '5.3',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, imported, descriptor } = await importVariant(ctx, 'custom-kind-with-base');
    t.equal(descriptor.kind, made.manifest.kind, '`kind` of the new artifact is the custom kind.');
    t.equal(descriptor.base, made.manifest.base, '`base` of the new artifact is the base kind.');
    const files = await readFiles(ctx, imported.id);
    t.equal([...files].map(([path, bytes]) => [path, sha256Hex(bytes)]).sort(), made.manifest.files.map(file => [file.path, file.sha256]).sort(), 'The files of the new artifact are those of the bundle.');
  },
});

defineTest({
  name: 'home/bundle/import/new-id',
  title: 'An import makes a new artifact with an `id` of the new home, and the person who imports is the owner',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { imported, descriptor } = await fullImport(ctx);
    t.ok(typeof imported.id === 'string' && imported.id !== FULL_OPTIONS.id, 'The new artifact does not have the `id` of the source.');
    t.ok(typeof ctx.metadata.artifacts === 'string' && String(imported.id).startsWith(ctx.metadata.artifacts), '`id` of the new artifact starts with `artifacts` of the home metadata.');
    if (descriptor.access !== undefined) t.equal(descriptor.access?.role, 'owner', '`access.role` of the person who imported is "owner".');
  },
});

defineTest({
  name: 'home/bundle/import/does-not-copy-claims',
  title: 'An import does not copy `home`, `moved_to`, `lossy` or an unknown field of manifest.json',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, descriptor } = await importVariant(ctx, 'claims-in-manifest');
    t.equal(descriptor.home?.mcp, ctx.metadata.mcp, '`home.mcp` is the MCP endpoint of the new home, not the value of the bundle.');
    t.ok(descriptor.home?.name !== made.manifest.home.name || ctx.metadata.name === made.manifest.home.name, '`home.name` is not the value of the bundle.');
    t.ok(!Object.hasOwn(descriptor, 'moved_to'), 'The new artifact has no `moved_to`.');
    t.ok(!Object.hasOwn(descriptor, 'x-conformance-unknown'), 'The new artifact has no field of manifest.json that the home does not know.');
    if (descriptor.lossy === true) t.fail('`lossy` is true. The new home sets it only when it keeps content that the files do not hold, and this artifact is new. The bundle had `lossy: true`.');
    else t.ok(true, '`lossy` was not copied from the bundle.');
  },
});

defineTest({
  name: 'home/bundle/import/origin',
  title: 'The new artifact has `origin` with the `id` and the `version` of manifest.json',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, descriptor } = await fullImport(ctx);
    t.equal(descriptor.origin?.id, made.manifest.id, '`origin.id` is the `id` of manifest.json.');
    t.equal(descriptor.origin?.version, made.manifest.version, '`origin.version` is the `version` of manifest.json.');
  },
});

defineTest({
  name: 'home/bundle/import/keeps-the-history',
  title: 'An import keeps each version record, and the current version is the exported version with its identifier and its time',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, imported, descriptor } = await fullImport(ctx);
    const records = (await allRecords(ctx, imported.id)).reverse();
    t.equal(descriptor.version, made.manifest.version, 'The current version has the identifier of the exported version.');
    t.equal(Date.parse(descriptor.updated), Date.parse(made.manifest.updated), '`updated` is the time of the exported version.');
    t.equal(records.map(record => record.version), made.history.versions.map(record => record.version), 'The history has the versions of the bundle and no other version.');
    for (const [index, record] of records.entries()) {
      const source = made.history.versions[index];
      if (source === undefined || source.version !== record.version) break;
      for (const field of ['parent', 'message', 'title', 'entry']) t.equal(record[field] ?? null, source[field] ?? null, `"${field}" in the record of "${record.version}" is the value of the bundle.`);
      t.equal(Date.parse(record.created), Date.parse(source.created), `"created" in the record of "${record.version}" is the value of the bundle.`);
      t.equal([...(record.changed ?? [])].sort(), [...source.changed].sort(), `"changed" in the record of "${record.version}" is the value of the bundle.`);
      t.equal(record.author?.name, source.author.name, `"author.name" in the record of "${record.version}" is the value of the bundle.`);
    }
  },
});

defineTest({
  name: 'home/bundle/import/previous-version-files',
  title: 'The files of a previous version in the bundle can be read at the new home, with the same bytes',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, imported } = await fullImport(ctx);
    const bundle = readBundle(made.bytes);
    sameFiles(t, await readFiles(ctx, imported.id, { version: 'v1' }), toMap(bundle.versions.v1), 'The version "v1"');
  },
});

defineTest({
  name: 'home/bundle/import/version-without-files',
  title: 'A request for the files of a version that the bundle has no files for is `not_found`',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { imported } = await fullImport(ctx);
    expectRefusal(t, await call(ctx, 'artifact_read', { id: imported.id, version: 'v2' }), { codes: ['not_found'], what: 'artifact_read of the version "v2", which has a record in the bundle and no files.', design: '10' });
  },
});

defineTest({
  name: 'home/bundle/import/agent-not-verified',
  title: 'Each imported version record has `author.agent.verified` with the value false',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { imported } = await fullImport(ctx);
    const records = await allRecords(ctx, imported.id);
    t.ok(records.length > 0, 'The new artifact has version records.');
    for (const record of records) t.equal(record.author?.agent?.verified, false, `\`author.agent.verified\` in the record of "${record.version}" is false. The bundle had true.`);
  },
});

defineTest({
  name: 'home/bundle/import/version-identifier-not-used-again',
  title: 'A new version of an imported artifact does not get a version identifier of the imported history',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const subject = await importSource(ctx);
    // The home possibly counts "v1", "v2". The bundle has the numbers that come next.
    const previous = ['v3', 'v4', '2', '4', 'V5'].map((version, index) => ({ version, files: [...subject.files, { path: `step-${index}.txt`, bytes: 'A step.\n' }], omitFiles: true }));
    const made = makeBundle(subject, { previous, version: 'v1', id: 'https://home.example/a/conformance-identifiers' });
    const imported = must(await importBytes(ctx, made.bytes), 'artifact_import');
    const used = new Set(made.history.versions.map(record => record.version.toLowerCase()));
    let version = imported.version;
    for (let step = 1; step <= 4; step += 1) {
      const next = must(await call(ctx, 'artifact_edit', { id: imported.id, base_version: version, message: `Step ${step}`, changes: [{ op: 'write', path: 'step.txt', content: `${step}\n` }] }), 'artifact_edit of the imported artifact');
      t.ok(typeof next.version === 'string' && !used.has(next.version.toLowerCase()), `The new version "${next.version}" is not an identifier that the artifact has already.`);
      used.add(String(next.version).toLowerCase());
      version = next.version;
    }
  },
});

defineTest({
  name: 'home/bundle/import/folder-entries',
  title: 'The home ignores the folder entries of a zip file',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { made, imported } = await importVariant(ctx, 'folder-entries');
    t.equal((imported.files ?? []).map(file => file.path).sort(), made.manifest.files.map(file => file.path).sort(), 'The new artifact has the files of the bundle and no folder.');
  },
});

defineTest({
  name: 'home/bundle/import/media-type-from-the-name',
  title: 'The home calculates the media type of each file again, and does not use `type` of manifest.json',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { descriptor } = await importVariant(ctx, 'manifest-type-lies');
    t.equal(descriptor.files?.find(file => file.path === 'notes.txt')?.type, 'text/plain', 'The type of "notes.txt" is "text/plain". manifest.json gave "text/html".');
  },
});

defineTest({
  name: 'home/bundle/import/no-link',
  title: 'The home stores an entry that is marked as a symbolic link as a file with the bytes of the entry',
  design: '10',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const { imported } = await importVariant(ctx, 'symlink-entry');
    const files = await readFiles(ctx, imported.id, { paths: ['link.txt'] });
    t.equal(files.get('link.txt')?.toString('utf8'), '../../../../etc/hostname', '"link.txt" holds the bytes of the entry, and not the content of the file that the link names.');
  },
});

defineTest({
  name: 'home/bundle/import/one-of-two-fields',
  title: 'An import has exactly one of `bundle_url` and `bundle_upload`',
  design: '7.4',
  needs: ['user', 'import'],
  async run(ctx, t) {
    expectRefusal(t, await call(ctx, 'artifact_import', {}), { codes: ['invalid_request'], what: 'artifact_import with none of the two fields.', design: '7.4' });
    // At a home with no artifact_upload, or with an address that the home does not use, `unsupported` comes first (7.7).
    expectRefusal(t, await call(ctx, 'artifact_import', { bundle_url: 'https://home.example/bundle.artifact.zip', bundle_upload: 'conformance-no-such-upload' }), { codes: ['invalid_request', 'unsupported'], what: 'artifact_import with the two fields.', design: '7.4 and 7.7' });
  },
});

defineTest({
  name: 'home/bundle/import/upload-works-one-time',
  title: 'A `bundle_upload` works in one import only',
  design: '15',
  needs: IMPORT_NEEDS,
  async run(ctx, t) {
    const made = hostileBundle('folder-entries', await importSource(ctx));
    const sent = await upload(ctx, made.bytes);
    if (sent.refused) throw new Error(`artifact_upload refused ${made.bytes.length} bytes: ${sent.refused.summary}.`);
    const first = must(await call(ctx, 'artifact_import', { bundle_upload: sent.upload }), 'The first artifact_import');
    remember(ctx, first);
    const second = await call(ctx, 'artifact_import', { bundle_upload: sent.upload });
    if (second.ok) remember(ctx, second.body);
    expectRefusal(t, second, { codes: ['invalid_request'], what: 'A second artifact_import with the same `bundle_upload`.', design: '15, item 5' });
  },
});

defineTest({
  name: 'home/bundle/import/upload-of-another-person',
  title: 'The home accepts a `bundle_upload` only from the person who made the upload',
  design: '7.3',
  needs: [...IMPORT_NEEDS, 'second-user'],
  async run(ctx, t) {
    const made = hostileBundle('folder-entries', await importSource(ctx));
    const sent = await upload(ctx, made.bytes, 'a');
    if (sent.refused) throw new Error(`artifact_upload refused ${made.bytes.length} bytes: ${sent.refused.summary}.`);
    const got = await call(ctx, 'artifact_import', { bundle_upload: sent.upload }, 'b');
    if (got.ok) remember(ctx, got.body, { user: 'b' });
    if (got.code === 'forbidden') return t.untestable('The home does not let the second person import, so it did not examine the upload.');
    expectRefusal(t, got, { codes: ['invalid_request'], what: 'artifact_import by the second person, with an upload of the first person.', design: '7.3' });
    // The upload is still there for its owner: without this, a home that refuses each upload also passes.
    const own = await call(ctx, 'artifact_import', { bundle_upload: sent.upload }, 'a');
    if (own.ok) remember(ctx, own.body);
    else t.note(`After the refusal, the same import by the person who made the upload answered with ${own.summary}.`);
    return undefined;
  },
});

defineTest({
  name: 'home/bundle/import/address-not-permitted',
  title: 'The home refuses a `bundle_url` that is not a usable address, or that is a private or link-local address, with `unsupported`',
  design: '10',
  needs: ['user', 'import'],
  async run(ctx, t) {
    const addresses = ['not an address', 'file:///etc/hosts', 'ftp://home.example/a.artifact.zip', 'http://home.example/a.artifact.zip',
      'https://10.0.0.1/a.artifact.zip', 'https://192.168.0.1/a.artifact.zip', 'https://169.254.169.254/a.artifact.zip', 'https://[fd00::1]/a.artifact.zip'];
    if (isLoopbackHost(new URL(ctx.origin).hostname)) t.note('The home is on this computer, so its operator can permit addresses of this computer. The suite did not test them.');
    else addresses.push('https://127.0.0.1/a.artifact.zip', 'https://localhost/a.artifact.zip', 'https://[::1]/a.artifact.zip');
    for (const bundleUrl of addresses) {
      expectRefusal(t, await call(ctx, 'artifact_import', { bundle_url: bundleUrl }), { codes: ['unsupported'], what: `artifact_import with \`bundle_url\` "${bundleUrl}".`, design: '10' });
    }
  },
});

// ---------------------------------------------------------------------------------------------
// The way back
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/bundle/round-trip',
  title: 'A bundle that the home exported can be imported again, and the new artifact has the same content and history',
  design: '10',
  needs: [...IMPORT_NEEDS, 'artifact'],
  timeoutMs: 120_000,
  async run(ctx, t) {
    const data = await exported(ctx);
    const got = await importBytes(ctx, data.all.bytes);
    if (!t.ok(got.ok, `Expected the home to import the bundle that it exported. The home answered with ${got.summary}.`)) return;
    t.ok(got.body.id !== data.id, 'The import makes a new artifact.');
    for (const field of ['title', 'kind', 'base', 'entry', 'version', 'capabilities']) t.ok(sameJson(got.body[field] ?? null, data.descriptor[field] ?? null), `The new artifact has the same "${field}".`);
    sameFiles(t, await readFiles(ctx, got.body.id), new Map(data.all.bundle.files.map(file => [file.path, file.bytes])), 'The current version');
    for (const [version, files] of Object.entries(data.all.bundle.versions).slice(0, 5)) sameFiles(t, await readFiles(ctx, got.body.id, { version }), new Map(files.map(file => [file.path, file.bytes])), `The version "${version}"`);
    const again = await exportBundle(ctx, got.body.id, 'all');
    t.equal(again.bundle.history?.versions?.map(record => record.version), data.all.bundle.history?.versions?.map(record => record.version), 'A bundle of the new artifact has the same versions.');
    const problems = readBundle(again.bytes, { limits: limitsFromHome(ctx.limits), validate: files => validityProblems(files, { kinds: ctx.kinds, ooxmlLimits: { unpackedBytes: DOWNLOAD_MAX_BYTES, entries: 100_000 } }) }).problems;
    t.equal(problems.map(problem => problem.message), [], 'A bundle of the new artifact obeys the rules of a bundle.');
  },
});
