/**
 * A hand refund that pays a held top-up records which top-up it paid, and a
 * released seat's share counts only what is recorded: an ₹8,000 class seat,
 * 2 of 8 sessions delivered, so ₹6,000 is undelivered.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { HOUR_MS, seedHost } from "./harness";
import { seatClassBuyer, seedClassUnderWay } from "./harness-class-series.vt";
import { refundedPaise, refundOnRows } from "./harness-refunds.vt";
import { opsAdmin, refundDoor } from "./harness-edges.vt";
import { banLearner, sweepOwed } from "./harness-ban";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createRefund: async (params: { amount: number }) => ({
    refundId: `rfnd_dbtier_${randomUUID()}`,
    amount: params.amount,
    currency: "INR",
    status: "SUCCEEDED" as const,
  }),
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  isStreamConfigured: () => false,
}));
vi.mock("../../../lib/stream/event-channel-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/stream/event-channel-service")
  >("../../../lib/stream/event-channel-service")),
  removeUsersFromEventChannel: vi.fn(async function () {
    return { failedUserIds: [] };
  }),
}));

import { POST as issueRefund } from "../../../app/api/admin/refunds/issue/route";
import { readOwedAlreadyHeld } from "../../../lib/backoffice/needs-human";
import { occurrenceRefundKey } from "../../../lib/booking/class-sessions";
import { stampOwedOrHeld } from "../../../lib/payments/operations/refund-owed";
import { SEAT_SHARE_UNRECORDED_PREFIX } from "../../../lib/payments/operations/refund-purpose";
import { handleDisputeUpdated } from "../../../app/api/webhooks/utils";
import { removeAttendeeForConduct } from "../../../lib/booking/conduct-removal";
import { sweepConductRemovalDeadlines } from "../../../lib/support/conduct-removal-case";

const writer = (await vi.importActual<
  typeof import("../../../lib/payments/operations/booking-refund")
>(
  "../../../lib/payments/operations/booking-refund",
)) as typeof import("../../../lib/payments/operations/booking-refund");

const CLASS = { price: 800_000, sessions: 8, delivered: 2 };

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});
// The operator's and the support remedy's refunds go through the real writer; the sweep's drives write rows only.
beforeEach(() => {
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    (input: Parameters<typeof writer.refundBookingPayment>[0]) =>
      input.owedMarker
        ? refundOnRows(input)
        : writer.refundBookingPayment(input),
  );
});

/** A class seat whose host has an earning the top-ups' holds can take. */
async function seat() {
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, CLASS);
  const bought = await seatClassBuyer(cls, CLASS);
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: host.expertProfileId,
      paymentId: bought.paymentId,
      grossAmountPaise: BigInt(CLASS.price),
      platformFeePaise: BigInt(160_000),
      expertSharePaise: BigInt(640_000),
      cycleOrdinal: 0,
      status: "PENDING",
      holdUntilAt: null,
    },
  });
  return { cls, ...bought };
}

/** Voids a past session as an outage and stamps its ₹1,000 owed, or holds it behind the refund already owed. */
async function voidOwed(
  occurrenceId: string,
  paymentId: string,
  daysAgo: number,
) {
  const startsAt = new Date(Date.now() - daysAgo * 86_400_000);
  const voidedAt = new Date(startsAt.getTime() + 86_400_000);
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
      completionStatus: "VOIDED",
      outcome: "PLATFORM_OUTAGE",
      outcomeAt: voidedAt,
      voidedAt,
    },
  });
  await prisma.$transaction((tx) =>
    stampOwedOrHeld(tx, {
      paymentId,
      amountPaise: 100_000,
      key: occurrenceRefundKey(occurrenceId, paymentId),
      reason: "session voided by a platform outage",
    }),
  );
}

/** The held top-up rows Back Office offers on the payment, with their presets. */
const offered = async (paymentId: string) =>
  (await readOwedAlreadyHeld()).flatMap((row) =>
    row.paymentId === paymentId && row.amountPaise !== null && row.holdRef
      ? [{ ref: row.holdRef, amountPaise: row.amountPaise }]
      : [],
  );

/** The operator issues a held top-up row's preset through the issue door. */
const issuePreset = (
  paymentId: string,
  row: { ref: string; amountPaise: number | null },
) =>
  issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        paymentId,
        amountPaise: row.amountPaise,
        paysTopUp: row.ref,
        idempotencyKey: randomUUID(),
        reason: "the held session's top-up",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );

/** An operator's refund through the plain issue door: an amount, no top-up named. */
const plainRefund = (paymentId: string, amountPaise: number) =>
  issueRefund(
    new NextRequest("https://x.test/api/admin/refunds/issue", {
      method: "POST",
      body: JSON.stringify({
        paymentId,
        amountPaise,
        idempotencyKey: randomUUID(),
        reason: "the stuck refund and the top-up",
        confirm: "REFUND",
      }),
    }),
    { params: Promise.resolve({}) },
  );

