-- The Membership table becomes OrgMembership, and every column and object that named
-- it follows. A rename keeps the rows, the foreign keys and the row-level security flag.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "Membership" RENAME TO "OrgMembership";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "Membership_pkey" TO "OrgMembership_pkey";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "Membership_userId_fkey" TO "OrgMembership_userId_fkey";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "Membership_organizationId_fkey" TO "OrgMembership_organizationId_fkey";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "Membership_learnerProfileId_fkey" TO "OrgMembership_learnerProfileId_fkey";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "Membership_expertProfileId_fkey" TO "OrgMembership_expertProfileId_fkey";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "Membership_rateCardOverrideId_fkey" TO "OrgMembership_rateCardOverrideId_fkey";
ALTER INDEX "Membership_organizationId_role_status_idx" RENAME TO "OrgMembership_organizationId_role_status_idx";
ALTER INDEX "Membership_organizationId_persona_status_idx" RENAME TO "OrgMembership_organizationId_persona_status_idx";
ALTER INDEX "Membership_userId_status_idx" RENAME TO "OrgMembership_userId_status_idx";
ALTER INDEX "Membership_learnerProfileId_idx" RENAME TO "OrgMembership_learnerProfileId_idx";
ALTER INDEX "Membership_expertProfileId_idx" RENAME TO "OrgMembership_expertProfileId_idx";
ALTER INDEX "Membership_departmentLabel_idx" RENAME TO "OrgMembership_departmentLabel_idx";
ALTER INDEX "Membership_rateCardOverrideId_idx" RENAME TO "OrgMembership_rateCardOverrideId_idx";
ALTER INDEX "Membership_userId_organizationId_key" RENAME TO "OrgMembership_userId_organizationId_key";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "membership_persona_matches_profile" TO "org_membership_persona_matches_profile";
ALTER TABLE "OrgMembership" RENAME CONSTRAINT "membership_member_has_persona" TO "org_membership_member_has_persona";
ALTER TABLE "OrgMembership" ENABLE ROW LEVEL SECURITY;

ALTER TABLE "ProgramAssignment" RENAME COLUMN "membershipId" TO "orgMembershipId";
ALTER TABLE "ProgramAssignment" RENAME CONSTRAINT "ProgramAssignment_membershipId_fkey" TO "ProgramAssignment_orgMembershipId_fkey";
ALTER INDEX "ProgramAssignment_membershipId_periodEnd_idx" RENAME TO "ProgramAssignment_orgMembershipId_periodEnd_idx";
ALTER INDEX "ProgramAssignment_programId_membershipId_periodStart_key" RENAME TO "ProgramAssignment_programId_orgMembershipId_periodStart_key";

ALTER TABLE "UsageLedgerEntry" RENAME COLUMN "membershipId" TO "orgMembershipId";
ALTER INDEX "UsageLedgerEntry_membershipId_createdAt_idx" RENAME TO "UsageLedgerEntry_orgMembershipId_createdAt_idx";

ALTER TABLE "OrgAuditLog" RENAME COLUMN "actorMembershipId" TO "actorOrgMembershipId";
ALTER TABLE "OrgAuditLog" RENAME COLUMN "targetMembershipId" TO "targetOrgMembershipId";
ALTER INDEX "OrgAuditLog_actorMembershipId_idx" RENAME TO "OrgAuditLog_actorOrgMembershipId_idx";
ALTER INDEX "OrgAuditLog_targetMembershipId_idx" RENAME TO "OrgAuditLog_targetOrgMembershipId_idx";

ALTER TABLE "OrgDataExportJob" RENAME COLUMN "requestedByMembershipId" TO "requestedByOrgMembershipId";

COMMIT;
