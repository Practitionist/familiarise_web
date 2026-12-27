/**
 * @vitest-environment node
 */

/**
 * a mentorship's scheduling window is the FIRST CYCLE only, derived
 * on the server from the client's start; the client's end is ignored, never
 * refused. The entitlement is frozen on the row at purchase.
 *
 * Module-scope mocks mirror class-checkout-planned-sessions.test.ts so the
 * one exported handler runs against a hand-built transaction.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => fn(),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
// The room check reads published hours; the whole cadence fits by default.
const mockRoom = vi.hoisted(() => ({ weeks: [2] }));
vi.mock("../../lib/booking/feasibility", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/booking/feasibility")>()),
  assessExpertFeasibility: vi.fn(async () => ({
    verdict: "ok",
    weeks: mockRoom.weeks.map((placeable) => ({
      weekStartMs: 0,
      publishedCapacity: 2,
      placeable,
    })),
    longestWindowMinutes: 120,
    bestWeekPublishedSessions: 2,
    reasons: [],
  })),
  firstWeekPlaceable: (report: { weeks: { placeable: number }[] }) =>
    report.weeks[0]?.placeable ?? 0,
}));
vi.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: vi.fn(),
  getClassCapacity: vi.fn(),
}));

import "../fixtures/class-checkout-edges";
import { assessExpertFeasibility } from "../../lib/booking/feasibility";
import { handleMentorshipCheckout } from "../../lib/payments/checkout/handlers/mentorship";
import {
  classifyError,
  isBusinessErrorCode,
} from "../../lib/errors/classification/payment-error-classification";
import type { Tx } from "../../lib/prisma";
import { checkoutSchema, type CheckoutInput } from "../../schemas/checkout";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const START = new Date("2026-03-02T09:00:00.000Z");
// The buyer is on the page the day before their chosen start.
beforeEach(() => {
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    now: new Date("2026-03-01T12:00:00.000Z"),
  });
});
afterEach(() => {
  vi.useRealTimers();
});

/** A live mentorship of this plan the buyer already holds. */
function heldRow(completed: number) {
  return {
    sessionsTotal: 24,
    sessionsPerWeek: null,
    sessionsRefunded: 0,
    schedulingPeriodStartsAt: new Date("2026-02-02T00:00:00.000Z"),
    schedulingTimezone: "Asia/Kolkata",
    mentorshipPlan: {
      totalSessions: 24,
      sessionsPerWeek: 2,
      durationInMonths: 3,
    },
    appointment: {
      occurrences: Array.from({ length: completed }, (_, i) => ({
        startsAt: new Date(START.getTime() - (i + 1) * DAY),
        endsAt: new Date(START.getTime() - (i + 1) * DAY + HOUR),
        completionStatus: "COMPLETED",
        isTentative: false,
        deletedAt: null,
      })),
    },
  };
}

function makeTx(
  liveRows: ReturnType<typeof heldRow>[] = [],
  sessionDurationInHours = 1,
) {
  const tx = {
    mentorshipPlan: {
      findUnique: vi.fn().mockResolvedValue({
        id: "plan-1",
        pricePaise: 240_000,
        durationInMonths: 3,
        durationInWeeks: null,
        sessionsPerWeek: 2,
        sessionDurationInHours,
        totalSessions: 24,
        expertProfileId: "cp-1",
        expertProfile: { user: { timezone: "Asia/Kolkata" } },
      }),
    },
    mentorship: {
      findMany: vi.fn().mockResolvedValue(liveRows),
      create: vi.fn().mockResolvedValue({ id: "sub-1" }),
    },
    trial: { findFirst: vi.fn().mockResolvedValue(null) },
    // No limit on live plan clients unless a test sets one.
    expertProfile: {
      findUnique: vi.fn().mockResolvedValue({ maxActivePlanClients: null }),
    },
    appointment: { create: vi.fn().mockResolvedValue({ id: "apt-1" }) },
    learnerProfile: {
      findUnique: vi.fn().mockResolvedValue({ userId: "buyer-user" }),
    },
    appointmentParticipant: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
  };
  return tx as unknown as Tx;
}

