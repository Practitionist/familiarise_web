/**
 * Novu Workflow Definitions & Payload Contracts
 * All workflow IDs match their counterparts in the Novu template manifest.
 */

import type { RefundReturnedTo } from "@/lib/payments/funding-rail";
import type { PlanShortfall } from "@/schemas/plan-feasibility";

// ============================================================================
// Workflow ID Constants
// ============================================================================

export const NOVU_WORKFLOWS = {
  // Appointment lifecycle
  APPOINTMENT_BOOKED: "appointment-booked",
  APPOINTMENT_PARTIALLY_SCHEDULED: "appointment-partially-scheduled",
  APPOINTMENT_CANCELLED: "appointment-cancelled",
  CLASS_SESSION_CANCELLED: "class-session-cancelled",
  CLASS_MAKEUP_SCHEDULED: "class-makeup-scheduled",
  CLASS_SESSION_REFUNDED: "class-session-refunded",
  CLASS_EXIT_AVAILABLE: "class-exit-available",
  SESSION_OUTCOME_PROPOSED: "session-outcome-proposed",
  SESSION_OUTCOME_REVIEWED: "session-outcome-reviewed",
  SESSION_MISSED_RECORDING: "session-missed-recording",
  WINDOW_OPENED: "window-opened",
  EVENT_SEAT_OPENED: "event-seat-opened",
  EVENT_SEATS_SOLD: "event-seats-sold",
  CLASS_DATES_LOW: "class-dates-low",
  CLASS_DATES_ADDED: "class-dates-added",
  APPOINTMENT_RESCHEDULED: "appointment-rescheduled",
  APPOINTMENT_REMINDER: "appointment-reminder",
  SESSION_HOST_LIVE: "session-host-live",
  APPOINTMENT_COMPLETED: "appointment-completed",
  CHAT_UNREAD_DIGEST: "chat-unread-digest",

  // Payment events
  PAYMENT_LINK: "payment-link",
  PAYMENT_SUCCESS: "payment-success",
  PAYMENT_FAILED: "payment-failed",
  REFUND_PROCESSED: "refund-processed",
  REFUND_REQUESTED: "refund-requested",
  REFUND_FAILED: "refund-failed",

  // Support
  SUPPORT_TICKET_CREATED: "support-ticket-created",
  SUPPORT_TICKET_RECEIVED: "support-ticket-received",
  SUPPORT_TICKET_ACTIVITY: "support-ticket-activity",
  SUPPORT_TICKET_UPDATE: "support-ticket-update",
  SUPPORT_TICKET_RESPONSE: "support-ticket-response",

  // Feedback & Reviews
  FEEDBACK_RECEIVED: "feedback-received",
  MODERATION_REPORT_OUTCOME: "moderation-report-outcome",
  PLATFORM_FEEDBACK_UPDATE: "platform-feedback-update",
  NEW_REVIEW_RECEIVED: "new-review-received",
  REVIEW_EXCLUDED_FROM_RATING: "review-excluded-from-rating",
  PRODUCT_REVIEW_RECEIVED: "product-review-received",
  PRODUCT_REVIEW_REPLIED: "product-review-replied",
  PRODUCT_REVIEW_REMINDER: "product-review-reminder",

  // Trials
  TRIAL_SESSION_SCHEDULED: "trial-session-scheduled",
  TRIAL_SESSION_COMPLETED: "trial-session-completed",
  TRIAL_SESSION_CANCELLED: "trial-session-cancelled",
  TRIAL_REFUNDED: "trial-refunded",

  // Mentorships
  MENTORSHIP_STARTED: "mentorship-started",
  MENTORSHIP_RENEWED: "mentorship-renewed",
  MENTORSHIP_ENDING: "mentorship-ending",
  MENTORSHIP_UNALLOCATED_REFUNDED: "mentorship-unallocated-refunded",

  // Expert-specific
  NEW_BOOKING_REQUEST: "new-booking-request",
  VERIFICATION_STATUS_CHANGED: "verification-status-changed",
  BLOG_SUBMISSION_STATUS: "blog-submission-status",
  EARNINGS_AVAILABLE: "earnings-available",
  PAYOUT_PROCESSED: "payout-processed",
  PAYOUT_FAILED: "payout-failed",
  PAYOUT_CLAWBACK: "payout-clawback",

  // Admin / System
  GENERAL_ANNOUNCEMENT: "general-announcement",
  NEW_EXPERT_APPLICATION: "new-expert-application",

  // Moderation & Account Security
  ACCOUNT_SECURITY_NOTICE: "account-security-notice",
  MODERATION_WARNING: "moderation-warning",
  CONTENT_REMOVED_NOTICE: "content-removed-notice",
  ACCOUNT_SUSPENDED: "account-suspended",
  ACCOUNT_BANNED: "account-banned",

  // Disputes
  DISPUTE_CREATED: "dispute-created",
  DISPUTE_UPDATED: "dispute-updated",
  DISPUTE_RESOLVED: "dispute-resolved",

  // Recordings
  RECORDING_AVAILABLE: "recording-available",
  RECORDING_FAILED: "recording-failed",
  RECORDING_REMOVED: "recording-removed",
  RECORDING_EXPIRING: "recording-expiring",
  UPLOAD_CLOSED: "upload-closed",

  // Documents
  DOCUMENT_UPLOADED: "document-uploaded",
  DOCUMENT_REVIEWED: "document-reviewed",

  // Referrals
  REFERRAL_BONUS_EARNED: "referral-bonus-earned",
  REFEREE_WELCOME_BONUS: "referee-welcome-bonus",
  REFERRAL_CREDITS_APPLIED: "referral-credits-applied",

  // Collaborators
  COLLABORATOR_INVITED: "collaborator-invited",
  COLLABORATOR_ACCEPTED: "collaborator-accepted",
  COLLABORATOR_REMOVED: "collaborator-removed",
  COLLABORATOR_WITHDRAWN: "collaborator-withdrawn",
  COLLABORATOR_DECLINED: "collaborator-declined",
  COLLABORATOR_INVITE_EXPIRED: "collaborator-invite-expired",
  COLLABORATOR_TERMS_CHANGED: "collaborator-terms-changed",
  COLLABORATOR_INVITE_EXPIRING: "collaborator-invite-expiring",
  PLAN_COHOST_JOINED: "plan-cohost-joined",
  PLAN_COHOST_LEFT: "plan-cohost-left",

  // Platform Compliance
  COMPLIANCE_DEADLINE_ALERT: "compliance-deadline-alert",

  // Enterprise (org-scoped events)
  ORG_CREATED: "org-created",
  ORG_INVITE_SENT: "org-invite-sent",
  ORG_INVITE_ACCEPTED: "org-invite-accepted",
  ORG_ROLE_CHANGED: "org-role-changed",
  ORG_MEMBER_REMOVED: "org-member-removed",
  ORG_DEACTIVATED: "org-deactivated",
  ORG_INVOICE_ISSUED: "org-invoice-issued",
  ORG_INVOICE_PAID: "org-invoice-paid",
  ORG_INVOICE_OVERDUE: "org-invoice-overdue",
  ORG_MEMBER_OVERAGE_TIMED_OUT: "org-member-overage-timed-out",
  ORG_LICENSE_RENEWAL_UPCOMING: "org-license-renewal-upcoming",
  ORG_DATA_EXPORT_READY: "org-data-export-ready",
  ORG_WALLET_TOPUP_CONFIRMED: "org-wallet-topup-confirmed",
  ORG_WALLET_LOW: "org-wallet-low",
  ORG_PAYOUT_COMPLETED: "org-payout-completed",
  ORG_PAYOUT_FAILED: "org-payout-failed",
  ORG_PAYOUT_REVERSED: "org-payout-reversed",
  ORG_PAYOUT_CLAWBACK: "org-payout-clawback",
  ORG_PROGRAM_EXHAUSTED: "org-program-exhausted",
  ORG_PROGRAM_CAP_NEAR: "org-program-cap-near",
  ORG_PROGRAM_OVERAGE_DUE: "org-program-overage-due",
  ORG_SEAT_ASSIGNED: "org-seat-assigned",
  ORG_SEAT_REVOKED: "org-seat-revoked",
  ORG_CONTRACT_STATUS_CHANGED: "org-contract-status-changed",
  ORG_SSO_PROVIDER_SUBMITTED: "org-sso-provider-submitted",
  ORG_SSO_PROVIDER_DECIDED: "org-sso-provider-decided",
  ORG_SSO_PROVIDER_DELETED: "org-sso-provider-deleted",
  ORG_EXPERT_REMOVED: "org-expert-removed",
} as const;

