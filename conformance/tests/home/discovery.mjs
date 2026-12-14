// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Home tests: the home metadata (page "Addresses and discovery"), the address of an artifact, and the rule that an artifact
// that is not there and an artifact that the caller cannot see get the same response.
//
// The specification says that the address rules of the page "Addresses and discovery" stay in force (page "Addresses and discovery"), thus
// a message here can name that page.
//
// The helpers that this file exports are also for mcp.mjs and signin.mjs. They register no test.

import { randomInt } from 'node:crypto';

import { headerList, isRedirect, parseContentType, parseCsp, request, sameResponse } from '../../lib/http.mjs';
import { defineTest, stopAsSkip, stopAsUntestable } from '../../lib/runner.mjs';
import { validateDocument } from '../../lib/schemas.mjs';
import { toolFailure, usableAddress, WELL_KNOWN_PATH } from '../../lib/session.mjs';

export const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';
const REQUIRED_FIELDS = ['spec_versions', 'name', 'mcp', 'artifacts', 'kinds', 'limits'];
const REQUIRED_LIMITS = ['max_files', 'max_file_bytes', 'max_artifact_bytes', 'max_inline_bytes'];
const MIN_PAGE_FILE_BYTES = 10485760;
// Design section 5: the base format of each standard kind. "image" has two. "file" has none.
const BASE_FORMATS = {
  page: ['text/html'],
  document: ['text/markdown'],
  slides: ['text/html'],
  sheet: ['text/csv'],
  diagram: ['application/vnd.mermaid'],
  image: ['image/svg+xml', 'image/png'],
};
// Small valid artifacts. The suite uses the first one whose format the home lists.
const SMALL_ARTIFACTS = [
  { kind: 'page', path: 'index.html', type: 'text/html', text: '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Conformance</title></head>\n<body><p>Made by the conformance suite.</p></body>\n</html>\n' },
  { kind: 'document', path: 'document.md', type: 'text/markdown', text: '# Conformance\n\nMade by the conformance suite.\n' },
  { kind: 'code', path: 'main.py', type: 'text/*', text: 'print("Made by the conformance suite.")\n' },
  { kind: 'sheet', path: 'table.csv', type: 'text/csv', text: 'name,value\na,1\n' },
  { kind: 'diagram', path: 'diagram.mmd', type: 'application/vnd.mermaid', text: 'flowchart LR\n  a --> b\n' },
  { kind: 'image', path: 'image.svg', type: 'image/svg+xml', text: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>\n' },
];
const MAX_RETRY_WAIT_S = 15;
const MAX_PAGE_SCAN = 512 * 1024;

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A value from a home, for a message: JSON, with no control characters and a limit. */
export function show(value, max = 200) {
  let text;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    return '(a value with too many levels)';
  }
  text = text.replace(/[\u007f-\u009f]/g, ' ');
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Runs `send` again when the answer is HTTP 429 with a short Retry-After. An answer that is still 429 says
 * nothing about the rule of a test, so the test becomes untestable.
 */
export async function withRetry(send) {
  for (let attempt = 0; ; attempt += 1) {
    const answer = await send();
    const status = answer.http?.status ?? answer.status;
    if (status !== 429) return answer;
    const headers = answer.http?.headers ?? answer.headers;
    const value = headers?.get('retry-after') ?? '';
    const wait = /^[0-9]{1,6}$/.test(value.trim()) ? Number(value) : Number.NaN;
    if (attempt >= 2 || !(wait <= MAX_RETRY_WAIT_S)) stopAsUntestable('The home answered with HTTP 429 (a rate limit), so the suite got no answer to examine. Run this test again later.');
    await new Promise(resolve => setTimeout(resolve, Math.max(wait, 0.2) * 1000));
  }
}

/** An id with the same form as `id`, for an artifact that is not there. With no id: a made-up one below `artifacts`. */
export function madeUpId(ctx, id = null) {
  const start = typeof ctx.metadata.artifacts === 'string' ? ctx.metadata.artifacts : `${ctx.origin}/`;
  const letters = length => Array.from({ length }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[randomInt(36)]).join('');
  if (typeof id !== 'string' || !id.startsWith(start) || id.length === start.length) return `${start}conformance-${letters(16)}`;
  const tail = id.slice(start.length);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const changed = tail.replace(/%[0-9A-Fa-f]{2}|[A-Za-z0-9]/g, char => {
      if (char.length > 1) return char;
      if (/[0-9]/.test(char)) return String(randomInt(10));
      // A letter of a hexadecimal value stays one.
      const from = /^[0-9a-f%/_.-]+$/i.test(tail) ? 'abcdef' : 'abcdefghijklmnopqrstuvwxyz';
      const next = from[randomInt(from.length)];
      return char === char.toUpperCase() ? next.toUpperCase() : next;
    });
    // A short id has few values, and one of them can be a different artifact of this home.
    if (changed !== tail && tail.replace(/[^A-Za-z0-9]/g, '').length >= 8) return `${start}${changed}`;
  }
  return `${start}conformance-${letters(16)}`;
}

