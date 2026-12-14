/**
 * The seven stored payout statuses as the five states an operator acts on.
 * The Payouts list filters by group; a row still shows its stored status.
 * Client-safe: no Prisma client.
 */

import { PayoutStatus } from "@prisma/client";

export const PAYOUT_STATUS_GROUPS = [
  "awaiting",
  "scheduled",
  "in-flight",
  "failed",
  "paid",
] as const;
export type PayoutStatusGroup = (typeof PAYOUT_STATUS_GROUPS)[number];

export const PAYOUT_GROUP_STATUSES: Record<
  PayoutStatusGroup,
  readonly PayoutStatus[]
> = {
  awaiting: [PayoutStatus.PENDING],
  scheduled: [PayoutStatus.APPROVED],
  "in-flight": [PayoutStatus.PROCESSING],
  failed: [PayoutStatus.FAILED, PayoutStatus.CANCELLED, PayoutStatus.REVERSED],
  paid: [PayoutStatus.COMPLETED],
};

export const PAYOUT_GROUP_LABEL: Record<PayoutStatusGroup, string> = {
  awaiting: "Awaiting approval",
  scheduled: "Scheduled",
  "in-flight": "In flight",
  failed: "Failed or returned",
  paid: "Paid",
};

/** The list opens on the payouts waiting for approval, the set the Payouts badge counts. */
export const DEFAULT_PAYOUT_GROUP: PayoutStatusGroup = "awaiting";

export const PAID_PAYOUT_GROUP: PayoutStatusGroup = "paid";
