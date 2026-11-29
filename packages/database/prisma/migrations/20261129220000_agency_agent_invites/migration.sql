-- Additive only: one new enum, one new table, one new audit action. No existing column changes.
-- Nothing wrote RealEstateAgentProfile.agencyId, so an agency could never have agents. An agency
-- manager invites an approved agent; the agent accepts (consent). One row per (agency, agent) so a
-- repeated invite is idempotent and a later re-invite reuses the row.
CREATE TYPE "AgencyInviteStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'CANCELLED', 'ENDED');

CREATE TABLE "agency_agent_invites" (
    "id" TEXT NOT NULL,
    "agencyId" TEXT NOT NULL,
    "agentProfileId" TEXT NOT NULL,
    "invitedByUserId" TEXT NOT NULL,
    "status" "AgencyInviteStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agency_agent_invites_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "agency_agent_invites_agencyId_agentProfileId_key" ON "agency_agent_invites"("agencyId", "agentProfileId");
CREATE INDEX "agency_agent_invites_agentProfileId_status_idx" ON "agency_agent_invites"("agentProfileId", "status");

ALTER TABLE "agency_agent_invites" ADD CONSTRAINT "agency_agent_invites_agencyId_fkey" FOREIGN KEY ("agencyId") REFERENCES "agency_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "agency_agent_invites" ADD CONSTRAINT "agency_agent_invites_agentProfileId_fkey" FOREIGN KEY ("agentProfileId") REFERENCES "real_estate_agent_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'AGENCY_AGENT_LINK_CHANGED';
