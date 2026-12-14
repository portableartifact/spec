// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Optional part of the suite: drive a Chrome or Chromium program that the user names (--chrome <path>), to read the
// result of the probe page artifact (fixtures/probe/index.html), also when the probe is in a frame on a different
// origin.
//
// Rules of this module:
// - It starts only the program that the user names. It never looks for a browser.
// - It always gives the browser a new, empty profile directory, and removes that directory when the browser stops,
//   also after an error and when the suite is stopped by a signal. It never uses the profile of the user.
// - It speaks the debugging protocol on a port of this computer, with the WebSocket that Node has built in.
// - Every byte that comes from a page is hostile: a result is a JSON text of a bounded size, read with JSON.parse.

import { spawn } from 'node:child_process';
import { constants as fsConstants, rmSync } from 'node:fs';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- the specification, section 8 ----------

export const DESIGN_SANDBOX = 'allow-scripts allow-forms allow-modals allow-pointer-lock';
export const DESIGN_POLICY = "default-src 'none'; script-src FILES 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
  "worker-src FILES blob:; style-src FILES 'unsafe-inline'; img-src FILES data: blob:; font-src FILES data: blob:; " +
  "media-src FILES data: blob:; connect-src FILES data: blob:; form-action 'none'; base-uri 'none'";

export const PROBE_FILE = fileURLToPath(new URL('../fixtures/probe/index.html', import.meta.url));
export const PROBE_NAME = 'portable-artifact-probe';
export const PROBE_RESULT_ELEMENT = 'pa-probe-result';
export const PROBE_SETTINGS_ELEMENT = 'pa-probe-settings';
export const PROBE_GLOBAL = '__PA_PROBE_RESULT__';
export const PROBE_DOWNLOAD_NAME = 'pa-probe-download.txt';

const MAX_RESULT_CHARS = 1024 * 1024;
const MAX_RESULT_DEPTH = 64;
// The page of the probe has the same two limits. It ignores what is over them, thus the module refuses it.
const MAX_TARGET_CHARS = 2000;
const MAX_DECLARED = 200;
const MAX_FRAMES = 2000;
const MAX_DOWNLOADS = 100;
const MAX_MESSAGE_CHARS = 32 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;

function parsePolicy(text) {
  const out = { names: [], map: new Map(), duplicates: [] };
  for (const part of String(text ?? '').split(';')) {
    const tokens = part.split(/[\t\n\f\r ]+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0].toLowerCase();
    if (out.map.has(name)) { out.duplicates.push(name); continue; }
    out.names.push(name);
    out.map.set(name, tokens.slice(1));
  }
  return out;
}

// True if the source expression can be the source of the files of one artifact: 'self', or a host with no wildcard.
function isFilesSource(token) {
  const t = String(token).toLowerCase();
  if (t === "'self'") return true;
  if (t.startsWith("'") || t.includes('*')) return false;
  return /^(?:[a-z][a-z0-9+.-]*:\/\/)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]+)?(?:\/[^\s]*)?$/.test(t);
}

function sameTokens(a, b) {
  const norm = list => list.map(t => t.toLowerCase()).sort().join(' ');
  return norm(a) === norm(b);
}

/**
 * Compares one content security policy with the policy of the specification ("exactly this").
 * FILES is one source expression ('self' or a host, no wildcard), the same in each directive. The function cannot
 * tell if that source gives only the files of the artifact (page "How to show an artifact"): a test must look at that apart.
 * The page of the probe has the same function; the self test keeps the two equal.
 * @param {string} actual  one policy (the value of one Content-Security-Policy header)
 * @returns {{ matches: boolean, files: string[], differences: string[], notes: string[] }}
 */
export function comparePolicy(actual) {
  const want = parsePolicy(DESIGN_POLICY);
  const got = parsePolicy(actual);
  const differences = [];
  const notes = [];
  let files = null;
  if (String(actual ?? '').includes(',')) {
    differences.push('The value has a comma. A browser reads the part after a comma as one more policy. The specification requires one policy.');
  }
  for (const name of got.duplicates) {
    differences.push(`The directive ${name} is there more than one time. A browser uses only the first.`);
  }
  for (const name of want.names) {
    if (!got.map.has(name)) { differences.push(`The directive ${name} is not there.`); continue; }
    const fixed = want.map.get(name).filter(t => t !== 'FILES');
    const wantsFiles = want.map.get(name).includes('FILES');
    const seen = new Set();
    const rest = [];
    for (const token of got.map.get(name)) {
      const key = token.toLowerCase();
      if (fixed.includes(key)) seen.add(key); else if (!rest.includes(token)) rest.push(token);
    }
    for (const t of fixed) if (!seen.has(t)) differences.push(`${name}: ${t} is not there.`);
    if (!wantsFiles) {
      for (const t of rest) differences.push(`${name}: ${t} is not in the specification.`);
      continue;
    }
    const good = [];
    for (const t of rest) {
      if (isFilesSource(t)) good.push(t);
      else differences.push(`${name}: ${t} is not in the specification, and it cannot be the source of the files of one artifact.`);
    }
    if (good.length === 0) { differences.push(`${name}: there is no source for the files of the artifact.`); continue; }
    good.sort();
    const key = good.join(' ');
    if (files === null) files = { key, list: good, from: name };
    else if (files.key !== key) {
      differences.push(`${name}: the source for the files (${key}) is different from that of ${files.from} (${files.key}).`);
    }
  }
  if (files && files.list.length > 1) {
    differences.push(`There is more than one source for the files (${files.key}). In the specification, FILES is the one source of the files of the artifact, and the policy names no different host.`);
  }
  for (const name of got.names) {
    if (want.map.has(name)) continue;
    if (name === 'sandbox') {
      if (sameTokens(got.map.get(name), DESIGN_SANDBOX.split(' '))) {
        notes.push('The policy also has the sandbox directive, with the values of the specification. The specification requires it for a file that is opened directly.');
      } else {
        differences.push(`sandbox: the values (${got.map.get(name).join(' ')}) are not those of the specification (${DESIGN_SANDBOX}).`);
      }
      continue;
    }
    differences.push(`The directive ${name} is not in the specification.`);
  }
  return { matches: differences.length === 0, files: files ? files.list : [], differences, notes };
}

