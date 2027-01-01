/**
 * @vitest-environment node
 */

/**
 * An organisation invoice is issued only to an organisation with a complete
 * registered address, and the issue copies both parties onto the invoice.
 * A draft may be created without the address.
 */

import { describe, expect, it, vi } from "vitest";
import {
  runAsRegisteredPlatform,
  REGISTERED_TEST_GSTIN,
} from "../fixtures/gst-registered";

vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(),
}));
vi.mock("../../lib/novu/org-workflows", () => ({
  notifyOrgInvoiceIssued: vi.fn(),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("../../lib/payments/billing/invoice-numbering", () => ({
  numberForNewInvoice: vi.fn(async function () {
    return { invoiceNumber: "WIPRO-2026-001", fiscalYear: 2026 };
  }),
  // The draft fixtures carry this year, so issuing one keeps its number.
  indianFiscalYear: () => 2026,
  generateOrgInvoiceNumber: vi.fn(async function () {
    return {
      invoiceNumber: "WIPRO-2026-001",
      fiscalYear: 2026,
    };
  }),
}));
vi.mock("../../lib/payments/billing/org-invoice-journal", () => ({
  postInvoiceIssuedJournal: vi.fn(),
}));
vi.mock("../../lib/payments/billing/purchase-order-draw", () => ({
  drawPurchaseOrder: vi.fn(),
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
  REGISTERED_ADDRESS_NOT_INDIAN_SHAPE,
  REGISTERED_ADDRESS_PATCH_FIELDS,
  registeredAddressFitsCountry,
  registeredAddressIsWhole,
} from "../../schemas/registered-address";
import { printedInvoiceParties } from "../../lib/payments/billing/invoice-parties";
import type { Tx } from "../../lib/prisma";

runAsRegisteredPlatform();

type Address = {
  registeredAddressLine1: string | null;
  registeredAddressLine2: string | null;
  registeredCity: string | null;
  registeredRegion: string | null;
  registeredPostalCode: string | null;
  registeredCountryCode: string | null;
};
const ADDRESS: Address = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredAddressLine2: null,
  registeredCity: "Bengaluru",
  registeredRegion: null,
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};
const NO_ADDRESS: Address = {
  registeredAddressLine1: null,
  registeredAddressLine2: null,
  registeredCity: null,
  registeredRegion: null,
  registeredPostalCode: null,
  registeredCountryCode: null,
};
const SF_ADDRESS: Address = {
  registeredAddressLine1: "500 Howard Street",
  registeredAddressLine2: null,
  registeredCity: "San Francisco",
  registeredRegion: "California",
  registeredPostalCode: "94105",
  registeredCountryCode: "US",
};

/** The organisation as createOrgInvoice's select returns it. */
const wipro = (address: Address) => ({
  id: "org-wipro",
  name: "Wipro",
  slug: "wipro",
  taxInfo: {
    legalName: "Wipro Limited",
    gstin: "29AABCW1234K1Z5" as string | null,
    gstStateCode: "29" as string | null,
    hsnDefault: "999293",
    ...address,
  },
  dataResidencyRegion: "IN",
  billingAccountId: "ba-1",
  invoiceNumberPrefix: "WIPRO",
  requiresPO: false,
});

/** A US organisation billed as an export: no GSTIN, no GST state. */
const acme = (address: Address = SF_ADDRESS) => {
  const org = wipro(address);
  return {
    ...org,
    name: "Acme",
    taxInfo: {
      ...org.taxInfo,
      legalName: "Acme Inc",
      gstin: null,
      gstStateCode: null,
    },
    dataResidencyRegion: "US",
  };
};

/** Runs `fn` with the platform LUT set as given, then restores the env. */
async function withLut(validTill: string, fn: () => Promise<void>) {
  const previous = { ...process.env };
  process.env.PLATFORM_LUT_NUMBER = "AD0604270099999";
  process.env.PLATFORM_LUT_VALID_TILL = validTill;
  try {
    await fn();
  } finally {
    process.env = previous;
  }
}

const ISSUE_DAY_PARTIES = {
  buyerGstin: "29AABCW1234K1Z5",
  buyerLegalName: "Wipro Limited",
  buyerAddressLine1: "Doddakannelli, Sarjapur Road",
  buyerAddressLine2: null,
  buyerCity: "Bengaluru",
  buyerRegion: null,
  buyerPostalCode: "560035",
  buyerCountryCode: "IN",
  buyerStateCode: "29",
  supplierName: COMPANY_INFO.name,
  supplierGstin: REGISTERED_TEST_GSTIN,
  supplierAddress: COMPANY_INFO.registeredAddress,
  supplierStateCode: "06",
};

function txFor(org: ReturnType<typeof wipro>) {
  return {
    organization: {
      findUnique: vi.fn(async () => org),
      findUniqueOrThrow: vi.fn(async () => org),
    },
    organizationInvoice: {
      create: vi.fn(async function ({
        data,
      }: {
        data: Record<string, unknown>;
      }) {
        return {
          id: "inv-1",
          ...data,
        };
      }),
      findFirst: vi.fn(),
      updateMany: vi.fn(async function (_args: {
        data: Record<string, unknown>;
      }) {
        return {
          count: 1,
        };
      }),
    },
    orgAuditLog: { create: vi.fn() },
    // The organisation has no credit of earlier invoices.
    creditNote: { findMany: vi.fn(async () => []) },
    // The lines that bill a booking, as the draft's own check reads them.
    invoiceLineItem: { findMany: vi.fn(async () => []) },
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
        actorOrgMembershipId: "m-1",
        input: input(true),
      }),
    ).rejects.toMatchObject({ code: "ORG_ADDRESS_REQUIRED" });
    expect(tx.organizationInvoice.create).not.toHaveBeenCalled();
  });

  it("drafts without an address", async () => {
    const tx = txFor(wipro(NO_ADDRESS));
    const { invoice } = await createOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      actorOrgMembershipId: "m-1",
      input: input(false),
    });
    expect(invoice.status).toBe("DRAFT");
  });

  it("issues with a complete address and copies both parties", async () => {
    const tx = txFor(wipro(ADDRESS));
    await createOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      actorOrgMembershipId: "m-1",
      input: input(true),
    });
    const { data } = tx.organizationInvoice.create.mock.calls[0][0];
    expect(data).toMatchObject({ status: "ISSUED", ...ISSUE_DAY_PARTIES });
  });

  it("issues a US organisation's invoice zero-rated under a LUT, with its US address", async () => {
    await withLut("2099-03-31", async () => {
      const tx = txFor(acme());
      await createOrgInvoice(tx as unknown as Tx, {
        orgId: "org-wipro",
        actorOrgMembershipId: "m-1",
        input: input(true),
      });
      const { data } = tx.organizationInvoice.create.mock.calls[0][0];
      expect(data).toMatchObject({
        status: "ISSUED",
        igstPaise: 0,
        totalPaise: 10_000_000,
        placeOfSupply: "96",
        lutNumber: "AD0604270099999",
        buyerAddressLine1: "500 Howard Street",
        buyerCity: "San Francisco",
        buyerRegion: "California",
        buyerPostalCode: "94105",
        buyerCountryCode: "US",
        buyerStateCode: null,
      });
    });
  });

  it("issues to a Hong Kong organisation with no postal code", async () => {
    const tx = txFor(
      acme({
        ...SF_ADDRESS,
        registeredRegion: null,
        registeredPostalCode: null,
        registeredCountryCode: "HK",
      }),
    );
    await createOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      actorOrgMembershipId: "m-1",
      input: input(true),
    });
    const { data } = tx.organizationInvoice.create.mock.calls[0][0];
    expect(data).toMatchObject({
      status: "ISSUED",
      buyerCountryCode: "HK",
      buyerPostalCode: null,
    });
    expect(printedInvoiceParties(data as never)?.buyer.address).toBe(
      "500 Howard Street, San Francisco, Hong Kong SAR China",
    );
  });

  it("refuses an export organisation whose registered address is in India", async () => {
    const indian = acme(ADDRESS);
    const tx = txFor({
      ...indian,
      taxInfo: { ...indian.taxInfo, gstStateCode: "29" },
    });
    await expect(
      createOrgInvoice(tx as unknown as Tx, {
        orgId: "org-wipro",
        actorOrgMembershipId: "m-1",
        input: input(true),
      }),
    ).rejects.toMatchObject({ code: "ORG_ADDRESS_COUNTRY_MISMATCH" });
    expect(tx.organizationInvoice.create).not.toHaveBeenCalled();
  });
});

