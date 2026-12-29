/**
 * What an operator and the organisation read about a bank dispute on the organisation's own money, through the
 * routes' real answers on Postgres and the schemas their pages parse them with.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET as readDispute } from "../../../app/api/admin/disputes/[disputeId]/route";
import { GET as listDisputes } from "../../../app/api/admin/disputes/route";
import { GET as readBilling } from "../../../app/api/organizations/[orgId]/billing/route";
import { GET as listOrgDisputes } from "../../../app/api/organizations/[orgId]/disputes/route";
import { billingSummarySchema } from "../../../app/dashboard/organization/[orgId]/billing/billing-api";
import { disputeListPageSchema } from "../../../lib/backoffice/money-list-schemas";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import prisma from "../../../lib/prisma";
import { signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);

const request = (query = "") => new NextRequest(`http://localhost/x${query}`);

/** An organisation whose ₹50,000 top-up was lost with ₹35,000 spent, beside one the bank is still deciding about. */
async function seedDisputedTopUps() {
  const orgId = randomUUID();
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: orgId,
      billingEmail: "finance@example.test",
      fundingSource: "WALLET",
      walletBalancePaise: 1_000_000,
    },
  });
  await prisma.organization.create({
    data: {
      id: orgId,
      name: "IIT Madras",
      slug: `org-${orgId}`,
      status: "ACTIVE",
      billingAccountId: account.id,
    },
  });
  const owner = await prisma.user.create({
    data: {
      name: "Owner",
      email: `owner-${orgId}@example.test`,
      emailVerified: true,
      onboardingCompleted: true,
    },
  });
  await prisma.orgMembership.create({
    data: {
      organizationId: orgId,
      userId: owner.id,
      role: "OWNER",
      status: "ACTIVE",
    },
  });
  const seed = async (over: object, fee?: number) => {
    const gatewayPaymentId = `pay_${randomUUID().slice(0, 14)}`;
    const { id: walletTopUpId } = await prisma.walletTopUp.create({
      data: {
        billingAccountId: account.id,
        amountPaise: 5_000_000,
        clientIdempotencyKey: randomUUID(),
        gatewayOrderId: `order_${randomUUID().slice(0, 14)}`,
        gatewayPaymentId,
        status: "CONFIRMED",
        confirmedAt: new Date(),
      },
    });
    const disputeId = `disp_dbtier_${randomUUID()}`;
    const { id } = await prisma.dispute.create({
      data: {
        disputeId,
        paymentGateway: "RAZORPAY",
        amountPaise: 5_000_000,
        reason: "fraudulent",
        status: "NEEDS_RESPONSE",
        walletTopUpId,
        organizationId: orgId,
        ...(fee
          ? { fees: { create: { phase: "ARBITRATION", amountPaise: fee } } }
          : {}),
        ...over,
      },
    });
    return { id, disputeId, gatewayPaymentId };
  };
  const lost = await seed(
    {
      status: "LOST",
      decidedAt: new Date(),
      deductedAmountPaise: 5_000_000,
    },
    354_000,
  );
  await postLedgerTxn(prisma, {
    idempotencyKey: `chargeback:${lost.disputeId}`,
    kind: "REFUND",
    postings: [
      {
        account: { kind: "ORG_RECEIVABLE", organizationId: orgId },
        direction: "DEBIT",
        amountPaise: 3_500_000,
      },
      {
        account: { kind: "GATEWAY_CLEARING" },
        direction: "CREDIT",
        amountPaise: 3_500_000,
      },
    ],
  });
  const open = await seed({});
  return { orgId, ownerId: owner.id, lost, open };
}

it("shows the operator what was disputed, whose it is, what they owe and the bank's fee", async () => {
  const { orgId, lost, open } = await seedDisputedTopUps();
  await signInAs("ADMIN");

  const res = await readDispute(request(), {
    params: Promise.resolve({ disputeId: lost.id }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({
    paymentId: null,
    payment: null,
    receipt: {
      kind: "WALLET_TOP_UP",
      organization: { id: orgId, name: "IIT Madras" },
      invoiceNumber: null,
      gatewayPaymentId: lost.gatewayPaymentId,
    },
    walletHeldPaise: 0,
    walletOwedPaise: 3_500_000,
    fees: [
      {
        phase: "ARBITRATION",
        amountPaise: 354_000,
        reversedAt: null,
        paidBy: null,
      },
    ],
  });

  const listed = await listDisputes(
    request(`?search=${open.gatewayPaymentId}&page=1&limit=20`),
  );
  expect(listed.status).toBe(200);
  const page = disputeListPageSchema.parse(await listed.json());
  expect(page.disputes).toMatchObject([
    { id: open.id, payment: null, receipt: { kind: "WALLET_TOP_UP" } },
  ]);
});

it("tells the organisation what is on hold and what it must pay before new bookings", async () => {
  const { orgId, ownerId } = await seedDisputedTopUps();
  signedIn.current = { id: ownerId, role: "USER" };
  const at = { params: Promise.resolve({ orgId }) };

  const billing = await readBilling(request(), at);
  expect(billing.status).toBe(200);
  expect(billingSummarySchema.parse(await billing.json())).toMatchObject({
    walletHeldPaise: 1_000_000,
    disputePause: {
      walletPaise: 3_500_000,
      invoiceNumbers: [],
      awaitingAmount: false,
    },
  });

  const disputes = await (await listOrgDisputes(request(), at)).json();
  expect(disputes.data).toMatchObject([
    { relationship: "WALLET_TOP_UP", walletHeldPaise: 1_000_000 },
    { relationship: "WALLET_TOP_UP", walletOwedPaise: 3_500_000 },
  ]);
});
