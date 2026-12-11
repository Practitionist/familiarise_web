BEGIN;
SET LOCAL lock_timeout = '3s';
-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "SupportFlowOutcomeKind" AS ENUM ('RESOLVED', 'ESCALATED');

-- CreateEnum
CREATE TYPE "SupportCaseOwnership" AS ENUM ('PERSONAL', 'ORG_OPERATIONS', 'ORG_BILLING');

-- CreateEnum
CREATE TYPE "SupportCaseStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "SupportCaseKind" AS ENUM ('INCIDENT', 'PROBLEM');

-- CreateEnum
CREATE TYPE "SupportSubjectType" AS ENUM ('APPOINTMENT', 'OCCURRENCE', 'PAYMENT', 'REFUND', 'INVOICE', 'ORGANIZATION', 'ACCOUNT');

-- CreateEnum
CREATE TYPE "SupportCaseEventKind" AS ENUM ('CREATED', 'STATUS_CHANGED', 'PRIORITY_CHANGED', 'ASSIGNED', 'UNASSIGNED', 'VISIBILITY_CHANGED', 'LINKED_PROBLEM', 'REOPENED', 'AUTO_CLOSED', 'CSAT_RATED', 'EVIDENCE_REQUESTED', 'EVIDENCE_CANCELLED', 'DECISION_RECORDED', 'RECOMMENDATION_PROPOSED', 'RECOMMENDATION_DECIDED', 'RECOMMENDATION_VOIDED', 'HOLD_APPLIED', 'HOLD_RELEASED', 'CHANNEL_CHANGED', 'LEGAL_HOLD_CHANGED', 'EVIDENCE_PURGED', 'CHAT_ACCESS_GRANTED', 'CHAT_ACCESS_ENDED', 'CHAT_SUPPORT_MESSAGE', 'CHAT_REVIEW_NOTIFIED', 'REMOVAL_REVIEW_LAPSED');

-- CreateEnum
CREATE TYPE "SupportChatAccessKind" AS ENUM ('READ', 'INTERVENE');

-- CreateEnum
CREATE TYPE "SupportChatAccessBasis" AS ENUM ('OPEN_CASE', 'EVIDENCE_OVERDUE', 'SAFETY', 'FRAUD_OR_SCAM');

-- CreateEnum
CREATE TYPE "SupportChatAccessEndReason" AS ENUM ('EXPIRED', 'CASE_RESOLVED', 'ENDED_BY_STAFF', 'CHANNEL_GONE');

-- CreateEnum
CREATE TYPE "AppointmentFeedbackRole" AS ENUM ('LEARNER', 'PROVIDER');

-- CreateEnum
CREATE TYPE "RatingCause" AS ENUM ('EXPERT', 'PLATFORM_TECHNICAL', 'PAYMENT', 'SCHEDULING', 'CONTENT', 'OTHER');

-- CreateEnum
CREATE TYPE "SupportChannel" AS ENUM ('SELF_SERVE', 'AI', 'HUMAN');

