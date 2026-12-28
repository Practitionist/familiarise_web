/**
 * The rules for an expert dropping one plan session back to the plan ("I can't
 * make this session"), shared by the route's guards and the button's copy.
 * Prisma-free: client components import it.
 */

/** The first drops of one plan carry no strike when given 24 hours' notice; every later one always does. */
export const FREE_DROPS = 2;
/** A drop with less notice than this records a strike. */
const DROP_STRIKE_NOTICE_HOURS = 24;
/** The `BookingStatusHistory.reason` of the occurrence a drop released. */
export const DROP_HISTORY_REASON = "DROPPED_BY_EXPERT";

const HOUR_MS = 3_600_000;

type DropBlock = "STARTED" | "RESCHEDULE_OPEN";

/** Why this session cannot be dropped now, or null when it can. */
export function dropBlock(args: {
  startsAt: Date | string;
  now: Date;
  rescheduleOpen: boolean;
}): DropBlock | null {
  if (args.rescheduleOpen) return "RESCHEDULE_OPEN";
  if (new Date(args.startsAt).getTime() <= args.now.getTime()) return "STARTED";
  return null;
}

/** Why a drop records a strike: the plan's free ones are used, or its notice is short. */
export type DropStrike = "PAST_FREE" | "LATE";

/** The strike dropping this session now records, or null for none. */
export function dropStrike(args: {
  startsAt: Date | string;
  now: Date;
  /** Drops of the plan before this one. */
  sessionsDropped: number;
}): DropStrike | null {
  if (args.sessionsDropped >= FREE_DROPS) return "PAST_FREE";
  const notice = new Date(args.startsAt).getTime() - args.now.getTime();
  return notice < DROP_STRIKE_NOTICE_HOURS * HOUR_MS ? "LATE" : null;
}

export const DROP_BLOCK_COPY: Record<DropBlock, string> = {
  STARTED: "This session has already started, so it can't be dropped.",
  RESCHEDULE_OPEN:
    "A reschedule is waiting for an answer on this plan. Drop a session once it's settled.",
};

const DROP_RULE =
  "The session goes back to the learner's plan and the plan runs 7 days longer.";

/** The strike a drop carries, said before it is confirmed; the server's refusal says the same. */
export const DROP_STRIKE_COPY: Record<DropStrike, string> = {
  LATE: "This session starts in less than 24 hours, so a strike is added to your reliability record. Only you and our team see it.",
  PAST_FREE: `You've already dropped ${FREE_DROPS} sessions of this plan, so a strike is added to your reliability record whatever the notice. Only you and our team see it.`,
};

/** What the expert is told before confirming: what the drop does, and the strike it carries. */
export function dropConfirmCopy(strike: DropStrike | null): string {
  return dropConfirmWith(
    strike
      ? DROP_STRIKE_COPY[strike]
      : `You can drop ${FREE_DROPS} sessions of a plan without a strike, with 24 hours' notice.`,
  );
}

/** The confirm with the server's own warning, when the drop carries a strike this screen did not know of. */
export const dropConfirmWith = (warning: string): string =>
  `${DROP_RULE} ${warning}`;
