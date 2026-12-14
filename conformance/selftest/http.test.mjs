// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/http.mjs against two small servers that the test starts on this computer.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  DEFAULT_MAX_BYTES, diffCsp, headerList, headerValue, HttpError, isLoopbackHost, isRedirect, MAX_REDIRECTS,
  parseContentType, parseCsp, request, safeUrl, sameResponse, splitHeaderList, VOLATILE_HEADERS,
} from '../lib/http.mjs';

let server;
let other;
let base;
let otherBase;
const seen = [];
const seenByOther = [];
const openSockets = new Set();

function readBody(req) {
  return new Promise(resolve => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function listen(handler) {
  return new Promise(resolve => {
    const created = createServer(handler);
    created.on('connection', socket => {
      openSockets.add(socket);
      socket.on('close', () => openSockets.delete(socket));
    });
    created.listen(0, '127.0.0.1', () => resolve(created));
  });
}

before(async () => {
  other = await listen(async (req, res) => {
    seenByOther.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ server: 'other', authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null }));
  });
  otherBase = `http://127.0.0.1:${other.address().port}`;

  server = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readBody(req);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    switch (url.pathname) {
      case '/ok':
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-test': 'yes' });
        return res.end(JSON.stringify({ ok: true }));
      case '/echo':
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ method: req.method, headers: req.headers, body: body.toString('utf8'), bytes: body.length }));
      case '/redirect':
        res.writeHead(302, { location: '/ok' });
        return res.end('moved');
      case '/redirect-303':
        res.writeHead(303, { location: '/echo' });
        return res.end();
      case '/redirect-307':
        res.writeHead(307, { location: '/echo' });
        return res.end();
      case '/redirect-out':
        res.writeHead(302, { location: `${otherBase}/landing` });
        return res.end();
      case '/redirect-file':
        res.writeHead(302, { location: 'file:///etc/passwd' });
        return res.end();
      case '/loop':
        res.writeHead(302, { location: `/loop?n=${Number(url.searchParams.get('n') ?? 0) + 1}` });
        return res.end();
      case '/status':
        res.writeHead(Number(url.searchParams.get('code')), { 'content-type': 'text/plain', 'www-authenticate': 'Bearer resource_metadata="https://home.example/.well-known/oauth-protected-resource"' });
        return res.end('status body');
      case '/big':
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(300_000) });
        return res.end(Buffer.alloc(300_000, 0x61));
      case '/big-stream': {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        let sent = 0;
        const more = () => {
          if (res.destroyed) return;
          if (sent >= 2_000_000) return res.end();
          sent += 50_000;
          res.write(Buffer.alloc(50_000, 0x62), () => setImmediate(more));
        };
        return more();
      }
      case '/slow':
        return undefined; // no answer
      case '/slow-body':
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('start');
        return undefined; // the body does not end
      case '/not-json':
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end('<html>not json</html>');
      case '/bytes':
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(Buffer.from([0x00, 0xff, 0x10, 0x80]));
      case '/headers':
        res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT']);
        res.setHeader('allow', 'POST');
        res.setHeader('vary', ['Origin', 'Accept-Encoding, Authorization']);
        res.setHeader('content-security-policy', ["default-src 'none'", "img-src 'self'"]);
        res.writeHead(405);
        return res.end();
      case '/same': {
        res.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer resource_metadata="https://home.example/.well-known/oauth-protected-resource/mcp"',
          'x-request-id': String(Math.random()),
          ...(url.searchParams.has('extra') ? { 'x-artifact-exists': 'yes' } : {}),
        });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: Number(url.searchParams.get('id') ?? 1), error: { code: -32001, message: url.searchParams.get('message') ?? 'Sign in.' } }));
      }
      default:
        res.writeHead(404);
        return res.end();
    }
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const socket of openSockets) socket.destroy();
  await Promise.all([server, other].map(item => new Promise(resolve => item.close(resolve))));
});

