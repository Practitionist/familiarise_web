/**
 * Staff correct who lost a session after its refund already moved the pay the bank had for it, on real Postgres. The
 * expert ends as if the later ruling had been the first one, in both directions and as often as it changes: their debt,
 * the platform's cost, the tax and the shares still to be paid.
 */
// First: the payout doubles must be registered before any module below loads.
import { describe, expect, it } from "vitest";
import "./harness-payout-mock-setup";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  expertRows,
  realRefundsEachTest,
  parks,
  ruled,
  rulesHeld,
  soloClassWithSeat,
} from "./harness-class-pay";
import {
  auditFindings,
  expertBooks,
  noMakeUp,
  paySent,
  SHARE,
  type SoloWorld,
} from "./harness-pay-by-fault";
import { declareOver, incidentOver } from "./harness-incident";
import { sweepOwed } from "./harness-ban";
import { FEE, takeFromPayout } from "./harness-dispute-fees";
import { seedCapturedConsultation } from "./harness-discovery";
import { sessionHeldDaysAgo } from "./harness-release-doors";
import { seedCompletedPayout } from "./harness-payouts";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  deliverCompletion,
  deliverFailure,
  mintApproved,
  payoutOf,
  send,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import { balancePaise, tdsReversedPaise } from "./harness-payouts";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  enumerateIncident,
  reportClaimedNoShows,
} from "../../../lib/booking/platform-incidents";
import { readFeeCreditItems } from "../../../lib/backoffice/fee-credits";
import { formatNotificationDateTime } from "../../../lib/novu/humanize";
import {
  liftFeeDebt,
  raiseFeeDebt,
  recordFeeSentTx,
} from "../../../lib/payments/payouts/fee-debt";
import {
  getIndianFinancialYear,
  getIndianFYQuarter,
} from "../../../lib/payments/tax/tds-service";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

openPayoutControlsForSuite();
payoutDoublesForSuite();
realRefundsEachTest();

type World = Awaited<ReturnType<typeof paySent>>;
const OURS = "PLATFORM_OUTAGE";
const THEIRS = "CUT_SHORT";
type Fault = typeof OURS | typeof THEIRS;

/** The session's refund ran under `first`; staff then ruled each of `later`. */
async function lost(w: World, number: number, first: Fault, later: Fault[]) {
  await ruled(w.cls, number, first);
  await noMakeUp(w, number);
  for (const outcome of later) await ruled(w.cls, number, outcome);
}

/** What the expert has or owes of the sale in all: their debt below zero is money we owe them. */
async function ends(w: World) {
  const rows = await expertRows(w.seat.paymentId);
  const debt = await balancePaise("EXPERT_RECEIVABLE", w.host.expertProfileId);
  const tax = await tdsReversedPaise(w.payout.id);
  const shares = rows.map((r) => Number(r.expertSharePaise));
  const paid = Number((await payoutOf(w.payout.id)).amountPaise);
  const due = rows
    .filter((r) => r.status !== "PAID" && r.status !== "REFUNDED")
    .filter((r) => r.holdUntilAt !== null)
    .reduce((s, r) => s + Number(r.expertSharePaise - r.refundedSharePaise), 0);
  return {
    // Paid, less what they owe and the tax that comes back with it, and what is still to be paid.
    theirs: paid - debt - tax + due,
    sale: shares.reduce((a, b) => a + b, 0),
    borneByPlatform: (await expertBooks(w)).borneByPlatform,
  };
}

const listed = async (w: SoloWorld) =>
  (await readFeeCreditItems(prisma)).filter(
    (i) => i.feeCredit.payeeId === w.host.expertProfileId,
  );

const noFindings = async (w: World) => {
  expect(
    await auditFindings({
      paymentId: w.seat.paymentId,
      payoutId: w.payout.id,
    }),
  ).toEqual([]);
};

/** Whose fault it stands as, and what that leaves: the pay of the one lost session of four. */
const AS_IF = {
  [OURS]: { owes: 0, borneByPlatform: SHARE, theirs: 4 * SHARE, taxBack: 0 },
  [THEIRS]: { borneByPlatform: 0, theirs: 3 * SHARE },
};

