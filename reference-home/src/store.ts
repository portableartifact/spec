// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Storage on the local file system. Every version is kept and never rewritten.
//
//   <data>/store.json                             the format of this folder
//   <data>/artifacts/<slug>/meta.json             what does not change between versions
//   <data>/artifacts/<slug>/versions/000001.json  one file per version, in order
//   <data>/artifacts/<slug>/ids.json              the identifiers of the versions it was created with, in order
//   <data>/artifacts/<slug>/blobs/<sha256>        file contents, stored once per hash
//   <data>/exports/<id>.zip                       bundles waiting to be downloaded (see exports.ts)
//   <data>/tmp/<random>                           what is being written, before it is moved to its place
//
// An import can bring thousands of versions, so nothing that each request does
// reads all of them: a version is found by its position, and its position by
// its identifier (see `find`).
//
// Artifact paths and version identifiers are never used as file names here, so
// nothing a client sends can reach outside the data folder.
//
// The store uses synchronous file calls on purpose. Node runs one piece of
// JavaScript at a time, so a whole edit (read the current version, check it,
// write the next) runs without another request in between. A second process
// sharing the folder is still safe: a version is committed by hard-linking a
// finished file to its numbered name, which fails if that number is taken.

import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export interface FileEntry {
  path: string;
  type: string;
  size: number;
  sha256: string;
}

export interface Agent {
  provider: string;
  client: string;
  model?: string;
  verified: boolean;
}

export interface VersionRecord {
  version: string;
  parent: string | null;
  created: string;
  author: { name: string; agent?: Agent };
  message: string;
  /** Can be empty, for example for a version that changed only the title. */
  changed: string[];
  /** Each of the next three is there only when this version changed it. The first record has the title and the entry. */
  title?: string;
  entry?: string;
  capabilities?: string[];
  /** Only for a version that a `restore` made: the version whose files and entry it took. */
  restored_from?: string;
}

export interface StoredVersion {
  /** Position in the history, from 1. */
  seq: number;
  record: VersionRecord;
  /** Null when the files of an imported version were not in the bundle. */
  files: FileEntry[] | null;
  /** What applies at this version, so that nobody has to follow the records to find it. */
  title: string;
  entry: string;
  capabilities: string[];
  /**
   * The bytes that the records up to this one have in the `history.json` of a
   * bundle (`recordBytes` in bundle.ts). With this sum, an edit finds if the
   * history still fits in a bundle without a read of each earlier version. Not
   * there in a version that was stored before this home kept the sum.
   */
  history_bytes?: number;
}

/** Bytes on the disk that an answer sends as a stream, so that a slow reader does not hold them in memory. */
export interface StoredBytes {
  file: string;
  /** The position of the first byte. */
  start: number;
  size: number;
}

/** What never changes after the artifact is created. */
export interface Meta {
  slug: string;
  kind: string;
  /** Only for a custom kind: the standard kind whose rules the files also obey. */
  base?: string;
  /** User identifier of the person who created or imported the artifact. They are its owner. */
  created_by: string;
  origin?: { id: string; version: string };
}

