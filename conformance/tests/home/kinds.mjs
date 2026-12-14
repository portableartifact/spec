// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of the kinds, their formats and the validity checks (pages "Kinds" and "Operations").
//
// The files come from fixtures/. A fixture that has `disputed` depends on a point that the specification does not
// decide: a home that gives a different answer for it makes the test untestable, and never makes it fail.

import { unzipSync } from 'fflate';

import { kindAccepts, makeBundle, mediaTypeOf, toBytes } from '../../lib/bundle.mjs';
import { buildFixture, fixtureApplies, listFixtures, loadFixture, OOXML_FORMATS, PERMITTED_ENTRY_TYPES } from '../../lib/fixtures.mjs';
import { defineTest } from '../../lib/runner.mjs';
import { call, casesOfRule, CONTENT_RULES, createFrom, download, expectRefusal, importBytes, isObject, judgeInvalid, must, onePerKind, unlistedFormats, writeItems } from './bundle.mjs';

const STANDARD_KINDS = ['page', 'document', 'slides', 'sheet', 'diagram', 'image', 'code', 'file'];
const LONG = 240_000;

/** The base formats of section 5: the fixtures that a home that lists the kind must accept. */
const BASE_FORMATS = {
  page: ['page/valid/basic'],
  document: ['document/valid/basic'],
  slides: ['slides/valid/basic'],
  sheet: ['sheet/valid/basic'],
  diagram: ['diagram/valid/basic'],
  image: ['image/valid/svg', 'image/valid/png'],
  code: ['code/valid/python'],
};

// ---------------------------------------------------------------------------------------------
// Home metadata
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/kinds/metadata/permitted-formats',
  title: '`kinds` of the home metadata lists only formats that the specification permits for each standard kind',
  design: '5 and 5.5',
  async run(ctx, t) {
    const listed = Object.keys(PERMITTED_ENTRY_TYPES).filter(kind => Object.hasOwn(ctx.kinds, kind));
    if (listed.length === 0) return t.skip('The home lists no standard kind that has a closed list of formats.');
    for (const kind of listed) {
      const types = ctx.kinds[kind];
      if (!t.ok(Array.isArray(types) && types.length > 0, `"${kind}" in \`kinds\` has a list of media types that is not empty.`)) continue;
      const other = types.filter(type => !PERMITTED_ENTRY_TYPES[kind].includes(type));
      t.equal(other, [], `"${kind}" in \`kinds\` has only these formats: ${PERMITTED_ENTRY_TYPES[kind].join(', ')}.`);
    }
    return undefined;
  },
});

defineTest({
  name: 'home/kinds/metadata/code-list',
  title: 'The list of the kind `code` in the home metadata is always ["text/*"]',
  design: '14',
  needs: ['kind:code'],
  async run(ctx, t) {
    t.equal(ctx.kinds.code, ['text/*'], '"code" in `kinds` is ["text/*"] (page "Kinds").');
  },
});

// ---------------------------------------------------------------------------------------------
// Files that a home must accept
// ---------------------------------------------------------------------------------------------

for (const [kind, names] of Object.entries(BASE_FORMATS)) {
  defineTest({
    name: `home/kinds/base-format/${kind}`,
    title: `A home that lists the kind \`${kind}\` accepts its base format`,
    design: '5',
    needs: ['user', 'create', `kind:${kind}`],
    async run(ctx, t) {
      for (const name of names) {
        const fixture = await loadFixture(name);
        t.ok(kindAccepts(ctx.kinds, kind, fixture.entry_type), `The home lists ${fixture.entry_type} for "${kind}" in its home metadata.`);
        const got = await createFrom(ctx, fixture);
        t.ok(got.ok, `${name}: expected a new artifact. The home answered with ${got.summary}.`);
      }
    },
  });
}

