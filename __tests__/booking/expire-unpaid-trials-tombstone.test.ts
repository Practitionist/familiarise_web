/**
 * @vitest-environment node
 */

/**
 * An unpaid trial the sweep cancels also tombstones its held appointment and
 * cancels its seats, riding the same CAS win; a lost CAS (paid or scheduled in
 * between) touches nothing. The learner's notice is staged inside the cancel's
 * transaction, so a cancelled trial always has its notice rows.
 */

/** What ran, in order: the cancel's CAS, each staging call, the commit and the steps after it. */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
const order: string[] = [];

const softCancelTrialAppointment = vi.hoisted(() => vi.fn());
vi.mock("../../lib/trials/cancellation", () => ({
  softCancelTrialAppointment: (...a: unknown[]) =>
    softCancelTrialAppointment(...a),
}));
const notifyTrialCancelled = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu/service", () => ({
  notifyTrialCancelled: (...a: unknown[]) => notifyTrialCancelled(...a),
}));
const stageTrialLifecycleEmail = vi.hoisted(() => vi.fn());
const prepareTrialLifecycleEmail = vi.hoisted(() => vi.fn());
vi.mock("../../lib/email/senders/booking", () => ({
  stageTrialLifecycleEmail: (...a: unknown[]) => stageTrialLifecycleEmail(...a),
  prepareTrialLifecycleEmail: (...a: unknown[]) =>
    prepareTrialLifecycleEmail(...a),
}));
const flushNotificationsAfter = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...a: unknown[]) => flushNotificationsAfter(...a),
}));
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
vi.mock("../../lib/prisma", () => {
  const tx = {
    trial: { findUnique: vi.fn(), updateMany: vi.fn() },
    bookingStatusHistory: { create: vi.fn() },
    payment: { findMany: vi.fn(async () => []) },
  };
  return {
    __esModule: true,
    default: {
      trial: {
        findMany: vi.fn(),
        updateMany: vi.fn(async function () {
          return {};
        }),
      },
      // #1775 C-12 — the retry cohort for a refund that failed after the CAS.
      bookingStatusHistory: { findMany: vi.fn(async () => []) },
      refund: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (fn: (t: unknown) => unknown) => {
        const result = await fn(tx);
        (
          (await import("../../lib/prisma")).default as unknown as {
            __committed: () => void;
          }
        ).__committed();
        return result;
      }),
      __committed: vi.fn(),
      __tx: tx,
    },
  };
});

import prisma from "../../lib/prisma";
import { expireUnpaidTrials } from "../../scripts/trials/expire-unpaid-trials";

const db = prisma as unknown as {
  trial: { findMany: Mock; updateMany: Mock };
  __committed: Mock;
  __tx: {
    trial: { findUnique: Mock; updateMany: Mock };
    bookingStatusHistory: { create: Mock };
  };
};

const lapsed = {
  id: "trial-1",
  appointmentId: "appt-1",
  learnerProfile: { user: { id: "u1", name: "Sam" } },
  mentorshipPlan: {
    title: "Plan",
    expertProfile: { user: { name: "Olivia" } },
  },
  appointment: { occurrences: [{ startsAt: new Date("2030-01-01T10:00Z") }] },
};

const stagedBell = { id: "bell-1" };
const stagedEmail = { id: "email-1" };

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  db.trial.findMany.mockResolvedValueOnce([lapsed]).mockResolvedValue([]);
  db.__tx.trial.findUnique.mockResolvedValue({
    status: "AWAITING_PAYMENT",
    appointment: { id: "appt-1" },
  });
  db.__tx.bookingStatusHistory.create.mockResolvedValue({});
  db.__tx.trial.updateMany.mockImplementation(async () => {
    order.push("cas");
    return { count: 1 };
  });
  db.__committed.mockImplementation(() => order.push("commit"));
  notifyTrialCancelled.mockImplementation(async () => {
    order.push("bell");
    return [{ success: true, staged: stagedBell }];
  });
  prepareTrialLifecycleEmail.mockResolvedValue({ key: "k", prepared: {} });
  stageTrialLifecycleEmail.mockImplementation(async () => {
    order.push("email");
    return [stagedEmail];
  });
  softCancelTrialAppointment.mockImplementation(async () => {
    order.push("tombstone");
  });
  flushNotificationsAfter.mockImplementation(async () => {
    order.push("flush");
  });
});
afterEach(() => vi.restoreAllMocks());

