/** @vitest-environment node */
/** What a sponsor needs to sell a session its member pays part of: only its own part, on its wallet or within its credit limit. A session is ₹1,180.00. */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { type Cover, type Rail, sponsoredBy } from "./harness-member-paid";
import { walletOf } from "./harness-extra-session";
import { allFindingsOf } from "./harness-member-charge";
import {
  book,
  type CheckoutBody,
  type Member,
  mentorship,
  ofOrg,
} from "./harness-mentorship-limit";
import { freezeWalletSpend } from "../../../lib/payments/wallet-freeze";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";

runAsRegisteredPlatform();

const PRICE = 118_000;
const OWN = 100_000;
/** Past the limit its member pays. */
const MEMBER = { overageBehavior: "CHARGE_MEMBER" } as const;
/** The sponsor pays up to ₹1,000.00 of a session, and the member the other ₹180.00. */
const CAPPED: Cover = { pool: { ...MEMBER, priceCapPerEngagementPaise: OWN } };
/** Nothing is left in the limit, so the member pays it all. */
const USED_UP: Cover = { limit: 0, terms: MEMBER };

async function consultation(inDays = 6): Promise<CheckoutBody> {
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Own part");
  return consultationCheckout(id, futureAt(inDays, 10), `own-${randomUUID()}`);
}
const webinar = async () =>
  seatCheckoutInput(
    await seedWebinar({ capacity: 20, price: 100_000 }),
    `own-${randomUUID()}`,
  ) as CheckoutBody;

/** The sponsor's payment of the member's one booking, or none when it was refused. */
const paidBy = async ({ userId }: Member) =>
  prisma.payment.findMany({
    where: { userId, parentPaymentId: null },
    select: { amountPaise: true },
  });

/** What the sponsor needs for the session: refused with a paisa less, sold with exactly that. */
const NEEDS: [name: string, cover: Cover, needs: number][] = [
  ["it pays at most ₹1,000.00 of a session", CAPPED, OWN],
  [
    "₹500.00 of its budget is left",
    { pool: MEMBER, leftPaise: 50_000 },
    50_000,
  ],
  ["nothing of its limit is left", USED_UP, 0],
  [
    "nothing of its limit is left, and the member pays at most ₹1,000.00",
    { limit: 0, terms: { ...MEMBER, priceCapPerEngagementPaise: OWN } },
    PRICE - OWN,
  ],
  ["the session is within its limit", { limit: 5, terms: MEMBER }, PRICE],
];
/** The programme charges the sponsor the ₹180.00 past its price cap, with 10% and its GST on top. */
const CHARGED: Cover = {
  pool: { overageBehavior: "CHARGE_ORG", priceCapPerEngagementPaise: OWN },
};
const FEE = 2_124;

describe("a wallet", () => {
  it.each([
    ...NEEDS,
    ["it pays past its price cap too", CHARGED, PRICE + FEE],
  ] as typeof NEEDS)("%s: what it needs", async (_, cover, needs) => {
    if (needs > 0) {
      const short = await sponsoredBy("WALLET", cover, needs - 1);
      await expect(book(short, await consultation())).rejects.toMatchObject({
        code: "WALLET_INSUFFICIENT_FUNDS",
      });
      expect(await paidBy(short)).toEqual([]);
      expect(await walletOf(short)).toBe(needs - 1);
    }
    const member = await sponsoredBy("WALLET", cover, needs);
    await book(member, await consultation());
    expect(await paidBy(member)).toMatchObject([{ amountPaise: needs }]);
    expect(await walletOf(member)).toBe(0);
    expect(await allFindingsOf(member)).toEqual([]);
  });

  it("₹1,050.00 is enough for a session of which it pays ₹1,000.00", async () => {
    const member = await sponsoredBy("WALLET", CAPPED, 105_000);
    await book(member, await webinar());
    expect(await walletOf(member)).toBe(5_000);
  });

  it("a mentorship needs the whole price, as its sessions are charged when they are placed", async () => {
    const { body } = await mentorship(1_200_000, 4);
    const short = await sponsoredBy("WALLET", USED_UP, 1_415_999);
    await expect(book(short, body)).rejects.toMatchObject({
      code: "WALLET_INSUFFICIENT_FUNDS",
    });
  });

  it("a frozen one sells nothing, though it would pay nothing", async () => {
    const member = await sponsoredBy("WALLET", USED_UP, 0);
    await freeze(member);
    await expect(book(member, await consultation())).rejects.toMatchObject({
      name: "WalletFrozenError",
    });
  });
});

