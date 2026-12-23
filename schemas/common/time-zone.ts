import { z } from "zod";

import { isValidTimeZone } from "@/lib/time/viewer-zone";

/** The one rule for a time zone someone sends to be stored: an IANA name, never a bare offset, which has no clock changes. */
export const timeZoneSchema = z
  .string()
  .trim()
  .max(64, "Choose a valid time zone")
  .refine((zone) => isValidTimeZone(zone) && !/^[+-]/.test(zone), {
    message: "Choose a valid time zone",
  });
