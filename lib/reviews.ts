import prisma, { type Tx } from "@/lib/prisma";
import {
  ATTENDANCE_SETTLE_DELAY_MS,
  ATTENDANCE_SETTLE_WAIT_MS,
  attendanceReadableAt,
  SETTLE_MEETING_SELECT,
  settleOccurrenceAttendance,
} from "@/lib/meetings/settle-attendance";
import { liveParticipant } from "@/lib/booking/participants";
import {
  isPublicExpertProfile,
  publicProfileFacts,
} from "@/lib/profiles/public-profile";
import {
  reviewEngagementSelect,
  reviewEngagementTag,
  type ReviewEngagementFacts,
} from "@/lib/reviews-engagement";
import { MIN_DISTINCT_REVIEWERS } from "@/lib/reviews-display";
import { Prisma } from "@prisma/client";
import type {
  AppointmentsType,
  RatingCause,
  ReviewTrack,
  OccurrenceCompletionStatus,
  OccurrenceOutcome,
} from "@prisma/client";

/** Clears `ratingCause` on 4–5 star ratings; preserves stored cause when omitted on <=3 star updates. */
export function resolveRatingCausePatch(
  rating: number,
  ratingCause?: RatingCause | null,
): { ratingCause?: RatingCause | null } {
  if (rating > 3) return { ratingCause: null };
  if (ratingCause !== undefined) return { ratingCause };
  return {};
}

/**
 * A booking's review track, keyed on the booking shape: a webinar or class is
 * GROUP, anything else ONE_TO_ONE. It decides which payments speak for the review.
 */
export function trackForAppointment(row: {
  webinarId: string | null;
  classId: string | null;
}): ReviewTrack {
  return row.webinarId || row.classId ? "GROUP" : "ONE_TO_ONE";
}

/**
 * Raised when the author tries to write over a review moderation has removed.
 * Accepting the edit silently would tell them it published while nothing
 * changed on the page. Both write paths raise it, so it lives here.
 */
export class ModeratedReviewError extends Error {}

/**
 * An occurrence counts as held when it completed, or when it is UNVERIFIED —
 * that status means "past, with no Meeting recorded", which is what an
 * offline session looks like. Excluding it would silently deny a review to
 * everyone whose session did not run through the video stack.
 */
export function heldOccurrence(userId: string) {
  return {
    deletedAt: null,
    // A call that was called off never happened, whoever joined the room
    // beforehand. Both callers already claim this exclusion in their comments;
    // only the UNVERIFIED arm actually pinned a status, so an attended slot
    // later stamped CANCELLED stayed rateable through the API.
    completionStatus: {
      notIn: ["CANCELLED", "RESCHEDULED"] as OccurrenceCompletionStatus[],
    },
    // Not "the call happened" — "YOU were at the call". Three ways in:
    OR: [
      // 1. Stream's settled record of the call shows you in it. The record is
      //    stored only once nobody can rejoin or reopen the room, so a learner
      //    can never rate a call that is still running.
      {
        meeting: { attendanceSettledAt: { not: null } },
        presences: { some: { userId } },
      },
      // 2. Nobody COULD have recorded it. UNVERIFIED means "past, with no
      //    Meeting", which is what an offline session looks like —
      //    excluding it would deny feedback to everyone who met in person.
      //    #1569 — only when the sweep saw no call or could not judge it; a
      //    parked host no-show or nobody-joined session is not a held one.
      {
        completionStatus: "UNVERIFIED" as OccurrenceCompletionStatus,
        OR: [
          { outcome: null },
          {
            outcome: {
              in: ["OFFLINE", "INCONCLUSIVE"] as OccurrenceOutcome[],
            },
          },
        ],
      },
    ],
  };
}

/** One room per page load; the sweep settles the rest. */
const ON_DEMAND_SETTLE_LIMIT = 1;

/** Candidate rooms read per page load; an extended room may not be readable yet, so a few are checked for one that is. */
const ON_DEMAND_CANDIDATES = 5;

/** The whole on-demand Stream read must answer within this, leaving the request's own queries room inside the ~26 s function limit. */
export const ON_DEMAND_SETTLE_BUDGET_MS = 8_000;

