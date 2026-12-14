// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The web side of the home: the page at an artifact's address, what its frame
// loads from the files origin, the sign-in of people, the requests of the page
// runtime, and the shared page data that an owner reads and clears. Plain HTTP
// requests play the browser. What a browser itself enforces (the policy, the
// sandbox, the cookie rules) is not tested here.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { after, before, describe, test } from 'node:test';
import vm from 'node:vm';
import type { Client } from '@modelcontextprotocol/client';
import { byteRange, SLIDE_SCRIPT, deckDocument, frameMode } from '../src/frame.ts';
import { DECK_SCRIPT } from '../src/pages.ts';
import { HOST_SCRIPT } from '../src/runtime.ts';
import { safeReturn } from '../src/session.ts';
import { VIEWER_ASSETS, inlineAsset, viewerDocument } from '../src/view/viewers.ts';
import { CONTENT_URL, PUBLIC_URL, call, sendFile, startLocalHome } from '../scripts/harness.ts';
import type { LocalHome } from '../scripts/harness.ts';
import { makeDocx, makePptx, makeXlsx } from './support/ooxml.ts';

const SANDBOX = 'allow-scripts allow-forms allow-modals allow-pointer-lock';
/** The policy of the design, section 8, word for word. */
const POLICY =
  "default-src 'none'; script-src FILES 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src FILES blob:; style-src FILES 'unsafe-inline'; img-src FILES data: blob:; font-src FILES data: blob:; media-src FILES data: blob:; connect-src FILES data: blob:; form-action 'none'; base-uri 'none'";
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.from([40, 0, 0, 0]), Buffer.from('WAVEfmt '), Buffer.alloc(24)]);
const MARK = 'zq-content-zq';
const PAGE = `<!doctype html><title>t</title><p>${MARK}</p><script src="lib/a.js"></script>`;
const DECK = `<!-- a --><!DOCTYPE html>\n<html lang="en"><head><meta name="portable-artifact-slide-size" content="800x600"></head><body><section id="one">${MARK}<aside data-notes>secret</aside></section><section id="two &amp; &lt;b&gt;">2</section></body></html>`;

type Files = Record<string, string | Uint8Array>;

async function create(home: LocalHome, client: Client, kind: string, entry: string, files: Files, more: Record<string, unknown> = {}): Promise<any> {
  const list = [];
  for (const [path, content] of Object.entries(files)) {
    list.push(typeof content === 'string' ? { path, content } : { path, upload: await sendFile(home, client, content) });
  }
  const made = await call(client, 'artifact_create', { title: `The ${kind}`, kind, entry, files: list, ...more });
  assert.equal(made.ok, true, made.text);
  return made.data;
}

const slugOf = (d: { id: string }) => d.id.split('/').pop()!;
const pathOf = (d: { id: string }) => new URL(d.id).pathname;
const frameOf = (page: string): string => {
  const match = /<iframe id="artifact" src="([^"]+)" sandbox="([^"]*)"/.exec(page);
  assert.ok(match, 'the page has a frame');
  assert.equal(match[2], SANDBOX);
  return match[1]!;
};
/** The base of a frame's address: the source expression FILES. */
const baseOf = (src: string): string => /^(.*?\/)(files|deck|view)\//.exec(src)![1]!;

/** A browser with one person in it: it keeps the cookie and sends what a browser sends. */
class Browser {
  cookie = '';
  readonly home: LocalHome;
  constructor(home: LocalHome) {
    this.home = home;
  }
  get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    return this.home.fetch(`${PUBLIC_URL}${path}`, { redirect: 'manual', headers: { Accept: 'text/html', ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers } });
  }
  async text(path: string): Promise<string> {
    return (await this.get(path)).text();
  }
  post(path: string, form: Record<string, string>, headers: Record<string, string> = { Origin: PUBLIC_URL, 'Sec-Fetch-Site': 'same-origin' }): Promise<Response> {
    return this.home.fetch(`${PUBLIC_URL}${path}`, { method: 'POST', redirect: 'manual', headers: { ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers }, body: new URLSearchParams(form) });
  }
  async signIn(user: string, back = '/'): Promise<Response> {
    const response = await this.post('/sign-in', { user, token: this.home.tokenOf(user), return: back });
    assert.equal(response.status, 303);
    this.cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    return response;
  }
  async runtime(d: { id: string }, method: string, params: unknown = {}, headers: Record<string, string | undefined> = {}, query = '?version=v1'): Promise<{ status: number; body: any }> {
    const all = { Origin: PUBLIC_URL, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'x-portable-artifact-runtime': '1', ...(this.cookie ? { Cookie: this.cookie } : {}), ...headers };
    const sent = Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => e[1] !== undefined));
    const response = await this.home.fetch(`${d.id}/runtime${query}`, { method: 'POST', headers: sent, body: JSON.stringify({ method, params }) });
    return { status: response.status, body: await response.json() };
  }
}

