/**
 * PATCH /api/admin/discount-codes/[codeId]: an audited edit (`discountCode.update`,
 * reason required), gated on `discounts.manage`. Once a code has been used its
 * code, type and value are locked. The write is compare-and-set on
 * the row it read, and an edit that changes nothing is a 409 with no audit row.
 */

import type { Prisma } from "@prisma/client";
import { z } from "zod";

import {
  DISCOUNT_TYPES,
  INT_COLUMN_MAX,
  discountCodeTextSchema,
  discountTermsRefusal,
} from "@/lib/backoffice/discount-codes";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { isUniqueViolation } from "@/lib/db/pg-errors";
import type { Tx } from "@/lib/prisma";
import { isId } from "@/schemas/common/id";

const ROW_SELECT = {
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
} satisfies Prisma.DiscountCodeSelect;

/** The client returns BigInt paise as `number` (lib/prisma.ts); Prisma's payload type still says bigint. */
type CodeRow = Omit<
  Prisma.DiscountCodeGetPayload<{ select: typeof ROW_SELECT }>,
  "amountPaise" | "maxDiscountPaise"
> & { amountPaise: number | null; maxDiscountPaise: number | null };

/** What an edit may set; `currentUses` moves only with checkout. */
type Editable = Omit<CodeRow, "currentUses">;

type Edits = Partial<Omit<Editable, "expiresAt">> & {
  expiresAt?: string | null;
};

const EDITABLE_KEYS = [
  "code",
  "description",
  "discountType",
  "percentBps",
  "amountPaise",
  "isActive",
  "expiresAt",
  "maxUses",
  "maxDiscountPaise",
] as const satisfies readonly (keyof Editable)[];

/** The terms a buyer was already quoted, fixed once the code has been used. */
const LOCKED_KEYS: ReadonlySet<keyof Editable> = new Set([
  "code",
  "discountType",
  "percentBps",
  "amountPaise",
]);

const sameValue = (a: unknown, b: unknown): boolean =>
  a instanceof Date && b instanceof Date
    ? a.getTime() === b.getTime()
    : a === b;

/** The stored row with the body's fields laid over it; a field the body leaves out keeps its value. */
function withEdits(stored: Editable, edits: Edits): Editable {
  const { expiresAt, ...rest } = edits;
  if (expiresAt === undefined) return { ...stored, ...rest };
  return {
    ...stored,
    ...rest,
    expiresAt: expiresAt === null ? null : new Date(expiresAt),
  };
}

const asJson = (row: Editable) => ({
  ...row,
  expiresAt: row.expiresAt?.toISOString() ?? null,
});

async function pricedIntoAPayment(tx: Tx, codeId: string): Promise<boolean> {
  const payment = await tx.payment.findFirst({
    where: { discountCodeId: codeId },
    select: { id: true },
  });
  return payment !== null;
}

const changedMeanwhile = () =>
  new OpsRefusal(
    "CODE_CHANGED",
    "This code was changed by someone else. Reload and try again.",
    409,
  );

/** Why the edited row may not be saved, as the refusal to answer with, or null. */
function editRefusal(
  next: Editable,
  changed: ReadonlySet<keyof Editable>,
  currentUses: number,
): OpsRefusal | null {
  const terms = discountTermsRefusal(next);
  if (terms) return new OpsRefusal("INVALID_TERMS", terms, 400);
  if (
    changed.has("expiresAt") &&
    next.expiresAt &&
    next.expiresAt.getTime() <= Date.now()
  ) {
    return new OpsRefusal(
      "EXPIRY_IN_PAST",
      "The expiry must be in the future.",
      400,
    );
  }
  if (next.maxUses !== null && next.maxUses < currentUses) {
    return new OpsRefusal(
      "MAX_USES_BELOW_USES",
      `This code has been used ${currentUses} times, so its limit cannot be lower.`,
      409,
    );
  }
  return null;
}

const TERMS_SHAPE = {
  code: discountCodeTextSchema.optional(),
  description: z.string().trim().max(200).optional(),
  discountType: z.enum(DISCOUNT_TYPES).optional(),
  percentBps: z.number().int().positive().nullable().optional(),
  amountPaise: z.number().int().positive().safe().nullable().optional(),
  isActive: z.boolean().optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  maxUses: z
    .number()
    .int()
    .positive()
    .max(INT_COLUMN_MAX)
    .nullable()
    .optional(),
  maxDiscountPaise: z.number().int().positive().safe().nullable().optional(),
};

export const PATCH = withOpsAction(
  "discounts.manage",
  "discountCode.update",
  {
    ...TERMS_SHAPE,
    /** What the form showed for each field it changes, so an edit never replaces one its admin did not see. */
    seen: z.object(TERMS_SHAPE).strict().optional(),
  },
  {
    mode: "tx",
    run: async (tx, { body, params }) => {
      const { reason: _reason, seen, ...edits } = body;
      const id = params.codeId ?? "";
      const current: CodeRow | null = isId(id)
        ? await tx.discountCode.findUnique({
            where: { id },
            select: ROW_SELECT,
          })
        : null;
      if (!current) {
        throw new OpsRefusal("NOT_FOUND", "Discount code not found.", 404);
      }
      const { currentUses, ...stored } = current;
      const next = withEdits(stored, edits);
      const changed = new Set(
        EDITABLE_KEYS.filter((key) => !sameValue(next[key], stored[key])),
      );
      if (seen) {
        const shown = withEdits(stored, seen);
        if (EDITABLE_KEYS.some((key) => !sameValue(shown[key], stored[key]))) {
          throw changedMeanwhile();
        }
      }
      // No change, no audit row: the refusal rolls the transaction back.
      if (changed.size === 0) {
        throw new OpsRefusal(
          "CODE_UNCHANGED",
          "Nothing was changed, so nothing was saved.",
          409,
        );
      }
      const touchesLocked = [...changed].some((key) => LOCKED_KEYS.has(key));
      if (
        touchesLocked &&
        (currentUses > 0 || (await pricedIntoAPayment(tx, id)))
      ) {
        throw new OpsRefusal(
          "CODE_IN_USE",
          "This code has been used, so its code, type and value can no longer change. Pause it and create a new code.",
          409,
        );
      }
      const refusal = editRefusal(next, changed, currentUses);
      if (refusal) throw refusal;

      // Every column read is in the WHERE, so an edit or a use that landed in between is never
      // overwritten; a change of terms also re-checks that no payment was priced with the code.
      const { count } = await tx.discountCode
        .updateMany({
          where: {
            id,
            currentUses,
            ...stored,
            ...(touchesLocked ? { payments: { none: {} } } : {}),
          },
          data: next,
        })
        .catch((err: unknown) => {
          if (isUniqueViolation(err)) {
            throw new OpsRefusal(
              "CODE_TAKEN",
              `The code ${next.code} already exists.`,
              409,
            );
          }
          throw err;
        });
      if (count === 0) {
        throw changedMeanwhile();
      }
      return {
        target: { kind: "DiscountCode", id },
        before: asJson(stored),
        after: asJson(next),
        response: { id, ...asJson(next) },
      };
    },
  },
  { strictBody: true },
);
