// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The test registry, the runner and the two reports of the conformance suite.
//
// A test file calls defineTest() one time for each test. The command line loads the files, then
// runTests() runs the tests and gives the results. textReport() and jsonReport() make the reports.
//
// Each value that a home sends is hostile. The reports limit the size of each value, remove
// control characters from text for a terminal, and replace each known secret with "[secret]".

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect, isDeepStrictEqual } from 'node:util';
import { pagesOf, pageText } from './pages.mjs';

export const STATUSES = Object.freeze(['pass', 'fail', 'skip', 'untestable']);

/** The time limit for one test, when the test and the caller give none. */
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REQUIREMENTS_FILE = path.join(SUITE_ROOT, 'lib', 'requirements.json');

const NAME_PATTERN = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)*$/;
const REQUIREMENT_PATTERN = /^[HCDR]-[0-9]+$/;

const MAX_TEXT = 2000;
const MAX_ITEMS = 100;
const MAX_DEPTH = 6;
const MAX_VALUES = 2000;
const MAX_CHECKS = 2000;
const MAX_FAILED_CHECKS = 500;
const MAX_NOTES = 200;
// A timer of Node with a longer delay fires at once. A longer limit means this one.
const MAX_TIMER_MS = 2 ** 31 - 1;
const SECRET = '[secret]';
const SECRET_KEYS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'token', 'access_token', 'accesstoken',
  'refresh_token', 'refreshtoken', 'id_token', 'client_secret', 'password', 'code_verifier', 'secret',
]);

// ---------------------------------------------------------------------------------------------
// Stopping a test from a helper
// ---------------------------------------------------------------------------------------------

/**
 * An error that stops a test with the status `skip` or `untestable` instead of `fail`.
 * A helper (for example ctx.newArtifact) throws it when a precondition is missing.
 */
export class TestStop extends Error {
  constructor(status, reason) {
    super(String(reason));
    if (status !== 'skip' && status !== 'untestable') throw new TypeError('TestStop: the status must be "skip" or "untestable".');
    this.name = 'TestStop';
    this.status = status;
    this.reason = String(reason);
  }
}

/** Throws: the test gets the status `skip` with this reason. */
export function stopAsSkip(reason) {
  throw new TestStop('skip', reason);
}

/** Throws: the test gets the status `untestable` with this reason. */
export function stopAsUntestable(reason) {
  throw new TestStop('untestable', reason);
}

// ---------------------------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------------------------

const registry = [];
let fileBeingLoaded = null;

/**
 * Registers one test and returns it.
 *
 * spec = { name, title, design, needs, timeoutMs, async run(ctx, t) }
 *   name       stable, lower case, slash-separated. It is the key in lib/requirements.json.
 *   title      one sentence that says what the test proves.
 *   design     the section of the specification that the test comes from, for example '7.2'.
 *   needs      optional list of preconditions. The runner gives `skip` when one is not met.
 *   timeoutMs  optional time limit for this test.
 */
export function defineTest(spec) {
  if (spec === null || typeof spec !== 'object') throw new TypeError('defineTest: give an object { name, title, design, run }.');
  const { name, title, run } = spec;
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
    throw new TypeError(`defineTest: the name ${safeInline(name)} is not valid. Use lower case words with "/" between them, for example "home/metadata/required-fields".`);
  }
  if (typeof title !== 'string' || title.trim() === '') throw new TypeError(`defineTest: the test "${name}" has no title.`);
  if (typeof run !== 'function') throw new TypeError(`defineTest: the test "${name}" has no run function.`);
  const needs = spec.needs === undefined || spec.needs === null ? [] : spec.needs;
  if (!Array.isArray(needs) || needs.some(need => typeof need !== 'string' || need === '')) {
    throw new TypeError(`defineTest: "needs" of the test "${name}" must be a list of strings.`);
  }
  if (spec.timeoutMs !== undefined && !(Number.isFinite(spec.timeoutMs) && spec.timeoutMs > 0)) {
    throw new TypeError(`defineTest: "timeoutMs" of the test "${name}" must be a positive number.`);
  }
  const test = Object.freeze({
    name,
    title: title.trim(),
    design: spec.design === undefined || spec.design === null ? null : String(spec.design),
    needs: Object.freeze([...needs]),
    timeoutMs: spec.timeoutMs,
    run,
    file: fileBeingLoaded,
  });
  registry.push(test);
  return test;
}

/** All tests that defineTest() got, in the order in which they came. */
export function registeredTests() {
  return registry.slice();
}

