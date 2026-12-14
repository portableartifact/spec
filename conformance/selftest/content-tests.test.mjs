// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of tests/home/{kinds,bundle,display,runtime}.mjs.
//
// A small home made for this file answers over HTTP on this computer. It shares no code with any other home.
//   1. With no fault, no test may fail, and the number of tests that decide nothing is known.
//   2. For each test there is a fault of the home with which that test must fail. A test with no fault in the
//      list makes this file fail. So a home test that can never fail cannot stay in the suite.
//   3. With PA_CHROME, a real browser opens the probe page at that home.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, get as httpGet } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { before, describe, test } from 'node:test';

import { isValidUtf8, limitsFromHome, mediaTypeOf, readBundle, toBytes, writeBundle, writeZip } from '../lib/bundle.mjs';
import { DESIGN_POLICY, DESIGN_SANDBOX } from '../lib/chrome.mjs';
import { ALL_KINDS, validityProblems } from '../lib/fixtures.mjs';
import { registeredTests, runTests } from '../lib/runner.mjs';
import { createSession } from '../lib/session.mjs';

import '../tests/home/bundle.mjs';
import { CONTENT_ITEMS, frameSourceVerdict, sourceIsForOneArtifact } from '../tests/home/display.mjs';
import '../tests/home/import-address.mjs';
import '../tests/home/kinds.mjs';
import '../tests/home/runtime.mjs';

const TESTS = registeredTests();
const NAMES = TESTS.map(item => item.name);
const namesWith = (...prefixes) => NAMES.filter(name => prefixes.some(prefix => name.startsWith(prefix)));

// ---------------------------------------------------------------------------------------------
// The home
// ---------------------------------------------------------------------------------------------

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';
const EXTENSION = 'org.portableartifact/artifact';
const RUNTIME = 'org.portableartifact/page-runtime';
const VIEW = 'ui://portable-artifact/viewer';
const PEOPLE = { 'token-a-0123456789': 'a', 'token-b-0123456789': 'b', 'token-a-second-0123': 'a' };
const TOOLS = ['describe', 'read', 'edit', 'history', 'export', 'create', 'import', 'upload', 'render', 'storage_read', 'storage_write'].map(name => `artifact_${name}`);

const without = (list, ...types) => list.filter(type => !types.includes(type));
/** Each kind, but some formats are not there, so that the tests of unlisted formats have something to do. */
const KINDS = { ...ALL_KINDS, image: without(ALL_KINDS.image, 'image/avif'), file: without(ALL_KINDS.file, 'audio/wav') };

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
class Refusal extends Error {
  constructor(code, fields = {}) { super(code); this.body = { error: { code, message: `The call was refused: ${code}.`, ...fields } }; }
}
const refuse = (code, fields) => { throw new Refusal(code, fields); };

