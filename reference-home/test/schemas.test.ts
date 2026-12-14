// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The home against the schemas that the specification publishes: the copy in
// schemas/ is the published one, each tool declares its two schemas word for
// word, and what the home really sends agrees with them. Each tool is called
// for a result and for each error it can give.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { unzipSync } from 'fflate';
import { COPY, differences } from '../scripts/copy-schemas.ts';
import { PUBLIC_URL, call, sendFile, startLocalHome } from '../scripts/harness.ts';
import type { LocalHome, ToolOutcome } from '../scripts/harness.ts';
import { changeProblem, newFileProblem } from '../src/changes.ts';
import { TOOLS } from '../src/mcp.ts';
import { makePptx } from './support/ooxml.ts';

const schema = (name: string) => JSON.parse(readFileSync(join(COPY, name), 'utf8'));
// The module is CommonJS: what `import` gives depends on who reads its types.
const addFormats = ((addFormatsModule as any).default ?? addFormatsModule) as (ajv: Ajv2020) => void;

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const name of ['descriptor', 'history', 'home', 'operations', 'runtime']) ajv.addSchema(schema(`${name}.schema.json`));
for (const { tool } of TOOLS) for (const part of ['input', 'output']) ajv.addSchema(schema(`tools/${tool.name}.${part}.json`));

function agrees(name: string, value: unknown, label: string): void {
  const validate = ajv.getSchema(`https://portableartifact.org/schemas/0.2/${name}`)!;
  assert.ok(validate, name);
  assert.equal(validate(value), true, `${label}: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value).slice(0, 800)}`);
}

const PAGE = '<!doctype html><title>T</title><script src="https://cdn.example/x.js"></script>';
const NOWHERE = `${PUBLIC_URL}/a/0000000000000000`;
const ZERO = { size: 0, sha256: createHash('sha256').digest('hex') };

let home: LocalHome;
let asha: Client;
let vik: Client;
before(async () => {
  home = await startLocalHome({
    configure: raw => {
      raw.dev_auth.viewers_may_export = false;
      raw.fetch_hosts = ['cdn.example.org'];
      raw.custom_kinds = { 'com.example/whiteboard': { entry_types: ['application/json'] } };
    },
    outside: () => new Response('x'),
  });
  [asha, vik] = await Promise.all([home.connect('asha'), home.connect('vik')]);
});
after(() => home.close());

test('the root of no input schema has a keyword that some model interfaces reject', () => {
  for (const { tool } of TOOLS) {
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    for (const keyword of ['anyOf', 'oneOf', 'allOf', 'if', 'not']) assert.equal(keyword in tool.inputSchema, false, `${tool.name}: ${keyword}`);
    // A value that is not the name of anything is answered by the home, and not by the schema.
    for (const name of ['id', 'version', 'base_version', 'before']) {
      const property = (tool.inputSchema.properties as Record<string, { pattern?: string; format?: string }> | undefined)?.[name];
      assert.equal(property?.pattern ?? property?.format, undefined, `${tool.name}: ${name}`);
    }
  }
});

test('schemas/ is a copy of the published schemas', () => {
  assert.deepEqual(differences(), [], 'run: node scripts/copy-schemas.ts');
});

test('each tool declares the published input schema and the published output schema', async () => {
  const published = ['describe', 'read', 'edit', 'history', 'export', 'create', 'import', 'list', 'upload', 'render', 'storage_read', 'storage_write'].map(name => `artifact_${name}`);
  const { tools } = await asha.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), published.sort());
  for (const tool of tools) {
    assert.deepEqual(tool.inputSchema, schema(`tools/${tool.name}.input.json`), tool.name);
    assert.deepEqual(tool.outputSchema, schema(`tools/${tool.name}.output.json`), tool.name);
  }
});