/** Removes all tests from the registry. For the tests of the suite itself. */
export function clearTests() {
  registry.length = 0;
}

/**
 * Loads each `.mjs` file of a folder, in the order of the file names, so that its tests register.
 * A folder that is not there, or that is empty, is not an error.
 * A file that cannot load does not stop the others: it comes back in `errors`.
 * -> { files: [relative path], errors: [{ file, message }] }
 */
export async function loadTestFiles(dir) {
  const folder = dir instanceof URL ? fileURLToPath(dir) : String(dir);
  let names;
  try {
    names = await readdir(folder);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { files: [], errors: [] };
    throw error;
  }
  const files = [];
  const errors = [];
  for (const fileName of names.filter(entry => entry.endsWith('.mjs')).sort()) {
    const full = path.join(folder, fileName);
    const shown = relativeToSuite(full);
    fileBeingLoaded = shown;
    try {
      await import(pathToFileURL(full).href);
      files.push(shown);
    } catch (error) {
      errors.push({ file: shown, message: errorMessage(error) });
    } finally {
      fileBeingLoaded = null;
    }
  }
  return { files, errors };
}

// ---------------------------------------------------------------------------------------------
// Requirement identifiers
// ---------------------------------------------------------------------------------------------

/**
 * Reads the map from test name to requirement identifier.
 * The file is a JSON object. A value is one identifier or a list of identifiers. A key that starts
 * with "$" is a comment.
 * -> { map: Map<name, string[]>, warnings: string[] }
 */
export async function loadRequirements(file = DEFAULT_REQUIREMENTS_FILE) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    return { map: new Map(), warnings: [`The requirements file ${relativeToSuite(String(file))} could not be read: ${errorMessage(error)}`] };
  }
  return normalizeRequirements(parsed);
}

/** Makes { map, warnings } from a Map, from an object, or from the result of loadRequirements(). */
export function normalizeRequirements(source) {
  const map = new Map();
  const warnings = [];
  if (source === undefined) return { map, warnings };
  if (source === null) return { map, warnings: ['The requirements file must be a JSON object from test name to requirement identifier.'] };
  if (source instanceof Map === false && source.map instanceof Map) {
    return { map: source.map, warnings: Array.isArray(source.warnings) ? [...source.warnings] : [] };
  }
  if (typeof source !== 'object' || Array.isArray(source)) {
    return { map, warnings: ['The requirements file must be a JSON object from test name to requirement identifier.'] };
  }
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  for (const [name, value] of entries) {
    if (typeof name !== 'string' || name.startsWith('$')) continue;
    const list = Array.isArray(value) ? value : [value];
    const ids = [];
    for (const id of list) {
      if (typeof id === 'string' && REQUIREMENT_PATTERN.test(id)) ids.push(id);
      else warnings.push(`The requirements file gives "${name}" the value ${safeInline(id)}, which is not a requirement identifier (H-nn, C-nn, D-nn or R-nn).`);
    }
    if (ids.length > 0) map.set(name, ids);
  }
  return { map, warnings };
}

// ---------------------------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------------------------

/**
 * Makes a function (test) => boolean from a filter.
 *   nothing            each test
 *   a function         the function itself
 *   'home/meta'        tests whose name starts with this text
 *   'H-12'             tests whose requirement identifier is this one ('H-1' and 'H-01' are the same)
 *   'needs:render'     tests that list this precondition
 *   [a, b]             tests that one of the items selects
 *   { only, prefix, name, requirement, needs }   each field given must select the test; `only`
 *                      takes the text forms above; a list in a field selects when one item does.
 */
