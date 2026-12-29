/** A corrected ruling on an organisation's share of a class, and the tax its payout withheld on it, on real Postgres. */
import { describe, expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  accrue,
  classWithSeat,
  DAY_MS,
  orgRow,
  realRefundsEachTest,
  ruled,
  rulesHeld,
} from "./harness-class-pay";
import {
  auditFindings,
  noMakeUp,
  PRICE,
  standing,
} from "./harness-pay-by-fault";
import { readFeeCreditItems } from "../../../lib/backoffice/fee-credits";
import {
  clawbackBalancePaise,
  outstandingClawbackPaise,
} from "../../../lib/payments/payouts/clawback-recovery";
import {
  markOrgPayoutCompleted,
  markOrgPayoutFailed,
  markOrgPayoutReversed,
} from "../../../lib/payments/payouts/org-payout-service";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";

vi.mock("../../../lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/feature-flags")>(
    "../../../lib/feature-flags",
  )),
  ENABLE_HOST_ORGS: true,
}));

realRefundsEachTest();

const OURS = "PLATFORM_OUTAGE";
const THEIRS = "CUT_SHORT";

describe("an organisation's share", () => {
  /** 30% of the sale, and of one session of it; 0.1% tax was withheld on the payout. */
  const ORG_SHARE = (PRICE * 3) / 10;
  const ONE = ORG_SHARE / 4;
  const TAX = ORG_SHARE / 1_000;
  const ONE_TAX = Math.floor(TAX / 4);

  /** Four sessions' part of the organisation is at the bank. */
  async function sentPayout() {
    const w = await classWithSeat({ price: PRICE });
    await accrue(w.seat.paymentId);
    for (const n of [1, 2, 3, 4]) await rulesHeld(w.cls, n);
    await releaseEarningsFromHold();
    const row = await orgRow(w.seat.paymentId);
    const sentAt = new Date(Date.now() - 30 * DAY_MS);
    const payout = await prisma.organizationPayout.create({
      data: {
        organizationId: w.orgId,
        amountPaise: BigInt(ORG_SHARE - TAX),
        netPayoutPaise: BigInt(ORG_SHARE),
        tdsAmountPaise: BigInt(TAX),
        tdsRateAppliedBps: 10,
        tdsSectionApplied: "194O",
        tdsDeductedAt: sentAt,
        grossRevenuePaise: BigInt(ORG_SHARE),
        platformFeePaise: BigInt(0),
        status: "PROCESSING",
        sendStartedAt: sentAt,
        paymentGateway: "RAZORPAY",
        gatewayPayoutId: `pout_${randomUUID()}`,
        periodStart: sentAt,
        periodEnd: new Date(),
      },
    });
    await prisma.organizationEarnings.update({
      where: { id: row.id },
      data: { status: "BATCHED", orgPayoutId: payout.id },
    });
    const payee = { rail: "ORG", organizationId: w.orgId } as const;
    const books = async () => {
      const of = { paymentId: w.seat.paymentId, payoutId: payout.id };
      const tax = await prisma.tDSRecord.aggregate({
        where: { orgPayoutId: payout.id },
        _sum: { tdsAmountPaise: true },
      });
      return {
        owes: await clawbackBalancePaise(prisma, payee),
        borneByPlatform: await standing("PLATFORM_GOODWILL", of),
        taxWithheld: Number(tax._sum.tdsAmountPaise ?? 0),
      };
    };
    return { ...w, payout, payee, books };
  }
  type World = Awaited<ReturnType<typeof sentPayout>>;

  /** The expert's own unsent share of session 4 went back whoever was at fault, so only the organisation's part moves. */
  const bySide = {
    [OURS]: { owes: 0, borneByPlatform: ONE, taxWithheld: TAX },
    [THEIRS]: {
      owes: ONE - ONE_TAX,
      borneByPlatform: 0,
      taxWithheld: TAX - ONE_TAX,
    },
  };

  const lost = async (w: World, outcome: typeof OURS | typeof THEIRS) => {
    await ruled(w.cls, 4, outcome);
    await noMakeUp(w, 4);
  };

  it.each([
    ["paid", false],
    ["marked failed when the session was lost, then confirmed", true],
  ] as const)(
    "its payout was %s: that part and its tax follow the ruling, back and forth, and end with the payout",
    async (_why, lateConfirmation) => {
      for (const first of [OURS, THEIRS] as const) {
        const w = await sentPayout();
        if (lateConfirmation) {
          await markOrgPayoutFailed(w.payout.id, "bank refused");
          await lost(w, first);
          await markOrgPayoutCompleted(w.payout.id);
        } else {
          await markOrgPayoutCompleted(w.payout.id);
          await lost(w, first);
        }
        expect(await w.books()).toEqual(bySide[first]);
        const other = first === OURS ? THEIRS : OURS;
        for (const outcome of [other, first, other] as const) {
          await ruled(w.cls, 4, outcome);
          expect(await w.books()).toEqual(bySide[outcome]);
        }
        expect(
          await auditFindings({
            paymentId: w.seat.paymentId,
            payoutId: w.payout.id,
          }),
        ).toEqual([]);

        await markOrgPayoutReversed(w.payout.id, "account closed");
        expect(await w.books()).toMatchObject({
          owes: 0,
          borneByPlatform: 0,
          taxWithheld: 0,
        });
        expect(await orgRow(w.seat.paymentId)).toMatchObject({
          refundedAmountPaise: ONE,
          orgPayoutId: null,
        });
      }
    },
  );

  it("on its way: refused; once the bank answers, its tax goes with it", async () => {
    const w = await sentPayout();
    await lost(w, THEIRS);
    await expect(ruled(w.cls, 4, OURS)).rejects.toMatchObject({
      code: "SESSION_PAY_ON_ITS_WAY",
    });
    await markOrgPayoutCompleted(w.payout.id);
    expect(await w.books()).toEqual(bySide[THEIRS]);
    await ruled(w.cls, 4, OURS);
    expect(await w.books()).toEqual(bySide[OURS]);
  });

  it("already recovered from the organisation: staff are asked to send it", async () => {
    const w = await sentPayout();
    await markOrgPayoutCompleted(w.payout.id);
    await lost(w, THEIRS);
    const debt = await outstandingClawbackPaise(prisma, w.payee);
    await postLedgerTxn(prisma, {
      idempotencyKey: `clawback-recovery:${randomUUID()}`,
      kind: "ORG_PAYOUT",
      postings: [
        {
          account: { kind: "ORG_PAYABLE", organizationId: w.orgId },
          direction: "DEBIT",
          amountPaise: debt,
        },
        {
          account: { kind: "ORG_RECEIVABLE", organizationId: w.orgId },
          direction: "CREDIT",
          amountPaise: debt,
        },
      ],
    });
    await ruled(w.cls, 4, OURS);
    expect(
      (await readFeeCreditItems(prisma)).filter(
        (i) => i.feeCredit.payeeId === w.orgId,
      ),
    ).toMatchObject([{ feeCredit: { rail: "ORG", amountPaise: debt } }]);
  });

  it("a completed payout whose clawback is not recorded on it is still reported by the audit", async () => {
    const w = await sentPayout();
    await markOrgPayoutCompleted(w.payout.id);
    await lost(w, THEIRS);
    await prisma.organizationPayout.update({
      where: { id: w.payout.id },
      data: { clawbackAmountPaise: 0 },
    });

    const kinds = (
      await auditFindings({
        paymentId: w.seat.paymentId,
        payoutId: w.payout.id,
      })
    ).map((f) => f.kind);

    expect(kinds).toContain("ORG_PAYOUT_TOTAL_MISMATCH");
  });
});
