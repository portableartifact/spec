#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Checks an unpacked Portable Artifact bundle against spec v0.1 ("The bundle").
// No dependencies. Needs Node.js 18 or later.
//
//   node tools/check-bundle.mjs examples/quarterly-report
//
// Exit code 0 means the bundle passed. Any other code means it did not.

import { readFileSync, existsSync, lstatSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = process.argv[2] && resolve(process.argv[2]);
if (!dir) {
  console.error('Usage: node tools/check-bundle.mjs <unpacked-bundle-folder>');
  process.exit(2);
}

const errors = [];
const fail = message => errors.push(message);

// --- A small JSON Schema checker -------------------------------------------
// It supports only the keywords the schemas in this repository use, and it
// stops if a schema uses any other keyword, so nothing goes unchecked.

const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'title', 'description', '$defs', 'format']);
const KEYWORDS = new Set([
  '$ref', 'type', 'const', 'enum', 'pattern', 'minLength', 'maxLength', 'minimum',
  'items', 'minItems', 'required', 'properties',
]);

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function validate(schema, value, where, root) {
  for (const key of Object.keys(schema)) {
    if (!ANNOTATIONS.has(key) && !KEYWORDS.has(key)) {
      throw new Error(`Schema keyword "${key}" at ${where} is not supported by this checker.`);
    }
  }
  if (schema.$ref) {
    const name = schema.$ref.replace('#/$defs/', '');
    if (!root.$defs || !root.$defs[name]) throw new Error(`Unknown $ref ${schema.$ref}`);
    return validate(root.$defs[name], value, where, root);
  }
  const actual = typeOf(value);
  if (schema.type) {
    const allowed = [].concat(schema.type);
    const ok = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
    if (!ok) return fail(`${where}: expected ${allowed.join(' or ')}, found ${actual}`);
  }
  if ('const' in schema && value !== schema.const) fail(`${where}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) fail(`${where}: must be one of ${schema.enum.join(', ')}`);
  if (actual === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail(`${where}: too short`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(`${where}: too long`);
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) fail(`${where}: "${value}" is not in the required form`);
  }
  if ((actual === 'integer' || actual === 'number') && schema.minimum !== undefined && value < schema.minimum) {
    fail(`${where}: must be at least ${schema.minimum}`);
  }
  if (actual === 'array') {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`${where}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) value.forEach((item, i) => validate(schema.items, item, `${where}[${i}]`, root));
  }
  if (actual === 'object') {
    for (const key of schema.required || []) {
      if (!(key in value)) fail(`${where}: missing "${key}"`);
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) validate(sub, value[key], `${where}.${key}`, root);
    }
  }
}

function readJson(path, label) {
  if (!existsSync(path)) { fail(`${label} is missing`); return null; }
  if (!lstatSync(path).isFile()) { fail(`${label} is not a plain file`); return null; }
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { fail(`${label} is not valid JSON: ${e.message}`); return null; }
}

function isTime(text) {
  return typeof text === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(text) && !Number.isNaN(Date.parse(text));
}

// "The artifact", Files: path rules.
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069]/u;
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function pathProblem(path) {
  if (typeof path !== 'string' || path.length === 0) return 'is empty';
  if (Buffer.byteLength(path, 'utf8') > 255) return 'is longer than 255 bytes';
  if (path.startsWith('/')) return 'starts with /';
  if (path.includes('\\') || path.includes('\0')) return 'contains a backslash or null byte';
  if (UNSAFE_TEXT.test(path)) return 'contains a control character or a character that changes the direction of text';
  if (path.split('/').some(part => part === '' || part === '.' || part === '..')) return 'has an empty, "." or ".." segment';
  return null;
}

// Paths that cannot live side by side: equal without regard to case, or one
// name that would have to be both a file and a folder.
function clash(path, seen) {
  const folded = path.toLowerCase();
  if (seen.has(folded)) return `paths "${seen.get(folded)}" and "${path}" differ only by case or are duplicates`;
  for (const [otherFolded, other] of seen) {
    if (otherFolded.startsWith(folded + '/') || folded.startsWith(otherFolded + '/')) {
      return `paths "${other}" and "${path}" need the same name to be both a file and a folder`;
    }
  }
  return null;
}

// "Addressing", Addresses for development: http on a loopback host.
const isLoopbackAddress = text => typeof text === 'string' && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(text);

