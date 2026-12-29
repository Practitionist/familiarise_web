/**
 * What an organisation's limit makes of mentorship sessions that leave the plan, on real Postgres. One past the limit
 * that goes with nothing in its place, and was never held, is credited; one that goes back to the plan keeps its use
 * for the session set in its place, which is never counted or charged again. Four sessions for ₹12,000.00 are ₹3,000.00 each; one past
 * a limit of three costs ₹3,000.00, a 10% surcharge and its GST: ₹3,354.00.
 */
import { randomUUID } from "node:crypto";
import type { FundingSource } from "@prisma/client";
import { describe, expect, it } from "vitest";

import "./harness-overage-door";
import {
  book,
  type Member,
  mentorship,
  ofOrg,
  place,
  poolMember,
  type PoolTerms,
  seatMember,
  type SeatTerms,
} from "./harness-mentorship-limit";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { allocate } from "../../../lib/booking/allocation";
import { dropSessionToPlan } from "../../../lib/booking/session-drop";
import { returnSessionToPlan } from "../../../lib/booking/session-return";
import { readUnusedCreditPaise } from "../../../lib/payments/billing/invoice-balance";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { expireStaleRequests } from "../../../scripts/appointments/expire-stale-requests";
import { HOUR_MS } from "../booking/harness";
import {
  addressedOrg,
  allFindingsOf,
  amountsOn,
  bill,
  notesOn,
  pay,
  refund,
  startedRefund,
} from "./harness-member-charge";

runAsRegisteredPlatform();

const EXTRA = 335_400;
/** What the surcharge and its GST add where the booking's own price already pays the session. */
const ON_TOP = 35_400;
const WITH_GST = 1_416_000;

/** The member's booking: `batches` sessions placed one batch after another on a limit of `cap`. */
async function placed(
  funding: FundingSource = "LICENSE",
  {
    cap = 3,
    batches = [3, 1],
    terms = {},
    pool,
    beforeExtra,
  }: {
    cap?: number;
    batches?: number[];
    terms?: SeatTerms;
    /** A credit pool on these terms in place of a seat. */
    pool?: PoolTerms;
    beforeExtra?: (seat: { orgId: string }) => Promise<unknown>;
  } = {},
) {
  const sold = await mentorship(1_200_000, 4);
  const charges = { overageBehavior: "CHARGE_ORG", ...terms } as const;
  const member = pool
    ? await poolMember({ overageBehavior: "CHARGE_ORG", ...pool })
    : await seatMember(cap, charges);
  await addressedOrg(member);
  await prisma.orgDomainClaim.create({
    data: {
      organizationId: member.orgId,
      domain: `${randomUUID()}.example.invalid`,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });
  if (pool || funding !== "LICENSE") {
    await prisma.billingAccount.updateMany({
      where: { ownerOrgId: member.orgId },
      data: { fundingSource: funding, walletBalancePaise: null },
    });
  }
  if (funding === "WALLET") await topUp(member, 5_000_000);
  await book(member, sold.body);
  let next = 1;
  for (const [i, sessions] of batches.entries()) {
    if (i === batches.length - 1) await beforeExtra?.(member);
    await place(member, sold, next, next + sessions - 1);
    next += sessions;
  }
  const { id: parentId } = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: null },
    select: { id: true },
  });
  return { ...member, sold, parentId };
}
type Plan = Awaited<ReturnType<typeof placed>>;

/** Money on the wallet, with the top-up journal behind it. */
async function topUp({ orgId }: Member, amountPaise: number) {
  const { postLedgerTxn } = await import("../../../lib/payments/ledger/post");
  await prisma.$transaction(async (tx) => {
    await tx.billingAccount.updateMany({
      where: { ownerOrgId: orgId },
      data: { walletBalancePaise: amountPaise },
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `seed-topup:${orgId}`,
      kind: "TOPUP",
      postings: [
        { account: { kind: "CASH" }, direction: "DEBIT", amountPaise },
        {
          account: { kind: "WALLET", organizationId: orgId },
          direction: "CREDIT",
          amountPaise,
        },
      ],
    });
  });
}

const rowsOf = ({ sold }: Plan) =>
  prisma.appointmentOccurrence.findMany({
    where: { expertProfileId: sold.host.expertProfileId, deletedAt: null },
    orderBy: { ordinal: "asc" },
    select: { id: true, ordinal: true },
  });

