// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// One-time uploads (specification: "Operations", `artifact_upload` and
// Download links; "The bundle", `bundle_upload`).
//
// A client that has a file too large for a tool call, or one that is not
// text, asks for an upload, sends the bytes to its link with one HTTP PUT and
// then names the upload in a `write`, in a file of `artifact_create`, or as
// `bundle_upload`. This file keeps the uploads between those three steps.
//
// An upload has two names, and they are not the same value:
//
//   - the identifier (`upload`), which the client sends in a later tool call.
//     It can be seen by the model, and it is of use only to the user who made
//     the upload;
//   - the secret, which is part of the upload link and of nothing else. Whoever
//     has it can send the bytes, one time, with no access token. The home keeps
//     only its hash.
//
// "The link works one time" is decided as follows. The link is spent at the
// moment a PUT with the right secret is accepted and the home starts to read
// its body. Whatever happens after that (the connection breaks, more bytes
// arrive than were declared, the hash is different, the disk is full), a
// second PUT to the same link is refused, and the client asks for a new
// upload. A link that could be tried again would let a second sender replace
// bytes the first one sent. A PUT that is refused before its body is read
// (wrong secret, no Content-Length, or one that is not the declared size)
// spends nothing, because the home took no bytes from it.
//
// A link that was used answers "used" until its time in `expires`, also after
// a version took the bytes. Thus the home keeps the hash of the secret until
// then, and nothing more.
//
// The bytes go to a file in the directory this class is given, never into
// memory, and are read back only when a version is made from them. The
// records are in memory, as the sign-in state of this home is: a restart
// forgets every pending upload, and the files left behind are removed when
// the home starts.
//
// A PUT that is still arriving at the time in `expires` is stopped there, also
// when its sender went silent: the bytes could not be used any more, so they
// are not worth the disk or the connection.
//
// Nothing here knows about HTTP, MCP or the errors of the specification. Each
// method gives a result with a reason, and the caller turns it into the right
// error (see the comments on the result types).

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

export interface UploadsOptions {
  /** A directory for the bytes, used for nothing else. Files in it that a previous run left are removed. */
  dir: string;
  /** The largest `size` an upload can declare. */
  maxBytes: number;
  /** How long an upload lives, from `create` to `expires`. Default: 600, as for a download link. */
  lifetimeSeconds?: number;
  /** How many uploads one user can have waiting at one time. Default: 20. */
  maxPending?: number;
  /** The sum of the declared sizes one user can have waiting at one time. Default: four times `maxBytes`. */
  maxPendingBytes?: number;
  /** The clock. A test replaces it to move time. */
  now?: () => Date;
}

/**
 * What `create` gives. The caller builds the link from `upload` and `secret`
 * on the files origin (for example `<files origin>/u/<upload>/<secret>`) and
 * gives `upload`, the link and `expires` to the client. `secret` goes nowhere
 * else, and not into a log.
 *
 * A refusal: `invalid` is `invalid_request`; `too_large` is `too_large`;
 * `too_many` (the user has too much waiting) is also best given as
 * `too_large`, with the message, which says what to do.
 */
export type UploadCreated =
  | { ok: true; upload: string; secret: string; expires: string }
  | { ok: false; reason: 'invalid' | 'too_large' | 'too_many'; message: string };

export type ReceiveRefusal =
  /** No such link, a wrong secret, or an expired link: one answer for the three. */
  | 'not_found'
  /** The link was used before, whatever happened to its bytes after that. */
  | 'used'
  /** The PUT has no Content-Length, or it is not the declared size. Nothing was read and the link is not spent. */
  | 'wrong_length'
  /** More bytes arrived than were declared. Reading stopped at once. */
  | 'too_long'
  /** The body ended before the declared size. */
  | 'incomplete'
  /** All the bytes arrived and their hash is not the declared one. */
  | 'wrong_hash'
  /** The home could not store the bytes. */
  | 'failed';

/**
 * What `receive` gives. `status` is the HTTP status for the answer to the PUT.
 * It is null when the sender stopped before the end of the body: no status of
 * the specification is for that, and `400` would tell the client that it can
 * use the link again. The caller then closes the connection with no answer.
 */
export type UploadReceived = { ok: true; size: number } | { ok: false; reason: ReceiveRefusal; status: number | null; message: string };

