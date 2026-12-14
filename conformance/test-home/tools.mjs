// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// The tools that the test home lists, and what the specification defines for each: the arguments (section 7), the
// scope (section 3) and the read-only mark (section 7).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Tool -> the argument names that the specification defines for it. */
export const TOOL_ARGUMENTS = Object.freeze({
  artifact_describe: ['id', 'version'],
  artifact_read: ['id', 'version', 'paths', 'max_inline_bytes'],
  artifact_edit: ['id', 'base_version', 'message', 'changes', 'title', 'entry', 'capabilities', 'agent'],
  artifact_history: ['id', 'limit', 'before'],
  artifact_export: ['id', 'versions'],
  artifact_create: ['title', 'kind', 'files', 'entry', 'base', 'capabilities', 'message', 'agent'],
  artifact_import: ['bundle_url', 'bundle_upload'],
  artifact_list: ['query', 'cursor'],
  artifact_upload: ['size', 'sha256', 'id'],
  artifact_render: ['id', 'version', 'format', 'from', 'count', 'width', 'inline'],
  artifact_storage_read: ['id', 'scope', 'key', 'prefix', 'cursor', 'limit'],
  artifact_storage_write: ['id', 'scope', 'key', 'value', 'delete', 'if_revision'],
});

/** Change operation -> the field names that the specification defines for it. */
export const CHANGE_FIELDS = Object.freeze({
  write: ['op', 'path', 'content', 'encoding', 'upload'],
  replace: ['op', 'path', 'old_text', 'new_text'],
  delete: ['op', 'path'],
  move: ['op', 'path', 'to'],
  fetch: ['op', 'path', 'url', 'sha256'],
  restore: ['op', 'version'],
});

export const AGENT_FIELDS = Object.freeze(['provider', 'client', 'model']);

const READ = 'artifact.read';
const WRITE = 'artifact.write';

/** Tool -> the scope that it needs. */
export const TOOL_SCOPES = Object.freeze({
  artifact_describe: READ,
  artifact_read: READ,
  artifact_history: READ,
  artifact_export: READ,
  artifact_list: READ,
  artifact_render: READ,
  artifact_storage_read: READ,
  artifact_edit: WRITE,
  artifact_create: WRITE,
  artifact_import: WRITE,
  artifact_upload: WRITE,
  artifact_storage_write: WRITE,
});

export const SCOPES = Object.freeze([READ, WRITE]);

const TITLES = {
  artifact_describe: ['Describe an artifact', 'Gives the descriptor of an artifact.'],
  artifact_read: ['Read an artifact', 'Gives the contents of the files of an artifact.'],
  artifact_edit: ['Edit an artifact', 'Makes a new version of an artifact.'],
  artifact_history: ['History of an artifact', 'Lists the version records of an artifact.'],
  artifact_export: ['Export an artifact', 'Gives a link to a bundle of an artifact.'],
  artifact_list: ['List artifacts', 'Lists the artifacts that the user can open.'],
  artifact_upload: ['Upload a file', 'Gives a link to which the client sends the bytes of one file.'],
  artifact_storage_read: ['Read stored page data', 'For the host code of a client only. Reads data that a page stored.'],
  artifact_storage_write: ['Write stored page data', 'For the host code of a client only. Writes data that a page stores.'],
};

// The published input schema of a tool, when a copy is on this computer. The suite keeps a copy of the
// published schemas; the repository has them in docs/schemas. Without a copy, the test home declares a small
// schema of its own, and says so in what it prints.
const SCHEMA_FOLDERS = [
  join(HERE, '..', 'schemas', '0.2', 'tools'),
  join(HERE, '..', 'schemas', 'tools'),
  join(HERE, '..', '..', 'docs', 'schemas', '0.2', 'tools'),
];

const schemaCache = new Map();

/** -> { schema, published } for the input schema of a tool. */
export function inputSchemaOf(tool) {
  if (schemaCache.has(tool)) return schemaCache.get(tool);
  let found = null;
  for (const folder of SCHEMA_FOLDERS) {
    try {
      const parsed = JSON.parse(readFileSync(join(folder, `${tool}.input.json`), 'utf8'));
      if (parsed !== null && typeof parsed === 'object' && parsed.type === 'object') {
        found = { schema: parsed, published: true };
        break;
      }
    } catch {
      // No copy in this folder.
    }
  }
  if (found === null) {
    const properties = Object.fromEntries((TOOL_ARGUMENTS[tool] ?? []).map((name) => [name, {}]));
    found = { schema: { type: 'object', properties }, published: false };
  }
  schemaCache.set(tool, found);
  return found;
}

/** The MCP definition of one tool of the specification, as the test home lists it. */
export function toolDefinition(name) {
  const [title, description] = TITLES[name] ?? [name, name];
  const definition = {
    name,
    title,
    description: `${description} (Test home of the conformance suite. Not a real home.)`,
    inputSchema: inputSchemaOf(name).schema,
  };
  if (TOOL_SCOPES[name] === READ) definition.annotations = { readOnlyHint: true };
  return definition;
}

/** The tools that each scenario lists, unless the scenario changes the list. */
export const BASE_TOOLS = Object.freeze(['artifact_describe', 'artifact_read', 'artifact_edit', 'artifact_history', 'artifact_export']);
