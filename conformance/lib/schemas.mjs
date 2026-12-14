// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The published schemas of the specification, and the checks that use them.
//
// The folder conformance/schemas/ is a copy of docs/schemas/<version>/ of the repository, so that the
// suite also works with no repository. Do not edit the copy: `pa-conformance schemas --write` makes it
// again, `pa-conformance schemas --check` compares it, and a self test fails when the two are different.
//
// What the specification says:
//   - a home MUST declare the published input schema of each tool: compareDeclaredSchema(tool, 'input', ...)
//   - a home CAN declare an output schema, and then it MUST be the published one: the same with 'output'
//   - each result MUST agree with the published output schema, declared or not: validateToolResult(...)
//
// The values come from a home and are hostile. No function here follows a "$ref" to a different address,
// the number of problems and the length of each text have limits, and a value with too many levels is a
// problem and not a crash.

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020.js';

export const SCHEMA_VERSION = '0.2';

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The copy that the suite uses. */
export const SCHEMAS_DIR = path.join(SUITE_ROOT, 'schemas');
/** The place in the repository that the copy comes from. */
export const SCHEMAS_SOURCE = path.resolve(SUITE_ROOT, '..', 'docs', 'schemas', SCHEMA_VERSION);

/** The documents that have a schema of their own. */
export const DOCUMENTS = Object.freeze(['descriptor', 'history', 'home', 'operations', 'runtime']);

const MAX_PROBLEMS = 20;
const MAX_LEVELS = 500;
const MAX_VALUES = 5_000_000;

// ---------------------------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------------------------

/** The names of the schema files of a folder, relative to it and with "/" between the parts, sorted. */
export async function schemaFiles(dir = SCHEMAS_DIR) {
  const out = [];
  const walk = async (folder, prefix) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && entry.name.endsWith('.json')) out.push(`${prefix}${entry.name}`);
    }
  };
  await walk(dir, '');
  return out.sort();
}

async function readFolder(dir) {
  const files = new Map();
  try {
    for (const name of await schemaFiles(dir)) files.set(name, await readFile(path.join(dir, name)));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return files;
}

async function readSource(source) {
  const files = await readFolder(source);
  if (files.size === 0) {
    throw Object.assign(new Error(`The published schemas are not in ${source}. This command works only in a copy of the full repository.`), { code: 'NO_SOURCE' });
  }
  return files;
}

/**
 * Compares the copy of the suite with the schemas of the repository, byte for byte.
 * -> [ { file, problem: 'missing' | 'different' | 'extra' } ], sorted by file. Empty when the two agree.
 * Throws an Error with the code 'NO_SOURCE' when the repository is not there.
 */
export async function checkSchemas({ source = SCHEMAS_SOURCE, dir = SCHEMAS_DIR } = {}) {
  const want = await readSource(source);
  const have = await readFolder(dir);
  const problems = [];
  for (const [file, bytes] of want) {
    if (!have.has(file)) problems.push({ file, problem: 'missing' });
    else if (!have.get(file).equals(bytes)) problems.push({ file, problem: 'different' });
  }
  for (const file of have.keys()) if (!want.has(file)) problems.push({ file, problem: 'extra' });
  return problems.sort((a, b) => (a.file < b.file ? -1 : 1));
}

/**
 * Copies the schemas of the repository to the suite, and removes each schema file that the repository
 * does not have. -> { dir, files: [name], changed: [name], removed: [name] }
 */
export async function writeSchemas({ source = SCHEMAS_SOURCE, dir = SCHEMAS_DIR } = {}) {
  const want = await readSource(source);
  const changed = [];
  const removed = [];
  for (const { file, problem } of await checkSchemas({ source, dir })) {
    const target = path.join(dir, file);
    if (problem === 'extra') {
      await rm(target);
      removed.push(file);
    } else {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, want.get(file));
      changed.push(file);
    }
  }
  return { dir, files: [...want.keys()], changed, removed };
}

// ---------------------------------------------------------------------------------------------
// Reading a schema
// ---------------------------------------------------------------------------------------------

