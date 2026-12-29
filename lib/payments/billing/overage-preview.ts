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
 * code path.
 */
import prisma from "@/lib/prisma";
import type { CoveredPlanType, OverageBehavior } from "@prisma/client";
import {
  computeOverageForBooking,
  surchargeTaxPaise,
  type OverageContext,
} from "@/lib/payments/billing/overage";
import { cycleOverageSoFarPaise } from "@/lib/payments/billing/overage-cycle";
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
  reason: "no org-covered allocation",
};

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

  const now = new Date();
  const assignment = await prisma.programAssignment.findFirst({
    relationLoadStrategy: "join",
    where: {
      orgMembershipId,
      status: "ACTIVE",
      periodStart: { lte: now },
      periodEnd: { gte: now },
      program: {
        status: "ACTIVE",
        OR: [
          { coveredPlanTypes: { isEmpty: true } },
          { coveredPlanTypes: { has: coveredPlanType } },
        ],
        contract: {
          organizationId,
          status: "ACTIVE",
          effectiveFrom: { lte: now },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
        },
      },
    },
    orderBy: { periodEnd: "desc" },
    select: {
      id: true,
      engagementsUsed: true,
      consumedPaise: true,
      program: {
        select: {
          name: true,
          type: true,
          licensedSeatConfig: {
            select: {
              overageBehavior: true,
              overageSurchargeBps: true,
              maxOveragePerCyclePaise: true,
              coveredEngagementsPerCycle: true,
              priceCapPerEngagementPaise: true,
            },
          },
          creditPoolConfig: {
            select: {
              overageBehavior: true,
              overageSurchargeBps: true,
              maxOveragePerCyclePaise: true,
              creditBudgetPaise: true,
              priceCapPerEngagementPaise: true,
            },
          },
        },
      },
    },
  });

  if (!assignment) return NOT_APPLICABLE;

  const cycleSoFarPaise = await cycleOverageSoFarPaise(prisma, assignment.id);

  const isCredit = assignment.program.type === "CREDIT_POOL";
  const lsc = assignment.program.licensedSeatConfig;
  const cpc = assignment.program.creditPoolConfig;
  const cpcPriceCap =
    cpc?.priceCapPerEngagementPaise !== null &&
    cpc?.priceCapPerEngagementPaise !== undefined
      ? Number(cpc.priceCapPerEngagementPaise)
      : null;

  const ctx: OverageContext = isCredit
    ? {
        programType: "CREDIT_POOL",
        overageBehavior: cpc?.overageBehavior ?? "BLOCK",
        overageSurchargeBps: cpc?.overageSurchargeBps ?? null,
        maxOveragePerCyclePaise: cpc?.maxOveragePerCyclePaise ?? null,
        cycleOverageSoFarPaise: cycleSoFarPaise,
        creditBudgetPaise: cpc?.creditBudgetPaise ?? 0,
        consumedPaise: assignment.consumedPaise,
        priceCapPerEngagementPaise: cpcPriceCap,
      }
    : {
        programType: "LICENSED_SEAT",
        overageBehavior: lsc?.overageBehavior ?? "BLOCK",
        overageSurchargeBps: lsc?.overageSurchargeBps ?? null,
        maxOveragePerCyclePaise: lsc?.maxOveragePerCyclePaise ?? null,
        cycleOverageSoFarPaise: cycleSoFarPaise,
        coveredEngagementsPerCycle: lsc?.coveredEngagementsPerCycle ?? null,
        engagementsUsed: assignment.engagementsUsed,
        priceCapPerEngagementPaise: lsc?.priceCapPerEngagementPaise ?? null,
      };

  // Checkout settles no overage when the member's own card pays; only BLOCK still refuses there.
  if (
    (billingAccount?.fundingSource ?? "PERSONAL") === "PERSONAL" &&
    coveredPlanType !== "MENTORSHIP" &&
    ctx.overageBehavior !== "BLOCK"
  ) {
    return NOT_APPLICABLE;
  }

  const result = computeOverageForBooking(ctx, {
    bookingPricePaise,
    engagementsConsumed,
  });

  return {
    applicable: true,
    programName: assignment.program.name,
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
    reason: result.reason,
  };
}