/**
 * Stores Stream's record for this learner's recently ended sessions that the
 * sweep has not settled yet, so the rating prompt appears once the record is readable (six hours after the room end).
 * `occurrenceId` names the session a request is about; otherwise the newest
 * readable room is taken. A session Stream cannot answer for yet is left for a later page load.
 */
export async function settleRecentAttendance(
  userId: string,
  scope: { appointmentId?: string; occurrenceId?: string } = {},
  now: Date = new Date(),
): Promise<void> {
  const rooms = await prisma.meeting.findMany({
    where: {
      endedAt: { not: null },
      attendanceSettledAt: null,
      occurrence: {
        ...(scope.appointmentId ? { appointmentId: scope.appointmentId } : {}),
        ...(scope.occurrenceId ? { id: scope.occurrenceId } : {}),
        deletedAt: null,
        // No room is readable within six hours of its booked end; an extension is checked below.
        endsAt: {
          lt: new Date(now.getTime() - ATTENDANCE_SETTLE_DELAY_MS),
          gt: new Date(now.getTime() - ATTENDANCE_SETTLE_WAIT_MS),
        },
        appointment: { participants: { some: { userId } } },
      },
    },
    select: {
      ...SETTLE_MEETING_SELECT,
      occurrence: { select: { id: true, endsAt: true } },
    },
    orderBy: { occurrence: { endsAt: "desc" } },
    take: ON_DEMAND_CANDIDATES,
  });
  // A room extended past the booked end and not yet readable never takes the one slot.
  const readable = rooms
    .map(({ occurrence, ...meeting }) => ({
      occurrenceId: occurrence.id,
      endsAt: occurrence.endsAt,
      meeting,
    }))
    .filter((target) => attendanceReadableAt(target) <= now)
    .slice(0, ON_DEMAND_SETTLE_LIMIT);
  const deadlineAt = Date.now() + ON_DEMAND_SETTLE_BUDGET_MS;
  for (const target of readable) {
    await settleOccurrenceAttendance(target, { now, deadlineAt });
  }
}

/** What a score read selects: the reviewer, the rating, when it was written, the plan of a group booking, removal, staff exclusion and the engagement facts. */
export const scorableReviewSelect = {
  ...reviewEngagementSelect,
  id: true,
  rating: true,
  learnerProfileId: true,
  excludedFromAggregateAt: true,
  deletedAt: true,
  createdAt: true,
  appointment: {
    select: {
      ...reviewEngagementSelect.appointment.select,
      webinar: { select: { webinarPlanId: true } },
      class: { select: { classPlanId: true } },
    },
  },
} satisfies Prisma.ExpertReviewSelect;

/** A review row as {@link scorableReviewSelect} reads it, money as number or bigint. */
export interface ScorableReview extends Omit<
  ReviewEngagementFacts,
  "appointment"
> {
  id: string;
  rating: number;
  learnerProfileId: string;
  excludedFromAggregateAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
  appointment:
    | (NonNullable<ReviewEngagementFacts["appointment"]> & {
        webinar: { webinarPlanId: string } | null;
        class: { classPlanId: string } | null;
      })
    | null;
}

/**
 * A review counts toward a score when it names a booking, staff have not
 * excluded it, and its engagement was charged and not fully refunded.
 */
export function countsTowardScore(
  review: ReviewEngagementFacts & { excludedFromAggregateAt: Date | null },
): boolean {
  return (
    review.appointmentId !== null &&
    review.excludedFromAggregateAt === null &&
    reviewEngagementTag(review) === null
  );
}

/** A live review that counts toward a score. */
export const countedLive = (r: ScorableReview) =>
  r.deletedAt === null && countsTowardScore(r);

/** A published score and the distinct reviewers it rests on. */
export interface PublishedScore {
  /** Mean of the votes rounded to 2 decimals; NULL below MIN_DISTINCT_REVIEWERS. */
  published: number | null;
  count: number;
}

/** Creation time of the newest review in `counted`, or null; an edit keeps `createdAt`, so editing an old review does not move it. */
function newestCountedReviewAt(
  counted: { createdAt: Date }[],
): Date | null {
  let newest: Date | null = null;
  for (const { createdAt } of counted)
    if (newest === null || createdAt > newest) newest = createdAt;
  return newest;
}

