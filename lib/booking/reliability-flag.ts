import * as z from "zod";

const reliabilityContextSchema = z.object({ cleared: z.boolean().optional() });

/** True when a class-reliability SystemEvent is an ops clear; any other context reads as a flag still applied. */
export function isReliabilityClear(context: unknown): boolean {
  const parsed = reliabilityContextSchema.safeParse(context);
  return parsed.success && parsed.data.cleared === true;
}
