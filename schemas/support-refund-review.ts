import { z } from "zod";

export const REFUNDABLE_PREVIEW_REQUIRED =
  "Refresh the refund preview before approving.";

export const CaseRefundReviewSchema = z.object({
  action: z.literal("REVIEW_REFUND"),
  clientActionId: z.string().min(1).max(128),
  expectedUpdatedAt: z.string().datetime(),
  recommendationId: z.string().min(1).max(128),
  approve: z.boolean(),
  reason: z.string().trim().min(5).max(1000),
  expectedRefundablePaise: z.number().int().nonnegative().safe().optional(),
  /** What the preview said goes back to a member beside it; none is nothing. */
  expectedMemberPaise: z.number().int().nonnegative().safe().optional(),
  /** REFUND, typed in the dialog when the cash refund is at or above the typed-confirm line. */
  confirm: z.string().max(40).optional(),
});

/** An approval names the refundable balance the reviewer saw; a decline needs none. */
export function hasRefundablePreview(body: {
  approve: boolean;
  expectedRefundablePaise?: number;
}): boolean {
  return !body.approve || body.expectedRefundablePaise !== undefined;
}
