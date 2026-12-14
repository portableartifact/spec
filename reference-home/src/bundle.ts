// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Writing and reading bundles (specification: "The bundle").

import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';
import { unzipSync } from 'fflate';
import { DEFAULT_BUNDLE_FILES, DEFAULT_HISTORY_BYTES, DEFAULT_VERSIONS, isArtifactId } from './config.ts';
import type { Limits } from './config.ts';
import { Fail } from './errors.ts';
import { isCustomKind, isKindName } from './kinds.ts';
import { mediaTypeOf, tableType } from './media.ts';
import { VERSION_ID, capabilitiesProblem, characters, decodeUtf8, isPlainText, pathClash, pathProblem, sameNames } from './paths.ts';
import type { Agent, FileEntry, VersionRecord } from './store.ts';
import { SPEC_VERSION } from './version.ts';

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The limits that a reader applies. Without those for the bundle itself, the defaults of the configuration apply. */
export type BundleLimits = Pick<Limits, 'max_files' | 'max_file_bytes' | 'max_artifact_bytes'> & Partial<Pick<Limits, 'max_bundle_files' | 'max_bundle_bytes' | 'max_capabilities' | 'max_versions' | 'max_history_bytes'>>;

/**
 * The limits on one bundle. An export and an import apply the same numbers, so
 * that this home can import each bundle that it exports.
 *
 * `files` and `bytes` are for the files of all versions together, when they
 * are unpacked. `versions` and `history` are for the records in `history.json`
 * and for the bytes of it. An edit that goes above one of these two is refused
 * (see `Home.fitsBundle`): each export has the full history, so the artifact
 * could not move after that edit. `manifest` follows from the others: its
 * title, its entry and its capabilities are also in the history, and what it
 * says of one file is less than 1024 bytes, because a path has at most 255.
 */
export function bundleLimits(limits: BundleLimits): { files: number; bytes: number; versions: number; history: number; manifest: number } {
  const history = limits.max_history_bytes ?? DEFAULT_HISTORY_BYTES;
  return {
    files: limits.max_bundle_files ?? Math.max(DEFAULT_BUNDLE_FILES, limits.max_files),
    bytes: limits.max_bundle_bytes ?? limits.max_artifact_bytes * 4,
    versions: limits.max_versions ?? DEFAULT_VERSIONS,
    history,
    manifest: history + limits.max_files * 1024 + 64 * 1024,
  };
}

/** The most bytes that a bundle within the limits can have as a zip file, also when nothing in it gets smaller. */
export function largestBundle(limits: BundleLimits): number {
  const most = bundleLimits(limits);
  return most.bytes + most.history + most.manifest + (most.files + 2) * ENTRY_OVERHEAD + 1024;
}

/** The text of `manifest.json` and `history.json`, as `writeBundle` writes them. */
const dataText = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
const bytesOf = (value: unknown): number => Buffer.byteLength(dataText(value));

const NO_RECORDS = bytesOf({ versions: [] });
/** The bytes that one record adds to `history.json`. Their sum is `StoredVersion.history_bytes`. */
export const recordBytes = (record: VersionRecord): number => bytesOf({ versions: [record] }) - NO_RECORDS - 2;
/** The size of the `history.json` of an artifact whose records have `sum` bytes. */
export const historySize = (id: string, sum: number): number => bytesOf({ spec: SPEC_VERSION, id, versions: [] }) + sum + 2;

/** Says that a manifest or a history is larger than a reader with these limits takes, or null. */
export function dataProblem(name: 'manifest.json' | 'history.json', size: number, limits: BundleLimits): string | null {
  const most = bundleLimits(limits);
  const limit = name === 'history.json' ? most.history : most.manifest;
  if (size <= limit) return null;
  const why = name === 'history.json' ? '("max_history_bytes")' : '("max_history_bytes", and some room for each file of "max_files")';
  return `The file ${name} of the bundle has ${size} bytes. This home makes and takes a bundle in which it has at most ${limit} bytes ${why}.`;
}

