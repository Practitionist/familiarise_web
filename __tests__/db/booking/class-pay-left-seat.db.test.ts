/**
 * A learner left a class that runs on, on real Postgres. The organisation's share of their seat is paid after their own
 * sessions, and waits while one of those has no verdict or no refund yet. A seat that waits does not keep the
 * release job from the classes behind it.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import prisma from "../../../lib/prisma";
import {
  dateEndedClassSeats,
  UNDATED_ENDED_ORG_SEAT_WHERE,
  UNDATED_ENDED_SEAT_WHERE,
} from "../../../lib/payments/payouts/class-seat-pay";
import { releaseSponsorTrustPark } from "../../../lib/payments/payouts/trust-park";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { seedHost } from "./harness";
import { banLearner, sweepOwed } from "./harness-ban";
import {
  accrue,
  classWithSeat,
  type ClassWithSeat,
  expertRows,
  ORG_HOLD_MS,
  orgRow,
  realRefundsEachTest,
  ruled,
  rulesHeld,
  soloClassWithSeat,
} from "./harness-class-pay";
import { refundDoor } from "./harness-edges";
import { sessionHeldDaysAgo } from "./harness-release-doors";
import { refundedPaise } from "./harness-refunds";
import { leaveAsShown } from "./harness-seat-leave";
import { openHostVoid, windowCloses } from "./harness-verdicts";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

realRefundsEachTest();

const leaves = async (w: ClassWithSeat) => {
  await leaveAsShown({
    kind: "class",
    eventId: w.cls.classId,
    userId: w.seat.userId,
  });
  await sweepOwed(w.seat.paymentId);
};

/** Session 1 of four was held and its learner left; the other three are ahead and refunded. */
async function leftAfterOne() {
  const w = await classWithSeat();
  await accrue(w.seat.paymentId);
  await rulesHeld(w.cls, 1);
  await leaves(w);
  return w;
}

/** The organisation's share a week on: its date has passed. */
const aWeekLater = (w: ClassWithSeat) =>
  prisma.organizationEarnings.updateMany({
    where: { paymentId: w.seat.paymentId, holdUntilAt: { not: null } },
    data: { holdUntilAt: new Date(Date.now() - 60_000) },
  });

it("the organisation's share of the one session held is released seven days after the job finds the seat gone, with three sessions still ahead", async () => {
  const w = await leftAfterOne();
  const before = Date.now();
  await releaseEarningsFromHold();
  const dated = await orgRow(w.seat.paymentId);
  expect(dated.status).toBe("PENDING");
  expect(dated.holdUntilAt!.getTime()).toBeGreaterThanOrEqual(
    before + ORG_HOLD_MS,
  );

  await aWeekLater(w);
  await releaseEarningsFromHold();

  expect((await orgRow(w.seat.paymentId)).status).toBe("READY");
  expect(
    await prisma.appointmentOccurrence.count({
      where: {
        appointmentId: w.cls.appointmentId,
        completionStatus: "SCHEDULED",
      },
    }),
  ).toBe(3);
});

it.each([
  ["left", leaves, "READY"],
  ["stays", async () => undefined, "PENDING"],
])(
  "the sponsor's trust release gives the same answer for a learner who %s",
  async (_label, door, status) => {
    const w = await classWithSeat();
    await accrue(w.seat.paymentId);
    await rulesHeld(w.cls, 1);
    await door(w);
    await prisma.payment.update({
      where: { id: w.seat.paymentId },
      data: { organizationId: w.orgId },
    });
    await prisma.organizationEarnings.updateMany({
      where: { paymentId: w.seat.paymentId },
      data: {
        status: "PENDING_TRUST",
        holdUntilAt: new Date(Date.now() - 60_000),
      },
    });

    await prisma.$transaction((tx) => releaseSponsorTrustPark(tx, w.orgId));

    expect((await orgRow(w.seat.paymentId)).status).toBe(status);
  },
);

it("their own session ruled not held after they left takes the released share back, and the learner's refund ends it", async () => {
  const w = await leftAfterOne();
  await releaseEarningsFromHold();
  await aWeekLater(w);
  await releaseEarningsFromHold();

  await ruled(w.cls, 1, "CUT_SHORT");
  await releaseEarningsFromHold();
  expect(await orgRow(w.seat.paymentId)).toMatchObject({
    status: "PENDING",
    holdUntilAt: null,
  });

  // The ruling owes the learner their ₹1,500, so it stands, and the refund takes the share with it.
  await expect(ruled(w.cls, 1, "HELD")).rejects.toMatchObject({
    code: "OUTCOME_SETTLED",
  });
  await sweepOwed(w.seat.paymentId);
  expect((await orgRow(w.seat.paymentId)).status).toBe("REFUNDED");
});

it("their own session with no verdict yet keeps the share without a date", async () => {
  const w = await classWithSeat();
  await accrue(w.seat.paymentId);
  // Session 1 ended yesterday; the job that judges it has not run.
  await sessionHeldDaysAgo(w.cls.occurrenceIds[0], 1);
  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[0] },
    data: { completionStatus: "SCHEDULED" },
  });
  await leaves(w);
  expect((await dateEndedClassSeats(new Date())).errors).toEqual([]);
  expect((await orgRow(w.seat.paymentId)).holdUntilAt).toBeNull();

  await prisma.appointmentOccurrence.update({
    where: { id: w.cls.occurrenceIds[0] },
    data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
  });
  await ruled(w.cls, 1, "HELD");
  expect((await orgRow(w.seat.paymentId)).holdUntilAt).not.toBeNull();
});