describe("every session was held and paid, then the last was lost and refunded", () => {
  it.each([
    ["the expert's, then ours", THEIRS, [OURS]],
    ["ours, then the expert's", OURS, [THEIRS]],
    ["the expert's, then ours twice", THEIRS, [OURS, OURS]],
    ["ours, then the expert's twice", OURS, [THEIRS, THEIRS]],
    ["the expert's, ours, the expert's", THEIRS, [OURS, THEIRS]],
    ["ours, the expert's, ours", OURS, [THEIRS, OURS]],
    ["back and forth", THEIRS, [OURS, THEIRS, OURS, THEIRS, OURS]],
    ["back and forth from ours", OURS, [THEIRS, OURS, THEIRS, OURS, THEIRS]],
  ] as const)("%s: as if ruled so from the start", async (_n, first, later) => {
    const w = await paySent(4);
    await lost(w, 4, first, [...later]);

    const last = later[later.length - 1];
    const { borneByPlatform, theirs } = AS_IF[last];
    expect(await ends(w)).toMatchObject({ borneByPlatform, theirs });
    const books = await expertBooks(w);
    const taxBack = await tdsReversedPaise(w.payout.id);
    expect(books.owes + taxBack).toBe(last === OURS ? 0 : SHARE);
    if (last === OURS) expect(books.stillOwedToExpert).toBe(0);
    else expect(taxBack).toBeGreaterThan(0);
    await noFindings(w);
  });

  it("tax given back in an earlier, filed quarter is recorded again in the current one", async () => {
    const w = await paySent(4);
    await prisma.tDSRecord.updateMany({
      where: { payoutId: w.payout.id },
      data: { financialYear: "2025-26", quarter: 1 },
    });
    await lost(w, 4, THEIRS, []);
    const back = await tdsReversedPaise(w.payout.id);
    await prisma.tDSRecord.updateMany({
      where: { payoutId: w.payout.id },
      data: { isReportedInForm26Q: true, challanNumber: "C1" },
    });

    await ruled(w.cls, 4, OURS);

    const again = await prisma.tDSRecord.findFirstOrThrow({
      where: {
        payoutId: w.payout.id,
        financialYear: getIndianFinancialYear(),
        quarter: getIndianFYQuarter(),
      },
    });
    expect(Number(again.tdsAmountPaise)).toBe(back);
    expect(await tdsReversedPaise(w.payout.id)).toBe(0);
  });

  it("tax given back in the current quarter: its row is updated while unfiled, and refuses the correction once filed", async () => {
    const w = await paySent(4);
    await lost(w, 4, THEIRS, []);
    const reversal = { payoutId: w.payout.id, isReversal: true };
    await prisma.tDSRecord.updateMany({
      where: reversal,
      data: { isReportedInForm26Q: true, challanNumber: "C1" },
    });
    const before = await expertBooks(w);
    await expect(ruled(w.cls, 4, OURS)).rejects.toThrow("is filed or moved");
    expect(await expertBooks(w)).toEqual(before);

    await prisma.tDSRecord.updateMany({
      where: reversal,
      data: { isReportedInForm26Q: false, challanNumber: null },
    });
    await ruled(w.cls, 4, OURS);
    const rows = await prisma.tDSRecord.findMany({ where: reversal });
    expect(rows.map((r) => Number(r.tdsAmountPaise))).toEqual([0]);
  });

  it("the bank hands the payout back after the correction: the platform bears nothing and three shares wait", async () => {
    for (const [first, later] of [
      [THEIRS, [OURS]],
      [OURS, [THEIRS]],
      [THEIRS, [OURS, THEIRS]],
      [OURS, [THEIRS, OURS]],
    ] as const) {
      const w = await paySent(4);
      await lost(w, 4, first, [...later]);
      await deliverFailure(w.providerPayoutId, { code: null }, "reversed");
      expect(await expertBooks(w)).toEqual({
        status: "REVERSED",
        owes: 0,
        borneByPlatform: 0,
        stillOwedToExpert: 3 * SHARE,
      });
      expect(await listed(w)).toEqual([]);
      // Nothing is left for a later correction to move.
      await ruled(w.cls, 4, first);
      expect((await expertBooks(w)).stillOwedToExpert).toBe(3 * SHARE);
    }
  });

  it("two staff correct it at once: it moves once", async () => {
    const w = await paySent(4);
    await lost(w, 4, THEIRS, []);
    await Promise.allSettled([ruled(w.cls, 4, OURS), ruled(w.cls, 4, OURS)]);
    expect(await ends(w)).toMatchObject({
      borneByPlatform: SHARE,
      theirs: 4 * SHARE,
    });
  });
});

