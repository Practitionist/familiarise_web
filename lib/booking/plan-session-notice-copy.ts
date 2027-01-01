/**
 * The words of the two plan-session notices an expert's miss sends, shared by
 * the bell and the email. Pure: the session time arrives formatted in the
 * recipient's zone. A learner's notice never mentions a strike.
 */
import type { NoticeCopy, NoticeSide } from "./outcome-notice-copy";
import type { RenewalShift } from "./renewal-window";
import { FREE_DROPS, type DropStrike } from "./session-drop-rules";

const RECORD = "your reliability record, which only you and our team see";

const ACTION = "Open the booking";

interface PlanSessionNoticeInput {
  side: NoticeSide;
  planTitle: string;
  /** The session's start, in the recipient's zone. */
  sessionWhen: string;
}

const DROP_REASON: Record<DropStrike, string> = {
  LATE: "It was dropped less than 24 hours before it started",
  PAST_FREE: `You had already dropped ${FREE_DROPS} sessions of this plan`,
};

/** What a plan's later end did to its renewal, for one side; null when nothing did. */
export function renewalLine(
  side: NoticeSide,
  shift: RenewalShift | null,
  when: (at: Date) => string,
): string | null {
  if (!shift) return null;
  const renewal = side === "learner" ? "Your renewal" : "The learner's renewal";
  return shift.kind === "moved"
    ? `${renewal} of this plan moves with it and now starts on ${when(shift.startsAt)}.`
    : `${renewal} of this plan keeps the sessions already set and now ends later, on ${when(shift.endsAt)}.`;
}

/** The expert dropped one session back to the plan ("I can't make this session"). */
export function droppedNoticeCopy(
  input: PlanSessionNoticeInput & {
    expertName: string;
    strike: DropStrike | null;
    /** `renewalLine`'s sentence. */
    renewalLine: string | null;
  },
): NoticeCopy {
  const renewal = input.renewalLine ? [input.renewalLine] : [];
  if (input.side === "learner") {
    return {
      subject: "Your expert can't make a session",
      lines: [
        `${input.expertName} can't make your ${input.sessionWhen} session of ${input.planTitle}, so it went back to your plan.`,
        "Your plan runs 7 days longer, so the session can still be held.",
        ...renewal,
      ],
      actionLabel: ACTION,
    };
  }
  return {
    subject: "Session dropped",
    lines: [
      `Your ${input.sessionWhen} session of ${input.planTitle} went back to the learner's plan, and the plan runs 7 days longer.`,
      ...renewal,
      ...(input.strike
        ? [`${DROP_REASON[input.strike]}, so it is added to ${RECORD}.`]
        : []),
    ],
    actionLabel: ACTION,
  };
}

/**
 * What the confirmation did to the plan and the session's money: reopened the
 * plan until a new end; refunded the session now, because the plan closed
 * counting it as held, or left its referral credit to a person; refunds what a cancel's terms had left of it; left it
 * refunded by the cancel or plan end that closed the plan; or left it to plan end, less what already went back.
 */
export type MissedPlan =
  | { state: "reopened"; newEndWhen: string; renewalLine: string | null }
  | { state: "late-refund" }
  | { state: "late-review" }
  | { state: "rest-refund" }
  | { state: "refunded"; at: "cancelled" | "ended" }
  | { state: "returned" };

type Lines = Record<NoticeSide, string>;

// Staged before the refund is attempted, so both sides are promised it, never told it is made.
const LATE_REFUND: Lines = {
  learner: "Your plan has ended, so we'll refund this session instead.",
  host: "The plan has ended, so we'll refund the learner for this session.",
};

const LATE_REVIEW: Lines = {
  learner:
    "Your plan has ended, so our team reviews the credit return for this session.",
  host: "The plan has ended, so our team reviews the learner's credit return for this session.",
};

const REST_REFUND: Lines = {
  learner:
    "Part of this session was refunded when your plan was cancelled. We'll refund the rest.",
  host: "The learner was refunded part of this session when the plan was cancelled. We'll refund them the rest.",
};

const REFUNDED: Record<"cancelled" | "ended", Lines> = {
  cancelled: {
    learner: "This session was refunded when your plan was cancelled.",
    host: "The plan was cancelled, and the learner was refunded for this session then.",
  },
  ended: {
    learner: "This session was refunded when your plan ended.",
    host: "The plan has ended, and the learner was refunded for this session then.",
  },
};

const RETURNED: Lines = {
  learner:
    "Your plan isn't extended. Any part of this session's price that hasn't already been returned is refunded when your plan is settled.",
  host: "The plan isn't extended, and the learner is refunded for this session when the plan is settled, less anything already returned.",
};

/** The plan's line of the confirmation: the session is back on it only when it reopened. */
function missedPlanLine(side: NoticeSide, plan: MissedPlan): string {
  switch (plan.state) {
    case "reopened":
      return side === "learner"
        ? `The session went back to your plan, and your plan now runs until ${plan.newEndWhen} so it can still be held.`
        : `The session went back to the learner's plan, and the plan now runs until ${plan.newEndWhen}.`;
    case "late-refund":
      return LATE_REFUND[side];
    case "late-review":
      return LATE_REVIEW[side];
    case "rest-refund":
      return REST_REFUND[side];
    case "refunded":
      return REFUNDED[plan.at][side];
    case "returned":
      return RETURNED[side];
  }
}

/** An expert no-show on a plan session, once its verdict is confirmed. */
export function missedNoticeCopy(
  input: PlanSessionNoticeInput & { plan: MissedPlan },
): NoticeCopy {
  const learner = input.side === "learner";
  let subject = "Your missed session is confirmed";
  if (learner) {
    subject =
      input.plan.state === "reopened"
        ? "Your missed session is back on your plan"
        : "Your expert's missed session is confirmed";
  }
  return {
    subject,
    lines: [
      `It is confirmed that ${learner ? "the expert" : "you"} didn't join your ${input.sessionWhen} session of ${input.planTitle}.`,
      missedPlanLine(input.side, input.plan),
      ...(input.plan.state === "reopened" && input.plan.renewalLine
        ? [input.plan.renewalLine]
        : []),
      ...(learner ? [] : [`The miss is added to ${RECORD}.`]),
    ],
    actionLabel: ACTION,
  };
}
