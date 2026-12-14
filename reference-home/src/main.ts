// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Starts the reference home:  npm start

import { loadConfig } from './config.ts';
import { startHome } from './http.ts';

const { config, path, isExample } = loadConfig();
const running = await startHome(config, { log: line => console.log(`${new Date().toISOString()} ${line}`) });

const say = console.log;
say('');
say(`${config.name}: a Portable Artifact 0.1 reference home`);
say('');
say('  DEVELOPMENT MODE. People are signed in with fixed bearer tokens from the');
say('  configuration file, not with OAuth 2.1 as the specification requires.');
say('  Do not put anything here that you would not show to a stranger.');
say('');
say(`  Configuration   ${path}`);
say(`  Data            ${config.data_dir}`);
say(`  MCP endpoint    ${config.public_url}/mcp   (listening on ${config.listen.host}:${running.appPort})`);
say(`  Artifact files  ${config.content_url}   (listening on ${config.listen.host}:${running.contentPort})`);
say(`  Home metadata   ${config.public_url}/.well-known/portable-artifact`);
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
  say('  See README.md, "Giving the home a public https address".');
  say('');
}
if (config.dev_auth.anonymous_read) {
  say('  Link access is on: anyone who has an artifact\'s link can view it.');
  say('');
}
if (config.dev_auth.allow_token_in_url) {
  say('  Tokens are also accepted in the address (/mcp/<token>). Addresses end up in');
  say('  logs and histories: use this only for a demonstration, with throwaway tokens.');
  say('');
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void running.close().then(() => process.exit(0));
  });
}
