/**
 * The doors that send a member money for a session past their sponsor organisation's limit, on real Postgres: each
 * judges, prices and shows the member's part as it stands when it acts.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

import {
  drop,
  EXTRA,
  held,
  type Live,
  parked,
  cancelPlan,
  SESSION,
  standing,
} from "./harness-extra-session";
import {
  book,
  type CheckoutBody,
  poolMember,
} from "./harness-mentorship-limit";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { GET as besideRefund } from "../../../app/api/admin/refunds/issue/route";
import { refundablePaymentPaise } from "../../../lib/backoffice/refund-doors";
import { decideWithinStaffLimit } from "../../../lib/backoffice/session-refund-limit";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  type InvoicedPart,
  returnRestoredBase,
} from "../../../lib/payments/billing/overage-base-carve";
import prisma from "../../../lib/prisma";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { performCaseAction } from "../../../lib/support/case-actions";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import { previewedCancel } from "../booking/harness-cancel-quote";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";
import { shownSeatTerms } from "../booking/harness-seat-leave";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import { noRefundPolicy } from "../booking/harness-plans";
import { sessionUser } from "../booking/harness-session";
import { signInAs } from "../harness-operator";
import { caseVersion, rowId, seedCase, seedUser } from "../seed";
import { BASE, booked, planOf, side, STATES } from "./harness-member-plan";
import { bill, checkOf, pay } from "./harness-member-charge";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
runAsRegisteredPlatform();

const inHours = (hours: number) => {
  const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
  return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
};
const asLearner = (learner: { userId: string; learnerProfileId: string }) => {
  sessionUser.current = {
    id: learner.userId,
    role: "USER",
    learnerProfileId: learner.learnerProfileId,
    expertProfileId: null,
  };
};

/**
 * One payment of ₹6,708.00 for two sessions past the limit. One was cancelled ten hours before its start and gave back
 * `refundBps` of its ₹3,354.00; the other waits for its verdict.
 */
async function partRefunded(refundBps: number, sent: boolean) {
  const c = await booked("INVOICE", { cap: 2 });
  await pay(c, 2 * EXTRA);
  await held(planOf(c), 2);
  const third = await parked(planOf(c), 1);
  await prisma.appointmentOccurrence.update({
    where: { id: (await standing(planOf(c)))[0].id },
    data: inHours(10),
  });
  await noRefundPolicy(c.appointmentId, refundBps);
  await cancelPlan(planOf(c), "learner");
  if (sent) await sweepOwed(c.sideId);
  return { c, third };
}

it("the daily money check names what a paid charge should be with the part it gave back, and the paisa that is off", async () => {
  const { c } = await partRefunded(5_000, true);
  await prisma.$transaction(async (tx) => {
    const data = { amountPaise: { increment: 1 } };
    await tx.payment.update({ where: { id: c.sideId }, data });
    await tx.paymentLeg.updateMany({ where: { paymentId: c.sideId }, data });
  });
  expect(
    (await checkOf(c)).filter((f) => f.kind === "OVERAGE_SETTLEMENT_MISMATCH"),
  ).toEqual([
    expect.objectContaining({
      expectedPaise: 2 * EXTRA,
      actualPaise: 2 * EXTRA + 1,
      deltaPaise: 1,
    }),
  ]);
});

describe("₹5,000.00 on one payment is a staff member's limit on the member's own payment too", () => {
  const staffRules = async (occurrenceId: string) => {
    const { userId } = await seedUser("STAFF");
    return decideWithinStaffLimit(
      { actor: { userId, role: "STAFF" }, recordIntent: async () => {} },
      { occurrenceId, decision: "HOST_ABSENT" },
      (assertInTx) =>
        overturnSessionOutcome({
          occurrenceId,
          outcome: "HOST_ABSENT",
          actorUserId: userId,
          assertInTx,
        }),
    );
  };

  it.each([
    ["sent", true],
    ["owed and not sent yet", false],
  ])(
    "₹1,677.00 %s and ₹3,354.00 more are ₹5,031.00: refused, and nothing changes",
    async (_, sent) => {
      const { c, third } = await partRefunded(5_000, sent);
      await expect(staffRules(third)).rejects.toMatchObject({
        code: "ADMIN_REQUIRED",
      });
      expect(
        await prisma.appointmentOccurrence.findUniqueOrThrow({
          where: { id: third },
          select: { completionStatus: true },
        }),
      ).toEqual({ completionStatus: "UNVERIFIED" });
      await sweepOwed(c.sideId);
      expect((await side(c)).back).toBe(EXTRA / 2);
    },
  );

  it("₹1,643.46 and ₹3,354.00 more are ₹4,997.46: a staff member may send it", async () => {
    const { c, third } = await partRefunded(4_900, true);
    const { release } = await staffRules(third);
    await release?.();
    await sweepOwed(c.parentId);
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(EXTRA * 1.49);
  });
});

