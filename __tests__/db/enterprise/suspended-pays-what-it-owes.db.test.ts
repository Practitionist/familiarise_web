/**
 * A suspended sponsor or hybrid on real Postgres and the real access gates: its owner can pay what it owes, and add the
 * address and the purchase order an invoice needs. Nothing else opens, and paying lifts no suspension.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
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
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayOrder: async () => ({
    id: `order_${globalThis.crypto.randomUUID().slice(0, 14)}`,
  }),
}));

import { POST as pay } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pay/route";
import { PATCH as patchInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { PATCH as patchOrder } from "../../../app/api/organizations/[orgId]/billing-account/purchase-orders/[poId]/route";
import { POST as addOrder } from "../../../app/api/organizations/[orgId]/billing-account/purchase-orders/route";
import { PATCH as patchOrg } from "../../../app/api/organizations/[orgId]/route";
import {
  createOrgInvoice,
  issueDraftOrgInvoice,
} from "../../../lib/payments/billing/create-org-invoice";
import { applyOrgInvoiceCapture } from "../../../lib/payments/billing/org-invoice-settlement";
import { taxChanges } from "../../../app/dashboard/organization/[orgId]/settings/TaxPanel";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  addMember,
  jsonRequest,
  seedSponsorOrg,
  signIn,
  type SponsorOrg,
} from "./harness-sponsor";

runAsRegisteredPlatform();

const TOTAL = 118_000;
const ADDRESS = {
  registeredAddressLine1: "1 Test Road",
  registeredCity: "Mumbai",
  registeredPostalCode: "400001",
  registeredCountryCode: "IN",
};
let org: SponsorOrg;
let orderId: string;

beforeEach(async () => {
  org = await seedSponsorOrg();
  await prisma.organization.update({
    where: { id: org.orgId },
    data: { requiresPO: true, dataResidencyRegion: "IN" },
  });
  await prisma.organizationTaxInfo.create({
    data: { organizationId: org.orgId, gstStateCode: "27" },
  });
  orderId = (
    await prisma.purchaseOrder.create({
      data: {
        organizationId: org.orgId,
        poNumber: "PO-OLD",
        poDate: new Date("2026-04-01T00:00:00Z"),
        totalAmountPaise: TOTAL,
        remainingAmountPaise: TOTAL,
      },
    })
  ).id;
});
const suspend = () =>
  prisma.organization.update({
    where: { id: org.orgId },
    data: { status: "SUSPENDED" },
  });
const at = <P extends object>(extra: P) => ({
  params: Promise.resolve({ orgId: org.orgId, ...extra }),
});
const draft = async () =>
  (
    await prisma.$transaction((tx) =>
      createOrgInvoice(tx, {
        orgId: org.orgId,
        actorOrgMembershipId: org.owner.membershipId,
        input: {
          items: [
            { description: "Programme", quantity: 1, unitPrice: 100_000 },
          ],
          dueDate: new Date(Date.now() + 86_400_000),
          issueImmediately: false,
          purchaseOrderId: orderId,
        },
      }),
    )
  ).invoice.id;
const issue = (invoiceId: string, purchaseOrderId: string | null = null) =>
  prisma.$transaction((tx) =>
    issueDraftOrgInvoice(tx, {
      orgId: org.orgId,
      invoiceId,
      purchaseOrderId,
      actorOrgMembershipId: org.owner.membershipId,
    }),
  );
const save = (body: object) => patchOrg(jsonRequest("PATCH", body), at({}));
const newOrder = (poNumber = "PO-NEW") =>
  addOrder(
    jsonRequest("POST", {
      poNumber,
      poDate: "2027-01-02",
      totalAmountPaise: TOTAL,
    }),
    at({}),
  );
const statusOf = async () =>
  (await prisma.organization.findUniqueOrThrow({ where: { id: org.orgId } }))
    .status;

it("its owner pays an open invoice by card, and the organisation stays suspended", async () => {
  await prisma.organizationTaxInfo.update({
    where: { organizationId: org.orgId },
    data: ADDRESS,
  });
  const invoiceId = await draft();
  await issue(invoiceId);
  await suspend();
  const answer = await pay(jsonRequest("POST"), at({ invoiceId }));
  expect(answer.status).toBe(200);
  const { razorpayOrderId, amountPaise } = await answer.json();
  expect(amountPaise).toBe(TOTAL);
  const outcome = await prisma.$transaction((tx) =>
    applyOrgInvoiceCapture(tx, {
      invoiceId,
      gatewayPaymentId: `pay_${randomUUID().slice(0, 14)}`,
      gatewayOrderId: razorpayOrderId,
      capturedPaise: TOTAL,
      captureTime: { kind: "signed_event", at: new Date() },
      notesOrganizationId: org.orgId,
    }),
  );
  expect(outcome.kind).toBe("PAID");
  const [{ net }] = await prisma.$queryRaw<{ net: bigint }[]>`
    SELECT COALESCE(SUM(CASE WHEN le."direction" = 'DEBIT' THEN le."amountPaise" ELSE -le."amountPaise" END), 0)::bigint AS "net"
    FROM "LedgerEntry" le JOIN "LedgerAccount" la ON la."id" = le."accountId"
    WHERE la."kind" = 'ORG_RECEIVABLE' AND la."organizationId" = ${org.orgId}::uuid`;
  expect(Number(net)).toBe(0);
  expect(await statusOf()).toBe("SUSPENDED");
});

it("its owner adds the address and the purchase order an invoice needs, and it can then be sent", async () => {
  const invoiceId = await draft();
  await suspend();
  await expect(issue(invoiceId)).rejects.toMatchObject({
    code: expect.stringContaining("ADDRESS"),
  });
  expect((await save({ ...ADDRESS, gstStateCode: "27" })).status).toBe(200);
  const added = await newOrder();
  expect(added.status).toBe(201);
  const { purchaseOrder } = await added.json();
  expect((await issue(invoiceId, purchaseOrder.id)).invoiceNumber).toMatch(
    /-0001$/,
  );
  expect(await statusOf()).toBe("SUSPENDED");
});

it("its owner corrects the GST state alone, as the page sends it", async () => {
  expect((await save({ ...ADDRESS, gstStateCode: "27" })).status).toBe(200);
  await suspend();
  const saved = {
    line1: ADDRESS.registeredAddressLine1,
    line2: "",
    city: ADDRESS.registeredCity,
    region: "",
    postalCode: ADDRESS.registeredPostalCode,
    countryCode: "IN",
    gstStateCode: "27",
    gstRegStatus: "UNREGISTERED" as const,
    gstin: "",
    pan: "",
    msmeStatus: "NONE" as const,
    msmeAgreement: false,
  };
  const sent = taxChanges({ ...saved, gstStateCode: "29" }, saved, true);
  if ("problem" in sent) throw new Error(sent.problem);
  expect((await save(sent.fields)).status).toBe(200);
  expect(
    await prisma.organizationTaxInfo.findUniqueOrThrow({
      where: { organizationId: org.orgId },
      select: { gstStateCode: true, registeredCity: true },
    }),
  ).toEqual({ gstStateCode: "29", registeredCity: ADDRESS.registeredCity });
});

it("nothing else opens", async () => {
  const invoiceId = await draft();
  await suspend();
  for (const body of [
    { ...ADDRESS, name: "Another name" },
    { ...ADDRESS, gstin: "27AAPFU0939F1ZV" },
    { gstStateCode: "29" },
    { isPublic: true },
    { requiresPO: false },
  ]) {
    expect((await save(body)).status, JSON.stringify(body)).toBe(409);
  }
  const lowered = await patchOrder(
    jsonRequest("PATCH", { totalAmountPaise: 1 }),
    at({ poId: orderId }),
  );
  expect(lowered.status).toBe(409);
  const cancelled = await patchInvoice(
    jsonRequest("PATCH", { status: "CANCELLED" }),
    at({ invoiceId }),
  );
  expect(cancelled.status).toBe(409);

  await prisma.organization.update({
    where: { id: org.orgId },
    data: { requiresPO: false },
  });
  expect((await newOrder()).status).toBe(409);
});

it("a role without the owner's rights still can't change the address, nor a member pay", async () => {
  const invoiceId = await draft();
  await suspend();
  signIn((await addMember(org.orgId, "BILLING_ADMIN")).userId);
  expect((await save(ADDRESS)).status).toBe(403);
  signIn((await addMember(org.orgId, "MEMBER")).userId);
  expect((await pay(jsonRequest("POST"), at({ invoiceId }))).status).toBe(403);
});
