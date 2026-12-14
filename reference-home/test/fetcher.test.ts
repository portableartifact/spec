// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The rules for a request the home makes to an address that somebody else
// chose. Most tests replace the name lookup and the sending of the request, so
// that nothing leaves this computer. The tests at the end use a real server
// here, at an origin "the operator allowed".

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { after, before, describe, mock, test } from 'node:test';
import { FETCH_USER_AGENT, FetchError, fetchPublic, isPublicAddress, pinnedFetch } from '../src/fetcher.ts';
import type { FetchInit, FetchLike, FetchPublicOptions, FetchResponse, NameLookup, ResolvedAddress } from '../src/fetcher.ts';

const PUBLIC_V4 = '93.184.216.34';
const PUBLIC_V6 = '2606:2800:220:1:248:1893:25c8:1946';

const encoder = new TextEncoder();

async function* stream(parts: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield typeof part === 'string' ? encoder.encode(part) : part;
}

function reply(parts: (string | Uint8Array)[] | null, options: { status?: number; headers?: Record<string, string>; redirected?: boolean } = {}): FetchResponse {
  const headers = new Map(Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    status: options.status ?? 200,
    ...(options.redirected === undefined ? {} : { redirected: options.redirected }),
    headers: { get: name => headers.get(name.toLowerCase()) ?? null },
    body: parts === null ? null : stream(parts),
  };
}

interface Sent {
  url: string;
  init: FetchInit;
  pinned: readonly ResolvedAddress[];
}

/** A stand-in for the network: it records each request and answers with `respond`. */
function network(respond: (sent: Sent) => FetchResponse | Promise<FetchResponse> = () => reply(['ok'])) {
  const sent: Sent[] = [];
  const looked: string[] = [];
  const fetch: FetchLike = async (url, init, pinned) => {
    const request = { url, init, pinned };
    sent.push(request);
    return respond(request);
  };
  const lookup: NameLookup = async hostname => {
    looked.push(hostname);
    return [{ address: PUBLIC_V4, family: 4 }];
  };
  const options: FetchPublicOptions = { hosts: 'any', maxBytes: 1024, timeoutMs: 2000, fetch, lookup };
  return { sent, looked, options };
}

async function failure(work: Promise<unknown>): Promise<FetchError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof FetchError, `expected a FetchError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected the fetch to fail');
}

describe('which addresses are public', () => {
  test('loopback, private, link-local, shared, unique-local and unspecified addresses are not', () => {
    for (const address of [
      '127.0.0.1', '127.8.9.10', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
      '0.0.0.0', '0.1.2.3', '224.0.0.1', '255.255.255.255', '192.0.2.1', '198.18.0.1',
      '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456:789a::1', 'ff02::1', '2001:db8::1', '64:ff9b::7f00:1',
      // Outside 2000::/3 nothing is given out for the public internet, whatever a list of special ranges says.
      '100::1', '100:0:0:1::1', '1000::1', '200::1', '4000::1', '8000::1', 'c000::1', '::1:0:0:1', '0:0:1::', '::ffff:0:7f00:1', 'fec0::1',
      // Special ranges inside it.
      '2001::1', '2002:7f00:1::1', '3fff::1', 'ff0e::1',
    ]) {
      assert.equal(isPublicAddress(address), false, address);
    }
  });

  test('an IPv4 address written inside an IPv6 one is judged as the IPv4 address', () => {
    for (const address of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:c0a8:101', '::127.0.0.1', '0:0:0:0:0:ffff:7f00:1']) {
      assert.equal(isPublicAddress(address), false, address);
    }
    assert.equal(isPublicAddress(`::ffff:${PUBLIC_V4}`), true);
  });

  test('ordinary addresses are, and a value that is not an address is not', () => {
    for (const address of [PUBLIC_V4, PUBLIC_V6, '172.32.0.1', '100.128.0.1', '11.0.0.1']) assert.equal(isPublicAddress(address), true, address);
    for (const value of ['', 'localhost', 'example.com', '1.2.3', 'fe80::1%en0', `${PUBLIC_V6}%en0`]) assert.equal(isPublicAddress(value), false, value);
  });
});

describe('the address is checked before anything is sent', () => {
  test('a value that is not an address is refused', async () => {
    const net = network();
    for (const value of ['', 'not a url', 'files.example/a.zip', 'https://', 'https://files.example/a b', `https://files.example/${'a'.repeat(9000)}`, 42 as unknown as string]) {
      const error = await failure(fetchPublic(value, net.options));
      assert.equal(error.code, 'refused_address', String(value));
      assert.equal(error.refusal, 'not_an_address', String(value));
    }
    assert.equal(net.looked.length + net.sent.length, 0);
  });

  test('only https is fetched', async () => {
    const net = network();
    for (const value of ['http://files.example/a.zip', 'ftp://files.example/a.zip', 'file:///etc/passwd', 'data:text/plain,hello', 'ws://files.example/']) {
      const error = await failure(fetchPublic(value, net.options));
      assert.equal(error.code, 'refused_address', value);
      assert.equal(error.refusal, 'not_https', value);
    }
    assert.equal(net.looked.length + net.sent.length, 0);
  });

  test('a user name or a password in the address is refused, also at an origin the operator allowed', async () => {
    const net = network();
    for (const value of ['https://user:secret@files.example/a.zip', 'https://user@files.example/a.zip', 'https://:secret@files.example/a.zip']) {
      assert.equal((await failure(fetchPublic(value, net.options))).refusal, 'has_credentials', value);
    }
    const allowed = { ...net.options, allowedOrigins: ['http://localhost:8788'] };
    assert.equal((await failure(fetchPublic('http://user:secret@localhost:8788/a.zip', allowed))).refusal, 'has_credentials');
    assert.equal(net.looked.length + net.sent.length, 0);
  });

  test('a list of hosts permits exactly those names, compared in lower case', async () => {
    const net = network();
    const options: FetchPublicOptions = { ...net.options, hosts: ['cdn.example', 'Files.Example'] };
    for (const value of ['https://cdn.example/lib.js', 'https://CDN.EXAMPLE/lib.js', 'https://files.example/a.zip', 'https://cdn.example:443/lib.js']) {
      assert.equal(new TextDecoder().decode((await fetchPublic(value, options)).bytes), 'ok', value);
    }
    const before = { looked: net.looked.length, sent: net.sent.length };
    for (const value of ['https://www.cdn.example/lib.js', 'https://cdn.example.evil.example/lib.js', 'https://evilcdn.example/lib.js', 'https://cdn.example./lib.js', `https://${PUBLIC_V4}/lib.js`]) {
      const error = await failure(fetchPublic(value, options));
      assert.equal(error.code, 'refused_address', value);
      assert.equal(error.refusal, 'host_not_listed', value);
    }
    // The list permits a name, and not each service at it: only the port of https.
    for (const value of ['https://cdn.example:8443/lib.js', 'https://cdn.example:80/lib.js', 'https://files.example:22/']) assert.equal((await failure(fetchPublic(value, options))).refusal, 'port_not_permitted', value);
    // A host that is not in the list is not even looked up.
    assert.deepEqual({ looked: net.looked.length, sent: net.sent.length }, before);
  });

  test('a listed origin has its own port, and its address is checked as for each other one', async () => {
    const net = network();
    const options: FetchPublicOptions = { ...net.options, hosts: [], origins: ['https://files.example:8443', 'http://plain.example'] };
    await fetchPublic('https://files.example:8443/a.zip', options);
    assert.deepEqual([net.looked, net.sent[0]!.pinned], [['files.example'], [{ address: PUBLIC_V4, family: 4 }]]);
    for (const [value, refusal] of [['https://files.example/a.zip', 'host_not_listed'], ['https://other.example:8443/a.zip', 'host_not_listed'], ['http://plain.example/a.zip', 'not_https']] as const) {
      assert.equal((await failure(fetchPublic(value, options))).refusal, refusal, value);
    }
    const inside: FetchPublicOptions = { ...options, lookup: async () => [{ address: '10.0.0.8', family: 4 }] };
    assert.equal((await failure(fetchPublic('https://files.example:8443/a.zip', inside))).refusal, 'not_public');
    assert.equal(net.sent.length, 1);
  });

  test('an empty list permits nothing, and "any" permits every public host', async () => {
    const net = network();
    assert.equal((await failure(fetchPublic('https://cdn.example/lib.js', { ...net.options, hosts: [] }))).refusal, 'host_not_listed');
    await fetchPublic('https://whatever.example/x', { ...net.options, hosts: 'any' });
    assert.equal(net.sent.length, 1);
  });
});