const freeze = async ({ orgId }: Member) => {
  const { id } = await prisma.billingAccount.findFirstOrThrow({
    where: { ownerOrgId: orgId },
    select: { id: true },
  });
  await freezeWalletSpend({ billingAccountId: id, reason: "a drift" });
};

describe("a credit limit", () => {
  const limited = async (cover: Cover, creditLimitPaise: number) => {
    const member = await sponsoredBy("INVOICE", cover);
    await prisma.billingAccount.updateMany({
      where: { ownerOrgId: member.orgId },
      data: { creditLimitPaise },
    });
    return member;
  };

  it.each(NEEDS)("%s: what it needs", async (_, cover, needs) => {
    if (needs > 0) {
      const short = await limited(cover, needs - 1);
      await expect(book(short, await consultation())).rejects.toMatchObject({
        code: "ORG_CREDIT_LIMIT_REACHED",
      });
      expect(await paidBy(short)).toEqual([]);
    }
    const member = await limited(cover, needs);
    await book(member, await consultation());
    expect(await paidBy(member)).toMatchObject([{ amountPaise: needs }]);
    expect(await allFindingsOf(member)).toEqual([]);
  });

  it("the fee of a session it pays past its price cap is not counted", async () => {
    const member = await limited(CHARGED, PRICE);
    await book(member, await consultation());
    expect(await paidBy(member)).toMatchObject([{ amountPaise: PRICE + FEE }]);
  });
});

/** Two bookings of one member at the same moment, each ₹1,000.00 of the sponsor's money. */
describe("two bookings at once", () => {
  const together = async (rail: Rail, paise: number) => {
    const member = await sponsoredBy(rail, CAPPED, paise);
    if (rail === "INVOICE") {
      await prisma.billingAccount.updateMany({
        where: { ownerOrgId: member.orgId },
        data: { creditLimitPaise: paise },
      });
    }
    const bodies = [await consultation(6), await consultation(8)];
    const answers = await Promise.allSettled(
      bodies.map((body) => book(member, body)),
    );
    return { member, answers };
  };

  it.each([
    ["WALLET", "WALLET_INSUFFICIENT_FUNDS"],
    ["INVOICE", "ORG_CREDIT_LIMIT_REACHED"],
  ] as const)("%s with room for one: one is sold", async (rail, code) => {
    const { member, answers } = await together(rail, 2 * OWN - 1);
    const refused = answers.filter((a) => a.status === "rejected");
    expect(refused).toMatchObject([{ reason: { code } }]);
    expect(await paidBy(member)).toMatchObject([{ amountPaise: OWN }]);
    if (rail === "WALLET") expect(await walletOf(member)).toBe(OWN - 1);
    expect(
      await prisma.programAssignment.findFirstOrThrow({
        where: ofOrg(member.orgId),
        select: { engagementsUsed: true },
      }),
    ).toMatchObject({ engagementsUsed: 1 });
  });

  it.each(["WALLET", "INVOICE"] as const)(
    "%s with room for both: both are sold",
    async (rail) => {
      const { member, answers } = await together(rail, 2 * OWN);
      expect(answers.map((a) => a.status)).toEqual(["fulfilled", "fulfilled"]);
      if (rail === "WALLET") expect(await walletOf(member)).toBe(0);
      expect(await allFindingsOf(member)).toEqual([]);
    },
  );
});
