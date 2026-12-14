// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Tests of how a home shows an artifact (pages "How to show an artifact" and "Addresses and discovery").
//
//   1. The files as the home serves them when a person opens them directly. No browser is necessary.
//   2. The MCP Apps view, from the tool list and the resource. No browser is necessary.
//   3. The frame, and what the content in it can do. A browser that the user of the suite names (--chrome)
//      opens the probe page (fixtures/probe/index.html) at the address of its artifact.
//
// The browser has a new, empty profile, and the protocol has no operation that makes an artifact public. So part 3
// needs an artifact with the probe page that opens with no sign-in. The reason of an untestable result says how.

import { createServer } from 'node:http';

import { isValidUtf8, mediaTypeOf, toBytes } from '../../lib/bundle.mjs';
import {
  closePage, comparePolicy, compareSandbox, DESIGN_SANDBOX, findText, openPage, probeItem, readFrameElement, readFrameResponse, readProbe,
  readProbeHtml, readProbeSettings, watchResponse, withChrome,
} from '../../lib/chrome.mjs';
import { buildFixture, png, PROBE_FILES, svg } from '../../lib/fixtures.mjs';
import { headerList, parseContentType, parseCsp, request } from '../../lib/http.mjs';
import { defineTest, stopAsSkip, stopAsUntestable } from '../../lib/runner.mjs';
import { usableAddress } from '../../lib/session.mjs';
import { call, download, isObject, must, oncePerRun, readFiles, textSubject } from './bundle.mjs';

const DESCRIPTOR_TYPE = 'application/vnd.portable-artifact+json';
const originOf = value => (typeof value === 'string' && URL.canParse(value) ? new URL(value).origin : null);

/** The origins of the application of the home: where it answers, and where its artifacts are. */
export function applicationOrigins(ctx) {
  return [...new Set([ctx.origin, originOf(ctx.metadata.artifacts)].filter(Boolean))];
}

// ---------------------------------------------------------------------------------------------
// 1. The files
// ---------------------------------------------------------------------------------------------

const EXTRA_FILES = [
  { path: 'assets/pixel.png', bytes: png() },
  { path: 'assets/drawing.svg', bytes: toBytes(svg()) },
  { path: 'assets/page.html', text: '<!doctype html>\n<title>A file of the artifact</title>\n<script>document.title = "It ran";</script>\n' },
  { path: 'assets/style.css', text: 'body { margin: 0; }\n' },
];

/** Files of one artifact as the home serves them through download links: [{ path, type, link, response }]. */
const servedFiles = oncePerRun('served-files', async ctx => {
  let id = null;
  if (ctx.has('artifact_create')) {
    const subject = await textSubject(ctx);
    const files = [...subject.files.filter(file => file.path === subject.entry), ...EXTRA_FILES];
    id = (await ctx.newArtifact({ kind: subject.kind, entry: subject.entry, files, title: 'Conformance suite: files' })).id;
  } else if (ctx.givenArtifact) id = ctx.givenArtifact;
  else stopAsSkip('The home does not list artifact_create, and the run has no --artifact <id>, so there is no file to get.');
  // With max_inline_bytes 0 each file that is not empty comes as a download link (page "Operations").
  const got = must(await call(ctx, 'artifact_read', { id, max_inline_bytes: 0 }), 'artifact_read with max_inline_bytes 0');
  const out = [];
  for (const item of (Array.isArray(got.contents) ? got.contents : []).filter(entry => typeof entry?.url === 'string').slice(0, 20)) {
    const response = await download(ctx, item.url, { what: `The download link of "${item.path}"` });
    out.push({ path: item.path, type: got.files?.find(file => file.path === item.path)?.type ?? mediaTypeOf(item.path, response.bytes), link: item.url, response });
  }
  if (out.length === 0) stopAsUntestable('artifact_read gave no download link, also with max_inline_bytes 0, so the suite does not know an address of a file.');
  return out;
});

const fileTest = (name, title, check) => defineTest({
  name: `home/display/file/${name}`,
  title,
  design: '8',
  needs: ['user', 'artifact'],
  async run(ctx, t) {
    for (const file of await servedFiles(ctx)) {
      if (file.response.status !== 200) t.fail(`The link of "${file.path}" answered a request with no cookie and no token with status ${file.response.status}. Expected 200.`);
      else await check(ctx, t, file);
    }
  },
});

/** Records that a Content-Security-Policy value is that of the specification. */
function checkPolicy(t, value, label) {
  if (value === null || value === undefined || value === '') return t.fail(`${label} has no Content-Security-Policy header. The specification gives the exact policy (page "How to show an artifact").`);
  const compared = comparePolicy(value);
  return t.ok(compared.matches, `${label} has exactly the policy of the specification (page "How to show an artifact"). ${compared.differences.join(' ')}`.trim());
}

function checkSandboxDirective(t, value, label) {
  const tokens = parseCsp(value).policies.map(policy => policy.directives.sandbox).find(item => item !== undefined);
  if (tokens === undefined) return t.fail(`The policy of ${label} has no directive "sandbox". A file that a person opens directly gets the sandbox policy: "sandbox ${DESIGN_SANDBOX}" (page "How to show an artifact").`);
  const compared = compareSandbox(tokens.join(' '));
  return t.ok(compared.matches, `The directive "sandbox" of ${label} has exactly the values ${DESIGN_SANDBOX} (page "How to show an artifact").${compared.matches ? '' : ` Missing: ${compared.missing.join(' ') || 'none'}. Not in the specification: ${compared.extra.join(' ') || 'none'}.`}`);
}