describe("the pay had moved on before the correction", () => {
  /** The expert's session 4 share is a debt, and a second learner's class pays them again. */
  async function owing() {
    const w = await paySent(4);
    await lost(w, 4, THEIRS, []);
    const { owes } = await expertBooks(w);
    return { w, owes };
  }
  /** Another sale's share is ready to be paid to them. */
  async function moreReady(w: World) {
    const next = await soloClassWithSeat(w.host);
    for (const [at, occurrenceId] of next.cls.occurrenceIds.entries()) {
      if (at > 1) break;
      await sessionHeldDaysAgo(occurrenceId, 80 - at);
      await prisma.appointmentOccurrence.update({
        where: { id: occurrenceId },
        data: { completionStatus: "UNVERIFIED", outcome: "INCONCLUSIVE" },
      });
      await ruled(next.cls, at + 1, "HELD");
    }
    await releaseEarningsFromHold();
    return next;
  }

  it("a later payout had recovered the debt: staff are asked to send it, once, and a correction back asks for it again", async () => {
    const { w, owes } = await owing();
    await moreReady(w);
    const next = await mintApproved(w.host.expertProfileId);
    await deliverCompletion(await send(next.id, razorpayX.createPayout));
    expect((await expertBooks(w)).owes).toBe(0);

    await ruled(w.cls, 4, OURS);

    const [item] = await listed(w);
    expect(item.feeCredit.amountPaise).toBe(owes);
    expect(item.message).toContain("pay for a session");
    expect(item.message).not.toContain("bank fee");
    const payee = {
      rail: "EXPERT" as const,
      expertProfileId: w.host.expertProfileId,
    };
    await prisma.$transaction((tx) =>
      recordFeeSentTx(tx, {
        payee,
        amountPaise: owes,
        bankReference: `UTR${Date.now()}`,
        sentOn: "2026-12-01",
      }),
    );
    expect(await listed(w)).toEqual([]);
    expect(await expertBooks(w)).toMatchObject({
      owes: 0,
      borneByPlatform: SHARE,
    });

    await ruled(w.cls, 4, THEIRS);
    expect(await expertBooks(w)).toMatchObject({ owes, borneByPlatform: 0 });
  });

  it("corrected back before staff sent it: nothing is left to send", async () => {
    const { w } = await owing();
    await moreReady(w);
    const next = await mintApproved(w.host.expertProfileId);
    await deliverCompletion(await send(next.id, razorpayX.createPayout));
    await ruled(w.cls, 4, OURS);
    await ruled(w.cls, 4, THEIRS);
    expect(await listed(w)).toEqual([]);
    expect((await expertBooks(w)).owes).toBe(0);
  });

  it("corrected back after staff sent it and before they recorded it: the transfer is still recorded, once, and the expert owes it again", async () => {
    const { w, owes } = await owing();
    await moreReady(w);
    const next = await mintApproved(w.host.expertProfileId);
    await deliverCompletion(await send(next.id, razorpayX.createPayout));
    await ruled(w.cls, 4, OURS);
    expect((await listed(w))[0].feeCredit.amountPaise).toBe(owes);
    await ruled(w.cls, 4, THEIRS);

    const record = (amountPaise: number, bankReference: string) =>
      prisma.$transaction((tx) =>
        recordFeeSentTx(tx, {
          payee: { rail: "EXPERT", expertProfileId: w.host.expertProfileId },
          amountPaise,
          bankReference,
          sentOn: "2026-12-01",
        }),
      );
    const reference = `UTR${Date.now()}`;
    const owedAgain = "Our record of the session changed again";
    const before = (await noticesWith(owedAgain)).length;
    await expect(record(owes + 1, reference)).rejects.toMatchObject({
      code: "EXCEEDS_DUE",
    });
    expect((await record(owes, reference)).status).toBe("recorded");
    expect((await record(owes, reference)).status).toBe("replayed");
    expect(await expertBooks(w)).toMatchObject({ owes, borneByPlatform: 0 });
    expect((await noticesWith(owedAgain)).slice(before)).toHaveLength(1);
    await expect(record(1, `${reference}B`)).rejects.toMatchObject({
      code: "NOTHING_TO_SEND",
    });

    await ruled(w.cls, 4, OURS);
    expect(await listed(w)).toEqual([]);
    expect((await expertBooks(w)).owes).toBe(0);
  });

  it("a returned bank fee waits beside it: corrected back, the list and the notice name the fee alone", async () => {
    const { w } = await owing();
    await moreReady(w);
    const next = await mintApproved(w.host.expertProfileId);
    await deliverCompletion(await send(next.id, razorpayX.createPayout));
    const payee = {
      rail: "EXPERT" as const,
      expertProfileId: w.host.expertProfileId,
    };
    const fee = {
      payee,
      key: `dispute-fee:${randomUUID()}:CHARGEBACK`,
      amountPaise: FEE,
      other: { kind: "CASH" as const },
      description: "bank fee",
      paymentId: null,
    };
    await prisma.$transaction((tx) => raiseFeeDebt(tx, fee));
    await takeFromPayout(payee, FEE);
    await prisma.$transaction((tx) => liftFeeDebt(tx, fee));
    await ruled(w.cls, 4, OURS);
    const [both] = await listed(w);
    expect(both.message).toContain("a bank fee");
    expect(both.message).toContain("pay for a session");

    await ruled(w.cls, 4, THEIRS);

    const [item] = await listed(w);
    expect(item.feeCredit.amountPaise).toBe(FEE);
    expect(item.message).toContain("a bank fee");
    expect(item.message).not.toContain("pay for a session");
    const before = (await noticesWith("a bank fee")).length;
    await prisma.$transaction((tx) =>
      recordFeeSentTx(tx, {
        payee,
        amountPaise: FEE,
        bankReference: `UTR${Date.now()}`,
        sentOn: "2026-12-01",
      }),
    );
    expect((await noticesWith("a bank fee")).slice(before)).toHaveLength(1);
  });

  it("an unsent payout holding the debt back is cancelled, so nothing is sent by hand", async () => {
    const { w } = await owing();
    await moreReady(w);
    const next = await mintApproved(w.host.expertProfileId);
    expect((await expertBooks(w)).owes).toBe(0);

    await ruled(w.cls, 4, OURS);

    expect((await payoutOf(next.id)).status).toBe("CANCELLED");
    expect(await listed(w)).toEqual([]);
    expect(await expertBooks(w)).toMatchObject({
      owes: 0,
      borneByPlatform: SHARE,
    });
    expect((await mintApproved(w.host.expertProfileId)).amountPaise).toEqual(
      next.amountPaise,
    );
  });
});

