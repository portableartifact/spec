// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/schemas.mjs: the copy of the published schemas, and the validation of results.

import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  checkSchemas, compareDeclaredSchema, documentSchema, DOCUMENTS, schemaFiles, SCHEMAS_DIR, SCHEMAS_SOURCE, toolNames, toolSchema,
  validateDocument, validateToolInput, validateToolResult, writeSchemas,
} from '../lib/schemas.mjs';

const temporary = [];
after(async () => { for (const folder of temporary) await rm(folder, { recursive: true, force: true }); });
async function tempDir() {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'pa-conformance-schemas-'));
  temporary.push(folder);
  return folder;
}

const SHA = 'a'.repeat(64);
const descriptor = (extra = {}) => ({
  spec: '0.2', id: 'https://home.example/a/1', title: 'A page', kind: 'page', version: 'v1', updated: '2026-12-01T10:00:00Z',
  home: { name: 'Home', mcp: 'https://home.example/mcp' }, entry: 'index.html',
  files: [{ path: 'index.html', type: 'text/html', size: 3, sha256: SHA }],
  access: { role: 'owner', export: true }, ...extra,
});
const ERROR = { error: { code: 'not_found', message: 'No such artifact.' } };

const inRepository = await stat(SCHEMAS_SOURCE).then(() => true, () => false);

test('the copy of the suite is the same as the published schemas of the repository', { skip: inRepository ? false : 'docs/schemas is not in this copy of the suite' }, async () => {
  assert.deepEqual(await checkSchemas(), [], 'run "node bin/pa-conformance.mjs schemas --write"');
});

test('checkSchemas finds each difference, and writeSchemas repairs it', async () => {
  const source = await tempDir();
  const dir = path.join(await tempDir(), 'schemas');
  await cp(SCHEMAS_DIR, source, { recursive: true });
  await assert.rejects(checkSchemas({ source: path.join(source, 'nothing'), dir }), { code: 'NO_SOURCE' });
  const first = await writeSchemas({ source, dir });
  assert.equal(first.changed.length, first.files.length);
  assert.deepEqual(await schemaFiles(dir), await schemaFiles(source));
  await writeFile(path.join(dir, 'home.schema.json'), '{}');
  await writeFile(path.join(dir, 'tools', 'extra.json'), '{}');
  await rm(path.join(dir, 'tools', 'artifact_edit.input.json'));
  assert.deepEqual(await checkSchemas({ source, dir }), [
    { file: 'home.schema.json', problem: 'different' }, { file: 'tools/artifact_edit.input.json', problem: 'missing' }, { file: 'tools/extra.json', problem: 'extra' },
  ]);
  const again = await writeSchemas({ source, dir });
  assert.deepEqual([again.changed.length, again.removed], [2, ['tools/extra.json']]);
  assert.deepEqual(await checkSchemas({ source, dir }), []);
});

test('each tool of the specification has an input and an output schema, and each one works', async () => {
  assert.deepEqual(await toolNames(), [
    'artifact_create', 'artifact_describe', 'artifact_edit', 'artifact_export', 'artifact_history', 'artifact_import', 'artifact_list',
    'artifact_read', 'artifact_render', 'artifact_storage_read', 'artifact_storage_write', 'artifact_upload',
  ]);
  for (const tool of await toolNames()) {
    for (const part of ['input', 'output']) {
      const schema = await toolSchema(tool, part);
      assert.equal(schema.$id, `https://portableartifact.org/schemas/0.2/tools/${tool}.${part}.json`);
      assert.deepEqual(await compareDeclaredSchema(tool, part, schema), { same: true, sameRules: true, differences: [] });
    }
    assert.equal((await validateToolResult(tool, ERROR, { isError: true })).valid, true, tool);
    assert.equal((await validateToolResult(tool, ERROR)).valid, true, tool);
    const wrongForm = await validateToolResult(tool, ERROR, { isError: false });
    // After a delete the result of artifact_storage_write is {}, and unknown fields are permitted.
    if (tool !== 'artifact_storage_write') assert.equal(wrongForm.valid, false, tool);
    assert.equal(typeof (await validateToolInput(tool, {})).valid, 'boolean');
  }
  assert.equal(await toolSchema('toString', 'input'), null);
  await assert.rejects(validateToolResult('my_own_tool', {}), TypeError);
  await assert.rejects(toolSchema('artifact_edit', 'both'), TypeError);
});

