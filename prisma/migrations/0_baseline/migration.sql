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
CREATE TYPE "AppointmentFeedbackRole" AS ENUM ('CONSULTEE', 'PROVIDER');

-- CreateEnum
CREATE TYPE "RatingCause" AS ENUM ('CONSULTANT', 'PLATFORM_TECHNICAL', 'PAYMENT', 'SCHEDULING', 'CONTENT', 'OTHER');

-- CreateEnum
CREATE TYPE "SupportChannel" AS ENUM ('SELF_SERVE', 'AI', 'HUMAN');

-- CreateEnum
CREATE TYPE "SupportMessageSender" AS ENUM ('USER', 'BOT', 'AGENT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "PlatformFeedbackStatus" AS ENUM ('PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CLOSED');

-- CreateEnum
CREATE TYPE "SupportPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'URGENT');

-- CreateEnum
CREATE TYPE "CancellationReason" AS ENUM ('SCHEDULE_CONFLICT', 'FOUND_ALTERNATIVE', 'FINANCIAL_REASONS', 'PERSONAL_EMERGENCY', 'NO_LONGER_NEEDED', 'CONSULTANT_UNAVAILABLE', 'CONSULTANT_EMERGENCY', 'PAYMENT_FAILED', 'EXPIRED', 'CONSULTANT_ISSUE', 'TECHNICAL_ISSUE', 'MODERATION', 'OTHER');

-- CreateEnum
CREATE TYPE "SupportIssueType" AS ENUM ('CONSULTANT_NO_SHOW', 'CONSULTANT_LATE', 'SESSION_ENDED_EARLY', 'SESSION_QUALITY_POOR', 'COMMUNICATION_ISSUE', 'TECHNICAL_ISSUES', 'WRONG_CONSULTANT', 'ACCESS_ISSUE', 'TIMEZONE_CONFUSION', 'RESCHEDULING_HELP', 'PAYMENT_FAILED', 'CHARGED_TWICE', 'REFUND_REQUEST', 'BILLING_QUESTION', 'TAX_GST', 'TDS_CERTIFICATE', 'PAN_CARD_MISMATCH', 'DOCUMENT_ISSUE', 'WANT_TO_CANCEL', 'CANCELLATION_ISSUE', 'ACCOUNT_ISSUE', 'GENERAL_INQUIRY', 'OTHER');

-- CreateEnum
CREATE TYPE "SessionEndReason" AS ENUM ('EXPIRED', 'EXPIRED_COOKIE', 'SIGN_OUT', 'REVOKED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "InvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'CANCELED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "MemberRole" AS ENUM ('OWNER', 'MAINTAINER', 'BILLING_ADMIN', 'MANAGER', 'SUPPORT', 'MEMBER');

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
CREATE TYPE "OrgSizeBucket" AS ENUM ('SMALL_1_50', 'MEDIUM_51_200', 'LARGE_201_1000', 'ENTERPRISE_1000_PLUS');

-- CreateEnum
CREATE TYPE "DataRegion" AS ENUM ('IN', 'US', 'EU');

-- CreateEnum
CREATE TYPE "Currency" AS ENUM ('INR', 'USD', 'EUR', 'GBP');

-- CreateEnum
CREATE TYPE "GstRegStatus" AS ENUM ('REGULAR', 'COMPOSITION', 'UNREGISTERED');

-- CreateEnum
CREATE TYPE "PayoutRecipient" AS ENUM ('SELF', 'ORGANIZATION');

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
CREATE TYPE "OverageChargeStatus" AS ENUM ('PENDING', 'ACCRUED', 'CHARGED', 'REVERSED', 'FAILED');

-- CreateEnum
CREATE TYPE "OrgPlanVisibility" AS ENUM ('PUBLIC', 'ORG_ONLY', 'ORG_AND_PUBLIC');

-- CreateEnum
CREATE TYPE "CoveredPlanType" AS ENUM ('CONSULTATION', 'CLASS', 'WEBINAR', 'SUBSCRIPTION');

-- CreateEnum
CREATE TYPE "OrgPayoutAccountStatus" AS ENUM ('PENDING_VERIFICATION', 'VERIFIED', 'FAILED_VERIFICATION', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "PayoutRailProvider" AS ENUM ('RAZORPAYX', 'CASHFREE_PAYOUTS');

-- CreateEnum
CREATE TYPE "ResidencyStatus" AS ENUM ('RESIDENT', 'NON_RESIDENT');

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
CREATE TYPE "LedgerAccountKind" AS ENUM ('CASH', 'WALLET', 'PLATFORM_FEE', 'PLATFORM_PROMO', 'REFERRAL_CREDIT_LIABILITY', 'DISCOUNT', 'CONSULTANT_PAYABLE', 'ORG_PAYABLE', 'ORG_RECEIVABLE', 'CONSULTANT_RECEIVABLE', 'TDS_PAYABLE', 'GST_PAYABLE', 'UNAPPLIED_RECEIPTS', 'GATEWAY_CLEARING', 'GATEWAY_FEE', 'GST_INPUT_CREDIT');

-- CreateEnum
CREATE TYPE "LedgerDirection" AS ENUM ('DEBIT', 'CREDIT');

-- CreateEnum
CREATE TYPE "LedgerTransactionKind" AS ENUM ('BOOKING', 'TOPUP', 'TOPUP_REFUND', 'INVOICE_ISSUED', 'INVOICE_PAID', 'INVOICE_REFUND', 'PAYOUT', 'ORG_PAYOUT', 'REFUND', 'OVERAGE_MEMBER', 'REFERRAL_CREDIT', 'UNAPPLIED_RECEIPT', 'GATEWAY_FEE', 'GATEWAY_SETTLEMENT', 'WALLET_ADJUSTMENT');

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
CREATE TYPE "OfferingPlanStatus" AS ENUM ('DRAFT', 'PUBLISHED');

-- CreateEnum
CREATE TYPE "RequestStatus" AS ENUM ('PENDING', 'APPROVED', 'APPROVED_PENDING_PAYMENT', 'COMPLETED', 'REJECTED', 'CANCELLED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "TrialStatus" AS ENUM ('AWAITING_PAYMENT', 'SCHEDULED', 'COMPLETED', 'CONVERTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BookingSource" AS ENUM ('DIRECT_CHECKOUT', 'REQUEST_SUBMITTED');

-- CreateEnum
CREATE TYPE "ScheduledEventStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "NewsletterStatus" AS ENUM ('PENDING', 'SUBSCRIBED', 'UNSUBSCRIBED', 'BOUNCED');

-- CreateEnum
CREATE TYPE "NewsletterSource" AS ENUM ('FOOTER', 'USE_CASE_PAGE');

-- CreateEnum
CREATE TYPE "BackupInterestStatus" AS ENUM ('WAITING', 'NOTIFIED', 'BOOKED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "ParticipantRole" AS ENUM ('CONSULTANT', 'CONSULTEE', 'COLLABORATOR');

-- CreateEnum
CREATE TYPE "ParticipantStatus" AS ENUM ('HELD', 'CONFIRMED', 'CANCELLED', 'REFUNDED', 'ATTENDED');

-- CreateEnum
CREATE TYPE "BookingHistoryEntity" AS ENUM ('CONSULTATION', 'SUBSCRIPTION', 'WEBINAR', 'CLASS', 'TRIAL', 'RESCHEDULE_REQUEST', 'OCCURRENCE', 'SEAT');

-- CreateEnum
CREATE TYPE "AppointmentsType" AS ENUM ('CONSULTATION', 'SUBSCRIPTION', 'WEBINAR', 'CLASS', 'TRIAL');

-- CreateEnum
CREATE TYPE "CancellationPolicyStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "RescheduleInitiatorRole" AS ENUM ('CONSULTEE', 'CONSULTANT', 'OPERATOR');

-- CreateEnum
CREATE TYPE "ReschedulePreferredTimeOfDay" AS ENUM ('MORNING', 'AFTERNOON', 'EVENING');

-- CreateEnum
CREATE TYPE "ReschedulePreferredDays" AS ENUM ('WEEKDAYS', 'WEEKENDS');

-- CreateEnum
CREATE TYPE "RescheduleRequestStatus" AS ENUM ('AUTO_ACCEPTED', 'PENDING_REVIEW', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'EXPIRED');

-- CreateEnum
CREATE TYPE "DocumentReviewStatus" AS ENUM ('PENDING', 'IN_REVIEW', 'APPROVED', 'REJECTED', 'NEEDS_REVISION');

-- CreateEnum
CREATE TYPE "DocumentUploadRole" AS ENUM ('CONSULTEE', 'CONSULTANT');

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
CREATE TYPE "RecordingStorageType" AS ENUM ('STREAM_S3', 'PLATFORM');

-- CreateEnum
CREATE TYPE "RecordingStatus" AS ENUM ('RECORDING', 'PROCESSING', 'READY', 'TRANSFERRING', 'AVAILABLE', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "RecordingOrigin" AS ENUM ('STREAM', 'UPLOAD');

-- CreateEnum
CREATE TYPE "DigitalProductStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "DigitalProductCategory" AS ENUM ('DOCUMENT', 'TEMPLATE', 'ARCHIVE', 'IMAGE', 'AUDIO', 'VIDEO');

-- CreateEnum
CREATE TYPE "DigitalProductAssetStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "DigitalProductPurchaseStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "RecordingRemovalReason" AS ENUM ('EXPERT_DELETED', 'RETENTION', 'DECLINED', 'COPY_LAPSED', 'SUPPORT_ACTION', 'ORG_ACTION');

-- CreateEnum
CREATE TYPE "MultipartUploadPurpose" AS ENUM ('SESSION_RECORDING', 'PRODUCT_ASSET');

-- CreateEnum
CREATE TYPE "MultipartUploadStatus" AS ENUM ('OPEN', 'ASSEMBLED', 'DONE', 'REJECTED', 'ABORTED');

-- CreateEnum
CREATE TYPE "Platform" AS ENUM ('STREAM', 'CUSTOM');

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
CREATE TYPE "PayoutMethod" AS ENUM ('BANK_TRANSFER', 'UPI', 'STRIPE_TRANSFER');

-- CreateEnum
CREATE TYPE "PayoutAccountType" AS ENUM ('BANK_ACCOUNT', 'UPI', 'STRIPE_CONNECT');

-- CreateEnum
CREATE TYPE "EarningsHoldReason" AS ENUM ('DISPUTE', 'MODERATION', 'OPERATOR', 'OVERAGE', 'SUPPORT_CASE');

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
CREATE TYPE "ConsultantFeeWaiverReason" AS ENUM ('REFERRED_EXPERT', 'REFERRING_EXPERT', 'FOUNDING_EXPERT');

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
CREATE TYPE "UserRole" AS ENUM ('USER', 'ORG_OPERATOR', 'STAFF', 'ADMIN');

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
CREATE TYPE "SystemJobStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "VerificationDocumentIssue" AS ENUM ('UNCLEAR_SCAN', 'EXPIRED', 'NAME_MISMATCH', 'MISSING_PAGE', 'WRONG_TYPE', 'OTHER');

-- CreateEnum
CREATE TYPE "JobTrigger" AS ENUM ('CRON', 'GITHUB_ACTIONS', 'ADMIN');

-- CreateEnum
CREATE TYPE "RunOutcome" AS ENUM ('COMPLETED', 'ATTENTION', 'PARTIAL', 'FAILED', 'HELD', 'SKIPPED', 'REFUSED', 'PAUSED');

-- CreateEnum
CREATE TYPE "AdminRunRequestStatus" AS ENUM ('REQUESTED', 'CLAIMED', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "ConsultantVerificationStatus" AS ENUM ('PENDING_VERIFICATION', 'UNDER_REVIEW', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "MaintenancePhase" AS ENUM ('OFF', 'DEGRADED', 'OFFLINE');

-- CreateEnum
CREATE TYPE "IncidentRemedyKind" AS ENUM ('REFUND_AT_DUE', 'REFUND_NOW', 'TRIAL_REOFFER', 'SUBSCRIPTION_EXTEND', 'CLASS_EXISTING');

-- CreateEnum
CREATE TYPE "WebhookEndpointStatus" AS ENUM ('ACTIVE', 'PAUSED', 'DISABLED');

-- CreateEnum
CREATE TYPE "DeliveryStatus" AS ENUM ('PENDING', 'IN_FLIGHT', 'SUCCESS', 'RETRY', 'FAILED', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "NotificationCategory" AS ENUM ('appointments', 'payments', 'mentorships', 'trials', 'support', 'feedback', 'orgBilling', 'orgMembership', 'orgProgram');

-- CreateEnum
CREATE TYPE "NotificationOutboxKind" AS ENUM ('SINGLE', 'MULTI');

-- CreateEnum
CREATE TYPE "EmailDeliveryStatus" AS ENUM ('PENDING', 'RETRY', 'SENT', 'DEAD_LETTER');

-- CreateEnum
CREATE TYPE "EmailSuppressionReason" AS ENUM ('HARD_BOUNCE', 'COMPLAINT', 'MANUAL');

-- CreateEnum
CREATE TYPE "StreamRevocationKind" AS ENUM ('ERASURE_REVOKE', 'COLLAB_REVOKE', 'EVENT_CHANNEL_REMOVE', 'DM_REMOVE', 'ORG_REVOKE', 'SEAT_ACCESS_REVOKE', 'REFUND_ACCESS_REVOKE', 'CONDUCT_CALL_BLOCK');

-- CreateEnum
CREATE TYPE "ErasureVendor" AS ENUM ('STREAM', 'NOVU', 'RAZORPAY');

-- CreateEnum
CREATE TYPE "RetryStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED');

-- CreateEnum
CREATE TYPE "ErasureStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED');

-- CreateEnum
CREATE TYPE "OrgDataExportStatus" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "OrgDataExportKind" AS ENUM ('FULL', 'PEOPLE', 'FINANCE');

-- CreateEnum
CREATE TYPE "OrgDirectoryType" AS ENUM ('EXPERT_NETWORK', 'CONSULTING_AGENCY', 'LEARNING_INSTITUTION', 'CORPORATE_ACADEMY', 'OTHER');

-- CreateEnum
CREATE TYPE "TaxJurisdiction" AS ENUM ('IN', 'US', 'JP', 'GB', 'EU');

-- CreateEnum
CREATE TYPE "LeadSource" AS ENUM ('ENTERPRISE', 'TEAM_TRAINING');

-- CreateEnum
CREATE TYPE "LeadStatus" AS ENUM ('NEW', 'CONTACTED', 'QUALIFIED', 'CLOSED_WON', 'CLOSED_LOST');

-- CreateTable
CREATE TABLE "users" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "phone" VARCHAR(16),
    "address" TEXT,
    "onlineStatus" BOOLEAN NOT NULL DEFAULT false,
    "timezone" VARCHAR(64),
    "onboardingCompleted" BOOLEAN NOT NULL DEFAULT false,
    "role" "UserRole" NOT NULL DEFAULT 'USER',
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

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "onboarding_drafts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "path" "OnboardingPath",
    "currentStep" INTEGER NOT NULL DEFAULT 0,
    "payload" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "onboarding_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformFeedback" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "rating" SMALLINT,
    "category" TEXT,
    "status" "PlatformFeedbackStatus" NOT NULL DEFAULT 'PENDING',
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlatformFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_case_counters" (
    "year" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "support_case_counters_pkey" PRIMARY KEY ("year")
);

-- CreateTable
CREATE TABLE "SupportFlowOutcome" (
    "id" TEXT NOT NULL,
    "scope" VARCHAR(32) NOT NULL,
    "flowKey" VARCHAR(64) NOT NULL,
    "terminalNodeId" VARCHAR(64),
    "reason" VARCHAR(64),
    "outcome" "SupportFlowOutcomeKind" NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportFlowOutcome_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCase" (
    "id" TEXT NOT NULL,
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
    "problemCaseId" TEXT,
    "requesterUserId" TEXT NOT NULL,
    "submitterUserId" TEXT NOT NULL,
    "organizationId" TEXT,
    "appointmentId" TEXT,
    "appointmentOccurrenceId" TEXT,
    "assignedToId" TEXT,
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
    "awaitingUserSince" TIMESTAMPTZ(3),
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
    "appealOfDecisionId" TEXT,
    "appealOfModerationActionId" TEXT,
    "moderationReportId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SupportCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseSubject" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "subjectType" "SupportSubjectType" NOT NULL,
    "subjectId" TEXT NOT NULL,
    "isPrimary" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseSubject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseMessage" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL DEFAULT 0,
    "sender" "SupportMessageSender" NOT NULL,
    "body" TEXT NOT NULL,
    "isInternal" BOOLEAN NOT NULL DEFAULT false,
    "clientTurnId" VARCHAR(128),
    "metadata" JSONB,
    "authorUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseEvent" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "actorId" TEXT,
    "kind" "SupportCaseEventKind" NOT NULL,
    "fromValue" TEXT,
    "toValue" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseEvidenceRequest" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "recipientUserId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "decidedById" TEXT NOT NULL,
    "clientActionId" VARCHAR(128) NOT NULL,
    "outcome" VARCHAR(32) NOT NULL,
    "explanation" TEXT NOT NULL,
    "privateRationale" TEXT,
    "appealUntil" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersedesDecisionId" TEXT,

    CONSTRAINT "SupportCaseDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportFinancialRecommendation" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "proposedById" TEXT NOT NULL,
    "clientActionId" VARCHAR(128) NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "decidedAt" TIMESTAMPTZ(3),
    "decidedById" TEXT,
    "decisionReason" TEXT,
    "approved" BOOLEAN,
    "releaseSeat" BOOLEAN NOT NULL DEFAULT false,
    "sessionsRemoved" INTEGER,
    "voidedAt" TIMESTAMPTZ(3),
    "voidedById" TEXT,
    "refundId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportFinancialRecommendation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportCaseAttachment" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "messageId" TEXT,
    "evidenceRequestId" TEXT,
    "uploadedById" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "kind" "SupportChatAccessKind" NOT NULL,
    "basis" "SupportChatAccessBasis" NOT NULL,
    "grantedById" TEXT NOT NULL,
    "opsActionId" TEXT NOT NULL,
    "channelType" VARCHAR(16) NOT NULL,
    "channelId" VARCHAR(64) NOT NULL,
    "scopeUserIds" TEXT[],
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "organizationIds" TEXT[],
    "withholdNotice" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "endedById" TEXT,
    "endReason" "SupportChatAccessEndReason",
    "streamJoinedAt" TIMESTAMPTZ(3),
    "streamLeftAt" TIMESTAMPTZ(3),
    "reviewNoticeAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportCaseChatAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentFeedback" (
    "id" TEXT NOT NULL,
    "deletedAt" TIMESTAMPTZ(3),
    "appointmentOccurrenceId" TEXT,
    "consultantProfileId" TEXT,
    "coPresenterProfileId" TEXT,
    "appointmentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT,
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
CREATE TABLE "cookie_preferences" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "sessionId" TEXT,
    "essential" BOOLEAN NOT NULL DEFAULT true,
    "analytics" BOOLEAN NOT NULL DEFAULT false,
    "marketing" BOOLEAN NOT NULL DEFAULT false,
    "functional" BOOLEAN NOT NULL DEFAULT false,
    "consentGivenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consentUpdatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "cookie_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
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

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "accounts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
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

    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "impersonatedBy" TEXT,
    "reauthenticatedAt" TIMESTAMPTZ(3),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verifications" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session_access_logs" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "endedAt" TIMESTAMPTZ(3),
    "endReason" "SessionEndReason",

    CONSTRAINT "session_access_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organizations" (
    "id" TEXT NOT NULL,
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
    "contractCurrency" "Currency" NOT NULL DEFAULT 'INR',
    "reportingCurrency" "Currency" NOT NULL DEFAULT 'INR',
    "requiresPO" BOOLEAN NOT NULL DEFAULT false,
    "paymentTermsDays" INTEGER NOT NULL DEFAULT 60,
    "invoiceNumberPrefix" VARCHAR(6),
    "billingEmail" VARCHAR(320),
    "supportContactEmail" VARCHAR(255),
    "escalationContactEmail" VARCHAR(255),
    "defaultCancellationPolicy" TEXT,
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "billingAccountId" TEXT,
    "streamRecordingRetentionDays" INTEGER,
    "chatRetentionDays" INTEGER NOT NULL DEFAULT 365,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastAccrualRollupAt" TIMESTAMPTZ(3),

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitations" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "role" "MemberRole" NOT NULL,
    "persona" "Persona",
    "status" "InvitationStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "inviterId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" TEXT,

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Membership" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "MemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "role" "MemberRole" NOT NULL,
    "persona" "Persona",
    "departmentLabel" TEXT,
    "consulteeProfileId" TEXT,
    "consultantProfileId" TEXT,
    "payoutRecipient" "PayoutRecipient" NOT NULL DEFAULT 'SELF',
    "rateCardOverrideId" TEXT,
    "exclusiveEngagement" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Membership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationTaxInfo" (
    "organizationId" TEXT NOT NULL,
    "legalName" TEXT,
    "gstin" VARCHAR(15),
    "gstStateCode" VARCHAR(2),
    "gstRegStatus" "GstRegStatus" NOT NULL DEFAULT 'UNREGISTERED',
    "panEncrypted" BYTEA,
    "panLast4" VARCHAR(4),
    "hsnDefault" VARCHAR(8) NOT NULL DEFAULT '999293',
    "taxJurisdiction" "TaxJurisdiction" NOT NULL DEFAULT 'IN',

    CONSTRAINT "OrganizationTaxInfo_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "OrganizationMsmeInfo" (
    "organizationId" TEXT NOT NULL,
    "msmeStatus" "MsmeStatus" NOT NULL DEFAULT 'NONE',
    "msmeWrittenAgreementOnFile" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "OrganizationMsmeInfo_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "OrgKybVerification" (
    "organizationId" TEXT NOT NULL,
    "kybVerifiedAt" TIMESTAMPTZ(3),
    "sumsubApplicantId" TEXT,

    CONSTRAINT "OrgKybVerification_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "BillingAccount" (
    "id" TEXT NOT NULL,
    "ownerOrgId" TEXT NOT NULL,
    "billingEmail" VARCHAR(320) NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "fundingSource" "FundingSource" NOT NULL,
    "walletBalance" BIGINT,
    "creditLimit" BIGINT,
    "minBalancePaise" BIGINT,
    "autoTopUpLastFiredAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Contract" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "billingAccountId" TEXT NOT NULL,
    "purchaseOrderId" TEXT,
    "status" "ContractStatus" NOT NULL DEFAULT 'DRAFT',
    "signedAt" TIMESTAMPTZ(3),
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "effectiveTo" TIMESTAMPTZ(3),
    "paymentTermsDays" INTEGER NOT NULL DEFAULT 60,
    "autoRenew" BOOLEAN NOT NULL DEFAULT false,
    "rateCardId" TEXT,
    "supersededByContractId" TEXT,
    "supersededAt" TIMESTAMPTZ(3),
    "supersessionReason" "ContractSupersessionReason",
    "autoRenewedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Contract_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BillingSubscription" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "billingAccountId" TEXT NOT NULL,
    "model" "SubscriptionModel" NOT NULL,
    "cycle" "BillingCycle" NOT NULL,
    "ratePerSeatPaise" BIGINT,
    "flatFeePaise" BIGINT,
    "activeSeatCount" INTEGER NOT NULL DEFAULT 0,
    "currentCycleStart" TIMESTAMPTZ(3) NOT NULL,
    "currentCycleEnd" TIMESTAMPTZ(3) NOT NULL,
    "nextInvoiceDate" TIMESTAMPTZ(3) NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3),
    "renewalReminderSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "BillingSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletTopUp" (
    "id" TEXT NOT NULL,
    "billingAccountId" TEXT NOT NULL,
    "providerOrderId" TEXT NOT NULL,
    "providerPaymentId" TEXT,
    "amountPaise" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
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
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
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
    "programId" TEXT NOT NULL,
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
    "programId" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "periodStart" TIMESTAMPTZ(3) NOT NULL,
    "periodEnd" TIMESTAMPTZ(3) NOT NULL,
    "engagementsUsed" INTEGER NOT NULL DEFAULT 0,
    "consumedPaise" BIGINT NOT NULL DEFAULT 0,
    "overageCount" INTEGER NOT NULL DEFAULT 0,
    "status" "AssignmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "rolledToAssignmentId" TEXT,
    "rolledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ProgramAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingUtilization" (
    "id" TEXT NOT NULL,
    "programAssignmentId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "engagementsConsumed" INTEGER NOT NULL DEFAULT 1,
    "priceAtBookingPaise" BIGINT NOT NULL,
    "wasOverage" BOOLEAN NOT NULL DEFAULT false,
    "reversedAt" TIMESTAMPTZ(3),
    "reversalReason" TEXT,
    "appointmentIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingUtilization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProgramConsultantAllowlist" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProgramConsultantAllowlist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RateCard" (
    "id" TEXT NOT NULL,
    "ownerOrgId" TEXT,
    "ownerContractId" TEXT,
    "planType" "CoveredPlanType",
    "planId" TEXT,
    "minGrossPaise" BIGINT,
    "maxGrossPaise" BIGINT,
    "platformBps" INTEGER NOT NULL,
    "orgBps" INTEGER NOT NULL,
    "consultantBps" INTEGER NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveTo" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RateCard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationPayoutAccount" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "accountHolderName" TEXT NOT NULL,
    "accountNumberEncrypted" TEXT NOT NULL,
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
    "payoutsAllowedAfter" TIMESTAMPTZ(3),
    "payoutsFrozenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationPayoutAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationEarnings" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "consultantProfileId" TEXT,
    "role" "EarningRole" NOT NULL DEFAULT 'OWNER',
    "cycleOrdinal" INTEGER,
    "grossAmountPaise" BIGINT NOT NULL,
    "platformFeePaise" BIGINT NOT NULL,
    "orgSharePaise" BIGINT NOT NULL,
    "consultantSharePaise" BIGINT NOT NULL,
    "refundedAmountPaise" BIGINT NOT NULL DEFAULT 0,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "rateCardIdApplied" TEXT,
    "platformBpsApplied" INTEGER,
    "orgBpsApplied" INTEGER,
    "consultantBpsApplied" INTEGER,
    "status" "EarningStatus" NOT NULL,
    "holdUntil" TIMESTAMPTZ(3),
    "preDisputeStatus" "EarningStatus",
    "orgPayoutId" TEXT,
    "releasedFromPayoutId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationEarnings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationPayout" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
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
    "mustPayByDate" TIMESTAMPTZ(3),
    "paRouteProvider" "PayoutRailProvider",
    "paReferenceId" TEXT,
    "form15caPartCRef" TEXT,
    "form15cbRef" TEXT,
    "dtaaRateApplied" DECIMAL(18,6),
    "rbiPurposeCode" TEXT,
    "fxRateUsed" DECIMAL(18,6),
    "firceRef" TEXT,
    "payoutReference" TEXT,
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
    "orgPayoutAccountId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "OrganizationPayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationInvoice" (
    "id" TEXT NOT NULL,
    "billingAccountId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "purchaseOrderId" TEXT,
    "contractId" TEXT,
    "invoiceNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL DEFAULT 0,
    "status" "OrgInvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "displayCurrency" "Currency" NOT NULL,
    "fxRateUsed" DECIMAL(18,6),
    "inrEquivalentPaise" BIGINT NOT NULL,
    "subtotalPaise" BIGINT NOT NULL,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL,
    "taxRate" DECIMAL(18,6),
    "hsnCode" VARCHAR(8) NOT NULL DEFAULT '999293',
    "placeOfSupply" VARCHAR(2),
    "reverseCharge" BOOLEAN NOT NULL DEFAULT false,
    "lutNumber" TEXT,
    "gstin" VARCHAR(15),
    "irn" VARCHAR(64),
    "ackNumber" TEXT,
    "ackDate" TIMESTAMPTZ(3),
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
    "paymentId" TEXT,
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
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "method" "InvoiceReceiptMethod" NOT NULL,
    "reference" VARCHAR(64) NOT NULL,
    "receivedOn" DATE NOT NULL,
    "recordedById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrganizationInvoiceReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InvoiceLineItem" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "description" VARCHAR(500) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPricePaise" BIGINT NOT NULL,
    "taxPaise" BIGINT,
    "hsnCode" VARCHAR(8),
    "paymentId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceLineItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_invoice_counters" (
    "organizationId" TEXT NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "org_invoice_counters_pkey" PRIMARY KEY ("organizationId","fiscalYear")
);

-- CreateTable
CREATE TABLE "org_credit_note_counters" (
    "organizationId" TEXT NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "org_credit_note_counters_pkey" PRIMARY KEY ("organizationId","fiscalYear")
);

-- CreateTable
CREATE TABLE "ConsumerInvoice" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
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
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "sacCode" VARCHAR(8) NOT NULL DEFAULT '999293',
    "taxRateBps" INTEGER NOT NULL DEFAULT 1800,
    "supplyDate" TIMESTAMPTZ(3) NOT NULL,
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
    "id" TEXT NOT NULL,
    "creditNoteNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL,
    "consumerInvoiceId" TEXT NOT NULL,
    "refundId" TEXT,
    "disputeId" TEXT,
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
CREATE TABLE "platform_invoice_counters" (
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "platform_invoice_counters_pkey" PRIMARY KEY ("fiscalYear")
);

-- CreateTable
CREATE TABLE "platform_credit_note_counters" (
    "fiscalYear" INTEGER NOT NULL,
    "nextSeq" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "platform_credit_note_counters_pkey" PRIMARY KEY ("fiscalYear")
);

-- CreateTable
CREATE TABLE "PurchaseOrder" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "poNumber" TEXT NOT NULL,
    "poDate" DATE NOT NULL,
    "validUntil" DATE,
    "totalAmountPaise" BIGINT NOT NULL,
    "remainingAmountPaise" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "uploadedDocUrl" TEXT,
    "status" "PoStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PurchaseOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrganizationSSOSettings" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "enforceSSO" BOOLEAN NOT NULL DEFAULT false,
    "defaultPersonaForAutoJoin" "Persona" NOT NULL DEFAULT 'LEARNER',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "OrganizationSSOSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_domain_claims" (
    "id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "claimedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verificationToken" TEXT,
    "verifiedAt" TIMESTAMPTZ(3),

    CONSTRAINT "org_domain_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgAuditLog" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "actorMembershipId" TEXT,
    "targetMembershipId" TEXT,
    "category" "OrgAuditCategory" NOT NULL,
    "action" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "details" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UsageLedgerEntry" (
    "id" TEXT NOT NULL,
    "programAssignmentId" TEXT,
    "membershipId" TEXT NOT NULL,
    "paymentId" TEXT,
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
    "organizationId" TEXT,
    "consultantProfileId" TEXT,
    "kind" "LedgerAccountKind" NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerTransaction" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "kind" "LedgerTransactionKind" NOT NULL,
    "description" TEXT,
    "paymentId" TEXT,
    "invoiceId" TEXT,
    "payoutId" TEXT,
    "postedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "direction" "LedgerDirection" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GatewaySettlementLine" (
    "id" TEXT NOT NULL,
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
CREATE TABLE "ledger_reconciliation_reports" (
    "id" TEXT NOT NULL,
    "runAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scope" TEXT NOT NULL,
    "summary" JSONB NOT NULL,
    "findings" JSONB NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "triggeredById" TEXT,

    CONSTRAINT "ledger_reconciliation_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsentArtifact" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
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
    "id" TEXT NOT NULL,
    "detectedAt" TIMESTAMPTZ(3) NOT NULL,
    "reportedAt" TIMESTAMPTZ(3),
    "affectedUserIds" TEXT[],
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
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "subject" VARCHAR(200) NOT NULL,
    "description" TEXT NOT NULL,
    "status" "GrievanceStatus" NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DpdpGrievance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantProfile" (
    "id" TEXT NOT NULL,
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
    "verificationStatus" "ConsultantVerificationStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "totalMenteesHelped" INTEGER NOT NULL DEFAULT 0,
    "domainId" TEXT NOT NULL,
    "scheduleType" "ScheduleType" NOT NULL,
    "userId" TEXT NOT NULL,
    "isIndependent" BOOLEAN NOT NULL DEFAULT true,
    "bookingMode" "BookingMode" NOT NULL DEFAULT 'INSTANT',
    "acceptingRequests" BOOLEAN NOT NULL DEFAULT true,
    "maxOpenRequests" INTEGER,
    "maxActivePlanClients" INTEGER,
    "residencyStatus" "ResidencyStatus" NOT NULL DEFAULT 'RESIDENT',
    "msmeStatus" "MsmeStatus" NOT NULL DEFAULT 'NONE',
    "udyamNumber" VARCHAR(19),
    "writtenAgreementWithFamiliarise" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsultantProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Domain" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Domain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubDomain" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SubDomain_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Tag" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "domainId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Tag_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantReview" (
    "id" TEXT NOT NULL,
    "rating" SMALLINT NOT NULL,
    "reviewDescription" TEXT,
    "consultantProfileId" TEXT NOT NULL,
    "consulteeProfileId" TEXT NOT NULL,
    "appointmentId" TEXT,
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

    CONSTRAINT "ConsultantReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantReviewRevision" (
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "revisionNo" INTEGER NOT NULL,
    "rating" SMALLINT NOT NULL,
    "reviewDescription" TEXT,
    "supersededAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "afterPublicReply" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "ConsultantReviewRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsulteeProfile" (
    "id" TEXT NOT NULL,
    "aboutMe" TEXT,
    "preferredLanguage" TEXT,
    "goals" TEXT,
    "careerStage" "CareerStage",
    "skillsToDevelop" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "budgetPreference" "BudgetPreference",
    "userId" TEXT NOT NULL,
    "isIndependent" BOOLEAN NOT NULL DEFAULT true,
    "billingStateCode" VARCHAR(2),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsulteeProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StaffProfile" (
    "id" TEXT NOT NULL,
    "department" TEXT,
    "position" TEXT,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StaffProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminProfile" (
    "id" TEXT NOT NULL,
    "notes" TEXT,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AdminProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_workspace_profiles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "defaultLandingOrganizationId" TEXT,
    "locale" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "org_workspace_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_events" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "category" TEXT NOT NULL,
    "severity" "SystemEventSeverity" NOT NULL DEFAULT 'INFO',
    "message" TEXT NOT NULL,
    "context" JSONB,
    "correlationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_action_logs" (
    "id" TEXT NOT NULL,
    "actorUserId" TEXT,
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

    CONSTRAINT "ops_action_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_action_proposals" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "surface" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "amountPaise" BIGINT,
    "requestBody" JSONB NOT NULL,
    "routeParams" JSONB NOT NULL,
    "proposedById" TEXT,
    "reason" TEXT NOT NULL,
    "status" "OpsActionProposalStatus" NOT NULL DEFAULT 'PROPOSED',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMPTZ(3),
    "decisionReason" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "executedOpsActionLogId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_action_proposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkExperience" (
    "id" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "companyDomain" TEXT,
    "title" TEXT NOT NULL,
    "location" TEXT,
    "startDate" DATE NOT NULL,
    "endDate" DATE,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WorkExperience_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Certification" (
    "id" TEXT NOT NULL,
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
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Certification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Education" (
    "id" TEXT NOT NULL,
    "institution" TEXT NOT NULL,
    "institutionDomain" TEXT,
    "degree" TEXT NOT NULL,
    "fieldOfStudy" TEXT,
    "startYear" INTEGER,
    "endYear" INTEGER,
    "grade" TEXT,
    "activities" TEXT,
    "description" TEXT,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Education_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Achievement" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "url" TEXT,
    "imageUrl" TEXT,
    "achievementType" "AchievementType" NOT NULL DEFAULT 'OTHER',
    "consultantProfileId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Achievement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AvailabilityWindowWeekly" (
    "id" TEXT NOT NULL,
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
    "consultantProfileId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AvailabilityWindowWeekly_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AvailabilityWindowCustom" (
    "id" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AvailabilityWindowCustom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultationPlan" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "durationInHours" DOUBLE PRECISION NOT NULL DEFAULT 1,
    "price" BIGINT NOT NULL,
    "priceCurrency" "Currency" NOT NULL DEFAULT 'INR',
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
    "consultantProfileId" TEXT NOT NULL,
    "organizationId" TEXT,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "status" "OfferingPlanStatus" NOT NULL DEFAULT 'PUBLISHED',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsultationPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Consultation" (
    "id" TEXT NOT NULL,
    "consultationPlanId" TEXT NOT NULL,
    "requestStatus" "RequestStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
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
    "cancelledBy" TEXT,
    "chatFrozenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Consultation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionPlan" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "durationInMonths" INTEGER NOT NULL DEFAULT 1,
    "durationInWeeks" INTEGER,
    "price" BIGINT NOT NULL,
    "priceCurrency" "Currency" NOT NULL DEFAULT 'INR',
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
    "trialPriceInPaise" BIGINT NOT NULL DEFAULT 0,
    "consultantProfileId" TEXT NOT NULL,
    "organizationId" TEXT,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "status" "OfferingPlanStatus" NOT NULL DEFAULT 'PUBLISHED',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SubscriptionPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Subscription" (
    "id" TEXT NOT NULL,
    "schedulingPeriodStartsAt" TIMESTAMPTZ(3) NOT NULL,
    "schedulingPeriodEndsAt" TIMESTAMPTZ(3) NOT NULL,
    "planEndsAt" TIMESTAMPTZ(3),
    "schedulingTimezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    "requestStatus" "RequestStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requestNotes" TEXT,
    "pendingPaymentUrl" TEXT,
    "bookingSource" "BookingSource" NOT NULL DEFAULT 'REQUEST_SUBMITTED',
    "cancellationReason" "CancellationReason",
    "cancellationNotes" TEXT,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelledBy" TEXT,
    "chatFrozenAt" TIMESTAMPTZ(3),
    "subscriptionPlanId" TEXT NOT NULL,
    "sessionsTotal" INTEGER,
    "sessionsReturned" INTEGER NOT NULL DEFAULT 0,
    "sessionsPerWeek" INTEGER,
    "sessionMinutes" INTEGER,
    "sessionsRefunded" INTEGER NOT NULL DEFAULT 0,
    "renewedFromSubscriptionId" TEXT,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Trial" (
    "id" TEXT NOT NULL,
    "status" "TrialStatus" NOT NULL,
    "notes" TEXT,
    "consulteeProfileId" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "subscriptionPlanId" TEXT NOT NULL,
    "agreedPricePaise" BIGINT,
    "appointmentId" TEXT,
    "pendingPaymentUrl" TEXT,
    "paymentId" TEXT,
    "convertedToSubscriptionId" TEXT,
    "organizationId" TEXT,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "paymentDueAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Trial_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebinarPlan" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "price" BIGINT NOT NULL,
    "priceCurrency" "Currency" NOT NULL DEFAULT 'INR',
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
    "consultantProfileId" TEXT,
    "organizationId" TEXT,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "WebinarPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Webinar" (
    "id" TEXT NOT NULL,
    "status" "ScheduledEventStatus" NOT NULL DEFAULT 'SCHEDULED',
    "feedbackSummary" TEXT,
    "chatFrozenAt" TIMESTAMPTZ(3),
    "maxParticipants" INTEGER,
    "retimeBy" TIMESTAMPTZ(3),
    "webinarPlanId" TEXT NOT NULL,
    "sharedRecordingsFromId" TEXT,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Webinar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClassPlan" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" VARCHAR(160),
    "description" TEXT,
    "price" BIGINT NOT NULL,
    "priceCurrency" "Currency" NOT NULL DEFAULT 'INR',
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
    "consultantProfileId" TEXT,
    "organizationId" TEXT,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ClassPlan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Class" (
    "id" TEXT NOT NULL,
    "schedulingPeriodStartsAt" TIMESTAMPTZ(3),
    "schedulingPeriodEndsAt" TIMESTAMPTZ(3),
    "schedulingTimezone" VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    "status" "ScheduledEventStatus" NOT NULL DEFAULT 'SCHEDULED',
    "chatFrozenAt" TIMESTAMPTZ(3),
    "maxParticipants" INTEGER,
    "feedbackSummary" TEXT,
    "retimeBy" TIMESTAMPTZ(3),
    "classPlanId" TEXT NOT NULL,
    "sharedRecordingsFromId" TEXT,
    "deletedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Class_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClassContent" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "contentType" TEXT,
    "contentUrl" TEXT,
    "order" INTEGER NOT NULL,
    "hoursAllotted" DOUBLE PRECISION NOT NULL,
    "sectionLabel" TEXT,
    "outcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "classPlanId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ClassContent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionContent" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "contentType" TEXT,
    "contentUrl" TEXT,
    "order" INTEGER NOT NULL,
    "hoursAllotted" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "sectionLabel" TEXT,
    "outcomes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "subscriptionPlanId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "SubscriptionContent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Topic" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Topic_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NewsletterSubscriber" (
    "id" TEXT NOT NULL,
    "email" VARCHAR(320) NOT NULL,
    "name" TEXT,
    "status" "NewsletterStatus" NOT NULL DEFAULT 'PENDING',
    "source" "NewsletterSource" NOT NULL DEFAULT 'FOOTER',
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "userId" TEXT,
    "confirmedAt" TIMESTAMPTZ(3),
    "unsubscribedAt" TIMESTAMPTZ(3),
    "consentIpHash" TEXT,
    "consentUserAgent" TEXT,
    "consentSubjectId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "NewsletterSubscriber_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WindowBackupInterest" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "windowEnd" TIMESTAMPTZ(3) NOT NULL,
    "planKind" "AppointmentsType" NOT NULL,
    "planId" TEXT,
    "status" "BackupInterestStatus" NOT NULL DEFAULT 'WAITING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMPTZ(3),
    "bookedAt" TIMESTAMPTZ(3),

    CONSTRAINT "WindowBackupInterest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentWaitlist" (
    "id" TEXT NOT NULL,
    "appointmentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "planKind" "AppointmentsType" NOT NULL,
    "planId" TEXT NOT NULL,
    "status" "BackupInterestStatus" NOT NULL DEFAULT 'WAITING',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "notifiedAt" TIMESTAMPTZ(3),
    "bookedAt" TIMESTAMPTZ(3),

    CONSTRAINT "AppointmentWaitlist_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Appointment" (
    "cancellationPolicyId" TEXT,
    "id" TEXT NOT NULL,
    "appointmentType" "AppointmentsType" NOT NULL,
    "allocationIdempotencyKey" TEXT,
    "consultationId" TEXT,
    "subscriptionId" TEXT,
    "webinarId" TEXT,
    "classId" TEXT,
    "organizationId" TEXT,
    "deletedAt" TIMESTAMPTZ(3),
    "chatChannelEnsuredAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Appointment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentParticipant" (
    "id" TEXT NOT NULL,
    "appointmentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "ParticipantRole" NOT NULL,
    "status" "ParticipantStatus" NOT NULL DEFAULT 'HELD',
    "holdStartedAt" TIMESTAMPTZ(3),
    "paymentId" TEXT,
    "organizationId" TEXT,
    "refundWindowHours" INTEGER,
    "sessionsPurchased" INTEGER,
    "removedByUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AppointmentParticipant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BookingStatusHistory" (
    "id" TEXT NOT NULL,
    "appointmentId" TEXT,
    "entity" "BookingHistoryEntity" NOT NULL,
    "entityId" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "actorUserId" TEXT,
    "reason" TEXT,
    "organizationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BookingStatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CancellationPolicy" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "CancellationPolicyStatus" NOT NULL DEFAULT 'ACTIVE',
    "consultantInitiatedBps" INTEGER NOT NULL DEFAULT 10000,
    "policyText" TEXT,
    "publishedByUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMPTZ(3),

    CONSTRAINT "CancellationPolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CancellationPolicyTier" (
    "id" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "hoursBefore" INTEGER NOT NULL,
    "refundBps" INTEGER NOT NULL,

    CONSTRAINT "CancellationPolicyTier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RescheduleRequest" (
    "id" TEXT NOT NULL,
    "releasedSessions" JSONB,
    "originStatus" VARCHAR(32),
    "restoredAt" TIMESTAMPTZ(3),
    "appointmentId" TEXT NOT NULL,
    "initiatorRole" "RescheduleInitiatorRole" NOT NULL,
    "initiatedById" TEXT NOT NULL,
    "status" "RescheduleRequestStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "reason" TEXT,
    "releasedOccurrenceIds" TEXT[],
    "round" INTEGER NOT NULL DEFAULT 1,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "openForAppointmentId" TEXT,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolvedById" TEXT,
    "resolutionNote" TEXT,
    "organizationId" TEXT,
    "preferredTimeOfDay" "ReschedulePreferredTimeOfDay",
    "preferredDays" "ReschedulePreferredDays",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RescheduleRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RescheduleProposedTime" (
    "id" TEXT NOT NULL,
    "rescheduleRequestId" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "round" INTEGER NOT NULL DEFAULT 1,
    "proposedById" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RescheduleProposedTime_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentDocument" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "description" TEXT,
    "reviewStatus" "DocumentReviewStatus" NOT NULL DEFAULT 'PENDING',
    "reviewNotes" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "reviewedById" TEXT,
    "uploadedByRole" "DocumentUploadRole" NOT NULL DEFAULT 'CONSULTEE',
    "responseToDocumentId" TEXT,
    "rootDocumentId" TEXT,
    "versionNo" INTEGER NOT NULL DEFAULT 1,
    "appointmentId" TEXT NOT NULL,
    "isStorageMissing" BOOLEAN NOT NULL DEFAULT false,
    "deletedAt" TIMESTAMPTZ(3),
    "deletedById" TEXT,
    "removalRequestedAt" TIMESTAMPTZ(3),
    "removalReason" "DocumentRemovalReason",
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "AppointmentDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanMaterial" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "description" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,
    "consultationPlanId" TEXT,
    "subscriptionPlanId" TEXT,
    "webinarPlanId" TEXT,
    "classPlanId" TEXT,
    "sessionOrdinal" INTEGER,
    "classId" TEXT,
    "webinarId" TEXT,
    "isStorageMissing" BOOLEAN NOT NULL DEFAULT false,
    "organizationId" TEXT,
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlanMaterial_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlanFaq" (
    "id" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "consultationPlanId" TEXT,
    "subscriptionPlanId" TEXT,
    "webinarPlanId" TEXT,
    "classPlanId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PlanFaq_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AppointmentOccurrence" (
    "id" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "isTentative" BOOLEAN NOT NULL DEFAULT false,
    "completionStatus" "OccurrenceCompletionStatus" NOT NULL DEFAULT 'SCHEDULED',
    "completedAt" TIMESTAMPTZ(3),
    "appointmentId" TEXT NOT NULL,
    "consultantProfileId" TEXT,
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
    "id" TEXT NOT NULL,
    "streamCallId" TEXT NOT NULL,
    "platform" "Platform" NOT NULL DEFAULT 'STREAM',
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
    "maintenanceWindowId" TEXT,
    "appointmentOccurrenceId" TEXT NOT NULL,
    "organizationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Meeting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RecordingConsent" (
    "id" TEXT NOT NULL,
    "meetingId" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "meetingId" TEXT NOT NULL,
    "appointmentOccurrenceId" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT,
    "organizationId" TEXT,
    "visibility" "OrgPlanVisibility" NOT NULL DEFAULT 'PUBLIC',
    "title" TEXT NOT NULL,
    "subtitle" TEXT,
    "slug" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" "DigitalProductCategory" NOT NULL,
    "pricePaise" BIGINT NOT NULL,
    "status" "DigitalProductStatus" NOT NULL DEFAULT 'DRAFT',
    "coverImagePath" TEXT,
    "previewAssetId" TEXT,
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
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "lineageId" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "durationSeconds" INTEGER,
    "sectionId" TEXT,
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
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DigitalProductSection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductPriceChange" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "pricePaise" BIGINT NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductPriceChange_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductPurchase" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "gatewayOrderId" TEXT,
    "gatewayPaymentId" TEXT,
    "paymentId" TEXT,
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
    "id" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "streamed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductDownload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductReport" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMPTZ(3),

    CONSTRAINT "DigitalProductReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DigitalProductReview" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "buyerId" TEXT NOT NULL,
    "purchaseId" TEXT,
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
    "id" TEXT NOT NULL,
    "reviewId" TEXT NOT NULL,
    "revisionNo" INTEGER NOT NULL,
    "rating" SMALLINT NOT NULL,
    "body" TEXT,
    "supersededAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DigitalProductReviewRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Recording" (
    "id" TEXT NOT NULL,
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
    "uploadedById" TEXT,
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
    "meetingId" TEXT NOT NULL,
    "organizationId" TEXT,
    "removedAt" TIMESTAMPTZ(3),
    "removalReason" "RecordingRemovalReason",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Recording_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MultipartUpload" (
    "id" TEXT NOT NULL,
    "purpose" "MultipartUploadPurpose" NOT NULL,
    "status" "MultipartUploadStatus" NOT NULL DEFAULT 'OPEN',
    "storageKey" TEXT NOT NULL,
    "r2UploadId" TEXT NOT NULL,
    "sizeBytes" BIGINT NOT NULL,
    "partSizeBytes" INTEGER NOT NULL,
    "originalName" TEXT NOT NULL,
    "uploadedById" TEXT,
    "occurrenceId" TEXT,
    "recordingId" TEXT,
    "productAssetId" TEXT,
    "rejectReason" TEXT,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "contentFingerprint" TEXT,

    CONSTRAINT "MultipartUpload_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "originalAmount" BIGINT NOT NULL,
    "taxAmount" BIGINT NOT NULL DEFAULT 0,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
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
    "attributionReferralId" TEXT,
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
    "userId" TEXT NOT NULL,
    "appointmentId" TEXT,
    "discountCodeId" TEXT,
    "organizationId" TEXT,
    "hostOrganizationId" TEXT,
    "billingAccountId" TEXT,
    "billableToOrgInvoiceId" TEXT,
    "parentPaymentId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastReconciledAt" TIMESTAMPTZ(3),

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentLeg" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "source" "PaymentLegSource" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "sourceRef" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentLeg_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "reason" TEXT,
    "status" "RefundStatus" NOT NULL,
    "refundId" TEXT NOT NULL,
    "dedupeKey" TEXT,
    "paymentGateway" "PaymentGateway" NOT NULL,
    "metadata" JSONB,
    "endsSeat" BOOLEAN,
    "paymentId" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "gatewayPaymentId" TEXT NOT NULL,
    "gatewayOrderId" TEXT,
    "paymentId" TEXT,
    "reason" "ParkedCaptureReason" NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "refundedMinor" BIGINT NOT NULL DEFAULT 0,
    "status" "ParkedCaptureStatus" NOT NULL DEFAULT 'OPEN',
    "closedAt" TIMESTAMPTZ(3),
    "consoleAttempts" INTEGER NOT NULL DEFAULT 0,
    "claimOpsActionId" TEXT,
    "claimAmountMinor" BIGINT,
    "claimedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ParkedCapture_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParkedCaptureRefund" (
    "id" TEXT NOT NULL,
    "parkedCaptureId" TEXT NOT NULL,
    "gatewayRefundId" TEXT NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "status" "RefundStatus" NOT NULL,
    "opsActionId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ParkedCaptureRefund_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Dispute" (
    "id" TEXT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "deductedAmountPaise" BIGINT,
    "decidedAt" TIMESTAMPTZ(3),
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "reason" TEXT NOT NULL,
    "status" "DisputeStatus" NOT NULL,
    "disputeId" TEXT NOT NULL,
    "paymentGateway" "PaymentGateway" NOT NULL,
    "evidence" JSONB,
    "evidenceSubmittedAt" TIMESTAMPTZ(3),
    "dueBy" TIMESTAMPTZ(3),
    "isChargeRefundable" BOOLEAN NOT NULL DEFAULT true,
    "paymentId" TEXT NOT NULL,
    "assignedToUserId" TEXT,
    "internalNotes" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Dispute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantEarnings" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "payoutId" TEXT,
    "grossAmount" BIGINT NOT NULL,
    "platformFeePaise" BIGINT NOT NULL,
    "consultantSharePaise" BIGINT NOT NULL,
    "refundedShareAmount" BIGINT NOT NULL DEFAULT 0,
    "role" "EarningRole" NOT NULL DEFAULT 'OWNER',
    "shareBps" INTEGER NOT NULL DEFAULT 10000,
    "appointmentOccurrenceId" TEXT,
    "cycleOrdinal" INTEGER,
    "status" "EarningStatus" NOT NULL DEFAULT 'PENDING',
    "holdUntil" TIMESTAMPTZ(3),
    "paidAt" TIMESTAMPTZ(3),
    "preDisputeStatus" "EarningStatus",
    "releasedFromPayoutId" TEXT,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsultantEarnings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EarningsHold" (
    "id" TEXT NOT NULL,
    "consultantEarningsId" TEXT,
    "organizationEarningsId" TEXT,
    "reason" "EarningsHoldReason" NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "placedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMPTZ(3),
    "releasedById" TEXT,
    "note" TEXT,

    CONSTRAINT "EarningsHold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantPayout" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "provider" "PaymentGateway" NOT NULL,
    "providerPayoutId" TEXT,
    "amount" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "status" "PayoutStatus" NOT NULL DEFAULT 'PENDING',
    "method" "PayoutMethod" NOT NULL,
    "batchId" TEXT,
    "isInstant" BOOLEAN NOT NULL DEFAULT false,
    "tdsDeducted" BIGINT NOT NULL DEFAULT 0,
    "netAmount" BIGINT,
    "tdsRateAppliedBps" INTEGER,
    "tdsFinancialYear" TEXT,
    "tdsDeductedAt" TIMESTAMPTZ(3),
    "needsReconciliationAt" TIMESTAMPTZ(3),
    "debitAccountHash" TEXT,
    "sentFundAccountId" TEXT,
    "tdsCatchUpFy" TEXT,
    "tdsCarryPaise" BIGINT NOT NULL DEFAULT 0,
    "tdsCreditPaise" BIGINT NOT NULL DEFAULT 0,
    "mustPayByDate" TIMESTAMPTZ(3),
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
    "payoutAccountId" TEXT,

    CONSTRAINT "ConsultantPayout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PayoutAccount" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "provider" "PaymentGateway" NOT NULL,
    "accountType" "PayoutAccountType" NOT NULL DEFAULT 'BANK_ACCOUNT',
    "accountHolderName" TEXT,
    "bankName" TEXT,
    "accountNumberLast4" TEXT,
    "ifscCode" VARCHAR(11),
    "upiId" TEXT,
    "razorpayContactId" TEXT,
    "razorpayFundAccId" TEXT,
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "payoutsAllowedAfter" TIMESTAMPTZ(3),
    "payoutsFrozenAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PayoutAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantTaxInfo" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "panEncrypted" BYTEA,
    "panLast4" VARCHAR(4),
    "panVerified" BOOLEAN NOT NULL DEFAULT false,
    "gstin" VARCHAR(15),
    "gstinVerified" BOOLEAN NOT NULL DEFAULT false,
    "country" VARCHAR(2) NOT NULL DEFAULT 'IN',
    "isIndianResident" BOOLEAN NOT NULL DEFAULT true,
    "taxEntityType" "TaxEntityType",
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsultantTaxInfo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TDSRecord" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT,
    "organizationId" TEXT,
    "financialYear" TEXT NOT NULL,
    "quarter" INTEGER NOT NULL,
    "cumulativeAmountCredited" BIGINT NOT NULL,
    "tdsDeducted" BIGINT NOT NULL,
    "tdsRateBps" INTEGER NOT NULL,
    "tdsSection" TEXT,
    "payoutId" TEXT,
    "orgPayoutId" TEXT,
    "earningsId" TEXT,
    "isReversal" BOOLEAN NOT NULL DEFAULT false,
    "reportedInForm26Q" BOOLEAN NOT NULL DEFAULT false,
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
    "id" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "creditNoteNumber" VARCHAR(16) NOT NULL,
    "fiscalYear" INTEGER NOT NULL DEFAULT 0,
    "organizationId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "refundId" TEXT,
    "gatewayRefundId" TEXT,
    "disputeId" TEXT,
    "overageEventId" TEXT,
    "voidedInvoiceId" TEXT,
    "reason" TEXT,
    "isCommercial" BOOLEAN NOT NULL DEFAULT false,
    "docType" "CreditNoteDocType" NOT NULL DEFAULT 'CRN',
    "subtotalPaise" BIGINT NOT NULL,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL,
    "status" "CreditNoteStatus" NOT NULL DEFAULT 'DRAFT',
    "issuedAt" TIMESTAMPTZ(3),
    "irn" VARCHAR(64),
    "ackNumber" TEXT,
    "ackDate" TIMESTAMPTZ(3),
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
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT,
    "organizationId" TEXT,
    "tdsRecordId" TEXT,
    "payoutId" TEXT,
    "orgPayoutId" TEXT,
    "refundId" TEXT,
    "financialYear" TEXT NOT NULL,
    "quarter" INTEGER NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" TEXT,
    "reportedInForm26Q" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TdsAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IdempotencyRecord" (
    "id" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseBody" JSONB,
    "responseStatus" INTEGER,
    "completedAt" TIMESTAMPTZ(3),
    "lockedUntil" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IdempotencyRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEvent" (
    "id" TEXT NOT NULL,
    "provider" "WebhookProvider" NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signature" TEXT,
    "processed" BOOLEAN NOT NULL DEFAULT false,
    "processedAt" TIMESTAMPTZ(3),
    "error" TEXT,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedAt" TIMESTAMPTZ(3),
    "deferCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DiscountCode" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "discountType" "DiscountType" NOT NULL,
    "percentBps" INTEGER,
    "amountPaise" BIGINT,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "expiresAt" TIMESTAMPTZ(3),
    "maxUses" INTEGER,
    "currentUses" INTEGER NOT NULL DEFAULT 0,
    "maxDiscount" BIGINT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "DiscountCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCode" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "customCode" TEXT,
    "totalReferrals" INTEGER NOT NULL DEFAULT 0,
    "successfulReferrals" INTEGER NOT NULL DEFAULT 0,
    "totalEarned" BIGINT NOT NULL DEFAULT 0,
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
    "id" TEXT NOT NULL,
    "referralCodeId" TEXT NOT NULL,
    "referredUserId" TEXT NOT NULL,
    "status" "ReferralStatus" NOT NULL DEFAULT 'SIGNED_UP',
    "referrerRewardAmount" BIGINT,
    "refereeRewardAmount" BIGINT,
    "signedUpAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "qualifiedAt" TIMESTAMPTZ(3),
    "qualifyingAction" "ReferralQualifyingAction",
    "qualifyingPaymentId" TEXT,
    "qualifyingOccurrenceId" TEXT,
    "voidReason" TEXT,
    "vestedAt" TIMESTAMPTZ(3),
    "configVersion" INTEGER,
    "ipHash" VARCHAR(64),
    "userAgent" VARCHAR(256),
    "heldAt" TIMESTAMPTZ(3),
    "heldReason" TEXT,
    "reviewReleasedAt" TIMESTAMPTZ(3),
    "organizationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Referral_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCredit" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "source" "CreditSource" NOT NULL,
    "referralId" TEXT,
    "usedAmount" BIGINT NOT NULL DEFAULT 0,
    "remainingAmount" BIGINT NOT NULL,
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
    "sourceCreditId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCredit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCreditUsage" (
    "id" TEXT NOT NULL,
    "creditId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "originalAmount" BIGINT NOT NULL,
    "restoredAmount" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCreditUsage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralProgramConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "paused" BOOLEAN NOT NULL DEFAULT false,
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
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "buyerUserId" TEXT NOT NULL,
    "source" "PaymentAttributionSource" NOT NULL,
    "firstPaymentId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExpertCustomerRelationship_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformFeeSchedule" (
    "id" TEXT NOT NULL,
    "marketplaceBps" INTEGER NOT NULL,
    "ownLinkBps" INTEGER NOT NULL,
    "effectiveFrom" TIMESTAMPTZ(3) NOT NULL,
    "makerUserId" TEXT NOT NULL,
    "checkerUserId" TEXT,
    "approvedAt" TIMESTAMPTZ(3),
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformFeeSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantFeeWaiver" (
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "reason" "ConsultantFeeWaiverReason" NOT NULL,
    "sessionsRemaining" INTEGER NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "referralId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsultantFeeWaiver_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformPricingConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "minTrialPriceInPaise" BIGINT NOT NULL DEFAULT 0,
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
    "id" TEXT NOT NULL,
    "consultantProfileId" TEXT NOT NULL,
    "collaboratorType" "CollaboratorType" NOT NULL,
    "webinarPlanId" TEXT,
    "classPlanId" TEXT,
    "role" "CollaboratorRole" NOT NULL,
    "tier" "CollaboratorTier" NOT NULL,
    "revenueShareBps" INTEGER NOT NULL,
    "status" "CollaboratorStatus" NOT NULL DEFAULT 'PENDING',
    "invitedById" TEXT,
    "acceptedAt" TIMESTAMPTZ(3),
    "endedAt" TIMESTAMPTZ(3),
    "endedByUserId" TEXT,
    "respondedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Collaborator_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModerationReport" (
    "id" TEXT NOT NULL,
    "type" "ModerationReportType" NOT NULL,
    "status" "ModerationReportStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT NOT NULL,
    "description" TEXT,
    "reportCount" INTEGER NOT NULL DEFAULT 1,
    "contentText" TEXT,
    "contentUrl" TEXT,
    "reportedById" TEXT NOT NULL,
    "targetUserId" TEXT NOT NULL,
    "organizationId" TEXT,
    "reviewId" TEXT,
    "streamMessageId" TEXT,
    "streamChannelCid" TEXT,
    "assignedToId" TEXT,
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
    "id" TEXT NOT NULL,
    "actionType" "ModerationActionType" NOT NULL,
    "notes" TEXT,
    "reportId" TEXT,
    "reviewId" TEXT,
    "feedbackId" TEXT,
    "takenById" TEXT,
    "sideEffects" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModerationAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsultantProfileVerification" (
    "id" TEXT NOT NULL,
    "status" "ProfileVerificationStatus" NOT NULL DEFAULT 'PENDING',
    "consultantProfileId" TEXT NOT NULL,
    "submittedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "reviewedById" TEXT,
    "reviewNotes" TEXT,
    "rejectionReason" TEXT,
    "feedbackDetails" TEXT,
    "reminderSentAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ConsultantProfileVerification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProfileVerificationDocument" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "mimeType" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "description" TEXT,
    "isValid" BOOLEAN,
    "staffFeedback" TEXT,
    "issue" "VerificationDocumentIssue",
    "verificationId" TEXT,
    "linkedAt" TIMESTAMPTZ(3),
    "uploadedByUserId" TEXT,
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProfileVerificationDocument_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SystemJobExecution" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "jobName" TEXT NOT NULL,
    "status" "SystemJobStatus" NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMPTZ(3),
    "trigger" "JobTrigger" NOT NULL,
    "triggeredByUserId" TEXT,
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
    "id" TEXT NOT NULL,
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
    "runId" TEXT,
    "idempotencyKey" TEXT,

    CONSTRAINT "AdminRunRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "announcements" (
    "id" TEXT NOT NULL,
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

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_windows" (
    "id" TEXT NOT NULL,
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
    "organizationId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "maintenance_windows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MaintenanceRemediation" (
    "id" TEXT NOT NULL,
    "windowId" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "remediationId" TEXT NOT NULL,
    "appointmentId" TEXT NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,

    CONSTRAINT "MaintenanceRemediationItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformIncident" (
    "id" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "declaredByUserId" TEXT,
    "enumeratedAt" TIMESTAMPTZ(3),
    "reportedAt" TIMESTAMPTZ(3),
    "settledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PlatformIncident_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IncidentRemedy" (
    "id" TEXT NOT NULL,
    "incidentId" TEXT NOT NULL,
    "occurrenceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "paymentId" TEXT,
    "kind" "IncidentRemedyKind" NOT NULL,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "doneAt" TIMESTAMPTZ(3),
    "notifiedAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "rebookedOccurrenceId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "IncidentRemedy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ssoProvider" (
    "id" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "oidcConfig" TEXT,
    "samlConfig" TEXT,
    "userId" TEXT,
    "providerId" TEXT NOT NULL,
    "organizationId" TEXT,
    "domain" TEXT NOT NULL,
    "domainVerified" BOOLEAN NOT NULL DEFAULT false,
    "provenAt" TIMESTAMPTZ(3),
    "provenByUserId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ssoProvider_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WebhookEndpoint" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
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
CREATE TABLE "OutboundWebhookDelivery" (
    "id" TEXT NOT NULL,
    "webhookEndpointId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signature" TEXT,
    "status" "DeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "httpStatusCode" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "deliveredAt" TIMESTAMPTZ(3),

    CONSTRAINT "OutboundWebhookDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FailedEmail" (
    "id" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "fromAddress" TEXT,
    "replyTo" TEXT,
    "subject" TEXT NOT NULL,
    "htmlBody" TEXT NOT NULL,
    "textBody" TEXT,
    "emailType" TEXT NOT NULL,
    "status" "EmailDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "resendId" TEXT,
    "entityRef" TEXT,
    "deliveryUserId" TEXT,
    "deliveryCategory" "NotificationCategory",
    "firstAttemptAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "FailedEmail_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FailedEmailBatch" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "emailType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "EmailDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    "firstAttemptAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "FailedEmailBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NotificationOutbox" (
    "id" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "kind" "NotificationOutboxKind" NOT NULL,
    "recipients" TEXT[],
    "payload" JSONB NOT NULL,
    "transactionId" TEXT NOT NULL,
    "entityRef" TEXT,
    "notBefore" TIMESTAMPTZ(3),
    "status" "EmailDeliveryStatus" NOT NULL DEFAULT 'PENDING',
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
    "id" TEXT NOT NULL,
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
    "sourceEventId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailSuppression_pkey" PRIMARY KEY ("email")
);

-- CreateTable
CREATE TABLE "passkey" (
    "id" TEXT NOT NULL,
    "name" TEXT,
    "publicKey" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "credentialID" TEXT NOT NULL,
    "counter" INTEGER NOT NULL,
    "deviceType" TEXT NOT NULL,
    "backedUp" BOOLEAN NOT NULL,
    "transports" TEXT,
    "aaguid" TEXT,
    "createdAt" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "passkey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "twoFactor" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "backupCodes" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT true,
    "failedVerificationCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMPTZ(3),

    CONSTRAINT "twoFactor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ErasureRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "requestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "status" "ErasureStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "processedByAdminId" TEXT,
    "notes" TEXT,

    CONSTRAINT "ErasureRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StreamRevocationRetry" (
    "id" TEXT NOT NULL,
    "kind" "StreamRevocationKind" NOT NULL DEFAULT 'ERASURE_REVOKE',
    "erasureRequestId" TEXT,
    "userId" TEXT,
    "counterpartUserId" TEXT,
    "planType" "CollaboratorType",
    "planId" TEXT NOT NULL,
    "status" "RetryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "completedAt" TIMESTAMPTZ(3),
    "resumeAfter" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "StreamRevocationRetry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorErasureRetry" (
    "id" TEXT NOT NULL,
    "erasureRequestId" TEXT NOT NULL,
    "vendor" "ErasureVendor" NOT NULL,
    "vendorRef" TEXT NOT NULL,
    "payload" JSONB,
    "status" "RetryStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "VendorErasureRetry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrgDataExportJob" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "requestedByMembershipId" TEXT NOT NULL,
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
    "exportJobId" TEXT NOT NULL,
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
    "organizationId" TEXT NOT NULL,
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
    "id" TEXT NOT NULL,
    "programAssignmentId" TEXT NOT NULL,
    "bookingUtilizationId" TEXT NOT NULL,
    "batchKey" TEXT,
    "overageBehavior" "OverageBehavior" NOT NULL,
    "basePaise" BIGINT NOT NULL DEFAULT 0,
    "surchargePaise" BIGINT NOT NULL DEFAULT 0,
    "marginalPaise" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL DEFAULT 'INR',
    "chargeStatus" "OverageChargeStatus" NOT NULL DEFAULT 'PENDING',
    "paymentId" TEXT,
    "invoiceLineItemId" TEXT,
    "settledAt" TIMESTAMPTZ(3),
    "reversedAt" TIMESTAMPTZ(3),
    "chargeFailureReason" VARCHAR(500),
    "chargeTimedOutAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OverageEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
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
CREATE TABLE "_ExpertProfileToSubDomain" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_ExpertProfileToSubDomain_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_ExpertProfileToTag" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_ExpertProfileToTag_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToConsultationPlan" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_TopicToConsultationPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToMentorshipPlan" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_TopicToMentorshipPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToClassPlan" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_TopicToClassPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateTable
CREATE TABLE "_TopicToWebinarPlan" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_TopicToWebinarPlan_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "users_razorpayCustomerId_key" ON "users"("razorpayCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "users_pseudonymousId_key" ON "users"("pseudonymousId");

-- CreateIndex
CREATE INDEX "users_role_idx" ON "users"("role");

-- CreateIndex
CREATE INDEX "users_erasedAt_idx" ON "users"("erasedAt");

-- CreateIndex
CREATE UNIQUE INDEX "onboarding_drafts_userId_key" ON "onboarding_drafts"("userId");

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
CREATE INDEX "AppointmentFeedback_organizationId_raterRole_consultantProf_idx" ON "AppointmentFeedback"("organizationId", "raterRole", "consultantProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "cookie_preferences_userId_key" ON "cookie_preferences"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "cookie_preferences_sessionId_key" ON "cookie_preferences"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "notification_preferences_userId_key" ON "notification_preferences"("userId");

-- CreateIndex
CREATE INDEX "accounts_userId_idx" ON "accounts"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "accounts_providerId_accountId_key" ON "accounts"("providerId", "accountId");

-- CreateIndex
CREATE UNIQUE INDEX "sessions_token_key" ON "sessions"("token");

-- CreateIndex
CREATE INDEX "sessions_userId_createdAt_idx" ON "sessions"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "sessions_expiresAt_idx" ON "sessions"("expiresAt");

-- CreateIndex
CREATE INDEX "verifications_identifier_idx" ON "verifications"("identifier");

-- CreateIndex
CREATE INDEX "verifications_expiresAt_idx" ON "verifications"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "session_access_logs_sessionId_key" ON "session_access_logs"("sessionId");

-- CreateIndex
CREATE INDEX "session_access_logs_endedAt_startedAt_idx" ON "session_access_logs"("endedAt", "startedAt");

-- CreateIndex
CREATE INDEX "session_access_logs_userId_startedAt_idx" ON "session_access_logs"("userId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "organizations_billingAccountId_key" ON "organizations"("billingAccountId");

-- CreateIndex
CREATE INDEX "organizations_status_idx" ON "organizations"("status");

-- CreateIndex
CREATE INDEX "organizations_canSponsor_canHost_idx" ON "organizations"("canSponsor", "canHost");

-- CreateIndex
CREATE INDEX "organizations_kind_idx" ON "organizations"("kind");

-- CreateIndex
CREATE INDEX "organizations_canHost_isPublic_status_idx" ON "organizations"("canHost", "isPublic", "status");

-- CreateIndex
CREATE INDEX "organizations_isPublic_status_idx" ON "organizations"("isPublic", "status");

-- CreateIndex
CREATE INDEX "organizations_dataResidencyRegion_idx" ON "organizations"("dataResidencyRegion");

-- CreateIndex
CREATE INDEX "organizations_lastAccrualRollupAt_id_idx" ON "organizations"("lastAccrualRollupAt", "id");

-- CreateIndex
CREATE INDEX "invitations_email_idx" ON "invitations"("email");

-- CreateIndex
CREATE INDEX "invitations_organizationId_status_idx" ON "invitations"("organizationId", "status");

-- CreateIndex
CREATE INDEX "invitations_organizationId_email_status_idx" ON "invitations"("organizationId", "email", "status");

-- CreateIndex
CREATE INDEX "invitations_inviterId_idx" ON "invitations"("inviterId");

-- CreateIndex
CREATE INDEX "invitations_userId_idx" ON "invitations"("userId");

-- CreateIndex
CREATE INDEX "Membership_organizationId_role_status_idx" ON "Membership"("organizationId", "role", "status");

-- CreateIndex
CREATE INDEX "Membership_organizationId_persona_status_idx" ON "Membership"("organizationId", "persona", "status");

-- CreateIndex
CREATE INDEX "Membership_userId_status_idx" ON "Membership"("userId", "status");

-- CreateIndex
CREATE INDEX "Membership_consulteeProfileId_idx" ON "Membership"("consulteeProfileId");

-- CreateIndex
CREATE INDEX "Membership_consultantProfileId_idx" ON "Membership"("consultantProfileId");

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
CREATE INDEX "BillingSubscription_nextInvoiceDate_idx" ON "BillingSubscription"("nextInvoiceDate");

-- CreateIndex
CREATE INDEX "BillingSubscription_currentCycleEnd_idx" ON "BillingSubscription"("currentCycleEnd");

-- CreateIndex
CREATE UNIQUE INDEX "WalletTopUp_providerOrderId_key" ON "WalletTopUp"("providerOrderId");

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
CREATE INDEX "ProgramConsultantAllowlist_consultantProfileId_idx" ON "ProgramConsultantAllowlist"("consultantProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "ProgramConsultantAllowlist_programId_consultantProfileId_key" ON "ProgramConsultantAllowlist"("programId", "consultantProfileId");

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
CREATE INDEX "OrganizationEarnings_consultantProfileId_idx" ON "OrganizationEarnings"("consultantProfileId");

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
CREATE INDEX "org_domain_claims_domain_idx" ON "org_domain_claims"("domain");

-- CreateIndex
CREATE UNIQUE INDEX "org_domain_claims_organizationId_domain_key" ON "org_domain_claims"("organizationId", "domain");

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
CREATE UNIQUE INDEX "LedgerAccount_organizationId_consultantProfileId_kind_curre_key" ON "LedgerAccount"("organizationId", "consultantProfileId", "kind", "currency");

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
CREATE INDEX "ledger_reconciliation_reports_runAt_idx" ON "ledger_reconciliation_reports"("runAt");

-- CreateIndex
CREATE INDEX "ledger_reconciliation_reports_ok_runAt_idx" ON "ledger_reconciliation_reports"("ok", "runAt");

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
CREATE UNIQUE INDEX "ConsultantProfile_userId_key" ON "ConsultantProfile"("userId");

-- CreateIndex
CREATE INDEX "ConsultantProfile_domainId_idx" ON "ConsultantProfile"("domainId");

-- CreateIndex
CREATE INDEX "ConsultantProfile_isVerified_idx" ON "ConsultantProfile"("isVerified");

-- CreateIndex
CREATE INDEX "ConsultantProfile_isIndependent_idx" ON "ConsultantProfile"("isIndependent");

-- CreateIndex
CREATE INDEX "ConsultantProfile_verificationStatus_isIndependent_idx" ON "ConsultantProfile"("verificationStatus", "isIndependent");

-- CreateIndex
CREATE INDEX "ConsultantProfile_publishedRatingOneToOne_idx" ON "ConsultantProfile"("publishedRatingOneToOne");

-- CreateIndex
CREATE INDEX "ConsultantProfile_publishedRatingGroup_idx" ON "ConsultantProfile"("publishedRatingGroup");

-- CreateIndex
CREATE UNIQUE INDEX "Domain_name_key" ON "Domain"("name");

-- CreateIndex
CREATE INDEX "SubDomain_domainId_idx" ON "SubDomain"("domainId");

-- CreateIndex
CREATE UNIQUE INDEX "SubDomain_name_domainId_key" ON "SubDomain"("name", "domainId");

-- CreateIndex
CREATE INDEX "Tag_domainId_idx" ON "Tag"("domainId");

-- CreateIndex
CREATE UNIQUE INDEX "Tag_name_domainId_key" ON "Tag"("name", "domainId");

-- CreateIndex
CREATE INDEX "ConsultantReview_consultantProfileId_consulteeProfileId_idx" ON "ConsultantReview"("consultantProfileId", "consulteeProfileId");

-- CreateIndex
CREATE INDEX "ConsultantReview_consultantProfileId_deletedAt_ratingUnitId_idx" ON "ConsultantReview"("consultantProfileId", "deletedAt", "ratingUnitId");

-- CreateIndex
CREATE INDEX "ConsultantReview_appointmentId_idx" ON "ConsultantReview"("appointmentId");

-- CreateIndex
CREATE INDEX "ConsultantReview_consulteeProfileId_idx" ON "ConsultantReview"("consulteeProfileId");

-- CreateIndex
CREATE INDEX "ConsultantReviewRevision_reviewId_supersededAt_idx" ON "ConsultantReviewRevision"("reviewId", "supersededAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultantReviewRevision_reviewId_revisionNo_key" ON "ConsultantReviewRevision"("reviewId", "revisionNo");

-- CreateIndex
CREATE UNIQUE INDEX "ConsulteeProfile_userId_key" ON "ConsulteeProfile"("userId");

-- CreateIndex
CREATE INDEX "ConsulteeProfile_careerStage_idx" ON "ConsulteeProfile"("careerStage");

-- CreateIndex
CREATE UNIQUE INDEX "StaffProfile_userId_key" ON "StaffProfile"("userId");

-- CreateIndex
CREATE INDEX "StaffProfile_department_idx" ON "StaffProfile"("department");

-- CreateIndex
CREATE UNIQUE INDEX "AdminProfile_userId_key" ON "AdminProfile"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "org_workspace_profiles_userId_key" ON "org_workspace_profiles"("userId");

-- CreateIndex
CREATE INDEX "org_workspace_profiles_defaultLandingOrganizationId_idx" ON "org_workspace_profiles"("defaultLandingOrganizationId");

-- CreateIndex
CREATE INDEX "system_events_organizationId_createdAt_idx" ON "system_events"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "system_events_category_createdAt_idx" ON "system_events"("category", "createdAt");

-- CreateIndex
CREATE INDEX "system_events_severity_createdAt_idx" ON "system_events"("severity", "createdAt");

-- CreateIndex
CREATE INDEX "system_events_correlationId_idx" ON "system_events"("correlationId");

-- CreateIndex
CREATE INDEX "ops_action_logs_targetKind_targetId_idx" ON "ops_action_logs"("targetKind", "targetId");

-- CreateIndex
CREATE INDEX "ops_action_logs_actorUserId_createdAt_idx" ON "ops_action_logs"("actorUserId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ops_action_proposals_executedOpsActionLogId_key" ON "ops_action_proposals"("executedOpsActionLogId");

-- CreateIndex
CREATE INDEX "ops_action_proposals_status_createdAt_idx" ON "ops_action_proposals"("status", "createdAt");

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
CREATE INDEX "Achievement_consultantProfileId_idx" ON "Achievement"("consultantProfileId");

-- CreateIndex
CREATE INDEX "AvailabilityWindowWeekly_consultantProfileId_idx" ON "AvailabilityWindowWeekly"("consultantProfileId");

-- CreateIndex
CREATE INDEX "AvailabilityWindowCustom_consultantProfileId_startsAt_endsA_idx" ON "AvailabilityWindowCustom"("consultantProfileId", "startsAt", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultationPlan_slug_key" ON "ConsultationPlan"("slug");

-- CreateIndex
CREATE INDEX "ConsultationPlan_organizationId_idx" ON "ConsultationPlan"("organizationId");

-- CreateIndex
CREATE INDEX "ConsultationPlan_visibility_organizationId_idx" ON "ConsultationPlan"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "ConsultationPlan_consultantProfileId_idx" ON "ConsultationPlan"("consultantProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "Consultation_requestIdempotencyKey_key" ON "Consultation"("requestIdempotencyKey");

-- CreateIndex
CREATE INDEX "Consultation_consultationPlanId_requestStatus_requestedAt_idx" ON "Consultation"("consultationPlanId", "requestStatus", "requestedAt");

-- CreateIndex
CREATE INDEX "Consultation_requestedById_requestStatus_idx" ON "Consultation"("requestedById", "requestStatus");

-- CreateIndex
CREATE INDEX "Consultation_requestedAt_idx" ON "Consultation"("requestedAt");

-- CreateIndex
CREATE INDEX "Consultation_cancelledAt_idx" ON "Consultation"("cancelledAt");

-- CreateIndex
CREATE INDEX "Consultation_requestStatus_requestedAt_idx" ON "Consultation"("requestStatus", "requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPlan_slug_key" ON "SubscriptionPlan"("slug");

-- CreateIndex
CREATE INDEX "SubscriptionPlan_organizationId_idx" ON "SubscriptionPlan"("organizationId");

-- CreateIndex
CREATE INDEX "SubscriptionPlan_visibility_organizationId_idx" ON "SubscriptionPlan"("visibility", "organizationId");

-- CreateIndex
CREATE INDEX "SubscriptionPlan_consultantProfileId_idx" ON "SubscriptionPlan"("consultantProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_renewedFromSubscriptionId_key" ON "Subscription"("renewedFromSubscriptionId");

-- CreateIndex
CREATE INDEX "Subscription_subscriptionPlanId_requestStatus_requestedAt_idx" ON "Subscription"("subscriptionPlanId", "requestStatus", "requestedAt");

-- CreateIndex
CREATE INDEX "Subscription_schedulingPeriodStartsAt_schedulingPeriodEndsA_idx" ON "Subscription"("schedulingPeriodStartsAt", "schedulingPeriodEndsAt");

-- CreateIndex
CREATE INDEX "Subscription_requestedById_requestStatus_idx" ON "Subscription"("requestedById", "requestStatus");

-- CreateIndex
CREATE INDEX "Subscription_requestedAt_idx" ON "Subscription"("requestedAt");

-- CreateIndex
CREATE INDEX "Subscription_cancelledAt_idx" ON "Subscription"("cancelledAt");

-- CreateIndex
CREATE INDEX "Subscription_requestStatus_requestedAt_idx" ON "Subscription"("requestStatus", "requestedAt");

-- CreateIndex
CREATE INDEX "Subscription_requestStatus_planEndsAt_idx" ON "Subscription"("requestStatus", "planEndsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Trial_appointmentId_key" ON "Trial"("appointmentId");

-- CreateIndex
CREATE UNIQUE INDEX "Trial_paymentId_key" ON "Trial"("paymentId");

-- CreateIndex
CREATE UNIQUE INDEX "Trial_convertedToSubscriptionId_key" ON "Trial"("convertedToSubscriptionId");

-- CreateIndex
CREATE INDEX "Trial_consulteeProfileId_consultantProfileId_idx" ON "Trial"("consulteeProfileId", "consultantProfileId");

-- CreateIndex
CREATE INDEX "Trial_subscriptionPlanId_idx" ON "Trial"("subscriptionPlanId");

-- CreateIndex
CREATE INDEX "Trial_organizationId_idx" ON "Trial"("organizationId");

-- CreateIndex
CREATE INDEX "Trial_status_paymentDueAt_idx" ON "Trial"("status", "paymentDueAt");

-- CreateIndex
CREATE INDEX "Trial_consultantProfileId_status_requestedAt_idx" ON "Trial"("consultantProfileId", "status", "requestedAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebinarPlan_slug_key" ON "WebinarPlan"("slug");

-- CreateIndex
CREATE INDEX "WebinarPlan_consultantProfileId_idx" ON "WebinarPlan"("consultantProfileId");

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
CREATE INDEX "ClassPlan_consultantProfileId_idx" ON "ClassPlan"("consultantProfileId");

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
CREATE INDEX "SubscriptionContent_subscriptionPlanId_order_idx" ON "SubscriptionContent"("subscriptionPlanId", "order");

-- CreateIndex
CREATE UNIQUE INDEX "Topic_name_key" ON "Topic"("name");

-- CreateIndex
CREATE UNIQUE INDEX "NewsletterSubscriber_email_key" ON "NewsletterSubscriber"("email");

-- CreateIndex
CREATE INDEX "NewsletterSubscriber_status_createdAt_idx" ON "NewsletterSubscriber"("status", "createdAt");

-- CreateIndex
CREATE INDEX "NewsletterSubscriber_source_idx" ON "NewsletterSubscriber"("source");

-- CreateIndex
CREATE INDEX "NewsletterSubscriber_userId_idx" ON "NewsletterSubscriber"("userId");

-- CreateIndex
CREATE INDEX "WindowBackupInterest_consultantProfileId_windowStart_status_idx" ON "WindowBackupInterest"("consultantProfileId", "windowStart", "status");

-- CreateIndex
CREATE INDEX "WindowBackupInterest_userId_status_idx" ON "WindowBackupInterest"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WindowBackupInterest_consultantProfileId_userId_windowStart_key" ON "WindowBackupInterest"("consultantProfileId", "userId", "windowStart");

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
CREATE UNIQUE INDEX "Appointment_subscriptionId_key" ON "Appointment"("subscriptionId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_webinarId_key" ON "Appointment"("webinarId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_classId_key" ON "Appointment"("classId");

-- CreateIndex
CREATE INDEX "Appointment_organizationId_createdAt_idx" ON "Appointment"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "Appointment_organizationId_deletedAt_createdAt_idx" ON "Appointment"("organizationId", "deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "Appointment_subscriptionId_organizationId_idx" ON "Appointment"("subscriptionId", "organizationId");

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
CREATE INDEX "PlanMaterial_subscriptionPlanId_idx" ON "PlanMaterial"("subscriptionPlanId");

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
CREATE INDEX "PlanFaq_subscriptionPlanId_order_idx" ON "PlanFaq"("subscriptionPlanId", "order");

-- CreateIndex
CREATE INDEX "PlanFaq_webinarPlanId_order_idx" ON "PlanFaq"("webinarPlanId", "order");

-- CreateIndex
CREATE INDEX "PlanFaq_classPlanId_order_idx" ON "PlanFaq"("classPlanId", "order");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_appointmentId_idx" ON "AppointmentOccurrence"("appointmentId");

-- CreateIndex
CREATE INDEX "AppointmentOccurrence_consultantProfileId_startsAt_endsAt_idx" ON "AppointmentOccurrence"("consultantProfileId", "startsAt", "endsAt");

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
CREATE INDEX "DigitalProduct_consultantProfileId_status_idx" ON "DigitalProduct"("consultantProfileId", "status");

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
CREATE INDEX "Dispute_dueBy_idx" ON "Dispute"("dueBy");

-- CreateIndex
CREATE INDEX "Dispute_paymentId_status_idx" ON "Dispute"("paymentId", "status");

-- CreateIndex
CREATE INDEX "Dispute_assignedToUserId_idx" ON "Dispute"("assignedToUserId");

-- CreateIndex
CREATE INDEX "Dispute_createdAt_idx" ON "Dispute"("createdAt");

-- CreateIndex
CREATE INDEX "ConsultantEarnings_consultantProfileId_status_idx" ON "ConsultantEarnings"("consultantProfileId", "status");

-- CreateIndex
CREATE INDEX "ConsultantEarnings_status_holdUntil_idx" ON "ConsultantEarnings"("status", "holdUntil");

-- CreateIndex
CREATE INDEX "ConsultantEarnings_payoutId_idx" ON "ConsultantEarnings"("payoutId");

-- CreateIndex
CREATE INDEX "ConsultantEarnings_paymentId_idx" ON "ConsultantEarnings"("paymentId");

-- CreateIndex
CREATE INDEX "EarningsHold_consultantEarningsId_releasedAt_idx" ON "EarningsHold"("consultantEarningsId", "releasedAt");

-- CreateIndex
CREATE INDEX "EarningsHold_organizationEarningsId_releasedAt_idx" ON "EarningsHold"("organizationEarningsId", "releasedAt");

-- CreateIndex
CREATE INDEX "EarningsHold_reason_sourceRef_idx" ON "EarningsHold"("reason", "sourceRef");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultantPayout_providerPayoutId_key" ON "ConsultantPayout"("providerPayoutId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultantPayout_idempotencyKey_key" ON "ConsultantPayout"("idempotencyKey");

-- CreateIndex
CREATE INDEX "ConsultantPayout_consultantProfileId_status_idx" ON "ConsultantPayout"("consultantProfileId", "status");

-- CreateIndex
CREATE INDEX "ConsultantPayout_batchId_idx" ON "ConsultantPayout"("batchId");

-- CreateIndex
CREATE INDEX "ConsultantPayout_status_idx" ON "ConsultantPayout"("status");

-- CreateIndex
CREATE INDEX "ConsultantPayout_createdAt_idx" ON "ConsultantPayout"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PayoutAccount_razorpayFundAccId_key" ON "PayoutAccount"("razorpayFundAccId");

-- CreateIndex
CREATE INDEX "PayoutAccount_consultantProfileId_idx" ON "PayoutAccount"("consultantProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultantTaxInfo_consultantProfileId_key" ON "ConsultantTaxInfo"("consultantProfileId");

-- CreateIndex
CREATE INDEX "TDSRecord_financialYear_quarter_idx" ON "TDSRecord"("financialYear", "quarter");

-- CreateIndex
CREATE INDEX "TDSRecord_reportedInForm26Q_idx" ON "TDSRecord"("reportedInForm26Q");

-- CreateIndex
CREATE INDEX "TDSRecord_payoutId_idx" ON "TDSRecord"("payoutId");

-- CreateIndex
CREATE INDEX "TDSRecord_orgPayoutId_idx" ON "TDSRecord"("orgPayoutId");

-- CreateIndex
CREATE UNIQUE INDEX "TDSRecord_consultantProfileId_financialYear_quarter_payoutI_key" ON "TDSRecord"("consultantProfileId", "financialYear", "quarter", "payoutId", "isReversal");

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
CREATE INDEX "TdsAdjustment_consultantProfileId_financialYear_idx" ON "TdsAdjustment"("consultantProfileId", "financialYear");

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
CREATE INDEX "WebhookEvent_processed_idx" ON "WebhookEvent"("processed");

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
CREATE UNIQUE INDEX "ExpertCustomerRelationship_consultantProfileId_buyerUserId_key" ON "ExpertCustomerRelationship"("consultantProfileId", "buyerUserId");

-- CreateIndex
CREATE INDEX "PlatformFeeSchedule_approvedAt_effectiveFrom_idx" ON "PlatformFeeSchedule"("approvedAt", "effectiveFrom");

-- CreateIndex
CREATE INDEX "ConsultantFeeWaiver_consultantProfileId_expiresAt_idx" ON "ConsultantFeeWaiver"("consultantProfileId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "ConsultantFeeWaiver_referralId_consultantProfileId_key" ON "ConsultantFeeWaiver"("referralId", "consultantProfileId");

-- CreateIndex
CREATE INDEX "Collaborator_consultantProfileId_webinarPlanId_idx" ON "Collaborator"("consultantProfileId", "webinarPlanId");

-- CreateIndex
CREATE INDEX "Collaborator_consultantProfileId_classPlanId_idx" ON "Collaborator"("consultantProfileId", "classPlanId");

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
CREATE INDEX "ConsultantProfileVerification_consultantProfileId_idx" ON "ConsultantProfileVerification"("consultantProfileId");

-- CreateIndex
CREATE INDEX "ConsultantProfileVerification_status_idx" ON "ConsultantProfileVerification"("status");

-- CreateIndex
CREATE INDEX "ConsultantProfileVerification_reviewedById_idx" ON "ConsultantProfileVerification"("reviewedById");

-- CreateIndex
CREATE INDEX "ConsultantProfileVerification_submittedAt_idx" ON "ConsultantProfileVerification"("submittedAt");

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
CREATE INDEX "announcements_isActive_idx" ON "announcements"("isActive");

-- CreateIndex
CREATE INDEX "announcements_startDate_endDate_idx" ON "announcements"("startDate", "endDate");

-- CreateIndex
CREATE INDEX "maintenance_windows_organizationId_phase_idx" ON "maintenance_windows"("organizationId", "phase");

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
CREATE INDEX "ssoProvider_userId_idx" ON "ssoProvider"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "ssoProvider_providerId_key" ON "ssoProvider"("providerId");

-- CreateIndex
CREATE UNIQUE INDEX "ssoProvider_organizationId_domain_key" ON "ssoProvider"("organizationId", "domain");

-- CreateIndex
CREATE INDEX "WebhookEndpoint_organizationId_status_idx" ON "WebhookEndpoint"("organizationId", "status");

-- CreateIndex
CREATE INDEX "OutboundWebhookDelivery_status_nextRetryAt_idx" ON "OutboundWebhookDelivery"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "OutboundWebhookDelivery_webhookEndpointId_createdAt_idx" ON "OutboundWebhookDelivery"("webhookEndpointId", "createdAt");

-- CreateIndex
CREATE INDEX "OutboundWebhookDelivery_status_updatedAt_idx" ON "OutboundWebhookDelivery"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "FailedEmail_status_nextRetryAt_idx" ON "FailedEmail"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "FailedEmail_status_updatedAt_idx" ON "FailedEmail"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "FailedEmail_entityRef_idx" ON "FailedEmail"("entityRef");

-- CreateIndex
CREATE UNIQUE INDEX "FailedEmailBatch_idempotencyKey_key" ON "FailedEmailBatch"("idempotencyKey");

-- CreateIndex
CREATE INDEX "FailedEmailBatch_status_nextRetryAt_idx" ON "FailedEmailBatch"("status", "nextRetryAt");

-- CreateIndex
CREATE INDEX "FailedEmailBatch_status_updatedAt_idx" ON "FailedEmailBatch"("status", "updatedAt");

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
CREATE UNIQUE INDEX "passkey_credentialID_key" ON "passkey"("credentialID");

-- CreateIndex
CREATE INDEX "passkey_userId_idx" ON "passkey"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "twoFactor_userId_key" ON "twoFactor"("userId");

-- CreateIndex
CREATE INDEX "ErasureRequest_status_requestedAt_idx" ON "ErasureRequest"("status", "requestedAt");

-- CreateIndex
CREATE INDEX "ErasureRequest_processedByAdminId_idx" ON "ErasureRequest"("processedByAdminId");

-- CreateIndex
CREATE INDEX "ErasureRequest_userId_idx" ON "ErasureRequest"("userId");

-- CreateIndex
CREATE INDEX "StreamRevocationRetry_status_nextRetryAt_idx" ON "StreamRevocationRetry"("status", "nextRetryAt");

-- CreateIndex
CREATE UNIQUE INDEX "StreamRevocationRetry_erasureRequestId_planType_planId_key" ON "StreamRevocationRetry"("erasureRequestId", "planType", "planId");

-- CreateIndex
CREATE INDEX "VendorErasureRetry_status_nextRetryAt_idx" ON "VendorErasureRetry"("status", "nextRetryAt");

-- CreateIndex
CREATE UNIQUE INDEX "VendorErasureRetry_erasureRequestId_vendor_vendorRef_key" ON "VendorErasureRetry"("erasureRequestId", "vendor", "vendorRef");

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
CREATE INDEX "_ExpertProfileToSubDomain_B_index" ON "_ExpertProfileToSubDomain"("B");

-- CreateIndex
CREATE INDEX "_ExpertProfileToTag_B_index" ON "_ExpertProfileToTag"("B");

-- CreateIndex
CREATE INDEX "_TopicToConsultationPlan_B_index" ON "_TopicToConsultationPlan"("B");

-- CreateIndex
CREATE INDEX "_TopicToMentorshipPlan_B_index" ON "_TopicToMentorshipPlan"("B");

-- CreateIndex
CREATE INDEX "_TopicToClassPlan_B_index" ON "_TopicToClassPlan"("B");

-- CreateIndex
CREATE INDEX "_TopicToWebinarPlan_B_index" ON "_TopicToWebinarPlan"("B");

-- AddForeignKey
ALTER TABLE "onboarding_drafts" ADD CONSTRAINT "onboarding_drafts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformFeedback" ADD CONSTRAINT "PlatformFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFlowOutcome" ADD CONSTRAINT "SupportFlowOutcome_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFlowOutcome" ADD CONSTRAINT "SupportFlowOutcome_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_problemCaseId_fkey" FOREIGN KEY ("problemCaseId") REFERENCES "SupportCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_requesterUserId_fkey" FOREIGN KEY ("requesterUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_submitterUserId_fkey" FOREIGN KEY ("submitterUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCase" ADD CONSTRAINT "SupportCase_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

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
ALTER TABLE "SupportCaseMessage" ADD CONSTRAINT "SupportCaseMessage_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvent" ADD CONSTRAINT "SupportCaseEvent_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvent" ADD CONSTRAINT "SupportCaseEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvidenceRequest" ADD CONSTRAINT "SupportCaseEvidenceRequest_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvidenceRequest" ADD CONSTRAINT "SupportCaseEvidenceRequest_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseEvidenceRequest" ADD CONSTRAINT "SupportCaseEvidenceRequest_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseDecision" ADD CONSTRAINT "SupportCaseDecision_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseDecision" ADD CONSTRAINT "SupportCaseDecision_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseDecision" ADD CONSTRAINT "SupportCaseDecision_supersedesDecisionId_fkey" FOREIGN KEY ("supersedesDecisionId") REFERENCES "SupportCaseDecision"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportFinancialRecommendation" ADD CONSTRAINT "SupportFinancialRecommendation_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "SupportCaseMessage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_evidenceRequestId_fkey" FOREIGN KEY ("evidenceRequestId") REFERENCES "SupportCaseEvidenceRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseAttachment" ADD CONSTRAINT "SupportCaseAttachment_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseChatAccess" ADD CONSTRAINT "SupportCaseChatAccess_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "SupportCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportCaseChatAccess" ADD CONSTRAINT "SupportCaseChatAccess_grantedById_fkey" FOREIGN KEY ("grantedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentFeedback" ADD CONSTRAINT "AppointmentFeedback_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cookie_preferences" ADD CONSTRAINT "cookie_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_consulteeProfileId_fkey" FOREIGN KEY ("consulteeProfileId") REFERENCES "ConsulteeProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_rateCardOverrideId_fkey" FOREIGN KEY ("rateCardOverrideId") REFERENCES "RateCard"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationTaxInfo" ADD CONSTRAINT "OrganizationTaxInfo_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationMsmeInfo" ADD CONSTRAINT "OrganizationMsmeInfo_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgKybVerification" ADD CONSTRAINT "OrgKybVerification_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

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
ALTER TABLE "ProgramConsultantAllowlist" ADD CONSTRAINT "ProgramConsultantAllowlist_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramConsultantAllowlist" ADD CONSTRAINT "ProgramConsultantAllowlist_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_ownerOrgId_fkey" FOREIGN KEY ("ownerOrgId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RateCard" ADD CONSTRAINT "RateCard_ownerContractId_fkey" FOREIGN KEY ("ownerContractId") REFERENCES "Contract"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationPayoutAccount" ADD CONSTRAINT "OrganizationPayoutAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_orgPayoutId_fkey" FOREIGN KEY ("orgPayoutId") REFERENCES "OrganizationPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationEarnings" ADD CONSTRAINT "OrganizationEarnings_releasedFromPayoutId_fkey" FOREIGN KEY ("releasedFromPayoutId") REFERENCES "OrganizationPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "OrganizationPayout_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationPayout" ADD CONSTRAINT "OrganizationPayout_orgPayoutAccountId_fkey" FOREIGN KEY ("orgPayoutAccountId") REFERENCES "OrganizationPayoutAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_billingAccountId_fkey" FOREIGN KEY ("billingAccountId") REFERENCES "BillingAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "Contract"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoice" ADD CONSTRAINT "OrganizationInvoice_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "OrganizationInvoiceReceipt_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationInvoiceReceipt" ADD CONSTRAINT "OrganizationInvoiceReceipt_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceLineItem" ADD CONSTRAINT "InvoiceLineItem_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InvoiceLineItem" ADD CONSTRAINT "InvoiceLineItem_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_invoice_counters" ADD CONSTRAINT "org_invoice_counters_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_credit_note_counters" ADD CONSTRAINT "org_credit_note_counters_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "ConsumerInvoice_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerInvoice" ADD CONSTRAINT "ConsumerInvoice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "ConsumerCreditNote_consumerInvoiceId_fkey" FOREIGN KEY ("consumerInvoiceId") REFERENCES "ConsumerInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "ConsumerCreditNote_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumerCreditNote" ADD CONSTRAINT "ConsumerCreditNote_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrganizationSSOSettings" ADD CONSTRAINT "OrganizationSSOSettings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_domain_claims" ADD CONSTRAINT "org_domain_claims_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgAuditLog" ADD CONSTRAINT "OrgAuditLog_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "LedgerTransaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "LedgerAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsentArtifact" ADD CONSTRAINT "ConsentArtifact_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DpdpGrievance" ADD CONSTRAINT "DpdpGrievance_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantProfile" ADD CONSTRAINT "ConsultantProfile_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "Domain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantProfile" ADD CONSTRAINT "ConsultantProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubDomain" ADD CONSTRAINT "SubDomain_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "Domain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Tag" ADD CONSTRAINT "Tag_domainId_fkey" FOREIGN KEY ("domainId") REFERENCES "Domain"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "ConsultantReview_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "ConsultantReview_consulteeProfileId_fkey" FOREIGN KEY ("consulteeProfileId") REFERENCES "ConsulteeProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantReview" ADD CONSTRAINT "ConsultantReview_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantReviewRevision" ADD CONSTRAINT "ConsultantReviewRevision_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "ConsultantReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsulteeProfile" ADD CONSTRAINT "ConsulteeProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StaffProfile" ADD CONSTRAINT "StaffProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdminProfile" ADD CONSTRAINT "AdminProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_workspace_profiles" ADD CONSTRAINT "org_workspace_profiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_workspace_profiles" ADD CONSTRAINT "org_workspace_profiles_defaultLandingOrganizationId_fkey" FOREIGN KEY ("defaultLandingOrganizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "system_events" ADD CONSTRAINT "system_events_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ops_action_logs" ADD CONSTRAINT "ops_action_logs_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ops_action_proposals" ADD CONSTRAINT "ops_action_proposals_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ops_action_proposals" ADD CONSTRAINT "ops_action_proposals_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ops_action_proposals" ADD CONSTRAINT "ops_action_proposals_executedOpsActionLogId_fkey" FOREIGN KEY ("executedOpsActionLogId") REFERENCES "ops_action_logs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkExperience" ADD CONSTRAINT "WorkExperience_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Certification" ADD CONSTRAINT "Certification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Education" ADD CONSTRAINT "Education_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Achievement" ADD CONSTRAINT "Achievement_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AvailabilityWindowWeekly" ADD CONSTRAINT "AvailabilityWindowWeekly_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AvailabilityWindowCustom" ADD CONSTRAINT "AvailabilityWindowCustom_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultationPlan" ADD CONSTRAINT "ConsultationPlan_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultationPlan" ADD CONSTRAINT "ConsultationPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Consultation" ADD CONSTRAINT "Consultation_consultationPlanId_fkey" FOREIGN KEY ("consultationPlanId") REFERENCES "ConsultationPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Consultation" ADD CONSTRAINT "Consultation_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "ConsulteeProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Consultation" ADD CONSTRAINT "Consultation_cancelledBy_fkey" FOREIGN KEY ("cancelledBy") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPlan" ADD CONSTRAINT "SubscriptionPlan_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionPlan" ADD CONSTRAINT "SubscriptionPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "ConsulteeProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_cancelledBy_fkey" FOREIGN KEY ("cancelledBy") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_subscriptionPlanId_fkey" FOREIGN KEY ("subscriptionPlanId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_renewedFromSubscriptionId_fkey" FOREIGN KEY ("renewedFromSubscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_consulteeProfileId_fkey" FOREIGN KEY ("consulteeProfileId") REFERENCES "ConsulteeProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_subscriptionPlanId_fkey" FOREIGN KEY ("subscriptionPlanId") REFERENCES "SubscriptionPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_convertedToSubscriptionId_fkey" FOREIGN KEY ("convertedToSubscriptionId") REFERENCES "Subscription"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Trial" ADD CONSTRAINT "Trial_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "WebinarPlan_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "WebinarPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Webinar" ADD CONSTRAINT "Webinar_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Webinar" ADD CONSTRAINT "Webinar_sharedRecordingsFromId_fkey" FOREIGN KEY ("sharedRecordingsFromId") REFERENCES "Webinar"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPlan" ADD CONSTRAINT "ClassPlan_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassPlan" ADD CONSTRAINT "ClassPlan_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Class" ADD CONSTRAINT "Class_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Class" ADD CONSTRAINT "Class_sharedRecordingsFromId_fkey" FOREIGN KEY ("sharedRecordingsFromId") REFERENCES "Class"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClassContent" ADD CONSTRAINT "ClassContent_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionContent" ADD CONSTRAINT "SubscriptionContent_subscriptionPlanId_fkey" FOREIGN KEY ("subscriptionPlanId") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NewsletterSubscriber" ADD CONSTRAINT "NewsletterSubscriber_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WindowBackupInterest" ADD CONSTRAINT "WindowBackupInterest_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WindowBackupInterest" ADD CONSTRAINT "WindowBackupInterest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "AppointmentWaitlist_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentWaitlist" ADD CONSTRAINT "AppointmentWaitlist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_cancellationPolicyId_fkey" FOREIGN KEY ("cancellationPolicyId") REFERENCES "CancellationPolicy"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "Consultation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "Subscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_webinarId_fkey" FOREIGN KEY ("webinarId") REFERENCES "Webinar"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_classId_fkey" FOREIGN KEY ("classId") REFERENCES "Class"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentParticipant" ADD CONSTRAINT "AppointmentParticipant_removedByUserId_fkey" FOREIGN KEY ("removedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_actorUserId_fkey" FOREIGN KEY ("actorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingStatusHistory" ADD CONSTRAINT "BookingStatusHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationPolicy" ADD CONSTRAINT "CancellationPolicy_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationPolicy" ADD CONSTRAINT "CancellationPolicy_publishedByUserId_fkey" FOREIGN KEY ("publishedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CancellationPolicyTier" ADD CONSTRAINT "CancellationPolicyTier_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "CancellationPolicy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_initiatedById_fkey" FOREIGN KEY ("initiatedById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_resolvedById_fkey" FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleRequest" ADD CONSTRAINT "RescheduleRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleProposedTime" ADD CONSTRAINT "RescheduleProposedTime_rescheduleRequestId_fkey" FOREIGN KEY ("rescheduleRequestId") REFERENCES "RescheduleRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RescheduleProposedTime" ADD CONSTRAINT "RescheduleProposedTime_proposedById_fkey" FOREIGN KEY ("proposedById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_responseToDocumentId_fkey" FOREIGN KEY ("responseToDocumentId") REFERENCES "AppointmentDocument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_rootDocumentId_fkey" FOREIGN KEY ("rootDocumentId") REFERENCES "AppointmentDocument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentDocument" ADD CONSTRAINT "AppointmentDocument_deletedById_fkey" FOREIGN KEY ("deletedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_consultationPlanId_fkey" FOREIGN KEY ("consultationPlanId") REFERENCES "ConsultationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_subscriptionPlanId_fkey" FOREIGN KEY ("subscriptionPlanId") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_classId_classPlanId_fkey" FOREIGN KEY ("classId", "classPlanId") REFERENCES "Class"("id", "classPlanId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_webinarId_webinarPlanId_fkey" FOREIGN KEY ("webinarId", "webinarPlanId") REFERENCES "Webinar"("id", "webinarPlanId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanMaterial" ADD CONSTRAINT "PlanMaterial_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_consultationPlanId_fkey" FOREIGN KEY ("consultationPlanId") REFERENCES "ConsultationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_subscriptionPlanId_fkey" FOREIGN KEY ("subscriptionPlanId") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlanFaq" ADD CONSTRAINT "PlanFaq_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AppointmentOccurrence" ADD CONSTRAINT "AppointmentOccurrence_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_maintenanceWindowId_fkey" FOREIGN KEY ("maintenanceWindowId") REFERENCES "maintenance_windows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecordingConsent" ADD CONSTRAINT "RecordingConsent_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingPresence" ADD CONSTRAINT "MeetingPresence_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingPresence" ADD CONSTRAINT "MeetingPresence_appointmentOccurrenceId_fkey" FOREIGN KEY ("appointmentOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProduct" ADD CONSTRAINT "DigitalProduct_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProduct" ADD CONSTRAINT "DigitalProduct_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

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
ALTER TABLE "DigitalProductPurchase" ADD CONSTRAINT "DigitalProductPurchase_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductPurchase" ADD CONSTRAINT "DigitalProductPurchase_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductDownload" ADD CONSTRAINT "DigitalProductDownload_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DigitalProductPurchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductDownload" ADD CONSTRAINT "DigitalProductDownload_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "DigitalProductAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReport" ADD CONSTRAINT "DigitalProductReport_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReport" ADD CONSTRAINT "DigitalProductReport_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "DigitalProductReview_productId_fkey" FOREIGN KEY ("productId") REFERENCES "DigitalProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "DigitalProductReview_buyerId_fkey" FOREIGN KEY ("buyerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "DigitalProductReview_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "DigitalProductPurchase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DigitalProductReviewRevision" ADD CONSTRAINT "DigitalProductReviewRevision_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "DigitalProductReview"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_meetingId_fkey" FOREIGN KEY ("meetingId") REFERENCES "Meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recording" ADD CONSTRAINT "Recording_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "MultipartUpload_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "MultipartUpload_occurrenceId_fkey" FOREIGN KEY ("occurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MultipartUpload" ADD CONSTRAINT "MultipartUpload_productAssetId_fkey" FOREIGN KEY ("productAssetId") REFERENCES "DigitalProductAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_attributionReferralId_fkey" FOREIGN KEY ("attributionReferralId") REFERENCES "Referral"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_discountCodeId_fkey" FOREIGN KEY ("discountCodeId") REFERENCES "DiscountCode"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_hostOrganizationId_fkey" FOREIGN KEY ("hostOrganizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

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
ALTER TABLE "Dispute" ADD CONSTRAINT "Dispute_assignedToUserId_fkey" FOREIGN KEY ("assignedToUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "ConsultantEarnings_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "ConsultantEarnings_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantEarnings" ADD CONSTRAINT "ConsultantEarnings_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "ConsultantPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarningsHold" ADD CONSTRAINT "EarningsHold_consultantEarningsId_fkey" FOREIGN KEY ("consultantEarningsId") REFERENCES "ConsultantEarnings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EarningsHold" ADD CONSTRAINT "EarningsHold_organizationEarningsId_fkey" FOREIGN KEY ("organizationEarningsId") REFERENCES "OrganizationEarnings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "ConsultantPayout_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantPayout" ADD CONSTRAINT "ConsultantPayout_payoutAccountId_fkey" FOREIGN KEY ("payoutAccountId") REFERENCES "PayoutAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PayoutAccount" ADD CONSTRAINT "PayoutAccount_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantTaxInfo" ADD CONSTRAINT "ConsultantTaxInfo_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "ConsultantPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TDSRecord" ADD CONSTRAINT "TDSRecord_orgPayoutId_fkey" FOREIGN KEY ("orgPayoutId") REFERENCES "OrganizationPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_overageEventId_fkey" FOREIGN KEY ("overageEventId") REFERENCES "OverageEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CreditNote" ADD CONSTRAINT "CreditNote_voidedInvoiceId_fkey" FOREIGN KEY ("voidedInvoiceId") REFERENCES "OrganizationInvoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TdsAdjustment" ADD CONSTRAINT "TdsAdjustment_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TdsAdjustment" ADD CONSTRAINT "TdsAdjustment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCode" ADD CONSTRAINT "ReferralCode_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_qualifyingPaymentId_fkey" FOREIGN KEY ("qualifyingPaymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_qualifyingOccurrenceId_fkey" FOREIGN KEY ("qualifyingOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referralCodeId_fkey" FOREIGN KEY ("referralCodeId") REFERENCES "ReferralCode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_referredUserId_fkey" FOREIGN KEY ("referredUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCredit" ADD CONSTRAINT "ReferralCredit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCreditUsage" ADD CONSTRAINT "ReferralCreditUsage_creditId_fkey" FOREIGN KEY ("creditId") REFERENCES "ReferralCredit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReferralCreditUsage" ADD CONSTRAINT "ReferralCreditUsage_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertCustomerRelationship" ADD CONSTRAINT "ExpertCustomerRelationship_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertCustomerRelationship" ADD CONSTRAINT "ExpertCustomerRelationship_buyerUserId_fkey" FOREIGN KEY ("buyerUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExpertCustomerRelationship" ADD CONSTRAINT "ExpertCustomerRelationship_firstPaymentId_fkey" FOREIGN KEY ("firstPaymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantFeeWaiver" ADD CONSTRAINT "ConsultantFeeWaiver_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantFeeWaiver" ADD CONSTRAINT "ConsultantFeeWaiver_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "Referral"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_webinarPlanId_fkey" FOREIGN KEY ("webinarPlanId") REFERENCES "WebinarPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_classPlanId_fkey" FOREIGN KEY ("classPlanId") REFERENCES "ClassPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "ConsultantProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Collaborator" ADD CONSTRAINT "Collaborator_endedByUserId_fkey" FOREIGN KEY ("endedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_reportedById_fkey" FOREIGN KEY ("reportedById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "ConsultantReview"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationReport" ADD CONSTRAINT "ModerationReport_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "ModerationReport"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_reviewId_fkey" FOREIGN KEY ("reviewId") REFERENCES "ConsultantReview"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "AppointmentFeedback"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModerationAction" ADD CONSTRAINT "ModerationAction_takenById_fkey" FOREIGN KEY ("takenById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsultantProfileVerification" ADD CONSTRAINT "ConsultantProfileVerification_consultantProfileId_fkey" FOREIGN KEY ("consultantProfileId") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfileVerificationDocument" ADD CONSTRAINT "ProfileVerificationDocument_verificationId_fkey" FOREIGN KEY ("verificationId") REFERENCES "ConsultantProfileVerification"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProfileVerificationDocument" ADD CONSTRAINT "ProfileVerificationDocument_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_windows" ADD CONSTRAINT "maintenance_windows_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceRemediation" ADD CONSTRAINT "MaintenanceRemediation_windowId_fkey" FOREIGN KEY ("windowId") REFERENCES "maintenance_windows"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MaintenanceRemediationItem" ADD CONSTRAINT "MaintenanceRemediationItem_remediationId_fkey" FOREIGN KEY ("remediationId") REFERENCES "MaintenanceRemediation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformIncident" ADD CONSTRAINT "PlatformIncident_declaredByUserId_fkey" FOREIGN KEY ("declaredByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_incidentId_fkey" FOREIGN KEY ("incidentId") REFERENCES "PlatformIncident"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_occurrenceId_fkey" FOREIGN KEY ("occurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IncidentRemedy" ADD CONSTRAINT "IncidentRemedy_rebookedOccurrenceId_fkey" FOREIGN KEY ("rebookedOccurrenceId") REFERENCES "AppointmentOccurrence"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssoProvider" ADD CONSTRAINT "ssoProvider_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ssoProvider" ADD CONSTRAINT "ssoProvider_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WebhookEndpoint" ADD CONSTRAINT "WebhookEndpoint_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutboundWebhookDelivery" ADD CONSTRAINT "OutboundWebhookDelivery_webhookEndpointId_fkey" FOREIGN KEY ("webhookEndpointId") REFERENCES "WebhookEndpoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "passkey" ADD CONSTRAINT "passkey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "twoFactor" ADD CONSTRAINT "twoFactor_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErasureRequest" ADD CONSTRAINT "ErasureRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ErasureRequest" ADD CONSTRAINT "ErasureRequest_processedByAdminId_fkey" FOREIGN KEY ("processedByAdminId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StreamRevocationRetry" ADD CONSTRAINT "StreamRevocationRetry_erasureRequestId_fkey" FOREIGN KEY ("erasureRequestId") REFERENCES "ErasureRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorErasureRetry" ADD CONSTRAINT "VendorErasureRetry_erasureRequestId_fkey" FOREIGN KEY ("erasureRequestId") REFERENCES "ErasureRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgDataExportJob" ADD CONSTRAINT "OrgDataExportJob_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OrgBrandingProfile" ADD CONSTRAINT "OrgBrandingProfile_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_programAssignmentId_fkey" FOREIGN KEY ("programAssignmentId") REFERENCES "ProgramAssignment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_bookingUtilizationId_fkey" FOREIGN KEY ("bookingUtilizationId") REFERENCES "BookingUtilization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OverageEvent" ADD CONSTRAINT "OverageEvent_invoiceLineItemId_fkey" FOREIGN KEY ("invoiceLineItemId") REFERENCES "InvoiceLineItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToSubDomain" ADD CONSTRAINT "_ExpertProfileToSubDomain_A_fkey" FOREIGN KEY ("A") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToSubDomain" ADD CONSTRAINT "_ExpertProfileToSubDomain_B_fkey" FOREIGN KEY ("B") REFERENCES "SubDomain"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToTag" ADD CONSTRAINT "_ExpertProfileToTag_A_fkey" FOREIGN KEY ("A") REFERENCES "ConsultantProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ExpertProfileToTag" ADD CONSTRAINT "_ExpertProfileToTag_B_fkey" FOREIGN KEY ("B") REFERENCES "Tag"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToConsultationPlan" ADD CONSTRAINT "_TopicToConsultationPlan_A_fkey" FOREIGN KEY ("A") REFERENCES "ConsultationPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToConsultationPlan" ADD CONSTRAINT "_TopicToConsultationPlan_B_fkey" FOREIGN KEY ("B") REFERENCES "Topic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_TopicToMentorshipPlan" ADD CONSTRAINT "_TopicToMentorshipPlan_A_fkey" FOREIGN KEY ("A") REFERENCES "SubscriptionPlan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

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