/** Round to two decimals, the precision a score is stored at. */
const round2 = (n: number) => Math.round(n * 100) / 100;

/** One vote per distinct reviewer: the unrounded mean of that reviewer's ratings in `rows`. */
export function reviewerVotes(
  rows: { learnerProfileId: string; rating: number }[],
): number[] {
  const byReviewer = new Map<string, { sum: number; n: number }>();
  for (const { learnerProfileId, rating } of rows) {
    const acc = byReviewer.get(learnerProfileId);
    if (acc) {
      acc.sum += rating;
      acc.n += 1;
    } else byReviewer.set(learnerProfileId, { sum: rating, n: 1 });
  }
  return [...byReviewer.values()].map(({ sum, n }) => sum / n);
}

/** The plain mean of the votes once MIN_DISTINCT_REVIEWERS have voted, and nothing before. */
export function scoreVotes(votes: number[]): PublishedScore {
  if (votes.length < MIN_DISTINCT_REVIEWERS)
    return { published: null, count: votes.length };
  const mean = votes.reduce((sum, v) => sum + v, 0) / votes.length;
  return { published: round2(mean), count: votes.length };
}

/** The webinar or class plan a review's booking belongs to, or null for a 1:1 booking. */
export type ReviewPlan = { kind: "webinar" | "class"; id: string };

export function reviewPlan(review: ScorableReview): ReviewPlan | null {
  const webinarPlanId = review.appointment?.webinar?.webinarPlanId;
  if (webinarPlanId) return { kind: "webinar", id: webinarPlanId };
  const classPlanId = review.appointment?.class?.classPlanId;
  return classPlanId ? { kind: "class", id: classPlanId } : null;
}

const planKey = (plan: ReviewPlan) => `${plan.kind}:${plan.id}`;

/** The reviews of these plans, across every run of each. */
export function planReviewsWhere(
  plans: ReviewPlan[],
): Prisma.ExpertReviewWhereInput {
  const ids = (kind: ReviewPlan["kind"]) =>
    plans.filter((p) => p.kind === kind).map((p) => p.id);
  const webinarPlanIds = ids("webinar");
  const classPlanIds = ids("class");
  return {
    appointment: {
      OR: [
        ...(webinarPlanIds.length
          ? [{ webinar: { webinarPlanId: { in: webinarPlanIds } } }]
          : []),
        ...(classPlanIds.length
          ? [{ class: { classPlanId: { in: classPlanIds } } }]
          : []),
      ],
    },
  };
}

/** Each plan with its score, from its live counted reviews among `rows`. */
function planScores(
  plans: ReviewPlan[],
  rows: ScorableReview[],
): { plan: ReviewPlan; score: PublishedScore }[] {
  const counted = new Map<string, ScorableReview[]>(
    plans.map((p) => [planKey(p), []]),
  );
  for (const row of rows) {
    const plan = reviewPlan(row);
    if (plan && countedLive(row)) counted.get(planKey(plan))?.push(row);
  }
  return plans.map((plan) => ({
    plan,
    score: scoreVotes(reviewerVotes(counted.get(planKey(plan)) ?? [])),
  }));
}

const PLAN_TABLE: Record<ReviewPlan["kind"], Prisma.Sql> = {
  webinar: Prisma.sql`"WebinarPlan"`,
  class: Prisma.sql`"ClassPlan"`,
};

/** Writes every given plan's score of one kind in one statement; a NULL rating is written as NULL. */
async function writePlanScores(
  tx: ScoringTx,
  kind: ReviewPlan["kind"],
  scored: { plan: ReviewPlan; score: PublishedScore }[],
): Promise<void> {
  const ofKind = scored.filter((s) => s.plan.kind === kind);
  if (ofKind.length === 0) return;
  const ids = ofKind.map((s) => s.plan.id);
  const ratings = ofKind.map((s) => s.score.published);
  const counts = ofKind.map((s) => s.score.count);
  await tx.$executeRaw(Prisma.sql`
    UPDATE ${PLAN_TABLE[kind]} p
    SET "publishedRating" = v.rating, "ratedReviewerCount" = v.n
    FROM unnest(${ids}::uuid[], ${ratings}::float8[], ${counts}::int4[]) AS v(id, rating, n)
    WHERE p.id = v.id
  `);
}

