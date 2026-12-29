/**
 * A bank fee given back after the payee had paid it, on Postgres: the list asks staff to send what we owe them now, an
 * expert or an organisation alike, and the door that records the transfer ends the item once. The figure follows the
 * books, so money another debt has used is no longer asked for.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeAll, expect, it, vi } from "vitest";
import { opsAdmin } from "./harness-edges";
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).opsAdminAuthMock(),
);

import { POST } from "../../../app/api/admin/dispute-fee-credits/route";
import { refundNeedsSchema } from "../../../components/dashboard/backoffice/refunds/refund-needs";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { readExpertDebt } from "../../../lib/data/expert-debt";
import { recordDisputeFee } from "../../../lib/payments/dispute-fee";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import type { ClawbackPayee } from "../../../lib/payments/payouts/clawback-recovery";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  disputedConsultation,
  FEE,
  fee,
  orgOwes,
  owedBy,
  rule,
  salariedConsultation,
  takeFromPayout,
} from "./harness-dispute-fees";

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});

const idOf = (payee: ClawbackPayee) =>
  payee.rail === "EXPERT" ? payee.expertProfileId : payee.organizationId;

/** The item staff see for this payee, as the screen parses the list. */
const listed = async (payee: ClawbackPayee) =>
  refundNeedsSchema
    .parse({ items: JSON.parse(JSON.stringify(await readRefundNeedsHuman())) })
    .items.filter((i) => i.feeCredit?.payeeId === idOf(payee));

const utr = () => `UTR${randomUUID().replaceAll("-", "").slice(0, 12)}`;

const send = async (
  payee: ClawbackPayee,
  amountPaise: number,
  bankReference = utr(),
) => {
  const res = await POST(
    new NextRequest("https://x.test/api/admin/dispute-fee-credits", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rail: payee.rail,
        payeeId: idOf(payee),
        amountPaise,
        bankReference,
        sentOn: "2026-12-01",
        reason: "Sent from our bank account",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: res.status, body: await res.json() };
};

const cashOut = async (payee: ClawbackPayee) => {
  const lines = await prisma.ledgerEntry.findMany({
    where: {
      direction: "CREDIT",
      account: { kind: "CASH" },
      transaction: {
        idempotencyKey: { startsWith: `dispute-fee-sent:${idOf(payee)}:` },
      },
    },
    select: { amountPaise: true },
  });
  return lines.map((l) => Number(l.amountPaise));
};

/** A fee this payee paid out of a payout, which the bank then gave back. */
async function paidThenReturned(
  booking: Awaited<ReturnType<typeof disputedConsultation>>,
  payee: ClawbackPayee,
) {
  await rule(booking.payment.appointmentId!, "HOST_ABSENT", true);
  await recordDisputeFee(booking.disputeId, fee());
  await takeFromPayout(payee, FEE);
  await recordDisputeFee(booking.disputeId, fee({ reversed: true }));
}

it("asks for what we owe the expert now, and one recorded transfer ends it", async () => {
  const booking = await disputedConsultation();
  const { expertProfileId } = booking.host;
  const payee = { rail: "EXPERT", expertProfileId } as const;
  await paidThenReturned(booking, payee);
  expect(await listed(payee)).toMatchObject([
    { kind: "fee-credit", feeCredit: { rail: "EXPERT", amountPaise: FEE } },
  ]);

  // Another debt of ₹1,000 comes up before anyone sends it.
  await postLedgerTxn(prisma, {
    idempotencyKey: `clawback:refund_${randomUUID()}:later`,
    kind: "PAYOUT",
    postings: [
      {
        account: { kind: "EXPERT_RECEIVABLE", expertProfileId },
        direction: "DEBIT",
        amountPaise: 100_000,
      },
      {
        account: { kind: "EXPERT_PAYABLE", expertProfileId },
        direction: "CREDIT",
        amountPaise: 100_000,
      },
    ],
  });
  const [item] = await listed(payee);
  expect(item.message).toContain("₹2,000.00");
  expect(item.feeCredit?.amountPaise).toBe(200_000);

  const reference = utr();
  expect(await send(payee, 200_000, reference)).toMatchObject({
    status: 200,
    body: { status: "recorded", duePaise: 0 },
  });
  expect(await send(payee, 200_000, reference)).toMatchObject({
    body: { status: "replayed" },
  });
  expect(await send(payee, 200_000)).toMatchObject({
    status: 409,
    body: { code: "EXCEEDS_DUE" },
  });

  expect(await listed(payee)).toEqual([]);
  expect(await cashOut(payee)).toEqual([200_000]);
  expect(await owedBy(expertProfileId)).toBe(0);
  expect(
    (await readExpertDebt(prisma, expertProfileId)).lines.at(-1),
  ).toMatchObject({ kind: "SENT", driver: null });
  const log = await prisma.opsActionLog.findFirstOrThrow({
    where: { action: "disputeFeeCredit.sent", targetId: expertProfileId },
    select: { actorUserId: true, after: true },
  });
  expect(log).toMatchObject({
    actorUserId: opsAdmin.id,
    after: { bankReference: reference, amountPaise: 200_000 },
  });
});

it("lists nothing while the expert had paid none of it", async () => {
  const booking = await disputedConsultation();
  const payee = {
    rail: "EXPERT",
    expertProfileId: booking.host.expertProfileId,
  } as const;
  await rule(booking.payment.appointmentId!, "HOST_ABSENT", true);
  await recordDisputeFee(booking.disputeId, fee());
  await recordDisputeFee(booking.disputeId, fee({ reversed: true }));
  expect(await listed(payee)).toEqual([]);
  expect(await send(payee, FEE)).toMatchObject({
    status: 409,
    body: { code: "NOTHING_TO_SEND" },
  });
});

it("treats a salaried expert's organisation the same, and two admins at once record one transfer", async () => {
  const booking = await salariedConsultation();
  const payee = { rail: "ORG", organizationId: booking.orgId } as const;
  await paidThenReturned(booking, payee);
  expect(await listed(payee)).toMatchObject([
    { feeCredit: { rail: "ORG", name: "Salaried org", amountPaise: FEE } },
  ]);

  const answers = await Promise.all([send(payee, FEE), send(payee, FEE)]);

  expect(answers.map((a) => a.status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect(await cashOut(payee)).toEqual([FEE]);
  expect(await listed(payee)).toEqual([]);
  expect(await orgOwes(booking.orgId)).toBe(0);
  // Every account of theirs is settled, so a later debt is owed in full.
  expect(await takeFromPayout(payee, FEE)).toBe(0);
});
