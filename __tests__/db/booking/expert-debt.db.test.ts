/**
 * An expert's debt on real Postgres: every later payout pays it first, keeping ₹250 and the most TDS the
 * payout could carry, and no debt stops payouts; an administrator records a bank repayment under its UTR or
 * writes a debt off, never past what is owed, with one administrator or, above ₹25,000 with two active,
 * a second one; a payout that fails after a write-off owes its released recovery again.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import { balancePaise, seedCompletedPayout } from "./harness-payouts";

jest.mock("../../../lib/auth-helpers", () =>
  jest.requireActual("./harness-edges").opsAdminAuthMock(),
);
jest.mock("../../../lib/backoffice/money-limit", () =>
  jest.requireActual("./harness-edges").moneyBudgetMock(),
);
jest.mock("../../../lib/redis", () =>
  jest.requireActual("./harness-payout-mocks").redisOpenMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-payout-mocks").cronLeaseMock(),
);
jest.mock("../../../lib/feature-flags", () =>
  jest.requireActual("./harness-payout-mocks").livePayoutsMock(),
);
jest.mock("../../../lib/payments/payouts/balance-preflight", () =>
  jest.requireActual("./harness-payout-mocks").balanceCoversMock(),
);
jest.mock("../../../lib/payments/payouts/razorpay-payouts", () =>
  jest.requireActual("./harness-payout-mocks").razorpayXMock(),
);

import { NextRequest } from "next/server";
import {
  checkPayoutEligibility,
  createPayoutBatch,
} from "../../../lib/payments/payouts/payout-service";
import { readExpertDebt } from "../../../lib/data/expert-debt";
import { staleClawbackFindings } from "../../../scripts/reconcile/tax-and-clawback-steps";
import { ledgerAccountId } from "../../../lib/payments/ledger/post";
import { GET as debtRead } from "../../../app/api/admin/experts/[expertProfileId]/debt/route";
import { POST as repaymentDoor } from "../../../app/api/admin/experts/[expertProfileId]/debt/repayments/route";
import { POST as writeOffDoor } from "../../../app/api/admin/experts/[expertProfileId]/debt/write-offs/route";
import { POST as approveProposal } from "../../../app/api/admin/ops-proposals/[id]/approve/route";
import { seedUser } from "../seed";
import { opsAdmin } from "./harness-edges";
import { journals } from "./harness-payouts";
import { outstandingClawbackPaise } from "../../../lib/payments/payouts/clawback-recovery";
import {
  deliverFailure,
  mintApproved,
  seedPayee,
  seedReadyEarning,
  send,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";

const { createPayout } = razorpayX;

payoutDoublesForSuite();
openPayoutControlsForSuite();
beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});

/** A refund after payout left the expert owing `paise`: the clawback journal against an old payout. */
async function seedDebt(expertProfileId: string, paise: number) {
  const paidPayoutId = await seedCompletedPayout(expertProfileId, paise);
  await postLedgerTxn(prisma, {
    idempotencyKey: `clawback:rfnd_dbtier_${randomUUID()}:${paidPayoutId}`,
    kind: "PAYOUT",
    payoutId: paidPayoutId,
    postings: [
      {
        account: { kind: "EXPERT_RECEIVABLE", expertProfileId },
        direction: "DEBIT",
        amountPaise: paise,
      },
      {
        account: { kind: "EXPERT_PAYABLE", expertProfileId },
        direction: "CREDIT",
        amountPaise: paise,
      },
    ],
  });
}

/** A verified PAN of an individual, so 194-O withholds at most 0.1% of the gross. */
async function seedVerifiedPan(expertProfileId: string) {
  await prisma.expertTaxInfo.create({
    data: {
      expertProfileId,
      panEncrypted: Buffer.from("dbtier-pan"),
      panLast4: "234F",
      isPanVerified: true,
      taxEntityType: "INDIVIDUAL",
    },
  });
}

const owed = (expertProfileId: string) =>
  outstandingClawbackPaise(prisma, { rail: "CONSULTANT", expertProfileId });