// ============================================================================
// Notification scope
// ============================================================================

export type NotificationScope = {
  organizationId: string | null;
  scope: "personal" | "org";
  orgName?: string;
};

export function notificationScope(
  organizationId: string | null | undefined,
  orgName?: string | null,
): NotificationScope {
  const orgId = organizationId ?? null;
  return {
    organizationId: orgId,
    scope: orgId ? "org" : "personal",
    ...(orgId && orgName ? { orgName } : {}),
  };
}

// ============================================================================
// Payload Type Definitions
// ============================================================================

export type AppointmentPayload = NotificationScope & {
  /** The booking the bell opens (`itemHref`, lib/novu/templates/index.ts); without it the bell opens its list. */
  appointmentId?: string;
  appointmentType: string;
  appointmentTypeCode?: string;
  expertName: string;
  learnerName: string;
  planTitle: string;
  dateTime?: string;
  dateTimeIso?: string;
  dashboardUrl: string;
};

export type AppointmentPayloadInput = Omit<
  AppointmentPayload,
  "appointmentTypeCode" | "dateTimeIso"
>;

/** `endedEarlyText` says how many sessions of a class ran and what comes back, when its host ended it early. */
export type AppointmentCompletedInput = AppointmentPayloadInput & {
  endedEarlyText?: string;
};