describe("a session our team takes off a running plan", () => {
  /** Our team recommends one session of the plan, at the price its case shows. */
  const recommended = async () => {
    const c = await booked("WALLET");
    await held(planOf(c), 2);
    await drop(planOf(c));
    const { id: caseId } = await seedCase(c.userId, {
      category: "PAYMENT_ISSUE",
      organizationId: c.orgId,
      subjects: [
        { subjectType: "PAYMENT", subjectId: c.parentId, isPrimary: true },
      ],
    });
    const act = async (action: object, role: "STAFF" | "ADMIN" = "STAFF") =>
      performCaseAction(caseId, await seedUser(role), {
        clientActionId: randomUUID(),
        expectedUpdatedAt: await caseVersion(caseId),
        reason: "The expert missed a session",
        ...action,
      } as Parameters<typeof performCaseAction>[2]);
    const recommendation = await act({
      action: "RECOMMEND_REFUND",
      paymentId: c.parentId,
      amountPaise: SESSION - BASE,
      releasesSeat: false,
      sessions: 1,
    });
    const approve = async () => {
      const { amountPaise } = await prisma.payment.findUniqueOrThrow({
        where: { id: c.parentId },
        select: { amountPaise: true },
      });
      return act(
        {
          action: "REVIEW_REFUND",
          recommendationId: rowId(recommendation),
          approve: true,
          expectedRefundablePaise: amountPaise,
        },
        "ADMIN",
      );
    };
    return { c, approve };
  };
  const sent = ({ parentId }: Pick<Live, "parentId">) =>
    prisma.refund.count({ where: { paymentId: parentId } });

  it("is refunded at the price recommended while nothing changed", async () => {
    const { c, approve } = await recommended();
    await approve();
    expect(await sent(c)).toBe(1);
  });

  it("is not once its member's charge lapsed: the sponsor pays for it now, so our team looks again", async () => {
    const { c, approve } = await recommended();
    await STATES.lapsed(c);
    await expect(approve()).rejects.toMatchObject({ code: "PREVIEW_CHANGED" });
    expect(await sent(c)).toBe(0);
  });
});

/** A consultation of which the sponsor pays ₹1,000.00 and the learner, who has paid, the rest. */
async function sharedConsultation() {
  // The sponsor pays up to ₹1,000.00 of a session, and the member the rest.
  const member = await poolMember({
    overageBehavior: "CHARGE_MEMBER",
    creditBudgetPaise: 5_000_000,
    priceCapPerEngagementPaise: 100_000,
  });
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Quoted consultation");
  await book(
    member,
    consultationCheckout(plan.id, futureAt(6, 10), `q-${randomUUID()}`),
  );
  const charge = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: { not: null } },
    select: {
      id: true,
      parentPayment: { select: { id: true, appointmentId: true } },
    },
  });
  await pay({ sideId: charge.id });
  return {
    member,
    sideId: charge.id,
    parentId: charge.parentPayment!.id,
    appointmentId: charge.parentPayment!.appointmentId!,
  };
}

it.each([
  ["everything left", {}, 1],
  ["half by a percentage", { tierOverridePct: 50 }, 0.5],
])(
  "an admin who refunds %s reads what the member gets back beside it, and that is what goes",
  async (_, terms, share) => {
    const c = await sharedConsultation();
    await signInAs("ADMIN");
    const query = new URLSearchParams({ paymentId: c.parentId });
    for (const [key, value] of Object.entries(terms)) {
      query.set(key, String(value));
    }
    const shown = await (
      await besideRefund(
        new NextRequest(`https://x.test/api/admin/refunds/issue?${query}`),
      )
    ).json();
    const { amountPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: c.sideId },
      select: { amountPaise: true },
    });
    expect(shown).toEqual({
      memberRefundPaise: amountPaise * share,
      memberCancelledPaise: 0,
      currency: "INR",
    });
    await refundBookingPayment({
      paymentId: c.parentId,
      amountPaise: (await refundablePaymentPaise(c.parentId)) * share,
      reason: "ops refund: the sound was bad",
      dedupeKey: `ops:${randomUUID()}`,
      keepSeatIfPartial: true,
      settlesOwedByHand: true,
    });
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(shown.memberRefundPaise);
  },
);

it("a consultation whose refund changed since the learner looked: the new quote names their own part, as the preview does", async () => {
  const { member, appointmentId } = await sharedConsultation();
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId },
    data: inHours(10),
  });
  asLearner(member);
  const shown = await previewedCancel(appointmentId);
  if (shown.paid === false) throw new Error("not paid");
  expect(shown.memberRefundPaise).toBeGreaterThan(0);
  const res = await cancelRoute(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({
          reason: "SCHEDULE_CONFLICT",
          expectedRefundPaise: shown.estimatedRefundPaise + 1,
          expectedCreditRestoresInFull: false,
        }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "REFUND_QUOTE_CHANGED",
    refundPaise: shown.estimatedRefundPaise,
    memberRefundPaise: shown.memberRefundPaise,
    memberCancelledPaise: 0,
  });
});

