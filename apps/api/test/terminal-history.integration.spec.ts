/**
 * MDF-701 (TERM-HISTORY): the owner's required "Shipment lookup, tracking,
 * and history" section had no third leg anywhere in the product —
 * `terminalQueue`/`terminalInbound`/`terminalOutbound`/`terminalCustody`
 * all answer "what needs my attention right now", and `lookupForTerminal`
 * only ever answers for one reference at a time. `GET terminal/history` is
 * the missing past-shipments list, scoped to the locations the caller is
 * actually authorized for — same hub-touch predicate `lookupForTerminal`
 * already uses, same cursor-pagination shape `NotificationsService.
 * listForUser` already established.
 *
 * MANAGER-only: `TerminalService.myStaff`'s own doc comment already names
 * "history/reporting" as one of the owner's MANAGER-only capabilities,
 * alongside "staff view" (`GET terminal/staff`, proven MANAGER-only by
 * terminal-role.integration.spec.ts). This file does not re-prove the
 * role-gate mechanism itself — `assertActiveMemberRole` is the exact same
 * function `/staff` already exercises for OPERATOR-refused/no-membership,
 * and re-testing an unchanged function through a second call site would
 * not exercise anything `/staff`'s own suite hasn't already proven.
 *
 * The three scoping cases below are the actual point, same discipline as
 * TERM-3/TERM-5/TERM-8 before it: a shipment at a location the caller was
 * not granted must not appear in the list at all — not merely be refused
 * if they try to act on it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { bootApp, cookiesOf, resetDb, seedRoles, seedSuperAdmin, type TestContext } from './helpers';

let ctx: TestContext;
let admin: string[];
let seq = 0;
const uniq = () => `${(seq += 1).toString(36)}${Date.now().toString(36)}`;

const get = (c: string[], p: string) => request(ctx.server).get(`/api/${p}`).set('Cookie', c);
const post = (c: string[], p: string, b: object = {}) => request(ctx.server).post(`/api/${p}`).set('Cookie', c).send(b);

async function registerUser(email: string) {
  const reg = await request(ctx.server)
    .post('/api/auth/register')
    .send({ email, password: 'CustomerPass123', firstName: 'C', lastName: 'U', acceptedTerms: true });
  expect(reg.status).toBe(201);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookies: cookiesOf(reg), userId: user.id };
}

const tokenFromBody = (body: string) => /token=([A-Za-z0-9_-]+)/.exec(body)?.[1];
async function readLastEmailLinkToken(toEmail: string): Promise<string> {
  const inbox = await request(ctx.server).get('/api/dev/emails/latest').query({ email: toEmail });
  expect(inbox.status).toBe(200);
  const token = tokenFromBody(inbox.body.body);
  if (!token) throw new Error(`No token found in email to ${toEmail}: ${JSON.stringify(inbox.body)}`);
  return token;
}

/** Same invite+accept shape terminal-role.integration.spec.ts uses,
 *  duplicated here per this suite's own convention. */
async function inviteAndAccept(companyId: string, locationIds: string[], memberRole: 'MANAGER' | 'OPERATOR') {
  const email = `member_${uniq()}@example.com`;
  await post(admin, `admin/terminal/companies/${companyId}/invites`, { email, memberRole, locationIds });
  const token = await readLastEmailLinkToken(email);
  await request(ctx.server).post('/api/terminal/invites/accept').send({ token, password: 'MemberPass123', firstName: 'M', lastName: 'E' });
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { email } });
  const cookies = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email, password: 'MemberPass123' }));
  return { email, userId: user.id, cookies };
}

/** Fresh two-hub water-taxi network, unique per call — same shape every
 *  other terminal spec file in this suite uses (unique city names too, not
 *  just hub codes, so the planner cannot cross-route two tests' networks). */
async function makeNetwork() {
  const tag = uniq().slice(-9);
  const originCity = `SP ${tag}`;
  const destinationCity = `BC ${tag}`;
  const origin = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}O`, name: `San Pedro Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: originCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1500,
  });
  const destination = await post(admin, 'admin/logistics/hubs', {
    code: `${tag}D`, name: `Belize City Water Taxi ${tag}`, type: 'WATER_TAXI_TERMINAL',
    district: 'BELIZE', city: destinationCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1000,
  });
  expect(origin.status).toBe(201);
  expect(destination.status).toBe(201);
  const route = await post(admin, 'admin/logistics/routes', {
    originHubId: origin.body.id, destinationHubId: destination.body.id, mode: 'SEA',
    durationMinutes: 90, priceMinor: 3000, carrierName: 'UAT Water Taxi',
  });
  expect(route.status).toBe(201);
  return { originHubId: origin.body.id as string, destinationHubId: destination.body.id as string, originCity, destinationCity };
}