describe("session 1's pay was at the bank and three sessions were still ahead", () => {
  const holdRest = async (w: World, numbers = [2, 3, 4]) => {
    for (const n of numbers) await rulesHeld(w.cls, n);
    await releaseEarningsFromHold();
  };

  it.each([
    ["the expert's, then ours", THEIRS, [OURS], 4],
    ["ours, then the expert's", OURS, [THEIRS], 3],
    ["ours, the expert's, ours", OURS, [THEIRS, OURS], 4],
    ["the expert's, ours, the expert's", THEIRS, [OURS, THEIRS], 3],
  ] as const)(
    "%s: with the rest held the expert has as many shares as if ruled so from the start",
    async (_n, first, later, shares) => {
      const w = await paySent(1);
      await lost(w, 1, first, [...later]);
      // The refund took a later share, or takes it now: no tax was withheld on it.
      expect(await tdsReversedPaise(w.payout.id)).toBe(0);
      await holdRest(w);
      expect((await ends(w)).theirs).toBe(shares * SHARE);
      expect((await expertBooks(w)).borneByPlatform).toBe(
        shares === 4 ? SHARE : 0,
      );
      expect((await expertBooks(w)).owes).toBe(0);
      await noFindings(w);
    },
  );

  it("pay taken off an unsent share is given back by the same list staff send from", async () => {
    const w = await paySent(1);
    await lost(w, 1, THEIRS, [OURS]);
    expect((await listed(w))[0].feeCredit.amountPaise).toBe(SHARE);
  });

  it("the given-back session keeps its share to itself: a second session lost to us takes unsent pay, not our money", async () => {
    const w = await paySent(1);
    await lost(w, 1, THEIRS, [OURS]);
    await parks(w.cls, 2);
    await lost(w, 2, OURS, []);
    await holdRest(w, [3, 4]);
    expect((await ends(w)).theirs).toBe(3 * SHARE);
    expect((await expertBooks(w)).borneByPlatform).toBe(SHARE);
  });

  it("the bank hands session 1's payout back: its share waits again and the credit ends", async () => {
    const w = await paySent(1);
    await lost(w, 1, THEIRS, [OURS]);
    await deliverFailure(w.providerPayoutId, { code: null }, "reversed");
    expect(await listed(w)).toEqual([]);
    expect(await expertBooks(w)).toMatchObject({ owes: 0, borneByPlatform: 0 });
    await holdRest(w);
    const rows = await expertRows(w.seat.paymentId);
    expect(rows.filter((r) => r.status === "READY")).toHaveLength(3);
  });

  it("corrected to the expert's with the next share in an unsent payout: that payout is stopped", async () => {
    const w = await paySent(1);
    await lost(w, 1, OURS, []);
    await holdRest(w);
    const next = await mintApproved(w.host.expertProfileId);
    expect(Number(next.amountPaise)).toBe(3 * SHARE);

    await ruled(w.cls, 1, THEIRS);

    expect((await payoutOf(next.id)).status).toBe("CANCELLED");
    await releaseEarningsFromHold();
    expect(
      Number((await mintApproved(w.host.expertProfileId)).amountPaise),
    ).toBe(2 * SHARE);
    expect(await expertBooks(w)).toMatchObject({ owes: 0, borneByPlatform: 0 });
  });
});