it("an invoice that bills a lapsed base while it is taken back is credited for it", async () => {
  // Its booking is on an invoice already, so the base waits for the next one.
  const c = await booked("INVOICE");
  await bill(c);
  await STATES.lapsed(c);
  const seen: InvoicedPart[] = [];
  await prisma.$transaction(async (tx) => {
    // The rollup commits right after the base's line was read as not billed.
    const readThenBilled = async (
      ...args: Parameters<typeof tx.payment.findFirst>
    ) => {
      const row = await tx.payment.findFirst(...args);
      await bill(c);
      return row;
    };
    const payment = new Proxy(tx.payment, {
      get: (target, key) =>
        key === "findFirst" ? readThenBilled : Reflect.get(target, key),
    });
    const racing = new Proxy(tx, {
      get: (target, key) =>
        key === "payment" ? payment : Reflect.get(target, key),
    });
    await returnRestoredBase(
      racing,
      { id: c.eventId, basePaise: BASE },
      {
        partPaise: BASE,
        removal: "raced",
        credit: async (part) => {
          seen.push(part);
          return part.paise;
        },
      },
    );
  });
  const invoice = await prisma.organizationInvoice.findFirstOrThrow({
    where: { organizationId: c.orgId },
    orderBy: { createdAt: "desc" },
    select: { id: true, status: true },
  });
  expect(invoice.status).not.toBe("DRAFT");
  expect(seen).toEqual([
    expect.objectContaining({ invoiceId: invoice.id, paise: BASE }),
  ]);
});

describe("a webinar seat of which the sponsor pays ₹1,000.00 and the learner the rest", () => {
  async function seat(paid: boolean) {
    const member = await poolMember({
      overageBehavior: "CHARGE_MEMBER",
      creditBudgetPaise: 5_000_000,
      priceCapPerEngagementPaise: 100_000,
    });
    const event = await seedWebinar({ capacity: 20, price: 300_000 });
    await book(
      member,
      seatCheckoutInput(event, `q-${randomUUID()}`) as CheckoutBody,
    );
    const { id: sideId, ...charge } = await prisma.payment.findFirstOrThrow({
      where: { userId: member.userId, parentPaymentId: { not: null } },
      select: {
        id: true,
        amountPaise: true,
        parentPayment: {
          select: { id: true, appointmentId: true, amountPaise: true },
        },
      },
    });
    if (paid) await pay({ sideId });
    return {
      ...member,
      sideId,
      chargePaise: charge.amountPaise,
      parentId: charge.parentPayment!.id,
      paidPaise: charge.parentPayment!.amountPaise,
      appointmentId: charge.parentPayment!.appointmentId!,
      leave: {
        kind: "webinar" as const,
        eventId: event.webinarId,
        userId: member.userId,
      },
    };
  }

  it.each([true, false])(
    "leaving names both parts, sends both, and is refused on figures from before the learner paid (paid: %s)",
    async (paid) => {
      const c = await seat(paid);
      const shown = await shownSeatTerms(c.leave);
      expect(shown).toMatchObject({
        expectedRefundPaise: c.paidPaise,
        expectedMemberRefundPaise: paid ? c.chargePaise : 0,
        expectedMemberCancelledPaise: paid ? 0 : c.chargePaise,
      });
      if (!paid) await pay(c);
      const leaving = leaveEventSeat({
        ...c.leave,
        actorUserId: c.userId,
        isSelfLeave: true,
        expected: shown,
      });
      if (!paid) {
        await expect(leaving).rejects.toMatchObject({
          code: "REFUND_QUOTE_CHANGED",
        });
        return;
      }
      await leaving;
      await sweepOwed(c.parentId);
      await sweepOwed(c.sideId);
      expect((await side(c)).back).toBe(c.chargePaise);
    },
  );

  it("our cancel of the event names what goes back to its learners beside the sponsor's", async () => {
    const c = await seat(true);
    sessionUser.current = {
      id: (await seedUser("ADMIN")).userId,
      role: "ADMIN",
      twoFactorEnabled: true,
      expertProfileId: null,
      learnerProfileId: null,
      name: "Ops",
    };
    sessionUser.privileged = true;
    const shown = await previewedCancel(c.appointmentId);
    sessionUser.privileged = false;
    expect(shown).toMatchObject({
      wholeEvent: true,
      estimatedRefundPaise: c.paidPaise,
      memberRefundPaise: c.chargePaise,
      memberCancelledPaise: 0,
    });
  });
});
