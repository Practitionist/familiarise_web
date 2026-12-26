/**
 * Manual organisation payout decisions on real Postgres: a cancel returns the money once,
 * an approval needs a second person, and a large batch waits for Familiarise.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { EarningStatus } from "@prisma/client";

import { PATCH } from "../../../app/api/organizations/[orgId]/payouts/[payoutId]/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { holdOrgPayout } from "../../../lib/payments/payouts/org-payout-platform-hold";
import {
  outstandingClawbackPaise,
  recoverClawbackOnPayout,
  type ClawbackPayee,
} from "../../../lib/payments/payouts/clawback-recovery";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import {
  addMember,
  auditActions,
  daysFromNow,
  jsonRequest,
  seedSponsorOrg,
  signIn,
  type SponsorOrg,
} from "./harness-sponsor";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);

async function seedEarningOn(
  orgId: string,
  payoutId: string,
  status: EarningStatus,
) {
  const buyer = await seedUser();
  const payment = await prisma.payment.create({
    data: {
      amountPaise: BigInt(100_000),
      originalAmountPaise: BigInt(100_000),
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      userId: buyer.userId,
      hostOrganizationId: orgId,
      isMockPayment: true,
      legs: { create: [{ source: "CARD", amountPaise: BigInt(100_000) }] },
    },
    select: { id: true },
  });
  const earning = await prisma.organizationEarnings.create({
    data: {
      organizationId: orgId,
      paymentId: payment.id,
      grossAmountPaise: BigInt(100_000),
      platformFeePaise: BigInt(10_000),
      orgSharePaise: BigInt(90_000),
      expertSharePaise: BigInt(0),
      status,
      orgPayoutId: payoutId,
    },
    select: { id: true },
  });
  return earning.id;
}

async function seedPayout(org: SponsorOrg, amountPaise: number) {
  const payout = await prisma.organizationPayout.create({
    data: {
      organizationId: org.orgId,
      amountPaise: BigInt(amountPaise),
      grossRevenuePaise: BigInt(amountPaise),
      platformFeePaise: BigInt(0),
      netPayoutPaise: BigInt(amountPaise),
      status: "PENDING",
      paymentGateway: "RAZORPAY",
      periodStart: daysFromNow(-30),
      periodEnd: daysFromNow(-1),
    },
    select: { id: true },
  });
  return payout.id;
}

/** The batch's creator, as the payout run records a manual one. */
const createdBy = (org: SponsorOrg, payoutId: string) =>
  prisma.orgAuditLog.create({
    data: {
      organizationId: org.orgId,
      actorOrgMembershipId: org.owner.membershipId,
      category: "PAYOUT",
      action: AUDIT_ACTIONS.PAYOUT.PAYOUT_INITIATED,
      description: "Batch created",
      details: { payoutId },
    },
  });

/** The organisation owes `paise` from an earlier refund and this batch nets it. */
async function owe(
  payee: Extract<ClawbackPayee, { rail: "ORG" }>,
  payoutId: string,
  paise: number,
) {
  await prisma.$transaction(async (tx) => {
    await postLedgerTxn(tx, {
      idempotencyKey: `clawback:refund_${randomUUID()}:earlier`,
      kind: "ORG_PAYOUT",
      postings: [
        { account: { kind: "CASH" }, direction: "DEBIT", amountPaise: paise },
        {
          account: {
            kind: "ORG_PAYABLE",
            organizationId: payee.organizationId,
          },
          direction: "CREDIT",
          amountPaise: paise,
        },
      ],
    });
    await recoverClawbackOnPayout(tx, {
      payee,
      payoutId,
      recoverablePaise: paise,
    });
  });
}

const patch = (org: SponsorOrg, payoutId: string, body: object) =>
  PATCH(jsonRequest("PATCH", body), {
    params: Promise.resolve({ orgId: org.orgId, payoutId }),
  });

const payoutRow = (id: string) =>
  prisma.organizationPayout.findUniqueOrThrow({ where: { id } });
const earningRow = (id: string) =>
  prisma.organizationEarnings.findUniqueOrThrow({ where: { id } });

