/**
 * GET   /api/organizations/[orgId]/billing-account/invoices/[invoiceId]
 * PATCH /api/organizations/[orgId]/billing-account/invoices/[invoiceId]
 *
 * A draft reads as not found to a role that does not manage billing. A tenant
 * may only cancel a DRAFT, and what it billed is then billed again. Issuing, voiding and due-date or PDF
 * edits are the platform's; PAID and OVERDUE are webhook- and cron-owned.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { readInvoiceLineGroups } from "@/lib/data/org-invoice-lines";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  invoiceNumberText,
  isDraftNumber,
} from "@/lib/payments/billing/draft-number";
import { transitionOrgInvoice } from "@/lib/enterprise/transitions";
import { ORG_INVOICE_STATUS_LABEL } from "@/lib/labels/org-labels";
import { releaseInvoiceBookings } from "@/lib/payments/billing/invoice-bookings-release";
import { releaseLicenceDays } from "@/lib/payments/billing/licence-days-release";
import {
  readCreditedSettlements,
  readCreditUses,
  invoiceOutstandingPaise,
} from "@/lib/payments/billing/invoice-balance";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";

const PatchBodySchema = z.object({ status: z.literal("CANCELLED") }).strict();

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
    canSponsor: true,
  });
  if (access.error) return access.error;

  // join-loading: allow whole-row money read, deferred to an explicit-select rewrite
  const invoice = await prisma.organizationInvoice.findFirst({
    where: {
      id: invoiceId,
      organizationId: orgId,
      ...visibleInvoiceWhere(access.member.role),
    },
    include: {
      purchaseOrder: true,
      contract: { select: { id: true, status: true } },
      billedPayments: {
        select: {
          id: true,
          amountPaise: true,
          createdAt: true,
        },
      },
      payment: true,
      // #1527 / #1836 — the org Billing detail sheet lists lines and the
      // issued credit notes (DRAFTs are not legal documents yet).
      lineItems: {
        orderBy: { position: "asc" },
        select: {
          id: true,
          description: true,
          quantity: true,
          unitPricePaise: true,
          taxPaise: true,
        },
      },
      creditNotes: {
        where: { status: "ISSUED" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          creditNoteNumber: true,
          totalPaise: true,
          issuedAt: true,
          reason: true,
        },
      },
    },
  });
  if (!invoice) {
    return NextResponse.json({ error: "Invoice not found" }, { status: 404 });
  }
  const outstandingPaise = await invoiceOutstandingPaise(prisma, invoice.id);
  const credit = (await readCreditUses(prisma, [invoice.id]))(invoice.id);
  const settled = (await readCreditedSettlements(prisma, [invoice.id])).get(
    invoice.id,
  );
  const [lineGroups, term] = await Promise.all([
    readInvoiceLineGroups(prisma, invoice.id, {
      namesPrograms: hasOrgPermission(access.member, "programs.read"),
    }),
    invoice.contract && hasOrgPermission(access.member, "contracts.read")
      ? prisma.contract.findUnique({
          where: { id: invoice.contract.id },
          select: { effectiveFrom: true, effectiveTo: true },
        })
      : null,
  ]);
  return NextResponse.json(
    withAmountCurrency({
      invoice: {
        ...withSettlementCurrency(invoice),
        purchaseOrder:
          invoice.purchaseOrder &&
          withSettlementCurrency(invoice.purchaseOrder),
        lineItems: invoice.lineItems.map(withSettlementCurrency),
        creditNotes: invoice.creditNotes.map(withSettlementCurrency),
        billedPayments: invoice.billedPayments.map(withSettlementCurrency),
        payment: invoice.payment && withSettlementCurrency(invoice.payment),
        outstandingPaise,
        settledByCreditNote: settled?.byCreditNote ?? false,
        // The money that came for it, once it is settled with a credit note on it.
        receivedPaise: settled?.receivedPaise ?? null,
        // Earlier invoices' credit that paid part of it, its own credit that paid later ones, and what of it was sent back.
        creditTaken: credit.taken,
        creditGiven: credit.given,
        creditSent: credit.sent,
        lineGroups,
        contractTerm: term,
      },
    }),
  );
}

export async function PATCH(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; invoiceId: string }>;
  },
) {
  const { orgId, invoiceId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "billing.manage",
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  if (!PatchBodySchema.safeParse(raw).success) {
    return NextResponse.json(
      {
        error:
          "Only cancelling a draft invoice is allowed here. Contact Familiarise support to change this.",
        code: "INVOICE_CHANGE_PLATFORM_ONLY",
      },
      { status: 403 },
    );
  }

  try {
    // A member retrying an overage locks the booking before its invoice, so a deadlock is retried.
    const updated = await withSerializableRetry(() =>
      prisma.$transaction(async (tx) => {
        const current = await tx.organizationInvoice.findFirst({
          where: { id: invoiceId, organizationId: orgId },
        });
        if (!current) {
          throw Object.assign(new Error("Invoice not found"), {
            httpStatus: 404,
          });
        }
        // The friendly error; the CAS below is the race-safe enforcement.
        if (current.status !== "DRAFT") {
          throw Object.assign(
            new Error(
              `Cannot transition invoice from ${current.status} to CANCELLED`,
            ),
            { httpStatus: 409 },
          );
        }

        // Only a draft made while drafts took a number drew its purchase order.
        const drew = isDraftNumber(current.invoiceNumber)
          ? null
          : current.purchaseOrderId;
        await transitionOrgInvoice(tx, {
          where: { id: invoiceId, organizationId: orgId },
          to: "CANCELLED",
          // The next GET …/pdf regenerates so the watermark shows the status.
          data: { pdfStoragePath: null, pdfGeneratedAt: null },
          audit: {
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            category: "INVOICE",
            action: AUDIT_ACTIONS.INVOICE.INVOICE_CANCELLED,
            description: `Invoice ${invoiceNumberText(current.invoiceNumber)}: ${ORG_INVOICE_STATUS_LABEL[current.status]} → ${ORG_INVOICE_STATUS_LABEL.CANCELLED}`,
            details: {
              invoiceId,
              from: current.status,
              to: "CANCELLED",
              ...(drew && {
                purchaseOrderId: drew,
                restoredPaise: current.totalPaise,
              }),
            },
          },
        });

        // A cancelled draft bills nothing: its bookings go to the next rollup, its
        // licence days to a later licence invoice.
        const released = await releaseInvoiceBookings(tx, invoiceId);
        if (
          released === 0 &&
          !(await releaseLicenceDays(tx, current, new Date()))
        ) {
          throw Object.assign(
            new Error(
              "This draft can't be cancelled: licence billing has moved past its days, or its contract has been replaced, so they would not be billed again. Contact Familiarise support.",
            ),
            { httpStatus: 409 },
          );
        }

        // CANCELLED is terminal and the CAS above runs once, so this returns exactly what the draft drew.
        if (drew) {
          await tx.purchaseOrder.update({
            where: { id: drew },
            data: {
              remainingAmountPaise: { increment: current.totalPaise },
            },
          });
        }

        // updateMany returns no row — re-read in-tx for the response body.
        return tx.organizationInvoice.findUniqueOrThrow({
          where: { id: invoiceId },
        });
      }),
    );

    return NextResponse.json({ invoice: withSettlementCurrency(updated) });
  } catch (err) {
    if (err instanceof Error && "httpStatus" in err) {
      const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
      return NextResponse.json({ error: err.message }, { status });
    }
    throw err;
  }
}
