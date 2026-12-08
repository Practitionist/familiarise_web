// Money result-extension map for the Prisma client. Extracted from lib/prisma.ts
// so the connection/client setup there stays readable; this is the mechanical
// BigInt/Decimal -> number conversion applied via $extends({ result }).
// #780 — money is BigInt at the DB column (int4 ceiling ₹2.14cr was the v3
// audit's #1 finding), number at the JS boundary (MAX_SAFE_INTEGER ≈ ₹90 lakh
// crore). Every BigInt column is converted on read here so no bigint ever
// reaches JSON/Zod/Razorpay. Aggregations (_sum/groupBy) bypass result
// extensions — wrap those reads in sumPaise() from lib/payments/utils/money.
// A drift test asserts this map covers every BigInt column in the schema.
function f<K extends string>(field: K) {
  return {
    needs: { [field]: true } as { [P in K]: true },
    compute: (row: { [P in K]: bigint }) => Number(row[field]),
  };
}

function fn<K extends string>(field: K) {
  return {
    needs: { [field]: true } as { [P in K]: true },
    compute: (row: { [P in K]: bigint | null }) => {
      const v = row[field];
      return v === null ? null : Number(v);
    },
  };
}

// #781 §C — nullable Decimal → number. Prisma.Decimal instances can't cross
// the RSC boundary; FX snapshots are 6-dp, well within double precision.
function dn<K extends string>(field: K) {
  return {
    needs: { [field]: true } as { [P in K]: true },
    compute: (row: { [P in K]: { toNumber(): number } | null }) => {
      const v = row[field];
      return v === null ? null : v.toNumber();
    },
  };
}

