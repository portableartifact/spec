// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// artifact_render (page "Operations").

import { FIXTURE_TEXT, deck, docx, pdf, pptx, xlsx } from '../../lib/fixtures.mjs';
import { TestStop } from '../../lib/runner.mjs';
import {
  call, describe, download, expectError, expectExpires, expectOtherOrigin, expectSuccess, isObject, marker, mustEdit, renderSubject, test, workspace, writeChange,
} from './support/operations.mjs';

const MARKDOWN = 'text/markdown';
const PNG = 'image/png';
const LONG = 180_000; // a renderer can be slow
const OFFICE = Object.freeze({
  document: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  sheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  slides: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
});

const render = (ctx, args) => call(ctx, 'artifact_render', args);
const textOf = body => body.items.map(item => item?.text ?? '').join('\n');

// The formats that a home lists for which the specification makes text/markdown mandatory.
function mandatoryFormats(ctx) {
  const has = (kind, type) => Array.isArray(ctx.kinds[kind]) && ctx.kinds[kind].includes(type);
  return [...Object.entries(OFFICE), ['file', 'application/pdf']].filter(([kind, type]) => has(kind, type));
}

/** Stops the test with `skip` when the descriptor does not list the format. */
function needFormat(descriptor, format) {
  if (!Array.isArray(descriptor.renders) || !descriptor.renders.includes(format)) throw new TestStop('skip', `"renders" of an artifact of the kind "${descriptor.kind}" does not have "${format}".`);
}

/** Checks the form of a success, and gives the body or null. */
async function rendered(ctx, t, args, what) {
  const body = expectSuccess(t, await render(ctx, args), what);
  if (body === null) return null;
  t.ok(Array.isArray(body.items), `${what}: the result has the list "items"`);
  t.ok(Number.isInteger(body.parts_total) && body.parts_total >= 0, `${what}: "parts_total" is the number of the parts. It is ${JSON.stringify(body.parts_total)}.`);
  return Array.isArray(body.items) ? body : null;
}

// A deck with three slides, or a TestStop.
async function newDeck(ctx, format) {
  if (!Array.isArray(ctx.kinds.slides) || !ctx.kinds.slides.includes('text/html')) throw new TestStop('skip', 'The home does not list the kind "slides" with the deck form.');
  const descriptor = await ctx.newArtifact({ kind: 'slides', files: [{ path: 'index.html', bytes: deck() }] });
  needFormat(descriptor, format);
  return descriptor;
}

/** An artifact that has more than one part in text/markdown: a deck, or an Office file that the home lists. */
async function manyParts(ctx) {
  const choices = [
    { kind: 'slides', type: 'text/html', path: 'index.html', bytes: deck, total: 3, second: FIXTURE_TEXT.deck[1].text },
    { kind: 'slides', type: OFFICE.slides, path: 'deck.pptx', bytes: pptx, total: FIXTURE_TEXT.pptx.length, second: FIXTURE_TEXT.pptx[1][1] },
    { kind: 'sheet', type: OFFICE.sheet, path: 'costs.xlsx', bytes: xlsx, total: FIXTURE_TEXT.xlsx.sheets.length, second: FIXTURE_TEXT.xlsx.sheets[1].rows[0][0] },
  ];
  for (const { kind, type, path, bytes, total, second } of choices) {
    if (!Array.isArray(ctx.kinds[kind]) || !ctx.kinds[kind].includes(type)) continue;
    const descriptor = await ctx.newArtifact({ kind, entry: path, files: [{ path, bytes: Buffer.from(bytes()) }] });
    if (Array.isArray(descriptor.renders) && descriptor.renders.includes(MARKDOWN)) return { id: descriptor.id, total, second };
  }
  throw new TestStop('skip', 'The home lists no format with more than one part for which a descriptor has "renders" with "text/markdown".');
}

async function imageBytes(ctx, item) {
  const answer = await download(ctx, item.url);
  if (answer.status !== 200) throw new Error(`The link of an image answered with status ${answer.status}. Expected 200.`);
  return Buffer.from(answer.bytes);
}

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = bytes => bytes.length > 24 && bytes.subarray(0, 8).equals(PNG_START);
const sizeOfPng = bytes => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });

// ---------------------------------------------------------------------------------------------

test('home/render/tool-is-there', 'A home that lists an Office format, or PDF for the kind "file", gives artifact_render', '7.6', [], async (ctx, t) => {
  const formats = mandatoryFormats(ctx);
  if (formats.length === 0) return t.skip('The home lists no Office format, and no PDF for the kind "file". Then artifact_render is optional.');
  t.ok(ctx.has('artifact_render'), `The home lists ${formats.map(([kind, type]) => `${type} for "${kind}"`).join(', ')}. Such a home MUST give the tool artifact_render.`);
});

