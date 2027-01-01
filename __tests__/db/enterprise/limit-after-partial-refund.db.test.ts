/**
 * What a refund of part of a booking gives back of the sponsor organisation's limit, on real Postgres: a session that
 * was held, or that the learner cancelled too late for a full refund, keeps its place, and a small refund gives back
 * nothing. A refund of the whole price gives back everything.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  cancelPlan,
  drop,
  endPlan,
  EXTRA,
  held,
  type Live,
  meters,
  noRefundTerms,
  parked,
  rule,
  schedule,
  scheduled,
  SESSION,
  standing,
  takeOffPlan,
} from "./harness-extra-session";
import {
  book,
  type CheckoutBody,
  type Member,
  ofOrg,
  poolMember,
  seatMember,
} from "./harness-mentorship-limit";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import {
  classCheckoutInput,
  seedClassUnderWay,
  soldUnderTwoDayLadder,
} from "../booking/harness-class-series";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";
import { leaveAsShown } from "../booking/harness-seat-leave";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import { allFindingsOf, pay, refund } from "./harness-member-charge";
import {
  booked as bookedPlan,
  planOf,
  withCharge,
} from "./harness-member-plan";

runAsRegisteredPlatform();

const usedBy = async ({ orgId }: Pick<Member, "orgId">) => {
  const { engagementsUsed, consumedPaise } =
    await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(orgId),
      select: { engagementsUsed: true, consumedPaise: true },
    });
  return { used: engagementsUsed, paise: Number(consumedPaise) };
};
const soon = async (plan: Live, hours: number) => {
  const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: (await standing(plan))[0].id },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
};

describe("a mentorship of four sessions", () => {
  it.each([
    ["the learner cancels", (plan: Live) => cancelPlan(plan, "learner")],
    ["the expert cancels", (plan: Live) => cancelPlan(plan, "expert")],
    ["the plan ends", endPlan],
  ])(
    "two set, one held and one dropped, %s: the held one still counts",
    async (_, close) => {
      const plan = await scheduled("LICENSE", { set: 2 });
      await held(plan, 1);
      await drop(plan);
      await close(plan);
      expect((await meters(plan)).used).toBe(1);
      expect(await allFindingsOf(plan)).toEqual([]);
      await refund(plan);
      expect((await meters(plan)).used).toBe(0);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it.each([
    ["one hour", 1],
    ["ten hours", 10],
  ])("one cancelled %s before its start still counts", async (_, hours) => {
    const plan = await scheduled("LICENSE", { set: 2 });
    await held(plan, 1);
    await soon(plan, hours);
    await cancelPlan(plan, "learner");
    expect((await meters(plan)).used).toBe(2);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("one cut short and cancelled on terms that refund nothing counts, until it is ruled missed by the expert", async () => {
    const plan = await scheduled("LICENSE", { set: 2 });
    await noRefundTerms(plan);
    await held(plan, 1);
    const second = await parked(plan, 0);
    await rule(plan, second, "CUT_SHORT");
    await cancelPlan(plan, "learner");
    expect((await meters(plan)).used).toBe(2);
    await rule(plan, second, "HOST_ABSENT");
    await sweepOwed(plan.parentId);
    expect((await meters(plan)).used).toBe(1);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("one waiting for its verdict counts, until it is ruled our outage", async () => {
    const plan = await scheduled("LICENSE", { set: 2 });
    await held(plan, 1);
    const second = await parked(plan, 0);
    await cancelPlan(plan, "learner");
    expect((await meters(plan)).used).toBe(2);
    await rule(plan, second, "PLATFORM_OUTAGE");
    await sweepOwed(plan.parentId);
    expect((await meters(plan)).used).toBe(1);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("four refunds of ₹1.00 give nothing back, and goodwill for a whole session never frees one that was held", async () => {
    const plan = await scheduled("LICENSE");
    for (let i = 0; i < 4; i += 1) await refund(plan, 100);
    expect((await meters(plan)).used).toBe(4);
    await held(plan, 4);
    await refund(plan, SESSION, "GOODWILL");
    expect((await meters(plan)).used).toBe(4);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("a quarter refunded with all four held, then two of them ruled not held: the next quarter gives back both, as one refund of half does", async () => {
    for (const quarters of [[1, 1], [2]]) {
      const plan = await scheduled("LICENSE");
      await held(plan, 4);
      const [last, third] = await standing(plan);
      for (const [n, sessions] of quarters.entries()) {
        if (n === quarters.length - 1) {
          await rule(plan, last.id, "PLATFORM_OUTAGE");
          await rule(plan, third.id, "PLATFORM_OUTAGE");
        }
        await refund(plan, sessions * SESSION, "GOODWILL");
      }
      expect((await meters(plan)).used).toBe(2);
      expect(await allFindingsOf(plan)).toEqual([]);
    }
  });

  it("refunded by a quarter while its sessions are ahead, twice, then one is replaced: each quarter gives back one", async () => {
    const plan = await scheduled("LICENSE");
    await refund(plan, SESSION);
    expect((await meters(plan)).used).toBe(3);
    await drop(plan);
    await schedule(plan);
    expect((await meters(plan)).used).toBe(4);
    await refund(plan, SESSION);
    expect((await meters(plan)).used).toBe(3);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("the session its member paid for goes back first: a refund of another whole session still gives one use back", async () => {
    const c = await bookedPlan("INVOICE");
    await pay(c, EXTRA);
    await drop(planOf(c));
    await takeOffPlan(c);
    expect((await meters(c)).used).toBe(3);
    await refund(c, SESSION, "GOODWILL");
    expect((await meters(c)).used).toBe(2);
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("on a pool of rupees, two refunds of a quarter give back what one of half does", async () => {
    for (const quarters of [[1, 1], [2]]) {
      const plan = await scheduled("WALLET", {
        pool: { creditBudgetPaise: 5_000_000 },
      });
      await held(plan, 4);
      const [last, third] = await standing(plan);
      for (const [n, sessions] of quarters.entries()) {
        if (n === quarters.length - 1) {
          await rule(plan, last.id, "PLATFORM_OUTAGE");
          await rule(plan, third.id, "PLATFORM_OUTAGE");
        }
        await refund(plan, sessions * SESSION, "GOODWILL");
      }
      expect(await usedBy(plan)).toEqual({ used: 2, paise: 600_000 });
      expect(await allFindingsOf(plan)).toEqual([]);
    }
  });

  it("on a pool of rupees, the session its member paid for goes back first, then a refund of another", async () => {
    const c = await withCharge(
      await scheduled("WALLET", {
        pool: { creditBudgetPaise: 900_000, overageBehavior: "CHARGE_MEMBER" },
      }),
    );
    await pay(c);
    const before = await usedBy(c);
    await drop(planOf(c));
    await takeOffPlan(c);
    expect(await usedBy(c)).toEqual({
      used: 3,
      paise: before.paise - 300_000,
    });
    await refund(c, SESSION, "GOODWILL");
    expect(await usedBy(c)).toEqual({
      used: 2,
      paise: before.paise - 600_000,
    });
    expect(await allFindingsOf(c)).toEqual([]);
  });

  it("on a pool of rupees, a quarter refunded, one replaced, a quarter refunded: each quarter gives back ₹3,000.00", async () => {
    const plan = await scheduled("WALLET", {
      pool: { creditBudgetPaise: 5_000_000 },
    });
    await refund(plan, SESSION);
    expect(await usedBy(plan)).toEqual({ used: 3, paise: 900_000 });
    await drop(plan);
    await schedule(plan);
    expect(await usedBy(plan)).toEqual({ used: 4, paise: 1_200_000 });
    await refund(plan, SESSION);
    expect(await usedBy(plan)).toEqual({ used: 3, paise: 900_000 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("on a pool of rupees, the held session keeps its ₹3,000.00", async () => {
    const plan = await scheduled("WALLET", {
      set: 2,
      pool: { creditBudgetPaise: 5_000_000 },
    });
    expect(await usedBy(plan)).toEqual({ used: 2, paise: 600_000 });
    await held(plan, 1);
    await drop(plan);
    await cancelPlan(plan, "learner");
    expect(await usedBy(plan)).toEqual({ used: 1, paise: 300_000 });
    expect(await allFindingsOf(plan)).toEqual([]);
    await refund(plan);
    expect(await usedBy(plan)).toEqual({ used: 0, paise: 0 });
  });
});

/** A member whose licence covers ten sessions books `body`; answers the booking's payment. */
async function booked(
  body: CheckoutBody,
  member = seatMember(10, { overageBehavior: "BLOCK" }),
) {
  const learner = await member;
  await book(learner, body);
  const { id: parentId, amountPaise } = await prisma.payment.findFirstOrThrow({
    where: { userId: learner.userId },
    select: { id: true, amountPaise: true },
  });
  return { ...learner, parentId, amountPaise };
}