export const moneyResultExtensions = {
  supportFinancialRecommendation: { amountPaise: f("amountPaise") },
  billingAccount: {
    walletBalancePaise: fn("walletBalancePaise"),
    creditLimitPaise: fn("creditLimitPaise"),
    minBalancePaise: fn("minBalancePaise"),
  },
  billingSubscription: {
    ratePerSeatPaise: fn("ratePerSeatPaise"),
    flatFeePaise: fn("flatFeePaise"),
  },
  walletTopUp: { amountPaise: f("amountPaise") },
  licensedSeatConfig: {
    ratePerSeatPaise: f("ratePerSeatPaise"),
    priceCapPerEngagementPaise: fn("priceCapPerEngagementPaise"),
    maxOveragePerCyclePaise: fn("maxOveragePerCyclePaise"),
  },
  creditPoolConfig: {
    creditBudgetPaise: f("creditBudgetPaise"),
    priceCapPerEngagementPaise: fn("priceCapPerEngagementPaise"),
    maxOveragePerCyclePaise: fn("maxOveragePerCyclePaise"),
  },
  programAssignment: { consumedPaise: f("consumedPaise") },
  bookingUtilization: { priceAtBookingPaise: f("priceAtBookingPaise") },
  rateCard: {
    minGrossPaise: fn("minGrossPaise"),
    maxGrossPaise: fn("maxGrossPaise"),
  },
  organizationEarnings: {
    grossAmountPaise: f("grossAmountPaise"),
    platformFeePaise: f("platformFeePaise"),
    orgSharePaise: f("orgSharePaise"),
    consultantSharePaise: f("consultantSharePaise"),
    refundedAmountPaise: f("refundedAmountPaise"),
  },
  organizationPayout: {
    amountPaise: f("amountPaise"),
    grossRevenuePaise: f("grossRevenuePaise"),
    platformFeePaise: f("platformFeePaise"),
    refundsPaise: f("refundsPaise"),
    netPayoutPaise: f("netPayoutPaise"),
    tdsAmountPaise: fn("tdsAmountPaise"),
    clawbackAmountPaise: f("clawbackAmountPaise"),
  },
  organizationInvoice: {
    inrEquivalentPaise: f("inrEquivalentPaise"),
    subtotalPaise: f("subtotalPaise"),
    igstPaise: f("igstPaise"),
    cgstPaise: f("cgstPaise"),
    sgstPaise: f("sgstPaise"),
    totalPaise: f("totalPaise"),
  },
  organizationInvoiceReceipt: { amountPaise: f("amountPaise") },
  invoiceLineItem: {
    unitPricePaise: f("unitPricePaise"),
    taxPaise: fn("taxPaise"),
  },
  purchaseOrder: {
    totalAmountPaise: f("totalAmountPaise"),
    remainingAmountPaise: f("remainingAmountPaise"),
  },
  usageLedgerEntry: { priceAtBookingPaise: f("priceAtBookingPaise") },
  ledgerEntry: { amountPaise: f("amountPaise") },
  gatewaySettlementLine: {
    amountPaise: f("amountPaise"),
    feePaise: f("feePaise"),
    taxPaise: f("taxPaise"),
    debitPaise: f("debitPaise"),
    creditPaise: f("creditPaise"),
  },
  consultationPlan: { pricePaise: f("pricePaise") },
  consultation: { agreedPricePaise: fn("agreedPricePaise") },
  trial: { agreedPricePaise: fn("agreedPricePaise") },
  mentorshipPlan: {
    pricePaise: f("pricePaise"),
    trialPricePaise: f("trialPricePaise"),
  },
  webinarPlan: { pricePaise: f("pricePaise") },
  classPlan: { pricePaise: f("pricePaise") },
  recording: {
    fileSize: fn("fileSize"),
    // #366 marketplace — nullable sale price (set only when listed).
    listPricePaise: fn("listPricePaise"),
  },
  recordingPurchase: { amountPaise: f("amountPaise") },
  multipartUpload: { sizeBytes: f("sizeBytes") },
  digitalProduct: { pricePaise: f("pricePaise") },
  digitalProductPriceChange: { pricePaise: f("pricePaise") },
  digitalProductAsset: { sizeBytes: f("sizeBytes") },
  digitalProductPurchase: { amountPaise: f("amountPaise") },
  payment: {
    amountPaise: f("amountPaise"),
    originalAmountPaise: f("originalAmountPaise"),
    taxAmountPaise: f("taxAmountPaise"),
    welcomeDiscountPaise: fn("welcomeDiscountPaise"),
    refundOwedPaise: fn("refundOwedPaise"),
    exchangeRateAtCheckout: dn("exchangeRateAtCheckout"),
  },
  paymentLeg: { amountPaise: f("amountPaise") },
  refund: {
    amountPaise: f("amountPaise"),
    exchangeRateAtRefund: dn("exchangeRateAtRefund"),
  },
  parkedCapture: {
    amountMinor: f("amountMinor"),
    refundedMinor: f("refundedMinor"),
    claimAmountMinor: fn("claimAmountMinor"),
  },
  parkedCaptureRefund: { amountMinor: f("amountMinor") },
  dispute: {
    amountPaise: f("amountPaise"),
    deductedAmountPaise: fn("deductedAmountPaise"),
  },
  expertEarnings: {
    grossAmount: f("grossAmount"),
    platformFeePaise: f("platformFeePaise"),
    consultantSharePaise: f("consultantSharePaise"),
    refundedShareAmount: f("refundedShareAmount"),
  },
  expertPayout: {
    amount: f("amount"),
    tdsDeducted: f("tdsDeducted"),
    netAmount: fn("netAmount"),
    // W1a — the clawback counter crosses the JS boundary as a number, like
    // organizationPayout's own clawback mapping.
    clawbackAmountPaise: f("clawbackAmountPaise"),
    tdsCarryPaise: f("tdsCarryPaise"),
    tdsCreditPaise: f("tdsCreditPaise"),
  },
  tDSRecord: {
    cumulativeAmountCredited: f("cumulativeAmountCredited"),
    tdsDeducted: f("tdsDeducted"),
  },
  tdsRate: { thresholdPaise: fn("thresholdPaise") },
  creditNote: {
    subtotalPaise: f("subtotalPaise"),
    igstPaise: f("igstPaise"),
    cgstPaise: f("cgstPaise"),
    sgstPaise: f("sgstPaise"),
    totalPaise: f("totalPaise"),
  },
  consumerInvoice: {
    taxableValuePaise: f("taxableValuePaise"),
    cgstPaise: f("cgstPaise"),
    sgstPaise: f("sgstPaise"),
    igstPaise: f("igstPaise"),
    totalPaise: f("totalPaise"),
  },
  consumerCreditNote: {
    taxableValuePaise: f("taxableValuePaise"),
    cgstPaise: f("cgstPaise"),
    sgstPaise: f("sgstPaise"),
    igstPaise: f("igstPaise"),
    totalPaise: f("totalPaise"),
  },
  tdsAdjustment: { amountPaise: f("amountPaise") },
  discountCode: { maxDiscountPaise: fn("maxDiscountPaise") },
  referralProgramConfig: {
    monthlyBudgetPaise: f("monthlyBudgetPaise"),
    currentMonthSpentPaise: f("currentMonthSpentPaise"),
    referrerRewardPaise: f("referrerRewardPaise"),
    discountMaxPaise: f("discountMaxPaise"),
    minOrderPaise: f("minOrderPaise"),
    perReferrerYearlyCapPaise: f("perReferrerYearlyCapPaise"),
    expertReferralBudgetPaise: f("expertReferralBudgetPaise"),
  },
  platformPricingConfig: {
    minTrialPricePaise: f("minTrialPricePaise"),
  },
  referralCode: {
    referrerRewardPaise: fn("referrerRewardPaise"),
    refereeRewardPaise: fn("refereeRewardPaise"),
    totalEarnedPaise: f("totalEarnedPaise"),
    yearRewardPaise: f("yearRewardPaise"),
  },
  referral: {
    referrerRewardAmountPaise: fn("referrerRewardAmountPaise"),
    refereeRewardAmountPaise: fn("refereeRewardAmountPaise"),
  },
  referralCredit: {
    amountPaise: f("amountPaise"),
    usedAmountPaise: f("usedAmountPaise"),
    remainingAmountPaise: f("remainingAmountPaise"),
  },
  referralCreditUsage: {
    amountPaise: f("amountPaise"),
    originalAmountPaise: f("originalAmountPaise"),
    restoredAmountPaise: f("restoredAmountPaise"),
  },
  orgDataExportJob: { fileSizeBytes: fn("fileSizeBytes") },
  orgDataExportArtifact: { fileSizeBytes: fn("fileSizeBytes") },
  overageEvent: {
    marginalPaise: f("marginalPaise"),
    basePaise: f("basePaise"),
    surchargePaise: f("surchargePaise"),
  },
  opsActionProposal: { amountPaise: fn("amountPaise") },
};
