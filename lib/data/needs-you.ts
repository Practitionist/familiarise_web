import prisma from "@/lib/prisma";
import type { AppointmentStatus, Prisma, TrialStatus } from "@prisma/client";
import type { Scope } from "@/lib/api/scope/parse";
import {
  ORG_SCOPE_READABLE_STATUSES,
  scopeToPlanHostWhere,
} from "@/lib/api/scope/parse";
import {
  ANSWERABLE_CONSULTATION,
  ANSWERABLE_MENTORSHIP,
} from "@/lib/booking/request-cohort";
import { runBounded } from "@/lib/db/bounded";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import { RESTORABLE_ORIGINS } from "@/lib/appointments/lapsed-move";
import { requestHoldDeadline } from "@/lib/dashboard/money-state";
import { readPayoutRequirements } from "@/lib/data/expert-payout-setup";
import type { PayoutRequirements } from "@/lib/payments/payouts/payout-requirements";

/**
 * Cross-context "needs you" roll-up for an expert.
 *
 * ADR 19 splits the dashboards by the org-ness of the underlying work, and
 * accepts as a known cost that "an expert who works through an organization
 * now visits two dashboards". It also states the only sanctioned remedy: a
 * cross-context summary "would have to be built as a derived read rather than
 * by re-merging the views". This is that derived read.
 *
 * It deliberately returns COUNTS AND LINKS ONLY. It does not return rows, and
 * nothing renders from it in place — every item routes the user into the
 * dashboard that owns the work, which is what keeps each number authoritative
 * in exactly one place.
 */

export interface NeedsYouContext {
  /** Null for the personal B2C context. */
  organizationId: string | null;
  label: string;
  /** Booking requests waiting for this expert to allocate slots. */
  pendingRequests: number;
  /** Where to send someone who clicks through. */
  href: string;
}

export interface NeedsYouSummary {
  contexts: NeedsYouContext[];
  total: number;
}

/** A booking someone asked to move, still inside that request's deadline. It keeps its status and its time. */
export function openMoveWhere(now: Date) {
  return {
    rescheduleRequests: {
      some: { status: "PENDING_REVIEW", ...answerableBy(now) },
    },
  } satisfies Prisma.AppointmentWhereInput;
}

/**
 * What waits on an answer: a new request, or a booking with an open move.
 * Requests split on the plan's HOST org (`scopeToPlanHostWhere`): personal is
 * every request on a plan no org hosts, sponsor-tagged or not, so a sponsored
 * learner's request reaches the expert who must answer it. Exported because
 * the Home badge, NeedsYou and the inbox count the same cohort.
 */
export function pendingConsultationWhere(
  expertProfileId: string,
  scope: Scope,
  now: Date = new Date(),
): Prisma.ConsultationWhereInput {
  return {
    AND: [
      {
        OR: [
          consultationRequestWhere(expertProfileId, scope, "PENDING"),
          {
            ...consultationRequestWhere(expertProfileId, scope, "APPROVED"),
            appointment: openMoveWhere(now),
          },
        ],
      },
      ANSWERABLE_CONSULTATION,
      { NOT: { appointment: lapsedMoveWhere(now) } },
    ],
  };
}

/**
 * A booking an earlier build put back to PENDING for a move whose deadline has
 * passed: it reads as the original (withLapsedMoveRestored), so it is no
 * request to answer.
 */
export function lapsedMoveWhere(now: Date): Prisma.AppointmentWhereInput {
  return {
    rescheduleRequests: {
      some: {
        status: { in: RESCHEDULE_OPEN_STATUSES },
        NOT: answerableBy(now),
        originStatus: { in: RESTORABLE_ORIGINS },
      },
    },
  };
}

/** A proposal still inside its deadline: past it the original stands and nothing is left to answer. */
export function answerableBy(now: Date) {
  return {
    expiresAt: { gt: now },
  } satisfies Prisma.RescheduleRequestWhereInput;
}

/** The pending predicate at any status; Home's "Awaiting payment" row reads
 * it at APPROVED_PENDING_PAYMENT so the two cohorts share one scope. #1703 */
export function consultationRequestWhere(
  expertProfileId: string,
  scope: Scope,
  status: AppointmentStatus,
): Prisma.ConsultationWhereInput {
  return {
    status,
    consultationPlan: {
      expertProfileId,
      ...scopeToPlanHostWhere(scope),
    },
  };
}

// made Mentorship.appointment singular; the return is typed so the
// next relation rename fails tsc instead of the dashboard route (FAMILIARISE_WEB-3Y).
export function pendingMentorshipWhere(
  expertProfileId: string,
  scope: Scope,
  now: Date = new Date(),
): Prisma.MentorshipWhereInput {
  return {
    AND: [
      {
        OR: [
          mentorshipRequestWhere(expertProfileId, scope, "PENDING"),
          {
            ...mentorshipRequestWhere(expertProfileId, scope, "APPROVED"),
            appointment: openMoveWhere(now),
          },
        ],
      },
      ANSWERABLE_MENTORSHIP,
      { NOT: { appointment: lapsedMoveWhere(now) } },
    ],
    deletedAt: null,
  };
}

