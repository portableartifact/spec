// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of lib/public-address.mjs, and of the places that use it.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, test } from 'node:test';

import { request } from '../lib/http.mjs';
import { boundedFetch } from '../lib/mcp.mjs';
import { isPublicHost, limitToPublicAddresses, refusedDestination, resolvesToPublic } from '../lib/public-address.mjs';
import { usableAddress } from '../lib/session.mjs';

const PRIVATE = ['localhost', 'localhost.', 'home.localhost', '127.0.0.1', '127.9.9.9', '0.0.0.0', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '[::1]', '[::]', '[fe80::1]', '[fc00::1]', '[::ffff:10.0.0.1]', '[::ffff:a00:1]'];

const server = createServer((req, res) => res.end('reached'));
await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
const local = `http://127.0.0.1:${server.address().port}/`;
after(() => { limitToPublicAddresses(false); server.close(); });

test('a name or an IP address that is not public', () => {
  for (const host of PRIVATE) assert.equal(isPublicHost(host), false, host);
  for (const host of ['home.example', 'localhost.example', '8.8.8.8', '[2606:4700::1111]']) assert.equal(isPublicHost(host), true, host);
});

test('a public home cannot send the suite to a private address, and a home on this computer can', () => {
  for (const host of PRIVATE) assert.throws(() => usableAddress(`https://${host}/u/1`, 'https://home.example'), /private network|this computer/, host);
  assert.equal(usableAddress(local, 'http://localhost:8080').href, local);
  assert.throws(() => usableAddress('https://127.0.0.1/', 'https://10.0.0.5'), /this computer/);
});

test('a name that gives a private address is not public', async () => {
  const gives = (...list) => ({ lookup: async () => list.map(address => ({ address })) });
  assert.equal(await resolvesToPublic('files.example', gives('8.8.8.8')), true);
  assert.equal(await resolvesToPublic('files.example', gives('8.8.8.8', '10.0.0.1')), false);
  assert.equal(await resolvesToPublic('files.example', gives('::ffff:127.0.0.1')), false);
  assert.equal(await resolvesToPublic('files.example', { lookup: async () => { throw new Error('no such name'); } }), true);
});

test('with the limit, no request goes to a private address', async () => {
  assert.equal((await request(local)).text(), 'reached');
  limitToPublicAddresses(true, { lookup: async () => [{ address: '10.0.0.1' }] });
  await assert.rejects(request(local), error => error.code === 'not_public');
  await assert.rejects(request('https://files.example/u/1'), error => error.code === 'not_public');
  await assert.rejects(boundedFetch(local), /did not send the request/);
  assert.equal((await request(local, { local: true })).text(), 'reached', 'a server of the suite');
  limitToPublicAddresses(false);
  assert.equal(await refusedDestination(new URL(local)), null);
});
