/**
 * Pure date math and decisions for the program-cycle engine and the licence
 * clock: no Prisma, no IO.
 */

import type { BillingCycle } from "@prisma/client";

import { addIstMonths, istDayOfMonth } from "@/lib/compliance/ist-period";

const CYCLE_MONTHS: Record<BillingCycle, number> = {
  MONTHLY: 1,
  QUARTERLY: 3,
  ANNUAL: 12,
};

/**
 * One billing cycle after `start`, counted on the India calendar. A day the
 * target month lacks becomes its last (31 January, then 28 February);
 * `anchorDay` brings it back afterwards (then 31 March).
 */
export function nextPeriodEnd(
  start: Date,
  cycle: BillingCycle,
  anchorDay?: number,
): Date {
  return addIstMonths(start, CYCLE_MONTHS[cycle], anchorDay);
}

/**
 * The anchor day for the period after one that started on `periodStart`. The
 * period before it keeps the day where two short month ends run together.
 */
export function chainAnchorDay(
  periodStart: Date,
  previousStart?: Date | null,
): number {
  return Math.max(
    istDayOfMonth(periodStart),
    previousStart ? istDayOfMonth(previousStart) : 0,
  );
}

export const computeCycleEnd = nextPeriodEnd;

export interface CycleDecisionInput {
  /** Successor period bounds the engine would mint (periodStart=old periodEnd). */
  successorPeriodStart: Date;
  successorPeriodEnd: Date;
  /** Governing contract — successor cannot outlive a non-null effectiveTo. */
  contractStatus: "ACTIVE" | "EXPIRED" | "TERMINATED" | "DRAFT";
  contractAutoRenew: boolean;
  contractEffectiveTo: Date | null;
}

export type CycleDecision =
  /** Mint the successor + mark old ROLLED. */
  | { action: "ROLL"; reason: "AUTORENEW" }
  /** Claim old → CLOSED; no successor. */
  | {
      action: "CLOSE";
      reason: "CONTRACT_INACTIVE" | "AUTORENEW_OFF" | "CLAMPED";
    };

/**
 * Roll-vs-close decision table (#779 locked decision #3):
 *   contract not ACTIVE              → CLOSE (CONTRACT_INACTIVE)
 *   contract ACTIVE, autoRenew=false → CLOSE (AUTORENEW_OFF)
 *   successor end > effectiveTo      → CLOSE (CLAMPED)  // don't outlive the term
 *   else                             → ROLL  (AUTORENEW)
 */
export function decideCycleTransition(
  input: CycleDecisionInput,
): CycleDecision {
  if (input.contractStatus !== "ACTIVE") {
    return { action: "CLOSE", reason: "CONTRACT_INACTIVE" };
  }
  if (!input.contractAutoRenew) {
    return { action: "CLOSE", reason: "AUTORENEW_OFF" };
  }
  // Clamp: a successor whose end exceeds the contract's hard end-date would
  // bill past the term. Close instead of rolling.
  if (
    input.contractEffectiveTo !== null &&
    input.successorPeriodEnd.getTime() > input.contractEffectiveTo.getTime()
  ) {
    return { action: "CLOSE", reason: "CLAMPED" };
  }
  return { action: "ROLL", reason: "AUTORENEW" };
}

/**
 * Resolve the cycle for a program from whichever money-config it carries.
 * Exactly one of licensedSeatConfig / creditPoolConfig is set per program;
 * both null is a malformed program (caller should skip).
 */
export function resolveProgramCycle(program: {
  licensedSeatConfig: { cycle: BillingCycle } | null;
  creditPoolConfig: { cycle: BillingCycle } | null;
}): BillingCycle | null {
  return (
    program.licensedSeatConfig?.cycle ?? program.creditPoolConfig?.cycle ?? null
  );
}
