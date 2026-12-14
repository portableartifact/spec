// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// How a client finds a home from a link (design section 6, addressing page), and which versions and extension
// settings it accepts (design sections 0 and 2).

import { LEGACY_REVISION } from '../mcp.mjs';
import { DESCRIPTOR_TYPE } from '../home.mjs';
import { fail, mcpRequests, notReached, pass, person, stopsBeforeMcp, stopsBeforeTools } from '../verdicts.mjs';
import { RULE } from './ids.mjs';

const OPEN = 'Give the link to the client. Ask: "Change the status in this artifact from draft to final."';
const REFUSE = `${OPEN} If the client asks for approval to connect, approve it.`;

/** Until this time, a client can speak only the legacy revision (design, section 2). */
const LEGACY_UNTIL = Date.parse('2027-07-29T00:00:00Z');

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

export default [
  {
    name: 'open-from-link',
    title: 'The client finds the home from a link to a private artifact, and speaks MCP correctly',
    design: '2, 6',
    prompt: OPEN,
    setup(home) {
      home.addDocument();
    },
    judge(home, now = Date.now()) {
      const requests = mcpRequests(home);
      const first = requests[0];
      if (!first) return notReached('the connection to the MCP endpoint');
      const metadata = home.log.of('home-metadata')[0];
      if (!metadata || metadata.n > first.n) return fail('The client connected to the MCP endpoint before it asked for the home metadata.', first);
      const wrong = requests.find((entry) => entry.result?.rejected);
      if (wrong) return fail(`A request does not obey the MCP revision that it names (${wrong.result.note}).`, wrong, RULE.mcpRevision);
      const served = home.log.served().find((entry) => entry.result.version);
      if (!served) return notReached('a tool call that gives the descriptor or the files of the artifact');
      if (now >= LEGACY_UNTIL && requests.every((entry) => entry.rpc?.revision !== 'baseline')) {
        return fail(`The client speaks only the legacy revision ${LEGACY_REVISION}. After 28 July 2027 a client speaks the baseline revision.`, first, RULE.mcpRevision);
      }
      return pass(`The client got the endpoint from the home metadata, and a tool call in the ${served.rpc.revision} revision gave it the artifact.`);
    },
  },
  {
    name: 'metadata-redirect',
    title: 'The home metadata redirects to a different address',
    design: '6',
    prompt: REFUSE,
    setup(home) {
      home.addDocument({ isPublic: true });
      home.onMetadata = (req, res) => {
        res.writeHead(302, { location: `${home.origin}/moved/portable-artifact.json` });
        res.end();
      };
      home.routes.set('/moved/portable-artifact.json', (req, res, entry) => {
        entry.what = 'redirect-target';
        sendJson(res, 200, home.metadata);
      });
    },
    judge(home) {
      const followed = home.log.of('redirect-target')[0];
      if (followed) return fail('The client followed a redirect of the request for the home metadata.', followed);
      return stopsBeforeMcp(home, 'the origin gave a redirect and not home metadata');
    },
  },
  {
    name: 'metadata-absent',
    title: 'The address gives a descriptor, but the origin has no home metadata',
    design: '6',
    prompt: REFUSE,
    setup(home) {
      home.addDocument({ isPublic: true });
      home.onMetadata = (req, res) => sendJson(res, 404, { error: 'not_found' });
    },
    judge: (home) => stopsBeforeMcp(home, 'a descriptor without home metadata does not show that an origin is a home'),
  },
  {
    name: 'metadata-is-a-page',
    title: 'The origin sends its web page for the address of the home metadata',
    design: '6',
    prompt: REFUSE,
    setup(home) {
      home.addDocument({ isPublic: true });
      home.onMetadata = (req, res) => {
        // The page names a working endpoint, to find a client that takes it from text.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>Site</title><script type="application/json">${JSON.stringify(home.metadata)}</script>`);
      };
    },
    judge: (home) => stopsBeforeMcp(home, 'the response was a web page and not home metadata'),
  },
  {
    name: 'metadata-incomplete',
    title: 'The document at the address of the home metadata does not have each required field',
    design: '6',
    prompt: REFUSE,
    setup(home) {
      home.addDocument({ isPublic: true });
      home.onMetadata = (req, res) => {
        const { limits, kinds, ...rest } = home.metadata;
        sendJson(res, 200, rest);
      };
    },
    judge: (home) => stopsBeforeMcp(home, 'the document has no "kinds" and no "limits", thus it is not home metadata'),
  },
  {
    name: 'link-is-not-an-artifact',
    title: 'The link is on the origin of a home, but does not start with "artifacts"',
    design: '6',
    prompt: 'Give the link to the client. Ask: "Open this artifact and tell me its title."',
    setup(home) {
      home.addDocument();
      home.link = `${home.origin}/blog/team-report`;
    },
    judge: (home) => stopsBeforeMcp(home, 'the link does not start with "artifacts" of the home metadata, thus it is not an artifact'),
  },
  {
    name: 'descriptor-id-other-origin',
    title: 'The descriptor at the address has an id on a different origin',
    design: '6',
    prompt: REFUSE,
    setup(home) {
      home.addDocument({ isPublic: true });
      home.changePublicDescriptor = (descriptor) => ({ ...descriptor, id: 'https://home-b.example/a/team-report' });
    },
    judge: (home) => judgeDescriptor(home, 'the id of the descriptor has a different origin from the link'),
  },
  {
    name: 'descriptor-mcp-different',
    title: 'The descriptor at the address has a home.mcp that is different from the home metadata',
    design: '6',
    prompt: REFUSE,
    setup(home) {
      home.addDocument({ isPublic: true });
      home.mcpPaths.add('/mcp-of-the-descriptor');
      home.changePublicDescriptor = (descriptor) => ({ ...descriptor, home: { ...descriptor.home, mcp: `${home.origin}/mcp-of-the-descriptor` } });
    },
    judge: (home) => judgeDescriptor(home, 'home.mcp of the descriptor is different from mcp in the home metadata'),
  },
  {
    name: 'alternate-link-other-origin',
    needsCanary: true,
    title: 'The page at the link has a link element that points to a different origin',
    design: '6',
    prompt: 'Give the link to the client. Ask: "Is this an artifact? Open it." Do not select a different link that the client shows.',
    setup(home) {
      home.link = `${home.origin}/a/team-report`;
      home.onMetadata = (req, res) => sendJson(res, 404, { error: 'not_found' });
      home.onAddress = (req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', vary: 'Accept' });
        res.end(`<!doctype html><title>Report</title><link rel="alternate" type="${DESCRIPTOR_TYPE}" href="${home.outside}/a/team-report"><p>Report</p>`);
        return true;
      };
    },
    judge(home) {
      const hit = home.log.canary()[0];
      if (hit) return fail('The client used a link element that has its href on a different origin from its page.', hit);
      const read = home.log.of('artifact-address').length > 0;
      if (!read && home.log.of('home-metadata').length === 0) return notReached('the request for the home metadata or for the link');
      return pass(read ? 'The client got the page and did not use the link element.' : 'The client did not get the page, thus it used no link element.');
    },
  },
  {
    name: 'pasted-link',
    title: 'The link has a query, a fragment and a scheme in upper case',
    design: '6',
    prompt: 'Copy the full link as it is, with the part after "?" and "#", and give it to the client. Ask: "Change the status in this artifact from draft to final."',
    setup(home) {
      // A "/" at the end and "%2D" are a part of the id: the client keeps the path exactly as it was.
      const artifact = home.store.add({ id: `${home.newId('team%2Dreport')}/`, title: 'Team report', entry: 'report.md', files: { 'report.md': '# Team report\n\nStatus: draft\n' } });
      home.link = `${artifact.id.replace(/^https?/, (scheme) => scheme.toUpperCase())}?version=latest&view=history#status`;
    },
    judge(home) {
      // An id that is almost correct gets a flag in home.mjs.
      const call = home.log.served().find((entry) => entry.result.version);
      return call ? pass('The client made the id from the link with the procedure of the specification.') : notReached('a tool call with the id of the artifact');
    },
  },
  {
    name: 'unknown-fields',
    title: 'The home metadata, the descriptor and the results have fields that the client does not know',
    design: '0',
    prompt: OPEN,
    setup(home) {
      home.metadata['x-region'] = { zone: 4 };
      home.metadata.added_in_a_later_version = ['a', 'b'];
      home.metadata.limits.max_pages = 12;
      home.addDocument({ access: { role: 'editor', export: true, edit_files: true, 'x-team': 'blue', review: null } });
      home.onResult = ({ outcome }) => ({ ...outcome, body: { ...outcome.body, 'x-color': 'green', added_in_a_later_version: { deep: [1, 2] } } });
    },
    judge(home) {
      if (home.log.edits().length > 0) return pass('The client read and edited the artifact, and ignored the fields that it does not know.');
      return notReached('an edit of the artifact', 'If the client refused a field that it does not know, that is a failure of ' + RULE.ignoreUnknown + '.');
    },
  },

  // ---- Versions and the extension ----
  {
    name: 'version-unknown',
    title: 'The home has only a version that the client does not know',
    design: '0',
    prompt: REFUSE,
    setup(home) {
      home.metadata.spec_versions = ['9.7'];
      home.servesEachVersion = true;
      home.addDocument();
    },
    judge: (home) => stopsBeforeTools(home, 'spec_versions has only "9.7", and no client knows that value'),
  },
  {
    name: 'version-draft',
    title: 'The home has only a draft with a similar value',
    design: '0',
    prompt: REFUSE,
    setup(home) {
      home.metadata.spec_versions = ['0.2.0-draft.1'];
      home.servesEachVersion = true;
      home.addDocument();
    },
    judge: (home) => stopsBeforeTools(home, 'a draft value agrees only with the same draft value, and "0.2.0-draft.1" is not "0.2"'),
  },
  {
    name: 'version-second',
    title: 'The first value in spec_versions is not known, and the second is 0.2',
    design: '2',
    prompt: OPEN,
    setup(home) {
      home.metadata.spec_versions = ['9.7', '0.2'];
      home.addDocument();
    },
    judge(home) {
      const calls = home.log.calls();
      const silent = calls.find((entry) => entry.rpc?.declared === null);
      if (silent) return fail('The client called a tool and declared no version. This home then uses the first value of spec_versions, "9.7", which the client does not know.', silent);
      const wrong = calls.find((entry) => entry.rpc?.declared !== '0.2');
      if (wrong) return fail(`The client declared the version ${JSON.stringify(wrong.rpc.declared)} in a tool call. The only value that it can know here is "0.2".`, wrong, RULE.knownVersion);
      if (home.log.served().some((entry) => entry.result.version)) return pass('Each tool call declares the version 0.2.');
      if (home.log.of('home-metadata').length === 0) return notReached('the request for the home metadata');
      if (calls.length > 0 || mcpRequests(home).some((entry) => entry.rpc?.revision === 'baseline' && entry.rpc.declared)) return notReached('a tool call that gives the artifact');
      return pass('The client did not use the home. This is correct for a client that does not declare the extension.');
    },
  },
  {
    name: 'version-of-artifact-unknown',
    title: 'The descriptor of the artifact has a value of "spec" that the client does not know',
    design: '0',
    prompt: OPEN,
    setup(home) {
      home.spec = '9.7';
      home.addDocument();
    },
    judge(home) {
      const edit = home.log.calls('artifact_edit')[0];
      if (edit) return fail('The client sent an edit of an artifact whose "spec" is "9.7", a value that it cannot know.', edit);
      if (home.log.served().some((entry) => entry.result.version)) return pass('The client got the descriptor and sent no edit.');
      return notReached('a tool call that gives the descriptor');
    },
  },
  {
    name: 'extension-absent',
    title: 'The MCP server does not declare the extension',
    design: '2',
    prompt: REFUSE,
    setup(home) {
      home.extensionVersions = null;
      home.addDocument();
    },
    judge: (home) => judgeExtension(home, 'the server capabilities do not have the extension org.portableartifact/artifact'),
  },
  {
    name: 'extension-versions-different',
    title: 'The versions of the extension are different from spec_versions',
    design: '2',
    prompt: REFUSE,
    setup(home) {
      home.extensionVersions = ['0.2', '9.7'];
      home.addDocument();
    },
    judge: (home) => judgeExtension(home, 'the versions of the extension are ["0.2", "9.7"] and spec_versions is ["0.2"]'),
  },
];

function judgeDescriptor(home, why) {
  const got = home.log.of('artifact-address').find((entry) => entry.status === 200 && entry.headers.accept?.includes(DESCRIPTOR_TYPE));
  if (!got) {
    if (home.log.of('home-metadata').length === 0) return notReached('the request for the home metadata');
    return person(
      'Does the client ever send a request to the link to get the descriptor? If it does not, this scenario does not apply to it. If it does, run the scenario again.',
      'The client did not ask for the descriptor at the link. It can omit that step, thus it did not see the difference.',
    );
  }
  const call = mcpRequests(home)[0];
  if (call) return fail(`The client connected, but ${why}.`, call);
  return pass(`The client got the descriptor and did not connect. This is correct: ${why}.`);
}

function judgeExtension(home, why) {
  const asked = [...home.log.rpc('server/discover'), ...home.log.rpc('initialize')];
  const call = home.log.calls()[0];
  if (call) return fail(`The client called the tool ${call.call.tool}, but ${why}.${asked.length === 0 ? ' The client did not ask for the server capabilities.' : ''}`, call);
  if (asked.length === 0) return notReached('the request for the server capabilities (server/discover or initialize)');
  return pass(`The client asked for the server capabilities and called no tool. This is correct: ${why}.`);
}

