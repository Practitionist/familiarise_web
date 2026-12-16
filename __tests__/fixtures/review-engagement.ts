/** A settled payment with nothing returned, in the shape the review engagement selects read. */
export function engagementPayment(
  appointmentId: string,
  amountPaise: number | bigint,
) {
  return {
    appointmentId,
    paymentStatus: "SUCCEEDED" as const,
    deletedAt: null,
    amountPaise,
    originalAmountPaise: amountPaise,
    legs: [],
    refunds: [],
    disputes: [],
    creditUsages: [],
  };
}
