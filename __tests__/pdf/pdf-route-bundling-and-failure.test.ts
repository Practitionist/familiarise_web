/**
 * @vitest-environment node
 *
 * pdfkit's `#standard-fonts/*` subpath is invisible to the file tracer, so every
 * PDF route must name it; a render failure must reach the route's catch.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

const captureException = vi.hoisted(() => vi.fn());
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", () => ({
  captureException: (...a: unknown[]) => captureException(...a),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    invoiceCreditUse: { findMany: vi.fn(async () => []) },
    organizationInvoice: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn().mockResolvedValue({
        id: "inv1",
        status: "ISSUED",
        issuedAt: new Date("2027-02-02T05:00:00Z"),
        pdfStoragePath: null,
        pdfGeneratedAt: null,
        buyerGstin: "29AABCW1234K1Z5",
        buyerLegalName: "Wipro Limited",
        invoiceNumber: "WIPRO-2026-0001",
        buyerAddressLine1: "Doddakannelli, Sarjapur Road",
        buyerAddressLine2: null,
        buyerCity: "Bengaluru",
        buyerRegion: null,
        buyerPostalCode: "560035",
        buyerCountryCode: "IN",
        buyerStateCode: "29",
        supplierName: "Practitionist (OPC) Private Limited",
        supplierGstin: "06AAFCF1234Q1ZN",
        supplierAddress: "Gurgaon, Haryana",
        supplierStateCode: "06",
        lutNumber: null,
        organization: { billingEmail: null },
        lineItems: [],
        creditNotes: [],
      }),
    },
  },
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn().mockResolvedValue({ member: { id: "m1" } }),
  requireBackofficeSurface: vi.fn(),
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
  moneyOpsLimiter: {},
}));
vi.mock("../../lib/pdf/storage", () => ({
  pdfStoragePathFor: vi.fn(),
  uploadInvoicePdf: vi.fn(),
  createInvoicePdfSignedUrl: vi.fn(),
}));
vi.mock("../../lib/pdf/invoice-renderer", () => ({
  renderOrgInvoicePdf: vi
    .fn()
    .mockRejectedValue(new Error("Cannot find module Helvetica.cjs")),
}));

import { GET } from "@/app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf/route";
import { renderOrgInvoicePdf } from "@/lib/pdf/invoice-renderer";

describe("PDF routes", () => {
  it("answers 500 JSON and reports once when the render rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await GET({} as never, {
      params: Promise.resolve({ orgId: "o1", invoiceId: "inv1" }),
    });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to generate invoice PDF");
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it("prints the parties the invoice recorded at issue, whatever the platform's GSTIN says now", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const previous = process.env.PLATFORM_GSTIN;
    process.env.PLATFORM_GSTIN = "29AAFCF1234Q1ZN";
    try {
      await GET({} as never, {
        params: Promise.resolve({ orgId: "o1", invoiceId: "inv1" }),
      });
      expect(renderOrgInvoicePdf).toHaveBeenLastCalledWith(
        expect.objectContaining({
          gstin: "29AABCW1234K1Z5",
          org: expect.objectContaining({
            name: "Wipro Limited",
            address: "Doddakannelli, Sarjapur Road, Bengaluru - 560035",
          }),
          supplier: expect.objectContaining({ gstin: "06AAFCF1234Q1ZN" }),
        }),
      );
    } finally {
      if (previous === undefined) delete process.env.PLATFORM_GSTIN;
      else process.env.PLATFORM_GSTIN = previous;
    }
  });

  it("traces pdfkit's standard fonts for all four PDF routes", () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), "next.config.mjs"),
      "utf8",
    );
    const block = src.slice(src.indexOf("outputFileTracingIncludes"));
    const routes = [
      "/api/payments/[paymentId]/invoice/pdf",
      "/api/payments/[paymentId]/credit-note/[creditNoteId]/pdf",
      "/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf",
      "/api/organizations/[orgId]/billing-account/credit-notes/[creditNoteId]/pdf",
    ];
    for (const r of routes) {
      const start = block.indexOf(`"${r}"`);
      expect(start).toBeGreaterThan(-1);
      expect(block.slice(start, start + 260)).toContain("...PDFKIT_FONT_FILES");
    }
    expect(src).toContain("node_modules/pdfkit/js/standard-fonts/**");
  });
});
