/**
 * Imported for its effect, ahead of the appointment reschedule and cancel
 * routes: request headers, the rate limits, the booking locks (each lock runs
 * its body at once) and the session read are doubles.
 */
jest.mock("next/headers", () => ({ headers: async () => new Headers() }));
jest.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: jest.fn(async () => null),
  eventMutationLimiter: {},
  rescheduleAppointmentLimiter: {},
}));
jest.mock("../../utils/appointmentlock", () => ({
  ...jest.requireActual("../fixtures/lock-mocks").lockDoubles(),
  __esModule: true,
  withAppointmentLock: jest.fn(
    async (_id: string, fn: () => Promise<unknown>) => fn(),
  ),
  renewAppointmentLock: jest.fn(async () => undefined),
  withEventCheckoutLock: jest.fn(
    async (
      _key: unknown,
      fn: (renew: () => Promise<void>) => Promise<unknown>,
    ) => fn(async () => undefined),
  ),
  BookingLockUnavailableError: class extends Error {},
  AppointmentBusyError: class extends Error {},
}));
jest.mock("../../lib/auth-server", () => ({
  getSession: jest.fn(),
}));