/** Is a score published now, and lost once this review leaves `counted`? */
export function exclusionUnpublishesScore(
  counted: { id: string; learnerProfileId: string; rating: number }[],
  reviewId: string,
): boolean {
  if (!counted.some((r) => r.id === reviewId)) return false;
  const without = counted.filter((r) => r.id !== reviewId);
  return (
    scoreVotes(reviewerVotes(counted)).published !== null &&
    scoreVotes(reviewerVotes(without)).published === null
  );
}

/** The scoring rules a recompute applies; raise it when they change and the nightly catch-up recomputes every expert stored under a lower one, once. */
export const SCORING_RULES_VERSION = 1;

/** The exact delegate methods scoring touches. Narrow on purpose: the dry run
 *  in lib/reviews-recompute.ts stubs the writes against this type, so a new
 *  dependency here fails the build there. */
export type ScoringTx = {
  expertReview: Pick<Tx["expertReview"], "findMany">;
  expertProfile: Pick<Tx["expertProfile"], "update">;
  $executeRaw: Tx["$executeRaw"];
};

/**
 * Recompute the expert's score and the score of every webinar or class plan
 * any of their reviews (removed ones included) belongs to: 1 or 2 joined
 * reads, 1 profile write and at most 1 write per plan kind, however many plans.
 *
 * Call it inside a Serializable transaction with retry: it reads rows a
 * concurrent review also changes, and a weaker level loses one of the two.
 */
export async function recomputeConsultantRating(
  tx: ScoringTx,
  consultantProfileId: string,
  now: Date = new Date(),
): Promise<void> {
  const rows = await tx.expertReview.findMany({
    relationLoadStrategy: "join",
    where: { expertProfileId: consultantProfileId },
    select: scorableReviewSelect,
  });
  const counted = rows.filter(countedLive);
  const person = scoreVotes(reviewerVotes(counted));

  const plans = [
    ...new Map(
      rows.flatMap((r) => {
        const plan = reviewPlan(r);
        return plan ? [[planKey(plan), plan] as const] : [];
      }),
    ).values(),
  ];
  const planRows = plans.length
    ? await tx.expertReview.findMany({
        relationLoadStrategy: "join",
        where: { deletedAt: null, ...planReviewsWhere(plans) },
        select: scorableReviewSelect,
      })
    : [];
  const scored = planScores(plans, planRows);

  await tx.expertProfile.update({
    where: { id: consultantProfileId },
    data: {
      publishedRating: person.published,
      ratedReviewerCount: person.count,
      lastCountedReviewAt: newestCountedReviewAt(counted),
      ratingAggregatedAt: now,
      scoringRulesVersion: SCORING_RULES_VERSION,
    },
  });
  await writePlanScores(tx, "webinar", scored);
  await writePlanScores(tx, "class", scored);
}

/** One session a consultee is entitled to review. */
export interface ReviewableSession {
  appointmentId: string;
  expertProfileId: string;
  /** Whose profile this review lands on — the card says the name, because that
   *  is who the user thinks they are reviewing. */
  consultantName: string | null;
  /** GROUP for a webinar or class session, otherwise ONE_TO_ONE. */
  track: ReviewTrack;
  /** The group run this review is about, one review per attendee per run; NULL on a 1:1 session. */
  ratingUnitId: string | null;
  appointmentType: AppointmentsType;
  title: string;
  heldAt: Date | null;
  reviewed: boolean;
  /** Whether the expert's public profile is served, so the form promises only what is true. */
  profileIsPublic: boolean;
  /** This consultee's own review of this session, if they have written one. */
  existingReview: {
    id: string;
    rating: number;
    reviewDescription: string | null;
    ratingCause: RatingCause | null;
    isAnonymous: boolean;
  } | null;
}

type AppointmentRow = Awaited<
  ReturnType<typeof loadReviewableAppointments>