// Lists the plain files under a folder. Anything that is neither a plain file
// nor a folder, such as a link, is a problem: a bundle holds plain files only,
// and a link could point outside it.
function listFiles(base, label, prefix = '') {
  const out = [];
  for (const entry of readdirSync(join(base, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(base, label, rel));
    else if (entry.isFile()) out.push(rel);
    else fail(`${label}/${rel} is not a plain file`);
  }
  return out;
}

// True for a plain file or folder. Does not follow links.
function isPlain(path, kind) {
  if (!existsSync(path)) return false;
  const stat = lstatSync(path);
  return kind === 'file' ? stat.isFile() : stat.isDirectory();
}

// --- Checks -----------------------------------------------------------------

const descriptorSchema = JSON.parse(readFileSync(join(repo, 'schemas/descriptor.schema.json'), 'utf8'));
const historySchema = JSON.parse(readFileSync(join(repo, 'schemas/history.schema.json'), 'utf8'));

const manifest = readJson(join(dir, 'manifest.json'), 'manifest.json');
const history = readJson(join(dir, 'history.json'), 'history.json');

if (manifest) {
  validate(descriptorSchema, manifest, 'manifest', descriptorSchema);
  if ('access' in manifest) fail('manifest: "access" must not appear in a bundle');
  if (manifest.updated && !isTime(manifest.updated)) fail('manifest.updated: not a UTC time such as 2026-12-08T08:15:03Z');
  if (Array.isArray(manifest.capabilities) && manifest.capabilities.length && manifest.spec === '0.1') {
    console.warn('Note: this artifact declares experimental capabilities, which version 0.1 does not define.');
  }

  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const seen = new Map();
  for (const file of files) {
    const problem = pathProblem(file.path);
    if (problem) { fail(`file path "${file.path}" ${problem}`); continue; }
    const clashing = clash(file.path, seen);
    if (clashing) fail(clashing);
    seen.set(file.path.toLowerCase(), file.path);

    const onDisk = join(dir, 'files', file.path);
    if (!isPlain(onDisk, 'file')) { fail(`files/${file.path} is listed but missing, or is not a plain file`); continue; }
    const bytes = readFileSync(onDisk);
    if (bytes.length !== file.size) fail(`files/${file.path}: size is ${bytes.length}, manifest says ${file.size}`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== file.sha256) fail(`files/${file.path}: sha256 does not match the manifest`);
  }

  const listed = new Set(files.map(f => f.path));
  if (manifest.entry && !listed.has(manifest.entry)) fail(`entry "${manifest.entry}" is not in files`);
  if (manifest.context && !listed.has(manifest.context)) fail(`context "${manifest.context}" is not in files`);
  if (manifest.kind === 'page' && manifest.entry !== 'index.html') fail('a page\'s entry must be index.html');
  if (isPlain(join(dir, 'files'), 'folder')) {
    for (const extra of listFiles(join(dir, 'files'), 'files')) {
      if (!listed.has(extra)) fail(`files/${extra} is present but not listed in the manifest`);
    }
  } else {
    fail('the files/ folder is missing');
  }
}

// "The bundle": a bundle holds nothing but these four names.
for (const entry of readdirSync(dir)) {
  if (!['manifest.json', 'history.json', 'files', 'versions'].includes(entry)) fail(`"${entry}" does not belong in a bundle`);
}

// "The bundle", Earlier versions: one folder per earlier version in the history.
if (existsSync(join(dir, 'versions'))) {
  if (!isPlain(join(dir, 'versions'), 'folder')) {
    fail('versions is not a folder');
  } else {
    const records = history && Array.isArray(history.versions) ? history.versions : [];
    const earlier = new Set(records.slice(0, -1).map(record => record.version));
    for (const entry of readdirSync(join(dir, 'versions'), { withFileTypes: true })) {
      const label = `versions/${entry.name}`;
      if (!entry.isDirectory()) { fail(`${label} is not a folder`); continue; }
      if (!VERSION_ID.test(entry.name)) { fail(`${label} is not named after a version identifier`); continue; }
      if (!earlier.has(entry.name)) { fail(`${label} is not an earlier version in history.json`); continue; }
      const seen = new Map();
      for (const path of listFiles(join(dir, 'versions', entry.name), label)) {
        const problem = pathProblem(path);
        if (problem) { fail(`${label}: file path "${path}" ${problem}`); continue; }
        const clashing = clash(path, seen);
        if (clashing) fail(`${label}: ${clashing}`);
        seen.set(path.toLowerCase(), path);
      }
    }
  }
}

if (history) {
  validate(historySchema, history, 'history', historySchema);
  const versions = Array.isArray(history.versions) ? history.versions : [];
  const ids = new Set();
  versions.forEach((record, i) => {
    const foldedId = String(record.version).toLowerCase();
    if (ids.has(foldedId)) fail(`history: version "${record.version}" appears twice, or differs from another only by case`);
    ids.add(foldedId);
    const expectedParent = i === 0 ? null : versions[i - 1].version;
    if (record.parent !== expectedParent) {
      fail(`history: version "${record.version}" has parent ${JSON.stringify(record.parent)}, expected ${JSON.stringify(expectedParent)}`);
    }
    if (!isTime(record.created)) fail(`history: version "${record.version}" has a bad "created" time`);
    if (i > 0 && isTime(record.created) && isTime(versions[i - 1].created) && Date.parse(record.created) < Date.parse(versions[i - 1].created)) {
      fail(`history: version "${record.version}" is older than the version before it`);
    }
  });
  if (manifest && versions.length) {
    const last = versions[versions.length - 1];
    if (history.id !== manifest.id) fail('history.id does not match manifest.id');
    if (last.version !== manifest.version) fail(`the last version in history is "${last.version}", but the manifest describes "${manifest.version}"`);
    if (last.created !== manifest.updated) fail('manifest.updated does not match the last version\'s "created" time');
  }
}

if (!errors.length && manifest && [manifest.id, manifest.home && manifest.home.mcp].some(isLoopbackAddress)) {
  console.warn('Note: this bundle comes from a home on a loopback address, which is for development only.');
}

if (errors.length) {
  console.error(`FAILED: ${errors.length} problem(s) in ${dir}`);
  for (const message of errors) console.error('  - ' + message);
  process.exit(1);
}
console.log(`OK: ${dir} is a valid Portable Artifact 0.1 bundle (${manifest.files.length} files, ${history.versions.length} versions).`);
