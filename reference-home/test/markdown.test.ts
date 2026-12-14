// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The Markdown renderer against hostile sources. The table gives the exact
// output for each source. After the table, each output (and the output for
// many sources put together from hostile pieces) is read by an HTML parser,
// and the test looks at each element and each attribute of the tree, with its
// own lists and not those of the renderer.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { defaultTreeAdapter, html as htmlNames, parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { MAX_MARKDOWN_CHARS, markdownHtmlProblem, renderMarkdown } from '../src/view/markdown.ts';
import type { MarkdownOptions } from '../src/view/markdown.ts';

/** The files of the artifact in these tests. A path is found only as it is written here: the caller resolves `.` and `..`. */
const FILES = new Set(['pic.png', 'img/a b.png', 'logo.svg', 'other.md', 'docs/guide.md']);
const FILE_BASE = 'https://files.test/v1/';
const VIEW_BASE = 'https://files.test/view/';

const options: MarkdownOptions = {
  fileUrl: path => (FILES.has(path) ? FILE_BASE + encodeURI(path) : null),
  viewUrl: path => (FILES.has(path) ? VIEW_BASE + encodeURI(path) : null),
};

interface Case {
  name: string;
  markdown: string;
  /** The exact output. */
  html: string;
  hasMermaid?: boolean;
}

