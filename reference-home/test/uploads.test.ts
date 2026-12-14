// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// One-time uploads: asking for one, the PUT that brings the bytes, and the use
// of the bytes in a version. The clock is a variable of the test, so that time
// moves only when a test moves it.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { Uploads } from '../src/uploads.ts';
import type { UploadsOptions } from '../src/uploads.ts';

const ASHA = 'asha';
const BEN = 'ben';
const START = Date.parse('2026-12-08T09:00:00Z');

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Bench {
  uploads: Uploads;
  dir: string;
  /** Moves the clock forward. */
  pass(seconds: number): void;
}

function bench(options: Partial<UploadsOptions> = {}): Bench {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'pa-uploads-'));
  dirs.push(dir);
  let clock = START;
  const uploads = new Uploads({ dir, maxBytes: 1024 * 1024, now: () => new Date(clock), ...options });
  return { uploads, dir, pass: seconds => (clock += seconds * 1000) };
}

const hashOf = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A request body that arrives in pieces. `seen.pulled` counts the pieces the reader asked for. */
async function* pieces(bytes: Uint8Array, size = 16, seen: { pulled: number; stopped?: boolean } = { pulled: 0 }): AsyncGenerator<Uint8Array> {
  try {
    for (let at = 0; at < bytes.byteLength; at += size) {
      seen.pulled += 1;
      yield bytes.subarray(at, at + size);
    }
  } finally {
    seen.stopped = true;
  }
}

function made(b: Bench, owner: string, bytes: Uint8Array, artifact?: string) {
  const result = b.uploads.create(owner, bytes.byteLength, hashOf(bytes), artifact);
  assert.equal(result.ok, true, result.ok ? '' : result.message);
  if (!result.ok) throw new Error('unreachable');
  return result;
}

/** Asks for an upload and sends its bytes. */
async function sent(b: Bench, owner: string, bytes: Uint8Array) {
  const upload = made(b, owner, bytes);
  const got = await b.uploads.receive(upload.upload, upload.secret, pieces(bytes), bytes.byteLength);
  assert.deepEqual(got, { ok: true, size: bytes.byteLength });
  return upload;
}

const FILE = bytesOf('A file that is not small enough to send in a tool call. '.repeat(40));

describe('asking for an upload', () => {
  test('gives an identifier, a secret that is not the identifier, and the time it expires', () => {
    const b = bench({ lifetimeSeconds: 900 });
    const one = made(b, ASHA, FILE);
    const two = made(b, ASHA, FILE);
    assert.match(one.upload, /^up_[0-9a-f]{24}$/);
    assert.notEqual(one.upload, two.upload);
    assert.notEqual(one.secret, two.secret);
    // 32 bytes from the secure source, in base64url: far more than 128 bits.
    assert.match(one.secret, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(one.secret, 'base64url').length, 32);
    assert.ok(!one.secret.includes(one.upload) && !one.upload.includes(one.secret));
    assert.equal(one.expires, '2026-12-08T09:15:00Z');
  });

  test('"size" must be a whole number from 0 to the limit', () => {
    const b = bench({ maxBytes: 1000 });
    const hash = hashOf(FILE);
    for (const size of [-1, 1.5, NaN, Infinity, '12', null, undefined, {}, [5]]) {
      const result = b.uploads.create(ASHA, size, hash);
      assert.equal(result.ok, false, String(size));
      assert.equal(!result.ok && result.reason, 'invalid', String(size));
    }
    const over = b.uploads.create(ASHA, 1001, hash);
    assert.equal(!over.ok && over.reason, 'too_large');
    assert.match(!over.ok ? over.message : '', /1000 bytes/);
    assert.equal(b.uploads.create(ASHA, 1000, hash).ok, true);
    assert.equal(b.uploads.create(ASHA, 0, hashOf(new Uint8Array(0))).ok, true);
  });

  test('"sha256" must be 64 lower-case hexadecimal characters', () => {
    const b = bench();
    const hash = hashOf(FILE);
    for (const value of [hash.toUpperCase(), hash.slice(1), `${hash}0`, `sha256:${hash}`, hash.replace(/.$/, 'g'), ` ${hash}`, '', 7, null, undefined, [hash]]) {
      const result = b.uploads.create(ASHA, FILE.byteLength, value);
      assert.equal(!result.ok && result.reason, 'invalid', String(value));
    }
    assert.equal(b.uploads.pending(ASHA).count, 0);
  });

  test('options that make no sense are a bug of the caller', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    dirs.push(dir);
    assert.throws(() => new Uploads({ dir, maxBytes: -1 }), TypeError);
    assert.throws(() => new Uploads({ dir, maxBytes: 100, maxPendingBytes: 50 }), TypeError);
    assert.throws(() => new Uploads({ dir, maxBytes: 100, maxPending: 0 }), TypeError);
  });
});