/** Says that a history has more versions than this home keeps, or null. */
export function versionsProblem(count: number, limits: BundleLimits): string | null {
  const { versions } = bundleLimits(limits);
  return count <= versions ? null : `The history has ${count} versions. This home keeps at most ${versions} versions of one artifact ("max_versions"), and makes and takes no bundle with more.`;
}

/** One file for a bundle. Its bytes are read only when they are written, and one time for each hash. */
export interface BundleFile {
  sha256: string;
  bytes(): Uint8Array;
}

export interface BundleInput {
  /** The descriptor of the exported version, without `access` and `renders`. */
  manifest: Record<string, unknown>;
  history: { spec: string; id: string; versions: VersionRecord[] };
  files: Map<string, BundleFile>;
  /** Files of earlier versions, by version identifier. Empty for a "current" export. */
  earlier: Map<string, Map<string, BundleFile>>;
}

/** Runs on the thread pool, so that the home answers other requests while a large file is compressed. */
const deflate = promisify(deflateRaw) as (bytes: Uint8Array, options: { level: number }) => Promise<Uint8Array>;

interface Packed {
  crc: number;
  size: number;
  /** 8: Deflate. 0: stored, when Deflate makes it no smaller. */
  method: 0 | 8;
  body: Uint8Array;
}

async function pack(bytes: Uint8Array): Promise<Packed> {
  const small = await deflate(bytes, { level: 6 });
  const smaller = small.length < bytes.length;
  return { crc: crc32(bytes) >>> 0, size: bytes.length, method: smaller ? 8 : 0, body: smaller ? small : bytes };
}

/** The most bytes that one entry adds to a zip file besides its content: two headers and two times its name. */
export const ENTRY_OVERHEAD = 30 + 46 + 2 * (9 + 64 + 1 + 255);

/**
 * Writes a bundle, part by part. Versions of an artifact share most of their
 * files, so the content of a hash is read and compressed one time, however
 * many versions have it. The result has no zip64 fields: the limits of the
 * configuration keep it below the size that needs them.
 */
export async function* writeBundle(input: BundleInput): AsyncGenerator<Uint8Array> {
  const data = (value: unknown): BundleFile => {
    const bytes = Buffer.from(dataText(value));
    return { sha256: sha256(bytes), bytes: () => bytes };
  };
  const entries: [name: string, file: BundleFile][] = [
    ['manifest.json', data(input.manifest)],
    ['history.json', data(input.history)],
    ...[...input.files].map(([path, file]) => [`files/${path}`, file] as [string, BundleFile]),
  ];
  for (const [version, files] of input.earlier) for (const [path, file] of files) entries.push([`versions/${version}/${path}`, file]);

  const uses = new Map<string, number>();
  for (const [, file] of entries) uses.set(file.sha256, (uses.get(file.sha256) ?? 0) + 1);
  const kept = new Map<string, Packed>();
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, file] of entries) {
    const packed = kept.get(file.sha256) ?? (await pack(file.bytes()));
    const left = uses.get(file.sha256)! - 1;
    uses.set(file.sha256, left);
    if (left > 0) kept.set(file.sha256, packed);
    else kept.delete(file.sha256);

    const nameBytes = Buffer.from(name, 'utf8');
    // The fields that the two headers of an entry share.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    // Bit 11: the name is UTF-8.
    shared.writeUInt16LE(nameBytes.length === name.length ? 0 : 0x0800, 2);
    shared.writeUInt16LE(packed.method, 4);
    // 1 January 1980: the time of a version is in its record.
    shared.writeUInt16LE(0x0021, 8);
    shared.writeUInt32LE(packed.crc, 10);
    shared.writeUInt32LE(packed.body.length, 14);
    shared.writeUInt32LE(packed.size, 18);
    shared.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    yield Buffer.concat([local, shared, nameBytes]);
    yield packed.body;

    const central = Buffer.alloc(6);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(central, shared, rest, nameBytes);
    offset += 30 + nameBytes.length + packed.body.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  yield central;
  yield end;
}

