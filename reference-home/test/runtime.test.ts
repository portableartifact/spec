// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The page runtime: the storage, the closed method set, the two home tools,
// and the host script.
//
// The host script is code for a browser, and no test here runs it in one. It
// is checked as text, and it is run in a Node context against a small stand-in
// for the page (a frame, a document, fetch). That shows the logic of the
// script. It does not show what a real browser does with it.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import vm from 'node:vm';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv';
import {
  DEFAULT_MAX_KEYS,
  DEFAULT_RUNTIME_LIMITS,
  HOST_SCRIPT,
  HOST_SETTINGS_ID,
  RPC_INTERNAL_ERROR,
  RPC_INVALID_PARAMS,
  RPC_INVALID_REQUEST,
  RPC_METHOD_NOT_FOUND,
  RPC_RUNTIME_ERROR,
  RUNTIME_HEADER,
  RUNTIME_METHODS,
  RuntimeError,
  RuntimeStorage,
  artifactStorageRead,
  artifactStorageWrite,
  hostSettingsBlock,
  runtimeAnswer,
  runtimeCall,
  toRpcError,
} from '../src/runtime.ts';
import type { InitializeResult, RuntimeContext, RuntimeErrorCode, RuntimePerson, RuntimeRole, StorageCaller, StorageList, StorageValue } from '../src/runtime.ts';
import { SPEC_VERSION } from '../src/version.ts';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function newDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pa-runtime-'));
  dirs.push(dir);
  return dir;
}

const ARTIFACT = 'http://localhost:8787/a/1f2e3d4c5b6a7980';
const OTHER_ARTIFACT = 'http://localhost:8787/a/0000000000000001';

const person = (id: string, role: RuntimeRole | null): RuntimePerson => ({ id, role });
const asha = person('asha', 'owner');
const ben = person('ben', 'editor');
const vik = person('vik', 'viewer');
const guest = person('gus', null);

const as = (who: RuntimePerson | null, artifact = ARTIFACT): StorageCaller => ({ artifact, person: who });

/** Runs `run`, which must throw a RuntimeError with this code. Gives the error. */
function fails(run: () => unknown, code: RuntimeErrorCode | null): RuntimeError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof RuntimeError, `a RuntimeError, not: ${String(error)}`);
    assert.equal(error.code, code, error.message);
    assert.ok(error.message.length > 20, 'the message says what is wrong');
    return error;
  }
  assert.fail(`no error; "${String(code)}" was expected`);
}

/** Every file under a folder, as paths from that folder. */
function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).sort();
}

describe('RuntimeStorage: get, set, delete', () => {
  test('a key that is not there has no value and no revision', () => {
    const storage = new RuntimeStorage(newDir());
    assert.deepEqual(storage.get(as(asha), 'user', 'missing'), { value: null, revision: null });
    assert.deepEqual(storage.get(as(asha), 'shared', 'missing'), { value: null, revision: null });
  });

  test('set gives a revision, get gives the value and that revision, and each set gives a new revision', () => {
    const storage = new RuntimeStorage(newDir());
    const first = storage.set(as(asha), 'user', 'notes', { text: 'one', done: [1, 2, 3] });
    assert.equal(typeof first.revision, 'string');
    assert.deepEqual(storage.get(as(asha), 'user', 'notes'), { value: { text: 'one', done: [1, 2, 3] }, revision: first.revision });
    const second = storage.set(as(asha), 'user', 'notes', { text: 'one', done: [1, 2, 3] });
    assert.notEqual(second.revision, first.revision);
    assert.equal(storage.get(as(asha), 'user', 'notes').revision, second.revision);
  });

  test('a saved null is a value: it has a revision', () => {
    const storage = new RuntimeStorage(newDir());
    const { revision } = storage.set(as(asha), 'user', 'k', null);
    assert.deepEqual(storage.get(as(asha), 'user', 'k'), { value: null, revision });
  });

  test('each kind of JSON value comes back the same', () => {
    const storage = new RuntimeStorage(newDir());
    const values: unknown[] = [0, -1.5, 'text', '', true, false, [], {}, [[1, [2, [3]]]], { a: { b: { c: null } } }, 'line\nbreak \u2028 "quoted" \u{1F600}'];
    for (const [index, value] of values.entries()) {
      storage.set(as(asha), 'shared', `v${index}`, value);
      assert.deepEqual(storage.get(as(asha), 'shared', `v${index}`).value, value);
    }
  });

  test('"__proto__" is only a name, as a key and inside a value', () => {
    const storage = new RuntimeStorage(newDir());
    const value: unknown = JSON.parse('{"__proto__": {"polluted": true}, "constructor": 1}');
    storage.set(as(asha), 'user', '__proto__', value);
    storage.set(as(asha), 'user', 'constructor', 2);
    const got = storage.get(as(asha), 'user', '__proto__').value as Record<string, unknown>;
    assert.deepEqual(Object.keys(got).sort(), ['__proto__', 'constructor']);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.deepEqual(storage.list(as(asha), 'user').keys.map(k => k.key), ['__proto__', 'constructor']);
  });

  test('set with ifRevision: every case', () => {
    const storage = new RuntimeStorage(newDir());
    const who = as(asha);

    // null: the key must not be there.
    const created = storage.set(who, 'user', 'k', 1, null);
    const taken = fails(() => storage.set(who, 'user', 'k', 2, null), 'conflict');
    assert.equal(taken.extra['current_revision'], created.revision);
    assert.equal(storage.get(who, 'user', 'k').value, 1);

    // The current revision.
    const updated = storage.set(who, 'user', 'k', 2, created.revision);
    assert.equal(storage.get(who, 'user', 'k').value, 2);

    // A revision that is not the current one.
    const stale = fails(() => storage.set(who, 'user', 'k', 3, created.revision), 'conflict');
    assert.equal(stale.extra['current_revision'], updated.revision);
    assert.equal(storage.get(who, 'user', 'k').value, 2);

    // A revision, for a key that is not there.
    const gone = fails(() => storage.set(who, 'user', 'absent', 1, updated.revision), 'conflict');
    assert.equal(gone.extra['current_revision'], null);
    assert.deepEqual(storage.get(who, 'user', 'absent'), { value: null, revision: null });

    // Left out: no check, on a key that is there and on one that is not.
    storage.set(who, 'user', 'k', 4);
    storage.set(who, 'user', 'new', 1, undefined);
    assert.equal(storage.get(who, 'user', 'k').value, 4);
    assert.equal(storage.get(who, 'user', 'new').value, 1);

    // Not a revision and not null.
    for (const bad of [7, '', true, {}]) {
      fails(() => storage.set(who, 'user', 'k', 5, bad as unknown as string), 'invalid_request');
    }
    // A revision that the home never gave is one that does not match, however long it is.
    fails(() => storage.set(who, 'user', 'k', 5, 'x'.repeat(200)), 'conflict');
    assert.equal(storage.get(who, 'user', 'k').value, 4);
  });

  test('delete with ifRevision: every case', () => {
    const storage = new RuntimeStorage(newDir());
    const who = as(asha);

    // Left out: removes the key, and a key that is not there is not an error.
    storage.set(who, 'user', 'a', 1);
    storage.delete(who, 'user', 'a');
    assert.deepEqual(storage.get(who, 'user', 'a'), { value: null, revision: null });
    storage.delete(who, 'user', 'a');

    // The current revision.
    const b = storage.set(who, 'user', 'b', 1);
    storage.delete(who, 'user', 'b', b.revision);
    assert.equal(storage.get(who, 'user', 'b').revision, null);

    // A revision that is not the current one.
    const c1 = storage.set(who, 'user', 'c', 1);
    const c2 = storage.set(who, 'user', 'c', 2);
    const stale = fails(() => storage.delete(who, 'user', 'c', c1.revision), 'conflict');
    assert.equal(stale.extra['current_revision'], c2.revision);
    assert.equal(storage.get(who, 'user', 'c').value, 2);

    // A revision, for a key that is not there.
    fails(() => storage.delete(who, 'user', 'absent', c2.revision), 'conflict');

    // null: "the key must not be there".
    storage.delete(who, 'user', 'absent', null);
    fails(() => storage.delete(who, 'user', 'c', null), 'conflict');
    assert.equal(storage.get(who, 'user', 'c').value, 2);

    fails(() => storage.delete(who, 'user', 'c', 12 as unknown as string), 'invalid_request');
  });

  test('a revision of a key that was deleted does not match the key when it is made again', () => {
    const storage = new RuntimeStorage(newDir());
    const first = storage.set(as(asha), 'shared', 'k', 'same');
    storage.delete(as(asha), 'shared', 'k');
    storage.set(as(asha), 'shared', 'k', 'same');
    fails(() => storage.set(as(asha), 'shared', 'k', 'late', first.revision), 'conflict');
  });

  test('a value that is not JSON is refused', () => {
    const storage = new RuntimeStorage(newDir());
    const bad: unknown[] = [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, new Date(), new Map(), 10n, Symbol('s'), [1, undefined], { a: () => 1 }, [Number.NaN]];
    for (const value of bad) fails(() => storage.set(as(asha), 'user', 'k', value), 'invalid_request');
    assert.deepEqual(storage.list(as(asha), 'user').keys, []);
  });

  test('a value that is nested very deep is refused, and does not overflow the stack', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 10_000_000, maxTotalBytes: 20_000_000 } });
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    fails(() => storage.set(as(asha), 'user', 'k', deep), 'too_large');
    let fine: unknown = 1;
    for (let i = 0; i < 60; i += 1) fine = { next: fine };
    storage.set(as(asha), 'user', 'k', fine);
  });

  test('a key is plain text of a bounded length', () => {
    const storage = new RuntimeStorage(newDir());
    const who = as(asha);
    for (const key of ['', 'a\nb', 'tab\t', 'nul\u0000', 'del\u007f', 'c1\u0085', '\ud800 half', 5, null, undefined, ['a'], {}]) {
      fails(() => storage.set(who, 'user', key as string, 1), 'invalid_request');
      fails(() => storage.get(who, 'user', key as string), 'invalid_request');
      fails(() => storage.delete(who, 'user', key as string), 'invalid_request');
    }
    for (const key of ['a', 'with space', 'path/like:key.v2', 'ключ', '鍵', '\u{1F600}', ' ']) {
      storage.set(who, 'user', key, key);
      assert.equal(storage.get(who, 'user', key).value, key);
    }
  });

  test('the data is in files: a second storage on the same folder reads it', () => {
    const dir = newDir();
    const { revision } = new RuntimeStorage(dir).set(as(ben), 'shared', 'k', { n: 1 });
    assert.deepEqual(new RuntimeStorage(dir).get(as(vik), 'shared', 'k'), { value: { n: 1 }, revision });
  });

  test('no name from a caller is a file name, and no part file stays', () => {
    const dir = newDir();
    const storage = new RuntimeStorage(dir);
    const hostile = as(person('../../escape', 'editor'), '../../../etc/passwd');
    storage.set(hostile, 'user', '../../key', 1);
    storage.set(hostile, 'shared', '..', 2);
    assert.equal(storage.get(hostile, 'user', '../../key').value, 1);
    for (const file of filesUnder(dir)) {
      assert.match(file, /^(user-id\.key|[0-9a-f]{64}(\/(shared\.json|user(\/[0-9a-f]{64}\.json)?))?)$/, file);
    }
  });
});

describe('RuntimeStorage: limits', () => {
  test('the default limits are the ones the capability object gives', () => {
    assert.deepEqual(new RuntimeStorage(newDir()).limits, DEFAULT_RUNTIME_LIMITS);
    assert.throws(() => new RuntimeStorage(newDir(), { limits: { maxKeyBytes: 0 } }));
    assert.throws(() => new RuntimeStorage(newDir(), { limits: { maxValueBytes: 1.5 } }));
  });

  test('maxKeyBytes counts bytes of UTF-8', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxKeyBytes: 8 } });
    storage.set(as(asha), 'user', '12345678', 1);
    storage.set(as(asha), 'user', 'éééé', 1);
    for (const key of ['123456789', 'ééééé', '\u{1F600}\u{1F600}\u{1F600}']) {
      const error = fails(() => storage.set(as(asha), 'user', key, 1), 'too_large');
      assert.equal(error.extra['limit'], 'maxKeyBytes');
      assert.equal(error.extra['max'], 8);
      fails(() => storage.get(as(asha), 'user', key), 'too_large');
      fails(() => storage.delete(as(asha), 'user', key), 'too_large');
    }
    fails(() => storage.list(as(asha), 'user', { prefix: '123456789' }), 'too_large');
  });

  test('maxValueBytes counts bytes of the JSON text', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 10 } });
    storage.set(as(asha), 'user', 'k', '12345678');
    storage.set(as(asha), 'user', 'k', [1, 2, 3, 4]);
    for (const value of ['123456789', 'éééée', [1, 2, 3, 4, 5], { a: [1, 2, 3] }, new Array(1000).fill(0)]) {
      const error = fails(() => storage.set(as(asha), 'user', 'k', value), 'too_large');
      assert.equal(error.extra['limit'], 'maxValueBytes');
    }
    assert.deepEqual(storage.get(as(asha), 'user', 'k').value, [1, 2, 3, 4]);
  });

  test('maxTotalBytes counts each key and each value of one scope, and a refused write changes nothing', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxKeyBytes: 16, maxValueBytes: 100, maxTotalBytes: 30 } });
    const who = as(asha);
    // "a" + "1234567890" in quotes is 13 bytes.
    storage.set(who, 'user', 'a', '1234567890');
    storage.set(who, 'user', 'b', '1234567890');
    const error = fails(() => storage.set(who, 'user', 'c', '1234567890'), 'too_large');
    assert.equal(error.extra['limit'], 'maxTotalBytes');
    assert.equal(error.extra['max'], 30);
    assert.deepEqual(storage.list(who, 'user').keys.map(k => k.key), ['a', 'b']);

    // A new value for a key counts in place of the old one.
    storage.set(who, 'user', 'a', '0987654321');
    storage.set(who, 'user', 'a', '12345678901234');
    fails(() => storage.set(who, 'user', 'a', '123456789012345'), 'too_large');
    assert.equal(storage.get(who, 'user', 'a').value, '12345678901234');

    // A delete makes room.
    storage.delete(who, 'user', 'b');
    storage.set(who, 'user', 'c', '1234567890');
  });

  test('the total is for each person in the user scope, and apart for the shared scope and for each artifact', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxKeyBytes: 16, maxValueBytes: 100, maxTotalBytes: 20 } });
    const value = '1234567890';
    storage.set(as(asha), 'user', 'k', value);
    fails(() => storage.set(as(asha), 'user', 'k2', value), 'too_large');
    storage.set(as(ben), 'user', 'k', value);
    storage.set(as(asha), 'shared', 'k', value);
    fails(() => storage.set(as(ben), 'shared', 'k2', value), 'too_large');
    storage.set(as(asha, OTHER_ARTIFACT), 'user', 'k', value);
    storage.set(as(asha, OTHER_ARTIFACT), 'shared', 'k', value);
  });
});