describe('the name is judged by what it resolves to', () => {
  const PRIVATE = ['127.0.0.1', '10.1.2.3', '172.20.0.9', '192.168.0.10', '169.254.169.254', '100.64.0.7', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1'];

  test('a name that resolves to an address that is not public is refused, and nothing is sent', async () => {
    for (const address of PRIVATE) {
      const net = network();
      const error = await failure(fetchPublic('https://innocent.example/a.zip', { ...net.options, lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }] }));
      assert.equal(error.code, 'refused_address', address);
      assert.equal(error.refusal, 'not_public', address);
      assert.equal(net.sent.length, 0, address);
    }
  });

  test('a listed host gets no exemption from that', async () => {
    const net = network();
    const error = await failure(fetchPublic('https://cdn.example/lib.js', { ...net.options, hosts: ['cdn.example'], lookup: async () => [{ address: '10.0.0.8', family: 4 }] }));
    assert.equal(error.refusal, 'not_public');
    assert.equal(net.sent.length, 0);
  });

  test('one address that is not public among several refuses the name', async () => {
    const net = network();
    const lookup: NameLookup = async () => [{ address: PUBLIC_V4, family: 4 }, { address: '192.168.1.1', family: 4 }, { address: PUBLIC_V6, family: 6 }];
    assert.equal((await failure(fetchPublic('https://mixed.example/', { ...net.options, lookup }))).refusal, 'not_public');
    assert.equal(net.sent.length, 0);
  });

  test('an address written in the place of a name is judged without a lookup, in every way it can be written', async () => {
    const net = network();
    for (const value of [
      'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://017700000001/', 'https://10.0.0.1:8443/', 'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://[::ffff:7f00:1]/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://0.0.0.0/',
    ]) {
      const error = await failure(fetchPublic(value, net.options));
      assert.equal(error.code, 'refused_address', value);
      assert.equal(error.refusal, 'not_public', value);
    }
    assert.equal(net.looked.length + net.sent.length, 0);

    await fetchPublic(`https://${PUBLIC_V4}/a`, net.options);
    await fetchPublic(`https://[${PUBLIC_V6}]/a`, net.options);
    assert.equal(net.looked.length, 0);
    assert.deepEqual(net.sent.map(s => s.pinned), [[{ address: PUBLIC_V4, family: 4 }], [{ address: PUBLIC_V6, family: 6 }]]);
  });

  test('the name is resolved one time, and the request is bound to the addresses that were checked', async () => {
    const net = network();
    let lookups = 0;
    // A name server that gives a public address first and this computer after that.
    const lookup: NameLookup = async () => (++lookups === 1 ? [{ address: PUBLIC_V4, family: 4 }, { address: PUBLIC_V6, family: 6 }] : [{ address: '127.0.0.1', family: 4 }]);
    await fetchPublic('https://rebind.example/a.zip', { ...net.options, lookup });
    assert.equal(lookups, 1);
    assert.equal(net.sent.length, 1);
    assert.deepEqual(net.sent[0]!.pinned, [{ address: PUBLIC_V4, family: 4 }, { address: PUBLIC_V6, family: 6 }]);
  });

  test('a name with no address is "could not be fetched"', async () => {
    const net = network();
    const missing: NameLookup = async () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND nowhere.example'), { code: 'ENOTFOUND' });
    };
    assert.equal((await failure(fetchPublic('https://nowhere.example/', { ...net.options, lookup: missing }))).code, 'not_fetched');
    assert.equal((await failure(fetchPublic('https://nowhere.example/', { ...net.options, lookup: async () => [] }))).code, 'not_fetched');
    assert.equal(net.sent.length, 0);
  });
});

describe('what the request carries', () => {
  test('a GET with a fixed user agent and nothing that says who is asking', async () => {
    const net = network();
    await fetchPublic('https://files.example/a.zip?exp=1&sig=2#part', { ...net.options, accept: 'application/zip' });
    const { url, init } = net.sent[0]!;
    // The fragment is not sent.
    assert.equal(url, 'https://files.example/a.zip?exp=1&sig=2');
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'omit');
    assert.deepEqual(init.headers, { Accept: 'application/zip', 'Accept-Encoding': 'identity', 'User-Agent': FETCH_USER_AGENT });
    assert.equal(FETCH_USER_AGENT, 'portable-artifact-home');
    for (const name of Object.keys(init.headers)) assert.doesNotMatch(name, /cookie|authorization|token|key/i);
  });

  test('the fetch of the platform fits the place of the request function', () => {
    // A check of the types: this file does not compile if it does not fit.
    const platform: FetchLike = fetch;
    assert.equal(typeof platform, 'function');
  });
});

describe('redirects are refused', () => {
  test('the request asks for no redirect, and each redirect status is "could not be fetched"', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const net = network(() => reply(['moved'], { status, headers: { Location: 'http://127.0.0.1/admin' } }));
      const error = await failure(fetchPublic('https://files.example/a.zip', net.options));
      assert.equal(error.code, 'not_fetched', String(status));
      assert.equal(net.sent.length, 1, 'the address of the redirect was not asked');
      assert.equal(net.sent[0]!.init.redirect, 'manual');
    }
  });

  test('a response that came through a redirect all the same is not used', async () => {
    const net = network(() => reply(['inner page'], { redirected: true }));
    assert.equal((await failure(fetchPublic('https://files.example/a.zip', net.options))).code, 'not_fetched');
  });
});

describe('the answer', () => {
  test('gives the bytes and the content type', async () => {
    const net = network(() => reply([new Uint8Array([0, 1, 2]), new Uint8Array([253, 254, 255])], { headers: { 'Content-Type': 'application/zip', 'Cache-Control': 'public, max-age=600' } }));
    const got = await fetchPublic('https://files.example/a.zip', net.options);
    assert.deepEqual([...got.bytes], [0, 1, 2, 253, 254, 255]);
    assert.equal(got.contentType, 'application/zip');
    assert.equal(got.maxAgeSeconds, 600);
  });

  test('a response with no body is an empty file, and one with no content type has none', async () => {
    const net = network(() => reply(null));
    const got = await fetchPublic('https://files.example/empty', net.options);
    assert.equal(got.bytes.byteLength, 0);
    assert.equal(got.contentType, null);
    assert.equal(got.maxAgeSeconds, null);
  });

  test('a content type keeps its parameters, and one that is not a media type is dropped', async () => {
    const typed = async (value: string) => (await fetchPublic('https://files.example/a', network(() => reply(['x'], { headers: { 'content-type': value } })).options)).contentType;
    assert.equal(await typed('text/html; charset=utf-8'), 'text/html; charset=utf-8');
    assert.equal(await typed('  image/svg+xml '), 'image/svg+xml');
    assert.equal(await typed('<script>alert(1)</script>'), null);
    assert.equal(await typed('text/plain\u0007'), null);
    assert.equal(await typed(`text/${'x'.repeat(300)}`), null);
  });

  test('every status other than 200 is "could not be fetched"', async () => {
    for (const status of [201, 204, 206, 304, 400, 401, 403, 404, 429, 500, 503]) {
      const net = network(() => reply(['body'], { status }));
      assert.equal((await failure(fetchPublic('https://files.example/a.zip', net.options))).code, 'not_fetched', String(status));
    }
  });
});

describe('the size limit', () => {
  test('a file of exactly the limit is fetched', async () => {
    const net = network(() => reply([new Uint8Array(600), new Uint8Array(424)]));
    assert.equal((await fetchPublic('https://files.example/a', net.options)).bytes.byteLength, 1024);
  });

  test('a response that declares more than the limit is refused before it is read', async () => {
    let pulled = 0;
    async function* body(): AsyncGenerator<Uint8Array> {
      for (;;) {
        pulled += 1;
        yield new Uint8Array(512);
      }
    }
    const net = network(() => ({ ...reply(null, { headers: { 'Content-Length': '1025' } }), body: body() }));
    const error = await failure(fetchPublic('https://files.example/a', net.options));
    assert.equal(error.code, 'too_large');
    assert.match(error.message, /1024 bytes/);
    assert.equal(pulled, 0);
  });

  test('reading stops as soon as the bytes pass the limit, whatever the response declared', async () => {
    let pulled = 0;
    let stopped = false;
    async function* endless(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          pulled += 1;
          yield new Uint8Array(500);
        }
      } finally {
        stopped = true;
      }
    }
    const net = network(sent => {
      sent.init.signal.addEventListener('abort', () => (aborted = true));
      return { ...reply(null, { headers: { 'Content-Length': '10' } }), body: endless() };
    });
    let aborted = false;
    const error = await failure(fetchPublic('https://files.example/a', net.options));
    assert.equal(error.code, 'too_large');
    // 500, 1000, 1500: the third chunk is the first one past 1024 bytes.
    assert.equal(pulled, 3);
    await new Promise(done => setImmediate(done));
    assert.equal(stopped, true, 'the rest of the response was let go');
    assert.equal(aborted, true, 'the connection was told to close');
  });
});

