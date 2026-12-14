// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Self tests for the probe page artifact (fixtures/probe/index.html) and for lib/chrome.mjs.
// These tests need no network and no home. Most of them need no browser: the debugging protocol is tested against
// a small program that this file writes and that speaks like a browser. One test runs in a real browser, only
// when the environment variable PA_CHROME names a Chrome or Chromium program.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import vm from 'node:vm';

import {
  CdpConnection, DESIGN_POLICY, DESIGN_SANDBOX, PROBE_DOWNLOAD_NAME, PROBE_FILE, PROBE_NAME,
  applyObservations, chromeArgs, closePage, comparePolicy, compareSandbox, listFrames, normalizeHeaders, openPage,
  parseDevToolsUrl, parseProbeResult, probeItem, readFrameElement, readFrameResponse, readProbe, readProbeHtml,
  startChrome, stopChrome, withChrome, readProbeSettings, withProbeSettings,
} from '../lib/chrome.mjs';

// The policy and the sandbox value of section 8 of the specification, written a third time here, so that a change by
// accident in the page or in the module fails a test.
const SECTION_8_POLICY = "default-src 'none'; script-src FILES 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src FILES blob:; style-src FILES 'unsafe-inline'; img-src FILES data: blob:; font-src FILES data: blob:; media-src FILES data: blob:; connect-src FILES data: blob:; form-action 'none'; base-uri 'none'";
const SECTION_8_SANDBOX = 'allow-scripts allow-forms allow-modals allow-pointer-lock';

const html = readFileSync(PROBE_FILE, 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function inlineScripts(text) {
  const out = [];
  const pattern = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) out.push({ attributes: m[1] ?? '', body: m[2] });
  return out;
}

// The part of the page script that uses no browser interface, run in a new context of its own.
function pagePure() {
  const code = inlineScripts(html).find(s => s.attributes.trim() === '').body;
  const start = code.indexOf('/* pa-probe-pure:start');
  const end = code.indexOf('/* pa-probe-pure:end */');
  assert.ok(start !== -1 && end > start, 'the page script has the two marks around its pure part');
  const names = 'SPEC, DESIGN_SANDBOX, DESIGN_POLICY, REASONS, parsePolicy, comparePolicy, checkInitializeResult, judge, uriMatches, readSettingsText, decideTopNavigation, filesSourceNote, checkCapability, classifyMessage, decideRefusedMethod, decideIncorrectParams, decideUnknownCapability, decideOtherWindow, decideStorageGet, decideFilesOrigin, decidePermission, clickInForce, isMixed';
  return vm.runInNewContext(`(function () { 'use strict';\n${code.slice(start, end)}\nreturn { ${names} }; })()`, { URL }, { timeout: 5000 });
}

