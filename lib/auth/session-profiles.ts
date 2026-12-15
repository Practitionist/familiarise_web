import type { Prisma } from "@prisma/client";
import { personasOf } from "@/lib/auth/personas";

const PROFILE_ID = { select: { id: true } } as const;

/**
 * What `customSession` reads beside the Better Auth user row: the five profile
 * ids (the personas come from the expert and learner rows) and the ACTIVE
 * memberships with their organisation, in one joined statement.
 */
export const SESSION_PROFILES_AND_MEMBERSHIPS_SELECT = {
  expertProfile: PROFILE_ID,
  learnerProfile: PROFILE_ID,
  staffProfile: PROFILE_ID,
  adminProfile: PROFILE_ID,
  orgWorkspaceProfile: PROFILE_ID,
  orgMemberships: {
    where: { status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
    select: {
      role: true,
      persona: true,
      organizationId: true,
      departmentLabel: true,
      organization: {
        select: {
          id: true,
          name: true,
          slug: true,
          brandingProfile: { select: { logo: true } },
          status: true,
          canSponsor: true,
          canHost: true,
          billingAccount: {
            select: {
              id: true,
              fundingSource: true,
              walletBalancePaise: true,
            },
          },
        },
      },
    },
  },
} as const satisfies Prisma.UserSelect;

export type SessionProfilesAndMemberships = Prisma.UserGetPayload<{
  select: typeof SESSION_PROFILES_AND_MEMBERSHIPS_SELECT;
}>;

/**
 * The session's profile ids, personas and active-organisation memberships,
 * from the one row `SESSION_PROFILES_AND_MEMBERSHIPS_SELECT` reads.
 */
export function sessionProfilesAndMemberships(
  row: SessionProfilesAndMemberships | null,
) {
  const profiles = {
    expertProfileId: row?.expertProfile?.id ?? null,
    learnerProfileId: row?.learnerProfile?.id ?? null,
    staffProfileId: row?.staffProfile?.id ?? null,
    adminProfileId: row?.adminProfile?.id ?? null,
    orgWorkspaceProfileId: row?.orgWorkspaceProfile?.id ?? null,
  };
  // Labels are resolved at render time (lib/labels/org-labels.ts), so the hot
  // session payload stays flat and small.
  const organizationMemberships = (row?.orgMemberships ?? [])
    .filter((m) => m.organization.status === "ACTIVE")
    .map((m) => ({
      organizationId: m.organization.id,
      organizationName: m.organization.name,
      organizationSlug: m.organization.slug,
      organizationLogo: m.organization.brandingProfile?.logo ?? null,
      role: m.role,
      persona: m.persona,
      departmentLabel: m.departmentLabel,
      canSponsor: m.organization.canSponsor,
      canHost: m.organization.canHost,
      fundingSource: m.organization.billingAccount?.fundingSource ?? null,
      // The bare payload types BigInt; the session carries a number of paise.
      walletBalancePaise: paiseOrNull(
        m.organization.billingAccount?.walletBalancePaise,
      ),
    }));
  return { profiles, personas: personasOf(profiles), organizationMemberships };
}

function paiseOrNull(value: bigint | number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}
