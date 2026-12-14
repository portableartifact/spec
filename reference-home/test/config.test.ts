// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The part of the configuration that version 0.2 added: the kinds, the limits,
// the hosts of the `fetch` change and who can change a title. A home must not
// start with a setting that makes it break a rule of the specification.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EXAMPLE_CONFIG_PATH, checkConfig, isArtifactId } from '../src/config.ts';
import { DEFAULT_KINDS } from '../src/kinds.ts';

const withSettings = (changes: Record<string, unknown>) => checkConfig({ ...JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8')), ...changes }, '/tmp');

test('the defaults', () => {
  const config = withSettings({ limits: undefined, kinds: undefined, custom_kinds: undefined, fetch_hosts: undefined, title_role: undefined });
  assert.deepEqual(config.kinds, DEFAULT_KINDS);
  assert.deepEqual([config.fetch_hosts, config.title_role, config.custom_kinds], [[], 'editor', {}]);
  assert.deepEqual([config.limits.max_file_bytes, config.limits.max_inline_bytes], [10 * 1024 * 1024, 1024 * 1024]);
});

test('kinds: what a home can list', () => {
  const kinds = { document: ['text/markdown'], code: ['text/*'], file: ['video/mp4'] };
  assert.deepEqual(withSettings({ kinds }).kinds, kinds);
  const custom_kinds = {
    'com.example/board': { entry_types: ['application/json', 'text/plain'] },
    'com.example/note': { base: 'document', entry_types: ['text/markdown'], edit_files: false },
    // The list of a custom kind is its own: "file" at this home has no audio and no plain text.
    'com.example/clip': { base: 'file', entry_types: ['audio/mpeg', 'text/plain'] },
    'com.example/script': { base: 'code', entry_types: ['text/*'] },
    'com.example/query': { base: 'code', entry_types: ['text/plain'] },
  };
  const config = withSettings({ kinds, custom_kinds });
  assert.deepEqual(config.custom_kinds, custom_kinds);
  assert.deepEqual(config.kinds['com.example/note'], ['text/markdown']);
});

test('kinds: what it cannot list, because it could not keep a rule', () => {
  for (const [why, changes] of [
    [/at least one kind/, { kinds: {} }],
    [/must be an object/, { kinds: ['page'] }],
    [/list of media types/, { kinds: { page: 'text/html' } }],
    [/list of media types/, { kinds: { page: ['text/html', 'text/html'] } }],
    [/not a standard kind/, { kinds: { poll: ['text/plain'] } }],
    [/under "custom_kinds"/, { kinds: { 'com.example/x': ['text/plain'] } }],
    [/base format: text\/csv/, { kinds: { sheet: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] } }],
    [/base format: image\/png/, { kinds: { image: ['image/svg+xml'] } }],
    [/always \["text\/\*"\]/, { kinds: { code: ['text/plain'] } }],
    [/do not permit text\/plain/, { kinds: { document: ['text/markdown', 'text/plain'] } }],
    [/must name each media type/, { kinds: { file: ['video/*'] } }],
    [/no viewer for Vega-Lite/, { kinds: { diagram: ['application/vnd.mermaid', 'application/vnd.vegalite+json'] } }],
    [/no reader for PDF/, { kinds: { file: ['application/pdf'] } }],
    [/not the name of a custom kind/, { custom_kinds: { board: { entry_types: ['text/plain'] } } }],
    [/"base" of .* must be one of/, { custom_kinds: { 'com.example/x': { base: 'poll', entry_types: ['text/plain'] } } }],
    [/do not permit text\/plain/, { custom_kinds: { 'com.example/x': { base: 'page', entry_types: ['text/plain'] } } }],
    // "text/*" is only for the rules of "code".
    [/Only "code" and a custom kind with the base "code"/, { custom_kinds: { 'com.example/x': { entry_types: ['text/*'] } } }],
    [/Only "code" and a custom kind with the base "code"/, { custom_kinds: { 'com.example/x': { base: 'file', entry_types: ['text/*'] } } }],
    [/Only "code" and a custom kind with the base "code"/, { custom_kinds: { 'com.example/x': { base: 'document', entry_types: ['text/*'] } } }],
    [/Only "code" and a custom kind with the base "code"/, { kinds: { file: ['text/*'] } }],
    [/must name each media type/, { custom_kinds: { 'com.example/x': { base: 'code', entry_types: ['image/*'] } } }],
    [/has no "base", so the home must give its text/, { custom_kinds: { 'com.example/x': { entry_types: ['image/png'] } } }],
    [/needs "entry_types"/, { custom_kinds: { 'com.example/x': {} } }],
    [/"edit_files"/, { custom_kinds: { 'com.example/x': { entry_types: ['text/plain'], edit_files: 'no' } } }],
  ] as [RegExp, Record<string, unknown>][]) assert.throws(() => withSettings(changes), why, JSON.stringify(changes));
});

test('limits', () => {
  assert.throws(() => withSettings({ limits: { max_file_bytes: 10 * 1024 * 1024 - 1 } }), /at least 10485760 at a home that lists the kind "page"/);
  assert.throws(() => withSettings({ limits: { max_inline_bytes: 11 * 1024 * 1024 } }), /"limits.max_inline_bytes" may be at most 10485760/);
  assert.throws(() => withSettings({ limits: { max_inline_bytes: 0 } }), /positive whole number/);
  // K-OOXML-4: the number of entries has a least value, and the size has no limit of its own.
  assert.throws(() => withSettings({ limits: { max_office_entries: 1999 } }), /"limits.max_office_entries" must be at least 2000/);
  assert.equal(withSettings({ limits: { max_office_entries: 2000 } }).limits.max_office_entries, 2000);
  assert.equal('max_office_unpacked_bytes' in withSettings({}).limits, false);
  // With smaller files than a page needs, the largest inline content follows.
  assert.equal(withSettings({ kinds: { code: ['text/*'] }, limits: { max_file_bytes: 1000 } }).limits.max_inline_bytes, 1000);
});

test('the limits on a bundle, and the header of a proxy', () => {
  const { limits, trusted_proxy_header } = withSettings({ limits: { max_artifact_bytes: 1000 } });
  assert.deepEqual([limits.max_bundle_files, limits.max_bundle_bytes, limits.max_capabilities, trusted_proxy_header], [20_000, 4000, 64, null]);
  // The current version can always be exported, and no bundle needs the zip64 format.
  assert.throws(() => withSettings({ limits: { max_files: 300, max_bundle_files: 299 } }), /at least "limits.max_files"/);
  assert.throws(() => withSettings({ limits: { max_artifact_bytes: 1000, max_bundle_bytes: 999 } }), /at least "limits.max_artifact_bytes"/);
  assert.throws(() => withSettings({ limits: { max_bundle_files: 60_001 } }), /at most 60000/);
  assert.equal(withSettings({ trusted_proxy_header: 'X-Forwarded-For' }).trusted_proxy_header, 'x-forwarded-for');
  for (const bad of ['', 'a b', 'a:b', 7, true]) assert.throws(() => withSettings({ trusted_proxy_header: bad }), /"trusted_proxy_header"/, String(bad));
});

test('the limits on a history and on a result, and the time of an answer that nobody takes', () => {
  const { limits, answer_idle_seconds } = withSettings({});
  assert.deepEqual([limits.max_versions, limits.max_history_bytes], [10_000, 32 * 1024 * 1024]);
  assert.deepEqual([limits.max_read_file_bytes, limits.max_read_bytes, answer_idle_seconds], [1024 * 1024, 4 * 1024 * 1024, 30]);
  assert.throws(() => withSettings({ limits: { max_versions: 100_001 } }), /"limits.max_versions" may be at most 100000/);
  assert.throws(() => withSettings({ limits: { max_history_bytes: 256 * 1024 * 1024 + 1 } }), /"limits.max_history_bytes" may be at most/);
  assert.throws(() => withSettings({ limits: { max_read_bytes: 64 * 1024 * 1024 + 1 } }), /"limits.max_read_bytes" may be at most/);
  for (const bad of [0, 1.5, '30', 3601]) assert.throws(() => withSettings({ answer_idle_seconds: bad }), /"answer_idle_seconds"/, String(bad));
});

test('fetch_hosts, title_role and the name', () => {
  assert.deepEqual(withSettings({ fetch_hosts: ['cdn.example.org', 'cdn.example.org', 'localhost'] }).fetch_hosts, ['cdn.example.org', 'localhost']);
  for (const fetch_hosts of ['cdn.example.org', ['https://cdn.example.org'], ['CDN.example.org'], ['cdn.example.org:443'], ['*.example.org'], [''], [7]]) {
    assert.throws(() => withSettings({ fetch_hosts }), /"fetch_hosts"/, JSON.stringify(fetch_hosts));
  }
  assert.throws(() => withSettings({ title_role: 'viewer' }), /"title_role"/);
  assert.throws(() => withSettings({ name: 'x'.repeat(201) }), /"name"/);
  assert.throws(() => withSettings({ name: 'a‮b' }), /"name"/);
});

test('isArtifactId: an address in its one normal form', () => {
  for (const id of ['https://a.example/a/1', 'https://a.example', 'https://a.example/A/é', 'https://a.example:8443/a', 'http://localhost:8787/a/1', 'http://[::1]/a']) assert.equal(isArtifactId(id), true, id);
  for (const id of ['https://A.example/a', 'HTTPS://a.example/a', 'https://a.example:443/a', 'http://localhost:80/a', 'https://a.example/a?b', 'https://a.example/a#b', 'https://u@a.example/a',
    'http://a.example/a', 'https://a.example/a b', 'https://a.example:0443/a', 'https:/a.example/a', '', 7, null]) assert.equal(isArtifactId(id), false, String(id));
});

test('a configuration that still asks for a token in the address is refused, and says why', () => {
  const withToken = (value: unknown) => {
    const raw = JSON.parse(readFileSync(EXAMPLE_CONFIG_PATH, 'utf8'));
    raw.dev_auth.allow_token_in_url = value;
    return checkConfig(raw, '/tmp');
  };
  assert.throws(() => withToken(true), /allow_token_in_url.*not there any more/);
  assert.equal('allow_token_in_url' in withToken(false).dev_auth, false);
});
