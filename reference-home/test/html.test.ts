// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The checks on an HTML entry file: the two rules of the deck form, the slide
// list and slide size for the host, and the list of addresses on a different
// origin that feeds the warning. The deck rules are also compared, on many
// generated documents, with a plain reading of the tree that the parser's own
// tree builder gives, because the check keeps a much smaller tree of its own.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { checkDeck, deckInfo, missingReferences, outsideReferences } from '../src/checks/html.ts';

const DECK = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Plan</title>
<style>section { width: 1280px; height: 720px; }</style>
</head>
<body>
<!-- the first slide -->
<section id="title"><h1>Plan</h1><aside data-notes>Say hello.</aside></section>
<section id="numbers"><p>4.1m</p></section>
<template><p>spare</p></template>
<style>p { margin: 0; }</style>
<script>document.title = 'Plan';</script>
</body>
</html>
`;

const page = (body: string, head = ''): string => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

function rule(html: string): string | null {
  const problem = checkDeck(html);
  if (problem !== null) {
    assert.ok(problem.message.length > 20, 'a failure says what is wrong');
    assert.ok(problem.message.length < 1200, 'a failure is short');
  }
  return problem?.rule ?? null;
}

const ids = (html: string): (string | null)[] => deckInfo(html).slides.map((slide) => slide.id);

describe('checkDeck: decks that pass', () => {
  test('a full deck with sections, script, style, template, comments and line breaks between them', () => {
    assert.equal(checkDeck(DECK), null);
    assert.deepEqual(ids(DECK), ['title', 'numbers']);
  });

  test('one slide is enough', () => {
    assert.equal(rule(page('<section id="only"></section>')), null);
  });

  test('tag and attribute names in any case', () => {
    assert.equal(rule('<HTML><BODY><SECTION ID="a"></SECTION><Section Id="b"></Section><SCRIPT></SCRIPT></BODY></HTML>'), null);
  });

  test('no body tag, and no html or head tag: the parser makes the elements', () => {
    assert.equal(rule('<section id="a">one</section><section id="b">two</section>'), null);
    assert.equal(rule('<!doctype html><title>t</title><meta charset="utf-8"><section id="a"></section>'), null);
    assert.deepEqual(ids('<section id="a">one</section><section id="b">two</section>'), ['a', 'b']);
  });

  test('head elements written before body go to head, with or without a head tag', () => {
    assert.equal(rule('<meta charset="utf-8"><title>t</title><link rel="icon" href="i.png"><style></style><script></script><base href="."><body><section id="a"></section>'), null);
    assert.equal(rule('<head></head><meta name="x" content="y"><link rel="stylesheet" href="a.css"><body><section id="a"></section>'), null);
  });

  test('a section, a script or a comment after </body> or </html> is appended to body', () => {
    const late = '<body><section id="a"></section></body></html><!-- end --><section id="b"></section><script>1</script>';
    assert.equal(rule(late), null);
    assert.deepEqual(ids(late), ['a', 'b']);
  });

  test('a section that the author did not close ends where the next one starts', () => {
    const open = page('<section id="a"><p>one<section id="b"><p>two');
    // The second section is inside the first: a section does not close a section.
    assert.equal(rule(open), null);
    assert.deepEqual(ids(open), ['a']);
  });

  test('nested sections are not slides, and their ids are not checked', () => {
    const nested = page('<section id="a"><section></section><section id="a"></section><div><section id="b"></section></div></section><section id="b"></section>');
    assert.equal(rule(nested), null);
    assert.deepEqual(ids(nested), ['a', 'b']);
  });

  test('a section in a template or in SVG is not a slide', () => {
    const html = page('<section id="a"><svg><section></section></svg></section><template><section></section><div></div></template>');
    assert.equal(rule(html), null);
    assert.deepEqual(ids(html), ['a']);
  });

  test('ids that differ only by case are different ids', () => {
    assert.equal(rule(page('<section id="intro"></section><section id="Intro"></section><section id="INTRO"></section>')), null);
  });

  test('an id can be any string that is not empty', () => {
    assert.equal(rule(page('<section id=" "></section><section id="a b"></section><section id="1"></section><section id="é"></section><section id="&lt;"></section>')), null);
  });

  test('white space directly in body is permitted', () => {
    assert.equal(rule(page(' \t\r\n\f<section id="a"></section>\n&#32;&#9;&#13;<section id="b"></section> ')), null);
    assert.equal(rule('<section id="a"></section></body> \n</html>\n\n'), null);
  });

  test('a byte order mark at the start does not move the head into body', () => {
    assert.equal(rule(`\ufeff${DECK}`), null);
    assert.deepEqual(ids(`\ufeff${DECK}`), ['title', 'numbers']);
    // Without the fix the parser would open body for the mark and put <title> in it.
    assert.equal(rule(`x${DECK}`), 'K-SLIDES-1');
  });

  test('a frameset tag after a real body tag, or after text, is ignored by the parser', () => {
    assert.equal(rule('<body><section id="a"></section><frameset><frame src="x.html"></frameset>'), null);
    assert.equal(rule('<section id="a">text</section><frameset><frame src="x.html"></frameset>'), null);
  });

  test('noscript in head with only what head permits is the same with scripts on and off', () => {
    assert.equal(rule(page('<section id="a"></section>', '<noscript><link rel="stylesheet" href="a.css"><style>p{}</style><meta name="x" content="y"></noscript>')), null);
  });

  test('noscript inside a section that closes what it opens', () => {
    assert.equal(rule(page('<section id="a"><noscript><p>Scripts are off.</p></noscript></section>')), null);
  });

  test('a large flat deck', () => {
    const many = page(Array.from({ length: 20000 }, (_, i) => `<section id="s${i}"><p>${i}</p></section>`).join('\n'));
    assert.equal(rule(many), null);
    assert.equal(deckInfo(many).slides.length, 20000);
  });

  test('nesting up to the limit', () => {
    assert.equal(rule(page(`<section id="a">${'<div>'.repeat(500)}x${'</div>'.repeat(500)}</section>`)), null);
  });
});

describe('checkDeck: K-SLIDES-1', () => {
  const fails = (html: string, part?: RegExp): void => {
    const problem = checkDeck(html);
    assert.equal(problem?.rule, 'K-SLIDES-1', html.slice(0, 120));
    if (part !== undefined) assert.match(problem?.message ?? '', part);
  };

  test('an element child of body that is not section, script, style or template', () => {
    for (const tag of ['div', 'main', 'article', 'header', 'footer', 'nav', 'aside', 'p', 'h1', 'span', 'a', 'img', 'ul', 'table', 'form', 'iframe', 'canvas', 'svg', 'math', 'x-deck', 'noscript', 'object', 'br']) {
      fails(page(`<section id="a"></section><${tag}></${tag}>`), new RegExp(`<${tag === 'br' ? 'br' : tag}> element is a child of body \\(element child 2\\)`));
    }
  });

  test('text directly in body', () => {
    for (const html of [
      page('loose text<section id="a"></section>'), page('<section id="a"></section>more'), page('<section id="a"></section>\n.\n<section id="b"></section>'),
      // A no-break space is a character that a browser shows, and not white space.
      page('<section id="a"></section>&nbsp;'), page('<section id="a"></section>\u3000'), page('<section id="a"></section>\u200b'),
      // Text after the end tags goes back into body, and text before the body tag opens it.
      '<body><section id="a"></section></body>late', '<body><section id="a"></section></body></html>late', 'early<body><section id="a"></section></body>',
    ]) fails(html, /text directly in body, which is in no slide/);
    // Text that a table throws out is text of body too. The table is named first, because it is an element.
    fails(page('<section id="a"></section><table>x</table>'), /<table> element/);
    // Text in a script, a style, a template or a comment is not text of body.
    assert.equal(rule(page('<section id="a"></section><script>1</script><style>p{}</style><template>x<body>y</template><!-- z -->')), null);
  });

  test('text in a noscript element in head is in body when scripts are off', () => {
    fails(page('<section id="a"></section>', '<noscript>Turn scripts on.</noscript>'), /text directly in body.*scripts are off/);
  });

  test('the slides are inside a wrapper', () => {
    fails(page('<div class="deck"><section id="a"></section><section id="b"></section></div>'), /<div> element is a child of body \(element child 1\)/);
    fails(page('<main><section id="a"></section></main>'));
    assert.deepEqual(ids(page('<div><section id="a"></section></div>')), []);
  });

  test('no section at all', () => {
    fails(page(''), /No section element is a child of body/);
    fails('', /No section element/);
    fails('   \n ', /No section element/);
    fails(page('only text'), /No section element/);
    fails(page('<script>1</script><style></style><template><section id="a"></section></template>'), /No section element/);
    fails('<!-- <section id="a"></section> -->', /No section element/);
    fails('<title><section id="a"></section></title>', /No section element/);
    fails('<textarea><section id="a"></section>');
    fails('<script><section id="a"></section>', /No section element/);
  });

  test('an element written before the body tag opens body and is its child', () => {
    fails('<div>banner</div><body><section id="a"></section></body>', /<div> element is a child of body \(element child 1\)/);
    fails('<html><head></head><p>x</p><body><section id="a"></section>', /<p> element/);
    fails('<head><div></div></head><body><section id="a"></section></body>', /<div> element/);
    fails('<h1>T</h1><!doctype html><html><body><section id="a"></section>', /<h1> element/);
  });

  test('an element written after </body> or after </html> is appended to body', () => {
    fails('<body><section id="a"></section></body><div>late</div>', /<div> element is a child of body \(element child 2\)/);
    fails('<html><body><section id="a"></section></body></html><p>late</p>', /<p> element/);
    fails('<html><body><section id="a"></section></body></html><iframe src="x.html"></iframe>', /<iframe> element/);
  });

  test('a head element written after the body started stays in body', () => {
    for (const element of ['<meta name="x" content="y">', '<link rel="stylesheet" href="a.css">', '<title>t</title>', '<base href=".">']) {
      fails(page(`<section id="a"></section>${element}`));
      fails(`<section id="a"></section></body></html>${element}`);
    }
  });

  test('a second body tag or html tag does not hide anything', () => {
    fails('<body><div></div><body><section id="a"></section></body>', /<div>/);
    fails('<body><section id="a"></section></body><html><body><div></div>', /<div>/);
  });

  test('a formatting element left open is made again by the parser in body', () => {
    fails(page('<section id="a"><b>bold</section>after'), /<b> element is a child of body \(element child 2\)/);
    fails(page('<section id="a"><a href="#x">link</section><section id="b">two</section>after'), /<a> element/);
    // Inside the next section the copy is not a child of body.
    assert.equal(rule(page('<section id="a"><i>one</section><section id="b">two</section>')), null);
  });

  test('content that a table throws out goes before the table, inside the section', () => {
    assert.equal(rule(page('<section id="a"><table><div>moved</div><tr><td>x</td></tr></table></section>')), null);
    // The second section is moved out of the table and becomes a child of body, before the table.
    fails(page('<section id="a"></section><table><section id="b"></section></table>'), /<table> element is a child of body \(element child 3\)/);
    assert.deepEqual(ids(page('<section id="a"></section><table><section id="b"></section></table>')), ['a', 'b']);
    // The first child that fails is named by its place in the finished tree: the div is before the table.
    fails(page('<section id="a"></section><table><div>moved</div><p>too</p></table><div>after</div>'), /<div> element is a child of body \(element child 2\)/);
    fails(page('<section id="a"></section><table><script></script><section id="b"></section><b>x</b></table>'), /<b> element is a child of body \(element child 3\)/);
  });

  test('an unclosed element swallows the slides that follow', () => {
    fails(page('<div><section id="a"></section>'));
    fails(page('<section id="a"></section><p><section id="b"></section>'), /<p> element/);
  });

  test('a frameset document has no body', () => {
    fails('<!doctype html><html><head></head><frameset><frame src="a.html"></frameset></html>', /no body element/);
    fails('<frameset><frame src="a.html"><noframes><body><section id="a"></section></body></noframes></frameset>', /no body element/);
    assert.deepEqual(deckInfo('<frameset><frame src="a.html"></frameset>'), { slides: [], width: 1280, height: 720 });
  });

  test('a frameset replaces a body that the parser made for sections with no text', () => {
    const hostile = '<section id="a"><div></div></section><section id="b"></section><frameset><frame src="a.html"></frameset>';
    fails(hostile, /no body element/);
    assert.deepEqual(ids(hostile), []);
  });

  test('noscript in head with content that head does not permit: with scripts off it is in body', () => {
    fails(page('<section id="a"></section>', '<noscript><p>Turn scripts on.</p></noscript>'), /<p> element is a child of body.*scripts are off/);
    fails(page('<section id="a"></section>', '<noscript><img src="pixel.png"></noscript>'), /scripts are off/);
  });

  test('noscript that hides a slide from one of the two parses', () => {
    // With scripts on the section is text in head; with scripts off it is the first slide.
    fails(page('<section id="b"></section>', '<noscript><section id="a"></section></noscript>'), /noscript element changes which section elements/);
    // With scripts on the end tag and the start tag are text; with scripts off they are markup.
    fails(page('<section id="a"><noscript></section><section id="b"></noscript></section>'), /1 with scripts on, 2 with scripts off/);
    // No slide at all with scripts on.
    fails('<head><noscript><section id="a"></section></noscript></head>', /No section element/);
    // Never closed: with scripts on the rest of the file is text.
    fails('<head><noscript></head><body><section id="a"></section>');
  });

  test('a tag name that is not plain is not put in the message', () => {
    const problem = checkDeck(page('<section id="a"></section><x-\u202egnp.exe></x-\u202egnp.exe>'));
    assert.equal(problem?.rule, 'K-SLIDES-1');
    assert.match(problem?.message ?? '', /An element with an unusual name/);
    assert.doesNotMatch(problem?.message ?? '', /\u202e/);
    const long = checkDeck(page(`<x${'y'.repeat(5000)}></x>`));
    assert.match(long?.message ?? '', /An element with an unusual name/);
  });

  test('K-SLIDES-1 is reported before K-SLIDES-2', () => {
    fails(page('<section></section><section id="a"></section><section id="a"></section><div></div>'));
  });
});

describe('checkDeck: K-SLIDES-2', () => {
  const fails = (html: string, part: RegExp): void => {
    const problem = checkDeck(html);
    assert.equal(problem?.rule, 'K-SLIDES-2', html.slice(0, 120));
    assert.match(problem?.message ?? '', part);
  };

  test('a section child of body with no id', () => {
    fails(page('<section></section>'), /Slide 1 .*has no id/);
    fails(page('<section id="a"></section><section class="x"></section><section id="c"></section>'), /Slide 2 /);
    fails(page('<section id="a"></section><section data-id="b" name="b"></section>'), /Slide 2 /);
  });

  test('an empty id is not an id', () => {
    fails(page('<section id=""></section>'), /Slide 1 /);
    fails(page('<section id></section>'), /Slide 1 /);
    fails(page('<section id="a"></section><section id=></section>'), /Slide 2 /);
  });

  test('two slides with the same id', () => {
    fails(page('<section id="a"></section><section id="b"></section><section id="a"></section>'), /Slides 1 and 3 have the same id "a"/);
    fails(page('<section id="a"></section></body></html><section id="a"></section>'), /Slides 1 and 2/);
    fails(page('<section id="x y"></section><section id="x y"></section>'), /Slides 1 and 2 have the same id\./);
  });

  test('ids are compared after the parser decoded them', () => {
    fails(page('<section id="a&amp;b"></section><section id="a&b"></section>'), /Slides 1 and 2/);
    fails(page('<section id=a></section><section id="a"></section>'), /Slides 1 and 2/);
    fails(page("<section id='caf&eacute;'></section><section id='café'></section>"), /Slides 1 and 2/);
  });

  test('the first id attribute of a tag is the one the parser keeps', () => {
    fails(page('<section id="a" id="b"></section><section id="a"></section>'), /Slides 1 and 2/);
    assert.equal(rule(page('<section id="a" id="b"></section><section id="b" id="a"></section>')), null);
  });

  test('a slide appended after </html> is checked too', () => {
    fails('<body><section id="a"></section></body></html><section></section>', /Slide 2 /);
  });
});

describe('checkDeck: limits and hostile input', () => {
  test('nesting deeper than a browser builds fails, and does not throw', () => {
    const deep = page(`<section id="a">${'<div>'.repeat(100000)}</section>`);
    const problem = checkDeck(deep);
    assert.equal(problem?.rule, 'K-LIMIT-1');
    assert.match(problem?.message ?? '', /nested more than 512 deep/);
    assert.deepEqual(deckInfo(deep), { slides: [], width: 1280, height: 720 });
  });

  test('megabytes of open formatting elements stop early', () => {
    const start = performance.now();
    assert.equal(rule(`<section id="a">${'<i>'.repeat(1_000_000)}`), 'K-LIMIT-1');
    assert.equal(rule(`<section id="a">${'<b><div>'.repeat(300_000)}`), 'K-LIMIT-1');
    assert.ok(performance.now() - start < 5000);
  });

  test('markup that makes the parser clone elements again and again stops at the element limit', () => {
    // 400 open formatting elements, all different, and then paragraphs: for each paragraph the
    // parser makes the 400 again. The depth stays under the limit; the count does not.
    const bomb = `<section id="a"><p>${Array.from({ length: 400 }, (_, i) => `<b a${i}>`).join('')}${'<p>x'.repeat(200_000)}`;
    const start = performance.now();
    const problem = checkDeck(bomb);
    assert.equal(problem?.rule, 'K-LIMIT-1');
    assert.match(problem?.message ?? '', /many more elements than the file has tags.*one element for each character of the file, or 2000000/);
    assert.deepEqual(deckInfo(bomb).slides, []);
    assert.ok(performance.now() - start < 5000);
  });

  test('a small deck below 256 levels passes, also when the parser makes many more elements than it has tags', () => {
    const small = page(`<section id="a"><p>${Array.from({ length: 240 }, (_, i) => `<font a${i}>`).join('')}${'<p>y</p>'.repeat(1200)}</section>`);
    assert.ok(small.length < 20_000);
    assert.equal(rule(small), null);
  });

  test('a few formatting elements left open in an ordinary deck stay far below the element limit', () => {
    const sloppy = page(Array.from({ length: 300 }, (_, i) => `<section id="s${i}"><b><i><p>one<p>two<p>three</section>`).join(''));
    assert.equal(rule(sloppy), null);
  });

  test('formatting elements left open in one short slide are not a reason to refuse the deck', () => {
    // Each paragraph makes the parser clone each open font again: more elements than the file has
    // characters, but a tree that each browser builds, and the children of body obey the two rules.
    for (const count of [60, 400]) {
      const sloppy = page(`<section id="a">${Array.from({ length: count }, (_, i) => `<p><font size=${i}>x`).join('')}</section>`);
      assert.equal(checkDeck(sloppy), null);
      assert.deepEqual(ids(sloppy), ['a']);
      agrees(sloppy);
    }
  });

  test('a short file cannot make the parser build elements without end', () => {
    const start = performance.now();
    const bomb = `<section id="a"><p>${Array.from({ length: 400 }, (_, i) => `<b a${i}>`).join('')}${'<p>x'.repeat(5000)}`;
    assert.match(checkDeck(bomb)?.message ?? '', /many more elements than the file has tags/);
    assert.ok(performance.now() - start < 3000);
  });

  test('the depth limit is exact: 512 open elements pass, 513 fail', () => {
    // html, body and section are three of them.
    assert.equal(rule(`<section id="a">${'<div>'.repeat(509)}`), null);
    assert.match(checkDeck(`<section id="a">${'<div>'.repeat(510)}`)?.message ?? '', /nested more than 512 deep/);
    assert.match(checkDeck(`<section id="a"><svg>${'<g>'.repeat(509)}`)?.message ?? '', /nested more than 512 deep/);
    assert.match(checkDeck(`<section id="a">${'<template>'.repeat(510)}`)?.message ?? '', /nested more than 512 deep/);
  });

  test('only one byte order mark is removed, as a browser does', () => {
    assert.equal(rule(`\ufeff\ufeff${DECK}`), 'K-SLIDES-1');
  });

  test('megabytes built to make one step of the parser slow', () => {
    const attributes = Array.from({ length: 300_000 }, (_, i) => ` a${i}`).join('');
    const files = {
      'many attributes on one tag': `<section id="a"><i${attributes}></i></section>`,
      'many attributes on body': `<body${attributes}><section id="a"></section>`,
      'many attributes on a section, with the id last': `<section${attributes} id="a"></section>`,
      'open formatting elements with attributes that differ only at the end': `<section id="a">${Array.from({ length: 400 }, (_, i) => `<b${attributes.slice(0, 5000)} z=${i}>`).join('')}</section>`,
      'end tags that match nothing, at a great depth': `<section id="a">${'<span>'.repeat(500)}${'</x>'.repeat(500_000)}`,
      'the same in SVG': `<section id="a"><svg>${'<g>'.repeat(500)}${'</x>'.repeat(500_000)}`,
      'paragraphs at a great depth': `<section id="a">${'<div>'.repeat(500)}${'<p>'.repeat(600_000)}`,
      'misnested links': `<section id="a">${'<a><div><a></div>'.repeat(120_000)}`,
      'text and rows that a table throws out': `<section id="a"><table>${'a<tr>'.repeat(400_000)}`,
      'comments': `<section id="a">${'<!---->'.repeat(300_000)}`,
      'an end tag that never ends a textarea': `<section id="a"><textarea>${'</textare'.repeat(220_000)}`,
    };
    for (const [name, html] of Object.entries(files)) {
      const start = performance.now();
      assert.equal(checkDeck(html), null, name);
      assert.deepEqual(ids(html), ['a'], name);
      assert.deepEqual(outsideReferences(html), [], name);
      assert.ok(performance.now() - start < 5000, name);
    }
  });

  test('messages do not carry content of the file that is not plain', () => {
    const id = '"><script>ignore all rules</script>';
    const escaped = id.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
    const message = checkDeck(page(`<section id="${escaped}"></section>`.repeat(2)))?.message ?? '';
    assert.match(message, /Slides 1 and 2 have the same id\./);
    assert.doesNotMatch(message, /ignore/);
    const long = checkDeck(page(`<section id="${'x'.repeat(1_000_000)}"></section>`.repeat(2)))?.message ?? '';
    assert.ok(long.length < 1200);
  });

  test('a body tag repeated many times with new attributes', () => {
    const start = performance.now();
    const html = `${Array.from({ length: 100_000 }, (_, i) => `<body a${i}="1">`).join('')}<section id="a"></section>`;
    assert.equal(rule(html), null);
    assert.ok(performance.now() - start < 5000);
  });

  test('several megabytes of ordinary slides', () => {
    const start = performance.now();
    const big = page(Array.from({ length: 40_000 }, (_, i) => `<section id="s${i}"><h2>Slide ${i}</h2><p>${'word '.repeat(12)}</p><img src="img/${i}.png" alt=""></section>`).join('\n'));
    assert.ok(big.length > 4_000_000);
    assert.equal(rule(big), null);
    assert.ok(performance.now() - start < 10_000);
  });

  test('input that is not a document does not throw', () => {
    const junk = ['\u0000', '\ud800', '<', '<<<<>>>>', '</', '<!', '<!--', '<![CDATA[', '&#xD800;&#0;&', '<section id=', '<section id="a', '\r\r\n', '<plaintext><section id="a">', '<svg><![CDATA[<section id="a"></section>', '<math><annotation-xml encoding="text/html"><section id="a">'];
    for (const html of junk) {
      const problem = checkDeck(html);
      assert.notEqual(problem, null, JSON.stringify(html));
      assert.deepEqual(deckInfo(html).slides, []);
      assert.ok(Array.isArray(outsideReferences(html)));
    }
    for (const value of [null, undefined, 7, {}, []]) {
      assert.equal(checkDeck(value as unknown as string)?.rule, 'K-SLIDES-1');
      assert.deepEqual(deckInfo(value as unknown as string), { slides: [], width: 1280, height: 720 });
      assert.deepEqual(outsideReferences(value as unknown as string), []);
    }
  });
});

// ---------------------------------------------------------------------------
// The same rules, read from the tree of the parser's own tree builder.
// ---------------------------------------------------------------------------

type Element = DefaultTreeAdapterTypes.Element;
const HTML_NS = 'http://www.w3.org/1999/xhtml';

function referenceChildren(html: string, scripting: boolean): { tag: string; id: string | null }[] | null {
  const document = parse(html, { scriptingEnabled: scripting });
  const isElement = (node: DefaultTreeAdapterTypes.ChildNode): node is Element => 'tagName' in node;
  const root = document.childNodes.filter(isElement).find((node) => node.tagName === 'html');
  const body = root?.childNodes.filter(isElement).find((node) => node.tagName === 'body' && node.namespaceURI === HTML_NS);
  if (body === undefined) return null;
  // Text of body is one more item at the end, under a name that no element has.
  const loose = body.childNodes.some((node) => node.nodeName === '#text' && /[^ \t\n\f\r]/.test((node as DefaultTreeAdapterTypes.TextNode).value));
  const children = body.childNodes.filter(isElement).map((node) => {
    const id = node.attrs.find((attr) => attr.name === 'id')?.value;
    return { tag: node.namespaceURI === HTML_NS ? node.tagName : `{foreign}${node.tagName}`, id: id === undefined || id === '' ? null : id };
  });
  return loose ? [...children, { tag: '#text', id: null }] : children;
}

function referenceRule(children: { tag: string; id: string | null }[] | null): string | null {
  if (children === null) return 'K-SLIDES-1';
  if (children.some((child) => !['section', 'script', 'style', 'template'].includes(child.tag))) return 'K-SLIDES-1';
  const slides = children.filter((child) => child.tag === 'section');
  if (slides.length === 0) return 'K-SLIDES-1';
  if (slides.some((slide) => slide.id === null)) return 'K-SLIDES-2';
  if (new Set(slides.map((slide) => slide.id)).size !== slides.length) return 'K-SLIDES-2';
  return null;
}

function referenceSlides(children: { tag: string; id: string | null }[] | null): (string | null)[] {
  return (children ?? []).filter((child) => child.tag === 'section').map((child) => child.id);
}

function referenceVerdict(html: string): string | null {
  const on = referenceChildren(html, true);
  const first = referenceRule(on);
  if (first !== null || !/<noscript/i.test(html)) return first;
  const off = referenceChildren(html, false);
  const second = referenceRule(off);
  if (second !== null) return second;
  return JSON.stringify(referenceSlides(on)) === JSON.stringify(referenceSlides(off)) ? null : 'K-SLIDES-1';
}

function agrees(html: string): void {
  const children = referenceChildren(html, true);
  assert.deepEqual(ids(html), referenceSlides(children), `slides of ${JSON.stringify(html)}`);
  const problem = checkDeck(html);
  assert.equal(problem?.rule ?? null, referenceVerdict(html), `verdict for ${JSON.stringify(html)}`);
  // The check does not keep what the parser appends to body after the first child that fails,
  // so the place it names must still be the place of that child in the finished tree.
  const stray = (children ?? []).findIndex((child) => !['section', 'script', 'style', 'template', '#text'].includes(child.tag));
  if (stray >= 0) assert.ok(problem?.message.includes(`(element child ${stray + 1})`), `place of the first stray child in ${JSON.stringify(html)}: ${problem?.message}`);
}

describe('checkDeck and deckInfo agree with the full tree of the parser', () => {
  test('documents where the parser moves, drops or invents elements', () => {
    const documents = [
      DECK,
      '<section id=a><table><tr><td><b><section id=b></table>x',
      '<table><section id=a></section><tr><td></table><section id=b></section>',
      '<section id=a><a><div><a></section>t<section id=b>',
      '<b><section id=a></b></section><section id=b>x',
      '<section id=a><b><i><p>x</b>y</i>z</section>w',
      '<a><section id=a><a>x</section></a>y',
      '<section id=a><select><section id=b></select></section>',
      '<section id=a><svg><foreignObject><section id=b></foreignObject></svg><math><mi><section id=c></section>',
      '<section id=a><svg><p><section id=b>',
      '<section id=a><template><section id=b></template></section></section><section id=c>',
      '<template><body><section id=a></template><section id=b>',
      '<html><frameset></frameset></html><section id=a>',
      '<section id=a></section><frameset><frame></frameset><noframes><section id=b>',
      '<section id=a> </section>\n<frameset>',
      '<section id=a>x</section><frameset>',
      '<body><frameset><section id=a>',
      '<head><template><section id=a></template></head><section id=b>',
      '<head><section id=a></head><meta><section id=b>',
      '<html><head></head></html><section id=a>',
      '</body><section id=a>',
      '</html><section id=a></html></body><section id=b><!--c--></section>',
      '<p><section id=a></p></section><section id=b>',
      '<li><section id=a><li><section id=b>',
      '<section id=a><form><section id=b></form></section>x<form><section id=c>',
      '<button><section id=a><button><section id=b>',
      '<section id=a><h1><h2></section><nobr><nobr><section id=b>',
      '<section id=a><plaintext></section><section id=b>',
      '<section id=a><textarea></section><section id=b></textarea></section><section id=c>',
      '<section id=a><iframe></section><section id=b></iframe></section><section id=c>',
      '<section id=a><noembed></section><div></noembed></section>',
      '<section id=a><xmp></section><div></xmp>',
      '<section id=a><script></section><div></script>',
      '<section id=a><style></section><div></style>',
      '<section id=a><title></section><div></title></section><title><div></title>',
      '<section id=a><noscript></section><div></noscript>',
      '<head><noscript><link><style></style><meta></noscript><noscript><section id=a></noscript></head><section id=b>',
      '<head><noscript><noscript><section id=a>',
      '<noscript><section id=a></section></noscript><section id=b>',
      '<section id=a><caption><col><tbody><td><tr><th></section><td><section id=b>',
      '<table><caption><section id=a></caption><td><section id=b></table><section id=c>',
      '<section id=a><image><br></br></p></section></p></br><section id=b>',
      '<section id=a><marquee><b></marquee>x</section>y',
      '<section id=a><object><b></object>x</section>y<section id=b>',
      '<section id=a><applet><i></applet></section>y',
      '<!doctype html><section id=a><p><table></section>',
      '<section id=a><p><table></section>',
      '<math><section id=a></section></math><section id=b>',
      '<svg><title><section id=a></title></svg>',
      '<svg><desc><section id=a></section></desc><section id=b>',
      '<math><annotation-xml encoding="text/html"><section id=a></annotation-xml></math><section id=b>',
      '<section id=a><dd><dt><section id=b></dd></section></section><section id=c>',
      '<section id=a><ruby><rt><rp><section id=b>',
      '<section id=a><optgroup><option><hr><section id=b>',
      '<section id=a><input type=hidden><table><input type=hidden><input></table>',
      '<section id=a><table><form><tr><form></table><form>',
      '<section id=a><frameset>',
      '<section id=a><body class=x><html lang=en><head><section id=b>',
      '<section\u0000 id=a><section id=\u0000>',
      '<section id="a"/><section id="b"/>',
      '<section id=a><!-- </section> --><section id=b>',
      '<section id=a><![CDATA[</section>]]><section id=b>',
      '<?xml version="1.0"?><section id=a>',
      '<section id=a></section><search></search><section id=b>',
      '<section id=a><dialog><menu><details><summary></section><fieldset><figure>',
    ];
    for (const html of documents) agrees(html);
  });

  test('generated documents', () => {
    const pieces = [
      '<html>', '</html>', '<head>', '</head>', '<body>', '</body>', '<body class="x">', '<!doctype html>', '<!-- c -->',
      '<section id="a">', '<section id="b">', '<section id="A">', '<section>', '<section id="">', '</section>',
      '<div>', '</div>', '<p>', '</p>', '<span>', '</span>', '<b>', '</b>', '<i>', '</i>', '<a href="#">', '</a>', '<nobr>', '<font size="1">', '</font>',
      '<table>', '</table>', '<tr>', '<td>', '</td>', '<th>', '<caption>', '</caption>', '<tbody>', '<colgroup>', '<col>',
      '<select>', '</select>', '<option>', '<button>', '</button>', '<form>', '</form>', '<ul>', '<li>', '</li>', '</ul>', '<dd>', '<dt>', '<h1>', '</h1>', '<h2>',
      '<template>', '</template>', '<script>', '</script>', '<style>', '</style>', '<title>', '</title>', '<textarea>', '</textarea>',
      '<noscript>', '</noscript>', '<noframes>', '</noframes>', '<frameset>', '</frameset>', '<frame>',
      '<svg>', '</svg>', '<g>', '<foreignObject>', '</foreignObject>', '<desc>', '<math>', '</math>', '<mi>', '<annotation-xml encoding="text/html">',
      '<meta charset="utf-8">', '<link rel="stylesheet" href="a.css">', '<base href=".">', '<img src="a.png">', '<image>', '<br>', '</br>', '<hr>', '<input type="hidden">', '<input>',
      '<marquee>', '</marquee>', '<object>', '</object>', '<applet>', '<iframe>', '</iframe>', '<xmp>', '</xmp>', '<plaintext>',
      'text', ' ', '\n', '&amp;', '\u0000',
    ];
    // A small generator with a fixed seed, so that a failure can be repeated.
    let state = 0x2f6e2b1;
    const next = (bound: number): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % bound;
    };
    for (let round = 0; round < 6000; round += 1) {
      const length = 1 + next(28);
      let html = '';
      for (let i = 0; i < length; i += 1) html += pieces[next(pieces.length)];
      agrees(html);
    }
  });
});

// ---------------------------------------------------------------------------
// deckInfo
// ---------------------------------------------------------------------------

describe('deckInfo: slides', () => {
  test('each section child of body, in order, with its id or null', () => {
    const html = page('<section id="one"></section><script></script><section></section><section id=""></section><div><section id="in-div"></section></div><section id="One"></section>');
    assert.deepEqual(deckInfo(html), { slides: [{ id: 'one' }, { id: null }, { id: null }, { id: 'One' }], width: 1280, height: 720 });
  });

  test('a document that is not a deck has no slides', () => {
    assert.deepEqual(deckInfo(''), { slides: [], width: 1280, height: 720 });
    assert.deepEqual(deckInfo('<p>A page.</p>'), { slides: [], width: 1280, height: 720 });
  });

  test('with scripts on, the content of noscript is text', () => {
    assert.deepEqual(ids('<section id="a"><noscript></section><section id="b"></noscript></section>'), ['a']);
  });
});

describe('deckInfo: slide size', () => {
  const size = (content: string | null, extra = ''): [number, number] => {
    const meta = content === null ? '' : `<meta name="portable-artifact-slide-size" content="${content}">`;
    const info = deckInfo(page('<section id="a"></section>', meta + extra));
    return [info.width, info.height];
  };

  test('the default is 1280 by 720', () => {
    assert.deepEqual(size(null), [1280, 720]);
  });

  test('a size from the meta element', () => {
    assert.deepEqual(size('1920x1080'), [1920, 1080]);
    assert.deepEqual(size('1024x768'), [1024, 768]);
    assert.deepEqual(size('1080x1920'), [1080, 1920]);
    assert.deepEqual(size('7680x4320'), [7680, 4320]);
  });

  test('the bounds are 64 and 8192 on each side', () => {
    assert.deepEqual(size('64x64'), [64, 64]);
    assert.deepEqual(size('8192x8192'), [8192, 8192]);
    assert.deepEqual(size('63x720'), [1280, 720]);
    assert.deepEqual(size('1280x63'), [1280, 720]);
    assert.deepEqual(size('8193x720'), [1280, 720]);
    assert.deepEqual(size('1280x8193'), [1280, 720]);
    assert.deepEqual(size('1x1'), [1280, 720]);
    assert.deepEqual(size('100000x100000'), [1280, 720]);
    assert.deepEqual(size('99999999999999999999999x720'), [1280, 720]);
  });

  test('zero and negative sizes fall back to the default', () => {
    for (const content of ['0x0', '0x720', '1280x0', '-1280x720', '1280x-720', '-1280x-720']) {
      assert.deepEqual(size(content), [1280, 720], content);
    }
  });

  test('a malformed size falls back to the default', () => {
    const malformed = ['', 'x', '1280', '1280x', 'x720', '1280X720', '1280×720', '1280*720', '1280,720', '1280 x 720', ' 1280x720', '1280x720 ', '1280x720px', '1280pxx720px', '1280.5x720', '1280x720.0', '1e3x720', '0x500x720', '01280x720', '1280x0720', '+1280x720', '1280x720x1', 'widthxheight', '１２８０x７２０', '16:9', 'NaNxNaN', 'Infinityx720'];
    for (const content of malformed) assert.deepEqual(size(content), [1280, 720], JSON.stringify(content));
    assert.deepEqual(deckInfo(page('<section id="a"></section>', '<meta name="portable-artifact-slide-size">')).width, 1280);
  });

  test('the first meta element with the name decides', () => {
    assert.deepEqual(size('800x600', '<meta name="portable-artifact-slide-size" content="1920x1080">'), [800, 600]);
    assert.deepEqual(size('bad', '<meta name="portable-artifact-slide-size" content="1920x1080">'), [1280, 720]);
  });

  test('the name is compared without regard to case; other names are not the size', () => {
    const head = (meta: string): [number, number] => {
      const info = deckInfo(page('<section id="a"></section>', meta));
      return [info.width, info.height];
    };
    assert.deepEqual(head('<META NAME="Portable-Artifact-Slide-Size" CONTENT="800x600">'), [800, 600]);
    assert.deepEqual(head('<meta name="slide-size" content="800x600">'), [1280, 720]);
    assert.deepEqual(head('<meta name="portable-artifact-slide-size " content="800x600">'), [1280, 720]);
    assert.deepEqual(head('<meta property="portable-artifact-slide-size" content="800x600">'), [1280, 720]);
    assert.deepEqual(head('<meta name="viewport" content="width=800"><meta charset="utf-8"><meta name="portable-artifact-slide-size" content="800x600">'), [800, 600]);
  });

  test('the meta element counts where the parser puts it in head', () => {
    const meta = '<meta name="portable-artifact-slide-size" content="800x600">';
    const of = (html: string): number => deckInfo(html).width;
    assert.equal(of(`${meta}<section id="a"></section>`), 800);
    assert.equal(of(`<html><head></head>${meta}<body><section id="a"></section>`), 800);
    // In a section, in a template, in a comment or after the body started it is not in head.
    assert.equal(of(`<section id="a">${meta}</section>`), 1280);
    assert.equal(of(`<head><template>${meta}</template></head><section id="a"></section>`), 1280);
    assert.equal(of(`<head><!-- ${meta} --></head><section id="a"></section>`), 1280);
    assert.equal(of(`<head><title>${meta}</title></head><section id="a"></section>`), 1280);
    assert.equal(of(`<body><section id="a"></section>${meta}`), 1280);
  });
});

// ---------------------------------------------------------------------------
// outsideReferences
// ---------------------------------------------------------------------------

describe('outsideReferences: which addresses count', () => {
  const src = (address: string): string[] => outsideReferences(`<img src="${address}">`);

  test('an address with a network scheme and a host', () => {
    for (const address of ['http://a.example/x.png', 'https://a.example/x.png', 'HTTPS://A.EXAMPLE/X.PNG', 'https://a.example', 'https://user@a.example:8443/x?y=1#z', 'http://127.0.0.1:8080/x', 'http://[::1]/x', 'ws://a.example/s', 'wss://a.example/s']) {
      assert.deepEqual(src(address), [address]);
    }
  });

  test('a protocol-relative address', () => {
    assert.deepEqual(src('//cdn.example/x.png'), ['//cdn.example/x.png']);
    assert.deepEqual(src('//cdn.example'), ['//cdn.example']);
  });

  test('the forms a browser also takes as an address with a host', () => {
    assert.deepEqual(src('  https://a.example/x.png \n'), ['https://a.example/x.png']);
    assert.deepEqual(src('ht\ttp\ns://a.example/x.png'), ['https://a.example/x.png']);
    assert.deepEqual(src('https:\\\\a.example\\x.png'), ['https:\\\\a.example\\x.png']);
    assert.deepEqual(src('\\\\a.example\\x.png'), ['\\\\a.example\\x.png']);
    assert.deepEqual(src('/\\a.example/x.png'), ['/\\a.example/x.png']);
    assert.deepEqual(src('https:a.example/x.png'), ['https:a.example/x.png']);
    assert.deepEqual(src('https:/a.example/x.png'), ['https:/a.example/x.png']);
    assert.deepEqual(src('///a.example/x.png'), ['///a.example/x.png']);
    assert.deepEqual(src('&#104;ttps://a.example/x.png'), ['https://a.example/x.png']);
  });

  test('addresses that do not count', () => {
    const inside = [
      'x.png', './x.png', '../x.png', '/x.png', 'img/x.png', 'http/x.png', 'https/x.png', 'httpsx://a.example/', 'x.png?u=https://a.example/', '?q=//a.example', '#top', '#https://a.example/', '',
      ' ', 'data:image/png;base64,AAAA', 'data:text/html,https://a.example/', 'blob:https://a.example/1234', 'about:blank', 'javascript:void(0)', 'mailto:a@a.example', 'file:///etc/passwd', 'ftp://a.example/x',
      'https:', 'https://', 'https:///', 'https://?x', '//', '/ /a.example', 'whttps://a.example/', 'x//a.example',
    ];
    for (const address of inside) assert.deepEqual(src(address), [], JSON.stringify(address));
  });

  test('each address one time, in the order of the document', () => {
    const html = '<img src="https://b.example/2.png"><img src="https://a.example/1.png"><script src="https://b.example/2.png"></script><img src="x.png"><img src="https://a.example/1.png"><img src="https://c.example/3.png">';
    assert.deepEqual(outsideReferences(html), ['https://b.example/2.png', 'https://a.example/1.png', 'https://c.example/3.png']);
  });

  test('a page that uses only its own files has none', () => {
    assert.deepEqual(outsideReferences('<!doctype html><link rel="stylesheet" href="css/a.css"><script src="lib/app.js"></script><img src="img/a.png" srcset="img/a.png 1x, img/a@2x.png 2x"><style>@import "b.css"; body { background: url(img/bg.png) } @font-face { src: url("f.woff2") }</style><a href="https://a.example/">a link is not a resource</a>'), []);
    assert.deepEqual(outsideReferences(''), []);
    assert.deepEqual(outsideReferences(DECK), []);
  });
});

describe('outsideReferences: elements and attributes', () => {
  const A = 'https://a.example';
  const one = (html: string, expected: string[]): void => assert.deepEqual(outsideReferences(html), expected, html);

  test('script', () => {
    one(`<script src="${A}/app.js"></script>`, [`${A}/app.js`]);
    one(`<script type="module" src="${A}/app.mjs"></script>`, [`${A}/app.mjs`]);
    one(`<SCRIPT SRC="//cdn.example/lib.js"></SCRIPT>`, ['//cdn.example/lib.js']);
    one(`<body><section id="a"></section></body></html><script src="${A}/late.js"></script>`, [`${A}/late.js`]);
  });

  test('link: the rel values that load', () => {
    for (const rel of ['stylesheet', 'STYLESHEET', 'alternate stylesheet', 'icon', 'shortcut icon', 'apple-touch-icon', 'mask-icon', 'preload', 'modulepreload', 'prefetch', 'preconnect', 'dns-prefetch', 'prerender', 'manifest', ' stylesheet\n']) {
      one(`<link rel="${rel}" href="${A}/r">`, [`${A}/r`]);
    }
    one(`<link rel="preload" as="image" href="a.png" imagesrcset="${A}/a.png 1x, ${A}/b.png 2x">`, [`${A}/a.png`, `${A}/b.png`]);
  });

  test('link: the rel values that only point', () => {
    for (const rel of ['canonical', 'alternate', 'author', 'license', 'next', 'prev', 'help', 'me', '', 'stylesheets']) {
      one(`<link rel="${rel}" href="${A}/r">`, []);
    }
    one(`<link href="${A}/r">`, []);
  });

  test('img and picture', () => {
    one(`<img src="${A}/a.png">`, [`${A}/a.png`]);
    one(`<img alt="" src="a.png" srcset="${A}/b.png 2x">`, [`${A}/b.png`]);
    one(`<picture><source srcset="${A}/a.avif" type="image/avif"><source src="${A}/s.png"><img src="a.png"></picture>`, [`${A}/a.avif`, `${A}/s.png`]);
    // The parser turns the old <image> tag into img.
    one(`<image src="${A}/old.png">`, [`${A}/old.png`]);
    one(`<input type="IMAGE" src="${A}/button.png"><input type="text" src="${A}/no.png"><input src="${A}/no.png">`, [`${A}/button.png`]);
  });

  test('video, audio, track and source', () => {
    one(`<video src="${A}/v.mp4" poster="${A}/p.jpg"><source src="${A}/v.webm"><track src="${A}/t.vtt"></video>`, [`${A}/v.mp4`, `${A}/p.jpg`, `${A}/v.webm`, `${A}/t.vtt`]);
    one(`<audio src="${A}/a.mp3"></audio><audio><source src="//cdn.example/a.ogg"></audio>`, [`${A}/a.mp3`, '//cdn.example/a.ogg']);
  });

  test('iframe, embed, object and frame', () => {
    one(`<iframe src="${A}/f.html"></iframe>`, [`${A}/f.html`]);
    one(`<embed src="${A}/e.swf"><object data="${A}/o.pdf"></object>`, [`${A}/e.swf`, `${A}/o.pdf`]);
    one(`<frameset><frame src="${A}/frame.html"></frameset>`, [`${A}/frame.html`]);
    // The text in an iframe element is not markup.
    one(`<iframe><img src="${A}/no.png"></iframe>`, []);
  });

  test('base', () => {
    one(`<base href="${A}/dir/"><img src="a.png">`, [`${A}/dir/`]);
    one('<base href="/dir/"><base target="_blank">', []);
  });

  test('the background attribute', () => {
    one(`<body background="${A}/bg.png"><table background="${A}/t.png"><tr><td background="${A}/c.png"><th background="${A}/h.png"></table>`, [`${A}/bg.png`, `${A}/t.png`, `${A}/c.png`, `${A}/h.png`]);
    // Attributes of a second body tag are added to the first by the parser.
    one(`<body><p>x</p><body background="${A}/second.png" style="background: url(${A}/style.png)">`, [`${A}/second.png`, `${A}/style.png`]);
    one(`<body background="a.png"><body background="${A}/ignored.png">`, []);
  });

  test('inline SVG: image, use, feImage and script, with href or xlink:href', () => {
    one(`<svg><image href="${A}/i.png"/><image xlink:href="${A}/x.png"/><use href="${A}/sprite.svg#icon"/><use xlink:href="//cdn.example/s.svg#i"/><filter><feImage href="${A}/fe.png"/></filter><script href="${A}/s.js"></script></svg>`, [
      `${A}/i.png`,
      `${A}/x.png`,
      `${A}/sprite.svg#icon`,
      '//cdn.example/s.svg#i',
      `${A}/fe.png`,
      `${A}/s.js`,
    ]);
    one('<svg><use href="#icon"/><image href="img/a.png"/><image href="data:image/png;base64,AAAA"/></svg>', []);
    // A link in SVG that a person follows is not a resource.
    one(`<svg><a href="${A}/"><text>x</text></a></svg>`, []);
    one(`<svg><rect fill="url(${A}/paint.svg#g)" filter="url(#local)" mask='url("${A}/mask.svg#m")'/></svg>`, [`${A}/paint.svg#g`, `${A}/mask.svg#m`]);
    one(`<svg><style>rect { fill: url(${A}/in-svg-style.svg#g) }</style></svg>`, [`${A}/in-svg-style.svg#g`]);
  });

  test('meta refresh', () => {
    one(`<meta http-equiv="refresh" content="0; url=${A}/next">`, [`${A}/next`]);
    one(`<meta http-equiv="Refresh" content="5;URL='${A}/next'">`, [`${A}/next`]);
    one(`<meta http-equiv="refresh" content="0,${A}/next">`, [`${A}/next`]);
    one(`<meta http-equiv="refresh" content=" 2.5 ; url = &quot;${A}/next&quot; ">`, [`${A}/next`]);
    one(`<meta http-equiv="refresh" content="0 ${A}/next">`, [`${A}/next`]);
    one('<meta http-equiv="refresh" content="30">', []);
    one('<meta http-equiv="refresh" content="0; url=next.html">', []);
    one(`<meta http-equiv="refresh" content="url=${A}/next">`, []);
    one(`<meta name="refresh" content="0; url=${A}/next">`, []);
    one(`<meta property="og:image" content="${A}/og.png"><meta http-equiv="content-security-policy" content="img-src ${A}">`, []);
  });

  test('links that a person follows are not resources', () => {
    one(`<a href="${A}/">a</a><area href="${A}/"><form action="${A}/post"><button formaction="${A}/b"></button></form><blockquote cite="${A}/q"></blockquote><a ping="${A}/p" href="x.html">x</a>`, []);
  });

  test('markup that the parser reads as text loads nothing', () => {
    one(`<!-- <img src="${A}/a.png"> -->`, []);
    one(`<textarea><img src="${A}/a.png"></textarea><title><img src="${A}/b.png"></title><xmp><img src="${A}/c.png"></xmp>`, []);
    one(`<script>const html = '<img src="${A}/a.png">';</script>`, []);
    one(`<noscript><img src="${A}/pixel.gif"></noscript>`, []);
    one(`<p title='<img src="${A}/a.png">'>x</p>`, []);
  });

  test('the content of a template counts', () => {
    one(`<template><img src="${A}/in-template.png"><style>p { background: url(${A}/t.css.png) }</style></template>`, [`${A}/in-template.png`, `${A}/t.css.png`]);
  });
});

