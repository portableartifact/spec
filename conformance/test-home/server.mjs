#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The test home for client vendors: `pa-conformance test-home`.
//
// It starts one small home for each scenario and prints one link for each. The person who tests a client gives
// the link to the client and does what the scenario says. The test home records each request, and gives a
// verdict for each scenario: pass, fail, or a question that a person must answer. It decides only from the
// requests that it sees.

import { createServer } from 'node:http';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

import { CORS, Registry, ScenarioHome } from './home.mjs';
import { RequestLog, clean, formatEntry, recordHeaders, recordQuery } from './log.mjs';
import { SCENARIOS } from './scenarios/index.mjs';
import { requirementsOf, scenarioId, scenarioNamesFrom } from './scenarios/ids.mjs';
import { inputSchemaOf, BASE_TOOLS } from './tools.mjs';
import { verdictOf } from './verdicts.mjs';
import { pageText } from '../lib/pages.mjs';

const LOOPBACK = '127.0.0.1';

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

/** The listener that a correct client does not use. It records each request and has no data. */
function canaryHandler(log, registry) {
  return (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://canary.invalid');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const entry = log.add({
      listener: 'canary',
      what: 'canary',
      method: clean(req.method, 20),
      path: clean(url.pathname, 300),
      query: recordQuery(url.searchParams),
      headers: recordHeaders(req.headers),
      token: req.headers.authorization ? 'misplaced' : 'none',
      status: 404,
    });
    Object.assign(entry, registry.redactAll(entry));
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json', ...CORS });
    res.end('{"error":"not_found"}');
  };
}

/**
 * Starts the test home.
 *
 * options:
 *   only             names of scenarios or identifiers (C-nn). Default: each scenario.
 *   port             the first port. Each listener gets the next port. Default: free ports.
 *   originPattern    for example "https://{name}.test-home.example": the test home is behind a proxy that you
 *                    operate. Then it has one listener, and the Host header selects the scenario.
 *   listenAddress    the address of that one listener. Default 127.0.0.1.
 *   fetchDocument    (for self tests) how the authorization server gets the document of a client
 *   answerTimeoutMs  (for self tests) how long the home waits for an answer to its own requests
 *   responseLimits   (for self tests) how much of a response that does not end the home sends, see home.mjs
 *
 * -> { scenarios: [{ name, id, requirements, title, prompt, link, home, verdict() }], verdicts(), close() }
 */