describe('each kind at its address', () => {
  let home: LocalHome;
  let asha: Client;
  let made: Record<string, any>;
  before(async () => {
    home = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 100_000; } });
    asha = await home.connect('asha');
    made = {
      page: await create(home, asha, 'page', 'index.html', { 'index.html': PAGE, 'lib/a.js': 'window.a = 1;' }),
      deck: await create(home, asha, 'slides', 'index.html', { 'index.html': DECK, 'img/x.png': PNG }),
      document: await create(home, asha, 'document', 'docs/a.md', { 'docs/a.md': `# ${MARK}\n\n[b](b.md) ![p](../p.png) <script>alert(1)</script>\n`, 'docs/b.md': '# Second\n', 'p.png': PNG, 'c.txt': 'c' }),
      docx: await create(home, asha, 'document', 'a.docx', { 'a.docx': makeDocx([MARK]) }),
      sheet: await create(home, asha, 'sheet', 'a.csv', { 'a.csv': `a,b\n${MARK},=1+1\n` }),
      xlsx: await create(home, asha, 'sheet', 'a.xlsx', { 'a.xlsx': makeXlsx([{ name: 'S', rows: [[MARK]] }]) }),
      pptx: await create(home, asha, 'slides', 'a.pptx', { 'a.pptx': makePptx([{ title: MARK }]) }),
      diagram: await create(home, asha, 'diagram', 'a.mmd', { 'a.mmd': `graph LR; A-->${MARK}` }),
      svg: await create(home, asha, 'image', 'a.svg', { 'a.svg': `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><text>${MARK}</text></svg>` }),
      png: await create(home, asha, 'image', 'a b#.png', { 'a b#.png': PNG }),
      code: await create(home, asha, 'code', 'x.html', { 'x.html': `<script>${MARK}</script>` }),
      audio: await create(home, asha, 'file', 'a.wav', { 'a.wav': WAV }),
    };
  });
  after(() => home.close());

  const pageOf = async (d: any): Promise<{ text: string; policy: string }> => {
    const response = await home.fetch(d.id, { headers: { Accept: 'text/html' } });
    assert.equal(response.status, 200);
    return { text: await response.text(), policy: response.headers.get('content-security-policy')! };
  };

  test('shows each kind in the frame, with the exact sandbox and the exact policy, and only its own files', async () => {
    const bases = new Set<string>();
    for (const [name, d] of Object.entries(made)) {
      const { text, policy } = await pageOf(d);
      const src = frameOf(text);
      const base = baseOf(src);
      bases.add(base);
      assert.ok(src.startsWith(`${CONTENT_URL}/`), name);
      assert.match(policy, new RegExp(`; frame-src ${base.replace(/[.*+?]/g, '\\$&')};`), `${name}: the frame can load only the files of this artifact`);

      const content = await home.fetch(src);
      assert.equal(content.status, 200, name);
      assert.equal(content.headers.get('content-security-policy'), `${POLICY.replaceAll('FILES', base)}; sandbox ${SANDBOX}`, name);
      assert.equal(content.headers.get('content-type'), 'text/html; charset=utf-8', name);
      assert.equal(content.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(content.headers.get('x-dns-prefetch-control'), 'off');
      assert.equal(content.headers.get('access-control-allow-origin'), '*');
      assert.equal(content.headers.get('access-control-allow-credentials'), null);
      assert.equal(content.headers.get('set-cookie'), null);
    }
    assert.equal(bases.size, Object.keys(made).length, 'each artifact has a base of its own');
  });

  test('puts no content of an artifact in the application document', async () => {
    for (const [name, d] of Object.entries(made)) {
      const { text } = await pageOf(d);
      assert.ok(!text.includes(MARK), name);
      assert.equal(text.match(/<iframe/g)!.length, 1, name);
    }
  });

  test('permits in the application document only its own scripts, by hash, and none beside a document with no scripts', async () => {
    const hash = (s: string) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;
    const page = await pageOf(made.page);
    assert.ok(page.policy.includes(`script-src ${hash(HOST_SCRIPT)}; connect-src 'self';`));
    assert.ok(page.text.includes(`<script>${HOST_SCRIPT}</script>`), 'the text in the page is the text of the hash');
    assert.ok(page.text.indexOf(HOST_SCRIPT) < page.text.indexOf('<iframe'), 'the host listens before the frame loads');
    const deck = await pageOf(made.deck);
    assert.ok(deck.policy.includes(`script-src ${hash(HOST_SCRIPT)} ${hash(DECK_SCRIPT)};`));
    assert.ok(deck.text.includes(`<script>${DECK_SCRIPT}</script>`));
    for (const name of ['document', 'docx', 'svg', 'code', 'diagram']) {
      const { text, policy } = await pageOf(made[name]);
      assert.ok(!policy.includes('script-src'), name);
      assert.ok(!text.includes('<script'), name);
    }
  });

  test('a page is its own file, and relative links go to the files of the version', async () => {
    const src = frameOf((await pageOf(made.page)).text);
    assert.equal(await (await home.fetch(src)).text(), PAGE);
    const script = await home.fetch(new URL('lib/a.js', src).href);
    assert.equal(await script.text(), 'window.a = 1;');
    assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const none = await home.fetch(new URL('none.js', src).href);
    assert.equal(none.status, 404);
    assert.equal(none.headers.get('access-control-allow-origin'), '*', 'a page can see that a file is not there');
  });

  test('a deck: the notes are hidden, the size and the slides are given to the navigation, and its other files are beside it', async () => {
    const { text } = await pageOf(made.deck);
    const src = frameOf(text);
    assert.match(src, /\/deck\/index\.html$/);
    const shown = await (await home.fetch(src)).text();
    const added = deckDocument('');
    assert.match(added, /^<style>@layer\{aside\[data-notes\]\{display:none!important\}\}<\/style><script>(?:(?!<\/script)[\s\S])*<\/script>$/);
    assert.ok(shown.includes(added));
    assert.equal(shown.replace(added, ''), DECK);
    assert.match(shown, /^<!-- a --><!DOCTYPE html><style>/, 'nothing goes before the document type');
    assert.equal((await home.fetch(new URL('img/x.png', src).href)).headers.get('content-type'), 'image/png');
    const block = /<script type="application\/json" id="pa-deck">([^<]*)<\/script>/.exec(text);
    assert.deepEqual(JSON.parse(block![1]!), { src, width: 800, height: 600, slides: ['one', 'two & <b>'] });
    // The stored file itself is not changed.
    assert.equal(await (await home.fetch(src.replace('/deck/', '/files/'))).text(), DECK);
  });

  test('the documents that the home makes show content as text or through an element that runs nothing', async () => {
    const frame = async (name: string) => (await home.fetch(frameOf((await pageOf(made[name])).text))).text();
    for (const name of ['document', 'docx', 'sheet', 'xlsx', 'pptx', 'diagram', 'code']) assert.ok((await frame(name)).includes(MARK), name);
    assert.ok((await frame('code')).includes(`&lt;script&gt;${MARK}&lt;/script&gt;`));
    assert.ok((await frame('document')).includes('&lt;script&gt;alert(1)'));
    const svg = await frame('svg');
    assert.ok(!svg.includes(MARK), 'the markup of an SVG file is in no document');
    assert.match(svg, /<img src="[^"]+\/files\/a\.svg"/);
    assert.match(await frame('png'), /<img src="[^"]+\/files\/a%20b%23\.png"/);
    assert.match(await frame('audio'), /<audio [^>]*src="[^"]+\/files\/a\.wav"/);
  });

  test('each address in a document that the home makes is there, and below the base', async () => {
    for (const name of ['document', 'diagram', 'svg', 'png', 'audio', 'sheet']) {
      const src = frameOf((await pageOf(made[name])).text);
      const text = await (await home.fetch(src)).text();
      // Without the scripts of the home, which are in the document.
      const markup = text.replace(/<script>.*?<\/script>/gs, '');
      const addresses = [...markup.matchAll(/ (?:src|href)="([^"#]+)"/g)].map(m => m[1]!);
      assert.equal(addresses.length > 0, ['document', 'svg', 'png', 'audio'].includes(name), name);
      for (const address of addresses) {
        assert.ok(address.startsWith(baseOf(src)), address);
        assert.equal((await home.fetch(address)).status, 200, address);
      }
    }
  });

  test('a link from one Markdown file to another opens it, and no other file has such a document', async () => {
    const src = frameOf((await pageOf(made.document)).text);
    const link = /<a href="([^"]+)"/.exec(await (await home.fetch(src)).text())![1]!;
    assert.equal(link, `${baseOf(src)}view/docs/b.md`);
    assert.match(await (await home.fetch(link)).text(), /Second/);
    assert.equal((await home.fetch(`${baseOf(src)}view/c.txt`)).status, 404);
    assert.equal((await home.fetch(`${baseOf(frameOf((await pageOf(made.page)).text))}view/index.html`)).status, 404);
  });

  test('the scripts and styles of the viewer are in the document, and below the base are only the files of the artifact', async () => {
    const src = frameOf((await pageOf(made.diagram)).text);
    const base = baseOf(src);
    const document = await (await home.fetch(src)).text();
    for (const name of ['mermaid.min.js', 'diagram.js', 'viewer.css'] as const) assert.ok(document.includes(`>${inlineAsset(name)}</`), name);
    assert.ok(!(await (await home.fetch(frameOf((await pageOf(made.document)).text))).text()).includes('<script>'), 'a document with no diagram has no script');
    for (const bad of [...Object.keys(VIEWER_ASSETS).map(name => `assets/${name}`), 'assets/constructor', 'assets/__proto__', 'assets/..%2Fviewers.ts', 'assets/', 'files/', 'other/a.mmd', 'files/..%2F..%2Fmeta.json', '']) assert.equal((await home.fetch(base + bad)).status, 404, bad);
  });

  test('a file of the kind code, and an HTML or SVG file of the kind file, is a download at its direct address', async () => {
    const direct = async (d: any, path: string, area = 'files', headers: Record<string, string> = {}) => {
      const response = await home.fetch(`${baseOf(frameOf((await pageOf(d)).text))}${area}/${path}`, { headers });
      await response.arrayBuffer();
      return response;
    };
    const html = '<script>document.body.append("ran")</script>';
    const code = await create(home, asha, 'code', 'a.html', { 'a.html': html, 'b.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>', 'c.txt': 'x' });
    for (const path of ['a.html', 'b.svg', 'c.txt']) {
      for (const area of ['files', 'deck']) assert.equal((await direct(code, path, area)).headers.get('content-disposition'), 'attachment', `${area}/${path}`);
    }
    const part = await direct(code, 'a.html', 'files', { Range: 'bytes=0-3' });
    assert.deepEqual([part.status, part.headers.get('content-disposition')], [206, 'attachment']);
    // The view of the home is not a file of the artifact: the frame shows it.
    assert.equal((await direct(code, 'a.html', 'view')).headers.get('content-disposition'), null);
    const file = await create(home, asha, 'file', 'a.wav', { 'a.wav': 'RIFF', 'b.html': html, 'c.svg': '<svg/>', 'd.txt': 'x' });
    for (const [path, expected] of [['a.wav', null], ['b.html', 'attachment'], ['c.svg', 'attachment'], ['d.txt', null]] as const) assert.equal((await direct(file, path)).headers.get('content-disposition'), expected, path);
    const page = await create(home, asha, 'page', 'index.html', { 'index.html': html, 'two.html': html });
    for (const path of ['index.html', 'two.html']) assert.equal((await direct(page, path)).headers.get('content-disposition'), null);
  });

  test('a file has the parameter charset=utf-8 only when its bytes are valid UTF-8', async () => {
    const bytes = Buffer.from([0x2f, 0x2a, 0xe9, 0x2a, 0x2f]);
    const d = await create(home, asha, 'page', 'index.html', { 'index.html': PAGE, 'l.css': bytes, 'u.css': '/* é */' });
    const read = await call(asha, 'artifact_read', { id: d.id, paths: ['l.css', 'u.css'] });
    const base = baseOf(frameOf((await pageOf(d)).text));
    for (const [path, type] of [['l.css', 'text/css'], ['u.css', 'text/css; charset=utf-8']] as const) {
      const addresses = [`${base}files/${path}`, `${base}download/${path}`];
      const link = read.data.contents.find((f: any) => f.path === path)?.url;
      if (path === 'l.css') assert.ok(link, 'a file that is not text has a download link');
      for (const address of link ? [...addresses, link] : addresses) {
        const response = await home.fetch(address);
        await response.arrayBuffer();
        assert.equal(response.headers.get('content-type'), type, address);
      }
    }
  });

  test('the page gives no link to an address with a user name or a password, and shows each host name in ASCII', async () => {
    const d = await create(home, asha, 'document', 'a.md', { 'a.md': '[a](https://bank.example@evil.example/x) [b](http://u:p@evil.example/) [c](https://b\u00fccher.example/y) www.plain.example' });
    const { text } = await pageOf(d);
    const links = [...text.slice(text.indexOf('id="outside"')).matchAll(/<a href="([^"]+)" target="_blank" rel="noopener noreferrer nofollow"><code>([^<]+)</g)].map(m => [m[1], m[2]]);
    assert.deepEqual(links, ['https://xn--bcher-kva.example/y', 'http://www.plain.example/'].map(address => [address, address]));
    assert.ok(!text.includes('evil.example'));
    // The document itself shows the address as text.
    assert.ok((await (await home.fetch(frameOf(text))).text()).includes('(https://bank.example@evil.example/x)'));
  });

  test('tells the person that a page with scripts can write to the clipboard', async () => {
    for (const name of Object.keys(made)) assert.equal((await pageOf(made[name])).text.includes('it can put text on your clipboard'), ['page', 'deck'].includes(name), name);
  });

  test('the page links to a download of each file, and the download is never shown', async () => {
    for (const name of ['audio', 'docx', 'png']) {
      const { text } = await pageOf(made[name]);
      const link = /<figcaption>.*?<a href="([^"]+)">Download /.exec(text)![1]!;
      const response = await home.fetch(link);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-disposition'), 'attachment');
      // The media type of the descriptor and the policy of the frame, as for each file of an artifact.
      assert.equal(response.headers.get('content-type'), made[name].files[0].type);
      assert.equal(response.headers.get('content-security-policy'), `${POLICY.replaceAll('FILES', baseOf(link.replace('/download/', '/files/')))}; sandbox ${SANDBOX}`);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal((await response.arrayBuffer()).byteLength, made[name].files[0].size);
    }
  });

  test('gives a part of a file, so that a person can move in a video', async () => {
    const url = `${baseOf(frameOf((await pageOf(made.audio)).text))}files/a.wav`;
    const part = await home.fetch(url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 0-3/${WAV.length}`);
    assert.equal(await part.text(), 'RIFF');
    const beyond = await home.fetch(url, { headers: { Range: 'bytes=9999-' } });
    assert.equal(beyond.status, 416);
    await beyond.arrayBuffer();
    assert.equal((await home.fetch(url)).headers.get('accept-ranges'), 'bytes');
  });

  test('an artifact has one address: no other text of a request path leads to it', async () => {
    const path = pathOf(made.page);
    const slug = slugOf(made.page);
    const get = (port: number, target: string) =>
      new Promise<{ status: number; body: string }>((done, reject) => {
        const req = request({ port, host: '127.0.0.1', path: target, headers: { Host: 'localhost', Accept: 'application/vnd.portable-artifact+json' } }, res => {
          let body = '';
          res.on('data', part => (body += part)).on('end', () => done({ status: res.statusCode!, body }));
        });
        req.on('error', reject).end();
      });
    const { appPort, contentPort } = home.running;
    for (const good of [path, `http://localhost${path}`]) assert.equal(JSON.parse((await get(appPort, good)).body).id, made.page.id, good);
    for (const other of [`//x${path}`, `//x`, '//', `/${path}`, `/x/..${path}`, `/a/./${slug}`, `/a/%2e/${slug}`, `/a//${slug}`, `\\a\\${slug}`, `/a\\${slug}`, `http://other.example${path}`, `http://localhost/${path}`, `${path}/`, `${path}#x`]) {
      const answer = await get(appPort, other);
      assert.ok(answer.status === 404 || answer.status === 400, `${other}: ${answer.status}`);
      assert.ok(!answer.body.includes(slug), other);
    }
    for (const other of ['//', '//x', `//x/a/${slug}/v/v1/files/index.html`]) assert.equal((await get(contentPort, other)).status, 404, other);
  });

  test('a service worker cannot be registered from the files', async () => {
    assert.equal((await home.fetch(`${baseOf(frameOf((await pageOf(made.page)).text))}files/lib/a.js`, { headers: { 'Service-Worker': 'script' } })).status, 404);
  });

  test('an earlier version has its own files, and the history names a change of the title', async () => {
    const d = await create(home, asha, 'page', 'index.html', { 'index.html': 'first' });
    assert.equal((await call(asha, 'artifact_edit', { id: d.id, base_version: 'v1', message: 'm', title: 'New <i>title</i>', changes: [{ op: 'write', path: 'index.html', content: 'second' }] })).ok, true);
    const now = await pageOf(d);
    assert.equal(await (await home.fetch(frameOf(now.text))).text(), 'second');
    assert.ok(now.text.includes('title: “New &lt;i&gt;title&lt;/i&gt;”'));
    const old = await (await home.fetch(`${d.id}?version=v1`, { headers: { Accept: 'text/html' } })).text();
    assert.equal(await (await home.fetch(frameOf(old))).text(), 'first');
    assert.match(old, /an earlier version/);
  });

  test('a custom kind with the base "page" is shown as a page, and one with no known base never runs', () => {
    assert.equal(frameMode({ slug: 'x', created_by: 'a', kind: 'com.example/motion', base: 'page' }, 'text/html'), 'files');
    assert.equal(frameMode({ slug: 'x', created_by: 'a', kind: 'com.example/motion' }, 'text/html'), 'view');
  });

  test('an artifact of a custom kind with no base is shown as the text that the home gives a model', async () => {
    const own = await startLocalHome({ configure: raw => { raw.custom_kinds = { 'com.example/board': { entry_types: ['application/json', 'text/html'] } }; } });
    try {
      const client = await own.connect('asha');
      for (const [entry, content, shown] of [['b.json', '{"note":"a < b"}', '{&quot;note&quot;:&quot;a &lt; b&quot;}'], ['b.html', '<script>1</script>', '&lt;script&gt;1&lt;/script&gt;']] as const) {
        const d = await create(own, client, 'com.example/board', entry, { [entry]: content });
        assert.deepEqual(d.renders, ['text/markdown']);
        const browser = new Browser(own);
        await browser.signIn('asha');
        const frame = await (await own.fetch(frameOf(await browser.text(pathOf(d))))).text();
        assert.ok(frame.replaceAll('"', '&quot;').includes(shown), frame.slice(-400));
        assert.ok(!frame.includes('cannot be shown here'));
      }
    } finally {
      await own.close();
    }
  });

  test('the address of the frame and the viewer agree on which artifacts are their own document', () => {
    for (const kind of ['page', 'document', 'slides', 'sheet', 'diagram', 'image', 'code', 'file', 'com.example/x']) {
      for (const base of [undefined, 'page', 'slides', 'code']) {
        for (const type of ['text/html', 'text/markdown', 'image/png']) {
          const own = viewerDocument({ kind, base, entryPath: 'e', entryType: type, title: 't', fileUrl: () => null, text: () => '' }) === null;
          assert.equal(frameMode({ slug: 's', created_by: 'u', kind, ...(base ? { base } : {}) }, type) !== 'view', own, `${kind} ${base} ${type}`);
        }
      }
    }
  });
});