describe('what the home sends agrees with the published schemas', () => {
  type Args = Record<string, unknown>;

  /** Calls a tool, and checks the result or the error body against the output schema of that tool. */
  async function checked(client: Client, tool: string, args: Args, expected: 'ok' | string): Promise<any> {
    const outcome: ToolOutcome = await call(client, tool, args);
    const label = `${tool} ${expected} ${JSON.stringify(args).slice(0, 200)}`;
    assert.equal(outcome.ok ? 'ok' : outcome.error!.code, expected, `${label}: ${outcome.text.slice(0, 400)}`);
    assert.deepEqual(JSON.parse(outcome.text), outcome.data, label);
    agrees(`tools/${tool}.output.json`, outcome.data, label);
    // What the home takes is also what the specification permits a client to send.
    if (expected === 'ok') agrees(`tools/${tool}.input.json`, args, `input of ${label}`);
    return outcome.data;
  }

  test('each tool, for its results and for each error', async () => {
    const seen = new Map<string, Set<string>>(TOOLS.map(t => [t.tool.name, new Set()]));
    const run = (tool: string, expected: string, args: Args, client = asha) => {
      seen.get(tool)!.add(expected);
      return checked(client, tool, args, expected);
    };
    const agent = { provider: 'assistant-a.example', client: 'Assistant A', model: 'm' };

    const file = { path: 'index.html', content: PAGE };
    const made = await run('artifact_create', 'ok', { title: 'T', kind: 'page', files: [file, { path: 'x.js', url: 'https://cdn.example.org/x' }], capabilities: ['storage'], agent });
    assert.ok(made.warnings.length > 0, 'a result with warnings is checked too');
    const { id } = made;
    await run('artifact_create', 'ok', { title: 'B', kind: 'com.example/whiteboard', entry: 'b.json', files: [{ path: 'b.json', content: '{}' }] });
    await run('artifact_create', 'ok', { title: 'B', kind: 'org.other/x', base: 'page', files: [file] });
    const deck = await run('artifact_create', 'ok', { title: 'D', kind: 'slides', entry: 'd.pptx', files: [{ path: 'd.pptx', upload: await sendFile(home, asha, makePptx([{ title: 'P' }, { title: 'Q' }])) }] });
    await run('artifact_create', 'forbidden', { title: 'T', kind: 'page', files: [file] }, vik);
    await run('artifact_create', 'unsupported', { title: 'T', kind: 'poll', files: [file] });
    await run('artifact_create', 'invalid_request', { title: '', kind: 'page', files: [file] });
    await run('artifact_create', 'invalid_edit', { title: 'T', kind: 'page', files: [{ path: 'a.html', content: PAGE }] });
    await run('artifact_create', 'invalid_edit', { title: 'T', kind: 'page', files: [{ path: '/', content: PAGE }] });
    await run('artifact_create', 'too_large', { title: 'T', kind: 'page', files: [{ path: 'index.html', content: 'x'.repeat(1024 * 1024 + 1) }] });

    const edit = (more: Args) => ({ id, base_version: 'v1', message: 'Change', ...more });
    const write = { changes: [{ op: 'write', path: 'a.txt', content: 'a' }] };
    await run('artifact_edit', 'not_found', { ...edit(write), id: NOWHERE });
    await run('artifact_edit', 'not_found', edit({ changes: [{ op: 'restore', version: 'v9' }] }));
    await run('artifact_edit', 'forbidden', edit(write), vik);
    await run('artifact_edit', 'unsupported', edit({ changes: [{ op: 'fetch', path: 'a', url: 'https://other.example/a' }] }));
    await run('artifact_edit', 'invalid_request', edit({}));
    await run('artifact_edit', 'conflict', { ...edit(write), base_version: 'v0' });
    await run('artifact_edit', 'invalid_edit', edit({ changes: [{ op: 'delete', path: 'nothing' }] }));
    await run('artifact_edit', 'invalid_edit', edit({ entry: 'nothing.html' }));
    await run('artifact_edit', 'too_large', edit({ changes: [{ op: 'write', path: 'a', content: 'x'.repeat(1024 * 1024 + 1) }] }));
    await run('artifact_edit', 'ok', edit({
      title: 'U', capabilities: ['storage', 'x-a.b', 'com.example/c'], agent,
      changes: [...write.changes, { op: 'replace', path: 'a.txt', old_text: 'a', new_text: 'b' }, { op: 'move', path: 'a.txt', to: 'b.txt' }, { op: 'delete', path: 'x.js' }, { op: 'fetch', path: 'y.js', url: 'https://cdn.example.org/y' }],
    }));
    await run('artifact_edit', 'ok', { ...edit({ changes: [{ op: 'restore', version: 'v1' }] }), base_version: 'v2' });

    for (const args of [{ id }, { id, version: 'v2' }, { id: deck.id }]) await run('artifact_describe', 'ok', args, vik);
    await run('artifact_describe', 'not_found', { id: NOWHERE });
    await run('artifact_describe', 'invalid_request', {});

    for (const args of [{ id }, { id, paths: ['index.html'], max_inline_bytes: 0 }, { id: deck.id, paths: [] }]) await run('artifact_read', 'ok', args);
    await run('artifact_read', 'not_found', { id, paths: ['no'] });
    await run('artifact_read', 'invalid_request', { id, max_inline_bytes: -1 });

    for (const args of [{ id }, { id, limit: 1 }, { id, before: 'v2' }]) await run('artifact_history', 'ok', args);
    await run('artifact_history', 'not_found', { id, before: 'v9' });
    await run('artifact_history', 'invalid_request', { id, limit: 0 });

    const exported = await run('artifact_export', 'ok', { id, versions: 'all' });
    await run('artifact_export', 'forbidden', { id }, vik);
    await run('artifact_export', 'not_found', { id: NOWHERE });
    await run('artifact_export', 'invalid_request', { id, versions: 'some' });

    const zip = Buffer.from(await (await home.fetch(exported.url)).arrayBuffer());
    await run('artifact_import', 'ok', { bundle_url: exported.url });
    await run('artifact_import', 'ok', { bundle_upload: await sendFile(home, asha, zip) });
    await run('artifact_import', 'forbidden', { bundle_url: exported.url }, vik);
    await run('artifact_import', 'unsupported', { bundle_url: 'https://other.example/a.zip' });
    await run('artifact_import', 'invalid_request', { bundle_upload: 'up_none' });

    for (const args of [{}, { query: 'u' }, { cursor: '0' }]) await run('artifact_list', 'ok', args);
    await run('artifact_list', 'invalid_request', { cursor: 'x' });

    for (const args of [{ ...ZERO }, { ...ZERO, id }]) await run('artifact_upload', 'ok', args);
    await run('artifact_upload', 'not_found', { ...ZERO, id: NOWHERE });
    await run('artifact_upload', 'forbidden', { ...ZERO, id }, vik);
    await run('artifact_upload', 'invalid_request', { size: 1 });
    await run('artifact_upload', 'too_large', { ...ZERO, size: 2 ** 40 });

    for (const args of [{ id: deck.id, format: 'text/markdown' }, { id: deck.id, format: 'text/markdown', from: 2, count: 1, width: 10, inline: true }]) await run('artifact_render', 'ok', args);
    await run('artifact_render', 'not_found', { id: NOWHERE, format: 'text/markdown' });
    await run('artifact_render', 'unsupported', { id, format: 'text/markdown' });
    await run('artifact_render', 'invalid_request', { id: deck.id, format: 'text/markdown', from: 0 });

    const key = { id, scope: 'shared', key: 'k' };
    const { revision } = await run('artifact_storage_write', 'ok', { ...key, value: { a: [null] }, if_revision: null });
    for (const args of [key, { ...key, key: 'absent' }, { id, scope: 'user' }, { id, scope: 'shared', prefix: 'k', limit: 1 }]) await run('artifact_storage_read', 'ok', args);
    await run('artifact_storage_write', 'conflict', { ...key, value: 1, if_revision: null });
    await run('artifact_storage_write', 'conflict', { ...key, key: 'absent', value: 1, if_revision: revision });
    await run('artifact_storage_write', 'too_large', { ...key, value: 'x'.repeat(70_000) });
    await run('artifact_storage_write', 'ok', { ...key, delete: true, if_revision: revision });
    for (const tool of ['artifact_storage_read', 'artifact_storage_write']) {
      await run(tool, 'not_found', { ...key, id: NOWHERE, value: 1 });
      await run(tool, 'unsupported', { ...key, id: deck.id });
      await run(tool, 'invalid_request', { ...key, scope: 'all', ...(tool.endsWith('write') ? { value: 1 } : {}) });
    }

    for (const [tool, codes] of seen) assert.ok(codes.has('ok') && codes.size > 1, `${tool} was called for a result and for an error`);
  });

  test('the home metadata, the descriptor at the address, and the two JSON files of a bundle', async () => {
    agrees('home.schema.json', await (await home.fetch(`${PUBLIC_URL}/.well-known/portable-artifact`)).json(), 'home metadata');
    const plain = await startLocalHome({ plain: true });
    try {
      agrees('home.schema.json', await (await fetch(`${plain.publicUrl}/.well-known/portable-artifact`)).json(), 'home metadata of a home in development');
    } finally {
      await plain.close();
    }

    const made = (await call(asha, 'artifact_create', { title: 'T', kind: 'page', files: [{ path: 'index.html', content: PAGE }], capabilities: ['storage'] })).data;
    await call(asha, 'artifact_edit', { id: made.id, base_version: 'v1', message: 'm', title: 'U' });
    await call(asha, 'artifact_edit', { id: made.id, base_version: 'v2', message: 'm', capabilities: [], changes: [{ op: 'write', path: 'a.txt', content: 'a' }] });
    const exported = (await call(asha, 'artifact_export', { id: made.id })).data;
    const imported = (await call(asha, 'artifact_import', { bundle_url: exported.url })).data;
    for (const id of [made.id, imported.id]) {
      const response = await home.fetch(id, { headers: { Accept: 'application/vnd.portable-artifact+json' } });
      agrees('descriptor.schema.json', await response.json(), 'descriptor');
      const { url } = (await call(asha, 'artifact_export', { id, versions: 'all' })).data;
      const entries = unzipSync(new Uint8Array(await (await home.fetch(url)).arrayBuffer()));
      const json = (name: string) => JSON.parse(Buffer.from(entries[name]!).toString('utf8'));
      agrees('descriptor.schema.json', json('manifest.json'), 'manifest.json');
      agrees('history.schema.json', json('history.json'), 'history.json');
    }
  });

  test('the check finds a result that does not agree', () => {
    const validate = ajv.getSchema('https://portableartifact.org/schemas/0.2/tools/artifact_edit.output.json')!;
    assert.equal(validate({ error: { code: 'conflict', message: 'x' } }), false, 'a conflict needs current_version');
    assert.equal(validate({ spec: '0.2' }), false);
  });
});

