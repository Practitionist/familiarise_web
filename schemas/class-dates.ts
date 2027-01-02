import { z } from "zod";

import { MOVES_SHOWN } from "@/lib/booking/session-moves";

/** The new start times a host gives a sold class. A notice lists at most this many dates, and it must name every one. */
export const AddClassDatesSchema = z.object({
  starts: z.array(z.string().datetime()).min(1).max(MOVES_SHOWN),
});
