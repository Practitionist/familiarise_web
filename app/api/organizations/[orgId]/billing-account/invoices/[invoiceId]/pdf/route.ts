/**
 * GET /api/organizations/[orgId]/billing-account/invoices/[invoiceId]/pdf
 *
 * Lazy invoice-PDF endpoint. On the first request, renders the invoice
 * via `@react-pdf/renderer`, uploads to Supabase Storage, caches the
 * path + timestamp on `OrganizationInvoice.pdfStoragePath` /
 * `pdfGeneratedAt`, and redirects the caller to a 24h signed URL.
 * Subsequent requests reuse the cache.
 *
 * Cache invalidation: when the invoice transitions to REFUNDED / VOID /
 * CANCELLED, the status-change route clears both cache columns so the
 * next download regenerates against the new state. We also treat a
 * cached PDF older than the signed-URL TTL (24h) as stale and force
 * regeneration so the signed URL handed back is always fresh.
 *
 * Auth: billing.read (#1851; was a MANAGER rank floor that resolved to
 * the same roles) — any member with billing visibility can download.
 * OWNER-only isn't required because the PDF doesn't expose new data —
 * the contents are the same invoice row already readable via the
 * existing /invoices list endpoint. Platform staff outside the org read it
 * through the back-office `invoices.read` surface.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface, requireOrgAccess } from "@/lib/auth-helpers";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import { applyRateLimit, moneyOpsLimiter } from "@/lib/rate-limit";
import {
  renderOrgInvoicePdf,
  type OrgInvoicePdfData,
  type OrgInvoiceLineItem,
} from "@/lib/pdf/invoice-renderer";
import {
  pdfStoragePathFor,
  uploadInvoicePdf,
  createInvoicePdfSignedUrl,
} from "@/lib/pdf/storage";
import { billingEmail } from "@/lib/email/config";
import {
  readCreditedSettlements,
  readCreditUses,
} from "@/lib/payments/billing/invoice-balance";
import { untaxedLinesPaise } from "@/lib/compliance/gst";
import { printedInvoiceParties } from "@/lib/payments/billing/invoice-parties";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";

const PDF_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h — matches signed-URL TTL

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; invoiceId: string }>;
  },
) {
  const { orgId, invoiceId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
  });
  if (access.error) {
    const privileged = await requireBackofficeSurface("invoices.read");
    if (privileged.error) return access.error;
    const limited = await applyRateLimit(
      moneyOpsLimiter,
      privileged.session.user.id,
    );
    if (limited) return limited;
  } else {
    const limited = await applyRateLimit(
      moneyOpsLimiter,
      access.member?.id ?? orgId,
    );
    if (limited) return limited;
  }

  const invoice = await prisma.organizationInvoice.findFirst({
    relationLoadStrategy: "join",
    where: {
      id: invoiceId,
      organizationId: orgId,
      // A member who cannot see drafts gets a 404, not the draft refusal below.
      ...(access.error ? {} : visibleInvoiceWhere(access.member.role)),
    },
    include: {
      organization: { select: { billingEmail: true } },
      lineItems: { orderBy: { position: "asc" } },
      creditNotes: {
        where: { status: "ISSUED" },
        orderBy: { createdAt: "asc" },
        select: { creditNoteNumber: true, totalPaise: true },
      },
    },
  });
  if (!invoice) {
    return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  }

  // A tax invoice prints the parties copied at issue; one never issued (a
  // draft, or a draft cancelled) has none and is never printed.
  const parties = invoice.issuedAt ? printedInvoiceParties(invoice) : null;
  if (invoice.status === "DRAFT" || !parties) {
    return NextResponse.json(
      {
        error:
          "Invoice is still in DRAFT. Issue the invoice before generating a PDF.",
        code: "INVOICE_NOT_ISSUED",
      },
      { status: 409 },
    );
  }

  const now = Date.now();
  const cachedIsFresh =
    invoice.pdfStoragePath &&
    invoice.pdfGeneratedAt &&
    now - invoice.pdfGeneratedAt.getTime() < PDF_CACHE_TTL_MS;

  try {
    if (cachedIsFresh && invoice.pdfStoragePath) {
      // Re-sign the URL without re-rendering. `createSignedUrl` is cheap
      // (single Supabase API call, no storage write).
      const url = await createInvoicePdfSignedUrl(invoice.pdfStoragePath);
      return NextResponse.redirect(url, { status: 302 });
    }

    // Render path — assemble data, render, upload, cache, redirect.
    const items: OrgInvoiceLineItem[] = invoice.lineItems.map((row) => ({
      description: row.description,
      quantity: row.quantity,
      unitPrice: row.unitPricePaise,
      paymentId: row.paymentId,
      hsnCode: row.hsnCode,
    }));
    const creditOf = await readCreditUses(prisma, [invoiceId]);
    const settled = (await readCreditedSettlements(prisma, [invoiceId])).get(
      invoiceId,
    );
    const data: OrgInvoicePdfData = {
      invoiceNumber: invoiceNumberText(invoice.invoiceNumber),
      status: invoice.status,
      subtotalPaise: invoice.subtotalPaise,
      igstPaise: invoice.igstPaise,
      cgstPaise: invoice.cgstPaise,
      sgstPaise: invoice.sgstPaise,
      totalPaise: invoice.totalPaise,
      creditTaken: creditOf(invoiceId).taken,
      credited: settled && {
        byCreditNote: settled.byCreditNote,
        receivedPaise: settled.receivedPaise,
        notes: invoice.creditNotes,
      },
      untaxedPaise: untaxedLinesPaise(invoice.lineItems),
      lutNumber: invoice.lutNumber,
      hsnCode: invoice.hsnCode,
      placeOfSupply: invoice.placeOfSupply,
      gstin: parties.buyer.gstin,
      reverseCharge: invoice.isReverseCharge,
      issuedAt: invoice.issuedAt,
      dueDate: invoice.dueDate,
      paidAt: invoice.paidAt,
      billingCycleStart: invoice.billingCycleStart,
      billingCycleEnd: invoice.billingCycleEnd,
      items,
      org: {
        name: parties.buyer.name,
        gstin: parties.buyer.gstin,
        address: parties.buyer.address,
        billingEmail: invoice.organization.billingEmail,
      },
      supplier: { ...parties.supplier, email: billingEmail() },
      irn: {
        value: invoice.irn,
        ackNumber: invoice.ackNumber,
        ackDate: invoice.irpAcknowledgedAt,
        irpStatus: invoice.irpStatus,
      },
    };

    const buffer = await renderOrgInvoicePdf(data);
    const storagePath = pdfStoragePathFor(orgId, invoiceId);
    await uploadInvoicePdf({ storagePath, buffer });

    await prisma.organizationInvoice.update({
      where: { id: invoiceId },
      data: {
        pdfStoragePath: storagePath,
        pdfGeneratedAt: new Date(),
      },
    });

    const url = await createInvoicePdfSignedUrl(storagePath);
    return NextResponse.redirect(url, { status: 302 });
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "invoice_pdf_render_failed",
        invoiceId,
        orgId,
        reason: err instanceof Error ? err.message : String(err),
      }),
    );
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "organizations" } },
    );
    return NextResponse.json(
      {
        error: "Failed to generate invoice PDF",
        details: err instanceof Error ? err.message : undefined,
      },
      { status: 500 },
    );
  }
}
