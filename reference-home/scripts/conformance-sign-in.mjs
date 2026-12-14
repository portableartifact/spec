// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// A sign-in driver for the conformance suite. It does what a person does in a
// browser on the sign-in page of this home: select a user, and continue.
// The suite loads it with `--sign-in-driver`. It works only with
// `"sign_in": "pick"`, which a home on this computer can use.

const USERS = { a: process.env.PA_USER_A ?? 'asha', b: process.env.PA_USER_B ?? 'ben' };

export async function signIn({ authorizeUrl, user }) {
  const page = await fetch(authorizeUrl, { redirect: 'manual' });
  const html = await page.text();
  const request = /name="request" value="([^"]+)"/.exec(html)?.[1];
  if (!request) throw new Error(`The sign-in page has no form (status ${page.status}).`);
  const address = new URL(authorizeUrl);
  const answer = await fetch(address.origin + address.pathname, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: address.origin },
    body: new URLSearchParams({ request, user: USERS[user] ?? USERS.a, decision: 'approve' }),
  });
  // The home answers with a page that sends the browser on.
  const next = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(await answer.text())?.[1]?.replaceAll('&amp;', '&');
  const location = answer.headers.get('location') ?? next;
  if (!location) throw new Error(`The home did not send the browser back (status ${answer.status}).`);
  return location;
}
