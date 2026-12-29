/**
 * Doubles for the booking locks, for a suite that mocks them wholesale. Each
 * one is pinned in its own suite (`redis-calls-bounded`, `host-time-locks`).
 */

/**
 * The request-deadline exports of `utils/appointmentlock`. A suite spreads
 * this first in its own factory, so every double it declares itself wins.
 */
import { vi } from "vitest";
import type { CronLease } from "../../lib/cron/with-cron-lock";
export function lockDoubles() {
  return {
    requestLockBudget: () => ({}),
    renewLearnerBooking: vi.fn(async () => undefined),
    renewRequestCap: vi.fn(async () => undefined),
    LearnerBookingBusyError: class extends Error {},
    // A door takes its tiers through this; it hands back the suite's own doubles.
    requestLockTiers: async () => {
      const locks = await import("../../utils/appointmentlock");
      return {
        withEventCheckoutLock: locks.withEventCheckoutLock,
        withAppointmentLock: locks.withAppointmentLock,
      };
    },
  };
}

/** `lib/booking/allocation/host-time-locks` with every atom free. */
export function hostTimeLocksModule() {
  return { lockHostTimeInTx: vi.fn(async () => undefined) };
}

/** A lease nothing takes over, whose saved checkpoint goes nowhere. */
export const freeLease = (): CronLease => ({
  signal: new AbortController().signal,
  saveCheckpoint: async () => undefined,
});

/** `withCronLock` that runs the job at once, under {@link freeLease}. */
export function runWithLease<T>(
  _job: string,
  _opts: unknown,
  fn: (lease: CronLease) => T,
): T {
  return fn(freeLease());
}