/** The expert plans again: the last `removed` sessions go, and `placedAgain` take their place. */
async function replan(plan: Plan, removed: number, placedAgain: number) {
  const rows = await rowsOf(plan);
  await prisma.appointmentOccurrence.deleteMany({
    where: { id: { in: rows.slice(-removed).map((r) => r.id) } },
  });
  const from = Math.max(...rows.map((r) => r.ordinal)) + 1;
  return place(plan, plan.sold, from, from + placedAgain - 1);
}

/** The expert adds one more session. */
const addOne = async (plan: Plan) =>
  place(
    plan,
    plan.sold,
    Math.max(...(await rowsOf(plan)).map((r) => r.ordinal)) + 1,
  );

/** The first session took place. */
const hold = async (plan: Plan) =>
  prisma.appointmentOccurrence.update({
    where: { id: (await rowsOf(plan))[0].id },
    data: {
      completionStatus: "COMPLETED",
      startsAt: new Date(Date.now() - 3 * HOUR_MS),
      endsAt: new Date(Date.now() - 2 * HOUR_MS),
    },
  });

const refundHalf = async (plan: Plan) => {
  const { amountPaise } = await prisma.payment.findUniqueOrThrow({
    where: { id: plan.parentId },
    select: { amountPaise: true },
  });
  await (
    await startedRefund(plan, amountPaise / 2)
  )();
};

const meters = async (plan: Plan) => {
  const { engagementsUsed, overageCount } =
    await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(plan.orgId),
      select: { engagementsUsed: true, overageCount: true },
    });
  return { used: engagementsUsed, past: overageCount };
};

/** Whether the organisation's report still shows the booking. */
const standsInReport = async (plan: Plan) =>
  (
    await prisma.bookingUtilization.findUniqueOrThrow({
      where: { paymentId: plan.parentId },
      select: { reversedAt: true },
    })
  ).reversedAt === null;

const walletOf = async ({ orgId }: Plan) =>
  Number(
    (
      await prisma.billingAccount.findFirstOrThrow({
        where: { ownerOrgId: orgId },
        select: { walletBalancePaise: true },
      })
    ).walletBalancePaise,
  );

/** What the books say the organisation owes us. */
const receivable = async ({ orgId }: Plan) => {
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind: "ORG_RECEIVABLE", organizationId: orgId } },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum + Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1),
    0,
  );
};

