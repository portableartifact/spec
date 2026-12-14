// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Self tests for the home tests of the operations: tests/home/{access,create-list,edit,errors,read,render,upload}.mjs.
//
// They run against the small home of support/fake-operations-home.mjs. First the home does each thing correctly, and
// each test must pass. Then the home does one thing wrong at a time, and each test that the table names for that fault
// must fail. Each test must be in the table, so a test that cannot fail does not stay unseen.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { ALL_KINDS } from '../lib/fixtures.mjs';
import { clearTests, registeredTests, runTests } from '../lib/runner.mjs';
import { createSession, isKnownNeed } from '../lib/session.mjs';
import { startFakeHome } from './support/fake-operations-home.mjs';

const FILES = ['access', 'create-list', 'edit', 'errors', 'read', 'render', 'upload'];
const TOKENS = { token: 'token-of-user-a', tokenB: 'token-of-user-b', signIn: 'none' };
const TOOLS = ['describe', 'read', 'edit', 'history', 'export', 'create', 'import', 'list', 'upload', 'render'];
const ID_TOOLS = ['describe', 'read', 'edit', 'history', 'export', 'render'];
const MANDATORY = ['artifact_describe', 'artifact_read', 'artifact_edit', 'artifact_history', 'artifact_export'];

// ---------------------------------------------------------------------------------------------
// The faults. fault -> the tests that must fail at a home with that fault.
//   'accept=<code>'     the home gives a success in place of the error
//   'code=<a>=<b>'      the home gives the code b in place of the code a
// The other names are in support/fake-operations-home.mjs.
// ---------------------------------------------------------------------------------------------

