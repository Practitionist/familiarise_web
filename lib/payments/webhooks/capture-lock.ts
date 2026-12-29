import type { Tx } from "@/lib/prisma";
import { isLockTimeout } from "@/lib/db/pg-errors";

// Below pg's client query_timeout (PG_QUERY_TIMEOUT_MS in lib/prisma.ts), so a waiting door fails cleanly.
export const CAPTURE_LOCK_TIMEOUT_MS = 4_000;

/**
 * Another transaction holds this order's capture lock past {@link CAPTURE_LOCK_TIMEOUT_MS}, or is writing
 * the time the order pays for; the transaction wrote nothing.
 */
export class CaptureLockBusyError extends Error {
  constructor(
    readonly orderId: string,
    options?: { cause?: unknown },
  ) {
    super(`Order ${orderId} is held by another transaction`, options);
    this.name = "CaptureLockBusyError";
  }
}

/**
 * Takes the order's capture lock so doors confirming one order take turns. Only this wait is bounded:
 * the transaction's lock_timeout is put back once the lock is held.
 */
export async function takeCaptureLock(tx: Tx, orderId: string): Promise<void> {
  const [{ prior }] = await tx.$queryRaw<
    { prior: string }[]
  >`SELECT current_setting('lock_timeout') AS prior`;
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(CAPTURE_LOCK_TIMEOUT_MS)}, true)`;
  try {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`payment-capture:${orderId}`}, 42))`;
  } catch (error) {
    if (isLockTimeout(error)) {
      throw new CaptureLockBusyError(orderId, { cause: error });
    }
    throw error;
  }
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${prior}, true)`;
}
