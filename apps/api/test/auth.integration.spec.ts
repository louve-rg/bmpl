/**
 * Authentication workflow — integration against real PostgreSQL.
 * Covers: registration, automatic Customer role, argon2id hashing, duplicate +
 * invalid rejection, email verification (via dev mailbox), login, refresh-token
 * rotation, refresh-token reuse rejection, logout + revocation, password reset.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, cookieValue, resetDb, seedRoles, type TestContext } from './helpers';

let ctx: TestContext;
const tokenFromBody = (body: string) => /token=([A-Za-z0-9_-]+)/.exec(body)?.[1];

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
});
afterAll(async () => {
  await ctx.app.close();
});

describe('registration', () => {
  const email = 'auth_reg@example.bz';

  it('registers a customer, auto-grants CUSTOMER, and stores an argon2id hash', async () => {
    const res = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'CustomerPass123', firstName: 'Reg', lastName: 'User', acceptedTerms: true });
    expect(res.status).toBe(201);
    expect(cookiesOf(res).some((c) => c.startsWith('access_token='))).toBe(true);

    const user = await ctx.prisma.user.findUniqueOrThrow({
      where: { email },
      include: { roles: true },
    });
    expect(user.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(user.status).toBe('ACTIVE');
    const customer = user.roles.find((r) => r.roleCode === 'CUSTOMER');
    expect(customer?.status).toBe('APPROVED');
  });

  it('rejects duplicate email registration', async () => {
    const res = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'CustomerPass123', firstName: 'Reg', lastName: 'User', acceptedTerms: true });
    expect(res.status).toBe(400);
  });

  it('rejects invalid registration data (weak password, missing terms)', async () => {
    const weak = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email: 'weak@example.bz', password: 'short', firstName: 'A', lastName: 'B', acceptedTerms: true });
    expect(weak.status).toBe(400);

    const noTerms = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email: 'noterms@example.bz', password: 'CustomerPass123', firstName: 'A', lastName: 'B' });
    expect(noTerms.status).toBe(400);
  });

  it('ignores injected privileged fields (mass-assignment protection)', async () => {
    const res = await request(ctx.server).post('/api/auth/register').send({
      email: 'inject@example.bz',
      password: 'CustomerPass123',
      firstName: 'In',
      lastName: 'Ject',
      acceptedTerms: true,
      status: 'SUSPENDED',
      activeRoleCode: 'SUPER_ADMIN',
      roles: [{ roleCode: 'ADMIN', status: 'APPROVED' }],
    });
    expect(res.status).toBe(201);
    const user = await ctx.prisma.user.findUniqueOrThrow({
      where: { email: 'inject@example.bz' },
      include: { roles: true },
    });
    expect(user.status).toBe('ACTIVE');
    expect(user.roles.map((r) => r.roleCode).sort()).toEqual(['CUSTOMER']);
  });
});

describe('email verification', () => {
  it('verifies via the token delivered to the (dev) inbox', async () => {
    const email = 'verify@example.bz';
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'CustomerPass123', firstName: 'V', lastName: 'E', acceptedTerms: true });

    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email });
    expect(inbox.status).toBe(200);
    const token = tokenFromBody(inbox.body.body);
    expect(token).toBeTruthy();

    const verify = await request(ctx.server).post('/api/auth/verify-email').send({ token });
    expect(verify.status).toBe(201);
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.emailVerifiedAt).not.toBeNull();

    // A reused verification token is rejected.
    const again = await request(ctx.server).post('/api/auth/verify-email').send({ token });
    expect(again.status).toBe(400);
  });
});

describe('resending a verification email', () => {
  // Until now this endpoint had no consumer and no tests — the weakest kind of
  // surface. The web app is gaining a "resend" button; these are the properties
  // that button depends on, pinned before it ships.
  const resend = (email: string) => request(ctx.server).post('/api/auth/resend-verification').send({ email });

  it('issues a fresh token, and the fresh token verifies the account', async () => {
    const email = 'resend_fresh@example.bz';
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: 'CustomerPass123', firstName: 'R', lastName: 'F', acceptedTerms: true });
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });

    const r = await resend(email);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ ok: true });
    // Registration's token plus the resent one — each single-use, both live.
    expect(await ctx.prisma.emailVerificationToken.count({ where: { userId: user.id } })).toBe(2);

    // The email the user would actually receive carries a working link.
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email });
    expect(inbox.status).toBe(200);
    const token = tokenFromBody(inbox.body.body);
    expect(token).toBeTruthy();
    expect((await request(ctx.server).post('/api/auth/verify-email').send({ token })).status).toBe(201);
    expect((await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).emailVerifiedAt).not.toBeNull();
  });

  it('answers identically for unknown, unverified and already-verified addresses — the enumeration shape', async () => {
    // The SECURITY PROPERTY, not just the status code: from the outside, an
    // address that exists must be indistinguishable from one that does not.
    // A future refactor that returns a helpful "no such account" — or even a
    // different body for the already-verified case — breaks this silently.
    const unverified = 'resend_shape_a@example.bz';
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email: unverified, password: 'CustomerPass123', firstName: 'S', lastName: 'A', acceptedTerms: true });

    const verifiedEmail = 'resend_shape_b@example.bz';
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email: verifiedEmail, password: 'CustomerPass123', firstName: 'S', lastName: 'B', acceptedTerms: true });
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: verifiedEmail });
    await request(ctx.server).post('/api/auth/verify-email').send({ token: tokenFromBody(inbox.body.body) });

    // Unknown address: same answer, and NOTHING created.
    const tokensBefore = await ctx.prisma.emailVerificationToken.count();
    const unknown = await resend('resend_shape_nobody@example.bz');
    expect(await ctx.prisma.emailVerificationToken.count()).toBe(tokensBefore);

    // Real unverified address: same answer, one token quietly issued.
    const known = await resend(unverified);
    expect(await ctx.prisma.emailVerificationToken.count()).toBe(tokensBefore + 1);

    // Already-verified address: same answer, nothing issued.
    const done = await resend(verifiedEmail);
    expect(await ctx.prisma.emailVerificationToken.count()).toBe(tokensBefore + 1);

    // The three responses are indistinguishable — status AND body.
    expect(unknown.status).toBe(known.status);
    expect(done.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(done.body).toEqual(known.body);
  });
});

describe('login, refresh rotation, reuse rejection, logout', () => {
  const email = 'session@example.bz';
  const password = 'CustomerPass123';

  beforeAll(async () => {
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password, firstName: 'S', lastName: 'N', acceptedTerms: true });
  });

  it('logs in and returns auth cookies', async () => {
    const res = await request(ctx.server).post('/api/auth/login').send({ email, password });
    expect(res.status).toBe(201);
    expect(cookieValue(cookiesOf(res), 'access_token')).toBeTruthy();
  });

  it('rotates the refresh token and rejects reuse of the old one', async () => {
    const login = await request(ctx.server).post('/api/auth/login').send({ email, password });
    const firstRefresh = cookieValue(cookiesOf(login), 'refresh_token')!;
    expect(firstRefresh).toBeTruthy();

    const rotate = await request(ctx.server)
      .post('/api/auth/refresh')
      .set('Cookie', [`refresh_token=${firstRefresh}`]);
    expect(rotate.status).toBe(201);
    const secondRefresh = cookieValue(cookiesOf(rotate), 'refresh_token')!;
    expect(secondRefresh).toBeTruthy();
    expect(secondRefresh).not.toBe(firstRefresh); // rotated

    // Reusing the ORIGINAL refresh token must now fail.
    const reuse = await request(ctx.server)
      .post('/api/auth/refresh')
      .set('Cookie', [`refresh_token=${firstRefresh}`]);
    expect(reuse.status).toBe(401);
  });

  /**
   * WEB-FALSE-SESSION-EXPIRED (god, 2026-11-23): apps/web/lib/api.ts keys on
   * this EXACT message to tell "this visitor never had a session" apart from
   * "a real session just died" -- the only distinguishing signal available to
   * a client holding nothing but httpOnly cookies. Rewording this string (a
   * typo fix, a friendlier tone, a translation) silently reintroduces the
   * production bug it fixed: every anonymous visitor shown "Your session
   * expired" on a page they never signed into. The web-side tests stub this
   * same string themselves, so they cannot catch a server-side rename --
   * this is the one test that actually guards the real contract.
   */
  it('a refresh call with no cookie at all fails with the exact message apps/web/lib/api.ts keys on', async () => {
    const res = await request(ctx.server).post('/api/auth/refresh').send({});
    expect(res.status).toBe(401);
    expect(res.body.message).toBe('No refresh token provided.');
  });

  it('logs out and revokes the session (access token no longer works)', async () => {
    const login = await request(ctx.server).post('/api/auth/login').send({ email, password });
    const cookies = cookiesOf(login);
    const access = cookieValue(cookies, 'access_token')!;

    const me = await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${access}`]);
    expect(me.status).toBe(200);

    const logout = await request(ctx.server).post('/api/auth/logout').set('Cookie', cookies);
    expect(logout.status).toBe(201);

    // Same (still time-valid) access token is now rejected because the session is revoked.
    const after = await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${access}`]);
    expect(after.status).toBe(401);
  });
});