const KINDS_WITH_FIXTURES = [...STANDARD_KINDS, 'custom'];
for (const group of KINDS_WITH_FIXTURES) {
  defineTest({
    name: `home/kinds/accepts/${group}`,
    title: group === 'custom'
      ? 'The home accepts each valid artifact of a custom kind that it lists'
      : `The home accepts each valid artifact of the kind \`${group}\`, and does not refuse its content for a reason that is not in the closed list`,
    design: '5.1',
    needs: ['user', 'create'],
    timeoutMs: LONG,
    async run(ctx, t) {
      const cases = (await listFixtures({ group, expect: 'valid' })).map(buildFixture).filter(item => fixtureApplies(item, ctx.kinds).applies);
      if (cases.length === 0) return t.skip(`No valid fixture of "${group}" applies to the kinds and formats of this home.`);
      const open = [];
      for (const { name } of cases) {
        const fixture = await loadFixture(name);
        const got = await createFrom(ctx, fixture);
        if (got.ok) {
          t.ok(got.body.kind === fixture.kind && got.body.entry === fixture.entry, `${name}: the new artifact has the kind "${fixture.kind}" and the entry "${fixture.entry}".`);
          if (fixture.recommended_warning && !(Array.isArray(got.body.warnings) && got.body.warnings.length > 0)) {
            t.note(`${name}: the result has no warning. The specification recommends one when a page or a deck refers to an address on a different origin (page "Kinds").`);
          }
        } else if (fixture.disputed) {
          open.push(`${name}: the home answered with ${got.summary}. ${fixture.disputed}`);
        } else if (fixture.kind.includes('/') && got.rule === 'K-CUSTOM-1') {
          open.push(`${name}: the home answered with ${got.summary}. The home publishes the checks of its custom kinds, and the suite does not know them.`);
        } else {
          t.fail(`${name}: ${fixture.what} Expected a new artifact (page "Kinds"). The home answered with ${got.summary}.`);
        }
      }
      if (open.length > 0) t.untestable(open.join(' '));
      return undefined;
    },
  });
}