test('the two checks of the form of a change and of a new file agree with the published input schemas', () => {
  const edit = ajv.getSchema('https://portableartifact.org/schemas/0.2/tools/artifact_edit.input.json')!;
  const create = ajv.getSchema('https://portableartifact.org/schemas/0.2/tools/artifact_create.input.json')!;
  // Each combination of these values, undefined for a field that is not there.
  const fields: Record<string, unknown[]> = {
    path: [undefined, 'a', 7],
    content: [undefined, 'x', '', null],
    upload: [undefined, 'up_1', '', 'x'.repeat(256)],
    encoding: [undefined, 'utf8', 'hex'],
    url: [undefined, 'https://a.example/x', 7],
    sha256: [undefined, ZERO.sha256, 'x'],
  };
  const others: Record<string, unknown[]> = { path: [undefined, 'a', 7], old_text: [undefined, 'x', '', 7], new_text: [undefined, '', 7], to: [undefined, 'b', 7], version: [undefined, 'v1', 7] };
  const combine = (choices: Record<string, unknown[]>): Record<string, unknown>[] =>
    Object.entries(choices).reduce<Record<string, unknown>[]>((all, [key, values]) => all.flatMap(one => values.map(value => (value === undefined ? one : { ...one, [key]: value }))), [{}]);
  const odd: unknown[] = [null, 'x', [], {}, 7];
  let count = 0;
  for (const op of [undefined, 'write', 'fetch', 'replace', 'delete', 'move', 'restore', 'rename', null]) {
    const start = op === undefined ? {} : { op };
    for (const one of [...combine(fields), ...combine(others)]) odd.push({ ...start, ...one });
  }
  for (const value of odd) {
    const label = JSON.stringify(value)?.slice(0, 300);
    assert.equal(changeProblem(value) === null, edit({ id: NOWHERE, base_version: 'v1', message: 'm', changes: [value] }), `change ${label}: ${changeProblem(value)}`);
    assert.equal(newFileProblem(value) === null, create({ title: 'T', kind: 'page', files: [value] }), `file ${label}: ${newFileProblem(value)}`);
    count += 1;
  }
  assert.ok(count > 5000);
});
