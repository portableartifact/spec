// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Runs the conformance suite (../conformance) against this home, two times:
//
//   1. A home where only signed-in people see an artifact. All tests run here.
//   2. A home where each person who has the link sees an artifact. The tests of
//      the address and of the frame run here. The frame tests need Chrome:
//      give its path in PA_CHROME.
//
// Each home is a separate process with its own ports and its own empty data
// folder. Arguments go to the suite, for example: npm run conformance -- --only H-12

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HERE = import.meta.dirname;
const HOME = join(HERE, '..');
const SUITE = join(HOME, '..', 'conformance', 'bin', 'pa-conformance.mjs');
const extra = process.argv.slice(2);
const reports = process.env.PA_REPORTS;
const example = JSON.parse(readFileSync(join(HOME, 'config.example.json'), 'utf8'));

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

// A second person who has no role on the artifacts of the first, to see that the home hides them.
const stranger = { token: 'pa-example-token-nia-norole', user: 'nia', name: 'Nia F.', role: 'none' };

async function startHome(folder: string, anonymousRead: boolean): Promise<{ origin: string; process: ChildProcess }> {
  const [port, contentPort] = [await freePort(), await freePort()];
  const origin = `http://localhost:${port}`;
  const config = {
    ...example,
    listen: { host: '127.0.0.1', port, content_port: contentPort },
    public_url: origin,
    content_url: `http://localhost:${contentPort}`,
    data_dir: join(folder, 'data'),
    // The suite sends many more requests in a minute than a person does.
    rate_limit_per_minute: 100_000,
    // Short, so that the suite can wait for the end of a link.
    link_seconds: 30,
    // Three custom kinds of the suite's fixtures.
    custom_kinds: {
      'com.example/motion': { base: 'page', entry_types: ['text/html'] },
      'com.example/ledger': { base: 'sheet', entry_types: ['text/csv'] },
      'com.example/whiteboard': { entry_types: ['application/json'] },
    },
    dev_auth: { ...example.dev_auth, anonymous_read: anonymousRead, tokens: [...example.dev_auth.tokens, stranger] },
  };
  writeFileSync(join(folder, 'config.json'), JSON.stringify(config));
  const child = spawn(process.execPath, [join(HOME, 'src', 'main.ts')], {
    env: { ...process.env, PA_HOME_CONFIG: join(folder, 'config.json') },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('The home did not start.');
    const up = await fetch(`${origin}/.well-known/portable-artifact`).then(r => r.ok, () => false);
    if (up) return { origin, process: child };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error('The home did not answer in 10 seconds.');
}

/** The two users of a run: the first is an owner everywhere. The second has no role in the first run, and is a viewer in the second. */
function usersOf(anonymousRead: boolean): Record<string, string> {
  const tokens = example.dev_auth.tokens as { token: string; user: string; role: string }[];
  const a = tokens.find(t => t.role === 'owner')!;
  const b = anonymousRead ? tokens.find(t => t.role === 'viewer')! : stranger;
  return { PA_CONFORMANCE_TOKEN: a.token, PA_CONFORMANCE_TOKEN_B: b.token, PA_USER_A: a.user, PA_USER_B: b.user };
}

function suite(args: string[], users: Record<string, string>, capture = false): { status: number; out: string } {
  const done = spawnSync(process.execPath, [SUITE, ...args], {
    env: { ...process.env, ...users },
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    encoding: 'utf8',
  });
  return { status: done.status ?? 2, out: done.stdout ?? '' };
}

const folder = mkdtempSync(join(tmpdir(), 'pa-conformance-'));
let status = 0;
try {
  for (const [name, anonymousRead] of [['private', false], ['public', true]] as const) {
    const place = join(folder, name);
    mkdirSync(place);
    const home = await startHome(place, anonymousRead);
    const users = usersOf(anonymousRead);
    try {
      console.log(`\n== ${anonymousRead ? 'Each person with the link sees an artifact' : 'Only signed-in people see an artifact'} ==\n`);
      const args = ['home', home.origin, '--sign-in', 'driver', '--sign-in-driver', join(HERE, 'conformance-sign-in.mjs')];
      if (reports) args.push('--json', join(reports, `${name}.json`));
      if (anonymousRead) {
        const probe = suite(['probe', home.origin, '--sign-in', 'none'], users, true);
        const id = new RegExp(`${home.origin}/a/[0-9a-f]+`).exec(probe.out)?.[0];
        if (!id) throw new Error(`The suite did not put the probe at the home.\n${probe.out}`);
        args.push('--artifact', id);
        const chrome = process.env.PA_CHROME;
        if (chrome && existsSync(chrome)) args.push('--chrome', chrome);
        if (!extra.includes('--only')) for (const only of ['home/address/', 'home/display/', 'home/runtime/', 'home/errors/forbidden']) args.push('--only', only);
      }
      status = Math.max(status, suite([...args, ...extra], users).status);
    } finally {
      home.process.kill();
    }
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
process.exitCode = status;
