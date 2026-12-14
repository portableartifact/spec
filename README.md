# Portable Artifact

**An open protocol that lets an artifact made in one AI assistant be opened and edited from any other.**

> **Status: early draft.** Version 0.1 is a proposal for discussion. Nothing implements it yet, and anything may change.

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
| [`spec/v0.1.md`](spec/v0.1.md) | The protocol. Start here. |
| [`schemas/`](schemas) | JSON Schemas for the descriptor and the history file. |
| [`examples/quarterly-report/`](examples/quarterly-report) | An unpacked bundle: a report made in one assistant and edited from two others. |
| [`tools/check-bundle.mjs`](tools/check-bundle.mjs) | Checks an unpacked bundle against the spec. No dependencies. |

Check the example:

```bash
node tools/check-bundle.mjs examples/quarterly-report
```

Open [`examples/quarterly-report/files/index.html`](examples/quarterly-report/files/index.html) in a browser to see the artifact itself.

## How it relates to other work

- **Model Context Protocol (MCP).** The protocol's operations are MCP tools, because the major assistants can already connect to an MCP server.
- **MCP Apps.** Defines how a host shows an interactive interface safely. This protocol uses the same sandbox rules, and should build on MCP Apps for anything a page needs at run time.
- **Open-source artifact hosts.** Several projects host AI-made pages with versions and sharing. This protocol is the layer between hosts: any of them could be a home.

## Where this stands

- Written: the address, the operations, access, conflicts, the bundle and the security rules.
- Not written: comments, live editing, kinds other than a web page, and a run-time interface for pages. See "Open questions" in the spec.
- Not built: a home, a client or a test suite.

The next milestone is two independent homes, and a demonstration of two assistants editing the same artifact.

## Licence

**Not yet chosen.** The intent is that anyone can implement the protocol free of charge, including in commercial products. The working plan is a specification licence with a patent commitment for the spec, Apache 2.0 for code and CC0 for examples. Until licence files are added, no licence is granted.
