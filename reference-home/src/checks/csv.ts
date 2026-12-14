// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The check on a CSV sheet (specification: "Kinds", validity check K-SHEET-1):
// the quote rules of RFC 4180, and the same number of fields in each record.
//
// What this reader decides where the specification is silent. Each point
// follows the grammar of RFC 4180 as it is written, so that a second home
// that reads the grammar gets the same answer:
//
// - A record ends at LF or at CRLF. A CR with no LF after it is text of the
//   field, in a field with quotes and in a field without.
// - One line break at the end of the file is optional and starts no record.
// - A line with no characters is a record with one empty field. That is true
//   for a blank last line too (`a,b LF LF`), so a blank line is valid only in
//   a table of one column.
// - An empty file (no bytes, or only a byte-order mark) has no records and is
//   valid: it is an empty table.
// - One byte-order mark at the start is not part of the first field, because
//   spreadsheet programs write one.
// - Only `"` and `,` and the line breaks have a meaning. Spaces around a
//   quoted field are not removed: `a, "b"` has a quote in a field without
//   quotes, and that is an error.

/** The largest number of fields `parseCsv` keeps unless the caller gives a number. */
export const CSV_DEFAULT_KEPT_FIELDS = 200_000;

export type CsvResult =
  | {
      ok: true;
      /** The records from the start of the file. Fewer than `total` when the file has more fields than the caller keeps. */
      records: string[][];
      /** The number of records in the file. */
      total: number;
    }
  | { ok: false; record: number; message: string };

export interface CsvOptions {
  /**
   * The largest number of fields to keep in `records`. The full file is
   * checked whatever this number is. A file of ten megabytes can have ten
   * million fields, and that many strings would take far more memory than the
   * file, so a caller that only shows the table keeps the start of it.
   */
  maxKeptFields?: number;
}

export interface CsvProblem {
  /** The number of the record at fault, counted from 1. */
  record: number;
  message: string;
}

const QUOTE = 0x22;
const COMMA = 0x2c;
const LF = 0x0a;
const CR = 0x0d;

const HOW_TO_QUOTE = 'Put the full field between double quotes and write each double quote inside it two times ("").';

/**
 * Reads the text one time, with no work that grows faster than its length.
 * With `keep` 0 it makes no strings at all, which is what the validity check
 * uses.
 */
function scan(text: string, keep: number): CsvResult {
  const length = text.length;
  let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const records: string[][] = [];
  let kept = 0;
  let keeping = keep > 0;
  let total = 0;
  let expected = -1;

  while (at < length) {
    const recordNumber = total + 1;
    let record: string[] | null = keeping ? [] : null;
    let fields = 0;
    let blankLine = false;

    for (;;) {
      const fieldNumber = fields + 1;
      let value = '';
      let ended: 'field' | 'record';

      if (text.charCodeAt(at) === QUOTE) {
        let from = at + 1;
        for (;;) {
          const quote = text.indexOf('"', from);
          if (quote === -1) {
            return {
              ok: false,
              record: recordNumber,
              message: `Record ${recordNumber}, field ${fieldNumber}: the field starts with a double quote and no double quote closes it. Add the closing double quote, and write each double quote inside the field two times ("").`,
            };
          }
          if (text.charCodeAt(quote + 1) === QUOTE) {
            if (record) value += text.slice(from, quote + 1);
            from = quote + 2;
            continue;
          }
          if (record) value += text.slice(from, quote);
          at = quote + 1;
          break;
        }
        const next = at < length ? text.charCodeAt(at) : -1;
        if (next === -1) ended = 'record';
        else if (next === COMMA) { ended = 'field'; at += 1; }
        else if (next === LF) { ended = 'record'; at += 1; }
        else if (next === CR && text.charCodeAt(at + 1) === LF) { ended = 'record'; at += 2; }
        else {
          return {
            ok: false,
            record: recordNumber,
            message: `Record ${recordNumber}, field ${fieldNumber}: text follows the closing double quote of the field. After a field in double quotes put a comma or a line break. If the double quote is part of the text, write it two times ("").`,
          };
        }
      } else {
        let end = at;
        let code = -1;
        for (; end < length; end++) {
          code = text.charCodeAt(end);
          if (code === COMMA || code === LF || code === QUOTE) break;
        }
        if (end < length && code === QUOTE) {
          return {
            ok: false,
            record: recordNumber,
            message: `Record ${recordNumber}, field ${fieldNumber}: a double quote is in a field that does not start with a double quote. ${HOW_TO_QUOTE}`,
          };
        }
        const atLineEnd = end === length || code === LF;
        // CRLF: the CR belongs to the line break, not to the field.
        const textEnd = end < length && code === LF && end > at && text.charCodeAt(end - 1) === CR ? end - 1 : end;
        if (record) value = text.slice(at, textEnd);
        if (atLineEnd && fields === 0 && textEnd === at) blankLine = true;
        ended = atLineEnd ? 'record' : 'field';
        at = end < length ? end + 1 : end;
      }

      fields += 1;
      if (record) {
        if (kept + record.length >= keep) {
          // Over what the caller keeps: drop this record and every later one, and go on with the check.
          record = null;
          keeping = false;
        } else {
          record.push(value);
        }
      }
      if (ended === 'record') break;
      // After a comma there is always one more field, also at the end of the file (`a,` is two fields).
    }

    total += 1;
    if (expected === -1) {
      expected = fields;
    } else if (fields !== expected) {
      const first = `record 1 has ${expected} ${expected === 1 ? 'field' : 'fields'}`;
      return {
        ok: false,
        record: recordNumber,
        message: blankLine
          ? `Record ${recordNumber} is a blank line, which is one empty field, but ${first}. Remove the blank line (one line break at the end of the file is permitted, not two).`
          : `Record ${recordNumber} has ${fields} ${fields === 1 ? 'field' : 'fields'}, but ${first}. Give each record the same number of fields. A field that contains a comma or a line break must be between double quotes.`,
      };
    }
    if (record) {
      records.push(record);
      kept += record.length;
    }
  }

  return { ok: true, records, total };
}

/**
 * Reads a CSV file. The result is a failure when the file breaks a quote rule
 * of RFC 4180 or when a record has a different number of fields from the
 * first. Never throws.
 */
export function parseCsv(text: string, options: CsvOptions = {}): CsvResult {
  const keep = options.maxKeptFields ?? CSV_DEFAULT_KEPT_FIELDS;
  // `keep > 0` is false for NaN, and true for Infinity, which keeps the full table.
  return scan(text, keep > 0 ? keep : 0);
}

/** K-SHEET-1 with no table kept: what is wrong with a CSV file, or null. */
export function csvProblem(text: string): CsvProblem | null {
  const result = scan(text, 0);
  return result.ok ? null : { record: result.record, message: result.message };
}
