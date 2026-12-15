import { describe, expect, it } from 'vitest';
import { APPLICABLE_ROLE_CODES, ROLE_CODES, ROLE_DEFINITIONS, roleIsWithdrawn } from './roles';

describe('MDF-1322: MARKETING_CLIENT withdrawal', () => {
  it('is withdrawn but the role code itself still exists', () => {
    expect(roleIsWithdrawn('MARKETING_CLIENT')).toBe(true);
    expect(ROLE_CODES).toContain('MARKETING_CLIENT');
    expect(ROLE_DEFINITIONS.MARKETING_CLIENT.code).toBe('MARKETING_CLIENT');
  });

  it('is excluded from APPLICABLE_ROLE_CODES, and is the only one withdrawn today', () => {
    expect(APPLICABLE_ROLE_CODES).not.toContain('MARKETING_CLIENT');
    expect(ROLE_CODES.filter((code) => roleIsWithdrawn(code))).toEqual(['MARKETING_CLIENT']);
  });

  it('no other role is accidentally withdrawn', () => {
    for (const code of ROLE_CODES) {
      if (code === 'MARKETING_CLIENT') continue;
      expect(roleIsWithdrawn(code)).toBe(false);
    }
  });
});
