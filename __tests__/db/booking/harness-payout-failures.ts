/**
 * An expert with a verified account, READY earnings, a batched payout approved and sent through the real
 * send path, and RazorpayX's failure delivered through the real webhook handler: what the payout failure,
 * retry and debt suites share. The suite mocks RazorpayX's client, Redis and the live-payouts flag.
 */
import { expect, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { handleRazorpayPayoutWebhook } from "../../../app/api/webhooks/utils";
import {
  approvePayout,
  createPayoutBatch,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import { createOrgPayoutBatch } from "../../../lib/payments/payouts/org-payout-service";
import { HOUR_MS, seedLearner, seedHost } from "./harness";

const DAY_MS = 24 * HOUR_MS;

export async function seedPayee() {
  const host = await seedHost();
  const buyer = await seedLearner();
  const account = await seedVerifiedAccount(host.expertProfileId);
  return { host, buyer, account };
}

/** A verified default account past any cooling-off; any earlier default stops being the default. */
export async function seedVerifiedAccount(expertProfileId: string) {
  await prisma.payoutAccount.updateMany({
    where: { expertProfileId, isDefault: true },
    data: { isDefault: false },
  });
  return prisma.payoutAccount.create({
    data: {
      expertProfileId,
      provider: "RAZORPAY",
      accountType: "BANK_ACCOUNT",
      razorpayFundAccId: `fa_dbtier_${randomUUID()}`,
      isVerified: true,
      nameCheck: "MATCHED",
      isDefault: true,
    },
  });
}

/** One READY earning of `sharePaise` for the expert on a fresh card payment. */
export async function seedReadyEarning(
  expertProfileId: string,
  userId: string,
  sharePaise: number,
) {
  const gross = sharePaise + Math.round(sharePaise / 4);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(gross),
      originalAmountPaise: BigInt(gross),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(gross) }] },
      expiresAt: null,
    },
  });
  return prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(gross),
      platformFeePaise: BigInt(gross - sharePaise),
      expertSharePaise: BigInt(sharePaise),
      status: "READY",
      holdUntilAt: new Date(Date.now() - 60_000),
    },
  });
}

/** Batches the expert's READY earnings; a payout a gate holds is approved by a person. */
export async function mintApproved(expertProfileId: string) {
  const run = await createPayoutBatch([expertProfileId]);
  expect(run).toMatchObject({ minted: 1, failed: 0 });
  const minted = await prisma.expertPayout.findFirstOrThrow({
    where: { expertProfileId, batchId: run.batchId },
  });
  if (minted.status === "PENDING") {
    await approvePayout(minted.id, "admin_dbtier");
  }
  return prisma.expertPayout.findUniqueOrThrow({ where: { id: minted.id } });
}

/** The organisation's released shares in one approved payout, to a bank account verified three days ago. */
export async function approvedOrgPayout(organizationId: string) {
  const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS);
  const settledAt = daysFromNow(-3);
  const account = await prisma.organizationPayoutAccount.create({
    data: {
      organizationId,
      accountHolderName: "Host org",
      accountNumberLast4: "4321",
      bankName: "Test Bank",
      ifscCode: "TEST0000001",
      razorpayFundAccountId: `fa_dbtier_${organizationId}`,
      status: "VERIFIED",
      verifiedAt: settledAt,
    },
  });
  await prisma.$executeRaw`UPDATE "OrganizationPayoutAccount" SET "updatedAt" = ${settledAt} WHERE id = ${account.id}`;
  const { payoutId } = await createOrgPayoutBatch(
    organizationId,
    daysFromNow(-90),
    daysFromNow(1),
  );
  await prisma.organizationPayout.updateMany({
    where: { organizationId },
    data: { status: "APPROVED", platformHeldAt: null },
  });
  return payoutId;
}

/** Sends an APPROVED payout through the real send path; RazorpayX's mock answers `createPayout`. */
export async function send(
  payoutId: string,
  createPayout: Mock,
): Promise<string> {
  const providerPayoutId = `pout_${randomUUID()}`;
  createPayout.mockResolvedValueOnce({
    id: providerPayoutId,
    status: "processing",
  });
  const result = await processPayoutById(payoutId);
  expect(result).toMatchObject({ success: true, providerPayoutId });
  return providerPayoutId;
}

/** RazorpayX's failure, rejection or return of a payout, as its webhook delivers it. */
export async function deliverFailure(
  providerPayoutId: string,
  failure: { code: string | null; source?: string | null },
  status: "failed" | "rejected" | "reversed" = "failed",
) {
  await handleRazorpayPayoutWebhook(`payout.${status}`, {
    id: providerPayoutId,
    status,
    failure_reason: failure.code ?? "RazorpayX failure",
    failure: {
      code: failure.code,
      source: failure.source ?? null,
      gatewayStatus: status,
    },
  });
}

export const payoutOf = (id: string) =>
  prisma.expertPayout.findUniqueOrThrow({ where: { id } });

/** The approved sentence staged for the expert's bell about one payout, or null. */
export async function bellMessageFor(payoutId: string): Promise<string[]> {
  const rows = await prisma.notificationOutbox.findMany({
    where: { entityRef: { startsWith: `consultantPayout:${payoutId}` } },
    select: { payload: true },
  });
  return rows.flatMap((r) => {
    const message = (r.payload as { message?: unknown } | null)?.message;
    return typeof message === "string" ? [message] : [];
  });
}

/** An expert with one READY earning of `sharePaise`, batched, approved and sent through the real send path. */
export async function sentPayout(sharePaise: number, createPayout: Mock) {
  const { host, buyer, account } = await seedPayee();
  const earning = await seedReadyEarning(
    host.expertProfileId,
    buyer.userId,
    sharePaise,
  );
  const payout = await mintApproved(host.expertProfileId);
  const providerPayoutId = await send(payout.id, createPayout);
  return { host, buyer, account, earning, payout, providerPayoutId };
}

/** The bank completes a sent payout, as RazorpayX's webhook delivers it. */
export const deliverCompletion = (providerPayoutId: string) =>
  handleRazorpayPayoutWebhook("payout.processed", {
    id: providerPayoutId,
    status: "processed",
    utr: `utr_${randomUUID()}`,
  });

/** An organisation's READY share of one booking; the expert's own share is not the subject, so it waits. */
export async function seedReadyOrgShare(
  organizationId: string,
  expertProfileId: string,
  paise: number,
) {
  const expert = await seedReadyEarning(
    expertProfileId,
    (await seedLearner()).userId,
    paise,
  );
  await prisma.expertEarnings.update({
    where: { id: expert.id },
    data: { status: "PENDING", holdUntilAt: null },
  });
  return prisma.organizationEarnings.create({
    data: {
      organizationId,
      paymentId: expert.paymentId,
      grossAmountPaise: expert.grossAmountPaise,
      platformFeePaise: BigInt(0),
      orgSharePaise: BigInt(paise),
      expertSharePaise: BigInt(0),
      status: "READY",
      holdUntilAt: new Date(Date.now() - HOUR_MS),
    },
  });
}