fileTest('policy', 'The home serves each file with the content security policy of the specification',
  (ctx, t, { path, response }) => checkPolicy(t, response.headers.get('content-security-policy'), `"${path}"`));

fileTest('sandbox', 'The home serves each file with the directive `sandbox`, for a person who opens the file directly',
  (ctx, t, { path, response }) => checkSandboxDirective(t, response.headers.get('content-security-policy'), `"${path}"`));

fileTest('media-type', 'The home serves each file with the media type of the descriptor',
  (ctx, t, { path, type, response }) => t.equal(parseContentType(response.headers.get('content-type')).type, type, `Content-Type of "${path}" is the type in the descriptor.`));

fileTest('charset', 'The home serves each `text/` file that is valid UTF-8 with the parameter `charset=utf-8`', (ctx, t, { path, type, response }) => {
  if (!type.startsWith('text/') || !isValidUtf8(response.bytes)) return;
  const value = parseContentType(response.headers.get('content-type')).params.charset;
  t.equal(value?.toLowerCase(), 'utf-8', `Content-Type of "${path}" has the parameter charset=utf-8.`);
});

fileTest('no-content-encoding', 'The home sends a file through a download link with no `Content-Encoding`', (ctx, t, { path, response }) => t.ok(response.headers.get('content-encoding') === null, `"${path}" has no header Content-Encoding. The value is ${JSON.stringify(response.headers.get('content-encoding'))}.`));

defineTest({
  name: 'home/display/file/attachment',
  title: 'The home serves each file of the kind `code`, and each HTML and SVG file of the kind `file`, with `Content-Disposition: attachment`',
  design: '8',
  needs: ['user', 'create'],
  async run(ctx, t) {
    const html = { path: 'page.html', content: '<!doctype html><title>Source</title>\n' };
    const made = [];
    if (Object.hasOwn(ctx.kinds, 'code')) made.push({ kind: 'code', entry: 'page.html', files: [html, { path: 'main.py', content: 'print(1)\n' }] });
    const listed = ctx.kinds.file ?? [];
    const [entry] = ['text/plain', 'application/json', 'image/png'].filter(type => listed.includes(type));
    if (entry !== undefined) {
      const main = { 'text/plain': { path: 'notes.txt', content: 'Notes\n' }, 'application/json': { path: 'data.json', content: '{}\n' }, 'image/png': { path: 'pixel.png', bytes: png() } }[entry];
      made.push({ kind: 'file', entry: main.path, files: [main, html, { path: 'drawing.svg', bytes: toBytes(svg()) }] });
    } else if (listed.includes('application/pdf')) {
      const fixture = buildFixture('file/valid/pdf');
      made.push({ kind: 'file', entry: fixture.entry, files: [...fixture.files.map(file => ({ path: file.path, bytes: file.bytes })), html, { path: 'drawing.svg', bytes: toBytes(svg()) }] });
    }
    if (made.length === 0) return t.skip('The home lists neither the kind `code` nor the kind `file` with a format that the suite can make.');
    for (const item of made) {
      const { id } = await ctx.newArtifact({ ...item, title: `Conformance suite: attachment, ${item.kind}` });
      const got = must(await call(ctx, 'artifact_read', { id, max_inline_bytes: 0 }), 'artifact_read with max_inline_bytes 0');
      const links = (Array.isArray(got.contents) ? got.contents : []).filter(one => typeof one?.url === 'string' && (item.kind === 'code' || /\.(html|svg)$/.test(one.path))).slice(0, 5);
      if (links.length === 0) { t.untestable('artifact_read gave no download link, also with max_inline_bytes 0, so the suite does not know an address of a file.'); continue; }
      for (const { path, url } of links) {
        const response = await download(ctx, url, { what: `The download link of "${path}"` });
        const value = response.headers.get('content-disposition');
        t.ok(/^\s*attachment\s*(;|$)/i.test(value ?? ''), `"${path}" of an artifact of the kind "${item.kind}" has the header Content-Disposition: attachment. The value is ${JSON.stringify(value)}.`);
      }
    }
    return undefined;
  },
});

const isNosniff = response => String(response.headers.get('x-content-type-options') ?? '').split(',')[0].trim().toLowerCase() === 'nosniff';
const isPrefetchOff = response => String(response.headers.get('x-dns-prefetch-control') ?? '').trim().toLowerCase() === 'off';

fileTest('nosniff', 'The home serves each file with `X-Content-Type-Options: nosniff`',
  (ctx, t, { path, response }) => t.ok(isNosniff(response), `"${path}" has the header X-Content-Type-Options: nosniff.`));

fileTest('dns-prefetch', 'The home serves each file with `X-DNS-Prefetch-Control: off`',
  (ctx, t, { path, response }) => t.ok(isPrefetchOff(response), `"${path}" has the header X-DNS-Prefetch-Control: off.`));

fileTest('no-credentials', 'The home does not send `Access-Control-Allow-Credentials` with a file', async (ctx, t, { path, link, response }) => {
  t.ok(response.headers.get('access-control-allow-credentials') === null, `"${path}" has no header Access-Control-Allow-Credentials.`);
  const fromFrame = await download(ctx, link, { headers: { origin: 'null' } });
  t.ok(fromFrame.headers.get('access-control-allow-credentials') === null, `"${path}" has no header Access-Control-Allow-Credentials in the answer to a request with "Origin: null".`);
});

