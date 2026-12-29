/**
 * The query each money list accepts and the `where` it filters by, shared by a
 * list page, its CSV export and the Home figure that links to it. Pure: no
 * Prisma client.
 */

import {
  PaymentStatus,
  PayoutStatus,
  RefundStatus,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import {
  notOrgFundedLegsWhere,
  orgFundedLegsWhere,
} from "@/lib/payments/org-funded";
import { NO_ROW_ID, searchId } from "@/schemas/common/id";

import {
  DISPUTE_STATE_STATUSES,
  DISPUTE_VIEWS,
  OPEN_DISPUTES_VIEW,
  RESPONSE_DUE_SOON_DAYS,
  type DisputeView,
} from "./dispute-states";
import {
  istDayRange,
  listDateRangeShape,
  type InstantRange,
} from "./list-date-range";
import { PAYMENT_TYPES, type PaymentType } from "./money-list-schemas";
import { disputeSearch, paymentSearch } from "./money-search";
import {
  OPEN_DISPUTE_WHERE,
  RESPONSE_DUE_DISPUTE_STATUSES,
} from "./queue-predicates";

const search = z.string().trim().max(200).optional();
const csvFormat = z.enum(["csv"]).optional();

// ── Which day a row belongs to ──────────────────────────────────────────

/** A payment's day is the day it was captured; one with no capture time, the day it was created. */
export const paymentDayWhere = (day: InstantRange) =>
  ({
    OR: [{ capturedAt: day }, { capturedAt: null, createdAt: day }],
  }) satisfies Prisma.PaymentWhereInput;

/** A refund carries no completion time, so its day is the day it was created. */
export const refundDayWhere = (day: InstantRange) =>
  ({ createdAt: day }) satisfies Prisma.RefundWhereInput;

/** A dispute's day is the day it was opened. */
export const disputeDayWhere = (day: InstantRange) =>
  ({ createdAt: day }) satisfies Prisma.DisputeWhereInput;

/** A paid payout's day is the day it was paid. */
export const paidPayoutDayWhere = (day: InstantRange) =>
  ({
    status: PayoutStatus.COMPLETED,
    processedAt: day,
  }) satisfies Prisma.ExpertPayoutWhereInput;

const payoutStatusIs = (statuses: readonly PayoutStatus[]) =>
  statuses.length === 1 ? statuses[0] : { in: [...statuses] };

/**
 * The status and day half of the payouts list's `where`. A payout that is not
 * paid has no paid time, so its day is the day it was created.
 */
export function payoutStatusDayWhere(query: {
  /** Absent lists every status. */
  statuses?: readonly PayoutStatus[];
  from?: string;
  to?: string;
}): Prisma.ExpertPayoutWhereInput {
  const day = istDayRange(query);
  const { statuses } = query;
  if (!day) return statuses ? { status: payoutStatusIs(statuses) } : {};
  const paid = paidPayoutDayWhere(day);
  if (!statuses) {
    return {
      OR: [paid, { status: { not: PayoutStatus.COMPLETED }, createdAt: day }],
    };
  }
  const unpaid = statuses.filter((s) => s !== PayoutStatus.COMPLETED);
  if (unpaid.length === 0) return paid;
  const unpaidOnDay = { status: payoutStatusIs(unpaid), createdAt: day };
  return unpaid.length === statuses.length
    ? unpaidOnDay
    : { OR: [paid, unpaidOnDay] };
}

// ── Payments ────────────────────────────────────────────────────────────

export const paymentListQuerySchema = z.object({
  status: z.nativeEnum(PaymentStatus).optional(),
  type: z.enum(PAYMENT_TYPES).optional(),
  search,
  orgId: z.string().trim().max(128).optional(),
  format: csvFormat,
  ...listDateRangeShape,
});
export type PaymentListQuery = z.infer<typeof paymentListQuerySchema>;

const MENTORSHIP_BOOKING = {
  appointment: { appointmentType: "MENTORSHIP" },
} satisfies Prisma.PaymentWhereInput;
const OWN_MONEY = notOrgFundedLegsWhere();

/** The payment's legs say whose money paid; the booking's kind says whether it bought a mentorship. */
const PAYMENT_TYPE_WHERE: Record<PaymentType, Prisma.PaymentWhereInput> = {
  org_funded: orgFundedLegsWhere(),
  mentorship: { ...OWN_MONEY, ...MENTORSHIP_BOOKING },
  one_off: { ...OWN_MONEY, NOT: MENTORSHIP_BOOKING },
};

/** The organisation an `orgId` filter names; text that is not an id names the id no row holds. */
const orgIdOf = (orgId: string): string => searchId(orgId) ?? NO_ROW_ID;

export interface ListWhere<Where> {
  where: Where;
  /** The search matched by fragment, which scans: the caller caps its count. */
  partial: boolean;
}

export function paymentListWhere(
  query: PaymentListQuery,
): ListWhere<Prisma.PaymentWhereInput> {
  const found = query.search ? paymentSearch(query.search) : null;
  const day = istDayRange(query);
  return {
    where: {
      ...(query.status ? { paymentStatus: query.status } : {}),
      ...(query.type ? PAYMENT_TYPE_WHERE[query.type] : {}),
      // A support drill into one tenant's payments.
      ...(query.orgId ? { organizationId: orgIdOf(query.orgId) } : {}),
      ...(day ? paymentDayWhere(day) : {}),
      ...(found ? { AND: [found.where] } : {}),
    },
    partial: found?.partial ?? false,
  };
}

// ── Refunds ─────────────────────────────────────────────────────────────

/** The status and day half of the refunds list's `where`; its search stays with the route. */
export function refundStatusDayWhere(query: {
  status?: RefundStatus;
  from?: string;
  to?: string;
}): Prisma.RefundWhereInput {
  const day = istDayRange(query);
  return {
    ...(query.status ? { status: query.status } : {}),
    ...(day ? refundDayWhere(day) : {}),
  };
}

// ── Disputes ────────────────────────────────────────────────────────────

export const disputeListQuerySchema = z.object({
  /** Absent lists every dispute. */
  state: z.enum(DISPUTE_VIEWS).optional(),
  search,
  orgId: z.string().trim().max(128).optional(),
  format: csvFormat,
  ...listDateRangeShape,
});
export type DisputeListQuery = z.infer<typeof disputeListQuerySchema>;

/**
 * How a dispute list is ordered: `deadline` is response deadline, soonest
 * first; `newest` is opened date; `split` puts every dispute waiting on a
 * response first, by deadline, and the rest after, newest first.
 */
export type DisputeOrder = "deadline" | "newest" | "split";

const DISPUTE_ORDER: Record<DisputeView, DisputeOrder> = {
  [OPEN_DISPUTES_VIEW]: "split",
  needs_response: "deadline",
  under_review: "newest",
  won: "newest",
  lost: "newest",
  closed: "newest",
};

const disputeStateWhere = (view: DisputeView): Prisma.DisputeWhereInput =>
  view === OPEN_DISPUTES_VIEW
    ? OPEN_DISPUTE_WHERE
    : { status: { in: [...DISPUTE_STATE_STATUSES[view]] } };

export function disputeListWhere(
  query: DisputeListQuery,
  /** False for a viewer who is not sent payer emails: an email then matches nothing. */
  options: { email: boolean },
): ListWhere<Prisma.DisputeWhereInput> & { order: DisputeOrder } {
  const found = query.search ? disputeSearch(query.search, options) : null;
  const day = istDayRange(query);
  const organizationId = query.orgId ? orgIdOf(query.orgId) : null;
  return {
    where: {
      ...(query.state ? disputeStateWhere(query.state) : {}),
      // Its members' bookings, and the money it paid us itself.
      ...(organizationId
        ? { OR: [{ organizationId }, { payment: { is: { organizationId } } }] }
        : {}),
      ...(day ? disputeDayWhere(day) : {}),
      ...(found ? { AND: [found.where] } : {}),
    },
    partial: found?.partial ?? false,
    order: query.state ? DISPUTE_ORDER[query.state] : "split",
  };
}

/** Disputes waiting on a response that is overdue or due within seven days: the list's summary line. */
export function disputesDueThisWeekWhere(now: Date): Prisma.DisputeWhereInput {
  return {
    status: { in: RESPONSE_DUE_DISPUTE_STATUSES },
    dueAt: {
      lte: new Date(
        now.getTime() + RESPONSE_DUE_SOON_DAYS * 24 * 60 * 60 * 1000,
      ),
    },
  };
}