test('home/render/renders-needs-tool', 'A descriptor has "renders" only when the home gives artifact_render', '4.2, 7.6', ['artifact'], async (ctx, t) => {
  const { renders } = await describe(ctx, (await workspace(ctx)).id);
  if (ctx.has('artifact_render')) t.ok(renders === undefined || Array.isArray(renders), '"renders" is absent or a list of media types');
  else t.ok(renders === undefined, 'The home does not list artifact_render, thus the descriptor has no "renders"');
});

test('home/render/each-listed-format', 'artifact_render gives a result for each format in "renders"', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const { id } = await renderSubject(ctx);
  const { renders = [] } = await describe(ctx, id);
  for (const format of renders.slice(0, 10)) {
    const body = await rendered(ctx, t, { id, format }, `The format ${format}`);
    if (body === null) continue;
    if (body.parts_total > 0) t.ok(body.items.length >= 1, `The format ${format}: there is a minimum of one item`);
    else t.equal(body.items, [], `The format ${format}: there is no part, thus "items" is empty`);
    for (const item of body.items) t.ok((typeof item?.text === 'string') !== (typeof item?.url === 'string'), `The format ${format}, part ${item?.part}: the item has "text" or "url"`);
  }
}, LONG);

test('home/render/format-not-listed', 'A "format" that is not in "renders" is unsupported', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await workspace(ctx);
  expectError(t, await render(ctx, { id: ws.id, format: 'application/x-conformance' }), 'unsupported', 'artifact_render with a format that no home gives');
  expectError(t, await render(ctx, { id: ws.id, format: 'application/x-conformance', from: 0 }), 'unsupported', 'artifact_render with such a format and an incorrect "from": the check for unsupported comes first');
});

test('home/render/markdown-text', 'text/markdown gives the text of the artifact in "text"', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx, MARKDOWN);
  const body = await rendered(ctx, t, { id: ws.id, format: MARKDOWN }, 'text/markdown');
  if (body === null) return;
  t.ok(body.items.length > 0 && body.items.every(item => typeof item?.text === 'string'), 'Each item has "text"');
  if (ws.text !== null) t.ok(textOf(body).includes(ws.text), 'The text has a text that is in the entry');
}, LONG);

test('home/render/version', 'artifact_render gives the version of the call, and the current version when the call names none', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx, undefined, { fresh: true });
  const { renders } = ws.descriptor;
  const format = renders.includes(MARKDOWN) ? MARKDOWN : renders[0];
  const first = ws.version;
  await mustEdit(ctx, ws, { changes: [{ op: 'write', path: ws.p('late.txt'), content: `${marker()}\n` }, ...(ws.other ? [await writeChange(ctx, ws.entry, Buffer.from(ws.other()), { id: ws.id })] : [])] });
  const now = await rendered(ctx, t, { id: ws.id, format }, 'With no "version"');
  const then = await rendered(ctx, t, { id: ws.id, format, version: first }, 'With the first version');
  if (now === null || then === null) return;
  t.equal(now.version, ws.version, 'With no "version", the result is for the current version');
  t.equal(then.version, first, 'With "version", the result is for that version');
  if (format === MARKDOWN && ws.text !== null && ws.other) t.ok(textOf(then).includes(ws.text) && !textOf(now).includes(ws.text), 'The text is that of the version');
}, LONG);

test('home/render/unknown-version', 'artifact_render of a version that is not there is not_found', '7, 7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx);
  const format = ws.descriptor.renders[0];
  expectError(t, await render(ctx, { id: ws.id, format, version: 'pa-no-such-version' }), 'not_found', 'artifact_render of a version that is not there');
});

test('home/render/invalid-arguments', 'An argument of artifact_render that is not there or has an incorrect format is invalid_request', '7.6, 7.7', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx);
  const format = ws.descriptor.renders[0];
  for (const [args, why] of [[{}, 'no "format"'], [{ format, from: 0 }, 'a "from" of 0'], [{ format, count: 0 }, 'a "count" of 0'], [{ format, width: -1 }, 'a "width" of -1'], [{ format, inline: 'yes' }, 'an "inline" that is text']]) {
    expectError(t, await render(ctx, { id: ws.id, ...args }), 'invalid_request', `artifact_render with ${why}`);
  }
});

test('home/render/no-version-made', 'artifact_render makes no version', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx);
  const format = ws.descriptor.renders[0];
  const before = (await describe(ctx, ws.id)).version;
  if ((await rendered(ctx, t, { id: ws.id, format }, `The format ${format}`)) === null) return;
  t.equal((await describe(ctx, ws.id)).version, before, 'The current version is as before');
}, LONG);