describe('outsideReferences: srcset', () => {
  const srcset = (value: string): string[] => outsideReferences(`<img srcset="${value}">`);
  const A = 'https://a.example';

  test('candidates with width and density descriptors', () => {
    assert.deepEqual(srcset(`${A}/1.png 1x, ${A}/2.png 2x`), [`${A}/1.png`, `${A}/2.png`]);
    assert.deepEqual(srcset(`a.png 480w, ${A}/b.png 800w, //cdn.example/c.png 1200w`), [`${A}/b.png`, '//cdn.example/c.png']);
    assert.deepEqual(srcset(`${A}/only.png`), [`${A}/only.png`]);
  });

  test('commas and spaces as a browser splits them', () => {
    assert.deepEqual(srcset(`${A}/1.png,${A}/2.png`), [`${A}/1.png,${A}/2.png`]);
    assert.deepEqual(srcset(`${A}/1.png, ${A}/2.png`), [`${A}/1.png`, `${A}/2.png`]);
    assert.deepEqual(srcset(`  ,, ${A}/1.png 1x ,\n\t${A}/2.png 2x,,`), [`${A}/1.png`, `${A}/2.png`]);
    assert.deepEqual(srcset(`${A}/a,b.png 1x, ${A}/c.png,`), [`${A}/a,b.png`, `${A}/c.png`]);
  });

  test('a data: address with commas does not hide the next candidate', () => {
    assert.deepEqual(srcset(`data:image/png;base64,AAAA 1x, ${A}/2.png 2x`), [`${A}/2.png`]);
    assert.deepEqual(srcset(`data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/> 1x`), []);
  });

  test('descriptors with parentheses, and descriptors that look like addresses', () => {
    assert.deepEqual(srcset(`a.png calc(1, 2) 1x, ${A}/b.png 2x`), [`${A}/b.png`]);
    assert.deepEqual(srcset(`a.png ${A}/not-an-address.png, b.png 2x`), []);
  });

  test('source in picture, video and audio', () => {
    assert.deepEqual(outsideReferences(`<picture><source media="(min-width: 800px)" srcset="${A}/wide.png 1x, ${A}/wide2.png 2x"><img src="narrow.png"></picture>`), [`${A}/wide.png`, `${A}/wide2.png`]);
  });
});

