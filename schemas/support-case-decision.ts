import { z } from "zod";

export const SELF_REVIEW_REASON_MIN = 20;
export const SELF_REVIEW_REASON_MAX = 2_000;

/** Why the operator who made the decision or moderation action under appeal decides the appeal themselves. */
export const SelfReviewReasonSchema = z
  .string()
  .trim()
  .min(
    SELF_REVIEW_REASON_MIN,
    `Say in at least ${SELF_REVIEW_REASON_MIN} characters why you are reviewing your own decision.`,
  )
  .max(
    SELF_REVIEW_REASON_MAX,
    `Keep the reason to ${SELF_REVIEW_REASON_MAX} characters.`,
  );

const id = z.string().min(1).max(128);
const text = z.string().trim().min(1).max(10_000);

/** The staff decision on a case; `selfReviewReason` is required of an operator deciding an appeal of their own decision. */
export const CaseDecisionSchema = z.object({
  action: z.literal("DECIDE"),
  clientActionId: id,
  expectedUpdatedAt: z.string().datetime(),
  outcome: z.enum([
    "NO_REMEDY",
    "SERVICE_REMEDY",
    "REFUND_APPROVED",
    "REFUND_DECLINED",
    "UPHELD",
    "OVERTURNED",
  ]),
  explanation: text,
  privateRationale: text.optional(),
  /** An admin correction names the decision in force; omitted for the first decision. */
  supersedesDecisionId: id.optional(),
  selfReviewReason: SelfReviewReasonSchema.optional(),
});
