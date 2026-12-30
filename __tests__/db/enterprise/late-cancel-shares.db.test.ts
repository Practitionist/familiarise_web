/**
 * A booking cancelled late and refunded in part, on real Postgres: a member's own charge follows the share of the
 * price that went back, and so does a sponsor organisation's budget in rupees. A limit counted in sessions keeps the
 * session as used.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import "./harness-overage-door";
import "../booking/harness-cancel-route";
import {
  type CheckoutBody,
  book,
  ofOrg,
  poolMember,
} from "./harness-mentorship-limit";
import {
  cancelPlan,
  held,
  type Live,
  scheduled,
  standing,
} from "./harness-extra-session";
import { GET as chargesPage } from "../../../app/api/overage/route";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { HOUR_MS } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import {
  BASE,
  CARVED,
  SEAT,
  type CarvedSeat,
  seedJournalledSeat,
} from "../booking/harness-overage";
import { sessionUser } from "../booking/harness-session";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import {
  addressedOrg,
  allFindingsOf,
  bill,
  booksOf,
  fail,
  pay,
  refund,
  retry as retryAs,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const HALF = CARVED / 2;
const asked = async ({ userId }: Pick<CarvedSeat, "userId">) => {
  sessionUser.current = { id: userId };
  const { charges } = await (await chargesPage()).json();
  return charges.map((c: { amountPaise: number }) => c.amountPaise);
};
const retry = async (seat: CarvedSeat) => {
  sessionUser.current = { id: seat.userId };
  await retryAs(seat);
};
const sideOf = async (paymentId: string) => {
  const { amountPaise, paymentStatus, ...balance } =
    await prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: {
        amountPaise: true,
        paymentStatus: true,
        ...REFUNDABLE_BALANCE_SELECT,
      },
    });
  return {
    status: paymentStatus,
    amount: amountPaise,
    back: amountPaise - refundableBalancePaise(amountPaise, balance),
  };
};
/** The seeded seat has no earnings rows and no journal of its wallet's money, so those two checks are left out. */
const findingsOf = async (seat: Pick<CarvedSeat, "orgId">) =>
  (await allFindingsOf(seat)).filter(
    (kind) => !["EARNINGS_LEDGER_DRIFT", "WALLET_BALANCE_DRIFT"].includes(kind),
  );
const bells = ({ eventId }: Pick<CarvedSeat, "eventId">) =>
  prisma.notificationOutbox.count({
    where: {
      workflowId: "general-announcement",
      entityRef: `overage:${eventId}`,
    },
  });

describe.each(["INVOICE_ACCRUAL", "WALLET"] as const)(
  "%s: a ₹3,000 session, ₹2,400 the sponsor's and ₹600 the member's",
  (rail) => {
    const seated = async () => {
      const seat = await seedJournalledSeat(rail, 1);
      await addressedOrg(seat);
      return seat;
    };

    it("not paid, refunded by half: ₹300 is asked, and a refund of the rest asks nothing", async () => {
      const seat = await seated();
      await refund(seat, HALF);
      expect(await asked(seat)).toEqual([BASE / 2]);
      expect(await bells(seat)).toBe(1);
      expect(await findingsOf(seat)).toEqual([]);
      await refund(seat);
      expect(await asked(seat)).toEqual([]);
      expect(await bells(seat)).toBe(2);
      expect((await booksOf(seat)).org).toBe(0);
      expect(await findingsOf(seat)).toEqual([]);
    });

    it("the ₹300 is paid on a new order, and money on the old one goes back whole", async () => {
      const seat = await seated();
      await retry(seat);
      const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
        where: { id: seat.sideId },
        select: { paymentIntent: true },
      });
      await refund(seat, HALF);
      const { id: oldId } = await prisma.payment.findUniqueOrThrow({
        where: { paymentIntent },
        select: { id: true },
      });
      expect(oldId).not.toBe(seat.sideId);
      await pay({ sideId: oldId }, BASE);
      await sweepOwed(oldId);
      expect((await sideOf(oldId)).back).toBe(BASE);
      await retry(seat);
      await pay(seat, BASE / 2);
      expect(await sideOf(seat.sideId)).toEqual({
        status: "SUCCEEDED",
        amount: BASE / 2,
        back: 0,
      });
      expect(await findingsOf(seat)).toEqual([]);
    });

    it("paid, refunded by half and then by the rest: ₹300 goes back each time", async () => {
      const seat = await seated();
      await pay(seat);
      await refund(seat, HALF);
      await sweepOwed(seat.sideId);
      expect((await sideOf(seat.sideId)).back).toBe(BASE / 2);
      expect(await findingsOf(seat)).toEqual([]);
      await refund(seat);
      await sweepOwed(seat.sideId);
      expect((await sideOf(seat.sideId)).back).toBe(BASE);
      expect(
        await prisma.refund.count({ where: { paymentId: seat.sideId } }),
      ).toBe(2);
      expect(await findingsOf(seat)).toEqual([]);
    });

    it("lapsed: the sponsor bears half of the ₹3,000, and the member who pays after all pays ₹300 of it", async () => {
      const seat = await seated();
      await fail(seat);
      await refund(seat, SEAT / 2);
      expect((await booksOf(seat)).org).toBe(SEAT / 2);
      expect(await asked(seat)).toEqual([BASE / 2]);
      expect(await findingsOf(seat)).toEqual([]);
      // The first order asked ₹600: what arrives on it goes back, and the sponsor's part does not move.
      const first = await prisma.payment.findUniqueOrThrow({
        where: { paymentIntent: seat.sideOrder },
        select: { id: true },
      });
      await pay({ sideId: first.id }, BASE);
      await sweepOwed(first.id);
      expect((await sideOf(first.id)).back).toBe(BASE);
      expect((await booksOf(seat)).org).toBe(SEAT / 2);
      await retry(seat);
      await pay(seat, BASE / 2);
      expect((await booksOf(seat)).org).toBe(HALF);
      expect(await findingsOf(seat)).toEqual([]);
    });

    it("goodwill leaves the charge as it is, paid or not", async () => {
      for (const paid of [true, false]) {
        const seat = await seated();
        if (paid) await pay(seat);
        await refund(seat, HALF, "GOODWILL");
        await sweepOwed(seat.sideId);
        expect(await sideOf(seat.sideId)).toMatchObject({
          amount: BASE,
          back: 0,
        });
        expect(await bells(seat)).toBe(0);
        expect(await findingsOf(seat)).toEqual([]);
      }
    });
  },
);

