/**
 * @jest-environment node
 */
import "../booking-algorithm/setup";

const mockFindFirst = jest.fn();
const mockConfirmTrial = jest.fn();

jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    rescheduleRequest: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
  },
}));
jest.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: "learner-user", role: "CONSULTEE" } },
  }),
}));
jest.mock("@/lib/booking/reschedule-side", () => ({
  actsForRescheduleSide: jest.fn(async () => true),
  isSuspendedLearnerOf: jest.fn(async () => false),
  RESCHEDULE_SIDE_APPOINTMENT_SELECT: {},
}));
jest.mock("@/lib/booking/reschedule-respond", () => ({
  declineProposal: jest.fn(),
  acceptProposal: jest.fn(),
}));
jest.mock("@/lib/booking/trial-reschedule", () => ({
  confirmTrialProposal: (...a: unknown[]) => mockConfirmTrial(...a),
}));
jest.mock("@/utils/appointmentlock", () => ({
  AppointmentBusyError: class extends Error {},
  BookingLockUnavailableError: class extends Error {},
  withAppointmentLock: async (
    _appointmentId: string,
    run: (lock: unknown) => unknown,
  ) => run({}),
}));
jest.mock("@/lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: jest.fn(async () => null),
  eventMutationLimiter: {},
  rescheduleAppointmentLimiter: {},
}));
jest.mock("@/lib/enterprise/suspended-member-sessions", () => ({
  membershipSuspendedResponse: jest.fn(),
}));
jest.mock("@/lib/payments/dispute-guard", () => ({
  hasActiveDisputeForAppointment: jest.fn(async () => false),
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
  jest.clearAllMocks();
  mockFindFirst.mockResolvedValue({
    id: "req-1",
    initiatedById: "expert-user",
    initiatorRole: "CONSULTANT",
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
