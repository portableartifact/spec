// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Each scenario of the test home, in the order in which the home prints them.
//
// scenario = {
//   name          stable, lower case; the key in ids.mjs
//   title         what the home does
//   design        the sections of the specification that the rule comes from
//   prompt        what the person who tests the client does
//   needsCanary   true when the scenario has an address that a correct client does not use
//   needsSecond   true when the scenario has a second home on a different origin
//   setup(home)   changes a ScenarioHome (home.mjs) before the first request
//   judge(home)   -> a verdict (verdicts.mjs). It uses only what the home saw.
// }

import access from './access.mjs';
import addresses from './addresses.mjs';
import discovery from './discovery.mjs';
import edits from './edits.mjs';
import runtime from './runtime.mjs';
import serverContent from './server-content.mjs';

export const SCENARIOS = Object.freeze([...discovery, ...access, ...serverContent, ...addresses, ...edits, ...runtime]);
