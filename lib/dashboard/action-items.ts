import { caseKeyOf } from "@/lib/support/case-key";
import { formatCurrencyAmount } from "@/utils/formatting";
import type { ActionItem } from "@/lib/enterprise/org-activation";
import {
  LEARNER_JOIN_WINDOW_MS,
  REJOIN_GRACE_MS,
  getOccurrenceJoinState,
  liveOccurrencesOf,
  type JoinableOccurrence,
} from "@/lib/appointments/occurrences";

/**
 * Derives the "needs you now" queue for the personal dashboards.
 *
 * Pure functions over data those pages already fetch — no new endpoints. The
 * org dashboard has had this since #1019 (`deriveActionItems` in
 * lib/enterprise/org-activation.ts); this is the same idea for experts
 * and learners, and reuses that module's `ActionItem` shape so one panel
 * component renders all three.
 *
 * The bar for inclusion is deliberately high: an item earns a place here only
 * if the user is the one blocking it and there is a single obvious next
 * click. "You have 12 upcoming sessions" is not an action — it's a summary,
 * and summaries belong further down the page.
 */

/** The id of a booking's review form on its detail page. */
export const SESSION_REVIEW_ANCHOR = "review";

/** A session is "imminent" inside this window — close enough to act on. */
const IMMINENT_MS = 60 * 60 * 1000; // 1 hour