test('deckDocument finds its place in a hostile file in little time', () => {
  const added = deckDocument('');
  assert.equal(deckDocument('<section>'), `${added}<section>`);
  assert.equal(deckDocument('<!-- no end <!doctype html>'), `${added}<!-- no end <!doctype html>`);
  const many = '<!---->'.repeat(200_000);
  const start = Date.now();
  assert.equal(deckDocument(many), added + many);
  assert.ok(Date.now() - start < 2000);
});

test('the code of the host is after the document type, as an HTML parser reads it', () => {
  const added = deckDocument('');
  const at = (before: string, after: string) => assert.equal(deckDocument(before + after), before + added + after, JSON.stringify(before + after));
  at('<?xml version="1.0" encoding="UTF-8"?>\r\n<!DOCTYPE html>', '\r\n<html>');
  at('<!--><!doctype html>', '<section>');
  at('<!-- x --!>\n<!DOCTYPE html PUBLIC "a" "b">', '<section>');
  at('\uFEFF<!doctype html>', '<html>');
  // With no document type, a byte order mark stays the first character: after an element it is text in the first slide.
  at('\uFEFF', '<html>');
  // Here a browser does not use the document type, and the place is the start.
  at('', 'x<!doctype html>');
  at('', '</p><!doctype html>');
  at('', '<!doctype html');
});

