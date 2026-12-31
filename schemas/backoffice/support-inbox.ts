import { z } from "zod";

import { idSchema } from "@/schemas/common/id";

/** The most cases one inbox batch may change: one inbox page. Each is its own audited write, run in turn inside one request. */
export const INBOX_BATCH_MAX = 25;

export const inboxBatchActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("assign"),
    assignedToId: idSchema.nullable(),
  }),
  z.object({
    type: z.literal("priority"),
    priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]),
  }),
  z.object({
    type: z.literal("close"),
    reason: z.string().trim().min(5).max(10_000),
  }),
]);
export type InboxBatchAction = z.infer<typeof inboxBatchActionSchema>;

export const inboxBatchSchema = z.object({
  ids: z.array(idSchema).min(1).max(INBOX_BATCH_MAX),
  action: inboxBatchActionSchema,
});
export type InboxBatch = z.infer<typeof inboxBatchSchema>;

/** One case's outcome: changed, or refused with the reason the single-case action gives. */
export const inboxBatchResultSchema = z.object({
  id: z.string(),
  reference: z.string().nullable(),
  ok: z.boolean(),
  error: z.string().optional(),
});
export type InboxBatchResult = z.infer<typeof inboxBatchResultSchema>;

export const inboxBatchResponseSchema = z.object({
  results: z.array(inboxBatchResultSchema),
});

export const inboxOperatorsResponseSchema = z.object({
  operators: z.array(z.object({ id: z.string(), name: z.string().nullable() })),
});
export type InboxOperator = z.infer<
  typeof inboxOperatorsResponseSchema
>["operators"][number];

const count = z.number().int().nonnegative();

/** One count per inbox tab and chip, keyed by its `view` value. */
export const inboxCountsResponseSchema = z.object({
  counts: z.object({
    "needs-reply": count,
    mine: count,
    unassigned: count,
    all: count,
    "sla-at-risk": count,
    "evidence-overdue": count,
    appeals: count,
    privacy: count,
    "financial-pending": count,
  }),
});