>[number];

function loadReviewableAppointments(
  learnerProfileId: string,
  userId: string,
  appointmentId?: string,
  consultantProfileId?: string,
  unreviewedOnly?: boolean,
) {
  return prisma.appointment.findMany({
    relationLoadStrategy: "join",
    where: {
      ...(appointmentId ? { id: appointmentId } : {}),
      ...(unreviewedOnly
        ? {
            expertReviews: {
              none: { learnerProfileId, deletedAt: null },
            },
          }
        : {}),
      deletedAt: null,
      OR: [
        // 1:1 arms — the wrapper IS the relationship, so ownership is the gate.
        {
          consultation: {
            requestedById: learnerProfileId,
            ...(consultantProfileId
              ? { consultationPlan: { expertProfileId: consultantProfileId } }
              : {}),
          },
          occurrences: { some: heldOccurrence(userId) },
        },
        {
          mentorship: {
            requestedById: learnerProfileId,
            ...(consultantProfileId
              ? { mentorshipPlan: { expertProfileId: consultantProfileId } }
              : {}),
          },
          occurrences: { some: heldOccurrence(userId) },
        },
        {
          trial: {
            learnerProfileId,
            status: { in: ["COMPLETED", "CONVERTED"] },
            ...(consultantProfileId
              ? { expertProfileId: consultantProfileId }
              : {}),
          },
          occurrences: { some: heldOccurrence(userId) },
        },
        // Group arms — registration is a live AppointmentParticipant row on
        // the event's one wrapper (#1554). A paid seat is required as well, so
        // a cancelled or comped registration cannot buy a review.
        // #1580 C-P0-2 — an ACCEPTED collaborator on the plan is a consultant-
        // side party and cannot review the host as a consultee of their own event.
        {
          webinarId: { not: null },
          ...(consultantProfileId
            ? {
                webinar: {
                  webinarPlan: { expertProfileId: consultantProfileId },
                },
              }
            : {}),
          NOT: {
            webinar: {
              webinarPlan: {
                collaborators: {
                  some: { status: "ACCEPTED", expertProfile: { userId } },
                },
              },
            },
          },
          occurrences: { some: heldOccurrence(userId) },
          participants: { some: liveParticipant(userId) },
          payments: { some: { userId, paymentStatus: "SUCCEEDED" } },
        },
        {
          classId: { not: null },
          ...(consultantProfileId
            ? { class: { classPlan: { expertProfileId: consultantProfileId } } }
            : {}),
          NOT: {
            class: {
              classPlan: {
                collaborators: {
                  some: { status: "ACCEPTED", expertProfile: { userId } },
                },
              },
            },
          },
          occurrences: { some: heldOccurrence(userId) },
          participants: { some: liveParticipant(userId) },
          payments: { some: { userId, paymentStatus: "SUCCEEDED" } },
        },
      ],
    },
    select: {
      id: true,
      appointmentType: true,
      webinarId: true,
      classId: true,
      organizationId: true,
      consultation: {
        select: {
          consultationPlan: {
            select: {
              title: true,
              expertProfileId: true,
              expertProfile: {
                select: {
                  ...publicProfileFacts,
                  user: { select: { name: true } },
                },
              },
            },
          },
        },
      },
      mentorship: {
        select: {
          mentorshipPlan: {
            select: {
              title: true,
              expertProfileId: true,
              expertProfile: {
                select: {
                  ...publicProfileFacts,
                  user: { select: { name: true } },
                },
              },
            },
          },
        },
      },
      trial: {
        select: {
          expertProfileId: true,
          expertProfile: {
            select: { ...publicProfileFacts, user: { select: { name: true } } },
          },
        },
      },
      webinar: {
        select: {
          webinarPlan: {
            select: {
              title: true,
              expertProfileId: true,
              expertProfile: {
                select: {
                  ...publicProfileFacts,
                  user: { select: { name: true } },
                },
              },
            },
          },
        },
      },
      class: {
        select: {
          classPlan: {
            select: {
              title: true,
              expertProfileId: true,
              expertProfile: {
                select: {
                  ...publicProfileFacts,
                  user: { select: { name: true } },
                },
              },
            },
          },
        },
      },
      occurrences: {
        where: heldOccurrence(userId),
        select: { endsAt: true },
        orderBy: { endsAt: "desc" },
        take: 1,
      },
    },
    orderBy: { createdAt: "desc" },
    take: appointmentId ? 1 : 50,
  });
}

