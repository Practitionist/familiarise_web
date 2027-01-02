/**
 * What an erasure does to everything that hangs off an account. The database tier compares both
 * lists with the live catalog (`__tests__/db/erasure-inventory.db.test.ts`), so a new foreign key
 * or text column fails there until someone decides about it here.
 */

/** The ids of the person a row in the inventory belongs to. */
export interface Subject {
  user: string;
  expert: string;
  learner: string;
  consultationPlan: string;
  mentorshipPlan: string;
  classPlan: string;
  product: string;
  report: string;
  booking: string;
  /** A review they wrote of their own profile, and replied to. */
  review: string;
  /** A review they wrote of their own product, and replied to. */
  productReview: string;
  /** Somebody else. */
  stranger: string;
}

/**
 * Whether the removal of the account row may take a row with it. `keeps`: the row is also somebody
 * else's record, so it holds the account row; `row` is what it must carry to do so.
 */
export type Fate =
  { keeps: string; row?: Record<string, unknown> } | { goes: string };

const aboutThem = (what: string): Fate => ({ goes: `${what}; only theirs` });
const signIn: Fate = { goes: "A sign-in method, deleted by the scrub already" };
const setting: Fate = { goes: "A setting; it means nothing without them" };
const withParent = (parent: string): Fate => ({
  goes: `Part of its ${parent}, which holds the account row when it must stay`,
});

/** Every cascading foreign key reachable from `User`, as `Table.column`. */
export const CASCADES: Record<string, Fate> = {
  "Account.userId": signIn,
  "Session.userId": signIn,
  "Passkey.userId": signIn,
  "TwoFactor.userId": signIn,
  "WorkExperience.userId": aboutThem("Deleted by the scrub already"),
  "Education.userId": aboutThem("Deleted by the scrub already"),
  "Certification.userId": aboutThem("Deleted by the scrub already"),
  "Achievement.expertProfileId": aboutThem("Deleted by the scrub already"),
  "OnboardingDraft.userId": aboutThem("Deleted by the scrub already"),
  "ProfileVerificationDocument.uploadedByUserId": aboutThem(
    "Deleted by the scrub already",
  ),
  "ProfileVerificationDocument.verificationId": withParent(
    "verification request",
  ),
  "BlogSubmission.expertProfileId": aboutThem("Deleted by the scrub already"),
  "BlogSubmissionFile.uploadedByUserId": aboutThem(
    "Deleted by the scrub already",
  ),
  "BlogSubmissionFile.submissionId": withParent("blog submission"),
  "AppointmentWaitlist.userId": aboutThem("Deleted by the scrub already"),
  "WindowBackupInterest.userId": aboutThem("Deleted by the scrub already"),
  "WindowBackupInterest.expertProfileId": {
    goes: "A wish for a time that nobody can book any more",
  },
  "CookiePreference.userId": setting,
  "NotificationPreference.userId": setting,
  "OrgWorkspaceProfile.userId": setting,
  "StaffProfile.userId": aboutThem("Cleared by the scrub already"),
  "AdminProfile.userId": aboutThem("Cleared by the scrub already"),
  "ExpertProfile.userId": {
    goes: "What must stay under it is listed by its own key",
  },
  "LearnerProfile.userId": {
    goes: "What must stay under it is listed by its own key",
  },
  "PlatformFeedback.userId": {
    goes: "The scrub took its text; a rating from nobody",
  },
  "SupportFlowOutcome.userId": {
    goes: "Which help answer somebody picked; a statistic",
  },
  "SupportCase.requesterUserId": {
    goes: "The scrub took its text; a case anyone acted on has rows that hold the account row",
  },
  "SupportCase.submitterUserId": {
    goes: "The scrub took its text; a case anyone acted on has rows that hold the account row",
  },
  "SupportCaseSubject.caseId": withParent("support case"),
  "SupportCaseMessage.caseId": withParent("support case"),
  "DpdpGrievance.userId": { keeps: "A privacy complaint and its answer" },
  "ModerationReport.targetUserId": {
    keeps: "A report nobody has decided",
  },
  "ModerationReport.reportedById": {
    keeps: "A report about somebody else that nobody has decided",
  },
  "ExpertProfileVerification.expertProfileId": {
    keeps: "Our decision to verify or refuse them",
    row: { status: "APPROVED" },
  },
  "DigitalProductReport.productId": { keeps: "A report nobody has settled" },
  "DigitalProductReport.reporterId": {
    keeps: "A report about somebody else that nobody has settled",
  },
  "DigitalProductReview.productId": { keeps: "A buyer's review" },
  "DigitalProductReview.buyerId": { keeps: "A review of somebody's product" },
  "DigitalProductReviewRevision.reviewId": withParent("review"),
  "ExpertReview.expertProfileId": { keeps: "A learner's review" },
  "ExpertReview.learnerProfileId": { keeps: "A review of somebody else" },
  "ExpertReviewRevision.reviewId": withParent("review"),
  "AppointmentFeedback.userId": { keeps: "The rating of somebody's session" },
  "RescheduleRequest.initiatedById": { keeps: "The history of a booking" },
  "RescheduleProposedTime.proposedById": { keeps: "The history of a booking" },
  "RescheduleProposedTime.rescheduleRequestId":
    withParent("reschedule request"),
  "OrgMembership.userId": {
    keeps: "An organisation's record of who had access",
  },
  "Invitation.inviterId": { keeps: "An organisation's invitation to someone" },
  "ProgramExpertAllowlist.expertProfileId": {
    goes: "A permission to book somebody who is gone",
  },
  "Collaborator.expertProfileId": {
    keeps: "The team and revenue terms of somebody's event",
    row: { acceptedAt: new Date("2026-01-01T00:00:00Z") },
  },
  "ReferralCode.userId": {
    goes: "Unused: a referral made with it refuses the removal",
  },
  "ReferralCredit.userId": { keeps: "Money" },
  "ExpertFeeWaiver.expertProfileId": {
    goes: "A discount on sessions that will not happen; used ones left earnings",
  },
  "ExpertCustomerRelationship.buyerUserId": { keeps: "Sets somebody's fee" },
  "ExpertCustomerRelationship.expertProfileId": {
    keeps: "Who brought a buyer to us, which set a fee",
  },
  "ExpertTaxInfo.expertProfileId": {
    goes: "Tax details with no earning, payout or tax record to use them for",
  },
  "DigitalProductPurchase.buyerId": { keeps: "A seller's sale" },
  "DigitalProductDownload.purchaseId": withParent("purchase"),
  "DigitalProductDownload.assetId": withParent("product"),
  "AvailabilityWindowWeekly.expertProfileId": aboutThem("Their hours"),
  "AvailabilityWindowCustom.expertProfileId": aboutThem("Their hours"),
  "ConsultationPlan.expertProfileId": {
    goes: "A personal plan nobody booked, with no file",
  },
  "MentorshipPlan.expertProfileId": {
    goes: "A personal plan nobody booked, with no file",
  },
  "MentorshipContent.mentorshipPlanId": withParent("plan"),
  "PlanFaq.consultationPlanId": withParent("plan"),
  "PlanFaq.mentorshipPlanId": withParent("plan"),
  "PlanMaterial.consultationPlanId": {
    keeps: "The only pointer to a file the scrub kept",
  },
  "PlanMaterial.mentorshipPlanId": {
    keeps: "The only pointer to a file the scrub kept",
  },
  "DigitalProduct.expertProfileId": {
    goes: "A product nobody bought, reviewed or reported",
  },
  "DigitalProductAsset.productId": withParent("product"),
  "DigitalProductSection.productId": withParent("product"),
  "DigitalProductPriceChange.productId": withParent("product"),
  "MultipartUpload.productAssetId": withParent("product"),
};

