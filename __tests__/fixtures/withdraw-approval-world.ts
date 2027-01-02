/**
 * Imported for its effect, ahead of the lapse core and the withdraw route: the
 * database, the appointment lock, the expiry notice, the caller's session and
 * the rate limit are doubles, and the exports are what a suite asserts on.
 */
import { vi, type Mock } from "vitest";
import { NextResponse } from "next/server";
const mockSession: {
  user: {
    id: string;
    role: string;
    expertProfileId: string | null;
    learnerProfileId: string | null;
  };
} = vi.hoisted(() => ({
  user: {
    id: "u-expert",
    role: "EXPERT",
    expertProfileId: "cp-1",
    learnerProfileId: null,
  },
}));
export { mockSession };
const mockLockCalls: string[] = vi.hoisted(() => []);
export { mockLockCalls };
const mockLockRenewals: unknown[] = vi.hoisted(() => []);
export { mockLockRenewals };
const mockNotifyExpired = vi.hoisted(() =>
  vi.fn().mockResolvedValue(undefined),
);
export { mockNotifyExpired };

// CUID-shaped, so `refuseMalformedEventId` lets the route past the id gate.
export const C_ID = "0193b2c4-fe9e-747c-8bf2-c90a177ef274";

vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    consultation: {
      // Everyone here is tied to the request; a stranger is in stranger-requests.db.test.ts.
      findFirst: async () => ({ id: "tied" }),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    mentorship: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    appointment: { findFirst: vi.fn().mockResolvedValue(null) },
    appointmentOccurrence: {
      findMany: vi.fn().mockResolvedValue([]),
      updateManyAndReturn: vi.fn().mockResolvedValue([]),
    },
    payment: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
    // No active expert membership unless a case grants one.
    orgMembership: { count: vi.fn().mockResolvedValue(0) },
  };
  db.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(db));
  return { __esModule: true, default: db };
});
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: async (id: string, fn: (lock?: unknown) => unknown) => {
    mockLockCalls.push(id);
    return fn({ key: `appointment-lock:${id}` });
  },
  // The route hands the renewal in beside the lock, because the withdraw's
  // retry loop outlives the fixed grant.
  renewAppointmentLock: vi.fn(async (lock: unknown) => {
    mockLockRenewals.push(lock);
    return true;
  }),
  AppointmentBusyError: class extends Error {},
  BookingLockUnavailableError: class extends Error {},
}));
vi.mock("../../lib/booking/expiry-notices", () => ({
  notifyLearnerRequestExpired: (...a: unknown[]) => mockNotifyExpired(...a),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: mockSession }),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
  forbiddenResponse: (message: string) =>
    new NextResponse(JSON.stringify({ error: message }), { status: 403 }),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));

/**
 * An approved consultation request of expert `cp-1`, on appointment `a-1`;
 * `planOrganizationId` puts its plan under an organisation.
 */
export function consultationRow(
  status: string,
  planOrganizationId: string | null = null,
) {
  return {
    id: C_ID,
    status,
    consultationPlan: {
      expertProfileId: "cp-1",
      organizationId: planOrganizationId,
    },
    requestedBy: { user: { id: "u-buyer", name: "Buyer" } },
    appointment: {
      id: "a-1",
      organizationId: null,
      occurrences: [{ startsAt: new Date("2026-09-24T09:00:00Z") }],
    },
  };
}

/** Puts the world back after `vi.clearAllMocks()`: no lock taken, the expert signed in, appointment `a-1` found. */
export function resetWithdrawWorld(findAppointment: Mock) {
  mockLockCalls.length = 0;
  mockLockRenewals.length = 0;
  mockSession.user = {
    id: "u-expert",
    role: "EXPERT",
    expertProfileId: "cp-1",
    learnerProfileId: null,
  };
  findAppointment.mockResolvedValue({ id: "a-1" });
}