const FAULTS = {
  // access.user_id
  'user-id-email': ['home/access/user-id/form'],
  'user-id-changes': ['home/access/user-id/stable'],
  'user-id-same': ['home/access/user-id/different-on-each-artifact'],

  // artifact_describe, the media types
  'spec': ['home/describe/current-descriptor'],
  'home-mcp': ['home/describe/current-descriptor'],
  'no-access': ['home/describe/access'],
  'size': ['home/describe/files', 'home/read/bytes-and-hash'],
  'old-files': ['home/describe/previous-version', 'home/bytes/version-does-not-change'],
  'unknown-version-is-current': ['home/describe/unknown-version', 'home/read/unknown-version', 'home/render/unknown-version'],
  'updated': ['home/describe/updated'],
  'context-in-folder': ['home/describe/context-file'],
  'type-ipynb': ['home/media-types/table'],
  'type-from-last-dot': ['home/media-types/longest-ending'],
  'type-case': ['home/media-types/case'],
  'type-always-octet': ['home/media-types/other-ending', 'home/errors/unknown-arguments'],

  // artifact_read and the stored bytes
  'read-skips': ['home/read/all-files'],
  'read-without-descriptor': ['home/read/descriptor-fields'],
  'paths-ignored': ['home/read/paths', 'home/read/empty-paths'],
  'read-two-times': ['home/read/same-path-two-times'],
  'empty-paths-is-all': ['home/read/empty-paths'],
  'unknown-path-skipped': ['home/read/unknown-path'],
  'read-current': ['home/read/previous-version', 'home/bytes/same-on-each-read'],
  'read-trims': ['home/read/bytes-and-hash'],
  'text-by-type': ['home/read/text-by-bytes'],
  'inline-in-characters': ['home/read/max-inline-bytes'],
  'normalize-unstable': ['home/bytes/write-what-was-read'],
  'mangle-binary': ['home/bytes/binary-exact', 'home/edit/write-base64', 'home/create/file-forms'],
  'read-makes-version': ['home/read/no-change'],
  'mutate-old': ['home/bytes/version-does-not-change', 'home/bytes/same-on-each-read'],

  // The links
  'link-needs-token': ['home/links/no-sign-in', 'home/upload/put-and-write'],
  'expires-format': ['home/links/expires', 'home/export/link', 'home/upload/result', 'home/render/image-link'],
  'expires-past': ['home/links/expires'],
  'link-at-application': ['home/links/not-application-origin', 'home/export/link', 'home/upload/not-application-origin', 'home/render/image-link'],
  'one-link': ['home/links/one-file-each'],

  // artifact_history
  'oldest-first': ['home/history/newest-first'],
  'time-format': ['home/history/times'],
  'time-backwards': ['home/history/times'],
  'version-identifier': ['home/history/version-identifiers'],
  'limit-ignored': ['home/history/limit'],
  'no-next': ['home/history/limit', 'home/history/pages'],
  'before-included': ['home/history/before', 'home/history/pages'],
  'unknown-before-ignored': ['home/history/unknown-before'],
  'first-record-empty': ['home/history/first-record'],
  'record-all-fields': ['home/history/only-changed-fields'],
  'changed-as-sent': ['home/history/changed-paths', 'home/edit/restore-record'],
  'changed-no-removed': ['home/history/changed-paths'],
  'next-always': ['home/create/first-version'],
  'message-lost': ['home/history/message', 'home/create/first-version'],
  'agent-verified-absent': ['home/history/agent'],
  'trust-verified': ['home/history/agent-verified-ignored'],
  'agent-invented': ['home/history/no-agent'],

  // artifact_export
  'export-always-all': ['home/export/current-only'],

  // artifact_edit: the changes
  'loose-paths': ['home/edit/path-rules', 'home/edit/path-rules-of-move'],
  'path-length-in-characters': ['home/edit/path-rules'],
  'code=invalid_edit=invalid_request': ['home/edit/path-rules', 'home/edit/no-effect'],
  'restore-with-entry': ['home/edit/restore-only-change'],
  'never-move-entry': ['home/edit/move-entry-with-new-entry'],
  'only-white-space': ['home/edit/title-rules', 'home/edit/message-rules', 'home/create/invalid-title', 'home/create/invalid-arguments'],
  'same-path-twice': ['home/create/invalid-arguments'],
  'flatten-folders': ['home/edit/write-new-file', 'home/edit/path-accepted'],
  'normalize-paths': ['home/edit/path-accepted'],
  'write-appends': ['home/edit/write-replaces-file'],
  'replace-appends': ['home/edit/replace', 'home/edit/in-sequence'],
  'changes-not-in-sequence': ['home/edit/in-sequence'],
  'guess-base64': ['home/edit/write-utf8'],
  'lenient-base64': ['home/edit/write-invalid-base64'],
  'replace-pattern': ['home/edit/replace-literal'],
  'replace-first': ['home/edit/replace-two-positions'],
  'replace-count-apart': ['home/edit/replace-two-positions'],
  'replace-empty': ['home/edit/replace-empty-old-text'],
  'replace-ignores-case': ['home/edit/replace-exact'],
  'replace-strips-mark': ['home/edit/replace-keeps-byte-order-mark'],
  'replace-binary': ['home/edit/replace-not-text'],
  'delete-no-effect': ['home/edit/delete'],
  'delete-nothing': ['home/edit/delete-no-file'],
  'delete-entry': ['home/edit/delete-entry'],
  'never-delete-entry': ['home/edit/delete-entry-with-new-entry'],
  'move-copies': ['home/edit/move'],
  'move-one-path': ['home/edit/move-changed'],
  'move-over': ['home/edit/move-to-existing'],
  'move-same': ['home/edit/move-same-path'],
  'move-entry': ['home/edit/move-entry'],
  'move-type': ['home/edit/move-media-type'],
  'fetch-host-loose': ['home/edit/fetch-host-not-listed'],
  'fetch-any-port': ['home/edit/fetch-port'],
  'fetch-tells': ['home/edit/fetch-same-message'],
  'move-loose-path': ['home/edit/path-rules-of-move'],
  'restore-keeps-new-files': ['home/edit/restore-files'],
  'no-restored-from': ['home/edit/restore-record'],
  'restore-keeps-entry': ['home/edit/restore-entry'],
  'restore-title': ['home/edit/restore-keeps-title-and-capabilities'],
  'restore-ignores-title': ['home/edit/restore-with-title'],
  'restore-with-others': ['home/edit/restore-only-change'],
  'empty-version': ['home/edit/restore-no-effect', 'home/edit/no-effect'],
  'no-effect-index': ['home/edit/no-effect'],

  // artifact_edit: the fields, the paths and the limits
  'not-versioned': ['home/edit/title-only', 'home/edit/entry-change', 'home/edit/capabilities'],
  'title-ignored': ['home/edit/title-only'],
  'entry-ignored': ['home/edit/entry-change', 'home/edit/entry-not-there'],
  'capabilities-added': ['home/edit/capabilities'],
  'reject-unknown-capability': ['home/edit/unknown-capability'],
  'count-utf16': ['home/edit/title-rules', 'home/edit/message-rules'],
  'result-old-version': ['home/edit/result'],
  'partial': ['home/edit/all-or-none'],
  'wrong-index': ['home/edit/all-or-none', 'home/edit/replace-not-there'],
  'no-index': ['home/edit/replace-not-there', 'home/upload/unknown-identifier', 'home/edit/limit-file-bytes'],
  'last-writer-wins': ['home/edit/conflict', 'home/edit/conflict-unknown-version'],
  'conflict-own-base': ['home/edit/conflict'],
  'unknown-base-not-found': ['home/edit/conflict-unknown-version'],
  'race': ['home/edit/conflict-at-same-time'],
  'case-collision': ['home/edit/paths-different-by-case', 'home/create/invalid-file'],
  'ascii-case': ['home/edit/paths-different-by-case'],
  'file-and-folder': ['home/edit/file-and-folder', 'home/create/invalid-file'],
  'validity-each-change': ['home/edit/paths-after-last-change', 'home/errors/validity-after-last-change'],
  'no-inline-limit': ['home/edit/limit-inline-bytes', 'home/create/limit-inline-bytes'],
  'limit-encoded': ['home/edit/limit-inline-bytes-permitted'],
  'no-file-limit': ['home/edit/limit-files'],
  'replace-no-limit': ['home/edit/limit-file-bytes'],
  'no-artifact-limit': ['home/edit/limit-artifact-bytes'],

  // artifact_upload
  'no-tool:artifact_upload': ['home/upload/tool-is-there'],
  'upload-same': ['home/upload/different-links'],
  'upload-no-limit': ['home/upload/too-large', 'home/upload/too-large-for-artifact'],
  'no-empty-upload': ['home/upload/empty-file'],
  'put-again': ['home/upload/link-one-time'],
  'put-no-check': ['home/upload/incorrect-bytes'],
  'upload-again': ['home/upload/identifier-one-time', 'home/upload/identifier-two-times-in-one-edit', 'home/upload/identifier-two-times-in-one-create', 'home/upload/in-import'],
  'upload-no-check': ['home/upload/incorrect-bytes'],
  'upload-any-artifact': ['home/upload/for-one-artifact', 'home/upload/for-one-artifact-in-create'],
  'upload-tells-user': ['home/upload/other-user'],
  'upload-file-limit': ['home/upload/size-of-a-bundle'],
  'no-length-permitted': ['home/upload/no-length'],
  'no-length-uses-link': ['home/upload/no-length'],
  'failure-keeps-link': ['home/upload/link-after-failure'],
  'link-prefix': ['home/links/not-valid'],
  'create-no-limit': ['home/create/limit-files', 'home/create/limit-artifact-bytes'],
  'error-field': ['home/results/no-error-field'],
  'upload-any-user': ['home/upload/other-user'],

  // artifact_create and artifact_list
  'create-title': ['home/create/result'],
  'id-elsewhere': ['home/create/result'],
  'creator-is-editor': ['home/create/owner'],
  'create-two-versions': ['home/create/first-version'],
  'default-message-empty': ['home/create/default-message'],
  'capabilities-lost': ['home/create/capabilities'],
  'entry-is-first-file': ['home/create/default-entry'],
  'entry-never-necessary': ['home/create/entry-necessary'],
  'create-format-rule': ['home/create/format-not-listed'],
  'create-again': ['home/create/new-id-each-time'],
  'list-entry-type': ['home/list/item'],
  'list-by-creation': ['home/list/newest-change-first'],
  'query-ignored': ['home/list/query', 'home/list/query-no-result'],
  'query-case': ['home/list/query'],
  'query-pattern': ['home/list/query-is-text'],
  'list-first-title': ['home/list/current-title'],
  'list-overlap': ['home/list/pages'],
  'list-all': ['home/list/other-user'],

  // The form of the results, the tool list and the sequence of the checks
  'unknown-tool-result': ['home/tools/unknown-tool'],
  'no-structured': TOOLS.flatMap(tool => [`home/results/two-forms/${tool}`, `home/results/error-body/${tool}`]),
  'no-text': TOOLS.map(tool => `home/results/two-forms/${tool}`),
  'text-different': TOOLS.flatMap(tool => [`home/results/two-forms/${tool}`, `home/results/error-body/${tool}`]),
  'result-schema': [...TOOLS.map(tool => `home/results/error-body/${tool}`), 'home/results/every-result-of-the-run'],
  // A field that the published output schema makes mandatory is not there.
  ...Object.fromEntries(Object.entries({ describe: 'spec', read: 'updated', edit: 'updated', history: 'versions', export: 'size', create: 'spec', import: 'updated', list: 'items', upload: 'expires', render: 'parts_total' })
    .map(([tool, field]) => [`drop=artifact_${tool}=${field}`, [`home/results/schema/${tool}`]])),
  'warnings-wrong': ['home/results/schema/edit'],
  'loose-id': ['home/errors/exact-id'],
  'tell-forbidden': ['home/errors/not-visible'],
  'order:arguments-first': ['home/errors/order/not-found-first', 'home/errors/not-visible'],
  'order:arguments-before-unsupported': ['home/errors/order/unsupported-before-invalid-request', 'home/errors/order/unsupported-before-invalid-request-in-create'],
  'order:conflict-first': ['home/errors/order/unsupported-before-conflict', 'home/errors/order/invalid-request-before-conflict'],
  'order:conflict-last': ['home/errors/order/conflict-before-changes', 'home/errors/order/conflict-before-limits'],
  'order:validity-first': ['home/errors/order/changes-before-validity'],
  'code=unsupported=invalid_edit': ['home/errors/order/unsupported-before-invalid-edit', 'home/create/unknown-kind', 'home/create/unknown-kind-and-base'],
  'code=invalid_request=invalid_edit': ['home/edit/incorrect-change', 'home/edit/replace-empty-old-text', 'home/edit/restore-only-change', 'home/errors/order/invalid-request-before-invalid-edit', 'home/edit/nothing-to-do', 'home/edit/entry-invalid-path'],
  'unknown-op-unsupported': ['home/errors/order/unknown-op-is-not-unsupported', 'home/edit/incorrect-change'],
  'no-rule': ['home/errors/validity-rule', 'home/errors/entry-format-in-edit', 'home/create/entry-not-in-files', 'home/edit/entry-not-there'],
  'no-validity': ['home/errors/validity-rule', 'home/errors/entry-format-in-edit'],
  'strict-arguments': ['home/errors/unknown-arguments'],

  // artifact_render
  'render-no-item': ['home/render/each-listed-format'],
  'render-any-format': ['home/render/format-not-listed'],
  'render-empty-text': ['home/render/markdown-text'],
  'markdown-as-link': ['home/render/markdown-text'],
  'render-version': ['home/render/version'],
  'render-current': ['home/render/version'],
  'render-makes-version': ['home/render/no-version-made'],
  'render-no-notes': ['home/render/parts-of-deck'],
  'render-one-part': ['home/render/parts-of-deck', 'home/render/xlsx-markdown', 'home/render/pptx-markdown'],
  'render-from-zero': ['home/render/from-and-count'],
  'hidden-not-told': ['home/render/hidden-parts'],
  'render-clamps': ['home/render/from-after-last'],
  'render-not-png': ['home/render/image-link'],
  'render-4-3': ['home/render/slide-image-size'],
  'render-width-ignored': ['home/render/width'],
  'inline-media-type': ['home/render/inline-image'],
  'office-text': ['home/render/docx-markdown', 'home/render/xlsx-markdown', 'home/render/pptx-markdown', 'home/render/pdf-markdown'],
  'no-markdown-for-office': ['home/render/docx-markdown', 'home/render/pdf-markdown'],

  // A home that accepts what it must reject
  'accept=invalid_request': [
    'home/read/invalid-arguments', 'home/export/invalid-versions', 'home/edit/entry-invalid-path', 'home/edit/invalid-capabilities', 'home/edit/agent-rules', 'home/edit/nothing-to-do',
    'home/upload/invalid-arguments', 'home/upload/import-unknown-identifier', 'home/upload/import-one-argument', 'home/create/invalid-title', 'home/create/invalid-arguments',
    'home/create/base-of-standard-kind', 'home/list/invalid-arguments', 'home/render/invalid-arguments', ...ID_TOOLS.map(tool => `home/errors/no-id/${tool}`),
  ],
  'accept=invalid_edit': ['home/create/default-entry-not-there', 'home/edit/replace-not-there', 'home/edit/replace-no-file', 'home/edit/move-no-file', 'home/edit/fetch-incorrect-hash', 'home/upload/no-bytes', 'home/upload/unknown-identifier'],
  'accept=not_found': ['home/edit/restore-unknown-version', 'home/upload/unknown-artifact', ...ID_TOOLS.map(tool => `home/errors/unknown-id/${tool}`)],
  'accept=unsupported': ['home/create/fetch-host-not-listed', 'home/create/unknown-kind'],
};