it("lapsed after its booking was invoiced: what the note leaves is what is still owed and still asked", async () => {
  const seat = await seedJournalledSeat("INVOICE_ACCRUAL", 1);
  await addressedOrg(seat);
  await bill(seat);
  await fail(seat);
  await bill(seat);
  await refund(seat, HALF);
  expect((await booksOf(seat)).org).toBe(SEAT / 2);
  expect(await asked(seat)).toEqual([BASE / 2]);
  expect(await findingsOf(seat)).toEqual([]);
  await refund(seat);
  expect((await booksOf(seat)).org).toBe(0);
  expect(await asked(seat)).toEqual([]);
  expect(await findingsOf(seat)).toEqual([]);
});

describe("a budget in rupees", () => {
  const budget = { creditBudgetPaise: 5_000_000 };
  const used = async (orgId: string) => {
    const { engagementsUsed, consumedPaise } =
      await prisma.programAssignment.findFirstOrThrow({
        where: ofOrg(orgId),
        select: { engagementsUsed: true, consumedPaise: true },
      });
    return { used: engagementsUsed, paise: Number(consumedPaise) };
  };

  it("a seat refunded by half gives half of it back, and stays used", async () => {
    const member = await poolMember({ overageBehavior: "BLOCK", ...budget });
    const body: CheckoutBody = seatCheckoutInput(
      await seedWebinar({ capacity: 20, price: 200_000 }),
      `q-${randomUUID()}`,
    );
    await book(member, body);
    const { id: parentId, amountPaise } = await prisma.payment.findFirstOrThrow(
      {
        where: { userId: member.userId },
        select: { id: true, amountPaise: true },
      },
    );
    const { paise } = await used(member.orgId);
    await refund({ parentId }, amountPaise / 2);
    expect(await used(member.orgId)).toEqual({ used: 1, paise: paise / 2 });
    expect(await findingsOf(member)).toEqual([]);
  });

  const cancelledIn = async (hours: number) => {
    const plan: Live = await scheduled("WALLET", { set: 2, pool: budget });
    await held(plan, 1);
    const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
    await prisma.appointmentOccurrence.update({
      where: { id: (await standing(plan))[0].id },
      data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    });
    await cancelPlan(plan, "learner");
    expect(await allFindingsOf(plan)).toEqual([]);
    return plan;
  };

  it("a mentorship session cancelled ten hours before gives ₹1,500 back, one an hour before gives nothing", async () => {
    expect(await used((await cancelledIn(10)).orgId)).toEqual({
      used: 2,
      paise: 450_000,
    });
    expect(await used((await cancelledIn(1)).orgId)).toEqual({
      used: 2,
      paise: 600_000,
    });
  });
});