async function consultation() {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Limit consultation");
  return consultationCheckout(plan.id, futureAt(6, 10), `q-${randomUUID()}`);
}
const webinar = async () =>
  seatCheckoutInput(
    await seedWebinar({ capacity: 20, price: 200_000 }),
    `q-${randomUUID()}`,
  );

describe.each([
  ["a consultation", consultation],
  ["a webinar seat", webinar],
])("%s", (_, body) => {
  it("keeps its place after a refund of part of the price, and gives it back with the rest", async () => {
    const seat = await booked(await body());
    await refund(seat, 100);
    await refund(seat, seat.amountPaise / 2);
    expect((await usedBy(seat)).used).toBe(1);
    await refund(seat);
    expect((await usedBy(seat)).used).toBe(0);
    expect(await allFindingsOf(seat)).toEqual([]);
  });

  it("on a pool of rupees, once held, keeps its whole price after goodwill", async () => {
    const seat = await booked(
      await body(),
      poolMember({ overageBehavior: "BLOCK", creditBudgetPaise: 5_000_000 }),
    );
    const { paise } = await usedBy(seat);
    await prisma.appointmentOccurrence.updateMany({
      where: { appointment: { payments: { some: { id: seat.parentId } } } },
      data: {
        completionStatus: "COMPLETED",
        startsAt: new Date(Date.now() - 3 * HOUR_MS),
        endsAt: new Date(Date.now() - 2 * HOUR_MS),
      },
    });
    await refund(seat, seat.amountPaise / 2, "GOODWILL");
    expect(await usedBy(seat)).toEqual({ used: 1, paise });
    await refund(seat);
    expect(await usedBy(seat)).toEqual({ used: 0, paise: 0 });
  });
});