/**
 * MDF-1042: `bml_hint` is a non-HttpOnly marker apps/web reads before firing
 * nav-level calls (cart badge, saved count/hearts, recommendations) so an
 * anonymous visitor's browser never fires them at all, rather than firing
 * and getting a guaranteed 401. It carries no user data and is never an
 * authorization signal — every assertion here is about whether/when the
 * cookie is issued, never about what it is allowed to grant.
 */
describe('session hint cookie (bml_hint, MDF-1042)', () => {
  const password = 'CustomerPass123';

  it('register, login and refresh all set it; logout clears it', async () => {
    const email = 'hint-lifecycle@example.bz';
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password, firstName: 'H', lastName: 'L', acceptedTerms: true });
    const regCookies = cookiesOf(reg);
    expect(cookieValue(regCookies, 'bml_hint')).toBe('1');
    // Must be readable by client JS — unlike access_token/refresh_token, it
    // cannot be HttpOnly or the browser guard it exists for could never see it.
    const hintSetCookie = regCookies.find((c) => c.startsWith('bml_hint='));
    expect(hintSetCookie).toBeTruthy();
    expect(/HttpOnly/i.test(hintSetCookie!)).toBe(false);

    const login = await request(ctx.server).post('/api/auth/login').send({ email, password });
    const loginCookies = cookiesOf(login);
    expect(cookieValue(loginCookies, 'bml_hint')).toBe('1');

    const refreshToken = cookieValue(loginCookies, 'refresh_token')!;
    const refresh = await request(ctx.server)
      .post('/api/auth/refresh')
      .set('Cookie', [`refresh_token=${refreshToken}`]);
    expect(cookieValue(cookiesOf(refresh), 'bml_hint')).toBe('1');

    const logout = await request(ctx.server).post('/api/auth/logout').set('Cookie', loginCookies);
    const cleared = cookiesOf(logout);
    expect(cleared.some((c) => c.startsWith('bml_hint='))).toBe(true);
    expect(cookieValue(cleared, 'bml_hint')).toBeUndefined(); // empty value == cleared
  });

  it('self-heals: a valid session with no hint cookie gets one issued on its next authenticated request', async () => {
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email: 'hint-selfheal@example.bz', password, firstName: 'H', lastName: 'S', acceptedTerms: true });
    const access = cookieValue(cookiesOf(reg), 'access_token')!;

    // Send ONLY the access token, deliberately omitting bml_hint — simulating
    // a session whose hint cookie was lost, or one that predates this cookie.
    const me = await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${access}`]);
    expect(me.status).toBe(200);
    expect(cookieValue(cookiesOf(me), 'bml_hint')).toBe('1');
  });

  it('does not re-set the hint cookie on a request that already carries the correct one', async () => {
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email: 'hint-noresend@example.bz', password, firstName: 'H', lastName: 'R', acceptedTerms: true });
    const access = cookieValue(cookiesOf(reg), 'access_token')!;

    const me = await request(ctx.server)
      .get('/api/me')
      .set('Cookie', [`access_token=${access}`, 'bml_hint=1']);
    expect(me.status).toBe(200);
    expect(cookiesOf(me).some((c) => c.startsWith('bml_hint='))).toBe(false);
  });

  it('is never issued to an anonymous (unauthenticated) request', async () => {
    const res = await request(ctx.server).get('/api/me');
    expect(res.status).toBe(401);
    expect(cookiesOf(res).some((c) => c.startsWith('bml_hint='))).toBe(false);
  });
});

describe('password reset', () => {
  it('resets the password; old password fails, new password works', async () => {
    const email = 'reset@example.bz';
    const oldPassword = 'OldPass12345';
    const newPassword = 'NewPass67890';
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password: oldPassword, firstName: 'R', lastName: 'P', acceptedTerms: true });

    await request(ctx.server).post('/api/auth/forgot-password').send({ email });
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email });
    const token = tokenFromBody(inbox.body.body);
    expect(token).toBeTruthy();

    const reset = await request(ctx.server)
      .post('/api/auth/reset-password')
      .send({ token, password: newPassword });
    expect(reset.status).toBe(201);

    const oldLogin = await request(ctx.server).post('/api/auth/login').send({ email, password: oldPassword });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(ctx.server).post('/api/auth/login').send({ email, password: newPassword });
    expect(newLogin.status).toBe(201);
  });

  /** Register a user and get back a live reset token for them. */
  async function issueResetToken(email: string, password = 'StartPass12345') {
    await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password, firstName: 'R', lastName: 'P', acceptedTerms: true });
    await request(ctx.server).post('/api/auth/forgot-password').send({ email });
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email });
    const token = tokenFromBody(inbox.body.body);
    expect(token).toBeTruthy();
    return token as string;
  }

  it('will not spend the same reset link twice', async () => {
    const email = 'reset-once@example.bz';
    const token = await issueResetToken(email);

    const first = await request(ctx.server)
      .post('/api/auth/reset-password')
      .send({ token, password: 'FirstNew12345' });
    expect(first.status).toBe(201);

    // The same link again, as it would be if the mail were forwarded, the page
    // refreshed, or the link found later in an inbox.
    const second = await request(ctx.server)
      .post('/api/auth/reset-password')
      .send({ token, password: 'AttackerPass12345' });
    expect(second.status).toBe(400);

    // The second attempt must not have moved the password.
    const stillFirst = await request(ctx.server)
      .post('/api/auth/login')
      .send({ email, password: 'FirstNew12345' });
    expect(stillFirst.status).toBe(201);
    const attacker = await request(ctx.server)
      .post('/api/auth/login')
      .send({ email, password: 'AttackerPass12345' });
    expect(attacker.status).toBe(401);
  });

  // Honest scope: this guards the invariant, it does not demonstrate the race.
  // It passes against the pre-fix code too — two supertest requests fired
  // together did not reliably interleave their pre-transaction reads here, so
  // the window this asserts against is one the harness could not open on
  // demand. Treat a failure as a real regression; do not treat the pass as
  // evidence that concurrent reset is exercised.
  it('lets only one of two simultaneous uses of a link win', async () => {
    const email = 'reset-race@example.bz';
    const token = await issueResetToken(email);

    const [a, b] = await Promise.all([
      request(ctx.server).post('/api/auth/reset-password').send({ token, password: 'RacerAAA12345' }),
      request(ctx.server).post('/api/auth/reset-password').send({ token, password: 'RacerBBB12345' }),
    ]);

    const codes = [a.status, b.status].sort();
    expect(codes).toEqual([201, 400]);

    // Exactly one password works, and it is the one whose request succeeded.
    const winner = a.status === 201 ? 'RacerAAA12345' : 'RacerBBB12345';
    const loser = a.status === 201 ? 'RacerBBB12345' : 'RacerAAA12345';
    expect((await request(ctx.server).post('/api/auth/login').send({ email, password: winner })).status).toBe(201);
    expect((await request(ctx.server).post('/api/auth/login').send({ email, password: loser })).status).toBe(401);
  });

  it('rejects a reset link that has expired', async () => {
    const email = 'reset-stale@example.bz';
    const token = await issueResetToken(email, 'StalePass12345');

    // Age the token rather than waiting out the real TTL.
    await ctx.prisma.passwordResetToken.updateMany({
      where: { user: { email } },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const res = await request(ctx.server)
      .post('/api/auth/reset-password')
      .send({ token, password: 'TooLate12345' });
    expect(res.status).toBe(400);
    expect((await request(ctx.server).post('/api/auth/login').send({ email, password: 'StalePass12345' })).status).toBe(201);
  });

  it('signs out everywhere when the password is reset', async () => {
    const email = 'reset-sessions@example.bz';
    const password = 'SessionPass12345';
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password, firstName: 'S', lastName: 'R', acceptedTerms: true });
    const access = cookieValue(cookiesOf(reg), 'access_token')!;
    expect((await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${access}`])).status).toBe(200);

    await request(ctx.server).post('/api/auth/forgot-password').send({ email });
    const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email });
    const token = tokenFromBody(inbox.body.body);
    const reset = await request(ctx.server)
      .post('/api/auth/reset-password')
      .send({ token, password: 'RotatedPass12345' });
    expect(reset.status).toBe(201);

    // A still time-valid access token must stop working, because the reset
    // revoked every session behind it.
    const after = await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${access}`]);
    expect(after.status).toBe(401);
  });
});

describe('change password', () => {
  /** Register a fresh user and return their login cookies. */
  async function registerAndLogin(email: string, password: string) {
    const reg = await request(ctx.server)
      .post('/api/auth/register')
      .send({ email, password, firstName: 'C', lastName: 'P', acceptedTerms: true });
    return cookiesOf(reg);
  }

  it('changes the password when the current password is correct', async () => {
    const email = 'change-ok@example.bz';
    const oldPassword = 'OldPass12345';
    const newPassword = 'NewPass67890';
    const cookies = await registerAndLogin(email, oldPassword);

    const res = await request(ctx.server)
      .post('/api/auth/change-password')
      .set('Cookie', cookies)
      .send({ currentPassword: oldPassword, newPassword });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });

    expect((await request(ctx.server).post('/api/auth/login').send({ email, password: oldPassword })).status).toBe(401);
    expect((await request(ctx.server).post('/api/auth/login').send({ email, password: newPassword })).status).toBe(201);

    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
    const log = await ctx.prisma.auditLog.findFirst({
      where: { action: 'PASSWORD_CHANGED', targetUserId: user.id },
    });
    expect(log).toBeTruthy();
    expect(log?.actorId).toBe(user.id);
  });

  it('rejects a wrong current password with a distinct, accurate failure — and changes nothing', async () => {
    const email = 'change-wrong-current@example.bz';
    const password = 'RealPass12345';
    const cookies = await registerAndLogin(email, password);

    const res = await request(ctx.server)
      .post('/api/auth/change-password')
      .set('Cookie', cookies)
      .send({ currentPassword: 'TotallyWrong999', newPassword: 'WouldBeNew12345' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Current password is incorrect.');

    // Shape differs from the weak-new-password rejection below (own test) —
    // this one is a plain message, not the Zod { message, errors[] } shape.
    expect(res.body.errors).toBeUndefined();

    expect((await request(ctx.server).post('/api/auth/login').send({ email, password })).status).toBe(201);
  });

  it('rejects a weak new password before ever checking the current one', async () => {
    const email = 'change-weak-new@example.bz';
    const password = 'RealPass12345';
    const cookies = await registerAndLogin(email, password);

    const res = await request(ctx.server)
      .post('/api/auth/change-password')
      .set('Cookie', cookies)
      .send({ currentPassword: password, newPassword: 'short' });
    expect(res.status).toBe(400);
    // The Zod validation-pipe shape, distinct from the wrong-current-password
    // message above — proves this failed on the NEW password's own rules.
    expect(Array.isArray(res.body.errors)).toBe(true);
    expect(res.body.errors.some((e: { path: string }) => e.path === 'newPassword')).toBe(true);

    expect((await request(ctx.server).post('/api/auth/login').send({ email, password })).status).toBe(201);
  });

  it('requires authentication', async () => {
    const res = await request(ctx.server)
      .post('/api/auth/change-password')
      .send({ currentPassword: 'whatever12345', newPassword: 'AnotherOne12345' });
    expect(res.status).toBe(401);
  });

  it('signs out everywhere, including the session that made the change itself', async () => {
    const email = 'change-sessions@example.bz';
    const oldPassword = 'OldPass12345';
    const newPassword = 'NewPass67890';
    const cookies = await registerAndLogin(email, oldPassword);
    const access = cookieValue(cookies, 'access_token')!;

    // A SECOND, independent session for the same user — logging in again.
    const secondLogin = await request(ctx.server).post('/api/auth/login').send({ email, password: oldPassword });
    const secondAccess = cookieValue(cookiesOf(secondLogin), 'access_token')!;
    expect((await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${secondAccess}`])).status).toBe(200);

    const change = await request(ctx.server)
      .post('/api/auth/change-password')
      .set('Cookie', cookies)
      .send({ currentPassword: oldPassword, newPassword });
    expect(change.status).toBe(201);

    // The cookies the change-password response itself sent back clear the
    // now-dead access token (web client stops offering it on the next call).
    // A CLEARED cookie has an empty value, which cookieValue's `[^;]+` never
    // matches — so "undefined" here is itself the assertion, not a skipped one.
    const cleared = cookiesOf(change);
    expect(cleared.some((c) => c.startsWith('access_token='))).toBe(true);
    expect(cookieValue(cleared, 'access_token')).toBeUndefined();

    // The session that MADE the change is dead too, not just other sessions.
    const afterSelf = await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${access}`]);
    expect(afterSelf.status).toBe(401);
    // The unrelated second session is dead as well.
    const afterOther = await request(ctx.server).get('/api/me').set('Cookie', [`access_token=${secondAccess}`]);
    expect(afterOther.status).toBe(401);
  });
});