test('a descriptor as a result: valid, with unknown fields, and with each kind of fault', async () => {
  const check = value => validateToolResult('artifact_describe', value, { isError: false });
  assert.deepEqual(await check(descriptor()), { valid: true, problems: [], schema: 'https://portableartifact.org/schemas/0.2/tools/artifact_describe.output.json' });
  assert.equal((await check(descriptor({ 'x-more': 1, access: { role: 'viewer', export: false, user_id: 'u1' } }))).valid, true);
  for (const [extra, at, message] of [
    [{ id: 7 }, '/id', /string/],
    [{ access: { role: 'admin', export: true } }, '/access/role', /must be one of \["viewer","editor","owner"\]/],
    [{ updated: 'yesterday' }, '/updated', /date-time|pattern/],
    [{ updated: '2026-02-03T10:00:00+01:00' }, '/updated', /pattern/],
    [{ updated: '2026-02-30T10:00:00Z' }, '/updated', /date-time/],
    [{ capabilities: ['storage', 'storage'] }, '/capabilities', /the same/],
    [{ files: [] }, '/files', /1 items/],
    [{ title: undefined }, '/', /title/],
  ]) {
    const result = await check(JSON.parse(JSON.stringify(descriptor(extra))));
    assert.equal(result.valid, false, at);
    assert.ok(result.problems.some(problem => problem.path === at && message.test(problem.message)), JSON.stringify(result.problems));
    assert.ok(result.problems.length <= 20);
  }
  for (const value of [null, undefined, [], 'text', 3]) assert.equal((await check(value)).valid, false);
});

test('the rulings of the specification about the storage tools', async () => {
  const read = value => validateToolResult('artifact_storage_read', value, { isError: false }).then(result => result.valid);
  assert.equal(await read({ value: null, revision: null }), true);
  assert.equal(await read({ value: null, revision: 'r1' }), true, 'a stored JSON null has a revision');
  assert.equal(await read({ value: 1, revision: null }), false);
  assert.equal(await read({ value: 1, revision: '' }), false);
  assert.equal(await read({ keys: [{ key: 'a', revision: 'r' }], next: 'c' }), true);
  const write = (value, isError) => validateToolResult('artifact_storage_write', value, { isError }).then(result => result.valid);
  assert.equal(await write({ revision: 'r2' }, false), true);
  assert.equal(await write({}, false), true);
  assert.equal(await write({ error: { code: 'conflict', message: 'x', current_revision: null } }, true), true);
  assert.equal(await write({ error: { code: 'conflict', message: 'x', current_version: 'v' } }, true), false);
  const input = value => validateToolInput('artifact_storage_write', { id: 'https://home.example/a/1', scope: 'user', key: 'k', ...value }).then(result => result.valid);
  assert.equal(await input({ value: null }), true);
  assert.equal(await input({ delete: true }), true);
  // The root of an input schema has no rule about two fields together: the text of the page gives it.
  assert.equal(await input({ delete: true, value: 1 }), true);
  assert.equal(await input({}), true);
});

test('an unknown error code is accepted, and entry of artifact_create is optional', async () => {
  assert.equal((await validateToolResult('artifact_edit', { error: { code: 'later_code', message: 'x' } }, { isError: true })).valid, true);
  assert.equal((await validateToolResult('artifact_edit', { error: 'not_found' }, { isError: true })).valid, false);
  assert.equal((await validateToolInput('artifact_create', { title: 'x', kind: 'page', files: [{ path: 'index.html', content: 'x' }], message: 'm' })).valid, true);
});

