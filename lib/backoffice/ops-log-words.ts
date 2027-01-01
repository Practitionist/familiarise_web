/**
 * The activity log in words: what each action did, what kind of record it was
 * about, and each value it changed. Client-safe; an action with no words here
 * still reads as its own name, spaced out.
 */

import { formatOperatorInstant } from "@/lib/time/operator-zone";
import { humanizeEnum } from "@/lib/ui/tone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

/** Every action the log can hold, in words; an activity-log test checks the routes against it. */
export const ACTION_WORDS: Record<string, string> = {
  "announcement.create": "Made an announcement",
  "announcement.delete": "Deleted an announcement",
  "announcement.update": "Changed an announcement",
  "appointment.cancel.platform": "Cancelled a booking",
  "appointment.reschedule.platform": "Moved a booking",
  "appointment.seat.liftRemoval": "Let someone back into a session",
  "billing-account.update": "Changed how an organisation pays us",
  "blogSubmission.decide": "Decided on an article",
  "blogSubmission.publish": "Published an article",
  "blogSubmission.sensitivity": "Changed how sensitive an article is",
  "booking.allocate": "Set the time of a booking",
  "booking.payment-reminder": "Reminded someone to pay",
  "chat.channel.create": "Opened a chat",
  "chat.team.join": "Joined a team chat",
  "class.cancel-series": "Cancelled a whole class",
  "class.cancel-session": "Cancelled one class session",
  "class.delete": "Deleted a class",
  "class.make-up": "Set a new time for a missed class session",
  "class.note": "Wrote a note on a class",
  "class.reliability.apply": "Marked a class as unreliable",
  "class.reliability.clear": "Took the unreliable mark off a class",
  "class.skip-make-up": "Refunded a missed class session",
  "class.update": "Changed a class",
  "data-breach.record-board-notice": "Noted that we told the privacy board",
  "data-breach.record-board-report": "Noted our report to the privacy board",
  "data-breach.record-people-notice": "Noted that we told the people affected",
  "data-breach.report": "Reported a privacy breach",
  "digitalProduct.report.dismiss": "Set aside a report about a product",
  "digitalProduct.takedown": "Took down a product",
  "digitalProductReview.dismissReport":
    "Set aside a report about a product review",
  "digitalProductReview.remove": "Removed a product review",
  "digitalProductReview.removeReply": "Removed a reply to a product review",
  "discountCode.create": "Made a discount code",
  "discountCode.update": "Changed a discount code",
  "dispute.assign": "Changed who has a dispute",
  "dispute.draft": "Saved evidence for a dispute",
  "dispute.record-deduction": "Noted what a dispute took",
  "dispute.submit": "Sent evidence to the bank",
  "document.removal.decline": "Kept a file someone asked to remove",
  "document.removal.remove": "Removed a file",
  "earnings.hold": "Held an expert’s pay",
  "earnings.release": "Let go of an expert’s held pay",
  "earnings.release-top-up": "Let go of the pay an extra refund held",
  "email.retry": "Sent an email again",
  "emailQuota.setPlanLimit": "Changed our email limits",
  "erasure.open": "Opened an erasure request for someone",
  "erasure.agree": "Agreed to an erasure a colleague opened",
  "erasure.disagree": "Refused an erasure a colleague opened",
  "erasure.warn-again": "Told an account’s holder again about an erasure",
  "erasure.process": "Erased someone’s account",
  "erasure.reject": "Refused to erase an account",
  "expertDebt.repay": "Noted money an expert paid back",
  "expertDebt.writeOff": "Cancelled what an expert owed us",
  "feeSchedule.approve": "Approved new fees",
  "feeSchedule.propose": "Proposed new fees",
  "feedback.status": "Marked feedback",
  "fleet-switch.set": "Changed where jobs run",
  "disputeFeeCredit.sent": "Noted a bank fee sent back",
  "invoiceCredit.sent": "Noted unused invoice credit sent back",
  "gatewayReceivable.settle": "Closed money the bank took twice",
  "incident.declare": "Said our side was broken",
  "incident.settle": "Finished putting an outage right",
  "lead.transition": "Moved an organisation enquiry on",
  "ledger.reconcile": "Checked our books",
  "maintenance.booking-remediation.confirm":
    "Cancelled bookings from when the site was closed",
  "maintenance.transition": "Opened, paused or closed the site",
  "maintenance.offline-activated": "Took the site offline",
  "mentorships.ops.mutate": "Changed a mentorship",
  "moderation.report.open-case": "Opened a case from a report",
  "moderation.report.update": "Worked on a report",
  "moderation.review.remove": "Removed a review",
  "moderation.review.remove-reply": "Removed a reply to a review",
  "moderation.unban": "Let a banned person back",
  "newsletter.broadcast": "Sent a newsletter",
  "newsletter.export": "Downloaded the newsletter list",
  "org-invoice.create": "Made an organisation invoice",
  "org-invoice.issue-draft": "Sent a draft invoice",
  "org-invoice.record-bank-transfer": "Noted a bank transfer on an invoice",
  "org-invoice.void": "Cancelled an organisation invoice",
  "orgPayout.approve": "Approved an organisation’s payout",
  "orgPayout.hold": "Held an organisation’s payout",
  "orgPayout.release": "Let go of an organisation’s held payout",
  "orgPayout.resolve-not-paid": "Marked an organisation’s payout as not paid",
  "orgPayout.resolve-paid": "Matched an organisation’s payout at Razorpay",
  "organization.reactivate": "Let an organisation back",
  "organization.reject": "Refused an organisation",
  "organization.suspend": "Suspended an organisation",
  "organization.verify": "Approved an organisation",
  "overage.settle-to-org": "Moved an extra session to the organisation’s bill",
  "payment.recover": "Refunded a payment that had no booking",
  "payout.approve": "Approved a payout",
  "payout.batchCreate": "Made the week’s payouts",
  "payout.process": "Sent a payout",
  "payout.reject": "Refused a payout",
  "payout.resolve-not-paid": "Marked a payout as not paid",
  "payout.resolve-paid": "Matched a payout at Razorpay",
  "payoutAccount.name.approve": "Said a bank account is theirs",
  "payoutAccount.name.refuse": "Said a bank account isn’t theirs",
  "payoutAccount.unfreeze": "Unfroze someone’s payouts",
  "payoutAccount.validation.read": "Asked the bank again about an account",
  "payoutControls.resume": "Started payouts again",
  "payoutControls.stop": "Stopped all payouts",
  "payoutControls.update": "Changed the payout limits",
  "payouts.dailyCapBypass": "Let one payout past the daily limit",
  "payouts.expertPause": "Paused one expert’s payouts",
  "payouts.expertResume": "Started one expert’s payouts again",
  "reconcile.run": "Ran a money check",
  "recording-source.set": "Changed how a session is recorded",
  "recording.delete": "Deleted a recording",
  "recording.rename": "Renamed a recording",
  "privacy.export-link": "Sent someone a link to their data",
  "privacy.identity-code": "Sent someone a code to check who they are",
  "referrals.config.update": "Changed the referral programme",
  "referrals.credit.issue": "Gave someone credit",
  "referrals.credit.reverse": "Took back credit",
  "referrals.founding-waiver.grant": "Gave an early expert free sessions",
  "referrals.review.release": "Let a held referral count",
  "referrals.review.void": "Refused a held referral",
  "referrals.waiver.mutate": "Changed an expert’s free sessions",
  "refund.credits": "Gave sessions back",
  "refund.credits.close": "Closed a request for sessions back",
  "refund.event": "Refunded everyone at an event",
  "refund.issue": "Refunded a payment",
  "refund.override": "Refunded another share than the policy’s",
  "refund.parked-capture": "Refunded a payment with no booking",
  "refund.unrecorded-share": "Refunded a missing share",
  "refund.unrecorded-share.close": "Closed a missing share",
  "session.confirm-outcome": "Confirmed how a session went",
  "session.reread-attendance": "Read who joined a session again",
  "session.set-outcome": "Set how a session went",
  "sso-enforcement.disable": "Stopped asking for company sign-in",
  "sso-enforcement.enable": "Made company sign-in the only way in",
  "sso-provider.approve": "Approved a company sign-in",
  "sso-provider.revoke": "Turned off a company sign-in",
  "support.case.release-holds": "Let go of the pay a case held",
  "support.chat.intervene.end": "Left a booking’s chat",
  "support.chat.intervene.start": "Joined a booking’s chat",
  "support.chat.message.post": "Wrote in a booking’s chat",
  "support.chat.read.end": "Stopped reading a booking’s chat",
  "support.chat.read.grant": "Opened a booking’s chat to read",
  "support.complaint.record": "Noted a complaint",
  "support.hold.apply": "Kept a case’s records",
  "support.hold.release": "Stopped keeping a case’s records",
  "support.recommendation.void": "Took back a refund recommendation",
  "support.refund.review": "Decided on a case’s refund",
  "sweep.settle-session": "Settled a cancelled class session",
  "sweep.unallocated-48h": "Cancelled a booking nobody gave a time",
  "system-job.run": "Ran a job by hand",
  "taxInfo.pan.reject": "Refused a PAN",
  "taxInfo.pan.verify": "Checked a PAN",
  "tds.filing.record": "Noted a TDS filing",
  "team.member.change-role": "Changed a colleague’s role",
  "team.member.create": "Added someone to the team",
  "team.member.reactivate": "Let a colleague back",
  "team.member.reset-2fa": "Reset a colleague’s two-step sign-in",
  "team.member.setup-link": "Sent a setup link again",
  "team.member.suspend": "Suspended a colleague",
  "trial.book": "Booked a trial for someone",
  "trial.update": "Changed a trial",
  "trialPricing.update": "Changed the lowest trial price",
  "user.background.update": "Changed someone’s background",
  "user.profile.update": "Changed someone’s details",
  "user.revoke-sessions": "Signed someone out everywhere",
  "user.move-company-address":
    "Moved someone’s account off a company address, or back",
  "user.send-address-code":
    "Asked for a move or sent a code to someone’s new email address",
  "user.object-address-move": "Someone stopped a move of their account",
  "user.unlink-sso-identity": "Removed someone’s old company sign-in",
  "user.view-dashboard": "Opened someone’s dashboard",
  "verification.review": "Decided on an expert’s application",
  "videoConfig.update": "Changed call quality",
  "wallet.adjust": "Corrected an organisation’s wallet",
  "wallet.record-repayment": "Noted a bank transfer for a lost top-up",
  "wallet.refund_remaining": "Paid back an organisation’s wallet",
  "wallet.unfreeze": "Unfroze an organisation’s wallet",
  "webhookEvent.requeue": "Tried a stuck message again",
  "webinar.delete": "Deleted a webinar",
  "webinar.update": "Changed a webinar",
};