/** What applies at one version: the values of the last record, up to that version, that has each field. */
export interface VersionState {
  title: string;
  entry: string;
  capabilities: string[];
}

export interface ReadBundle extends VersionState {
  kind: string;
  base?: string;
  origin: { id: string; version: string };
  /** Version records, oldest first. The last is the version in the manifest. */
  records: VersionRecord[];
  /** What applies at each version, in the sequence of `records`. */
  states: VersionState[];
  /** Files of each version that the bundle carries, by version identifier. */
  files: Map<string, FileEntry[]>;
  blobs: Map<string, Uint8Array>;
}

/**
 * Called when the kind and the format of the entry are known and before the
 * rest is checked. A home throws `unsupported` here for what it does not list.
 * `entryType` is null when the entry is not in the bundle and its name does
 * not tell the type.
 */
export type AcceptKind = (kind: string, base: string | undefined, entryType: string | null) => void;

const bad = (message: string): never => {
  throw new Fail('invalid_request', `The bundle is not acceptable: ${message}`);
};
const tooLarge = (message: string): never => {
  throw new Fail('too_large', message);
};

/** A time as the specification writes it, and one that a calendar has: not 30 February, and not 24:00. */
function isTime(text: unknown): text is string {
  if (typeof text !== 'string' || text.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(text)) return false;
  const at = Date.parse(text);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 19) === text.slice(0, 19);
}

/** A version identifier as the specification allows. A bundle uses it as a folder name. */
function safeVersionId(value: unknown): value is string {
  return typeof value === 'string' && VERSION_ID.test(value);
}

/** One line of 1 to `max` characters. */
function isLine(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && characters(value) <= max && isPlainText(value);
}

/** A title or a message: a line that has more than white space, as `artifact_create` and `artifact_edit` require. */
function isTitle(value: unknown): value is string {
  return isLine(value, 200) && value.trim() !== '';
}

function readAgent(value: unknown, where: string): Agent | undefined {
  if (value === undefined) return undefined;
  const a = value as Record<string, unknown>;
  if (typeof a !== 'object' || a === null || !isLine(a.provider, 100) || !isLine(a.client, 100) || typeof a.verified !== 'boolean') {
    return bad(`${where}.author.agent is malformed.`);
  }
  if (a.model !== undefined && !isLine(a.model, 100)) bad(`${where}.author.agent.model is malformed.`);
  // This home did not see the imported versions being made, so it cannot
  // vouch for the assistant labels in them, whatever the bundle says.
  return {
    provider: a.provider,
    client: a.client,
    ...(a.model !== undefined ? { model: a.model as string } : {}),
    verified: false,
  };
}

