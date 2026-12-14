// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Writing and reading bundles (specification: "The bundle").

import { createHash } from 'node:crypto';
import { unzipSync, zipSync } from 'fflate';
import { isAddress } from './config.ts';
import type { Limits } from './config.ts';
import { Fail } from './errors.ts';
import { VERSION_ID, clashingPath, isPlainText, mediaType, pathProblem } from './paths.ts';
import type { Agent, FileEntry, VersionRecord } from './store.ts';

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export interface BundleInput {
  manifest: Record<string, unknown>;
  history: { spec: '0.1'; id: string; versions: VersionRecord[] };
  files: Map<string, Uint8Array>;
  /** Files of earlier versions, by version identifier. Empty for a "current" export. */
  earlier: Map<string, Map<string, Uint8Array>>;
}

export function buildBundle(input: BundleInput): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    'manifest.json': Buffer.from(JSON.stringify(input.manifest, null, 2) + '\n'),
    'history.json': Buffer.from(JSON.stringify(input.history, null, 2) + '\n'),
  };
  for (const [path, bytes] of input.files) entries[`files/${path}`] = bytes;
  for (const [version, files] of input.earlier) {
    for (const [path, bytes] of files) entries[`versions/${version}/${path}`] = bytes;
  }
  return zipSync(entries, { level: 6 });
}

export interface ReadBundle {
  title: string;
  origin: { id: string; version: string };
  /** Version records, oldest first. The last is the version in the manifest. */
  records: VersionRecord[];
  /** Files of each version that the bundle carries, by version identifier. */
  files: Map<string, FileEntry[]>;
  blobs: Map<string, Uint8Array>;
}

const bad = (message: string): never => {
  throw new Fail('invalid_request', `The bundle is not acceptable: ${message}`);
};

function isTime(text: unknown): text is string {
  return typeof text === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(text) && !Number.isNaN(Date.parse(text));
}

/** A version identifier as the specification allows. A bundle uses it as a folder name. */
function safeVersionId(value: unknown): value is string {
  return typeof value === 'string' && VERSION_ID.test(value);
}

function readAgent(value: unknown, where: string): Agent | undefined {
  if (value === undefined) return undefined;
  const a = value as Record<string, unknown>;
  const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 100 && isPlainText(v);
  if (typeof a !== 'object' || a === null || !text(a.provider) || !text(a.client) || typeof a.verified !== 'boolean') {
    bad(`${where}.author.agent is malformed.`);
  }
  if (a.model !== undefined && !text(a.model)) bad(`${where}.author.agent.model is malformed.`);
  // This home did not see the imported versions being made, so it cannot
  // vouch for the assistant labels in them, whatever the bundle says.
  return {
    provider: a.provider as string,
    client: a.client as string,
    ...(a.model !== undefined ? { model: a.model as string } : {}),
    verified: false,
  };
}

/** The most version records this home will take from one bundle. */
const MAX_RECORDS = 5000;

/**
 * Whether any entry of a zip file is marked as encrypted. Reads the central
 * directory. A zip it cannot follow is left for the unzip step to refuse.
 */
function hasEncryptedEntry(zip: Uint8Array): boolean {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) return false;
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== 0x02014b50) return false;
    if (view.getUint16(at + 8, true) & 1) return true;
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return false;
}

/**
 * Unpacks and checks a bundle. A bundle is hostile input: every path, size,
 * count and hash is checked, and nothing is written to disk here.
 */