it("nothing was sent when the session was lost: the ruling moves no money either way", async () => {
  for (const [first, later] of [
    [THEIRS, OURS],
    [OURS, THEIRS],
  ] as const) {
    const w = await paySent(1);
    await parks(w.cls, 2);
    await lost(w, 2, first, [later]);
    expect(await expertBooks(w)).toMatchObject({ owes: 0, borneByPlatform: 0 });
    expect(await listed(w)).toEqual([]);
  }
});

describe("the payout that carried the pay had not settled", () => {
  it("on its way: the correction is refused and nothing changes, and works once the bank answers", async () => {
    for (const [first, later] of [
      [THEIRS, OURS],
      [OURS, THEIRS],
    ] as const) {
      const w = await paySent(4, false);
      await lost(w, 4, first, []);
      await expect(ruled(w.cls, 4, later)).rejects.toMatchObject({
        code: "SESSION_PAY_ON_ITS_WAY",
      });
      const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: w.cls.occurrenceIds[3] },
        select: { outcome: true },
      });
      expect(session.outcome).toBe(first);

      await deliverCompletion(w.providerPayoutId);
      await ruled(w.cls, 4, later);
      expect(await ends(w)).toMatchObject({
        theirs: AS_IF[later].theirs,
        borneByPlatform: AS_IF[later].borneByPlatform,
      });
    }
  });

  it("marked failed, then confirmed: a correction after that moves the pay both ways, and ends when the bank hands it back", async () => {
    for (const [first, later] of [
      [THEIRS, [OURS]],
      [OURS, [THEIRS]],
      [THEIRS, [OURS, THEIRS]],
      [OURS, [THEIRS, OURS]],
    ] as const) {
      const w = await paySent(4, false);
      await deliverFailure(w.providerPayoutId, { code: "bank_down" });
      await lost(w, 4, first, []);
      await deliverCompletion(w.providerPayoutId);
      for (const outcome of later) await ruled(w.cls, 4, outcome);
      const last = later[later.length - 1];
      expect(await expertBooks(w)).toEqual({
        status: "COMPLETED",
        owes: last === OURS ? 0 : SHARE,
        borneByPlatform: last === OURS ? SHARE : 0,
        stillOwedToExpert: 0,
      });
      await deliverFailure(w.providerPayoutId, { code: null }, "reversed");
      expect(await expertBooks(w)).toEqual({
        status: "REVERSED",
        owes: 0,
        borneByPlatform: 0,
        stillOwedToExpert: 3 * SHARE,
      });
    }
  });

  it("the refund took the pay on its way, the payout failed, the ruling changed, and the bank confirmed it: the platform bears it", async () => {
    const w = await paySent(4, false);
    await lost(w, 4, THEIRS, []);
    await deliverFailure(w.providerPayoutId, { code: "bank_down" });
    await ruled(w.cls, 4, OURS);
    await deliverCompletion(w.providerPayoutId);
    expect(await expertBooks(w)).toMatchObject({
      owes: 0,
      borneByPlatform: SHARE,
      stillOwedToExpert: 0,
    });
  });
});

