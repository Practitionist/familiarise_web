/**
 * Once a mentorship closes, each payer has paid for the sessions held, and for the part not refunded of one cancelled
 * too late, on real Postgres: what every door shows is what it sends to each of them, and the expert's pay, the
 * platform's fee and the GST follow the sessions, whoever paid for them.
 */
import { NextRequest } from "next/server";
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
  ON_TOP,
  parked,
  priceOf,
  rule,
  schedule,
  scheduled,
  SESSION,
  standing,
  takeOffPlan,
} from "./harness-extra-session";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { settleFailedMemberOverageAsOrg } from "../../../lib/payments/billing/overage-settlement";
import { sessionRefundCharges } from "../../../lib/backoffice/session-refund-charges";
import { recordPlanCancelQuote } from "../../../lib/booking/plan-cancel-quote";
import { ladderOverrideAmount } from "../../../lib/backoffice/refund-doors";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { HOUR_MS } from "../booking/harness";
import { banLearner, sweepOwed } from "../booking/harness-ban";
import {
  previewedCancel,
  shownCancelBody,
} from "../booking/harness-cancel-quote";
import { declareOver } from "../booking/harness-incident";
import { sessionUser } from "../booking/harness-session";
import {
  asked,
  booked,
  type Charge,
  planOf,
  side,
  STATES,
} from "./harness-member-plan";
import {
  allFindingsOf,
  bill,
  notesOn,
  pay,
  refund,
} from "./harness-member-charge";

runAsRegisteredPlatform();

/** Of one session: ₹3,000.00 is the expert's ₹2,400.00 and the platform's ₹600.00, beside ₹540.00 of GST. */
const PAY = 240_000;
const FEE = 60_000;
const GST = 54_000;

/** What the books say each of them keeps of the plan: its booking, and the charges beside it that carry no session's price. */
async function kept({ parentId }: Pick<Live, "parentId">) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId: parentId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const of = (kind: string) =>
    entries
      .filter((e) => e.account.kind === kind)
      .reduce(
        (sum, e) =>
          sum + Number(e.amountPaise) * (e.direction === "CREDIT" ? 1 : -1),
        0,
      );
  const pay = await prisma.expertEarnings.aggregate({
    where: { paymentId: parentId },
    _sum: { expertSharePaise: true, refundedSharePaise: true },
  });
  expect(
    Number(pay._sum.expertSharePaise) - Number(pay._sum.refundedSharePaise),
  ).toBe(of("EXPERT_PAYABLE"));
  return {
    pay: of("EXPERT_PAYABLE"),
    fee: of("PLATFORM_FEE"),
    gst: of("GST_PAYABLE"),
  };
}
const sessionsKept = (n: number) => ({
  pay: n * PAY,
  fee: n * FEE,
  gst: n * GST,
});

/** Every rupee refunded on the booking so far. */
const sent = async ({ parentId }: Pick<Live, "parentId">) =>
  Number(
    (
      await prisma.refund.aggregate({
        where: { paymentId: parentId, status: "SUCCEEDED" },
        _sum: { amountPaise: true },
      })
    )._sum.amountPaise ?? 0,
  );
const startsIn = async (plan: Live, hours: number) => {
  const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: (await standing(plan))[0].id },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
};
/** What the cancel dialog says to the learner, before they press it. */
async function shown(plan: Live) {
  sessionUser.current = {
    id: plan.userId,
    role: "USER",
    learnerProfileId: plan.learnerProfileId,
    expertProfileId: null,
  };
  const quote = await previewedCancel(plan.appointmentId);
  if (quote.paid === false) throw new Error("not paid");
  return {
    booking: quote.estimatedRefundPaise,
    member: quote.memberRefundPaise,
    cancelled: quote.memberCancelledPaise,
  };
}
const outcome = async (c: Charge) => {
  await sweepOwed(c.sideId);
  return { booking: await sent(c), member: (await side(c)).back };
};

