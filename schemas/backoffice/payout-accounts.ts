/** The bank-account queues' response bodies, parsed by the Bank accounts tab. Client-safe: no Prisma. */
import { z } from "zod";

const text = z.string().nullable();

/** A RazorpayX payout id, as an operator copies it from the RazorpayX dashboard. */
export const gatewayPayoutIdSchema = z
  .string()
  .regex(/^pout_[A-Za-z0-9]{6,40}$/, "Expected a RazorpayX payout id (pout_…)");

/** GET /api/admin/payout-accounts/name-checks. */
export const nameChecksSchema = z.object({
  total: z.number().int().nonnegative(),
  /** The ones nobody has answered yet. */
  waiting: z.number().int().nonnegative(),
  accounts: z.array(
    z.object({
      id: z.string(),
      userId: z.string(),
      expertName: text,
      bankName: text,
      accountNumberLast4: text,
      upiId: text,
      bankRegisteredName: text,
      panHolderName: text,
      panConfirmed: z.boolean(),
      nameMatchScore: z.number().nullable(),
      nameCheck: z.enum(["NEEDS_REVIEW", "REFUSED"]),
      nameDecidedAt: text,
      nameDecisionReason: text,
      isDefault: z.boolean(),
      provenClose: z.boolean(),
      rupeeProven: z.boolean(),
      documents: z.array(
        z.object({ id: z.string(), originalName: z.string() }),
      ),
      evidenceVersion: z.string(),
    }),
  ),
});
export type NameCheckAccount = z.infer<
  typeof nameChecksSchema
>["accounts"][number];

/** GET /api/admin/payout-accounts/unfreeze. */
export const frozenPayeesSchema = z.object({
  payees: z.array(
    z.object({
      payee: z.enum(["EXPERT", "ORG"]),
      payeeId: z.string(),
      userId: text,
      name: text,
      bankName: text,
      last4: text,
      frozenAt: text,
      /** The paid payout whose return froze them; null when they froze it themselves. */
      returnedPaise: z.number().nullable(),
      returnedAt: text,
    }),
  ),
});
export type FrozenPayee = z.infer<typeof frozenPayeesSchema>["payees"][number];

/** GET /api/admin/payout-accounts/validation-waits. */
export const validationWaitsSchema = z.object({
  total: z.number().int().nonnegative(),
  waits: z.array(
    z.object({
      payee: z.enum(["EXPERT", "ORG"]),
      payoutAccountId: z.string(),
      /** The expert's user id, or the organisation's id: the record page's address. */
      payeeId: z.string(),
      name: text,
      isUpi: z.boolean(),
      bankName: text,
      last4: text,
      waitingSince: z.string(),
    }),
  ),
});
export type ValidationWait = z.infer<
  typeof validationWaitsSchema
>["waits"][number];

/** What the POST beside it answers: what the bank said, or that it has not answered yet. */
export const validationReadSchema = z.object({
  answer: z.enum(["YES", "NO", "NOT_YET"]),
});
