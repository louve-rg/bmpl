'use client';

import { useState } from 'react';
import { PageHeader } from '../../../../components/ui';
import { ServiceAreasSection } from '../../../../components/driver/ServiceAreasSection';
import { DriverBreadcrumb } from '../../../../components/driver/DriverBreadcrumb';
import { DriverEligibilityPanel } from '../../../../components/driver/DriverEligibilityPanel';
import { DriverPageShell } from '../../../../components/driver/dashboard-data';

export default function DriverServiceAreasPage() {
  // Bumped after every successful service-area save so the panel below
  // re-reads `/driver/eligibility` instead of repeating a stale
  // NO_SERVICE_AREAS reason the driver just fixed on this very page.
  const [eligibilityRefreshKey, setEligibilityRefreshKey] = useState(0);

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <DriverBreadcrumb current="Service Areas" />
      <PageHeader
        title="Service Areas"
        description="Deliveries are only offered to you in the districts you cover here."
      />
      <DriverPageShell>
        {(data, reload) => {
          const onSaved = async () => {
            await reload();
            setEligibilityRefreshKey((k) => k + 1);
          };
          return (
            <div className="space-y-5">
              {/* Same component as My Deliveries — why dispatch currently has
                  nothing for this driver, including having no active service
                  areas at all, which is exactly what this screen edits. */}
              <DriverEligibilityPanel refreshKey={eligibilityRefreshKey} />

              <ServiceAreasSection serviceAreas={data.serviceAreas} onDone={onSaved} />
            </div>
          );
        }}
      </DriverPageShell>
    </div>
  );
}
