// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// A sign-in driver module in the form that `--sign-in-driver <module>` loads: it exports
// `async function signIn({ authorizeUrl, user })`. This one drives the fake authorization server of the self tests.

import { browserDriver } from './fake-auth-server.mjs';

export async function signIn({ authorizeUrl, user }) {
  return browserDriver({ authorizeUrl, user });
}