describe("expire-unpaid-trials tombstones the held call", () => {
  it("soft-cancels the appointment and notifies after the CAS win", async () => {
    db.__tx.trial.updateMany.mockResolvedValue({ count: 1 });

    const result = await expireUnpaidTrials();

    expect(result.trialsExpired).toBe(1);
    expect(softCancelTrialAppointment).toHaveBeenCalledWith("appt-1");
    // After the CAS transaction, never inside it.
    expect(
      softCancelTrialAppointment.mock.invocationCallOrder[0],
    ).toBeGreaterThan(db.__tx.trial.updateMany.mock.invocationCallOrder[0]);
    expect(notifyTrialCancelled).toHaveBeenCalledWith(
      ["u1"],
      expect.objectContaining({ status: "CANCELLED", planTitle: "Plan" }),
      "trial-cancelled:trial-1",
      { tx: db.__tx },
    );
  });

  it("stages the learner's bell and email on the cancel's transaction, before it commits", async () => {
    await expireUnpaidTrials();

    expect(order).toEqual([
      "cas",
      "bell",
      "email",
      "commit",
      "tombstone",
      "flush",
    ]);
    // Both rows are written through the transaction client, never the global one.
    expect(notifyTrialCancelled.mock.calls[0][3]).toEqual({ tx: db.__tx });
    expect(stageTrialLifecycleEmail.mock.calls[0][0]).toBe(db.__tx);
    expect(stageTrialLifecycleEmail.mock.calls[0][1]).toMatchObject({
      trialId: "trial-1",
      userIds: ["u1"],
      kind: "TRIAL_CANCELLED",
    });
    // Delivery is attempted only after the commit, with the rows it staged.
    expect(flushNotificationsAfter).toHaveBeenCalledWith(
      {
        bells: [stagedBell],
        emails: [{ rows: [stagedEmail], emailType: "TRIAL_CANCELLED" }],
      },
      "expire-unpaid-trials.lapsed",
    );
  });

  it("keeps the staged notice when a step after the commit fails", async () => {
    softCancelTrialAppointment.mockRejectedValueOnce(new Error("pool busy"));

    const result = await expireUnpaidTrials();

    expect(result.trialsExpired).toBe(1);
    // Staged before the commit, so nothing after it can leave the trial unannounced.
    expect(order.slice(0, 4)).toEqual(["cas", "bell", "email", "commit"]);
    expect(flushNotificationsAfter).toHaveBeenCalledTimes(1);
  });

  it("rolls the cancel back when the notice cannot be staged, and retries the trial next run", async () => {
    stageTrialLifecycleEmail.mockRejectedValueOnce(new Error("outbox down"));

    const result = await expireUnpaidTrials();

    // The transaction callback threw, so the cancel it carried never commits.
    expect(order).toEqual(["cas", "bell"]);
    expect(result.trialsExpired).toBe(0);
    expect(result.success).toBe(false);
    expect(softCancelTrialAppointment).not.toHaveBeenCalled();
    expect(flushNotificationsAfter).not.toHaveBeenCalled();
    expect(db.trial.updateMany).toHaveBeenCalledWith({
      where: { id: "trial-1" },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("isolates a failed tombstone and re-tombstones it from the repair cohort next run", async () => {
    db.__tx.trial.updateMany.mockResolvedValue({ count: 1 });
    softCancelTrialAppointment.mockRejectedValueOnce(new Error("pool busy"));

    const first = await expireUnpaidTrials();
    expect(first.success).toBe(true);
    expect(first.trialsExpired).toBe(1);

    // Next run: the AWAITING_PAYMENT cohort is empty, the repair cohort sees
    // the CANCELLED trial whose appointment still has deletedAt null.
    db.trial.findMany
      .mockReset()
      .mockResolvedValue([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "trial-1", appointmentId: "appt-1" }]);
    softCancelTrialAppointment.mockResolvedValueOnce(undefined);

    await expireUnpaidTrials();
    expect(softCancelTrialAppointment).toHaveBeenLastCalledWith("appt-1");
    expect(db.trial.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: "CANCELLED", appointment: { deletedAt: null } },
      }),
    );
  });

  it("reports N failing tombstones as one event carrying the count", async () => {
    const many = ["a", "b", "c", "d", "e"].map((id) => ({
      ...lapsed,
      id: `trial-${id}`,
      appointmentId: `appt-${id}`,
    }));
    db.trial.findMany
      .mockReset()
      .mockResolvedValueOnce(many)
      .mockResolvedValue([]);
    db.__tx.trial.updateMany.mockResolvedValue({ count: 1 });
    softCancelTrialAppointment.mockRejectedValue(new Error("pool busy"));

    await expireUnpaidTrials();

    const tombstone = reportSentryError.mock.calls.filter(
      ([, opts]) => opts.op === "expire-unpaid-trials-tombstone",
    );
    expect(tombstone).toHaveLength(1);
    expect(tombstone[0][1].extra.count).toBe(5);
  });

  it("isolates a poison row: the next row still expires, the row rotates, the money arm runs", async () => {
    db.trial.findMany
      .mockReset()
      .mockResolvedValueOnce([lapsed, { ...lapsed, id: "trial-2" }])
      .mockResolvedValue([]);
    db.__tx.trial.updateMany
      .mockRejectedValueOnce(new Error("deadlock"))
      .mockResolvedValue({ count: 1 });

    const result = await expireUnpaidTrials();

    expect(result.trialsExpired).toBe(1);
    expect(result.success).toBe(false);
    expect(db.trial.findMany.mock.calls[0][0].orderBy).toEqual([
      { updatedAt: "asc" },
      { id: "asc" },
    ]);
    expect(db.trial.updateMany).toHaveBeenCalledWith({
      where: { id: "trial-1" },
      data: { updatedAt: expect.any(Date) },
    });
    const expiry = reportSentryError.mock.calls.filter(
      ([, opts]) => opts.op === "expire-unpaid-trials-expire",
    );
    expect(expiry).toHaveLength(1);
    // Lapse batch, then the repair arm and the trials without a time.
    expect(db.trial.findMany).toHaveBeenCalledTimes(3);
  });

  it("touches nothing when the trial was paid or scheduled in between", async () => {
    db.__tx.trial.updateMany.mockResolvedValue({ count: 0 });

    const result = await expireUnpaidTrials();

    expect(result.trialsExpired).toBe(0);
    expect(softCancelTrialAppointment).not.toHaveBeenCalled();
    expect(notifyTrialCancelled).not.toHaveBeenCalled();
  });
});