describe('the time limit', () => {
  const quick = (net: ReturnType<typeof network>, extra: Partial<FetchPublicOptions> = {}): FetchPublicOptions => ({ ...net.options, timeoutMs: 60, ...extra });
  const never = new Promise<never>(() => {});

  test('a name lookup that does not come back', async () => {
    const net = network();
    const started = Date.now();
    const error = await failure(fetchPublic('https://slow.example/', quick(net, { lookup: () => never })));
    assert.equal(error.code, 'not_fetched');
    assert.ok(Date.now() - started < 1500);
    assert.equal(net.sent.length, 0);
  });

  test('a server that does not answer', async () => {
    let aborted = false;
    const net = network(sent => {
      sent.init.signal.addEventListener('abort', () => (aborted = true));
      return never;
    });
    const error = await failure(fetchPublic('https://slow.example/', quick(net)));
    assert.equal(error.code, 'not_fetched');
    assert.equal(error.transient, true);
    assert.equal(aborted, true);
  });

  test('a body that starts and then stops: the limit is for the whole fetch, not for each wait', async () => {
    async function* stalls(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(10);
      await never;
    }
    const net = network(() => ({ ...reply(null), body: stalls() }));
    assert.equal((await failure(fetchPublic('https://slow.example/', quick(net)))).code, 'not_fetched');

    // Bytes that keep coming, each well inside the limit, do not extend it.
    async function* drips(): AsyncGenerator<Uint8Array> {
      for (;;) {
        await new Promise(done => setTimeout(done, 15));
        yield new Uint8Array(1);
      }
    }
    const dripping = network(() => ({ ...reply(null), body: drips() }));
    const started = Date.now();
    assert.equal((await failure(fetchPublic('https://slow.example/', quick(dripping)))).code, 'not_fetched');
    assert.ok(Date.now() - started < 1500);
  });
});

describe('what an error says', () => {
  test('nothing from the response, and nothing from the network error', async () => {
    const SECRET = 'TOP-SECRET-INTERNAL-TEXT';
    const cases: (() => FetchResponse | Promise<FetchResponse>)[] = [
      () => reply([SECRET], { status: 403, headers: { 'Content-Type': SECRET, 'X-Internal': SECRET } }),
      () => reply([SECRET], { status: 500 }),
      () => reply([SECRET], { status: 302, headers: { Location: `https://internal.example/${SECRET}` } }),
      () => Promise.reject(new Error(`connect ECONNREFUSED 10.0.0.7:443 ${SECRET}`)),
      () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(SECRET), { code: 'ECONNRESET' }) })),
      () => Promise.reject(Object.assign(new Error(SECRET), { code: `x ${SECRET}` })),
      () => ({ ...reply(null), body: (async function* () { yield encoder.encode('start'); throw new Error(SECRET); })() }),
      () => reply([SECRET.repeat(100)]),
    ];
    const messages = new Set<string>();
    for (const respond of cases) {
      const error = await failure(fetchPublic('https://files.example/a.zip', network(respond).options));
      assert.ok(['not_fetched', 'too_large'].includes(error.code));
      for (const text of [error.message, error.detail, String(error.stack), JSON.stringify(error)]) assert.doesNotMatch(text, /TOP-SECRET|10\.0\.0\.7|internal\.example/);
      assert.equal(error.cause, undefined);
      if (error.code === 'not_fetched') messages.add(error.message);
    }
    assert.equal(messages.size, 1, 'no answer, a redirect and a bad status are told to a caller in one and the same sentence');
  });

  test('the home can log what kind of failure it was', async () => {
    const refusedConnection = network(() => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })));
    assert.equal((await failure(fetchPublic('https://files.example/a', refusedConnection.options))).detail, 'no response (ECONNREFUSED)');
    assert.equal((await failure(fetchPublic('https://files.example/a', network(() => reply(['x'], { status: 404 })).options))).detail, 'status 404');
    assert.equal((await failure(fetchPublic('https://files.example/a', network(() => reply(['x'], { status: 404 })).options))).transient, false);
    assert.equal((await failure(fetchPublic('https://files.example/a', network(() => reply(['x'], { status: 503 })).options))).transient, true);
  });

  test('the errors are a closed set', async () => {
    const net = network();
    const refusedError = await failure(fetchPublic('http://files.example/', net.options));
    assert.deepEqual([refusedError.name, refusedError.code, refusedError.refusal], ['FetchError', 'refused_address', 'not_https']);
    // A caller that passes limits that make no sense has a bug, which is not one of them.
    await assert.rejects(fetchPublic('https://files.example/', { ...net.options, maxBytes: -1 }), TypeError);
    await assert.rejects(fetchPublic('https://files.example/', { ...net.options, timeoutMs: 0 }), TypeError);
  });
});

// --- A real server on this computer ---------------------------------------------