describe('RuntimeStorage: who can do what', () => {
  function seeded(): RuntimeStorage {
    const storage = new RuntimeStorage(newDir());
    storage.set(as(asha), 'shared', 'board', 'shared by asha');
    storage.set(as(asha), 'user', 'mine', 'of asha');
    return storage;
  }

  test('a person who is not signed in reads and writes nothing: storage is not given to them', () => {
    const storage = seeded();
    const nobody = as(null);
    assert.equal(fails(() => storage.get(nobody, 'shared', 'board'), 'not_given').extra['reason'], 'sign_in_required');
    fails(() => storage.list(nobody, 'shared'), 'not_given');

    assert.equal(fails(() => storage.set(nobody, 'shared', 'board', 'x'), 'not_given').extra['reason'], 'sign_in_required');
    fails(() => storage.set(nobody, 'shared', 'new', 'x', null), 'not_given');
    fails(() => storage.delete(nobody, 'shared', 'board'), 'not_given');
    fails(() => storage.get(nobody, 'user', 'mine'), 'not_given');
    fails(() => storage.set(nobody, 'user', 'mine', 'x'), 'not_given');
    fails(() => storage.delete(nobody, 'user', 'mine'), 'not_given');
    fails(() => storage.list(nobody, 'user'), 'not_given');
    fails(() => storage.clearShared(nobody), 'forbidden');

    assert.equal(storage.get(as(asha), 'shared', 'board').value, 'shared by asha');
    assert.deepEqual(storage.list(as(asha), 'shared').keys.map(k => k.key), ['board']);
  });

  test('a signed-in person with no role has a user scope, reads the shared scope, and cannot change it', () => {
    const storage = seeded();
    const who = as(guest);
    storage.set(who, 'user', 'mine', 'of gus');
    assert.equal(storage.get(who, 'user', 'mine').value, 'of gus');
    storage.delete(who, 'user', 'mine');
    assert.equal(storage.get(who, 'shared', 'board').value, 'shared by asha');
    assert.equal(storage.list(who, 'shared').keys.length, 1);
    fails(() => storage.set(who, 'shared', 'board', 'x'), 'forbidden');
    fails(() => storage.delete(who, 'shared', 'board'), 'forbidden');
    fails(() => storage.clearShared(who), 'forbidden');
    assert.equal(storage.get(as(asha), 'shared', 'board').value, 'shared by asha');
  });

  test('a role that is not one of the three is no role', () => {
    const storage = seeded();
    const odd = as(person('odd', 'admin' as RuntimeRole));
    fails(() => storage.set(odd, 'shared', 'board', 'x'), 'forbidden');
  });

  test('a viewer, an editor and the owner each write and delete in the shared scope', () => {
    const storage = seeded();
    for (const who of [vik, ben, asha]) {
      storage.set(as(who), 'shared', `from-${who.id}`, who.id);
      storage.set(as(who), 'shared', 'board', `changed by ${who.id}`);
      assert.equal(storage.get(as(vik), 'shared', 'board').value, `changed by ${who.id}`);
      storage.delete(as(who), 'shared', `from-${who.id}`);
    }
    assert.deepEqual(storage.list(as(guest), 'shared').keys.map(k => k.key), ['board']);
  });

  test('the user scope is of one person: not the owner and not a different person reads or changes it', () => {
    const storage = seeded();
    storage.set(as(vik), 'user', 'mine', 'of vik');
    assert.equal(storage.get(as(asha), 'user', 'mine').value, 'of asha');
    assert.equal(storage.get(as(vik), 'user', 'mine').value, 'of vik');
    assert.deepEqual(storage.get(as(ben), 'user', 'mine'), { value: null, revision: null });
    assert.deepEqual(storage.list(as(ben), 'user').keys, []);

    // The owner writes "mine" and deletes it: the data of the viewer does not change.
    storage.set(as(asha), 'user', 'mine', 'asha again');
    storage.delete(as(asha), 'user', 'mine');
    assert.equal(storage.get(as(vik), 'user', 'mine').value, 'of vik');
  });

  test('the data of one artifact is not the data of a different artifact', () => {
    const storage = seeded();
    assert.deepEqual(storage.get(as(asha, OTHER_ARTIFACT), 'shared', 'board'), { value: null, revision: null });
    assert.deepEqual(storage.get(as(asha, OTHER_ARTIFACT), 'user', 'mine'), { value: null, revision: null });
    storage.set(as(asha, OTHER_ARTIFACT), 'shared', 'board', 'other');
    assert.equal(storage.get(as(asha), 'shared', 'board').value, 'shared by asha');
  });

  test('a scope that is not "user" or "shared" is refused', () => {
    const storage = seeded();
    for (const scope of ['', 'public', 'USER', '__proto__', null, undefined, 1]) {
      fails(() => storage.get(as(asha), scope as 'user', 'k'), 'invalid_request');
      fails(() => storage.set(as(asha), scope as 'user', 'k', 1), 'invalid_request');
    }
  });

  test('only the owner clears the shared data, and the data of each person stays', () => {
    const storage = seeded();
    storage.set(as(vik), 'user', 'mine', 'of vik');
    storage.set(as(asha, OTHER_ARTIFACT), 'shared', 'board', 'other');
    fails(() => storage.clearShared(as(ben)), 'forbidden');
    fails(() => storage.clearShared(as(vik)), 'forbidden');
    assert.equal(storage.get(as(asha), 'shared', 'board').value, 'shared by asha');

    storage.clearShared(as(asha));
    assert.deepEqual(storage.list(as(asha), 'shared').keys, []);
    assert.equal(storage.get(as(asha), 'user', 'mine').value, 'of asha');
    assert.equal(storage.get(as(vik), 'user', 'mine').value, 'of vik');
    assert.equal(storage.get(as(asha, OTHER_ARTIFACT), 'shared', 'board').value, 'other');
    storage.clearShared(as(asha));
  });

  test('removeArtifact removes the shared data and the data of each person, of that artifact only', () => {
    const dir = newDir();
    const storage = new RuntimeStorage(dir);
    storage.set(as(asha), 'shared', 'board', 1);
    storage.set(as(asha), 'user', 'mine', 1);
    storage.set(as(vik), 'user', 'mine', 1);
    storage.set(as(asha, OTHER_ARTIFACT), 'shared', 'board', 'other');
    const before = storage.userId(ARTIFACT, 'asha');

    storage.removeArtifact(ARTIFACT);
    assert.deepEqual(storage.list(as(asha), 'shared').keys, []);
    assert.deepEqual(storage.list(as(asha), 'user').keys, []);
    assert.deepEqual(storage.list(as(vik), 'user').keys, []);
    assert.equal(storage.get(as(asha, OTHER_ARTIFACT), 'shared', 'board').value, 'other');
    assert.equal(filesUnder(dir).filter(name => /^[0-9a-f]{64}$/.test(name)).length, 1);
    assert.equal(storage.userId(ARTIFACT, 'asha'), before);
    storage.removeArtifact(ARTIFACT);
  });
});

describe('RuntimeStorage: list', () => {
  function filled(count: number): RuntimeStorage {
    const storage = new RuntimeStorage(newDir());
    for (let i = count - 1; i >= 0; i -= 1) storage.set(as(asha), 'shared', `item:${String(i).padStart(3, '0')}`, i);
    return storage;
  }

  test('keys come in order with their revisions, in parts, and "next" is there only when more keys follow', () => {
    const storage = filled(25);
    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    for (;;) {
      const part: StorageList = storage.list(as(vik), 'shared', cursor === undefined ? { limit: 10 } : { limit: 10, cursor });
      sizes.push(part.keys.length);
      for (const item of part.keys) {
        seen.push(item.key);
        assert.equal(item.revision, storage.get(as(vik), 'shared', item.key).revision);
      }
      if (part.next === undefined) {
        assert.equal('next' in part, false);
        break;
      }
      cursor = part.next;
    }
    assert.deepEqual(sizes, [10, 10, 5]);
    assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => `item:${String(i).padStart(3, '0')}`));
  });

  test('a part that ends exactly at the last key has no "next"', () => {
    const storage = filled(20);
    const first = storage.list(as(asha), 'shared', { limit: 10 });
    assert.ok(first.next);
    const second = storage.list(as(asha), 'shared', { limit: 10, cursor: first.next });
    assert.equal(second.keys.length, 10);
    assert.equal(second.next, undefined);
  });

  test('the default part is 100 keys, and a limit above the maximum is lowered, not refused', () => {
    const storage = filled(120);
    const first = storage.list(as(asha), 'shared');
    assert.equal(first.keys.length, 100);
    assert.ok(first.next);
    assert.equal(storage.list(as(asha), 'shared', { limit: 1_000_000 }).keys.length, 120);
    assert.equal(storage.list(as(asha), 'shared', { limit: 1 }).keys.length, 1);
  });

  test('a prefix selects keys, also across parts', () => {
    const storage = new RuntimeStorage(newDir());
    for (const key of ['a:1', 'a:2', 'a:3', 'b:1', 'ab', 'A:1', 'a']) storage.set(as(asha), 'user', key, 1);
    assert.deepEqual(storage.list(as(asha), 'user', { prefix: 'a:' }).keys.map(k => k.key), ['a:1', 'a:2', 'a:3']);
    assert.deepEqual(storage.list(as(asha), 'user', { prefix: '' }).keys.length, 7);
    assert.deepEqual(storage.list(as(asha), 'user', { prefix: 'none' }), { keys: [] });
    const first = storage.list(as(asha), 'user', { prefix: 'a:', limit: 2 });
    assert.deepEqual(first.keys.map(k => k.key), ['a:1', 'a:2']);
    assert.ok(first.next);
    assert.deepEqual(storage.list(as(asha), 'user', { prefix: 'a:', limit: 2, cursor: first.next }), {
      keys: [{ key: 'a:3', revision: storage.get(as(asha), 'user', 'a:3').revision }],
    });
  });

  test('a key that is deleted or added between two parts does not break the list', () => {
    const storage = filled(6);
    const first = storage.list(as(asha), 'shared', { limit: 3 });
    assert.ok(first.next);
    storage.delete(as(asha), 'shared', 'item:002');
    storage.delete(as(asha), 'shared', 'item:003');
    storage.set(as(asha), 'shared', 'item:900', 1);
    assert.deepEqual(storage.list(as(asha), 'shared', { limit: 3, cursor: first.next }).keys.map(k => k.key), ['item:004', 'item:005', 'item:900']);
  });

  test('a bad cursor, limit or prefix is refused', () => {
    const storage = filled(3);
    for (const cursor of ['', 'not a cursor!', '====', 'AA', '\u0000', 'x'.repeat(5000), 5, null, {}]) {
      fails(() => storage.list(as(asha), 'shared', { cursor: cursor as string }), 'invalid_request');
    }
    for (const limit of [0, -1, 1.5, Number.NaN, '10', null, Number.POSITIVE_INFINITY]) {
      fails(() => storage.list(as(asha), 'shared', { limit: limit as number }), 'invalid_request');
    }
    for (const prefix of ['a\nb', 7, null, ['a']]) {
      fails(() => storage.list(as(asha), 'shared', { prefix: prefix as string }), 'invalid_request');
    }
  });
});

describe('RuntimeStorage: two requests at once', () => {
  test('of two sets that each say "the key must not be there", one succeeds and one is a conflict', async () => {
    const dir = newDir();
    // Two storage objects on one folder, as two requests in one process can have.
    const one = new RuntimeStorage(dir);
    const two = new RuntimeStorage(dir);
    const results = await Promise.allSettled([
      Promise.resolve().then(() => one.set(as(ben), 'shared', 'seat', 'ben', null)),
      Promise.resolve().then(() => two.set(as(vik), 'shared', 'seat', 'vik', null)),
    ]);
    const done = results.filter(r => r.status === 'fulfilled');
    const refused = results.filter(r => r.status === 'rejected');
    assert.equal(done.length, 1);
    assert.equal(refused.length, 1);
    const reason: unknown = (refused[0] as PromiseRejectedResult).reason;
    assert.ok(reason instanceof RuntimeError);
    assert.equal(reason.code, 'conflict');
    const winner = (done[0] as PromiseFulfilledResult<{ revision: string }>).value.revision;
    assert.equal(one.get(as(asha), 'shared', 'seat').revision, winner);
    assert.equal(reason.extra['current_revision'], winner);
  });

  test('of two sets with the same revision, one succeeds and one is a conflict', async () => {
    const storage = new RuntimeStorage(newDir());
    const { revision } = storage.set(as(asha), 'shared', 'count', 0);
    const add = async (who: RuntimePerson): Promise<{ revision: string }> => {
      await Promise.resolve();
      const now = storage.get(as(who), 'shared', 'count');
      assert.equal(now.revision, revision);
      await Promise.resolve();
      return storage.set(as(who), 'shared', 'count', (now.value as number) + 1, now.revision);
    };
    const results = await Promise.allSettled([add(ben), add(vik)]);
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(storage.get(as(asha), 'shared', 'count').value, 1);
  });

  test('many sets of different keys at once are all kept, and the file is whole', async () => {
    const dir = newDir();
    const storages = [new RuntimeStorage(dir), new RuntimeStorage(dir), new RuntimeStorage(dir)];
    await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        await Promise.resolve();
        storages[i % 3]!.set(as(i % 2 ? ben : vik), 'shared', `k${String(i).padStart(2, '0')}`, i);
      }),
    );
    const listed = storages[0]!.list(as(asha), 'shared').keys;
    assert.equal(listed.length, 60);
    const shared = filesUnder(dir).filter(name => name.endsWith('shared.json'));
    assert.equal(shared.length, 1);
    const onDisk = JSON.parse(readFileSync(join(dir, shared[0]!), 'utf8')) as { entries: unknown[] };
    assert.equal(onDisk.entries.length, 60);
    assert.equal(filesUnder(dir).some(name => name.endsWith('.part')), false);
  });
});

describe('the identifier of a person', () => {
  test('is the same for one person on one artifact, also after the home starts again', () => {
    const dir = newDir();
    const storage = new RuntimeStorage(dir);
    const id = storage.userId(ARTIFACT, 'asha');
    assert.equal(storage.userId(ARTIFACT, 'asha'), id);
    assert.equal(new RuntimeStorage(dir).userId(ARTIFACT, 'asha'), id);
  });

  test('is different on each other artifact and for each other person', () => {
    const storage = new RuntimeStorage(newDir());
    const ids = new Set([
      storage.userId(ARTIFACT, 'asha'),
      storage.userId(OTHER_ARTIFACT, 'asha'),
      storage.userId(ARTIFACT, 'ben'),
      storage.userId(OTHER_ARTIFACT, 'ben'),
      // The two parts cannot run together into the same input.
      storage.userId('a', 'bc'),
      storage.userId('ab', 'c'),
    ]);
    assert.equal(ids.size, 6);
  });

  test('is opaque: not an email address, and nothing of the name of the person is in it', () => {
    const storage = new RuntimeStorage(newDir());
    for (const name of ['asha@example.com', 'asha', 'Asha R.', 'a']) {
      const id = storage.userId(ARTIFACT, name);
      assert.match(id, /^u_[A-Za-z0-9_-]{24}$/);
      assert.equal(id.includes('@'), false);
      assert.equal(id.toLowerCase().includes('asha'), false);
    }
  });

  test('depends on a key that the home holds', () => {
    const one = new RuntimeStorage(newDir());
    const two = new RuntimeStorage(newDir());
    assert.notEqual(one.userId(ARTIFACT, 'asha'), two.userId(ARTIFACT, 'asha'));

    const secret = 'a secret for a test, not a real one';
    const fixed = new RuntimeStorage(newDir(), { secret });
    assert.equal(fixed.userId(ARTIFACT, 'asha'), new RuntimeStorage(newDir(), { secret }).userId(ARTIFACT, 'asha'));
    assert.notEqual(fixed.userId(ARTIFACT, 'asha'), new RuntimeStorage(newDir(), { secret: `${secret}!` }).userId(ARTIFACT, 'asha'));
    assert.throws(() => new RuntimeStorage(newDir(), { secret: 'short' }));
  });

  test('the key that the storage makes is not in any answer', () => {
    const dir = newDir();
    const storage = new RuntimeStorage(dir);
    const id = storage.userId(ARTIFACT, 'asha');
    const key = readFileSync(join(dir, 'user-id.key'), 'utf8');
    assert.ok(key.length >= 40);
    assert.equal(id.includes(key.slice(0, 12)), false);
  });
});

function contextFor(who: RuntimePerson | null, capabilities: string[] = ['storage'], storage = new RuntimeStorage(newDir())): RuntimeContext {
  return { storage, artifact: ARTIFACT, capabilities, person: who };
}

const init = (context: RuntimeContext, capabilities: unknown, specVersion: unknown = SPEC_VERSION): InitializeResult =>
  runtimeCall(context, 'artifact/initialize', { specVersion, capabilities }) as InitializeResult;

describe('runtimeCall: artifact/initialize', () => {
  test('gives storage when the version declares it, the page asks for it and the person is signed in', () => {
    const context = contextFor(vik);
    assert.deepEqual(init(context, ['storage']), {
      specVersion: SPEC_VERSION,
      capabilities: { model: null, storage: { ...DEFAULT_RUNTIME_LIMITS, maxKeys: DEFAULT_MAX_KEYS, scopes: ['user', 'shared'] } },
      reasons: {},
      user: { id: context.storage.userId(ARTIFACT, 'vik') },
    });
  });

  test('the limits in the capability object are the limits of the storage', () => {
    const limits = { maxKeyBytes: 10, maxValueBytes: 20, maxTotalBytes: 30 };
    const context = contextFor(asha, ['storage'], new RuntimeStorage(newDir(), { limits, maxKeys: 4 }));
    assert.deepEqual(init(context, ['storage']).capabilities.storage, { ...limits, maxKeys: 4, scopes: ['user', 'shared'] });
  });

  test('never gives model: the reason is not_supported, or not_declared when the version does not declare it', () => {
    for (const declared of [['model', 'storage'], ['storage'], []]) {
      const result = init(contextFor(asha, declared), ['model']);
      assert.equal(result.capabilities.model, null);
      assert.equal(result.capabilities.storage, null);
      assert.deepEqual(result.reasons, { model: declared.includes('model') ? 'not_supported' : 'not_declared' });
    }
  });

  test('does not give a capability that the page did not ask for, and gives no reason for it', () => {
    const result = init(contextFor(asha, ['storage', 'model']), []);
    assert.deepEqual(result.capabilities, { model: null, storage: null });
    assert.deepEqual(result.reasons, {});
    assert.ok(result.user);
  });

  test('does not give storage that the version does not declare', () => {
    const result = init(contextFor(asha, []), ['storage']);
    assert.equal(result.capabilities.storage, null);
    assert.deepEqual(result.reasons, { storage: 'not_declared' });
  });

  test('does not give storage to a person who is not signed in: sign_in_required, and no user', () => {
    const result = init(contextFor(null, ['storage', 'model']), ['storage', 'model']);
    assert.deepEqual(result.capabilities, { model: null, storage: null });
    assert.deepEqual(result.reasons, { storage: 'sign_in_required', model: 'not_supported' });
    assert.equal(result.user, null);
  });

  test('gives storage to a signed-in person who has no role', () => {
    const result = init(contextFor(guest), ['storage']);
    assert.ok(result.capabilities.storage);
    assert.deepEqual(result.reasons, {});
  });

  test('a name that this home does not know is not_supported', () => {
    const result = init(contextFor(asha, ['storage', 'com.example/camera']), ['com.example/camera', 'storage', 'storage']);
    assert.ok(result.capabilities.storage);
    assert.deepEqual(result.reasons, { 'com.example/camera': 'not_supported' });
  });

  test('the user identifier is the one of the storage: stable, and different on a different artifact', () => {
    const storage = new RuntimeStorage(newDir());
    const here = init(contextFor(asha, ['storage'], storage), []).user;
    const again = init(contextFor(asha, [], storage), ['storage']).user;
    const there = init({ ...contextFor(asha, ['storage'], storage), artifact: OTHER_ARTIFACT }, []).user;
    assert.deepEqual(here, again);
    assert.notEqual(here?.id, there?.id);
    assert.notEqual(here?.id, init(contextFor(ben, ['storage'], storage), []).user?.id);
  });

  test('answers with its own version of the specification', () => {
    assert.equal(init(contextFor(asha), [], '9.9').specVersion, SPEC_VERSION);
  });

  test('params that are not as the specification gives them are invalid_request', () => {
    const context = contextFor(asha);
    const bad: unknown[] = [
      undefined,
      null,
      'storage',
      [],
      {},
      { specVersion: SPEC_VERSION },
      { capabilities: ['storage'] },
      { specVersion: 2, capabilities: [] },
      { specVersion: 'latest', capabilities: [] },
      { specVersion: SPEC_VERSION, capabilities: 'storage' },
      { specVersion: SPEC_VERSION, capabilities: [1] },
      { specVersion: SPEC_VERSION, capabilities: ['Storage'] },
      { specVersion: SPEC_VERSION, capabilities: ['__proto__'] },
      { specVersion: SPEC_VERSION, capabilities: ['<img src=x>'] },
    ];
    for (const params of bad) {
      const error = fails(() => runtimeCall(context, 'artifact/initialize', params), 'invalid_request');
      assert.equal(error.rpcCode, RPC_INVALID_PARAMS);
    }
  });
});

