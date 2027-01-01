/** @vitest-environment node */
/** A booking its member pays whole, refunded by a person, by two doors at once, or after its charge lapsed: once, and in the member's money. */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  cancelAs,
  CHARGE,
  DOORS,
  expertOf,
  KINDS,
  learnerOf,
  moveFirst,
  PAY,
  type PaidWhole,
  platformCancel,
  postCancel,
  PRICE,
  refundRows,
  stateOf,
} from "./harness-member-paid";
import { readPaymentDetail } from "../../../lib/backoffice/payment-detail-read";
import { removeWithinStaffLimit } from "../../../lib/backoffice/seat-removal-limit";
import { assertRefundDoorOpen } from "../../../lib/backoffice/refund-eligibility";
import {
  ladderOverrideAmount,
  refundablePaymentPaise,
} from "../../../lib/backoffice/refund-doors";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { driveRefundOwed } from "../../../lib/payments/operations/refund-owed";
import prisma from "../../../lib/prisma";
import {
  performCaseAction,
  quoteCaseRefund,
} from "../../../lib/support/case-actions";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { sweepOwed } from "../booking/harness-ban";
import { shownCancelBody } from "../booking/harness-cancel-quote";
import { sessionUser } from "../booking/harness-session";
import { caseVersion, rowId, seedCase, seedUser } from "../seed";
import { booksOf, checkOf, fail, pay } from "./harness-member-charge";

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
runAsRegisteredPlatform();

const HALF = CHARGE / 2;
const ENDED = {
  memberBack: CHARGE,
  stillAsked: [],
  told: 0,
  pay: 0,
  used: 0,
  past: 0,
  booking: 0,
  owed: null,
  findings: [],
};
const UNTOUCHED = { ...ENDED, memberBack: 0, pay: PAY, used: 1, past: 1 };

type Role = "STAFF" | "ADMIN";
let operator: { userId: string; role: Role };
const as = async (role: Role) => {
  const { userId } = await seedUser(role);
  operator = { userId, role };
};
beforeEach(() => as("STAFF"));

/** A person's refund of what the member paid, as the admin door sends it. */
const byHand = (
  c: Pick<PaidWhole, "parentId">,
  amountPaise: number,
  more: Partial<Parameters<typeof refundBookingPayment>[0]> = {},
) =>
  refundBookingPayment({
    paymentId: c.parentId,
    amountPaise,
    reason: "ops refund: sound was bad",
    initiatedByUserId: operator.userId,
    dedupeKey: `ops:${randomUUID()}`,
    keepSeatIfPartial: true,
    settlesOwedByHand: true,
    ...more,
  });

/** Support recommends a refund on the booking's case; `approve` sends it. */
async function recommended(c: PaidWhole, amountPaise: number) {
  const { id: caseId } = await seedCase(c.userId, {
    category: "PAYMENT_ISSUE",
    organizationId: c.orgId,
    subjects: [
      { subjectType: "PAYMENT", subjectId: c.parentId, isPrimary: true },
    ],
  });
  const recommendationId = rowId(
    await performCaseAction(caseId, operator, {
      action: "RECOMMEND_REFUND",
      clientActionId: randomUUID(),
      expectedUpdatedAt: await caseVersion(caseId),
      paymentId: c.parentId,
      reason: "The sound was bad",
      releasesSeat: false,
      amountPaise,
    }),
  );
  const row = await prisma.supportFinancialRecommendation.findUniqueOrThrow({
    where: { id: recommendationId },
  });
  const quote = () =>
    prisma.$transaction((tx) => quoteCaseRefund(tx, caseId, row));
  return {
    quote,
    approve: async () =>
      performCaseAction(caseId, operator, {
        action: "REVIEW_REFUND",
        clientActionId: randomUUID(),
        expectedUpdatedAt: await caseVersion(caseId),
        recommendationId,
        approve: true,
        reason: "Checked with both sides",
        expectedRefundablePaise: (await quote()).refundablePaise,
      }),
  };
}

