/**
 * GET /api/organizations/[orgId]/billing-account/invoices/export
 *
 * CSV export of the org's invoice register — wave-4b parity with the
 * payouts exporter (#1230). GST columns are itemized (IGST/CGST/SGST) so
 * finance reconciles straight against GSTR-1. Machinery lives in
 * lib/csv/keyset-export.ts.
 */

import { NextResponse, type NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import { readCreditedSettlements } from "@/lib/payments/billing/invoice-balance";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { keysetCsvStream, keysetWhere } from "@/lib/csv/keyset-export";
import { formatInvoiceDate } from "@/lib/time/invoice-date";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";

const INVOICE_EXPORT_COLUMNS = 14;
// Issue and due dates are India calendar dates; paid_at is the payment's UTC instant.
const INVOICE_EXPORT_HEADER =
  "invoice_number,status,currency,subtotal_paise,igst_paise,cgst_paise,sgst_paise,total_paise,issue_date_ist,due_date_ist,paid_at,purchase_order_id,contract_id,id\n";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
  });
  if (access.error) return access.error;

  await prisma.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId: access.member.id,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_EXPORTED,
      description: "Invoice register exported to CSV",
    },
  });

  const stream = keysetCsvStream<{
    id: string;
    invoiceNumber: string;
    status: string;
    subtotalPaise: number;
    igstPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    totalPaise: number;
    issuedAt: Date | null;
    dueDate: Date | null;
    paidAt: Date | null;
    purchaseOrderId: string | null;
    contractId: string | null;
    createdAt: Date;
  }>({
    columnCount: INVOICE_EXPORT_COLUMNS,
    header: INVOICE_EXPORT_HEADER,
    signal: req.signal,
    onError: (err, ctx) =>
      console.error("[invoices-export] stream failed", {
        organizationId: orgId,
        iterations: ctx.iterations,
        err: err instanceof Error ? err.message : String(err),
      }),
    fetchPage: async (cursor, take) => {
      const rows = await prisma.organizationInvoice.findMany({
        where: keysetWhere(
          { organizationId: orgId, ...visibleInvoiceWhere(access.member.role) },
          cursor,
        ),
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take,
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          subtotalPaise: true,
          igstPaise: true,
          cgstPaise: true,
          sgstPaise: true,
          totalPaise: true,
          issuedAt: true,
          dueDate: true,
          paidAt: true,
          purchaseOrderId: true,
          contractId: true,
          createdAt: true,
        },
      });
      // Short page ⇒ exhausted: null closes the stream after this page is
      // emitted (see keyset-export contract).
      const last = rows.at(-1);
      const credited = await readCreditedSettlements(
        prisma,
        rows.map((row) => row.id),
      );
      return {
        rows: rows.map((row) => ({
          ...row,
          status: credited.get(row.id)?.byCreditNote
            ? "SETTLED_BY_CREDIT_NOTE"
            : row.status,
        })),
        nextCursor:
          rows.length === take && last
            ? { createdAt: last.createdAt, id: last.id }
            : null,
      };
    },
    rowToCells: (r) => [
      invoiceNumberText(r.invoiceNumber),
      r.status,
      SETTLEMENT_CURRENCY,
      r.subtotalPaise.toString(),
      r.igstPaise.toString(),
      r.cgstPaise.toString(),
      r.sgstPaise.toString(),
      r.totalPaise.toString(),
      r.issuedAt ? formatInvoiceDate(r.issuedAt) : "",
      r.dueDate ? formatInvoiceDate(r.dueDate) : "",
      r.paidAt?.toISOString() ?? "",
      r.purchaseOrderId ?? "",
      r.contractId ?? "",
      r.id,
    ],
  });

  return new NextResponse(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="invoices-${orgId}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
