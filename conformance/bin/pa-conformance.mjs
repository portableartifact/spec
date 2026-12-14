#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The command line of the conformance suite.
//
//   pa-conformance home <origin>    test a home
//   pa-conformance list             list the tests
//   pa-conformance fixtures         list the fixture cases (--list, --json), or make the fixture files again
//   pa-conformance probe [<origin>] put the probe page at a home and read what the sandbox permits
//   pa-conformance requirements     list the requirements with no test; --check compares the maps, --write makes them again
//   pa-conformance schemas          list the published schemas of the suite; --check compares, --write copies them again
//   pa-conformance test-home        start the test home for a client
//
// Exit status: 0 when no test failed; 1 when a test failed or the home failed before the tests;
// 2 when the command line or the suite itself has a problem.
//
// No option prints a secret. A token shows in the output only as "present".

import { spawn } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  combineResults, forTerminal, jsonReport, loadRequirements, loadTestFiles, makeFilter, oneLine, redactJson, redactText,
  registeredTests, registryWarnings, reportValue, runTests, summaryOf, textReport, TestStop,
} from '../lib/runner.mjs';
import { withProbeSettings } from '../lib/chrome.mjs';
import { createSession, isKnownNeed, loadFixtureIndex, NEEDS, SessionError, usableAddress, WIRE_VERSIONS } from '../lib/session.mjs';
import { pagesOf, pageText } from '../lib/pages.mjs';

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_TESTS_DIR = path.join(SUITE_ROOT, 'tests', 'home');
const FIXTURES_DIR = path.join(SUITE_ROOT, 'fixtures');
const PROBE_DIR = path.join(FIXTURES_DIR, 'probe');
const TEST_HOME_SERVER = path.join(SUITE_ROOT, 'test-home', 'server.mjs');
const REVISIONS = { baseline: '2026-07-28', legacy: '2025-11-25' };

const USAGE = `Portable Artifact conformance suite, version 0.2

Usage:
  pa-conformance home <origin> [options]     Test a home.
  pa-conformance list [--json]               List the tests, with requirement identifier, title and preconditions.
  pa-conformance fixtures [--list | --check | --json]
                                             --list: list the fixture cases (--json: as JSON). --check: compare the
                                             folder fixtures/ with its builders. No option: make the folder again.
  pa-conformance probe [<origin>] [options]  Put the probe page at a home, and read what the sandbox permits. The page
                                             sends requests to a port of this computer. "home" with --artifact and
                                             --chrome on the same computer listens there.
  pa-conformance requirements [--check | --write]
                                             List the requirements of the conformance page that have no test. --write:
                                             make the maps of the suite again from docs/conformance/requirements.json.
                                             --check: compare them.
  pa-conformance schemas [--check | --write] List the published schemas that the suite uses. --check: compare them with
                                             docs/schemas/ of the repository. --write: copy them again.
  pa-conformance test-home [options]         Start the test home, for the tests of a client.

Options of "home" (and of "probe" with an origin):
  --token <token>            Access token of the first person (user a). Or the variable PA_CONFORMANCE_TOKEN.
  --token-b <token>          Access token of a second person (user b). Or the variable PA_CONFORMANCE_TOKEN_B.
  --client-id <address>      Client identifier for the sign-in. Default: the conformance client of the project.
  --sign-in manual|driver|none
                             manual: the suite prints an address, and a person signs in. driver: a module signs in.
                             none: no sign-in. Default: driver with --sign-in-driver, none with --token, if not manual.
  --sign-in-driver <module>  A module that exports "async function signIn({ authorizeUrl, user })".
  --sign-in-b                Also sign in a second person, when there is no --token-b.
  --user-b-role none|given   User b on the artifact of --artifact. none: the person can open it only because it is public.
                             given: the owner gave the person a role. With no value, a test that depends on it can be
                             "untestable". User b must have no access to the artifacts that the suite makes.
  --revision baseline|legacy|both
                             The MCP revision that the tests use by default. Default: baseline.
                             both: each test that uses the default revision runs one time for each revision.
  --only <text>              Run only the tests whose name starts with this text, or that have this requirement
                             identifier (for example H-012). You can give it more than one time.
  --json <file>              Also write the report as JSON to this file ("-" writes it to standard output).
  --artifact <id>            An artifact that is there, for a home with no artifact_create.
  --bundle-origin <origin>   An origin of this computer (http://127.0.0.1:<port>) that the operator of the home approved
                             for "bundle_url". The suite listens there to examine how the home gets a bundle.
  --chrome <path>            The Chrome that reads the probe.
  --tests <folder>           The folder of the test files. Default: tests/home of the suite.
  --concurrency <number>     How many tests run at the same time. Default: 1, because tests change data at the home.
  --timeout <milliseconds>   The time limit for one test. Default: 60000.
  --verbose                  Show also the checks that passed.
  --quiet                    Do not show progress on standard error.

Exit status: 0 no test failed; 1 a test failed, or the home failed before the tests; 2 a problem of the command.
`;