describe("issueDraftOrgInvoice", () => {
  const draft = {
    id: "inv-1",
    status: "DRAFT",
    fiscalYear: 2026,
    invoiceNumber: "WIPRO-2026-001",
    totalPaise: 11_800_000,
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
    lineItems: [] as Array<{ payment: { taxAmountPaise: number } | null }>,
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
        actorOrgMembershipId: "m-1",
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
        actorOrgMembershipId: "m-1",
      }),
    ).rejects.toMatchObject({ code: "INVOICE_BUYER_STATE_CHANGED" });
    expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
  });

  /** A US draft, as issueDraftOrgInvoice's select returns it. */
  const exportDraft = (heads: {
    subtotalPaise: number;
    igstPaise: number;
    lutNumber?: string | null;
    lineItems?: Array<{ payment: { taxAmountPaise: number } | null }>;
  }) => ({
    ...draft,
    ...heads,
    totalPaise: heads.subtotalPaise + heads.igstPaise,
    placeOfSupply: "96",
    organization: { ...draft.organization, dataResidencyRegion: "US" },
  });
  const issue = (tx: ReturnType<typeof txFor>) =>
    issueDraftOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      invoiceId: "inv-1",
      purchaseOrderId: null,
      actorOrgMembershipId: "m-1",
    });

  it("refuses a zero-rated export draft once the LUT has lapsed", async () => {
    await withLut("2020-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(
        exportDraft({ subtotalPaise: 10_000_000, igstPaise: 0 }),
      );
      await expect(issue(tx)).rejects.toMatchObject({
        code: "INVOICE_LUT_NOT_VALID",
        httpStatus: 409,
      });
      expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
    });
  });

  it("quotes the LUT in force on the issue day on a zero-rated export draft", async () => {
    await withLut("2099-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(
        exportDraft({ subtotalPaise: 10_000_000, igstPaise: 0 }),
      );
      await issue(tx);
      const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({
        status: "ISSUED",
        placeOfSupply: "96",
        lutNumber: "AD0604270099999",
      });
    });
  });

  it("refuses an IGST export draft once a LUT is in force, with a LUT reason", async () => {
    await withLut("2099-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(
        exportDraft({ subtotalPaise: 10_000_000, igstPaise: 1_800_000 }),
      );
      await expect(issue(tx)).rejects.toMatchObject({
        code: "INVOICE_LUT_NOW_IN_FORCE",
        httpStatus: 409,
      });
    });
  });

  it("keeps the IGST its bookings accrued on a rollup draft once a LUT is in force", async () => {
    await withLut("2099-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(
        exportDraft({
          subtotalPaise: 10_000_000,
          igstPaise: 1_800_000,
          lineItems: [{ payment: { taxAmountPaise: 1_800_000 } }],
        }),
      );
      await issue(tx);
      const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({ status: "ISSUED", lutNumber: null });
    });
  });

  /** A rollup draft billing one zero-rated booking and one that paid IGST. */
  const mixedDraft = () =>
    exportDraft({
      subtotalPaise: 20_000_000,
      igstPaise: 1_800_000,
      lineItems: [
        { payment: { taxAmountPaise: 0 } },
        { payment: { taxAmountPaise: 1_800_000 } },
      ],
    });

  it("refuses a rollup draft with one zero-rated booking once the LUT has lapsed", async () => {
    await withLut("2020-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(mixedDraft());
      await expect(issue(tx)).rejects.toMatchObject({
        code: "INVOICE_LUT_NOT_VALID",
      });
      expect(tx.organizationInvoice.updateMany).not.toHaveBeenCalled();
    });
  });

  it("quotes the LUT in force on a rollup draft with one zero-rated booking", async () => {
    await withLut("2099-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(mixedDraft());
      await issue(tx);
      const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({
        status: "ISSUED",
        lutNumber: "AD0604270099999",
      });
    });
  });

  it("drops a lapsed LUT number from a ₹0 export draft", async () => {
    await withLut("2020-03-31", async () => {
      const tx = txFor(acme());
      tx.organizationInvoice.findFirst.mockResolvedValue(
        exportDraft({ subtotalPaise: 0, igstPaise: 0, lutNumber: "OLD/2526" }),
      );
      await issue(tx);
      const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
      expect(data).toMatchObject({ status: "ISSUED", lutNumber: null });
    });
  });

  it("takes the snapshot in the update that issues the draft", async () => {
    const tx = txFor(wipro(ADDRESS));
    tx.organizationInvoice.findFirst.mockResolvedValue(draft);
    await issueDraftOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      invoiceId: "inv-1",
      purchaseOrderId: null,
      actorOrgMembershipId: "m-1",
    });
    const { data } = tx.organizationInvoice.updateMany.mock.calls[0][0];
    expect(data).toMatchObject({ status: "ISSUED", ...ISSUE_DAY_PARTIES });
  });
});