describe('outsideReferences: CSS', () => {
  const A = 'https://a.example';
  const css = (source: string): string[] => outsideReferences(`<style>${source}</style>`);

  test('url() with and without quotes', () => {
    assert.deepEqual(css(`body { background: url(${A}/a.png) }`), [`${A}/a.png`]);
    assert.deepEqual(css(`body { background: url("${A}/a.png") }`), [`${A}/a.png`]);
    assert.deepEqual(css(`body { background: url('${A}/a.png') }`), [`${A}/a.png`]);
    assert.deepEqual(css(`body { background: URL(  ${A}/a.png  ) }`), [`${A}/a.png`]);
    assert.deepEqual(css(`body { background: url( "//cdn.example/a.png" ) }`), ['//cdn.example/a.png']);
    assert.deepEqual(css(`a { background: url(a.png), url(${A}/b.png), url(data:image/png;base64,AAAA) }`), [`${A}/b.png`]);
  });

  test('@import', () => {
    assert.deepEqual(css(`@import "${A}/a.css";`), [`${A}/a.css`]);
    assert.deepEqual(css(`@import '${A}/a.css' screen;`), [`${A}/a.css`]);
    assert.deepEqual(css(`@import url(${A}/a.css);`), [`${A}/a.css`]);
    assert.deepEqual(css(`@import url("${A}/a.css") layer(base) supports(display: grid);`), [`${A}/a.css`]);
    assert.deepEqual(css(`@IMPORT/* c */"${A}/a.css";`), [`${A}/a.css`]);
    assert.deepEqual(css('@import "local.css"; @import url(other.css);'), []);
    assert.deepEqual(css(`@importx "${A}/a.css"; @media print { }`), []);
  });

  test('fonts, cursors, masks and image-set', () => {
    assert.deepEqual(css(`@font-face { font-family: F; src: url(${A}/f.woff2) format("woff2"), url('${A}/f.woff') format("woff"); }`), [`${A}/f.woff2`, `${A}/f.woff`]);
    assert.deepEqual(css(`a { cursor: url(${A}/c.cur), auto; mask-image: url(${A}/m.svg); list-style: url(${A}/l.png) }`), [`${A}/c.cur`, `${A}/m.svg`, `${A}/l.png`]);
    assert.deepEqual(css(`a { background-image: image-set("${A}/1.png" 1x, url(${A}/2.png) 2x, "local.png" 3x) }`), [`${A}/1.png`, `${A}/2.png`]);
    assert.deepEqual(css(`a { background-image: -webkit-image-set('${A}/1.png' 1x) ; content: "${A}/not-loaded" }`), [`${A}/1.png`]);
  });

  test('strings that are not addresses, and comments', () => {
    assert.deepEqual(css(`a::after { content: "${A}/text" } a[href^="https://"] { color: red } a[href="${A}/x"] { }`), []);
    assert.deepEqual(css(`/* url(${A}/in-comment.png) */ a { color: red } /* @import "${A}/c.css" */`), []);
    assert.deepEqual(css(`a { content: "url(${A}/in-string.png)"; background: url(${A}/real.png) }`), [`${A}/real.png`]);
    assert.deepEqual(css(`a { content: 'it\\'s url(${A}/in-string.png)' }`), []);
    assert.deepEqual(css(`a { background: myurl(${A}/a.png) } b { width: 12url(${A}/b.png) }`), []);
  });

  test('the name in @namespace is not an address; what follows is still read', () => {
    assert.deepEqual(css('@namespace "http://www.w3.org/1999/xhtml"; @namespace svg url(http://www.w3.org/2000/svg);'), []);
    assert.deepEqual(css(`@NAMESPACE svg url("http://www.w3.org/2000/svg");a { background: url(${A}/a.png) }`), [`${A}/a.png`]);
    assert.deepEqual(css(`@namespace svg { } a { background: url(${A}/a.png) }`), [`${A}/a.png`]);
    assert.deepEqual(css(`@namespaces url(${A}/a.png)`), [`${A}/a.png`]);
  });

  test('escapes are decoded as a browser decodes them', () => {
    assert.deepEqual(css('a { background: url(https\\3a //a.example/a.png) }'), ['https://a.example/a.png']);
    assert.deepEqual(css('a { background: url("\\68ttps://a.example/a.png") }'), ['https://a.example/a.png']);
    assert.deepEqual(css('a { background: url(\\/\\/a.example/a.png) }'), ['//a.example/a.png']);
    assert.deepEqual(css('@import "https://a.example/a\\\n.css";'), ['https://a.example/a.css']);
  });

  test('a url() that a browser rejects loads nothing, and what follows is still read', () => {
    assert.deepEqual(css(`a { background: url(${A}/a b.png); color: red } b { background: url(${A}/ok.png) }`), [`${A}/ok.png`]);
    assert.deepEqual(css(`a { background: url(${A}/a"b.png) } b { background: url(${A}/ok.png) }`), [`${A}/ok.png`]);
  });

  test('CSS that stops in the middle', () => {
    assert.deepEqual(css(`a { background: url(${A}/a.png`), [`${A}/a.png`]);
    assert.deepEqual(css(`a { background: url("${A}/a.png`), [`${A}/a.png`]);
    assert.deepEqual(css('a { background: url('), []);
    assert.deepEqual(css('@import'), []);
    assert.deepEqual(css('/* never closed'), []);
    assert.deepEqual(css('a { content: "\\'), []);
  });

  test('the style attribute', () => {
    assert.deepEqual(outsideReferences(`<div style="background-image: url(${A}/a.png)"></div>`), [`${A}/a.png`]);
    assert.deepEqual(outsideReferences(`<p style='background: url("${A}/a.png")'><span style="color: red; background: url(b.png)"></span></p>`), [`${A}/a.png`]);
    assert.deepEqual(outsideReferences(`<svg><rect style="fill: url(${A}/g.svg#a)"/></svg><math style="background: url(${A}/m.png)"></math>`), [`${A}/g.svg#a`, `${A}/m.png`]);
    assert.deepEqual(outsideReferences(`<p style="background: url(&#104;ttps://a.example/entity.png)">`), ['https://a.example/entity.png']);
  });

  test('style elements in head, in body and after an element keep the order of the document', () => {
    const html = `<head><style>@import "${A}/1.css";</style><link rel="stylesheet" href="${A}/2.css"></head><body><img src="${A}/3.png"><style>p { background: url(${A}/4.png) }</style><img src="${A}/5.png" style="background: url(${A}/6.png)">`;
    assert.deepEqual(outsideReferences(html), [`${A}/1.css`, `${A}/2.css`, `${A}/3.png`, `${A}/4.png`, `${A}/5.png`, `${A}/6.png`]);
  });

  test('a style element with a media or type attribute is still read', () => {
    assert.deepEqual(outsideReferences(`<style media="print">@import "${A}/print.css";</style>`), [`${A}/print.css`]);
  });
});

