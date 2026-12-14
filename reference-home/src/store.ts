// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Storage on the local file system. Every version is kept and never rewritten.
//
//   <data>/artifacts/<slug>/meta.json             what does not change between versions
//   <data>/artifacts/<slug>/versions/000001.json  one file per version, in order
//   <data>/artifacts/<slug>/blobs/<sha256>        file contents, stored once per hash
//   <data>/exports/<id>.zip                       bundles waiting to be downloaded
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
  changed: string[];
}

export interface StoredVersion {
  /** Position in the history, from 1. */
  seq: number;
  record: VersionRecord;
  /** Null when the files of an imported version were not in the bundle. */
  files: FileEntry[] | null;
}

export interface Meta {
  slug: string;
  title: string;
  kind: string;
  entry: string;
  /** User identifier of the person who created or imported the artifact. They are its owner. */
  created_by: string;
  origin?: { id: string; version: string };
}

const SLUG = /^[a-z0-9]{8,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const seqName = (seq: number) => `${String(seq).padStart(6, '0')}.json`;

export class Store {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    for (const dir of ['artifacts', 'exports', 'tmp']) mkdirSync(join(root, dir), { recursive: true });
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

  /** Every version of an artifact, oldest first. */
  versions(slug: string): StoredVersion[] {
    const dir = join(this.dir(slug), 'versions');
    return readdirSync(dir)
      .filter(name => /^\d{6}\.json$/.test(name))
      .sort()
      .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')) as StoredVersion);
  }

  readBlob(slug: string, sha256: string): Buffer {
    if (!SHA256.test(sha256)) throw new Error('Bad hash');
    return readFileSync(join(this.dir(slug), 'blobs', sha256));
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

  // --- Exported bundles waiting to be downloaded ---

  private exportFile(id: string): string {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('Bad export id');
    return join(this.root, 'exports', `${id}.zip`);
  }

  saveExport(bytes: Uint8Array): string {
    const id = randomBytes(16).toString('hex');
    writeFileSync(this.exportFile(id), bytes);
    return id;
  }

  readExport(id: string): Buffer | null {
    if (!/^[0-9a-f]{32}$/.test(id)) return null;
    const file = this.exportFile(id);
    return existsSync(file) ? readFileSync(file) : null;
  }

  /** Deletes exported bundles older than `maxAgeMs`. */
  sweepExports(maxAgeMs: number): void {
    const dir = join(this.root, 'exports');
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (Date.now() - statSync(file).mtimeMs > maxAgeMs) rmSync(file, { force: true });
    }
  }
}
