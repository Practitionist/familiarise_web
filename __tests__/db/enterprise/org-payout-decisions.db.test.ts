/**
 * Manual organisation payout decisions on real Postgres: a cancel returns the money once,
 * an approval needs a second person, and a large batch waits for Familiarise.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { EarningStatus, Prisma } from "@prisma/client";

import {
  GET,
  PATCH,
} from "../../../app/api/organizations/[orgId]/payouts/[payoutId]/route";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { lockOrgPayoutApprovals } from "../../../lib/payments/payouts/org-payout-approvals";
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

async function seedPayout(
  org: SponsorOrg,
  amountPaise: number,
  now: Partial<Prisma.OrganizationPayoutUncheckedCreateInput> = {},
) {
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
      ...now,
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

describe("what an organisation was paid over 30 days", () => {
  /** What the payout page says beforehand, then where the approval leaves the payout. */
  async function approve(org: SponsorOrg, payoutId: string) {
    const page = await GET(jsonRequest("GET"), {
      params: Promise.resolve({ orgId: org.orgId, payoutId }),
    });
    const { payout } = await page.json();
    const answer = await patch(org, payoutId, { status: "APPROVED" });
    expect(answer.status).toBe(200);
    const { status, platformApprovalRequiredAt } = await payoutRow(payoutId);
    const waits = status === "PENDING" && platformApprovalRequiredAt !== null;
    if (!waits) expect(status).toBe("APPROVED");
    expect(payout.needsFamiliarise !== null).toBe(waits);
    return { waits, told: payout.needsFamiliarise };
  }

  it("needs us on the second of ₹30,000 and ₹25,000, and on any after it", async () => {
    const org = await seedSponsorOrg();
    const [first, second, third] = [
      await seedPayout(org, 3_000_000),
      await seedPayout(org, 2_500_000),
      await seedPayout(org, 100),
    ];

    expect((await approve(org, first)).waits).toBe(false);
    expect(await approve(org, second)).toEqual({
      waits: true,
      told: { why: "amount", recentPaise: 3_000_000, currency: "INR" },
    });
    // The one waiting for us counts too, so nothing slips past it.
    expect(await approve(org, third)).toEqual({
      waits: true,
      told: { why: "amount", recentPaise: 5_500_000, currency: "INR" },
    });
    const audit = await prisma.orgAuditLog.findFirstOrThrow({
      where: {
        organizationId: org.orgId,
        details: { path: ["payoutId"], equals: second },
      },
    });
    expect(audit.details).toMatchObject({
      platformReview: { why: "amount", recentPaise: 3_000_000 },
    });
  });

  it("does not need us at exactly ₹50,000", async () => {
    const org = await seedSponsorOrg();
    await seedPayout(org, 3_000_000, {
      status: "COMPLETED",
      processedAt: daysFromNow(-29),
    });
    const [exact, over] = [
      await seedPayout(org, 2_000_000),
      await seedPayout(org, 1),
    ];
    expect((await approve(org, exact)).waits).toBe(false);
    expect((await approve(org, over)).waits).toBe(true);
  });

  it.each<[string, Partial<Prisma.OrganizationPayoutUncheckedCreateInput>]>([
    ["cancelled", { status: "CANCELLED" }],
    ["failed", { status: "FAILED", failedAt: daysFromNow(-1) }],
    ["reversed", { status: "REVERSED", processedAt: daysFromNow(-1) }],
    [
      "paid 31 days ago",
      { status: "COMPLETED", processedAt: daysFromNow(-31) },
    ],
    ["not approved by anyone", { status: "PENDING" }],
  ])("does not count one that is %s", async (_, now) => {
    const org = await seedSponsorOrg();
    await seedPayout(org, 4_000_000, now);
    const next = await seedPayout(org, 2_500_000);
    expect((await approve(org, next)).waits).toBe(false);
  });

  it.each<[string, Partial<Prisma.OrganizationPayoutUncheckedCreateInput>]>([
    ["approved but not sent", { status: "APPROVED" }],
    ["with the bank", { status: "PROCESSING" }],
    [
      "waiting for Familiarise",
      { status: "PENDING", platformApprovalRequiredAt: daysFromNow(-40) },
    ],
    [
      "paid this month but prepared long before",
      { status: "COMPLETED", processedAt: daysFromNow(-1) },
    ],
  ])("counts one %s, however old", async (_, now) => {
    const org = await seedSponsorOrg();
    await seedPayout(org, 4_000_000, { createdAt: daysFromNow(-40), ...now });
    const next = await seedPayout(org, 2_500_000);
    expect((await approve(org, next)).waits).toBe(true);
  });

  it("never counts another organisation's money", async () => {
    const other = await seedSponsorOrg();
    await seedPayout(other, 4_000_000, { status: "APPROVED" });
    const org = await seedSponsorOrg();
    const next = await seedPayout(org, 2_500_000);
    expect((await approve(org, next)).waits).toBe(false);
  });

  it("lets only one of two approvals at the same moment through", async () => {
    for (let round = 0; round < 5; round += 1) {
      const org = await seedSponsorOrg();
      const pair = [
        await seedPayout(org, 3_000_000),
        await seedPayout(org, 3_000_000),
      ];
      const answers = await Promise.all(
        pair.map((id) => patch(org, id, { status: "APPROVED" })),
      );
      expect(answers.map((r) => r.status)).toEqual([200, 200]);
      const rows = await Promise.all(pair.map(payoutRow));
      expect(rows.map((r) => r.status).sort()).toEqual(["APPROVED", "PENDING"]);
    }
  });

  it("waits for its turn even when the other approval has not committed", async () => {
    const org = await seedSponsorOrg();
    const [first, second] = [
      await seedPayout(org, 3_000_000),
      await seedPayout(org, 3_000_000),
    ];
    let answered = false;
    let late: ReturnType<typeof patch> | undefined;
    await prisma.$transaction(async (tx) => {
      await lockOrgPayoutApprovals(tx, org.orgId);
      late = patch(org, second, { status: "APPROVED" });
      void late.then(() => {
        answered = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(answered).toBe(false);
      await tx.organizationPayout.update({
        where: { id: first },
        data: { status: "APPROVED" },
      });
    });
    expect((await late)?.status).toBe(200);
    expect((await payoutRow(second)).platformApprovalRequiredAt).not.toBeNull();
  });
});
