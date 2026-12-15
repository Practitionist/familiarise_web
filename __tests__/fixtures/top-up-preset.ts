/** What the Refunds tab's held top-up row sends to the issue door: its preset, naming the top-up it pays. */
export const TOP_UP_PRESET_BODY = {
  paymentId: "pay_1",
  amountPaise: 200_000,
  paysTopUp: "owed-already-held:pay_1:occ:occ_4:pay:pay_1",
} as const;
