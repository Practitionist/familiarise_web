// One deadline per checkout request, shared by every stage from route entry:
// the checks end by 12 s, the gateway order waits at most 6 s, the commit gets the rest.
// The confirm routes wait at most 18 s on the gateway and the pipeline, each gateway read at most 8 s.

import {
  endingEarlier,
  REQUEST_DEADLINE_MS,
  requestDeadline,
  timeLeft,
  WRITE_CONNECTION_WAIT_MAX_MS,
  WRITE_FLOOR_MS,
  WRITE_RETRY_FLOOR_MS,
  WRITE_RUN_RESERVE_MS,
  writeLimits,
  type RequestDeadline,
} from "@/lib/api/request-budget";
import {
  GATEWAY_ORDER_MAX_MS,
  SEAT_CHECKOUT_HOLD_MS,
} from "@/lib/payments/constants";
import { isPreMintIntent } from "@/lib/payments/pre-mint-intent";
import type { LockRetryConfig } from "@/utils/appointmentlock";

/** The whole request: the budget every request-path write shares. */
export const CHECKOUT_REQUEST_DEADLINE_MS = REQUEST_DEADLINE_MS;

/** Everything before the gateway order (pricing, the locks, the in-lock checks) ends this long after entry. */
export const CHECKOUT_CHECKS_DEADLINE_MS = 12_000;

/** The gateway order's longest wait, its stale-customer second attempt included. */
export const CHECKOUT_GATEWAY_ORDER_MAX_MS = GATEWAY_ORDER_MAX_MS;

/** What a gateway order must leave for the write that follows it: the booking commit, or a seat's fill. */
export const CHECKOUT_COMMIT_FLOOR_MS = WRITE_RUN_RESERVE_MS;

/** A serialization retry of the booking commit starts only with this much left. */
export const CHECKOUT_COMMIT_RETRY_FLOOR_MS = WRITE_RETRY_FLOOR_MS;

/** One pre-commit transaction's own limits (pricing, the in-lock checks, the superseded-hold release). */
export const CHECKOUT_PRE_COMMIT_TX_OPTIONS = {
  maxWait: WRITE_CONNECTION_WAIT_MAX_MS,
  timeout: 8_000,
} as const;

// A stage left less than this (~15 statements at ~130 ms each) is refused rather than started.
export const CHECKOUT_STAGE_FLOOR_MS = WRITE_FLOOR_MS;

/**
 * True once the whole request is out of time. `checksUntil` ends the checks
 * and `until` the request (ms epoch); the stages' limits are cut from them.
 */
export type CheckoutDeadline = RequestDeadline & { checksUntil: number };

export function checkoutDeadline(
  startedAt: number = Date.now(),
): CheckoutDeadline {
  return Object.assign(requestDeadline(startedAt), {
    checksUntil: startedAt + CHECKOUT_CHECKS_DEADLINE_MS,
  });
}

/** The checkout ran out of time before `stage` started; nothing was charged and the same key may retry. */
export class CheckoutDeadlineError extends Error {
  constructor(readonly stage: string) {
    super(`Checkout ran out of time before ${stage}`);
    this.name = "CheckoutDeadlineError";
  }
}

/** True once the checks' share of the request has passed. */
export function checksSpent(deadline: CheckoutDeadline): boolean {
  return deadline() || Date.now() >= deadline.checksUntil;
}

// The connection wait keeps its 2 s cap while half the time left covers it, and is never zero.
function connectionWait(left: number): number {
  return Math.max(
    1,
    Math.min(CHECKOUT_PRE_COMMIT_TX_OPTIONS.maxWait, Math.floor(left / 2)),
  );
}

/**
 * A pre-commit transaction's limits, ending by the checks' deadline: the
 * connection wait keeps its own cap while half the time left covers it; the run gets the rest.
 */
export function stageTxOptions(
  deadline: CheckoutDeadline,
  stage: string,
): { maxWait: number; timeout: number } {
  const left = deadline.checksUntil - Date.now();
  if (left < CHECKOUT_STAGE_FLOOR_MS) throw new CheckoutDeadlineError(stage);
  const maxWait = connectionWait(left);
  return {
    maxWait,
    timeout: Math.min(CHECKOUT_PRE_COMMIT_TX_OPTIONS.timeout, left - maxWait),
  };
}

/** The lock tiers' shared budget, ending no later than the checks' deadline. */
export function stageLockBudget(
  deadline: CheckoutDeadline,
  budget: LockRetryConfig,
): LockRetryConfig {
  if (deadline.checksUntil - Date.now() < CHECKOUT_STAGE_FLOOR_MS) {
    throw new CheckoutDeadlineError("the checkout lock");
  }
  return {
    ...budget,
    deadlineAt: Math.min(
      budget.deadlineAt ?? deadline.checksUntil,
      deadline.checksUntil,
    ),
  };
}

/**
 * A fail-soft call bounded so the lock stage after it keeps its 2 s floor:
 * past that the caller gets `fallback` and the call's late answer is ignored.
 */
