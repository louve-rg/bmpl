// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { ApplicantProfileSection } from './ApplicantProfileSection';
import type { EmployerApplicantProfile } from '../../lib/jobs';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(extra: Record<string, unknown>) {
  const profile = {
    preferredName: 'Ana',
    headline: null,
    district: null,
    preferredDistricts: [],
    preferredTypes: [],
    remotePreference: null,
    availabilityDate: null,
    salaryExpectMinor: null,
    salaryCurrency: null,
    salaryPeriod: 'MONTHLY',
    workCategories: [],
    skills: [],
    languages: [],
    experience: [],
    education: [],
    certifications: [],
    resumes: [],
    ...extra,
  } as unknown as EmployerApplicantProfile;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<ApplicantProfileSection profile={profile} />));
  const text = container.textContent ?? '';
  act(() => root.unmount());
  container.remove();
  return text;
}

describe('salary expectation names the seeker\'s own currency (MDF-1750)', () => {
  it('shows US$ for a USD expectation and BZ$ for BZD', () => {
    expect(render({ salaryExpectMinor: 250000, salaryCurrency: 'USD' })).toContain('US$2500.00');
    expect(render({ salaryExpectMinor: 250000, salaryCurrency: 'BZD' })).toContain('BZ$2500.00');
  });

  it('does not show a figure whose currency is missing', () => {
    expect(render({ salaryExpectMinor: 250000, salaryCurrency: null })).not.toContain('2500.00');
  });
});
