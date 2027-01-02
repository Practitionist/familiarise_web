/** The body of `GET /api/admin/payouts/[id]`, shared by the route and the Payout page. Client-safe: no Prisma. */

import {
  GatewayPayoutStatus,
  PayoutHoldGate,
  PayoutStatus,
} from "@prisma/client";
import { z } from "zod";

import { bookingRefSchema } from "./money-list-schemas";

const at = z.string().nullable();

export const payoutDetailSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(PayoutStatus),
  /** Paise: the earnings in it, net of refunds, before tax and before anything the expert owes. */
  amountPaise: z.number(),
  /** What the expert owed us that this payout pays back. */
  recoveredPaise: z.number(),
  tdsPaise: z.number(),
  /** Tax held back too much earlier, given back in this payout. */
  tdsCreditPaise: z.number(),
  /** What the first send asked the bank to pay; null until then, when the tax is not worked out. */
  sentPaise: z.number().nullable(),
  isInstant: z.boolean(),
  holdGates: z.array(z.nativeEnum(PayoutHoldGate)),
  /** Today's limits, not the ones in force when the payout was made. */
  autoApproveLimitPaise: z.number(),
  perPayoutCapPaise: z.number().nullable(),
  payoutsStopped: z.boolean(),
  /** The day's limits an approved payout would pass if it went now, each with what the day has sent toward it. */
  dailyCaps: z.array(
    z.object({
      cap: z.enum(["PLATFORM_DAILY_CAP", "EXPERT_DAILY_CAP"]),
      limitPaise: z.number(),
      sentTodayPaise: z.number(),
    }),
  ),
  /** When an admin let it go over the day's limits, and who. */
  dailyCapBypassedAt: at,
  dailyCapBypassedBy: z.string().nullable(),
  mustPayByAt: at,
  createdAt: z.string(),
  approvedAt: at,
  /** Null when the system approved it. */
  approvedBy: z.string().nullable(),
  processedAt: at,
  failedAt: at,
  failureReason: z.string().nullable(),
  gatewayUtr: z.string().nullable(),
  /** Earnings it released still wait for another payout. */
  moneyWaiting: z.boolean(),
  gatewayPayoutId: z.string().nullable(),
  gatewayStatus: z.nativeEnum(GatewayPayoutStatus).nullable(),
  sendStartedAt: at,
  needsReconciliationAt: at,
  account: z
    .object({
      bankName: z.string().nullable(),
      last4: z.string().nullable(),
      upiId: z.string().nullable(),
      /** False once the expert uses another account. */
      isCurrent: z.boolean(),
      /** When the account last changed; null when no change is recorded. */
      changedAt: at,
      frozenAt: at,
    })
    .nullable(),
  /** Null for a viewer who does not decide payouts. */
  names: z
    .object({ atBank: z.string().nullable(), onPan: z.string().nullable() })
    .nullable(),
  expert: z.object({
    profileId: z.string(),
    userId: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    pausedAt: at,
    paidBefore: z.number().int().nonnegative(),
    largestBeforePaise: z.number().nullable(),
  }),
  earnings: z.array(
    z.object({
      id: z.string(),
      paymentId: z.string(),
      paidAt: z.string(),
      buyer: z.string().nullable(),
      booking: bookingRefSchema.nullable(),
      productTitle: z.string().nullable(),
      netPaise: z.number(),
    }),
  ),
  earningsTotal: z.number().int().nonnegative(),
});
export type PayoutDetail = z.infer<typeof payoutDetailSchema>;
