/**
 * The lowest price each plan may be saved at, in paise, from the numbers in
 * `./floors`. Checked when a plan is created and when an edit changes its
 * price, length or screen share; no plan has a maximum here.
 */
import type { PlanScreenShare } from "@prisma/client";

import {
  ACTIVE_GROUP_FLOORS,
  LONG_SESSION_HOURLY,
  MAX_PACK_DISCOUNT_BPS,
  SCREEN_SHARE_ADDITION_PER_HOUR_PAISE,
  SESSION_BUCKETS,
} from "./floors";

const RUPEE_PAISE = 100;
const BPS = 10_000;
/** A webinar or a lesson up to this long costs the listed minimum; a longer one grows by the minute. */
const GROUP_BASE_MINUTES = 60;

/** `numerator / denominator` paise, rounded up to a whole rupee. */
function ceilToRupee(numerator: number, denominator: number): number {
  return Math.ceil(numerator / (denominator * RUPEE_PAISE)) * RUPEE_PAISE;
}

function assertPositiveMinutes(minutes: number): void {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new RangeError(`A session length must be positive, got ${minutes}`);
  }
}

function assertWholeSessions(sessions: number): void {
  if (!Number.isSafeInteger(sessions) || sessions <= 0) {
    throw new RangeError(
      `A plan must hold a positive whole number of sessions, got ${sessions}`,
    );
  }
}

function sessionPrice(
  minutes: number,
  pick: "minPaise" | "defaultPaise",
  screenShare: PlanScreenShare,
): number {
  assertPositiveMinutes(minutes);
  const bucket = SESSION_BUCKETS.find((b) => minutes <= b.maxMinutes);
  const base = bucket
    ? bucket[pick]
    : ceilToRupee(LONG_SESSION_HOURLY[pick] * minutes, 60);
  return (
    base +
    ceilToRupee(SCREEN_SHARE_ADDITION_PER_HOUR_PAISE[screenShare] * minutes, 60)
  );
}

/** The lowest price of one 1:1 session. */
export function minPriceForSession(
  minutes: number,
  screenShare: PlanScreenShare,
): number {
  return sessionPrice(minutes, "minPaise", screenShare);
}

/** The price the editor suggests for one 1:1 session. */
export function defaultPriceForSession(
  minutes: number,
  screenShare: PlanScreenShare,
): number {
  return sessionPrice(minutes, "defaultPaise", screenShare);
}

/** The lowest total price of a pack, mentorship or monthly plan, whatever its length. */
export function minPriceForPack(
  sessionMinutes: number,
  totalSessions: number,
  screenShare: PlanScreenShare,
): number {
  assertWholeSessions(totalSessions);
  return ceilToRupee(
    minPriceForSession(sessionMinutes, screenShare) *
      totalSessions *
      (BPS - MAX_PACK_DISCOUNT_BPS),
    BPS,
  );
}

function groupUnitPrice(basePaise: number, minutes: number): number {
  assertPositiveMinutes(minutes);
  return ceilToRupee(
    basePaise * Math.max(minutes, GROUP_BASE_MINUTES),
    GROUP_BASE_MINUTES,
  );
}

/** The lowest price of a webinar seat that is not free. */
export function minPriceForWebinarSeat(
  minutes: number,
  screenShare: PlanScreenShare,
): number {
  return groupUnitPrice(ACTIVE_GROUP_FLOORS.webinarSeat[screenShare], minutes);
}

/** The lowest price of a class seat: one lesson's minimum, times its lessons. */
export function minPriceForClass(
  lessonMinutes: number,
  totalLessons: number,
  screenShare: PlanScreenShare,
): number {
  assertWholeSessions(totalLessons);
  return (
    groupUnitPrice(
      ACTIVE_GROUP_FLOORS.classLesson[screenShare],
      lessonMinutes,
    ) * totalLessons
  );
}

/** A plan saved below its price floor; the message is shown to the expert as written. */
export class PlanPriceBelowFloorError extends Error {
  readonly code = "PLAN_PRICE_BELOW_FLOOR" as const;
  readonly httpStatus = 400;

  constructor(
    readonly minPaise: number,
    message: string,
  ) {
    super(message);
    this.name = "PlanPriceBelowFloorError";
  }
}

export type PlanPriceInput = {
  pricePaise: number;
  screenShare: PlanScreenShare;
} & (
  | { kind: "SESSION" | "WEBINAR"; durationInHours: number }
  | {
      kind: "PACK" | "CLASS";
      sessionDurationInHours: number;
      totalSessions: number;
    }
);

const rupees = (paise: number) =>
  `₹${(paise / RUPEE_PAISE).toLocaleString("en-IN")}`;
const minutesOf = (hours: number) => Math.round(hours * 60);
const counted = (n: number, noun: string) =>
  `${n} ${noun}${n === 1 ? "" : "s"}`;

/** The plan's minimum and the words that name it; only a webinar may also be free. */
function floorOf(plan: PlanPriceInput): { minPaise: number; subject: string } {
  switch (plan.kind) {
    case "SESSION": {
      const minutes = minutesOf(plan.durationInHours);
      return {
        minPaise: minPriceForSession(minutes, plan.screenShare),
        subject: `A ${minutes}-minute session`,
      };
    }
    case "WEBINAR": {
      const minutes = minutesOf(plan.durationInHours);
      return {
        minPaise: minPriceForWebinarSeat(minutes, plan.screenShare),
        subject: `A seat in a ${minutes}-minute webinar`,
      };
    }
    case "PACK": {
      const minutes = minutesOf(plan.sessionDurationInHours);
      return {
        minPaise: minPriceForPack(
          minutes,
          plan.totalSessions,
          plan.screenShare,
        ),
        subject: `A plan of ${counted(plan.totalSessions, `${minutes}-minute session`)}`,
      };
    }
    case "CLASS": {
      const minutes = minutesOf(plan.sessionDurationInHours);
      return {
        minPaise: minPriceForClass(
          minutes,
          plan.totalSessions,
          plan.screenShare,
        ),
        subject: `A class of ${counted(plan.totalSessions, `${minutes}-minute lesson`)}`,
      };
    }
  }
}

/** Throws `PlanPriceBelowFloorError` when a plan is priced under its minimum. */
export function assertPlanPriceWithinBounds(plan: PlanPriceInput): void {
  const mayBeFree = plan.kind === "WEBINAR";
  if (mayBeFree && plan.pricePaise === 0) return;
  const { minPaise, subject } = floorOf(plan);
  if (plan.pricePaise >= minPaise) return;
  throw new PlanPriceBelowFloorError(
    minPaise,
    `${subject} must be priced at ${rupees(minPaise)} or more${mayBeFree ? ", or be free" : ""}.`,
  );
}
