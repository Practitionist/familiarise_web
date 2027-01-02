/**
 * @vitest-environment node
 */

/**
 * Confirming a trial reschedule gives up the session's old time, moves it in
 * place onto the proposal's single window and closes the proposal in the same
 * transaction; an expert's proposal never auto-confirms; a window that is
 * not the trial's length, too soon, outside open hours or taken writes
 * nothing. Each side may move a trial once.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
const db = vi.hoisted(() => ({
  request: null as Record<string, unknown> | null,
  refusal: null as null | "OUTSIDE_AVAILABILITY" | "SLOT_TAKEN",
  moved: 1,
  /** The proposal's row as its row lock returns it; null follows `request`. */
  lockedProposal: null as null | { status: string; expiresAt: Date },
  /** How long another transaction still holds the proposal's row. */
  proposalRowHeldMs: 0,
  /** The application clock once a test pins it; null leaves it real. */
  clockMs: null as number | null,
}));
/** The first statement to touch the proposal's row waits out whoever holds it. */
function waitForProposalRow() {
  if (db.clockMs !== null) db.clockMs += db.proposalRowHeldMs;
  db.proposalRowHeldMs = 0;
}
const lockProposalRow = vi.hoisted(() =>
  vi.fn(async () => {
    waitForProposalRow();
    if (db.lockedProposal) return [db.lockedProposal];
    return db.request
      ? [{ status: db.request.status, expiresAt: db.request.expiresAt }]
      : [];
  }),
);
const lockSessionRows = vi.hoisted(() => vi.fn(async () => 1));
const closeConfirmedProposal = vi.hoisted(() =>
  vi.fn(async () => {
    waitForProposalRow();
  }),
);
const transitionOccurrenceCompletion = vi.hoisted(() =>
  vi.fn(async () => db.moved),
);
const release = vi.hoisted(() => vi.fn(async () => undefined));
const lockTrialPick = vi.hoisted(() => vi.fn(async () => release));
const lockTrialPickInTx = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    rescheduleRequest: { findUnique: vi.fn(async () => db.request) },
    expertProfile: { findUnique: vi.fn(async () => null) },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        rescheduleRequest: { findUnique: vi.fn(async () => null) },
        $queryRaw: (...a: unknown[]) => lockProposalRow(...(a as [])),
        $executeRaw: (...a: unknown[]) => lockSessionRows(...(a as [])),
      }),
    ),
  },
}));
vi.mock("../../lib/booking/reschedule-confirm", () => ({
  closeConfirmedProposal: (...a: unknown[]) =>
    closeConfirmedProposal(...(a as [])),
}));
vi.mock("../../lib/booking/transitions", () => ({
  transitionOccurrenceCompletion: (...a: unknown[]) =>
    transitionOccurrenceCompletion(...(a as [])),
}));
const giveUpMovedSessionsInTx = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/booking/open-move", () => ({
  giveUpMovedSessionsInTx: (...a: unknown[]) =>
    giveUpMovedSessionsInTx(...(a as [])),
}));
vi.mock("../../lib/payments/payouts/earnings-hold", () => ({
  restoreEarningsHold: vi.fn(async () => undefined),
}));
vi.mock("../../lib/booking/reschedule-outcome-notice", () => ({
  stageMoveAccepted: vi.fn(async () => ({})),
  sendMoveNotices: vi.fn(async () => undefined),
}));
vi.mock("../../lib/trials/book-trial", () => ({
  lockTrialPick: (...a: unknown[]) => lockTrialPick(...(a as [])),
  lockTrialPickInTx: (...a: unknown[]) => lockTrialPickInTx(...(a as [])),
}));
vi.mock("../../lib/trials/slot-check", () => ({
  trialWindowRefusal: vi.fn(async () => db.refusal),
}));
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: vi.fn(
    async (_id: string, fn: (lock: unknown) => unknown) => fn({ key: "a" }),
  ),
  AppointmentBusyError: class extends Error {},
  BookingLockUnavailableError: class extends Error {},
  LearnerBookingBusyError: class extends Error {},
}));

import {
  confirmTrialProposal,
  proposedTrialWindow,
} from "../../lib/booking/trial-reschedule";
import {
  MAX_TRIAL_RESCHEDULES_PER_SIDE,
  trialCapReached,
} from "../../lib/booking/reschedule-caps";