async function listen(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        handler(req, res, Buffer.concat(chunks));
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(String(error?.stack));
      }
    });
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return { port: server.address().port, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

/** A port that is free now. */
async function freePort() {
  const { port, close } = await listen(() => {});
  await close();
  return port;
}

/** Starts the home. `faults` has the names of what it does wrong; `options` changes what it offers. */
async function startHome(faults = [], options = {}) {
  const bad = name => faults.includes(name);
  const kinds = options.kinds ?? KINDS;
  const limits = { max_files: 60, max_file_bytes: 10485760, max_artifact_bytes: 52428800, max_inline_bytes: 1048576, max_bundle_files: 200 };
  const tools = options.tools ?? TOOLS;
  const artifacts = new Map();
  const uploads = new Map();
  const downloads = new Map();
  let origin = '';
  let filesOrigin = '';
  let counter = 0;

  const filesOf = version => (bad('reads-other-bytes') ? new Map([...version.files].map(([path, bytes]) => [path, Buffer.concat([bytes, Buffer.from('!')])])) : version.files);
  const versionOf = (artifact, id) => (id === undefined ? artifact.versions.at(-1) : artifact.versions.find(item => item.record.version === id) ?? refuse('not_found'));

  function descriptor(artifact, version, user) {
    const files = [...(version.files ?? new Map())].map(([path, bytes]) => ({ path, type: bad('wrong-types') ? 'text/html' : mediaTypeOf(path, bytes), size: bytes.length, sha256: sha(bytes) }));
    const renders = bad('no-custom-render') ? [] : artifact.kind === 'sheet' && version.entry.endsWith('.csv') ? [XLSX] : artifact.kind.includes('/') && !artifact.base ? ['text/markdown'] : [];
    return {
      spec: '0.2', id: artifact.id, title: bad('loses-title') ? 'Untitled' : version.title, kind: bad('loses-kind') && artifact.base ? artifact.base : artifact.kind,
      ...(artifact.base ? { base: artifact.base } : {}),
      version: version.record.version, updated: version.record.created, home: artifact.home ?? { name: 'Fake Home', mcp: `${origin}/mcp` }, entry: version.entry, files,
      ...(version.files?.has('CONTEXT.md') ? { context: 'CONTEXT.md' } : {}),
      ...(version.capabilities.length > 0 && !bad('loses-capabilities') ? { capabilities: version.capabilities } : {}),
      ...(renders.length > 0 ? { renders } : {}),
      ...(artifact.origin ? { origin: artifact.origin } : {}),
      ...artifact.claims,
      ...(user ? { access: { role: bad('import-gives-viewer') ? 'viewer' : artifact.owner === user ? 'owner' : 'viewer', export: true } } : {}),
    };
  }

  function check(artifact, version) {
    if (bad('no-checks') || (bad('import-anything') && artifact.importing)) return;
    const files = [...version.files].map(([path, bytes]) => ({ path, bytes }));
    const problem = validityProblems({ kind: artifact.kind, base: artifact.base, entry: version.entry, files }, { kinds, ooxmlLimits: { unpackedBytes: limits.max_artifact_bytes, alone: bad('contained-alone') } })[0];
    if (problem) refuse(artifact.importing ? 'invalid_request' : 'invalid_edit', { rule: bad('wrong-rule') ? 'K-OTHER-1' : problem.rule });
    if (bad('own-rule')) refuse(artifact.importing ? 'invalid_request' : 'invalid_edit', { rule: 'K-OTHER-1' });
  }

  // Section 5.5 and item 11 of section 15. K-ENTRY-2 is the rule of an edit.
  function provided(kind, base, entry, bytes) {
    if (bad('no-checks') || bad('import-anything')) return;
    const listed = kinds[kind] ?? (base ? kinds[base] : undefined);
    if (listed === undefined) refuse('unsupported');
    if (!bytes || kind === 'code' || (kinds[kind] === undefined && base === 'code')) return;
    if (!listed.includes(mediaTypeOf(entry, bytes))) refuse(bad('format-is-invalid') ? 'invalid_edit' : 'unsupported', bad('format-is-invalid') ? { rule: 'K-ENTRY-2' } : {});
  }

  function contentOf(item, user) {
    if (item.upload !== undefined) return takeUpload(item.upload, user, 'invalid_edit');
    return Buffer.from(item.content, item.encoding === 'base64' ? 'base64' : 'utf8');
  }

  function takeUpload(id, user, code) {
    const found = uploads.get(id);
    if (!found?.bytes || (found.user !== user && !bad('uploads-for-all')) || sha(found.bytes) !== found.sha256) refuse(code);
    if (!bad('upload-again')) uploads.delete(id);
    return found.bytes;
  }

  function newId() {
    return bad('import-id-elsewhere') ? `https://elsewhere.example/a/${randomBytes(8).toString('hex')}` : `${origin}/a/${randomBytes(8).toString('hex')}`;
  }

  function recordOf(previous, next, { version, message }) {
    const before = previous?.files ?? new Map();
    const changed = [...next.files].filter(([path, bytes]) => !before.has(path) || sha(before.get(path)) !== sha(bytes)).map(([path]) => path);
    for (const path of before.keys()) if (!next.files.has(path)) changed.push(path);
    counter += 1;
    return {
      version, parent: previous?.record.version ?? null, created: new Date(Date.UTC(2026, 11, 2) + counter * 1000).toISOString(), author: { name: 'Asha R.' }, message, changed,
      ...(previous?.title !== next.title ? { title: next.title } : {}), ...(previous?.entry !== next.entry ? { entry: next.entry } : {}),
      ...(JSON.stringify(previous?.capabilities ?? []) !== JSON.stringify(next.capabilities) ? { capabilities: next.capabilities } : {}),
    };
  }

  function nextIdentifier(artifact) {
    if (bad('identifier-again')) return `v${artifact.versions.length - 2}`;
    let number = artifact.versions.length + 1;
    const used = new Set(artifact.versions.map(item => item.record.version.toLowerCase()));
    while (used.has(`v${number}`)) number += 1;
    return `v${number}`;
  }

  function link(bytes, type, name, source = false) {
    const secret = randomBytes(24).toString('base64url');
    downloads.set(secret, { bytes, type, source });
    return { url: `${bad('files-on-the-application') ? origin : filesOrigin}/d/${secret}/${name}`, expires: new Date(Date.now() + 600_000).toISOString() };
  }

  function exportBytes(artifact, all) {
    const version = artifact.versions.at(-1);
    const { access, renders, ...manifest } = descriptor(artifact, version, artifact.owner);
    if (bad('export-with-access')) manifest.access = access;
    if (bad('export-other-title')) manifest.title = 'A different title';
    const records = artifact.versions.map(item => item.record);
    const versions = {};
    if (all && !bad('export-no-previous')) for (const item of artifact.versions.slice(0, -1)) if (item.files) versions[item.record.version] = [...item.files].map(([path, bytes]) => ({ path, bytes }));
    const files = [...version.files].map(([path, bytes]) => ({ path, bytes }));
    if (bad('export-other-bytes')) files[0] = { ...files[0], bytes: Buffer.concat([files[0].bytes, Buffer.from(' ')]) };
    if (bad('export-encrypted')) files[0] = { ...files[0], encrypted: true };
    return Buffer.from(writeBundle({
      manifest,
      history: { spec: '0.2', id: artifact.id, versions: bad('export-newest-first') ? [...records].reverse() : records },
      files, versions,
      extra: [...(bad('export-extra') ? [{ name: 'readme.txt', bytes: 'More.' }] : []), ...(bad('export-storage') ? [{ name: 'storage.json', bytes: JSON.stringify([...artifact.storage]) }] : [])],
    }, { method: 'deflate' }));
  }

  function importBundle(bytes, user) {
    const bundle = readBundle(bytes, { limits: limitsFromHome(limits) });
    const manifest = bundle.manifest ?? { title: 'Nothing', kind: 'page', entry: 'index.html', version: 'v1', id: 'https://home.example/a/nothing' };
    const usable = files => new Map(files.filter(file => file.bytes).map(file => [file.path, Buffer.from(file.bytes)]));
    if (!bad('import-anything')) {
      const found = bundle.problems.filter(problem => !['type-mismatch'].includes(problem.code));
      if (bad('refuses-folders') && bundle.entries.some(name => name.endsWith('/'))) refuse('invalid_request');
      if (found.length > 0) refuse(found.some(problem => ['too-large', 'file-too-large', 'too-many-files', 'artifact-too-large'].includes(problem.code)) ? 'too_large' : found.some(problem => problem.code === 'unknown-spec') ? 'unsupported' : 'invalid_request', found[0].code === 'entry-not-in-files' ? { rule: bad('wrong-rule') ? 'K-OTHER-1' : 'K-ENTRY-1' } : {});
    }
    const allFiles = bundle.files.length + Object.values(bundle.versions).reduce((sum, files) => sum + files.length, 0);
    if (!bad('import-anything') && allFiles > limits.max_bundle_files) refuse('too_large');
    if (bad('no-import') || (bad('refuses-own-export') && manifest.id?.startsWith(origin))) refuse('invalid_request');
    const artifact = { id: newId(), owner: user, kind: manifest.kind, base: manifest.base, importing: true, storage: new Map(), origin: bad('no-origin') ? undefined : { id: manifest.id, version: manifest.version }, versions: [] };
    if (bad('copies-claims')) {
      artifact.claims = { ...(manifest.moved_to ? { moved_to: manifest.moved_to } : {}), ...(manifest.lossy ? { lossy: true } : {}) };
      artifact.home = manifest.home;
    }
    const files = usable(bundle.files);
    if (bad('follows-links') && files.has('link.txt')) files.set('link.txt', Buffer.from('this-computer\n'));
    provided(artifact.kind, artifact.base, manifest.entry, files.get(manifest.entry));
    const state = { title: manifest.title, entry: manifest.entry, capabilities: [] };
    const records = bundle.history?.versions ?? [{ version: 'v1', parent: null, created: '2026-12-01T10:00:00Z', author: { name: 'Nobody' }, message: 'None', changed: [] }];
    for (const [index, record] of records.entries()) {
      for (const field of ['title', 'entry', 'capabilities']) if (record[field] !== undefined) state[field] = record[field];
      const last = index === records.length - 1;
      artifact.versions.push({
        ...state, files: last ? files : bundle.versions[record.version] && !bad('drops-previous-files') ? usable(bundle.versions[record.version]) : bad('invents-files') ? files : null,
        record: { ...record, ...(record.author.agent ? { author: { ...record.author, agent: { ...record.author.agent, verified: bad('keeps-verified') } } } : {}) },
      });
    }
    for (const version of artifact.versions.slice(0, -1)) {
      if (!version.files || bad('keeps-invalid-versions')) continue;
      try {
        check(artifact, version);
      } catch (error) {
        if (!(error instanceof Refusal) || bad('refuses-invalid-versions') || bad('own-rule')) throw error;
        version.files = null;
      }
    }
    if (bad('adds-a-version')) artifact.versions.push({ ...state, files, record: recordOf(artifact.versions.at(-1), { ...state, files }, { version: 'imported', message: 'Import' }) });
    check(artifact, artifact.versions.at(-1));
    if (bad('changes-bytes')) artifact.versions.at(-1).files = new Map([...files].map(([path, value]) => [path, isValidUtf8(value) ? Buffer.concat([value, Buffer.from('\n')]) : value]));
    artifact.importing = false;
    artifacts.set(artifact.id, artifact);
    return descriptor(artifact, artifact.versions.at(-1), user);
  }

  function csvToXlsx(text) {
    const cells = text.split(/\r?\n/).filter(Boolean).map(line => line.split(',').map(cell => (bad('formulas') && cell.startsWith('=') ? `<c><f>${cell.slice(1).replace(/[<&]/g, '')}</f></c>` : `<c t="inlineStr"><is><t>${cell.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</t></is></c>`)).join(''));
    return Buffer.from(writeZip([{ name: 'xl/worksheets/sheet1.xml', bytes: `<worksheet><sheetData>${cells.map(row => `<row>${row}</row>`).join('')}</sheetData></worksheet>` }]));
  }

  /** The download for bundle_url: one GET, no redirect, a limit of 4 MB and of 1 second. */
  function fetchBundle(address, user) {
    const none = (why = '') => new Refusal('invalid_request', { message: `The home did not get a bundle.${why}` });
    return new Promise((resolve, reject) => {
      const headers = bad('download-with-token') ? { authorization: 'Bearer token-a-0123456789' } : {};
      const request = httpGet(address, { headers, agent: false }, response => {
        const chunks = [];
        let size = 0;
        if (response.statusCode !== 200) { request.destroy(); return reject(none(bad('download-tells-status') ? ` The status is ${response.statusCode}.` : '')); }
        const encoded = response.headers['content-encoding'] !== undefined;
        if (encoded && !bad('download-decodes')) { request.destroy(); return reject(none()); }
        response.on('data', chunk => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > 4_000_000) { request.destroy(); reject(none(bad('download-tells-text') ? ` ${chunk.toString('latin1').slice(0, 200)}` : '')); }
        });
        response.on('error', () => reject(none()));
        return response.on('end', () => {
          const bytes = Buffer.concat(chunks);
          try { resolve(importBundle(new Uint8Array(encoded ? gunzipSync(bytes) : bytes), user)); } catch (error) { reject(bad('download-tells-text') ? none(` ${bytes.toString('latin1').slice(0, 200)}`) : error); }
        });
      });
      request.setTimeout(1000, () => { request.destroy(); reject(none()); });
      request.on('error', () => reject(none()));
    });
  }

  const find = (id, user) => {
    const artifact = artifacts.get(id);
    if (!artifact || (artifact.owner !== user && !artifact.open && !bad('all-can-see'))) refuse('not_found');
    return artifact;
  };

  const needsStorage = artifact => {
    if (!bad('storage-for-each-artifact') && artifact.versions && !artifact.versions.at(bad('storage-of-the-first-version') ? 0 : -1).capabilities.includes('storage')) refuse('unsupported');
  };

  const handlers = {
    artifact_describe: ({ id, version }, user) => { const artifact = find(id, user); return descriptor(artifact, versionOf(artifact, version), user); },
    artifact_read({ id, version, paths, max_inline_bytes: most = Infinity }, user) {
      const artifact = find(id, user);
      const shown = versionOf(artifact, version);
      if (!shown.files) refuse('not_found');
      const contents = [...filesOf(shown)].filter(([path]) => paths === undefined || paths.includes(path)).map(([path, bytes]) => (isValidUtf8(bytes) && bytes.length <= most
        ? { path, text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) }
        : { path, ...link(bytes, mediaTypeOf(path, bytes), path.split('/').pop(), artifact.kind === 'code' ? 'no-attachment' : artifact.kind === 'file' && /\.(html|svg)$/.test(path) && 'no-attachment-of-file') }));
      return { ...descriptor(artifact, shown, user), contents };
    },
    artifact_history: ({ id }, user) => ({ versions: find(id, user).versions.map(item => item.record).reverse() }),
    artifact_export({ id, versions }, user) {
      const bytes = exportBytes(find(id, user), versions === 'all');
      return { ...link(bytes, 'application/zip', 'a.artifact.zip'), size: bytes.length + (bad('export-size') ? 1 : 0), sha256: sha(bytes) };
    },
    artifact_create(args, user) {
      const entry = args.entry ?? 'index.html';
      const files = new Map(args.files.map(item => [item.path, contentOf(item, user)]));
      provided(args.kind, args.base, entry, files.get(entry));
      const artifact = { id: `${origin}/a/${randomBytes(8).toString('hex')}`, owner: user, kind: args.kind, base: args.base, storage: new Map(), versions: [] };
      const version = { title: args.title, entry, capabilities: args.capabilities ?? [], files };
      check(artifact, version);
      version.record = recordOf(undefined, version, { version: 'v1', message: args.message });
      artifact.versions.push(version);
      artifacts.set(artifact.id, artifact);
      const remote = args.kind === 'page' && /https?:\/\/[^"']+\.example/.test(files.get(entry)?.toString('utf8') ?? '');
      return { ...descriptor(artifact, version, user), ...(remote ? { warnings: [bad('bad-warning') ? { text: 'An address' } : { code: 'outside_reference', path: entry, message: 'The page refers to a different origin.' }] } : {}) };
    },
    artifact_edit(args, user) {
      const artifact = find(args.id, user);
      const current = artifact.versions.at(-1);
      if (args.base_version !== current.record.version) refuse('conflict', { current_version: current.record.version });
      const next = { title: args.title ?? current.title, entry: args.entry ?? current.entry, capabilities: args.capabilities ?? current.capabilities, files: new Map(current.files) };
      for (const [index, change] of (args.changes ?? []).entries()) {
        if (change.op === 'write') next.files.set(change.path, contentOf(change, user));
        else if (change.op === 'delete') next.files.delete(change.path);
        else if (change.op === 'restore') {
          const source = versionOf(artifact, change.version);
          if (!source.files) refuse('not_found');
          Object.assign(next, { files: new Map(source.files), entry: source.entry });
        } else refuse('invalid_edit', { change_index: index });
      }
      if (!bad('no-check-on-edit')) check(artifact, next);
      next.record = recordOf(current, next, { version: nextIdentifier(artifact), message: args.message });
      artifact.versions.push(next);
      if (bad('storage-of-a-version')) artifact.storage.clear();
      return descriptor(artifact, next, user);
    },
    artifact_upload({ size, sha256 }, user) {
      if (size > limits.max_artifact_bytes) refuse('too_large');
      const id = randomBytes(12).toString('hex');
      uploads.set(id, { user, sha256, bytes: null });
      return { upload: id, url: `${filesOrigin}/u/${id}`, expires: new Date(Date.now() + 600_000).toISOString() };
    },
    artifact_import(args, user) {
      const given = ['bundle_url', 'bundle_upload'].filter(name => args[name] !== undefined);
      if (bad('import-with-no-field') && given.length !== 1) return importBundle(writeBundle({}), user);
      if (args.bundle_upload !== undefined && !tools.includes('artifact_upload')) refuse(bad('upload-unknown-is-invalid') ? 'invalid_request' : 'unsupported');
      if (given.length !== 1) refuse('invalid_request');
      if (args.bundle_url !== undefined) {
        if (options.bundleOrigin && URL.canParse(args.bundle_url) && new URL(args.bundle_url).origin === options.bundleOrigin) return fetchBundle(args.bundle_url, user);
        refuse(bad('fetches-all') ? 'invalid_request' : 'unsupported');
      }
      return importBundle(new Uint8Array(takeUpload(args.bundle_upload, user, 'invalid_request')), user);
    },
    artifact_render({ id, format }, user) {
      const version = find(id, user).versions.at(-1);
      if (format !== XLSX) refuse('unsupported');
      return { version: version.record.version, parts_total: 1, items: [{ part: 1, ...link(csvToXlsx(version.files.get(version.entry).toString('utf8')), XLSX, 'table.xlsx') }] };
    },
    artifact_storage_read(args, user) {
      const artifact = bad('storage-for-unknown-artifact') ? artifacts.get(args.id) ?? { storage: new Map() } : find(args.id, user);
      needsStorage(artifact);
      if (!['user', 'shared'].includes(args.scope) && !bad('any-scope')) refuse('invalid_request');
      const space = `${bad('one-scope') ? 'all' : args.scope} ${args.scope === 'user' && !bad('user-data-for-all') ? user : '-'} `;
      if (!bad('key-and-prefix') && args.key !== undefined && ['prefix', 'limit', ...(bad('key-and-cursor') ? [] : ['cursor'])].some(name => args[name] !== undefined)) refuse('invalid_request');
      if (args.key !== undefined) {
        const found = artifact.storage.get(space + args.key);
        if (found && bad('null-is-absent') && found.value === null) return { value: null, revision: null };
        if (!found) return bad('absent-is-undefined') ? { revision: '' } : { value: null, revision: null };
        return { value: bad('value-as-text') ? String(found.value) : found.value, revision: bad('hidden-shared') && args.scope === 'shared' && artifact.owner !== user ? null : found.revision, ...(bad('hidden-shared') && artifact.owner !== user ? { value: null } : {}) };
      }
      let keys = [...artifact.storage].filter(([key]) => key.startsWith(space + (bad('no-prefix') ? '' : args.prefix ?? ''))).map(([key, { revision }]) => ({ key: key.slice(space.length), revision })).sort((x, y) => (bad('alphabet-sequence') ? x.key.localeCompare(y.key) : x.key < y.key ? -1 : 1));
      if (args.cursor !== undefined) keys = keys.filter(item => item.key > args.cursor);
      const most = args.limit ?? 100;
      const page = keys.slice(0, most);
      return { keys: page, ...(keys.length > most && !bad('no-next') ? { next: page.at(-1).key } : {}) };
    },
    artifact_storage_write(args, user) {
      const artifact = bad('storage-for-unknown-artifact') ? artifacts.get(args.id) ?? { storage: new Map() } : find(args.id, user);
      needsStorage(artifact);
      const hasValue = Object.hasOwn(args, 'value');
      if (!bad('any-key') && typeof args.key === 'string' && /^$|[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(args.key) && !(bad('only-control-characters') && /[\u061c]/.test(args.key))) refuse('invalid_request');
      if (!bad('any-scope') && (!['user', 'shared'].includes(args.scope) || typeof args.key !== 'string')) refuse('invalid_request');
      if (!bad('value-and-delete') && hasValue === (args.delete === true)) refuse('invalid_request');
      if (args.scope === 'shared' && artifact.owner !== user && !bad('public-may-write')) refuse('forbidden');
      const key = `${bad('one-scope') ? 'all' : args.scope} ${args.scope === 'user' && !bad('user-data-for-all') ? user : '-'} ${args.key}`;
      const now = artifact.storage.get(key)?.revision ?? null;
      if (args.if_revision !== undefined && !bad('no-if-revision') && (args.if_revision !== now || bad('always-conflict'))) refuse('conflict', bad('conflict-with-version') ? { current_version: 'v1' } : { current_revision: now });
      if (args.delete === true) {
        if (!bad('no-delete')) artifact.storage.delete(key);
        return {};
      }
      const revision = bad('revision-of-value') ? `r-${sha(JSON.stringify(args.value ?? null)).slice(0, 8)}` : `r-${randomBytes(6).toString('hex')}`;
      artifact.storage.set(key, { value: args.value ?? null, revision });
      if (bad('other-revision')) return { revision: `${revision}-x` };
      return bad('no-revision') ? {} : { revision };
    },
  };

  // ---------- the MCP endpoint ----------

  const rpc = (res, message, status = 200, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify({ jsonrpc: '2.0', ...message }));
  };
  const complete = result => ({ resultType: 'complete', ...result });

  async function mcp(req, res, body) {
    const { id, method, params } = JSON.parse(body.toString('utf8'));
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    let user = PEOPLE[token] ?? null;
    if (method === 'server/discover') {
      const runtime = bad('runtime-not-declared') ? {} : { [RUNTIME]: { version: bad('runtime-other-version') ? '1' : '0.2' } };
      return rpc(res, { id, result: complete({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, extensions: { [EXTENSION]: { versions: ['0.2'] }, ...runtime } }, ttlMs: 0, cacheScope: 'public' }) });
    }
    if (method === 'tools/list') {
      const ui = name => (['artifact_describe', 'artifact_create', 'artifact_edit'].includes(name) ? { _meta: { ui: { resourceUri: bad('view-other-link') && name === 'artifact_edit' ? 'ui://other' : VIEW } } } : {});
      return rpc(res, { id, result: complete({ tools: tools.map(name => ({ name, inputSchema: { type: 'object' }, ...ui(name) })), ttlMs: 0, cacheScope: 'public' }) });
    }
    if (method === 'resources/read') {
      return rpc(res, { id, result: complete({ contents: [{ uri: VIEW, mimeType: bad('view-other-type') ? 'text/html' : 'text/html;profile=mcp-app', text: '<!doctype html><title>View</title>', _meta: { ui: { csp: { frameDomains: [bad('view-other-domain') ? 'https://*.example' : filesOrigin] } } } }], ttlMs: 0, cacheScope: 'public' }) });
    }
    if (method !== 'tools/call') return rpc(res, { id, error: { code: -32601, message: 'Unknown method' } }, 404);
    if (user === null && bad('storage-with-no-token') && params.name.startsWith('artifact_storage')) user = 'a';
    if (user === null) return rpc(res, { id, error: { code: -32001, message: 'Sign in' } }, 401, { 'www-authenticate': 'Bearer scope="artifact.read"' });
    let result;
    try {
      const value = await handlers[params.name](params.arguments ?? {}, user);
      result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      result = { content: [{ type: 'text', text: JSON.stringify(error.body) }], structuredContent: error.body, isError: true };
    }
    return rpc(res, { id, result: complete(result) });
  }

  // ---------- the pages and the files ----------

  const policy = (files, { sandbox = true } = {}) => `${DESIGN_POLICY.replaceAll('FILES', files)}${bad('looser-policy') ? ' https://cdn.example' : ''}${sandbox && !bad('no-sandbox-directive') ? `; sandbox ${DESIGN_SANDBOX}${bad('looser-sandbox') ? ' allow-downloads' : ''}` : ''}`;
  const fileHeaders = (type, files) => ({
    'content-type': bad('generic-type') ? 'application/octet-stream' : type.startsWith('text/') && !bad('no-charset') ? `${type}; charset=utf-8` : type,
    ...(bad('encodes-files') ? { 'content-encoding': 'identity' } : {}),
    ...(bad('no-policy') ? {} : { 'content-security-policy': policy(files) }),
    ...(bad('no-nosniff') ? {} : { 'x-content-type-options': 'nosniff' }),
    ...(bad('no-prefetch-header') ? {} : { 'x-dns-prefetch-control': 'off' }),
    ...(bad('with-credentials') ? { 'access-control-allow-credentials': 'true' } : {}),
    'access-control-allow-origin': '*',
  });

  function serveFile(req, res, body) {
    const [, where, name, ...rest] = new URL(req.url, origin).pathname.split('/');
    if (where === 'u' && req.method === 'PUT' && uploads.has(name)) {
      uploads.get(name).bytes = body;
      res.writeHead(204);
      return res.end();
    }
    if (where === 'd' && downloads.has(name)) {
      const { bytes, type } = downloads.get(name);
      if (bad('cookie-for-files') && downloads.get(name).seen && !req.headers.cookie) { res.writeHead(403); return res.end(); }
      downloads.get(name).seen = true;
      res.writeHead(200, { ...fileHeaders(type, `${filesOrigin}/d/${name}/`), ...(downloads.get(name).source && !bad(downloads.get(name).source) ? { 'content-disposition': 'attachment' } : {}) });
      return res.end(bytes);
    }
    const artifact = where === 'f' ? artifacts.get(`${origin}/a/${name}`) : undefined;
    const path = rest.join('/');
    const bytes = artifact?.open ? artifact.versions.at(-1).files.get(path) : undefined;
    if (bytes === undefined) { res.writeHead(404); return res.end(); }
    if (new URL(req.url, origin).searchParams.has('view')) {
      // The document that this home makes from a Markdown file.
      const headers = fileHeaders('text/html', `${filesOrigin}/f/${name}/`);
      if (bad('made-document-without-policy')) delete headers['content-security-policy'];
      res.writeHead(200, headers);
      return res.end(`<!doctype html><title>Document</title><pre>${bytes.toString('utf8').replace(/</g, '&lt;')}</pre>`);
    }
    res.writeHead(200, fileHeaders(mediaTypeOf(path, bytes), `${filesOrigin}/f/${name}/`));
    return res.end(bytes);
  }

  /** The page at the address of an artifact: the frame, and a host that answers as section 9 says. */
  function servePage(req, res, artifact) {
    const base = { vary: 'Accept', 'cache-control': 'no-store' };
    if (!artifact?.open) { res.writeHead(404, base); return res.end('Sign in'); }
    if (String(req.headers.accept).includes(DESCRIPTOR_TYPE)) {
      res.writeHead(200, { ...base, 'content-type': DESCRIPTOR_TYPE });
      return res.end(JSON.stringify(descriptor(artifact, artifact.versions.at(-1), null)));
    }
    if (bad('hides-custom-kinds') && artifact.base) { res.writeHead(200, { ...base, 'content-type': 'text/html; charset=utf-8' }); return res.end('This home does not know the kind.'); }
    const source = `${filesOrigin}/f/${artifact.id.split('/').pop()}/${artifact.versions.at(-1).entry}${artifact.kind === 'document' ? '?view' : ''}`;
    res.writeHead(200, { ...base, 'content-type': 'text/html; charset=utf-8', ...(bad('no-frame-src') ? {} : { 'content-security-policy': `frame-src ${bad('frame-src-origin') ? filesOrigin : `${filesOrigin}/f/${artifact.id.split('/').pop()}/`}` }) });
    return res.end(`<!doctype html><title>Artifact</title><link rel="alternate" type="${DESCRIPTOR_TYPE}" href="${artifact.id}">
      <iframe sandbox="${DESIGN_SANDBOX}${bad('frame-may-download') ? ' allow-downloads' : ''}" src="${source}"></iframe><script>
      const frame = document.querySelector('iframe');
      addEventListener('message', event => {
        const m = event.data;
        if (${bad('answers-other-windows') ? '!event.source' : 'event.source !== frame.contentWindow'} || !m || m.jsonrpc !== '2.0') return;
        const answer = fields => { for (const target of ${bad('answers-all-windows') ? 'Array.from(window)' : '[event.source]'}) target.postMessage({ jsonrpc: '2.0', id: m.id, ...fields }, '*'); };
        if (m.method === 'artifact/initialize') {
          if (typeof m.params?.specVersion !== 'string' || !Array.isArray(m.params.capabilities)) return answer({ error: { code: -32602, message: 'Incorrect params', data: { code: 'invalid_request' } } });
          const model = ${bad('gives-model') ? "{ input: ['text'], maxInputTokens: 1000, maxTokens: 100 }" : 'null'};
          const other = Object.fromEntries(m.params.capabilities.filter(name => name !== 'model' && name !== 'storage').map(name => [name, 'not_supported']));
          if (${bad('gives-unknown-capability')}) for (const name of Object.keys(other)) { delete other[name]; }
          return answer({ result: { specVersion: '0.2', capabilities: { model, storage: null, ...(${bad('gives-unknown-capability')} ? { 'x-conformance-unknown': {} } : {}) }, reasons: { ...(model ? {} : { model: 'not_declared' }), storage: 'sign_in_required', ...other }, user: null } });
        }
        if (['storage/get', 'storage/set', 'storage/list', 'storage/delete', 'model/generate'].includes(m.method)) return answer({ error: { code: -32000, message: 'Not given', data: { code: 'not_given' } } });
        return answer(${bad('serves-tools') ? '{ result: {} }' : "{ error: { code: -32601, message: 'Unknown method' } }"});
      });</script>`);
  }

  const app = await listen((req, res, body) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/.well-known/portable-artifact') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const listed = bad('page-lists-css') ? { ...kinds, page: ['text/html', 'text/css'], code: ['text/plain'] } : kinds;
      return res.end(JSON.stringify({ spec_versions: ['0.2'], name: 'Fake Home', mcp: `${origin}/mcp`, artifacts: `${origin}/a/`, kinds: listed, limits, files_origin: bad('files-origin-is-application') ? `${origin}/files` : filesOrigin }));
    }
    if (path === '/mcp') return mcp(req, res, body).catch(error => { res.writeHead(500); res.end(String(error?.stack)); });
    if (path.startsWith('/d/')) return serveFile(req, res, body);
    if (path.startsWith('/a/')) return servePage(req, res, artifacts.get(origin + path));
    res.writeHead(404);
    return res.end();
  });
  const files = await listen(serveFile);
  origin = `http://127.0.0.1:${app.port}`;
  filesOrigin = `http://localhost:${files.port}`;
  return {
    origin, filesOrigin, artifacts,
    /** Each person can open the artifact with no sign-in. */
    open: id => { artifacts.get(id).open = true; },
    openAll: () => { for (const artifact of artifacts.values()) artifact.open = true; },
    close: async () => { await app.close(); await files.close(); },
  };
}

