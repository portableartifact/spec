#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Rebuilds the site's schema page from the JSON Schemas and copies the schemas
// into the site, so each one is served at the address its "$id" names. It also
// makes, for each tool, one input schema and one output schema that refer to
// no other file. A home declares the input schema as "inputSchema". It can also
// declare the output schema as "outputSchema".
// The files in schemas/ are the only source. Run this tool after changing
// anything in schemas/.
//
//   node tools/sync-site.mjs          rewrite the page and the copies
//   node tools/sync-site.mjs --check  exit 1 if either is out of date

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The version of the specification. Each path and each link below comes from it.
const VERSION = '0.2';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const site = 'https://portableartifact.org';
const names = ['descriptor', 'history', 'home', 'operations', 'runtime'].map(name => `${name}.schema.json`);
const source = name => readFileSync(join(repo, 'schemas', name), 'utf8');
const read = name => source(name).trimEnd();

// The site is served from docs/, so docs/schemas/<version>/x is https://portableartifact.org/schemas/<version>/x.
const served = `docs/schemas/${VERSION}`;
const pagePath = `docs/specification/${VERSION}/schema.mdx`;
const spec = `/specification/${VERSION}`;
const address = name => `${site}/schemas/${VERSION}/${name}`;

const outputs = new Map(names.map(name => [`${served}/${name}`, source(name)]));
for (const name of names) {
  const id = JSON.parse(source(name)).$id;
  if (id !== address(name)) {
    console.error(`schemas/${name}: "$id" is ${id}, but the site serves it at ${address(name)}`);
    process.exit(1);
  }
}

// --- The schemas of each tool ------------------------------------------------
// The ten tools of the operations and the two storage tools of the page runtime.

const tools = [
  ...['describe', 'read', 'edit', 'history', 'export', 'create', 'import', 'list', 'upload', 'render']
    .map(name => [`artifact_${name}`, 'operations.schema.json']),
  ['artifact_storage_read', 'runtime.schema.json'],
  ['artifact_storage_write', 'runtime.schema.json'],
];
const toolFile = (tool, part) => `tools/${tool}.${part}.json`;
const parsed = new Map(names.map(name => [name, JSON.parse(source(name))]));

// Some model interfaces reject a tool whose input schema has one of these
// keywords at its root, so a published input schema does not have them. The
// schema files keep the full rules, and the pages of the specification give them
// in words. "dependentSchemas" and "dependentRequired" are conditions too.
const ROOT_CONDITIONS = ['anyOf', 'oneOf', 'allOf', 'if', 'then', 'else', 'not', 'dependentSchemas', 'dependentRequired'];

// In a published input schema these fields are strings with no pattern: a value
// with an incorrect format gets the same result as a value that the home does
// not have, so a schema check must not stop the call before the home sees it.
const PLAIN_STRINGS = new Set(['id', 'version', 'base_version', 'before']);