describe("recovery from later payouts", () => {
  it("₹15,000 owed and a ₹6,000 payout: ₹5,744 goes to the debt and the payout keeps ₹256 (₹250 and the most TDS it could carry)", async () => {
    const { host, buyer } = await seedPayee();
    await seedVerifiedPan(host.expertProfileId);
    await seedDebt(host.expertProfileId, 1_500_000);
    // The sale gross equals the share here, so the TDS bound is 0.1% of ₹6,000: ₹6.
    const earning = await seedReadyEarning(
      host.expertProfileId,
      buyer.userId,
      600_000,
    );
    await prisma.expertEarnings.update({
      where: { id: earning.id },
      data: { grossAmountPaise: BigInt(600_000), platformFeePaise: BigInt(0) },
    });

    const payout = await mintApproved(host.expertProfileId);

    expect(payout.amountPaise).toBe(600_000);
    const recovery = await prisma.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `clawback-recovery:${payout.id}` },
      select: { entries: { select: { direction: true, amountPaise: true } } },
    });
    expect(
      recovery.entries.find((e) => e.direction === "DEBIT")?.amountPaise,
    ).toBe(574_400);
    expect(await owed(host.expertProfileId)).toBe(925_600);

    // The send moves the rest, never less than ₹250.
    await send(payout.id, createPayout);
    const sentAmount = (createPayout.mock.calls[0][0] as { amount: number })
      .amount;
    expect(sentAmount).toBeGreaterThanOrEqual(25_000);
    expect(sentAmount).toBeLessThanOrEqual(600_000 - 574_400);
  });

  it("an expert owing more than ₹10,000 is still paid out, and eligibility never names a recovery pause", async () => {
    const { host, buyer } = await seedPayee();
    await seedDebt(host.expertProfileId, 2_000_000);
    await seedReadyEarning(host.expertProfileId, buyer.userId, 600_000);

    expect((await checkPayoutEligibility(host.expertProfileId)).reason).toBe(
      null,
    );
    const payout = await mintApproved(host.expertProfileId);
    expect(payout.amountPaise).toBe(600_000);
    expect(await owed(host.expertProfileId)).toBeLessThan(2_000_000);
  });

  it("a failed payout releases its recovery: the expert owes it again", async () => {
    const { host, buyer } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);
    await seedReadyEarning(host.expertProfileId, buyer.userId, 600_000);
    const payout = await mintApproved(host.expertProfileId);
    const providerPayoutId = await send(payout.id, createPayout);
    expect(await owed(host.expertProfileId)).toBeLessThan(1_500_000);

    await deliverFailure(providerPayoutId, { code: "imps_not_allowed" });

    expect(await owed(host.expertProfileId)).toBe(1_500_000);
    expect(await balancePaise("EXPERT_RECEIVABLE", host.expertProfileId)).toBe(
      1_500_000,
    );
  });
});

const params = (expertProfileId: string) => ({
  params: Promise.resolve({ expertProfileId }),
});

function repay(
  expertProfileId: string,
  body: { amountPaise: number; bankReference: string; receivedOn?: string },
) {
  return repaymentDoor(
    new NextRequest(
      `https://x.test/api/admin/experts/${expertProfileId}/debt/repayments`,
      {
        method: "POST",
        body: JSON.stringify({
          receivedOn: "2026-12-14",
          reason: "Bank transfer from the expert",
          ...body,
        }),
      },
    ),
    params(expertProfileId),
  );
}

function writeOff(
  expertProfileId: string,
  amountPaise: number,
  idempotencyKey: string = randomUUID(),
) {
  return writeOffDoor(
    new NextRequest(
      `https://x.test/api/admin/experts/${expertProfileId}/debt/write-offs`,
      {
        method: "POST",
        body: JSON.stringify({
          amountPaise,
          idempotencyKey,
          reason: "Too small to chase",
        }),
      },
    ),
    params(expertProfileId),
  );
}

/** The approved sentences staged on the expert's debt bells, oldest first. */
async function debtBells(expertProfileId: string): Promise<string[]> {
  const rows = await prisma.notificationOutbox.findMany({
    where: { entityRef: `expertDebt:${expertProfileId}` },
    orderBy: { createdAt: "asc" },
    select: { payload: true },
  });
  return rows.map((r) => String((r.payload as { message?: unknown }).message));
}