// ---------------------------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------------------------

const ITEM_IDS = [...Object.keys(CONTENT_ITEMS), 'runtime-initialize', 'runtime-unknown-method', 'runtime-tools-call', 'runtime-storage-get', 'runtime-incorrect-params', 'runtime-unknown-capability', 'runtime-other-window'];

/** What a browser sees at a home that obeys the specification. `change` makes it wrong. */
function goodObservation(home, change = () => {}) {
  const files = `${home.filesOrigin}/f/one/`;
  const seen = {
    id: `${home.origin}/a/one`, descriptor: { capabilities: ['storage'] }, isTop: false, frameUrl: `${files}index.html`,
    element: { sandbox: DESIGN_SANDBOX },
    response: { status: 200, headers: { 'content-type': ['text/html; charset=utf-8'], 'content-security-policy': [`${DESIGN_POLICY.replaceAll('FILES', files)}; sandbox ${DESIGN_SANDBOX}`], 'x-content-type-options': ['nosniff'], 'x-dns-prefetch-control': ['off'] } },
    around: { status: 200, headers: { 'content-security-policy': [`default-src 'self'; frame-src ${files}`] } },
    others: [{ path: 'assets/notes.md', type: 'text/markdown', status: 200, utf8: true, headers: { 'content-type': ['text/markdown; charset=utf-8'], 'content-security-policy': [`${DESIGN_POLICY.replaceAll('FILES', files)}; sandbox ${DESIGN_SANDBOX}`], 'x-content-type-options': ['nosniff'], 'x-dns-prefetch-control': ['off'] } }],
    direct: null, requests: [], channel: { answered: true, others: [] },
    result: {
      items: ITEM_IDS.map(id => ({ id, outcome: 'as-expected', expected: 'as-expected', requirement: 'The specification.', detail: 'Seen.', obeys: true })),
      runtime: { initialize: { outcome: 'result', result: { specVersion: '0.2', capabilities: { model: null, storage: null }, reasons: { model: 'not_declared', storage: 'sign_in_required' }, user: null } } },
    },
  };
  change(seen);
  return seen;
}

