/**
 * A loss and an organisation-funded booking at the same moment, through the real checkout on two connections: a loss
 * that commits first always refuses the booking, however far the booking had got, and nothing is charged to anyone.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import "../booking/harness-cancel-route";

/** What commits on another connection once the booking's transaction has taken its snapshot. */
const mockPause = vi.hoisted(() => ({
  before: null as null | (() => Promise<void>),
}));
vi.mock("../../../lib/enterprise/funding-switch", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/enterprise/funding-switch")
  >("../../../lib/enterprise/funding-switch");
  return {
    ...actual,
    assertFundingSourceHeld: async (
      ...args: Parameters<typeof actual.assertFundingSourceHeld>
    ) => {
      const hook = mockPause.before;
      mockPause.before = null;
      if (hook) await hook();
      await actual.assertFundingSourceHeld(...args);
    },
  };
});
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).consentGrantedMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "../booking/harness-host";
import {
  seedInvoicedMember,
  seedWalletMember,
} from "../booking/harness-overage";
import {
  creditedTopUp,
  opened,
  type Org,
  RUPEE,
  spend,
  verdict,
} from "./harness-receipt-disputes";

runAsRegisteredPlatform();
beforeEach(() => {
  mockPause.before = null;
});

async function booker(seed: (userId: string) => Promise<Org>) {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Raced consultation");
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { pricePaise: BigInt(150_000) },
  });
  const buyer = await seedBuyer();
  const org = await seed(buyer.userId);
  await prisma.organizationTaxInfo.create({
    data: { organizationId: org.orgId, gstStateCode: "29" },
  });
  await prisma.orgDomainClaim.create({
    data: {
      organizationId: org.orgId,
      domain: `${randomUUID()}.example.invalid`,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });
  return {
    org,
    userId: buyer.userId,
    book: () =>
      handleCheckout(
        {
          ...consultationCheckout(
            plan.id,
            futureAt(5, 9),
            `raced-${randomUUID()}`,
          ),
          organizationId: org.orgId,
        },
        buyer.userId,
      ),
  };
}

const paidFor = (userId: string) =>
  prisma.payment.count({ where: { userId, paymentStatus: "SUCCEEDED" } });

it("on an invoice, the loss of a paid one refuses a booking already past every earlier check", async () => {
  const { org, userId, book } = await booker(seedInvoicedMember);
  const invoice = await prisma.organizationInvoice.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      invoiceNumber: `DB-${randomUUID().slice(0, 8)}`,
      status: "PAID",
      paidAt: new Date(),
      subtotalPaise: BigInt(2_000_000),
      totalPaise: BigInt(2_000_000),
      dueDate: new Date(Date.now() + 86_400_000),
    },
  });
  const gatewayPaymentId = `pay_${randomUUID().slice(0, 14)}`;
  await prisma.organizationInvoiceReceipt.create({
    data: {
      organizationId: org.orgId,
      invoiceId: invoice.id,
      amountPaise: 2_000_000,
      method: "GATEWAY",
      reference: gatewayPaymentId,
      receivedOn: new Date(),
    },
  });
  const { disputeId } = await opened(gatewayPaymentId, 20_000);
  mockPause.before = async () => {
    await verdict(disputeId, "lost", 20_000 * RUPEE);
  };

  await expect(book()).rejects.toMatchObject({ code: "ORG_NOT_OPERATIONAL" });
  expect(await paidFor(userId)).toBe(0);
});

it("on a wallet, a loss still waiting for its figure refuses it the same way", async () => {
  const { org, userId, book } = await booker((id) => seedWalletMember(id, 0));
  const spent = await creditedTopUp(org, 5_000);
  await spend(org, 5_000);
  await creditedTopUp(org, 50_000);
  const { disputeId } = await opened(spent.gatewayPaymentId, 5_000);
  mockPause.before = async () => {
    await verdict(disputeId, "lost", null);
  };

  await expect(book()).rejects.toMatchObject({ code: "ORG_NOT_OPERATIONAL" });
  expect(await paidFor(userId)).toBe(0);

  await verdict(disputeId, "lost", 5_000 * RUPEE);
  await book();
  expect(await paidFor(userId)).toBe(1);
});