export async function withinChecks<T>(
  deadline: CheckoutDeadline,
  call: () => Promise<T>,
  fallback: T,
): Promise<T> {
  const left = deadline.checksUntil - CHECKOUT_STAGE_FLOOR_MS - Date.now();
  if (left <= 0 || deadline()) return fallback;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), left);
  });
  try {
    return await Promise.race([call().catch(() => fallback), cut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Refuses the first irreversible act (the gateway order, or a commit with no order) once the checks are out of time. */
export function assertChecksInTime(deadline: CheckoutDeadline): void {
  if (checksSpent(deadline)) {
    throw new CheckoutDeadlineError("the gateway order or the booking commit");
  }
}

/** The gateway order's wait: at most 6 s, and never into the commit's 4 s reserve. */
export function gatewayOrderTimeout(deadline: CheckoutDeadline): number {
  const wait = Math.min(
    CHECKOUT_GATEWAY_ORDER_MAX_MS,
    timeLeft(deadline) - CHECKOUT_COMMIT_FLOOR_MS,
  );
  if (wait < CHECKOUT_STAGE_FLOOR_MS) {
    throw new CheckoutDeadlineError("the gateway order");
  }
  return wait;
}

/**
 * A write's limits after the checks, ending by the request deadline; refused
 * with under `floor` left. The run keeps up to the 4 s a gateway order leaves
 * it, since its timeout starts only once it has a connection; the connection
 * wait gets the rest, between 500 ms and 2 s.
 */
export function requestTxOptions(
  deadline: CheckoutDeadline,
  stage: string,
  floor: number = CHECKOUT_STAGE_FLOOR_MS,
): { maxWait: number; timeout: number } {
  const left = timeLeft(deadline);
  if (left < floor) throw new CheckoutDeadlineError(stage);
  return writeLimits(left);
}

/** The booking commit's limits for its `attempt`th try (0 first): it gets what is left; a retry needs 3 s of it. */
export function commitTxOptions(
  deadline: CheckoutDeadline,
  attempt: number,
): { maxWait: number; timeout: number } {
  return attempt === 0
    ? requestTxOptions(deadline, "the booking commit")
    : requestTxOptions(
        deadline,
        "a booking commit retry",
        CHECKOUT_COMMIT_RETRY_FLOOR_MS,
      );
}

/**
 * A seat commits before its order is minted, so its commit ends early enough
 * to leave the mint its 2 s wait and the fill its 4 s: 16 s after entry.
 */
export function seatCommitDeadline(
  deadline: CheckoutDeadline,
): CheckoutDeadline {
  return Object.assign(
    endingEarlier(deadline, CHECKOUT_STAGE_FLOOR_MS + CHECKOUT_COMMIT_FLOOR_MS),
    { checksUntil: deadline.checksUntil },
  );
}

/**
 * True when a committed seat still waits for its gateway order after its own checkout ran out of
 * time, so no order will be filled in. Read from the hold, which starts inside that request: a
 * re-bought seat keeps the row, and the `createdAt`, of its earlier attempt.
 */
export function seatOrderAbandoned(
  seat: { paymentIntent: string; expiresAt: Date | null },
  now: number = Date.now(),
): boolean {
  if (!isPreMintIntent(seat.paymentIntent) || !seat.expiresAt) return false;
  const heldAt = seat.expiresAt.getTime() - SEAT_CHECKOUT_HOLD_MS;
  return now >= heldAt + CHECKOUT_REQUEST_DEADLINE_MS;
}

/** Inside the commit, before its first statement: a connection that arrived past the deadline writes nothing. */
export function assertTimeForCommit(deadline: CheckoutDeadline): void {
  if (deadline()) throw new CheckoutDeadlineError("the booking commit");
}

/** How long a confirm request (verify-signature, verify ?sync=true) waits on the gateway and the pipeline. */
export const CONFIRM_REQUEST_DEADLINE_MS = 18_000;

/** One gateway read's longest wait on a confirm route. */
export const CONFIRM_GATEWAY_CALL_MAX_MS = 8_000;

// A gateway read left less than this is not started.
const CONFIRM_GATEWAY_FLOOR_MS = 1_000;

/** When a confirm request must answer (ms epoch). */
export type ConfirmDeadline = { until: number };

export function confirmDeadline(
  startedAt: number = Date.now(),
): ConfirmDeadline {
  return { until: startedAt + CONFIRM_REQUEST_DEADLINE_MS };
}

/** A confirm route's gateway read wait: at most 8 s of what is left; null when under 1 s is left. */
export function confirmGatewayTimeout(
  deadline: ConfirmDeadline,
): number | null {
  const left = deadline.until - Date.now();
  if (left < CONFIRM_GATEWAY_FLOOR_MS) return null;
  return Math.min(CONFIRM_GATEWAY_CALL_MAX_MS, left);
}

/**
 * Waits for `work` until the confirm deadline: true once it resolved, its
 * error if it failed in time, false if it is still running then.
 */
export async function settledBy(
  work: Promise<unknown>,
  deadline: ConfirmDeadline,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<false>((resolve) => {
    timer = setTimeout(
      () => resolve(false),
      Math.max(0, deadline.until - Date.now()),
    );
  });
  try {
    return await Promise.race([work.then(() => true as const), cut]);
  } finally {
    clearTimeout(timer);
  }
}
