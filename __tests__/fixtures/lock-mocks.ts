/**
 * Doubles for the booking locks, for a suite that mocks them wholesale. Each
 * one is pinned in its own suite (`redis-calls-bounded`, `host-time-locks`).
 */

/**
 * The request-deadline exports of `utils/appointmentlock`. A suite spreads
 * this first in its own factory, so every double it declares itself wins.
 */
import { vi } from "vitest";
export function lockDoubles() {
  return {
    requestLockBudget: () => ({}),
    renewConsulteeBooking: vi.fn(async () => undefined),
    renewRequestCap: vi.fn(async () => undefined),
    ConsulteeBookingBusyError: class extends Error {},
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

/** `withCronLock` that runs the job at once, under a lease nothing takes over. */
export function runWithLease<T>(
  _job: string,
  _opts: unknown,
  fn: (lease: { signal: AbortSignal }) => T,
): T {
  return fn({ signal: new AbortController().signal });
}
