// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Media types (specification: "The artifact", Media types). A client cannot
// state the type of a file, so the home works it out from the file name, and
// two homes must give the same file the same type.

import { isUtf8 as bufferIsUtf8 } from 'node:buffer';

export const HTML_TYPE = 'text/html';
export const MARKDOWN_TYPE = 'text/markdown';
export const CSV_TYPE = 'text/csv';
export const SVG_TYPE = 'image/svg+xml';
export const MERMAID_TYPE = 'application/vnd.mermaid';
/** Not registered with IANA. The specification uses this name. */
export const VEGA_LITE_TYPE = 'application/vnd.vegalite+json';
export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const PPTX_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** The types of the raster image formats, the ones the first bytes can confirm. */
export const RASTER_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];

/**
 * The table of the specification: each ending, in lower case and with its
 * dot, and the media type it gives.
 */
export const MEDIA_TABLE: readonly (readonly [ending: string, type: string])[] = [
  ['.html', HTML_TYPE],
  ['.htm', HTML_TYPE],
  ['.css', 'text/css'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.json', 'application/json'],
  ['.md', MARKDOWN_TYPE],
  ['.txt', 'text/plain'],
  ['.csv', CSV_TYPE],
  ['.tsv', 'text/tab-separated-values'],
  ['.xml', 'application/xml'],
  ['.yaml', 'application/yaml'],
  ['.yml', 'application/yaml'],
  ['.svg', SVG_TYPE],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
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
  ['.docx', DOCX_TYPE],
  ['.xlsx', XLSX_TYPE],
  ['.pptx', PPTX_TYPE],
  ['.mmd', MERMAID_TYPE],
  ['.mermaid', MERMAID_TYPE],
  ['.vl.json', VEGA_LITE_TYPE],
  ['.ipynb', 'application/x-ipynb+json'],
  // Source code has no type of its own here: a viewer shows it as text and never runs it.
  ...['.jsx', '.tsx', '.ts', '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.cs', '.php', '.swift', '.kt', '.sh', '.sql', '.toml', '.tex']
    .map(ending => [ending, 'text/plain'] as const),
];

const BY_ENDING: ReadonlyMap<string, string> = new Map(MEDIA_TABLE);

/** The length of the longest ending of the table. No more of a file name than this can decide its type. */
const LONGEST_ENDING = Math.max(...MEDIA_TABLE.map(([ending]) => ending.length));

/**
 * Lower case for the letters A to Z only. The endings of the table are ASCII,
 * and the Unicode rules would let a character such as the Kelvin sign pass for
 * the letter of an ending.
 */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, letter => letter.toLowerCase());
}

/**
 * The media type the table gives a path, or null when no ending of the table
 * applies. An ending applies when the file name (the last segment) ends with
 * it; case has no effect; when more than one applies the longest wins, so
 * `chart.vl.json` is Vega-Lite and not JSON.
 */
export function tableType(path: string): string | null {
  // Only the end of the name is read. A path can come from a tool argument before any limit on its length is
  // applied, and a name of a million dots would cost a million comparisons, each as long as the name.
  const name = asciiLower(path.slice(Math.max(path.lastIndexOf('/') + 1, path.length - LONGEST_ENDING)));
  // Each ending starts with a dot, so the first dot from the left whose rest is in the table gives the longest ending.
  for (let dot = name.indexOf('.'); dot !== -1; dot = name.indexOf('.', dot + 1)) {
    const type = BY_ENDING.get(name.slice(dot));
    if (type !== undefined) return type;
  }
  return null;
}

/** Whether bytes are valid UTF-8. A byte-order mark and an empty file are valid. */
export function isUtf8(bytes: Uint8Array): boolean {
  return bufferIsUtf8(bytes);
}

/**
 * The media type of a file. For an ending the table does not have, the bytes
 * decide: `text/plain` when they are valid UTF-8, `application/octet-stream`
 * when they are not.
 */
export function mediaTypeOf(path: string, bytes: Uint8Array): string {
  return tableType(path) ?? (isUtf8(bytes) ? 'text/plain' : 'application/octet-stream');
}

/**
 * Whether a media type of the table is a text format: the types under
 * `text/`, and the text formats that have a name elsewhere (JSON, XML, YAML,
 * SVG, Mermaid). It tells how to send and show a file, and not whether the
 * file is a good `code` entry: the name of a file does not tell if its bytes
 * are text (see `entryTypeListed` in kinds.ts).
 */
export function isTextMediaType(type: string): boolean {
  return (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'application/xml' ||
    type === 'application/yaml' ||
    type === MERMAID_TYPE ||
    type.endsWith('+json') ||
    type.endsWith('+xml')
  );
}
