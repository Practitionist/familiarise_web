// @vitest-environment node
/** Every number on docs/booking/29-rules-at-a-glance.md is the one the code uses. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { LEARNER_JOIN_WINDOW_MS } from "@/lib/appointments/occurrences";
import {
  EXIT_WINDOW_DAYS,
  EXIT_WINDOW_MISSES,
  exitThresholdFor,
} from "@/lib/booking/class-series";
import { SOLD_EVENT_MOVES } from "@/lib/booking/event-move-limit";
import {
  ADDED_SESSION_LEAD_MS,
  EVENT_SCHEDULE_LEAD_MS,
} from "@/lib/booking/event-time-rules";
import { GIVE_BACK_MS } from "@/lib/booking/session-add-record";
import { EVENT_WAITLIST_USER_CAP } from "@/lib/booking/event-waitlist";
import {
  EXPERT_STRIKE_THRESHOLD,
  EXPERT_STRIKE_WINDOW_DAYS,
} from "@/lib/booking/expert-reliability-rules";
import {
  EXTRA_SESSION_WINDOW_DAYS,
  SOLD_SESSIONS_PER_EXTRA,
} from "@/lib/booking/extra-session-rules";
import { BACKUP_INTEREST_CAP } from "@/lib/booking/interest/backup-interest-list";
import {
  leadMsFor,
  MAX_BOOKING_HORIZON_DAYS,
  PAID_UNALLOCATED_HOURS,
  PLAN_START_HORIZON_DAYS,
  RESCHEDULE_MIN_LEAD_HOURS,
  UNPAID_APPROVAL_LEAD_TIME_MS,
} from "@/lib/booking/lead-time";
import {
  MAKEUP_WINDOW_DAYS,
  OUTCOME_REPORT_WINDOW_HOURS,
  WEBINAR_NEW_DATE_DAYS,
} from "@/lib/booking/misses";
import { PARKED_MAX_DAYS } from "@/lib/booking/parked-booking";
import { PARKED_CONSULTATION_PAST_START_HOURS } from "@/lib/booking/parked-consultation-sweep";
import { MAX_ACTIVE_REQUESTS_PER_USER } from "@/lib/booking/request-caps";
import {
  MAX_EXPERT_RESCHEDULES,
  MAX_LEARNER_RESCHEDULES,
  MAX_TRIAL_RESCHEDULES_PER_SIDE,
} from "@/lib/booking/reschedule-caps";
import { PROPOSAL_MAX_LIFETIME_HOURS } from "@/lib/booking/reschedule-proposals";
import { RETIME_FREE_LEAVE_MAX_MS } from "@/lib/booking/retime-leave";
import { FREE_DROPS } from "@/lib/booking/session-drop-rules";
import { VOID_LOSS_MINUTES } from "@/lib/booking/session-outcome";
import {
  RETURN_CAP,
  RETURN_EXTENSION_MS,
  RETURN_NOTICE_HOURS,
} from "@/lib/booking/session-return-rules";
import { CANCEL_FREEZE_BEFORE_START_MS } from "@/lib/booking/session-window";
import {
  ENDING_FROM_DAYS,
  REVIEW_FROM_DAYS,
  REVIEW_UNTIL_DAYS,
} from "@/lib/booking/learner-follow-ups";
import { WEEK_NUDGE_DAYS } from "@/lib/booking/week-nudge";
import { MAX_GROUP_SESSION_PARTICIPANTS } from "@/lib/events/capacity";
import {
  APPROVAL_PAYMENT_EXPIRATION_HOURS,
  APPROVAL_PAYMENT_REMINDER_MS,
  DIRECT_CHECKOUT_HOLD_MS,
  MINIMUM_BOOKING_LEAD_TIME_MINUTES,
  SEAT_GATEWAY_TIMEOUT_MS,
} from "@/lib/payments/constants";
import {
  EVENT_REFUND_WINDOW_HOURS_DEFAULT,
  EVENT_REFUND_WINDOW_HOURS_MAX,
  EXPERT_INITIATED_PCT,
  MAX_POLICY_TIERS,
  PLATFORM_DEFAULT_TIERS,
} from "@/lib/payments/operations/cancellation-policy";
import { PAYOUT_CONSTANTS } from "@/lib/payments/payouts/constants";
import { MAX_TRIALS_PER_DAY } from "@/lib/trials/book-trial";
import { TRIAL_CONVERSION_WINDOW_MS } from "@/lib/trials/conversion";
import {
  FREE_TRIAL_WINDOW_MS,
  MAX_FREE_TRIALS,
} from "@/lib/trials/free-trial-limit";
import {
  ClassPlanSchema,
  MentorshipPlanSchema,
  sessionDurationInHoursSchema,
  sessionsPerWeekSchema,
  sittingDurationInHoursSchema,
} from "@/schemas/plans";
import { MAX_ACTIVE_PLAN_CLIENTS_RANGE } from "@/schemas/plan-clients";
import { TRIAL_DURATION_MINUTES } from "@/schemas/trial-length";
import {
  MENTORSHIP_NUDGE_HOURS,
  PENDING_CONSULTATION_EXPIRATION_HOURS,
} from "@/scripts/appointments/expire-stale-requests";
import { REMINDER_WINDOWS } from "@/scripts/appointments/send-appointment-reminders";
import { MAX_CLASS_SESSIONS_PER_DAY } from "@/utils/scheduling-engine/sessionCaps";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HOLD = PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS;

const spoken = (ms: number) => {
  const [count, unit] =
    ms % HOUR === 0 ? [ms / HOUR, "hour"] : [ms / MINUTE, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};
const list = (items: readonly (string | number)[]) =>
  `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** The smallest and largest value a schema takes, out of `candidates` in ascending order. */