// Makes one schema that stands alone from the definition "def" of "file".
// Each definition that it uses, from any schema file, becomes a local
// definition below "$defs", and each "$ref" becomes a local reference.
// "isInput" applies the two rules above.
function standalone(file, def, id, title, isInput) {
  const localNames = new Map();   // "file#def" -> local name
  const used = new Set();
  const queue = [];
  const defs = {};
  const localName = (targetFile, targetDef) => {
    const key = `${targetFile}#${targetDef ?? ''}`;
    if (!localNames.has(key)) {
      const stem = targetFile.replace('.schema.json', '');
      let name = targetDef ?? stem;
      if (used.has(name)) name = `${stem}_${name}`;
      if (used.has(name)) throw new Error(`Two definitions have the name ${name}`);
      used.add(name);
      localNames.set(key, name);
      queue.push([targetFile, targetDef, name]);
    }
    return localNames.get(key);
  };
  const resolve = (ref, from) => {
    const [target, pointer = ''] = ref.split('#');
    const targetFile = target || from;
    const match = pointer.match(/^\/\$defs\/([A-Za-z0-9_]+)$/);
    if (!parsed.has(targetFile) || (pointer && !match)) throw new Error(`Cannot resolve ${ref} in ${from}`);
    return [targetFile, match ? match[1] : null];
  };
  // A string with no rule on its form. It keeps the description, its own or that of the definition.
  const plainString = (node, from) => {
    const description = node.description ?? (node.$ref && body(...resolve(node.$ref, from)).description);
    return description ? { description, type: 'string' } : { type: 'string' };
  };
  const rewrite = (node, from) => {
    if (Array.isArray(node)) return node.map(item => rewrite(item, from));
    if (node === null || typeof node !== 'object') return node;
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') {
        out.$ref = `#/$defs/${localName(...resolve(value, from))}`;
      } else if (key === 'properties' && isInput) {
        out.properties = Object.fromEntries(Object.entries(value).map(([name, schema]) =>
          [name, PLAIN_STRINGS.has(name) ? plainString(schema, from) : rewrite(schema, from)]));
      } else {
        out[key] = rewrite(value, from);
      }
    }
    return out;
  };
  const body = (targetFile, targetDef) => {
    const schema = parsed.get(targetFile);
    if (targetDef === null) {
      // A reference to a full schema file: its body, without the parts that only a file has.
      const { $id, $schema, $comment, $defs, ...rest } = schema;
      return rest;
    }
    if (!schema.$defs || !schema.$defs[targetDef]) throw new Error(`${targetFile} has no definition ${targetDef}`);
    return schema.$defs[targetDef];
  };

  let top = body(file, def);
  if (isInput) top = Object.fromEntries(Object.entries(top).filter(([key]) => !ROOT_CONDITIONS.includes(key)));
  if (top.type !== 'object') throw new Error(`The root of ${def} in ${file} must have "type": "object"`);
  const root = rewrite(top, file);
  while (queue.length) {
    const [targetFile, targetDef, name] = queue.shift();
    defs[name] = rewrite(body(targetFile, targetDef), targetFile);
  }
  const sorted = Object.fromEntries(Object.keys(defs).sort().map(name => [name, defs[name]]));
  const { $comment } = parsed.get(file);
  return JSON.stringify({ $comment, $schema: parsed.get(file).$schema, $id: id, title, ...root, ...(Object.keys(sorted).length && { $defs: sorted }) }, null, 2) + '\n';
}

for (const [tool, file] of tools) {
  for (const part of ['input', 'output']) {
    const path = toolFile(tool, part);
    outputs.set(`${served}/${path}`, standalone(file, `${tool}_${part}`, address(path), `${tool} ${part}, Portable Artifact version ${VERSION}`, part === 'input'));
  }
}

const toolRow = ([tool]) => `| \`${tool}\` | [${tool}.input.json](${address(toolFile(tool, 'input'))}) | [${tool}.output.json](${address(toolFile(tool, 'output'))}) |`;

const block = name => `\`\`\`json ${name}\n${read(name)}\n\`\`\``;