describe("the organisation PATCH's registered address fields", () => {
  // The route spreads these fields into its body schema and adds these refines.
  const schema = z
    .object(REGISTERED_ADDRESS_PATCH_FIELDS)
    .refine(registeredAddressIsWhole, REGISTERED_ADDRESS_INCOMPLETE)
    .refine(registeredAddressFitsCountry, REGISTERED_ADDRESS_NOT_INDIAN_SHAPE);

  it.each([
    ["a whole Indian address", { ...ADDRESS }],
    ["a US address with a ZIP and a state", { ...SF_ADDRESS }],
    [
      "a UK address with no region",
      {
        ...SF_ADDRESS,
        registeredCity: "London",
        registeredRegion: null,
        registeredPostalCode: "SW1A 1AA",
        registeredCountryCode: "GB",
      },
    ],
    [
      "a Hong Kong address with no postal code",
      {
        registeredAddressLine1: "1 Queen's Road Central",
        registeredCity: "Hong Kong",
        registeredCountryCode: "HK",
      },
    ],
    ["a whole address cleared", { ...NO_ADDRESS }],
    ["no address field", {}],
  ])("accepts %s", (_label, body) => {
    expect(schema.safeParse(body).success).toBe(true);
  });

  it.each([
    ["line 1 without a city", { registeredAddressLine1: "Sarjapur Road" }],
    ["line 2 alone", { registeredAddressLine2: "Block C" }],
    [
      "an address with no country",
      { ...ADDRESS, registeredCountryCode: undefined },
    ],
    ["a lower-case country", { ...SF_ADDRESS, registeredCountryCode: "us" }],
    [
      "a country code ISO 3166-1 does not assign",
      { ...SF_ADDRESS, registeredCountryCode: "UK" },
    ],
    ["a blank line 1", { ...SF_ADDRESS, registeredAddressLine1: "  " }],
    [
      "an Indian PIN with a leading zero",
      { ...ADDRESS, registeredPostalCode: "012345" },
    ],
    ["no PIN in India", { ...ADDRESS, registeredPostalCode: undefined }],
    [
      "a postal code kept while the rest is cleared",
      { ...NO_ADDRESS, registeredPostalCode: "560035" },
    ],
    ["a ZIP in India", { ...ADDRESS, registeredPostalCode: "94105" }],
    ["a region in India", { ...ADDRESS, registeredRegion: "Karnataka" }],
    ["half cleared", { ...ADDRESS, registeredCity: null }],
  ])("refuses %s", (_label, body) => {
    expect(schema.safeParse(body).success).toBe(false);
  });
});
