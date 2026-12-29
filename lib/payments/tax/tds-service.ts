/**
 * Expert-side TDS service — Section 194J + Form 26Q audit trail.
 *
 * This is the production pipeline for expert payouts
 * (`lib/payments/payouts/payout-service.ts`). It owns:
 *   - Indian FY date arithmetic (Apr–Mar) and quarter mapping
 *   - Cumulative FY payout aggregation for threshold-crossing math
 *   - `TDSRecord` audit-trail writes (drives Form 26Q quarterly filing)
 *   - Admin queries for the TDS dashboard
 *
 * The companion lib `lib/compliance/tds.ts` computes the 194-O withholding
 * (0.1%, or 5% without a PAN on file) for every payout. The two pipelines have different defaults and
 * different audit shapes — unifying them requires accountant signoff on
 * which section governs expert payouts post-194-O (ECO precedence
 * argument vs the existing 194J threshold-based approach) and is tracked
 * as a separate PR. Do not delete this file without that signoff.
 *
 * Rules encoded here (Section 194J):
 * - Threshold: ₹50,000/financial year (April–March)
 * - Applies to professional/technical services
 * - Must be deposited by 7th of next month
 * - Quarterly filing: Form 26Q
 *
 * ───────────────────────────────────────────────────────────────────────────
 * #778 §E — DEPRECATION PLAN (v1; do NOT execute without CA signoff)
 *
 * Decision: consolidate to a SINGLE TDS engine — `lib/compliance/tds.ts`
 * (Section 194-O) — and deprecate this 194J/₹50K expert pipeline. 194-O
 * (0.1%, 5% no-PAN) is the correct default for an e-commerce
 * operator post-Oct-2024; running two engines with different defaults on
 * expert vs org payouts is the divergence v3 flagged.
 *
 * Blocked on: written CA confirmation that 194-O governs expert payouts
 * (ECO-precedence) rather than the 194J threshold path. Until then, KEEP both
 * and default conservative (higher withholding).
 *
 * When unblocked:
 *   1. Route expert payouts through `deriveTds()` in compliance/tds.ts.
 *   2. Use the now-frozen schema: `ExpertTaxInfo.taxEntityType` (#778 §D;
 *      canonical since the BLOCKER-0 dedup, #1230)
 *      drives the residual 194J/194C threshold cases
 *      this engine handled; the ₹50K/entity-type threshold logic moves there.
 *   3. Keep `TDSRecord` + this file's FY/quarter arithmetic as the shared
 *      audit-trail writer; delete only the rate/section DECISION logic here.
 *   4. Rate fields move Float→integer bps (#781 §C) as part of the cutover so
 *      both engines share one exact rate representation.
 *   5. Verify TDS posts to the TDS_PAYABLE ledger account on both paths.
 *
 * Do not delete this file before steps 1–5 land + CA signoff.
 * ───────────────────────────────────────────────────────────────────────────
 */

import type { Prisma } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { prorate, sumPaise } from "@/lib/payments/utils/money";
import { grossStandingPaise } from "@/lib/payments/payouts/earnings-reversal";

// ============================================================================
// Constants
// ============================================================================

/** TDS threshold per financial year in paise (₹50,000 = 5,000,000 paise) */
export const TDS_THRESHOLD_PAISE = 5_000_000;

// ============================================================================
// Financial Year Utilities
// ============================================================================

/**
 * Get Indian financial year string for a date.
 * FY runs April 1 to March 31.
 * e.g., March 2027 → "2026-27", April 2027 → "2027-28"
 */
export function getIndianFinancialYear(date: Date = new Date()): string {
  // #813 — the Indian FY (Apr–Mar) is reckoned in IST, not UTC. Same +5:30 shift
  // as invoice-numbering.ts:indianFiscalYear; local getMonth/getFullYear mis-file
  // a near-midnight-IST Apr 1 payout under the prior FY on a UTC runtime.
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  const month = ist.getUTCMonth(); // 0-indexed (0=Jan, 3=Apr)
  const year = ist.getUTCFullYear();

  // If Jan-Mar, FY started previous year
  const fyStartYear = month < 3 ? year - 1 : year;
  const fyEndYear = fyStartYear + 1;

  return `${fyStartYear}-${String(fyEndYear).slice(2)}`;
}

