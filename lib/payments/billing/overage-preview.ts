/**
 * #777 §C — pre-checkout overage *preview*. Advisory only: the authoritative
 * overage is computed + persisted at checkout by `recordOverageAtCheckout`.
 * This resolver answers "if this member books this plan via this org now, will
 * it breach the cap, and what does it cost?" so the checkout UI can warn BEFORE
 * pay instead of surfacing a charge after.
 *
 * It resolves the same active ProgramAssignment as checkout and runs the same
 * `computeOverageForBooking` mapper over the assignment's CURRENT (pre-booking)
 * usage, at the price `quoteOrgBooking` reads, so preview and recorder share one
 * code path. A mentorship on a programme that blocks reads the period it starts in.
 */
import prisma from "@/lib/prisma";
import type { CoveredPlanType, OverageBehavior } from "@prisma/client";
import {
  computeOverageForBooking,
  sessionsWithinLimit,
  surchargeTaxPaise,
  type OverageContext,
} from "@/lib/payments/billing/overage";
import { cycleOverageSoFarPaise } from "@/lib/payments/billing/overage-cycle";
import {
  coveringSeatWhere,
  programmeUseFrom,
  programmeUseSelect,
  type ProgrammeUse,
} from "@/lib/payments/billing/programme-period";
import { CONSUMER_TAX_COUNTRY } from "@/lib/payments/tax/tax-engine";
import { orgBuyerCountry } from "@/lib/compliance/gst";

export interface OveragePreviewParams {
  organizationId: string;
  orgMembershipId: string;
  coveredPlanType: CoveredPlanType;
  /** What checkout or the allocator meters for this booking (`quoteOrgBooking`), never the list price. */
  bookingPricePaise: number;
  /** Engagements this booking consumes. */
  engagementsConsumed: number;
  /** The day a mentorship starts; null or absent for one with no start, and for any other booking. */
  startsAt?: Date | null;
}

export interface OveragePreviewResult {
  /**
   * false → nothing to warn about: PERSONAL funding, no covering assignment, or
   * an unlimited LICENSE seat (fully covered). The checkout shows no overage line.
   */
  applicable: boolean;
  programName: string | null;
  overageBehavior: OverageBehavior | null;
  coveredPaise: number;
  /** What the member (CHARGE_MEMBER) or org (CHARGE_ORG) will owe over the cap, GST included. */
  marginalPaise: number;
  surchargePaise: number;
  willExceedCap: boolean;
  /** true → the booking is refused at the cap (BLOCK behavior or circuit breaker). */
  willBlock: boolean;
  chargeTo: "MEMBER" | "ORG" | null;
  /**
   * How many of a mentorship's sessions a programme that blocks takes in the period it starts in, and that
   * period's start when it comes after today's; null for anything else.
   */
  sessionsFit: { fit: number; total: number; from: string | null } | null;
  reason: string;
}

const NOT_APPLICABLE: OveragePreviewResult = {
  applicable: false,
  programName: null,
  overageBehavior: null,
  coveredPaise: 0,
  marginalPaise: 0,
  surchargePaise: 0,
  willExceedCap: false,
  willBlock: false,
  chargeTo: null,
  sessionsFit: null,
  reason: "no org-covered allocation",
};

/** The pre-booking context of one period of a member's programme. */
export function overageContextOf(
  { engagementsUsed, consumedPaise, program }: ProgrammeUse,
  cycleOverageSoFarPaise: number,
): OverageContext {
  const seat = program.licensedSeatConfig;
  const pool = program.creditPoolConfig;
  const config = program.type === "CREDIT_POOL" ? pool : seat;
  const shared = {
    overageBehavior: config?.overageBehavior ?? "BLOCK",
    overageSurchargeBps: config?.overageSurchargeBps ?? null,
    maxOveragePerCyclePaise: config?.maxOveragePerCyclePaise ?? null,
    priceCapPerEngagementPaise: config?.priceCapPerEngagementPaise ?? null,
    cycleOverageSoFarPaise,
  };
  return program.type === "CREDIT_POOL"
    ? {
        ...shared,
        programType: "CREDIT_POOL",
        creditBudgetPaise: pool?.creditBudgetPaise ?? 0,
        consumedPaise,
      }
    : {
        ...shared,
        programType: "LICENSED_SEAT",
        coveredEngagementsPerCycle: seat?.coveredEngagementsPerCycle ?? null,
        engagementsUsed,
      };
}

