'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { realEstateApi } from '../../../../../lib/realestate';
import { PropertyForm } from '../../../../../components/realestate/PropertyForm';
import { PropertyOwnerGate } from '../../../../../components/realestate/PropertyOwnerGate';
import { Alert, PageHeader } from '../../../../../components/ui';
import type { ApiError } from '../../../../../lib/api';

export default function NewListingPage() {
  const router = useRouter();
  const [forbidden, setForbidden] = useState(false);
  // Saving a listing needs an owner profile. Say so before the form is filled, not after.
  const [needsProfile, setNeedsProfile] = useState(false);
  useEffect(() => {
    let active = true;
    realEstateApi.owner
      .getProfile()
      .then((p) => active && setNeedsProfile(!p))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  if (forbidden) return <PropertyOwnerGate />;

  return (
    <div className="mx-auto max-w-3xl">
      <Link href="/dashboard/property-owner/listings" className="text-sm font-medium text-[color:var(--bmpl-link)] hover:underline">
        ← Listings
      </Link>
      <div className="mt-2">
        <PageHeader eyebrow="Property owner" title="New listing" description="Save the details, then add photos and submit for review." />
      </div>
      {needsProfile && (
        <div className="mb-4">
          <Alert tone="warning" title="Create your owner profile first">
            A listing cannot be saved without it.{' '}
            <Link href="/dashboard/property-owner/profile" className="font-medium underline">
              Go to your owner profile
            </Link>
          </Alert>
        </div>
      )}
      <PropertyForm
        continuingLabel="Saved. Opening photos…"
        submitLabel="Save and Continue"
        onSubmit={async (body) => {
          try {
            const created = await realEstateApi.owner.createListing(body);
            router.push(`/dashboard/property-owner/listings/${created.id}?saved=1`);
          } catch (e) {
            if ((e as ApiError).status === 403) {
              setForbidden(true);
              return;
            }
            throw e;
          }
        }}
      />
    </div>
  );
}