/**
 * Get the quarter number (1-4) for a date within the Indian FY.
 * Q1: Apr-Jun, Q2: Jul-Sep, Q3: Oct-Dec, Q4: Jan-Mar
 */
export function getIndianFYQuarter(date: Date = new Date()): number {
  // #813 — IST-reckoned like getIndianFinancialYear (see precedent there).
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  const month = ist.getUTCMonth(); // 0-indexed
  if (month >= 3 && month <= 5) return 1; // Apr-Jun
  if (month >= 6 && month <= 8) return 2; // Jul-Sep
  if (month >= 9 && month <= 11) return 3; // Oct-Dec
  return 4; // Jan-Mar
}

/**
 * Get FY start and end dates for a financial year string.
 */
export function getFYDateRange(fy: string): { start: Date; end: Date } {
  const startYear = parseInt(fy.split("-")[0]);
  // IST-anchored boundaries (CR #1234 r3): the fiscal year is an Indian
  // legal construct, so Apr 1 00:00 means 18:30Z on Mar 31 — local-time
  // components put each bound 5½h late on a UTC host, excluding early-April
  // IST records and bleeding in next-FY ones. End stays EXCLUSIVE; callers
  // must use `lt`.
  const start = new Date(`${startYear}-03-31T18:30:00.000Z`);
  const end = new Date(`${startYear + 1}-03-31T18:30:00.000Z`);
  return { start, end };
}

// ============================================================================
// TDS Calculation
// ============================================================================

/**
 * Get cumulative payout amounts actually credited/paid for the current FY.
 * Uses completed payouts as the basis instead of raw earnings creation time.
 */
export async function getCurrentFYCumulativePayments(
  expertProfileId: string,
  financialYear?: string,
): Promise<number> {
  const fy = financialYear || getIndianFinancialYear();
  const { start, end } = getFYDateRange(fy);

  const result = await prisma.expertPayout.aggregate({
    where: {
      expertProfileId,
      status: "COMPLETED",
      processedAt: { gte: start, lt: end },
    },
    _sum: { amountPaise: true },
  });

  return sumPaise(result._sum.amountPaise);
}

/**
 * Record a TDS deduction.
 * Called after payout is processed to create an audit trail.
 */
export async function recordTDSDeduction(params: {
  expertProfileId: string;
  financialYear: string;
  tdsAmountPaise: number;
  /** #781 §C — integer basis points (194-O = 10, no-PAN 206AA = 500). */
  tdsRateBps: number;
  cumulativeAmountCreditedPaise: number;
  payoutId?: string;
  earningsId?: string;
  /** #776 — statutory section ("194O" for ECO expert payouts) for 26Q audit. */
  tdsSection?: string;
  /** #1582 E-P0-02 — quarter of the payment instant; defaults to "now". */
  quarter?: number;
  db?: Tx | typeof prisma;
}) {
  const quarter = params.quarter ?? getIndianFYQuarter();
  if (!Number.isInteger(quarter) || quarter < 1 || quarter > 4) {
    throw new RangeError(`TDS quarter must be 1-4, got ${quarter}`);
  }

  const db = params.db || prisma;

  return db.tDSRecord.create({
    data: {
      expertProfileId: params.expertProfileId,
      financialYear: params.financialYear,
      quarter,
      cumulativeAmountCreditedPaise: params.cumulativeAmountCreditedPaise,
      tdsAmountPaise: params.tdsAmountPaise,
      tdsRateBps: params.tdsRateBps,
      tdsSection: params.tdsSection ?? null,
      payoutId: params.payoutId,
      earningsId: params.earningsId,
    },
  });
}

const PRIOR_REVERSAL_SELECT = {
  id: true,
  financialYear: true,
  quarter: true,
  tdsAmountPaise: true,
  isReportedInForm26Q: true,
  challanNumber: true,
} as const;