export async function startTestHome({ only = [], port = 0, originPattern = null, listenAddress = LOOPBACK, fetchDocument, answerTimeoutMs, responseLimits, scenarios: all = SCENARIOS } = {}) {
  const selected = selectScenarios(only, all);
  const registry = new Registry();
  const servers = [];
  const byHost = new Map();
  let nextPort = port;

  const open = async (host, fixedPort = null) => {
    // The handler comes after the port is known, because a home needs its own origin.
    const slot = { handler: (req, res) => res.writeHead(503).end() };
    const server = createServer((req, res) => slot.handler(req, res));
    servers.push(server);
    const wanted = fixedPort ?? (nextPort === 0 ? 0 : nextPort++);
    slot.port = await listen(server, wanted, host);
    return slot;
  };
  const originOf = (name) => new URL(originPattern.replace('{name}', name)).origin;

  const running = [];
  try {
    if (originPattern !== null) {
      if (!originPattern.includes('{name}') || new URL(originPattern.replace('{name}', 'x')).pathname !== '/') {
        throw new UsageError('--origin-pattern has "{name}" and no path, for example https://{name}.test-home.example');
      }
      const slot = await open(listenAddress, port);
      slot.handler = (req, res) => {
        const handler = byHost.get(String(req.headers.host ?? '').toLowerCase());
        if (handler) handler(req, res);
        else res.writeHead(404, { 'content-type': 'text/plain' }).end('No scenario has this host name.\n');
      };
    }
    /** Opens an origin for a part of a scenario. `set` gives it its handler. */
    const openOrigin = async (name) => {
      if (originPattern === null) {
        const slot = await open(LOOPBACK);
        return { origin: `http://${LOOPBACK}:${slot.port}`, set: (handler) => { slot.handler = handler; } };
      }
      const origin = originOf(name);
      return { origin, set: (handler) => { byHost.set(new URL(origin).host, handler); } };
    };

    for (const scenario of selected) {
      const log = new RequestLog();
      const common = { log, registry, mode: originPattern === null ? 'local' : 'public', fetchDocument, ...(answerTimeoutMs === undefined ? {} : { answerTimeoutMs }), ...(responseLimits === undefined ? {} : { responseLimits }) };
      let canary = null;
      let outside = null;
      let second = null;
      if (scenario.needsCanary) {
        const slot = await open(LOOPBACK, originPattern === null ? null : 0);
        slot.handler = canaryHandler(log, registry);
        // On this computer, the link of the scenario has the host name 127.0.0.1. The canary has a different loopback
        // host name, because some addresses of a home can have a different port of the same host name.
        canary = `http://${originPattern === null ? 'localhost' : LOOPBACK}:${slot.port}`;
        if (originPattern === null) {
          // Some clients try only ::1 for "localhost". A computer with no IPv6 has no such address.
          const twin = createServer((req, res) => slot.handler(req, res));
          await listen(twin, slot.port, '::1').then(() => servers.push(twin), () => {});
        }
        outside = canary;
        if (originPattern !== null) {
          const other = await openOrigin(`${scenario.name}-outside`);
          other.set(canaryHandler(log, registry));
          outside = other.origin;
        }
      }
      if (scenario.needsSecond) {
        const other = await openOrigin(`${scenario.name}-second`);
        second = new ScenarioHome({ ...common, origin: other.origin, listener: 'second' });
        other.set((req, res) => second.handle(req, res));
      }
      const own = await openOrigin(scenario.name);
      const home = new ScenarioHome({ ...common, origin: own.origin, canary, outside, second });
      scenario.setup(home);
      own.set((req, res) => home.handle(req, res));
      running.push({
        name: scenario.name,
        id: scenarioId(scenario.name),
        requirements: requirementsOf(scenario.name),
        title: scenario.title,
        design: scenario.design,
        prompt: scenario.prompt,
        link: home.link,
        home,
        log,
        verdict: () => verdictOf(scenario, home),
      });
    }
  } catch (error) {
    await closeAll(servers);
    throw error;
  }
  return {
    scenarios: running,
    verdicts: () => running.map((item) => item.verdict()),
    close: () => closeAll(servers),
  };
}

async function closeAll(servers) {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
}

class UsageError extends Error {}

function selectScenarios(only, all) {
  if (only.length === 0) return all;
  const names = all.map((scenario) => scenario.name);
  const wanted = new Set();
  for (const text of only) {
    const found = scenarioNamesFrom(text, names);
    if (found.length === 0) throw new UsageError(`No scenario has the name or the identifier ${JSON.stringify(clean(text, 80))}. Use --list to see them.`);
    for (const name of found) wanted.add(name);
  }
  return all.filter((scenario) => wanted.has(scenario.name));
}

// ---------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------

const LABELS = { pass: 'PASS', fail: 'FAIL', person: 'NEEDS A PERSON TO JUDGE', 'not-run': 'NOT RUN' };

/** The text for one verdict, with the log if `entries` is there. */
export function verdictText(verdict, entries = null) {
  const ids = verdict.requirements.length > 0 ? verdict.requirements.join(', ') : 'no identifier on the conformance page';
  const lines = [`${LABELS[verdict.status]}  ${verdict.scenario}  (${ids}${pageText(verdict.design) === '' ? '' : `; ${pageText(verdict.design)}`})`, `  ${verdict.title}.`];
  if (verdict.status !== 'not-run') {
    for (const reason of verdict.reasons) {
      lines.push(`  ${reason.requirement && verdict.status === 'fail' ? `${reason.requirement}: ` : ''}${reason.message}${reason.request ? ` (request ${reason.request})` : ''}`);
    }
  }
  if (verdict.question) lines.push(`  Question: ${verdict.question}`);
  if (entries !== null) lines.push(...(entries.length > 0 ? ['  Requests:', ...entries.map((entry) => `  ${formatEntry(entry)}`)] : []));
  return `${lines.join('\n')}\n`;
}