/**
 * Compares the value of a sandbox attribute with the specification. The value is a set of tokens: the
 * sequence and the case of the letters make no difference.
 * @param {string | null | undefined} value  the attribute value; null or undefined when the attribute is not there
 * @returns {{ matches: boolean, missing: string[], extra: string[], message: string }}
 */
export function compareSandbox(value) {
  const want = DESIGN_SANDBOX.split(' ');
  if (value === null || value === undefined) {
    return { matches: false, missing: want, extra: [], message: `The frame has no sandbox attribute. The specification requires sandbox="${DESIGN_SANDBOX}" (page "How to show an artifact").` };
  }
  const got = [...new Set(String(value).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean))];
  const missing = want.filter(t => !got.includes(t));
  const extra = got.filter(t => !want.includes(t));
  const matches = missing.length === 0 && extra.length === 0;
  const parts = [];
  if (missing.length) parts.push(`not there: ${missing.join(' ')}`);
  if (extra.length) parts.push(`not in the specification: ${extra.join(' ')}`);
  return {
    matches, missing, extra,
    message: matches
      ? 'The sandbox attribute has exactly the values of the specification (page "How to show an artifact").'
      : `The sandbox attribute is "${String(value).slice(0, 300)}". The specification requires exactly "${DESIGN_SANDBOX}" (page "How to show an artifact"); ${parts.join('; ')}.`,
  };
}

// ---------- the probe file ----------

/**
 * Puts settings in the text of the probe page. The settings are in a JSON script element of the page.
 * @param {string} html  the text of fixtures/probe/index.html
 * @param {{ target?: string, timeoutMs?: number, declared?: string[] | null }} settings
 *   target: one http or https address that the probe sends requests to (the suite watches that address);
 *   timeoutMs: the time limit of one test in the page; declared: the capabilities that the descriptor declares.
 * @returns {string}
 */
export function withProbeSettings(html, settings = {}) {
  const value = { target: '', timeoutMs: 2000, declared: null };
  if (settings.target !== undefined && settings.target !== '') {
    let url;
    try { url = new URL(String(settings.target)); } catch { throw new Error('The target of the probe is not an address.'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The target of the probe must be an http or https address.');
    if (url.username !== '' || url.password !== '') throw new Error('The target of the probe must have no user name and no password: the page of the probe is not a place for a credential, and a browser refuses such an address.');
    url.hash = '';
    if (url.href.length > MAX_TARGET_CHARS) throw new Error(`The target of the probe must have ${MAX_TARGET_CHARS} characters or less.`);
    value.target = url.href;
  }
  if (settings.timeoutMs !== undefined) {
    if (!Number.isFinite(settings.timeoutMs)) throw new Error('timeoutMs of the probe must be a number.');
    value.timeoutMs = Math.min(10000, Math.max(200, Math.round(settings.timeoutMs)));
  }
  if (settings.declared !== undefined && settings.declared !== null) {
    if (!Array.isArray(settings.declared) || settings.declared.some(n => typeof n !== 'string')) {
      throw new Error('declared of the probe must be a list of capability names, or null.');
    }
    if (settings.declared.length > MAX_DECLARED) throw new Error(`declared of the probe must have ${MAX_DECLARED} names or less.`);
    value.declared = [...settings.declared];
  }
  const pattern = new RegExp(`(<script type="application/json" id="${PROBE_SETTINGS_ELEMENT}">)([\\s\\S]*?)(</script>)`);
  if (!pattern.test(html)) throw new Error(`The probe page has no script element with the id ${PROBE_SETTINGS_ELEMENT}.`);
  const json = JSON.stringify(value).replace(/</g, '\\u003c');
  return html.replace(pattern, (_all, open, _old, close) => open + json + close);
}

/**
 * Reads the settings of a probe page: the opposite of withProbeSettings. The text came from a home, so it can be anything.
 * @param {string} html
 * @returns {{ target: string, declared: string[] | null } | null} null when the text is not a probe page with settings
 */
export function readProbeSettings(html) {
  if (typeof html !== 'string' || html.length > MAX_RESULT_CHARS) return null;
  const start = html.indexOf(`<script type="application/json" id="${PROBE_SETTINGS_ELEMENT}">`);
  const open = start === -1 ? -1 : html.indexOf('>', start) + 1;
  const end = start === -1 ? -1 : html.indexOf('</script>', open);
  if (end === -1 || end - open > 64 * 1024) return null;
  let value;
  try { value = JSON.parse(html.slice(open, end)); } catch { return null; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const declared = Array.isArray(value.declared) && value.declared.length <= MAX_DECLARED && value.declared.every(name => typeof name === 'string') ? value.declared : null;
  return { target: typeof value.target === 'string' && value.target.length <= MAX_TARGET_CHARS ? value.target : '', declared };
}

/**
 * Reads the probe page from the fixtures of the suite, with the settings put in.
 * @param {{ target?: string, timeoutMs?: number, declared?: string[] | null }} [settings]
 * @returns {Promise<string>}
 */
export async function readProbeHtml(settings = {}) {
  return withProbeSettings(await readFile(PROBE_FILE, 'utf8'), settings);
}

// True if a JSON text has arrays and objects one in the other to more than `limit` levels. A value that is too deep
// stops JSON.stringify and structuredClone with a stack error.
function isTooDeep(text, limit) {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1; else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) { depth += 1; if (depth > limit) return true; }
    else if (c === 0x5d || c === 0x7d) depth -= 1;
  }
  return false;
}

/**
 * Parses a probe result that came from a page. Gives null if the text is not a probe result.
 * @param {unknown} text
 * @returns {object | null}
 */
export function parseProbeResult(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_RESULT_CHARS) return null;
  if (isTooDeep(text, MAX_RESULT_DEPTH)) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.probe !== PROBE_NAME) return null;
  if (value.items !== undefined && !Array.isArray(value.items)) return null;
  return value;
}

/**
 * Gives one item of a probe result by its identifier (for example "fetch-invalid"), or null.
 * @param {object} result
 * @param {string} id
 */
export function probeItem(result, id) {
  const items = Array.isArray(result?.items) ? result.items : [];
  return items.find(item => item && item.id === id) ?? null;
}