const NOW = new Date("2026-11-10T08:00:00.000Z");
const NEW_START = new Date("2026-11-14T10:00:00.000Z");
const atom = (start: Date, i = 0) => ({
  startsAt: new Date(start.getTime() + i * 30 * 60_000),
  endsAt: new Date(start.getTime() + (i + 1) * 30 * 60_000),
});
const OLD_START = new Date("2026-11-12T10:00:00.000Z");
/** The session on the move, still at its booked times. */
const bookedSession = (minutes: number) => ({
  startsAt: OLD_START,
  endsAt: new Date(OLD_START.getTime() + minutes * 60_000),
  completionStatus: "SCHEDULED",
  deletedAt: null,
});

function openRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "rr-1",
    status: "PENDING_REVIEW",
    expiresAt: new Date(NOW.getTime() + 48 * 3_600_000),
    initiatorRole: "LEARNER",
    appointmentId: "apt-1",
    releasedOccurrenceIds: ["occ-1"],
    proposedTimes: [atom(NEW_START)],
    appointment: {
      occurrences: [bookedSession(30)],
      trial: {
        expertProfileId: "cp-1",
        expertProfile: { userId: "u-expert" },
        learnerProfile: { userId: "u-learner" },
        mentorshipPlan: { trialDurationMinutes: 30 },
      },
    },
    ...overrides,
  };
}

let pinnedClock: MockInstance | null = null;
/** Pins the application clock; only a wait for the proposal's row moves it. */
function pinClock() {
  db.clockMs = Date.now();
  pinnedClock = vi.spyOn(Date, "now").mockImplementation(() => db.clockMs ?? 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  db.request = openRequest();
  db.refusal = null;
  db.moved = 1;
  db.lockedProposal = null;
  db.proposalRowHeldMs = 0;
  db.clockMs = null;
});

afterEach(() => {
  pinnedClock?.mockRestore();
  pinnedClock = null;
});

describe("proposedTrialWindow", () => {
  it("joins contiguous atoms into one window", () => {
    expect(
      proposedTrialWindow([atom(NEW_START, 1), atom(NEW_START, 0)]),
    ).toEqual({ startsAt: NEW_START, endsAt: atom(NEW_START, 1).endsAt });
  });
  it("refuses atoms with a gap", () => {
    expect(
      proposedTrialWindow([atom(NEW_START, 0), atom(NEW_START, 2)]),
    ).toBeNull();
  });
});

