import { z } from "zod";

const figure = z.object({
  count: z.number().int().nonnegative(),
  amountPaise: z.number().int().nonnegative(),
});

/** Home's "Today" line: money moved since the start of the IST day. Client-safe. */
export const todayMoneySchema = z.object({
  /** The instant the IST day began. */
  since: z.string(),
  captured: figure,
  refunded: figure,
  disputesOpened: z.number().int().nonnegative(),
  payoutsSent: figure,
});
export type TodayMoney = z.infer<typeof todayMoneySchema>;