describe('the PUT', () => {
  test('stores the bytes in a file under the directory, and the upload can then be used', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE, 'https://home.example/a/7f3c9e21');
    assert.deepEqual(readdirSync(b.dir), [], 'nothing is on disk before the bytes come');
    assert.deepEqual(await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength), { ok: true, size: FILE.byteLength });

    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(got.ok, true);
    if (!got.ok) return;
    assert.equal(got.path, join(b.dir, `${upload.upload}.upload`));
    assert.deepEqual(readdirSync(b.dir), [`${upload.upload}.upload`]);
    assert.equal(statSync(got.path).size, FILE.byteLength);
    assert.equal(got.size, FILE.byteLength);
    assert.equal(got.sha256, hashOf(FILE));
    assert.equal(got.artifact, 'https://home.example/a/7f3c9e21');
    assert.deepEqual(Buffer.from(got.bytes()), Buffer.from(FILE));
    // Neither name of the upload is the other, and the file name has no secret in it.
    assert.ok(!got.path.includes(upload.secret));
  });

  test('writes each piece to the disk as it arrives, not at the end', async () => {
    const b = bench({ maxBytes: 8 * 1024 * 1024 });
    const big = new Uint8Array(3 * 1024 * 1024).fill(7);
    const upload = made(b, ASHA, big);
    const sizes: number[] = [];
    async function* watched(): AsyncGenerator<Uint8Array> {
      for (let at = 0; at < big.byteLength; at += 256 * 1024) {
        const name = readdirSync(b.dir)[0];
        sizes.push(name ? statSync(join(b.dir, name)).size : -1);
        yield big.subarray(at, at + 256 * 1024);
      }
    }
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, watched(), big.byteLength)).ok, true);
    // Before each piece, the file already held all the pieces before it.
    assert.deepEqual(sizes, sizes.map((_, i) => i * 256 * 1024));
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
  });

  test('an upload of no bytes works', async () => {
    const b = bench();
    const empty = new Uint8Array(0);
    const upload = await sent(b, ASHA, empty);
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(got.ok && got.bytes().byteLength, 0);
  });

  test('a wrong secret, a link that is not there and the identifier in the place of the secret get one and the same answer', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const other = made(b, ASHA, FILE);
    const seen = { pulled: 0 };
    const answers = [
      await b.uploads.receive(upload.upload, 'x'.repeat(43), pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive(upload.upload, '', pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive(upload.upload, upload.secret.slice(0, -1), pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive(upload.upload, `${upload.secret}A`, pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive(upload.upload, upload.upload, pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive(upload.upload, other.secret, pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive('up_000000000000000000000000', upload.secret, pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive('../../etc/passwd', upload.secret, pieces(FILE, 16, seen), FILE.byteLength),
      await b.uploads.receive(undefined as unknown as string, null as unknown as string, pieces(FILE, 16, seen), FILE.byteLength),
    ];
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    assert.equal(!answers[0]!.ok && answers[0]!.reason, 'not_found');
    assert.equal(!answers[0]!.ok && answers[0]!.status, 404);
    assert.equal(seen.pulled, 0, 'no byte was read');
    assert.deepEqual(readdirSync(b.dir), []);
    // None of that used the link up.
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength)).ok, true);
  });

  test('a Content-Length that is not the declared size is refused before a byte is read, and the link stays good', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const seen = { pulled: 0 };
    for (const length of [FILE.byteLength - 1, FILE.byteLength + 1, 0, NaN, -1]) {
      const refused = await b.uploads.receive(upload.upload, upload.secret, pieces(FILE, 16, seen), length);
      assert.equal(!refused.ok && refused.reason, 'wrong_length', String(length));
      assert.equal(!refused.ok && refused.status, 400);
    }
    assert.equal(seen.pulled, 0);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, false);
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength)).ok, true);
  });

  test('the link works one time: a second PUT after a good one is refused and changes nothing', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    const other = FILE.slice().fill(1);
    const seen = { pulled: 0 };
    const again = await b.uploads.receive(upload.upload, upload.secret, pieces(other, 16, seen), other.byteLength);
    assert.equal(!again.ok && again.reason, 'used');
    assert.equal(!again.ok && again.status, 409);
    assert.equal(seen.pulled, 0);
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.deepEqual(got.ok && Buffer.from(got.bytes()), Buffer.from(FILE));
  });

  test('the link works one time: a second PUT after one that broke off is refused too', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    async function* breaks(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 100);
      throw new Error('the connection was reset');
    }
    const first = await b.uploads.receive(upload.upload, upload.secret, breaks(), FILE.byteLength);
    assert.equal(!first.ok && first.reason, 'incomplete');
    // `400` says that the link is not used, and the specification has no status for this.
    assert.equal(!first.ok && first.status, null);
    assert.deepEqual(readdirSync(b.dir), [], 'the part that arrived was not kept');

    const second = await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength);
    assert.equal(!second.ok && second.reason, 'used');
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!got.ok && got.reason, 'incomplete');
    // The size and the hash that the client gave are not at fault, so the message does not say so.
    assert.match(!got.ok ? got.message : '', /ended before all the bytes arrived/);
    assert.doesNotMatch(!got.ok ? got.message : '', /hash/);
  });

  test('of two PUTs that arrive together, one is taken', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const [one, two] = await Promise.all([
      b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength),
      b.uploads.receive(upload.upload, upload.secret, pieces(FILE.slice().fill(2)), FILE.byteLength),
    ]);
    assert.equal(one.ok, true);
    assert.equal(!two.ok && two.reason, 'used');
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.deepEqual(got.ok && Buffer.from(got.bytes()), Buffer.from(FILE));
  });

  test('reading stops as soon as more bytes arrive than were declared', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE.subarray(0, 100));
    const seen: { pulled: number; stopped?: boolean } = { pulled: 0 };
    // 100 bytes were declared; pieces of 40 bytes pass that with the third.
    const long = await b.uploads.receive(upload.upload, upload.secret, pieces(new Uint8Array(40_000), 40, seen), 100);
    assert.equal(!long.ok && long.reason, 'too_long');
    assert.equal(!long.ok && long.status, 413);
    assert.equal(seen.pulled, 3);
    assert.equal(seen.stopped, true, 'the body was told to stop');
    assert.deepEqual(readdirSync(b.dir), []);
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!got.ok && got.reason, 'mismatch');
  });

  test('fewer bytes than were declared, and bytes with a different hash, are refused and not kept', async () => {
    const b = bench();
    const short = made(b, ASHA, FILE);
    const fewer = await b.uploads.receive(short.upload, short.secret, pieces(FILE.subarray(0, FILE.byteLength - 1)), FILE.byteLength);
    assert.equal(!fewer.ok && fewer.reason, 'incomplete');

    const changed = made(b, ASHA, FILE);
    const flipped = FILE.slice();
    flipped[10] = flipped[10]! ^ 1;
    const wrong = await b.uploads.receive(changed.upload, changed.secret, pieces(flipped), FILE.byteLength);
    assert.equal(!wrong.ok && wrong.reason, 'wrong_hash');
    assert.equal(!wrong.ok && wrong.status, 422);

    assert.deepEqual(readdirSync(b.dir), []);
    for (const [upload, reason] of [[short, 'incomplete'], [changed, 'mismatch']] as const) {
      const got = b.uploads.peek(ASHA, upload.upload);
      assert.equal(!got.ok && got.reason, reason);
      assert.match(!got.ok ? got.message : '', /artifact_upload again/);
    }
  });

  test('a disk that cannot take the file is a fault of the home, and the answer says so', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    // The directory is gone: the file cannot be made.
    rmSync(b.dir, { recursive: true, force: true });
    const seen = { pulled: 0 };
    const failed = await b.uploads.receive(upload.upload, upload.secret, pieces(FILE, 16, seen), FILE.byteLength);
    assert.equal(!failed.ok && failed.reason, 'failed');
    assert.equal(!failed.ok && failed.status, 500);
    assert.equal(seen.pulled, 0);
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!got.ok && got.reason, 'failed');
  });

  test('a body that is not bytes does not throw', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    async function* text(): AsyncGenerator<Uint8Array> {
      yield 'a string, as a stream with an encoding gives' as unknown as Uint8Array;
    }
    const got = await b.uploads.receive(upload.upload, upload.secret, text(), FILE.byteLength);
    assert.equal(got.ok, false);
  });
});