describe('runtimeCall: storage and model', () => {
  test('storage/set, storage/get, storage/list and storage/delete give the results of the specification', () => {
    const context = contextFor(ben);
    const set = runtimeCall(context, 'storage/set', { scope: 'user', key: 'k', value: { a: 1 } }) as { revision: string };
    assert.deepEqual(Object.keys(set), ['revision']);
    assert.deepEqual(runtimeCall(context, 'storage/get', { scope: 'user', key: 'k' }), { value: { a: 1 }, revision: set.revision });
    assert.deepEqual(runtimeCall(context, 'storage/get', { scope: 'user', key: 'none' }), { value: null, revision: null });
    assert.deepEqual(runtimeCall(context, 'storage/list', { scope: 'user' }), { keys: [{ key: 'k', revision: set.revision }] });
    assert.deepEqual(runtimeCall(context, 'storage/delete', { scope: 'user', key: 'k', ifRevision: set.revision }), {});
    assert.deepEqual(runtimeCall(context, 'storage/list', { scope: 'user', prefix: '', limit: 5 }), { keys: [] });
  });

  test('storage/list gives "next", and takes it back as "cursor"', () => {
    const context = contextFor(ben);
    for (const key of ['a', 'b', 'c']) runtimeCall(context, 'storage/set', { scope: 'shared', key, value: 1 });
    const first = runtimeCall(context, 'storage/list', { scope: 'shared', limit: 2 }) as StorageList;
    assert.deepEqual(first.keys.map(k => k.key), ['a', 'b']);
    const second = runtimeCall(context, 'storage/list', { scope: 'shared', limit: 2, cursor: first.next }) as StorageList;
    assert.deepEqual(second.keys.map(k => k.key), ['c']);
    assert.equal(second.next, undefined);
  });

  test('ifRevision: a revision, null, and a mismatch that is the error conflict', () => {
    const context = contextFor(ben);
    const first = runtimeCall(context, 'storage/set', { scope: 'shared', key: 'k', value: 1, ifRevision: null }) as { revision: string };
    const taken = fails(() => runtimeCall(context, 'storage/set', { scope: 'shared', key: 'k', value: 2, ifRevision: null }), 'conflict');
    assert.deepEqual(toRpcError(taken).data, { code: 'conflict', current_revision: first.revision });
    assert.equal(toRpcError(taken).code, RPC_RUNTIME_ERROR);
    const second = runtimeCall(context, 'storage/set', { scope: 'shared', key: 'k', value: 2, ifRevision: first.revision }) as { revision: string };
    fails(() => runtimeCall(context, 'storage/set', { scope: 'shared', key: 'k', value: 3, ifRevision: first.revision }), 'conflict');
    fails(() => runtimeCall(context, 'storage/delete', { scope: 'shared', key: 'k', ifRevision: first.revision }), 'conflict');
    assert.deepEqual(runtimeCall(context, 'storage/delete', { scope: 'shared', key: 'k', ifRevision: second.revision }), {});
  });

  test('the scope rules apply to each kind of person', () => {
    const storage = new RuntimeStorage(newDir());
    runtimeCall(contextFor(vik, ['storage'], storage), 'storage/set', { scope: 'shared', key: 'votes', value: 3 });

    const nobody = contextFor(null, ['storage'], storage);
    fails(() => runtimeCall(nobody, 'storage/get', { scope: 'shared', key: 'votes' }), 'not_given');
    fails(() => runtimeCall(nobody, 'storage/list', { scope: 'shared' }), 'not_given');
    fails(() => runtimeCall(nobody, 'storage/set', { scope: 'shared', key: 'votes', value: 4 }), 'not_given');
    fails(() => runtimeCall(nobody, 'storage/delete', { scope: 'shared', key: 'votes' }), 'not_given');
    fails(() => runtimeCall(nobody, 'storage/get', { scope: 'user', key: 'k' }), 'not_given');
    fails(() => runtimeCall(nobody, 'storage/set', { scope: 'user', key: 'k', value: 1 }), 'not_given');
    fails(() => runtimeCall(nobody, 'storage/list', { scope: 'user' }), 'not_given');

    const noRole = contextFor(guest, ['storage'], storage);
    assert.equal((runtimeCall(noRole, 'storage/get', { scope: 'shared', key: 'votes' }) as StorageValue).value, 3);
    runtimeCall(noRole, 'storage/set', { scope: 'user', key: 'k', value: 1 });
    const forbidden = fails(() => runtimeCall(noRole, 'storage/set', { scope: 'shared', key: 'votes', value: 4 }), 'forbidden');
    assert.deepEqual(toRpcError(forbidden).data, { code: 'forbidden' });
    fails(() => runtimeCall(noRole, 'storage/delete', { scope: 'shared', key: 'votes' }), 'forbidden');

    // The owner does not read the user scope of a different person.
    assert.deepEqual(runtimeCall(contextFor(asha, ['storage'], storage), 'storage/get', { scope: 'user', key: 'k' }), { value: null, revision: null });
    assert.equal((runtimeCall(contextFor(asha, ['storage'], storage), 'storage/get', { scope: 'shared', key: 'votes' }) as StorageValue).value, 3);
  });

  test('each storage method is not_given when the shown version does not declare storage', () => {
    for (const declared of [[], ['model'], ['Storage'], ['com.example/storage']]) {
      const context = contextFor(asha, declared);
      const calls: [string, unknown][] = [
        ['storage/get', { scope: 'user', key: 'k' }],
        ['storage/set', { scope: 'user', key: 'k', value: 1 }],
        ['storage/delete', { scope: 'user', key: 'k' }],
        ['storage/list', { scope: 'user' }],
        // not_given comes before the check of the params.
        ['storage/get', { scope: 'nowhere' }],
      ];
      for (const [method, params] of calls) {
        const error = fails(() => runtimeCall(context, method, params), 'not_given');
        assert.deepEqual(toRpcError(error), { code: RPC_RUNTIME_ERROR, message: error.message, data: { code: 'not_given', reason: 'not_declared' } });
      }
    }
  });

  test('model/generate is not_given, whatever the artifact declares', () => {
    const params = { messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }] };
    for (const declared of [[], ['model'], ['model', 'storage']]) {
      const error = fails(() => runtimeCall(contextFor(asha, declared), 'model/generate', params), 'not_given');
      assert.equal(toRpcError(error).data?.code, 'not_given');
    }
    fails(() => runtimeCall(contextFor(null, ['model']), 'model/generate', undefined), 'not_given');
  });

  test('too_large for a key, a value and the total', () => {
    const limits = { maxKeyBytes: 4, maxValueBytes: 12, maxTotalBytes: 20 };
    const context = contextFor(asha, ['storage'], new RuntimeStorage(newDir(), { limits }));
    const key = fails(() => runtimeCall(context, 'storage/set', { scope: 'user', key: 'long key', value: 1 }), 'too_large');
    assert.deepEqual(toRpcError(key).data, { code: 'too_large', limit: 'maxKeyBytes', max: 4 });
    const value = fails(() => runtimeCall(context, 'storage/set', { scope: 'user', key: 'k', value: 'a long value' }), 'too_large');
    assert.deepEqual(toRpcError(value).data, { code: 'too_large', limit: 'maxValueBytes', max: 12 });
    runtimeCall(context, 'storage/set', { scope: 'user', key: 'a', value: '1234567890' });
    const total = fails(() => runtimeCall(context, 'storage/set', { scope: 'user', key: 'b', value: '1234567890' }), 'too_large');
    assert.deepEqual(toRpcError(total).data, { code: 'too_large', limit: 'maxTotalBytes', max: 20 });
  });

  test('invalid_request for params that are wrong', () => {
    const context = contextFor(asha);
    const calls: [string, unknown][] = [
      ['storage/get', undefined],
      ['storage/get', null],
      ['storage/get', 'k'],
      ['storage/get', ['user', 'k']],
      ['storage/get', {}],
      ['storage/get', { scope: 'user' }],
      ['storage/get', { scope: 'all', key: 'k' }],
      ['storage/get', { scope: 'user', key: 7 }],
      ['storage/get', { scope: 'user', key: '' }],
      ['storage/set', { scope: 'user', key: 'k' }],
      ['storage/set', { scope: 'user', value: 1 }],
      ['storage/set', { scope: 'user', key: 'k', value: 1, ifRevision: 5 }],
      ['storage/set', { scope: 'user', key: 'a\u0000b', value: 1 }],
      ['storage/delete', { scope: 'user' }],
      ['storage/delete', { scope: 'user', key: 'k', ifRevision: {} }],
      ['storage/list', { scope: 'user', limit: 0 }],
      ['storage/list', { scope: 'user', limit: '5' }],
      ['storage/list', { scope: 'user', cursor: '!' }],
      ['storage/list', { scope: 'user', prefix: 5 }],
      ['storage/list', {}],
    ];
    for (const [method, params] of calls) {
      const error = fails(() => runtimeCall(context, method, params), 'invalid_request');
      assert.deepEqual(toRpcError(error), { code: RPC_INVALID_PARAMS, message: error.message, data: { code: 'invalid_request' } });
    }
  });
});

describe('runtimeCall: the method set is closed', () => {
  test('the set is the six methods of the specification', () => {
    assert.deepEqual([...RUNTIME_METHODS].sort(), ['artifact/initialize', 'model/generate', 'storage/delete', 'storage/get', 'storage/list', 'storage/set']);
  });

  test('each other method is the JSON-RPC error -32601', () => {
    const context = contextFor(asha, ['storage', 'model']);
    const methods = [
      'tools/call',
      'tools/list',
      'resources/read',
      'ui/message',
      'ui/update-model-context',
      'sampling/createMessage',
      'initialize',
      'artifact/Initialize',
      'storage/clear',
      'storage/get ',
      'storage',
      '',
      'constructor',
      '__proto__',
      'toString',
      '<script>alert(1)</script>',
    ];
    for (const method of methods) {
      const error = fails(() => runtimeCall(context, method, { scope: 'user', key: 'k' }), null);
      const rpc = toRpcError(error);
      assert.equal(rpc.code, RPC_METHOD_NOT_FOUND);
      assert.equal(rpc.code, -32601);
      assert.equal('data' in rpc, false);
      // The name can be any text a page made: it is not in the answer.
      if (method.length > 12) assert.equal(rpc.message.includes(method), false);
    }
    for (const method of [undefined, null, 5, {}, ['storage/get']]) {
      fails(() => runtimeCall(context, method as unknown as string, {}), null);
    }
  });
});

describe('errors', () => {
  test('each code of the specification becomes a JSON-RPC error with data.code', () => {
    const codes: RuntimeErrorCode[] = ['not_given', 'denied', 'rate_limited', 'too_large', 'conflict', 'forbidden', 'invalid_request', 'invalid_output'];
    for (const code of codes) {
      const rpc = toRpcError(new RuntimeError(code, 'What is wrong, and what to do next.', { more: 1 }));
      assert.deepEqual(rpc, {
        code: code === 'invalid_request' ? RPC_INVALID_PARAMS : RPC_RUNTIME_ERROR,
        message: 'What is wrong, and what to do next.',
        data: { code, more: 1 },
      });
    }
  });

  test('extra data cannot replace data.code', () => {
    assert.equal(toRpcError(new RuntimeError('conflict', 'A message.', { code: 'not_a_code' })).data?.code, 'conflict');
  });

  test('a fault in the home becomes an internal error that says nothing of the inside', () => {
    const secret = '/Users/someone/data/runtime/abc.json';
    const thrown: unknown[] = [
      new Error(`ENOENT: no such file or directory, open '${secret}'`),
      new TypeError(`Cannot read properties of undefined (reading '${secret}')`),
      secret,
      { code: 'conflict', message: secret, data: { code: 'conflict' } },
      Object.assign(new Error(secret), { code: 'conflict', rpcCode: -32000 }),
      null,
      undefined,
      42,
    ];
    for (const value of thrown) {
      const rpc = toRpcError(value);
      assert.equal(rpc.code, RPC_INTERNAL_ERROR);
      assert.equal('data' in rpc, false);
      assert.equal(JSON.stringify(rpc).includes('someone'), false);
      assert.equal(rpc.message.includes('stack'), false);
    }
  });

  test('a damaged data file is a fault in the home, not an answer that shows the file', () => {
    const dir = newDir();
    const context = contextFor(asha, ['storage'], new RuntimeStorage(dir));
    runtimeCall(context, 'storage/set', { scope: 'shared', key: 'k', value: 1 });
    const file = filesUnder(dir).find(name => name.endsWith('shared.json'));
    assert.ok(file);
    for (const damage of ['{"entries": [', '[]', '{"entries": [{"key": 5}]}', 'null']) {
      writeFileSync(join(dir, file), damage);
      const calls: [string, unknown][] = [
        ['storage/get', { scope: 'shared', key: 'k' }],
        ['storage/set', { scope: 'shared', key: 'k', value: 2 }],
        ['storage/delete', { scope: 'shared', key: 'k' }],
        ['storage/list', { scope: 'shared' }],
      ];
      for (const [method, params] of calls) {
        const answer = runtimeAnswer(context, { method, params });
        assert.ok('error' in answer);
        assert.equal(answer.error.code, RPC_INTERNAL_ERROR);
        assert.equal('data' in answer.error, false);
        assert.equal(JSON.stringify(answer).includes(dir), false);
        assert.equal(JSON.stringify(answer).includes('shared.json'), false);
      }
      // The home does not write over a file that it cannot read.
      assert.equal(readFileSync(join(dir, file), 'utf8'), damage);
    }
    // The other scope is a different file, and still works.
    assert.deepEqual(runtimeAnswer(context, { method: 'storage/list', params: { scope: 'user' } }), { result: { keys: [] } });
  });

  test('a RuntimeError has the body of a failed tool call', () => {
    const error = new RuntimeError('conflict', 'A message.', { current_revision: 'r1' });
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { error: { code: 'conflict', message: 'A message.', current_revision: 'r1' } });
  });
});

describe('runtimeAnswer: the body for the POST of the host script', () => {
  test('gives { result } for a call that succeeds', () => {
    const context = contextFor(asha);
    const answer = runtimeAnswer(context, { method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: ['storage'] } });
    assert.ok('result' in answer);
    assert.equal((answer.result as InitializeResult).specVersion, SPEC_VERSION);
    assert.deepEqual(runtimeAnswer(context, { method: 'storage/list', params: { scope: 'user' } }), { result: { keys: [] } });
  });

  test('gives { error } and never throws', () => {
    const context = contextFor(asha, []);
    const notGiven = runtimeAnswer(context, { method: 'storage/get', params: { scope: 'user', key: 'k' } });
    assert.ok('error' in notGiven);
    assert.equal(notGiven.error.data?.code, 'not_given');
    const unknown = runtimeAnswer(context, { method: 'tools/call', params: {} });
    assert.ok('error' in unknown);
    assert.equal(unknown.error.code, RPC_METHOD_NOT_FOUND);
    const long = runtimeAnswer(context, { method: 'x'.repeat(65) });
    assert.ok('error' in long);
    assert.equal(long.error.code, RPC_METHOD_NOT_FOUND);
    for (const body of [undefined, null, 'text', 5, [], {}, { method: 5 }, { params: {} }]) {
      const answer = runtimeAnswer(context, body);
      assert.ok('error' in answer);
      assert.equal(answer.error.code, RPC_INVALID_REQUEST);
    }
    // A broken context is a fault in the home.
    const broken = runtimeAnswer({ ...contextFor(asha), storage: null as unknown as RuntimeStorage }, { method: 'storage/get', params: { scope: 'user', key: 'k' } });
    assert.ok('error' in broken);
    assert.equal(broken.error.code, RPC_INTERNAL_ERROR);
  });

  test('refuses a call with the identifier of a different person, and artifact/initialize gives the correct one', () => {
    const context = contextFor(asha);
    const other = context.storage.userId(ARTIFACT, 'ben');
    const params = { scope: 'user', key: 'k', value: 1 };
    for (const user of [other, null, 5, '']) {
      const answer = runtimeAnswer(context, { method: 'storage/set', params, user });
      assert.ok('error' in answer);
      assert.equal(answer.error.data?.code, 'forbidden');
    }
    assert.ok('result' in runtimeAnswer(context, { method: 'storage/set', params, user: context.storage.userId(ARTIFACT, 'asha') }));
    assert.ok('result' in runtimeAnswer(context, { method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] }, user: other }));
    // A person who signed out.
    const visitor = runtimeAnswer(contextFor(null), { method: 'storage/set', params, user: other });
    assert.ok('error' in visitor);
    assert.equal(visitor.error.data?.code, 'forbidden');
  });

  test('params left out are an empty object', () => {
    const answer = runtimeAnswer(contextFor(asha), { method: 'storage/list' });
    assert.ok('error' in answer);
    assert.equal(answer.error.data?.code, 'invalid_request');
  });
});