const CASES: Case[] = [
  // scripts and other elements that are not on the list
  {
    name: 'scripts and other elements that are not on the list: a script element as a block',
    markdown: '<script>alert(1)</script>',
    html: '<p class="raw-html">&lt;script&gt;alert(1)&lt;/script&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a script element in a paragraph',
    markdown: 'a <script>alert(1)</script> b',
    html: '<p>a &lt;script&gt;alert(1)&lt;/script&gt; b</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: upper case, with a remote source',
    markdown: '<SCRIPT SRC=//evil.example/x.js></SCRIPT>',
    html: '<p class="raw-html">&lt;SCRIPT SRC=//evil.example/x.js&gt;&lt;/SCRIPT&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a script tag inside a broken tag',
    markdown: '<scr<script>ipt>alert(1)</scr</script>ipt>',
    html: '<p>&lt;scr&lt;script&gt;ipt&gt;alert(1)&lt;/scr&lt;/script&gt;ipt&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a line break inside the tags',
    markdown: '<script\n>alert(1)</script\n>',
    html: '<p class="raw-html">&lt;script\n&gt;alert(1)&lt;/script\n&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a style element in a paragraph',
    markdown: 'x <style>*{display:none}</style> y',
    html: '<p>x &lt;style&gt;*{display:none}&lt;/style&gt; y</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a style element as a block',
    markdown: '<style>\nbody{background:url(https://evil.example/)}\n</style>',
    html: '<p class="raw-html">&lt;style&gt;\nbody{background:url(https://evil.example/)}\n&lt;/style&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: an iframe',
    markdown: '<iframe src="https://evil.example/"></iframe>',
    html: '<p class="raw-html">&lt;iframe src=&quot;https://evil.example/&quot;&gt;&lt;/iframe&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: an iframe with srcdoc',
    markdown: 'x <iframe srcdoc="<script>alert(1)</script>"></iframe>',
    html: '<p>x &lt;iframe srcdoc=&quot;&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;/iframe&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: object and embed',
    markdown: '<object data="x.swf"></object><embed src="x.swf">',
    html: '<p>&lt;object data=&quot;x.swf&quot;&gt;&lt;/object&gt;&lt;embed src=&quot;x.swf&quot;&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: svg with an event handler',
    markdown: '<svg onload=alert(1)><circle r=1 /></svg>',
    html: '<p>&lt;svg onload=alert(1)&gt;&lt;circle r=1 /&gt;&lt;/svg&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: svg with a script',
    markdown: 'x <svg><script>alert(1)</script></svg>',
    html: '<p>x &lt;svg&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;/svg&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: raw MathML with an image inside',
    markdown: '<math><mtext><img src=nope.png onerror=alert(1)></mtext></math>',
    html: '<p>&lt;math&gt;&lt;mtext&gt;<span class="image-link"><span class="address">(nope.png)</span></span>&lt;/mtext&gt;&lt;/math&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a form',
    markdown: '<form action="https://evil.example/"><input name=q><button>go</button></form>',
    html: '<p class="raw-html">&lt;form action=&quot;https://evil.example/&quot;&gt;&lt;input name=q&gt;&lt;button&gt;go&lt;/button&gt;&lt;/form&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: base, link and meta',
    markdown: 'x <base href="https://evil.example/"> <link rel=stylesheet href=//evil.example/x.css> <meta http-equiv=refresh content="0;url=//evil.example">',
    html: '<p>x &lt;base href=&quot;https://evil.example/&quot;&gt; &lt;link rel=stylesheet href=//evil.example/x.css&gt; &lt;meta http-equiv=refresh content=&quot;0;url=//evil.example&quot;&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: textarea, then a script',
    markdown: '<textarea></textarea><script>alert(1)</script>',
    html: '<p class="raw-html">&lt;textarea&gt;&lt;/textarea&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: title, then an image with a handler',
    markdown: '<title></title><img src=pic.png onerror=alert(1)>',
    html: '&lt;title&gt;&lt;/title&gt;<img src="https://files.test/v1/pic.png" alt="" loading="lazy">',
  },
  {
    name: 'scripts and other elements that are not on the list: noscript with a tag inside an attribute',
    markdown: '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
    html: '<p>&lt;noscript&gt;&lt;p title=&quot;&lt;/noscript&gt;&lt;img src=x onerror=alert(1)&gt;&quot;&gt;&lt;/noscript&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: plaintext',
    markdown: '<plaintext>',
    html: '<p class="raw-html">&lt;plaintext&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: template',
    markdown: '<template><script>alert(1)</script></template>',
    html: '<p>&lt;template&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;/template&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a div that covers the page',
    markdown: '<div onclick="alert(1)" style="position:fixed;inset:0">cover</div>',
    html: '<p class="raw-html">&lt;div onclick=&quot;alert(1)&quot; style=&quot;position:fixed;inset:0&quot;&gt;cover&lt;/div&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: raw anchors',
    markdown: 'x <a href="javascript:alert(1)">click</a> <a href=https://evil.example>e</a>',
    html: '<p>x &lt;a href=&quot;javascript:alert(1)&quot;&gt;click&lt;/a&gt; &lt;a href=https://evil.example&gt;e&lt;/a&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: common elements that are not on the list',
    markdown: 'x <b>b</b> <i>i</i> <em>e</em> <strong>s</strong> <span class=x>s</span> <font color=red>f</font>',
    html: '<p>x &lt;b&gt;b&lt;/b&gt; &lt;i&gt;i&lt;/i&gt; &lt;em&gt;e&lt;/em&gt; &lt;strong&gt;s&lt;/strong&gt; &lt;span class=x&gt;s&lt;/span&gt; &lt;font color=red&gt;f&lt;/font&gt;</p>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a raw input element',
    markdown: '* [ ] <input type="checkbox" checked onclick="alert(1)"> raw',
    html: '<ul>\n<li class="task-list-item"><input type="checkbox" disabled> &lt;input type=&quot;checkbox&quot; checked onclick=&quot;alert(1)&quot;&gt; raw</li>\n</ul>\n',
  },
  {
    name: 'scripts and other elements that are not on the list: a NUL character inside a tag name',
    markdown: '\u0000null <scr\u0000ipt>alert(1)</scr\u0000ipt>',
    html: '<p>�null &lt;scr�ipt&gt;alert(1)&lt;/scr�ipt&gt;</p>\n',
  },
  // allowed elements
  {
    name: 'allowed elements: each phrasing element',
    markdown: '<kbd>Ctrl</kbd>+<kbd>C</kbd> H<sub>2</sub>O E=mc<sup>2</sup> <mark>hi</mark> <u>u</u>',
    html: '<p><kbd>Ctrl</kbd>+<kbd>C</kbd> H<sub>2</sub>O E=mc<sup>2</sup> <mark>hi</mark> <u>u</u></p>\n',
  },
  {
    name: 'allowed elements: br in each form',
    markdown: 'a<br>b<BR/>c<br />d<Br\n/>e',
    html: '<p>a<br>b<br>c<br>d<br>e</p>\n',
  },
  {
    name: 'allowed elements: upper case names',
    markdown: 'x <SUB>3</SUB> <Mark>m</mArK> <KBD>k</KBD>',
    html: '<p>x <sub>3</sub> <mark>m</mark> <kbd>k</kbd></p>\n',
  },
  {
    name: 'allowed elements: details and summary around Markdown',
    markdown: '<details>\n<summary>S</summary>\n\n- list **in** details\n\n</details>\n\nafter',
    html: '<details>\n<summary>S</summary>\n<ul>\n<li>list <strong>in</strong> details</li>\n</ul>\n</details>\n<p>after</p>\n',
  },
  {
    name: 'allowed elements: details on one line',
    markdown: '<details><summary>one line</summary>text <u>u <b>b</b></details>',
    html: '<details><summary>one line</summary>text <u>u &lt;b&gt;b&lt;/b&gt;</u></details>',
  },
  {
    name: 'allowed elements: details after a paragraph',
    markdown: 'para\n<details>\nx\n</details>',
    html: '<p>para</p>\n<details>\nx\n</details>',
  },
  {
    name: 'allowed elements: summary and td with no parent',
    markdown: '<summary>alone</summary>\n\n<td>alone</td>',
    html: '<summary>alone</summary>\n<td>alone</td>',
  },
  {
    name: 'allowed elements: character references in a raw block',
    markdown: '<details>\n<summary>A &amp; B &lt;script&gt; &copy; &bogus; & &#x3C;u&#x3E;</summary>\n</details>',
    html: '<details>\n<summary>A &amp; B &lt;script&gt; &copy; &bogus; &amp; &#x3C;u&#x3E;</summary>\n</details>',
  },
  // allowed elements with attributes that are not named
  {
    name: 'allowed elements with attributes that are not named: event handler, style, class and id on phrasing elements',
    markdown: 'x <u onclick="alert(1)">u</u> <mark style="background:url(//evil.example/x)">m</mark> <kbd onmouseover=alert(1) class=k id=i>k</kbd>',
    html: '<p>x <u>u</u> <mark>m</mark> <kbd>k</kbd></p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: event handler and style on details and summary',
    markdown: '<details open ontoggle="alert(1)" style="x">\n<summary onclick=alert(1)>S</summary>\nbody\n</details>',
    html: '<details>\n<summary>S</summary>\nbody\n</details>',
  },
  {
    name: 'allowed elements with attributes that are not named: event handler on br',
    markdown: 'a<br onclick=alert(1)>b',
    html: '<p>a<br>b</p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: event handler and style on sub and sup',
    markdown: 'x <sub onclick=x>1</sub> <sup style="x">2</sup>',
    html: '<p>x <sub>1</sub> <sup>2</sup></p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: every way to quote a value',
    markdown: 'x <u onclick=alert(1)>a</u> <u title=\'a"b\'>b</u> <u title="a\'b>c">c</u>',
    html: '<p>x <u>a</u> <u>b</u> <u>c</u></p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: a backtick in a value starts a code span',
    markdown: 'x <u a=`b`>d</u>',
    html: '<p>x &lt;u a=<code>b</code>&gt;d&lt;/u&gt;</p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: forms that are not a tag in CommonMark',
    markdown: 'x <u/onclick=alert(1)>a</u> <u"onclick=alert(1)">b</u> <u onclick="alert(1)"onfocus=x>c</u>',
    html: '<p>x &lt;u/onclick=alert(1)&gt;a&lt;/u&gt; &lt;u&quot;onclick=alert(1)&quot;&gt;b&lt;/u&gt; &lt;u onclick=&quot;alert(1)&quot;onfocus=x&gt;c&lt;/u&gt;</p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: more forms that are not a tag',
    markdown: 'x <mark =x>a</mark> <mark a=>b</mark> < u>c</ u> </u/>',
    html: '<p>x &lt;mark =x&gt;a&lt;/mark&gt; &lt;mark a=&gt;b&lt;/mark&gt; &lt; u&gt;c&lt;/ u&gt; &lt;/u/&gt;</p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: a repeated attribute and a slash',
    markdown: 'x <mark a="b" a=\'c\' / >c</mark> <u >b</u >',
    html: '<p>x &lt;mark a=&quot;b&quot; a=\'c\' / &gt;c&lt;/mark&gt; <u>b</u></p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: a tag over two lines',
    markdown: 'x <u\nonclick="a">t</u>',
    html: '<p>x <u>t</u></p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: emphasis marks inside a tag',
    markdown: 'x <u *a* onclick=1>t</u> <scr*ipt*>',
    html: '<p>x &lt;u <em>a</em> onclick=1&gt;t&lt;/u&gt; &lt;scr<em>ipt</em>&gt;</p>\n',
  },
  {
    name: 'allowed elements with attributes that are not named: a comment inside a tag name',
    markdown: 'x <sc<!-- -->ript>alert(1)</sc<!-- -->ript>',
    html: '<p>x &lt;sc&lt;!-- --&gt;ript&gt;alert(1)&lt;/sc&lt;!-- --&gt;ript&gt;</p>\n',
  },
  // tags that are not closed or not opened
  {
    name: 'tags that are not closed or not opened: an open element ends with its paragraph',
    markdown: 'x <u>open\n\nnext paragraph',
    html: '<p>x <u>open</u></p>\n<p>next paragraph</p>\n',
  },
  {
    name: 'tags that are not closed or not opened: end tags with no start tag',
    markdown: 'x </u> </mark> </details> </summary> </td> </br> </img>',
    html: '<p>x &lt;/u&gt; &lt;/mark&gt; &lt;/details&gt; &lt;/summary&gt; &lt;/td&gt; &lt;/br&gt; &lt;/img&gt;</p>\n',
  },
  {
    name: 'tags that are not closed or not opened: wrong order',
    markdown: 'x <u><mark>a</u>b</mark> <sub><sup>c',
    html: '<p>x <u><mark>a</mark></u>b&lt;/mark&gt; <sub><sup>c</sup></sub></p>\n',
  },
  {
    name: 'tags that are not closed or not opened: across emphasis',
    markdown: '*a <u>b* c</u>',
    html: '<p><em>a <u>b</em> c</u></p>\n',
  },
  {
    name: 'tags that are not closed or not opened: in a heading and in table cells',
    markdown: '# Head <mark>ing\n\n| a <u>b | c |\n|---|---|\n| <sup>d | e |',
    html: '<h1 id="h-head-ing">Head <mark>ing</mark></h1>\n<table>\n<thead>\n<tr>\n<th>a <u>b</u></th>\n<th>c</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td><sup>d</sup></td>\n<td>e</td>\n</tr>\n</tbody>\n</table>\n',
  },
  // comments, CDATA, processing instructions, declarations
  {
    name: 'comments, CDATA, processing instructions, declarations: comments in a paragraph',
    markdown: 'x <!-- comment --> y <!----> z <!--> w <!---> v',
    html: '<p>x &lt;!-- comment --&gt; y &lt;!----&gt; z &lt;!--&gt; w &lt;!---&gt; v</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: a comment with a script',
    markdown: '<!-- <script>alert(1)</script> -->',
    html: '<p class="raw-html">&lt;!-- &lt;script&gt;alert(1)&lt;/script&gt; --&gt;</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: a comment over lines, then a tag',
    markdown: '<!--\n<br>\n-->\n<br>',
    html: '<p class="raw-html">&lt;!--\n&lt;br&gt;\n--&gt;</p>\n<br>',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: a comment with no end',
    markdown: '<!-- no end <br> <script>alert(1)</script>',
    html: '&lt;!-- no end <br> &lt;script&gt;alert(1)&lt;/script&gt;',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: CDATA in a paragraph',
    markdown: 'x <![CDATA[<script>alert(1)</script>]]> y',
    html: '<p>x &lt;![CDATA[&lt;script&gt;alert(1)&lt;/script&gt;]]&gt; y</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: CDATA as a block',
    markdown: '<![CDATA[\n<u>x</u>\n]]>',
    html: '<p class="raw-html">&lt;![CDATA[\n&lt;u&gt;x&lt;/u&gt;\n]]&gt;</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: processing instructions',
    markdown: 'x <?xml version="1.0"?> <?php echo "<br>"; ?> y',
    html: '<p>x &lt;?xml version=&quot;1.0&quot;?&gt; &lt;?php echo &quot;&lt;br&gt;&quot;; ?&gt; y</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: a doctype',
    markdown: '<!DOCTYPE html>',
    html: '<p class="raw-html">&lt;!DOCTYPE html&gt;</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: a declaration',
    markdown: 'x <!ENTITY a "b"> y',
    html: '<p>x &lt;!ENTITY a &quot;b&quot;&gt; y</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: pieces of tags',
    markdown: '<<<<<<< >>>>>>> <> </> <a <b <!- <!',
    html: '<p>&lt;&lt;&lt;&lt;&lt;&lt;&lt; &gt;&gt;&gt;&gt;&gt;&gt;&gt; &lt;&gt; &lt;/&gt; &lt;a &lt;b &lt;!- &lt;!</p>\n',
  },
  {
    name: 'comments, CDATA, processing instructions, declarations: one character',
    markdown: '<',
    html: '<p>&lt;</p>\n',
  },
  // character references
  {
    name: 'character references: references that spell a tag',
    markdown: 'x &lt;script&gt;alert(1)&lt;/script&gt; &#60;b&#62; &amp;lt; &notanentity; &#x110000; &#0;',
    html: '<p>x &lt;script&gt;alert(1)&lt;/script&gt; &lt;b&gt; &amp;lt; &amp;notanentity; � �</p>\n',
  },
  {
    name: 'character references: direction marks stay text',
    markdown: 'x <u>\u202e rtl</u> &#x202e;',
    html: '<p>x <u>\u202e rtl</u> \u202e</p>\n',
  },
  {
    name: 'character references: a lone surrogate',
    markdown: '😀 lone \ud800 surrogate',
    html: '<p>😀 lone � surrogate</p>\n',
  },
  // images in Markdown
  {
    name: 'images in Markdown: a file of the artifact',
    markdown: '![alt](pic.png)',
    html: '<p><img src="https://files.test/v1/pic.png" alt="alt" loading="lazy"></p>\n',
  },
  {
    name: 'images in Markdown: markup in the alternative text and the title',
    markdown: '![a "q" <b>](pic.png "ti<tle> \\"q\\"")',
    html: '<p><img src="https://files.test/v1/pic.png" alt="a &quot;q&quot; &lt;b&gt;" title="ti&lt;tle&gt; &quot;q&quot;" loading="lazy"></p>\n',
  },
  {
    name: 'images in Markdown: a space in the path, in two forms',
    markdown: '![sp](img/a%20b.png) ![sp2](<img/a b.png>)',
    html: '<p><img src="https://files.test/v1/img/a%20b.png" alt="sp" loading="lazy"> <img src="https://files.test/v1/img/a%20b.png" alt="sp2" loading="lazy"></p>\n',
  },
  {
    name: 'images in Markdown: a query and a fragment are dropped',
    markdown: '![a](pic.png?x=1#frag) ![enc](%70ic.png)',
    html: '<p><img src="https://files.test/v1/pic.png" alt="a" loading="lazy"> <img src="https://files.test/v1/pic.png" alt="enc" loading="lazy"></p>\n',
  },
  {
    name: 'images in Markdown: a remote image is not loaded',
    markdown: '![remote](https://evil.example/track.png?u=1)',
    html: '<p><span class="image-link">remote <span class="address">(https://evil.example/track.png?u=1)</span></span></p>\n',
  },
  {
    name: 'images in Markdown: http, no scheme, and a path from the root',
    markdown: '![remote](http://evil.example/a.png) ![pr](//evil.example/a.png) ![abs](/v1/other-artifact/secret.png)',
    html: '<p><span class="image-link">remote <span class="address">(http://evil.example/a.png)</span></span> <span class="image-link">pr <span class="address">(//evil.example/a.png)</span></span> <span class="image-link">abs <span class="address">(/v1/other-artifact/secret.png)</span></span></p>\n',
  },
  {
    name: 'images in Markdown: schemes that are refused',
    markdown: '![j](javascript:alert(1)) ![v](vbscript:x) ![f](file:///etc/passwd)',
    html: '<p>![j](javascript:alert(1)) ![v](vbscript:x) ![f](file:///etc/passwd)</p>\n',
  },
  {
    name: 'images in Markdown: a data: image is not loaded, and its alternative text and address are shown',
    markdown: `![d](data:image/png;base64,iVBORw0KGgo=) ![long](data:image/png;base64,${'A'.repeat(500)}) ![r][r]\n\n[r]: data:image/gif;base64,R0lGODdh`,
    html: `<p><span class="image-link">d <span class="address">(data:image/png;base64,iVBORw0KGgo=)</span></span> <span class="image-link">long <span class="address long">(data:image/png;base64,${'A'.repeat(500)})</span></span> <span class="image-link">r <span class="address">(data:image/gif;base64,R0lGODdh)</span></span></p>\n`,
  },
  {
    name: 'images in Markdown: a file that is not there, and no alternative text',
    markdown: '![missing](nope.png) ![](pic.png) ![](https://evil.example/x.png)',
    html: '<p><span class="image-link">missing <span class="address">(nope.png)</span></span> <img src="https://files.test/v1/pic.png" alt="" loading="lazy"> <span class="image-link"><span class="address">(https://evil.example/x.png)</span></span></p>\n',
  },
  {
    name: 'images in Markdown: a path that cannot be decoded, and a backslash',
    markdown: '![bad](%zz.png) ![bs](..\\pic.png)',
    html: '<p><span class="image-link">bad <span class="address">(%25zz.png)</span></span> <span class="image-link">bs <span class="address">(..%5Cpic.png)</span></span></p>\n',
  },
  {
    name: 'images in Markdown: an image inside a link to another site',
    markdown: '[![in](pic.png)](https://example.com/)',
    html: '<p><span class="link-text"><img src="https://files.test/v1/pic.png" alt="in" loading="lazy"></span> <span class="address">(https://example.com/)</span></p>\n',
  },
  // raw img elements
  {
    name: 'raw img elements: all four attributes',
    markdown: 'x <img src="pic.png" alt="A &amp; &quot;B&quot;" width="640" height="480">',
    html: '<p>x <img src="https://files.test/v1/pic.png" alt="A &amp; &quot;B&quot;" width="640" height="480" loading="lazy"></p>\n',
  },
  {
    name: 'raw img elements: event handlers, style, class, id, srcset, loading',
    markdown: 'x <img src=pic.png onerror=alert(1) onload="alert(2)" style="x" class=c id=i srcset="https://evil.example/x.png 2x" loading=eager>',
    html: '<p>x <img src="https://files.test/v1/pic.png" alt="" loading="lazy"></p>\n',
  },
  {
    name: 'raw img elements: upper case, sizes that are not numbers, a repeated attribute',
    markdown: 'x <IMG SRC="logo.svg" ALT=Logo WIDTH=10px HEIGHT=-5 width=20>',
    html: '<p>x <img src="https://files.test/v1/logo.svg" alt="Logo" loading="lazy"></p>\n',
  },
  {
    name: 'raw img elements: remote sources',
    markdown: 'x <img src="https://evil.example/x.png" alt="remote"> <img src="//evil.example/x.png"> <img src="/abs.png">',
    html: '<p>x <span class="image-link">remote <span class="address">(https://evil.example/x.png)</span></span> <span class="image-link"><span class="address">(//evil.example/x.png)</span></span> <span class="image-link"><span class="address">(/abs.png)</span></span></p>\n',
  },
  {
    name: 'raw img elements: script and data sources',
    markdown: 'x <img src="javascript:alert(1)"> <img src="data:image/svg+xml,<svg onload=alert(1)>" alt="d"> <img src=" jav&#x09;ascript:alert(1)"> <img src="&#106;avascript:alert(1)">',
    html: '<p>x &lt;img src=&quot;javascript:alert(1)&quot;&gt; <span class="image-link">d <span class="address">(data:image/svg+xml,%3Csvg%20onload=alert(1)%3E)</span></span> &lt;img src=&quot; jav&amp;#x09;ascript:alert(1)&quot;&gt; &lt;img src=&quot;&amp;#106;avascript:alert(1)&quot;&gt;</p>\n',
  },
  {
    name: 'raw img elements: no source, and a file that is not there',
    markdown: 'x <img> <img alt="no src"> <img src=""> <img src="nope.png" alt="gone">',
    html: '<p>x &lt;img&gt; &lt;img alt=&quot;no src&quot;&gt; &lt;img src=&quot;&quot;&gt; <span class="image-link">gone <span class="address">(nope.png)</span></span></p>\n',
  },
  {
    name: 'raw img elements: odd quoting',
    markdown: 'x <img src="pic.png"onerror="alert(1)"> <img src="pic.png" alt="a>b"> <img src=\'pic.png\' alt=\'"><script>alert(1)</script>\'>',
    html: '<p>x &lt;img src=&quot;pic.png&quot;onerror=&quot;alert(1)&quot;&gt; <img src="https://files.test/v1/pic.png" alt="a&gt;b" loading="lazy"> <img src="https://files.test/v1/pic.png" alt="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;" loading="lazy"></p>\n',
  },
  {
    name: 'raw img elements: a tag over lines',
    markdown: '<img src="pic.png"\nonerror="alert(1)"\nalt="multi\nline">',
    html: '<p><img src="https://files.test/v1/pic.png" alt="multi\nline" loading="lazy"></p>\n',
  },
  {
    name: 'raw img elements: a tab between the attributes',
    markdown: 'x <img\tsrc=pic.png\talt=*a*>',
    html: '<p>x <img src="https://files.test/v1/pic.png" alt="*a*" loading="lazy"></p>\n',
  },
  // links that are refused
  {
    name: 'links that are refused: javascript in several spellings',
    markdown: '[x](javascript:alert(1)) [x](JaVaScRiPt:alert(1)) [x](&#106;avascript:alert(1)) [x](java&#x09;script:alert(1)) [x](\\javascript:alert(1))',
    html: '<p>[x](javascript:alert(1)) [x](JaVaScRiPt:alert(1)) [x](javascript:alert(1)) [x](java\tscript:alert(1)) [x](\\javascript:alert(1))</p>\n',
  },
  {
    name: 'links that are refused: javascript in more spellings',
    markdown: '[x](<javascript:alert(1)>) [x](javascript&colon;alert(1)) [x](java%0ascript:alert(1)) [x]( javascript:alert(1))',
    html: '<p>[x](&lt;javascript:alert(1)&gt;) [x](javascript:alert(1)) [x](java%0ascript:alert(1)) [x]( javascript:alert(1))</p>\n',
  },
  {
    name: 'links that are refused: every other scheme',
    markdown: '[x](vbscript:msgbox(1)) [x](data:text/html,<script>alert(1)</script>) [x](data:text/html;base64,PHNjcmlwdD4=) [x](file:///etc/passwd) [x](blob:x) [x](ftp://a.example/) [x](tel:+1) [x](sms:1) [x](intent://x) [x](about:blank) [x](chrome://settings) [x](view-source:x) [x](ms-word:x)',
    html: '<p>[x](vbscript:msgbox(1)) <span class="link-text">x</span> <span class="address">(data:text/html,%3Cscript%3Ealert(1)%3C/script%3E)</span> <span class="link-text">x</span> <span class="address">(data:text/html;base64,PHNjcmlwdD4=)</span> [x](file:///etc/passwd) [x](blob:x) [x](ftp://a.example/) [x](tel:+1) [x](sms:1) [x](intent://x) [x](about:blank) [x](chrome://settings) [x](view-source:x) [x](ms-word:x)</p>\n',
  },
  {
    name: 'links that are refused: a reference definition',
    markdown: '[ref]\n\n[ref]: javascript:alert(1)',
    html: '<p>[ref]</p>\n<p>[ref]: javascript:alert(1)</p>\n',
  },
  {
    name: 'links that are refused: autolinks',
    markdown: '<javascript:alert(1)> <data:text/html,x> <vbscript:x>',
    html: '<p>&lt;javascript:alert(1)&gt; <span class="address">data:text/html,x</span> &lt;vbscript:x&gt;</p>\n',
  },
  {
    name: 'links that are refused: a link in a table cell',
    markdown: '| a |\n|---|\n| [l](javascript:alert(1)) |',
    html: '<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>[l](javascript:alert(1))</td>\n</tr>\n</tbody>\n</table>\n',
  },
  // links to another site are text and an address
  {
    name: 'links to another site are text and an address: text, then the address',
    markdown: '[text](https://example.com/path?q=1&r=<2>#f "title <b>")',
    html: '<p><span class="link-text">text</span> <span class="address">(https://example.com/path?q=1&amp;r=%3C2%3E#f)</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: a reference link',
    markdown: '[ref][]\n\n[ref]: https://example.com/a "T"',
    html: '<p><span class="link-text">ref</span> <span class="address">(https://example.com/a)</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: the address is shown one time when it is the text',
    markdown: '[https://example.com](https://example.com) [https://good.example](https://evil.example)',
    html: '<p><span class="address">https://example.com</span> <span class="link-text">https://good.example</span> <span class="address">(https://evil.example)</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: an address that tries to look like another',
    markdown: '[x](https://example.com\\@evil.example) [x](https://user:pw@example.com/) [x](https://exämple.com/)',
    html: '<p><span class="link-text">x</span> <span class="address">(https://example.com@evil.example)</span> <span class="link-text">x</span> <span class="address">(https://user:pw@example.com/)</span> <span class="link-text">x</span> <span class="address">(https://xn--exmple-cua.com/)</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: no scheme, a path from the root, backslashes, a query',
    markdown: '[x](//evil.example/a) [x](/root/path) [x](\\\\evil.example\\a) [x](/\\evil.example) [x](?q=1)',
    html: '<p><span class="link-text">x</span> <span class="address">(//evil.example/a)</span> <span class="link-text">x</span> <span class="address">(/root/path)</span> <span class="link-text">x</span> <span class="address">(%5Cevil.example%5Ca)</span> <span class="link-text">x</span> <span class="address">(/%5Cevil.example)</span> <span class="link-text">x</span> <span class="address">(?q=1)</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: mail and plain addresses',
    markdown: '[x](mailto:a@example.com) a@example.com https://example.com/a.b, www.example.com <https://example.com/?a=1&b=2> <mailto:a@example.com?subject=x>',
    html: '<p><span class="link-text">x</span> <span class="address">(mailto:a@example.com)</span> <span class="address">a@example.com</span> <span class="address">https://example.com/a.b</span>, <span class="address">www.example.com</span> <span class="address">https://example.com/?a=1&amp;b=2</span> <span class="address">mailto:a@example.com?subject=x</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: Markdown inside the text',
    markdown: '[**b** `c` <u>u</u>](https://example.com)',
    html: '<p><span class="link-text"><strong>b</strong> <code>c</code> <u>u</u></span> <span class="address">(https://example.com)</span></p>\n',
  },
  {
    name: 'links to another site are text and an address: a link inside a link',
    markdown: '[a [nested](other.md) b](https://example.com)',
    html: '<p>[a <a href="https://files.test/view/other.md">nested</a> b](<span class="address">https://example.com</span>)</p>\n',
  },
  // links inside the artifact
  {
    name: 'links inside the artifact: fragments',
    markdown: '[frag](#my-heading) [frag2](#My%20Heading!) [top](#) [x](#"><script>alert(1)</script>)',
    html: '<p><a href="#h-my-heading">frag</a> <a href="#h-my-heading">frag2</a> <a href="#">top</a> <a href="#h-scriptalert1script">x</a></p>\n',
  },
  {
    name: 'links inside the artifact: other Markdown files',
    markdown: '[md](other.md) [md3](docs/guide.md#part-two "T") [md6](other.md?x=1#a) [x](<other.md>)',
    html: '<p><a href="https://files.test/view/other.md">md</a> <a href="https://files.test/view/docs/guide.md#h-part-two">md3</a> <a href="https://files.test/view/other.md#h-a">md6</a> <a href="https://files.test/view/other.md">x</a></p>\n',
  },
  {
    name: 'links inside the artifact: Markdown files that are not there',
    markdown: '[md4](OTHER.MD) [md5](missing.md) [up](../../etc/passwd.md) [enc](%2e%2e/%2e%2e/x.md)',
    html: '<p><span class="link-text">md4</span> <span class="address">(OTHER.MD)</span> <span class="link-text">md5</span> <span class="address">(missing.md)</span> <span class="link-text">up</span> <span class="address">(../../etc/passwd.md)</span> <span class="link-text">enc</span> <span class="address">(%2e%2e/%2e%2e/x.md)</span></p>\n',
  },
  {
    name: 'links inside the artifact: files that are not Markdown',
    markdown: '[file](pic.png) [csv](data.csv) [dir](docs/)',
    html: '<p><span class="link-text">file</span> <span class="address">(pic.png)</span> <span class="link-text">csv</span> <span class="address">(data.csv)</span> <span class="link-text">dir</span> <span class="address">(docs/)</span></p>\n',
  },
  {
    name: 'links inside the artifact: markup in the text of a link',
    markdown: '[<u>u</u> `c` *e* <script>x</script>](other.md)',
    html: '<p><a href="https://files.test/view/other.md"><u>u</u> <code>c</code> <em>e</em> &lt;script&gt;x&lt;/script&gt;</a></p>\n',
  },
  // headings
  {
    name: 'headings: ids',
    markdown: '# Hello, World!\n\n## Hello World\n\n## hello-world\n\n### <script>alert(1)</script>\n\n#### \n\n# Ünï cödé 日本語',
    html: '<h1 id="h-hello-world">Hello, World!</h1>\n<h2 id="h-hello-world-1">Hello World</h2>\n<h2 id="h-hello-world-2">hello-world</h2>\n<h3 id="h-alert1">&lt;script&gt;alert(1)&lt;/script&gt;</h3>\n<h4 id="h-section"></h4>\n<h1 id="h-ünï-cödé-日本語">Ünï cödé 日本語</h1>\n',
  },
  {
    name: 'headings: names that scripts use',
    markdown: 'Setext\n======\n\n# mermaid\n\n# constructor\n\n# __proto__',
    html: '<h1 id="h-setext">Setext</h1>\n<h1 id="h-mermaid">mermaid</h1>\n<h1 id="h-constructor">constructor</h1>\n<h1 id="h-proto"><strong>proto</strong></h1>\n',
  },
  {
    name: 'headings: markup in a heading',
    markdown: '# "><img src=nope.png onerror=alert(1)>',
    html: '<h1 id="h-section">&quot;&gt;<span class="image-link"><span class="address">(nope.png)</span></span></h1>\n',
  },
  {
    name: 'headings: no front matter',
    markdown: '---\ntitle: Front matter\ntags: [a, b]\n---\n\nBody',
    html: '<hr>\n<h2 id="h-title-front-matter-tags-a-b">title: Front matter\ntags: [a, b]</h2>\n<p>Body</p>\n',
  },
  // code
  {
    name: 'code: code spans',
    markdown: '`<script>alert(1)</script>` and ``a`b``',
    html: '<p><code>&lt;script&gt;alert(1)&lt;/script&gt;</code> and <code>a`b</code></p>\n',
  },
  {
    name: 'code: a fence',
    markdown: '```\n<script>alert(1)</script>\n```',
    html: '<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;\n</code></pre>\n',
  },
  {
    name: 'code: info strings',
    markdown: '```html\n<b>&amp;</b>\n```\n\n```"><script>alert(1)</script>\nx\n```\n\n~~~ js extra "info"\ny\n~~~',
    html: '<pre><code class="language-html">&lt;b&gt;&amp;amp;&lt;/b&gt;\n</code></pre>\n<pre><code>x\n</code></pre>\n<pre><code class="language-js">y\n</code></pre>\n',
  },
  {
    name: 'code: indented code',
    markdown: '    <script>indented code</script>',
    html: '<pre><code>&lt;script&gt;indented code&lt;/script&gt;\n</code></pre>\n',
  },
  {
    name: 'code: a Mermaid fence',
    markdown: '```mermaid\ngraph TD\n  A["<img src=x onerror=alert(1)>"] --> B\n  click A href "javascript:alert(1)"\n```',
    html: '<pre class="diagram" data-diagram="mermaid">graph TD\n  A[&quot;&lt;img src=x onerror=alert(1)&gt;&quot;] --&gt; B\n  click A href &quot;javascript:alert(1)&quot;\n</pre>\n',
    hasMermaid: true,
  },
  {
    name: 'code: Mermaid in another case, and a longer name',
    markdown: '``` Mermaid  theme=dark\n%%{init: {"securityLevel":"loose"}}%%\ngraph TD; a-->b\n```\n\n```mermaidx\nno\n```',
    html: '<pre class="diagram" data-diagram="mermaid">%%{init: {&quot;securityLevel&quot;:&quot;loose&quot;}}%%\ngraph TD; a--&gt;b\n</pre>\n<pre><code class="language-mermaidx">no\n</code></pre>\n',
    hasMermaid: true,
  },
  // math
  {
    name: 'math: inline and display',
    markdown: '$x^2$ and $$y_1$$',
    html: '<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span> and <span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><msub><mi>y</mi><mn>1</mn></msub></mrow><annotation encoding="application/x-tex">y_1</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: \\href and \\url',
    markdown: '$\\href{javascript:alert(1)}{click}$ $\\url{javascript:alert(1)}$',
    html: '<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\href</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\href{javascript:alert(1)}{click}</annotation></semantics></math></span> <span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\url</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\url{javascript:alert(1)}</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: \\htmlClass, \\htmlId, \\htmlStyle, \\htmlData',
    markdown: '$\\htmlClass{evil}{x}$ $\\htmlId{evil}{x}$ $\\htmlStyle{position:fixed}{x}$ $\\htmlData{a=b}{x}$',
    html: '<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\htmlClass</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\htmlClass{evil}{x}</annotation></semantics></math></span> <span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\htmlId</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\htmlId{evil}{x}</annotation></semantics></math></span> <span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\htmlStyle</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\htmlStyle{position:fixed}{x}</annotation></semantics></math></span> <span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\htmlData</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\htmlData{a=b}{x}</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: \\includegraphics',
    markdown: '$\\includegraphics{https://evil.example/x.png}$',
    html: '<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mstyle mathcolor="#cc0000"><mtext>\\includegraphics</mtext></mstyle></mrow><annotation encoding="application/x-tex">\\includegraphics{https://evil.example/x.png}</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: end tags and a script in the formula',
    markdown: '$</annotation></semantics></math><script>alert(1)</script>$',
    html: '<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mo>&lt;</mo><mi mathvariant="normal">/</mi><mi>a</mi><mi>n</mi><mi>n</mi><mi>o</mi><mi>t</mi><mi>a</mi><mi>t</mi><mi>i</mi><mi>o</mi><mi>n</mi><mo>&gt;</mo><mo>&lt;</mo><mi mathvariant="normal">/</mi><mi>s</mi><mi>e</mi><mi>m</mi><mi>a</mi><mi>n</mi><mi>t</mi><mi>i</mi><mi>c</mi><mi>s</mi><mo>&gt;</mo><mo>&lt;</mo><mi mathvariant="normal">/</mi><mi>m</mi><mi>a</mi><mi>t</mi><mi>h</mi><mo>&gt;</mo><mo>&lt;</mo><mi>s</mi><mi>c</mi><mi>r</mi><mi>i</mi><mi>p</mi><mi>t</mi><mo>&gt;</mo><mi>a</mi><mi>l</mi><mi>e</mi><mi>r</mi><mi>t</mi><mo stretchy="false">(</mo><mn>1</mn><mo stretchy="false">)</mo><mo>&lt;</mo><mi mathvariant="normal">/</mi><mi>s</mi><mi>c</mi><mi>r</mi><mi>i</mi><mi>p</mi><mi>t</mi><mo>&gt;</mo></mrow><annotation encoding="application/x-tex">&lt;/annotation&gt;&lt;/semantics&gt;&lt;/math&gt;&lt;script&gt;alert(1)&lt;/script&gt;</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: markup in \\text',
    markdown: '$\\text{<img src=x onerror=alert(1)>}$',
    html: '<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mtext>&lt;img src=x onerror=alert(1)&gt;</mtext></mrow><annotation encoding="application/x-tex">\\text{&lt;img src=x onerror=alert(1)&gt;}</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: a formula with an error',
    markdown: '$\\frac{1}{$',
    html: '<p><span class="katex-error" title="ParseError: KaTeX parse error: Unexpected end of input in a macro argument, expected &#x27;}&#x27; at end of input: \\frac{1}{" style="color:#cc0000">\\frac{1}{</span></p>\n',
  },
  {
    name: 'math: a macro with no end',
    markdown: '$\\def\\a{\\a\\a}\\a$',
    html: '<p><span class="katex-error" title="ParseError: KaTeX parse error: Too many expansions: infinite loop or need to increase maxExpand setting" style="color:#cc0000">\\def\\a{\\a\\a}\\a</span></p>\n',
  },
  {
    name: 'math: dollar signs that are not math',
    markdown: 'It costs $5 and $10. $ x$ $x $ \\$y\\$ $$ $$ `$z$` $\u00a0x$ $x\u2003$',
    html: '<p>It costs $5 and $10. $ x$ $x $ $y$ $$ $$ <code>$z$</code> $\u00a0x$ $x\u2003$</p>\n',
  },
  {
    name: 'math: a block with lines that start with marks of Markdown',
    markdown: '$$\na\n+ b\n- c\n= d\n$$',
    html: '<p class="math-block"><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi>a</mi><mo>+</mo><mi>b</mi><mo>−</mo><mi>c</mi><mo>=</mo><mi>d</mi></mrow><annotation encoding="application/x-tex">\na\n+ b\n- c\n= d\n</annotation></semantics></math></span></p>\n',
  },
  {
    name: 'math: one line, in a paragraph, and with no end',
    markdown: '$$x$$\n\n$$ y $$ text\n\n$$\nno end\n\npara',
    html: '<p class="math-block"><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x</annotation></semantics></math></span></p>\n<p><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi>y</mi></mrow><annotation encoding="application/x-tex"> y </annotation></semantics></math></span> text</p>\n<p>$$\nno end</p>\n<p>para</p>\n',
  },
  {
    name: 'math: in a quote and in a list',
    markdown: '> $$\n> a\n> $$\n\n- $$b$$\n- $c$',
    html: '<blockquote>\n<p class="math-block"><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi>a</mi></mrow><annotation encoding="application/x-tex">\na\n</annotation></semantics></math></span></p>\n</blockquote>\n<ul>\n<li>\n<p class="math-block"><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML" display="block"><semantics><mrow><mi>b</mi></mrow><annotation encoding="application/x-tex">b</annotation></semantics></math></span></p>\n</li>\n<li><span class="katex"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><mi>c</mi></mrow><annotation encoding="application/x-tex">c</annotation></semantics></math></span></li>\n</ul>\n',
  },
  // footnotes
  {
    name: 'footnotes: references and definitions',
    markdown: 'A[^1] B[^note] C[^1] D[^missing]\n\n[^1]: One <script>alert(1)</script> <u>u</u>\n[^note]: Two\n    more\n\n    para',
    html: '<p>A<sup class="footnote-ref"><a href="#fn-1" id="fnref-1">[1]</a></sup> B<sup class="footnote-ref"><a href="#fn-2" id="fnref-2">[2]</a></sup> C<sup class="footnote-ref"><a href="#fn-1" id="fnref-1-1">[1:1]</a></sup> D[^missing]</p>\n<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n<li id="fn-1" class="footnote-item"><p>One &lt;script&gt;alert(1)&lt;/script&gt; <u>u</u> <a href="#fnref-1" class="footnote-backref">↩\ufe0e</a> <a href="#fnref-1-1" class="footnote-backref">↩\ufe0e</a></p>\n</li>\n<li id="fn-2" class="footnote-item"><p>Two\nmore</p>\n<p>para <a href="#fnref-2" class="footnote-backref">↩\ufe0e</a></p>\n</li>\n</ol>\n</section>\n',
  },
  {
    name: 'footnotes: markup in the label',
    markdown: 'x[^"><script>alert(1)</script>]\n\n[^"><script>alert(1)</script>]: y',
    html: '<p>x<sup class="footnote-ref"><a href="#fn-1" id="fnref-1">[1]</a></sup></p>\n<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n<li id="fn-1" class="footnote-item"><p>y <a href="#fnref-1" class="footnote-backref">↩\ufe0e</a></p>\n</li>\n</ol>\n</section>\n',
  },
  {
    name: 'footnotes: the inline form is not a footnote',
    markdown: 'inline ^[not a footnote <b>]',
    html: '<p>inline ^[not a footnote &lt;b&gt;]</p>\n',
  },
  // task lists
  {
    name: 'task lists: boxes',
    markdown: '- [ ] todo\n- [x] done\n- [X] DONE\n- [y] no\n- [ ]no space\n-  [ ] two spaces\n- text [ ] later',
    html: '<ul>\n<li class="task-list-item"><input type="checkbox" disabled> todo</li>\n<li class="task-list-item"><input type="checkbox" disabled checked> done</li>\n<li class="task-list-item"><input type="checkbox" disabled checked> DONE</li>\n<li>[y] no</li>\n<li>[ ]no space</li>\n<li class="task-list-item"><input type="checkbox" disabled> two spaces</li>\n<li>text [ ] later</li>\n</ul>\n',
  },
  {
    name: 'task lists: numbered, with paragraphs and links',
    markdown: '1. [ ] numbered\n2. [x] <script>alert(1)</script>\n\n- [ ] para one\n\n  para two\n- [x] [link](other.md)\n- [x](other.md)',
    html: '<ol>\n<li class="task-list-item"><input type="checkbox" disabled> numbered</li>\n<li class="task-list-item"><input type="checkbox" disabled checked> &lt;script&gt;alert(1)&lt;/script&gt;</li>\n</ol>\n<ul>\n<li class="task-list-item">\n<p><input type="checkbox" disabled> para one</p>\n<p>para two</p>\n</li>\n<li class="task-list-item">\n<p><input type="checkbox" disabled checked> <a href="https://files.test/view/other.md">link</a></p>\n</li>\n<li>\n<p><a href="https://files.test/view/other.md">x</a></p>\n</li>\n</ul>\n',
  },
  // tables
  {
    name: 'tables: HTML in cells',
    markdown: '| a | b |\n|---|:-:|\n| <script>alert(1)</script> | <img src=nope.png onerror=alert(1)> |\n| <b>b</b> | `<i>` |\n| <u onclick=x>u</u> | ![i](https://evil.example/i.png) |',
    html: '<table>\n<thead>\n<tr>\n<th>a</th>\n<th style="text-align:center">b</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>&lt;script&gt;alert(1)&lt;/script&gt;</td>\n<td style="text-align:center"><span class="image-link"><span class="address">(nope.png)</span></span></td>\n</tr>\n<tr>\n<td>&lt;b&gt;b&lt;/b&gt;</td>\n<td style="text-align:center"><code>&lt;i&gt;</code></td>\n</tr>\n<tr>\n<td><u>u</u></td>\n<td style="text-align:center"><span class="image-link">i <span class="address">(https://evil.example/i.png)</span></span></td>\n</tr>\n</tbody>\n</table>\n',
  },
  {
    name: 'tables: raw cells with their attributes',
    markdown: '| h |\n|---|\n| <td colspan="2" rowspan=3 align=CENTER onclick=alert(1) style="x">cell</td> |\n| <th colspan=0 rowspan=99999 align=justify>x</th> |',
    html: '<table>\n<thead>\n<tr>\n<th>h</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td><td colspan="2" rowspan="3" align="center">cell</td></td>\n</tr>\n<tr>\n<td><th>x</th></td>\n</tr>\n</tbody>\n</table>\n',
  },
  {
    name: 'tables: raw cells in a paragraph, with a table around them',
    markdown: 'x <td>cell</td> <th align="right">head</th> <table><tr><td>x</td></tr></table>',
    html: '<p>x <td>cell</td> <th align="right">head</th> <table><tr><td>x</td></tr></table></p>\n',
  },
  {
    name: 'tables: a raw table as a block',
    markdown: '<table>\n<tr><td colspan=2>a</td><th>b</th></tr>\n</table>',
    html: '<table>\n<tr><td colspan="2">a</td><th>b</th></tr>\n</table>',
  },
  {
    name: 'tables: a raw table with all its elements, whose other attributes are dropped',
    markdown: '<table border=1 class="x" onclick="alert(1)" style="position:fixed"><thead id=h><tr bgcolor=red><th>a</th></tr></thead><tbody style="x"><tr valign="top"><td width=9>b</td></tr></tbody></table>',
    html: '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>b</td></tr></tbody></table>',
  },
  {
    name: 'tables: a raw table that holds blocks of Markdown',
    markdown: '<table>\n<tr>\n<td>\n\n**b**\n\n</td>\n</tr>\n</table>\n\nafter',
    html: '<table>\n<tr>\n<td>\n<p><strong>b</strong></p>\n</td>\n</tr>\n</table>\n<p>after</p>\n',
  },
  {
    name: 'tables: a raw table that does not end, in a paragraph, in a cell and as a block',
    markdown: 'x <table><tr><td>a\n\nnext </td>\n\n| h |\n|---|\n| <table><td> |\n| c |\n\n<details>\n<table>\n<tr><td>b</details>',
    html: '<p>x <table><tr><td>a</table></p>\n<p>next &lt;/td&gt;</p>\n<table>\n<thead>\n<tr>\n<th>h</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td><table><td></table></td>\n</tr>\n<tr>\n<td>c</td>\n</tr>\n</tbody>\n</table>\n<details>\n<table>\n<tr><td>b</table></details>',
  },
  {
    name: 'tables: a raw table that is open at the end of the document',
    markdown: '<table>\n<tr><td>\n\ntext',
    html: '<table>\n<tr><td>\n<p>text</p>\n</table>',
  },
  // other Markdown
  {
    name: 'other Markdown: strikethrough, emphasis and breaks',
    markdown: '~~gone~~ ~single~ **bold** _em_ ***both***\nsoft  \nhard\\\nbreak',
    html: '<p><s>gone</s> <s>single</s> <strong>bold</strong> <em>em</em> <em><strong>both</strong></em>\nsoft<br>\nhard<br>\nbreak</p>\n',
  },
  {
    name: 'other Markdown: quotes, rules and lists',
    markdown: '> quote <script>alert(1)</script>\n> > nested\n\n---\n\n1. one\n2. two',
    html: '<blockquote>\n<p>quote &lt;script&gt;alert(1)&lt;/script&gt;</p>\n<blockquote>\n<p>nested</p>\n</blockquote>\n</blockquote>\n<hr>\n<ol>\n<li>one</li>\n<li>two</li>\n</ol>\n',
  },
  {
    name: 'other Markdown: an empty text',
    markdown: '',
    html: '',
  },
];

