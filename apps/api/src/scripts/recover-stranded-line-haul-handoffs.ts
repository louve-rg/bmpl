/**
 * WS-A-EDWARD-DISPATCH, Cause 1 recovery (owner-authorized, god's directive
 * 2026-11-29: "Develop safe historical-shipment recovery functionality if
 * required. Any recovery mechanism must be authorized, audited, idempotent
 * and preserve existing custody, assignment and financial history.").
 *
 * THE SHAPE THIS CLOSES, exactly as specified, nothing wider:
 *   - leg.kind === 'LINE_HAUL'
 *   - leg.status === 'IN_PROGRESS'
 *   - leg.arrivedAt !== null            (physically at the terminal)
 *   - the immediately-preceding leg (by sequence) is FIRST_MILE, and its
 *     destinationHubId equals this leg's originHubId (the chained pair
 *     EDW-P1/P2, #902, shares a handoff code for)
 *   - leg.handoffPin !== that FIRST_MILE leg's handoffPin  (the pre-#902
 *     shape: seeded independently, never retroactively matched)
 *   - shipment.createdAt is before 2026-11-26T00:00:00Z (#902's merge day,
 *     8e9c6008 — a row created on or after it can never match this shape:
 *     leg creation has shared the code since that commit)
 *
 * NO RAW PIN BACKFILL. The only write this script performs is through the
 * EXISTING, already-audited `ShipmentService.completeLeg` writer — the
 * identical call PR #940 proved an admin can already make by hand, via
 * `revealHandoffPin` then `completeLeg`. This script is that same two-call
 * sequence, run as an authorized system actor rather than a human, for
 * every leg matching the shape above instead of one shipment at a time.
 *
 * The actor is a dedicated, non-human "system" User row (created here,
 * idempotently, by a fixed well-known email — never a usable login: its
 * password hash is a fresh random value this script never stores or
 * prints). Every `AUDIT` row this produces therefore names that account,
 * not a human, satisfying "every action audited with the actor recorded
 * as the script" without weakening any NOT NULL actor-id column this
 * write path touches (`AuditRecord.actorId`, `CustodyEvent.actorUserId`).
 *
 * DRY RUN BY DEFAULT. `run()` with `opts.run` falsy (the CLI default,
 * no flag) only scans and reports — zero writes. Passing `--run` on the
 * command line (or `opts.run: true` when called directly) performs the
 * recovery. There is no separate "apply" step that re-derives the match
 * set — the exact rows reported in dry run are the exact rows acted on.
 *
 * IDEMPOTENT. Once a matched leg's handoff completes, its `status` moves
 * to `COMPLETED` — outside this function's own WHERE clause (`IN_PROGRESS`
 * only) — so a second run finds zero matches among rows this run already
 * fixed, and reports that plainly. Proven by a test that calls `run()`
 * twice.
 */
import type { INestApplicationContext } from '@nestjs/common';
import type { PrismaClient } from '@bmpl/database';
import { hashPassword } from '@bmpl/authentication';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ShipmentService } from '../shipping/shipment.service';

/** #902 (8e9c6008) merged this day — a shipment created on or after it
 *  always seeds a chained LINE_HAUL leg's handoffPin identically to its
 *  preceding FIRST_MILE leg, so it can never match this shape. */
export const EDW_P1_P2_CUTOFF = new Date('2026-11-26T00:00:00.000Z');

/** Never a usable login — nobody stores or learns this account's password;
 *  it exists only so every NOT NULL actor-id column this write path
 *  touches has a real, dedicated, clearly-labelled non-human row to point
 *  at, and so the audit trail for every row this script recovers names
 *  the script, not a person. */
const SYSTEM_ACTOR_EMAIL = 'ws-a-edward-dispatch-recovery@system.internal';

export interface RecoveryReportLine {
  shipmentReference: string;
  lineHaulLegId: string;
  firstMileLegId: string;
  packageCode: string; // the code that travelled with the parcel (FIRST_MILE's own handoffPin)
  storedLineHaulCode: string; // the independently-seeded, pre-#902 value on this leg's own column
  shipmentCreatedAt: Date;
}

export interface RecoveryResult {
  mode: 'DRY_RUN' | 'RUN';
  scannedLineHaulLegsInFlight: number;
  matched: RecoveryReportLine[];
  recovered: string[]; // lineHaulLegId of every leg this run actually completed
}

async function systemActorUserId(prisma: PrismaClient): Promise<string> {
  const existing = await prisma.user.findUnique({ where: { email: SYSTEM_ACTOR_EMAIL }, select: { id: true } });
  if (existing) return existing.id;
  const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
  const created = await prisma.user.create({
    data: {
      email: SYSTEM_ACTOR_EMAIL,
      passwordHash,
      firstName: 'WS-A-Edward-Dispatch',
      lastName: 'Recovery Script',
    },
    select: { id: true },
  });
  return created.id;
}

