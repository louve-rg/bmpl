'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { PROPERTY_STATUS_LABELS, type LocationVisibility, type PropertyStatus } from '@bmpl/shared';
import { type ApiError } from '../../lib/api';
import {
  type ManagedProperty,
  type PropertyInput,
  type PropertyDocument,
  type OwnerStatusAction,
  formatPrice,
  fmtDateTime,
  LISTING_ASSIGNMENT_STATUS_LABELS,
} from '../../lib/realestate';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Spinner } from '../ui';
import { StatusBadge } from './StatusBadge';
import { PropertyForm } from './PropertyForm';
import { ImageManager } from './ImageManager';
import { ConfirmDialog } from '../ConfirmDialog';
import { ListingPreview } from './ListingPreview';
import { PinVisibilityNotice, widenDescription } from './PinVisibilityNotice';
import { DocumentManager } from './DocumentManager';
import { RevokeAgentControl } from './RevokeAgentControl';
import { AgencyListingControl, type AgentAgencyContext } from './AgencyListingControl';

const EDITABLE: PropertyStatus[] = [
  'DRAFT',
  'REJECTED',
  'MORE_INFO_REQUIRED',
  'WITHDRAWN',
  'PUBLISHED',
  'UNDER_OFFER',
  'ARCHIVED',
  'SUSPENDED',
];
const SUBMITTABLE: PropertyStatus[] = ['DRAFT', 'REJECTED', 'MORE_INFO_REQUIRED', 'WITHDRAWN'];

/** The subset of the lister API the manager needs (owner and agent both provide it). */
export interface ManagerApi {
  listing: (id: string) => Promise<ManagedProperty>;
  updateListing: (id: string, body: Partial<PropertyInput>) => Promise<ManagedProperty>;
  submitListing: (id: string) => Promise<ManagedProperty>;
  setStatus: (id: string, action: OwnerStatusAction, note?: string) => Promise<ManagedProperty>;
  uploadImage: (
    id: string,
    file: File,
    meta?: { altText?: string; caption?: string; areaLabel?: string },
  ) => Promise<ManagedProperty>;
  setPrimaryImage: (id: string, imageId: string) => Promise<ManagedProperty>;
  reorderImages: (id: string, imageIds: string[]) => Promise<ManagedProperty>;
  deleteImage: (id: string, imageId: string) => Promise<ManagedProperty>;
  uploadDocument: (
    id: string,
    file: File,
    kind: PropertyDocument['kind'],
    label?: string,
  ) => Promise<ManagedProperty>;
  documentUrl: (id: string, documentId: string) => Promise<{ url: string }>;
}

