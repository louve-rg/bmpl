// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { customerRevokeWarning } from '../../../../lib/role-revoke-warning';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const post = vi.fn();
vi.mock('../../../../lib/api', () => ({ api: { post: (...a: unknown[]) => post(...a) } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const { RoleActions } = await import('./RoleActions');

const HELD = [
  { roleCode: 'CUSTOMER', status: 'APPROVED' },
  { roleCode: 'JOB_SEEKER', status: 'APPROVED' },
  { roleCode: 'DELIVERY_DRIVER', status: 'APPROVED' },
  { roleCode: 'VENDOR', status: 'PENDING' },
] as const;

let root: Root;
let container: HTMLDivElement;
async function mount(roleCode: 'CUSTOMER' | 'JOB_SEEKER', heldRoles: readonly { roleCode: string; status: string }[]) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<RoleActions userId="u1" roleCode={roleCode} status="APPROVED" canRevoke heldRoles={heldRoles as never} />);
  });
}
async function clickRevoke() {
  const b = Array.from(container.querySelectorAll('button')).find((x) => x.textContent === 'Revoke')!;
  await act(async () => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await Promise.resolve();
  });
}

const confirmSpy = vi.fn<(m?: string) => boolean>();
const promptSpy = vi.fn<(m?: string) => string | null>();
beforeEach(() => {
  post.mockReset();
  post.mockResolvedValue({ ok: true });
  confirmSpy.mockReset();
  promptSpy.mockReset().mockReturnValue('Account closed at owner request');
  window.confirm = confirmSpy;
  window.prompt = promptSpy;
});
afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  root = undefined as never;
});

describe('customerRevokeWarning', () => {
  it('names the other approved, non-admin roles and does not say the revoke is forbidden', () => {
    const w = customerRevokeWarning(HELD as never)!;
    expect(w).toContain('Job Seeker');
    expect(w).toContain('Delivery Driver');
    expect(w).not.toContain('Vendor'); // pending, not held
    expect(w).toMatch(/can still go ahead/i);
    expect(w).not.toMatch(/not allowed|forbidden|cannot revoke|blocked/i);
  });

  it('is null when Customer is the only role held', () => {
    expect(customerRevokeWarning([{ roleCode: 'CUSTOMER', status: 'APPROVED' }])).toBeNull();
  });
});

describe('RoleActions: revoking CUSTOMER', () => {
  it('warns first; cancelling the warning sends nothing', async () => {
    confirmSpy.mockReturnValue(false);
    await mount('CUSTOMER', HELD);
    await clickRevoke();
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0]![0])).toContain('Job Seeker');
    expect(promptSpy).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('after the admin accepts the warning, the revoke still goes through with its reason', async () => {
    confirmSpy.mockReturnValue(true);
    await mount('CUSTOMER', HELD);
    await clickRevoke();
    expect(post).toHaveBeenCalledWith('/admin/roles/revoke', {
      userId: 'u1',
      roleCode: 'CUSTOMER',
      reason: 'Account closed at owner request',
      note: 'Account closed at owner request',
    });
  });

  it('no warning when Customer is the only role: revoke proceeds straight to the reason prompt', async () => {
    await mount('CUSTOMER', [{ roleCode: 'CUSTOMER', status: 'APPROVED' }]);
    await clickRevoke();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('revoking any other role is unchanged: no warning', async () => {
    await mount('JOB_SEEKER', HELD);
    await clickRevoke();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