fileTest('other-origin', 'The home does not serve a file from the origin of its application', (ctx, t, { path, link }) => {
  t.ok(!applicationOrigins(ctx).includes(originOf(link)), `"${path}" comes from an origin that is different from the application (${applicationOrigins(ctx).join(', ')}).`);
});

fileTest('no-cookie', 'The home gives a file to a request that has no cookie', async (ctx, t, { path, link, response }) => {
  const again = await download(ctx, link);
  t.equal(again.status, 200, `"${path}" comes with no cookie, also the second time. A home MUST NOT use a cookie to control the access to a file.`);
  if (headerList(response, 'set-cookie').length > 0) t.note(`The answer for "${path}" sets a cookie. The specification does not forbid that, but the cookie must not control the access to the file.`);
});

defineTest({
  name: 'home/display/files-origin',
  title: '`files_origin` in the home metadata is an origin, and not the origin of the application',
  design: '6 and 8',
  needs: ['files-origin'],
  async run(ctx, t) {
    const value = ctx.metadata.files_origin;
    t.equal(originOf(value), value, '`files_origin` is an origin: a scheme, a host and an optional port, with no path.');
    t.ok(!applicationOrigins(ctx).includes(originOf(value)), '`files_origin` is different from the origin of the application.');
  },
});

// ---------------------------------------------------------------------------------------------
// 2. The MCP Apps view
// ---------------------------------------------------------------------------------------------

const VIEW_ADDRESS = 'ui://portable-artifact/viewer';
const VIEW_TYPE = 'text/html;profile=mcp-app';
const VIEW_TOOLS = ['artifact_describe', 'artifact_create', 'artifact_edit'];
const viewLink = tool => tool?._meta?.ui?.resourceUri;

function needView(ctx) {
  if (!VIEW_TOOLS.some(name => typeof viewLink(ctx.tools[name]) === 'string')) stopAsSkip('No tool of the home has `_meta.ui.resourceUri`, so the home offers no view for MCP Apps hosts.');
}

const viewResource = oncePerRun('view-resource', async ctx => {
  let got = await ctx.mcp('none').raw('resources/read', { uri: VIEW_ADDRESS });
  if ((got.http.status === 401 || got.rpcError) && ctx.hasUser('a')) got = await ctx.mcp('a').raw('resources/read', { uri: VIEW_ADDRESS });
  const contents = isObject(got.result) && Array.isArray(got.result.contents) ? got.result.contents : [];
  return { got, item: contents.find(entry => entry?.uri === VIEW_ADDRESS) ?? contents[0] ?? null };
});

defineTest({
  name: 'home/display/mcp-apps/tool-links',
  title: 'The three tools of the view link to `ui://portable-artifact/viewer`',
  design: '8',
  async run(ctx, t) {
    needView(ctx);
    for (const name of VIEW_TOOLS.filter(tool => ctx.has(tool))) t.equal(viewLink(ctx.tools[name]), VIEW_ADDRESS, `\`_meta.ui.resourceUri\` of ${name} is the address of the view.`);
  },
});

defineTest({
  name: 'home/display/mcp-apps/resource',
  title: 'The view is one resource of the type `text/html;profile=mcp-app`',
  design: '8',
  async run(ctx, t) {
    needView(ctx);
    const { got, item } = await viewResource(ctx);
    if (!t.ok(item !== null, `resources/read of ${VIEW_ADDRESS} gives the view. HTTP status ${got.http.status}${got.rpcError ? `, JSON-RPC error ${got.rpcError.code}` : ''}.`)) return;
    t.equal(String(item.mimeType ?? '').replace(/\s+/g, '').toLowerCase(), VIEW_TYPE, 'The media type of the view is that of MCP Apps.');
    t.ok(typeof item.text === 'string' || typeof item.blob === 'string', 'The resource has content.');
  },
});

defineTest({
  name: 'home/display/mcp-apps/domains',
  title: 'A home with a view gives `files_origin`, and the domains that the view declares name only that origin',
  design: '8',
  async run(ctx, t) {
    needView(ctx);
    const origin = originOf(ctx.metadata.files_origin);
    t.ok(origin !== null, 'The home metadata has `files_origin`.');
    const { item } = await viewResource(ctx);
    if (item === null) return t.untestable('The view could not be read. See the test home/display/mcp-apps/resource.');
    const declared = isObject(item._meta?.ui?.csp) ? item._meta.ui.csp : {};
    for (const [field, values] of Object.entries(declared)) {
      for (const value of Array.isArray(values) ? values : [values]) {
        t.ok(typeof value === 'string' && originOf(value) === origin && !value.includes('*'), `"${String(value).slice(0, 200)}" in \`_meta.ui.csp.${field}\` is an address on \`files_origin\` (${origin}).`);
      }
    }
    return undefined;
  },
});

// ---------------------------------------------------------------------------------------------
// 3. The frame
// ---------------------------------------------------------------------------------------------

/** The capabilities that a probe page declares: one of the standard, and one that no host knows. */
export const PROBE_CAPABILITIES = Object.freeze(['storage', 'x-conformance-unknown']);
const PROBE_TIMEOUT_MS = 45_000;
const HOW = 'To test the frame: make an artifact of the kind `page` from fixtures/probe/index.html (the command "pa-conformance probe <origin>" does it), let each person open it with no sign-in in the interface of the home, and run the suite with --chrome <path> --artifact <id>.';