const SLUG = /^[a-z0-9]{8,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const seqName = (seq: number) => `${String(seq).padStart(6, '0')}.json`;

/** What `store.json` of a data folder says. A change to the files above needs a new value. */
const FORMAT = 'portable-artifact-home-0.2';

/**
 * Refuses a data folder that a different version of this home wrote, before
 * anything is written to it. There is no migration: a folder of version 0.1
 * has no `store.json`.
 */
function checkFormat(root: string): void {
  const file = join(root, 'store.json');
  let found: unknown;
  if (existsSync(file)) {
    try {
      found = (JSON.parse(readFileSync(file, 'utf8')) as { format?: unknown } | null)?.format;
    } catch {
      found = undefined;
    }
    if (found === FORMAT) return;
  } else {
    const artifacts = join(root, 'artifacts');
    if (!existsSync(artifacts) || readdirSync(artifacts).length === 0) return;
  }
  throw new Error(
    `The data folder ${root} was written by a different version of this home. This version does not read it and does not change it. ` +
      'Set "data_dir" in the configuration to a new folder, or move the old folder away. To keep an artifact, export it with the version that wrote the folder.',
  );
}

/** The identifier this home gives to the version at a position. `n` is for a second try, when an imported version has the first one. */
export const homeVersionId = (seq: number, n = 1): string => (n === 1 ? `v${seq}` : `v${seq}-${n}`);

/**
 * How old something in `tmp` must be before it counts as left by a process that
 * stopped in the middle. The home writes it and moves it away in one turn, and
 * so does a second process on this folder, whose files must stay.
 */
const LEFT_AFTER_MS = 10 * 60_000;
const TMP_NAME = /^[0-9a-f]{16}$/;

/** How many artifacts the store remembers the number of versions of. */
const REMEMBERED = 10_000;

export class Store {
  readonly root: string;
  /** The last known position of each artifact. Only a place to start from: a different process can have added versions. */
  private readonly last = new Map<string, number>();

  constructor(root: string) {
    this.root = root;
    checkFormat(root);
    for (const dir of ['artifacts', 'exports', 'tmp']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'store.json'), JSON.stringify({ format: FORMAT }, null, 2) + '\n');
    this.sweep();
  }

  /** Removes what a process that stopped during a create, an import or an edit left in `tmp`. Nothing else names these files. */
  sweep(): void {
    const tmp = join(this.root, 'tmp');
    for (const name of readdirSync(tmp)) {
      if (!TMP_NAME.test(name)) continue;
      // A second process can have moved it away since the list was made.
      const found = statSync(join(tmp, name), { throwIfNoEntry: false });
      if (found && Date.now() - found.mtimeMs > LEFT_AFTER_MS) rmSync(join(tmp, name), { recursive: true, force: true });
    }
  }

  private dir(slug: string): string {
    if (!SLUG.test(slug)) throw new Error('Bad slug');
    return join(this.root, 'artifacts', slug);
  }

  /** A new address component: random, so it cannot be guessed, and never used before. */
  newSlug(): string {
    for (;;) {
      const slug = randomBytes(8).toString('hex');
      if (!existsSync(this.dir(slug))) return slug;
    }
  }

  listSlugs(): string[] {
    return readdirSync(join(this.root, 'artifacts')).filter(name => SLUG.test(name));
  }

  meta(slug: string): Meta | null {
    if (!SLUG.test(slug)) return null;
    const file = join(this.dir(slug), 'meta.json');
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8')) as Meta;
  }

  private versionFile(slug: string, seq: number): string {
    return join(this.dir(slug), 'versions', seqName(seq));
  }

  private at(slug: string, seq: number): StoredVersion {
    return JSON.parse(readFileSync(this.versionFile(slug, seq), 'utf8')) as StoredVersion;
  }

  /** The number of versions of an artifact, which is the position of the current one. */
  count(slug: string): number {
    let seq = this.last.get(slug) ?? readdirSync(join(this.dir(slug), 'versions')).filter(name => /^\d{6}\.json$/.test(name)).length;
    while (existsSync(this.versionFile(slug, seq + 1))) seq += 1;
    if (this.last.size >= REMEMBERED) this.last.clear();
    this.last.set(slug, seq);
    return seq;
  }

  /** The current version of an artifact. */
  latest(slug: string): StoredVersion {
    return this.at(slug, this.count(slug));
  }

  /** The versions at the positions from `first` to `last`, oldest first. */
  range(slug: string, first: number, last: number): StoredVersion[] {
    const found: StoredVersion[] = [];
    for (let seq = Math.max(1, first); seq <= last; seq += 1) found.push(this.at(slug, seq));
    return found;
  }

  /** Every version of an artifact, oldest first. For an export, which needs all of them, and for nothing that each request does. */
  versions(slug: string): StoredVersion[] {
    return this.range(slug, 1, this.count(slug));
  }

  /** The identifiers of the versions that the artifact was created or imported with, oldest first. */
  private firstIds(slug: string): string[] {
    const file = join(this.dir(slug), 'ids.json');
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as string[];
    // An artifact from before this file was there.
    const ids = this.versions(slug).map(v => v.record.version);
    const part = join(this.root, 'tmp', randomBytes(8).toString('hex'));
    writeFileSync(part, JSON.stringify(ids));
    renameSync(part, file);
    return ids;
  }

  /**
   * The position of a version, or null. An identifier is one the artifact was
   * created or imported with, or one that this home made later, and such an
   * identifier holds the position (see `homeVersionId`).
   */
  position(slug: string, version: string): number | null {
    const first = this.firstIds(slug).indexOf(version);
    if (first !== -1) return first + 1;
    const seq = Number(/^v([1-9]\d{0,8})(?:-\d+)?$/.exec(version)?.[1] ?? 0);
    return seq >= 1 && seq <= this.count(slug) && this.at(slug, seq).record.version === version ? seq : null;
  }

  /** The version with an identifier, or null. */
  find(slug: string, version: string): StoredVersion | null {
    const seq = this.position(slug, version);
    return seq === null ? null : this.at(slug, seq);
  }

  /** An identifier for the version at position `seq` that no earlier version has, also not in a different case. */
  versionId(slug: string, seq: number): string {
    // Each identifier that this home made later has a position of its own in it, so only the first ones can clash.
    const used = new Set(this.firstIds(slug).map(id => id.toLowerCase()));
    let n = 1;
    while (used.has(homeVersionId(seq, n))) n += 1;
    return homeVersionId(seq, n);
  }

  readBlob(slug: string, sha256: string): Buffer {
    if (!SHA256.test(sha256)) throw new Error('Bad hash');
    return readFileSync(join(this.dir(slug), 'blobs', sha256));
  }

  /** A part of a file, or all of it, to send as a stream. `size` is the size that the version states. */
  blobPart(slug: string, sha256: string, start: number, size: number): StoredBytes {
    if (!SHA256.test(sha256)) throw new Error('Bad hash');
    return { file: join(this.dir(slug), 'blobs', sha256), start, size };
  }

  hasBlob(slug: string, sha256: string): boolean {
    return SHA256.test(sha256) && existsSync(join(this.dir(slug), 'blobs', sha256));
  }

  /**
   * Creates an artifact with its first version, or with a whole imported
   * history. It is built in a temporary folder and moved into place in one
   * step, so a half-made artifact is never visible.
   */
  create(meta: Meta, versions: StoredVersion[], blobs: Map<string, Uint8Array>): void {
    const tmp = join(this.root, 'tmp', randomBytes(8).toString('hex'));
    mkdirSync(join(tmp, 'versions'), { recursive: true });
    mkdirSync(join(tmp, 'blobs'));
    try {
      for (const [sha256, bytes] of blobs) writeFileSync(join(tmp, 'blobs', sha256), bytes);
      for (const version of versions) writeFileSync(join(tmp, 'versions', seqName(version.seq)), JSON.stringify(version, null, 2));
      writeFileSync(join(tmp, 'ids.json'), JSON.stringify(versions.map(v => v.record.version)));
      writeFileSync(join(tmp, 'meta.json'), JSON.stringify(meta, null, 2));
      renameSync(tmp, this.dir(meta.slug));
    } catch (error) {
      rmSync(tmp, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Adds a version. Returns false, having changed nothing that can be seen, if
   * a version with that position already exists (someone else got there first).
   */
  commit(slug: string, version: StoredVersion, blobs: Map<string, Uint8Array>): boolean {
    const dir = this.dir(slug);
    const target = join(dir, 'versions', seqName(version.seq));
    if (existsSync(target)) return false;
    // Contents first. A blob is named by its hash, so writing one that is
    // already there, or one that ends up unused, harms nothing.
    for (const [sha256, bytes] of blobs) {
      const file = join(dir, 'blobs', sha256);
      if (existsSync(file)) continue;
      const part = join(this.root, 'tmp', randomBytes(8).toString('hex'));
      writeFileSync(part, bytes);
      renameSync(part, file);
    }
    // The version file is the commit. A hard link appears complete or not at
    // all, and fails if the name is taken.
    const part = join(this.root, 'tmp', randomBytes(8).toString('hex'));
    writeFileSync(part, JSON.stringify(version, null, 2));
    try {
      linkSync(part, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    } finally {
      unlinkSync(part);
    }
  }
}
