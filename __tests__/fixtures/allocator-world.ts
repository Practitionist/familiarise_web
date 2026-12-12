/**
 * Imported for its effect, ahead of `allocate`: the Prisma client, the booking
 * locks and the schedule validator are doubles (appointmentlock pulls
 * @upstash/redis, which is ESM, in). The exports are the validator's two
 * entry points a suite scripts, and the Sentry double.
 */
export const mockValidateFn = jest.fn();
export const mockRevalidateConflictsFn = jest.fn();

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // The allocator counts what the event already holds to record how it was scheduled.
    appointmentOccurrence: {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
      updateManyAndReturn: jest.fn(),
    },
    // The allocator's slot batch reads co-host seats and an expert consultee's own profile.
    expertProfile: { findUnique: jest.fn().mockResolvedValue(null) },
    collaborator: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(),
    consultation: { findUnique: jest.fn() },
    mentorship: { findUnique: jest.fn() },
    webinar: { findUnique: jest.fn() },
    class: { findUnique: jest.fn() },
    appointment: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    rescheduleRequest: { findFirst: jest.fn() },
  },
  ALLOCATION_TX_MAX_WAIT_MS: 8000,
  ALLOCATION_TX_TIMEOUT_MS: 30000,
}));

jest.mock("../../utils/appointmentlock", () => ({
  ...jest.requireActual("../fixtures/lock-mocks").lockDoubles(),
  // allocate() takes a webinar's or class's checkout key, then an existing booking's appointment lock.
  withEventCheckoutLock: (
    _key: unknown,
    fn: (renew: () => unknown) => unknown,
  ) => fn(async () => undefined),
  withAppointmentLock: (_id: string, fn: (lock: unknown) => unknown) =>
    fn({ key: "appointment-lock" }),
  renewAppointmentLock: async () => true,
  lockAutoAllocate: jest
    .fn()
    .mockResolvedValue({ key: "mock-key", value: "mock-value" }),
  unlockAutoAllocate: jest.fn().mockResolvedValue(undefined),
  lockManualAllocate: jest
    .fn()
    .mockResolvedValue({ key: "mock-manual-key", value: "mock-value" }),
  unlockManualAllocate: jest.fn().mockResolvedValue(undefined),
  lockConsulteeBooking: jest
    .fn()
    .mockResolvedValue({ key: "mock-consultee-key", value: "mock-value" }),
  unlockConsulteeBooking: jest.fn().mockResolvedValue(undefined),
  tryLockSlotBatch: jest.fn().mockResolvedValue({ ok: true, grant: [] }),
  extendSlotInterval: jest.fn().mockResolvedValue(true),
  unlockSlotInterval: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../utils/scheduling-engine/ScheduleValidationService", () => ({
  ...jest.requireActual(
    "../../utils/scheduling-engine/ScheduleValidationService",
  ),
  ScheduleValidationService: jest.fn().mockImplementation(() => ({
    validate: mockValidateFn,
    revalidateConflicts: mockRevalidateConflictsFn,
  })),
}));

/** `@sentry/nextjs` with every call a spy; `addBreadcrumb` is the one a suite asserts on, read when called so the suite may declare it after its imports. */
export function allocatorSentryModule(
  addBreadcrumb: () => jest.Mock = () => jest.fn(),
) {
  return {
    __esModule: true,
    addBreadcrumb: (...args: unknown[]) => addBreadcrumb()(...args),
    captureException: jest.fn(),
    captureMessage: jest.fn(),
    withScope: jest.fn(),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  };
}