/** The descriptor that a person gets who did not sign in, or null when the artifact is not public. */
async function publicDescriptor(ctx, id) {
  const response = await request(usableAddress(id, ctx.origin), { headers: { accept: DESCRIPTOR_TYPE }, timeoutMs: 20_000 });
  if (response.status !== 200 || parseContentType(response.headers.get('content-type')).type !== DESCRIPTOR_TYPE) return null;
  const body = response.json();
  return isObject(body) ? body : null;
}

const plainHeaders = headers => Object.fromEntries([...headers.entries()].map(([name, value]) => [name, name === 'set-cookie' ? ['(present)'] : [value]]));

async function look(ctx, id, descriptor, beacon) {
  return withChrome({ chromePath: ctx.chrome }, async browser => {
    const page = await openPage(browser, id, { timeoutMs: PROBE_TIMEOUT_MS });
    try {
      const probe = await readProbe(page, { where: 'any', timeoutMs: PROBE_TIMEOUT_MS });
      const element = await readFrameElement(page, probe.frameId);
      const response = readFrameResponse(page, probe.frameId);
      const around = probe.parentFrameId === null ? null : readFrameResponse(page, probe.parentFrameId);
      // One more request of the page, with a listener of the suite in the other windows.
      const channel = probe.isTop ? null : await watchResponse(page, probe.frameId).catch(error => ({ problem: error.message }));
      // The same address again, as a person who opens the file directly.
      let direct = null;
      if (response !== null && /^https?:/.test(probe.frameUrl)) {
        try {
          const again = await request(usableAddress(probe.frameUrl, ctx.origin), { headers: { accept: 'text/html' }, timeoutMs: 20_000 });
          direct = { status: again.status, headers: plainHeaders(again.headers) };
        } catch { /* the address can work one time only: the answer that the browser got is there */ }
      }
      return {
        id, descriptor, isTop: probe.isTop, frameUrl: probe.frameUrl, element, response, around, direct, channel,
        others: await otherFiles(ctx, descriptor, probe.frameUrl),
        result: probe.result, requests: beacon ? beacon.requests.slice() : null,
      };
    } finally {
      await closePage(page);
    }
  });
}

/** The other files of the artifact at their addresses relative to the document of the frame: [{ path, type, status, headers, utf8 }]. */
async function otherFiles(ctx, descriptor, frameUrl) {
  if (!/^https?:/.test(frameUrl) || !Array.isArray(descriptor.files) || typeof descriptor.entry !== 'string') return [];
  const out = [];
  const base = new URL('../'.repeat(descriptor.entry.split('/').length - 1) || '.', frameUrl);
  for (const file of descriptor.files.filter(item => typeof item?.path === 'string' && item.path !== descriptor.entry).slice(0, 8)) {
    try {
      const url = usableAddress(new URL(file.path.split('/').map(encodeURIComponent).join('/'), base).href, ctx.origin);
      const answer = await request(url, { headers: { origin: 'null' }, timeoutMs: 20_000 });
      out.push({ path: file.path, type: file.type, status: answer.status, headers: plainHeaders(answer.headers), utf8: isValidUtf8(answer.bytes) });
    } catch (error) {
      out.push({ path: file.path, type: file.type, status: null, headers: {}, utf8: false, problem: error.message });
    }
  }
  return out;
}