/** `paidBy` names the paying organisation to the learner; `subscribed` is a plan bought before any session, told to its expert. */
type BookedFields = { paidBy?: string; subscribed?: boolean };

/** A host's or co-host's daily summary; `summary` has one line per event. */
export type EventSeatsSoldPayload = NotificationScope & {
  subject: string;
  summary: string;
  /** Set when one event sold: the bell then opens it. */
  appointmentId?: string;
  dashboardUrl: string;
};

export type AppointmentBookedPayload = AppointmentPayload &
  BookedFields & { shortfallText?: string };

/** `shortfall` is written in the expert's zone, for a `subscribed` plan whose first sessions do not all fit. */
export type AppointmentBookedInput = AppointmentPayloadInput &
  BookedFields & { shortfall?: PlanShortfall | null };

export type AppointmentPartiallyScheduledPayload = AppointmentPayload & {
  placedSessions: number;
  requiredSessions: number;
  unplacedSessions: number;
};

export type AppointmentPartiallyScheduledInput = AppointmentPayloadInput & {
  placedSessions: number;
  requiredSessions: number;
  unplacedSessions: number;
};

/** Rung to every waiter when a sold-out webinar or class frees a seat, or a class gets its dates; nothing is reserved. */
export type EventSeatOpenedPayload = NotificationScope & {
  planTitle: string;
  eventLabel: "webinar" | "class";
  checkoutUrl: string;
  /** The class was published without times and now has them all. */
  datesSet?: true;
  /** Why the seat that opened is not for this waiter, who keeps their place. */
  passedOver?: string;
};

/** Rung once per session to its paid seats when the host first joins through the app. */
export type SessionHostLivePayload = NotificationScope & {
  appointmentId?: string;
  appointmentType: string;
  planTitle: string;
  expertName: string;
  dashboardUrl: string;
  /** The session's end; the relay discards the bell from then on. */
  endsAtIso?: string;
};

/** One side of a session-outcome notice; `subject` and `message` are rendered in the recipient's zone. */
export type SessionOutcomeNoticePayload = NotificationScope & {
  appointmentId: string;
  occurrenceId: string;
  outcome: string;
  side: "host" | "learner";
  planTitle: string;
  dateTime: string;
  subject: string;
  message: string;
};

/** Proposed: the link opens the recipient's own no-show report on this session. */
export type SessionOutcomeProposedPayload = SessionOutcomeNoticePayload & {
  windowClosesAt: string;
  windowClosesAtIso: string;
  reportUrl: string;
};

export type SessionOutcomeReviewedPayload = SessionOutcomeNoticePayload & {
  dashboardUrl: string;
};

/** `summary` names counterparts and sessions only; it never carries message text. */
export type ChatUnreadDigestPayload = NotificationScope & {
  summary: string;
  threadCount: number;
  dashboardUrl: string;
};

export type AppointmentCancelledPayload = AppointmentPayload & {
  reason: string;
  cancelledBy: string;
  cancelledByRole?: "expert" | "learner" | "system";
  /** A host removed this one seat; the event itself goes ahead. */
  seatRemoved?: boolean;
  /** A conduct removal's reason and support case, shown after the removal line. */
  removalNote?: string;
  /** The request was declined before it was ever confirmed. */
  declined?: boolean;
  /** A decline's money line, from `lib/notifications/refund-wording.ts`. */
  moneyText?: string;
};

export type AppointmentCancelledInput = AppointmentPayloadInput & {
  reason?: string;
  cancelledBy: "expert" | "learner" | "system";
  /** An organisation cancelled: the notice names it in place of the platform. */
  organizationName?: string;
  seatRemoved?: boolean;
  removalNote?: string;
  declined?: boolean;
  moneyText?: string;
};

export type RescheduleOutcomeFields =
  | {
      outcome: "MOVED" | "PROPOSED";
      oldDateTime: string;
      newDateTime: string;
      /** A host move: attendees may leave with a full refund until then (ISO). */
      leaveBy?: string;
      /** The attendee already holds another session at the new time. */
      clash?: boolean;
      /** A class: only the listed sessions moved, the others keep their times. */
      onlySessions?: true;
      /** The attendee may take a moved session's own share back until it starts. */
      shareBack?: true;
    }
  | {
      outcome: "RELEASED";
      /** A new time was only asked for: the session stays on at its own until one is set. */
      keepsTime?: true;
      oldDateTime?: string;
      newDateTime?: never;
      leaveBy?: never;
      clash?: never;
      onlySessions?: never;
      shareBack?: never;
    }
  | {
      outcome: "DECLINED" | "WITHDRAWN" | "EXPIRED";
      oldDateTime?: string;
      newDateTime?: never;
      leaveBy?: never;
      clash?: never;
      onlySessions?: never;
      shareBack?: never;
    };