async function fundedSender() {
  const { cookies, userId } = await registerUser(`sender_${uniq()}@example.com`);
  await post(admin, 'admin/wallet/test-credit', { userId, amountMinor: 100_000, reason: 'TERM-HISTORY test fixture.' });
  return cookies;
}

async function bookDoorToDoor(cookies: string[], net: { originCity: string; destinationCity: string }, description: string) {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_DOOR',
    origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { district: 'BELIZE', city: net.destinationCity, address: '2 Albert Street', name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description,
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

/** Touches ONLY the destination hub — no origin-hub leg at all. */
async function bookDoorToHub(cookies: string[], net: { originCity: string; destinationHubId: string }, description: string) {
  const r = await post(cookies, 'shipping', {
    service: 'DOOR_TO_HUB',
    origin: { district: 'BELIZE', city: net.originCity, address: '10 Barrier Reef Drive', name: 'Sender', phone: '501-2223333' },
    destination: { hubId: net.destinationHubId, name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description,
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

/** Same network, booked HUB_TO_HUB instead of DOOR_TO_DOOR — no FIRST_MILE
 *  leg, so AWAITING_PICKUP means the opposite real-world thing. */
async function bookHubToHub(cookies: string[], net: { originHubId: string; destinationHubId: string }, description: string) {
  const r = await post(cookies, 'shipping', {
    service: 'HUB_TO_HUB',
    origin: { hubId: net.originHubId, name: 'Sender', phone: '501-2223333' },
    destination: { hubId: net.destinationHubId, name: 'Recipient', phone: '501-4445555' },
    preferredMode: 'SEA',
    description,
    payWithWallet: true,
  });
  expect(r.status).toBe(201);
  return r.body;
}

async function makeCompany(businessName: string) {
  return (await post(admin, 'admin/terminal/companies', { businessName, contactEmail: `${businessName.toLowerCase().replace(/\s+/g, '')}_${uniq()}@example.com` })).body;
}

async function addLocation(companyId: string, hubId: string) {
  return (await post(admin, `admin/terminal/companies/${companyId}/locations`, { hubId })).body;
}

beforeAll(async () => {
  ctx = await bootApp();
  await resetDb(ctx.prisma);
  await seedRoles(ctx.prisma);
  const a = await seedSuperAdmin(ctx.prisma);
  admin = cookiesOf(await request(ctx.server).post('/api/auth/login').send({ email: a.email, password: a.password }));
});

afterAll(async () => {
  await ctx.app.close();
});

describe('MDF-701 (TERM-HISTORY): GET /terminal/history', () => {
  it('a MANAGER sees their own granted location\'s past shipments, newest first, cursor-paginated', async () => {
    const net = await makeNetwork();
    const company = await makeCompany(`History Co ${uniq()}`);
    const loc = await addLocation(company.id, net.originHubId);
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');

    const older = await bookDoorToDoor(await fundedSender(), net, 'First parcel');
    const newer = await bookDoorToDoor(await fundedSender(), net, 'Second parcel');

    const page1 = await get(manager.cookies, 'terminal/history?limit=1');
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].shipmentId).toBe(newer.id); // newest first
    expect(page1.body.items[0].reference).toBe(newer.reference);
    expect(page1.body.items[0].touchedHubs).toHaveLength(1);
    expect(page1.body.items[0].touchedHubs[0]).toMatch(/^San Pedro Water Taxi /);
    expect(page1.body.nextCursor).toBe(newer.id);

    const page2 = await get(manager.cookies, `terminal/history?limit=1&cursor=${page1.body.nextCursor}`);
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].shipmentId).toBe(older.id);
    expect(page2.body.nextCursor).toBeNull(); // exactly two shipments exist for this hub

    // Fact-only shape: no pin/code/token, no contact detail.
    const bodyText = JSON.stringify(page1.body) + JSON.stringify(page2.body);
    expect(bodyText).not.toContain('501-2223333');
    expect(bodyText).not.toContain('501-4445555');
    expect(bodyText.toLowerCase()).not.toMatch(/pin|token/);
  });

  it('a MANAGER of a different company sees none of another company\'s history', async () => {
    const netA = await makeNetwork();
    const companyA = await makeCompany(`Owner Co ${uniq()}`);
    await addLocation(companyA.id, netA.originHubId);
    await bookDoorToDoor(await fundedSender(), netA, 'Belongs to company A');

    const netB = await makeNetwork();
    const companyB = await makeCompany(`Outsider Co ${uniq()}`);
    const locB = await addLocation(companyB.id, netB.originHubId);
    const managerB = await inviteAndAccept(companyB.id, [locB.id], 'MANAGER');

    const res = await get(managerB.cookies, 'terminal/history');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(0);
  });

  it('a MANAGER sees nothing for a second location of their OWN company they were not granted', async () => {
    const net = await makeNetwork();
    const company = await makeCompany(`Split Co ${uniq()}`);
    const locGranted = await addLocation(company.id, net.originHubId);
    await addLocation(company.id, net.destinationHubId); // same company, second location — never granted below
    const manager = await inviteAndAccept(company.id, [locGranted.id], 'MANAGER');

    // Touches ONLY the ungranted hub. A THIRD hub, routed only to the
    // ungranted one, is required to get this right:
    //   - Picking up from the GRANTED hub's own city would route the
    //     FIRST_MILE leg straight to the granted hub before line-hauling on
    //     — a real touch, correctly surfaced (this was an earlier, wrong
    //     version of this fixture, caught by the CI failure it produced).
    //   - Picking up from the UNGRANTED hub's own city collapses origin and
    //     destination onto the SAME hub, which planRoute (packages/shared/
    //     src/route-planner.ts:241-248) refuses outright as LOCAL_DELIVERY
    //     ("no transport leg is needed") — not a usable fixture either.
    const tag = uniq().slice(-9);
    const thirdCity = `TH ${tag}`;
    const third = await post(admin, 'admin/logistics/hubs', {
      code: `${tag}T`, name: `Third Hub ${tag}`, type: 'WATER_TAXI_TERMINAL',
      district: 'BELIZE', city: thirdCity, modes: ['LAND', 'SEA'], courierFeeMinor: 1200,
    });
    expect(third.status).toBe(201);
    const thirdRoute = await post(admin, 'admin/logistics/routes', {
      originHubId: third.body.id, destinationHubId: net.destinationHubId, mode: 'SEA',
      durationMinutes: 60, priceMinor: 2000, carrierName: 'UAT Water Taxi',
    });
    expect(thirdRoute.status).toBe(201);
    const ungranted = await bookDoorToHub(await fundedSender(), { originCity: thirdCity, destinationHubId: net.destinationHubId }, 'At the hub I do not hold');

    const res = await get(manager.cookies, 'terminal/history');
    expect(res.status).toBe(200);
    expect(res.body.items.map((i: { shipmentId: string }) => i.shipmentId)).not.toContain(ungranted.id);
    expect(res.body.items).toHaveLength(0);
  });

  /** ROLE-AUTHZ-VERDICT: MANAGER-only history must not widen to a company where the caller is only an OPERATOR. */
  it('a user who is MANAGER at one company and only OPERATOR at another sees history of the first only', async () => {
    const netA = await makeNetwork();
    const companyA = await makeCompany(`Managed Co ${uniq()}`);
    const locA = await addLocation(companyA.id, netA.originHubId);
    const user = await inviteAndAccept(companyA.id, [locA.id], 'MANAGER');
    const mine = await bookDoorToDoor(await fundedSender(), netA, 'Managed company parcel');

    const netB = await makeNetwork();
    const companyB = await makeCompany(`Operated Co ${uniq()}`);
    const locB = await addLocation(companyB.id, netB.originHubId);
    const member = await ctx.prisma.terminalCompanyMember.create({ data: { terminalCompanyId: companyB.id, userId: user.userId, memberRole: 'OPERATOR', status: 'ACTIVE' } });
    await ctx.prisma.terminalCompanyMemberLocation.create({ data: { memberId: member.id, locationId: locB.id } });
    const theirs = await bookDoorToDoor(await fundedSender(), netB, 'Operator-only company parcel');

    const res = await get(user.cookies, 'terminal/history');
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i: { shipmentId: string }) => i.shipmentId);
    expect(ids).toContain(mine.id);
    expect(ids).not.toContain(theirs.id);
    // as an OPERATOR the same user still works company B's queue (capability preserved)
    expect((await get(user.cookies, 'terminal/queue')).status).toBe(200);
  });

  /**
   * P2-PARITY-API: same contradiction as the Lookup tab's own test
   * (terminal-lookup.integration.spec.ts) — AWAITING_PICKUP means two
   * opposite things depending on `service`, and this endpoint used to
   * select neither `service` nor the label. Both a door-service and a
   * hub-service booking in one test, same raw status, so a regression
   * collapsing the two labels back together fails here.
   */
  it('history rows label AWAITING_PICKUP correctly for both a door service and a hub service', async () => {
    const net = await makeNetwork();
    const company = await makeCompany(`Parity Co ${uniq()}`);
    const loc = await addLocation(company.id, net.originHubId);
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');

    const door = await bookDoorToDoor(await fundedSender(), net, 'Door parcel');
    const hub = await bookHubToHub(await fundedSender(), net, 'Hub parcel');

    const res = await get(manager.cookies, 'terminal/history?limit=10');
    expect(res.status).toBe(200);
    const doorItem = res.body.items.find((i: { shipmentId: string }) => i.shipmentId === door.id);
    const hubItem = res.body.items.find((i: { shipmentId: string }) => i.shipmentId === hub.id);
    expect(doorItem.status).toBe('AWAITING_PICKUP');
    expect(doorItem.statusLabel).toBe('Waiting to be collected');
    expect(hubItem.status).toBe('AWAITING_PICKUP');
    expect(hubItem.statusLabel).toBe('Awaiting drop-off at the departure terminal');
  });

  it('an OPERATOR is refused, same as GET /terminal/staff', async () => {
    const net = await makeNetwork();
    const company = await makeCompany(`Op Co ${uniq()}`);
    const loc = await addLocation(company.id, net.originHubId);
    const operator = await inviteAndAccept(company.id, [loc.id], 'OPERATOR');

    const res = await get(operator.cookies, 'terminal/history');
    expect(res.status).toBe(403);
    expect(res.body.message).toBe('This action requires the terminal manager role.');
  });
});