let loading = null;

// All schemas of the suite: Map from file name to the parsed schema. Read one time.
function load() {
  loading ??= (async () => {
    const files = await readFolder(SCHEMAS_DIR);
    if (files.size === 0) throw new Error('The folder schemas/ of the suite has no schema. Run "pa-conformance schemas --write".');
    return new Map([...files].map(([name, bytes]) => [name, JSON.parse(bytes.toString('utf8'))]));
  })();
  return loading;
}

/** The names of the tools that have a published schema, sorted. */
export async function toolNames() {
  const all = await load();
  return [...all.keys()].map(name => /^tools\/(.+)\.input\.json$/.exec(name)?.[1]).filter(Boolean);
}

/** A copy of the published schema of a tool. `part` is 'input' or 'output'. Null for a tool that has none. */
export async function toolSchema(tool, part) {
  if (part !== 'input' && part !== 'output') throw new TypeError('toolSchema: the part must be "input" or "output".');
  const schema = (await load()).get(`tools/${tool}.${part}.json`);
  return schema === undefined ? null : structuredClone(schema);
}

/** A copy of the schema of a document: one of DOCUMENTS. */
export async function documentSchema(name) {
  if (!DOCUMENTS.includes(name)) throw new TypeError(`documentSchema: the name must be one of ${DOCUMENTS.join(', ')}.`);
  return structuredClone((await load()).get(`${name}.schema.json`));
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

// RFC 3339, section 5.6, with real dates. A leap second is permitted.
function isDateTime(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2}):(\d{2}))$/.exec(text);
  if (!match) return false;
  const [year, month, day, hour, minute, second, offsetHour = 0, offsetMinute = 0] = match.slice(1).map(item => (item === undefined ? undefined : Number(item)));
  const days = [31, year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] && hour <= 23 && minute <= 59 && second <= 60 && offsetHour <= 23 && offsetMinute <= 59;
}

// JSON text with the fields in one order, to compare two values.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function makeAjv() {
  const ajv = new Ajv2020({ strict: false, allErrors: false, ownProperties: true, validateSchema: false, logger: false, addUsedSchema: false });
  ajv.addFormat('date-time', isDateTime);
  // The check of ajv compares each item with each other one. A home can send a list that makes it run for hours.
  ajv.removeKeyword('uniqueItems');
  ajv.addKeyword({
    keyword: 'uniqueItems',
    type: 'array',
    schemaType: 'boolean',
    error: { message: 'must not have two items that are the same' },
    validate: (wanted, list) => !wanted || new Set(list.map(canonical)).size === list.length,
  });
  return ajv;
}

const validators = new Map();
let shared = null;

async function validatorOf(key, makeSchema) {
  if (!validators.has(key)) {
    const all = await load();
    if (shared === null) {
      shared = makeAjv();
      for (const name of DOCUMENTS) shared.addSchema(all.get(`${name}.schema.json`));
    }
    validators.set(key, shared.compile(makeSchema(all)));
  }
  return validators.get(key);
}

// A reason why the value is not examined, or null. ajv and the functions here go down by recursion.
function sizeProblem(value) {
  const open = [[value, 0]];
  let count = 0;
  while (open.length > 0) {
    const [item, level] = open.pop();
    count += 1;
    if (count > MAX_VALUES) return `The value has more than ${MAX_VALUES} parts. The suite does not examine it.`;
    if (item === null || typeof item !== 'object') continue;
    if (level >= MAX_LEVELS) return `The value has more than ${MAX_LEVELS} levels. The suite does not examine it.`;
    for (const child of Array.isArray(item) ? item : Object.values(item)) open.push([child, level + 1]);
  }
  return null;
}

function readable(error) {
  const shown = value => JSON.stringify(value)?.slice(0, 200);
  let message = String(error.message ?? 'is not valid');
  if (error.keyword === 'enum') message = `must be one of ${shown(error.params.allowedValues)}`;
  else if (error.keyword === 'const') message = `must be ${shown(error.params.allowedValue)}`;
  return { path: String(error.instancePath ?? '').slice(0, 300) || '/', message: message.slice(0, 500) };
}