export type AppointmentRescheduledInput = AppointmentPayloadInput &
  RescheduleOutcomeFields & {
    /** PROPOSED: when the proposal lapses unanswered (ISO). */
    respondBy?: string;
    /** A series move: every moved session, old start and new (ISO). */
    moves?: ReadonlyArray<{ from: string; to: string }>;
  };

export type AppointmentRescheduledPayload = AppointmentPayload & {
  outcome: RescheduleOutcomeFields["outcome"];
  oldDateTime?: string;
  oldDateTimeIso?: string;
  newDateTime: string;
  newDateTimeIso?: string;
  leaveBy?: string;
  leaveByIso?: string;
  clash?: boolean;
  onlySessions?: true;
  shareBack?: true;
  respondBy?: string;
  respondByIso?: string;
  /** "old → new" per moved session, at most ten, then "and N more". */
  movesText?: string;
  movedCount?: number;
  /** RELEASED with no one to set a new time (a trial): how the booking ends. */
  endsText?: string;
  /** RELEASED: asked for only; the session keeps its time until a new one is set. */
  keepsTime?: true;
};

export type PaymentSuccessPayload = NotificationScope & {
  amount: string;
  amountFormatted: string;
  amountPaise: number;
  currency: string;
  expertName: string;
  appointmentType: string;
  appointmentTypeCode?: string;
  planTitle: string;
  receiptUrl?: string;
  dashboardUrl: string;
};

export type PaymentSuccessInput = Omit<
  PaymentSuccessPayload,
  "amount" | "amountFormatted" | "amountPaise" | "appointmentTypeCode"
> & {
  amount: number;
};

export type PaymentFailedPayload = {
  amount: string;
  amountFormatted: string;
  amountPaise: number;
  currency: string;
  expertName: string;
  appointmentType: string;
  appointmentTypeCode?: string;
  planTitle?: string;
  failureReason: string;
  retryUrl?: string;
};

export type PaymentFailedInput = Omit<
  PaymentFailedPayload,
  "amount" | "amountFormatted" | "amountPaise" | "appointmentTypeCode"
> & {
  amount: number;
};

export type PaymentLinkPayload = Partial<NotificationScope> & {
  paymentId?: string;
  appointmentId?: string;
  amount: string;
  amountFormatted: string;
  amountPaise: number;
  currency: string;
  expertName: string;
  appointmentType: string;
  appointmentTypeCode?: string;
  planTitle?: string;
  paymentUrl: string;
  expiresAt?: string;
  expiresAtIso?: string;
  reminder?: boolean;
};

export type PaymentLinkInput = Omit<
  PaymentLinkPayload,
  | "amount"
  | "amountFormatted"
  | "amountPaise"
  | "appointmentTypeCode"
  | "expiresAt"
  | "expiresAtIso"
> & {
  amount: number;
  expiresAt?: string | Date;
};

export type RefundPayload = NotificationScope & {
  amount: string;
  amountFormatted: string;
  amountPaise: number;
  currency: string;
  reason?: string;
  /** What the refund covers, when its cause needs saying. */
  note?: string;
  /** Where the money went; absent on a gateway refund, which goes to a bank or card. */
  returnedTo?: RefundReturnedTo;
  appointmentType?: string;
  appointmentTypeCode?: string;
  expertName?: string;
  dashboardUrl: string;
};

export type RefundInput = Omit<
  RefundPayload,
  "amount" | "amountFormatted" | "amountPaise" | "appointmentTypeCode"
> & {
  amount: number;
};

export type SupportTicketPayload = NotificationScope & {
  ticketId: string;
  reference?: string;
  ticketTitle: string;
  status?: string;
  statusCode?: string;
  message?: string;
  respondedBy?: string;
  userName?: string;
  activity?: "replied" | "reopened";
  slaWindow?: string;
  dashboardUrl: string;
};

export type SupportTicketReceivedPayload = NotificationScope & {
  ticketId: string;
  reference?: string;
  ticketTitle: string;
  slaWindow?: string;
  dashboardUrl: string;
};

export type ModerationReportOutcomePayload = {
  reportId: string;
  reference: string;
  outcome: string;
  reason?: string;
  dashboardUrl: string;
};

export type PlatformFeedbackUpdatePayload = {
  feedbackId: string;
  status: string;
  message?: string;
  dashboardUrl: string;
};

