import { z } from "zod";

import { idSchema } from "@/schemas/common/id";

/** The most feedback one batch may change: one page. Each is its own write, run in turn inside one request. */
export const FEEDBACK_BATCH_MAX = 25;

/** Mark the chosen feedback as seen. */
export const feedbackBatchSchema = z.object({
  ids: z.array(idSchema).min(1).max(FEEDBACK_BATCH_MAX),
  status: z.literal("ACKNOWLEDGED"),
});
export type FeedbackBatch = z.infer<typeof feedbackBatchSchema>;

/** One feedback's outcome: changed, or left alone with the reason. */
export const feedbackBatchResultSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  ok: z.boolean(),
  error: z.string().optional(),
});
export type FeedbackBatchResult = z.infer<typeof feedbackBatchResultSchema>;

export const feedbackBatchResponseSchema = z.object({
  results: z.array(feedbackBatchResultSchema),
});