test('SLIDE_SCRIPT looks for a slide only in the section children of body, and hides each note', () => {
  const scrolled: string[] = [];
  const child = (tagName: string, id: string, name: string) => ({ tagName, id, scrollIntoView: () => scrolled.push(name) });
  let deckGets: (event: any) => void = () => {};
  let ready = () => {};
  const host = { postMessage() {} };
  const set: unknown[][] = [];
  vm.runInNewContext(SLIDE_SCRIPT, {
    window: { parent: host, addEventListener: (_: string, run: typeof deckGets) => (deckGets = run) },
    document: {
      body: { children: [child('SECTION', 'a', 'slide 1'), child('TEMPLATE', 'b', 'a template'), child('SECTION', 'b', 'slide 2')] },
      // What a browser gives for the id: the first element in the tree, such as a paragraph of slide 1 or the title.
      getElementById: () => child('P', 'b', 'a paragraph in slide 1'),
      // A script of the deck moved slide 3 into a different element. A section in slide 1 has the id of slide 2.
      getElementsByTagName: () => [child('SECTION', 'a', 'slide 1'), child('SECTION', 'b', 'a section in slide 1'), child('SECTION', 'b', 'slide 2'), child('SECTION', 'c', 'slide 3, moved')],
      querySelectorAll: (selector: string) => (selector === 'aside[data-notes]' ? [{ style: { setProperty: (...args: unknown[]) => set.push(args) } }] : []),
      addEventListener: (_: string, run: () => void) => (ready = run),
    },
  });
  deckGets({ data: { 'pa-slide': 'b' }, source: host, stopImmediatePropagation() {} });
  assert.deepEqual(scrolled, ['slide 2']);
  ready();
  assert.deepEqual(scrolled, ['slide 2', 'slide 2']);
  assert.deepEqual(set, [['display', 'none', 'important']]);
  deckGets({ data: { 'pa-slide': 'c' }, source: host, stopImmediatePropagation() {} });
  assert.deepEqual(scrolled, ['slide 2', 'slide 2', 'slide 3, moved']);
});