describe('an origin the operator allowed, served on this computer', () => {
  let server: Server;
  let origin = '';
  let port = 0;
  const hits = new Map<string, number>();
  let lastHeaders: IncomingHttpHeaders = {};
  const base = (): FetchPublicOptions => ({ hosts: [], allowedOrigins: [origin], maxBytes: 4096, timeoutMs: 3000 });

  before(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0]!;
      hits.set(path, (hits.get(path) ?? 0) + 1);
      lastHeaders = req.headers;
      if (path === '/file') {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Set-Cookie': 'session=abc' }).end(Buffer.from([80, 75, 3, 4]));
      } else if (path === '/redirect') {
        res.writeHead(302, { Location: '/file' }).end();
      } else if (path === '/redirect-out') {
        res.writeHead(307, { Location: 'http://169.254.169.254/latest/meta-data/' }).end();
      } else if (path === '/big') {
        // No Content-Length: only the count of the bytes can tell.
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        const more = () => {
          while (!res.destroyed && res.write(Buffer.alloc(1024))) hits.set('big-chunks', (hits.get('big-chunks') ?? 0) + 1);
          if (!res.destroyed) res.once('drain', more);
        };
        more();
      } else if (path === '/declared-big') {
        res.writeHead(200, { 'Content-Length': '5000' }).end(Buffer.alloc(5000));
      } else if (path === '/gzip') {
        res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(Buffer.from([31, 139, 8, 0]));
      } else if (path === '/stall') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('start');
      } else if (path === '/silent') {
        // No answer at all.
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('TOP-SECRET-INTERNAL-TEXT');
      }
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });

  test('a file is fetched over plain http, with the fixed headers and no credential', async () => {
    const got = await fetchPublic(`${origin}/file?exp=1`, base());
    assert.deepEqual([...got.bytes], [80, 75, 3, 4]);
    assert.equal(got.contentType, 'application/zip');
    assert.equal(lastHeaders['user-agent'], FETCH_USER_AGENT);
    assert.equal(lastHeaders.accept, '*/*');
    assert.equal(lastHeaders.cookie, undefined);
    assert.equal(lastHeaders.authorization, undefined);
    assert.deepEqual(Object.keys(lastHeaders).sort(), ['accept', 'accept-encoding', 'connection', 'host', 'user-agent']);

    // The server set a cookie. A second request does not bring it back.
    await fetchPublic(`${origin}/file`, base());
    assert.equal(lastHeaders.cookie, undefined);
  });

  test('without the permission of the operator the same address is refused, and no request is made', async () => {
    const before = hits.get('/file') ?? 0;
    const plain = await failure(fetchPublic(`${origin}/file`, { hosts: 'any', maxBytes: 4096, timeoutMs: 3000 }));
    assert.deepEqual([plain.code, plain.refusal], ['refused_address', 'not_https']);
    const https = await failure(fetchPublic(`https://127.0.0.1:${port}/file`, { hosts: 'any', maxBytes: 4096, timeoutMs: 3000 }));
    assert.deepEqual([https.code, https.refusal], ['refused_address', 'not_public']);
    // `localhost` resolves to this computer: the real resolver of the system is asked here.
    const named = await failure(fetchPublic(`https://localhost:${port}/file`, { hosts: 'any', maxBytes: 4096, timeoutMs: 3000 }));
    assert.deepEqual([named.code, named.refusal], ['refused_address', 'not_public']);
    // The permission is for an origin: a different port of the same host does not have it.
    const otherPort = await failure(fetchPublic(`http://127.0.0.1:${port === 65535 ? 1024 : port + 1}/file`, base()));
    assert.equal(otherPort.refusal, 'not_https');
    assert.equal(hits.get('/file') ?? 0, before);
  });

  test('a redirect is not followed, not even to the same origin', async () => {
    const before = hits.get('/file') ?? 0;
    assert.equal((await failure(fetchPublic(`${origin}/redirect`, base()))).code, 'not_fetched');
    assert.equal((await failure(fetchPublic(`${origin}/redirect-out`, base()))).code, 'not_fetched');
    assert.equal(hits.get('/redirect'), 1);
    assert.equal(hits.get('/file') ?? 0, before);
  });

  test('the size limit stops a response that does not end', async () => {
    const error = await failure(fetchPublic(`${origin}/big`, base()));
    assert.equal(error.code, 'too_large');
    const declared = await failure(fetchPublic(`${origin}/declared-big`, base()));
    assert.equal(declared.code, 'too_large');
    // The server stops when the home closes the connection, long before it would on its own.
    await new Promise(done => setTimeout(done, 50));
    const sent = hits.get('big-chunks') ?? 0;
    await new Promise(done => setTimeout(done, 50));
    assert.equal(hits.get('big-chunks') ?? 0, sent, 'the server is no longer writing');
  });

  test('the time limit stops a server that says nothing and one that stops in the middle', async () => {
    for (const path of ['/silent', '/stall']) {
      const started = Date.now();
      const error = await failure(fetchPublic(`${origin}${path}`, { ...base(), timeoutMs: 120 }));
      assert.equal(error.code, 'not_fetched', path);
      assert.equal(error.detail, 'the fetch took too long', path);
      assert.ok(Date.now() - started < 2000, path);
    }
  });

  test('a failed fetch says nothing of what the server said', async () => {
    const error = await failure(fetchPublic(`${origin}/missing`, base()));
    assert.equal(error.code, 'not_fetched');
    assert.doesNotMatch(`${error.message} ${error.detail}`, /TOP-SECRET/);
  });

  test('bytes in an encoding are not taken for the file', async () => {
    assert.equal((await failure(fetchPublic(`${origin}/gzip`, base()))).code, 'not_fetched');
  });

  test('a server that is not there is "could not be fetched"', async () => {
    const closed = createServer();
    await new Promise<void>(done => closed.listen(0, '127.0.0.1', done));
    const gone = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise(done => closed.close(done));
    const error = await failure(fetchPublic(`${gone}/file`, { hosts: [], allowedOrigins: [gone], maxBytes: 10, timeoutMs: 3000 }));
    assert.equal(error.code, 'not_fetched');
    assert.equal(error.detail, 'no response (ECONNREFUSED)');
  });

  test('the real request connects to the address it is given, whatever the name would resolve to', async () => {
    // `files.invalid` has no address anywhere. The request reaches this
    // computer only because the connection is bound to the address given.
    const stop = new AbortController();
    const init: FetchInit = { method: 'GET', headers: { 'User-Agent': FETCH_USER_AGENT }, redirect: 'manual', credentials: 'omit', signal: stop.signal };
    const response = await pinnedFetch(`http://files.invalid:${port}/file`, init, [{ address: '127.0.0.1', family: 4 }]);
    assert.equal(response.status, 200);
    assert.equal(lastHeaders.host, `files.invalid:${port}`);
    const chunks: Uint8Array[] = [];
    for await (const chunk of response.body!) chunks.push(chunk);
    assert.deepEqual([...Buffer.concat(chunks)], [80, 75, 3, 4]);
    stop.abort();
  });
});

// --- Review: hostile input of each kind -----------------------------------------

describe('review: more addresses that are not public', () => {
  test('the forms that hold an IPv4 address inside an IPv6 one, and the other special ranges', () => {
    for (const address of [
      // IPv4-translated, 6to4, NAT64 (the two prefixes), Teredo, the old IPv4-compatible form.
      '::ffff:0:127.0.0.1', '2002:7f00:1::', '2002:a9fe:a9fe::1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '::93.184.216.34',
      // The same private address in each way an IPv4-mapped address can be written.
      '::ffff:a00:1', '::FFFF:7F00:1', '0::ffff:169.254.169.254', '::ffff:0.0.0.0', '::ffff:100.64.0.1', '0000:0000:0000:0000:0000:ffff:c0a8:0001',
      // Site-local, the whole link-local range, discard, documentation, protocol assignments.
      'fec0::1', 'febf::1', '100::1', '2001:db8:ffff::', '3fff:fff::1', '2001:10::1', '2001:1ff:ffff::',
      '192.0.0.8', '192.88.99.1', '198.19.255.255', '198.51.100.7', '203.0.113.7', '240.0.0.1', '239.255.255.250',
    ]) {
      assert.equal(isPublicAddress(address), false, address);
    }
    for (const address of ['::ffff:5db8:d822', '2001:200::1', '1.1.1.1', '198.17.255.255', '198.20.0.1', '223.255.255.255']) assert.equal(isPublicAddress(address), true, address);
  });

  test('a value that only looks like an address is not public, and no value makes the check throw', () => {
    for (const value of ['0177.0.0.1', '127.1', '2130706433', '0x7f.0.0.1', ' 1.1.1.1', '1.1.1.1 ', '1.1.1.1\n', '[::1]', '[2606:4700::1111]', '1.1.1.1:443', '1.1.1.1/32', '１.１.１.１', '::ffff:1.1.1.1%0', 'x'.repeat(100_000)]) {
      assert.equal(isPublicAddress(value), false, value.slice(0, 30));
    }
    for (const value of [undefined, null, 7, {}, [], ['1.1.1.1'], true, Symbol('a')]) assert.equal(isPublicAddress(value as unknown as string), false);
  });
});