-- CreateEnum
CREATE TYPE "SupportMessageSender" AS ENUM ('USER', 'BOT', 'AGENT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "PlatformFeedbackStatus" AS ENUM ('PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "PlatformFeedbackCategory" AS ENUM ('BUG_REPORT', 'FEATURE_REQUEST', 'GENERAL', 'PERFORMANCE', 'UI_UX', 'SUPPORT_FLOW');

-- CreateEnum
CREATE TYPE "SupportPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "SupportIssueType" AS ENUM ('EXPERT_NO_SHOW', 'EXPERT_LATE', 'SESSION_ENDED_EARLY', 'SESSION_QUALITY_POOR', 'COMMUNICATION_ISSUE', 'TECHNICAL_ISSUES', 'WRONG_EXPERT', 'ACCESS_ISSUE', 'TIMEZONE_CONFUSION', 'RESCHEDULING_HELP', 'PAYMENT_FAILED', 'CHARGED_TWICE', 'REFUND_REQUEST', 'BILLING_QUESTION', 'TAX_GST', 'TDS_CERTIFICATE', 'PAN_CARD_MISMATCH', 'DOCUMENT_ISSUE', 'WANT_TO_CANCEL', 'CANCELLATION_ISSUE', 'ACCOUNT_ISSUE', 'GENERAL_INQUIRY', 'OTHER');

-- CreateEnum
CREATE TYPE "SessionEndReason" AS ENUM ('EXPIRED', 'EXPIRED_COOKIE', 'SIGN_OUT', 'REVOKED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "InvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'CANCELED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "OrgRole" AS ENUM ('OWNER', 'MAINTAINER', 'BILLING_ADMIN', 'MANAGER', 'SUPPORT', 'MEMBER');

-- CreateEnum
CREATE TYPE "Persona" AS ENUM ('EXPERT', 'LEARNER');

-- CreateEnum
CREATE TYPE "OnboardingPath" AS ENUM ('EXPERT', 'LEARNER', 'ORGANISATION');

-- CreateEnum
CREATE TYPE "MemberStatus" AS ENUM ('PENDING', 'ACTIVE', 'SUSPENDED', 'REMOVED', 'ERASED');

-- CreateEnum
CREATE TYPE "OrgStatus" AS ENUM ('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED');

-- CreateEnum
CREATE TYPE "OrgKind" AS ENUM ('AGENCY', 'ENTERPRISE', 'SOLO_PRACTICE');

-- CreateEnum
CREATE TYPE "DataRegion" AS ENUM ('IN', 'US', 'EU');

-- CreateEnum
CREATE TYPE "PayoutRecipient" AS ENUM ('SELF', 'ORGANIZATION');

-- CreateEnum
CREATE TYPE "GstRegStatus" AS ENUM ('REGULAR', 'COMPOSITION', 'UNREGISTERED');

-- CreateEnum
CREATE TYPE "FundingSource" AS ENUM ('PERSONAL', 'LICENSE', 'WALLET', 'INVOICE');

-- CreateEnum
CREATE TYPE "ContractStatus" AS ENUM ('DRAFT', 'ACTIVE', 'EXPIRED', 'TERMINATED');

-- CreateEnum
CREATE TYPE "ContractSupersessionReason" AS ENUM ('AMENDMENT', 'RENEWAL', 'TERMINATION_REPLACEMENT');

-- CreateEnum
CREATE TYPE "SubscriptionModel" AS ENUM ('PER_SEAT', 'FLAT_FEE');

-- CreateEnum
CREATE TYPE "BillingCycle" AS ENUM ('MONTHLY', 'QUARTERLY', 'ANNUAL');

-- CreateEnum
CREATE TYPE "WalletTopUpStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED');

-- CreateEnum
CREATE TYPE "ProgramType" AS ENUM ('LICENSED_SEAT', 'CREDIT_POOL');

-- CreateEnum
CREATE TYPE "ProgramStatus" AS ENUM ('ACTIVE', 'PAUSED', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AssignmentStatus" AS ENUM ('ACTIVE', 'ROLLED', 'PAUSED', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OverageBehavior" AS ENUM ('BLOCK', 'CHARGE_MEMBER', 'CHARGE_ORG');

-- CreateEnum
CREATE TYPE "CoveredPlanType" AS ENUM ('CONSULTATION', 'CLASS', 'WEBINAR', 'MENTORSHIP');

-- CreateEnum
CREATE TYPE "OrgPayoutAccountStatus" AS ENUM ('PENDING_VERIFICATION', 'VERIFIED', 'FAILED_VERIFICATION', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "MsmeStatus" AS ENUM ('NONE', 'MICRO', 'SMALL', 'MEDIUM');

-- CreateEnum
CREATE TYPE "InvoiceReceiptMethod" AS ENUM ('BANK_TRANSFER', 'GATEWAY');

-- CreateEnum
CREATE TYPE "PlaceOfSupplySource" AS ENUM ('DECLARED_AT_CHECKOUT', 'PROFILE_ON_RECORD', 'SUPPLIER_DEFAULT_12_2_B');

-- CreateEnum
CREATE TYPE "OrgInvoiceStatus" AS ENUM ('DRAFT', 'ISSUED', 'PAID', 'OVERDUE', 'VOID', 'CANCELLED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "IrpStatus" AS ENUM ('PENDING', 'GENERATED', 'CANCELLED', 'FAILED');

-- CreateEnum
CREATE TYPE "PoStatus" AS ENUM ('ACTIVE', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OrgAuditCategory" AS ENUM ('MEMBER', 'CONTRACT', 'PROGRAM', 'WALLET', 'INVOICE', 'PAYOUT', 'SETTINGS', 'CONSENT', 'CATALOG', 'SYSTEM', 'WEBHOOK');

-- CreateEnum
CREATE TYPE "LedgerAccountKind" AS ENUM ('CASH', 'WALLET', 'PLATFORM_FEE', 'PLATFORM_PROMO', 'REFERRAL_CREDIT_LIABILITY', 'DISCOUNT', 'EXPERT_PAYABLE', 'ORG_PAYABLE', 'ORG_RECEIVABLE', 'EXPERT_RECEIVABLE', 'TDS_PAYABLE', 'GST_PAYABLE', 'UNAPPLIED_RECEIPTS', 'GATEWAY_CLEARING', 'GATEWAY_FEE', 'GST_INPUT_CREDIT');

-- CreateEnum
CREATE TYPE "LedgerTransactionKind" AS ENUM ('BOOKING', 'TOPUP', 'TOPUP_REFUND', 'INVOICE_ISSUED', 'INVOICE_PAID', 'INVOICE_REFUND', 'PAYOUT', 'ORG_PAYOUT', 'REFUND', 'OVERAGE_MEMBER', 'REFERRAL_CREDIT', 'UNAPPLIED_RECEIPT', 'GATEWAY_FEE', 'GATEWAY_SETTLEMENT', 'WALLET_ADJUSTMENT');

-- CreateEnum
CREATE TYPE "LedgerDirection" AS ENUM ('DEBIT', 'CREDIT');

-- CreateEnum
CREATE TYPE "GatewaySettlementMatchKind" AS ENUM ('PAYMENT', 'REFUND', 'DISPUTE', 'TOPUP', 'INVOICE', 'NONE');

-- CreateEnum
CREATE TYPE "GatewaySettlementLineStatus" AS ENUM ('MATCHED', 'AMOUNT_MISMATCH', 'FEE_MISMATCH', 'UNMATCHED');

-- CreateEnum
CREATE TYPE "GrievanceStatus" AS ENUM ('OPEN', 'RESOLVED');

-- CreateEnum
CREATE TYPE "BookingMode" AS ENUM ('INSTANT', 'REQUEST');

-- CreateEnum
CREATE TYPE "ReviewTrack" AS ENUM ('ONE_TO_ONE', 'GROUP');

-- CreateEnum
CREATE TYPE "ReviewActor" AS ENUM ('AUTHOR', 'MODERATION');

-- CreateEnum
CREATE TYPE "SystemEventSeverity" AS ENUM ('INFO', 'WARN', 'ERROR');

-- CreateEnum
CREATE TYPE "OpsActionProposalStatus" AS ENUM ('PROPOSED', 'APPROVED', 'EXECUTED', 'REJECTED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "AchievementType" AS ENUM ('AWARD', 'PUBLICATION', 'PROJECT', 'TALK', 'OPEN_SOURCE', 'OTHER');

-- CreateEnum
CREATE TYPE "OrgPlanVisibility" AS ENUM ('PUBLIC', 'ORG_ONLY', 'ORG_AND_PUBLIC');

-- CreateEnum
CREATE TYPE "CancellationReason" AS ENUM ('SCHEDULE_CONFLICT', 'FOUND_ALTERNATIVE', 'FINANCIAL_REASONS', 'PERSONAL_EMERGENCY', 'NO_LONGER_NEEDED', 'EXPERT_UNAVAILABLE', 'EXPERT_EMERGENCY', 'PAYMENT_FAILED', 'EXPIRED', 'EXPERT_ISSUE', 'TECHNICAL_ISSUE', 'MODERATION', 'OTHER');

-- CreateEnum
CREATE TYPE "OfferingPlanStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- CreateEnum
CREATE TYPE "AppointmentStatus" AS ENUM ('PENDING', 'APPROVED', 'APPROVED_PENDING_PAYMENT', 'COMPLETED', 'REJECTED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "TrialStatus" AS ENUM ('AWAITING_PAYMENT', 'SCHEDULED', 'COMPLETED', 'CONVERTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BookingSource" AS ENUM ('DIRECT_CHECKOUT', 'REQUEST_SUBMITTED');

-- CreateEnum
CREATE TYPE "ScheduledEventStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "NewsletterMailingListMemberStatus" AS ENUM ('PENDING', 'SUBSCRIBED', 'UNSUBSCRIBED', 'BOUNCED');

-- CreateEnum
CREATE TYPE "NewsletterMailingListMemberSource" AS ENUM ('FOOTER', 'USE_CASE_PAGE');

-- CreateEnum
CREATE TYPE "BackupInterestStatus" AS ENUM ('WAITING', 'NOTIFIED', 'BOOKED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "ParticipantRole" AS ENUM ('EXPERT', 'LEARNER', 'COLLABORATOR');

-- CreateEnum
CREATE TYPE "ParticipantStatus" AS ENUM ('HELD', 'CONFIRMED', 'CANCELLED', 'REFUNDED', 'ATTENDED');

-- CreateEnum
CREATE TYPE "BookingHistoryEntity" AS ENUM ('CONSULTATION', 'MENTORSHIP', 'WEBINAR', 'CLASS', 'TRIAL', 'RESCHEDULE_REQUEST', 'OCCURRENCE', 'SEAT');

-- CreateEnum
CREATE TYPE "AppointmentsType" AS ENUM ('CONSULTATION', 'MENTORSHIP', 'WEBINAR', 'CLASS', 'TRIAL');

-- CreateEnum
CREATE TYPE "CancellationPolicyStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "RescheduleInitiatorRole" AS ENUM ('LEARNER', 'EXPERT', 'OPERATOR');

-- CreateEnum
CREATE TYPE "ReschedulePreferredTimeOfDay" AS ENUM ('MORNING', 'AFTERNOON', 'EVENING');

-- CreateEnum
CREATE TYPE "ReschedulePreferredDays" AS ENUM ('WEEKDAYS', 'WEEKENDS');

-- CreateEnum
CREATE TYPE "RescheduleRequestStatus" AS ENUM ('AUTO_ACCEPTED', 'PENDING_REVIEW', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'EXPIRED');

-- CreateEnum
CREATE TYPE "DocumentReviewStatus" AS ENUM ('PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED', 'NEEDS_REVISION');

-- CreateEnum
CREATE TYPE "DocumentUploadRole" AS ENUM ('LEARNER', 'EXPERT');

-- CreateEnum
CREATE TYPE "DocumentRemovalReason" AS ENUM ('USER_REQUEST', 'RETENTION_EXPIRY', 'SUPPORT_ACTION', 'ACCOUNT_ERASURE');

-- CreateEnum
CREATE TYPE "OccurrenceCompletionStatus" AS ENUM ('SCHEDULED', 'COMPLETED', 'UNVERIFIED', 'CANCELLED', 'RESCHEDULED', 'VOIDED');

-- CreateEnum
CREATE TYPE "OccurrenceOutcome" AS ENUM ('HELD', 'CUT_SHORT', 'PLATFORM_OUTAGE', 'HOST_ABSENT', 'LEARNER_ABSENT', 'NOBODY_JOINED', 'INCONCLUSIVE', 'OFFLINE');

-- CreateEnum
CREATE TYPE "MeetingEndReason" AS ENUM ('call_ended', 'maintenance', 'org_deactivated', 'org_deleted', 'session_timeout', 'ended_early', 'stream_ended', 'reconciled', 'reconciled_no_end', 'stream_not_found', 'stream_not_configured');

-- CreateEnum
CREATE TYPE "RecordingConsentDecision" AS ENUM ('GRANTED', 'DECLINED');

-- CreateEnum
CREATE TYPE "DigitalProductStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "DigitalProductCategory" AS ENUM ('DOCUMENT', 'TEMPLATE', 'ARCHIVE', 'IMAGE', 'AUDIO', 'VIDEO');

-- CreateEnum
CREATE TYPE "DigitalProductAssetStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "DigitalProductPurchaseStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "RecordingStorageType" AS ENUM ('STREAM_S3', 'PLATFORM');

-- CreateEnum
CREATE TYPE "RecordingStatus" AS ENUM ('RECORDING', 'PROCESSING', 'READY', 'TRANSFERRING', 'AVAILABLE', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "RecordingOrigin" AS ENUM ('STREAM', 'UPLOAD');

-- CreateEnum
CREATE TYPE "RecordingRemovalReason" AS ENUM ('EXPERT_DELETED', 'RETENTION', 'DECLINED', 'COPY_LAPSED', 'SUPPORT_ACTION', 'ORG_ACTION');

-- CreateEnum
CREATE TYPE "MultipartUploadPurpose" AS ENUM ('SESSION_RECORDING', 'PRODUCT_ASSET');

-- CreateEnum
CREATE TYPE "MultipartUploadStatus" AS ENUM ('OPEN', 'ASSEMBLED', 'DONE', 'REJECTED', 'ABORTED');

-- CreateEnum
CREATE TYPE "MeetingProvider" AS ENUM ('STREAM', 'CUSTOM');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('CARD', 'UPI', 'NETBANKING', 'EMI', 'PAYLATER', 'GATEWAY_WALLET', 'BANK_TRANSFER', 'NONE');

-- CreateEnum
CREATE TYPE "GstRegime" AS ENUM ('REGISTERED', 'UNREGISTERED');

-- CreateEnum
CREATE TYPE "PaymentAttributionSource" AS ENUM ('MARKETPLACE', 'OWN_LINK', 'CONSUMER_REFERRAL');

-- CreateEnum
CREATE TYPE "PaymentLegSource" AS ENUM ('CARD', 'WALLET', 'REFERRAL_CREDIT', 'INVOICE_ACCRUAL', 'OVERAGE_INVOICE_ACCRUAL', 'LICENSE', 'INVOICE_ACCRUAL_REVERSAL', 'OVERAGE_INVOICE_ACCRUAL_REVERSAL');

-- CreateEnum
CREATE TYPE "PaymentGateway" AS ENUM ('STRIPE', 'RAZORPAY');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ParkedCaptureReason" AS ENUM ('NO_MATCHING_ORDER', 'NOT_INR');

-- CreateEnum
CREATE TYPE "ParkedCaptureStatus" AS ENUM ('OPEN', 'REFUND_PENDING', 'REFUNDED');

-- CreateEnum
CREATE TYPE "DisputeStatus" AS ENUM ('WARNING_NEEDS_RESPONSE', 'WARNING_UNDER_REVIEW', 'WARNING_CLOSED', 'NEEDS_RESPONSE', 'UNDER_REVIEW', 'CHARGE_REFUNDED', 'WON', 'LOST', 'CLOSED');

-- CreateEnum
CREATE TYPE "EarningStatus" AS ENUM ('PENDING', 'HELD', 'READY', 'BATCHED', 'PAID', 'REFUNDED', 'PENDING_TRUST');

-- CreateEnum
CREATE TYPE "PayoutStatus" AS ENUM ('PENDING', 'APPROVED', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED', 'REVERSED');

-- CreateEnum
CREATE TYPE "EarningsHoldReason" AS ENUM ('DISPUTE', 'MODERATION', 'OPERATOR', 'OVERAGE', 'SUPPORT_CASE');

-- CreateEnum
CREATE TYPE "PayoutMethod" AS ENUM ('BANK_TRANSFER', 'UPI', 'STRIPE_TRANSFER');

-- CreateEnum
CREATE TYPE "PayoutAccountType" AS ENUM ('BANK_ACCOUNT', 'UPI', 'STRIPE_CONNECT');

-- CreateEnum
CREATE TYPE "TdsLawCode" AS ENUM ('IT1961', 'IT2025');

-- CreateEnum
CREATE TYPE "TaxEntityType" AS ENUM ('INDIVIDUAL', 'HUF', 'PARTNERSHIP', 'LLP', 'COMPANY');

-- CreateEnum
CREATE TYPE "CreditNoteStatus" AS ENUM ('DRAFT', 'ISSUED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CreditNoteDocType" AS ENUM ('CRN', 'DBN');

-- CreateEnum
CREATE TYPE "WebhookProvider" AS ENUM ('RAZORPAY', 'STREAM');

-- CreateEnum
CREATE TYPE "DiscountType" AS ENUM ('PERCENTAGE', 'FIXED_AMOUNT');

-- CreateEnum
CREATE TYPE "ReferralQualifyingAction" AS ENUM ('FIRST_PAID_BOOKING', 'FIRST_PAID_BOOKING_RECEIVED');

-- CreateEnum
CREATE TYPE "ReferralCreditState" AS ENUM ('PENDING', 'VESTED', 'EXPIRED', 'VOID');

-- CreateEnum
CREATE TYPE "ExpertFeeWaiverReason" AS ENUM ('REFERRED_EXPERT', 'REFERRING_EXPERT', 'FOUNDING_EXPERT');

-- CreateEnum
CREATE TYPE "VideoResolution" AS ENUM ('480p', '720p', '1080p');

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('SIGNED_UP', 'EXPIRED', 'QUALIFYING', 'VESTED', 'VOID', 'HELD');

-- CreateEnum
CREATE TYPE "CreditSource" AS ENUM ('REFERRAL_BONUS', 'REFEREE_BONUS', 'PROMOTION', 'COMPENSATION', 'MANUAL');

-- CreateEnum
CREATE TYPE "CollaboratorTier" AS ENUM ('PRESENTER', 'CREW');

-- CreateEnum
CREATE TYPE "CollaboratorType" AS ENUM ('WEBINAR', 'CLASS');

-- CreateEnum
CREATE TYPE "CollaboratorStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED', 'REMOVED', 'WITHDRAWN', 'EXPIRED');

-- CreateEnum
CREATE TYPE "CollaboratorRole" AS ENUM ('CO_HOST', 'MODERATOR', 'GUEST_SPEAKER', 'TECHNICAL_SUPPORT', 'CO_INSTRUCTOR', 'TEACHING_ASSISTANT', 'GUEST_LECTURER', 'CONTENT_CREATOR');

-- CreateEnum
CREATE TYPE "EarningRole" AS ENUM ('OWNER', 'COLLABORATOR');

-- CreateEnum
CREATE TYPE "PlanLevel" AS ENUM ('BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'ALL_LEVELS');

-- CreateEnum
CREATE TYPE "PlanEmailSupport" AS ENUM ('GENERAL', 'PRIORITY', 'DEDICATED');

-- CreateEnum
CREATE TYPE "PlatformRole" AS ENUM ('USER', 'ORG_OPERATOR', 'STAFF', 'ADMIN');

-- CreateEnum
CREATE TYPE "DayOfWeek" AS ENUM ('MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY');

-- CreateEnum
CREATE TYPE "ScheduleType" AS ENUM ('WEEKLY', 'CUSTOM');

-- CreateEnum
CREATE TYPE "Gender" AS ENUM ('MALE', 'FEMALE', 'NON_BINARY', 'PREFER_NOT_TO_SAY');

-- CreateEnum
CREATE TYPE "CareerStage" AS ENUM ('SCHOOL_STUDENT', 'STUDENT', 'EARLY_CAREER', 'MID_CAREER', 'SENIOR', 'EXECUTIVE');

-- CreateEnum
CREATE TYPE "BudgetPreference" AS ENUM ('BUDGET', 'MODERATE', 'PREMIUM', 'FLEXIBLE');

-- CreateEnum
CREATE TYPE "OfferingFormat" AS ENUM ('ONE_ON_ONE', 'GROUP', 'ASYNC_REVIEW');

-- CreateEnum
CREATE TYPE "ModerationReportType" AS ENUM ('REVIEW', 'PROFILE', 'MESSAGE', 'DOCUMENT', 'OTHER');

-- CreateEnum
CREATE TYPE "ModerationReportStatus" AS ENUM ('PENDING', 'UNDER_REVIEW', 'DISMISSED', 'ACTION_TAKEN', 'ESCALATED');

-- CreateEnum
CREATE TYPE "ModerationActionType" AS ENUM ('WARNING_ISSUED', 'CONTENT_REMOVED', 'USER_SUSPENDED', 'USER_BANNED', 'PROFILE_UNVERIFIED', 'NO_ACTION', 'USER_REINSTATED', 'REVIEW_REMOVED', 'REVIEW_REPLY_REMOVED', 'REVIEW_EXCLUDED_FROM_AGGREGATE', 'FEEDBACK_EXCLUDED_FROM_AGGREGATE', 'REVIEW_RESTORED', 'REVIEW_REPLY_RESTORED', 'RATING_REINSTATED');

-- CreateEnum
CREATE TYPE "ProfileVerificationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'NEEDS_INFO', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "VerificationDocumentIssue" AS ENUM ('UNCLEAR_SCAN', 'EXPIRED', 'NAME_MISMATCH', 'MISSING_PAGE', 'WRONG_TYPE', 'OTHER');

-- CreateEnum
CREATE TYPE "SystemJobStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "JobTrigger" AS ENUM ('CRON', 'GITHUB_ACTIONS', 'ADMIN');

-- CreateEnum
CREATE TYPE "RunOutcome" AS ENUM ('COMPLETED', 'ATTENTION', 'PARTIAL', 'FAILED', 'HELD', 'SKIPPED', 'REFUSED', 'PAUSED');

-- CreateEnum
CREATE TYPE "AdminRunRequestStatus" AS ENUM ('REQUESTED', 'CLAIMED', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ExpertVerificationStatus" AS ENUM ('PENDING_VERIFICATION', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "MaintenancePhase" AS ENUM ('OFF', 'DEGRADED', 'OFFLINE');

-- CreateEnum
CREATE TYPE "IncidentRemedyKind" AS ENUM ('REFUND_AT_DUE', 'REFUND_NOW', 'TRIAL_REOFFER', 'MENTORSHIP_EXTEND', 'CLASS_EXISTING');

-- CreateEnum
CREATE TYPE "WebhookEndpointStatus" AS ENUM ('ACTIVE', 'PAUSED', 'DISABLED');

-- CreateEnum
CREATE TYPE "NotificationCategory" AS ENUM ('APPOINTMENTS', 'PAYMENTS', 'MENTORSHIPS', 'TRIALS', 'SUPPORT', 'FEEDBACK', 'ORG_BILLING', 'ORG_MEMBERSHIP', 'ORG_PROGRAM');

-- CreateEnum
CREATE TYPE "NotificationOutboxKind" AS ENUM ('SINGLE', 'MULTI');

-- CreateEnum
CREATE TYPE "EmailSuppressionReason" AS ENUM ('HARD_BOUNCE', 'COMPLAINT', 'MANUAL');

-- CreateEnum
CREATE TYPE "StreamRevocationKind" AS ENUM ('ERASURE_REVOKE', 'COLLAB_REVOKE', 'EVENT_CHANNEL_REMOVE', 'DM_REMOVE', 'ORG_REVOKE', 'SEAT_ACCESS_REVOKE', 'REFUND_ACCESS_REVOKE', 'CONDUCT_CALL_BLOCK');

-- CreateEnum
CREATE TYPE "ErasureVendor" AS ENUM ('STREAM', 'NOVU', 'RAZORPAY', 'STORAGE');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'IN_FLIGHT', 'RETRY', 'SENT', 'FAILED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "ErasureStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OrgDataExportStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "OrgDataExportKind" AS ENUM ('FULL', 'PEOPLE', 'FINANCE');

-- CreateEnum
CREATE TYPE "OrgSizeBucket" AS ENUM ('SMALL_1_50', 'MEDIUM_51_200', 'LARGE_201_1000', 'ENTERPRISE_1000_PLUS');

-- CreateEnum
CREATE TYPE "OrgDirectoryType" AS ENUM ('EXPERT_NETWORK', 'CONSULTING_AGENCY', 'LEARNING_INSTITUTION', 'CORPORATE_ACADEMY', 'OTHER');

-- CreateEnum
CREATE TYPE "OverageChargeStatus" AS ENUM ('PENDING', 'ACCRUED', 'CHARGED', 'REVERSED', 'FAILED');

-- CreateEnum
CREATE TYPE "LeadSource" AS ENUM ('ENTERPRISE', 'TEAM_TRAINING');

-- CreateEnum
CREATE TYPE "LeadStatus" AS ENUM ('NEW', 'CONTACTED', 'QUALIFIED', 'CLOSED_WON', 'CLOSED_LOST');

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "phone" VARCHAR(16),
    "address" TEXT,
    "onlineStatus" BOOLEAN NOT NULL DEFAULT false,
    "timezone" VARCHAR(64),
    "onboardingCompleted" BOOLEAN NOT NULL DEFAULT false,
    "role" "PlatformRole" NOT NULL DEFAULT 'USER',
    "dateOfBirth" DATE,
    "gender" "Gender",
    "city" TEXT,
    "country" TEXT,
    "linkedinUrl" TEXT,
    "bio" VARCHAR(160),
    "profileDisplayImage" TEXT,
    "termsAcceptedAt" TIMESTAMPTZ(3),
    "privacyAcceptedAt" TIMESTAMPTZ(3),
    "adultConfirmedAt" TIMESTAMPTZ(3),
    "razorpayCustomerId" TEXT,
    "erasedAt" TIMESTAMPTZ(3),
    "pseudonymousId" TEXT,
    "banned" BOOLEAN NOT NULL DEFAULT false,
    "banReason" TEXT,
    "banExpires" TIMESTAMPTZ(3),
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnboardingDraft" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "path" "OnboardingPath",
    "currentStep" INTEGER NOT NULL DEFAULT 0,
    "payload" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OnboardingDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformFeedback" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "rating" SMALLINT,
    "category" "PlatformFeedbackCategory" NOT NULL,
    "status" "PlatformFeedbackStatus" NOT NULL DEFAULT 'PENDING',
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseCounter" (
    "year" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SupportCaseCounter_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "SupportFlowOutcome" (
    "id" UUID NOT NULL,
    "scope" VARCHAR(32) NOT NULL,
    "flowKey" VARCHAR(64) NOT NULL,
    "terminalNodeId" VARCHAR(64),
    "reason" VARCHAR(64),
    "outcome" "SupportFlowOutcomeKind" NOT NULL,
    "userId" UUID NOT NULL,
    "organizationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportFlowOutcome_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCase" (
    "id" UUID NOT NULL,
    "referenceNumber" VARCHAR(20) NOT NULL,
    "clientIntakeId" VARCHAR(128),
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" VARCHAR(64),
    "flowKey" VARCHAR(64),
    "currentNodeId" VARCHAR(64),
    "flowReason" VARCHAR(64),
    "flowReasonAt" TIMESTAMPTZ(3),
    "activeChannel" "SupportChannel" NOT NULL DEFAULT 'SELF_SERVE',
    "issueType" "SupportIssueType",
    "priority" "SupportPriority" NOT NULL DEFAULT 'MEDIUM',
    "status" "SupportCaseStatus" NOT NULL DEFAULT 'OPEN',
    "caseKind" "SupportCaseKind" NOT NULL DEFAULT 'INCIDENT',
    "problemCaseId" UUID,
    "requesterUserId" UUID NOT NULL,
    "submitterUserId" UUID NOT NULL,
    "organizationId" UUID,
    "appointmentId" UUID,
    "appointmentOccurrenceId" UUID,
    "assignedToId" UUID,
    "callbackPhone" VARCHAR(16),
    "callbackWindow" VARCHAR(64),
    "ackDueAt" TIMESTAMPTZ(3),
    "acknowledgedAt" TIMESTAMPTZ(3),
    "resolutionDueAt" TIMESTAMPTZ(3),
    "resolvedAt" TIMESTAMPTZ(3),
    "reopenedAt" TIMESTAMPTZ(3),
    "autoCloseLastAttemptAt" TIMESTAMPTZ(3),
    "closedAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "firstAgentReplyAt" TIMESTAMPTZ(3),
    "awaitingUserSinceAt" TIMESTAMPTZ(3),
    "pausedSeconds" INTEGER NOT NULL DEFAULT 0,
    "messageSeq" INTEGER NOT NULL DEFAULT 0,
    "lastMessageAt" TIMESTAMPTZ(3),
    "csatRating" SMALLINT,
    "csatAt" TIMESTAMPTZ(3),
    "legalHoldAt" TIMESTAMPTZ(3),
    "externalRequesterEmail" VARCHAR(320),
    "externalRequesterName" VARCHAR(200),
    "ownershipScope" "SupportCaseOwnership" NOT NULL DEFAULT 'PERSONAL',
    "scopeKey" VARCHAR(200) NOT NULL DEFAULT 'ACCOUNT',
    "receivedAt" TIMESTAMPTZ(3),
    "statutoryDueAt" TIMESTAMPTZ(3),
    "deadlinePolicy" VARCHAR(64),
    "appealOfDecisionId" UUID,
    "appealOfModerationActionId" UUID,
    "moderationReportId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SupportCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseSubject" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "subjectType" "SupportSubjectType" NOT NULL,
    "subjectId" UUID NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseSubject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseMessage" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "seq" INTEGER NOT NULL DEFAULT 0,
    "sender" "SupportMessageSender" NOT NULL,
    "body" TEXT NOT NULL,
    "isInternal" BOOLEAN NOT NULL DEFAULT false,
    "clientTurnId" VARCHAR(128),
    "metadata" JSONB,
    "authorUserId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseEvent" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "actorId" UUID,
    "kind" "SupportCaseEventKind" NOT NULL,
    "fromValue" TEXT,
    "toValue" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseEvidenceRequest" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "recipientUserId" UUID NOT NULL,
    "requestedById" UUID NOT NULL,
    "clientActionId" VARCHAR(128) NOT NULL,
    "prompt" TEXT NOT NULL,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "responseBody" TEXT,
    "responseClientId" VARCHAR(128),
    "respondedAt" TIMESTAMPTZ(3),
    "cancelledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseEvidenceRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseDecision" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "decidedById" UUID NOT NULL,
    "clientActionId" VARCHAR(128) NOT NULL,
    "outcome" VARCHAR(32) NOT NULL,
    "explanation" TEXT NOT NULL,
    "privateRationale" TEXT,
    "appealUntil" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersedesDecisionId" UUID,

    CONSTRAINT "SupportCaseDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportFinancialRecommendation" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "proposedById" UUID NOT NULL,
    "clientActionId" VARCHAR(128) NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "decidedAt" TIMESTAMPTZ(3),
    "decidedById" UUID,
    "decisionReason" TEXT,
    "isApproved" BOOLEAN,
    "releasesSeat" BOOLEAN NOT NULL DEFAULT false,
    "sessionsRemoved" INTEGER,
    "voidedAt" TIMESTAMPTZ(3),
    "voidedById" UUID,
    "refundId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportFinancialRecommendation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseAttachment" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "messageId" UUID,
    "evidenceRequestId" UUID,
    "uploadedById" UUID NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "storagePath" TEXT NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseChatAccess" (
    "id" UUID NOT NULL,
    "caseId" UUID NOT NULL,
    "kind" "SupportChatAccessKind" NOT NULL,
    "basis" "SupportChatAccessBasis" NOT NULL,
    "grantedById" UUID NOT NULL,
    "opsActionId" UUID NOT NULL,
    "channelType" VARCHAR(16) NOT NULL,
    "channelId" VARCHAR(64) NOT NULL,
    "scopeUserIds" UUID[],
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "organizationIds" UUID[],
    "withholdNotice" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "endedById" UUID,
    "endReason" "SupportChatAccessEndReason",
    "streamJoinedAt" TIMESTAMPTZ(3),
    "streamLeftAt" TIMESTAMPTZ(3),
    "reviewNoticeAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseChatAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentFeedback" (
    "id" UUID NOT NULL,
    "deletedAt" TIMESTAMPTZ(3),
    "appointmentOccurrenceId" UUID,
    "expertProfileId" UUID,
    "coPresenterProfileId" UUID,
    "appointmentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "organizationId" UUID,
    "rating" SMALLINT NOT NULL,
    "comment" TEXT,
    "raterRole" "AppointmentFeedbackRole" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3),
    "ratingCause" "RatingCause",
    "excludedFromAggregateAt" TIMESTAMPTZ(3),

    CONSTRAINT "AppointmentFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CookiePreference" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "sessionId" TEXT,
    "essential" BOOLEAN NOT NULL DEFAULT true,
    "analytics" BOOLEAN NOT NULL DEFAULT false,
    "marketing" BOOLEAN NOT NULL DEFAULT false,
    "functional" BOOLEAN NOT NULL DEFAULT false,
    "consentGivenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consentUpdatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CookiePreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationPreference" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "allNotifications" BOOLEAN NOT NULL DEFAULT true,
    "inAppEnabled" BOOLEAN NOT NULL DEFAULT true,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "appointmentReminders" BOOLEAN NOT NULL DEFAULT true,
    "paymentNotifications" BOOLEAN NOT NULL DEFAULT true,
    "supportUpdates" BOOLEAN NOT NULL DEFAULT true,
    "feedbackAlerts" BOOLEAN NOT NULL DEFAULT true,
    "trialNotifications" BOOLEAN NOT NULL DEFAULT true,
    "mentorshipAlerts" BOOLEAN NOT NULL DEFAULT true,
    "orgBillingAlerts" BOOLEAN NOT NULL DEFAULT true,
    "orgMembershipAlerts" BOOLEAN NOT NULL DEFAULT true,
    "orgProgramAlerts" BOOLEAN NOT NULL DEFAULT true,
    "quietHoursEnabled" BOOLEAN NOT NULL DEFAULT false,
    "quietHoursStart" TEXT,
    "quietHoursEnd" TEXT,
    "quietHoursTimezone" VARCHAR(64),

    CONSTRAINT "NotificationPreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMPTZ(3),
    "refreshTokenExpiresAt" TIMESTAMPTZ(3),
    "scope" TEXT,
    "idToken" TEXT,
    "password" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Session" (
    "id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "impersonatedBy" TEXT,
    "reauthenticatedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Verification" (
    "id" UUID NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Verification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SessionAccessLog" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "userId" UUID,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "endReason" "SessionEndReason",

    CONSTRAINT "SessionAccessLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Organization" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "OrgStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "version" INTEGER NOT NULL DEFAULT 1,
    "deletedAt" TIMESTAMPTZ(3),
    "verificationReason" VARCHAR(500),
    "verificationSubmittedAt" TIMESTAMPTZ(3),
    "verificationRejectedAt" TIMESTAMPTZ(3),
    "canSponsor" BOOLEAN NOT NULL DEFAULT true,
    "canHost" BOOLEAN NOT NULL DEFAULT false,
    "kind" "OrgKind",
    "dataResidencyRegion" "DataRegion" NOT NULL DEFAULT 'IN',
    "requiresPO" BOOLEAN NOT NULL DEFAULT false,
    "paymentTermsDays" INTEGER NOT NULL DEFAULT 60,
    "invoiceNumberPrefix" VARCHAR(6),
    "billingEmail" VARCHAR(320),
    "supportContactEmail" VARCHAR(255),
    "escalationContactEmail" VARCHAR(255),
    "defaultCancellationPolicy" TEXT,
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "billingAccountId" UUID,
    "streamRecordingRetentionDays" INTEGER,
    "chatRetentionDays" INTEGER NOT NULL DEFAULT 365,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastAccrualRollupAt" TIMESTAMPTZ(3),

    CONSTRAINT "Organization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Invitation" (
    "id" UUID NOT NULL,
    "token" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "role" "OrgRole" NOT NULL,
    "persona" "Persona",
    "status" "InvitationStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "inviterId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID,

    CONSTRAINT "Invitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Membership" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "status" "MemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "role" "OrgRole" NOT NULL,
    "persona" "Persona",
    "departmentLabel" TEXT,
    "learnerProfileId" UUID,
    "expertProfileId" UUID,
    "payoutRecipient" "PayoutRecipient" NOT NULL DEFAULT 'SELF',
    "rateCardOverrideId" UUID,
    "isExclusive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Membership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationTaxInfo" (
    "organizationId" UUID NOT NULL,
    "legalName" TEXT,
    "gstin" VARCHAR(15),
    "gstStateCode" VARCHAR(2),
    "registeredAddressLine1" VARCHAR(100),
    "registeredAddressLine2" VARCHAR(100),
    "registeredCity" VARCHAR(50),
    "registeredRegion" VARCHAR(50),
    "registeredPostalCode" VARCHAR(12),
    "registeredCountryCode" VARCHAR(2),
    "gstRegStatus" "GstRegStatus" NOT NULL DEFAULT 'UNREGISTERED',
    "panEncrypted" BYTEA,
    "panLast4" VARCHAR(4),
    "hsnDefault" VARCHAR(8) NOT NULL DEFAULT '999293',

    CONSTRAINT "OrganizationTaxInfo_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "OrganizationMsmeInfo" (
    "organizationId" UUID NOT NULL,
    "msmeStatus" "MsmeStatus" NOT NULL DEFAULT 'NONE',
    "msmeWrittenAgreementOnFile" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "OrganizationMsmeInfo_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "OrgKybVerification" (
    "organizationId" UUID NOT NULL,
    "kybVerifiedAt" TIMESTAMPTZ(3),

    CONSTRAINT "OrgKybVerification_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "BillingAccount" (
    "id" UUID NOT NULL,
    "ownerOrgId" UUID NOT NULL,
    "billingEmail" VARCHAR(320) NOT NULL,
    "fundingSource" "FundingSource" NOT NULL,
    "walletBalancePaise" BIGINT,
    "creditLimitPaise" BIGINT,
    "minBalancePaise" BIGINT,
    "autoTopUpLastFiredAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Contract" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "purchaseOrderId" UUID,
    "status" "ContractStatus" NOT NULL DEFAULT 'DRAFT',
    "signedAt" TIMESTAMPTZ(3),
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "paymentTermsDays" INTEGER NOT NULL DEFAULT 60,
    "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    "rateCardId" UUID,
    "supersededByContractId" UUID,
    "supersededAt" TIMESTAMPTZ(3),
    "supersessionReason" "ContractSupersessionReason",
    "autoRenewedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Contract_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingSubscription" (
    "id" UUID NOT NULL,
    "contractId" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "model" "SubscriptionModel" NOT NULL,
    "cycle" "BillingCycle" NOT NULL,
    "ratePerSeatPaise" BIGINT,
    "flatFeePaise" BIGINT,
    "activeSeatCount" INTEGER NOT NULL DEFAULT 0,
    "currentCycleStart" TIMESTAMPTZ(3) NOT NULL,
    "currentCycleEnd" TIMESTAMPTZ(3) NOT NULL,
    "nextInvoiceAt" TIMESTAMPTZ(3) NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3),
    "renewalReminderSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletTopUp" (
    "id" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "clientIdempotencyKey" TEXT NOT NULL,
    "gatewayOrderId" TEXT,
    "gatewayPaymentId" TEXT,
    "orderMintClaimId" UUID,
    "orderMintClaimedAt" TIMESTAMPTZ(3),
    "amountPaise" BIGINT NOT NULL,
    "status" "WalletTopUpStatus" NOT NULL DEFAULT 'PENDING',
    "notes" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "confirmedAt" TIMESTAMPTZ(3),
    "capturedAt" TIMESTAMPTZ(3),
    "lastReconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "WalletTopUp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Program" (
    "id" UUID NOT NULL,
    "contractId" UUID NOT NULL,
    "type" "ProgramType" NOT NULL,
    "name" TEXT NOT NULL,
    "status" "ProgramStatus" NOT NULL DEFAULT 'ACTIVE',
    "coveredPlanTypes" "CoveredPlanType"[],
    "configLockedAt" TIMESTAMPTZ(3),
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Program_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LicensedSeatConfig" (
    "programId" UUID NOT NULL,
    "ratePerSeatPaise" BIGINT NOT NULL,
    "cycle" "BillingCycle" NOT NULL,
    "coveredEngagementsPerCycle" INTEGER,
    "overageBehavior" "OverageBehavior" NOT NULL DEFAULT 'BLOCK',
    "activeSeatCount" INTEGER NOT NULL DEFAULT 0,
    "priceCapPerEngagementPaise" BIGINT,
    "overageSurchargeBps" INTEGER,
    "maxOveragePerCyclePaise" BIGINT,

    CONSTRAINT "LicensedSeatConfig_pkey" PRIMARY KEY ("programId")
);

-- CreateTable
CREATE TABLE "CreditPoolConfig" (
    "programId" UUID NOT NULL,
    "cycle" "BillingCycle" NOT NULL,
    "creditBudgetPaise" BIGINT NOT NULL,
    "priceCapPerEngagementPaise" BIGINT,
    "overageBehavior" "OverageBehavior" NOT NULL DEFAULT 'BLOCK',
    "overageSurchargeBps" INTEGER,
    "maxOveragePerCyclePaise" BIGINT,

    CONSTRAINT "CreditPoolConfig_pkey" PRIMARY KEY ("programId")
);

-- CreateTable
CREATE TABLE "ProgramAssignment" (
    "id" UUID NOT NULL,
    "programId" UUID NOT NULL,
    "membershipId" UUID NOT NULL,
    "periodStart" TIMESTAMPTZ(3) NOT NULL,
    "periodEnd" TIMESTAMPTZ(3) NOT NULL,
    "engagementsUsed" INTEGER NOT NULL DEFAULT 0,
    "consumedPaise" BIGINT NOT NULL DEFAULT 0,
    "overageCount" INTEGER NOT NULL DEFAULT 0,
    "status" "AssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "rolledToAssignmentId" UUID,
    "rolledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProgramAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingUtilization" (
    "id" UUID NOT NULL,
    "programAssignmentId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "engagementsConsumed" INTEGER NOT NULL DEFAULT 1,
    "priceAtBookingPaise" BIGINT NOT NULL,
    "wasOverage" BOOLEAN NOT NULL DEFAULT false,
    "reversedAt" TIMESTAMPTZ(3),
    "reversalReason" TEXT,
    "appointmentIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingUtilization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProgramExpertAllowlist" (
    "id" UUID NOT NULL,
    "programId" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProgramExpertAllowlist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RateCard" (
    "id" UUID NOT NULL,
    "ownerOrgId" UUID,
    "ownerContractId" UUID,
    "planType" "CoveredPlanType",
    "planId" UUID,
    "minGrossPaise" BIGINT,
    "maxGrossPaise" BIGINT,
    "platformBps" INTEGER NOT NULL,
    "orgBps" INTEGER NOT NULL,
    "expertBps" INTEGER NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveTo" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RateCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationPayoutAccount" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "accountHolderName" TEXT NOT NULL,
    "accountNumberLast4" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "ifscCode" VARCHAR(11),
    "routingNumber" TEXT,
    "swiftCode" TEXT,
    "razorpayContactId" TEXT,
    "razorpayFundAccountId" TEXT,
    "status" "OrgPayoutAccountStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "verifiedAt" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "payoutsAllowedFromAt" TIMESTAMPTZ(3),
    "payoutsFrozenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationPayoutAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationEarnings" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "expertProfileId" UUID,
    "role" "EarningRole" NOT NULL DEFAULT 'OWNER',
    "cycleOrdinal" INTEGER,
    "grossAmountPaise" BIGINT NOT NULL,
    "platformFeePaise" BIGINT NOT NULL,
    "orgSharePaise" BIGINT NOT NULL,
    "expertSharePaise" BIGINT NOT NULL,
    "refundedAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "rateCardIdApplied" TEXT,
    "platformBpsApplied" INTEGER,
    "orgBpsApplied" INTEGER,
    "expertBpsApplied" INTEGER,
    "status" "EarningStatus" NOT NULL,
    "holdUntilAt" TIMESTAMPTZ(3),
    "preHoldStatus" "EarningStatus",
    "orgPayoutId" UUID,
    "releasedFromPayoutId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationEarnings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationPayout" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "status" "PayoutStatus" NOT NULL,
    "paymentGateway" "PaymentGateway" NOT NULL,
    "periodStart" TIMESTAMPTZ(3) NOT NULL,
    "periodEnd" TIMESTAMPTZ(3) NOT NULL,
    "grossRevenuePaise" BIGINT NOT NULL,
    "platformFeePaise" BIGINT NOT NULL,
    "refundsPaise" BIGINT NOT NULL DEFAULT 0,
    "netPayoutPaise" BIGINT NOT NULL,
    "tdsSectionApplied" TEXT,
    "tdsRateAppliedBps" INTEGER,
    "tdsFinancialYear" TEXT,
    "tdsAmountPaise" BIGINT,
    "tdsDeductedAt" TIMESTAMPTZ(3),
    "needsReconciliationAt" TIMESTAMPTZ(3),
    "debitAccountHash" TEXT,
    "sentFundAccountId" TEXT,
    "mustPayByAt" TIMESTAMPTZ(3),
    "failureReason" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "processedAt" TIMESTAMPTZ(3),
    "failedAt" TIMESTAMPTZ(3),
    "createdBy" TEXT,
    "approvedAt" TIMESTAMPTZ(3),
    "approvedBy" TEXT,
    "orgApprovedBy" TEXT,
    "platformApprovalRequiredAt" TIMESTAMPTZ(3),
    "platformHeldAt" TIMESTAMPTZ(3),
    "gatewayPayoutId" TEXT,
    "gatewayUtr" TEXT,
    "gatewayResponseRaw" JSONB,
    "clawbackAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "clawbackInitiatedAt" TIMESTAMPTZ(3),
    "idempotencyKey" TEXT,
    "orgPayoutAccountId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "OrganizationPayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationInvoice" (
    "id" UUID NOT NULL,
    "billingAccountId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "purchaseOrderId" UUID,
    "contractId" UUID,
    "invoiceNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL DEFAULT 0,
    "status" "OrgInvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "subtotalPaise" BIGINT NOT NULL,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL,
    "hsnCode" VARCHAR(8) NOT NULL DEFAULT '999293',
    "placeOfSupply" VARCHAR(2),
    "isReverseCharge" BOOLEAN NOT NULL DEFAULT false,
    "lutNumber" TEXT,
    "buyerGstin" VARCHAR(15),
    "buyerLegalName" TEXT,
    "buyerAddressLine1" TEXT,
    "buyerAddressLine2" TEXT,
    "buyerCity" TEXT,
    "buyerRegion" VARCHAR(50),
    "buyerPostalCode" VARCHAR(12),
    "buyerCountryCode" VARCHAR(2),
    "buyerStateCode" VARCHAR(2),
    "supplierName" TEXT,
    "supplierGstin" VARCHAR(15),
    "supplierAddress" TEXT,
    "supplierStateCode" VARCHAR(2),
    "irn" VARCHAR(64),
    "ackNumber" TEXT,
    "irpAcknowledgedAt" TIMESTAMPTZ(3),
    "signedQrPayload" TEXT,
    "irpStatus" "IrpStatus" NOT NULL DEFAULT 'PENDING',
    "irpUploadedAt" TIMESTAMPTZ(3),
    "irpLastError" VARCHAR(500),
    "irpLastAttemptAt" TIMESTAMPTZ(3),
    "irpRetryCount" INTEGER NOT NULL DEFAULT 0,
    "billingCycleStart" TIMESTAMPTZ(3),
    "billingCycleEnd" TIMESTAMPTZ(3),
    "autoGenerated" BOOLEAN NOT NULL DEFAULT false,
    "issuedAt" TIMESTAMPTZ(3),
    "pdfStoragePath" TEXT,
    "pdfGeneratedAt" TIMESTAMPTZ(3),
    "dueDate" TIMESTAMPTZ(3) NOT NULL,
    "paidAt" TIMESTAMPTZ(3),
    "pdfUrl" TEXT,
    "providerPaymentId" TEXT,
    "providerPaymentOrderId" TEXT,
    "paymentId" UUID,
    "markedOverdueAt" TIMESTAMPTZ(3),
    "dunningReminderCount" INTEGER NOT NULL DEFAULT 0,
    "lastDunningReminderAt" TIMESTAMPTZ(3),
    "dunningSuspendedAt" TIMESTAMPTZ(3),
    "gstr1ExportedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationInvoiceReceipt" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "method" "InvoiceReceiptMethod" NOT NULL,
    "reference" VARCHAR(64) NOT NULL,
    "receivedOn" DATE NOT NULL,
    "recordedById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizationInvoiceReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoiceLineItem" (
    "id" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "description" VARCHAR(500) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPricePaise" BIGINT NOT NULL,
    "taxPaise" BIGINT,
    "hsnCode" VARCHAR(8),
    "paymentId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceLineItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgInvoiceCounter" (
    "organizationId" UUID NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrgInvoiceCounter_pkey" PRIMARY KEY ("organizationId","fiscalYear")
);

-- CreateTable
CREATE TABLE "OrgCreditNoteCounter" (
    "organizationId" UUID NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrgCreditNoteCounter_pkey" PRIMARY KEY ("organizationId","fiscalYear")
);

-- CreateTable
CREATE TABLE "ConsumerInvoice" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "invoiceNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "supplierName" TEXT NOT NULL,
    "supplierGstin" VARCHAR(15) NOT NULL,
    "supplierAddress" TEXT NOT NULL,
    "supplierStateCode" VARCHAR(2) NOT NULL,
    "buyerName" TEXT NOT NULL,
    "buyerEmail" VARCHAR(320) NOT NULL,
    "buyerAddress" TEXT,
    "buyerStateCode" VARCHAR(2),
    "placeOfSupplySource" "PlaceOfSupplySource" NOT NULL,
    "placeOfSupply" VARCHAR(2),
    "taxableValuePaise" BIGINT NOT NULL,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL,
    "sacCode" VARCHAR(8) NOT NULL DEFAULT '999293',
    "taxRateBps" INTEGER NOT NULL DEFAULT 1800,
    "suppliedAt" TIMESTAMPTZ(3) NOT NULL,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL,
    "pdfStoragePath" TEXT,
    "pdfGeneratedAt" TIMESTAMPTZ(3),
    "gstr1ExportedAt" TIMESTAMPTZ(3),
    "needsBuyerAddress" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsumerInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsumerCreditNote" (
    "id" UUID NOT NULL,
    "creditNoteNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "consumerInvoiceId" UUID NOT NULL,
    "refundId" UUID,
    "disputeId" UUID,
    "reason" TEXT,
    "isCommercial" BOOLEAN NOT NULL DEFAULT false,
    "taxableValuePaise" BIGINT NOT NULL,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL,
    "pdfStoragePath" TEXT,
    "pdfGeneratedAt" TIMESTAMPTZ(3),
    "gstr1ExportedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsumerCreditNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformInvoiceCounter" (
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformInvoiceCounter_pkey" PRIMARY KEY ("fiscalYear")
);

-- CreateTable
CREATE TABLE "PlatformCreditNoteCounter" (
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformCreditNoteCounter_pkey" PRIMARY KEY ("fiscalYear")
);

-- CreateTable
CREATE TABLE "PurchaseOrder" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "poNumber" TEXT NOT NULL,
    "poDate" DATE NOT NULL,
    "validUntil" DATE,
    "totalAmountPaise" BIGINT NOT NULL,
    "remainingAmountPaise" BIGINT NOT NULL,
    "uploadedDocUrl" TEXT,
    "status" "PoStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PurchaseOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationSSOSettings" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "enforceSSO" BOOLEAN NOT NULL DEFAULT false,
    "defaultPersonaForAutoJoin" "Persona" NOT NULL DEFAULT 'LEARNER',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationSSOSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgDomainClaim" (
    "id" UUID NOT NULL,
    "domain" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "claimedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verificationToken" TEXT,
    "verifiedAt" TIMESTAMPTZ(3),

    CONSTRAINT "OrgDomainClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgAuditLog" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "actorMembershipId" TEXT,
    "targetMembershipId" UUID,
    "category" "OrgAuditCategory" NOT NULL,
    "action" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageLedgerEntry" (
    "id" UUID NOT NULL,
    "programAssignmentId" UUID,
    "membershipId" UUID NOT NULL,
    "paymentId" UUID,
    "engagementsConsumed" INTEGER NOT NULL,
    "priceAtBookingPaise" BIGINT NOT NULL,
    "wasOverage" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UsageLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerAccount" (
    "id" TEXT NOT NULL,
    "organizationId" UUID,
    "expertProfileId" UUID,
    "kind" "LedgerAccountKind" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerTransaction" (
    "id" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "kind" "LedgerTransactionKind" NOT NULL,
    "description" TEXT,
    "paymentId" UUID,
    "invoiceId" UUID,
    "payoutId" UUID,
    "postedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" UUID NOT NULL,
    "transactionId" UUID NOT NULL,
    "accountId" TEXT NOT NULL,
    "direction" "LedgerDirection" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewaySettlementLine" (
    "id" UUID NOT NULL,
    "provider" "PaymentGateway" NOT NULL DEFAULT 'RAZORPAY',
    "entityId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "settlementId" TEXT,
    "settlementUtr" TEXT,
    "settledAt" TIMESTAMPTZ(3),
    "amountPaise" BIGINT NOT NULL,
    "feePaise" BIGINT NOT NULL,
    "taxPaise" BIGINT NOT NULL,
    "debitPaise" BIGINT NOT NULL,
    "creditPaise" BIGINT NOT NULL,
    "orderId" TEXT,
    "paymentId" TEXT,
    "disputeId" TEXT,
    "matchedKind" "GatewaySettlementMatchKind",
    "matchedId" TEXT,
    "status" "GatewaySettlementLineStatus" NOT NULL,
    "note" TEXT,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GatewaySettlementLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerReconciliationReport" (
    "id" UUID NOT NULL,
    "runAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scope" TEXT NOT NULL,
    "summary" JSONB NOT NULL,
    "findings" JSONB NOT NULL,
    "isBalanced" BOOLEAN NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "triggeredById" UUID,

    CONSTRAINT "LedgerReconciliationReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsentArtifact" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "subjectPseudonymousId" TEXT,
    "dataFiduciary" TEXT NOT NULL,
    "purposeCodes" TEXT[],
    "grantedAt" TIMESTAMPTZ(3) NOT NULL,
    "withdrawnAt" TIMESTAMPTZ(3),
    "language" TEXT NOT NULL,
    "consentManager" TEXT,
    "version" INTEGER NOT NULL,
    "hash" TEXT NOT NULL,
    "auditRetainedUntil" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsentArtifact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataBreach" (
    "id" UUID NOT NULL,
    "detectedAt" TIMESTAMPTZ(3) NOT NULL,
    "reportedAt" TIMESTAMPTZ(3),
    "affectedUserIds" UUID[],
    "rootCause" TEXT NOT NULL,
    "dpbReference" TEXT,
    "boardInitialNoticeAt" TIMESTAMPTZ(3),
    "principalsNotifiedAt" TIMESTAMPTZ(3),
    "principalNotificationChannel" TEXT,
    "principalNotificationNote" TEXT,

    CONSTRAINT "DataBreach_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DpdpGrievance" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "subject" VARCHAR(200) NOT NULL,
    "description" TEXT NOT NULL,
    "status" "GrievanceStatus" NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DpdpGrievance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertProfile" (
    "id" UUID NOT NULL,
    "deletedAt" TIMESTAMPTZ(3),
    "description" TEXT,
    "experience" DOUBLE PRECISION,
    "ratingAggregatedAt" TIMESTAMPTZ(3),
    "publishedRatingOneToOne" DOUBLE PRECISION,
    "publishedRatingGroup" DOUBLE PRECISION,
    "ratedClientsOneToOne" INTEGER NOT NULL DEFAULT 0,
    "ratedEventsGroup" INTEGER NOT NULL DEFAULT 0,
    "headline" VARCHAR(120),
    "websiteUrl" TEXT,
    "twitterUrl" TEXT,
    "githubUrl" TEXT,
    "videoIntroUrl" TEXT,
    "coverImagePath" TEXT,
    "videoIntroPath" TEXT,
    "videoIntroDurationSeconds" INTEGER,
    "languages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "toolsAndTechnologies" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mentoringStyle" TEXT,
    "offeringFormats" "OfferingFormat"[] DEFAULT ARRAY[]::"OfferingFormat"[],
    "profileCompletionPercentage" INTEGER NOT NULL DEFAULT 0,
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "verificationStatus" "ExpertVerificationStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "learnersHelpedCount" INTEGER NOT NULL DEFAULT 0,
    "domainId" UUID NOT NULL,
    "scheduleType" "ScheduleType" NOT NULL,
    "userId" UUID NOT NULL,
    "isIndependent" BOOLEAN NOT NULL DEFAULT true,
    "bookingMode" "BookingMode" NOT NULL DEFAULT 'INSTANT',
    "isAcceptingRequests" BOOLEAN NOT NULL DEFAULT true,
    "maxOpenRequests" INTEGER,
    "maxActivePlanClients" INTEGER,
    "msmeStatus" "MsmeStatus" NOT NULL DEFAULT 'NONE',
    "udyamNumber" VARCHAR(19),
    "writtenAgreementWithFamiliarise" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertiseDomain" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertiseDomain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertiseSubDomain" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "domainId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertiseSubDomain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertiseTag" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "domainId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertiseTag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertReview" (
    "id" UUID NOT NULL,
    "rating" SMALLINT NOT NULL,
    "reviewDescription" TEXT,
    "expertProfileId" UUID NOT NULL,
    "learnerProfileId" UUID NOT NULL,
    "appointmentId" UUID,
    "ratingUnitId" TEXT,
    "track" "ReviewTrack" NOT NULL,
    "revisionNo" INTEGER NOT NULL DEFAULT 1,
    "editedAt" TIMESTAMPTZ(3),
    "ratingCause" "RatingCause",
    "excludedFromAggregateAt" TIMESTAMPTZ(3),
    "ratedOccurrenceAt" TIMESTAMPTZ(3),
    "replyBody" TEXT,
    "repliedAt" TIMESTAMPTZ(3),
    "replyDeletedAt" TIMESTAMPTZ(3),
    "replyRemovedBy" "ReviewActor",
    "isAnonymous" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMPTZ(3),
    "removedBy" "ReviewActor",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertReviewRevision" (
    "id" UUID NOT NULL,
    "reviewId" UUID NOT NULL,
    "revisionNo" INTEGER NOT NULL,
    "rating" SMALLINT NOT NULL,
    "reviewDescription" TEXT,
    "supersededAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "afterPublicReply" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ExpertReviewRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LearnerProfile" (
    "id" UUID NOT NULL,
    "aboutMe" TEXT,
    "preferredLanguage" TEXT,
    "goals" TEXT,
    "careerStage" "CareerStage",
    "skillsToDevelop" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "budgetPreference" "BudgetPreference",
    "userId" UUID NOT NULL,
    "isIndependent" BOOLEAN NOT NULL DEFAULT true,
    "billingStateCode" VARCHAR(2),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LearnerProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffProfile" (
    "id" UUID NOT NULL,
    "department" TEXT,
    "position" TEXT,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StaffProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminProfile" (
    "id" UUID NOT NULL,
    "notes" TEXT,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AdminProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgWorkspaceProfile" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "defaultLandingOrganizationId" UUID,
    "locale" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrgWorkspaceProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemEvent" (
    "id" UUID NOT NULL,
    "organizationId" UUID,
    "category" TEXT NOT NULL,
    "severity" "SystemEventSeverity" NOT NULL DEFAULT 'INFO',
    "message" TEXT NOT NULL,
    "context" JSONB,
    "correlationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SystemEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsActionLog" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "actorRole" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "correlationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsActionLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsActionProposal" (
    "id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "amountPaise" BIGINT,
    "requestBody" JSONB NOT NULL,
    "routeParams" JSONB NOT NULL,
    "proposedById" UUID,
    "reason" TEXT NOT NULL,
    "status" "OpsActionProposalStatus" NOT NULL DEFAULT 'PROPOSED',
    "decidedById" UUID,
    "decidedAt" TIMESTAMPTZ(3),
    "decisionReason" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "executedOpsActionLogId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpsActionProposal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkExperience" (
    "id" UUID NOT NULL,
    "company" TEXT NOT NULL,
    "companyDomain" TEXT,
    "title" TEXT NOT NULL,
    "location" TEXT,
    "startDate" DATE NOT NULL,
    "endDate" DATE,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WorkExperience_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Certification" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "issuingOrganization" TEXT NOT NULL,
    "issueDate" DATE NOT NULL,
    "expiryDate" DATE,
    "credentialId" TEXT,
    "credentialUrl" TEXT,
    "fileStoragePath" TEXT,
    "fileOriginalName" TEXT,
    "fileMimeType" TEXT,
    "fileSize" INTEGER,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Certification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Education" (
    "id" UUID NOT NULL,
    "institution" TEXT NOT NULL,
    "institutionDomain" TEXT,
    "degree" TEXT NOT NULL,
    "fieldOfStudy" TEXT,
    "startYear" INTEGER,
    "endYear" INTEGER,
    "grade" TEXT,
    "activities" TEXT,
    "description" TEXT,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Education_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Achievement" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "url" TEXT,
    "imageUrl" TEXT,
    "achievementType" "AchievementType" NOT NULL DEFAULT 'OTHER',
    "expertProfileId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Achievement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AvailabilityWindowWeekly" (
    "id" UUID NOT NULL,
    "startDay" "DayOfWeek" NOT NULL,
    "startTimeUtc" SMALLINT NOT NULL,
    "endDay" "DayOfWeek" NOT NULL,
    "endTimeUtc" SMALLINT NOT NULL,
    "utcOffsetMinutes" SMALLINT NOT NULL,
    "timezone" VARCHAR(64) NOT NULL,
    "localStartMinutes" SMALLINT NOT NULL,
    "localEndMinutes" SMALLINT NOT NULL,
    "localStartDay" "DayOfWeek" NOT NULL,
    "localEndDay" "DayOfWeek" NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AvailabilityWindowWeekly_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AvailabilityWindowCustom" (
    "id" UUID NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AvailabilityWindowCustom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultationPlan" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "durationInHours" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "pricePaise" BIGINT NOT NULL,
    "recordingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "language" TEXT NOT NULL DEFAULT 'English',
    "level" "PlanLevel" NOT NULL DEFAULT 'BEGINNER',
    "prerequisites" TEXT,
    "materialProvided" TEXT,
    "learningOutcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetAudience" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "whatsIncluded" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "imageUrl" TEXT,
    "slug" TEXT,
    "expertProfileId" UUID NOT NULL,
    "organizationId" UUID,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "status" "OfferingPlanStatus" NOT NULL DEFAULT 'PUBLISHED',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsultationPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Consultation" (
    "id" UUID NOT NULL,
    "consultationPlanId" UUID NOT NULL,
    "status" "AppointmentStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" UUID NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestNotes" TEXT,
    "pendingPaymentUrl" TEXT,
    "requestIdempotencyKey" TEXT,
    "bookingSource" "BookingSource" NOT NULL DEFAULT 'REQUEST_SUBMITTED',
    "agreedPricePaise" BIGINT,
    "requestFingerprint" VARCHAR(64),
    "cancellationReason" "CancellationReason",
    "cancellationNotes" TEXT,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelledById" UUID,
    "chatFrozenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Consultation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MentorshipPlan" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "durationInMonths" INTEGER NOT NULL DEFAULT 1,
    "durationInWeeks" INTEGER,
    "pricePaise" BIGINT NOT NULL,
    "recordingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "sessionsPerWeek" INTEGER NOT NULL DEFAULT 1,
    "sessionDurationInHours" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "totalSessions" INTEGER NOT NULL DEFAULT 4,
    "emailSupport" "PlanEmailSupport" NOT NULL DEFAULT 'GENERAL',
    "language" TEXT NOT NULL DEFAULT 'English',
    "level" "PlanLevel" NOT NULL DEFAULT 'BEGINNER',
    "prerequisites" TEXT,
    "materialProvided" TEXT,
    "learningOutcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetAudience" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "whatsIncluded" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "imageUrl" TEXT,
    "slug" TEXT,
    "trialEnabled" BOOLEAN NOT NULL DEFAULT false,
    "trialDurationMinutes" INTEGER NOT NULL DEFAULT 30,
    "trialPricePaise" BIGINT NOT NULL DEFAULT 0,
    "expertProfileId" UUID NOT NULL,
    "organizationId" UUID,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "status" "OfferingPlanStatus" NOT NULL DEFAULT 'PUBLISHED',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MentorshipPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Mentorship" (
    "id" UUID NOT NULL,
    "schedulingPeriodStartsAt" TIMESTAMPTZ(3) NOT NULL,
    "schedulingPeriodEndsAt" TIMESTAMPTZ(3) NOT NULL,
    "planEndsAt" TIMESTAMPTZ(3),
    "schedulingTimezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    "status" "AppointmentStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" UUID NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestNotes" TEXT,
    "pendingPaymentUrl" TEXT,
    "bookingSource" "BookingSource" NOT NULL DEFAULT 'REQUEST_SUBMITTED',
    "cancellationReason" "CancellationReason",
    "cancellationNotes" TEXT,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelledById" UUID,
    "chatFrozenAt" TIMESTAMPTZ(3),
    "mentorshipPlanId" UUID NOT NULL,
    "sessionsTotal" INTEGER,
    "sessionsReturned" INTEGER NOT NULL DEFAULT 0,
    "sessionsPerWeek" INTEGER,
    "sessionMinutes" INTEGER,
    "sessionsRefunded" INTEGER NOT NULL DEFAULT 0,
    "renewedFromMentorshipId" UUID,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Mentorship_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Trial" (
    "id" UUID NOT NULL,
    "status" "TrialStatus" NOT NULL,
    "notes" TEXT,
    "learnerProfileId" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "mentorshipPlanId" UUID NOT NULL,
    "agreedPricePaise" BIGINT,
    "appointmentId" UUID,
    "pendingPaymentUrl" TEXT,
    "paymentId" UUID,
    "convertedToMentorshipId" UUID,
    "organizationId" UUID,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "paymentDueAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Trial_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebinarPlan" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "pricePaise" BIGINT NOT NULL,
    "certificateProvided" BOOLEAN NOT NULL DEFAULT false,
    "waitlistEnabled" BOOLEAN NOT NULL DEFAULT true,
    "waitlistMax" INTEGER,
    "recordingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "shareRecordingsWithAllAttendees" BOOLEAN NOT NULL DEFAULT false,
    "durationInHours" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "maxParticipants" INTEGER NOT NULL DEFAULT 100,
    "refundWindowHours" INTEGER,
    "language" TEXT NOT NULL DEFAULT 'English',
    "level" "PlanLevel" NOT NULL DEFAULT 'BEGINNER',
    "prerequisites" TEXT,
    "materialProvided" TEXT,
    "learningOutcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetAudience" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "whatsIncluded" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "imageUrl" TEXT,
    "slug" TEXT,
    "expertProfileId" UUID,
    "organizationId" UUID,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WebinarPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Webinar" (
    "id" UUID NOT NULL,
    "status" "ScheduledEventStatus" NOT NULL DEFAULT 'SCHEDULED',
    "feedbackSummary" TEXT,
    "chatFrozenAt" TIMESTAMPTZ(3),
    "maxParticipants" INTEGER,
    "retimeDeadlineAt" TIMESTAMPTZ(3),
    "webinarPlanId" UUID NOT NULL,
    "sharedRecordingsFromId" UUID,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Webinar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClassPlan" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "pricePaise" BIGINT NOT NULL,
    "certificateProvided" BOOLEAN NOT NULL DEFAULT false,
    "waitlistEnabled" BOOLEAN NOT NULL DEFAULT true,
    "waitlistMax" INTEGER,
    "recordingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "durationInMonths" INTEGER NOT NULL DEFAULT 1,
    "sessionsPerWeek" INTEGER NOT NULL DEFAULT 1,
    "sessionDurationInHours" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "totalSessions" INTEGER NOT NULL DEFAULT 4,
    "emailSupport" "PlanEmailSupport" NOT NULL DEFAULT 'GENERAL',
    "maxParticipants" INTEGER NOT NULL DEFAULT 30,
    "refundWindowHours" INTEGER,
    "lateJoinUntilSession" INTEGER,
    "lateJoinersGetPastRecordings" BOOLEAN NOT NULL DEFAULT false,
    "language" TEXT NOT NULL DEFAULT 'English',
    "level" "PlanLevel" NOT NULL DEFAULT 'BEGINNER',
    "prerequisites" TEXT,
    "materialProvided" TEXT,
    "learningOutcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetAudience" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "whatsIncluded" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "imageUrl" TEXT,
    "slug" TEXT,
    "expertProfileId" UUID,
    "organizationId" UUID,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ClassPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Class" (
    "id" UUID NOT NULL,
    "schedulingPeriodStartsAt" TIMESTAMPTZ(3),
    "schedulingPeriodEndsAt" TIMESTAMPTZ(3),
    "schedulingTimezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    "status" "ScheduledEventStatus" NOT NULL DEFAULT 'SCHEDULED',
    "chatFrozenAt" TIMESTAMPTZ(3),
    "maxParticipants" INTEGER,
    "feedbackSummary" TEXT,
    "retimeDeadlineAt" TIMESTAMPTZ(3),
    "classPlanId" UUID NOT NULL,
    "sharedRecordingsFromId" UUID,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Class_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClassContent" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "contentType" TEXT,
    "contentUrl" TEXT,
    "order" INTEGER NOT NULL,
    "hoursAllotted" DOUBLE PRECISION NOT NULL,
    "sectionLabel" TEXT,
    "outcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "classPlanId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ClassContent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MentorshipContent" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "contentType" TEXT,
    "contentUrl" TEXT,
    "order" INTEGER NOT NULL,
    "hoursAllotted" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "sectionLabel" TEXT,
    "outcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mentorshipPlanId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MentorshipContent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Topic" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Topic_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NewsletterMailingListMember" (
    "id" UUID NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "name" TEXT,
    "status" "NewsletterMailingListMemberStatus" NOT NULL DEFAULT 'PENDING',
    "source" "NewsletterMailingListMemberSource" NOT NULL DEFAULT 'FOOTER',
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "userId" UUID,
    "confirmedAt" TIMESTAMPTZ(3),
    "unsubscribedAt" TIMESTAMPTZ(3),
    "consentIpHash" TEXT,
    "consentUserAgent" TEXT,
    "consentSubjectId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "NewsletterMailingListMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WindowBackupInterest" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "windowEnd" TIMESTAMPTZ(3) NOT NULL,
    "planKind" "AppointmentsType" NOT NULL,
    "planId" UUID,
    "status" "BackupInterestStatus" NOT NULL DEFAULT 'WAITING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMPTZ(3),
    "bookedAt" TIMESTAMPTZ(3),

    CONSTRAINT "WindowBackupInterest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentWaitlist" (
    "id" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "planKind" "AppointmentsType" NOT NULL,
    "planId" UUID NOT NULL,
    "status" "BackupInterestStatus" NOT NULL DEFAULT 'WAITING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "notifiedAt" TIMESTAMPTZ(3),
    "bookedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AppointmentWaitlist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Appointment" (
    "cancellationPolicyId" UUID,
    "id" UUID NOT NULL,
    "appointmentType" "AppointmentsType" NOT NULL,
    "allocationIdempotencyKey" TEXT,
    "consultationId" UUID,
    "mentorshipId" UUID,
    "webinarId" UUID,
    "classId" UUID,
    "organizationId" UUID,
    "deletedAt" TIMESTAMPTZ(3),
    "chatChannelEnsuredAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Appointment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentParticipant" (
    "id" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "ParticipantRole" NOT NULL,
    "status" "ParticipantStatus" NOT NULL DEFAULT 'HELD',
    "holdStartedAt" TIMESTAMPTZ(3),
    "paymentId" UUID,
    "organizationId" UUID,
    "refundWindowHours" INTEGER,
    "sessionsPurchased" INTEGER,
    "removedByUserId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AppointmentParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingStatusHistory" (
    "id" UUID NOT NULL,
    "appointmentId" UUID,
    "entity" "BookingHistoryEntity" NOT NULL,
    "entityId" UUID NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "actorUserId" UUID,
    "reason" TEXT,
    "organizationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CancellationPolicy" (
    "id" UUID NOT NULL,
    "organizationId" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "CancellationPolicyStatus" NOT NULL DEFAULT 'ACTIVE',
    "expertInitiatedBps" INTEGER NOT NULL DEFAULT 10000,
    "policyText" TEXT,
    "publishedByUserId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CancellationPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CancellationPolicyTier" (
    "id" UUID NOT NULL,
    "policyId" UUID NOT NULL,
    "hoursBefore" INTEGER NOT NULL,
    "refundBps" INTEGER NOT NULL,

    CONSTRAINT "CancellationPolicyTier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RescheduleRequest" (
    "id" UUID NOT NULL,
    "releasedSessions" JSONB,
    "originStatus" VARCHAR(32),
    "restoredAt" TIMESTAMPTZ(3),
    "appointmentId" UUID NOT NULL,
    "initiatorRole" "RescheduleInitiatorRole" NOT NULL,
    "initiatedById" UUID NOT NULL,
    "status" "RescheduleRequestStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "reason" TEXT,
    "releasedOccurrenceIds" UUID[],
    "round" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "openForAppointmentId" UUID,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolvedById" UUID,
    "resolutionNote" TEXT,
    "organizationId" UUID,
    "preferredTimeOfDay" "ReschedulePreferredTimeOfDay",
    "preferredDays" "ReschedulePreferredDays",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RescheduleRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RescheduleProposedTime" (
    "id" UUID NOT NULL,
    "rescheduleRequestId" UUID NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "round" INTEGER NOT NULL DEFAULT 1,
    "proposedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RescheduleProposedTime_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentDocument" (
    "id" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "description" TEXT,
    "reviewStatus" "DocumentReviewStatus" NOT NULL DEFAULT 'PENDING',
    "reviewNotes" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "reviewedById" UUID,
    "uploadedByRole" "DocumentUploadRole" NOT NULL DEFAULT 'LEARNER',
    "responseToDocumentId" UUID,
    "rootDocumentId" UUID,
    "versionNo" INTEGER NOT NULL DEFAULT 1,
    "appointmentId" UUID NOT NULL,
    "isStorageMissing" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMPTZ(3),
    "deletedById" UUID,
    "removalRequestedAt" TIMESTAMPTZ(3),
    "removalReason" "DocumentRemovalReason",
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AppointmentDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanMaterial" (
    "id" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "description" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,
    "consultationPlanId" UUID,
    "mentorshipPlanId" UUID,
    "webinarPlanId" UUID,
    "classPlanId" UUID,
    "sessionOrdinal" INTEGER,
    "classId" UUID,
    "webinarId" UUID,
    "isStorageMissing" BOOLEAN NOT NULL DEFAULT false,
    "organizationId" UUID,
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlanMaterial_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanFaq" (
    "id" UUID NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "consultationPlanId" UUID,
    "mentorshipPlanId" UUID,
    "webinarPlanId" UUID,
    "classPlanId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlanFaq_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentOccurrence" (
    "id" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "isTentative" BOOLEAN NOT NULL DEFAULT false,
    "completionStatus" "OccurrenceCompletionStatus" NOT NULL DEFAULT 'SCHEDULED',
    "completedAt" TIMESTAMPTZ(3),
    "appointmentId" UUID NOT NULL,
    "expertProfileId" UUID,
    "deletedAt" TIMESTAMPTZ(3),
    "movedAt" TIMESTAMPTZ(3),
    "hostCancelledAt" TIMESTAMPTZ(3),
    "seatsSettledAt" TIMESTAMPTZ(3),
    "voidedAt" TIMESTAMPTZ(3),
    "outcome" "OccurrenceOutcome",
    "outcomeAt" TIMESTAMPTZ(3),
    "outcomeConfirmedAt" TIMESTAMPTZ(3),
    "deliveredMinutes" INTEGER,
    "lostMinutes" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AppointmentOccurrence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Meeting" (
    "id" UUID NOT NULL,
    "streamCallId" TEXT NOT NULL,
    "platform" "MeetingProvider" NOT NULL DEFAULT 'STREAM',
    "isRecording" BOOLEAN NOT NULL DEFAULT false,
    "recordingStartedAt" TIMESTAMPTZ(3),
    "recordingStartedBy" TEXT,
    "endedAt" TIMESTAMPTZ(3),
    "endedReason" "MeetingEndReason",
    "extendedSeconds" INTEGER NOT NULL DEFAULT 0,
    "extensionsUsed" INTEGER NOT NULL DEFAULT 0,
    "attendanceSettledAt" TIMESTAMPTZ(3),
    "streamReportReadySessionIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attendanceCorroboratedSessionIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lastStreamSessionId" TEXT,
    "lastJoinedAt" TIMESTAMPTZ(3),
    "maintenanceChannelFrozenAt" TIMESTAMPTZ(3),
    "maintenanceChannelRecoveredAt" TIMESTAMPTZ(3),
    "maintenanceWindowId" UUID,
    "appointmentOccurrenceId" UUID NOT NULL,
    "organizationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Meeting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RecordingConsent" (
    "id" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "decision" "RecordingConsentDecision" NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL,
    "noticeVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RecordingConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MeetingPresence" (
    "id" UUID NOT NULL,
    "meetingId" UUID NOT NULL,
    "appointmentOccurrenceId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "userSessionId" TEXT NOT NULL,
    "streamCallId" TEXT,
    "joinedAt" TIMESTAMPTZ(3) NOT NULL,
    "leftAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MeetingPresence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProduct" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID,
    "organizationId" UUID,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" "DigitalProductCategory" NOT NULL,
    "pricePaise" BIGINT NOT NULL,
    "status" "DigitalProductStatus" NOT NULL DEFAULT 'DRAFT',
    "coverImagePath" TEXT,
    "previewAssetId" UUID,
    "allowVideoDownload" BOOLEAN NOT NULL DEFAULT false,
    "takenDownAt" TIMESTAMPTZ(3),
    "takedownReason" TEXT,
    "publishedAt" TIMESTAMPTZ(3),
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DigitalProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductAsset" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "storageKey" TEXT NOT NULL,
    "lineageId" UUID NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "durationSeconds" INTEGER,
    "sectionId" UUID,
    "order" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "DigitalProductAssetStatus" NOT NULL DEFAULT 'PENDING',
    "rejectReason" TEXT,
    "sha256" TEXT,
    "verifiedAt" TIMESTAMPTZ(3),
    "supersededAt" TIMESTAMPTZ(3),
    "purgedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductSection" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DigitalProductSection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductPriceChange" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "pricePaise" BIGINT NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductPriceChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductPurchase" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "buyerId" UUID NOT NULL,
    "gatewayOrderId" TEXT,
    "gatewayPaymentId" TEXT,
    "paymentId" UUID,
    "amountPaise" BIGINT NOT NULL,
    "status" "DigitalProductPurchaseStatus" NOT NULL DEFAULT 'PENDING',
    "firstDownloadedAt" TIMESTAMPTZ(3),
    "refundWindowAcknowledgedAt" TIMESTAMPTZ(3),
    "reconciledAt" TIMESTAMPTZ(3),
    "receiptStagedAt" TIMESTAMPTZ(3),
    "attributionSource" "PaymentAttributionSource",
    "reviewReminderSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DigitalProductPurchase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductDownload" (
    "id" UUID NOT NULL,
    "purchaseId" UUID NOT NULL,
    "assetId" UUID NOT NULL,
    "isStreamed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductDownload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductReport" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "reporterId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DigitalProductReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductReview" (
    "id" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "buyerId" UUID NOT NULL,
    "purchaseId" UUID,
    "rating" SMALLINT NOT NULL,
    "body" TEXT,
    "revisionNo" INTEGER NOT NULL DEFAULT 1,
    "editedAt" TIMESTAMPTZ(3),
    "replyBody" TEXT,
    "repliedAt" TIMESTAMPTZ(3),
    "replyRemovedAt" TIMESTAMPTZ(3),
    "reportReason" TEXT,
    "reportedAt" TIMESTAMPTZ(3),
    "reportResolvedAt" TIMESTAMPTZ(3),
    "removedAt" TIMESTAMPTZ(3),
    "removalReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DigitalProductReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductReviewRevision" (
    "id" UUID NOT NULL,
    "reviewId" UUID NOT NULL,
    "revisionNo" INTEGER NOT NULL,
    "rating" SMALLINT NOT NULL,
    "body" TEXT,
    "supersededAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductReviewRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Recording" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "recordingUrl" TEXT,
    "durationInMinutes" INTEGER NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL,
    "streamRecordingId" TEXT,
    "streamCallId" TEXT,
    "storageType" "RecordingStorageType" NOT NULL DEFAULT 'STREAM_S3',
    "status" "RecordingStatus" NOT NULL DEFAULT 'READY',
    "storagePath" TEXT,
    "origin" "RecordingOrigin" NOT NULL DEFAULT 'STREAM',
    "uploadedById" UUID,
    "uploadAttestedAt" TIMESTAMPTZ(3),
    "thumbnailUrl" TEXT,
    "fileSize" BIGINT,
    "codec" TEXT,
    "resolution" TEXT,
    "streamUrlExpiresAt" TIMESTAMPTZ(3),
    "transferredAt" TIMESTAMPTZ(3),
    "transferAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastTransferError" TEXT,
    "transferFailureAlertedAt" TIMESTAMPTZ(3),
    "meetingId" UUID NOT NULL,
    "organizationId" UUID,
    "removedAt" TIMESTAMPTZ(3),
    "removalReason" "RecordingRemovalReason",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Recording_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MultipartUpload" (
    "id" UUID NOT NULL,
    "purpose" "MultipartUploadPurpose" NOT NULL,
    "status" "MultipartUploadStatus" NOT NULL DEFAULT 'OPEN',
    "storageKey" TEXT NOT NULL,
    "r2UploadId" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "partSizeBytes" INTEGER NOT NULL,
    "originalName" TEXT NOT NULL,
    "uploadedById" UUID,
    "occurrenceId" UUID,
    "recordingId" UUID,
    "productAssetId" UUID,
    "rejectReason" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "contentFingerprint" TEXT,

    CONSTRAINT "MultipartUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payment" (
    "id" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "originalAmountPaise" BIGINT NOT NULL,
    "taxAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "description" TEXT,
    "receiptUrl" TEXT,
    "paymentMethod" "PaymentMethod" NOT NULL,
    "paymentIntent" TEXT NOT NULL,
    "gatewayPaymentId" TEXT,
    "paymentGateway" "PaymentGateway" NOT NULL,
    "paymentStatus" "PaymentStatus" NOT NULL,
    "clientIdempotencyKey" TEXT,
    "requestFingerprint" VARCHAR(64),
    "deletedAt" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3),
    "capturedAt" TIMESTAMPTZ(3),
    "isMockPayment" BOOLEAN NOT NULL DEFAULT false,
    "buyerCountry" VARCHAR(2),
    "isInternational" BOOLEAN NOT NULL DEFAULT false,
    "consumerStateCode" VARCHAR(2),
    "attributionSource" "PaymentAttributionSource",
    "attributionReferralId" UUID,
    "platformFeeBps" INTEGER,
    "gstRegime" "GstRegime",
    "welcomeDiscountPaise" BIGINT,
    "referralReleasedAt" TIMESTAMPTZ(3),
    "refundOwedPaise" BIGINT,
    "refundOwedKey" TEXT,
    "refundOwedReason" TEXT,
    "refundOwedAt" TIMESTAMPTZ(3),
    "refundOwedAttempts" INTEGER NOT NULL DEFAULT 0,
    "refundOwedNextAt" TIMESTAMPTZ(3),
    "payerVpaHash" VARCHAR(64),
    "payerPhoneHash" VARCHAR(64),
    "userId" UUID NOT NULL,
    "appointmentId" UUID,
    "discountCodeId" UUID,
    "organizationId" UUID,
    "hostOrganizationId" UUID,
    "billingAccountId" UUID,
    "billableToOrgInvoiceId" UUID,
    "parentPaymentId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentLeg" (
    "id" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "source" "PaymentLegSource" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "sourceRef" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentLeg_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" TEXT,
    "status" "RefundStatus" NOT NULL,
    "refundId" TEXT NOT NULL,
    "dedupeKey" TEXT,
    "paymentGateway" "PaymentGateway" NOT NULL,
    "metadata" JSONB,
    "endsSeat" BOOLEAN,
    "paymentId" UUID NOT NULL,
    "cascadedAt" TIMESTAMPTZ(3),
    "failureReason" VARCHAR(500),
    "failedAt" TIMESTAMPTZ(3),
    "failedNotifiedAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParkedCapture" (
    "id" UUID NOT NULL,
    "gatewayPaymentId" TEXT NOT NULL,
    "gatewayOrderId" TEXT,
    "paymentId" UUID,
    "reason" "ParkedCaptureReason" NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "refundedMinor" BIGINT NOT NULL DEFAULT 0,
    "status" "ParkedCaptureStatus" NOT NULL DEFAULT 'OPEN',
    "closedAt" TIMESTAMPTZ(3),
    "consoleAttempts" INTEGER NOT NULL DEFAULT 0,
    "claimOpsActionId" UUID,
    "claimAmountMinor" BIGINT,
    "claimedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ParkedCapture_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParkedCaptureRefund" (
    "id" UUID NOT NULL,
    "parkedCaptureId" UUID NOT NULL,
    "gatewayRefundId" TEXT NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "status" "RefundStatus" NOT NULL,
    "opsActionId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ParkedCaptureRefund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dispute" (
    "id" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "deductedAmountPaise" BIGINT,
    "decidedAt" TIMESTAMPTZ(3),
    "reason" TEXT NOT NULL,
    "status" "DisputeStatus" NOT NULL,
    "disputeId" TEXT NOT NULL,
    "paymentGateway" "PaymentGateway" NOT NULL,
    "evidence" JSONB,
    "evidenceSubmittedAt" TIMESTAMPTZ(3),
    "dueAt" TIMESTAMPTZ(3),
    "isChargeRefundable" BOOLEAN NOT NULL DEFAULT true,
    "paymentId" UUID NOT NULL,
    "assignedToUserId" UUID,
    "internalNotes" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Dispute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertEarnings" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "payoutId" UUID,
    "grossAmountPaise" BIGINT NOT NULL,
    "platformFeePaise" BIGINT NOT NULL,
    "expertSharePaise" BIGINT NOT NULL,
    "refundedSharePaise" BIGINT NOT NULL DEFAULT 0,
    "role" "EarningRole" NOT NULL DEFAULT 'OWNER',
    "shareBps" INTEGER NOT NULL DEFAULT 10000,
    "cycleOrdinal" INTEGER,
    "status" "EarningStatus" NOT NULL DEFAULT 'PENDING',
    "holdUntilAt" TIMESTAMPTZ(3),
    "paidAt" TIMESTAMPTZ(3),
    "preHoldStatus" "EarningStatus",
    "releasedFromPayoutId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertEarnings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EarningsHold" (
    "id" UUID NOT NULL,
    "expertEarningsId" UUID,
    "organizationEarningsId" UUID,
    "reason" "EarningsHoldReason" NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "placedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMPTZ(3),
    "releasedById" UUID,
    "note" TEXT,

    CONSTRAINT "EarningsHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertPayout" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "provider" "PaymentGateway" NOT NULL,
    "providerPayoutId" TEXT,
    "amountPaise" BIGINT NOT NULL,
    "status" "PayoutStatus" NOT NULL DEFAULT 'PENDING',
    "method" "PayoutMethod" NOT NULL,
    "batchId" TEXT,
    "isInstant" BOOLEAN NOT NULL DEFAULT false,
    "tdsAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "netAmountPaise" BIGINT,
    "tdsRateAppliedBps" INTEGER,
    "tdsFinancialYear" TEXT,
    "tdsDeductedAt" TIMESTAMPTZ(3),
    "needsReconciliationAt" TIMESTAMPTZ(3),
    "debitAccountHash" TEXT,
    "sentFundAccountId" TEXT,
    "tdsCatchUpFy" TEXT,
    "tdsCarryPaise" BIGINT NOT NULL DEFAULT 0,
    "tdsCreditPaise" BIGINT NOT NULL DEFAULT 0,
    "mustPayByAt" TIMESTAMPTZ(3),
    "failureReason" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "processedAt" TIMESTAMPTZ(3),
    "approvedAt" TIMESTAMPTZ(3),
    "approvedBy" TEXT,
    "createdBy" TEXT,
    "gatewayUtr" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "clawbackAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "clawbackInitiatedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),
    "payoutAccountId" UUID,

    CONSTRAINT "ExpertPayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayoutAccount" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "provider" "PaymentGateway" NOT NULL,
    "accountType" "PayoutAccountType" NOT NULL DEFAULT 'BANK_ACCOUNT',
    "accountHolderName" TEXT,
    "bankName" TEXT,
    "accountNumberLast4" TEXT,
    "ifscCode" VARCHAR(11),
    "upiId" TEXT,
    "razorpayContactId" TEXT,
    "razorpayFundAccId" TEXT,
    "fundAccountValidationId" VARCHAR(32),
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "payoutsAllowedFromAt" TIMESTAMPTZ(3),
    "payoutsFrozenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PayoutAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertTaxInfo" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "panEncrypted" BYTEA,
    "panLast4" VARCHAR(4),
    "isPanVerified" BOOLEAN NOT NULL DEFAULT false,
    "gstin" VARCHAR(15),
    "isGstinVerified" BOOLEAN NOT NULL DEFAULT false,
    "country" VARCHAR(2) NOT NULL DEFAULT 'IN',
    "isIndianResident" BOOLEAN NOT NULL DEFAULT true,
    "taxEntityType" "TaxEntityType",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertTaxInfo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TDSRecord" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID,
    "organizationId" UUID,
    "financialYear" TEXT NOT NULL,
    "quarter" INTEGER NOT NULL,
    "cumulativeAmountCreditedPaise" BIGINT NOT NULL,
    "tdsAmountPaise" BIGINT NOT NULL,
    "tdsRateBps" INTEGER NOT NULL,
    "tdsSection" TEXT,
    "payoutId" UUID,
    "orgPayoutId" UUID,
    "earningsId" UUID,
    "isReversal" BOOLEAN NOT NULL DEFAULT false,
    "isReportedInForm26Q" BOOLEAN NOT NULL DEFAULT false,
    "form26QFilingDate" DATE,
    "challanNumber" TEXT,
    "certificateNumber" TEXT,
    "ackNumber" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "TDSRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TdsRate" (
    "id" UUID NOT NULL,
    "lawCode" "TdsLawCode" NOT NULL,
    "section" TEXT NOT NULL,
    "paymentCode" TEXT,
    "rateBps" INTEGER NOT NULL,
    "noPanRateBps" INTEGER,
    "thresholdPaise" BIGINT,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TdsRate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CreditNote" (
    "id" UUID NOT NULL,
    "creditNoteNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL DEFAULT 0,
    "organizationId" UUID NOT NULL,
    "invoiceId" UUID,
    "refundId" UUID,
    "gatewayRefundId" TEXT,
    "disputeId" UUID,
    "overageEventId" UUID,
    "voidedInvoiceId" UUID,
    "reason" TEXT,
    "isCommercial" BOOLEAN NOT NULL DEFAULT false,
    "docType" "CreditNoteDocType" NOT NULL DEFAULT 'CRN',
    "subtotalPaise" BIGINT NOT NULL,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL,
    "unreversedTaxPaise" BIGINT NOT NULL DEFAULT 0,
    "status" "CreditNoteStatus" NOT NULL DEFAULT 'DRAFT',
    "issuedAt" TIMESTAMPTZ(3),
    "irn" VARCHAR(64),
    "ackNumber" TEXT,
    "irpAcknowledgedAt" TIMESTAMPTZ(3),
    "signedQrPayload" TEXT,
    "irpStatus" "IrpStatus" NOT NULL DEFAULT 'PENDING',
    "irpUploadedAt" TIMESTAMPTZ(3),
    "irpLastError" VARCHAR(500),
    "irpLastAttemptAt" TIMESTAMPTZ(3),
    "irpRetryCount" INTEGER NOT NULL DEFAULT 0,
    "gstr1ExportedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CreditNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TdsAdjustment" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID,
    "organizationId" UUID,
    "tdsRecordId" UUID,
    "payoutId" UUID,
    "orgPayoutId" UUID,
    "refundId" UUID,
    "financialYear" TEXT NOT NULL,
    "quarter" INTEGER NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" TEXT,
    "isReportedInForm26Q" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TdsAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdempotencyRecord" (
    "id" UUID NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseBody" JSONB,
    "responseStatus" INTEGER,
    "completedAt" TIMESTAMPTZ(3),
    "lockedUntilAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEvent" (
    "id" UUID NOT NULL,
    "provider" "WebhookProvider" NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signature" TEXT,
    "isProcessed" BOOLEAN NOT NULL DEFAULT false,
    "processedAt" TIMESTAMPTZ(3),
    "error" TEXT,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMPTZ(3),
    "deferCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DiscountCode" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "discountType" "DiscountType" NOT NULL,
    "percentBps" INTEGER,
    "amountPaise" BIGINT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "expiresAt" TIMESTAMPTZ(3),
    "maxUses" INTEGER,
    "currentUses" INTEGER NOT NULL DEFAULT 0,
    "maxDiscountPaise" BIGINT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DiscountCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCode" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "customCode" TEXT,
    "totalReferrals" INTEGER NOT NULL DEFAULT 0,
    "successfulReferrals" INTEGER NOT NULL DEFAULT 0,
    "totalEarnedPaise" BIGINT NOT NULL DEFAULT 0,
    "maxReferrals" INTEGER NOT NULL DEFAULT 25,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "capYear" TEXT NOT NULL DEFAULT '',
    "yearRewardPaise" BIGINT NOT NULL DEFAULT 0,
    "yearExpertVests" INTEGER NOT NULL DEFAULT 0,
    "capWeek" TEXT NOT NULL DEFAULT '',
    "weekVests" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ReferralCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Referral" (
    "id" UUID NOT NULL,
    "referralCodeId" UUID NOT NULL,
    "referredUserId" UUID NOT NULL,
    "status" "ReferralStatus" NOT NULL DEFAULT 'SIGNED_UP',
    "referrerRewardAmountPaise" BIGINT,
    "refereeRewardAmountPaise" BIGINT,
    "signedUpAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "qualifiedAt" TIMESTAMPTZ(3),
    "qualifyingAction" "ReferralQualifyingAction",
    "qualifyingPaymentId" UUID,
    "qualifyingOccurrenceId" UUID,
    "voidReason" TEXT,
    "vestedAt" TIMESTAMPTZ(3),
    "configVersion" INTEGER,
    "ipHash" VARCHAR(64),
    "userAgent" VARCHAR(256),
    "heldAt" TIMESTAMPTZ(3),
    "heldReason" TEXT,
    "reviewReleasedAt" TIMESTAMPTZ(3),
    "organizationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Referral_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCredit" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "source" "CreditSource" NOT NULL,
    "referralId" UUID,
    "usedAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "remainingAmountPaise" BIGINT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3),
    "usedAt" TIMESTAMPTZ(3),
    "idempotencyKey" TEXT,
    "reason" TEXT,
    "issuedBy" TEXT,
    "reversedAt" TIMESTAMPTZ(3),
    "reversedBy" TEXT,
    "reversedReason" TEXT,
    "state" "ReferralCreditState" NOT NULL DEFAULT 'VESTED',
    "vestedAt" TIMESTAMPTZ(3),
    "voidedAt" TIMESTAMPTZ(3),
    "configVersion" INTEGER,
    "sourceCreditId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCredit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCreditUsage" (
    "id" UUID NOT NULL,
    "creditId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "originalAmountPaise" BIGINT NOT NULL,
    "restoredAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCreditUsage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralProgramConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "isPaused" BOOLEAN NOT NULL DEFAULT false,
    "monthlyBudgetPaise" BIGINT NOT NULL DEFAULT 0,
    "currentPeriod" TEXT NOT NULL DEFAULT '',
    "currentMonthSpentPaise" BIGINT NOT NULL DEFAULT 0,
    "referrerRewardPaise" BIGINT NOT NULL DEFAULT 30000,
    "discountBps" INTEGER NOT NULL DEFAULT 2000,
    "discountMaxPaise" BIGINT NOT NULL DEFAULT 30000,
    "redemptionCapBps" INTEGER NOT NULL DEFAULT 2000,
    "minOrderPaise" BIGINT NOT NULL DEFAULT 50000,
    "creditExpiryDays" INTEGER NOT NULL DEFAULT 90,
    "qualifyWindowDays" INTEGER NOT NULL DEFAULT 30,
    "perCodeLifetimeCap" INTEGER NOT NULL DEFAULT 25,
    "perReferrerYearlyCapPaise" BIGINT NOT NULL DEFAULT 1000000,
    "weeklyVestCap" INTEGER NOT NULL DEFAULT 5,
    "expertYearlyReferralCap" INTEGER NOT NULL DEFAULT 10,
    "expertWaiverSessions" INTEGER NOT NULL DEFAULT 3,
    "expertWaiverDays" INTEGER NOT NULL DEFAULT 90,
    "expertReferralBudgetPaise" BIGINT NOT NULL DEFAULT 180000,
    "foundingWaiverSessions" INTEGER NOT NULL DEFAULT 3,
    "foundingWaiverDays" INTEGER NOT NULL DEFAULT 90,
    "foundingExpertCap" INTEGER NOT NULL DEFAULT 30,
    "holdSameIpReferrals" INTEGER,
    "holdSameDeviceReferrals" INTEGER,
    "holdWindowDays" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ReferralProgramConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertCustomerRelationship" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "buyerUserId" UUID NOT NULL,
    "source" "PaymentAttributionSource" NOT NULL,
    "firstPaymentId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertCustomerRelationship_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformFeeSchedule" (
    "id" UUID NOT NULL,
    "marketplaceBps" INTEGER NOT NULL,
    "ownLinkBps" INTEGER NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "makerUserId" UUID NOT NULL,
    "checkerUserId" UUID,
    "approvedAt" TIMESTAMPTZ(3),
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformFeeSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertFeeWaiver" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "reason" "ExpertFeeWaiverReason" NOT NULL,
    "sessionsRemaining" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "referralId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertFeeWaiver_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformPricingConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "minTrialPricePaise" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformPricingConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformVideoConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "callTargetResolution" "VideoResolution" NOT NULL DEFAULT '720p',
    "recordingQuality" "VideoResolution" NOT NULL DEFAULT '720p',
    "screenshareTargetResolution" "VideoResolution" NOT NULL DEFAULT '1080p',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformVideoConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Collaborator" (
    "id" UUID NOT NULL,
    "expertProfileId" UUID NOT NULL,
    "collaboratorType" "CollaboratorType" NOT NULL,
    "webinarPlanId" UUID,
    "classPlanId" UUID,
    "role" "CollaboratorRole" NOT NULL,
    "tier" "CollaboratorTier" NOT NULL,
    "revenueShareBps" INTEGER NOT NULL,
    "status" "CollaboratorStatus" NOT NULL DEFAULT 'PENDING',
    "invitedById" UUID,
    "acceptedAt" TIMESTAMPTZ(3),
    "endedAt" TIMESTAMPTZ(3),
    "endedByUserId" UUID,
    "respondedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Collaborator_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModerationReport" (
    "id" UUID NOT NULL,
    "type" "ModerationReportType" NOT NULL,
    "status" "ModerationReportStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "description" TEXT,
    "reportCount" INTEGER NOT NULL DEFAULT 1,
    "contentText" TEXT,
    "contentUrl" TEXT,
    "reportedById" UUID NOT NULL,
    "targetUserId" UUID NOT NULL,
    "organizationId" UUID,
    "reviewId" UUID,
    "streamMessageId" TEXT,
    "streamChannelCid" TEXT,
    "assignedToId" UUID,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolvedBy" TEXT,
    "acknowledgementDueAt" TIMESTAMPTZ(3),
    "resolutionDueAt" TIMESTAMPTZ(3),
    "deadlinePolicy" VARCHAR(64),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ModerationReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModerationAction" (
    "id" UUID NOT NULL,
    "actionType" "ModerationActionType" NOT NULL,
    "notes" TEXT,
    "reportId" UUID,
    "reviewId" UUID,
    "feedbackId" UUID,
    "takenById" UUID,
    "sideEffects" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModerationAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExpertProfileVerification" (
    "id" UUID NOT NULL,
    "status" "ProfileVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "expertProfileId" UUID NOT NULL,
    "submittedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "reviewedById" UUID,
    "reviewNotes" TEXT,
    "rejectionReason" TEXT,
    "feedbackDetails" TEXT,
    "reminderSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ExpertProfileVerification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProfileVerificationDocument" (
    "id" UUID NOT NULL,
    "fileName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "description" TEXT,
    "isValid" BOOLEAN,
    "staffFeedback" TEXT,
    "issue" "VerificationDocumentIssue",
    "verificationId" UUID,
    "linkedAt" TIMESTAMPTZ(3),
    "uploadedByUserId" UUID,
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProfileVerificationDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemJobExecution" (
    "id" UUID NOT NULL,
    "jobId" TEXT NOT NULL,
    "jobName" TEXT NOT NULL,
    "status" "SystemJobStatus" NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMPTZ(3),
    "trigger" "JobTrigger" NOT NULL,
    "triggeredByUserId" UUID,
    "environment" VARCHAR(32),
    "outcome" "RunOutcome",
    "result" JSONB,
    "errorLog" TEXT,
    "itemsProcessed" INTEGER,
    "errorCount" INTEGER,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SystemJobExecution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminRunRequest" (
    "id" UUID NOT NULL,
    "job" TEXT NOT NULL,
    "status" "AdminRunRequestStatus" NOT NULL DEFAULT 'REQUESTED',
    "requestedBy" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "windowStart" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "claimedAt" TIMESTAMPTZ(3),
    "finishedAt" TIMESTAMPTZ(3),
    "runId" UUID,
    "idempotencyKey" TEXT,

    CONSTRAINT "AdminRunRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Announcement" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "startDate" TIMESTAMPTZ(3),
    "endDate" TIMESTAMPTZ(3),
    "backgroundColor" TEXT DEFAULT '#000000',
    "textColor" TEXT DEFAULT '#FFFFFF',
    "linkUrl" TEXT,
    "linkText" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Announcement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceWindow" (
    "id" UUID NOT NULL,
    "phase" "MaintenancePhase" NOT NULL DEFAULT 'OFF',
    "reason" TEXT,
    "scheduledAt" TIMESTAMPTZ(3),
    "startedAt" TIMESTAMPTZ(3),
    "endedAt" TIMESTAMPTZ(3),
    "estimatedEnd" TIMESTAMPTZ(3),
    "startedBy" TEXT,
    "endedBy" TEXT,
    "bypassSecret" TEXT,
    "betterstackIncidentId" TEXT,
    "offlineActivatedAt" TIMESTAMPTZ(3),
    "organizationId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MaintenanceWindow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceRemediation" (
    "id" UUID NOT NULL,
    "windowId" UUID NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "requestedBy" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MaintenanceRemediation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceRemediationItem" (
    "id" UUID NOT NULL,
    "remediationId" UUID NOT NULL,
    "appointmentId" UUID NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,

    CONSTRAINT "MaintenanceRemediationItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformIncident" (
    "id" UUID NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "declaredByUserId" UUID,
    "enumeratedAt" TIMESTAMPTZ(3),
    "reportedAt" TIMESTAMPTZ(3),
    "settledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformIncident_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IncidentRemedy" (
    "id" UUID NOT NULL,
    "incidentId" UUID NOT NULL,
    "occurrenceId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "paymentId" UUID,
    "kind" "IncidentRemedyKind" NOT NULL,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "doneAt" TIMESTAMPTZ(3),
    "notifiedAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "rebookedOccurrenceId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IncidentRemedy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SsoProvider" (
    "id" UUID NOT NULL,
    "issuer" TEXT NOT NULL,
    "oidcConfig" TEXT,
    "samlConfig" TEXT,
    "userId" UUID,
    "providerId" TEXT NOT NULL,
    "organizationId" UUID,
    "domain" TEXT NOT NULL,
    "domainVerified" BOOLEAN NOT NULL DEFAULT false,
    "provenAt" TIMESTAMPTZ(3),
    "provenByUserId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SsoProvider_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEndpoint" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "secret" TEXT NOT NULL,
    "status" "WebhookEndpointStatus" NOT NULL DEFAULT 'ACTIVE',
    "eventSubscriptions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "lastSuccessAt" TIMESTAMPTZ(3),
    "lastFailureAt" TIMESTAMPTZ(3),
    "secretRotatedAt" TIMESTAMPTZ(3),
    "previousSecretHash" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WebhookEndpoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookOutbox" (
    "id" UUID NOT NULL,
    "webhookEndpointId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signature" TEXT,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "httpStatusCode" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "deliveredAt" TIMESTAMPTZ(3),

    CONSTRAINT "WebhookOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailOutbox" (
    "id" UUID NOT NULL,
    "recipient" TEXT NOT NULL,
    "fromAddress" TEXT,
    "replyTo" TEXT,
    "subject" TEXT NOT NULL,
    "htmlBody" TEXT NOT NULL,
    "textBody" TEXT,
    "emailType" TEXT NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "resendId" TEXT,
    "entityRef" TEXT,
    "deliveryUserId" UUID,
    "deliveryCategory" "NotificationCategory",
    "firstAttemptAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmailOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailBatchOutbox" (
    "id" UUID NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "emailType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "firstAttemptAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "EmailBatchOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationOutbox" (
    "id" UUID NOT NULL,
    "workflowId" TEXT NOT NULL,
    "kind" "NotificationOutboxKind" NOT NULL,
    "recipients" TEXT[],
    "payload" JSONB NOT NULL,
    "transactionId" TEXT NOT NULL,
    "entityRef" TEXT,
    "notBeforeAt" TIMESTAMPTZ(3),
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "firstAttemptAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "NotificationOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailEvent" (
    "id" UUID NOT NULL,
    "svixId" TEXT NOT NULL,
    "resendId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailSuppression" (
    "email" VARCHAR(320) NOT NULL,
    "reason" "EmailSuppressionReason" NOT NULL,
    "sourceEventId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailSuppression_pkey" PRIMARY KEY ("email")
);

-- CreateTable
CREATE TABLE "Passkey" (
    "id" UUID NOT NULL,
    "name" TEXT,
    "publicKey" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "credentialID" TEXT NOT NULL,
    "counter" INTEGER NOT NULL,
    "deviceType" TEXT NOT NULL,
    "backedUp" BOOLEAN NOT NULL,
    "transports" TEXT,
    "aaguid" TEXT,
    "createdAt" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Passkey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TwoFactor" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "secret" TEXT NOT NULL,
    "backupCodes" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT true,
    "failedVerificationCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMPTZ(3),

    CONSTRAINT "TwoFactor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErasureRequest" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "status" "ErasureStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "processedByAdminId" UUID,
    "notes" TEXT,

    CONSTRAINT "ErasureRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StreamRevocationOutbox" (
    "id" UUID NOT NULL,
    "kind" "StreamRevocationKind" NOT NULL DEFAULT 'ERASURE_REVOKE',
    "erasureRequestId" UUID,
    "userId" UUID,
    "counterpartUserId" UUID,
    "planType" "CollaboratorType",
    "planId" TEXT NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "completedAt" TIMESTAMPTZ(3),
    "resumeAfter" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StreamRevocationOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorErasureOutbox" (
    "id" UUID NOT NULL,
    "erasureRequestId" UUID NOT NULL,
    "vendor" "ErasureVendor" NOT NULL,
    "vendorRef" TEXT NOT NULL,
    "payload" JSONB,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "VendorErasureOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgDataExportJob" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "requestedByMembershipId" UUID NOT NULL,
    "kind" "OrgDataExportKind" NOT NULL DEFAULT 'FULL',
    "status" "OrgDataExportStatus" NOT NULL DEFAULT 'PENDING',
    "fileUrl" TEXT,
    "fileSizeBytes" BIGINT,
    "expiresAt" TIMESTAMPTZ(3),
    "error" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "OrgDataExportJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgDataExportArtifact" (
    "exportJobId" UUID NOT NULL,
    "attemptStartedAt" TIMESTAMPTZ(3) NOT NULL,
    "bucket" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastDeleteAttemptedAt" TIMESTAMPTZ(3),
    "fileSizeBytes" BIGINT,

    CONSTRAINT "OrgDataExportArtifact_pkey" PRIMARY KEY ("exportJobId","attemptStartedAt")
);

-- CreateTable
CREATE TABLE "OrgBrandingProfile" (
    "organizationId" UUID NOT NULL,
    "logo" TEXT,
    "bannerImage" TEXT,
    "primaryColor" TEXT,
    "secondaryColor" TEXT,
    "description" TEXT,
    "industry" TEXT,
    "website" TEXT,
    "sizeBucket" "OrgSizeBucket",
    "directoryType" "OrgDirectoryType",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrgBrandingProfile_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "OverageEvent" (
    "id" UUID NOT NULL,
    "programAssignmentId" UUID NOT NULL,
    "bookingUtilizationId" UUID NOT NULL,
    "batchKey" TEXT,
    "overageBehavior" "OverageBehavior" NOT NULL,
    "basePaise" BIGINT NOT NULL DEFAULT 0,
    "surchargePaise" BIGINT NOT NULL DEFAULT 0,
    "marginalPaise" BIGINT NOT NULL,
    "chargeStatus" "OverageChargeStatus" NOT NULL DEFAULT 'PENDING',
    "paymentId" UUID,
    "invoiceLineItemId" UUID,
    "settledAt" TIMESTAMPTZ(3),
    "reversedAt" TIMESTAMPTZ(3),
    "chargeFailureReason" VARCHAR(500),
    "chargeTimedOutAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OverageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Lead" (
    "id" UUID NOT NULL,
    "submissionKey" TEXT NOT NULL,
    "sourceCategory" "LeadSource" NOT NULL,
    "companyName" TEXT,
    "contactName" TEXT NOT NULL,
    "contactEmail" VARCHAR(320) NOT NULL,
    "phone" VARCHAR(16),
    "subject" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "status" "LeadStatus" NOT NULL DEFAULT 'NEW',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_ExpertProfileToExpertiseSubDomain" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_ExpertProfileToExpertiseSubDomain_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_ExpertProfileToExpertiseTag" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_ExpertProfileToExpertiseTag_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToConsultationPlan" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_TopicToConsultationPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToMentorshipPlan" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_TopicToMentorshipPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToClassPlan" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_TopicToClassPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToWebinarPlan" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_TopicToWebinarPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE UNIQUE INDEX "User_phone_key" ON "User"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "User_razorpayCustomerId_key" ON "User"("razorpayCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "User_pseudonymousId_key" ON "User"("pseudonymousId");

-- CreateIndex
CREATE INDEX "User_role_idx" ON "User"("role");

-- CreateIndex
CREATE INDEX "User_erasedAt_idx" ON "User"("erasedAt");

-- CreateIndex
CREATE UNIQUE INDEX "OnboardingDraft_userId_key" ON "OnboardingDraft"("userId");

-- CreateIndex
CREATE INDEX "PlatformFeedback_userId_idx" ON "PlatformFeedback"("userId");

-- CreateIndex
CREATE INDEX "SupportFlowOutcome_createdAt_outcome_idx" ON "SupportFlowOutcome"("createdAt", "outcome");

-- CreateIndex
CREATE INDEX "SupportFlowOutcome_flowKey_outcome_idx" ON "SupportFlowOutcome"("flowKey", "outcome");

-- CreateIndex
CREATE INDEX "SupportFlowOutcome_userId_createdAt_idx" ON "SupportFlowOutcome"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportFlowOutcome_organizationId_createdAt_idx" ON "SupportFlowOutcome"("organizationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCase_referenceNumber_key" ON "SupportCase"("referenceNumber");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCase_moderationReportId_key" ON "SupportCase"("moderationReportId");

-- CreateIndex
CREATE INDEX "SupportCase_requesterUserId_status_idx" ON "SupportCase"("requesterUserId", "status");

-- CreateIndex
CREATE INDEX "SupportCase_appointmentId_requesterUserId_idx" ON "SupportCase"("appointmentId", "requesterUserId");

-- CreateIndex
CREATE INDEX "SupportCase_appointmentOccurrenceId_idx" ON "SupportCase"("appointmentOccurrenceId");

-- CreateIndex
CREATE INDEX "SupportCase_organizationId_status_idx" ON "SupportCase"("organizationId", "status");

-- CreateIndex
CREATE INDEX "SupportCase_assignedToId_status_idx" ON "SupportCase"("assignedToId", "status");

-- CreateIndex
CREATE INDEX "SupportCase_status_lastMessageAt_idx" ON "SupportCase"("status", "lastMessageAt");

-- CreateIndex
CREATE INDEX "SupportCase_status_autoCloseLastAttemptAt_resolvedAt_id_idx" ON "SupportCase"("status", "autoCloseLastAttemptAt", "resolvedAt", "id");

-- CreateIndex
CREATE INDEX "SupportCase_acknowledgedAt_ackDueAt_idx" ON "SupportCase"("acknowledgedAt", "ackDueAt");

-- CreateIndex
CREATE INDEX "SupportCase_resolvedAt_resolutionDueAt_idx" ON "SupportCase"("resolvedAt", "resolutionDueAt");

-- CreateIndex
CREATE INDEX "SupportCase_resolvedAt_statutoryDueAt_idx" ON "SupportCase"("resolvedAt", "statutoryDueAt");

-- CreateIndex
CREATE INDEX "SupportCase_receivedAt_idx" ON "SupportCase"("receivedAt");

-- CreateIndex
CREATE INDEX "SupportCase_problemCaseId_idx" ON "SupportCase"("problemCaseId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCase_submitterUserId_clientIntakeId_key" ON "SupportCase"("submitterUserId", "clientIntakeId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCase_appealOfDecisionId_submitterUserId_key" ON "SupportCase"("appealOfDecisionId", "submitterUserId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCase_appealOfModerationActionId_submitterUserId_key" ON "SupportCase"("appealOfModerationActionId", "submitterUserId");

-- CreateIndex
CREATE INDEX "SupportCaseSubject_subjectType_subjectId_idx" ON "SupportCaseSubject"("subjectType", "subjectId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseSubject_caseId_subjectType_subjectId_key" ON "SupportCaseSubject"("caseId", "subjectType", "subjectId");

-- CreateIndex
CREATE INDEX "SupportCaseMessage_authorUserId_idx" ON "SupportCaseMessage"("authorUserId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseMessage_caseId_clientTurnId_key" ON "SupportCaseMessage"("caseId", "clientTurnId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseMessage_caseId_seq_key" ON "SupportCaseMessage"("caseId", "seq");

-- CreateIndex
CREATE INDEX "SupportCaseEvent_caseId_createdAt_idx" ON "SupportCaseEvent"("caseId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportCaseEvent_actorId_idx" ON "SupportCaseEvent"("actorId");

-- CreateIndex
CREATE INDEX "SupportCaseEvidenceRequest_recipientUserId_respondedAt_idx" ON "SupportCaseEvidenceRequest"("recipientUserId", "respondedAt");

-- CreateIndex
CREATE INDEX "SupportCaseEvidenceRequest_dueAt_respondedAt_cancelledAt_idx" ON "SupportCaseEvidenceRequest"("dueAt", "respondedAt", "cancelledAt");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseEvidenceRequest_caseId_clientActionId_key" ON "SupportCaseEvidenceRequest"("caseId", "clientActionId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseDecision_supersedesDecisionId_key" ON "SupportCaseDecision"("supersedesDecisionId");

-- CreateIndex
CREATE INDEX "SupportCaseDecision_caseId_createdAt_idx" ON "SupportCaseDecision"("caseId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportCaseDecision_decidedById_idx" ON "SupportCaseDecision"("decidedById");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseDecision_caseId_clientActionId_key" ON "SupportCaseDecision"("caseId", "clientActionId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportFinancialRecommendation_refundId_key" ON "SupportFinancialRecommendation"("refundId");

-- CreateIndex
CREATE INDEX "SupportFinancialRecommendation_caseId_decidedAt_idx" ON "SupportFinancialRecommendation"("caseId", "decidedAt");

-- CreateIndex
CREATE INDEX "SupportFinancialRecommendation_paymentId_idx" ON "SupportFinancialRecommendation"("paymentId");

-- CreateIndex
CREATE INDEX "SupportFinancialRecommendation_proposedById_idx" ON "SupportFinancialRecommendation"("proposedById");

-- CreateIndex
CREATE INDEX "SupportFinancialRecommendation_decidedById_idx" ON "SupportFinancialRecommendation"("decidedById");

-- CreateIndex
CREATE UNIQUE INDEX "SupportFinancialRecommendation_caseId_clientActionId_key" ON "SupportFinancialRecommendation"("caseId", "clientActionId");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseAttachment_storagePath_key" ON "SupportCaseAttachment"("storagePath");

-- CreateIndex
CREATE INDEX "SupportCaseAttachment_caseId_idx" ON "SupportCaseAttachment"("caseId");

-- CreateIndex
CREATE INDEX "SupportCaseAttachment_messageId_idx" ON "SupportCaseAttachment"("messageId");

-- CreateIndex
CREATE INDEX "SupportCaseAttachment_evidenceRequestId_idx" ON "SupportCaseAttachment"("evidenceRequestId");

-- CreateIndex
CREATE INDEX "SupportCaseAttachment_uploadedById_idx" ON "SupportCaseAttachment"("uploadedById");

-- CreateIndex
CREATE UNIQUE INDEX "SupportCaseChatAccess_opsActionId_key" ON "SupportCaseChatAccess"("opsActionId");

-- CreateIndex
CREATE INDEX "SupportCaseChatAccess_caseId_createdAt_idx" ON "SupportCaseChatAccess"("caseId", "createdAt");

-- CreateIndex
CREATE INDEX "SupportCaseChatAccess_grantedById_createdAt_idx" ON "SupportCaseChatAccess"("grantedById", "createdAt");

-- CreateIndex
CREATE INDEX "AppointmentFeedback_appointmentId_userId_idx" ON "AppointmentFeedback"("appointmentId", "userId");

-- CreateIndex
CREATE INDEX "AppointmentFeedback_appointmentOccurrenceId_idx" ON "AppointmentFeedback"("appointmentOccurrenceId");

-- CreateIndex
CREATE INDEX "AppointmentFeedback_userId_idx" ON "AppointmentFeedback"("userId");

-- CreateIndex
CREATE INDEX "AppointmentFeedback_organizationId_raterRole_createdAt_idx" ON "AppointmentFeedback"("organizationId", "raterRole", "createdAt");

-- CreateIndex
CREATE INDEX "AppointmentFeedback_organizationId_raterRole_expertProfileI_idx" ON "AppointmentFeedback"("organizationId", "raterRole", "expertProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "CookiePreference_userId_key" ON "CookiePreference"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "CookiePreference_sessionId_key" ON "CookiePreference"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationPreference_userId_key" ON "NotificationPreference"("userId");

-- CreateIndex
CREATE INDEX "Account_userId_idx" ON "Account"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Account_providerId_accountId_key" ON "Account"("providerId", "accountId");

-- CreateIndex
CREATE UNIQUE INDEX "Session_token_key" ON "Session"("token");

-- CreateIndex
CREATE INDEX "Session_userId_createdAt_idx" ON "Session"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

-- CreateIndex
CREATE INDEX "Verification_identifier_idx" ON "Verification"("identifier");

-- CreateIndex
CREATE INDEX "Verification_expiresAt_idx" ON "Verification"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "SessionAccessLog_sessionId_key" ON "SessionAccessLog"("sessionId");

-- CreateIndex
CREATE INDEX "SessionAccessLog_endedAt_startedAt_idx" ON "SessionAccessLog"("endedAt", "startedAt");

-- CreateIndex
CREATE INDEX "SessionAccessLog_userId_startedAt_idx" ON "SessionAccessLog"("userId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Organization_slug_key" ON "Organization"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "Organization_billingAccountId_key" ON "Organization"("billingAccountId");

-- CreateIndex
CREATE INDEX "Organization_status_idx" ON "Organization"("status");

-- CreateIndex
CREATE INDEX "Organization_canSponsor_canHost_idx" ON "Organization"("canSponsor", "canHost");

-- CreateIndex
CREATE INDEX "Organization_kind_idx" ON "Organization"("kind");

-- CreateIndex
CREATE INDEX "Organization_canHost_isPublic_status_idx" ON "Organization"("canHost", "isPublic", "status");

-- CreateIndex
CREATE INDEX "Organization_isPublic_status_idx" ON "Organization"("isPublic", "status");

-- CreateIndex
CREATE INDEX "Organization_dataResidencyRegion_idx" ON "Organization"("dataResidencyRegion");

-- CreateIndex
CREATE INDEX "Organization_lastAccrualRollupAt_id_idx" ON "Organization"("lastAccrualRollupAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Invitation_token_key" ON "Invitation"("token");

-- CreateIndex
CREATE INDEX "Invitation_email_idx" ON "Invitation"("email");

-- CreateIndex
CREATE INDEX "Invitation_organizationId_status_idx" ON "Invitation"("organizationId", "status");

-- CreateIndex
CREATE INDEX "Invitation_organizationId_email_status_idx" ON "Invitation"("organizationId", "email", "status");

-- CreateIndex
CREATE INDEX "Invitation_inviterId_idx" ON "Invitation"("inviterId");

-- CreateIndex
CREATE INDEX "Invitation_userId_idx" ON "Invitation"("userId");

-- CreateIndex
CREATE INDEX "Membership_organizationId_role_status_idx" ON "Membership"("organizationId", "role", "status");

-- CreateIndex
CREATE INDEX "Membership_organizationId_persona_status_idx" ON "Membership"("organizationId", "persona", "status");

-- CreateIndex
CREATE INDEX "Membership_userId_status_idx" ON "Membership"("userId", "status");

-- CreateIndex
CREATE INDEX "Membership_learnerProfileId_idx" ON "Membership"("learnerProfileId");

-- CreateIndex
CREATE INDEX "Membership_expertProfileId_idx" ON "Membership"("expertProfileId");

-- CreateIndex
CREATE INDEX "Membership_departmentLabel_idx" ON "Membership"("departmentLabel");

-- CreateIndex
CREATE INDEX "Membership_rateCardOverrideId_idx" ON "Membership"("rateCardOverrideId");

-- CreateIndex
CREATE UNIQUE INDEX "Membership_userId_organizationId_key" ON "Membership"("userId", "organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingAccount_ownerOrgId_key" ON "BillingAccount"("ownerOrgId");

-- CreateIndex
CREATE INDEX "BillingAccount_fundingSource_idx" ON "BillingAccount"("fundingSource");

-- CreateIndex
CREATE UNIQUE INDEX "Contract_supersededByContractId_key" ON "Contract"("supersededByContractId");

-- CreateIndex
CREATE INDEX "Contract_organizationId_status_idx" ON "Contract"("organizationId", "status");

-- CreateIndex
CREATE INDEX "Contract_effectiveFrom_effectiveTo_idx" ON "Contract"("effectiveFrom", "effectiveTo");

-- CreateIndex
CREATE INDEX "Contract_billingAccountId_idx" ON "Contract"("billingAccountId");

-- CreateIndex
CREATE INDEX "Contract_purchaseOrderId_idx" ON "Contract"("purchaseOrderId");

-- CreateIndex
CREATE INDEX "Contract_rateCardId_idx" ON "Contract"("rateCardId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingSubscription_contractId_key" ON "BillingSubscription"("contractId");

-- CreateIndex
CREATE UNIQUE INDEX "BillingSubscription_billingAccountId_key" ON "BillingSubscription"("billingAccountId");

-- CreateIndex
CREATE INDEX "BillingSubscription_nextInvoiceAt_idx" ON "BillingSubscription"("nextInvoiceAt");

-- CreateIndex
CREATE INDEX "BillingSubscription_currentCycleEnd_idx" ON "BillingSubscription"("currentCycleEnd");

-- CreateIndex
CREATE UNIQUE INDEX "WalletTopUp_clientIdempotencyKey_key" ON "WalletTopUp"("clientIdempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "WalletTopUp_gatewayOrderId_key" ON "WalletTopUp"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "WalletTopUp_gatewayPaymentId_key" ON "WalletTopUp"("gatewayPaymentId");

-- CreateIndex
CREATE INDEX "WalletTopUp_billingAccountId_createdAt_idx" ON "WalletTopUp"("billingAccountId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletTopUp_status_createdAt_idx" ON "WalletTopUp"("status", "createdAt");

-- CreateIndex
CREATE INDEX "WalletTopUp_status_lastReconciledAt_id_idx" ON "WalletTopUp"("status", "lastReconciledAt", "id");

-- CreateIndex
CREATE INDEX "Program_contractId_type_status_idx" ON "Program"("contractId", "type", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ProgramAssignment_rolledToAssignmentId_key" ON "ProgramAssignment"("rolledToAssignmentId");

-- CreateIndex
CREATE INDEX "ProgramAssignment_membershipId_periodEnd_idx" ON "ProgramAssignment"("membershipId", "periodEnd");

-- CreateIndex
CREATE INDEX "ProgramAssignment_status_periodEnd_idx" ON "ProgramAssignment"("status", "periodEnd");

-- CreateIndex
CREATE UNIQUE INDEX "ProgramAssignment_programId_membershipId_periodStart_key" ON "ProgramAssignment"("programId", "membershipId", "periodStart");

-- CreateIndex
CREATE UNIQUE INDEX "BookingUtilization_paymentId_key" ON "BookingUtilization"("paymentId");

-- CreateIndex
CREATE INDEX "BookingUtilization_programAssignmentId_createdAt_idx" ON "BookingUtilization"("programAssignmentId", "createdAt");

-- CreateIndex
CREATE INDEX "ProgramExpertAllowlist_expertProfileId_idx" ON "ProgramExpertAllowlist"("expertProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "ProgramExpertAllowlist_programId_expertProfileId_key" ON "ProgramExpertAllowlist"("programId", "expertProfileId");

-- CreateIndex
CREATE INDEX "RateCard_ownerOrgId_effectiveFrom_idx" ON "RateCard"("ownerOrgId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "RateCard_ownerContractId_effectiveFrom_idx" ON "RateCard"("ownerContractId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "RateCard_ownerOrgId_planType_idx" ON "RateCard"("ownerOrgId", "planType");

-- CreateIndex
CREATE INDEX "RateCard_ownerContractId_planType_idx" ON "RateCard"("ownerContractId", "planType");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationPayoutAccount_organizationId_key" ON "OrganizationPayoutAccount"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationPayoutAccount_razorpayContactId_key" ON "OrganizationPayoutAccount"("razorpayContactId");

-- CreateIndex
CREATE INDEX "OrganizationEarnings_paymentId_organizationId_idx" ON "OrganizationEarnings"("paymentId", "organizationId");

-- CreateIndex
CREATE INDEX "OrganizationEarnings_expertProfileId_idx" ON "OrganizationEarnings"("expertProfileId");

-- CreateIndex
CREATE INDEX "OrganizationEarnings_organizationId_status_createdAt_idx" ON "OrganizationEarnings"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "OrganizationEarnings_orgPayoutId_idx" ON "OrganizationEarnings"("orgPayoutId");

-- CreateIndex
CREATE INDEX "OrganizationEarnings_releasedFromPayoutId_idx" ON "OrganizationEarnings"("releasedFromPayoutId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationPayout_gatewayPayoutId_key" ON "OrganizationPayout"("gatewayPayoutId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationPayout_idempotencyKey_key" ON "OrganizationPayout"("idempotencyKey");

-- CreateIndex
CREATE INDEX "OrganizationPayout_organizationId_status_idx" ON "OrganizationPayout"("organizationId", "status");

-- CreateIndex
CREATE INDEX "OrganizationPayout_periodStart_periodEnd_idx" ON "OrganizationPayout"("periodStart", "periodEnd");

-- CreateIndex
CREATE INDEX "OrganizationPayout_organizationId_createdAt_id_idx" ON "OrganizationPayout"("organizationId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "OrganizationPayout_approvedBy_idx" ON "OrganizationPayout"("approvedBy");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_irn_key" ON "OrganizationInvoice"("irn");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_providerPaymentId_key" ON "OrganizationInvoice"("providerPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_providerPaymentOrderId_key" ON "OrganizationInvoice"("providerPaymentOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_paymentId_key" ON "OrganizationInvoice"("paymentId");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_gstr1ExportedAt_idx" ON "OrganizationInvoice"("gstr1ExportedAt");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_organizationId_createdAt_id_idx" ON "OrganizationInvoice"("organizationId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_organizationId_status_dueDate_idx" ON "OrganizationInvoice"("organizationId", "status", "dueDate");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_organizationId_fiscalYear_issuedAt_idx" ON "OrganizationInvoice"("organizationId", "fiscalYear", "issuedAt");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_billingCycleStart_billingCycleEnd_idx" ON "OrganizationInvoice"("billingCycleStart", "billingCycleEnd");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_status_dueDate_markedOverdueAt_idx" ON "OrganizationInvoice"("status", "dueDate", "markedOverdueAt");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_billingAccountId_idx" ON "OrganizationInvoice"("billingAccountId");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_contractId_idx" ON "OrganizationInvoice"("contractId");

-- CreateIndex
CREATE INDEX "OrganizationInvoice_purchaseOrderId_idx" ON "OrganizationInvoice"("purchaseOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoice_organizationId_invoiceNumber_key" ON "OrganizationInvoice"("organizationId", "invoiceNumber");

-- CreateIndex
CREATE INDEX "OrganizationInvoiceReceipt_invoiceId_idx" ON "OrganizationInvoiceReceipt"("invoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationInvoiceReceipt_organizationId_reference_key" ON "OrganizationInvoiceReceipt"("organizationId", "reference");

-- CreateIndex
CREATE INDEX "InvoiceLineItem_invoiceId_position_idx" ON "InvoiceLineItem"("invoiceId", "position");

-- CreateIndex
CREATE INDEX "InvoiceLineItem_hsnCode_idx" ON "InvoiceLineItem"("hsnCode");

-- CreateIndex
CREATE INDEX "InvoiceLineItem_paymentId_idx" ON "InvoiceLineItem"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumerInvoice_paymentId_key" ON "ConsumerInvoice"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumerInvoice_invoiceNumber_key" ON "ConsumerInvoice"("invoiceNumber");

-- CreateIndex
CREATE INDEX "ConsumerInvoice_userId_issuedAt_idx" ON "ConsumerInvoice"("userId", "issuedAt");

-- CreateIndex
CREATE INDEX "ConsumerInvoice_fiscalYear_issuedAt_idx" ON "ConsumerInvoice"("fiscalYear", "issuedAt");

-- CreateIndex
CREATE INDEX "ConsumerInvoice_gstr1ExportedAt_idx" ON "ConsumerInvoice"("gstr1ExportedAt");

-- CreateIndex
CREATE INDEX "ConsumerInvoice_issuedAt_idx" ON "ConsumerInvoice"("issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumerCreditNote_creditNoteNumber_key" ON "ConsumerCreditNote"("creditNoteNumber");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumerCreditNote_refundId_key" ON "ConsumerCreditNote"("refundId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumerCreditNote_disputeId_key" ON "ConsumerCreditNote"("disputeId");

-- CreateIndex
CREATE INDEX "ConsumerCreditNote_consumerInvoiceId_idx" ON "ConsumerCreditNote"("consumerInvoiceId");

-- CreateIndex
CREATE INDEX "ConsumerCreditNote_fiscalYear_issuedAt_idx" ON "ConsumerCreditNote"("fiscalYear", "issuedAt");

-- CreateIndex
CREATE INDEX "ConsumerCreditNote_gstr1ExportedAt_idx" ON "ConsumerCreditNote"("gstr1ExportedAt");

-- CreateIndex
CREATE INDEX "ConsumerCreditNote_issuedAt_idx" ON "ConsumerCreditNote"("issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseOrder_organizationId_poNumber_key" ON "PurchaseOrder"("organizationId", "poNumber");

-- CreateIndex
CREATE UNIQUE INDEX "OrganizationSSOSettings_organizationId_key" ON "OrganizationSSOSettings"("organizationId");

-- CreateIndex
CREATE INDEX "OrgDomainClaim_domain_idx" ON "OrgDomainClaim"("domain");

-- CreateIndex
CREATE UNIQUE INDEX "OrgDomainClaim_organizationId_domain_key" ON "OrgDomainClaim"("organizationId", "domain");

-- CreateIndex
CREATE INDEX "OrgAuditLog_organizationId_createdAt_idx" ON "OrgAuditLog"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "OrgAuditLog_organizationId_category_createdAt_idx" ON "OrgAuditLog"("organizationId", "category", "createdAt");

-- CreateIndex
CREATE INDEX "OrgAuditLog_actorMembershipId_idx" ON "OrgAuditLog"("actorMembershipId");

-- CreateIndex
CREATE INDEX "OrgAuditLog_targetMembershipId_idx" ON "OrgAuditLog"("targetMembershipId");

-- CreateIndex
CREATE INDEX "UsageLedgerEntry_membershipId_createdAt_idx" ON "UsageLedgerEntry"("membershipId", "createdAt");

-- CreateIndex
CREATE INDEX "UsageLedgerEntry_programAssignmentId_createdAt_idx" ON "UsageLedgerEntry"("programAssignmentId", "createdAt");

-- CreateIndex
CREATE INDEX "UsageLedgerEntry_paymentId_idx" ON "UsageLedgerEntry"("paymentId");

-- CreateIndex
CREATE INDEX "LedgerAccount_kind_idx" ON "LedgerAccount"("kind");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerAccount_organizationId_expertProfileId_kind_key" ON "LedgerAccount"("organizationId", "expertProfileId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerTransaction_idempotencyKey_key" ON "LedgerTransaction"("idempotencyKey");

-- CreateIndex
CREATE INDEX "LedgerTransaction_postedAt_idx" ON "LedgerTransaction"("postedAt");

-- CreateIndex
CREATE INDEX "LedgerTransaction_paymentId_idx" ON "LedgerTransaction"("paymentId");

-- CreateIndex
CREATE INDEX "LedgerTransaction_invoiceId_idx" ON "LedgerTransaction"("invoiceId");

-- CreateIndex
CREATE INDEX "LedgerTransaction_payoutId_idx" ON "LedgerTransaction"("payoutId");

-- CreateIndex
CREATE INDEX "LedgerEntry_accountId_createdAt_idx" ON "LedgerEntry"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "LedgerEntry_transactionId_idx" ON "LedgerEntry"("transactionId");

-- CreateIndex
CREATE INDEX "GatewaySettlementLine_status_fetchedAt_idx" ON "GatewaySettlementLine"("status", "fetchedAt");

-- CreateIndex
CREATE INDEX "GatewaySettlementLine_settlementId_idx" ON "GatewaySettlementLine"("settlementId");

-- CreateIndex
CREATE INDEX "GatewaySettlementLine_settledAt_idx" ON "GatewaySettlementLine"("settledAt");

-- CreateIndex
CREATE UNIQUE INDEX "GatewaySettlementLine_provider_entityId_type_key" ON "GatewaySettlementLine"("provider", "entityId", "type");

-- CreateIndex
CREATE INDEX "LedgerReconciliationReport_runAt_idx" ON "LedgerReconciliationReport"("runAt");

-- CreateIndex
CREATE INDEX "LedgerReconciliationReport_isBalanced_runAt_idx" ON "LedgerReconciliationReport"("isBalanced", "runAt");

-- CreateIndex
CREATE INDEX "ConsentArtifact_userId_grantedAt_idx" ON "ConsentArtifact"("userId", "grantedAt");

-- CreateIndex
CREATE INDEX "ConsentArtifact_subjectPseudonymousId_idx" ON "ConsentArtifact"("subjectPseudonymousId");

-- CreateIndex
CREATE INDEX "ConsentArtifact_auditRetainedUntil_idx" ON "ConsentArtifact"("auditRetainedUntil");

-- CreateIndex
CREATE INDEX "DataBreach_detectedAt_idx" ON "DataBreach"("detectedAt");

-- CreateIndex
CREATE INDEX "DpdpGrievance_status_createdAt_idx" ON "DpdpGrievance"("status", "createdAt");

-- CreateIndex
CREATE INDEX "DpdpGrievance_userId_idx" ON "DpdpGrievance"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertProfile_userId_key" ON "ExpertProfile"("userId");

-- CreateIndex
CREATE INDEX "ExpertProfile_domainId_idx" ON "ExpertProfile"("domainId");

-- CreateIndex
CREATE INDEX "ExpertProfile_isVerified_idx" ON "ExpertProfile"("isVerified");

-- CreateIndex
CREATE INDEX "ExpertProfile_isIndependent_idx" ON "ExpertProfile"("isIndependent");

-- CreateIndex
CREATE INDEX "ExpertProfile_verificationStatus_isIndependent_idx" ON "ExpertProfile"("verificationStatus", "isIndependent");

-- CreateIndex
CREATE INDEX "ExpertProfile_publishedRatingOneToOne_idx" ON "ExpertProfile"("publishedRatingOneToOne");

-- CreateIndex
CREATE INDEX "ExpertProfile_publishedRatingGroup_idx" ON "ExpertProfile"("publishedRatingGroup");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertiseDomain_name_key" ON "ExpertiseDomain"("name");

-- CreateIndex
CREATE INDEX "ExpertiseSubDomain_domainId_idx" ON "ExpertiseSubDomain"("domainId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertiseSubDomain_name_domainId_key" ON "ExpertiseSubDomain"("name", "domainId");

-- CreateIndex
CREATE INDEX "ExpertiseTag_domainId_idx" ON "ExpertiseTag"("domainId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertiseTag_name_domainId_key" ON "ExpertiseTag"("name", "domainId");

-- CreateIndex
CREATE INDEX "ExpertReview_expertProfileId_learnerProfileId_idx" ON "ExpertReview"("expertProfileId", "learnerProfileId");

-- CreateIndex
CREATE INDEX "ExpertReview_expertProfileId_deletedAt_ratingUnitId_idx" ON "ExpertReview"("expertProfileId", "deletedAt", "ratingUnitId");

-- CreateIndex
CREATE INDEX "ExpertReview_appointmentId_idx" ON "ExpertReview"("appointmentId");

-- CreateIndex
CREATE INDEX "ExpertReview_learnerProfileId_idx" ON "ExpertReview"("learnerProfileId");

-- CreateIndex
CREATE INDEX "ExpertReviewRevision_reviewId_supersededAt_idx" ON "ExpertReviewRevision"("reviewId", "supersededAt");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertReviewRevision_reviewId_revisionNo_key" ON "ExpertReviewRevision"("reviewId", "revisionNo");

-- CreateIndex
CREATE UNIQUE INDEX "LearnerProfile_userId_key" ON "LearnerProfile"("userId");

-- CreateIndex
CREATE INDEX "LearnerProfile_careerStage_idx" ON "LearnerProfile"("careerStage");

-- CreateIndex
CREATE UNIQUE INDEX "StaffProfile_userId_key" ON "StaffProfile"("userId");

-- CreateIndex
CREATE INDEX "StaffProfile_department_idx" ON "StaffProfile"("department");

-- CreateIndex
CREATE UNIQUE INDEX "AdminProfile_userId_key" ON "AdminProfile"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "OrgWorkspaceProfile_userId_key" ON "OrgWorkspaceProfile"("userId");

-- CreateIndex
CREATE INDEX "OrgWorkspaceProfile_defaultLandingOrganizationId_idx" ON "OrgWorkspaceProfile"("defaultLandingOrganizationId");

-- CreateIndex
CREATE INDEX "SystemEvent_organizationId_createdAt_idx" ON "SystemEvent"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "SystemEvent_category_createdAt_idx" ON "SystemEvent"("category", "createdAt");

-- CreateIndex
CREATE INDEX "SystemEvent_severity_createdAt_idx" ON "SystemEvent"("severity", "createdAt");

-- CreateIndex
CREATE INDEX "SystemEvent_correlationId_idx" ON "SystemEvent"("correlationId");

-- CreateIndex
CREATE INDEX "OpsActionLog_targetKind_targetId_idx" ON "OpsActionLog"("targetKind", "targetId");

-- CreateIndex
CREATE INDEX "OpsActionLog_actorUserId_createdAt_idx" ON "OpsActionLog"("actorUserId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OpsActionProposal_executedOpsActionLogId_key" ON "OpsActionProposal"("executedOpsActionLogId");

-- CreateIndex
CREATE INDEX "OpsActionProposal_status_createdAt_idx" ON "OpsActionProposal"("status", "createdAt");

-- CreateIndex
CREATE INDEX "WorkExperience_userId_idx" ON "WorkExperience"("userId");

-- CreateIndex
CREATE INDEX "WorkExperience_isCurrent_idx" ON "WorkExperience"("isCurrent");

-- CreateIndex
CREATE UNIQUE INDEX "Certification_fileStoragePath_key" ON "Certification"("fileStoragePath");

-- CreateIndex
CREATE INDEX "Certification_userId_idx" ON "Certification"("userId");

-- CreateIndex
CREATE INDEX "Education_userId_idx" ON "Education"("userId");

-- CreateIndex
CREATE INDEX "Achievement_expertProfileId_idx" ON "Achievement"("expertProfileId");

-- CreateIndex
CREATE INDEX "AvailabilityWindowWeekly_expertProfileId_idx" ON "AvailabilityWindowWeekly"("expertProfileId");

-- CreateIndex
CREATE INDEX "AvailabilityWindowCustom_expertProfileId_startsAt_endsAt_idx" ON "AvailabilityWindowCustom"("expertProfileId", "startsAt", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultationPlan_slug_key" ON "ConsultationPlan"("slug");

-- CreateIndex
CREATE INDEX "ConsultationPlan_organizationId_idx" ON "ConsultationPlan"("organizationId");

-- CreateIndex
CREATE INDEX "ConsultationPlan_visibility_organizationId_idx" ON "ConsultationPlan"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "ConsultationPlan_expertProfileId_idx" ON "ConsultationPlan"("expertProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "Consultation_requestIdempotencyKey_key" ON "Consultation"("requestIdempotencyKey");

-- CreateIndex
CREATE INDEX "Consultation_consultationPlanId_status_requestedAt_idx" ON "Consultation"("consultationPlanId", "status", "requestedAt");

-- CreateIndex
CREATE INDEX "Consultation_requestedById_status_idx" ON "Consultation"("requestedById", "status");

-- CreateIndex
CREATE INDEX "Consultation_requestedAt_idx" ON "Consultation"("requestedAt");

-- CreateIndex
CREATE INDEX "Consultation_cancelledAt_idx" ON "Consultation"("cancelledAt");

-- CreateIndex
CREATE INDEX "Consultation_status_requestedAt_idx" ON "Consultation"("status", "requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MentorshipPlan_slug_key" ON "MentorshipPlan"("slug");

-- CreateIndex
CREATE INDEX "MentorshipPlan_organizationId_idx" ON "MentorshipPlan"("organizationId");

-- CreateIndex
CREATE INDEX "MentorshipPlan_visibility_organizationId_idx" ON "MentorshipPlan"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "MentorshipPlan_expertProfileId_idx" ON "MentorshipPlan"("expertProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "Mentorship_renewedFromMentorshipId_key" ON "Mentorship"("renewedFromMentorshipId");

-- CreateIndex
CREATE INDEX "Mentorship_mentorshipPlanId_status_requestedAt_idx" ON "Mentorship"("mentorshipPlanId", "status", "requestedAt");

-- CreateIndex
CREATE INDEX "Mentorship_schedulingPeriodStartsAt_schedulingPeriodEndsAt_idx" ON "Mentorship"("schedulingPeriodStartsAt", "schedulingPeriodEndsAt");

-- CreateIndex
CREATE INDEX "Mentorship_requestedById_status_idx" ON "Mentorship"("requestedById", "status");

-- CreateIndex
CREATE INDEX "Mentorship_requestedAt_idx" ON "Mentorship"("requestedAt");

-- CreateIndex
CREATE INDEX "Mentorship_cancelledAt_idx" ON "Mentorship"("cancelledAt");

-- CreateIndex
CREATE INDEX "Mentorship_status_requestedAt_idx" ON "Mentorship"("status", "requestedAt");

-- CreateIndex
CREATE INDEX "Mentorship_status_planEndsAt_idx" ON "Mentorship"("status", "planEndsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Trial_appointmentId_key" ON "Trial"("appointmentId");

-- CreateIndex
CREATE UNIQUE INDEX "Trial_paymentId_key" ON "Trial"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "Trial_convertedToMentorshipId_key" ON "Trial"("convertedToMentorshipId");

-- CreateIndex
CREATE INDEX "Trial_learnerProfileId_expertProfileId_idx" ON "Trial"("learnerProfileId", "expertProfileId");

-- CreateIndex
CREATE INDEX "Trial_mentorshipPlanId_idx" ON "Trial"("mentorshipPlanId");

-- CreateIndex
CREATE INDEX "Trial_organizationId_idx" ON "Trial"("organizationId");

-- CreateIndex
CREATE INDEX "Trial_status_paymentDueAt_idx" ON "Trial"("status", "paymentDueAt");

-- CreateIndex
CREATE INDEX "Trial_expertProfileId_status_requestedAt_idx" ON "Trial"("expertProfileId", "status", "requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebinarPlan_slug_key" ON "WebinarPlan"("slug");

-- CreateIndex
CREATE INDEX "WebinarPlan_expertProfileId_idx" ON "WebinarPlan"("expertProfileId");

-- CreateIndex
CREATE INDEX "WebinarPlan_organizationId_idx" ON "WebinarPlan"("organizationId");

-- CreateIndex
CREATE INDEX "WebinarPlan_visibility_organizationId_idx" ON "WebinarPlan"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "Webinar_webinarPlanId_idx" ON "Webinar"("webinarPlanId");

-- CreateIndex
CREATE INDEX "Webinar_status_idx" ON "Webinar"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Webinar_id_webinarPlanId_key" ON "Webinar"("id", "webinarPlanId");

-- CreateIndex
CREATE UNIQUE INDEX "ClassPlan_slug_key" ON "ClassPlan"("slug");

-- CreateIndex
CREATE INDEX "ClassPlan_expertProfileId_idx" ON "ClassPlan"("expertProfileId");

-- CreateIndex
CREATE INDEX "ClassPlan_organizationId_idx" ON "ClassPlan"("organizationId");

-- CreateIndex
CREATE INDEX "ClassPlan_visibility_organizationId_idx" ON "ClassPlan"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "Class_classPlanId_idx" ON "Class"("classPlanId");

-- CreateIndex
CREATE INDEX "Class_status_idx" ON "Class"("status");

-- CreateIndex
CREATE INDEX "Class_schedulingPeriodStartsAt_schedulingPeriodEndsAt_idx" ON "Class"("schedulingPeriodStartsAt", "schedulingPeriodEndsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Class_id_classPlanId_key" ON "Class"("id", "classPlanId");

-- CreateIndex
CREATE INDEX "ClassContent_classPlanId_order_idx" ON "ClassContent"("classPlanId", "order");

-- CreateIndex
CREATE INDEX "MentorshipContent_mentorshipPlanId_order_idx" ON "MentorshipContent"("mentorshipPlanId", "order");

-- CreateIndex
CREATE UNIQUE INDEX "Topic_name_key" ON "Topic"("name");

-- CreateIndex
CREATE UNIQUE INDEX "NewsletterMailingListMember_email_key" ON "NewsletterMailingListMember"("email");

-- CreateIndex
CREATE INDEX "NewsletterMailingListMember_status_createdAt_idx" ON "NewsletterMailingListMember"("status", "createdAt");

-- CreateIndex
CREATE INDEX "NewsletterMailingListMember_source_idx" ON "NewsletterMailingListMember"("source");

-- CreateIndex
CREATE INDEX "NewsletterMailingListMember_userId_idx" ON "NewsletterMailingListMember"("userId");

-- CreateIndex
CREATE INDEX "WindowBackupInterest_expertProfileId_windowStart_status_idx" ON "WindowBackupInterest"("expertProfileId", "windowStart", "status");

-- CreateIndex
CREATE INDEX "WindowBackupInterest_userId_status_idx" ON "WindowBackupInterest"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WindowBackupInterest_expertProfileId_userId_windowStart_key" ON "WindowBackupInterest"("expertProfileId", "userId", "windowStart");

-- CreateIndex
CREATE INDEX "AppointmentWaitlist_appointmentId_status_createdAt_idx" ON "AppointmentWaitlist"("appointmentId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "AppointmentWaitlist_planKind_planId_status_idx" ON "AppointmentWaitlist"("planKind", "planId", "status");

-- CreateIndex
CREATE INDEX "AppointmentWaitlist_userId_status_idx" ON "AppointmentWaitlist"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentWaitlist_appointmentId_userId_key" ON "AppointmentWaitlist"("appointmentId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_allocationIdempotencyKey_key" ON "Appointment"("allocationIdempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_consultationId_key" ON "Appointment"("consultationId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_mentorshipId_key" ON "Appointment"("mentorshipId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_webinarId_key" ON "Appointment"("webinarId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_classId_key" ON "Appointment"("classId");

-- CreateIndex
CREATE INDEX "Appointment_organizationId_createdAt_idx" ON "Appointment"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "Appointment_organizationId_deletedAt_createdAt_idx" ON "Appointment"("organizationId", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Appointment_mentorshipId_organizationId_idx" ON "Appointment"("mentorshipId", "organizationId");

-- CreateIndex
CREATE INDEX "Appointment_classId_organizationId_idx" ON "Appointment"("classId", "organizationId");

-- CreateIndex
CREATE INDEX "Appointment_chatChannelEnsuredAt_deletedAt_createdAt_idx" ON "Appointment"("chatChannelEnsuredAt", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Appointment_deletedAt_idx" ON "Appointment"("deletedAt");

-- CreateIndex
CREATE INDEX "Appointment_cancellationPolicyId_idx" ON "Appointment"("cancellationPolicyId");

-- CreateIndex
CREATE INDEX "AppointmentParticipant_appointmentId_status_idx" ON "AppointmentParticipant"("appointmentId", "status");

-- CreateIndex
CREATE INDEX "AppointmentParticipant_userId_status_idx" ON "AppointmentParticipant"("userId", "status");

-- CreateIndex
CREATE INDEX "AppointmentParticipant_paymentId_idx" ON "AppointmentParticipant"("paymentId");

-- CreateIndex
CREATE INDEX "AppointmentParticipant_organizationId_idx" ON "AppointmentParticipant"("organizationId");

-- CreateIndex
CREATE INDEX "AppointmentParticipant_removedByUserId_idx" ON "AppointmentParticipant"("removedByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "AppointmentParticipant_appointmentId_userId_key" ON "AppointmentParticipant"("appointmentId", "userId");

-- CreateIndex
CREATE INDEX "BookingStatusHistory_entityId_createdAt_idx" ON "BookingStatusHistory"("entityId", "createdAt");

-- CreateIndex
CREATE INDEX "BookingStatusHistory_appointmentId_createdAt_idx" ON "BookingStatusHistory"("appointmentId", "createdAt");

-- CreateIndex
CREATE INDEX "BookingStatusHistory_organizationId_createdAt_idx" ON "BookingStatusHistory"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "BookingStatusHistory_actorUserId_idx" ON "BookingStatusHistory"("actorUserId");

-- CreateIndex
CREATE INDEX "CancellationPolicy_organizationId_status_idx" ON "CancellationPolicy"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "CancellationPolicyTier_policyId_hoursBefore_key" ON "CancellationPolicyTier"("policyId", "hoursBefore");

-- CreateIndex
CREATE UNIQUE INDEX "RescheduleRequest_openForAppointmentId_key" ON "RescheduleRequest"("openForAppointmentId");

-- CreateIndex
CREATE INDEX "RescheduleRequest_appointmentId_status_idx" ON "RescheduleRequest"("appointmentId", "status");

-- CreateIndex
CREATE INDEX "RescheduleRequest_status_expiresAt_idx" ON "RescheduleRequest"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "RescheduleRequest_organizationId_idx" ON "RescheduleRequest"("organizationId");

-- CreateIndex
CREATE INDEX "RescheduleProposedTime_rescheduleRequestId_round_idx" ON "RescheduleProposedTime"("rescheduleRequestId", "round");

-- CreateIndex
CREATE INDEX "AppointmentDocument_appointmentId_deletedAt_uploadedAt_idx" ON "AppointmentDocument"("appointmentId", "deletedAt", "uploadedAt" DESC);

-- CreateIndex
CREATE INDEX "AppointmentDocument_appointmentId_rootDocumentId_deletedAt_idx" ON "AppointmentDocument"("appointmentId", "rootDocumentId", "deletedAt");

-- CreateIndex
CREATE INDEX "AppointmentDocument_reviewStatus_idx" ON "AppointmentDocument"("reviewStatus");

-- CreateIndex
CREATE INDEX "AppointmentDocument_uploadedByRole_idx" ON "AppointmentDocument"("uploadedByRole");

-- CreateIndex
CREATE INDEX "AppointmentDocument_responseToDocumentId_idx" ON "AppointmentDocument"("responseToDocumentId");

-- CreateIndex
CREATE INDEX "AppointmentDocument_reviewedById_idx" ON "AppointmentDocument"("reviewedById");

-- CreateIndex
CREATE INDEX "AppointmentDocument_isStorageMissing_idx" ON "AppointmentDocument"("isStorageMissing");

-- CreateIndex
CREATE INDEX "AppointmentDocument_rootDocumentId_versionNo_idx" ON "AppointmentDocument"("rootDocumentId", "versionNo");

-- CreateIndex
CREATE INDEX "AppointmentDocument_deletedAt_idx" ON "AppointmentDocument"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlanMaterial_storagePath_key" ON "PlanMaterial"("storagePath");

-- CreateIndex
CREATE INDEX "PlanMaterial_consultationPlanId_idx" ON "PlanMaterial"("consultationPlanId");

-- CreateIndex
CREATE INDEX "PlanMaterial_mentorshipPlanId_idx" ON "PlanMaterial"("mentorshipPlanId");

-- CreateIndex
CREATE INDEX "PlanMaterial_order_idx" ON "PlanMaterial"("order");

-- CreateIndex
CREATE INDEX "PlanMaterial_organizationId_uploadedAt_idx" ON "PlanMaterial"("organizationId", "uploadedAt" DESC);

-- CreateIndex
CREATE INDEX "PlanMaterial_classPlanId_sessionOrdinal_idx" ON "PlanMaterial"("classPlanId", "sessionOrdinal");

-- CreateIndex
CREATE INDEX "PlanMaterial_webinarPlanId_sessionOrdinal_idx" ON "PlanMaterial"("webinarPlanId", "sessionOrdinal");

-- CreateIndex
CREATE INDEX "PlanMaterial_classId_idx" ON "PlanMaterial"("classId");

-- CreateIndex
CREATE INDEX "PlanMaterial_webinarId_idx" ON "PlanMaterial"("webinarId");

-- CreateIndex
CREATE INDEX "PlanFaq_consultationPlanId_order_idx" ON "PlanFaq"("consultationPlanId", "order");

-- CreateIndex
CREATE INDEX "PlanFaq_mentorshipPlanId_order_idx" ON "PlanFaq"("mentorshipPlanId", "order");

-- CreateIndex
CREATE INDEX "PlanFaq_webinarPlanId_order_idx" ON "PlanFaq"("webinarPlanId", "order");

-- CreateIndex
CREATE INDEX "PlanFaq_classPlanId_order_idx" ON "PlanFaq"("classPlanId", "order");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_appointmentId_idx" ON "AppointmentOccurrence"("appointmentId");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_expertProfileId_startsAt_endsAt_idx" ON "AppointmentOccurrence"("expertProfileId", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_isTentative_appointmentId_idx" ON "AppointmentOccurrence"("isTentative", "appointmentId");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_startsAt_endsAt_idx" ON "AppointmentOccurrence"("startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_isTentative_startsAt_endsAt_idx" ON "AppointmentOccurrence"("isTentative", "startsAt", "endsAt");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_createdAt_idx" ON "AppointmentOccurrence"("createdAt");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_completionStatus_endsAt_idx" ON "AppointmentOccurrence"("completionStatus", "endsAt");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_deletedAt_idx" ON "AppointmentOccurrence"("deletedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Meeting_streamCallId_key" ON "Meeting"("streamCallId");

-- CreateIndex
CREATE UNIQUE INDEX "Meeting_appointmentOccurrenceId_key" ON "Meeting"("appointmentOccurrenceId");

-- CreateIndex
CREATE INDEX "Meeting_isRecording_idx" ON "Meeting"("isRecording");

-- CreateIndex
CREATE INDEX "Meeting_endedAt_idx" ON "Meeting"("endedAt");

-- CreateIndex
CREATE INDEX "Meeting_maintenanceWindowId_maintenanceChannelFrozenAt_ende_idx" ON "Meeting"("maintenanceWindowId", "maintenanceChannelFrozenAt", "endedAt");

-- CreateIndex
CREATE INDEX "Meeting_maintenanceWindowId_maintenanceChannelRecoveredAt_idx" ON "Meeting"("maintenanceWindowId", "maintenanceChannelRecoveredAt");

-- CreateIndex
CREATE INDEX "Meeting_organizationId_createdAt_idx" ON "Meeting"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "RecordingConsent_userId_idx" ON "RecordingConsent"("userId");

-- CreateIndex
CREATE INDEX "RecordingConsent_meetingId_decision_idx" ON "RecordingConsent"("meetingId", "decision");

-- CreateIndex
CREATE UNIQUE INDEX "RecordingConsent_meetingId_userId_key" ON "RecordingConsent"("meetingId", "userId");

-- CreateIndex
CREATE INDEX "MeetingPresence_appointmentOccurrenceId_idx" ON "MeetingPresence"("appointmentOccurrenceId");

-- CreateIndex
CREATE INDEX "MeetingPresence_meetingId_userId_idx" ON "MeetingPresence"("meetingId", "userId");

-- CreateIndex
CREATE INDEX "MeetingPresence_joinedAt_idx" ON "MeetingPresence"("joinedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingPresence_meetingId_userSessionId_key" ON "MeetingPresence"("meetingId", "userSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProduct_slug_key" ON "DigitalProduct"("slug");

-- CreateIndex
CREATE INDEX "DigitalProduct_expertProfileId_status_idx" ON "DigitalProduct"("expertProfileId", "status");

-- CreateIndex
CREATE INDEX "DigitalProduct_organizationId_idx" ON "DigitalProduct"("organizationId");

-- CreateIndex
CREATE INDEX "DigitalProduct_status_publishedAt_idx" ON "DigitalProduct"("status", "publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductAsset_storageKey_key" ON "DigitalProductAsset"("storageKey");

-- CreateIndex
CREATE INDEX "DigitalProductAsset_productId_status_order_idx" ON "DigitalProductAsset"("productId", "status", "order");

-- CreateIndex
CREATE INDEX "DigitalProductAsset_status_supersededAt_idx" ON "DigitalProductAsset"("status", "supersededAt");

-- CreateIndex
CREATE INDEX "DigitalProductAsset_sectionId_idx" ON "DigitalProductAsset"("sectionId");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductAsset_lineageId_version_key" ON "DigitalProductAsset"("lineageId", "version");

-- CreateIndex
CREATE INDEX "DigitalProductSection_productId_order_idx" ON "DigitalProductSection"("productId", "order");

-- CreateIndex
CREATE INDEX "DigitalProductPriceChange_productId_effectiveFrom_idx" ON "DigitalProductPriceChange"("productId", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductPurchase_gatewayOrderId_key" ON "DigitalProductPurchase"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductPurchase_gatewayPaymentId_key" ON "DigitalProductPurchase"("gatewayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductPurchase_paymentId_key" ON "DigitalProductPurchase"("paymentId");

-- CreateIndex
CREATE INDEX "DigitalProductPurchase_productId_buyerId_status_idx" ON "DigitalProductPurchase"("productId", "buyerId", "status");

-- CreateIndex
CREATE INDEX "DigitalProductPurchase_buyerId_idx" ON "DigitalProductPurchase"("buyerId");

-- CreateIndex
CREATE INDEX "DigitalProductPurchase_status_createdAt_idx" ON "DigitalProductPurchase"("status", "createdAt");

-- CreateIndex
CREATE INDEX "DigitalProductPurchase_status_reconciledAt_idx" ON "DigitalProductPurchase"("status", "reconciledAt");

-- CreateIndex
CREATE INDEX "DigitalProductDownload_purchaseId_createdAt_idx" ON "DigitalProductDownload"("purchaseId", "createdAt");

-- CreateIndex
CREATE INDEX "DigitalProductDownload_assetId_idx" ON "DigitalProductDownload"("assetId");

-- CreateIndex
CREATE INDEX "DigitalProductReport_productId_resolvedAt_idx" ON "DigitalProductReport"("productId", "resolvedAt");

-- CreateIndex
CREATE INDEX "DigitalProductReport_reporterId_idx" ON "DigitalProductReport"("reporterId");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductReview_purchaseId_key" ON "DigitalProductReview"("purchaseId");

-- CreateIndex
CREATE INDEX "DigitalProductReview_productId_removedAt_createdAt_idx" ON "DigitalProductReview"("productId", "removedAt", "createdAt");

-- CreateIndex
CREATE INDEX "DigitalProductReview_buyerId_idx" ON "DigitalProductReview"("buyerId");

-- CreateIndex
CREATE INDEX "DigitalProductReview_reportedAt_reportResolvedAt_idx" ON "DigitalProductReview"("reportedAt", "reportResolvedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductReview_productId_buyerId_key" ON "DigitalProductReview"("productId", "buyerId");

-- CreateIndex
CREATE UNIQUE INDEX "DigitalProductReviewRevision_reviewId_revisionNo_key" ON "DigitalProductReviewRevision"("reviewId", "revisionNo");

-- CreateIndex
CREATE UNIQUE INDEX "Recording_streamRecordingId_key" ON "Recording"("streamRecordingId");

-- CreateIndex
CREATE INDEX "Recording_meetingId_idx" ON "Recording"("meetingId");

-- CreateIndex
CREATE INDEX "Recording_organizationId_createdAt_idx" ON "Recording"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "Recording_storageType_idx" ON "Recording"("storageType");

-- CreateIndex
CREATE INDEX "Recording_storagePath_idx" ON "Recording"("storagePath");

-- CreateIndex
CREATE INDEX "Recording_streamUrlExpiresAt_idx" ON "Recording"("streamUrlExpiresAt");

-- CreateIndex
CREATE INDEX "Recording_status_storageType_streamUrlExpiresAt_id_idx" ON "Recording"("status", "storageType", "streamUrlExpiresAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "MultipartUpload_storageKey_key" ON "MultipartUpload"("storageKey");

-- CreateIndex
CREATE UNIQUE INDEX "MultipartUpload_productAssetId_key" ON "MultipartUpload"("productAssetId");

-- CreateIndex
CREATE INDEX "MultipartUpload_status_expiresAt_idx" ON "MultipartUpload"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "MultipartUpload_occurrenceId_idx" ON "MultipartUpload"("occurrenceId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_paymentIntent_key" ON "Payment"("paymentIntent");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_gatewayPaymentId_key" ON "Payment"("gatewayPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_clientIdempotencyKey_key" ON "Payment"("clientIdempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_refundOwedKey_key" ON "Payment"("refundOwedKey");

-- CreateIndex
CREATE INDEX "Payment_expiresAt_paymentStatus_idx" ON "Payment"("expiresAt", "paymentStatus");

-- CreateIndex
CREATE INDEX "Payment_isMockPayment_idx" ON "Payment"("isMockPayment");

-- CreateIndex
CREATE INDEX "Payment_createdAt_idx" ON "Payment"("createdAt");

-- CreateIndex
CREATE INDEX "Payment_appointmentId_idx" ON "Payment"("appointmentId");

-- CreateIndex
CREATE INDEX "Payment_paymentStatus_createdAt_idx" ON "Payment"("paymentStatus", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_organizationId_idx" ON "Payment"("organizationId");

-- CreateIndex
CREATE INDEX "Payment_hostOrganizationId_idx" ON "Payment"("hostOrganizationId");

-- CreateIndex
CREATE INDEX "Payment_userId_organizationId_createdAt_idx" ON "Payment"("userId", "organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "Payment_billableToOrgInvoiceId_idx" ON "Payment"("billableToOrgInvoiceId");

-- CreateIndex
CREATE INDEX "Payment_parentPaymentId_idx" ON "Payment"("parentPaymentId");

-- CreateIndex
CREATE INDEX "Payment_discountCodeId_idx" ON "Payment"("discountCodeId");

-- CreateIndex
CREATE INDEX "Payment_billingAccountId_idx" ON "Payment"("billingAccountId");

-- CreateIndex
CREATE INDEX "Payment_attributionReferralId_idx" ON "Payment"("attributionReferralId");

-- CreateIndex
CREATE INDEX "Payment_paymentStatus_lastReconciledAt_id_idx" ON "Payment"("paymentStatus", "lastReconciledAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Payment_userId_appointmentId_key" ON "Payment"("userId", "appointmentId");

-- CreateIndex
CREATE INDEX "PaymentLeg_source_idx" ON "PaymentLeg"("source");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentLeg_paymentId_source_key" ON "PaymentLeg"("paymentId", "source");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_refundId_key" ON "Refund"("refundId");

-- CreateIndex
CREATE UNIQUE INDEX "Refund_dedupeKey_key" ON "Refund"("dedupeKey");

-- CreateIndex
CREATE INDEX "Refund_paymentId_status_idx" ON "Refund"("paymentId", "status");

-- CreateIndex
CREATE INDEX "Refund_status_cascadedAt_idx" ON "Refund"("status", "cascadedAt");

-- CreateIndex
CREATE INDEX "Refund_status_failedNotifiedAt_idx" ON "Refund"("status", "failedNotifiedAt");

-- CreateIndex
CREATE INDEX "Refund_createdAt_idx" ON "Refund"("createdAt");

-- CreateIndex
CREATE INDEX "Refund_status_lastReconciledAt_id_idx" ON "Refund"("status", "lastReconciledAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ParkedCapture_gatewayPaymentId_key" ON "ParkedCapture"("gatewayPaymentId");

-- CreateIndex
CREATE INDEX "ParkedCapture_status_createdAt_idx" ON "ParkedCapture"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ParkedCapture_paymentId_idx" ON "ParkedCapture"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "ParkedCaptureRefund_gatewayRefundId_key" ON "ParkedCaptureRefund"("gatewayRefundId");

-- CreateIndex
CREATE INDEX "ParkedCaptureRefund_parkedCaptureId_status_idx" ON "ParkedCaptureRefund"("parkedCaptureId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_disputeId_key" ON "Dispute"("disputeId");

-- CreateIndex
CREATE INDEX "Dispute_status_idx" ON "Dispute"("status");

-- CreateIndex
CREATE INDEX "Dispute_dueAt_idx" ON "Dispute"("dueAt");

-- CreateIndex
CREATE INDEX "Dispute_paymentId_status_idx" ON "Dispute"("paymentId", "status");

-- CreateIndex
CREATE INDEX "Dispute_assignedToUserId_idx" ON "Dispute"("assignedToUserId");

-- CreateIndex
CREATE INDEX "Dispute_createdAt_idx" ON "Dispute"("createdAt");

-- CreateIndex
CREATE INDEX "ExpertEarnings_expertProfileId_status_idx" ON "ExpertEarnings"("expertProfileId", "status");

-- CreateIndex
CREATE INDEX "ExpertEarnings_status_holdUntilAt_idx" ON "ExpertEarnings"("status", "holdUntilAt");

-- CreateIndex
CREATE INDEX "ExpertEarnings_payoutId_idx" ON "ExpertEarnings"("payoutId");

-- CreateIndex
CREATE INDEX "ExpertEarnings_paymentId_idx" ON "ExpertEarnings"("paymentId");

-- CreateIndex
CREATE INDEX "EarningsHold_expertEarningsId_releasedAt_idx" ON "EarningsHold"("expertEarningsId", "releasedAt");

-- CreateIndex
CREATE INDEX "EarningsHold_organizationEarningsId_releasedAt_idx" ON "EarningsHold"("organizationEarningsId", "releasedAt");

-- CreateIndex
CREATE INDEX "EarningsHold_reason_sourceRef_idx" ON "EarningsHold"("reason", "sourceRef");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertPayout_providerPayoutId_key" ON "ExpertPayout"("providerPayoutId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertPayout_idempotencyKey_key" ON "ExpertPayout"("idempotencyKey");

-- CreateIndex
CREATE INDEX "ExpertPayout_expertProfileId_status_idx" ON "ExpertPayout"("expertProfileId", "status");

-- CreateIndex
CREATE INDEX "ExpertPayout_batchId_idx" ON "ExpertPayout"("batchId");

-- CreateIndex
CREATE INDEX "ExpertPayout_status_idx" ON "ExpertPayout"("status");

-- CreateIndex
CREATE INDEX "ExpertPayout_createdAt_idx" ON "ExpertPayout"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutAccount_razorpayFundAccId_key" ON "PayoutAccount"("razorpayFundAccId");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutAccount_fundAccountValidationId_key" ON "PayoutAccount"("fundAccountValidationId");

-- CreateIndex
CREATE INDEX "PayoutAccount_expertProfileId_idx" ON "PayoutAccount"("expertProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertTaxInfo_expertProfileId_key" ON "ExpertTaxInfo"("expertProfileId");

-- CreateIndex
CREATE INDEX "TDSRecord_financialYear_quarter_idx" ON "TDSRecord"("financialYear", "quarter");

-- CreateIndex
CREATE INDEX "TDSRecord_isReportedInForm26Q_idx" ON "TDSRecord"("isReportedInForm26Q");

-- CreateIndex
CREATE INDEX "TDSRecord_payoutId_idx" ON "TDSRecord"("payoutId");

-- CreateIndex
CREATE INDEX "TDSRecord_orgPayoutId_idx" ON "TDSRecord"("orgPayoutId");

-- CreateIndex
CREATE UNIQUE INDEX "TDSRecord_expertProfileId_financialYear_quarter_payoutId_is_key" ON "TDSRecord"("expertProfileId", "financialYear", "quarter", "payoutId", "isReversal");

-- CreateIndex
CREATE UNIQUE INDEX "TDSRecord_organizationId_financialYear_quarter_orgPayoutId__key" ON "TDSRecord"("organizationId", "financialYear", "quarter", "orgPayoutId", "isReversal");

-- CreateIndex
CREATE INDEX "TdsRate_section_effectiveFrom_idx" ON "TdsRate"("section", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "TdsRate_lawCode_section_effectiveFrom_key" ON "TdsRate"("lawCode", "section", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_refundId_key" ON "CreditNote"("refundId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_gatewayRefundId_key" ON "CreditNote"("gatewayRefundId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_disputeId_key" ON "CreditNote"("disputeId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_overageEventId_key" ON "CreditNote"("overageEventId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_voidedInvoiceId_key" ON "CreditNote"("voidedInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_irn_key" ON "CreditNote"("irn");

-- CreateIndex
CREATE INDEX "CreditNote_organizationId_fiscalYear_idx" ON "CreditNote"("organizationId", "fiscalYear");

-- CreateIndex
CREATE INDEX "CreditNote_invoiceId_idx" ON "CreditNote"("invoiceId");

-- CreateIndex
CREATE INDEX "CreditNote_gstr1ExportedAt_idx" ON "CreditNote"("gstr1ExportedAt");

-- CreateIndex
CREATE UNIQUE INDEX "CreditNote_organizationId_creditNoteNumber_key" ON "CreditNote"("organizationId", "creditNoteNumber");

-- CreateIndex
CREATE INDEX "TdsAdjustment_expertProfileId_financialYear_idx" ON "TdsAdjustment"("expertProfileId", "financialYear");

-- CreateIndex
CREATE INDEX "TdsAdjustment_organizationId_financialYear_idx" ON "TdsAdjustment"("organizationId", "financialYear");

-- CreateIndex
CREATE INDEX "TdsAdjustment_payoutId_idx" ON "TdsAdjustment"("payoutId");

-- CreateIndex
CREATE INDEX "TdsAdjustment_orgPayoutId_idx" ON "TdsAdjustment"("orgPayoutId");

-- CreateIndex
CREATE INDEX "IdempotencyRecord_expiresAt_idx" ON "IdempotencyRecord"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "IdempotencyRecord_scope_key_userId_key" ON "IdempotencyRecord"("scope", "key", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookEvent_eventId_key" ON "WebhookEvent"("eventId");

-- CreateIndex
CREATE INDEX "WebhookEvent_provider_idx" ON "WebhookEvent"("provider");

-- CreateIndex
CREATE INDEX "WebhookEvent_isProcessed_idx" ON "WebhookEvent"("isProcessed");

-- CreateIndex
CREATE INDEX "WebhookEvent_eventType_idx" ON "WebhookEvent"("eventType");

-- CreateIndex
CREATE INDEX "WebhookEvent_receivedAt_idx" ON "WebhookEvent"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "DiscountCode_code_key" ON "DiscountCode"("code");

-- CreateIndex
CREATE INDEX "DiscountCode_expiresAt_idx" ON "DiscountCode"("expiresAt");

-- CreateIndex
CREATE INDEX "DiscountCode_isActive_expiresAt_idx" ON "DiscountCode"("isActive", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCode_userId_key" ON "ReferralCode"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCode_code_key" ON "ReferralCode"("code");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCode_customCode_key" ON "ReferralCode"("customCode");

-- CreateIndex
CREATE UNIQUE INDEX "Referral_referredUserId_key" ON "Referral"("referredUserId");

-- CreateIndex
CREATE INDEX "Referral_referralCodeId_idx" ON "Referral"("referralCodeId");

-- CreateIndex
CREATE INDEX "Referral_status_idx" ON "Referral"("status");

-- CreateIndex
CREATE INDEX "Referral_organizationId_idx" ON "Referral"("organizationId");

-- CreateIndex
CREATE INDEX "Referral_qualifyingPaymentId_idx" ON "Referral"("qualifyingPaymentId");

-- CreateIndex
CREATE INDEX "Referral_qualifyingOccurrenceId_idx" ON "Referral"("qualifyingOccurrenceId");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCredit_idempotencyKey_key" ON "ReferralCredit"("idempotencyKey");

-- CreateIndex
CREATE INDEX "ReferralCredit_expiresAt_idx" ON "ReferralCredit"("expiresAt");

-- CreateIndex
CREATE INDEX "ReferralCredit_userId_expiresAt_idx" ON "ReferralCredit"("userId", "expiresAt");

-- CreateIndex
CREATE INDEX "ReferralCredit_state_expiresAt_idx" ON "ReferralCredit"("state", "expiresAt");

-- CreateIndex
CREATE INDEX "ReferralCredit_sourceCreditId_idx" ON "ReferralCredit"("sourceCreditId");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCredit_userId_referralId_source_key" ON "ReferralCredit"("userId", "referralId", "source");

-- CreateIndex
CREATE INDEX "ReferralCreditUsage_paymentId_idx" ON "ReferralCreditUsage"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCreditUsage_creditId_paymentId_key" ON "ReferralCreditUsage"("creditId", "paymentId");

-- CreateIndex
CREATE INDEX "ExpertCustomerRelationship_buyerUserId_idx" ON "ExpertCustomerRelationship"("buyerUserId");

-- CreateIndex
CREATE INDEX "ExpertCustomerRelationship_firstPaymentId_idx" ON "ExpertCustomerRelationship"("firstPaymentId");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertCustomerRelationship_expertProfileId_buyerUserId_key" ON "ExpertCustomerRelationship"("expertProfileId", "buyerUserId");

-- CreateIndex
CREATE INDEX "PlatformFeeSchedule_approvedAt_effectiveFrom_idx" ON "PlatformFeeSchedule"("approvedAt", "effectiveFrom");

-- CreateIndex
CREATE INDEX "ExpertFeeWaiver_expertProfileId_expiresAt_idx" ON "ExpertFeeWaiver"("expertProfileId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ExpertFeeWaiver_referralId_expertProfileId_key" ON "ExpertFeeWaiver"("referralId", "expertProfileId");

-- CreateIndex
CREATE INDEX "Collaborator_expertProfileId_webinarPlanId_idx" ON "Collaborator"("expertProfileId", "webinarPlanId");

-- CreateIndex
CREATE INDEX "Collaborator_expertProfileId_classPlanId_idx" ON "Collaborator"("expertProfileId", "classPlanId");

-- CreateIndex
CREATE INDEX "Collaborator_webinarPlanId_idx" ON "Collaborator"("webinarPlanId");

-- CreateIndex
CREATE INDEX "Collaborator_classPlanId_idx" ON "Collaborator"("classPlanId");

-- CreateIndex
CREATE INDEX "Collaborator_status_idx" ON "Collaborator"("status");

-- CreateIndex
CREATE INDEX "Collaborator_invitedById_idx" ON "Collaborator"("invitedById");

-- CreateIndex
CREATE INDEX "Collaborator_endedByUserId_idx" ON "Collaborator"("endedByUserId");

-- CreateIndex
CREATE INDEX "ModerationReport_status_idx" ON "ModerationReport"("status");

-- CreateIndex
CREATE INDEX "ModerationReport_type_idx" ON "ModerationReport"("type");

-- CreateIndex
CREATE INDEX "ModerationReport_reportedById_idx" ON "ModerationReport"("reportedById");

-- CreateIndex
CREATE INDEX "ModerationReport_targetUserId_idx" ON "ModerationReport"("targetUserId");

-- CreateIndex
CREATE INDEX "ModerationReport_organizationId_status_idx" ON "ModerationReport"("organizationId", "status");

-- CreateIndex
CREATE INDEX "ModerationReport_assignedToId_idx" ON "ModerationReport"("assignedToId");

-- CreateIndex
CREATE INDEX "ModerationReport_createdAt_idx" ON "ModerationReport"("createdAt");

-- CreateIndex
CREATE INDEX "ModerationReport_streamMessageId_idx" ON "ModerationReport"("streamMessageId");

-- CreateIndex
CREATE INDEX "ModerationReport_reviewId_idx" ON "ModerationReport"("reviewId");

-- CreateIndex
CREATE INDEX "ModerationAction_reportId_idx" ON "ModerationAction"("reportId");

-- CreateIndex
CREATE INDEX "ModerationAction_reviewId_idx" ON "ModerationAction"("reviewId");

-- CreateIndex
CREATE INDEX "ModerationAction_feedbackId_idx" ON "ModerationAction"("feedbackId");

-- CreateIndex
CREATE INDEX "ModerationAction_takenById_idx" ON "ModerationAction"("takenById");

-- CreateIndex
CREATE INDEX "ModerationAction_actionType_idx" ON "ModerationAction"("actionType");

-- CreateIndex
CREATE INDEX "ExpertProfileVerification_expertProfileId_idx" ON "ExpertProfileVerification"("expertProfileId");

-- CreateIndex
CREATE INDEX "ExpertProfileVerification_status_idx" ON "ExpertProfileVerification"("status");

-- CreateIndex
CREATE INDEX "ExpertProfileVerification_reviewedById_idx" ON "ExpertProfileVerification"("reviewedById");

-- CreateIndex
CREATE INDEX "ExpertProfileVerification_submittedAt_idx" ON "ExpertProfileVerification"("submittedAt");

-- CreateIndex
CREATE INDEX "ProfileVerificationDocument_verificationId_idx" ON "ProfileVerificationDocument"("verificationId");

-- CreateIndex
CREATE INDEX "ProfileVerificationDocument_uploadedByUserId_idx" ON "ProfileVerificationDocument"("uploadedByUserId");

-- CreateIndex
CREATE INDEX "SystemJobExecution_jobId_idx" ON "SystemJobExecution"("jobId");

-- CreateIndex
CREATE INDEX "SystemJobExecution_startedAt_idx" ON "SystemJobExecution"("startedAt");

-- CreateIndex
CREATE INDEX "SystemJobExecution_status_startedAt_idx" ON "SystemJobExecution"("status", "startedAt");

-- CreateIndex
CREATE INDEX "SystemJobExecution_trigger_startedAt_idx" ON "SystemJobExecution"("trigger", "startedAt");

-- CreateIndex
CREATE INDEX "SystemJobExecution_jobName_startedAt_idx" ON "SystemJobExecution"("jobName", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "AdminRunRequest_status_updatedAt_idx" ON "AdminRunRequest"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "AdminRunRequest_createdAt_idx" ON "AdminRunRequest"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdminRunRequest_job_idempotencyKey_key" ON "AdminRunRequest"("job", "idempotencyKey");

-- CreateIndex
CREATE INDEX "Announcement_isActive_idx" ON "Announcement"("isActive");

-- CreateIndex
CREATE INDEX "Announcement_startDate_endDate_idx" ON "Announcement"("startDate", "endDate");

-- CreateIndex
CREATE INDEX "MaintenanceWindow_organizationId_phase_idx" ON "MaintenanceWindow"("organizationId", "phase");

-- CreateIndex
CREATE INDEX "MaintenanceRemediation_windowId_createdAt_idx" ON "MaintenanceRemediation"("windowId", "createdAt");

-- CreateIndex
CREATE INDEX "MaintenanceRemediationItem_completedAt_attempts_id_idx" ON "MaintenanceRemediationItem"("completedAt", "attempts", "id");

-- CreateIndex
CREATE UNIQUE INDEX "MaintenanceRemediationItem_remediationId_appointmentId_key" ON "MaintenanceRemediationItem"("remediationId", "appointmentId");

-- CreateIndex
CREATE INDEX "PlatformIncident_settledAt_idx" ON "PlatformIncident"("settledAt");

-- CreateIndex
CREATE INDEX "PlatformIncident_endsAt_idx" ON "PlatformIncident"("endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformIncident_startsAt_endsAt_key" ON "PlatformIncident"("startsAt", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "IncidentRemedy_rebookedOccurrenceId_key" ON "IncidentRemedy"("rebookedOccurrenceId");

-- CreateIndex
CREATE INDEX "IncidentRemedy_doneAt_dueAt_idx" ON "IncidentRemedy"("doneAt", "dueAt");

-- CreateIndex
CREATE INDEX "IncidentRemedy_incidentId_notifiedAt_idx" ON "IncidentRemedy"("incidentId", "notifiedAt");

-- CreateIndex
CREATE INDEX "IncidentRemedy_userId_idx" ON "IncidentRemedy"("userId");

-- CreateIndex
CREATE INDEX "IncidentRemedy_paymentId_idx" ON "IncidentRemedy"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "IncidentRemedy_incidentId_occurrenceId_userId_key" ON "IncidentRemedy"("incidentId", "occurrenceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "IncidentRemedy_occurrenceId_userId_key" ON "IncidentRemedy"("occurrenceId", "userId");

-- CreateIndex
CREATE INDEX "SsoProvider_userId_idx" ON "SsoProvider"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "SsoProvider_providerId_key" ON "SsoProvider"("providerId");

-- CreateIndex
CREATE UNIQUE INDEX "SsoProvider_organizationId_domain_key" ON "SsoProvider"("organizationId", "domain");

-- CreateIndex
CREATE INDEX "WebhookEndpoint_organizationId_status_idx" ON "WebhookEndpoint"("organizationId", "status");

-- CreateIndex
CREATE INDEX "WebhookOutbox_status_nextRetryAt_idx" ON "WebhookOutbox"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "WebhookOutbox_webhookEndpointId_createdAt_idx" ON "WebhookOutbox"("webhookEndpointId", "createdAt");

-- CreateIndex
CREATE INDEX "WebhookOutbox_status_updatedAt_idx" ON "WebhookOutbox"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "EmailOutbox_status_nextRetryAt_idx" ON "EmailOutbox"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "EmailOutbox_status_updatedAt_idx" ON "EmailOutbox"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "EmailOutbox_entityRef_idx" ON "EmailOutbox"("entityRef");

-- CreateIndex
CREATE UNIQUE INDEX "EmailBatchOutbox_idempotencyKey_key" ON "EmailBatchOutbox"("idempotencyKey");

-- CreateIndex
CREATE INDEX "EmailBatchOutbox_status_nextRetryAt_idx" ON "EmailBatchOutbox"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "EmailBatchOutbox_status_updatedAt_idx" ON "EmailBatchOutbox"("status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationOutbox_transactionId_key" ON "NotificationOutbox"("transactionId");

-- CreateIndex
CREATE INDEX "NotificationOutbox_status_nextRetryAt_idx" ON "NotificationOutbox"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "NotificationOutbox_status_updatedAt_idx" ON "NotificationOutbox"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "NotificationOutbox_entityRef_idx" ON "NotificationOutbox"("entityRef");

-- CreateIndex
CREATE INDEX "NotificationOutbox_workflowId_createdAt_idx" ON "NotificationOutbox"("workflowId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailEvent_svixId_key" ON "EmailEvent"("svixId");

-- CreateIndex
CREATE INDEX "EmailEvent_resendId_idx" ON "EmailEvent"("resendId");

-- CreateIndex
CREATE INDEX "EmailEvent_recipient_receivedAt_idx" ON "EmailEvent"("recipient", "receivedAt");

-- CreateIndex
CREATE INDEX "EmailEvent_receivedAt_idx" ON "EmailEvent"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "Passkey_credentialID_key" ON "Passkey"("credentialID");

-- CreateIndex
CREATE INDEX "Passkey_userId_idx" ON "Passkey"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "TwoFactor_userId_key" ON "TwoFactor"("userId");

-- CreateIndex
CREATE INDEX "ErasureRequest_status_requestedAt_idx" ON "ErasureRequest"("status", "requestedAt");

-- CreateIndex
CREATE INDEX "ErasureRequest_processedByAdminId_idx" ON "ErasureRequest"("processedByAdminId");

-- CreateIndex
CREATE INDEX "ErasureRequest_userId_idx" ON "ErasureRequest"("userId");

-- CreateIndex
CREATE INDEX "StreamRevocationOutbox_status_nextRetryAt_idx" ON "StreamRevocationOutbox"("status", "nextRetryAt");

-- CreateIndex
CREATE UNIQUE INDEX "StreamRevocationOutbox_erasureRequestId_planType_planId_key" ON "StreamRevocationOutbox"("erasureRequestId", "planType", "planId");

-- CreateIndex
CREATE INDEX "VendorErasureOutbox_status_nextRetryAt_idx" ON "VendorErasureOutbox"("status", "nextRetryAt");

-- CreateIndex
CREATE UNIQUE INDEX "VendorErasureOutbox_erasureRequestId_vendor_vendorRef_key" ON "VendorErasureOutbox"("erasureRequestId", "vendor", "vendorRef");

-- CreateIndex
CREATE INDEX "OrgDataExportJob_organizationId_createdAt_idx" ON "OrgDataExportJob"("organizationId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "OrgDataExportArtifact_lastDeleteAttemptedAt_expiresAt_creat_idx" ON "OrgDataExportArtifact"("lastDeleteAttemptedAt", "expiresAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "OrgDataExportArtifact_bucket_storagePath_key" ON "OrgDataExportArtifact"("bucket", "storagePath");

-- CreateIndex
CREATE INDEX "OverageEvent_programAssignmentId_createdAt_idx" ON "OverageEvent"("programAssignmentId", "createdAt");

-- CreateIndex
CREATE INDEX "OverageEvent_settledAt_idx" ON "OverageEvent"("settledAt");

-- CreateIndex
CREATE INDEX "OverageEvent_programAssignmentId_chargeStatus_createdAt_idx" ON "OverageEvent"("programAssignmentId", "chargeStatus", "createdAt");

-- CreateIndex
CREATE INDEX "OverageEvent_invoiceLineItemId_idx" ON "OverageEvent"("invoiceLineItemId");

-- CreateIndex
CREATE INDEX "OverageEvent_paymentId_idx" ON "OverageEvent"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "OverageEvent_bookingUtilizationId_batchKey_key" ON "OverageEvent"("bookingUtilizationId", "batchKey");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_submissionKey_key" ON "Lead"("submissionKey");

-- CreateIndex
CREATE INDEX "Lead_status_createdAt_idx" ON "Lead"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Lead_contactEmail_idx" ON "Lead"("contactEmail");

-- CreateIndex
CREATE INDEX "_ExpertProfileToExpertiseSubDomain_B_index" ON "_ExpertProfileToExpertiseSubDomain"("B");

-- CreateIndex
CREATE INDEX "_ExpertProfileToExpertiseTag_B_index" ON "_ExpertProfileToExpertiseTag"("B");

-- CreateIndex
CREATE INDEX "_TopicToConsultationPlan_B_index" ON "_TopicToConsultationPlan"("B");

-- CreateIndex
CREATE INDEX "_TopicToMentorshipPlan_B_index" ON "_TopicToMentorshipPlan"("B");

-- CreateIndex
CREATE INDEX "_TopicToClassPlan_B_index" ON "_TopicToClassPlan"("B");

-- CreateIndex
CREATE INDEX "_TopicToWebinarPlan_B_index" ON "_TopicToWebinarPlan"("B");

-- AddForeignKey
ALTER TABLE "OnboardingDraft" ADD CONSTRAINT "OnboardingDraft_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformFeedback" ADD CONSTRAINT "PlatformFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFlowOutcome" ADD CONSTRAINT "SupportFlowOutcome_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFlowOutcome" ADD CONSTRAINT "SupportFlowOutcome_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_problemCaseId_fkey" FOREIGN KEY ("problemCaseId") REFERENCES "SupportCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_requesterUserId_fkey" FOREIGN KEY ("requesterUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_submitterUserId_fkey" FOREIGN KEY ("submitterUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_appealOfDecisionId_fkey" FOREIGN KEY ("appealOfDecisionId") REFERENCES "SupportCaseDecision"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_appealOfModerationActionId_fkey" FOREIGN KEY ("appealOfModerationActionId") REFERENCES "ModerationAction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_moderationReportId_fkey" FOREIGN KEY ("moderationReportId") REFERENCES "ModerationReport"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseSubject" ADD CONSTRAINT "SupportCaseSubject_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseMessage" ADD CONSTRAINT "SupportCaseMessage_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseMessage" ADD CONSTRAINT "SupportCaseMessage_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvent" ADD CONSTRAINT "SupportCaseEvent_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvent" ADD CONSTRAINT "SupportCaseEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvidenceRequest" ADD CONSTRAINT "SupportCaseEvidenceRequest_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvidenceRequest" ADD CONSTRAINT "SupportCaseEvidenceRequest_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvidenceRequest" ADD CONSTRAINT "SupportCaseEvidenceRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseDecision" ADD CONSTRAINT "SupportCaseDecision_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseDecision" ADD CONSTRAINT "SupportCaseDecision_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseDecision" ADD CONSTRAINT "SupportCaseDecision_supersedesDecisionId_fkey" FOREIGN KEY ("supersedesDecisionId") REFERENCES "SupportCaseDecision"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "SupportCaseMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_evidenceRequestId_fkey" FOREIGN KEY ("evidenceRequestId") REFERENCES "SupportCaseEvidenceRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseChatAccess" ADD CONSTRAINT "SupportCaseChatAccess_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseChatAccess" ADD CONSTRAINT "SupportCaseChatAccess_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CookiePreference" ADD CONSTRAINT "CookiePreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationPreference" ADD CONSTRAINT "NotificationPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Account" ADD CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_learnerProfileId_fkey" FOREIGN KEY ("learnerProfileId") REFERENCES "LearnerProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_rateCardOverrideId_fkey" FOREIGN KEY ("rateCardOverrideId") REFERENCES "RateCard"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationTaxInfo" ADD CONSTRAINT "OrganizationTaxInfo_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationMsmeInfo" ADD CONSTRAINT "OrganizationMsmeInfo_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgKybVerification" ADD CONSTRAINT "OrgKybVerification_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_rateCardId_fkey" FOREIGN KEY ("rateCardId") REFERENCES "RateCard"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_supersededByContractId_fkey" FOREIGN KEY ("supersededByContractId") REFERENCES "Contract"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "BillingSubscription_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BillingSubscription" ADD CONSTRAINT "BillingSubscription_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletTopUp" ADD CONSTRAINT "WalletTopUp_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Program" ADD CONSTRAINT "Program_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LicensedSeatConfig" ADD CONSTRAINT "LicensedSeatConfig_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditPoolConfig" ADD CONSTRAINT "CreditPoolConfig_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramAssignment" ADD CONSTRAINT "ProgramAssignment_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramAssignment" ADD CONSTRAINT "ProgramAssignment_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramAssignment" ADD CONSTRAINT "ProgramAssignment_rolledToAssignmentId_fkey" FOREIGN KEY ("rolledToAssignmentId") REFERENCES "ProgramAssignment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingUtilization" ADD CONSTRAINT "BookingUtilization_programAssignmentId_fkey" FOREIGN KEY ("programAssignmentId") REFERENCES "ProgramAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingUtilization" ADD CONSTRAINT "BookingUtilization_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramExpertAllowlist" ADD CONSTRAINT "ProgramExpertAllowlist_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramExpertAllowlist" ADD CONSTRAINT "ProgramExpertAllowlist_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_ownerOrgId_fkey" FOREIGN KEY ("ownerOrgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_ownerContractId_fkey" FOREIGN KEY ("ownerContractId") REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationPayoutAccount" ADD CONSTRAINT "OrganizationPayoutAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_orgPayoutId_fkey" FOREIGN KEY ("orgPayoutId") REFERENCES "OrganizationPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_releasedFromPayoutId_fkey" FOREIGN KEY ("releasedFromPayoutId") REFERENCES "OrganizationPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "OrganizationPayout_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "OrganizationPayout_orgPayoutAccountId_fkey" FOREIGN KEY ("orgPayoutAccountId") REFERENCES "OrganizationPayoutAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "OrganizationInvoiceReceipt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "OrganizationInvoiceReceipt_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceLineItem" ADD CONSTRAINT "InvoiceLineItem_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceLineItem" ADD CONSTRAINT "InvoiceLineItem_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgInvoiceCounter" ADD CONSTRAINT "OrgInvoiceCounter_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgCreditNoteCounter" ADD CONSTRAINT "OrgCreditNoteCounter_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "ConsumerInvoice_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "ConsumerInvoice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "ConsumerCreditNote_consumerInvoiceId_fkey" FOREIGN KEY ("consumerInvoiceId") REFERENCES "ConsumerInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "ConsumerCreditNote_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "ConsumerCreditNote_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationSSOSettings" ADD CONSTRAINT "OrganizationSSOSettings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgDomainClaim" ADD CONSTRAINT "OrgDomainClaim_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgAuditLog" ADD CONSTRAINT "OrgAuditLog_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "LedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsentArtifact" ADD CONSTRAINT "ConsentArtifact_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DpdpGrievance" ADD CONSTRAINT "DpdpGrievance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertProfile" ADD CONSTRAINT "ExpertProfile_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "ExpertiseDomain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertProfile" ADD CONSTRAINT "ExpertProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertiseSubDomain" ADD CONSTRAINT "ExpertiseSubDomain_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "ExpertiseDomain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertiseTag" ADD CONSTRAINT "ExpertiseTag_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "ExpertiseDomain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertReview" ADD CONSTRAINT "ExpertReview_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertReview" ADD CONSTRAINT "ExpertReview_learnerProfileId_fkey" FOREIGN KEY ("learnerProfileId") REFERENCES "LearnerProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertReview" ADD CONSTRAINT "ExpertReview_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertReviewRevision" ADD CONSTRAINT "ExpertReviewRevision_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "ExpertReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LearnerProfile" ADD CONSTRAINT "LearnerProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffProfile" ADD CONSTRAINT "StaffProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdminProfile" ADD CONSTRAINT "AdminProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgWorkspaceProfile" ADD CONSTRAINT "OrgWorkspaceProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgWorkspaceProfile" ADD CONSTRAINT "OrgWorkspaceProfile_defaultLandingOrganizationId_fkey" FOREIGN KEY ("defaultLandingOrganizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SystemEvent" ADD CONSTRAINT "SystemEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsActionLog" ADD CONSTRAINT "OpsActionLog_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsActionProposal" ADD CONSTRAINT "OpsActionProposal_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsActionProposal" ADD CONSTRAINT "OpsActionProposal_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsActionProposal" ADD CONSTRAINT "OpsActionProposal_executedOpsActionLogId_fkey" FOREIGN KEY ("executedOpsActionLogId") REFERENCES "OpsActionLog"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkExperience" ADD CONSTRAINT "WorkExperience_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Certification" ADD CONSTRAINT "Certification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Education" ADD CONSTRAINT "Education_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Achievement" ADD CONSTRAINT "Achievement_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AvailabilityWindowWeekly" ADD CONSTRAINT "AvailabilityWindowWeekly_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AvailabilityWindowCustom" ADD CONSTRAINT "AvailabilityWindowCustom_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultationPlan" ADD CONSTRAINT "ConsultationPlan_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultationPlan" ADD CONSTRAINT "ConsultationPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Consultation" ADD CONSTRAINT "Consultation_consultationPlanId_fkey" FOREIGN KEY ("consultationPlanId") REFERENCES "ConsultationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Consultation" ADD CONSTRAINT "Consultation_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "LearnerProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Consultation" ADD CONSTRAINT "Consultation_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MentorshipPlan" ADD CONSTRAINT "MentorshipPlan_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MentorshipPlan" ADD CONSTRAINT "MentorshipPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mentorship" ADD CONSTRAINT "Mentorship_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "LearnerProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mentorship" ADD CONSTRAINT "Mentorship_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mentorship" ADD CONSTRAINT "Mentorship_mentorshipPlanId_fkey" FOREIGN KEY ("mentorshipPlanId") REFERENCES "MentorshipPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mentorship" ADD CONSTRAINT "Mentorship_renewedFromMentorshipId_fkey" FOREIGN KEY ("renewedFromMentorshipId") REFERENCES "Mentorship"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_learnerProfileId_fkey" FOREIGN KEY ("learnerProfileId") REFERENCES "LearnerProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_mentorshipPlanId_fkey" FOREIGN KEY ("mentorshipPlanId") REFERENCES "MentorshipPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_convertedToMentorshipId_fkey" FOREIGN KEY ("convertedToMentorshipId") REFERENCES "Mentorship"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "WebinarPlan_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "WebinarPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Webinar" ADD CONSTRAINT "Webinar_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Webinar" ADD CONSTRAINT "Webinar_sharedRecordingsFromId_fkey" FOREIGN KEY ("sharedRecordingsFromId") REFERENCES "Webinar"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPlan" ADD CONSTRAINT "ClassPlan_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPlan" ADD CONSTRAINT "ClassPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Class" ADD CONSTRAINT "Class_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Class" ADD CONSTRAINT "Class_sharedRecordingsFromId_fkey" FOREIGN KEY ("sharedRecordingsFromId") REFERENCES "Class"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassContent" ADD CONSTRAINT "ClassContent_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MentorshipContent" ADD CONSTRAINT "MentorshipContent_mentorshipPlanId_fkey" FOREIGN KEY ("mentorshipPlanId") REFERENCES "MentorshipPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NewsletterMailingListMember" ADD CONSTRAINT "NewsletterMailingListMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WindowBackupInterest" ADD CONSTRAINT "WindowBackupInterest_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WindowBackupInterest" ADD CONSTRAINT "WindowBackupInterest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "AppointmentWaitlist_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "AppointmentWaitlist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_cancellationPolicyId_fkey" FOREIGN KEY ("cancellationPolicyId") REFERENCES "CancellationPolicy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "Consultation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_mentorshipId_fkey" FOREIGN KEY ("mentorshipId") REFERENCES "Mentorship"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_webinarId_fkey" FOREIGN KEY ("webinarId") REFERENCES "Webinar"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_classId_fkey" FOREIGN KEY ("classId") REFERENCES "Class"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_removedByUserId_fkey" FOREIGN KEY ("removedByUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationPolicy" ADD CONSTRAINT "CancellationPolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationPolicy" ADD CONSTRAINT "CancellationPolicy_publishedByUserId_fkey" FOREIGN KEY ("publishedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationPolicyTier" ADD CONSTRAINT "CancellationPolicyTier_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "CancellationPolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_initiatedById_fkey" FOREIGN KEY ("initiatedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleProposedTime" ADD CONSTRAINT "RescheduleProposedTime_rescheduleRequestId_fkey" FOREIGN KEY ("rescheduleRequestId") REFERENCES "RescheduleRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleProposedTime" ADD CONSTRAINT "RescheduleProposedTime_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_responseToDocumentId_fkey" FOREIGN KEY ("responseToDocumentId") REFERENCES "AppointmentDocument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_rootDocumentId_fkey" FOREIGN KEY ("rootDocumentId") REFERENCES "AppointmentDocument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_deletedById_fkey" FOREIGN KEY ("deletedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_consultationPlanId_fkey" FOREIGN KEY ("consultationPlanId") REFERENCES "ConsultationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_mentorshipPlanId_fkey" FOREIGN KEY ("mentorshipPlanId") REFERENCES "MentorshipPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_classId_classPlanId_fkey" FOREIGN KEY ("classId", "classPlanId") REFERENCES "Class"("id", "classPlanId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_webinarId_webinarPlanId_fkey" FOREIGN KEY ("webinarId", "webinarPlanId") REFERENCES "Webinar"("id", "webinarPlanId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_consultationPlanId_fkey" FOREIGN KEY ("consultationPlanId") REFERENCES "ConsultationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_mentorshipPlanId_fkey" FOREIGN KEY ("mentorshipPlanId") REFERENCES "MentorshipPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentOccurrence" ADD CONSTRAINT "AppointmentOccurrence_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_maintenanceWindowId_fkey" FOREIGN KEY ("maintenanceWindowId") REFERENCES "MaintenanceWindow"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecordingConsent" ADD CONSTRAINT "RecordingConsent_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingPresence" ADD CONSTRAINT "MeetingPresence_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingPresence" ADD CONSTRAINT "MeetingPresence_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProduct" ADD CONSTRAINT "DigitalProduct_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProduct" ADD CONSTRAINT "DigitalProduct_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductAsset" ADD CONSTRAINT "DigitalProductAsset_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductAsset" ADD CONSTRAINT "DigitalProductAsset_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "DigitalProductSection"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductSection" ADD CONSTRAINT "DigitalProductSection_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductPriceChange" ADD CONSTRAINT "DigitalProductPriceChange_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductPurchase" ADD CONSTRAINT "DigitalProductPurchase_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductPurchase" ADD CONSTRAINT "DigitalProductPurchase_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductPurchase" ADD CONSTRAINT "DigitalProductPurchase_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductDownload" ADD CONSTRAINT "DigitalProductDownload_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DigitalProductPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductDownload" ADD CONSTRAINT "DigitalProductDownload_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "DigitalProductAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReport" ADD CONSTRAINT "DigitalProductReport_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReport" ADD CONSTRAINT "DigitalProductReport_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "DigitalProductReview_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "DigitalProductReview_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "DigitalProductReview_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DigitalProductPurchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReviewRevision" ADD CONSTRAINT "DigitalProductReviewRevision_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "DigitalProductReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "MultipartUpload_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "MultipartUpload_occurrenceId_fkey" FOREIGN KEY ("occurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "MultipartUpload_productAssetId_fkey" FOREIGN KEY ("productAssetId") REFERENCES "DigitalProductAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_attributionReferralId_fkey" FOREIGN KEY ("attributionReferralId") REFERENCES "Referral"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_discountCodeId_fkey" FOREIGN KEY ("discountCodeId") REFERENCES "DiscountCode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_hostOrganizationId_fkey" FOREIGN KEY ("hostOrganizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_billableToOrgInvoiceId_fkey" FOREIGN KEY ("billableToOrgInvoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_parentPaymentId_fkey" FOREIGN KEY ("parentPaymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentLeg" ADD CONSTRAINT "PaymentLeg_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParkedCapture" ADD CONSTRAINT "ParkedCapture_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParkedCaptureRefund" ADD CONSTRAINT "ParkedCaptureRefund_parkedCaptureId_fkey" FOREIGN KEY ("parkedCaptureId") REFERENCES "ParkedCapture"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_assignedToUserId_fkey" FOREIGN KEY ("assignedToUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertEarnings" ADD CONSTRAINT "ExpertEarnings_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertEarnings" ADD CONSTRAINT "ExpertEarnings_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertEarnings" ADD CONSTRAINT "ExpertEarnings_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "ExpertPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarningsHold" ADD CONSTRAINT "EarningsHold_expertEarningsId_fkey" FOREIGN KEY ("expertEarningsId") REFERENCES "ExpertEarnings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarningsHold" ADD CONSTRAINT "EarningsHold_organizationEarningsId_fkey" FOREIGN KEY ("organizationEarningsId") REFERENCES "OrganizationEarnings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "ExpertPayout_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertPayout" ADD CONSTRAINT "ExpertPayout_payoutAccountId_fkey" FOREIGN KEY ("payoutAccountId") REFERENCES "PayoutAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "PayoutAccount_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertTaxInfo" ADD CONSTRAINT "ExpertTaxInfo_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "ExpertPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_orgPayoutId_fkey" FOREIGN KEY ("orgPayoutId") REFERENCES "OrganizationPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_overageEventId_fkey" FOREIGN KEY ("overageEventId") REFERENCES "OverageEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_voidedInvoiceId_fkey" FOREIGN KEY ("voidedInvoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TdsAdjustment" ADD CONSTRAINT "TdsAdjustment_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TdsAdjustment" ADD CONSTRAINT "TdsAdjustment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCode" ADD CONSTRAINT "ReferralCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_qualifyingPaymentId_fkey" FOREIGN KEY ("qualifyingPaymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_qualifyingOccurrenceId_fkey" FOREIGN KEY ("qualifyingOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referralCodeId_fkey" FOREIGN KEY ("referralCodeId") REFERENCES "ReferralCode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referredUserId_fkey" FOREIGN KEY ("referredUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCredit" ADD CONSTRAINT "ReferralCredit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCreditUsage" ADD CONSTRAINT "ReferralCreditUsage_creditId_fkey" FOREIGN KEY ("creditId") REFERENCES "ReferralCredit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCreditUsage" ADD CONSTRAINT "ReferralCreditUsage_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertCustomerRelationship" ADD CONSTRAINT "ExpertCustomerRelationship_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertCustomerRelationship" ADD CONSTRAINT "ExpertCustomerRelationship_buyerUserId_fkey" FOREIGN KEY ("buyerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertCustomerRelationship" ADD CONSTRAINT "ExpertCustomerRelationship_firstPaymentId_fkey" FOREIGN KEY ("firstPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertFeeWaiver" ADD CONSTRAINT "ExpertFeeWaiver_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertFeeWaiver" ADD CONSTRAINT "ExpertFeeWaiver_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "Referral"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "ExpertProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_endedByUserId_fkey" FOREIGN KEY ("endedByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_reportedById_fkey" FOREIGN KEY ("reportedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "ExpertReview"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "ModerationReport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "ExpertReview"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "AppointmentFeedback"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_takenById_fkey" FOREIGN KEY ("takenById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertProfileVerification" ADD CONSTRAINT "ExpertProfileVerification_expertProfileId_fkey" FOREIGN KEY ("expertProfileId") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfileVerificationDocument" ADD CONSTRAINT "ProfileVerificationDocument_verificationId_fkey" FOREIGN KEY ("verificationId") REFERENCES "ExpertProfileVerification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfileVerificationDocument" ADD CONSTRAINT "ProfileVerificationDocument_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceWindow" ADD CONSTRAINT "MaintenanceWindow_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceRemediation" ADD CONSTRAINT "MaintenanceRemediation_windowId_fkey" FOREIGN KEY ("windowId") REFERENCES "MaintenanceWindow"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceRemediationItem" ADD CONSTRAINT "MaintenanceRemediationItem_remediationId_fkey" FOREIGN KEY ("remediationId") REFERENCES "MaintenanceRemediation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformIncident" ADD CONSTRAINT "PlatformIncident_declaredByUserId_fkey" FOREIGN KEY ("declaredByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "PlatformIncident"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_occurrenceId_fkey" FOREIGN KEY ("occurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_rebookedOccurrenceId_fkey" FOREIGN KEY ("rebookedOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SsoProvider" ADD CONSTRAINT "SsoProvider_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SsoProvider" ADD CONSTRAINT "SsoProvider_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebhookEndpoint" ADD CONSTRAINT "WebhookEndpoint_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebhookOutbox" ADD CONSTRAINT "WebhookOutbox_webhookEndpointId_fkey" FOREIGN KEY ("webhookEndpointId") REFERENCES "WebhookEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Passkey" ADD CONSTRAINT "Passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TwoFactor" ADD CONSTRAINT "TwoFactor_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErasureRequest" ADD CONSTRAINT "ErasureRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErasureRequest" ADD CONSTRAINT "ErasureRequest_processedByAdminId_fkey" FOREIGN KEY ("processedByAdminId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamRevocationOutbox" ADD CONSTRAINT "StreamRevocationOutbox_erasureRequestId_fkey" FOREIGN KEY ("erasureRequestId") REFERENCES "ErasureRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorErasureOutbox" ADD CONSTRAINT "VendorErasureOutbox_erasureRequestId_fkey" FOREIGN KEY ("erasureRequestId") REFERENCES "ErasureRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgDataExportJob" ADD CONSTRAINT "OrgDataExportJob_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgBrandingProfile" ADD CONSTRAINT "OrgBrandingProfile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_programAssignmentId_fkey" FOREIGN KEY ("programAssignmentId") REFERENCES "ProgramAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_bookingUtilizationId_fkey" FOREIGN KEY ("bookingUtilizationId") REFERENCES "BookingUtilization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_invoiceLineItemId_fkey" FOREIGN KEY ("invoiceLineItemId") REFERENCES "InvoiceLineItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToExpertiseSubDomain" ADD CONSTRAINT "_ExpertProfileToExpertiseSubDomain_A_fkey" FOREIGN KEY ("A") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToExpertiseSubDomain" ADD CONSTRAINT "_ExpertProfileToExpertiseSubDomain_B_fkey" FOREIGN KEY ("B") REFERENCES "ExpertiseSubDomain"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToExpertiseTag" ADD CONSTRAINT "_ExpertProfileToExpertiseTag_A_fkey" FOREIGN KEY ("A") REFERENCES "ExpertProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToExpertiseTag" ADD CONSTRAINT "_ExpertProfileToExpertiseTag_B_fkey" FOREIGN KEY ("B") REFERENCES "ExpertiseTag"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToConsultationPlan" ADD CONSTRAINT "_TopicToConsultationPlan_A_fkey" FOREIGN KEY ("A") REFERENCES "ConsultationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToConsultationPlan" ADD CONSTRAINT "_TopicToConsultationPlan_B_fkey" FOREIGN KEY ("B") REFERENCES "Topic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToMentorshipPlan" ADD CONSTRAINT "_TopicToMentorshipPlan_A_fkey" FOREIGN KEY ("A") REFERENCES "MentorshipPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToMentorshipPlan" ADD CONSTRAINT "_TopicToMentorshipPlan_B_fkey" FOREIGN KEY ("B") REFERENCES "Topic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToClassPlan" ADD CONSTRAINT "_TopicToClassPlan_A_fkey" FOREIGN KEY ("A") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToClassPlan" ADD CONSTRAINT "_TopicToClassPlan_B_fkey" FOREIGN KEY ("B") REFERENCES "Topic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToWebinarPlan" ADD CONSTRAINT "_TopicToWebinarPlan_A_fkey" FOREIGN KEY ("A") REFERENCES "Topic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToWebinarPlan" ADD CONSTRAINT "_TopicToWebinarPlan_B_fkey" FOREIGN KEY ("B") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
COMMIT;
