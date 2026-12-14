# Reference home

This folder has a small home for the Portable Artifact protocol, version 0.2. Version 0.2 is a proposal. The home is an MCP server. It stores artifacts, keeps each version, and lets an assistant read and edit them.

The home has two functions:

- It shows that a person can implement the specification.
- It gives you a home for the tests of a client.

> **The home is for development only.** Its users are a list in a configuration file. Do not put private data in it. See [What this home does not do](#what-this-home-does-not-do).

## Start the home

You must have Node.js 22.18 or a subsequent version. Node.js runs the TypeScript files directly. There is no step between `npm install` and `npm start`.

```bash
npm install
```

```bash
npm start
```

Only your computer can connect to the home. These are its addresses:

| Address | Function |
|---|---|
| `http://localhost:8787/` | The start page. It lists the artifacts of a person who signed in. |
| `http://localhost:8787/mcp` | The MCP endpoint. |
| `http://localhost:8787/a/<id>` | The address of an artifact. |
| `http://localhost:8787/.well-known/portable-artifact` | The home metadata. |
| `http://localhost:8788` | The files of the artifacts. This is a different origin. |

If you do not make a configuration file, the home uses [`config.example.json`](config.example.json). That file has four users for tests:

| User | Role | Token |
|---|---|---|
| Asha R. | `owner` | `pa-example-token-asha-owner` |
| Ben O. | `editor` | `pa-example-token-ben-editor` |
| Mei T. | `editor` | `pa-example-token-mei-editor` |
| Vik S. | `viewer` | `pa-example-token-vik-viewer` |

These tokens are public. Use them only on your computer.

## See an example

This command starts a home on a free port, and stops it at the end. Three users make, edit, export and import one artifact.

```bash
npm run demo
```

To keep the artifact, start the home with `npm start`. Then run this command in a different terminal:

```bash
npm run demo -- --home http://localhost:8787
```

Open the link that the command shows.

## Connect an assistant

> **We did not test this home with an assistant.** The tests use the official MCP client library and the [conformance suite](../conformance/README.md).

Give the assistant the address of the MCP endpoint. Many assistants read a file with this form:

```json
{
  "mcpServers": {
    "portable-artifact": { "type": "http", "url": "http://localhost:8787/mcp" }
  }
}
```

Then connect from the assistant:

1. The assistant opens the sign-in page of the home in your browser.
2. Read the host name on the page. The home sends the access to that host.
3. Select a user, and continue.

The assistant then has the role of that user. Use the address in `public_url` exactly. If you use a different name for your computer, the sign-in does not work.

A client that can send a header can use a token from the configuration file, without the sign-in page:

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

To try the protocol with two assistants, connect each one as a different user:

1. Tell the first assistant: "Create a one-page revenue report as a Portable Artifact and give me its link."
2. Give the link to the second assistant, and tell it: "Change the revenue to $4.9m."
3. Open the link in a browser. The history shows the two users.

## What this home implements

| Part | In this home |
|---|---|
| MCP | The revision `2026-07-28`, and the legacy revision `2025-11-25`. |
| Sign-in | OAuth 2.1 with PKCE, Client ID Metadata Documents, Dynamic Client Registration and the two scopes. |
| Tools | The five mandatory tools, the five optional tools and the two storage tools. |
| Changes | `write`, `replace`, `delete`, `move`, `fetch` and `restore`. |
| Kinds | The eight standard kinds and custom kinds, with each validity check for the formats that the home lists. |
| Formats that are not text | `.docx`, `.xlsx`, `.pptx`, six image formats, audio, video and zip files. |
| Render | `text/markdown` for the three Office formats, and for a custom kind that has text and no `base`. |
| Bundles | Export and import, with the files of previous versions. |
| Address of an artifact | A page that shows the artifact in the frame of the specification. The same address gives the descriptor. |
| Page runtime | The channel and the `storage` capability. |

The specification lets a home select some behavior. This home has this behavior:

- A user has the same role on each artifact. The user who creates or imports an artifact is its owner.
- A user with the role `viewer` cannot create or import.
- Each request to the MCP endpoint must have a token, apart from the requests that find the tools. See `anonymous_mcp_read`.
- The home does not mark an assistant as verified.
- The home refuses a sign-in request that does not name the MCP endpoint as `resource`.
- An access token works for ten minutes. A refresh token works one time only.
- The address of a file in the frame works for a minimum of one hour and a maximum of two hours.
- The home accepts a maximum of 5000 entries in an Office file. The limits of an Office file are for that file and all the Office files in it together.
- The home uses `worker_threads` of Node.js to read Office files, decks, SVG files and the references of pages. Thus a slow file does not stop the responses to other users. One file has a maximum of 30 seconds and 512 MB of memory. At this limit, a check gives `K-LIMIT-1` and a render gives `unsupported`. The message gives the limit.
- For one user, the home reads a maximum of one file at a time in `worker_threads`, and a maximum of 50 files wait. After that, the response is the HTTP status `429` with `Retry-After`.
- The home keeps the result of a check, and the text of an Office file, by the hash of the file. Thus an edit of a different file does not read the Office file again.
- In the text of an Office file, a character above or below the line is in `<sup>` or `<sub>`. A formula that Word or PowerPoint shows is text, such as `(1)/(2)` or `x^(2)`. If a formula has no text form, a notice is in its position.
- In the text of a worksheet, a date or a time is written as ISO 8601.
- The home refuses an Office file if the CRC-32 value of a part in its ZIP file is incorrect (`K-OOXML-1`).
- `artifact_read` sends a large text file as a download link. See `max_read_file_bytes` in [Configuration](#configuration).
- The home refuses an edit that makes the history larger than its limits, with the error `too_large`. To continue, make a new artifact from the files of the current version. The home also refuses an export if the same home cannot import the bundle. Thus this home can import each bundle that it exports, if the limits stay the same.
- If a client uses an authorization code a second time, the home ends the access that the code gave. This is also true after the time of the code. The home keeps a maximum of 10,000 used codes.
- The host of the page runtime sends a response to each request that has an `id`. It keeps a maximum of 512 requests that wait. It accepts 600 requests at one time, and then 20 each second. Each request above a limit gets the error `rate_limited` immediately.
- The home also accepts a maximum of two times `rate_limit_per_minute` page runtime requests for each person in one minute (480 with the default value). A page that gets `rate_limited` waits, and then sends the request again.
- In the document that the home makes from a deck, the notes for the speaker are hidden. The home does not remove them.
- The home stores a maximum of 10,000 keys in one scope of the storage. The page gets this limit as `maxKeys`.
- When the frame loads a different document, the permissions of the previous document end. The new document must send `artifact/initialize`. It can send this request before or after its load event.
- At each load event, the home closes its approval question for shared data. The page then gets the error `denied`. It can send the request again, and then the home shows the question again.
- To show a different slide, the home sends a message to the deck. The frame does not load again, thus the deck keeps its permissions.
- If an artifact has a custom kind with no `base`, the page shows the text of its entry file.
- If a different person signs in from a second tab, the first tab gets `forbidden` for each storage request. The page in the first tab must load again.
- A page with scripts can put text on the clipboard after a click. The home cannot stop this, and it tells the person above the frame.
- The home refuses a slide deck when its markup makes too many elements. The limit is 2,000,000 elements, or one element for each character of the file if that is more. This limit applies to each deck. Thus the home can also refuse a file that is smaller than 1,048,576 bytes.
- If the operator removes a format from `kinds`, users can continue to edit the artifacts that have an entry of that format. An edit cannot select an entry of that format.
- If a person did not sign in, the page of an artifact that uses storage shows a sign-in link.

## What this home does not do

- **Accounts and guests.** There are no passwords, and you cannot invite a person. On your computer, the sign-in page only tells you to select a user.
- **An interface to share.** You cannot give a role to a person, make one artifact public or delete an artifact.
- **An interface for access.** A user cannot see which assistants have access, and cannot revoke that access. If you start the home again, all sign-ins end.
- **`moved_to`.** The home does not write it.
- **The `model` capability.** The home gives the reason `not_supported`. If the artifact does not declare `model`, the reason is `not_declared`.
- **The view for MCP Apps hosts.**
- **PDF files and Vega-Lite files.** The home does not list them.
- **Images of an artifact.** `artifact_render` gives text only. The page shows an Office file as text, with a download link.
- **Many users at one time.** The home is one process, and it keeps its data in files.
- **A different computer for a render.** The specification tells a home to render on a computer that does not serve the application. This home renders in the same process, in `worker_threads`.
- **Markdown documents of many users at one time.** The home makes the view of a Markdown document in the code that also sends the responses, and not in `worker_threads`. A document of 1 MB can stop the other responses for less than one second.
- **Markdown with many levels.** The view of a document has a maximum of 49 levels of lists and 99 levels of `>`. A document with more levels shows as text without layout, with a notice.
- **All Markdown in a Mermaid label.** A label shows `**strong**` and `*emphasis*` text with its style. Other Markdown in a label, such as a link or a strikethrough, shows as its source text.
- **Number formats of a worksheet.** The home applies only the formats for a date or a time: 25 % is `0.25`.
- **Large responses that a client does not read.** The home holds only a maximum number of bytes for such a client. Then the home sends the status `429` until the client reads them.
- **Data from version 0.1.** The home does not start with a data folder from that version.

We examined the pages in Chrome only.

## Configuration

The home reads the file that the environment variable `PA_HOME_CONFIG` names. Without that variable, it reads `config.json` in this folder, and then `config.example.json`. Git ignores `config.json`.

| Field | Meaning |
|---|---|
| `name` | The name of the home. |
| `listen` | `host`, `port` for the application, and `content_port` for the files. |
| `public_url` | The origin of the artifact addresses and of the MCP endpoint. |
| `content_url` | The origin of the files. It must be different from `public_url`. |
| `data_dir` | The folder for the data. |
| `limits` | The limits that the home metadata gives, two of them for a bundle: `max_bundle_files` and `max_bundle_bytes`. The content of an Office file also obeys `max_artifact_bytes`. The next rows give more limits. See [`src/config.ts`](src/config.ts). |
| `limits.max_office_total_bytes`, `limits.max_office_total_entries` | The maximum number of bytes, when they are not compressed, and of entries in all the Office files of one call together. The defaults are 20 times `max_artifact_bytes` and 20 times `max_office_entries`. For an import and for an export, the files of the previous versions are part of the total. Above the total, the error is `too_large`. |
| `limits.max_versions`, `limits.max_history_bytes` | The limits on the history of one artifact. The defaults are 10,000 versions and 33,554,432 bytes. They are the same for an edit, an export and an import. |
| `limits.max_read_file_bytes`, `limits.max_read_bytes` | The limits on the text that `artifact_read` sends: for one file (the default is 1,048,576 bytes), and for one result (4,194,304 bytes). A larger text file comes as a download link. A client cannot make these limits larger. |
| `kinds` | The kinds and the formats that the home accepts. The default is each format that the home can show. |
| `custom_kinds` | For each custom kind: `entry_types`, and the optional `base` and `edit_files`. |
| `fetch_hosts` | The host names from which a `fetch` change can get a file. Use lower case, with no port. The home uses only `https` and port 443. For tests, a home on your computer can also use an origin on your computer that is in `import_allowed_origins`. |
| `import_allowed_origins` | The origins from which `artifact_import` can get a bundle. The home always accepts the bundles that it exports. An origin in the list must have a public address. For tests, a home on your computer can also use an origin on your computer. |
| `title_role` | The lowest role that can change a title: `editor` or `owner`. |
| `link_seconds` | The time that a download link or an upload link works. The default is 600. |
| `answer_idle_seconds` | The home closes a connection if the client reads no bytes of a response for this number of seconds. The default is 30. |
| `rate_limit_per_minute` | The maximum number of requests for each user in one minute. The same number is the limit for incorrect tokens from one address. Above it, the home refuses each token from that address for one minute, with the status `429`. It also refuses a correct token. |
| `trusted_proxy_header` | The header in which your proxy gives the address of a caller, or `null`. |
| `dev_auth.tokens` | The users: `token`, `user`, `name`, `role`, and the optional `scopes`. A user with the role `none` sees only public artifacts and the artifacts that they made. |
| `dev_auth.anonymous_read` | If `true`, all artifacts are public: each person who has the link can see the artifact. |
| `dev_auth.anonymous_mcp_read` | If `true`, the MCP endpoint serves `artifact_describe` and `artifact_read` without a token. |
| `dev_auth.viewers_may_export` | If `true`, a viewer can export. |
| `dev_auth.bearer_tokens` | If `true`, the MCP endpoint accepts the token of a user in the header. |
| `oauth.enabled` | If `true`, the home supplies the sign-in for assistants. If `false`, the home sends `401` and does not tell a client how to sign in. This does not agree with the specification, thus use it only for tests. |
| `oauth.sign_in` | `pick`: the person selects a user. `token`: the person also gives the token of that user. |
| `oauth.access_token_seconds` | The time that an access token works. |
| `oauth.refresh_token_days` | The time after which a person must sign in again. |
| `oauth.clients` | The client documents that the home has and does not get from the network. |

## Give the home a public address

An assistant that runs on a server cannot connect to `localhost`. For such an assistant, put a proxy or a tunnel with `https` in front of the home. You must have two host names: one for each port.

1. Copy `config.example.json` to `config.json`.
2. Replace each token with a long random token. The command `openssl rand -hex 24` makes one.
3. Set `oauth.sign_in` to `token`. With `pick`, the home does not start on a public address.
4. Set `public_url` to the host name for port 8787, and `content_url` to the host name for port 8788.
5. If your proxy writes the address of the caller in a header, set `trusted_proxy_header` to that header. Without it, all callers have the address of the proxy. Then incorrect tokens from one caller can stop all callers for one minute.
6. Keep `listen.host` as `127.0.0.1`. Then each caller must use the proxy.
7. Run `npm start`.

Each caller can write data in the header that `trusted_proxy_header` names. Thus set that field only when step 6 is true.

## Run the tests

```bash
npm test
```

The tests send HTTP requests and MCP calls to a home that runs. They also give each exported bundle to the [bundle checker](../tools/check-bundle.mjs).

The [conformance suite](../conformance/README.md) does not use the code of this home. Run `npm install` in the folder `conformance` before you use this command:

```bash
npm run conformance
```

The command starts two homes, one private and one public, and tests them. To include the tests of the frame, put the path of Chrome in the environment variable `PA_CHROME`.

## Read the source code

| File | Content |
|---|---|
| [`src/home.ts`](src/home.ts) | The operations and the access rules. Read this file first. |
| [`src/store.ts`](src/store.ts) | The storage of versions and files. |
| [`src/mcp.ts`](src/mcp.ts) | The tools, the results and the errors. |
| [`src/http.ts`](src/http.ts) | The two HTTP servers. |
| [`src/oauth.ts`](src/oauth.ts) | The authorization server. |
| [`src/kinds.ts`](src/kinds.ts), [`src/checks/`](src/checks) | The kinds and the validity checks. |
| [`src/examiner.ts`](src/examiner.ts) | The limits and the sequence for the code in `worker.ts`, and the results that the home keeps. |
| [`src/checks/worker.ts`](src/checks/worker.ts) | The code that reads the files of users in `worker_threads`. |
| [`src/checks/equation.ts`](src/checks/equation.ts) | The text of a formula in an Office file. |
| [`src/media.ts`](src/media.ts), [`src/paths.ts`](src/paths.ts) | The media types and the path rules. |
| [`src/bundle.ts`](src/bundle.ts), [`src/exports.ts`](src/exports.ts) | The bundles. |
| [`src/uploads.ts`](src/uploads.ts), [`src/fetcher.ts`](src/fetcher.ts) | The uploads, and the requests to other hosts. |
| [`src/pages.ts`](src/pages.ts), [`src/session.ts`](src/session.ts) | The pages for people, and the sign-in in a browser. |
| [`src/frame.ts`](src/frame.ts), [`src/view/`](src/view) | The frame, its policy, and the view of each kind. |
| [`src/runtime.ts`](src/runtime.ts) | The page runtime. |
| [`schemas/`](schemas) | A copy of the published schemas. The command `npm run schemas` makes it. |

## License

Apache License 2.0. See [`LICENSE.md`](../LICENSE.md).