describe('using an upload in a version', () => {
  test('only the user who made the upload can use it, and for everybody else it is as if it were not there', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    const others = b.uploads.peek(BEN, upload.upload);
    const missing = b.uploads.peek(BEN, 'up_000000000000000000000000');
    assert.equal(others.ok, false);
    assert.deepEqual(others, missing);
    assert.equal(!others.ok && others.reason, 'unknown');
    assert.equal(b.uploads.consume(BEN, upload.upload), false);
    // The secret of the link is not a way in either.
    assert.equal(b.uploads.peek(ASHA, upload.secret).ok, false);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
  });

  test('an identifier of any form gets an answer, not an exception', () => {
    const b = bench();
    for (const value of [undefined, null, 7, {}, [], '', '../x', 'up_', '__proto__', 'constructor', 'x'.repeat(100_000)]) {
      const got = b.uploads.peek(ASHA, value);
      assert.equal(!got.ok && got.reason, 'unknown', String(value).slice(0, 20));
      assert.equal(b.uploads.consume(ASHA, value), false);
    }
  });

  test('an upload that has no bytes yet is refused with a reason that says what to do', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const waiting = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!waiting.ok && waiting.reason, 'empty');
    assert.match(!waiting.ok ? waiting.message : '', /PUT/);
    assert.equal(b.uploads.consume(ASHA, upload.upload), false);

    // While the bytes arrive, the answer is the same.
    let during: ReturnType<Uploads['peek']> | undefined;
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 50);
      during = b.uploads.peek(ASHA, upload.upload);
      yield FILE.subarray(50);
    }
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, slow(), FILE.byteLength)).ok, true);
    assert.equal(during && !during.ok && during.reason, 'empty');
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
  });

  test('it stays usable when the edit failed for a different reason, and is removed when the version was stored', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    // A first edit reads the bytes and then fails (a conflict, a validity check): nothing is consumed.
    const first = b.uploads.peek(ASHA, upload.upload);
    assert.equal(first.ok && first.bytes().byteLength, FILE.byteLength);
    // The second edit succeeds.
    const second = b.uploads.peek(ASHA, upload.upload);
    assert.deepEqual(second.ok && Buffer.from(second.bytes()), Buffer.from(FILE));
    assert.equal(b.uploads.consume(ASHA, upload.upload), true);

    assert.deepEqual(readdirSync(b.dir), []);
    const after = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!after.ok && after.reason, 'unknown');
    assert.equal(b.uploads.consume(ASHA, upload.upload), false);
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
  });
});

describe('the end of an upload', () => {
  test('the link stops at the time in "expires"', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const upload = made(b, ASHA, FILE);
    b.pass(599);
    const early = made(b, ASHA, FILE);
    b.pass(1);
    const late = await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength);
    assert.equal(!late.ok && late.reason, 'not_found');
    // The one that was asked for 599 seconds later is still good.
    assert.equal((await b.uploads.receive(early.upload, early.secret, pieces(FILE), FILE.byteLength)).ok, true);
  });

  test('an upload with bytes that was not used in time is refused, then removed with its file', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const upload = await sent(b, ASHA, FILE);
    b.pass(599);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
    assert.equal(b.uploads.sweep(), 0);
    b.pass(1);
    const expired = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!expired.ok && expired.reason, 'expired');
    assert.match(!expired.ok ? expired.message : '', /artifact_upload again/);
    assert.equal(readdirSync(b.dir).length, 1);
    assert.equal(b.uploads.sweep(), 1);
    assert.deepEqual(readdirSync(b.dir), []);
    const gone = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!gone.ok && gone.reason, 'unknown');
  });

  test('a version that was stored just before "expires" can still clear its upload just after', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const upload = await sent(b, ASHA, FILE);
    b.pass(599);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
    b.pass(1);
    assert.equal(b.uploads.consume(ASHA, upload.upload), true);
    assert.deepEqual(readdirSync(b.dir), []);
  });

  test('sweep removes what has expired and nothing else', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const old = await sent(b, ASHA, FILE);
    const oldEmpty = made(b, BEN, FILE);
    b.pass(300);
    const young = await sent(b, ASHA, FILE);
    b.pass(300);
    assert.equal(readdirSync(b.dir).length, 2);
    assert.equal(b.uploads.sweep(), 2);
    assert.deepEqual(readdirSync(b.dir), [`${young.upload}.upload`]);
    const gone = b.uploads.peek(ASHA, old.upload);
    assert.equal(!gone.ok && gone.reason, 'unknown');
    assert.equal(b.uploads.peek(BEN, oldEmpty.upload).ok, false);
    assert.equal(b.uploads.peek(ASHA, young.upload).ok, true);
    assert.equal(b.uploads.sweep(), 0);
    b.pass(300);
    assert.equal(b.uploads.sweep(), 1);
    assert.deepEqual(readdirSync(b.dir), []);
  });

  test('an upload that is swept while its bytes arrive is not kept', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const upload = made(b, ASHA, FILE);
    const seen = { pulled: 0 };
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 50);
      b.pass(600);
      assert.equal(b.uploads.sweep(), 1);
      yield* pieces(FILE.subarray(50), 16, seen);
    }
    const got = await b.uploads.receive(upload.upload, upload.secret, slow(), FILE.byteLength);
    assert.equal(!got.ok && got.reason, 'not_found');
    assert.equal(seen.pulled, 1, 'the rest of the body was not read');
    assert.deepEqual(readdirSync(b.dir), []);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, false);
  });

  test('files that a previous run left in the directory are removed, and other files are not touched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    writeFileSync(join(dir, 'up_0123456789abcdef01234567.upload'), 'left behind');
    writeFileSync(join(dir, 'notes.txt'), 'not ours');
    bench({ dir });
    assert.deepEqual(readdirSync(dir), ['notes.txt']);
    assert.equal(readFileSync(join(dir, 'notes.txt'), 'utf8'), 'not ours');
  });

  test('clear removes everything', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    made(b, BEN, FILE);
    b.uploads.clear();
    assert.deepEqual(readdirSync(b.dir), []);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, false);
    assert.deepEqual(b.uploads.pending(BEN), { count: 0, bytes: 0 });
  });
});

