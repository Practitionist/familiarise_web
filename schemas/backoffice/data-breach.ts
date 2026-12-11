import * as z from "zod";
import { idSchema } from "@/schemas/common/id";

/** How affected people can be told of a breach. */
export const BREACH_NOTICE_CHANNELS = ["EMAIL", "IN_APP", "SMS"] as const;
export type BreachNoticeChannel = (typeof BREACH_NOTICE_CHANNELS)[number];

export const BREACH_NOTICE_CHANNEL_LABEL: Record<BreachNoticeChannel, string> =
  {
    EMAIL: "Email",
    IN_APP: "In-app notice",
    SMS: "SMS",
  };

/**
 * The three duties a breach carries, each recorded once: the Board's first
 * notice, the Board's detailed report (due within 72 hours of awareness) and
 * the notice to the affected people.
 */
export const BREACH_STEPS = ["board-notice", "board-report", "people"] as const;
export type BreachStep = (typeof BREACH_STEPS)[number];

/** A time may run this far ahead of the server clock and still be "now". */
export const BREACH_CLOCK_SKEW_MS = 5 * 60 * 1000;

const instant = z.string().datetime({ offset: true });

/** A new breach: who is affected, what happened, and when the team became aware. */
export const breachIntakeSchema = z.object({
  affectedUserIds: z.array(idSchema).min(1),
  rootCause: z.string().trim().min(1).max(5000),
  /** When the team became aware, not when the breach is being logged. */
  detectedAt: instant,
});

/** One step of a breach, recorded with the time it was done. */
export const breachStepShape = {
  step: z.enum(BREACH_STEPS),
  /** When the notice or report was given, not when it is being recorded. */
  notifiedAt: instant,
  dpbReference: z.string().trim().min(1).max(200).optional(),
  channel: z.enum(BREACH_NOTICE_CHANNELS).optional(),
  note: z.string().trim().max(5000).optional(),
};
