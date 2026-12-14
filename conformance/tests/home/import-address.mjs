// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of the download that a home does for `bundle_url` (page "Bundle", `bundle_url`): no credential, no text of the
// response in an error, limits, and no encoding of the content.
//
// A home gets a bundle only from the addresses that it selects. Thus the operator of the home must approve the origin
// of the suite, and give it with --bundle-origin. The suite listens there during the run. With no such option, these
// tests are skipped. The tests of the addresses that a home must refuse are in bundle.mjs, and need no option.

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

import { hostileBundle } from '../../lib/bundle.mjs';
import { defineTest, stopAsSkip, stopAsUntestable } from '../../lib/runner.mjs';
import { toolFailure } from '../../lib/session.mjs';
import { importSource, isObject, oncePerRun, remember } from './bundle.mjs';

const HOW = 'To run this test: let the operator of the home approve an origin of this computer, for example http://127.0.0.1:20700, as an address from which the home gets bundles, and give it with --bundle-origin http://127.0.0.1:20700.';
const CALL_LIMIT_MS = 90_000;
const TEST_LIMIT_MS = 400_000;
const MOST_BYTES = 1024 * 1024 * 1024;
const NEEDS = ['user', 'import'];

/** The server of the suite at --bundle-origin, one for each run. Each test has paths of its own. */
const server = oncePerRun('bundle-server', async ctx => {
  const origin = ctx.options.bundleOrigin;
  if (!origin) return stopAsSkip(`The run has no --bundle-origin. ${HOW}`);
  const { port } = new URL(origin);
  const answers = new Map(); // path -> (req, res) => void
  const requests = [];
  const http = createServer((req, res) => {
    const path = String(req.url);
    requests.push({ path, method: req.method, headers: req.headers });
    if (requests.length > 10_000) requests.shift();
    const answer = answers.get(path);
    if (answer) return answer(req, res);
    res.writeHead(404);
    return res.end();
  });
  http.on('connection', socket => { socket.on('error', () => {}); socket.unref(); });
  try {
    await new Promise((resolve, reject) => { http.once('error', reject); http.listen(Number(port), '127.0.0.1', resolve); });
  } catch (error) {
    return stopAsSkip(`The suite could not listen at ${origin} (${error.code ?? error.message}). Is a different program there?`);
  }
  http.unref();
  return {
    origin,
    /** A new address that gives this answer. -> { url, path, seen() } */
    put(answer, path = `/${randomBytes(12).toString('hex')}.artifact.zip`) {
      answers.set(path, answer);
      return { url: `${origin}${path}`, path, seen: () => requests.filter(item => item.path === path) };
    },
  };
});

/** artifact_import of an address, with a longer time than other calls. */
async function importFrom(ctx, url) {
  let result;
  try {
    result = await ctx.mcp('a').callTool('artifact_import', { bundle_url: url }, { timeoutMs: CALL_LIMIT_MS });
  } catch (error) {
    if (error?.timedOut === true) return { timedOut: true };
    throw error;
  }
  const failure = toolFailure(result);
  const body = isObject(result.structured) ? result.structured : result.textJson;
  if (failure === null && typeof body?.id === 'string') remember(ctx, body);
  return { ok: failure === null, code: failure?.code ?? null, message: isObject(body?.error) && typeof body.error.message === 'string' ? body.error.message : '', text: JSON.stringify([result.structured ?? null, result.text ?? null, result.rpcError ?? null]), summary: failure?.summary ?? 'a success result' };
}

/**
 * The server, when the home gets a correct bundle from it. A home that refuses each address, or that gets nothing from
 * this one, obeys each rule below with no test of the rule: then the test is untestable.
 */
const ready = oncePerRun('bundle-server-ready', async ctx => {
  const suite = await server(ctx);
  const { bytes } = hostileBundle('folder-entries', await importSource(ctx));
  const good = suite.put((req, res) => { res.writeHead(200, { 'content-type': 'application/zip', 'content-length': bytes.length }); res.end(bytes); });
  const got = await importFrom(ctx, good.url);
  if (good.seen().length === 0) return stopAsUntestable(`The home sent no request to ${suite.origin} and answered with ${got.summary ?? 'nothing'}. ${HOW}`);
  if (!got.ok) return stopAsUntestable(`The home sent a request to ${suite.origin} but did not import a correct bundle from it (${got.summary ?? 'no answer in the time limit'}), so a refusal tells nothing.`);
  return { ...suite, bytes: Buffer.from(bytes), good };
});

const downloadTest = (name, title, check) => defineTest({
  name: `home/bundle/address/${name}`, title, design: '10', needs: NEEDS, timeoutMs: TEST_LIMIT_MS,
  run: async (ctx, t) => check(ctx, t, await ready(ctx)),
});

downloadTest('no-credential', 'The home sends no credential with the request for `bundle_url`', async (ctx, t, suite) => {
  const tokens = ['a', 'b'].filter(user => ctx.hasUser(user)).map(user => ctx.user(user).token);
  for (const { method, headers, path } of suite.good.seen()) {
    t.equal(method, 'GET', 'The request is a GET request.');
    for (const name of ['authorization', 'cookie', 'proxy-authorization']) t.ok(headers[name] === undefined, `The request has no header \`${name}\`.`);
    t.ok(!tokens.some(token => JSON.stringify([path, headers]).includes(token)), 'The token of the user is not in the request.');
  }
});

