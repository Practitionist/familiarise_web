// The allocator's share of the request budget: its lock waits, its search and
// its grants are cut from one deadline, so a slow allocation refuses in time.

import {
  lockWaitUntil,
  REQUEST_DEADLINE_MS,
  RequestBudgetSpentError,
  requestDeadline,
  timeLeft,
  WRITE_FLOOR_MS,
  WRITE_RUN_RESERVE_MS,
  type RequestDeadline,
} from "@/lib/api/request-budget";
import { ALLOCATOR_SEARCH_TIME_BUDGET_MS } from "@/lib/booking/allocation/search/constants";
import {
  ALLOCATOR_LOCK_RETRY_CONFIG,
  REQUEST_PATH_RETRY_CONFIG,
  type LockRetryConfig,
} from "@/utils/appointmentlock";

/** Names the allocator's write in an out-of-time refusal. */
export const ALLOCATION_WRITE = "the allocation";

/** What the search leaves the validation, the locks and the write that follow it. */
const AFTER_SEARCH_RESERVE_MS = WRITE_FLOOR_MS + WRITE_RUN_RESERVE_MS;

/**
 * How long every grant the allocator takes lives (expert, consultee, slot
 * batch): the whole request budget plus the two write reserves, so a grant
 * outlives any write it protects and a cut request frees it within 30 s.
 */
export const ALLOCATION_GRANT_TTL_MS =
  REQUEST_DEADLINE_MS + 2 * WRITE_RUN_RESERVE_MS;

/** The deadline an allocation runs under: the caller's, or one that starts here. */
export function allocationDeadline(given?: RequestDeadline): RequestDeadline {
  return given ?? requestDeadline();
}

/** One lock tier's wait (appointment, expert, consultee), ending in time for the write to start. */
export function allocatorLockWait(deadline: RequestDeadline): LockRetryConfig {
  return {
    ...ALLOCATOR_LOCK_RETRY_CONFIG,
    deadlineAt: lockWaitUntil(deadline, ALLOCATION_WRITE),
  };
}

/** The event tier waits out seat checkouts in flight, ending in time for the write to start. */
export function eventTierLockWait(deadline: RequestDeadline): LockRetryConfig {
  return {
    ...REQUEST_PATH_RETRY_CONFIG,
    deadlineAt: lockWaitUntil(deadline, ALLOCATION_WRITE),
  };
}

/** The search's ceiling: its own 10 s, or what the request has left less the reserve for what follows. */
export function searchBudgetMs(deadline: RequestDeadline): number {
  const left = timeLeft(deadline) - AFTER_SEARCH_RESERVE_MS;
  if (left <= 0) throw new RequestBudgetSpentError("the allocation search");
  return Math.min(ALLOCATOR_SEARCH_TIME_BUDGET_MS, left);
}
