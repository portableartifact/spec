// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// What the sandboxed frame gets (specification: "How to show an artifact").
//
// Everything that one version of one artifact needs is below one address
// prefix on the files origin, its base:
//
//   <base>files/<path>      a file of the version, with its own media type
//   <base>deck/<path>       the same; the entry of a deck also has the code and the style of the host
//   <base>view/<path>       the document this home makes for a format that is not an HTML document
//   <base>download/<path>   a file to save, for a link in the application page
//
// The base is the source expression FILES of the content security policy, so
// the content can load what is below it and nothing else: not a file of a
// different artifact, not of a different version, and not a file of this home.
// The style and the scripts of a document that this home makes are in the
// document. Relative links between the files of an artifact stay below the base.
//
//   /a/<slug>/v/<version>/                        when anyone with the link can view artifacts
//   /p/<end>/<signature>/<slug>/<version>/        when not: an address that ends after a short time
//
// A frame in the sandbox has no origin, so a cookie cannot tell whose frame it
// is, and the specification forbids one here. The signature takes its place:
// the application page checks the person, and then gives an address that nobody
// can guess.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Tokenizer } from 'parse5';
import type { DeckInfo } from './checks/html.ts';
import type { Home } from './home.ts';
import { rulesKind } from './kinds.ts';
import { HTML_TYPE, MARKDOWN_TYPE, SVG_TYPE, isTextMediaType, isUtf8 } from './media.ts';
import { decodeUtf8 } from './paths.ts';
import type { FileEntry, Meta, StoredBytes, StoredVersion } from './store.ts';
import { MAX_MARKDOWN_CHARS, renderMarkdown } from './view/markdown.ts';
import { viewerDocument } from './view/viewers.ts';

/** The `sandbox` attribute of the frame, and the `sandbox` directive on each file. The specification gives this exact value. */
export const FRAME_SANDBOX = 'allow-scripts allow-forms allow-modals allow-pointer-lock';

/** The exact policy of the specification, for the content of the frame. `files` is the source expression FILES. */
export function framePolicy(files: string): string {
  return (
    `default-src 'none'; script-src ${files} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src ${files} blob:; ` +
    `style-src ${files} 'unsafe-inline'; img-src ${files} data: blob:; font-src ${files} data: blob:; media-src ${files} data: blob:; ` +
    `connect-src ${files} data: blob:; form-action 'none'; base-uri 'none'`
  );
}

/** Device features that neither the content nor the application page uses. For a file that is opened directly, with no frame around it. */
export const NO_FEATURES = 'camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=(), fullscreen=(), usb=(), serial=(), hid=(), midi=(), payment=()';

/**
 * A private address works for at least this time and at most two times this
 * time. One hour is what the specification recommends as the minimum: a page
 * can load a file a long time after it opened. All addresses made in one such period are equal, so that a browser can
 * use again what it has when the page is loaded a second time.
 */
const PRIVATE_PERIOD_S = 3600;

/** How the frame shows an artifact. */
export type FrameMode = 'files' | 'deck' | 'view';

/** A page and a deck are HTML documents of their own, and their scripts run. For each other artifact this home makes the document. */
export function frameMode(meta: Meta, entryType: string): FrameMode {
  const rules = rulesKind(meta.kind, meta.base);
  if (rules === 'page') return 'files';
  if (rules === 'slides' && entryType === HTML_TYPE) return 'deck';
  return 'view';
}

const pathInUrl = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

/**
 * The place in an HTML document for what the host adds: after the document type
 * declaration, because a browser changes to its old layout rules when an
 * element is before it. With no declaration it is the start, after a byte order
 * mark, which is text of the page at each other place.
 *
 * The tokenizer of the HTML parser finds it, so a comment and an XML line
 * before the declaration are what they are for a browser.
 */
function placeForHost(html: string): number {
  const start = html.startsWith('\uFEFF') ? 1 : 0;
  let place = start;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    tokenizer.pause();
  };
  const tokenizer = new Tokenizer({ sourceCodeLocationInfo: true }, {
    onDoctype(token) {
      const end = start + token.location!.endOffset;
      // The tokenizer can give a text and the token after it in one step.
      if (!stopped && html[end - 1] === '>') place = end;
      stop();
    },
    // A document type declaration after one of these has no effect.
    onStartTag: stop,
    onEndTag: stop,
    onCharacter: stop,
    onNullCharacter: stop,
    onEof: stop,
    onComment() {},
    onWhitespaceCharacter() {},
  });
  tokenizer.write(html.slice(start), true);
  return place;
}

/** The member of the message by which the application page selects a slide. Its value is the `id` of the slide. */
export const SLIDE_MESSAGE = 'pa-slide';