describe('review: an address that is written to mislead', () => {
  test('whatever the address looks like, a request goes only to a listed host, with no user name', async () => {
    const net = network();
    const options: FetchPublicOptions = { ...net.options, hosts: ['cdn.example'] };
    const expected: [string, 'sent' | 'has_credentials' | 'host_not_listed' | 'not_an_address' | 'not_https'][] = [
      ['HTTPS://CDN.EXAMPLE/a', 'sent'],
      ['https:\\\\cdn.example\\a', 'sent'],
      ['https:cdn.example/a', 'sent'],
      ['https://%63dn.example/a', 'sent'],
      ['https://ｃｄｎ.example/a', 'sent'],
      // A backslash ends the host, as a slash does.
      ['https://cdn.example\\@evil.example/', 'sent'],
      ['https://evil.example\\@cdn.example/', 'host_not_listed'],
      ['https://cdn.example@evil.example/', 'has_credentials'],
      ['https://cdn.example:443@evil.example/', 'has_credentials'],
      ['https://cdn.example%40evil.example/', 'not_an_address'],
      ['https://evil.example#@cdn.example/', 'host_not_listed'],
      ['https://evil.example?@cdn.example/', 'host_not_listed'],
      ['https://evil.example/@cdn.example/', 'host_not_listed'],
      ['https://evil.example/https://cdn.example/', 'host_not_listed'],
      ['https://cdn.example%2eevil.example/', 'host_not_listed'],
      ['https://cdn.example。evil.example/', 'host_not_listed'],
      ['https://cdn.example%00.evil.example/', 'not_an_address'],
      // A Cyrillic letter in the place of the Latin one.
      ['https://сdn.example/', 'host_not_listed'],
      ['https://cdn.example.:443/', 'host_not_listed'],
      ['https://cdn.example\tevil.example/', 'not_an_address'],
      ['https://cdn.example\n/', 'not_an_address'],
      ['https://cdn.example /', 'not_an_address'],
      ['//cdn.example/a', 'not_an_address'],
      ['/a', 'not_an_address'],
      ['cdn.example', 'not_an_address'],
      ['https://', 'not_an_address'],
      ['https://cdn.example:99999/', 'not_an_address'],
      ['blob:https://cdn.example/1234', 'not_https'],
      ['view-source:https://cdn.example/', 'not_https'],
      ['javascript:fetch("https://cdn.example/")', 'not_https'],
      ['httpss://cdn.example/', 'not_https'],
      ['wss://cdn.example/', 'not_https'],
    ];
    for (const [value, outcome] of expected) {
      const before = net.sent.length;
      if (outcome === 'sent') {
        await fetchPublic(value, options);
        assert.equal(net.sent.length, before + 1, value);
      } else {
        const error = await failure(fetchPublic(value, options));
        assert.deepEqual([error.code, error.refusal], ['refused_address', outcome], value);
        assert.equal(net.sent.length, before, value);
      }
    }
    for (const sent of net.sent) {
      const asked = new URL(sent.url);
      assert.equal(asked.hostname, 'cdn.example', sent.url);
      assert.equal(asked.protocol, 'https:', sent.url);
      assert.equal(asked.username + asked.password, '', sent.url);
      assert.doesNotMatch(sent.url, /[\s\\]/, sent.url);
    }
    assert.deepEqual([...new Set(net.looked)], ['cdn.example'], 'only the listed name was looked up');
  });

  test('this computer and a private network, in each way a browser or a resolver would read them', async () => {
    const net = network();
    // A resolver that knows the names of this computer, as the one of the system does.
    const lookup: NameLookup = async hostname => {
      net.looked.push(hostname);
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const refusedOnly = async (value: string, refusal: string) => {
      const error = await failure(fetchPublic(value, { ...net.options, lookup }));
      assert.deepEqual([error.code, error.refusal], ['refused_address', refusal], value);
    };
    for (const value of [
      'https://127.1/', 'https://0/', 'https://0x7f000001/', 'https://0x7f.0x0.0x0.0x1/', 'https://127.0.0.1./', 'https://%31%32%37.0.0.1/', 'https://１２７.０.０.１/',
      'https://0177.0.0.1/', 'https://[0:0:0:0:0:ffff:127.0.0.1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[64:ff9b::a9fe:a9fe]/', 'https://[2002:a9fe:a9fe::]/',
      'https://[::]/', 'https://[::127.0.0.1]/', 'https://192.168.1.1:8443/', 'https://100.100.100.200/', 'https://[fd00:ec2::254]/',
    ]) {
      await refusedOnly(value, 'not_public');
    }
    assert.equal(net.looked.length, 0, 'an address in the place of a name needs no lookup');
    for (const value of ['https://localhost/', 'https://LOCALHOST./', 'https://localhost.localdomain/', 'https://anything.internal/', 'https://metadata.example/']) await refusedOnly(value, 'not_public');
    // The parser of addresses refuses these before any rule is asked.
    for (const value of ['https://[fe80::1%25en0]/', 'https://[fe80::1%en0]/', 'https://256.0.0.1/', 'https://1.2.3.4.5/', 'https://0x100000000/', 'https://[::1/', 'https://[127.0.0.1]/']) {
      await refusedOnly(value, 'not_an_address');
    }
    assert.equal(net.sent.length, 0);
  });

  test('the text of a refused address is not repeated in the error', async () => {
    const net = network();
    for (const value of ['https://user:MARKER-7@files.example/', 'http://MARKER-7.example/', 'ftp://files.example/MARKER-7', 'MARKER-7', 'https://marker-7.example/MARKER-7?MARKER-7#MARKER-7']) {
      const error = await failure(fetchPublic(value, { ...net.options, hosts: ['cdn.example'] }));
      assert.equal(error.code, 'refused_address', value);
      assert.doesNotMatch(`${error.message} ${error.detail} ${JSON.stringify(error)}`, /marker-7/i, value);
    }
  });

  test('what is sent has no line break in it, whatever the path and the query hold', async () => {
    const net = network();
    await fetchPublic('https://files.example/a%0d%0aX-Injected:%201?b=%0d%0aCookie:%20a=b&c=<d>"e"', net.options);
    const { url } = net.sent[0]!;
    assert.doesNotMatch(url, /[\r\n<>" ]/);
    assert.equal(new URL(url).pathname, '/a%0d%0aX-Injected:%201');
  });
});

describe('review: a configuration that is wrong permits nothing', () => {
  test('a host list that is not a list, or holds something that is not a name', async () => {
    const net = network();
    for (const hosts of ['cdn.example', 'ANY', '*', '', undefined, null, 7, true, {}, { some: () => true }, [null, 7, {}, ['cdn.example']], ['*'], ['*.example'], ['.example'], ['cdn.example:443'], ['https://cdn.example'], ['cdn.example/'], [' cdn.example'], ['cdn.example.'], ['any']]) {
      const error = await failure(fetchPublic('https://cdn.example/lib.js', { ...net.options, hosts: hosts as unknown as string[] }));
      assert.deepEqual([error.code, error.refusal], ['refused_address', 'host_not_listed'], JSON.stringify(hosts));
    }
    assert.equal(net.looked.length + net.sent.length, 0);
    // One bad item does not take the permission from a good one.
    await fetchPublic('https://cdn.example/lib.js', { ...net.options, hosts: [null, 'CDN.example'] as unknown as string[] });
    assert.equal(net.sent.length, 1);
  });

  test('an allowed origin that is not an http or https origin allows nothing', async () => {
    const net = network();
    for (const allowedOrigins of [['null'], ['*'], [''], ['file:///'], ['data:,x'], ['blob:http://127.0.0.1:8788/x'], ['ftp://127.0.0.1:8788'], ['127.0.0.1:8788'], ['localhost'], [7], [null], 'http://127.0.0.1:8788', 7, {}, null]) {
      const options = { ...net.options, allowedOrigins: allowedOrigins as unknown as string[] };
      for (const [value, refusal] of [['http://127.0.0.1:8788/a', 'not_https'], ['file:///etc/passwd', 'not_https'], ['data:,x', 'not_https'], ['ftp://127.0.0.1:8788/a', 'not_https'], ['https://127.0.0.1:8788/a', 'not_public']] as const) {
        const error = await failure(fetchPublic(value, options));
        assert.deepEqual([error.code, error.refusal], ['refused_address', refusal], `${JSON.stringify(allowedOrigins)} ${value}`);
      }
    }
    assert.equal(net.sent.length, 0);
  });

  test('an allowed origin is one scheme, one host and one port, and it is asked with no lookup and no address', async () => {
    const net = network();
    const options: FetchPublicOptions = { ...net.options, hosts: [], allowedOrigins: ['HTTPS://Home.Example:443/some/path?x#y', 'http://localhost:8788'] };
    await fetchPublic('https://home.example/files/a.zip', options);
    await fetchPublic('http://localhost:8788/a.zip', options);
    assert.deepEqual(net.sent.map(s => [s.url, s.pinned.length]), [['https://home.example/files/a.zip', 0], ['http://localhost:8788/a.zip', 0]]);
    assert.equal(net.looked.length, 0);
    for (const [value, refusal] of [
      ['http://home.example/a.zip', 'not_https'], ['https://home.example:8443/a.zip', 'host_not_listed'], ['https://www.home.example/a.zip', 'host_not_listed'],
      ['https://home.example.evil.example/a.zip', 'host_not_listed'], ['https://localhost:8788/a.zip', 'host_not_listed'], ['http://localhost:8789/a.zip', 'not_https'],
      ['http://localhost/a.zip', 'not_https'], ['http://127.0.0.1:8788/a.zip', 'not_https'], ['http://localhost:8788@evil.example/a.zip', 'has_credentials'],
      ['http://localhost.:8788/a.zip', 'not_https'],
    ] as const) {
      const error = await failure(fetchPublic(value, options));
      assert.deepEqual([error.code, error.refusal], ['refused_address', refusal], value);
    }
    assert.equal(net.sent.length, 2);
  });
});

describe('review: a name lookup that answers with something else', () => {
  test('each answer that is not a list of public addresses ends the fetch, and nothing is sent', async () => {
    const answers: unknown[] = [
      null, undefined, 'x', 7, {}, [null], [undefined], [{}], ['93.184.216.34'], [{ address: 7, family: 4 }], [{ address: '[::1]', family: 6 }], [{ address: ' 93.184.216.34', family: 4 }],
      [{ address: '93.184.216.34\n', family: 4 }], [{ address: 'localhost', family: 4 }], [{ address: '127.0.0.1', family: 6 }], [{ address: '0x7f.1', family: 4 }],
      [{ address: PUBLIC_V4, family: 4 }, { address: 'fe80::1%en0', family: 6 }], [{ address: PUBLIC_V4, family: 4 }, null], [{ address: PUBLIC_V4, family: 4 }, { address: '::ffff:10.0.0.1', family: 6 }],
    ];
    for (const answer of answers) {
      const net = network();
      for (const lookup of [async () => answer, () => answer, () => Promise.reject(answer)] as unknown as NameLookup[]) {
        const error = await failure(fetchPublic('https://files.example/a', { ...net.options, lookup }));
        assert.ok(error.code === 'not_fetched' || (error.code === 'refused_address' && error.refusal === 'not_public'), `${JSON.stringify(answer)} gave ${error.code}`);
      }
      assert.equal(net.sent.length, 0, JSON.stringify(answer));
    }
    const net = network();
    const throwing: NameLookup = () => {
      throw new Error('TOP-SECRET resolver fault');
    };
    const error = await failure(fetchPublic('https://files.example/a', { ...net.options, lookup: throwing }));
    assert.equal(error.code, 'not_fetched');
    assert.doesNotMatch(`${error.message} ${error.detail}`, /TOP-SECRET/);
  });

  test('the family of an address is taken from the address, not from what the lookup says', async () => {
    const net = network();
    await fetchPublic('https://files.example/a', { ...net.options, lookup: async () => [{ address: PUBLIC_V6, family: 4 }, { address: PUBLIC_V4, family: 6 }, { address: `::ffff:${PUBLIC_V4}`, family: 0 }] });
    assert.deepEqual(net.sent[0]!.pinned, [{ address: PUBLIC_V6, family: 6 }, { address: PUBLIC_V4, family: 4 }, { address: `::ffff:${PUBLIC_V4}`, family: 6 }]);
  });
});

describe('review: a response that is not what it must be', () => {
  const respond = (value: unknown) => network(() => value as FetchResponse);

  test('each answer of the request function that is not a response is "could not be fetched", never a different error', async () => {
    const headers = { get: () => null };
    const cases: unknown[] = [
      undefined, null, 7, 'ok', {}, { status: 200 }, { status: 200, headers: null, body: null }, { status: 200, headers: {}, body: null },
      { status: 200, headers: { get: () => { throw new Error('TOP-SECRET'); } }, body: null },
      { status: 200, headers: { get: (name: string) => (name === 'content-type' ? 7 : null) }, body: null },
      { status: 200, headers: { get: (name: string) => (name === 'content-length' ? 7 : null) }, body: null },
      { status: 200, headers, body: 'a string' }, { status: 200, headers, body: [new Uint8Array(1)] }, { status: 200, headers, body: 7 },
      { status: 200, headers, body: { [Symbol.asyncIterator]: () => ({ next: () => { throw new Error('TOP-SECRET'); } }) } },
      { status: 200, headers, body: { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: 'text' }) }) } },
      { status: 200, headers, body: { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: new ArrayBuffer(4) }) }) } },
      { status: 200, headers, body: { [Symbol.asyncIterator]: () => ({ next: async () => null }) } },
      { status: 200, headers, body: { [Symbol.asyncIterator]: () => null } },
      { status: undefined, headers, body: null }, { status: null, headers, body: null }, { status: NaN, headers, body: null }, { status: 0, headers, body: null },
      { status: 199, headers, body: null }, { status: 200.5, headers, body: null }, { status: 'OK', headers, body: null }, { status: [200, 404], headers, body: null },
      { status: 2000, headers, body: null }, { status: -200, headers, body: null },
    ];
    for (const value of cases) {
      const error = await failure(fetchPublic('https://files.example/a', respond(value).options));
      assert.equal(error.code, 'not_fetched', JSON.stringify(value));
      assert.doesNotMatch(`${error.message} ${error.detail} ${String(error.stack)}`, /TOP-SECRET/);
    }
    // A request function that does not give a promise, and one that fails with something that is not an error.
    for (const fetch of [() => reply(['ok']), () => { throw new Error('TOP-SECRET'); }, () => Promise.reject(null), () => Promise.reject('TOP-SECRET'), () => Promise.reject({ code: 'TOP-SECRET' }), () => Promise.reject({ cause: { code: 'top secret' } })] as unknown as FetchLike[]) {
      const error = await failure(fetchPublic('https://files.example/a', { ...network().options, fetch }));
      assert.equal(error.code, 'not_fetched');
      assert.doesNotMatch(`${error.message} ${error.detail}`, /TOP.SECRET/i);
    }
  });

  test('a partial answer and an answer that is not the file are not taken for the file', async () => {
    for (const [status, headers] of [[206, { 'Content-Range': 'bytes 0-1/100' }], [203, {}], [205, {}], [226, {}], [300, {}], [304, {}], [305, {}], [0, {}]] as const) {
      const error = await failure(fetchPublic('https://files.example/a', network(() => reply(['ok'], { status, headers })).options));
      assert.equal(error.code, 'not_fetched', String(status));
    }
  });

  test('a response in an encoding is refused, whatever sends the request', async () => {
    for (const value of ['gzip', 'GZIP', 'br', 'deflate', 'zstd', 'identity, gzip', 'x-unknown', ' gzip ']) {
      const error = await failure(fetchPublic('https://files.example/a', network(() => reply(['ok'], { headers: { 'Content-Encoding': value } })).options));
      assert.equal(error.code, 'not_fetched', value);
    }
    for (const value of ['identity', 'Identity', ' identity ', '']) {
      const got = await fetchPublic('https://files.example/a', network(() => reply(['ok'], { headers: { 'Content-Encoding': value } })).options);
      assert.equal(new TextDecoder().decode(got.bytes), 'ok', value);
    }
  });

  test('a length the response declares is used only when it is a plain number', async () => {
    const withLength = (value: string, parts: (string | Uint8Array)[] = ['ok']) => fetchPublic('https://files.example/a', network(() => reply(parts, { headers: { 'Content-Length': value } })).options);
    for (const value of ['1025', ' 1025 ', '0001025', '99999999999999999999999999999', '9'.repeat(400)]) assert.equal((await failure(withLength(value))).code, 'too_large', value);
    // These say nothing that can be trusted: the count of the bytes decides.
    for (const value of ['-1', '+1025', '1e9', '0x999', '1025.5', 'abc', '10, 2000', '', 'Infinity', 'NaN', '1024']) {
      assert.equal(new TextDecoder().decode((await withLength(value)).bytes), 'ok', value);
      assert.equal((await failure(withLength(value, [new Uint8Array(1025)]))).code, 'too_large', value);
    }
  });

  test('pieces with no bytes are not kept, and a body made only of them ends at the time limit', async () => {
    async function* sparse(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 20_000; i += 1) yield new Uint8Array(0);
      yield encoder.encode('o');
      yield Buffer.alloc(0);
      yield Buffer.from('k');
    }
    const got = await fetchPublic('https://files.example/a', network(() => ({ ...reply(null), body: sparse() })).options);
    assert.equal(new TextDecoder().decode(got.bytes), 'ok');

    let stopped = false;
    async function* nothing(): AsyncGenerator<Uint8Array> {
      try {
        for (;;) {
          await new Promise(done => setImmediate(done));
          yield new Uint8Array(0);
        }
      } finally {
        stopped = true;
      }
    }
    const started = Date.now();
    const error = await failure(fetchPublic('https://files.example/a', { ...network(() => ({ ...reply(null), body: nothing() })).options, timeoutMs: 80 }));
    assert.equal(error.code, 'not_fetched');
    assert.ok(Date.now() - started < 1500);
    await new Promise(done => setTimeout(done, 20));
    assert.equal(stopped, true);
  });

  test('the limit holds at 0, at one byte over, and for one piece that is larger than all of it', async () => {
    const zero = { ...network(() => reply([])).options, maxBytes: 0 };
    assert.equal((await fetchPublic('https://files.example/a', zero)).bytes.byteLength, 0);
    assert.equal((await failure(fetchPublic('https://files.example/a', { ...network(() => reply([new Uint8Array(1)])).options, maxBytes: 0 }))).code, 'too_large');
    assert.equal((await failure(fetchPublic('https://files.example/a', network(() => reply([new Uint8Array(1024), new Uint8Array(1)])).options))).code, 'too_large');
    assert.equal((await failure(fetchPublic('https://files.example/a', network(() => reply([new Uint8Array(8 * 1024 * 1024)])).options))).code, 'too_large');
    for (const maxBytes of [1.5, NaN, Infinity, -0.5, 2 ** 53, '10' as unknown as number]) {
      await assert.rejects(fetchPublic('https://files.example/a', { ...network().options, maxBytes }), TypeError, String(maxBytes));
    }
  });

  test('the bytes that are given are a copy: a later change by the sender does not reach them', async () => {
    const piece = encoder.encode('ok');
    const got = await fetchPublic('https://files.example/a', network(() => reply([piece])).options);
    piece.fill(0);
    assert.equal(new TextDecoder().decode(got.bytes), 'ok');
  });

  test('a content type cannot bring a line break or text that is not ASCII, and "max-age" is a small plain number or nothing', async () => {
    const typed = async (headers: Record<string, string>) => fetchPublic('https://files.example/a', network(() => reply(['x'], { headers })).options);
    for (const value of ['text/html\r\nSet-Cookie: a=b', 'text/html\nx', 'text/html; charset=ütf', 'text/h\u0000tml', 'text', '/html', 'text/', 'text html', 'text/html, text/plain', '*', '']) {
      assert.equal((await typed({ 'Content-Type': value })).contentType, null, JSON.stringify(value));
    }
    assert.equal((await typed({ 'Content-Type': 'Application/ZIP' })).contentType, 'Application/ZIP');
    for (const [value, expected] of [['max-age=0', 0], ['public,max-age=60', 60], ['MAX-AGE=5', 5], ['max-age=999999999', 999999999], ['max-age=9999999999', null], ['max-age=-1', null], ['max-age=1e9', null], ['max-age="60"', null], ['s-maxage=60', null], ['x-max-age=60', null], ['no-store', null]] as const) {
      assert.equal((await typed({ 'Cache-Control': value })).maxAgeSeconds, expected, value);
    }
  });
});