type PriorReversal = {
  id: string;
  financialYear: string;
  quarter: number;
  tdsAmountPaise: number;
  isReportedInForm26Q: boolean;
  challanNumber: string | null;
};

/**
 * The unique key allows one reversal row per (deductee, payout, FY, quarter), so
 * a later reversal adds to that unfiled row; each one keeps its own TdsAdjustment.
 */
async function writeReversalRow(
  tx: Tx | typeof prisma,
  prior: PriorReversal[],
  data: Omit<
    Prisma.TDSRecordUncheckedCreateInput,
    "tdsAmountPaise" | "isReversal"
  > & { financialYear: string; quarter: number },
  tdsToReverse: number,
): Promise<string> {
  const same = prior.find(
    (r) => r.financialYear === data.financialYear && r.quarter === data.quarter,
  );
  if (!same) {
    const created = await tx.tDSRecord.create({
      data: { ...data, tdsAmountPaise: -tdsToReverse, isReversal: true },
    });
    return created.id;
  }
  // CAS on the prior amount and the unfiled state: a filed row is never rewritten.
  const bumped = await tx.tDSRecord.updateMany({
    where: {
      id: same.id,
      tdsAmountPaise: same.tdsAmountPaise,
      isReportedInForm26Q: false,
      challanNumber: null,
    },
    data: { tdsAmountPaise: { decrement: tdsToReverse } },
  });
  if (bumped.count !== 1) {
    throw new Error(
      `TDS reversal row ${same.id} for ${data.financialYear} Q${data.quarter} is filed or moved; it cannot absorb ${tdsToReverse} paise`,
    );
  }
  return same.id;
}

/**
 * The tax a payout withheld on the slice of an earning a refund just reversed: its
 * rate on the gross that slice carried, so the slices after a payout sum to what it withheld on the earning.
 */
function earningTdsGivenBack(
  earning: {
    grossAmountPaise: number;
    expertSharePaise: number;
    refundedSharePaise: number;
  },
  reversedSharePaise: number,
  rateBps: number,
): number {
  const withheldOn = (refundedSharePaise: number) =>
    prorate(
      grossStandingPaise(
        earning.grossAmountPaise,
        earning.expertSharePaise,
        refundedSharePaise,
      ),
      rateBps,
      10_000,
    );
  return (
    withheldOn(earning.refundedSharePaise - reversedSharePaise) -
    withheldOn(earning.refundedSharePaise)
  );
}

/**
 * #813 — record a refund-driven TDS reversal as a negative `isReversal` TDSRecord
 * so the quarterly 26Q nets the withholding back out. Shared by the gateway/cron
 * refund cascade (operations/refund.ts) and admin forceRefund (earnings-service.ts),
 * which previously duplicated this with float math + no dedup cap.
 *
 * No-op (returns null) when there is nothing to reverse. All reads/writes go
 * through the passed tx so the reversal commits atomically with the cascade.
 */