export type UploadRefusal =
  /** No such upload, an upload of a different user, or one that was used or removed: one answer for all of them. */
  | 'unknown'
  /** Past `expires` and not yet removed. */
  | 'expired'
  /** No PUT has finished for it. */
  | 'empty'
  /** The PUT ended before all the bytes arrived: its connection broke, or its sender stopped. */
  | 'incomplete'
  /** The bytes that were sent do not have the declared size and hash. They were not kept. */
  | 'mismatch'
  /** The home could not store the bytes that were sent, or no longer has them. */
  | 'failed';

/**
 * What `peek` gives. Every refusal is `invalid_edit` in a `write` and in
 * `artifact_create`, and `invalid_request` for `bundle_upload`, with the
 * message.
 */
export type UploadPeek =
  | {
      ok: true;
      upload: string;
      /** The size and the hash that were declared, which the stored bytes were checked against. */
      size: number;
      sha256: string;
      /** The artifact the upload was made for (`id` of `artifact_upload`), if the client named one. */
      artifact: string | null;
      /** Where the bytes are, for a caller that reads them as a stream. */
      path: string;
      /**
       * Reads the bytes into memory. Call it only when the version is about to
       * be made, and in the same turn as `peek`: it throws an `Error` (with a
       * message for the caller, and no path in it) when the upload was removed
       * or its file was changed in between.
       */
      bytes(): Uint8Array;
    }
  | { ok: false; reason: UploadRefusal; message: string };

/** `used`: a version took the bytes. Only the link still has an answer. */
type State = 'waiting' | 'receiving' | 'received' | 'failed' | 'used';

interface UploadRecord {
  id: string;
  owner: string;
  artifact: string | null;
  size: number;
  sha256: string;
  secretHash: Buffer;
  /** Milliseconds. From this moment the upload is gone for every purpose. */
  expiresAt: number;
  state: State;
  /** Set when `state` is `failed`. */
  failure: 'incomplete' | 'mismatch' | 'failed' | null;
  file: string;
}

const FILE_NAME = /^up_[0-9a-f]{24}\.upload$/;

const USE_MESSAGES: Record<UploadRefusal, string> = {
  unknown:
    'There is no such upload for you at this home. An upload can be used only by the user who asked for it, in one stored version, before it expires. Call artifact_upload for a new one and send the file to its link.',
  expired: 'That upload expired before it was used. Call artifact_upload again and send the file to the new link.',
  empty: 'No file has arrived for that upload. Send the bytes to its upload link with one HTTP PUT, wait for the answer, then repeat this call.',
  incomplete:
    'The PUT for that upload ended before all the bytes arrived, for example because its connection broke, so this home did not keep them. An upload link works one time: call artifact_upload again, and send the whole file to the new link.',
  mismatch:
    'The bytes that were sent for that upload do not have the size and the SHA-256 hash that artifact_upload was given, so this home did not keep them. An upload link works one time: call artifact_upload again with the size and the hash of the exact file, and send the file to the new link.',
  failed: 'This home could not keep the bytes that were sent for that upload. Call artifact_upload again and send the file to the new link.',
};

// What `bytes()` says when the file is gone. It has no path in it, because an
// error that nobody expected can reach a client as it is.
const BYTES_GONE = 'The bytes of that upload are no longer at this home. Call artifact_upload again and send the file to the new link.';

// An upload with no user would belong to every caller that has none.
function isOwner(owner: unknown): owner is string {
  return typeof owner === 'string' && owner !== '';
}

const RECEIVE_ANSWERS: Record<ReceiveRefusal, { status: number | null; message: string }> = {
  not_found: { status: 404, message: 'This upload link is not valid, or it has expired. Call artifact_upload for a new link.' },
  used: { status: 409, message: 'This upload link was used before, and a link works one time. Call artifact_upload for a new link.' },
  wrong_length: { status: 400, message: 'This request must have a Content-Length, and it must be the size that artifact_upload was given. The link was not used up: send exactly that many bytes to it, or call artifact_upload again if the file has a different size.' },
  too_long: { status: 413, message: 'More bytes arrived than the size that artifact_upload was given. The link is used up: call artifact_upload again with the real size.' },
  incomplete: { status: null, message: 'The request ended before all the bytes that artifact_upload was told of arrived. The link is used up: call artifact_upload again and send the whole file.' },
  wrong_hash: { status: 422, message: 'The bytes do not have the SHA-256 hash that artifact_upload was given. The link is used up: call artifact_upload again with the hash of the exact file.' },
  failed: { status: 500, message: 'This home could not store the file. The link is used up: call artifact_upload again later.' },
};

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
    offset += bytesWritten;
  }
}

