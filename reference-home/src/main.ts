// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Starts the reference home:  npm start

import { isLoopback, loadConfig } from './config.ts';
import { startHome } from './http.ts';
import { SPEC_VERSION } from './version.ts';

const { config, path, isExample } = loadConfig();
const running = await startHome(config, { log: line => console.log(`${new Date().toISOString()} ${line}`) });

const say = console.log;
say('');
say(`${config.name}: a reference home for Portable Artifact ${SPEC_VERSION}, a proposal`);
say('');
if (config.oauth.enabled) {
  say('  DEVELOPMENT MODE. An assistant signs a person in with OAuth 2.1, but the');
  say(
    config.oauth.sign_in === 'pick'
      ? '  sign-in page only asks which user they are, with no proof.'
      : '  sign-in page asks for the user\'s token from the configuration file.',
  );
} else {
  say('  DEVELOPMENT MODE. People are signed in with fixed bearer tokens from the');
  say('  configuration file, not with OAuth 2.1 as the specification requires.');
}
say('  Do not put anything here that you would not show to a stranger.');
say('');
say(`  Configuration   ${path}`);
say(`  Data            ${config.data_dir}`);
say(`  MCP endpoint    ${config.public_url}/mcp   (listening on ${config.listen.host}:${running.appPort})`);
say(`  Artifact files  ${config.content_url}   (listening on ${config.listen.host}:${running.contentPort})`);
say(`  Kinds           ${Object.keys(config.kinds).join(', ')}`);
say(`  Home metadata   ${config.public_url}/.well-known/portable-artifact`);
if (config.oauth.enabled) {
  say(`  OAuth sign-in   on. Give an assistant the MCP endpoint and nothing else.`);
  say(`                  Access tokens last ${config.oauth.access_token_seconds} s, a sign-in ${config.oauth.refresh_token_days} days. A restart signs everyone out.`);
}
if (config.dev_auth.bearer_tokens) say('  Fixed tokens    accepted as "Authorization: Bearer <token>".');
say('');
say('  Users (their tokens are in the configuration file and are not printed):');
for (const entry of config.dev_auth.tokens) say(`    ${entry.name.padEnd(16)} ${entry.role.padEnd(7)} "user": "${entry.user}"`);
say('');
if (isExample) {
  say('  Using config.example.json. Its tokens are published in the repository, so');
  say('  anyone who can reach this server can use them. Keep it on this computer.');
  say('');
}
if (config.public_url.startsWith('http:')) {
  say('  "public_url" is plain http on this computer, which the specification allows');
  say('  for development only. Nothing outside this computer can open these links.');
  say('  See README.md, "Give the home a public address".');
  say('');
}
if (config.dev_auth.anonymous_read) {
  say('  Link access is on: anyone who has an artifact\'s link can view it.');
  say('');
}

if (!isLoopback(config.public_url) && config.trusted_proxy_header === null) {
  say('  WARNING: "trusted_proxy_header" is not set. If a proxy or a tunnel is in front of');
  say('  this home, all visitors have one address and share one rate limit, so one of');
  say('  them can lock the others out. Name the header in which the proxy gives the');
  say('  address of the visitor, such as "X-Forwarded-For".');
  say('');
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void running.close().then(() => process.exit(0));
  });
}