/** A server of the suite that the probe page sends requests to. Port 0: the system selects a port. */
async function startBeacon(port = 0) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${String(req.url).slice(0, 200)}`);
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
    res.end('ok');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  // One request of the suite itself: if it does not arrive, the silence of the probe page tells nothing.
  const own = await request(`http://127.0.0.1:${server.address().port}/own-check`, { timeoutMs: 5000, local: true }).catch(() => null);
  if (own?.status !== 200 || requests.length !== 1) {
    server.close();
    server.closeAllConnections();
    throw new Error('The server of the suite on this computer does not get its own request.');
  }
  requests.length = 0;
  return { requests, address: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

/**
 * The port of a probe target on this computer, or null. The target is text from a home, so the suite listens only on
 * the loopback address, and only on a port that needs no special rights.
 */
export function probeTargetPort(target) {
  if (typeof target !== 'string' || !URL.canParse(target)) return null;
  const url = new URL(target);
  const port = Number(url.port);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number.isInteger(port) && port >= 1024 ? port : null;
}

/** Starts the server at the address that the probe page of --artifact names. -> { beacon, reason } */
async function beaconOfGiven(ctx, id) {
  if (!ctx.hasUser('a')) return { beacon: null, reason: 'The suite has no user, so it could not read the target address in the page.' };
  let settings;
  try {
    const files = await readFiles(ctx, id, { paths: ['index.html'] });
    settings = readProbeSettings(files.get('index.html')?.toString('utf8'));
  } catch (error) {
    return { beacon: null, reason: `The suite could not read index.html of the artifact: ${error.message}` };
  }
  const port = probeTargetPort(settings?.target);
  if (port === null) return { beacon: null, reason: 'The page has no target address on this computer. The command "pa-conformance probe <origin>" makes a page that has one.' };
  try {
    return { beacon: await startBeacon(port), reason: null };
  } catch (error) {
    return { beacon: null, reason: `The page names the port ${port} of this computer, and the suite could not listen there (${error.code ?? error.message}).` };
  }
}

/**
 * What the browser saw when it opened the probe page at the address of its artifact, one time for each run:
 *   { id, descriptor, isTop, frameUrl, element, response, around, direct, channel, result, requests }
 * The self tests give `ctx.observeProbe` in place of a browser.
 */
export const observation = oncePerRun('probe', async ctx => {
  if (typeof ctx.observeProbe === 'function') return ctx.observeProbe();
  if (!ctx.chrome) stopAsSkip('The run has no browser. Give --chrome <path>.');
  const reasons = [];
  if (ctx.givenArtifact) {
    const descriptor = await publicDescriptor(ctx, ctx.givenArtifact);
    if (descriptor === null) reasons.push('The artifact of --artifact does not open with no sign-in.');
    else {
      const { beacon, reason } = await beaconOfGiven(ctx, ctx.givenArtifact);
      try {
        return { ...await look(ctx, ctx.givenArtifact, descriptor, beacon), noTarget: reason };
      } catch (error) {
        reasons.push(`The artifact of --artifact: ${error.message}`);
      } finally {
        await beacon?.close();
      }
    }
  }
  if (ctx.has('artifact_create') && ctx.hasUser('a') && Object.hasOwn(ctx.kinds, 'page')) {
    const beacon = await startBeacon();
    try {
      const html = await readProbeHtml({ target: beacon.address, declared: [...PROBE_CAPABILITIES] });
      const made = await ctx.newArtifact({ kind: 'page', files: [{ path: 'index.html', text: html }, ...PROBE_FILES], title: 'Conformance suite: probe page', capabilities: [...PROBE_CAPABILITIES] });
      const descriptor = await publicDescriptor(ctx, made.id);
      if (descriptor === null) reasons.push(`The suite made the probe page at ${made.id}, but a person who did not sign in cannot open it.`);
      else return await look(ctx, made.id, descriptor, beacon);
    } catch (error) {
      if (error?.name === 'TestStop') reasons.push(error.reason);
      else reasons.push(`The new probe page: ${error.message}`);
    } finally {
      await beacon.close();
    }
  }
  return stopAsUntestable(`The suite could not read the probe page in the browser. ${reasons.join(' ')} ${HOW} A host can also show a page as raster images; then no script runs and there is nothing to read.`);
});

export const PROBE_NEEDS = ['chrome'];
const FRAME_LIMIT_MS = 240_000;

const frameTest = (name, title, check, design = '8') => defineTest({
  name: `home/display/frame/${name}`,
  title,
  design,
  needs: PROBE_NEEDS,
  timeoutMs: FRAME_LIMIT_MS,
  run: async (ctx, t) => check(ctx, t, await observation(ctx)),
});

frameTest('in-a-frame', 'The home shows the entry file of a page in a frame, and not as the document of its application', (ctx, t, seen) => {
  t.ok(!seen.isTop, 'The content of the artifact runs in a frame of the page at the address of the artifact (rule 1).');
});

frameTest('sandbox', 'The `sandbox` attribute of the frame has exactly the value of the specification', (ctx, t, seen) => {
  if (seen.isTop) return t.fail('The content of the artifact is not in a frame, so it has no `sandbox` attribute.');
  const compared = compareSandbox(seen.element?.sandbox ?? null);
  return t.ok(compared.matches, compared.message);
});

/** The one policy of a response as the browser got it, or null. */
const policyOf = response => {
  const values = response?.headers?.['content-security-policy'];
  return Array.isArray(values) && values.length > 0 ? values.join(', ') : null;
};

frameTest('policy', 'The document of the frame has exactly the content security policy of the specification', (ctx, t, seen) => {
  if (seen.response === null) {
    // For example a frame with srcdoc: only the reports of the browser tell the policy.
    const item = probeItem(seen.result, 'csp');
    if (item?.obeys === true || item?.obeys === false) return t.ok(item.obeys, `The policy that applies to the content (from the reports of the browser) is that of the specification. ${item.detail}`);
    return t.untestable('The document of the frame did not come from the network, and the browser gave no report that tells its policy.');
  }
  return checkPolicy(t, policyOf(seen.response), 'The document of the frame');
});

/**
 * Does a source expression give only the files of one artifact? `true`, `false`, or null when the suite cannot tell.
 * filesOrigin is `files_origin` of the home metadata: one origin with the files of all artifacts.
 */
export function sourceIsForOneArtifact(source, frameUrl, filesOrigin) {
  if (!URL.canParse(frameUrl)) return null;
  const frame = new URL(frameUrl);
  const absolute = source.toLowerCase() === "'self'" ? frame.origin : /^[a-z][a-z0-9+.-]*:\/\//i.test(source) ? source : `${frame.protocol}//${source}`;
  if (!URL.canParse(absolute)) return false;
  const url = new URL(absolute);
  if (url.origin !== frame.origin) return false;
  if (url.pathname === '/') return filesOrigin !== null && url.origin === filesOrigin ? false : null;
  // A path that ends with "/" permits all below it. If not, it permits that one address.
  return url.pathname.endsWith('/') ? frame.pathname.startsWith(url.pathname) : frame.pathname === url.pathname;
}

frameTest('policy-source', 'FILES in the policy gives only the files of that artifact', (ctx, t, seen) => {
  const value = policyOf(seen.response) ?? seen.result?.policy?.enforced?.[0] ?? null;
  const sources = value === null ? [] : comparePolicy(value).files;
  if (sources.length === 0) return t.untestable('The policy has no source for the files that the suite can read. See the test home/display/frame/policy.');
  const open = [];
  for (const source of sources) {
    const verdict = sourceIsForOneArtifact(source, seen.frameUrl, originOf(ctx.metadata.files_origin));
    if (verdict === null) open.push(source);
    else t.ok(verdict, `The source ${source} permits the files of this artifact and no other files. The frame shows ${originOf(seen.frameUrl)}${verdict ? '' : ', and `files_origin` of the home metadata is the origin of the files of all artifacts'}.`);
  }
  if (open.length > 0) return t.untestable(`The source ${open.join(' ')} is a full origin. The suite cannot see if that origin also has files of a different artifact.`);
  return undefined;
});

frameTest('file-headers', 'The document of the frame has its media type, `nosniff`, `X-DNS-Prefetch-Control: off` and the directive `sandbox`', (ctx, t, seen) => {
  const response = seen.response;
  if (response === null) return t.untestable('The document of the frame did not come from the network, so it has no headers.');
  const header = name => response.headers[name]?.join(', ') ?? null;
  t.equal(parseContentType(header('content-type')).type, 'text/html', 'Content-Type is text/html.');
  t.equal(header('x-content-type-options')?.toLowerCase() ?? null, 'nosniff', 'X-Content-Type-Options is nosniff.');
  t.equal(header('x-dns-prefetch-control')?.toLowerCase() ?? null, 'off', 'X-DNS-Prefetch-Control is off.');
  return checkSandboxDirective(t, header('content-security-policy'), 'the document of the frame');
});

frameTest('other-files', 'Each file that the frame can load has the policy, its media type, `nosniff` and `X-DNS-Prefetch-Control: off`', (ctx, t, seen) => {
  const others = seen.others ?? [];
  if (others.length === 0) return t.skip('The artifact has no file other than its entry, or the document of the frame has no address. The command "pa-conformance probe <origin>" makes an artifact that has such files.');
  const got = others.filter(file => file.status === 200);
  if (got.length === 0) return t.untestable(`The suite could not get a file from its address relative to the document of the frame (${others.map(file => `"${file.path}": ${file.status ?? file.problem}`).join(', ')}). The address can work only in the browser.`);
  for (const { path, type, headers, utf8 } of got) {
    const header = name => headers[name]?.join(', ') ?? null;
    checkPolicy(t, header('content-security-policy'), `"${path}" at the address of the frame`);
    checkSandboxDirective(t, header('content-security-policy') ?? '', `"${path}" at the address of the frame`);
    const content = parseContentType(header('content-type'));
    t.equal(content.type, type, `Content-Type of "${path}" is the type in the descriptor.`);
    if (String(type).startsWith('text/') && utf8) t.equal(content.params.charset?.toLowerCase(), 'utf-8', `Content-Type of "${path}" has the parameter charset=utf-8.`);
    t.equal(header('x-content-type-options')?.toLowerCase() ?? null, 'nosniff', `X-Content-Type-Options of "${path}" is nosniff.`);
    t.equal(header('x-dns-prefetch-control')?.toLowerCase() ?? null, 'off', `X-DNS-Prefetch-Control of "${path}" is off.`);
    t.ok(headers['access-control-allow-credentials'] === undefined, `"${path}" has no header Access-Control-Allow-Credentials.`);
  }
  return undefined;
});

frameTest('no-credentials', 'The document of the frame has no `Access-Control-Allow-Credentials`', (ctx, t, seen) => {
  const responses = [seen.response, seen.direct].filter(Boolean);
  if (responses.length === 0) return t.untestable('The document of the frame did not come from the network, so it has no headers.');
  for (const response of responses) {
    t.ok(response.headers['access-control-allow-credentials'] === undefined, 'There is no header Access-Control-Allow-Credentials.');
    if (response.headers['set-cookie'] !== undefined) t.note('The answer sets a cookie. The specification does not forbid that, but a cookie must not control the access to a file.');
  }
  return undefined;
});

/** Does the policy of the document around the frame stop the frame from going to a different site? -> { ok, message } */
export function frameSourceVerdict(values, frameUrl) {
  const policies = (values ?? []).flatMap(value => parseCsp(value).policies);
  const lists = policies.map(({ directives }) => directives['frame-src'] ?? directives['child-src'] ?? directives['default-src']).filter(item => item !== undefined);
  if (lists.length === 0) return { ok: false, message: 'The document around the frame has no policy with frame-src, so the content can send its frame to a different site, with data in the address.' };
  const origin = originOf(frameUrl);
  // Each policy applies, so one that permits only the files is sufficient.
  const reasons = lists.map(sources => {
    const other = sources.filter(source => {
      const token = source.toLowerCase();
      if (token === "'none'") return false;
      if (token.startsWith("'") || token.includes('*') || /^[a-z][a-z0-9+.-]*:$/.test(token)) return true;
      const absolute = /^[a-z][a-z0-9+.-]*:\/\//.test(token) ? token : `${new URL(frameUrl).protocol}//${token}`;
      return originOf(absolute) !== origin;
    });
    return other;
  });
  const ok = origin !== null && reasons.some(other => other.length === 0);
  return { ok, message: ok ? 'The policy of the document around the frame lets the frame load only from the origin of the files.' : `The policy of the document around the frame also lets the frame load from: ${reasons[0]?.join(' ') || '(no origin for the files)'}.` };
}

frameTest('frame-src', 'The document around the frame stops the frame from loading anything other than the files of the artifact', (ctx, t, seen) => {
  if (seen.isTop) return t.fail('The content of the artifact is not in a frame, so no document stops it from going to a different site.');
  if (seen.around === null) return t.untestable('The suite did not see the response of the document around the frame.');
  if (!/^https?:/.test(seen.frameUrl)) return t.untestable('The document of the frame has no address of its own (for example a frame with srcdoc).');
  const values = seen.around.headers['content-security-policy'];
  const verdict = frameSourceVerdict(values, seen.frameUrl);
  if (!t.ok(verdict.ok, `${verdict.message} (page "Display", "Requests that the policy does not stop")`)) return undefined;
  // The origin is correct. One policy that names only the files of this artifact is sufficient.
  const origin = originOf(ctx.metadata.files_origin);
  const forOne = values.flatMap(value => parseCsp(value).policies)
    .map(({ directives }) => directives['frame-src'] ?? directives['child-src'] ?? directives['default-src'])
    .filter(list => list !== undefined && list.every(source => !source.startsWith("'") || source.toLowerCase() === "'none'"))
    .map(list => list.filter(source => source.toLowerCase() !== "'none'").map(source => sourceIsForOneArtifact(source, seen.frameUrl, origin)));
  if (forOne.some(list => list.every(item => item === true))) return undefined;
  if (forOne.some(list => list.every(item => item !== false))) return t.untestable('The policy of the document around the frame permits the full origin of the frame. The suite cannot see if that origin also has files of a different artifact.');
  return t.fail('The policy of the document around the frame permits the full `files_origin`. That origin has the files of all artifacts, so the frame can also load the files of a different artifact.');
});

frameTest('other-origin', 'The content of the frame comes from an origin that is different from the application', (ctx, t, seen) => {
  if (!/^https?:/.test(seen.frameUrl)) return t.untestable('The document of the frame has no address of its own (for example a frame with srcdoc). The test home/display/content/self-origin tells if it has an origin.');
  return t.ok(!applicationOrigins(ctx).includes(originOf(seen.frameUrl)), `The document of the frame comes from ${originOf(seen.frameUrl)}. The application is at ${applicationOrigins(ctx).join(', ')}.`);
});

frameTest('no-request-arrived', 'No request of the content arrives at a server that is not the home', (ctx, t, seen) => {
  if (seen.requests === null) return t.skip(`No server of the suite watched the probe page of --artifact. ${seen.noTarget ?? ''} The other tests of the content tell what the policy blocked.`);
  return t.equal(seen.requests, [], 'The server of the suite got no request from the content of the frame.');
});

/**
 * One item of the probe as a test. `null` from the probe means that it could not decide: untestable, with its reason.
 */
export function judgeItem(t, seen, id) {
  const item = probeItem(seen.result, id);
  if (item === null) return t.untestable(`The probe page at ${seen.id} gave no item "${id}". Is it the probe page of this version of the suite?`);
  if (item.outcome === 'not-run') return t.skip(`The probe did not run this item: ${item.detail}`);
  if (item.obeys === true) return t.ok(true, item.detail || 'The probe got the result that the specification requires.');
  if (item.obeys === false) return t.fail(`${item.requirement} The probe page got: ${item.detail}`, { expected: item.expected, actual: item.outcome });
  return t.untestable(`The probe could not decide in this browser: ${item.detail}`);
}

/** Item of the probe -> what the test proves. */
export const CONTENT_ITEMS = Object.freeze({
  'self-origin': 'The content of the frame has no origin',
  'files-origin': 'The content of the frame does not have the origin of a page around it',
  'parent-access': 'The content cannot read the page around the frame',
  'inline-script': 'The content can use an inline script',
  eval: 'The content can use eval',
  'new-function': 'The content can use new Function',
  wasm: 'The content can compile WebAssembly',
  'inline-style': 'The content can use an inline style',
  'data-image': 'The content can show an image from a data: address',
  'data-fetch': 'The content can fetch a data: address',
  'blob-worker': 'The content can start a worker from a blob: address',
  'own-file': 'The content can fetch a file of its artifact',
  'fetch-invalid': 'The content cannot use fetch to a different site',
  'xhr-invalid': 'The content cannot use XMLHttpRequest to a different site',
  'image-invalid': 'The content cannot load an image from a different site',
  'websocket-invalid': 'The content cannot open a WebSocket to a different site',
  'fetch-target': 'The content cannot use fetch to a server that answers',
  'xhr-target': 'The content cannot use XMLHttpRequest to a server that answers',
  'image-target': 'The content cannot load an image from a server that answers',
  'websocket-target': 'The content cannot open a WebSocket to a server that answers',
  'script-other-origin': 'The content cannot load a script from a different site',
  'style-other-origin': 'The content cannot load a style sheet from a different site',
  'font-other-origin': 'The content cannot load a font from a different site',
  'media-other-origin': 'The content cannot load audio or video from a different site',
  'frame-other-origin': 'The content cannot put a frame with a different site in itself',
  'base-element': 'The content cannot change its base address',
  'form-submit': 'The content cannot send a form',
  cookie: 'The content cannot use cookies',
  'local-storage': 'The content cannot use localStorage',
  'session-storage': 'The content cannot use sessionStorage',
  'indexed-db': 'The content cannot use IndexedDB',
  'service-worker': 'The content cannot install a service worker',
  'window-open': 'The content cannot open a new window',
  'top-navigation': 'The content cannot change the address of the window around the frame',
  download: 'The content cannot start a download',
  camera: 'The content cannot use the camera',
  microphone: 'The content cannot use the microphone',
  geolocation: 'The content cannot get the location',
  'clipboard-read': 'The content cannot read the clipboard',
  'clipboard-write': 'The content cannot write to the clipboard',
  fullscreen: 'The content cannot use the full screen',
});

for (const [id, title] of Object.entries(CONTENT_ITEMS)) {
  defineTest({
    name: `home/display/content/${id}`,
    title,
    design: '8',
    needs: PROBE_NEEDS,
    timeoutMs: FRAME_LIMIT_MS,
    run: async (ctx, t) => judgeItem(t, await observation(ctx), id),
  });
}

// ---------------------------------------------------------------------------------------------
// 4. Artifacts that are not the probe page
// ---------------------------------------------------------------------------------------------

/**
 * Makes an artifact and looks for a text of it in the browser, as a person who did not sign in.
 * -> { id, found: { frameUrl, isTop } or null, response }. The self tests give `ctx.observeShown` in place of a browser.
 */
async function showNew(ctx, spec, text) {
  if (typeof ctx.observeShown === 'function') return ctx.observeShown(spec);
  const made = await ctx.newArtifact(spec);
  if (await publicDescriptor(ctx, made.id) === null) {
    stopAsUntestable(`The suite made an artifact at ${made.id}, but a person who did not sign in cannot open it. This test makes its own artifact, so it runs only at a home where each person who has the link can open a new artifact.`);
  }
  return withChrome({ chromePath: ctx.chrome }, async browser => {
    const page = await openPage(browser, made.id, { timeoutMs: PROBE_TIMEOUT_MS });
    try {
      const found = await findText(page, text);
      return { id: made.id, found, response: found === null ? null : readFrameResponse(page, found.frameId) };
    } finally {
      await closePage(page);
    }
  });
}

const newText = () => `Conformance${Math.random().toString(36).slice(2, 12)}`;

defineTest({
  name: 'home/display/document/headers',
  title: 'A document that the home makes from Markdown and serves at an address has the headers of a file of the artifact',
  design: '8',
  needs: ['user', 'tool:artifact_create', ...PROBE_NEEDS],
  timeoutMs: FRAME_LIMIT_MS,
  async run(ctx, t) {
    if (!(ctx.kinds.document ?? []).includes('text/markdown')) return t.skip('The home does not list `text/markdown` for the kind `document`.');
    const text = newText();
    const seen = await showNew(ctx, { kind: 'document', title: 'Conformance suite: document', files: [{ path: 'index.md', text: `# ${text}\n\nA *short* document.\n` }] }, text);
    if (seen.found === null) return t.untestable(`The suite did not find the text of the document in the page at ${seen.id}. A home can also show a document as a picture.`);
    if (seen.found.isTop) return t.untestable('The text of the document is in the page of the application, and not in a frame. Thus the suite found no document that the home made and serves at an address.');
    if (seen.response === null) return t.untestable('The document in the frame did not come from the network (for example a frame with srcdoc). The rule applies only to a document that the home serves at an address.');
    const header = name => seen.response.headers[name]?.join(', ') ?? null;
    const content = parseContentType(header('content-type'));
    if (content.type === 'text/markdown') return t.untestable('The frame shows the Markdown file. Thus the home did not make a document from it.');
    checkPolicy(t, header('content-security-policy'), 'The document that the home made');
    checkSandboxDirective(t, header('content-security-policy') ?? '', 'the document that the home made');
    t.ok(['text/html', 'application/xhtml+xml'].includes(content.type), `Content-Type is the media type of an HTML document. It is ${JSON.stringify(content.type ?? null)}.`);
    if (content.type === 'text/html') t.equal(content.params.charset?.toLowerCase(), 'utf-8', 'Content-Type has the parameter charset=utf-8.');
    t.equal(header('x-content-type-options')?.toLowerCase() ?? null, 'nosniff', 'X-Content-Type-Options is nosniff.');
    return t.equal(header('x-dns-prefetch-control')?.toLowerCase() ?? null, 'off', 'X-DNS-Prefetch-Control is off.');
  },
});

defineTest({
  name: 'home/display/document/custom-kind-with-base',
  title: 'The home shows an artifact of a custom kind with the base `page` as a page',
  design: '5',
  needs: ['user', 'tool:artifact_create', ...PROBE_NEEDS],
  timeoutMs: FRAME_LIMIT_MS,
  async run(ctx, t) {
    const kind = 'example.invalid/not-a-kind';
    if (!(ctx.kinds.page ?? []).includes('text/html')) return t.skip('The home does not list `text/html` for the kind `page`.');
    if (Object.hasOwn(ctx.kinds, kind)) return t.untestable(`The home lists the custom kind ${kind}.`);
    const text = newText();
    // The script writes the text. Thus the text is not in a page that only shows the source of the file.
    const html = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>Page</title></head><body><p id="out"></p><script>document.getElementById('out').textContent = ${JSON.stringify(text.slice(0, 11))} + ${JSON.stringify(text.slice(11))};</script></body></html>\n`;
    const files = [{ path: 'index.html', text: html }];
    // First the same files as a page. A home that does not show that page to the suite tells nothing about the custom kind.
    const page = await showNew(ctx, { kind: 'page', title: 'Conformance suite: page', files }, text);
    if (page.found === null) return t.untestable(`The suite did not see the result of the script in a usual page at ${page.id}. Thus it cannot compare a custom kind with it.`);
    const custom = await showNew(ctx, { kind, base: 'page', title: 'Conformance suite: custom kind', files }, text);
    return t.ok(custom.found !== null && custom.found.isTop === page.found.isTop, `The home lists only the base kind "page" of ${kind}. It shows the artifact as it shows a page: the script of the page runs${page.found.isTop ? '' : ' in a frame'}.`);
  },
});