describe('how much one user can have waiting', () => {
  test('the number of uploads is bounded for each user apart', async () => {
    const b = bench({ maxPending: 3 });
    const mine = [made(b, ASHA, FILE), made(b, ASHA, FILE), made(b, ASHA, FILE)];
    const fourth = b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE));
    assert.equal(!fourth.ok && fourth.reason, 'too_many');
    assert.match(!fourth.ok ? fourth.message : '', /3 uploads/);
    assert.equal(b.uploads.create(BEN, FILE.byteLength, hashOf(FILE)).ok, true, 'a different user is not affected');

    // Using one makes room for one.
    await b.uploads.receive(mine[0]!.upload, mine[0]!.secret, pieces(FILE), FILE.byteLength);
    assert.equal(b.uploads.consume(ASHA, mine[0]!.upload), true);
    assert.equal(b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE)).ok, true);
    assert.equal(b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE)).ok, false);
  });

  test('the total of the declared sizes is bounded for each user apart', () => {
    const b = bench({ maxBytes: 1000, maxPendingBytes: 2500, maxPending: 100 });
    const hash = hashOf(FILE);
    assert.equal(b.uploads.create(ASHA, 1000, hash).ok, true);
    assert.equal(b.uploads.create(ASHA, 1000, hash).ok, true);
    const third = b.uploads.create(ASHA, 501, hash);
    assert.equal(!third.ok && third.reason, 'too_many');
    assert.match(!third.ok ? third.message : '', /2000 bytes.*2500 bytes/);
    assert.equal(b.uploads.create(ASHA, 500, hash).ok, true);
    assert.deepEqual(b.uploads.pending(ASHA), { count: 3, bytes: 2500 });
    assert.equal(b.uploads.create(ASHA, 0, hashOf(new Uint8Array(0))).ok, true);
    assert.equal(b.uploads.create(BEN, 1000, hash).ok, true);
  });

  test('time makes room: what has expired no longer counts', () => {
    const b = bench({ maxPending: 2, lifetimeSeconds: 600 });
    made(b, ASHA, FILE);
    made(b, ASHA, FILE);
    assert.equal(b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE)).ok, false);
    b.pass(600);
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
    assert.equal(b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE)).ok, true);
    assert.equal(b.uploads.pending(ASHA).count, 1);
  });

  test('an upload that failed holds no bytes and gives way to a new one', async () => {
    const b = bench({ maxPending: 2, maxBytes: 5000, maxPendingBytes: 5000 });
    const failed = made(b, ASHA, FILE);
    await b.uploads.receive(failed.upload, failed.secret, pieces(FILE.subarray(0, 10)), FILE.byteLength);
    assert.deepEqual(b.uploads.pending(ASHA), { count: 1, bytes: 0 });
    made(b, ASHA, FILE);
    // Two records are held, one of them failed: the failed one is dropped for the new one.
    made(b, ASHA, FILE);
    const dropped = b.uploads.peek(ASHA, failed.upload);
    assert.equal(!dropped.ok && dropped.reason, 'unknown');
    assert.equal(b.uploads.create(ASHA, 1, hashOf(FILE)).ok, false);
  });
});

describe('over HTTP', () => {
  test('the body of a real PUT request is taken, and one with no length is refused', async () => {
    const b = bench();
    const server = createServer((req, res) => {
      const [, , id = '', secret = ''] = (req.url ?? '').split('/');
      const length = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
      void b.uploads.receive(id, secret, req, length).then(got => {
        if (!got.ok && got.status === null) return void res.destroy();
        // After a refusal the rest of the request is not wanted.
        res.writeHead(got.ok ? 204 : got.status!, got.ok ? {} : { 'Content-Type': 'text/plain', Connection: 'close' }).end(got.ok ? undefined : got.message);
      });
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const good = made(b, ASHA, FILE);
      const put = await fetch(`${origin}/u/${good.upload}/${good.secret}`, { method: 'PUT', body: Buffer.from(FILE) });
      assert.equal(put.status, 204);
      const got = b.uploads.peek(ASHA, good.upload);
      assert.deepEqual(got.ok && Buffer.from(got.bytes()), Buffer.from(FILE));
      assert.equal((await fetch(`${origin}/u/${good.upload}/${good.secret}`, { method: 'PUT', body: Buffer.from(FILE) })).status, 409);
      assert.equal((await fetch(`${origin}/u/${good.upload}/wrong`, { method: 'PUT', body: Buffer.from(FILE) })).status, 404);

      // A body with no Content-Length is refused before any of it is read, and the link stays good.
      const small = made(b, BEN, FILE.subarray(0, 64));
      const address = `${origin}/u/${small.upload}/${small.secret}`;
      const chunked = new ReadableStream<Uint8Array>({ start: controller => (controller.enqueue(FILE.subarray(0, 64)), controller.close()) });
      assert.equal((await fetch(address, { method: 'PUT', body: chunked, duplex: 'half' } as RequestInit)).status, 400);
      assert.ok(!existsSync(join(b.dir, `${small.upload}.upload`)));
      assert.equal((await fetch(address, { method: 'PUT', body: Buffer.from(FILE.subarray(0, 64)) })).status, 204);
    } finally {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
  });
});

// --- Review: hostile input of each kind -----------------------------------------

describe('review: the arguments of artifact_upload', () => {
  test('a size of "-0", which JSON can carry, is the size 0 and nothing else', async () => {
    const b = bench();
    const empty = new Uint8Array(0);
    const upload = b.uploads.create(ASHA, JSON.parse('-0'), hashOf(empty));
    assert.equal(upload.ok, true);
    if (!upload.ok) return;
    assert.deepEqual(await b.uploads.receive(upload.upload, upload.secret, pieces(empty), 0), { ok: true, size: 0 });
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.ok(got.ok && Object.is(got.size, 0));
    assert.ok(Object.is(b.uploads.pending(ASHA).bytes, 0));
  });

  test('a size in any form other than a plain whole number is refused', () => {
    const b = bench({ maxBytes: 1000 });
    const hash = hashOf(FILE);
    for (const size of [true, false, 10n, '0', '', ' ', new Number(5), [], [[5]], { valueOf: () => 5 }, -1e-7, 0.1, -Infinity, Number.MIN_VALUE, Symbol('5'), () => 5]) {
      const result = b.uploads.create(ASHA, size, hash);
      assert.equal(!result.ok && result.reason, 'invalid', String(typeof size));
    }
    // Each whole number above the limit, also one that is past the largest exact one.
    for (const size of [1001, 2 ** 31, 2 ** 32, Number.MAX_SAFE_INTEGER, 2 ** 53, 1e21, 1e300]) {
      const result = b.uploads.create(ASHA, size, hash);
      assert.equal(!result.ok && result.reason, 'too_large', String(size));
    }
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
  });

  test('a hash that only looks like 64 hexadecimal characters is refused', () => {
    const b = bench();
    const hash = hashOf(FILE);
    const fullWidth = hash.replace(/[0-9]/g, digit => String.fromCharCode(digit.charCodeAt(0) + 0xfee0));
    for (const value of [`${hash}\n`, `\n${hash}`, `${hash}\r`, `${hash}\u0000`, `${hash.slice(0, 63)}\n`, fullWidth, `0x${hash.slice(2)}`, hash.replace(/^./, 'A'), new String(hash), { toString: () => hash }, Buffer.from(hash), hash.split(''), `${hash}${hash}`, hash.slice(0, 32)]) {
      const result = b.uploads.create(ASHA, FILE.byteLength, value);
      assert.equal(!result.ok && result.reason, 'invalid', JSON.stringify(value).slice(0, 40));
    }
    assert.equal(b.uploads.pending(ASHA).count, 0);
  });

  test('a limit of 0 bytes permits only the empty file', () => {
    const b = bench({ maxBytes: 0 });
    assert.equal(b.uploads.create(ASHA, 0, hashOf(new Uint8Array(0))).ok, true);
    const one = b.uploads.create(ASHA, 1, hashOf(new Uint8Array(1)));
    assert.equal(!one.ok && one.reason, 'too_large');
  });

  test('a refusal has no identifier and no secret in it, and what is given holds nothing else', () => {
    const b = bench({ maxPending: 1 });
    const good = made(b, ASHA, FILE, 'https://home.example/a/1');
    assert.deepEqual(Object.keys(good).sort(), ['expires', 'ok', 'secret', 'upload']);
    const refused = b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE));
    assert.deepEqual(Object.keys(refused).sort(), ['message', 'ok', 'reason']);
    assert.ok(!JSON.stringify(refused).includes(good.upload) && !JSON.stringify(refused).includes(good.secret));
  });

  test('an upload cannot be made for nobody, and nobody cannot use one', async () => {
    const b = bench();
    for (const owner of [undefined, null, '', 7, {}, [], true]) {
      const result = b.uploads.create(owner as unknown as string, FILE.byteLength, hashOf(FILE));
      assert.equal(!result.ok && result.reason, 'invalid', String(owner));
      assert.match(!result.ok ? result.message : '', /Sign in/);
    }
    const upload = await sent(b, ASHA, FILE);
    for (const owner of [undefined, null, '', 7, {}, ['asha'], { toString: () => ASHA }]) {
      const got = b.uploads.peek(owner as unknown as string, upload.upload);
      assert.equal(!got.ok && got.reason, 'unknown', String(owner));
      assert.equal(b.uploads.consume(owner as unknown as string, upload.upload), false);
    }
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
  });

  test('users whose names differ only a little are different users', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    for (const owner of ['Asha', 'asha ', ' asha', 'asha\n', 'asha\u0000', 'ash', 'ashaa', 'aѕha', '__proto__', 'constructor', 'toString']) {
      const got = b.uploads.peek(owner, upload.upload);
      assert.equal(!got.ok && got.reason, 'unknown', JSON.stringify(owner));
      assert.equal(b.uploads.consume(owner, upload.upload), false);
      assert.deepEqual(b.uploads.pending(owner), { count: 0, bytes: 0 });
    }
    // A user with the name of a built-in property has uploads like every other user.
    const odd = await sent(b, '__proto__', FILE);
    assert.equal(b.uploads.peek('__proto__', odd.upload).ok, true);
    assert.equal(b.uploads.peek(ASHA, odd.upload).ok, false);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
  });
});

