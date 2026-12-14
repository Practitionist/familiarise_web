/**
 * Payout controls that stop, cap and hold nothing, for a mocked-database suite
 * whose subject is not the controls. A suite's prisma mock serves
 * `platformPayoutConfig.findUnique` with `OPEN_CONTROLS_ROW`, an expert's
 * `findUnique` with `UNPAUSED_EXPERT`, and the mint's completed-payout
 * aggregate with `TRUSTED_EXPERT_PAYOUTS`, so no risk gate holds a mint.
 */
const LARGE_PAISE = 1_000_000_000_000;

export const OPEN_CONTROLS_ROW = {
  id: "singleton",
  payoutsStopped: false,
  autoApproveLimitPaise: LARGE_PAISE,
  perPayoutCapPaise: null,
  platformDailyCapPaise: null,
  expertDailyCapPaise: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

export const UNPAUSED_EXPERT = { payoutsPausedAt: null };

export const TRUSTED_EXPERT_PAYOUTS = {
  _count: { _all: 1 },
  _max: { amountPaise: LARGE_PAISE },
};