describe('the home tools artifact_storage_read and artifact_storage_write', () => {
  test('write saves, read gets one value or lists keys, and write deletes', () => {
    const context = contextFor(ben);
    const written = artifactStorageWrite(context, { id: ARTIFACT, scope: 'shared', key: 'k', value: { n: 1 } }) as { revision: string };
    assert.equal(typeof written.revision, 'string');
    assert.deepEqual(artifactStorageRead(context, { id: ARTIFACT, scope: 'shared', key: 'k' }), { value: { n: 1 }, revision: written.revision });
    assert.deepEqual(artifactStorageRead(context, { id: ARTIFACT, scope: 'shared' }), { keys: [{ key: 'k', revision: written.revision }] });
    assert.deepEqual(artifactStorageRead(context, { id: ARTIFACT, scope: 'shared', key: 'none' }), { value: null, revision: null });

    // The page in the frame of the home sees the same data.
    assert.deepEqual(runtimeCall(context, 'storage/get', { scope: 'shared', key: 'k' }), { value: { n: 1 }, revision: written.revision });

    assert.deepEqual(artifactStorageWrite(context, { id: ARTIFACT, scope: 'shared', key: 'k', delete: true, if_revision: written.revision }), {});
    assert.deepEqual(artifactStorageRead(context, { id: ARTIFACT, scope: 'shared' }), { keys: [] });
  });

  test('read lists with prefix, cursor and limit', () => {
    const context = contextFor(ben);
    for (const key of ['a:1', 'a:2', 'a:3', 'b:1']) artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key, value: 1 });
    const first = artifactStorageRead(context, { id: ARTIFACT, scope: 'user', prefix: 'a:', limit: 2 }) as StorageList;
    assert.deepEqual(first.keys.map(k => k.key), ['a:1', 'a:2']);
    const second = artifactStorageRead(context, { id: ARTIFACT, scope: 'user', prefix: 'a:', limit: 2, cursor: first.next }) as StorageList;
    assert.deepEqual(second.keys.map(k => k.key), ['a:3']);
    assert.equal(second.next, undefined);
  });

  test('if_revision is a revision, or null for "the key must not be there"', () => {
    const context = contextFor(ben);
    const first = artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 1, if_revision: null }) as { revision: string };
    fails(() => artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 2, if_revision: null }), 'conflict');
    const second = artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 2, if_revision: first.revision }) as { revision: string };
    fails(() => artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 3, if_revision: first.revision }), 'conflict');
    fails(() => artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', delete: true, if_revision: first.revision }), 'conflict');
    assert.deepEqual(artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', delete: true, if_revision: second.revision }), {});
    // "delete": false with a value is a write.
    artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 4, delete: false });
    assert.equal((artifactStorageRead(context, { id: ARTIFACT, scope: 'user', key: 'k' }) as StorageValue).value, 4);
  });

  test('the same rules as for a page: scopes, limits, and not_given without the declaration', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 8 } });
    artifactStorageWrite(contextFor(vik, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 1 });
    fails(() => artifactStorageWrite(contextFor(guest, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 2 }), 'forbidden');
    fails(() => artifactStorageWrite(contextFor(null, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 2 }), 'not_given');
    fails(() => artifactStorageRead(contextFor(null, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k' }), 'not_given');
    fails(() => artifactStorageRead(contextFor(null, ['storage'], storage), { id: ARTIFACT, scope: 'user', key: 'k' }), 'not_given');
    fails(() => artifactStorageWrite(contextFor(vik, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 'too long' }), 'too_large');
    fails(() => artifactStorageRead(contextFor(vik, [], storage), { id: ARTIFACT, scope: 'shared', key: 'k' }), 'not_given');
    fails(() => artifactStorageWrite(contextFor(vik, [], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 1 }), 'not_given');
  });

  test('arguments that are wrong are invalid_request', () => {
    const context = contextFor(ben);
    const reads: unknown[] = [
      undefined,
      null,
      'k',
      {},
      { scope: 'user', key: 'k' },
      { id: '', scope: 'user', key: 'k' },
      { id: 5, scope: 'user', key: 'k' },
      { id: ARTIFACT, key: 'k' },
      { id: ARTIFACT, scope: 'both', key: 'k' },
      { id: ARTIFACT, scope: 'user', key: 'k', prefix: 'k' },
      { id: ARTIFACT, scope: 'user', key: 'k', limit: 5 },
      { id: ARTIFACT, scope: 'user', key: 'k', cursor: 'abc' },
      { id: ARTIFACT, scope: 'user', key: 5 },
      { id: ARTIFACT, scope: 'user', limit: 0 },
    ];
    for (const args of reads) fails(() => artifactStorageRead(context, args), 'invalid_request');
    const writes: unknown[] = [
      undefined,
      {},
      { scope: 'user', key: 'k', value: 1 },
      { id: ARTIFACT, scope: 'user', key: 'k' },
      { id: ARTIFACT, scope: 'user', key: 'k', delete: false },
      { id: ARTIFACT, scope: 'user', key: 'k', value: 1, delete: true },
      { id: ARTIFACT, scope: 'user', key: 'k', delete: 'yes' },
      { id: ARTIFACT, scope: 'user', value: 1 },
      { id: ARTIFACT, scope: 'user', delete: true },
      { id: ARTIFACT, scope: 'user', key: 'k', value: 1, if_revision: 5 },
      { id: ARTIFACT, key: 'k', value: 1 },
    ];
    for (const args of writes) fails(() => artifactStorageWrite(context, args), 'invalid_request');
    assert.deepEqual(artifactStorageRead(context, { id: ARTIFACT, scope: 'user' }), { keys: [] });
  });
});

describe('hostSettingsBlock', () => {
  test('no character of a setting can end the script element', () => {
    const block = hostSettingsBlock({
      frame: 'artifact-frame',
      endpoint: '/a/abc/runtime?x=</script><script>alert(1)</script>&y=<!--',
      address: 'http://localhost:8787/a/abc',
      signIn: '/sign-in?return=%2Fa%2Fabc',
      capabilities: ['storage', '</script>'],
    });
    assert.ok(block.startsWith(`<script type="application/json" id="${HOST_SETTINGS_ID}">`));
    assert.ok(block.endsWith('</script>'));
    const json = block.slice(block.indexOf('>') + 1, -'</script>'.length);
    assert.equal(/[<>&]/.test(json), false);
    assert.deepEqual(JSON.parse(json), {
      frame: 'artifact-frame',
      endpoint: '/a/abc/runtime?x=</script><script>alert(1)</script>&y=<!--',
      address: 'http://localhost:8787/a/abc',
      signIn: '/sign-in?return=%2Fa%2Fabc',
      capabilities: ['storage', '</script>'],
    });
  });
});

// --- The host script ---

