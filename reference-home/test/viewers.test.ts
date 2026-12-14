// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The viewer documents. Each one is read by an HTML parser, and the tests look
// at the tree: which elements are there, what each one loads, and that the
// text of the artifact is text and never markup. The script that draws
// diagrams runs here against a stand-in for Mermaid, to see what it sends.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { describe, test } from 'node:test';
import vm from 'node:vm';
import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { MAX_CODE_CHARS, MAX_SHEET_COLUMNS, MAX_SHEET_ROWS, VIEWER_ASSETS, inlineAsset, viewerDocument } from '../src/view/viewers.ts';
import type { ViewerInput } from '../src/view/viewers.ts';

const FILES_BASE = 'https://files.test/a/7f3k/v3/';
const VIEW_BASE = 'https://files.test/view/7f3k/v3/';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** Text that would do harm as markup. Each viewer must show it as text. */
const HOSTILE = '</pre></code></td></table></title></script><script>alert(1)</script><img src=x onerror=alert(1)>"\'&lt;';
/** The same for a Markdown heading, with no element that the document rules let through. */
const HOSTILE_MARKDOWN = '</pre></code></td></table></title></script><script>alert(1)</script><iframe src=x onload=alert(1)>"\'';

function input(kind: string, entryPath: string, entryType: string, files: Record<string, string | null>, more: Partial<ViewerInput> = {}): ViewerInput {
  return {
    kind,
    entryPath,
    entryType,
    title: 'Quarterly numbers',
    fileUrl: path => (Object.hasOwn(files, path) ? FILES_BASE + encodeURI(path) : null),
    text: path => files[path] ?? null,
    viewUrl: path => (Object.hasOwn(files, path) && path.endsWith('.md') ? VIEW_BASE + encodeURI(path) : null),
    ...more,
  };
}

function show(value: ViewerInput): string {
  const html = viewerDocument(value);
  assert.equal(typeof html, 'string', 'the viewer gives a document');
  return html as string;
}

type Element = DefaultTreeAdapterTypes.Element;

function elementsOf(html: string): Element[] {
  const found: Element[] = [];
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...parse(html).childNodes];
  while (stack.length > 0) {
    const node = stack.pop() as DefaultTreeAdapterTypes.ChildNode;
    if (!('tagName' in node)) continue;
    found.push(node);
    stack.push(...node.childNodes);
  }
  return found.reverse();
}

function attr(element: Element, name: string): string | null {
  return element.attrs.find(item => item.name === name)?.value ?? null;
}

function textOf(node: DefaultTreeAdapterTypes.ChildNode): string {
  if (node.nodeName === '#text') return (node as DefaultTreeAdapterTypes.TextNode).value;
  if (!('childNodes' in node)) return '';
  return node.childNodes.map(textOf).join('');
}

function named(html: string, name: string): Element[] {
  return elementsOf(html).filter(element => element.tagName === name);
}

/** Elements a viewer document never has: they run content, embed a document, or send data. */
const NEVER = ['iframe', 'object', 'embed', 'svg', 'form', 'button', 'textarea', 'select', 'base', 'frame', 'template', 'noscript', 'link', 'source', 'track', 'applet', 'portal'];

/**
 * The checks that hold for each viewer document: a complete document, no
 * script or style but those of the home, which are in the document, nothing
 * loaded but the files of the artifact, no link out, no event handler.
 */
