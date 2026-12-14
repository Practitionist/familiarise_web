/**
 * The rules for an expert dropping one plan session back to the plan ("I can't
 * make this session"), shared by the route's guards and the button's copy.
 * Prisma-free: client components import it.
 */

/** Sessions one plan's expert may drop; `mentorship_sessions_dropped_by_expert_range` enforces it. */
export const DROP_CAP = 2;
/** A drop with less notice than this records a strike. */
const DROP_STRIKE_NOTICE_HOURS = 24;
/** The `BookingStatusHistory.reason` of the occurrence a drop released. */
export const DROP_HISTORY_REASON = "DROPPED_BY_EXPERT";

const HOUR_MS = 3_600_000;

type DropBlock = "STARTED" | "CAP_REACHED" | "RESCHEDULE_OPEN";

/** Why this session cannot be dropped now, or null when it can. */
export function dropBlock(args: {
  startsAt: Date | string;
  now: Date;
  sessionsDropped: number;
  rescheduleOpen: boolean;
}): DropBlock | null {
  if (args.sessionsDropped >= DROP_CAP) return "CAP_REACHED";
  if (args.rescheduleOpen) return "RESCHEDULE_OPEN";
  if (new Date(args.startsAt).getTime() <= args.now.getTime()) return "STARTED";
  return null;
}

/** Whether dropping a session that starts at `startsAt` records a strike. */
export const dropRecordsStrike = (startsAt: Date | string, now: Date) =>
  new Date(startsAt).getTime() - now.getTime() <
  DROP_STRIKE_NOTICE_HOURS * HOUR_MS;

export const DROP_BLOCK_COPY: Record<DropBlock, string> = {
  STARTED: "This session has already started, so it can't be dropped.",
  CAP_REACHED: `You've already dropped ${DROP_CAP} sessions of this plan. If you can't make this one, propose a new time for it.`,
  RESCHEDULE_OPEN:
    "A reschedule is waiting for an answer on this plan. Drop a session once it's settled.",
};

const DROP_RULE =
  "The session goes back to the learner's plan and the plan runs 7 days longer. You can do this twice per plan.";

/** What the expert is told before confirming; inside 24 hours it names the strike. */
export function dropConfirmCopy(strike: boolean): string {
  return strike
    ? `${DROP_RULE} This session starts in less than 24 hours, so a strike is added to your reliability record, which only you and our team see.`
    : DROP_RULE;
}

/** The refusal when the confirm the expert saw named no strike but the drop would now record one. */
export const DROP_STRIKE_UNCONFIRMED_COPY =
  "This session now starts in less than 24 hours, so dropping it adds a strike to your reliability record. Read the new warning and confirm again.";