export async function recordTdsReversal(
  tx: Tx | typeof prisma,
  params: {
    payoutId: string;
    expertProfileId: string;
    /** The earning a refund reversed, with the share already applied to its row; absent when the whole payout came back. */
    earning?: { id: string; reversedSharePaise: number };
    /** Triggering Refund row, when the reversal arises from one (#778 §D). */
    refundId?: string;
  },
) {
  // Original withholding for this payout/expert.
  const original = await tx.tDSRecord.findFirst({
    where: {
      payoutId: params.payoutId,
      expertProfileId: params.expertProfileId,
      isReversal: false,
    },
  });
  if (!original || original.tdsAmountPaise <= 0) return null;

  let tdsToReverse = original.tdsAmountPaise;
  if (params.earning) {
    if (params.earning.reversedSharePaise <= 0) return null;
    const earning = await tx.expertEarnings.findUnique({
      where: { id: params.earning.id },
      select: {
        grossAmountPaise: true,
        expertSharePaise: true,
        refundedSharePaise: true,
      },
    });
    if (!earning) return null;
    tdsToReverse = earningTdsGivenBack(
      earning,
      params.earning.reversedSharePaise,
      original.tdsRateBps,
    );
  }
  if (tdsToReverse <= 0) return null;

  // Dedup + cap: prior reversals carry negative tdsAmountPaise, so their sum is the
  // negation of what's already been reversed. Cap cumulative reversal at the
  // original — stops a second cascade (app refund THEN lost-dispute chargeback)
  // from double-reversing, and keeps partial-refund accumulation bounded.
  const priorReversals = await tx.tDSRecord.findMany({
    where: {
      payoutId: params.payoutId,
      expertProfileId: params.expertProfileId,
      isReversal: true,
    },
    select: PRIOR_REVERSAL_SELECT,
  });
  const alreadyReversed = priorReversals.reduce(
    (sum, r) => sum - r.tdsAmountPaise,
    0,
  );
  tdsToReverse = Math.min(
    tdsToReverse,
    original.tdsAmountPaise - alreadyReversed,
  );
  if (tdsToReverse <= 0) return null;

  // FY/quarter policy (pending CA sign-off): an unfiled original is corrected in
  // place (copy its FY+quarter); a filed original (isReportedInForm26Q) is adjusted
  // against the current quarter's liability (IST-aware now), since a correction
  // statement for a filed quarter is a manual CA action, not an automated rewrite.
  const filed =
    original.isReportedInForm26Q === true || Boolean(original.challanNumber);
  const financialYear = filed
    ? getIndianFinancialYear()
    : original.financialYear;
  const quarter = filed ? getIndianFYQuarter() : original.quarter;

  const tdsRecordId = await writeReversalRow(
    tx,
    priorReversals,
    {
      expertProfileId: params.expertProfileId,
      financialYear,
      quarter,
      cumulativeAmountCreditedPaise: original.cumulativeAmountCreditedPaise,
      tdsRateBps: original.tdsRateBps,
      tdsSection: original.tdsSection,
      payoutId: params.payoutId,
      earningsId: params.earning?.id,
    },
    tdsToReverse,
  );

  // #778 §D — the filing artifact. The negative TDSRecord above stays the
  // YTD/dedup-cap source of truth; TdsAdjustment is what the Form 26Q/140
  // return generator exports as the revised-statement line. Emitting both is
  // additive (no reader of TdsAdjustment exists yet) and lets the export land
  // without re-deriving history.
  await tx.tdsAdjustment.create({
    data: {
      expertProfileId: params.expertProfileId,
      tdsRecordId,
      payoutId: params.payoutId,
      refundId: params.refundId ?? null,
      financialYear,
      quarter,
      amountPaise: -tdsToReverse,
      reason: filed
        ? "refund reversal — original quarter already filed; adjust current quarter"
        : "refund reversal — original quarter unfiled; corrected in place",
    },
  });

  return { tdsRecordId, reversedPaise: tdsToReverse };
}

// ============================================================================
// Org rail (#1354)
//
// Host-organisation payouts computed and stamped their withholding on
// `OrganizationPayout` from day one, but never wrote a `TDSRecord`. Everything
// downstream of withholding — the quarterly return draft, the TDS dashboard,
// the reversal cap — reads TDSRecord, so an entire rail of real statutory
// deductions was invisible to the filing side.
//
// These are siblings of the expert writers above rather than a widening of
// them: the expert bodies are load-bearing for the 194-O/194J question that
// is still open on CA sign-off (#778 §E), and the two rails key, dedupe and
// reverse differently. What they share is the FY/quarter arithmetic and the
// filed-aware correction policy, which are called, not copied.
// ============================================================================

/**
 * Record an org-rail TDS deduction. Mirrors {@link recordTDSDeduction} with
 * the expert columns left null; the XOR CHECK in
 * prisma/sql/check-constraints.sql is what makes that structurally correct.
 */
