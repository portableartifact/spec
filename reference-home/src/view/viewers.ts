// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The document the sandboxed frame shows for a format that is not itself an
// HTML document (specification: "How to show an artifact", rules for each
// format; "Kinds", format rules).
//
// Each viewer document is served on the files origin, under the content
// security policy and the sandbox of the frame. That policy permits only the
// files of the artifact, so the style and the scripts of this home are in the
// document. It loads the files of the artifact from the addresses `fileUrl`
// gives, and nothing else. No text of the artifact is written as
// markup: Markdown goes through `renderMarkdown`, and everything else is
// escaped text or an address in `src`.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../checks/csv.ts';
import { rulesKind } from '../kinds.ts';
import { isTextMediaType } from '../media.ts';
import { escapeHtml, renderMarkdown } from './markdown.ts';

export interface ViewerInput {
  kind: string;
  /** For a custom kind: the standard kind whose viewer shows it. */
  base?: string;
  entryPath: string;
  entryType: string;
  title: string;
  /** The address on the files origin of a file of the shown version, by its path in the artifact, or null. */
  fileUrl(path: string): string | null;
  /** A file as text when it is valid UTF-8, by its path in the artifact, or null. */
  text(path: string): string | null;
  /** The Markdown of an Office file, one item for each part. */
  renderParts?: string[];
  /**
   * The address on the files origin of the viewer document of a different
   * Markdown file of the shown version, by its path in the artifact, or null.
   * Without it, a link from one Markdown file to another is shown as text.
   */
  viewUrl?(path: string): string | null;
}

const ASSETS_FOLDER = new URL('./assets/', import.meta.url);

function mermaidFile(): string {
  try {
    return fileURLToPath(import.meta.resolve('mermaid/dist/mermaid.min.js'));
  } catch {
    return fileURLToPath(new URL('../../node_modules/mermaid/dist/mermaid.min.js', import.meta.url));
  }
}

/** The files of this home that are put in a viewer document: each name with its absolute path on disk. All are UTF-8 text. */
export const VIEWER_ASSETS = {
  'viewer.css': fileURLToPath(new URL('viewer.css', ASSETS_FOLDER)),
  'diagram.js': fileURLToPath(new URL('diagram.js', ASSETS_FOLDER)),
  'mermaid.min.js': mermaidFile(),
};

type AssetName = keyof typeof VIEWER_ASSETS;

const inlined = new Map<AssetName, string>();

/**
 * The text of an asset as it can be in a `style` or `script` element. An HTML
 * parser gives a meaning to three sequences in a script. They are only in
 * strings and patterns of these files, where `\x3C` is the same character.
 */
export function inlineAsset(name: AssetName): string {
  let text = inlined.get(name);
  if (text === undefined) {
    text = readFileSync(VIEWER_ASSETS[name], 'utf8').replace(/<(?=!--|\/?script)/gi, '\\x3C');
    inlined.set(name, text);
  }
  return text;
}

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

// Bounds on what one viewer document holds. A browser must be able to open it.
export const MAX_SHEET_ROWS = 2000;
export const MAX_SHEET_COLUMNS = 200;
export const MAX_CODE_CHARS = 2_000_000;
export const MAX_PARTS = 500;
const MAX_PARTS_CHARS = 2_000_000;

const DOWNLOAD = 'You can download it from the page around this frame.';

interface Page {
  body: string;
  /** The scripts of the document, in the order in which they run. */
  scripts?: readonly AssetName[];
}