test('request gives status, headers, bytes, text and JSON', async () => {
  const response = await request(`${base}/ok`);
  assert.equal(response.status, 200);
  assert.ok(response.headers instanceof Headers);
  assert.equal(response.headers.get('x-test'), 'yes');
  assert.ok(Buffer.isBuffer(response.bytes));
  assert.equal(response.text(), '{"ok":true}');
  assert.deepEqual(response.json(), { ok: true });
  assert.equal(response.url, `${base}/ok`);
  assert.deepEqual(response.redirects, []);
  assert.equal(typeof response.ms, 'number');
  assert.equal(seen.at(-1).headers['user-agent'], 'portable-artifact-conformance/0.2');
  assert.equal(seen.at(-1).headers.authorization, undefined, 'no credential is added');
  assert.equal(seen.at(-1).headers.cookie, undefined);
});

test('request does not throw on an HTTP status', async () => {
  for (const code of [400, 401, 403, 404, 405, 429, 500, 503]) {
    const response = await request(`${base}/status?code=${code}`);
    assert.equal(response.status, code);
    assert.equal(response.text(), 'status body');
  }
  const challenge = await request(`${base}/status?code=401`);
  assert.match(challenge.headers.get('www-authenticate'), /^Bearer resource_metadata=/);
});

test('a redirect is not followed by default', async () => {
  const before_ = seen.length;
  const response = await request(`${base}/redirect`);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/ok');
  assert.equal(response.text(), 'moved');
  assert.equal(seen.length, before_ + 1, 'only one request went out');
  assert.equal(isRedirect(response.status), true);
  assert.equal(isRedirect(200), false);
  assert.equal(isRedirect(304), false);
});

test('redirect "follow" follows, and records each redirect', async () => {
  const response = await request(`${base}/redirect`, { redirect: 'follow' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.json(), { ok: true });
  assert.equal(response.url, `${base}/ok`);
  assert.deepEqual(response.redirects, [{ status: 302, url: `${base}/redirect`, location: '/ok' }]);
});

test('redirect "follow": 303 becomes GET with no body, 307 keeps the method and the body', async () => {
  const see = await request(`${base}/redirect-303`, { method: 'POST', body: { a: 1 }, redirect: 'follow' });
  assert.equal(see.json().method, 'GET');
  assert.equal(see.json().bytes, 0);
  assert.equal(see.json().headers['content-type'], undefined);
  const keep = await request(`${base}/redirect-307`, { method: 'POST', body: { a: 1 }, redirect: 'follow' });
  assert.equal(keep.json().method, 'POST');
  assert.equal(keep.json().body, '{"a":1}');
});

test('a credential does not go to a different origin after a redirect', async () => {
  seenByOther.length = 0;
  const response = await request(`${base}/redirect-out`, { redirect: 'follow', headers: { authorization: 'Bearer secret-token-123456', cookie: 'sid=1', 'x-plain': 'kept' } });
  assert.equal(response.status, 200);
  assert.deepEqual(response.json(), { server: 'other', authorization: null, cookie: null });
  assert.equal(seenByOther.length, 1);
  assert.equal(seenByOther[0].headers['x-plain'], 'kept');
  assert.equal(seen.at(-1).headers.authorization, 'Bearer secret-token-123456', 'the first origin got it');

  const manual = await request(`${base}/redirect-out`, { headers: { authorization: 'Bearer secret-token-123456' } });
  assert.equal(manual.status, 302);
  assert.equal(seenByOther.length, 1, 'with no follow, nothing goes to the other origin');
});

test('redirect "follow" stops after too many redirects and refuses a target that is not http', async () => {
  await assert.rejects(request(`${base}/loop`, { redirect: 'follow' }), error => error instanceof HttpError && error.code === 'too_many_redirects');
  assert.ok(seen.filter(item => item.url.startsWith('/loop')).length <= MAX_REDIRECTS + 1);
  await assert.rejects(request(`${base}/redirect-file`, { redirect: 'follow' }), error => error instanceof HttpError && error.code === 'bad_redirect');
});

test('the size limit: a body above the limit is an error, with and without Content-Length', async () => {
  const fits = await request(`${base}/big`);
  assert.equal(fits.bytes.length, 300_000);
  await assert.rejects(request(`${base}/big`, { maxBytes: 1000 }), error => error instanceof HttpError && error.code === 'too_large' && /300000 bytes/.test(error.message) && /1000 bytes/.test(error.message));
  await assert.rejects(request(`${base}/big-stream`, { maxBytes: 100_000 }), error => error instanceof HttpError && error.code === 'too_large');
  const exact = await request(`${base}/big`, { maxBytes: 300_000 });
  assert.equal(exact.bytes.length, 300_000);
  assert.ok(DEFAULT_MAX_BYTES >= 1024 * 1024);
});

test('the time limit: no answer, or a body that does not end, is an error', async () => {
  const started = Date.now();
  await assert.rejects(request(`${base}/slow`, { timeoutMs: 80 }), error => error instanceof HttpError && error.code === 'timeout' && /80 milliseconds/.test(error.message));
  await assert.rejects(request(`${base}/slow-body`, { timeoutMs: 80 }), error => error instanceof HttpError && error.code === 'timeout');
  assert.ok(Date.now() - started < 3000);
});

test('a signal of the caller stops the request', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(request(`${base}/slow`, { signal: controller.signal, timeoutMs: 5000 }), error => error instanceof HttpError && error.code === 'aborted');
  const already = new AbortController();
  already.abort();
  await assert.rejects(request(`${base}/ok`, { signal: already.signal }), error => error instanceof HttpError && error.code === 'aborted');
});

