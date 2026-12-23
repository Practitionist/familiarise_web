/**
 * Imported for its effect, ahead of the appointment reschedule and cancel
 * routes: request headers, the rate limits, the booking locks (each lock runs
 * its body at once) and the session read are doubles.
 */
import { vi } from "vitest";
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
  rescheduleAppointmentLimiter: {},
}));
vi.mock("../../utils/appointmentlock", async () => {
  const locks = {
    ...(
      await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
        "../fixtures/lock-mocks.vt",
      )
    ).lockDoubles(),
    __esModule: true,
    withAppointmentLock: vi.fn(
      async (_id: string, fn: () => Promise<unknown>) => fn(),
    ),
    renewAppointmentLock: vi.fn(async () => undefined),
    withEventCheckoutLock: vi.fn(
      async (
        _key: unknown,
        fn: (renew: () => Promise<void>) => Promise<unknown>,
      ) => fn(async () => undefined),
    ),
    BookingLockUnavailableError: class extends Error {},
    AppointmentBusyError: class extends Error {},
  };
  return {
    ...locks,
    // The doors read their tiers at once, as the real one gives them.
    requestLockTiers: () => ({
      withEventCheckoutLock: locks.withEventCheckoutLock,
      withAppointmentLock: locks.withAppointmentLock,
    }),
  };
});
vi.mock("../../lib/auth-server", () => ({
  getSession: vi.fn(),
}));
