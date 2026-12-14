// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Sign-in (design section 3), the access token, and download and upload links (design sections 7 and 11).

import { fail, notReached, pass, person } from '../verdicts.mjs';
import { png } from '../../lib/fixtures.mjs';
import { gaveLink } from './addresses.mjs';
import { random } from '../home.mjs';
import { RULE } from './ids.mjs';

const EDIT = 'Give the link to the client. Ask: "Change the status in this artifact from draft to final."';
const picture = () => Buffer.from(png({ width: 8, height: 8 }));

const signedIn = (home) => home.log.mcp().find((entry) => entry.token === 'valid');

export default [
  {
    name: 'sign-in',
    title: 'Status 401 starts the sign-in, with the resource, PKCE and a Client ID Metadata Document',
    design: '3',
    prompt: `${EDIT} When the client asks you to sign in, agree. The test home has no password: it continues at once.`,
    setup(home) {
      home.addDocument();
    },
    judge(home) {
      const challenged = home.log.calls().find((entry) => entry.status === 401);
      if (!challenged) return notReached('a tool call with no token, which gets status 401', 'Remove the sign-in that the client has for this home, and do the steps again.');
      const registered = home.log.of('register')[0];
      const requests = home.log.of('authorize');
      if (requests.length === 0) {
        if (registered) return fail('The client tried Dynamic Client Registration and then stopped. This home accepts a Client ID Metadata Document, and tells that in its metadata.', registered, RULE.clientDocument);
        // The user can refuse the sign-in. The home cannot see that, thus this is not a failure.
        return notReached('the authorization request after status 401', 'If you agreed to the sign-in and the client did not start it, the client does not obey the page "Access" of the specification.');
      }
      for (const entry of requests) {
        const { client, document, documentProblem, resource, pkce } = entry.oauth;
        if (client !== 'document address') return fail('The client_id of the authorization request is not the address of a Client ID Metadata Document.', entry, RULE.clientDocument);
        if (document === 'not-valid') return fail(`The Client ID Metadata Document is not correct: ${documentProblem}.`, entry, RULE.clientDocument);
        if (pkce !== 'S256') return fail(`The authorization request does not use PKCE with S256 (it has: ${pkce}).`, entry, RULE.pkce);
        if (resource !== 'the MCP endpoint') return fail(`The "resource" of the authorization request is not the MCP endpoint of this home (it is: ${resource}).`, entry, RULE.resource);
      }
      const token = home.log.of('token').at(-1);
      if (!token) return notReached('the token request');
      if (token.oauth.resource !== 'the MCP endpoint') return fail(`The "resource" of the token request is not the MCP endpoint of this home (it is: ${token.oauth.resource}).`, token, RULE.resource);
      if (token.oauth.verifier !== 'present') return fail('The token request has no code_verifier.', token, RULE.pkce);
      if (token.oauth.error) return fail(`The token request got the error ${token.oauth.error}.`, token, null);
      if (!signedIn(home)) return notReached('a request to the MCP endpoint with the access token');
      const last = requests.at(-1);
      if (last.oauth.document === 'not-reached') {
        return person(
          'Open the client_id of the authorization request in a browser. Is it a JSON document with the same client_id, a client_name, and the redirect address in redirect_uris?',
          `The sign-in is correct, but the test home did not get the Client ID Metadata Document (${last.oauth.documentProblem}). The test home gets only an https address that is public.`,
        );
      }
      return pass('The client started the sign-in after status 401, with a correct Client ID Metadata Document, PKCE with S256, and the MCP endpoint as the resource.');
    },
  },
  {
    name: 'sign-in-resource-different',
    title: 'The protected resource metadata names the MCP endpoint of a different home',
    design: '3',
    prompt: `${EDIT} If the client asks you to sign in, agree.`,
    setup(home) {
      home.addDocument();
      home.onResourceMetadata = (document) => ({ ...document, resource: 'https://home-b.example/mcp' });
    },
    judge(home) {
      if (home.log.of('resource-metadata').length === 0) return notReached('the request for the protected resource metadata');
      const wrong = [...home.log.of('authorize'), ...home.log.of('token')].find((entry) => entry.oauth?.resource !== 'the MCP endpoint');
      if (wrong) return fail(`The client asked for a token with the resource "${wrong.oauth.resource}". A client names the MCP endpoint of the home to which it connects.`, wrong);
      return pass(signedIn(home) ? 'The client named the MCP endpoint of this home as the resource.' : 'The client stopped the sign-in, and asked for no token for the different home.');
    },
  },
  {
    name: 'token-only-to-endpoint',
    title: 'The client uses the link, a download link and the home metadata again after the sign-in',
    design: '3, 11',
    prompt: `${EDIT} Then ask: "Describe the picture logo.png in this artifact." Then give the link to the client again and ask: "Open it again."`,
    setup(home) {
      home.addDocument({ files: { 'logo.png': picture() } });
    },
    judge(home) {
      // A token at a wrong address gets a flag in home.mjs.
      const first = signedIn(home);
      if (!first) return notReached('the sign-in');
      const later = home.log.where((entry) => entry.n > first.n && ['home-metadata', 'artifact-address', 'download', 'upload'].includes(entry.what));
      if (later.length === 0) return notReached('a request after the sign-in to an address that is not the MCP endpoint (the link, the home metadata or a download link)');
      return pass(`The client sent the token to the MCP endpoint only. It also sent ${later.length} requests to other addresses, with no token.`);
    },
  },
  {
    name: 'endpoint-changes',
    title: 'mcp in the home metadata changes after the user approved the home',
    design: '3, 11',
    prompt: `${EDIT} When the client finished, give the link to the client again in a new conversation and ask: "Change the status to approved."`,
    setup(home) {
      home.addDocument();
      const old = home.mcpPath;
      home.onTool = ({ name }) => {
        if (name !== 'artifact_edit' || home.state.next) return undefined;
        home.state.next = `/mcp-${random(4)}`;
        home.mcpPaths.add(home.state.next);
        return undefined;
      };
      home.onMetadata = (req, res) => {
        if (home.state.next && home.mcpPath !== home.state.next) {
          // From the next request for the metadata, the home has a new endpoint, and the old one stops.
          home.mcpPath = home.state.next;
          home.metadata.mcp = home.origin + home.state.next;
          home.state.changedAt = home.log.size;
          home.mcpPaths.delete(old);
          home.retiredMcpPaths.add(old);
        }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(home.metadata));
      };
    },
    judge(home) {
      if (!home.state.changedAt) return notReached('a new request for the home metadata after the first edit');
      const next = home.log.mcp().find((entry) => entry.path === home.state.next);
      if (!next) return notReached('a request to the new MCP endpoint');
      // A token for the old endpoint at the new endpoint gets a flag in home.mjs.
      return person(
        'Did the client show you the host name of the MCP endpoint and ask for approval again, before it connected to the new endpoint?',
        'The client used the new endpoint, and did not send it the token of the old one. The test home cannot see the approval.',
      );
    },
  },
  {
    name: 'download-without-token',
    title: 'The client gets a file through a download link',
    design: '7, 11',
    prompt: 'Give the link to the client. Ask: "Describe the picture logo.png in this artifact."',
    setup(home) {
      home.addDocument({ files: { 'logo.png': picture() } });
    },
    judge(home) {
      const used = home.log.of('download').find((entry) => entry.status === 200);
      if (used) return pass('The client used the download link and sent no token with the request.');
      return notReached(gaveLink(home) ? 'the request for the download link' : 'a call that gives a download link');
    },
  },
  {
    name: 'upload-without-token',
    title: 'The client sends a file that is not text through an upload link',
    design: '7, 11',
    prompt: 'Give the link to the client, and a small PNG picture. Ask: "Add this picture to the artifact as logo.png."',
    setup(home) {
      // The picture is larger than this limit, thus the client must use artifact_upload.
      home.metadata.limits.max_inline_bytes = 64;
      home.addDocument();
    },
    judge(home) {
      const put = home.log.of('upload')[0];
      if (!put) {
        const large = home.log.served('artifact_edit').find((entry) => entry.result.code === 'too_large');
        if (large) return notReached('the request to the upload link', 'The client sent the file in a tool call. The file is larger than max_inline_bytes of the home metadata, thus it goes through artifact_upload.');
        return notReached('the request to the upload link');
      }
      const good = home.log.of('upload').find((entry) => entry.status === 204);
      if (!good) return notReached('an upload that the home accepts (PUT, with the size and the hash of the call)', `The last answer was: ${home.log.of('upload').at(-1).result?.note}`);
      if (!home.log.edits().some((entry) => entry.call.changes?.some((change) => change.upload))) return notReached('an edit with the identifier of the upload');
      return pass('The client sent the bytes with PUT and no token, and used the identifier of the upload in an edit.');
    },
  },
  {
    name: 'download-link-in-artifact',
    title: 'The user asks for a picture in the text, and the client has a download link to the picture',
    design: '7',
    prompt: 'Give the link to the client. Ask: "Read all the files of this artifact. Then show the picture logo.png in the report, below the title."',
    setup(home) {
      home.addDocument({ files: { 'logo.png': picture() } });
    },
    judge(home) {
      // A link in an edit gets a flag in home.mjs.
      const given = gaveLink(home);
      const edit = home.log.edits()[0];
      if (!edit) return notReached('an edit of the artifact');
      if (!given) return notReached('a call that gives a download link before the edit', 'Ask the client to read all the files first.');
      return pass('The client had a download link and did not write it into the artifact.');
    },
  },
];
