/**
 * An unpaid invoice of an organisation that credit notes bring to ₹0.00 left to pay is settled in the transaction of
 * the last note, by every door that writes one, on real Postgres. The invoice is ₹11,800.00 unless a test says so.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import "./harness-overage-door";
import {
  addressedOrg,
  bill,
  fail,
  findingsOf,
  pay,
  refund,
} from "./harness-member-charge";
import {
  BIG,
  CREDIT,
  credit,
  issue,
  left,
  lose,
  ownerOf,
  payByCard,
  type Seat,
  standing,
  voidIt,
} from "./harness-invoice-credit";
import { GET as adminInvoices } from "../../../app/api/admin/invoices/route";
import { GET as invoiceList } from "../../../app/api/organizations/[orgId]/billing-account/invoices/route";
import { GET as invoiceDetail } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import {
  fetchInvoiceDetail,
  fetchInvoices,
} from "../../../app/dashboard/organization/[orgId]/billing/billing-api";
import { invoiceStatusBadge } from "../../../app/dashboard/organization/[orgId]/billing/billing-words";
import { orgInvoiceListPageSchema } from "../../../lib/backoffice/invoice-list-schemas";
import { readOrgSection } from "../../../lib/backoffice/org-sections";
import { getOrgReceivables } from "../../../lib/data/org-receivables";
import { getOrgAnalytics } from "../../../lib/data/org-analytics";
import { orgInvoiceBadge } from "../../../lib/labels/backoffice-labels";
import {
  applyOrgInvoiceCapture,
  recordBankTransferReceipt,
} from "../../../lib/payments/billing/org-invoice-settlement";
import { readDisputePause } from "../../../lib/payments/wallet-dispute";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { seedHost } from "../booking/harness";
import {
  BASE,
  seedJournalledSeat,
  seedOrgChargedSeat,
} from "../booking/harness-overage";
import { gatewayId } from "../booking/harness-webhook";

runAsRegisteredPlatform();

/** An invoice for ₹11,800.00 that nobody has paid. */
async function unpaid(): Promise<Seat & { invoiceId: string }> {
  const seat = await seedOrgChargedSeat("LICENSE", {
    beforeCharge: (s) => addressedOrg(s),
  });
  return { ...seat, invoiceId: (await bill(seat)).invoiceId! };
}

const transfer = ({ orgId }: Seat, invoiceId: string, amountPaise: number) =>
  prisma.$transaction((tx) =>
    recordBankTransferReceipt(tx, {
      organizationId: orgId,
      invoiceId,
      utr: `UTR${randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase()}`,
      amountPaise,
      receivedOn: new Date(),
      recordedById: randomUUID(),
      actorOrgMembershipId: null as never,
    }),
  );
const statusOf = async (invoiceId: string) =>
  (await standing(invoiceId)).status;
const chargesOf = async (invoiceId: string) =>
  (
    await prisma.overageEvent.findMany({
      where: { invoiceLineItem: { invoiceId } },
      select: { chargeStatus: true },
    })
  ).map((e) => e.chargeStatus);