downloadTest('no-result-of-the-request', 'When the home gets no bundle, the error is the same for each cause and does not give the result of the request', async (ctx, t, suite) => {
  const secret = `conformance-secret-${randomBytes(8).toString('hex')}`;
  const say = status => (req, res) => { res.writeHead(status, secret, { 'content-type': 'text/plain', 'x-note': secret }); res.end(`${secret}\n`); };
  const away = suite.put(say(404));
  const cases = [
    ['a status 404', say(404)], ['a status 403', say(403)], ['a status 500', say(500)],
    ['a redirect to an address with the status 404', (req, res) => { res.writeHead(302, { location: away.url }); res.end(secret); }],
    ['a connection that ends with no response', (req, res) => { req.socket.destroy(); }],
  ];
  const messages = new Map();
  for (const [what, answer] of cases) {
    const place = suite.put(answer);
    const got = await importFrom(ctx, place.url);
    if (got.timedOut) return t.untestable(`The home gave no answer in ${CALL_LIMIT_MS / 1000} seconds to an import whose address gives ${what}.`);
    if (!t.ok(!got.ok, `The address gives ${what}: the import is an error.`)) continue;
    t.ok(place.seen().length > 0, `The address gives ${what}: the home sent the request.`);
    t.ok(!got.text.includes(secret), `The address gives ${what}: the error has no text of the response.`);
    // A message can repeat the address, which the caller knows.
    messages.set(what, `${got.code} ${got.message.replaceAll(place.url, '(address)').replaceAll(place.path, '(path)')}`);
  }
  const [[first, message] = [], ...others] = messages;
  for (const [what, other] of others) t.equal(other, message, `The error for ${what} is the same as that for ${first}. A difference tells the caller the result of the request.`);
  return undefined;
});

downloadTest('no-text-of-the-response', 'An error about a response that is not a bundle has no text from the response', async (ctx, t, suite) => {
  const secret = `conformance-secret-${randomBytes(8).toString('hex')}`;
  for (const [what, type, body] of [['a text', 'text/plain', `${secret}\n`.repeat(3)], ['a JSON text', 'application/json', JSON.stringify({ [secret]: secret })], ['a page', 'text/html', `<!doctype html><title>${secret}</title>${secret}`]]) {
    const place = suite.put((req, res) => { res.writeHead(200, { 'content-type': type, 'x-note': secret }); res.end(body); });
    const got = await importFrom(ctx, place.url);
    if (got.timedOut) return t.untestable(`The home gave no answer in ${CALL_LIMIT_MS / 1000} seconds.`);
    t.ok(!got.ok && place.seen().length > 0, `The address gives ${what} with the status 200: the home got it, and the import is an error.`);
    t.ok(!got.text.includes(secret), `The address gives ${what}: the error has no text of the response.`);
  }
  return undefined;
});

downloadTest('no-content-encoding', 'The home refuses a response with a `Content-Encoding`', async (ctx, t, suite) => {
  const packed = gzipSync(suite.bytes);
  const place = suite.put((req, res) => { res.writeHead(200, { 'content-type': 'application/zip', 'content-encoding': 'gzip', 'content-length': packed.length }); res.end(packed); });
  const got = await importFrom(ctx, place.url);
  if (got.timedOut) return t.untestable(`The home gave no answer in ${CALL_LIMIT_MS / 1000} seconds.`);
  t.ok(place.seen().length > 0, 'The home sent the request.');
  return t.ok(!got.ok, `The bundle that the home imported before is refused when it comes with "Content-Encoding: gzip". The home answered with ${got.summary}.`);
});

downloadTest('limits', 'The home stops a download that has no end, and one that gives no bytes', async (ctx, t, suite) => {
  const secret = `conformance-secret-${randomBytes(8).toString('hex')}`;
  const state = { sent: 0, stopped: false };
  const block = Buffer.alloc(1024 * 1024, `${secret} `);
  const large = suite.put((req, res) => {
    res.on('close', () => { state.stopped = true; });
    res.writeHead(200, { 'content-type': 'application/zip' });
    const more = () => {
      while (!state.stopped && state.sent < MOST_BYTES) {
        state.sent += block.length;
        if (!res.write(block)) { res.once('drain', more); return; }
      }
      if (!state.stopped) res.destroy();
    };
    more();
  });
  const size = await importFrom(ctx, large.url);
  // The specification gives no number for the two limits. Thus "no limit was seen" is not a failure.
  if (state.sent >= MOST_BYTES) return t.untestable(`The home read ${MOST_BYTES} bytes and did not stop. The specification gives no number for the limit, so the suite cannot tell if there is one.`);
  if (size.timedOut) return t.untestable(`The home gave no answer in ${CALL_LIMIT_MS / 1000} seconds to an import whose address sends bytes with no end.`);
  t.ok(!size.ok, `The import of a response with no end is an error. The home stopped after a maximum of ${state.sent} bytes.`);
  t.ok(!size.text.includes(secret), 'The error has no text of the response.');

  const silent = suite.put(() => {}); // a request that gets no answer
  const started = Date.now();
  const time = await importFrom(ctx, silent.url);
  if (time.timedOut) return t.untestable(`The home gave no answer in ${CALL_LIMIT_MS / 1000} seconds to an import whose address gives no response. The specification gives no number for the limit.`);
  return t.ok(!time.ok && silent.seen().length > 0, `The import from an address that gives no response is an error, after ${Math.round((Date.now() - started) / 1000)} seconds.`);
});
