/**
 * AUTH-BEARER-PATH-COVERAGE — until tonight, refresh rotation, logout
 * revocation, suspension and the self-service session endpoints were only
 * ever proven over the COOKIE transport (`auth.integration.spec.ts`,
 * `account-sessions.integration.spec.ts`); the bearer transport (native
 * mobile, `apps/mobile`) shared the exact same service code, but nothing
 * failed if a future change made that stop being true for one transport and
 * not the other. Now that a real mobile client is being built against it,
 * that code-identity argument needs to be a test, not an inference.
 *
 * Every case below is driven once per transport from the SAME table of
 * expectations (`for (const transport of TRANSPORTS)`), reusing one set of
 * helper calls that differ only in how a token travels (cookie vs
 * `Authorization: Bearer`) — so a rule that changes for one transport and not
 * the other fails here, the same reason JOBS-VISIBILITY-PREDICATE exists.
 *
 * One real finding, not a defect: admin suspension and self-deletion both
 * revoke every session at the same time they flip the user's status
 * (`admin.service.ts#suspendUser`, `users.service.ts`'s delete-account path)
 * — so in this codebase as it exists today, a stale bearer/cookie token is
 * always rejected via the session-revoked check (401, "Session is no longer
 * valid.") before the separate per-request `auth.status !== 'ACTIVE'` check
 * (403) is ever reached. That second check is real defense-in-depth, not
 * dead code, but it is not what fires on this path — the test below asserts
 * what actually happens.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, cookieValue, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let adminCookies: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

type Transport = 'cookie' | 'bearer';
const TRANSPORTS: Transport[] = ['cookie', 'bearer'];

interface Tokens {
  access: string;
  refresh: string;
}

/**
 * Registration itself always issues a (cookie) session, regardless of which
 * transport the test is about to exercise via a separate `login()` call —
 * deleted immediately so it never pads a session-count assertion below.
 */
async function registerUser(email: string, password: string) {
  const res = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password, firstName: 'B', lastName: 'P', acceptedTerms: true });
  expect(res.status).toBe(201);
  const userId = (await ctx.prisma.user.findUniqueOrThrow({ where: { email } })).id;
  await ctx.prisma.session.deleteMany({ where: { userId } });
  return userId;
}

/** Logs in over the given transport and returns the raw access + refresh tokens. */
async function login(email: string, password: string, transport: Transport): Promise<Tokens> {
  const res = await request(ctx.server)
    .post('/api/auth/login')
    .send({ email, password, fromMobile: transport === 'bearer' });
  expect(res.status).toBe(201);
  if (transport === 'bearer') {
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();
    return { access: res.body.accessToken, refresh: res.body.refreshToken };
  }
  const cookies = cookiesOf(res);
  return { access: cookieValue(cookies, 'access_token')!, refresh: cookieValue(cookies, 'refresh_token')! };
}

/** The header/cookie a request needs to carry this transport's access token. */
function carrying(transport: Transport, access: string): [string, string] {
  return transport === 'bearer' ? ['Authorization', `Bearer ${access}`] : ['Cookie', `access_token=${access}`];
}

async function callMe(transport: Transport, access: string) {
  const [h, v] = carrying(transport, access);
  return request(ctx.server).get('/api/me').set(h, v);
}

/** Refreshes over the given transport; returns the new pair, or just the status on failure. */
async function doRefresh(transport: Transport, refreshToken: string): Promise<{ status: number; tokens?: Tokens }> {
  const req = request(ctx.server).post('/api/auth/refresh');
  const res =
    transport === 'bearer'
      ? await req.send({ refreshToken })
      : await req.set('Cookie', [`refresh_token=${refreshToken}`]).send({});
  if (res.status !== 201) return { status: res.status };
  if (transport === 'bearer') return { status: res.status, tokens: { access: res.body.accessToken, refresh: res.body.refreshToken } };
  const cookies = cookiesOf(res);
  return { status: res.status, tokens: { access: cookieValue(cookies, 'access_token')!, refresh: cookieValue(cookies, 'refresh_token')! } };
}

async function doLogout(transport: Transport, access: string) {
  const [h, v] = carrying(transport, access);
  return request(ctx.server).post('/api/auth/logout').set(h, v);
}

async function listSessions(transport: Transport, access: string) {
  const [h, v] = carrying(transport, access);
  return request(ctx.server).get('/api/me/sessions').set(h, v);
}

async function revokeSession(transport: Transport, access: string, sessionId: string) {
  const [h, v] = carrying(transport, access);
  return request(ctx.server).delete(`/api/me/sessions/${sessionId}`).set(h, v);
}

async function revokeOthers(transport: Transport, access: string) {
  const [h, v] = carrying(transport, access);
  return request(ctx.server).post('/api/me/sessions/revoke-others').set(h, v);
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const admin = await seedSuperAdmin(ctx.prisma);
  const adminLogin = await request(ctx.server).post('/api/auth/login').send({ email: admin.email, password: admin.password });
  adminCookies = cookiesOf(adminLogin);
});
afterAll(async () => {
  await ctx.app.close();
});

