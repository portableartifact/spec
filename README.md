# Portable Artifact

**An open protocol that lets an artifact made in one AI assistant be opened and edited from any other.**

> **Status: early draft.** Version 0.1 is a proposal for discussion. A [reference home](reference-home) implements it for development. No assistant or public service does yet, and anything may change.

## The problem

AI assistants now make finished work: reports, dashboards, proposals, small tools. Each piece lives inside the assistant that made it. If a colleague uses a different assistant, they can look at your work but cannot ask their own assistant to change it. So teams fall back to documents.

## The idea

It works like email. Your provider hosts your artifact. Anyone you invite can open and edit it from the assistant they already use.

```
   Asha, in assistant A                      Ben, in assistant B
          │ creates                                 │ "update the numbers"
          ▼                                         ▼
   ┌─────────────┐   read, edit, history    ┌─────────────┐
   │  Home (A)   │◀─────────────────────────│ Client (B)  │
   │ hosts it,   │   over MCP, as Ben,      │ does the    │
   │ keeps every │   with Ben's permission  │ AI work     │
   │ version     │                          │             │
   └─────────────┘                          └─────────────┘
```

- **One home, one copy.** The provider where an artifact was created hosts it. Other assistants edit it there.
- **Every change is a version**, with a named person and a named assistant.
- **No silent overwrites.** Each edit names the version it started from.
- **Free to leave.** An artifact exports to a zip, with its history, and imports at another home.
- **Context travels with the work.** A `CONTEXT.md` file tells the next assistant what the artifact is for and what to leave alone.

## What is here

| Path | What it is |
|---|---|
| [`docs/`](docs) | The website: documentation, the specification and community pages. |
| [`docs/specification/0.1/`](docs/specification/0.1) | The protocol. Start with [`index.mdx`](docs/specification/0.1/index.mdx). |
| [`schemas/`](schemas) | JSON Schemas for the descriptor and the history file. |
| [`examples/quarterly-report/`](examples/quarterly-report) | An unpacked bundle: a report made in one assistant and edited from two others. |
| [`tools/check-bundle.mjs`](tools/check-bundle.mjs) | Checks an unpacked bundle against the spec. No dependencies. |
| [`reference-home/`](reference-home) | A small reference home: an MCP server that implements version 0.1. For development and demonstration only. |

Check the example:

```bash
node tools/check-bundle.mjs examples/quarterly-report
```

Open [`examples/quarterly-report/files/index.html`](examples/quarterly-report/files/index.html) in a browser to see the artifact itself.

## The website

The site in `docs/` is built with [Mintlify](https://mintlify.com), the same tool the Model Context Protocol site uses. Preview it on your own computer:

```bash
cd docs && npx mint dev
```

After changing a file in `schemas/`, rebuild the schema page:

```bash
node tools/sync-site.mjs
```

## How it relates to other work

- **Model Context Protocol (MCP).** The protocol's operations are MCP tools, because the major assistants can already connect to an MCP server.
- **MCP Apps.** Defines how a host shows an interactive interface safely. This protocol uses the same sandbox rules, and should build on MCP Apps for anything a page needs at run time.
- **Open-source artifact hosts.** Several projects host AI-made pages with versions and sharing. This protocol is the layer between hosts: any of them could be a home.

## Where this stands

- Written: the address, the operations, access, conflicts, the bundle and the security rules.
- Not written: comments, live editing, kinds other than a web page, and a run-time interface for pages. See "Open questions" in the spec.
- Built: a [reference home](reference-home) for development and demonstration. It signs people in with test tokens, not OAuth 2.1.
- Not built: a client, a public home or a test suite.

The next milestone is two independent homes, and a demonstration of two assistants editing the same artifact.

## Licence

Portable Artifact is free to use. Anyone may implement the protocol, including in commercial products, without paying or asking.

| Part | Licence |
|---|---|
| The specification | Community Specification License 1.0, which includes a patent commitment from contributors |
| Code and schemas | Apache License 2.0 |
| Examples | CC0 1.0 (public domain) |

Artifacts that people make in this format are theirs. See [`LICENSE.md`](LICENSE.md) for the details, and [`Scope.md`](Scope.md) for what the patent commitment covers.

Outside contributions are not being accepted yet. See [`Notices.md`](Notices.md).
