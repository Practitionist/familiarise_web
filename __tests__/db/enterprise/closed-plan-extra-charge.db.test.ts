/**
 * What closing a mentorship gives an organisation back for the sessions past its limit that were never held, through
 * the real doors on real Postgres. Once the refund has returned its share, all of the extra charge is back:
 * ₹3,354.00 on a licence, ₹354.00 on top of an invoice or a wallet booking. What was held stays charged.
 */
import { describe, expect, it } from "vitest";

import {
  bears,
  cancelPlan,
  drop,
  endPlan,
  EXTRA,
  FUNDED,
  held,
  type Live,
  meters,
  ON_TOP,
  parked,
  priceOf,
  receivable,
  rule,
  schedule,
  scheduled,
  SESSION,
  standing,
  walletOf,
} from "./harness-extra-session";
import { ofOrg } from "./harness-mentorship-limit";
import { readUnusedCreditPaise } from "../../../lib/payments/billing/invoice-balance";
import { settleOrgInvoicePaid } from "../../../lib/payments/billing/org-invoice-settlement";
import prisma from "../../../lib/prisma";
import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { HOUR_MS } from "../booking/harness";
import { banLearner, sweepOwed } from "../booking/harness-ban";
import { noRefundPolicy } from "../booking/harness-plans";
import {
  allFindingsOf,
  amountsOn,
  bill,
  notesOn,
  pay,
  refund,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const RAILS = ["LICENSE", "INVOICE", "WALLET"] as const;
const sum = (amounts: number[]) => amounts.reduce((a, b) => a + b, 0);

/** The rail's bookings on an issued invoice, when it has one. */
const billed = async (plan: Live) =>
  plan.funding === "WALLET" ? null : (await bill(plan)).invoiceId;

/** The last session was lost to our outage, which puts it back on the plan. */
const outage = async (plan: Live) =>
  rule(plan, await parked(plan, 0), "PLATFORM_OUTAGE");

/** Every session past the limit of three was `gone`, and `close` closed the plan. */
async function closed(
  funding: Live["funding"],
  close: (plan: Live) => Promise<unknown>,
  {
    heldCount = 3,
    gone = drop,
  }: { heldCount?: number; gone?: (plan: Live) => Promise<unknown> } = {},
) {
  const plan = await scheduled(funding, { cap: 3 });
  await billed(plan);
  await held(plan, heldCount);
  await gone(plan);
  await close(plan);
  return plan;
}

/** Our team refunds one of the plan's `sold` sessions and takes it off the plan. */
async function takenOffPlan(plan: Live, sold: number) {
  const { amountPaise } = await prisma.payment.findUniqueOrThrow({
    where: { id: plan.parentId },
    select: { amountPaise: true },
  });
  await refund(plan, Math.floor(amountPaise / sold));
  await prisma.mentorship.update({
    where: { id: plan.eventId },
    data: { sessionsRefunded: 1 },
  });
}

/** The next session starts in an hour. */
async function startsSoon(plan: Live) {
  const startsAt = new Date(Date.now() + HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: (await standing(plan))[0].id },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
}

const byLearner = (plan: Live) => cancelPlan(plan, "learner");
const byExpert = (plan: Live) => cancelPlan(plan, "expert");

describe.each(RAILS)("%s: four on a limit of three", (funding) => {
  it.each([
    ["dropped, the learner cancels", drop, byLearner],
    ["dropped, the expert cancels", drop, byExpert],
    [
      "dropped, our staff ban the learner",
      drop,
      async (plan: Live) => {
        await banLearner(plan.userId);
        await sweepOwed(plan.parentId);
      },
    ],
    ["dropped, the plan ends", drop, endPlan],
    ["lost to our outage, the learner cancels", outage, byLearner],
    ["lost to our outage, the plan ends", outage, endPlan],
  ])("three held, the fourth %s: all of it", async (_, gone, close) => {
    const plan = await closed(funding, close, { gone });
    expect(await bears(plan)).toBe(priceOf(plan, 3));
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("two held: all of it, and nothing more", async () => {
    const plan = await closed(funding, byLearner, {
      heldCount: 2,
      gone: async (plan) => {
        await drop(plan);
        await drop(plan);
      },
    });
    expect(await bears(plan)).toBe(priceOf(plan, 2));
    expect(await meters(plan)).toEqual({ used: 2, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("closed, then told again, swept again and refunded again: never more than the charge", async () => {
    const plan = await closed(funding, byLearner);
    await endPlan(plan);
    await sweepOwed(plan.parentId);
    expect(await bears(plan)).toBe(priceOf(plan, 3));
    const { amountPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: plan.parentId },
      select: { amountPaise: true },
    });
    await refund(plan, Math.round(amountPaise / 4));
    await refund(plan);
    expect(await bears(plan)).toBe(0);
    expect(await meters(plan)).toEqual({ used: 0, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("the fourth cancelled within two hours of its start: the expert keeps the pay, and its charge stays", async () => {
    const plan = await closed(funding, byLearner, {
      gone: startsSoon,
    });
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("all four held when the plan ended, and the fourth is then ruled missed by the expert: all of it", async () => {
    const plan = await scheduled(funding, { cap: 3 });
    await billed(plan);
    const [{ id: fourth }] = await standing(plan);
    await held(plan, 4);
    await endPlan(plan);
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    await rule(plan, fourth, "HOST_ABSENT");
    await sweepOwed(plan.parentId);
    expect(await bears(plan)).toBe(priceOf(plan, 3));
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("the fourth cut short and cancelled on terms that refund nothing, then ruled missed by the expert: all of it", async () => {
    const plan = await scheduled(funding, { cap: 3 });
    await billed(plan);
    await noRefundPolicy(plan.appointmentId);
    await held(plan, 3);
    const fourth = await parked(plan, 0);
    await rule(plan, fourth, "CUT_SHORT");
    await cancelPlan(plan, "learner");
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    await rule(plan, fourth, "HOST_ABSENT");
    await sweepOwed(plan.parentId);
    expect(await bears(plan)).toBe(priceOf(plan, 3));
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("the fourth refunded and taken off the plan first: the rest goes back when the plan completes with nothing to refund", async () => {
    const plan = await closed(funding, async (plan) => {
      await takenOffPlan(plan, 4);
      await prisma.appointmentOccurrence.updateMany({
        where: {
          appointmentId: plan.appointmentId,
          endsAt: { gt: new Date() },
        },
        data: {
          startsAt: new Date(Date.now() - 6 * HOUR_MS),
          endsAt: new Date(Date.now() - 5 * HOUR_MS),
        },
      });
      await autoCompleteAppointments();
    });
    expect(await bears(plan)).toBe(priceOf(plan, 3));
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("only two of four set, on a limit of one, one held and one dropped: all of it", async () => {
    const plan = await scheduled(funding, { cap: 1, set: 2 });
    await billed(plan);
    await held(plan, 1);
    await drop(plan);
    await cancelPlan(plan, "learner");
    expect(await bears(plan)).toBe(priceOf(plan, 1));
    expect((await meters(plan)).past).toBe(0);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
});

describe.each(RAILS)("%s: five on a limit of three", (funding) => {
  const five = async (heldCount: number) => {
    const plan = await scheduled(funding, { cap: 3, sessions: 5 });
    await billed(plan);
    await held(plan, heldCount);
    return plan;
  };

  it("four held: one of the two extra sessions goes back, the other stays charged", async () => {
    const plan = await five(4);
    await drop(plan);
    await endPlan(plan);
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("cancelled while nobody knows whether the fourth was held: decided when its verdict is", async () => {
    const plan = await five(3);
    await drop(plan);
    const fourth = await parked(plan, 0);
    await cancelPlan(plan, "learner");
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    await rule(plan, fourth, "PLATFORM_OUTAGE");
    await sweepOwed(plan.parentId);
    expect(await bears(plan)).toBe(priceOf(plan, 3));
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("six, three of them past the limit: one dropped, and two verdicts that come one after the other", async () => {
    const plan = await scheduled(funding, { cap: 3, sessions: 6 });
    await billed(plan);
    await held(plan, 3);
    await drop(plan);
    const waiting = [await parked(plan, 0), await parked(plan, 0, 4)];
    await cancelPlan(plan, "learner");
    expect(await bears(plan)).toBe(priceOf(plan, 5, 2));
    for (const [i, session] of waiting.entries()) {
      await rule(plan, session, "PLATFORM_OUTAGE");
      await sweepOwed(plan.parentId);
      expect(await bears(plan)).toBe(priceOf(plan, 4 - i, 1 - i));
    }
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("one dropped and one cancelled too late: only the dropped one goes back", async () => {
    const plan = await five(3);
    await drop(plan);
    await startsSoon(plan);
    await cancelPlan(plan, "learner");
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("one dropped, refunded and taken off the plan, the last cancelled too late: a cancel with nothing to refund credits the first", async () => {
    const plan = await five(3);
    await drop(plan);
    await takenOffPlan(plan, 5);
    await startsSoon(plan);
    await cancelPlan(plan, "learner");
    expect(
      await prisma.refund.count({ where: { paymentId: plan.parentId } }),
    ).toBe(1);
    expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });
});

describe("where the charge was billed", () => {
  it("on an issued invoice: the refund's share, then the rest, each on its own credit note", async () => {
    const plan = await scheduled("LICENSE", { cap: 3 });
    const { invoiceId } = await bill(plan);
    await held(plan, 3);
    await drop(plan);
    await cancelPlan(plan, "expert");
    expect(await notesOn(invoiceId!)).toEqual([
      expect.objectContaining({ totalPaise: EXTRA / 4 }),
      expect.objectContaining({
        totalPaise: (EXTRA * 3) / 4,
        reason: "Session past the limit, never held before its plan closed",
      }),
    ]);
    expect(
      sum((await notesOn(invoiceId!)).map(({ gstPaise }) => gstPaise)),
    ).toBe(5_400);
  });

  it("not invoiced yet: the next invoice does not ask for it", async () => {
    const licence = await scheduled("LICENSE", { cap: 3 });
    const invoiced = await scheduled("INVOICE", { cap: 3 });
    for (const plan of [licence, invoiced]) {
      await held(plan, 3);
      await drop(plan);
      await cancelPlan(plan, "learner");
    }
    expect((await bill(licence)).invoiceId).toBeNull();
    expect((await bill(invoiced)).totalPaise).toBe(3 * SESSION);
    expect(await allFindingsOf(licence)).toEqual([]);
    expect(await allFindingsOf(invoiced)).toEqual([]);
  });

  it.each(["LICENSE", "INVOICE"] as const)(
    "on a draft (%s): the invoice is issued without it",
    async (funding) => {
      const plan = await scheduled(funding, { cap: 3 });
      const where = { organizationId: plan.orgId };
      const address = await prisma.organizationTaxInfo.findUniqueOrThrow({
        where,
        select: {
          registeredAddressLine1: true,
          registeredCity: true,
          registeredPostalCode: true,
          registeredCountryCode: true,
        },
      });
      await prisma.organizationTaxInfo.update({
        where,
        data: {
          registeredAddressLine1: null,
          registeredCity: null,
          registeredPostalCode: null,
          registeredCountryCode: null,
        },
      });
      const { invoiceId } = await bill(plan);
      const statusNow = async () =>
        (
          await prisma.organizationInvoice.findUniqueOrThrow({
            where: { id: invoiceId! },
            select: { status: true },
          })
        ).status;
      expect(await statusNow()).toBe("DRAFT");
      await held(plan, 3);
      await drop(plan);
      await cancelPlan(plan, "learner");
      await prisma.organizationTaxInfo.update({
        where,
        data: address,
      });
      await bill(plan);
      expect(await bears(plan)).toBe(priceOf(plan, 3));
      expect(await amountsOn(invoiceId!)).toEqual([]);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it("on a paid invoice: ₹3,354.00 of credit for the next one", async () => {
    const plan = await scheduled("LICENSE", { cap: 3 });
    const { invoiceId } = await bill(plan);
    await prisma.$transaction((tx) =>
      settleOrgInvoicePaid(tx, {
        invoiceId: invoiceId!,
        paidAt: new Date(),
        providerPaymentId: null,
        paymentRef: `test:${invoiceId}`,
      }),
    );
    await prisma.organizationInvoiceReceipt.create({
      data: {
        organizationId: plan.orgId,
        invoiceId: invoiceId!,
        method: "BANK_TRANSFER",
        reference: "UTR1",
        amountPaise: EXTRA,
        receivedOn: new Date(),
      },
    });
    await held(plan, 3);
    await drop(plan);
    await endPlan(plan);
    expect(await readUnusedCreditPaise(prisma, plan.orgId)).toBe(EXTRA);
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("on an invoice of its own, after its booking was billed: ₹354.00 goes back", async () => {
    const plan = await scheduled("INVOICE", { cap: 3, set: 3 });
    await bill(plan);
    await prisma.mentorship.update({
      where: { id: plan.eventId },
      data: { sessionsPerWeek: 4 },
    });
    await schedule(plan);
    const { invoiceId, totalPaise } = await bill(plan);
    expect(totalPaise).toBe(ON_TOP);
    await held(plan, 3);
    await drop(plan);
    await cancelPlan(plan, "learner");
    expect(sum(await amountsOn(invoiceId!))).toBe(ON_TOP);
    expect(await receivable(plan)).toBe(3 * SESSION);
    expect(await allFindingsOf(plan)).toEqual([]);
  });
});

it.each([
  // ₹4,000.00 of the pool covers one session and a third of the next: ₹2,000.00 of the second is past it.
  ["a pool of ₹4,000.00", { creditBudgetPaise: 400_000 }, 0],
  // Each session costs ₹1,000.00 more than the pool pays for one, so the held one keeps its own ₹1,118.00.
  [
    "a pool that pays ₹2,000.00 a session",
    { creditBudgetPaise: 5_000_000, priceCapPerEngagementPaise: 200_000 },
    11_800,
  ],
])(
  "%s: one held of four, and what the other three drew past it goes back",
  async (_, pool, keptOnTop) => {
    const plan = await scheduled("WALLET", { pool });
    await held(plan, 1);
    for (const _dropped of [1, 2, 3]) await drop(plan);
    await cancelPlan(plan, "learner");
    expect(await walletOf(plan)).toBe(FUNDED - SESSION - keptOnTop);
    expect(await allFindingsOf(plan)).toEqual([]);
  },
);

it("goodwill on an open plan returns nothing of the charge", async () => {
  const plan = await scheduled("LICENSE", { cap: 3 });
  const { invoiceId } = await bill(plan);
  await held(plan, 3);
  await drop(plan);
  await refund(plan, SESSION, "GOODWILL");
  expect(await amountsOn(invoiceId!)).toEqual([]);
});

it("a charge the member paid stays as it is", async () => {
  const plan = await scheduled("LICENSE", {
    cap: 3,
    terms: { overageBehavior: "CHARGE_MEMBER" },
  });
  const event = await prisma.overageEvent.findFirstOrThrow({
    where: { programAssignment: ofOrg(plan.orgId) },
    select: { id: true, paymentId: true },
  });
  await pay({ sideId: event.paymentId! }, EXTRA);
  await held(plan, 3);
  await drop(plan);
  await cancelPlan(plan, "learner");
  expect(
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: event.id },
      select: {
        chargeStatus: true,
        payment: { select: { paymentStatus: true, refundOwedKey: true } },
      },
    }),
  ).toMatchObject({
    chargeStatus: "CHARGED",
    payment: { paymentStatus: "SUCCEEDED", refundOwedKey: null },
  });
  expect(await meters(plan)).toEqual({ used: 3, past: 1 });
});

it("a wallet plan refunded in part with its extra session standing is quiet in the daily check", async () => {
  const plan = await scheduled("WALLET", { cap: 3 });
  await refund(plan, SESSION);
  expect(await allFindingsOf(plan)).toEqual([]);
});

describe.each([
  ["WALLET", false],
  ["INVOICE", false],
  ["INVOICE", true],
] as const)(
  "%s, invoiced first: %s: two extra sessions of six, credited one after the other",
  (funding, invoicedFirst) => {
    /** The two extras set in `batches` steps, each step a charge of its own; none is charged with the limit at six. */
    async function afterBoth(
      batches: 0 | 1 | 2,
      refunds: ("before" | "between" | "after")[],
    ) {
      const plan = await scheduled(funding, {
        cap: batches === 0 ? 6 : 3,
        sessions: 6,
        set: batches === 2 ? 4 : 5,
      });
      if (batches === 2) {
        await prisma.mentorship.update({
          where: { id: plan.eventId },
          data: { sessionsPerWeek: 5 },
        });
        await schedule(plan);
      }
      expect(await meters(plan)).toEqual({ used: 5, past: batches });
      if (invoicedFirst) await bill(plan);
      // Each takes half a session of the booking's own price; once no charge is left, in rupees.
      const refundsAt = async (when: (typeof refunds)[number]) => {
        if (!refunds.includes(when)) return;
        const { amountPaise } = await prisma.payment.findUniqueOrThrow({
          where: { id: plan.parentId },
          select: { amountPaise: true },
        });
        await refund(
          plan,
          when === "after" ? SESSION / 2 : Math.round(amountPaise / 12),
        );
      };
      await held(plan, 3);
      await drop(plan);
      const fifth = await parked(plan, 0);
      await refundsAt("before");
      await cancelPlan(plan, "learner");
      await refundsAt("between");
      await rule(plan, fifth, "PLATFORM_OUTAGE");
      await sweepOwed(plan.parentId);
      await refundsAt("after");
      expect((await meters(plan)).past).toBe(0);
      expect(await allFindingsOf(plan)).toEqual([]);
      return bears(plan);
    }

    it.each([
      [[]],
      [["before"]],
      [["between"]],
      [["after"]],
      [["before", "between", "after"]],
    ] as const)(
      "with other refunds %j: all of both goes back, charged as one or as two",
      async (refunds) => {
        const never = await afterBoth(0, [...refunds]);
        for (const batches of [1, 2] as const) {
          const bore = await afterBoth(batches, [...refunds]);
          // Each refund and credit rounds to a paisa of its own.
          expect(Math.abs(bore - never)).toBeLessThanOrEqual(3);
        }
      },
    );
  },
);