test('hostile values: many items, many levels, odd field names', async () => {
  const started = performance.now();
  const names = Array.from({ length: 200_000 }, (_, index) => `x-${index}`);
  assert.equal((await validateToolResult('artifact_describe', descriptor({ capabilities: names }))).valid, true);
  assert.equal((await validateToolResult('artifact_describe', descriptor({ capabilities: [...names, 'x-5'] }))).valid, false);
  const files = Array.from({ length: 100_000 }, () => ({ path: 7 }));
  assert.ok((await validateToolResult('artifact_describe', descriptor({ files }))).problems.length <= 20);
  const deep = JSON.parse(`{"a":${'['.repeat(100_000)}${']'.repeat(100_000)}}`);
  const result = await validateToolResult('artifact_describe', { ...descriptor(), deep });
  assert.match(result.problems[0].message, /levels/);
  assert.equal((await validateToolResult('artifact_describe', JSON.parse('{"__proto__":{"id":"x"},"constructor":1}'))).valid, false);
  assert.equal((await validateToolResult('artifact_describe', Object.create(descriptor()))).valid, false, 'a field of the prototype is not a field');
  assert.ok((await validateToolResult('artifact_describe', descriptor({ id: `https://${'a-'.repeat(100_000)}` }))).problems.every(problem => problem.message.length < 600));
  assert.ok(performance.now() - started < 10_000);
});

test('compareDeclaredSchema: the order makes no difference, a rule and a text do', async () => {
  const published = await toolSchema('artifact_edit', 'input');
  const reversed = value => (Array.isArray(value) ? value.map(reversed) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)])) : value);
  const other = reversed(published);
  other.required.reverse();
  assert.equal((await compareDeclaredSchema('artifact_edit', 'input', other)).same, true);

  const text = { ...published, description: 'Other words.' };
  const onlyText = await compareDeclaredSchema('artifact_edit', 'input', text);
  assert.deepEqual([onlyText.same, onlyText.sameRules, onlyText.differences.length, onlyText.differences[0].path, onlyText.differences[0].annotation], [false, true, 1, '/description', true]);

  const rule = structuredClone(published);
  delete rule.properties.title;
  rule.additionalProperties = false;
  const changed = await compareDeclaredSchema('artifact_edit', 'input', rule);
  assert.equal(changed.sameRules, false);
  assert.deepEqual(changed.differences.map(item => item.path).sort(), ['/additionalProperties', '/properties/title'], 'a field with the name "title" is a rule');

  const noisy = structuredClone(published);
  for (const item of Object.values(noisy.$defs)) item.description = 'changed';
  noisy.required = [];
  assert.equal((await compareDeclaredSchema('artifact_edit', 'input', noisy)).differences[0].path, '/required', 'a rule comes before a text');

  const deep = JSON.parse(`${'{"a":'.repeat(50_000)}1${'}'.repeat(50_000)}`);
  assert.equal((await compareDeclaredSchema('artifact_edit', 'input', { ...published, required: deep })).sameRules, false);
  for (const declared of [undefined, null, [], 'x', true, { type: 'object' }]) assert.equal((await compareDeclaredSchema('artifact_edit', 'input', declared)).sameRules, false);
});

test('validateDocument: the home metadata, a descriptor, and a definition of the runtime', async () => {
  const home = {
    spec_versions: ['0.2'], name: 'Home', mcp: 'https://home.example/mcp', artifacts: 'https://home.example/a/', kinds: { page: ['text/html'], code: ['text/*'] },
    limits: { max_files: 10, max_file_bytes: 10485760, max_artifact_bytes: 10485760, max_inline_bytes: 1 },
  };
  assert.deepEqual(await validateDocument('home', home), { valid: true, problems: [], schema: 'https://portableartifact.org/schemas/0.2/home.schema.json' });
  assert.equal((await validateDocument('home', { ...home, limits: { ...home.limits, max_file_bytes: 10485759 } })).valid, false);
  assert.equal((await validateDocument('home', { ...home, kinds: { code: ['text/plain'] } })).valid, false);
  assert.equal((await validateDocument('descriptor', descriptor())).valid, true);
  for (const name of DOCUMENTS) assert.equal((await documentSchema(name)).$id, `https://portableartifact.org/schemas/0.2/${name}.schema.json`);
  for (const name of ['operations', 'runtime']) {
    for (const definition of Object.keys((await documentSchema(name)).$defs)) assert.equal(typeof (await validateDocument(name, {}, definition)).valid, 'boolean', `${name} ${definition}`);
  }
  await assert.rejects(validateDocument('runtime', {}), TypeError);
  await assert.rejects(validateDocument('runtime', {}, 'toString'), TypeError);
  await assert.rejects(validateDocument('manifest', {}), TypeError);
});