describe('review: the time limit is the one that was given', () => {
  test('a limit longer than a timer of the platform can keep does not turn into no time at all', async () => {
    const warnings: string[] = [];
    const note = (warning: Error) => warnings.push(warning.name);
    process.on('warning', note);
    try {
      const slow = network(async () => {
        await new Promise(done => setTimeout(done, 40));
        return reply(['ok']);
      });
      for (const timeoutMs of [2 ** 31, 1e12, Number.MAX_VALUE]) {
        const got = await fetchPublic('https://files.example/a', { ...slow.options, timeoutMs });
        assert.equal(new TextDecoder().decode(got.bytes), 'ok', String(timeoutMs));
      }
      await new Promise(done => setImmediate(done));
      assert.deepEqual(warnings.filter(name => name === 'TimeoutOverflowWarning'), []);
    } finally {
      process.off('warning', note);
    }
    for (const timeoutMs of [Infinity, NaN, -1, 0, '100' as unknown as number]) await assert.rejects(fetchPublic('https://files.example/a', { ...network().options, timeoutMs }), TypeError, String(timeoutMs));
  });

  test('after the limit, a late answer of the lookup or of the server is not used and breaks nothing', async () => {
    const net = network();
    let late: (() => void) | undefined;
    const lookup: NameLookup = () => new Promise(resolve => (late = () => resolve([{ address: PUBLIC_V4, family: 4 }])));
    const error = await failure(fetchPublic('https://slow.example/', { ...net.options, timeoutMs: 40, lookup }));
    assert.equal(error.detail, 'the name lookup took too long');
    late!();
    await new Promise(done => setTimeout(done, 20));
    assert.equal(net.sent.length, 0, 'the request was not sent after the time was over');

    let fail: ((error: Error) => void) | undefined;
    const rejecting = network(() => new Promise<FetchResponse>((_resolve, reject) => (fail = reject)));
    assert.equal((await failure(fetchPublic('https://slow.example/', { ...rejecting.options, timeoutMs: 40 }))).code, 'not_fetched');
    // A rejection that nobody waits for must not end the process.
    fail!(new Error('late'));
    await new Promise(done => setTimeout(done, 20));
  });
});