export async function previewOverageForBooking(
  params: OveragePreviewParams,
): Promise<OveragePreviewResult> {
  const { organizationId, orgMembershipId, coveredPlanType } = params;
  const bookingPricePaise = Math.max(0, Math.floor(params.bookingPricePaise));
  const engagementsConsumed = Math.max(
    1,
    Math.floor(params.engagementsConsumed),
  );

  const billingAccount = await prisma.billingAccount.findUnique({
    where: { ownerOrgId: organizationId },
    select: {
      fundingSource: true,
      organization: { select: { dataResidencyRegion: true } },
    },
  });

  // Only what the organisation pays counts toward its limit (`recordCheckoutUtilization`, the allocator).
  if ((billingAccount?.fundingSource ?? "PERSONAL") === "PERSONAL") {
    return NOT_APPLICABLE;
  }

  const assignment = await prisma.programAssignment.findFirst({
    relationLoadStrategy: "join",
    where: coveringSeatWhere(
      { orgMembershipId, organizationId, planType: coveredPlanType },
      new Date(),
    ),
    orderBy: { periodEnd: "desc" },
    select: programmeUseSelect,
  });

  if (!assignment) return NOT_APPLICABLE;

  // A blocking programme takes a mentorship while one session fits the period it starts in; the rest wait as
  // they are placed.
  const { use, from } =
    coveredPlanType === "MENTORSHIP"
      ? await programmeUseFrom(prisma, assignment, params.startsAt ?? null)
      : { use: assignment, from: null };
  const sessionPricePaise = Math.round(bookingPricePaise / engagementsConsumed);
  const fit =
    coveredPlanType === "MENTORSHIP"
      ? sessionsWithinLimit(overageContextOf(use, 0), {
          sessionPricePaise,
          sessions: engagementsConsumed,
        })
      : null;
  if (fit !== null) {
    return {
      ...NOT_APPLICABLE,
      applicable: true,
      programName: use.program.name,
      overageBehavior: "BLOCK",
      coveredPaise: fit * sessionPricePaise,
      willExceedCap: fit < engagementsConsumed,
      willBlock: fit === 0,
      sessionsFit: {
        fit,
        total: engagementsConsumed,
        from: from?.toISOString() ?? null,
      },
      reason: "sessions within the limit",
    };
  }

  // A charge is quoted for sessions placed today, which today's period meters, unless that period blocks.
  const quoted =
    overageContextOf(assignment, 0).overageBehavior === "BLOCK"
      ? use
      : assignment;
  const ctx = overageContextOf(
    quoted,
    await cycleOverageSoFarPaise(prisma, quoted.id),
  );
  const result = computeOverageForBooking(ctx, {
    bookingPricePaise,
    engagementsConsumed,
  });

  return {
    applicable: true,
    programName: quoted.program.name,
    overageBehavior: ctx.overageBehavior,
    coveredPaise: result.coveredPaise,
    // The surcharge's GST, at the place of supply of whoever is charged.
    marginalPaise:
      result.marginalPaise +
      surchargeTaxPaise(
        result.surchargePaise,
        result.chargeTo !== "MEMBER" && billingAccount?.organization
          ? orgBuyerCountry(billingAccount.organization)
          : CONSUMER_TAX_COUNTRY,
      ),
    surchargePaise: result.surchargePaise,
    willExceedCap: result.marginalPaise > 0,
    willBlock: result.decision === "BLOCK",
    chargeTo: result.chargeTo,
    sessionsFit: null,
    reason: result.reason,
  };
}
