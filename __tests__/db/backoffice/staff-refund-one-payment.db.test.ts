/**
 * ₹5,000 on one payment holds across staff members and across doors, on real Postgres through the real doors: two
 * members deciding at once cannot both pass, and each door counts what the others committed but no job has sent.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { RefundPurpose } from "@prisma/client";
import prisma from "../../../lib/prisma";
import * as bookingRefund from "../../../lib/payments/operations/booking-refund";
import { platformCancelCharges } from "../../../lib/booking/platform-cancel";
import { lockStaffRefunds } from "../../../lib/support/money-policy";
import { performCaseAction } from "../../../lib/support/case-actions";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";
import { caseVersion, rowId, seedCase, seedUser } from "../seed";
import { opsAdmin } from "../booking/harness-edges";
import { HOUR_MS, seedHost } from "../booking/harness";
import {
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { payInCredit, seedLivePlan } from "../booking/harness-plan-sessions";
import { refundedPaise, refundOnRows } from "../booking/harness-refunds";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/backoffice/maintenance-gate", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyDoorsOpenMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { runPlatformCancel } from "../../../app/api/staff/appointments/platform-cancel";
import { POST as setOutcomeDoor } from "../../../app/api/admin/sessions/[occurrenceId]/outcome/route";
import { POST as confirmDoor } from "../../../app/api/admin/sessions/[occurrenceId]/confirm/route";
import { POST as cancelSessionDoor } from "../../../app/api/admin/class-series/[classId]/cancel-session/route";
import { reviewSupportRefundDoor } from "../../../lib/support/refund-door";

const DAY_MS = 24 * HOUR_MS;
const REASON = "Checked with both sides";

const post = (body: object) =>
  new NextRequest("https://db-tier.invalid/api", {
    method: "POST",
    body: JSON.stringify({ reason: REASON, ...body }),
  });
const answerOf = async (response: Promise<Response>) => {
  const res = await response;
  return {
    status: res.status,
    code: ((await res.json()) as { code?: string }).code,
  };
};
const PASSED = { status: 200, code: undefined };
const refused = (code: string, status = 403) => ({ status, code });

let staff: { userId: string }[] = [];
/** The door reads its operator as it is called, so two calls in one tick act as two people. */
const as = (member: number) =>
  Object.assign(opsAdmin, { id: staff[member].userId, role: "STAFF" });

beforeEach(async () => {
  staff = [await seedUser("STAFF"), await seedUser("STAFF")];
  as(0);
  // The real door stores the refund on its recommendation in the same write.
  vi.mocked(bookingRefund.refundBookingPayment).mockImplementation((async (
    args: Parameters<typeof refundOnRows>[0] & {
      supportRecommendationId?: string;
    },
  ) => {
    const refund = await refundOnRows(args);
    if (args.supportRecommendationId) {
      await prisma.supportFinancialRecommendation.update({
        where: { id: args.supportRecommendationId },
        data: { refundId: refund.refundId },
      });
    }
    return refund;
  }) as never);
});

/** A class of eight sessions, two delivered, with one seat; each session is `share` of its price. */
async function classAt(share: number) {
  const shape = { price: 8 * share, sessions: 8, delivered: 2 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  return { ...cls, ...(await seatClassBuyer(cls, shape)) };
}
type Seat = Awaited<ReturnType<typeof classAt>>;
const cancelSession = (cls: Seat, index: number) =>
  answerOf(
    cancelSessionDoor(
      post({ occurrenceId: cls.occurrenceIds[index], confirm: "CANCEL" }),
      { params: Promise.resolve({ classId: cls.classId }) },
    ),
  );
const expertAbsent = (occurrenceId: string) =>
  answerOf(
    setOutcomeDoor(post({ outcome: "HOST_ABSENT", confirm: "REFUND" }), {
      params: Promise.resolve({ occurrenceId }),
    }),
  );

/** A plan of two sessions, both held, at `share` each. */
async function planAt(share: number) {
  const past = (days: number) => new Date(Date.now() - days * DAY_MS);
  const plan = await seedLivePlan([past(9), past(2)], 2 * share);
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { completionStatus: "COMPLETED" },
  });
  return { ...plan, userId: plan.learner.userId };
}

