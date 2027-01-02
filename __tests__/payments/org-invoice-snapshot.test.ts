/**
 * @vitest-environment node
 */

/**
 * The licence-subscription minter copies both parties onto the invoice it
 * issues, from one read of the organisation inside its transaction, and holds
 * the invoice as a DRAFT while the organisation has no registered address.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runAsRegisteredPlatform,
  REGISTERED_TEST_GSTIN,
} from "../fixtures/gst-registered";

vi.mock("@/lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    _name: string,
    _opts: unknown,
    fn: (ctx: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
}));
vi.mock("@/lib/payments/billing/invoice-numbering", () => ({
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
vi.mock("@/lib/payments/billing/org-invoice-journal", () => ({
  postInvoiceIssuedJournal: vi.fn(),
}));
vi.mock("@/lib/payments/billing/create-org-invoice", async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/payments/billing/create-org-invoice")
  >("@/lib/payments/billing/create-org-invoice")),
  notifyIssuedOrgInvoice: vi.fn(),
}));
vi.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(),
}));
const recordSystemEventSafe = vi.hoisted(() => vi.fn());
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEventSafe: (...a: unknown[]) => recordSystemEventSafe(...a),
}));
vi.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgLicenseRenewalUpcoming: vi.fn(),
}));
vi.mock("@/lib/email/senders/money", () => ({
  sendOrgOperationalEmail: vi.fn(),
}));

const invoiceCreate = vi.hoisted(() =>
  vi.fn(async function ({ data }: { data: object }) {
    return {
      id: "inv-1",
      ...data,
    };
  }),
);
let taxRow: Record<string, string | null>;
const invoiceUpdateMany = vi.hoisted(() =>
  vi.fn(async function (_args: { data: Record<string, unknown> }) {
    return { count: 1 };
  }),
);
const invoiceFindFirst = vi.hoisted(() => vi.fn());
const tx = vi.hoisted(() => ({
  billingSubscription: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  orgAuditLog: { create: vi.fn() },
  // The organisation as the parties snapshot selects it.
  organization: {
    findUniqueOrThrow: vi.fn(async function () {
      return {
        name: "Wipro",
        taxInfo: taxRow,
      };
    }),
  },
  organizationInvoice: {
    create: invoiceCreate,
    findFirst: invoiceFindFirst,
    findMany: vi.fn(async () => []),
    updateMany: invoiceUpdateMany,
  },
  invoiceLineItem: { findMany: vi.fn(async () => []) },
  creditNote: { findMany: vi.fn(async () => []) },
}));
const dueSub = {
  id: "sub-1",
  model: "FLAT_FEE",
  flatFeePaise: 10_000_000,
  ratePerSeatPaise: null,
  activeSeatCount: 0,
  billingAccountId: "ba-1",
  cycle: "MONTHLY",
  currentCycleStart: new Date("2027-01-01T00:00:00Z"),
  currentCycleEnd: new Date("2027-02-01T00:00:00Z"),
  contract: {
    id: "ct-1",
    paymentTermsDays: 30,
    organization: {
      id: "org-wipro",
      name: "Wipro",
      slug: "wipro",
      invoiceNumberPrefix: "WIPRO",
      requiresPO: false,
      dataResidencyRegion: "IN",
    },
  },
};
const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    billingSubscription: {
      fields: {},
      findMany: (...a: unknown[]) => findMany(...a),
    },
    $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
  },
}));

import { runGenerateSubscriptionInvoices } from "@/jobs/billing/generate-subscription-invoices";
import { issueDraftOrgInvoice } from "@/lib/payments/billing/create-org-invoice";
import { numberForNewInvoice } from "@/lib/payments/billing/invoice-numbering";
import type { Tx } from "@/lib/prisma";
import { COMPANY_INFO } from "@/lib/company";

runAsRegisteredPlatform();

const ADDRESS = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredAddressLine2: null,
  registeredCity: "Bengaluru",
  registeredRegion: null,
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};
const NO_ADDRESS = {
  registeredAddressLine1: null,
  registeredAddressLine2: null,
  registeredCity: null,
  registeredRegion: null,
  registeredPostalCode: null,
  registeredCountryCode: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  // The reminder read first, then the due subscriptions.
  findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([dueSub]);
});

it("issues with the eleven party columns as they stand inside the transaction", async () => {
  taxRow = {
    legalName: "Wipro Limited",
    gstin: "29AABCW1234K1Z5",
    gstStateCode: "KA",
    ...ADDRESS,
  };

  await runGenerateSubscriptionInvoices({});

  expect(invoiceCreate.mock.calls[0][0].data).toMatchObject({
    status: "ISSUED",
    // The tax heads come from the same read: Karnataka buyer, Haryana supplier.
    placeOfSupply: "29",
    igstPaise: 1_800_000,
    cgstPaise: 0,
    buyerGstin: "29AABCW1234K1Z5",
    buyerLegalName: "Wipro Limited",
    buyerAddressLine1: "Doddakannelli, Sarjapur Road",
    buyerAddressLine2: null,
    buyerCity: "Bengaluru",
    buyerPostalCode: "560035",
    buyerCountryCode: "IN",
    buyerStateCode: "29",
    supplierName: COMPANY_INFO.name,
    supplierGstin: REGISTERED_TEST_GSTIN,
    supplierAddress: COMPANY_INFO.registeredAddress,
    supplierStateCode: "06",
  });
});

it("holds a DRAFT and reports it once while the address is missing", async () => {
  taxRow = {
    legalName: null,
    gstin: null,
    gstStateCode: "29",
    ...NO_ADDRESS,
  };

  await runGenerateSubscriptionInvoices({});

  expect(invoiceCreate.mock.calls[0][0].data).toMatchObject({
    status: "DRAFT",
    fiscalYear: 2026,
    issuedAt: null,
    buyerLegalName: "Wipro",
  });
  expect(recordSystemEventSafe).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringMatching(/^SUBSCRIPTION_ADDRESS_MISSING: 1 /),
    }),
  );
});

describe("a licence draft raised before the buyer had any GST state", () => {
  const NO_STATE = {
    legalName: null,
    gstin: null,
    gstStateCode: null,
    ...NO_ADDRESS,
  };
  // The buyer later records a Haryana address: the supplier's own state.
  const HARYANA = {
    legalName: "Acme Haryana Pvt Ltd",
    gstin: null,
    gstStateCode: "06",
    registeredAddressLine1: "Plot 4, Sector 18",
    registeredAddressLine2: null,
    registeredCity: "Gurugram",
    registeredRegion: null,
    registeredPostalCode: "122015",
    registeredCountryCode: "IN",
  };

  async function draftFromJob() {
    taxRow = NO_STATE;
    await runGenerateSubscriptionInvoices({});
    return invoiceCreate.mock.calls[0][0].data as Record<string, unknown>;
  }

  it("records no place of supply instead of the supplier's state", async () => {
    const draft = await draftFromJob();
    expect(draft).toMatchObject({ status: "DRAFT", placeOfSupply: null });
  });

  it("issues a ₹1 lakh Haryana-to-Haryana supply as ₹9,000 CGST and ₹9,000 SGST", async () => {
    const draft = await draftFromJob();
    invoiceFindFirst.mockResolvedValue({
      ...draft,
      id: "inv-1",
      // The read's own shape: the lines that bill a booking, and a licence draft has none.
      lineItems: [],
      createdAt: new Date("2027-02-01T00:00:00Z"),
      organization: {
        name: "Acme",
        requiresPO: false,
        dataResidencyRegion: "IN",
      },
    });
    taxRow = HARYANA;

    await issueDraftOrgInvoice(tx as unknown as Tx, {
      orgId: "org-wipro",
      invoiceId: "inv-1",
      purchaseOrderId: null,
      actorOrgMembershipId: "m-1",
    });

    expect(invoiceUpdateMany.mock.calls[0][0].data).toMatchObject({
      status: "ISSUED",
      placeOfSupply: "06",
      igstPaise: 0,
      cgstPaise: 900_000,
      sgstPaise: 900_000,
      buyerStateCode: "06",
    });
  });
});

describe("an export buyer's licence renewal", () => {
  const OLD_ENV = process.env;
  afterEach(() => {
    process.env = OLD_ENV;
  });

  it("issues zero-rated under a valid LUT, as the manual issue and the rollup do", async () => {
    process.env = {
      ...OLD_ENV,
      PLATFORM_LUT_NUMBER: "AD0604270012345",
      PLATFORM_LUT_VALID_TILL: "2099-03-31",
    };
    // A US buyer with a US address: no PIN, no GST state.
    taxRow = {
      legalName: "Acme Inc",
      gstin: null,
      gstStateCode: null,
      registeredAddressLine1: "500 Howard Street",
      registeredAddressLine2: null,
      registeredCity: "San Francisco",
      registeredRegion: "California",
      registeredPostalCode: "94105",
      registeredCountryCode: "US",
    };
    findMany.mockReset();
    findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        ...dueSub,
        contract: {
          ...dueSub.contract,
          organization: {
            ...dueSub.contract.organization,
            dataResidencyRegion: "US",
          },
        },
      },
    ]);

    await runGenerateSubscriptionInvoices({});

    expect(invoiceCreate.mock.calls[0][0].data).toMatchObject({
      status: "ISSUED",
      subtotalPaise: 10_000_000,
      igstPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      totalPaise: 10_000_000,
      lutNumber: "AD0604270012345",
      placeOfSupply: "96",
      buyerCountryCode: "US",
      buyerPostalCode: "94105",
      buyerRegion: "California",
      buyerStateCode: null,
    });
  });

  it("judges the LUT when the invoice is issued, not when the run started", async () => {
    process.env = {
      ...OLD_ENV,
      PLATFORM_LUT_NUMBER: "AD0604260012345",
      PLATFORM_LUT_VALID_TILL: "2027-03-31",
    };
    vi.useFakeTimers({ toNotFake: ["nextTick", "setImmediate"] });
    try {
      // 23:59:59.500 IST on the LUT's last day; the buyer loads after midnight.
      vi.setSystemTime(new Date("2027-03-31T18:29:59.500Z"));
      const afterMidnight = new Date("2027-03-31T18:30:01.000Z");
      tx.organization.findUniqueOrThrow.mockImplementationOnce(async () => {
        vi.setSystemTime(afterMidnight);
        return {
          name: "Acme Inc",
          taxInfo: {
            legalName: "Acme Inc",
            gstin: null,
            gstStateCode: null,
            registeredAddressLine1: "500 Howard Street",
            registeredAddressLine2: null,
            registeredCity: "San Francisco",
            registeredRegion: "California",
            registeredPostalCode: "94105",
            registeredCountryCode: "US",
          },
        };
      });
      findMany.mockReset();
      findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          ...dueSub,
          contract: {
            ...dueSub.contract,
            organization: {
              ...dueSub.contract.organization,
              dataResidencyRegion: "US",
            },
          },
        },
      ]);

      await runGenerateSubscriptionInvoices({});

      expect(invoiceCreate.mock.calls[0][0].data).toMatchObject({
        status: "ISSUED",
        igstPaise: 1_800_000,
        lutNumber: null,
        issuedAt: afterMidnight,
        dueDate: new Date("2027-04-30T18:30:01.000Z"),
      });
      // The fiscal year in the invoice number is the one it is issued in.
      expect(
        vi.mocked(numberForNewInvoice, { deep: true }).mock.calls[0][2],
      ).toEqual({ issue: true, at: afterMidnight });
    } finally {
      vi.useRealTimers();
    }
  });
});
