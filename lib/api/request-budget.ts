// One budget per request, from the instant it started: every lock wait and
// every write is cut from what is left, so a slow door refuses before the host cuts it.

import type { RunDeadline } from "@/lib/cron/run-deadline";
import {
  isTransactionExpired,
  isTransactionStartTimeout,
} from "@/lib/db/pg-errors";

/** The whole request, under the ~26 s edge 504 measured on this host. */
export const REQUEST_DEADLINE_MS = 22_000;

/** A write left less than this (~15 statements at ~130 ms each) is refused rather than started. */
export const WRITE_FLOOR_MS = 2_000;

/** A replayed or retried write starts only with this much left. */
export const WRITE_RETRY_FLOOR_MS = 3_000;

/** What a write's connection wait leaves its run. */
export const WRITE_RUN_RESERVE_MS = 4_000;

/** A write's longest connection wait. */
export const WRITE_CONNECTION_WAIT_MAX_MS = 2_000;

// A write's connection wait never drops below this: enough for a pool that answers at once.
const WRITE_CONNECTION_WAIT_MIN_MS = 500;

/** True once the request is out of time; `until` is when (ms epoch). */
export type RequestDeadline = RunDeadline & { until: number };

export function requestDeadline(
  startedAt: number = Date.now(),
): RequestDeadline {
  const until = startedAt + REQUEST_DEADLINE_MS;
  return Object.assign(() => Date.now() >= until, { until });
}

/** `deadline` brought forward by `reserveMs`, kept for the work that follows it. */
export function endingEarlier(
  deadline: RequestDeadline,
  reserveMs: number,
): RequestDeadline {
  const until = deadline.until - reserveMs;
  return Object.assign(() => Date.now() >= until, { until });
}

/** What is left before the deadline; nothing once it has passed. */
export function timeLeft(deadline: RequestDeadline): number {
  return deadline() ? 0 : deadline.until - Date.now();
}

/**
 * A write's limits inside `left` ms. The run keeps up to 4 s, since its timeout
 * starts only once it has a connection; the connection wait gets the rest,
 * between 500 ms and 2 s.
 */
export function writeLimits(left: number): {
  maxWait: number;
  timeout: number;
} {
  const maxWait = Math.min(
    WRITE_CONNECTION_WAIT_MAX_MS,
    Math.max(WRITE_CONNECTION_WAIT_MIN_MS, left - WRITE_RUN_RESERVE_MS),
  );
  return { maxWait, timeout: left - maxWait };
}

/** The request ran out of time before `stage` started: nothing `stage` writes was committed. */
export class RequestBudgetSpentError extends Error {
  constructor(readonly stage: string) {
    super(`The request ran out of time before ${stage}`);
    this.name = "RequestBudgetSpentError";
  }
}

/**
 * True when a write certainly did not commit for want of time: the budget
 * refused it, or Prisma never started it or rolled it back past its limits.
 */
export function ranOutOfTime(error: unknown): boolean {
  return (
    error instanceof RequestBudgetSpentError ||
    isTransactionExpired(error) ||
    isTransactionStartTimeout(error)
  );
}

/** A write's limits for its `attempt`th try (0 first), ending by the deadline; a replay needs 3 s of it. */
export function writeTxOptions(
  deadline: RequestDeadline,
  stage: string,
  attempt = 0,
): { maxWait: number; timeout: number } {
  const left = timeLeft(deadline);
  const floor = attempt === 0 ? WRITE_FLOOR_MS : WRITE_RETRY_FLOOR_MS;
  if (left < floor) throw new RequestBudgetSpentError(stage);
  return writeLimits(left);
}

/** Inside a write, before its first statement: a connection that arrived past the deadline writes nothing. */
export function assertTimeToWrite(
  deadline: RequestDeadline,
  stage: string,
): void {
  if (deadline()) throw new RequestBudgetSpentError(stage);
}

/** When a lock wait ahead of a write must end (ms epoch), leaving the write its floor. */
export function lockWaitUntil(
  deadline: RequestDeadline,
  stage: string,
): number {
  if (timeLeft(deadline) < WRITE_FLOOR_MS) {
    throw new RequestBudgetSpentError(stage);
  }
  return deadline.until - WRITE_FLOOR_MS;
}