it("persists end = start + 7 zone-days and sessionsTotal = 24 despite a 90-day client window", async () => {
  const tx = makeTx();
  await handleMentorshipCheckout(
    tx,
    {
      appointmentType: "MENTORSHIP",
      planId: "plan-1",
      schedulingPeriodStartsAt: START.toISOString(),
      schedulingPeriodEndsAt: new Date(
        START.getTime() + 90 * DAY,
      ).toISOString(),
    } as unknown as CheckoutInput,
    "learner-profile-1",
    false,
    null,
    "policy-1",
  );

  const { data } = (tx.mentorship.create as Mock).mock.calls[0][0];
  expect(data.schedulingPeriodStartsAt).toEqual(START);
  // 02 Mar IST is day one; the window ends (exclusive) at 09 Mar 00:00 IST.
  expect(data.schedulingPeriodEndsAt.toISOString()).toBe(
    "2026-03-08T18:30:00.000Z",
  );
  // The plan end is written once, here: start + 3 months on the IST clock.
  expect(data.planEndsAt.toISOString()).toBe("2026-06-02T09:00:00.000Z");
  expect(data.sessionsTotal).toBe(24);
  // The cadence and length are frozen with it; plan edits never move them.
  expect(data.sessionsPerWeek).toBe(2);
  expect(data.sessionMinutes).toBe(60);
  expect(data.schedulingTimezone).toBe("Asia/Kolkata");
  // The first-week room also counts the expert's other sold, unplaced plans.
  expect(assessExpertFeasibility).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({ planDemand: { excludeMentorshipIds: [] } }),
  );
  // The buyer holds a seat on the placeholder from the moment of purchase.
  const seated = (tx.appointmentParticipant.createMany as Mock).mock.calls[0][0]
    .data;
  expect(seated).toEqual([
    expect.objectContaining({
      appointmentId: "apt-1",
      userId: "buyer-user",
      role: "LEARNER",
      status: "HELD",
    }),
  ]);
});

function trialTx() {
  const tx = makeTx();
  const trial = {
    findFirst: vi.fn().mockResolvedValue({ id: "trial-1" }),
    findUnique: vi.fn().mockResolvedValue({
      status: "COMPLETED",
      appointmentId: null,
    }),
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    update: vi.fn(),
  };
  Object.assign(tx, { trial });
  Object.assign(tx.mentorship, {
    findUnique: vi.fn().mockResolvedValue({
      requestedById: "learner-profile-1",
      mentorshipPlan: { expertProfileId: "cp-1" },
    }),
  });
  return { tx, trial };
}

const checkout = (tx: ReturnType<typeof makeTx>, skipPayment: boolean) =>
  handleMentorshipCheckout(
    tx,
    {
      appointmentType: "MENTORSHIP",
      planId: "plan-1",
      schedulingPeriodStartsAt: START.toISOString(),
    } as unknown as CheckoutInput,
    "learner-profile-1",
    skipPayment,
    null,
    "policy-1",
  );

it("a card checkout leaves the completed trial alone: it converts at capture", async () => {
  const { tx, trial } = trialTx();
  await checkout(tx, false);
  expect(trial.updateMany).not.toHaveBeenCalled();
  expect(trial.update).not.toHaveBeenCalled();
});

it("a checkout paid on the spot converts the pair's trial through the CAS helper", async () => {
  const { tx, trial } = trialTx();
  await checkout(tx, true);
  expect(trial.update).not.toHaveBeenCalled();
  expect(trial.updateMany).toHaveBeenCalledWith({
    where: { id: "trial-1", status: { in: ["COMPLETED"] } },
    data: { status: "CONVERTED", convertedToMentorshipId: "sub-1" },
  });
});

