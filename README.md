# Portable Artifact

**An open protocol that lets an AI assistant open and edit the work that a different assistant made.**

> **Status: version 0.2 is a proposal.** The text is released. The project looks for implementers. A [reference home](https://github.com/portableartifact/reference-home) implements most of the protocol, for developers. No assistant and no public service implements it at this time.

Site: [portableartifact.org](https://portableartifact.org)

![Terminal recording of npm install and npm run demo in the reference home. The demo shows one edit rejected with a conflict, because it started from an old version.](https://raw.githubusercontent.com/portableartifact/reference-home/main/docs/demo.gif)

*The recording shows `npm install` and `npm run demo` in the reference home. The output is not edited. The playback is paced so that you can read it.*

## Try it in 2 minutes

You need Git and Node.js 22.18 or later. The demo plays out the worked example of the specification on a small development home. Three people, each with an assistant, make and edit one artifact. One edit starts from an old version, and the home rejects it with a `conflict` error. The edits are scripted. No AI model is involved.

```bash
git clone https://github.com/portableartifact/reference-home
cd reference-home
npm install
npm run demo
```

## The problem

AI assistants make complete work: reports, slides, spreadsheets, diagrams, small apps. Each item stays in the assistant that made it. A person who uses a different assistant can see the work, but that assistant cannot change it. Thus teams go back to documents.

## The idea

The protocol operates as email does. Your provider hosts your artifact. Each person that you invite can open it and edit it from the assistant that the person uses.

```
   Asha, in Assistant A                      Ben, in Assistant B
          │ creates                                 │ "update the numbers"
          ▼                                         ▼
   ┌─────────────┐   read, edit, history    ┌─────────────┐
   │  Home (A)   │◀─────────────────────────│ Client (B)  │
   │ hosts it,   │   through MCP, as Ben,   │ does the    │
   │ keeps each  │   with the permission    │ AI work     │
   │ version     │   that Ben has           │             │
   └─────────────┘                          └─────────────┘
```

- **One home, one copy.** The service that hosts an artifact is its home. A home is a server for the Model Context Protocol (MCP), a standard that connects an assistant to tools. Other assistants edit the artifact there.
- **All kinds of work.** A page, a document, slides, a sheet, a diagram, an image, code or a file. A provider can add more kinds.
- **Each change is a version.** A version has the name of a person and the name of an assistant.
- **No edit replaces a different edit without a notice.** Each edit gives the version that it started from.
- **You can move your work.** An artifact exports to a ZIP file with its history. A different home can import it.
- **Context goes with the work.** A `CONTEXT.md` file tells the subsequent assistant what the artifact is for and which parts must not change.

## The content of this repository

| Path | Content |
|---|---|
| [`docs/`](docs) | The site: guides, the specification and the community pages. |
| [`docs/specification/0.2/`](docs/specification/0.2) | The protocol. Start with [`index.mdx`](docs/specification/0.2/index.mdx). |
| [`docs/schemas/0.2/`](docs/schemas/0.2) | JSON Schemas for the descriptor, the history file, the home metadata, the tools and the page runtime. The site serves these files. |
| [`examples/`](examples) | Eight example bundles, one for each standard kind. |
| [`tools/check-bundle.mjs`](tools/check-bundle.mjs) | A tool that examines a bundle. The tool uses no other software. |
| [`tools/check-ste.mjs`](tools/check-ste.mjs) | A tool that examines the text for the rules of Simplified Technical English. |

Two other repositories have the software for implementers:

- [`portableartifact/reference-home`](https://github.com/portableartifact/reference-home): a small home for developers. Do not use it as a public service.
- [`portableartifact/conformance`](https://github.com/portableartifact/conformance): the conformance suite. It has tests for a home, a test home for clients, and fixtures.

Examine an example:

```bash
node tools/check-bundle.mjs examples/quarterly-report
```

## The site

The site in `docs/` uses [Mintlify](https://mintlify.com). To see it on your computer:

```bash
cd docs && npx mint dev
```

After you change a file in `docs/schemas/0.2/`, make the schema page and the tool schemas again:

```bash
node tools/sync-site.mjs
```

## Related work

- **Model Context Protocol (MCP).** A home is an MCP server, and each operation is an MCP tool. Many assistants can connect to an MCP server.
- **MCP Apps.** MCP Apps gives rules to show an interactive interface safely. This protocol adds rules for the frame that shows an artifact. A home can supply a view for MCP Apps hosts.
- **Open-source artifact hosts.** Some projects host work from assistants, with versions and with access control. This protocol is the layer between hosts. Each host can be a home.

## Questions and feedback

- **Questions.** Ask in the [Discussions](https://github.com/portableartifact/spec/discussions).
- **A comment on the text, or an error in a schema or an example.** Open an [issue](https://github.com/portableartifact/spec/issues/new/choose). A form helps you give the facts.
- **A security problem.** Report it in private. See [`SECURITY.md`](SECURITY.md).

The project does not accept outside contributions at this time. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## How to write

The specification and the site use Simplified Technical English (ASD-STE100). A person who knows only some English can read the text. See [How to write](docs/community/writing.mdx).

## License

Portable Artifact is free to use. Each person and each company can implement the protocol, at no cost and without permission. A company can implement it in the products of that company.

| Part | License |
|---|---|
| The specification | Community Specification License 1.0, with a patent license from each contributor |
| Code and schemas | Apache License 2.0 |
| Examples | CC0 1.0 (public domain) |

These licenses do not apply to the artifacts that people make in this format. The project gets no rights in those artifacts. See [`LICENSE.md`](LICENSE.md) for the details. See [`Scope.md`](Scope.md) for the limit of the patent license. A lawyer did not review the scope statement at this time.

At this time, this project does not accept text or code from other people. See [`Notices.md`](Notices.md). Issues are open: tell the project about a problem in the [issue list](https://github.com/portableartifact/spec/issues).