describe("confirmTrialProposal", () => {
  it("auto-confirms a learner proposal: closes it and moves the session in place", async () => {
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: true });
    expect(closeConfirmedProposal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ where: { id: "rr-1" }, to: "AUTO_ACCEPTED" }),
    );
    expect(transitionOccurrenceCompletion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["occ-1"] },
          appointmentId: "apt-1",
        }),
        to: "SCHEDULED",
        fromIn: ["RESCHEDULED"],
        data: {
          startsAt: NEW_START,
          endsAt: atom(NEW_START).endsAt,
          isTentative: false,
        },
      }),
    );
    expect(lockTrialPick).toHaveBeenCalledWith(
      expect.objectContaining({
        learnerUserId: "u-learner",
        expertProfileId: "cp-1",
        startsAt: NEW_START,
      }),
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("never auto-confirms an expert's proposal", async () => {
    db.request = openRequest({ initiatorRole: "EXPERT" });
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: false, reason: "EXPERT_INITIATED" });
    expect(lockTrialPick).not.toHaveBeenCalled();
  });

  it("the learner's Accept confirms an expert's proposal", async () => {
    db.request = openRequest({ initiatorRole: "EXPERT" });
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "ACCEPTED",
      resolvedById: "u-learner",
      heldAppointmentLock: { key: "a" } as never,
      now: NOW,
    });
    expect(out).toEqual({ confirmed: true });
    expect(closeConfirmedProposal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        to: "ACCEPTED",
        data: { resolvedById: "u-learner" },
      }),
    );
  });

  it("refuses a window that is not the trial's length", async () => {
    db.request = openRequest({
      proposedTimes: [atom(NEW_START, 0), atom(NEW_START, 1)],
    });
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: false, reason: "VALIDATION_FAILED" });
    expect(closeConfirmedProposal).not.toHaveBeenCalled();
  });

  it("validates the move at the booked session's length after the plan's length changes", async () => {
    const request = openRequest({
      proposedTimes: [atom(NEW_START, 0), atom(NEW_START, 1)],
    });
    // Sold at 60 minutes; the plan now offers 30.
    db.request = {
      ...request,
      appointment: {
        ...request.appointment,
        occurrences: [bookedSession(60)],
      },
    };
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: true });
  });

  it("refuses a new time inside the 24-hour reschedule lead", async () => {
    db.request = openRequest({
      proposedTimes: [atom(new Date(NOW.getTime() + 20 * 3_600_000))],
    });
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: false, reason: "TOO_CLOSE_TO_START" });
  });

  it("refuses a move whose lock wait carries it inside the 24-hour lead, and writes nothing", async () => {
    // Five seconds outside the lead when the request arrives.
    db.request = openRequest({
      proposedTimes: [atom(new Date(NOW.getTime() + 24 * 3_600_000 + 5_000))],
    });
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now");
    lockTrialPickInTx.mockImplementationOnce(async () => {
      // The slot lock is granted ten seconds later.
      const granted = realNow() + 10_000;
      clock.mockImplementation(() => granted);
      return undefined;
    });
    try {
      const out = await confirmTrialProposal({
        rescheduleRequestId: "rr-1",
        to: "ACCEPTED",
        resolvedById: "u-expert",
        now: NOW,
      });
      expect(out).toEqual({ confirmed: false, reason: "TOO_CLOSE_TO_START" });
    } finally {
      clock.mockRestore();
    }
    expect(closeConfirmedProposal).not.toHaveBeenCalled();
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("confirms a move that is still outside the lead after its lock wait", async () => {
    db.request = openRequest({
      proposedTimes: [atom(new Date(NOW.getTime() + 24 * 3_600_000 + 60_000))],
    });
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now");
    lockTrialPickInTx.mockImplementationOnce(async () => {
      const granted = realNow() + 10_000;
      clock.mockImplementation(() => granted);
      return undefined;
    });
    try {
      const out = await confirmTrialProposal({
        rescheduleRequestId: "rr-1",
        to: "AUTO_ACCEPTED",
        now: NOW,
      });
      expect(out).toEqual({ confirmed: true });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ["SLOT_TAKEN", "TIMES_TAKEN"],
    ["OUTSIDE_AVAILABILITY", "NO_AVAILABILITY"],
  ] as const)(
    "a %s window rolls back with %s and moves nothing",
    async (refusal, reason) => {
      db.refusal = refusal;
      const out = await confirmTrialProposal({
        rescheduleRequestId: "rr-1",
        to: "AUTO_ACCEPTED",
        now: NOW,
      });
      expect(out).toEqual(
        expect.objectContaining({ confirmed: false, reason }),
      );
      expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it("a released row that is gone writes nothing (VALIDATION_FAILED)", async () => {
    db.moved = 0;
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: false, reason: "VALIDATION_FAILED" });
  });

  it("a busy learner key answers APPOINTMENT_BUSY and moves nothing", async () => {
    const { LearnerBookingBusyError } =
      await import("../../utils/appointmentlock");
    lockTrialPick.mockRejectedValueOnce(new LearnerBookingBusyError());
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: false, reason: "APPOINTMENT_BUSY" });
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
  });

  it("a lapsed proposal is not answerable", async () => {
    db.request = openRequest({ expiresAt: new Date(NOW.getTime() - 1) });
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "ACCEPTED",
      now: NOW,
    });
    expect(out).toEqual({ confirmed: false, reason: "PROPOSAL_EXPIRED" });
  });
});