/** What becomes of a table's free-text, binary and JSON columns; each list is space-separated. */
export interface Columns {
  /** How a row of this table belongs to the person, when the scrub has work to do on it. */
  row?: (subject: Subject) => Record<string, unknown>;
  /** The scrub deletes the row. */
  deleted?: string;
  /**
   * The scrub removes or replaces the value. Words on a booking stay while they are evidence, and
   * so do a booked plan's and a used referral code (`erasure-clears-or-keeps.db.test.ts`).
   */
  cleared?: string;
  /** The value stays: the columns, then why. */
  kept?: Record<string, string>;
  /** The value stays only because nobody has decided yet: the columns, then the question. */
  undecided?: Record<string, string>;
}

const byUser = (s: Subject) => ({ userId: s.user });
const byExpert = (s: Subject) => ({ expertProfileId: s.expert });
const PLAN_TEXT =
  "title subtitle slug description prerequisites materialProvided learningOutcomes targetAudience whatsIncluded";
const planColumns: Columns = {
  row: byExpert,
  cleared: `imageUrl ${PLAN_TEXT}`,
  kept: { language: "The language a session is held in" },
};
const onPlan = (plan: "consultationPlan" | "mentorshipPlan" | "classPlan") => ({
  row: (s: Subject) => ({ [`${plan}Id`]: s[plan] }),
});
const moneyRecord = (columns: string): Columns => ({
  kept: { [columns]: "A money or tax record the law makes us keep" },
});
const othersRecord = (columns: string, why: string): Columns => ({
  kept: { [columns]: why },
});

