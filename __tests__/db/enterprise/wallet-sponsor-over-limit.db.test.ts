/** @vitest-environment node */
/** A sponsor that pays from its wallet and has nothing left in its limit: its member books and pays the whole price, and the wallet gives nothing unless their charge lapses. */
import { expect, it } from "vitest";

import {
  cancelAs,
  CHARGE,
  DOORS,
  expertOf,
  KINDS,
  learnerOf,
  PAY,
  PRICE,
  stateOf,
  WALLET,
} from "./harness-member-paid";
import { receivable, spend, walletOf } from "./harness-extra-session";
import { fail, pay, retry } from "./harness-member-charge";
import { book, ofOrg, poolMember } from "./harness-mentorship-limit";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, seedHost } from "../booking/harness";
import { sessionUser } from "../booking/harness-session";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";

runAsRegisteredPlatform();

it.each(["consultation", "webinar", "class"] as const)(
  "a %s is booked at ₹0 for the sponsor, and the member owes the price",
  async (kind) => {
    const sessions = kind === "class" ? 4 : 1;
    const c = await KINDS[kind](false, "WALLET");
    expect(c).toMatchObject({ parentPaise: 0, chargePaise: CHARGE * sessions });
    expect(await walletOf(c)).toBe(WALLET);
    expect(await stateOf(c)).toMatchObject({
      stillAsked: [CHARGE * sessions],
      used: sessions,
      past: 1,
      findings: [],
    });
  },
);

it("the same with a budget in rupees that is all used", async () => {
  const member = await poolMember({ overageBehavior: "CHARGE_MEMBER" });
  await prisma.programAssignment.updateMany({
    where: ofOrg(member.orgId),
    data: { consumedPaise: 10_000_000 },
  });
  const before = await walletOf(member);
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Budget call");
  await book(member, consultationCheckout(id, futureAt(6, 10), `b-${id}`));
  expect(
    await prisma.payment.findMany({
      where: { userId: member.userId },
      orderBy: { amountPaise: "asc" },
      select: { amountPaise: true, paymentStatus: true },
    }),
  ).toMatchObject([
    { amountPaise: 0, paymentStatus: "SUCCEEDED" },
    { amountPaise: CHARGE, paymentStatus: "PENDING" },
  ]);
  expect(await walletOf(member)).toBe(before);
});

/** What the wallet holds when the member's charge lapses, so what it can give of the ₹1,180.00. */
const HOLDS = [
  ["all of the price", WALLET],
  ["₹500.00 of it", 50_000],
  ["nothing of it", 0],
] as const;

/** A booked consultation whose charge lapses with `holds` on the wallet. */
async function lapsed(holds: number) {
  const c = await KINDS.consultation(false, "WALLET");
  await spend(c, WALLET - holds);
  await fail(c);
  const gives = Math.min(holds, PRICE);
  expect(await walletOf(c)).toBe(holds - gives);
  expect(await receivable(c)).toBe(PRICE - gives);
  return c;
}

it.each(HOLDS)(
  "a charge that lapses while the wallet has %s: the sponsor bears the price, and a cancel gives it all back",
  async (_, holds) => {
    const c = await lapsed(holds);
    await cancelAs(c, expertOf(c));
    expect(await stateOf(c)).toMatchObject({
      memberBack: 0,
      stillAsked: [],
      pay: 0,
      used: 0,
      past: 0,
      owed: null,
      findings: [],
    });
    expect(await walletOf(c)).toBe(holds);
    expect(await receivable(c)).toBe(0);
  },
);

it.each(HOLDS)(
  "a charge that lapsed while the wallet had %s, and the learner cancels ten hours before: the sponsor bears half",
  async (_, holds) => {
    const c = await lapsed(holds);
    await DOORS["the learner cancels 10 hours before"](c);
    expect(await stateOf(c)).toMatchObject({
      memberBack: 0,
      pay: PAY / 2,
      used: 1,
      owed: null,
      findings: [],
    });
    expect(holds - (await walletOf(c)) + (await receivable(c))).toBe(PRICE / 2);
  },
);

it.each(HOLDS)(
  "the member pays after all, after it lapsed while the wallet had %s: the sponsor bears nothing, and a cancel gives the member all of it",
  async (_, holds) => {
    const c = await lapsed(holds);
    sessionUser.current = learnerOf(c);
    await retry({ ...c, eventId: c.eventIdOfCharge });
    await pay(c);
    expect(await walletOf(c)).toBe(holds);
    expect(await receivable(c)).toBe(0);
    await cancelAs(c, expertOf(c));
    expect(await stateOf(c)).toMatchObject({
      memberBack: CHARGE,
      pay: 0,
      used: 0,
      booking: 0,
      findings: [],
    });
    expect(await walletOf(c)).toBe(holds);
  },
);