/**
 * Adds to a probe result what the debugging port saw and the page cannot see: if a download started.
 * Gives a copy; the result of the page is not changed. The changed item has `observedBy: "debugging-port"`.
 * An item whose test did not run to its end (`testError`) stays not decided when no download was seen: then the
 * absence of a download tells nothing.
 * @param {object} result
 * @param {{ downloadStarted: boolean | null }} observed
 */
export function applyObservations(result, observed) {
  const copy = structuredClone(result);
  if (!Array.isArray(copy.items) || !observed || typeof observed.downloadStarted !== 'boolean') return copy;
  const item = copy.items.find(i => i && i.id === 'download');
  if (!item) return copy;
  if (!observed.downloadStarted && (item.testError === true || item.outcome === 'not-run')) return copy;
  const before = item.obeys;
  if (observed.downloadStarted) {
    Object.assign(item, { outcome: 'allowed', obeys: false, observedBy: 'debugging-port',
      detail: `The frame of the probe started a download (the probe tries ${PROBE_DOWNLOAD_NAME}; seen from the debugging port; the browser of the suite did not keep the file).` });
  } else {
    Object.assign(item, { outcome: 'blocked', obeys: true, observedBy: 'debugging-port',
      detail: 'The page clicked a download link and the browser started no download (seen from the debugging port).' });
  }
  if (copy.summary && typeof copy.summary === 'object' && before !== item.obeys) {
    const slot = v => (v === true ? 'obeys' : v === false ? 'violates' : 'undecided');
    if (Number.isInteger(copy.summary[slot(before)])) copy.summary[slot(before)] -= 1;
    if (Number.isInteger(copy.summary[slot(item.obeys)])) copy.summary[slot(item.obeys)] += 1;
  }
  return copy;
}

// ---------- start and stop the browser ----------

const FORBIDDEN_ARGS = ['--user-data-dir', '--profile-directory', '--remote-debugging-port', '--remote-debugging-pipe',
  '--remote-debugging-address', '--remote-allow-origins', '--load-extension'];

// The name of a switch as Chrome reads it. Chrome also accepts one hyphen (and, on Windows, a slash, capital letters
// and space around the switch), and the last of two equal switches wins.
function switchName(arg) {
  return `--${arg.trim().split('=')[0].trim().replace(/^(?:--|-|\/)/, '').toLowerCase()}`;
}

/**
 * The command line arguments for the browser. Exported for the self test.
 * @param {{ profileDir: string, headless?: boolean, args?: string[] }} options
 * @returns {string[]}
 */
export function chromeArgs({ profileDir, headless = true, args = [] }) {
  if (typeof profileDir !== 'string' || profileDir === '') throw new Error('chromeArgs needs the new profile directory.');
  for (const arg of args) {
    if (typeof arg !== 'string') throw new Error('Each extra browser argument must be a string.');
    if (!/^--?[A-Za-z]/.test(arg) || arg.includes('\0')) {
      throw new Error('Each extra browser argument must be a switch, for example --no-sandbox. The suite opens the pages itself.');
    }
    const name = switchName(arg);
    if (FORBIDDEN_ARGS.includes(name)) {
      throw new Error(`The suite sets ${name} itself (a new, empty profile and a debugging port on this computer). Remove it from the extra arguments.`);
    }
  }
  return [
    ...(headless ? ['--headless=new'] : []),
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--metrics-recording-only',
    '--no-pings',
    '--mute-audio',
    '--password-store=basic',
    '--use-mock-keychain',
    ...args,
    'about:blank',
  ];
}

/**
 * Finds the address of the debugging port in what the browser wrote to its error stream.
 * Gives null if it is not there, or if it is not on this computer.
 * @param {string} text
 * @returns {string | null}
 */
export function parseDevToolsUrl(text) {
  const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(String(text));
  if (!match) return null;
  return isLoopbackWsUrl(match[1]) ? match[1] : null;
}

function isLoopbackWsUrl(value) {
  let url;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'ws:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
}

/**
 * Makes plain headers from the headers object of the debugging protocol: names in lower case, each value a list
 * (the protocol joins repeated headers with a line feed).
 * @param {unknown} headers
 * @returns {Record<string, string[]>}
 */
export function normalizeHeaders(headers) {
  const out = Object.create(null);
  if (!headers || typeof headers !== 'object') return out;
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    const values = String(value).split('\n').map(v => v.trim()).filter(v => v !== '');
    out[key] = (out[key] ?? []).concat(values);
  }
  return out;
}

const live = new Set();
let hooks = null;

function killNow(browser) {
  try { if (browser.process.exitCode === null && browser.process.signalCode === null) browser.process.kill('SIGKILL'); } catch { /* it is gone */ }
  try { rmSync(browser.profileDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort at exit */ }
}

// While a browser runs, the suite must not leave it (or its profile) behind when the process ends.
function installHooks() {
  if (hooks) return;
  const onExit = () => { for (const b of live) killNow(b); };
  const onSignal = signal => {
    for (const b of live) killNow(b);
    removeHooks();
    process.kill(process.pid, signal);
  };
  hooks = { onExit, onSignal, signals: ['SIGINT', 'SIGTERM', 'SIGHUP'] };
  process.on('exit', onExit);
  for (const s of hooks.signals) { try { process.on(s, onSignal); } catch { /* not on this platform */ } }
}
function removeHooks() {
  if (!hooks) return;
  process.removeListener('exit', hooks.onExit);
  for (const s of hooks.signals) process.removeListener(s, hooks.onSignal);
  hooks = null;
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function waitForExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => { child.removeListener('exit', onExit); resolve(false); }, ms);
    function onExit() { clearTimeout(timer); resolve(true); }
    child.once('exit', onExit);
  });
}

/**
 * The connection to the debugging port: one WebSocket, JSON messages, sessions in the flat form.
 * Exported for the self test.
 */