/**
 * The code of the host in the document of a deck: it shows the slide that the
 * application page names. The document in the frame stays the same, so the
 * frame gets no load event when a person goes to a different slide
 * (specification: "Page runtime", The document in the frame).
 *
 * It runs before each script of the deck, and no script of the deck sees the
 * message. It can use nothing that the deck cannot use.
 */
export const SLIDE_SCRIPT = String.raw`(function () {
  'use strict';
  var host = window.parent;
  var wanted = null;
  function show() {
    if (wanted === null || !document.body) return;
    // Only a section child of body is a slide. A different element can have the same id, before the slide.
    // A script of the deck can move the slides into a different element. Then the first section with the id is the slide.
    var lists = [document.body.children, document.getElementsByTagName('section')];
    for (var n = 0; n < lists.length; n += 1) {
      for (var i = 0; i < lists[n].length; i += 1) {
        var item = lists[n][i];
        if (item.tagName !== 'SECTION' || item.id !== wanted) continue;
        item.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'start' });
        return;
      }
    }
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.source !== host || typeof data !== 'object' || data === null || typeof data['${SLIDE_MESSAGE}'] !== 'string') return;
    event.stopImmediatePropagation();
    wanted = data['${SLIDE_MESSAGE}'];
    show();
    // The application page then knows that the deck is in the frame, and not a different file of the artifact.
    host.postMessage(data, '*');
  });
  // The message can come before the browser has read the slide.
  document.addEventListener('DOMContentLoaded', function () {
    // The style of the host hides the notes. Only a style attribute of the note itself can be stronger.
    var notes = document.querySelectorAll('aside[data-notes]');
    for (var i = 0; i < notes.length; i += 1) notes[i].style.setProperty('display', 'none', 'important');
    show();
  });
})();`;

/**
 * Hides the notes for the speaker. The rule is in the first cascade layer of
 * the document: there, an `!important` rule is stronger than each one of the
 * deck, whatever its selector.
 */
const NOTES_STYLE = '@layer{aside[data-notes]{display:none!important}}';

const DECK_HEAD = `<style>${NOTES_STYLE}</style><script>${SLIDE_SCRIPT}</script>`;

/**
 * The document that the host makes from a deck (specification: "How to show an
 * artifact", Rules for each format): the notes for the speaker are hidden, and the
 * code that selects a slide is in it. The rest of the file is as it was
 * stored. A parser puts the two elements in `head`.
 */
export function deckDocument(html: string): string {
  const at = placeForHost(html);
  return html.slice(0, at) + DECK_HEAD + html.slice(at);
}

/** The one range a request asks for. Null: send all of it. `unsatisfiable`: there is nothing at that place. */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = header === undefined ? null : /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    const last = Number(match[2]);
    return last === 0 || size === 0 ? 'unsatisfiable' : { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (match[2] !== '' && Number(match[2]) < start) return null;
  return start >= size ? 'unsatisfiable' : { start, end };
}

/** The value of `Content-Type` for a file. Only text that is UTF-8 has the parameter that says so. */
function contentType(type: string, bytes: Uint8Array): string {
  return isTextMediaType(type) && isUtf8(bytes) ? `${type}; charset=utf-8` : type;
}

/**
 * The headers of a file of an artifact that a person or a client saves. The
 * specification gives each file of an artifact its own media type and the
 * policy of the frame, also when no frame is around it. `files` is the source
 * expression of the address it has here.
 */
export function downloadHeaders(files: string, type: string, bytes: Uint8Array): Record<string, string> {
  return {
    'Content-Type': contentType(type, bytes),
    'Content-Disposition': 'attachment',
    'Content-Security-Policy': `${framePolicy(files)}; sandbox ${FRAME_SANDBOX}`,
    'Permissions-Policy': NO_FEATURES,
    'Cache-Control': 'private, no-store',
  };
}

/**
 * Whether a browser must save a file when a person opens its address directly,
 * and not show it. A file of kind `code` is text and never runs, also when it
 * is HTML, and the kind `file` does not make an HTML or SVG file a page.
 */
function opensAsDownload(meta: Meta, type: string): boolean {
  const rules = rulesKind(meta.kind, meta.base);
  return rules === 'code' || (rules === 'file' && (type === HTML_TYPE || type === SVG_TYPE));
}

/** The most addresses outside the artifact that the application page lists for a document. */
const MAX_OUTSIDE = 100;

interface Shown {
  meta: Meta;
  version: StoredVersion & { files: FileEntry[] };
  /** The base, as a full address. */
  base: string;
}

/** What the application page needs to show one version. */
export interface FrameView {
  /** The only addresses the frame can load: the value of `frame-src`. */
  base: string;
  src: string;
  mode: FrameMode;
  /** Only for a deck: what the host needs for the navigation and the scale. */
  deck: DeckInfo | null;
  /** Only for a document: the addresses on other sites in its links and images, which the frame neither opens nor loads. */
  outside: string[];
  download(path: string): string;
}