function pluralise(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export interface ImminentSession {
  id?: string;
  appointmentId?: string | null;
  startsAt: Date | string;
  endsAt?: Date | string | null;
  title: string;
  meeting?: NonNullable<JoinableOccurrence["meeting"]> | null;
}

function sessionTitle(
  inProgress: boolean,
  isJoinable: boolean,
  mins: number,
): string {
  if (inProgress) return "Session in progress";
  if (isJoinable) return `Starting in ${mins} min`;
  return `Session in ${mins} min`;
}

export function imminentSessionItem(
  sessions: ImminentSession[],
  appointmentsHref: string,
  now: Date = new Date(),
): ActionItem | null {
  const rows: Array<JoinableOccurrence & { title: string }> = sessions.map(
    (session, index) => ({
      id: session.id ?? `imminent:${index}`,
      appointmentId: session.appointmentId ?? null,
      startsAt: session.startsAt,
      endsAt: session.endsAt ?? null,
      meeting: session.meeting ?? null,
      title: session.title,
    }),
  );

  for (const run of liveOccurrencesOf(rows)) {
    const state = getOccurrenceJoinState(run, {
      joinWindowMs: LEARNER_JOIN_WINDOW_MS,
      rejoinGraceMs: REJOIN_GRACE_MS,
      now,
    });
    if (state === "ended" || state === "disabled") continue;

    const msUntilStart = new Date(run.startsAt).getTime() - now.getTime();
    if (msUntilStart > IMMINENT_MS) break;

    const inProgress =
      getOccurrenceJoinState(run, {
        joinWindowMs: 0,
        rejoinGraceMs: REJOIN_GRACE_MS,
        now,
      }) === "joinable";

    // Rounded for display only — the window itself is decided above, on the
    // exact instant, because a session 10m29s out rounds to 10.
    const mins = Math.max(1, Math.round(msUntilStart / 60_000));

    return {
      key: "session-imminent",
      severity: state === "joinable" ? "critical" : "warning",
      // A session 25 minutes in used to read "starting now" (#1061): the
      // join window opens before the start and stays open throughout, so
      // one flag could not tell "about to begin" from "under way".
      title: sessionTitle(inProgress, state === "joinable", mins),
      body: run.title,
      // Both labels say "View": `ctaHref` is the appointments list, not the
      // meeting, and ActionRequiredPanel renders it as an ordinary link. Saying
      // "Join" promised a call and delivered a list. The urgency is already
      // carried by `severity` and the title.
      ctaLabel: "View",
      ctaHref: appointmentsHref,
    };
  }

  return null;
}

export interface ExpertActionInput {
  /** The Requests badge's number: everything in the inbox waiting on them. */
  pendingApprovals: number;
  /** Documents uploaded by learners and awaiting this expert's review. */
  documentsAwaitingReview?: number;
  /** a learner proposed new times; the expert answers. */
  rescheduleReplies?: { appointmentId: string; counterpartName: string }[];
  /** Webinars this expert missed, each with the last moment to set its new date. */
  missedWebinars?: { appointmentId: string; title: string; deadline: string }[];
  /** #1569 — missed class sessions still owed a make-up, with the deadline. */
  owedMakeUps?: {
    appointmentId: string;
    occurrenceId: string;
    title: string;
    deadline: string;
  }[];
  /** Collaboration invitations still PENDING for this expert. */
  collabInvites?: number;
  /** Live reviews with no reply from this expert. */
  reviewsToReply?: number;
  upcomingSessions: ImminentSession[];
  basePath: string;
  payoutSetupNeeded?: boolean;
  livePayoutsEnabled?: boolean;
  viewerTimezone?: string | null;
  now?: Date;
}

export function deriveExpertActionItems({
  pendingApprovals,
  documentsAwaitingReview = 0,
  rescheduleReplies = [],
  owedMakeUps = [],
  missedWebinars = [],
  collabInvites = 0,
  reviewsToReply = 0,
  upcomingSessions,
  basePath,
  payoutSetupNeeded = false,
  livePayoutsEnabled = true,
  viewerTimezone,
  now,
}: ExpertActionInput): ActionItem[] {
  const items: ActionItem[] = [];

  const imminent = imminentSessionItem(
    upcomingSessions,
    `${basePath}/appointments`,
    now,
  );
  if (imminent) items.push(imminent);

  if (payoutSetupNeeded) {
    items.push({
      key: "payout-setup",
      severity: "warning",
      title: livePayoutsEnabled
        ? "Add your bank account to get paid"
        : "Add your bank account — payouts begin at launch",
      body: livePayoutsEnabled
        ? "You have earnings waiting; payouts start once an account is verified."
        : "You have earnings waiting; a verified account now means you are in the first batch.",
      ctaLabel: "Set up",
      ctaHref: `${basePath}/settings/get-paid`,
    });
  }

  if (pendingApprovals > 0) {
    items.push({
      key: "pending-requests",
      severity: "warning",
      title: `${pendingApprovals} ${pluralise(pendingApprovals, "request", "requests")} to answer`,
      // The count holds paid plans waiting for times as well as new requests.
      body: "Answer new requests and place the sessions learners have paid for.",
      ctaLabel: "Review",
      ctaHref: `${basePath}/requests`,
    });
  }

  for (const reply of rescheduleReplies) {
    items.push({
      key: `reschedule-reply:${reply.appointmentId}`,
      severity: "warning",
      title: `${reply.counterpartName} asked to reschedule`,
      body: "Accept one of their times or decline to keep the booking as it is.",
      ctaLabel: "Reply",
      ctaHref: `${basePath}/appointments/${reply.appointmentId}`,
    });
  }

  for (const missed of missedWebinars) {
    const by = new Date(missed.deadline).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
      timeZone: viewerTimezone || "Asia/Kolkata",
    });
    items.push({
      key: `missed-webinar:${missed.appointmentId}`,
      severity: "warning",
      title: `Set a new date for ${missed.title}`,
      body: `Set it by ${by}, or everyone who bought a seat is refunded in full.`,
      ctaLabel: "Set a date",
      ctaHref: `${basePath}/appointments/${missed.appointmentId}`,
    });
  }

  for (const owed of owedMakeUps) {
    const by = new Date(owed.deadline).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      timeZone: viewerTimezone || "Asia/Kolkata",
    });
    items.push({
      key: `make-up:${owed.occurrenceId}`,
      severity: "warning",
      title: `Schedule a make-up for ${owed.title}`,
      body: `Hold it by ${by}, or every learner on that session is refunded for it.`,
      ctaLabel: "Schedule",
      ctaHref: `${basePath}/appointments/${owed.appointmentId}`,
    });
  }

  if (documentsAwaitingReview > 0) {
    items.push({
      key: "documents-review",
      severity: "info",
      title: `${documentsAwaitingReview} ${pluralise(documentsAwaitingReview, "document awaits", "documents await")} your review`,
      body: "Uploaded by learners ahead of their sessions.",
      ctaLabel: "Review",
      ctaHref: `${basePath}/documents`,
    });
  }

  if (collabInvites > 0) {
    items.push({
      key: "collab-invites",
      severity: "info",
      title: `${collabInvites} ${pluralise(collabInvites, "collaboration invite", "collaboration invites")} to answer`,
      body: "Other experts asked you to join their sessions.",
      ctaLabel: "Respond",
      ctaHref: `${basePath}/collaborations`,
    });
  }

  if (reviewsToReply > 0) {
    items.push({
      key: "reviews-reply",
      severity: "info",
      title: `${reviewsToReply} ${pluralise(reviewsToReply, "review awaits", "reviews await")} your reply`,
      body: "A short reply shows learners you read their feedback.",
      ctaLabel: "Reply",
      ctaHref: `${basePath}/reviews?tab=needs-reply`,
    });
  }

  return items;
}

