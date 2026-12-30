// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RecoveryNotice, type CodeRotated } from './ExceptionRecovery';

const text = (legKind: 'FIRST_MILE' | 'LINE_HAUL' | 'LAST_MILE', rotated?: CodeRotated) => {
  const el = document.createElement('div');
  el.innerHTML = renderToStaticMarkup(<RecoveryNotice done="RESUME" legKind={legKind} rotated={rotated} />);
  return el.textContent ?? '';
};

describe('resume confirmation says which codes were replaced (MDF-1886)', () => {
  it('says the next line-haul code was replaced, and who can reveal it, only when the server says so', () => {
    const yes = text('FIRST_MILE', { handoff: true, lineHaulPropagated: true });
    expect(yes).toContain('The next line-haul code was replaced');
    expect(yes).toContain('logistics.verify');
    expect(text('FIRST_MILE', { handoff: true, lineHaulPropagated: false })).not.toMatch(/line-haul/i);
  });

  it('points a line-haul handoff code at logistics.verify and a delivery code at the recipient', () => {
    expect(text('LINE_HAUL', { handoff: true })).toContain('logistics.verify');
    const delivery = text('LAST_MILE', { handoff: true });
    expect(delivery).toContain('The delivery code was replaced');
    expect(delivery).not.toContain('logistics.verify');
  });

  it('says the sender can see a first-mile pickup code', () => {
    expect(text('FIRST_MILE', { pickup: true })).toContain('The sender can see the new one');
  });

  it('says nothing about codes when none was replaced or the API does not report it', () => {
    expect(text('LINE_HAUL', { pickup: false, handoff: false })).not.toMatch(/replaced/);
    expect(text('LINE_HAUL')).not.toMatch(/replaced/);
  });
});