export type FeedbackPayload = {
  feedbackId: string;
  userName: string;
  category?: string;
  message: string;
  dashboardUrl: string;
};

export type ReviewPayload = {
  reviewerName: string;
  rating: number;
  comment?: string;
  planTitle?: string;
  dashboardUrl: string;
};

/** The seller side of a digital product, when a buyer reviews it; `productUrl` is its page. Never a rating, text or name. */
export type ProductReviewReceivedPayload = NotificationScope & {
  reviewId: string;
  productTitle: string;
  productUrl: string;
};

/** A review's author, when the seller first replies to it. Never the reply text or a name. */
export type ProductReviewRepliedPayload = NotificationScope & {
  reviewId: string;
  productTitle: string;
  productUrl: string;
};

/** A buyer who opened a product and has not rated it; `libraryUrl` is where they rate it. */
export type ProductReviewReminderPayload = NotificationScope & {
  purchaseId: string;
  productTitle: string;
  libraryUrl: string;
};

export type TrialPayload = {
  expertName: string;
  learnerName: string;
  planTitle: string;
  dateTime?: string;
  dateTimeIso?: string;
  status: string;
  statusCode?: string;
  dashboardUrl: string;
  /** The learner's completed-trial bell: the expert to continue with; `dashboardUrl` is then the plan. */
  continueWith?: string;
};

export type TrialInput = Omit<TrialPayload, "dateTimeIso" | "statusCode">;

export type MentorshipPayload = Partial<NotificationScope> & {
  mentorshipId?: string;
  planTitle: string;
  expertName: string;
  learnerName?: string;
  dashboardUrl: string;
  remainingSessions?: number;
  nextBatch?: number;
};

/** A week before a mentorship ends; `dashboardUrl` is the renewal when it can be renewed, else the booking. */
export type MentorshipEndingPayload = NotificationScope & {
  planTitle: string;
  expertName: string;
  /** The last day, as the reader's words name it. */
  endsOn: string;
  /** When the plan ends; the bell is dropped if it could not be sent by then. */
  endsAtIso: string;
  unplacedSessions: number;
  renewable: boolean;
  dashboardUrl: string;
};

export type BookingRequestPayload = NotificationScope & {
  /** The consultation or mentorship a personal request bell opens in the expert's inbox. */
  requestId?: string;
  learnerName: string;
  planTitle: string;
  appointmentType: string;
  appointmentTypeCode?: string;
  requestedDateTime?: string;
  requestedDateTimeIso?: string;
  dashboardUrl: string;
  nudgeHours?: number;
  /** The unscheduled-plan nudge: when the buyer is refunded in full. */
  refundAt?: string;
  refundAtIso?: string;
  /** The request-expiring alert: when the unanswered request lapses. */
  expiresAt?: string;
  expiresAtIso?: string;
  /** The daily plan-week reminder: one sentence covering every plan due. */
  weekSummary?: string;
  /** A copy for the operators of the organisation that pays, who can't auto-schedule. */
  forOperators?: true;
};

export type BookingRequestInput = Omit<
  BookingRequestPayload,
  | "appointmentTypeCode"
  | "requestedDateTimeIso"
  | "refundAtIso"
  | "expiresAtIso"
>;

export type VerificationPayload = {
  status: string;
  reason?: string;
  dashboardUrl: string;
};

/** `title` is the article's; `message` is staff's feedback, as plain text. */
export type BlogSubmissionStatusPayload = {
  status: string;
  title: string;
  message?: string;
  dashboardUrl: string;
};

export type ModerationWarningPayload = {
  reason?: string;
  supportUrl?: string;
};

export type AccountSuspendedPayload = {
  reason?: string;
  suspendedUntil: string;
  suspendedUntilIso?: string;
  appointmentsCancelled?: number;
  supportUrl?: string;
};

export type AccountSuspendedInput = Omit<
  AccountSuspendedPayload,
  "suspendedUntilIso"
>;

export type AccountBannedPayload = {
  reason?: string;
  appointmentsCancelled?: number;
  supportUrl?: string;
};

export type PayoutPayload = {
  amount: string;
  amountPaise: number;
  currency: string;
  payoutId?: string;
  kind?: "FAILED" | "REVERSED";
  reason?: string;
  /** The returned payout's account is paused until someone clears it. */
  accountPaused?: boolean;
  /** Nothing failed: the payout is delayed while a person checks it with the bank. */
  delayed?: boolean;
  /** The approved sentence for this failure; the bell shows it in place of the generic body. */
  message?: string;
  dashboardUrl: string;
};

export type PayoutInput = Omit<PayoutPayload, "amount" | "amountPaise"> & {
  amount: number;
};

/** Earnings that became available today, summed for one expert. */
export type EarningsAvailablePayload = {
  amount: string;
  amountPaise: number;
  currency: string;
  dashboardUrl: string;
};

