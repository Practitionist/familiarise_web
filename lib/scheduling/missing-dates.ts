/** What an automatic search of a class answers when some dates have no time: the plan it found, and the dates left. */
import { z } from "zod";

const missingClassDateSchema = z.object({
  /** Where the class would usually meet. */
  startsAt: z.string().datetime(),
  /** Booked, outside the host's open hours, or not open to a co-host. */
  reason: z.enum(["taken", "closed", "cohost"]),
  /** Up to three other starts, in time order; one of each date can be saved together. */
  free: z.array(z.string().datetime()),
});

export const shortClassPlanSchema = z.object({
  /** The starts the search found. */
  placedStarts: z.array(z.string().datetime()),
  missingDates: z.array(missingClassDateSchema),
});

export type MissingClassDate = z.infer<typeof missingClassDateSchema>;
export type ShortClassPlan = z.infer<typeof shortClassPlanSchema>;
