import { z } from "zod";

/** How affected people can be told of a breach. */
export const BREACH_NOTICE_CHANNELS = ["EMAIL", "IN_APP", "SMS"] as const;
export type BreachNoticeChannel = (typeof BREACH_NOTICE_CHANNELS)[number];

export const BREACH_NOTICE_CHANNEL_LABEL: Record<BreachNoticeChannel, string> =
  {
    EMAIL: "Email",
    IN_APP: "In-app notice",
    SMS: "SMS",
  };

/** One notification step of a breach: the Board's or the affected people's. */
export const breachNoticeShape = {
  step: z.enum(["board", "people"]),
  /** When the notice was given, not when it is being recorded. */
  notifiedAt: z.string().datetime({ offset: true }),
  dpbReference: z.string().trim().min(1).max(200).optional(),
  channel: z.enum(BREACH_NOTICE_CHANNELS).optional(),
  note: z.string().trim().max(5000).optional(),
};
