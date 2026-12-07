/**
 * One transaction double for a suite that prices a subscription checkout with the real
 * pricing read and then runs a commit step against the same rows. Mock `lib/prisma` with
 * `prismaOnPricingTx()` so pricing's own transaction runs on `pricingTx`.
 */

const reads = <Method extends string>(...methods: Method[]) =>
  Object.fromEntries(methods.map((method) => [method, jest.fn()])) as Record<
    Method,
    jest.Mock
  >;

/** Every model the pricing read and the commit's payment legs touch. */
export const pricingTx = {
  /** The row lock the commit takes on the code; a case may move the clock inside it. */
  $executeRaw: jest.fn(),
  user: reads("findUnique"),
  subscriptionPlan: reads("findUnique"),
  discountCode: reads("findUnique", "update"),
  payment: reads("findMany", "count"),
  paymentLeg: reads("create"),
  referralCredit: reads("findMany"),
  referralCreditUsage: reads("aggregate"),
  referral: reads("findFirst"),
  platformFeeSchedule: reads("findFirst"),
  referralProgramConfig: reads("findUnique"),
  expertCustomerRelationship: reads("findUnique"),
  consultantFeeWaiver: reads("findFirst"),
  membership: reads("findFirst"),
};

/** `lib/prisma` whose `$transaction` runs its callback on `pricingTx`. */
export function prismaOnPricingTx(): object {
  const $transaction = (run: (tx: typeof pricingTx) => unknown) =>
    run(pricingTx);
  return { __esModule: true, default: { $transaction } };
}

const HOST = { profileId: "cp-1", userId: "u-host" };

/**
 * A published plan `plan-1` at `listPaise` sold by a verified marketplace expert to the
 * buyer `buyer`: a 20% fee, no referral, no fee waiver, no host organisation, no credits
 * and no open order.
 */
export function arrangeMarketplaceSubscription(listPaise: number): void {
  const unset = [
    pricingTx.referralProgramConfig.findUnique,
    pricingTx.referral.findFirst,
    pricingTx.expertCustomerRelationship.findUnique,
    pricingTx.consultantFeeWaiver.findFirst,
    pricingTx.membership.findFirst,
  ];
  for (const read of unset) read.mockResolvedValue(null);
  for (const list of [
    pricingTx.payment.findMany,
    pricingTx.referralCredit.findMany,
  ]) {
    list.mockResolvedValue([]);
  }
  pricingTx.referralCreditUsage.aggregate.mockResolvedValue({
    _sum: { amountPaise: null },
  });
  pricingTx.platformFeeSchedule.findFirst.mockResolvedValue({
    id: "fs-1",
    marketplaceBps: 2000,
    ownLinkBps: 1000,
  });
  pricingTx.user.findUnique.mockResolvedValue({
    id: "buyer",
    consulteeProfile: { id: "ce-1", billingStateCode: null },
  });
  pricingTx.subscriptionPlan.findUnique.mockResolvedValue({
    id: "plan-1",
    status: "PUBLISHED",
    visibility: "PUBLIC",
    archivedAt: null,
    organizationId: null,
    pricePaise: listPaise,
    priceCurrency: "INR",
    consultantProfile: {
      id: HOST.profileId,
      userId: HOST.userId,
      user: { id: HOST.userId },
      verificationStatus: "VERIFIED",
      acceptingRequests: true,
      deletedAt: null,
    },
  });
}

/**
 * The buyer signed up through another member's code and has paid for nothing yet, under a
 * live programme: 10% off a first booking up to ₹500, and credits up to 20% of the list price.
 */
export function arrangeReferredFirstPurchase(): void {
  pricingTx.referralProgramConfig.findUnique.mockResolvedValue({
    isActive: true,
    paused: false,
    monthlyBudgetPaise: 1_000_000,
    qualifyWindowDays: 30,
    discountBps: 1000,
    discountMaxPaise: 50_000,
    minOrderPaise: 0,
    redemptionCapBps: 2000,
  });
  pricingTx.referral.findFirst.mockResolvedValue({
    id: "ref-1",
    referralCode: { userId: "u-referrer" },
  });
  pricingTx.payment.count.mockResolvedValue(0);
}