export interface LearnerActionInput {
  /** Charges the learner still owes — blocks or risks their booking. */
  pendingPaymentCount: number;
  pendingPaymentTotalPaise?: number;
  upcomingSessions: ImminentSession[];
  basePath: string;
  /** #1527 — pay links that lapsed recently; the fix is asking again. */
  lapsedPayLinks?: { id: string; expertName: string; href: string }[];
  /** #1527 — an expert proposed new times and is waiting on this learner. */
  rescheduleProposals?: {
    appointmentId: string;
    title: string;
    counterpartName: string;
  }[];
  /** #1300 — held sessions with no review yet; the prompt lives here, not in the room. */
  sessionsToRate?: {
    appointmentId: string;
    expertName: string;
    profileIsPublic: boolean;
  }[];
  /** The expert asked for a revised upload (review status NEEDS_REVISION). */
  documentsToRevise?: { id: string; name: string; appointmentId: string }[];
  /** A refund the gateway rejected; staff re-issue it, the learner can follow up. */
  failedRefunds?: { paymentId: string; amountText: string }[];
  /** A host removed the learner for conduct and support is reviewing it; their side is wanted. */
  removalReviews?: { caseId: string; title: string }[];
  now?: Date;
}

/**
 * The learner's "Needs you" inbox. A request still waiting on
 * the expert (PENDING_APPROVAL) is deliberately absent: the learner cannot
 * move it, and Appointments › Waiting on expert already lists it.
 */
export function deriveLearnerActionItems({
  pendingPaymentCount,
  pendingPaymentTotalPaise = 0,
  upcomingSessions,
  basePath,
  lapsedPayLinks = [],
  rescheduleProposals = [],
  sessionsToRate = [],
  documentsToRevise = [],
  failedRefunds = [],
  removalReviews = [],
  now,
}: LearnerActionInput): ActionItem[] {
  const items: ActionItem[] = [];

  for (const review of removalReviews) {
    items.push({
      key: `removal-review:${review.caseId}`,
      severity: "warning",
      title: "Support is reviewing your removal",
      body: `${review.title}: reply on the case with your side.`,
      ctaLabel: "Reply",
      ctaHref: `${basePath}/support/requests/${caseKeyOf({ kind: "case", id: review.caseId })}`,
    });
  }

  const imminent = imminentSessionItem(
    upcomingSessions,
    `${basePath}/appointments`,
    now,
  );
  if (imminent) items.push(imminent);

  if (pendingPaymentCount > 0) {
    const amount =
      pendingPaymentTotalPaise > 0
        ? ` (${formatCurrencyAmount(pendingPaymentTotalPaise, "INR")})`
        : "";
    items.push({
      key: "pending-payments",
      severity: "critical",
      title: `${pendingPaymentCount} ${pluralise(pendingPaymentCount, "payment is", "payments are")} outstanding${amount}`,
      body: "Your booking isn't confirmed until payment clears.",
      ctaLabel: "Pay",
      ctaHref: `${basePath}/payments?tab=needs-you`,
    });
  }

  for (const proposal of rescheduleProposals) {
    items.push({
      key: `reschedule:${proposal.appointmentId}`,
      severity: "warning",
      title: `${proposal.counterpartName} proposed new times`,
      body: proposal.title,
      ctaLabel: "Answer",
      ctaHref: `${basePath}/appointments/${proposal.appointmentId}`,
    });
  }

  for (const doc of documentsToRevise) {
    items.push({
      key: `document:${doc.id}`,
      severity: "warning",
      title: "Your expert asked for a revised document",
      body: doc.name,
      ctaLabel: "Upload",
      ctaHref: `${basePath}/appointments/${doc.appointmentId}/documents?thread=${encodeURIComponent(doc.id)}`,
    });
  }

  for (const refund of failedRefunds) {
    items.push({
      key: `failed-refund:${refund.paymentId}`,
      severity: "critical",
      title: `We couldn't return ${refund.amountText}`,
      body: "Our team re-issues failed refunds by hand. Open the charge to follow up.",
      ctaLabel: "View",
      ctaHref: `${basePath}/payments/${refund.paymentId}`,
    });
  }

  for (const link of lapsedPayLinks) {
    items.push({
      key: `lapsed:${link.id}`,
      severity: "info",
      title: `Your payment link for ${link.expertName} expired`,
      body: "Ask for a new link, or book another time.",
      ctaLabel: "Request again",
      ctaHref: link.href,
    });
  }

  for (const session of sessionsToRate) {
    items.push({
      key: `rate:${session.appointmentId}`,
      severity: "info",
      title: `How was your session with ${session.expertName}?`,
      body: session.profileIsPublic
        ? "A short review helps other learners choose."
        : "Your review will appear on their profile once it is live.",
      ctaLabel: "Rate",
      // The booking's own review form: the public profile 404s until the expert is verified.
      ctaHref: `${basePath}/appointments/${session.appointmentId}#${SESSION_REVIEW_ANCHOR}`,
    });
  }

  return items;
}