export function makeFilter(filter, requirements) {
  const map = requirements instanceof Map ? requirements : normalizeRequirements(requirements).map;
  const sameId = id => String(id).toUpperCase().replace(/^([A-Z])-0+(?=[0-9])/, '$1-');
  const idsOf = test => (map.get(test.name) ?? []).map(sameId);
  const build = item => {
    if (item === undefined || item === null || item === '') return () => true;
    if (typeof item === 'function') return test => Boolean(item(test));
    if (typeof item === 'string') {
      if (/^[A-Za-z]-[0-9]+$/.test(item)) {
        const wanted = sameId(item);
        return test => idsOf(test).includes(wanted);
      }
      if (item.startsWith('needs:')) {
        const need = item.slice('needs:'.length);
        return test => test.needs.includes(need);
      }
      return test => test.name.startsWith(item);
    }
    if (Array.isArray(item)) {
      if (item.length === 0) return () => true;
      const parts = item.map(build);
      return test => parts.some(part => part(test));
    }
    if (typeof item === 'object') {
      const parts = [];
      const list = value => (Array.isArray(value) ? value : [value]);
      if (item.only !== undefined && item.only !== null) parts.push(build(list(item.only)));
      if (item.prefix !== undefined && item.prefix !== null) parts.push(test => list(item.prefix).some(prefix => test.name.startsWith(String(prefix))));
      if (item.name !== undefined && item.name !== null) parts.push(test => list(item.name).includes(test.name));
      if (item.requirement !== undefined && item.requirement !== null) {
        const wanted = list(item.requirement).map(sameId);
        parts.push(test => idsOf(test).some(id => wanted.includes(id)));
      }
      if (item.needs !== undefined && item.needs !== null) parts.push(test => list(item.needs).some(need => test.needs.includes(String(need))));
      return test => parts.every(part => part(test));
    }
    throw new TypeError('runTests: the filter must be text, a list, an object or a function.');
  };
  return build(filter);
}

// ---------------------------------------------------------------------------------------------
// Values in a report
// ---------------------------------------------------------------------------------------------

/** The number of characters at the start of a secret that a report must not show, also when the rest was cut off. */
const SECRET_START = 12;

// A credential after the name of its scheme. A parameter of a challenge (`Bearer resource_metadata="..."`)
// and an ordinary word ("Basic information") are not credentials.
const CREDENTIAL = /\b(Bearer|Basic|DPoP)(\s+)([A-Za-z0-9._~+/-]{8,}(?!=(?:\\?"[^"\s,}\])]|[A-Za-z0-9._~+/-]))=*)(?![A-Za-z0-9._~+/=-])/gi;

function replaceSecret(text, secret) {
  if (secret.length < 2 * SECRET_START) return text.split(secret).join(SECRET);
  // A message of a home is often cut at a limit before it comes here, and the cut can be in the secret.
  const start = secret.slice(0, SECRET_START);
  let out = '';
  let from = 0;
  for (;;) {
    const at = text.indexOf(start, from);
    if (at === -1) return out + text.slice(from);
    let end = at + SECRET_START;
    while (end < text.length && end - at < secret.length && text[end] === secret[end - at]) end += 1;
    out += text.slice(from, at) + SECRET;
    from = end;
  }
}

/** Replaces each known secret (also its start, when the rest was cut off), and each bearer credential, in a text. */
export function redactText(text, secrets = []) {
  let out = String(text);
  const known = [...new Set(secrets.filter(secret => typeof secret === 'string' && secret.length >= 6))].sort((a, b) => b.length - a.length);
  for (const secret of known) {
    // The secret as it is, as JSON text, and as a part of an address.
    const forms = new Set([secret, JSON.stringify(secret).slice(1, -1)]);
    try { forms.add(encodeURIComponent(secret)); } catch { /* not a text that an address can hold */ }
    for (const form of forms) out = replaceSecret(out, form);
  }
  return out.replace(CREDENTIAL, (all, scheme, space, value) => (value.length >= 16 || /[0-9]/.test(value) ? `${scheme}${space}${SECRET}` : all));
}

/** Replaces each known secret in each text of a JSON value, with no limit on its size. For a report that is complete. */
export function redactJson(value, secrets = []) {
  return JSON.parse(JSON.stringify(value), (key, item) => (typeof item === 'string' ? redactText(item, secrets) : item));
}

function limitText(text) {
  if (text.length <= MAX_TEXT) return text;
  return `${text.slice(0, MAX_TEXT)} ... (${text.length} characters in all)`;
}

/**
 * Makes a copy of a value that is safe to put in a report: JSON only, limited in size and depth,
 * with each secret replaced. The limits are for each list, for the depth, and for the value as a whole.
 */
export function reportValue(value, secrets = []) {
  return copyValue(value, secrets, 0, new Set(), { values: MAX_VALUES });
}

// A field with the name "__proto__" is a field like each other one. An assignment would change the prototype.
function setField(out, name, item) {
  Object.defineProperty(out, name, { value: item, enumerable: true, configurable: true, writable: true });
}

