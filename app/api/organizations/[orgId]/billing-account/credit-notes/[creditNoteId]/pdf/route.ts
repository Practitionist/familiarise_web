/**
 * GET /api/organizations/[orgId]/billing-account/credit-notes/[creditNoteId]/pdf
 *
 * Renders a CGST s.34 credit note as a PDF on demand (#1230). Credit notes
 * are immutable once issued and carry no storage-cache columns, so this
 * renders fresh per request — volumes are refund-shaped (low), unlike
 * invoices where the Supabase cache earns its keep.
 *
 * Auth: billing.read, mirroring the invoice PDF route (#1851; was a
 * MANAGER rank floor that resolved to the same four roles).
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  renderOrgCreditNotePdf,
  type CreditNotePdfData,
} from "@/lib/pdf/credit-note-renderer";
import { billingEmail } from "@/lib/email/config";
import {
  GST_STANDARD_RATE_PERCENT,
  untaxedLinesPaise,
} from "@/lib/compliance/gst";
import {
  INVOICE_PARTIES_SELECT,
  printedInvoiceParties,
} from "@/lib/payments/billing/invoice-parties";

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; creditNoteId: string }>;
  },
) {
  const { orgId, creditNoteId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
  });
  if (access.error) return access.error;

  const creditNote = await prisma.creditNote.findFirst({
    relationLoadStrategy: "join",
    where: { id: creditNoteId, organizationId: orgId },
    include: {
      organization: { select: { billingEmail: true } },
      // A credit note names the parties of the invoice it adjusts (Rule 53), as issued.
      invoice: {
        select: {
          invoiceNumber: true,
          issuedAt: true,
          lineItems: {
            select: { quantity: true, unitPricePaise: true, taxPaise: true },
          },
          ...INVOICE_PARTIES_SELECT,
        },
      },
    },
  });
  if (!creditNote) {
    return NextResponse.json(
      { error: "Credit note not found" },
      { status: 404 },
    );
  }

  // DRAFT credit notes aren't legally issued — same posture as invoices.
  if (creditNote.status === "DRAFT") {
    return NextResponse.json(
      {
        error:
          "Credit note is still in DRAFT. Issue it before generating a PDF.",
        code: "CREDIT_NOTE_NOT_ISSUED",
      },
      { status: 409 },
    );
  }

  const parties =
    creditNote.invoice?.issuedAt && printedInvoiceParties(creditNote.invoice);
  if (!creditNote.invoice || !parties) {
    return NextResponse.json(
      {
        error: "This credit note's invoice carries no issued parties to print.",
        code: "CREDIT_NOTE_INVOICE_NOT_ISSUED",
      },
      { status: 409 },
    );
  }

  const taxPaise =
    creditNote.igstPaise + creditNote.cgstPaise + creditNote.sgstPaise;
  // Only a note on the whole invoice spans both rates; one on a booking has its line's rate.
  const spansRates =
    taxPaise > 0 &&
    !creditNote.refundId &&
    !creditNote.disputeId &&
    !creditNote.overageEventId &&
    untaxedLinesPaise(creditNote.invoice.lineItems) > 0;

  const data: CreditNotePdfData = {
    creditNoteNumber: creditNote.creditNoteNumber,
    issuedAt: creditNote.issuedAt ?? creditNote.createdAt,
    reason: creditNote.reason,
    subtotalPaise: Number(creditNote.subtotalPaise),
    untaxedPaise: spansRates
      ? Math.max(
          0,
          creditNote.subtotalPaise -
            Math.round((taxPaise * 100) / GST_STANDARD_RATE_PERCENT),
        )
      : 0,
    igstPaise: Number(creditNote.igstPaise),
    cgstPaise: Number(creditNote.cgstPaise),
    sgstPaise: Number(creditNote.sgstPaise),
    totalPaise: Number(creditNote.totalPaise),
    originalInvoiceNumber: creditNote.invoice.invoiceNumber,
    originalInvoiceDate: creditNote.invoice.issuedAt,
    org: {
      name: parties.buyer.name,
      gstin: parties.buyer.gstin,
      billingEmail: creditNote.organization.billingEmail,
      address: parties.buyer.address,
    },
    supplier: { ...parties.supplier, email: billingEmail() },
  };

  try {
    const buffer = await renderOrgCreditNotePdf(data);
    return new NextResponse(new Uint8Array(buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${creditNote.creditNoteNumber}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (err) {
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      {
        tags: { subsystem: "enterprise", component: "credit-note-pdf" },
      },
    );
    return NextResponse.json(
      { error: "Failed to render credit note PDF" },
      { status: 500 },
    );
  }
}
