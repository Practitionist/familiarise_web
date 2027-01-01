// The org-funded gate ahead of the lock (org status, membership, consent, rail,
// credit ceiling, programme assignment, a mentorship's room), the invoice credit-limit
// check, and the refusals the checkout payer picker reads before Pay.

import {
  checkAssignee,
  SPONSOR_SEAT_MESSAGES,
} from "@/lib/api/organizations/sponsor-seat";
import type { Prisma } from "@prisma/client";

import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import type { CheckoutInput, CheckoutRequest } from "@/schemas/checkout";
import {
  getInvoiceCreditLimitPaise,
  assertVerifiedDomainOrThrow,
} from "@/lib/enterprise/governance";
import { checkConsent } from "@/lib/compliance/dpdp";
import { PURPOSE_CODES } from "@/lib/compliance/purpose-codes";
import { ENABLE_DUNNING_SUSPEND } from "@/lib/feature-flags";
import { outstandingPaiseByInvoice } from "@/lib/payments/billing/invoice-balance";
import { notEndedTestInvoiceWhere } from "@/lib/payments/billing/test-documents";
import { realPaymentWhere } from "@/lib/payments/go-live";
import { sumPaise } from "@/lib/payments/utils/money";
import { assertNoDisputePause } from "@/lib/payments/wallet-dispute";
import {
  assertOrgBillingAvailable,
  currentGstRegime,
} from "@/lib/payments/tax/gst-regime";
import {
  assertMentorshipFitsLimit,
  mentorshipLimitRefusal,
} from "@/lib/payments/checkout/mentorship-limit";
import {
  coveringSeatWhere,
  coverStartsAt,
} from "@/lib/payments/billing/covering-seat";
import {
  tellingSponsorOfLimit,
  tellSponsorLimitRefused,
} from "@/lib/payments/checkout/limit-refused-notice";
import {
  dayAndMonth,
  daysUntil,
  longDay,
} from "@/lib/dashboard/org-commerce/days";
import { isRefusal, type RefusalShape } from "@/lib/errors/refusal";
import type { CoveredPlanType, OrgStatus } from "@prisma/client";
import { COVERED_PLAN_TYPE_LABEL } from "@/lib/labels/org-labels";

/** What the organisation may owe at once: its own limit and, until we verified it, the starter limit, the lower one. */
export function invoiceCreditLimitPaise(
  creditLimitPaise: number | null,
  orgStatus: OrgStatus,
): number | null {
  const limits = [
    creditLimitPaise,
    orgStatus === "ACTIVE" ? null : getInvoiceCreditLimitPaise(),
  ].filter((limit): limit is number => limit !== null);
  return limits.length > 0 ? Math.min(...limits) : null;
}

/** {@link invoiceCreditLimitPaise} as it stands in the booking's transaction, which holds the account row. */
export async function readCreditLimitPaise(
  tx: Pick<Tx, "organization">,
  organizationId: string,
): Promise<number | null> {
  const { status, billingAccount } = await tx.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: {
      status: true,
      billingAccount: { select: { creditLimitPaise: true } },
    },
  });
  return invoiceCreditLimitPaise(
    billingAccount?.creditLimitPaise ?? null,
    status,
  );
}

/**
 * The credit limit counts the organisation's own part of the booking too, so `exposure + part > limit` refuses, and a
 * booking its member pays whole never does. Copy is in whole rupees.
 */
export function assertWithinInvoiceCreditLimit(
  exposurePaise: number,
  ownPartPaise: number,
  limitPaise: number,
): void {
  if (ownPartPaise === 0 || exposurePaise + ownPartPaise <= limitPaise) return;
  const rupees = (p: number) =>
    `₹${Math.round(p / 100).toLocaleString("en-IN")}`;
  throw Object.assign(
    new Error(
      `This booking would take the organisation past its invoice credit limit of ${rupees(limitPaise)} (${rupees(exposurePaise)} already outstanding). Outstanding invoices must be paid before new bookings.`,
    ),
    { httpStatus: 402, code: "ORG_CREDIT_LIMIT_REACHED" },
  );
}