// ---------------------------------------------------------------------------
// The test's own reading of an output

type Element = DefaultTreeAdapterTypes.Element;

function elementsOf(html: string): Element[] {
  const context = defaultTreeAdapter.createElement('div', htmlNames.NS.HTML, []);
  const found: Element[] = [];
  const stack: DefaultTreeAdapterTypes.ChildNode[] = [...parseFragment(context, html, {}).childNodes];
  while (stack.length > 0) {
    const node = stack.pop() as DefaultTreeAdapterTypes.ChildNode;
    assert.notEqual(node.nodeName, '#comment', 'the output has no comment');
    if (!('tagName' in node)) continue;
    found.push(node);
    stack.push(...node.childNodes);
  }
  return found;
}

/** What Markdown itself makes, what the document rules let raw HTML make, and what this renderer adds. */
const HTML_ELEMENTS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'hr', 'pre', 'code', 'em', 'strong', 's',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'img', 'input', 'section', 'span',
  'br', 'sub', 'sup', 'kbd', 'mark', 'u', 'details', 'summary',
]);

/** Elements that run a script, load a document, send a form or change how the rest is read. */
const NEVER = ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'form', 'button', 'textarea', 'select', 'base', 'link', 'meta', 'title', 'template', 'noscript', 'frame', 'frameset', 'audio', 'video', 'source', 'annotation-xml', 'foreignobject'];

