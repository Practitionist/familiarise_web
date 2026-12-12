/**
 * @jest-environment node
 */

/**
 * Every `invoice.issued` producer sends one payload: the total with
 * `currency: "INR"`, and no `displayCurrency`.
 */
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";

const mockDispatch = jest.fn(async () => ({ enqueuedCount: 1 }));
jest.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: (...a: unknown[]) => mockDispatch(...(a as [])),
}));
jest.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgInvoiceIssued: jest.fn(async () => []),
  notifyOrgLicenseRenewalUpcoming: jest.fn(async () => []),
}));
jest.mock("@/lib/email/senders/money", () => ({
  sendOrgOperationalEmail: jest.fn(async () => undefined),
}));
jest.mock("@/lib/observability/report", () => ({
  reportSentryError: jest.fn(),
}));
jest.mock("@/lib/payments/billing/consumer-invoice", () => ({
  supplierStateCode: () => "29",
  SupplierStateMismatchError: class extends Error {},
}));
jest.mock("@/lib/payments/billing/invoice-numbering", () => ({
  generateOrgInvoiceNumber: jest.fn(async () => ({
    invoiceNumber: "INV-2026-0007",
    fiscalYear: "2026-27",
  })),
}));
jest.mock("@/lib/payments/billing/org-invoice-journal", () => ({
  postInvoiceIssuedJournal: jest.fn(),
}));
jest.mock("@/lib/payments/billing/purchase-order-draw", () => ({
  drawPurchaseOrder: jest.fn(),
  drawCoveringPurchaseOrder: jest.fn(async () => null),
}));
jest.mock("@/lib/enterprise/transitions", () => ({
  transitionOrgInvoice: jest.fn(async () => undefined),
}));
jest.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEventSafe: jest.fn(async () => undefined),
}));
jest.mock("@/lib/pdf/supplier", () => ({
  ...jest.requireActual("@/lib/pdf/supplier"),
  platformSupplierForJob: () => ({ gstin: "29ABCDE1234F1Z5" }),
}));
jest.mock("@/lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    _name: string,
    _opts: unknown,
    fn: (ctx: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
}));
/** A buyer an invoice can be issued to: a complete address and a GST state. */
const mockTaxInfo = {
  legalName: "Acme Private Limited",
  gstin: null,
  gstStateCode: "29",
  hsnDefault: null,
  registeredAddressLine1: "Sarjapur Road",
  registeredAddressLine2: null,
  registeredCity: "Bengaluru",
  registeredRegion: null,
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};
const mockPartiesRead = {
  findUniqueOrThrow: jest.fn(async () => ({
    name: "Acme",
    taxInfo: mockTaxInfo,
    dataResidencyRegion: "IN",
  })),
};

const mockSubscriptions = jest.fn();
const mockTx = {
  organization: mockPartiesRead,
  billingSubscription: { updateMany: jest.fn(async () => ({ count: 1 })) },
  organizationInvoice: { create: jest.fn(async () => ({ id: "inv_sub" })) },
};
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    billingSubscription: {
      findMany: (...a: unknown[]) => mockSubscriptions(...a),
    },
    $transaction: (fn: (tx: unknown) => unknown) => fn(mockTx),
  },
}));

import {
  createOrgInvoice,
  CreateOrgInvoiceSchema,
  issueDraftOrgInvoice,
} from "@/lib/payments/billing/create-org-invoice";
import { runGenerateSubscriptionInvoices } from "@/jobs/billing/generate-subscription-invoices";
import type { Tx } from "@/lib/prisma";

runAsRegisteredPlatform();

/** The payload of the one `invoice.issued` the producer staged. */
function issuedPayload() {
  const calls = mockDispatch.mock.calls as unknown as Array<
    [{ eventType: string; payload: Record<string, unknown> }]
  >;
  const issued = calls.filter(([p]) => p.eventType === "invoice.issued");
  expect(issued).toHaveLength(1);
  return issued[0][0].payload;
}