/** The forms of the descriptor schema for an address and for a media type. */
const ADDRESS = /^(https:\/\/[^\s/?#@]+([/?#][^\s]*)?|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?(\/[^\s]*)?)$/;
const MEDIA_TYPE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;

/**
 * What is wrong in the fields of a manifest that this home reads past: it
 * keeps none of them, and a manifest that does not obey its schema is refused
 * all the same.
 */
function unusedProblem(manifest: Record<string, unknown>): string | null {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const { home, context, lossy, origin, moved_to: movedTo, files } = manifest;
  if (!isObject(home) || !isLine(home.name, 200) || typeof home.mcp !== 'string' || !ADDRESS.test(home.mcp)) return '"home" must have a "name" of one line and the address "mcp"';
  if (context !== undefined && context !== 'CONTEXT.md') return '"context" can be only "CONTEXT.md"';
  if (lossy !== undefined && typeof lossy !== 'boolean') return '"lossy" must be true or false';
  if (origin !== undefined && (!isObject(origin) || !isArtifactId(origin.id) || !safeVersionId(origin.version))) return '"origin" must have the address "id" and the version identifier "version"';
  if (movedTo !== undefined && !isArtifactId(movedTo)) return '"moved_to" is not an address the specification allows';
  if (Array.isArray(files) && files.some(file => isObject(file) && (typeof file.type !== 'string' || !MEDIA_TYPE.test(file.type)))) return 'each item of "files" must have a media type in "type"';
  return null;
}

/** The last byte of the name of a folder. */
const SLASH = 0x2f;

interface ZipEntry {
  /** The CRC-32 and the size that the directory states. */
  crc: number;
  size: number;
}

/**
 * Reads the directory of a zip file: what the unzip step does not check or
 * does not report. Refuses an encrypted entry, a name that is not UTF-8, and
 * the zip64 format, which a bundle below the limits of this home never needs.
 */
function readDirectory(zip: Uint8Array): Map<string, ZipEntry> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const unreadable = () => bad('it is not a readable zip file.');
  let end = zip.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) return unreadable();
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count === 0xffff || at === 0xffffffff || (end >= 20 && view.getUint32(end - 20, true) === 0x07064b50)) tooLarge('The bundle is in the zip64 format, which this home does not read.');
  // A zip in one part has the two counts equal. Two readers that use a different one would see different entries.
  if (view.getUint16(end + 8, true) !== count) return unreadable();
  const found = new Map<string, ZipEntry>();
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== 0x02014b50) return unreadable();
    const nameEnd = at + 46 + view.getUint16(at + 28, true);
    if (nameEnd > zip.length) return unreadable();
    const next = nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    // A folder: ignored before each other check.
    if (nameEnd > at + 46 && zip[nameEnd - 1] === SLASH) {
      at = next;
      continue;
    }
    if (view.getUint16(at + 8, true) & 1) bad('it has an encrypted entry.');
    const name = decodeUtf8(zip.subarray(at + 46, nameEnd)) ?? bad('the name of an entry is not valid UTF-8.');
    const size = view.getUint32(at + 24, true);
    if (size === 0xffffffff || view.getUint32(at + 20, true) === 0xffffffff || view.getUint32(at + 42, true) === 0xffffffff) tooLarge('The bundle is in the zip64 format, which this home does not read.');
    found.set(name, { crc: view.getUint32(at + 16, true), size });
    at = next;
  }
  return found;
}

/** Unpacks a bundle in memory: each entry that is not a folder, within the limits. */
function unpackBundle(zip: Uint8Array, limits: BundleLimits): Map<string, Uint8Array> {
  const directory = readDirectory(zip);
  // These two are not files of the artifact, so `max_file_bytes` does not apply to them.
  const isData = (name: string) => name === 'manifest.json' || name === 'history.json';
  const most = bundleLimits(limits);
  const instead = 'At the other home, export the artifact with "versions": "current".';
  let count = 0;
  let declared = 0;
  const names = new Set<string>();
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      // Without this, a name that does not have the flag for UTF-8 is read as Latin-1.
      // The name of a folder is not looked at, so it can be anything that ends with the separator.
      filenameDecoder: bytes => (bytes.at(-1) === SLASH ? '/' : (decodeUtf8(bytes) ?? bad('the name of an entry is not valid UTF-8.'))),
      filter: file => {
        // Folder entries are ignored. Every other entry is a plain file.
        if (file.name.endsWith('/')) return false;
        const folded = file.name.toLowerCase();
        if (names.has(folded)) bad('two entries have the same name, or names that differ only by case.');
        names.add(folded);
        // Limits are enforced on what the zip directory declares, before anything is inflated…
        if (!isData(file.name)) count += 1;
        if (count > most.files) tooLarge(`The bundle has more than ${most.files} files, the most that this home takes in one bundle ("max_bundle_files"). ${instead}`);
        const problem = isData(file.name) ? dataProblem(file.name as 'manifest.json' | 'history.json', file.originalSize, limits) : null;
        if (problem) tooLarge(problem);
        if (!isData(file.name) && file.originalSize > limits.max_file_bytes) tooLarge(`A file of the bundle is larger than ${limits.max_file_bytes} bytes, the most that this home takes for one file ("max_file_bytes").`);
        if (!isData(file.name)) declared += file.originalSize;
        if (declared > most.bytes) tooLarge(`The files of the bundle have more than ${most.bytes} bytes when they are unpacked, the most that this home takes in one bundle ("max_bundle_bytes"). ${instead}`);
        return true;
      },
    });
  } catch (error) {
    if (error instanceof Fail) throw error;
    return bad('it is not a readable zip file.');
  }
  // …and the unzip step gives no more bytes than that. An entry that declares
  // fewer bytes than it has comes out cut, so its size and checksum are compared.
  const unpacked = new Map<string, Uint8Array>();
  for (const [name, bytes] of Object.entries(entries)) {
    const stated = directory.get(name);
    if (!stated || stated.size !== bytes.length || stated.crc !== crc32(bytes) >>> 0) bad('an entry does not have the size and the checksum that the zip file states for it.');
    unpacked.set(name, bytes);
  }
  return unpacked;
}