describe('HOST_SCRIPT, as text (not run in a browser)', () => {
  test('parses as JavaScript', () => {
    assert.doesNotThrow(() => new vm.Script(HOST_SCRIPT, { filename: 'host-script.js' }));
  });

  test('binds the channel by window identity, and never by origin', () => {
    assert.match(HOST_SCRIPT, /var source = element\.contentWindow;/);
    // The window is the binding: the same element with a different window is not the frame that asked.
    assert.match(HOST_SCRIPT, /if \(element !== frame \|\| view !== bound\) \{/);
    assert.match(HOST_SCRIPT, /if \(!source \|\| event\.source !== source\) return;/);
    // The check comes before anything of the message is read.
    assert.ok(HOST_SCRIPT.indexOf('event.source !== source') < HOST_SCRIPT.indexOf('event.data'));
    // No decision is made from the origin of a message.
    assert.equal(/event\.origin\s*[!=]=/.test(HOST_SCRIPT), false);
    assert.equal(/\.origin\s*===?\s*['"]null['"]/.test(HOST_SCRIPT), false);
    // An answer goes to the window that asked, and only while the frame shows that window.
    assert.match(HOST_SCRIPT, /if \(!target \|\| target !== request\.source\) return;/);
    assert.equal(HOST_SCRIPT.match(/\.postMessage\(/g)?.length, 1);
    assert.match(HOST_SCRIPT, /target\.postMessage\(message, '\*'\)/);
  });

  test('evaluates nothing and writes no markup', () => {
    for (const word of ['eval(', 'Function(', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'srcdoc', 'DOMParser', 'createContextualFragment', 'import(', 'javascript:']) {
      assert.equal(HOST_SCRIPT.includes(word), false, word);
    }
    // A timer gets a function, never text.
    for (const call of HOST_SCRIPT.match(/setTimeout\([^)]{0,20}/g) ?? []) assert.match(call, /^setTimeout\(function/);
  });

  test('can be put in a script element or served as a file', () => {
    assert.equal(/<\/script/i.test(HOST_SCRIPT), false);
    assert.equal(HOST_SCRIPT.includes('<!--'), false);
    assert.equal(HOST_SCRIPT.includes('`'), false);
    assert.equal(/\b(import|export|require)\b/.test(HOST_SCRIPT), false);
  });

  test('sends a same-origin POST with the cookie and the custom header', () => {
    assert.ok(HOST_SCRIPT.includes(`var HEADER = ${JSON.stringify(RUNTIME_HEADER)};`));
    assert.ok(HOST_SCRIPT.includes(`var SETTINGS_ID = ${JSON.stringify(HOST_SETTINGS_ID)};`));
    assert.match(HOST_SCRIPT, /method: 'POST'/);
    assert.match(HOST_SCRIPT, /mode: 'same-origin'/);
    assert.match(HOST_SCRIPT, /credentials: 'same-origin'/);
    assert.match(HOST_SCRIPT, /endpoint\.origin !== window\.location\.origin/);
  });

  test('the approval says who can read the data, and what the page can put in it', () => {
    assert.ok(HOST_SCRIPT.includes('The page can also put the private data that it keeps for you in the shared data.'));
    assert.ok(HOST_SCRIPT.includes('Each signed-in person who can open this artifact can read what the page saves.'));
  });
});

// A stand-in for the application page, with only what the script uses.

class FakeNode {
  readonly tagName: string;
  readonly children: FakeNode[] = [];
  readonly style: Record<string, string> = {};
  readonly attributes: Record<string, string> = {};
  readonly listeners: Record<string, (event: unknown) => void> = {};
  parent: FakeNode | null = null;
  textContent = '';
  className = '';
  href = '';
  rel = '';
  type = '';
  disabled = false;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get isConnected(): boolean {
    return this.tagName === 'BODY' || (this.parent?.isConnected ?? false);
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    const siblings = this.parent?.children;
    if (siblings) siblings.splice(siblings.indexOf(this), 1);
    this.parent = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners[type] = listener;
  }

  /** This node and each node under it. */
  all(): FakeNode[] {
    return [this, ...this.children.flatMap(child => child.all())];
  }

  text(): string {
    return this.all()
      .map(node => node.textContent)
      .join('');
  }
}

interface Posted {
  message: { jsonrpc: string; id: unknown; result?: unknown; error?: { code: number; message: string; data?: { code: string } } };
  target: string;
  /** The name of the stand-in window that got the message. */
  window: string;
}

interface FakeWindow {
  name: string;
  postMessage(message: Posted['message'], target: string): void;
}

interface FakeFrame {
  tagName: string;
  isConnected: boolean;
  contentWindow: FakeWindow | null;
  listeners: Record<string, (event: unknown) => void>;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

interface FetchCall {
  url: string;
  init: { method: string; mode: string; credentials: string; redirect: string; headers: Record<string, string>; body: string; signal: AbortSignal };
}

interface PageOptions {
  settings?: unknown;
  context?: RuntimeContext;
  /** In place of the home: the status and the body of each answer. */
  respond?: (call: FetchCall) => { status: number; body: unknown };
  saved?: Map<string, string>;
  /** The home never answers: a request ends only when the host stops it. */
  silent?: boolean;
}

const PAGE_ORIGIN = 'http://localhost:8787';
const SETTINGS = { frame: 'artifact-frame', endpoint: '/a/1f2e3d4c5b6a7980/runtime', address: ARTIFACT, signIn: '/sign-in?return=%2Fa%2F1f2e3d4c5b6a7980', capabilities: ['storage', 'model'] };

/** Runs HOST_SCRIPT in a new context with a stand-in page. The "home" is the real `runtimeAnswer`. */
function hostPage(options: PageOptions = {}) {
  const context = options.context ?? contextFor(ben, ['storage', 'model']);
  const posted: Posted[] = [];
  const fetches: FetchCall[] = [];
  const timers: (() => void)[] = [];
  const observers: (() => void)[] = [];
  const saved = options.saved ?? new Map<string, string>();
  const windowNamed = (name: string): FakeWindow => ({
    name,
    postMessage(message: Posted['message'], target: string): void {
      // What a real window does with a message: a copy, as structured clone makes.
      posted.push({ message: structuredClone(message), target, window: name });
    },
  });
  const frameFor = (view: FakeWindow): FakeFrame => ({
    tagName: 'IFRAME',
    isConnected: true,
    contentWindow: view,
    listeners: {},
    addEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners[type] = listener;
    },
  });
  const frameWindow = windowNamed('first');
  const frame = frameFor(frameWindow);
  // The element that the document gives for the id of the frame at this moment.
  let shown = frame;
  const body = new FakeNode('body');
  const listeners: Record<string, (event: unknown) => void> = {};
  const documentListeners: Record<string, (event: unknown) => void> = {};
  const document = {
    visibilityState: 'visible',
    body,
    documentElement: body,
    getElementById(id: string): unknown {
      if (id === HOST_SETTINGS_ID) return { textContent: JSON.stringify('settings' in options ? options.settings : SETTINGS) };
      if (id === 'artifact-frame') return shown.isConnected ? shown : null;
      return null;
    },
    createElement: (tag: string): FakeNode => new FakeNode(tag),
    addEventListener(type: string, listener: (event: unknown) => void): void {
      documentListeners[type] = listener;
    },
  };
  const window = {
    location: { href: `${PAGE_ORIGIN}/a/1f2e3d4c5b6a7980`, origin: PAGE_ORIGIN },
    addEventListener(type: string, listener: (event: unknown) => void): void {
      listeners[type] = listener;
    },
    AbortController,
    // Tells the script of each change in the page, as a browser does, but only when a test says so.
    MutationObserver: class {
      constructor(run: () => void) {
        observers.push(run);
      }
      observe(): void {}
    },
    setTimeout(run: () => void): number {
      timers.push(run);
      return timers.length;
    },
    localStorage: {
      getItem: (key: string): string | null => saved.get(key) ?? null,
      setItem: (key: string, value: string): void => void saved.set(key, value),
    },
    fetch(url: string, init: FetchCall['init']): Promise<unknown> {
      const call = { url, init };
      fetches.push(call);
      if (options.silent) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      const reply = options.respond ? options.respond(call) : { status: 200, body: runtimeAnswer(context, JSON.parse(init.body)) };
      return Promise.resolve({
        status: reply.status,
        ok: reply.status >= 200 && reply.status < 300,
        json: () => Promise.resolve(JSON.parse(JSON.stringify(reply.body))),
      });
    },
  };
  vm.runInNewContext(HOST_SCRIPT, { window, document, URL });
  const changed = (): void => observers.forEach(run => run());
  // The frame comes into the page after the script.
  changed();

  let nextId = 0;
  const page = {
    context,
    posted,
    fetches,
    saved,
    frame,
    frameWindow,
    document,
    body,
    windowNamed,
    /** The application takes the frame element out of the page and puts a new one, with a new window, in its place. */
    replaceFrame(name = 'second'): FakeWindow {
      shown.isConnected = false;
      const view = windowNamed(name);
      shown = frameFor(view);
      return view;
    },
    /** The browser tells the script that something in the page changed. */
    changed,
    /** The frame loaded a document. */
    load: (): void => shown.listeners['load']?.({}),
    /** The answers that one stand-in window got. */
    postedTo: (name: string): Posted['message'][] => posted.filter(item => item.window === name).map(item => item.message),
    /** Lets the promises of the script run. */
    settle: async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
    },
    /** A message event, as the browser gives it to the application page. */
    message(data: unknown, source: unknown = frameWindow, origin = 'null'): void {
      listeners['message']?.({ data, source, origin });
    },
    /** A request from the page in the frame. Gives the id. */
    send(method: string, params?: unknown): number {
      nextId += 1;
      page.message(params === undefined ? { jsonrpc: '2.0', id: nextId, method } : { jsonrpc: '2.0', id: nextId, method, params });
      return nextId;
    },
    /** A request, and the answer the frame got for it. */
    async call(method: string, params?: unknown): Promise<Posted['message']> {
      const id = page.send(method, params);
      await page.settle();
      const answer = page.answerTo(id);
      assert.ok(answer, `an answer to ${method}`);
      return answer;
    },
    answerTo: (id: unknown): Posted['message'] | undefined => posted.find(item => item.message.id === id)?.message,
    initialize: (capabilities: string[] = ['storage']): Promise<Posted['message']> =>
      page.call('artifact/initialize', { specVersion: SPEC_VERSION, capabilities }),
    runTimers(): void {
      for (const run of timers.splice(0)) run();
    },
    setVisibility(state: 'visible' | 'hidden'): void {
      document.visibilityState = state;
      documentListeners['visibilitychange']?.({});
    },
    buttons: (label: string): FakeNode[] => body.all().filter(node => node.tagName === 'BUTTON' && node.textContent === label),
    click(label: string, isTrusted = true): void {
      const button = page.buttons(label)[0];
      assert.ok(button, `a button "${label}"`);
      button.listeners['click']?.({ isTrusted });
    },
  };
  return page;
}

describe('HOST_SCRIPT, run against a stand-in page (not a browser)', () => {
  test('answers artifact/initialize from the frame window, through one POST to the home', async () => {
    const page = hostPage();
    const answer = await page.initialize(['storage']);
    assert.equal(answer.jsonrpc, '2.0');
    const result = answer.result as InitializeResult;
    assert.equal(result.specVersion, SPEC_VERSION);
    assert.ok(result.capabilities.storage);
    assert.equal(result.user?.id, page.context.storage.userId(ARTIFACT, 'ben'));

    assert.equal(page.fetches.length, 1);
    const call = page.fetches[0]!;
    assert.equal(call.url, `${PAGE_ORIGIN}/a/1f2e3d4c5b6a7980/runtime`);
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.mode, 'same-origin');
    assert.equal(call.init.credentials, 'same-origin');
    assert.equal(call.init.redirect, 'error');
    assert.equal(call.init.headers[RUNTIME_HEADER], '1');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(call.init.body), { method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: ['storage'] } });

    assert.equal(page.posted.length, 1);
    assert.equal(page.posted[0]!.target, '*');
  });

  test('ignores each window that is not the window in the artifact frame', async () => {
    const page = hostPage();
    const request = { jsonrpc: '2.0', id: 1, method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: ['storage'] } };
    const stranger = {
      postMessage(): void {
        assert.fail('an answer went to a window that is not the frame');
      },
    };
    // A different window, the application window itself, a window with the same shape, and no window.
    page.message(request, stranger);
    page.message(request, stranger, PAGE_ORIGIN);
    page.message(request, { ...page.frameWindow });
    page.message(request, null);
    // The same origin as the frame ("null") proves nothing.
    page.message(request, stranger, 'null');
    await page.settle();
    assert.equal(page.fetches.length, 0);
    assert.equal(page.posted.length, 0);

    // After that the frame is still served.
    assert.ok((await page.initialize()).result);
  });

  test('a frame with no window is not "the same window" as a message with no source', async () => {
    const page = hostPage();
    page.frame.contentWindow = null;
    page.message({ jsonrpc: '2.0', id: 1, method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] } }, null);
    await page.settle();
    assert.equal(page.fetches.length, 0);
  });

  test('accepts only JSON-RPC 2.0 requests', async () => {
    const page = hostPage();
    const ignored: unknown[] = [
      undefined,
      null,
      'storage/get',
      42,
      ['jsonrpc', '2.0'],
      {},
      // Not JSON-RPC at all: a message for a different listener.
      { id: 1, type: 'resize', height: 10 },
      // A notification: nothing to answer.
      { jsonrpc: '2.0', method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] } },
      { jsonrpc: '2.0', id: null, method: 'artifact/initialize' },
      { jsonrpc: '2.0', id: {}, method: 'artifact/initialize' },
      { jsonrpc: '2.0', id: Number.NaN, method: 'artifact/initialize' },
      // An answer, not a request.
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 1, error: { code: 1, message: 'x' } },
      { jsonrpc: '2.0', id: 1, method: 'artifact/initialize', result: {} },
    ];
    for (const data of ignored) page.message(data);
    await page.settle();
    assert.equal(page.fetches.length, 0);
    assert.equal(page.posted.length, 0);

    page.message({ jsonrpc: '2.0', id: 'a', method: 7 });
    page.message({ id: 'f', method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] } });
    page.message({ jsonrpc: '1.0', id: 'g', method: 'artifact/initialize' });
    page.message({ jsonrpc: 2, id: 'h', method: 'artifact/initialize' });
    page.message({ jsonrpc: '2.0', id: 'i' });
    page.message({ jsonrpc: '2.0', id: 'b', method: 'artifact/initialize', params: 'storage' });
    page.message({ jsonrpc: '2.0', id: 'c', method: 'artifact/initialize', params: ['storage'] });
    page.message({ jsonrpc: '2.0', id: 'd', method: 'artifact/initialize', params: null });
    page.message({ jsonrpc: '2.0', id: 'e', method: 'artifact/initialize', params: { n: 10n } });
    await page.settle();
    assert.equal(page.fetches.length, 0);
    for (const id of ['a', 'f', 'g', 'h', 'i']) {
      assert.equal(page.answerTo(id)?.error?.code, RPC_INVALID_REQUEST, id);
      assert.equal(page.answerTo(id)?.error?.data, undefined, id);
    }
    for (const id of ['b', 'c', 'd', 'e']) {
      assert.equal(page.answerTo(id)?.error?.code, RPC_INVALID_PARAMS);
      assert.equal(page.answerTo(id)?.error?.data?.code, 'invalid_request');
    }
  });

  test('answers a method outside the closed set with -32601, and does not send it to the home', async () => {
    const page = hostPage();
    await page.initialize(['storage', 'model']);
    const before = page.fetches.length;
    for (const method of ['tools/call', 'resources/read', 'ui/message', 'ui/update-model-context', 'sampling/createMessage', 'constructor', '__proto__', 'toString', 'storage/clear', 'x'.repeat(65), 'x'.repeat(100_000)]) {
      const answer = await page.call(method, { name: 'artifact_edit' });
      assert.equal(answer.error?.code, -32601);
      assert.equal(answer.result, undefined);
    }
    assert.equal(page.fetches.length, before);
  });

  test('a capability method before the page asked for the capability is not_given', async () => {
    const page = hostPage();
    const early = await page.call('storage/get', { scope: 'user', key: 'k' });
    assert.equal(early.error?.data?.code, 'not_given');
    assert.equal(page.fetches.length, 0);

    // The page asks for nothing: still not given.
    await page.initialize([]);
    assert.equal((await page.call('storage/get', { scope: 'user', key: 'k' })).error?.data?.code, 'not_given');
    assert.equal(page.fetches.length, 1);

    await page.initialize(['storage']);
    assert.deepEqual((await page.call('storage/get', { scope: 'user', key: 'k' })).result, { value: null, revision: null });
  });

  test('a capability that the shown version does not declare is not_given, also when the page asks', async () => {
    const page = hostPage({ settings: { ...SETTINGS, capabilities: [] }, context: contextFor(ben, []) });
    const answer = await page.initialize(['storage']);
    assert.equal((answer.result as InitializeResult).capabilities.storage, null);
    const before = page.fetches.length;
    assert.equal((await page.call('storage/set', { scope: 'user', key: 'k', value: 1 })).error?.data?.code, 'not_given');
    assert.equal(page.fetches.length, before);
    // Not declared: nothing is shown for it.
    assert.equal(page.body.text(), '');
  });

  test('user storage works with no approval, in the order the page sent the requests', async () => {
    const page = hostPage();
    await page.initialize();
    const set = page.send('storage/set', { scope: 'user', key: 'draft', value: { text: 'one' } });
    const get = page.send('storage/get', { scope: 'user', key: 'draft' });
    const list = page.send('storage/list', { scope: 'user' });
    const remove = page.send('storage/delete', { scope: 'user', key: 'draft' });
    const after = page.send('storage/get', { scope: 'user', key: 'draft' });
    await page.settle();
    const revision = (page.answerTo(set)?.result as { revision: string }).revision;
    assert.deepEqual(page.answerTo(get)?.result, { value: { text: 'one' }, revision });
    assert.deepEqual(page.answerTo(list)?.result, { keys: [{ key: 'draft', revision }] });
    assert.deepEqual(page.answerTo(remove)?.result, {});
    assert.deepEqual(page.answerTo(after)?.result, { value: null, revision: null });
    assert.equal(page.buttons('Allow').length, 0);
    // Answers come in the order of the requests.
    assert.deepEqual(page.posted.slice(1).map(item => item.message.id), [set, get, list, remove, after]);
  });

  test('an error of the home goes to the page as the JSON-RPC error', async () => {
    const page = hostPage();
    await page.initialize();
    await page.call('storage/set', { scope: 'user', key: 'k', value: 1 });
    const conflict = await page.call('storage/set', { scope: 'user', key: 'k', value: 2, ifRevision: null });
    assert.equal(conflict.error?.code, RPC_RUNTIME_ERROR);
    assert.equal(conflict.error?.data?.code, 'conflict');
    assert.equal((await page.call('storage/get', { scope: 'nowhere', key: 'k' })).error?.data?.code, 'invalid_request');
    await page.initialize(['storage', 'model']);
    assert.equal((await page.call('model/generate', { messages: [] })).error?.data?.code, 'not_given');
  });

  test('asks the person before the first shared write, and says who can read the data', async () => {
    const page = hostPage();
    await page.initialize();
    const fetchesBefore = page.fetches.length;

    // A read of the shared scope needs no approval.
    assert.deepEqual((await page.call('storage/get', { scope: 'shared', key: 'votes' })).result, { value: null, revision: null });
    assert.equal(page.buttons('Allow').length, 0);

    const first = page.send('storage/set', { scope: 'shared', key: 'votes', value: 1 });
    const second = page.send('storage/delete', { scope: 'shared', key: 'old' });
    // A request that needs no approval does not wait for the person.
    const other = page.send('storage/get', { scope: 'user', key: 'k' });
    await page.settle();
    assert.equal(page.answerTo(first), undefined);
    assert.equal(page.answerTo(second), undefined);
    assert.deepEqual(page.answerTo(other)?.result, { value: null, revision: null });
    assert.equal(page.fetches.length, fetchesBefore + 2);
    assert.equal(page.context.storage.get(as(ben), 'shared', 'votes').revision, null);

    assert.equal(page.buttons('Allow').length, 1);
    assert.equal(page.buttons('Do not allow').length, 1);
    assert.ok(page.body.text().includes('Each signed-in person who can open this artifact can read what the page saves.'));
    assert.ok(page.body.text().includes('The page can also put the private data that it keeps for you in the shared data.'));
    // The buttons do nothing at first.
    assert.equal(page.buttons('Allow')[0]!.disabled, true);
    assert.equal(page.buttons('Do not allow')[0]!.disabled, true);
    page.runTimers();
    assert.equal(page.buttons('Allow')[0]!.disabled, false);

    // A click that a script made is not the person.
    page.click('Allow', false);
    await page.settle();
    assert.equal(page.answerTo(first), undefined);

    page.click('Allow');
    await page.settle();
    assert.ok((page.answerTo(first)?.result as { revision: string }).revision);
    assert.deepEqual(page.answerTo(second)?.result, {});
    assert.equal(page.context.storage.get(as(ben), 'shared', 'votes').value, 1);
    assert.equal(page.buttons('Allow').length, 0);

    // The answer is kept for this artifact and this person: no second question.
    assert.ok((await page.call('storage/set', { scope: 'shared', key: 'votes', value: 2 })).result);
    assert.equal(page.buttons('Allow').length, 0);
    assert.equal(page.saved.size, 1);
    const [key, value] = [...page.saved][0]!;
    assert.ok(key.includes(ARTIFACT));
    assert.ok(key.includes(page.context.storage.userId(ARTIFACT, 'ben')));
    assert.equal(value, 'yes');
  });

  test('an approval that was kept is used the next time, for that person and that artifact only', async () => {
    const storage = new RuntimeStorage(newDir());
    const first = hostPage({ context: contextFor(ben, ['storage'], storage) });
    await first.initialize();
    first.send('storage/set', { scope: 'shared', key: 'k', value: 1 });
    await first.settle();
    first.runTimers();
    first.click('Allow');
    await first.settle();

    const again = hostPage({ context: contextFor(ben, ['storage'], storage), saved: first.saved });
    await again.initialize();
    assert.ok((await again.call('storage/set', { scope: 'shared', key: 'k', value: 2 })).result);
    assert.equal(again.buttons('Allow').length, 0);

    // A different person in the same browser is asked.
    const other = hostPage({ context: contextFor(vik, ['storage'], storage), saved: first.saved });
    await other.initialize();
    other.send('storage/set', { scope: 'shared', key: 'k', value: 3 });
    await other.settle();
    assert.equal(other.buttons('Allow').length, 1);

    // The same person on a different artifact is asked.
    const elsewhere = hostPage({
      context: { ...contextFor(ben, ['storage'], storage), artifact: OTHER_ARTIFACT },
      settings: { ...SETTINGS, address: OTHER_ARTIFACT },
      saved: first.saved,
    });
    await elsewhere.initialize();
    elsewhere.send('storage/set', { scope: 'shared', key: 'k', value: 4 });
    await elsewhere.settle();
    assert.equal(elsewhere.buttons('Allow').length, 1);
  });

  test('a refusal is the error denied, the home gets no write, and the page cannot ask again in this visit', async () => {
    const page = hostPage();
    await page.initialize();
    const first = page.send('storage/set', { scope: 'shared', key: 'votes', value: 1 });
    const second = page.send('storage/delete', { scope: 'shared', key: 'votes' });
    await page.settle();
    const fetchesBefore = page.fetches.length;
    page.runTimers();
    page.click('Do not allow');
    await page.settle();
    for (const id of [first, second]) {
      assert.equal(page.answerTo(id)?.error?.code, RPC_RUNTIME_ERROR);
      assert.equal(page.answerTo(id)?.error?.data?.code, 'denied');
    }
    assert.equal(page.fetches.length, fetchesBefore);
    assert.equal(page.buttons('Allow').length, 0);

    const again = await page.call('storage/set', { scope: 'shared', key: 'votes', value: 1 });
    assert.equal(again.error?.data?.code, 'denied');
    assert.equal(page.buttons('Allow').length, 0);
    assert.equal(page.fetches.length, fetchesBefore);
    assert.equal(page.saved.size, 0);

    // The user scope and a shared read still work.
    assert.ok((await page.call('storage/set', { scope: 'user', key: 'k', value: 1 })).result);
    assert.ok((await page.call('storage/get', { scope: 'shared', key: 'votes' })).result);
  });

  test('a person who is not signed in is not asked: the home refuses the shared write', async () => {
    const storage = new RuntimeStorage(newDir());
    storage.set(as(asha), 'shared', 'votes', 7);
    const page = hostPage({ context: contextFor(null, ['storage'], storage), settings: { ...SETTINGS, capabilities: ['storage'] } });
    const answer = await page.initialize();
    assert.equal((answer.result as InitializeResult).capabilities.storage, null);
    assert.equal((answer.result as InitializeResult).user, null);
    assert.equal((await page.call('storage/set', { scope: 'shared', key: 'votes', value: 8 })).error?.data?.code, 'not_given');
    assert.equal(page.buttons('Allow').length, 0);
    assert.equal((await page.call('storage/get', { scope: 'user', key: 'k' })).error?.data?.code, 'not_given');
    // Storage is not given, and no call of it says something else.
    assert.equal((await page.call('storage/get', { scope: 'shared', key: 'votes' })).error?.data?.code, 'not_given');

    // Storage is declared, the page asked for it, and it is not given: the person can sign in from here.
    const links = page.body.all().filter(node => node.tagName === 'A');
    assert.equal(links.length, 1);
    assert.equal(links[0]!.href, `${PAGE_ORIGIN}/sign-in?return=%2Fa%2F1f2e3d4c5b6a7980`);
    assert.ok(page.body.text().includes('Sign in'));
  });

  test('says that a declared capability is not given, one time, with no link', async () => {
    const page = hostPage();
    const notices = () => page.body.all().filter(node => node.attributes['role'] === 'status');
    await page.initialize(['storage', 'model', 'com.example/camera']);
    // "model" is declared and not given. "storage" is given. The third name is not declared.
    assert.equal(notices().length, 1);
    assert.match(page.body.text(), /asked for "model".*This home does not provide it\./);
    assert.equal(page.body.text().includes('camera'), false);
    // The person is at the address of the artifact, so a link to it goes nowhere.
    assert.equal(page.body.all().some(node => node.tagName === 'A'), false);

    // One notice for each capability, however many times the page asks.
    await page.initialize(['storage', 'model']);
    await page.initialize(['model']);
    assert.equal(notices().length, 1);

    page.click('Close');
    assert.equal(notices().length, 0);
  });

  test('a person who is not signed in gets a link to the sign-in page, which comes back to this page', async () => {
    const page = hostPage({ context: contextFor(null, ['storage', 'model']) });
    assert.deepEqual((await page.initialize(['storage', 'model'])).result, { specVersion: SPEC_VERSION, capabilities: { model: null, storage: null }, reasons: { storage: 'sign_in_required', model: 'not_supported' }, user: null });
    const links = page.body.all().filter(node => node.tagName === 'A');
    assert.deepEqual(links.map(link => link.href), [`${PAGE_ORIGIN}/sign-in?return=%2Fa%2F1f2e3d4c5b6a7980`]);
    assert.match(page.body.text(), /asked for "storage".*Sign in to this home/);
  });

  test('nothing from a message becomes part of the page', async () => {
    const page = hostPage();
    const markup = '<img src=x onerror=alert(1)>';
    // The home refuses a capability name that is not a name. The page then asks in the correct form.
    assert.equal((await page.initialize(['storage', markup])).error?.data?.code, 'invalid_request');
    await page.initialize(['storage', 'model']);
    await page.call(markup, { [markup]: markup });
    page.message({ jsonrpc: '2.0', id: markup, method: markup, params: { scope: markup } });
    page.send('storage/set', { scope: 'shared', key: markup, value: markup });
    await page.settle();
    assert.ok(page.buttons('Allow').length === 1);
    for (const node of page.body.all()) {
      assert.equal(node.textContent.includes('<img'), false);
      assert.equal(node.textContent.includes('onerror'), false);
      assert.equal(Object.values(node.attributes).some(value => value.includes('onerror')), false);
    }
  });

  test('a request that is too large is too_large, and does not go to the home', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    const answer = await page.call('storage/set', { scope: 'user', key: 'k', value: 'x'.repeat(500_000) });
    assert.equal(answer.error?.data?.code, 'too_large');
    assert.equal(page.fetches.length, before);
  });

  /** Lets the script serve all that waits, one request after the other, and gives the one answer to each id. */
  async function answersTo(page: ReturnType<typeof hostPage>, ids: number[]): Promise<Posted['message'][]> {
    for (let i = 0; i < 200 && ids.some(id => !page.answerTo(id)); i += 1) await page.settle();
    return ids.map(id => {
      const answers = page.posted.filter(item => item.message.id === id);
      assert.equal(answers.length, 1, `request ${id} has one answer`);
      return answers[0]!.message;
    });
  }

  test('a page can read some hundreds of keys at the same time', async () => {
    const page = hostPage();
    await page.initialize();
    const ids = Array.from({ length: 500 }, (_, i) => page.send('storage/get', { scope: 'user', key: `k${i}` }));
    for (const answer of await answersTo(page, ids)) assert.ok(answer.result);
  });

  test('a flood: each request gets one answer, the requests above the limit get rate_limited, and few reach the home', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    const gets = Array.from({ length: 2000 }, () => page.send('storage/get', { scope: 'user', key: 'k' }));
    const unknown = Array.from({ length: 2000 }, () => page.send('tools/call', {}));
    const answers = await answersTo(page, gets);
    const limited = answers.filter(answer => answer.error?.data?.code === 'rate_limited');
    assert.ok(limited.length >= 1400);
    assert.equal(answers.filter(answer => answer.result).length + limited.length, 2000);
    assert.ok(page.fetches.length - before <= 600, `${page.fetches.length - before} requests reached the home`);
    for (const answer of await answersTo(page, unknown)) assert.equal(answer.error?.code, RPC_METHOD_NOT_FOUND);
  });

  test('large requests that wait have a limit on their size together, and each one gets an answer', async () => {
    const page = hostPage();
    await page.initialize();
    const ids = Array.from({ length: 50 }, (_, i) => page.send('storage/set', { scope: 'user', key: `k${i}`, value: 'x'.repeat(399_000) }));
    const codes = (await answersTo(page, ids)).map(answer => answer.error?.data?.code);
    assert.equal(codes.filter(code => code === 'rate_limited').length, 50 - 33);
    assert.equal(codes.filter(code => code === 'too_large').length, 33, 'the home refuses the value');
  });

  test('storage works while the window is hidden', async () => {
    const page = hostPage();
    page.setVisibility('hidden');
    assert.ok((await page.initialize()).result);
    const { revision } = (await page.call('storage/set', { scope: 'user', key: 'k', value: 'saved in the background' })).result as { revision: string };
    assert.deepEqual((await page.call('storage/get', { scope: 'user', key: 'k' })).result, { value: 'saved in the background', revision });
    assert.ok((await page.call('storage/list', { scope: 'shared' })).result);
  });

  test('when the frame is removed, nothing more is answered, also not a request that was on its way', async () => {
    const page = hostPage();
    await page.initialize();
    const posted = page.posted.length;

    const onItsWay = page.send('storage/set', { scope: 'user', key: 'k', value: 1 });
    page.frame.isConnected = false;
    await page.settle();
    assert.equal(page.answerTo(onItsWay), undefined);

    page.send('storage/get', { scope: 'user', key: 'k' });
    page.send('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'] });
    await page.settle();
    assert.equal(page.posted.length, posted);
    assert.equal(page.fetches.length, 2);
  });

  test('when the frame is removed, the host stops the request that is on its way and drops each other one at once', async () => {
    const page = hostPage({ silent: true });
    page.send('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'] });
    page.send('storage/set', { scope: 'user', key: 'k', value: 1 });
    await page.settle();
    assert.equal(page.fetches.length, 1);
    assert.equal(page.fetches[0]!.init.signal.aborted, false);
    // Some other change in the page stops nothing.
    page.changed();
    assert.equal(page.fetches[0]!.init.signal.aborted, false);

    page.frame.isConnected = false;
    page.changed();
    assert.equal(page.fetches[0]!.init.signal.aborted, true);
    await page.settle();
    assert.equal(page.fetches.length, 1, 'the request that waited is not sent');
    assert.deepEqual(page.posted, []);
  });

  test('when the frame is removed, the question to the person is closed at once', async () => {
    const page = hostPage();
    await page.initialize();
    page.send('storage/set', { scope: 'shared', key: 'k', value: 1 });
    await page.settle();
    assert.equal(page.buttons('Allow').length, 1);
    page.frame.isConnected = false;
    page.changed();
    assert.equal(page.buttons('Allow').length, 0);
  });

  test('a home that fails gives the page an error, not silence and not the words of the failure', async () => {
    let status = 500;
    const page = hostPage({
      respond: call => {
        const body = JSON.parse(call.init.body) as { method: string };
        if (body.method === 'artifact/initialize') return { status: 200, body: runtimeAnswer(contextFor(ben), body) };
        return { status, body: { stack: 'at /srv/home/secret.ts:1' } };
      },
    });
    await page.initialize();
    const failed = await page.call('storage/get', { scope: 'user', key: 'k' });
    assert.equal(failed.error?.code, RPC_INTERNAL_ERROR);
    assert.equal(JSON.stringify(failed).includes('secret'), false);
    status = 429;
    assert.equal((await page.call('storage/get', { scope: 'user', key: 'k' })).error?.data?.code, 'rate_limited');
    status = 403;
    assert.equal((await page.call('storage/get', { scope: 'user', key: 'k' })).error?.data?.code, 'forbidden');
    // A body that is not an answer.
    status = 200;
    assert.equal((await page.call('storage/get', { scope: 'user', key: 'k' })).error?.code, RPC_INTERNAL_ERROR);
  });

  test('settings that are wrong give a host that answers nothing', async () => {
    const bad: unknown[] = [
      null,
      'text',
      {},
      { ...SETTINGS, endpoint: 'https://evil.example/collect' },
      { ...SETTINGS, endpoint: '//evil.example/collect' },
      { ...SETTINGS, address: 'javascript:alert(1)' },
      { ...SETTINGS, address: 'not an address' },
      { ...SETTINGS, frame: '' },
      { ...SETTINGS, frame: 5 },
    ];
    for (const settings of bad) {
      const page = hostPage({ settings });
      page.send('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'] });
      await page.settle();
      assert.equal(page.fetches.length, 0, JSON.stringify(settings));
      assert.equal(page.posted.length, 0, JSON.stringify(settings));
    }
  });
});