beforeEach(() => {
  mockDispatch.mockClear();
});

it("a manual invoice issued on creation names INR beside its total", async () => {
  const tx = {
    organization: {
      findUnique: jest.fn(async () => ({
        id: "org_1",
        name: "Acme",
        slug: "acme",
        taxInfo: mockTaxInfo,
        dataResidencyRegion: "IN",
        billingAccountId: "ba_1",
        invoiceNumberPrefix: null,
        requiresPO: false,
      })),
    },
    organizationInvoice: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "inv_manual",
        ...data,
      })),
    },
    orgAuditLog: { create: jest.fn(async () => ({})) },
  } as unknown as Tx;

  await createOrgInvoice(tx, {
    orgId: "org_1",
    actorOrgMembershipId: "m_1",
    input: CreateOrgInvoiceSchema.parse({
      dueDate: "2026-12-31",
      items: [{ description: "Seats", quantity: 1, unitPrice: 100_000 }],
      issueImmediately: true,
    }),
  });

  const payload = issuedPayload();
  expect(payload).toMatchObject({
    invoiceId: "inv_manual",
    totalPaise: 118_000,
    currency: "INR",
  });
  expect(payload).not.toHaveProperty("displayCurrency");
});

it("a draft issued by the platform names INR beside its total", async () => {
  const tx = {
    organization: mockPartiesRead,
    invoiceLineItem: { findMany: jest.fn(async () => []) },
    organizationInvoice: {
      findFirst: jest.fn(async () => ({
        id: "inv_draft",
        status: "DRAFT",
        invoiceNumber: "INV-2026-0003",
        subtotalPaise: 50_000,
        igstPaise: 9_000,
        cgstPaise: 0,
        sgstPaise: 0,
        totalPaise: 59_000,
        placeOfSupply: "29",
        hsnCode: "999293",
        lineItems: [],
        purchaseOrderId: null,
        dueDate: new Date("2026-12-31T00:00:00Z"),
        createdAt: new Date("2026-12-01T00:00:00Z"),
        contractId: null,
        organization: {
          name: "Acme",
          requiresPO: false,
          dataResidencyRegion: "IN",
        },
      })),
    },
  } as unknown as Tx;

  await issueDraftOrgInvoice(tx, {
    orgId: "org_1",
    invoiceId: "inv_draft",
    purchaseOrderId: null,
    actorOrgMembershipId: "m_1",
  });

  const payload = issuedPayload();
  expect(payload).toMatchObject({
    invoiceId: "inv_draft",
    totalPaise: 59_000,
    currency: "INR",
  });
  expect(payload).not.toHaveProperty("displayCurrency");
});

it("a licence invoice the subscription job issues names INR beside its total", async () => {
  const now = new Date();
  mockSubscriptions.mockResolvedValueOnce([]).mockResolvedValueOnce([
    {
      id: "sub_1",
      model: "FLAT_FEE",
      flatFeePaise: 100_000,
      ratePerSeatPaise: null,
      activeSeatCount: 0,
      cycle: "MONTHLY",
      billingAccountId: "ba_1",
      currentCycleStart: new Date(now.getTime() - 30 * 86_400_000),
      currentCycleEnd: now,
      nextInvoiceAt: now,
      contract: {
        id: "ct_1",
        paymentTermsDays: 30,
        organization: {
          id: "org_1",
          name: "Acme",
          slug: "acme",
          invoiceNumberPrefix: null,
          requiresPO: false,
          taxInfo: mockTaxInfo,
          dataResidencyRegion: "IN",
        },
      },
    },
  ]);

  const run = await runGenerateSubscriptionInvoices({});

  expect(run).toMatchObject({ generated: 1, failed: 0 });
  const payload = issuedPayload();
  expect(payload).toMatchObject({
    invoiceId: "inv_sub",
    contractId: "ct_1",
    totalPaise: 118_000,
    currency: "INR",
  });
  expect(payload).not.toHaveProperty("displayCurrency");
});
