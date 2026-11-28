/**
 * TRIPWIRE: exactly ONE place in apps/api/src may create a shipment leg.
 *
 * Today that is ShipmentService.createShipment (`legs: { create: this.legRows(...) }`).
 * A second creation path would have to re-establish every invariant legRows
 * relies on (sequence, status, operator, pricing flags). This is a test rather
 * than a database constraint on purpose: a production migration fails outright
 * if any existing row violates a new constraint, and the existing rows are
 * operational evidence that must not be touched. If this fails, do not edit
 * the allowlist to make it pass: route the new leg through the existing
 * creation site, or argue for a second one with the owner.
 *
 * Spellings covered (read from the Prisma schema, not guessed): the model is
 * ShipmentLeg (client delegate `shipmentLeg`); it is reachable by nested write
 * from Shipment.legs, LogisticsHub.legsFrom/legsTo, Organization.operatedLegs,
 * DriverProfile/Vehicle.activeShipmentLegs. ShipmentLegOffer is a DIFFERENT
 * model and is deliberately not matched.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (p.endsWith('.ts') && !/\.(spec|test)\.ts$/.test(p)) out.push(p);
  }
  return out;
}

const files = sources(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));
const filesWith = (re: RegExp) => files.filter((f) => re.test(f.text)).map((f) => f.rel).sort();

const WRITE = '(create|createMany|createManyAndReturn|upsert|connectOrCreate)';
// Direct write on the delegate: tx.shipmentLeg.create(...). The trailing \b keeps
// shipmentLegOffer (a different model) out.
const DIRECT = new RegExp(String.raw`\bshipmentLeg\s*\.\s*${WRITE}\b`);
// Nested write through any relation that points at ShipmentLeg.
// The relation names are read from schema.prisma at test time (every field whose
// type is exactly ShipmentLeg or ShipmentLeg[]), not kept as a hand-maintained
// copy, so a new relation pointing at ShipmentLeg is covered automatically.
const SCHEMA = readFileSync(join(__dirname, '../../../../packages/database/prisma/schema.prisma'), 'utf8');
const LEG_RELATIONS = [...SCHEMA.matchAll(/^\s+(\w+)\s+ShipmentLeg(?:\[\])?\??(?=\s|$)/gm)].map((m) => m[1]!);
const NESTED = new RegExp(String.raw`\b(${LEG_RELATIONS.join('|')})\s*:\s*\{\s*${WRITE}\b`);
// Raw SQL insert into the legs table.
const RAW = /insert\s+into\s+"?(shipment_legs|ShipmentLeg)"?/i;

const ONLY_SITE = ['shipping/shipment.service.ts'];

describe('shipment leg creation tripwire', () => {
  it('no code calls the shipmentLeg delegate to create or upsert a leg directly', () => {
    expect(filesWith(DIRECT)).toEqual([]);
  });

  it('exactly one file creates legs by nested write, and it is ShipmentService', () => {
    expect(filesWith(NESTED)).toEqual(ONLY_SITE);
  });

  it('that file has exactly one creation site', () => {
    const text = files.find((f) => f.rel === ONLY_SITE[0])!.text;
    const hits = text.match(new RegExp(NESTED.source, 'g')) ?? [];
    expect(hits).toHaveLength(1);
  });

  it('no raw SQL inserts into the legs table', () => {
    expect(filesWith(RAW)).toEqual([]);
  });

  it('the relation names were really derived from the schema (not an empty alternation)', () => {
    // Not an exact list (that would be the hand-kept copy again): just proof the parse found the known ones.
    expect(LEG_RELATIONS).toEqual(expect.arrayContaining(['legs', 'legsFrom', 'legsTo', 'operatedLegs', 'activeShipmentLegs']));
  });

  it('the detectors can see a creation site (guards against a regex that matches nothing)', () => {
    expect(NESTED.test('legs: { create: this.legRows(plan.legs) }')).toBe(true);
    expect(NESTED.test('operatedLegs: { createMany: { data } }')).toBe(true);
    expect(DIRECT.test('await tx.shipmentLeg.create({ data })')).toBe(true);
    expect(DIRECT.test('await tx.shipmentLeg.createMany({ data })')).toBe(true);
    expect(DIRECT.test('await tx.shipmentLegOffer.create({ data })')).toBe(false);
    expect(RAW.test('INSERT INTO shipment_legs (id) VALUES (1)')).toBe(true);
  });
});