/** Shared owner/agent management surface for a single listing. */
export function ListingManager({
  api,
  listingId,
  listPath,
  eyebrow,
  onForbidden,
  assignAgent,
  revokeAssignment,
  agentAgency,
  deleteListing,
}: {
  api: ManagerApi;
  listingId: string;
  listPath: string;
  eyebrow: string;
  onForbidden: () => void;
  /** Owner-only: assign an approved agent by profile id. */
  assignAgent?: (agentProfileId: string) => Promise<ManagedProperty>;
  /** Owner-only: end an assignment (PENDING or ACCEPTED). */
  revokeAssignment?: (assignmentId: string, reason?: string) => Promise<ManagedProperty>;
  /** Agent-only: put this listing under the agent's own agency, or take it out. */
  agentAgency?: AgentAgencyContext;
  /** Owner-only: delete this listing. */
  deleteListing?: (id: string) => Promise<unknown>;
}) {
  const [listing, setListing] = useState<ManagedProperty | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<string | null>(null);
  const [revokedNote, setRevokedNote] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [justCreated, setJustCreated] = useState(false);
  // Editing a live listing waits on this: resolve(true) saves, resolve(false) backs out.
  const [pendingEdit, setPendingEdit] = useState<{ resolve: (go: boolean) => void } | null>(null);
  // A live listing's one-click map choice, waiting on the first of its two confirmations (MDF-1834).
  const [pendingWiden, setPendingWiden] = useState<LocationVisibility | null>(null);
  const [reviewNote, setReviewNote] = useState('');
  const [reviewSent, setReviewSent] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setListing(await api.listing(listingId));
      setError(null);
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 403) onForbidden();
      else setError(err.message ?? 'Failed to load.');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, listingId]);
  useEffect(() => {
    void load();
  }, [load]);

  // Arriving from "Save and Continue": say it saved, and bring the photo step into view.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('saved') === '1') setJustCreated(true);
  }, []);
  useEffect(() => {
    if (justCreated && !loading) document.getElementById('photos')?.scrollIntoView?.({ block: 'start' });
  }, [justCreated, loading]);

  async function runAction(fn: () => Promise<ManagedProperty>) {
    setAction(null);
    try {
      setListing(await fn());
    } catch (e) {
      setAction((e as ApiError).message ?? 'Action failed.');
    }
  }

  /** Resolves true only if the owner agrees to take the live listing off the public site. */
  async function confirmOffline(): Promise<boolean> {
    const go = await new Promise<boolean>((resolve) => setPendingEdit({ resolve }));
    setPendingEdit(null);
    return go;
  }

  async function publishPinOnLive(id: string, visibility: LocationVisibility) {
    setPendingWiden(null);
    if (await confirmOffline()) await runAction(() => api.updateListing(id, { locationVisibility: visibility }));
  }

  async function remove(id: string) {
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteListing!(id);
      window.location.assign(listPath);
    } catch (e) {
      setDeleteError((e as ApiError).message ?? 'Could not delete the listing.');
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-slate-500">
        <Spinner className="h-4 w-4" /> Loading…
      </div>
    );
  }
  if (error || !listing) return <Alert tone="error">{error ?? 'Failed to load.'}</Alert>;

  const l = listing;
  const editable = EDITABLE.includes(l.status);
  const canSubmit = SUBMITTABLE.includes(l.status);
  const canWithdraw = ['PUBLISHED', 'UNDER_OFFER', 'APPROVED', 'SUBMITTED', 'UNDER_REVIEW', 'MORE_INFO_REQUIRED'].includes(l.status);
  const canUnderOffer = l.status === 'PUBLISHED';
  const canSold = ['PUBLISHED', 'UNDER_OFFER'].includes(l.status) && l.purpose === 'FOR_SALE';
  const canRented = ['PUBLISHED', 'UNDER_OFFER'].includes(l.status) && l.purpose === 'FOR_RENT';
  const canArchive = !['SUBMITTED', 'UNDER_REVIEW', 'PUBLISHED', 'UNDER_OFFER', 'SUSPENDED', 'ARCHIVED'].includes(l.status);
  const live = l.status === 'PUBLISHED' || l.status === 'UNDER_OFFER';

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Link href={listPath} className="text-sm font-medium text-[color:var(--bmpl-link)] hover:underline">
        ← Listings
      </Link>
      <PageHeader
        eyebrow={eyebrow}
        title={l.title}
        description={`${formatPrice(l.priceMinor, { purpose: l.purpose, rentalPeriod: l.rentalPeriod, currency: l.currency })} · ${l.reference}`}
        actions={
          l.status === 'PUBLISHED' || l.status === 'UNDER_OFFER' ? (
            <Link href={`/properties/${l.slug}`} className="text-sm font-medium text-belize-blue hover:underline">
              View public
            </Link>
          ) : undefined
        }
      />

      {(canSubmit || live) && (
        <PinVisibilityNotice
          hasPin={l.latitude != null && l.longitude != null}
          visibility={l.locationVisibility}
          live={live}
          onChoose={(x) => (live ? setPendingWiden(x) : void runAction(() => api.updateListing(l.id, { locationVisibility: x })))}
        />
      )}
      <ConfirmDialog
        open={pendingWiden !== null}
        title="Show a map of this location?"
        description={widenDescription(pendingWiden ?? 'APPROXIMATE_MAP')}
        confirmLabel="Yes, show the map"
        cancelLabel="Keep it private"
        destructive={false}
        busy={false}
        onConfirm={() => void publishPinOnLive(l.id, pendingWiden!)}
        onClose={() => setPendingWiden(null)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={l.status} />
        <Button size="sm" variant="outline" aria-expanded={preview} onClick={() => setPreview((v) => !v)}>
          {preview ? 'Hide preview' : 'Preview listing'}
        </Button>
        {canSubmit && (
          <Button size="sm" onClick={() => runAction(() => api.submitListing(l.id))}>
            {l.status === 'WITHDRAWN' ? 'Resubmit for review' : 'Submit for review'}
          </Button>
        )}
        {canUnderOffer && (
          <Button size="sm" variant="outline" onClick={() => runAction(() => api.setStatus(l.id, 'UNDER_OFFER'))}>
            Mark under offer
          </Button>
        )}
        {canSold && (
          <Button size="sm" variant="outline" onClick={() => runAction(() => api.setStatus(l.id, 'SOLD'))}>
            Mark sold
          </Button>
        )}
        {canRented && (
          <Button size="sm" variant="outline" onClick={() => runAction(() => api.setStatus(l.id, 'RENTED'))}>
            Mark rented
          </Button>
        )}
        {canWithdraw && (
          <Button size="sm" variant="ghost" onClick={() => runAction(() => api.setStatus(l.id, 'WITHDRAW'))}>
            Withdraw
          </Button>
        )}
        {l.status === 'ARCHIVED' && (
          <Button size="sm" onClick={() => runAction(() => api.setStatus(l.id, 'RESTORE_TO_DRAFT'))}>
            Restore to draft
          </Button>
        )}
        {canArchive && (
          <Button size="sm" variant="ghost" onClick={() => runAction(() => api.setStatus(l.id, 'ARCHIVE'))}>
            Archive
          </Button>
        )}
      </div>
      {action && <Alert tone="error">{action}</Alert>}
      {deleteListing && (
        <ConfirmDialog
          open={confirmDelete}
          title="Delete this listing?"
          description={`"${l.title}" will be removed from the public site and from your listings. You cannot restore it yourself. Past enquiries, viewing requests and history are kept on record.`}
          confirmLabel="Delete listing"
          busy={deleting}
          error={deleteError}
          onConfirm={() => void remove(l.id)}
          onClose={() => {
            setConfirmDelete(false);
            setDeleteError(null);
          }}
        />
      )}
      {l.status === 'WITHDRAWN' && (
        <Alert tone="info">
          This listing is withdrawn and not public. Edit it if you need to, then resubmit it for review.
        </Alert>
      )}
      {l.status === 'ARCHIVED' && (
        <Alert tone="info">
          This listing is archived and not public. Restoring it, or saving an edit, makes it a draft that
          you can submit for review.
        </Alert>
      )}
      {l.status === 'SUSPENDED' && (
        <Card className="space-y-3 p-5">
          <Alert tone="error" title="Listing suspended">
            {l.moderationReason ?? 'No reason was recorded.'}
          </Alert>
          <p className="text-sm text-[color:var(--bmpl-text-secondary)]">
            You can correct the details below and ask for a review. The listing stays suspended until an
            administrator decides.
          </p>
          {reviewSent && <Alert tone="success">Review requested. The listing is still suspended.</Alert>}
          <Field label="What did you correct?">
            <textarea className="bmpl-input" rows={3} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} />
          </Field>
          <Button
            size="sm"
            disabled={!reviewNote.trim()}
            onClick={() =>
              runAction(async () => {
                setReviewSent(false);
                const updated = await api.setStatus(l.id, 'REQUEST_REVIEW', reviewNote.trim());
                setReviewSent(true);
                setReviewNote('');
                return updated;
              })
            }
          >
            Request review
          </Button>
        </Card>
      )}
      {l.moderationReason && l.status === 'MORE_INFO_REQUIRED' && (
        <Alert tone="warning" title="More information requested">
          {l.moderationReason}
        </Alert>
      )}
      {l.moderationReason && l.status === 'REJECTED' && (
        <Alert tone="error" title="Listing rejected">
          {l.moderationReason}
        </Alert>
      )}

      {l.status === 'DRAFT' && (
        <Card className="space-y-2 p-5">
          <h2 className="bmpl-eyebrow">Next steps</h2>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-[color:var(--bmpl-text-secondary)]">
            <li>
              <a href="#photos" className="font-medium text-[color:var(--bmpl-link)] hover:underline">
                Add photos
              </a>{' '}
              ({l.images.length} added)
            </li>
            <li>Choose the cover photo and put the photos in order.</li>
            <li>Use Preview listing to check how it reads.</li>
            <li>Submit for review. It becomes public only after approval.</li>
          </ol>
        </Card>
      )}
      {preview && <ListingPreview listing={l} />}

      {editable ? (
        <PropertyForm
          initial={l}
          submitLabel="Save changes"
          onSubmit={async (body) => {
            if (live) {
              if (!(await confirmOffline())) return false;
            }
            setListing(await api.updateListing(l.id, body));
          }}
        />
      ) : (
        <Alert tone="info">
          This listing cannot be edited in its current status.
        </Alert>
      )}

      <ConfirmDialog
        open={pendingEdit !== null}
        title="Take this listing off the public site?"
        description="Saving these changes removes the listing from the public site until an administrator approves it again."
        confirmLabel="Save and send for review"
        cancelLabel="Keep it public"
        destructive={false}
        busy={false}
        onConfirm={() => pendingEdit?.resolve(true)}
        onClose={() => pendingEdit?.resolve(false)}
      />

      <ImageManager
        lister={api}
        listing={l}
        onChanged={setListing}
        notice={justCreated && l.status === 'DRAFT' ? 'Draft saved. Next: add photos here.' : undefined}
      />
      <DocumentManager lister={api} listing={l} onChanged={setListing} />

      {agentAgency && <AgencyListingControl listing={l} ctx={agentAgency} reload={load} />}

      {assignAgent && <AssignAgent onAssign={assignAgent} onChanged={setListing} listing={l} />}

      {l.assignments.length > 0 && (
        <Card className="space-y-3 p-5">
          <h2 className="bmpl-eyebrow">Agent assignments</h2>
          {revokedNote && <Alert tone="success">{revokedNote}</Alert>}
          {l.assignments.map((a) => (
            <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-bmpl-md border border-slate-200 p-3 text-sm">
              <div>
                <p className="font-medium">{a.agent?.displayName ?? 'Agent'}</p>
                <p className="text-xs text-slate-500">Assigned {fmtDateTime(a.assignedAt)}</p>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone="neutral">{LISTING_ASSIGNMENT_STATUS_LABELS[a.status]}</Badge>
                {revokeAssignment && (
                  <RevokeAgentControl
                    assignment={a}
                    revoke={revokeAssignment}
                    reload={load}
                    onChanged={setListing}
                    onDone={setRevokedNote}
                  />
                )}
              </div>
            </div>
          ))}
        </Card>
      )}

      {deleteListing && l.status !== 'SUSPENDED' && (
        <div>
          <Button size="sm" variant="destructive" onClick={() => setConfirmDelete(true)}>
            Delete listing
          </Button>
        </div>
      )}

      <Card className="space-y-3 p-5">
        <h2 className="bmpl-eyebrow">Status history</h2>
        <ol className="space-y-3">
          {l.statusHistory.length === 0 && <p className="text-sm text-[color:var(--bmpl-text-muted-strong)]">No history yet.</p>}
          {l.statusHistory.map((h, i) => (
            <li key={i} className="flex gap-3">
              <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-belize-blue" aria-hidden />
              <div>
                <p className="text-sm font-medium">{PROPERTY_STATUS_LABELS[h.to]}</p>
                <p className="text-xs text-slate-500">{fmtDateTime(h.at)}</p>
                {h.note && <p className="mt-0.5 text-sm text-slate-600">{h.note}</p>}
              </div>
            </li>
          ))}
        </ol>
      </Card>
    </div>
  );
}

