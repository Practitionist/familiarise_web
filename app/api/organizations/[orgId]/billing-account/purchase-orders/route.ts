/**
 * GET  /api/organizations/[orgId]/billing-account/purchase-orders
 * POST /api/organizations/[orgId]/billing-account/purchase-orders
 *
 * First-class PurchaseOrder surface for India AP 3-way-match workflows
 * (Org.requiresPO=true forces every Contract and Invoice to reference a
 * live PO). Orgs without `requiresPO=true` can still create POs for
 * tracking, but the 3-way match isn't enforced.
 *
 * PO numbers are caller-provided (`poNumber`) because enterprise
 * finance teams issue them from their own AP systems and expect the
 * same number to appear on the invoice. We enforce uniqueness per org.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { CreatePurchaseOrderBodySchema } from "@/schemas/purchase-orders";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { orgNotActiveResponse, requireOrgAccess } from "@/lib/auth-helpers";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  SETTLEMENT_CURRENCY,
  withSettlementCurrency,
} from "@/lib/payments/settlement-currency";

const PoStatusSchema = z.enum(["ACTIVE", "CLOSED", "CANCELLED"]);

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "purchaseOrders.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const url = new URL(req.url);
  const rawStatus = url.searchParams.get("status");
  const status = rawStatus ? PoStatusSchema.safeParse(rawStatus) : null;

  const purchaseOrders = await prisma.purchaseOrder.findMany({
    relationLoadStrategy: "join",
    where: {
      organizationId: orgId,
      ...(status?.success ? { status: status.data } : {}),
    },
    orderBy: { createdAt: "desc" },
    include: {
      _count: {
        select: {
          invoices: { where: visibleInvoiceWhere(access.member.role) },
          contracts: true,
        },
      },
    },
  });

  return NextResponse.json({
    data: purchaseOrders.map(withSettlementCurrency),
  });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "purchaseOrders.manage",
    canSponsor: true,
  });
  if (access.error) return access.error;
  const { status, requiresPO } = access.org;
  // A suspended organisation that needs an order on every invoice may add one, so that what it owes can be invoiced.
  if (status !== "ACTIVE" && !(status === "SUSPENDED" && requiresPO)) {
    return orgNotActiveResponse(status);
  }

  const raw = await req.json().catch(() => null);
  const parsed = CreatePurchaseOrderBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  // Rely on the `(organizationId, poNumber)` unique index to guarantee no
  // duplicates under concurrency. A read-before-write pre-check opens a
  // race window (two simultaneous POSTs can both pass the findFirst and
  // both reach `create`); the DB catches the second one as P2002 but the
  // handler needs to translate that to a 409 rather than letting it
  // surface as a 500.
  try {
    const po = await prisma.$transaction(async (tx) => {
      const created = await tx.purchaseOrder.create({
        data: {
          organizationId: orgId,
          poNumber: body.poNumber,
          poDate: body.poDate,
          validUntil: body.validUntil ?? null,
          totalAmountPaise: body.totalAmountPaise,
          // remainingAmountPaise mirrors totalAmountPaise at creation.
          // Invoice issuance doesn't auto-decrement today — we leave
          // that to a follow-up reconciliation pass so the 3-way match
          // can be done strictly or leniently per org policy.
          remainingAmountPaise: body.totalAmountPaise,
          uploadedDocUrl: body.uploadedDocUrl ?? null,
          status: "ACTIVE",
        },
      });

      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorOrgMembershipId: access.member.id,
          category: "INVOICE",
          action: AUDIT_ACTIONS.INVOICE.PURCHASE_ORDER_CREATED,
          description: `PO ${body.poNumber} created (${formatCurrencyAmount(body.totalAmountPaise, SETTLEMENT_CURRENCY)})`,
          details: {
            purchaseOrderId: created.id,
            poNumber: body.poNumber,
            totalAmountPaise: body.totalAmountPaise,
          },
        },
      });

      return created;
    });

    return NextResponse.json(
      { purchaseOrder: withSettlementCurrency(po) },
      { status: 201 },
    );
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === "P2002"
    ) {
      return NextResponse.json(
        { error: `PO number ${body.poNumber} already exists for this org` },
        { status: 409 },
      );
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    throw err;
  }
}