describe('review: the link', () => {
  test('an identifier or a secret that is nearly right is as wrong as any other, and no byte is read for it', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const seen = { pulled: 0 };
    const tries: [unknown, unknown][] = [
      [upload.upload.toUpperCase(), upload.secret], [`${upload.upload} `, upload.secret], [`${upload.upload}\n`, upload.secret], [`${upload.upload}\u0000`, upload.secret],
      [`${upload.upload}.upload`, upload.secret], [upload.upload.replace('up_', ''), upload.secret], [`./${upload.upload}`, upload.secret], [encodeURIComponent(upload.upload).replace('_', '%5F'), upload.secret],
      [[upload.upload], upload.secret], [{ toString: () => upload.upload }, upload.secret],
      [upload.upload, upload.secret.toLowerCase()], [upload.upload, `${upload.secret}\n`], [upload.upload, ` ${upload.secret}`], [upload.upload, `${upload.secret}=`], [upload.upload, `${upload.secret}\u0000`],
      [upload.upload, Buffer.from(upload.secret, 'base64url').toString('hex')], [upload.upload, Buffer.from(upload.secret, 'base64url').toString('base64')],
      [upload.upload, [upload.secret]], [upload.upload, { toString: () => upload.secret }], [upload.upload, 7], [upload.upload, 'x'.repeat(4 * 1024 * 1024)], [upload.upload, '\ud800'],
    ];
    for (const [identifier, secret] of tries) {
      const answer = await b.uploads.receive(identifier as string, secret as string, pieces(FILE, 16, seen), FILE.byteLength);
      assert.deepEqual([answer.ok, !answer.ok && answer.reason, !answer.ok && answer.status], [false, 'not_found', 404], JSON.stringify([identifier, secret]).slice(0, 80));
    }
    assert.equal(seen.pulled, 0);
    assert.deepEqual(readdirSync(b.dir), []);
    // The base64 form of the secret differs from the base64url form only when the secret has "-" or "_" in it; the link itself is still good.
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength)).ok, true);
  });

  test('the answer to a PUT never has the identifier, the secret, a path or the name of the user in it', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const answers = [
      await b.uploads.receive(upload.upload, 'wrong', pieces(FILE), FILE.byteLength),
      await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), 1),
      await b.uploads.receive(upload.upload, upload.secret, pieces(FILE.subarray(1)), FILE.byteLength),
      await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength),
    ];
    assert.deepEqual(answers.map(a => !a.ok && a.reason), ['not_found', 'wrong_length', 'incomplete', 'used']);
    for (const answer of answers) {
      const text = JSON.stringify(answer);
      assert.ok(!text.includes(upload.upload) && !text.includes(upload.secret) && !text.includes(b.dir) && !text.includes(ASHA), text);
      assert.deepEqual(Object.keys(answer).sort(), ['message', 'ok', 'reason', 'status']);
    }
  });

  test('each way a PUT can fail after its body was taken uses the link up', async () => {
    const fails: [string, (b: Bench, u: { upload: string; secret: string }) => Promise<unknown>][] = [
      ['too_long', (b, u) => b.uploads.receive(u.upload, u.secret, pieces(new Uint8Array(FILE.byteLength + 1)), FILE.byteLength)],
      ['incomplete', (b, u) => b.uploads.receive(u.upload, u.secret, pieces(FILE.subarray(0, 5)), FILE.byteLength)],
      ['wrong_hash', (b, u) => b.uploads.receive(u.upload, u.secret, pieces(FILE.slice().fill(9)), FILE.byteLength)],
      ['failed', async (b, u) => {
        rmSync(b.dir, { recursive: true, force: true });
        return b.uploads.receive(u.upload, u.secret, pieces(FILE), FILE.byteLength);
      }],
    ];
    for (const [reason, fail] of fails) {
      const b = bench();
      const upload = made(b, ASHA, FILE);
      const first = (await fail(b, upload)) as Awaited<ReturnType<Uploads['receive']>>;
      assert.equal(!first.ok && first.reason, reason);
      const seen = { pulled: 0 };
      const second = await b.uploads.receive(upload.upload, upload.secret, pieces(FILE, 16, seen), FILE.byteLength);
      assert.deepEqual([!second.ok && second.reason, !second.ok && second.status, seen.pulled], ['used', 409, 0], reason);
      assert.equal(b.uploads.peek(ASHA, upload.upload).ok, false, reason);
      assert.equal(b.uploads.consume(ASHA, upload.upload), false, reason);
    }
  });

  test('after the upload was used in a version, the link is refused', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    assert.equal(b.uploads.consume(ASHA, upload.upload), true);
    const seen = { pulled: 0 };
    const again = () => b.uploads.receive(upload.upload, upload.secret, pieces(FILE, 16, seen), FILE.byteLength);
    const used = await again();
    assert.deepEqual([!used.ok && used.reason, !used.ok && used.status], ['used', 409]);
    assert.equal(seen.pulled, 0);
    assert.deepEqual(readdirSync(b.dir), []);
    // Only the link still has an answer. The upload does not count, and nobody can use it.
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
    const peeked = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!peeked.ok && peeked.reason, 'unknown');
    assert.equal(b.uploads.consume(ASHA, upload.upload), false);
    b.pass(600);
    const expired = await again();
    assert.equal(!expired.ok && expired.status, 404, 'at its time the link is as if it were not there');
  });

  test('one piece that is larger than the whole declared size is not written', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE.subarray(0, 10));
    const seen = { pulled: 0 };
    let onDisk = -1;
    async function* huge(): AsyncGenerator<Uint8Array> {
      seen.pulled += 1;
      yield new Uint8Array(6 * 1024 * 1024);
      seen.pulled += 1;
    }
    const long = await b.uploads.receive(upload.upload, upload.secret, huge(), 10);
    onDisk = readdirSync(b.dir).length;
    assert.equal(!long.ok && long.reason, 'too_long');
    assert.equal(seen.pulled, 1);
    assert.equal(onDisk, 0);
  });

  test('exactly the declared bytes are taken: one more byte, in a piece of its own, is too many', async () => {
    const b = bench();
    const exact = made(b, ASHA, FILE);
    async function* withEmptyPieces(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(0);
      for await (const piece of pieces(FILE, 100)) {
        yield piece;
        yield Buffer.alloc(0);
      }
      yield new Uint8Array(0);
    }
    assert.deepEqual(await b.uploads.receive(exact.upload, exact.secret, withEmptyPieces(), FILE.byteLength), { ok: true, size: FILE.byteLength });

    const over = made(b, ASHA, FILE);
    async function* oneMore(): AsyncGenerator<Uint8Array> {
      yield* pieces(FILE, 100);
      yield new Uint8Array([0]);
    }
    const refused = await b.uploads.receive(over.upload, over.secret, oneMore(), FILE.byteLength);
    assert.equal(!refused.ok && refused.reason, 'too_long');
    assert.deepEqual(readdirSync(b.dir), [`${exact.upload}.upload`]);
  });

  test('a body that is not a stream of bytes gets an answer, not an exception, and leaves nothing on the disk', async () => {
    const kinds: unknown[] = ['text', 7, null, undefined, {}, [1, 2, 3], new ArrayBuffer(8), new DataView(new ArrayBuffer(8)), new Uint16Array(4), [new Uint8Array(4)]];
    for (const kind of kinds) {
      const b = bench();
      const upload = made(b, ASHA, new Uint8Array(8));
      async function* odd(): AsyncGenerator<Uint8Array> {
        yield kind as Uint8Array;
      }
      const got = await b.uploads.receive(upload.upload, upload.secret, odd(), 8);
      assert.equal(got.ok, false, String(kind));
      assert.deepEqual(readdirSync(b.dir), [], String(kind));
      assert.equal(b.uploads.peek(ASHA, upload.upload).ok, false);
    }
    const bodies: unknown[] = [
      null, undefined, 7, {}, 'text', [new Uint8Array(8)],
      { [Symbol.asyncIterator]: () => { throw new Error('no iterator'); } },
      { [Symbol.asyncIterator]: () => null },
      { [Symbol.asyncIterator]: () => ({ next: () => { throw new Error('no next'); } }) },
      { [Symbol.asyncIterator]: () => ({ next: async () => null }) },
      { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(null) }) },
    ];
    for (const body of bodies) {
      const b = bench();
      const upload = made(b, ASHA, new Uint8Array(8).fill(1));
      const got = await b.uploads.receive(upload.upload, upload.secret, body as AsyncIterable<Uint8Array>, 8);
      assert.equal(got.ok, false);
      assert.deepEqual(readdirSync(b.dir), []);
    }
  });

  test('a declared length in a form that is not the size is refused before a byte is read', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const seen = { pulled: 0 };
    for (const length of [undefined, null, `${FILE.byteLength}`, FILE.byteLength + 0.5, Infinity, -FILE.byteLength, 2 ** 53, [FILE.byteLength], true]) {
      const refused = await b.uploads.receive(upload.upload, upload.secret, pieces(FILE, 16, seen), length as unknown as number);
      assert.equal(!refused.ok && refused.reason, 'wrong_length', String(length));
    }
    assert.equal(seen.pulled, 0);
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength)).ok, true);
  });

  test('a declared size of 0 with the hash of a different file is refused, and so is a byte for it', async () => {
    const b = bench();
    const wrong = b.uploads.create(ASHA, 0, hashOf(FILE));
    assert.equal(wrong.ok, true);
    if (!wrong.ok) return;
    const got = await b.uploads.receive(wrong.upload, wrong.secret, pieces(new Uint8Array(0)), 0);
    assert.equal(!got.ok && got.reason, 'wrong_hash');
    const empty = made(b, ASHA, new Uint8Array(0));
    const long = await b.uploads.receive(empty.upload, empty.secret, pieces(new Uint8Array(1)), 0);
    assert.equal(!long.ok && long.reason, 'too_long');
    assert.deepEqual(readdirSync(b.dir), []);
  });

  test('a PUT whose sender goes silent is stopped at the time in "expires" also', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const upload = made(b, ASHA, FILE);
    b.pass(599.9);
    async function* silent(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 50);
      b.pass(0.1);
      await new Promise(() => {});
    }
    const got = await b.uploads.receive(upload.upload, upload.secret, silent(), FILE.byteLength);
    assert.deepEqual([!got.ok && got.reason, !got.ok && got.status], ['not_found', 404]);
    assert.deepEqual(readdirSync(b.dir), []);
  });

  test('a PUT that is still arriving at the time in "expires" is stopped there', async () => {
    const b = bench({ lifetimeSeconds: 600 });
    const upload = made(b, ASHA, FILE);
    const seen: { pulled: number; stopped?: boolean } = { pulled: 0 };
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 50);
      // Nothing sweeps: the time alone ends it.
      b.pass(600);
      yield* pieces(FILE.subarray(50), 16, seen);
    }
    const got = await b.uploads.receive(upload.upload, upload.secret, slow(), FILE.byteLength);
    assert.deepEqual([!got.ok && got.reason, !got.ok && got.status], ['not_found', 404]);
    assert.equal(seen.pulled, 1, 'the rest of the body was not read');
    assert.equal(seen.stopped, true);
    assert.deepEqual(readdirSync(b.dir), []);
    const after = b.uploads.peek(ASHA, upload.upload);
    assert.equal(!after.ok && after.reason, 'expired');
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
  });

  test('"expires" is a whole second, and the link is good up to that moment and not at it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    dirs.push(dir);
    let clock = START + 500;
    const uploads = new Uploads({ dir, maxBytes: 1024 * 1024, lifetimeSeconds: 600, now: () => new Date(clock) });
    const one = uploads.create(ASHA, FILE.byteLength, hashOf(FILE));
    const two = uploads.create(ASHA, FILE.byteLength, hashOf(FILE));
    assert.ok(one.ok && two.ok);
    if (!one.ok || !two.ok) return;
    // Never later than the lifetime allows: the half second is cut off, not added.
    assert.equal(one.expires, '2026-12-08T09:10:00Z');
    clock = Date.parse(one.expires) - 1;
    assert.equal((await uploads.receive(one.upload, one.secret, pieces(FILE), FILE.byteLength)).ok, true);
    assert.equal(uploads.peek(ASHA, one.upload).ok, true);
    clock = Date.parse(one.expires);
    const late = await uploads.receive(two.upload, two.secret, pieces(FILE), FILE.byteLength);
    assert.equal(!late.ok && late.reason, 'not_found');
    const used = uploads.peek(ASHA, one.upload);
    assert.equal(!used.ok && used.reason, 'expired');
    assert.equal(uploads.sweep(), 2);
    assert.deepEqual(readdirSync(dir), []);
  });

  test('a clock that goes back does not bring an upload back after it was removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    dirs.push(dir);
    let clock = START;
    const uploads = new Uploads({ dir, maxBytes: 1024 * 1024, lifetimeSeconds: 600, now: () => new Date(clock) });
    const upload = uploads.create(ASHA, FILE.byteLength, hashOf(FILE));
    assert.ok(upload.ok);
    if (!upload.ok) return;
    await uploads.receive(upload.upload, upload.secret, pieces(FILE), FILE.byteLength);
    clock = START + 600_000;
    assert.equal(uploads.sweep(), 1);
    clock = START;
    const got = uploads.peek(ASHA, upload.upload);
    assert.equal(!got.ok && got.reason, 'unknown');
    assert.deepEqual(readdirSync(dir), []);
  });
});