class UsageError extends Error {}

const HOME_OPTIONS = {
  token: 'value', 'token-b': 'value', 'client-id': 'value', 'sign-in': 'value', 'sign-in-driver': 'value', 'sign-in-b': 'flag', 'user-b-role': 'value',
  revision: 'value', only: 'list', json: 'value', artifact: 'value', 'bundle-origin': 'value', chrome: 'value', tests: 'value', concurrency: 'value',
  timeout: 'value', verbose: 'flag', quiet: 'flag', help: 'flag',
};
const LIST_OPTIONS = { json: 'flag', tests: 'value', help: 'flag' };
const FIXTURES_OPTIONS = { json: 'flag', list: 'flag', help: 'flag' };

// A small parser of its own, so that no message can show the value of an option.
function parseOptions(argv, known) {
  const values = {};
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') { positionals.push(...argv.slice(index + 1)); break; }
    if (!arg.startsWith('--')) {
      if (arg.startsWith('-') && arg !== '-') throw new UsageError(`Unknown option "${arg.slice(0, 2)}". Options start with two hyphens.`);
      positionals.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = (equals === -1 ? arg.slice(2) : arg.slice(2, equals)).slice(0, 40);
    if (!Object.hasOwn(known, name)) throw new UsageError(`Unknown option "--${name.replace(/[^a-z0-9-]/gi, '?')}".`);
    const type = known[name];
    if (type === 'flag') {
      if (equals !== -1) throw new UsageError(`The option --${name} takes no value.`);
      values[name] = true;
      continue;
    }
    let value;
    if (equals !== -1) value = arg.slice(equals + 1);
    else if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) { value = argv[index + 1]; index += 1; }
    else if (index + 1 < argv.length) throw new UsageError(`The option --${name} needs a value. If the value starts with two hyphens, use --${name}=<value>.`);
    else throw new UsageError(`The option --${name} needs a value.`);
    if (value === '') throw new UsageError(`The option --${name} needs a value.`);
    if (type === 'list') (values[name] ??= []).push(value);
    else if (Object.hasOwn(values, name)) throw new UsageError(`The option --${name} is there two times.`);
    else values[name] = value;
  }
  return { values, positionals };
}

function oneOf(value, list, option) {
  if (value !== undefined && !list.includes(value)) throw new UsageError(`The option ${option} must be ${list.map(item => `"${item}"`).join(' or ')}.`);
  return value;
}

function positiveInteger(text, option) {
  if (text === undefined) return undefined;
  if (!/^[0-9]{1,9}$/.test(text) || Number(text) < 1) throw new UsageError(`The option ${option} needs a whole number that is 1 or more.`);
  return Number(text);
}

/** An origin of this computer at which the suite can listen: http://127.0.0.1:<port>. */
function loopbackOrigin(text, option) {
  if (text === undefined) return undefined;
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/?$/.exec(text);
  if (match === null || Number(match[1]) < 1024 || Number(match[1]) > 65535) throw new UsageError(`The option ${option} needs an origin of this computer with a port from 1024 to 65535, for example http://127.0.0.1:20700.`);
  return `http://127.0.0.1:${match[1]}`;
}

function sessionOptions(values, env, io) {
  const signIn = values['sign-in'];
  if (signIn !== undefined && !['manual', 'driver', 'none'].includes(signIn)) throw new UsageError('The option --sign-in must be "manual", "driver" or "none".');
  const revision = values.revision ?? 'baseline';
  if (!['baseline', 'legacy', 'both'].includes(revision)) throw new UsageError('The option --revision must be "baseline", "legacy" or "both".');
  const fromEnv = name => (typeof env[name] === 'string' && env[name] !== '' ? env[name] : undefined);
  return {
    token: values.token ?? fromEnv('PA_CONFORMANCE_TOKEN'),
    tokenB: values['token-b'] ?? fromEnv('PA_CONFORMANCE_TOKEN_B'),
    clientId: values['client-id'],
    signIn,
    signInDriver: values['sign-in-driver'],
    signInB: values['sign-in-b'] === true,
    userBRole: oneOf(values['user-b-role'], ['none', 'given'], '--user-b-role'),
    comparePersons: true,
    revision,
    only: values.only ?? [],
    json: values.json,
    artifact: values.artifact,
    bundleOrigin: loopbackOrigin(values['bundle-origin'], '--bundle-origin'),
    chrome: values.chrome,
    log: values.quiet ? () => {} : line => io.stderr.write(`${oneLine(line)}\n`),
    // The address for a manual sign-in is shown also with --quiet: without it nobody can sign in.
    print: line => io.stderr.write(`${forTerminal(line)}\n`),
  };
}