/** The ops items left for a person to size the released seat's refund. */
const unrecordedShareItems = (paymentId: string) =>
  prisma.systemEvent.findMany({
    where: { correlationId: `${SEAT_SHARE_UNRECORDED_PREFIX}${paymentId}` },
    select: { message: true },
  });

const refundsOf = async (paymentId: string) =>
  (
    await prisma.refund.findMany({
      where: { paymentId, status: { in: ["SUCCEEDED", "PENDING"] } },
      orderBy: { createdAt: "asc" },
      select: { dedupeKey: true, amountPaise: true, metadata: true },
    })
  ).map((r) => ({ ...r, amountPaise: Number(r.amountPaise) }));

describe("a released seat's share counts only the top-up payments its refunds recorded", () => {
  it("session 3's ₹1,000 paid, session 4's held, ₹500 goodwill through the support remedy's door, then a ban: ₹6,500 in all", async () => {
    const { cls, userId, paymentId } = await seat();
    await voidOwed(cls.occurrenceIds[2], paymentId, 16);
    await voidOwed(cls.occurrenceIds[3], paymentId, 15);
    await sweepOwed(paymentId);
    // The support remedy's refund, as `executeApprovedRefund` sends it: it names no session.
    await writer.refundBookingPayment({
      paymentId,
      amountPaise: 50_000,
      reason: "Support remedy SR-1",
      initiatedByUserId: opsAdmin.id,
      dedupeKey: `case-recommendation:${randomUUID()}`,
      keepSeat: true,
      settlesOwedByHand: true,
    });

    const summary = await banLearner(userId);
    expect(summary.failures).toEqual([]);
    await sweepOwed(paymentId);
    await sweepOwed(paymentId);

    expect(
      (await refundsOf(paymentId)).map((r) => [r.dedupeKey, r.amountPaise]),
    ).toEqual([
      [occurrenceRefundKey(cls.occurrenceIds[2], paymentId), 100_000],
      [expect.stringMatching(/^case-recommendation:/), 50_000],
      [expect.stringMatching(/^moderation:/), 500_000],
    ]);
    expect(await refundedPaise(paymentId)).toBe(650_000);
    expect(await unrecordedShareItems(paymentId)).toEqual([]);
    expect(await offered(paymentId)).toEqual([]);
  });

  it("two voided sessions' ₹2,000, one owed and one held behind it, paid by the operator's offered preset before the ban: the preset records the top-up and the share is ₹4,000, ₹6,000 in all", async () => {
    const { cls, userId, paymentId } = await seat();
    await voidOwed(cls.occurrenceIds[2], paymentId, 16);
    await voidOwed(cls.occurrenceIds[3], paymentId, 15);
    const [row] = await offered(paymentId);
    expect(row.amountPaise).toBe(200_000);

    const res = await issuePreset(paymentId, row);
    expect(res.status).toBe(200);
    const [preset] = await refundsOf(paymentId);
    expect(preset.metadata).toMatchObject({
      settledOwed: {
        key: occurrenceRefundKey(cls.occurrenceIds[2], paymentId),
        settledPaise: 100_000,
      },
      paysTopUps: [{ ref: row.ref, paise: 100_000 }],
    });
    expect(await offered(paymentId)).toEqual([]);

    const summary = await banLearner(userId);
    expect(summary.failures).toEqual([]);
    await sweepOwed(paymentId);
    await sweepOwed(paymentId);

    expect((await refundsOf(paymentId)).map((r) => r.amountPaise)).toEqual([
      200_000, 400_000,
    ]);
    expect(await refundedPaise(paymentId)).toBe(600_000);
    expect(await unrecordedShareItems(paymentId)).toEqual([]);
  });
});

