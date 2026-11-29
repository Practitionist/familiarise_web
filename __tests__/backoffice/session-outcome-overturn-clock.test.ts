/**
 * @jest-environment node
 */

// Invariant: the overturn's clock is read inside the appointment lock, so a
// make-up that started while the door waited for the lock is not cancelled as unstarted.
const findOccurrence = jest.fn();
const WAIT_MS = 5 * 60_000;
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentOccurrence: {
      findUnique: (...a: unknown[]) => findOccurrence(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn(lockedTx),
  },
}));
// The door waits five minutes for the lock before its transaction opens.
jest.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: async (_id: string, fn: () => unknown) => {
    jest.setSystemTime(Date.now() + WAIT_MS);
    return fn();
  },
}));
const cancelMakeUp = jest.fn(async (..._a: unknown[]) => ({
  cancelled: false,
  bells: [],
}));
jest.mock("../../lib/booking/class-sessions", () => ({
  onClassSessionVoided: jest.fn(),
  cancelUnstartedMakeUp: (...a: unknown[]) => cancelMakeUp(...a),
}));
const prepareReviewed = jest.fn(async (..._a: unknown[]) => null);
jest.mock("../../lib/booking/outcome-notices", () => ({
  prepareReviewedOutcomeNotices: (...a: unknown[]) => prepareReviewed(...a),
  stageOutcomeNotices: jest.fn(),
}));

import { overturnSessionOutcome } from "@/lib/backoffice/session-outcomes";

const REQUESTED_AT = new Date("2026-09-10T10:00:00Z");

const voided = {
  id: "occ-1",
  appointmentId: "apt-1",
  ordinal: 3,
  startsAt: new Date("2026-09-01T10:00:00Z"),
  endsAt: new Date("2026-09-01T11:00:00Z"),
  completionStatus: "VOIDED",
  outcome: "CUT_SHORT",
  seatsSettledAt: null,
  deletedAt: null,
  isTentative: false,
  appointment: { classId: "cls-1" },
};

// The un-void is refused after the make-up step, on the refund the session already carries.
const lockedTx = {
  appointmentOccurrence: {
    findUnique: async () => voided,
    findFirst: async () => null,
  },
  refund: { findFirst: async () => ({ id: "rf-1" }) },
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: REQUESTED_AT });
  findOccurrence.mockResolvedValue(voided);
});
afterEach(() => jest.useRealTimers());

it("judges an unstarted make-up on the clock read under the lock, and keys the reviewed notice to the request's", async () => {
  await expect(
    overturnSessionOutcome({
      occurrenceId: "occ-1",
      outcome: "HELD",
      actorUserId: "ops-1",
    }),
  ).rejects.toMatchObject({ code: "OUTCOME_SETTLED" });

  expect(prepareReviewed).toHaveBeenCalledWith(
    expect.objectContaining({ reviewedAt: REQUESTED_AT }),
  );
  expect(cancelMakeUp).toHaveBeenCalledWith(
    lockedTx,
    expect.objectContaining({
      now: new Date(REQUESTED_AT.getTime() + WAIT_MS),
    }),
  );
});