function copyValue(value, secrets, depth, seen, budget) {
  if (budget.values <= 0) return '[more]';
  budget.values -= 1;
  if (value === null) return null;
  switch (typeof value) {
    case 'string': return limitText(redactText(value, secrets));
    case 'number': return Number.isFinite(value) ? value : `[${String(value)}]`;
    case 'boolean': return value;
    case 'undefined': return '[undefined]';
    case 'bigint': return `[bigint ${value}]`;
    case 'symbol': return '[symbol]';
    case 'function': return '[function]';
    default: break;
  }
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[more levels]';
  if (value instanceof RegExp) return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '[invalid date]' : value.toISOString();
  if (value instanceof URL) return limitText(redactText(value.href, secrets));
  if (value instanceof Error) return { error: limitText(redactText(errorMessage(value), secrets)) };
  if (value instanceof ArrayBuffer) return describeBytes(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) return describeBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  seen.add(value);
  try {
    if (typeof Headers === 'function' && value instanceof Headers) {
      const out = {};
      let count = 0;
      for (const [key, item] of value.entries()) {
        if (count++ >= MAX_ITEMS) { out['...'] = '[more headers]'; break; }
        out[key] = SECRET_KEYS.has(key.toLowerCase()) ? SECRET : limitText(redactText(item, secrets));
      }
      return out;
    }
    if (value instanceof Map) return copyValue(Object.fromEntries([...value.entries()].slice(0, MAX_ITEMS + 1).map(([key, item]) => [String(key), item])), secrets, depth, seen, budget);
    if (value instanceof Set) return copyValue([...value].slice(0, MAX_ITEMS + 1), secrets, depth, seen, budget);
    if (Array.isArray(value)) {
      const out = value.slice(0, MAX_ITEMS).map(item => copyValue(item, secrets, depth + 1, seen, budget));
      if (value.length > MAX_ITEMS) out.push(`[${value.length - MAX_ITEMS} more items]`);
      return out;
    }
    const out = {};
    const keys = Object.keys(value);
    for (const key of keys.slice(0, MAX_ITEMS)) {
      let item;
      try { item = value[key]; } catch { item = '[could not be read]'; }
      const shown = limitText(redactText(key, secrets));
      if (SECRET_KEYS.has(key.toLowerCase()) && typeof item === 'string' && item !== '') setField(out, shown, SECRET);
      else setField(out, shown, copyValue(item, secrets, depth + 1, seen, budget));
    }
    if (keys.length > MAX_ITEMS) out['...'] = `[${keys.length - MAX_ITEMS} more fields]`;
    return out;
  } finally {
    seen.delete(value);
  }
}

function describeBytes(bytes) {
  const head = Buffer.from(bytes.subarray(0, 24)).toString('hex');
  return `[${bytes.length} bytes${bytes.length > 0 ? `, start ${head}` : ''}]`;
}

function errorMessage(error) {
  if (error instanceof Error) {
    let text = String(error.message || error.name || 'error');
    const cause = error.cause;
    if (cause instanceof Error && cause.message && !text.includes(String(cause.message))) text += ` (${cause.message})`;
    return text;
  }
  return typeof error === 'string' ? error : inspect(error, { depth: 1, breakLength: Infinity, maxStringLength: MAX_TEXT, maxArrayLength: MAX_ITEMS });
}

function safeInline(value) {
  return typeof value === 'string' ? JSON.stringify(limitText(value)) : inspect(value, { depth: 1, breakLength: Infinity });
}

function relativeToSuite(file) {
  const relative = path.relative(SUITE_ROOT, file);
  return relative.startsWith('..') || path.isAbsolute(relative) ? path.basename(file) : relative.split(path.sep).join('/');
}