test('a different slide is shown with a message to the deck, and the address of the frame does not change', () => {
  type Listener = (event: any) => void;
  const listeners: Record<string, Listener> = {};
  const element = (more: object = {}) => ({ style: {}, clientWidth: 800, clientHeight: 600, addEventListener(type: string, run: Listener) { listeners[`${(this as any).name}:${type}`] = run; }, ...more });
  const scrolled: string[] = [];
  const moved: string[] = [];
  const timers = new Map<number, () => void>();
  let deckGets: Listener = () => {};
  let answers = true;
  const host: any = { addEventListener: (type: string, run: Listener) => (listeners[`host:${type}`] = run), postMessage: (data: unknown) => listeners['host:message']!({ data, source: view }) };
  const view = { location: { replace: (to: string) => moved.push(to) }, postMessage: (data: unknown) => answers && deckGets({ data, source: host, stopImmediatePropagation() {} }) };
  const elements: Record<string, any> = {
    'pa-deck': { textContent: JSON.stringify({ src: 'https://f.example/deck', width: 800, height: 600, slides: ['one', 'two'] }) },
    artifact: element({ name: 'frame', contentWindow: view }), stage: element(), 'deck-previous': element({ name: 'previous' }), 'deck-next': element({ name: 'next' }), 'deck-count': element(),
  };
  vm.runInNewContext(SLIDE_SCRIPT, {
    window: { parent: host, addEventListener: (_: string, run: Listener) => (deckGets = run) },
    document: { body: { children: ['one', 'two'].map(id => ({ tagName: 'SECTION', id, scrollIntoView: () => scrolled.push(id) })) }, getElementsByTagName: () => [], addEventListener() {} },
  });
  vm.runInNewContext(DECK_SCRIPT, {
    window: host,
    document: { readyState: 'complete', getElementById: (id: string) => elements[id], addEventListener() {} },
    ResizeObserver: class { observe(): void {} },
    setTimeout: (run: () => void) => (timers.set(timers.size + 1, run), timers.size),
    clearTimeout: (id: number) => timers.delete(id),
  });
  listeners['frame:load']!({});
  listeners['next:click']!({});
  listeners['previous:click']!({});
  listeners['next:click']!({});
  assert.deepEqual(scrolled, ['two', 'one', 'two']);
  assert.equal(timers.size, 0, 'the deck answered');
  assert.deepEqual(moved, []);
  // A different document is in the frame. The deck comes back, as a new document, at the slide that the person selected.
  answers = false;
  listeners['previous:click']!({});
  for (const run of [...timers.values()]) run();
  assert.deepEqual(moved, ['https://f.example/deck']);
  // A message that is not from the application page does nothing.
  deckGets({ data: { 'pa-slide': 'two' }, source: {}, stopImmediatePropagation: () => assert.fail() });
  assert.equal(scrolled.length, 3);
});