// The artifact that the tests of these files read. They do not change it, so one for a run is enough.
// `ctx.artifacts` is one list for the full run, in each view of the context.
const ownArtifacts = new WeakMap();

/** Makes an artifact for a test. When the home does not make one, the test is untestable: it is about a different rule. */
export async function makeSmallArtifact(ctx) {
  const choice = SMALL_ARTIFACTS.find(item => Array.isArray(ctx.kinds[item.kind]) && ctx.kinds[item.kind].includes(item.type));
  if (choice === undefined) stopAsSkip('The home lists no standard kind with a text format for which the suite has a small artifact.');
  try {
    return await ctx.newArtifact({ kind: choice.kind, entry: choice.path, files: [{ path: choice.path, text: choice.text }] });
  } catch (error) {
    if (error?.name !== 'ArtifactSetupError') throw error;
    return stopAsUntestable(`The suite has no artifact for this test. ${error.message}`);
  }
}

/** The descriptor of an artifact that user a can read: one that the suite makes, or the one of --artifact. */
export async function readableArtifact(ctx) {
  if (!ctx.has('artifact_create')) {
    if (ctx.givenArtifact === null) stopAsSkip('The home does not list the tool artifact_create, and the run has no --artifact <id>.');
    const result = await withRetry(() => ctx.mcp('a', ctx.revision).callTool('artifact_describe', { id: ctx.givenArtifact }));
    const failure = toolFailure(result);
    if (failure !== null || !isObject(result.structured) || typeof result.structured.id !== 'string') stopAsUntestable(`User a cannot describe the artifact of --artifact: ${failure?.summary ?? 'the result is not a descriptor'}.`);
    return result.structured;
  }
  if (!ownArtifacts.has(ctx.artifacts)) {
    const making = makeSmallArtifact(ctx);
    ownArtifacts.set(ctx.artifacts, making);
    making.catch(() => ownArtifacts.delete(ctx.artifacts));
  }
  return ownArtifacts.get(ctx.artifacts);
}

/** GET of the address of an artifact with no credential. An address that is not on the origin of the home is not used. */
export async function openAddress(ctx, id, accept) {
  let url;
  try {
    url = usableAddress(id, ctx.origin);
  } catch (error) {
    return stopAsUntestable(`The suite does not open the id that the home gave: ${error.message}.`);
  }
  if (url.origin !== ctx.origin) stopAsUntestable(`The id that the home gave is on the origin ${url.origin}, and the home is ${ctx.origin}. The suite does not open it.`);
  return withRetry(() => request(url, { headers: { accept } }));
}

