// What the orchestrator hands the checkout transaction.

import type { CheckoutRequest } from "@/schemas/checkout";
import type { calculateAmountAndValidate } from "@/lib/payments/checkout/pricing";
import type { OrgFundingGate } from "@/lib/payments/checkout/org-funding";
import type { PreparedSeatNotice } from "@/lib/payments/checkout/booked-notice";
import type { LearnerTimeEntry, SlotBatchEntry } from "@/utils/appointmentlock";
import type { CheckoutDeadline } from "@/lib/payments/checkout/request-deadline";

export interface CheckoutCommitInput {
  validatedData: CheckoutRequest;
  userId: string;
  isMockPayment: boolean;
  mintedOrder: { id: string; client_secret: string | null };
  holdExpiresAt: Date;
  renewOrAbort: (ttl: number) => Promise<void>;
  /** The request deadline: each attempt's limits end by it, and a retry needs its floor. */
  deadline: CheckoutDeadline;
  /** Every atom the checkout's slot grants hold: the host's window and an expert buyer's own time. */
  hostTimeEntries: readonly SlotBatchEntry[];
  /** The buyer's own time in a 1:1 checkout; empty for an event seat, which may clash by design. */
  learnerTimes: readonly LearnerTimeEntry[];
  perAttemptTtl: number;
  organizationId: string | null;
  billingAccountId: string | null;
  fundingSource: OrgFundingGate["fundingSource"];
  programAssignmentId: string | null;
  callerMembershipId: string | null;
  creditEffectiveLimit: number | null;
  isOrgWalletPayment: boolean;
  isOrgInvoicedPayment: boolean;
  isOrgLicensedPayment: boolean;
  isOrgSponsoredPayment: boolean;
  isZeroAmountPayment: boolean;
  exhaustedBell: { programAssignmentId: string | null };
  priced: Awaited<ReturnType<typeof calculateAmountAndValidate>>;
  /** An event seat's booked notice on a rail with no capture, rendered before the commit opens; null otherwise. */
  preparedSeatNotice: PreparedSeatNotice | null;
  /** The paying organisation's name on an organisation-funded rail, which the learner's booked notice names unless the learner owes an overage; null otherwise. */
  paidBy: string | null;
}