/** The place in a stack where the error came from: a test file if there is one, if not the first file of the suite. */
function whereThrown(error) {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return null;
  let first = null;
  for (const line of error.stack.split('\n').slice(1, 40)) {
    const match = /\(?((?:file:\/\/)?\/[^()\s]+?):(\d+):(\d+)\)?\s*$/.exec(line);
    if (!match) continue;
    let file = match[1];
    try { if (file.startsWith('file://')) file = fileURLToPath(file); } catch { continue; }
    if (file.endsWith(`lib${path.sep}runner.mjs`) || file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    const place = `${relativeToSuite(file)}:${match[2]}`;
    if (file.includes(`${path.sep}tests${path.sep}`)) return place;
    first ??= place;
  }
  return first;
}

// ---------------------------------------------------------------------------------------------
// The object `t` that a test gets
// ---------------------------------------------------------------------------------------------

// Bytes are equal when their content is equal (a Buffer and a Uint8Array too), and two objects with the
// same fields are equal when one of them has no prototype. All else is isDeepStrictEqual().
function sameValue(actual, expected) {
  if (isDeepStrictEqual(actual, expected)) return true;
  return isDeepStrictEqual(comparable(actual, new Map()), comparable(expected, new Map()));
}

function comparable(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  const prototype = Object.getPrototypeOf(value);
  const isList = Array.isArray(value);
  if (!isList && prototype !== null && prototype !== Object.prototype) return value;
  if (seen.has(value)) return seen.get(value);
  const out = isList ? new Array(value.length) : {};
  seen.set(value, out);
  for (const key of Object.keys(value)) setField(out, key, comparable(value[key], seen));
  return out;
}

function createRecorder(getSecrets, signal) {
  const state = { checks: [], notes: [], stop: null, closed: false, dropped: 0, failed: 0 };
  const secrets = () => {
    try {
      const list = getSecrets();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const text = (message, fallback) => limitText(redactText(message === undefined || message === null || message === '' ? fallback : String(message), secrets()));
  const record = (ok, message, details, keep = false) => {
    if (state.closed) return Boolean(ok);
    if (!ok) state.failed += 1;
    // A check above the limit is only counted. A failed check that is only counted still fails the test.
    if (ok && state.checks.length >= MAX_CHECKS) { state.dropped += 1; return true; }
    if (!ok && !keep && state.failed > MAX_FAILED_CHECKS) return false;
    const check = { ok: Boolean(ok), message };
    if (details && !ok) {
      if ('expected' in details) check.expected = reportValue(details.expected, secrets());
      if ('actual' in details) check.actual = reportValue(details.actual, secrets());
    }
    state.checks.push(check);
    return check.ok;
  };
  const t = {
    /** Records a check. Passes when the condition is true. Returns true or false. */
    ok(condition, message) {
      return record(Boolean(condition), text(message, 'The condition is true.'));
    },
    /** Records a check. Passes when the two values are equal in type and in value, to all depths. */
    equal(actual, expected, message) {
      return record(sameValue(actual, expected), text(message, 'The two values are equal.'), { expected, actual });
    },
    /** Records a check. Passes when the value is text that the regular expression matches. */
    match(value, regexp, message) {
      if (!(regexp instanceof RegExp)) throw new TypeError('t.match: the second argument must be a regular expression.');
      const ok = typeof value === 'string' && new RegExp(regexp.source, regexp.flags.replace(/[gy]/g, '')).test(value);
      return record(ok, text(message, `The text matches ${regexp}.`), { expected: `text that matches ${regexp}`, actual: value });
    },
    /** Records a failed check. `details` can have `expected` and `actual`. The test continues. */
    fail(message, details) {
      const given = details !== null && typeof details === 'object' ? details : undefined;
      return record(false, text(message, 'The test failed.'), given);
    },
    /** The test gets the status `skip`: a precondition is missing. Return from the test after it. */
    skip(reason) {
      if (!state.closed && (state.stop === null || state.stop.status === 'skip')) state.stop = { status: 'skip', reason: text(reason, 'No reason given.') };
    },
    /** The test gets the status `untestable`: the suite cannot decide. Return from the test after it. */
    untestable(reason) {
      if (!state.closed) state.stop = { status: 'untestable', reason: text(reason, 'No reason given.') };
    },
    /** Adds a line to the report of this test. */
    note(message) {
      if (state.closed) return;
      if (state.notes.length < MAX_NOTES) state.notes.push(text(message, ''));
    },
    /** A signal that aborts when the time limit of the test ends. Give it to long operations. */
    signal,
  };
  /** The failure that ends the test. The report always has it. */
  const stopWithFailure = message => record(false, text(message, 'The test failed.'), undefined, true);
  return { t, state, stopWithFailure };
}

// ---------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------

function summarize(list) {
  const summary = { total: list.length, pass: 0, fail: 0, skip: 0, untestable: 0 };
  for (const result of list) if (Object.hasOwn(summary, result.status) && result.status !== 'total') summary[result.status] += 1;
  return summary;
}

function makeResults(list, warnings, ms) {
  const results = [...list];
  Object.defineProperty(results, 'warnings', { value: warnings, enumerable: false, writable: true });
  Object.defineProperty(results, 'ms', { value: ms, enumerable: false, writable: true });
  Object.defineProperty(results, 'summary', { get() { return summarize(this); }, enumerable: false });
  return results;
}

/** Counts of the results by status: { total, pass, fail, skip, untestable }. */
export function summaryOf(results) {
  return summarize(Array.isArray(results) ? results : []);
}

/** The exit status of the command for these results: 1 when a test failed, 0 if not. */
export function exitStatus(results) {
  return summaryOf(results).fail > 0 ? 1 : 0;
}

/** Puts the results of more than one run together (for example one run for each MCP revision). */
export function combineResults(...lists) {
  const all = [];
  const warnings = [];
  let ms = 0;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    all.push(...list);
    for (const warning of list.warnings ?? []) if (!warnings.includes(warning)) warnings.push(warning);
    ms += Number(list.ms) || 0;
  }
  return makeResults(all, warnings, ms);
}

async function runOne(test, { ctx, checkNeed, timeoutMs, requirementIds, revision }) {
  const started = performance.now();
  const controller = new AbortController();
  const { t, state, stopWithFailure } = createRecorder(() => (typeof ctx?.secrets === 'function' ? ctx.secrets() : []), controller.signal);
  let limit = test.timeoutMs;
  if (limit === undefined && typeof ctx?.timeoutFor === 'function') {
    try {
      const fromCtx = ctx.timeoutFor(test);
      if (Number.isFinite(fromCtx) && fromCtx > 0) limit = fromCtx;
    } catch { /* the default applies */ }
  }
  limit = Math.min(limit ?? timeoutMs, MAX_TIMER_MS);

  const unmet = [];
  if (typeof checkNeed === 'function') {
    for (const need of test.needs) {
      let reason = null;
      try {
        reason = await checkNeed(need, test);
      } catch (error) {
        reason = `The precondition "${need}" could not be examined: ${errorMessage(error)}`;
      }
      if (reason) unmet.push(String(reason));
    }
  }

  if (unmet.length > 0) {
    t.skip(unmet.join(' '));
  } else {
    let timer;
    try {
      const testCtx = typeof ctx?.forTest === 'function' ? ctx.forTest(test) : ctx;
      const timeLimit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('time limit'), { isTimeLimit: true })), limit);
      });
      await Promise.race([Promise.resolve().then(() => test.run(testCtx, t)), timeLimit]);
    } catch (error) {
      if (error instanceof TestStop) {
        if (error.status === 'skip') t.skip(error.reason);
        else t.untestable(error.reason);
      } else if (error && error.isTimeLimit === true) {
        stopWithFailure(`The test did not finish in ${limit} milliseconds. The suite stopped it.`);
      } else {
        const where = whereThrown(error);
        stopWithFailure(`The test stopped with an error: ${errorMessage(error)}${where ? ` (at ${where})` : ''}`);
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  state.closed = true;

  const failed = state.failed > 0;
  // A test that recorded no check and gave no reason decided nothing. That is not a pass.
  if (!failed && state.stop === null && state.checks.length === 0) state.stop = { status: 'untestable', reason: 'The test recorded no check, so it decided nothing.' };
  let status = 'pass';
  if (failed) status = 'fail';
  else if (state.stop) status = state.stop.status;

  const notes = [...state.notes];
  if (state.dropped > 0) notes.push(`${state.dropped} more checks passed. The report keeps the first ${MAX_CHECKS} checks.`);
  if (state.failed > MAX_FAILED_CHECKS) notes.push(`${state.failed} checks failed. The report keeps the first ${MAX_FAILED_CHECKS} of them.`);
  if (failed && state.stop) notes.push(`The test also gave "${state.stop.status}": ${state.stop.reason}`);

  const result = {
    name: test.name,
    requirement: requirementIds.length > 0 ? requirementIds.join(', ') : null,
    title: test.title,
    design: test.design,
    status,
    checks: state.checks,
    notes,
    ms: Math.round(performance.now() - started),
  };
  if ((status === 'skip' || status === 'untestable') && state.stop) result.reason = state.stop.reason;
  if (revision !== undefined && revision !== null) result.revision = String(revision);
  if (test.file) result.file = test.file;
  return result;
}

// A test that did not come from defineTest() (a plain object) gets the fields that the runner reads.
function asTest(test) {
  if (test === null || typeof test !== 'object' || typeof test.name !== 'string' || typeof test.run !== 'function') {
    throw new TypeError('runTests: each test must have a name and a run function. Make it with defineTest().');
  }
  if (Array.isArray(test.needs) && typeof test.title === 'string' && 'design' in test) return test;
  return { ...test, title: typeof test.title === 'string' ? test.title : test.name, design: test.design === undefined || test.design === null ? null : String(test.design), needs: Array.isArray(test.needs) ? test.needs : [] };
}

/**
 * Runs the tests and gives the results.
 *
 *   tests         the tests; default: all registered tests
 *   ctx           the context that each test gets (see lib/session.mjs)
 *   filter        see makeFilter()
 *   concurrency   how many tests run at the same time; default 1, because tests change data at the home
 *   timeoutMs     the time limit for one test; default DEFAULT_TEST_TIMEOUT_MS. `timeoutMs` of a test is used
 *                 before it; if the test has none, ctx.timeoutFor(test) can give a limit for that test.
 *   requirements  the map from test name to requirement identifier; default: lib/requirements.json
 *   requirementPrefix  warn about a name in the requirements that no test has only when the name starts with this text;
 *                      false: do not warn about these names (the tests are not those of the suite)
 *   checkNeed     (need, test) => null or the reason why the precondition is not met; default: ctx.checkNeed
 *   revision      a label that each result gets (the MCP revision of the run); default: ctx.revision
 *   onResult      a function that gets each result when its test ends
 *
 * -> an Array of results, in the order of the tests, with the extra properties `warnings` (a list
 *    of texts), `summary` ({ total, pass, fail, skip, untestable }) and `ms`.
 *    result = { name, requirement, title, design, status, checks, notes, ms, reason?, revision?, file? }
 *    check  = { ok, message, expected?, actual? }
 */
export async function runTests({ tests, ctx, filter, concurrency = 1, timeoutMs = DEFAULT_TEST_TIMEOUT_MS, requirements, requirementPrefix, checkNeed, revision, onResult } = {}) {
  const started = performance.now();
  const all = (Array.isArray(tests) ? tests : registeredTests()).map(asTest);
  const loaded = requirements === undefined ? await loadRequirements() : normalizeRequirements(requirements);
  const warnings = [...loaded.warnings];
  warnings.push(...registryWarnings(all, loaded.map, requirementPrefix));

  const accept = makeFilter(filter, loaded.map);
  const selected = all.filter(accept);
  const limit = Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 1;
  const perTest = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TEST_TIMEOUT_MS;
  const need = typeof checkNeed === 'function' ? checkNeed : (typeof ctx?.checkNeed === 'function' ? (name, test) => ctx.checkNeed(name, test) : null);
  const label = revision !== undefined ? revision : ctx?.revision;

  const list = new Array(selected.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= selected.length) return;
      const test = selected[index];
      const result = await runOne(test, { ctx, checkNeed: need, timeoutMs: perTest, requirementIds: loaded.map.get(test.name) ?? [], revision: label });
      list[index] = result;
      if (typeof onResult === 'function') {
        try { onResult(result); } catch { /* a problem in the listener does not stop the run */ }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(selected.length, 1)) }, worker));
  return makeResults(list, warnings, Math.round(performance.now() - started));
}

