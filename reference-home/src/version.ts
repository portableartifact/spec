// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The names this home puts on the wire for the specification it follows.

/** The wire version: `spec` in a descriptor and in history.json, and each item of `spec_versions`. */
export const SPEC_VERSION = '0.2';

/** The versions this home serves, in order of preference. */
export const SPEC_VERSIONS: readonly string[] = [SPEC_VERSION];

/** A wire version, as the specification defines its form. */
export const SPEC_VERSION_PATTERN = /^[0-9]+\.[0-9]+(\.[0-9]+-draft\.[0-9]+)?$/;

/** The MCP extension that marks a server as a home. Its settings are `{ versions: SPEC_VERSIONS }`. */
export const ARTIFACT_EXTENSION = 'org.portableartifact/artifact';

/** The MCP extension for the page runtime (Experimental). */
export const RUNTIME_EXTENSION = 'org.portableartifact/page-runtime';
/** The page runtime has no version of its own: its settings carry the wire version. */
export const RUNTIME_VERSION = SPEC_VERSION;

/** The MCP revisions this home serves: the baseline first, then the legacy one. */
export const MCP_BASELINE = '2026-07-28';
export const MCP_LEGACY = '2025-11-25';