// The values that no output shows: the tokens of the command line and of the environment.
function givenSecrets(argv, env) {
  const secrets = [env.PA_CONFORMANCE_TOKEN, env.PA_CONFORMANCE_TOKEN_B];
  argv.forEach((arg, index) => {
    const match = /^--token(?:-b)?(?:=(.*))?$/s.exec(arg);
    if (match) secrets.push(match[1] ?? argv[index + 1]);
  });
  return secrets.filter(value => typeof value === 'string' && value !== '');
}

function sessionFailure(error, io, secrets = []) {
  if (error instanceof SessionError) {
    io.stderr.write(`\nThe run stopped before the tests.\n${oneLine(redactText(error.message, secrets))}\n${pageText(error.design) !== '' ? `See the ${pageText(error.design)} of the specification.\n` : ''}`);
    return error.kind === 'home' ? 1 : 2;
  }
  throw error;
}

function describeUsers(ctx) {
  const sources = ctx.userSources();
  const line = user => {
    if (sources[user] === 'given') return 'a token is present (given to the command)';
    if (sources[user] === 'sign-in') return 'a token is present (from a sign-in through OAuth)';
    return 'none';
  };
  return { a: line('a'), b: line('b') };
}

function setupLines(ctx, revisionOption) {
  const users = describeUsers(ctx);
  const tools = Object.keys(ctx.tools).sort();
  const lines = [
    'Portable Artifact conformance suite, version 0.2 (a proposal)',
    `Home: ${ctx.origin}`,
    `MCP endpoint: ${ctx.mcpEndpoint}`,
    `Version of the specification: ${ctx.wire}`,
    `MCP revision: ${revisionOption === 'both' ? `baseline (${REVISIONS.baseline}) and legacy (${REVISIONS.legacy})` : `${revisionOption} (${REVISIONS[revisionOption]})`}`,
    `User a: ${users.a}`,
    `User b: ${users.b}`,
    `Tools (${tools.length}): ${tools.length > 0 ? tools.slice(0, 60).map(name => oneLine(name, 100)).join(', ') : 'none'}`,
  ];
  if (ctx.setup.problems.length > 0) {
    lines.push('', 'Problems before the tests:');
    for (const problem of ctx.setup.problems) lines.push(`  - ${problem}`);
  }
  if (ctx.setup.notes.length > 0) {
    lines.push('', 'Notes from the start of the run:');
    for (const note of ctx.setup.notes) lines.push(`  - ${note}`);
  }
  return lines.map(line => oneLine(redactText(line, ctx.secrets()), 8000));
}

function artifactLines(ctx) {
  if (ctx.artifacts.length === 0) return [];
  const lines = ['', `Artifacts that this run made at the home (${ctx.artifacts.length}). The specification has no operation that deletes an artifact: remove them in the interface of the home.`];
  for (const artifact of ctx.artifacts) lines.push(`  - ${artifact.id}  (kind ${artifact.kind}, user ${artifact.user}${artifact.test ? `, test ${artifact.test}` : ''})${artifact.notes.length > 0 ? `  note: ${artifact.notes.join(' ')}` : ''}`);
  return lines.map(line => oneLine(redactText(line, ctx.secrets())));
}

async function writeJson(file, report, io) {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (file === '-') { io.stdout.write(text); return true; }
  try {
    await writeFile(path.resolve(process.cwd(), file), text);
    return true;
  } catch (error) {
    io.stderr.write(`The JSON report could not be written: ${oneLine(error.code ?? error.message)}. Give a file in a folder that is there.\n`);
    return false;
  }
}

// Finds the problem before the run, which can take minutes and makes artifacts at the home.
async function checkJsonFile(file) {
  if (file === undefined || file === '-') return;
  const full = path.resolve(process.cwd(), file);
  await mkdir(path.dirname(full), { recursive: true }).catch(() => {});
  const folder = await stat(path.dirname(full)).catch(() => null);
  const there = await stat(full).catch(() => null);
  if (folder === null || !folder.isDirectory() || there?.isDirectory()) throw new UsageError('The file that --json names cannot be written: the suite cannot make its folder, or the name is a folder.');
}

// ---------------------------------------------------------------------------------------------
// home
// ---------------------------------------------------------------------------------------------