test('byteRange', () => {
  assert.deepEqual(byteRange('bytes=2-5', 10), { start: 2, end: 5 });
  assert.deepEqual(byteRange('bytes=2-', 10), { start: 2, end: 9 });
  assert.deepEqual(byteRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.deepEqual(byteRange('bytes=-30', 10), { start: 0, end: 9 });
  assert.deepEqual(byteRange('bytes=0-99', 10), { start: 0, end: 9 });
  assert.equal(byteRange('bytes=10-', 10), 'unsatisfiable');
  assert.equal(byteRange('bytes=-0', 10), 'unsatisfiable');
  assert.equal(byteRange('bytes=0-', 0), 'unsatisfiable');
  for (const other of [undefined, 'bytes=-', 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=a-b']) assert.equal(byteRange(other, 10), null, String(other));
});

test('the sign-in sends a person only to a page of this home', () => {
  for (const good of ['/a/abcdefgh12', '/a/abcdefgh12?version=v1-2', '/a/abcdefgh12/data']) assert.equal(safeReturn(good), good);
  for (const bad of [null, '', '//evil.example', 'https://evil.example/a/abcdefgh12', '/\\evil.example', '/a/abcdefgh12\r\nX: y', '/a/../oauth/authorize', '/sign-out', '/a/abcdefgh12#x', '/a/abcdefgh12?version=v1&x=1']) assert.equal(safeReturn(bad), '/', String(bad));
});

describe('a home with private artifacts', () => {
  let home: LocalHome;
  let asha: Client;
  let d: any;
  let now = new Date('2026-12-01T10:00:00Z');
  before(async () => {
    home = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 100_000; raw.dev_auth.anonymous_read = false; raw.oauth.sign_in = 'token'; }, start: { now: () => now } });
    asha = await home.connect('asha');
    d = await create(home, asha, 'page', 'index.html', { 'index.html': PAGE, 'lib/a.js': 'a' }, { capabilities: ['storage'] });
  });
  after(() => home.close());
  const MISSING = `/a/${'0'.repeat(16)}`;

  test('a missing and a hidden artifact give the same response, for a visitor', async () => {
    const visitor = new Browser(home);
    const answers = await Promise.all([pathOf(d), MISSING, `${pathOf(d)}?version=v1`, `${pathOf(d)}/data`, `${MISSING}/data`].map(async path => {
      const response = await visitor.get(path);
      const { date, ...headers } = Object.fromEntries(response.headers);
      return { status: response.status, headers, body: await response.text() };
    }));
    assert.equal(answers[0]!.status, 404);
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    assert.match(answers[0]!.body, /href="\/sign-in"/);
  });

  test('a person signs in from that page and comes back to the artifact', async () => {
    const vik = new Browser(home);
    const form = await (await vik.get('/sign-in', { Referer: d.id })).text();
    assert.ok(form.includes(`name="return" value="${pathOf(d)}"`));
    assert.ok(form.includes('type="password"'), 'this home asks for the token, as its OAuth page does');
    assert.ok((await (await vik.get('/sign-in', { Referer: 'https://evil.example/a/abcdefgh12' })).text()).includes('name="return" value="/"'));
    const done = await vik.signIn('vik', pathOf(d));
    assert.equal(done.headers.get('location'), pathOf(d));
    const cookie = done.headers.get('set-cookie')!;
    assert.match(cookie, /^__Host-pa-session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/);
    const response = await vik.get(pathOf(d));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('vary')!, /Accept.*Cookie/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(await response.text(), /Signed in as <b>Vik S\.<\/b>/);
  });

  test('the cookie shows the page, and never the descriptor', async () => {
    const browser = new Browser(home);
    await browser.signIn('asha');
    assert.equal((await browser.get(pathOf(d), { Accept: 'application/vnd.portable-artifact+json' })).status, 404);
    // The MCP endpoint takes tokens only.
    const mcp = await home.fetch(home.mcpUrl, { method: 'POST', headers: { Cookie: browser.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifact_list', arguments: {} } }) });
    assert.equal(mcp.status, 401);
  });

  test('a wrong token, a wrong user and a changed cookie do not sign in', async () => {
    const browser = new Browser(home);
    for (const form of [{ user: 'asha', token: 'x' }, { user: 'asha' }, { user: 'asha', token: home.tokenOf('ben') }, { user: 'nobody', token: 'x' }] as Record<string, string>[]) {
      const response = await browser.post('/sign-in', form);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('set-cookie'), null);
      assert.match(await response.text(), /class="problem"/);
    }
    await browser.signIn('vik');
    const [name, value] = browser.cookie.split('=') as [string, string];
    const [, signature] = value.split('.');
    const other = Buffer.from(JSON.stringify(['asha', 9999999999, 'x'])).toString('base64url');
    for (const bad of [`${other}.${signature}`, value.slice(0, -2), `${value}x`, '.', '', 'a.b.c', '%00']) {
      browser.cookie = `${name}=${bad}`;
      assert.equal((await browser.get(pathOf(d))).status, 404, bad);
    }
  });

  test('a form from a different site does nothing', async () => {
    const browser = new Browser(home);
    const form = { user: 'asha', token: home.tokenOf('asha') };
    for (const headers of [{}, { Origin: 'null' }, { Origin: CONTENT_URL }, { Origin: 'https://evil.example' }, { Origin: PUBLIC_URL, 'Sec-Fetch-Site': 'cross-site' }, { Origin: PUBLIC_URL, 'Sec-Fetch-Site': 'same-site' }] as Record<string, string>[]) {
      const response = await browser.post('/sign-in', form, headers);
      assert.equal(response.status, 403, JSON.stringify(headers));
      assert.equal(response.headers.get('set-cookie'), null);
    }
    await browser.signIn('asha');
    assert.equal((await browser.post('/sign-out', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await browser.get('/sign-out')).status, 405);
    assert.equal((await browser.get(pathOf(d))).status, 200, 'still signed in');
  });

  test('pages of the application let a browser say where a form comes from', async () => {
    // With "no-referrer" a browser sends "Origin: null" with the forms of the page itself.
    for (const path of ['/sign-in', '/', MISSING, '/oauth/authorize']) assert.equal((await new Browser(home).get(path)).headers.get('referrer-policy'), 'same-origin', path);
  });

  test('sign-out ends the session, also for a copy of the cookie, and a session ends by itself', async () => {
    const browser = new Browser(home);
    await browser.signIn('asha');
    const out = await browser.post('/sign-out', { return: pathOf(d) });
    assert.equal(out.status, 303);
    assert.match(out.headers.get('set-cookie')!, /Max-Age=0/);
    assert.equal((await browser.get(pathOf(d))).status, 404);

    await browser.signIn('asha');
    const before = now;
    now = new Date(before.getTime() + 11 * 3600_000);
    assert.equal((await browser.get(pathOf(d))).status, 200);
    now = new Date(before.getTime() + 13 * 3600_000);
    assert.equal((await browser.get(pathOf(d))).status, 404);
    now = before;
  });

  test('the files reach the frame at an address that nobody can guess, with no cookie, for a short time', async () => {
    const browser = new Browser(home);
    await browser.signIn('vik');
    const src = frameOf(await browser.text(pathOf(d)));
    const ok = await home.fetch(src);
    assert.equal(await ok.text(), PAGE);
    assert.match(ok.headers.get('cache-control')!, /^private/);
    assert.equal(await (await home.fetch(new URL('lib/a.js', src).href)).text(), 'a', 'a relative link works');
    assert.equal(frameOf(await browser.text(pathOf(d))), src, 'a second load can use what the browser has');

    // The plain address, with and without the cookie.
    const plain = `${CONTENT_URL}/a/${slugOf(d)}/v/v1/files/index.html`;
    assert.equal((await home.fetch(plain)).status, 404);
    assert.equal((await home.fetch(plain, { headers: { Cookie: browser.cookie } })).status, 404);
    // The signature is for one artifact, one version and one end.
    const other = await create(home, asha, 'page', 'index.html', { 'index.html': 'other' });
    await call(asha, 'artifact_edit', { id: d.id, base_version: 'v1', message: 'm', title: 'Second' });
    const [, , , , end, signature] = src.split('/') as string[];
    for (const bad of [src.replace(slugOf(d), slugOf(other)), src.replace('/v1/', '/v2/'), src.replace(`/${end}/`, `/${Number(end) + 1}/`), src.replace(signature!, 'A'.repeat(43)), src.replace(signature!, '')]) {
      assert.notEqual(bad, src);
      assert.equal((await home.fetch(bad)).status, 404, bad);
    }
    const before = now;
    now = new Date(before.getTime() + 59 * 60_000);
    assert.equal((await home.fetch(src)).status, 200);
    now = new Date(before.getTime() + 121 * 60_000);
    assert.equal((await home.fetch(src)).status, 404);
    now = before;
  });

  test('the start page lists the artifacts of the person who signed in, and none for a visitor', async () => {
    const browser = new Browser(home);
    assert.ok(!(await browser.text('/')).includes(slugOf(d)));
    await browser.signIn('ben');
    assert.ok((await browser.text('/')).includes(d.id));
  });

  test('the page runtime refuses a person who cannot see the artifact, the same as for one that is not there', async () => {
    const visitor = new Browser(home);
    const init = { specVersion: '0.2', capabilities: ['storage'] };
    const hidden = await visitor.runtime(d, 'artifact/initialize', init);
    assert.equal(hidden.status, 403);
    assert.deepEqual(await visitor.runtime({ id: PUBLIC_URL + MISSING }, 'artifact/initialize', init), hidden);
  });
});

test('"pick" never counts at a home that others can reach, also when OAuth is off', async () => {
  const home = await startLocalHome({
    configure: raw => {
      raw.public_url = 'https://home.example';
      raw.oauth = { enabled: false, sign_in: 'pick' };
      for (const token of raw.dev_auth.tokens) token.token = `test-only-${token.user}-${'x'.repeat(24)}`;
    },
  });
  try {
    const ask = (body: Record<string, string>) =>
      fetch(`http://127.0.0.1:${home.running.appPort}/sign-in`, { method: 'POST', redirect: 'manual', headers: { Origin: 'https://home.example' }, body: new URLSearchParams(body) });
    const refused = await ask({ user: 'asha' });
    assert.equal(refused.status, 200);
    assert.equal(refused.headers.get('set-cookie'), null);
    assert.equal((await ask({ user: 'asha', token: home.tokenOf('asha') })).status, 303);
  } finally {
    await home.close();
  }
});

describe('the page runtime at the address of an artifact', () => {
  let home: LocalHome;
  let d: any;
  let plain: any;
  const people: Record<string, Browser> = {};
  before(async () => {
    home = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 100_000; } });
    const asha = await home.connect('asha');
    d = await create(home, asha, 'page', 'index.html', { 'index.html': PAGE }, { capabilities: ['storage', 'model'] });
    plain = await create(home, asha, 'page', 'index.html', { 'index.html': PAGE });
    for (const user of ['asha', 'ben', 'vik']) await (people[user] = new Browser(home)).signIn(user);
    people.visitor = new Browser(home);
  });
  after(() => home.close());
  const INIT = { specVersion: '0.2', capabilities: ['storage', 'model'] };

  test('the settings in the page name the frame, the route and what the version declares', async () => {
    const block = /<script type="application\/json" id="pa-runtime-settings">([^<]*)<\/script>/.exec(await people.visitor!.text(pathOf(d)));
    assert.deepEqual(JSON.parse(block![1]!), { frame: 'artifact', endpoint: `${pathOf(d)}/runtime?version=v1`, address: d.id, signIn: `/sign-in?return=${encodeURIComponent(pathOf(d))}`, capabilities: ['storage', 'model'] });
  });

  test('answers artifact/initialize for a person, for a visitor, and for a page that declares nothing', async () => {
    const asha = (await people.asha!.runtime(d, 'artifact/initialize', INIT)).body.result;
    assert.deepEqual(asha.capabilities.storage.scopes, ['user', 'shared']);
    assert.deepEqual(asha.reasons, { model: 'not_supported' });
    // The same value as `access.user_id` of the descriptor over MCP.
    assert.equal(asha.user.id, (await call(await home.connect('asha'), 'artifact_describe', { id: d.id })).data.access.user_id);
    const visitor = (await people.visitor!.runtime(d, 'artifact/initialize', INIT)).body.result;
    assert.equal(visitor.user, null);
    assert.equal(visitor.reasons.storage, 'sign_in_required');
    assert.equal((await people.asha!.runtime(plain, 'artifact/initialize', INIT)).body.result.reasons.storage, 'not_declared');
    assert.equal((await people.asha!.runtime(d, 'tools/call')).body.error.code, -32601);
  });

  test('refuses a call that the host script sends for a person who is not signed in any more', async () => {
    const idOf = async (user: string) => (await people[user]!.runtime(d, 'artifact/initialize', INIT)).body.result.user.id;
    const [asha, ben] = [await idOf('asha'), await idOf('ben')];
    // The approval in the tab is from Asha. The cookie of the browser is now from Ben.
    const send = async (user: string, sent: string) => {
      const response = await home.fetch(`${d.id}/runtime?version=v1`, {
        method: 'POST',
        headers: { Origin: PUBLIC_URL, 'Content-Type': 'application/json', 'x-portable-artifact-runtime': '1', Cookie: people[user]!.cookie },
        body: JSON.stringify({ method: 'storage/set', params: { scope: 'shared', key: 'mixed', value: sent }, user: sent }),
      });
      return (await response.json()) as any;
    };
    assert.equal((await send('ben', asha)).error.data.code, 'forbidden');
    assert.equal((await people.ben!.runtime(d, 'storage/get', { scope: 'shared', key: 'mixed' })).body.result.revision, null);
    assert.ok((await send('ben', ben)).result.revision);
    await people.ben!.runtime(d, 'storage/delete', { scope: 'shared', key: 'mixed' });
  });

  test('keeps the data of each person apart, and a visitor writes nothing', async () => {
    const set = { scope: 'user', key: 'k', value: 'of asha' };
    assert.ok((await people.asha!.runtime(d, 'storage/set', set)).body.result.revision);
    assert.equal((await people.ben!.runtime(d, 'storage/get', { scope: 'user', key: 'k' })).body.result.value, null);
    assert.equal((await people.asha!.runtime(d, 'storage/get', { scope: 'user', key: 'k' })).body.result.value, 'of asha');
    const refused = (await people.visitor!.runtime(d, 'storage/set', { ...set, scope: 'shared' })).body.error.data;
    assert.deepEqual({ code: refused.code, reason: refused.reason }, { code: 'not_given', reason: 'sign_in_required' });
  });

  test('takes a request only from the script of its own page', async () => {
    for (const headers of [
      { 'x-portable-artifact-runtime': undefined },
      { Origin: undefined },
      { Origin: 'null' },
      { Origin: CONTENT_URL },
      { 'Sec-Fetch-Site': 'same-site' },
      { 'Content-Type': 'text/plain' },
    ] as Record<string, string | undefined>[]) {
      const answer = await people.asha!.runtime(d, 'storage/set', { scope: 'shared', key: 'attack', value: 1 }, headers);
      assert.equal(answer.status, 403, JSON.stringify(headers));
    }
    assert.equal((await people.asha!.runtime(d, 'storage/get', { scope: 'shared', key: 'attack' })).body.result.value, null);
    const preflight = await home.fetch(`${d.id}/runtime`, { method: 'OPTIONS', headers: { Origin: CONTENT_URL, 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.equal((await people.asha!.runtime(d, 'artifact/initialize', INIT, {}, '?version=none')).status, 403);
  });

  test('the owner, and nobody else, reads and clears the shared data', async () => {
    const path = `${pathOf(d)}/data`;
    await people.vik!.runtime(d, 'storage/set', { scope: 'shared', key: '<b>key</b>', value: '</pre><script>alert(1)</script>' });
    for (let i = 0; i < 26; i += 1) await people.vik!.runtime(d, 'storage/set', { scope: 'shared', key: `key-${i}`, value: i });

    assert.ok((await people.asha!.text(pathOf(d))).includes(`href="${path}"`));
    for (const user of ['ben', 'vik', 'visitor']) {
      assert.ok(!(await people[user]!.text(pathOf(d))).includes(`href="${path}"`), user);
      assert.equal((await people[user]!.get(path)).status, 404, user);
      assert.equal((await people[user]!.post(path, { confirm: 'yes' })).status, 404, user);
    }
    const page = await people.asha!.text(path);
    assert.ok(page.includes('&lt;b&gt;key&lt;/b&gt;') && page.includes('&lt;/pre&gt;&lt;script&gt;'));
    assert.ok(!page.includes('<script'));
    assert.ok(!page.includes('of asha'), 'the data of one person is not in it');
    const more = /href="([^"]+\/data\?cursor=[^"]+)"/.exec(page)![1]!;
    assert.match(await people.asha!.text(more), /key-9/);
    assert.equal((await people.asha!.get(`${path}?cursor=!`)).status, 303);

    assert.equal((await people.asha!.post(path, { confirm: 'yes' }, { Origin: CONTENT_URL })).status, 403);
    await people.asha!.post(path, {});
    const there = async () => (await people.asha!.runtime(d, 'storage/list', { scope: 'shared' })).body.result.keys.length;
    assert.equal(await there(), 27);
    const cleared = await people.asha!.post(path, { confirm: 'yes' });
    assert.equal(cleared.status, 303);
    assert.equal(await there(), 0);
    assert.match(await people.asha!.text(cleared.headers.get('location')!), /The shared data is removed/);
    assert.equal((await people.asha!.runtime(d, 'storage/get', { scope: 'user', key: 'k' })).body.result.value, 'of asha', 'private data stays');
  });

  test('has a rate limit of its own, so a page cannot keep a person from the home', async () => {
    const limited = await startLocalHome({ configure: raw => { raw.rate_limit_per_minute = 12; } });
    try {
      const made = await create(limited, await limited.connect('asha'), 'page', 'index.html', { 'index.html': PAGE }, { capabilities: ['storage'] });
      const browser = new Browser(limited);
      await browser.signIn('asha');
      const statuses = [];
      for (let i = 0; i < 30; i += 1) statuses.push((await browser.runtime(made, 'artifact/initialize', INIT)).status);
      assert.equal(statuses.filter(s => s === 200).length, 24);
      assert.equal(statuses.at(-1), 429);
      assert.equal((await browser.get(pathOf(made))).status, 200);
    } finally {
      await limited.close();
    }
  });
});