for (const transport of TRANSPORTS) {
  describe(`AUTH-BEARER-PATH-COVERAGE: ${transport} transport`, () => {
    it('rotates the refresh token on use and rejects reuse of the old one (the single-use guarantee)', async () => {
      const email = `bearer_rotate_${transport}_${uniq()}@example.bz`;
      const password = 'BearerPass123';
      await registerUser(email, password);
      const { refresh: first } = await login(email, password, transport);

      const rotated = await doRefresh(transport, first);
      expect(rotated.status).toBe(201);
      expect(rotated.tokens!.refresh).not.toBe(first);

      const reuse = await doRefresh(transport, first);
      expect(reuse.status).toBe(401);
    });

    it("logs out and revokes the session — the access token is refused on its very next use while still time-valid", async () => {
      const email = `bearer_logout_${transport}_${uniq()}@example.bz`;
      const password = 'BearerPass123';
      await registerUser(email, password);
      const { access } = await login(email, password, transport);

      expect((await callMe(transport, access)).status).toBe(200);

      const logout = await doLogout(transport, access);
      expect(logout.status).toBe(201);

      // Same, still time-valid, JWT — rejected because the session row is revoked,
      // not because the signature or expiry changed. Proves the per-request DB
      // check, not merely that the token eventually expires.
      const after = await callMe(transport, access);
      expect(after.status).toBe(401);
      expect(after.body.message).toBe('Session is no longer valid.');
    });

    it("an existing valid token stops working the moment an admin suspends the account — via immediate session revocation, same as logout", async () => {
      const email = `bearer_suspend_${transport}_${uniq()}@example.bz`;
      const password = 'BearerPass123';
      const userId = await registerUser(email, password);
      const { access } = await login(email, password, transport);
      expect((await callMe(transport, access)).status).toBe(200);

      const suspend = await request(ctx.server)
        .post('/api/admin/users/suspend')
        .set('Cookie', adminCookies)
        .send({ userId, reason: 'AUTH-BEARER-PATH-COVERAGE test' });
      expect(suspend.status).toBe(201);

      const after = await callMe(transport, access);
      expect(after.status).toBe(401);
      expect(after.body.message).toBe('Session is no longer valid.');
    });

    it('lists own sessions, revokes one named device without killing the caller, and revoke-others leaves the caller alive', async () => {
      const email = `bearer_sessions_${transport}_${uniq()}@example.bz`;
      const password = 'BearerPass123';
      await registerUser(email, password);
      const caller = await login(email, password, transport);
      const otherDevice = await login(email, password, transport);

      const list = await listSessions(transport, caller.access);
      expect(list.status).toBe(200);
      expect(list.body.sessions).toHaveLength(2);
      const callerRow = list.body.sessions.find((s: { current: boolean }) => s.current);
      const otherRow = list.body.sessions.find((s: { current: boolean }) => !s.current);
      expect(callerRow).toBeTruthy();
      expect(otherRow).toBeTruthy();

      const revokeOther = await revokeSession(transport, caller.access, otherRow.id);
      expect(revokeOther.status).toBe(200);
      expect(revokeOther.body).toEqual({ ok: true });

      // The named device is dead; the caller's own session is untouched.
      expect((await callMe(transport, otherDevice.access)).status).toBe(401);
      expect((await callMe(transport, caller.access)).status).toBe(200);

      // A third device, then "sign out everywhere else": caller survives, the third dies.
      const thirdDevice = await login(email, password, transport);
      const others = await revokeOthers(transport, caller.access);
      expect(others.status).toBe(201);
      expect(others.body.revokedCount).toBe(1);

      expect((await callMe(transport, thirdDevice.access)).status).toBe(401);
      expect((await callMe(transport, caller.access)).status).toBe(200);
    });
  });
}

describe('AUTH-BEARER-PATH-COVERAGE: CsrfGuard exemption is scoped to Bearer, not to the account', () => {
  it('a bearer request from a disallowed Origin and no CSRF header succeeds; the SAME account over a cookie, same conditions, is refused', async () => {
    const email = `bearer_csrf_scope_${uniq()}@example.bz`;
    const password = 'BearerPass123';
    await registerUser(email, password);

    const bearer = await login(email, password, 'bearer');
    const bearerReq = await request(ctx.server)
      .post('/api/me/sessions/revoke-others')
      .set('Authorization', `Bearer ${bearer.access}`)
      .set('Origin', 'http://evil.example.com'); // would be blocked for a cookie client
    expect(bearerReq.status).toBe(201);

    const cookie = await login(email, password, 'cookie');
    const cookieReq = await request(ctx.server)
      .post('/api/me/sessions/revoke-others')
      .set('Cookie', `access_token=${cookie.access}`)
      .set('Origin', 'http://evil.example.com');
    expect(cookieReq.status).toBe(403);
  });
});
