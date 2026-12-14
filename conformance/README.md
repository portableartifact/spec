# Conformance suite

This suite tests a home, a client or a host against the [Portable Artifact specification](../docs/specification/0.2/index.mdx), version 0.2. Version 0.2 is a proposal.

## Prevent damage to your computer and your data

Read this section before you start a command. The suite sends incorrect and hostile requests, and it reads data that can be hostile.

- **Test only a home that you are permitted to test.** If you test a different home, you can cause damage to its data. A run can send more than 1000 requests, and some of them are incorrect or hostile. It can also make hundreds of artifacts.
- **Use a copy of the home that has no important data.** The protocol has no tool that deletes an artifact.
- **Use an access token that is only for the test.** A home that you test gets the token. Make the token invalid after the run. Also remove the variables that contain a token from the terminal.
- **Do not use `--chrome` on your usual computer if you do not trust the home.** The browser opens pages that the home selects. A security problem of the browser can let such a page read the files of your computer.
- **Read the file of `--sign-in-driver` before you use it.** The suite runs this file as a program on your computer.
- **Do not make the test home public if that is not necessary.** It has no password. Each person who can send a request to it can use it.

If a home has a public address, the suite sends no request to an address of a private network. But a hostile name server can give a different address to each request. Thus, if you do not trust the home, use a computer that has no access to your network.

## Install the suite

You must have Node.js 22 or a subsequent version. You must also have the full repository, because some commands read the folder `docs/`.

```bash
git clone https://github.com/portableartifact/spec
cd spec/conformance
npm ci
```

Then select the command for your product:

| Your product | Command |
|---|---|
| A home | `node bin/pa-conformance.mjs home https://home.example` |
| A client | `node bin/pa-conformance.mjs test-home` |
| A host that shows artifacts | `node bin/pa-conformance.mjs probe https://home.example` |

Replace `https://home.example` with the origin of the home. `node bin/pa-conformance.mjs --help` shows all the options.

## What a result tells you

Each test of a home has one of four results:

| Result | Meaning |
|---|---|
| `pass` | The suite saw the correct behavior. |
| `fail` | The suite saw behavior that does not agree with the specification. The report gives each incorrect item. |
| `skip` | The run does not have an item that the test uses, for example an optional tool, a second person or a browser. |
| `untestable` | The suite did not get sufficient data to give a result. The report gives the cause. |

`skip` and `untestable` are not `pass`. Read the cause of each one.

**A report with no `fail` is not a proof of conformance, and it is not a certificate.** It shows what the suite saw in one run.

The page [Conformance](../docs/specification/0.2/conformance.mdx) lists the requirements. Each requirement has an identifier, for example `H-012`, and a label:

- **tested**: the suite can see the behavior from outside the product.
- **attested**: the suite cannot fully see the behavior. You must give a statement that your product obeys the requirement.

Each requirement with the label "tested" has a test or a scenario. You must examine the other requirements without the suite. This command lists each requirement that has no test:

```bash
node bin/pa-conformance.mjs requirements
```

