import { z } from "zod";
import { refundPurposeSchema } from "./refund-purpose";

const id = z.string().min(1).max(128);

/** Staff's refund recommendation, as the case form sends it and the case action route parses it. */
export const CaseRefundRecommendSchema = z.strictObject({
  action: z.literal("RECOMMEND_REFUND"),
  clientActionId: id,
  expectedUpdatedAt: z.string().datetime(),
  paymentId: id,
  amountPaise: z.number().int().nonnegative().safe(),
  reason: z.string().trim().min(1).max(10_000),
  /** Cancels the remaining service when executed; by default the seat stays. */
  releasesSeat: z.boolean().default(false),
  /**
   * Plan sessions this remedy removes; the amount must then be their share
   * of the price, floor(paid × sessions / sessions sold).
   */
  sessions: z.number().int().min(1).max(1000).optional(),
  /** The plan's voided sessions those are; at most `sessions` of them. */
  coveredOccurrenceIds: z.array(id).max(1000).optional(),
  /** What a money-only refund on a plan is for; required there, refused anywhere else. */
  purpose: refundPurposeSchema.optional(),
});