/** A clawback journal's effect on what the payee owes back. */
export type ClawbackNoticeEvent =
  | "RAISED"
  | "OFFSET_RESERVED"
  | "OFFSET_RELEASED"
  | "VOIDED"
  | "REPAID"
  | "WRITTEN_OFF"
  | "SENT";

export type PayoutClawbackPayload = {
  eventKind: ClawbackNoticeEvent;
  amount: string;
  /** The payout the journal names; absent for a repayment or a write-off. */
  payoutId?: string;
  /** The approved sentence; the bell shows it in place of the event's generic body. */
  message?: string;
  dashboardUrl: string;
};

export type AnnouncementPayload = {
  title: string;
  content: string;
  linkUrl?: string;
  linkText?: string;
};

export type DisputePayload = {
  disputeId?: string;
  amount: string;
  amountPaise: number;
  currency: string;
  reason?: string;
  /** How it ended, as the buyer reads it; only once it is decided. */
  outcome?: string;
  expertName?: string;
  learnerName?: string;
  dashboardUrl: string;
};

export type DisputeInput = Omit<DisputePayload, "amount" | "amountPaise"> & {
  amount: number;
};

export type RecordingPayload = NotificationScope & {
  appointmentId?: string;
  appointmentType: string;
  appointmentTypeCode?: string;
  expertName: string;
  learnerName?: string;
  dashboardUrl: string;
};

export type RecordingRemovedPayload = NotificationScope & {
  recordingTitle: string;
  expertName: string;
  dashboardUrl: string;
};

export type RecordingExpiringPayload = NotificationScope & {
  recordingTitle: string;
  /** The last day it can be watched, in the recipient's words ("12 Dec 2026"). */
  expiresOn: string;
  dashboardUrl: string;
};

/** An upload the person started that a sweep closed while they were away. */
export type UploadClosedPayload = NotificationScope & {
  fileName: string;
  /** What it was for: "your session on 3 Dec" or a product title. */
  target: string;
  outcome: "expired" | "rejected";
  reason?: string;
  dashboardUrl: string;
};

export type RecordingFailedPayload = {
  streamCallId: string;
  dashboardUrl: string;
};

export type DocumentUploadedPayload = NotificationScope & {
  appointmentId: string;
  documentId: string;
  uploadedByRole: "LEARNER" | "EXPERT";
  fileName: string;
  isThreaded: boolean;
  versionNo: number;
  expertName: string;
  learnerName: string;
  dashboardUrl: string;
};

export type DocumentReviewedPayload = NotificationScope & {
  appointmentId: string;
  documentId: string;
  reviewStatus:
    "PENDING" | "IN_REVIEW" | "APPROVED" | "REJECTED" | "NEEDS_REVISION";
  reviewNotes?: string;
  originalName: string;
  expertName: string;
  dashboardUrl: string;
};

export type ExpertApplicationPayload = {
  applicantName: string;
  applicantEmail: string;
  dashboardUrl: string;
};

export type ReferralCreditsAppliedPayload = {
  creditsUsed: string;
  creditsUsedPaise: number;
  currency: string;
  remainingCredits: string;
  remainingCreditsPaise: number;
  appointmentType: string;
  appointmentTypeCode?: string;
  dashboardUrl: string;
};

export type ReferralCreditsAppliedInput = Omit<
  ReferralCreditsAppliedPayload,
  | "creditsUsed"
  | "creditsUsedPaise"
  | "remainingCredits"
  | "remainingCreditsPaise"
  | "appointmentTypeCode"
> & { creditsUsed: number; remainingCredits: number };

/** Every collaborator lifecycle bell carries the same fields. */
export type CollaboratorNoticePayload = {
  planTitle: string;
  planType: string;
  collaboratorName: string;
  /** Who invited or removed the collaborator; absent when no person is known. */
  ownerName?: string;
  role: string;
  revenueSharePercentage: number;
  /** When a pending invitation lapses, as text. */
  expiresOn?: string;
  /** True when the row ended as an invitation and never held a place on the team. */
  pendingInvite?: boolean;
  dashboardUrl: string;
};

/** What a plan's seat holders read when its named co-presenter changes. */
export type PlanCohostChangePayload = {
  planTitle: string;
  sentence: string;
  dashboardUrl: string;
};

// ============================================================================
// Enterprise Payload Types
// ============================================================================

export type OrgNotificationScope = Partial<NotificationScope>;

export type OrgInviteSentPayload = OrgNotificationScope & {
  inviterName: string;
  orgName: string;
  role: string;
  inviteUrl: string;
  expiresAt: string;
  expiresAtIso?: string;
};

export type OrgInviteSentInput = Omit<OrgInviteSentPayload, "expiresAtIso">;