test('home/render/parts-of-deck', 'A deck has one part for each slide, with the notes of the slide', '7.6', ['render', 'create'], async (ctx, t) => {
  const { id } = await newDeck(ctx, MARKDOWN);
  const body = await rendered(ctx, t, { id, format: MARKDOWN }, 'text/markdown of a deck with three slides');
  if (body === null) return;
  t.equal(body.parts_total, 3, '"parts_total" is the number of the slides');
  for (const item of body.items) {
    const slide = FIXTURE_TEXT.deck[item.part - 1];
    t.ok(slide !== undefined && String(item.text).includes(slide.text), `Part ${item.part} has the text of slide ${item.part}`);
    if (slide?.notes) t.ok(String(item.text).includes(slide.notes), `Part ${item.part} has the notes of slide ${item.part}`);
  }
}, LONG);

test('home/render/from-and-count', '"from" and "count" select the parts, counted from 1', '7.6', ['render', 'create'], async (ctx, t) => {
  const { id, total, second } = await manyParts(ctx);
  const body = await rendered(ctx, t, { id, format: MARKDOWN, from: 2, count: 1 }, 'With "from": 2 and "count": 1');
  if (body !== null) {
    t.equal(body.items.map(item => item?.part), [2], 'The result has part 2 only');
    t.equal(body.parts_total, total, '"parts_total" is the number of all parts');
    t.ok(String(body.items[0]?.text).includes(second), 'Part 2 has the text of the second slide or worksheet');
  }
  const all = await rendered(ctx, t, { id, format: MARKDOWN }, 'With no "from"');
  if (all !== null) t.equal(all.items[0]?.part, 1, 'With no "from", the first part is 1');
}, LONG);

test('home/render/from-after-last', 'A "from" that is larger than "parts_total" gives an empty list', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx);
  const format = ws.descriptor.renders[0];
  const body = await rendered(ctx, t, { id: ws.id, format, from: 100_000 }, 'With "from": 100000');
  if (body !== null) t.equal(body.items, [], '"items" is empty');
}, LONG);

// ---------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------

test('home/render/image-link', 'image/png gives a PNG file at a download link that obeys the rules', '7, 7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx, PNG);
  const body = await rendered(ctx, t, { id: ws.id, format: PNG, count: 1 }, 'image/png');
  if (body === null) return;
  const item = body.items[0];
  t.ok(typeof item?.url === 'string', 'The item has "url"');
  if (typeof item?.url !== 'string') return;
  expectExpires(t, item, 'The link of the image');
  expectOtherOrigin(t, ctx, item.url, 'The link of the image');
  t.ok(isPng(await imageBytes(ctx, item)), 'The link gives a PNG file, with no sign-in');
}, LONG);

test('home/render/slide-image-size', 'The image of a slide has the proportions of the slide size', '7.6', ['render', 'create'], async (ctx, t) => {
  const { id } = await newDeck(ctx, PNG);
  const body = await rendered(ctx, t, { id, format: PNG, from: 1, count: 1 }, 'image/png of a slide of 1280 by 720');
  if (body === null || body.items.length === 0) return t.fail('The result has an item for the first slide.');
  const bytes = await imageBytes(ctx, body.items[0]);
  if (!isPng(bytes)) return t.fail('The link gives a PNG file.');
  const { width, height } = sizeOfPng(bytes);
  t.ok(Math.abs(width / height - 1280 / 720) < 0.01, `The image has the proportions 1280 by 720. It is ${width} by ${height}.`);
  if (body.items[0].width !== undefined) t.equal({ width: body.items[0].width, height: body.items[0].height }, { width, height }, '"width" and "height" of the item are the size of the image');
}, LONG);

test('home/render/width', '"width" sets the width of the image in pixels', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx, PNG);
  const body = await rendered(ctx, t, { id: ws.id, format: PNG, count: 1, width: 640 }, 'image/png with "width": 640');
  if (body === null || body.items.length === 0) return t.fail('The result has an item.');
  const bytes = await imageBytes(ctx, body.items[0]);
  if (!isPng(bytes)) return t.fail('The link gives a PNG file.');
  t.equal(sizeOfPng(bytes).width, 640, 'The image is 640 pixels wide');
}, LONG);

test('home/render/inline-image', 'With "inline": true, the result also has the image as an MCP image content block', '7.6', ['render', 'artifact'], async (ctx, t) => {
  const ws = await renderSubject(ctx, PNG);
  const result = await render(ctx, { id: ws.id, format: PNG, count: 1, inline: true });
  const body = expectSuccess(t, result, 'image/png with "inline": true');
  if (body === null) return;
  const images = (result.content ?? []).filter(block => isObject(block) && block.type === 'image');
  t.ok(Array.isArray(body.items) && typeof body.items[0]?.url === 'string', 'The item has "url" also with "inline": true');
  if (images.length === 0) return t.untestable('The result has no image content block. The home selects the maximum number of these blocks, so the suite cannot tell if it ignores "inline".');
  t.equal(images[0].mimeType, PNG, 'The block has the media type image/png');
  t.ok(isPng(Buffer.from(String(images[0].data), 'base64')), 'The block holds a PNG file');
}, LONG);