describe('review: the bytes on the disk', () => {
  test('a file that is gone, or that no longer has the declared size, is a refusal with a reason, not an exception', async () => {
    const b = bench({ maxBytes: 4096, maxPendingBytes: 4096 });
    const gone = await sent(b, ASHA, FILE);
    const first = b.uploads.peek(ASHA, gone.upload);
    assert.equal(first.ok, true);
    rmSync(join(b.dir, `${gone.upload}.upload`));
    const after = b.uploads.peek(ASHA, gone.upload);
    assert.equal(!after.ok && after.reason, 'failed');
    assert.match(!after.ok ? after.message : '', /artifact_upload again/);
    // The bytes are lost, so they no longer count against the user, and the upload cannot be consumed.
    assert.deepEqual(b.uploads.pending(ASHA), { count: 1, bytes: 0 });
    assert.equal(b.uploads.consume(ASHA, gone.upload), false);
    // A reader that was given out before the file went tells it in words, with no path of the home.
    assert.throws(() => first.ok && first.bytes(), (error: Error) => {
      assert.ok(!error.message.includes(b.dir) && !error.message.includes('ENOENT') && !error.message.includes(gone.upload), error.message);
      assert.match(error.message, /artifact_upload again/);
      return true;
    });

    for (const change of [(path: string) => writeFileSync(path, FILE.subarray(1)), (path: string) => writeFileSync(path, Buffer.concat([FILE, FILE])), (path: string) => writeFileSync(path, '')]) {
      const cut = await sent(b, ASHA, FILE);
      const reader = b.uploads.peek(ASHA, cut.upload);
      change(join(b.dir, `${cut.upload}.upload`));
      assert.throws(() => reader.ok && reader.bytes(), /no longer at this home/);
      const refused = b.uploads.peek(ASHA, cut.upload);
      assert.equal(!refused.ok && refused.reason, 'failed');
      assert.ok(!existsSync(join(b.dir, `${cut.upload}.upload`)), 'what was left of the file was removed');
    }
  });

  test('a reader that outlives its upload does not give the bytes of a later one', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    const reader = b.uploads.peek(ASHA, upload.upload);
    assert.equal(b.uploads.consume(ASHA, upload.upload), true);
    await sent(b, ASHA, FILE.slice().fill(5));
    assert.throws(() => reader.ok && reader.bytes(), /no longer at this home/);
  });

  test('each read gives a copy of its own', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(got.ok, true);
    if (!got.ok) return;
    const one = got.bytes();
    one.fill(0);
    assert.deepEqual(Buffer.from(got.bytes()), Buffer.from(FILE));
    assert.deepEqual(readFileSync(got.path), Buffer.from(FILE));
  });

  test('the file is for the home only, and what is given to the caller has no secret in it', async () => {
    const b = bench();
    const upload = await sent(b, ASHA, FILE);
    const got = b.uploads.peek(ASHA, upload.upload);
    assert.equal(got.ok, true);
    if (!got.ok) return;
    if (process.platform !== 'win32') assert.equal(statSync(got.path).mode & 0o077, 0);
    assert.ok(!JSON.stringify(got).includes(upload.secret));
    assert.deepEqual(Object.keys(got).sort(), ['artifact', 'bytes', 'ok', 'path', 'sha256', 'size', 'upload']);
    assert.equal(got.artifact, null);
  });

  test('only names of the exact form are cleaned at the start, and a name of that form that is a directory breaks nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    dirs.push(dir);
    // Each name has digits of its own: on a disk that does not tell upper case from lower case, two of them must not be one file.
    const keep = ['up_1123456789abcdef01234567.upload.bak', 'UP_2123456789abcdef01234567.upload', 'up_3123456789ABCDEF01234567.upload', 'up_4123456789abcdef0123456.upload', 'xup_5123456789abcdef01234567.upload', 'up_6123456789abcdef01234567.uploads', 'up_712345678-abcdef01234567.upload'];
    for (const name of keep) writeFileSync(join(dir, name), 'not ours');
    mkdirSync(join(dir, 'up_aaaaaaaaaaaaaaaaaaaaaaaa.upload'));
    writeFileSync(join(dir, 'up_bbbbbbbbbbbbbbbbbbbbbbbb.upload'), 'left behind');
    const b = bench({ dir });
    assert.deepEqual(readdirSync(dir).sort(), [...keep, 'up_aaaaaaaaaaaaaaaaaaaaaaaa.upload'].sort());
    assert.equal(b.uploads.create(ASHA, 1, hashOf(new Uint8Array(1))).ok, true);
  });

  test('a directory that does not exist yet is made, with each part of its path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    dirs.push(root);
    const b = bench({ dir: join(root, 'data', 'uploads') });
    const upload = await sent(b, ASHA, FILE);
    assert.equal(b.uploads.peek(ASHA, upload.upload).ok, true);
  });
});

