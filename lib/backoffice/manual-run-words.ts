import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

const { refund, pay, cancel } = TYPED_CONFIRM_WORDS;
type ManualRunWord = typeof refund | typeof pay | typeof cancel;

/**
 * The word an operator types to run a job by hand, by registry slug: every job that can send a refund or
 * a payout, record a refund the refund sweep then sends, or cancel a booking. A scheduled run asks for nothing.
 */
export const MANUAL_RUN_WORDS: Readonly<
  Partial<Record<string, ManualRunWord>>
> = {
  "process-payouts": pay,
  // A staged payout the gateway never received is sent again.
  "handle-stuck-payouts": pay,

  "settle-platform-incidents": refund,
  "settle-cancelled-sessions": refund,
  "expire-stale-requests": refund,
  "retry-auto-refunds": refund,
  "reconcile-orphaned-payments": refund,
  // A paid booking whose session already started is closed for a refund.
  "reconcile-orphaned-confirmations": refund,
  // Confirming a no-show refunds the learner.
  "auto-complete-appointments": refund,
  // A conduct removal nobody reviewed in time is refunded.
  "support-sla-sweep": refund,
  // A settled refund can leave a member's overage charge owed back.
  "reconcile-refunds": refund,
  // Each of these can find a capture whose order is closed or whose item cannot be granted, and send it back.
  "reconcile-payment-status": refund,
  "reconcile-standalone-purchases": refund,
  "sweep-stuck-webhook-events": refund,
  "drain-vendor-revocations": refund,
  // A top-up captured after its organisation can no longer hold it goes back to the card.
  "abandoned-org-top-ups": refund,
  "sweep-orphaned-topup-captures": refund,

  "maintenance-booking-remediation": cancel,
  "expire-unpaid-trials": cancel,
  // A new dispute cancels a plan's upcoming sessions, and a lost one ends the seat.
  "reconcile-disputes": cancel,
};

/** What each word's banner says above the confirm. */
export const MANUAL_RUN_WARNING: Readonly<Record<ManualRunWord, string>> = {
  [refund]:
    "This run can refund more than one person. A refund that has been sent cannot be taken back.",
  [pay]:
    "This run can send payouts to more than one person. A payout that has been sent cannot be taken back.",
  [cancel]:
    "This run can cancel bookings for more than one person. A cancelled booking is not restored.",
};