function page(input: ViewerInput, content: Page): string {
  // At the end of the body, so that a person sees the text while the browser reads the scripts.
  const scripts = (content.scripts ?? []).map(name => `<script>${inlineAsset(name)}</script>\n`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(String(input.title))}</title>
<style>${inlineAsset('viewer.css')}</style>
</head>
<body>
${content.body}
${scripts}</body>
</html>
`;
}

function note(text: string): string {
  return `<p class="note">${escapeHtml(text)}</p>`;
}

function notice(input: ViewerInput, text: string): string {
  return page(input, { body: `<main><p class="notice">${escapeHtml(text)}</p></main>` });
}

const DIAGRAM_SCRIPTS: readonly AssetName[] = ['mermaid.min.js', 'diagram.js'];

/**
 * The path in the artifact that a relative path in the file `from` names, or
 * null when it leaves the artifact.
 */
function resolvePath(from: string, relative: string): string | null {
  const parts = from.split('/').slice(0, -1);
  for (const part of relative.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length === 0 ? null : parts.join('/');
}

function fileAddress(input: ViewerInput, path: string): string | null {
  const address = input.fileUrl(path);
  return typeof address === 'string' && address !== '' ? address : null;
}

function documentView(input: ViewerInput): string {
  const source = input.text(input.entryPath);
  if (source === null) return notice(input, `This document is not text that can be shown here. ${DOWNLOAD}`);
  const rendered = renderMarkdown(source, {
    fileUrl: relative => {
      const path = resolvePath(input.entryPath, relative);
      return path === null ? null : input.fileUrl(path);
    },
    viewUrl: relative => {
      const path = resolvePath(input.entryPath, relative);
      return path === null || typeof input.viewUrl !== 'function' ? null : input.viewUrl(path);
    },
  });
  return page(input, { body: `<main class="markdown">\n${rendered.html}</main>`, scripts: rendered.hasMermaid ? DIAGRAM_SCRIPTS : [] });
}

function officeView(input: ViewerInput, type: string): string {
  const parts = Array.isArray(input.renderParts) ? input.renderParts.filter((part): part is string => typeof part === 'string') : [];
  if (parts.length === 0) return notice(input, `The text of this file is not available here. You can download the file from the page around this frame.`);

  const name = type === PPTX ? 'Slide' : type === XLSX ? 'Sheet' : 'Part';
  let body = `<main>\n${note('This is the text of the file, without its layout. You can download the file itself from the page around this frame.')}\n`;
  let hasMermaid = false;
  let chars = 0;
  let shown = 0;
  for (const part of parts) {
    // The first part is always shown, if necessary only its start: a file that is one very long part must not give an empty page.
    const cut = shown === 0 && part.length > MAX_PARTS_CHARS;
    if (shown >= MAX_PARTS || (!cut && chars + part.length > MAX_PARTS_CHARS)) break;
    chars += part.length;
    shown++;
    // The text of an Office file names no file of the artifact, and each part
    // needs ids of its own because all parts are in one document.
    const rendered = renderMarkdown(cut ? part.slice(0, MAX_PARTS_CHARS) : part, { fileUrl: () => null, idPrefix: `p${shown}-` });
    hasMermaid ||= rendered.hasMermaid;
    const label = parts.length > 1 ? `<p class="part-label">${name} ${shown} of ${parts.length}</p>\n` : '';
    body += `<section class="part">\n${label}${cut ? note('Only the start of this part is shown here. Download the file to see all of it.') + '\n' : ''}<div class="markdown">\n${rendered.html}</div>\n</section>\n`;
  }
  if (shown < parts.length) body += note(`Only the first ${shown} of ${parts.length} parts are shown here. Download the file to see all of it.`) + '\n';
  body += '</main>';
  return page(input, { body, scripts: hasMermaid ? DIAGRAM_SCRIPTS : [] });
}

function sheetView(input: ViewerInput): string {
  const source = input.text(input.entryPath);
  if (source === null) return notice(input, `This table is not text that can be shown here. ${DOWNLOAD}`);
  const parsed = parseCsv(source, { maxKeptFields: (MAX_SHEET_ROWS + 1) * MAX_SHEET_COLUMNS });
  // A stored sheet has passed the check on its form. If this text does not, show it as it is.
  if (!parsed.ok) return codeView(input, 'This file cannot be read as a table. This is its text.');
  if (parsed.total === 0) return notice(input, 'This table is empty.');
  // The reader keeps no record when the first one alone has more fields than it was told to keep.
  if (parsed.records.length === 0) return codeView(input, 'This table has too many columns to show as a table. This is its text.');

  const records = parsed.records.slice(0, MAX_SHEET_ROWS + 1);
  const columns = Math.min(MAX_SHEET_COLUMNS, records.reduce((most, record) => Math.max(most, record.length), 0));
  // Each cell is text and stays text: it is escaped, and nothing here reads a cell as a formula.
  const row = (record: string[], cell: 'th' | 'td'): string => {
    let out = '<tr>';
    for (let column = 0; column < columns; column++) out += `<${cell}>${escapeHtml(record[column] ?? '')}</${cell}>`;
    return out + '</tr>\n';
  };
  let body = '<main class="wide">\n';
  const rows = parsed.total - 1;
  const shownRows = records.length - 1;
  const mostColumns = records.reduce((most, record) => Math.max(most, record.length), 0);
  if (shownRows < rows || columns < mostColumns) {
    const what = [shownRows < rows ? `the first ${shownRows} of ${rows} rows` : '', columns < mostColumns ? `the first ${columns} columns` : ''].filter(Boolean).join(' and ');
    body += note(`Only ${what} are shown here. Download the file from the page around this frame to see all of it.`) + '\n';
  }
  body += `<table class="sheet">\n<thead>\n${row(records[0] as string[], 'th')}</thead>\n<tbody>\n`;
  for (let i = 1; i < records.length; i++) body += row(records[i] as string[], 'td');
  body += '</tbody>\n</table>\n</main>';
  return page(input, { body });
}

/** The text of the entry file, or null. One byte-order mark at its start is permitted and is not content. */
function contentOf(input: ViewerInput): string | null {
  return input.text(input.entryPath)?.replace(/^\uFEFF/, '') ?? null;
}

function diagramView(input: ViewerInput): string {
  const source = contentOf(input);
  if (source === null) return notice(input, `This diagram is not text that can be shown here. ${DOWNLOAD}`);
  // The script replaces the source with the picture. With no script, or when
  // Mermaid cannot draw it, the source stays as text.
  // The line break after the start tag is the one an HTML parser drops.
  return page(input, { body: `<main class="wide">\n<pre class="diagram" data-diagram="mermaid">\n${escapeHtml(source)}</pre>\n</main>`, scripts: DIAGRAM_SCRIPTS });
}

function imageView(input: ViewerInput): string {
  const address = fileAddress(input, input.entryPath);
  if (address === null) return notice(input, `This image cannot be shown here. ${DOWNLOAD}`);
  // An `img` element only, also for SVG: there a browser runs no script and loads nothing from the picture.
  return page(input, { body: `<main class="wide media">\n<img src="${escapeHtml(address)}" alt="${escapeHtml(String(input.title))}">\n</main>` });
}

function codeView(input: ViewerInput, why?: string): string {
  const source = contentOf(input);
  if (source === null) return notice(input, `This file is not text that can be shown here. ${DOWNLOAD}`);
  const cut = source.length > MAX_CODE_CHARS;
  const shown = cut ? source.slice(0, MAX_CODE_CHARS).toWellFormed() : source;
  let body = '<main class="wide">\n';
  if (why !== undefined) body += note(why) + '\n';
  if (cut) body += note(`Only the start of this file is shown here. Download the file from the page around this frame to see all of it.`) + '\n';
  // An HTML parser drops one line break right after `<pre>`. This one is there to be dropped, so that a first empty line of the file stays.
  body += `<pre class="code">\n<code>${escapeHtml(shown)}</code></pre>\n</main>`;
  return page(input, { body });
}

function mediaView(input: ViewerInput, element: 'audio' | 'video'): string {
  const address = fileAddress(input, input.entryPath);
  if (address === null) return notice(input, `This file cannot be played here. ${DOWNLOAD}`);
  // The frame permits no download and no full screen: do not offer controls that cannot work.
  const attrs = `controls preload="metadata" controlslist="nodownload nofullscreen" src="${escapeHtml(address)}"`;
  const body = element === 'audio' ? `<audio ${attrs}></audio>` : `<video ${attrs} playsinline></video>`;
  return page(input, { body: `<main class="wide media">\n${body}\n</main>` });
}

/**
 * The complete HTML document the frame shows for the entry file, or null when
 * the entry file itself is the frame document (a page, and a deck). Never throws.
 */
export function viewerDocument(input: ViewerInput): string | null {
  // `base` counts only for a custom kind. For a kind with no rules here, the media type alone decides, and HTML is never run.
  const kind = rulesKind(input.kind, input.base);
  const type = String(input.entryType).split(';')[0]?.trim().toLowerCase() ?? '';
  if (kind === 'page') return null;
  if (kind === 'slides' && type === 'text/html') return null;
  try {
    // `code` is asked first: its entry can have any text type, also HTML and Markdown, and it is always shown as text.
    if (kind === 'code') return codeView(input);
    if (type === DOCX || type === XLSX || type === PPTX) return officeView(input, type);
    const media = (type.startsWith('image/') && type !== 'image/svg+xml') || type.startsWith('audio/') || type.startsWith('video/');
    // A file of the kind `file` is never rendered as markup: each text is shown as text, also Markdown, HTML and SVG.
    if (kind === 'file' && !media) return isTextMediaType(type) ? codeView(input) : notice(input, `This file cannot be shown here. ${DOWNLOAD}`);
    if (type === 'text/markdown') return documentView(input);
    if (type === 'text/csv') return sheetView(input);
    if (type === 'application/vnd.mermaid') return diagramView(input);
    if (type.startsWith('image/')) return imageView(input);
    if (type.startsWith('audio/')) return mediaView(input, 'audio');
    if (type.startsWith('video/')) return mediaView(input, 'video');
    // A custom kind with no `base`, and a format that this home has no view for: the home gives its text to a model as
    // it is, and a person sees the same text. HTML is also only text here.
    if (isTextMediaType(type)) return codeView(input);
    return notice(input, `This file cannot be shown here. ${DOWNLOAD}`);
  } catch {
    return notice(input, `This file cannot be shown here. ${DOWNLOAD}`);
  }
}
