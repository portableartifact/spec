# Notes on the specification, from building a home

Building this home against version 0.1 turned up places where the specification was silent, unclear or at odds with itself. They were written down here, and on 14 December 2026 the specification, the schemas and the bundle checker were revised to settle them. This file now records what each problem was, what the specification says as a result, and which of those answers were judgement calls that the owner may want to change.

Page names refer to `docs/specification/0.1/`. "The checker" is `tools/check-bundle.mjs`.

## Judgement calls to review

These revisions decide something, where the others only write down what was already meant.

| Call | Where | The other option |
|---|---|---|
| `http` is allowed on `localhost`, `127.0.0.1` and `[::1]` for development, in the text, both schemas and the checker (A1). | `addressing.mdx` | Keep `https` only, and accept that a home under development cannot pass the checker. |
| Results are returned twice, as structured content and as text. No MCP output schemas (A4). | `operations.mdx` | Structured content only, with published output schemas. |
| The home derives a file's media type from its name (A5). | `artifact.mdx` | Add an optional `type` to `write`. |
| A version identifier must start with a letter or digit (A6). Stricter than needed to rule out `.` and `..`. | `artifact.mdx`, schemas | Forbid only identifiers made of dots. |
| An importing home sets `verified` to false on every imported record (A9). This loses what the old home had verified. | `bundle.mdx` | Keep the flags and add a field naming the home that vouches for each record. |
| A client's self-registered name never counts as verified. Two examples of what does (A10). | `access.mdx` | A precise, testable rule. Listed as an open question. |
| A failed bundle fetch or check is `invalid_request`. A rate limit is HTTP `429`. A fault in the home is a JSON-RPC error (A3). | `operations.mdx` | Separate codes such as `invalid_bundle` and `rate_limited`. |
| Artifacts must be kept apart from each other when shown, not only from the application (B15). A new requirement. | `showing-a-page.mdx` | Leave it to the home. |
| Paths are compared as written, with no Unicode normalisation, and "differ only by case" means equal in lower case (A7). | `artifact.mdx` | Require a normal form. |
| `origin` can no longer be `null` in the schema. It is absent or an object (B16). | `schemas/descriptor.schema.json` | Keep null. |
| A home includes `access` in every descriptor it returns. Someone not signed in is a `viewer` (B11). | `artifact.mdx`, `access.mdx` | Omit `access` for anonymous callers. |

## A. Problems, and how they were settled

| | The problem | Now |
|---|---|---|
| A1 | `id` and `home.mcp` had to be `https` in the text, the schema and the checker, so a home on `localhost` could not conform and its bundles failed the checker. | "Addresses for development" in `addressing.mdx` allows `http` on three loopback hosts. Both schemas use a shared `address` definition. The checker accepts such a bundle and prints a note. |
| A2 | A client could not recognise a private artifact from its link: a home must answer a caller who is not signed in as if the artifact did not exist, yet step 4 of the example had the client find the descriptor before sign-in. | "Finding the home from a link" in `addressing.mdx`: ask for the descriptor, and failing that fetch `/.well-known/portable-artifact` from the link's origin. Step 4 of `example.mdx` and client conformance item 1 follow it. A home may accept its MCP access token on a request to the address. |
| A3 | No error code fitted a call with missing or malformed arguments. Nothing covered a fault in the home or a rate limit. | `invalid_request` is in the table. `invalid_edit` and `too_large` carry `change_index` only when one change is at fault. The order of checks is given. Faults and rate limits are described under "Errors". |
| A4 | It was unclear whether the error body is structured content or text, and a model that is shown only text would see nothing. | "Results" in `operations.mdx`: every result and every error is returned both ways. No output schemas in 0.1. |
| A5 | A descriptor needs a media type for each file, but no operation lets a client state one. | The home decides it from the file's name (`artifact.mdx`, Files). An importer works it out again and does not rely on the manifest. |
| A6 | `.` and `..` were valid version identifiers, and a bundle uses the identifier as a folder name. Identifiers differing only by case collide when unpacked. | Identifiers start with a letter or digit and are unique without regard to case. Both schemas and the checker enforce it. |
| A7 | The path rules differed between the text, the schema and the checker, and a name that is both a file and a folder was not covered. | One rule in `artifact.mdx`: no leading or trailing `/`, no empty, `.` or `..` segment, no file-and-folder clash, case compared in lower case. The schema pattern and the checker match it. |
| A8 | `artifact_import` makes the home fetch an address the caller chooses, with no rule about which. | "Fetching the bundle" in `bundle.mdx`: a home must restrict what it fetches, treat redirects the same way, and limit size and time. Also in `security.mdx` and home conformance item 9. Importing from a file is an open question. |
| A9 | An imported history carries author names and `verified` flags the new home cannot check, and showed them as fact. | The new home sets `verified` to false on imported records. `origin.version` marks where the imported history ends (`bundle.mdx`). |
| A10 | "Verified from the OAuth client" means little when any client may register itself under any name. `agent.provider` cannot be taken from an MCP connection. | "What counts as established" in `access.mdx`. A home fills in `provider` and `client` from its own record of a client it has established. |