describe('review: a real server that misbehaves', () => {
  let server: Server;
  let origin = '';
  let port = 0;
  let connections = 0;
  const seen: { method: string; url: string; headers: IncomingHttpHeaders; body: number }[] = [];
  const base = (maxBytes = 4096): FetchPublicOptions => ({ hosts: [], allowedOrigins: [origin], maxBytes, timeoutMs: 3000 });
  const raw = (text: string) => Buffer.from(text, 'latin1');

  before(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0]!;
      let body = 0;
      req.on('data', (chunk: Buffer) => (body += chunk.length));
      req.on('end', () => seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body }));
      const socket = res.socket!;
      if (path === '/short') {
        // 100 bytes are promised, 10 come, and the connection ends.
        res.writeHead(200, { 'Content-Length': '100' });
        res.write(Buffer.alloc(10));
        setTimeout(() => socket.destroy(), 20);
      } else if (path === '/chunked-cut') {
        res.writeHead(200);
        res.write(Buffer.alloc(10));
        setTimeout(() => socket.destroy(), 20);
      } else if (path === '/gzip-transfer') {
        socket.end(raw('HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n4\r\nabcd\r\n0\r\n\r\n'));
      } else if (path === '/two-lengths') {
        socket.end(raw('HTTP/1.1 200 OK\r\nContent-Length: 4\r\nContent-Length: 400\r\n\r\nabcd'));
      } else if (path === '/huge-header') {
        socket.end(raw(`HTTP/1.1 200 OK\r\nX-Fill: ${'a'.repeat(200_000)}\r\nContent-Length: 4\r\n\r\nabcd`));
      } else if (path === '/not-http') {
        socket.end(raw('SSH-2.0-OpenSSH_9.6 TOP-SECRET-INTERNAL-TEXT\r\n'));
      } else if (path === '/partial') {
        res.writeHead(206, { 'Content-Range': 'bytes 0-3/100' }).end('abcd');
      } else if (path === '/exact') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(Buffer.alloc(4096, 1));
      } else if (path === '/one-over') {
        // No Content-Length, sent in small pieces.
        res.writeHead(200);
        res.write(Buffer.alloc(4096, 1));
        res.end(Buffer.alloc(1));
      } else if (path === '/after-continue') {
        socket.write(raw('HTTP/1.1 100 Continue\r\n\r\n'));
        socket.end(raw('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nabcd'));
      } else if (path === '/two-responses') {
        // A second response on the same connection must not be read as part of the file.
        socket.end(raw('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nabcdHTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nwxyz'));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('abcd');
      }
    });
    server.on('connection', () => (connections += 1));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });

  test('a response that ends before its declared length, or in the middle of a piece, is not a file', async () => {
    for (const path of ['/short', '/chunked-cut']) {
      const error = await failure(fetchPublic(`${origin}${path}`, base()));
      assert.equal(error.code, 'not_fetched', path);
    }
  });

  test('a transfer coding other than "chunked", two lengths, a header with no end and an answer that is not HTTP are refused', async () => {
    for (const path of ['/gzip-transfer', '/two-lengths', '/huge-header', '/not-http', '/partial']) {
      const error = await failure(fetchPublic(`${origin}${path}`, base()));
      assert.equal(error.code, 'not_fetched', path);
      assert.doesNotMatch(`${error.message} ${error.detail}`, /TOP-SECRET|OpenSSH/, path);
    }
  });

  test('the limit is exact on a real connection, and only the first response of a connection is read', async () => {
    assert.equal((await fetchPublic(`${origin}/exact`, base())).bytes.byteLength, 4096);
    assert.equal((await failure(fetchPublic(`${origin}/exact`, base(4095)))).code, 'too_large');
    assert.equal((await failure(fetchPublic(`${origin}/one-over`, base()))).code, 'too_large');
    assert.equal(new TextDecoder().decode((await fetchPublic(`${origin}/after-continue`, base())).bytes), 'abcd');
    assert.equal(new TextDecoder().decode((await fetchPublic(`${origin}/two-responses`, base())).bytes), 'abcd');
  });

  test('the request is one GET with no body, the path and the query as they were given, and no header that tells of a person', async () => {
    seen.length = 0;
    await fetchPublic(`${origin}/file%20name.zip?exp=1&sig=a%2Fb&x=%00#frag`, { ...base(), accept: 'application/zip' });
    assert.equal(seen.length, 1);
    const request = seen[0]!;
    assert.equal(request.method, 'GET');
    assert.equal(request.url, '/file%20name.zip?exp=1&sig=a%2Fb&x=%00');
    assert.equal(request.body, 0);
    assert.equal(request.headers.host, `127.0.0.1:${port}`);
    assert.equal(request.headers.accept, 'application/zip');
    assert.equal(request.headers['accept-encoding'], 'identity');
    for (const name of ['cookie', 'authorization', 'proxy-authorization', 'origin', 'referer', 'from', 'x-forwarded-for', 'forwarded', 'via', 'content-length', 'transfer-encoding', 'accept-language']) {
      assert.equal(request.headers[name], undefined, name);
    }
  });

  test('each fetch has a connection of its own, which is closed when the fetch ends', async () => {
    const before = connections;
    await fetchPublic(`${origin}/a`, base());
    await fetchPublic(`${origin}/b`, base());
    assert.equal(connections, before + 2);
    await new Promise(done => setTimeout(done, 30));
    const open = await new Promise<number>((resolve, reject) => server.getConnections((error, count) => (error ? reject(error) : resolve(count))));
    assert.equal(open, 0);
  });

  test('an https request also goes to the address it is given, and a server that does not speak TLS is "could not be fetched"', async () => {
    const before = connections;
    const stop = new AbortController();
    const init: FetchInit = { method: 'GET', headers: { 'User-Agent': FETCH_USER_AGENT }, redirect: 'manual', credentials: 'omit', signal: stop.signal };
    // `files.invalid` has no address: the connection can reach this server only through the address given.
    await assert.rejects(pinnedFetch(`https://files.invalid:${port}/file`, init, [{ address: '127.0.0.1', family: 4 }]));
    stop.abort();
    assert.equal(connections, before + 1);
    // The same through `fetchPublic`: the operator allowed the https origin, the server is not an https server.
    const error = await failure(fetchPublic(`https://127.0.0.1:${port}/file`, { hosts: [], allowedOrigins: [`https://127.0.0.1:${port}`], maxBytes: 10, timeoutMs: 3000 }));
    assert.equal(error.code, 'not_fetched');
  });
});

