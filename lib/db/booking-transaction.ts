import prisma, { type Tx } from "@/lib/prisma";
import {
  assertTimeToWrite,
  writeTxOptions,
  type RequestDeadline,
} from "@/lib/api/request-budget";
import { withSerializableRetry } from "@/lib/db/serializable-retry";

const BOOKING_TX_DEADLOCK_RETRIES = 1;

/**
 * A Read Committed booking transaction (allocation, reschedule, cancel) that
 * is replayed once when Postgres picks it as a deadlock victim (40P01), so a
 * transient lock cycle answers like a normal attempt instead of a 500. The
 * callback must keep its state inside the transaction; it may run twice.
 *
 * `beforeAttempt` runs ahead of every attempt, outside the transaction: a
 * caller renews its locks there, so a replay never writes under a lapsed grant.
 *
 * Each attempt's limits are cut from what is left of the request once the
 * renewals are done; an attempt that cannot finish in time throws
 * RequestBudgetSpentError and writes nothing.
 */
export function bookingTransaction<T>(
  fn: (tx: Tx) => Promise<T>,
  options: {
    budget: { deadline: RequestDeadline; stage: string };
    beforeAttempt?: () => Promise<void>;
  },
): Promise<T> {
  const { beforeAttempt, budget } = options;
  const { deadline, stage } = budget;
  let attempt = 0;
  return withSerializableRetry(async () => {
    await beforeAttempt?.();
    return prisma.$transaction(
      async (tx) => {
        assertTimeToWrite(deadline, stage);
        return fn(tx);
      },
      writeTxOptions(deadline, stage, attempt++),
    );
  }, BOOKING_TX_DEADLOCK_RETRIES);
}
