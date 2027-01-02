/**
 * GET    /api/organizations/[orgId]/billing-account/purchase-orders/[poId]
 * PATCH  /api/organizations/[orgId]/billing-account/purchase-orders/[poId]
 * DELETE /api/organizations/[orgId]/billing-account/purchase-orders/[poId]
 *
 * DELETE is narrow: only POs with no contracts and no invoices can be
 * hard-deleted. Otherwise mark CANCELLED via PATCH.
 *
 * #1851 decision 7 — BILLING_ADMIN keeps PO edits and deletes, and every
 * money or term field change and every delete writes an audit row.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { CalendarDaySchema } from "@/schemas/calendar-day";
import { HttpsUrlSchema } from "@/schemas/url";
import prisma from "@/lib/prisma";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import { transitionPurchaseOrder } from "@/lib/enterprise/transitions";
import { PURCHASE_ORDER_STATUS_LABEL } from "@/lib/labels/org-labels";

const PO_FIELD_LABEL = {
  poDate: "PO date",
  validUntil: "valid-until date",
  totalAmountPaise: "total amount",
  remainingAmountPaise: "remaining amount",
} as const;

const PoStatusSchema = z.enum(["ACTIVE", "CLOSED", "CANCELLED"]);

const PatchBodySchema = z
  .object({
    status: PoStatusSchema.optional(),
    poDate: CalendarDaySchema.optional(),
    validUntil: CalendarDaySchema.nullable().optional(),
    totalAmountPaise: z.coerce.number().int().min(0).optional(),
    remainingAmountPaise: z.coerce.number().int().min(0).optional(),
    uploadedDocUrl: HttpsUrlSchema.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "PATCH body must contain at least one field",
  });

/** JSON-safe snapshot of the named fields (BigInt and Date as strings). */
function auditValues(
  source: Partial<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, string | null> {
  return Object.fromEntries(
    keys.map((key) => {
      const value = source[key];
      if (value instanceof Date) return [key, value.toISOString()];
      if (
        typeof value === "bigint" ||
        typeof value === "number" ||
        typeof value === "string"
      ) {
        return [key, String(value)];
      }
      return [key, null];
    }),
  );
}

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; poId: string }>;
  },
) {
  const { orgId, poId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "purchaseOrders.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const po = await prisma.purchaseOrder.findFirst({
    where: { id: poId, organizationId: orgId },
    include: {
      contracts: {
        select: {
          id: true,
          status: true,
          effectiveFrom: true,
          effectiveTo: true,
        },
      },
      invoices: {
        where: visibleInvoiceWhere(access.member.role),
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          totalPaise: true,
        },
      },
    },
  });
  if (!po) {
    return NextResponse.json(
      { error: "PurchaseOrder not found" },
      { status: 404 },
    );
  }
  return NextResponse.json(
    withAmountCurrency({ purchaseOrder: withSettlementCurrency(po) }),
  );
}