describe("a class seat of six sessions", () => {
  async function classSeat(member?: ReturnType<typeof seatMember>) {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { verificationStatus: "VERIFIED" },
    });
    const cls = await seedClassUnderWay(host, {
      price: 1_200_000,
      sessions: 6,
      delivered: 0,
    });
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlanId: true },
    });
    const seat = await booked(
      await classCheckoutInput({ ...cls, classPlanId }, `q-${randomUUID()}`),
      member,
    );
    expect((await usedBy(seat)).used).toBe(6);
    return { ...seat, ...cls };
  }
  type Seat = Awaited<ReturnType<typeof classSeat>>;
  const moved = (
    { occurrenceIds }: Seat,
    session: number,
    hoursFromNow: number,
    completionStatus: "COMPLETED" | "SCHEDULED",
  ) =>
    prisma.appointmentOccurrence.update({
      where: { id: occurrenceIds[session - 1] },
      data: {
        completionStatus,
        startsAt: new Date(Date.now() + hoursFromNow * HOUR_MS),
        endsAt: new Date(Date.now() + (hoursFromNow + 1) * HOUR_MS),
      },
    });
  const leave = async (seat: Seat) => {
    await leaveAsShown({
      kind: "class",
      eventId: seat.classId,
      userId: seat.userId,
    });
    await sweepOwed(seat.parentId);
  };

  it("two held, then the learner leaves: those two still count", async () => {
    const seat = await classSeat();
    await moved(seat, 1, -50, "COMPLETED");
    await moved(seat, 2, -26, "COMPLETED");
    await leave(seat);
    expect((await usedBy(seat)).used).toBe(2);
    expect(await allFindingsOf(seat)).toEqual([]);
    await refund(seat);
    expect((await usedBy(seat)).used).toBe(0);
    expect(await allFindingsOf(seat)).toEqual([]);
  });

  it("one held and two within a day of the leave, refunded by half: all three still count", async () => {
    const seat = await classSeat();
    await moved(seat, 1, -26, "COMPLETED");
    await moved(seat, 2, 5, "SCHEDULED");
    await moved(seat, 3, 10, "SCHEDULED");
    await leave(seat);
    expect((await usedBy(seat)).used).toBe(3);
    expect(await allFindingsOf(seat)).toEqual([]);
  });

  it("one held and two 30 to 40 hours ahead: those two count only on a seat sold under a ladder that wanted 48 hours", async () => {
    for (const [older, used] of [
      [false, 1],
      [true, 3],
    ] as const) {
      const seat = await classSeat();
      await moved(seat, 1, -26, "COMPLETED");
      await moved(seat, 2, 30, "SCHEDULED");
      await moved(seat, 3, 40, "SCHEDULED");
      if (older) {
        const { id } = await prisma.appointmentParticipant.findFirstOrThrow({
          where: { paymentId: seat.parentId },
          select: { id: true },
        });
        await soldUnderTwoDayLadder(id);
      }
      await leave(seat);
      expect((await usedBy(seat)).used).toBe(used);
      expect(await allFindingsOf(seat)).toEqual([]);
    }
  });

  it("three held of six on a limit of five, then the learner leaves: the member's own charge falls by the half refunded", async () => {
    const seat = await classSeat(
      seatMember(5, { overageBehavior: "CHARGE_MEMBER" }),
    );
    const charge = () =>
      prisma.payment.findFirstOrThrow({
        where: { parentPaymentId: seat.parentId },
        select: { amountPaise: true },
      });
    const { amountPaise } = await charge();
    for (const n of [1, 2, 3]) await moved(seat, n, -26 * (4 - n), "COMPLETED");
    await leave(seat);
    expect(
      Math.abs((await charge()).amountPaise - amountPaise / 2),
    ).toBeLessThanOrEqual(2);
    expect((await usedBy(seat)).used).toBe(3);
    expect(await allFindingsOf(seat)).toEqual([]);
  });

  it("goodwill for a session frees none of the held ones", async () => {
    const seat = await classSeat();
    for (let i = 1; i <= 6; i += 1)
      await moved(seat, i, -150 + i * 5, "COMPLETED");
    await refund(seat, seat.amountPaise / 6, "GOODWILL");
    expect((await usedBy(seat)).used).toBe(6);
    expect(await allFindingsOf(seat)).toEqual([]);
  });
});