// These faults need a home or a run with more than the default. Each item is a run of its own.
const KINDS_WITHOUT_BINARY = { document: ['text/markdown'], code: ['text/*'] };
const OFFICE_RENDER_TESTS = ['each-listed-format', 'markdown-text', 'version', 'unknown-version', 'invalid-arguments', 'no-version-made', 'from-after-last', 'from-and-count'].map(name => `home/render/${name}`).concat('home/results/two-forms/render', 'home/results/schema/render');
const SPECIAL = [
  { title: 'a role "viewer" and no permission to export', seed: { roles: { a: 'owner', b: 'viewer' }, noExport: true }, good: ['home/errors/forbidden', 'home/errors/export-not-permitted'], faults: { 'viewer-edits': ['home/errors/forbidden'], 'order:forbidden-last': ['home/errors/forbidden'], 'export-for-all': ['home/errors/export-not-permitted'] } },
  { title: 'an artifact that accepts no file changes', seed: { roles: { a: 'owner' }, editFiles: false }, good: ['home/errors/edit-files-false'], faults: { 'edit-files-ignored': ['home/errors/edit-files-false'] } },
  { title: 'links with a short life', home: { linkSeconds: 2 }, good: ['home/links/stops', 'home/links/export-stops', 'home/upload/link-stops', 'home/upload/unused-is-removed'], faults: { 'link-no-end': ['home/links/stops', 'home/links/export-stops', 'home/upload/link-stops'], 'accept=invalid_edit': ['home/upload/unused-is-removed'] } },
  { title: 'renders of the Office formats only', home: { officeRenders: true }, good: OFFICE_RENDER_TESTS, faults: {
    'render-no-item': ['home/render/each-listed-format'], 'office-text': ['home/render/markdown-text'], 'render-version': ['home/render/version'], 'render-makes-version': ['home/render/no-version-made'],
    'accept=not_found': ['home/render/unknown-version'], 'accept=invalid_request': ['home/render/invalid-arguments'], 'render-clamps': ['home/render/from-after-last'], 'render-from-zero': ['home/render/from-and-count'],
    'text-different': ['home/results/two-forms/render'], 'drop=artifact_render=parts_total': ['home/results/schema/render'],
  } },
  { title: 'a public artifact with two persons', seed: { roles: { a: 'owner', b: 'viewer' }, public: true }, good: ['home/access/user-id/form', 'home/access/user-id/one-for-each-person', 'home/access/user-id/not-without-sign-in'], faults: { 'user-id-of-artifact': ['home/access/user-id/one-for-each-person'], 'user-id-without-sign-in': ['home/access/user-id/not-without-sign-in'] } },
  { title: 'no renderer', home: { tools: MANDATORY.concat('artifact_create', 'artifact_upload') }, good: ['home/render/renders-needs-tool'], faults: { 'renders-with-no-tool': ['home/render/renders-needs-tool'] } },
  { title: 'an inline limit of one byte less than a file', home: { limits: { max_inline_bytes: 2000 } }, good: ['home/upload/larger-than-inline'], faults: { 'mangle-binary': ['home/upload/larger-than-inline', 'home/upload/in-create'] } },
];