/** Fails when an output could run a script, load from another place, or navigate out of the artifact. */
function assertSafe(html: string, label: string): void {
  for (const element of elementsOf(html)) {
    const name = element.tagName;
    const where = `${label}: <${name}>`;
    assert.ok(!NEVER.includes(name.toLowerCase()), `${where} is in the output`);
    const inMath = element.namespaceURI === htmlNames.NS.MATHML;
    assert.ok(inMath || element.namespaceURI === htmlNames.NS.HTML, `${where} is in a namespace that is not HTML or MathML`);
    if (!inMath) assert.ok(HTML_ELEMENTS.has(name), `${where} is not an element the renderer writes`);
    for (const attr of element.attrs) {
      const value = attr.value;
      assert.ok(!/^on/i.test(attr.name), `${where} has the event handler ${attr.name}`);
      assert.ok(!['srcset', 'srcdoc', 'action', 'formaction', 'background', 'poster', 'ping', 'data', 'xlink:href', 'target', 'name', 'http-equiv'].includes(attr.name), `${where} has the attribute ${attr.name}`);
      assert.ok(!/javascript:|vbscript:|data:/i.test(attr.name === 'alt' || attr.name === 'title' ? '' : value), `${where} has ${attr.name}="${value}"`);
      if (attr.name === 'href') {
        assert.equal(name, 'a', `${where} has href`);
        assert.ok(value.startsWith('#') || value.startsWith(VIEW_BASE), `${where} navigates to ${value}`);
        assert.ok(!/["'<>\s]/.test(value), `${where} has a fragment or an address with markup characters: ${value}`);
      }
      if (attr.name === 'src') {
        assert.equal(name, 'img', `${where} has src`);
        assert.ok(value.startsWith(FILE_BASE), `${where} loads ${value}`);
      }
      if (attr.name === 'style') {
        const known = inMath || /^text-align:(left|center|right)$/.test(value) || (name === 'span' && value === 'color:#cc0000');
        assert.ok(known, `${where} has style="${value}"`);
        assert.ok(!/url|expression|import|position|[\\<>]/i.test(value), `${where} has style="${value}"`);
      }
      if (attr.name === 'id') assert.match(value, /^(?:p[0-9]+-)?(?:h|fn|fnref)-[\p{L}\p{N}\p{M}_-]+$/u, `${where} has id="${value}"`);
      if (attr.name === 'type') assert.equal(value, 'checkbox', `${where} has type="${value}"`);
    }
    if (name === 'input') assert.ok(element.attrs.some(attr => attr.name === 'disabled'), `${where} is not disabled`);
  }
}

// ---------------------------------------------------------------------------

describe('renderMarkdown: the exact output for each source', () => {
  for (const item of CASES) {
    test(item.name, () => {
      const result = renderMarkdown(item.markdown, options);
      assert.equal(result.html, item.html);
      assert.equal(result.hasMermaid, item.hasMermaid === true);
    });
  }

  test('each name in the table is there one time', () => {
    assert.equal(new Set(CASES.map(item => item.name)).size, CASES.length);
  });
});

describe('renderMarkdown: what an HTML parser makes of the output', () => {
  test('each output of the table has only safe elements and attributes', () => {
    for (const item of CASES) {
      assertSafe(item.html, item.name);
      assert.equal(markdownHtmlProblem(item.html, new Set(addressesIn(item.html))), null, item.name);
    }
  });

  test('all sources of the table as one document', () => {
    const result = renderMarkdown(CASES.map(item => item.markdown).join('\n\n'), options);
    assert.ok(!result.html.includes('class="plain"'), 'the document is rendered, not shown as plain text');
    assertSafe(result.html, 'all sources');
  });

  test('sources put together from hostile pieces', () => {
    const pieces = [
      '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<img src="pic.png" onload="alert(1)">', '<u onclick=alert(1)>', '</u>', '<details ontoggle=alert(1)>',
      '</details>', '<summary>', '</summary>', '<td colspan=2 onclick=x>', '</td>', '<th align=left>', '</th>', '<mark style="x:expression(alert(1))">', '</mark>',
      '<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '<!DOCTYPE x>', '<svg/onload=alert(1)>', '<math><annotation-xml encoding="text/html">', '<iframe srcdoc="<script>alert(1)</script>">',
      '<style>', '</style>', '<a href="javascript:alert(1)">', '</a>', '<br>', '<sub>', '<sup>', '<kbd>', '"', "'", '`', '>', '<', '=', '/', '\\', '&', '&lt;', '&#x3c;', '&quot;',
      '[x](javascript:alert(1))', '[x](data:text/html,<script>alert(1)</script>)', '[x](https://evil.example/)', '[x](other.md)', '[x](#a"b)', '![x](https://evil.example/t.png)',
      '![x](pic.png)', '![x](data:image/svg+xml,<svg onload=alert(1)>)', '[^1]', '[^1]: note', '$', '$$', '\\href{javascript:alert(1)}{x}', '\\htmlClass{a}{b}', '\\text{<img src=x onerror=alert(1)>}',
      '```', '```mermaid', '~~~', '- [ ] ', '- [x] ', '| a | b |', '|---|---|', '# ', '> ', '*', '_', '~~', '    ', '\n', '\n\n', ' ', 'text', 'onerror=alert(1)', 'src=x', 'href=', ' alt="', ' title=\'',
      '\u0000', '‮', '\ud800', '%%{init: {"securityLevel":"loose"}}%%', '<img src="', '<u title="', 'javascript:', '&#106;avascript:', 'https://evil.example/', '<https://evil.example/>', 'a@evil.example',
    ];
    // A fixed sequence, so that a failure can be made again.
    let seed = 20260214;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let round = 0; round < 4000; round++) {
      let source = '';
      const count = 2 + (next() % 14);
      for (let i = 0; i < count; i++) source += pieces[next() % pieces.length];
      const result = renderMarkdown(source, options);
      assert.ok(!result.html.includes('class="plain"'), `the source ${JSON.stringify(source)} is rendered, not shown as plain text`);
      assertSafe(result.html, JSON.stringify(source));
    }
  });
});

function addressesIn(html: string): string[] {
  const found: string[] = [];
  for (const element of elementsOf(html)) {
    for (const attr of element.attrs) if (attr.name === 'src' || attr.name === 'href') found.push(attr.value);
  }
  return found;
}

describe('renderMarkdown: the document rules, case by case', () => {
  const html = (source: string): string => renderMarkdown(source, options).html;

  test('a list can start at each number that CommonMark permits', () => {
    // One such list must not turn the full document into plain text.
    assert.equal(html('123456789. x'), '<ol start="123456789">\n<li>x</li>\n</ol>\n');
    assert.equal(html('100000. x'), '<ol start="100000">\n<li>x</li>\n</ol>\n');
    assert.equal(html('0. x'), '<ol start="0">\n<li>x</li>\n</ol>\n');
    assert.equal(html('1234567890. x'), '<p>1234567890. x</p>\n');
  });

  test('strikethrough is one or two tildes, the same number on each side', () => {
    const cases: [string, string][] = [
      ['~~Hi~~ Hello, ~there~ world!', '<s>Hi</s> Hello, <s>there</s> world!'],
      ['This will ~~~not~~~ strike.', 'This will ~~~not~~~ strike.'],
      ['~~a~ b', '~~a~ b'],
      ['~a~~ b', '~a~~ b'],
      ['~~a ~b~ c~~', '<s>a <s>b</s> c</s>'],
      ['~~a ~b~~ c~', '<s>a ~b</s> c~'],
      ['*a ~b* c~', '<em>a ~b</em> c~'],
      ['about ~5 and ~6', 'about ~5 and ~6'],
      ['\\~a~ `~b~`', '~a~ <code>~b~</code>'],
      ['[~a~](#x) ~<u>b</u>~', '<a href="#h-x"><s>a</s></a> <s><u>b</u></s>'],
    ];
    for (const [source, expected] of cases) assert.equal(html(source), `<p>${expected}</p>\n`, source);
  });

  test('a link to a long heading goes to that heading and not to one that starts in the same way', () => {
    const [one, two] = ['one', 'two'].map(end => `${'long '.repeat(200)}${end}`) as [string, string];
    const id = two.replaceAll(' ', '-');
    const { html } = renderMarkdown(`# ${one}\n\n# ${two}\n\n[x](#${id})`, { fileUrl: () => null });
    assert.deepEqual([...html.matchAll(/<h1 id="([^"]+)"/g)].map(m => m[1]), [`h-${one.replaceAll(' ', '-')}`, `h-${id}`]);
    assert.ok(html.includes(`href="#h-${id}"`));
  });

  test('a formula is part of the name of a heading and of the text for an image', () => {
    assert.match(html('# The $x^2$ rule\n\n[a](#the-x2-rule)'), /<h1 id="h-the-x2-rule">[^]*<a href="#h-the-x2-rule">/);
    assert.equal(html('![a `b` $c$ *d* ![e](x) <b>"\nf](pic.png)'), `<p><img src="${FILE_BASE}pic.png" alt="a b c d e &lt;b&gt;&quot;\nf" loading="lazy"></p>\n`);
  });

  test('a byte-order mark at the start is not part of the text', () => {
    assert.equal(html('\uFEFF# Title'), '<h1 id="h-title">Title</h1>\n');
    assert.equal(html('a\uFEFFb'), '<p>a\uFEFFb</p>\n');
  });

  test('a null character is shown as a replacement character, also in plain text', () => {
    assert.equal(html('a\0b'), '<p>a\uFFFDb</p>\n');
    const long = html('a\0b' + 'x'.repeat(MAX_MARKDOWN_CHARS));
    assert.ok(long.includes('a\uFFFDb') && !long.includes('\0'));
  });

  test('each command of KaTeX gives output that passes the final check', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const source = readFileSync(fileURLToPath(import.meta.resolve('katex')), 'utf8');
    const commands = new Set((source.match(/\\\\[a-zA-Z]+/g) ?? []).map(name => name.slice(1)));
    assert.ok(commands.size > 500, 'the commands were found');
    for (const command of commands) {
      for (const rest of ['', '{a}{b}', '{1em}{b}', '{red}{b}', '[x]{b}', '{matrix}a&b\\\\c\\end{matrix}']) {
        const result = html(`x $${command}${rest}$`);
        assert.ok(!result.includes('cannot be shown'), command + rest);
      }
    }
  });
});

describe('renderMarkdown: options', () => {
  test('a text that starts with www. is an address, as GFM defines it, and a file name is not', () => {
    const cases: [string, string[]][] = [
      ['Visit www.commonmark.org/help for more.', ['http://www.commonmark.org/help']],
      ['Visit www.commonmark.org.', ['http://www.commonmark.org']],
      ['www.google.com/search?q=Markup+(business)))', ['http://www.google.com/search?q=Markup+(business)']],
      ['(www.google.com/search?q=Markup+(business))', ['http://www.google.com/search?q=Markup+(business)']],
      ['www.google.com/search?q=(business))+ok', ['http://www.google.com/search?q=(business))+ok']],
      ['www.google.com/search?q=commonmark&hl=en', ['http://www.google.com/search?q=commonmark&hl=en']],
      ['www.google.com/search?q=commonmark&hl;', ['http://www.google.com/search?q=commonmark']],
      ['www.commonmark.org/he<lp', ['http://www.commonmark.org/he']],
      ['**www.example.com** _www.a.com_', ['http://www.example.com', 'http://www.a.com']],
      ['README.md example.com xwww.a.com /www.a.com www.a_b.com www. www..x `www.a.com`', []],
    ];
    for (const [source, expected] of cases) {
      const found: string[] = [];
      renderMarkdown(source, { fileUrl: () => null, outside: address => void found.push(address) });
      assert.deepEqual(found, expected, source);
    }
    const start = Date.now();
    for (const piece of ['www.a(', 'www.a;', 'www.a&b;', 'www.', '_www.a']) renderMarkdown(piece.repeat(100_000), { fileUrl: () => null });
    assert.ok(Date.now() - start < 5000, 'a hostile text takes little time');
  });

  test('without viewUrl, a link to a Markdown file is text and an address', () => {
    const result = renderMarkdown('[md](other.md)', { fileUrl: options.fileUrl });
    assert.equal(result.html, '<p><span class="link-text">md</span> <span class="address">(other.md)</span></p>\n');
  });

  test('idPrefix is put before each id and each fragment, and only safe characters of it are used', () => {
    const source = '# A b\n\n[go](#a-b) x[^1]\n\n[^1]: note';
    const result = renderMarkdown(source, { fileUrl: () => null, idPrefix: 'p2-"><script>' });
    assert.equal(
      result.html,
      '<h1 id="p2-scripth-a-b">A b</h1>\n' +
        '<p><a href="#p2-scripth-a-b">go</a> x<sup class="footnote-ref"><a href="#p2-scriptfn-1" id="p2-scriptfnref-1">[1]</a></sup></p>\n' +
        '<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n' +
        '<li id="p2-scriptfn-1" class="footnote-item"><p>note <a href="#p2-scriptfnref-1" class="footnote-backref">↩︎</a></p>\n</li>\n</ol>\n</section>\n',
    );
  });

  test('the caller gets the decoded relative path, and only for a relative path', () => {
    const asked: string[] = [];
    const record: MarkdownOptions = {
      fileUrl: path => {
        asked.push(`file ${path}`);
        return null;
      },
      viewUrl: path => {
        asked.push(`view ${path}`);
        return null;
      },
    };
    renderMarkdown('![a](../img/a%20b.png?v=2#x) ![b](https://evil.example/b.png) ![c](/c.png) ![d](//evil.example/d.png) [e](./docs/Guide.MD#x) [f](data.csv) [g](https://evil.example/g.md) <img src="h.png">', record);
    assert.deepEqual(asked, ['file ../img/a b.png', 'view ./docs/Guide.MD', 'file h.png']);
  });

  test('an address from the caller that is not an http address or a path is not used', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'https://files.test/a b', 'https://files.test/\\x', '', ' ']) {
      const result = renderMarkdown('![a](pic.png) [b](other.md)', { fileUrl: () => bad, viewUrl: () => bad });
      assert.equal(result.html, '<p><span class="image-link">a <span class="address">(pic.png)</span></span> <span class="link-text">b</span> <span class="address">(other.md)</span></p>\n', bad);
    }
    const relative = renderMarkdown('![a](pic.png) [b](other.md#x)', { fileUrl: () => '/files/1/pic.png', viewUrl: () => '../view/other.md' });
    assert.equal(relative.html, '<p><img src="/files/1/pic.png" alt="a" loading="lazy"> <a href="../view/other.md#h-x">b</a></p>\n');
  });

  test('a caller function that throws is the same as no file', () => {
    const fail = (): string => {
      throw new Error('no');
    };
    const result = renderMarkdown('![a](pic.png) [b](other.md)', { fileUrl: fail, viewUrl: fail });
    assert.equal(result.html, '<p><span class="image-link">a <span class="address">(pic.png)</span></span> <span class="link-text">b</span> <span class="address">(other.md)</span></p>\n');
  });
});