// The errors of ajv, each one time. A failed "oneOf" gives the errors of each branch, then its own.
function problemsOf(errors) {
  const seen = new Set();
  const out = [];
  for (const error of errors ?? []) {
    const problem = readable(error);
    const key = `${problem.path} ${problem.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(problem);
    if (out.length >= MAX_PROBLEMS) break;
  }
  return out;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function run(key, makeSchema, value) {
  const tooLarge = sizeProblem(value);
  if (tooLarge !== null) return { valid: false, problems: [{ path: '/', message: tooLarge }] };
  const validate = await validatorOf(key, makeSchema);
  const valid = validate(value) === true;
  return { valid, problems: valid ? [] : problemsOf(validate.errors) };
}

/**
 * Validates the structured content of a tool result against the published output schema of the tool.
 *
 *   value    `structuredContent` of the result (`structured` of McpClient.callTool)
 *   isError  the `isError` of the result, when the caller knows it. Then the value must be the error body
 *            (true) or the success result (false), and the messages are about that form only. If the
 *            caller does not give it, the two forms are accepted.
 *
 * -> { valid, problems: [{ path, message }], schema }   `path` is a JSON pointer into the value;
 *    `schema` is the address of the published schema.
 * Throws a TypeError for a tool that has no published schema (an extra tool of the home).
 */
export async function validateToolResult(tool, value, { isError } = {}) {
  const published = await toolSchema(tool, 'output');
  if (published === null) throw new TypeError(`validateToolResult: the specification publishes no schema for the tool ${JSON.stringify(String(tool).slice(0, 100))}.`);
  const schema = published.$id;
  if (!isObject(value)) return { valid: false, schema, problems: [{ path: '/', message: 'must be a JSON object (the structured content of the result)' }] };

  const full = await run(`tools/${tool}.output`, all => all.get(`tools/${tool}.output.json`), value);
  if (isError === undefined && full.valid) return { valid: true, schema, problems: [] };

  // Examine the form that the result says it has. The first branch of the schema is the success
  // result, and the second is the error body.
  const error = typeof isError === 'boolean' ? isError : isObject(value.error);
  const branch = await run(`tools/${tool}.output#${error ? 1 : 0}`, all => {
    const { $id, oneOf, ...rest } = all.get(`tools/${tool}.output.json`);
    if (!Array.isArray(oneOf) || oneOf.length !== 2) throw new Error(`The published output schema of ${tool} does not have the form (result or error body) that the suite knows.`);
    return { ...rest, ...oneOf[error ? 1 : 0] };
  }, value);
  if (!branch.valid) {
    const what = error ? 'the error body' : 'the success result';
    return { valid: false, schema, problems: branch.problems.map(problem => ({ path: problem.path, message: `${problem.message} (${what})` })) };
  }
  return { ...full, schema };
}

/** Validates the arguments of a tool call against the published input schema. -> as validateToolResult() */
export async function validateToolInput(tool, value) {
  const published = await toolSchema(tool, 'input');
  if (published === null) throw new TypeError(`validateToolInput: the specification publishes no schema for the tool ${JSON.stringify(String(tool).slice(0, 100))}.`);
  return { ...(await run(`tools/${tool}.input`, all => all.get(`tools/${tool}.input.json`), value)), schema: published.$id };
}

/**
 * Validates a document: 'descriptor' (also manifest.json), 'history' (history.json) or 'home' (the home
 * metadata). `definition` names a schema below "$defs" of the file, for example ('runtime', value,
 * 'initialize_result'). -> { valid, problems, schema }
 */
