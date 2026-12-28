/**
 * The expert payout list both back-office trees read through
 * `GET /api/admin/payouts`: one page of it, or the whole filtered list for a
 * CSV export. Call after the route's surface gate.
 */

import {
  GatewayPayoutStatus,
  PaymentGateway,
  PayoutHoldGate,
  PayoutMethod,
  PayoutStatus,
  Prisma,
} from "@prisma/client";

import { CSV_EXPORT_ROW_CAP } from "@/lib/backoffice/csv-export";
import { payoutStatusDayWhere } from "@/lib/backoffice/money-list-filters";
import { payoutSearchWhere } from "@/lib/backoffice/money-search";
import {
  PAYOUT_GROUP_STATUSES,
  type PayoutStatusGroup,
} from "@/lib/backoffice/payout-status-groups";
import { PARKED_PAYOUT_WHERE } from "@/lib/payments/payouts/shared-lifecycle";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";
import { NO_ROW_ID, searchId } from "@/schemas/common/id";

export type OperatorPayoutFilters = {
  status?: PayoutStatus | null;
  /** What an operator acts on; ignored when `status` is set. */
  group?: PayoutStatusGroup | null;
  /** 'INSTANT' narrows to instant payouts. */
  kind?: "INSTANT" | null;
  search?: string | null;
  /** India days, both inclusive (`payoutStatusDayWhere`). */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
  /** Only payouts whose earnings came from this organisation's payments. */
  orgId?: string | null;
  /** Only payouts parked for a person: PROCESSING with `needsReconciliationAt` set. */
  needsReconciliation?: boolean;
};

export type OperatorPayout = {
  id: string;
  expertProfileId: string;
  expertUserId: string;
  expertName: string;
  expertEmail: string;
  amountPaise: number;
  currency: string;
  status: PayoutStatus;
  method: PayoutMethod;
  provider: PaymentGateway;
  batchId: string | null;
  isInstant: boolean;
  earningsCount: number;
  approvedAt: Date | null;
  approvedBy: string | null;
  processedAt: Date | null;
  failureReason: string | null;
  /** The bank's reference for a paid transfer; null until the gateway reports it. */
  gatewayUtr: string | null;
  createdAt: Date;
  /** The MSME statutory pay-by date; null for a vendor that is not MSME. */
  mustPayByAt: Date | null;
  /** Every reason a person has to approve it, as recorded when it was made. */
  holdGates: PayoutHoldGate[];
  /** An admin paused this expert's payouts, so none is approved or sent. */
  expertPausedAt: Date | null;
  /** Set while the payout may have been sent and only a person can settle it. */
  needsReconciliationAt: Date | null;
  /** When its latest request to the gateway started. */
  sendStartedAt: Date | null;
  /** What the gateway itself last reported; null until it answers. */
  gatewayStatus: GatewayPayoutStatus | null;
};

export type OperatorPayoutResult = {
  payouts: OperatorPayout[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
};

/** A whole number within bounds; anything else is the fallback. */
function sanitizePagination(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function statusesOf(
  filters: OperatorPayoutFilters,
): readonly PayoutStatus[] | undefined {
  if (filters.status) return [filters.status];
  return filters.group ? PAYOUT_GROUP_STATUSES[filters.group] : undefined;
}

/**
 * The payout list's `where`. The Payouts badge counts
 * `{ status: "PENDING" }`, which is also the list's default view.
 */
export function payoutListWhere(
  filters: OperatorPayoutFilters,
): Prisma.ExpertPayoutWhereInput {
  const search = filters.search?.trim();
  // ANDed, not spread: a parked payout has its own status, which must narrow a chosen status or group, not replace it.
  const and: Prisma.ExpertPayoutWhereInput[] = [
    ...(filters.needsReconciliation ? [PARKED_PAYOUT_WHERE] : []),
    ...(search ? [payoutSearchWhere(search)] : []),
  ];
  return {
    ...payoutStatusDayWhere({
      statuses: statusesOf(filters),
      from: filters.from,
      to: filters.to,
    }),
    ...(filters.kind ? { isInstant: true } : {}),
    ...(filters.orgId
      ? {
          earnings: {
            some: {
              payment: {
                is: {
                  // Text that is not an id names the id no row holds.
                  organizationId: searchId(filters.orgId.trim()) ?? NO_ROW_ID,
                },
              },
            },
          },
        }
      : {}),
    ...(and.length > 0 ? { AND: and } : {}),
  };
}

/** The one joined read behind a list page and its CSV export. */
const readPayouts = (
  where: Prisma.ExpertPayoutWhereInput,
  range: { skip?: number; take: number },
) =>
  prisma.expertPayout.findMany({
    relationLoadStrategy: "join",
    where,
    include: {
      expertProfile: {
        select: {
          id: true,
          userId: true,
          payoutsPausedAt: true,
          user: { select: { name: true, email: true } },
        },
      },
      // A count, not every earning id, rides the joined read.
      _count: { select: { earnings: true } },
    },
    // The soonest MSME pay-by date first (payouts with none last), then newest.
    orderBy: [
      { mustPayByAt: { sort: "asc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "asc" },
    ],
    ...range,
  });

type PayoutRow = Awaited<ReturnType<typeof readPayouts>>[number];

/** Field by field, so the body is the allowlist whatever the row carries. */
function toOperatorPayout(p: PayoutRow): OperatorPayout {
  return {
    id: p.id,
    expertProfileId: p.expertProfileId,
    expertUserId: p.expertProfile.userId,
    expertName: p.expertProfile.user.name || "Unknown",
    expertEmail: p.expertProfile.user.email,
    // Paise arrive as numbers; the payload type still says bigint.
    amountPaise: Number(p.amountPaise),
    currency: SETTLEMENT_CURRENCY,
    status: p.status,
    method: p.method,
    provider: p.provider,
    batchId: p.batchId,
    isInstant: p.isInstant,
    earningsCount: p._count.earnings,
    approvedAt: p.approvedAt,
    approvedBy: p.approvedBy,
    processedAt: p.processedAt,
    failureReason: p.failureReason,
    gatewayUtr: p.gatewayUtr,
    createdAt: p.createdAt,
    mustPayByAt: p.mustPayByAt,
    holdGates: p.holdGates,
    expertPausedAt: p.expertProfile.payoutsPausedAt,
    needsReconciliationAt: p.needsReconciliationAt,
    sendStartedAt: p.sendStartedAt,
    gatewayStatus: p.gatewayStatus,
  };
}

export async function getOperatorPayouts(
  filters: OperatorPayoutFilters = {},
): Promise<OperatorPayoutResult> {
  const limit = sanitizePagination(filters.limit, 50, 1, 200);
  const offset = sanitizePagination(
    filters.offset,
    0,
    0,
    Number.MAX_SAFE_INTEGER,
  );

  const where = payoutListWhere(filters);

  const [payouts, total] = await Promise.all([
    readPayouts(where, { take: limit, skip: offset }),
    prisma.expertPayout.count({ where }),
  ]);

  return {
    payouts: payouts.map(toOperatorPayout),
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total,
    },
  };
}

/**
 * The whole filtered list in the list's own order, for a CSV export: one row
 * past the cap, so the export can say it is incomplete.
 */
export async function exportOperatorPayouts(
  filters: OperatorPayoutFilters,
): Promise<OperatorPayout[]> {
  const rows = await readPayouts(payoutListWhere(filters), {
    take: CSV_EXPORT_ROW_CAP + 1,
  });
  return rows.map(toOperatorPayout);
}
