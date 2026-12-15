/** A payment with no booked DISCOUNT and no earlier refund's GST. */
export const refundReversalBasis = async () => ({
  discountBackPaise: 0,
  gstReversedPaise: 0,
  discountBookedPaise: 0,
  discountRemainingPaise: 0,
});