const openDescriptor = (ctx, id) => openAddress(ctx, id, DESCRIPTOR_TYPE);
const openPage = (ctx, id) => openAddress(ctx, id, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8');

/**
 * An artifact of user a that a caller who did not sign in cannot see, and an id that is not there.
 * The test is untestable when the home makes each artifact public.
 */
export async function hiddenArtifact(ctx) {
  const artifact = await readableArtifact(ctx);
  const answer = await openDescriptor(ctx, artifact.id);
  if (answer.status === 200) stopAsUntestable('A caller who did not sign in gets the descriptor of the artifact that the suite uses. Thus the artifact is public, and the suite has no hidden artifact to compare.');
  return { id: artifact.id, version: typeof artifact.version === 'string' ? artifact.version : 'v1', missingId: madeUpId(ctx, artifact.id), descriptor: answer };
}

/** An artifact that a caller who did not sign in can see. Sharing is in the interface of the home, so --artifact gives it. */
export async function publicArtifact(ctx) {
  const ids = ctx.givenArtifact === null ? [] : [ctx.givenArtifact];
  if (ids.length === 0 && ctx.hasUser('a') && ctx.has('artifact_create')) ids.push((await readableArtifact(ctx)).id);
  for (const id of ids) {
    const descriptor = await openDescriptor(ctx, id);
    const page = await openPage(ctx, id);
    if (descriptor.status === 200 || alternateLinks(page).length > 0) return { id, descriptor, page };
  }
  return stopAsSkip('The run has no artifact that a caller who did not sign in can see. An owner makes an artifact public in the interface of the home. Give the id of a public artifact with --artifact <id>.');
}

// ---------------------------------------------------------------------------------------------
// "The same response"
// ---------------------------------------------------------------------------------------------

function escapeHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Puts one word in place of each form of the address that was asked.
function withoutAddress(text, id) {
  const url = new URL(id);
  const last = url.pathname.split('/').filter(part => part !== '').pop() ?? url.pathname;
  const forms = new Set();
  for (const form of [id, url.pathname, last]) {
    if (form.length < 4) continue;
    for (const written of [form, encodeURIComponent(form), encodeURIComponent(encodeURIComponent(form)), JSON.stringify(form).slice(1, -1), escapeHtml(form), form.replaceAll('/', '\\/')]) forms.add(written);
  }
  let out = text;
  for (const form of [...forms].sort((a, b) => b.length - a.length)) out = out.replaceAll(form, '{address}');
  return out;
}

const words = text => text.split(/([A-Za-z0-9+/_=-]+)/);

// True when `other` is `first`, apart from the words that also changed between two answers to one address.
function sameApartFromChanges(first, again, other) {
  const [a, b, c] = [words(first), words(again), words(other)];
  if (a.length !== b.length || a.length !== c.length) return false;
  return a.every((word, index) => word === c[index] || (index % 2 === 1 && word !== b[index] && word.length === c[index].length));
}

function partsOf(answer, id) {
  const headers = new Map();
  for (const [name, value] of answer.headers.entries()) headers.set(name, withoutAddress(name === 'set-cookie' ? answer.headers.getSetCookie().join('\n') : value, id));
  return { status: answer.status, headers, body: withoutAddress(new TextDecoder('utf-8').decode(answer.bytes), id) };
}

/**
 * Compares the answer for a hidden artifact with the answer for one that is not there.
 * `first` and `again` are two answers for the hidden one: a part that changes between them (the nonce of a policy,
 * the identifier of a request) changes for each request, and it is not a difference.
 * Each answer is { status, headers, bytes }. -> { same, differences, note }
 */
export function compareAnswers({ first, again, missing, id, missingId }) {
  const strict = sameResponse(first, missing);
  if (strict.same) return { same: true, differences: [], note: null };
  const toAnswer = parts => ({ status: parts.status, headers: new Headers([...parts.headers].map(([name, value]) => [name, value.replace(/[^\x20-\x7e]/g, ' ')])), body: parts.body });
  const one = partsOf(first, id);
  const two = partsOf(again, id);
  const other = partsOf(missing, missingId);
  const plain = sameResponse(toAnswer(one), toAnswer(other));
  if (plain.same) return { same: true, differences: [], note: 'The two responses are the same, apart from the address that the request had. A caller learns nothing from that.' };
  let changes = 0;
  const merged = { status: other.status, headers: new Map(), body: other.body };
  if (sameApartFromChanges(one.body, two.body, other.body)) {
    if (one.body !== other.body) changes += 1;
    merged.body = one.body;
  }
  for (const [name, value] of other.headers) {
    const left = one.headers.get(name);
    const right = two.headers.get(name);
    const same = left !== undefined && right !== undefined && sameApartFromChanges(left, right, value);
    if (same && left !== value) changes += 1;
    merged.headers.set(name, same ? left : value);
  }
  const rest = sameResponse(toAnswer(one), toAnswer(merged));
  return {
    same: rest.same,
    differences: rest.differences,
    note: rest.same && changes > 0 ? 'Some parts of the response change for each request, also for one address. The suite compared all the other parts. It cannot know if a part that changes tells something about the artifact.' : null,
  };
}

/** Asks for the hidden artifact two times and for the missing one, and records one check. */
export async function checkSameAnswer(t, { id, missingId, send, label }) {
  const first = await send(id);
  const missing = await send(missingId);
  const again = await send(id);
  const result = compareAnswers({ first, again, missing, id, missingId });
  if (result.same) {
    t.ok(true, `${label}: the response is the same for an artifact that the caller cannot see and for an artifact that is not there.`);
    if (result.note !== null) t.note(`${label}: ${result.note}`);
  } else {
    t.fail(`${label}: the response for an artifact that the caller cannot see (first) must be the same as the response for an artifact that is not there (second). A difference shows which private artifacts the home has. ${result.differences.slice(0, 5).join(' ')}`);
  }
  return { first, missing, same: result.same };
}

// ---------------------------------------------------------------------------------------------
// The link element of a page
// ---------------------------------------------------------------------------------------------

// The length must stay the same, so only the letters A to Z change.
const lowerCase = text => text.replace(/[A-Z]+/g, letters => letters.toLowerCase());

/** The text with no part that starts with `open` and ends with `close`. */
export function cutOut(html, open, close) {
  let out = '';
  let from = 0;
  const lower = lowerCase(html);
  for (;;) {
    const start = lower.indexOf(open, from);
    if (start === -1) return out + html.slice(from);
    out += html.slice(from, start);
    const end = lower.indexOf(close, start + open.length);
    if (end === -1) return out;
    from = end + close.length;
  }
}

function decodeEntities(text) {
  const point = code => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '');
  return text
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex) => point(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]{1,7});/g, (_, number) => point(Number(number)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// The text between "<link" and ">" of each link element. Each character is read one time: a page is hostile.
function* linkTags(html) {
  const lower = lowerCase(html);
  let from = 0;
  for (;;) {
    const start = lower.indexOf('<link', from);
    if (start === -1) return;
    let at = start + 5;
    from = at;
    if (!/[\s/]/.test(html[at] ?? '')) continue;
    let quote = null;
    while (at < html.length && (quote !== null || html[at] !== '>')) {
      if (quote === null && (html[at] === '"' || html[at] === "'")) quote = html[at];
      else if (html[at] === quote) quote = null;
      at += 1;
    }
    if (at >= html.length) return; // the element has no end, so a browser makes none
    yield html.slice(start + 5, at);
    from = at + 1;
  }
}

/** The `href` of each link element of the page with rel="alternate" and the media type of a descriptor. */
export function alternateLinks(answer) {
  if (answer.status !== 200 || !['text/html', 'application/xhtml+xml'].includes(parseContentType(answer.headers.get('content-type')).type)) return [];
  let html = new TextDecoder('utf-8').decode(answer.bytes.subarray(0, MAX_PAGE_SCAN));
  for (const [open, close] of [['<!--', '-->'], ['<script', '</script'], ['<style', '</style'], ['<template', '</template']]) html = cutOut(html, open, close);
  const links = [];
  for (const inside of linkTags(html)) {
    const attributes = Object.create(null);
    for (const match of inside.matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      const name = match[1].toLowerCase();
      if (!(name in attributes)) attributes[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
    }
    if ((attributes.rel ?? '').toLowerCase().split(/\s+/).includes('alternate') && parseContentType(attributes.type).type === DESCRIPTOR_TYPE) links.push(attributes.href ?? '');
  }
  return links;
}

// ---------------------------------------------------------------------------------------------
// Home metadata
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/metadata/served',
  title: 'The home serves its metadata with status 200 and the media type application/json to a caller who did not sign in',
  design: '6',
  async run(ctx, t) {
    const address = `${ctx.origin}${WELL_KNOWN_PATH}`;
    const answer = await withRetry(() => request(address, { headers: { accept: 'application/json' } }));
    t.equal(answer.status, 200, `${address} must answer with status 200, with no redirect and no sign-in (page "Addresses and discovery", "Home metadata").`);
    t.equal(parseContentType(answer.headers.get('content-type')).type, 'application/json', `The media type of ${address} must be application/json.`);
    if (answer.headers.get('access-control-allow-origin') !== '*') t.note('The response does not have "Access-Control-Allow-Origin: *". The specification recommends that header, so that a client in a browser can read the document. It is not a requirement.');
  },
});