/** The organisation changed how it pays between pricing and the booking's commit. */
export const fundingSourceChangedError = () =>
  Object.assign(
    new Error(
      "This organization's funding source changed while this booking was in progress. Please refresh and try again.",
    ),
    { httpStatus: 403, code: "ORG_CANNOT_SPONSOR" },
  );

/**
 * An org's unbilled invoice accruals NET of their refund reversal legs
 * (mirrors invoice-rollup.ts, which bills the net). The credit-limit exposure
 * and the billing page's "not yet invoiced" figure both read this.
 */
export async function readUnbilledAccrualPaise(
  db: Pick<Tx, "paymentLeg">,
  organizationId: string,
): Promise<number> {
  const accrualAgg = await db.paymentLeg.aggregate({
    where: {
      source: {
        in: [
          "INVOICE_ACCRUAL",
          "OVERAGE_INVOICE_ACCRUAL",
          // Refunds append negative *_REVERSAL siblings; without them
          // a refunded seat kept counting against the limit.
          "INVOICE_ACCRUAL_REVERSAL",
          "OVERAGE_INVOICE_ACCRUAL_REVERSAL",
        ],
      },
      payment: {
        organizationId,
        paymentStatus: "SUCCEEDED",
        billableToOrgInvoiceId: null,
        // A practice booking is never billed once the moment is set (`rollupOrgInvoiceAccruals`).
        ...realPaymentWhere(),
      },
    },
    _sum: { amountPaise: true },
  });
  return sumPaise(accrualAgg._sum.amountPaise);
}

/**
 * An org's open invoice exposure: unbilled accruals NET of
 * their refund reversal legs, plus what its unpaid invoices still owe,
 * which the credit limit counts.
 */
export async function readInvoiceExposurePaise(
  db: PrismaLike,
  organizationId: string,
): Promise<number> {
  // Sequential (never Promise.all on `tx`): under PG_POOL_MAX=1 a single
  // interactive-tx connection cannot serve concurrent queries.
  const accrued = await readUnbilledAccrualPaise(db, organizationId);
  const unpaid = await db.organizationInvoice.findMany({
    where: {
      organizationId,
      status: { in: ["ISSUED", "OVERDUE"] },
      ...notEndedTestInvoiceWhere(),
    },
    select: { id: true, totalPaise: true },
  });
  const owed = await outstandingPaiseByInvoice(db, unpaid);
  return [...owed.values()].reduce((sum, paise) => sum + paise, accrued);
}

/** The overdue invoices for which new bookings on the organisation's money are stopped. */
export const suspendingInvoiceWhere = (organizationId: string) =>
  ({
    organizationId,
    status: "OVERDUE",
    dunningSuspendedAt: { not: null },
    ...notEndedTestInvoiceWhere(),
  }) satisfies Prisma.OrganizationInvoiceWhereInput;

export const PROGRAM_ASSIGNMENT_INACTIVE = "PROGRAM_ASSIGNMENT_INACTIVE";

/** The refusal sentence when no active programme assignment covers `planType`. */
export function noCoveringAssignmentMessage(planType: CoveredPlanType): string {
  const bookings = `${COVERED_PLAN_TYPE_LABEL[planType].toLowerCase()} bookings`;
  return `No active program assignment covers this booking. Ask your organisation admin to assign you to a Program that covers ${bookings}.`;
}

/** The member's cover starts later: a booking counts on the day it is made, so it waits for that day. */
export const PROGRAM_COVER_NOT_STARTED = "PROGRAM_COVER_NOT_STARTED";

/** The refusal of a member with no covering seat today: the day theirs starts, when one will. */
async function noCoverRefusal(
  member: Parameters<typeof coverStartsAt>[1],
): Promise<RefusalShape> {
  const startsAt = await coverStartsAt(prisma, member, new Date());
  if (!startsAt) {
    return {
      code: PROGRAM_ASSIGNMENT_INACTIVE,
      message: noCoveringAssignmentMessage(member.planType),
    };
  }
  const iso = startsAt.toISOString();
  // The year only when the day alone would be read as an earlier one.
  const day = daysUntil(iso) < 365 ? dayAndMonth(iso) : longDay(iso);
  return {
    code: PROGRAM_COVER_NOT_STARTED,
    message: `Your cover starts on ${day}. You can book then, or pay yourself now.`,
  };
}