/** Sends an answer. A file of the artifact goes as `StoredBytes`, from the disk. */
type Send = (res: ServerResponse, status: number, headers: Record<string, string>, body?: string | Uint8Array | StoredBytes) => void;

export class FrameFiles {
  private readonly home: Home;
  private readonly send: Send;
  private readonly now: () => Date;
  private readonly key = randomBytes(32);
  /** The addresses on other sites in the last documents that were shown. */
  private readonly outside = new Map<string, string[]>();

  constructor(home: Home, send: Send, now: () => Date = () => new Date()) {
    this.home = home;
    this.send = send;
    this.now = now;
  }

  private sign(slug: string, version: string, end: string): string {
    return createHmac('sha256', this.key).update(`frame:${slug}:${version}:${end}`).digest('base64url');
  }

  private base(slug: string, version: string): string {
    const { content_url, dev_auth } = this.home.config;
    if (dev_auth.anonymous_read) return `${content_url}/a/${slug}/v/${version}/`;
    const period = Math.floor(this.now().getTime() / 1000 / PRIVATE_PERIOD_S);
    const end = String((period + 2) * PRIVATE_PERIOD_S);
    return `${content_url}/p/${end}/${this.sign(slug, version, end)}/${slug}/${version}/`;
  }

  /** The base an address is below, and the rest of its path, or null. The caller must not be told which part was wrong. */
  private open(parts: string[]): { shown: Shown; rest: string[] } | null {
    let slug: string | undefined;
    let versionId: string | undefined;
    let rest: string[];
    const { content_url, dev_auth } = this.home.config;
    let prefix: string;
    if (parts[0] === 'a' && parts[2] === 'v') {
      if (!dev_auth.anonymous_read) return null;
      [, slug, , versionId] = parts;
      rest = parts.slice(4);
      prefix = `/a/${slug}/v/${versionId}/`;
    } else if (parts[0] === 'p') {
      const [, end = '', signature = ''] = parts;
      [, , , slug, versionId] = parts;
      rest = parts.slice(5);
      if (!/^\d{1,12}$/.test(end) || Number(end) * 1000 <= this.now().getTime()) return null;
      const given = Buffer.from(signature);
      const expected = Buffer.from(this.sign(slug ?? '', versionId ?? '', end));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      prefix = `/p/${end}/${signature}/${slug}/${versionId}/`;
    } else {
      return null;
    }
    const meta = slug === undefined ? null : this.home.store.meta(slug);
    const version = meta && this.home.store.find(meta.slug, versionId ?? '');
    if (!meta || !version || !version.files) return null;
    return { shown: { meta, version: version as Shown['version'], base: content_url + prefix }, rest };
  }

  private bytes(shown: Shown, path: string): Buffer | null {
    const file = shown.version.files.find(f => f.path === path);
    return file ? this.home.store.readBlob(shown.meta.slug, file.sha256) : null;
  }

  /** The frame for a version. The caller has already checked that the person can see it. */
  async view(slug: string, versionId: string): Promise<FrameView | null> {
    const meta = this.home.store.meta(slug);
    const version = meta && this.home.store.find(slug, versionId);
    const entry = version?.files?.find(f => f.path === version.entry);
    if (!meta || !version || !entry) return null;
    const base = this.base(slug, versionId);
    const mode = frameMode(meta, entry.type);
    return {
      base,
      src: `${base}${mode}/${pathInUrl(version.entry)}`,
      mode,
      deck: mode === 'deck' ? await this.home.deckInfo(slug, entry) : null,
      outside: mode === 'view' && rulesKind(meta.kind, meta.base) === 'document' ? this.outsideOf(slug, version) : [],
      download: path => `${base}download/${pathInUrl(path)}`,
    };
  }