/** Trials split on their mentorship plan's host org, like every request. */
export function trialRequestWhere(
  expertProfileId: string,
  scope: Scope,
  statuses: TrialStatus[],
): Prisma.TrialWhereInput {
  return {
    mentorshipPlan: { ...scopeToPlanHostWhere(scope) },
    expertProfileId,
    // No `deletedAt`: every terminal trial outcome is a TrialStatus value, so
    // the status filter below is already the liveness test. See the Trial model.
    status: { in: statuses },
  };
}

/**
 * A booking being moved, not newly requested: an open proposal, or sessions an
 * earlier build released that are not yet re-placed.
 */
export const BEING_MOVED = {
  OR: [
    { rescheduleRequests: { some: { status: "PENDING_REVIEW" } } },
    {
      occurrences: {
        some: {
          isTentative: true,
          completionStatus: "RESCHEDULED",
          deletedAt: null,
        },
      },
    },
  ],
} satisfies Prisma.AppointmentWhereInput;

/** The expert's own open proposal waits on the client, never on them. */
const AWAITING_CLIENT_ANSWER = {
  appointment: {
    rescheduleRequests: {
      some: {
        status: "PENDING_REVIEW",
        initiatorRole: "EXPERT",
        proposedTimes: { some: {} },
      },
    },
  },
} satisfies Prisma.ConsultationWhereInput & Prisma.MentorshipWhereInput;

/**
 * The one "requests to answer" number: PENDING consultations and live
 * mentorships that are real requests (never an unpaid checkout in flight),
 * and bookings whose open move this expert answers;
 * a trial never waits on the expert. The nav badge, Home, NeedsYou and the request cap all
 * read it, so they cannot disagree. `db` lets a caller count inside its lock.
 */
export async function countRequestsToAnswer(
  args: { expertProfileId: string; orgScope?: Scope },
  db: RequestCounters = prisma,
): Promise<number> {
  const { consultation, mentorship } = await countRequestsToAnswerByTab(
    args,
    db,
  );
  return consultation + mentorship;
}

/** The same number split by the Requests tab its rows are listed on. */
export async function countRequestsToAnswerByTab(
  args: { expertProfileId: string; orgScope?: Scope },
  db: RequestCounters = prisma,
): Promise<{ consultation: number; mentorship: number }> {
  const cp = args.expertProfileId;
  const scope = args.orgScope ?? { kind: "personal" };
  const [consultations, mentorships] = await runBounded([
    () =>
      db.consultation.count({
        where: {
          ...pendingConsultationWhere(cp, scope),
          NOT: AWAITING_CLIENT_ANSWER,
        },
      }),
    () =>
      db.mentorship.count({
        where: {
          ...pendingMentorshipWhere(cp, scope),
          NOT: AWAITING_CLIENT_ANSWER,
        },
      }),
  ] as const);
  return { consultation: consultations, mentorship: mentorships };
}

/** A PENDING request asked for at or after this instant still holds its slots. */
export function holdingSince(
  kind: "CONSULTATION" | "MENTORSHIP",
  now: Date,
): Date {
  const releasesAt = requestHoldDeadline(kind, now) ?? now;
  return new Date(2 * now.getTime() - releasesAt.getTime());
}

/** A submitted 1:1 request still waiting on the expert inside its hold. */
export function openConsultationRequestWhere(
  expertProfileId: string,
  now: Date,
): Prisma.ConsultationWhereInput {
  return {
    status: "PENDING",
    bookingSource: "REQUEST_SUBMITTED",
    consultationPlan: { expertProfileId },
    requestedAt: { gte: holdingSince("CONSULTATION", now) },
    NOT: { appointment: BEING_MOVED },
  };
}

/**
 * The request cap's count, across every tenant: real submitted requests
 * (PENDING, REQUEST_SUBMITTED, still inside their hold, not a booking being
 * moved); a trial never waits on the expert. No appointment arm, so an unallocated
 * request counts, and no direct checkout ever does. Call it inside the cap
 * lock with `tx`.
 */
export async function countOpenRequestsForCap(
  expertProfileId: string,
  db: RequestCounters = prisma,
  now: Date = new Date(),
): Promise<number> {
  const [consultations, mentorships] = await runBounded([
    () =>
      db.consultation.count({
        where: openConsultationRequestWhere(expertProfileId, now),
      }),
    () =>
      db.mentorship.count({
        where: {
          status: "PENDING",
          bookingSource: "REQUEST_SUBMITTED",
          deletedAt: null,
          mentorshipPlan: { expertProfileId },
          requestedAt: { gte: holdingSince("MENTORSHIP", now) },
          NOT: { appointment: BEING_MOVED },
        },
      }),
  ] as const);
  return consultations + mentorships;
}

