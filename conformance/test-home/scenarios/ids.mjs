// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The requirement identifiers of each scenario of the test home.
//
// The conformance page of the specification lists the client requirements as C-nn, and those of a host of the page
// runtime as R-nn. requirements.json connects each scenario to them: each other file uses the name of the scenario.
// The command "pa-conformance requirements --write" makes that file from lib/requirement-rules.json. The first
// identifier of a list is the requirement that the scenario is for; the others are requirements that it also shows.
//
// A scenario can come from a rule that has no identifier on the conformance page. Its list is then empty, and
// its identifier is made from its name: "C-<name>".

import { readFileSync } from 'node:fs';

const { $comment, $rules, ...scenarios } = JSON.parse(readFileSync(new URL('./requirements.json', import.meta.url), 'utf8'));

export const REQUIREMENTS = Object.freeze(scenarios);

/**
 * The identifier of each rule that the code of the test home names, for example RULE.pkce. The names are the fields
 * "key" in lib/requirement-rules.json. A name that is not there is a fault of the suite.
 */
export const RULE = new Proxy(Object.freeze({ ...$rules }), {
  get(rules, key) {
    if (typeof key === 'string' && !Object.hasOwn(rules, key)) throw new Error(`lib/requirement-rules.json has no rule with the key "${key}".`);
    return rules[key];
  },
});

/** The requirement identifiers of a scenario, the main one first. An empty list: no identifier exists. */
export function requirementsOf(name) {
  return REQUIREMENTS[name] ?? [];
}

/** The identifier of a scenario for a report: its main requirement, or "C-<name>" when none has an identifier. */
export function scenarioId(name) {
  return requirementsOf(name)[0] ?? `C-${name}`;
}

/** True when no requirement of the conformance page has the rule of this scenario. */
export function isProvisional(name) {
  return requirementsOf(name).length === 0;
}

/** The names of the scenarios that an identifier or a name given by a person means. The list can be empty. */
export function scenarioNamesFrom(text, names) {
  const wanted = String(text).trim();
  const list = [...names];
  if (list.includes(wanted)) return [wanted];
  return list.filter((name) => `C-${name}` === wanted || requirementsOf(name).includes(wanted.toUpperCase()));
}
