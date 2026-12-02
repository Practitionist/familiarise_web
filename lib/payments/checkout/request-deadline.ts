// One deadline per checkout request: each stage before the booking commit gets
// the time left to it, so the commit never starts without its reserve.

import type { RunDeadline } from "@/lib/cron/run-deadline";
import type { LockRetryConfig } from "@/utils/appointmentlock";

// The ~26 s edge 504 measured on this host, less ~10 s for the gateway order, the booking commit and the response.
export const CHECKOUT_PRE_COMMIT_DEADLINE_MS = 16_000;

/** One pre-commit transaction's own limits (pricing, the in-lock checks, the superseded-hold release). */
export const CHECKOUT_PRE_COMMIT_TX_OPTIONS = {
  maxWait: 2_000,
  timeout: 8_000,
} as const;

// A stage left less than this (~15 statements at ~130 ms each) is refused rather than started.
export const CHECKOUT_STAGE_FLOOR_MS = 2_000;

/** The request's pre-commit deadline: true once it has passed; `until` is when (ms epoch). */
export type CheckoutDeadline = RunDeadline & { until: number };

export function checkoutDeadline(
  startedAt: number = Date.now(),
): CheckoutDeadline {
  const until = startedAt + CHECKOUT_PRE_COMMIT_DEADLINE_MS;
  return Object.assign(() => Date.now() >= until, { until });
}

/** The checkout ran out of time before `stage` started; nothing was charged and the same key may retry. */
export class CheckoutDeadlineError extends Error {
  constructor(readonly stage: string) {
    super(`Checkout ran out of time before ${stage}`);
    this.name = "CheckoutDeadlineError";
  }
}

function timeLeftFor(deadline: CheckoutDeadline, stage: string): number {
  const left = deadline.until - Date.now();
  if (left < CHECKOUT_STAGE_FLOOR_MS) throw new CheckoutDeadlineError(stage);
  return left;
}

// The connection wait keeps its 2 s cap while half the time left covers it, and is never zero.
function connectionWait(left: number): number {
  return Math.max(
    1,
    Math.min(CHECKOUT_PRE_COMMIT_TX_OPTIONS.maxWait, Math.floor(left / 2)),
  );
}

/**
 * A pre-commit transaction's limits, ending by the deadline: the connection
 * wait keeps its own cap while half the time left covers it; the run gets the rest.
 */
export function stageTxOptions(
  deadline: CheckoutDeadline,
  stage: string,
): { maxWait: number; timeout: number } {
  const left = timeLeftFor(deadline, stage);
  const maxWait = connectionWait(left);
  return {
    maxWait,
    timeout: Math.min(CHECKOUT_PRE_COMMIT_TX_OPTIONS.timeout, left - maxWait),
  };
}

/** The lock tiers' shared budget, ending no later than the deadline. */
export function stageLockBudget(
  deadline: CheckoutDeadline,
  budget: LockRetryConfig,
): LockRetryConfig {
  timeLeftFor(deadline, "the checkout lock");
  return {
    ...budget,
    deadlineAt: Math.min(budget.deadlineAt ?? deadline.until, deadline.until),
  };
}

/** Refuses the gateway order and the booking commit once the deadline has passed. */
export function assertTimeForCommit(deadline: CheckoutDeadline): void {
  if (deadline()) throw new CheckoutDeadlineError("the booking commit");
}

/** The booking commit's connection wait on a rail with no gateway order: the stages' rule, ending by the deadline. */
export function commitConnectionWait(deadline: CheckoutDeadline): number {
  return connectionWait(deadline.until - Date.now());
}
