/**
 * RazorpayX's status on a payout row, on real Postgres: each report moves the row
 * forward in RazorpayX's order, a late or repeated one changes nothing (the time
 * stays when the row moved into its status), and `updatedAt`, which the payout jobs
 * age rows by, is never touched.
 */
import { describe, expect, it } from "vitest";
import "./harness-discovery.vt";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { logWebhookEvent } from "../../../lib/webhooks/event-log";
import { processRazorpayWebhookEvent } from "../../../app/api/webhooks/razorpay-dispatch";
import { recordGatewayPayoutStatus } from "../../../lib/payments/payouts/gateway-payout-status";
import { seedHost } from "./harness";

async function seedExpertPayout() {
  const host = await seedHost();
  return prisma.expertPayout.create({
    data: {
      expertProfileId: host.expertProfileId,
      provider: "RAZORPAY",
      providerPayoutId: `pout_dbtier_${randomUUID()}`,
      amountPaise: BigInt(80_000),
      status: "PROCESSING",
      method: "BANK_TRANSFER",
      idempotencyKey: `payout_dbtier_${randomUUID()}`,
    },
    select: { id: true, providerPayoutId: true, updatedAt: true },
  });
}

const expertRow = (id: string) =>
  prisma.expertPayout.findUniqueOrThrow({
    where: { id },
    select: { gatewayStatus: true, gatewayStatusAt: true, updatedAt: true },
  });

it("an expert payout: queued, processing, a late queued changes nothing, processed, reversed, a late processed changes nothing", async () => {
  const payout = await seedExpertPayout();
  const target = { rail: "expert" as const, id: payout.id };
  expect(await expertRow(payout.id)).toMatchObject({
    gatewayStatus: null,
    gatewayStatusAt: null,
  });

  expect(await recordGatewayPayoutStatus(prisma, target, "queued")).toBe(true);
  expect((await expertRow(payout.id)).gatewayStatus).toBe("QUEUED");

  expect(await recordGatewayPayoutStatus(prisma, target, "processing")).toBe(
    true,
  );
  const processing = await expertRow(payout.id);
  expect(processing.gatewayStatus).toBe("PROCESSING");

  expect(await recordGatewayPayoutStatus(prisma, target, "queued")).toBe(false);
  expect(await recordGatewayPayoutStatus(prisma, target, "processing")).toBe(
    false,
  );
  expect(await expertRow(payout.id)).toEqual(processing);

  expect(
    await recordGatewayPayoutStatus(
      prisma,
      { rail: "expert", providerPayoutId: payout.providerPayoutId! },
      "processed",
    ),
  ).toBe(true);
  expect(await recordGatewayPayoutStatus(prisma, target, "reversed")).toBe(
    true,
  );
  expect(await recordGatewayPayoutStatus(prisma, target, "processed")).toBe(
    false,
  );
  expect(await recordGatewayPayoutStatus(prisma, target, "failed")).toBe(false);

  const last = await expertRow(payout.id);
  expect(last.gatewayStatus).toBe("REVERSED");
  expect(last.updatedAt).toEqual(payout.updatedAt);
});

it("an organisation payout: queued, processing, then a late queued changes nothing", async () => {
  const org = await prisma.organization.create({
    data: { name: `db-tier-${randomUUID()}`, slug: `db-tier-${randomUUID()}` },
  });
  const payout = await prisma.organizationPayout.create({
    data: {
      organizationId: org.id,
      periodStart: new Date("2026-12-01T00:00:00Z"),
      periodEnd: new Date("2026-12-08T00:00:00Z"),
      amountPaise: BigInt(80_000),
      grossRevenuePaise: BigInt(100_000),
      platformFeePaise: BigInt(20_000),
      netPayoutPaise: BigInt(80_000),
      status: "PROCESSING",
      paymentGateway: "RAZORPAY",
    },
    select: { id: true },
  });
  const target = { rail: "org" as const, id: payout.id };

  expect(await recordGatewayPayoutStatus(prisma, target, "queued")).toBe(true);
  expect(await recordGatewayPayoutStatus(prisma, target, "processing")).toBe(
    true,
  );
  expect(await recordGatewayPayoutStatus(prisma, target, "queued")).toBe(false);
  expect(
    await prisma.organizationPayout.findUniqueOrThrow({
      where: { id: payout.id },
      select: { gatewayStatus: true },
    }),
  ).toEqual({ gatewayStatus: "PROCESSING" });
});

/** Stores and dispatches one RazorpayX payout event, as the webhook route does. */
async function deliverPayoutEvent(
  event: string,
  entity: Record<string, unknown>,
) {
  const eventId = `${event}:dbtier:${randomUUID()}`;
  const payload = { payout: { entity: { currency: "INR", ...entity } } };
  const { claim } = await logWebhookEvent(
    "RAZORPAY",
    eventId,
    event,
    payload as never,
  );
  await processRazorpayWebhookEvent(
    {
      entity: "event",
      account_id: "acc_dbtier",
      event,
      contains: ["payout"],
      created_at: Math.floor(Date.now() / 1000),
      payload,
    },
    event,
    eventId,
    claim,
  );
}

describe("a terminal payout webhook for a payout whose submission reply was lost", () => {
  async function seedUnboundPayout() {
    const host = await seedHost();
    return prisma.expertPayout.create({
      data: {
        expertProfileId: host.expertProfileId,
        provider: "RAZORPAY",
        amountPaise: BigInt(80_000),
        status: "PROCESSING",
        method: "BANK_TRANSFER",
        idempotencyKey: `payout_dbtier_${randomUUID()}`,
      },
      select: { id: true },
    });
  }

  it("binds the payout, fails it and stores RazorpayX's terminal status on it", async () => {
    const payout = await seedUnboundPayout();
    const gatewayId = `pout_dbtier_${randomUUID()}`;

    await deliverPayoutEvent("payout.rejected", {
      id: gatewayId,
      status: "rejected",
      reference_id: payout.id,
      failure_reason: "Rejected by the approver",
    });

    expect(
      await prisma.expertPayout.findUniqueOrThrow({
        where: { id: payout.id },
        select: { providerPayoutId: true, status: true, gatewayStatus: true },
      }),
    ).toEqual({
      providerPayoutId: gatewayId,
      status: "FAILED",
      gatewayStatus: "REJECTED",
    });
  });

  it("an event for a payout that is not ours stores nothing", async () => {
    const payout = await seedUnboundPayout();

    await deliverPayoutEvent("payout.rejected", {
      id: `pout_dbtier_${randomUUID()}`,
      status: "rejected",
      reference_id: randomUUID(),
    });

    expect(
      await prisma.expertPayout.findUniqueOrThrow({
        where: { id: payout.id },
        select: { providerPayoutId: true, status: true, gatewayStatus: true },
      }),
    ).toEqual({
      providerPayoutId: null,
      status: "PROCESSING",
      gatewayStatus: null,
    });
  });
});
