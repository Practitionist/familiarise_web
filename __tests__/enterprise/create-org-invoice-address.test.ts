/**
 * @jest-environment node
 */

/**
 * An organisation invoice is issued only to an organisation with a complete
 * registered address, and the issue copies both parties onto the invoice.
 * A draft may be created without the address.
 */

import {
  runAsRegisteredPlatform,
  REGISTERED_TEST_GSTIN,
} from "../fixtures/gst-registered";

jest.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: jest.fn(),
}));
jest.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoiceIssued: jest.fn(),
}));
jest.mock("../../lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("../../lib/payments/billing/invoice-numbering", () => ({
  generateOrgInvoiceNumber: jest.fn(async () => ({
    invoiceNumber: "WIPRO-2026-001",
    fiscalYear: 2026,
  })),
}));
jest.mock("../../lib/payments/billing/org-invoice-journal", () => ({
  postInvoiceIssuedJournal: jest.fn(),
}));
jest.mock("../../lib/payments/billing/purchase-order-draw", () => ({
  drawPurchaseOrder: jest.fn(),
}));

import {
  createOrgInvoice,
  CreateOrgInvoiceSchema,
  issueDraftOrgInvoice,
} from "../../lib/payments/billing/create-org-invoice";
import { z } from "zod";
import { COMPANY_INFO } from "../../lib/company";
import {
  REGISTERED_ADDRESS_INCOMPLETE,
  REGISTERED_ADDRESS_PATCH_FIELDS,
  registeredAddressIsWhole,
} from "../../schemas/registered-address";
import type { Tx } from "../../lib/prisma";

runAsRegisteredPlatform();

const ADDRESS = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredAddressLine2: null,
  registeredCity: "Bengaluru",
  registeredPincode: "560035",
};
const NO_ADDRESS = {
  registeredAddressLine1: null,
  registeredAddressLine2: null,
  registeredCity: null,
  registeredPincode: null,
};

/** The organisation as createOrgInvoice's select returns it. */
const wipro = (address: typeof ADDRESS | typeof NO_ADDRESS) => ({
  id: "org-wipro",
  name: "Wipro",
  slug: "wipro",
  taxInfo: {
    legalName: "Wipro Limited",
    gstin: "29AABCW1234K1Z5",
    gstStateCode: "29",
    hsnDefault: "999293",
    ...address,
  },
  dataResidencyRegion: "IN",
  billingAccountId: "ba-1",
  invoiceNumberPrefix: "WIPRO",
  requiresPO: false,
});

const ISSUE_DAY_PARTIES = {
  buyerGstin: "29AABCW1234K1Z5",
  buyerLegalName: "Wipro Limited",
  buyerAddressLine1: "Doddakannelli, Sarjapur Road",
  buyerAddressLine2: null,
  buyerCity: "Bengaluru",
  buyerPincode: "560035",
  buyerStateCode: "29",
  supplierName: COMPANY_INFO.name,
  supplierGstin: REGISTERED_TEST_GSTIN,
  supplierAddress: COMPANY_INFO.registeredAddress,
  supplierStateCode: "06",
};

function txFor(org: ReturnType<typeof wipro>) {
  return {
    organization: {
      findUnique: jest.fn(async () => org),
      findUniqueOrThrow: jest.fn(async () => org),
    },
    organizationInvoice: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "inv-1",
        ...data,
      })),
      findFirst: jest.fn(),
      updateMany: jest.fn(async (_args: { data: Record<string, unknown> }) => ({
        count: 1,
      })),
    },
    orgAuditLog: { create: jest.fn() },
  };
}

const input = (issueImmediately: boolean) =>
  CreateOrgInvoiceSchema.parse({
    dueDate: "2027-03-04",
    issueImmediately,
    items: [
      { description: "Programme fee", quantity: 1, unitPrice: 10_000_000 },
    ],
  });

describe("createOrgInvoice", () => {
  it("refuses to issue for an organisation without a registered address", async () => {
    const tx = txFor(wipro(NO_ADDRESS));
    await expect(
      createOrgInvoice(tx as unknown as Tx, {
        orgId: "org-wipro",
        actorMembershipId: "m-1",
        input: input(true),
      }),
    ).rejects.toMatchObject({ code: "ORG_ADDRESS_REQUIRED" });
    expect(tx.organizationInvoice.create).not.toHaveBeenCalled();
  });

  it("drafts without an address", async () => {
    const tx = txFor(wipro(NO_ADDRESS));
    const { invoice } = await createOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      actorMembershipId: "m-1",
      input: input(false),
    });
    expect(invoice.status).toBe("DRAFT");
  });

  it("issues with a complete address and copies both parties", async () => {
    const tx = txFor(wipro(ADDRESS));
    await createOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      actorMembershipId: "m-1",
      input: input(true),
    });
    const { data } = tx.organizationInvoice.create.mock.calls[0][0];
    expect(data).toMatchObject({ status: "ISSUED", ...ISSUE_DAY_PARTIES });
  });
});