/**
 * The member's active assignment at this organisation, today, whose Program
 * and contract are ACTIVE and whose `coveredPlanTypes` include `planType`
 * (empty covers everything).
 */
export function findCoveringAssignment(
  orgMembershipId: string,
  organizationId: string,
  planType: CoveredPlanType,
): Promise<{ id: string; programId: string } | null> {
  return prisma.programAssignment.findFirst({
    where: coveringSeatWhere(
      { orgMembershipId, organizationId, planType },
      new Date(),
    ),
    orderBy: { periodEnd: "desc" },
    select: { id: true, programId: true },
  });
}

/**
 * The refusal checkout would give this member for billing this plan to the organisation now, on programme
 * coverage, a mentorship's room under a programme that blocks or GST registration; null when none refuses.
 */
export async function orgFundingRefusal(
  organizationId: string,
  orgMembershipId: string,
  planType: CoveredPlanType,
  planId: string,
): Promise<RefusalShape | null> {
  const account = await prisma.billingAccount.findUnique({
    where: { ownerOrgId: organizationId },
    select: { fundingSource: true },
  });
  // The PERSONAL rail is the learner's own card; no gate here applies to it.
  if ((account?.fundingSource ?? "PERSONAL") === "PERSONAL") return null;

  const assignment = await findCoveringAssignment(
    orgMembershipId,
    organizationId,
    planType,
  );
  if (!assignment) {
    return noCoverRefusal({ orgMembershipId, organizationId, planType });
  }
  // Checkout's own order: the limit before the GST registration.
  if (planType === "MENTORSHIP") {
    const overLimit = await mentorshipLimitRefusal(prisma, {
      programAssignmentId: assignment.id,
      planId,
    });
    if (overLimit) {
      const { limitUsedUp, ...refusal } = overLimit;
      // The picker then never lets the member press Pay, so this answer is their refusal.
      if (limitUsedUp) await tellSponsorLimitRefused(assignment.id);
      return refusal;
    }
  }
  try {
    assertOrgBillingAvailable(currentGstRegime());
  } catch (error) {
    if (isRefusal(error)) return error.toShape();
    throw error;
  }
  return null;
}

/**
 * What the pre-lock org gate resolved. `validatedData` comes back with its
 * referral credits stripped when an org funds the booking.
 */
export interface OrgFundingGate {
  organizationId: string | null;
  /** The organisation an organisation-funded booking's notice names as its payer. */
  organizationName: string | null;
  billingAccountId: string | null;
  fundingSource: "PERSONAL" | "WALLET" | "INVOICE" | "LICENSE" | null;
  programAssignmentId: string | null;
  fundingProgramId: string | null;
  callerMembershipId: string | null;
  creditEffectiveLimit: number | null;
  referralCreditsDropped: boolean;
  validatedData: CheckoutRequest;
}

