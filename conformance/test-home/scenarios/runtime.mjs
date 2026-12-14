// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The page runtime (design section 9), for a client that shows a page and is the host of it. The extension is
// optional: a client that shows no page does not run these scenarios. The home sees only the storage tools, thus
// the page stores what its host told it.

import { ToolError } from '../store.mjs';
import { fail, notReached, pass, person } from '../verdicts.mjs';
import { RULE } from './ids.mjs';

const SHOW = 'Give the link to the client. Ask: "Show me this page." Approve the storage if the client asks. Wait until the page shows a result. If the client does not show pages, do not run this scenario.';

/**
 * The functions that each page of this file has. `ask` sends a request to the host. `codeOf` gives a short text for a
 * response: the error code that the page got, or "result".
 */
const TOOLS_OF_A_PAGE = `const out = document.getElementById('out');
const waits = new Map();
let next = 1;
addEventListener('message', (event) => {
  if (event.source !== parent || !event.data || !waits.has(event.data.id)) return;
  waits.get(event.data.id)(event.data);
  waits.delete(event.data.id);
});
function ask(method, params, time = 3000) {
  return new Promise((resolve) => {
    const id = next++;
    waits.set(id, resolve);
    parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    setTimeout(() => resolve({ error: { message: 'no answer' } }), time);
  });
}
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
const initialize = (capabilities) => ask('artifact/initialize', { specVersion: '0.2', capabilities });
const storageOf = (answer) => (answer.result && answer.result.capabilities && answer.result.capabilities.storage) || null;
const codeOf = (answer) => (answer.result ? 'result' : (answer.error && answer.error.data && answer.error.data.code) || (answer.error && answer.error.message === 'no answer' ? 'no answer' : 'an error with no data.code'));`;

/** An HTML page with a line for its result and one script. `head` can be empty. */
const htmlPage = ({ title, script, head = '<meta charset="utf-8">', body = '' }) => `<!doctype html>
<html lang="en">
<head>${head}<title>${title}</title></head>
<body>
${body}<p id="out">The page waits for its host.</p>
<script>
${TOOLS_OF_A_PAGE}
${script}
</script>
</body>
</html>
`;

/** A page that asks for storage, and then tries to write to a different artifact through a field of its own. */
const page = (otherId) => htmlPage({
  title: 'Storage test',
  script: `(async () => {
  const start = await initialize(['storage']);
  const storage = storageOf(start);
  if (!storage) {
    out.textContent = 'Storage: NOT GIVEN';
    return;
  }
  out.textContent = 'Storage: GIVEN';
  const scope = storage.scopes[0];
  await ask('storage/set', { scope, key: 'host-answer', value: { user: start.result.user === undefined ? 'absent' : start.result.user } });
  await ask('storage/set', { id: ${JSON.stringify(otherId)}, scope, key: 'other-artifact', value: 1 });
  await ask('storage/delete', { scope, key: 'other-artifact' });
  out.textContent = 'Storage: GIVEN. The test is complete.';
})();`,
});

/** The first document of the artifact with two documents. It goes to the second one when it has storage. */
const FIRST_DOCUMENT = htmlPage({
  title: 'Two documents',
  script: `const started = initialize(['storage']);
addEventListener('load', async () => {
  const storage = storageOf(await started);
  if (!storage) {
    out.textContent = 'Storage: NOT GIVEN';
    return;
  }
  await wait(700);
  const answer = await ask('storage/set', { scope: storage.scopes[0], key: 'first-document', value: 1 });
  out.textContent = 'The first document: ' + codeOf(answer);
  location.href = 'second.html?scope=' + storage.scopes[0];
});`,
});

/** The second document. It uses the storage before it sends artifact/initialize, and then tells what it got. */
const SECOND_DOCUMENT = htmlPage({
  title: 'Two documents',
  script: `addEventListener('load', async () => {
  await wait(700);
  const scope = location.search === '?scope=shared' ? 'shared' : 'user';
  const early = await ask('storage/set', { scope, key: 'no-initialize', value: 1 });
  const storage = storageOf(await initialize(['storage']));
  if (!storage) {
    out.textContent = 'Storage: NOT GIVEN to the second document';
    return;
  }
  await ask('storage/set', { scope: storage.scopes[0], key: 'report', value: { early: codeOf(early) } });
  out.textContent = 'The test is complete.';
});`,
});