it("the Zod edge accepts a start alone and still refuses a reversed pair", () => {
  const base = {
    appointmentType: "MENTORSHIP",
    planId: "0196f0a0-0000-7000-8000-000000000001",
  };
  expect(
    checkoutSchema.safeParse({
      ...base,
      schedulingPeriodStartsAt: START.toISOString(),
    }).success,
  ).toBe(true);
  expect(
    checkoutSchema.safeParse({
      ...base,
      schedulingPeriodStartsAt: START.toISOString(),
      schedulingPeriodEndsAt: new Date(START.getTime() - DAY).toISOString(),
    }).success,
  ).toBe(false);
});

// #1766 — the double-buy guard follows the entitlement, not the window.
describe("double-buy guard", () => {
  const checkout = (tx: Tx) =>
    handleMentorshipCheckout(
      tx,
      {
        appointmentType: "MENTORSHIP",
        planId: "plan-1",
        schedulingPeriodStartsAt: START.toISOString(),
      } as unknown as CheckoutInput,
      "learner-profile-1",
      false,
      null,
      "policy-1",
    );

  it("refuses a plan whose first week the expert's hours can't hold at all", async () => {
    mockRoom.weeks = [0, 2];
    try {
      const tx = makeTx();
      const error = await checkout(tx).catch((e: unknown) => e);
      expect(error).toMatchObject({ httpStatus: 409, code: "NOT_PLACEABLE" });
      expect(tx.mentorship.create).not.toHaveBeenCalled();
      expect(isBusinessErrorCode("NOT_PLACEABLE")).toBe(true);
      expect(classifyError(error)).toMatchObject({
        httpStatus: 409,
        errorType: "NOT_PLACEABLE_ERROR",
      });
      // Single hours may still be free, so a two-hour plan names its block.
      await expect(checkout(makeTx([], 2))).rejects.toThrow(
        /no free 2-hour block in the first week/,
      );
    } finally {
      mockRoom.weeks = [2];
    }
  });

  it("refuses a plan when fewer than half of its sessions fit, though the first week has room", async () => {
    mockRoom.weeks = [1, 0];
    try {
      const tx = makeTx();
      await expect(checkout(tx)).rejects.toMatchObject({
        httpStatus: 409,
        code: "NOT_PLACEABLE",
        message: expect.stringMatching(/^Most of this plan's sessions/),
      });
      expect(tx.mentorship.create).not.toHaveBeenCalled();
      // Half of the sessions fit: sold, with the notice at checkout.
      mockRoom.weeks = [2, 0];
      await checkout(makeTx());
    } finally {
      mockRoom.weeks = [2];
    }
  });

  it("refuses with a typed 409 while a live row has sessions left", async () => {
    const tx = makeTx([heldRow(4)]);
    const error = await checkout(tx).catch((e: unknown) => e);

    expect(error).toMatchObject({
      httpStatus: 409,
      code: "MENTORSHIP_ALREADY_ACTIVE",
      message:
        "You already have this plan with 20 sessions left to schedule. Your expert schedules them, and you can buy it again once they are all scheduled.",
    });
    expect(tx.mentorship.create).not.toHaveBeenCalled();
    // The tx catch rethrows any registered code unchanged and the route
    // classifies it to its own status, type and the thrown sentence.
    expect(isBusinessErrorCode("MENTORSHIP_ALREADY_ACTIVE")).toBe(true);
    expect(classifyError(error)).toMatchObject({
      httpStatus: 409,
      errorType: "MENTORSHIP_ALREADY_ACTIVE_ERROR",
      errorMessage:
        "You already have this plan with 20 sessions left to schedule. Your expert schedules them, and you can buy it again once they are all scheduled.",
    });
    // The read drops the window terms: status + plan + buyer only.
    const { where } = (tx.mentorship.findMany as Mock).mock.calls[0][0];
    expect(where.schedulingPeriodStartsAt).toBeUndefined();
    expect(where.OR).toBeUndefined();
    expect(where.status.in).toEqual(["PENDING", "APPROVED"]);
  });

  it("lets a spent plan be bought again (renewal as repurchase)", async () => {
    const tx = makeTx([heldRow(24)]);
    await checkout(tx);
    expect(tx.mentorship.create).toHaveBeenCalledTimes(1);
  });
});