function bounds(schema: z.ZodTypeAny, candidates: readonly number[]) {
  const taken = candidates.filter((n) => schema.safeParse(n).success);
  return [taken[0], taken.at(-1)] as const;
}
const wholes = Array.from({ length: 401 }, (_, n) => n);
const halves = wholes.map((n) => n / 2);
const range = (schema: z.ZodTypeAny) => bounds(schema, wholes).join(" to ");
const hours = (schema: z.ZodTypeAny) => {
  const [min, max] = bounds(schema, halves);
  return `${spoken(min * HOUR)} to ${spoken((max ?? 0) * HOUR)}`;
};

const learnerRefund = PLATFORM_DEFAULT_TIERS.map((t) =>
  t.hoursBefore > 0
    ? `${t.hoursBefore} hours before: ${t.refundPct}%`
    : `later: ${t.refundPct}%`,
).join("; ");
const LONG_CLASS = 100;

/** The Number cell of every row that shows a digit. */
const NUMBERS: Record<string, string> = {
  A1: spoken(CANCEL_FREEZE_BEFORE_START_MS),
  A2: `${EXPERT_INITIATED_PCT}% of what was not delivered`,
  A3: list(
    REMINDER_WINDOWS.map((w) =>
      w.label
        .replace(/^1h$/, "1 hour")
        .replace(/h$/, " hours")
        .replace(/m$/, " minutes"),
    ),
  ),
  A4: spoken(LEARNER_JOIN_WINDOW_MS),
  A6: `${VOID_LOSS_MINUTES} minutes, or half a shorter session`,
  A8: `${OUTCOME_REPORT_WINDOW_HOURS} hours`,
  A9: `${EXPERT_STRIKE_THRESHOLD} in ${EXPERT_STRIKE_WINDOW_DAYS} days`,
  A10: `${PAYOUT_CONSTANTS.NEW_EXPERT_EXTRA_HOLD_DAYS} days`,
  A11: `${PAYOUT_CONSTANTS.NEW_EXPERT_TENURE_DAYS} days and ₹${(PAYOUT_CONSTANTS.NEW_EXPERT_LIFETIME_SHARE_PAISE / 100).toLocaleString("en-IN")}`,
  A12: `${BACKUP_INTEREST_CAP}`,
  C1: hours(sittingDurationInHoursSchema),
  C3: `${MINIMUM_BOOKING_LEAD_TIME_MINUTES} minutes`,
  C4: spoken(UNPAID_APPROVAL_LEAD_TIME_MS),
  C5: `${MAX_BOOKING_HORIZON_DAYS} days`,
  C6: spoken(DIRECT_CHECKOUT_HOLD_MS),
  C7: `${PENDING_CONSULTATION_EXPIRATION_HOURS} hours`,
  C8: `${APPROVAL_PAYMENT_EXPIRATION_HOURS} hours, reminder after ${APPROVAL_PAYMENT_REMINDER_MS / HOUR}`,
  C9: `${MAX_ACTIVE_REQUESTS_PER_USER}`,
  C11: `${MAX_LEARNER_RESCHEDULES} by the learner, ${MAX_EXPERT_RESCHEDULES} by the expert`,
  C12: `${RESCHEDULE_MIN_LEAD_HOURS} hours`,
  C13: `${PROPOSAL_MAX_LIFETIME_HOURS} hours`,
  C14: learnerRefund,
  C16: `${MAKEUP_WINDOW_DAYS} days`,
  C17: `${PARKED_MAX_DAYS} days, or ${PARKED_CONSULTATION_PAST_START_HOURS} hours after the old start if sooner`,
  C18: `${HOLD.CONSULTATION} hours`,
  M1: range(sessionsPerWeekSchema),
  M2: hours(sessionDurationInHoursSchema),
  M3: `${range(MentorshipPlanSchema.shape.durationInMonths)} months, or ${range(MentorshipPlanSchema.shape.durationInWeeks)} weeks`,
  M4: `${PLAN_START_HORIZON_DAYS} days`,
  M6: `${PAID_UNALLOCATED_HOURS} hours`,
  M7: `${list(MENTORSHIP_NUDGE_HOURS)} hours`,
  M8: `${list(WEEK_NUDGE_DAYS)} days`,
  M9: `No limit until set, then ${MAX_ACTIVE_PLAN_CLIENTS_RANGE.min} to ${MAX_ACTIVE_PLAN_CLIENTS_RANGE.max}`,
  M10: `${RETURN_CAP} per plan, ${RETURN_NOTICE_HOURS} hours ahead`,
  M11: `${FREE_DROPS} per plan`,
  M12: `${RETURN_EXTENSION_MS / DAY} days`,
  M15: `${HOLD.MENTORSHIP / 24} days`,
  M19: `${ENDING_FROM_DAYS} days ahead`,
  A16: `${REVIEW_FROM_DAYS} to ${REVIEW_UNTIL_DAYS} days after the end`,
  M18: `Up to ${PLAN_START_HORIZON_DAYS} days ahead`,
  W1: `${MAX_GROUP_SESSION_PARTICIPANTS}`,
  W2: hours(sittingDurationInHoursSchema),
  W3: spoken(EVENT_SCHEDULE_LEAD_MS),
  W5: spoken(SEAT_GATEWAY_TIMEOUT_MS),
  W6: `${EVENT_REFUND_WINDOW_HOURS_DEFAULT} hours before; the expert may set up to ${EVENT_REFUND_WINDOW_HOURS_MAX}`,
  W7: `${SOLD_EVENT_MOVES}, each ${RESCHEDULE_MIN_LEAD_HOURS} hours ahead`,
  W8: `${RETIME_FREE_LEAVE_MAX_MS / DAY} days, never past the new start`,
  W9: `${WEBINAR_NEW_DATE_DAYS} days, and one strike`,
  W10: `${EVENT_WAITLIST_USER_CAP}`,
  W11: `${HOLD.WEBINAR} hours`,
  K1: `${range(sessionsPerWeekSchema)} a week for ${range(ClassPlanSchema.shape.durationInMonths)} months`,
  K2: `${MAX_CLASS_SESSIONS_PER_DAY}`,
  K5: learnerRefund,
  K6: `${SOLD_EVENT_MOVES}`,
  K8: `${MAKEUP_WINDOW_DAYS} days`,
  K9: `${EXIT_WINDOW_MISSES} in ${EXIT_WINDOW_DAYS} days, or ${exitThresholdFor(1)} in all (${(exitThresholdFor(LONG_CLASS) / LONG_CLASS) * 100}% of a longer class)`,
  K11: `${PAYOUT_CONSTANTS.CLASS_SESSION_HOLD_HOURS / 24} days`,
  K12: `${ADDED_SESSION_LEAD_MS / DAY} days ahead`,
  K13: spoken(GIVE_BACK_MS),
  T1: `${TRIAL_DURATION_MINUTES.join(" or ")} minutes`,
  T4: `${MAX_TRIALS_PER_DAY} in 24 hours`,
  T5: `${spoken(leadMsFor("request", { settled: true }))} if free, ${spoken(leadMsFor("request", { settled: false }))} if paid`,
  T6: `${MAX_TRIAL_RESCHEDULES_PER_SIDE} by each side, ${RESCHEDULE_MIN_LEAD_HOURS} hours ahead`,
  T8: `${PARKED_MAX_DAYS} days`,
  T9: `${TRIAL_CONVERSION_WINDOW_MS / DAY} days`,
  T10: `${MAX_FREE_TRIALS} in ${FREE_TRIAL_WINDOW_MS / DAY} days`,
  E1: `1 for every ${SOLD_SESSIONS_PER_EXTRA} sold, rounded up`,
  E2: `${RESCHEDULE_MIN_LEAD_HOURS} hours`,
  E3: `${EXTRA_SESSION_WINDOW_DAYS} days`,
  O3: `Up to ${MAX_POLICY_TIERS} steps`,
  O19: `After ${OUTCOME_REPORT_WINDOW_HOURS} hours, or once a report is settled`,
};

const page = readFileSync(
  path.join(process.cwd(), "docs/booking/29-rules-at-a-glance.md"),
  "utf8",
);
const onPage = Object.fromEntries(
  page
    .split("\n")
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .filter(([, id]) => /^[A-Z]\d+$/.test(id ?? ""))
    .map(([, id, , number]) => [id, number])
    .filter(([, number]) => /\d/.test(number)),
);

describe("booking rules at a glance", () => {
  it("shows the numbers the code uses", () => {
    expect(onPage).toEqual(NUMBERS);
  });
});
