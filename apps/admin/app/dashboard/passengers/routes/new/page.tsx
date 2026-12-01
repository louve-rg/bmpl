'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api, type ApiError } from '../../../../../lib/api';
import { adminCrumbs } from '../../../../../lib/admin-nav';
import { Alert, Button, EmptyState, Field, PageHeader, Select, Spinner } from '../../../../../components/ui';
import { RouteFields } from '../_components/RouteFields';
import { StopsEditor } from '../_components/StopsEditor';
import {
  buildCreatePayload,
  emptyRouteDraft,
  type FieldErrors,
  type RouteDraft,
  type StopDraft,
} from '../_lib/route-form';

/**
 * Declare a route on an operator's behalf (POST /admin/passengers/routes).
 *
 * The route BELONGS to the operator picked here and inherits that operator's
 * side of the simulation boundary -- admin authorship changes who typed it in,
 * not whose service it is. Nothing is pre-filled: the towns, name, fare and
 * stops are the operator's facts, entered by a person, never defaulted.
 */

interface ProviderOption {
  id: string;
  businessName: string;
  city: string | null;
  isActive: boolean;
  isTest: boolean;
}

export default function NewPassengerRoutePage() {
  const router = useRouter();
  const [providers, setProviders] = useState<ProviderOption[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [canModerate, setCanModerate] = useState<boolean | null>(null);
  const [providerId, setProviderId] = useState('');
  const [draft, setDraft] = useState<RouteDraft>(emptyRouteDraft);
  const [stops, setStops] = useState<StopDraft[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [serverErr, setServerErr] = useState<string | null>(null);

  function loadProviders() {
    setLoadErr(null);
    setProviders(null);
    api
      .get<ProviderOption[]>('/admin/passengers/providers')
      .then(setProviders)
      .catch((e: unknown) => setLoadErr((e as ApiError).message ?? 'Could not load transport operators.'));
  }

  useEffect(() => {
    loadProviders();
    api
      .get<{ adminPermissions?: string[] }>('/me')
      .then((me) => setCanModerate((me.adminPermissions ?? []).includes('passengers.moderate')))
      .catch(() => setCanModerate(false));
  }, []);

  async function submit() {
    setServerErr(null);
    if (!providerId) {
      setErrors({ providerProfileId: 'Choose the operator this route belongs to.' });
      return;
    }
    const built = buildCreatePayload(draft, providerId, stops);
    if (!built.ok) {
      // Stop issues arrive as `stops.<i>.<field>`; the editor reads `<i>.<field>`.
      const mapped: FieldErrors = {};
      for (const [k, v] of Object.entries(built.errors)) mapped[k.startsWith('stops.') ? k.slice(6) : k] = v;
      setErrors(mapped);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      const created = await api.post<{ id: string }>('/admin/passengers/routes', built.payload);
      router.push(`/dashboard/passengers/routes/${created.id}`);
    } catch (e) {
      setServerErr((e as ApiError).message ?? 'Could not create this route.');
      setBusy(false);
    }
  }

  const crumbs = adminCrumbs(['Passengers', '/dashboard/passengers'], 'New route');
  const header = (
    <PageHeader
      breadcrumbs={crumbs}
      title="New route"
      description="Declare a route for a transport operator. The operator owns it; you are entering it on their behalf."
    />
  );

  if (canModerate === false) {
    return (
      <div className="mx-auto max-w-4xl">
        {header}
        <EmptyState
          title="You can’t create routes"
          description="Creating a route needs the passengers.moderate permission. You can still view routes."
          action={
            <Link href="/dashboard/passengers" className="text-sm font-medium text-belize-blue hover:underline">
              ← Passengers
            </Link>
          }
        />
      </div>
    );
  }

  if (loadErr) {
    return (
      <div className="mx-auto max-w-4xl">
        {header}
        <Alert tone="error">{loadErr}</Alert>
        <Button size="sm" variant="outline" className="mt-4" onClick={loadProviders}>
          Try again
        </Button>
      </div>
    );
  }

  if (providers === null || canModerate === null) {
    return (
      <div className="mx-auto max-w-4xl">
        {header}
        <div className="flex items-center gap-2 text-sm text-slate-500">
          <Spinner /> Loading operators…
        </div>
      </div>
    );
  }

  // A suspended operator cannot publish (the API refuses), so they are not offered.
  const usable = providers.filter((p) => p.isActive);

  if (usable.length === 0) {
    return (
      <div className="mx-auto max-w-4xl">
        {header}
        <EmptyState
          title="No active transport operators"
          description="A route belongs to an operator, and none is registered and active yet. Operators register and are approved first; routes come after."
          action={
            <Link href="/dashboard/passengers" className="text-sm font-medium text-belize-blue hover:underline">
              ← Passengers
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      {header}

      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-5">
        <Field label="Operator" htmlFor="route-provider" error={errors.providerProfileId}>
          <Select id="route-provider" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
            <option value="">Select an operator…</option>
            {usable.map((p) => (
              <option key={p.id} value={p.id}>
                {p.businessName}
                {p.city ? ` · ${p.city}` : ''}
                {p.isTest ? ' · simulation' : ''}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="rounded-bmpl-xl border border-slate-200 bg-white p-5">
        <RouteFields draft={draft} onChange={setDraft} errors={errors} />
      </div>

      <section aria-labelledby="new-route-stops-h">
        <h2 id="new-route-stops-h" className="mb-1 text-base font-semibold text-belize-navy">
          Stops (optional)
        </h2>
        <p className="mb-3 text-sm text-slate-600">
          Intermediate stops in running order. They can be added or changed later until a departure is published.
        </p>
        <StopsEditor stops={stops} onChange={setStops} errors={errors} />
      </section>

      {serverErr && <Alert tone="error">{serverErr}</Alert>}

      <div className="flex justify-end gap-2">
        <Link
          href="/dashboard/passengers"
          className="inline-flex items-center rounded-bmpl-md px-3 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100"
        >
          Cancel
        </Link>
        <Button variant="primary" disabled={busy} onClick={() => void submit()}>
          {busy ? 'Creating…' : 'Create route'}
        </Button>
      </div>
    </div>
  );
}