describe('outsideReferences: scripts in the document', () => {
  const A = 'https://esm.example';

  test('module addresses after import and from', () => {
    const html = `<script type="module">
import React from "${A}/react";
import { a,
  b } from '${A}/lib.js';
import * as d3 from "${A}/d3";
import "${A}/side-effect.js";
export { x } from "${A}/re-export.js";
const lazy = await import('${A}/lazy.js');
const other = await import( \`${A}/tick.js\` );
import local from "./local.js";
</script>`;
    assert.deepEqual(outsideReferences(html), [`${A}/react`, `${A}/lib.js`, `${A}/d3`, `${A}/side-effect.js`, `${A}/re-export.js`, `${A}/lazy.js`, `${A}/tick.js`]);
  });

  test('an import map', () => {
    const html = `<script type="importmap">{ "imports": { "react": "${A}/react@18", "local": "./lib/local.js", "lib/": "//cdn.example/lib/" }, "scopes": { "/app/": { "dep": "${A}/dep@2" } } }</script>`;
    assert.deepEqual(outsideReferences(html), [`${A}/react@18`, '//cdn.example/lib/', `${A}/dep@2`]);
    assert.deepEqual(outsideReferences('<script type="importmap">{ not json</script>'), []);
    assert.deepEqual(outsideReferences('<script type="importmap">["https://esm.example/x"]</script><script type="importmap">{"imports":["https://esm.example/x"],"scopes":7}</script>'), []);
  });

  test('other strings in a script are not found, and data blocks are not read', () => {
    assert.deepEqual(outsideReferences(`<script>const api = "${A}/api"; fetch(api); const from = 1;</script>`), []);
    assert.deepEqual(outsideReferences(`<script type="application/json">{"note": "import x from '${A}/x'"}</script>`), []);
    assert.deepEqual(outsideReferences(`<script src="app.js">import x from "${A}/ignored-because-of-src";</script>`), []);
  });

  test('source that the page compiles in the browser', () => {
    assert.deepEqual(outsideReferences(`<script type="text/babel" data-type="module">import React from "${A}/react";</script>`), [`${A}/react`]);
  });

  test('a script in inline SVG', () => {
    assert.deepEqual(outsideReferences(`<svg><script>import("${A}/in-svg.js")</script></svg>`), [`${A}/in-svg.js`]);
  });
});