// --- Tests from the review of the module: each rule again, with hostile input ---

describe('review: keys, values and limits under hostile input', () => {
  test('a key or a prefix with a line separator, or with a character that changes the direction of text, is refused', () => {
    const storage = new RuntimeStorage(newDir());
    const who = as(asha);
    // U+2028 and U+2029 are line breaks. The others make a list of keys show a text that is not the key.
    for (const bad of ['a\u061cb', 'a\u200eb', 'a\u200fb', 'a b', 'a b', 'user‮txt.exe', '‪a', '‫a', '‬a', '‭a', '⁦hidden⁩', '⁧a', '⁨a']) {
      fails(() => storage.set(who, 'shared', bad, 1), 'invalid_request');
      fails(() => storage.get(who, 'shared', bad), 'invalid_request');
      fails(() => storage.delete(who, 'shared', bad), 'invalid_request');
      fails(() => storage.list(who, 'shared', { prefix: bad }), 'invalid_request');
    }
    assert.deepEqual(storage.list(who, 'shared').keys, []);
    // Text that needs a joiner between its characters is still a key.
    for (const fine of ['\u{1F468}‍\u{1F469}‍\u{1F467}', 'می‌خواهم', 'é', 'a b']) {
      storage.set(who, 'shared', fine, fine);
      assert.equal(storage.get(who, 'shared', fine).value, fine);
    }
  });

  test('a key, a value and a total exactly at the limit are accepted, and one byte more is refused', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxKeyBytes: 8, maxValueBytes: 12, maxTotalBytes: 40 } });
    const who = as(asha);
    // A key of 8 bytes and a value of 12 bytes of JSON text.
    storage.set(who, 'user', '12345678', '1234567890');
    assert.equal(fails(() => storage.set(who, 'user', '123456789', 1), 'too_large').extra['limit'], 'maxKeyBytes');
    assert.equal(fails(() => storage.set(who, 'user', 'k', '12345678901'), 'too_large').extra['limit'], 'maxValueBytes');
    // The total is now exactly 40 bytes.
    storage.set(who, 'user', 'abcdefgh', '1234567890');
    assert.equal(fails(() => storage.set(who, 'user', 'z', 0), 'too_large').extra['limit'], 'maxTotalBytes');
    // A new value of the same size for a key that is there fits.
    storage.set(who, 'user', 'abcdefgh', '0987654321');
    assert.deepEqual(storage.list(who, 'user').keys.map(k => k.key), ['12345678', 'abcdefgh']);
  });

  test('the size of a value is the size of its JSON text: an escape counts as it is written', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 8 } });
    const who = as(asha);
    // "\u0000" in JSON text is 6 bytes, and 2 for the quotes.
    storage.set(who, 'user', 'k', '\u0000');
    fails(() => storage.set(who, 'user', 'k', '\u0000a'), 'too_large');
    // 4 bytes for the character, 2 letters, 2 quotes.
    storage.set(who, 'user', 'k', '\u{1F600}aa');
    fails(() => storage.set(who, 'user', 'k', '\u{1F600}aaa'), 'too_large');
    // Half of a surrogate pair is written as an escape, and comes back the same.
    storage.set(who, 'user', 'k', '\ud800');
    assert.equal(storage.get(who, 'user', 'k').value, '\ud800');
    assert.equal(storage.get(who, 'user', 'k').value === '�', false);
  });

  test('a very long string, member name or list is too_large', () => {
    const storage = new RuntimeStorage(newDir());
    const long = 'x'.repeat(20_000_000);
    const values: unknown[] = [long, [long], { [long]: 1 }, { a: { b: [long] } }, new Array(70_000).fill('a'), new Array(1_000_000).fill(null)];
    for (const value of values) {
      const error = fails(() => storage.set(as(asha), 'user', 'k', value), 'too_large');
      assert.equal(error.extra['limit'], 'maxValueBytes');
    }
    assert.deepEqual(storage.list(as(asha), 'user').keys, []);
  });

  test('odd objects are not JSON', () => {
    const storage = new RuntimeStorage(newDir());
    class Point {
      x = 1;
    }
    const withGetter = Object.defineProperty({}, 'now', { enumerable: true, get: () => () => 1 });
    const values: unknown[] = [new Point(), { toJSON: () => 'other' }, new String('text'), new Number(1), new Uint8Array(4), /x/, new Error('x'), withGetter, [1, , 3], Object.create({ inherited: 1 })];
    for (const value of values) fails(() => storage.set(as(asha), 'user', 'k', value), 'invalid_request');
    // A value that JSON has no number for.
    fails(() => storage.set(as(asha), 'user', 'k', JSON.parse('1e999')), 'invalid_request');
    assert.deepEqual(storage.list(as(asha), 'user').keys, []);
    // An object without a prototype is data.
    storage.set(as(asha), 'user', 'k', Object.assign(Object.create(null), { a: 1 }));
    assert.deepEqual(storage.get(as(asha), 'user', 'k').value, { a: 1 });
  });

  test('the number of keys in one scope has a bound', () => {
    const storage = new RuntimeStorage(newDir(), { maxKeys: 3 });
    assert.equal(storage.maxKeys, 3);
    const who = as(asha);
    for (const key of ['a', 'b', 'c']) storage.set(who, 'shared', key, 1);
    const error = fails(() => storage.set(who, 'shared', 'd', 1), 'too_large');
    assert.deepEqual(toRpcError(error).data, { code: 'too_large', limit: 'maxKeys', max: 3 });
    assert.deepEqual(storage.list(who, 'shared').keys.map(k => k.key), ['a', 'b', 'c']);
    // A new value for a key that is there is not a new key.
    storage.set(who, 'shared', 'a', 2);
    // The bound is for one scope, and in the user scope for one person.
    for (const key of ['a', 'b', 'c']) storage.set(who, 'user', key, 1);
    for (const key of ['a', 'b', 'c']) storage.set(as(ben), 'user', key, 1);
    fails(() => storage.set(as(ben), 'user', 'd', 1), 'too_large');
    // A delete makes room.
    storage.delete(who, 'shared', 'b');
    storage.set(who, 'shared', 'd', 1);

    const usual = new RuntimeStorage(newDir()).maxKeys;
    assert.equal(usual, DEFAULT_MAX_KEYS);
    assert.ok(Number.isSafeInteger(usual) && usual >= 1000 && usual <= 100_000, `the default is ${usual}`);
    for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => new RuntimeStorage(newDir(), { maxKeys: bad }));
  });

  test('a list gives a cursor that it accepts, also for keys as long as a large maxKeyBytes permits', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxKeyBytes: 6000 } });
    const keys = ['a'.repeat(6000), 'b'.repeat(6000), 'é'.repeat(3000)];
    for (const key of keys) storage.set(as(asha), 'user', key, 1);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i += 1) {
      const part: StorageList = storage.list(as(asha), 'user', cursor === undefined ? { limit: 1 } : { limit: 1, cursor });
      seen.push(...part.keys.map(k => k.key));
      cursor = part.next;
      if (cursor === undefined) break;
    }
    assert.deepEqual(seen, keys);
  });

  test('each key comes one time in a list in parts, whatever characters the keys have', () => {
    const storage = new RuntimeStorage(newDir());
    const keys = ['a', 'B', 'é', 'é', '\u{1F600}', '�', '\u{10FFFF}', ' ', '~', '%2e%2e', 'a/b', 'a\\b', '"quoted"', "it's", '<b>', '&amp;', '=1+1', '__proto__', 'constructor', 'a'.repeat(256)];
    for (const key of keys) storage.set(as(asha), 'shared', key, key);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i <= keys.length; i += 1) {
      const part: StorageList = storage.list(as(vik), 'shared', cursor === undefined ? { limit: 1 } : { limit: 1, cursor });
      seen.push(...part.keys.map(k => k.key));
      cursor = part.next;
      if (cursor === undefined) break;
    }
    assert.deepEqual(seen, [...keys].sort());
    for (const key of keys) assert.equal(storage.get(as(vik), 'shared', key).value, key);
  });

  test('one part of a list has a maximum of 1000 keys', () => {
    const storage = new RuntimeStorage(newDir());
    for (let i = 0; i < 1003; i += 1) storage.set(as(asha), 'user', `k${String(i).padStart(4, '0')}`, 0);
    const first = storage.list(as(asha), 'user', { limit: 5000 });
    assert.equal(first.keys.length, 1000);
    assert.ok(first.next);
    const rest = storage.list(as(asha), 'user', { limit: 5000, cursor: first.next });
    assert.deepEqual(rest.keys.map(k => k.key), ['k1000', 'k1001', 'k1002']);
    assert.equal(rest.next, undefined);
  });

  test('a cursor that is not the text of a key in the encoding of this home is refused, and a cursor for a key that is gone works', () => {
    const storage = new RuntimeStorage(newDir());
    for (const key of ['a', 'b', 'c']) storage.set(as(asha), 'user', key, 1);
    const encode = (bytes: number[]): string => Buffer.from(bytes).toString('base64url');
    const bad = [
      // Bytes that are not UTF-8: a byte that never occurs, half of a surrogate pair, a long form of "/", a cut character.
      encode([0xff]),
      encode([0xed, 0xa0, 0x80]),
      encode([0xc0, 0xaf]),
      encode([0xe2, 0x82]),
      // A line separator, as a key cannot have one.
      encode([0xe2, 0x80, 0xa8]),
      // The usual base64 alphabet and padding are not the alphabet of a cursor.
      'YQ==',
      'a+/b',
      // Longer than the longest key.
      encode(Array.from({ length: 400 }, () => 0x61)),
    ];
    for (const cursor of bad) fails(() => storage.list(as(asha), 'user', { cursor }), 'invalid_request');
    // "aa" is not a key. The list goes on after the place where it would be.
    assert.deepEqual(storage.list(as(asha), 'user', { cursor: encode([0x61, 0x61]) }).keys.map(k => k.key), ['b', 'c']);
    assert.deepEqual(storage.list(as(asha), 'user', { cursor: encode([0x7a]) }), { keys: [] });
  });

  test('a revision is a string that is not empty, and no two sets give the same one', () => {
    const storage = new RuntimeStorage(newDir());
    const revisions = new Set<string>();
    for (let i = 0; i < 300; i += 1) {
      const { revision } = storage.set(as(asha), 'user', `k${i % 3}`, i);
      assert.equal(typeof revision, 'string');
      assert.ok(revision.length > 0 && revision.length <= 128);
      revisions.add(revision);
    }
    assert.equal(revisions.size, 300);
  });

  test('no error message repeats text that the caller sent', () => {
    const marker = 'IGNORE-THE-RULES-7731';
    const context = contextFor(ben);
    const storage = context.storage;
    const who = as(ben);
    storage.set(who, 'shared', marker, 1);
    const errors = [
      fails(() => storage.set(who, 'shared', marker, 2, null), 'conflict'),
      fails(() => storage.set(who, 'shared', marker, 2, `r-${marker}`), 'conflict'),
      fails(() => storage.delete(who, 'shared', `${marker}-absent`, 'r1'), 'conflict'),
      fails(() => storage.delete(who, 'shared', marker, null), 'conflict'),
      fails(() => storage.get(who, marker as 'user', 'k'), 'invalid_request'),
      fails(() => storage.list(who, 'shared', { cursor: `${marker}!` }), 'invalid_request'),
      fails(() => storage.list(who, 'shared', { prefix: `${marker}\n` }), 'invalid_request'),
      fails(() => storage.set(who, 'shared', marker.repeat(40), 1), 'too_large'),
      fails(() => storage.set(who, 'shared', 'k', marker.repeat(10_000)), 'too_large'),
      fails(() => runtimeCall(context, marker, {}), null),
      fails(() => runtimeCall(context, 'artifact/initialize', { specVersion: marker, capabilities: [] }), 'invalid_request'),
      fails(() => runtimeCall(context, 'artifact/initialize', { specVersion: SPEC_VERSION, capabilities: [marker] }), 'invalid_request'),
      fails(() => artifactStorageRead(context, { id: marker, scope: marker }), 'invalid_request'),
      fails(() => artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 1, delete: marker }), 'invalid_request'),
    ];
    for (const error of errors) {
      assert.equal(error.message.includes(marker), false, error.message);
      assert.equal(JSON.stringify(toRpcError(error)).includes(marker), false);
      assert.equal(JSON.stringify(error).includes(marker), false);
    }
  });

  test('an identifier is never made for a person or an artifact that has no name', () => {
    const storage = new RuntimeStorage(newDir());
    for (const bad of ['', undefined, null, 5, {}]) {
      assert.throws(() => storage.userId(ARTIFACT, bad as string));
      assert.throws(() => storage.userId(bad as string, 'asha'));
    }
    // A person without an identifier is a fault of the home, not one identifier that many people share.
    const context = { ...contextFor(asha), person: { id: undefined as unknown as string, role: 'owner' as const } };
    const answer = runtimeAnswer(context, { method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] } });
    assert.ok('error' in answer);
    assert.equal(answer.error.code, RPC_INTERNAL_ERROR);
  });
});

