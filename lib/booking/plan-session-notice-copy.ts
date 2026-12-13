/**
 * The words of the two plan-session notices an expert's miss sends, shared by
 * the bell and the email. Pure: the session time arrives formatted in the
 * recipient's zone. A learner's notice never mentions a strike.
 */
import type { NoticeCopy, NoticeSide } from "./outcome-notice-copy";

const RECORD = "your reliability record, which only you and our team see";

const ACTION = "Open the booking";

interface PlanSessionNoticeInput {
  side: NoticeSide;
  planTitle: string;
  /** The session's start, in the recipient's zone. */
  sessionWhen: string;
}

/** The expert dropped one session back to the plan ("I can't make this session"). */
export function droppedNoticeCopy(
  input: PlanSessionNoticeInput & { expertName: string; strike: boolean },
): NoticeCopy {
  if (input.side === "learner") {
    return {
      subject: "Your expert can't make a session",
      lines: [
        `${input.expertName} can't make your ${input.sessionWhen} session of ${input.planTitle}, so it went back to your plan.`,
        "Your plan runs 7 days longer, so the session can still be held.",
      ],
      actionLabel: ACTION,
    };
  }
  return {
    subject: "Session dropped",
    lines: [
      `Your ${input.sessionWhen} session of ${input.planTitle} went back to the learner's plan, and the plan runs 7 days longer.`,
      ...(input.strike
        ? [
            `It was dropped less than 24 hours before it started, so it is added to ${RECORD}.`,
          ]
        : []),
    ],
    actionLabel: ACTION,
  };
}

/** What the confirmation did to the plan: reopened it until a new end, or left it closed and why. */
export type MissedPlan =
  | { reopened: true; newEndWhen: string }
  | { reopened: false; because: "ended" | "returned" };

const CLOSED: Record<
  "ended" | "returned",
  Record<"learner" | "host", string>
> = {
  ended: {
    learner:
      "Your plan has already ended, so the session can't be booked again.",
    host: "The plan has already ended, so it is not extended.",
  },
  returned: {
    learner:
      "Some or all of your plan's payment has already been returned, or is being returned, so your plan is not extended.",
    host: "Some or all of the plan's payment has already been returned, or is being returned, so the plan is not extended.",
  },
};

/** The plan's line of the confirmation: the session is back on it only when it reopened. */
function missedPlanLine(learner: boolean, plan: MissedPlan): string {
  if (!plan.reopened) return CLOSED[plan.because][learner ? "learner" : "host"];
  return learner
    ? `The session went back to your plan, and your plan now runs until ${plan.newEndWhen} so it can still be held.`
    : `The session went back to the learner's plan, and the plan now runs until ${plan.newEndWhen}.`;
}

/** An expert no-show on a plan session, once its verdict is confirmed. */
export function missedNoticeCopy(
  input: PlanSessionNoticeInput & { plan: MissedPlan },
): NoticeCopy {
  const learner = input.side === "learner";
  let subject = "Your missed session is confirmed";
  if (learner) {
    subject = input.plan.reopened
      ? "Your missed session is back on your plan"
      : "Your expert's missed session is confirmed";
  }
  return {
    subject,
    lines: [
      `It is confirmed that ${learner ? "the expert" : "you"} didn't join your ${input.sessionWhen} session of ${input.planTitle}.`,
      missedPlanLine(learner, input.plan),
      ...(learner ? [] : [`The miss is added to ${RECORD}.`]),
    ],
    actionLabel: ACTION,
  };
}