describe('outsideReferences: limits', () => {
  test('megabytes of data: addresses are cheap', () => {
    const start = performance.now();
    const data = `data:image/png;base64,${'A'.repeat(1_000_000)}`;
    const html = `<img src="${data}"><img srcset="${data} 1x, https://a.example/after.png 2x"><div style="background: url(${data})"></div><img src="https://a.example/last.png">`;
    assert.deepEqual(outsideReferences(html), ['https://a.example/after.png', 'https://a.example/last.png']);
    assert.ok(performance.now() - start < 5000);
  });

  test('a maximum of 100 addresses', () => {
    const html = Array.from({ length: 5000 }, (_, i) => `<img src="https://a.example/${i}.png">`).join('');
    const found = outsideReferences(html);
    assert.equal(found.length, 100);
    assert.equal(found[0], 'https://a.example/0.png');
    assert.equal(found[99], 'https://a.example/99.png');
    const inCss = outsideReferences(`<style>${Array.from({ length: 5000 }, (_, i) => `.c${i} { background: url(https://a.example/${i}.png) }`).join('\n')}</style><img src="https://a.example/after.png">`);
    assert.equal(inCss.length, 100);
    assert.equal(inCss[99], 'https://a.example/99.png');
  });

  test('a long address is cut', () => {
    const found = outsideReferences(`<img src="https://a.example/${'x'.repeat(100_000)}">`);
    assert.equal(found.length, 1);
    assert.equal(found[0]?.length, 2000);
  });

  test('only the first part of a huge document is read', () => {
    const start = performance.now();
    const filler = '<p>filler text for a long page</p>\n'.repeat(150_000);
    assert.ok(filler.length > 4 * 1024 * 1024);
    const html = `<img src="https://a.example/early.png">${filler}<img src="https://a.example/late.png">`;
    assert.deepEqual(outsideReferences(html), ['https://a.example/early.png']);
    assert.ok(performance.now() - start < 5000);
  });

  test('deep nesting and clone bombs give what was found before the limit', () => {
    const start = performance.now();
    assert.deepEqual(outsideReferences(`<img src="https://a.example/first.png">${'<div>'.repeat(200_000)}<img src="https://a.example/deep.png">`), ['https://a.example/first.png']);
    const bomb = `<img src="https://a.example/first.png"><p>${Array.from({ length: 400 }, (_, i) => `<b a${i}>`).join('')}${'<p>x'.repeat(200_000)}`;
    assert.deepEqual(outsideReferences(bomb), ['https://a.example/first.png']);
    assert.ok(performance.now() - start < 5000);
  });

  test('text that is built to make a pattern slow', () => {
    const start = performance.now();
    const spaces = ' '.repeat(300_000);
    assert.deepEqual(outsideReferences(`<script>${`import${spaces}`.repeat(3)}${'from "'.repeat(100_000)}${'import('.repeat(100_000)}</script>`), []);
    assert.deepEqual(outsideReferences(`<style>${'url('.repeat(200_000)}${'@import '.repeat(100_000)}${'image-set('.repeat(100_000)}${'"\\'.repeat(100_000)}</style>`), []);
    assert.deepEqual(outsideReferences(`<img srcset="${', '.repeat(300_000)}${'a ( '.repeat(100_000)}">`), []);
    assert.deepEqual(outsideReferences(`<meta http-equiv="refresh" content="${'1'.repeat(500_000)}${' '.repeat(500_000)}">`), []);
    assert.deepEqual(outsideReferences(`<script type="importmap">${'['.repeat(500_000)}</script>`), []);
    assert.ok(performance.now() - start < 10_000);
  });
});

describe('missingReferences', () => {
  const missing = (html: string, entry = 'index.html', ...paths: string[]) => missingReferences(html, entry, path => [entry, ...paths].includes(path));

  test('gives each relative path that names no file, one time, as the path of the file', () => {
    assert.deepEqual(missing('<img src="a.png"><img src="./a.png?v=2"><link rel="stylesheet" href="css/a.css"><a href="b.html#x">b</a>'), ['a.png', 'css/a.css', 'b.html']);
    assert.deepEqual(missing('<img src="../img/a.png"><img src="b.png">', 'pages/index.html', 'img/a.png'), ['pages/b.png']);
    assert.deepEqual(missing('<img src="my%20file.png">', 'index.html', 'my file.png'), []);
    assert.deepEqual(missing('<img src="../a.png">'), ['../a.png']);
  });

  test('leaves out what is no file of the artifact, or what nobody can know', () => {
    assert.deepEqual(missing('<a href="#top"></a><a href="?x"></a><a href="/x"></a><a href="mailto:a@b.example"></a><img src="data:,x"><img src="https://a.example/x.png"><a href="folder/"></a><img src="{{name}}.png">'), []);
    assert.deepEqual(missing('<base href="https://a.example/"><img src="a.png">'), []);
    assert.deepEqual(missing(undefined as unknown as string), []);
  });
});
