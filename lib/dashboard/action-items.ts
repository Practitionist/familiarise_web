import { caseKeyOf } from "@/lib/support/case-key";
import type { ActionItem } from "@/lib/enterprise/org-activation";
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

function pluralise(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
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
  /** Webinars and classes below the host's minimum, each with the last moment to decide. */
  shortGroups?: { appointmentId: string; title: string; deadline: string }[];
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
  basePath: string;
  payoutSetupNeeded?: boolean;
  livePayoutsEnabled?: boolean;
  viewerTimezone?: string | null;
}

export function deriveExpertActionItems({
  pendingApprovals,
  documentsAwaitingReview = 0,
  rescheduleReplies = [],
  owedMakeUps = [],
  missedWebinars = [],
  shortGroups = [],
  collabInvites = 0,
  reviewsToReply = 0,
  basePath,
  payoutSetupNeeded = false,
  livePayoutsEnabled = true,
  viewerTimezone,
}: ExpertActionInput): ActionItem[] {
  const items: ActionItem[] = [];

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
      title: `${pendingApprovals} booking ${pluralise(pendingApprovals, "request", "requests")} to answer`,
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

  for (const group of shortGroups) {
    const by = new Date(group.deadline).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
      timeZone: viewerTimezone || "Asia/Kolkata",
    });
    items.push({
      key: `short-group:${group.appointmentId}`,
      severity: "warning",
      title: `Decide if ${group.title} should run`,
      body: `Fewer people joined than your minimum. Decide by ${by}, or we'll cancel it and refund everyone.`,
      ctaLabel: "Decide",
      ctaHref: `${basePath}/appointments/${group.appointmentId}`,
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
  basePath: string;
  /** Pay links that lapsed recently; the fix is asking again. */
  lapsedPayLinks?: {
    id: string;
    expertName: string;
    title: string;
    /** The day the link lapsed, already written for the viewer. */
    expiredOn: string;
    href: string;
  }[];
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
}

/**
 * The learner's "Needs you" rows. Payments owed are rows of their own, built by
 * the page. A request still waiting on
 * the expert (PENDING_APPROVAL) is deliberately absent: the learner cannot
 * move it, and Appointments › Waiting on expert already lists it.
 */
export function deriveLearnerActionItems({
  basePath,
  lapsedPayLinks = [],
  rescheduleProposals = [],
  sessionsToRate = [],
  documentsToRevise = [],
  failedRefunds = [],
  removalReviews = [],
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
      title: `Your payment link for ${link.expertName} expired on ${link.expiredOn}`,
      body: `${link.title}. Ask ${link.expertName} for a new link, or book another time.`,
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