/**
 * The warnings about the registry: two tests with one name, and a name in the requirements that
 * no test has.
 */
export function registryWarnings(tests, requirements, requirementPrefix) {
  const map = requirements instanceof Map ? requirements : normalizeRequirements(requirements).map;
  const warnings = [];
  const byName = new Map();
  for (const test of tests) {
    if (!byName.has(test.name)) byName.set(test.name, []);
    byName.get(test.name).push(test.file ?? 'a file that the suite did not load');
  }
  for (const [name, files] of byName) {
    if (files.length > 1) warnings.push(`${files.length} tests have the name "${name}" (in ${[...new Set(files)].join(', ')}). Give each test a name of its own.`);
  }
  if (requirementPrefix === false) return warnings;
  for (const name of map.keys()) {
    if (byName.has(name)) continue;
    if (typeof requirementPrefix === 'string' && !name.startsWith(requirementPrefix)) continue;
    warnings.push(`lib/requirements.json has the name "${name}" (${map.get(name).join(', ')}), but no test has that name.`);
  }
  return warnings;
}

// ---------------------------------------------------------------------------------------------
// The reports
// ---------------------------------------------------------------------------------------------

// Control characters, the characters that change the direction of text, and the line ends that only
// Unicode has do not go to a terminal.
export function forTerminal(text) {
  return String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, char => `\\u${char.codePointAt(0).toString(16).padStart(4, '0')}`);
}

