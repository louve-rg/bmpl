import { describe, expect, it } from 'vitest';
import { SECTION_ROLES } from '@bmpl/shared';
import { ROLE_GROUPS, ROLE_GROUP_SECTION } from './dashboard-nav-items';

/**
 * Golden copy of what each web sidebar group required BEFORE the mapping moved
 * to @bmpl/shared (headings in display order). The hoist must not change what
 * any role sees; editing this list is a deliberate change to a menu.
 */
const WEB_GOLDEN: Array<[string, string[]]> = [
  ['Belize Connect', ['JOB_SEEKER']],
  ['Real Estate', ['PROPERTY_OWNER', 'REAL_ESTATE_AGENT']],
  ['Driver', ['DELIVERY_DRIVER']],
  ['Passenger Driver', ['PASSENGER_DRIVER']],
  ['Passenger Operator', ['PASSENGER_PROVIDER']],
  ['Carrier', ['SHIPPING_PROVIDER']],
  ['Terminal', []],
  ['Vendor', ['VENDOR']],
  ['Employer', ['EMPLOYER']],
  ['Property Owner', ['PROPERTY_OWNER']],
  ['Real-Estate Agent', ['REAL_ESTATE_AGENT']],
  ['Marketing', ['VENDOR', 'EMPLOYER', 'PROPERTY_OWNER', 'REAL_ESTATE_AGENT']],
];

describe('web sidebar roles come from @bmpl/shared SECTION_ROLES', () => {
  it('same groups, same order, same required roles as before the hoist', () => {
    expect(ROLE_GROUPS.map((g) => [g.heading, [...g.requires]])).toEqual(WEB_GOLDEN);
  });

  it('every group is derived from the shared table, not hand-written', () => {
    for (const g of ROLE_GROUPS) {
      const id = ROLE_GROUP_SECTION[g.heading];
      expect(id, `group "${g.heading}" has no shared section id`).toBeDefined();
      expect([...g.requires]).toEqual([...SECTION_ROLES[id!]]);
    }
  });
});
