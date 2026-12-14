// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Draws each Mermaid source in a viewer document (specification: "How to show
// an artifact", rules for each format). It runs inside the sandboxed frame,
// after mermaid.min.js. The source is artifact content and is hostile:
//
// - Mermaid runs with the strict security level and without HTML labels.
// - Configuration in the source is ignored: front matter and `%%{...}%%`
//   directives are removed before Mermaid gets the text, and each
//   configuration key is also marked as one that only this script can set.
// - Each HTML label that a diagram has all the same is removed from its SVG.
// - The SVG that Mermaid makes never enters this document as markup. It is
//   shown through an `img` element, where a browser runs no script, follows no
//   link and loads nothing. That is how click actions and links are off.
// - When anything fails, the source stays on the page as text.
//
// Without HTML labels, Mermaid shows most of its own character codes as HTML
// source (`#quot;` as `&quot;`) and drops parts of a label that it reads as
// Markdown (the text of a link, for example). So Mermaid never sees these
// characters: it gets a stand-in for each one, which is a letter to it, and the
// text of the finished picture gets the characters back. See `standIns`.
(function () {
  'use strict';

  var MAX_SOURCE_CHARS = 50000;
  var MAX_EDGES = 500;

  // The two patterns Mermaid 12 uses to find directives (src/diagram-api/regexes.ts
  // and src/utils.ts). The end mark `}%%` is optional there, so it is optional here.
  var DIRECTIVE = /%{2}{\s*(?:(\w+)\s*:|(\w+))\s*(?:(\w+)|((?:(?!}%{2}).|\r?\n)*))?\s*(?:}%{2})?/gi;
  var DIRECTIVE_WITHOUT_OPEN = /\s*(?:(\w+)(?=:):|(\w+))\s*(?:(\w+)|((?:(?!}%{2}).|\r?\n)*))?\s*(?:}%{2})?/;
  // Mermaid removes this kind of comment before it looks for directives, and
  // that can join two harmless pieces into a directive. Remove it here first.
  var COMMENT_BEFORE_END_MARK = new RegExp('[%]{2}(?![{]' + DIRECTIVE_WITHOUT_OPEN.source + ')(?=[}][%]{2}).*\\n', 'gi');

  function isLineBreak(ch) {
    return ch === '\n' || ch === '\r';
  }

  function isSpace(ch) {
    return ch !== undefined && /\s/.test(ch);
  }

  function lastLineBreakInSpaces(text, from) {
    var index = -1;
    for (var i = from; i < text.length && isSpace(text[i]); i++) {
      if (isLineBreak(text[i])) index = i;
    }
    return index;
  }

  // Front matter as Mermaid 12 finds it (matchFrontMatter in src/diagram-api/regexes.ts),
  // step for step: this script must remove exactly what Mermaid would read.
  function frontMatter(text) {
    var cursor = 0;
    while (cursor < text.length && isSpace(text[cursor]) && !isLineBreak(text[cursor])) cursor++;
    var indent = text.slice(0, cursor);
    if (!text.startsWith('---', cursor)) return null;
    var openingEnds = [];
    for (var i = cursor + 3; i < text.length && isSpace(text[i]); i++) {
      if (isLineBreak(text[i])) openingEnds.push(i);
    }
    if (openingEnds.length === 0) return null;
    var fence = indent + '---';
    function closingEnd(at) {
      return isLineBreak(text[at]) && text.startsWith(fence, at + 1) ? lastLineBreakInSpaces(text, at + 1 + fence.length) : -1;
    }
    var lastClosing = -1;
    for (var j = openingEnds[0] + 1; j < text.length; j++) {
      if (closingEnd(j) !== -1) lastClosing = j;
    }
    if (lastClosing === -1) return null;
    var openingEnd = openingEnds[0];
    for (var k = 0; k < openingEnds.length; k++) {
      if (openingEnds[k] < lastClosing) openingEnd = openingEnds[k];
    }
    var bodyStart = openingEnd + 1;
    for (var m = bodyStart; m <= lastClosing; m++) {
      var end = closingEnd(m);
      if (end !== -1) return { body: text.slice(bodyStart, m), length: end + 1 };
    }
    return null;
  }

  // The title is the one part of front matter that is not configuration. Take
  // it only when it is a plain or a simply quoted value on one line.
  function plainTitle(body) {
    var match = /^title:[ \t]*(.*)$/m.exec(body);
    if (!match) return null;
    var value = match[1].trim();
    var quoted = /^"([^"\\]*)"$/.exec(value) || /^'([^']*)'$/.exec(value);
    if (quoted) value = quoted[1];
    else if (!/^[^\s&*!|>'"%@`#{}[\],?:-][^#]*$/.test(value) || value.indexOf(': ') >= 0) return null;
    if (value === '' || value.length > 200 || value.indexOf('%%') >= 0) return null;
    return value;
  }

  // A character code of Mermaid: `#quot;`, `#9829;`.
  var CODE = /#(\w+);/g;
  // In a statement that sets a style, `fill:#333;` is a color and not a code.
  var COLOR_BEFORE = /(?:^|[;\n])\s*(?:style|linkStyle|classDef)\s[^;\n"]*:[^\s;"]*$/;
  // The diagrams in which Mermaid reads each label as Markdown. In each other one, only a label in "`...`" is Markdown.
  var MARKDOWN_DIAGRAM = /^(?:[^\S\n]*(?:%%[^\n]*)?\n)*[^\S\n]*(stateDiagram|erDiagram|mindmap|kanban|requirement|classDiagram)/;
  // The marks of Markdown whose text Mermaid drops without HTML labels: a strikethrough, code, a link or an image, an
  // address, an email address, and a character after a backslash. Emphasis is not here, because Mermaid shows it.
  var DROPPED = /~|`|\](?=\()|:(?=\/\/)|@(?=[\w-]+\.\w)|\bwww\.(?=\w)|\\[!#$%&'*+,.:;<=>?@^_{|}~\\-]/gi;

  // The character of a code, as HTML defines it. Null for a name that HTML does not have. The template is inert, and
  // a code is only letters, digits and `_`, so this makes no element.
  function characterOf(code) {
    var template = document.createElement('template');
    template.innerHTML = '&' + (/^\d+$/.test(code) ? '#' : '') + code + ';';
    var text = template.content.textContent;
    // A longer text is a name that HTML does not have, after a shorter one that it has (`&ampx;`).
    if (text === '' || Array.from(text).length > 2) return null;
    // An SVG image is XML, which cannot have these characters.
    return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd');
  }

  // Puts one character for private use, which is not in the source, in the place of each character that Mermaid would
  // show incorrectly. `back` gives the characters back, for a text node of the picture: the result is text, and nothing
  // parses it again. Null when there are more different characters than stand-ins.
  function standIns(source) {
    var taken = Object.create(null);
    var characters = Object.create(null);
    var codes = Object.create(null);
    var next = 0xe000;
    var full = false;
    function standIn(character) {
      if (taken[character]) return taken[character];
      while (next <= 0xf8ff && source.indexOf(String.fromCharCode(next)) >= 0) next++;
      if (next > 0xf8ff) {
        full = true;
        return character;
      }
      var own = String.fromCharCode(next++);
      characters[own] = character;
      return (taken[character] = own);
    }
    function marks(text) {
      return text.replace(DROPPED, function (mark) {
        return Array.from(mark).map(function (ch) { return /[a-z]/i.test(ch) ? ch : standIn(ch); }).join('');
      });
    }

    // The backticks at the ends of a label in "`...`" stay.
    function marksOf(part) {
      return part.split(/("`|`")/).map(function (piece, index) { return index % 2 ? piece : marks(piece); }).join('');
    }
    // In a class diagram, `~` and the backtick are also part of a name (`List~int~`). A label is in quotes or after a colon.
    function classLine(line) {
      var colon = line.search(/:\s/);
      var label = colon < 0 ? line.length : colon;
      return line.slice(0, label).replace(/"[^"]*"/g, marksOf) + line.slice(label)
        .replace(/(^|[^\w~])~~(?=[^\s~])(.{0,400}?[^\s~])~~(?!~)/g, function (_all, before, struck) {
          return before + marks('~~') + struck + marks('~~');
        })
        .replace(/"[^"]*"|[^~"]+/g, marksOf);
    }

    var text = source.replace(CODE, function (all, code, at) {
      if (COLOR_BEFORE.test(source.slice(Math.max(0, at - 200), at))) return all;
      if (!(code in codes)) codes[code] = characterOf(code);
      return codes[code] === null ? all : standIn(codes[code]);
    });
    // A label in "`...`" is Markdown in each diagram. The marks at its two ends stay.
    text = text.replace(/"`([^`"]*)`"/g, function (_all, label) {
      return '"`' + marks(label) + '`"';
    });
    var kind = MARKDOWN_DIAGRAM.exec(text);
    if (kind) text = text.split('\n').map(kind[1] === 'classDiagram' ? classLine : marksOf).join('\n');
    if (full) return null;
    return {
      text: text,
      back: function (shown) {
        return shown.replace(/[\ue000-\uf8ff]/g, function (ch) { return characters[ch] || ch; });
      },
    };
  }

  // What Mermaid gets: a text with no front matter of the source and no directive, and the function that gives the
  // characters of the labels back. Null when the source cannot be made free of them.
  function prepare(source) {
    // The time of the patterns below grows with the square of the length of a
    // hostile source: this limit is on the source, before any work on it.
    if (source.length > MAX_SOURCE_CHARS) return null;
    var text = source.replace(/\r\n?/g, '\n');
    var title = null;
    for (var round = 0; ; round++) {
      var matter = frontMatter(text);
      if (!matter) break;
      if (round === 0) title = plainTitle(matter.body);
      if (round > 100) return null;
      text = text.slice(matter.length);
    }
    for (var pass = 0; ; pass++) {
      var before = text;
      text = text.replace(COMMENT_BEFORE_END_MARK, '').replace(DIRECTIVE, '');
      if (text === before) break;
      if (pass > 100) return null;
    }
    // The text now starts either with front matter that this script wrote or
    // with a line break. In both cases Mermaid reads no front matter of the source.
    var labels = standIns(text);
    if (labels === null) return null;
    return { text: (title === null ? '\n' : '---\ntitle: ' + JSON.stringify(title) + '\n---\n\n') + labels.text, back: labels.back };
  }

  function configuration(mermaid) {
    var dark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var config = {
      startOnLoad: false,
      securityLevel: 'strict',
      htmlLabels: false,
      theme: dark ? 'dark' : 'default',
      maxTextSize: MAX_SOURCE_CHARS,
      maxEdges: MAX_EDGES,
      suppressErrorRendering: true,
      logLevel: 'fatal',
      legacyMathML: false,
      forceLegacyMathML: false,
      // These two diagrams put their text in HTML unless they are told not to, whatever `htmlLabels` says.
      journey: { textPlacement: 'tspan' },
      sequence: { textPlacement: 'tspan' },
    };
    // Mermaid drops each key in `secure` from a directive and from front
    // matter, at every depth. With all keys in the list, configuration in a
    // source has no effect even if a directive gets past `prepare`.
    var secure = ['secure', 'theme', 'themeVariables', 'themeCSS', 'look', 'layout', 'fontFamily', 'altFontFamily', 'fontSize',
      'darkMode', 'wrap', 'markdownAutoWrap', 'arrowMarkerAbsolute', 'deterministicIds', 'deterministicIDSeed',
      'dompurifyConfig', 'elk', 'handDrawnSeed', 'config'];
    var defaults = mermaid.mermaidAPI && mermaid.mermaidAPI.defaultConfig;
    var names = Object.keys(config).concat(defaults ? Object.keys(defaults) : []);
    for (var i = 0; i < names.length; i++) {
      if (secure.indexOf(names[i]) < 0) secure.push(names[i]);
    }
    config.secure = secure;
    return config;
  }

  // The SVG text as an address for an `img` element. The text is parsed in a
  // template (inert: nothing in it runs or loads) and written again as XML,
  // because an SVG image must be well-formed XML and the text from Mermaid is HTML.
  function imageAddress(svgText, back) {
    var template = document.createElement('template');
    template.innerHTML = svgText;
    var svg = template.content.querySelector('svg');
    if (!svg) return null;

    // The configuration above asks for no HTML labels. Some diagrams make one all the same, so each goes here.
    // Next to it, Mermaid puts the same text as SVG for a reader that has no HTML, and that text stays.
    var remove = svg.querySelectorAll('script, foreignObject');
    for (var i = 0; i < remove.length; i++) remove[i].remove();
    var links = svg.querySelectorAll('a');
    for (var j = 0; j < links.length; j++) {
      links[j].removeAttribute('href');
      links[j].removeAttribute('xlink:href');
    }
    var all = svg.querySelectorAll('*');
    for (var k = 0; k < all.length; k++) {
      var attrs = all[k].attributes;
      for (var a = attrs.length - 1; a >= 0; a--) {
        if (/^on/i.test(attrs[a].name)) all[k].removeAttribute(attrs[a].name);
      }
      // Only the text of the labels gets its characters back, and no style and no attribute.
      var children = /^style$/i.test(all[k].localName) ? [] : all[k].childNodes;
      for (var c = 0; c < children.length; c++) {
        if (children[c].nodeType === 3) children[c].data = back(children[c].data);
      }
    }

    // Mermaid sets the width to 100%. An image needs a size of its own.
    var box = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    var width = box.length === 4 && box[2] > 0 && isFinite(box[2]) ? box[2] : 0;
    var height = box.length === 4 && box[3] > 0 && isFinite(box[3]) ? box[3] : 0;
    if (width > 0 && height > 0) {
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      svg.style.maxWidth = '';
    }
    var xml = new XMLSerializer().serializeToString(svg);
    return { address: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml), width: width, height: height };
  }

  function failed(block) {
    if (block.getAttribute('data-diagram-state') === 'failed') return;
    block.setAttribute('data-diagram-state', 'failed');
    block.hidden = false;
    var note = document.createElement('p');
    note.className = 'note';
    note.textContent = 'This diagram cannot be drawn. This is its source.';
    block.parentNode.insertBefore(note, block);
  }

  function show(block, svgText, back) {
    var image = imageAddress(svgText, back);
    if (!image) return failed(block);
    var figure = document.createElement('div');
    figure.className = 'diagram-figure';
    var img = document.createElement('img');
    img.alt = 'Diagram';
    if (image.width > 0) {
      img.width = Math.round(image.width);
      img.height = Math.round(image.height);
    }
    img.addEventListener('load', function () {
      block.hidden = true;
      block.setAttribute('data-diagram-state', 'drawn');
    });
    img.addEventListener('error', function () {
      figure.remove();
      failed(block);
    });
    figure.appendChild(img);
    block.parentNode.insertBefore(figure, block);
    img.src = image.address;
  }

  function run() {
    var blocks = Array.prototype.slice.call(document.querySelectorAll('pre[data-diagram="mermaid"]'));
    if (blocks.length === 0) return;
    // `window.mermaid` is read one time, and only a real Mermaid object is used.
    var mermaid = window.mermaid;
    if (!mermaid || typeof mermaid.initialize !== 'function' || typeof mermaid.render !== 'function') {
      blocks.forEach(failed);
      return;
    }
    try {
      mermaid.initialize(configuration(mermaid));
    } catch (error) {
      blocks.forEach(failed);
      return;
    }
    // One at a time: Mermaid keeps the configuration of the diagram it draws in one place.
    var chain = Promise.resolve();
    blocks.forEach(function (block, index) {
      chain = chain.then(function () {
        var source = prepare(block.textContent || '');
        if (source === null) return failed(block);
        return mermaid.render('viewer-diagram-' + index, source.text).then(
          function (result) {
            // `result.bindFunctions` is never called: it is what attaches click actions.
            show(block, String(result.svg), source.back);
          },
          function () {
            failed(block);
          },
        );
      }).catch(function () {
        failed(block);
      });
    });
  }

  // Set before the `load` event, at which Mermaid would draw each element with
  // the class `mermaid` under its default configuration.
  if (window.mermaid && typeof window.mermaid === 'object') {
    try {
      window.mermaid.startOnLoad = false;
    } catch (error) {
      // Not a Mermaid object. `run` reports that.
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();