describe('review: use and removal', () => {
  test('consume takes only an upload with bytes, of its own user, one time', async () => {
    const b = bench();
    const empty = made(b, ASHA, FILE);
    const failed = made(b, ASHA, FILE);
    await b.uploads.receive(failed.upload, failed.secret, pieces(FILE.subarray(1)), FILE.byteLength);
    const good = await sent(b, ASHA, FILE);
    assert.equal(b.uploads.consume(ASHA, empty.upload), false);
    assert.equal(b.uploads.consume(ASHA, failed.upload), false);
    assert.equal(b.uploads.consume(BEN, good.upload), false);
    assert.equal(b.uploads.consume(ASHA, good.secret), false);
    assert.equal(b.uploads.pending(ASHA).count, 3, 'nothing was removed by those');
    assert.equal(b.uploads.consume(ASHA, good.upload), true);
    assert.equal(b.uploads.consume(ASHA, good.upload), false);
    // The one that waits can still take its bytes.
    assert.equal((await b.uploads.receive(empty.upload, empty.secret, pieces(FILE), FILE.byteLength)).ok, true);
  });

  test('an upload cannot be consumed, or seen as ready, while its bytes arrive', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    const during: unknown[] = [];
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 50);
      during.push(b.uploads.consume(ASHA, upload.upload), b.uploads.peek(ASHA, upload.upload).ok, existsSync(join(b.dir, `${upload.upload}.upload`)));
      yield FILE.subarray(50);
    }
    assert.equal((await b.uploads.receive(upload.upload, upload.secret, slow(), FILE.byteLength)).ok, true);
    assert.deepEqual(during, [false, false, true]);
    assert.equal(b.uploads.consume(ASHA, upload.upload), true);
  });

  test('clear in the middle of a PUT leaves no file behind when the PUT ends', async () => {
    const b = bench();
    const upload = made(b, ASHA, FILE);
    async function* slow(): AsyncGenerator<Uint8Array> {
      yield FILE.subarray(0, 50);
      b.uploads.clear();
      yield FILE.subarray(50);
    }
    const got = await b.uploads.receive(upload.upload, upload.secret, slow(), FILE.byteLength);
    assert.equal(!got.ok && got.reason, 'not_found');
    assert.deepEqual(readdirSync(b.dir), []);
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
  });

  test('many PUTs at one time each land in their own upload', async () => {
    const b = bench({ maxPending: 60, maxBytes: 4096, maxPendingBytes: 60 * 4096 });
    const files = Array.from({ length: 50 }, (_, i) => new Uint8Array(1000 + i).fill(i));
    const uploads = files.map(file => made(b, i_owner(file), file));
    function i_owner(file: Uint8Array): string {
      return file.byteLength % 2 === 0 ? ASHA : BEN;
    }
    const answers = await Promise.all(uploads.map((upload, i) => b.uploads.receive(upload.upload, upload.secret, pieces(files[i]!, 97), files[i]!.byteLength)));
    assert.ok(answers.every(answer => answer.ok));
    for (const [i, upload] of uploads.entries()) {
      const got = b.uploads.peek(i_owner(files[i]!), upload.upload);
      assert.deepEqual(got.ok && Buffer.from(got.bytes()), Buffer.from(files[i]!), String(i));
      assert.equal(b.uploads.peek(i_owner(files[i]!) === ASHA ? BEN : ASHA, upload.upload).ok, false);
    }
    assert.equal(readdirSync(b.dir).length, 50);
    b.uploads.clear();
    assert.deepEqual(readdirSync(b.dir), []);
  });
});