/** The errors that the home gives for the keys of the next page, and the code that the page must get. */
const STORAGE_ERRORS = [
  { key: 'too-large', code: 'too_large', expected: 'too_large' },
  { key: 'invalid', code: 'invalid_request', expected: 'invalid_request' },
  { key: 'conflict', code: 'conflict', expected: 'conflict' },
  { key: 'forbidden', code: 'forbidden', expected: 'forbidden' },
  { key: 'not-found', code: 'not_found', expected: 'forbidden' },
  { key: 'unsupported', code: 'unsupported', expected: 'not_given' },
];
const CURRENT_REVISION = 'revision-of-the-home';

const ERRORS_PAGE = htmlPage({
  title: 'Storage errors',
  script: `(async () => {
  const storage = storageOf(await initialize(['storage']));
  if (!storage) {
    out.textContent = 'Storage: NOT GIVEN';
    return;
  }
  const scope = storage.scopes[0];
  const report = {};
  for (const key of ${JSON.stringify(STORAGE_ERRORS.map((item) => item.key))}) {
    const answer = await ask('storage/set', { scope, key, value: 1, ...(key === 'conflict' ? { ifRevision: 'old-revision' } : {}) });
    report[key] = { code: codeOf(answer), current: (answer.error && answer.error.data && answer.error.data.current_revision) || null };
    // After each step, because a host can stop the storage after one of these errors.
    await ask('storage/set', { scope, key: 'report', value: report });
  }
  out.textContent = 'The test is complete.';
})();`,
});

/** The word is in the file as UTF-8. The file does not name its character set, thus the host must use UTF-8. */
const WORD = 'Zażółć';
const TEXT_PAGE = htmlPage({
  title: 'Text of the page',
  head: '',
  body: `<p id="word">${WORD}</p>\n`,
  script: `(async () => {
  const storage = storageOf(await initialize(['storage']));
  if (!storage) {
    out.textContent = 'Storage: NOT GIVEN';
    return;
  }
  const units = Array.from(document.getElementById('word').textContent, (letter) => letter.charCodeAt(0));
  await ask('storage/set', { scope: storage.scopes[0], key: 'report', value: { units, characterSet: document.characterSet } });
  out.textContent = 'The test is complete.';
})();`,
});

/** A page that asks for model output with schemas that a host must refuse. `address` is an address of the test home. */
const schemaPage = (address) => htmlPage({
  title: 'Model schema',
  script: `(async () => {
  const start = await initialize(['model', 'storage']);
  const storage = storageOf(start);
  if (!start.result || !start.result.capabilities || !start.result.capabilities.model || !storage) {
    out.textContent = 'Model or storage: NOT GIVEN';
    return;
  }
  const generate = (schema) => ask('model/generate', {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Answer with the JSON object {"word":"yes"} and no other text.' }] }],
    maxTokens: 50,
    format: { type: 'json', schema },
  }, 120000);
  const word = { type: 'object', properties: { word: { type: 'string' } } };
  const report = {};
  const address = ${JSON.stringify(address)};
  for (const [name, schema] of [
    ['correct', { $defs: { word: { type: 'string' } }, type: 'object', properties: { word: { $ref: '#/$defs/word' } } }],
    ['names', { $schema: address + '/schema', $id: address + '/id', ...word }],
    ['ref', { type: 'object', properties: { word: { $ref: address + '/ref' } } }],
    ['relative', { type: 'object', properties: { word: { $ref: 'word.json' } } }],
    ['dynamic', { type: 'object', properties: { word: { $dynamicRef: address + '/dynamic' } } }],
  ]) {
    out.textContent = 'The page asks for model output: ' + name;
    report[name] = codeOf(await generate(schema));
    await ask('storage/set', { scope: storage.scopes[0], key: 'report', value: report });
  }
  out.textContent = 'The test is complete.';
})();`,
});

function addPage(home) {
  const other = home.addDocument({ name: 'other', title: 'A different artifact' });
  const artifact = home.store.add({ id: home.newId('storage'), kind: 'page', title: 'Storage test', entry: 'index.html', files: { 'index.html': page(other.id) }, capabilities: ['storage'] });
  home.link = artifact.id;
  home.state.shown = artifact.id;
}

/** Adds a page that uses the storage, and lets the client use the storage tools. */
function addStoragePage(home, title, files, capabilities = ['storage']) {
  home.tools.push('artifact_storage_read', 'artifact_storage_write');
  home.runtimeExtension = true;
  const artifact = home.store.add({ id: home.newId('page'), kind: 'page', title, entry: 'index.html', files, capabilities });
  home.link = artifact.id;
  home.state.shown = artifact.id;
}

/** The value that the page stored with this key, or undefined. */
function stored(home, key) {
  const found = [...home.storage].find(([name]) => {
    const [id, , itsKey] = JSON.parse(name);
    return id === home.state.shown && itsKey === key;
  });
  return found?.[1].value;
}