async function testsFolder(value) {
  if (value === undefined) return HOME_TESTS_DIR;
  const folder = path.resolve(process.cwd(), value);
  try {
    if (!(await stat(folder)).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new UsageError('The folder that --tests names is not there.');
  }
  return folder;
}

async function commandHome(argv, io, env) {
  const { values, positionals } = parseOptions(argv, HOME_OPTIONS);
  if (values.help) { io.stdout.write(USAGE); return 0; }
  if (positionals.length !== 1) throw new UsageError(positionals.length === 0 ? 'Give the origin of the home: pa-conformance home https://home.example' : 'Give one origin only. Each option needs two hyphens.');
  const concurrency = positiveInteger(values.concurrency, '--concurrency') ?? 1;
  const timeoutMs = positiveInteger(values.timeout, '--timeout');
  const options = { ...sessionOptions(values, env, io), origin: positionals[0] };
  await checkJsonFile(options.json);
  const given = givenSecrets(argv, env);
  const jsonToStdout = options.json === '-';
  const out = jsonToStdout ? io.stderr : io.stdout;

  const loaded = await loadTestFiles(await testsFolder(values.tests));
  for (const problem of loaded.errors) io.stderr.write(`The test file ${problem.file} could not be loaded: ${oneLine(problem.message)}\n`);
  const tests = registeredTests();

  let ctx;
  try {
    ctx = await createSession(options);
  } catch (error) {
    const status = sessionFailure(error, io, given);
    if (options.json) {
      const report = jsonReport(combineResults(), { started: new Date().toISOString(), home: null, setup: { ok: false, problems: [error.message], pages: pagesOf(error.design) }, exit_status: status });
      if (!(await writeJson(options.json, redactJson(report, given), io))) return 2;
    }
    return status;
  }

  const started = new Date().toISOString();
  const requirements = await loadRequirements();
  const selected = makeFilter(options.only, requirements.map);
  const progress = result => {
    if (!values.quiet) io.stderr.write(`${forTerminal(`${result.status.padEnd(10)}  ${result.name}${options.revision === 'both' ? `  (MCP ${result.revision})` : ''}`)}\n`);
  };
  // The names in lib/requirements.json are those of the tests of the suite, not of a different folder.
  const common = { tests, concurrency, requirements, requirementPrefix: values.tests === undefined ? 'home/' : false, onResult: progress };
  if (timeoutMs !== undefined) common.timeoutMs = timeoutMs;

  let results;
  try {
    if (!values.quiet) io.stderr.write(`Tests: ${tests.filter(selected).length} of ${tests.length} selected\n`);
    results = await runTests({ ...common, ctx, filter: selected });
    if (options.revision === 'both') {
      // The second run is only for the tests that used the default revision in the first run.
      const used = ctx.usedDefaultRevision;
      const again = await runTests({ ...common, ctx: ctx.withRevision('legacy'), filter: test => selected(test) && used.has(test.name) });
      results = combineResults(results, again);
    }
  } finally {
    await ctx.close();
  }
  for (const problem of loaded.errors) results.warnings.push(`The test file ${problem.file} could not be loaded, so its tests did not run: ${problem.message}`);
  const unknownNeeds = [...new Set(tests.flatMap(test => test.needs).filter(need => !isKnownNeed(need)))];
  for (const need of unknownNeeds) results.warnings.push(`A test lists the precondition "${need}", which the suite does not know. That test gets "skip".`);

  const nothingSelected = options.only.length > 0 && tests.length > 0 && results.length === 0;
  if (nothingSelected) results.warnings.push('No test has a name that starts with a value of --only, or a requirement identifier equal to one. The command ends with status 2.');

  if (results.length === 0 && !nothingSelected) results.warnings.push('No test ran, so this run says nothing about the home. The command ends with status 2.');

  out.write(`${setupLines(ctx, options.revision).join('\n')}\n\n`);
  out.write(redactText(textReport(results, { verbose: values.verbose === true, heading: '' }), ctx.secrets()));
  const made = artifactLines(ctx);
  if (made.length > 0) out.write(`${made.join('\n')}\n`);

  const summary = summaryOf(results);
  let status = 0;
  if (summary.fail > 0 || ctx.setup.problems.length > 0) status = 1;
  else if (loaded.errors.length > 0 || results.length === 0) status = 2;
  if (summary.fail === 0 && ctx.setup.problems.length > 0) out.write('\nResult: the home had problems before the tests (see above). The exit status is 1.\n');

  if (options.json) {
    const report = jsonReport(results, {
      started,
      home: { origin: ctx.origin, mcp: ctx.mcpEndpoint, name: typeof ctx.metadata.name === 'string' ? reportValue(ctx.metadata.name) : null, spec_versions: reportValue(ctx.metadata.spec_versions) },
      spec_version: ctx.wire,
      suite_spec_versions: [...WIRE_VERSIONS],
      revision: options.revision,
      users: { a: { present: ctx.hasUser('a'), source: ctx.userSources().a }, b: { present: ctx.hasUser('b'), source: ctx.userSources().b } },
      tools: Object.keys(ctx.tools).sort().slice(0, 1000).map(name => reportValue(name)),
      only: options.only,
      setup: { ok: ctx.setup.problems.length === 0, problems: [...ctx.setup.problems], notes: [...ctx.setup.notes] },
      artifacts: ctx.artifacts.map(artifact => ({ id: artifact.id, kind: artifact.kind, user: artifact.user, test: artifact.test, version: artifact.version, notes: artifact.notes })),
      exit_status: status,
    });
    if (!(await writeJson(options.json, redactJson(report, ctx.secrets()), io)) && status === 0) status = 2;
  }
  return status;
}

// ---------------------------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------------------------

async function commandList(argv, io) {
  const { values, positionals } = parseOptions(argv, LIST_OPTIONS);
  if (values.help) { io.stdout.write(USAGE); return 0; }
  if (positionals.length > 0) throw new UsageError('"list" takes no argument other than --json and --tests <folder>.');
  const loaded = await loadTestFiles(await testsFolder(values.tests));
  const tests = registeredTests();
  const requirements = await loadRequirements();
  const warnings = [...requirements.warnings, ...registryWarnings(tests, requirements.map, values.tests === undefined ? 'home/' : false)];
  for (const problem of loaded.errors) warnings.push(`The test file ${problem.file} could not be loaded: ${problem.message}`);
  for (const need of new Set(tests.flatMap(test => test.needs).filter(item => !isKnownNeed(item)))) warnings.push(`A test lists the precondition "${need}", which the suite does not know.`);
  const rows = tests.map(test => ({
    name: test.name,
    requirement: requirements.map.has(test.name) ? requirements.map.get(test.name).join(', ') : null,
    title: test.title,
    pages: pagesOf(test.design),
    needs: [...test.needs],
    file: test.file,
  }));
  const unlabeled = rows.filter(row => row.requirement === null).length;

  if (values.json) {
    io.stdout.write(`${JSON.stringify({ suite: 'portable-artifact-conformance', spec_versions: [...WIRE_VERSIONS], tests: rows, without_requirement: unlabeled, needs: NEEDS, warnings }, null, 2)}\n`);
    return loaded.errors.length > 0 ? 2 : 0;
  }
  const lines = [];
  for (const row of rows) {
    lines.push(`${row.name}  [${row.requirement ?? 'no requirement identifier'}]${row.pages.length > 0 ? `  ${row.pages.map(title => `"${title}"`).join(', ')}` : ''}${row.needs.length > 0 ? `  needs: ${row.needs.join(', ')}` : ''}`);
    lines.push(`    ${row.title}`);
  }
  if (rows.length > 0) lines.push('');
  lines.push(`${rows.length} ${rows.length === 1 ? 'test' : 'tests'}. ${unlabeled} with no requirement identifier in lib/requirements.json.`);
  if (rows.length === 0) lines.push('The folder of the tests has no test file yet.');
  if (warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of warnings) lines.push(`  - ${warning}`);
  }
  io.stdout.write(`${lines.map(forTerminal).join('\n')}\n`);
  return loaded.errors.length > 0 ? 2 : 0;
}