/** Every money notice in the outbox whose words hold `phrase`, oldest first. */
const noticesWith = async (phrase: string) =>
  (
    await prisma.notificationOutbox.findMany({
      where: { workflowId: "payout-clawback" },
      orderBy: { createdAt: "asc" },
    })
  )
    .map((row) => JSON.stringify(row))
    .filter((row) => row.includes(phrase));

it("two sessions' pay moves with one late confirmation: one notice each, with its own day and amount", async () => {
  const w = await paySent(4, false);
  await lost(w, 4, THEIRS, []);
  await lost(w, 3, THEIRS, []);
  await deliverFailure(w.providerPayoutId, { code: "bank_down" });
  await ruled(w.cls, 4, OURS);
  await ruled(w.cls, 3, OURS);
  const before = (await noticesWith("corrected our record")).length;

  await deliverCompletion(w.providerPayoutId);

  const told = (await noticesWith("corrected our record")).slice(before);
  expect(told).toHaveLength(2);
  for (const id of w.cls.occurrenceIds.slice(2)) {
    const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id },
      select: { startsAt: true },
    });
    const day = formatNotificationDateTime(startsAt)!;
    expect(told.filter((row) => row.includes(day))).toHaveLength(1);
  }
  expect(await expertBooks(w)).toMatchObject({
    owes: 0,
    borneByPlatform: 2 * SHARE,
  });
});

it("the expert is told, with the session's day and the amount", async () => {
  const w = await paySent(4);
  await lost(w, 4, THEIRS, []);
  const { owes } = await expertBooks(w);
  const rupees = (owes / 100).toLocaleString("en-IN");
  const bodies = () => noticesWith("corrected our record");
  const before = (await bodies()).length;
  await ruled(w.cls, 4, OURS);
  const given = (await bodies()).slice(before);
  expect(given).toHaveLength(1);
  expect(given[0]).toContain("a problem on our side stopped your session on");
  expect(given[0]).toContain(`₹${rupees}`);
  await ruled(w.cls, 4, THEIRS);
  const taken = (await bodies()).slice(before + 1);
  expect(taken).toHaveLength(1);
  expect(taken[0]).toContain(`You owe us ₹${rupees}`);
});

// An incident holds later releases over its window until the suite ends, so the cases that declare one come last.
it("a declared incident over a session already refunded as the expert's puts its pay back too", async () => {
  const w = await paySent(4);
  await lost(w, 4, THEIRS, []);
  const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: w.cls.occurrenceIds[3] },
    select: { startsAt: true },
  });
  for (let pass = 1; pass <= 2; pass += 1) {
    // A second window over the same session changes nothing more.
    await declareOver(new Date(startsAt.getTime() + pass), w.host.userId);
    expect(await expertBooks(w)).toMatchObject({
      owes: 0,
      borneByPlatform: SHARE,
    });
  }
});