// The unpaid lapse arm never touches a captured trial.
describe("paid trials awaiting payment", () => {
  it("(i) the lapse cohort and its CAS require paymentId null", async () => {
    db.__tx.trial.updateMany.mockResolvedValue({ count: 1 });
    await expireUnpaidTrials();
    const cohort = db.trial.findMany.mock.calls[0][0].where;
    expect(cohort.paymentId).toBeNull();
    const cas = db.__tx.trial.updateMany.mock.calls[0][0].where;
    expect(cas.AND[0].paymentId).toBeNull();
    expect(cas.status).toEqual({ in: ["AWAITING_PAYMENT"] });
  });

  it("pages past trials without a time that can't be ended, so a newer one is still tried", async () => {
    const parked = (n: number) => ({
      id: `parked-${n}`,
      updatedAt: new Date(Date.UTC(2026, 10, 1) + n),
      appointmentId: `parked-appt-${n}`,
      expertProfileId: "p-1",
      expertProfile: { userId: "u-e", user: { name: "Olivia" } },
      learnerProfile: { user: { id: "u1", name: "Sam" } },
      mentorshipPlan: { title: "Plan" },
      appointment: { organizationId: null, rescheduleRequests: [] },
    });
    const stuck = Array.from({ length: 25 }, (_, i) => parked(i + 1));
    const pages = [stuck, [parked(26)]];
    db.trial.findMany.mockReset();
    // Only the arm for trials without a time selects the row's own clock.
    db.trial.findMany.mockImplementation(async ({ select }) =>
      select?.updatedAt || select?.expertProfileId ? (pages.shift() ?? []) : [],
    );
    db.__tx.trial.updateMany.mockRejectedValue(new Error("write failed"));

    const result = await expireUnpaidTrials();

    expect(result.parkedTrialsEnded).toBe(0);
    expect(result.errors).toHaveLength(26);
    expect(result.errors[25]).toContain("parked-26");
    const second = db.trial.findMany.mock.calls
      .map(([args]) => args)
      .find((args) => JSON.stringify(args.where).includes("parked-25"));
    expect(second.where.AND[1]).toEqual({
      OR: [
        { updatedAt: { gt: stuck[24].updatedAt } },
        { updatedAt: stuck[24].updatedAt, id: { gt: "parked-25" } },
      ],
    });
  });
});