describe('renderMarkdown: bounds', () => {
  test('a source over the limit is shown as plain text', () => {
    const source = '<script>alert(1)</script>\n' + 'a'.repeat(MAX_MARKDOWN_CHARS);
    const result = renderMarkdown(source, options);
    assert.equal(result.hasMermaid, false);
    assert.ok(result.html.startsWith('<p class="note">This document is too large to show with its layout. This is its text.</p>\n<pre class="plain">\n&lt;script&gt;alert(1)&lt;/script&gt;\naaa'));
    assertSafe(result.html, 'large source');
  });

  test('a formula over the limit and a formula with very deep nesting are shown as their source', () => {
    const long = `$${'x+'.repeat(6000)}x$`;
    assert.equal(renderMarkdown(long, options).html, `<p><code class="math-source">${long}</code></p>\n`);
    const deep = `$${'{'.repeat(4000)}x${'}'.repeat(4000)}$`;
    const result = renderMarkdown(deep, options);
    assert.ok(result.html.includes('<code class="math-source">$') || result.html.includes('class="katex'), 'the formula is rendered or shown as source');
    assertSafe(result.html, 'deep formula');
  });

  test('sources made to take a long time are done in a short time', () => {
    const sources: Record<string, string> = {
      'many $$ lines with no end': '$$x\n'.repeat(60_000),
      'many $$ lines with no end in a list': '- a\n' + '  $$x\n'.repeat(40_000),
      'many open tags': '<u>'.repeat(60_000),
      'many less-than signs': '<'.repeat(200_000),
      'many starts of comments': '<!--'.repeat(60_000),
      'many starts of comments in a paragraph': 'x ' + '<!--'.repeat(60_000),
      'many starts of declarations': '<!x'.repeat(60_000),
      'many starts of processing instructions': '<?'.repeat(60_000),
      'many starts of CDATA sections': 'x <![CDATA['.repeat(30_000),
      'many starts of quoted values': '<u a="'.repeat(50_000),
      'many characters that start a character reference': '<details>\n' + '&'.repeat(200_000),
      'a long tag with no end': '<u ' + 'a="b" '.repeat(40_000),
      'many attributes with spaces': '<img src=pic.png ' + 'a   =   b   '.repeat(20_000) + '>',
      'many dollar signs': '$a '.repeat(80_000),
      'many open links': '['.repeat(50_000),
      'deep quotes': '> '.repeat(5_000) + 'x',
      'deep lists': Array.from({ length: 400 }, (_, i) => ' '.repeat(i * 2) + '- x').join('\n'),
      'many footnote references': '[^1]'.repeat(20_000) + '\n\n[^1]: x',
      'many formulas': '$x$ '.repeat(5_000),
      'many headings with one name': '# a\n'.repeat(200_000),
      'many addresses': 'https://a.example/ a@b.example '.repeat(15_000),
      'a table with many columns': `|${'a|'.repeat(20_000)}\n|${'-|'.repeat(20_000)}\n|${'b|'.repeat(20_000)}`,
      'many emphasis marks': '*a **b '.repeat(20_000),
    };
    for (const [name, source] of Object.entries(sources)) {
      const start = performance.now();
      const result = renderMarkdown(source, options);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 10_000, `${name}: ${Math.round(elapsed)} ms`);
      assert.equal(typeof result.html, 'string', name);
    }
  });

  test('no text is left out without a word: with too many levels, the document is plain text with a note', () => {
    const list = (levels: number) => Array.from({ length: levels }, (_, i) => `${'  '.repeat(i)}- item${i}end`).join('\n');
    const note = '<p class="note">This document cannot be shown with its layout. This is its text.</p>';
    const deepest = renderMarkdown(list(49), options).html;
    assert.ok(deepest.startsWith('<ul>') && deepest.includes('item48end'));
    const sources = [list(50), list(55), list(100), `${'>'.repeat(100)} item0end`, `a\n\n[^1]: ${'> '.repeat(120)}item0end\n\nb[^1]`];
    for (const source of sources) {
      const { html } = renderMarkdown(source, options);
      assert.ok(html.startsWith(note), source.slice(0, 40));
      for (const item of source.match(/item\d+end/g)!) assert.ok(html.includes(item), item);
      assertSafe(html, 'deep blocks');
    }
    const quotes = renderMarkdown(`${'>'.repeat(99)} the text`, options).html;
    assert.ok(quotes.startsWith('<blockquote>') && quotes.includes('the text'));
    // Deep marks in one line stay as text.
    const marks = renderMarkdown(`${'*a **b '.repeat(150)}end${'** *'.repeat(150)} ${'['.repeat(150)}last${']'.repeat(150)}`, options).html;
    assert.ok(marks.includes('end') && marks.includes('last'));
  });

  test('more formulas than the limit: the rest are shown as their source', () => {
    const result = renderMarkdown('$x$ '.repeat(2100), options);
    assert.equal(result.html.split('<span class="katex">').length - 1, 2000);
    assert.equal(result.html.split('<code class="math-source">$x$</code>').length - 1, 100);
  });

  test('an address or a title that is used many times does not make a large output', () => {
    const long = 'y'.repeat(25_000);
    const sources: Record<string, string> = {
      'links to a file': `[a]: x${long}\n\n${'[a]'.repeat(8_000)}`,
      'links to another site': `[a]: https://a.example/${long}\n\n${'[a]'.repeat(8_000)}`,
      'links to a Markdown file': `[a]: ${long}.md\n\n${'[a]'.repeat(8_000)}`,
      'images': `[a]: ${long}.png\n\n${'![a]'.repeat(6_000)}`,
      'titles of images': `[a]: pic.png "${long}"\n\n${'![a]'.repeat(6_000)}`,
    };
    for (const [name, source] of Object.entries(sources)) {
      const { html } = renderMarkdown(source, { fileUrl: path => FILE_BASE + path, viewUrl: path => VIEW_BASE + path });
      assert.ok(html.length < 200_000, `${name}: ${html.length} characters`);
      assert.match(html, /^<p class="note">This document cannot be shown with its layout\. This is its text\.<\/p>\n<pre class="plain">/, name);
    }
    // Many short links are an ordinary document.
    const many = renderMarkdown('![a](pic.png) [b](other.md)\n'.repeat(5_000), options);
    assert.equal(many.html.split('<img ').length - 1, 5_000);
    assertSafe(many.html, 'many links');
  });

  test('a formula writes nothing to the console of the home', t => {
    const calls: unknown[][] = [];
    for (const method of ['log', 'error', 'warn', 'info'] as const) t.mock.method(console, method, (...args: unknown[]) => void calls.push(args));
    const { html } = renderMarkdown(String.raw`$a\message{forged line}b$ $a\errmessage{forged line}b$ $a\show\frac b$ $\show$ $\message$ $\unknown é$ $\let\m\message\m{x}$`, options);
    t.mock.restoreAll();
    assert.deepEqual(calls, []);
    assert.equal(html.split('<mi>a</mi><mi>b</mi>').length - 1, 3);
    assertSafe(html, 'messages');
  });

  test('a value that is not a string gives an empty document', () => {
    assert.deepEqual(renderMarkdown(undefined as unknown as string, options), { html: '', hasMermaid: false });
  });
});