function readJson(entries: Map<string, Uint8Array>, name: string): Record<string, unknown> {
  const bytes = entries.get(name) ?? bad(`${name} is missing.`);
  let value: unknown;
  try {
    value = JSON.parse(decodeUtf8(bytes) ?? '');
  } catch {
    return bad(`${name} is not valid JSON.`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return bad(`${name} is not a JSON object.`);
  return value as Record<string, unknown>;
}

/**
 * Unpacks and checks a bundle. A bundle is hostile input: every path, size,
 * count and hash is checked, and nothing is written to disk here. The validity
 * checks of the kind are for the caller, who knows what the home lists. That
 * includes an earlier version with no entry file (K-ENTRY-1).
 */
export function readBundle(zip: Uint8Array, limits: BundleLimits, accept: AcceptKind = () => {}): ReadBundle {
  const entries = unpackBundle(zip, limits);
  const manifest = readJson(entries, 'manifest.json');
  const known = (spec: unknown): void => {
    if (spec !== SPEC_VERSION) throw new Fail('unsupported', `The bundle is not for version ${SPEC_VERSION} of the specification, the only version this home reads.`);
  };
  // Before anything else is looked at: a bundle of a different version can have different parts.
  known(manifest.spec);
  const history = readJson(entries, 'history.json');
  known(history.spec);
  const { kind, base, entry, title } = manifest;
  if (typeof kind !== 'string' || !isKindName(kind)) return bad('manifest.kind is not the name of a kind.');
  if (base !== undefined && (typeof base !== 'string' || !/^[a-z][a-z0-9-]*$/.test(base) || !isCustomKind(kind))) return bad('manifest.base must be a standard kind, and only an artifact of a custom kind has one.');
  const entryFault = pathProblem(entry);
  if (entryFault) return bad(`the path in manifest.entry ${entryFault}.`);
  const entryPath = entry as string;
  const entryBytes = entries.get(`files/${entryPath}`);
  accept(kind, base, entryBytes ? mediaTypeOf(entryPath, entryBytes) : tableType(entryPath));

  const unusedFault = unusedProblem(manifest);
  if (unusedFault) return bad(`manifest.json does not obey its schema: ${unusedFault}.`);
  for (const field of ['access', 'renders']) if (field in manifest) bad(`manifest.json must not contain "${field}".`);
  if (!isArtifactId(manifest.id)) return bad('manifest.id is not an address the specification allows.');
  if (history.id !== manifest.id) bad('history.id does not match manifest.id.');
  if (!isTitle(title)) return bad('manifest.title must be 1 to 200 plain characters, and not only white space.');
  if (!safeVersionId(manifest.version)) bad('manifest.version is not an acceptable version identifier.');
  const capabilities = manifest.capabilities ?? [];
  const capabilitiesFault = capabilitiesProblem(capabilities);
  if (capabilitiesFault) bad(`manifest.capabilities ${capabilitiesFault}.`);
  const maxNames = limits.max_capabilities ?? Infinity;
  if ((capabilities as string[]).length > maxNames) tooLarge(`The bundle has more than ${maxNames} capability names ("max_capabilities").`);
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) return bad('manifest.files is empty.');
  if (manifest.files.length > limits.max_files) tooLarge(`The artifact has more than ${limits.max_files} files, the most that this home takes ("max_files").`);

  const blobs = new Map<string, Uint8Array>();
  const keep = (path: string, bytes: Uint8Array): FileEntry => {
    const hash = sha256(bytes);
    blobs.set(hash, bytes);
    // The media type is worked out again here rather than trusted.
    return { path, type: mediaTypeOf(path, bytes), size: bytes.length, sha256: hash };
  };
  /** Checks the paths of one version together, and their size. */
  const checkVersion = (files: FileEntry[], where: string): void => {
    const clash = pathClash(files.map(f => f.path));
    if (clash) bad(clash[0] === clash[1] ? `the path "${clash[0]}" is listed twice in ${where}.` : `the paths "${clash[0]}" and "${clash[1]}" in ${where} cannot be in one artifact.`);
    if (files.length > limits.max_files) tooLarge(`The version in ${where} has more than ${limits.max_files} files, the most that this home takes ("max_files").`);
    if (files.reduce((sum, f) => sum + f.size, 0) > limits.max_artifact_bytes) tooLarge(`The version in ${where} has more than ${limits.max_artifact_bytes} bytes, the most that this home takes ("max_artifact_bytes").`);
  };

  const current: FileEntry[] = [];
  for (const item of manifest.files as (Record<string, unknown> | null)[]) {
    const problem = pathProblem(item?.path);
    if (problem) bad(`a file path ${problem}.`);
    const path = item!.path as string;
    const bytes = entries.get(`files/${path}`) ?? bad(`files/${path} is listed but missing.`);
    const file = keep(path, bytes);
    if (file.size !== item!.size || file.sha256 !== item!.sha256) bad(`files/${path} does not have the size and hash the manifest states.`);
    current.push(file);
  }
  checkVersion(current, 'files/');

  if (!Array.isArray(history.versions) || history.versions.length === 0) return bad('history.versions is empty.');
  const tooMany = versionsProblem(history.versions.length, limits);
  if (tooMany) tooLarge(tooMany);
  const records: VersionRecord[] = [];
  const states: VersionState[] = [];
  const seen = new Map<string, string>();
  for (const [i, raw] of (history.versions as Record<string, any>[]).entries()) {
    const where = `history.versions[${i}]`;
    if (typeof raw !== 'object' || raw === null) bad(`${where} is not an object.`);
    if (!safeVersionId(raw.version)) bad(`${where}.version is not an acceptable version identifier.`);
    const folded = (raw.version as string).toLowerCase();
    if (seen.has(folded)) bad(`${where}.version repeats an earlier identifier.`);
    const expectedParent = i === 0 ? null : records[i - 1]!.version;
    if (raw.parent !== expectedParent) bad(`${where}.parent is not the version before it.`);
    if (!isTime(raw.created)) bad(`${where}.created is not a UTC time.`);
    if (i > 0 && Date.parse(raw.created) < Date.parse(records[i - 1]!.created)) bad(`${where} is older than the version before it.`);
    const name = raw.author?.name;
    if (!isLine(name, 200)) return bad(`${where}.author.name is missing or malformed.`);
    if (!isTitle(raw.message)) bad(`${where}.message must be 1 to 200 plain characters, and not only white space.`);
    if (!Array.isArray(raw.changed) || raw.changed.some((p: unknown) => pathProblem(p) !== null)) {
      bad(`${where}.changed must be a list of paths.`);
    }
    if (raw.title !== undefined && !isTitle(raw.title)) bad(`${where}.title must be 1 to 200 plain characters, and not only white space.`);
    if (raw.entry !== undefined && pathProblem(raw.entry) !== null) bad(`${where}.entry is not an acceptable path.`);
    if (raw.capabilities !== undefined && capabilitiesProblem(raw.capabilities) !== null) bad(`${where}.capabilities is not a list of capability names.`);
    if (i === 0 && (raw.title === undefined || raw.entry === undefined)) bad('the first record in history.json must have "title" and "entry".');
    if (raw.restored_from !== undefined && (!safeVersionId(raw.restored_from) || seen.get(raw.restored_from.toLowerCase()) !== raw.restored_from)) bad(`${where}.restored_from is not an earlier version.`);
    seen.set(folded, raw.version);
    const agent = readAgent(raw.author.agent, where);
    records.push({
      version: raw.version,
      parent: raw.parent,
      created: raw.created,
      author: { name, ...(agent ? { agent } : {}) },
      message: raw.message,
      changed: raw.changed,
      ...(raw.title !== undefined ? { title: raw.title } : {}),
      ...(raw.entry !== undefined ? { entry: raw.entry } : {}),
      ...(raw.capabilities !== undefined ? { capabilities: raw.capabilities } : {}),
      ...(raw.restored_from !== undefined ? { restored_from: raw.restored_from } : {}),
    });
    const before = states.at(-1);
    states.push({ title: raw.title ?? before!.title, entry: raw.entry ?? before!.entry, capabilities: raw.capabilities ?? before?.capabilities ?? [] });
  }
  const last = records.at(-1)!;
  const now = states.at(-1)!;
  if (last.version !== manifest.version) bad('the last version in history.json is not the version in manifest.json.');
  if (last.created !== manifest.updated) bad('manifest.updated is not the time of the last version.');
  if (now.title !== title) bad('the title that history.json gives for the last version is not manifest.title.');
  if (now.entry !== entryPath) bad('the entry that history.json gives for the last version is not manifest.entry.');
  if (!sameNames(now.capabilities, capabilities as string[])) bad('the capabilities that history.json gives for the last version are not manifest.capabilities.');

  // A bundle holds nothing but the manifest, the history, the files of the
  // exported version and folders for earlier versions in the history.
  const listed = new Set(current.map(f => f.path));
  const earlier = new Map(records.slice(0, -1).map(record => [record.version, [] as FileEntry[]]));
  for (const [name, bytes] of entries) {
    if (name === 'manifest.json' || name === 'history.json') continue;
    if (name.startsWith('files/')) {
      if (!listed.has(name.slice('files/'.length))) bad(`${name} is present but not listed in the manifest.`);
      continue;
    }
    const [top, version = '', ...rest] = name.split('/');
    const files = top === 'versions' && rest.length > 0 ? earlier.get(version) : undefined;
    if (!files) return bad('it has an entry that does not belong in a bundle.');
    const path = rest.join('/');
    const problem = pathProblem(path);
    if (problem) bad(`a file path in versions/${version}/ ${problem}.`);
    files.push(keep(path, bytes));
  }
  const files = new Map<string, FileEntry[]>([[last.version, current]]);
  for (const record of records.slice(0, -1)) {
    const list = earlier.get(record.version)!;
    // The bundle does not have the files of this version. The version stays in the history.
    if (list.length === 0) continue;
    checkVersion(list, `versions/${record.version}/`);
    files.set(record.version, list);
  }

  // Only these are taken. Nothing else in the manifest is copied.
  return {
    title,
    kind,
    ...(base !== undefined ? { base } : {}),
    entry: entryPath,
    capabilities: capabilities as string[],
    origin: { id: manifest.id, version: last.version },
    records,
    states,
    files,
    blobs,
  };
}