/** A recommendation awaiting review on the buyer's own case, and its approval as the current operator sends it. */
async function supportRefund(
  payer: { userId: string; paymentId: string },
  amountPaise: number,
  purpose?: RefundPurpose,
) {
  const supportCase = await seedCase(payer.userId, {
    category: "PAYMENT_ISSUE",
    subjects: [
      { subjectType: "PAYMENT", subjectId: payer.paymentId, isPrimary: true },
    ],
  });
  const recommendationId = rowId(
    await performCaseAction(
      supportCase.id,
      { userId: opsAdmin.id, role: "STAFF" },
      {
        action: "RECOMMEND_REFUND",
        clientActionId: randomUUID(),
        expectedUpdatedAt: await caseVersion(supportCase.id),
        paymentId: payer.paymentId,
        amountPaise,
        reason: "The session dropped halfway",
        releasesSeat: false,
        ...(purpose ? { purpose } : {}),
      },
    ),
  );
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: payer.paymentId },
    select: { amountPaise: true },
  });
  const body = {
    action: "REVIEW_REFUND",
    clientActionId: randomUUID(),
    expectedUpdatedAt: await caseVersion(supportCase.id),
    recommendationId,
    approve: true,
    expectedRefundablePaise:
      Number(payment.amountPaise) - (await refundedPaise(payer.paymentId)),
  };
  return () =>
    answerOf(
      reviewSupportRefundDoor(post(body), {
        params: Promise.resolve({ caseId: supportCase.id }),
      }),
    );
}

/** The 14-day job, once a cancelled class session's make-up window is over. */
async function settle(occurrenceId: string) {
  await prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: { hostCancelledAt: new Date(Date.now() - 15 * DAY_MS) },
  });
  await settleCancelledSessionForOne(occurrenceId);
}

describe("two staff members at once", () => {
  /** Exactly one passed; the other was told to wait or to ask an admin. */
  const expectOneOf = (answers: { status: number; code?: string }[]) => {
    expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
    expect(["BOOKING_REFUND_IN_PROGRESS", "ADMIN_REQUIRED"]).toContain(
      answers.find((a) => a.status !== 200)?.code,
    );
  };

  it("cannot cancel two sessions of a class that together pass ₹5,000 on one payment", async () => {
    const cls = await classAt(300_000);
    const first = cancelSession(cls, 2);
    as(1);
    expectOneOf(await Promise.all([first, cancelSession(cls, 3)]));
    expect(
      await prisma.appointmentOccurrence.count({
        where: {
          appointmentId: cls.appointmentId,
          hostCancelledAt: { not: null },
        },
      }),
    ).toBe(1);
    // Asked again once the first is stored, the second is an admin's to decide.
    const left = await prisma.appointmentOccurrence.findFirstOrThrow({
      where: {
        id: { in: cls.occurrenceIds.slice(2, 4) },
        hostCancelledAt: null,
      },
    });
    await vi.waitFor(async () =>
      expect(
        await cancelSession(cls, cls.occurrenceIds.indexOf(left.id)),
      ).toEqual(refused("ADMIN_REQUIRED")),
    );
  });

  it("cannot void two sessions of a plan that together pass ₹5,000", async () => {
    const plan = await planAt(300_000);
    const first = expertAbsent(plan.occurrenceIds[0]);
    as(1);
    expectOneOf(
      await Promise.all([first, expertAbsent(plan.occurrenceIds[1])]),
    );
  });

  it("cannot cancel a session and approve a support refund that together pass ₹5,000", async () => {
    const cls = await classAt(300_000);
    const approve = await supportRefund(cls, 300_000);
    const first = cancelSession(cls, 2);
    as(1);
    expectOneOf(await Promise.all([first, approve()]));
  });

  it("every door waits its turn on the booking, with nothing written", async () => {
    const cls = await classAt(100_000);
    const approve = await supportRefund(cls, 100_000);
    const [held] = cls.occurrenceIds;
    const release = await lockStaffRefunds(
      { userId: staff[1].userId, role: "STAFF" },
      cls.appointmentId,
    );
    const busy = refused("BOOKING_REFUND_IN_PROGRESS", 409);

    expect(await cancelSession(cls, 2)).toEqual(busy);
    expect(await expertAbsent(held)).toEqual(busy);
    expect(
      await answerOf(
        confirmDoor(post({ outcome: "HOST_ABSENT", confirm: "REFUND" }), {
          params: Promise.resolve({ occurrenceId: held }),
        }),
      ),
    ).toEqual(busy);
    expect(await approve()).toEqual(busy);
    await expect(
      runPlatformCancel(
        cls.appointmentId,
        { expectedRefundPaise: 0 },
        {
          actor: { userId: staff[0].userId, role: "STAFF" },
          opsActionId: randomUUID(),
          recordIntent: async () => undefined,
        },
      ),
    ).rejects.toMatchObject({ code: "BOOKING_REFUND_IN_PROGRESS" });
    expect(
      await prisma.appointmentOccurrence.count({
        where: { appointmentId: cls.appointmentId, outcomeAt: { not: null } },
      }),
    ).toBe(0);

    await release();
    // A refused door kept no lock of its own.
    expect(await cancelSession(cls, 2)).toEqual(PASSED);
  });
});

