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

import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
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
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { fail(`${label} is not valid JSON: ${e.message}`); return null; }
}

function isTime(text) {
  return typeof text === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(text) && !Number.isNaN(Date.parse(text));
}

// "The artifact", Files: path rules.
function pathProblem(path) {
  if (typeof path !== 'string' || path.length === 0) return 'is empty';
  if (Buffer.byteLength(path, 'utf8') > 255) return 'is longer than 255 bytes';
  if (path.startsWith('/')) return 'starts with /';
  if (path.includes('\\') || path.includes('\0')) return 'contains a backslash or null byte';
  if (path.split('/').some(part => part === '' || part === '.' || part === '..')) return 'has an empty, "." or ".." segment';
  return null;
}

// "Addressing", Addresses for development: http on a loopback host.
const isLoopbackAddress = text => typeof text === 'string' && /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(text);

function listFiles(base, prefix = '') {
  const out = [];
  for (const entry of readdirSync(join(base, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(base, rel));
    else out.push(rel);
  }
  return out;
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
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) fail(`paths "${seen.get(folded)}" and "${file.path}" differ only by case or are duplicates`);
    for (const [otherFolded, other] of seen) {
      if (otherFolded.startsWith(folded + '/') || folded.startsWith(otherFolded + '/')) {
        fail(`paths "${other}" and "${file.path}" need the same name to be both a file and a folder`);
      }
    }
    seen.set(folded, file.path);

    const onDisk = join(dir, 'files', file.path);
    if (!existsSync(onDisk) || !statSync(onDisk).isFile()) { fail(`files/${file.path} is listed but missing`); continue; }
    const bytes = readFileSync(onDisk);
    if (bytes.length !== file.size) fail(`files/${file.path}: size is ${bytes.length}, manifest says ${file.size}`);
    const hash = createHash('sha256').update(bytes).digest('hex');
    if (hash !== file.sha256) fail(`files/${file.path}: sha256 does not match the manifest`);
  }

  const listed = new Set(files.map(f => f.path));
  if (manifest.entry && !listed.has(manifest.entry)) fail(`entry "${manifest.entry}" is not in files`);
  if (manifest.context && !listed.has(manifest.context)) fail(`context "${manifest.context}" is not in files`);
  if (manifest.kind === 'page' && manifest.entry !== 'index.html') fail('a page\'s entry must be index.html');
  if (existsSync(join(dir, 'files'))) {
    for (const extra of listFiles(join(dir, 'files'))) {
      if (!listed.has(extra)) fail(`files/${extra} is present but not listed in the manifest`);
    }
  } else {
    fail('the files/ folder is missing');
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