// The text of this page follows the writing rules in docs/community/writing.mdx.
const page = `---
title: "Schema"
description: "The JSON Schemas for the descriptor, the history file, the home metadata, the tools and the page runtime."
---

{/* Generated by tools/sync-site.mjs from the files in schemas/. Do not edit by hand. */}

These schemas give the rules of version ${VERSION} for a program to read. They use JSON Schema, draft 2020-12.

A document CAN have fields that the schemas do not name. A home and a client MUST ignore fields that they do not know.

A schema cannot give all the rules. For example, it cannot give the limits of a home or the sequence of the checks.

This site serves each schema at the address that its \`$id\` gives:

${names.map(name => `- [${name}](${address(name)})`).join('\n')}

When a schema file refers to a different schema file, the \`$ref\` starts with the file name. A program resolves the \`$ref\` against the \`$id\` of the schema file.

## Descriptor

The descriptor describes one version of an artifact. A home gives it, and a bundle holds it as \`manifest.json\`. Refer to [The descriptor](${spec}/artifact#the-descriptor).

${block('descriptor.schema.json')}

## History

The file \`history.json\` of a bundle holds each version record. The record of the first version is first. Refer to [Versions](${spec}/artifact#versions).

${block('history.schema.json')}

## Home metadata

A home serves this document at \`/.well-known/portable-artifact\`. Refer to [Home metadata](${spec}/addressing#home-metadata).

${block('home.schema.json')}

## Operations

This file gives the input and the result of each tool, and the error body. Each one is a schema below \`$defs\`. Its name starts with the name of the tool, for example \`artifact_edit_input\`. Refer to [Operations](${spec}/operations).

The schema \`<tool>_output\` accepts the result of the tool and the error body. A client CAN use the schemas in this file when it defines its tools.

The input schemas in this file have all the rules that a schema can give. Some rules apply to two or more fields together. For example, \`artifact_import\` has exactly one of \`bundle_url\` and \`bundle_upload\`.

Some values are only strings here, because a different error applies to them. These values are an item of \`paths\`, a path in a change and the \`format\` of a render. The address of a \`fetch\` or of a bundle is also one of them. The home examines these values and sends the correct error.

${block('operations.schema.json')}

## Page runtime

This file gives the messages of the page runtime extension. It has the \`params\` and the \`result\` of each method, and the error data. It also has the input and the result of the two home tools. Refer to [Page runtime](${spec}/runtime).

${block('runtime.schema.json')}

## Tool schemas

This site also serves one input schema and one output schema for each tool. This project makes them from \`operations.schema.json\` and \`runtime.schema.json\`. Each of these files is complete: it has no reference to a different file.

- A home MUST declare the input schema in this table as the \`inputSchema\` of the tool.
- A home CAN declare an \`outputSchema\` for a tool. If it does, that schema MUST be the output schema in this table.
- Each result MUST agree with the output schema in this table. This rule also applies when the home does not declare an \`outputSchema\`.

The output schema accepts the result of the tool and the [error](${spec}/operations#errors) body. A result of a call without an error has no field \`error\`.

An input schema in this table has a smaller number of rules than the schema in \`operations.schema.json\` or \`runtime.schema.json\`:

- Its root has no \`anyOf\`, \`oneOf\`, \`allOf\`, \`if\` or \`not\`, because some model interfaces reject a tool with one of these.
- Its root has no \`dependentSchemas\` and no \`dependentRequired\`.
- The fields \`id\`, \`version\`, \`base_version\` and \`before\` are strings with no pattern.

If a call does not agree with the input schema in this table, the error is \`invalid_request\`. For example, this is the error for an unknown \`op\`. See [The sequence of the checks](${spec}/operations#the-sequence-of-the-checks).

A call can agree with the input schema and not obey a rule of the specification. [Results](${spec}/operations#results) gives the error for such a call.

| Tool | Input schema | Output schema |
|---|---|---|
${tools.map(toolRow).join('\n')}

## How to check a bundle

The [bundle checker](/docs/tools/bundle-checker) applies the descriptor schema and the history schema. It also applies rules that a schema cannot give, for example the hash of each file and the sequence of the versions.
`;

outputs.set(pagePath, page);

if (process.argv.includes('--check')) {
  const stale = [...outputs].filter(([path, text]) => {
    const file = join(repo, path);
    return !existsSync(file) || readFileSync(file, 'utf8') !== text;
  });
  if (stale.length) {
    for (const [path] of stale) console.error(`${path} is out of date.`);
    console.error('Run: node tools/sync-site.mjs');
    process.exit(1);
  }
  console.log('The schema page and the served schemas are up to date.');
} else {
  for (const [path, text] of outputs) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    console.log(`Wrote ${path}`);
  }
}
