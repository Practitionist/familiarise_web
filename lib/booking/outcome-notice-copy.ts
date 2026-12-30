/**
 * The words of the two session-outcome notices, shared by the bell and the email
 * so both say the same thing. Pure: every date and amount arrives already
 * formatted in the recipient's own zone and currency.
 */
import type { OccurrenceOutcome } from "@prisma/client";

import {
  MAKEUP_WINDOW_DAYS,
  WEBINAR_NEW_DATE_DAYS,
  type NegativeMoneyOutcome,
} from "./misses";

export type NoticeSide = "host" | "learner";

export type NoticeBooking =
  "consultation" | "mentorship" | "trial" | "class" | "webinar";

/** Where a seat's refund goes, from its payment's funding legs: the refund cascade reverses each leg to its source. */
export type RefundDestination = "you" | "organisation" | "split";

/** The learner seat's refund: its formatted amount (null for a group session's per-session share) and destination. */
export interface SeatRefund {
  amountText: string | null;
  destination: RefundDestination;
}

/** A refund already recorded for the recipient's seat for this session: succeeded, or still being processed. */
export type PriorRefund = "refunded" | "processing";

export interface NoticeCopy {
  subject: string;
  lines: string[];
  actionLabel: string;
}

export interface ProposedNoticeInput {
  outcome: NegativeMoneyOutcome;
  side: NoticeSide;
  booking: NoticeBooking;
  planTitle: string;
  /** The session's start, in the recipient's zone. */
  sessionWhen: string;
  /** `outcomeAt` + the report window, in the recipient's zone. */
  windowClosesWhen: string;
  /** The recipient seat's refund; null for a host, or a seat nothing was paid for. */
  refund: SeatRefund | null;
  /** The recipient seat's refund for this session already exists, so nothing more is promised. */
  priorRefund: PriorRefund | null;
  hasRecording: boolean;
  /** A plan session's expert absence: whether its confirmation would reopen the plan (`planNoShowReopens`). */
  planReopens?: boolean;
  /** The plan was cancelled while this session waited for its result, so a void is refunded, not retaken. */
  planCancelled?: boolean;
  /** That plan was paid in referral credit, so a person sizes what comes back for one of its sessions. */
  creditReviewed?: boolean;
  /** A plan session its learner missed: how many in a row that makes, this one included. */
  missedInARow?: number;
  /** Sessions of that plan not held yet. */
  sessionsLeft?: number;
  /** The class was cancelled after this session, so no make-up or lapse refund follows. */
  classCancelled?: boolean;
  /** The webinar's one new date is this very session, so its absence refunds everyone at once. */
  newDateUsed?: boolean;
}

const SUBJECT: Record<NegativeMoneyOutcome, Record<NoticeSide, string>> = {
  HOST_ABSENT: {
    learner: "We recorded that your expert didn't join",
    host: "We recorded that you didn't join your session",
  },
  CUT_SHORT: {
    learner: "We recorded your session as cut short",
    host: "We recorded your session as cut short",
  },
  LEARNER_ABSENT: {
    learner: "We didn't see you in your session",
    host: "We recorded that your participant didn't join",
  },
};

const RECORDED: Record<NegativeMoneyOutcome, Record<NoticeSide, string>> = {
  HOST_ABSENT: {
    learner: "shows the expert didn't join",
    host: "shows you didn't join",
  },
  CUT_SHORT: {
    learner: "shows the expert left too early for it to count as held",
    host: "shows you left too early for it to count as held",
  },
  LEARNER_ABSENT: {
    learner: "shows you didn't join",
    host: "shows the participant didn't join",
  },
};

/** "refund ₹1,500.00 automatically after …", naming the organisation when it funded the seat. */
function refundClause(refund: SeatRefund, tail: string): string {
  const amount = refund.amountText ?? "it";
  switch (refund.destination) {
    case "you":
      return `refund ${amount} ${tail}`;
    case "organisation":
      return `return ${amount} to your organisation, which paid for your seat, ${tail}`;
    case "split":
      return `refund ${amount} the way it was paid (your share to you, your organisation's share to your organisation) ${tail}`;
  }
}

const PRIOR_REFUND: Record<PriorRefund, string> = {
  refunded:
    "it counts as a missed session, and this session has already been refunded",
  processing:
    "it counts as a missed session, and a refund for this session is already being processed",
};

/** A void's 14 days run from its verdict's confirmation, which no notice can date in advance. */
const LATER = `${MAKEUP_WINDOW_DAYS} days later`;

/** The host's webinar promise, under the conditions each seat's own notice is computed from (`seatSessionClaim`, `sessionRefundSpent`) and the dispute that sends the verdict to ops. */
const webinarSeatsRefunded = (tail: string) =>
  `each seat booked before the session started is refunded automatically${tail}. A seat already refunded for it, or whose payment our team still has to check, is left out. If anyone disputes this in time, our team decides instead`;

