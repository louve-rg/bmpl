'use client';

import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { api, type ApiError } from '../../../../../lib/api';
import { driverFee } from '../../../../../lib/driver-fee';
import { uploadFile } from '../../../../../lib/uploads';
import { jobMapPoints, pickupView, type PickupLocation } from '../../../../../lib/driver-job';
import { ExpandableRouteMap } from '../../../../../components/maps/ExpandableRouteMap';
import {
  Card,
  PageHeader,
  Field,
  Input,
  Textarea,
  Label,
  Button,
  ButtonLink,
  Badge,
  StatusBadge,
  Alert,
  Spinner,
} from '../../../../../components/ui';
import { MessageButton } from '../../../../../components/messaging/MessageButton';

/* --------------------------------------------------------------- helpers */

/** Job is "active" — between acceptance and completion — so customer messaging makes sense. */
const ACTIVE_JOB_STATUSES = new Set(['DRIVER_ACCEPTED', 'PICKUP_CONFIRMED', 'IN_TRANSIT', 'ARRIVING']);

function errMessage(e: unknown): string {
  return (e as ApiError)?.message ?? 'Something went wrong.';
}
function errStatus(e: unknown): number | undefined {
  return (e as ApiError)?.status;
}
function formatDate(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function districtLabel(d?: string | null): string {
  return d ? d.replace(/_/g, ' ') : '';
}

/* --------------------------------------------------------------- types */

interface Address {
  fullName?: string | null;
  phone?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  district?: string | null;
}
interface JobItem {
  productTitle: string;
  variantTitle?: string | null;
  quantity: number;
}
interface Vehicle {
  type?: string | null;
  make?: string | null;
  model?: string | null;
  color?: string | null;
  licencePlate?: string | null;
}
interface TimelineEntry {
  label?: string;
  status?: string;
  at?: string | null;
  note?: string | null;
}
interface JobDetail {
  id: string;
  status: string;
  statusLabel: string;
  orderNumber: string;
  vendor: { businessName: string };
  feeMinor: number;
  currency: string | null;
  estimate?: string | null;
  instructions?: string | null;
  deliveryAddress: Address;
  /** False until the driver accepts — deliveryAddress is then area-only. */
  addressUnlocked?: boolean;
  /** The customer's exact map pin. Null until this driver accepts. */
  pinnedLocation?: { latitude: number; longitude: number } | null;
  /** Opens the pin in the device's maps app. Null when there is no pin. */
  navigationUrl?: string | null;
  /** What the customer wrote ("blue gate"). Null until accepted. */
  deliveryInstructions?: string | null;
  /** A simulation order — labelled so it is never mistaken for a real one. */
  isTest?: boolean;
  /** Null when the vendor has no pickup location on file — the page must handle it. */
  pickupLocation: PickupLocation | null;
  items: JobItem[];
  vehicle?: Vehicle | null;
  requiresPickupPin: boolean;
  requiresDeliveryPin: boolean;
  recipientName?: string | null;
  podPhotoUrls: string[];
  timeline: TimelineEntry[];
}

/* ----------------------------------------------------------------- page */

export default function DriverJobDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const [job, setJob] = useState<JobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reload() {
    try {
      const d = await api.get<JobDetail>(`/driver/jobs/${id}`);
      setJob(d);
      setError(null);
      setNotFound(false);
    } catch (e) {
      if (errStatus(e) === 404) setNotFound(true);
      else setError(errMessage(e));
    }
  }

  useEffect(() => {
    setLoading(true);
    void reload().finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
        <Spinner className="h-4 w-4" /> Loading…
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="mx-auto max-w-3xl space-y-6">
        <PageHeader title="Delivery" />
        <Alert tone="error" title="Job not found">
          This delivery job doesn&rsquo;t exist or is no longer assigned to you.
        </Alert>
        <ButtonLink href="/dashboard/driver/jobs" variant="outline" size="sm">
          Back to deliveries
        </ButtonLink>
      </div>
    );
  }

  if (!job) {
    return (
      <div className="mx-auto max-w-3xl space-y-6">
        <PageHeader title="Delivery" />
        {error && <Alert tone="error">{error}</Alert>}
        <ButtonLink href="/dashboard/driver/jobs" variant="outline" size="sm">
          Back to deliveries
        </ButtonLink>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <Link href="/dashboard/driver/jobs" className="text-sm font-medium text-belize-blue hover:underline">
          &larr; Back to deliveries
        </Link>
      </div>

      <PageHeader
        title={`Order #${job.orderNumber}`}
        description={job.vendor?.businessName}
        actions={
          <>
            {ACTIVE_JOB_STATUSES.has(job.status) && (
              <MessageButton kind="delivery" id={job.id} with="customer" />
            )}
            <StatusBadge status={job.status} label={job.statusLabel} />
          </>
        }
      />

      {job.isTest && (
        <Alert tone="info" title="Simulation delivery">
          This is a TEST order for training. Run it exactly as you would a real one — nothing is charged and no real
          customer is waiting.
        </Alert>
      )}

      {error && <Alert tone="error">{error}</Alert>}

      <ActionPanel job={job} onDone={reload} />

      <Card className="p-4 sm:p-6">
        <h2 className="bmpl-eyebrow mb-3">1 · Collect from</h2>
        <PickupBlock pickup={job.pickupLocation} vendorName={job.vendor?.businessName} />
      </Card>

      <Card className="p-4 sm:p-6">
        <h2 className="bmpl-eyebrow mb-3">2 · Deliver to</h2>
        <AddressBlock address={job.deliveryAddress} />

        {job.deliveryInstructions && (
          <p className="mt-2 break-words rounded-bmpl-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
            <span className="font-semibold">From the customer:</span> {job.deliveryInstructions}
          </p>
        )}

        {/* The pin is the navigable target; the written address is the human
            context. The driver needs both, so both are shown. */}
        {job.pinnedLocation && job.navigationUrl ? (
          <div className="mt-3">
            <p className="text-sm font-semibold text-emerald-700">📍 Customer pinned an exact location</p>
            <NavigateButton url={job.navigationUrl} label="Navigate to the customer" />
            <p className="mt-1 text-xs text-[color:var(--bmpl-text-faint)]">Opens in your maps app for turn-by-turn directions.</p>
          </div>
        ) : (
          job.addressUnlocked !== false && (
            <p className="mt-2 text-xs text-[color:var(--bmpl-text-faint)]">
              The customer didn&rsquo;t pin a location — use the written address above.
            </p>
          )
        )}

        {job.addressUnlocked === false && (
          <p className="mt-2 text-xs text-[color:var(--bmpl-text-faint)]">
            The customer&rsquo;s name, phone, street address and pinned location appear once you accept this delivery.
          </p>
        )}
      </Card>

      {/* The map draws only the pins the server actually sent (Edward
          requirement 8): the vendor's pickup pin is a business address and
          arrives unconditionally; the customer's door pin stays area-only
          until this driver accepts (delivery-core.service.ts), the exact
          same BMPL-136 gate shipping's courier legs already honour — this
          reuses that gate's output, it does not re-check it. Still behind a
          tap (ExpandableRouteMap's own default) so tiles never load for a
          driver on data who just wants the words. */}
      {(() => {
        const points = jobMapPoints(job);
        if (points.length === 0) return null;
        return (
          <Card className="p-4 sm:p-6">
            <ExpandableRouteMap points={points} title={`Order #${job.orderNumber} · route`} />
            {points.length < 2 && job.addressUnlocked === false && (
              <p className="mt-2 text-xs text-[color:var(--bmpl-text-muted)]">
                The customer&rsquo;s pin appears here once you accept this delivery.
              </p>
            )}
          </Card>
        );
      })()}

      <Card className="p-4 sm:p-6">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="bmpl-eyebrow">Items</h2>
          <span className="text-sm font-semibold text-[color:var(--bmpl-text)]">Fee {driverFee(job.feeMinor, job.currency)}</span>
        </div>
        {job.items.length === 0 ? (
          <p className="text-sm text-[color:var(--bmpl-text-muted)]">No items listed.</p>
        ) : (
          <ul className="space-y-2">
            {job.items.map((it, i) => (
              <li key={i} className="flex items-start justify-between gap-3 border-b border-[color:var(--bmpl-border-soft)] pb-2 last:border-0 last:pb-0">
                <div className="min-w-0">
                  <p className="break-words text-sm font-medium text-[color:var(--bmpl-text)]">{it.productTitle}</p>
                  {it.variantTitle && <p className="break-words text-xs text-[color:var(--bmpl-text-muted)]">{it.variantTitle}</p>}
                </div>
                <span className="shrink-0 text-sm text-[color:var(--bmpl-text-muted)]">×{it.quantity}</span>
              </li>
            ))}
          </ul>
        )}
        {job.estimate && <p className="mt-3 text-xs text-[color:var(--bmpl-text-faint)]">Estimate: {job.estimate}</p>}
      </Card>

      {job.instructions && (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-2">Delivery instructions</h2>
          <p className="break-words text-sm text-[color:var(--bmpl-text-muted)]">{job.instructions}</p>
        </Card>
      )}

      {job.vehicle && (job.vehicle.make || job.vehicle.model || job.vehicle.licencePlate) && (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-3">Assigned vehicle</h2>
          <VehicleBlock vehicle={job.vehicle} />
        </Card>
      )}

      <Card className="p-4 sm:p-6">
        <h2 className="bmpl-eyebrow mb-3">Timeline</h2>
        <Timeline entries={job.timeline} />
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------- sub-blocks */

/**
 * "Open in Maps" for either end of the job. Deliberately identical for pickup and
 * drop-off: the driver learns one control, and both open the device's own maps
 * app rather than an embedded map they cannot navigate with.
 */
function NavigateButton({ url, label }: { url: string; label: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="mt-2 inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-bmpl-md bg-belize-blue px-4 text-sm font-semibold text-white transition hover:bg-belize-deep sm:w-auto"
    >
      {label}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" className="h-4 w-4" aria-hidden>
        <path d="M7 17 17 7M9 7h8v8" />
      </svg>
    </a>
  );
}

function PickupBlock({ pickup, vendorName }: { pickup: PickupLocation | null; vendorName?: string | null }) {
  // Decide the whole view once, safely, so a null pickup can never be
  // dereferenced here (BMPL-113). The API sends pickupLocation: null when the
  // vendor has no pickup location, and this page must still render.
  const view = pickupView(pickup);
  return (
    <div className="text-sm text-[color:var(--bmpl-text-muted)]">
      {vendorName && <p className="break-words font-semibold text-[color:var(--bmpl-text)]">{vendorName}</p>}

      {view.missing ? (
        <p className="mt-1 break-words text-[color:var(--bmpl-text-muted)]">
          The store hasn&rsquo;t added a pickup address yet. Contact the store or support to confirm where to collect
          this order before you set off.
        </p>
      ) : (
        <>
          {view.label && <p className="text-xs uppercase tracking-wide text-[color:var(--bmpl-text-faint)]">{view.label}</p>}
          {view.addressLine1 && <p className="mt-1 break-words">{view.addressLine1}</p>}
          {view.addressLine2 && <p className="break-words">{view.addressLine2}</p>}
          {view.cityLine && <p>{view.cityLine}</p>}

          {view.instructions && (
            <p className="mt-2 break-words rounded-bmpl-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <span className="font-semibold">From the store:</span> {view.instructions}
            </p>
          )}

          {view.navigationUrl ? (
            <NavigateButton url={view.navigationUrl} label="Navigate to the store" />
          ) : (
            view.hasAddress && (
              <p className="mt-2 text-xs text-[color:var(--bmpl-text-faint)]">
                This store hasn&rsquo;t pinned its location — use the written address above.
              </p>
            )
          )}
        </>
      )}
    </div>
  );
}

function AddressBlock({ address }: { address: Address }) {
  return (
    <div className="text-sm text-[color:var(--bmpl-text-muted)]">
      {address.fullName && <p className="break-words font-semibold text-[color:var(--bmpl-text)]">{address.fullName}</p>}
      {address.phone && (
        <p>
          <a href={`tel:${address.phone}`} className="text-belize-blue hover:underline">
            {address.phone}
          </a>
        </p>
      )}
      {address.addressLine1 && <p className="break-words">{address.addressLine1}</p>}
      {address.addressLine2 && <p className="break-words">{address.addressLine2}</p>}
      <p className="break-words">{[address.city, districtLabel(address.district)].filter(Boolean).join(', ')}</p>
    </div>
  );
}

function VehicleBlock({ vehicle }: { vehicle: Vehicle }) {
  const parts = [vehicle.color, vehicle.make, vehicle.model].filter(Boolean).join(' ');
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-[color:var(--bmpl-text-muted)]">
      {vehicle.type && <Badge tone="brand">{vehicle.type}</Badge>}
      {parts && <span className="min-w-0 break-words font-medium text-[color:var(--bmpl-text)]">{parts}</span>}
      {vehicle.licencePlate && <Badge tone="neutral">Plate: {vehicle.licencePlate}</Badge>}
    </div>
  );
}

function Timeline({ entries }: { entries: TimelineEntry[] }) {
  if (!entries || entries.length === 0) {
    return <p className="text-sm text-[color:var(--bmpl-text-muted)]">No activity yet.</p>;
  }
  return (
    <ol className="space-y-3">
      {entries.map((e, i) => (
        <li key={i} className="flex gap-3">
          <div className="mt-1 flex flex-col items-center">
            <span className="h-2 w-2 rounded-full bg-belize-blue" aria-hidden />
            {i < entries.length - 1 && <span className="mt-1 w-px flex-1 bg-slate-200" aria-hidden />}
          </div>
          <div className="pb-1">
            <p className="text-sm font-medium text-[color:var(--bmpl-text)]">{e.label ?? (e.status ? e.status.replace(/_/g, ' ') : 'Update')}</p>
            {e.at && <p className="text-xs text-[color:var(--bmpl-text-faint)]">{formatDate(e.at)}</p>}
            {e.note && <p className="mt-0.5 break-words text-sm text-[color:var(--bmpl-text-muted)]">{e.note}</p>}
          </div>
        </li>
      ))}
    </ol>
  );
}

/* ----------------------------------------------------------- action panel */

function ActionPanel({ job, onDone }: { job: JobDetail; onDone: () => Promise<void> }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const errAlert = err && (
    <Alert tone="error" className="mb-4">
      {err}
    </Alert>
  );

  switch (job.status) {
    case 'ASSIGNED':
      return (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-2">New delivery request</h2>
          <p className="mb-4 text-sm text-[color:var(--bmpl-text-muted)]">Accept this job to start the delivery, or decline it with a reason.</p>
          {errAlert}
          <AssignedActions job={job} busy={busy} setBusy={setBusy} setErr={setErr} onDone={onDone} router={router} />
        </Card>
      );

    case 'DRIVER_ACCEPTED':
      return (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-2">Confirm pickup</h2>
          <p className="mb-4 text-sm text-[color:var(--bmpl-text-muted)]">Enter the pickup PIN the vendor gives you at hand-off.</p>
          {errAlert}
          <PinAction
            label="Confirm pickup"
            pinLabel="Pickup PIN"
            busy={busy}
            onSubmit={(pin) => run(async () => {
              await api.post(`/driver/jobs/${job.id}/confirm-pickup`, { pin });
              await onDone();
            })}
          />
        </Card>
      );

    case 'PICKUP_CONFIRMED':
      return (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-2">On the way</h2>
          <p className="mb-4 text-sm text-[color:var(--bmpl-text-muted)]">Start the delivery once you&rsquo;re heading to the customer.</p>
          {errAlert}
          <Button
            className="w-full sm:w-auto"
            disabled={busy}
            onClick={() => run(async () => {
              await api.post(`/driver/jobs/${job.id}/in-transit`);
              await onDone();
            })}
          >
            {busy ? <Spinner className="h-4 w-4" /> : 'Start delivery (on the way)'}
          </Button>
        </Card>
      );

    case 'IN_TRANSIT':
      return (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-2">In transit</h2>
          <p className="mb-4 text-sm text-[color:var(--bmpl-text-muted)]">Let the customer know you&rsquo;re almost there.</p>
          {errAlert}
          <Button
            className="w-full sm:w-auto"
            disabled={busy}
            onClick={() => run(async () => {
              await api.post(`/driver/jobs/${job.id}/arriving`);
              await onDone();
            })}
          >
            {busy ? <Spinner className="h-4 w-4" /> : 'Mark arriving'}
          </Button>
        </Card>
      );

    case 'ARRIVING':
      return (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-2">Complete delivery</h2>
          <p className="mb-4 text-sm text-[color:var(--bmpl-text-muted)]">Enter the delivery PIN the recipient gives you and confirm the drop-off.</p>
          {errAlert}
          <CompleteDeliveryForm job={job} busy={busy} setBusy={setBusy} setErr={setErr} onDone={onDone} />
        </Card>
      );

    case 'DELIVERED':
      return (
        <Card className="p-4 sm:p-6">
          <h2 className="bmpl-eyebrow mb-3">Delivery completed</h2>
          <Alert tone="success" className="mb-4">
            This delivery is complete.
          </Alert>
          {job.recipientName && (
            <p className="break-words text-sm text-[color:var(--bmpl-text-muted)]">
              Received by <b className="text-[color:var(--bmpl-text)]">{job.recipientName}</b>
            </p>
          )}
          {job.podPhotoUrls.length > 0 && (
            <div className="mt-3">
              <Label>Proof of delivery</Label>
              <div className="mt-1.5 flex flex-wrap gap-2">
                {job.podPhotoUrls.map((u, i) => (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img key={i} src={u} alt="Proof of delivery" className="h-20 w-20 rounded-bmpl-md border border-slate-200 object-cover" />
                ))}
              </div>
            </div>
          )}
        </Card>
      );

    default:
      return null;
  }
}

/* ------------------------------------------------------ assigned actions */

function AssignedActions({
  job,
  busy,
  setBusy,
  setErr,
  onDone,
  router,
}: {
  job: JobDetail;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setErr: (m: string | null) => void;
  onDone: () => Promise<void>;
  router: ReturnType<typeof useRouter>;
}) {
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');

  async function accept() {
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/driver/jobs/${job.id}/accept`);
      await onDone();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function decline(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/driver/jobs/${job.id}/decline`, { reason });
      router.push('/dashboard/driver/jobs');
    } catch (err) {
      setErr(errMessage(err));
      setBusy(false);
    }
  }

  if (declining) {
    return (
      <form onSubmit={decline} className="space-y-3">
        <Field label="Reason for declining" htmlFor="decline-reason">
          <Textarea
            id="decline-reason"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Let us know why you can't take this delivery."
            required
          />
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="destructive" disabled={busy || reason.trim().length === 0}>
            {busy ? <Spinner className="h-4 w-4" /> : 'Submit decline'}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setDeclining(false)}>
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
      <Button className="w-full sm:w-auto" disabled={busy} onClick={accept}>
        {busy ? <Spinner className="h-4 w-4" /> : 'Accept'}
      </Button>
      <Button className="w-full sm:w-auto" type="button" variant="outline" disabled={busy} onClick={() => setDeclining(true)}>
        Decline
      </Button>
    </div>
  );
}