function AssignAgent({
  listing,
  onAssign,
  onChanged,
}: {
  listing: ManagedProperty;
  onAssign: (agentProfileId: string) => Promise<ManagedProperty>;
  onChanged: (updated: ManagedProperty) => void;
}) {
  const [agentProfileId, setAgentProfileId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setOk(false);
    if (!agentProfileId.trim()) {
      setError('Enter an agent profile ID.');
      return;
    }
    setBusy(true);
    try {
      onChanged(await onAssign(agentProfileId.trim()));
      setAgentProfileId('');
      setOk(true);
    } catch (e2) {
      setError((e2 as ApiError).message ?? 'Could not assign the agent.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-3 p-5">
      <div>
        <h2 className="bmpl-eyebrow">Assign an agent</h2>
        <p className="text-xs text-slate-500">
          Invite an approved agent to manage this listing. They must accept the invitation.
        </p>
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {ok && <Alert tone="success">Invitation sent — awaiting the agent&apos;s acceptance.</Alert>}
      {listing.agent ? (
        <p className="text-sm text-slate-600">
          Currently managed by <span className="font-medium">{listing.agent.displayName}</span>.
        </p>
      ) : null}
      <form onSubmit={submit} className="space-y-3">
        <Field
          label="Agent profile ID"
          hint="Ask the agent for this. They can copy it from Dashboard → Real-Estate Agent → Agent Profile."
        >
          <Input value={agentProfileId} onChange={(e) => setAgentProfileId(e.target.value)} placeholder="Agent profile ID" />
        </Field>
        <Button type="submit" size="sm" variant="outline" disabled={busy}>
          {busy ? 'Sending…' : 'Send invitation'}
        </Button>
      </form>
    </Card>
  );
}