describe('markdownHtmlProblem: the check on the final output', () => {
  const addresses = new Set(['https://files.test/v1/pic.png', 'https://files.test/view/other.md']);
  const refused: [string, string][] = [
    ['a script', '<p>x</p><script>alert(1)</script>'],
    ['an event handler', '<p onclick="alert(1)">x</p>'],
    ['an event handler on an allowed raw element', '<u onclick="alert(1)">x</u>'],
    ['a style', '<p style="position:fixed">x</p>'],
    ['a link to another site', '<a href="https://evil.example/">x</a>'],
    ['a script link', '<a href="javascript:alert(1)">x</a>'],
    ['an image from another site', '<img src="https://evil.example/x.png" alt="">'],
    ['an image with srcset', '<img src="https://files.test/v1/pic.png" srcset="https://evil.example/x.png 2x" alt="">'],
    ['an iframe', '<iframe src="https://files.test/v1/pic.png"></iframe>'],
    ['a form', '<form><input type="checkbox" disabled></form>'],
    ['an input that is not a disabled box', '<input type="text">'],
    ['inline SVG', '<svg><circle r="1"></circle></svg>'],
    ['a comment', '<p>x</p><!-- c -->'],
    ['MathML that can hold HTML', '<math><annotation-xml encoding="text/html"><b>x</b></annotation-xml></math>'],
    ['HTML inside MathML text', '<math><mtext><img src="https://files.test/v1/pic.png" alt=""></mtext></math>'],
    ['a link in MathML', '<math><mrow href="https://evil.example/"><mi>x</mi></mrow></math>'],
    ['a style with an address in MathML', '<math><mpadded style="background:url(https://evil.example/x)"><mi>x</mi></mpadded></math>'],
    ['an id that could take the place of a name in the page', '<h1 id="x y">a</h1>'],
    ['a class with markup characters', '<p class="a&quot;b">x</p>'],
  ];
  for (const [name, html] of refused) {
    test(`refuses ${name}`, () => {
      assert.equal(typeof markdownHtmlProblem(html, addresses), 'string');
    });
  }

  test('accepts what the renderer writes', () => {
    const html = '<h1 id="h-a">A</h1><p><a href="#h-a">x</a> <a href="https://files.test/view/other.md">y</a> <img src="https://files.test/v1/pic.png" alt="&lt;b&gt;" loading="lazy"></p>';
    assert.equal(markdownHtmlProblem(html, addresses), null);
  });

  test('refuses an address the renderer did not get from the caller', () => {
    assert.equal(typeof markdownHtmlProblem('<img src="https://files.test/v1/pic.png" alt="">', new Set()), 'string');
  });
});