describe("a consultation the expert was paid for, then ruled absent from", () => {
  const PAID = 40_000;
  /** A day for each test's session, so an earlier test's incident never overlaps it. */
  let daysAgo = 8;

  /** Its one ₹400 share was sent; the ruling refunds the learner in full, and cancels it while it is still approved. */
  async function absent(status: "APPROVED" | "COMPLETED") {
    const { host, payment } = await seedCapturedConsultation();
    const payoutId = await seedCompletedPayout(host.expertProfileId, PAID, {
      paise: 40,
      rateBps: 10,
    });
    await prisma.expertPayout.update({
      where: { id: payoutId },
      data: { sendStartedAt: new Date(Date.now() - 24 * 3_600_000) },
    });
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        payoutId,
        grossAmountPaise: BigInt(PAID),
        platformFeePaise: BigInt(0),
        expertSharePaise: BigInt(PAID),
        status: "PAID",
        paidAt: new Date(),
        holdUntilAt: new Date(Date.now() - 24 * 3_600_000),
      },
    });
    const appointmentId = payment.appointmentId!;
    const { id: occurrenceId } =
      await prisma.appointmentOccurrence.findFirstOrThrow({
        where: { appointmentId },
        select: { id: true },
      });
    await sessionHeldDaysAgo(occurrenceId, (daysAgo += 1));
    const { startsAt } = await prisma.appointmentOccurrence.update({
      where: { id: occurrenceId },
      data: { outcome: "HELD", completedAt: new Date() },
      select: { startsAt: true },
    });
    await prisma.consultation.updateMany({
      where: { appointment: { id: appointmentId } },
      data: { status },
    });
    const rule = (outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE") =>
      overturnSessionOutcome({
        occurrenceId,
        outcome,
        actorUserId: host.userId,
      });
    await rule("HOST_ABSENT");
    await sweepOwed(payment.id);
    const books = async () => ({
      owes:
        (await balancePaise("EXPERT_RECEIVABLE", host.expertProfileId)) +
        (await tdsReversedPaise(payoutId)),
      outcome: await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: occurrenceId },
        select: { completionStatus: true, outcome: true },
      }),
    });
    return { host, startsAt, rule, books };
  }

  it("ended: corrected to ours and back, the one share follows", async () => {
    const c = await absent("COMPLETED");
    expect((await c.books()).owes).toBe(PAID);
    await c.rule(OURS);
    expect((await c.books()).owes).toBe(0);
    await c.rule("HOST_ABSENT");
    expect((await c.books()).owes).toBe(PAID);
  });

  it("cancelled with the ruling: an incident found over it later puts the pay back once", async () => {
    const c = await absent("APPROVED");
    expect(await c.books()).toEqual({
      owes: PAID,
      outcome: { completionStatus: "CANCELLED", outcome: "HOST_ABSENT" },
    });
    const incident = await incidentOver(c.startsAt, c.host.userId);
    expect(await reportClaimedNoShows(incident)).toHaveLength(1);
    expect(await reportClaimedNoShows(incident)).toEqual([]);
    expect(await c.books()).toEqual({
      owes: 0,
      outcome: { completionStatus: "CANCELLED", outcome: OURS },
    });
  });

  it("refunded and not cancelled: an incident over it puts the pay back too, and owes no second refund", async () => {
    const c = await absent("COMPLETED");
    const incident = await incidentOver(c.startsAt, c.host.userId);
    let remedies = 0;
    for (let pass = 1; pass <= 2; pass += 1) {
      const tally = { voided: 0, remediesCreated: 0, failed: () => undefined };
      await enumerateIncident(
        incident,
        { limit: 10, pastDeadline: () => false, now: new Date() },
        tally,
      );
      remedies += tally.remediesCreated;
    }
    expect(remedies).toBe(0);
    expect(await c.books()).toMatchObject({
      owes: 0,
      outcome: { outcome: OURS },
    });
  });
});