## B. Gaps, and the readings now written into the specification

| | The gap | Now |
|---|---|---|
| B1 | What a "text file" is, for `artifact_read` and `replace`. | Defined by media type and valid UTF-8 for reading. `replace` works on any valid UTF-8 file. The match is exact and a byte-order mark is kept (`operations.mdx`). |
| B2 | Whether overlapping occurrences count, and whether `old_text` may be empty. | They count. It may not. |
| B3 | Who enforces "must not delete the entry" and "must leave a file changed", and with what error. | The home, with `invalid_edit`. A `delete` of the entry is refused even if it is written again. An edit that changes nothing has no `change_index`. `changed` is the difference from the parent version. |
| B4 | The shape of the `artifact_read` result. | The descriptor's fields with `contents` beside them, with an example. |
| B5 | What `next` holds, and the meaning of `before`, `limit`, `query` and `cursor`. | Each is defined under `artifact_history` and `artifact_list`. |
| B6 | Who may create or import, since roles belong to an artifact. | The home decides. Whoever creates or imports is the owner (`access.mdx`, `operations.mdx`). |
| B7 | The title cannot be changed, and it was unclear whether it belongs to a version. | It belongs to the artifact. Renaming is an open question. |
| B8 | Whether the context file can be anywhere but `CONTEXT.md`. | It is `CONTEXT.md` at the top level, and `context` is present exactly when it exists. |
| B9 | What `versions/` holds in a bundle, and what happens to versions whose files are missing. | "Earlier versions" in `bundle.mdx`. A version without files stays in the history and reading it is `not_found`. |
| B10 | The zip format, and which limits apply when unpacking. | "The zip file" and "Reading a bundle safely" in `bundle.mdx`. |
| B11 | Whether a descriptor for someone not signed in carries `access`. | It does, with the role `viewer`. |
| B12 | How an owner allows export, with no operation for it. | Part of the home's own sharing interface. `access.export` reports the result. |
| B13 | What `Accept: */*` receives, `Vary`, and earlier versions over HTTP. | The descriptor only when its media type is named. `Vary: Accept` on both. Earlier versions over MCP only (`addressing.mdx`). |
| B14 | "Same response" against "asks them to sign in". | The page for someone not signed in is the same at every artifact address and may ask for sign-in. The descriptor request gets `404`. |
| B15 | One content origin shared by every artifact. | Artifacts must be kept apart. A sandbox without `allow-same-origin` is one way, and the page's own files must then be served so that it can load them (`showing-a-page.mdx`). |
| B16 | Smaller points: order of checks, a `base_version` that never existed, time format, extra limits, which MCP revision, whose duty the page rules are, unknown arguments. | Each now has a sentence in `operations.mdx`, `artifact.mdx` or `addressing.mdx`. |

Three guide pages that repeat these rules were brought into line: `docs/docs/develop/build-client.mdx`, `docs/docs/learn/architecture.mdx` and `docs/docs/tools/bundle-checker.mdx`.

## Security review

After the revision above, the specification was reviewed for security twice over: once by its author and once by an independent reader. What that added, by the position of the attacker:

