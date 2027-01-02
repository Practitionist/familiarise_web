import { z } from "zod";

const id = z.string().min(1).max(128);

/** Lets a member off an extra charge they have not paid, as the case form sends it and the case action route parses it. */
export const WaiveChargeSchema = z.strictObject({
  action: z.literal("WAIVE_CHARGE"),
  clientActionId: id,
  expectedUpdatedAt: z.string().datetime(),
  overageEventId: id,
  /** The charge as the operator saw it; another figure is refused. */
  expectedPaise: z.number().int().positive().safe(),
  reason: z.string().trim().min(1).max(10_000),
});