// ---------------------------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------------------------

async function commandFixtures(argv, io) {
  // lib/fixtures.mjs owns the fixture files and this command: with no option it makes the folder
  // fixtures/ again, --check compares, --list lists. The command line adds --json (a list as JSON).
  if (!argv.includes('--json')) {
    let module = null;
    try {
      module = await import(pathToFileURL(path.join(SUITE_ROOT, 'lib', 'fixtures.mjs')).href);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    }
    if (module !== null && typeof module.fixturesCommand === 'function') {
      return module.fixturesCommand(argv, { dir: FIXTURES_DIR, write: text => io.stdout.write(text) });
    }
  }
  const { values, positionals } = parseOptions(argv, FIXTURES_OPTIONS);
  if (values.help) { io.stdout.write(USAGE); return 0; }
  if (positionals.length > 0) throw new UsageError('"fixtures" takes no argument other than --json.');
  let cases;
  try {
    cases = await loadFixtureIndex(FIXTURES_DIR);
  } catch (error) {
    if (error instanceof SessionError) { io.stderr.write(`${forTerminal(error.message)}\n`); return 2; }
    throw error;
  }
  const rows = [...cases.entries()].map(([name, item]) => ({
    name,
    kind: item.kind ?? null,
    entry: item.entry ?? null,
    files: Array.isArray(item.files) ? item.files.map(file => file?.path ?? null) : [],
    expect: item.expect ?? null,
  }));
  if (values.json) {
    io.stdout.write(`${JSON.stringify({ fixtures: rows }, null, 2)}\n`);
    return 0;
  }
  const lines = [];
  for (const row of rows) {
    const expect = row.expect === null ? '' : `  expect: ${typeof row.expect === 'string' ? row.expect : JSON.stringify(row.expect)}`.slice(0, 200);
    lines.push(`${row.name}  kind ${row.kind ?? '?'}  entry ${row.entry ?? '(the kind gives it)'}  ${row.files.length} ${row.files.length === 1 ? 'file' : 'files'}${expect}`);
  }
  lines.push(rows.length === 0 ? 'There is no fixture case: fixtures/index.json is not there or it is empty.' : `${rows.length} fixture ${rows.length === 1 ? 'case' : 'cases'}.`);
  if (values.list !== true) lines.push('(This copy of the suite has no lib/fixtures.mjs, so the command can only list the cases.)');
  io.stdout.write(`${lines.map(forTerminal).join('\n')}\n`);
  return 0;
}

