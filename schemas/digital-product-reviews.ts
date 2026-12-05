import { z } from "zod";
import { MAX_TEXT_LENGTH } from "@/lib/validation/input-limits";

/** A buyer's rating and optional text; blank text is stored as none. */
export const productReviewSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    body: z
      .string()
      .trim()
      .max(MAX_TEXT_LENGTH)
      .nullish()
      .transform((text) => (text ? text : null)),
  })
  .strict();
export type ProductReviewBody = z.input<typeof productReviewSchema>;

/** The seller's one reply; clearing it is DELETE, never an empty body. */
export const productReviewReplySchema = z
  .object({ body: z.string().trim().min(1).max(MAX_TEXT_LENGTH) })
  .strict();
export type ProductReviewReplyBody = z.input<typeof productReviewReplySchema>;

/** The seller's one report of a review, with the same bounds as a product report. */
export const productReviewReportSchema = z
  .object({ reason: z.string().trim().min(10).max(MAX_TEXT_LENGTH) })
  .strict();
export type ProductReviewReportBody = z.input<typeof productReviewReportSchema>;