| Attacker | Now |
|---|---|
| A crafted link, or a site that serves a fake descriptor | A client takes the endpoint only from the home metadata of the link's origin, checks the descriptor against it, shows the endpoint's host name before connecting, and refuses loopback and private addresses it is led to (`addressing.mdx`, `security.mdx`). |
| A malicious home | Everything a home returns is data, including error messages and tool descriptions. A client does not answer requests a home starts, does not call tools this specification does not define, rejects an `id` it did not ask for, and sends its token only to the MCP endpoint. Tokens are bound to one home's endpoint (`security.mdx`, `access.mdx`). |
| A malicious page | The frame cannot be sent to another site, cannot reach another host by any route, cannot install a service worker, start a download or navigate the surrounding window. Files stay sandboxed when opened directly, and private files never rest on a cookie (`showing-a-page.mdx`). |
| A malicious editor | Paths, titles, messages and names hold no control characters, line breaks or direction changes, and have length limits. The context file cannot be a reason for a change the user did not ask for. Two people with one display name get different author names (`artifact.mdx`, `access.mdx`, schemas). |
| A malicious bundle | A reader rejects encrypted entries, entries outside the layout, and names that differ only by case, and limits the bundle as a whole. `origin` is never presented as confirmed. The checker rejects links, stray entries and bad version folders (`bundle.mdx`, checker). |
| A malicious client | Download links cannot be guessed and expire. A home shows where a self-registered client will receive access. `bundle_url` must be an address, and the home's error does not say what its request returned (`operations.mdx`, `bundle.mdx`, `security.mdx`). |

Judgement calls in that pass:

- **A client must request the home metadata, and should do so before the link.** This makes the descriptor at the address a convenience and the `/.well-known/` document the root of trust. A link that redirects to an artifact, such as a shortened one, is recognised only if the client follows the redirect and starts again.
- **A client sends no access token to an artifact's address.** A private artifact's descriptor is therefore reachable only through MCP. This home still accepts its development tokens there, which the specification neither asks for nor forbids.
- **A home may remove the files of an earlier version** at the owner's request, which is the only way to withdraw a secret pasted by mistake. The record stays.
- **Earlier versions of a public artifact stay public.** The specification asks the home to tell the owner so. The reviewer suggested not serving earlier versions to people who are not signed in, which is stricter.
- **A reader rejects a bundle with entries it does not know**, where it could have ignored them. A later version that adds a file to the bundle will need a new `spec` value.
- **Token binding uses RFC 8707**, which the MCP authorisation specification requires from its 2025-06-18 revision. A client on an older revision cannot conform.

## Still open

- **Importing a bundle held as a file**, **renaming**, and **a testable rule for "verified"** are now items 11 to 13 in `open-questions.mdx`. Item 14 is carrying verification between homes.
- **Earlier versions in a bundle have no recorded hashes.** The specification says so and leaves the importer to work them out. A bundle that carried a descriptor per version would let them be checked.
- **WebRTC from a shown page.** No browser setting available to a home blocks it today. The specification says so, and it is open question 15. This home sends the `webrtc 'block'` directive, which Chrome does not yet act on.
- **Large bundles.** Nothing says whether zip64 is allowed.
- **The 255-byte path limit** cannot be expressed in the schema, which counts characters. The checker enforces bytes.
- **Stale statements elsewhere.** `docs/specification/0.1/index.mdx`, `docs/docs/develop/build-home.mdx` and the root `README.md` still say that nothing implements the specification and that there is no reference home.

## What this home does not implement

| Requirement | State |
|---|---|
| OAuth 2.1, and registration of clients the home has never seen (`access.mdx`) | **Not done.** Fixed bearer tokens from a configuration file map to a user and a role. A request without one gets `401` with a `WWW-Authenticate: Bearer` header, but there is no authorisation server and none of the discovery documents MCP clients look for. |
| Guests: an invited person gets in without a paid plan (`access.mdx`) | Not applicable. There are no invitations and no plans. |
| Sharing, unsharing, deleting (`access.mdx`) | Not done. Outside version 0.1, but a real home needs them. Roles are home-wide, from the configuration file, except that a creator is the owner of what they created. |
| `author.agent.verified` | Never true. This home has no means of establishing a client's identity. |
| "A home SHOULD let an owner see which clients have been given access" (`security.mdx`) | Not done. |
| `moved_to`, and read-only after a move (`bundle.mdx`) | Not done. |
| Showing a private artifact to a signed-in person in a browser | Not done. With link access off, nothing can be viewed in a browser. |
| Offering an artifact as an MCP Apps resource (`showing-a-page.mdx`, MAY) | Not done. |
| Rate limits (`security.mdx`) | A simple count per user per minute, in memory. |
| `capabilities` | Never set. |

Not tested: any real assistant, any browser other than Chrome, more than one process sharing a data folder, and large artifacts near the limits.
