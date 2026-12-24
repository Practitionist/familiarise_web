/**
 * An over-cap booking a licensed organisation pays for, on real Postgres: the price
 * already holds GST, so the accrual books that part as GST payable and the
 * organisation's invoice shows it as tax, at the same total.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import "../booking/harness-cancel-route";

import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { settleFailedMemberOverageAsOrg } from "../../../lib/payments/billing/overage-settlement";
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
import { seedLicensedMember } from "../booking/harness-overage";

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
vi.mock("../../../lib/novu/org-workflows", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

runAsRegisteredPlatform();

/** The journal of one payment as `KIND direction paise` lines, sorted. */
async function journalOf(paymentId: string) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  return entries
    .map((e) => `${e.direction} ${e.account.kind} ${Number(e.amountPaise)}`)
    .sort();
}

/** A member of a licensed organisation books a ₹1,000.00 consultation, all of it over the cap. */
async function bookOverCap(behaviour: "CHARGE_ORG" | "CHARGE_MEMBER") {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Licensed consultation");
  const buyer = await seedBuyer();
  const { orgId, assignmentId } = await seedLicensedMember(buyer.userId, 0);
  await prisma.licensedSeatConfig.updateMany({
    where: { program: { assignments: { some: { id: assignmentId } } } },
    data: { overageBehavior: behaviour },
  });
  await prisma.organization.update({
    where: { id: orgId },
    data: { taxInfo: { create: { gstStateCode: "29" } } },
  });

  await handleCheckout(
    {
      ...consultationCheckout(plan.id, futureAt(6, 10), `lic-${randomUUID()}`),
      organizationId: orgId,
    },
    buyer.userId,
  );
  const child = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId, parentPaymentId: { not: null } },
  });
  return { orgId, assignmentId, child };
}

it("books the GST inside an over-cap base as GST payable and invoices it as tax", async () => {
  const { orgId, child } = await bookOverCap("CHARGE_ORG");

  // ₹1,000.00 plus 18% GST.
  expect({
    amountPaise: Number(child.amountPaise),
    originalAmountPaise: Number(child.originalAmountPaise),
    taxAmountPaise: Number(child.taxAmountPaise),
  }).toEqual({
    amountPaise: 118_000,
    originalAmountPaise: 100_000,
    taxAmountPaise: 18_000,
  });
  expect(await journalOf(child.id)).toEqual([
    "CREDIT GST_PAYABLE 18000",
    "CREDIT PLATFORM_FEE 100000",
    "DEBIT ORG_RECEIVABLE 118000",
  ]);

  const invoice = await rollupOrgInvoiceAccruals({ organizationId: orgId });
  expect(invoice.totalPaise).toBe(118_000);
  const billed = await prisma.organizationInvoice.findUniqueOrThrow({
    where: { id: invoice.invoiceId ?? "" },
  });
  expect(
    Number(billed.cgstPaise) +
      Number(billed.sgstPaise) +
      Number(billed.igstPaise),
  ).toBe(18_000);
  expect(Number(billed.subtotalPaise)).toBe(100_000);
});

it("does the same when the organisation takes over a member's failed charge", async () => {
  const { orgId, assignmentId } = await bookOverCap("CHARGE_MEMBER");
  const event = await prisma.overageEvent.findFirstOrThrow({
    where: { programAssignmentId: assignmentId },
  });
  await prisma.overageEvent.update({
    where: { id: event.id },
    data: { chargeStatus: "FAILED" },
  });

  const { childPaymentId } = await prisma.$transaction((tx) =>
    settleFailedMemberOverageAsOrg(tx, {
      organizationId: orgId,
      overageEventId: event.id,
    }),
  );

  expect(await journalOf(childPaymentId)).toEqual([
    "CREDIT GST_PAYABLE 18000",
    "CREDIT PLATFORM_FEE 100000",
    "DEBIT ORG_RECEIVABLE 118000",
  ]);
});
