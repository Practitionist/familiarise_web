/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../booking-algorithm/setup";

const mockFindFirst = vi.hoisted(() => vi.fn());
const mockConfirmTrial = vi.hoisted(() => vi.fn());
const mockAcceptProposal = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    rescheduleRequest: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "learner-user", role: "LEARNER" } },
  }),
}));
vi.mock("@/lib/booking/reschedule-side", () => ({
  actsForRescheduleSide: vi.fn(async () => true),
  isSuspendedLearnerOf: vi.fn(async () => false),
  RESCHEDULE_SIDE_APPOINTMENT_SELECT: {},
}));
vi.mock("@/lib/booking/reschedule-respond", () => ({
  declineProposal: vi.fn(),
  acceptProposal: (...a: unknown[]) => mockAcceptProposal(...a),
}));
vi.mock("@/lib/booking/trial-reschedule", () => ({
  confirmTrialProposal: (...a: unknown[]) => mockConfirmTrial(...a),
}));
vi.mock("@/utils/appointmentlock", () => ({
  AppointmentBusyError: class extends Error {},
  BookingLockUnavailableError: class extends Error {},
  withAppointmentLock: async (
    _appointmentId: string,
    run: (lock: unknown) => unknown,
  ) => run({}),
}));
vi.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
  rescheduleAppointmentLimiter: {},
}));
vi.mock("@/lib/enterprise/suspended-member-sessions", () => ({
  membershipSuspendedResponse: vi.fn(),
}));
vi.mock("@/lib/payments/dispute-guard", () => ({
  hasActiveDisputeForAppointment: vi.fn(async () => false),
}));

import { NextRequest } from "next/server";
import { POST } from "@/app/api/appointments/[appointmentId]/reschedule/respond/route";

const accept = () =>
  POST(
    new NextRequest(
      "http://localhost/api/appointments/appt-1/reschedule/respond",
      {
        method: "POST",
        body: JSON.stringify({ action: "accept" }),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ appointmentId: "appt-1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockFindFirst.mockResolvedValue({
    id: "req-1",
    initiatedById: "expert-user",
    initiatorRole: "EXPERT",
    appointment: { trial: { id: "trial-1" } },
  });
});

describe("what a learner reads when a trial move is refused on Accept", () => {
  it("says the time is now less than 24 hours away and the trial keeps its time", async () => {
    mockConfirmTrial.mockResolvedValue({
      confirmed: false,
      reason: "TOO_CLOSE_TO_START",
    });

    const res = await accept();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        "That time is now less than 24 hours away, so the trial keeps its original time.",
      code: "TOO_CLOSE_TO_START",
    });
  });

  it("says the proposal has expired when its deadline has passed", async () => {
    mockConfirmTrial.mockResolvedValue({
      confirmed: false,
      reason: "PROPOSAL_EXPIRED",
    });

    const res = await accept();

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        "This proposal has expired, so the session keeps its original time.",
      code: "PROPOSAL_EXPIRED",
    });
  });
});

it("says the organisation's limit is used up when that stops a mentorship's move", async () => {
  mockFindFirst.mockResolvedValue({
    id: "req-1",
    initiatedById: "learner-1",
    initiatorRole: "LEARNER",
    appointment: { mentorshipId: "mentorship-1" },
  });
  mockAcceptProposal.mockResolvedValue({
    done: false,
    reason: "PROGRAM_CAP_EXHAUSTED",
  });

  const res = await accept();

  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    error:
      "The organisation paying for this booking has used up its limit for now, so the booking did not move. Decline it to keep the original time.",
    code: "PROGRAM_CAP_EXHAUSTED",
  });
});
