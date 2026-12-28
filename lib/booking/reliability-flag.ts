import { z } from "zod";

const reliabilityContextSchema = z.object({
  cleared: z.boolean().optional(),
  applied: z.boolean().optional(),
});

/** True when a class-reliability SystemEvent is an ops clear; any other context reads as a flag still applied. */
export function isReliabilityClear(context: unknown): boolean {
  const parsed = reliabilityContextSchema.safeParse(context);
  return parsed.success && parsed.data.cleared === true;
}

/** True when an operator applied the flag by hand, so only an operator clears it. */
export function isOperatorFlag(context: unknown): boolean {
  const parsed = reliabilityContextSchema.safeParse(context);
  return parsed.success && parsed.data.applied === true;
}