/** Everything the match needs about one shipment's legs, selected once per
 *  shipment (not per leg) so a multi-LINE_HAUL-leg shipment is scanned in
 *  one round trip rather than N. */
type ShipmentLegsSnapshot = {
  reference: string;
  createdAt: Date;
  legs: { id: string; sequence: number; kind: string; status: string; arrivedAt: Date | null; originHubId: string | null; destinationHubId: string | null; handoffPin: string | null }[];
};

export async function run(app: INestApplicationContext, opts: { run: boolean }): Promise<RecoveryResult> {
  const prisma = app.get(PrismaService);
  const shipments = app.get(ShipmentService);

  const candidates = await prisma.shipmentLeg.findMany({
    where: { kind: 'LINE_HAUL', status: 'IN_PROGRESS', arrivedAt: { not: null } },
    select: {
      id: true,
      shipment: {
        select: {
          reference: true,
          createdAt: true,
          legs: { select: { id: true, sequence: true, kind: true, status: true, arrivedAt: true, originHubId: true, destinationHubId: true, handoffPin: true } },
        },
      },
    },
  });

  const matched: RecoveryReportLine[] = [];
  for (const row of candidates) {
    const s: ShipmentLegsSnapshot = row.shipment;
    if (s.createdAt >= EDW_P1_P2_CUTOFF) continue; // #902 guarantees a shared code from this date forward
    const ordered = [...s.legs].sort((a, b) => a.sequence - b.sequence);
    const leg = ordered.find((l) => l.id === row.id)!;
    const idx = ordered.findIndex((l) => l.id === row.id);
    const prev = idx > 0 ? ordered[idx - 1] : null;
    if (!prev || prev.kind !== 'FIRST_MILE') continue;
    if (prev.destinationHubId == null || prev.destinationHubId !== leg.originHubId) continue;
    if (prev.handoffPin == null || leg.handoffPin == null) continue;
    if (prev.handoffPin === leg.handoffPin) continue; // already matches — not the stranded shape
    matched.push({
      shipmentReference: s.reference,
      lineHaulLegId: leg.id,
      firstMileLegId: prev.id,
      packageCode: prev.handoffPin,
      storedLineHaulCode: leg.handoffPin,
      shipmentCreatedAt: s.createdAt,
    });
  }

  const recovered: string[] = [];
  if (opts.run && matched.length > 0) {
    const actorUserId = await systemActorUserId(prisma);
    for (const m of matched) {
      // The exact two-call sequence PR #940 proved an admin can already run
      // by hand: reveal the LINE_HAUL leg's own stored code, then submit it
      // as a completion. Same authorized, audited, idempotent path either
      // way — only the actor differs.
      const reveal = await shipments.revealHandoffPin(m.lineHaulLegId, { userId: actorUserId });
      await shipments.completeLeg(
        m.lineHaulLegId,
        { pin: reveal.handoffPin!, receivedByName: 'WS-A-Edward-Dispatch automated recovery' },
        { userId: actorUserId, label: 'WS-A-Edward-Dispatch recovery script' },
      );
      recovered.push(m.lineHaulLegId);
    }
  }

  return { mode: opts.run ? 'RUN' : 'DRY_RUN', scannedLineHaulLegsInFlight: candidates.length, matched, recovered };
}

export function printReport(result: RecoveryResult) {
  console.log(`Mode: ${result.mode === 'RUN' ? 'RUN (completing every matched leg via the existing admin reveal+handoff path)' : 'DRY RUN (report only — pass --run to apply)'}`);
  console.log(`Scanned ${result.scannedLineHaulLegsInFlight} LINE_HAUL leg(s) currently IN_PROGRESS and arrived; ${result.matched.length} match the pre-#902 stranded shape.\n`);
  for (const m of result.matched) {
    console.log(`  ${m.shipmentReference}  leg=${m.lineHaulLegId}  booked=${m.shipmentCreatedAt.toISOString()}  package code=${m.packageCode}  stored LINE_HAUL code=${m.storedLineHaulCode}`);
  }
  if (result.mode === 'RUN') {
    console.log(`\nRecovered ${result.recovered.length} of ${result.matched.length} matched leg(s).`);
  } else if (result.matched.length > 0) {
    console.log('\nDry run only — no writes made. Re-run with --run to apply.');
  } else {
    console.log('\nNothing matches the stranded shape — no writes needed.');
  }
}