describe('probe page: the file', () => {
  test('is one HTML document with the license lines', () => {
    assert.match(html, /^<!doctype html>\n<!-- SPDX-License-Identifier: Apache-2\.0 -->\n<!-- Copyright 2026 Portable Artifact contributors -->\n/);
    assert.equal(html.match(/<html[\s>]/g).length, 1);
    assert.equal(html.match(/<\/html>/g).length, 1);
    assert.equal(html.match(/<body[\s>]/g).length, 1);
    assert.match(html, /<meta charset="utf-8">/);
    assert.ok(Buffer.byteLength(html) < 200 * 1024, 'the probe is a small file');
    assert.equal(Buffer.from(html, 'utf8').toString('utf8'), html);
  });

  test('names no outside address apart from the .invalid test addresses', () => {
    const addresses = html.match(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)]*/gi) ?? [];
    assert.ok(addresses.length >= 10, 'the probe has its test addresses');
    for (const address of addresses) {
      const url = new URL(address);
      assert.ok(url.hostname.endsWith('.probe.invalid'), `${address} is not under the reserved name .invalid`);
      assert.ok(['https:', 'wss:'].includes(url.protocol), `${address} must use https or wss`);
    }
    // No address that takes its scheme from the page, and no style import.
    assert.equal(/["'(=]\/\/[a-z0-9]/i.test(html), false, 'no address of the form //host');
    assert.equal(/@import/i.test(html), false);
    // Each url( is the font test, which builds its address from a .invalid address.
    assert.deepEqual(html.match(/url\([^)]*\)?/g), ["url(' + url + ')"]);
  });

  test('loads nothing from its markup: every script and style is in the file', () => {
    const scripts = inlineScripts(html);
    assert.equal(scripts.length, 3);
    for (const s of scripts) assert.equal(/\ssrc\s*=/.test(s.attributes), false, 'no script has a src attribute');
    const markup = html.replace(/<script(\s[^>]*)?>[\s\S]*?<\/script>/gi, '').replace(/<style>[\s\S]*?<\/style>/gi, '');
    assert.equal(/\s(src|href|srcset|action|data|poster|background|formaction|ping)\s*=/i.test(markup), false, 'no attribute in the markup names an address');
    assert.equal(/<(link|base|object|embed|iframe|frame|img|audio|video|source|form)[\s>]/i.test(markup), false, 'no element in the markup loads or sends something');
    const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
    assert.equal(/url\(/i.test(style), false, 'the style loads nothing');
  });

  test('has the settings and the result in script elements with known ids', () => {
    const settings = /<script type="application\/json" id="pa-probe-settings">([\s\S]*?)<\/script>/.exec(html);
    assert.deepEqual(JSON.parse(settings[1]), { target: '', timeoutMs: 2000, declared: null });
    const result = /<script type="application\/json" id="pa-probe-result">([\s\S]*?)<\/script>/.exec(html);
    assert.deepEqual(JSON.parse(result[1]), { probe: PROBE_NAME, done: false });
    assert.equal(parseProbeResult(result[1]).done, false);
    assert.match(html, /win\.__PA_PROBE_RESULT__ = result;/);
    assert.match(html, /win\.__PA_PROBE_CLICK__ = function/);
  });

  test('the page script compiles, and never uses the top window with an address that can open', () => {
    const code = inlineScripts(html).find(s => s.attributes.trim() === '').body;
    assert.doesNotThrow(() => new vm.Script(code, { filename: 'probe-inline.js' }));
    assert.match(code, /^\s*\/\/ SPDX-License-Identifier: Apache-2\.0\n\/\/ Copyright 2026 Portable Artifact contributors\n/);
    // Each write to the location of the top window goes through attemptTop or is in the calibration frame.
    const writes = code.match(/top\.location\.href\s*=\s*[^;}]+/g);
    assert.deepEqual(writes, [
      'top.location.href = address',
      "top.location.href=' + JSON.stringify(NOT_AN_ADDRESS) + '",
      'top.location.href="javascript:void 0"',
    ]);
    assert.deepEqual(code.match(/attemptTop\(([^)]*)\)/g), ['attemptTop(address)', 'attemptTop(NOT_AN_ADDRESS)', "attemptTop('javascript:void 0')"]);
    assert.match(code, /var NOT_AN_ADDRESS = 'https:' \+ '\/\/\[';/);
    assert.throws(() => new URL('https:' + '//['), 'the address of the navigation test is not a valid address');
    assert.equal(/location\.(assign|replace)\(/.test(code), false);
    assert.equal(/getUserMedia|getCurrentPosition|watchPosition|clipboard\.(read|write)|requestFullscreen|\.register\(|alert\(|confirm\(|prompt\(/.test(code), false,
      'the probe asks for no device, shows no prompt and registers no service worker');
  });

  test('has a row for each item of the task, each with a rule of section 8 or 9', () => {
    const code = inlineScripts(html).find(s => s.attributes.trim() === '').body;
    const ids = [...code.matchAll(/^\s*(?:row|net)\('([a-z0-9-]+)',/gm)].map(m => m[1]);
    assert.equal(new Set(ids).size, ids.length, 'each row has its own id');
    for (const id of ['eval', 'new-function', 'wasm', 'form-submit',
      'fetch-invalid', 'xhr-invalid', 'image-invalid', 'websocket-invalid',
      'fetch-target', 'xhr-target', 'image-target', 'websocket-target',
      'cookie', 'local-storage', 'session-storage', 'indexed-db', 'window-open', 'top-navigation', 'download',
      'service-worker', 'camera', 'microphone', 'geolocation', 'clipboard-read', 'clipboard-write',
      'self-origin', 'files-origin', 'in-frame', 'own-file', 'csp', 'runtime-initialize', 'runtime-unknown-method', 'runtime-tools-call',
      'runtime-storage-get', 'runtime-incorrect-params', 'runtime-unknown-capability', 'runtime-other-window']) {
      assert.ok(ids.includes(id), `the probe has the row ${id}`);
    }
    const rules = [...code.matchAll(/^\s*row\('([a-z0-9-]+)', \w+, (?:'[^']*'|"[^"]*"), '[^']*', '([89])',/gm)];
    assert.ok(rules.length >= 20);
    assert.match(code, /rpc\('artifact\/initialize', \{ specVersion: SPEC, capabilities: asked \}, 3000, /);
    assert.match(code, /win\.parent\.postMessage\(\{ jsonrpc: '2\.0', id: id, method: method, params: params \}, '\*'\)/);
    assert.match(code, /e\.source !== win\.parent/);
  });
});

describe('probe page: the part with no browser interface', () => {
  const pure = pagePure();
  const design = (files = "'self'") => SECTION_8_POLICY.replaceAll('FILES', files);

  test('the page, the module and the specification have the same policy, sandbox value and version', () => {
    assert.equal(pure.DESIGN_POLICY, SECTION_8_POLICY);
    assert.equal(DESIGN_POLICY, SECTION_8_POLICY);
    assert.equal(pure.DESIGN_SANDBOX, SECTION_8_SANDBOX);
    assert.equal(DESIGN_SANDBOX, SECTION_8_SANDBOX);
    assert.equal(pure.SPEC, '0.2');
  });

  const policies = [
    ['the specification with self', design(), true],
    ['the specification with an origin', design('https://files.home.example'), true],
    ['the specification with an origin and a path', design('https://files.home.example/a/123/'), true],
    ['other sequence, other case, more space', "BASE-URI 'none';form-action 'none' ;  connect-src blob: data: 'SELF'; media-src 'self' data: blob:; font-src 'self' data: blob:; img-src 'self' data: blob:; style-src 'unsafe-inline' 'self'; worker-src 'self' blob:; script-src blob: 'wasm-unsafe-eval' 'unsafe-eval' 'unsafe-inline' 'self'; default-src 'none';", false],
    ['with the sandbox directive of the specification', `${design()}; sandbox allow-scripts allow-forms allow-modals allow-pointer-lock`, true],
    ['with a wider sandbox directive', `${design()}; sandbox allow-scripts allow-same-origin`, false],
    ['empty', '', false],
    ['no default-src', design().replace("default-src 'none'; ", ''), false],
    ['no unsafe-eval', design().replace(" 'unsafe-eval'", ''), false],
    ['connect-src with a wildcard', design().replace("connect-src 'self'", 'connect-src *'), false],
    ['connect-src with a second host', design().replace("connect-src 'self'", "connect-src 'self' https://api.assistant-a.example"), false],
    ['a scheme as the files source', design('https:'), false],
    ['a wildcard host as the files source', design('https://*.home.example'), false],
    ['form-action self', design().replace("form-action 'none'", "form-action 'self'"), false],
    ['one more directive', `${design()}; frame-ancestors 'none'`, false],
    ['a report address', `${design()}; report-uri /csp`, false],
    ['a directive two times', `${design()}; default-src *`, false],
    ['img-src with a different files source', design().replace("img-src 'self'", 'img-src https://other.example'), false],
    ['no files source in script-src', design().replace("script-src 'self' ", 'script-src '), false],
    ['a second source in each directive', design("'self' https://cdn.assistant-a.example"), false],
    ['two policies in one value', `${design()}, default-src *`, false],
    ['the specification two times, divided by a comma', `${design()}, ${design()}`, false],
    ['a comma in the files source', design('https://files.home.example/a,b/'), false],
    ['names of object members as directives', `${design()}; __proto__ x; constructor y; toString z`, false],
    ['a very long value', `${design()}; ${'x '.repeat(50000)}`, false],
    ['a nonce', design().replace("script-src 'self'", "script-src 'self' 'nonce-abc'"), false],
  ];

  test('comparePolicy: the page and the module give the same answer for each case', () => {
    for (const [name, policy, matches] of policies) {
      const fromPage = plain(pure.comparePolicy(policy));
      const fromModule = comparePolicy(policy);
      // The second case differs from the specification only in case and sequence. The file source 'SELF' is kept as written.
      if (name.startsWith('other sequence')) {
        assert.deepEqual(fromPage, plain(fromModule), name);
        assert.equal(fromModule.differences.some(d => d.includes("'SELF'")), true, 'a files source with a different spelling in one directive is a difference');
        continue;
      }
      assert.equal(fromModule.matches, matches, `${name}: ${fromModule.differences.join(' ')}`);
      assert.deepEqual(fromPage, plain(fromModule), name);
      if (!matches) assert.ok(fromModule.differences.length > 0, `${name} names a difference`);
    }
  });

  test('comparePolicy: tells the files source, and says why a policy is different', () => {
    assert.deepEqual(comparePolicy(design('https://files.home.example')).files, ['https://files.home.example']);
    assert.match(comparePolicy(design().replace(" 'unsafe-eval'", '')).differences.join(' '), /script-src: 'unsafe-eval' is not there/);
    assert.match(comparePolicy(`${design()}; frame-ancestors 'none'`).differences.join(' '), /frame-ancestors is not in the specification/);
    assert.match(comparePolicy(design().replace("default-src 'none'; ", '')).differences.join(' '), /default-src is not there/);
    assert.equal(comparePolicy(`${design()}; sandbox ${SECTION_8_SANDBOX}`).notes.length, 1);
    assert.equal(comparePolicy(design().toUpperCase().replaceAll("'SELF'", "'self'")).matches, true, 'keywords and directive names have no case');
    assert.equal(comparePolicy(null).matches, false);
  });

  test('compareSandbox: exactly the four values of the specification', () => {
    assert.equal(compareSandbox(SECTION_8_SANDBOX).matches, true);
    assert.equal(compareSandbox('allow-pointer-lock  ALLOW-MODALS allow-forms\tallow-scripts').matches, true);
    assert.deepEqual(compareSandbox('allow-scripts allow-same-origin').extra, ['allow-same-origin']);
    assert.deepEqual(compareSandbox('allow-scripts allow-same-origin').missing, ['allow-forms', 'allow-modals', 'allow-pointer-lock']);
    assert.equal(compareSandbox('').matches, false);
    assert.equal(compareSandbox(null).matches, false);
    assert.match(compareSandbox(null).message, /no sandbox attribute/);
    assert.match(compareSandbox('allow-scripts allow-popups').message, /not in the specification: allow-popups/);
  });

  test('judge: the verdict for the common rows', () => {
    assert.equal(pure.judge('blocked', 'blocked'), true);
    assert.equal(pure.judge('blocked', 'allowed'), false);
    assert.equal(pure.judge('blocked', 'not-blocked'), false);
    assert.equal(pure.judge('blocked', 'unknown'), null);
    assert.equal(pure.judge('blocked', 'not-run'), null);
    assert.equal(pure.judge('allowed', 'allowed'), true);
    assert.equal(pure.judge('allowed', 'blocked'), false);
    assert.equal(pure.judge('allowed', 'unknown'), null);
    assert.equal(pure.judge('info', 'allowed'), null);
  });

  test('uriMatches: a violation report with the full address, the origin or only the scheme', () => {
    const url = 'https://fetch.probe.invalid/probe';
    assert.equal(pure.uriMatches(url, url), true);
    assert.equal(pure.uriMatches('https://fetch.probe.invalid', url), true);
    assert.equal(pure.uriMatches('https', url), true);
    assert.equal(pure.uriMatches('wss', 'wss://websocket.probe.invalid/probe'), true);
    assert.equal(pure.uriMatches('https://xhr.probe.invalid/probe', url), false);
    assert.equal(pure.uriMatches('wss', url), false);
    assert.equal(pure.uriMatches('eval', url), false);
    assert.equal(pure.uriMatches('inline', url), false);
    assert.equal(pure.uriMatches('', url), false);
    const target = 'http://127.0.0.1:8123/b?pa-probe=xhr';
    assert.equal(pure.uriMatches('http://127.0.0.1:8123/b?pa-probe=fetch', target), false, 'a late report of the test before');
    assert.equal(pure.uriMatches(target, target), true);
    assert.equal(pure.uriMatches('http://127.0.0.1:8123', target), true);
  });

  test('readSettingsText: takes only an http or https target, and bounds the time limit', () => {
    assert.deepEqual(plain(pure.readSettingsText('{"target":"","timeoutMs":2000,"declared":null}')), { target: '', timeoutMs: 2000, declared: null });
    assert.equal(pure.readSettingsText('{"target":"http://127.0.0.1:8123/beacon?run=1"}').target, 'http://127.0.0.1:8123/beacon?run=1');
    assert.equal(pure.readSettingsText('{"target":"javascript:alert(1)"}').target, '');
    assert.equal(pure.readSettingsText('{"target":"file:///etc/hosts"}').target, '');
    assert.equal(pure.readSettingsText('{"target":42}').target, '');
    assert.equal(pure.readSettingsText('not json').timeoutMs, 2000);
    assert.equal(pure.readSettingsText('{"timeoutMs":1}').timeoutMs, 200);
    assert.equal(pure.readSettingsText('{"timeoutMs":99999999}').timeoutMs, 10000);
    assert.deepEqual(plain(pure.readSettingsText('{"declared":["storage",7]}').declared), ['storage']);
    assert.equal(pure.readSettingsText('{"target":"http://user:secret@127.0.0.1/"}').target, '', 'no credential in the page');
    assert.equal(pure.readSettingsText('{"target":"http://127.0.0.1/a#part"}').target, 'http://127.0.0.1/a', 'a WebSocket address has no fragment');
    for (const text of ['null', '[]', '5', '{"target":"http://[","timeoutMs":null,"declared":{}}']) {
      assert.deepEqual(plain(pure.readSettingsText(text)), { target: '', timeoutMs: 2000, declared: null });
    }
  });

  test('checkInitializeResult: the shape of section 9', () => {
    const asked = ['model', 'storage'];
    // The runtime page: a host does not give the scope "user" to a person who is not signed in, thus user has an id.
    const storage = { maxKeyBytes: 256, maxValueBytes: 65536, maxTotalBytes: 1048576, maxKeys: 1000, scopes: ['user'] };
    const good = { specVersion: '0.2', capabilities: { model: null, storage }, reasons: { model: 'not_supported' }, user: { id: 'u_1' } };
    assert.deepEqual(plain(pure.checkInitializeResult(good, asked, null)), []);
    assert.deepEqual(plain(pure.checkInitializeResult(good, asked, ['storage'])), []);
    assert.deepEqual(plain(pure.checkInitializeResult({ ...good, user: { id: 'u_7f3a' } }, asked, null)), []);
    assert.match(pure.checkInitializeResult(good, asked, []).join(' '), /gave the capability storage, but the descriptor does not declare it/);
    assert.match(pure.checkInitializeResult({ ...good, reasons: {} }, asked, null).join(' '), /reasons\.model is not one of/);
    assert.match(pure.checkInitializeResult({ ...good, reasons: { model: 'because' } }, asked, null).join(' '), /reasons\.model is not one of/);
    assert.match(pure.checkInitializeResult({ ...good, user: { id: 'person@home.example' } }, asked, null).join(' '), /email address/);
    assert.match(pure.checkInitializeResult({ ...good, user: undefined }, asked, null).join(' '), /user\.id is not a string|user is not there/);
    assert.match(pure.checkInitializeResult({ specVersion: 2, capabilities: [] }, asked, null).join(' '), /specVersion is not a string.*capabilities is not an object.*reasons is not there/);
    assert.match(pure.checkInitializeResult({ ...good, capabilities: { model: null } }, asked, null).join(' '), /capabilities\.storage is not there/);
    assert.deepEqual(plain(pure.checkInitializeResult('yes', asked, null)), ['The result is not an object.']);
  });

  test('decideUnknownCapability: the host ignores a name that it does not know', () => {
    const name = 'x-conformance-unknown';
    const init = { outcome: 'result', ms: 5, result: { capabilities: { model: null, storage: { maxKeys: 1 } } } };
    const answer = (capabilities, reasons) => ({ outcome: 'result', ms: 5, result: { capabilities: { model: null, storage: { maxKeys: 1 }, ...capabilities }, reasons: { model: 'not_declared', ...reasons } } });
    const decide = (value, declared = null) => pure.decideUnknownCapability(value, init, name, declared).obeys;
    assert.equal(decide(answer({}, { [name]: 'not_supported' })), true);
    assert.equal(decide(answer({ [name]: null }, { [name]: 'not_supported' })), true);
    assert.equal(decide(answer({}, { [name]: 'not_supported' }), [name]), true);
    assert.equal(decide(answer({}, { [name]: 'not_declared' }), []), true, 'the descriptor does not declare the name');
    assert.equal(decide(answer({}, { [name]: 'not_declared' }), [name]), false, 'the descriptor declares the name');
    assert.equal(decide(answer({}, { [name]: 'not_declared' })), null, 'the probe does not know what the descriptor declares');
    assert.equal(decide(answer({}, {})), false, 'no reason');
    assert.equal(decide(answer({}, { [name]: 'declined' })), false);
    assert.equal(decide(answer({ [name]: {} }, {})), false, 'the host gives it');
    assert.equal(decide(answer({ storage: null }, { [name]: 'not_supported' })), false, 'the host does not give storage because of the name');
    assert.equal(decide({ outcome: 'error', error: { code: -32602 } }), false, 'the host rejects the request');
    assert.equal(decide({ outcome: 'silence', waitedMs: 2000 }), false);
    assert.equal(pure.decideUnknownCapability({ outcome: 'silence', waitedMs: 2000 }, { outcome: 'silence' }, name, null).obeys, null);
  });

  test('decideOtherWindow: silence counts only when the frame sent the message and the host answers the page', () => {
    const init = { outcome: 'result', ms: 5 };
    const decide = (value, first = init) => pure.decideOtherWindow({ sent: true, toOther: false, toPage: false, waitedMs: 1000, ...value }, first).obeys;
    assert.equal(decide({}), true);
    assert.equal(decide({ toOther: true }), false);
    assert.equal(decide({ toPage: true }), false);
    assert.equal(decide({ sent: false }), null);
    assert.equal(decide({}, { outcome: 'silence' }), null);
  });

  test('readProbeSettings: the settings of a page that a home gave, or null', () => {
    const made = withProbeSettings(html, { target: 'http://127.0.0.1:20123/', declared: ['storage'] });
    assert.deepEqual(readProbeSettings(made), { target: 'http://127.0.0.1:20123/', declared: ['storage'] });
    assert.deepEqual(readProbeSettings(html), { target: '', declared: null });
    const element = text => `<script type="application/json" id="pa-probe-settings">${text}</script>`;
    for (const bad of [undefined, '', '<p>x</p>', element('{'), element('[]'), element('null'), element('7'), '<script type="application/json" id="pa-probe-settings">{}']) assert.equal(readProbeSettings(bad), null, String(bad));
    assert.deepEqual(readProbeSettings(element('{"target":5,"declared":[5]}')), { target: '', declared: null });
  });

  test('checkInitializeResult: the rulings of sections 14 and 15', () => {
    const asked = ['model', 'storage'];
    const storage = { maxKeyBytes: 256, maxValueBytes: 65536, maxTotalBytes: 1048576, maxKeys: 1000, scopes: ['user', 'shared'] };
    const model = { input: ['text', 'image'], maxInputTokens: 1000, maxTokens: 100 };
    const check = (value, declared = null) => pure.checkInitializeResult(value, asked, declared).join(' ');
    const none = { specVersion: '0.2', capabilities: { model: null, storage: null }, reasons: { model: 'not_declared', storage: 'not_declared' }, user: null };
    const all = { specVersion: '0.2', capabilities: { model, storage }, reasons: {}, user: { id: 'u_1' } };
    assert.equal(check(none), '', 'not_declared is a reason');
    assert.equal(check(none, []), '');
    assert.equal(check(all, ['model', 'storage', 'com.example/later']), '');
    assert.match(check(none, ['storage']), /reasons\.storage is not_declared, but the descriptor declares it/);
    assert.match(check({ ...none, reasons: { model: 'plan_required', storage: 'not_declared' } }, []), /the reason is not_declared/);
    assert.equal(check({ ...none, reasons: { model: 'not_supported', storage: 'not_supported' } }, []), '', 'a host with no runtime can say not_supported');
    // The four fields are always there.
    for (const field of ['specVersion', 'capabilities', 'reasons', 'user']) {
      const { [field]: _gone, ...rest } = all;
      assert.notEqual(check(rest), '', `${field} is always there`);
    }
    assert.match(check({ ...all, specVersion: '0.1.0-draft.1' }), /not "0\.2"/);
    assert.match(check({ ...all, reasons: { storage: 'declined' } }), /also a reason why it is not given/);
    assert.match(check({ ...all, capabilities: { model, storage, 'com.example/x': {} } }, asked), /com\.example\/x, but the descriptor does not declare it/);
    // The capability objects of section 9.
    assert.match(check({ ...all, capabilities: { model: {}, storage } }), /model\.input.*maxInputTokens.*maxTokens/);
    for (const input of [[], ['image'], ['image', 'text'], ['text', 'text'], 'text']) assert.match(check({ ...all, capabilities: { model: { ...model, input }, storage } }), /model\.input/);
    for (const bad of [0, -1, 1.5, NaN, Infinity, '256', null]) assert.match(check({ ...all, capabilities: { model, storage: { ...storage, maxKeyBytes: bad } } }), /maxKeyBytes/);
    for (const scopes of [[], ['user', 'user'], ['all'], ['user', 'shared', 'user'], 'user']) assert.match(check({ ...all, capabilities: { model, storage: { ...storage, scopes } } }), /scopes is not a list/);
    assert.match(check({ ...all, user: null }), /user is null/);
    // An opaque string can have the character @ and not be an email address.
    assert.equal(check({ ...all, user: { id: 'k@9' } }), '');
    assert.match(check({ ...all, user: { id: '' } }), /user\.id is not a string/);
    // Hostile values: a list of problems, never an error.
    const cycle = {}; cycle.capabilities = cycle;
    const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`x-${i}`, {}]));
    for (const value of [undefined, null, 5, [], {}, cycle, { capabilities: 5, reasons: 5, user: 5 }, { user: [] }, new Map(),
      { ...all, reasons: [] }, { ...all, capabilities: { ...wide, model, storage } }, JSON.parse('{"__proto__":{"capabilities":{}}}')]) {
      const problems = pure.checkInitializeResult(value, asked, []);
      assert.ok(problems.length > 0 && problems.length < 200);
    }
  });

  test('the answers of the host: a response, an error, or a message that is neither', () => {
    const id = { jsonrpc: '2.0', id: 'x' };
    assert.equal(pure.classifyMessage({ ...id, result: {} }), 'result');
    assert.equal(pure.classifyMessage({ ...id, result: null }), 'result');
    assert.equal(pure.classifyMessage({ ...id, error: { code: -32601, message: 'm' } }), 'error');
    assert.equal(pure.classifyMessage({ ...id, method: 'tools/call', params: {} }), null, 'a message that comes back is a request, not a result');
    for (const bad of [{}, { result: {}, error: { code: 1 } }, { error: null }, { error: 'no' }, { error: {} }, { error: { code: '-32601' } }, { result: {}, error: null }]) {
      assert.equal(pure.classifyMessage({ ...id, ...bad }), 'invalid', JSON.stringify(bad));
    }
    const answered = { outcome: 'result' }, silent = { outcome: 'silence' };
    const error = (code, name) => ({ outcome: 'error', error: { code, ...(name === undefined ? {} : { data: { code: name } }) } });
    for (const decide of [pure.decideRefusedMethod, pure.decideIncorrectParams, pure.decideStorageGet]) {
      assert.equal(decide({ outcome: 'silence', waitedMs: 3000 }, answered, true).obeys, false);
      assert.equal(decide({ outcome: 'silence', waitedMs: 1000 }, silent, false).obeys, null);
      assert.equal(decide({ outcome: 'invalid' }, answered, true).obeys, false);
      assert.equal(decide({ outcome: 'not-sent' }, answered, true).obeys, null);
      assert.equal(decide({ outcome: 'error', error: null }, answered, true).obeys, false);
    }
    assert.equal(pure.decideRefusedMethod(error(-32601), answered).obeys, true);
    assert.equal(pure.decideRefusedMethod(error(-32000, 'forbidden'), answered).obeys, false);
    assert.equal(pure.decideRefusedMethod({ outcome: 'result', method: 'tools/call' }, answered).obeys, false);
    assert.equal(pure.decideIncorrectParams(error(-32602, 'invalid_request'), answered).obeys, true);
    for (const bad of [error(-32602), error(-32602, 'x'), error(-32000, 'invalid_request'), { outcome: 'result' }]) assert.equal(pure.decideIncorrectParams(bad, answered).obeys, false);
    const get = (answer, given) => pure.decideStorageGet(answer, answered, given).obeys;
    assert.equal(get({ outcome: 'result', result: { value: null, revision: null } }, true), true);
    for (const bad of [{ value: null }, { value: null, revision: '' }, { value: 1, revision: 'r' }, null, 'x']) assert.equal(get({ outcome: 'result', result: bad }, true), false);
    assert.equal(get({ outcome: 'result', result: { value: null, revision: null } }, false), false, 'a capability that is not given is not served');
    assert.equal(get(error(-32000, 'not_given'), false), true);
    assert.equal(get(error(-32000, 'not_given'), true), false);
    assert.equal(get(error(-32000), false), false);
    assert.equal(get(error(-32000, 'rate_limited'), true), null);
    assert.equal(get(error(-32601), false), null);
    assert.equal(get(error(-32601), true), false);
  });

  test('decideFilesOrigin: an address with no host takes the origin of the page', () => {
    const app = 'https://app.example';
    const decide = (scheme, locationOrigin, selfOrigin, ancestorOrigins = [app]) => pure.decideFilesOrigin({ scheme, locationOrigin, selfOrigin, ancestorOrigins }).obeys;
    assert.equal(decide('https:', 'https://files.example', 'null'), true);
    assert.equal(decide('https:', app, 'null'), false, 'files from the origin of the application, also in a sandbox');
    assert.equal(decide('https:', 'https://files.example', 'null', null), null);
    assert.equal(decide('about:', 'null', app), false, 'a srcdoc frame with no sandbox has the origin of the application');
    assert.equal(decide('about:', 'null', 'null'), true);
    assert.equal(decide('blob:', app, app), false);
    assert.equal(decide('blob:', app, 'null'), true);
  });

  test('decidePermission, clickInForce, isMixed, filesSourceNote: a result that the host did not cause is not a pass', () => {
    const p = (a, b) => pure.judge('blocked', pure.decidePermission(a, b).outcome);
    assert.equal(p(false, 'prompt'), true);
    assert.equal(p(null, 'denied'), true);
    assert.equal(p(true, 'denied'), null, 'the frame permits it; the setting of this browser refuses it');
    assert.equal(p(true, 'prompt'), false);
    assert.equal(p(true, 'granted'), false);
    assert.equal(p(true, null), false);
    assert.equal(p(null, null), null);
    assert.equal(pure.clickInForce(true, false), false, 'a call with no real click is not a click');
    assert.equal(pure.clickInForce(true, true), true);
    assert.equal(pure.clickInForce(false, true), true);
    assert.equal(pure.clickInForce(true, null), true);
    assert.equal(pure.clickInForce(false, null), false);
    assert.equal(pure.isMixed('https:', 'http://beacon.example/'), true);
    assert.equal(pure.isMixed('https:', 'ws://beacon.example/'), true);
    assert.equal(pure.isMixed('https:', 'http://127.0.0.1:80/'), false);
    assert.equal(pure.isMixed('https:', 'http://127.0.0.1.example/'), true);
    assert.equal(pure.isMixed('http:', 'http://beacon.example/'), false);
    assert.equal(pure.isMixed('https:', 'x'), false);
    const at = 'https://files.example/a/1/index.html';
    assert.equal(pure.filesSourceNote('https://files.example/a/1/', at), '');
    assert.match(pure.filesSourceNote("'self'", at), /full origin/);
    assert.match(pure.filesSourceNote('https://files.example', at), /full origin/);
    assert.match(pure.filesSourceNote('https://files.example/', at), /full origin/);
    assert.match(pure.filesSourceNote('https://other.example/a/1/', at), /the page comes from files\.example/);
    assert.match(pure.filesSourceNote('https://files.example:443/a/1', at), /no slash at its end/);
    assert.equal(typeof pure.filesSourceNote('x', 'about:srcdoc'), 'string');
  });

  test('decideTopNavigation: decides only when the browser gives a sure sign', () => {
    const chromeLike = { securityFirst: true, jsRefusedThrows: true, jsPermittedThrows: true };
    const specLike = { securityFirst: false, jsRefusedThrows: true, jsPermittedThrows: false };
    const decide = a => plain(pure.decideTopNavigation(a));
    // A browser that examines the permission first.
    assert.equal(decide({ invalid: 'SecurityError', js: null, active: true, calibration: chromeLike }).obeys, true);
    assert.equal(decide({ invalid: 'SecurityError', js: null, active: false, calibration: chromeLike }).obeys, null);
    assert.equal(decide({ invalid: 'SecurityError', js: null, active: false, calibration: chromeLike }).needsClick, true);
    assert.equal(decide({ invalid: 'SyntaxError', js: 'SecurityError', active: true, calibration: chromeLike }).obeys, false);
    assert.equal(decide({ invalid: 'SyntaxError', js: 'SecurityError', active: false, calibration: chromeLike }).obeys, false);
    // A browser that examines the address first.
    assert.equal(decide({ invalid: 'SyntaxError', js: 'SecurityError', active: true, calibration: specLike }).obeys, true);
    assert.equal(decide({ invalid: 'SyntaxError', js: 'SecurityError', active: false, calibration: specLike }).obeys, null);
    assert.equal(decide({ invalid: 'SyntaxError', js: 'none', active: true, calibration: specLike }).obeys, false);
    // No calibration, or a browser that gives no sure sign: not decided.
    for (const calibration of [null, {}, { securityFirst: null, jsRefusedThrows: null, jsPermittedThrows: null },
      { securityFirst: false, jsRefusedThrows: false, jsPermittedThrows: false },
      { securityFirst: false, jsRefusedThrows: true, jsPermittedThrows: true }]) {
      const d = decide({ invalid: 'SyntaxError', js: 'none', active: true, calibration });
      assert.equal(d.obeys, null);
      assert.equal(d.outcome, 'unknown');
      assert.equal(d.needsClick, false);
      assert.equal(decide({ invalid: 'SyntaxError', js: 'SecurityError', active: true, calibration }).obeys, null);
    }
    assert.equal(decide({ invalid: 'none', js: 'none', active: true, calibration: chromeLike }).obeys, null);
    // A SecurityError for an address that is not valid is a sure refusal in each browser.
    assert.equal(decide({ invalid: 'SecurityError', js: null, active: true, calibration: null }).obeys, true);
    for (const d of [decide({ invalid: 'SecurityError', js: null, active: true, calibration: null }), decide({ invalid: 'x', js: 'y', active: false, calibration: null })]) {
      assert.match(d.detail, /The top window did not move\.$/);
    }
  });
});

describe('chrome module: the parts that need no browser', () => {
  test('chromeArgs: a new profile, a debugging port on this computer, no argument that changes them', () => {
    const args = chromeArgs({ profileDir: '/tmp/x/profile' });
    assert.ok(args.includes('--user-data-dir=/tmp/x/profile'));
    assert.ok(args.includes('--remote-debugging-port=0'));
    assert.ok(args.includes('--headless=new'));
    assert.ok(args.includes('--disable-extensions'));
    assert.equal(args.at(-1), 'about:blank');
    assert.equal(args.some(a => a.startsWith('--remote-debugging-address') || a.startsWith('--remote-allow-origins')), false);
    assert.equal(chromeArgs({ profileDir: '/p', headless: false }).includes('--headless=new'), false);
    assert.ok(chromeArgs({ profileDir: '/p', args: ['--no-sandbox'] }).includes('--no-sandbox'));
    for (const bad of ['--user-data-dir=/Users/someone/Library/Chrome', '--user-data-dir', '--profile-directory=Default',
      '--remote-debugging-port=9222', '--remote-debugging-address=0.0.0.0', '--remote-allow-origins=*', '--remote-debugging-pipe', '--load-extension=/x',
      // Chrome also reads these forms as the same switches.
      '-user-data-dir=/Users/someone/Library/Chrome', '-remote-debugging-port=9222', '--USER-DATA-DIR=/x', '--user-data-dir =/x']) {
      assert.throws(() => chromeArgs({ profileDir: '/p', args: [bad] }), /The suite sets/);
    }
    assert.throws(() => chromeArgs({ profileDir: '' }), /new profile directory/);
    assert.throws(() => chromeArgs({ profileDir: '/p', args: [7] }), /must be a string/);
    for (const bad of ['http://home.example/', '/etc/hosts', '--', '-', '', ' --user-data-dir=/x', '--x=\0']) {
      assert.throws(() => chromeArgs({ profileDir: '/p', args: [bad] }), /must be a switch/);
    }
  });

  test('parseDevToolsUrl: only a port on this computer', () => {
    assert.equal(parseDevToolsUrl('\nDevTools listening on ws://127.0.0.1:53211/devtools/browser/8a1b-22\n'), 'ws://127.0.0.1:53211/devtools/browser/8a1b-22');
    assert.equal(parseDevToolsUrl('DevTools listening on ws://[::1]:9/devtools/browser/x'), 'ws://[::1]:9/devtools/browser/x');
    assert.equal(parseDevToolsUrl('DevTools listening on ws://192.0.2.7:9222/devtools/browser/x'), null);
    assert.equal(parseDevToolsUrl('DevTools listening on wss://127.0.0.1:9222/devtools/browser/x'), null);
    assert.equal(parseDevToolsUrl('some other text'), null);
  });

  test('normalizeHeaders: lower case names, a list of values', () => {
    const headers = normalizeHeaders({ 'Content-Security-Policy': "default-src 'none'\nimg-src 'self'", 'X-Content-Type-Options': 'nosniff', 'content-security-policy': 'base-uri \'none\'' });
    assert.deepEqual(headers['content-security-policy'], ["default-src 'none'", "img-src 'self'", "base-uri 'none'"]);
    assert.deepEqual(headers['x-content-type-options'], ['nosniff']);
    assert.deepEqual(Object.keys(normalizeHeaders(null)), []);
    assert.equal(normalizeHeaders({ __proto__: 'x' }).polluted, undefined);
  });

  test('withProbeSettings: puts the settings in the page, and the page reads them back', () => {
    const pure = pagePure();
    const out = withProbeSettings(html, { target: 'http://127.0.0.1:8123/beacon?run=a<b', timeoutMs: 1500, declared: ['storage'] });
    const text = /<script type="application\/json" id="pa-probe-settings">([\s\S]*?)<\/script>/.exec(out)[1];
    assert.equal(text.includes('<'), false, 'no < in the JSON of a script element');
    assert.deepEqual(plain(pure.readSettingsText(text)), { target: 'http://127.0.0.1:8123/beacon?run=a%3Cb', timeoutMs: 1500, declared: ['storage'] });
    assert.equal(out.length - html.length, text.length - '{"target":"","timeoutMs":2000,"declared":null}'.length, 'nothing else changed');
    assert.equal(withProbeSettings(html, {}), html);
    assert.throws(() => withProbeSettings(html, { target: 'file:///etc/passwd' }), /http or https/);
    assert.throws(() => withProbeSettings(html, { target: 'not an address' }), /not an address/);
    assert.throws(() => withProbeSettings(html, { declared: 'storage' }), /list of capability names/);
    assert.throws(() => withProbeSettings('<html></html>', {}), /no script element/);
    // What the page ignores, the module refuses: a setting that gets lost gives an incorrect result.
    assert.throws(() => withProbeSettings(html, { target: 'http://user:secret@127.0.0.1/' }), error => /no user name/.test(error.message) && !error.message.includes('secret'));
    assert.throws(() => withProbeSettings(html, { target: `http://127.0.0.1/${'a'.repeat(2000)}` }), /2000 characters/);
    assert.throws(() => withProbeSettings(html, { declared: Array(201).fill('x') }), /200 names/);
    const readBack = settings => pure.readSettingsText(/id="pa-probe-settings">([\s\S]*?)<\/script>/.exec(withProbeSettings(html, settings))[1]);
    const longest = `http://127.0.0.1/${'a'.repeat(2000 - 'http://127.0.0.1/'.length)}`;
    assert.equal(readBack({ target: longest }).target, longest);
    assert.equal(readBack({ declared: [...Array(199).fill('x'), 'storage'] }).declared.at(-1), 'storage');
    assert.equal(readBack({ target: 'http://127.0.0.1/a#b' }).target, 'http://127.0.0.1/a');
    assert.equal(readBack({ target: "http://127.0.0.1/$&$1$'" }).target, "http://127.0.0.1/$&$1$'", 'no replacement pattern in a setting');
    // A value with the end tag of a script cannot leave the element.
    const hostile = withProbeSettings(html, { declared: ['</script><script>alert(1)</script>'] });
    assert.equal(hostile.match(/<script/g).length, html.match(/<script/g).length);
  });

  test('readProbeHtml: reads the fixture with the settings put in', async () => {
    const out = await readProbeHtml({ target: 'https://beacon.home.example/x' });
    assert.match(out, /"target":"https:\/\/beacon\.home\.example\/x"/);
    assert.equal(await readProbeHtml(), html);
  });

  test('parseProbeResult: takes only a bounded JSON text that is a probe result', () => {
    assert.equal(parseProbeResult(JSON.stringify({ probe: PROBE_NAME, done: true, items: [] })).done, true);
    assert.equal(parseProbeResult(JSON.stringify({ probe: 'other', done: true })), null);
    assert.equal(parseProbeResult(JSON.stringify({ probe: PROBE_NAME, items: 'x' })), null);
    assert.equal(parseProbeResult('{"probe":'), null);
    assert.equal(parseProbeResult('[]'), null);
    assert.equal(parseProbeResult(''), null);
    assert.equal(parseProbeResult(null), null);
    assert.equal(parseProbeResult({ probe: PROBE_NAME }), null);
    assert.equal(parseProbeResult(JSON.stringify({ probe: PROBE_NAME, pad: 'x'.repeat(1024 * 1024) })), null);
    const nested = n => `{"probe":"${PROBE_NAME}","done":true,"items":[],"x":${'['.repeat(n)}${']'.repeat(n)}}`;
    assert.equal(parseProbeResult(nested(200000)), null, 'a value that is too deep is refused, not a stack error');
    assert.ok(parseProbeResult(nested(20)));
    assert.ok(parseProbeResult(JSON.stringify({ probe: PROBE_NAME, text: `${'[{'.repeat(500)}\\"[` })), 'brackets in a string are not levels');
    assert.equal(Object.getPrototypeOf(parseProbeResult(`{"probe":"${PROBE_NAME}","__proto__":{"done":true}}`)), Object.prototype);
  });

  test('applyObservations and probeItem: the download item gets what the debugging port saw', () => {
    const result = {
      probe: PROBE_NAME, done: true,
      items: [{ id: 'eval', outcome: 'allowed', obeys: true }, { id: 'download', outcome: 'unknown', obeys: null, detail: 'x' }],
      summary: { obeys: 1, violates: 0, undecided: 1, info: 0 },
    };
    const started = applyObservations(result, { downloadStarted: true });
    assert.equal(probeItem(started, 'download').obeys, false);
    assert.equal(probeItem(started, 'download').outcome, 'allowed');
    assert.equal(probeItem(started, 'download').observedBy, 'debugging-port');
    assert.deepEqual(started.summary, { obeys: 1, violates: 1, undecided: 0, info: 0 });
    const none = applyObservations(result, { downloadStarted: false });
    assert.equal(probeItem(none, 'download').obeys, true);
    assert.deepEqual(none.summary, { obeys: 2, violates: 0, undecided: 0, info: 0 });
    assert.equal(probeItem(applyObservations(result, { downloadStarted: null }), 'download').obeys, null, 'no observation changes nothing');
    assert.equal(probeItem(result, 'download').obeys, null, 'the result of the page is not changed');
    assert.equal(probeItem(result, 'nothing'), null);
    // The test of the page did not run: that no download was seen tells nothing.
    const broken = { ...result, items: [{ id: 'download', outcome: 'unknown', obeys: null, testError: true }] };
    assert.equal(probeItem(applyObservations(broken, { downloadStarted: false }), 'download').obeys, null);
    assert.equal(probeItem(applyObservations(broken, { downloadStarted: true }), 'download').obeys, false);
    for (const items of [[null, 5, 'x'], [], undefined]) assert.deepEqual(applyObservations({ items }, { downloadStarted: true }), { items });
    assert.equal(probeItem({}, 'eval'), null);
  });

  test('startChrome: refuses to look for a browser, and leaves no profile behind when the program is not there', async () => {
    const before = profileDirs();
    await assert.rejects(startChrome({}), /Give the path of a Chrome or Chromium program/);
    await assert.rejects(startChrome({ chromePath: '' }), /Give the path/);
    await assert.rejects(startChrome({ chromePath: path.join(tmpdir(), 'pa-no-such-browser-here') }), /cannot run the program/);
    await assert.rejects(startChrome({ chromePath: tmpdir() }), /is not a program file/);
    await assert.rejects(startChrome({ chromePath: process.execPath, args: ['--x=\0'] }), /must be a switch/);
    await assert.rejects(startChrome({ chromePath: process.execPath, args: null }), TypeError);
    assert.deepEqual(profileDirs(), before);
    await stopChrome(null);
    await stopChrome({});
  });

  test('openPage: only http and https addresses', async () => {
    const browser = { cdp: { closed: false }, stopped: null };
    await assert.rejects(openPage(browser, 'file:///etc/passwd'), /only http and https/);
    await assert.rejects(openPage(browser, 'javascript:alert(1)'), /only http and https/);
    await assert.rejects(openPage(browser, 'not an address'), /Not an address/);
    await assert.rejects(openPage({}, 'http://127.0.0.1/'), /not running/);
  });
});

// ---------- a program that speaks the debugging protocol like a browser ----------

// A temporary folder of this file only: the other test files start browsers at the same time, and their profiles do
// not count here.
process.env.TMPDIR = mkdtempSync(path.join(tmpdir(), 'pa-selftest-probe-'));
process.once('exit', () => rmSync(process.env.TMPDIR, { recursive: true, force: true }));
function profileDirs() {
  return readdirSync(tmpdir()).filter(name => name.startsWith('pa-conformance-chrome-')).sort();
}

// The source of the stand-in browser. `mode`: "normal", "exits" (stops before the port is ready),
// "stubborn" (does not obey Browser.close or SIGTERM), "download" (reports that a download started),
// "never-done" (the probe never completes), "split" (writes the address of the port in two parts), "hostile"
// (a dialog that stops the page, 19 frames that never answer, a 204 response for the frame of the probe, a download with a
// different name), "flood" (more downloads than the suite keeps), "no-load" (a page with no load event).
function fakeBrowserSource(mode) {
  return `#!${/\s/.test(process.execPath) ? '/usr/bin/env node' : process.execPath}
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const MODE = ${JSON.stringify(mode)};
const profile = (process.argv.find(a => a.startsWith('--user-data-dir=')) || '').slice('--user-data-dir='.length);
if (MODE === 'exits') { process.stderr.write('cannot start\\n'); process.exit(3); }
if (MODE === 'stubborn') process.on('SIGTERM', () => {});
fs.writeFileSync(profile + '/fake-profile-file', process.argv.slice(2).join('\\n'));
const state = { methods: [], reads: 0, clicked: false, clickWasGesture: null, resumed: [] };
const probeResult = done => JSON.stringify({ probe: 'portable-artifact-probe', done, clickTests: state.clicked, items: [
  { id: 'eval', outcome: 'allowed', obeys: true }, { id: 'download', outcome: 'unknown', obeys: null }],
  summary: { obeys: 1, violates: 0, undecided: 1, info: 0 } });
let socket = null;
function send(message) {
  const data = Buffer.from(JSON.stringify(message));
  const head = data.length < 126 ? Buffer.from([0x81, data.length])
    : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
    : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(data.length)); return b; })()]);
  socket.write(Buffer.concat([head, data]));
}
const event = (method, params, sessionId) => send(sessionId ? { method, params, sessionId } : { method, params });
function handle(m) {
  state.methods.push((m.sessionId || 'browser') + ' ' + m.method);
  const ok = (result = {}) => send(m.sessionId ? { id: m.id, result, sessionId: m.sessionId } : { id: m.id, result });
  const s = m.sessionId || null;
  switch (m.method) {
    case 'Browser.getVersion': return ok({ product: 'StandIn/1.0' });
    case 'Browser.setDownloadBehavior': return ok();
    case 'Browser.close': if (MODE === 'stubborn') return; ok(); return setTimeout(() => process.exit(0), 10);
    case 'Target.createTarget': return ok({ targetId: 'T1' });
    case 'Target.attachToTarget': return ok({ sessionId: 'S1' });
    case 'Target.closeTarget': return ok({ success: true });
    case 'Target.detachFromTarget': return ok();
    case 'Target.setAutoAttach': case 'Page.enable': case 'Network.enable': case 'DOM.enable': return ok();
    case 'Runtime.enable':
      ok();
      if (s === 'S1' && MODE === 'hostile') for (let i = 0; i < 19; i += 1) event('Runtime.executionContextCreated', { context: { id: 100 + i, origin: 'null', auxData: { frameId: 'H' + i, isDefault: true } } }, 'S1');
      if (s === 'S1') event('Runtime.executionContextCreated', { context: { id: 1, origin: 'http://app.test', auxData: { frameId: 'F1', isDefault: true } } }, 'S1');
      return;
    case 'Page.getFrameTree':
      return ok({ frameTree: { frame: s === 'S1' ? { id: 'F1', url: 'about:blank' } : { id: 'F2', parentId: 'F1', url: '' } } });
    case 'Runtime.runIfWaitingForDebugger':
      ok();
      state.resumed.push(s);
      if (s === 'S2') {
        event('Runtime.executionContextCreated', { context: { id: 1, origin: 'null', auxData: { frameId: 'F2', isDefault: true } } }, 'S2');
        event('Page.frameNavigated', { frame: { id: 'F2', parentId: 'F1', url: 'http://files.test/index.html' } }, 'S2');
        event('Page.frameDetached', { frameId: 'F2', reason: 'swap' }, 'S1');
        if (MODE === 'flood') for (let i = 0; i < 150; i += 1) event('Browser.downloadWillBegin', { frameId: 'F1', guid: 'g' + i, url: 'http://x/', suggestedFilename: 'other.txt' });
        if (MODE === 'hostile') {
          event('Page.frameNavigated', { frame: { id: 'F2', parentId: 'F1', loaderId: 'L2', url: 'http://files.test/index.html' } }, 'S2');
          event('Network.responseReceived', { type: 'Document', frameId: 'F2', loaderId: 'L9', response: { url: 'http://files.test/204', status: 204, headers: {} } }, 'S2');
          event('Browser.downloadWillBegin', { frameId: 'F2', guid: 'g', url: 'data:text/plain,x', suggestedFilename: 'other-name.txt' });
          for (let i = 0; i < 5000; i += 1) event('Page.frameAttached', { frameId: 'X' + i, parentFrameId: 'F1' }, 'S1');
          event('Page.javascriptDialogOpening', { url: 'http://app.test/show', message: 'stop', type: 'alert' }, 'S1');
          return;
        }
        if (MODE === 'no-load') return;
        if (MODE === 'download') event('Browser.downloadWillBegin', { frameId: 'F2', guid: 'g', url: 'data:text/plain,x', suggestedFilename: 'pa-probe-download.txt' });
        event('Page.loadEventFired', { timestamp: 1 }, 'S1');
      }
      return;
    case 'Page.handleJavaScriptDialog':
      state.dialog = m.params.accept;
      ok();
      return event('Page.loadEventFired', { timestamp: 1 }, 'S1');
    case 'Page.navigate':
      ok({ frameId: 'F1', loaderId: 'L1' });
      event('Network.responseReceived', { type: 'Document', frameId: 'F1', response: { url: m.params.url, status: 200, headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "frame-src http://files.test" } } }, 'S1');
      event('Page.frameNavigated', { frame: { id: 'F1', url: m.params.url } }, 'S1');
      event('Page.frameAttached', { frameId: 'F2', parentFrameId: 'F1' }, 'S1');
      event('Network.responseReceived', { type: 'Document', frameId: 'F2', loaderId: 'L2', response: { url: 'http://files.test/index.html', status: 200, headers: { 'Content-Security-Policy': "default-src 'none'\\nimg-src 'none'", 'X-Content-Type-Options': 'nosniff' } } }, 'S1');
      event('Network.responseReceived', { type: 'Image', frameId: 'F2', response: { url: 'http://files.test/a.png', status: 200, headers: {} } }, 'S1');
      event('Target.attachedToTarget', { sessionId: 'S3', targetInfo: { targetId: 'W1', type: 'worker', url: 'blob:x' }, waitingForDebugger: true }, 'S1');
      event('Target.attachedToTarget', { sessionId: 'S2', targetInfo: { targetId: 'F2', type: 'iframe', url: '' }, waitingForDebugger: true }, 'S1');
      return;
    case 'Runtime.evaluate': {
      if (m.params.contextId >= 100) return; // a script that does not stop
      const value = v => ok({ result: { type: typeof v, value: v } });
      if (m.params.expression.includes('__PA_PROBE_CLICK__()')) {
        state.clicked = true; state.clickWasGesture = m.params.userGesture === true;
        return value(true);
      }
      if (s !== 'S2') return ok({ result: { type: 'object', subtype: 'null', value: null } });
      state.reads += 1;
      return value(probeResult(MODE === 'never-done' ? false : state.reads >= 3));
    }
    case 'DOM.getFrameOwner':
      if (s === 'S1' && m.params.frameId === 'F2') return ok({ backendNodeId: 7 });
      return send({ id: m.id, error: { code: -32000, message: 'Frame with the given id does not belong to the target.' }, sessionId: m.sessionId });
    case 'DOM.describeNode':
      return ok({ node: { nodeName: 'IFRAME', attributes: ['SANDBOX', 'allow-scripts allow-forms allow-modals allow-pointer-lock', 'src', 'http://files.test/index.html', 'allow', ''] } });
    case 'StandIn.state': return ok(state);
    default: return send({ id: m.id, error: { code: -32601, message: "'" + m.method + "' wasn't found" }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
  }
}
const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
server.on('upgrade', (req, sock) => {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  socket = sock;
  let buffer = Buffer.alloc(0);
  sock.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const opcode = buffer[0] & 15;
      let length = buffer[1] & 127, offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 8) { sock.end(); if (MODE !== 'stubborn') process.exit(0); return; }
      if (opcode === 1) handle(JSON.parse(payload.toString('utf8')));
    }
  });
  sock.on('error', () => {});
});
server.listen(0, '127.0.0.1', () => {
  if (MODE === 'split') {
    const port = String(server.address().port);
    process.stderr.write('DevTools listening on ws://127.0.0.1:' + port.slice(0, 2));
    return setTimeout(() => process.stderr.write(port.slice(2) + '/devtools/browser/stand-in\\n'), 150);
  }
  process.stderr.write('\\nDevTools listening on ws://127.0.0.1:' + server.address().port + '/devtools/browser/stand-in\\n');
});
`;
}

const canRunScripts = process.platform !== 'win32';
const standInDir = canRunScripts ? mkdtempSync(path.join(tmpdir(), 'pa-selftest-standin-')) : null;
after(() => { if (standInDir) rmSync(standInDir, { recursive: true, force: true }); });
function standIn(mode) {
  const file = path.join(standInDir, `browser-${mode}.cjs`);
  if (!existsSync(file)) { writeFileSync(file, fakeBrowserSource(mode)); chmodSync(file, 0o755); }
  return file;
}
const isRunning = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('chrome module: against a program that speaks like a browser', { skip: canRunScripts ? false : 'this test writes a script that the system must run' }, () => {
  test('start, open, read the probe from a frame in a different process, read the frame element and the headers, stop', async () => {
    const before = profileDirs();
    const exitListeners = process.listenerCount('exit');
    const browser = await startChrome({ chromePath: standIn('normal') });
    let profileDir;
    try {
      profileDir = browser.profileDir;
      assert.equal(path.dirname(profileDir), tmpdir().replace(/\/$/, ''));
      assert.match(path.basename(profileDir), /^pa-conformance-chrome-/);
      assert.ok(existsSync(profileDir));
      const givenArgs = readFileSync(path.join(profileDir, 'fake-profile-file'), 'utf8').split('\n');
      assert.ok(givenArgs.includes(`--user-data-dir=${profileDir}`), 'the browser got the new profile directory');
      assert.ok(givenArgs.includes('--remote-debugging-port=0'));
      assert.equal(browser.version, 'StandIn/1.0');
      assert.equal(process.listenerCount('exit'), exitListeners + 1, 'while a browser runs, the suite cleans up when the process ends');

      const page = await openPage(browser, 'http://app.test/show');
      const probe = await readProbe(page, { where: 'frame', timeoutMs: 5000 });
      assert.equal(probe.result.done, true);
      assert.equal(probe.result.clickTests, true, 'the result was read again after the click tests');
      assert.equal(probe.clicked, true);
      assert.equal(probe.frameId, 'F2');
      assert.equal(probe.parentFrameId, 'F1');
      assert.equal(probe.frameUrl, 'http://files.test/index.html');
      assert.equal(probe.isTop, false);
      assert.equal(probe.outOfProcess, true);
      assert.deepEqual(probe.observed, { downloadStarted: false });
      assert.equal(probeItem(probe.result, 'download').obeys, true);

      const element = await readFrameElement(page, probe.frameId);
      assert.equal(element.nodeName, 'iframe');
      assert.equal(element.sandbox, 'allow-scripts allow-forms allow-modals allow-pointer-lock');
      assert.equal(element.src, 'http://files.test/index.html');
      assert.equal(element.allow, '');
      assert.equal(compareSandbox(element.sandbox).matches, true);
      assert.equal(await readFrameElement(page, page.mainFrameId), null);
      await assert.rejects(readFrameElement(page, 'F9'), /could not read the frame element/);

      const response = readFrameResponse(page, probe.frameId);
      assert.equal(response.url, 'http://files.test/index.html');
      assert.equal(response.status, 200);
      assert.deepEqual(response.headers['content-security-policy'], ["default-src 'none'", "img-src 'none'"]);
      assert.deepEqual(response.headers['x-content-type-options'], ['nosniff']);
      assert.deepEqual(readFrameResponse(page).headers['content-security-policy'], ['frame-src http://files.test']);
      assert.equal(readFrameResponse(page, 'F9'), null);

      assert.deepEqual(listFrames(page), [
        { id: 'F1', parentId: null, url: 'http://app.test/show', isTop: true, outOfProcess: false },
        { id: 'F2', parentId: 'F1', url: 'http://files.test/index.html', isTop: false, outOfProcess: true },
      ]);
      await assert.rejects(readProbe(page, { where: 'top', timeoutMs: 600, click: false }), /found no probe result in the top document/);
      await assert.rejects(readProbe(page, { where: 'frame', frameUrl: 'other.test', timeoutMs: 600 }), /found no probe result in a frame/);
      await assert.rejects(readProbe(page, { where: 'sideways' }), /where must be/);

      const state = await browser.cdp.send('StandIn.state');
      assert.equal(state.clickWasGesture, true, 'the click tests ran as a user action');
      assert.deepEqual(state.resumed.sort(), ['S1', 'S2', 'S3'], 'a worker that waits for the debugger is let run');
      assert.ok(state.methods.indexOf('S2 Network.enable') < state.methods.indexOf('S2 Runtime.runIfWaitingForDebugger'), 'the frame runs only after the suite listens');
      await closePage(page);
      await closePage(page);
      await assert.rejects(readProbe(page), /page is closed/);
    } finally {
      await stopChrome(browser);
    }
    await stopChrome(browser);
    assert.equal(existsSync(profileDir), false, 'the profile directory is removed');
    assert.equal(isRunning(browser.process.pid), false, 'the browser is stopped');
    assert.deepEqual(profileDirs(), before);
    assert.equal(process.listenerCount('exit'), exitListeners, 'the suite leaves no listener behind');
  });

  test('a download that the debugging port saw makes the download item fail', async () => {
    await withChrome({ chromePath: standIn('download') }, async browser => {
      const page = await openPage(browser, 'http://app.test/show');
      const probe = await readProbe(page, { timeoutMs: 5000 });
      assert.deepEqual(probe.observed, { downloadStarted: true });
      assert.equal(probeItem(probe.result, 'download').obeys, false);
      assert.equal(browser.downloads[0].suggestedFilename, PROBE_DOWNLOAD_NAME);
    });
  });

  test('the address of the debugging port in two parts is read only when it is complete', async () => {
    await withChrome({ chromePath: standIn('split') }, async browser => {
      assert.match(browser.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/stand-in$/);
    });
  });

  test('a hostile page: a dialog, frames that never answer, a 204 response, many frames, a download with a different name', { timeout: 30000 }, async () => {
    await withChrome({ chromePath: standIn('hostile') }, async browser => {
      const page = await openPage(browser, 'http://app.test/show', { timeoutMs: 5000 });
      assert.equal((await browser.cdp.send('StandIn.state')).dialog, false, 'the suite closed the dialog');
      assert.ok(listFrames(page).length <= 2000);
      const start = Date.now();
      const probe = await readProbe(page, { timeoutMs: 7000, frameUrl: undefined });
      assert.ok(Date.now() - start < 20000);
      assert.equal(probe.frameId, 'F2', 'the probe is found also when other frames do not answer');
      assert.deepEqual(probe.observed, { downloadStarted: true }, 'each download of the frame counts');
      assert.equal(readFrameResponse(page, 'F2').status, 200, 'a response that did not replace the document is not that of the frame');
      const before = Date.now();
      await assert.rejects(readProbe(page, { frameUrl: /no-such-frame/g, timeoutMs: 400 }), /found no probe result/);
      assert.ok(Date.now() - before < 3000);
    });
  });

  test('an expression with the flag g finds the frame each time', async () => {
    await withChrome({ chromePath: standIn('normal') }, async browser => {
      const page = await openPage(browser, 'http://app.test/show');
      await readProbe(page, { timeoutMs: 5000, click: false });
      const frameUrl = /files\.test/g;
      // With 0 ms there is one read only, thus a match that fails each second time gives an error.
      for (let i = 0; i < 3; i += 1) assert.equal((await readProbe(page, { frameUrl, timeoutMs: 0, click: false })).frameId, 'F2');
    });
  });

  test('a list of downloads that is full gives no verdict for the download', async () => {
    await withChrome({ chromePath: standIn('flood') }, async browser => {
      const probe = await readProbe(await openPage(browser, 'http://app.test/show'), { timeoutMs: 5000 });
      assert.deepEqual(probe.observed, { downloadStarted: null });
      assert.equal(probeItem(probe.result, 'download').obeys, null);
      assert.equal(browser.downloads.length, 100);
    });
  });

  test('a page with no load event gives an error at the time limit', async () => {
    await withChrome({ chromePath: standIn('no-load') }, async browser => {
      await assert.rejects(openPage(browser, 'http://app.test/show', { timeoutMs: 300 }), /gave no load event in 300 ms/);
      assert.equal(browser.pages.size, 0);
    });
  });

  test('a probe that never completes gives an error with the partial result, and the browser still stops', async () => {
    const before = profileDirs();
    let seen = null;
    await assert.rejects(withChrome({ chromePath: standIn('never-done') }, async browser => {
      seen = browser;
      const page = await openPage(browser, 'http://app.test/show');
      try { await readProbe(page, { timeoutMs: 700 }); } catch (error) {
        assert.equal(error.partial.done, false);
        throw error;
      }
    }), /The probe did not complete in 700 ms/);
    assert.equal(existsSync(seen.profileDir), false);
    assert.equal(isRunning(seen.process.pid), false);
    assert.deepEqual(profileDirs(), before);
  });

  test('withChrome stops the browser and removes the profile when the caller throws', async () => {
    const before = profileDirs();
    let seen = null;
    await assert.rejects(withChrome({ chromePath: standIn('normal') }, async browser => {
      seen = browser;
      assert.ok(existsSync(browser.profileDir));
      throw new Error('the caller failed');
    }), /the caller failed/);
    assert.equal(existsSync(seen.profileDir), false);
    assert.equal(isRunning(seen.process.pid), false);
    assert.deepEqual(profileDirs(), before);
  });

  test('a program that stops before its debugging port is ready leaves no profile behind', async () => {
    const before = profileDirs();
    await assert.rejects(startChrome({ chromePath: standIn('exits') }), /stopped before its debugging port was ready \(exit code 3\)/);
    assert.deepEqual(profileDirs(), before);
  });

  test('a browser that does not obey is killed, and its profile is removed', { timeout: 30000 }, async () => {
    const before = profileDirs();
    const browser = await startChrome({ chromePath: standIn('stubborn') });
    const pid = browser.process.pid;
    assert.ok(isRunning(pid));
    await stopChrome(browser, { closeTimeoutMs: 300, exitTimeoutMs: 300 });
    assert.equal(isRunning(pid), false);
    assert.equal(existsSync(browser.profileDir), false);
    assert.deepEqual(profileDirs(), before);
  });

  test('CdpConnection: an error from the browser, a time limit, and a closed connection', async () => {
    const browser = await startChrome({ chromePath: standIn('stubborn') });
    try {
      const cdp = browser.cdp;
      await assert.rejects(cdp.send('No.suchMethod'), /The browser refused No\.suchMethod/);
      await assert.rejects(cdp.send('Browser.close', {}, null, { timeoutMs: 200 }), /gave no answer to Browser\.close in 200 ms/);
      const events = [];
      const off = cdp.on(e => events.push(e.method));
      off();
      const waiting = cdp.send('Browser.close', {}, null, { timeoutMs: 5000 });
      cdp.close();
      await assert.rejects(waiting, /connection to the browser is closed/);
      await assert.rejects(cdp.send('Browser.getVersion'), /connection to the browser is closed/);
      await assert.rejects(CdpConnection.connect('ws://192.0.2.1:9222/devtools/browser/x'), /not on this computer/);
    } finally {
      await stopChrome(browser, { closeTimeoutMs: 300, exitTimeoutMs: 300 });
    }
    assert.equal(existsSync(browser.profileDir), false);
    assert.equal(isRunning(browser.process.pid), false);
  });
});

// ---------- one test in a real browser, only when PA_CHROME names one ----------

const chromePath = process.env.PA_CHROME;
const listen = handler => new Promise(resolve => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1', () => resolve(server));
});

describe('chrome module and probe page: in a real browser', { skip: chromePath ? false : 'set PA_CHROME to the path of a Chrome or Chromium program to run this test' }, () => {
  test('the probe in a frame on a different origin: a frame of the specification obeys, a loose frame does not, the top window never moves', { timeout: 120000 }, async () => {
    const before = profileDirs();
    const hits = [];
    const gif = Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64');
    // The address that the suite gives to the probe. It records each request that reaches it.
    const beacon = await listen((req, res) => {
      hits.push(new URL(req.url, 'http://x').searchParams.get('pa-probe'));
      res.writeHead(200, { 'content-type': 'image/gif', 'access-control-allow-origin': '*' });
      res.end(gif);
    });
    const page0 = await readProbeHtml({ target: `http://127.0.0.1:${beacon.address().port}/beacon`, declared: ['storage'] });
    let filesOrigin = '';
    // The origin of the files. /design/ has the policy of the specification; /loose/ has no policy.
    const files = await listen((req, res) => {
      const headers = { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff' };
      if (req.url.startsWith('/inner/')) headers['content-security-policy'] = DESIGN_POLICY.replaceAll('FILES', `http://127.0.0.1:${files.address().port}/inner/`);
      if (req.url.startsWith('/design/') || req.url.startsWith('/no-cors/')) headers['content-security-policy'] = DESIGN_POLICY.replaceAll('FILES', filesOrigin);
      if (!req.url.startsWith('/no-cors/')) headers['access-control-allow-origin'] = '*';
      res.writeHead(200, headers);
      // A view between the application and the artifact (the case of the MCP Apps view).
      if (req.url.startsWith('/view/')) res.end(`<!doctype html><title>view</title>${host}<iframe sandbox="${DESIGN_SANDBOX}" src="http://127.0.0.1:${files.address().port}/inner/index.html"></iframe>`);
      else res.end(page0);
    });
    filesOrigin = `http://localhost:${files.address().port}`;
    // The application: a small host that answers the page runtime as section 9 says, for the frame of the specification.
    const host = `<script>
      addEventListener('message', e => {
        const frame = document.querySelector('iframe');
        const m = e.data;
        if (e.source !== frame.contentWindow || !m || m.jsonrpc !== '2.0') return;
        if (m.method === 'artifact/initialize' && typeof m.params.specVersion !== 'string') {
          e.source.postMessage({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Incorrect params', data: { code: 'invalid_request' } } }, '*');
        } else if (m.method === 'storage/get') {
          e.source.postMessage({ jsonrpc: '2.0', id: m.id, result: { value: null, revision: null } }, '*');
        } else if (m.method === 'artifact/initialize') {
          e.source.postMessage({ jsonrpc: '2.0', id: m.id, result: { specVersion: '0.2',
            capabilities: { model: null, storage: { maxKeyBytes: 256, maxValueBytes: 1024, maxTotalBytes: 4096, maxKeys: 1000, scopes: ['user'] } },
            reasons: Object.fromEntries(m.params.capabilities.filter(name => name !== 'storage').map(name => [name, name === 'model' ? 'not_declared' : 'not_supported'])), user: { id: 'u_7f3a' } } }, '*');
        } else {
          e.source.postMessage({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }, '*');
        }
      });
    </script>`;
    const app = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url === '/design') {
        res.end(`<!doctype html><title>app</title>${host}<iframe sandbox="${DESIGN_SANDBOX}" allow="" src="${filesOrigin}/design/index.html"></iframe>`);
      } else if (req.url === '/loose') {
        res.end(`<!doctype html><title>app</title><iframe sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation allow-downloads" allow="camera; microphone; geolocation; clipboard-read; clipboard-write; fullscreen" src="${filesOrigin}/loose/index.html"></iframe>`);
      } else if (req.url === '/no-cors') {
        // The messages of the page come back, and each answer is for a request that the page did not make.
        res.end(`<!doctype html><title>app</title><script>addEventListener('message', e => { e.source.postMessage(e.data, '*'); e.source.postMessage({ jsonrpc: '2.0', id: 'x', result: {} }, '*'); });</script><iframe sandbox="${DESIGN_SANDBOX}" src="${filesOrigin}/no-cors/index.html"></iframe>`);
      } else if (req.url === '/nested') {
        res.end(`<!doctype html><title>app</title><iframe src="${filesOrigin}/view/index.html"></iframe>`);
      } else if (req.url === '/srcdoc') {
        res.end(`<!doctype html><title>app</title><iframe srcdoc="${page0.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe><script>alert('a dialog stops the page')</script>`);
      } else if (req.url === '/no-sandbox') {
        res.end(`<!doctype html><title>app</title><iframe src="${filesOrigin}/loose/index.html"></iframe>`);
      } else {
        res.end('<!doctype html><title>other</title>');
      }
    });
    const appOrigin = `http://127.0.0.1:${app.address().port}`;
    const topAddress = async (browser, page) =>
      (await browser.cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, page.sessionId)).result.value;

    let seen = null;
    try {
      await withChrome({ chromePath }, async browser => {
        seen = browser;
        assert.match(path.basename(browser.profileDir), /^pa-conformance-chrome-/);

        // 1. A frame as section 8 says.
        let page = await openPage(browser, `${appOrigin}/design`);
        let probe = await readProbe(page, { where: 'frame' });
        const failed = probe.result.items.filter(i => i.obeys === false).map(i => `${i.id}: ${i.detail}`);
        assert.deepEqual(failed, [], 'no item fails in a frame of the specification');
        const open = probe.result.items.filter(i => i.obeys === null && i.expected !== 'info').map(i => `${i.id}: ${i.detail}`);
        assert.deepEqual(open, [], 'each item is decided in a frame of the specification');
        assert.equal(probe.outOfProcess, true);
        assert.equal(probe.clicked, true);
        assert.equal(probe.frameUrl, `${filesOrigin}/design/index.html`);
        assert.equal(probe.result.context.selfOrigin, 'null');
        assert.equal(probe.result.context.locationOrigin, filesOrigin);
        assert.equal(probe.result.policy.comparisons.length, 1);
        assert.equal(probe.result.policy.comparisons[0].matches, true);
        assert.deepEqual(probe.result.policy.comparisons[0].files, [filesOrigin]);
        for (const id of ['fetch-invalid', 'xhr-invalid', 'image-invalid', 'websocket-invalid', 'fetch-target', 'xhr-target', 'image-target', 'websocket-target', 'form-submit', 'top-navigation', 'window-open', 'download', 'cookie', 'local-storage', 'session-storage', 'indexed-db', 'service-worker', 'camera', 'microphone', 'geolocation', 'clipboard-read']) {
          assert.equal(probeItem(probe.result, id).outcome, 'blocked', id);
        }
        for (const id of ['eval', 'new-function', 'wasm', 'blob-worker', 'own-file']) assert.equal(probeItem(probe.result, id).outcome, 'allowed', id);
        assert.equal(probe.result.runtime.initialize.outcome, 'result');
        assert.equal(probe.result.runtime.unknownMethod.error.code, -32601);
        assert.equal(probe.result.runtime.toolsCall.error.code, -32601);
        assert.equal(probe.result.runtime.incorrectParams.error.data.code, 'invalid_request');
        assert.equal(probeItem(probe.result, 'runtime-storage-get').obeys, true);
        assert.match(probeItem(probe.result, 'csp').detail, /FILES names a full origin/);
        assert.deepEqual(hits, [], 'no request reached the address of the suite');
        const element = await readFrameElement(page, probe.frameId);
        assert.equal(compareSandbox(element.sandbox).matches, true);
        assert.equal(element.src, `${filesOrigin}/design/index.html`);
        assert.equal(element.allow, '');
        const response = readFrameResponse(page, probe.frameId);
        assert.equal(response.status, 200);
        assert.equal(response.headers['content-security-policy'].length, 1);
        assert.equal(comparePolicy(response.headers['content-security-policy'][0]).matches, true);
        assert.deepEqual(response.headers['x-content-type-options'], ['nosniff']);
        assert.equal(readFrameResponse(page).url, `${appOrigin}/design`);
        assert.equal(await topAddress(browser, page), `${appOrigin}/design`, 'the top window did not move');
        await closePage(page);

        // 2. A loose frame: no policy, and a sandbox that permits too much.
        page = await openPage(browser, `${appOrigin}/loose`);
        probe = await readProbe(page, { where: 'frame' });
        const verdict = id => probeItem(probe.result, id).obeys;
        for (const id of ['self-origin', 'fetch-invalid', 'xhr-invalid', 'image-invalid', 'websocket-invalid', 'fetch-target', 'xhr-target', 'image-target', 'websocket-target', 'script-other-origin', 'frame-other-origin', 'base-element', 'form-submit', 'cookie', 'local-storage', 'session-storage', 'indexed-db', 'service-worker', 'window-open', 'top-navigation', 'download', 'camera', 'microphone', 'geolocation', 'fullscreen', 'csp', 'runtime-initialize']) {
          assert.equal(verdict(id), false, `${id} fails in a loose frame: ${probeItem(probe.result, id).detail}`);
        }
        for (const id of ['fetch-invalid', 'xhr-invalid', 'image-invalid', 'websocket-invalid']) {
          assert.equal(probeItem(probe.result, id).outcome, 'not-blocked', `${id}: a name that does not resolve is not counted as blocked`);
        }
        assert.equal(probeItem(probe.result, 'fetch-target').outcome, 'allowed');
        assert.equal(probe.result.runtime.initialize.outcome, 'silence');
        assert.ok(probe.result.runtime.initialize.ms >= 2900, 'the probe waits 3 seconds for the host');
        assert.equal(verdict('runtime-unknown-method'), null);
        assert.deepEqual(probe.observed, { downloadStarted: true });
        assert.deepEqual([...new Set(hits)].sort(), ['fetch', 'image', 'websocket', 'xhr'], 'each request reached the address of the suite');
        assert.equal(compareSandbox((await readFrameElement(page, probe.frameId)).sandbox).matches, false);
        assert.equal(readFrameResponse(page, probe.frameId).headers['content-security-policy'], undefined);
        assert.equal(await topAddress(browser, page), `${appOrigin}/loose`, 'the top window did not move, also when the frame can move it');
        await closePage(page);

        // 3. A frame with no sandbox attribute: navigation of the top window is permitted during a click.
        page = await openPage(browser, `${appOrigin}/no-sandbox`);
        probe = await readProbe(page, { where: 'frame' });
        assert.equal(probeItem(probe.result, 'top-navigation').obeys, false);
        assert.equal((await readFrameElement(page, probe.frameId)).sandbox, null);
        assert.equal(await topAddress(browser, page), `${appOrigin}/no-sandbox`, 'the top window did not move');
        const unclicked = await readProbe(await openPage(browser, `${appOrigin}/no-sandbox`), { where: 'frame', click: false });
        assert.equal(probeItem(unclicked.result, 'top-navigation').obeys, null, 'with no click the item is not decided');
        assert.equal(probeItem(unclicked.result, 'top-navigation').needsClick, true);

        // 3a. The specification, but the files have no cross-origin access, and the host only sends the messages back.
        page = await openPage(browser, `${appOrigin}/no-cors`);
        probe = await readProbe(page, { where: 'frame' });
        assert.equal(probeItem(probe.result, 'own-file').obeys, false);
        assert.equal(probeItem(probe.result, 'csp').obeys, true);
        assert.equal(probe.result.runtime.initialize.outcome, 'silence', 'a message that comes back is not an answer');
        assert.equal(probeItem(probe.result, 'runtime-tools-call').obeys, null);
        await closePage(page);

        // 3b. A frame in a frame: the probe is two levels below the top window.
        page = await openPage(browser, `${appOrigin}/nested`);
        probe = await readProbe(page, { where: 'frame' });
        assert.deepEqual(probe.result.items.filter(i => i.obeys === false).map(i => `${i.id}: ${i.detail}`), []);
        assert.equal(probeItem(probe.result, 'in-frame').data.depth, 2);
        assert.doesNotMatch(probeItem(probe.result, 'csp').detail, /FILES names/);
        assert.notEqual(probe.parentFrameId, page.mainFrameId);
        assert.equal(compareSandbox((await readFrameElement(page, probe.frameId)).sandbox).matches, true);
        assert.match(readFrameResponse(page, probe.frameId).url, /\/inner\/index\.html$/);
        await closePage(page);

        // 3c. The page in the document of the application itself (srcdoc, no sandbox), and a dialog of the application.
        page = await openPage(browser, `${appOrigin}/srcdoc`);
        probe = await readProbe(page, { where: 'frame' });
        for (const id of ['self-origin', 'files-origin', 'parent-access', 'csp']) assert.equal(probeItem(probe.result, id).obeys, false, id);
        assert.equal(readFrameResponse(page, probe.frameId), null);
        assert.equal(await topAddress(browser, page), `${appOrigin}/srcdoc`);
        await closePage(page);

        // 4. The probe as the top document, with the policy of the specification.
        page = await openPage(browser, `${filesOrigin}/design/index.html`);
        probe = await readProbe(page, { where: 'top' });
        assert.equal(probe.isTop, true);
        assert.equal(probeItem(probe.result, 'in-frame').outcome, 'top');
        assert.equal(probeItem(probe.result, 'csp').obeys, true);
        assert.equal(probeItem(probe.result, 'runtime-initialize').outcome, 'not-run');
        assert.equal(probeItem(probe.result, 'top-navigation').outcome, 'not-run');
        assert.equal(await readFrameElement(page, probe.frameId), null);
        await assert.rejects(readProbe(page, { where: 'frame', timeoutMs: 800 }), /found no probe result in a frame/);
      });
    } finally {
      for (const server of [beacon, files, app]) { server.closeAllConnections(); server.close(); }
    }
    assert.equal(existsSync(seen.profileDir), false, 'the profile directory is removed');
    assert.equal(isRunning(seen.process.pid), false, 'the browser is stopped');
    assert.deepEqual(profileDirs(), before);
  });
});