export async function recordOrgTDSDeduction(params: {
  organizationId: string;
  financialYear: string;
  tdsAmountPaise: number;
  /** #781 §C — integer basis points (194-O/§393 = 10, no-PAN §397(2) = 500). */
  tdsRateBps: number;
  cumulativeAmountCreditedPaise: number;
  orgPayoutId: string;
  /**
   * Fiscal quarter the deduction is dated in. Callers that already know the
   * instant the withholding happened MUST pass it together with the matching
   * `financialYear`: deriving one from the caller and the other from "now"
   * yields impossible periods such as FY 2025-26 Q1.
   */
  quarter?: number;
  /** #776 — statutory section applied, for the return's line classification. */
  tdsSection?: string;
  db?: Tx | typeof prisma;
}) {
  const quarter = params.quarter ?? getIndianFYQuarter();
  const db = params.db || prisma;

  return db.tDSRecord.create({
    data: {
      expertProfileId: null,
      organizationId: params.organizationId,
      financialYear: params.financialYear,
      quarter,
      cumulativeAmountCreditedPaise: params.cumulativeAmountCreditedPaise,
      tdsAmountPaise: params.tdsAmountPaise,
      tdsRateBps: params.tdsRateBps,
      tdsSection: params.tdsSection ?? null,
      payoutId: null,
      orgPayoutId: params.orgPayoutId,
    },
  });
}

/**
 * How much of an org payout's withholding a reversal takes back.
 *
 * A bank-returned payout (`markOrgPayoutReversed`, COMPLETED → REVERSED) undoes
 * the whole disbursement, so the whole deduction goes with it. PROPORTIONAL is
 * the refund-cascade shape the expert rail already uses; no caller reaches
 * it yet, and it is declared here so the org refund cascade does not have to
 * re-open this function's contract to arrive.
 */
export type OrgTdsReversalBasis =
  | { kind: "FULL" }
  | {
      kind: "PROPORTIONAL";
      refundAmountPaise: number;
      payoutAmountPaise: number;
    };

/**
 * #1354 — org-rail counterpart of {@link recordTdsReversal}: writes the
 * negative `TDSRecord` that nets the withholding back out of the quarter, plus
 * the `TdsAdjustment` the return generator exports as the revised-statement
 * line. Returns null when there is nothing to reverse.
 *
 * All reads and writes go through the passed tx so the reversal commits
 * atomically with the payout's own state change.
 */
export async function recordOrgTdsReversal(
  tx: Tx | typeof prisma,
  params: {
    orgPayoutId: string;
    organizationId: string;
    reversalBasis: OrgTdsReversalBasis;
    /** Triggering Refund row, when the reversal arises from one (#778 §D). */
    refundId?: string;
  },
) {
  const original = await tx.tDSRecord.findFirst({
    where: {
      orgPayoutId: params.orgPayoutId,
      organizationId: params.organizationId,
      isReversal: false,
    },
  });
  if (!original || original.tdsAmountPaise <= 0) return null;

  let tdsToReverse: number;
  if (params.reversalBasis.kind === "FULL") {
    tdsToReverse = original.tdsAmountPaise;
  } else {
    const { refundAmountPaise, payoutAmountPaise } = params.reversalBasis;
    if (payoutAmountPaise <= 0) return null;
    // Integer paise proportion (floor — never reverse more than the refund earns).
    tdsToReverse = prorate(
      original.tdsAmountPaise,
      refundAmountPaise,
      payoutAmountPaise,
    );
  }
  if (tdsToReverse <= 0) return null;

  // Dedup + cap, same contract as the expert rail: prior reversals carry
  // negative tdsAmountPaise, so their sum negated is what has already been taken
  // back. Without the cap a redelivered `payout.reversed` webhook would reverse
  // the deduction twice and the quarter would report negative withholding.
  const priorReversals = await tx.tDSRecord.findMany({
    where: {
      orgPayoutId: params.orgPayoutId,
      organizationId: params.organizationId,
      isReversal: true,
    },
    select: PRIOR_REVERSAL_SELECT,
  });
  const alreadyReversed = priorReversals.reduce(
    (sum, r) => sum - r.tdsAmountPaise,
    0,
  );
  tdsToReverse = Math.min(
    tdsToReverse,
    original.tdsAmountPaise - alreadyReversed,
  );
  if (tdsToReverse <= 0) return null;

  // Same filed-aware FY/quarter policy as the expert rail: an unfiled
  // original is corrected in place; a filed one is adjusted against the current
  // quarter, because a correction statement for a filed quarter is a manual CA
  // action rather than an automated rewrite.
  const filed = original.isReportedInForm26Q === true;
  const financialYear = filed
    ? getIndianFinancialYear()
    : original.financialYear;
  const quarter = filed ? getIndianFYQuarter() : original.quarter;

  const tdsRecordId = await writeReversalRow(
    tx,
    priorReversals,
    {
      expertProfileId: null,
      organizationId: params.organizationId,
      financialYear,
      quarter,
      cumulativeAmountCreditedPaise: original.cumulativeAmountCreditedPaise,
      tdsRateBps: original.tdsRateBps,
      tdsSection: original.tdsSection,
      payoutId: null,
      orgPayoutId: params.orgPayoutId,
    },
    tdsToReverse,
  );

  await tx.tdsAdjustment.create({
    data: {
      expertProfileId: null,
      organizationId: params.organizationId,
      tdsRecordId,
      orgPayoutId: params.orgPayoutId,
      refundId: params.refundId ?? null,
      financialYear,
      quarter,
      amountPaise: -tdsToReverse,
      reason: filed
        ? "org payout reversal — original quarter already filed; adjust current quarter"
        : "org payout reversal — original quarter unfiled; corrected in place",
    },
  });

  return { tdsRecordId, reversedPaise: tdsToReverse };
}