describe("what one door committed counts at the next, once", () => {
  it("a cancelled session not refunded yet, then a support refund", async () => {
    const cls = await classAt(300_000);
    expect(await cancelSession(cls, 2)).toEqual(PASSED);
    as(1);
    expect(await (await supportRefund(cls, 200_001))()).toEqual(
      refused("ADMIN_REQUIRED"),
    );
    expect(await refundedPaise(cls.paymentId)).toBe(0);
    const other = await classAt(300_000);
    expect(await cancelSession(other, 2)).toEqual(PASSED);
    as(0);
    expect(await (await supportRefund(other, 200_000))()).toEqual(PASSED);
  });

  it("a support refund, then a cancelled session", async () => {
    const cls = await classAt(300_000);
    expect(await (await supportRefund(cls, 200_001))()).toEqual(PASSED);
    as(1);
    expect(await cancelSession(cls, 2)).toEqual(refused("ADMIN_REQUIRED"));
    const other = await classAt(300_000);
    expect(await (await supportRefund(other, 200_000))()).toEqual(PASSED);
    as(0);
    expect(await cancelSession(other, 2)).toEqual(PASSED);
  });

  it("a session's refund the job has sent is no longer counted as still to send", async () => {
    const cls = await classAt(300_000);
    expect(await cancelSession(cls, 2)).toEqual(PASSED);
    await settle(cls.occurrenceIds[2]);
    expect(await refundedPaise(cls.paymentId)).toBe(300_000);
    as(1);
    expect(await (await supportRefund(cls, 200_000))()).toEqual(PASSED);
    expect(await refundedPaise(cls.paymentId)).toBe(500_000);
  });

  it("a plan's end takes part of what is owed off its own refund, but never goodwill", async () => {
    const plan = await planAt(300_000);
    expect(await expertAbsent(plan.occurrenceIds[0])).toEqual(PASSED);
    as(1);
    expect(await (await supportRefund(plan, 300_000, "GOODWILL"))()).toEqual(
      refused("ADMIN_REQUIRED"),
    );
    const other = await planAt(300_000);
    expect(await expertAbsent(other.occurrenceIds[0])).toEqual(PASSED);
    expect(
      await (
        await supportRefund(other, 300_000, "PART_OF_OWED")
      )(),
    ).toEqual(PASSED);
  });

  it("a platform cancel of a class pays the missed sessions itself, so together they are what was paid", async () => {
    const cls = await classAt(50_000);
    expect(await cancelSession(cls, 2)).toEqual(PASSED);
    // Two of the eight were held, so six come back, the cancelled one among them.
    expect(
      await platformCancelCharges(cls.appointmentId, {
        expectedRefundPaise: 0,
      }),
    ).toEqual([{ paymentId: cls.paymentId, newPaise: 300_000, priorPaise: 0 }]);
  });

  it("a platform cancel counts what an earlier decision still owes beyond the cancel's own refund", async () => {
    const plan = await planAt(300_000);
    expect(await expertAbsent(plan.occurrenceIds[0])).toEqual(PASSED);
    expect(
      await platformCancelCharges(plan.appointmentId, {
        expectedRefundPaise: 100_000,
      }),
    ).toEqual([
      { paymentId: plan.paymentId, newPaise: 100_000, priorPaise: 200_000 },
    ]);
  });
});

describe("a plan's session is priced as the plan's end would refund it", () => {
  it("less what was already given back towards it", async () => {
    const plan = await planAt(300_000);
    await prisma.payment.findUniqueOrThrow({ where: { id: plan.paymentId } });
    await refundOnRows({ paymentId: plan.paymentId, amountPaise: 250_000 });
    expect(await expertAbsent(plan.occurrenceIds[0])).toEqual(PASSED);
    const [row] = await prisma.opsActionLog.findMany({
      where: { actorUserId: staff[0].userId },
    });
    expect(row.after).toMatchObject({ reservedPaise: 50_000 });
  });

  it("paid in credit: nothing while another session stands, for a person returns part of it; all of it for the last", async () => {
    const plan = await planAt(300_000);
    await payInCredit(plan);
    expect(await expertAbsent(plan.occurrenceIds[0])).toEqual(PASSED);
    expect(await expertAbsent(plan.occurrenceIds[1])).toEqual(
      refused("ADMIN_REQUIRED"),
    );
  });
});
