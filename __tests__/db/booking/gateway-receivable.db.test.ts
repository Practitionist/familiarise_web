/**
 * Money the bank took twice, on Postgres: a ₹500 sale with ₹200 refunded whose bank then takes all ₹500 books ₹300
 * off the sale and ₹200 as owed back by the gateway, in the transaction that lists it for a person. The operator's
 * door closes it once, as returned or as our loss, and an open one stays listed however old it is.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  CONSULTATION_PRICE_PAISE,
  seedCapturedConsultation,
} from "./harness-discovery";
import { opsAdmin } from "./harness-edges";
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).opsAdminAuthMock(),
);
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  handleDisputeCreated,
  handleRefundCreated,
} from "../../../app/api/webhooks/utils";
import { POST } from "../../../app/api/admin/gateway-receivables/route";
import { readRefundNeedsHuman } from "../../../lib/backoffice/needs-human";
import { gatewayReceivables } from "../../../lib/payments/ledger/gateway-receivable";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts";
import { refundNeedsSchema } from "../../../components/dashboard/backoffice/refunds/refund-needs";

beforeAll(async () => {
  opsAdmin.id = (await seedUser("ADMIN")).userId;
});

const linesOf = async (idempotencyKey: string) => {
  const txn = await prisma.ledgerTransaction.findUnique({
    where: { idempotencyKey },
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  return (
    txn &&
    Object.fromEntries(
      txn.entries.map((e) => [
        `${e.direction} ${e.account.kind}`,
        Number(e.amountPaise),
      ]),
    )
  );
};

/** Refunded ₹200, then the bank takes the whole ₹500. */
async function takenTwice() {
  const { payment, gatewayPaymentId } = await seedCapturedConsultation();
  const resolved = await resolvePaymentForEarnings(
    { id: payment.id },
    "CONSULTATION",
  );
  if (!resolved) throw new Error("the seeded payment resolves no earnings");
  await createEarningsFromPayment({
    payment: resolved.paymentForEarnings,
    appointmentType: resolved.earningsAppointmentType,
    teamAt: payment.createdAt,
  });
  await handleRefundCreated(
    `rfnd_dbtier_${randomUUID()}`,
    payment.paymentIntent,
    20_000,
    "INR",
    "processed",
    gatewayPaymentId,
    {},
    true,
  );
  const disputeId = `disp_dbtier_${randomUUID()}`;
  const lose = () =>
    handleDisputeCreated(
      disputeId,
      gatewayPaymentId,
      CONSULTATION_PRICE_PAISE,
      "INR",
      "goods_not_received",
      "lost",
      null,
      false,
      {
        phase: "chargeback",
        amountDeductedPaise: CONSULTATION_PRICE_PAISE,
        webhookEventId: `evt_dbtier_${randomUUID()}`,
      },
    );
  await lose();
  await lose();
  const row = await prisma.dispute.findUniqueOrThrow({
    where: { disputeId },
    select: { id: true },
  });
  return { disputeId, ref: row.id, paymentId: payment.id };
}

/** The needs-you list as the screen parses it, for one ref. */
const listed = async (ref: string) =>
  refundNeedsSchema
    .parse({
      items: JSON.parse(JSON.stringify(await readRefundNeedsHuman())),
    })
    .items.filter((i) => i.receivableRef === ref);

const answer = async (ref: string, outcome: string) => {
  const res = await POST(
    new NextRequest("https://x.test/api/admin/gateway-receivables", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref,
        outcome,
        reason: "Read on the Razorpay settlement of today",
      }),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: res.status, body: await res.json() };
};

describe("money the bank took twice", () => {
  it("is booked as owed by the gateway with its item, once", async () => {
    const { disputeId, ref } = await takenTwice();
    expect(await linesOf(`chargeback:${disputeId}`)).toMatchObject({
      "CREDIT GATEWAY_CLEARING": 30_000,
    });
    expect(await linesOf(`gateway-receivable:${ref}`)).toEqual({
      "DEBIT GATEWAY_RECEIVABLE": 20_000,
      "CREDIT GATEWAY_CLEARING": 20_000,
    });
    expect(await listed(ref)).toHaveLength(1);
  });

  it("comes back once, leaves the list, and refuses the other answer", async () => {
    const { ref } = await takenTwice();
    // Older than the list's 90 days, it is still there while it is open.
    await prisma.systemEvent.updateMany({
      where: { correlationId: `dispute-figure-mismatch:${ref}` },
      data: { createdAt: new Date(Date.now() - 200 * 86_400_000) },
    });
    expect(await listed(ref)).toHaveLength(1);

    const answers = await Promise.all([
      answer(ref, "RECOVERED"),
      answer(ref, "RECOVERED"),
    ]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(await linesOf(`gateway-receivable-settled:${ref}`)).toEqual({
      "DEBIT GATEWAY_CLEARING": 20_000,
      "CREDIT GATEWAY_RECEIVABLE": 20_000,
    });
    expect((await gatewayReceivables(prisma)).get(ref)).toBe(0);
    expect(await listed(ref)).toEqual([]);
    expect(await answer(ref, "WRITTEN_OFF")).toMatchObject({
      status: 409,
      body: { code: "ALREADY_SETTLED" },
    });
  });

  it("is written off as the platform's cost", async () => {
    const { ref } = await takenTwice();
    expect((await answer(ref, "WRITTEN_OFF")).status).toBe(200);
    expect(await linesOf(`gateway-receivable-settled:${ref}`)).toEqual({
      "DEBIT DISPUTE_COST": 20_000,
      "CREDIT GATEWAY_RECEIVABLE": 20_000,
    });
    expect((await answer(randomUUID(), "WRITTEN_OFF")).status).toBe(404);
  });
});