// ---------------------------------------------------------------------------------------------
// The formats for which text/markdown is mandatory
// ---------------------------------------------------------------------------------------------

async function officeMarkdown(ctx, t, kind, path, bytes, parts) {
  const descriptor = await ctx.newArtifact({ kind, entry: path, files: [{ path, bytes }] });
  t.ok(Array.isArray(descriptor.renders) && descriptor.renders.includes(MARKDOWN), `"renders" of an artifact with the entry ${path} has "text/markdown"`);
  const body = await rendered(ctx, t, { id: descriptor.id, format: MARKDOWN }, `text/markdown of ${path}`);
  if (body !== null && parts !== null) t.equal(body.parts_total, parts, `"parts_total" of ${path}`);
  return body;
}

test('home/render/docx-markdown', 'text/markdown of a .docx file gives its text', '7.6', ['render', 'create', `kind:document:${OFFICE.document}`], async (ctx, t) => {
  const body = await officeMarkdown(ctx, t, 'document', 'report.docx', docx(), null);
  if (body !== null) for (const line of FIXTURE_TEXT.docx) t.ok(textOf(body).includes(line), `The text has "${line}"`);
}, LONG);

test('home/render/xlsx-markdown', 'text/markdown of an .xlsx file has one part for each worksheet, and shows a formula as text', '7.6', ['render', 'create', `kind:sheet:${OFFICE.sheet}`], async (ctx, t) => {
  const { sheets } = FIXTURE_TEXT.xlsx;
  const body = await officeMarkdown(ctx, t, 'sheet', 'costs.xlsx', xlsx(), sheets.length);
  if (body === null) return;
  const part = number => String(body.items.find(item => item?.part === number)?.text);
  t.ok(part(1).includes('Paper') && part(1).includes('30'), 'Part 1 has the cells of the first worksheet');
  t.ok(part(1).includes(sheets[0].formula), `Part 1 shows the formula ${sheets[0].formula}`);
  t.ok(part(2).includes(sheets[1].rows[0][0]), 'Part 2 has the cells of the second worksheet');
}, LONG);

test('home/render/pptx-markdown', 'text/markdown of a .pptx file has one part for each slide', '7.6', ['render', 'create', `kind:slides:${OFFICE.slides}`], async (ctx, t) => {
  const body = await officeMarkdown(ctx, t, 'slides', 'deck.pptx', pptx(), FIXTURE_TEXT.pptx.length);
  if (body === null) return;
  FIXTURE_TEXT.pptx.forEach((lines, index) => {
    const text = String(body.items.find(item => item?.part === index + 1)?.text);
    for (const line of lines) t.ok(text.includes(line), `Part ${index + 1} has "${line}"`);
  });
}, LONG);

test('home/render/hidden-parts', 'A hidden worksheet and a hidden slide are parts, and their items have "hidden": true', '7.6', ['render', 'create'], async (ctx, t) => {
  const forms = [['sheet', OFFICE.sheet, 'costs.xlsx', xlsx({ hidden: [2] }), FIXTURE_TEXT.xlsx.sheets.length, 'worksheet'], ['slides', OFFICE.slides, 'deck.pptx', pptx({ hidden: [2] }), FIXTURE_TEXT.pptx.length, 'slide']]
    .filter(([kind, type]) => Array.isArray(ctx.kinds[kind]) && ctx.kinds[kind].includes(type));
  if (forms.length === 0) return t.skip('The home does not list the .xlsx or the .pptx format.');
  for (const [kind, , path, bytes, count, word] of forms) {
    const body = await officeMarkdown(ctx, t, kind, path, bytes, count);
    if (body === null || !Array.isArray(body.items)) continue;
    const item = number => body.items.find(entry => entry?.part === number);
    t.equal(item(2)?.hidden ?? null, true, `"hidden" in the item of the second ${word} of ${path}, which is hidden`);
    t.ok(item(1)?.hidden !== true, `The first ${word} of ${path} is not hidden, so its item does not have "hidden": true`);
  }
}, LONG);

test('home/render/pdf-markdown', 'text/markdown of a PDF file gives its text', '7.6', ['render', 'create', 'kind:file:application/pdf'], async (ctx, t) => {
  const body = await officeMarkdown(ctx, t, 'file', 'report.pdf', pdf(), 1);
  if (body !== null) t.ok(textOf(body).includes(FIXTURE_TEXT.pdf), `The text has "${FIXTURE_TEXT.pdf}"`);
}, LONG);
