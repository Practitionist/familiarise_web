/**
 * @vitest-environment node
 *
 * The GST outward register heals at most `limit` payments, one transaction
 * each, uploads the CSV to a path fixed by the period, and stamps
 * `gstr1ExportedAt` only after that upload succeeds.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const order: string[] = vi.hoisted(() => []);
const mockUpload = vi.hoisted(() =>
  vi.fn(async (_a: { storagePath: string; body?: Buffer }) => {
    order.push("upload");
  }),
);
vi.mock("../../lib/storage/private-finance-object", () => ({
  uploadPrivateFinanceObject: (a: { storagePath: string; body?: Buffer }) =>
    mockUpload(a),
}));
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  withCronLock: (
    await vi.importActual<typeof import("../fixtures/lock-mocks")>(
      "../fixtures/lock-mocks",
    )
  ).runWithLease,
}));
// The export refuses to write without the platform's own supplier identity;
// here it is configured, so the run proceeds.
vi.mock("../../lib/pdf/supplier", async () => ({
  ...(await vi.importActual<typeof import("../../lib/pdf/supplier")>(
    "../../lib/pdf/supplier",
  )),
  platformSupplierForJob: () => ({
    name: "Practitionist (OPC) Private Limited",
    gstin: "06AAFCF1234Q1ZN",
    address:
      "T 3 Fl 701, M3M Merlin, Main Gujjar Rd Sec 67, Gurgaon, Gurgaon - 122018, Haryana, India",
    email: "billing@familiarise.test",
  }),
}));
const mockMint = vi.hoisted(() =>
  vi.fn(async function () {
    return { consumerInvoiceId: "ci" };
  }),
);
vi.mock("../../lib/payments/billing/consumer-invoice", () => ({
  CONSUMER_INVOICEABLE_PAYMENT_WHERE: { billableToOrgInvoiceId: null },
  mintConsumerInvoice: () => mockMint(),
}));

const stamp = vi.hoisted(
  () => () =>
    vi.fn(async () => {
      order.push("stamp");
      return { count: 0 };
    }),
);
const db = vi.hoisted(() => ({
  payment: {
    findMany: vi.fn(async () =>
      ["p1", "p2", "p3"].map((id) => ({
        id,
        paymentIntent: `order_${id}`,
        gatewayPaymentId: null,
        capturedAt: null,
        createdAt: new Date("2026-10-10T06:00:00Z"),
      })),
    ),
  },
  consumerInvoice: { findMany: vi.fn(async () => []), updateMany: stamp() },
  organizationInvoice: {
    findMany: vi.fn(async () => []),
    updateMany: stamp(),
  },
  consumerCreditNote: {
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    updateMany: stamp(),
  },
  creditNote: {
    findMany: vi.fn(async () => []),
    count: vi.fn(async () => 0),
    updateMany: stamp(),
  },
  $transaction: vi.fn(async (arg: unknown): Promise<unknown> =>
    typeof arg === "function" ? arg(db) : Promise.all(arg as unknown[]),
  ),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { runGstOutwardRegisterExport } from "@/jobs/compliance/gst-outward-register-export";
import { runOnRealMoney } from "../fixtures/gst-registered";

runOnRealMoney();

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(new Date("2027-11-02T04:45:00Z"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.clearAllMocks();
  order.length = 0;
});
afterEach(() => vi.useRealTimers());

it("bounds the healer, uploads the period CSV, then stamps", async () => {
  const result = await runGstOutwardRegisterExport({ limit: 2 });

  expect(db.payment.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ billableToOrgInvoiceId: null }),
    }),
  );
  expect(mockMint).toHaveBeenCalledTimes(2);
  expect(result.mintedByHealer).toBe(2);
  expect(result.withoutInvoice).toBe(3);
  expect(mockUpload.mock.calls[0][0].storagePath).toBe(
    "compliance/gst/2027-10-01_2027-10-31.csv",
  );
  expect(result.storagePath).toBe("compliance/gst/2027-10-01_2027-10-31.csv");
  expect(order).toEqual(["upload", "stamp", "stamp", "stamp", "stamp"]);
});

it("stamps nothing when the upload fails", async () => {
  mockUpload.mockRejectedValueOnce(new Error("bucket down"));

  await expect(runGstOutwardRegisterExport({ limit: 2 })).rejects.toThrow(
    "bucket down",
  );
  expect(order).toEqual([]);
  expect(db.consumerInvoice.updateMany).not.toHaveBeenCalled();
  expect(db.creditNote.updateMany).not.toHaveBeenCalled();
});

it("stamps only the documents the uploaded file carries, not one issued in the period while it uploaded", async () => {
  type Note = { id: string; issuedAt: Date; gstr1ExportedAt: Date | null };
  const notes: Note[] = [
    {
      id: "ccn_in_file",
      issuedAt: new Date("2027-11-01T06:00:00Z"),
      gstr1ExportedAt: null,
    },
  ];
  const inPeriod = (n: Note, w: { gte: Date; lt: Date }) =>
    n.issuedAt >= w.gte && n.issuedAt < w.lt;
  db.consumerCreditNote.findMany.mockImplementationOnce((async (args: {
    where: { issuedAt: { gte: Date; lt: Date } };
  }) =>
    notes
      .filter((n) => inPeriod(n, args.where.issuedAt))
      .map((n) => ({
        id: n.id,
        creditNoteNumber: n.id,
        issuedAt: n.issuedAt,
        taxableValuePaise: 10_000,
        cgstPaise: 900,
        sgstPaise: 900,
        igstPaise: 0,
        totalPaise: 11_800,
        consumerInvoice: {
          invoiceNumber: "INV-1",
          suppliedAt: n.issuedAt,
          placeOfSupply: "06",
          sacCode: "999293",
          paymentId: "p1",
          needsBuyerAddress: false,
          payment: { capturedAt: n.issuedAt, createdAt: n.issuedAt },
        },
      }))) as never);
  // A ₹118 credit note issued in the same month after the read, before the upload finished.
  mockUpload.mockImplementationOnce(async () => {
    notes.push({
      id: "ccn_after_read",
      issuedAt: new Date("2027-11-02T04:45:30Z"),
      gstr1ExportedAt: null,
    });
    order.push("upload");
  });
  db.consumerCreditNote.updateMany.mockImplementationOnce((async (args: {
    where: {
      id?: { in: string[] };
      issuedAt?: { gte: Date; lt: Date };
      gstr1ExportedAt: null;
    };
    data: { gstr1ExportedAt: Date };
  }) => {
    const hit = notes.filter(
      (n) =>
        n.gstr1ExportedAt === null &&
        (!args.where.id || args.where.id.in.includes(n.id)) &&
        (!args.where.issuedAt || inPeriod(n, args.where.issuedAt)),
    );
    for (const n of hit) n.gstr1ExportedAt = args.data.gstr1ExportedAt;
    return { count: hit.length };
  }) as never);

  await runGstOutwardRegisterExport({ limit: 2, period: "2027-11" });

  const csv = String(mockUpload.mock.calls[0][0].body);
  expect(csv).toContain("ccn_in_file");
  expect(csv).not.toContain("ccn_after_read");
  expect(
    notes.find((n) => n.id === "ccn_in_file")?.gstr1ExportedAt,
  ).not.toBeNull();
  expect(
    notes.find((n) => n.id === "ccn_after_read")?.gstr1ExportedAt,
  ).toBeNull();
});