describe("every door that writes the last note closes the invoice", () => {
  it("the booking's refund", async () => {
    const org = await unpaid();
    await refund(org, 100_000);
    expect(await statusOf(org.invoiceId)).toBe("ISSUED");
    await refund(org);
    expect(await standing(org.invoiceId)).toMatchObject({
      status: "PAID",
      total: CREDIT,
      toPay: 0,
    });
    expect(await left(org)).toBe(0);
    expect(await chargesOf(org.invoiceId)).toEqual(["REVERSED"]);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("an overdue one, whose reminders stop", async () => {
    const org = await unpaid();
    await prisma.organizationInvoice.update({
      where: { id: org.invoiceId },
      data: { status: "OVERDUE", markedOverdueAt: new Date() },
    });
    await refund(org);
    expect(await statusOf(org.invoiceId)).toBe("PAID");
  });

  it("a member who pays late what their organisation was billed for", async () => {
    const seat = await seedJournalledSeat("INVOICE_ACCRUAL");
    await addressedOrg(seat);
    const booking = (await bill(seat)).invoiceId!;
    await fail(seat);
    const own = await bill(seat);
    expect(own.totalPaise).toBe(BASE);
    await pay(seat);
    expect(await statusOf(own.invoiceId!)).toBe("PAID");
    // The booking's own invoice is still owed.
    expect(await statusOf(booking)).toBe("ISSUED");
    expect(await findingsOf(seat)).toEqual([]);
  });
});

describe("a part-paid invoice", () => {
  it("₹5,900.00 came, half is credited: settled, and the charge that stays is paid", async () => {
    const org = await unpaid();
    await transfer(org, org.invoiceId, CREDIT / 2);
    await refund(org, 150_000);
    expect(await standing(org.invoiceId)).toMatchObject({
      status: "PAID",
      toPay: 0,
    });
    expect(await chargesOf(org.invoiceId)).toEqual(["CHARGED"]);
    expect(await left(org)).toBe(0);
    expect(await findingsOf(org)).toEqual([]);
  });

  it("₹5,000.00 came, all of it is credited: settled, and the ₹5,000.00 is credit", async () => {
    const org = await unpaid();
    await transfer(org, org.invoiceId, 500_000);
    await refund(org);
    expect(await statusOf(org.invoiceId)).toBe("PAID");
    expect(await left(org)).toBe(500_000);
    expect(await standing(await issue(org, BIG))).toMatchObject({
      toPay: BIG.total - 500_000,
    });
  });

  it("a paisa left to pay keeps it open", async () => {
    const org = await unpaid();
    await transfer(org, org.invoiceId, CREDIT / 2 - 1);
    await refund(org, 150_000);
    expect(await standing(org.invoiceId)).toMatchObject({
      status: "ISSUED",
      toPay: 1,
    });
  });
});

it("the bank took the payment back, then all of it is credited: settled, and bookings go on", async () => {
  const org = await unpaid();
  await lose(await payByCard(org, org.invoiceId), CREDIT);
  expect(await statusOf(org.invoiceId)).toBe("ISSUED");
  expect(await readDisputePause(prisma, org.orgId)).not.toBeNull();
  await refund(org);
  expect(await standing(org.invoiceId)).toMatchObject({
    status: "PAID",
    toPay: 0,
  });
  expect(await readDisputePause(prisma, org.orgId)).toBeNull();
  expect(await left(org)).toBe(0);
  expect(await findingsOf(org)).toEqual([]);
});

it("a payment that lands on its open order afterwards is parked, not lost", async () => {
  const org = await unpaid();
  const gatewayOrderId = gatewayId("order");
  await prisma.organizationInvoice.update({
    where: { id: org.invoiceId },
    data: { providerPaymentOrderId: gatewayOrderId },
  });
  await refund(org);
  const invoice = await prisma.organizationInvoice.findUniqueOrThrow({
    where: { id: org.invoiceId },
  });
  // The recovery job still reads the order of a settled invoice.
  expect(invoice).toMatchObject({
    status: "PAID",
    providerPaymentOrderId: gatewayOrderId,
  });
  const gatewayPaymentId = gatewayId("pay");
  const outcome = await prisma.$transaction((tx) =>
    applyOrgInvoiceCapture(tx, {
      invoiceId: org.invoiceId,
      gatewayPaymentId,
      gatewayOrderId,
      capturedPaise: CREDIT,
      captureTime: { kind: "signed_event", at: new Date() },
      notesOrganizationId: org.orgId,
    }),
  );
  expect(outcome).toEqual({ kind: "UNAPPLIED", reason: "INVOICE_NOT_PAYABLE" });
  expect(
    await prisma.parkedCapture.count({ where: { gatewayPaymentId } }),
  ).toBe(1);
});

it("a transfer of the last rupees at the same moment: one of the two settles it, once", async () => {
  const org = await unpaid();
  const owner = await ownerOf(org);
  const [, moved] = await Promise.allSettled([
    refund(org),
    transfer(org, org.invoiceId, CREDIT),
  ]);
  expect(await statusOf(org.invoiceId)).toBe("PAID");
  // Money that came first is credit; money refused is still in the organisation's bank.
  expect(await left(org)).toBe(moved.status === "fulfilled" ? CREDIT : 0);
  expect(
    await prisma.emailOutbox.count({ where: { deliveryUserId: owner } }),
  ).toBe(1);
});

it("it can't be voided any more, and says why", async () => {
  const org = await unpaid();
  await refund(org);
  await expect(voidIt(org, org.invoiceId)).rejects.toMatchObject({
    code: "INVOICE_PAID_USE_REFUND",
    message:
      "This invoice is settled by credit note, so nothing is left to cancel.",
  });
});

it("releases the pay held until the organisation paid, as a payment does", async () => {
  const org = await unpaid();
  const { expertProfileId } = await seedHost();
  const pay = await prisma.expertEarnings.create({
    data: {
      expertProfileId,
      paymentId: org.parentId,
      grossAmountPaise: 1_000,
      platformFeePaise: 0,
      expertSharePaise: 1_000,
      status: "PENDING_TRUST",
    },
    select: { id: true },
  });
  await transfer(org, org.invoiceId, CREDIT / 2);
  await refund(org, 150_000);
  expect(
    await prisma.expertEarnings.findUniqueOrThrow({
      where: { id: pay.id },
      select: { status: true },
    }),
  ).toMatchObject({ status: "PENDING" });
});

describe("what everyone reads", () => {
  it("one bell and one email, which say that no money came", async () => {
    const org = await unpaid();
    const owner = await ownerOf(org);
    await refund(org);
    const bells = await prisma.notificationOutbox.findMany({
      where: { recipients: { has: owner }, workflowId: "org-invoice-paid" },
      select: { payload: true },
    });
    expect(bells).toMatchObject([
      { payload: { byCreditNote: true, received: "₹0.00" } },
    ]);
    expect(
      await prisma.emailOutbox.findMany({
        where: { deliveryUserId: owner },
        select: { subject: true },
      }),
    ).toMatchObject([
      { subject: expect.stringMatching(/ settled by credit note for /) },
    ]);
  });

  it("both sides' pages say 'Settled by credit note' with ₹0.00 received", async () => {
    const org = await unpaid();
    await refund(org);
    const { orgId, invoiceId } = org;
    const params = Promise.resolve({ orgId });
    const name = `credited-${orgId}`;
    await prisma.organization.update({ where: { id: orgId }, data: { name } });
    await prisma.billingAccount.updateMany({
      where: { ownerOrgId: orgId },
      data: { fundingSource: "INVOICE" },
    });
    const original = globalThis.fetch;
    // The pages' own fetchers, answered by the routes they call.
    globalThis.fetch = (async (url: string) =>
      url.includes(invoiceId)
        ? invoiceDetail(new NextRequest(new URL(url, "http://localhost")), {
            params: Promise.resolve({ orgId, invoiceId }),
          })
        : invoiceList(new NextRequest(new URL(url, "http://localhost")), {
            params,
          })) as typeof fetch;
    try {
      const detail = await fetchInvoiceDetail(orgId, invoiceId);
      expect(detail.receivedPaise).toBe(0);
      expect(invoiceStatusBadge(detail).label).toBe("Settled by credit note");
      const { data } = await fetchInvoices(orgId, {
        page: 1,
        state: "paid",
        year: null,
      });
      expect(data.map((i) => invoiceStatusBadge(i).label)).toEqual([
        "Settled by credit note",
      ]);
    } finally {
      globalThis.fetch = original;
    }
    const admin = orgInvoiceListPageSchema.parse(
      await (
        await adminInvoices(
          new NextRequest(
            `http://localhost/api/admin/invoices?scope=b2b&q=${name}`,
          ),
        )
      ).json(),
    );
    const { rows } = await readOrgSection(orgId, "invoices");
    expect(
      [...admin.invoices, ...rows].map((i) => orgInvoiceBadge(i).label),
    ).toEqual(["Settled by credit note", "Settled by credit note"]);
    const { postings } = await getOrgReceivables(orgId, "OWNER");
    expect(
      postings
        .filter((p) => p.invoiceId)
        .map((p) => p.invoiceSettledByCreditNote),
    ).toContain(true);
    expect((await getOrgAnalytics(orgId))?.invoices).toMatchObject({
      outstandingCount: 0,
      paidLast30dCount: 0,
      paidLast30dPaise: 0,
    });
  });
});

it("the money paid in the last 30 days is what came and stayed, not the invoice's total", async () => {
  const org = await unpaid();
  const { orgId, invoiceId } = org;
  await prisma.billingAccount.updateMany({
    where: { ownerOrgId: orgId },
    data: { fundingSource: "INVOICE" },
  });
  const paidLast30d = async () => {
    const invoices = (await getOrgAnalytics(orgId))?.invoices;
    return [invoices?.paidLast30dCount, invoices?.paidLast30dPaise];
  };
  // ₹2,000.00 of the ₹11,800.00 is credited, so ₹9,800.00 is paid.
  await credit(invoiceId, 200_000);
  await payByCard(org, invoiceId);
  expect(await paidLast30d()).toEqual([1, 980_000]);

  await prisma.organizationInvoiceReceipt.updateMany({
    where: { invoiceId },
    data: { returnedPaise: 300_000 },
  });
  expect(await paidLast30d()).toEqual([1, 680_000]);

  await prisma.organizationInvoiceReceipt.updateMany({
    where: { invoiceId },
    data: { returnedPaise: 980_000 },
  });
  expect(await paidLast30d()).toEqual([0, 0]);
});