describe("PATCH an organisation payout", () => {
  it("cancels once: batched earnings and the netted clawback come back, a refunded earning does not", async () => {
    const org = await seedSponsorOrg();
    const payoutId = await seedPayout(org, 160_000);
    const batched = await seedEarningOn(org.orgId, payoutId, "BATCHED");
    const refunded = await seedEarningOn(org.orgId, payoutId, "REFUNDED");
    const payee = { rail: "ORG" as const, organizationId: org.orgId };
    await owe(payee, payoutId, 20_000);
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(0);

    const answers = await Promise.all([
      patch(org, payoutId, { status: "CANCELLED" }),
      patch(org, payoutId, { status: "CANCELLED" }),
    ]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await payoutRow(payoutId)).status).toBe("CANCELLED");
    expect(await earningRow(batched)).toMatchObject({
      status: "READY",
      orgPayoutId: null,
    });
    expect(await earningRow(refunded)).toMatchObject({
      status: "REFUNDED",
      orgPayoutId: payoutId,
    });
    expect(await outstandingClawbackPaise(prisma, payee)).toBe(20_000);
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PAYOUT.PAYOUT_CANCELLED,
    ]);
  });

  it("cannot cancel its way out of a Familiarise hold, even at the same moment", async () => {
    const org = await seedSponsorOrg();
    const held = await seedPayout(org, 100_000);
    const earningId = await seedEarningOn(org.orgId, held, "BATCHED");
    await holdOrgPayout(prisma, held);

    const refused = await patch(org, held, { status: "CANCELLED" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "PAYOUT_HELD" });
    expect((await payoutRow(held)).status).toBe("PENDING");
    expect(await earningRow(earningId)).toMatchObject({
      status: "BATCHED",
      orgPayoutId: held,
    });

    const racing = await seedPayout(org, 100_000);
    await Promise.allSettled([
      holdOrgPayout(prisma, racing),
      patch(org, racing, { status: "CANCELLED" }),
    ]);
    const after = await payoutRow(racing);
    // One of the two wins: a held payout is never also cancelled.
    expect(after.platformHeldAt === null).toBe(after.status === "CANCELLED");
  });

  it("refuses the creator while a second approver exists, then lets that person approve", async () => {
    const org = await seedSponsorOrg();
    const payoutId = await seedPayout(org, 100_000);
    const earningId = await seedEarningOn(org.orgId, payoutId, "BATCHED");
    await createdBy(org, payoutId);
    const billing = await addMember(org.orgId, "BILLING_ADMIN");

    const self = await patch(org, payoutId, {
      status: "APPROVED",
      confirmSelfApproval: org.slug,
    });
    expect(self.status).toBe(403);
    expect(await payoutRow(payoutId)).toMatchObject({
      status: "PENDING",
      orgApprovedBy: null,
    });

    signIn(billing.userId);
    expect((await patch(org, payoutId, { status: "APPROVED" })).status).toBe(
      200,
    );
    expect(await payoutRow(payoutId)).toMatchObject({
      status: "APPROVED",
      orgApprovedBy: billing.userId,
    });
    expect((await earningRow(earningId)).status).toBe("BATCHED");

    // An approved payout cannot be cancelled by the organisation.
    expect((await patch(org, payoutId, { status: "CANCELLED" })).status).toBe(
      409,
    );
    expect((await payoutRow(payoutId)).status).toBe("APPROVED");
    expect((await earningRow(earningId)).status).toBe("BATCHED");
  });

  it("asks the only approver to type the slug, and records a self-approval", async () => {
    const org = await seedSponsorOrg();
    const payoutId = await seedPayout(org, 100_000);
    await createdBy(org, payoutId);

    const unconfirmed = await patch(org, payoutId, { status: "APPROVED" });
    expect(unconfirmed.status).toBe(409);
    expect((await payoutRow(payoutId)).status).toBe("PENDING");

    const confirmed = await patch(org, payoutId, {
      status: "APPROVED",
      confirmSelfApproval: org.slug,
    });
    expect(confirmed.status).toBe(200);
    expect((await payoutRow(payoutId)).status).toBe("APPROVED");
    const override = await prisma.orgAuditLog.findFirstOrThrow({
      where: {
        organizationId: org.orgId,
        action: AUDIT_ACTIONS.PAYOUT.PAYOUT_STATUS_OVERRIDDEN,
      },
    });
    expect(override.details).toMatchObject({ selfApproved: true });
  });

  it("holds a batch above ₹50,000 PENDING for Familiarise, once", async () => {
    const org = await seedSponsorOrg();
    const payoutId = await seedPayout(org, 5_000_001);

    const answers = await Promise.all([
      patch(org, payoutId, { status: "APPROVED" }),
      patch(org, payoutId, { status: "APPROVED" }),
    ]);

    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    const row = await payoutRow(payoutId);
    expect(row).toMatchObject({
      status: "PENDING",
      orgApprovedBy: org.owner.userId,
    });
    expect(row.platformApprovalRequiredAt).not.toBeNull();
    expect(await auditActions(org.orgId)).toEqual([
      AUDIT_ACTIONS.PAYOUT.PAYOUT_STATUS_OVERRIDDEN,
    ]);
  });
});