/**
 * Derive the consultant and the rating unit for one appointment.
 *
 * The unit is NOT a session-type discriminator: a WEBINAR shares one
 * Appointment across every attendee, but a CLASS mints one per enrolment, so
 * grouping by type alone would collapse every class a consultant ever ran into
 * a single data point — worse than the imbalance being fixed.
 */
type ExistingReview = {
  id: string;
  rating: number;
  reviewDescription: string | null;
  ratingCause: RatingCause | null;
  isAnonymous: boolean;
};

/** The columns that key a review inside one (consultant, consultee) pair. */
type ReviewKey = { track: ReviewTrack; ratingUnitId: string | null };

function ratingUnitForAppointment(row: {
  webinarId: string | null;
  classId: string | null;
}): string | null {
  if (row.webinarId) return `webinar:${row.webinarId}`;
  if (row.classId) return `class:${row.classId}`;
  return null;
}

function describe(
  row: AppointmentRow,
  reviewByConsultant: Map<string, (ExistingReview & ReviewKey)[]>,
): ReviewableSession | null {
  const consultantProfileId =
    row.consultation?.consultationPlan?.expertProfileId ??
    row.mentorship?.mentorshipPlan?.expertProfileId ??
    row.trial?.expertProfileId ??
    row.webinar?.webinarPlan?.expertProfileId ??
    row.class?.classPlan?.expertProfileId ??
    null;
  // Group plans may carry no consultant at all; there is nobody to review.
  if (!consultantProfileId) return null;

  const profile =
    row.consultation?.consultationPlan?.expertProfile ??
    row.mentorship?.mentorshipPlan?.expertProfile ??
    row.trial?.expertProfile ??
    row.webinar?.webinarPlan?.expertProfile ??
    row.class?.classPlan?.expertProfile ??
    null;

  const track = trackForAppointment(row);
  // Group only. A 1:1 review is one data point by construction now, so a bucket
  // key for it would be a column that always holds exactly one row.
  const ratingUnitId = ratingUnitForAppointment(row);

  const existingReview = pickExistingReview(
    reviewByConsultant.get(consultantProfileId) ?? [],
    track,
    ratingUnitId,
  );

  return {
    appointmentId: row.id,
    expertProfileId: consultantProfileId,
    consultantName: profile?.user?.name ?? null,
    track,
    ratingUnitId,
    appointmentType: row.appointmentType,
    title:
      row.consultation?.consultationPlan?.title ??
      row.mentorship?.mentorshipPlan?.title ??
      row.webinar?.webinarPlan?.title ??
      row.class?.classPlan?.title ??
      "Session",
    heldAt: row.occurrences[0]?.endsAt ?? null,
    reviewed: Boolean(existingReview),
    profileIsPublic: profile ? isPublicExpertProfile(profile) : false,
    existingReview,
  };
}

/**
 * Which of a consultee's reviews of one consultant is "their review" of this
 * session: the row keyed exactly on (track, event). The POST route applies the
 * same rule, so the composer never shows a review the write would not update.
 */
export function pickExistingReview<
  T extends { track: ReviewTrack; ratingUnitId: string | null },
>(rows: T[], track: ReviewTrack, ratingUnitId: string | null): T | null {
  return (
    rows.find((r) => r.track === track && r.ratingUnitId === ratingUnitId) ??
    null
  );
}