// ---------------------------------------------------------------------------------------------

let tests = [];

async function run({ home: homeOptions = {}, bugs = [], only, seed, session = {} }) {
  const home = await startFakeHome({ ...homeOptions, bugs });
  try {
    const artifact = seed ? home.seed(seed) : undefined;
    const ctx = await createSession({ origin: home.origin, ...TOKENS, ...session, ...(artifact ? { artifact } : {}) });
    const selected = only ? tests.filter(item => only.includes(item.name)) : tests;
    const results = await runTests({ tests: selected, ctx, requirements: {} });
    return { results, invalidAccepted: home.invalidAccepted, setup: ctx.setup };
  } finally {
    await home.close();
  }
}

const brief = result => `${result.name}: ${result.status}. ${result.reason ?? ''} ${result.checks.filter(check => !check.ok).slice(0, 3).map(check => `${check.message} expected ${JSON.stringify(check.expected)}, got ${JSON.stringify(check.actual)}`).join(' | ')}`.slice(0, 1500);
const named = (results, status) => results.filter(result => result.status === status).map(result => result.name).sort();

before(async () => {
  clearTests();
  for (const name of FILES) await import(`../tests/home/${name}.mjs`);
  tests = registeredTests();
});
after(() => clearTests());

describe('the tests of the operations at a home with no fault', () => {
  let good;
  before(async () => { good = await run({}); });

  test('no test fails, and only the tests that need more than this home has do not decide', () => {
    assert.deepEqual(good.results.filter(result => result.status === 'fail').map(brief), []);
    assert.deepEqual(named(good.results, 'skip'), ['home/access/user-id/not-without-sign-in', 'home/errors/edit-files-false', 'home/errors/forbidden']);
    assert.deepEqual(named(good.results, 'untestable'), ['home/access/user-id/one-for-each-person', 'home/links/export-stops', 'home/links/stops', 'home/upload/link-stops', 'home/upload/unused-is-removed']);
  });

  test('each call that the home accepted agrees with the published input schema', () => {
    assert.deepEqual(good.invalidAccepted.map(item => [item.name, item.args, item.problems]), []);
  });

  test('the test of all results examined the calls of the other tests', () => {
    const result = good.results.find(item => item.name === 'home/results/every-result-of-the-run');
    const calls = Number(/^Of (\d+) tool results/.exec(result.checks[0].message)?.[1]);
    assert.ok(calls > 500, `It examined ${calls} results.`);
    assert.equal(good.results.at(-1).name, 'home/results/every-result-of-the-run');
  });

  test('the tests also pass in the legacy revision of MCP', async () => {
    const legacy = await run({ session: { revision: 'legacy' } });
    assert.deepEqual(legacy.results.filter(result => result.status === 'fail').map(brief), []);
  });
});