test('no connection is an HttpError, and the message has no query', async () => {
  const closed = await listen(() => {});
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  await assert.rejects(
    request(`http://127.0.0.1:${port}/path?token=very-secret-value`),
    error => error instanceof HttpError && error.code === 'network' && !error.message.includes('very-secret-value') && error.message.includes(`http://127.0.0.1:${port}/path?[...]`),
  );
});

test('only http and https addresses with no user name are used', async () => {
  for (const bad of ['file:///etc/passwd', 'ftp://home.example/x', 'data:text/plain,hi', 'not a url', 'https://user:pass@home.example/']) {
    await assert.rejects(request(bad), error => error instanceof HttpError && error.code === 'bad_url' && !error.message.includes('pass@'));
  }
  await assert.rejects(request(`${base}/ok`, { redirect: 'error' }), TypeError);
  await assert.rejects(request(`${base}/ok`, { body: 'x' }), TypeError);
  await assert.rejects(request(`${base}/ok`, { timeoutMs: 0 }), TypeError);
});

test('the body can be text, bytes, form fields or an object that becomes JSON', async () => {
  const json = (await request(`${base}/echo`, { method: 'POST', body: { a: 1 } })).json();
  assert.equal(json.body, '{"a":1}');
  assert.equal(json.headers['content-type'], 'application/json');
  const text = (await request(`${base}/echo`, { method: 'put', body: 'plain', headers: { 'Content-Type': 'text/plain' } })).json();
  assert.equal(text.method, 'PUT');
  assert.equal(text.body, 'plain');
  assert.equal(text.headers['content-type'], 'text/plain');
  const bytes = (await request(`${base}/echo`, { method: 'POST', body: Buffer.from([1, 2, 3, 4]), headers: [['content-type', 'application/octet-stream']] })).json();
  assert.equal(bytes.bytes, 4);
  const form = (await request(`${base}/echo`, { method: 'POST', body: new URLSearchParams({ grant_type: 'x' }) })).json();
  assert.equal(form.body, 'grant_type=x');
  assert.equal(form.headers['content-type'], 'application/x-www-form-urlencoded');
});

test('json() says clearly when the body is not JSON, and bytes stay bytes', async () => {
  const response = await request(`${base}/not-json`);
  assert.equal(response.status, 200);
  assert.throws(() => response.json(), error => error instanceof HttpError && error.code === 'bad_json' && /status 200/.test(error.message));
  assert.equal(response.text(), '<html>not json</html>');
  const binary = await request(`${base}/bytes`);
  assert.deepEqual([...binary.bytes], [0x00, 0xff, 0x10, 0x80]);
  assert.throws(() => binary.json(), HttpError);
});

