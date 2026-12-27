// schemas/payout-controls.ts
import { z } from "zod";

import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { idSchema } from "@/schemas/common/id";
import { PAYOUT_CAP_FLOOR_PAISE } from "@/lib/payments/payouts/constants";

const wholePaise = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A cap in whole paise, never below the smallest payout; null switches the cap off. */
const capPaise = z
  .number()
  .int()
  .min(
    PAYOUT_CAP_FLOOR_PAISE,
    "A cap cannot be below ₹250, the smallest payout.",
  )
  .max(Number.MAX_SAFE_INTEGER)
  .nullable();

/** PATCH /api/admin/payout-controls: the values to change; the stop switch has its own doors. */
export const payoutControlsPatchShape = {
  autoApproveLimitPaise: wholePaise.optional(),
  perPayoutCapPaise: capPaise.optional(),
  platformDailyCapPaise: capPaise.optional(),
  expertDailyCapPaise: capPaise.optional(),
};

/** The PATCH body as the door parses it: those values and the reason, nothing else. */
export const payoutControlsPatchSchema = z
  .object(payoutControlsPatchShape)
  .extend({ reason: opsReasonSchema })
  .strict();

export type PayoutControlsPatch = z.infer<typeof payoutControlsPatchSchema>;

/** GET /api/admin/payout-controls/held: newest first, paged by the last payout id seen. */
export const heldPayoutsQuerySchema = z.object({
  cursor: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** GET /api/admin/payout-controls, shared by the route and the Limits and stop page. */
export const payoutControlsViewSchema = z.object({
  controls: z.object({
    payoutsStopped: z.boolean(),
    autoApproveLimitPaise: z.number(),
    perPayoutCapPaise: z.number().nullable(),
    platformDailyCapPaise: z.number().nullable(),
    expertDailyCapPaise: z.number().nullable(),
  }),
  today: z.object({ sentPaise: z.number() }),
  /** Requests to the bank that have started and not settled, on both rails. */
  onTheirWay: z.object({
    count: z.number().int().nonnegative(),
    totalPaise: z.number(),
  }),
  pausedExperts: z.array(
    z.object({
      expertProfileId: z.string(),
      userId: z.string(),
      name: z.string().nullable(),
      pausedAt: z.string().nullable(),
      /** Who paused them and why, from the activity log; null for a viewer who does not decide payouts. */
      pausedBy: z.string().nullable(),
      reason: z.string().nullable(),
    }),
  ),
});
export type PayoutControlsView = z.infer<typeof payoutControlsViewSchema>;