const spaced = (name: string): string => {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** What an action did, starting with a verb: "Approved a payout". */
export function actionWords(action: string): string {
  const known = ACTION_WORDS[action];
  if (known) return known;
  const list = /^(.+)\.export$/.exec(action)?.[1];
  if (list) return `Downloaded a list: ${spaced(list).toLowerCase()}`;
  const outcome = /^moderation\.action\.(.+)$/.exec(action)?.[1];
  if (outcome)
    return `Acted on a report: ${humanizeEnum(outcome).toLowerCase()}`;
  return spaced(action);
}

const KIND_WORDS: Record<string, string> = {
  AppointmentOccurrence: "Session",
  AppointmentParticipant: "Seat",
  Appointment: "Booking",
  AppointmentDocument: "File",
  BillingAccount: "Organisation wallet",
  DataBreach: "Privacy breach",
  DigitalProduct: "Product",
  DigitalProductReport: "Product report",
  DigitalProductReview: "Product review",
  EmailOutbox: "Email",
  EmailSendingStop: "Email limits",
  ErasureRequest: "Erase request",
  ExpertFeeWaiver: "Free sessions",
  ExpertPayout: "Payout",
  ExpertProfile: "Expert",
  ExpertProfileVerification: "Expert application",
  ExpertReview: "Review",
  FleetSwitch: "Jobs switch",
  Lead: "Organisation enquiry",
  LedgerReconciliation: "Money check",
  MaintenanceRemediation: "Cancelled bookings",
  MaintenanceWindow: "Closed site",
  ModerationReport: "Report",
  NewsletterMailingListMemberList: "Newsletter list",
  NewsletterMessage: "Newsletter",
  Organization: "Organisation",
  OrganizationInvoice: "Organisation invoice",
  OrganizationInvoiceReceipt: "Bank transfer",
  OrganizationPayout: "Organisation payout",
  OrganizationSSOSettings: "Company sign-in",
  OverageEvent: "Extra session",
  ParkedCapture: "Payment with no booking",
  PayoutAccount: "Bank account",
  PayoutBatch: "Week’s payouts",
  PayoutRun: "Payout run",
  PlatformFeeSchedule: "Our fee",
  PlatformFeedback: "Feedback",
  PlatformIncident: "Outage",
  PlatformPayoutConfig: "Payout limits",
  PlatformPricingConfig: "Trial price",
  PlatformVideoConfig: "Call quality",
  ReconcileJob: "Money check",
  ReferralCredit: "Credit",
  ReferralProgramConfig: "Referral programme",
  SsoProvider: "Company sign-in",
  StreamChannel: "Chat",
  SupportCase: "Case",
  SupportCaseChatAccess: "Case chat",
  SupportCaseDecision: "Case decision",
  SupportFinancialRecommendation: "Case refund",
  SystemJob: "Job",
  TDSQuarter: "TDS quarter",
  User: "Person",
  WebhookEvent: "Message from another service",
};

/** What kind of record an action was about. */
export const recordKindWords = (kind: string): string =>
  KIND_WORDS[kind] ?? spaced(kind);

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const SHOUTED = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;

/** One stored value as it reads: rupees, a time, yes or no, a stored status in words. */
function valueText(key: string, value: unknown): string {
  if (value === null || value === undefined || value === "") return "nothing";
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "number") {
    return key.endsWith("Paise")
      ? formatCurrencyAmountDroppingZeroFraction(value, "INR")
      : value.toLocaleString("en-IN");
  }
  if (typeof value === "string") {
    if (ISO_INSTANT.test(value)) return formatOperatorInstant(value);
    return SHOUTED.test(value) && value.length > 3
      ? humanizeEnum(value)
      : value;
  }
  return JSON.stringify(value);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface LogChange {
  label: string;
  /** Null when the log holds no such value; an empty value it does hold reads "nothing". */
  before: string | null;
  after: string | null;
}

/** Each value the action wrote down, with what it was before where the log holds it. */
export function changesOf(before: unknown, after: unknown): LogChange[] {
  const was = isRecord(before) ? before : {};
  const is = isRecord(after) ? after : {};
  const keys = [...new Set([...Object.keys(was), ...Object.keys(is)])];
  return keys.map((key) => ({
    label: spaced(key.replace(/Paise$/, "")),
    before: key in was ? valueText(key, was[key]) : null,
    after: key in is ? valueText(key, is[key]) : null,
  }));
}