describe("a trial move that waits for its proposal's row", () => {
  it("is refused when the wait carries it inside the 24-hour lead, and writes nothing", async () => {
    // Two seconds outside the lead when the expert accepts; the row is held five.
    db.request = openRequest({
      proposedTimes: [atom(new Date(NOW.getTime() + 24 * 3_600_000 + 2_000))],
    });
    db.proposalRowHeldMs = 5_000;
    pinClock();

    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "ACCEPTED",
      resolvedById: "u-expert",
      now: NOW,
    });

    expect(out).toEqual({ confirmed: false, reason: "TOO_CLOSE_TO_START" });
    expect(closeConfirmedProposal).not.toHaveBeenCalled();
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(["ACCEPTED", "AUTO_ACCEPTED"] as const)(
    "%s: is refused as expired when the proposal's deadline passes during the wait, and writes nothing",
    async (to) => {
      // Two seconds of the proposal's life are left; the row is held five.
      db.request = openRequest({ expiresAt: new Date(NOW.getTime() + 2_000) });
      db.proposalRowHeldMs = 5_000;
      pinClock();

      const out = await confirmTrialProposal({
        rescheduleRequestId: "rr-1",
        to,
        now: NOW,
      });

      expect(out).toEqual({ confirmed: false, reason: "PROPOSAL_EXPIRED" });
      expect(closeConfirmedProposal).not.toHaveBeenCalled();
      expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it("confirms when the wait crosses neither, and the closing write carries the instant it was decided on", async () => {
    db.request = openRequest({
      proposedTimes: [atom(new Date(NOW.getTime() + 24 * 3_600_000 + 60_000))],
    });
    db.proposalRowHeldMs = 5_000;
    pinClock();

    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "ACCEPTED",
      resolvedById: "u-expert",
      now: NOW,
    });

    expect(out).toEqual({ confirmed: true });
    expect(closeConfirmedProposal).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        whereAnd: { expiresAt: { gt: new Date("2026-11-10T08:00:05.000Z") } },
      }),
    );
    expect(transitionOccurrenceCompletion).toHaveBeenCalledTimes(1);
  });

  it("locks the proposal's row, then the session's, and gives the old time up before the closing write", async () => {
    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "AUTO_ACCEPTED",
      now: NOW,
    });

    expect(out).toEqual({ confirmed: true });
    const [slotLocks] = lockTrialPickInTx.mock.invocationCallOrder;
    const [proposalLock] = lockProposalRow.mock.invocationCallOrder;
    const [sessionLock] = lockSessionRows.mock.invocationCallOrder;
    const [givingUp] = giveUpMovedSessionsInTx.mock.invocationCallOrder;
    const [closingWrite] = closeConfirmedProposal.mock.invocationCallOrder;
    expect(slotLocks).toBeLessThan(proposalLock);
    expect(proposalLock).toBeLessThan(sessionLock);
    expect(sessionLock).toBeLessThan(givingUp);
    expect(givingUp).toBeLessThan(closingWrite);
  });

  it("a proposal someone else closed during the wait keeps its no-longer-open answer, and writes nothing", async () => {
    db.lockedProposal = {
      status: "WITHDRAWN",
      expiresAt: new Date(NOW.getTime() + 48 * 3_600_000),
    };

    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "ACCEPTED",
      now: NOW,
    });

    expect(out).toEqual({
      confirmed: false,
      reason: "RESCHEDULE_NO_LONGER_OPEN",
    });
    expect(closeConfirmedProposal).not.toHaveBeenCalled();
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
  });

  it("a closing write that finds the proposal closed answers no-longer-open and moves nothing", async () => {
    const { AllocationConflictError } = await vi.importActual<
      typeof import("../../utils/scheduling-engine/errors")
    >("../../utils/scheduling-engine/errors");
    closeConfirmedProposal.mockRejectedValueOnce(
      new AllocationConflictError("closed", "RESCHEDULE_NO_LONGER_OPEN"),
    );

    const out = await confirmTrialProposal({
      rescheduleRequestId: "rr-1",
      to: "ACCEPTED",
      now: NOW,
    });

    expect(out).toEqual({
      confirmed: false,
      reason: "RESCHEDULE_NO_LONGER_OPEN",
    });
    expect(transitionOccurrenceCompletion).not.toHaveBeenCalled();
  });
});

describe("trial reschedule caps", () => {
  it("each side moves a trial once", () => {
    expect(MAX_TRIAL_RESCHEDULES_PER_SIDE).toBe(1);
    expect(trialCapReached({ total: 0, byOrdinal: new Map() })).toBe(false);
    expect(trialCapReached({ total: 1, byOrdinal: new Map([[1, 1]]) })).toBe(
      true,
    );
  });
});
