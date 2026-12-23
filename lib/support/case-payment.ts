/** Which payments a case may act on, and which one a case opened from a booking is about. */
import type { Prisma, SupportCase } from "@prisma/client";

type CaseOwner = Pick<
  SupportCase,
  "ownershipScope" | "requesterUserId" | "organizationId"
>;

/** The payments inside the case's financial scope: its requester's own, or its organisation's. */
export function financialPaymentScope(
  supportCase: CaseOwner,
): Prisma.PaymentWhereInput {
  if (supportCase.ownershipScope === "PERSONAL")
    return { userId: supportCase.requesterUserId };
  const organizationId = supportCase.organizationId;
  // An organisation case with no organisation matches no payment.
  if (!organizationId) return { OR: [] };
  if (supportCase.ownershipScope === "ORG_BILLING")
    return { billingAccount: { ownerOrgId: organizationId } };
  return {
    OR: [
      { billingAccount: { ownerOrgId: organizationId } },
      { hostOrganizationId: organizationId },
      { organizationEarnings: { some: { organizationId } } },
    ],
  };
}

/**
 * The captured payment a case opened from a booking is about; null for a case on no booking. A class
 * or webinar holds a payment per person, so only the requester's own is the case's there.
 */
export function bookingPaymentWhere(
  supportCase: CaseOwner & Pick<SupportCase, "appointmentId">,
): Prisma.PaymentWhereInput | null {
  if (!supportCase.appointmentId) return null;
  return {
    appointmentId: supportCase.appointmentId,
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    AND: [
      financialPaymentScope(supportCase),
      {
        OR: [
          { userId: supportCase.requesterUserId },
          { appointment: { webinarId: null, classId: null } },
        ],
      },
    ],
  };
}
