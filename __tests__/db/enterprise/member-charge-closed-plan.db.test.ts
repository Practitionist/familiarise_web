/**
 * A session past the sponsor organisation's limit that its member is charged for, never held before the mentorship
 * closed, on real Postgres: what the member paid comes back in full and once, what they have not paid is no longer
 * asked, and the sponsor bears the same whether the member paid, had not paid yet, or never did.
 */
import { describe, expect, it } from "vitest";

import {
  bears,
  cancelPlan,
  drop,
  endPlan,
  EXTRA,
  held,
  type Live,
  meters,
  noRefundTerms,
  ON_TOP,
  parked,
  rule,
  schedule,
  scheduled,
  SESSION,
  standing,
} from "./harness-extra-session";
import { GET as chargesPage } from "../../../app/api/overage/route";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { HOUR_MS } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import { sessionUser } from "../booking/harness-session";
import {
  allFindingsOf,
  bill,
  fail,
  notesOn,
  pay,
  refund,
  retry as retryAs,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const PRICE = 4 * SESSION;
const BASE = 300_000;

type Funding = "LICENSE" | "INVOICE" | "WALLET";
type Charge = Awaited<ReturnType<typeof withCharge>>;

/** The plan and its member's one charge, for the sessions past `cap`. */
async function withCharge(plan: Live) {
  const { id: eventId, paymentId } = await prisma.overageEvent.findFirstOrThrow(
    {
      where: { bookingUtilization: { paymentId: plan.parentId } },
      orderBy: { createdAt: "asc" },
      select: { id: true, paymentId: true },
    },
  );
  return { ...plan, eventId, planId: plan.eventId, sideId: paymentId! };
}
const booked = async (
  funding: Funding,
  options: Omit<Parameters<typeof scheduled>[1], "terms"> = {},
) =>
  withCharge(
    await scheduled(funding, {
      cap: 3,
      terms: { overageBehavior: "CHARGE_MEMBER" },
      ...options,
    }),
  );
/** `withCharge` names the charge `eventId`, so the harness gets the mentorship's back. */
const planOf = (charge: Charge): Live => ({
  ...charge,
  eventId: charge.planId,
});

const side = async ({ sideId }: Pick<Charge, "sideId">) => {
  const row = await prisma.payment.findUniqueOrThrow({
    where: { id: sideId },
    select: {
      amountPaise: true,
      paymentStatus: true,
      paymentIntent: true,
      ...REFUNDABLE_BALANCE_SELECT,
    },
  });
  return {
    status: row.paymentStatus,
    intent: row.paymentIntent,
    amount: row.amountPaise,
    back: row.amountPaise - refundableBalancePaise(row.amountPaise, row),
  };
};
const refundsOf = ({ sideId }: Pick<Charge, "sideId">) =>
  prisma.refund.count({ where: { paymentId: sideId } });

/** The member opens a new order for the charge. */
const retry = async (c: Charge) => {
  sessionUser.current = { id: c.userId };
  await retryAs(c);
};

/** What the member's page of extra charges still asks. */
async function asked({ userId }: Pick<Charge, "userId">) {
  sessionUser.current = { id: userId };
  const res = await chargesPage();
  const { charges } = await res.json();
  return charges.map((c: { amountPaise: number }) => c.amountPaise);
}
/** The notices that the charge is no longer asked. */
const bells = ({ eventId, userId }: Pick<Charge, "eventId" | "userId">) =>
  prisma.notificationOutbox.findMany({
    where: {
      workflowId: "general-announcement",
      entityRef: `overage:${eventId}`,
      recipients: { has: userId },
    },
    select: { id: true },
  });

/** Every hold on the expert's pay for the plan that still stands because of the member's charge. */
const payHolds = ({ parentId }: Pick<Charge, "parentId">) =>
  prisma.earningsHold.count({
    where: { reason: "OVERAGE", sourceRef: parentId, releasedAt: null },
  });

const STATES = {
  paid: (c: Charge) => pay(c, EXTRA),
  unpaid: async () => undefined,
  lapsed: async (c: Charge) => {
    await retry(c);
    await fail(c);
  },
} as const;
const CLOSES = {
  "the learner cancels": (p: Live) => cancelPlan(p, "learner"),
  "the expert cancels": (p: Live) => cancelPlan(p, "expert"),
  "the plan ends": endPlan,
} as const;

/** The sponsor paid for three sessions and the GST of the fourth, and a quarter of that came back. */
const SPONSOR_LEFT = ((PRICE - BASE) * 3) / 4;

describe.each(["LICENSE", "INVOICE", "WALLET"] as const)(
  "%s: three of four held, the extra one dropped",
  (funding) => {
    describe.each(["paid", "unpaid", "lapsed"] as const)("%s", (state) => {
      it.each(Object.keys(CLOSES) as (keyof typeof CLOSES)[])(
        "%s: the member bears nothing",
        async (how) => {
          const c = await booked(funding);
          await STATES[state](c);
          await held(planOf(c), 3);
          await drop(planOf(c));
          await CLOSES[how](planOf(c));
          await sweepOwed(c.sideId);

          expect((await side(c)).back).toBe(state === "paid" ? EXTRA : 0);
          expect(await asked(c)).toEqual([]);
          expect(await bears(planOf(c))).toBe(
            funding === "LICENSE" ? 0 : SPONSOR_LEFT,
          );
          expect(await meters(c)).toEqual({ used: 3, past: 0 });
          expect(await payHolds(c)).toBe(0);
          expect(await bells(c)).toHaveLength(state === "paid" ? 0 : 1);
          expect(await allFindingsOf(c)).toEqual([]);

          // Whatever closes it again, or returns the rest of the plan, gives nothing twice.
          await endPlan(planOf(c));
          await refund(c);
          await sweepOwed(c.sideId);
          expect((await side(c)).back).toBe(state === "paid" ? EXTRA : 0);
          expect(await refundsOf(c)).toBe(state === "paid" ? 1 : 0);
          expect(await bears(planOf(c))).toBe(0);
          expect(await meters(c)).toEqual({ used: 0, past: 0 });
          expect(await allFindingsOf(c)).toEqual([]);
        },
      );
    });
  },
);

describe("a charge the member paid", () => {
  it("stays theirs when the extra session was held, or cancelled too late, until it is ruled our outage", async () => {
    const all = await booked("LICENSE");
    await pay(all, EXTRA);
    await held(planOf(all), 4);
    await endPlan(planOf(all));
    expect((await side(all)).back).toBe(0);
    expect(await meters(all)).toEqual({ used: 4, past: 1 });

    const late = await booked("LICENSE", { sessions: 5, set: 4 });
    await pay(late, EXTRA);
    await noRefundTerms(planOf(late));
    await held(planOf(late), 3);
    const fourth = await parked(planOf(late), 0);
    await rule(planOf(late), fourth, "CUT_SHORT");
    await cancelPlan(planOf(late), "learner");
    await sweepOwed(late.sideId);
    expect((await side(late)).back).toBe(0);
    expect(await meters(late)).toEqual({ used: 4, past: 1 });

    await rule(planOf(late), fourth, "PLATFORM_OUTAGE");
    await sweepOwed(late.parentId);
    await sweepOwed(late.sideId);
    expect((await side(late)).back).toBe(EXTRA);
    expect(await meters(late)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(late)).toEqual([]);
  });

  it("waits for the verdict of a session nobody could say was held", async () => {
    const c = await booked("LICENSE");
    await pay(c, EXTRA);
    await held(planOf(c), 3);
    const fourth = await parked(planOf(c), 0);
    await endPlan(planOf(c));
    expect((await side(c)).back).toBe(0);
    expect(await meters(c)).toEqual({ used: 4, past: 1 });
    await rule(planOf(c), fourth, "HOST_ABSENT");
    await endPlan(planOf(c));
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(EXTRA);
    expect(await meters(c)).toEqual({ used: 3, past: 0 });
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("one cancelled an hour before it starts is not returned", async () => {
    const c = await booked("INVOICE");
    await pay(c, EXTRA);
    await held(planOf(c), 3);
    const startsAt = new Date(Date.now() + HOUR_MS);
    await prisma.appointmentOccurrence.update({
      where: { id: (await standing(planOf(c)))[0].id },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    });
    await cancelPlan(planOf(c), "learner");
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(0);
    expect(await meters(c)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("a part refunded by hand comes off what the closed plan returns, and leaves the charge standing meanwhile", async () => {
    const c = await booked("LICENSE");
    await pay(c, EXTRA);
    await refundBookingPayment({
      paymentId: c.sideId,
      amountPaise: 100_000,
      reason: "by hand",
    });
    expect(
      await prisma.overageEvent.findUniqueOrThrow({
        where: { id: c.eventId },
        select: { chargeStatus: true },
      }),
    ).toEqual({ chargeStatus: "CHARGED" });
    await held(planOf(c), 3);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(EXTRA);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("another refund already owed on it is not doubled: the rest is named for a person", async () => {
    const c = await booked("LICENSE");
    await pay(c, EXTRA);
    await prisma.payment.update({
      where: { id: c.sideId },
      data: {
        refundOwedKey: `support:${c.sideId}`,
        refundOwedPaise: 100_000,
        refundOwedReason: "support",
        refundOwedAt: new Date(),
      },
    });
    await held(planOf(c), 3);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(100_000);
    expect(
      await prisma.systemEvent.count({
        where: { context: { path: ["paymentId"], equals: c.sideId } },
      }),
    ).toBeGreaterThan(0);
  });

  it("returned by hand in full before the plan closes, it is returned once and leaves the other charge alone", async () => {
    const c = await booked("LICENSE", { sessions: 5, set: 4 });
    await prisma.mentorship.update({
      where: { id: c.planId },
      data: { sessionsPerWeek: 5 },
    });
    await schedule({ eventId: c.planId });
    const second = await prisma.overageEvent.findFirstOrThrow({
      where: {
        bookingUtilization: { paymentId: c.parentId },
        id: { not: c.eventId },
      },
      select: { paymentId: true },
    });
    const other = { sideId: second.paymentId! };
    await pay(c, EXTRA);
    await pay(other, EXTRA);
    await refundBookingPayment({ paymentId: other.sideId, reason: "by hand" });
    await held(planOf(c), 4);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    await sweepOwed(c.sideId);
    expect((await side(c)).back).toBe(0);
    expect((await side(other)).back).toBe(EXTRA);
    expect(await meters(c)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("the member's tax invoice is credited, and the held sessions' pay stands", async () => {
    const c = await booked("LICENSE");
    await pay(c, EXTRA);
    await held(planOf(c), 3);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    const { sharePaise } = await earned(c);
    await sweepOwed(c.sideId);
    const invoice = await prisma.consumerInvoice.findFirst({
      where: { paymentId: c.sideId },
      select: {
        totalPaise: true,
        creditNotes: { select: { totalPaise: true } },
      },
    });
    expect(
      invoice?.creditNotes.reduce((n, note) => n + Number(note.totalPaise), 0),
    ).toBe(invoice ? Number(invoice.totalPaise) : undefined);
    expect((await earned(c)).sharePaise).toBe(sharePaise);
  });
});

/** The expert's pay on the plan, less what was reversed. */
async function earned({ parentId }: Pick<Charge, "parentId">) {
  const rows = await prisma.expertEarnings.findMany({
    where: {
      payment: { OR: [{ id: parentId }, { parentPaymentId: parentId }] },
    },
    select: { expertSharePaise: true, refundedSharePaise: true },
  });
  return {
    sharePaise: rows.reduce(
      (n, r) => n + Number(r.expertSharePaise) - Number(r.refundedSharePaise),
      0,
    ),
  };
}

describe("a charge the member had not paid", () => {
  it("a payment that arrives after it was cancelled goes back once", async () => {
    const c = await booked("LICENSE");
    await retry(c);
    await held(planOf(c), 3);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    await pay(c, EXTRA);
    await pay(c, EXTRA);
    await sweepOwed(c.sideId);
    expect(await side(c)).toMatchObject({ status: "SUCCEEDED", back: EXTRA });
    expect(await refundsOf(c)).toBe(1);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("the expert's pay it held is released", async () => {
    const c = await booked("INVOICE");
    await held(planOf(c), 3);
    expect(await payHolds(c)).toBeGreaterThan(0);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    expect(await payHolds(c)).toBe(0);
  });

  it("only the GST and surcharge are asked when the sponsor was invoiced first, and those are cancelled", async () => {
    const plan = await scheduled("INVOICE", {
      cap: 3,
      set: 3,
      terms: { overageBehavior: "CHARGE_MEMBER" },
    });
    await bill(plan);
    await prisma.mentorship.update({
      where: { id: plan.eventId },
      data: { sessionsPerWeek: 4 },
    });
    await schedule(plan);
    const c = await withCharge(plan);
    expect(await asked(c)).toEqual([ON_TOP]);
    await held(planOf(c), 3);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    expect(await asked(c)).toEqual([]);
    expect(await bears(planOf(c))).toBe(3 * SESSION);
    expect(await allFindingsOf(c)).toEqual([]);
  });
});

describe("a charge that lapsed, whose session's price went back to the sponsor", () => {
  const close = async (c: Charge) => {
    await held(planOf(c), 3);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
  };
  const lapse = STATES.lapsed;

  it("billed with its booking on an issued invoice: a note without GST credits the rest", async () => {
    const c = await booked("INVOICE");
    await lapse(c);
    const { invoiceId } = await bill(c);
    await close(c);
    expect((await notesOn(invoiceId!)).map((n) => n.totalPaise)).toEqual([
      SESSION,
      (BASE * 3) / 4,
    ]);
    expect(await bears(planOf(c))).toBe(SPONSOR_LEFT);
    expect(await allFindingsOf(c)).toEqual([]);
    await refund(c);
    expect(await bears(planOf(c))).toBe(0);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it.each([
    ["not invoiced yet", false],
    ["on an issued invoice", true],
  ])("on a payment of its own, %s", async (_, invoiced) => {
    const c = await booked("INVOICE");
    await bill(c);
    await lapse(c);
    if (invoiced) await bill(c);
    await close(c);
    expect(await bears(planOf(c))).toBe(SPONSOR_LEFT);
    expect(await allFindingsOf(c)).toEqual([]);
    await refund(c);
    expect(await bears(planOf(c))).toBe(0);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it.each([
    ["nothing", 0],
    ["part of it", 100_000],
  ])("from a wallet that held %s, its debt goes too", async (_, left) => {
    const c = await booked("WALLET");
    await setWallet(c, left);
    await lapse(c);
    await close(c);
    expect(await borne(c)).toBe(SPONSOR_LEFT);
    expect(await asked(c)).toEqual([]);
    expect(await allFindingsOf(c)).toEqual([]);
    await refund(c);
    expect(await borne(c)).toBe(0);
    expect(await allFindingsOf(c)).toEqual([]);
  });
});

/** What the books say the sponsor paid from its wallet for the plan, and owes for it. */
async function borne({ parentId }: Pick<Charge, "parentId">) {
  const payments = await prisma.payment.findMany({
    where: { OR: [{ id: parentId }, { parentPaymentId: parentId }] },
    select: { id: true },
  });
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      transaction: { paymentId: { in: payments.map((p) => p.id) } },
      account: { kind: { in: ["WALLET", "ORG_RECEIVABLE"] } },
    },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (n, e) => n + Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1),
    0,
  );
}

/** The wallet pays for something else, so only `left` is on it. */
async function setWallet({ orgId }: Pick<Charge, "orgId">, left: number) {
  const { postLedgerTxn } = await import("../../../lib/payments/ledger/post");
  await prisma.$transaction(async (tx) => {
    const account = await tx.billingAccount.findFirstOrThrow({
      where: { ownerOrgId: orgId },
      select: { id: true, walletBalancePaise: true },
    });
    const amountPaise = Number(account.walletBalancePaise) - left;
    await tx.billingAccount.update({
      where: { id: account.id },
      data: { walletBalancePaise: left },
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `seed-spent:${orgId}`,
      kind: "TOPUP",
      postings: [
        {
          account: { kind: "WALLET", organizationId: orgId },
          direction: "DEBIT",
          amountPaise,
        },
        { account: { kind: "CASH" }, direction: "CREDIT", amountPaise },
      ],
    });
  });
}

describe.each(["LICENSE", "INVOICE", "WALLET"] as const)(
  "%s: one charge for two sessions of five past a limit of three, one of them held",
  (funding) => {
    const two = async (state: keyof typeof STATES) => {
      const c = await booked(funding, { sessions: 5 });
      expect((await side(c)).amount).toBe(2 * EXTRA);
      if (state === "paid") await pay(c, 2 * EXTRA);
      else await STATES[state](c);
      await held(planOf(c), 4);
      await drop(planOf(c));
      return c;
    };

    it("paid: half comes back, the charge stands, and a refund of the plan returns only the rest", async () => {
      const c = await two("paid");
      await cancelPlan(planOf(c), "learner");
      await sweepOwed(c.sideId);
      expect((await side(c)).back).toBe(EXTRA);
      expect(await meters(c)).toEqual({ used: 4, past: 1 });
      expect(await allFindingsOf(c)).toEqual([]);
      await endPlan(planOf(c));
      await sweepOwed(c.sideId);
      expect((await side(c)).back).toBe(EXTRA);
      await refund(c);
      await sweepOwed(c.sideId);
      expect((await side(c)).back).toBe(2 * EXTRA);
      expect(await refundsOf(c)).toBe(2);
      expect(await meters(c)).toEqual({ used: 0, past: 0 });
      expect(await allFindingsOf(c)).toEqual([]);
    });

    it.each([
      ["with no order open", false],
      ["with an order open", true],
    ])("not paid, %s: half is still asked", async (_, open) => {
      const c = await two("unpaid");
      if (open) await retry(c);
      const before = await side(c);
      await cancelPlan(planOf(c), "learner");
      expect(await asked(c)).toEqual([EXTRA]);
      expect(await bells(c)).toHaveLength(1);
      expect(await allFindingsOf(c)).toEqual([]);
      if (open) {
        // The old order is for both sessions: a payment on it goes back whole.
        await pay({ sideId: await paymentOn(before.intent) }, 2 * EXTRA);
        await sweepOwed(await paymentOn(before.intent));
        expect(
          (await side({ sideId: await paymentOn(before.intent) })).back,
        ).toBe(2 * EXTRA);
        expect(await asked(c)).toEqual([EXTRA]);
      }
      await retry(c);
      await pay(c, EXTRA);
      expect(await asked(c)).toEqual([]);
      expect(await side(c)).toMatchObject({
        status: "SUCCEEDED",
        amount: EXTRA,
        back: 0,
      });
      expect(await payHolds(c)).toBe(0);
      expect(await allFindingsOf(c)).toEqual([]);
      await refund(c);
      await sweepOwed(c.sideId);
      expect((await side(c)).back).toBe(EXTRA);
      expect(await allFindingsOf(c)).toEqual([]);
    });

    it("lapsed: the sponsor keeps the held one's price, and the member can still pay it", async () => {
      const c = await two("lapsed");
      await cancelPlan(planOf(c), "learner");
      expect(await asked(c)).toEqual([EXTRA]);
      const before = await borne(c);
      expect(await allFindingsOf(c)).toEqual([]);
      await retry(c);
      await pay(c, EXTRA);
      expect(before - (await borne(c))).toBe(funding === "LICENSE" ? 0 : BASE);
      expect(await allFindingsOf(c)).toEqual([]);
      await refund(c);
      await sweepOwed(c.sideId);
      expect(await borne(c)).toBe(0);
      expect((await side(c)).back).toBe(EXTRA);
      expect(await allFindingsOf(c)).toEqual([]);
    });
  },
);

describe.each(["LICENSE", "INVOICE", "WALLET"] as const)(
  "%s: two extra sessions of five, one never held and the other ruled missed later",
  (funding) => {
    it("everything comes off in two steps, and the sponsor bears no part of either session's charge", async () => {
      const sponsor: number[] = [];
      for (const state of ["paid", "unpaid", "lapsed", "billed"] as const) {
        const c = await booked(funding, { sessions: 5 });
        if (state === "paid") await pay(c, 2 * EXTRA);
        else if (state !== "unpaid") await STATES.lapsed(c);
        if (state === "billed") await bill(c);
        await held(planOf(c), 3);
        const fourth = await parked(planOf(c), 1);
        await drop(planOf(c));
        await cancelPlan(planOf(c), "learner");
        await sweepOwed(c.sideId);
        expect(await meters(c)).toEqual({ used: 4, past: 1 });
        expect(await allFindingsOf(c)).toEqual([]);

        await rule(planOf(c), fourth, "PLATFORM_OUTAGE");
        await sweepOwed(c.parentId);
        await sweepOwed(c.sideId);
        expect((await side(c)).back).toBe(state === "paid" ? 2 * EXTRA : 0);
        expect(await asked(c)).toEqual([]);
        expect(await meters(c)).toEqual({ used: 3, past: 0 });
        expect(await payHolds(c)).toBe(0);
        expect(await allFindingsOf(c)).toEqual([]);
        sponsor.push(await borne(c));
      }
      // A second refund is worked out on what the booking costs by then, which a lapsed charge had made lower.
      const lapsed = funding === "LICENSE" ? 0 : 695_185;
      const paid = funding === "LICENSE" ? 0 : 702_000;
      expect(sponsor).toEqual([paid, paid, lapsed, lapsed]);
    });
  },
);

const paymentOn = async (paymentIntent: string) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { paymentIntent },
      select: { id: true },
    })
  ).id;
