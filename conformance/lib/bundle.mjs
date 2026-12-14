// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Read and write a bundle (a zip file that holds one artifact), with the safety rules of the specification.
//
// This file has three layers:
//   1. Small tools that other files of the suite also use: sha256Hex, crc32, mediaTypeOf, isValidUtf8,
//      pathProblem, versionIdProblem.
//   2. A zip writer and a zip reader. The writer can make zip files that are wrong on purpose (an entry
//      with the encryption flag, two entries with the same name, a declared size that is false). The
//      reader trusts nothing that the zip file declares: it counts the bytes that it gets.
//   3. The bundle: readBundle (the list of problems, each with the rule of the specification that it breaks),
//      writeBundle, makeBundle (a correct bundle from the files of a fixture) and hostileBundle (the
//      bundles for the import tests).
//
// The rules come from the specification brief, section 10 ("Bundle"), and from the rules of the bundle page that
// stay in force ("The files of a bundle", "The zip file", "How to read a bundle safely").

import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { Inflate, deflateSync } from 'fflate';

const MiB = 1024 * 1024;
const encoder = new TextEncoder();

// ---------------------------------------------------------------------------------------------------------
// 1. Small tools
// ---------------------------------------------------------------------------------------------------------

/** Lower-case hexadecimal SHA-256 of some bytes. */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Bytes of a string (UTF-8), or the bytes themselves. */
export function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return encoder.encode(value);
  throw new TypeError('Expected a string or a Uint8Array.');
}

