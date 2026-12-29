/**
 * @vitest-environment node
 */

// Invariants of the overturn door's entry: its clock is read inside the
// appointment lock, so a make-up that started while the door waited for the lock
// is not cancelled as unstarted; and a negative verdict is never changed with
// nobody told, so a reviewed notice that cannot be prepared refuses the overturn.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const findOccurrence = vi.hoisted(() => vi.fn());
const WAIT_MS = vi.hoisted(() => 5 * 60_000);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentOccurrence: {
      findUnique: (...a: unknown[]) => findOccurrence(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn(lockedTx),
  },
}));
// The door waits five minutes for the lock before its transaction opens.
const takeLock = vi.hoisted(() =>
  vi.fn(async (_id: string, fn: () => unknown) => {
    vi.setSystemTime(Date.now() + WAIT_MS);
    return fn();
  }),
);
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: (id: string, fn: () => unknown) => takeLock(id, fn),
}));
const reportError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => reportError(...a),
}));
const cancelMakeUp = vi.hoisted(() =>
  vi.fn(async function (..._a: unknown[]) {
    return {
      cancelled: false,
      bells: [],
    };
  }),
);
vi.mock("../../lib/booking/class-sessions", () => ({
  onClassSessionVoided: vi.fn(),
  cancelUnstartedMakeUp: (...a: unknown[]) => cancelMakeUp(...a),
}));
const prepareReviewed = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => null),
);
vi.mock("../../lib/booking/outcome-notices", () => ({
  prepareReviewedOutcomeNotices: (...a: unknown[]) => prepareReviewed(...a),
  stageOutcomeNotices: vi.fn(),
}));

import { overturnSessionOutcome } from "@/lib/backoffice/session-outcomes";

const REQUESTED_AT = new Date("2026-09-10T10:00:00Z");

const voided = vi.hoisted(() => ({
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
}));

// The un-void is refused after the make-up step, on the refund the session already carries.
const lockedTx = vi.hoisted(() => ({
  appointmentOccurrence: {
    findUnique: async () => voided,
    findFirst: async () => null,
  },
  // The booking's payment lock.
  $queryRaw: async () => [],
  // The class's tranche lock.
  $executeRaw: async () => 0,
  refund: {
    findMany: async () => [
      {
        paymentId: "pay-1",
        dedupeKey: "occ:occ-1:pay:pay-1",
        amountPaise: 10_000,
        metadata: null,
      },
    ],
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: REQUESTED_AT });
  findOccurrence.mockResolvedValue(voided);
});
afterEach(() => vi.useRealTimers());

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

it("refuses the overturn, before the lock, when the reviewed notice cannot be prepared, and reports it once", async () => {
  prepareReviewed.mockRejectedValueOnce(new Error("render failed"));

  await expect(
    overturnSessionOutcome({
      occurrenceId: "occ-1",
      outcome: "HELD",
      actorUserId: "ops-1",
    }),
  ).rejects.toMatchObject({ code: "NOTICE_UNPREPARED", httpStatus: 503 });

  expect(takeLock).not.toHaveBeenCalled();
  expect(cancelMakeUp).not.toHaveBeenCalled();
  expect(reportError).toHaveBeenCalledTimes(1);
});

it("hands the overturn the verdict it read before the lock, so one made negative since is refused, not changed with nobody told", async () => {
  // The door read an inconclusive session and prepared no notice; under the lock it is a cut-short void.
  findOccurrence.mockResolvedValue({ ...voided, outcome: "INCONCLUSIVE" });

  await expect(
    overturnSessionOutcome({
      occurrenceId: "occ-1",
      outcome: "HELD",
      actorUserId: "ops-1",
    }),
  ).rejects.toMatchObject({ code: "SESSION_MOVED", httpStatus: 409 });

  expect(prepareReviewed).not.toHaveBeenCalled();
  expect(cancelMakeUp).not.toHaveBeenCalled();
});