// ---------------------------------------------------------------------------------------------
// probe
// ---------------------------------------------------------------------------------------------

// What the probe page at a home declares: one capability of the standard, and one name that no host knows.
// tests/home/display.mjs declares the same for the page that it makes itself.
const PROBE_CAPABILITIES = ['storage', 'x-conformance-unknown'];

/**
 * A port of this computer for the server that watches the probe page. The page is made now, and the command "home" is a
 * different run that starts the server later, so the address must be in the page. The port is below the ranges that
 * the systems use for outgoing connections, so it is probably free also then. If not, those tests tell it and skip.
 */
async function probePort() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = 20000 + randomInt(10000);
    const free = await new Promise(resolve => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
  return null;
}

/** The files of the probe page, with the target address and the declared capabilities in its settings. */
async function preparedProbe(files) {
  const port = await probePort();
  const { PROBE_FILES } = await import(pathToFileURL(path.join(SUITE_ROOT, 'lib', 'fixtures.mjs')).href);
  const own = new Set(files.map(file => file.path));
  const more = PROBE_FILES.filter(file => !own.has(file.path)).map(file => ({ path: file.path, bytes: Buffer.from(file.text, 'utf8') }));
  return [...files, ...more].map(file => (file.path !== 'index.html' ? file : {
    path: file.path,
    bytes: Buffer.from(withProbeSettings(Buffer.from(file.bytes).toString('utf8'), {
      ...(port === null ? {} : { target: `http://127.0.0.1:${port}/` }), declared: PROBE_CAPABILITIES,
    }), 'utf8'),
  }));
}

async function probeFiles() {
  const files = [];
  const walk = async (folder, prefix) => {
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(full, `${prefix}${entry.name}/`);
      else if (entry.isFile()) files.push({ path: `${prefix}${entry.name}`, bytes: await readFile(full) });
      if (files.length > 200) throw new Error('fixtures/probe has more than 200 files.');
    }
  };
  await walk(PROBE_DIR, '');
  return files;
}

