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

/** An expert no-show on a plan session, once its verdict is confirmed. */
export function missedNoticeCopy(
  input: PlanSessionNoticeInput & {
    /** The plan's new end in the recipient's zone, or null when it was not reopened. */
    newEndWhen: string | null;
  },
): NoticeCopy {
  const learner = input.side === "learner";
  const back = learner
    ? "The session went back to your plan"
    : "The session went back to the learner's plan";
  const reopened = learner
    ? `${back}, and your plan now runs until ${input.newEndWhen} so it can still be held.`
    : `${back}, and the plan now runs until ${input.newEndWhen}.`;
  return {
    subject: learner
      ? "Your missed session is back on your plan"
      : "Your missed session is confirmed",
    lines: [
      `It is confirmed that ${learner ? "the expert" : "you"} didn't join your ${input.sessionWhen} session of ${input.planTitle}.`,
      input.newEndWhen ? reopened : `${back}.`,
      ...(learner ? [] : [`The miss is added to ${RECORD}.`]),
    ],
    actionLabel: ACTION,
  };
}