/** A webinar its host missed: 3 days to offer a new date while any buyer may leave with a full refund; missed twice, everyone is refunded. */
function webinarAbsenceRemedy(
  input: ProposedNoticeInput,
  side: NoticeSide,
): string {
  const lead = "it counts as a missed session";
  if (side === "host") {
    return input.newDateUsed
      ? `${lead} again, and ${webinarSeatsRefunded("")}`
      : `${lead}: you then have ${WEBINAR_NEW_DATE_DAYS} days to set a new date, and anyone may leave with a full refund. Without one, ${webinarSeatsRefunded("")}`;
  }
  if (!input.refund) {
    return input.priorRefund ? PRIOR_REFUND[input.priorRefund] : lead;
  }
  return input.newDateUsed
    ? `${lead} again, and we'll ${refundClause(input.refund, "automatically")}`
    : `${lead}: you may then leave with a full refund, or wait for a new date. If the expert sets none within ${WEBINAR_NEW_DATE_DAYS} days, we'll ${refundClause(input.refund, "automatically")}`;
}

const CANCELLED_PLAN_REMEDY =
  "what was paid for the session is refunded, because the plan was cancelled before its result was known";
const CANCELLED_CREDIT_PLAN_REMEDY =
  "our team reviews the credit return for the session, because the plan was cancelled before its result was known";

/** What a void does once its verdict is confirmed, by the kind of booking; only a class has a make-up. */
function voidRemedy(input: ProposedNoticeInput, side: NoticeSide): string {
  switch (input.booking) {
    case "mentorship":
      if (input.planCancelled) {
        return input.creditReviewed
          ? CANCELLED_CREDIT_PLAN_REMEDY
          : CANCELLED_PLAN_REMEDY;
      }
      return side === "learner"
        ? "the session goes back to your plan's allowance"
        : "the session goes back to the learner's plan allowance";
    case "trial":
      return side === "learner" && input.outcome === "HOST_ABSENT"
        ? "the session won't count as held, anything you paid for it is refunded in full, and you can book a trial again"
        : "the session won't count as held";
    case "consultation":
    case "webinar":
      if (input.booking === "webinar" && input.outcome === "HOST_ABSENT") {
        return webinarAbsenceRemedy(input, side);
      }
      if (side === "host") {
        return input.booking === "consultation"
          ? `it counts as a missed session, and the booking is refunded in full automatically ${LATER}`
          : `it counts as a missed session, and ${webinarSeatsRefunded(` ${LATER}`)}`;
      }
      if (input.refund) {
        return `it counts as a missed session, and we'll ${refundClause(input.refund, `automatically ${LATER}`)}`;
      }
      return input.priorRefund
        ? PRIOR_REFUND[input.priorRefund]
        : "it counts as a missed session";
    case "class":
      if (input.classCancelled) {
        return side === "learner" && input.priorRefund
          ? PRIOR_REFUND[input.priorRefund]
          : "it counts as a missed session, with no make-up because the class was cancelled";
      }
      if (side === "host") {
        return `it counts as a missed session: you then have ${MAKEUP_WINDOW_DAYS} days to hold a make-up, or that session is refunded automatically`;
      }
      if (input.refund) {
        return `it counts as a missed session: the expert then has ${MAKEUP_WINDOW_DAYS} days to hold a make-up, or we'll ${refundClause(input.refund, "automatically")}`;
      }
      return input.priorRefund
        ? PRIOR_REFUND[input.priorRefund]
        : `it counts as a missed session: the expert then has ${MAKEUP_WINDOW_DAYS} days to hold a make-up`;
  }
}

/** An expert's absence from a plan session: confirming it records a strike and extends a plan still open. */
const isPlanNoShow = (input: ProposedNoticeInput) =>
  input.outcome === "HOST_ABSENT" && input.booking === "mentorship";

/** An expert's absence from a webinar or a trial: confirming it records a strike. */
const isEventHostMiss = (input: ProposedNoticeInput) =>
  input.outcome === "HOST_ABSENT" &&
  (input.booking === "webinar" || input.booking === "trial");

function learnerSilence(input: ProposedNoticeInput): string {
  const close = input.windowClosesWhen;
  if (input.outcome === "LEARNER_ABSENT") {
    return `If nobody tells us otherwise by ${close}, it counts as held and isn't refunded.`;
  }
  if (input.outcome === "HOST_ABSENT" && input.booking === "consultation") {
    return input.refund
      ? `We'll ${refundClause(input.refund, `automatically after ${close}`)}, or sooner if you confirm the expert didn't join.`
      : `We'll cancel the session automatically after ${close}, or sooner if you confirm the expert didn't join.`;
  }
  // The new end depends on when the miss is confirmed, and a plan cancelled or refunded first is not extended.
  if (isPlanNoShow(input) && !input.planCancelled) {
    return input.planReopens === false
      ? `After ${close}, or sooner if you confirm it, the session is recorded as missed, and your plan is not extended.`
      : `After ${close}, or sooner if you confirm it, the session goes back to your plan and your plan is extended so it can still be held, unless the plan is cancelled or refunded before the miss is confirmed. We'll tell you the new end date.`;
  }
  return `After ${close}, or sooner if you confirm it, ${voidRemedy(input, "learner")}.`;
}