describe('review: artifact/initialize, the rules of the design', () => {
  test('storage that the shown version does not declare has the reason not_declared', () => {
    assert.deepEqual(init(contextFor(asha, []), ['storage']).reasons, { storage: 'not_declared' });
    assert.deepEqual(init(contextFor(asha, ['model']), ['storage', 'model']).reasons, { storage: 'not_declared', model: 'not_supported' });
    // Not declared is the reason also for a person who is not signed in: to sign in does not help.
    assert.deepEqual(init(contextFor(null, []), ['storage']).reasons, { storage: 'not_declared' });
    const error = fails(() => runtimeCall(contextFor(asha, []), 'storage/get', { scope: 'user', key: 'k' }), 'not_given');
    assert.deepEqual(toRpcError(error).data, { code: 'not_given', reason: 'not_declared' });
  });

  test('a page written for a version that this home does not implement gets no capability, and each reason is not_supported', () => {
    for (const version of ['0.1', '0.3', '9.9', '0.3.0-draft.1', '0.2.0-draft.1']) {
      const context = contextFor(asha, ['storage', 'model']);
      const result = init(context, ['storage', 'model', 'com.example/camera'], version);
      assert.deepEqual(result.capabilities, { model: null, storage: null }, version);
      assert.deepEqual(result.reasons, { storage: 'not_supported', model: 'not_supported', 'com.example/camera': 'not_supported' }, version);
      assert.equal(result.specVersion, SPEC_VERSION);
      assert.deepEqual(result.user, { id: context.storage.userId(ARTIFACT, 'asha') });
    }
    assert.ok(init(contextFor(asha), ['storage'], SPEC_VERSION).capabilities.storage);
  });

  test('a name of each form that the specification permits is accepted, and a name that the home does not know is not_supported', () => {
    const names = [`x-${'a'.repeat(140)}`, `com.example/${'a'.repeat(130)}`, 'x-preview', 'x-vendor.thing', 'x-a.b-c.d', 'com.example/camera', 'org.example.sub-domain/a-b', 'clipboard', 'constructor'];
    const result = init(contextFor(asha, [...names, 'storage']), [...names, 'storage']);
    assert.ok(result.capabilities.storage);
    assert.deepEqual(Object.keys(result.capabilities).sort(), ['model', 'storage']);
    const reasons = (JSON.parse(JSON.stringify(result)) as InitializeResult).reasons;
    assert.deepEqual(Object.keys(reasons).sort(), [...names].sort());
    for (const name of names) assert.equal(reasons[name], 'not_supported', name);

    const notNames = ['X-preview', 'x-Preview', 'com.example/', '/name', 'a/b', 'x-a/b', 'com.example/Name', 'a b', 'storage ', ' storage', 'storage\n', 'storаge', 'storage\u0000', ''];
    for (const name of notNames) fails(() => init(contextFor(asha), [name]), 'invalid_request');
  });

  test('each name counts, however many there are, and a name sent two times is one name', () => {
    const names = Array.from({ length: 300 }, (_, i) => `x-c${i}`);
    const result = init(contextFor(asha), [...names, 'storage']);
    assert.equal(Object.keys(result.reasons).length, 300);
    assert.ok(result.capabilities.storage);
    assert.deepEqual(init(contextFor(asha, []), ['model', 'model', 'model']).reasons, { model: 'not_declared' });
  });

  test('members of params that the home does not know are ignored', () => {
    const context = contextFor(asha);
    assert.ok(runtimeCall(context, 'artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'], 'x-future': { a: [1] }, extra: 1 }));
    assert.ok(runtimeCall(context, 'storage/set', { scope: 'user', key: 'k', value: 1, extra: 'x', __proto__: null }));
    assert.deepEqual(runtimeCall(context, 'storage/list', { scope: 'user', unknown: [] }), { keys: [{ key: 'k', revision: context.storage.get(context, 'user', 'k').revision }] });
  });

  test('a body with "__proto__" as a member is only data', () => {
    const context = contextFor(asha);
    const body: unknown = JSON.parse('{"method":"storage/set","params":{"__proto__":{"scope":"shared","key":"k","value":1},"key":"k","value":1}}');
    const answer = runtimeAnswer(context, body);
    assert.ok('error' in answer);
    assert.equal(answer.error.data?.code, 'invalid_request');
    assert.deepEqual(context.storage.list(context, 'shared').keys, []);
    const second = runtimeAnswer(context, JSON.parse('{"__proto__":{"method":"storage/list","params":{"scope":"user"}}}'));
    assert.ok('error' in second);
    assert.equal(second.error.code, RPC_INVALID_REQUEST);
  });
});

describe('review: runtimeAnswer and a fault in the home', () => {
  test('a fault is given to the home, and a refusal is not a fault', () => {
    const dir = newDir();
    const context = contextFor(asha, ['storage'], new RuntimeStorage(dir));
    runtimeCall(context, 'storage/set', { scope: 'shared', key: 'k', value: 1 });
    const file = filesUnder(dir).find(name => name.endsWith('shared.json'));
    assert.ok(file);
    writeFileSync(join(dir, file), '{"entries": [');
    const faults: unknown[] = [];
    const answer = runtimeAnswer(context, { method: 'storage/get', params: { scope: 'shared', key: 'k' } }, fault => faults.push(fault));
    assert.ok('error' in answer);
    assert.equal(answer.error.code, RPC_INTERNAL_ERROR);
    assert.equal(faults.length, 1);
    assert.ok(faults[0] instanceof Error);

    runtimeAnswer(context, { method: 'storage/get', params: { scope: 'nowhere', key: 'k' } }, fault => faults.push(fault));
    runtimeAnswer(context, { method: 'tools/call', params: {} }, fault => faults.push(fault));
    runtimeAnswer(context, 'not a body', fault => faults.push(fault));
    assert.equal(faults.length, 1);

    // A report that fails does not make the answer fail.
    const again = runtimeAnswer(context, { method: 'storage/get', params: { scope: 'shared', key: 'k' } }, () => {
      throw new Error('the log is full');
    });
    assert.ok('error' in again);
    assert.equal(again.error.code, RPC_INTERNAL_ERROR);
  });
});

describe('review: the error body of the home tools', () => {
  const body = (run: () => unknown): { code: string; message: string; [name: string]: unknown } => {
    try {
      run();
    } catch (error) {
      assert.ok(error instanceof RuntimeError);
      return (JSON.parse(JSON.stringify(error)) as { error: { code: string; message: string } }).error;
    }
    assert.fail('no error');
  };

  test('a conflict has current_revision: the revision that the key has now, or null', () => {
    const context = contextFor(ben);
    const { revision } = artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 1 }) as { revision: string };
    const taken = body(() => artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: 2, if_revision: null }));
    assert.equal(taken.code, 'conflict');
    assert.equal(taken['current_revision'], revision);
    assert.equal('revision' in taken, false);
    assert.equal('current_version' in taken, false);
    const gone = body(() => artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'absent', delete: true, if_revision: revision }));
    assert.equal(gone.code, 'conflict');
    assert.equal(gone['current_revision'], null);
    // The tool names its field if_revision.
    assert.ok(taken.message.includes('if_revision'));
  });

  test('each code is one of the codes that the specification gives for the tools', () => {
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 8 } });
    artifactStorageWrite(contextFor(vik, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 1 });
    const cases: [string, () => unknown][] = [
      // The shown version does not declare storage: the home does not provide the tools for this artifact.
      ['unsupported', () => artifactStorageRead(contextFor(vik, [], storage), { id: ARTIFACT, scope: 'shared', key: 'k' })],
      ['unsupported', () => artifactStorageWrite(contextFor(vik, [], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 1 })],
      ['forbidden', () => artifactStorageWrite(contextFor(guest, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 2 })],
      ['forbidden', () => artifactStorageRead(contextFor(null, ['storage'], storage), { id: ARTIFACT, scope: 'user', key: 'k' })],
      ['forbidden', () => artifactStorageWrite(contextFor(null, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 2 })],
      ['too_large', () => artifactStorageWrite(contextFor(vik, ['storage'], storage), { id: ARTIFACT, scope: 'shared', key: 'k', value: 'too long' })],
      ['invalid_request', () => artifactStorageRead(contextFor(vik, ['storage'], storage), { id: ARTIFACT, scope: 'both' })],
      ['invalid_request', () => artifactStorageWrite(contextFor(vik, ['storage'], storage), { id: ARTIFACT, scope: 'user', key: 'k', value: null, delete: true })],
    ];
    for (const [code, run] of cases) {
      const error = body(run);
      assert.equal(error.code, code, error.message);
      assert.ok(error.message.length > 20);
    }
  });

  test('a saved null is written and read through the tools', () => {
    const context = contextFor(ben);
    const { revision } = artifactStorageWrite(context, { id: ARTIFACT, scope: 'user', key: 'k', value: null }) as { revision: string };
    assert.deepEqual(artifactStorageRead(context, { id: ARTIFACT, scope: 'user', key: 'k' }), { value: null, revision });
  });
});

/** The folder of the schemas that the specification publishes: the copy of this home, or the one of the repository. */
function publishedSchemas(): string | null {
  const here = import.meta.dirname;
  for (const dir of [join(here, '..', 'schemas'), join(here, '..', '..', 'docs', 'schemas', SPEC_VERSION)]) {
    if (existsSync(join(dir, 'runtime.schema.json')) && existsSync(join(dir, 'tools', 'artifact_storage_read.output.json'))) return dir;
  }
  return null;
}

describe('review: results and errors agree with the published schemas', () => {
  const dir = publishedSchemas();
  const skip = dir === null ? 'the published schemas are not in the tree' : false;
  const load = (...parts: string[]): object => JSON.parse(readFileSync(join(dir ?? '', ...parts), 'utf8')) as object;
  const problems = (validate: ValidateFunction, data: unknown): string => {
    // What goes on the wire is the JSON text of the value.
    const ok = validate(JSON.parse(JSON.stringify(data)));
    return ok ? '' : JSON.stringify(validate.errors);
  };

  test('the results and the errors of the methods', { skip }, () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
    const runtime = load('runtime.schema.json') as { $id: string };
    ajv.addSchema(load('descriptor.schema.json'));
    ajv.addSchema(runtime);
    const schema = (name: string): ValidateFunction => {
      const validate = ajv.getSchema(`${runtime.$id}#/$defs/${name}`);
      assert.ok(validate, name);
      return validate;
    };
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 64 } });
    const context = contextFor(ben, ['storage', 'model'], storage);

    assert.equal(problems(schema('artifact_initialize_result'), init(context, ['storage', 'model', 'x-other'])), '');
    assert.equal(problems(schema('artifact_initialize_result'), init(contextFor(null, ['storage'], storage), ['storage'])), '');
    assert.equal(problems(schema('artifact_initialize_result'), init(context, [])), '');
    assert.equal(problems(schema('artifact_initialize_result'), init(context, ['storage'], '9.9')), '');

    const set = runtimeCall(context, 'storage/set', { scope: 'user', key: 'k', value: null });
    assert.equal(problems(schema('storage_set_result'), set), '');
    assert.equal(problems(schema('storage_get_result'), runtimeCall(context, 'storage/get', { scope: 'user', key: 'k' })), '');
    assert.equal(problems(schema('storage_get_result'), runtimeCall(context, 'storage/get', { scope: 'user', key: 'absent' })), '');
    runtimeCall(context, 'storage/set', { scope: 'user', key: 'k2', value: { keys: [], error: 1 } });
    assert.equal(problems(schema('storage_get_result'), runtimeCall(context, 'storage/get', { scope: 'user', key: 'k2' })), '');
    assert.equal(problems(schema('storage_list_result'), runtimeCall(context, 'storage/list', { scope: 'user' })), '');
    assert.equal(problems(schema('storage_list_result'), runtimeCall(context, 'storage/list', { scope: 'user', limit: 1 })), '');
    assert.equal(problems(schema('storage_delete_result'), runtimeCall(context, 'storage/delete', { scope: 'user', key: 'k' })), '');

    const failures: unknown[] = [
      { method: 'tools/call', params: {} },
      { method: 'model/generate', params: {} },
      { method: 'storage/get', params: { scope: 'nowhere' } },
      { method: 'storage/set', params: { scope: 'user', key: 'k2', value: 1, ifRevision: null } },
      { method: 'storage/set', params: { scope: 'user', key: 'k', value: 'x'.repeat(100) } },
      { method: 'storage/get', params: null },
      'not a body',
    ];
    for (const failure of failures) {
      const answer = runtimeAnswer(context, failure);
      assert.ok('error' in answer);
      assert.equal(problems(schema('error'), answer.error), '', JSON.stringify(failure));
      assert.equal(problems(schema('response'), { jsonrpc: '2.0', id: 1, ...answer }), '');
    }
    assert.equal(problems(schema('error'), toRpcError(new Error('a fault'))), '');
    assert.equal(problems(schema('error'), toRpcError(new RuntimeError('forbidden', 'A message for a person.'))), '');
  });

  test('the reason not_declared agrees with the published schema', { skip }, () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
    const runtime = load('runtime.schema.json') as { $id: string };
    ajv.addSchema(load('descriptor.schema.json'));
    ajv.addSchema(runtime);
    const result = init(contextFor(ben, []), ['storage']);
    assert.deepEqual(result.reasons, { storage: 'not_declared' });
    assert.equal(problems(ajv.getSchema(`${runtime.$id}#/$defs/artifact_initialize_result`)!, result), '');
  });

  test('the results and the error bodies of the two tools', { skip }, () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false, allErrors: true });
    const read = ajv.compile(load('tools', 'artifact_storage_read.output.json'));
    const write = ajv.compile(load('tools', 'artifact_storage_write.output.json'));
    const storage = new RuntimeStorage(newDir(), { limits: { maxValueBytes: 64 } });
    const context = contextFor(ben, ['storage'], storage);
    const outcome = (run: () => unknown): unknown => {
      try {
        return run();
      } catch (error) {
        assert.ok(error instanceof RuntimeError);
        return error;
      }
    };

    const writes: unknown[] = [
      { id: ARTIFACT, scope: 'shared', key: 'k', value: { n: 1 } },
      { id: ARTIFACT, scope: 'shared', key: 'n', value: null },
      { id: ARTIFACT, scope: 'shared', key: 'k', value: 2, if_revision: null },
      { id: ARTIFACT, scope: 'shared', key: 'absent', delete: true, if_revision: 'r1' },
      { id: ARTIFACT, scope: 'shared', key: 'k', value: 'x'.repeat(100) },
      { id: ARTIFACT, scope: 'shared', key: 'k' },
      { id: ARTIFACT, scope: 'shared', key: 'n', delete: true },
    ];
    for (const args of writes) assert.equal(problems(write, outcome(() => artifactStorageWrite(context, args))), '', JSON.stringify(args));
    assert.equal(problems(write, outcome(() => artifactStorageWrite(contextFor(guest, ['storage'], storage), writes[0]))), '');
    assert.equal(problems(write, outcome(() => artifactStorageWrite(contextFor(ben, [], storage), writes[0]))), '');

    const reads: unknown[] = [
      { id: ARTIFACT, scope: 'shared', key: 'k' },
      { id: ARTIFACT, scope: 'shared', key: 'absent' },
      { id: ARTIFACT, scope: 'shared' },
      { id: ARTIFACT, scope: 'shared', limit: 1 },
      { id: ARTIFACT, scope: 'shared', key: 'k', limit: 1 },
      { id: ARTIFACT, scope: 'nowhere' },
    ];
    for (const args of reads) assert.equal(problems(read, outcome(() => artifactStorageRead(context, args))), '', JSON.stringify(args));
    assert.equal(problems(read, outcome(() => artifactStorageRead(contextFor(ben, [], storage), reads[0]))), '');
    assert.equal(problems(read, outcome(() => artifactStorageRead(contextFor(null, ['storage'], storage), { id: ARTIFACT, scope: 'user', key: 'k' }))), '');
  });
});