export type OrgInviteAcceptedPayload = OrgNotificationScope & {
  accepteeName: string;
  accepteeEmail: string;
  orgName: string;
  role: string;
  dashboardUrl: string;
};

export type OrgInvoiceIssuedPayload = OrgNotificationScope & {
  invoiceNumber: string;
  orgName: string;
  total: string;
  totalPaise: number;
  currency: string;
  /** Set when credit of earlier invoices paid part of it. */
  creditPaise?: number;
  toPayPaise?: number;
  toPay?: string;
  /** That credit paid all of it. */
  paidByCredit?: boolean;
  dueDate: string;
  dueDateIso?: string;
  dashboardUrl: string;
  pdfUrl?: string;
};

export type OrgInvoiceIssuedInput = Omit<
  OrgInvoiceIssuedPayload,
  "total" | "toPay" | "paidByCredit" | "dueDateIso"
>;

export type OrgInvoicePaidPayload = OrgNotificationScope & {
  invoiceNumber: string;
  orgName: string;
  total: string;
  totalPaise: number;
  currency: string;
  paidAt: string;
  paidAtIso?: string;
  /** Its credit notes took off the last of it; `received` is the money that had come for it. */
  byCreditNote?: boolean;
  receivedPaise?: number;
  received?: string;
  dashboardUrl: string;
};

export type OrgInvoicePaidInput = Omit<
  OrgInvoicePaidPayload,
  "total" | "paidAtIso" | "received"
>;

export type OrgInvoiceOverduePayload = OrgNotificationScope & {
  invoiceNumber: string;
  orgName: string;
  total: string;
  /** What is still owed of it. */
  amount?: string;
  totalPaise: number;
  owedPaise?: number;
  currency: string;
  daysLate: number;
  reminderStage: number;
  payUrl: string;
};

export type OrgInvoiceOverdueInput = Omit<
  OrgInvoiceOverduePayload,
  "total" | "amount"
>;

export type OrgMemberOverageTimedOutPayload = OrgNotificationScope & {
  orgName: string;
  programName: string;
  amount: string;
  amountPaise: number;
  currency: string;
  payUrl: string;
};

export type OrgMemberOverageTimedOutInput = Omit<
  OrgMemberOverageTimedOutPayload,
  "amount"
>;

export type OrgLicenseRenewalUpcomingPayload = OrgNotificationScope & {
  orgName: string;
  cycle: string;
  cycleCode?: "MONTHLY" | "QUARTERLY" | "ANNUAL";
  renewalDate: string;
  renewalDateIso?: string;
  daysUntilRenewal: number;
  expectedTotal: string;
  expectedTotalPaise: number;
  currency: string;
  dashboardUrl: string;
};

export type OrgLicenseRenewalUpcomingInput = Omit<
  OrgLicenseRenewalUpcomingPayload,
  "cycle" | "cycleCode" | "renewalDateIso" | "expectedTotal"
> & { cycle: "MONTHLY" | "QUARTERLY" | "ANNUAL" };

export type OrgDataExportReadyPayload = OrgNotificationScope & {
  orgName: string;
  exportId: string;
  fileSizeBytes: number;
  expiresAt: string;
  expiresAtIso?: string;
  downloadUrl: string;
  dashboardUrl: string;
};

export type OrgDataExportReadyInput = Omit<
  OrgDataExportReadyPayload,
  "expiresAtIso"
>;

export type OrgWalletTopupConfirmedPayload = OrgNotificationScope & {
  orgName: string;
  amount: string;
  amountPaise: number;
  currency: string;
  newBalance: string;
  newBalancePaise: number;
  dashboardUrl: string;
};

export type OrgWalletTopupConfirmedInput = Omit<
  OrgWalletTopupConfirmedPayload,
  "amount" | "newBalance"
>;

export type OrgWalletLowPayload = OrgNotificationScope & {
  orgName: string;
  balance: string;
  balancePaise: number;
  minimum: string;
  minimumPaise: number;
  currency: string;
  topUpUrl: string;
};

export type OrgWalletLowInput = Omit<
  OrgWalletLowPayload,
  "balance" | "minimum"
>;

export type OrgPayoutCompletedPayload = OrgNotificationScope & {
  orgName: string;
  payoutId: string;
  amount: string;
  amountPaise: number;
  netPayoutPaise?: number;
  tdsAmountPaise?: number;
  withheld?: string;
  currency: string;
  dashboardUrl: string;
};

export type OrgPayoutCompletedInput = Omit<OrgPayoutCompletedPayload, "amount">;

export type OrgProgramExhaustedPayload = OrgNotificationScope & {
  orgName: string;
  programName: string;
  assigneeName: string;
  /** What the refused member had used of their limit, and the day the period ends. */
  used: string;
  periodEnd: string;
  /** Their expert set a session of a mentorship they already have, and it was refused. */
  mentorship?: boolean;
  dashboardUrl: string;
};