function assertDocument(html: string, options: { scripts?: (keyof typeof VIEWER_ASSETS)[] } = {}): void {
  assert.match(html, /^<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">/);
  const elements = elementsOf(html);
  for (const element of elements) {
    const name = element.tagName;
    assert.ok(!NEVER.includes(name), `<${name}> is in a viewer document`);
    for (const item of element.attrs) {
      assert.ok(!/^on/i.test(item.name), `<${name}> has the event handler ${item.name}`);
      assert.ok(!['srcset', 'srcdoc', 'action', 'formaction', 'background', 'poster', 'ping', 'data', 'xlink:href', 'target', 'http-equiv'].includes(item.name), `<${name}> has the attribute ${item.name}`);
      if (item.name === 'src') {
        assert.notEqual(name, 'script', 'a script of the home is not a file below FILES');
        assert.ok(item.value.startsWith(FILES_BASE), `<${name}> loads ${item.value}`);
      }
      if (item.name === 'href') {
        assert.equal(name, 'a', `<${name}> has href`);
        assert.ok(item.value.startsWith('#') || item.value.startsWith(VIEW_BASE), `<a> navigates to ${item.value}`);
      }
    }
  }
  const scripts = elements.filter(element => element.tagName === 'script');
  const expected = options.scripts ?? [];
  assert.equal(scripts.length, expected.length, 'the scripts of the document');
  // Not assert.equal: a message with the text of a script has megabytes.
  scripts.forEach((script, i) => assert.ok(textOf(script) === inlineAsset(expected[i]!), `the script ${expected[i]}`));
  assert.deepEqual(elements.filter(element => element.tagName === 'style').map(textOf), [readFileSync(VIEWER_ASSETS['viewer.css'], 'utf8')]);
  // The page around the frame sets the policy. A viewer document must not try to set one, or to refresh.
  for (const meta of elements.filter(element => element.tagName === 'meta')) {
    assert.ok(['viewport', 'color-scheme', 'referrer'].includes(attr(meta, 'name') ?? '') || attr(meta, 'charset') === 'utf-8');
  }
  assert.equal(named(html, 'title').length, 1);
  assert.equal(textOf(named(html, 'title')[0] as Element), 'Quarterly numbers');
}

const DIAGRAM_SCRIPTS: (keyof typeof VIEWER_ASSETS)[] = ['mermaid.min.js', 'diagram.js'];

describe('viewerDocument: the entry file itself is the frame document', () => {
  test('a page gives null', () => {
    assert.equal(viewerDocument(input('page', 'index.html', 'text/html', { 'index.html': '<p>x</p>' })), null);
  });

  test('a deck gives null', () => {
    assert.equal(viewerDocument(input('slides', 'index.html', 'text/html', { 'index.html': '<section id="a"></section>' })), null);
    assert.equal(viewerDocument(input('slides', 'index.html', 'Text/HTML; charset=utf-8', { 'index.html': '' })), null);
  });

  test('a custom kind with the base page or slides gives null', () => {
    assert.equal(viewerDocument(input('com.example/motion', 'index.html', 'text/html', { 'index.html': '' }, { base: 'page' })), null);
    assert.equal(viewerDocument(input('com.example/deck', 'index.html', 'text/html', { 'index.html': '' }, { base: 'slides' })), null);
  });

  test('a base counts only for a custom kind', () => {
    const file = show(input('file', 'index.html', 'text/html', { 'index.html': '<script>alert(1)</script>' }, { base: 'page' }));
    assertDocument(file);
    for (const [kind, base] of [['newkind', 'page'], ['x/y', 'slides'], ['com.example/a', 'com.example/b']] as const) {
      const html = show(input(kind, 'index.html', 'text/html', { 'index.html': '<script>alert(1)</script>' }, { base }));
      assertDocument(html);
      assert.equal(named(html, 'script').length, 0);
    }
  });

  test('HTML under a kind that does not run it is not the frame document', () => {
    const code = show(input('code', 'snippet.html', 'text/html', { 'snippet.html': '<script>alert(1)</script>' }));
    assertDocument(code);
    assert.equal(named(code, 'script').length, 0);
    assert.equal(textOf(named(code, 'pre')[0] as Element), '<script>alert(1)</script>');
    for (const kind of ['document', 'sheet', 'diagram', 'image', 'com.example/unknown']) {
      const html = show(input(kind, 'index.html', 'text/html', { 'index.html': '<script>alert(1)</script>' }));
      assertDocument(html);
      assert.equal(named(html, 'script').length, 0);
      assert.equal(textOf(named(html, 'pre')[0] as Element), '<script>alert(1)</script>');
    }
  });
});

describe('viewerDocument: document', () => {
  const files = {
    'docs/readme.md': `# Read me ${HOSTILE_MARKDOWN}\n\n![chart](../img/chart.png) ![remote](https://evil.example/t.png) ![up](../../secret.png)\n\n[next](guide.md#Set Up) [next](guide.md#set-up) [top](../index.md) [out](https://example.com/) [js](javascript:alert(1))\n\n<script>alert(1)</script>\n\n<img src="logo.svg" onerror="alert(1)">\n`,
    'docs/guide.md': '# Guide',
    'docs/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'index.md': '# Index',
    'img/chart.png': null,
  };

  test('Markdown is rendered, with files and links resolved from the folder of the entry', () => {
    const html = show(input('document', 'docs/readme.md', 'text/markdown', files));
    assertDocument(html);
    assert.deepEqual(
      named(html, 'img').map(img => attr(img, 'src')),
      [`${FILES_BASE}img/chart.png`, `${FILES_BASE}docs/logo.svg`],
    );
    assert.deepEqual(
      named(html, 'a').map(a => attr(a, 'href')),
      [`${VIEW_BASE}docs/guide.md#h-set-up`, `${VIEW_BASE}index.md`],
    );
    // What is not loaded and not a link is there as text for the person to read.
    assert.match(html, /<span class="image-link">remote <span class="address">\(https:\/\/evil\.example\/t\.png\)<\/span><\/span>/);
    assert.match(html, /<span class="image-link">up <span class="address">\(\.\.\/\.\.\/secret\.png\)<\/span><\/span>/);
    assert.match(html, /<span class="link-text">out<\/span> <span class="address">\(https:\/\/example\.com\/\)<\/span>/);
    assert.match(html, /\[js\]\(javascript:alert\(1\)\)/);
    assert.match(html, /<p class="raw-html">&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>/);
    assert.equal(textOf(named(html, 'h1')[0] as Element), `Read me ${HOSTILE_MARKDOWN}`);
  });

  test('the Mermaid scripts are loaded only when the document has a Mermaid block', () => {
    const plain = show(input('document', 'a.md', 'text/markdown', { 'a.md': '```js\nx\n```' }));
    assertDocument(plain);
    const withDiagram = show(input('document', 'a.md', 'text/markdown', { 'a.md': '```mermaid\ngraph TD; a-->b\n```' }));
    assertDocument(withDiagram, { scripts: DIAGRAM_SCRIPTS });
    const block = named(withDiagram, 'pre')[0] as Element;
    assert.equal(attr(block, 'data-diagram'), 'mermaid');
    assert.equal(textOf(block), 'graph TD; a-->b\n');
    // Not the class that makes Mermaid draw on its own.
    assert.ok(!named(withDiagram, 'pre').some(pre => /\bmermaid\b/.test(attr(pre, 'class') ?? '')));
  });

  test('without viewUrl, a link to another Markdown file is text', () => {
    const html = show(input('document', 'a.md', 'text/markdown', { 'a.md': '[b](b.md)', 'b.md': '' }, { viewUrl: undefined }));
    assertDocument(html);
    assert.equal(named(html, 'a').length, 0);
    assert.match(html, /<span class="link-text">b<\/span> <span class="address">\(b\.md\)<\/span>/);
  });

  test('a document that is not text gives a notice', () => {
    const html = show(input('document', 'a.md', 'text/markdown', { 'a.md': null }));
    assertDocument(html);
    assert.match(html, /<p class="notice">This document is not text that can be shown here\. You can download it from the page around this frame\.<\/p>/);
  });
});

describe('viewerDocument: Office files', () => {
  const parts = ['# Title slide\n\nWelcome', `## Agenda ${HOSTILE_MARKDOWN}\n\n<script>alert(1)</script>\n\n![x](https://evil.example/t.png) ![y](pic.png) [z](other.md)`, '# Title slide\n\n[up](#title-slide)'];

  test('each part is rendered as Markdown, below a line that says what this is', () => {
    const html = show(input('slides', 'deck.pptx', PPTX, { 'deck.pptx': null, 'pic.png': null, 'other.md': '' }, { renderParts: parts }));
    assertDocument(html);
    assert.match(html, /<p class="note">This is the text of the file, without its layout\. You can download the file itself from the page around this frame\.<\/p>/);
    assert.deepEqual(
      elementsOf(html).filter(element => attr(element, 'class') === 'part-label').map(textOf),
      ['Slide 1 of 3', 'Slide 2 of 3', 'Slide 3 of 3'],
    );
    // The text of an Office file names no file of the artifact: nothing is loaded and nothing navigates to another file.
    assert.equal(named(html, 'img').length, 0);
    assert.deepEqual(named(html, 'a').map(a => attr(a, 'href')), ['#p3-h-title-slide']);
    // The same heading in two parts gets two ids.
    assert.deepEqual(named(html, 'h1').map(h => attr(h, 'id')), ['p1-h-title-slide', 'p3-h-title-slide']);
    assert.equal(textOf(named(html, 'h2')[0] as Element), `Agenda ${HOSTILE_MARKDOWN}`);
  });

  test('the name of a part follows the format', () => {
    const sheet = show(input('sheet', 'book.xlsx', XLSX, {}, { renderParts: ['| a |\n|---|\n| =1+1 |', 'x'] }));
    assertDocument(sheet);
    assert.match(sheet, /<p class="part-label">Sheet 1 of 2<\/p>/);
    assert.equal(textOf(named(sheet, 'td')[0] as Element), '=1+1');
    const one = show(input('document', 'letter.docx', DOCX, {}, { renderParts: ['Dear reader'] }));
    assertDocument(one);
    assert.ok(!elementsOf(one).some(element => attr(element, 'class') === 'part-label'));
  });

  test('a Mermaid block in the text loads the Mermaid scripts', () => {
    const html = show(input('document', 'a.docx', DOCX, {}, { renderParts: ['```mermaid\ngraph TD; a-->b\n```'] }));
    assertDocument(html, { scripts: DIAGRAM_SCRIPTS });
  });

  test('no text gives a notice', () => {
    for (const renderParts of [undefined, [], 'not a list' as unknown as string[]]) {
      const html = show(input('document', 'a.docx', DOCX, {}, { renderParts }));
      assertDocument(html);
      assert.match(html, /The text of this file is not available here\. You can download the file from the page around this frame\./);
    }
  });

  test('one part that is too long is shown from its start, with a note', () => {
    const html = show(input('document', 'a.docx', DOCX, {}, { renderParts: ['start <script> ' + 'word '.repeat(500_000)] }));
    assertDocument(html);
    assert.match(html, /Only the start of this part is shown here\. Download the file to see all of it\./);
    assert.ok(html.includes('start &lt;script&gt; word word'));
    assert.ok(html.length < 2_100_000);
  });

  test('an Office file under a kind other than its own is still not run', () => {
    const html = show(input('file', 'a.pptx', PPTX, {}, { renderParts: ['x'] }));
    assertDocument(html);
  });
});

describe('viewerDocument: sheet', () => {
  test('the first record is the header row, and each cell is text', () => {
    const csv = `name,formula,markup\r\n"Asha, B.",=1+1,"${HOSTILE.replaceAll('"', '""')}"\r\n@SUM(A1),"=HYPERLINK(""https://evil.example/"",""x"")","line one\nline two"\r\n+1,-2,=cmd|' /C calc'!A0\r\n`;
    const html = show(input('sheet', 'data.csv', 'text/csv', { 'data.csv': csv }));
    assertDocument(html);
    assert.deepEqual(named(html, 'th').map(textOf), ['name', 'formula', 'markup']);
    assert.deepEqual(named(html, 'td').map(textOf), [
      'Asha, B.', '=1+1', HOSTILE,
      '@SUM(A1)', '=HYPERLINK("https://evil.example/","x")', 'line one\nline two',
      '+1', '-2', "=cmd|' /C calc'!A0",
    ]);
    assert.equal(named(html, 'thead').length, 1);
    assert.equal(named(html, 'tr').length, 4);
    assert.equal(named(html, 'a').length, 0);
    assert.equal(named(html, 'img').length, 0);
  });

  test('a cell with character references shows them as they are written', () => {
    const html = show(input('sheet', 'a.csv', 'text/csv', { 'a.csv': 'h\n&lt;b&gt;&amp;\n' }));
    assert.equal(textOf(named(html, 'td')[0] as Element), '&lt;b&gt;&amp;');
  });

  test('more rows than the limit: the table is cut and a note says so', () => {
    const rows = MAX_SHEET_ROWS + 50;
    const csv = 'n,v\n' + Array.from({ length: rows }, (_, i) => `${i},x`).join('\n') + '\n';
    const html = show(input('sheet', 'big.csv', 'text/csv', { 'big.csv': csv }));
    assertDocument(html);
    assert.equal(named(html, 'tr').length, MAX_SHEET_ROWS + 1);
    assert.match(html, new RegExp(`<p class="note">Only the first ${MAX_SHEET_ROWS} of ${rows} rows are shown here\\. Download the file from the page around this frame to see all of it\\.</p>`));
  });

  test('more columns than the limit: the table is cut and a note says so', () => {
    const columns = MAX_SHEET_COLUMNS + 10;
    const record = Array.from({ length: columns }, (_, i) => `c${i}`).join(',');
    const html = show(input('sheet', 'wide.csv', 'text/csv', { 'wide.csv': `${record}\n${record}\n` }));
    assertDocument(html);
    assert.equal(named(html, 'th').length, MAX_SHEET_COLUMNS);
    assert.equal(named(html, 'td').length, MAX_SHEET_COLUMNS);
    assert.match(html, new RegExp(`Only the first ${MAX_SHEET_COLUMNS} columns are shown here\\.`));
  });

  test('a first record with more fields than the viewer reads: the text, not "empty"', () => {
    const fields = (MAX_SHEET_ROWS + 1) * MAX_SHEET_COLUMNS + 1;
    for (const csv of [','.repeat(fields), `<b>${','.repeat(fields)}\n${','.repeat(fields)}\n`]) {
      const html = show(input('sheet', 'wide.csv', 'text/csv', { 'wide.csv': csv }));
      assertDocument(html);
      assert.ok(!html.includes('This table is empty'));
      assert.match(html, /<p class="note">This table has too many columns to show as a table\. This is its text\.<\/p>/);
      assert.equal(textOf(named(html, 'pre')[0] as Element), csv);
    }
  });

  test('a table with no cut has no note', () => {
    const html = show(input('sheet', 'a.csv', 'text/csv', { 'a.csv': 'a,b\n1,2\n' }));
    assert.ok(!html.includes('class="note"'));
  });

  test('an empty file, a file that is not CSV, and a file that is not text', () => {
    const empty = show(input('sheet', 'a.csv', 'text/csv', { 'a.csv': '' }));
    assertDocument(empty);
    assert.match(empty, /This table is empty\./);

    const broken = show(input('sheet', 'a.csv', 'text/csv', { 'a.csv': `a,b\n"no end,<script>alert(1)</script>\n` }));
    assertDocument(broken);
    assert.match(broken, /<p class="note">This file cannot be read as a table\. This is its text\.<\/p>/);
    assert.equal(textOf(named(broken, 'pre')[0] as Element), 'a,b\n"no end,<script>alert(1)</script>\n');

    const binary = show(input('sheet', 'a.csv', 'text/csv', { 'a.csv': null }));
    assertDocument(binary);
    assert.match(binary, /This table is not text that can be shown here\./);
  });
});

describe('viewerDocument: diagram', () => {
  const source = `---\nconfig:\n  securityLevel: loose\n---\n%%{init: {"securityLevel":"loose"}}%%\ngraph TD\n  A["${HOSTILE}"] --> B\n  click A href "javascript:alert(1)"\n`;

  test('the source is text in the document, and the two scripts draw it', () => {
    for (const path of ['flow.mmd', 'flow.mermaid']) {
      const html = show(input('diagram', path, 'application/vnd.mermaid', { [path]: source }));
      assertDocument(html, { scripts: DIAGRAM_SCRIPTS });
      const blocks = named(html, 'pre');
      assert.equal(blocks.length, 1);
      assert.equal(attr(blocks[0] as Element, 'data-diagram'), 'mermaid');
      assert.equal(textOf(blocks[0] as Element), source);
      assert.ok(!blocks.some(pre => /\bmermaid\b/.test(attr(pre, 'class') ?? '')));
    }
  });

  test('a byte-order mark at the start of a diagram, a code file or a document is not content', () => {
    for (const [kind, path, type, source] of [['diagram', 'a.mmd', 'application/vnd.mermaid', 'graph TD; a-->b'], ['code', 'a.txt', 'text/plain', 'one'], ['document', 'a.md', 'text/markdown', '# One']] as const) {
      const html = (text: string) => show(input(kind, path, type, { [path]: text }));
      assert.equal(html(`\uFEFF${source}`), html(source), kind);
      // Only one: a second mark is a character of the file.
      assert.notEqual(html(`\uFEFF\uFEFF${source}`), html(source), kind);
    }
  });

  test('a diagram that is not text gives a notice', () => {
    const html = show(input('diagram', 'a.mmd', 'application/vnd.mermaid', { 'a.mmd': null }));
    assertDocument(html);
    assert.match(html, /This diagram is not text that can be shown here\./);
  });
});

describe('viewerDocument: image', () => {
  test('an SVG and a raster image are shown through an img element only', () => {
    for (const [path, type] of [['logo.svg', 'image/svg+xml'], ['photo one.png', 'image/png'], ['a.jpg', 'image/jpeg'], ['a.webp', 'image/webp'], ['a.gif', 'image/gif'], ['a.avif', 'image/avif']] as const) {
      const html = show(input('image', path, type, { [path]: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>' }));
      assertDocument(html);
      const images = named(html, 'img');
      assert.equal(images.length, 1);
      assert.equal(attr(images[0] as Element, 'src'), FILES_BASE + encodeURI(path));
      assert.equal(attr(images[0] as Element, 'alt'), 'Quarterly numbers');
      // The text of the SVG file is not in the document in any form.
      assert.ok(!html.includes('onload'));
      assert.ok(!html.includes('alert'));
    }
  });

  test('an image with no address gives a notice', () => {
    const html = show(input('image', 'a.png', 'image/png', {}));
    assertDocument(html);
    assert.match(html, /This image cannot be shown here\./);
  });
});

describe('viewerDocument: code', () => {
  test('the file is text in a pre element', () => {
    const source = `\nfunction a() {\n  return "${HOSTILE}";\n}\n`;
    for (const [path, type] of [['main.ts', 'text/plain'], ['page.html', 'text/html'], ['notes.md', 'text/markdown'], ['data.csv', 'text/csv'], ['flow.mmd', 'text/plain'], ['style.css', 'text/css']] as const) {
      const html = show(input('code', path, type, { [path]: source }));
      assertDocument(html);
      const blocks = named(html, 'pre');
      assert.equal(blocks.length, 1);
      // A first empty line of the file stays.
      assert.equal(textOf(blocks[0] as Element), source);
      assert.equal(named(html, 'img').length, 0);
    }
  });

  test('a null character is shown as a replacement character, and the first empty line stays', () => {
    const html = show(input('code', 'a.txt', 'text/plain', { 'a.txt': '\n\nx\0y' }));
    assertDocument(html);
    assert.equal(textOf(named(html, 'pre')[0] as Element), '\n\nx\uFFFDy');
  });

  test('a long file is cut and a note says so', () => {
    const html = show(input('code', 'big.txt', 'text/plain', { 'big.txt': 'a'.repeat(MAX_CODE_CHARS + 10) }));
    assertDocument(html);
    assert.equal(textOf(named(html, 'pre')[0] as Element).length, MAX_CODE_CHARS);
    assert.match(html, /<p class="note">Only the start of this file is shown here\./);
  });

  test('a file that is not text gives a notice', () => {
    const html = show(input('code', 'a.bin', 'application/octet-stream', { 'a.bin': null }));
    assertDocument(html);
    assert.match(html, /This file is not text that can be shown here\./);
  });
});

describe('viewerDocument: file', () => {
  test('audio is played by an audio element with controls', () => {
    for (const [path, type] of [['a.mp3', 'audio/mpeg'], ['a.wav', 'audio/wav'], ['a.m4a', 'audio/mp4'], ['a.ogg', 'audio/ogg']] as const) {
      const html = show(input('file', path, type, { [path]: null }));
      assertDocument(html);
      const players = named(html, 'audio');
      assert.equal(players.length, 1);
      assert.equal(attr(players[0] as Element, 'src'), FILES_BASE + path);
      assert.equal(attr(players[0] as Element, 'controls'), '');
      assert.equal(attr(players[0] as Element, 'autoplay'), null);
    }
  });

  test('video is played by a video element with controls', () => {
    for (const [path, type] of [['a.mp4', 'video/mp4'], ['a.webm', 'video/webm'], ['a.mov', 'video/quicktime']] as const) {
      const html = show(input('file', path, type, { [path]: null }));
      assertDocument(html);
      const players = named(html, 'video');
      assert.equal(players.length, 1);
      assert.equal(attr(players[0] as Element, 'src'), FILES_BASE + path);
      assert.equal(attr(players[0] as Element, 'controls'), '');
      assert.equal(attr(players[0] as Element, 'autoplay'), null);
    }
  });

  test('each other type gives a short notice', () => {
    for (const [path, type] of [['a.zip', 'application/zip'], ['a.pdf', 'application/pdf'], ['a.bin', 'application/octet-stream']] as const) {
      const html = show(input('file', path, type, { [path]: '<script>alert(1)</script>' }));
      assertDocument(html);
      assert.match(html, /<p class="notice">This file cannot be shown here\. You can download it from the page around this frame\.<\/p>/);
      assert.ok(!html.includes('alert'));
    }
  });
});

describe('viewerDocument: values from the home and from the artifact', () => {
  test('the title is text', () => {
    const title = '</title><script>alert(1)</script><img src=x onerror=alert(1)>"';
    const cases: ViewerInput[] = [
      input('document', 'a.md', 'text/markdown', { 'a.md': 'x' }, { title }),
      input('image', 'a.png', 'image/png', { 'a.png': null }, { title }),
      input('code', 'a.txt', 'text/plain', { 'a.txt': 'x' }, { title }),
      input('file', 'a.zip', 'application/zip', {}, { title }),
    ];
    for (const item of cases) {
      const html = show(item);
      assert.equal(named(html, 'script').length, 0);
      assert.equal(textOf(named(html, 'title')[0] as Element), title);
      for (const img of named(html, 'img')) assert.equal(attr(img, 'alt'), title);
    }
  });

  test('an address with markup characters stays inside its attribute', () => {
    const html = show(input('image', 'a.png', 'image/png', {}, { fileUrl: () => 'https://files.test/a/7f3k/v3/a.png?x="><script>alert(1)</script>' }));
    assert.equal(named(html, 'script').length, 0);
    assert.equal(attr(named(html, 'img')[0] as Element, 'src'), 'https://files.test/a/7f3k/v3/a.png?x="><script>alert(1)</script>');
  });

  test('a file of the kind file, or of a custom kind with the base file, is shown as text and never as markup', () => {
    const cases = [
      ['a.md', 'text/markdown', '# Hi <u>x</u>'],
      ['a.mmd', 'application/vnd.mermaid', 'graph TD; a-->b'],
      ['a.csv', 'text/csv', 'a,b\n1,2\n'],
      ['a.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
      ['a.html', 'text/html', '<script>alert(1)</script>'],
      ['a.json', 'application/json', '{"a":1}'],
    ] as const;
    for (const [kind, more] of [['file', {}], ['com.example/raw', { base: 'file' }]] as const) {
      for (const [path, type, source] of cases) {
        const html = show(input(kind, path, type, { [path]: source }, more));
        assertDocument(html);
        assert.deepEqual(named(html, 'code').map(textOf), [source], `${kind} ${type}`);
        for (const name of ['h1', 'u', 'table', 'img', 'script']) assert.equal(named(html, name).length, 0, `${kind} ${type} ${name}`);
        // A file that is not text has only the download.
        const binary = show(input(kind, path, type, { [path]: null }, more));
        assertDocument(binary);
        assert.match(binary, /<p class="notice">This file is not text that can be shown here\. You can download it/);
        assert.equal(named(binary, 'img').length, 0);
      }
      for (const [path, type, element] of [['a.png', 'image/png', 'img'], ['a.wav', 'audio/wav', 'audio'], ['a.mp4', 'video/mp4', 'video']] as const) {
        assert.equal(named(show(input(kind, path, type, { [path]: 'RIFF' }, more)), element).length, 1, type);
      }
    }
  });

  test('a function of the home that throws gives a notice, not an error', () => {
    const fail = (): never => {
      throw new Error('no');
    };
    for (const [kind, path, type] of [['document', 'a.md', 'text/markdown'], ['sheet', 'a.csv', 'text/csv'], ['diagram', 'a.mmd', 'application/vnd.mermaid'], ['image', 'a.png', 'image/png'], ['code', 'a.txt', 'text/plain'], ['file', 'a.mp4', 'video/mp4']] as const) {
      const html = show(input(kind, path, type, {}, { text: fail, fileUrl: fail }));
      assertDocument(html);
      assert.match(html, /<p class="notice">This file cannot be shown here\./);
    }
  });
});

describe('VIEWER_ASSETS', () => {
  test('each asset is a file on disk with an absolute path', () => {
    assert.deepEqual(Object.keys(VIEWER_ASSETS).sort(), ['diagram.js', 'mermaid.min.js', 'viewer.css']);
    for (const [name, file] of Object.entries(VIEWER_ASSETS)) {
      assert.ok(isAbsolute(file), `${name}: ${file}`);
      assert.ok(existsSync(file), `${name}: ${file} is there`);
    }
    assert.ok(VIEWER_ASSETS['mermaid.min.js'].endsWith('/mermaid/dist/mermaid.min.js'));
  });

  test('no text of an asset can end its element, and a script is still the same script', () => {
    for (const name of ['mermaid.min.js', 'diagram.js'] as const) {
      const text = inlineAsset(name);
      assert.ok(!/<\/?script|<!--/i.test(text), name);
      assert.doesNotThrow(() => new vm.Script(text), name);
      assert.ok(text.replaceAll('\\x3C', '<') === readFileSync(VIEWER_ASSETS[name], 'utf8').replaceAll('\\x3C', '<'), name);
    }
    assert.equal(inlineAsset('viewer.css'), readFileSync(VIEWER_ASSETS['viewer.css'], 'utf8'));
    assert.ok(!inlineAsset('viewer.css').includes('<'));
  });

  test('the style keeps the size and the alignment that the document rules permit in raw HTML', () => {
    const css = readFileSync(VIEWER_ASSETS['viewer.css'], 'utf8');
    // A style rule wins over an attribute, so a general `height: auto` or `text-align: left` would turn the attribute off.
    assert.doesNotMatch(css, /(?:^|[,}\n])\s*img\s*(?:,\s*video\s*)?\{[^}]*height: auto/);
    assert.match(css, /\[align='center'\] \{\s*text-align: center;/);
    assert.match(css, /\[align='right'\] \{\s*text-align: right;/);
  });

  test('the style and the script of the viewer load nothing', () => {
    const css = readFileSync(VIEWER_ASSETS['viewer.css'], 'utf8');
    assert.ok(!/@import|url\(|https?:|\/\//.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'viewer.css names no address');
    assert.match(css, /prefers-color-scheme: dark/);
    assert.match(css, /@media \(max-width:/);
    const script = readFileSync(VIEWER_ASSETS['diagram.js'], 'utf8');
    const code = script.replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/https?:\/\/|fetch\(|XMLHttpRequest|import\(|eval\(|new Function|document\.write|window\.open|location\b|postMessage/.test(code), 'diagram.js loads nothing and talks to nobody');
    // The one place where markup from Mermaid is parsed is a template, which is inert.
    // The other one reads one character code, which is letters and digits only, in a template also.
    assert.deepEqual(code.match(/\b\w+\.innerHTML\b/g), ['template.innerHTML', 'template.innerHTML']);
    assert.ok(!code.includes('bindFunctions'), 'click actions are never attached');
  });
});

// ---------------------------------------------------------------------------
// The script that draws diagrams, with a stand-in for Mermaid and for the page

interface FakeBlock {
  textContent: string;
  hidden: boolean;
  attributes: Record<string, string>;
  notes: string[];
}

interface Run {
  config: Record<string, unknown> | null;
  rendered: string[];
  blocks: FakeBlock[];
}

/** Runs diagram.js on blocks with the given sources. The stand-in for Mermaid records what it gets and then fails. */
async function runDiagramScript(sources: string[], mermaid?: object | null, more: { createElement?: (tag: string) => object; XMLSerializer?: unknown } = {}): Promise<Run> {
  const run: Run = { config: null, rendered: [], blocks: [] };
  const fakeMermaid = {
    startOnLoad: true,
    mermaidAPI: { defaultConfig: { theme: 'default', flowchart: {}, sequence: {}, gantt: {}, class: {}, themeCSS: undefined, fontFamily: 'x', securityLevel: 'strict', secure: [] } },
    initialize(config: Record<string, unknown>) {
      run.config = config;
    },
    render(_id: string, text: string) {
      run.rendered.push(text);
      return Promise.reject(new Error('the stand-in draws nothing'));
    },
  };
  for (const source of sources) {
    const block: FakeBlock = { textContent: source, hidden: false, attributes: { 'data-diagram': 'mermaid' }, notes: [] };
    run.blocks.push(block);
  }
  const elements = run.blocks.map(block => ({
    get textContent() {
      return block.textContent;
    },
    set hidden(value: boolean) {
      block.hidden = value;
    },
    getAttribute: (name: string) => block.attributes[name] ?? null,
    setAttribute: (name: string, value: string) => {
      block.attributes[name] = value;
    },
    parentNode: {
      insertBefore: (node: { textContent?: string }) => {
        block.notes.push(String(node.textContent ?? ''));
      },
    },
  }));
  const window: Record<string, unknown> = { mermaid: mermaid === undefined ? fakeMermaid : mermaid, matchMedia: () => ({ matches: false }) };
  const document = {
    readyState: 'complete',
    querySelectorAll: (selector: string) => (selector === 'pre[data-diagram="mermaid"]' ? elements : []),
    createElement: more.createElement ?? (() => ({ className: '', textContent: '' })),
    addEventListener: () => undefined,
  };
  const context = vm.createContext({ window, document, Promise, JSON, RegExp, Object, Array, String, Number, Math, isFinite, encodeURIComponent, XMLSerializer: more.XMLSerializer });
  vm.runInContext(readFileSync(VIEWER_ASSETS['diagram.js'], 'utf8'), context, { timeout: 10_000 });
  // The script draws one block after the other; each step is a promise.
  for (let i = 0; i < 20 * (sources.length + 1); i++) await new Promise<void>(resolve => setImmediate(resolve));
  if (mermaid === undefined) assert.equal(fakeMermaid.startOnLoad, false, 'Mermaid is told not to draw on its own');
  return run;
}

/**
 * What Mermaid gets for a source, and the text that the picture then shows. The stand-in for Mermaid draws its whole
 * source as one label, and a style that has the same text.
 */
async function drawn(source: string): Promise<{ got: string; label: string; style: string }> {
  let got = '';
  const label = { nodeType: 3, data: '' };
  const style = { nodeType: 3, data: '' };
  const parts = [{ localName: 'text', attributes: [], childNodes: [label] }, { localName: 'style', attributes: [], childNodes: [style] }];
  const svg = { querySelectorAll: (selector: string) => (selector === '*' ? parts : []), getAttribute: () => '0 0 10 10', setAttribute() {}, style: {} };
  const codes: Record<string, string> = { '&quot;': '"', '&#9829;': '\u2665', '&lt;': '<', '&gt;': '>', '&#35;': '#', '&#1;': '\u0001' };
  const make = (tag: string) => {
    if (tag !== 'template') return { addEventListener() {}, appendChild() {} };
    const template = { innerHTML: '', content: { querySelector: () => svg, get textContent() { return codes[template.innerHTML] ?? template.innerHTML; } } };
    return template;
  };
  const drawing = {
    initialize() {},
    render(_id: string, text: string) {
      got = label.data = style.data = text;
      return Promise.resolve({ svg: '<svg></svg>' });
    },
  };
  await runDiagramScript([source], drawing, { createElement: make, XMLSerializer: class { serializeToString() { return ''; } } });
  return { got, label: label.data, style: style.data };
}

/**
 * Whether Mermaid 12 would read configuration from this text. It reads front
 * matter at the start of the text, and it looks for directives after it has
 * removed one kind of comment (detectDirective in its src/utils.ts).
 */
function hasConfiguration(text: string): boolean {
  const directive = /%{2}{\s*(?:(\w+)\s*:|(\w+))\s*(?:(\w+)|((?:(?!}%{2}).|\r?\n)*))?\s*(?:}%{2})?/i;
  const withoutOpen = /\s*(?:(\w+)(?=:):|(\w+))\s*(?:(\w+)|((?:(?!}%{2}).|\r?\n)*))?\s*(?:}%{2})?/;
  const comment = new RegExp(`[%]{2}(?![{]${withoutOpen.source})(?=[}][%]{2}).*\n`, 'gi');
  if (directive.test(text) || directive.test(text.trim().replace(comment, ''))) return true;
  // A text that starts with a line break has no front matter for Mermaid.
  if (text.startsWith('\n')) return false;
  // If not, it must start with the front matter that the script wrote: a title and nothing else.
  return !/^---\ntitle: "(?:[^"\\\n]|\\.)*"\n---\n\n(?!\s*---)/.test(text);
}

describe('diagram.js', () => {
  test('Mermaid gets the strict configuration, and each key is closed to the source', async () => {
    const run = await runDiagramScript(['graph TD; a-->b']);
    const config = run.config as Record<string, unknown>;
    assert.equal(config.securityLevel, 'strict');
    assert.equal(config.htmlLabels, false);
    assert.equal(config.startOnLoad, false);
    assert.equal(config.suppressErrorRendering, true);
    assert.equal(typeof config.maxTextSize, 'number');
    assert.equal(typeof config.maxEdges, 'number');
    const secure = config.secure as string[];
    for (const key of ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'theme', 'themeVariables', 'themeCSS', 'fontFamily', 'flowchart', 'sequence', 'gantt', 'class', 'dompurifyConfig', 'suppressErrorRendering', 'config']) {
      assert.ok(secure.includes(key), `${key} is in the list of keys a source cannot set`);
    }
  });

  test('a plain source goes to Mermaid as it is, after one line break', async () => {
    const run = await runDiagramScript(['graph TD\r\n  a-->b\r\n']);
    assert.deepEqual(run.rendered, ['\ngraph TD\n  a-->b\n']);
  });

  test('front matter and directives are removed before Mermaid gets the text', async () => {
    const sources = [
      '---\nconfig:\n  securityLevel: loose\n  htmlLabels: true\n---\ngraph TD; a-->b',
      '---\ntitle: Sales by region\nconfig:\n  theme: forest\n  themeCSS: "* { fill: red }"\n---\ngraph TD; a-->b',
      '  ---\n  config:\n    securityLevel: loose\n  ---\ngraph TD; a-->b',
      '---\n\n---\nconfig:\n  securityLevel: loose\n---\ngraph TD; a-->b',
      '---\ntitle: a\n---\n---\nconfig:\n  securityLevel: loose\n---\ngraph TD; a-->b',
      '---\r\nconfig:\r\n  securityLevel: loose\r\n---\r\ngraph TD; a-->b',
      '---\ntitle: &a {config: {securityLevel: loose}}\n---\ngraph TD; a-->b',
      '---\ntitle: |\n  x\nconfig: {securityLevel: loose}\n---\ngraph TD; a-->b',
      '%%{init: {"securityLevel": "loose", "htmlLabels": true}}%%\ngraph TD; a-->b',
      '%%{ initialize: { "theme": "forest" } }%%\ngraph TD; a-->b',
      'graph TD; a-->b\n%%{init: {"themeCSS": "* { fill: red }"}}%%',
      '%%{wrap}%%\nsequenceDiagram\n  A->>B: x',
      '%%%%{init: {"a":1}}%%{init: {"securityLevel":"loose"}}%%\ngraph TD; a-->b',
      '%%{in%%{init: {"a":1}}%%it: {"securityLevel":"loose"}}%%\ngraph TD; a-->b',
      // Mermaid removes `%%}%%` comments before it looks for directives. That must not join two pieces into one.
      '%%%}%% x\n%{init: {"securityLevel":"loose"}}%%\ngraph TD; a-->b',
      '%%%}%% x\n%{init:{"securityLevel":"loose"}}%%\ngraph TD; a-->b',
    ];
    const run = await runDiagramScript(sources);
    assert.equal(run.rendered.length, sources.length);
    run.rendered.forEach((text, index) => {
      assert.ok(!hasConfiguration(text), `source ${index} still has configuration: ${JSON.stringify(text)}`);
      assert.ok(text.includes('a-->b') || text.includes('A->>B'), `source ${index} keeps its diagram: ${JSON.stringify(text)}`);
    });
    // A directive with no end mark takes the rest of the text in Mermaid, and so it does here.
    const open = await runDiagramScript(['graph TD; a-->b\n%%{init: {"securityLevel": "loose"}\ngraph TD; c-->d']);
    assert.deepEqual(open.rendered, ['\ngraph TD; a-->b\n']);
    // The title is the one part of front matter that is kept, and only in a form this script wrote.
    assert.equal(run.rendered[1], '---\ntitle: "Sales by region"\n---\n\ngraph TD; a-->b');
    assert.equal(run.rendered[0], '\ngraph TD; a-->b');
  });

  test('when Mermaid fails, the source stays on the page as text, with a note', async () => {
    const run = await runDiagramScript(['not a diagram <script>alert(1)</script>', 'graph TD; a-->b']);
    for (const block of run.blocks) {
      assert.equal(block.hidden, false);
      assert.equal(block.attributes['data-diagram-state'], 'failed');
      assert.deepEqual(block.notes, ['This diagram cannot be drawn. This is its source.']);
    }
    assert.equal(run.blocks[0]?.textContent, 'not a diagram <script>alert(1)</script>');
  });

  test('HTML labels are off for each diagram, and one that a diagram has all the same is removed before the picture is shown', async () => {
    const run = await runDiagramScript(['graph TD; a-->b']);
    for (const key of ['journey', 'sequence']) assert.deepEqual({ ...(run.config?.[key] as object) }, { textPlacement: 'tspan' }, key);

    // A stand-in for the parts of a document that the script uses on an SVG. The script gets no other way to see what is in it.
    const names = ['g', 'foreignObject', 'text', 'script', 'foreignObject', 'a'];
    let parts = names.map(name => ({ name, attributes: [] as { name: string }[], remove() { parts = parts.filter(part => part !== this); }, removeAttribute() {}, childNodes: [] }));
    const svg = {
      querySelectorAll: (selector: string) => parts.filter(part => selector === '*' || selector.split(', ').includes(part.name)),
      getAttribute: () => '0 0 10 10', setAttribute() {}, style: {},
    };
    const shown: { src?: string }[] = [];
    const make = (tag: string) => {
      if (tag === 'template') return { innerHTML: '', content: { querySelector: () => svg } };
      const element: { src?: string; addEventListener(): void; appendChild(): void } = { addEventListener() {}, appendChild() {} };
      if (tag === 'img') shown.push(element);
      return element;
    };
    const drawing = { initialize() {}, render: () => Promise.resolve({ svg: '<svg></svg>' }) };
    await runDiagramScript(['journey'], drawing, { createElement: make, XMLSerializer: class { serializeToString() { return parts.map(part => part.name).join(); } } });
    assert.equal(shown.length, 1);
    assert.equal(decodeURIComponent(shown[0]!.src!.split(',').slice(1).join()), 'g,text,a', 'the text that Mermaid puts next to a label stays');
  });

  test('a character code in a label is shown as its character, in each type of diagram', async () => {
    const sources: Record<string, string> = {
      'a flowchart': 'graph TD\n A["say #quot;hi#quot; #9829;"] -->|"#quot;e#quot;"| B',
      'a state diagram': 'stateDiagram-v2\n s1 : say #quot;hi#quot; #9829;',
      'a class diagram': 'classDiagram\n class A["say #quot;hi#quot; #9829;"]',
      'an entity diagram': 'erDiagram\n A["say #quot;hi#quot; #9829;"]',
      'a mindmap': 'mindmap\n  root["say #quot;hi#quot; #9829;"]',
      'a requirement diagram': 'requirementDiagram\n requirement r {\n text: "say #quot;hi#quot; #9829;"\n }',
      'a sequence diagram': 'sequenceDiagram\n A->>B: say #quot;hi#quot; #9829;',
    };
    for (const [name, source] of Object.entries(sources)) {
      const { got, label } = await drawn(source);
      assert.doesNotMatch(got, /#|"hi"/, `${name}: Mermaid gets no code, and no character that can end the label`);
      assert.ok(label.includes('say "hi" \u2665'), `${name}: ${label}`);
    }
    // A character that can start markup is in the text of the picture only, and never in what Mermaid gets or in a style.
    const markup = await drawn('graph TD\n A["#lt;b#gt;"]');
    assert.ok(markup.label.includes('<b>'));
    assert.doesNotMatch(markup.got + markup.style, /<b>/);
    // A color, a reference that the source writes itself, and a name that is no code stay as they are.
    for (const same of ['graph TD\n style A fill:#333;', 'graph TD\n classDef k fill:#333,stroke:#35;', 'graph TD\n A["&quot; &amp;quot;"]', 'graph TD\n A["#bogus;"]']) {
      assert.equal((await drawn(same)).got, `\n${same}`);
    }
    // XML cannot have a control character. The picture would not be shown.
    assert.ok((await drawn('graph TD\n A["#1;"]')).label.includes('"\ufffd"'));
    // A character for private use that the source has itself is not used for something else.
    assert.ok((await drawn('graph TD\n A["\ue000#quot;\ue001"]')).label.includes('"\ue000"\ue001"'));
  });

  test('a part of a label that Mermaid drops is shown as its source', async () => {
    // Each of these is what Mermaid reads as a link, an image, a strikethrough, code, an address or an escape.
    const mark = /\]\(|~|[^"]`[^"]|:\/\/|@y|www\.|\\\*/;
    const text = 'see [docs](https://e.x) ![i](u) ~~b~~ ~c~ www.a.bc x@y.zz \\*d\\* **bold** end';
    const labels = [
      `graph TD\n A["\`${text}\`"]`,
      `%% a comment\nmindmap\n  root\n    ${text} \`code\``,
      `kanban\n  t[${text}]`,
      `stateDiagram-v2\n s1 : ${text}`,
      `erDiagram\n A ||--o{ B : "${text}"`,
      `requirementDiagram\n requirement r {\n text: "${text}"\n }`,
      `classDiagram\n class A["${text}"]`,
      `classDiagram\n A --> B : see ~~b~~ [a](b) **bold** end`,
    ];
    for (const source of labels) {
      const { got, label } = await drawn(source);
      assert.doesNotMatch(got, mark, source);
      assert.ok(got.includes('**bold**'), 'Mermaid still shows emphasis');
      assert.equal(label, `\n${source}`, 'the label has all its text');
    }
    // What is not a label stays: an ordinary label of a flowchart, a link with no line, and the types and names of a class diagram.
    for (const same of [`graph TD\n A["${text}"] ~~~ B`, 'classDiagram\n class `Odd Name`\n class S~Shape~{\n  List~List~int~~ p\n }\n S : +List~List~int~~ m']) {
      assert.equal((await drawn(same)).got, `\n${same}`);
    }
  });

  test('a source that is too long is not sent to Mermaid', async () => {
    const run = await runDiagramScript(['graph TD\n' + 'a-->b\n'.repeat(20_000)]);
    assert.deepEqual(run.rendered, []);
    assert.equal(run.blocks[0]?.attributes['data-diagram-state'], 'failed');
  });

  test('a hostile source does not hold the script for a long time', async () => {
    const sources = ['%%{a ', '%%%{a ', '%%{', '---\n', '%%}%% x\n', '%%{a:b\n', 'classDiagram\n', '%%\n', '\n', 'classDiagram\nA : ~~a', ' ~~a', ': ~~a', '@a', 'style a:#1', '#1;'].flatMap(piece => [50_000, 200_000].map(size => piece.repeat(Math.floor(size / piece.length))));
    const start = performance.now();
    await runDiagramScript(sources);
    assert.ok(performance.now() - start < 8_000);
  });

  test('without a real Mermaid object, nothing is drawn', async () => {
    for (const mermaid of [null, {}, { initialize: 'x', render: 'y' }]) {
      const run = await runDiagramScript(['graph TD; a-->b'], mermaid);
      assert.equal(run.config, null);
      assert.equal(run.blocks[0]?.attributes['data-diagram-state'], 'failed');
    }
  });
});
