import { z } from "zod";

const jobKeySchema = z.enum([
  "ledgers",
  "refunds",
  "payment-status",
  "earnings",
]);
const ledgerStatusSchema = z.enum(["RUNNING", "FAILED", "COMPLETED"]);
export const ledgerSummarySchema = z.object({ status: ledgerStatusSchema });
const batchSchema = z.object({
  processed: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  full: z.boolean(),
});

export const reconcileOverviewSchema = z.object({
  ledgerReport: z
    .object({
      id: z.string(),
      runAt: z.string().datetime(),
      isBalanced: z.boolean(),
      scope: z.string(),
      status: ledgerStatusSchema.or(z.literal("UNKNOWN")),
    })
    .nullable(),
});

export const reconcileFeedbackSchema = z.object({
  job: jobKeySchema,
  batch: batchSchema.nullable().optional(),
});
export type ReconcileOverview = z.infer<typeof reconcileOverviewSchema>;
