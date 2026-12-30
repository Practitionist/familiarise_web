/** Which accounts the daily `purge-unverified-users` job may touch: docs/compliance/07-contacts-invitations-and-sign-in-data.md. */
import type { Prisma } from "@prisma/client";
import {
  DORMANT_ACCOUNT_MONTHS,
  UNFINISHED_ACCOUNT_TTL_DAYS,
  UNVERIFIED_ACCOUNT_TTL_DAYS,
} from "@/lib/auth/unfinished-account";
import { OPEN_ERASURE_STATUSES } from "@/lib/backoffice/queue-predicates";

export const daysBefore = (now: Date, days: number) =>
  new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

function dormantSince(now: Date): Date {
  const since = new Date(now);
  since.setUTCMonth(since.getUTCMonth() - DORMANT_ACCOUNT_MONTHS);
  return since;
}

/** Taken back by the owner or refused by an admin; one the job closed names its own `retryAfter`. */
const CLOSED_FOR_A_YEAR: Prisma.ErasureRequestWhereInput = {
  retryAfter: null,
  status: { in: ["WITHDRAWN", "REJECTED"] },
};

/**
 * A consumer that nothing hangs off: no profile, booking, payment, invoice,
 * referral or referral credit, membership, open waiting place, erasure request,
 * grievance, support ticket, report or product purchase. A referral code counts
 * once somebody used it, and an erasure request unless it was taken back.
 */
export const NOTHING_ATTACHED: Prisma.UserWhereInput = {
  role: "USER",
  erasedAt: null,
  expertProfile: { is: null },
  learnerProfile: { is: null },
  staffProfile: { is: null },
  adminProfile: { is: null },
  orgWorkspaceProfile: { is: null },
  payments: { none: {} },
  consumerInvoices: { none: {} },
  appointmentParticipations: { none: {} },
  referralCredits: { none: {} },
  referral: { is: null },
  NOT: { referralCode: { is: { referrals: { some: {} } } } },
  orgMemberships: { none: {} },
  eventWaitlists: { none: { status: { in: ["WAITING", "NOTIFIED"] } } },
  windowBackupInterests: {
    none: { status: { in: ["WAITING", "NOTIFIED"] } },
  },
  erasureRequests: { none: { status: { not: "WITHDRAWN" } } },
  dpdpGrievances: { none: {} },
  supportCasesSubmitted: { none: {} },
  supportCasesRequested: { none: {} },
  reportsSubmitted: { none: {} },
  reportsReceived: { none: {} },
  digitalProductPurchases: { none: {} },
  digitalProductReports: { none: {} },
};

/**
 * A never-verified account created with a password more than 7 days ago, with no
 * other sign-in method. Re-applied in the delete itself, so a user who verifies
 * mid-run is never removed.
 */
export function unverifiedUserPurgeWhere(now: Date): Prisma.UserWhereInput {
  return {
    ...NOTHING_ATTACHED,
    emailVerified: false,
    createdAt: { lt: daysBefore(now, UNVERIFIED_ACCOUNT_TTL_DAYS) },
    accounts: { every: { providerId: "credential" } },
  };
}

/**
 * A verified account, whatever its sign-in method, that did not finish onboarding
 * within 30 days of creation. A date of birth refused as under 18 is never stored,
 * so those accounts are among them. One its owner chose to keep is spared for 12 months.
 */
export function unfinishedUserPurgeWhere(now: Date): Prisma.UserWhereInput {
  return {
    ...NOTHING_ATTACHED,
    erasureRequests: {
      none: {
        OR: [
          { status: { not: "WITHDRAWN" } },
          { ...CLOSED_FOR_A_YEAR, completedAt: { gte: dormantSince(now) } },
        ],
      },
    },
    emailVerified: true,
    onboardingCompleted: false,
    createdAt: { lt: daysBefore(now, UNFINISHED_ACCOUNT_TTL_DAYS) },
  };
}

/**
 * Verified, never finished onboarding, kept by something and no sign-in for 12 months. A payment, support
 * case, report or privacy complaint, open or closed, keeps the account for good. An account the 30-day
 * rule covers is never one of these. `ownRequestId` is the request being carried out.
 */
export function dormantAccountWhere(
  now: Date,
  ownRequestId?: string,
): Prisma.UserWhereInput {
  const since = dormantSince(now);
  return {
    role: "USER",
    erasedAt: null,
    emailVerified: true,
    onboardingCompleted: false,
    NOT: unfinishedUserPurgeWhere(now),
    sessions: { none: {} },
    payments: { none: {} },
    consumerInvoices: { none: {} },
    supportCasesRequested: { none: {} },
    supportCasesSubmitted: { none: {} },
    reportsSubmitted: { none: {} },
    reportsReceived: { none: {} },
    digitalProductReports: { none: {} },
    dpdpGrievances: { none: {} },
    orgMemberships: { none: { role: "OWNER", status: "ACTIVE" } },
    erasureRequests: {
      none: {
        ...(ownRequestId ? { id: { not: ownRequestId } } : {}),
        OR: [
          { status: { in: OPEN_ERASURE_STATUSES } },
          { retryAfter: { gt: now } },
          { ...CLOSED_FOR_A_YEAR, completedAt: { gte: since } },
        ],
      },
    },
    banned: false,
    OR: [
      { lastSignInAt: { lt: since } },
      { lastSignInAt: null, createdAt: { lt: since } },
    ],
  };
}