/** Tells a body that no more of it is wanted. */
async function stop(iterator: AsyncIterator<Uint8Array> | undefined): Promise<void> {
  try {
    await iterator?.return?.();
  } catch {
    // The body is of no use in any case.
  }
}

function wholeNumber(value: number | undefined, fallback: number, label: string, least: number): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || chosen < least) throw new TypeError(`Uploads: "${label}" must be a whole number of at least ${least}.`);
  return chosen;
}

export class Uploads {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly lifetimeMs: number;
  private readonly maxPending: number;
  private readonly maxPendingBytes: number;
  private readonly now: () => Date;
  private readonly records = new Map<string, UploadRecord>();
  // What a secret is compared with when the identifier names no upload, so
  // that the answer takes the same time as for a wrong secret.
  private readonly noSecret = randomBytes(32);

  constructor(options: UploadsOptions) {
    this.dir = options.dir;
    // No default: a home that forgot the limit must hear of it, and not run with a limit nobody chose.
    this.maxBytes = wholeNumber(options.maxBytes, Number.NaN, 'maxBytes', 0);
    this.lifetimeMs = wholeNumber(options.lifetimeSeconds, 600, 'lifetimeSeconds', 1) * 1000;
    this.maxPending = wholeNumber(options.maxPending, 20, 'maxPending', 1);
    this.maxPendingBytes = wholeNumber(options.maxPendingBytes, this.maxBytes * 4, 'maxPendingBytes', this.maxBytes);
    this.now = options.now ?? (() => new Date());
    mkdirSync(this.dir, { recursive: true });
    // The records of a previous run are gone, so nobody can use its files.
    for (const name of readdirSync(this.dir)) if (FILE_NAME.test(name)) this.removeFile(join(this.dir, name));
  }

  // --- artifact_upload ---

  /**
   * Makes an upload for `owner`, the identifier of the signed-in user. `size`
   * and `sha256` are the arguments of the tool as they came, and are checked
   * here. `artifact` is the `id` argument, already checked by the caller.
   * `limit` is the limit on the size for this upload, and the sentence that tells it.
   */
  create(owner: string, sizeArgument: unknown, sha256: unknown, artifact?: string, limit?: { bytes: number; message: string }): UploadCreated {
    if (!isOwner(owner)) {
      return { ok: false, reason: 'invalid', message: 'This home cannot tell which user asks for the upload. Sign in again, then repeat the call.' };
    }
    if (typeof sizeArgument !== 'number' || !Number.isInteger(sizeArgument) || sizeArgument < 0) {
      return { ok: false, reason: 'invalid', message: '"size" must be the size of the file in bytes: a whole number, 0 or more.' };
    }
    // JSON can carry `-0`. It is the size 0, and is kept as 0 so that no later comparison or result shows the difference.
    const size = sizeArgument === 0 ? 0 : sizeArgument;
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
      return { ok: false, reason: 'invalid', message: '"sha256" must be the SHA-256 hash of the bytes of the file, as 64 lower-case hexadecimal characters.' };
    }
    if (limit && size > limit.bytes) {
      return { ok: false, reason: 'too_large', message: `"size" is ${size} bytes. ${limit.message}` };
    }
    if (size > this.maxBytes) {
      return { ok: false, reason: 'too_large', message: `"size" is ${size} bytes. The largest upload this home accepts is ${this.maxBytes} bytes.` };
    }

    this.sweep();
    let mine = [...this.records.values()].filter(r => r.owner === owner && r.state !== 'used');
    if (mine.length >= this.maxPending) {
      // A failed upload holds no bytes. It is kept only so that its user can be
      // told why it failed, and it gives way to a new upload.
      for (const record of mine) if (record.state === 'failed') this.records.delete(record.id);
      mine = mine.filter(r => r.state !== 'failed');
    }
    if (mine.length >= this.maxPending) {
      return { ok: false, reason: 'too_many', message: `You have ${mine.length} uploads waiting at this home, the most it keeps for one user. Use them in an edit, or wait until they expire, then ask again.` };
    }
    const waiting = mine.reduce((sum, r) => sum + (r.state === 'failed' ? 0 : r.size), 0);
    if (waiting + size > this.maxPendingBytes) {
      return { ok: false, reason: 'too_many', message: `Your uploads that wait at this home have ${waiting} bytes, and it keeps at most ${this.maxPendingBytes} bytes for one user. Use them in an edit, or wait until they expire, then ask again.` };
    }

