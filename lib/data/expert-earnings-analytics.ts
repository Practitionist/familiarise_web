import "server-only";

import {
  istMonthKey,
  istMonthKeys,
  istMonthStart,
} from "@/lib/compliance/ist-period";
import { Prisma, type EarningStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import {
  getExpertEarningsSummary,
  getExpertEarnings,
  checkPayoutEligibility,
} from "@/lib/payments/payouts";
import {
  getExpertPayouts,
  nextBatchTakesPaise,
  type ExpertPayoutRow,
} from "@/lib/payments/payouts/payout-service";
import {
  isPracticePayment,
  practicePaymentWhere,
  realPaymentSql,
  realPaymentWhere,
} from "@/lib/payments/go-live";
import { isSponsoredPayment } from "@/lib/appointments/payment-display";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import {
  LISTED_EARNINGS,
  bucketOf,
  payoutNet,
  sanitizePayoutFailure,
  sumEarningBuckets,
  type BucketSums,
  type EarningBucket,
  shownToExpert,
} from "@/lib/dashboard/earnings-state";
import { earlierAccountOf } from "@/lib/dashboard/payout-failure-words";
import { sumPaise } from "@/lib/payments/utils/money";
import {
  clawbackRecoveredByPayout,
  RECOVERY_RELEASING_STATUSES,
} from "@/lib/payments/payouts/clawback-recovery";
import { readPayoutControls } from "@/lib/payments/payouts/payout-controls";
import { readExpertDebt } from "@/lib/data/expert-debt";
import { payoutFailureLines } from "@/lib/data/payout-failure-lines";

export interface MonthlyEarning {
  /** Calendar month bucket, "YYYY-MM". */
  month: string;
  /** Sum of expertSharePaise accrued in the month. */
  totalPaise: number;
  /** Number of earning records (≈ paid sessions) in the month. */
  count: number;
}

/**
 * Trailing per-month earnings buckets for the expert analytics chart.
 * Aggregates ALL rows in the window (not the paginated history slice —
 * a `limit`-truncated reduce would undercount every month but the newest).
 * Empty months are zero-filled so the chart never has gaps.
 *
 * `organizationId` is an OPTIONAL view-scope filter (#org-appts #1024):
 * omitted (`undefined`) = no filter, identical to pre-#1024 behavior, for
 * any caller outside the earnings-view path. `null` scopes to personal
 * (B2C) earnings; a string scopes to that org's earnings.
 */
export async function getExpertMonthlyEarnings(
  expertProfileId: string,
  months = 6,
  organizationId?: string | null,
): Promise<MonthlyEarning[]> {
  // IST calendar months from one clock read, so the buckets and the query window agree.
  const monthKeys = istMonthKeys(new Date(), months);
  const since = istMonthStart(monthKeys[0]);
  const rows = await prisma.expertEarnings.findMany({
    where: {
      expertProfileId,
      createdAt: { gte: since },
      payment: {
        ...realPaymentWhere(),
        ...(organizationId !== undefined ? { organizationId } : {}),
      },
    },
    select: { createdAt: true, expertSharePaise: true },
  });

  const buckets = new Map<string, { totalPaise: number; count: number }>();
  for (const key of monthKeys) buckets.set(key, { totalPaise: 0, count: 0 });
  for (const row of rows) {
    const bucket = buckets.get(istMonthKey(row.createdAt));
    if (!bucket) continue;
    // expertSharePaise is BigInt — convert before JSON serialization.
    // BigInt fallback keeps the ?? branch type-consistent (0n literal needs
    // ES2020 target, which this tsconfig doesn't set).
    bucket.totalPaise += Number(row.expertSharePaise ?? BigInt(0));
    bucket.count += 1;
  }

  return Array.from(buckets, ([month, v]) => ({ month, ...v }));
}

export interface ExpertEarningsPayloadOptions {
  status?: EarningStatus;
  limit?: number;
  offset?: number;
  includeMonthly?: boolean;
  /**
   * #org-appts (#1024) — VIEW scope. `null` (default, including when the
   * key is omitted entirely) = personal/B2C-only, matching the personal
   * dashboard's Earnings view. A string scopes to that org's earnings.
   * `undefined` means "no filter" (admin `?orgScope=all`) — passed
   * explicitly, since an omitted key defaults to personal instead.
   */
  organizationId?: string | null;
  /** The expert's pause, when the caller has already read the profile; read here otherwise. */
  known?: { payoutsPausedAt: Date | null };
}

type EarningRecord = Awaited<
  ReturnType<typeof getExpertEarnings>
>["earnings"][number];

/** One earning as the page reads it: the row, its plan title and its sponsor. */
export type ExpertEarningRow = Omit<EarningRecord, "payment"> & {
  title: string | null;
  sponsorOrgName: string | null;
  /** Paid before the go-live moment: shown, never paid out. */
  practice: boolean;
  payment: Omit<
    EarningRecord["payment"],
    "attributionSource" | "platformFeeBps" | "capturedAt"
  > & {
    attributionSource?: EarningRecord["payment"]["attributionSource"];
    platformFeeBps?: EarningRecord["payment"]["platformFeeBps"];
  };
};

import {
  readActiveFeeSchedule,
  type ActiveFeeSchedule,
} from "@/lib/payments/pricing/platform-fee";

export interface ExpertFeeWaiverStatus {
  sessionsRemaining: number;
  expiresAt: Date;
  grants: Array<{ sessionsRemaining: number; expiresAt: Date }>;
}

export interface ExpertTdsRecordRow {
  id: string;
  financialYear: string;
  quarter: number;
  cumulativeAmountCreditedPaise: number;
  tdsAmountPaise: number;
  tdsRateBps: number;
  tdsSection: string | null;
  payoutId: string | null;
  isReversal: boolean;
  isReportedInForm26Q: boolean;
  form26QFilingDate: Date | null;
  challanNumber: string | null;
  certificateNumber: string | null;
  ackNumber: string | null;
  createdAt: Date;
}

export interface AttributionBreakdown {
  ownLinkPaise: number;
  marketplacePaise: number;
  ownLinkCount: number;
  marketplaceCount: number;
}

export interface RepeatLearnerStats {
  repeatLearners: number;
  totalLearners: number;
  repeatLearnerRate: number | null;
}

export type { ActiveFeeSchedule, ExpertPayoutRow };

export type ExpertEarningsPayload = Awaited<
  ReturnType<typeof buildExpertEarningsPayload>
>;

function planTitle(a: EarningRecord["payment"]["appointment"]): string | null {
  return (
    a?.consultation?.consultationPlan.title ??
    a?.mentorship?.mentorshipPlan.title ??
    a?.trial?.mentorshipPlan.title ??
    a?.webinar?.webinarPlan.title ??
    a?.class?.classPlan.title ??
    null
  );
}

export function toEarningRow(e: EarningRecord): ExpertEarningRow {
  const { capturedAt, ...payment } = e.payment;
  return {
    ...withSettlementCurrency(e),
    payment: withSettlementCurrency(payment),
    practice: isPracticePayment({ capturedAt, createdAt: payment.createdAt }),
    title: planTitle(e.payment.appointment),
    sponsorOrgName: isSponsoredPayment(e.payment)
      ? (e.payment.organization?.name ?? null)
      : null,
  };
}

/** The raw gateway text can embed provider ids; only plain words leave the server, and the failure facts never do. */
function toPayoutRow(
  p: ExpertPayoutRow,
  recoveredPaise: number,
  failureLine: string | null,
) {
  const {
    failureClass: _class,
    failureCode: _code,
    retriedBy: _retriedBy,
    payoutAccount: _account,
    sentFundAccountId: _fundAccount,
    ...row
  } = p;
  return {
    ...shownToExpert(row),
    failureLine,
    earlierAccount: earlierAccountOf(p),
    // As on the detail page: a released recovery shows none, even if a late completion retook it between the reads.
    recoveredPaise: RECOVERY_RELEASING_STATUSES.includes(p.status)
      ? 0
      : recoveredPaise,
    failureReason: p.failureReason
      ? sanitizePayoutFailure(p.failureReason)
      : null,
  };
}

async function readActiveFeeWaiver(
  expertProfileId: string,
): Promise<ExpertFeeWaiverStatus | null> {
  const now = new Date();
  const waivers = await prisma.expertFeeWaiver.findMany({
    where: {
      expertProfileId,
      sessionsRemaining: { gt: 0 },
      expiresAt: { gt: now },
    },
    orderBy: { expiresAt: "asc" },
    select: { sessionsRemaining: true, expiresAt: true },
  });
  if (waivers.length === 0) return null;
  const sessionsRemaining = waivers.reduce(
    (sum, w) => sum + w.sessionsRemaining,
    0,
  );
  return {
    sessionsRemaining,
    expiresAt: waivers[0].expiresAt,
    grants: waivers,
  };
}

/** The expert's TDS records, newest period first: every year, or one financial year. */
export async function readExpertTdsRecords(
  expertProfileId: string,
  financialYear?: string,
): Promise<ExpertTdsRecordRow[]> {
  const rows = await prisma.tDSRecord.findMany({
    where: { expertProfileId: expertProfileId, financialYear },
    orderBy: [
      { financialYear: "desc" },
      { quarter: "desc" },
      { createdAt: "desc" },
    ],
    select: {
      id: true,
      financialYear: true,
      quarter: true,
      cumulativeAmountCreditedPaise: true,
      tdsAmountPaise: true,
      tdsRateBps: true,
      tdsSection: true,
      payoutId: true,
      isReversal: true,
      isReportedInForm26Q: true,
      form26QFilingDate: true,
      challanNumber: true,
      certificateNumber: true,
      ackNumber: true,
      createdAt: true,
    },
  });
  return rows.map((r) => ({
    ...r,
    cumulativeAmountCreditedPaise: sumPaise(r.cumulativeAmountCreditedPaise),
    tdsAmountPaise: sumPaise(r.tdsAmountPaise),
  }));
}

const attributionRowSchema = z.object({
  ownLinkPaise: z.bigint(),
  marketplacePaise: z.bigint(),
  ownLinkCount: z.bigint(),
  marketplaceCount: z.bigint(),
  repeatLearners: z.bigint(),
  totalLearners: z.bigint(),
});

/**
 * Own link against marketplace, and learners who came back, over every earning
 * that is not refunded. A payment with several earnings counts once, an
 * organisation's payment is never a marketplace one, and only personal payments
 * name a learner. Postgres sums it: a per-row floor over two tables is no `groupBy`.
 */
export async function readAttributionAndRepeatStats(
  expertProfileId: string,
  organizationId: string | null | undefined,
): Promise<{
  attributionBreakdown: AttributionBreakdown;
  repeatLearnerStats: RepeatLearnerStats;
}> {
  let scope = Prisma.empty;
  if (organizationId === null) {
    scope = Prisma.sql`AND p."organizationId" IS NULL`;
  } else if (organizationId !== undefined) {
    scope = Prisma.sql`AND p."organizationId" = ${organizationId}::uuid`;
  }
  const [raw] = await prisma.$queryRaw<unknown[]>`
    WITH earned AS (
      SELECT e."paymentId",
             p."userId",
             GREATEST(e."expertSharePaise" - e."refundedSharePaise", 0) AS "netPaise",
             p."attributionSource" IS NOT DISTINCT FROM 'OWN_LINK'      AS "ownLink",
             p."organizationId" IS NULL                                 AS "personal"
      FROM "ExpertEarnings" e
      JOIN "Payment" p ON p."id" = e."paymentId"
      WHERE e."expertProfileId" = ${expertProfileId}::uuid
        AND e."status" <> 'REFUNDED'
        AND ${realPaymentSql("p")}
        ${scope}
    ), learners AS (
      SELECT COUNT(DISTINCT "paymentId") AS "payments"
      FROM earned
      WHERE "personal"
      GROUP BY "userId"
    )
    SELECT
      COALESCE(SUM("netPaise") FILTER (WHERE "ownLink"), 0)::bigint AS "ownLinkPaise",
      COALESCE(SUM("netPaise") FILTER (WHERE NOT "ownLink" AND "personal"), 0)::bigint
                                                                    AS "marketplacePaise",
      COUNT(DISTINCT "paymentId") FILTER (WHERE "ownLink")          AS "ownLinkCount",
      COUNT(DISTINCT "paymentId") FILTER (WHERE NOT "ownLink" AND "personal")
                                                                    AS "marketplaceCount",
      (SELECT COUNT(*) FROM learners WHERE "payments" >= 2)         AS "repeatLearners",
      (SELECT COUNT(*) FROM learners)                               AS "totalLearners"
    FROM earned
  `;
  const row = attributionRowSchema.parse(raw);
  const repeatLearners = Number(row.repeatLearners);
  const totalLearners = Number(row.totalLearners);

  return {
    attributionBreakdown: {
      ownLinkPaise: sumPaise(row.ownLinkPaise),
      marketplacePaise: sumPaise(row.marketplacePaise),
      ownLinkCount: Number(row.ownLinkCount),
      marketplaceCount: Number(row.marketplaceCount),
    },
    repeatLearnerStats: {
      repeatLearners,
      totalLearners,
      repeatLearnerRate:
        totalLearners > 0
          ? Math.round((repeatLearners / totalLearners) * 100)
          : null,
    },
  };
}

/**
 * The three tile sums and each bucket's row count over the WHOLE account, not
 * the fetched page: one grouped read per status feeds both, so the tiles, the
 * list's counts and the row badges share one bucket map. The Paid-out sum is the
 * shared instrument (payouts batch across scopes), so it is never org-scoped.
 */
async function getExpertBucketTotals(
  expertProfileId: string,
  organizationId: string | null | undefined,
): Promise<{
  sums: BucketSums;
  rowCounts: Record<EarningBucket, number>;
  classPayPending: boolean;
}> {
  const inScope = organizationId !== undefined ? { organizationId } : {};
  const grouped = (payment: Prisma.PaymentWhereInput) =>
    prisma.expertEarnings.groupBy({
      by: ["status"],
      where: {
        expertProfileId,
        ...LISTED_EARNINGS,
        payment: { ...inScope, AND: [payment] },
      },
      _sum: { expertSharePaise: true, refundedSharePaise: true },
      _count: true,
    });
  // The list shows practice rows, so they count as rows; no sum holds their money.
  const practice = practicePaymentWhere();
  const [byStatus, practiceByStatus, paid] = await Promise.all([
    grouped(realPaymentWhere()),
    practice ? grouped(practice) : [],
    // Not `_sum: { netAmountPaise }`: an old completed payout can carry it null, and
    // the row shows amount − tdsAmountPaise for it, so the tile must too. Payout
    // counts are small (one batch a week at most), so the rows are reduced here.
    prisma.expertPayout.findMany({
      where: { expertProfileId, status: "COMPLETED" },
      select: {
        id: true,
        amountPaise: true,
        tdsAmountPaise: true,
        netAmountPaise: true,
      },
    }),
  ]);
  const recovered = await clawbackRecoveredByPayout(
    prisma,
    paid.map((p) => p.id),
  );
  const sums = sumEarningBuckets(
    byStatus.map((g) => ({
      status: g.status,
      holdUntilAt: null,
      expertSharePaise: sumPaise(g._sum.expertSharePaise),
      refundedSharePaise: sumPaise(g._sum.refundedSharePaise),
    })),
    [],
  );
  const paidOut = paid.reduce(
    (acc, p) =>
      acc +
      payoutNet({
        amountPaise: sumPaise(p.amountPaise),
        tdsAmountPaise: sumPaise(p.tdsAmountPaise),
        netAmountPaise:
          p.netAmountPaise === null ? null : sumPaise(p.netAmountPaise),
        recoveredPaise: recovered.get(p.id) ?? 0,
      }),
    0,
  );
  const rowCounts: Record<EarningBucket, number> = {
    AVAILABLE: 0,
    PENDING: 0,
    PAID_OUT: 0,
    REFUNDED: 0,
  };
  for (const g of [...byStatus, ...practiceByStatus]) {
    rowCounts[bucketOf(g.status)] += g._count;
  }
  const waiting = byStatus
    .map((g) => g.status)
    .filter((s) => bucketOf(s) === "PENDING" && s !== "PENDING_TRUST");
  const classPay =
    waiting.length > 0 &&
    (await prisma.expertEarnings.findFirst({
      where: {
        expertProfileId,
        status: { in: waiting },
        payment: {
          ...inScope,
          appointment: { appointmentType: "CLASS" },
          AND: [realPaymentWhere()],
        },
      },
      select: { id: true },
    }));
  return {
    sums: { ...sums, paidOut },
    rowCounts,
    classPayPending: Boolean(classPay),
  };
}

const noAttribution = () => ({
  attributionBreakdown: {
    ownLinkPaise: 0,
    marketplacePaise: 0,
    ownLinkCount: 0,
    marketplaceCount: 0,
  },
  repeatLearnerStats: {
    repeatLearners: 0,
    totalLearners: 0,
    repeatLearnerRate: null,
  },
});

interface EarningsReadPlan {
  status?: EarningStatus;
  limit: number;
  offset: number;
  organizationId: string | null | undefined;
  monthly: boolean;
  feeSchedule: boolean;
  accountExtras: boolean;
  known?: { payoutsPausedAt: Date | null };
}

/**
 * Whether the stop switch or the expert's pause holds every payout, as one fact the page never splits;
 * the cap per payout the batch applies, so the schedule dates each earning as the batch takes it; and
 * what this week's batch takes when the cap leaves part of the balance for later.
 */
async function readPayoutControlFacts(
  expertProfileId: string,
  known: { payoutsPausedAt: Date | null } | undefined,
  readyPaise: number,
): Promise<{
  payoutsPaused: boolean;
  perPayoutCapPaise: number | null;
  nextBatchTakesPaise: number | null;
}> {
  const controls = await readPayoutControls(prisma);
  const pausedAt = known
    ? known.payoutsPausedAt
    : ((
        await prisma.expertProfile.findUnique({
          where: { id: expertProfileId },
          select: { payoutsPausedAt: true },
        })
      )?.payoutsPausedAt ?? null);
  return {
    payoutsPaused: controls.payoutsStopped || pausedAt !== null,
    perPayoutCapPaise: controls.perPayoutCapPaise,
    nextBatchTakesPaise: await nextBatchTakesPaise(
      expertProfileId,
      controls.perPayoutCapPaise,
      readyPaise,
    ),
  };
}

/** Every read the earnings payload can need, each run once. */
async function readEarningsParts(
  expertProfileId: string,
  plan: EarningsReadPlan,
) {
  const { status, limit, offset, organizationId } = plan;
  const [summary, eligibility, history, monthlyEarnings, totals] =
    await Promise.all([
      getExpertEarningsSummary(expertProfileId, organizationId),
      // #org-appts (#1024) — VIEW splits by org-ness; payout eligibility
      // stays whole (shared instrument).
      checkPayoutEligibility(expertProfileId),
      getExpertEarnings(expertProfileId, {
        status,
        limit,
        offset,
        organizationId,
      }),
      plan.monthly
        ? getExpertMonthlyEarnings(expertProfileId, 6, organizationId)
        : Promise.resolve(undefined),
      getExpertBucketTotals(expertProfileId, organizationId),
    ]);

  // #1675 PR-Y — the Paid-out bucket. A plain read after the fan-out, not
  // inside it: PG_POOL_MAX=1 makes one more parallel read a wait, not a win.
  const payouts = await getExpertPayouts(expertProfileId);
  const recovered = await clawbackRecoveredByPayout(
    prisma,
    payouts.map((p) => p.id),
  );
  const feeSchedule = plan.feeSchedule
    ? await readActiveFeeSchedule(prisma)
    : undefined;
  const feeWaiver = plan.accountExtras
    ? await readActiveFeeWaiver(expertProfileId)
    : null;
  const tdsRecords = plan.accountExtras
    ? await readExpertTdsRecords(expertProfileId)
    : [];
  const attribution = plan.monthly
    ? await readAttributionAndRepeatStats(expertProfileId, organizationId)
    : noAttribution();
  const controls = await readPayoutControlFacts(
    expertProfileId,
    plan.known,
    eligibility.readyAmount,
  );
  const failureLines = await payoutFailureLines(
    prisma,
    expertProfileId,
    payouts,
    controls.payoutsPaused,
  );
  // One statement: what the expert owes, for the Summary's line.
  const debt = await readExpertDebt(prisma, expertProfileId);

  return {
    ...controls,
    summary,
    eligibility,
    history,
    monthlyEarnings,
    totals: totals.sums,
    rowCounts: totals.rowCounts,
    classPayPending: totals.classPayPending,
    payouts: payouts.map((p) =>
      toPayoutRow(p, recovered.get(p.id) ?? 0, failureLines.get(p.id) ?? null),
    ),
    owedPaise: debt.owedPaise,
    feeSchedule,
    feeWaiver,
    tdsRecords,
    ...attribution,
  };
}

type EarningsParts = Awaited<ReturnType<typeof readEarningsParts>>;

/** One response body from the parts: `monthly` and `accountExtras` pick its view. */
function shapeEarningsPayload(
  parts: EarningsParts,
  view: {
    limit: number;
    offset: number;
    monthly: boolean;
    accountExtras: boolean;
  },
) {
  const rows = parts.history.earnings.slice(0, view.limit);
  const attribution = view.monthly
    ? {
        attributionBreakdown: parts.attributionBreakdown,
        repeatLearnerStats: parts.repeatLearnerStats,
      }
    : noAttribution();
  return {
    summary: parts.summary,
    eligibility: parts.eligibility,
    earnings: rows.map(toEarningRow),
    payouts: parts.payouts,
    totals: parts.totals,
    /** Every earning in scope by bucket, past the rows returned here. */
    rowCounts: parts.rowCounts,
    /** A class session's pay waits for its hold, on any row of the account. */
    classPayPending: parts.classPayPending,
    feeSchedule: parts.feeSchedule,
    feeWaiver: view.accountExtras ? parts.feeWaiver : null,
    tdsRecords: view.accountExtras ? parts.tdsRecords : [],
    payoutsPaused: parts.payoutsPaused,
    perPayoutCapPaise: parts.perPayoutCapPaise,
    nextBatchTakesPaise: parts.nextBatchTakesPaise,
    /** What the expert owes the platform; the Summary shows one line while it is above 0. */
    owedPaise: parts.owedPaise,
    ...attribution,
    pagination: {
      total: parts.history.total,
      limit: view.limit,
      offset: view.offset,
      hasMore: view.offset + view.limit < parts.history.total,
    },
    ...(view.monthly && parts.monthlyEarnings
      ? { monthlyEarnings: parts.monthlyEarnings }
      : {}),
  };
}

/**
 * Single assembler for the GET /api/expert/earnings response body,
 * shared by the route handler so the client refetch and the page seed below
 * can never drift apart.
 */
export async function buildExpertEarningsPayload(
  expertProfileId: string,
  options: ExpertEarningsPayloadOptions = {},
) {
  const { status, limit = 20, offset = 0, includeMonthly = false } = options;
  // Explicit key check (not a destructuring default): an admin's
  // `?orgScope=all` resolves to organizationId === undefined (no filter),
  // which a destructuring default would silently collapse back to `null`
  // (personal). Omitting the key entirely still defaults to personal —
  // #org-appts (#1024): VIEW splits by org-ness; payout eligibility stays
  // whole (shared instrument), so it's never scoped below.
  const organizationId: string | null | undefined =
    "organizationId" in options ? options.organizationId : null;
  const hasExplicitScope = "organizationId" in options;
  const accountExtras = !includeMonthly && hasExplicitScope;
  const parts = await readEarningsParts(expertProfileId, {
    status,
    limit,
    offset,
    organizationId,
    monthly: includeMonthly,
    feeSchedule: hasExplicitScope || includeMonthly,
    accountExtras,
    known: options.known,
  });
  return shapeEarningsPayload(parts, {
    limit,
    offset,
    monthly: includeMonthly,
    accountExtras,
  });
}

/**
 * The Earnings page's two personal seeds from one pass: the Summary body
 * (`limit` rows) and the Analytics body (one row plus the monthly series),
 * exactly as the route answers each.
 */
export async function buildExpertEarningsPagePayloads(
  expertProfileId: string,
  { limit }: { limit: number },
) {
  const parts = await readEarningsParts(expertProfileId, {
    limit,
    offset: 0,
    organizationId: null,
    monthly: true,
    feeSchedule: true,
    accountExtras: true,
  });
  return {
    summary: shapeEarningsPayload(parts, {
      limit,
      offset: 0,
      monthly: false,
      accountExtras: true,
    }),
    analytics: shapeEarningsPayload(parts, {
      limit: 1,
      offset: 0,
      monthly: true,
      accountExtras: false,
    }),
  };
}
