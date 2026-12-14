// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors

// Is an address public? A home that is on the internet must not send the suite to a server of this computer or of
// the network around it, with an address or with a name that gives such an address.
//
//   isPublicHost(host)           looks only at the text: a name, or an IP address
//   resolvesToPublic(host)       asks the name service, and looks at each IP address that comes back
//   limitToPublicAddresses(on)   from now on, request() of http.mjs and boundedFetch() of mcp.mjs refuse a host that is
//                                not public. createSession() sets it, one time for each run.
//
// The name service can give a different answer to the connection that comes after the check. Node gives no method to
// connect fetch() to a selected address, so a home that changes its answers that fast is not stopped. README.md says
// how to run the suite against a home that nobody trusts.

import { lookup as systemLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');
const GLOBAL_UNICAST = new BlockList();
GLOBAL_UNICAST.addSubnet('2000::', 3, 'ipv6');

/** False for localhost and for an IP address that is not public. A different host name is not looked up. */
export function isPublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  const family = isIP(host);
  if (family === 4) return !NOT_PUBLIC.check(host, 'ipv4');
  if (family === 6) return GLOBAL_UNICAST.check(host, 'ipv6') && !NOT_PUBLIC.check(host, 'ipv6');
  return true;
}

/** False when the name gives one IP address that is not public. True when it gives none: then no connection is made. */
export async function resolvesToPublic(hostname, { lookup = systemLookup } = {}) {
  if (!isPublicHost(hostname)) return false;
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) return true;
  let found;
  try {
    found = await lookup(host, { all: true });
  } catch {
    return true;
  }
  return found.every(item => isPublicHost(item.address));
}

let limit = null;

/** `lookup` replaces the name service (for the tests of the suite). */
export function limitToPublicAddresses(on, { lookup } = {}) {
  limit = on ? { lookup } : null;
}

/** null, or the reason why the suite does not send a request to this URL object. */
export async function refusedDestination(url) {
  if (limit === null || await resolvesToPublic(url.hostname, limit.lookup ? { lookup: limit.lookup } : {})) return null;
  return 'The home is public, and this address is of a private network or of this computer. The suite did not send the request.';
}