/** This consultee's live reviews of each of the given consultants, all tracks and events. */
async function reviewsByConsultant(
  learnerProfileId: string,
  consultantProfileIds: string[],
): Promise<Map<string, (ExistingReview & ReviewKey)[]>> {
  if (consultantProfileIds.length === 0) return new Map();
  const rows = await prisma.expertReview.findMany({
    where: {
      learnerProfileId,
      deletedAt: null,
      expertProfileId: { in: consultantProfileIds },
    },
    select: {
      id: true,
      rating: true,
      reviewDescription: true,
      ratingCause: true,
      isAnonymous: true,
      expertProfileId: true,
      track: true,
      ratingUnitId: true,
    },
  });
  const out = new Map<string, (ExistingReview & ReviewKey)[]>();
  for (const { expertProfileId: consultantProfileId, ...r } of rows) {
    const acc = out.get(consultantProfileId);
    if (acc) acc.push(r);
    else out.set(consultantProfileId, [r]);
  }
  return out;
}

/**
 * Grid E: an org-hosted engagement — the booking's own organisation's EXPERT,
 * paid through the organisation, delivering to its member — is internal, not a
 * marketplace transaction, and publishes no review. Decided at #1300 (rule 8);
 * this is the enforcement. Current membership stands in for the booking-time
 * fact until #1554 snapshots the deliverer.
 */
async function orgHostedAppointmentIds(
  rows: {
    id: string;
    organizationId: string | null;
    expertProfileId: string;
  }[],
): Promise<Set<string>> {
  const scoped = rows.filter((r) => r.organizationId !== null);
  if (scoped.length === 0) return new Set();
  const hosted = await prisma.orgMembership.findMany({
    where: {
      persona: "EXPERT",
      status: "ACTIVE",
      payoutRecipient: "ORGANIZATION",
      OR: scoped.map((r) => ({
        organizationId: r.organizationId!,
        expertProfileId: r.expertProfileId,
      })),
    },
    select: { organizationId: true, expertProfileId: true },
  });
  const key = (org: string, consultant: string) => `${org}:${consultant}`;
  const hostedKeys = new Set(
    hosted.map((m) => key(m.organizationId, m.expertProfileId!)),
  );
  return new Set(
    scoped
      .filter((r) => hostedKeys.has(key(r.organizationId!, r.expertProfileId)))
      .map((r) => r.id),
  );
}

/** Resolve a batch of appointment rows into reviewable sessions. */
async function describeAll(
  rows: AppointmentRow[],
  learnerProfileId: string,
): Promise<ReviewableSession[]> {
  const described = rows
    .map((row) => ({ row, session: describe(row, new Map()) }))
    .filter(
      (d): d is { row: AppointmentRow; session: ReviewableSession } =>
        d.session !== null,
    );
  const hostedIds = await orgHostedAppointmentIds(
    described.map(({ row, session }) => ({
      id: row.id,
      organizationId: row.organizationId,
      expertProfileId: session.expertProfileId,
    })),
  );
  const eligible = described.filter(({ row }) => !hostedIds.has(row.id));
  const consultantIds = [
    ...new Set(eligible.map(({ session }) => session.expertProfileId)),
  ];
  const byConsultant = await reviewsByConsultant(
    learnerProfileId,
    consultantIds,
  );
  return eligible
    .map(({ row }) => describe(row, byConsultant))
    .filter((s): s is ReviewableSession => s !== null);
}

/** Every session this consultee may review, newest first. */
export async function listReviewableSessions(
  learnerProfileId: string,
  userId: string,
  consultantProfileId?: string,
  options?: { unreviewedOnly?: boolean },
): Promise<ReviewableSession[]> {
  await settleRecentAttendance(userId);
  const rows = await loadReviewableAppointments(
    learnerProfileId,
    userId,
    undefined,
    consultantProfileId,
    options?.unreviewedOnly,
  );
  const sessions = await describeAll(rows, learnerProfileId);
  return options?.unreviewedOnly
    ? sessions.filter((session) => !session.reviewed)
    : sessions;
}

/**
 * Eligibility for ONE session. Null means "not yours, not held, or not paid" —
 * the caller turns that into a 403 without saying which, since the distinction
 * would leak whether an appointment exists.
 */
export async function resolveReviewableSession(
  learnerProfileId: string,
  userId: string,
  appointmentId: string,
): Promise<ReviewableSession | null> {
  await settleRecentAttendance(userId, { appointmentId });
  const rows = await loadReviewableAppointments(
    learnerProfileId,
    userId,
    appointmentId,
  );
  return (await describeAll(rows, learnerProfileId))[0] ?? null;
}
