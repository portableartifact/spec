// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// A small home in memory, for the self tests of tests/home/{read,edit,upload,create-list,errors,render}.mjs. It was
// written from the specification brief, and it does only what those tests look at. It is not an example of a home: it has no
// real sign-in, its renderer gives prepared answers, and its errors can tell a stranger that an artifact is there.
//
// `bugs` is a Set of names. Each name makes the home do one thing wrong. A test of the suite must fail for a minimum
// of one of them; selftest/operations-tests.test.mjs has the list.

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';

import { isValidUtf8, mediaTypeOf, pathProblem, readBundle, writeBundle } from '../../lib/bundle.mjs';
import { ALL_KINDS, FIXTURE_TEXT, docx, pdf, png, pptx, validityProblems, xlsx } from '../../lib/fixtures.mjs';
import { toolNames, toolSchema, validateToolInput } from '../../lib/schemas.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const CAPABILITY = /^(?:[a-z][a-z0-9-]*|[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z][a-z0-9-]*|x-[a-z0-9.-]+)$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const READ_ONLY = new Set(['artifact_describe', 'artifact_read', 'artifact_history', 'artifact_export', 'artifact_list', 'artifact_render']);
const MARKDOWN = 'text/markdown';
const EXTENSION = 'org.portableartifact/artifact';

class Refusal extends Error {
  constructor(code, message, more = {}) {
    super(message);
    this.body = { error: { code, message, ...more } };
  }
}
const refuse = (code, message, more) => { throw new Refusal(code, message, more); };

