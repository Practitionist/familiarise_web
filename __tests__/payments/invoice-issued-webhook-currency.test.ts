/**
 * @vitest-environment node
 */

/**
 * Every `invoice.issued` producer sends one payload: the total with
 * `currency: "INR"`, and no `displayCurrency`.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";

const mockDispatch = vi.hoisted(() =>
  vi.fn(async function () {
    return { enqueuedCount: 1 };
  }),
);
vi.mock("@/lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: (...a: unknown[]) => mockDispatch(...(a as [])),
}));
vi.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgInvoiceIssued: vi.fn(async () => []),
  notifyOrgLicenseRenewalUpcoming: vi.fn(async () => []),
}));
vi.mock("@/lib/email/senders/money", () => ({
  sendOrgOperationalEmail: vi.fn(async () => undefined),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
vi.mock("@/lib/payments/billing/consumer-invoice", () => ({
  supplierStateCode: () => "29",
  SupplierStateMismatchError: class extends Error {},
}));
vi.mock("@/lib/payments/billing/invoice-numbering", () => ({
  numberForNewInvoice: vi.fn(async function () {
    return { invoiceNumber: "INV-2026-0007", fiscalYear: "2026-27" };
  }),
  // The draft fixtures carry this year, so issuing one keeps its number.
  indianFiscalYear: () => 2026,
  generateOrgInvoiceNumber: vi.fn(async function () {
    return {
      invoiceNumber: "INV-2026-0007",
      fiscalYear: "2026-27",
    };
  }),
}));
vi.mock("@/lib/payments/billing/org-invoice-journal", () => ({
  postInvoiceIssuedJournal: vi.fn(),
}));
vi.mock("@/lib/payments/billing/purchase-order-draw", () => ({
  drawPurchaseOrder: vi.fn(),
  drawCoveringPurchaseOrder: vi.fn(async () => null),
}));
vi.mock("@/lib/enterprise/transitions", () => ({
  transitionOrgInvoice: vi.fn(async () => undefined),
}));
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEventSafe: vi.fn(async () => undefined),
}));
vi.mock("@/lib/pdf/supplier", async () => ({
  ...(await vi.importActual<typeof import("@/lib/pdf/supplier")>(
    "@/lib/pdf/supplier",
  )),
  platformSupplierForJob: () => ({ gstin: "29ABCDE1234F1Z5" }),
}));
vi.mock("@/lib/cron/with-cron-lock", () => ({
  LONG_JOB_TTL_MS: 1,
  withCronLock: (
    _name: string,
    _opts: unknown,
    fn: (ctx: { signal: AbortSignal }) => unknown,
  ) => fn({ signal: new AbortController().signal }),
}));
/** A buyer an invoice can be issued to: a complete address and a GST state. */
const mockTaxInfo = vi.hoisted(() => ({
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
}));
const mockPartiesRead = vi.hoisted(() => ({
  findUniqueOrThrow: vi.fn(async function () {
    return {
      name: "Acme",
      taxInfo: mockTaxInfo,
      dataResidencyRegion: "IN",
    };
  }),
}));

const mockSubscriptions = vi.hoisted(() => vi.fn());
const mockTx = vi.hoisted(() => ({
  organization: mockPartiesRead,
  // The organisation has no credit of earlier invoices.
  creditNote: { findMany: vi.fn(async () => []) },
  billingSubscription: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  organizationInvoice: {
    create: vi.fn(async function () {
      return { id: "inv_sub" };
    }),
    findMany: vi.fn(async () => []),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    billingSubscription: {
      fields: {},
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
      findUnique: vi.fn(async function () {
        return {
          id: "org_1",
          name: "Acme",
          slug: "acme",
          taxInfo: mockTaxInfo,
          dataResidencyRegion: "IN",
          billingAccountId: "ba_1",
          invoiceNumberPrefix: null,
          requiresPO: false,
        };
      }),
    },
    organizationInvoice: {
      create: vi.fn(async function ({
        data,
      }: {
        data: Record<string, unknown>;
      }) {
        return {
          id: "inv_manual",
          ...data,
        };
      }),
    },
    orgAuditLog: {
      create: vi.fn(async function () {
        return {};
      }),
    },
    creditNote: { findMany: vi.fn(async () => []) },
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
    invoiceLineItem: { findMany: vi.fn(async () => []) },
    creditNote: { findMany: vi.fn(async () => []) },
    organizationInvoice: {
      findFirst: vi.fn(async function () {
        return {
          id: "inv_draft",
          status: "DRAFT",
          fiscalYear: 2026,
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
        };
      }),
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