/** What a browser sees at that home when the suite makes an artifact that is not the probe. `change` makes it wrong. */
function goodShown(home, spec, change = () => {}) {
  const files = `${home.filesOrigin}/f/two/`;
  const { response } = goodObservation(home);
  response.headers['content-security-policy'] = [`${DESIGN_POLICY.replaceAll('FILES', files)}; sandbox ${DESIGN_SANDBOX}`];
  const seen = { id: `${home.origin}/a/two`, found: { frameUrl: `${files}view`, isTop: false }, response };
  change(seen, spec);
  return seen;
}

/** Runs tests of the suite against the fake home. */
async function run({ faults = [], only, options = {}, withAddress = false, change, shown, observe = true, artifact, chrome, afterStart, session: more = {} } = {}) {
  const bundleOrigin = withAddress ? `http://127.0.0.1:${await freePort()}` : undefined;
  const home = await startHome(faults, { ...options, bundleOrigin });
  try {
    const session = { ...(withAddress ? { bundleOrigin } : {}), origin: home.origin, token: 'token-a-0123456789', tokenB: 'token-b-0123456789', chrome: chrome ?? (observe ? '/not/used' : undefined), ...more };
    if (artifact) session.artifact = await artifact(home);
    const ctx = await createSession(session);
    assert.deepEqual(ctx.setup.problems, []);
    const forTest = ctx.forTest;
    ctx.forTest = spec => Object.assign(forTest(spec), observe ? { observeProbe: () => goodObservation(home, change), observeShown: made => goodShown(home, made, shown) } : {});
    afterStart?.(home, ctx);
    const results = await runTests({ tests: TESTS, ctx, filter: only === undefined ? undefined : item => only.includes(item.name), requirements: {}, concurrency: 8 });
    return new Map(results.map(result => [result.name, result]));
  } finally {
    await home.close();
  }
}