export async function startFakeHome({ bugs = [], tools, kinds = ALL_KINDS, limits = {}, linkSeconds = 600, officeRenders = false, outputSchema = true, fetchHosts = ['files.invalid'] } = {}) {
  const active = new Set(bugs);
  const bug = name => active.has(name);
  const limit = { max_files: 60, max_file_bytes: 40_000, max_artifact_bytes: 200_000, max_inline_bytes: 20_000, ...limits };
  const names = tools ?? (await toolNames()).filter(name => !name.includes('storage'));
  const schemas = {};
  for (const name of names) schemas[name] = { input: await toolSchema(name, 'input'), output: await toolSchema(name, 'output') };
  const artifacts = new Map();
  const uploads = new Map();
  const links = new Map();
  const invalidAccepted = []; // calls that this home accepted and that the published input schema does not permit
  let filesOrigin = '';
  let origin = '';
  let count = 0;

  // ---- text ----
  const lengthOf = text => (bug('count-utf16') ? text.length : [...text].length);
  const goodText = (text, max = 200) => typeof text === 'string' && (bug('only-white-space') ? text !== '' : text.trim() !== '') && lengthOf(text) <= max && !FORBIDDEN.test(text);
  /** The form of one change, as the published schema has it. */
  const goodForm = change => {
    if (!isObject(change)) return false;
    const texts = (...fields) => fields.every(field => typeof change[field] === 'string');
    const write = (texts('content') && change.upload === undefined && [undefined, 'utf8', 'base64'].includes(change.encoding)) || (texts('upload') && change.content === undefined);
    switch (change.op) {
      case 'write': return texts('path') && write;
      case 'replace': return texts('path', 'old_text', 'new_text') && (change.old_text !== '' || bug('replace-empty'));
      case 'delete': return texts('path');
      case 'move': return texts('path', 'to');
      case 'fetch': return texts('path', 'url');
      case 'restore': return texts('version');
      default: return false;
    }
  };
  const formProblem = changes => {
    if (!changes.every(change => goodForm(change) || (bug('unknown-op-unsupported') && isObject(change) && typeof change.op === 'string'))) refuse('invalid_request', 'A change does not have the correct format.');
    if (changes.length !== 1 && changes.some(change => change.op === 'restore') && !bug('restore-with-others')) refuse('invalid_request', 'A restore is the only change.');
  };
  const typeOf = (path, bytes) => {
    if (bug('type-from-last-dot')) return mediaTypeOf(`x.${path.split('.').pop()}`, bytes);
    if (bug('type-case') && path !== path.toLowerCase()) return 'application/octet-stream';
    const type = mediaTypeOf(path, bytes);
    if (bug('type-always-octet') && type === 'text/plain') return 'application/octet-stream';
    if (bug('type-ipynb') && path.endsWith('.ipynb')) return 'application/json';
    return type;
  };

  // ---- links ----
  const expires = () => new Date(Date.now() + linkSeconds * 1000).toISOString();
  function linkFor(bytes, type) {
    const token = randomBytes(16).toString('hex');
    links.set(token, { bytes: bug('one-link') && links.size > 0 ? [...links.values()][0].bytes : bytes, type, end: Date.now() + linkSeconds * 1000 });
    return { url: `${bug('link-at-application') ? origin : filesOrigin}/d/${token}`, expires: bug('expires-format') ? String(Date.now()) : bug('expires-past') ? '2020-01-01T00:00:00Z' : expires() };
  }

  // ---- descriptors ----
  const current = artifact => artifact.versions.at(-1);
  const roleOf = (artifact, user) => artifact.roles.get(user) ?? (artifact.public ? 'viewer' : null);
  const rendersOf = version => {
    if (!names.includes('artifact_render')) return bug('renders-with-no-tool') ? [MARKDOWN] : undefined;
    const list = [MARKDOWN, 'image/png', 'application/pdf'];
    // A home that renders only the Office formats, for which text/markdown is mandatory.
    if (officeRenders) return /\.(docx|xlsx|pptx)$/.test(version.entry) ? [MARKDOWN] : undefined;
    return bug('no-markdown-for-office') && /\.(docx|xlsx|pptx|pdf)$/.test(version.entry) ? ['image/png'] : list;
  };
  // The identifier of a person on one artifact: access.user_id.
  const userId = (artifact, user) => {
    if (user === null) return bug('user-id-without-sign-in') ? 'u_nobody' : undefined;
    if (bug('user-id-email')) return `${user}-${artifact.number}@home.example`;
    if (bug('user-id-changes')) return `u_${randomBytes(6).toString('hex')}`;
    return `u_${sha(`${bug('user-id-same') ? '' : artifact.id} ${bug('user-id-of-artifact') ? '' : user}`).slice(0, 12)}`;
  };
  function descriptor(artifact, version, user) {
    const now = current(artifact);
    const from = bug('not-versioned') ? now : version;
    const out = {
      spec: bug('spec') ? '0.1' : '0.2',
      id: artifact.id,
      title: from.title,
      kind: artifact.kind,
      ...(artifact.base ? { base: artifact.base } : {}),
      version: version.version,
      updated: bug('updated') ? new Date(Date.parse(version.created) + 5000).toISOString() : version.created,
      home: { name: 'Fake Home', mcp: bug('home-mcp') ? 'https://other.example/mcp' : `${origin}/mcp` },
      entry: from.entry,
      files: [...(bug('old-files') ? now : version).files].map(([path, bytes]) => ({ path, type: typeOf(path, bytes), size: bug('size') ? bytes.length + 1 : bytes.length, sha256: sha(bytes) })),
      ...([...version.files.keys()].some(path => path === 'CONTEXT.md' || (bug('context-in-folder') && path.endsWith('/CONTEXT.md'))) ? { context: 'CONTEXT.md' } : {}),
      ...(from.capabilities.length > 0 ? { capabilities: from.capabilities } : {}),
      ...(rendersOf(version) ? { renders: rendersOf(version) } : {}),
      access: { role: bug('creator-is-editor') ? 'editor' : roleOf(artifact, user), ...(userId(artifact, user) === undefined ? {} : { user_id: userId(artifact, user) }), export: artifact.noExport ? roleOf(artifact, user) !== 'viewer' : true, ...(artifact.editFiles === false ? { edit_files: false } : {}) },
    };
    if (bug('no-access')) delete out.access;
    return out;
  }

  // ---- finding ----
  function find(args, user) {
    if (args.id === undefined) return refuse('invalid_request', 'The call has no id.');
    let artifact = artifacts.get(args.id);
    if (!artifact && bug('loose-id') && typeof args.id === 'string') artifact = [...artifacts.values()].find(item => args.id.includes(item.id.split('/').pop()));
    if (!artifact || (roleOf(artifact, user) === null && !bug('tell-forbidden'))) return refuse('not_found', 'There is no such artifact, or you cannot see it.');
    if (roleOf(artifact, user) === null) return refuse('forbidden', 'You cannot see this artifact.');
    return artifact;
  }
  function versionOf(artifact, id) {
    if (id === undefined) return current(artifact);
    return artifact.versions.find(item => item.version === id) ?? (bug('unknown-version-is-current') ? current(artifact) : refuse('not_found', 'There is no such version.'));
  }

  // ---- changes ----
  function decode(change, index) {
    const at = { change_index: index };
    if (typeof change.content === 'string' && change.upload === undefined) {
      if (change.encoding !== undefined && change.encoding !== 'utf8' && change.encoding !== 'base64') refuse('invalid_edit', 'The encoding is not known.', at);
      let bytes;
      if (change.encoding === 'base64' || (bug('guess-base64') && BASE64.test(change.content) && change.content !== '')) {
        if (!BASE64.test(change.content) && !bug('lenient-base64')) refuse('invalid_edit', 'The content is not base64.', at);
        bytes = Buffer.from(change.content, 'base64');
      } else bytes = Buffer.from(change.content, 'utf8');
      const size = bug('limit-encoded') ? change.content.length : bytes.length;
      if (size > limit.max_inline_bytes && !bug('no-inline-limit')) refuse('too_large', 'The content is larger than max_inline_bytes.', at);
      return bytes;
    }
    if (typeof change.upload === 'string' && change.content === undefined) return { upload: change.upload };
    return refuse('invalid_edit', 'A write has content or upload.', at);
  }
  function takeUpload(id, user, code, at, artifact = null) {
    const found = uploads.get(id);
    if (found?.user !== undefined && found.user !== user && bug('upload-tells-user')) refuse(code, 'This upload is from a different user.', at);
    if (found?.artifact !== undefined && found.artifact !== artifact?.id && !bug('upload-any-artifact')) refuse(code, 'The home does not accept this upload.', at);
    if (!found || (found.user !== user && !bug('upload-any-user')) || (found.used && !bug('upload-again')) || Date.now() > found.end) refuse(code, 'The home does not accept this upload.', at);
    if (!found.bytes || ((found.bytes.length !== found.size || sha(found.bytes) !== found.sha256) && !bug('upload-no-check'))) refuse(code, 'The bytes do not agree with the upload.', at);
    return found;
  }
  const normalize = (path, bytes) => {
    if (bug('normalize-unstable') && isValidUtf8(bytes)) return Buffer.concat([bytes, Buffer.from('\n')]);
    if (bug('mangle-binary') && !isValidUtf8(bytes)) return Buffer.from(bytes.toString('utf8'));
    return bytes;
  };
  const checkPath = (path, at) => {
    const why = bug('loose-paths') ? null : pathProblem(bug('path-length-in-characters') ? String(path).slice(0, 40) : path);
    if (typeof path !== 'string' || why) refuse('invalid_edit', `The path is not valid: ${why}`, at);
  };

  function applyChanges(artifact, changes, user, entryOfEdit) {
    const base = artifact ? current(artifact) : { files: new Map(), entry: null };
    let files = new Map(base.files);
    let { entry } = base;
    let restoredFrom;
    const taken = [];
    changes.forEach((change, index) => {
      const at = bug('wrong-index') ? { change_index: index + 1 } : { change_index: index };
      if (!isObject(change)) refuse('invalid_edit', 'A change is an object.', at);
      const { op } = change;
      if (op === 'restore') {
        const source = artifact.versions.find(item => item.version === change.version);
        if (!source) refuse('not_found', 'There is no such version.');
        files = new Map(source.files);
        if (bug('restore-keeps-new-files')) for (const [path, bytes] of base.files) if (!files.has(path)) files.set(path, bytes);
        if (!bug('restore-keeps-entry')) entry = source.entry;
        restoredFrom = source;
        return;
      }
      if (!['write', 'replace', 'delete', 'move', 'fetch'].includes(op)) refuse(bug('unknown-op-unsupported') ? 'unsupported' : 'invalid_edit', 'The op is not known.', at);
      const { path } = change;
      checkPath(path, at);
      const old = bug('changes-not-in-sequence') ? base.files.get(path) : files.get(path);
      if (op === 'write') {
        const got = decode(change, at.change_index);
        let bytes = got;
        if (got.upload !== undefined) {
          const found = takeUpload(got.upload, user, 'invalid_edit', at, artifact);
          if (taken.includes(found) && !bug('upload-again')) refuse('invalid_edit', 'An upload works one time.', at);
          taken.push(found);
          bytes = found.bytes;
        }
        if (bytes.length > limit.max_file_bytes) refuse('too_large', 'The file is larger than max_file_bytes.', at);
        const place = bug('flatten-folders') ? path.split('/').pop() : bug('normalize-paths') ? path.normalize('NFC') : path;
        files.set(place, normalize(path, bug('write-appends') && old ? Buffer.concat([old, bytes]) : bytes));
      } else if (op === 'fetch') {
        refuse('invalid_edit', bug('fetch-tells') ? `The answer for ${new URL(change.url).pathname} has an incorrect hash.` : 'The home could not get the file.', at); // no file comes from files.invalid
      } else if (op === 'replace') {
        if (typeof change.old_text !== 'string' || typeof change.new_text !== 'string') refuse('invalid_edit', 'A replace has old_text and new_text.', at);
        if (!old) refuse('invalid_edit', 'The file is not there.', at);
        if (!isValidUtf8(old) && !bug('replace-binary')) refuse('invalid_edit', 'The file is not text.', at);
        let text = old.toString('utf8');
        let { old_text: oldText } = change;
        if (bug('replace-ignores-case')) { text = text.toLowerCase(); oldText = oldText.toLowerCase(); }
        if (bug('replace-strips-mark')) text = text.replace(/^\ufeff/, '');
        if (oldText === '' && !bug('replace-empty')) refuse('invalid_edit', 'old_text is empty.', at);
        let positions = 0;
        if (bug('replace-count-apart')) positions = text.split(oldText).length - 1;
        else for (let i = text.indexOf(oldText); i !== -1 && positions < 3; i = text.indexOf(oldText, i + 1)) { positions += 1; if (oldText === '') break; }
        if (positions === 0) refuse('invalid_edit', 'old_text is not in the file.', at);
        if (positions > 1 && !bug('replace-first')) refuse('invalid_edit', 'old_text is in the file more than one time.', at);
        const next = bug('replace-pattern') ? text.replace(oldText, change.new_text) : text.replace(oldText, () => (bug('replace-appends') ? oldText + change.new_text : change.new_text));
        const bytes = Buffer.from(next, 'utf8');
        if (bytes.length > limit.max_file_bytes && !bug('replace-no-limit')) refuse('too_large', 'The file is larger than max_file_bytes.', at);
        files.set(path, bytes);
      } else if (op === 'delete') {
        if (!files.has(path) && !bug('delete-nothing')) refuse('invalid_edit', 'The file is not there.', at);
        if (path === base.entry && !bug('delete-entry') && (entryOfEdit === undefined || entryOfEdit === base.entry || bug('never-delete-entry'))) refuse('invalid_edit', 'The entry file cannot be removed.', at);
        if (!bug('delete-no-effect')) files.delete(path);
      } else {
        if (!(bug('move-loose-path') && /[\\\0]/.test(change.to))) checkPath(change.to, at);
        if (!files.has(path)) refuse('invalid_edit', 'The file is not there.', at);
        if (files.has(change.to) && !(change.to === path && bug('move-same')) && !bug('move-over')) refuse('invalid_edit', 'A file is at the new path.', at);
        if (path === base.entry && !bug('move-entry') && (entryOfEdit === undefined || entryOfEdit === base.entry || bug('never-move-entry'))) refuse('invalid_edit', 'The entry file cannot be moved.', at);
        if (typeOf(path, files.get(path)) !== typeOf(change.to, files.get(path)) && !bug('move-type')) refuse('invalid_edit', 'The media type changes.', at);
        const bytes = files.get(path);
        if (!bug('move-copies')) files.delete(path);
        files.set(change.to, bytes);
      }
    });
    return { files, entry, restoredFrom, taken };
  }

  function checkFinal({ files, entry, kind, base, creating = false }) {
    if (files.size > limit.max_files && !bug('no-file-limit') && !(bug('create-no-limit') && creating)) refuse('too_large', 'The artifact has more files than max_files.');
    if ([...files.values()].reduce((sum, bytes) => sum + bytes.length, 0) > limit.max_artifact_bytes && !bug('no-artifact-limit') && !(bug('create-no-limit') && creating)) refuse('too_large', 'The artifact is larger than max_artifact_bytes.');
    const paths = [...files.keys()];
    const lower = path => (bug('ascii-case') ? path.replace(/[A-Z]/g, letter => letter.toLowerCase()) : path.toLowerCase());
    if (new Set(paths.map(lower)).size !== paths.length && !bug('case-collision')) refuse('invalid_edit', 'Two paths are different only by case.');
    if (paths.some(path => paths.some(other => other.startsWith(`${path}/`))) && !bug('file-and-folder')) refuse('invalid_edit', 'A path is a file and a folder.');
    const problem = validityProblems({ kind, base, entry, files: paths.map(path => ({ path, bytes: files.get(path) })) }, { kinds })[0];
    if (problem && !bug('no-validity')) refuse('invalid_edit', problem.message, bug('no-rule') ? {} : { rule: problem.rule });
  }

  const changedOf = (before, after) => {
    const out = [];
    for (const [path, bytes] of after) if (!before.has(path) || !before.get(path).equals(bytes)) out.push(path);
    for (const path of before.keys()) if (!after.has(path) && !bug('changed-no-removed')) out.push(path);
    return out;
  };

  function addVersion(artifact, next, { user, message, agent, touched }) {
    const before = artifact.versions.at(-1);
    count += 1;
    const id = bug('version-identifier') ? `-v ${count}` : `v${artifact.versions.length + 1}`;
    const seen = before?.files ?? new Map();
    const same = before && JSON.stringify(before.capabilities) === JSON.stringify(next.capabilities);
    const record = {
      version: id,
      parent: before?.version ?? null,
      created: bug('time-backwards') ? new Date(Date.parse('2026-12-01T00:00:00Z') - count * 1000).toISOString() : bug('time-format') ? '2026-12-01 10:00' : new Date().toISOString(),
      author: {
        name: user === 'a' ? 'Asha R.' : 'Ben K.',
        ...(agent ? { agent: { provider: agent.provider, client: agent.client, ...(agent.model ? { model: agent.model } : {}), verified: bug('trust-verified') ? agent.verified === true : bug('agent-verified-absent') ? undefined : false } } : {}),
        ...(bug('agent-invented') && !agent ? { agent: { provider: 'home.example', client: 'x', verified: false } } : {}),
      },
      message: bug('message-lost') ? 'Changed' : message,
      changed: bug('changed-as-sent') && touched ? touched : changedOf(seen, next.files),
      ...(!before || before.title !== next.title || bug('record-all-fields') ? { title: next.title } : {}),
      ...(!before || before.entry !== next.entry || bug('record-all-fields') ? { entry: next.entry } : {}),
      ...((before ? !same : next.capabilities.length > 0) ? { capabilities: next.capabilities } : {}),
      ...(next.restoredFrom && !bug('no-restored-from') ? { restored_from: next.restoredFrom.version } : {}),
    };
    if (bug('first-record-empty') && !before) { delete record.title; delete record.entry; }
    artifact.versions.push({ ...next, record, version: record.version, created: record.created });
  }

  const unsupportedFetch = changes => (Array.isArray(changes) ? changes : []).some(change => {
    if (!isObject(change) || typeof change.url !== 'string' || (change.op !== undefined && change.op !== 'fetch')) return false;
    const url = URL.canParse(change.url) ? new URL(change.url) : null;
    const host = url?.hostname ?? '';
    if (url !== null && !bug('fetch-any-port') && (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '')) return true;
    return !(bug('fetch-host-loose') ? fetchHosts.some(item => change.url.includes(item)) : fetchHosts.includes(host));
  });
  const goodAgent = agent => agent === undefined || (isObject(agent) && goodText(agent.provider, 100) && goodText(agent.client, 100) && (agent.model === undefined || goodText(agent.model, 100)));
  const goodCapabilities = list => Array.isArray(list) && list.every(item => typeof item === 'string' && CAPABILITY.test(item)) && new Set(list).size === list.length;
  const known = list => (bug('reject-unknown-capability') && list?.some(name => !['model', 'storage'].includes(name)) ? refuse('invalid_request', 'A capability is not known.') : list);

  // ---- the tools ----
  const operations = {
    artifact_describe: (args, user) => {
      const artifact = find(args, user);
      return descriptor(artifact, versionOf(artifact, args.version), user);
    },

    artifact_read: (args, user) => {
      const artifact = find(args, user);
      if (args.paths !== undefined && !Array.isArray(args.paths)) refuse('invalid_request', '"paths" is a list.');
      if (args.max_inline_bytes !== undefined && !(Number.isInteger(args.max_inline_bytes) && args.max_inline_bytes >= 0)) refuse('invalid_request', '"max_inline_bytes" is a number.');
      const version = versionOf(artifact, args.version);
      const files = (bug('read-current') ? current(artifact) : version).files;
      let paths = args.paths === undefined || (bug('empty-paths-is-all') && args.paths.length === 0) || bug('paths-ignored') ? [...files.keys()] : args.paths;
      if (!bug('read-two-times')) paths = [...new Set(paths)];
      if (bug('read-skips') && args.paths === undefined) paths = paths.slice(1);
      const contents = [];
      for (const path of paths) {
        const bytes = files.get(path);
        if (bytes === undefined) {
          if (bug('unknown-path-skipped')) continue;
          refuse('not_found', 'The version does not have this path.');
        }
        const text = bug('text-by-type') ? typeOf(path, bytes).startsWith('text/') : isValidUtf8(bytes);
        const size = bug('inline-in-characters') ? bytes.toString('utf8').length : bytes.length;
        if (text && size <= (args.max_inline_bytes ?? 10_000)) contents.push({ path, text: bug('read-trims') ? bytes.toString('utf8').trim() : bytes.toString('utf8') });
        else contents.push({ path, ...linkFor(bytes, typeOf(path, bytes)) });
      }
      const out = { ...descriptor(artifact, version, user), contents };
      if (bug('read-without-descriptor')) return { version: version.version, contents };
      return out;
    },

    artifact_history: (args, user) => {
      const artifact = find(args, user);
      if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit >= 1)) refuse('invalid_request', '"limit" is a number from 1.');
      let list = artifact.versions.map(version => version.record).reverse();
      if (args.before !== undefined) {
        const at = list.findIndex(record => record.version === args.before);
        if (at === -1 && !bug('unknown-before-ignored')) refuse('not_found', 'There is no such version.');
        list = list.slice(bug('before-included') ? at : at + 1);
      }
      if (bug('read-makes-version')) addVersion(artifact, { ...current(artifact), restoredFrom: undefined }, { user, message: 'Read' });
      const size = bug('limit-ignored') ? list.length : Math.min(args.limit ?? 20, 20);
      const versions = list.slice(0, size);
      const more = list.length > size;
      if (bug('oldest-first')) versions.reverse();
      return { versions, ...(more && !bug('no-next') ? { next: versions.at(-1).version } : {}), ...(bug('next-always') && !more ? { next: versions.at(-1)?.version ?? 'v1' } : {}) };
    },

    artifact_export: (args, user) => {
      const artifact = find(args, user);
      if (artifact.noExport && roleOf(artifact, user) === 'viewer' && !bug('export-for-all')) refuse('forbidden', 'You cannot export this artifact.');
      if (args.versions !== undefined && !['current', 'all'].includes(args.versions)) refuse('invalid_request', '"versions" is "current" or "all".');
      const now = current(artifact);
      const { access: _access, renders: _renders, ...manifest } = descriptor(artifact, now, user);
      const files = version => [...version.files].map(([path, bytes]) => ({ path, bytes }));
      const all = args.versions === 'all' || bug('export-always-all');
      const bytes = Buffer.from(writeBundle({
        manifest: manifest,
        history: { spec: '0.2', id: artifact.id, versions: artifact.versions.map(version => version.record) },
        files: files(now),
        versions: all ? Object.fromEntries(artifact.versions.slice(0, -1).map(version => [version.version, files(version)])) : {},
      }));
      return { ...linkFor(bytes, 'application/zip'), size: bytes.length, sha256: sha(bytes) };
    },

    artifact_edit: async (args, user) => {
      if (bug('order:arguments-first') && !goodText(args.message)) refuse('invalid_request', 'The message is not correct.');
      const artifact = find(args, user);
      const viewer = roleOf(artifact, user) === 'viewer';
      const steps = {
        forbidden: () => { if (viewer && !bug('viewer-edits')) refuse('forbidden', 'You cannot edit this artifact.'); },
        unsupported: () => {
          if (unsupportedFetch(args.changes)) refuse('unsupported', 'The home does not get files from that host.');
          if (args.changes !== undefined && artifact.editFiles === false && !bug('edit-files-ignored')) refuse('unsupported', 'This artifact does not accept file changes.');
        },
        arguments: () => {
          const four = ['changes', 'title', 'entry', 'capabilities'].filter(name => args[name] !== undefined);
          if (!goodText(args.message)) refuse('invalid_request', 'The message is not correct.');
          if (typeof args.base_version !== 'string') refuse('invalid_request', 'There is no base_version.');
          if (four.length === 0) refuse('invalid_request', 'The edit has nothing to do.');
          if (args.changes !== undefined && (!Array.isArray(args.changes) || args.changes.length === 0)) refuse('invalid_request', '"changes" is a list with a minimum of one change.');
          if (args.changes !== undefined) formProblem(args.changes);
          if (args.entry !== undefined && args.changes?.[0]?.op === 'restore' && !bug('restore-with-entry')) refuse('invalid_request', 'A restore sets the entry.');
          if (args.title !== undefined && !goodText(args.title)) refuse('invalid_request', 'The title is not correct.');
          if (args.entry !== undefined && pathProblem(args.entry)) refuse('invalid_request', 'The entry is not a valid path.');
          if (args.capabilities !== undefined && !goodCapabilities(args.capabilities)) refuse('invalid_request', 'The capabilities are not correct.');
          if (!goodAgent(args.agent)) refuse('invalid_request', 'The agent is not correct.');
          known(args.capabilities);
        },
        conflict: () => {
          const stale = args.base_version !== current(artifact).version;
          if (!stale || bug('last-writer-wins')) return;
          if (bug('unknown-base-not-found') && !artifact.versions.some(version => version.version === args.base_version)) refuse('not_found', 'There is no such version.');
          refuse('conflict', 'The artifact changed.', { current_version: bug('conflict-own-base') ? artifact.versions[0].version : current(artifact).version });
        },
      };
      const order = bug('order:conflict-first') ? ['forbidden', 'conflict', 'unsupported', 'arguments']
        : bug('order:arguments-before-unsupported') ? ['forbidden', 'arguments', 'unsupported', 'conflict']
          : bug('order:conflict-last') ? ['forbidden', 'unsupported', 'arguments']
            : bug('order:forbidden-last') ? ['unsupported', 'arguments', 'conflict', 'forbidden'] : ['forbidden', 'unsupported', 'arguments', 'conflict'];
      for (const step of order) steps[step]();
      if (bug('race')) await new Promise(resolve => setTimeout(resolve, 20));
      const before = current(artifact);
      if (bug('order:validity-first') && args.entry !== undefined && !before.files.has(args.entry)) refuse('invalid_edit', 'The entry is not there.', { rule: 'K-ENTRY-1' });
      if (bug('validity-each-change')) {
        for (let size = 1; size <= (args.changes ?? []).length; size += 1) checkFinal({ ...applyChanges(artifact, args.changes.slice(0, size), user, args.entry), kind: artifact.kind, base: artifact.base });
      }
      let result;
      if (bug('partial')) {
        // The wrong home stores the changes before the one that fails.
        const good = [];
        try {
          for (const change of args.changes ?? []) { applyChanges(artifact, [...good, change], user, args.entry); good.push(change); }
        } catch (error) {
          if (good.length > 0) addVersion(artifact, { ...before, ...applyChanges(artifact, good, user, args.entry) }, { user, message: args.message });
          throw error;
        }
      }
      result = applyChanges(artifact, args.changes ?? [], user, args.entry);
      if (bug('order:conflict-last')) steps.conflict();
      const next = {
        files: result.files,
        entry: args.entry !== undefined && !bug('entry-ignored') ? args.entry : result.entry,
        title: args.title !== undefined && !bug('title-ignored') ? args.title : bug('restore-title') && result.restoredFrom ? result.restoredFrom.title : before.title,
        capabilities: args.capabilities !== undefined ? (bug('capabilities-added') ? [...new Set([...before.capabilities, ...args.capabilities])] : args.capabilities) : before.capabilities,
        restoredFrom: result.restoredFrom,
      };
      if (bug('restore-ignores-title') && result.restoredFrom) next.title = before.title;
      checkFinal({ ...next, kind: artifact.kind, base: artifact.base });
      const nothing = changedOf(before.files, next.files).length === 0 && next.entry === before.entry && next.title === before.title && JSON.stringify(next.capabilities) === JSON.stringify(before.capabilities);
      if (nothing && !bug('empty-version')) refuse('invalid_edit', 'The edit changes nothing.', bug('no-effect-index') ? { change_index: 0 } : {});
      for (const item of result.taken) item.used = true;
      const touched = (args.changes ?? []).flatMap(change => [change.path, ...(change.to && !bug('move-one-path') ? [change.to] : [])]);
      if (bug('mutate-old')) before.files = next.files;
      addVersion(artifact, next, { user, message: args.message, agent: args.agent, touched });
      if (bug('move-one-path')) current(artifact).record.changed = touched;
      const out = descriptor(artifact, bug('result-old-version') ? before : current(artifact), user);
      return bug('warnings-wrong') ? { ...out, warnings: [{ message: 'no code' }] } : out;
    },

    artifact_create: (args, user) => {
      const viaBase = typeof args.kind === 'string' && args.kind.includes('/') && Array.isArray(kinds[args.base]);
      const accepting = Array.isArray(kinds[args.kind]) ? args.kind : viaBase ? args.base : null;
      const steps = [
        () => {
          if (args.kind !== undefined && accepting === null) refuse('unsupported', 'The home does not list this kind.');
          if (unsupportedFetch(args.files)) refuse('unsupported', 'The home does not get files from that host.');
          const path = args.entry ?? 'index.html';
          const file = Array.isArray(args.files) ? args.files.find(item => item?.path === path) : undefined;
          if (accepting && accepting !== 'code' && file && typeof file.content === 'string' && !kinds[accepting].includes(mediaTypeOf(path, Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8')))) refuse(bug('create-format-rule') ? 'invalid_edit' : 'unsupported', 'The home does not list this format.');
        },
        () => {
          if (typeof args.kind !== 'string' || !Array.isArray(args.files) || args.files.length === 0 || (args.message !== undefined && !goodText(args.message)) || !goodAgent(args.agent) || !goodText(args.title)) refuse('invalid_request', 'An argument is not correct.');
          if (args.capabilities !== undefined && !goodCapabilities(args.capabilities)) refuse('invalid_request', 'The capabilities are not correct.');
          if (args.entry !== undefined && pathProblem(args.entry)) refuse('invalid_request', 'The entry is not a valid path.');
          if (args.entry === undefined && !['page', 'slides'].includes(args.base ?? args.kind) && !bug('entry-never-necessary')) refuse('invalid_request', 'This kind has no default entry.');
          formProblem(args.files.map(file => (isObject(file) && file.op === undefined ? { ...file, op: file.url === undefined ? 'write' : 'fetch' } : file)));
          if (new Set(args.files.map(file => file.path)).size !== args.files.length && !bug('same-path-twice')) refuse('invalid_request', 'Two items of "files" have the same path.');
          if (args.base !== undefined && !args.kind.includes('/')) refuse('invalid_request', '"base" is for a custom kind only.');
          known(args.capabilities);
        },
      ];
      if (bug('order:arguments-before-unsupported')) steps.reverse();
      for (const step of steps) step();
      const entry = args.entry ?? (bug('entry-is-first-file') ? args.files[0].path : 'index.html');
      const { files, taken } = applyChanges(null, args.files.map(file => (isObject(file) && file.op === undefined ? { ...file, op: file.url === undefined ? 'write' : 'fetch' } : file)), user);
      checkFinal({ files, entry, kind: args.kind, base: args.base, creating: true });
      for (const item of taken) item.used = true;
      const artifact = bug('create-again') ? [...artifacts.values()].find(item => current(item).title === args.title) : null;
      if (artifact) return descriptor(artifact, current(artifact), user);
      const made = newArtifact({ user, kind: args.kind, base: args.base });
      addVersion(made, { files, entry, title: bug('create-title') ? `${args.title}!` : args.title, capabilities: bug('capabilities-lost') ? [] : args.capabilities ?? [] }, { user, message: args.message ?? (bug('default-message-empty') ? '' : 'Create the artifact'), agent: args.agent });
      if (bug('create-two-versions')) addVersion(made, { ...current(made) }, { user, message: args.message ?? 'Again' });
      return descriptor(made, current(made), user);
    },

    artifact_import: (args, user) => {
      if (args.bundle_url !== undefined) refuse('unsupported', 'The home does not get a bundle from that address.');
      if (typeof args.bundle_upload !== 'string') refuse('invalid_request', 'Give one of bundle_url and bundle_upload.');
      const found = takeUpload(args.bundle_upload, user, 'invalid_request');
      const bundle = readBundle(found.bytes, { kinds });
      if (!bundle.ok) refuse('invalid_request', 'The bundle is not correct.');
      found.used = true;
      const { manifest } = bundle;
      const made = newArtifact({ user, kind: manifest.kind, base: manifest.base });
      addVersion(made, { files: new Map(bundle.files.map(file => [file.path, Buffer.from(file.bytes)])), entry: manifest.entry, title: manifest.title, capabilities: manifest.capabilities ?? [] }, { user, message: 'Import' });
      return { ...descriptor(made, current(made), user), origin: { id: manifest.id, version: manifest.version } };
    },

    artifact_list: (args, user) => {
      if (args.query !== undefined && typeof args.query !== 'string') refuse('invalid_request', '"query" is text.');
      let list = [...artifacts.values()].filter(artifact => roleOf(artifact, user) !== null || bug('list-all'));
      const query = args.query;
      if (query !== undefined && !bug('query-ignored')) {
        const pattern = new RegExp(query.split('').map(letter => (bug('query-pattern') && letter === '%' ? '.*' : bug('query-pattern') && letter === '_' ? '.' : letter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join(''), bug('query-case') ? '' : 'i');
        list = list.filter(artifact => pattern.test((bug('list-first-title') ? artifact.versions[0] : current(artifact)).title));
      }
      list.sort((one, two) => (bug('list-by-creation') ? two.number - one.number : Date.parse(current(two).created) - Date.parse(current(one).created) || two.number - one.number));
      const at = args.cursor === undefined ? 0 : Number(Buffer.from(String(args.cursor), 'base64url').toString());
      const size = bug('list-overlap') ? 2 : 25;
      const items = list.slice(bug('list-overlap') && at > 0 ? at - 1 : at, at + size).map(artifact => {
        const { id, title, kind, updated, access } = descriptor(artifact, current(artifact), user);
        const entry = current(artifact).entry;
        return { id, title, kind, entry_type: bug('list-entry-type') ? 'application/octet-stream' : typeOf(entry, current(artifact).files.get(entry)), updated, access: access ?? { role: 'viewer', export: true } };
      });
      return { items, ...(list.length > at + size ? { next: Buffer.from(String(at + size)).toString('base64url') } : {}) };
    },

    artifact_upload: (args, user) => {
      if (args.id !== undefined) find(args, user);
      if (!(Number.isInteger(args.size) && args.size >= (bug('no-empty-upload') ? 1 : 0)) || typeof args.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(args.sha256)) refuse('invalid_request', 'The size or the hash is not correct.');
      if (args.size > (args.id !== undefined || bug('upload-file-limit') ? limit.max_file_bytes : 4 * limit.max_artifact_bytes) && !bug('upload-no-limit')) refuse('too_large', 'The size is larger than the limit.');
      const same = bug('upload-same') ? [...uploads.values()].find(item => item.sha256 === args.sha256) : null;
      const item = same ?? { id: `up_${randomBytes(8).toString('hex')}`, token: randomBytes(16).toString('hex'), user, artifact: args.id, size: args.size, sha256: args.sha256, end: Date.now() + linkSeconds * 1000, bytes: null, used: false };
      uploads.set(item.id, item);
      return { upload: item.id, url: `${bug('link-at-application') ? origin : filesOrigin}/u/${item.token}`, expires: bug('expires-format') ? 'soon' : expires() };
    },

    artifact_render: (args, user) => {
      const artifact = find(args, user);
      const version = versionOf(artifact, args.version);
      const formats = rendersOf(version);
      if (args.format !== undefined && !formats.includes(args.format) && !bug('render-any-format')) refuse('unsupported', 'The home does not give this format.');
      if (typeof args.format !== 'string' || [args.from, args.count, args.width].some(value => value !== undefined && !(Number.isInteger(value) && value >= 1)) || (args.inline !== undefined && typeof args.inline !== 'boolean')) refuse('invalid_request', 'An argument is not correct.');
      const shown = bug('render-current') ? current(artifact) : version;
      const entry = shown.files.get(shown.entry);
      let parts;
      const hiddenParts = entry.equals(Buffer.from(xlsx({ hidden: [2] }))) || entry.equals(Buffer.from(pptx({ hidden: [2] })));
      if (entry.equals(Buffer.from(docx()))) parts = [FIXTURE_TEXT.docx.slice(bug('office-text') ? 1 : 0).join('\n')];
      else if ([xlsx(), xlsx({ hidden: [2] })].some(bytes => entry.equals(Buffer.from(bytes)))) parts = FIXTURE_TEXT.xlsx.sheets.map(sheet => sheet.rows.flat().join(' | ').replace('=SUM(B2:B3)', bug('office-text') ? '42' : '=SUM(B2:B3)'));
      else if ([pptx(), pptx({ hidden: [2] })].some(bytes => entry.equals(Buffer.from(bytes)))) parts = FIXTURE_TEXT.pptx.map(lines => lines.slice(bug('office-text') ? 1 : 0).join('\n'));
      else if (entry.equals(Buffer.from(pdf()))) parts = [bug('office-text') ? '(no text)' : FIXTURE_TEXT.pdf];
      else if (artifact.kind === 'slides' && shown.entry.endsWith('.html')) parts = [...entry.toString('utf8').matchAll(/<section[^>]*>([\s\S]*?)<\/section>/g)].map(match => (bug('render-no-notes') ? match[1].replace(/<aside[\s\S]*?<\/aside>/g, '') : match[1]));
      else parts = [bug('render-empty-text') ? '' : entry.toString('utf8')];
      if (bug('render-one-part')) parts = [parts.join('\n')];
      const from = (bug('render-from-zero') ? (args.from ?? 1) + 1 : args.from ?? 1) - 1;
      const total = args.format === 'application/pdf' ? 1 : parts.length;
      const numbers = Array.from({ length: total }, (_, index) => index + 1).slice(bug('render-clamps') ? Math.min(from, total - 1) : from, from + (args.count ?? 10));
      const picture = () => {
        const width = bug('render-width-ignored') ? 1280 : args.width ?? 1280;
        const bytes = Buffer.from(png());
        bytes.writeUInt32BE(width, 16);
        bytes.writeUInt32BE(Math.round((width * (bug('render-4-3') ? 3 : 9)) / (bug('render-4-3') ? 4 : 16)), 20);
        return bug('render-not-png') ? Buffer.alloc(40) : bytes;
      };
      if (bug('render-no-item')) numbers.length = 0;
      const images = [];
      const items = numbers.map(part => {
        if (args.format === MARKDOWN) return bug('markdown-as-link') ? { part, ...linkFor(Buffer.from(parts[part - 1]), MARKDOWN) } : { part, text: parts[part - 1], ...(hiddenParts && part === 2 && !bug('hidden-not-told') ? { hidden: true } : {}) };
        if (args.format !== 'image/png') return { part, ...linkFor(Buffer.from(pdf()), args.format) };
        const bytes = picture();
        images.push(bytes);
        return { part, ...linkFor(bytes, 'image/png'), width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
      });
      if (bug('render-makes-version')) addVersion(artifact, { ...current(artifact), restoredFrom: undefined }, { user, message: 'Render' });
      const body = { version: bug('render-version') ? 'v1' : version.version, parts_total: total, items };
      if (args.inline === true && images.length > 0) body.$images = bug('inline-media-type') ? [{ type: 'image', mimeType: 'image/jpeg', data: 'AAAA' }] : images.map(bytes => ({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }));
      return body;
    },
  };

  function newArtifact({ user, kind, base, roles }) {
    const id = `${bug('id-elsewhere') ? 'http://localhost/x/' : `${origin}/a/`}${randomBytes(8).toString('hex')}`;
    const artifact = { id, kind, base, roles: roles ?? new Map([[user, 'owner']]), versions: [], number: artifacts.size };
    artifacts.set(id, artifact);
    return artifact;
  }

  /** Puts an artifact in the home with no tool call. more: { roles: { b: 'viewer' }, noExport, editFiles } */
  function seed({ roles = {}, ...more } = {}) {
    const artifact = newArtifact({ kind: 'document', roles: new Map(Object.entries(roles)) });
    Object.assign(artifact, more);
    addVersion(artifact, { files: new Map([['report.md', Buffer.from('# Seed\n')]]), entry: 'report.md', title: 'Seed', capabilities: [] }, { user: 'a', message: 'Seed' });
    return artifact.id;
  }

  // ---- HTTP ----
  const read = async req => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const json = (res, status, value, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(value));
  };

  async function serveFiles(req, res, path) {
    const token = path.slice(3);
    if (path.startsWith('/d/') && req.method === 'GET') {
      const link = bug('link-prefix') ? [...links].find(([key]) => key.slice(0, 8) === token.slice(0, 8))?.[1] : links.get(token);
      if (!link || (Date.now() > link.end && !bug('link-no-end')) || (bug('link-needs-token') && !req.headers.authorization)) return json(res, 404, {});
      res.writeHead(200, { 'content-type': link.type });
      return res.end(link.bytes);
    }
    if (path.startsWith('/u/') && req.method === 'PUT') {
      const bytes = await read(req);
      const item = [...uploads.values()].find(entry => entry.token === token);
      if (!item || (Date.now() > item.end && !bug('link-no-end')) || (bug('link-needs-token') && !req.headers.authorization)) return json(res, 404, {});
      if (item.used_link && !bug('put-again')) return json(res, 409, {});
      if (bug('no-length-uses-link')) item.used_link = true;
      if (req.headers['content-length'] === undefined && !bug('no-length-permitted')) return json(res, 400, {});
      if (!bug('upload-no-check') && !bug('put-no-check') && bytes.length !== item.size) return json(res, 400, {});
      if (!bug('failure-keeps-link') || sha(bytes) === item.sha256) item.used_link = true;
      if (!bug('upload-no-check') && !bug('put-no-check')) {
        if (sha(bytes) !== item.sha256) return json(res, 422, {});
      }
      item.bytes = bytes;
      res.writeHead(204);
      return res.end();
    }
    return json(res, 404, {});
  }

  async function callTool(name, args, user) {
    if (!Object.hasOwn(operations, name) || !names.includes(name)) {
      return bug('unknown-tool-result') ? { body: { error: { code: 'unsupported', message: 'No such tool.' } }, isError: true } : { rpcError: { code: -32602, message: `Unknown tool: ${name}` } };
    }
    if (bug('strict-arguments') && Object.keys(args).some(key => !Object.hasOwn(schemas[name].input.properties, key))) return { body: { error: { code: 'invalid_request', message: 'An argument is not known.' } }, isError: true };
    let outcome;
    try {
      const body = await operations[name](args, user);
      const check = await validateToolInput(name, args);
      if (!check.valid) invalidAccepted.push({ name, args, problems: check.problems });
      for (const item of active) {
        const [kind, tool, field] = item.split('=');
        if (kind === 'drop' && tool === name) delete body[field];
      }
      outcome = { body, isError: false };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      outcome = { body: structuredClone(error.body), isError: true };
    }
    if (outcome.isError) {
      const { error } = outcome.body;
      for (const item of active) {
        const [kind, from, to] = item.split('=');
        if (kind === 'accept' && error.code === from) {
          const artifact = artifacts.get(args.id);
          const success = artifact && name !== 'artifact_history' ? descriptor(artifact, current(artifact), user) : { versions: [], items: [] };
          return { body: success, isError: false };
        }
        if (kind === 'code' && error.code === from) error.code = to;
      }
      if (bug('no-index')) delete error.change_index;
    }
    return outcome;
  }

  const capabilities = { tools: {}, extensions: { [EXTENSION]: { versions: ['0.2'] } } };
  const toolList = () => names.filter(name => !bug(`no-tool:${name}`)).map(name => ({
    name,
    description: name,
    inputSchema: schemas[name].input,
    ...(outputSchema ? { outputSchema: schemas[name].output } : {}),
    annotations: { readOnlyHint: READ_ONLY.has(name) },
  }));

  async function serveApplication(req, res) {
    const { pathname } = new URL(req.url, origin);
    if (pathname.startsWith('/d/') || pathname.startsWith('/u/')) return serveFiles(req, res, pathname);
    if (pathname === '/.well-known/portable-artifact') return json(res, 200, { spec_versions: ['0.2'], name: 'Fake Home', mcp: `${origin}/mcp`, artifacts: `${origin}/a/`, kinds, limits: limit, fetch_hosts: fetchHosts });
    if (pathname !== '/mcp' || req.method !== 'POST') return json(res, 404, {});
    const message = JSON.parse((await read(req)).toString('utf8'));
    if (message.id === undefined) { res.writeHead(202); return res.end(); }
    const reply = result => json(res, 200, { jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ...result } });
    if (message.method === 'server/discover') return reply({ supportedVersions: ['2026-07-28', '2025-11-25'], capabilities });
    if (message.method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities, serverInfo: { name: 'fake', version: '1' } });
    if (message.method === 'tools/list') return reply({ tools: toolList() });
    const user = { 'Bearer token-of-user-a': 'a', 'Bearer token-of-user-b': 'b' }[req.headers.authorization] ?? null;
    if (user === null && !(message.params.name === 'artifact_describe' && artifacts.get(message.params.arguments?.id)?.public)) return json(res, 401, {}, { 'www-authenticate': 'Bearer' });
    const outcome = await callTool(message.params.name, message.params.arguments ?? {}, user);
    if (outcome.rpcError) return json(res, 200, { jsonrpc: '2.0', id: message.id, error: outcome.rpcError });
    const { $images: images = [], ...body } = outcome.body;
    const text = { type: 'text', text: JSON.stringify(bug('text-different') ? { ok: true } : body) };
    return reply({
      content: bug('no-text') ? [] : [text, ...images],
      ...(bug('no-structured') ? {} : { structuredContent: bug('result-schema') ? { ...body, ...(outcome.isError ? { error: { code: body.error.code } } : Object.fromEntries(Object.keys(body).map(key => [key, 7]))) } : bug('error-field') && !outcome.isError ? { ...body, error: null } : body }),
      ...(outcome.isError ? { isError: true } : {}),
    });
  }

  const serve = handler => createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      if (!res.headersSent) json(res, 500, { error: String(error.stack).slice(0, 500) });
      else res.destroy();
    });
  });
  const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
  const application = serve(serveApplication);
  const files = serve((req, res) => serveFiles(req, res, new URL(req.url, 'http://files').pathname));
  origin = await listen(application);
  filesOrigin = await listen(files);
  return {
    origin,
    bugs: active,
    invalidAccepted,
    seed,
    async close() {
      for (const server of [application, files]) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    },
  };
}