defineTest({
  name: 'home/metadata/required-fields',
  title: 'The home metadata has each required field and each of the four limits',
  design: '6',
  async run(ctx, t) {
    for (const field of REQUIRED_FIELDS) t.ok(Object.hasOwn(ctx.metadata, field), `The home metadata must have the field "${field}".`);
    for (const limit of REQUIRED_LIMITS) t.ok(Object.hasOwn(ctx.limits, limit), `"limits" of the home metadata must have "${limit}".`);
  },
});

defineTest({
  name: 'home/metadata/schema',
  title: 'Each field of the home metadata has the format that the published schema gives',
  design: '6',
  async run(ctx, t) {
    const result = await validateDocument('home', ctx.metadata);
    t.ok(result.valid, `The home metadata must agree with ${result.schema}.${result.valid ? '' : ` ${result.problems.map(problem => `${problem.path}: ${problem.message}`).join('; ')}`}`);
  },
});

defineTest({
  name: 'home/metadata/artifacts-address',
  title: '"artifacts" is an address on the origin of the home metadata, and its last character is "/"',
  design: '6',
  async run(ctx, t) {
    const value = ctx.metadata.artifacts;
    t.ok(typeof value === 'string' && value.startsWith(`${ctx.origin}/`), `"artifacts" must start with the origin that serves the home metadata, ${ctx.origin}/ . The value is ${show(value)}.`);
    t.ok(typeof value === 'string' && value.endsWith('/'), `The last character of "artifacts" must be "/". The value is ${show(value)}.`);
    t.ok(typeof value === 'string' && !/[?#]/.test(value), `"artifacts" must have no query and no fragment, because it is the start of each id. The value is ${show(value)}.`);
  },
});

defineTest({
  name: 'home/metadata/page-file-limit',
  title: 'A home that hosts the kind page permits a file of a minimum of 10485760 bytes',
  design: '6',
  needs: ['kind:page'],
  async run(ctx, t) {
    const value = ctx.limits.max_file_bytes;
    t.ok(typeof value === 'number' && value >= MIN_PAGE_FILE_BYTES, `"max_file_bytes" must be a minimum of ${MIN_PAGE_FILE_BYTES}, because the home lists the kind "page". The value is ${show(value)}.`);
  },
});

defineTest({
  name: 'home/metadata/base-formats',
  title: 'The home lists each base format of each standard kind that it hosts',
  design: '5',
  async run(ctx, t) {
    const hosted = Object.keys(BASE_FORMATS).filter(kind => Object.hasOwn(ctx.kinds, kind));
    if (hosted.length === 0) return t.skip('The home lists no standard kind that has a base format with a media type.');
    for (const kind of hosted) {
      const list = Array.isArray(ctx.kinds[kind]) ? ctx.kinds[kind] : [];
      for (const type of BASE_FORMATS[kind]) t.ok(list.includes(type), `The home lists the kind "${kind}", so it must accept the base format ${type}. "kinds" has ${show(ctx.kinds[kind])} for that kind.`);
    }
  },
});

defineTest({
  name: 'home/metadata/code-list',
  title: 'The list of the kind code is exactly "text/*"',
  design: '14, 4',
  needs: ['kind:code'],
  async run(ctx, t) {
    t.equal(ctx.kinds.code, ['text/*'], 'In "kinds" of the home metadata, the list for "code" is always ["text/*"].');
  },
});

// ---------------------------------------------------------------------------------------------
// The id
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/address/id-format',
  title: 'The id of an artifact is an address that starts with "artifacts" and has no query, fragment, user name or password',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id } = await readableArtifact(ctx);
    t.ok(typeof ctx.metadata.artifacts === 'string' && id.startsWith(ctx.metadata.artifacts) && id.length > ctx.metadata.artifacts.length, `Each id must start with the value of "artifacts" in the home metadata (${show(ctx.metadata.artifacts)}). The id is ${show(id)}.`);
    t.ok(!/[?#]/.test(id), `An id must have no query and no fragment. The id is ${show(id)}.`);
    let url = null;
    try {
      url = new URL(id);
    } catch { /* the check below reports it */ }
    if (!t.ok(url !== null, `An id must be an address. The id is ${show(id)}.`)) return;
    t.ok(url.username === '' && url.password === '', 'An id must have no user name and no password.');
    t.ok(id.startsWith(`${url.origin}/`), `The scheme and the host of an id are in lower case, with no port that is the default. Expected an id that starts with ${url.origin}/ . The id is ${show(id)}.`);
    t.ok(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)), `An id must be an https address. Only a home in development, on localhost, 127.0.0.1 or [::1], can use http. The id is ${show(id)}.`);
  },
});