async function authorizePurchaseOrderMutation(
  params: Promise<{ orgId: string; poId: string }>,
  options: { permission: "purchaseOrders.manage" },
) {
  const { orgId, poId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: options.permission,
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return { error: access.error };
  return { error: null, orgId, poId, actorOrgMembershipId: access.member.id };
}

function handlePurchaseOrderError(poError: unknown): NextResponse {
  const tagged = poError as { httpStatus?: unknown; code?: unknown };
  if (poError instanceof Error && "httpStatus" in poError) {
    const status =
      typeof tagged.httpStatus === "number" ? tagged.httpStatus : 500;
    const payload =
      typeof tagged.code === "string"
        ? { error: poError.message, code: tagged.code }
        : { error: poError.message };
    return NextResponse.json(payload, { status });
  }
  Sentry.captureException(
    poError instanceof Error ? poError : new Error(String(poError)),
    { tags: { subsystem: "enterprise" } },
  );
  throw poError;
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string; poId: string }> },
) {
  const auth = await authorizePurchaseOrderMutation(params, {
    permission: "purchaseOrders.manage",
  });
  if (auth.error) return auth.error;
  const { orgId, poId, actorOrgMembershipId } = auth;

  const raw = await req.json().catch(() => null);
  const parsed = PatchBodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.purchaseOrder.findFirst({
        where: { id: poId, organizationId: orgId },
      });
      if (!current) {
        throw Object.assign(new Error("PurchaseOrder not found"), {
          httpStatus: 404,
        });
      }
      // Money/term fields are only meaningful on an ACTIVE PO — editing them
      // on a CLOSED/CANCELLED row is the same class of bug as terminal-state
      // re-entry, so they share the CAS guard. The doc attachment is plain
      // paperwork and stays editable in any state.
      const moneyOrTermData = {
        ...(body.poDate !== undefined && { poDate: body.poDate }),
        ...(body.validUntil !== undefined && { validUntil: body.validUntil }),
        ...(body.totalAmountPaise !== undefined && {
          totalAmountPaise: body.totalAmountPaise,
        }),
        ...(body.remainingAmountPaise !== undefined && {
          remainingAmountPaise: body.remainingAmountPaise,
        }),
      };
      const docData = {
        ...(body.uploadedDocUrl !== undefined && {
          uploadedDocUrl: body.uploadedDocUrl,
        }),
      };

      if (body.status !== undefined && body.status !== current.status) {
        await transitionPurchaseOrder(tx, {
          where: { id: poId, organizationId: orgId },
          to: body.status,
          data: { ...moneyOrTermData, ...docData },
          audit: {
            organizationId: orgId,
            actorOrgMembershipId,
            category: "INVOICE", // PO lifecycle rides the INVOICE category (see OrgAuditCategory)
            action:
              body.status === "CLOSED"
                ? AUDIT_ACTIONS.INVOICE.PURCHASE_ORDER_CLOSED
                : AUDIT_ACTIONS.INVOICE.PURCHASE_ORDER_CANCELLED,
            description: `Purchase order ${current.poNumber}: ${PURCHASE_ORDER_STATUS_LABEL[current.status]} → ${PURCHASE_ORDER_STATUS_LABEL[body.status]}`,
            details: { poId, from: current.status, to: body.status },
          },
        });
      } else {
        if (Object.keys(moneyOrTermData).length > 0) {
          const res = await tx.purchaseOrder.updateMany({
            where: { id: poId, organizationId: orgId, status: "ACTIVE" },
            data: moneyOrTermData,
          });
          if (res.count === 0) {
            throw Object.assign(
              new Error(
                "PO amounts and dates are immutable once the PO is closed or cancelled",
              ),
              { httpStatus: 409, code: "PO_NOT_ACTIVE" },
            );
          }
        }
        if (Object.keys(docData).length > 0) {
          await tx.purchaseOrder.update({ where: { id: poId }, data: docData });
        }
      }

      // #1851 decision 7 — one row naming each money/term field's old and
      // new value, whichever branch wrote it.
      const changed = Object.keys(moneyOrTermData) as Array<
        keyof typeof moneyOrTermData
      >;
      if (changed.length > 0) {
        await tx.orgAuditLog.create({
          data: {
            organizationId: orgId,
            actorOrgMembershipId,
            category: "INVOICE",
            action: AUDIT_ACTIONS.INVOICE.PURCHASE_ORDER_UPDATED,
            description: `Purchase order ${current.poNumber} updated: ${changed.map((field) => PO_FIELD_LABEL[field]).join(", ")}`,
            details: {
              poId,
              from: auditValues(current, changed),
              to: auditValues(moneyOrTermData, changed),
            },
          },
        });
      }

      // updateMany returns no row — re-read in-tx for the response body.
      return tx.purchaseOrder.findUniqueOrThrow({ where: { id: poId } });
    });
    return NextResponse.json({
      purchaseOrder: withSettlementCurrency(updated),
    });
  } catch (err) {
    return handlePurchaseOrderError(err);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ orgId: string; poId: string }> },
) {
  const auth = await authorizePurchaseOrderMutation(params, {
    permission: "purchaseOrders.manage",
  });
  if (auth.error) return auth.error;
  const { orgId, poId, actorOrgMembershipId } = auth;

  try {
    await prisma.$transaction(async (tx) => {
      const current = await tx.purchaseOrder.findFirst({
        where: { id: poId, organizationId: orgId },
        include: {
          _count: { select: { contracts: true, invoices: true } },
        },
      });
      if (!current) {
        throw Object.assign(new Error("PurchaseOrder not found"), {
          httpStatus: 404,
        });
      }
      if (current._count.contracts > 0 || current._count.invoices > 0) {
        throw Object.assign(
          new Error(
            "Cannot delete a PO referenced by contracts or invoices. Mark CANCELLED via PATCH instead.",
          ),
          { httpStatus: 409 },
        );
      }
      await tx.purchaseOrder.delete({ where: { id: poId } });
      // #1851 decision 7 — the row outlives the PO, so it carries the money.
      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorOrgMembershipId,
          category: "INVOICE",
          action: AUDIT_ACTIONS.INVOICE.PURCHASE_ORDER_DELETED,
          description: `Purchase order ${current.poNumber} deleted`,
          details: {
            poId,
            poNumber: current.poNumber,
            status: current.status,
            totalAmountPaise: String(current.totalAmountPaise),
            remainingAmountPaise: String(current.remainingAmountPaise),
          },
        },
      });
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return handlePurchaseOrderError(err);
  }
}
