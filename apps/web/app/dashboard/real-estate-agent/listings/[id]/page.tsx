'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { realEstateApi } from '../../../../../lib/realestate';
import { ListingManager } from '../../../../../components/realestate/ListingManager';
import { AgentGate } from '../../../../../components/realestate/AgentGate';
import type { AgentAgencyContext } from '../../../../../components/realestate/AgencyListingControl';

export default function AgentListingDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [forbidden, setForbidden] = useState(false);
  // The agent's own profile says which agency (if any) they belong to. A failed or empty read
  // leaves the agency control out; it never blocks the listing itself.
  const [agentAgency, setAgentAgency] = useState<AgentAgencyContext | undefined>(undefined);
  useEffect(() => {
    let active = true;
    realEstateApi.agentDashboard
      .getProfile()
      .then((p) => {
        if (!active) return;
        setAgentAgency({
          agencyId: p?.agencyId ?? null,
          agencyName: p?.agency?.name ?? null,
          assign: (listingId) => realEstateApi.agentDashboard.assignListingToAgency(listingId),
          unassign: (listingId) => realEstateApi.agentDashboard.unassignListingFromAgency(listingId),
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  if (forbidden) return <AgentGate />;
  return (
    <ListingManager
      api={realEstateApi.agentDashboard}
      listingId={id}
      listPath="/dashboard/real-estate-agent/listings"
      eyebrow="Real-estate agent"
      onForbidden={() => setForbidden(true)}
      agentAgency={agentAgency}
    />
  );
}