describe.each(["INVOICE", "WALLET"] as const)("%s", (funding) => {
  describe.each(["paid", "unpaid", "lapsed"] as const)(
    "the member's extra session %s",
    (state) => {
      const plan = async (heldCount: number) => {
        const c = await booked(funding);
        await STATES[state](c);
        await held(planOf(c), heldCount);
        return c;
      };
      const paid = state === "paid";
      // A lapsed charge's ₹3,000.00 is the sponsor's again, so it is part of the sponsor's own refund.
      const base = state === "lapsed" ? 0 : 300_000;

      it("one of four not held: the dialog names what each gets, and three sessions stay paid for", async () => {
        const c = await plan(3);
        await drop(planOf(c));
        const said = await shown(planOf(c));
        expect(said).toEqual({
          booking: SESSION - base,
          member: paid ? EXTRA : 0,
          cancelled: paid ? 0 : EXTRA,
        });
        await cancelPlan(planOf(c), "learner");
        expect(await outcome(c)).toEqual({
          booking: said.booking,
          member: said.member,
        });
        expect(await bears(planOf(c))).toBe(3 * SESSION);
        expect(await kept(c)).toEqual(sessionsKept(3));
        expect(await allFindingsOf(c)).toEqual([]);
      });

      it("two of four not held: the member's comes off first, and once", async () => {
        const c = await plan(2);
        await drop(planOf(c));
        await drop(planOf(c));
        const said = await shown(planOf(c));
        expect(said.booking).toBe(2 * SESSION - base);
        await cancelPlan(planOf(c), "expert");
        expect(await outcome(c)).toEqual({
          booking: said.booking,
          member: said.member,
        });
        expect(await bears(planOf(c))).toBe(2 * SESSION);
        expect(await kept(c)).toEqual(sessionsKept(2));
        expect(await allFindingsOf(c)).toEqual([]);
      });

      it("the extra one cancelled ten hours before: each gets half of its own part", async () => {
        const c = await plan(3);
        await startsIn(planOf(c), 10);
        const said = await shown(planOf(c));
        expect(said).toEqual({
          booking: (SESSION - base) / 2,
          member: paid ? EXTRA / 2 : 0,
          cancelled: paid ? 0 : EXTRA / 2,
        });
        await cancelPlan(planOf(c), "learner");
        expect(await outcome(c)).toEqual({
          booking: said.booking,
          member: said.member,
        });
        expect(await asked(c)).toEqual(paid ? [] : [EXTRA / 2]);
        expect(await kept(c)).toEqual(sessionsKept(3.5));
        expect(await meters(c)).toEqual({ used: 4, past: 1 });
        expect(await allFindingsOf(c)).toEqual([]);
        // Closing again returns nothing more.
        await endPlan(planOf(c));
        expect(await outcome(c)).toEqual({
          booking: said.booking,
          member: said.member,
        });
      });

      it("cancelled an hour before: nothing goes back to anyone", async () => {
        const c = await plan(3);
        await startsIn(planOf(c), 1);
        expect(await shown(planOf(c))).toEqual({
          booking: 0,
          member: 0,
          cancelled: 0,
        });
        await cancelPlan(planOf(c), "learner");
        expect(await outcome(c)).toEqual({ booking: 0, member: 0 });
        expect(await kept(c)).toEqual(sessionsKept(4));
        expect(await allFindingsOf(c)).toEqual([]);
      });

      it("a refund by hand while it runs comes off the sponsor's part; the close pays only the rest", async () => {
        const c = await plan(3);
        await refund(c, 20_000);
        expect((await side(c)).back).toBe(0);
        await drop(planOf(c));
        const said = await shown(planOf(c));
        expect(said.booking).toBe(SESSION - base - 20_000);
        await cancelPlan(planOf(c), "learner");
        expect(await outcome(c)).toEqual({
          booking: SESSION - base,
          member: paid ? EXTRA : 0,
        });
        expect(await kept(c)).toEqual(sessionsKept(3));
        expect(await allFindingsOf(c)).toEqual([]);
      });

      it("a refund by hand above the sponsor's part: the close owes it nothing, and still settles the member's", async () => {
        const c = await plan(3);
        await refund(c, SESSION);
        await drop(planOf(c));
        const said = await shown(planOf(c));
        expect(said.booking).toBe(0);
        await cancelPlan(planOf(c), "learner");
        expect(await outcome(c)).toEqual({
          booking: SESSION,
          member: paid ? EXTRA : 0,
        });
        expect((await kept(c)).pay).toBe(3 * PAY);
        expect(await allFindingsOf(c)).toEqual([]);
      });

      it("ruled missed after it ended: the operator's figures are what is sent", async () => {
        const c = await plan(3);
        const fourth = await parked(planOf(c), 0);
        await endPlan(planOf(c));
        const charges = await prisma.$transaction((tx) =>
          sessionRefundCharges(tx, fourth, "HOST_ABSENT"),
        );
        await rule(planOf(c), fourth, "HOST_ABSENT");
        await endPlan(planOf(c));
        const got = await outcome(c);
        expect(got).toEqual({
          booking: SESSION - base,
          member: paid ? EXTRA : 0,
        });
        expect(
          charges.map(({ paymentId, newPaise }) => [paymentId, newPaise]),
        ).toEqual([
          [c.parentId, got.booking],
          ...(paid ? [[c.sideId, got.member]] : []),
        ]);
        expect(await kept(c)).toEqual(sessionsKept(3));
        expect(await allFindingsOf(c)).toEqual([]);
      });

      it("a ban ends it: what is recorded is what is sent", async () => {
        const c = await plan(3);
        await drop(planOf(c));
        await banLearner(c.userId);
        await sweepOwed(c.parentId);
        expect(await outcome(c)).toEqual({
          booking: SESSION - base,
          member: paid ? EXTRA : 0,
        });
        expect(await kept(c)).toEqual(sessionsKept(3));
        expect(await allFindingsOf(c)).toEqual([]);
      });
    },
  );

  it("taken off the running plan by our team: the member's part goes back at once, and the close returns nothing more", async () => {
    const c = await booked(funding);
    await pay(c, EXTRA);
    await held(planOf(c), 2);
    await drop(planOf(c));
    const said = await takeOffPlan(c);
    expect(said).toEqual({ paise: SESSION - 300_000, memberPaise: EXTRA });
    expect(await outcome(c)).toEqual({
      booking: said.paise,
      member: said.memberPaise,
    });
    expect(await meters(c)).toEqual({ used: 3, past: 0 });
    expect(await kept(c)).toEqual(sessionsKept(3));
    expect(await allFindingsOf(c)).toEqual([]);

    await held(planOf(c), 3);
    await endPlan(planOf(c));
    expect(await outcome(c)).toEqual({
      booking: said.paise,
      member: said.memberPaise,
    });
    expect(await kept(c)).toEqual(sessionsKept(3));
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("taken off while another may still be set: the member's part waits, the one set later is paid for once, and the close returns nothing more", async () => {
    // Five sold, four set, the fourth past the limit. It is dropped, and one session comes off the plan.
    const c = await booked(funding, { sessions: 5, set: 4 });
    await pay(c, EXTRA);
    await drop(planOf(c));
    const said = await takeOffPlan(c);
    expect(said).toEqual({ paise: SESSION, memberPaise: 0 });
    expect((await side(c)).back).toBe(0);

    await schedule(planOf(c));
    expect(await meters(c)).toEqual({ used: 4, past: 1 });
    expect(await asked(c)).toEqual([]);
    await held(planOf(c), 4);
    await endPlan(planOf(c));
    expect(await outcome(c)).toEqual({ booking: SESSION, member: 0 });
    expect(await bears(planOf(c))).toBe(4 * SESSION - 300_000);
    expect(await kept(c)).toEqual(sessionsKept(4));
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("lost to an incident past the plan's end, before it closed: its price and the member's part go back at once", async () => {
    const c = await booked(funding);
    await pay(c, EXTRA);
    await held(planOf(c), 4);
    await prisma.mentorship.update({
      where: { id: c.planId },
      data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
    });
    // The learner had joined before the sessions the harness puts in the past.
    const joinedAt = new Date(Date.now() - 90 * 24 * HOUR_MS);
    await prisma.appointmentParticipant.updateMany({
      where: { appointmentId: c.appointmentId },
      data: { createdAt: joinedAt, holdStartedAt: null },
    });
    await prisma.payment.update({
      where: { id: c.parentId },
      data: { createdAt: joinedAt },
    });
    const [last] = await standing(planOf(c));
    await declareOver(last.startsAt, c.sold.host.userId);
    await sweepOwed(c.parentId);
    expect(await outcome(c)).toEqual({
      booking: SESSION - 300_000,
      member: EXTRA,
    });
    expect(await kept(c)).toEqual(sessionsKept(3));
    await endPlan(planOf(c));
    expect(await outcome(c)).toEqual({
      booking: SESSION - 300_000,
      member: EXTRA,
    });
    expect(await kept(c)).toEqual(sessionsKept(3));
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("a staff refund at a rung of its own prices the sponsor's part", async () => {
    const c = await booked(funding);
    await pay(c, EXTRA);
    await held(planOf(c), 3);
    await drop(planOf(c));
    const { amountPaise } = await ladderOverrideAmount(c.parentId, 100);
    expect(amountPaise).toBe(SESSION - 300_000);
  });

  it("the sponsor pays the extra one itself, and it is cancelled ten hours before: half of what it added goes back", async () => {
    const plan = await scheduled(funding, { cap: 3 });
    await held(plan, 3);
    await startsIn(plan, 10);
    const said = await shown(plan);
    expect(said.booking).toBe((SESSION + ON_TOP) / 2);
    await cancelPlan(plan, "learner");
    expect(await sent(plan)).toBe(said.booking);
    expect(await bears(plan)).toBe(priceOf(plan, 3.5, 0.5));
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("four of five held, the two extras charged as one or as two, with a refund by hand or without: the sponsor pays for four and one extra", async () => {
    for (const together of [true, false]) {
      for (const byHand of [0, 10_000]) {
        const plan = await scheduled(funding, {
          cap: 3,
          sessions: 5,
          set: together ? 5 : 4,
        });
        if (!together) {
          await prisma.mentorship.update({
            where: { id: plan.eventId },
            data: { sessionsPerWeek: 5 },
          });
          await schedule(plan);
        }
        await held(plan, 4);
        if (byHand > 0) await refund(plan, byHand);
        await drop(plan);
        await cancelPlan(plan, "learner");
        expect(await bears(plan)).toBe(priceOf(plan, 4, 1));
        expect(await meters(plan)).toEqual({ used: 4, past: 1 });
        expect(await allFindingsOf(plan)).toEqual([]);
      }
    }
  });
});

describe("a licence", () => {
  it("its booking shows a quarter given back with no money moving, and the held extra one stays charged in full, together or one by one", async () => {
    for (const together of [true, false]) {
      const plan = await scheduled("LICENSE", {
        cap: 3,
        sessions: 5,
        set: together ? 5 : 4,
      });
      if (!together) {
        await prisma.mentorship.update({
          where: { id: plan.eventId },
          data: { sessionsPerWeek: 5 },
        });
        await schedule(plan);
      }
      await held(plan, 4);
      await drop(plan);
      await cancelPlan(plan, "learner");
      expect(await sent(plan)).toBe(SESSION);
      expect(await bears(plan)).toBe(EXTRA);
      expect((await kept(plan)).pay).toBe(4 * PAY);
      expect(await allFindingsOf(plan)).toEqual([]);
    }
  });

  it("a lapsed charge for two extras settled to the sponsor: the one never held goes back, the held one stays", async () => {
    const c = await booked("LICENSE", { sessions: 5 });
    await STATES.lapsed(c);
    await prisma.$transaction((tx) =>
      settleFailedMemberOverageAsOrg(tx, {
        organizationId: c.orgId,
        overageEventId: c.eventId,
      }),
    );
    expect(await bears(planOf(c))).toBe(2 * EXTRA);
    await held(planOf(c), 4);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    expect(await bears(planOf(c))).toBe(EXTRA);
    expect(await meters(c)).toEqual({ used: 4, past: 1 });
    expect(await asked(c)).toEqual([]);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("the extra one cancelled ten hours before: half of the ₹3,354.00 goes back, an hour before none", async () => {
    for (const [hours, left] of [
      [10, EXTRA / 2],
      [1, EXTRA],
    ]) {
      const plan = await scheduled("LICENSE", { cap: 3 });
      await held(plan, 3);
      await startsIn(plan, hours);
      await cancelPlan(plan, "learner");
      expect(await bears(plan)).toBe(left);
      expect(await allFindingsOf(plan)).toEqual([]);
    }
  });
});

it("on an issued invoice, the sponsor's ₹540.00 is a credit note of GST alone", async () => {
  const c = await booked("INVOICE");
  await pay(c, EXTRA);
  const { invoiceId } = await bill(c);
  await held(planOf(c), 3);
  await drop(planOf(c));
  await cancelPlan(planOf(c), "learner");
  expect(await notesOn(invoiceId!)).toEqual([
    expect.objectContaining({ totalPaise: GST, gstPaise: GST }),
  ]);
  expect(await allFindingsOf(c)).toEqual([]);
});

describe("a plan priced before each payer was", () => {
  /** The refund in flight, and the quote stored with it, as the booking's payment alone was priced: a quarter of it. */
  it("a cancel in flight settles, its quote is still read, and nothing is sent twice", async () => {
    const c = await booked("INVOICE", { sessions: 5 });
    await pay(c, 2 * EXTRA);
    await held(planOf(c), 3);
    const fourth = await parked(planOf(c), 1);
    await drop(planOf(c));
    await cancelPlan(planOf(c), "learner");
    expect((await outcome(c)).member).toBe(EXTRA);
    const { context } = await prisma.systemEvent.findFirstOrThrow({
      where: { correlationId: `plan-cancel-quote:${c.appointmentId}` },
      select: { context: true },
    });
    const stored = JSON.parse(JSON.stringify(context));
    expect(stored.quote.payers).toBeDefined();
    delete stored.quote.payers;
    await prisma.$transaction((tx) =>
      recordPlanCancelQuote(tx, { appointmentId: c.appointmentId, ...stored }),
    );
    await rule(planOf(c), fourth, "PLATFORM_OUTAGE");
    await sweepOwed(c.parentId);
    const got = await outcome(c);
    expect(got.member).toBe(2 * EXTRA);
    // Never more than two sessions' worth to both of them.
    expect(got.booking).toBeLessThanOrEqual(2 * SESSION);
    expect(await allFindingsOf(c)).toEqual([]);
    await endPlan(planOf(c));
    expect(await outcome(c)).toEqual(got);
  });

  it("a quarter already refunded while it ran the old way comes off what the close owes", async () => {
    const c = await booked("INVOICE");
    await pay(c, EXTRA);
    await held(planOf(c), 3);
    await refund(c, (4 * SESSION - 300_000) / 4);
    await drop(planOf(c));
    await endPlan(planOf(c));
    expect(await outcome(c)).toEqual({
      booking: (4 * SESSION - 300_000) / 4,
      member: EXTRA,
    });
    expect((await kept(c)).pay).toBe(3 * PAY);
    expect(await allFindingsOf(c)).toEqual([]);
  });
});

describe("a cancel confirms what goes back to the member too", () => {
  const post = async (c: Charge, body: object) => {
    const res = await cancelRoute(
      new NextRequest("http://localhost/api/cancel", {
        method: "POST",
        body: JSON.stringify({ reason: "SCHEDULE_CONFLICT", ...body }),
      }),
      { params: Promise.resolve({ appointmentId: c.appointmentId }) },
    );
    return { status: res.status, body: await res.json() };
  };
  /** Three held and the extra one ahead, of which the sponsor already got more than its half back by hand. */
  const ahead = async (paid: boolean) => {
    const c = await booked("INVOICE");
    if (paid) await pay(c, EXTRA);
    await refund(c, 100_000);
    await held(planOf(c), 3);
    sessionUser.current = {
      id: c.userId,
      role: "USER",
      learnerProfileId: c.learnerProfileId,
      expertProfileId: null,
    };
    return c;
  };
  const inHours = async (c: Charge, hours: number) => {
    const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
    await prisma.appointmentOccurrence.update({
      where: { id: (await standing(planOf(c)))[0].id },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    });
  };

  it.each([
    ["paid", true],
    ["not paid", false],
  ])(
    "%s: a click on the half shown before is refused once nothing goes back, though the sponsor's ₹0 is the same",
    async (_, paid) => {
      const c = await ahead(paid);
      await inHours(c, 10);
      const shown = await shownCancelBody(c.appointmentId);
      expect(shown).toMatchObject({
        expectedRefundPaise: 0,
        expectedMemberRefundPaise: paid ? EXTRA / 2 : 0,
        expectedMemberCancelledPaise: paid ? 0 : EXTRA / 2,
      });
      await inHours(c, 1);
      expect(await post(c, shown)).toMatchObject({
        status: 409,
        body: {
          code: "REFUND_QUOTE_CHANGED",
          memberRefundPaise: 0,
          memberCancelledPaise: 0,
        },
      });
      // A click that names no member's part is taken while there is none.
      expect(await post(c, { expectedRefundPaise: 0 })).toMatchObject({
        status: 200,
      });
    },
  );

  it("a click that names no member's part is refused while there is one", async () => {
    const c = await ahead(true);
    await inHours(c, 10);
    expect(await post(c, { expectedRefundPaise: 0 })).toMatchObject({
      status: 409,
      body: { code: "REFUND_QUOTE_CHANGED", memberRefundPaise: EXTRA / 2 },
    });
  });
});