/** Every text, JSON and binary column of a table that cascades from an account or names one. */
export const COLUMNS: Record<string, Columns> = {
  User: {
    cleared:
      "name email image phone address linkedinUrl bio profileDisplayImage razorpayCustomerId",
    kept: {
      "city country timezone": "A region, for counting erasures by place",
      pseudonymousId: "The one-way name that replaces them",
      signInsEndedByTx: "The number of a database transaction",
    },
    undecided: { banReason: "Staff's words about them, kept for safety" },
  },
  ExpertProfile: {
    cleared:
      "description headline websiteUrl twitterUrl githubUrl videoIntroUrl coverImagePath videoIntroPath mentoringStyle languages toolsAndTechnologies udyamNumber",
  },
  LearnerProfile: {
    cleared: "aboutMe goals preferredLanguage skillsToDevelop",
    kept: { billingStateCode: "The place of supply on their tax invoices" },
  },
  StaffProfile: { row: byUser, cleared: "department position" },
  AdminProfile: { row: byUser, cleared: "notes" },
  OrgWorkspaceProfile: { kept: { locale: "A language setting" } },
  Account: {
    row: byUser,
    deleted:
      "accountId providerId accessToken refreshToken scope idToken password",
  },
  Session: {
    row: (s) => ({
      userId: s.user,
      expiresAt: new Date("2030-01-01T00:00:00Z"),
    }),
    deleted: "token ipAddress userAgent impersonatedBy",
  },
  Passkey: {
    row: byUser,
    deleted: "name publicKey credentialID deviceType transports aaguid",
  },
  TwoFactor: { row: byUser, deleted: "secret backupCodes" },
  WorkExperience: {
    row: byUser,
    deleted: "company companyDomain title location description",
  },
  Education: {
    row: byUser,
    deleted:
      "institution institutionDomain degree fieldOfStudy grade activities description",
  },
  Certification: {
    row: byUser,
    deleted:
      "name issuingOrganization credentialId credentialUrl fileStoragePath fileOriginalName fileMimeType",
  },
  Achievement: { row: byExpert, deleted: "title description url imageUrl" },
  OnboardingDraft: { row: byUser, deleted: "payload" },
  ProfileVerificationDocument: {
    row: (s) => ({ uploadedByUserId: s.user }),
    deleted:
      "fileName originalName mimeType storagePath description staffFeedback",
  },
  BlogSubmission: {
    row: byExpert,
    deleted:
      "title summary category subcategory sources authorBio confirmationVersion feedback internalNote publishedPath",
  },
  BlogSubmissionFile: {
    row: (s) => ({ uploadedByUserId: s.user }),
    deleted: "originalName mimeType storagePath",
  },
  NewsletterMailingListMember: {
    row: byUser,
    deleted: "email name tags consentIpHash consentUserAgent consentSubjectId",
  },
  ExpertProfileVerification: {
    row: byExpert,
    cleared: "notes reviewNotes rejectionReason feedbackDetails",
  },
  PlatformFeedback: { row: byUser, cleared: "title description" },
  PayoutAccount: {
    row: byExpert,
    cleared:
      "accountHolderName bankName accountNumberLast4 ifscCode upiId bankRegisteredName nameDecisionReason pendingValidationId",
    kept: {
      "razorpayContactId razorpayFundAccId fundAccountValidationId":
        "Payouts and tax records name these",
    },
  },
  SupportCase: {
    row: (s) => ({ requesterUserId: s.user, submitterUserId: s.user }),
    cleared:
      "title description callbackPhone callbackWindow externalRequesterEmail externalRequesterName",
    kept: {
      "referenceNumber clientIntakeId category flowKey currentNodeId flowReason scopeKey deadlinePolicy":
        "Codes and reference numbers",
    },
  },
  SupportCaseMessage: {
    row: (s) => ({ authorUserId: s.user }),
    cleared: "body metadata",
    kept: { clientTurnId: "A one-time id" },
  },
  SupportCaseAttachment: {
    row: (s) => ({ uploadedById: s.user }),
    cleared: "originalName",
    kept: { "mimeType storagePath": "Says which file was deleted" },
  },
  SupportCaseEvidenceRequest: {
    row: (s) => ({ recipientUserId: s.user, requestedById: s.user }),
    cleared: "prompt responseBody",
    kept: { "clientActionId responseClientId": "One-time ids" },
  },
  ModerationReport: {
    row: (s) => ({
      id: s.report,
      reportedById: s.user,
      targetUserId: s.stranger,
      status: "DISMISSED",
    }),
    cleared: "reason description contentText",
    kept: {
      "contentUrl streamMessageId streamChannelCid":
        "Points at what was reported",
      "resolvedBy deadlinePolicy": "Our handling of the report",
    },
  },
  ModerationAction: {
    row: (s) => ({ reportId: s.report }),
    cleared: "notes",
    kept: { sideEffects: "What the action changed" },
  },
  DigitalProductReport: {
    row: (s) => ({ reporterId: s.user, resolvedAt: new Date() }),
    cleared: "reason",
  },
  Consultation: {
    row: (s) => ({
      requestedById: s.learner,
      cancelledById: s.user,
      status: "COMPLETED",
    }),
    cleared: "requestNotes cancellationNotes",
    kept: {
      "pendingPaymentUrl requestIdempotencyKey requestFingerprint":
        "Payment references",
    },
  },
  Mentorship: {
    row: (s) => ({
      requestedById: s.learner,
      cancelledById: s.user,
      status: "COMPLETED",
    }),
    cleared: "requestNotes cancellationNotes",
    kept: {
      pendingPaymentUrl: "A payment reference",
      schedulingTimezone: "A region",
    },
  },
  Trial: {
    row: (s) => ({ learnerProfileId: s.learner, status: "COMPLETED" }),
    cleared: "notes",
    kept: { pendingPaymentUrl: "A payment reference" },
  },
  Referral: {
    row: (s) => ({ referredUserId: s.user }),
    cleared: "ipHash userAgent",
    kept: { "voidReason heldReason": "Codes" },
  },
  ConsultationPlan: {
    ...planColumns,
    row: (s) => ({ ...byExpert(s), id: s.consultationPlan }),
  },
  MentorshipPlan: {
    ...planColumns,
    row: (s) => ({ ...byExpert(s), id: s.mentorshipPlan }),
  },
  WebinarPlan: planColumns,
  ClassPlan: {
    ...planColumns,
    row: (s) => ({ ...byExpert(s), id: s.classPlan }),
  },
  DigitalProduct: {
    row: (s) => ({ ...byExpert(s), id: s.product }),
    cleared: "coverImagePath",
    kept: { takedownReason: "Our decision" },
    undecided: {
      "title subtitle slug description": "The expert's own words may name them",
    },
  },
  DigitalProductSection: {
    undecided: { title: "The expert's own words may name them" },
  },
  DigitalProductAsset: {
    kept: {
      "storageKey mimeType sha256 rejectReason": "Says which file was deleted",
    },
    undecided: { originalName: "A file name may name them" },
  },
  MultipartUpload: {
    kept: {
      "storageKey r2UploadId contentFingerprint rejectReason":
        "Says which file was deleted",
    },
    undecided: { originalName: "A file name may name them" },
  },
  PlanFaq: { ...onPlan("consultationPlan"), deleted: "question answer" },
  MentorshipContent: {
    ...onPlan("mentorshipPlan"),
    deleted: "title description contentType contentUrl sectionLabel outcomes",
  },
  ClassContent: {
    ...onPlan("classPlan"),
    deleted: "title description contentType contentUrl sectionLabel outcomes",
  },
  PlanMaterial: othersRecord(
    "fileName originalName mimeType storagePath description",
    "A learner who paid still reads the file",
  ),
  AvailabilityWindowWeekly: { kept: { timezone: "A region" } },
  CookiePreference: { kept: { sessionId: "A random id" } },
  NotificationPreference: {
    kept: {
      "quietHoursStart quietHoursEnd quietHoursTimezone": "Hours and a region",
    },
  },
  SupportFlowOutcome: {
    kept: { "scope flowKey terminalNodeId reason": "Codes" },
  },
  DpdpGrievance: othersRecord(
    "subject description",
    "The complaint is its own evidence",
  ),
  ExpertReview: {
    row: (s) => ({
      id: s.review,
      learnerProfileId: s.learner,
      expertProfileId: s.expert,
    }),
    cleared: "reviewDescription replyBody",
    kept: { ratingUnitId: "A star stays, shown as anonymous" },
  },
  ExpertReviewRevision: {
    row: (s) => ({ reviewId: s.review }),
    cleared: "reviewDescription",
  },
  DigitalProductReview: {
    row: (s) => ({
      id: s.productReview,
      buyerId: s.user,
      productId: s.product,
    }),
    cleared: "body replyBody reportReason",
    kept: { removalReason: "Our decision" },
  },
  DigitalProductReviewRevision: {
    row: (s) => ({ reviewId: s.productReview }),
    cleared: "body",
  },
  AppointmentFeedback: {
    row: (s) => ({ userId: s.user, appointmentId: s.booking }),
    cleared: "comment",
  },
  RescheduleRequest: {
    row: (s) => ({
      initiatedById: s.user,
      initiatorRole: "LEARNER",
      appointmentId: s.booking,
    }),
    cleared: "reason",
    kept: {
      "releasedSessions originStatus resolutionNote": "The booking's state",
    },
  },
  ReferralCode: {
    row: byUser,
    deleted: "code customCode capYear capWeek",
  },
  ExpertTaxInfo: {
    row: byExpert,
    deleted: "panEncrypted panLast4 panHolderName gstin",
    kept: { country: "Goes with the row; a country" },
  },
  Invitation: {
    kept: {
      email:
        "On the inviter's row it is somebody else's; the person's own is replaced (erasure-mail-footprint.db.test.ts)",
    },
  },
  OrgMembership: {
    undecided: { departmentLabel: "The organisation's label for them" },
  },
  ErasureRequest: {
    kept: {
      notes: "Our evidence of the erasure",
      noticeEmail:
        "Where the completion notice goes; cleared when it is staged",
    },
    undecided: { reason: "Their own words on why they asked" },
  },
  ConsentArtifact: othersRecord(
    "subjectPseudonymousId dataFiduciary purposeCodes language consentManager hash",
    "Evidence of consent, kept seven years under a pseudonym",
  ),
  AppointmentDocument: othersRecord(
    "fileName originalName mimeType storagePath description reviewNotes",
    "A one-to-one booking's rows are erased with their files; any other is not theirs",
  ),
  Recording: othersRecord(
    "title recordingUrl streamRecordingId streamCallId storagePath thumbnailUrl codec resolution lastTransferError",
    "A one-to-one recording is erased file and all; any other is not theirs",
  ),
  ChatChannel: othersRecord(
    "streamChannelId purgeTaskId lastError",
    "A vendor channel id, the vendor task deleting it and the reconciler's last vendor error; the chat itself is read-only once a side is erased",
  ),
  BookingStatusHistory: othersRecord(
    "fromStatus toStatus reason",
    "The database refuses any change to a booking's history",
  ),
  CancellationPolicy: othersRecord("policyText", "Our own text"),
  PlatformIncident: othersRecord("reason", "Our own text"),
  SsoProvider: othersRecord(
    "issuer oidcConfig samlConfig providerId domain",
    "An organisation's sign-in settings",
  ),
  OpsActionLog: othersRecord(
    "actorRole surface action targetKind targetId reason before after correlationId",
    "Our own audit trail",
  ),
  OpsActionProposal: othersRecord(
    "action surface targetKind targetId requestBody routeParams reason decisionReason",
    "Our own audit trail",
  ),
  SupportCaseChatAccess: othersRecord(
    "channelType channelId",
    "Our own audit trail",
  ),
  SupportCaseDecision: othersRecord(
    "clientActionId outcome explanation privateRationale",
    "The database refuses any change to a decision",
  ),
  SupportCaseEvent: othersRecord(
    "fromValue toValue note",
    "A case's history, whose notes go 180 days after it closes",
  ),
  SupportFinancialRecommendation: moneyRecord(
    "clientActionId reason decisionReason",
  ),
  IncidentRemedy: moneyRecord("lastError"),
  Payment: moneyRecord(
    "description receiptUrl paymentIntent gatewayPaymentId clientIdempotencyKey requestFingerprint buyerCountry consumerStateCode refundOwedKey refundOwedReason payerVpaHash payerPhoneHash",
  ),
  ConsumerInvoice: moneyRecord(
    "invoiceNumber supplierName supplierGstin supplierAddress supplierStateCode buyerName buyerEmail buyerAddress buyerStateCode placeOfSupply sacCode pdfStoragePath",
  ),
  Dispute: moneyRecord("reason disputeId evidence internalNotes"),
  DigitalProductPurchase: moneyRecord("gatewayOrderId gatewayPaymentId"),
  ReferralCredit: moneyRecord(
    "idempotencyKey reason issuedBy reversedBy reversedReason",
  ),
  ExpertPayout: moneyRecord(
    "providerPayoutId batchId tdsFinancialYear debitAccountHash sentFundAccountId tdsCatchUpFy failureReason failureCode failureSource approvedBy createdBy gatewayUtr idempotencyKey dailyCapBypassedBy",
  ),
  OrganizationEarnings: moneyRecord("rateCardIdApplied"),
  TDSRecord: moneyRecord(
    "financialYear tdsSection challanNumber certificateNumber ackNumber",
  ),
  TdsAdjustment: moneyRecord("financialYear reason"),
};