/** Starts the reason of every adjustment {@link moveWithheldTax} writes; a refund's, a dispute's and a shortfall's never do. */
const CORRECTED_RULING_REASON = "corrected ruling:";

/**
 * Tax a payout withheld, moved after a corrected ruling: recorded again when the pay it was withheld on is given back to
 * its payee, and given back again when that pay is taken once more. Always in the current quarter, never above what the
 * payout withheld or below nothing. Answers the paise moved. `paise` null reads an organisation's part from its payout.
 */
export async function moveWithheldTax(
  tx: Tx,
  moved: {
    payee:
      | { rail: "EXPERT"; expertProfileId: string }
      | { rail: "ORG"; organizationId: string };
    payoutId: string;
    /** The pay the tax was withheld on. */
    payPaise: number;
    paise: number | null;
    to: "withheld" | "given back";
  },
): Promise<number> {
  const { payee, payoutId } = moved;
  const deductee =
    payee.rail === "EXPERT"
      ? { expertProfileId: payee.expertProfileId, payoutId }
      : { organizationId: payee.organizationId, orgPayoutId: payoutId };
  const original = await tx.tDSRecord.findFirst({
    where: { ...deductee, isReversal: false },
    orderBy: { createdAt: "asc" },
  });
  if (!original || original.tdsAmountPaise <= 0) return 0;
  const prior = await tx.tDSRecord.findMany({
    where: { ...deductee, isReversal: true },
    select: PRIOR_REVERSAL_SELECT,
  });
  const givenBackPaise = prior.reduce((sum, r) => sum - r.tdsAmountPaise, 0);
  const asked =
    moved.paise ??
    (payee.rail === "ORG"
      ? await orgTaxOn(tx, payoutId, original.tdsAmountPaise, moved.payPaise)
      : 0);
  const again = moved.to === "withheld";
  const paise = Math.min(
    asked,
    again ? givenBackPaise : original.tdsAmountPaise - givenBackPaise,
  );
  if (paise <= 0) return 0;
  const signed = again ? paise : -paise;
  const period = {
    financialYear: getIndianFinancialYear(),
    quarter: getIndianFYQuarter(),
  };
  const tdsRecordId = await writeReversalRow(
    tx,
    prior,
    {
      ...deductee,
      ...period,
      cumulativeAmountCreditedPaise: original.cumulativeAmountCreditedPaise,
      tdsRateBps: original.tdsRateBps,
      tdsSection: original.tdsSection,
    },
    -signed,
  );
  await tx.tdsAdjustment.create({
    data: {
      ...deductee,
      ...period,
      tdsRecordId,
      amountPaise: signed,
      reason: again
        ? `${CORRECTED_RULING_REASON} the pay is the payee's again, so its tax is recorded again in the current quarter`
        : `${CORRECTED_RULING_REASON} the pay is taken back again, so its tax is given back in the current quarter`,
    },
  });
  return paise;
}

