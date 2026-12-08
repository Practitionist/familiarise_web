/**
 * Imported for its effect, ahead of the lapse core and the withdraw route: the
 * database, the appointment lock, the expiry notice, the caller's session and
 * the rate limit are doubles, and the exports are what a suite asserts on.
 */
export const mockSession: {
  user: {
    id: string;
    role: string;
    consultantProfileId: string | null;
    learnerProfileId: string | null;
  };
} = {
  user: {
    id: "u-consultant",
    role: "CONSULTANT",
    consultantProfileId: "cp-1",
    learnerProfileId: null,
  },
};
export const mockLockCalls: string[] = [];
export const mockLockRenewals: unknown[] = [];
export const mockNotifyExpired = jest.fn().mockResolvedValue(undefined);

// CUID-shaped, so `refuseMalformedEventId` lets the route past the id gate.
export const C_ID = "clzzzzzzz000consultation1";

jest.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    consultation: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    mentorship: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    appointment: { findFirst: jest.fn().mockResolvedValue(null) },
    appointmentOccurrence: {
      findMany: jest.fn().mockResolvedValue([]),
      updateManyAndReturn: jest.fn().mockResolvedValue([]),
    },
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    bookingStatusHistory: { create: jest.fn().mockResolvedValue({}) },
  };
  db.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});
jest.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: async (id: string, fn: (lock?: unknown) => unknown) => {
    mockLockCalls.push(id);
    return fn({ key: `appointment-lock:${id}` });
  },
  // The route hands the renewal in beside the lock, because the withdraw's
  // retry loop outlives the fixed grant.
  renewAppointmentLock: jest.fn(async (lock: unknown) => {
    mockLockRenewals.push(lock);
    return true;
  }),
  AppointmentBusyError: class extends Error {},
  BookingLockUnavailableError: class extends Error {},
}));
jest.mock("../../lib/booking/expiry-notices", () => ({
  notifyConsulteeRequestExpired: (...a: unknown[]) => mockNotifyExpired(...a),
}));
jest.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: mockSession }),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
  forbiddenResponse: (message: string) =>
    new (jest.requireActual("next/server").NextResponse)(
      JSON.stringify({ error: message }),
      { status: 403 },
    ),
}));
jest.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));

/** An approved consultation request of expert `cp-1`, on appointment `a-1`. */
export function consultationRow(status: string) {
  return {
    id: C_ID,
    status,
    consultationPlan: { consultantProfileId: "cp-1" },
    requestedBy: { user: { id: "u-buyer", name: "Buyer" } },
    appointment: {
      id: "a-1",
      organizationId: null,
      occurrences: [{ startsAt: new Date("2026-09-24T09:00:00Z") }],
    },
  };
}

/** Puts the world back after `jest.clearAllMocks()`: no lock taken, the expert signed in, appointment `a-1` found. */
export function resetWithdrawWorld(findAppointment: jest.Mock) {
  mockLockCalls.length = 0;
  mockLockRenewals.length = 0;
  mockSession.user = {
    id: "u-consultant",
    role: "CONSULTANT",
    consultantProfileId: "cp-1",
    learnerProfileId: null,
  };
  findAppointment.mockResolvedValue({ id: "a-1" });
}