export type OrgProgramCapNearPayload = OrgNotificationScope & {
  orgName: string;
  programName: string;
  assigneeName: string;
  engagementsUsed: number;
  cap: number;
  usedPct: number;
  dashboardUrl: string;
};

export type OrgProgramOverageDuePayload = OrgNotificationScope & {
  orgName: string;
  programName: string;
  amount: string;
  amountPaise: number;
  payUrl: string;
};

export type OrgProgramOverageDueInput = Omit<
  OrgProgramOverageDuePayload,
  "amount"
>;

export type OrgSsoProviderDeletedPayload = OrgNotificationScope & {
  orgName: string;
  providerId: string;
  deletedByName: string;
  dashboardUrl: string;
};

export type OrgPayoutFailedPayload = OrgNotificationScope & {
  orgName: string;
  payoutId: string;
  amount: string;
  amountPaise: number;
  netPayoutPaise?: number;
  tdsAmountPaise?: number;
  withheld?: string;
  currency: string;
  reason: string;
  kind: "FAILED" | "REVERSED";
  /** Nothing failed: the payout is delayed while a person checks it with the bank. */
  delayed?: boolean;
  dashboardUrl: string;
};

export type OrgPayoutFailedInput = Omit<OrgPayoutFailedPayload, "amount">;

export type OrgExpertRemovedPayload = OrgNotificationScope & {
  orgName: string;
  orgSlug: string;
  removedByName: string;
  reason: string | null;
  dashboardUrl: string;
};

export type AccountSecurityNoticeKind =
  | "WELCOME"
  | "ORGANIZATION_JOINED"
  | "PASSWORD_CHANGED"
  | "ACCOUNT_LINKED"
  | "TWO_FACTOR_ENABLED"
  | "TWO_FACTOR_DISABLED"
  | "PASSKEY_ADDED"
  | "PASSKEY_REMOVED"
  | "SECURITY_UPDATE"
  | "ACCOUNT_REINSTATED";

export type AccountSecurityNoticePayload = {
  kind: AccountSecurityNoticeKind;
  provider?: string;
  reason?: string;
  message?: string;
  dashboardUrl: string;
};

export type ComplianceAlertPayload = OrgNotificationScope & {
  title?: string;
  obligationType?: string;
  dueDate?: string;
  dueDateIso?: string;
  daysRemaining?: number;
  orgName?: string;
  dashboardUrl: string;
};

export type ReferralBonusEarnedPayload = {
  refereeName: string;
  bonusAmount: string;
  bonusAmountPaise: number;
  currency?: string;
  dashboardUrl: string;
};

export type ReferralBonusEarnedInput = {
  refereeName: string;
  bonusAmountPaise: number;
  currency?: string;
  dashboardUrl: string;
};

export type RefereeWelcomeBonusPayload = {
  referrerName: string;
  bonusAmount: string;
  bonusAmountPaise: number;
  currency?: string;
  dashboardUrl: string;
};

export type RefereeWelcomeBonusInput = {
  referrerName: string;
  bonusAmountPaise: number;
  currency?: string;
  dashboardUrl: string;
};

export type OrgCreatedPayload = OrgNotificationScope & {
  orgName: string;
  orgSlug?: string;
  dashboardUrl: string;
};

export type OrgRoleChangedPayload = OrgNotificationScope & {
  orgName: string;
  previousRole?: string;
  newRole: string;
  changedByName?: string;
  dashboardUrl: string;
};

export type OrgMemberRemovedPayload = OrgNotificationScope & {
  orgName: string;
  removedByName?: string;
  reason?: string | null;
  dashboardUrl: string;
};

export type OrgDeactivatedPayload = OrgNotificationScope & {
  orgName: string;
  deactivatedByName: string;
  dashboardUrl: string;
};

export type OrgSsoProviderSubmittedPayload = OrgNotificationScope & {
  orgName: string;
  providerId: string;
  issuer?: string;
  domains?: string | string[];
  dashboardUrl: string;
};

export type OrgSsoProviderDecidedPayload = OrgNotificationScope & {
  orgName: string;
  providerId: string;
  decision: "APPROVED" | "REVOKED" | "REJECTED";
  reason?: string;
  dashboardUrl: string;
};

export type OrgSeatAssignedPayload = OrgNotificationScope & {
  orgName: string;
  programName: string;
  dashboardUrl: string;
};

export type OrgSeatRevokedPayload = OrgNotificationScope & {
  orgName: string;
  programName: string;
  reason?: string | null;
  dashboardUrl: string;
};

export type OrgContractStatusChangedPayload = OrgNotificationScope & {
  orgName: string;
  status: string;
  effectiveDate?: string;
  effectiveDateIso?: string;
  dashboardUrl: string;
};