describe("a person refunds it", () => {
  it("in part: every side gives back that share of what the member paid", async () => {
    const c = await KINDS.consultation(true);
    const { quote, approve } = await recommended(c, HALF);
    expect(await quote()).toMatchObject({
      refundablePaise: CHARGE,
      committedPaise: 0,
      memberCharges: [],
      blocked: null,
    });
    await approve();
    expect(await stateOf(c)).toEqual({
      ...UNTOUCHED,
      memberBack: HALF,
      pay: PAY / 2,
    });
    expect(await refundRows(c)).toMatchObject([
      { metadata: { memberPaid: { pricePaise: PRICE / 2, askedPaise: HALF } } },
    ]);
  });
  it("in full: the booking ends, as any refund of everything does", async () => {
    const c = await KINDS.consultation(true);
    await (await recommended(c, CHARGE)).approve();
    expect(await stateOf(c)).toEqual(ENDED);
    const { consultation } = await prisma.appointment.findUniqueOrThrow({
      where: { id: c.appointmentId },
      select: { consultation: { select: { status: true } } },
    });
    expect(consultation?.status).toBe("CANCELLED");
    expect(
      await prisma.notificationOutbox.count({
        where: {
          entityRef: `refund:${(await refundRows(c))[0].id}`,
          recipients: { has: c.userId },
        },
      }),
    ).toBe(1);
  });
  it("in odd amounts: to the paisa, and the last of it ends the booking", async () => {
    const c = await KINDS.webinar(true);
    for (const paise of [1, 33_333, 100]) {
      const sent = await byHand(c, paise);
      expect(sent.amountRefundedPaise).toBe(paise);
      await sweepOwed(c.sideId);
    }
    expect((await stateOf(c)).memberBack).toBe(33_434);
    expect(await refundablePaymentPaise(c.parentId)).toBe(CHARGE - 33_434);
    await byHand(c, CHARGE - 33_434);
    expect(await stateOf(c)).toEqual(ENDED);
  });
  it("twice before the first is sent: one refund of both, a goodwill one goes out first, and never more than is left", async () => {
    const c = await KINDS.consultation(true);
    await byHand(c, 10_000);
    expect(await refundablePaymentPaise(c.parentId)).toBe(CHARGE - 10_000);
    await byHand(c, 5_000);
    await expect(byHand(c, CHARGE)).rejects.toMatchObject({
      code: "AMOUNT_EXCEEDS_REFUNDABLE",
    });
    expect((await stateOf(c)).memberBack).toBe(15_000);
    expect(await prisma.refund.count({ where: { paymentId: c.sideId } })).toBe(
      1,
    );
    await byHand(c, 1_000, { purpose: "GOODWILL" });
    await expect(byHand(c, 1_000)).rejects.toMatchObject({
      code: "REFUND_IN_PROGRESS",
    });
    expect((await stateOf(c)).memberBack).toBe(16_000);
  });
  it("as goodwill: only money, and a later cancel still gives back its whole share", async () => {
    const c = await KINDS.consultation(true);
    await byHand(c, 10_000, { purpose: "GOODWILL" });
    expect(await stateOf(c)).toEqual({ ...UNTOUCHED, memberBack: 10_000 });
    expect(await refundRows(c)).toMatchObject([{ purpose: "GOODWILL" }]);
    await moveFirst(c, 10);
    expect(await cancelAs(c, learnerOf(c))).toMatchObject({ back: HALF });
    expect(await stateOf(c)).toEqual({
      ...UNTOUCHED,
      memberBack: 10_000 + HALF,
      pay: PAY / 2,
    });
  });
  it("has nothing to refund while the member has not paid", async () => {
    const c = await KINDS.consultation(false);
    await expect(recommended(c, 100)).rejects.toMatchObject({
      code: "MEMBER_NOT_PAID",
    });
    await expect(
      assertRefundDoorOpen(c.parentId, `ops:${randomUUID()}`),
    ).rejects.toMatchObject({ code: "MEMBER_NOT_PAID" });
  });
  it("the payment's page hands the dialog the member's own payment, paid or not", async () => {
    const paid = await KINDS.consultation(true);
    expect(await readPaymentDetail(paid.parentId)).toMatchObject({
      amountPaise: 0,
      memberPays: { amountPaise: CHARGE, refunds: [], awaitsMember: false },
    });
    const unpaid = await KINDS.consultation(false);
    expect(await readPaymentDetail(unpaid.parentId)).toMatchObject({
      memberPays: { amountPaise: 0, awaitsMember: true },
    });
    expect(await readPaymentDetail(paid.sideId)).toMatchObject({
      amountPaise: CHARGE,
      memberPays: null,
    });
  });
  it("by a percentage: the tier's share of the member's money", async () => {
    const c = await KINDS.consultation(true);
    expect(await ladderOverrideAmount(c.parentId, 50)).toEqual({
      amountPaise: HALF,
      proratedBasePaise: CHARGE,
    });
  });

  /** A webinar seat whose member paid just under or just over ₹5,000.00. */
  const priced = { under: 379_000, over: 379_010 };
  it.each(["under", "over"] as const)(
    "₹5,000.00 is a staff member's limit on what the member gets back: %s it",
    async (of) => {
      const c = await KINDS.webinar(true, "INVOICE", priced[of]);
      const { approve } = await recommended(c, c.chargePaise);
      const cancel = () => platformCancel(c, operator.role);
      const remove = () =>
        removeWithinStaffLimit(
          operator,
          { webinarId: c.eventId },
          (authorizeRefund) =>
            leaveEventSeat({
              kind: "webinar",
              eventId: c.eventId,
              userId: c.userId,
              actorUserId: operator.userId,
              isSelfLeave: false,
              authorizeRefund,
            }),
        );
      if (of === "over") {
        for (const door of [approve, cancel, remove]) {
          await expect(door()).rejects.toMatchObject({
            code: "ADMIN_REQUIRED",
          });
        }
        expect(await stateOf(c)).toMatchObject({ memberBack: 0, used: 1 });
        await as("ADMIN");
      }
      await approve();
      expect(await stateOf(c)).toMatchObject({ memberBack: c.chargePaise });
    },
  );
  it("the limit judges our cancel on the member's payment", async () => {
    const c = await KINDS.webinar(true);
    const { charges } = await platformCancel(c);
    expect(charges).toContainEqual({
      paymentId: c.sideId,
      newPaise: CHARGE,
      priorPaise: 0,
    });
    expect(charges.reduce((sum, charge) => sum + charge.newPaise, 0)).toBe(
      CHARGE,
    );
  });
});