export function summaryOf(verdicts) {
  const summary = { total: verdicts.length, pass: 0, fail: 0, person: 0, 'not-run': 0 };
  for (const verdict of verdicts) summary[verdict.status] += 1;
  return summary;
}

/** The full report. The log of a scenario is in it when the scenario did not pass, or with `verbose`. */
export function textReport(testHome, { verbose = false } = {}) {
  const verdicts = testHome.verdicts();
  const parts = verdicts.map((verdict, index) => {
    const { log } = testHome.scenarios[index];
    return verdictText(verdict, verbose || verdict.status === 'fail' || verdict.status === 'person' ? log.entries : null);
  });
  const summary = summaryOf(verdicts);
  parts.push(
    `${summary.total} scenarios: ${summary.pass} pass, ${summary.fail} fail, ${summary.person} need a person to judge, ${summary['not-run']} not run.\n` +
      'The test home decides only from the requests that it saw. The requirements that the conformance page labels "attested" need a statement by you.\n',
  );
  return parts.join('\n');
}

/** The report as data, with the log of each scenario. */
export function jsonReport(testHome) {
  const verdicts = testHome.verdicts();
  return {
    suite: 'portable-artifact-conformance',
    part: 'test-home',
    specVersion: '0.2',
    summary: summaryOf(verdicts),
    scenarios: verdicts.map((verdict, index) => ({ ...verdict, link: testHome.scenarios[index].link, log: testHome.scenarios[index].log.toJSON() })),
  };
}

// ---------------------------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------------------------

const HELP = `pa-conformance test-home [options]

Starts the test home for the developer of a client. It prints one link for each scenario, with the steps to do.
Give the link to the client and do the steps. Then type the name of the scenario to see its verdict.

While it runs, type:
  <name>      the verdict and the requests of one scenario (or of each scenario of an identifier, such as C-022)
  (nothing)   the verdict of each scenario that got a request
  quit        stop, and print the full report. Ctrl-C does the same.

Options:
  --only <name>          Start only this scenario, or the scenarios of this identifier. Repeat the option for more.
  --list                 Print the scenarios and stop.
  --port <number>        The first port. Without it, the test home uses free ports.
  --origin-pattern <p>   For a client that cannot connect to this computer, or that accepts only https. An origin
                         with {name}, for example https://{name}.test-home.example. A proxy that you operate sends
                         the requests for each of those hosts to the one port of the test home (--port) and keeps
                         the Host header. Two scenarios use the names <name>-second and <name>-outside too.
  --listen <address>     With --origin-pattern: the address of the one listener. The default is 127.0.0.1.
  --report <file>        Write the full report as JSON to this file at the end.
  --json                 Print JSON, one object on a line: {"event":"started"} and {"event":"finished"}.
  --verbose              Show the requests of each scenario in the report, also when it passed.
  --help                 Print this text.

Verdicts: pass, fail, "needs a person to judge" (with the question), and "not run".
Exit status: 0 when no scenario failed (read the questions and the scenarios that did not run), 1 when a scenario
failed, 2 when the test home could not start.

The data of the test home is not real. Its sign-in has no password. Do not put real data into it.
`;

function parseArguments(argv) {
  const options = { only: [], list: false, port: 0, originPattern: null, listenAddress: LOOPBACK, report: null, json: false, verbose: false, help: false };
  const values = { '--only': null, '--port': 'port', '--origin-pattern': 'originPattern', '--listen': 'listenAddress', '--report': 'report' };
  const switches = { '--list': 'list', '--json': 'json', '--verbose': 'verbose', '--help': 'help', '-h': 'help' };
  for (let index = 0; index < argv.length; index += 1) {
    const at = argv[index].startsWith('--') ? argv[index].indexOf('=') : -1;
    const name = at === -1 ? argv[index] : argv[index].slice(0, at);
    if (Object.hasOwn(switches, name) && at === -1) {
      options[switches[name]] = true;
      continue;
    }
    if (!Object.hasOwn(values, name)) throw new UsageError(`Unknown option: ${clean(name, 80)}. Use --help.`);
    const value = at === -1 ? argv[(index += 1)] : argv[index].slice(at + 1);
    if (value === undefined || value === '') throw new UsageError(`${name} needs a value.`);
    if (name === '--only') options.only.push(...value.split(',').filter(Boolean));
    else options[values[name]] = value;
  }
  options.port = Number(options.port);
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65000) throw new UsageError('--port is a number from 1 to 65000.');
  if (options.originPattern !== null && options.port === 0) throw new UsageError('--origin-pattern needs --port, because your proxy must know the port.');
  if (options.originPattern === null && options.listenAddress !== LOOPBACK) throw new UsageError('--listen works only with --origin-pattern.');
  return options;
}

