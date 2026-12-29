/**
 * PaymentLeg.sourceRef invariants per leg kind.
 *
 * Each leg on a `Payment` records one funding source. The `sourceRef`
 * column is a free-form string in Postgres, but semantically it carries
 * a different foreign key depending on `source`. This module centralises
 * the invariant so reconciliation jobs, refund flows, and audit writers
 * can join back without hunting through the schema.
 *
 * Keep this in lockstep with:
 *   - `prisma/schema.prisma` → `model PaymentLeg`
 *   - `docs/finance/20-ledger/03-payment-legs.md`
 *
 * If you add a new `PaymentLegSource` enum value you MUST add its
 * sourceRef semantics here so downstream reconcile code stays honest.
 */
import type { PaymentLegSource } from "@prisma/client";

/**
 * What a `sourceRef` string MUST contain, per leg kind:
 *
 *   CARD             → gateway payment id (pay_xxx for Razorpay, ch_xxx
 *                      or pi_xxx for Stripe). Used by refund handlers to
 *                      correlate webhook events to a leg.
 *   WALLET           → ProgramAssignment.id the leg is being billed to.
 *                      The wallet debit itself is a separate WalletEntry
 *                      row keyed on (billingAccountId, appointmentId);
 *                      sourceRef points at the assignment so reconcile
 *                      reports can answer "which program absorbed this
 *                      spend".
 *   REFERRAL_CREDIT  → the first ReferralCreditUsage.id written by
 *                      `applyCreditsToPayment`. One leg carries the whole
 *                      credit spend; the payment's usage rows are the
 *                      per-credit trail refund restoration reads.
 *   INVOICE_ACCRUAL          → ProgramAssignment.id that the accrual is being
 *                              rolled into. At month-end the invoice generator
 *                              groups legs by (organizationId, assignmentId) to
 *                              produce line items. On the child payment of an
 *                              unpaid member overage base: the OverageEvent.id.
 *   OVERAGE_INVOICE_ACCRUAL  → ProgramAssignment.id (with "overage:" prefix in
 *                              sourceRef). Carries the marginal charge that
 *                              exceeds a LICENSED_SEAT cap under CHARGE_ORG.
 *                              Treated identically to INVOICE_ACCRUAL for
 *                              rollup and refund; separate source value prevents
 *                              @@unique([paymentId, source]) collision.
 *   LICENSE          → ProgramAssignment.id of the LICENSED_SEAT program
 *                      that absorbed the booking. `amountPaise === 0`
 *                      because licenses are a sunk cost at contract
 *                      time; the leg exists so every Payment still has
 *                      ≥1 leg and reconciliation can prove the booking
 *                      was lawfully fulfilled without a gateway charge.
 *   INVOICE_ACCRUAL_REVERSAL / OVERAGE_INVOICE_ACCRUAL_REVERSAL
 *                    → same sourceRef as the original sibling. #786 —
 *                      negative refund counter-entries for unbilled
 *                      accruals; one per source, partials net into it.
 */
type PaymentLegSourceRefKind =
  "GATEWAY_PAYMENT_ID" | "PROGRAM_ASSIGNMENT_ID" | "REFERRAL_CREDIT_USAGE_ID";

export function sourceRefKindFor(
  source: PaymentLegSource,
): PaymentLegSourceRefKind {
  switch (source) {
    case "CARD":
      return "GATEWAY_PAYMENT_ID";
    case "REFERRAL_CREDIT":
      return "REFERRAL_CREDIT_USAGE_ID";
    case "WALLET":
    case "INVOICE_ACCRUAL":
    case "OVERAGE_INVOICE_ACCRUAL":
    case "INVOICE_ACCRUAL_REVERSAL":
    case "OVERAGE_INVOICE_ACCRUAL_REVERSAL":
    case "LICENSE":
      return "PROGRAM_ASSIGNMENT_ID";
    default: {
      const _exhaustive: never = source;
      throw new Error(
        `Unknown PaymentLegSource: ${_exhaustive as string} — update lib/payments/payment-legs.ts`,
      );
    }
  }
}

/**
 * Typed builder for a PaymentLeg input. Callers pass the `source` plus
 * a strongly-typed discriminated ref; the builder converts it to the
 * flat `{ source, amountPaise, sourceRef }` shape that Prisma expects
 * while keeping the semantic mapping enforced at compile time.
 *
 * Usage:
 *   makeLeg({ source: "CARD",    amountPaise: 150000, gatewayPaymentId: "pay_x" })
 *   makeLeg({ source: "WALLET",  amountPaise:  50000, programAssignmentId: "asg_x" })
 *   makeLeg({ source: "LICENSE", amountPaise:      0, programAssignmentId: "asg_x" })
 */
type PaymentLegInput =
  | {
      source: "CARD";
      amountPaise: number;
      gatewayPaymentId: string;
    }
  | {
      source: "REFERRAL_CREDIT";
      amountPaise: number;
      referralCreditUsageId: string;
    }
  | {
      source:
        "WALLET" | "INVOICE_ACCRUAL" | "OVERAGE_INVOICE_ACCRUAL" | "LICENSE";
      amountPaise: number;
      programAssignmentId: string;
    };

export function makeLeg(input: PaymentLegInput): {
  source: PaymentLegSource;
  amountPaise: number;
  sourceRef: string;
} {
  switch (input.source) {
    case "CARD":
      return {
        source: "CARD",
        amountPaise: input.amountPaise,
        sourceRef: input.gatewayPaymentId,
      };
    case "REFERRAL_CREDIT":
      return {
        source: "REFERRAL_CREDIT",
        amountPaise: input.amountPaise,
        sourceRef: input.referralCreditUsageId,
      };
    case "WALLET":
    case "INVOICE_ACCRUAL":
    case "OVERAGE_INVOICE_ACCRUAL":
    case "LICENSE":
      return {
        source: input.source,
        amountPaise: input.amountPaise,
        sourceRef: input.programAssignmentId,
      };
  }
}