export async function validateDocument(name, value, definition) {
  const schema = await documentSchema(name);
  if (definition !== undefined && !Object.hasOwn(schema.$defs ?? {}, definition)) throw new TypeError(`validateDocument: the schema "${name}" has no definition ${JSON.stringify(definition)}.`);
  if (definition === undefined && (name === 'operations' || name === 'runtime')) throw new TypeError(`validateDocument: the schema "${name}" needs the name of a definition.`);
  const $ref = `${schema.$id}${definition === undefined ? '' : `#/$defs/${definition}`}`;
  return { ...(await run($ref, () => ({ $ref }), value)), schema: $ref };
}

// ---------------------------------------------------------------------------------------------
// The schemas that a home declares
// ---------------------------------------------------------------------------------------------

// Keywords that say something to a person and do not change what is valid.
const ANNOTATIONS = new Set(['$comment', 'title', 'description', 'examples', 'default', 'deprecated']);
// Keywords whose value is a map from a name to a schema. A name in that map is not a keyword.
const MAPS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs']);
// Keywords whose value is a list in which the order says nothing.
const SETS = new Set(['required', 'enum', 'type']);

function brief(value) {
  if (Array.isArray(value)) return 'a list';
  if (value !== null && typeof value === 'object') return 'an object';
  return (JSON.stringify(value) ?? 'nothing').slice(0, 120);
}

// Goes down only where the two schemas have the same field, thus never deeper than the published one.
function compare(published, declared, at, keyword, inText, found) {
  const add = (where, message, text) => {
    const list = text ? found.texts : found.rules;
    if (list.length < MAX_PROBLEMS) list.push({ path: (where || '/').slice(0, 300), message, annotation: text });
  };
  if (Array.isArray(published) && Array.isArray(declared)) {
    if (published.length !== declared.length) { add(at, `the published schema has ${published.length} items, and the declared schema has ${declared.length}`, inText); return; }
    const unordered = SETS.has(keyword) && [...published, ...declared].every(item => item === null || typeof item !== 'object');
    const order = list => (unordered ? [...list].sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : list);
    const right = order(declared);
    order(published).forEach((item, index) => compare(item, right[index], `${at}/${index}`, null, inText, found));
    return;
  }
  if (isObject(published) && isObject(declared)) {
    const isMap = MAPS.has(keyword);
    for (const key of new Set([...Object.keys(published), ...Object.keys(declared)])) {
      const where = `${at}/${key.slice(0, 100).replace(/~/g, '~0').replace(/\//g, '~1')}`;
      const text = inText || (!isMap && ANNOTATIONS.has(key));
      if (!Object.hasOwn(declared, key)) add(where, 'is in the published schema and not in the declared schema', text);
      else if (!Object.hasOwn(published, key)) add(where, 'is in the declared schema and not in the published schema', text);
      else compare(published[key], declared[key], where, isMap ? null : key, text, found);
    }
    return;
  }
  if (published !== declared) add(at, `the published schema has ${brief(published)}, and the declared schema has ${brief(declared)}`, inText);
}

/**
 * Compares a schema that a home declares for a tool (`inputSchema` or `outputSchema` of tools/list) with
 * the published one. The order of the fields in an object, and of the items of "required", "enum" and
 * "type", makes no difference.
 *
 * -> { same, sameRules, differences: [{ path, message, annotation }] }
 *    `same`       the two schemas are equal.
 *    `sameRules`  the two are equal apart from texts for a person (title, description, $comment ...).
 *    At most 20 differences; those that change a rule (`annotation` false) come first.
 */
export async function compareDeclaredSchema(tool, part, declared) {
  const published = await toolSchema(tool, part);
  if (published === null) throw new TypeError(`compareDeclaredSchema: the specification publishes no schema for the tool ${JSON.stringify(String(tool).slice(0, 100))}.`);
  if (!isObject(declared)) return { same: false, sameRules: false, differences: [{ path: '/', message: declared === undefined ? 'the home declares no schema' : 'the declared schema is not a JSON object', annotation: false }] };
  const found = { rules: [], texts: [] };
  compare(published, declared, '', null, false, found);
  return { same: found.rules.length + found.texts.length === 0, sameRules: found.rules.length === 0, differences: [...found.rules, ...found.texts].slice(0, MAX_PROBLEMS) };
}
