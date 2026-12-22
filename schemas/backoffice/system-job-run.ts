import { z } from "zod";

import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { typedConfirmShape } from "@/lib/backoffice/typed-confirm-door";

/** The body System health's Run now sends to `POST /api/admin/system-jobs/run`. */
export const runJobSchema = z.object({
  jobId: z.string().min(1, "Missing or invalid jobId"),
  // Every manual run carries a reason into the audit log.
  reason: opsReasonSchema,
  // One per click, reused by its retries; absent from an older client, so the server mints one.
  idempotencyKey: z.string().uuid().optional(),
  // The typed word, required for the jobs in MANUAL_RUN_WORDS.
  ...typedConfirmShape,
});