function hostSilence(input: ProposedNoticeInput): string {
  const lead = `If nobody tells us otherwise by ${input.windowClosesWhen},`;
  if (input.outcome === "LEARNER_ABSENT") {
    return `${lead} it counts as held and your fee for it stays with you.`;
  }
  if (input.outcome === "HOST_ABSENT" && input.booking === "consultation") {
    return `${lead} the booking is refunded in full and the miss is added to your reliability record, which only you and our team see.`;
  }
  if (isPlanNoShow(input) && !input.planCancelled) {
    return input.planReopens === false
      ? `${lead} the session is recorded as missed, the plan is not extended, and the miss is added to your reliability record, which only you and our team see.`
      : `${lead} the session goes back to the learner's plan, the plan is extended unless it is cancelled or refunded before the miss is confirmed, and the miss is added to your reliability record, which only you and our team see.`;
  }
  const remedy = voidRemedy(input, "host");
  return isEventHostMiss(input) || isPlanNoShow(input)
    ? `${lead} ${remedy}. The miss is added to your reliability record, which only you and our team see.`
    : `${lead} ${remedy}.`;
}

/** A learner's second missed plan session in a row, and every second one after it, says what is left and how to stop. */
function missedInARowLine(input: ProposedNoticeInput): string | null {
  const { missedInARow = 0, sessionsLeft = 0 } = input;
  if (
    input.outcome !== "LEARNER_ABSENT" ||
    input.side !== "learner" ||
    missedInARow === 0 ||
    missedInARow % 2 !== 0 ||
    sessionsLeft <= 0
  ) {
    return null;
  }
  const left =
    sessionsLeft === 1 ? "1 session is" : `${sessionsLeft} sessions are`;
  return `That is ${missedInARow} sessions in a row you missed. ${left} left on your plan. If you can't go on, cancel the plan from your booking: the sessions not yet held are refunded on its cancellation terms.`;
}

/** The notice both sides get when the sweep proposes a negative verdict. */
export function proposedNoticeCopy(input: ProposedNoticeInput): NoticeCopy {
  const { outcome, side } = input;
  const lines = [
    `Our record of your ${input.sessionWhen} session of ${input.planTitle} ${RECORDED[outcome][side]}.`,
    side === "learner" ? learnerSilence(input) : hostSilence(input),
    "If the call record is incomplete, our team checks it before anything is applied.",
    "Use the link to confirm this or to tell us what happened.",
  ];
  const inARow = missedInARowLine(input);
  if (inARow) lines.push(inARow);
  if (
    input.hasRecording &&
    outcome === "LEARNER_ABSENT" &&
    side === "learner"
  ) {
    lines.push("The session's recording is in your library.");
  }
  return {
    subject: SUBJECT[outcome][side],
    lines,
    actionLabel: "Report a problem",
  };
}

export interface ReviewedNoticeInput {
  outcome: OccurrenceOutcome;
  side: NoticeSide;
  planTitle: string;
  sessionWhen: string;
}

const NOW_SHOWS: Record<OccurrenceOutcome, Record<NoticeSide, string>> = {
  HELD: { learner: "it was held", host: "it was held" },
  HOST_ABSENT: {
    learner: "the expert didn't join",
    host: "you didn't join",
  },
  CUT_SHORT: {
    learner: "it ended too early to count as held",
    host: "it ended too early to count as held",
  },
  LEARNER_ABSENT: {
    learner: "you didn't join",
    host: "the participant didn't join",
  },
  PLATFORM_OUTAGE: {
    learner:
      "a problem on our side stopped it, so it doesn't count against anyone",
    host: "a problem on our side stopped it, so it doesn't count against anyone",
  },
  NOBODY_JOINED: { learner: "nobody joined it", host: "nobody joined it" },
  INCONCLUSIVE: {
    learner: "we can't tell what happened, and our team will follow up",
    host: "we can't tell what happened, and our team will follow up",
  },
  OFFLINE: {
    learner: "it didn't run on our platform, and our team will follow up",
    host: "it didn't run on our platform, and our team will follow up",
  },
};

/** The one short notice both sides get when ops change a negative verdict. */
export function reviewedNoticeCopy(input: ReviewedNoticeInput): NoticeCopy {
  return {
    subject: "We've reviewed your session",
    lines: [
      `We've reviewed your ${input.sessionWhen} session of ${input.planTitle}. Our record now shows ${NOW_SHOWS[input.outcome][input.side]}.`,
      "The booking shows what this means for it.",
    ],
    actionLabel: "Open the booking",
  };
}