describe("an extra session on a licence, ₹3,354.00 on a charge of its own", () => {
  it.each([
    ["all four planned again as one", 4, 1, 1],
    ["only the extra one removed", 2, 1, 3],
  ])(
    "on an issued invoice, %s: a credit note for all of it",
    async (_, removed, again, used) => {
      const plan = await placed();
      const { invoiceId, totalPaise } = await bill(plan);
      expect(totalPaise).toBe(EXTRA);
      await replan(plan, removed, again);
      expect(await notesOn(invoiceId!)).toEqual([
        expect.objectContaining({ totalPaise: EXTRA, gstPaise: 5_400 }),
      ]);
      expect(await meters(plan)).toEqual({ used, past: 0 });
      expect(await receivable(plan)).toBe(0);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it("not billed yet: the next invoice asks for nothing", async () => {
    const plan = await placed();
    await replan(plan, 4, 1);
    expect((await bill(plan)).invoiceId).toBeNull();
    expect(await receivable(plan)).toBe(0);
    expect(await meters(plan)).toEqual({ used: 1, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("a paid invoice leaves ₹3,354.00 of credit for the next one", async () => {
    const plan = await placed();
    const { invoiceId } = await bill(plan);
    const { settleOrgInvoicePaid } =
      await import("../../../lib/payments/billing/org-invoice-settlement");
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
    await replan(plan, 4, 1);
    expect(await readUnusedCreditPaise(prisma, plan.orgId)).toBe(EXTRA);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("three past the limit in one batch: each removal returns its own part, and one added again is charged again", async () => {
    const plan = await placed("LICENSE", { cap: 1, batches: [4] });
    const { invoiceId } = await bill(plan);
    await replan(plan, 2, 1);
    expect(await amountsOn(invoiceId!)).toEqual([EXTRA]);
    expect(await meters(plan)).toEqual({ used: 3, past: 1 });
    await replan(plan, 2, 1);
    expect(await amountsOn(invoiceId!)).toEqual([EXTRA, EXTRA]);
    expect(await meters(plan)).toEqual({ used: 2, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);

    await addOne(plan);
    expect(await meters(plan)).toEqual({ used: 3, past: 2 });
    expect((await bill(plan)).totalPaise).toBe(EXTRA);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it.each([
    // ₹4,000.00 of the pool covers one session and a third of the next: three removed leave one inside it.
    ["a pool of ₹4,000.00", { creditBudgetPaise: 400_000 }, [335_400, 335_400]],
    // Each session costs ₹1,000.00 more than the pool pays for one, so each removed takes its own ₹1,118.00.
    [
      "a pool that pays ₹2,000.00 a session",
      { creditBudgetPaise: 5_000_000, priceCapPerEngagementPaise: 200_000 },
      [111_800, 111_800],
    ],
  ])(
    "%s returns what each removed session drew past it",
    async (_, pool, notes) => {
      const plan = await placed("LICENSE", { pool, batches: [4] });
      const { invoiceId } = await bill(plan);
      await replan(plan, 2, 1);
      await replan(plan, 2, 1);
      expect(await amountsOn(invoiceId!)).toEqual(notes);
      expect(await meters(plan)).toEqual({ used: 2, past: 1 });
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it("a move that puts a session in each one's place credits nothing", async () => {
    const plan = await placed();
    const { invoiceId } = await bill(plan);
    await replan(plan, 4, 4);
    expect(await amountsOn(invoiceId!)).toEqual([]);
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("one held and half refunded, the other three planned again as one: two uses stand, and the other half goes back", async () => {
    const plan = await placed();
    const { invoiceId } = await bill(plan);
    await hold(plan);
    await refundHalf(plan);
    expect(await amountsOn(invoiceId!)).toEqual([EXTRA / 2]);
    expect(await meters(plan)).toEqual({ used: 2, past: 1 });
    await replan(plan, 3, 1);
    expect(await meters(plan)).toEqual({ used: 2, past: 0 });
    expect(await standsInReport(plan)).toBe(true);
    expect(await amountsOn(invoiceId!)).toEqual([EXTRA / 2, EXTRA / 2]);
    expect(await allFindingsOf(plan)).toEqual([]);

    // The other half of the booking goes back too: nothing is left of the charge to return.
    await refundHalf(plan);
    expect(await amountsOn(invoiceId!)).toEqual([EXTRA / 2, EXTRA / 2]);
    expect(await meters(plan)).toEqual({ used: 0, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("held sessions past the limit stay charged", async () => {
    const plan = await placed("LICENSE", { cap: 0, batches: [4] });
    const { invoiceId } = await bill(plan);
    await hold(plan);
    await replan(plan, 3, 1);
    expect(await amountsOn(invoiceId!)).toEqual([2 * EXTRA]);
    expect(await meters(plan)).toEqual({ used: 2, past: 1 });
  });

  it("the member left the programme before the expert planned again: it still goes back", async () => {
    const plan = await placed();
    const { invoiceId } = await bill(plan);
    await prisma.programAssignment.updateMany({
      where: ofOrg(plan.orgId),
      data: { status: "CANCELLED" },
    });
    await replan(plan, 4, 1);
    expect(await amountsOn(invoiceId!)).toEqual([EXTRA]);
  });
});

describe("an extra session on a wallet: its price was paid with the booking, ₹354.00 was taken on top", () => {
  it("goes back to the wallet when the session is removed", async () => {
    const plan = await placed("WALLET");
    const before = 5_000_000 - WITH_GST;
    expect(await walletOf(plan)).toBe(before - ON_TOP);
    expect(await allFindingsOf(plan)).toEqual([]);
    await replan(plan, 4, 1);
    expect(await walletOf(plan)).toBe(before);
    expect(await meters(plan)).toEqual({ used: 1, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);

    // What is left to refund is the booking's own price.
    await refundHalf(plan);
    expect(await walletOf(plan)).toBe(before + WITH_GST / 2);
  });

  it("half refunded first: only the part the refund left goes back, and never more than was paid", async () => {
    const plan = await placed("WALLET");
    await refundHalf(plan);
    const after = 5_000_000 - (WITH_GST + ON_TOP) / 2;
    expect(await walletOf(plan)).toBe(after);
    await replan(plan, 4, 1);
    expect(await walletOf(plan)).toBe(after + ON_TOP / 2);
    const { amountPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: plan.parentId },
      select: { amountPaise: true },
    });
    await (
      await startedRefund(plan, amountPaise - (WITH_GST + ON_TOP) / 2)
    )();
    expect(await walletOf(plan)).toBe(5_000_000);
  });

  it("two of three past the limit removed one after the other", async () => {
    const plan = await placed("WALLET", { cap: 1, batches: [4] });
    const paid = 5_000_000 - WITH_GST;
    expect(await walletOf(plan)).toBe(paid - 3 * ON_TOP);
    await replan(plan, 2, 1);
    expect(await walletOf(plan)).toBe(paid - 2 * ON_TOP);
    await replan(plan, 2, 1);
    expect(await walletOf(plan)).toBe(paid - ON_TOP);
    expect(await meters(plan)).toEqual({ used: 2, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });
});

describe("an extra session on an invoice: its price is on the booking, ₹354.00 is billed on top", () => {
  it("is owed in the books as soon as it is charged", async () => {
    const plan = await placed("INVOICE");
    expect(await receivable(plan)).toBe(WITH_GST + ON_TOP);
    expect(await allFindingsOf(plan)).toEqual([]);
    expect((await bill(plan)).totalPaise).toBe(WITH_GST + ON_TOP);
  });

  it("not billed yet: the next invoice asks for the booking alone, however often it is removed and added", async () => {
    const plan = await placed("INVOICE");
    for (const _round of [1, 2, 3, 4, 5, 6]) {
      await replan(plan, 2, 1);
      expect(await receivable(plan)).toBe(WITH_GST);
      await addOne(plan);
      expect(await receivable(plan)).toBe(WITH_GST + ON_TOP);
    }
    await replan(plan, 4, 1);
    expect((await bill(plan)).totalPaise).toBe(WITH_GST);
    expect(await receivable(plan)).toBe(WITH_GST);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("on the booking's own issued invoice: a credit note for the ₹354.00, and a refund of the booking credits the rest", async () => {
    const plan = await placed("INVOICE");
    const { invoiceId } = await bill(plan);
    await replan(plan, 4, 1);
    expect(await notesOn(invoiceId!)).toEqual([
      expect.objectContaining({ totalPaise: ON_TOP, gstPaise: 5_400 }),
    ]);
    expect(await receivable(plan)).toBe(WITH_GST);
    expect(await meters(plan)).toEqual({ used: 1, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
    await refundHalf(plan);
    await refundHalf(plan);
    expect(await amountsOn(invoiceId!)).toEqual([
      ON_TOP,
      WITH_GST / 2,
      WITH_GST / 2,
    ]);
    expect(await receivable(plan)).toBe(0);
  });

  it("half refunded before it is billed: the part the refund left goes back", async () => {
    const plan = await placed("INVOICE");
    await refundHalf(plan);
    await replan(plan, 4, 1);
    expect(await receivable(plan)).toBe(WITH_GST / 2);
    expect((await bill(plan)).totalPaise).toBe(WITH_GST / 2);
  });

  it("charged after its booking was billed: the charge of its own goes back", async () => {
    const plan = await placed("INVOICE", { beforeExtra: bill });
    const { invoiceId, totalPaise } = await bill(plan);
    expect(totalPaise).toBe(ON_TOP);
    await replan(plan, 4, 1);
    expect(await amountsOn(invoiceId!)).toEqual([ON_TOP]);
    expect(await meters(plan)).toEqual({ used: 1, past: 0 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });
});

describe("a charge the member pays stays as it is when its session is removed", () => {
  it.each(["PENDING", "CHARGED"] as const)("%s", async (chargeStatus) => {
    const plan = await placed("LICENSE", {
      terms: { overageBehavior: "CHARGE_MEMBER" },
    });
    const event = await prisma.overageEvent.findFirstOrThrow({
      where: { programAssignment: ofOrg(plan.orgId) },
      select: { id: true, payment: { select: { id: true } } },
    });
    if (chargeStatus === "CHARGED") {
      await pay({ sideId: event.payment!.id }, EXTRA);
    }
    await replan(plan, 4, 1);
    expect(
      await prisma.overageEvent.findUniqueOrThrow({
        where: { id: event.id },
        select: {
          chargeStatus: true,
          marginalPaise: true,
          payment: { select: { paymentStatus: true, amountPaise: true } },
        },
      }),
    ).toMatchObject({
      chargeStatus,
      marginalPaise: EXTRA,
      payment: {
        paymentStatus: chargeStatus === "CHARGED" ? "SUCCEEDED" : "PENDING",
        amountPaise: EXTRA,
      },
    });
    expect(await meters(plan)).toEqual({ used: 1, past: 1 });
    expect(await allFindingsOf(plan)).toEqual([]);
  });
});

/** The same booking with all four sessions in one plan week, each set through the expert's own scheduling. */
async function scheduled(
  funding: FundingSource = "LICENSE",
  { cap = 4, terms }: { cap?: number; terms?: SeatTerms } = {},
) {
  const plan = await placed(funding, { cap, batches: [], terms });
  const { id: eventId, appointment } = await prisma.mentorship.update({
    where: { id: await mentorshipOf(plan) },
    data: { sessionsPerWeek: 4 },
    select: { id: true, appointment: { select: { id: true } } },
  });
  const live = { ...plan, eventId, appointmentId: appointment!.id };
  await schedule(live);
  expect(await rowsOf(live)).toHaveLength(4);
  return live;
}
type Live = Awaited<ReturnType<typeof scheduled>>;

const mentorshipOf = async ({ learnerProfileId }: Plan) =>
  (
    await prisma.mentorship.findFirstOrThrow({
      where: { requestedById: learnerProfileId },
      select: { id: true },
    })
  ).id;

/** The expert sets every session the plan still has room for. */
const schedule = async ({ eventId }: { eventId: string }) =>
  expect(
    await allocate({ eventType: "mentorship", eventId, mode: "auto" }),
  ).toMatchObject({ success: true });

const standing = async (plan: Live) =>
  prisma.appointmentOccurrence.findMany({
    where: {
      appointmentId: plan.appointmentId,
      completionStatus: { in: ["SCHEDULED", "COMPLETED"] },
    },
    orderBy: { startsAt: "desc" },
    select: { id: true, startsAt: true },
  });

/** The expert drops a session: the last one, or the one `back` places before it. */
const drop = async (plan: Live, back = 0) =>
  dropSessionToPlan({
    appointmentId: plan.appointmentId,
    occurrenceId: (await standing(plan))[back].id,
    actorUserId: plan.sold.host.userId,
    expertProfileId: plan.sold.host.expertProfileId,
    acceptsStrike: true,
  });

/** The learner gives the last session back to the plan. */
const giveBack = async (plan: Live) =>
  returnSessionToPlan({
    appointmentId: plan.appointmentId,
    occurrenceId: (await standing(plan))[0].id,
    actorUserId: plan.userId,
    learnerProfileId: plan.learnerProfileId,
  });

/** The first session's hour passed, and it was ruled that `outcome` lost it. */
async function lost(plan: Live, outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE") {
  const { id } = (await standing(plan)).at(-1)!;
  const endsAt = new Date(Date.now() - 2 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id },
    data: {
      startsAt: new Date(endsAt.getTime() - HOUR_MS),
      endsAt,
      completionStatus: "UNVERIFIED",
      outcome: "INCONCLUSIVE",
      outcomeAt: new Date(),
    },
  });
  await overturnSessionOutcome({
    occurrenceId: id,
    outcome,
    actorUserId: plan.sold.host.userId,
  });
}

/** The organisation's extra charges, in paise. */
const charges = async (plan: Plan) =>
  (
    await prisma.overageEvent.findMany({
      where: { programAssignment: ofOrg(plan.orgId) },
      select: { marginalPaise: true },
    })
  ).map((e) => Number(e.marginalPaise));

describe("a session that went back to the plan, and the one set in its place", () => {
  it.each(["LICENSE", "INVOICE", "WALLET"] as const)(
    "four on a limit of four, one dropped and one set: four uses and no charge (%s)",
    async (funding) => {
      const plan = await scheduled(funding);
      const [owed, held] = [await receivable(plan), await walletOf(plan)];
      await drop(plan);
      // Until it is replaced, the dropped session keeps its use.
      expect(await meters(plan)).toEqual({ used: 4, past: 0 });
      await schedule(plan);
      expect(await standing(plan)).toHaveLength(4);
      expect(await meters(plan)).toEqual({ used: 4, past: 0 });
      expect(await charges(plan)).toEqual([]);
      expect([await receivable(plan), await walletOf(plan)]).toEqual([
        owed,
        held,
      ]);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it.each([
    ["the last", 0],
    ["the first", 3],
  ])(
    "four on a limit of three, %s dropped and one set: still one charge",
    async (_, back) => {
      const plan = await scheduled("LICENSE", { cap: 3 });
      expect(await charges(plan)).toEqual([EXTRA]);
      await drop(plan, back);
      await schedule(plan);
      expect(await meters(plan)).toEqual({ used: 4, past: 1 });
      expect(await charges(plan)).toEqual([EXTRA]);
      expect(await allFindingsOf(plan)).toEqual([]);
    },
  );

  it("two dropped, two set, and one of those dropped and set again", async () => {
    const plan = await scheduled("WALLET", { cap: 3 });
    const held = await walletOf(plan);
    await drop(plan);
    await drop(plan);
    await schedule(plan);
    await drop(plan);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    expect(await meters(plan)).toEqual({ used: 4, past: 1 });
    expect(await charges(plan)).toHaveLength(1);
    expect(await walletOf(plan)).toBe(held);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it.each([
    ["the learner gave it back", giveBack],
    ["the expert missed it", (plan: Live) => lost(plan, "HOST_ABSENT")],
    ["our outage lost it", (plan: Live) => lost(plan, "PLATFORM_OUTAGE")],
  ])("%s", async (_, leaves) => {
    const plan = await scheduled();
    await leaves(plan);
    expect(await standing(plan)).toHaveLength(3);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    expect(await meters(plan)).toEqual({ used: 4, past: 0 });
    expect(await charges(plan)).toEqual([]);
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("two moves with no new time for 30 days: the sweep returns both, and each one set takes a use back", async () => {
    const plan = await scheduled("LICENSE", { cap: 3 });
    const released = (await standing(plan)).slice(0, 2).map((o) => o.id);
    await prisma.$executeRaw`UPDATE "AppointmentOccurrence" SET "isTentative" = true, "completionStatus" = 'RESCHEDULED', "updatedAt" = now() - interval '31 days' WHERE "id" = ANY(${released}::uuid[])`;
    await expireStaleRequests();
    for (const perWeek of [3, 4]) {
      await prisma.mentorship.update({
        where: { id: plan.eventId },
        data: { sessionsPerWeek: perWeek },
      });
      await schedule(plan);
      expect(await standing(plan)).toHaveLength(perWeek);
      expect(await meters(plan)).toEqual({ used: 4, past: 1 });
      expect(await charges(plan)).toEqual([EXTRA]);
    }
    expect(await allFindingsOf(plan)).toEqual([]);
  });

  it("a programme that blocks and is full still takes the replacement, and nothing more", async () => {
    const plan = await scheduled("LICENSE", {
      terms: { overageBehavior: "BLOCK" },
    });
    await drop(plan);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    await expect(addOne(plan)).rejects.toMatchObject({
      code: "PROGRAM_CAP_EXHAUSTED",
    });
  });

  it("set in a later period, it takes the use of the period that counted the first", async () => {
    const plan = await scheduled();
    const { id, programId, orgMembershipId } =
      await prisma.programAssignment.findFirstOrThrow({
        where: ofOrg(plan.orgId),
      });
    const yesterday = new Date(Date.now() - HOUR_MS);
    await prisma.programAssignment.update({
      where: { id },
      data: { periodEnd: yesterday, status: "ROLLED" },
    });
    const later = await prisma.programAssignment.create({
      data: {
        programId,
        orgMembershipId,
        periodStart: yesterday,
        periodEnd: new Date(Date.now() + 30 * 24 * HOUR_MS),
      },
    });
    await drop(plan);
    await schedule(plan);
    const used = await prisma.programAssignment.findMany({
      where: { id: { in: [id, later.id] } },
      orderBy: { periodStart: "asc" },
      select: { engagementsUsed: true },
    });
    expect(used.map((a) => a.engagementsUsed)).toEqual([4, 0]);
  });

  it("a use that goodwill gave back is not taken for nothing: the new session counts", async () => {
    const plan = await scheduled("WALLET");
    await refund(plan, WITH_GST / 4, "GOODWILL");
    expect(await meters(plan)).toEqual({ used: 3, past: 0 });
    await drop(plan);
    await schedule(plan);
    expect(await standing(plan)).toHaveLength(4);
    expect(await meters(plan)).toEqual({ used: 4, past: 0 });
  });
});
