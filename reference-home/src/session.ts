// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// Who is at the home's own pages: the development sign-in for people in a
// browser. It asks what the OAuth sign-in page asks (see
// `Config.oauth.sign_in`) and keeps the answer in a signed cookie on the
// application origin. An access token of an assistant has nothing to do with
// it, and the files origin never looks at it.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isLoopback } from './config.ts';
import type { Config } from './config.ts';
import type { Caller } from './home.ts';

const LIFETIME_S = 12 * 60 * 60;

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/** The pages that the sign-in can send a person back to. Each other value becomes the start page. */
export function safeReturn(value: string | null | undefined): string {
  return typeof value === 'string' && /^\/a\/[a-z0-9]{8,40}(\/data)?(\?version=[A-Za-z0-9._-]{1,64})?$/.test(value) ? value : '/';
}

export class WebSessions {
  /** Whether the person must also type the token of the user they choose. */
  readonly needsToken: boolean;
  private readonly users: Map<string, { caller: Caller; token: Buffer }>;
  private readonly origin: string;
  private readonly secure: boolean;
  private readonly cookie: string;
  private readonly now: () => Date;
  // New at each start, as for the OAuth sign-in: a restart signs everyone out.
  private readonly key = randomBytes(32);
  /** Sessions that ended before their time, with that time. */
  private readonly ended = new Map<string, number>();

  constructor(config: Config, now: () => Date = () => new Date()) {
    this.now = now;
    this.origin = config.public_url;
    this.secure = config.public_url.startsWith('https:');
    // The prefix makes a browser refuse a cookie of this name that a different host set.
    this.cookie = this.secure ? '__Host-pa-session' : 'pa-session';
    this.users = new Map(config.dev_auth.tokens.map(t => [t.user, { caller: { id: t.user, name: t.name, role: t.role }, token: digest(t.token) }]));
    // With OAuth off, the configuration can say "pick" for a home that others can reach. That never counts here.
    const onlyHere = isLoopback(config.public_url) && ['127.0.0.1', '::1', 'localhost'].includes(config.listen.host);
    this.needsToken = config.oauth.sign_in !== 'pick' || !onlyHere;
  }

  people(): Caller[] {
    return [...this.users.values()].map(u => u.caller);
  }

  /** Checks an answer of the sign-in page. Gives the header that signs the person in, or what was wrong. */
  signIn(user: string | null, token: string | null): { cookie: string } | { problem: string } {
    const found = this.users.get(user ?? '');
    if (!found) return { problem: 'Choose who you are.' };
    if (this.needsToken && !timingSafeEqual(digest(token ?? ''), found.token)) return { problem: 'That is not the token of the user you chose.' };
    const end = Math.floor(this.now().getTime() / 1000) + LIFETIME_S;
    const body = Buffer.from(JSON.stringify([found.caller.id, end, randomBytes(12).toString('base64url')])).toString('base64url');
    return { cookie: this.header(`${body}.${this.sign(body)}`, LIFETIME_S) };
  }

  /** Ends the session of a request. Gives the header that removes the cookie. */
  signOut(req: IncomingMessage): string {
    const session = this.read(req);
    const now = this.now().getTime() / 1000;
    for (const [id, end] of this.ended) if (end < now) this.ended.delete(id);
    if (session) this.ended.set(session.id, session.end);
    return this.header('', 0);
  }

  /** The person whose browser sent a request, or null. */
  caller(req: IncomingMessage): Caller | null {
    return this.read(req)?.caller ?? null;
  }

  /**
   * Whether a page of this home sent a POST. The cookie goes with a POST from
   * each page on the same site, and a different port of one computer is the
   * same site, so `SameSite` alone does not answer this.
   */
  isOwnPage(req: IncomingMessage): boolean {
    const site = req.headers['sec-fetch-site'];
    return req.headers.origin === this.origin && (site === undefined || site === 'same-origin');
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(`session:${body}`).digest('base64url');
  }

  private header(value: string, maxAge: number): string {
    // Lax, not Strict: a person opens the address of a private artifact from a link in a message.
    return `${this.cookie}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${this.secure ? '; Secure' : ''}`;
  }

  private read(req: IncomingMessage): { caller: Caller; id: string; end: number } | null {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const at = part.indexOf('=');
      if (part.slice(0, at).trim() !== this.cookie) continue;
      const [body = '', signature = ''] = part.slice(at + 1).trim().split('.');
      const given = Buffer.from(signature);
      const expected = Buffer.from(this.sign(body));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) continue;
      const [user, end, id] = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as [string, number, string];
      const found = this.users.get(user);
      if (found && end * 1000 > this.now().getTime() && !this.ended.has(id)) return { caller: found.caller, id, end };
    }
    return null;
  }
}