describe("issueDraftOrgInvoice", () => {
  const draft = {
    id: "inv-1",
    status: "DRAFT",
    invoiceNumber: "WIPRO-2026-001",
    totalPaise: 11_800_000,
    displayCurrency: "INR",
    purchaseOrderId: null,
    dueDate: new Date("2027-03-04T00:00:00Z"),
    createdAt: new Date("2027-02-02T05:00:00Z"),
    contractId: null,
    placeOfSupply: "29",
    // Karnataka buyer, Haryana supplier: inter-state, IGST.
    subtotalPaise: 10_000_000,
    igstPaise: 1_800_000,
    cgstPaise: 0,
    sgstPaise: 0,
    hsnCode: "999293",
    organization: {
      name: "Wipro",
      requiresPO: false,
      dataResidencyRegion: "IN",
    },
  };

  it("refuses to issue a draft while the address is missing", async () => {
    const tx = txFor(wipro(NO_ADDRESS));
    tx.organizationInvoice.findFirst.mockResolvedValue(draft);
    await expect(
      issueDraftOrgInvoice(tx as unknown as Tx, {
        orgId: "org-wipro",
        invoiceId: "inv-1",
        purchaseOrderId: null,
        actorMembershipId: "m-1",
      }),
    ).rejects.toMatchObject({ code: "ORG_ADDRESS_REQUIRED" });
    expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a draft whose buyer has moved state since it was raised", async () => {
    const tx = txFor(wipro(ADDRESS));
    tx.organizationInvoice.findFirst.mockResolvedValue({
      ...draft,
      placeOfSupply: "27",
    });
    await expect(
      issueDraftOrgInvoice(tx as unknown as Tx, {
        orgId: "org-wipro",
        invoiceId: "inv-1",
        purchaseOrderId: null,
        actorMembershipId: "m-1",
      }),
    ).rejects.toMatchObject({ code: "INVOICE_BUYER_STATE_CHANGED" });
    expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a zero-rated export draft once the LUT has lapsed", async () => {
    const previous = { ...process.env };
    process.env.PLATFORM_LUT_NUMBER = "AD0604270012345";
    process.env.PLATFORM_LUT_VALID_TILL = "2020-03-31";
    try {
      const tx = txFor(wipro(ADDRESS));
      tx.organizationInvoice.findFirst.mockResolvedValue({
        ...draft,
        totalPaise: 10_000_000,
        igstPaise: 0,
        organization: { ...draft.organization, dataResidencyRegion: "US" },
      });
      await expect(
        issueDraftOrgInvoice(tx as unknown as Tx, {
          orgId: "org-wipro",
          invoiceId: "inv-1",
          purchaseOrderId: null,
          actorMembershipId: "m-1",
        }),
      ).rejects.toMatchObject({
        code: "INVOICE_LUT_NOT_VALID",
        httpStatus: 409,
      });
      expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
    } finally {
      process.env = previous;
    }
  });

  it("quotes the LUT in force on the issue day on a zero-rated export draft", async () => {
    const previous = { ...process.env };
    process.env.PLATFORM_LUT_NUMBER = "AD0604270099999";
    process.env.PLATFORM_LUT_VALID_TILL = "2099-03-31";
    try {
      const tx = txFor(wipro(ADDRESS));
      tx.organizationInvoice.findFirst.mockResolvedValue({
        ...draft,
        totalPaise: 10_000_000,
        igstPaise: 0,
        organization: { ...draft.organization, dataResidencyRegion: "US" },
      });
      await issueDraftOrgInvoice(tx as unknown as Tx, {
        orgId: "org-wipro",
        invoiceId: "inv-1",
        purchaseOrderId: null,
        actorMembershipId: "m-1",
      });
      const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({
        status: "ISSUED",
        lutNumber: "AD0604270099999",
      });
    } finally {
      process.env = previous;
    }
  });

  it("takes the snapshot in the update that issues the draft", async () => {
    const tx = txFor(wipro(ADDRESS));
    tx.organizationInvoice.findFirst.mockResolvedValue(draft);
    await issueDraftOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      invoiceId: "inv-1",
      purchaseOrderId: null,
      actorMembershipId: "m-1",
    });
    const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
    expect(data).toMatchObject({ status: "ISSUED", ...ISSUE_DAY_PARTIES });
  });
});

describe("the organisation PATCH's registered address fields", () => {
  // The route spreads these fields into its body schema and adds this refine.
  const schema = z
    .object(REGISTERED_ADDRESS_PATCH_FIELDS)
    .refine(registeredAddressIsWhole, REGISTERED_ADDRESS_INCOMPLETE);

  it.each([
    ["a whole address", { ...ADDRESS }],
    ["a whole address cleared", { ...NO_ADDRESS }],
    ["no address field", {}],
  ])("accepts %s", (_label, body) => {
    expect(schema.safeParse(body).success).toBe(true);
  });

  it.each([
    ["line 1 without a city", { registeredAddressLine1: "Sarjapur Road" }],
    ["line 2 alone", { registeredAddressLine2: "Block C" }],
    ["a PIN with a leading zero", { ...ADDRESS, registeredPincode: "012345" }],
    ["half cleared", { ...ADDRESS, registeredCity: null }],
  ])("refuses %s", (_label, body) => {
    expect(schema.safeParse(body).success).toBe(false);
  });
});