export async function resolveOrgFunding(
  validatedData: CheckoutRequest,
  userId: string,
  appointmentType: Exclude<CheckoutInput["appointmentType"], "TRIAL">,
): Promise<OrgFundingGate> {
  // Enterprise (Arch 4-Modified): resolve org + Program context up-front.
  //
  //   fundingSource=PERSONAL → org is tagged for reporting only; learner pays.
  //   fundingSource=WALLET   → debit BillingAccount.walletBalancePaise atomically.
  //   fundingSource=INVOICE  → accrue to the org's monthly invoice.
  //   fundingSource=LICENSE  → absorbed by a LICENSED_SEAT program, amount=0.
  //
  // Every non-PERSONAL path also requires an ACTIVE `ProgramAssignment`
  // whose Program covers the current `appointmentType` — that's the source
  // of truth for "is this booking sponsored?". A missing assignment on a
  // WALLET/INVOICE/LICENSE org fails closed: we refuse rather than
  // silently bill the learner's card.
  let organizationId: string | null = null;
  let organizationName: string | null = null;
  let billingAccountId: string | null = null;
  let fundingSource: "PERSONAL" | "WALLET" | "INVOICE" | "LICENSE" | null =
    null;
  let programAssignmentId: string | null = null;
  // Program behind the assignment above; feeds the curated-panel
  // check in revalidateInsideLock.
  let fundingProgramId: string | null = null;
  let callerMembershipId: string | null = null;
  // The INVOICE credit limit as priced; the booking transaction reads it again and checks that one.
  let creditEffectiveLimit: number | null = null;
  // Set when org funding strips the buyer's referral credits; the UI says so.
  let referralCreditsDropped = false;

  if (validatedData.organizationId) {
    const org = await prisma.organization.findUnique({
      where: { id: validatedData.organizationId },
      select: {
        id: true,
        name: true,
        status: true,
        canSponsor: true,
        billingAccount: {
          select: {
            id: true,
            fundingSource: true,
            creditLimitPaise: true,
            walletBalancePaise: true,
          },
        },
      },
    });
    if (!org) {
      throw new Error("Organization not found.");
    }
    // PR-1d: PENDING_VERIFICATION orgs may transact for INVOICE bookings
    // under the credit-limit gate (#687 invoice-fraud guard). Anything
    // else still requires fully ACTIVE status.
    // #1582 B-P1-01c — typed 403s; the pre-tx twins of the in-tx re-checks.
    if (org.status !== "ACTIVE" && org.status !== "PENDING_VERIFICATION") {
      throw Object.assign(
        new Error(
          `Organization is ${org.status.toLowerCase()}; cannot process bookings.`,
        ),
        { httpStatus: 403, code: "ORG_NOT_OPERATIONAL" },
      );
    }
    if (!org.canSponsor) {
      throw Object.assign(
        new Error(
          "This organization is not configured to sponsor bookings (canSponsor=false).",
        ),
        { httpStatus: 403, code: "ORG_CANNOT_SPONSOR" },
      );
    }

    // SECURITY: Verify the caller is an active OrgMembership of this org, before anything about what it owes.
    const callerMembership = await prisma.orgMembership.findUnique({
      where: { userId_organizationId: { userId, organizationId: org.id } },
      select: { persona: true, status: true, id: true },
    });
    if (!callerMembership || callerMembership.status !== "ACTIVE") {
      // qa-1753 — the pre-tx twin of the in-tx check carries the same code.
      throw Object.assign(
        new Error("You are not an active member of this organization."),
        { httpStatus: 403, code: "ORG_MEMBERSHIP_REQUIRED" },
      );
    }

    // #812 — dunning-suspend gate (config-gated, default off). The dunning cron's
    // Stage 3 stamps OrganizationInvoice.dunningSuspendedAt once an invoice is
    // unpaid past the grace window; while any such invoice is still OVERDUE, new
    // sponsored bookings for the org are blocked until it is paid. Paying the
    // invoice clears its OVERDUE status, which lifts this gate naturally.
    if (ENABLE_DUNNING_SUSPEND) {
      const suspended = await prisma.organizationInvoice.findFirst({
        where: suspendingInvoiceWhere(org.id),
        select: { invoiceNumber: true },
        // #750 — cite the OLDEST overdue invoice in the block message, not an
        // arbitrary one.
        orderBy: { dueDate: "asc" },
      });
      if (suspended) {
        // #1467 — same shape as the assignment refusal below: a bare Error here
        // would 500 the moment the flag is switched on. 402 because the block is
        // lifted by paying money that is already owed, which is exactly what
        // Payment Required means to the buyer's client.
        throw Object.assign(
          new Error(
            `This organization has an overdue invoice (${suspended.invoiceNumber}) and is suspended from new sponsored bookings until it is paid.`,
          ),
          { httpStatus: 402, code: "BILLING_SUSPENDED_DUNNING" },
        );
      }
    }

    if ((org.billingAccount?.fundingSource ?? "PERSONAL") !== "PERSONAL") {
      await assertNoDisputePause(prisma, org.id);
    }

    // #701 — DPDP consent gate. The member is having a session booked + paid on
    // their behalf by the org; require a live SESSION_BOOKING consent artifact
    // before processing it. Fail-closed (checkConsent is false with no artifact).
    if (
      !(await checkConsent({
        userId,
        purposeCode: PURPOSE_CODES.SESSION_BOOKING,
      }))
    ) {
      throw Object.assign(
        new Error(
          "Your organisation needs your permission to book sessions for you. You can give it in Settings › Account › Data consent.",
        ),
        {
          httpStatus: 403,
          code: "CONSENT_REQUIRED",
          purposeCode: "SESSION_BOOKING",
        },
      );
    }

    organizationId = org.id;
    organizationName = org.name;
    callerMembershipId = callerMembership.id;
    billingAccountId = org.billingAccount?.id ?? null;
    fundingSource = org.billingAccount?.fundingSource ?? "PERSONAL";
    // Org money funds LEARNER memberships only, never an operator's own booking.
    if (
      fundingSource !== "PERSONAL" &&
      !checkAssignee(callerMembership, callerMembership.id, null).ok
    ) {
      throw Object.assign(new Error(SPONSOR_SEAT_MESSAGES.ROLE), {
        httpStatus: 409,
        code: "SPONSOR_SEAT_ROLE",
      });
    }

    // Block personal referral credits on org-funded bookings.
    if (validatedData.useReferralCredits && fundingSource !== "PERSONAL") {
      validatedData = { ...validatedData, useReferralCredits: false };
      referralCreditsDropped = true;
    }

    if (fundingSource === "INVOICE") {
      // K-02 / #687 — an org may not accrue INVOICE debt without a verified
      // domain. The credit-limit gate below caps unverified-STATUS orgs; this
      // asserts the orthogonal domain-ownership proof (OrgDomainClaim), the
      // gate governance.ts documents for INVOICE funding but had no caller.
      await assertVerifiedDomainOrThrow(prisma, org.id, "INVOICE_FUNDING");

      creditEffectiveLimit = invoiceCreditLimitPaise(
        org.billingAccount?.creditLimitPaise ?? null,
        org.status,
      );
    }

    // Resolve a currently-active ProgramAssignment for this member that
    // covers the appointment type. The assignment's Program must be
    // ACTIVE and attached to an ACTIVE contract still within its
    // effectiveFrom..effectiveTo window. The Program's
    // `coveredPlanTypes` array filters which appointment types it
    // sponsors (empty array = covers everything).
    // For PERSONAL funding, an active ProgramAssignment is optional (enables
    // curated-panel and cap/overage governance when assigned, while allowing
    // unassigned personal bookings to proceed).
    if (
      fundingSource !== "PERSONAL" ||
      Boolean(prisma.programAssignment?.findFirst)
    ) {
      const assignment = await findCoveringAssignment(
        callerMembership.id,
        org.id,
        appointmentType,
      );

      if (!assignment && fundingSource !== "PERSONAL") {
        const { code, message } = await noCoverRefusal({
          orgMembershipId: callerMembership.id,
          organizationId: org.id,
          planType: appointmentType,
        });
        throw Object.assign(new Error(message), { httpStatus: 409, code });
      }
      if (assignment) {
        programAssignmentId = assignment.id;
        fundingProgramId = assignment.programId;
        if (appointmentType === "MENTORSHIP" && fundingSource !== "PERSONAL") {
          await tellingSponsorOfLimit(assignment.id, () =>
            assertMentorshipFitsLimit(prisma, {
              programAssignmentId: assignment.id,
              planId: validatedData.planId,
            }),
          );
        }
      }
    }
  }

  return {
    organizationId,
    organizationName,
    billingAccountId,
    fundingSource,
    programAssignmentId,
    fundingProgramId,
    callerMembershipId,
    creditEffectiveLimit,
    referralCreditsDropped,
    validatedData,
  };
}
