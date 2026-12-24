/** A tagged-template `$executeRaw` call as its SQL (placeholders as `?`) and bound values. */
import { expect, type Mock } from "vitest";
export function rawCall(call: unknown[]): { sql: string; values: unknown[] } {
  const [strings, ...values] = call as [readonly string[], ...unknown[]];
  return { sql: strings.join("?"), values };
}

/** A transaction client's `$queryRaw` answering the capture lock's read of the prior `lock_timeout`. */
export const priorLockTimeout = async (..._a: unknown[]) => [{ prior: "0" }];

/**
 * The capture transaction's first three writes: a 4 s lock timeout, the order's advisory lock, then the
 * prior lock timeout (`priorLockTimeout`'s "0") put back.
 */
export function expectCaptureLockFirst(
  executeRaw: Mock,
  orderId: string,
): void {
  expect(executeRaw.mock.calls.length).toBeGreaterThanOrEqual(3);
  const [timeout, lock, restore] = executeRaw.mock.calls
    .slice(0, 3)
    .map(rawCall);
  expect(timeout.sql).toContain("set_config('lock_timeout', ?, true)");
  expect(timeout.values).toEqual(["4000"]);
  expect(lock.sql).toContain("pg_advisory_xact_lock(hashtextextended(?, 42))");
  expect(lock.values).toEqual([`payment-capture:${orderId}`]);
  expect(restore.sql).toContain("set_config('lock_timeout', ?, true)");
  expect(restore.values).toEqual(["0"]);
}