export class CdpConnection {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.closed = false;
    socket.addEventListener('message', event => this.#onMessage(event.data));
    socket.addEventListener('close', () => this.#onClose('The connection to the browser closed.'));
    socket.addEventListener('error', () => this.#onClose('The connection to the browser failed.'));
  }

  /** @param {string} wsUrl  @param {{ timeoutMs?: number }} [options]  @returns {Promise<CdpConnection>} */
  static connect(wsUrl, { timeoutMs = 10000 } = {}) {
    if (typeof globalThis.WebSocket !== 'function') {
      return Promise.reject(new Error('This Node has no built-in WebSocket. Use Node 22 or later.'));
    }
    if (!isLoopbackWsUrl(wsUrl)) return Promise.reject(new Error('The debugging port is not on this computer. The suite does not connect to it.'));
    return new Promise((resolve, reject) => {
      const socket = new globalThis.WebSocket(wsUrl);
      const timer = setTimeout(() => { try { socket.close(); } catch { /* not open */ } reject(new Error(`No connection to the debugging port in ${timeoutMs} ms.`)); }, timeoutMs);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(new CdpConnection(socket)); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('The suite could not connect to the debugging port of the browser.')); }, { once: true });
    });
  }

  #onMessage(data) {
    if (typeof data !== 'string' || data.length > MAX_MESSAGE_CHARS) return;
    let message;
    try { message = JSON.parse(data); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (Number.isInteger(message.id)) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        const error = new Error(`The browser refused ${waiter.method}: ${typeof message.error.message === 'string' ? message.error.message.slice(0, 300) : 'error'}`);
        error.code = message.error.code;
        waiter.reject(error);
      } else {
        waiter.resolve(message.result ?? {});
      }
      return;
    }
    if (typeof message.method === 'string') {
      const event = { method: message.method, params: message.params ?? {}, sessionId: message.sessionId ?? null };
      for (const listener of [...this.listeners]) {
        try { listener(event); } catch { /* a listener must not stop the others */ }
      }
    }
  }

  #onClose(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    this.pending.clear();
  }

  /**
   * Sends one command and gives its result.
   * @param {string} method  @param {object} [params]  @param {string | null} [sessionId]
   * @param {{ timeoutMs?: number }} [options]
   */
  send(method, params = {}, sessionId = null, { timeoutMs = 10000 } = {}) {
    if (this.closed) return Promise.reject(new Error('The connection to the browser is closed.'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The browser gave no answer to ${method} in ${timeoutMs} ms.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      const message = { id, method, params };
      if (sessionId) message.sessionId = sessionId;
      try { this.socket.send(JSON.stringify(message)); } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`The suite could not send ${method} to the browser: ${error.message}`));
      }
    });
  }

  /** Adds a listener for events: listener({ method, params, sessionId }). Gives a function that removes it. */
  on(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close() {
    try { this.socket.close(); } catch { /* not open */ }
    this.#onClose('The connection to the browser is closed.');
  }
}

/**
 * Starts the browser that the user names, with a new and empty profile and a debugging port on this computer.
 * @param {{ chromePath: string, headless?: boolean, args?: string[], startTimeoutMs?: number }} options
 *   args: extra command line arguments (for example ['--no-sandbox'] in a container). The suite sets the profile
 *   directory and the debugging port itself and refuses arguments that change them.
 * @returns {Promise<object>} the browser handle, for openPage and stopChrome. Fields that a caller can read:
 *   `profileDir`, `wsUrl`, `port`, `version` (the product name the browser reports), `downloads`.
 */
export async function startChrome({ chromePath, headless = true, args = [], startTimeoutMs = 30000 } = {}) {
  if (typeof chromePath !== 'string' || chromePath.trim() === '') {
    throw new Error('Give the path of a Chrome or Chromium program (--chrome <path>). The suite does not look for a browser.');
  }
  try { await access(chromePath, fsConstants.X_OK); } catch {
    throw new Error(`The suite cannot run the program at ${chromePath}. Give the path of a Chrome or Chromium program (--chrome <path>).`);
  }
  if (!(await stat(chromePath)).isFile()) {
    throw new Error(`${chromePath} is not a program file. On macOS, give the program in the application folder, for example "<name>.app/Contents/MacOS/<name>".`);
  }
  const profileDir = await mkdtemp(path.join(tmpdir(), 'pa-conformance-chrome-'));
  let child;
  try {
    child = spawn(chromePath, chromeArgs({ profileDir, headless, args }), { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    await rm(profileDir, { recursive: true, force: true });
    throw error;
  }
  const browser = {
    process: child, profileDir, wsUrl: null, port: null, version: null,
    cdp: null, pages: new Set(), sessions: new Map(), downloads: [], downloadsCut: false, downloadEvents: false, stopped: null,
  };
  live.add(browser);
  installHooks();

  try {
    browser.wsUrl = await waitForDevTools(child, profileDir, startTimeoutMs);
    browser.port = Number(new URL(browser.wsUrl).port);
    browser.cdp = await CdpConnection.connect(browser.wsUrl);
    browser.cdp.on(event => onBrowserEvent(browser, event));
    try {
      const version = await browser.cdp.send('Browser.getVersion');
      browser.version = typeof version.product === 'string' ? version.product.slice(0, 100) : null;
    } catch { browser.version = null; }
    try {
      // Never keep a file that a page downloads; only see that a download started.
      await browser.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
      browser.downloadEvents = true;
    } catch { browser.downloadEvents = false; }
    return browser;
  } catch (error) {
    await stopChrome(browser).catch(() => {}); // the first error tells more
    throw error;
  }
}

function waitForDevTools(child, profileDir, timeoutMs) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let settled = false;
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearInterval(poll);
      child.removeListener('exit', onExit); child.removeListener('error', onError);
      if (error) reject(error); else resolve(url);
    };
    const onExit = (code, signal) => finish(new Error(`The browser stopped before its debugging port was ready (${signal ? `signal ${signal}` : `exit code ${code}`}). Is the path that of a Chrome or Chromium program?`));
    const onError = error => finish(new Error(`The suite could not start the browser: ${error.message}`));
    const timer = setTimeout(() => finish(new Error(`The browser gave no debugging port in ${timeoutMs} ms.`)), timeoutMs);
    // The browser also writes the port to a file in its profile directory.
    const poll = setInterval(async () => {
      try {
        const [port, wsPath] = (await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')).split('\n');
        if (/^[0-9]{1,5}$/.test(port?.trim() ?? '') && /^\/devtools\/browser\/[\w-]+$/.test(wsPath?.trim() ?? '')) {
          finish(null, `ws://127.0.0.1:${port.trim()}${wsPath.trim()}`);
        }
      } catch { /* not there yet */ }
    }, 200);
    child.once('exit', onExit);
    child.once('error', onError);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
      // A chunk can end in the middle of the address. Read only complete lines.
      const url = parseDevToolsUrl(stderr.slice(0, stderr.lastIndexOf('\n') + 1));
      if (url) finish(null, url);
    });
  });
}