function otherStringsFor(id) {
  const url = new URL(id);
  const slash = id.lastIndexOf('/');
  const last = id.slice(slash + 1);
  const list = [
    ['with a "/" at the end added or removed', id.endsWith('/') ? id.slice(0, -1) : `${id}/`],
    ['with a query', `${id}?version=1`],
    ['with a fragment', `${id}#part`],
    ['with the scheme in upper case', id.replace(/^[a-z]+/, scheme => scheme.toUpperCase())],
    ['with the default port of https or http', url.port === '' ? id.replace(url.host, `${url.host}:${url.protocol === 'https:' ? 443 : 80}`) : null],
    ['with the host in upper case', id.replace(url.host, url.host.toUpperCase())],
    ['with a space at the end', `${id} `],
    ['with an empty part in the path', `${id.slice(0, slash)}//${last}`],
    ['with one character of the path as a percent code', /^[A-Za-z0-9]/.test(last) ? `${id.slice(0, slash + 1)}%${last.charCodeAt(0).toString(16)}${last.slice(1)}` : null],
    ['with the case of one letter of its last part changed', last.replace(/[a-zA-Z]/, letter => (letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase())) === last ? null : `${id.slice(0, slash + 1)}${last.replace(/[a-zA-Z]/, letter => (letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()))}`],
    ['as only the last part of its path', last === '' ? null : last],
  ];
  return list.filter(([, value]) => value !== null && value !== id);
}

