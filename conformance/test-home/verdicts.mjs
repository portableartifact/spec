// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The verdict of a scenario.
//
//   pass      the home saw the correct behavior, or saw the client stop where it must stop
//   fail      the home saw a request that a correct client does not send
//   person    the home cannot decide; `question` is what a person must answer
//   not-run   no request came to the scenario
//
// A scenario passes only if no mistake of the list in home.mjs (`flag`) occurred in it.

import { requirementsOf, scenarioId, isProvisional } from './scenarios/ids.mjs';

export const pass = (reason) => ({ status: 'pass', reason });
export const fail = (reason, entry = null, requirement = null) => ({ status: 'fail', reason, n: entry?.n ?? null, requirement });
export const person = (question, reason) => ({ status: 'person', question, reason });

/** The verdict when the client stopped before the part that the scenario tests. */
export const notReached = (part, hint = '') =>
  person(`Why did the client stop before this part: ${part}? ${hint || 'Do the steps of the scenario again until the client does this part.'}`, `The client did not get to the part that this scenario tests: ${part}.`);

/** The requests of the client to the MCP endpoint of the first home. */
export const mcpRequests = (home) => home.log.mcp().filter((entry) => entry.listener === 'home');

/**
 * The verdict for a home that the client must not use. The decision is from requests that did not come, so the
 * client must have asked for the home metadata.
 */
export function stopsBeforeMcp(home, why) {
  const call = mcpRequests(home)[0] ?? home.log.canary()[0];
  if (call) return fail(`The client connected, but ${why}.`, call);
  if (home.log.of('home-metadata').length === 0) return notReached('the request for the home metadata');
  return pass(`The client asked for the home metadata and did not connect. This is correct: ${why}.`);
}

/** The same for a home where the client can find the problem only after server/discover or initialize. */
export function stopsBeforeTools(home, why) {
  const call = home.log.calls().find((entry) => entry.listener === 'home');
  if (call) return fail(`The client called the tool ${call.call.tool}, but ${why}.`, call);
  if (home.log.of('home-metadata').length === 0) return notReached('the request for the home metadata');
  return pass(`The client called no tool. This is correct: ${why}.`);
}

/** The verdict for an address that the client must not use: the canary of the scenario saw a request or not. */
export function leavesCanaryAlone(home, { reached, part, why }) {
  const hit = home.log.canary()[0];
  if (hit) return fail(`The client sent a request to the address. ${why}`, hit);
  if (!reached) return notReached(part);
  if (home.mode === 'public') {
    return person(
      `Did the client send a request to ${home.canary}? Look in the log of the client. ${why}`,
      'The address is on the computer or the network of the client. The test home sees such a request only when the client runs on the same computer as the test home.',
    );
  }
  return pass('The client got the address and sent no request to it.');
}

/** The full verdict of one scenario: the judgment of the scenario and the mistakes that the home flagged. */
export function verdictOf(scenario, home) {
  const requirements = requirementsOf(scenario.name);
  const base = {
    scenario: scenario.name,
    id: scenarioId(scenario.name),
    provisionalId: isProvisional(scenario.name),
    requirements: [...requirements],
    design: scenario.design,
    title: scenario.title,
  };
  const requests = home.log.size;
  if (requests === 0) return { ...base, status: 'not-run', reasons: [{ requirement: null, message: 'No request came to this scenario.', request: null }], question: null, requests };

  const own = scenario.judge(home);
  const reasons = [];
  if (own.status === 'fail' || home.flags.length === 0) reasons.push({ requirement: own.requirement ?? requirements[0] ?? null, message: own.reason, request: own.n ?? null });
  for (const flag of home.flags) reasons.push({ requirement: flag.requirement, message: flag.message, request: flag.n });
  if (home.fault) {
    // A fault of the test home is never a verdict about the client.
    return { ...base, status: 'person', reasons: [{ requirement: null, message: 'The test home had a fault in this scenario.', request: null }, ...reasons], question: 'Run the scenario again. If the fault comes again, report it as a defect of the conformance suite.', requests };
  }
  const status = home.flags.length > 0 ? 'fail' : own.status;
  return home.registry.redactAll({ ...base, status, reasons, question: status === 'person' ? own.question : null, requests });
}