describe("exactly once", () => {
  it("a retry under the same key, and jobs that run twice, answer the first refund", async () => {
    const c = await KINDS.consultation(true);
    const dedupeKey = `ops:${randomUUID()}`;
    const first = await byHand(c, HALF, { dedupeKey });
    const settled = await stateOf(c);
    const again = await byHand(c, HALF, { dedupeKey });
    expect(again).toMatchObject({
      refundId: first.refundId,
      amountRefundedPaise: HALF,
    });
    await expect(byHand(c, HALF + 1, { dedupeKey })).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
    expect(await stateOf(c)).toEqual(settled);
    expect(settled.memberBack).toBe(HALF);
  });
  it("two runs of one owed refund at the same time make one", async () => {
    const c = await KINDS.consultation(true);
    const owed = {
      paymentId: c.parentId,
      amountPaise: PRICE,
      key: `cancel:${c.appointmentId}:pay:${c.parentId}`,
      reason: "booking cancelled",
      attempts: 0,
    };
    await prisma.payment.update({
      where: { id: c.parentId },
      data: {
        refundOwedKey: owed.key,
        refundOwedPaise: PRICE,
        refundOwedReason: owed.reason,
        refundOwedAt: new Date(),
      },
    });
    await Promise.all([driveRefundOwed(owed), driveRefundOwed(owed)]);
    expect(await refundRows(c)).toHaveLength(1);
    expect(await stateOf(c)).toMatchObject({ memberBack: CHARGE, used: 0 });
  });
  it("two doors at the same time: one ends it, and it goes back once", async () => {
    const c = await KINDS.webinar(true);
    await Promise.allSettled([
      DOORS["the organiser removes the learner"](c),
      DOORS["the learner is banned"](c),
    ]);
    expect(await stateOf(c)).toEqual(ENDED);
  });
  it("the member pays at the moment the booking is ended: what they paid goes back", async () => {
    const c = await KINDS.consultation(false);
    await Promise.all([
      pay({ sideId: c.sideId }),
      DOORS["the learner is banned"](c),
    ]);
    const { told, ...state } = await stateOf(c);
    expect(told).toBeLessThanOrEqual(1);
    expect(state).toEqual({
      ...ENDED,
      told: undefined,
      memberBack: CHARGE,
    });
  });
  it("after a refund by hand a door gives back only the rest", async () => {
    const c = await KINDS.consultation(true);
    await byHand(c, HALF);
    await sweepOwed(c.sideId);
    expect(await cancelAs(c, expertOf(c))).toEqual({
      booking: 0,
      back: HALF,
      cancelled: 0,
    });
    expect(await stateOf(c)).toEqual(ENDED);
  });
  it("after the member's own payment was refunded by hand: no money twice, no drift, and the cancel gives back the rest", async () => {
    const c = await KINDS.consultation(true);
    await refundBookingPayment({
      paymentId: c.sideId,
      reason: "ops refund: asked",
      dedupeKey: `ops:${randomUUID()}`,
      settlesOwedByHand: true,
    });
    expect(await stateOf(c)).toEqual({ ...UNTOUCHED, memberBack: CHARGE });
    await cancelAs(c, expertOf(c));
    expect(await stateOf(c)).toEqual(ENDED);
  });
  it("a class gives back one lost session after another, then the rest", async () => {
    const c = await KINDS.class(true);
    await DOORS["the expert was absent"](c);
    expect(await stateOf(c)).toMatchObject({ memberBack: CHARGE, used: 3 });
    await DOORS["the learner leaves"](c);
    expect(await stateOf(c)).toEqual({ ...ENDED, memberBack: CHARGE * 4 });
  });
});