  /** Answers a GET of an address below a base. Returns false when the address is not one. */
  async respond(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<boolean> {
    const opened = this.open(parts);
    if (!opened) return false;
    // A service worker would stay in the browser after its version. The sandbox stops one already.
    if (req.headers['service-worker'] !== undefined) return false;
    const { shown } = opened;
    const [area, ...segments] = opened.rest;
    const path = segments.join('/');
    const file = shown.version.files.find(f => f.path === path);

    if (!file) return false;
    const part = (start: number, size: number): StoredBytes => this.home.store.blobPart(shown.meta.slug, file.sha256, start, size);
    if (area === 'download') {
      const bytes = this.bytes(shown, path)!;
      this.send(res, 200, downloadHeaders(shown.base, file.type, bytes), part(0, bytes.length));
      return true;
    }
    if (area === 'view') {
      const document = await this.document(shown, file);
      if (document === null) return false;
      // This home makes the document, so a later release can make a different one.
      this.content(res, shown, `${HTML_TYPE}; charset=utf-8`, document, 'no-cache');
      return true;
    }
    if (area === 'deck' && path === shown.version.entry && frameMode(shown.meta, file.type) === 'deck') {
      this.content(res, shown, `${HTML_TYPE}; charset=utf-8`, deckDocument(this.bytes(shown, path)!.toString('utf8')), 'no-cache');
      return true;
    }
    if (area !== 'files' && area !== 'deck') return false;

    // A version never changes.
    const bytes = this.bytes(shown, path)!;
    const type = contentType(file.type, bytes);
    // A browser asks for parts of a video, and without them a person cannot move in it.
    const range = byteRange(req.headers.range, bytes.length);
    const cache = 'max-age=31536000, immutable';
    const how: Record<string, string> = opensAsDownload(shown.meta, file.type) ? { 'Content-Disposition': 'attachment' } : {};
    if (range === 'unsatisfiable') this.content(res, shown, type, '', 'no-store', 416, { ...how, 'Content-Range': `bytes */${bytes.length}` });
    else if (range) this.content(res, shown, type, part(range.start, range.end + 1 - range.start), cache, 206, { ...how, 'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}`, 'Accept-Ranges': 'bytes' });
    else this.content(res, shown, type, part(0, bytes.length), cache, 200, { ...how, 'Accept-Ranges': 'bytes' });
    return true;
  }

  /** Sends something that the frame can load, with the headers of the specification. */
  private content(res: ServerResponse, shown: Shown, type: string, body: string | Uint8Array | StoredBytes, cache: string, status = 200, more: Record<string, string> = {}): void {
    this.send(
      res,
      status,
      {
        'Content-Type': type,
        // The directive `sandbox` is for a person who opens this address directly: no frame is around it then.
        'Content-Security-Policy': `${framePolicy(shown.base)}; sandbox ${FRAME_SANDBOX}`,
        'Permissions-Policy': NO_FEATURES,
        // Content in the sandbox has no origin, so its requests for its own files are cross-origin requests.
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': `${this.home.config.dev_auth.anonymous_read ? 'public' : 'private'}, ${cache}`,
        ...more,
      },
      body,
    );
  }

  /**
   * The document for the entry, or for a different Markdown file that a
   * document links to. Null for each other file, and for an artifact whose
   * entry is an HTML document of its own.
   */
  private async document(shown: Shown, file: FileEntry): Promise<string | null> {
    const { meta, version, base } = shown;
    const markdown = rulesKind(meta.kind, meta.base) === 'document' && file.type === MARKDOWN_TYPE;
    if (file.path !== version.entry && !markdown) return null;
    const type = (path: string): string | undefined => version.files.find(f => f.path === path)?.type;
    return viewerDocument({
      kind: meta.kind,
      base: meta.base,
      entryPath: file.path,
      entryType: file.type,
      title: version.title,
      fileUrl: path => (type(path) === undefined ? null : `${base}files/${pathInUrl(path)}`),
      viewUrl: path => (type(path) === MARKDOWN_TYPE ? `${base}view/${pathInUrl(path)}` : null),
      text: path => {
        const bytes = this.bytes(shown, path);
        return bytes && decodeUtf8(bytes);
      },
      renderParts: await this.home.officeText(meta.slug, file),
    });
  }

  /** The http addresses in the Markdown files of a version, the entry first, each in its one normal form and one time. */
  private outsideOf(slug: string, version: StoredVersion): string[] {
    const id = `${slug} ${version.record.version}`;
    const known = this.outside.get(id);
    if (known) return known;
    const found = new Set<string>();
    const add = (address: string): void => {
      if (found.size >= MAX_OUTSIDE || address.length > 2000) return;
      try {
        const url = new URL(address, 'https://invalid.invalid/');
        // An address with a user name or a password can start with the host name of a different site, so it gets no
        // link. The document shows it as text.
        if (url.username !== '' || url.password !== '') return;
        if ((url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== 'invalid.invalid') found.add(url.href);
      } catch {
        // Not an address. The document shows it as text.
      }
    };
    let left = MAX_MARKDOWN_CHARS;
    const files = version.files!.filter(f => f.type === MARKDOWN_TYPE).sort((a, b) => Number(b.path === version.entry) - Number(a.path === version.entry));
    for (const file of files) {
      if (file.size > left || found.size >= MAX_OUTSIDE) break;
      left -= file.size;
      renderMarkdown(decodeUtf8(this.home.store.readBlob(slug, file.sha256)) ?? '', { fileUrl: () => null, outside: add });
    }
    const list = [...found];
    if (this.outside.size >= 64) this.outside.delete(this.outside.keys().next().value!);
    this.outside.set(id, list);
    return list;
  }
}