describe("an administrator records a repayment", () => {
  it("₹5,000 by bank transfer against ₹15,000 owed: Dr CASH / Cr EXPERT_RECEIVABLE, ₹10,000 owed after, one ops row, one bell", async () => {
    const { host } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);

    const res = await repay(host.expertProfileId, {
      amountPaise: 500_000,
      bankReference: "HDFC0000123",
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "recorded",
      owedBeforePaise: 1_500_000,
      owedAfterPaise: 1_000_000,
    });
    expect(
      await journals({
        idempotencyKey: `expert-debt-repayment:${host.expertProfileId}:HDFC0000123`,
      }),
    ).toEqual([["CREDIT EXPERT_RECEIVABLE 500000", "DEBIT CASH 500000"]]);
    expect(await owed(host.expertProfileId)).toBe(1_000_000);
    const logs = await prisma.opsActionLog.findMany({
      where: { targetKind: "ExpertProfile", targetId: host.expertProfileId },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      action: "expertDebt.repay",
      reason: "Bank transfer from the expert",
      before: { owedPaise: 1_500_000 },
      after: expect.objectContaining({ owedPaise: 1_000_000 }),
    });
    expect(await debtBells(host.expertProfileId)).toEqual([
      "We've recorded your payment of ₹5,000. You now owe ₹10,000.",
    ]);
    const view = await readExpertDebt(prisma, host.expertProfileId);
    expect(view.owedPaise).toBe(1_000_000);
    expect(view.lines.map((l) => [l.kind, l.paise])).toEqual([
      ["OWED", 1_500_000],
      ["REPAID", 500_000],
    ]);
    expect(view.lines[0].driver).toBe("REFUND");
  });

  it("the same bank reference again replays and posts nothing; with another amount it is refused", async () => {
    const { host } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);
    await repay(host.expertProfileId, {
      amountPaise: 500_000,
      bankReference: "HDFC0000123",
    });

    const again = await repay(host.expertProfileId, {
      amountPaise: 500_000,
      bankReference: "hdfc0000123",
    });
    expect(await again.json()).toMatchObject({ status: "replayed" });
    const other = await repay(host.expertProfileId, {
      amountPaise: 400_000,
      bankReference: "HDFC0000123",
    });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ code: "REFERENCE_REUSED" });

    expect(await owed(host.expertProfileId)).toBe(1_000_000);
    expect(await debtBells(host.expertProfileId)).toHaveLength(1);
  });

  it("₹16,000 against ₹15,000 owed is refused EXCEEDS_OWED, and nothing owed is refused NOTHING_OWED; nothing is posted", async () => {
    const { host } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);

    const over = await repay(host.expertProfileId, {
      amountPaise: 1_600_000,
      bankReference: "HDFC0000999",
    });
    expect(over.status).toBe(409);
    expect(await over.json()).toMatchObject({ code: "EXCEEDS_OWED" });

    const clear = (await seedPayee()).host;
    const none = await repay(clear.expertProfileId, {
      amountPaise: 100,
      bankReference: "HDFC0000998",
    });
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ code: "NOTHING_OWED" });

    expect(await owed(host.expertProfileId)).toBe(1_500_000);
    expect(
      await prisma.ledgerTransaction.count({
        where: {
          idempotencyKey: {
            startsWith: "expert-debt-repayment:" + host.expertProfileId,
          },
        },
      }),
    ).toBe(0);
  });
});

