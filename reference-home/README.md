# Reference home

A small **home** for the Portable Artifact protocol, version 0.1: an MCP server that hosts artifacts, keeps every version, and lets any assistant that can connect to an MCP server read and edit them.

It exists to show that the specification can be implemented, and to make a demonstration possible: one assistant creates an artifact, another edits it, and the history shows who did what.

> **For development and demonstration only.** People are signed in with fixed test tokens from a configuration file, not with OAuth 2.1 as the specification requires. Do not put it on the internet with anything you care about in it. What is missing is listed under [What is not done](#what-is-not-done).

Building it turned up places where the specification was unclear, silent or at odds with itself. They are listed in [`SPEC-NOTES.md`](SPEC-NOTES.md), with how the specification was revised to settle each one.

## Run it

You need Node.js 22.18 or later. There is no build step: Node runs the TypeScript directly.

```bash
npm install
```

```bash
npm start
```

The home listens on your own computer only:

| Address | What it is |
|---|---|
| `http://localhost:8787/mcp` | The MCP endpoint, over Streamable HTTP. |
| `http://localhost:8787/a/<id>` | An artifact's address: the link people share. |
| `http://localhost:8787/.well-known/portable-artifact` | The home metadata. |
| `http://localhost:8788` | Artifact files and downloads, on an origin of their own. |

With no configuration of your own, it uses [`config.example.json`](config.example.json), which defines four test users:

| User | Role | Token |
|---|---|---|
| Asha R. | `owner` | `pa-example-token-asha-owner` |
| Ben O. | `editor` | `pa-example-token-ben-editor` |
| Mei T. | `editor` | `pa-example-token-mei-editor` |
| Vik S. | `viewer` | `pa-example-token-vik-viewer` |

These tokens are published in this repository, so they are not secrets. The home refuses to start with them unless it is reachable from this computer only.

## See it work

```bash
npm run demo
```

This starts a home, runs the specification's worked example against it through three real MCP clients with different users' tokens, and stops it: create, read, edit, a rejected stale edit, the retry, a viewer being refused, the history, an export that the bundle checker checks, and an import.

To keep the result and look at it in a browser, start the home in one terminal with `npm start`, and in another run:

```bash
npm run demo -- --home http://localhost:8787
```

Then open the link it prints. The page shows the artifact in a sandboxed frame, with its history beside it.

## Add it to an assistant

The home is an ordinary MCP server. An assistant needs its address and one user's token, sent as `Authorization: Bearer <token>`.

**None of this has been tried with a real assistant yet.** The home has been exercised only through the official MCP client library. Expect to adjust.

### An assistant that runs on your computer

Command-line and desktop assistants can reach `localhost` and can send a header. In Claude Code:

```bash
claude mcp add --transport http portable-artifact http://localhost:8787/mcp --header "Authorization: Bearer pa-example-token-asha-owner"
```

Most other assistants take the same two things in a settings file, in a form close to this:

```json
{
  "mcpServers": {
    "portable-artifact": {
      "type": "http",
      "url": "http://localhost:8787/mcp",
      "headers": { "Authorization": "Bearer pa-example-token-ben-editor" }
    }
  }
}
```

For the two-assistant demonstration, give each assistant a different user's token. Then:

1. Ask the first: *"Create a one-page Q3 revenue report as a Portable Artifact and give me its link."*
2. Give the link to the second: *"Update the revenue figure in this artifact to $4.9m."*
3. Open the link in a browser. The history names both people and both assistants.

Two sessions of the same assistant with different tokens also work, and show two authors.

### An assistant that runs in the cloud

Hosted assistants connect from their provider's servers, so they cannot reach `localhost`. The home needs a public `https` address first: see the next section. Their "add a connector" forms also tend to offer OAuth or no authentication, with nowhere to put a header. For those, the home can accept the token as part of the address:

1. In your `config.json`, set `"allow_token_in_url": true`.
2. Give the assistant the address `https://<your-home>/mcp/<token>` and choose "no authentication".

An address that contains a token ends up in logs and histories. Use this for a demonstration only, with tokens you will throw away afterwards.

## Giving the home a public https address

On `localhost` the home uses plain `http`, which the specification allows for development. Everything works, bundles included, but nothing outside your computer can open the links.

To get addresses that can be shared, put the home behind something that provides `https` and forwards to it: a reverse proxy or a tunnel. It needs two public names, one for each port, because artifact files must be served from a different origin than the application.

1. Copy `config.example.json` to `config.json`. It is ignored by git.
2. Replace every token with a long random one, for example from `openssl rand -hex 24`.
3. Set `public_url` to the public name that forwards to port 8787, and `content_url` to the one that forwards to port 8788.
4. Run `npm start`.

Leave `listen.host` as `127.0.0.1`, so that the proxy or tunnel is the only way in.

## Configuration

`npm start` reads the file named by the `PA_HOME_CONFIG` environment variable, else `config.json` in this folder, else `config.example.json`.

| Field | Meaning |
|---|---|
| `name` | The home's name, shown to people and in every descriptor. |
| `listen` | `host`, `port` for the application, `content_port` for artifact files. |
| `public_url` | The origin of artifact addresses and of the MCP endpoint. `https`, or `http` with the host `localhost`, `127.0.0.1` or `[::1]`. |
| `content_url` | The origin that serves artifact files and downloads. Must differ from `public_url`. |
| `data_dir` | Where artifacts are stored. |
| `limits` | `max_files`, `max_file_bytes`, `max_artifact_bytes`. Published in the home metadata and enforced on every edit. |
| `rate_limit_per_minute` | Requests allowed per user per minute. |
| `import_allowed_origins` | Other origins `artifact_import` may fetch a bundle from. The home's own `content_url` is always allowed. |
| `dev_auth.tokens` | The users: `token`, `user` (a short identifier), `name` (shown in history) and `role`. |
| `dev_auth.anonymous_read` | If true, anyone who has an artifact's link can view it in a browser. If false, nothing can be viewed in a browser at all, because the home has no sign-in page. |
| `dev_auth.viewers_may_export` | Whether a viewer may export. |
| `dev_auth.allow_token_in_url` | Accept `/mcp/<token>` as well as the header. |

A user has their configured role on every artifact, and is the `owner` of any artifact they created or imported. A viewer may not create or import.

## What it implements

| Part of the specification | Here |
|---|---|
| The five required tools, and `artifact_create`, `artifact_import`, `artifact_list` | Yes. Read-only tools carry `readOnlyHint: true`. |
| `artifact_edit`: `write`, `replace`, `delete`; atomic; `base_version` required; `conflict` with `current_version` | Yes. |
| The error codes | Yes. |
| Every version kept and never changed | Yes. |
| The address returns a page for people or the descriptor, by `Accept` header | Yes. |
| Home metadata at `/.well-known/portable-artifact` | Yes. |
| A bundle that passes the checker | Yes. |
| Pages shown only in a sandbox on a separate origin | Yes, for artifacts with link access. |
| Roles | `viewer`, `editor`, `owner`, enforced on every tool. |
| The author set by the home; assistant labels marked unverified | Yes. Labels are never marked verified. |
| Signing in with OAuth 2.1 | **No.** Fixed test tokens. |

## What is not done

- **OAuth 2.1 and client registration.** The largest gap. Without it there is no real sign-in, and no way to verify which assistant made a call.
- **Sharing.** There is no way to invite a person, change a role or delete an artifact. Roles come from the configuration file.
- **Private artifacts in a browser.** With `anonymous_read` off, the address shows the same "nothing here" page for everything.
- **`moved_to`**, and making an artifact read-only after it has moved.
- **Checking that a page loads nothing from other sites.** The home does not inspect HTML. The content security policy stops such requests when the page is shown.
- **Offering an artifact as an MCP Apps resource.**
- **Use by many people at once.** It is one process that reads plain files, with no cache.
- **Any trial with a real assistant.**

## How it is built

| File | What is in it |
|---|---|
| [`src/home.ts`](src/home.ts) | The operations and the access rules. Start here. |
| [`src/store.ts`](src/store.ts) | Storage on the file system, and how a version is committed. |
| [`src/mcp.ts`](src/mcp.ts) | The tools as MCP sees them: names, input schemas, annotations, results, errors. |
| [`src/http.ts`](src/http.ts) | The two HTTP servers, the token check and the rate limit. |
| [`src/bundle.ts`](src/bundle.ts) | Writing a bundle, and reading one as hostile input. |
| [`src/pages.ts`](src/pages.ts) | The page at an artifact's address. |
| [`src/paths.ts`](src/paths.ts) | Path rules and media types. |
| [`src/config.ts`](src/config.ts) | Reading and checking the configuration. |
| [`scripts/demo.ts`](scripts/demo.ts) | The demonstration. |
| [`test/home.test.ts`](test/home.test.ts) | The tests. |

It uses the official MCP TypeScript SDK, version 2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/node`), and `fflate` for zip files.

## Tests

```bash
npm test
```

This checks the types, then runs the tests. Each test talks to a running home through a real MCP client over Streamable HTTP, or through plain HTTP requests, as an assistant or a browser would. Exported bundles are unpacked and given to [`tools/check-bundle.mjs`](../tools/check-bundle.mjs).

Most tests give the home `https` names and send requests for those names to a local port, which is what a reverse proxy does. One group runs it on plain `http://localhost`, as `npm start` does. See [`scripts/harness.ts`](scripts/harness.ts).

## Licence

Apache License 2.0, like the rest of the code in this repository. See [`LICENSE.md`](../LICENSE.md).