// --- Review: the request that really goes out, with the network of the platform replaced -----

describe('review: the https request of a running home', () => {
  interface Asked {
    url: URL;
    options: { method?: string; headers?: Record<string, string>; agent?: unknown; signal?: AbortSignal; lookup?: (...args: unknown[]) => void } & Record<string, unknown>;
  }
  const asked: Asked[] = [];
  let platformCalls = 0;
  let answer: { status: number; headers: Record<string, string>; body: string } | null = null;

  // `node:https` is replaced for these tests, so that the real request function
  // can be watched and no byte leaves this computer.
  before(() => {
    mock.method(https, 'request', (url: URL, options: Asked['options'], onResponse: (res: unknown) => void) => {
      asked.push({ url, options });
      const req = new EventEmitter() as EventEmitter & { end(): void };
      req.end = () => {
        setImmediate(() => {
          if (answer === null) return req.emit('error', Object.assign(new Error('connect ECONNREFUSED TOP-SECRET'), { code: 'ECONNREFUSED' }));
          const res = Object.assign(Readable.from([Buffer.from(answer.body)]), { statusCode: answer.status, headers: answer.headers });
          onResponse(res);
        });
      };
      return req;
    });
    mock.method(globalThis, 'fetch', async () => {
      platformCalls += 1;
      return new Response('from the fetch of the platform');
    });
    syncBuiltinESMExports();
  });
  after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });

  const lookup: NameLookup = async () => [{ address: PUBLIC_V4, family: 4 }, { address: PUBLIC_V6, family: 6 }];
  const options = (extra: Partial<FetchPublicOptions> = {}): FetchPublicOptions => ({ hosts: 'any', maxBytes: 1024, timeoutMs: 2000, lookup, ...extra });

  /** What the connection would be given, in each of the two forms the platform asks a lookup in. */
  function resolved(request: Asked, hostname: string): unknown[] {
    const got: unknown[] = [];
    request.options.lookup!(hostname, { all: true }, (error: unknown, addresses: unknown) => got.push(error, addresses));
    request.options.lookup!(hostname, {}, (error: unknown, address: unknown, family: unknown) => got.push(error, address, family));
    return got;
  }

  test('with no request function given, the connection is bound to the checked addresses and the name is kept for the certificate', async () => {
    asked.length = 0;
    answer = { status: 200, headers: { 'content-type': 'application/zip' }, body: 'PK' };
    const got = await fetchPublic('https://rebind.example:8443/a.zip?x=1#f', options({ accept: 'application/zip' }));
    assert.equal(new TextDecoder().decode(got.bytes), 'PK');
    assert.equal(got.contentType, 'application/zip');
    assert.equal(asked.length, 1);
    const request = asked[0]!;
    // The name, not the address, is what the request and the TLS handshake carry.
    assert.equal(request.url.href, 'https://rebind.example:8443/a.zip?x=1');
    assert.equal(request.options.method, 'GET');
    assert.deepEqual(request.options.headers, { Accept: 'application/zip', 'Accept-Encoding': 'identity', 'User-Agent': FETCH_USER_AGENT });
    assert.equal(request.options.agent, false, 'no connection is shared with a different request');
    assert.ok(request.options.signal instanceof AbortSignal);
    // Nothing that would weaken the check of the certificate, and no other way to choose the address.
    for (const name of ['rejectUnauthorized', 'checkServerIdentity', 'servername', 'host', 'hostname', 'socketPath', 'createConnection', 'ca', 'cert', 'key', 'auth', 'localAddress', 'family', 'port', 'path']) {
      assert.equal(name in request.options, false, name);
    }
    // Whatever name the connection asks for, it gets the addresses that were checked.
    for (const hostname of ['rebind.example', 'localhost', '127.0.0.1', 'other.example']) {
      assert.deepEqual(resolved(request, hostname), [null, [{ address: PUBLIC_V4, family: 4 }, { address: PUBLIC_V6, family: 6 }], null, PUBLIC_V4, 4], hostname);
    }
    assert.equal(platformCalls, 0);
  });

  test('the fetch of the platform, given as the request function, is not used for an address that was checked', async () => {
    asked.length = 0;
    platformCalls = 0;
    answer = { status: 200, headers: {}, body: 'pinned' };
    // This is what a home does that keeps "the given fetch, or the one of the platform" and passes it on.
    const got = await fetchPublic('https://rebind.example/a.zip', options({ fetch: globalThis.fetch }));
    assert.equal(new TextDecoder().decode(got.bytes), 'pinned');
    assert.equal(platformCalls, 0);
    assert.equal(asked.length, 1);
    assert.deepEqual(resolved(asked[0]!, 'rebind.example').slice(0, 2), [null, [{ address: PUBLIC_V4, family: 4 }, { address: PUBLIC_V6, family: 6 }]]);

    // An address in the place of a name was checked too.
    await fetchPublic(`https://${PUBLIC_V4}/a.zip`, options({ fetch: globalThis.fetch }));
    assert.equal(platformCalls, 0);
    assert.equal(asked.length, 2);

    // For an origin the operator allowed there is no check to keep, and the function that was given is used.
    const allowed = await fetchPublic('https://home.example/a.zip', options({ hosts: [], allowedOrigins: ['https://home.example'], fetch: globalThis.fetch }));
    assert.equal(new TextDecoder().decode(allowed.bytes), 'from the fetch of the platform');
    assert.equal(platformCalls, 1);
    assert.equal(asked.length, 2);
  });

  test('a redirect, a status that is not 200, an encoding and a failed connection end the same way on this path', async () => {
    const outcomes: [typeof answer, string][] = [
      [{ status: 302, headers: { location: 'https://127.0.0.1/admin' }, body: 'TOP-SECRET' }, 'status 302'],
      [{ status: 307, headers: { location: 'http://169.254.169.254/' }, body: '' }, 'status 307'],
      [{ status: 404, headers: {}, body: 'TOP-SECRET' }, 'status 404'],
      [{ status: 200, headers: { 'content-encoding': 'br' }, body: 'TOP-SECRET' }, 'no response (ERR_CONTENT_ENCODING)'],
      [{ status: 200, headers: { 'transfer-encoding': 'gzip, chunked' }, body: 'TOP-SECRET' }, 'no response (ERR_CONTENT_ENCODING)'],
      [null, 'no response (ECONNREFUSED)'],
    ];
    const messages = new Set<string>();
    for (const [value, detail] of outcomes) {
      asked.length = 0;
      answer = value;
      const error = await failure(fetchPublic('https://files.example/a.zip', options()));
      assert.deepEqual([error.code, error.detail], ['not_fetched', detail]);
      assert.doesNotMatch(`${error.message} ${error.detail} ${String(error.stack)}`, /TOP-SECRET|127\.0\.0\.1|169\.254/);
      assert.equal(asked.length, 1, 'one request, and none to the address of a redirect');
      messages.add(error.message);
    }
    assert.equal(messages.size, 1);
  });

  test('a body larger than the limit is cut off on this path too', async () => {
    answer = { status: 200, headers: {}, body: 'x'.repeat(5000) };
    assert.equal((await failure(fetchPublic('https://files.example/a.zip', options()))).code, 'too_large');
    answer = { status: 200, headers: { 'content-length': '5000' }, body: '' };
    assert.equal((await failure(fetchPublic('https://files.example/a.zip', options()))).code, 'too_large');
  });
});