/* -------------------------------------------------------------- pin action */

function PinAction({
  label,
  pinLabel,
  busy,
  onSubmit,
}: {
  label: string;
  pinLabel: string;
  busy: boolean;
  onSubmit: (pin: string) => void;
}) {
  const [pin, setPin] = useState('');

  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit(pin.trim());
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label={pinLabel} htmlFor="pin-input">
        <Input
          id="pin-input"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          placeholder="Enter code"
          required
        />
      </Field>
      <Button type="submit" className="w-full sm:w-auto" disabled={busy || pin.trim().length === 0}>
        {busy ? <Spinner className="h-4 w-4" /> : label}
      </Button>
    </form>
  );
}

/* --------------------------------------------------- complete delivery form */

function CompleteDeliveryForm({
  job,
  busy,
  setBusy,
  setErr,
  onDone,
}: {
  job: JobDetail;
  busy: boolean;
  setBusy: (b: boolean) => void;
  setErr: (m: string | null) => void;
  onDone: () => Promise<void>;
}) {
  const [pin, setPin] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [notes, setNotes] = useState('');
  const [photoKeys, setPhotoKeys] = useState<string[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);

  async function addPhoto(file: File) {
    setPhotoBusy(true);
    setErr(null);
    try {
      const key = await uploadFile(`/driver/jobs/${job.id}/pod/upload`, file);
      setPhotoKeys((k) => [...k, key]);
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setPhotoBusy(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/driver/jobs/${job.id}/confirm-delivery`, {
        pin: pin.trim(),
        recipientName: recipientName.trim(),
        notes: notes.trim() || undefined,
        podPhotoKeys: photoKeys.length > 0 ? photoKeys : undefined,
      });
      await onDone();
    } catch (err) {
      setErr(errMessage(err));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Delivery PIN" htmlFor="delivery-pin" hint="The recipient gives you this code.">
        <Input
          id="delivery-pin"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={pin}
          onChange={(e) => setPin(e.target.value)}
          placeholder="Enter code"
          required
        />
      </Field>

      <Field label="Recipient name" htmlFor="recipient-name">
        <Input
          id="recipient-name"
          value={recipientName}
          onChange={(e) => setRecipientName(e.target.value)}
          placeholder="Who received the delivery?"
          required
        />
      </Field>

      <Field label="Notes" htmlFor="delivery-notes" hint="Optional">
        <Textarea id="delivery-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>

      <div>
        <Label>Proof of delivery photo</Label>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          {photoKeys.map((k) => (
            <Badge key={k} tone="success">
              Photo added
            </Badge>
          ))}
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[color:var(--bmpl-border)] px-3 py-1.5 text-sm font-semibold text-[color:var(--bmpl-text)] transition hover:border-belize-blue hover:bg-belize-blue/5">
            {photoBusy ? <Spinner className="h-4 w-4" /> : 'Add photo'}
            <input
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              disabled={photoBusy}
              onChange={(e) => e.target.files?.[0] && addPhoto(e.target.files[0])}
            />
          </label>
        </div>
        <p className="mt-1 text-xs text-[color:var(--bmpl-text-faint)]">Optional</p>
      </div>

      <Button type="submit" className="w-full sm:w-auto" disabled={busy || photoBusy || pin.trim().length === 0 || recipientName.trim().length === 0}>
        {busy ? <Spinner className="h-4 w-4" /> : 'Complete delivery'}
      </Button>
    </form>
  );
}
