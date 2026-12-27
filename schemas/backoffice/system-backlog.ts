import { z } from "zod";

import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

const linkSchema = z.object({ label: z.string(), path: z.string() });

const actionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("parkedCaptureRefund"),
    gatewayPaymentId: z.string(),
    heldText: z.string(),
    step: z.enum(["first_attempt", "resend_attempt", "waiting"]),
    /** The word the refund route requires for this capture. */
    confirmWord: z.literal(TYPED_CONFIRM_WORDS.refund).optional(),
  }),
  z.object({ kind: z.literal("webhookRequeue"), webhookEventId: z.string() }),
  z.object({ kind: z.literal("emailRetry"), emailId: z.string() }),
]);

const itemSchema = z.object({
  id: z.string(),
  state: z.string(),
  ageMs: z.number(),
  attempts: z.number().nullable(),
  lastError: z.string().nullable(),
  links: z.array(linkSchema),
  note: z.string().optional(),
  action: actionSchema.optional(),
});

const queueSchema = z.object({
  key: z.string(),
  label: z.string(),
  todo: z.string(),
  runbookUrl: z.string().nullable(),
  deadline: z.boolean(),
  items: z
    .object({
      rows: z.array(itemSchema),
      total: z.number().int().nonnegative(),
      page: z.number().int().positive(),
    })
    .nullable(),
});

/** The body of `GET /api/admin/system-jobs/backlog`: every watched queue, one page each. */
export const systemBacklogSchema = z.object({
  queues: z.array(queueSchema),
  pageSize: z.number().int().positive(),
});
export type SystemBacklogBody = z.infer<typeof systemBacklogSchema>;
export type BacklogQueue = SystemBacklogBody["queues"][number];
export type BacklogItem = z.infer<typeof itemSchema>;
export type BacklogAction = z.infer<typeof actionSchema>;
