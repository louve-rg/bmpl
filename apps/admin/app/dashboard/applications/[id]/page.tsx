import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ROLE_DEFINITIONS, type RoleCode } from '@bmpl/shared';
import { serverGet } from '../../../../lib/server-api';
import { AccessNotice } from '../../../../components/AccessNotice';
import { StatusBadge } from '../../../../components/StatusBadge';
import { Breadcrumbs, Card } from '../../../../components/ui';
import { adminCrumbs } from '../../../../lib/admin-nav';
import { ReviewActions } from './ReviewActions';
import { DocumentLink } from './DocumentLink';

export const dynamic = 'force-dynamic';

interface Review {
  id: string;
  action: string;
  note: string | null;
  createdAt: string;
  fromStatus: string | null;
  toStatus: string | null;
  reviewer: { id: string; firstName: string; lastName: string } | null;
}
interface ApplicationDetail {
  id: string;
  roleCode: RoleCode;
  status: string;
  message: string | null;
  submittedAt: string;
  user: { id: string; email: string; firstName: string; lastName: string; district: string | null };
  documents: Array<{ id: string; label: string | null; contentType: string }>;
  reviews: Review[];
}

export default async function ApplicationDetailPage({ params }: { params: { id: string } }) {
  const res = await serverGet<ApplicationDetail>(`/admin/applications/${params.id}`);
  // Refused and missing are different answers (BMPL-144): only a real 404
  // is "not found" - a 403 says so in the server's words.
  if (!res.ok) {
    if (res.status === 404) notFound();
    return <AccessNotice message={res.message} />;
  }
  const app = res.data;
  const decided = !['PENDING', 'MORE_INFO_REQUIRED'].includes(app.status);

  // Approve/reject/request-more-info is drawn only for role_applications.
  // review — this is how a customer becomes a vendor, driver, employer or
  // any other role, so it deserves the same fail-closed, server-resolved
  // check as the rest of this round (BMPL-270): /me returns the same grant
  // rows the PermissionsGuard evaluates, fetched before the page ever
  // renders. This page only ever needed role_applications.read to load —
  // until now, anyone who could view an application saw the full decision
  // form, whether or not they held role_applications.review.
  const me = await serverGet<{ adminPermissions?: string[] }>('/me');
  const canReview = me.ok ? (me.data.adminPermissions ?? []).includes('role_applications.review') : false;
  // Document links call GET /admin/documents/:id/url, guarded by documents.read
  // — a different permission from role_applications.read, which is all this
  // page needed until now. Same /me call, no extra request.
  const canReadDocuments = me.ok ? (me.data.adminPermissions ?? []).includes('documents.read') : false;

  return (
    <div className="mx-auto max-w-3xl">
      <Breadcrumbs
        items={adminCrumbs(['Role Applications', '/dashboard/applications'], `${app.user.firstName} ${app.user.lastName}`)}
        className="mb-3"
      />
      <Link href="/dashboard/applications" className="text-sm font-medium text-belize-blue hover:underline">
        ← Back to queue
      </Link>

      <header className="mt-3 mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="bmpl-page-title">
            {ROLE_DEFINITIONS[app.roleCode].label} application
          </h1>
          <p className="mt-1 text-sm text-slate-500">
            {app.user.firstName} {app.user.lastName} · {app.user.email}
          </p>
        </div>
        <StatusBadge status={app.status} />
      </header>

      <Card className="mb-5 p-5">
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Applicant message</h2>
        <p className="text-sm text-slate-700">{app.message || <em className="text-[color:var(--bmpl-text-muted-strong)]">No message provided.</em>}</p>
        <p className="mt-3 text-xs text-slate-500">
          District: {app.user.district ?? '—'} · Submitted {new Date(app.submittedAt).toLocaleString()}
        </p>
      </Card>

      <Card className="mb-5 p-5">
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Documents</h2>
        {app.documents.length === 0 ? (
          <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">No documents uploaded.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {app.documents.map((doc) => (
              <DocumentLink
                key={doc.id}
                documentId={doc.id}
                label={doc.label ?? doc.contentType ?? 'Document'}
                canRead={canReadDocuments}
              />
            ))}
          </div>
        )}
      </Card>

      {canReview && (
        <section className="mb-5">
          <ReviewActions applicationId={app.id} decided={decided} />
        </section>
      )}

      <Card className="p-5">
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">Review history</h2>
        <ol className="space-y-3">
          {app.reviews.map((r) => (
            <li key={r.id} className="border-l-2 border-belize-light pl-3">
              <p className="text-sm font-medium text-belize-navy">
                {r.action.replace(/_/g, ' ')}
                {r.reviewer && (
                  <span className="font-normal text-slate-500">
                    {' '}
                    by {r.reviewer.firstName} {r.reviewer.lastName}
                  </span>
                )}
              </p>
              {r.note && <p className="text-sm text-slate-600">{r.note}</p>}
              <p className="text-xs text-[color:var(--bmpl-text-muted-strong)]">{new Date(r.createdAt).toLocaleString()}</p>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}