defineTest({
  name: 'home/address/id-exact-string',
  title: 'The home accepts only the exact string of an id',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id } = await readableArtifact(ctx);
    const client = ctx.mcp('a');
    const correct = await withRetry(() => client.callTool('artifact_describe', { id }));
    const failure = toolFailure(correct);
    if (failure !== null) return t.untestable(`artifact_describe with the correct id gave ${failure.summary}, so the suite cannot examine other strings.`);
    for (const [label, value] of otherStringsFor(id)) {
      const result = await withRetry(() => client.callTool('artifact_describe', { id: value }));
      // An id with a different letter can be the id of a different artifact.
      const same = toolFailure(result) === null && (!label.includes('the case of one letter') || JSON.stringify([result.structured?.title, result.structured?.files]) === JSON.stringify([correct.structured?.title, correct.structured?.files]));
      t.ok(!same, `A home must not accept two different strings as the id of one artifact. artifact_describe must not give a descriptor for the id ${label}: ${show(value)}.`);
    }
  },
});

defineTest({
  name: 'home/address/unknown-id-not-found',
  title: 'A string that is not the address of an artifact of the home gets the error not_found',
  design: '7.7',
  needs: ['user'],
  async run(ctx, t) {
    const client = ctx.mcp('a');
    const made = madeUpId(ctx);
    for (const [label, id] of [
      ['an id that is not there', made],
      ['an address on the origin of the home that does not start with "artifacts"', `${ctx.origin}/conformance-not-an-artifact`],
      ['an address at a different home', 'https://other-home.example/a/7f3c9e21'],
      ['a string that is not an address', 'conformance-not-an-address'],
    ]) {
      const result = await withRetry(() => client.callTool('artifact_describe', { id }));
      const failure = toolFailure(result);
      t.equal(failure?.code ?? null, 'not_found', `artifact_describe for ${label} (${show(id)}) must give the error "not_found" (page "Operations", "Results"). The home gave ${failure?.summary ?? 'a result with no error'}.`);
    }
  },
});

// ---------------------------------------------------------------------------------------------
// Opening the address
// ---------------------------------------------------------------------------------------------

defineTest({
  name: 'home/address/descriptor',
  title: 'The address of a public artifact gives the descriptor when the Accept header names its media type',
  design: '6',
  async run(ctx, t) {
    const { id, descriptor } = await publicArtifact(ctx);
    if (!t.equal(descriptor.status, 200, `The artifact ${show(id)} is public, so a request with "Accept: ${DESCRIPTOR_TYPE}" must get the descriptor with status 200.`)) return;
    t.equal(parseContentType(descriptor.headers.get('content-type')).type, DESCRIPTOR_TYPE, 'The descriptor must come with its media type.');
    let value = null;
    try {
      value = descriptor.json();
    } catch { /* the check below reports it */ }
    if (!t.ok(isObject(value), 'The body must be a descriptor: a JSON object.')) return;
    const result = await validateDocument('descriptor', value);
    t.ok(result.valid, `The descriptor must agree with ${result.schema}.${result.valid ? '' : ` ${result.problems.map(problem => `${problem.path}: ${problem.message}`).join('; ')}`}`);
    t.equal(value.id, id, 'The "id" of the descriptor is the address that gave it.');
  },
});

defineTest({
  name: 'home/address/descriptor-names-the-home',
  title: '"home.mcp" of a descriptor is equal to "mcp" of the home metadata',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const artifact = await readableArtifact(ctx);
    t.equal(artifact.home?.mcp, ctx.metadata.mcp, '"home.mcp" of the descriptor must be equal to "mcp" of the home metadata. If not, a client must not connect (page "Addresses and discovery", "How a client finds the home").');
  },
});

defineTest({
  name: 'home/address/page-link-element',
  title: 'The page of an artifact that the caller can see has the link element with the id',
  design: '6',
  async run(ctx, t) {
    const { id, page } = await publicArtifact(ctx);
    if (!t.equal(page.status, 200, `The artifact ${show(id)} is public, so a request from a browser must get its page with status 200.`)) return;
    const links = alternateLinks(page);
    t.ok(links.includes(id), `The page must have <link rel="alternate" type="${DESCRIPTOR_TYPE}" href="..."> with the id ${show(id)} as the href. The page has ${links.length === 0 ? 'no such element' : `the href ${show(links.slice(0, 5))}`}.`);
  },
});

defineTest({
  name: 'home/address/other-accept-gets-page',
  title: 'A request that does not name the media type of the descriptor gets a page for people',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id } = await readableArtifact(ctx);
    for (const accept of ['text/html', '*/*']) {
      const answer = await openAddress(ctx, id, accept);
      if (isRedirect(answer.status)) {
        t.untestable(`The address answers "Accept: ${accept}" with a redirect (HTTP ${answer.status}) for a caller who did not sign in. The specification says that the caller gets a page, and it does not say if a redirect to a sign-in page is permitted.`);
        continue;
      }
      const type = parseContentType(answer.headers.get('content-type')).type;
      t.ok(type === 'text/html' || type === 'application/xhtml+xml', `A request with "Accept: ${accept}" must get a page for people (text/html). The answer has status ${answer.status} and the media type ${show(type)}.`);
    }
  },
});