test('HEAD has no body', async () => {
  const response = await request(`${base}/ok`, { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.equal(response.bytes.length, 0);
});

test('headerList and headerValue read headers from a response, a Headers object or a plain object', async () => {
  const response = await request(`${base}/headers`);
  assert.equal(response.status, 405);
  assert.deepEqual(headerList(response, 'Allow'), ['POST']);
  assert.deepEqual(headerList(response.headers, 'vary'), ['Origin', 'Accept-Encoding', 'Authorization']);
  assert.deepEqual(headerList(response, 'set-cookie'), ['a=1; Path=/', 'b=2; Expires=Wed, 21 Oct 2026 07:28:00 GMT']);
  assert.deepEqual(headerList(response, 'x-none'), []);
  assert.equal(headerValue(response, 'ALLOW'), 'POST');
  assert.equal(headerValue({ Allow: 'GET, POST' }, 'allow'), 'GET, POST');
  assert.equal(headerValue(null, 'allow'), null);
  assert.deepEqual(headerList({ 'Cache-Control': 'no-store, max-age=0' }, 'cache-control'), ['no-store', 'max-age=0']);
  assert.deepEqual(splitHeaderList('Bearer realm="a, b", error="x\\"y,z", Basic'), ['Bearer realm="a, b"', 'error="x\\"y,z"', 'Basic']);
  assert.deepEqual(splitHeaderList(' , a ,, b , '), ['a', 'b']);
  assert.deepEqual(splitHeaderList(null), []);
});

test('parseContentType', () => {
  assert.deepEqual(parseContentType('Text/HTML; Charset="utf-8"; x=1'), { type: 'text/html', params: Object.assign(Object.create(null), { charset: 'utf-8', x: '1' }) });
  assert.equal(parseContentType('application/vnd.openxmlformats-officedocument.presentationml.presentation').type, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
  assert.equal(parseContentType('text/html;profile=mcp-app').params.profile, 'mcp-app');
  assert.equal(parseContentType('text/plain; title="a;b"').params.title, 'a;b');
  assert.equal(parseContentType(null).type, null);
  assert.equal(parseContentType('nonsense').type, null);
  assert.equal(parseContentType('').type, null);
});

const FRAME_POLICY = "default-src 'none'; script-src https://files.home.example 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src https://files.home.example blob:; style-src https://files.home.example 'unsafe-inline'; img-src https://files.home.example data: blob:; font-src https://files.home.example data: blob:; media-src https://files.home.example data: blob:; connect-src https://files.home.example data: blob:; form-action 'none'; base-uri 'none'";

test('parseCsp gives the directives of a policy', async () => {
  const parsed = parseCsp(FRAME_POLICY);
  assert.equal(parsed.policies.length, 1);
  assert.deepEqual(Object.keys(parsed.directives), ['default-src', 'script-src', 'worker-src', 'style-src', 'img-src', 'font-src', 'media-src', 'connect-src', 'form-action', 'base-uri']);
  assert.deepEqual(parsed.directives['default-src'], ["'none'"]);
  assert.deepEqual(parsed.directives['script-src'], ['https://files.home.example', "'unsafe-inline'", "'unsafe-eval'", "'wasm-unsafe-eval'", 'blob:']);
  assert.deepEqual(parsed.duplicates, []);

  const odd = parseCsp("  Default-Src   'none' ;; IMG-SRC a\tb ; img-src c; sandbox ;");
  assert.deepEqual(odd.directives['default-src'], ["'none'"]);
  assert.deepEqual(odd.directives['img-src'], ['a', 'b'], 'the first directive of a name is the one in force');
  assert.deepEqual(odd.duplicates, ['img-src']);
  assert.deepEqual(odd.directives.sandbox, []);

  const two = await request(`${base}/headers`);
  const fromTwoLines = parseCsp(two.headers.get('content-security-policy'));
  assert.equal(fromTwoLines.policies.length, 2);
  assert.deepEqual(fromTwoLines.policies[1].directives['img-src'], ["'self'"]);

  assert.deepEqual(parseCsp(null).policies, []);
  assert.deepEqual(Object.keys(parseCsp(undefined).directives), []);
  assert.equal(Object.getPrototypeOf(parseCsp('__proto__ x; constructor y').directives), null);
  assert.deepEqual(parseCsp('__proto__ x').directives.__proto__, ['x']); // eslint-disable-line no-proto
});

test('diffCsp finds each difference and ignores order', () => {
  assert.deepEqual(diffCsp(FRAME_POLICY, FRAME_POLICY), []);
  const reordered = "base-uri 'none'; form-action 'none'; connect-src blob: data: https://files.home.example; media-src https://files.home.example data: blob:; font-src https://files.home.example data: blob:; img-src https://files.home.example data: blob:; style-src 'unsafe-inline' https://files.home.example; worker-src https://files.home.example blob:; script-src blob: 'wasm-unsafe-eval' 'UNSAFE-EVAL' 'unsafe-inline' https://files.home.example; default-src 'NONE'";
  assert.deepEqual(diffCsp(reordered, FRAME_POLICY), []);

  const loose = FRAME_POLICY.replace("default-src 'none'", 'default-src *').replace('; form-action \'none\'', '').replace('img-src https://files.home.example', 'img-src https://files.home.example https:') + '; frame-src *';
  const differences = diffCsp(loose, FRAME_POLICY);
  assert.ok(differences.some(text => /default-src does not have: 'none'/.test(text)));
  assert.ok(differences.some(text => /default-src has a value that is not expected: \*/.test(text)));
  assert.ok(differences.some(text => /form-action is missing/.test(text)));
  assert.ok(differences.some(text => /img-src has a value that is not expected: https:/.test(text)));
  assert.ok(differences.some(text => /frame-src is not expected/.test(text)));
  assert.equal(differences.length, 5);

  assert.deepEqual(diffCsp(null, FRAME_POLICY), ['There is no content security policy.']);
  assert.ok(diffCsp(`${FRAME_POLICY}, default-src 'self'`, FRAME_POLICY).some(text => /2 policies/.test(text)));
  assert.ok(diffCsp("default-src 'none'; default-src *", "default-src 'none'").some(text => /more than one time/.test(text)));
  assert.equal(diffCsp("script-src 'nonce-AbC'", "script-src 'nonce-abc'").length, 2, 'a nonce is compared with its case');
  assert.deepEqual(diffCsp(parseCsp(FRAME_POLICY), parseCsp(FRAME_POLICY)), []);
});

test('sameResponse ignores headers that always differ, and finds a real difference', async () => {
  const one = await request(`${base}/same`);
  const two = await request(`${base}/same`);
  assert.notEqual(one.headers.get('x-request-id'), two.headers.get('x-request-id'));
  const same = sameResponse(one, two);
  assert.deepEqual(same, { same: true, differences: [], bodyCompared: true });
  assert.ok(VOLATILE_HEADERS.includes('date'));

  const otherStatus = sameResponse(one, await request(`${base}/status?code=404`));
  assert.equal(otherStatus.same, false);
  assert.ok(otherStatus.differences.some(text => /status is 401 .* 404/.test(text)));

  const extraHeader = sameResponse(one, await request(`${base}/same?extra=1`));
  assert.equal(extraHeader.same, false);
  assert.deepEqual(extraHeader.differences, ['The header x-artifact-exists is only in the second response.']);
  assert.equal(sameResponse(one, await request(`${base}/same?extra=1`), { ignoreHeaders: ['X-Artifact-Exists'] }).same, true);

  const otherBody = sameResponse(one, await request(`${base}/same?message=Not+found.`));
  assert.equal(otherBody.same, false);
  assert.ok(otherBody.differences.some(text => /bodies are different/.test(text) && /Sign in\./.test(text) && /Not found\./.test(text)));
});

test('sameResponse can ignore the JSON-RPC id, and compares what it is given', async () => {
  const one = await request(`${base}/same?id=7`);
  const two = await request(`${base}/same?id=8`);
  assert.equal(sameResponse(one, two).same, false);
  assert.equal(sameResponse(one, two, { ignoreJsonKeys: ['id'] }).same, true);
  const three = await request(`${base}/same?id=9&message=Other`);
  assert.equal(sameResponse(one, three, { ignoreJsonKeys: ['id'], ignoreHeaders: ['content-length'] }).same, false);

  // Objects that are not results of request(): status and headers only.
  const plain = sameResponse({ status: 401, headers: new Headers({ 'WWW-Authenticate': 'Bearer', Date: 'a' }) }, { status: 401, headers: { 'www-authenticate': 'Bearer', date: 'b' } });
  assert.deepEqual(plain, { same: true, differences: [], bodyCompared: false });
  const differs = sameResponse({ status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } }, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
  assert.equal(differs.same, false);
  assert.match(differs.differences[0], /www-authenticate/);
  assert.equal(sameResponse(one, two, { compareBody: false, ignoreHeaders: [] }).bodyCompared, false);
});

test('safeUrl hides the query and a long random path segment', () => {
  assert.equal(safeUrl('https://home.example/a/123?sig=abcdef#frag'), 'https://home.example/a/123?[...]');
  assert.equal(safeUrl('https://files.home.example/dl/9f8e7d6c5b4a39281706f5e4d3c2b1a0/report.pdf'), 'https://files.home.example/dl/[...]/report.pdf');
  assert.equal(safeUrl(new URL('https://home.example/.well-known/portable-artifact')), 'https://home.example/.well-known/portable-artifact');
  assert.equal(safeUrl('https://user:pw@home.example/x'), 'https://home.example/x');
  assert.equal(safeUrl('::::'), '(an address that is not valid)');
});

test('isLoopbackHost', () => {
  for (const host of ['localhost', 'LOCALHOST', 'app.localhost', '127.0.0.1', '127.8.9.10', '::1', '[::1]']) assert.equal(isLoopbackHost(host), true, host);
  for (const host of ['home.example', 'localhost.example', '128.0.0.1', '10.0.0.1', '0.0.0.0', '1270.0.0.1']) assert.equal(isLoopbackHost(host), false, host);
});

// ---------------------------------------------------------------------------------------------
// Hostile and boundary values
// ---------------------------------------------------------------------------------------------

// Starts a server for one test, and gives its address.
async function serve(t, handler) {
  const created = await listen(handler);
  t.after(() => { created.closeAllConnections(); created.close(); });
  return `http://127.0.0.1:${created.address().port}`;
}

test('a header value that HTTP does not permit: the error does not show the value', async () => {
  for (const value of ['Bearer tok-very-secret-1\nX: y', 'Bearer tok-very-secret-1\u0100']) {
    await assert.rejects(request(`${base}/ok`, { headers: { authorization: value } }), error => /"authorization"/.test(error.message) && !error.message.includes('very-secret') && !String(error.stack).includes('very-secret'));
  }
});

test('a small compressed body that becomes very large stops at the limit', async t => {
  const bomb = gzipSync(Buffer.alloc(60 * 1024 * 1024));
  const at = await serve(t, (req, res) => { res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': bomb.length }); res.end(bomb); });
  assert.ok(bomb.length < 100_000);
  await assert.rejects(request(at, { maxBytes: 100_000 }), error => error instanceof HttpError && error.code === 'too_large');
});

test('the size limit is the largest size that is accepted', async t => {
  const at = await serve(t, (req, res) => { res.writeHead(200); res.end(Buffer.alloc(1000)); });
  assert.equal((await request(at, { maxBytes: 1000 })).bytes.length, 1000);
  await assert.rejects(request(at, { maxBytes: 999 }), { code: 'too_large' });
  await assert.rejects(request(at, { maxBytes: 0 }), { code: 'too_large' });
});

test('a body that comes very slowly, headers that are too large, and an answer that is not HTTP are errors', async t => {
  const slow = await serve(t, (req, res) => { res.writeHead(200); const timer = setInterval(() => res.write('x'), 20); res.on('close', () => clearInterval(timer)); });
  await assert.rejects(request(slow, { timeoutMs: 200 }), { code: 'timeout' });
  const large = await serve(t, (req, res) => { res.writeHead(200, { 'x-large': 'a'.repeat(200_000) }); res.end(); });
  await assert.rejects(request(large), { code: 'network' });
  const broken = await serve(t, req => { req.socket.end('this is not HTTP\r\n\r\n'); });
  await assert.rejects(request(broken), { code: 'network' });
  const short = await serve(t, (req, res) => { res.writeHead(200, { 'content-length': 100 }); res.write('abc'); setTimeout(() => res.destroy(), 20); });
  await assert.rejects(request(short), { code: 'network' });
});

test('a time limit above the largest timer does not end the request at once', async () => {
  assert.equal((await request(`${base}/ok`, { timeoutMs: 1e12 })).status, 200);
});

test('a redirect with the status 303 keeps HEAD, and a location that is not an address is an error', async t => {
  const methods = [];
  const at = await serve(t, (req, res) => { methods.push(req.method); if (req.url === '/to') { res.writeHead(200); return res.end(); } res.writeHead(303, { location: req.url === '/bad' ? 'http://[' : '/to' }); return res.end(); });
  assert.equal((await request(`${at}/x`, { method: 'HEAD', redirect: 'follow' })).status, 200);
  assert.deepEqual(methods, ['HEAD', 'HEAD']);
  await assert.rejects(request(`${at}/bad`, { redirect: 'follow' }), { code: 'bad_redirect' });
  assert.equal((await request(`${at}/bad`)).headers.get('location'), 'http://[');
});

test('the body can be any view of bytes', async () => {
  const buffer = new Uint8Array([1, 2, 3, 4, 5]).buffer;
  await request(`${base}/echo`, { method: 'POST', body: new DataView(buffer, 1, 3) });
  assert.deepEqual([...seen.at(-1).body], [2, 3, 4]);
});

test('safeUrl hides each value that nobody can guess', () => {
  for (const secret of ['Zk3vQ0x9S1mB7tYcR2pLwA', 'abcdefghijKLMNOPqrstuvWX', 'sig=YWJjZGVmZ2hpamtsbW5vcA==', '550e8400-e29b-41d4-a716-446655440000', 'a'.repeat(500)]) {
    assert.ok(!safeUrl(`https://files.home.example/dl/${secret}/x.pdf`).includes(secret), secret);
  }
  for (const plain of ['https://home.example/.well-known/oauth-protected-resource/mcp', 'https://home.example/.well-known/oauth-authorization-server', 'https://home.example/a/quarterly-report-for-the-board']) assert.equal(safeUrl(plain), plain);
});

test('sameResponse: the length of a body that differs only in an ignored field is not a difference', () => {
  const answer = (id, text = 'No.') => { const body = JSON.stringify({ jsonrpc: '2.0', id, error: { code: 1, message: text } }); return { status: 401, headers: { 'content-length': String(body.length) }, body }; };
  assert.equal(sameResponse(answer(9), answer(10), { ignoreJsonKeys: ['id'] }).same, true);
  assert.equal(sameResponse(answer(9), answer(10, 'Not there.'), { ignoreJsonKeys: ['id'] }).same, false);
  assert.equal(sameResponse(answer(9), answer(10), { compareBody: false }).same, false, 'with no comparison of the bodies the length says something');
  const deep = levels => ({ status: 200, body: `{"a":${'['.repeat(levels)}${']'.repeat(levels)}}` });
  assert.equal(sameResponse(deep(50_000), deep(50_001), { ignoreJsonKeys: ['id'] }).same, false);
});

test('the parsers of headers take odd and large values', () => {
  assert.deepEqual(splitHeaderList('"a, b", c\\, "unclosed, d'), ['"a, b"', 'c\\', '"unclosed, d']);
  assert.deepEqual({ ...parseContentType('text/html; __proto__=x; charset="a;b"; charset=c').params }, { ['__proto__']: 'x', charset: 'a;b' });
  assert.equal(parseContentType('text/html text/plain').type, null);
  const csp = parseCsp('__proto__ x; default-src \'none\'; DEFAULT-SRC *');
  assert.deepEqual(csp.duplicates, ['default-src']);
  assert.deepEqual(csp.directives['default-src'], ["'none'"]);
  assert.equal(diffCsp('default-src *', "default-src 'none'").length, 2);
  assert.deepEqual(diffCsp('', "default-src 'none'"), ['There is no content security policy.']);
  const started = performance.now();
  parseCsp(';'.repeat(1e6));
  splitHeaderList(','.repeat(1e6));
  parseContentType(`text/html${';a=b'.repeat(2e5)}`);
  assert.ok(performance.now() - started < 3000);
});