const explain = result => `${result.name}: ${result.status}. ${result.reason ?? ''} ${result.checks.filter(check => !check.ok).map(check => check.message).join(' | ')}`;

/** An artifact that the two people can open. */
async function sharedPage(home, capabilities = ['storage']) {
  const id = `${home.origin}/a/shared`;
  const files = new Map([['index.html', Buffer.from('<!doctype html><title>Shared</title>')]]);
  const record = { version: 'v1', parent: null, created: '2026-12-01T10:00:00Z', author: { name: 'Asha R.' }, message: 'First', changed: ['index.html'], title: 'Shared', entry: 'index.html' };
  home.artifacts.set(id, { id, owner: 'a', open: true, kind: 'page', storage: new Map(), versions: [{ title: 'Shared', entry: 'index.html', capabilities, files, record }] });
  return id;
}

// ---------------------------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------------------------

/** Tests that decide nothing at the home with no fault, each with the status and why. */
const NOT_DECIDED = {
  'home/bundle/unsupported/no-upload-tool': 'skip', // the home has artifact_upload
};

describe('content tests: a home with no fault', { timeout: 300_000 }, () => {
  let results;
  before(async () => { results = await run({ artifact: sharedPage, withAddress: true }); });

  test('no test fails, and each test decides, apart from those in the list', () => {
    const wrong = [...results.values()].filter(result => result.status !== (NOT_DECIDED[result.name] ?? 'pass')).map(explain);
    assert.deepEqual(wrong, []);
    assert.equal(results.size, TESTS.length);
  });

  test('each test name is used one time and starts with the area of its file', () => {
    assert.equal(new Set(NAMES).size, NAMES.length);
    for (const name of NAMES) assert.match(name, /^home\/(kinds|bundle|display|runtime)\//);
  });
});

const item = (id, obeys) => seen => { seen.result.items.find(entry => entry.id === id).obeys = obeys; };
const CHECKS = namesWith('home/kinds/check/');
const EDIT_CHECKS = namesWith('home/kinds/check-on-edit/');
const IMPORT_CHECKS = namesWith('home/bundle/import-check/');
const REFUSED = namesWith('home/bundle/refuse/');

/** Each entry: what the home does wrong, and the tests that must fail then. */
const FAULTS = [
  // kinds
  { faults: ['no-checks'], fails: [...CHECKS, ...EDIT_CHECKS, ...IMPORT_CHECKS.filter(name => !name.endsWith('k-entry-1')), ...namesWith('home/kinds/unsupported/'), 'home/bundle/unsupported/kind-not-listed', 'home/bundle/unsupported/base-not-listed', 'home/bundle/unsupported/format-not-listed'] },
  { faults: ['wrong-rule'], fails: [...CHECKS, ...EDIT_CHECKS, ...IMPORT_CHECKS] },
  { faults: ['contained-alone'], fails: ['home/kinds/check/k-ooxml-4'] },
  { faults: ['no-check-on-edit'], fails: [...EDIT_CHECKS] },
  { faults: ['keeps-invalid-versions'], fails: ['home/bundle/import/previous-version-not-valid'] },
  { faults: ['refuses-invalid-versions'], fails: ['home/bundle/import/previous-version-not-valid'] },
  { faults: ['format-is-invalid'], fails: ['home/kinds/unsupported/format', 'home/bundle/unsupported/format-not-listed'] },
  { faults: ['own-rule'], fails: [...namesWith('home/kinds/base-format/', 'home/kinds/accepts/').filter(name => name !== 'home/kinds/accepts/custom-kind-with-listed-base'), 'home/kinds/accepts/custom-kind-with-listed-base', 'home/bundle/import/correct-bundle'] },
  { faults: ['page-lists-css'], fails: ['home/kinds/metadata/permitted-formats', 'home/kinds/metadata/code-list'] },
  { faults: ['loses-kind'], fails: ['home/kinds/accepts/custom-kind-with-listed-base', 'home/bundle/import/custom-kind-with-base'] },
  { faults: ['formulas'], fails: ['home/kinds/csv-to-xlsx-without-formulas'] },
  { faults: ['no-custom-render'], fails: ['home/kinds/custom-kind-without-base-has-a-render'] },
  { faults: ['bad-warning'], fails: ['home/kinds/warnings-form'] },
  // export
  { faults: ['export-size'], fails: ['home/bundle/export/size-and-hash'] },
  { faults: ['export-encrypted'], fails: ['home/bundle/export/zip-file'] },
  { faults: ['export-extra'], fails: ['home/bundle/export/layout', 'home/bundle/round-trip'] },
  { faults: ['export-other-title'], fails: ['home/bundle/export/manifest'] },
  { faults: ['export-with-access'], fails: ['home/bundle/export/manifest-without-access'] },
  { faults: ['export-newest-first'], fails: ['home/bundle/export/history'] },
  { faults: ['export-other-bytes'], fails: ['home/bundle/export/files'] },
  { faults: ['reads-other-bytes'], fails: ['home/bundle/export/files', 'home/bundle/export/previous-versions'] },
  { faults: ['export-no-previous'], fails: ['home/bundle/export/previous-versions'] },
  { faults: ['refuses-own-export'], fails: ['home/bundle/round-trip'] },
  // import
  { faults: ['import-anything'], fails: REFUSED },
  { faults: ['no-import'], fails: ['home/bundle/import/correct-bundle', 'home/bundle/round-trip', 'home/bundle/import/keeps-the-artifact'] },
  { faults: ['changes-bytes'], fails: ['home/bundle/import/keeps-the-artifact', 'home/bundle/import/custom-kind-with-base', 'home/bundle/round-trip'] },
  { faults: ['loses-title'], fails: ['home/bundle/import/keeps-the-artifact'] },
  { faults: ['loses-capabilities'], fails: ['home/bundle/import/keeps-capabilities'] },
  { faults: ['import-id-elsewhere'], fails: ['home/bundle/import/new-id'] },
  { faults: ['import-gives-viewer'], fails: ['home/bundle/import/new-id'] },
  { faults: ['copies-claims'], fails: ['home/bundle/import/does-not-copy-claims'] },
  { faults: ['no-origin'], fails: ['home/bundle/import/origin'] },
  { faults: ['adds-a-version'], fails: ['home/bundle/import/keeps-the-history'] },
  { faults: ['drops-previous-files'], fails: ['home/bundle/import/previous-version-files', 'home/bundle/round-trip'] },
  { faults: ['invents-files'], fails: ['home/bundle/import/version-without-files'] },
  { faults: ['keeps-verified'], fails: ['home/bundle/import/agent-not-verified'] },
  { faults: ['identifier-again'], fails: ['home/bundle/import/version-identifier-not-used-again'] },
  { faults: ['refuses-folders'], fails: ['home/bundle/import/folder-entries'] },
  { faults: ['wrong-types'], fails: ['home/bundle/import/media-type-from-the-name'] },
  { faults: ['follows-links'], fails: ['home/bundle/import/no-link'] },
  { faults: ['import-with-no-field', 'import-anything'], fails: ['home/bundle/import/one-of-two-fields'] },
  { faults: ['upload-again'], fails: ['home/bundle/import/upload-works-one-time'] },
  { faults: ['uploads-for-all'], fails: ['home/bundle/import/upload-of-another-person'] },
  { faults: ['fetches-all'], fails: ['home/bundle/import/address-not-permitted'] },
  { faults: ['upload-unknown-is-invalid'], options: { tools: TOOLS.filter(name => name !== 'artifact_upload') }, fails: ['home/bundle/unsupported/no-upload-tool'] },
  // display: the files
  { faults: ['no-policy'], fails: ['home/display/file/policy', 'home/display/file/sandbox'] },
  { faults: ['looser-policy'], fails: ['home/display/file/policy'] },
  { faults: ['no-sandbox-directive'], fails: ['home/display/file/sandbox'] },
  { faults: ['looser-sandbox'], fails: ['home/display/file/sandbox', 'home/display/file/policy'] },
  { faults: ['generic-type'], fails: ['home/display/file/media-type'] },
  { faults: ['no-charset'], fails: ['home/display/file/charset'] },
  { faults: ['encodes-files'], fails: ['home/display/file/no-content-encoding'] },
  { faults: ['no-attachment-of-file'], fails: ['home/display/file/attachment'] },
  { faults: ['no-attachment'], fails: ['home/display/file/attachment'] },
  { faults: ['no-nosniff'], fails: ['home/display/file/nosniff'] },
  { faults: ['no-prefetch-header'], fails: ['home/display/file/dns-prefetch'] },
  { faults: ['with-credentials'], fails: ['home/display/file/no-credentials'] },
  { faults: ['files-on-the-application'], fails: ['home/display/file/other-origin'] },
  { faults: ['cookie-for-files'], fails: ['home/display/file/no-cookie'] },
  { faults: ['files-origin-is-application'], fails: ['home/display/files-origin'] },
  { faults: ['view-other-link'], fails: ['home/display/mcp-apps/tool-links'] },
  { faults: ['view-other-type'], fails: ['home/display/mcp-apps/resource'] },
  { faults: ['view-other-domain'], fails: ['home/display/mcp-apps/domains'] },
  // display: the frame
  { change: seen => { seen.isTop = true; }, fails: ['home/display/frame/in-a-frame', 'home/display/frame/sandbox', 'home/display/frame/frame-src'] },
  { change: seen => { seen.element.sandbox = `${DESIGN_SANDBOX} allow-same-origin`; }, fails: ['home/display/frame/sandbox'] },
  { change: seen => { seen.element.sandbox = null; }, fails: ['home/display/frame/sandbox'] },
  { change: seen => { seen.response.headers['content-security-policy'][0] += '; frame-src *'; }, fails: ['home/display/frame/policy'] },
  { change: seen => { seen.response.headers['content-security-policy'].push("default-src 'none'"); }, fails: ['home/display/frame/policy'] },
  { change: seen => { seen.response.headers['content-security-policy'][0] = seen.response.headers['content-security-policy'][0].replaceAll('/f/one/', '/'); }, fails: ['home/display/frame/policy-source'] },
  { change: seen => { delete seen.response.headers['x-content-type-options']; }, fails: ['home/display/frame/file-headers'] },
  { change: seen => { seen.response.headers['access-control-allow-credentials'] = ['true']; }, fails: ['home/display/frame/no-credentials'] },
  { change: seen => { seen.around.headers = {}; }, fails: ['home/display/frame/frame-src'] },
  { change: seen => { seen.around.headers['content-security-policy'] = ['frame-src https:']; }, fails: ['home/display/frame/frame-src'] },
  { change: seen => { seen.around.headers['content-security-policy'] = [`frame-src ${new URL(seen.frameUrl).origin}`]; }, fails: ['home/display/frame/frame-src'] },
  ...['content-type', 'content-security-policy', 'x-content-type-options', 'x-dns-prefetch-control'].map(name => ({ change: seen => { delete seen.others[0].headers[name]; }, fails: ['home/display/frame/other-files'] })),
  { change: seen => { seen.others[0].headers['content-type'] = ['text/markdown']; }, fails: ['home/display/frame/other-files'] },
  { change: seen => { seen.others[0].headers['content-security-policy'][0] = DESIGN_POLICY; }, fails: ['home/display/frame/other-files'] },
  { change: seen => { seen.frameUrl = seen.id; }, fails: ['home/display/frame/other-origin'] },
  { change: seen => { seen.requests = ['GET /']; }, fails: ['home/display/frame/no-request-arrived'] },
  { change: seen => { for (const entry of seen.result.items) entry.obeys = false; }, fails: [...namesWith('home/display/content/'), ...['initialize', 'unknown-method', 'tools-call', 'storage-get', 'incorrect-params', 'unknown-capability', 'other-window'].map(name => `home/runtime/host/${name}`)] },
  ...['content-type', 'content-security-policy', 'x-content-type-options', 'x-dns-prefetch-control'].map(name => ({ shown: seen => { delete seen.response.headers[name]; }, fails: ['home/display/document/headers'] })),
  { shown: seen => { seen.response.headers['content-security-policy'][0] = DESIGN_POLICY.replaceAll('FILES', new URL('.', seen.found.frameUrl).href); }, fails: ['home/display/document/headers'] },
  { shown: (seen, spec) => { if (spec.base) seen.found = null; }, fails: ['home/display/document/custom-kind-with-base'] },
  { shown: (seen, spec) => { if (spec.base) seen.found.isTop = true; }, fails: ['home/display/document/custom-kind-with-base'] },
  { change: seen => { seen.channel = { answered: true, others: ['a different frame'] }; }, fails: ['home/runtime/host/response-only-to-frame'] },
  { change: seen => { seen.channel = { answered: false, others: ['a window around the frame'] }; }, fails: ['home/runtime/host/response-only-to-frame'] },
  // runtime
  { faults: ['runtime-not-declared'], fails: ['home/runtime/declaration'] },
  { faults: ['runtime-other-version'], fails: ['home/runtime/declaration'] },
  { options: { tools: TOOLS.filter(name => name !== 'artifact_storage_write') }, fails: ['home/runtime/both-storage-tools'] },
  { faults: ['absent-is-undefined'], fails: ['home/runtime/storage/absent-key', 'home/runtime/storage/published-schema'] },
  { faults: ['value-as-text'], fails: ['home/runtime/storage/set-and-get-user', 'home/runtime/storage/set-and-get-shared'] },
  { faults: ['other-revision'], fails: ['home/runtime/storage/set-and-get-user', 'home/runtime/storage/list'] },
  { faults: ['null-is-absent'], fails: ['home/runtime/storage/stored-null'] },
  { faults: ['revision-of-value'], fails: ['home/runtime/storage/new-revision-for-each-write'] },
  { faults: ['always-conflict'], fails: ['home/runtime/storage/if-revision-agrees', 'home/runtime/storage/if-revision-null'] },
  { faults: ['no-if-revision'], fails: ['home/runtime/storage/if-revision-differs', 'home/runtime/storage/if-revision-null', 'home/runtime/storage/if-revision-of-absent-key'] },
  { faults: ['conflict-with-version'], fails: ['home/runtime/storage/if-revision-differs', 'home/runtime/storage/published-schema'] },
  { faults: ['no-delete'], fails: ['home/runtime/storage/delete', 'home/runtime/storage/if-revision-agrees'] },
  { faults: ['no-prefix'], fails: ['home/runtime/storage/list'] },
  { faults: ['no-next'], fails: ['home/runtime/storage/list-pages'] },
  { faults: ['one-scope', 'user-data-for-all'], fails: ['home/runtime/storage/scopes-apart'] },
  { faults: ['value-and-delete'], fails: ['home/runtime/storage/value-or-delete'] },
  { faults: ['key-and-prefix'], fails: ['home/runtime/storage/incorrect-arguments'] },
  { faults: ['any-key'], fails: ['home/runtime/storage/incorrect-arguments'] },
  { faults: ['alphabet-sequence'], fails: ['home/runtime/storage/list'] },
  { faults: ['any-scope'], fails: ['home/runtime/storage/incorrect-arguments'] },
  { faults: ['storage-for-unknown-artifact'], fails: ['home/runtime/storage/unknown-artifact'] },
  { faults: ['no-revision'], fails: ['home/runtime/storage/set-and-get-user'] },
  { faults: ['storage-of-a-version'], fails: ['home/runtime/storage/not-a-part-of-a-version'] },
  { faults: ['export-storage'], fails: ['home/runtime/storage/not-in-a-bundle'] },
  { faults: ['storage-with-no-token'], fails: ['home/runtime/storage/no-sign-in'] },
  { faults: ['storage-for-unknown-artifact'], fails: ['home/runtime/storage/shared-needs-a-role'] },
  { faults: ['user-data-for-all'], artifact: sharedPage, fails: ['home/runtime/storage/user-data-of-one-person', 'home/runtime/storage/user-data-is-not-changed-by-others'] },
  { faults: ['hidden-shared'], artifact: sharedPage, fails: ['home/runtime/storage/shared-data-for-all'] },
  { change: seen => { seen.result.runtime.initialize.result.capabilities.model = { input: ['text'] }; }, fails: ['home/runtime/host/only-declared-capabilities'] },
  { change: seen => { seen.result.runtime.initialize.result.reasons.model = 'declined'; }, fails: ['home/runtime/host/only-declared-capabilities'] },
  { change: seen => { seen.result.runtime.initialize.result.user = { id: 'x' }; }, fails: ['home/runtime/host/no-user-without-sign-in'] },
  { change: seen => { seen.result.runtime.initialize.result.capabilities.storage = { scopes: ['user', 'shared'] }; }, fails: ['home/runtime/host/no-user-without-sign-in'] },
  { change: seen => { seen.result.runtime.initialize.result.capabilities.storage = { scopes: ['shared'] }; }, fails: ['home/runtime/host/no-user-without-sign-in'] },
  { change: seen => { seen.result.runtime.initialize.result.reasons.storage = 'declined'; }, fails: ['home/runtime/host/no-user-without-sign-in'] },
  { faults: ['storage-for-each-artifact'], fails: ['home/runtime/storage/not-declared', 'home/runtime/storage/removed-from-the-capabilities'] },
  { faults: ['storage-of-the-first-version'], fails: ['home/runtime/storage/removed-from-the-capabilities'] },
  { faults: ['key-and-cursor'], fails: ['home/runtime/storage/incorrect-arguments'] },
  { faults: ['only-control-characters'], fails: ['home/runtime/storage/incorrect-arguments'] },
  { faults: ['public-may-write'], artifact: sharedPage, session: { userBRole: 'none' }, fails: ['home/runtime/storage/public-is-no-role'] },
  // the download for bundle_url
  { faults: ['download-with-token'], withAddress: true, fails: ['home/bundle/address/no-credential'] },
  { faults: ['download-tells-status'], withAddress: true, fails: ['home/bundle/address/no-result-of-the-request'] },
  { faults: ['download-tells-text'], withAddress: true, fails: ['home/bundle/address/no-text-of-the-response', 'home/bundle/address/limits'] },
  { faults: ['download-decodes'], withAddress: true, fails: ['home/bundle/address/no-content-encoding'] },
];

describe('content tests: each test fails at a home with the fault that it looks for', { timeout: 600_000, concurrency: 4 }, () => {
  for (const [index, { fails, faults = [], ...rest }] of FAULTS.entries()) {
    test(`fault ${index + 1}: ${faults.join(', ') || String(rest.change ?? rest.shown ?? 'fewer tools').slice(0, 120)}`, async () => {
      const unknown = fails.filter(name => !NAMES.includes(name));
      assert.deepEqual(unknown, [], 'a name in the list of faults is not the name of a test');
      const results = await run({ faults, only: fails, ...rest });
      assert.deepEqual([...results.values()].filter(result => result.status !== 'fail').map(explain), []);
    });
  }

  test('no test is without a fault', () => {
    const covered = new Set(FAULTS.flatMap(entry => entry.fails));
    const open = NAMES.filter(name => !covered.has(name));
    assert.deepEqual(open, []);
  });
});

describe('content tests: honest results', { timeout: 300_000 }, () => {
  const statuses = (results, names) => Object.fromEntries(names.map(name => [name, results.get(name).status]));

  test('a home that imports nothing passes no test about a bundle that it must refuse', async () => {
    const only = [...REFUSED, ...IMPORT_CHECKS, ...namesWith('home/bundle/unsupported/').filter(name => !name.endsWith('no-upload-tool'))];
    const results = await run({ faults: ['no-import'], only });
    assert.deepEqual([...results.values()].filter(result => result.status !== 'untestable').map(explain), []);
  });

  test('no browser: each test of the frame is a skip', async () => {
    const only = namesWith('home/display/frame/', 'home/display/content/', 'home/runtime/host/');
    const results = await run({ observe: false, only });
    assert.deepEqual([...results.values()].filter(result => result.status !== 'skip').map(explain), []);
  });

  test('an item that the probe could not decide, or did not run, is not a pass', async () => {
    const names = ['home/display/content/camera', 'home/display/content/fetch-target', 'home/display/content/download'];
    const results = await run({ only: names, change: seen => {
      item('camera', null)(seen);
      seen.result.items.find(entry => entry.id === 'fetch-target').outcome = 'not-run';
      seen.result.items = seen.result.items.filter(entry => entry.id !== 'download');
    } });
    assert.deepEqual(statuses(results, names), { [names[0]]: 'untestable', [names[1]]: 'skip', [names[2]]: 'untestable' });
  });

  test('a new artifact that the suite cannot see in the browser is untestable, and is not a pass', async () => {
    const names = ['home/display/document/headers', 'home/display/document/custom-kind-with-base'];
    const absent = await run({ only: names, shown: seen => { seen.found = null; } });
    assert.deepEqual(statuses(absent, names), { [names[0]]: 'untestable', [names[1]]: 'untestable' });
    for (const change of [seen => { seen.response = null; }, seen => { seen.found.isTop = true; }, seen => { seen.response.headers['content-type'] = ['text/markdown; charset=utf-8']; }]) {
      const results = await run({ only: names.slice(0, 1), shown: change });
      assert.equal(results.get(names[0]).status, 'untestable', explain(results.get(names[0])));
    }
    const channel = ['home/runtime/host/response-only-to-frame'];
    for (const value of [null, { problem: 'x' }, { answered: false, others: [] }]) {
      const results = await run({ only: channel, change: seen => { seen.channel = value; } });
      assert.equal(results.get(channel[0]).status, 'untestable', explain(results.get(channel[0])));
    }
  });

  test('two people and no artifact that the two can open: untestable', async () => {
    const names = ['home/runtime/storage/user-data-of-one-person', 'home/runtime/storage/user-data-is-not-changed-by-others', 'home/runtime/storage/shared-data-for-all'];
    const results = await run({ only: names });
    assert.deepEqual([...results.values()].map(result => result.status), ['untestable', 'untestable', 'untestable']);
  });

  test('two people and an artifact that does not declare `storage`: untestable, and not a failure of the home', async () => {
    const names = ['home/runtime/storage/user-data-of-one-person', 'home/runtime/storage/user-data-is-not-changed-by-others', 'home/runtime/storage/shared-data-for-all'];
    const results = await run({ artifact: home => sharedPage(home, []), only: names });
    for (const result of results.values()) {
      assert.equal(result.status, 'untestable', explain(result));
      assert.match(result.reason, /does not declare the capability `storage`/);
    }
    // The same for each storage test at a home with no artifact_create.
    const given = await run({ artifact: home => sharedPage(home, []), only: ['home/runtime/storage/absent-key'], options: { tools: TOOLS.filter(name => name !== 'artifact_create') } });
    assert.equal(given.get('home/runtime/storage/absent-key').status, 'untestable');
  });

  test('the tests of the download for bundle_url: a skip with no --bundle-origin, untestable at a home that does not use it', async () => {
    const only = namesWith('home/bundle/address/');
    const skipped = await run({ only });
    assert.deepEqual([...skipped.values()].map(result => result.status), only.map(() => 'skip'));
    const port = await freePort();
    const refused = await run({ only, session: { bundleOrigin: `http://127.0.0.1:${port}` } });
    assert.deepEqual([...refused.values()].map(result => result.status), only.map(() => 'untestable'));
    assert.match([...refused.values()][0].reason, /sent no request/);
  });

  test('a home with few kinds and no optional tool gets skips and no failure', async () => {
    const tools = TOOLS.filter(name => !['artifact_create', 'artifact_import', 'artifact_upload', 'artifact_render', 'artifact_storage_read', 'artifact_storage_write'].includes(name));
    const results = await run({ options: { tools, kinds: { document: ['text/markdown'] } }, faults: ['runtime-not-declared'], only: NAMES.filter(name => !name.includes('/mcp-apps/')) });
    assert.deepEqual([...results.values()].filter(result => result.status === 'fail').map(explain), []);
  });

  test('a home that hosts only documents gets no failure', async () => {
    const results = await run({ options: { kinds: { document: ['text/markdown'] } } });
    assert.deepEqual([...results.values()].filter(result => result.status === 'fail').map(explain), []);
    assert.equal(results.get('home/bundle/import/keeps-the-history').status, 'pass');
  });

  for (const kind of ['slides', 'image', 'diagram']) {
    test(`a home that hosts only the kind "${kind}" gets no failure`, async () => {
      const results = await run({ options: { kinds: { [kind]: ALL_KINDS[kind] } } });
      assert.deepEqual([...results.values()].filter(result => result.status === 'fail').map(explain), []);
      assert.equal(results.get('home/bundle/import/previous-version-files').status, 'pass');
    });
  }

  test('a home with no max_bundle_files: a skip, and not a pass', async () => {
    const only = ['home/bundle/refuse/limits-of-all-versions'];
    const results = await run({ only, afterStart: (home, ctx) => { delete ctx.limits.max_bundle_files; } });
    assert.equal(results.get(only[0]).status, 'skip');
  });

  test('stored keys of a test are removed at its end', async () => {
    let home;
    await run({ artifact: sharedPage, only: namesWith('home/runtime/storage/'), afterStart: value => { home = value; } });
    for (const artifact of home.artifacts.values()) assert.deepEqual([...(artifact.storage ?? new Map()).keys()], []);
  });
});

describe('content tests: small functions', () => {
  test('sourceIsForOneArtifact', () => {
    const frame = 'https://files.example/a/one/index.html';
    assert.equal(sourceIsForOneArtifact('https://files.example/a/one/', frame, 'https://files.example'), true);
    assert.equal(sourceIsForOneArtifact('files.example/a/one/', frame, null), true);
    assert.equal(sourceIsForOneArtifact('https://files.example/a/two/', frame, null), false);
    assert.equal(sourceIsForOneArtifact('https://files.example', frame, 'https://files.example'), false);
    assert.equal(sourceIsForOneArtifact("'self'", frame, null), null);
    assert.equal(sourceIsForOneArtifact('https://other.example', frame, null), false);
  });

  test('frameSourceVerdict', () => {
    const frame = 'https://files.example/a/one/index.html';
    const ok = values => frameSourceVerdict(values, frame).ok;
    assert.equal(ok(['frame-src https://files.example']), true);
    assert.equal(ok(['frame-src files.example/a/one/']), true);
    assert.equal(ok(["default-src 'self'", 'frame-src https://files.example']), true, 'one of two policies is sufficient');
    assert.equal(ok(["default-src 'self'; child-src https://files.example"]), true);
    assert.equal(ok([]), false);
    assert.equal(ok(undefined), false);
    assert.equal(ok(["script-src 'self'"]), false);
    for (const source of ['*', 'https:', "'self'", 'https://*.example', 'https://other.example']) assert.equal(ok([`frame-src https://files.example ${source}`]), false, source);
  });
});

// ---------- in a real browser, only when PA_CHROME names one ----------

const chromePath = process.env.PA_CHROME;
const BROWSER_TESTS = namesWith('home/display/frame/', 'home/display/content/', 'home/display/document/', 'home/runtime/host/');

describe('content tests: in a real browser', { skip: chromePath ? false : 'set PA_CHROME to the path of a Chrome or Chromium program to run this test', timeout: 600_000 }, () => {
  /** Runs the browser tests. The fake home makes each new artifact public when `open` is true. */
  const browse = async (faults, open = true) => run({
    faults, only: BROWSER_TESTS, observe: false, chrome: chromePath,
    afterStart: home => {
      if (!open) return;
      const set = home.artifacts.set.bind(home.artifacts);
      home.artifacts.set = (id, artifact) => set(id, Object.assign(artifact, { open: true }));
    },
  });

  test('a home that obeys the specification: no test fails', async () => {
    const results = await browse([]);
    assert.deepEqual([...results.values()].filter(result => result.status === 'fail').map(explain), []);
    const open = [...results.values()].filter(result => result.status !== 'pass').map(explain);
    console.log(`browser tests: ${results.size - open.length} of ${results.size} pass\n${open.join('\n')}`);
    assert.ok(open.length <= 3, open.join('\n'));
  });

  test('a home with faults in the frame: the tests of those rules fail', async () => {
    // The directive `sandbox` of the file also stops a download, so the two must permit it.
    const results = await browse(['looser-policy', 'no-frame-src', 'frame-may-download', 'looser-sandbox', 'serves-tools', 'gives-model', 'no-nosniff', 'answers-other-windows', 'gives-unknown-capability', 'answers-all-windows', 'hides-custom-kinds', 'made-document-without-policy']);
    for (const name of ['home/display/frame/policy', 'home/display/frame/frame-src', 'home/display/frame/sandbox', 'home/display/frame/file-headers', 'home/display/content/download', 'home/runtime/host/tools-call', 'home/runtime/host/initialize', 'home/runtime/host/only-declared-capabilities', 'home/runtime/host/unknown-capability', 'home/runtime/host/other-window', 'home/runtime/host/response-only-to-frame', 'home/display/document/headers', 'home/display/document/custom-kind-with-base']) {
      assert.equal(results.get(name).status, 'fail', explain(results.get(name)));
    }
  });

  test('an artifact that is not public: each test is untestable, and the reason tells what to do', async () => {
    const results = await browse([], false);
    for (const result of results.values()) {
      assert.equal(result.status, 'untestable', explain(result));
      assert.match(result.reason, result.name.startsWith('home/display/document/') ? /a person who did not sign in cannot open it/ : /--artifact <id>/);
    }
  });
});

test('one person two times: the run has no second person', async () => {
  const home = await startHome([], {});
  try {
    const open = (tokenB, more = {}) => createSession({ origin: home.origin, token: 'token-a-0123456789', tokenB, comparePersons: true, signIn: 'none', ...more });
    for (const tokenB of ['token-a-0123456789', 'token-a-second-0123']) {
      const ctx = await open(tokenB);
      assert.equal(ctx.hasUser('b'), false, tokenB);
      assert.match(ctx.checkNeed('second-user'), /the same person/);
      assert.match(ctx.setup.notes.join(' '), /the same person/);
      assert.ok(ctx.secrets().includes(tokenB));
    }
    const two = await open('token-b-0123456789');
    assert.equal(two.hasUser('b'), true);
    assert.equal(two.setup.notes.some(note => /same person/.test(note)), false);
    const shared = await open('token-b-0123456789', { artifact: await sharedPage(home) });
    assert.equal(shared.hasUser('b'), true, 'two persons can open one artifact');
  } finally {
    await home.close();
  }
});

test('with no answer about the role of user b, a `shared` write that the home accepts is untestable', async () => {
  const name = 'home/runtime/storage/public-is-no-role';
  const results = await run({ faults: ['public-may-write'], artifact: sharedPage, only: [name] });
  assert.equal(results.get(name).status, 'untestable');
  assert.match(results.get(name).reason, /--user-b-role none/);
});