defineTest({
  name: 'home/kinds/accepts/custom-kind-with-listed-base',
  title: 'A new artifact of a custom kind with `base` keeps `kind` and `base`, at a home that lists only the base kind',
  design: '15',
  needs: ['user', 'create', 'kind:page'],
  async run(ctx, t) {
    const fixture = await loadFixture('page/valid/basic');
    const got = await createFrom(ctx, { ...fixture, kind: 'example.invalid/not-a-kind', base: 'page' });
    if (!t.ok(got.ok, `Expected a new artifact: a home that lists the base kind MUST accept the custom kind (page "Kinds", "A custom kind with \`base\`"). The home answered with ${got.summary}.`)) return undefined;
    t.equal(got.body.kind, 'example.invalid/not-a-kind', '`kind` is the custom kind.');
    t.equal(got.body.base, 'page', '`base` is "page".');
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// Kinds and formats that the home does not list
// ---------------------------------------------------------------------------------------------

const PLAIN = { title: 'Conformance suite: not listed', entry: 'index.html', files: [{ path: 'index.html', bytes: toBytes('<!doctype html>\n<title>Test</title>\n<p>Test</p>\n') }] };

const refusedKind = (name, title, design, what, kind, base) => defineTest({
  name: `home/kinds/unsupported/${name}`,
  title,
  design,
  needs: ['user', 'create'],
  async run(ctx, t) {
    const got = await createFrom(ctx, { ...PLAIN, kind, base });
    expectRefusal(t, got, { codes: ['unsupported'], what, design });
  },
});
refusedKind('custom-kind', 'artifact_create of a custom kind that the home does not list is `unsupported`', '5.5', 'artifact_create with the kind "example.invalid/not-a-kind" and no `base`.', 'example.invalid/not-a-kind');
refusedKind('custom-kind-and-base', 'artifact_create of a custom kind is `unsupported` when the home lists neither the kind nor its base kind', '15', 'artifact_create with the kind "example.invalid/not-a-kind" and the base "not-a-standard-kind".', 'example.invalid/not-a-kind', 'not-a-standard-kind');
refusedKind('unknown-word', 'artifact_create of a kind that this version does not define and the home does not list is `unsupported`', '5.5', 'artifact_create with the kind "not-a-standard-kind".', 'not-a-standard-kind');

defineTest({
  name: 'home/kinds/unsupported/format',
  title: 'artifact_create of a format that the home does not list for the kind is `unsupported`',
  design: '5.5',
  needs: ['user', 'create'],
  timeoutMs: LONG,
  async run(ctx, t) {
    const cases = await unlistedFormats(ctx);
    if (cases.length === 0) return t.skip('The home lists each format that the suite has for its kinds.');
    for (const fixture of cases) {
      expectRefusal(t, await createFrom(ctx, fixture), { codes: ['unsupported'], what: `${fixture.name}: artifact_create of the kind "${fixture.kind}" with the entry "${fixture.entry}" (${fixture.entry_type}), which the home does not list.`, design: '5.5 and 7.7' });
    }
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// The validity checks: artifact_create
// ---------------------------------------------------------------------------------------------

for (const rule of CONTENT_RULES) {
  defineTest({
    name: `home/kinds/check/${rule.toLowerCase()}`,
    title: `artifact_create of files that fail the check ${rule} is \`invalid_edit\` with that rule`,
    design: '5.1',
    needs: ['user', 'create'],
    timeoutMs: LONG,
    async run(ctx, t) {
      const cases = await casesOfRule(ctx, rule, 'create');
      if (cases.length === 0) return t.skip(`No fixture for ${rule} applies to the kinds and formats of this home.`);
      const open = [];
      for (const fixture of cases) {
        const got = await createFrom(ctx, fixture);
        judgeInvalid(t, got, fixture, 'invalid_edit', open);
      }
      if (open.length > 0) t.untestable(open.join(' '));
      return undefined;
    },
  });
}

// ---------------------------------------------------------------------------------------------
// The validity checks: artifact_edit
// ---------------------------------------------------------------------------------------------

const CUSTOM_STARTS = { 'com.example/motion': 'custom/valid/motion-base-page' };

/** A valid artifact of the kind of an invalid fixture, from which an edit goes to that fixture. */
async function startFor(ctx, fixture) {
  if (fixture.start_entry) return { ...fixture, entry: fixture.start_entry };
  if (CUSTOM_STARTS[fixture.kind]) return loadFixture(CUSTOM_STARTS[fixture.kind]);
  if (fixture.kind === 'file' || BASE_FORMATS[fixture.kind] === undefined) {
    const names = (await listFixtures({ kind: fixture.kind, expect: 'valid' })).filter(name => fixtureApplies(buildFixture(name), ctx.kinds).applies);
    return names.length > 0 ? loadFixture(names[0]) : null;
  }
  return loadFixture(BASE_FORMATS[fixture.kind][0]);
}

/** The arguments of an edit that makes the files and the entry of `from` equal to those of `to`. */
async function editBetween(ctx, from, to) {
  const before = new Map(from.files.map(file => [file.path, Buffer.from(file.bytes)]));
  const write = to.files.filter(file => !before.has(file.path) || Buffer.compare(before.get(file.path), Buffer.from(file.bytes)) !== 0);
  const changes = (await writeItems(ctx, write)).map(item => ({ op: 'write', ...item }));
  for (const path of before.keys()) if (!to.files.some(file => file.path === path)) changes.push({ op: 'delete', path });
  return { ...(changes.length > 0 ? { changes } : {}), ...(from.entry !== to.entry ? { entry: to.entry } : {}) };
}

async function editInto(ctx, start, fixture) {
  const made = must(await createFrom(ctx, start), `artifact_create of the valid start of ${fixture.name}`);
  return call(ctx, 'artifact_edit', { id: made.id, base_version: made.version, message: 'An edit that is not valid', ...(await editBetween(ctx, start, fixture)) });
}

for (const rule of ['K-ENTRY-1', 'K-ENTRY-2', ...CONTENT_RULES.filter(item => item !== 'K-ENTRY-1')]) {
  defineTest({
    name: `home/kinds/check-on-edit/${rule.toLowerCase()}`,
    title: `An edit whose result fails the check ${rule} is \`invalid_edit\` with that rule`,
    design: '5.1',
    needs: ['user', 'create'],
    timeoutMs: LONG,
    async run(ctx, t) {
      // For K-ENTRY-1 and K-ENTRY-2 only a fixture with `start_entry` tests the rule: the edit sets only `entry`.
      const only = ['K-ENTRY-1', 'K-ENTRY-2'].includes(rule);
      const usable = [];
      for (const fixture of (await casesOfRule(ctx, rule, 'create')).filter(item => !only || item.start_entry)) {
        const start = await startFor(ctx, fixture);
        const entry = start?.files.find(file => file.path === start.entry);
        if (entry && kindAccepts(ctx.kinds, start.kind, mediaTypeOf(entry.path, entry.bytes))) usable.push({ kind: fixture.kind, fixture, start });
      }
      const cases = onePerKind(usable);
      if (cases.length === 0) return t.skip(`No fixture for an edit that fails ${rule} applies to the kinds and formats of this home.`);
      const open = [];
      for (const { fixture, start } of cases) judgeInvalid(t, await editInto(ctx, start, fixture), fixture, 'invalid_edit', open);
      if (open.length > 0) t.untestable(open.join(' '));
      return undefined;
    },
  });
}

// ---------------------------------------------------------------------------------------------
// The validity checks: restore
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/bundle/import/previous-version-not-valid',
  title: 'The home imports a bundle in which a previous version fails a validity check: it keeps the record and not the files of that version',
  design: '10',
  needs: ['user', 'import', 'upload'],
  async run(ctx, t) {
    const pairs = [['sheet', 'sheet/valid/basic', 'sheet/invalid/K-SHEET-1-short-record'], ['slides', 'slides/valid/basic', 'slides/invalid/K-SLIDES-2-duplicate-id'], ['page', 'page/valid/basic', 'page/invalid/K-TEXT-1-invalid-byte'], ['document', 'document/valid/basic', 'document/invalid/K-TEXT-1-windows-1252']];
    const pair = pairs.find(([kind]) => Object.hasOwn(ctx.kinds, kind));
    if (pair === undefined) return t.skip('The home lists none of the kinds sheet, slides, page and document.');
    const [good, bad] = [await loadFixture(pair[1]), await loadFixture(pair[2])];
    const got = await importBytes(ctx, makeBundle(good, { previous: [{ files: bad.files }] }).bytes);
    if (!t.ok(got.ok, `A home must not reject a bundle because the files of a previous version fail ${bad.expect}. The home answered with ${got.summary}.`)) return undefined;
    const { id, version } = got.body;
    const history = must(await call(ctx, 'artifact_history', { id }), 'artifact_history');
    t.ok((history.versions ?? []).some(record => record?.version === 'v1'), 'The history has the record of the previous version.');
    expectRefusal(t, await call(ctx, 'artifact_read', { id, version: 'v1' }), { codes: ['not_found'], what: 'artifact_read of the previous version whose files fail the check.', design: '10' });
    return expectRefusal(t, await call(ctx, 'artifact_edit', { id, base_version: version, message: 'Restore the version that is not valid', changes: [{ op: 'restore', version: 'v1' }] }), { codes: ['not_found'], what: 'A `restore` of that version.', design: '10' });
  },
});

// ---------------------------------------------------------------------------------------------
// Rules of single kinds
// ---------------------------------------------------------------------------------------------

const XLSX = OOXML_FORMATS.xlsx.mediaType;

defineTest({
  name: 'home/kinds/csv-to-xlsx-without-formulas',
  title: 'An .xlsx file that the home makes from a CSV file has text and numbers, and no formula',
  design: '5.2',
  needs: ['user', 'create', 'render', 'kind:sheet:text/csv'],
  async run(ctx, t) {
    const fixture = await loadFixture('sheet/valid/formula-like-cells');
    const made = must(await createFrom(ctx, fixture), 'artifact_create');
    const descriptor = must(await call(ctx, 'artifact_describe', { id: made.id }), 'artifact_describe');
    if (!descriptor.renders?.includes(XLSX)) return t.skip('`renders` of a CSV artifact does not have the .xlsx media type, so this home makes no .xlsx file from CSV.');
    const got = must(await call(ctx, 'artifact_render', { id: made.id, format: XLSX }), 'artifact_render');
    const link = got.items?.find(item => typeof item?.url === 'string')?.url;
    const response = await download(ctx, link, { what: 'The link of the .xlsx file' });
    if (response.status !== 200) throw new Error(`The link of the .xlsx file answered with status ${response.status}. Expected 200.`);
    const parts = unzipSync(new Uint8Array(response.bytes), { filter: file => /^xl\/(worksheets\/.*\.xml|calcChain\.xml)$/.test(file.name) && file.originalSize < 16 * 1024 * 1024 });
    const sheets = Object.entries(parts).filter(([name]) => name.startsWith('xl/worksheets/'));
    if (!t.ok(sheets.length > 0, 'The .xlsx file has a worksheet.')) return undefined;
    for (const [name, bytes] of sheets) t.ok(!/<(?:[A-Za-z0-9]+:)?f[\s/>]/.test(Buffer.from(bytes).toString('utf8')), `"${name}" has no formula element. The CSV file has cells that look like formulas, and each of them is text.`);
    return undefined;
  },
});

const CUSTOM_RENDERS = ['image/png', 'application/pdf', 'text/markdown'];

defineTest({
  name: 'home/kinds/custom-kind-without-base-has-a-render',
  title: 'A home that hosts a custom kind without `base` provides artifact_render for it, with an image, a PDF file or Markdown',
  design: '5.3',
  needs: ['user'],
  async run(ctx, t) {
    const kinds = Object.keys(ctx.kinds).filter(kind => kind.includes('/'));
    if (kinds.length === 0) return t.skip('The home lists no custom kind.');
    let descriptor = null;
    if (ctx.givenArtifact) {
      const got = await call(ctx, 'artifact_describe', { id: ctx.givenArtifact });
      if (got.ok && String(got.body.kind).includes('/') && got.body.base === undefined) descriptor = got.body;
    }
    const fixture = await loadFixture('custom/valid/whiteboard-no-base');
    if (descriptor === null && ctx.has('artifact_create') && fixtureApplies(fixture, ctx.kinds).applies) {
      const got = await createFrom(ctx, fixture);
      if (got.ok) descriptor = must(await call(ctx, 'artifact_describe', { id: got.body.id }), 'artifact_describe');
    }
    if (descriptor === null) return t.untestable(`The home metadata does not tell if a custom kind (${kinds.slice(0, 5).join(', ')}) has a base kind, and the suite cannot make an artifact of one. Give an artifact of a custom kind without \`base\` with --artifact <id>.`);
    t.ok(ctx.has('artifact_render'), 'The home lists the tool artifact_render.');
    t.ok(Array.isArray(descriptor.renders) && descriptor.renders.some(type => CUSTOM_RENDERS.includes(type)), `\`renders\` of the artifact has a minimum of one of ${CUSTOM_RENDERS.join(', ')}.`);
    return undefined;
  },
});

defineTest({
  name: 'home/kinds/warnings-form',
  title: 'Each item of `warnings` has `code` and `message`, and `path` when it is there is a path of the artifact',
  design: '5.1',
  needs: ['user', 'create', 'kind:page'],
  async run(ctx, t) {
    const got = must(await createFrom(ctx, await loadFixture('page/valid/cross-origin-address')), 'artifact_create of a page that refers to a different origin');
    if (got.warnings === undefined) return t.untestable('The home gave no warning for a page that refers to an address on a different origin. A warning is optional, so there is none to examine.');
    if (!t.ok(Array.isArray(got.warnings), '`warnings` is a list.')) return undefined;
    if (got.warnings.length === 0) return t.untestable('The home gave an empty list of warnings. A warning is optional, so there is none to examine.');
    for (const item of got.warnings) {
      t.ok(isObject(item) && typeof item.code === 'string' && item.code !== '' && typeof item.message === 'string' && item.message !== '', 'The warning has `code` and `message`.');
      if (item?.path !== undefined) t.ok(got.files?.some(file => file.path === item.path), '`path` of the warning is a file of the artifact.');
    }
    return undefined;
  },
});
