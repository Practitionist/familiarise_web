/**
 * GET  /api/admin/discount-codes: the discount codes, paged, searched by code and
 * filtered by state.
 * POST /api/admin/discount-codes: an audited create (`discountCode.create`, reason
 * required) of a code checkout will price.
 * Both are gated on `discounts.manage`. A code is never deleted, only paused.
 */

import type { Prisma } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  DISCOUNT_CODE_STATES,
  DISCOUNT_TYPES,
  INT_COLUMN_MAX,
  discountCodeStateWhere,
  discountCodeTextSchema,
  discountTermsRefusal,
  type DiscountCodeRow,
} from "@/lib/backoffice/discount-codes";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import { newId } from "@/lib/ids/new-id";
import { normalizeDiscountCode } from "@/lib/payments/pricing/discount-code";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

const stateParam = z.enum(DISCOUNT_CODE_STATES).nullable().catch(null);

const LIST_SELECT = {
  id: true,
  code: true,
  description: true,
  discountType: true,
  percentBps: true,
  amountPaise: true,
  isActive: true,
  expiresAt: true,
  maxUses: true,
  currentUses: true,
  maxDiscountPaise: true,
  createdAt: true,
  // One payment is enough to know the code was priced into an order.
  payments: { select: { id: true }, take: 1 },
} satisfies Prisma.DiscountCodeSelect;

/** The client returns BigInt paise as `number` (lib/prisma.ts); Prisma's payload type still says bigint. */
type ListRow = Omit<
  Prisma.DiscountCodeGetPayload<{ select: typeof LIST_SELECT }>,
  "amountPaise" | "maxDiscountPaise"
> & { amountPaise: number | null; maxDiscountPaise: number | null };

function toRow(row: ListRow): DiscountCodeRow {
  return {
    id: row.id,
    code: row.code,
    description: row.description,
    discountType: row.discountType,
    percentBps: row.percentBps,
    amountPaise: row.amountPaise,
    currency: SETTLEMENT_CURRENCY,
    isActive: row.isActive,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    maxUses: row.maxUses,
    currentUses: row.currentUses,
    maxDiscountPaise: row.maxDiscountPaise,
    referencedByPayment: row.payments.length > 0,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("discounts.manage");
  if (auth.error) return auth.error;

  const params = req.nextUrl.searchParams;
  const { page, limit, skip } = readPageParams(params, 20);
  const state = stateParam.parse(params.get("state"));
  const search = normalizeDiscountCode(params.get("q") ?? "");
  const where: Prisma.DiscountCodeWhereInput = {
    ...(search ? { code: { contains: search } } : {}),
    ...(state
      ? discountCodeStateWhere(
          state,
          new Date(),
          prisma.discountCode.fields.maxUses,
        )
      : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.discountCode.findMany({
      where,
      select: LIST_SELECT,
      relationLoadStrategy: "join",
      // Newest first; the id breaks a tie so a page never repeats a code.
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip,
      take: limit,
    }),
    prisma.discountCode.count({ where }),
  ]);

  return NextResponse.json({
    codes: rows.map(toRow),
    total,
    page,
    limit,
  });
}

export const POST = withOpsAction(
  "discounts.manage",
  "discountCode.create",
  {
    code: discountCodeTextSchema,
    description: z.string().trim().max(200).default(""),
    discountType: z.enum(DISCOUNT_TYPES),
    // The one the type reads; the other is absent or null.
    percentBps: z.number().int().positive().nullish(),
    amountPaise: z.number().int().positive().safe().nullish(),
    maxUses: z.number().int().positive().max(INT_COLUMN_MAX).nullish(),
    expiresAt: z.string().datetime({ offset: true }).nullish(),
    maxDiscountPaise: z.number().int().positive().safe().nullish(),
  },
  {
    mode: "tx",
    run: async (tx, { body }) => {
      const terms = {
        discountType: body.discountType,
        percentBps: body.percentBps ?? null,
        amountPaise: body.amountPaise ?? null,
        maxDiscountPaise: body.maxDiscountPaise ?? null,
      };
      const refusal = discountTermsRefusal(terms);
      if (refusal) throw new OpsRefusal("INVALID_TERMS", refusal, 400);
      const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
      if (expiresAt && expiresAt.getTime() <= Date.now()) {
        throw new OpsRefusal(
          "EXPIRY_IN_PAST",
          "The expiry must be in the future.",
          400,
        );
      }
      const data = {
        code: body.code,
        description: body.description,
        ...terms,
        maxUses: body.maxUses ?? null,
        expiresAt,
      };
      // The unique index decides a duplicate, so two creates cannot both pass a pre-check.
      const created = await tx.discountCode
        .create({ data: { id: newId(), ...data }, select: { id: true } })
        .catch((err: unknown) => {
          if (isUniqueViolation(err)) {
            throw new OpsRefusal(
              "CODE_TAKEN",
              `The code ${body.code} already exists.`,
              409,
            );
          }
          throw err;
        });
      return {
        target: { kind: "DiscountCode", id: created.id },
        after: { ...data, expiresAt: expiresAt?.toISOString() ?? null },
        response: { id: created.id, code: body.code },
        status: 201,
      };
    },
  },
  // A code is always in the settlement currency: a body that names one is refused, not ignored.
  { strictBody: true },
);