/**
 * Stops the browser and removes its profile directory. Safe to call more than one time, and after an error.
 * @param {object} browser  the handle from startChrome
 * @param {{ closeTimeoutMs?: number, exitTimeoutMs?: number }} [options]  how long to wait for the browser to
 *   answer the request to close, and then to end, before the suite kills it
 * @returns {Promise<void>}
 */
export function stopChrome(browser, { closeTimeoutMs = 3000, exitTimeoutMs = 5000 } = {}) {
  if (!browser || !browser.process) return Promise.resolve();
  if (browser.stopped) return browser.stopped;
  browser.stopped = (async () => {
    const child = browser.process;
    try {
      if (browser.cdp && !browser.cdp.closed) {
        await browser.cdp.send('Browser.close', {}, null, { timeoutMs: closeTimeoutMs }).catch(() => {});
      }
    } finally {
      if (browser.cdp) browser.cdp.close();
    }
    if (!(await waitForExit(child, exitTimeoutMs))) {
      try { child.kill('SIGTERM'); } catch { /* it is gone */ }
      if (!(await waitForExit(child, Math.min(2000, exitTimeoutMs)))) {
        try { child.kill('SIGKILL'); } catch { /* it is gone */ }
        await waitForExit(child, 5000);
      }
    }
    try { child.stderr?.destroy(); } catch { /* closed */ }
    try {
      // Helper processes of the browser can write for a short time after the main process ends.
      await rm(browser.profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
    } finally {
      live.delete(browser);
      if (live.size === 0) removeHooks();
    }
  })();
  return browser.stopped;
}

/**
 * Starts the browser, calls `fn(browser)`, and always stops the browser and removes the profile.
 * @param {{ chromePath: string, headless?: boolean, args?: string[], startTimeoutMs?: number }} options
 * @param {(browser: object) => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
export async function withChrome(options, fn) {
  const browser = await startChrome(options);
  try {
    return await fn(browser);
  } finally {
    await stopChrome(browser);
  }
}

// ---------- pages, frames and sessions ----------

function onBrowserEvent(browser, event) {
  if (event.method === 'Browser.downloadWillBegin') {
    if (browser.downloads.length >= MAX_DOWNLOADS) browser.downloadsCut = true;
    else {
      browser.downloads.push({
        frameId: typeof event.params.frameId === 'string' ? event.params.frameId : null,
        suggestedFilename: String(event.params.suggestedFilename ?? '').slice(0, 200),
        url: String(event.params.url ?? '').slice(0, 200),
      });
    }
    return;
  }
  const page = event.sessionId ? browser.sessions.get(event.sessionId) : null;
  if (page) onPageEvent(page, event);
}

function contextKey(sessionId, id) { return `${sessionId}:${id}`; }

function noteFrame(page, frame, sessionId) {
  if (!frame || typeof frame.id !== 'string') return;
  if (!page.frames.has(frame.id) && page.frames.size >= MAX_FRAMES) return;
  const known = page.frames.get(frame.id) ?? { id: frame.id, parentId: null, url: '', sessionId };
  if (typeof frame.parentId === 'string') known.parentId = frame.parentId;
  // A frame that waits for the debugger has an empty address for a short time. Keep the address that is known.
  if (typeof frame.url === 'string' && frame.url !== '') known.url = (frame.url + (typeof frame.urlFragment === 'string' ? frame.urlFragment : '')).slice(0, 2000);
  if (typeof frame.loaderId === 'string') known.loaderId = frame.loaderId;
  known.sessionId = sessionId;
  page.frames.set(frame.id, known);
}

function noteFrameTree(page, tree, sessionId) {
  if (!tree || typeof tree !== 'object') return;
  noteFrame(page, tree.frame, sessionId);
  for (const child of Array.isArray(tree.childFrames) ? tree.childFrames : []) noteFrameTree(page, child, sessionId);
}

function onPageEvent(page, event) {
  const { method, params, sessionId } = event;
  const cdp = page.browser.cdp;
  switch (method) {
    case 'Target.attachedToTarget': {
      const child = params.sessionId;
      if (typeof child !== 'string') return;
      const type = params.targetInfo?.type;
      if (type === 'iframe' || type === 'page') {
        page.sessions.add(child);
        page.browser.sessions.set(child, page);
        initSession(page, child).catch(() => {});
      } else {
        // A worker or another target that waits for the debugger: let it run, and do not follow it.
        cdp.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
        cdp.send('Target.detachFromTarget', { sessionId: child }, sessionId).catch(() => {});
      }
      return;
    }
    case 'Target.detachedFromTarget': {
      const child = params.sessionId;
      if (typeof child !== 'string' || child === page.sessionId) return;
      page.sessions.delete(child);
      page.browser.sessions.delete(child);
      for (const [key, context] of page.contexts) if (context.sessionId === child) page.contexts.delete(key);
      return;
    }
    case 'Runtime.executionContextCreated': {
      const c = params.context;
      if (!c || !Number.isInteger(c.id)) return;
      if (page.contexts.size >= 2000) return;
      page.contexts.set(contextKey(sessionId, c.id), {
        sessionId, id: c.id,
        frameId: typeof c.auxData?.frameId === 'string' ? c.auxData.frameId : null,
        isDefault: c.auxData?.isDefault === true,
        origin: String(c.origin ?? '').slice(0, 300),
      });
      return;
    }
    case 'Runtime.executionContextDestroyed':
      page.contexts.delete(contextKey(sessionId, params.executionContextId));
      return;
    case 'Runtime.executionContextsCleared':
      for (const [key, context] of page.contexts) if (context.sessionId === sessionId) page.contexts.delete(key);
      return;
    case 'Page.frameAttached':
      if (typeof params.frameId === 'string') noteFrame(page, { id: params.frameId, parentId: params.parentFrameId }, page.frames.get(params.frameId)?.sessionId ?? sessionId);
      return;
    case 'Page.frameNavigated':
      noteFrame(page, params.frame, sessionId);
      return;
    case 'Page.frameDetached':
      // "swap" means that the frame moved to a different process; it is still there.
      if (params.reason !== 'swap') page.frames.delete(params.frameId);
      return;
    case 'Network.responseReceived':
      if (params.type === 'Document' && typeof params.frameId === 'string' && params.response) {
        if (page.documents.size >= 500 && !page.documents.has(params.frameId)) return;
        // Keep the last responses: the frame shows the one whose loader it committed, and that is not always the
        // last one (a response with status 204, or a file to download, does not replace the document).
        const responses = page.documents.get(params.frameId) ?? [];
        responses.push({
          loaderId: typeof params.loaderId === 'string' ? params.loaderId : null,
          response: {
            frameId: params.frameId,
            url: String(params.response.url ?? '').slice(0, 2000),
            status: Number.isInteger(params.response.status) ? params.response.status : null,
            headers: normalizeHeaders(params.response.headers),
          },
        });
        if (responses.length > 10) responses.shift();
        page.documents.set(params.frameId, responses);
      }
      return;
    case 'Page.javascriptDialogOpening':
      // The sandbox of the specification permits dialogs (allow-modals), and an open dialog stops the page. Close it.
      cdp.send('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' }, sessionId).catch(() => {});
      return;
    case 'Page.loadEventFired':
      if (sessionId === page.sessionId) {
        page.loads += 1;
        for (const waiter of page.loadWaiters.splice(0)) waiter();
      }
      return;
    default:
  }
}

// Turns on what the suite needs in one session, then lets the target run. Each command is sent before the last
// one, thus the browser does them in sequence.
async function initSession(page, sessionId) {
  const cdp = page.browser.cdp;
  const quiet = promise => promise.catch(() => null);
  const jobs = [
    quiet(cdp.send('Page.enable', {}, sessionId)),
    quiet(cdp.send('Runtime.enable', {}, sessionId)),
    quiet(cdp.send('Network.enable', {}, sessionId)),
    quiet(cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)),
    // Use the tree at the moment it comes: an event after it can tell a newer document of the same frame.
    quiet(cdp.send('Page.getFrameTree', {}, sessionId).then(out => { noteFrameTree(page, out.frameTree, sessionId); return out; })),
    quiet(cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)),
  ];
  const results = await Promise.all(jobs);
  return results[4]?.frameTree ?? null;
}

/**
 * Opens an address in a new tab and waits for the load event of the top document.
 * @param {object} browser  the handle from startChrome
 * @param {string} url  an http or https address
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<object>} the page handle, for readProbe, readFrameElement, readFrameResponse and closePage.
 *   A caller can read `mainFrameId` and call `listFrames(page)`.
 */
export async function openPage(browser, url, { timeoutMs = 30000 } = {}) {
  if (!browser?.cdp || browser.stopped) throw new Error('The browser is not running.');
  let parsed;
  try { parsed = new URL(String(url)); } catch { throw new Error(`Not an address: ${String(url).slice(0, 200)}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`The suite opens only http and https addresses in the browser, not ${parsed.protocol}`);
  }
  const cdp = browser.cdp;
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const page = {
    browser, targetId, sessionId, url: parsed.href, mainFrameId: null,
    sessions: new Set([sessionId]), frames: new Map(), contexts: new Map(), documents: new Map(),
    loads: 0, loadWaiters: [], closed: false,
  };
  let loadTimer = null;
  browser.pages.add(page);
  browser.sessions.set(sessionId, page);
  try {
    const tree = await initSession(page, sessionId);
    page.mainFrameId = tree?.frame?.id ?? null;
    if (!page.mainFrameId) throw new Error('The browser did not tell the frame of the new tab.');
    const loaded = new Promise((resolve, reject) => {
      loadTimer = setTimeout(() => reject(new Error(`The page at ${parsed.origin} gave no load event in ${timeoutMs} ms.`)), timeoutMs);
      page.loadWaiters.push(resolve);
    });
    loaded.catch(() => {});
    const navigation = await cdp.send('Page.navigate', { url: parsed.href }, sessionId, { timeoutMs });
    if (navigation.errorText) throw new Error(`The browser could not open ${parsed.origin}: ${String(navigation.errorText).slice(0, 200)}`);
    await loaded;
    return page;
  } catch (error) {
    await closePage(page);
    throw error;
  } finally {
    clearTimeout(loadTimer);
  }
}

/**
 * Closes the tab of a page. Safe to call more than one time.
 * @param {object} page
 */
export async function closePage(page) {
  if (!page || page.closed) return;
  page.closed = true;
  const browser = page.browser;
  for (const s of page.sessions) browser.sessions.delete(s);
  browser.pages.delete(page);
  if (browser.cdp && !browser.cdp.closed) {
    await browser.cdp.send('Target.closeTarget', { targetId: page.targetId }, null, { timeoutMs: 3000 }).catch(() => {});
  }
}

/**
 * Lists the frames of a page that the suite knows: [{ id, parentId, url, isTop, outOfProcess }].
 * @param {object} page
 */
export function listFrames(page) {
  return [...page.frames.values()].map(f => ({
    id: f.id, parentId: f.parentId, url: f.url, isTop: f.id === page.mainFrameId, outOfProcess: f.sessionId !== page.sessionId,
  }));
}

function defaultContexts(page) {
  return [...page.contexts.values()].filter(c => c.isDefault && c.frameId);
}

async function evaluate(page, context, expression, { userGesture = false, awaitPromise = false, timeoutMs = 5000 } = {}) {
  const out = await page.browser.cdp.send('Runtime.evaluate',
    { expression, contextId: context.id, returnByValue: true, awaitPromise, userGesture }, context.sessionId, { timeoutMs });
  if (out.exceptionDetails) throw new Error('The script in the page threw.');
  return out.result?.value;
}

// Gives the JSON text of the result, the text "too-large", or null. The page is hostile: only a string comes back.
const READ_EXPRESSION = `(() => {
  let text = null;
  try { const el = document.getElementById(${JSON.stringify(PROBE_RESULT_ELEMENT)}); if (el) text = el.textContent; } catch (e) {}
  if (typeof text !== 'string' || text.length === 0) {
    try { if (window[${JSON.stringify(PROBE_GLOBAL)}]) text = JSON.stringify(window[${JSON.stringify(PROBE_GLOBAL)}]); } catch (e) {}
  }
  if (typeof text !== 'string') return null;
  return text.length > ${MAX_RESULT_CHARS} ? 'too-large' : text;
})()`;

const CLICK_EXPRESSION = `(() => {
  if (typeof window.__PA_PROBE_CLICK__ !== 'function') return false;
  return Promise.resolve(window.__PA_PROBE_CLICK__()).then(() => true, () => false);
})()`;

const READ_BATCH = 20;
// The time that the browser gets to tell about a download, after the probe is complete.
const DOWNLOAD_GRACE_MS = 500;

function matchesFrameUrl(frame, wanted) {
  if (wanted === undefined || wanted === null) return true;
  const url = frame?.url ?? '';
  // search, not test: test keeps a position between calls when the expression has the flag g or y.
  return wanted instanceof RegExp ? url.search(wanted) !== -1 : url.includes(String(wanted));
}

/**
 * Reads the result of the probe from the top document or from a child frame, also when that frame is on a
 * different origin and in a different process. Waits until the probe is complete.
 * @param {object} page  the handle from openPage
 * @param {{ where?: 'top' | 'frame' | 'any', frameUrl?: string | RegExp, timeoutMs?: number, click?: boolean }} [options]
 *   where: 'top' reads the top document; 'frame' (default) reads a frame below it; 'any' takes the first probe found.
 *   frameUrl: read only a frame whose address has this text or matches this expression.
 *   click: after the probe is complete, run its click tests as a user action (a new window, navigation of the top
 *   window). Default true: without it those two items stay not decided.
 * @returns {Promise<{ result: object, frameId: string, frameUrl: string, parentFrameId: string | null, isTop: boolean,
 *   outOfProcess: boolean, clicked: boolean, observed: { downloadStarted: boolean | null } }>}
 *   `result` is the object that the page made (see fixtures/probe/index.html), with the download item changed to
 *   what the debugging port saw (see applyObservations).
 */
export async function readProbe(page, { where = 'frame', frameUrl, timeoutMs = 30000, click = true } = {}) {
  if (!page || page.closed) throw new Error('The page is closed.');
  if (!['top', 'frame', 'any'].includes(where)) throw new Error("readProbe: where must be 'top', 'frame' or 'any'.");
  const deadline = Date.now() + timeoutMs;
  let found = null;
  let tooLarge = false;

  const readOnce = async onlyContext => {
    const candidates = onlyContext ? [onlyContext] : defaultContexts(page).filter(c => {
      const isTop = c.frameId === page.mainFrameId;
      if (where === 'top' && !isTop) return false;
      if (where === 'frame' && isTop) return false;
      return matchesFrameUrl(page.frames.get(c.frameId), frameUrl);
    });
    // Ask some frames at the same time: one frame whose script does not stop must not use up the time of the others.
    for (let i = 0; i < candidates.length; i += READ_BATCH) {
      if (i > 0 && Date.now() >= deadline) break;
      const limit = Math.min(5000, Math.max(250, deadline - Date.now()));
      const texts = await Promise.all(candidates.slice(i, i + READ_BATCH)
        .map(context => evaluate(page, context, READ_EXPRESSION, { timeoutMs: limit }).catch(() => null)));
      for (const [n, text] of texts.entries()) {
        if (text === 'too-large') { tooLarge = true; continue; }
        const result = parseProbeResult(text);
        if (result) return { context: candidates[i + n], result };
      }
    }
    return null;
  };

  for (;;) {
    found = (await readOnce(found?.context ?? null)) ?? (found ? await readOnce(null) : null) ?? found;
    if (found?.result.done === true) break;
    if (Date.now() >= deadline) break;
    await delay(200);
  }

  if (!found) {
    const seen = listFrames(page).map(f => (f.isTop ? 'top ' : 'frame ') + safeOrigin(f.url)).join(', ') || 'none';
    throw new Error(`The suite found no probe result ${where === 'top' ? 'in the top document' : where === 'frame' ? 'in a frame of the page' : 'in the page'} in ${timeoutMs} ms` +
      `${tooLarge ? ' (one result was larger than the limit of the suite)' : ''}. Frames seen: ${seen}. ` +
      'Is the probe page shown, and does the frame run scripts?');
  }
  if (found.result.done !== true) {
    const error = new Error(`The probe did not complete in ${timeoutMs} ms.`);
    error.partial = found.result;
    throw error;
  }

  let clicked = false;
  if (click) {
    try {
      clicked = (await evaluate(page, found.context, CLICK_EXPRESSION, { userGesture: true, awaitPromise: true, timeoutMs: 10000 })) === true;
    } catch { clicked = false; }
    if (clicked) {
      const again = await readOnce(found.context);
      if (again?.result.done === true) found = again;
    }
  }

  const frame = page.frames.get(found.context.frameId) ?? { id: found.context.frameId, parentId: null, url: '' };
  const browser = page.browser;
  // Each download that the frame of the probe started counts, whatever name the browser gave to the file.
  const sawDownload = () => browser.downloads.some(d => (d.frameId === null ? d.suggestedFilename === PROBE_DOWNLOAD_NAME : d.frameId === frame.id));
  if (browser.downloadEvents) {
    const until = Date.now() + DOWNLOAD_GRACE_MS;
    while (!sawDownload() && Date.now() < until) await delay(50);
  }
  const started = sawDownload();
  // Without the events, or when the list was full, the absence of the download tells nothing.
  const observed = { downloadStarted: started ? true : browser.downloadEvents && !browser.downloadsCut ? false : null };
  return {
    result: applyObservations(found.result, observed),
    frameId: frame.id,
    frameUrl: frame.url,
    parentFrameId: frame.parentId ?? null,
    isTop: frame.id === page.mainFrameId,
    outOfProcess: found.context.sessionId !== page.sessionId,
    clicked,
    observed,
  };
}

/**
 * Finds the first document that shows a text, in the top document or in a frame. A document in a frame comes first.
 * @param {object} page
 * @param {string} text
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ frameId: string, frameUrl: string, isTop: boolean } | null>} null when no document shows it.
 */
export async function findText(page, text, { timeoutMs = 15000 } = {}) {
  if (!page || page.closed) throw new Error('The page is closed.');
  const deadline = Date.now() + timeoutMs;
  const expression = `(() => { try { return (document.body ? document.body.innerText : '').includes(${JSON.stringify(text)}); } catch (e) { return false; } })()`;
  for (;;) {
    const contexts = defaultContexts(page).slice(0, READ_BATCH).sort((a, b) => Number(a.frameId === page.mainFrameId) - Number(b.frameId === page.mainFrameId));
    const limit = Math.min(5000, Math.max(250, deadline - Date.now()));
    const shows = await Promise.all(contexts.map(context => evaluate(page, context, expression, { timeoutMs: limit }).catch(() => false)));
    const at = shows.indexOf(true);
    if (at !== -1) {
      const { frameId } = contexts[at];
      return { frameId, frameUrl: page.frames.get(frameId)?.url ?? '', isTop: frameId === page.mainFrameId };
    }
    if (Date.now() >= deadline) return null;
    await delay(200);
  }
}

/**
 * Sends one more `artifact/initialize` from a frame, and looks which windows get the response. The suite listens in
 * each window around the frame, and in a new empty frame that it puts next to the frame.
 * @param {object} page
 * @param {string} frameId  the frame of the artifact
 * @returns {Promise<{ answered: boolean, others: string[] }>} `others`: the other windows that got the response
 */
export async function watchResponse(page, frameId, { timeoutMs = 4000, graceMs = 700 } = {}) {
  if (!page || page.closed) throw new Error('The page is closed.');
  const contextOf = id => defaultContexts(page).find(context => context.frameId === id);
  const own = contextOf(frameId);
  const around = [];
  for (let id = page.frames.get(frameId)?.parentId; id; id = page.frames.get(id)?.parentId) around.push(contextOf(id));
  if (!own || around.length === 0 || around.includes(undefined)) throw new Error('The suite cannot run a script in each window around the frame.');
  const id = `conformance-${Math.random().toString(36).slice(2)}`;
  const watch = `(() => {
    const heard = window.__PA_HEARD__ = [];
    const listen = (target, name) => target.addEventListener('message', event => {
      const data = event.data;
      if (data && typeof data === 'object' && data.id === ${JSON.stringify(id)} && !('method' in data)) heard.push(name);
    }, true);
    listen(window, 'a window around the frame');
    const frame = document.createElement('iframe');
    frame.style.display = 'none';
    document.body.append(frame);
    listen(frame.contentWindow, 'a different frame');
    return true;
  })()`;
  for (const context of around) await evaluate(page, context, watch);
  const answered = await evaluate(page, own, `new Promise(resolve => {
    addEventListener('message', event => { if (event.data && event.data.id === ${JSON.stringify(id)}) resolve(true); });
    parent.postMessage({ jsonrpc: '2.0', id: ${JSON.stringify(id)}, method: 'artifact/initialize', params: { specVersion: '0.2', capabilities: [] } }, '*');
    setTimeout(() => resolve(false), ${timeoutMs});
  })`, { awaitPromise: true, timeoutMs: timeoutMs + 3000 });
  await delay(graceMs);
  const heard = await Promise.all(around.map(context => evaluate(page, context, 'JSON.stringify(window.__PA_HEARD__.slice(0, 10))')));
  const others = heard.flatMap(text => JSON.parse(text)).map(String);
  return { answered: answered === true, others: [...new Set(others)] };
}

function safeOrigin(url) {
  try { const u = new URL(url); return u.origin === 'null' ? u.protocol : u.origin; } catch { return '(no address)'; }
}

/**
 * Reads the attributes of the frame element that holds a frame, from the document around it.
 * @param {object} page
 * @param {string} frameId  the frame (for example `frameId` from readProbe)
 * @returns {Promise<{ frameId: string, nodeName: string, attributes: Record<string, string>,
 *   sandbox: string | null, src: string | null, allow: string | null } | null>}
 *   null for the top frame. `sandbox`, `src` and `allow` are null when the attribute is not there; an empty
 *   string is an attribute with no value.
 */
export async function readFrameElement(page, frameId) {
  if (!page || page.closed) throw new Error('The page is closed.');
  if (frameId === page.mainFrameId) return null;
  const cdp = page.browser.cdp;
  const frame = page.frames.get(frameId);
  const parentSession = frame?.parentId ? page.frames.get(frame.parentId)?.sessionId : null;
  // The element is in the document of the parent frame. Ask that session first, then the others.
  const order = [...new Set([parentSession, ...page.sessions].filter(Boolean))];
  let lastError = null;
  for (const sessionId of order) {
    try {
      const owner = await cdp.send('DOM.getFrameOwner', { frameId }, sessionId);
      const { node } = await cdp.send('DOM.describeNode', { backendNodeId: owner.backendNodeId }, sessionId);
      const attributes = Object.create(null);
      const flat = Array.isArray(node?.attributes) ? node.attributes : [];
      for (let i = 0; i + 1 < flat.length && i < 400; i += 2) {
        attributes[String(flat[i]).toLowerCase()] = String(flat[i + 1]).slice(0, 4000);
      }
      const get = name => (name in attributes ? attributes[name] : null);
      return { frameId, nodeName: String(node?.nodeName ?? '').toLowerCase(), attributes, sandbox: get('sandbox'), src: get('src'), allow: get('allow') };
    } catch (error) { lastError = error; }
  }
  throw new Error(`The suite could not read the frame element of the frame: ${lastError ? lastError.message : 'the browser does not know the frame'}`);
}

/**
 * Gives the response of the document of a frame, as the browser got it: { frameId, url, status, headers }.
 * `headers` has names in lower case and a list of values for each name. null if the document did not come from
 * the network (for example a srcdoc frame) or the suite did not see the response. It is the response of the document
 * that the frame shows now: a response that did not replace the document does not count.
 * @param {object} page
 * @param {string} [frameId]  default: the top frame
 * @returns {{ frameId: string, url: string, status: number | null, headers: Record<string, string[]> } | null}
 */
export function readFrameResponse(page, frameId = page?.mainFrameId) {
  if (!page) throw new Error('readFrameResponse needs the page.');
  const responses = page.documents.get(frameId) ?? [];
  const loaderId = page.frames.get(frameId)?.loaderId ?? null;
  const shown = responses.findLast(r => loaderId === null || r.loaderId === null || r.loaderId === loaderId);
  return shown ? shown.response : null;
}