describe("a learner banned over an absence nobody confirmed yet, one ₹1,500 session of theirs held", () => {
  /** Each standing share: what is left of it, and whether it has a date. */
  const pay = async (w: ClassWithSeat) => {
    const experts = await expertRows(w.seat.paymentId);
    const org = await orgRow(w.seat.paymentId);
    return {
      expert: experts
        .filter((r) => r.status !== "REFUNDED")
        .map((r) => [
          Number(r.expertSharePaise) - Number(r.refundedSharePaise),
          r.holdUntilAt !== null,
        ]),
      org: [
        Number(org.orgSharePaise) - Number(org.refundedAmountPaise),
        org.holdUntilAt !== null,
      ],
    };
  };

  async function banned(judged: "open" | "confirmed") {
    const w = await classWithSeat({ price: 600_000 });
    await accrue(w.seat.paymentId);
    await rulesHeld(w.cls, 1);
    const absent = w.cls.occurrenceIds[1];
    await sessionHeldDaysAgo(absent, 1);
    await openHostVoid(absent, w.seat.userId);
    if (judged === "confirmed") await windowCloses(absent);
    expect((await banLearner(w.seat.userId)).failures).toEqual([]);
    await sweepOwed(w.seat.paymentId);
    await releaseEarningsFromHold();
    return { w, absent };
  }

  it("neither the expert's ₹900 nor the organisation's share is dated while the result is open, and the confirmation refunds the session once", async () => {
    const { w, absent } = await banned("open");
    expect(await refundedPaise(w.seat.paymentId)).toBe(300_000);
    expect(await pay(w)).toEqual({
      expert: [
        [90_000, true],
        [90_000, false],
      ],
      org: [90_000, false],
    });

    await windowCloses(absent);
    for (let run = 0; run < 2; run += 1) {
      await sweepOwed(w.seat.paymentId);
      await releaseEarningsFromHold();
    }
    expect(await refundedPaise(w.seat.paymentId)).toBe(450_000);
    expect(await pay(w)).toEqual({
      expert: [[90_000, true]],
      org: [45_000, true],
    });
  });

  it("the absence's share stays undated when the job runs before the ban's refund is sent, on an expert's own class", async () => {
    const w = await soloClassWithSeat(await seedHost());
    await rulesHeld(w.cls, 1);
    const absent = w.cls.occurrenceIds[1];
    await sessionHeldDaysAgo(absent, 1);
    await openHostVoid(absent, w.seat.userId);
    refundDoor.refundBookingPayment.mockRejectedValueOnce(
      new Error("the gateway is down"),
    );
    await banLearner(w.seat.userId);
    const standing = async () =>
      (await expertRows(w.seat.paymentId))
        .filter((r) => r.status !== "REFUNDED")
        .map((r) => r.holdUntilAt !== null);

    await releaseEarningsFromHold();
    expect(await standing()).toHaveLength(4);
    await prisma.payment.update({
      where: { id: w.seat.paymentId },
      data: { refundOwedNextAt: null },
    });
    await sweepOwed(w.seat.paymentId);
    await releaseEarningsFromHold();

    expect(await standing()).toEqual([true, false]);
  });

  it("both shares are dated once it is ruled held", async () => {
    const { w } = await banned("open");
    await ruled(w.cls, 2, "HELD");
    await releaseEarningsFromHold();
    expect(await refundedPaise(w.seat.paymentId)).toBe(300_000);
    expect(await pay(w)).toEqual({
      expert: [
        [90_000, true],
        [90_000, true],
      ],
      org: [90_000, true],
    });
  });

  it("an absence confirmed before the ban is in the ban's refund, so the held session's shares wait for nothing", async () => {
    const { w } = await banned("confirmed");
    expect(await refundedPaise(w.seat.paymentId)).toBe(450_000);
    expect(await pay(w)).toEqual({
      expert: [[90_000, true]],
      org: [45_000, true],
    });
  });
});

it("a seat that waits for its refund does not keep the job from a later class", async () => {
  const waiting = await leftAfterOne();
  await ruled(waiting.cls, 1, "CUT_SHORT");
  const later = await leftAfterOne();

  const select = { payment: { select: { appointmentId: true } } };
  const undated = [
    ...(await prisma.expertEarnings.findMany({
      where: UNDATED_ENDED_SEAT_WHERE,
      select,
    })),
    ...(await prisma.organizationEarnings.findMany({
      where: UNDATED_ENDED_ORG_SEAT_WHERE,
      select,
    })),
  ];
  const classes = new Set(undated.map((r) => r.payment.appointmentId));
  expect(classes).toContain(waiting.cls.appointmentId);
  expect(classes).toContain(later.cls.appointmentId);

  // One class a run: as many runs as there are classes reach the last of them, and one starts over.
  for (let run = 0; run <= classes.size; run += 1) {
    await releaseEarningsFromHold({ limit: 1 });
  }

  expect((await orgRow(later.seat.paymentId)).holdUntilAt).not.toBeNull();
  expect((await orgRow(waiting.seat.paymentId)).holdUntilAt).toBeNull();
  expect((await expertRows(waiting.seat.paymentId))[0].holdUntilAt).toBeNull();
});
