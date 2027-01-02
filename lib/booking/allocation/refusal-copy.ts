// Turns the validator's tagged findings into plain user copy. The tagged
// strings (times as ISO, counts) are developer detail: they ride `details`
// to logs and Sentry, never the response.

import { SLOT_TOO_FAR_MESSAGE } from "@/lib/payments/utils/slot-validation";
import { byCodeUnit } from "@/lib/scheduling/code-unit-order";
import {
  AllocationConflictError,
  AllocationValidationError,
  PickedTimesBookedError,
  SlotShortageError,
} from "@/utils/scheduling-engine/errors";
import type { ConflictDetail } from "@/utils/scheduling-engine/types";

/** Plain copy per validator tag. */
const COPY_BY_TAG: Record<string, string> = {
  CONFLICT: "One of these times is already booked. Pick another time.",
  COLLABORATOR_CONFLICT:
    "A co-host already has a session at one of these times. Pick another time.",
  COLLABORATOR_SCHEDULE:
    "One of these times is outside a co-host's available hours. Pick another time.",
  OUTSIDE_AVAILABILITY:
    "One of these times is outside the expert's available hours or this plan's scheduling period. Pick another time.",
  DAILY_LIMIT:
    "These times put too many sessions on one day. Spread them across more days.",
  TOO_SOON:
    "One of these times has passed or starts too soon to confirm. Pick a later time.",
  TOO_FAR: SLOT_TOO_FAR_MESSAGE,
  OUTSIDE_PLAN_WEEK:
    "A mentorship is scheduled one plan week at a time. Pick times inside the open week shown on the calendar.",
  PLAN_WEEK_FULL:
    "That's more sessions than this plan week has room for. Remove a time, or place it next week.",
  PLAN_TOTAL_REACHED:
    "Every session this plan includes already has a time. Remove a time to place a new one.",
};

const FALLBACK_COPY =
  "These times don't fit this booking's sessions. Pick different times.";

/** The `[TAG]` a validator finding starts with, if any. */
function tagOf(finding: string): string | null {
  return /^\[([A-Z_]+)\]/.exec(finding)?.[1] ?? null;
}

/** Plan-week findings name the real cause when a generic one is reported beside them. */
const PLAN_WEEK_TAGS = [
  "PLAN_TOTAL_REACHED",
  "PLAN_WEEK_FULL",
  "OUTSIDE_PLAN_WEEK",
];

/** The tag a list of validator findings is reported under: a plan-week finding first, else the first tagged one. */
function reportedTag(findings: readonly string[]): string | null {
  const tags = findings.map(tagOf);
  return (
    PLAN_WEEK_TAGS.find((planTag) => tags.includes(planTag)) ??
    tags.find((found) => found !== null && COPY_BY_TAG[found] !== undefined) ??
    null
  );
}

/** Whether a co-host's published hours are what the refusal is reported under. */
export function isCohostHoursRefusal(findings: readonly string[]): boolean {
  return reportedTag(findings) === "COLLABORATOR_SCHEDULE";
}

/** Plain copy for a list of validator findings. */
export function refusalCopyFor(findings: readonly string[]): string {
  const tag = reportedTag(findings);
  return tag ? COPY_BY_TAG[tag] : FALLBACK_COPY;
}

/** The booked picks as full ISO instants; a conflict's `slot` is UTC without its zone suffix. */
function bookedStartsOf(conflicts: readonly ConflictDetail[]): string[] {
  return [
    ...new Set(
      conflicts.map((conflict) => new Date(`${conflict.slot}Z`).toISOString()),
    ),
  ].sort(byCodeUnit);
}

/**
 * A failed out-of-transaction validation, as a typed 400 with plain copy. One
 * reported as a booked time also names the booked picks, so the grid drops them,
 * and the expert's own booking behind the first one.
 */
export function validationRefusal(
  findings: readonly string[],
  conflicts: readonly ConflictDetail[] = [],
  expertProfileId?: string,
): AllocationValidationError {
  const message = refusalCopyFor(findings);
  const booked =
    reportedTag(findings) === "CONFLICT" ? bookedStartsOf(conflicts) : [];
  if (booked.length === 0) {
    return new AllocationValidationError(message, "VALIDATION_ERROR", {
      findings,
    });
  }
  const own = conflicts.find((conflict) => conflict.onExpertCalendar);
  return new PickedTimesBookedError(
    message,
    booked,
    { findings },
    own && expertProfileId
      ? {
          appointmentId: own.appointmentId,
          at: new Date(`${own.slot}Z`),
          expertProfileId,
        }
      : undefined,
  );
}

/** The search's shortage for an event with a co-host: the same counts, saying whose time was searched. */
export function sharedTimeShortage(
  shortage: SlotShortageError,
): SlotShortageError {
  const { placeableSessions, requiredSessions } = shortage;
  return new SlotShortageError(
    `Only ${placeableSessions} of ${requiredSessions} sessions fit in the time the host and every co-host have open and free. Open up more shared time, or pick other times yourself.`,
    placeableSessions,
    requiredSessions,
    shortage.shortPlan,
  );
}

/** A time taken between the validation and the write, as a typed 409. */
export function slotTakenRefusal(
  findings: readonly string[],
): AllocationConflictError {
  return new AllocationConflictError(
    "One of these times was just booked. Pick another time and try again.",
    "SLOT_TAKEN",
    { findings },
  );
}
