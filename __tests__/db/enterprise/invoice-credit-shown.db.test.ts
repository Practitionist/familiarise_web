/**
 * What each page is sent once an invoice took earlier credit, on real Postgres, through the routes and readers the pages
 * use: ₹11,800.00 off a ₹50,000.00 invoice, and what is left of the credit where some is.
 */
import { NextRequest } from "next/server";
import { expect, it } from "vitest";

import "./harness-overage-door";
import { GET as adminInvoices } from "../../../app/api/admin/invoices/route";
import { GET as billing } from "../../../app/api/organizations/[orgId]/billing/route";
import { GET as invoiceList } from "../../../app/api/organizations/[orgId]/billing-account/invoices/route";
import { GET as invoiceDetail } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { billingSummarySchema } from "../../../app/dashboard/organization/[orgId]/billing/billing-api";
import { orgInvoiceListPageSchema } from "../../../lib/backoffice/invoice-list-schemas";
import { readOrgDetail } from "../../../lib/backoffice/org-detail";
import { readOrgSection } from "../../../lib/backoffice/org-sections";
import { getOrgAnalytics } from "../../../lib/data/org-analytics";
import { leavingBlockers } from "../../../lib/enterprise/funding-switch";
import { readInvoiceExposurePaise } from "../../../lib/payments/checkout/org-funding";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  BIG,
  CREDIT,
  issue,
  SMALL,
  standing,
  withCredit,
} from "./harness-invoice-credit";

runAsRegisteredPlatform();

const TO_PAY = BIG.total - CREDIT;
const ask = (path: string) => new NextRequest(`http://localhost${path}`);

it("every reader says ₹38,200.00 is left to pay, and names the invoice the credit came from", async () => {
  const org = await withCredit();
  // An invoice-funded organisation is the one whose credit limit and report read what it owes.
  await prisma.billingAccount.updateMany({
    where: { ownerOrgId: org.orgId },
    data: { fundingSource: "INVOICE" },
  });
  const next = await issue(org, BIG);
  const { invoiceNumber: sourceNumber } =
    await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: org.source },
      select: { invoiceNumber: true },
    });
  // The back office's list holds every organisation's invoices, so it is searched by this one's own name.
  const name = `credit-${org.orgId}`;
  await prisma.organization.update({
    where: { id: org.orgId },
    data: { name },
  });
  const taken = [
    {
      invoiceId: org.source,
      invoiceNumber: sourceNumber,
      amountPaise: CREDIT,
    },
  ];
  const params = Promise.resolve({ orgId: org.orgId });

  const detail = await invoiceDetail(ask("/i"), {
    params: Promise.resolve({ orgId: org.orgId, invoiceId: next }),
  });
  expect((await detail.json()).invoice).toMatchObject({
    totalPaise: BIG.total,
    outstandingPaise: TO_PAY,
    creditTaken: taken,
    creditGiven: [],
  });
  const list = await invoiceList(ask("/i?state=unpaid"), { params });
  expect((await list.json()).data).toMatchObject([
    { id: next, outstandingPaise: TO_PAY },
  ]);
  const page = billingSummarySchema.parse(
    await (await billing(ask("/b"), { params })).json(),
  );
  expect(page).toMatchObject({
    outstanding: { amount: TO_PAY, invoiceCount: 1 },
    nextToPay: { id: next, amountPaise: TO_PAY },
    unusedCreditPaise: 0,
    creditUsedPaise: TO_PAY,
  });
  const admin = orgInvoiceListPageSchema.parse(
    await (
      await adminInvoices(ask(`/api/admin/invoices?scope=b2b&q=${name}`))
    ).json(),
  );
  expect(admin.invoices.find((inv) => inv.id === next)).toMatchObject({
    outstandingPaise: TO_PAY,
    creditTaken: taken,
  });
  const { rows } = await readOrgSection(org.orgId, "invoices");
  expect(rows.find((row) => row.id === next)).toMatchObject({
    outstandingPaise: TO_PAY,
    creditTaken: taken,
  });
  expect((await getOrgAnalytics(org.orgId))?.invoices).toMatchObject({
    outstandingCount: 1,
    outstandingPaise: TO_PAY,
  });
  expect(await readInvoiceExposurePaise(prisma, org.orgId)).toBe(TO_PAY);
  const account = await prisma.billingAccount.findFirstOrThrow({
    where: { ownerOrgId: org.orgId },
  });
  expect(
    await leavingBlockers(prisma, { ...account, ownerOrgId: org.orgId }),
  ).toContainEqual(
    expect.objectContaining({ code: "INVOICE_UNPAID", amountPaise: TO_PAY }),
  );
});

it("both billing pages say how much credit waits for the next invoice", async () => {
  const org = await withCredit();
  const paid = await issue(org, SMALL);
  expect((await standing(paid)).status).toBe("PAID");
  const params = Promise.resolve({ orgId: org.orgId });
  const page = await (await billing(ask("/b"), { params })).json();
  expect(page).toMatchObject({
    currency: "INR",
    unusedCreditPaise: 680_000,
    outstanding: { amount: 0, invoiceCount: 0, currency: "INR" },
    nextToPay: null,
  });
  expect((await readOrgDetail(org.orgId))?.unusedCreditPaise).toBe(680_000);
});