export function readBundle(zip: Uint8Array, limits: Limits): ReadBundle {
  // Limits are enforced on what the zip directory declares, before anything is inflated…
  if (hasEncryptedEntry(zip)) bad('it has an encrypted entry.');
  let count = 0;
  let declared = 0;
  const names = new Set<string>();
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      filter: file => {
        // Folder entries are ignored. Every other entry is a plain file.
        if (file.name.endsWith('/')) return false;
        const folded = file.name.toLowerCase();
        if (names.has(folded)) throw new Fail('invalid_request', 'The bundle is not acceptable: two entries have the same name, or names that differ only by case.');
        names.add(folded);
        count += 1;
        declared += file.originalSize;
        if (count > limits.max_files * 4 + 2) throw new Fail('too_large', 'The bundle holds too many files.');
        if (file.originalSize > limits.max_file_bytes) throw new Fail('too_large', `A file in the bundle is larger than ${limits.max_file_bytes} bytes.`);
        if (declared > limits.max_artifact_bytes * 4) throw new Fail('too_large', 'The bundle is too large when unpacked.');
        return true;
      },
    });
  } catch (error) {
    if (error instanceof Fail) throw error;
    return bad('it is not a readable zip file.');
  }
  // …and again on what actually came out.
  let unpacked = 0;
  for (const bytes of Object.values(entries)) {
    if (bytes.length > limits.max_file_bytes) throw new Fail('too_large', `A file in the bundle is larger than ${limits.max_file_bytes} bytes.`);
    unpacked += bytes.length;
  }
  if (unpacked > limits.max_artifact_bytes * 4) throw new Fail('too_large', 'The bundle is too large when unpacked.');

  const json = (name: string): Record<string, unknown> => {
    const bytes = entries[name];
    if (!bytes) return bad(`${name} is missing.`);
    try {
      const value: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad(`${name} is not a JSON object.`);
      return value as Record<string, unknown>;
    } catch {
      return bad(`${name} is not valid JSON.`);
    }
  };
  const manifest = json('manifest.json');
  const history = json('history.json');

  if (manifest.spec !== '0.1' || history.spec !== '0.1') throw new Fail('unsupported', 'The bundle is not version 0.1 of the specification.');
  if (manifest.kind !== 'page') throw new Fail('unsupported', `This home does not support the kind "${String(manifest.kind)}".`);
  if ('access' in manifest) bad('manifest.json must not contain "access".');
  if (!isAddress(manifest.id)) bad('manifest.id is not an address the specification allows.');
  if (history.id !== manifest.id) bad('history.id does not match manifest.id.');
  const title = manifest.title;
  if (typeof title !== 'string' || [...title].length < 1 || [...title].length > 200 || !isPlainText(title)) bad('manifest.title must be 1 to 200 plain characters.');
  if (!safeVersionId(manifest.version)) bad('manifest.version is not an acceptable version identifier.');
  if (manifest.entry !== 'index.html') bad('the entry of a page must be index.html.');
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) bad('manifest.files is empty.');
  if ((manifest.files as unknown[]).length > limits.max_files) throw new Fail('too_large', `The artifact has more than ${limits.max_files} files.`);

  const blobs = new Map<string, Uint8Array>();
  const current: FileEntry[] = [];
  const paths: string[] = [];
  let total = 0;
  for (const item of manifest.files as Record<string, unknown>[]) {
    const path = item?.path;
    const problem = pathProblem(path);
    if (problem) bad(`a file path ${problem}.`);
    const p = path as string;
    if (paths.includes(p) || clashingPath(p, paths)) bad(`the path "${p}" is listed twice or clashes with another path.`);
    paths.push(p);
    const bytes = entries[`files/${p}`];
    if (!bytes) bad(`files/${p} is listed but missing.`);
    const hash = sha256(bytes!);
    if (bytes!.length !== item.size || hash !== item.sha256) bad(`files/${p} does not have the size and hash the manifest states.`);
    total += bytes!.length;
    blobs.set(hash, bytes!);
    // The media type is worked out again here rather than trusted.
    current.push({ path: p, type: mediaType(p), size: bytes!.length, sha256: hash });
  }
  if (total > limits.max_artifact_bytes) throw new Fail('too_large', `The artifact is larger than ${limits.max_artifact_bytes} bytes.`);
  if (!paths.includes('index.html')) bad('index.html is not among the files.');
  for (const name of Object.keys(entries)) {
    if (name.startsWith('files/') && !paths.includes(name.slice('files/'.length))) bad(`${name} is present but not listed in the manifest.`);
  }

  if (!Array.isArray(history.versions) || history.versions.length === 0) bad('history.versions is empty.');
  if ((history.versions as unknown[]).length > MAX_RECORDS) throw new Fail('too_large', `The bundle has more than ${MAX_RECORDS} versions.`);
  const records: VersionRecord[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of (history.versions as Record<string, any>[]).entries()) {
    const where = `history.versions[${i}]`;
    if (typeof raw !== 'object' || raw === null) bad(`${where} is not an object.`);
    if (!safeVersionId(raw.version)) bad(`${where}.version is not an acceptable version identifier.`);
    const folded = (raw.version as string).toLowerCase();
    if (seen.has(folded)) bad(`${where}.version repeats an earlier identifier.`);
    seen.add(folded);
    const expectedParent = i === 0 ? null : records[i - 1]!.version;
    if (raw.parent !== expectedParent) bad(`${where}.parent is not the version before it.`);
    if (!isTime(raw.created)) bad(`${where}.created is not a UTC time.`);
    if (i > 0 && Date.parse(raw.created) < Date.parse(records[i - 1]!.created)) bad(`${where} is older than the version before it.`);
    const name = raw.author?.name;
    if (typeof name !== 'string' || !name || name.length > 200 || !isPlainText(name)) bad(`${where}.author.name is missing or malformed.`);
    if (typeof raw.message !== 'string' || [...raw.message].length < 1 || [...raw.message].length > 200 || !isPlainText(raw.message)) {
      bad(`${where}.message must be 1 to 200 plain characters.`);
    }
    if (!Array.isArray(raw.changed) || raw.changed.length === 0 || raw.changed.length > limits.max_files * 2 || raw.changed.some((p: unknown) => pathProblem(p) !== null)) {
      bad(`${where}.changed must list at least one path.`);
    }
    const agent = readAgent(raw.author.agent, where);
    records.push({
      version: raw.version,
      parent: raw.parent,
      created: raw.created,
      author: { name, ...(agent ? { agent } : {}) },
      message: raw.message,
      changed: raw.changed,
    });
  }
  const last = records.at(-1)!;
  if (last.version !== manifest.version) bad('the last version in history.json is not the version in manifest.json.');
  if (last.created !== manifest.updated) bad('manifest.updated is not the time of the last version.');

  // Earlier versions, where the bundle carries their files under versions/<identifier>/.
  const files = new Map<string, FileEntry[]>([[last.version, current]]);
  for (const record of records.slice(0, -1)) {
    const prefix = `versions/${record.version}/`;
    const list: FileEntry[] = [];
    let size = 0;
    for (const [name, bytes] of Object.entries(entries)) {
      if (!name.startsWith(prefix)) continue;
      const path = name.slice(prefix.length);
      const problem = pathProblem(path);
      if (problem) bad(`a file path in ${prefix} ${problem}.`);
      if (clashingPath(path, list.map(f => f.path))) bad(`the path "${path}" in ${prefix} clashes with another path.`);
      const hash = sha256(bytes);
      size += bytes.length;
      blobs.set(hash, bytes);
      list.push({ path, type: mediaType(path), size: bytes.length, sha256: hash });
    }
    if (list.length > limits.max_files || size > limits.max_artifact_bytes) throw new Fail('too_large', `Version ${record.version} in the bundle is too large.`);
    if (list.length > 0) files.set(record.version, list);
  }

  // A bundle holds nothing but the manifest, the history, the files of the
  // exported version and folders for earlier versions in the history.
  const earlier = new Set(records.slice(0, -1).map(record => record.version));
  for (const name of Object.keys(entries)) {
    if (name === 'manifest.json' || name === 'history.json' || name.startsWith('files/')) continue;
    const [top, version, ...rest] = name.split('/');
    if (top === 'versions' && version !== undefined && earlier.has(version) && rest.length > 0) continue;
    bad('it has an entry that does not belong in a bundle.');
  }

  // Only the title, files and history are taken. Nothing else in the manifest is copied.
  return { title: title as string, origin: { id: manifest.id as string, version: last.version }, records, files, blobs };
}
