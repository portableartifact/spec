// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The pages for people: the page at an artifact's address, which shows the
// artifact in a sandboxed frame beside its history, the sign-in pages, and a
// few small others.
//
// No markup from an artifact is ever in one of these pages: the content is
// only in the frame, from the files origin. Titles, names, paths and messages
// are written by users and assistants, so every value is escaped. The only
// scripts are the two constants that run beside the frame (HOST_SCRIPT of the
// page runtime, and DECK_SCRIPT), and the policy of the page permits no other.

import { createHash } from 'node:crypto';
import { FRAME_SANDBOX, SLIDE_MESSAGE } from './frame.ts';
import type { FrameView } from './frame.ts';
import { SCOPE_READ, SCOPE_WRITE } from './oauth.ts';
import type { SignInView } from './oauth.ts';
import { HOST_SCRIPT, hostSettingsBlock } from './runtime.ts';
import type { Caller, HistoryPage } from './home.ts';
import type { FileEntry, VersionRecord } from './store.ts';
import { SPEC_VERSION } from './version.ts';

export const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';

const esc = (value: unknown): string =>
  String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

const when = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f5f2; --panel: #ffffff; --ink: #1c1b19; --soft: #6b6862; --line: #dddad3; --accent: #1f5fbf; --warn-bg: #fff4d6; --warn-ink: #6b4a00; --ok: #1a7f4b; --bad: #b3261e; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #151514; --panel: #1e1e1c; --ink: #ecebe7; --soft: #a19e96; --line: #33322f; --accent: #8ab4ff; --warn-bg: #3a2f10; --warn-ink: #f2d58a; --ok: #6fd3a0; --bad: #ff8a80; }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; display: flex; flex-direction: column; }
a { color: var(--accent); }
code { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; }
header { padding: 12px 20px; border-bottom: 1px solid var(--line); background: var(--panel); display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 16px; }
header h1 { font-size: 17px; margin: 0; font-weight: 650; }
header .meta { color: var(--soft); }
.person { display: flex; gap: 10px; align-items: baseline; }
header .person { margin-left: auto; }
.dev { background: var(--warn-bg); color: var(--warn-ink); border-radius: 999px; padding: 2px 10px; font-size: 12px; }
.note { background: var(--warn-bg); color: var(--warn-ink); padding: 8px 20px; font-size: 13px; }
main { flex: 1; min-height: 0; display: flex; }
.plain { font: inherit; color: var(--accent); background: none; border: 0; padding: 0; text-decoration: underline; cursor: pointer; }
.frame { flex: 1; min-width: 0; padding: 16px; display: flex; }
.artifact { flex: 1; min-width: 0; margin: 0; display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; background: var(--panel); }
.artifact figcaption, .deckbar { flex: none; display: flex; flex-wrap: wrap; gap: 2px 12px; align-items: baseline; padding: 6px 12px; font-size: 12px; color: var(--soft); }
.artifact figcaption { border-bottom: 1px solid var(--line); }
.artifact figcaption a { margin-left: auto; }
/* Canvas follows the color scheme. A page in the same scheme that sets no background shows this one. */
.artifact iframe { flex: 1; min-height: 0; width: 100%; border: 0; background: Canvas; }
.artifact .stage { flex: 1; min-height: 0; position: relative; overflow: hidden; background: #000; }
.artifact .stage iframe { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.deckbar { border-top: 1px solid var(--line); justify-content: center; align-items: center; }
.deckbar button { font: inherit; color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 4px 12px; cursor: pointer; }
.deckbar button:disabled { opacity: .45; cursor: default; }
.deckbar output { min-width: 6em; text-align: center; font-variant-numeric: tabular-nums; }
aside { width: 340px; flex: none; border-left: 1px solid var(--line); background: var(--panel); overflow-y: auto; padding: 16px 18px 24px; }
aside h2 { font-size: 12px; letter-spacing: .06em; text-transform: uppercase; color: var(--soft); margin: 0 0 10px; font-weight: 600; }
ol { list-style: none; margin: 0 0 24px; padding: 0; }
li { border-left: 2px solid var(--line); padding: 0 0 16px 14px; position: relative; }
li::before { content: ""; position: absolute; left: -6px; top: 5px; width: 10px; height: 10px; border-radius: 50%; background: var(--panel); border: 2px solid var(--soft); }
li.shown::before { background: var(--accent); border-color: var(--accent); }
li:last-child { border-left-color: transparent; }
.v { display: flex; gap: 8px; align-items: baseline; }
.v a { font-weight: 650; text-decoration: none; }
.v .tag { font-size: 11px; color: var(--soft); border: 1px solid var(--line); border-radius: 999px; padding: 0 7px; }
.v time { margin-left: auto; color: var(--soft); font-size: 12px; }
.msg { margin: 2px 0 4px; }
.who { color: var(--soft); font-size: 13px; }
.who b { color: var(--ink); font-weight: 600; }
.agent { white-space: nowrap; }
.agent.verified { color: var(--ok); }
.agent.unverified { font-style: italic; }
.paths { color: var(--soft); font-size: 12px; margin-top: 2px; }
/* The messages of the host script are light in each color scheme. */
.pa-runtime-notice { color-scheme: light; --accent: #1f5fbf; }
.part { margin: 0 0 24px; }
.files { list-style: none; margin: 0; padding: 0; }
.files li { border: 0; padding: 0 0 6px; display: flex; gap: 10px; align-items: baseline; }
.files li::before { display: none; }
.files .size { margin-left: auto; color: var(--soft); font-size: 12px; white-space: nowrap; }
.part p, .connect p { margin: 0 0 8px; color: var(--soft); font-size: 13px; }
.box { max-width: 560px; margin: 12vh auto; padding: 0 24px; }
.box h1 { font-size: 22px; }
.box p { color: var(--soft); }
.signin { max-width: 520px; margin: 7vh auto; padding: 0 24px 40px; }
.signin h1 { font-size: 22px; margin: 0 0 6px; }
.signin p { margin: 0 0 12px; }
.signin .soft { color: var(--soft); font-size: 13px; }
.signin .dest { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 14px 16px; margin: 16px 0; }
.signin .dest .label { color: var(--soft); font-size: 12px; letter-spacing: .06em; text-transform: uppercase; margin: 0 0 2px; }
.signin .dest .host { font: 600 20px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; margin: 0 0 6px; }
.signin .warn { background: var(--warn-bg); color: var(--warn-ink); border-radius: 8px; padding: 8px 12px; font-size: 13px; }
.signin fieldset { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 6px 16px 10px; margin: 16px 0; }
.signin legend { color: var(--soft); font-size: 12px; letter-spacing: .06em; text-transform: uppercase; padding: 0 6px; }
.signin label.user { display: flex; gap: 10px; align-items: baseline; padding: 7px 0; cursor: pointer; }
.signin label.user .role { color: var(--soft); font-size: 12px; margin-left: auto; }
.signin label.field { display: block; margin: 16px 0; font-size: 13px; color: var(--soft); }
.signin input[type=password] { display: block; width: 100%; margin-top: 4px; padding: 8px 10px; font: inherit; color: var(--ink); background: var(--panel); border: 1px solid var(--line); border-radius: 8px; }
.signin .actions { display: flex; gap: 10px; }
.signin button { font: inherit; font-weight: 600; padding: 9px 18px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--ink); cursor: pointer; }
.signin button.go { background: var(--accent); border-color: var(--accent); color: var(--bg); }
.signin .problem { color: var(--bad); font-weight: 600; }
.signin .dest p:last-child { margin-bottom: 0; }
.wide { max-width: 860px; margin: 5vh auto; padding: 0 24px 40px; }
.wide h1 { font-size: 22px; margin: 0 0 6px; }
.wide .soft { color: var(--soft); }
.wide table { width: 100%; border-collapse: collapse; margin: 16px 0; table-layout: fixed; }
.wide th, .wide td { text-align: left; vertical-align: top; padding: 8px 10px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.wide th { color: var(--soft); font-size: 12px; font-weight: 600; }
.wide th:first-child { width: 30%; }
.wide pre { margin: 0; max-height: 240px; overflow: auto; white-space: pre-wrap; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
.wide form.clear { border: 1px solid var(--line); border-radius: 10px; background: var(--panel); padding: 14px 16px; margin-top: 24px; }
.wide form.clear p { margin: 0 0 10px; }
.wide form.clear button { font: inherit; font-weight: 600; margin-top: 12px; padding: 8px 16px; border-radius: 8px; border: 1px solid var(--bad); background: none; color: var(--bad); cursor: pointer; display: block; }
@media (max-width: 820px) {
  body { height: auto; }
  main { flex: none; flex-direction: column; }
  .frame { flex: none; height: 75vh; padding: 10px; }
  aside { flex: none; width: auto; border-left: 0; border-top: 1px solid var(--line); }
  header .person { margin-left: 0; }
}
`;

function shell(title: string, head: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
${head}<style>${STYLE}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

function agentLabel(record: VersionRecord): string {
  const agent = record.author.agent;
  if (!agent) return '';
  const name = esc(agent.client) + (agent.model ? ` (${esc(agent.model)})` : '');
  // Verified and unverified labels are shown differently: an unverified one is
  // only what the client said about itself.
  return agent.verified
    ? ` using <span class="agent verified" title="This home established the assistant's identity itself.">${name} ✓</span>`
    : ` using <span class="agent unverified" title="Unverified: this is what the assistant said about itself.">${name}</span> <span title="Unverified: this is what the assistant said about itself.">(unverified)</span>`;
}

/**
 * Runs beside the frame of a deck: the host supplies the navigation and the
 * scale (specification: "Kinds", slides). The frame has exactly the size of one
 * slide, the slides are one below the other with no space between them, and
 * each has an `id`. A message with that `id` goes to SLIDE_SCRIPT, the code of
 * this home in the document of the deck, which scrolls to the slide. The address
 * of the frame does not change: some browsers give a load event for that.
 */
export const DECK_SCRIPT = String.raw`(function () {
  'use strict';
  function start() {
    var deck = JSON.parse(document.getElementById('pa-deck').textContent);
    var frame = document.getElementById('artifact');
    var stage = document.getElementById('stage');
    var previous = document.getElementById('deck-previous');
    var next = document.getElementById('deck-next');
    var count = document.getElementById('deck-count');
    var at = 0;
    var loaded = false;
    var waiting = 0;
    function fit() {
      var scale = Math.min(stage.clientWidth / deck.width, stage.clientHeight / deck.height);
      frame.style.width = deck.width + 'px';
      frame.style.height = deck.height + 'px';
      frame.style.transform = 'translate(' + (stage.clientWidth - deck.width * scale) / 2 + 'px,' + (stage.clientHeight - deck.height * scale) / 2 + 'px) scale(' + scale + ')';
    }
    function label() {
      count.textContent = 'Slide ' + (at + 1) + ' of ' + deck.slides.length;
      previous.disabled = at === 0;
      next.disabled = at === deck.slides.length - 1;
    }
    function show(wanted) {
      at = Math.max(0, Math.min(deck.slides.length - 1, wanted));
      clearTimeout(waiting);
      // No answer: a link in the deck can have brought a different file of the artifact into the frame. The deck comes back.
      waiting = setTimeout(function () {
        if (!loaded) return;
        loaded = false;
        frame.contentWindow.location.replace(deck.src);
      }, 1000);
      send();
      label();
    }
    function send() {
      // The frame has no origin, which no target origin can name. The message tells only which slide to show.
      frame.contentWindow.postMessage({ '${SLIDE_MESSAGE}': deck.slides[at] }, '*');
    }
    window.addEventListener('message', function (event) {
      if (event.source === frame.contentWindow && event.data && event.data['${SLIDE_MESSAGE}'] === deck.slides[at]) clearTimeout(waiting);
    });
    // The person can select a slide before the document is there, and a document that loads again starts at the first one.
    frame.addEventListener('load', function () {
      loaded = true;
      if (at > 0) send();
    });
    previous.addEventListener('click', function () { show(at - 1); });
    next.addEventListener('click', function () { show(at + 1); });
    document.addEventListener('keydown', function (event) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') show(at + 1);
      else if (event.key === 'ArrowLeft' || event.key === 'PageUp') show(at - 1);
      else if (event.key === 'Home') show(0);
      else if (event.key === 'End') show(deck.slides.length - 1);
      else return;
      event.preventDefault();
    });
    new ResizeObserver(fit).observe(stage);
    fit();
    label();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
`;

const hashOf = (script: string): string => `'sha256-${createHash('sha256').update(script).digest('base64')}'`;

/**
 * The policy of a page of the application. A page with a frame names the only
 * addresses that the frame can ever load, and the scripts by their hashes.
 */
export function pagePolicy(frame: FrameView | null = null): string {
  const scripts = frame === null || frame.mode === 'view' ? '' : `script-src ${hashOf(HOST_SCRIPT)}${frame.mode === 'deck' ? ` ${hashOf(DECK_SCRIPT)}` : ''}; connect-src 'self'; `;
  return `default-src 'none'; ${scripts}style-src 'unsafe-inline'; frame-src ${frame?.base ?? "'none'"}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;
}

/** Data for a script of this page, as a block that a browser does not run and that no text can end. */
function dataBlock(id: string, value: unknown): string {
  const json = JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `<script type="application/json" id="${id}">${json}</script>`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The page where a person signs in to this home and then comes back. */
const signInPath = (back: string): string => `/sign-in?return=${encodeURIComponent(back)}`;

function personPart(person: Caller | null, back: string): string {
  return person
    ? `<span>Signed in as <b>${esc(person.name)}</b></span><form method="post" action="/sign-out"><input type="hidden" name="return" value="${esc(back)}"><button class="plain" type="submit">Sign out</button></form>`
    : `<a href="${signInPath(back)}">Sign in</a>`;
}

/** What a version changed, for the history. */
function changesOf(record: VersionRecord, first: boolean): string {
  const parts = record.changed.map(p => `<code>${esc(p)}</code>`);
  if (!first) {
    if (record.title !== undefined) parts.push(`title: “${esc(record.title)}”`);
    if (record.entry !== undefined) parts.push(`entry: <code>${esc(record.entry)}</code>`);
    if (record.capabilities !== undefined) parts.push(record.capabilities.length > 0 ? `capabilities: ${esc(record.capabilities.join(', '))}` : 'capabilities: none');
  }
  return (record.restored_from !== undefined ? `Restored from ${esc(record.restored_from)}. ` : '') + parts.join(', ');
}

export interface ArtifactPageInput {
  homeName: string;
  mcpUrl: string;
  descriptor: Record<string, any>;
  history: HistoryPage;
  /** The capabilities that the shown version declares and this home does not give to this person. */
  notGiven: { name: string; reason: string }[];
  /** The version shown in the frame. */
  shown: string;
  frame: FrameView;
  /** Who is signed in on this page, or null. */
  person: Caller | null;
  /** The path of this page on the application origin. */
  path: string;
  /** Only for the owner of an artifact that has or can have shared page data: where they read and clear it. */
  dataPath: string | null;
}

function framePart(input: ArtifactPageInput): string {
  const { descriptor: d, frame } = input;
  const deck = frame.deck !== null && frame.deck.slides.length > 0 ? frame.deck : null;
  const iframe = `<iframe id="artifact" src="${esc(frame.src)}" sandbox="${FRAME_SANDBOX}" referrerpolicy="no-referrer"${deck ? ` width="${deck.width}" height="${deck.height}" scrolling="no"` : ''} title="${esc(d.title)}"></iframe>`;
  // No browser lets a host stop this. A document that this home makes runs no script of the artifact.
  const clipboard = frame.mode === 'view' ? '' : ' After you click in it, it can put text on your clipboard.';
  const caption = `<figcaption><b>${esc(d.kind)}</b><span>The artifact is inside this border. Its content is not from this home.${clipboard}</span><a href="${esc(frame.download(d.entry))}">Download ${esc(String(d.entry).split('/').at(-1))}</a></figcaption>`;
  // The host listens before the page in the frame can send its first message.
  const host =
    frame.mode === 'view'
      ? ''
      : `${hostSettingsBlock({ frame: 'artifact', endpoint: `${new URL(d.id).pathname}/runtime?version=${encodeURIComponent(input.shown)}`, address: d.id, signIn: signInPath(input.path), capabilities: d.capabilities ?? [] })}\n<script>${HOST_SCRIPT}</script>\n`;
  if (!deck) return `${host}<figure class="artifact">${caption}${iframe}</figure>`;
  return `${host}${dataBlock('pa-deck', { src: frame.src, width: deck.width, height: deck.height, slides: deck.slides.map(slide => slide.id ?? '') })}
<figure class="artifact">${caption}<div class="stage" id="stage">${iframe}</div>
<div class="deckbar"><button type="button" id="deck-previous">Previous</button><output id="deck-count">${deck.slides.length} slides</output><button type="button" id="deck-next">Next</button></div></figure>
<script>${DECK_SCRIPT}</script>`;
}

export function artifactPage(input: ArtifactPageInput): string {
  const d = input.descriptor;
  const { current } = input.history;
  const isCurrent = input.shown === current;
  const address = (query: Record<string, string>): string => {
    const text = new URLSearchParams(query).toString();
    return esc(text === '' ? d.id : `${d.id}?${text}`);
  };
  const shownVersion: Record<string, string> = isCurrent ? {} : { version: input.shown };

  const items = input.history.items
    .map(({ record, first, imported }) => {
      const href = address(record.version === current ? {} : { version: record.version });
      return `<li${record.version === input.shown ? ' class="shown"' : ''}>
<div class="v"><a href="${href}">${esc(record.version)}</a>${record.version === current ? '<span class="tag">current</span>' : ''}${imported ? '<span class="tag">imported</span>' : ''}<time datetime="${esc(record.created)}">${esc(when(record.created))}</time></div>
<div class="msg">${esc(record.message)}</div>
<div class="who"><b>${esc(record.author.name)}</b>${imported ? ' <span class="agent unverified">(name not verified by this home)</span>' : ''}${agentLabel(record)}</div>
<div class="paths">${changesOf(record, first)}</div>
</li>`;
    })
    .join('\n');
  const oldest = input.history.items.at(-1)?.record.version;
  const more = [
    input.history.newest ? '' : `<a href="${address(shownVersion)}">Newest versions</a>`,
    input.history.older && oldest !== undefined ? `<a href="${address({ ...shownVersion, history: oldest })}">Older versions</a>` : '',
  ].filter(link => link !== '');
  const origin = d.origin
    ? `<p>This history is imported up to ${esc(d.origin.version)}. The bundle says that it comes from <code>${esc(d.origin.id)}</code>. This home cannot verify that address, or who made the imported versions.</p>`
    : '';
  const declared = input.notGiven.length > 0
    ? `<div class="part" id="not-given"><h2>Not available here</h2><p>This artifact can use ${input.notGiven
        .map(({ name, reason }) => `<b>${esc(name)}</b> (${reason === 'sign_in_required' ? `<a href="${signInPath(input.path)}">sign in</a> to this home to use it` : 'this home does not provide it'})`)
        .join(', ')}. The page works without it, in a reduced form.</p></div>\n`
    : '';
  const outside = input.frame.outside.length > 0
    ? `<div class="part" id="outside"><h2>Links to other sites</h2><p>The links and the images of this document that are not part of the artifact. This home did not load or check them.</p>
<ul class="files">
${input.frame.outside.map(link => `<li><a href="${esc(link)}" target="_blank" rel="noopener noreferrer nofollow"><code>${esc(link)}</code></a></li>`).join('\n')}
</ul></div>\n`
    : '';
  const files = (d.files as FileEntry[])
    .map(file => `<li><a href="${esc(input.frame.download(file.path))}"><code>${esc(file.path)}</code></a><span class="size">${size(file.size)}</span></li>`)
    .join('\n');
  const data = input.dataPath
    ? `<div class="part"><h2>Shared page data</h2><p>Pages of this artifact can save data that each signed-in person who can open it can read. As the owner, you can <a href="${esc(input.dataPath)}">read and clear that data</a>.</p></div>\n`
    : '';

  const head = `<link rel="alternate" type="${DESCRIPTOR_TYPE}" href="${esc(d.id)}">\n`;
  const body = `<header>
<h1>${esc(d.title)}</h1>
<span class="meta">${esc(input.shown)} · ${esc(when(d.updated))} · hosted by ${esc(input.homeName)}</span>
<span class="person">${personPart(input.person, input.path)}<span class="dev">development home</span></span>
</header>
${isCurrent ? '' : `<div class="note">You are looking at ${esc(input.shown)}, an earlier version. <a href="${esc(d.id)}">Go to the current version</a>.</div>`}
<main>
<div class="frame">${framePart(input)}</div>
<aside>
${declared}<div class="part"><h2>History</h2>
${origin}<ol>
${items}
</ol>${more.length > 0 ? `<p>${more.join(' · ')}</p>` : ''}</div>
<div class="part"><h2>Files</h2>
<ul class="files">
${files}
</ul></div>
${outside}${data}<div class="connect">
<h2>Edit from your assistant</h2>
<p>Add this home to your assistant as an MCP server, then give it this page's link and say what to change.</p>
<p><code>${esc(input.mcpUrl)}</code></p>
</div>
</aside>
</main>`;
  return shell(`${d.title} · ${input.homeName}`, head, body);
}

export interface DataPageInput {
  homeName: string;
  title: string;
  /** The path of the artifact's page, and of this one. */
  artifactPath: string;
  dataPath: string;
  entries: { key: string; value: unknown }[];
  next?: string;
  cleared: boolean;
}

/** The shared data that pages of an artifact saved, for its owner. Keys and values are outside content: they are shown as text. */
export function dataPage(input: DataPageInput): string {
  const rows = input.entries.map(e => `<tr><td><code>${esc(e.key)}</code></td><td><pre>${esc(JSON.stringify(e.value, null, 2))}</pre></td></tr>`).join('\n');
  return shell(
    `Shared page data · ${input.title}`,
    '',
    `<div class="wide"><h1>Shared page data of “${esc(input.title)}”</h1>
<p class="soft">The pages of this artifact saved this data. Each signed-in person who can open the artifact can read it through the page. It can be wrong or misleading: it is text from other people. <a href="${esc(input.artifactPath)}">Back to the artifact</a></p>
${input.cleared ? '<p><b>The shared data is removed.</b></p>' : ''}
${rows ? `<table><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody>\n${rows}\n</tbody></table>` : '<p>There is no shared data.</p>'}
${input.next !== undefined ? `<p><a href="${esc(input.dataPath)}?cursor=${encodeURIComponent(input.next)}">More keys</a></p>` : ''}
${rows ? `<form class="clear" method="post" action="${esc(input.dataPath)}"><p>This removes all shared data of the artifact, for everyone. Nobody can get it back. The private data of each person stays.</p><label><input type="checkbox" name="confirm" value="yes" required> Remove all of it</label><button type="submit">Clear the shared data</button></form>` : ''}
</div>`,
  );
}

/**
 * The one page given for an artifact that does not exist and for one the
 * visitor may not see. Nothing in it depends on the address. The sign-in page
 * learns from the browser where the person was.
 */
export function notFoundPage(homeName: string, person: Caller | null = null): string {
  const what = person
    ? `<p>You are signed in as <b>${esc(person.name)}</b>. <a href="/sign-in">Sign in as a different person</a></p>`
    : '<p>If it is private, <a href="/sign-in">sign in</a> to open it.</p>';
  return shell(
    `Not found · ${homeName}`,
    '',
    `<div class="box"><h1>Nothing to show here</h1><p>There is no artifact at this address, or you may not see it.</p>${what}<p>${esc(homeName)}</p></div>`,
  );
}

/** The part of a sign-in page that asks who is there. The same for an application and for the home's own pages. */
function whoPart(users: readonly { id: string; name: string; role: string }[], needsToken: boolean): string {
  const list = users
    .map(
      user =>
        `<label class="user"><input type="radio" name="user" value="${esc(user.id)}" required${users.length === 1 ? ' checked' : ''}> <span>${esc(user.name)}</span><span class="role">${esc(user.role)}</span></label>`,
    )
    .join('\n');
  const token = needsToken
    ? '<label class="field">Your token at this home, from its configuration file<input type="password" name="token" autocomplete="off" required></label>'
    : '<p class="soft">Development sign-in: this home is set up to take your word for who you are.</p>';
  return `<fieldset><legend>Who are you?</legend>
${list}
</fieldset>
${token}`;
}

/** The sign-in of a person to the home's own pages. No application gets anything. */
export function webSignInPage(homeName: string, view: { users: readonly Caller[]; needsToken: boolean; back: string; problem?: string }): string {
  return shell(
    `Sign in · ${homeName}`,
    '',
    `<div class="signin">
<h1>Sign in to ${esc(homeName)}</h1>
<p>This is for the pages of this home in this browser. It does not connect an assistant.</p>
${view.problem ? `<p class="problem">${esc(view.problem)}</p>` : ''}
<form method="post" action="/sign-in">
<input type="hidden" name="return" value="${esc(view.back)}">
${whoPart(view.users, view.needsToken)}
<div class="actions"><button class="go" type="submit">Sign in</button></div>
</form>
</div>`,
  );
}

/** A request that this home's pages do not send, such as a form on a different site. */
export function refusedPage(homeName: string, message: string): string {
  return shell(`Refused · ${homeName}`, '', `<div class="box"><h1>The home did not do that</h1><p>${esc(message)}</p><p>${esc(homeName)}</p></div>`);
}

/**
 * The sign-in page: an application asks to act for someone at this home.
 *
 * The largest thing on it is where access will be sent, which is the host of
 * the application's redirect address. The application chose its own name, so
 * the name proves nothing (specification: "Security and privacy", The home).
 */
export function signInPage(homeName: string, view: SignInView): string {
  const name = view.clientName ? `<b>${esc(view.clientName)}</b>` : 'An application that gave no name';
  const how =
    view.clientConfigured
      ? `The operator of this home registered it. Its document is at <code>${esc(view.clientHost)}</code>.`
      : view.clientSource === 'document'
        ? `It identifies itself by a document at <code>${esc(view.clientHost)}</code>.`
        : 'It registered itself with this home.';
  const where = view.redirectIsLocal
    ? `<p class="warn">That is this computer. Continue only if you started this from an application running here: any program on this computer could be the one asking.</p>`
    : `<p class="soft">Continue only if that is where the assistant you are connecting runs.</p>`;
  const may = view.scopes.includes(SCOPE_WRITE)
    ? view.scopes.includes(SCOPE_READ)
      ? 'it can do here what you can: open every artifact you can open, and change those you may change.'
      : 'it can change the artifacts you may change, and create new ones. It did not ask to read them.'
    : 'it can open every artifact you can open. It did not ask to change them.';
  return shell(
    `Sign in · ${homeName}`,
    '',
    `<div class="signin">
<h1>Sign in to ${esc(homeName)}</h1>
<p>${name} wants to use this home for you. <span class="soft">The name is what the application says about itself. This home has not checked it. ${how}</span></p>
<div class="dest">
<p class="label">Access will be sent to</p>
<p class="host">${esc(view.redirectHost)}</p>
${where}
</div>
<p>If you continue, ${may}</p>
${view.problem ? `<p class="problem">${esc(view.problem)}</p>` : ''}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request" value="${esc(view.request)}">
${whoPart(view.users, view.needsToken)}
<div class="actions"><button class="go" type="submit" name="decision" value="approve">Continue</button><button type="submit" name="decision" value="deny" formnovalidate>Cancel</button></div>
</form>
</div>`,
  );
}

/**
 * Sends the browser on to the application's redirect address after the sign-in
 * form. The address carries the authorisation code, so the page is never stored.
 */
export function leavingPage(homeName: string, location: string): string {
  return shell(
    `Sign in · ${homeName}`,
    `<meta http-equiv="refresh" content="0;url=${esc(location)}">\n`,
    `<div class="box"><h1>Going back to your assistant</h1><p>If nothing happens, <a href="${esc(location)}">continue to ${esc(new URL(location).host)}</a>.</p><p>${esc(homeName)}</p></div>`,
  );
}

/** Shown when a sign-in request cannot go on and the browser must not be sent back to the application. */
export function signInProblemPage(homeName: string, message: string): string {
  return shell(`Sign in · ${homeName}`, '', `<div class="box"><h1>Sign-in did not go ahead</h1><p>${esc(message)}</p><p>${esc(homeName)}</p></div>`);
}

export interface IndexPageInput {
  homeName: string;
  mcpUrl: string;
  oauth: boolean;
  person: Caller | null;
  /** The artifacts the person can open, newest first. Empty for a visitor. */
  items: { id: string; title: string; kind: string; updated: string }[];
  next?: string;
}

export function indexPage(input: IndexPageInput): string {
  const items = input.items.map(i => `<tr><td><a href="${esc(i.id)}">${esc(i.title.trim() || i.id)}</a></td><td>${esc(i.kind)}</td><td>${esc(when(i.updated))}</td></tr>`).join('\n');
  const list = input.person
    ? `<div class="person">${personPart(input.person, '/')}</div>\n${items ? `<table><thead><tr><th>Title</th><th>Kind</th><th>Updated</th></tr></thead><tbody>\n${items}\n</tbody></table>` : '<p>There is no artifact here yet. An assistant that is connected to this home can create one.</p>'}${input.next !== undefined ? `<p><a href="/?cursor=${encodeURIComponent(input.next)}">More</a></p>` : ''}`
    : `<p>${personPart(null, '/')} to see the artifacts you can open.</p>`;
  return shell(
    input.homeName,
    '',
    `<div class="wide"><h1>${esc(input.homeName)}</h1>
<p class="soft">A reference home for <a href="https://portableartifact.org">Portable Artifact</a>, version ${SPEC_VERSION}, a proposal. For development and demonstration only: ${
      input.oauth ? 'an assistant signs you in with OAuth 2.1, but the sign-in page asks only which test user you are.' : 'it signs people in with fixed test tokens, not OAuth.'
    }</p>
${list}
<p>MCP endpoint: <code>${esc(input.mcpUrl)}</code></p>
<p>Home metadata: <a href="/.well-known/portable-artifact"><code>/.well-known/portable-artifact</code></a></p></div>`,
  );
}
