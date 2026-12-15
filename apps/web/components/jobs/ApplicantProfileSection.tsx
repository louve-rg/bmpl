import {
  DISTRICT_LABELS,
  EDUCATION_LEVEL_LABELS,
  EMPLOYMENT_TYPE_LABELS,
  SALARY_PERIOD_LABELS,
  WORK_ARRANGEMENT_LABELS,
  type SeekerEmploymentStatus,
} from '@bmpl/shared';
import { fmtDateOnly, type EmployerApplicantProfile } from '../../lib/jobs';
import { money } from '../../lib/money';
import { Card } from '../ui';

// Same wording as the seeker's own profile page (dashboard/jobs/profile).
const EMPLOYMENT_STATUS_LABELS: Record<SeekerEmploymentStatus, string> = {
  OPEN_TO_WORK: 'Open to work',
  EMPLOYED: 'Employed',
  UNEMPLOYED: 'Unemployed',
  STUDENT: 'Student',
  NOT_LOOKING: 'Not actively looking',
};

/**
 * The applicant's seeker profile on the employer application screen.
 *
 * PRIVACY CONTRACT: the caller renders this ONLY when the API included
 * `applicantProfile`. The API leaves it out when the seeker withheld it, and
 * the page must then show nothing profile-shaped -- no placeholder, no "profile
 * is private" message, which would itself disclose the seeker's choice. This
 * component never reads `profile.visibility`: the server has already decided.
 *
 * Everything here is what the person says about themselves; BML does not
 * verify it, and the section says so.
 */
export function ApplicantProfileSection({ profile }: { profile: EmployerApplicantProfile }) {
  const details: Array<[string, string]> = [];
  const add = (label: string, value: string | null | undefined) => {
    if (value && value.trim()) details.push([label, value]);
  };
  add('Preferred name', profile.preferredName);
  add('District', profile.district ? DISTRICT_LABELS[profile.district] : null);
  add('Employment status', EMPLOYMENT_STATUS_LABELS[profile.employmentStatus]);
  add('Contact email', profile.contactEmail);
  add('Contact phone', profile.contactPhone);
  add('Preferred employment types', profile.preferredTypes.map((t) => EMPLOYMENT_TYPE_LABELS[t]).join(', '));
  add('Preferred districts', profile.preferredDistricts.map((d) => DISTRICT_LABELS[d]).join(', '));
  add('Work arrangement', profile.remotePreference ? WORK_ARRANGEMENT_LABELS[profile.remotePreference] : null);
  add('Available from', profile.availabilityDate ? fmtDateOnly(profile.availabilityDate) : null);
  // The server sends null for the figure unless the seeker consented to show
  // it, so presence is the whole rule: trust the server, no second gate here.
  // The currency travels with the figure (both null unless the seeker consented);
  // a figure without its currency is not shown rather than shown as a guess.
  if (profile.salaryExpectMinor != null && profile.salaryCurrency != null) {
    add(
      'Salary expectation',
      `${money(profile.salaryExpectMinor, profile.salaryCurrency)}${profile.salaryPeriod ? ` ${SALARY_PERIOD_LABELS[profile.salaryPeriod]}` : ''}`,
    );
  }
  const categories = profile.workCategories.map((w) => w.jobCategory.name);

  return (
    <Card className="space-y-4 p-5" data-testid="applicant-profile">
      <div>
        <h2 className="text-base font-bold">Applicant profile</h2>
        <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">
          Entered by the applicant. BML does not check this, so it is what they say about themselves.
        </p>
      </div>

      {(profile.headline || profile.summary) && (
        <div className="space-y-1">
          {profile.headline && <p className="text-sm font-semibold">{profile.headline}</p>}
          {profile.summary && (
            <p className="whitespace-pre-line text-sm text-[color:var(--bmpl-text-secondary)]">{profile.summary}</p>
          )}
        </div>
      )}

      {details.length > 0 && (
        <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
          {details.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{label}</dt>
              <dd className="text-sm text-[color:var(--bmpl-text-secondary)]">{value}</dd>
            </div>
          ))}
        </dl>
      )}

      <TagList title="Kinds of work" items={categories} />
      <TagList title="Skills" items={profile.skills.map((s) => s.name)} />
      <TagList
        title="Languages"
        items={profile.languages.map((l) => (l.proficiency ? `${l.name} (${l.proficiency})` : l.name))}
      />

      {profile.experience.length > 0 && (
        <Group title="Experience">
          {profile.experience.map((x) => (
            <Entry
              key={x.id}
              heading={`${x.title} · ${x.company}`}
              meta={[
                [x.startDate?.slice(0, 10), x.current ? 'Present' : x.endDate?.slice(0, 10)].filter(Boolean).join(' – '),
                x.district ? DISTRICT_LABELS[x.district] : null,
              ]
                .filter(Boolean)
                .join(' · ')}
              body={x.description}
            />
          ))}
        </Group>
      )}

      {profile.education.length > 0 && (
        <Group title="Education">
          {profile.education.map((x) => (
            <Entry
              key={x.id}
              heading={x.institution}
              meta={[
                x.level ? EDUCATION_LEVEL_LABELS[x.level] : null,
                x.fieldOfStudy,
                [x.startYear, x.current ? 'Present' : x.endYear].filter(Boolean).join('–'),
              ]
                .filter(Boolean)
                .join(' · ')}
            />
          ))}
        </Group>
      )}

      {profile.certifications.length > 0 && (
        <Group title="Certifications">
          {profile.certifications.map((x) => (
            <Entry key={x.id} heading={x.name} meta={[x.issuer, x.issuedYear].filter(Boolean).join(', ')} />
          ))}
        </Group>
      )}
    </Card>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h3 className="bmpl-eyebrow">{title}</h3>
      {children}
    </div>
  );
}

function Entry({ heading, meta, body }: { heading: string; meta?: string; body?: string | null }) {
  return (
    <div className="rounded-bmpl-md border border-slate-200 p-3">
      <p className="text-sm font-semibold">{heading}</p>
      {meta ? <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{meta}</p> : null}
      {body ? <p className="mt-1 text-sm text-[color:var(--bmpl-text-secondary)]">{body}</p> : null}
    </div>
  );
}

function TagList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <Group title={title}>
      <div className="flex flex-wrap gap-2">
        {items.map((t) => (
          <span key={t} className="rounded-full bg-slate-100 px-3 py-1 text-sm text-slate-700">
            {t}
          </span>
        ))}
      </div>
    </Group>
  );
}