describe('the names and the preconditions', () => {
  test('each test has a name of its own, a design section and preconditions that the session knows', () => {
    assert.equal(new Set(tests.map(item => item.name)).size, tests.length);
    for (const item of tests) {
      assert.match(item.name, /^home\//);
      assert.ok(item.design, item.name);
      for (const need of item.needs) assert.ok(isKnownNeed(need), `${item.name}: ${need}`);
    }
  });
});

describe('homes with less than all tools and kinds', () => {
  test('with only the mandatory tools and --artifact, the tests edit that artifact and no test fails', async () => {
    const { results } = await run({ home: { tools: MANDATORY, kinds: KINDS_WITHOUT_BINARY }, seed: { roles: { a: 'owner' } } });
    assert.deepEqual(results.filter(result => result.status === 'fail').map(brief), []);
    const passed = named(results, 'pass');
    for (const name of ['home/edit/replace', 'home/edit/conflict', 'home/edit/restore-files', 'home/history/changed-paths', 'home/export/current-only', 'home/media-types/table', 'home/errors/order/conflict-before-changes']) assert.ok(passed.includes(name), `${name} passes`);
  });

  test('with only the mandatory tools and no artifact, the tests that need one are skipped', async () => {
    const { results } = await run({ home: { tools: MANDATORY, kinds: KINDS_WITHOUT_BINARY } });
    assert.deepEqual(results.filter(result => result.status === 'fail').map(brief), []);
    assert.ok(named(results, 'skip').includes('home/edit/replace'));
    assert.ok(named(results, 'pass').includes('home/errors/unknown-id/edit'));
  });

  for (const kind of ['page', 'slides', 'sheet', 'diagram', 'image', 'code']) {
    test(`with the kind "${kind}" only, no test fails`, async () => {
      const { results } = await run({ home: { kinds: { [kind]: ALL_KINDS[kind] } } });
      assert.deepEqual(results.filter(result => result.status === 'fail').map(brief), []);
    });
  }

  test('a home with no "limits" gets "untestable" for the tests of a limit, and not a pass', async () => {
    const { results } = await run({ home: { limits: { max_files: 'many', max_inline_bytes: null, max_file_bytes: undefined, max_artifact_bytes: -1 } }, only: tests.filter(item => /\/limit-/.test(item.name) && item.name !== 'home/history/limit').map(item => item.name) });
    for (const result of results) assert.equal(result.status, 'untestable', brief(result));
  });
});

describe('each fault makes its tests fail', () => {
  // A fault proves something only when a check of the test found it, and not when a step of the preparation stopped.
  const failedByCheck = result => result.status === 'fail' && result.checks.some(check => !check.ok && !/^The test (?:stopped|did not finish)/.test(check.message));

  test('each test is in the table', () => {
    const covered = new Set([...Object.values(FAULTS), ...SPECIAL.flatMap(special => Object.values(special.faults))].flat().concat('home/render/tool-is-there'));
    assert.deepEqual(tests.map(item => item.name).filter(name => !covered.has(name)), []);
  });

  test('a home that lists an Office format and has no artifact_render', async () => {
    const { results } = await run({ home: { tools: MANDATORY }, only: ['home/render/tool-is-there'] });
    assert.equal(results[0].status, 'fail', brief(results[0]));
  });

  for (const [fault, names] of Object.entries(FAULTS)) {
    test(`${fault}`, async () => {
      const { results } = await run({ bugs: [fault], only: names });
      assert.deepEqual(results.map(result => result.name).sort(), [...new Set(names)].sort(), 'the table has only names of tests');
      for (const result of results) assert.ok(failedByCheck(result), brief(result));
    });
  }

  for (const special of SPECIAL) {
    test(`at a home with ${special.title}`, async () => {
      const { results } = await run({ ...special, only: special.good });
      assert.equal(results.length, special.good.length);
      for (const result of results) assert.equal(result.status, 'pass', brief(result));
      for (const [fault, names] of Object.entries(special.faults)) {
        for (const result of (await run({ ...special, bugs: [fault], only: names })).results) assert.ok(failedByCheck(result), `${fault}: ${brief(result)}`);
      }
    });
  }
});