/** One line for a terminal from a text of a home: a line end shows as "\\n", and the length has a limit. */
export function oneLine(text, limit = MAX_TEXT) {
  const shown = forTerminal(text).replace(/[\t\n]/g, char => (char === '\n' ? '\\n' : ' '));
  return shown.length > limit ? `${shown.slice(0, limit)} ...` : shown;
}

function showValue(value) {
  const text = typeof value === 'string' ? JSON.stringify(value) : inspect(value, { depth: MAX_DEPTH + 1, breakLength: 100, maxArrayLength: MAX_ITEMS + 1, maxStringLength: MAX_TEXT + 100 });
  return text.length > 2 * MAX_TEXT ? `${text.slice(0, 2 * MAX_TEXT)} ...` : text;
}

function indent(text, prefix) {
  return forTerminal(text).split('\n').map(line => prefix + line).join('\n');
}

const STATUS_WORD = { pass: 'pass', fail: 'FAIL', skip: 'skip', untestable: 'untestable' };

/**
 * The report as text for a person.
 *   verbose   also show the checks that passed
 *   heading   the first line; give '' for none
 */
export function textReport(results, { verbose = false, heading = 'Portable Artifact conformance suite, version 0.2: results' } = {}) {
  const list = Array.isArray(results) ? results : [];
  const lines = [];
  if (heading) lines.push(heading, '');
  const pad = '            ';
  // The MCP revision shows only when the results come from more than one revision.
  const showRevision = new Set(list.map(result => result.revision)).size > 1;
  for (const result of list) {
    const parts = [STATUS_WORD[result.status].padEnd(pad.length - 2), result.name];
    if (showRevision && result.revision) parts.push(`(MCP ${result.revision})`);
    parts.push(`[${result.requirement ?? 'no requirement identifier'}]`);
    if (pageText(result.design) !== '') parts.push(pageText(result.design));
    lines.push(forTerminal(parts.join('  ')));
    lines.push(indent(result.title, pad));
    if (result.reason) lines.push(indent(`reason: ${result.reason}`, pad));
    for (const check of result.checks) {
      if (check.ok && !verbose) continue;
      lines.push(indent(`${check.ok ? 'passed' : 'failed'}: ${check.message}`, pad));
      if (!check.ok && 'expected' in check) lines.push(indent(`expected: ${showValue(check.expected)}`, `${pad}  `));
      if (!check.ok && 'actual' in check) lines.push(indent(`got:      ${showValue(check.actual)}`, `${pad}  `));
    }
    for (const note of result.notes) lines.push(indent(`note: ${note}`, pad));
  }
  if (list.length > 0) lines.push('');
  const summary = summarize(list);
  lines.push(`Summary: ${summary.total} ${summary.total === 1 ? 'test' : 'tests'}: ${summary.pass} pass, ${summary.fail} fail, ${summary.skip} skip, ${summary.untestable} untestable`);
  if (summary.total === 0) lines.push('No test ran.');
  else if (summary.fail > 0) lines.push(`Result: ${summary.fail} ${summary.fail === 1 ? 'test' : 'tests'} failed.`);
  else if (summary.skip + summary.untestable > 0) lines.push('Result: no test failed. The tests with "skip" or "untestable" decided nothing: read their reasons.');
  else lines.push('Result: each test passed.');
  const warnings = Array.isArray(results?.warnings) ? results.warnings : [];
  if (warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of warnings) lines.push(indent(`- ${warning}`, '  '));
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The report as an object that JSON.stringify can write. `extra` adds fields at the top (for
 * example the origin of the home, or the artifacts that the run made).
 * `ok` is true when a minimum of one test ran, no test failed, and `extra.setup.ok` is not false.
 */
export function jsonReport(results, extra = {}) {
  const list = Array.isArray(results) ? results : [];
  const summary = summarize(list);
  return {
    suite: 'portable-artifact-conformance',
    report: 1,
    ...(extra !== null && typeof extra === 'object' ? extra : {}),
    ok: summary.total > 0 && summary.fail === 0 && extra?.setup?.ok !== false,
    summary,
    warnings: Array.isArray(results?.warnings) ? [...results.warnings] : [],
    ms: Number(results?.ms) || 0,
    tests: list.map(result => ({
      name: result.name,
      requirement: result.requirement ?? null,
      title: result.title,
      pages: pagesOf(result.design),
      status: result.status,
      ...(result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.revision !== undefined ? { revision: result.revision } : {}),
      ...(result.file !== undefined ? { file: result.file } : {}),
      checks: result.checks.map(check => ({ ...check })),
      notes: [...result.notes],
      ms: result.ms,
    })),
  };
}