describe("a charge that lapses", () => {
  it("after the booking was cancelled: nobody is asked for it", async () => {
    const c = await KINDS.consultation(false);
    await cancelAs(c, expertOf(c));
    await fail(c);
    expect(await stateOf(c)).toEqual({ ...ENDED, memberBack: 0, told: 1 });
    expect((await booksOf(c)).org).toBe(0);
  });
  it("before it: the organisation bears the price, so only its own payment is refunded", async () => {
    const c = await KINDS.consultation(false);
    await fail(c);
    expect(await cancelAs(c, expertOf(c))).toMatchObject({
      booking: PRICE,
      back: 0,
    });
    expect(await stateOf(c)).toMatchObject({
      memberBack: 0,
      stillAsked: [],
      pay: 0,
      used: 0,
      booking: PRICE,
      findings: [],
    });
    const rows = await refundRows(c);
    expect(rows).toMatchObject([{ amountPaise: PRICE }]);
    expect(rows[0].metadata).not.toHaveProperty("memberPaid");
  });
  it("between the cancel and its refund: still one way, the ordinary one", async () => {
    const c = await KINDS.consultation(false);
    const owed = {
      paymentId: c.parentId,
      amountPaise: PRICE,
      key: `cancel:${c.appointmentId}:pay:${c.parentId}`,
      reason: "booking cancelled",
      attempts: 0,
    };
    await prisma.payment.update({
      where: { id: c.parentId },
      data: {
        refundOwedKey: owed.key,
        refundOwedPaise: PRICE,
        refundOwedReason: owed.reason,
        refundOwedAt: new Date(),
      },
    });
    await fail(c);
    await driveRefundOwed(owed);
    const rows = await refundRows(c);
    expect(rows).toMatchObject([{ amountPaise: PRICE }]);
    expect(rows[0].metadata).not.toHaveProperty("memberPaid");
    expect(await stateOf(c)).toMatchObject({ stillAsked: [], used: 0 });
  });
});

describe("the click confirms the member's figure", () => {
  it("another tier, or no figure, is refused with the figure as it stands", async () => {
    const c = await KINDS.consultation(true);
    sessionUser.current = learnerOf(c);
    const shown = await shownCancelBody(c.appointmentId);
    expect(shown).toMatchObject({
      expectedRefundPaise: 0,
      expectedMemberRefundPaise: CHARGE,
      expectedMemberCancelledPaise: 0,
    });
    await moveFirst(c, 10);
    expect(await postCancel(c.appointmentId, shown)).toMatchObject({
      status: 409,
      body: {
        code: "REFUND_QUOTE_CHANGED",
        refundPaise: 0,
        memberRefundPaise: HALF,
      },
    });
    expect(
      await postCancel(c.appointmentId, { expectedRefundPaise: 0 }),
    ).toMatchObject({ status: 409, body: { code: "REFUND_QUOTE_CHANGED" } });
    expect(await stateOf(c)).toEqual(UNTOUCHED);
  });
});

describe("the daily money check", () => {
  it.each([true, false])(
    "names a cancelled booking whose member's charge still stands (paid: %s)",
    async (paid) => {
      const c = await KINDS.webinar(paid);
      expect((await stateOf(c)).findings).toEqual([]);
      await prisma.webinar.update({
        where: { id: c.eventId },
        data: { status: "CANCELLED" },
      });
      expect(await checkOf(c)).toMatchObject([
        {
          kind: "MEMBER_CHARGE_AFTER_CANCEL",
          deltaPaise: CHARGE,
          details: { memberPaymentId: c.sideId },
        },
      ]);
      await refundBookingPayment({
        paymentId: c.parentId,
        reason: "made good",
      });
      expect(await stateOf(c)).toMatchObject({
        memberBack: paid ? CHARGE : 0,
        stillAsked: [],
        findings: [],
      });
    },
  );
});
