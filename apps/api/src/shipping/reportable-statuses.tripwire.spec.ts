import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// MDF-1844 D1: the API and @bmpl/shared each kept their own copy of this list,
// and the copies drifted, so drivers saw no button for a report the API accepts.
describe('the reportable courier statuses have one owner', () => {
  const source = readFileSync(join(__dirname, 'shipment-driver.service.ts'), 'utf8');

  it('the service imports the list from @bmpl/shared and declares none of its own', () => {
    expect(source).toMatch(/import \{[^}]*\bREPORTABLE_COURIER_STATUSES\b[^}]*\} from '@bmpl\/shared';/);
    expect(source).not.toMatch(/(const|let|var) REPORTABLE\w*/);
  });
});