describe("an administrator writes a debt off", () => {
  it("₹2,000: Dr EXPERT_DEBT_WRITE_OFF / Cr EXPERT_RECEIVABLE, and the expert owes nothing", async () => {
    const { host } = await seedPayee();
    await seedDebt(host.expertProfileId, 200_000);
    const key = randomUUID();

    const res = await writeOff(host.expertProfileId, 200_000, key);

    expect(await res.json()).toMatchObject({
      status: "written_off",
      owedBeforePaise: 200_000,
      owedAfterPaise: 0,
    });
    expect(
      await journals({ idempotencyKey: `expert-debt-write-off:${key}` }),
    ).toEqual([
      ["CREDIT EXPERT_RECEIVABLE 200000", "DEBIT EXPERT_DEBT_WRITE_OFF 200000"],
    ]);
    expect(await owed(host.expertProfileId)).toBe(0);
    expect(await debtBells(host.expertProfileId)).toEqual([
      "We've cancelled ₹2,000 you owed us. You now owe nothing.",
    ]);
    // The same key again replays.
    expect(
      await (await writeOff(host.expertProfileId, 200_000, key)).json(),
    ).toMatchObject({ status: "replayed" });
  });

  it("₹30,000 with two administrators active is held as a proposal and posts once another administrator approves it", async () => {
    const proposer = opsAdmin.id;
    const approver = (await seedUser("ADMIN")).userId;
    const { host } = await seedPayee();
    await seedDebt(host.expertProfileId, 3_000_000);

    const held = await writeOff(host.expertProfileId, 3_000_000);
    expect(held.status).toBe(202);
    const { proposalId } = (await held.json()) as { proposalId: string };
    expect(await owed(host.expertProfileId)).toBe(3_000_000);

    opsAdmin.id = approver;
    try {
      const approved = await approveProposal(
        new NextRequest(
          `https://x.test/api/admin/ops-proposals/${proposalId}/approve`,
          {
            method: "POST",
            body: JSON.stringify({ reason: "Checked the account" }),
          },
        ),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approved.status).toBe(200);
    } finally {
      opsAdmin.id = proposer;
    }
    expect(await owed(host.expertProfileId)).toBe(0);
    expect(
      await prisma.ledgerTransaction.count({
        where: {
          kind: "EXPERT_DEBT",
          entries: {
            some: { account: { expertProfileId: host.expertProfileId } },
          },
        },
      }),
    ).toBe(1);
  });

  it("a write-off and a mint racing on ₹15,000 owed never take the debt below zero", async () => {
    const { host, buyer } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);
    await seedReadyEarning(host.expertProfileId, buyer.userId, 600_000);

    const [door, mint] = await Promise.allSettled([
      writeOff(host.expertProfileId, 1_500_000),
      createPayoutBatch([host.expertProfileId]),
    ]);

    // Each finishes one of its two ways: the write-off posts or finds less owed; the mint takes what is left.
    expect(door.status).toBe("fulfilled");
    const answer = door.status === "fulfilled" ? await door.value.json() : null;
    expect(["written_off", "EXCEEDS_OWED"]).toContain(
      answer?.status ?? answer?.code,
    );
    expect(mint).toMatchObject({
      status: "fulfilled",
      value: { failed: 0 },
    });
    const writtenOff = await journals({
      kind: "EXPERT_DEBT",
      entries: { some: { account: { expertProfileId: host.expertProfileId } } },
    });
    const recovered = await prisma.ledgerTransaction.findMany({
      where: {
        idempotencyKey: { startsWith: "clawback-recovery:" },
        entries: {
          some: { account: { expertProfileId: host.expertProfileId } },
        },
      },
      select: { id: true },
    });
    // At least one moved the debt, and together they never took more than was owed.
    expect(writtenOff.length + recovered.length).toBeGreaterThanOrEqual(1);
    expect(
      await balancePaise("EXPERT_RECEIVABLE", host.expertProfileId),
    ).toBeGreaterThanOrEqual(0);
  });

  it("a write-off of everything, then a failed payout whose recovery was counted: the released amount is owed again", async () => {
    const { host, buyer } = await seedPayee();
    await seedDebt(host.expertProfileId, 1_500_000);
    await seedReadyEarning(host.expertProfileId, buyer.userId, 600_000);
    const payout = await mintApproved(host.expertProfileId);
    const providerPayoutId = await send(payout.id, createPayout);
    const left = await owed(host.expertProfileId);
    const recovered = 1_500_000 - left;
    expect(recovered).toBeGreaterThan(0);

    await writeOff(host.expertProfileId, left);
    expect(await owed(host.expertProfileId)).toBe(0);
    await deliverFailure(providerPayoutId, { code: "imps_not_allowed" });

    expect(await owed(host.expertProfileId)).toBe(recovered);
  });
});

it("a repayment counts as recovered for the 90-day stale finding", async () => {
  const { host } = await seedPayee();
  await seedDebt(host.expertProfileId, 500_000);
  const accountId = ledgerAccountId({
    kind: "EXPERT_RECEIVABLE",
    expertProfileId: host.expertProfileId,
  });
  const later = new Date(Date.now() + 100 * 24 * 60 * 60 * 1000);
  expect(
    await staleClawbackFindings(later, undefined, prisma, [accountId]),
  ).toHaveLength(1);

  await repay(host.expertProfileId, {
    amountPaise: 500_000,
    bankReference: "ICIC0000456",
  });

  expect(
    await staleClawbackFindings(later, undefined, prisma, [accountId]),
  ).toEqual([]);
});

it("the administrator's read lists the debt's lines, the open retries and the last failure", async () => {
  const { host } = await seedPayee();
  await seedDebt(host.expertProfileId, 1_500_000);
  await repay(host.expertProfileId, {
    amountPaise: 500_000,
    bankReference: "HDFC0000777",
  });

  const res = await debtRead(
    new NextRequest(
      `https://x.test/api/admin/experts/${host.expertProfileId}/debt`,
    ),
    params(host.expertProfileId),
  );

  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    owedPaise: 1_000_000,
    lines: [
      expect.objectContaining({ kind: "OWED", paise: 1_500_000 }),
      expect.objectContaining({ kind: "REPAID", paise: 500_000 }),
    ],
    openRetries: [],
    lastFailure: null,
  });
});

it("a malformed expert id is refused 400 on all three debt routes, and an unknown one 404", async () => {
  const read = (id: string) =>
    debtRead(
      new NextRequest(`https://x.test/api/admin/experts/${id}/debt`),
      params(id),
    );
  expect((await read("not-a-uuid")).status).toBe(400);
  expect(
    (
      await repay("not-a-uuid", {
        amountPaise: 100,
        bankReference: "HDFC0000001",
      })
    ).status,
  ).toBe(400);
  expect((await writeOff("not-a-uuid", 100)).status).toBe(400);
  const unknown = randomUUID();
  expect((await read(unknown)).status).toBe(404);
  expect((await writeOff(unknown, 100)).status).toBe(404);
});