describe('MDF-1653-FOLLOWUP-2: tie-safe cursor paging', () => {
  it('a tied createdAt straddling a page boundary is neither skipped nor repeated, and hub scoping still holds', async () => {
    const net = await makeNetwork();
    const company = await makeCompany(`Tie Co ${uniq()}`);
    const loc = await addLocation(company.id, net.originHubId);
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');

    const mine: string[] = [];
    for (let i = 0; i < 6; i += 1) mine.push((await bookDoorToDoor(await fundedSender(), net, `Tie parcel ${i}`)).id);

    const base = Date.now() + 10_000;
    // 3 distinct timestamps, each shared by exactly 2 shipments — with limit=2
    // below, every page boundary lands exactly inside a tied pair.
    for (let i = 0; i < mine.length; i += 1) {
      await ctx.prisma.shipment.update({ where: { id: mine[i] }, data: { createdAt: new Date(base + Math.floor(i / 2) * 1000) } });
    }

    // A shipment at a hub this manager does NOT hold, forced to the exact SAME
    // timestamp as one of the in-scope tied pairs — the strongest proof that the
    // hub-scope filter and the cursor-tiebreak OR are genuinely ANDed, not merged
    // into one OR a shared timestamp alone could satisfy.
    const outsideNet = await makeNetwork();
    const outside = await bookDoorToDoor(await fundedSender(), outsideNet, 'Not this manager\'s hub');
    await ctx.prisma.shipment.update({ where: { id: outside.id }, data: { createdAt: new Date(base + 1000) } });

    const collected: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(manager.cookies, `terminal/history?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      collected.push(...res.body.items.map((i: { shipmentId: string }) => i.shipmentId));
      cursor = res.body.nextCursor ?? null;
      pages += 1;
      expect(pages).toBeLessThan(10); // guard against an infinite loop if nextCursor never terminates
    } while (cursor);

    expect(collected).toHaveLength(6);
    expect(new Set(collected).size).toBe(6); // no repeat
    for (const id of mine) expect(collected).toContain(id); // no skip
    expect(collected).not.toContain(outside.id); // hub scoping holds even at a shared timestamp
  });

  it('a malformed cursor is a 400, not a silent empty page', async () => {
    const net = await makeNetwork();
    const company = await makeCompany(`Badcursor Co ${uniq()}`);
    const loc = await addLocation(company.id, net.originHubId);
    const manager = await inviteAndAccept(company.id, [loc.id], 'MANAGER');
    const res = await get(manager.cookies, 'terminal/history?cursor=not-a-real-shipment-id');
    expect(res.status).toBe(400);
  });
});
