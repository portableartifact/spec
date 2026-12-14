// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The bundles that wait to be downloaded (specification: "Operations",
// `artifact_export` and Download links).
//
// Each person who can export an artifact can ask for a bundle again and
// again, so this file bounds what that costs. A version never changes: a
// second call for the same version gets a new link to the bundle that is
// there. Bundles are made one at a time. What waits, and what is being made,
// counts against a limit for each person and one for all of them together. A
// bundle goes when its last link ends.
//
// The records are in memory, as the key of the links is: a restart ends each
// link, so the files of an earlier run are removed at the start.

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Fail } from './errors.ts';
import type { StoredBytes } from './store.ts';

export interface ExportsOptions {
  /** A directory for the bundles, used for nothing else. */
  dir: string;
  /** The most bytes of bundles that one person can have waiting, and that all have together. */
  maxBytesOfOne: number;
  maxBytesOfAll: number;
  /** How long a link works. */
  lifetimeSeconds: number;
  now?: () => Date;
}

export interface Exported {
  id: string;
  size: number;
  sha256: string;
}

interface Waiting {
  owner: string;
  /** While the bundle is made: the most bytes it can have. After that: the bytes it has. */
  bytes: number;
  done: Promise<Exported>;
  id: string;
  /** Milliseconds, or null while the bundle is made. */
  expiresAt: number | null;
}

const FILE_NAME = /^[0-9a-f]{32}\.zip$/;

export class Exports {
  private readonly options: ExportsOptions;
  private readonly now: () => Date;
  /** By what the bundle holds. */
  private readonly waiting = new Map<string, Waiting>();
  /** Ends when the last bundle that somebody asked for is made. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(options: ExportsOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    mkdirSync(options.dir, { recursive: true });
    for (const name of readdirSync(options.dir)) if (FILE_NAME.test(name)) rmSync(join(options.dir, name), { force: true });
  }

  private file(id: string): string {
    return join(this.options.dir, `${id}.zip`);
  }

  /**
   * Gives the bundle for `key`: the one that waits, or a new one from `make`.
   * `plan` says the most bytes that a new one can have, and is called only for
   * a new one. Make the link just after this: the bundle stays for the time
   * that a link works.
   */
  async give(owner: string, key: string, plan: () => { most: number; make: () => AsyncIterable<Uint8Array> }): Promise<Exported> {
    this.sweep();
    let found = this.waiting.get(key);
    if (!found) {
      const { most, make } = plan();
      let mine = 0;
      let all = 0;
      for (const w of this.waiting.values()) {
        all += w.bytes;
        if (w.owner === owner) mine += w.bytes;
      }
      const { maxBytesOfOne, maxBytesOfAll } = this.options;
      if (mine + most > maxBytesOfOne) throw new Fail('too_large', `Your exports that wait at this home have ${mine} bytes, and with this one they can have more than ${maxBytesOfOne} bytes, the most it keeps for one user. Wait until their links end, then ask again.`);
      if (all + most > maxBytesOfAll) throw new Fail('too_large', `The exports that wait at this home can have more than ${maxBytesOfAll} bytes with this one, the most it keeps. Try again in some minutes.`);
      const id = randomBytes(16).toString('hex');
      const done = this.line.then(() => this.write(id, make()));
      // One bundle that fails does not stop the ones after it.
      this.line = done.catch(() => {});
      found = { owner, bytes: most, done, id, expiresAt: null };
      this.waiting.set(key, found);
    }
    const entry = found;
    let made: Exported;
    try {
      made = await entry.done;
    } catch (error) {
      if (this.waiting.get(key) === entry) this.waiting.delete(key);
      throw error;
    }
    entry.bytes = made.size;
    // One second more than a link, whose end is in whole seconds.
    entry.expiresAt = Math.max(entry.expiresAt ?? 0, this.now().getTime() + (this.options.lifetimeSeconds + 1) * 1000);
    return made;
  }

  private async write(id: string, parts: AsyncIterable<Uint8Array>): Promise<Exported> {
    const hash = createHash('sha256');
    let size = 0;
    const handle = await open(this.file(id), 'wx', 0o600);
    try {
      for await (const part of parts) {
        hash.update(part);
        size += part.length;
        await handle.writeFile(part);
      }
    } catch (error) {
      rmSync(this.file(id), { force: true });
      throw error;
    } finally {
      await handle.close();
    }
    return { id, size, sha256: hash.digest('hex') };
  }

  /** A bundle that is there, to send it as a stream, so that slow readers do not each hold a bundle in memory. */
  read(id: string): StoredBytes | null {
    for (const w of this.waiting.values()) {
      if (w.id === id && w.expiresAt !== null && w.expiresAt > this.now().getTime()) return { file: this.file(id), start: 0, size: w.bytes };
    }
    return null;
  }

  /** Removes each bundle whose last link ended. */
  sweep(): void {
    for (const [key, w] of this.waiting) {
      if (w.expiresAt === null || w.expiresAt > this.now().getTime()) continue;
      this.waiting.delete(key);
      rmSync(this.file(w.id), { force: true });
    }
  }

  /** Removes every bundle, for the end of a run. */
  clear(): void {
    for (const w of this.waiting.values()) if (w.expiresAt !== null) rmSync(this.file(w.id), { force: true });
    this.waiting.clear();
  }
}
