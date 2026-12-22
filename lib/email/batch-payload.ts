import { z } from "zod";

/** A stored newsletter batch, as the relay replays it; campaigns send one `EmailOutbox` row per recipient instead. */
export const batchMessagesSchema = z
  .array(
    z
      .object({
        from: z.string().min(1),
        to: z.string().min(1),
        subject: z.string(),
        html: z.string(),
        text: z.string().optional(),
        headers: z.record(z.string(), z.string()).optional(),
      })
      .strict(),
  )
  .min(1)
  .max(100);