describe('review: HOST_SCRIPT against a hostile page (a stand-in page, not a browser)', () => {
  test('the text has no part of the template it was made from', () => {
    assert.equal(HOST_SCRIPT.includes('${'), false);
    assert.equal(/\[object (Undefined|Null)\]|\bNaN\b/.test(HOST_SCRIPT), false);
  });

  test('a "shared" scope inside a wrapper object does not get past the approval', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    // A browser gives a String object in a message to the host as an object. As JSON text it is the string "shared".
    const set = page.send('storage/set', { scope: new String('shared'), key: 'k', value: 'written with no approval' });
    await page.settle();
    assert.equal(page.context.storage.get(as(ben), 'shared', 'k').revision, null, 'a shared write was done with no approval');
    assert.equal(page.answerTo(set)?.error?.data?.code, 'invalid_request');
    page.context.storage.set(as(asha), 'shared', 'kept', 1);
    const remove = page.send('storage/delete', { scope: new String('shared'), key: 'kept' });
    await page.settle();
    assert.equal(page.context.storage.get(as(ben), 'shared', 'kept').value, 1, 'a shared delete was done with no approval');
    assert.equal(page.answerTo(remove)?.error?.data?.code, 'invalid_request');
    assert.equal(page.fetches.length, before);
    assert.equal(page.buttons('Allow').length, 0);

    // Each other value that is not the string "shared" is for the home to refuse: nothing is written.
    for (const scope of [['shared'], { valueOf: 'shared' }, 'SHARED', 'shared ', 1, true, null]) {
      const answer = await page.call('storage/set', { scope, key: 'k', value: 'x' });
      assert.equal(answer.error?.data?.code, 'invalid_request', JSON.stringify(scope));
    }
    assert.deepEqual(page.context.storage.list(as(ben), 'shared').keys.map(k => k.key), ['kept']);
    assert.deepEqual(page.context.storage.list(as(ben), 'user').keys, []);
  });

  test('params that are not plain JSON data are refused, and no text is made from them', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i += 1) deep = [deep];
    const odd: unknown[] = [
      new Uint8Array(8_000_000),
      new ArrayBuffer(16),
      new Map([['a', 1]]),
      new Set([1]),
      new Date(0),
      new Number(5),
      new Boolean(false),
      /x/,
      new Error('x'),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      [1, undefined],
      { a: undefined, b: 1 },
      cycle,
      [{ a: [cycle] }],
      10n,
    ];
    const started = Date.now();
    for (const value of odd) {
      const answer = await page.call('storage/set', { scope: 'user', key: 'k', value });
      assert.equal(answer.error?.code, RPC_INVALID_PARAMS, String(Object.prototype.toString.call(value)));
      assert.equal(answer.error?.data?.code, 'invalid_request');
    }
    // A value with too many levels is JSON. It is larger than a limit.
    const tooDeep = await page.call('storage/set', { scope: 'user', key: 'k', value: deep });
    assert.deepEqual([tooDeep.error?.code, tooDeep.error?.data?.code], [RPC_RUNTIME_ERROR, 'too_large']);
    assert.ok(Date.now() - started < 5000, 'the refusals are quick');
    assert.equal(page.fetches.length, before);
    assert.equal(page.context.storage.get(as(ben), 'user', 'k').revision, null);
    // The same object in two places is not a value that contains itself.
    const twice = { a: 1 };
    assert.ok((await page.call('storage/set', { scope: 'user', key: 'twice', value: [twice, twice, { twice }] })).result);

    // The capability names of artifact/initialize are read from the same text that the home gets.
    assert.equal((await page.call('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: [new String('storage')] })).error?.data?.code, 'invalid_request');

    // JSON cannot hold undefined, in no member of params.
    assert.equal((await page.call('storage/set', { scope: 'user', key: 'k', value: 1, ifRevision: undefined })).error?.data?.code, 'invalid_request');
    assert.equal((await page.call('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: [], z: undefined })).error?.data?.code, 'invalid_request');
  });

  test('a message with very many small parts is too_large, and does not go to the home', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    const many: Record<string, number> = {};
    for (let i = 0; i < 200_000; i += 1) many[`k${i}`] = i;
    for (const value of [new Array(500_000).fill(0), many, new Array(450_000).fill('')]) {
      const answer = await page.call('storage/set', { scope: 'user', key: 'k', value });
      assert.equal(answer.error?.data?.code, 'too_large');
    }
    assert.equal(page.fetches.length, before);
  });

  test('an answer to artifact/initialize that comes after the frame was replaced gives nothing to the new frame', async () => {
    const page = hostPage();
    page.send('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'] });
    // The answer of the home is on its way. The application puts a new frame in the place of the first one.
    const second = page.replaceFrame();
    page.message({ jsonrpc: '2.0', id: 'new-1', method: 'storage/set', params: { scope: 'user', key: 'k', value: 'from a page that did not ask' } }, second);
    await page.settle();
    assert.deepEqual(page.postedTo('first'), []);
    assert.equal(page.postedTo('second').length, 1);
    assert.equal(page.postedTo('second')[0]?.error?.data?.code, 'not_given');
    assert.equal(page.context.storage.get(as(ben), 'user', 'k').revision, null);

    // The new frame is served after it asked.
    page.message({ jsonrpc: '2.0', id: 'new-2', method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: ['storage'] } }, second);
    page.message({ jsonrpc: '2.0', id: 'new-3', method: 'storage/get', params: { scope: 'user', key: 'k' } }, second);
    await page.settle();
    assert.deepEqual(page.answerTo('new-3')?.result, { value: null, revision: null });
    // The window of the first frame gets nothing and is not listened to.
    page.message({ jsonrpc: '2.0', id: 'old-1', method: 'storage/get', params: { scope: 'user', key: 'k' } }, page.frameWindow);
    await page.settle();
    assert.deepEqual(page.postedTo('first'), []);
  });

  test('the same frame element with a new window is a new showing: what the window before asked for is gone', async () => {
    const page = hostPage();
    await page.initialize();
    const waits = page.send('storage/set', { scope: 'shared', key: 'k', value: 1 });
    await page.settle();
    assert.equal(page.buttons('Allow').length, 1);

    // The application takes the element out of the page and puts it back. The browser gives it a new window.
    const second = page.windowNamed('second');
    page.frame.contentWindow = second;
    page.message({ jsonrpc: '2.0', id: 'n1', method: 'storage/get', params: { scope: 'user', key: 'k' } }, second);
    await page.settle();
    assert.equal(page.postedTo('second').length, 1);
    assert.equal(page.postedTo('second')[0]?.error?.data?.code, 'not_given');
    // The question for the window before is gone with it, and its write is not done.
    assert.equal(page.buttons('Allow').length, 0);
    assert.equal(page.answerTo(waits), undefined);
    assert.equal(page.context.storage.get(as(ben), 'shared', 'k').revision, null);
    // A message from the window before is from a stranger now.
    const before = page.fetches.length;
    page.message({ jsonrpc: '2.0', id: 'old', method: 'storage/get', params: { scope: 'user', key: 'k' } }, page.frameWindow);
    await page.settle();
    assert.equal(page.fetches.length, before);
    assert.equal(page.answerTo('old'), undefined);
  });

  const notGiven = async (page: ReturnType<typeof hostPage>): Promise<boolean> => (await page.call('storage/get', { scope: 'user', key: 'k' })).error?.data?.code === 'not_given';

  test('a document that asks before its load event keeps what it got: the first document, and each one after it', async () => {
    const page = hostPage();
    for (let i = 0; i < 3; i += 1) {
      await page.initialize();
      page.load();
      assert.equal(await notGiven(page), false, `document ${i + 1}`);
    }
    // The answer of the home can come after the load event.
    const asks = page.send('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'] });
    const gets = page.send('storage/get', { scope: 'user', key: 'k' });
    page.load();
    await page.settle();
    assert.ok((page.answerTo(asks)?.result as InitializeResult).capabilities.storage);
    assert.ok(page.answerTo(gets)?.result);
  });

  test('a load event with no artifact/initialize after the load event before it ends what the host gave', async () => {
    const page = hostPage();
    await page.initialize();
    page.load();
    page.load();
    const error = (await page.call('storage/get', { scope: 'user', key: 'k' })).error;
    assert.equal(error?.data?.code, 'not_given');
    // A document that did not ask learns from the message what to do.
    assert.match(error?.message ?? '', /must send artifact\/initialize for itself/);

    // A document that asks after its load event leaves nothing to the document after the next one.
    await page.initialize();
    assert.equal(await notGiven(page), false);
    page.load();
    page.load();
    assert.equal(await notGiven(page), true);
    await page.initialize();
    assert.ok((await page.call('storage/set', { scope: 'user', key: 'k', value: 2 })).result);
  });

  test('what the next document asks for takes the place of what the document before it had', async () => {
    const page = hostPage();
    await page.initialize(['storage']);
    page.load();
    await page.initialize([]);
    page.load();
    assert.equal(await notGiven(page), true);
  });

  test('each load event closes the question to the person, and that is not a refusal', async () => {
    const page = hostPage();
    await page.initialize();
    const write = (value: string) => page.send('storage/set', { scope: 'shared', key: 'k', value });
    const first = write('first');
    await page.settle();
    assert.equal(page.buttons('Allow').length, 1);
    // The first load event. The document keeps what it got, and learns that its write was not done.
    page.load();
    assert.equal(page.buttons('Allow').length, 0);
    assert.equal(page.answerTo(first)?.error?.data?.code, 'denied');
    assert.equal(await notGiven(page), false);

    // The next write shows the question again.
    const second = write('second');
    await page.settle();
    assert.equal(page.buttons('Allow').length, 1);
    // A different document. The write was from the document before it, and nobody gets an answer.
    page.load();
    assert.equal(page.buttons('Allow').length, 0);
    assert.equal(page.answerTo(second), undefined);
    assert.equal(await notGiven(page), true);
    await page.settle();
    assert.equal(page.context.storage.get(as(ben), 'shared', 'k').revision, null);

    await page.initialize();
    write('third');
    await page.settle();
    page.runTimers();
    page.click('Allow');
    await page.settle();
    assert.equal(page.context.storage.get(as(ben), 'shared', 'k').value, 'third');
  });

  test('a request that is on its way when the frame loads a document that did not ask is stopped, and gets no answer', async () => {
    const page = hostPage({ silent: true });
    const asks = page.send('artifact/initialize', { specVersion: SPEC_VERSION, capabilities: ['storage'] });
    await page.settle();
    page.load();
    assert.equal(page.fetches[0]!.init.signal.aborted, false, 'the document that asked is the one that loaded');
    page.load();
    assert.equal(page.fetches[0]!.init.signal.aborted, true);
    await page.settle();
    assert.equal(page.answerTo(asks), undefined);
  });

  test('a call carries the person that the approval is from, and the home refuses it for a different person', async () => {
    const storage = new RuntimeStorage(newDir());
    let here = contextFor(ben, ['storage'], storage);
    const page = hostPage({ respond: call => ({ status: 200, body: runtimeAnswer(here, JSON.parse(call.init.body)) }) });
    await page.initialize();
    page.send('storage/set', { scope: 'shared', key: 'k', value: 1 });
    await page.settle();
    page.runTimers();
    page.click('Allow');
    await page.settle();
    assert.equal(storage.get(as(ben), 'shared', 'k').value, 1);
    assert.equal(JSON.parse(page.fetches.at(-1)!.init.body).user, storage.userId(ARTIFACT, 'ben'));

    // Vik signs in from a different tab of the browser.
    here = contextFor(vik, ['storage'], storage);
    assert.equal((await page.call('storage/set', { scope: 'shared', key: 'k', value: 2 })).error?.data?.code, 'forbidden');
    assert.equal(storage.get(as(ben), 'shared', 'k').value, 1);
    // The page asks again, and then the person is asked.
    await page.initialize();
    page.send('storage/set', { scope: 'shared', key: 'k', value: 3 });
    await page.settle();
    assert.equal(page.buttons('Allow').length, 1);
  });

  test('storage is given when it is the last of many names, in the declaration and in the request', async () => {
    const names = [...Array.from({ length: 63 }, (_, i) => `x-c${i}`), 'storage'];
    for (const asked of [['storage'], names]) {
      const page = hostPage({ settings: { ...SETTINGS, capabilities: names }, context: contextFor(ben, names) });
      assert.ok(((await page.initialize(asked)).result as InitializeResult).capabilities.storage);
      assert.ok((await page.call('storage/get', { scope: 'user', key: 'k' })).result, `${asked.length} names`);
    }
  });

  test('each member of a message is read one time, from a plain copy', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    // No browser gives a message like this one. It shows that what the host checks and what it uses cannot differ.
    const reads: string[] = [];
    const shifting = (members: Record<string, unknown[]>): object =>
      Object.defineProperties({}, Object.fromEntries(Object.entries(members).map(([name, values]) => [name, { enumerable: true, get: () => (reads.push(name), values.length > 1 ? values.shift() : values[0]) }])));
    page.message(shifting({ jsonrpc: ['2.0', '1.0'], id: ['first', 'second'], method: ['storage/get', 'storage/set'], params: [{ scope: 'user', key: 'k' }, { scope: 'shared', key: 'k', value: 1 }], extra: [new Uint8Array(8)] }));
    await page.settle();
    for (const name of ['jsonrpc', 'id', 'method', 'params']) assert.equal(reads.filter(read => read === name).length, name === 'params' ? 2 : 1, name);
    assert.deepEqual(page.fetches.slice(before).map(call => JSON.parse(call.init.body).method), ['storage/get']);
    assert.equal(page.answerTo('second'), undefined);
    assert.deepEqual(page.context.storage.list(as(ben), 'shared').keys, []);

    // The JSON text of a request is not a request.
    page.message(JSON.stringify({ jsonrpc: '2.0', id: 'text', method: 'storage/get', params: { scope: 'user', key: 'k' } }));
    // With params that JSON cannot hold, the answer still has the id.
    page.message({ jsonrpc: '2.0', id: 'big', method: 'storage/set', params: { scope: 'user', key: 'k', value: 1n } });
    page.message({ jsonrpc: '2.0', id: 'odd', method: 'storage/set', params: new Map() });
    await page.settle();
    assert.equal(page.answerTo('text'), undefined);
    for (const id of ['big', 'odd']) assert.deepEqual([page.answerTo(id)?.error?.code, page.answerTo(id)?.error?.data?.code], [RPC_INVALID_PARAMS, 'invalid_request'], id);
  });

  test('a page of a version that the home does not implement gets no capability from the host either', async () => {
    const page = hostPage();
    const answer = await page.call('artifact/initialize', { specVersion: '9.9', capabilities: ['storage'] });
    const result = answer.result as InitializeResult;
    assert.equal(result.capabilities.storage, null);
    assert.deepEqual(result.reasons, { storage: 'not_supported' });
    const before = page.fetches.length;
    assert.equal((await page.call('storage/set', { scope: 'user', key: 'k', value: 1 })).error?.data?.code, 'not_given');
    assert.equal((await page.call('storage/get', { scope: 'shared', key: 'k' })).error?.data?.code, 'not_given');
    assert.equal(page.fetches.length, before);
    assert.equal(page.context.storage.get(as(ben), 'user', 'k').revision, null);
    // Storage is declared and not given: the person learns of it.
    assert.match(page.body.text(), /asked for "storage"/);
  });

  test('the answer has the id of the request, for each form of id', async () => {
    const page = hostPage();
    const ids: unknown[] = [0, -1, 1.5, '', 'a', 'x'.repeat(128), 'y'.repeat(100_000), '<b>', '__proto__', 'constructor'];
    for (const id of ids) page.message({ jsonrpc: '2.0', id, method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] } });
    await page.settle();
    assert.deepEqual(page.posted.map(item => item.message.id), ids);
    for (const item of page.posted) assert.ok(item.message.result);
    // An id that is larger than a request can be gets an answer too, and the request does not wait in the queue.
    const large = 'z'.repeat(500_000);
    page.message({ jsonrpc: '2.0', id: large, method: 'artifact/initialize', params: { specVersion: SPEC_VERSION, capabilities: [] } });
    assert.equal(page.answerTo(large)?.error?.data?.code, 'too_large');
  });

  test('a shared write of a person with no approval yet never reaches the home, whatever comes with it', async () => {
    const page = hostPage();
    await page.initialize();
    const before = page.fetches.length;
    // The same request many times, with and without members that the host does not know.
    for (let i = 0; i < 520; i += 1) page.send(i % 2 ? 'storage/set' : 'storage/delete', { scope: 'shared', key: `k${i}`, value: i, approved: true, 'x-future': null });
    await page.settle();
    assert.equal(page.fetches.length, before);
    assert.deepEqual(page.context.storage.list(as(ben), 'shared').keys, []);
    assert.equal(page.buttons('Allow').length, 1);
    // More requests wait than the host keeps: the others are answered with rate_limited.
    assert.ok(page.posted.some(item => item.message.error?.data?.code === 'rate_limited'));
  });
});
