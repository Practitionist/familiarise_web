import { z } from "zod";

import {
  EVENT_REFUND_WINDOW_HOURS_DEFAULT,
  EVENT_REFUND_WINDOW_HOURS_MAX,
} from "@/lib/payments/operations/cancellation-policy";

/**
 * The host's free-cancellation window on a webinar plan, in whole hours from
 * 24 to 168; null clears it back to the default. A class seat has no window.
 */
export const refundWindowHoursSchema = z
  .number()
  .int()
  .min(EVENT_REFUND_WINDOW_HOURS_DEFAULT)
  .max(EVENT_REFUND_WINDOW_HOURS_MAX)
  .nullable()
  .optional();