/** The tax each organisation payout gave back with the shares taken back from it, whatever a corrected ruling moved since. */
export async function readTaxGivenBackWithShares(
  db: Pick<Tx, "tdsAdjustment">,
  orgPayoutIds: readonly string[],
): Promise<Map<string, number>> {
  const rows = await db.tdsAdjustment.findMany({
    where: { orgPayoutId: { in: [...orgPayoutIds] } },
    select: { orgPayoutId: true, amountPaise: true, reason: true },
  });
  const givenBack = new Map<string, number>();
  for (const { orgPayoutId, amountPaise, reason } of rows) {
    if (!orgPayoutId || reason?.startsWith(CORRECTED_RULING_REASON)) continue;
    givenBack.set(
      orgPayoutId,
      (givenBack.get(orgPayoutId) ?? 0) - sumPaise(amountPaise),
    );
  }
  return givenBack;
}

/** The tax an organisation's payout withheld on `payPaise` of it, as its reversal sizes it. */
async function orgTaxOn(
  tx: Tx,
  payoutId: string,
  withheldPaise: number,
  payPaise: number,
): Promise<number> {
  const { netPayoutPaise } = await tx.organizationPayout.findUniqueOrThrow({
    where: { id: payoutId },
    select: { netPayoutPaise: true },
  });
  return netPayoutPaise > 0
    ? prorate(withheldPaise, payPaise, netPayoutPaise)
    : 0;
}

// ============================================================================
// Admin Queries
// ============================================================================

/**
 * Get TDS summary for a financial year.
 */
export async function getTDSSummary(financialYear: string) {
  const records = await prisma.tDSRecord.groupBy({
    by: ["quarter"],
    where: { financialYear },
    _sum: { tdsAmountPaise: true },
    _count: true,
  });

  const totalDeducted = await prisma.tDSRecord.aggregate({
    where: { financialYear },
    _sum: { tdsAmountPaise: true },
    _count: true,
  });

  const unfiled = await prisma.tDSRecord.count({
    where: { financialYear, isReportedInForm26Q: false },
  });

  return {
    financialYear,
    quarterWise: records.map((r) => ({
      quarter: r.quarter,
      totalDeducted: sumPaise(r._sum.tdsAmountPaise),
      count: r._count,
    })),
    totalDeducted: sumPaise(totalDeducted._sum.tdsAmountPaise),
    totalRecords: totalDeducted._count,
    unfiledRecords: unfiled,
  };
}

/**
 * Get per-expert TDS breakdown for a financial year.
 */
export async function getExpertTDSBreakdown(financialYear: string) {
  const rows = await prisma.tDSRecord.groupBy({
    by: ["expertProfileId", "tdsRateBps"],
    where: { financialYear },
    _sum: { tdsAmountPaise: true, cumulativeAmountCreditedPaise: true },
    _count: true,
    orderBy: { _sum: { tdsAmountPaise: "desc" } },
  });
  // The money result extension does not apply to _sum/groupBy — its own header
  // says so. Returning the raw rows put BigInt into NextResponse.json, which
  // throws; the route's catch turned that into a 500, and the TDS page has no
  // error branch, so it rendered "No expert TDS for <FY>" — a statutory
  // withholding report that reported nothing, indistinguishable from a year
  // with no deductions.
  return rows.map((r) => ({
    ...r,
    _sum: {
      tdsAmountPaise: sumPaise(r._sum.tdsAmountPaise),
      cumulativeAmountCreditedPaise: sumPaise(
        r._sum.cumulativeAmountCreditedPaise,
      ),
    },
  }));
}