describe("a released seat whose payment carries a refund that records no purpose is left to a person", () => {
  /** Session 3's ₹1,000 owed and stuck, session 4's held behind it. */
  async function stuckAndHeld() {
    const bought = await seat();
    await voidOwed(bought.cls.occurrenceIds[2], bought.paymentId, 16);
    await voidOwed(bought.cls.occurrenceIds[3], bought.paymentId, 15);
    return bought;
  }

  it("sessions 3 to 5 voided, B's ₹2,000 preset and then B's stale row again for ₹1,000, then a ban: nothing more is sent and one item carries the facts, ₹3,000 in all", async () => {
    const { cls, userId, paymentId } = await seat();
    await voidOwed(cls.occurrenceIds[2], paymentId, 16);
    await voidOwed(cls.occurrenceIds[3], paymentId, 15);
    await voidOwed(cls.occurrenceIds[4], paymentId, 14);
    const b = (await offered(paymentId)).find((row) =>
      row.ref.includes(cls.occurrenceIds[4]),
    );
    expect(b?.amountPaise).toBe(200_000);
    expect((await issuePreset(paymentId, b!)).status).toBe(200);
    // The queue books the preset's top-up part to B, which it named; A's own row still offers ₹1,000.
    expect((await offered(paymentId)).map((row) => row.ref)).toEqual([
      expect.stringContaining(cls.occurrenceIds[3]),
    ]);
    const stale = { ref: b!.ref, amountPaise: 100_000 };
    expect((await issuePreset(paymentId, stale)).status).toBe(200);
    expect(await refundedPaise(paymentId)).toBe(300_000);

    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepOwed(paymentId);
    await sweepOwed(paymentId);
    await banLearner(userId);
    await sweepOwed(paymentId);

    expect(await refundedPaise(paymentId)).toBe(300_000);
    const items = await unrecordedShareItems(paymentId);
    expect(items).toHaveLength(1);
    expect(items[0].message).toContain("₹2000.00 under ops:");
    expect(items[0].message).toContain("₹1000.00 under ops:");
    expect(items[0].message).toContain("Undelivered when released: ₹6000.00.");
    expect(items[0].message).toContain("Refundable balance: ₹5000.00.");
  });

  it("session 3 stuck and session 4 held, ₹2,000 through the plain refund door, then a ban: nothing more is sent, one item", async () => {
    const { userId, paymentId } = await stuckAndHeld();
    expect((await plainRefund(paymentId, 200_000)).status).toBe(200);

    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepOwed(paymentId);
    await sweepOwed(paymentId);

    expect(await refundedPaise(paymentId)).toBe(200_000);
    expect(await unrecordedShareItems(paymentId)).toHaveLength(1);
  });

  it("the same payment, then a conduct removal that lapses: nothing more is sent, one item", async () => {
    const { cls, userId, paymentId } = await stuckAndHeld();
    expect((await plainRefund(paymentId, 200_000)).status).toBe(200);
    const host = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: cls.appointmentId, role: "EXPERT" },
      select: { userId: true },
    });

    await removeAttendeeForConduct({
      appointmentId: cls.appointmentId,
      targetUserId: userId,
      actorUserId: host.userId,
      reason: "HARASSMENT",
      authorizeTx: async () => true,
      note: "Abusive messages in chat",
    });
    const errors: string[] = [];
    await sweepConductRemovalDeadlines({
      limit: 50,
      now: new Date(Date.now() + 73 * HOUR_MS),
      errors,
    });
    expect(errors).toEqual([]);
    await sweepOwed(paymentId);

    expect(await refundedPaise(paymentId)).toBe(200_000);
    expect(await unrecordedShareItems(paymentId)).toHaveLength(1);
  });

  it("the same payment, then a dispute lost with ₹1,000 taken: the verdict ends the seat, sends nothing more, one item with the bank's figure", async () => {
    const { paymentId } = await stuckAndHeld();
    expect((await plainRefund(paymentId, 200_000)).status).toBe(200);
    const dispute = await prisma.dispute.create({
      data: {
        paymentId,
        amountPaise: BigInt(CLASS.price),
        reason: "fraud",
        status: "NEEDS_RESPONSE",
        disputeId: `disp_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });

    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, 100_000);
    await handleDisputeUpdated(dispute.disputeId, "lost", null, null, 100_000);
    await sweepOwed(paymentId);

    expect(await refundedPaise(paymentId)).toBe(200_000);
    expect(
      await prisma.appointmentParticipant.findFirstOrThrow({
        where: { paymentId },
        select: { status: true },
      }),
    ).toEqual({ status: "CANCELLED" });
    const items = await unrecordedShareItems(paymentId);
    expect(items).toHaveLength(1);
    expect(items[0].message).toContain("The bank took ₹1000.00 on a dispute.");
  });

  it("a ban with nothing else on the payment stays automatic: ₹6,000", async () => {
    const { userId, paymentId } = await seat();
    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepOwed(paymentId);

    expect(await refundedPaise(paymentId)).toBe(600_000);
    expect(await unrecordedShareItems(paymentId)).toEqual([]);
  });

  it("session 3's ₹1,000 owed and not yet sent, then a ban, stays automatic: ₹1,000 sent, the ₹5,000 share held behind it and offered whole", async () => {
    const { cls, userId, paymentId } = await seat();
    await voidOwed(cls.occurrenceIds[2], paymentId, 16);
    expect((await banLearner(userId)).failures).toEqual([]);
    await sweepOwed(paymentId);
    const [share] = await offered(paymentId);
    expect(share.amountPaise).toBe(500_000);
    expect((await issuePreset(paymentId, share)).status).toBe(200);
    await sweepOwed(paymentId);

    expect((await refundsOf(paymentId)).map((r) => r.amountPaise)).toEqual([
      100_000, 500_000,
    ]);
    expect(await unrecordedShareItems(paymentId)).toEqual([]);
  });
});