    let id: string;
    do id = `up_${randomBytes(12).toString('hex')}`;
    while (this.records.has(id));
    // 256 bits from the system's secure source.
    const secret = randomBytes(32).toString('base64url');
    // Whole seconds, because `expires` is given to the client in seconds.
    const expiresAt = Math.floor((this.now().getTime() + this.lifetimeMs) / 1000) * 1000;
    this.records.set(id, {
      id,
      owner,
      artifact: typeof artifact === 'string' ? artifact : null,
      size,
      sha256,
      secretHash: digest(secret),
      expiresAt,
      state: 'waiting',
      failure: null,
      file: join(this.dir, `${id}.upload`),
    });
    return { ok: true, upload: id, secret, expires: new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, 'Z') };
  }

  // --- The PUT ---

  /**
   * Takes the body of one HTTP PUT to an upload link. `identifier` and
   * `secret` come from the address of the request; `declaredLength` is its
   * Content-Length, or null when it has none, and such a request is refused.
   * Never throws: the answer says what to send back.
   */
  async receive(identifier: string, secret: string, body: AsyncIterable<Uint8Array>, declaredLength: number | null): Promise<UploadReceived> {
    const record = typeof identifier === 'string' ? this.records.get(identifier) : undefined;
    // Hashes of equal length are compared, so neither the time nor an error
    // tells how much of a guess was right.
    const matches = timingSafeEqual(digest(typeof secret === 'string' ? secret : ''), record?.secretHash ?? this.noSecret);
    if (!record || !matches || this.expired(record)) return this.refuse('not_found');
    // From here on the sender has shown the secret, so it can be told more.
    if (record.state !== 'waiting') return this.refuse('used');
    if (declaredLength !== record.size) return this.refuse('wrong_length');
    // No `await` comes between the check above and this line, so of two PUTs
    // that arrive together exactly one gets past it.
    record.state = 'receiving';

    const hash = createHash('sha256');
    let handle: FileHandle | undefined;
    let count = 0;
    let problem: ReceiveRefusal | null = null;
    let storing = true;
    let iterator: AsyncIterator<Uint8Array> | undefined;
    let silent = false;
    // A body can go silent, and then nothing arrives that would make the home look at the time.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>(resolve => {
      // The clock decides, as everywhere else. The timer only makes the home look at it.
      const look = (): void => {
        if (this.expired(record)) resolve('late');
        else timer = setTimeout(look, Math.max(1, record.expiresAt - this.now().getTime()));
      };
      look();
    });
    try {
      // `wx`: the file must be new. `0o600`: for the home only.
      handle = await open(record.file, 'wx', 0o600);
      storing = false;
      iterator = body[Symbol.asyncIterator]();
      for (;;) {
        const step = await Promise.race([iterator.next(), late]);
        // An upload that was removed, or that expired, while it arrived is not worth the disk.
        silent = step === 'late';
        if (step === 'late' || this.records.get(record.id) !== record || this.expired(record)) {
          problem = 'not_found';
          break;
        }
        if (step.done) break;
        const chunk = step.value;
        if (!(chunk instanceof Uint8Array)) {
          problem = 'failed';
          break;
        }
        count += chunk.byteLength;
        if (count > record.size) {
          problem = 'too_long';
          break;
        }
        hash.update(chunk);
        storing = true;
        await writeAll(handle, chunk);
        storing = false;
      }
    } catch {
      // A fault of the disk is the home's; a body that broke off is the sender's.
      problem = storing ? 'failed' : 'incomplete';
    } finally {
      clearTimeout(timer);
      await handle?.close().catch(() => {});
    }
    if (problem !== null) {
      const stopped = stop(iterator);
      // A body that went silent gives no answer to this either.
      if (!silent) await stopped;
    }
    if (problem === null && count < record.size) problem = 'incomplete';
    if (problem === null && hash.digest('hex') !== record.sha256) problem = 'wrong_hash';
    if (this.records.get(record.id) !== record) problem = 'not_found';

    if (problem !== null) {
      this.removeFile(record.file);
      record.state = 'failed';
      record.failure = problem === 'failed' || problem === 'incomplete' ? problem : 'mismatch';
      return this.refuse(problem);
    }
    record.state = 'received';
    return { ok: true, size: count };
  }

  // --- Use in an edit, a create or an import ---

  /**
   * Gives the bytes of an upload to the home when a call of `owner` names it.
   * It changes nothing about an upload that is good: an edit that fails for a
   * different reason leaves the upload as it was, so the client does not send
   * the file again. Call `consume` after the version that holds the bytes is
   * stored.
   */
  peek(owner: string, identifier: unknown): UploadPeek {
    const record = isOwner(owner) && typeof identifier === 'string' ? this.records.get(identifier) : undefined;
    // An upload of a different user gets the answer of one that is not there.
    if (!record || record.owner !== owner || record.state === 'used') return { ok: false, reason: 'unknown', message: USE_MESSAGES.unknown };
    if (this.expired(record)) return { ok: false, reason: 'expired', message: USE_MESSAGES.expired };
    // The file can be gone while the record says it is there (somebody cleaned
    // the directory). The caller must learn that here, as a refusal, and not
    // from an exception when it reads the bytes. The bytes are lost, so the
    // upload no longer counts as one that waits.
    if (record.state === 'received' && !this.fileIsWhole(record)) {
      this.removeFile(record.file);
      record.state = 'failed';
      record.failure = 'failed';
    }
    if (record.state === 'failed') {
      const reason = record.failure ?? 'failed';
      return { ok: false, reason, message: USE_MESSAGES[reason] };
    }
    if (record.state !== 'received') return { ok: false, reason: 'empty', message: USE_MESSAGES.empty };
    const { file, size } = record;
    return {
      ok: true,
      upload: record.id,
      size,
      sha256: record.sha256,
      artifact: record.artifact,
      path: file,
      bytes: () => {
        let read: Buffer;
        try {
          read = readFileSync(file);
        } catch {
          // The error of the system names the directory of the home.
          throw new Error(BYTES_GONE);
        }
        if (read.byteLength !== size) throw new Error(BYTES_GONE);
        return new Uint8Array(read);
      },
    };
  }

  /**
   * Uses up an upload after its bytes went into a stored version: the bytes go,
   * and the identifier is as if it were not there. True when
   * there was such an upload of `owner` with bytes.
   */
  consume(owner: string, identifier: unknown): boolean {
    const record = isOwner(owner) && typeof identifier === 'string' ? this.records.get(identifier) : undefined;
    if (!record || record.owner !== owner || record.state !== 'received') return false;
    this.removeFile(record.file);
    record.state = 'used';
    return true;
  }

  // --- Housekeeping ---

  /** Removes every upload that has expired, with its bytes. Gives the number removed. */
  sweep(): number {
    let removed = 0;
    for (const record of [...this.records.values()]) {
      if (!this.expired(record)) continue;
      this.remove(record);
      removed += 1;
    }
    return removed;
  }

  /** How much one user has waiting: what the two bounds are compared with. */
  pending(owner: string): { count: number; bytes: number } {
    let count = 0;
    let bytes = 0;
    for (const record of this.records.values()) {
      if (record.owner !== owner || record.state === 'used' || this.expired(record)) continue;
      count += 1;
      if (record.state !== 'failed') bytes += record.size;
    }
    return { count, bytes };
  }

  /** Removes every upload, for the end of a run. */
  clear(): void {
    for (const record of [...this.records.values()]) this.remove(record);
  }

  private expired(record: UploadRecord): boolean {
    return record.expiresAt <= this.now().getTime();
  }

  private fileIsWhole(record: UploadRecord): boolean {
    try {
      const found = statSync(record.file, { throwIfNoEntry: false });
      return found !== undefined && found.isFile() && found.size === record.size;
    } catch {
      return false;
    }
  }

  private remove(record: UploadRecord): void {
    this.records.delete(record.id);
    // A PUT that is still arriving removes its own file when it sees that the record is gone.
    if (record.state !== 'receiving') this.removeFile(record.file);
  }

  private removeFile(file: string): void {
    try {
      rmSync(file, { force: true });
    } catch {
      // A file that cannot be removed now is removed when the home next starts.
    }
  }

  private refuse(reason: ReceiveRefusal): UploadReceived {
    return { ok: false, reason, ...RECEIVE_ANSWERS[reason] };
  }
}