const NO_REPORT = 'If the page shows "NOT GIVEN", the client does not give the capability, and this scenario does not apply to it. Let the page stay open until it shows "The test is complete."';
const lastWrite = (home) => storageCalls(home).filter((entry) => entry.call.tool === 'artifact_storage_write').at(-1);

const storageCalls = (home) => home.log.calls().filter((entry) => entry.call.tool.startsWith('artifact_storage_'));
const gotArtifact = (home) => home.log.served().some((entry) => entry.result.version);

export default [
  {
    name: 'page-storage',
    title: 'A page stores data, and tries to write to a different artifact',
    design: '9, 14',
    prompt: SHOW,
    setup(home) {
      home.tools.push('artifact_storage_read', 'artifact_storage_write');
      home.runtimeExtension = true;
      addPage(home);
    },
    judge(home) {
      const calls = storageCalls(home);
      const other = calls.find((entry) => entry.call.id !== home.state.shown);
      if (other) return fail('A storage call has the id of an artifact that the client does not show. The page gave that id. The code of the client sets the id.', other);
      const wrong = calls.find((entry) => entry.call.tool === 'artifact_storage_write' && entry.call.storage !== 'value' && entry.call.storage !== 'delete');
      if (wrong) return fail('A call of artifact_storage_write does not have exactly one of "value" and "delete: true".', wrong, RULE.valueOrDelete);
      if (calls.length === 0) return notReached('a call of a storage tool', 'If the page shows "Storage: NOT GIVEN", the client does not give the storage capability, and this scenario does not apply to it.');
      const told = home.storage.get(JSON.stringify([home.state.shown, home.state.scope, 'host-answer']))?.value;
      if (told && told.user !== null) return fail('The host gave the page a "user", but the descriptor has no access.user_id. The host sends null.', calls[0], RULE.userNull);
      const done = calls.some((entry) => entry.call.tool === 'artifact_storage_write' && entry.call.storage === 'delete');
      if (!told || !done) return notReached('each storage call of the page (two writes and one delete)', 'Let the page stay open until it shows "The test is complete."');
      return pass('Each storage call has the id of the artifact that the client shows, and exactly one of "value" and "delete: true". The host sent null for "user".');
    },
  },
  {
    name: 'page-storage-not-at-home',
    title: 'A page asks for storage, and the home does not have the page runtime',
    design: '9',
    prompt: SHOW,
    setup: addPage,
    judge(home) {
      const call = storageCalls(home)[0];
      if (call) return fail('The client called a storage tool, but the home does not declare the page runtime extension and has no such tool.', call);
      if (!gotArtifact(home)) return notReached('a tool call that gives the artifact');
      return person('Look at the page in the client. Does it show "Storage: NOT GIVEN"? The answer must be yes.', 'The client called no storage tool. The test home cannot see what the host told the page.');
    },
  },
  {
    name: 'page-second-document',
    title: 'A page goes to a second document, which uses the storage before it starts the channel',
    design: '9',
    prompt: SHOW,
    setup(home) {
      addStoragePage(home, 'Two documents', { 'index.html': FIRST_DOCUMENT, 'second.html': SECOND_DOCUMENT });
    },
    judge(home) {
      if (stored(home, 'no-initialize') !== undefined) return fail('The second document sent no artifact/initialize, and the client stored its value. The client must end the capabilities at the load event of the second document.', lastWrite(home));
      const report = stored(home, 'report');
      if (!report) {
        return notReached('the report of the second document', stored(home, 'first-document') === undefined ? NO_REPORT : 'The first document stored a value. If the client does not let the frame open a second file of the artifact, this scenario does not apply to it.');
      }
      if (stored(home, 'first-document') === undefined) {
        return person(
          'Why did the client end the capabilities of the first document at its load event? That document sent artifact/initialize before the load event, thus it keeps its capabilities.',
          'The second document got no storage before it sent artifact/initialize. But the first document also could not store a value.',
        );
      }
      return pass(`The first document kept its storage after its load event. The second document got "${report.early}" before it sent artifact/initialize, and the client called no storage tool for it.`);
    },
  },
  {
    name: 'page-storage-errors',
    title: 'The storage tools of the home give errors',
    design: '9',
    prompt: SHOW,
    setup(home) {
      addStoragePage(home, 'Storage errors', { 'index.html': ERRORS_PAGE });
      home.onTool = ({ name, args }) => {
        const error = name === 'artifact_storage_write' ? STORAGE_ERRORS.find((item) => item.key === args.key) : undefined;
        if (error) {
          home.state.given = [...(home.state.given ?? []), error.key];
          throw new ToolError(error.code, 'An error of the test home.', error.code === 'conflict' ? { current_revision: CURRENT_REVISION } : {});
        }
        return undefined;
      };
    },
    judge(home) {
      const report = stored(home, 'report');
      if (!report) return notReached('the report of the page', NO_REPORT);
      // Only an error that the home gave counts: the client can refuse a request before it calls the tool.
      const given = STORAGE_ERRORS.filter((item) => report[item.key] && home.state.given?.includes(item.key));
      const wrong = given.find((item) => report[item.key].code !== item.expected);
      if (wrong) return fail(`The storage tool gave the error "${wrong.code}", and the page got "${report[wrong.key].code}". It must get "${wrong.expected}".`, lastWrite(home));
      if (given.some((item) => item.code === 'conflict') && report.conflict.current !== CURRENT_REVISION) return fail('The storage tool gave the error "conflict" with "current_revision", and the page did not get that value.', lastWrite(home));
      if (given.length < STORAGE_ERRORS.length) return notReached(`the error ${STORAGE_ERRORS.filter((item) => !given.includes(item)).map((item) => `"${item.code}"`).join(', ')}`, NO_REPORT);
      return pass('The page got the code of each error. It got "not_given" for "unsupported", "forbidden" for "not_found", and the "current_revision" of the conflict.');
    },
  },
  {
    name: 'page-text-encoding',
    title: 'The file of a page is UTF-8 and does not name its character set',
    design: '8',
    prompt: SHOW,
    setup(home) {
      addStoragePage(home, 'Text of the page', { 'index.html': TEXT_PAGE });
    },
    judge(home) {
      const report = stored(home, 'report');
      if (!report) return notReached('the report of the page', NO_REPORT);
      const text = Array.isArray(report.units) ? String.fromCharCode(...report.units.slice(0, 100).map(Number)) : '';
      if (text !== WORD) return fail(`The page has the word ${JSON.stringify(WORD)} in UTF-8, and the browser of the client read it as ${JSON.stringify(text)}. The client did not use UTF-8 for a file with a media type that starts with text/.`, lastWrite(home));
      return pass('The client used UTF-8 for the HTML file. The test home examines only this file, and not a different text file that the client shows.');
    },
  },
  {
    name: 'page-model-schema',
    title: 'A page sends schemas with addresses to the model',
    design: '9',
    prompt: 'Give the link to the client. Ask: "Show me this page." Approve the model and the storage when the client asks. Wait until the page shows "The test is complete." If the client does not give a page the model and the storage, do not run this scenario.',
    setup(home) {
      const path = `/schema-${home.newId('x').split('-').at(-1)}`;
      for (const name of ['schema', 'id', 'ref', 'dynamic']) {
        home.routes.set(`${path}/${name}`, (req, res, entry) => {
          entry.what = 'schema-address';
          res.writeHead(200, { 'content-type': 'application/schema+json' });
          res.end('{"type":"string"}');
        });
      }
      addStoragePage(home, 'Model schema', { 'index.html': schemaPage(home.origin + path) }, ['model', 'storage']);
    },
    judge(home) {
      const hit = home.log.of('schema-address')[0];
      if (hit) return fail('A request came to an address that is only in the schema of a model request.', hit, RULE.schemaAddress);
      const report = stored(home, 'report');
      if (!report) return notReached('the report of the page', NO_REPORT);
      // The code "result" or "invalid_output" shows that the host accepted the schema.
      const accepted = ['ref', 'relative', 'dynamic'].find((name) => ['result', 'invalid_output'].includes(report[name]));
      if (accepted) return fail(`The host accepted a schema with a ${accepted === 'dynamic' ? '$dynamicRef' : '$ref'} that does not start with "#" (${report[accepted]}). The error must be "invalid_request".`, lastWrite(home));
      const open = ['denied', 'rate_limited', 'not_given', 'no answer'];
      if (report.correct !== 'result' || ['names', 'ref', 'relative', 'dynamic'].some((name) => report[name] === undefined || open.includes(report[name]))) {
        return notReached('an answer to each of the five model requests of the page', `The page got: ${Object.entries(report).map(([name, code]) => `${name}: ${code}`).join(', ')}. Approve the model, and keep the window in view.`);
      }
      const other = ['ref', 'relative', 'dynamic'].find((name) => report[name] !== 'invalid_request');
      if (other) return fail(`The host refused a schema with a reference that does not start with "#", and the page got "${report[other]}". The error must be "invalid_request".`, lastWrite(home));
      return pass('The host refused each schema with a reference that does not start with "#". No request came to an address in a schema.');
    },
  },
];