defineTest({
  name: 'home/address/vary-accept',
  title: 'The descriptor response and the page response have the header "Vary: Accept"',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id } = await readableArtifact(ctx);
    for (const [label, answer] of [['descriptor', await openDescriptor(ctx, id)], ['page', await openPage(ctx, id)]]) {
      const names = headerList(answer.headers, 'vary').map(name => name.toLowerCase());
      t.ok(names.includes('accept'), `The ${label} response (status ${answer.status}) must have the header "Vary: Accept", because one address gives two different responses. The value is ${show(answer.headers.get('vary'))}.`);
    }
  },
});

defineTest({
  name: 'home/address/opener-policy',
  title: 'Each response from the address of an artifact has the header "Cross-Origin-Opener-Policy: same-origin"',
  design: '17',
  async run(ctx, t) {
    const answers = [['page for an artifact that is not there', await openPage(ctx, madeUpId(ctx))]];
    const given = ctx.hasUser('a') ? await readableArtifact(ctx).catch(() => null) : null;
    if (given !== null) answers.push(['page for an artifact that is there', await openPage(ctx, given.id)], ['descriptor response', await openDescriptor(ctx, given.id)]);
    for (const [label, answer] of answers) {
      const value = answer.headers.get('cross-origin-opener-policy');
      t.ok(value !== null && value.split(';')[0].trim() === 'same-origin', `The ${label} (status ${answer.status}) must have the header "Cross-Origin-Opener-Policy: same-origin" (page "Display", "The page at the address of an artifact"). The value is ${show(value)}.`);
    }
    if (given === null) t.note('The run has no artifact of user a. Only the address of an artifact that is not there was examined.');
  },
});

defineTest({
  name: 'home/address/frame-ancestors',
  title: 'Each page at the address of an artifact has a content security policy with the directive "frame-ancestors"',
  design: '17',
  async run(ctx, t) {
    const ids = [['an artifact that is not there', madeUpId(ctx)]];
    if (ctx.givenArtifact !== null) ids.push(['the artifact of --artifact', ctx.givenArtifact]);
    for (const [label, id] of ids) {
      const answer = await openPage(ctx, id);
      const policies = parseCsp(answer.headers.get('content-security-policy') ?? '').policies;
      const values = policies.map(policy => policy.directives['frame-ancestors']).filter(item => item !== undefined);
      if (!t.ok(values.length > 0, `The page for ${label} (status ${answer.status}) must have a Content-Security-Policy header with the directive "frame-ancestors".`)) continue;
      t.ok(values.some(list => !list.some(item => ['*', 'http:', 'https:'].includes(item))), `"frame-ancestors" of the page for ${label} must name only origins that the home selected. The value is ${show(values[0].join(' '))}.`);
    }
  },
});

defineTest({
  name: 'home/address/referrer-policy',
  title: 'The page at the address of an artifact does not have the header "Referrer-Policy: no-referrer"',
  design: '17',
  async run(ctx, t) {
    const ids = [['an artifact that is not there', madeUpId(ctx)]];
    if (ctx.givenArtifact !== null) ids.push(['the artifact of --artifact', ctx.givenArtifact]);
    for (const [label, id] of ids) {
      const answer = await openPage(ctx, id);
      // A browser uses the last value that it knows.
      const value = headerList(answer.headers, 'referrer-policy').map(item => item.trim().toLowerCase()).filter(item => /^[a-z-]+$/.test(item)).at(-1) ?? null;
      t.ok(value !== 'no-referrer', `The page for ${label} (status ${answer.status}) must have a Referrer-Policy that is different from "no-referrer". With that value, a browser sends "Origin: null" from the page (page "Display", "How a home serves the files"). The value is ${show(value)}.`);
    }
  },
});

// The statuses that a shared cache can store with no directive that permits it (RFC 9110, section 15.1).
const STORED_BY_DEFAULT = new Set([200, 203, 204, 206, 300, 301, 308, 404, 405, 410, 414, 501]);