// Structural, not Pick<PrismaClient>: the extended client (lib/prisma) and a
// transaction client both satisfy it, and tsc rejects a dropped column.
export type RequestCounters = {
  consultation: {
    count: (args: { where: Prisma.ConsultationWhereInput }) => Promise<number>;
  };
  mentorship: {
    count: (args: { where: Prisma.MentorshipWhereInput }) => Promise<number>;
  };
  trial: {
    count: (args: { where: Prisma.TrialWhereInput }) => Promise<number>;
  };
};

export function mentorshipRequestWhere(
  expertProfileId: string,
  scope: Scope,
  status: AppointmentStatus,
): Prisma.MentorshipWhereInput {
  return {
    status,
    mentorshipPlan: {
      expertProfileId,
      ...scopeToPlanHostWhere(scope),
    },
  };
}

// ---------------------------------------------------------------------------
// #1675 PR-Y2 — "Add your bank account to get paid"
// ---------------------------------------------------------------------------

/**
 * The Home row shows only when money exists AND the account is what stops it:
 * no earnings means nothing to pay and no reason to nag, and a missing PAN
 * only over-withholds. Deliberately independent of ENABLE_LIVE_PAYOUTS — the
 * point of the row is to have every account in BEFORE the flag flips, so the
 * first batch reaches everyone on day one (coordinator correction 2026-09-20).
 */
export function payoutSetupNeeded(input: {
  requirements: Pick<PayoutRequirements, "currentlyDue">;
  earningsCount: number;
}): boolean {
  return (
    input.earningsCount >= 1 &&
    input.requirements.currentlyDue.some(
      (r) => r.code === "PAYOUT_ACCOUNT" || r.code === "ACCOUNT_VERIFICATION",
    )
  );
}

/** Sequential reads (PG_POOL_MAX=1), the earnings count first so a
 * expert with nothing to pay costs one query. */
export async function readPayoutSetupNeeded(
  expertProfileId: string,
): Promise<boolean> {
  const earningsCount = await prisma.expertEarnings.count({
    where: { expertProfileId },
  });
  if (earningsCount === 0) return false;
  const requirements = await readPayoutRequirements(expertProfileId, {
    earningsCount,
  });
  return payoutSetupNeeded({ requirements, earningsCount });
}

/**
 * an APPROVED mentorship whose live cycle has finished: at least
 * one delivered session and no live SCHEDULED one. Whether entitlement is
 * left (remaining > 0) is decided in JS through the entitlement helper — the
 * predicate cannot count, so the caller filters after the read.
 */
export function nextCycleMentorshipWhere(
  expertProfileId: string,
  scope: Scope,
  now: Date = new Date(),
): Prisma.MentorshipWhereInput {
  return {
    ...mentorshipRequestWhere(expertProfileId, scope, "APPROVED"),
    deletedAt: null,
    // One being moved is listed as a move to answer.
    NOT: { appointment: openMoveWhere(now) },
    appointment: {
      occurrences: {
        some: {
          completionStatus: { in: ["COMPLETED", "UNVERIFIED"] },
          deletedAt: null,
        },
        none: {
          completionStatus: "SCHEDULED",
          isTentative: false,
          deletedAt: null,
        },
      },
    },
  };
}

/**
 * @param userId              the signed-in user
 * @param expertProfileId their delivering profile
 */
export async function getNeedsYouSummary(
  userId: string,
  expertProfileId: string,
): Promise<NeedsYouSummary> {
  const deliveringMemberships = await prisma.orgMembership.findMany({
    where: {
      userId,
      status: "ACTIVE",
      expertProfileId,
      organization: {
        canHost: true,
        status: { in: ORG_SCOPE_READABLE_STATUSES },
      },
    },
    select: {
      organizationId: true,
      organization: { select: { name: true } },
    },
    relationLoadStrategy: "join",
  });
  const personalRequests = await countRequestsToAnswer({
    expertProfileId,
  });

  const orgScopes = deliveringMemberships.map((m) => ({
    organizationId: m.organizationId as string,
    label: m.organization.name,
    href: `/dashboard/organization/${m.organizationId}/requests`,
  }));

  // One org at a time: each count already runs its three reads bounded.
  const orgCounts: NeedsYouContext[] = [];
  for (const scope of orgScopes) {
    orgCounts.push({
      ...scope,
      pendingRequests: await countRequestsToAnswer({
        expertProfileId,
        orgScope: { kind: "org", orgId: scope.organizationId },
      }),
    });
  }

  const contexts = [
    {
      organizationId: null,
      label: "Personal",
      href: `/dashboard/expert/${expertProfileId}/requests`,
      pendingRequests: personalRequests,
    },
    ...orgCounts,
  ].filter((c) => c.pendingRequests > 0);

  return {
    contexts,
    total: contexts.reduce((sum, c) => sum + c.pendingRequests, 0),
  };
}
