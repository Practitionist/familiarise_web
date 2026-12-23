/**
 * Imported for its effect, ahead of `allocate`: the Prisma client, the booking
 * locks and the schedule validator are doubles (appointmentlock pulls
 * @upstash/redis, which is ESM, in). The exports are the validator's two
 * entry points a suite scripts, and the Sentry double.
 */
import { vi, type Mock } from "vitest";
const mockValidateFn = vi.hoisted(() => vi.fn());
export { mockValidateFn };
const mockRevalidateConflictsFn = vi.hoisted(() => vi.fn());
export { mockRevalidateConflictsFn };

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    // The allocator counts what the event already holds to record how it was scheduled.
    appointmentOccurrence: {
      count: vi.fn().mockResolvedValue(0),
      findFirst: vi.fn(),
      updateManyAndReturn: vi.fn(),
    },
    // The allocator's slot batch reads co-host seats and an expert consultee's own profile.
    expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
    collaborator: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: vi.fn(),
    consultation: { findUnique: vi.fn() },
    mentorship: { findUnique: vi.fn() },
    webinar: { findUnique: vi.fn() },
    class: { findUnique: vi.fn() },
    appointment: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    rescheduleRequest: { findFirst: vi.fn() },
  },
  ALLOCATION_TX_MAX_WAIT_MS: 8000,
  ALLOCATION_TX_TIMEOUT_MS: 30000,
}));

vi.mock("../../utils/appointmentlock", async () => ({
  ...(
    await vi.importActual<typeof import("../fixtures/lock-mocks.vt")>(
      "../fixtures/lock-mocks.vt",
    )
  ).lockDoubles(),
  ALLOCATOR_LOCK_RETRY_CONFIG: undefined,
  REQUEST_PATH_RETRY_CONFIG: undefined,
  byCodeUnit: undefined,
  slotBatchKeys: undefined,
  // allocate() takes a webinar's or class's checkout key, then an existing booking's appointment lock.
  withEventCheckoutLock: (
    _key: unknown,
    fn: (renew: () => unknown) => unknown,
  ) => fn(async () => undefined),
  withAppointmentLock: (_id: string, fn: (lock: unknown) => unknown) =>
    fn({ key: "appointment-lock" }),
  renewAppointmentLock: async () => true,
  lockAutoAllocate: vi
    .fn()
    .mockResolvedValue({ key: "mock-key", value: "mock-value" }),
  unlockAutoAllocate: vi.fn().mockResolvedValue(undefined),
  lockManualAllocate: vi
    .fn()
    .mockResolvedValue({ key: "mock-manual-key", value: "mock-value" }),
  unlockManualAllocate: vi.fn().mockResolvedValue(undefined),
  lockConsulteeBooking: vi
    .fn()
    .mockResolvedValue({ key: "mock-consultee-key", value: "mock-value" }),
  unlockConsulteeBooking: vi.fn().mockResolvedValue(undefined),
  tryLockSlotBatch: vi.fn().mockResolvedValue({ ok: true, grant: [] }),
  extendSlotInterval: vi.fn().mockResolvedValue(true),
  unlockSlotInterval: vi.fn().mockResolvedValue(undefined),
}));

vi.mock(
  "../../utils/scheduling-engine/ScheduleValidationService",
  async () => ({
    ...(await vi.importActual<
      typeof import("../../utils/scheduling-engine/ScheduleValidationService")
    >("../../utils/scheduling-engine/ScheduleValidationService")),
    ScheduleValidationService: vi.fn().mockImplementation(function () {
      return {
        validate: mockValidateFn,
        revalidateConflicts: mockRevalidateConflictsFn,
      };
    }),
  }),
);

/** `@sentry/nextjs` with every call a spy; `addBreadcrumb` is the one a suite asserts on, read when called so the suite may declare it after its imports. */
export function allocatorSentryModule(
  addBreadcrumb: () => Mock = () => vi.fn(),
) {
  return {
    __esModule: true,
    addBreadcrumb: (...args: unknown[]) => addBreadcrumb()(...args),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    withScope: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}
