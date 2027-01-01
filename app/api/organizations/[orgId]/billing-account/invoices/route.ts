/**
 * GET /api/organizations/[orgId]/billing-account/invoices
 *
 * The org's invoice register. Only the platform raises an invoice, through
 * POST /api/admin/organizations/[orgId]/invoices or the billing crons. Drafts
 * are listed only for a role that manages billing.
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import {
  outstandingPaiseByInvoice,
  readCreditedSettlements,
} from "@/lib/payments/billing/invoice-balance";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";

const InvoiceStatusSchema = z.enum([
  "DRAFT",
  "ISSUED",
  "PAID",
  "OVERDUE",
  "VOID",
  "CANCELLED",
  "REFUNDED",
]);

/** What the list calls each group of states. */
const STATE_STATUSES = {
  unpaid: ["ISSUED", "OVERDUE"],
  paid: ["PAID"],
  draft: ["DRAFT"],
  ended: ["CANCELLED", "VOID", "REFUNDED"],
} satisfies Record<string, z.infer<typeof InvoiceStatusSchema>[]>;

const FilterSchema = z.object({
  state: z
    .enum(["unpaid", "paid", "draft", "ended"])
    .optional()
    .catch(undefined),
  /** The financial year an invoice belongs to, by the year it starts. */
  year: z.coerce.number().int().min(2000).max(2200).optional().catch(undefined),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "billing.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const url = new URL(req.url);
  const rawStatus = url.searchParams.get("status");
  const status = rawStatus ? InvoiceStatusSchema.safeParse(rawStatus) : null;
  const page = Math.max(1, Number(url.searchParams.get("page") ?? 1));
  const perPage = Math.min(
    100,
    Math.max(1, Number(url.searchParams.get("perPage") ?? 20)),
  );

  const { state, year } = FilterSchema.parse({
    state: url.searchParams.get("state") ?? undefined,
    year: url.searchParams.get("year") ?? undefined,
  });
  const visible = {
    organizationId: orgId,
    ...visibleInvoiceWhere(access.member.role),
  };

  // AND keeps a ?status=DRAFT request from overriding the draft filter.
  const where = {
    organizationId: orgId,
    AND: [
      visibleInvoiceWhere(access.member.role),
      status?.success ? { status: status.data } : {},
      state ? { status: { in: STATE_STATUSES[state] } } : {},
      year ? { fiscalYear: year } : {},
    ],
  };

  const [total, years, invoices] = await prisma.$transaction([
    prisma.organizationInvoice.count({ where }),
    prisma.organizationInvoice.findMany({
      where: visible,
      distinct: ["fiscalYear"],
      orderBy: { fiscalYear: "desc" },
      select: { fiscalYear: true },
    }),
    prisma.organizationInvoice.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * perPage,
      take: perPage,
      include: {
        purchaseOrder: { select: { id: true, poNumber: true } },
      },
    }),
  ]);

  const outstanding = await outstandingPaiseByInvoice(prisma, invoices);
  const credited = await readCreditedSettlements(
    prisma,
    invoices.map((inv) => inv.id),
  );
  return NextResponse.json({
    data: invoices.map((inv) => ({
      ...withSettlementCurrency(inv),
      outstandingPaise: outstanding.get(inv.id) ?? 0,
      settledByCreditNote: credited.get(inv.id)?.byCreditNote ?? false,
    })),
    meta: {
      total,
      page,
      perPage,
      years: years.map((y) => y.fiscalYear).filter((y) => y > 0),
    },
  });
}