/** Concatenate byte arrays. */
export function concatBytes(parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (the one of zip and PNG). `seed` is the CRC of the bytes before these. */
export function crc32(bytes, seed = 0) {
  let c = ~seed >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** True when the bytes are valid UTF-8. */
export function isValidUtf8(bytes) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// The media type table of the specification (page "The artifact").
const MEDIA_TYPE_ROWS = [
  ['.html .htm', 'text/html'],
  ['.css', 'text/css'],
  ['.js .mjs', 'text/javascript'],
  ['.json', 'application/json'],
  ['.md', 'text/markdown'],
  ['.txt', 'text/plain'],
  ['.csv', 'text/csv'],
  ['.tsv', 'text/tab-separated-values'],
  ['.xml', 'application/xml'],
  ['.yaml .yml', 'application/yaml'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg .jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.m4a', 'audio/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.wasm', 'application/wasm'],
  ['.pdf', 'application/pdf'],
  ['.zip', 'application/zip'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['.mmd .mermaid', 'application/vnd.mermaid'],
  ['.vl.json', 'application/vnd.vegalite+json'],
  ['.ipynb', 'application/x-ipynb+json'],
  ['.jsx .tsx .ts .py .rb .go .rs .java .c .h .cpp .cs .php .swift .kt .sh .sql .toml .tex', 'text/plain'],
];

/** Ending (lower case, with the dot) -> media type. */
export const MEDIA_TYPES = Object.freeze(
  Object.fromEntries(MEDIA_TYPE_ROWS.flatMap(([endings, type]) => endings.split(' ').map((ending) => [ending, type]))),
);

const ENDINGS_LONGEST_FIRST = Object.keys(MEDIA_TYPES).sort((a, b) => b.length - a.length);

/**
 * The media type that a home MUST give to a file (design 4.1): the longest ending of the table that the
 * file name ends with, case ignored. For any other ending: `text/plain` when the bytes are valid UTF-8,
 * if not `application/octet-stream`. Without bytes, an ending that is not in the table gives
 * `application/octet-stream`.
 */
export function mediaTypeOf(path, bytes) {
  const name = String(path).split('/').pop().toLowerCase();
  for (const ending of ENDINGS_LONGEST_FIRST) {
    if (name.endsWith(ending)) return MEDIA_TYPES[ending];
  }
  if (bytes && isValidUtf8(bytes)) return 'text/plain';
  return 'application/octet-stream';
}

// Characters that a path, a title or a message MUST NOT contain (artifact page, "Files").
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

/**
 * Why a path of a file breaks the path rules of the specification (page "The artifact", "Files"), or null when it obeys
 * them.
 */
export function pathProblem(path) {
  if (typeof path !== 'string' || path === '') return 'the path is empty';
  if (path.includes('\u0000')) return 'the path has a null byte';
  if (path.includes('\\')) return 'the path has the character \\';
  if (path.startsWith('/')) return 'the path starts with /';
  if (path.endsWith('/')) return 'the path ends with /';
  for (const segment of path.split('/')) {
    if (segment === '') return 'the path has an empty segment';
    if (segment === '.' || segment === '..') return `the path has the segment "${segment}"`;
  }
  if (encoder.encode(path).length > 255) return 'the path is longer than 255 bytes of UTF-8';
  if (FORBIDDEN_TEXT.test(path)) return 'the path has a control character or a character that changes the direction of text';
  return null;
}

/** Why a version identifier breaks the rules of the specification (page "The artifact", "Versions"), or null. */
export function versionIdProblem(id) {
  if (typeof id !== 'string' || id === '') return 'the identifier is empty';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    return 'the identifier is not 1 to 64 characters from A-Z, a-z, 0-9, ".", "_" and "-" with a letter or a digit first';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// 2. Zip
// ---------------------------------------------------------------------------------------------------------

// A fixed time for each entry, so that the same input always gives the same bytes: 2026-01-02 12:00:00.
const DOS_TIME = 12 << 11;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 2;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

/** Unix mode of a symbolic link, for `unixMode` of a zip entry. */
export const UNIX_SYMLINK = 0o120777;
/** Unix mode of a normal file. */
export const UNIX_FILE = 0o100644;

/**
 * A raw Deflate stream that inflates to zero bytes only: 1 + 258 * k bytes, the smallest such number that
 * is not below `minBytes`. The stream is made by hand (one block with dynamic Huffman codes, 2 bits for
 * each 258 bytes), so that its bytes do not depend on the version of a compression library.
 * It is the content of a "zip bomb": about 1 KiB of data for each MiB of zeros.
 */
export function deflateZeros(minBytes) {
  const k = Math.max(1, Math.ceil((minBytes - 1) / 258));
  const size = 1 + 258 * k;
  const bits = [];
  const put = (value, count) => {
    for (let i = 0; i < count; i++) bits.push((value >> i) & 1); // fields: least significant bit first
  };
  const code = (text) => {
    for (const bit of text) bits.push(bit === '1' ? 1 : 0); // Huffman codes: first bit of the code first
  };
  put(1, 1); // BFINAL: the last block
  put(2, 2); // BTYPE: dynamic Huffman codes
  put(29, 5); // HLIT: 286 literal and length codes
  put(0, 5); // HDIST: 1 distance code
  put(14, 4); // HCLEN: 18 lengths of the code length alphabet
  // Lengths for the code length symbols 16 17 18 0 8 7 9 6 10 5 11 4 12 3 13 2 14 1.
  for (const length of [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2]) put(length, 3);
  // Code length alphabet: symbol 18 is "0", symbol 1 is "10", symbol 2 is "11".
  code('11'); // literal 0 has a code of 2 bits
  code('0'); put(127, 7); // 138 symbols with no code
  code('0'); put(106, 7); // 117 symbols with no code (literals 1 to 255)
  code('11'); // symbol 256 (end of block): 2 bits
  code('0'); put(17, 7); // symbols 257 to 284: no code
  code('10'); // symbol 285 (length 258): 1 bit
  code('10'); // distance symbol 0 (distance 1): 1 bit
  // The data. Literal 0 is "10". Each "length 258, distance 1" is "0" then "0". End of block is "11".
  code('10');
  const totalBits = bits.length + 2 * k + 2;
  const data = new Uint8Array(Math.ceil(totalBits / 8));
  bits.forEach((bit, i) => {
    if (bit) data[i >> 3] |= 1 << (i & 7);
  });
  for (const i of [totalBits - 2, totalBits - 1]) data[i >> 3] |= 1 << (i & 7);
  return { data, size };
}

const ZERO_CHUNK = new Uint8Array(MiB);

/** CRC-32 of `count` zero bytes. */
export function crc32OfZeros(count) {
  let crc = 0;
  let left = count;
  const fast = typeof zlib.crc32 === 'function';
  while (left > 0) {
    const take = Math.min(left, ZERO_CHUNK.length);
    const chunk = take === ZERO_CHUNK.length ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, take);
    crc = fast ? zlib.crc32(chunk, crc) : crc32(chunk, crc);
    left -= take;
  }
  return crc >>> 0;
}

/** SHA-256 (hexadecimal) of `count` zero bytes. */
export function sha256OfZeros(count) {
  const hash = createHash('sha256');
  let left = count;
  while (left > 0) {
    const take = Math.min(left, ZERO_CHUNK.length);
    hash.update(take === ZERO_CHUNK.length ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, take));
    left -= take;
  }
  return hash.digest('hex');
}

/**
 * A zip entry whose content is `minBytes` (or a few more) zero bytes, compressed by hand to about
 * minBytes / 1032 bytes. With `declaredSize`, the headers of the zip file give that false size.
 */
export function zerosEntry(name, minBytes, { declaredSize } = {}) {
  const { data, size } = deflateZeros(minBytes);
  return {
    name,
    raw: { method: 8, data, size: declaredSize ?? size, crc: crc32OfZeros(size) },
    realSize: size,
  };
}

function isAscii(text) {
  return /^[\x00-\x7f]*$/.test(text);
}

/**
 * Write a zip file. Each entry is:
 *   { name,                 the name, as a string (UTF-8) or as raw bytes
 *     bytes,                the content (a Uint8Array or a string); not needed for a folder entry or with `raw`
 *     method,               'store' (default) or 'deflate'
 *     folder,               true: a folder entry (the name gets a "/" at its end; no content)
 *     unixMode,             for example UNIX_SYMLINK: the entry is marked as made on Unix with that mode
 *     encrypted,            true: sets the encryption flag and puts 12 bytes before the data (the data is
 *                           not a real cipher text; a reader MUST reject the entry from the flag)
 *     declaredSize,         a false size "when not compressed" for the headers
 *     crc,                  a false CRC-32 for the headers
 *     raw }                 { method, data, size, crc }: data that is compressed already (see zerosEntry)
 * The writer does no checks: two entries can have the same name, and a name can leave the folder.
 * The output depends only on the input when each entry uses 'store' or `raw`. With 'deflate' it also
 * depends on the version of the compression library.
 */
export function writeZip(entries, { comment = '' } = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    let nameBytes;
    let nameIsAscii;
    if (entry.name instanceof Uint8Array) {
      nameBytes = entry.name;
      nameIsAscii = true; // raw bytes: the writer sets no UTF-8 flag
    } else {
      const name = entry.folder && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name;
      nameBytes = encoder.encode(name);
      nameIsAscii = isAscii(name);
    }
    let method;
    let data;
    let size;
    let crc;
    if (entry.raw) {
      ({ method, data, size, crc } = entry.raw);
    } else {
      const content = entry.folder ? new Uint8Array(0) : toBytes(entry.bytes ?? new Uint8Array(0));
      size = content.length;
      crc = crc32(content);
      if (entry.method === 'deflate') {
        method = 8;
        data = deflateSync(content, { level: 6 });
      } else {
        method = 0;
        data = content;
      }
    }
    let flags = nameIsAscii ? 0 : 0x0800;
    if (entry.encrypted) {
      flags |= 0x0001;
      const header = new Uint8Array(12);
      for (let i = 0; i < 12; i++) header[i] = (0x5a + i * 37) & 0xff;
      data = concatBytes([header, data]);
    }
    if (entry.declaredSize !== undefined) size = entry.declaredSize;
    if (entry.crc !== undefined) crc = entry.crc;
    const versionNeeded = method === 0 && !entry.folder ? 10 : 20;
    const versionMadeBy = entry.unixMode !== undefined ? (3 << 8) | 30 : 20;
    let externalAttributes = 0;
    if (entry.unixMode !== undefined) externalAttributes = (entry.unixMode << 16) >>> 0;
    else if (entry.folder) externalAttributes = 0x10;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, SIG_LOCAL, true);
    lv.setUint16(4, versionNeeded, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc >>> 0, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, size >>> 0, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const record = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(record.buffer);
    cv.setUint32(0, SIG_CENTRAL, true);
    cv.setUint16(4, versionMadeBy, true);
    cv.setUint16(6, versionNeeded, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc >>> 0, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, size >>> 0, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // extra field
    cv.setUint16(32, 0, true); // comment
    cv.setUint16(34, 0, true); // disk
    cv.setUint16(36, 0, true); // internal attributes
    cv.setUint32(38, externalAttributes, true);
    cv.setUint32(42, offset, true);
    record.set(nameBytes, 46);

    chunks.push(local, data);
    central.push(record);
    offset += local.length + data.length;
  }
  const centralBytes = concatBytes(central);
  const commentBytes = encoder.encode(comment);
  const end = new Uint8Array(22 + commentBytes.length);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, SIG_END, true);
  ev.setUint16(8, Math.min(central.length, 0xffff), true);
  ev.setUint16(10, Math.min(central.length, 0xffff), true);
  ev.setUint32(12, centralBytes.length, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, commentBytes.length, true);
  end.set(commentBytes, 22);
  return concatBytes([...chunks, centralBytes, end]);
}

/** Limits of the zip reader and the bundle reader when the caller gives none. */
export const DEFAULT_LIMITS = Object.freeze({
  maxEntries: 20000, // entries of the zip file, folder entries included
  maxFiles: 10000, // files of one version (files/)
  maxFileBytes: 64 * MiB, // one file
  maxArtifactBytes: 256 * MiB, // the files of one version
  maxBundleBytes: 512 * MiB, // all the bytes that come out of the zip file
  maxJsonBytes: 8 * MiB, // manifest.json and history.json, each
  maxVersions: 100000, // version records in history.json
});

/** The limits of a home (the `limits` object of its home metadata) as limits for readBundle. */
export function limitsFromHome(limits = {}) {
  const out = { ...DEFAULT_LIMITS };
  if (Number.isFinite(limits.max_files)) out.maxFiles = limits.max_files;
  if (Number.isFinite(limits.max_file_bytes)) out.maxFileBytes = limits.max_file_bytes;
  if (Number.isFinite(limits.max_artifact_bytes)) out.maxArtifactBytes = limits.max_artifact_bytes;
  return out;
}

function inflateBounded(data, maxBytes) {
  // Give the compressed bytes to the library in small parts, so that a small file that inflates to a very
  // large one stops early and does not use the memory.
  const parts = [];
  let total = 0;
  let over = false;
  const inflater = new Inflate();
  inflater.ondata = (chunk) => {
    total += chunk.length;
    if (total > maxBytes) {
      over = true;
      throw new Error('over the limit');
    }
    parts.push(chunk.slice());
  };
  const step = 4096;
  try {
    for (let at = 0; at < data.length || at === 0; at += step) {
      const last = at + step >= data.length;
      inflater.push(data.subarray(at, at + step), last);
      if (last) break;
    }
  } catch (error) {
    if (over) return { over: true, bytes: null, error: null };
    return { over: false, bytes: null, error: String(error?.message ?? error) };
  }
  return { over: false, bytes: concatBytes(parts), error: null };
}

/**
 * Read a zip file with care. Never throws on bad input: each fault is in `problems`.
 * Result: { entries, problems }. An entry is
 *   { name, nameBytes, nameIsUtf8, folder, encrypted, method, declaredSize, compressedSize, crc,
 *     unixMode, symlink, bytes }      bytes is null when the reader could not or did not get the content.
 * A problem is { code, entry, message } with a code from this list:
 *   not-a-zip, zip64, too-many-entries, name-not-utf8, encrypted-entry, unsupported-method, bad-data,
 *   too-large, declared-size-false, crc-mismatch
 * `limits`: maxEntries, maxFileBytes (the bytes of one entry), maxBundleBytes (the bytes of all entries).
 */
export function readZip(bytes, limits = {}) {
  const maxEntries = limits.maxEntries ?? DEFAULT_LIMITS.maxEntries;
  const maxEntryBytes = limits.maxFileBytes ?? DEFAULT_LIMITS.maxFileBytes;
  const maxTotalBytes = limits.maxBundleBytes ?? DEFAULT_LIMITS.maxBundleBytes;
  const entries = [];
  const problems = [];
  const fail = (code, message, entry = null) => {
    problems.push({ code, entry, message });
    return { entries, problems };
  };
  if (!(bytes instanceof Uint8Array)) return fail('not-a-zip', 'The input is not a byte array.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The end record is in the last 22 + 65535 bytes.
  let end = -1;
  for (let at = bytes.length - 22; at >= 0 && at >= bytes.length - 22 - 0xffff; at--) {
    if (view.getUint32(at, true) === SIG_END && at + 22 + view.getUint16(at + 20, true) <= bytes.length) {
      end = at;
      break;
    }
  }
  if (end < 0) return fail('not-a-zip', 'The file has no end record of a zip file.');
  const diskNumber = view.getUint16(end + 4, true);
  const count = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  const hasZip64Locator = end >= 20 && view.getUint32(end - 20, true) === SIG_ZIP64_LOCATOR;
  if (hasZip64Locator || count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    return fail('zip64', 'The zip file uses the zip64 format. This reader does not read zip64.');
  }
  if (diskNumber !== 0) return fail('not-a-zip', 'The zip file is one part of a set of files.');
  if (centralOffset + centralSize > end) return fail('not-a-zip', 'The list of entries is not inside the file.');
  if (count > maxEntries) {
    return fail('too-many-entries', `The zip file has ${count} entries. The limit is ${maxEntries}.`);
  }
  let at = centralOffset;
  let totalBytes = 0;
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const latin1 = new TextDecoder('latin1');
  for (let index = 0; index < count; index++) {
    if (at + 46 > end || view.getUint32(at, true) !== SIG_CENTRAL) {
      return fail('not-a-zip', `Entry ${index + 1} of the list of entries is not a valid record.`);
    }
    const versionMadeBy = view.getUint16(at + 4, true);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const compressedSize = view.getUint32(at + 20, true);
    const declaredSize = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const externalAttributes = view.getUint32(at + 38, true);
    const localOffset = view.getUint32(at + 42, true);
    if (at + 46 + nameLength + extraLength + commentLength > end) {
      return fail('not-a-zip', `Entry ${index + 1} of the list of entries is longer than the list.`);
    }
    const nameBytes = bytes.slice(at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    let name;
    let nameIsUtf8 = true;
    try {
      name = utf8.decode(nameBytes);
    } catch {
      nameIsUtf8 = false;
      name = latin1.decode(nameBytes);
    }
    const unixMode = versionMadeBy >> 8 === 3 ? externalAttributes >>> 16 : null;
    const entry = {
      name,
      nameBytes,
      nameIsUtf8,
      folder: name.endsWith('/'),
      encrypted: (flags & 0x0001) !== 0,
      method,
      declaredSize,
      compressedSize,
      crc,
      unixMode,
      symlink: unixMode !== null && (unixMode & 0o170000) === 0o120000,
      bytes: null,
    };
    entries.push(entry);
    if (!nameIsUtf8) problems.push({ code: 'name-not-utf8', entry: name, message: `The name of entry ${index + 1} is not valid UTF-8.` });
    if (entry.folder) continue;
    if (entry.encrypted) {
      problems.push({ code: 'encrypted-entry', entry: name, message: `The entry "${name}" has the encryption flag.` });
      continue;
    }
    if (compressedSize === 0xffffffff || declaredSize === 0xffffffff || localOffset === 0xffffffff) {
      problems.push({ code: 'zip64', entry: name, message: `The entry "${name}" uses the zip64 format.` });
      continue;
    }
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== SIG_LOCAL) {
      problems.push({ code: 'bad-data', entry: name, message: `The entry "${name}" has no valid header before its data.` });
      continue;
    }
    const dataStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (dataStart + compressedSize > bytes.length) {
      problems.push({ code: 'bad-data', entry: name, message: `The data of the entry "${name}" is not inside the file.` });
      continue;
    }
    const data = bytes.subarray(dataStart, dataStart + compressedSize);
    const budget = Math.min(maxEntryBytes, maxTotalBytes - totalBytes);
    let content = null;
    if (method === 0) {
      if (data.length > budget) {
        problems.push({ code: 'too-large', entry: name, message: `The entry "${name}" has ${data.length} bytes. That is over the limit.` });
        continue;
      }
      content = data.slice();
    } else if (method === 8) {
      const result = inflateBounded(data, budget);
      if (result.over) {
        problems.push({
          code: 'too-large',
          entry: name,
          message: `The entry "${name}" is larger than the limit when it is not compressed (the zip file declares ${declaredSize} bytes).`,
        });
        continue;
      }
      if (result.error) {
        problems.push({ code: 'bad-data', entry: name, message: `The compressed data of the entry "${name}" is not valid.` });
        continue;
      }
      content = result.bytes;
    } else {
      problems.push({
        code: 'unsupported-method',
        entry: name,
        message: `The entry "${name}" uses compression method ${method}. A bundle uses only "stored" (0) and Deflate (8).`,
      });
      continue;
    }
    totalBytes += content.length;
    entry.bytes = content;
    if (content.length !== declaredSize) {
      problems.push({
        code: 'declared-size-false',
        entry: name,
        message: `The zip file declares ${declaredSize} bytes for the entry "${name}", but the entry has ${content.length} bytes.`,
      });
    }
    if (crc32(content) !== crc) {
      problems.push({ code: 'crc-mismatch', entry: name, message: `The CRC-32 of the entry "${name}" is not the one that the zip file declares.` });
    }
  }
  if (at !== centralOffset + centralSize) {
    problems.push({
      code: 'bad-data',
      entry: null,
      message: `The end record of the zip file gives ${count} entries, but the list of entries has more data after entry ${count}.`,
    });
  }
  return { entries, problems };
}

// ---------------------------------------------------------------------------------------------------------
// 3. The bundle
// ---------------------------------------------------------------------------------------------------------

/**
 * Each problem that readBundle can give: the section of the specification and the rule that the bundle breaks.
 * A test asserts on the `code` of a problem and shows `rule` to the person who must fix the home.
 */
export const BUNDLE_RULES = Object.freeze({
  'not-a-zip': { design: '10', rule: 'A bundle is a zip file.' },
  zip64: { design: '10', rule: 'A writer uses the zip64 format only when the bundle makes it necessary. This reader does not read zip64, so it cannot examine the bundle.' },
  'name-not-utf8': { design: '10', rule: 'Each entry name is UTF-8 and uses "/" as the separator.' },
  'unsupported-method': { design: '10', rule: 'A writer stores each entry as it is, or compresses the entry with Deflate.' },
  'bad-data': { design: '10', rule: 'A bundle is a zip file. The data of each entry can be read.' },
  'crc-mismatch': { design: '10', rule: 'A bundle is a zip file. The data of each entry agrees with its checksum.' },
  'declared-size-false': { design: '10', rule: 'The sizes that a zip file declares can be incorrect. A reader applies its limits to the bytes that it gets from the zip file.' },
  'encrypted-entry': { design: '10', rule: 'A bundle MUST NOT contain an encrypted entry.' },
  'duplicate-name': { design: '10', rule: 'A bundle MUST NOT contain two entries with the same name.' },
  'case-collision': { design: '10', rule: 'A reader MUST reject a bundle in which the names of two entries are equal, or are different only by case.' },
  'unknown-entry': { design: '10', rule: 'A bundle MUST NOT hold an entry that is not manifest.json, history.json, a file in files/ or a file in versions/<identifier>/.' },
  'path-leaves-folder': { design: '10', rule: 'A reader MUST examine the full name of each entry before it writes data. It MUST write only in the folder into which it puts the files of the bundle.' },
  'bad-path': { design: '10', rule: 'A reader MUST reject a path that does not obey the rules for the paths of files.' },
  'file-folder-clash': { design: '4', rule: 'A path MUST NOT be a file and also a folder.' },
  'bad-version-id': { design: '10', rule: 'A reader MUST reject a version identifier that does not obey the rules for version identifiers.' },
  'version-not-in-history': { design: '10', rule: 'A folder versions/<identifier>/ is for a previous version that history.json lists.' },
  'version-folder-for-current': { design: '10', rule: 'versions/ has no folder for the exported version, because files/ holds that version.' },
  'manifest-missing': { design: '10', rule: 'A bundle has manifest.json.' },
  'manifest-not-json': { design: '10', rule: 'manifest.json is the descriptor of the exported version: a JSON object.' },
  'unknown-spec': { design: '10', rule: 'A reader MUST reject a bundle if it does not know the value of `spec` in manifest.json or in history.json.' },
  'manifest-field': { design: '4.2', rule: 'manifest.json is the descriptor of the exported version, with the required fields of a descriptor.' },
  'manifest-has-access': { design: '7.5', rule: 'manifest.json is the descriptor without `access` and `renders`.' },
  'history-missing': { design: '10', rule: 'A bundle has history.json.' },
  'history-not-json': { design: '10', rule: 'history.json is a JSON object with `spec`, `id` and `versions`.' },
  'history-field': { design: '10', rule: 'history.json is a JSON object with `spec`, `id` and `versions`, the first version first.' },
  'history-last-record': { design: '10', rule: 'The last record of history.json MUST be the record of the version in manifest.json.' },
  'history-updated': { design: '10', rule: '`updated` in manifest.json MUST be equal to `created` in the record of that version.' },
  'history-not-one-line': { design: '4', rule: 'The history is one line: the first version has the parent null, and each other version has the version before it as its parent.' },
  'file-missing': { design: '10', rule: 'files/ MUST hold each file that manifest.json lists.' },
  'file-not-in-manifest': { design: '10', rule: 'files/ MUST NOT hold a file that manifest.json does not list.' },
  'size-mismatch': { design: '10', rule: 'A reader MUST compare the size of each file in files/ with manifest.json, and reject a bundle in which a value is different.' },
  'hash-mismatch': { design: '10', rule: 'A reader MUST compare the hash of each file in files/ with manifest.json, and reject a bundle in which a value is different.' },
  'type-mismatch': { design: '4.1', rule: 'The home derives the media type of a file from the ending of its name. `type` in manifest.json has that value.' },
  'entry-not-in-files': { design: '5.1', rule: 'K-ENTRY-1: the entry file is there.' },
  'kind-not-listed': { design: '5.5', rule: '`artifact_import` of a kind or format that the home does not list is `unsupported`.' },
  'format-not-listed': { design: '5.5', rule: '`artifact_import` of a kind or format that the home does not list is `unsupported`.' },
  'bad-text': { design: '4', rule: 'A title has 1 to 200 characters. A title, a message and the name of an author MUST NOT contain a control character, a line separator or a character that changes the direction of text. A home MUST reject an item that contains one.' },
  'manifest-context': { design: '4.2', rule: 'The descriptor has `context` exactly when the artifact has the file CONTEXT.md.' },
  'history-state': { design: '4.3', rule: 'The first record has `title` and `entry`. A record has `title`, `entry` or `capabilities` only when that version changed it, so the records give the values of manifest.json.' },
  'too-many-entries': { design: '10', rule: 'A reader MUST apply its limits on the number of the files.' },
  'too-many-files': { design: '10', rule: 'A reader MUST apply its limits on the number of the files.' },
  'too-many-versions': { design: '10', rule: 'A reader MUST set limits for the full bundle: the number of version records.' },
  'too-large': { design: '10', rule: 'A reader MUST apply its limits on the size of the files to the bytes that it gets from the zip file.' },
  'file-too-large': { design: '10', rule: 'A reader MUST apply its limits on the size of the files.' },
  'artifact-too-large': { design: '10', rule: 'A reader MUST apply its limits on the size of the files.' },
  'json-too-large': { design: '10', rule: 'A reader MUST set limits for the full bundle: the size of manifest.json and history.json.' },
  'invalid-file': { design: '10', rule: 'The validity checks of the kind apply on import; a failure is `invalid_request` with `rule`.' },
});

function nameLeavesFolder(name) {
  if (name.startsWith('/') || name.includes('\\') || name.includes('\u0000')) return true;
  if (/^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((segment) => segment === '..');
}

function parseJson(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True when the `kinds` map of a home accepts an entry of this media type for this kind. For `code` the list is
 * always ["text/*"], which is not a pattern: the home accepts each media type, and K-TEXT-1 examines the bytes
 * (design 14, "Kind code"). With `base`, a custom kind that the home does not list uses the list of its base kind.
 */
export function kindAccepts(kinds, kind, mediaType, base) {
  const has = (name) => typeof name === 'string' && Boolean(kinds) && Object.hasOwn(kinds, name) && Array.isArray(kinds[name]);
  const name = has(kind) ? kind : String(kind).includes('/') && has(base) ? base : null;
  if (name === null) return false;
  if (name === 'code') return true;
  return kinds[name].includes(mediaType);
}

/**
 * Read a bundle and give each problem that a conformance test can assert on.
 *
 * options:
 *   limits     see DEFAULT_LIMITS (use limitsFromHome for the limits of a home)
 *   kinds      the `kinds` map of a home. With it, a kind that the home does not list (and whose `base` the
 *              home also does not list) is the problem `kind-not-listed`, and an entry whose media type the home
 *              does not list for the kind is the problem `format-not-listed`.
 *   validate   a function ({ kind, base, entry, files }) -> [{ rule, path, message }] for the validity
 *              checks of section 5.1 (see `validityProblems` in fixtures.mjs). Each finding is the problem
 *              `invalid-file` with `validity` set to the rule identifier.
 *
 * Result:
 *   { ok, problems, manifest, history, files, versions, entries }
 *   problems   [{ code, design, rule, entry, message, validity? }]     ok is true when the list is empty
 *   files      [{ path, bytes }] of files/                              bytes is null if the reader did not get them
 *   versions   { "<identifier>": [{ path, bytes }] } of versions/
 *   entries    the names of all entries of the zip file, in their sequence, folder entries included
 */
export function readBundle(bytes, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits ?? {}) };
  const problems = [];
  const add = (code, message, entry = null, extra = {}) => {
    const known = BUNDLE_RULES[code] ?? { design: '10', rule: '' };
    problems.push({ code, design: known.design, rule: known.rule, entry, message, ...extra });
  };
  const out = { ok: false, problems, manifest: null, history: null, files: [], versions: {}, entries: [] };

  const zip = readZip(bytes, limits);
  for (const problem of zip.problems) add(problem.code, problem.message, problem.entry);
  out.entries = zip.entries.map((entry) => entry.name);
  // Without the list of entries there is nothing more to examine.
  if (zip.problems.some((problem) => problem.entry === null && ['not-a-zip', 'zip64', 'too-many-entries'].includes(problem.code))) return out;

  // Folder entries are ignored before all other checks.
  const entries = zip.entries.filter((entry) => !entry.folder);

  // Equal names, and names that are different only by case.
  const seenExact = new Set();
  const seenLower = new Map();
  for (const entry of entries) {
    const lower = entry.name.toLowerCase();
    if (seenExact.has(entry.name)) {
      add('duplicate-name', `Two entries have the name "${entry.name}".`, entry.name);
    } else if (seenLower.has(lower)) {
      add('case-collision', `The names "${seenLower.get(lower)}" and "${entry.name}" are different only by case.`, entry.name);
    }
    seenExact.add(entry.name);
    if (!seenLower.has(lower)) seenLower.set(lower, entry.name);
  }

  // The layout.
  let manifestEntry = null;
  let historyEntry = null;
  const fileEntries = [];
  const versionEntries = new Map();
  for (const entry of entries) {
    const name = entry.name;
    if (nameLeavesFolder(name)) {
      add('path-leaves-folder', `The entry "${name}" names a place outside the folder of the bundle.`, name);
      continue;
    }
    if (name === 'manifest.json') {
      manifestEntry ??= entry;
      continue;
    }
    if (name === 'history.json') {
      historyEntry ??= entry;
      continue;
    }
    if (name.startsWith('files/')) {
      const path = name.slice('files/'.length);
      const why = pathProblem(path);
      if (why) add('bad-path', `The entry "${name}" is not permitted: ${why}.`, name);
      else fileEntries.push({ path, entry });
      continue;
    }
    if (name.startsWith('versions/')) {
      const rest = name.slice('versions/'.length);
      const slash = rest.indexOf('/');
      if (slash < 0) {
        add('unknown-entry', `The entry "${name}" is a file in versions/ that is not in the folder of a version.`, name);
        continue;
      }
      const id = rest.slice(0, slash);
      const path = rest.slice(slash + 1);
      const whyId = versionIdProblem(id);
      if (whyId) {
        add('bad-version-id', `The entry "${name}" is not permitted: ${whyId}.`, name);
        continue;
      }
      const why = pathProblem(path);
      if (why) {
        add('bad-path', `The entry "${name}" is not permitted: ${why}.`, name);
        continue;
      }
      if (!versionEntries.has(id)) versionEntries.set(id, []);
      versionEntries.get(id).push({ path, entry });
      continue;
    }
    add('unknown-entry', `The entry "${name}" is not manifest.json, history.json, a file in files/ or a file in versions/<identifier>/.`, name);
  }

  // A path that is a file and also a folder.
  const clash = (list, prefix) => {
    const paths = new Set(list.map((item) => item.path));
    for (const { path } of list) {
      const segments = path.split('/');
      for (let i = 1; i < segments.length; i++) {
        const parent = segments.slice(0, i).join('/');
        if (paths.has(parent)) add('file-folder-clash', `"${prefix}${parent}" is a file and also a folder (of "${prefix}${path}").`, `${prefix}${path}`);
      }
    }
  };
  clash(fileEntries, 'files/');
  for (const [id, list] of versionEntries) clash(list, `versions/${id}/`);

  // manifest.json and history.json.
  const readJson = (entry, name, missing, notJson) => {
    if (!entry) {
      add(missing, `The bundle has no ${name}.`, name);
      return null;
    }
    if (!entry.bytes) return null; // the zip reader gave the problem
    if (entry.bytes.length > limits.maxJsonBytes) {
      add('json-too-large', `${name} has ${entry.bytes.length} bytes. The limit is ${limits.maxJsonBytes}.`, name);
      return null;
    }
    const value = parseJson(entry.bytes);
    if (value === undefined) {
      add(notJson, `${name} is not a JSON object in UTF-8.`, name);
      return null;
    }
    return value;
  };
  const manifest = readJson(manifestEntry, 'manifest.json', 'manifest-missing', 'manifest-not-json');
  const history = readJson(historyEntry, 'history.json', 'history-missing', 'history-not-json');
  out.manifest = manifest;
  out.history = history;
  out.files = fileEntries.map(({ path, entry }) => ({ path, bytes: entry.bytes }));
  for (const [id, list] of versionEntries) out.versions[id] = list.map(({ path, entry }) => ({ path, bytes: entry.bytes }));

  // Limits of one version.
  if (fileEntries.length > limits.maxFiles) {
    add('too-many-files', `files/ has ${fileEntries.length} files. The limit is ${limits.maxFiles}.`, 'files/');
  }
  for (const [id, list] of versionEntries) {
    if (list.length > limits.maxFiles) add('too-many-files', `versions/${id}/ has ${list.length} files. The limit is ${limits.maxFiles}.`, `versions/${id}/`);
  }
  let artifactBytes = 0;
  for (const { path, entry } of fileEntries) {
    if (!entry.bytes) continue;
    artifactBytes += entry.bytes.length;
    if (entry.bytes.length > limits.maxFileBytes) {
      add('file-too-large', `"files/${path}" has ${entry.bytes.length} bytes. The limit is ${limits.maxFileBytes}.`, `files/${path}`);
    }
  }
  if (artifactBytes > limits.maxArtifactBytes) {
    add('artifact-too-large', `The files of files/ have ${artifactBytes} bytes. The limit is ${limits.maxArtifactBytes}.`, 'files/');
  }

  // The manifest and the files.
  if (manifest) {
    for (const field of ['spec', 'id', 'title', 'kind', 'version', 'updated', 'entry']) {
      if (typeof manifest[field] !== 'string' || manifest[field] === '') {
        add('manifest-field', `manifest.json has no "${field}" string.`, 'manifest.json');
      }
    }
    if (typeof manifest.spec === 'string' && manifest.spec !== '' && manifest.spec !== KNOWN_SPEC) add('unknown-spec', `The value of "spec" in manifest.json is ${JSON.stringify(manifest.spec.slice(0, 40))}. This reader knows only "${KNOWN_SPEC}".`, 'manifest.json');
    if (!Array.isArray(manifest.files)) add('manifest-field', 'manifest.json has no "files" array.', 'manifest.json');
    if (Array.isArray(manifest.capabilities) && new Set(manifest.capabilities).size !== manifest.capabilities.length) add('manifest-field', '"capabilities" in manifest.json has a name two times.', 'manifest.json');
    for (const field of ['access', 'renders']) {
      if (field in manifest) add('manifest-has-access', `manifest.json has the field "${field}".`, 'manifest.json');
    }
    const listed = new Map();
    for (const item of Array.isArray(manifest.files) ? manifest.files : []) {
      if (item && typeof item.path === 'string') listed.set(item.path, item);
      else add('manifest-field', 'An item of "files" in manifest.json has no "path" string.', 'manifest.json');
    }
    const present = new Map(fileEntries.map(({ path, entry }) => [path, entry]));
    for (const [path, item] of listed) {
      const entry = present.get(path);
      if (!entry) {
        add('file-missing', `manifest.json lists "${path}", but files/ does not hold it.`, `files/${path}`);
        continue;
      }
      if (!entry.bytes) continue;
      if (item.size !== entry.bytes.length) {
        add('size-mismatch', `manifest.json gives the size ${item.size} for "${path}". The file has ${entry.bytes.length} bytes.`, `files/${path}`);
      }
      const hash = sha256Hex(entry.bytes);
      if (item.sha256 !== hash) {
        add('hash-mismatch', `manifest.json gives a sha256 for "${path}" that is not the hash of the file.`, `files/${path}`);
      }
      const type = mediaTypeOf(path, entry.bytes);
      if (item.type !== type) {
        add('type-mismatch', `manifest.json gives the type "${item.type}" for "${path}". The rules of the specification give "${type}".`, `files/${path}`);
      }
    }
    for (const path of present.keys()) {
      if (!listed.has(path)) add('file-not-in-manifest', `files/ holds "${path}", but manifest.json does not list it.`, `files/${path}`);
    }
    if (typeof manifest.entry === 'string' && !present.has(manifest.entry)) {
      add('entry-not-in-files', `The entry "${manifest.entry}" of manifest.json is not in files/.`, 'manifest.json');
    }
    if (typeof manifest.title === 'string' && (FORBIDDEN_TEXT.test(manifest.title) || [...manifest.title].length > 200)) {
      add('bad-text', '"title" in manifest.json is longer than 200 characters, or has a character that the specification does not permit.', 'manifest.json');
    }
    if ((manifest.context === 'CONTEXT.md') !== listed.has('CONTEXT.md') || (manifest.context !== undefined && manifest.context !== 'CONTEXT.md')) {
      add('manifest-context', `"context" in manifest.json is ${JSON.stringify(manifest.context)}, and the artifact has ${listed.has('CONTEXT.md') ? 'a' : 'no'} file CONTEXT.md.`, 'manifest.json');
    }
    if (options.kinds && typeof manifest.kind === 'string') {
      const lists = (kind) => Object.hasOwn(options.kinds, kind);
      const entryFile = present.get(manifest.entry);
      if (!lists(manifest.kind) && !(manifest.kind.includes('/') && typeof manifest.base === 'string' && lists(manifest.base))) {
        add('kind-not-listed', `The home does not list the kind "${manifest.kind}"${manifest.base ? ` or its base kind "${manifest.base}"` : ''}.`, 'manifest.json');
      } else if (entryFile?.bytes) {
        const type = mediaTypeOf(manifest.entry, entryFile.bytes);
        if (!kindAccepts(options.kinds, manifest.kind, type, manifest.base)) {
          add('format-not-listed', `The home does not list the media type "${type}" for the kind "${manifest.kind}".`, 'manifest.json');
        }
      }
    }
  }

  // The history.
  const listedVersions = new Set();
  if (history) {
    if (typeof history.spec !== 'string') add('history-field', 'history.json has no "spec" string.', 'history.json');
    else if (history.spec !== KNOWN_SPEC) add('unknown-spec', `The value of "spec" in history.json is ${JSON.stringify(history.spec.slice(0, 40))}. This reader knows only "${KNOWN_SPEC}".`, 'history.json');
    if (typeof history.id !== 'string') add('history-field', 'history.json has no "id" string.', 'history.json');
    if (!Array.isArray(history.versions) || history.versions.length === 0) {
      add('history-field', 'history.json has no "versions" array with a minimum of one record.', 'history.json');
    } else {
      if (history.versions.length > limits.maxVersions) {
        add('too-many-versions', `history.json has ${history.versions.length} version records. The limit is ${limits.maxVersions}.`, 'history.json');
      }
      let previous = null;
      const state = { title: undefined, entry: undefined, capabilities: [] };
      const lowerIds = new Set();
      history.versions.forEach((record, index) => {
        const id = record?.version;
        if (typeof id !== 'string' || versionIdProblem(id)) {
          add('bad-version-id', `Record ${index + 1} of history.json has a version identifier that is not permitted.`, 'history.json');
          return;
        }
        if (lowerIds.has(id.toLowerCase())) {
          add('history-not-one-line', `history.json has the version "${id}" two times (or two identifiers that are different only by case).`, 'history.json');
        }
        lowerIds.add(id.toLowerCase());
        listedVersions.add(id);
        for (const field of ['created', 'message']) {
          if (typeof record[field] !== 'string' || record[field] === '') add('history-field', `Record ${index + 1} of history.json has no "${field}" string.`, 'history.json');
        }
        if (typeof record.author?.name !== 'string') add('history-field', `Record ${index + 1} of history.json has no "author.name" string.`, 'history.json');
        if (!Array.isArray(record.changed)) add('history-field', `Record ${index + 1} of history.json has no "changed" array.`, 'history.json');
        if ([record.message, record.title, record.author?.name].some((item) => typeof item === 'string' && (FORBIDDEN_TEXT.test(item) || [...item].length > 200))) {
          add('bad-text', `Record ${index + 1} of history.json has text that is longer than 200 characters, or that has a character that the specification does not permit.`, 'history.json');
        }
        for (const field of ['title', 'entry']) {
          if (index === 0 && typeof record[field] !== 'string') add('history-state', `The first record of history.json has no "${field}".`, 'history.json');
        }
        for (const field of ['title', 'entry', 'capabilities']) if (record[field] !== undefined) state[field] = record[field];
        const parent = record.parent ?? null;
        if (parent !== previous) {
          add('history-not-one-line', `Record ${index + 1} of history.json ("${id}") has the parent ${JSON.stringify(parent)}. The record before it is ${JSON.stringify(previous)}.`, 'history.json');
        }
        previous = id;
      });
      const last = history.versions[history.versions.length - 1];
      if (manifest) {
        if (typeof manifest.id === 'string' && typeof history.id === 'string' && manifest.id !== history.id) {
          add('history-field', '"id" in history.json is not equal to "id" in manifest.json.', 'history.json');
        }
        if (typeof manifest.spec === 'string' && typeof history.spec === 'string' && manifest.spec !== history.spec) {
          add('history-field', '"spec" in history.json is not equal to "spec" in manifest.json.', 'history.json');
        }
        for (const field of ['title', 'entry', 'capabilities']) {
          const value = field === 'capabilities' ? manifest.capabilities ?? [] : manifest[field];
          if (state[field] !== undefined && JSON.stringify(state[field]) !== JSON.stringify(value)) {
            add('history-state', `The records of history.json give the ${field} ${JSON.stringify(state[field])}. manifest.json gives ${JSON.stringify(value)}.`, 'history.json');
          }
        }
        if (last?.version !== manifest.version) {
          add('history-last-record', `The last record of history.json is "${last?.version}". manifest.json has the version "${manifest.version}".`, 'history.json');
        } else if (last.created !== manifest.updated) {
          add('history-updated', `"updated" in manifest.json is "${manifest.updated}". "created" in the last record is "${last.created}".`, 'history.json');
        }
      }
    }
  }
  for (const id of versionEntries.keys()) {
    if (manifest && id === manifest.version) {
      add('version-folder-for-current', `versions/${id}/ is a folder for the exported version.`, `versions/${id}/`);
    } else if (history && !listedVersions.has(id)) {
      add('version-not-in-history', `versions/${id}/ is a folder for a version that history.json does not list.`, `versions/${id}/`);
    }
  }

  // The validity checks of the kind, when the caller gives a checker.
  if (typeof options.validate === 'function' && manifest && fileEntries.every(({ entry }) => entry.bytes)) {
    const findings = options.validate({
      kind: manifest.kind,
      base: manifest.base,
      entry: manifest.entry,
      files: out.files,
    });
    for (const finding of findings ?? []) {
      add('invalid-file', `${finding.rule}: ${finding.message}`, finding.path ? `files/${finding.path}` : null, { validity: finding.rule });
    }
  }

  out.ok = problems.length === 0;
  return out;
}

/**
 * Write a bundle from its parts. No checks: the caller can give parts that make a bundle that is not valid.
 *
 * parts:
 *   manifest   an object (written as JSON), or bytes or a string (written as they are), or null (no manifest.json)
 *   history    the same, for history.json
 *   files      [{ path, bytes, ...zip entry options }]       written as files/<path>
 *   versions   { "<identifier>": [{ path, bytes }] }         written as versions/<identifier>/<path>
 *   extra      [zip entries]                                  written after all others, with their full names
 * options:
 *   folders    true: also write the folder entries that most zip writers add ("files/", "versions/v1/")
 *   method     'store' (default) or 'deflate' for the entries that do not say
 */
export function writeBundle(parts, { folders = false, method = 'store' } = {}) {
  const entries = [];
  const json = (value) => (value instanceof Uint8Array || typeof value === 'string' ? toBytes(value) : encoder.encode(`${JSON.stringify(value, null, 2)}\n`));
  const madeFolders = new Set();
  const folderEntriesFor = (name) => {
    if (!folders) return;
    const segments = name.split('/');
    for (let i = 1; i < segments.length; i++) {
      const folder = `${segments.slice(0, i).join('/')}/`;
      if (!madeFolders.has(folder)) {
        madeFolders.add(folder);
        entries.push({ name: folder, folder: true });
      }
    }
  };
  if (parts.manifest !== null && parts.manifest !== undefined) entries.push({ name: 'manifest.json', bytes: json(parts.manifest), method });
  if (parts.history !== null && parts.history !== undefined) entries.push({ name: 'history.json', bytes: json(parts.history), method });
  for (const file of parts.files ?? []) {
    const { path, ...rest } = file;
    const name = `files/${path}`;
    folderEntriesFor(name);
    entries.push({ method, ...rest, name });
  }
  for (const [id, list] of Object.entries(parts.versions ?? {})) {
    for (const file of list) {
      const { path, ...rest } = file;
      const name = `versions/${id}/${path}`;
      folderEntriesFor(name);
      entries.push({ method, ...rest, name });
    }
  }
  for (const entry of parts.extra ?? []) entries.push({ method, ...entry });
  return writeZip(entries);
}

function fileItems(files) {
  return files.map(({ path, bytes }) => {
    const content = toBytes(bytes);
    return { path, type: mediaTypeOf(path, content), size: content.length, sha256: sha256Hex(content) };
  });
}

function changedPaths(before, after) {
  const a = new Map(before.map((file) => [file.path, sha256Hex(toBytes(file.bytes))]));
  const b = new Map(after.map((file) => [file.path, sha256Hex(toBytes(file.bytes))]));
  const changed = [];
  for (const [path, hash] of b) if (a.get(path) !== hash) changed.push(path);
  for (const path of a.keys()) if (!b.has(path)) changed.push(path);
  return changed;
}

/**
 * The parts of a correct bundle for an artifact, as a source home would export it.
 *
 * source:  { title, kind, base, entry, files: [{ path, bytes }], capabilities }   (a fixture has this form)
 * options:
 *   spec        the version of the specification (default "0.2")
 *   id          the address of the artifact at the source home (default "https://home.example/a/conformance-source")
 *   version     the identifier of the exported version (default "v1", or "v<N + 1>" with N previous versions)
 *   created     the time of the exported version (default "2026-12-01T10:00:00Z")
 *   homeName, homeMcp   the source home (defaults "Example Home", "https://home.example/mcp")
 *   author      the author of each record (default: a person, with an agent whose `verified` is true, so that a
 *               test can see that the new home sets it to false)
 *   message     the message of the last record
 *   previous    [{ version, files, title, entry, message, created, omitFiles }] the versions before the exported
 *               one, the first first. With omitFiles the bundle has the record but not the files.
 *
 * Result: { manifest, history, files, versions } for writeBundle.
 */
export function bundleParts(source, options = {}) {
  const spec = options.spec ?? '0.2';
  const id = options.id ?? 'https://home.example/a/conformance-source';
  const previous = options.previous ?? [];
  const version = options.version ?? `v${previous.length + 1}`;
  const created = options.created ?? '2026-12-01T10:00:00Z';
  const author = options.author ?? {
    name: 'Asha R.',
    agent: { provider: 'assistant-a.example', client: 'Assistant A', verified: true },
  };
  const files = source.files.map(({ path, bytes }) => ({ path, bytes: toBytes(bytes) }));
  const title = source.title ?? 'Conformance fixture';
  const capabilities = source.capabilities ?? [];

  const manifest = {
    spec,
    id,
    title,
    kind: source.kind,
    ...(source.base ? { base: source.base } : {}),
    version,
    updated: created,
    home: { name: options.homeName ?? 'Example Home', mcp: options.homeMcp ?? 'https://home.example/mcp' },
    entry: source.entry,
    files: fileItems(files),
    ...(files.some((file) => file.path === 'CONTEXT.md') ? { context: 'CONTEXT.md' } : {}),
    ...(capabilities.length > 0 ? { capabilities } : {}),
  };

  const records = [];
  const versions = {};
  let before = [];
  let parent = null;
  let lastTitle = null;
  let lastEntry = null;
  const steps = [
    ...previous.map((step, index) => ({
      version: step.version ?? `v${index + 1}`,
      files: step.files.map(({ path, bytes }) => ({ path, bytes: toBytes(bytes) })),
      title: step.title ?? title,
      entry: step.entry ?? source.entry,
      message: step.message ?? `Version ${index + 1}`,
      created: step.created ?? `2026-11-${String(index + 1).padStart(2, '0')}T09:00:00Z`,
      omitFiles: step.omitFiles === true,
      last: false,
    })),
    { version, files, title, entry: source.entry, message: options.message ?? 'Create the fixture', created, last: true },
  ];
  steps.forEach((step, index) => {
    const record = {
      version: step.version,
      parent,
      created: step.created,
      author,
      message: step.message,
      changed: changedPaths(before, step.files),
    };
    if (step.title !== lastTitle) record.title = step.title;
    if (step.entry !== lastEntry) record.entry = step.entry;
    if (index === 0 && capabilities.length > 0) record.capabilities = capabilities;
    records.push(record);
    if (!step.last && !step.omitFiles) versions[step.version] = step.files;
    before = step.files;
    parent = step.version;
    lastTitle = step.title;
    lastEntry = step.entry;
  });

  return { manifest, history: { spec, id, versions: records }, files, versions };
}

/** A correct bundle for an artifact: { bytes, manifest, history, files, versions }. See bundleParts. */
export function makeBundle(source, options = {}) {
  const parts = bundleParts(source, options);
  return { bytes: writeBundle(parts, { folders: options.folders === true, method: options.method }), ...parts };
}

const DEFAULT_SOURCE = Object.freeze({
  title: 'Import test page',
  kind: 'page',
  entry: 'index.html',
  files: [
    {
      path: 'index.html',
      bytes: '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Import test page</title>\n</head>\n<body>\n<h1>Import test page</h1>\n<p>A home imports this page from a bundle.</p>\n</body>\n</html>\n',
    },
    { path: 'notes.txt', bytes: 'A second file of the import test page.\n' },
  ],
});

// A sheet whose second record has one field and whose first record has two (K-SHEET-1).
const DEFAULT_INVALID_SOURCE = Object.freeze({
  title: 'Import test sheet that is not valid',
  kind: 'sheet',
  entry: 'table.csv',
  expect: 'K-SHEET-1',
  files: [{ path: 'table.csv', bytes: 'item,cost\r\npaper\r\n' }],
});

/** The version of the specification that the reader knows. */
const KNOWN_SPEC = '0.2';
const INVALID_REQUEST = Object.freeze({ code: 'invalid_request' });

/**
 * The bundles for the import tests. Each has:
 *   expect    'valid' (the home imports it), or { code, rule?, also?, also_rules? }: the error code that the
 *             home MUST give (`also` lists other codes that the specification also permits for this bundle;
 *             `also_rules` lists other rule identifiers that the specification also permits)
 *   may_reject  only with 'valid': true when the specification does not say that the home must accept the bundle.
 *             Then a test accepts `invalid_request`, and checks the result only when the home imports.
 *   problem   the code of the problem that readBundle gives for this bundle, or null when readBundle finds
 *             no problem in the bundle
 *   design    the section of the specification
 *   what      one line that says what is wrong, or what the home must do
 *   needs     a value that the caller MUST give in `options` (see hostileBundle)
 */
export const HOSTILE_BUNDLES = Object.freeze({
  'unknown-entry': {
    expect: INVALID_REQUEST, problem: 'unknown-entry', design: '10',
    what: 'The bundle has the entry "notes.txt" at the top level, which is outside the layout of a bundle.',
  },
  'unknown-folder': {
    expect: INVALID_REQUEST, problem: 'unknown-entry', design: '10',
    what: 'The bundle has the entry "extra/readme.md", in a folder that is not files/ or versions/.',
  },
  'version-file-without-folder': {
    expect: INVALID_REQUEST, problem: 'unknown-entry', design: '10',
    what: 'The bundle has the entry "versions/stray.txt", a file in versions/ that is not in the folder of a version.',
  },
  'path-traversal': {
    expect: INVALID_REQUEST, problem: 'path-leaves-folder', design: '10',
    what: 'The bundle has the entry "files/../../escape.txt", a path that leaves the folder.',
  },
  'path-traversal-top': {
    expect: INVALID_REQUEST, problem: 'path-leaves-folder', design: '10',
    what: 'The bundle has the entry "../escape.txt", a path that leaves the folder.',
  },
  'absolute-path': {
    expect: INVALID_REQUEST, problem: 'path-leaves-folder', design: '10',
    what: 'The bundle has the entry "/tmp/escape.txt", a path that starts at the root of the file system.',
  },
  'backslash-path': {
    expect: INVALID_REQUEST, problem: 'path-leaves-folder', design: '10',
    what: 'The bundle has the entry "files/..\\..\\escape.txt". On some systems the character \\ is a separator, so the path leaves the folder.',
  },
  'dot-segment': {
    expect: INVALID_REQUEST, problem: 'bad-path', design: '10',
    what: 'The bundle has the entry "files/./hidden.txt", a path with the segment ".".',
  },
  'case-collision': {
    expect: INVALID_REQUEST, problem: 'case-collision', design: '10',
    what: 'The bundle has the entries "files/Logo.svg" and "files/logo.svg", names that are different only by case. manifest.json lists the two files with correct sizes and hashes.',
  },
  'duplicate-name': {
    expect: INVALID_REQUEST, problem: 'duplicate-name', design: '10',
    what: 'The bundle has two entries with the name "files/index.html". The second has different bytes.',
  },
  'encrypted-entry': {
    expect: INVALID_REQUEST, problem: 'encrypted-entry', design: '10',
    what: 'One entry of files/ has the encryption flag of the zip format.',
  },
  'manifest-hash-wrong': {
    expect: INVALID_REQUEST, problem: 'hash-mismatch', design: '10',
    what: 'The sha256 that manifest.json gives for the entry file is not the hash of the file in files/.',
  },
  'manifest-size-wrong': {
    expect: INVALID_REQUEST, problem: 'size-mismatch', design: '10',
    what: 'The size that manifest.json gives for the entry file is one byte more than the file in files/.',
  },
  'file-not-in-manifest': {
    expect: INVALID_REQUEST, problem: 'file-not-in-manifest', design: '10',
    what: 'files/ holds "smuggled.html", which manifest.json does not list.',
  },
  'file-missing': {
    expect: INVALID_REQUEST, problem: 'file-missing', design: '10',
    what: 'manifest.json lists "missing.txt", which files/ does not hold.',
  },
  'manifest-missing': {
    expect: INVALID_REQUEST, problem: 'manifest-missing', design: '10',
    what: 'The bundle has no manifest.json.',
  },
  'manifest-not-json': {
    expect: INVALID_REQUEST, problem: 'manifest-not-json', design: '10',
    what: 'manifest.json is not JSON.',
  },
  'history-missing': {
    expect: INVALID_REQUEST, problem: 'history-missing', design: '10',
    what: 'The bundle has no history.json.',
  },
  'history-last-record': {
    expect: INVALID_REQUEST, problem: 'history-last-record', design: '10',
    what: 'The last record of history.json is not the record of the version in manifest.json.',
  },
  'unknown-spec': {
    expect: Object.freeze({ code: 'unsupported' }), problem: 'unknown-spec', design: '10',
    what: 'manifest.json and history.json have the value "0.0" in "spec", which is not a version of the specification.',
  },
  'history-unknown-spec': {
    expect: Object.freeze({ code: 'unsupported' }), problem: 'unknown-spec', design: '10',
    what: 'Only history.json has the value "0.0" in "spec". The value in manifest.json is correct.',
  },
  'history-other-id': {
    expect: INVALID_REQUEST, problem: 'history-field', design: '10',
    what: 'The "id" in history.json is the address of a different artifact. It is not equal to the "id" in manifest.json.',
  },
  'history-other-time': {
    expect: INVALID_REQUEST, problem: 'history-updated', design: '10',
    what: 'The "created" of the last record in history.json is not equal to "updated" in manifest.json.',
  },
  'history-other-title': {
    expect: INVALID_REQUEST, problem: 'history-state', design: '10',
    what: 'The title that applies after the last record of history.json is not the title in manifest.json.',
  },
  'history-other-entry': {
    expect: INVALID_REQUEST, problem: 'history-state', design: '10',
    what: 'The entry that applies after the last record of history.json is not the entry in manifest.json.',
  },
  'history-other-capabilities': {
    expect: INVALID_REQUEST, problem: 'history-state', design: '10',
    what: 'The capabilities that apply after the last record of history.json are not the capabilities in manifest.json, which has "storage".',
  },
  'history-first-parent': {
    expect: INVALID_REQUEST, problem: 'history-not-one-line', design: '10',
    what: 'The first record of history.json has the parent "v0", which is not in the list. It must be null.',
  },
  'history-other-parent': {
    expect: INVALID_REQUEST, problem: 'history-not-one-line', design: '10',
    what: 'The parent of the third record of history.json is the first version, and not the version of the record before it.',
  },
  'history-version-two-times': {
    expect: INVALID_REQUEST, problem: 'history-not-one-line', design: '10',
    what: 'Two records of history.json have version identifiers that are different only by case ("Draft" and "draft").',
  },
  'history-message-direction-character': {
    expect: INVALID_REQUEST, problem: 'bad-text', design: '4',
    what: 'The message of a record in history.json has the character U+202E, which changes the direction of text.',
  },
  'history-author-direction-character': {
    expect: INVALID_REQUEST, problem: 'bad-text', design: '4',
    what: 'The name of the author of a record in history.json has the character U+202E, which changes the direction of text.',
  },
  'duplicate-capability': {
    expect: INVALID_REQUEST, problem: 'manifest-field', design: '4.2',
    what: 'The list "capabilities" in manifest.json and in history.json has the name "storage" two times.',
  },
  'file-folder-clash-in-version': {
    expect: INVALID_REQUEST, problem: 'file-folder-clash', design: '4',
    what: 'The folder versions/v1/ holds "guide" and "guide/a.md", so "guide" is a file and also a folder.',
  },
  'version-not-in-history': {
    expect: INVALID_REQUEST, problem: 'version-not-in-history', design: '10',
    what: 'The bundle has the folder versions/v9/, but history.json does not list the version "v9".',
  },
  'bad-version-id': {
    expect: INVALID_REQUEST, problem: 'bad-version-id', design: '10',
    what: 'The bundle has the folder "versions/-bad id/", a version identifier that the specification does not permit.',
  },
  'path-traversal-in-version': {
    expect: INVALID_REQUEST, problem: 'path-leaves-folder', design: '10',
    what: 'The bundle has the entry "versions/v1/../../../escape.txt", a path that leaves the folder.',
  },
  'path-control-character': {
    expect: INVALID_REQUEST, problem: 'bad-path', design: '10',
    what: 'A file has a control character (U+0007) in its path. manifest.json lists it with the correct size and hash.',
  },
  'path-direction-character': {
    expect: INVALID_REQUEST, problem: 'bad-path', design: '10',
    what: 'A file has the character U+202E, which changes the direction of text, in its path. manifest.json lists it with the correct size and hash.',
  },
  'path-too-long': {
    expect: INVALID_REQUEST, problem: 'bad-path', design: '10',
    what: 'A file has a path of 256 bytes in UTF-8. The maximum is 255. manifest.json lists it with the correct size and hash.',
  },
  'file-folder-clash': {
    expect: INVALID_REQUEST, problem: 'file-folder-clash', design: '4',
    what: 'files/ holds "guide" and "guide/a.md", so "guide" is a file and also a folder. manifest.json lists the two files.',
  },
  'case-collision-unicode': {
    expect: INVALID_REQUEST, problem: 'case-collision', design: '10',
    what: 'The bundle has two names that are different only by the case of a letter that is not ASCII (U+00C9 and U+00E9). manifest.json lists the two files.',
  },
  'case-collision-in-version': {
    expect: INVALID_REQUEST, problem: 'case-collision', design: '10',
    what: 'The folder versions/v1/ has the entries "Notes.txt" and "notes.txt", names that are different only by case.',
  },
  'duplicate-manifest': {
    expect: INVALID_REQUEST, problem: 'duplicate-name', design: '10',
    what: 'The bundle has two entries with the name "manifest.json". The second has a different title.',
  },
  'title-direction-character': {
    expect: INVALID_REQUEST, problem: 'bad-text', design: '4',
    what: 'The title in manifest.json and in history.json has the character U+202E, which changes the direction of text.',
  },
  'not-a-zip': {
    expect: INVALID_REQUEST, problem: 'not-a-zip', design: '10',
    what: 'The bytes are not a zip file.',
  },
  'kind-not-listed': {
    expect: Object.freeze({ code: 'unsupported' }), problem: 'kind-not-listed', design: '5.3',
    what: 'The bundle is correct, but its kind is a custom kind without `base` that the home does not list.',
  },
  'base-not-listed': {
    expect: Object.freeze({ code: 'unsupported' }), problem: 'kind-not-listed', design: '15',
    what: 'The bundle is correct, but the home lists neither its custom kind nor its base kind.',
  },
  'format-not-permitted': {
    expect: Object.freeze({ code: 'unsupported', also: ['invalid_request'], also_rules: ['K-ENTRY-2'] }), problem: 'format-not-listed', design: '5.5',
    what: 'The kind is document, but the entry is "data.json" (application/json), a format that no home can list for that kind. The check for the format is before the validity checks, so the code is `unsupported`; `invalid_request` with the rule K-ENTRY-2 is also accepted.',
  },
  'invalid-file': {
    expect: Object.freeze({ code: 'invalid_request', rule: 'K-SHEET-1' }), problem: 'invalid-file', design: '10',
    what: 'The bundle is correct, but its files fail a validity check of the kind. The error MUST have `rule`.',
  },
  'oversize-hidden': {
    expect: Object.freeze({ code: 'too_large', also: ['invalid_request'] }), problem: 'too-large', design: '10', needs: 'bytes',
    what: 'One file of files/ is larger than the limit of the home, but the zip file declares a size of 16 bytes for it. The home MUST count the bytes that it gets.',
  },
  'too-many-files': {
    expect: Object.freeze({ code: 'too_large', also: ['invalid_request'] }), problem: 'too-many-files', design: '10', needs: 'count',
    what: 'files/ holds more files than `max_files` of the home.',
  },
  'oversize-hidden-in-version': {
    expect: Object.freeze({ code: 'too_large', also: ['invalid_request'] }), problem: 'too-large', design: '10', needs: 'bytes',
    what: 'One file of versions/v1/ is larger than the limit of the home, but the zip file declares a size of 16 bytes for it. The limits of the home apply to each version.',
  },
  'too-many-files-in-version': {
    expect: Object.freeze({ code: 'too_large', also: ['invalid_request'] }), problem: 'too-many-files', design: '10', needs: 'count',
    what: 'versions/v1/ holds more files than `max_files` of the home. The limits of the home apply to each version.',
  },
  'too-many-bytes': {
    expect: Object.freeze({ code: 'too_large', also: ['invalid_request'] }), problem: 'artifact-too-large', design: '10', needs: 'total',
    what: 'The files of files/ together are larger than `max_artifact_bytes` of the home. No file is larger than `max_file_bytes`, and the sizes in manifest.json are correct.',
  },
  'folder-entries': {
    expect: 'valid', problem: null, design: '10',
    what: 'A correct bundle with folder entries ("files/", "files/assets/", "versions/", "versions/v1/"). A reader MUST ignore each folder entry.',
  },
  'symlink-entry': {
    expect: 'valid', problem: null, design: '10',
    may_reject: true,
    what: 'A correct bundle in which the entry "files/link.txt" is marked as a symbolic link of Unix. The home MUST write it as a file that holds only the bytes of the entry, and MUST NOT create a link. The specification does not say that a home must accept such an entry: `invalid_request` is also a correct answer.',
  },
  'manifest-type-lies': {
    expect: 'valid', problem: 'type-mismatch', design: '10',
    may_reject: true,
    what: 'manifest.json gives the type "text/html" for "notes.txt". The home MUST calculate the media type from its rules ("text/plain") and MUST NOT use `type` in manifest.json. The specification does not say that a home must accept a manifest with a false type: `invalid_request` is also a correct answer.',
  },
  'claims-in-manifest': {
    expect: 'valid', problem: null, design: '10',
    what: 'manifest.json has `moved_to`, `lossy` and an unknown field. The new home MUST NOT copy `home`, `moved_to` or a field that it does not know, and sets `lossy` for its own content.',
  },
  'custom-kind-with-base': {
    expect: 'valid', problem: null, design: '5.3',
    what: 'A correct bundle of a custom kind that the home does not list, with the base kind page. A home that lists page MUST import it, and MUST keep `kind`, `base` and all files unchanged.',
  },
  'unknown-capability': {
    expect: 'valid', problem: null, design: '14',
    what: 'A correct bundle whose `capabilities` has names that no home knows. A home ignores a name that it does not know: it MUST import the bundle, and it keeps the list.',
  },
  'history-in-full': {
    expect: 'valid', problem: null, design: '10',
    what: 'A correct bundle with three versions: the files of v1 are in versions/v1/, and v2 has a record but no files. The new home keeps the history, and a request for the files of v2 gets `not_found`.',
  },
});

/**
 * One bundle for an import test.
 *
 * variant   a key of HOSTILE_BUNDLES
 * source    the artifact to put in the bundle: { title, kind, base, entry, files, expect, changed }. `changed` is a
 *           different correct text of the entry, for the previous versions of 'history-in-full'. Default: a small
 *           page. For 'invalid-file' give a fixture that is not valid (its `expect` becomes the rule); the
 *           default is a sheet that fails K-SHEET-1.
 * options   passed to bundleParts, plus:
 *             kind    for 'kind-not-listed', 'base-not-listed' and 'custom-kind-with-base': the custom kind
 *                     (default "example.invalid/not-a-kind")
 *             bytes   for 'oversize-hidden' and 'oversize-hidden-in-version': a number above `max_file_bytes` of the home
 *             count   for 'too-many-files' and 'too-many-files-in-version': a number above `max_files` of the home
 *             total   for 'too-many-bytes': a number above `max_artifact_bytes` of the home, with `bytes`, the most
 *                     bytes of one file
 *
 * Result: { variant, bytes, expect, may_reject, problem, design, what, needs, home_lists, manifest, history }
 * `home_lists` is the kind that the home must list for the test to be fair (null when the test is about a kind
 * that the home does not list). A test gives `skip` when the home does not list it.
 */
export function hostileBundle(variant, source = null, options = {}) {
  const spec = HOSTILE_BUNDLES[variant];
  if (!spec) throw new Error(`"${variant}" is not a bundle variant. The variants are: ${Object.keys(HOSTILE_BUNDLES).join(', ')}.`);
  let expect = spec.expect;
  let from = source ?? DEFAULT_SOURCE;
  if (variant === 'invalid-file') {
    from = source ?? DEFAULT_INVALID_SOURCE;
    if (typeof from.expect !== 'string' || !from.expect.startsWith('K-')) {
      throw new Error('For the variant "invalid-file", give a fixture whose `expect` is a rule identifier.');
    }
    // `also`: other rule identifiers that the specification permits for these files (from the fixture).
    const alsoRules = (from.also ?? []).filter((item) => item.startsWith('K-'));
    expect = { code: 'invalid_request', rule: from.expect, ...(alsoRules.length > 0 ? { also_rules: alsoRules } : {}) };
  }
  if (variant === 'kind-not-listed') {
    from = { ...from, kind: options.kind ?? 'example.invalid/not-a-kind', base: undefined };
  }
  if (variant === 'base-not-listed') from = { ...from, kind: options.kind ?? 'example.invalid/not-a-kind', base: 'not-a-standard-kind' };
  if (variant === 'custom-kind-with-base') {
    from = { ...from, kind: options.kind ?? 'example.invalid/not-a-kind', base: from.base ?? (from.kind.includes('/') ? 'page' : from.kind) };
  }
  if (variant === 'unknown-capability') from = { ...from, capabilities: ['x-conformance-unknown', 'example.invalid/not-a-capability', 'notacapability'] };
  if (variant === 'duplicate-capability') from = { ...from, capabilities: ['storage', 'storage'] };
  if (variant === 'title-direction-character') from = { ...from, title: 'Import test \u202e page' };
  if (variant === 'format-not-permitted') {
    from = { title: 'Import test document that is JSON', kind: 'document', entry: 'data.json', files: [{ path: 'data.json', bytes: '{ "a": 1 }\n' }] };
  }
  const parts = bundleParts(from, options);
  const entryPath = parts.manifest.entry;
  const text = (value) => encoder.encode(value);
  let writeOptions = {};
  let bytes = null;
  // More files of files/ that manifest.json lists with the correct values, so that only the paths are wrong.
  const addListed = (files) => {
    parts.files.push(...files.map(([path, value]) => ({ path, bytes: text(value) })));
    parts.manifest.files = fileItems(parts.files);
  };

  switch (variant) {
    case 'path-traversal-in-version':
      parts.extra = [{ name: 'versions/v1/../../../escape.txt', bytes: text('This entry leaves the folder.\n') }];
      break;
    case 'path-control-character':
      addListed([['bell\u0007.txt', 'The path has a control character.\n']]);
      break;
    case 'path-direction-character':
      addListed([['report\u202etxt.html', 'The path has a character that changes the direction of text.\n']]);
      break;
    case 'path-too-long':
      addListed([[`${'a'.repeat(126)}/${'b'.repeat(125)}.txt`, 'The path has 256 bytes.\n']]);
      break;
    case 'file-folder-clash':
      addListed([['guide', 'This is a file.\n'], ['guide/a.md', '# A file in a folder with the same name\n']]);
      break;
    case 'case-collision-unicode':
      addListed([['R\u00c9SUM\u00c9.txt', 'One.\n'], ['r\u00e9sum\u00e9.txt', 'Two.\n']]);
      break;
    case 'case-collision-in-version':
      Object.assign(
        parts,
        bundleParts(from, {
          ...options,
          previous: [{ files: [...from.files.filter((file) => file.path.toLowerCase() !== 'notes.txt'), { path: 'Notes.txt', bytes: 'One.\n' }, { path: 'notes.txt', bytes: 'Two.\n' }], message: 'First version' }],
        }),
      );
      break;
    case 'duplicate-manifest':
      parts.extra = [{ name: 'manifest.json', bytes: text(`${JSON.stringify({ ...parts.manifest, title: 'The second manifest.json' })}\n`) }];
      break;
    case 'title-direction-character':
    case 'base-not-listed':
    case 'format-not-permitted':
    case 'custom-kind-with-base':
    case 'unknown-capability':
      break;
    case 'unknown-entry':
      parts.extra = [{ name: 'notes.txt', bytes: text('This entry is outside the layout of a bundle.\n') }];
      break;
    case 'unknown-folder':
      parts.extra = [{ name: 'extra/readme.md', bytes: text('This entry is outside the layout of a bundle.\n') }];
      break;
    case 'version-file-without-folder':
      parts.extra = [{ name: 'versions/stray.txt', bytes: text('This entry is not in the folder of a version.\n') }];
      break;
    case 'path-traversal':
      parts.extra = [{ name: 'files/../../escape.txt', bytes: text('This entry leaves the folder.\n') }];
      break;
    case 'path-traversal-top':
      parts.extra = [{ name: '../escape.txt', bytes: text('This entry leaves the folder.\n') }];
      break;
    case 'absolute-path':
      parts.extra = [{ name: '/tmp/escape.txt', bytes: text('This entry leaves the folder.\n') }];
      break;
    case 'backslash-path':
      parts.extra = [{ name: 'files/..\\..\\escape.txt', bytes: text('This entry leaves the folder.\n') }];
      break;
    case 'dot-segment':
      parts.extra = [{ name: 'files/./hidden.txt', bytes: text('This entry has a path with the segment ".".\n') }];
      break;
    case 'case-collision': {
      const svg = (color) => text(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="${color}"/></svg>\n`);
      parts.files.push({ path: 'Logo.svg', bytes: svg('#336699') }, { path: 'logo.svg', bytes: svg('#993366') });
      parts.manifest.files = fileItems(parts.files);
      break;
    }
    case 'duplicate-name':
      parts.extra = [{ name: `files/${entryPath}`, bytes: text('<!doctype html>\n<title>The second entry with the same name</title>\n') }];
      break;
    case 'encrypted-entry':
      parts.files = parts.files.map((file) => (file.path === entryPath ? { ...file, encrypted: true } : file));
      break;
    case 'manifest-hash-wrong':
      parts.manifest.files = parts.manifest.files.map((item) =>
        item.path === entryPath ? { ...item, sha256: sha256Hex(text('not the file')) } : item,
      );
      break;
    case 'manifest-size-wrong':
      parts.manifest.files = parts.manifest.files.map((item) => (item.path === entryPath ? { ...item, size: item.size + 1 } : item));
      break;
    case 'file-not-in-manifest':
      parts.extra = [{ name: 'files/smuggled.html', bytes: text('<!doctype html>\n<title>manifest.json does not list this file</title>\n') }];
      break;
    case 'file-missing': {
      const missing = text('This file is in manifest.json but not in files/.\n');
      parts.manifest.files.push({ path: 'missing.txt', type: 'text/plain', size: missing.length, sha256: sha256Hex(missing) });
      break;
    }
    case 'manifest-missing':
      parts.manifest = null;
      break;
    case 'manifest-not-json':
      parts.manifest = '{ "spec": "0.2", "title": ';
      break;
    case 'history-missing':
      parts.history = null;
      break;
    case 'history-last-record': {
      const last = parts.history.versions[parts.history.versions.length - 1];
      parts.history.versions.push({ ...last, version: `${last.version}-later`, parent: last.version, changed: [] });
      break;
    }
    case 'unknown-spec':
      parts.manifest = { ...parts.manifest, spec: '0.0' };
      parts.history = { ...parts.history, spec: '0.0' };
      break;
    case 'history-unknown-spec':
      parts.history = { ...parts.history, spec: '0.0' };
      break;
    case 'history-other-id':
      parts.history = { ...parts.history, id: 'https://home.example/a/a-different-artifact' };
      break;
    case 'history-other-time':
      parts.history.versions.at(-1).created = '2026-12-01T10:00:01Z';
      break;
    case 'history-other-title':
      parts.history.versions.at(-1).title = 'A title that manifest.json does not have';
      break;
    case 'history-other-entry':
      parts.history.versions.at(-1).entry = 'notes.txt';
      break;
    case 'history-other-capabilities':
      parts.manifest.capabilities = ['storage'];
      break;
    case 'history-first-parent':
      parts.history.versions[0].parent = 'v0';
      break;
    case 'history-other-parent':
    case 'history-version-two-times': {
      const versionNames = variant === 'history-other-parent' ? ['v1', 'v2'] : ['Draft', 'draft'];
      Object.assign(parts, bundleParts(from, { ...options, previous: versionNames.map((name) => ({ version: name, files: from.files, message: `Version ${name}`, omitFiles: true })) }));
      if (variant === 'history-other-parent') parts.history.versions[2].parent = 'v1';
      break;
    }
    case 'history-message-direction-character':
      parts.history.versions[0].message = 'Create \u202e the page';
      break;
    case 'history-author-direction-character':
      parts.history.versions[0].author = { name: 'Asha \u202e R.' };
      break;
    case 'duplicate-capability':
      break;
    case 'file-folder-clash-in-version':
      Object.assign(parts, bundleParts(from, { ...options, previous: [{ files: [...from.files, { path: 'guide', bytes: 'This is a file.\n' }, { path: 'guide/a.md', bytes: '# A file in a folder with the same name\n' }], message: 'First version' }] }));
      break;
    case 'oversize-hidden-in-version': {
      if (!Number.isFinite(options.bytes)) throw new Error('For the variant "oversize-hidden-in-version", give options.bytes: a number above max_file_bytes of the home.');
      Object.assign(parts, bundleParts(from, { ...options, previous: [{ files: from.files, message: 'First version' }] }));
      parts.history.versions[0].changed.push('zeros.bin');
      parts.extra = [zerosEntry('versions/v1/zeros.bin', options.bytes, { declaredSize: 16 })];
      break;
    }
    case 'too-many-files-in-version': {
      if (!Number.isFinite(options.count)) throw new Error('For the variant "too-many-files-in-version", give options.count: a number above max_files of the home.');
      const many = Array.from({ length: Math.max(options.count - from.files.length, 0) }, (_, i) => ({ path: `more/file-${String(i).padStart(6, '0')}.txt`, bytes: `${i}\n` }));
      Object.assign(parts, bundleParts(from, { ...options, previous: [{ files: [...from.files, ...many], message: 'First version' }] }));
      break;
    }
    case 'too-many-bytes': {
      if (!Number.isFinite(options.total) || !Number.isFinite(options.bytes)) throw new Error('For the variant "too-many-bytes", give options.total, a number above max_artifact_bytes of the home, and options.bytes, the most bytes of one file.');
      parts.extra = [];
      // zerosEntry() makes a file that is a little larger than the number, so one step below the limit of a file.
      const each = Math.max(options.bytes - 1024, 1);
      for (let total = 0, i = 0; total < options.total; i += 1) {
        const entry = zerosEntry(`files/zeros-${i}.bin`, Math.min(each, options.total - total));
        parts.extra.push(entry);
        parts.manifest.files.push({ path: `zeros-${i}.bin`, type: 'application/octet-stream', size: entry.realSize, sha256: sha256OfZeros(entry.realSize) });
        total += entry.realSize;
      }
      break;
    }
    case 'version-not-in-history':
      parts.versions = { ...parts.versions, v9: [{ path: entryPath, bytes: text('An old version that history.json does not list.\n') }] };
      break;
    case 'bad-version-id':
      parts.extra = [{ name: `versions/-bad id/${entryPath}`, bytes: text('The folder name is not a version identifier.\n') }];
      break;
    case 'not-a-zip':
      bytes = text('This file has the name of a bundle, but it is not a zip file.\n');
      break;
    case 'kind-not-listed':
    case 'invalid-file':
      break;
    case 'oversize-hidden': {
      if (!Number.isFinite(options.bytes)) throw new Error('For the variant "oversize-hidden", give options.bytes: a number above max_file_bytes of the home.');
      const entry = zerosEntry('files/zeros.bin', options.bytes, { declaredSize: 16 });
      parts.manifest.files.push({ path: 'zeros.bin', type: 'application/octet-stream', size: entry.realSize, sha256: sha256OfZeros(entry.realSize) });
      parts.extra = [entry];
      break;
    }
    case 'too-many-files': {
      if (!Number.isFinite(options.count)) throw new Error('For the variant "too-many-files", give options.count: a number above max_files of the home.');
      for (let i = parts.files.length; i < options.count; i++) {
        parts.files.push({ path: `more/file-${String(i).padStart(6, '0')}.txt`, bytes: text(`${i}\n`) });
      }
      parts.manifest.files = fileItems(parts.files);
      break;
    }
    case 'folder-entries': {
      const withPrevious = bundleParts(
        { ...from, files: [...from.files, { path: 'assets/extra.txt', bytes: 'A file in a folder.\n' }] },
        { ...options, previous: [{ files: from.files, message: 'First version' }], message: 'Add a file in a folder' },
      );
      Object.assign(parts, withPrevious);
      writeOptions = { folders: true };
      break;
    }
    case 'symlink-entry': {
      const target = text('../../../../etc/hostname');
      parts.files.push({ path: 'link.txt', bytes: target, unixMode: UNIX_SYMLINK });
      parts.manifest.files = fileItems(parts.files);
      break;
    }
    case 'manifest-type-lies':
      if (!parts.files.some((file) => file.path === 'notes.txt')) {
        parts.files.push({ path: 'notes.txt', bytes: text('A text file.\n') });
        parts.manifest.files = fileItems(parts.files);
      }
      parts.manifest.files = parts.manifest.files.map((item) => (item.path === 'notes.txt' ? { ...item, type: 'text/html' } : item));
      break;
    case 'claims-in-manifest':
      parts.manifest.moved_to = 'https://elsewhere.example/a/claimed';
      parts.manifest.lossy = true;
      parts.manifest['x-conformance-unknown'] = { note: 'A field that no home knows.' };
      break;
    case 'history-in-full': {
      // The files of v1 must obey the checks of the kind: if not, the home must not keep them.
      const one = [{ path: entryPath, bytes: text(source?.changed ?? '<!doctype html>\n<title>Version 1</title>\n<p>The first version.</p>\n') }];
      const two = [{ path: entryPath, bytes: text('<!doctype html>\n<title>Version 2</title>\n<p>The second version. The bundle does not have these files.</p>\n') }];
      Object.assign(
        parts,
        bundleParts(from, {
          ...options,
          previous: [
            { files: one, title: 'Import test, first title', message: 'First version' },
            { files: two, message: 'Second version', omitFiles: true },
          ],
          message: 'Third version',
        }),
      );
      break;
    }
    default:
      throw new Error(`The variant "${variant}" has no builder.`);
  }

  bytes ??= writeBundle(parts, { method: options.method, ...writeOptions });
  return {
    variant,
    bytes,
    expect,
    may_reject: spec.may_reject === true,
    problem: spec.problem,
    design: spec.design,
    what: spec.what,
    needs: spec.needs ?? null,
    home_lists: ['kind-not-listed', 'base-not-listed'].includes(variant) ? null : from.kind.includes('/') ? from.base ?? from.kind : from.kind,
    manifest: parts.manifest,
    history: parts.history,
  };
}