The same page tells [what you can tell people](../docs/specification/0.2/conformance.mdx#what-you-can-tell-people) about your result.

## Test a home

### Prepare the home

- Set a high limit for the number of requests in a minute. If the home sends status `429`, many tests are `untestable`.
- Set a high limit for the uploads that no call used. A run makes more than 100 uploads, and does not use many of them.
- Make the links of the home expire after 30 seconds. The suite does not wait more than 45 seconds for a link to expire.

To run more tests, add these items to the home. The report gives `skip` for the tests that do not have their item.

| Item of the home | Tests that use it |
|---|---|
| The custom kind `com.example/motion`, with the base `page` and the format `text/html` | Custom kinds with a base |
| The custom kind `com.example/ledger`, with the base `sheet` and the format `text/csv` | Custom kinds with a base |
| The custom kind `com.example/whiteboard`, with the format `application/json` and no base | Custom kinds with no base |
| One or more hosts in `fetch_hosts` | The change `fetch` |
| An artifact that has `edit_files` set to `false`. Give it with `--artifact <id>`. | The limits of such an artifact |
| A permitted origin for `bundle_url`. Give it with `--bundle-origin`. | How the home downloads a bundle |
| A public artifact. See [Use a public artifact and a browser](#use-a-public-artifact-and-a-browser). | The frame, the page runtime and public access |

A run on one computer continues for approximately two minutes. A run with a home on a different computer can continue for much more time.

The suite uses `https`. It accepts `http` only for a home on the same computer, for example `http://localhost:8080`.

### Sign in

Select one of these procedures:

| Procedure | What to do |
|---|---|
| A person signs in | Give no option, or use `--sign-in manual`. The suite shows an address. Open it in a browser on the same computer and sign in. |
| An access token | Put the token in the variable `PA_CONFORMANCE_TOKEN`. The tests of the sign-in are then `skip`. The option `--sign-in none` has the same effect when there is no token. |
| A program signs in | Use `--sign-in-driver <file>`. The JavaScript file exports `async function signIn({ authorizeUrl, user })`. This function does the steps of a person and gives the address to which the home redirects. See [the file of the reference home](../reference-home/scripts/conformance-sign-in.mjs). |

If a person signs in, stay at the computer during the run. The suite shows an address for user `a` before the tests, and also one for user `b` if you use `--sign-in-b`. During the tests, it shows two or three more addresses for user `a`, because some tests examine tokens with different scopes. You have 5 minutes for each sign-in. Some tests must sign in many times. They run only with `--sign-in-driver`.

For the sign-in, the suite uses the client identifier `https://portableartifact.org/conformance/client.json`. The home must get that document or have a copy of it. If the home cannot, use an access token, or give a different client with `--client-id <address>`.

There are also the options `--token` and `--token-b`. But other programs on the computer can see a token on the command line. Thus we recommend the variables.

### Use two persons

Some tests compare two persons. User `a` makes the artifacts. User `b` is a different person, and must have no access to the artifacts that the suite makes. But user `b` can have access to the artifact of `--artifact`.

With tokens, put the token of user `b` in the variable `PA_CONFORMANCE_TOKEN_B`. When a person signs in, add `--sign-in-b`. The suite then shows one more address.

Before you open the second address, sign out at the home, or open the address in a private window. If not, the browser can sign in user `a` again. The suite compares the two persons at the start. If they are the same person, the report has a note, and the tests that use user `b` are `skip`.

If the home gives user `b` access to all artifacts, do two runs. In the first run, use a person who has no access. In the second run, use `--artifact` and only the tests for a public artifact.

### Use a public artifact and a browser

The browser of the suite starts with a new, empty profile, and it does not sign in. Thus it can open only a public artifact. The suite also uses the public artifact to see what the home gives to a caller who did not sign in.

The protocol has no tool that makes an artifact public. Do these steps:

1. Put the probe artifact at the home.

   ```bash
   node bin/pa-conformance.mjs probe https://home.example
   ```

2. Copy the address that the command shows. This address is the `id` of the artifact.
3. Make that artifact public in the interface of the home.
4. Make sure that user `b` can open that artifact. Do not give a role to user `b`.
5. Run the tests with the `id` and with the path of Chrome.

   ```bash
   node bin/pa-conformance.mjs home https://home.example \
     --artifact <id> --chrome <path> --user-b-role none
   ```

If the owner gave a role to user `b`, use `--user-b-role given`. The suite cannot see the difference in the descriptor.

Here is an example of a path: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`. If a path contains a space, put the path between two `"` characters.

If each new artifact at the home is public, do two runs. In one run, set the home to make each artifact private. In the other run, make the artifacts public and use `--artifact`.

### Other options

| Option | Function |
|---|---|
| `--revision both` | Also does the tests with the legacy revision of MCP. Without this option, the suite uses the baseline revision for most tests. |
| `--only <text>` | Does only some tests. The text is the start of the name of a test, or a requirement identifier. You can use this option more than one time. |
| `--bundle-origin http://127.0.0.1:<port>` | Adds the tests in which the home downloads a bundle from this computer. First, add this origin to the list of permitted origins of the home. |
| `--json <file>` | Writes the report as JSON. The suite makes the folder of the file. Git ignores the folder `reports/`. |
| `--timeout <milliseconds>` | Changes the maximum time for one test. Use a larger value for a slow home. |
| `--verbose` | Also shows each correct item. |

This example does only the tests of one requirement and the tests of the home metadata:

```bash
node bin/pa-conformance.mjs home https://home.example \
  --only H-045 --only home/metadata/ --json reports/report.json
```

### Read the report

The report gives the name, the requirement identifiers and the result of each test. It does not contain the access tokens. But it contains addresses of artifacts and messages from the home. Read it before you publish it.

The text after the requirement identifiers is the title of the page of the specification that has the rule. If a test has no identifier, read its title and that page.

The exit status is:

| Status | Meaning |
|---|---|
| `0` | No test has the result `fail`. |
| `1` | A test has the result `fail`, or the home had a problem before the tests. |
| `2` | The command had a problem, or no test ran. |

### Remove the artifacts

The artifacts of a run stay at the home, because the protocol has no tool that deletes an artifact. The end of the report lists them. Delete them in the interface of the home, or delete the data of the home that you used for the test.

## Test a client

The test home is a small home with many scenarios. Each scenario shows the client a correct or an incorrect behavior of a home. The data is only for tests, and the sign-in has no password.

1. Start the test home.

   ```bash
   node bin/pa-conformance.mjs test-home --report reports/client.json
   ```

2. Give the address of one scenario to your client.
3. Do the steps that the test home shows for that scenario.
4. Type the name of the scenario in the terminal to see its result.
5. Type `quit` to stop the test home and to get the full report.

The report gives the result of each scenario and the requests of the client. It does not contain the access tokens. But it contains the arguments of the client and its name. Read it before you publish it.

You can start with one scenario:

```bash
node bin/pa-conformance.mjs test-home --only open-from-link
```

Two scenarios continue until your client stops them. In `response-with-no-end`, the test home sends a maximum of 268435456 bytes for each request. In `response-too-slow`, it stops after 10 minutes.

`test-home --list` shows all the scenarios. `--only` also accepts a requirement identifier, for example `C-022`.

The results are different from the results for a home:

| Result | Meaning |
|---|---|
| `PASS` | The requests of the client obeyed the rule. |
| `FAIL` | A request did not obey the rule, or a necessary request did not come. |
| `NEEDS A PERSON TO JUDGE` | The test home cannot see the screen of the client. Read the question and make the decision. |
| `NOT RUN` | The client sent no request for this scenario. |

The exit status is `1` when a scenario has the result `FAIL`. A scenario that did not run does not change the exit status.

The test home uses `http` addresses on your computer. If your client runs on a server or accepts only `https`, you must operate a proxy:

```bash
node bin/pa-conformance.mjs test-home \
  --origin-pattern 'https://{name}.test-home.example' --port 20800
```

**Make sure that only your client can send requests to the proxy.** The test home has no password, and each person who can open its addresses can read the data in the log.

With `--origin-pattern`, the test home refuses a sign-in if it cannot get the document of the client. Without this rule, a different person can use the test home to send a browser to a hostile site.

Each scenario then has a different host name. The proxy sends the requests for all these names to the port, and does not change the `Host` header. `test-home --help` gives the details.

## Show the probe in a host

The probe is a page artifact. It tries the operations that a frame must stop and the operations that a frame must let a page do. It also sends messages to the page runtime.

1. Put the probe at a home that your host can open.

   ```bash
   node bin/pa-conformance.mjs probe https://home.example
   ```

2. Open the address that the command shows in your host.
3. Click "Run the click tests" in the page.
4. Read the column "Obeys" in the table of the page.

The page also gives its result as JSON. The requirements with `D-` and `R-` identifiers on the page Conformance are the requirements for a host.

If the home has no `artifact_create`, make a page artifact from [`fixtures/probe/index.html`](fixtures/probe/index.html) in the interface of the home.

For a home that shows a public artifact at the address of the artifact, a command can read the probe with a browser:

```bash
node bin/pa-conformance.mjs probe https://home.example \
  --artifact <id> --chrome <path>
```

This command only shows the result. Use the command `home` to compare the result with the rules.

## Fixtures

The folder `fixtures/` has small artifacts for each kind. In `valid/`, the files obey the [validity checks](../docs/specification/0.2/kinds.mdx#validity-checks). In `invalid/`, the files do not obey the check in the name of the folder. You can use these files in your tests. The file `fixtures/index.json` describes each case.

```bash
node bin/pa-conformance.mjs fixtures --list
```

A program makes these files from `lib/fixtures.mjs`. Do not edit them. After a change of the program, run `node bin/pa-conformance.mjs fixtures --write`.

## Add a test

You must have the full repository for these steps. Write a test from the published pages, and not from the behavior of one home.

1. Add the test to the file of its area in `tests/home/`. The other tests in the file show the form.
2. Give the test a name that starts with `home/` and the area.
3. Use `skip` when a necessary item is not there, and `untestable` when the suite cannot get sufficient data.
4. In `selftest/`, add an incorrect behavior for the test. A small home there has this behavior, and the test must then give `fail`.
5. Add the name of the test to its rule in `lib/requirement-rules.json`.
6. Update the list of the requirements.

   ```bash
   node bin/pa-conformance.mjs requirements --write
   ```

7. Run the tests of the suite.

   ```bash
   npm test
   ```

`npm test` gives a failure if `selftest/` has no incorrect behavior for a test. To include the tests that use a browser, set the variable `PA_CHROME` to the path of Chrome.

A scenario for a client is in `test-home/scenarios/`. It must have a test in `selftest/test-home.test.mjs`.

If the published schemas change, run `node bin/pa-conformance.mjs schemas --write`.

## Layout

| Path | Contents |
|---|---|
| `bin/pa-conformance.mjs` | The command. |
| `tests/home/` | The tests of a home, with one file for each area. |
| `test-home/` | The test home and its scenarios. |
| `fixtures/` | The fixtures and the probe. |
| `lib/` | The shared code: HTTP, MCP, OAuth, bundles, the browser and the reports. |
| `lib/requirement-rules.json` | The connection between the rules and the tests. |
| `lib/requirements.json` | The requirement identifiers of each test. A program writes this file. |
| `schemas/` | A copy of the published schemas. |
| `selftest/` | The tests of the suite. |

The license is Apache 2.0.