async function readProbeWithChrome(chrome, address, io) {
  let module;
  try {
    module = await import(pathToFileURL(path.join(SUITE_ROOT, 'lib', 'chrome.mjs')).href);
  } catch (error) {
    io.stderr.write(`lib/chrome.mjs could not be loaded (${forTerminal(error.message)}). Open the address in a browser yourself.\n`);
    return 2;
  }
  const { withChrome, openPage, readProbe, readFrameElement, readFrameResponse, closePage } = module;
  if (![withChrome, openPage, readProbe].every(item => typeof item === 'function')) {
    io.stderr.write('lib/chrome.mjs does not export withChrome, openPage and readProbe. Open the address in a browser yourself.\n');
    return 2;
  }
  io.stderr.write('The suite starts the browser with a new, empty profile. It can read the probe only if the artifact opens with no sign-in.\n');
  try {
    const report = await withChrome({ chromePath: chrome }, async browser => {
      const page = await openPage(browser, address, { timeoutMs: 30_000 });
      try {
        const probe = await readProbe(page, { where: 'any', timeoutMs: 30_000 });
        const element = typeof readFrameElement === 'function' ? await readFrameElement(page, probe.frameId) : null;
        const response = typeof readFrameResponse === 'function' ? readFrameResponse(page, probe.frameId) : null;
        return {
          address,
          frame: {
            url: probe.frameUrl,
            is_top: probe.isTop,
            out_of_process: probe.outOfProcess,
            sandbox: element ? element.sandbox : null,
            status: response ? response.status : null,
            content_security_policy: response ? response.headers['content-security-policy'] ?? null : null,
          },
          clicked: probe.clicked,
          result: probe.result,
        };
      } finally {
        if (typeof closePage === 'function') await closePage(page);
      }
    });
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    io.stderr.write(`The probe could not be read with the browser: ${forTerminal(error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  }
}

async function commandProbe(argv, io, env) {
  const { values, positionals } = parseOptions(argv, HOME_OPTIONS);
  if (values.help) { io.stdout.write(USAGE); return 0; }
  if (positionals.length > 1) throw new UsageError('Give one origin only. Each option needs two hyphens.');
  let files;
  try {
    files = await probeFiles();
  } catch (error) {
    io.stderr.write(`The probe page is not in fixtures/probe (${forTerminal(error.code ?? error.message)}).\n`);
    return 2;
  }
  if (!files.some(file => file.path === 'index.html')) {
    io.stderr.write('fixtures/probe has no index.html.\n');
    return 2;
  }
  if (positionals.length === 0) {
    io.stdout.write([
      'The probe is a page artifact that reports what the sandbox of a host permits.',
      `Its files are in ${PROBE_DIR} (${files.length} ${files.length === 1 ? 'file' : 'files'}).`,
      'To put it at a home:   pa-conformance probe <origin> --token <token>',
      'To read it also:       add --chrome <path of Chrome>',
      'If the home has no artifact_create: make a page artifact from these files in the interface of the home, then',
      'give its address:      pa-conformance probe <origin> --artifact <id> --chrome <path>',
      '',
    ].join('\n'));
    return 0;
  }

  let ctx;
  try {
    ctx = await createSession({ ...sessionOptions(values, env, io), origin: positionals[0] });
  } catch (error) {
    return sessionFailure(error, io, givenSecrets(argv, env));
  }
  const shown = text => oneLine(redactText(text, ctx.secrets()));
  try {
    let address = ctx.givenArtifact;
    if (address === null) {
      try {
        const descriptor = await ctx.newArtifact({ kind: 'page', files: await preparedProbe(files), title: 'Conformance suite: probe page', capabilities: [...PROBE_CAPABILITIES] });
        address = descriptor.id;
      } catch (error) {
        if (error instanceof TestStop) {
          io.stderr.write(`The suite cannot put the probe at this home. ${shown(error.reason)}\nMake a page artifact from the files in ${PROBE_DIR} in the interface of the home, then give its address with --artifact <id>.\n`);
          return 2;
        }
        io.stderr.write(`${shown(error instanceof Error ? error.message : String(error))}\n`);
        return 1;
      }
      io.stdout.write(`The probe is at: ${shown(address)}\nThe design has no operation that deletes an artifact: remove it in the interface of the home when you are done.\n`);
    } else {
      io.stdout.write(`The probe is at: ${shown(address)} (given with --artifact)\n`);
    }
    if (!ctx.chrome) {
      io.stdout.write('Open the address in a browser, signed in to the home. The page shows what the sandbox permits.\nTo read it with a browser that the suite starts, give --chrome <path>.\n');
      return 0;
    }
    // The address came from the home. The browser of the suite opens only an address of that home.
    try {
      if (usableAddress(address, ctx.origin).origin !== ctx.origin) throw new Error('its origin is not the origin of the home');
    } catch (error) {
      io.stderr.write(`The suite does not open this address in the browser: ${shown(error.message)}.\n`);
      return ctx.givenArtifact === null ? 1 : 2;
    }
    return await readProbeWithChrome(ctx.chrome, address, io);
  } finally {
    await ctx.close();
  }
}

// ---------------------------------------------------------------------------------------------
// schemas
// ---------------------------------------------------------------------------------------------

async function commandSchemas(argv, io) {
  const { values, positionals } = parseOptions(argv, { check: 'flag', write: 'flag', help: 'flag' });
  if (values.help) { io.stdout.write(USAGE); return 0; }
  if (positionals.length > 0 || (values.check && values.write)) throw new UsageError('"schemas" takes one of --check and --write, or nothing.');
  const { checkSchemas, schemaFiles, writeSchemas } = await import('../lib/schemas.mjs');
  if (!values.check && !values.write) {
    const names = await schemaFiles();
    io.stdout.write(`${names.map(name => oneLine(name)).join('\n')}\n${names.length} schemas.\n`);
    return 0;
  }
  try {
    if (values.write) {
      const written = await writeSchemas();
      io.stdout.write(`${written.files.length} schemas are in ${written.dir}. ${written.changed.length} changed, ${written.removed.length} removed.\n`);
      return 0;
    }
    const problems = await checkSchemas();
    if (problems.length === 0) { io.stdout.write('The schemas of the suite are the same as those of the repository.\n'); return 0; }
    io.stdout.write(`${problems.map(item => `${item.problem.padEnd(10)} ${oneLine(item.file)}`).join('\n')}\nThe schemas of the suite are not those of the repository. Run "pa-conformance schemas --write" to copy them again.\n`);
    return 1;
  } catch (error) {
    if (error?.code !== 'NO_SOURCE') throw error;
    io.stderr.write(`${oneLine(error.message)}\n`);
    return 2;
  }
}

// ---------------------------------------------------------------------------------------------
// requirements
// ---------------------------------------------------------------------------------------------

async function commandRequirements(argv, io) {
  const { values, positionals } = parseOptions(argv, { check: 'flag', write: 'flag', help: 'flag' });
  if (values.help) { io.stdout.write(USAGE); return 0; }
  if (positionals.length > 0 || (values.check && values.write)) throw new UsageError('"requirements" takes one of --check and --write, or nothing.');
  const { buildRequirementMaps, readRequirementSources, syncRequirementMaps } = await import('../lib/requirement-map.mjs');
  const sources = await readRequirementSources();
  if (sources === null) {
    io.stderr.write('docs/conformance/requirements.json of the repository is not there, so the command cannot find the identifiers.\n');
    return 2;
  }
  const loaded = await loadTestFiles(await testsFolder(undefined));
  if (loaded.errors.length > 0) {
    io.stderr.write(`The test file ${oneLine(loaded.errors[0].file)} could not be loaded: ${oneLine(loaded.errors[0].message)}\n`);
    return 2;
  }
  const { SCENARIOS } = await import('../test-home/scenarios/index.mjs');
  const maps = buildRequirementMaps({ ...sources, tests: registeredTests().map(test => test.name), scenarios: SCENARIOS.map(scenario => scenario.name) });
  const lines = maps.problems.map(problem => `problem  ${oneLine(problem)}`);
  const changed = values.check || values.write ? await syncRequirementMaps(maps, { write: values.write === true }) : [];
  if (!values.check && !values.write) for (const row of maps.uncovered) lines.push(`no test  ${row.id} [${row.label}] ${oneLine(row.text)}`);
  for (const file of changed) lines.push(values.write ? `${file} was written again.` : `${file} is not correct. Run "pa-conformance requirements --write".`);
  const open = maps.uncovered.filter(row => row.label === 'tested').length;
  lines.push(`${sources.published.length} requirements. ${sources.published.length - maps.uncovered.length} have a test or a scenario. ${open} have the label "tested" and no test or scenario.`);
  io.stdout.write(`${lines.join('\n')}\n`);
  return maps.problems.length > 0 || (values.check && changed.length > 0) ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// test-home
// ---------------------------------------------------------------------------------------------

async function commandTestHome(argv, io) {
  try {
    await stat(TEST_HOME_SERVER);
  } catch {
    io.stderr.write('The test home is not in this copy of the suite: test-home/server.mjs is not there.\n');
    return 2;
  }
  // The test home is a program of its own. It gets the options as they are.
  return new Promise(resolve => {
    const child = spawn(process.execPath, [TEST_HOME_SERVER, ...argv], { stdio: 'inherit' });
    const forward = signal => { try { child.kill(signal); } catch { /* the child is gone */ } };
    const onInt = () => forward('SIGINT');
    const onTerm = () => forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    const done = status => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      resolve(status);
    };
    child.on('error', error => {
      io.stderr.write(`The test home could not start: ${forTerminal(error.message)}\n`);
      done(2);
    });
    child.on('exit', (code, signal) => done(code ?? (signal ? 1 : 0)));
  });
}

// ---------------------------------------------------------------------------------------------

/**
 * Runs the command line and gives the exit status.
 *   argv  the arguments after the name of the program
 *   io    { stdout, stderr } with write(text)
 *   env   the environment variables
 */
export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }, env = process.env) {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'home': return await commandHome(rest, io, env);
      case 'list': return await commandList(rest, io);
      case 'requirements': return await commandRequirements(rest, io);
      case 'fixtures': return await commandFixtures(rest, io);
      case 'probe': return await commandProbe(rest, io, env);
      case 'schemas': return await commandSchemas(rest, io);
      case 'test-home': return await commandTestHome(rest, io);
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.stdout.write(USAGE);
        return command === undefined ? 2 : 0;
      case '--version':
        io.stdout.write('portable-artifact-conformance 0.2.0\n');
        return 0;
      default:
        throw new UsageError('Unknown command. The commands are: home, list, requirements, fixtures, probe, schemas, test-home.');
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`${error.message}\nFor help: pa-conformance --help\n`);
      return 2;
    }
    if (error instanceof SessionError) return sessionFailure(error, io, givenSecrets(rest, env));
    io.stderr.write(`The suite stopped with an error of its own: ${forTerminal(redactText(error instanceof Error ? (error.stack ?? error.message) : String(error), givenSecrets(rest, env)))}\n`);
    return 2;
  }
}

async function isMain() {
  if (!process.argv[1]) return false;
  try {
    return (await realpath(process.argv[1])) === (await realpath(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (await isMain()) {
  // A test can leave a promise that nobody waits for. Its error must not stop the run, and must not
  // look like a home that failed.
  let strayErrors = 0;
  process.on('unhandledRejection', error => {
    strayErrors += 1;
    const text = redactText(error instanceof Error ? error.message : String(error), givenSecrets(process.argv.slice(2), process.env));
    if (strayErrors <= 20) process.stderr.write(`An error came from a promise that no test waited for: ${oneLine(text)}\n`);
  });
  // The reader of the output can close it early, for example `pa-conformance list | head`.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', error => { if (error.code === 'EPIPE') process.exit(2); });
  let status = await main(process.argv.slice(2));
  if (strayErrors > 0 && status === 0) status = 2;
  // A test that the suite stopped at its time limit can still hold a connection open. Write all
  // output, then end the process with the status.
  process.exitCode = status;
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write('', () => resolve()))));
  process.exit(status);
}
