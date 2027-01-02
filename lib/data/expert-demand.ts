import prisma from "@/lib/prisma";
import { runBounded } from "@/lib/db/bounded";
import {
  mergeSpans,
  PLAN_FEASIBILITY_WEEKS,
  readFeasibilitySpans,
  subtractSpans,
  type TimeSpan,
} from "@/lib/booking/feasibility";
import { leadMsFor } from "@/lib/booking/lead-time";
import { countOwedThatFit, readOwedWeeks } from "@/lib/booking/owed-sessions";
import {
  countOpenRequestsForCap,
  openConsultationRequestWhere,
} from "@/lib/data/needs-you";
import {
  ALLOCATE_WINDOW_MS,
  requestHoldDeadline,
} from "@/lib/dashboard/money-state";
import { DEMAND_HORIZON_DAYS } from "@/lib/booking/demand-signals";
import type { ExpertDemand } from "@/schemas/expert-demand";

const DAY_MS = 86_400_000;
const totalMs = (spans: readonly TimeSpan[]) =>
  spans.reduce((t, s) => t + (s.endMs - s.startMs), 0);

/**
 * The expert's own load, for the demand banner: eight batched statements
 * (cap counts 2, nearest expiry 1, unplaced paid plans 1, sessions owed 1,
 * published and booked time 2, waiting learners 1) after the route's profile read.
 */
export async function readExpertDemand(
  profile: {
    id: string;
    isAcceptingRequests: boolean;
    bookingMode: ExpertDemand["bookingMode"];
    maxOpenRequests: number | null;
  },
  now: Date = new Date(),
): Promise<ExpertDemand> {
  const horizon = {
    fromMs: now.getTime(),
    toMs: now.getTime() + DEMAND_HORIZON_DAYS * DAY_MS,
  };
  // Owed sessions look further ahead than the booked share does.
  const owedUntilMs = now.getTime() + PLAN_FEASIBILITY_WEEKS * 7 * DAY_MS;
  const [openRequests, oldestRequest, unplaced, owed, spans, waiting] =
    await runBounded([
      () => countOpenRequestsForCap(profile.id, prisma, now),
      () =>
        prisma.consultation.findFirst({
          where: openConsultationRequestWhere(profile.id, now),
          orderBy: { requestedAt: "asc" },
          select: { requestedAt: true },
        }),
      () =>
        prisma.mentorship.findMany({
          where: {
            deletedAt: null,
            status: { in: ["PENDING", "APPROVED"] },
            mentorshipPlan: { expertProfileId: profile.id },
            appointment: {
              payments: { some: { paymentStatus: "SUCCEEDED" } },
              occurrences: {
                none: {
                  deletedAt: null,
                  completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
                },
              },
            },
          },
          select: {
            appointment: {
              select: {
                payments: {
                  where: { paymentStatus: "SUCCEEDED" },
                  select: {
                    paymentStatus: true,
                    capturedAt: true,
                    createdAt: true,
                  },
                },
              },
            },
          },
          relationLoadStrategy: "join",
        }),
      () =>
        readOwedWeeks(prisma, {
          expertProfileId: profile.id,
          notBeforeMs: now.getTime() + leadMsFor("allocate"),
          untilMs: owedUntilMs,
          now,
        }),
      () =>
        readFeasibilitySpans(
          prisma,
          profile.id,
          // A plan week that starts inside the horizon can end up to a week after it.
          { fromMs: horizon.fromMs, toMs: owedUntilMs + 7 * DAY_MS },
          now,
        ),
      () =>
        prisma.windowBackupInterest.findMany({
          where: {
            expertProfileId: profile.id,
            status: "WAITING",
            windowStart: { gt: now },
          },
          distinct: ["userId"],
          select: { userId: true },
        }),
    ] as const);

  // Every unplaced plan and every captured payment on it: the earliest capture sets the deadline.
  const paidAt = unplaced
    .flatMap((s) => s.appointment?.payments ?? [])
    .map((p) => p.capturedAt ?? p.createdAt)
    .sort((a, b) => a.getTime() - b.getTime());
  const oldestPaid = paidAt[0] ?? null;
  const placeBy = oldestPaid
    ? new Date(oldestPaid.getTime() + ALLOCATE_WINDOW_MS)
    : null;
  const free = subtractSpans(spans.windows, spans.busy);
  const beyondHorizon = [
    { startMs: horizon.toMs, endMs: Number.POSITIVE_INFINITY },
  ];
  const publishedMs = totalMs(
    subtractSpans(mergeSpans(spans.windows), beyondHorizon),
  );
  const freeMs = totalMs(subtractSpans(free, beyondHorizon));
  const owedSessions = owed.reduce((sum, week) => sum + week.count, 0);
  const expiry = oldestRequest
    ? requestHoldDeadline("CONSULTATION", oldestRequest.requestedAt)
    : null;

  return {
    isAcceptingRequests: profile.isAcceptingRequests,
    bookingMode: profile.bookingMode,
    openRequests,
    maxOpenRequests: profile.maxOpenRequests,
    nearestRequestExpiry: expiry?.toISOString() ?? null,
    unplacedPlans: unplaced.length,
    oldestUnplacedPaidAt: oldestPaid?.toISOString() ?? null,
    nearestPlacementDeadline: placeBy?.toISOString() ?? null,
    bookedShare: publishedMs > 0 ? (publishedMs - freeMs) / publishedMs : null,
    learnersWaiting: waiting.length,
    owedSessions,
    owedSessionsThatFit: countOwedThatFit(free, owed),
  };
}