defineTest({
  name: 'home/address/no-shared-cache',
  title: 'No shared cache can store the page of an artifact that is not public',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    // The page of a person who can see the artifact has the link element, and this page does not. Thus the
    // response is different for different callers.
    const { id } = await hiddenArtifact(ctx);
    const answer = await openPage(ctx, id);
    const directives = headerList(answer.headers, 'cache-control').map(item => item.toLowerCase().split('=')[0].trim());
    const permitted = directives.includes('public') || directives.includes('max-age') || directives.includes('s-maxage') || answer.headers.has('expires');
    const stopped = directives.includes('no-store') || directives.includes('private') || (!STORED_BY_DEFAULT.has(answer.status) && !permitted);
    t.ok(stopped, `The page (status ${answer.status}) is different for a person who can see the artifact, so a shared cache must not store it. Send "Cache-Control: no-store" or "Cache-Control: private". The value is ${show(answer.headers.get('cache-control'))}.`);
    const missing = await openDescriptor(ctx, id);
    const own = headerList(missing.headers, 'cache-control').map(item => item.toLowerCase().split('=')[0].trim());
    t.ok(own.includes('no-store') || own.includes('private'), `The descriptor response (status ${missing.status}) is different for a person who can see the artifact, so a shared cache must not store it. The value is ${show(missing.headers.get('cache-control'))}.`);
  },
});

defineTest({
  name: 'home/address/missing-descriptor-404',
  title: 'A request for the descriptor of an artifact that is not there gets the status 404',
  design: '6',
  async run(ctx, t) {
    const id = madeUpId(ctx);
    const answer = await openDescriptor(ctx, id);
    t.equal(answer.status, 404, `A request for ${show(id)} with "Accept: ${DESCRIPTOR_TYPE}" must get the status 404: there is no such artifact.`);
  },
});

defineTest({
  name: 'home/address/hidden-descriptor-same',
  title: 'A request for the descriptor gets the same 404 for a hidden artifact and for an artifact that is not there',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id, missingId, descriptor } = await hiddenArtifact(ctx);
    t.equal(descriptor.status, 404, 'A caller who cannot see the artifact must get the status 404 for the descriptor.');
    await checkSameAnswer(t, { id, missingId, label: 'Descriptor', send: address => openDescriptor(ctx, address) });
    t.note('The suite does not compare the time that the two responses take.');
  },
});

defineTest({
  name: 'home/address/hidden-page-same',
  title: 'A caller who did not sign in gets the same page for a hidden artifact and for an artifact that is not there',
  design: '6',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    const { id, missingId } = await hiddenArtifact(ctx);
    await checkSameAnswer(t, { id, missingId, label: 'Page', send: address => openPage(ctx, address) });
  },
});

defineTest({
  name: 'home/address/hidden-tool-result-same',
  title: 'A tool call by a person who cannot see the artifact gets the same not_found as for an artifact that is not there',
  design: '7.7',
  needs: ['user', 'second-user', 'artifact'],
  async run(ctx, t) {
    const artifact = await readableArtifact(ctx);
    const client = ctx.mcp('b');
    const seen = await withRetry(() => client.callTool('artifact_describe', { id: artifact.id }));
    if (toolFailure(seen) === null) return t.untestable('User b can describe the artifact that the suite uses, so it is not hidden from user b. Give a second person who has no access to the artifacts of user a.');
    const missingId = madeUpId(ctx, artifact.id);
    const optional = [
      ['artifact_upload', { size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }],
      ['artifact_render', { format: 'text/markdown' }],
      ['artifact_storage_read', { scope: 'shared', key: 'conformance' }],
      ['artifact_storage_write', { scope: 'shared', key: 'conformance', value: 1 }],
    ].filter(([tool]) => ctx.has(tool));
    for (const [tool, args] of [...readAndEditCalls(artifact.version), ...optional]) {
      const send = async id => {
        // The same JSON-RPC id in each call, so that it makes no difference in the body.
        const answer = await withRetry(() => client.raw('tools/call', { name: tool, arguments: { id, ...args } }, { id: 1 }));
        return { ...answer.http, bytes: Buffer.from(answer.bodyText, 'utf8'), result: answer.result };
      };
      const { first } = await checkSameAnswer(t, { id: artifact.id, missingId, label: tool, send });
      const body = isObject(first.result) && isObject(first.result.structuredContent) ? first.result.structuredContent : {};
      t.equal(body.error?.code, 'not_found', `${tool} for an artifact that the caller cannot see must give the error "not_found", and no different error.`);
    }
  },
});

/** The five mandatory tools with the arguments that each needs apart from `id`. */
export function readAndEditCalls(version = 'v1') {
  return [
    ['artifact_describe', {}],
    ['artifact_read', {}],
    ['artifact_history', {}],
    ['artifact_export', {}],
    ['artifact_edit', { base_version: version, message: 'Made by the conformance suite.', changes: [{ op: 'write', path: 'conformance-note.txt', content: 'Made by the conformance suite.\n' }] }],
  ];
}