function scenarioText(item) {
  const ids = item.requirements.length > 0 ? item.requirements.join(', ') : 'no identifier on the conformance page';
  return `${item.name}  (${ids})\n  ${item.title}.\n  Link: ${item.link}\n  Do: ${item.prompt}\n`;
}

/** Runs the command. -> the exit status */
export async function main(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, onSignal = null } = {}) {
  let options;
  let testHome;
  try {
    options = parseArguments(argv);
    if (options.help) {
      stdout.write(HELP);
      return 0;
    }
    if (options.list) {
      const list = selectScenarios(options.only, SCENARIOS).map(({ name, title, design, prompt }) => ({ name, id: scenarioId(name), requirements: requirementsOf(name), title, design, prompt }));
      if (options.json) stdout.write(`${JSON.stringify(list)}\n`);
      else for (const item of list) stdout.write(`${item.name.padEnd(30)} ${(item.requirements.join(', ') || '-').padEnd(18)} ${item.title}\n`);
      return 0;
    }
    testHome = await startTestHome(options);
  } catch (error) {
    stderr.write(`${clean(error.message, 500)}\n`);
    return 2;
  }

  if (options.json) {
    stdout.write(`${JSON.stringify({ event: 'started', scenarios: testHome.scenarios.map(({ name, id, requirements, title, design, prompt, link }) => ({ name, id, requirements, title, design, prompt, link })) })}\n`);
  } else {
    stdout.write('The test home runs. Its data is not real, and its sign-in has no password.\n\n');
    for (const item of testHome.scenarios) stdout.write(`${scenarioText(item)}\n`);
    if (BASE_TOOLS.some((tool) => !inputSchemaOf(tool).published)) {
      stdout.write('Note: the published input schemas are not on this computer. The tool list has small schemas of the test home.\n');
    }
    stdout.write('Type the name of a scenario for its verdict, or "quit" for the full report.\n');
  }

  const names = testHome.scenarios.map((item) => item.name);
  await new Promise((resolve) => {
    if (onSignal) onSignal(resolve);
    const lines = createInterface({ input: stdin, terminal: false });
    lines.on('line', (line) => {
      const text = line.trim();
      if (text === 'quit' || text === 'exit') {
        lines.close();
        resolve();
        return;
      }
      if (options.json) return;
      const wanted = text === '' ? testHome.scenarios.filter((item) => item.log.size > 0).map((item) => item.name) : scenarioNamesFrom(text, names);
      if (wanted.length === 0) stdout.write(text === '' ? 'No scenario got a request.\n' : 'No scenario has this name or identifier.\n');
      for (const item of testHome.scenarios) if (wanted.includes(item.name)) stdout.write(`\n${verdictText(item.verdict(), text === '' ? null : item.log.entries)}`);
    });
    // The end of the standard input does not stop the test home: it can run with no terminal.
  });

  const report = jsonReport(testHome);
  if (options.json) stdout.write(`${JSON.stringify({ event: 'finished', ...report })}\n`);
  else stdout.write(`\n${textReport(testHome, options)}`);
  let status = report.summary.fail > 0 ? 1 : 0;
  if (options.report) {
    try {
      mkdirSync(dirname(resolve(options.report)), { recursive: true });
      writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
    } catch (error) {
      stderr.write(`The report file could not be written (${clean(String(error.code), 40)}).\n`);
      status = 2;
    }
  }
  await testHome.close();
  return status;
}

const isProgram = process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isProgram) {
  // pa-conformance gives the signal to this program too, thus a signal can come two times. The second has no effect.
  const status = await main(process.argv.slice(2), {
    onSignal: (stop) => {
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    },
  });
  await new Promise((resolve) => process.stdout.write('', resolve));
  process.exit(status);
}