describe('review: the bounds for one user', () => {
  test('uploads whose bytes arrived count like those that wait, until they are used or expire', async () => {
    const b = bench({ maxPending: 2, maxBytes: 4096, maxPendingBytes: 3 * FILE.byteLength, lifetimeSeconds: 600 });
    const one = await sent(b, ASHA, FILE);
    await sent(b, ASHA, FILE);
    const third = b.uploads.create(ASHA, 1, hashOf(new Uint8Array(1)));
    assert.equal(!third.ok && third.reason, 'too_many');
    assert.deepEqual(b.uploads.pending(ASHA), { count: 2, bytes: 2 * FILE.byteLength });
    assert.equal(b.uploads.consume(ASHA, one.upload), true);
    assert.equal(b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE)).ok, true);
    b.pass(600);
    assert.equal(b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE)).ok, true);
    assert.equal(readdirSync(b.dir).length, 0, 'asking for an upload removed what had expired, with its file');
  });

  test('without a number given, four files of the largest size can wait and a fifth cannot', () => {
    const b = bench({ maxBytes: 1000 });
    const hash = hashOf(FILE);
    for (let i = 0; i < 4; i += 1) assert.equal(b.uploads.create(ASHA, 1000, hash).ok, true);
    const fifth = b.uploads.create(ASHA, 1, hash);
    assert.equal(!fifth.ok && fifth.reason, 'too_many');
    assert.match(!fifth.ok ? fifth.message : '', /4000 bytes/);
  });

  test('a user cannot hold more by letting uploads fail: no more than the bound is ever kept', async () => {
    const b = bench({ maxPending: 5, maxBytes: 4096, maxPendingBytes: 5 * 4096 });
    for (let round = 0; round < 40; round += 1) {
      const upload = b.uploads.create(ASHA, FILE.byteLength, hashOf(FILE));
      if (!upload.ok) continue;
      if (round % 2 === 0) await b.uploads.receive(upload.upload, upload.secret, pieces(FILE.subarray(3)), FILE.byteLength);
      assert.ok(b.uploads.pending(ASHA).count <= 5);
      assert.ok(readdirSync(b.dir).length <= 5);
    }
    // Failed uploads gave way; those that wait hold every place.
    assert.equal(b.uploads.pending(ASHA).count, 5);
    const more = b.uploads.create(ASHA, 1, hashOf(new Uint8Array(1)));
    assert.equal(!more.ok && more.reason, 'too_many');
    assert.equal(b.uploads.create(BEN, 1, hashOf(new Uint8Array(1))).ok, true);
  });

  test('guesses of identifiers make no record', () => {
    const b = bench();
    for (let i = 0; i < 2000; i += 1) {
      b.uploads.peek(ASHA, `up_${i.toString(16).padStart(24, '0')}`);
      b.uploads.consume(ASHA, `up_${i.toString(16).padStart(24, '0')}`);
    }
    assert.deepEqual(b.uploads.pending(ASHA), { count: 0, bytes: 0 });
    assert.equal(b.uploads.sweep(), 0);
  });

  test('options in a form that is not a sensible whole number are a bug of the caller', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pa-uploads-'));
    dirs.push(dir);
    for (const options of [
      { maxBytes: NaN }, { maxBytes: Infinity }, { maxBytes: 1.5 }, { maxBytes: '100' }, { maxBytes: 2 ** 53 }, { maxBytes: undefined },
      { maxBytes: 100, lifetimeSeconds: 0 }, { maxBytes: 100, lifetimeSeconds: -5 }, { maxBytes: 100, lifetimeSeconds: 0.5 }, { maxBytes: 100, lifetimeSeconds: NaN },
      { maxBytes: 100, maxPending: 1.5 }, { maxBytes: 100, maxPending: -1 }, { maxBytes: 100, maxPendingBytes: 99 }, { maxBytes: 100, maxPendingBytes: Infinity },
      { maxBytes: 2 ** 52 },
    ]) {
      assert.throws(() => new Uploads({ dir, ...options } as unknown as UploadsOptions), TypeError, JSON.stringify(options));
    }
  });
});
