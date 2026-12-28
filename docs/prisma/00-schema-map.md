# Familiarise — Prisma Schema Visualisation

**The schema currently holds 146 models and 123 enums across 7,015 lines** (counted 2026-09-07). The 24 diagrams below were drawn from the 2026-06-05 snapshot of 120 models and 97 enums, so the structures they show are accurate but the newest models are not yet drawn; regenerate a diagram from `prisma/schema.prisma` before relying on it for a recently added domain.

Each diagram covers one domain. Use the table of contents to jump to any section.

---

## Contents

1. [Master Domain Map](#1-master-domain-map)
2. [User Identity & Auth](#2-user-identity--auth)
3. [User Role Profiles](#3-user-role-profiles)
4. [Expert Domain Taxonomy](#4-consultant-domain-taxonomy)
5. [Professional Background](#5-professional-background)
6. [Service Plans](#6-service-plans)
7. [Plan Curriculum Content](#7-plan-curriculum-content)
8. [Availability & Slots](#8-availability--slots)
9. [Bookings — Consultation & Mentorship](#9-bookings--consultation--mentorship)
10. [Bookings — Webinar & Class](#10-bookings--webinar--class)
11. [Appointment — The Pivot Model](#11-appointment--the-pivot-model)
12. [Session Infrastructure](#12-session-infrastructure)
13. [Documents & Expert Verification](#13-documents--consultant-verification)
14. [Collaboration System](#14-collaboration-system)
15. [Payment System](#15-payment-system)
16. [Referral System](#16-referral-system)
17. [Expert Payouts & Tax](#17-consultant-payouts--tax)
18. [Enterprise Core — Org & Membership](#18-enterprise-core--org--membership)
19. [Enterprise Billing & Programs](#19-enterprise-billing--programs)
20. [Enterprise Invoicing & Org Payouts](#20-enterprise-invoicing--org-payouts)
21. [Three-Ledger Accounting](#21-three-ledger-accounting)
22. [Support & Feedback](#22-support--feedback)
23. [Moderation](#23-moderation)
24. [Compliance, HRIS & System](#24-compliance-hris--system)
25. [Enum Reference Table](#25-enum-reference-table)

---

## 1. Master Domain Map

How all 24 domain groups connect to each other.

```mermaid
flowchart TD
    subgraph Identity["Identity & Auth"]
        User
        Account
        Session
    end
    subgraph Profiles["Role Profiles"]
        ExpertProfile
        LearnerProfile
        OrgWorkspaceProfile
    end
    subgraph Taxonomy["Domain Taxonomy"]
        ExpertiseDomain
        ExpertiseSubDomain
        ExpertiseTag
        Topic
    end
    subgraph Background["Professional Background"]
        WorkExperience
        Certification
        Education
        Achievement
    end
    subgraph Plans["Service Plans"]
        ConsultationPlan
        MentorshipPlan
        WebinarPlan
        ClassPlan
    end
    subgraph Bookings["Bookings"]
        Consultation
        Mentorship
        Webinar
        Class
        Trial
    end
    subgraph Core["Appointment Core"]
        Appointment
        AppointmentOccurrence
        Meeting
        Recording
    end
    subgraph Docs["Documents"]
        AppointmentDocument
        PlanMaterial
        ExpertProfileVerification
    end
    subgraph Collab["Collaboration"]
        Collaborator
    end
    subgraph Pay["Payments"]
        Payment
        PaymentLeg
        Refund
        Dispute
        Invoice
    end
    subgraph Earn["Payouts & Earnings"]
        ExpertEarnings
        Payout
        TDSRecord
    end
    subgraph Ref["Referral"]
        ReferralCode
        ReferralCredit
    end
    subgraph Ent["Enterprise"]
        Organization
        OrgMembership
        BillingAccount
        Contract
        Program
    end
    subgraph Ledgers["Accounting Ledgers"]
        UsageLedgerEntry
        LedgerAccount
        LedgerEntry
    end
    subgraph Support["Support & Moderation"]
        SupportCase
        ModerationReport
    end
    subgraph Compliance["Compliance & System"]
        ConsentArtifact
        HrisConfig
    end

    Identity --> Profiles
    Profiles --> Plans
    Profiles --> Background
    Profiles --> Taxonomy
    Plans --> Bookings
    Bookings --> Core
    Core --> Docs
    Plans --> Collab
    Core --> Pay
    Pay --> Earn
    Pay --> Ledgers
    Ent --> Pay
    Ent --> Ledgers
    Identity --> Ref
    Identity --> Support
    Identity --> Compliance
    Ent --> Compliance
```

---

## 2. User Identity & Auth

The central `User` model and BetterAuth supporting tables.

```mermaid
erDiagram
    User {
        string id
        string email
        string name
        string phone
        PlatformRole role
        boolean emailVerified
        boolean onboardingCompleted
        string timezone
        string expertProfileId
        string learnerProfileId
        string orgWorkspaceProfileId
    }
    Account {
        string id
        string userId
        string providerId
        string accountId
        string accessToken
        string refreshToken
    }
    Session {
        string id
        string token
        string userId
        datetime expiresAt
        string ipAddress
    }
    Verification {
        string id
        string identifier
        string value
        datetime expiresAt
    }
    SsoProvider {
        string id
        string issuer
        string providerId
        string organizationId
        string domain
        string userId
        string oidcConfig
        boolean domainVerified
    }
    TwoFactor {
        string id
        string userId
        boolean verified
        int failedVerificationCount
        datetime lockedUntil
    }
    CookiePreference {
        string id
        string userId
        boolean essential
        boolean analytics
        boolean marketing
        boolean functional
    }
    NotificationPreference {
        string id
        string userId
        boolean allNotifications
        boolean emailEnabled
        boolean inAppEnabled
        boolean appointmentReminders
        boolean quietHoursEnabled
    }

    User ||--o{ Account : "has"
    User ||--o{ Session : "has"
    User ||--o| TwoFactor : "has"
    User ||--o| CookiePreference : "has"
    User ||--o| NotificationPreference : "has"
    User ||--o{ SsoProvider : "has"
```

---

## 3. User Role Profiles

One `User` can hold multiple profile types. `ExpertProfile` and `LearnerProfile` can co-exist on the same account.

```mermaid
erDiagram
    User {
        string id
        PlatformRole role
        string expertProfileId
        string learnerProfileId
        string staffProfileId
        string adminProfileId
        string orgWorkspaceProfileId
    }
    ExpertProfile {
        string id
        string userId
        string domainId
        ScheduleType scheduleType
        ExpertVerificationStatus verificationStatus
        boolean isVerified
        float rating
        int totalRevenue
        int pendingRevenue
        boolean isIndependent
        int maxActivePlanClients
    }
    LearnerProfile {
        string id
        string userId
        CareerStage careerStage
        BudgetPreference budgetPreference
        boolean isIndependent
    }
    StaffProfile {
        string id
        string userId
        string department
        string position
    }
    AdminProfile {
        string id
        string userId
    }
    OrgWorkspaceProfile {
        string id
        string userId
    }

    User ||--o| ExpertProfile : "is expert"
    User ||--o| LearnerProfile : "is learner"
    User ||--o| StaffProfile : "is staff"
    User ||--o| AdminProfile : "is admin"
    User ||--o| OrgWorkspaceProfile : "is org operator"
```

---

## 4. Expert Domain Taxonomy

How experts categorise their expertise and how plans are tagged.

```mermaid
erDiagram
    ExpertProfile {
        string id
        string domainId
    }
    ExpertiseDomain {
        string id
        string name
    }
    ExpertiseSubDomain {
        string id
        string name
        string domainId
    }
    ExpertiseTag {
        string id
        string name
        string domainId
    }
    Topic {
        string id
        string name
    }
    ExpertReview {
        string id
        string expertProfileId
        string learnerProfileId
        int rating
    }

    ExpertiseDomain ||--|{ ExpertiseSubDomain : "has"
    ExpertiseDomain ||--|{ ExpertiseTag : "has"
    ExpertProfile }o--|| ExpertiseDomain : "primary domain"
    ExpertProfile }o--o{ ExpertiseSubDomain : "tagged"
    ExpertProfile }o--o{ ExpertiseTag : "tagged"
    ExpertProfile ||--o{ ExpertReview : "receives"
    Topic }o--o{ ConsultationPlan : "on plan"
    Topic }o--o{ MentorshipPlan : "on plan"
    Topic }o--o{ WebinarPlan : "on plan"
    Topic }o--o{ ClassPlan : "on plan"
```

`ExpertReview` is the public reputation rail and #1300 gave it companions that the diagram above omits for space: `ExpertReviewRevision` (one append-only row per superseded version of a review's text) and the enums `ReviewTrack` (`ONE_TO_ONE` or `GROUP`), `RatingCause` (what a rater says drove a low score, shared with `AppointmentFeedback`) and `ReviewActor` (`AUTHOR` or `MODERATION`, who removed a review or its reply). Every staff act on a review or a private rating is a `ModerationAction` row, which since #1562 no longer needs a report behind it. The `ScoringSnapshot` model that #1542 added was dropped by #1566. The reference for all of them is [`docs/reviews/`](../reviews/README.md), and the column-by-column list is [`docs/reviews/06-schema-reference.md`](../reviews/06-schema-reference.md).

---

## 5. Professional Background

All consolidated at `User` level (not profile level) for DRY principle. `Achievement` is expert-only.

```mermaid
erDiagram
    User {
        string id
    }
    WorkExperience {
        string id
        string userId
        string company
        string companyDomain
        string title
        datetime startDate
        datetime endDate
        boolean isCurrent
    }
    Certification {
        string id
        string userId
        string name
        string issuingOrganization
        datetime issueDate
        datetime expiryDate
        string credentialUrl
    }
    Education {
        string id
        string userId
        string institution
        string degree
        string fieldOfStudy
        int startYear
        int endYear
    }
    Achievement {
        string id
        string expertProfileId
        AchievementType achievementType
        string title
        string url
    }
    ExpertProfile {
        string id
        string userId
    }

    User ||--o{ WorkExperience : "career history"
    User ||--o{ Certification : "certifications"
    User ||--o{ Education : "education"
    ExpertProfile ||--o{ Achievement : "portfolio"
    User ||--o| ExpertProfile : "is expert"
```

---

## 6. Service Plans

Four plan types. All owned by `ExpertProfile`, optionally also by `Organization`. Visibility controls marketplace exposure, and `archivedAt` withdraws a plan from sale without deleting the terms past bookings still resolve against.

All four carry the same buyer-facing content shape — `subtitle`, `targetAudience`, `whatsIncluded`, `imageUrl`, `slug`, a `PlanLevel` `level`, and a polymorphic `PlanFaq` child list. See [offerings](../booking/02-event-types-and-validation.md).

```mermaid
erDiagram
    ExpertProfile {
        string id
    }
    Organization {
        string id
    }
    ConsultationPlan {
        string id
        string expertProfileId
        string organizationId
        string title
        string subtitle
        string[] targetAudience
        string[] whatsIncluded
        int pricePaise
        float durationInHours
        PlanLevel level
        OrgPlanVisibility visibility
        datetime archivedAt
    }
    MentorshipPlan {
        string id
        string expertProfileId
        string organizationId
        string title
        string subtitle
        string[] targetAudience
        string[] whatsIncluded
        int pricePaise
        int sessionsPerWeek
        int durationInMonths
        int totalSessions
        boolean trialEnabled
        int trialDurationMinutes
        int trialPricePaise
        PlanLevel level
        OrgPlanVisibility visibility
        datetime archivedAt
    }
    WebinarPlan {
        string id
        string expertProfileId
        string organizationId
        string title
        string subtitle
        string[] targetAudience
        string[] whatsIncluded
        int pricePaise
        int maxParticipants
        float durationInHours
        boolean certificateProvided
        PlanLevel level
        OrgPlanVisibility visibility
        datetime archivedAt
    }
    ClassPlan {
        string id
        string expertProfileId
        string organizationId
        string title
        string subtitle
        string[] targetAudience
        string[] whatsIncluded
        int pricePaise
        int sessionsPerWeek
        int durationInMonths
        int totalSessions
        int maxParticipants
        boolean certificateProvided
        PlanLevel level
        OrgPlanVisibility visibility
        datetime archivedAt
    }
    PlanMaterial {
        string id
        string consultationPlanId
        string mentorshipPlanId
        string webinarPlanId
        string classPlanId
        string fileName
        int order
    }
    PlanFaq {
        string id
        string consultationPlanId
        string mentorshipPlanId
        string webinarPlanId
        string classPlanId
        string question
        string answer
        int order
    }

    ExpertProfile ||--o{ ConsultationPlan : "offers"
    ExpertProfile ||--o{ MentorshipPlan : "offers"
    ExpertProfile ||--o{ WebinarPlan : "offers"
    ExpertProfile ||--o{ ClassPlan : "offers"
    Organization ||--o{ ConsultationPlan : "owns (optional)"
    Organization ||--o{ MentorshipPlan : "owns (optional)"
    Organization ||--o{ WebinarPlan : "owns (optional)"
    Organization ||--o{ ClassPlan : "owns (optional)"
    ConsultationPlan ||--o{ PlanMaterial : "materials"
    MentorshipPlan ||--o{ PlanMaterial : "materials"
    WebinarPlan ||--o{ PlanMaterial : "materials"
    ClassPlan ||--o{ PlanMaterial : "materials"
    ConsultationPlan ||--o{ PlanFaq : "faqs"
    MentorshipPlan ||--o{ PlanFaq : "faqs"
    WebinarPlan ||--o{ PlanFaq : "faqs"
    ClassPlan ||--o{ PlanFaq : "faqs"
```

---

## 7. Plan Curriculum Content

Session-by-session curriculum outline for Mentorship and Class plans.

The two tables are deliberately kept separate rather than collapsed into one polymorphic model: a class module is a unit of syllabus delivered to a cohort while a mentorship session is one appointment in a 1:1 engagement, and the two are free to diverge as the products do. Both carry the same shape today, including `sectionLabel` — the free-text "Week 1" / "Sprint 2" heading that groups adjacent items under one label while `order` still drives sequence. See [offerings](../booking/02-event-types-and-validation.md).

```mermaid
erDiagram
    MentorshipPlan {
        string id
        string title
        int sessionsPerWeek
        int durationInMonths
        int totalSessions
    }
    MentorshipContent {
        string id
        string mentorshipPlanId
        string title
        string sectionLabel
        string[] outcomes
        string contentType
        string contentUrl
        int order
        float hoursAllotted
    }
    ClassPlan {
        string id
        string title
        int sessionsPerWeek
        int durationInMonths
        int totalSessions
    }
    ClassContent {
        string id
        string classPlanId
        string title
        string sectionLabel
        string[] outcomes
        string contentType
        string contentUrl
        int order
        float hoursAllotted
    }

    MentorshipPlan ||--o{ MentorshipContent : "session outline"
    ClassPlan ||--o{ ClassContent : "session outline"
```

---

## 8. Availability & Slots

How expert availability windows become booked appointment slots.

```mermaid
erDiagram
    ExpertProfile {
        string id
    }
    AvailabilityWindowWeekly {
        string id
        string expertProfileId
        DayOfWeek startDay
        int startTimeUtc
        DayOfWeek endDay
        int endTimeUtc
        int utcOffsetMinutes
    }
    AvailabilityWindowCustom {
        string id
        string expertProfileId
        datetime startsAt
        datetime endsAt
    }
    AppointmentOccurrence {
        string id
        string appointmentId
        datetime startsAt
        datetime endsAt
        boolean isTentative
        OccurrenceCompletionStatus completionStatus
        datetime completedAt
    }
    Meeting {
        string id
        string slotOfAppointmentId
        string streamCallId
        MeetingProvider platform
        boolean isRecording
        datetime endedAt
        string endedReason
        int extendedSeconds
        int extensionsUsed
    }
    Recording {
        string id
        string meetingId
        RecordingStorageType storageType
        RecordingStatus status
        string streamRecordingId
        string supabasePath
        datetime streamUrlExpiresAt
        datetime transferredAt
    }

    ExpertProfile ||--o{ AvailabilityWindowWeekly : "weekly windows"
    ExpertProfile ||--o{ AvailabilityWindowCustom : "custom windows"
    AppointmentOccurrence ||--o| Meeting : "live session"
    Meeting ||--o{ Recording : "recordings"
```

> **Key invariant**: `startTimeUtc` and `endTimeUtc` are stored as **integer minutes since midnight UTC** (0–1439). The 30-minute atomic slot is the fundamental booking unit.

---

## 9. Bookings — Consultation & Mentorship

The request-to-approval-to-payment state machine for 1-on-1 services.

```mermaid
erDiagram
    LearnerProfile {
        string id
    }
    ConsultationPlan {
        string id
        string expertProfileId
        int pricePaise
    }
    Consultation {
        string id
        string consultationPlanId
        string requestedById
        AppointmentStatus status
        BookingSource bookingSource
        bigint agreedPricePaise
        string requestFingerprint
        string pendingPaymentUrl
        CancellationReason cancellationReason
        datetime cancelledAt
    }
    MentorshipPlan {
        string id
        string expertProfileId
        int pricePaise
        boolean trialEnabled
        int trialPricePaise
        int sessionsPerWeek
        int durationInMonths
    }
    Mentorship {
        string id
        string mentorshipPlanId
        string requestedById
        AppointmentStatus status
        BookingSource bookingSource
        string pendingPaymentUrl
        datetime schedulingPeriodStartsAt
        datetime schedulingPeriodEndsAt
    }
    Trial {
        string id
        string learnerProfileId
        string expertProfileId
        string mentorshipPlanId
        string appointmentId
        string convertedToMentorshipId
        string organizationId
        string pendingPaymentUrl
        string paymentId
        bigint agreedPricePaise
        TrialStatus status
    }
    PlatformPricingConfig {
        string id
        int minTrialPricePaise
    }
    PlatformVideoConfig {
        string id
        string callTargetResolution
        string recordingQuality
        string screenshareTargetResolution
    }

    LearnerProfile ||--o{ Consultation : "requests"
    ConsultationPlan ||--o{ Consultation : "booked under"
    LearnerProfile ||--o{ Mentorship : "requests"
    MentorshipPlan ||--o{ Mentorship : "booked under"
    LearnerProfile ||--o{ Trial : "trial"
    MentorshipPlan ||--o{ Trial : "trialled"
    Trial ||--o| Mentorship : "converts to"
```

`Consultation.agreedPricePaise` and `Trial.agreedPricePaise` hold the price (paise, `BigInt`) the request was made at. They are nullable: a null row predates the column and reads the plan. The sidecar CHECKs `consultation_agreed_price_valid` and `trial_agreed_price_valid` in `prisma/sql/check-constraints.sql` require a price of at least 0 when set. The length is not stored; it is read from the session the booking holds. The rules and readers are in [Booking schema reference](../booking/21-schema-reference.md).

---

## 10. Bookings — Webinar & Class

Group sessions. Many learners share one Appointment row (many-to-one booking).

```mermaid
erDiagram
    WebinarPlan {
        string id
        string expertProfileId
        int pricePaise
        int maxParticipants
        boolean certificateProvided
        boolean waitlistEnabled
        int waitlistMax
    }
    Webinar {
        string id
        string webinarPlanId
        ScheduledEventStatus status
        string feedbackSummary
    }
    ClassPlan {
        string id
        string expertProfileId
        int pricePaise
        int maxParticipants
        int totalSessions
        boolean certificateProvided
        boolean waitlistEnabled
        int waitlistMax
    }
    ClassBatch["Class"] {
        string id
        string classPlanId
        ScheduledEventStatus status
        datetime schedulingPeriodStartsAt
        datetime schedulingPeriodEndsAt
    }
    WebinarPlan ||--o{ Webinar : "schedules instances"
    ClassPlan ||--o{ ClassBatch : "runs cohorts"
```

`Webinar.maxParticipants` and `Class.maxParticipants` are nullable per-instance
capacity overrides; null inherits the plan's value. See
[the capacity section of the booking docs](../booking/02-event-types-and-validation.md).

`WebinarPlan.waitlistEnabled` (default true) and `waitlistMax` (null means the
200-seat ceiling; the sidecar CHECKs `webinar_plan_waitlist_max_min` and
`class_plan_waitlist_max_min` require at least 1, and Zod caps it at 200) switch
the notify-me list on or off per plan, on `ClassPlan` too.

`AppointmentWaitlist` holds one notify-only row per learner per sold-out event
(`@@unique([appointmentId, userId])`, so a learner is on an event's list once).
Its columns are `appointmentId` and `userId` (both `onDelete: Cascade`, which
never fires because users are scrubbed, not deleted), `planKind` (`WEBINAR` or
`CLASS`, sidecar CHECK `appointment_waitlist_plan_kind_chk`), `planId`, `status`
(the existing `BackupInterestStatus`: `WAITING`, `NOTIFIED`, `BOOKED`,
`EXPIRED`), `createdAt`, `updatedAt`, `notifiedAt` and `bookedAt`. The sidecar
CHECKs `appointment_waitlist_notified_at_chk` and
`appointment_waitlist_booked_at_chk` require the timestamp that matches
`NOTIFIED` and `BOOKED`. Nothing is reserved by a row. See
[the event seat waitlist decision](../decisions/2026-11-07-event-seat-waitlist.md).

---

## 11. Appointment — The Pivot Model

`Appointment` links every booking type to its slots and payments. Group events (webinar/class) share one Appointment row across all registrants.

```mermaid
erDiagram
    Appointment {
        string id
        AppointmentsType appointmentType
        string consultationId
        string mentorshipId
        string webinarId
        string classId
        string organizationId
    }
    Consultation {
        string id
        AppointmentStatus status
    }
    Mentorship {
        string id
        AppointmentStatus status
    }
    Webinar {
        string id
        ScheduledEventStatus status
    }
    ClassBatch["Class"] {
        string id
        ScheduledEventStatus status
    }
    Trial {
        string id
        TrialStatus status
        string appointmentId
    }
    AppointmentOccurrence {
        string id
        string appointmentId
        datetime startsAt
        datetime endsAt
        boolean isTentative
        OccurrenceCompletionStatus completionStatus
    }
    Payment {
        string id
        string appointmentId
        string userId
        PaymentStatus paymentStatus
        int amount
    }
    AppointmentDocument {
        string id
        string appointmentId
        DocumentReviewStatus reviewStatus
        DocumentUploadRole uploadedByRole
    }

    Consultation ||--o| Appointment : "1-to-1"
    Mentorship ||--o{ Appointment : "1-to-many sessions"
    Webinar ||--o| Appointment : "shared by all registrants"
    ClassBatch ||--o{ Appointment : "one per session"
    Trial ||--o| Appointment : "free session"
    Appointment ||--|{ AppointmentOccurrence : "1+ time slots"
    Appointment ||--o{ Payment : "paid via"
    Appointment ||--o{ AppointmentDocument : "docs"
```

---

## 12. Session Infrastructure

The Stream.io video layer and dual-storage recording system.

```mermaid
erDiagram
    AppointmentOccurrence {
        string id
        OccurrenceCompletionStatus completionStatus
    }
    Meeting {
        string id
        string slotOfAppointmentId
        string streamCallId
        MeetingProvider platform
        boolean isRecording
        string recordingStartedBy
        datetime recordingStartedAt
        datetime endedAt
        string endedReason
        int extendedSeconds
        int extensionsUsed
    }
    Recording {
        string id
        string meetingId
        string organizationId
        string title
        RecordingStorageType storageType
        RecordingStatus status
        int durationInMinutes
        string streamRecordingId
        string streamCallId
        string supabaseUrl
        string supabasePath
        string thumbnailUrl
        datetime streamUrlExpiresAt
        datetime transferredAt
    }

    AppointmentOccurrence ||--o| Meeting : "one session"
    Meeting ||--o{ Recording : "recordings"
```

> **Dual storage**: `STREAM_S3` = temporary 2-week storage (free tier). `SUPABASE` = permanent (premium). `RecordingStatus` lifecycle: RECORDING → PROCESSING → READY → TRANSFERRING → AVAILABLE.

---

## 13. Documents & Expert Verification

```mermaid
erDiagram
    Appointment {
        string id
    }
    AppointmentDocument {
        string id
        string appointmentId
        string rootDocumentId
        string responseToDocumentId
        int versionNo
        string fileName
        string storagePath
        string fileUrl
        boolean isStorageMissing
        DocumentReviewStatus reviewStatus
        DocumentUploadRole uploadedByRole
        string reviewedById
        datetime reviewedAt
        datetime deletedAt
    }
    ExpertProfile {
        string id
        ExpertVerificationStatus verificationStatus
    }
    ExpertProfileVerification {
        string id
        string expertProfileId
        ProfileVerificationStatus status
        datetime submittedAt
        datetime reviewedAt
        string reviewedById
        string rejectionReason
        string feedbackDetails
    }
    ProfileVerificationDocument {
        string id
        string verificationId
        string fileName
        boolean isValid
        string staffFeedback
        string description
    }

    Appointment ||--o{ AppointmentDocument : "session docs"
    AppointmentDocument ||--o{ AppointmentDocument : "threadVersions / responseToDocument"
    ExpertProfile ||--o{ ExpertProfileVerification : "verification submissions"
    ExpertProfileVerification ||--o{ ProfileVerificationDocument : "supporting docs"
```

---

## 14. Collaboration System

Co-presenters and crew with revenue shares on webinar and class plans. One `Collaborator` row is one period of one expert on one plan's team: exactly one of `webinarPlanId` and `classPlanId` is set, and an expert may hold many ended rows on a plan and one live one. The rules Prisma cannot express (the partial unique indexes, the transition and caps triggers) are listed in [the collaborators schema page](../collaborators/01-database-schema.md).

```mermaid
erDiagram
    ExpertProfile {
        string id
    }
    User {
        string id
    }
    WebinarPlan {
        string id
        string expertProfileId
    }
    ClassPlan {
        string id
        string expertProfileId
    }
    Collaborator {
        string id
        string expertProfileId
        CollaboratorType collaboratorType
        string webinarPlanId
        string classPlanId
        CollaboratorRole role
        CollaboratorTier tier
        int revenueShareBps
        CollaboratorStatus status
        string invitedById
        datetime acceptedAt
        datetime endedAt
        string endedByUserId
        datetime respondedAt
    }

    WebinarPlan ||--o{ Collaborator : "has collaborators"
    ClassPlan ||--o{ Collaborator : "has collaborators"
    ExpertProfile ||--o{ Collaborator : "collaborates on"
    ExpertProfile ||--o{ Collaborator : "invited"
    User ||--o{ Collaborator : "ended"
```

---

## 15. Payment System

Two-phase commit: tentative slot created pre-payment, confirmed on webhook. Multi-leg funding for stacked payment sources.

```mermaid
erDiagram
    Payment {
        string id
        string userId
        string appointmentId
        string organizationId
        string billingAccountId
        string billableToOrgInvoiceId
        string discountCodeId
        PaymentGateway paymentGateway
        PaymentStatus paymentStatus
        int amount
        int originalAmount
        int taxAmount
        boolean isInternational
        string buyerCountry
    }
    PaymentLeg {
        string id
        string paymentId
        PaymentLegSource source
        int amountPaise
        string sourceRef
    }
    Refund {
        string id
        string paymentId
        RefundStatus status
        int amount
        PaymentGateway paymentGateway
        string refundId
    }
    Dispute {
        string id
        string paymentId
        string walletTopUpId
        string invoiceReceiptId
        string parkedCaptureId
        string organizationId
        string walletTopUpId
        string invoiceReceiptId
        string parkedCaptureId
        string organizationId
        DisputeStatus status
        int amount
        datetime dueAt
        string disputeId
    }
    Invoice {
        string id
        string paymentId
        string invoiceNumber
        PaymentStatus status
        int amount
        int taxAmount
        string hsnCode
    }
    WebhookEvent {
        string id
        string provider
        string eventId
        string eventType
        boolean processed
        datetime receivedAt
    }
    DiscountCode {
        string id
        string code
        DiscountType discountType
        int percentBps
        bigint amountPaise
        boolean isActive
        int currentUses
        int maxUses
        datetime expiresAt
    }

    Payment ||--o{ PaymentLeg : "funding legs"
    Payment ||--o{ Refund : "refunds"
    Payment ||--o{ Dispute : "disputes"
    Payment ||--o| Invoice : "invoice"
    Payment }o--o| DiscountCode : "discount applied"
```

---

## 16. Referral System

User acquisition via referral codes, with credit pools applied as payment legs.

```mermaid
erDiagram
    User {
        string id
    }
    ReferralCode {
        string id
        string userId
        string code
        string customCode
        int referrerReward
        int refereeReward
        int totalReferrals
        int successfulReferrals
        boolean isActive
    }
    Referral {
        string id
        string referralCodeId
        string referredUserId
        ReferralStatus status
        datetime qualifiedAt
        int referrerRewardAmount
        int refereeRewardAmount
    }
    ReferralCredit {
        string id
        string userId
        CreditSource source
        int amount
        int usedAmount
        int remainingAmount
        datetime expiresAt
    }
    ReferralCreditUsage {
        string id
        string creditId
        string paymentId
        int amount
        int originalAmount
        int restoredAmount
    }

    User ||--o| ReferralCode : "owns code"
    ReferralCode ||--o{ Referral : "tracks"
    User ||--o| Referral : "was referred"
    User ||--o{ ReferralCredit : "earns credits"
    ReferralCredit ||--o{ ReferralCreditUsage : "applied to"
    ReferralCreditUsage }o--|| Payment : "used on payment"
```

---

## 17. Expert Payouts & Tax

Earnings lifecycle from payment → hold → payout → TDS deduction → bank transfer.

```mermaid
erDiagram
    ExpertProfile {
        string id
        ResidencyStatus residencyStatus
        float tdsRate
        MsmeStatus msmeStatus
        PayoutArrangement payoutArrangement
    }
    ExpertEarnings {
        string id
        string expertProfileId
        string paymentId
        string payoutId
        int grossAmount
        int platformFee
        int expertShare
        int refundedShareAmount
        EarningRole role
        float sharePercentage
        EarningStatus status
        datetime holdUntilAt
        datetime paidAt
    }
    Payout {
        string id
        string expertProfileId
        PayoutStatus status
        PayoutMethod method
        int amount
        int tdsDeducted
        int netAmount
        float tdsRateApplied
        string tdsFinancialYear
        string batchId
        datetime processedAt
        GatewayPayoutStatus gatewayStatus
        datetime gatewayStatusAt
    }
    ExpertEarningsReversal {
        string id
        string expertEarningsId
        bigint amountPaise
        bigint refundedTotalPaise
        EarningStatus fromStatus
        string payoutId
        EarningReversalCause cause
        string refundId
        string disputeId
        datetime createdAt
    }
    PayoutAccount {
        string id
        string expertProfileId
        PayoutAccountType accountType
        boolean isVerified
        boolean isDefault
        string razorpayContactId
        string razorpayFundAccId
    }
    ExpertTaxInfo {
        string id
        string expertProfileId
        boolean isPanVerified
        string gstin
        boolean isGstinVerified
        boolean isIndianResident
    }
    TDSRecord {
        string id
        string expertProfileId
        string payoutId
        string financialYear
        int quarter
        int tdsDeducted
        float tdsRate
        boolean isReportedInForm26Q
        datetime form26QFilingDate
    }
    TdsAdjustment {
        string id
        string expertProfileId
        string tdsRecordId
        string payoutId
        string refundId
        string financialYear
        int quarter
        int amountPaise
        boolean isReportedInForm26Q
    }

    ExpertProfile ||--o{ ExpertEarnings : "earns"
    ExpertProfile ||--o{ Payout : "batch payouts"
    ExpertProfile ||--o{ PayoutAccount : "bank accounts"
    ExpertProfile ||--o| ExpertTaxInfo : "tax info"
    ExpertProfile ||--o{ TDSRecord : "TDS records"
    ExpertProfile ||--o{ TdsAdjustment : "TDS reversals (refund)"
    Payout ||--o{ ExpertEarnings : "batches"
    Payout ||--o{ TDSRecord : "triggers TDS"
    ExpertEarnings ||--o{ ExpertEarningsReversal : "each reversal"
    Payout |o--o{ ExpertEarningsReversal : "the payout the earning was in when it was reversed"
```

> **Earning reversals.** `ExpertEarningsReversal` is append-only: one row per change to an
> earning's `refundedSharePaise`, carrying the earning's total after it, the status the change
> pinned and the `Refund` or `Dispute` behind it. `fromStatus = PAID` is what says the money had
> been paid: a reversal may name no payout, and a BATCHED earning names its payout before any money
> is sent. When the
> rows' amounts sum to less than `refundedSharePaise`, the difference was changed with no row. `gatewayStatus` on
> `ExpertPayout` and `OrganizationPayout` is RazorpayX's own last status, stored only forward
> (see `docs/finance/40-payouts/04-razorpayx.md`).

> **#778 §D refund-tax reversals.** `TdsAdjustment` posts a negative line in the
> revised 26Q/27Q when previously-withheld TDS is reversed on refund.
> `CreditNote` (Sec 34 / CGST Rule 53) is the org-side
> refund document — see section 20 (Enterprise Invoicing).

---

## 18. Enterprise Core — Org & Membership

An Organization can sponsor employees (`canSponsor`) and/or host experts (`canHost`). `OrgMembership` is the only membership table.

```mermaid
erDiagram
    Organization {
        string id
        string name
        string slug
        OrgStatus status
        boolean canSponsor
        boolean canHost
        boolean isPublic
        string billingAccountId
        string gstin
        GstRegStatus gstRegStatus
        DataRegion dataResidencyRegion
        Currency contractCurrency
        boolean requiresPO
        int paymentTermsDays
        string parentId
    }
    OrgMembership {
        string id
        string userId
        string organizationId
        string learnerProfileId
        string expertProfileId
        OrgRole role
        MemberStatus status
        PayoutRecipient payoutRecipient
        string rateCardOverrideId
        boolean isExclusive
        string departmentLabel
    }
    Invitation {
        string id
        string organizationId
        string inviterId
        string userId
        string email
        string status
        datetime expiresAt
    }
    OrganizationSSOSettings {
        string id
        string organizationId
        boolean enforceSSO
        OrgRole defaultPersonaForAutoJoin
        int version
    }
    OrgDomainClaim {
        string id
        string organizationId
        string domain
        string verificationToken
        datetime verifiedAt
    }
    OrgAuditLog {
        string id
        string organizationId
        OrgAuditCategory category
        string action
        string actorOrgMembershipId
    }

    Organization ||--o{ OrgMembership : "typed members"
    Organization ||--o{ Invitation : "pending invites"
    Organization ||--o| OrganizationSSOSettings : "SSO"
    Organization ||--o{ OrgDomainClaim : "domain claims"
    Organization ||--o{ OrgAuditLog : "audit trail"
    Organization ||--o{ OrgInvoiceCounter : "fiscal-year seq"
    User ||--o{ OrgMembership : "member of orgs"
```

### 18.1 New 2026-05-15 fields on `Organization`

Added by the Round-3 close-out PR to close enterprise procurement +
India-statutory gaps:

| Field                        | Type                        | Purpose                                                                                                                           |
| ---------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `supportContactEmail`        | `String? @db.VarChar(255)`  | Routed via Novu when set.                                                                                                         |
| `escalationContactEmail`     | `String? @db.VarChar(255)`  | Used by SLA-breach alerts only.                                                                                                   |
| `invoiceNumberPrefix`        | `String?`                   | Per-org override for the human-readable invoice prefix. Null → slug-derived. Used by `lib/payments/billing/invoice-numbering.ts`. |
| `msmeStatus`                 | `MsmeStatus @default(NONE)` | Mirrors `ExpertProfile.msmeStatus`. Drives the 15/45-day deadline at org-payout creation.                                         |
| `msmeWrittenAgreementOnFile` | `Boolean @default(false)`   | Mirrors `ExpertProfile.writtenAgreementWithFamiliarise`.                                                                          |

---

## 19. Enterprise Billing & Programs

Commercial structure: `BillingAccount` → `Contract` → `Program` → `ProgramAssignment` → `BookingUtilization`. Each link adds a layer of budget control.

> **v2 (#777/#779) additions shown above:** `Contract` self-supersession chain
> (`supersededByContractId` @unique + `supersessionReason`) for amend/renew/
> terminate-replace; `Contract.autoRenew` + `autoRenewedAt` (renewal cron claim
> gate); `Program.configLockedAt` (money-config lock, stamped at first
> assignment) + `archivedAt` (soft-delete); `ProgramAssignment.status`
> (`AssignmentStatus`) + `consumedPaise` (CREDIT*POOL money-meter) +
> `rolledToAssignmentId` @unique self-relation (cycle-engine rollover);
> `LicensedSeatConfig`/`CreditPoolConfig.{overageSurchargeBps,
maxOveragePerCyclePaise}` (surcharge + circuit-breaker); `OverageEvent`
> (append-only over-cap charge ledger, `basePaise`+`surchargePaise`=`marginalPaise`);
> and `BillingAccount.{minBalancePaise, autoTopUpLastFiredAt}` (notify-only
> wallet floor + its alert cooldown). Top-up lifecycle is
> `WalletTopUp` (PENDING→CONFIRMED/FAILED) — the wallet \_balance* itself is a
> credit-normal liability in the double-entry ledger, not a standalone table.

```mermaid
erDiagram
    BillingAccount {
        string id
        string ownerOrgId
        FundingSource fundingSource
        int walletBalancePaise
        int creditLimitPaise
        int minBalancePaise
        datetime autoTopUpLastFiredAt
        string billingEmail
        Currency currency
    }
    WalletTopUp {
        string id
        string billingAccountId
        string providerOrderId
        string providerPaymentId
        int amountPaise
        WalletTopUpStatus status
        datetime confirmedAt
        datetime capturedAt
    }
    Contract {
        string id
        string organizationId
        string billingAccountId
        string purchaseOrderId
        ContractStatus status
        int paymentTermsDays
        boolean autoRenew
        datetime autoRenewedAt
        string supersededByContractId
        ContractSupersessionReason supersessionReason
        datetime supersededAt
        datetime effectiveFrom
        datetime effectiveTo
    }
    BillingSubscription {
        string id
        string contractId
        SubscriptionModel model
        BillingCycle cycle
        int activeSeatCount
        datetime currentCycleStart
        datetime currentCycleEnd
        datetime nextInvoiceAt
    }
    RateCard {
        string id
        string ownerOrgId
        string ownerContractId
        int platformBps
        int orgBps
        int expertBps
        datetime effectiveFrom
        datetime effectiveTo
    }
    Program {
        string id
        string contractId
        ProgramType type
        ProgramStatus status
        string name
        datetime configLockedAt
        datetime archivedAt
    }
    ProgramExpertAllowlist {
        string id
        string programId
        string expertProfileId
    }
    LicensedSeatConfig {
        string programId
        int ratePerSeatPaise
        BillingCycle cycle
        int coveredEngagementsPerCycle
        OverageBehavior overageBehavior
        int overageSurchargeBps
        int maxOveragePerCyclePaise
        int priceCapPerEngagementPaise
        int activeSeatCount
    }
    CreditPoolConfig {
        string programId
        BillingCycle cycle
        int creditsPerCycle
        int minimumCreditsPerPeriod
        OverageBehavior overageBehavior
        int overageSurchargeBps
        int maxOveragePerCyclePaise
    }
    ProgramAssignment {
        string id
        string programId
        string orgMembershipId
        AssignmentStatus status
        datetime periodStart
        datetime periodEnd
        int engagementsUsed
        int consumedPaise
        int overageCount
        string rolledToAssignmentId
        datetime rolledAt
    }
    OverageEvent {
        string id
        string programAssignmentId
        string bookingUtilizationId
        string batchKey
        OverageBehavior overageBehavior
        int basePaise
        int surchargePaise
        int marginalPaise
        OverageChargeStatus chargeStatus
        string paymentId
        string invoiceLineItemId
        datetime chargeTimedOutAt
    }
    BookingUtilization {
        string id
        string programAssignmentId
        string paymentId
        int engagementsConsumed
        int priceAtBookingPaise
        boolean wasOverage
        datetime reversedAt
    }

    BillingAccount ||--o{ WalletTopUp : "top-up lifecycle"
    BillingAccount ||--o{ Contract : "governs"
    BillingAccount ||--o| BillingSubscription : "billing cycle"
    Contract ||--o| Contract : "superseded by (amend/renew)"
    Contract ||--o{ Program : "contains"
    Contract ||--o{ RateCard : "rate cards"
    Contract ||--o| BillingSubscription : "subscription"
    Program ||--o| LicensedSeatConfig : "seat config"
    Program ||--o| CreditPoolConfig : "pool config"
    Program ||--o{ ProgramAssignment : "member assignments"
    ProgramAssignment ||--o| ProgramAssignment : "rolls to (cycle rollover)"
    ProgramAssignment ||--o{ BookingUtilization : "usage tracking"
    ProgramAssignment ||--o{ OverageEvent : "over-cap charges"
    BookingUtilization ||--o{ OverageEvent : "one per over-cap batch"
    OverageEvent ||--o| InvoiceLineItem : "CHARGE_ORG line"
    OverageEvent ||--o| Payment : "CHARGE_MEMBER side-payment"
    OrgMembership ||--o{ ProgramAssignment : "assigned to program"
```

---

## 20. Enterprise Invoicing & Org Payouts

Month-end invoice generation, GST/e-invoice (IRN), PO matching, and host-org revenue payouts.

> **Invoice numbering (CGST Rule 46).** `OrganizationInvoice.invoiceNumber`
> is per-org-scoped (`@@unique([organizationId, invoiceNumber])`) with
> the format `<PREFIX>-<FY>-<SEQ>` (e.g. `ACME-2026-0042`). `PREFIX` is
> `Organization.invoiceNumberPrefix` when set, else `slug.toUpperCase()`.
> `FY` is the Indian fiscal year (April–March). `SEQ` is a 4-digit
> zero-padded monotonic integer allocated atomically from the
> `OrgInvoiceCounter` table via `INSERT … ON CONFLICT … RETURNING`.
> Helper: `lib/payments/billing/invoice-numbering.ts:generateInvoiceNumber`.
>
> **OrgInvoiceCounter** (`org_invoice_counters` table) — primary key
> `(organizationId, fiscalYear)`, single column `nextSeq Int @default(1)`.
> The transactional UPSERT guarantees unbroken sequence per (org, FY)
> even under concurrent invoice creation.
>
> **`OrganizationInvoice.fiscalYear Int`** — set at issue time; never
> updated. Indexed via `@@index([organizationId, fiscalYear, issuedAt])`.

```mermaid
erDiagram
    Organization {
        string id
        string gstin
        boolean requiresPO
        int paymentTermsDays
    }
    PurchaseOrder {
        string id
        string organizationId
        string poNumber
        int totalAmountPaise
        int remainingAmountPaise
        PoStatus status
        datetime validUntil
    }
    OrganizationInvoice {
        string id
        string billingAccountId
        string organizationId
        string contractId
        string purchaseOrderId
        string invoiceNumber
        OrgInvoiceStatus status
        int subtotalPaise
        int igstPaise
        int cgstPaise
        int sgstPaise
        int totalPaise
        string irn
        IrpStatus irpStatus
        datetime dueDate
        datetime paidAt
        boolean autoGenerated
    }
    OrganizationEarnings {
        string id
        string organizationId
        string paymentId
        string orgPayoutId
        int orgSharePaise
        int platformFeePaise
        int expertSharePaise
        EarningStatus status
    }
    OrganizationPayout {
        string id
        string organizationId
        PayoutStatus status
        int amountPaise
        int tdsAmountPaise
        int netPayoutPaise
        datetime periodStart
        datetime periodEnd
        string gatewayPayoutId
    }
    OrganizationPayoutAccount {
        string id
        string organizationId
        string bankName
        string ifscCode
        OrgPayoutAccountStatus status
        string razorpayContactId
    }
    CreditNote {
        string id
        string creditNoteNumber
        int fiscalYear
        string organizationId
        string invoiceId
        string refundId
        int subtotalPaise
        int igstPaise
        int cgstPaise
        int sgstPaise
        int totalPaise
        CreditNoteStatus status
    }

    Organization ||--o{ PurchaseOrder : "raises POs"
    Organization ||--o{ OrganizationInvoice : "receives invoices"
    Organization ||--o{ CreditNote : "credit notes (Sec 34)"
    PurchaseOrder ||--o{ OrganizationInvoice : "covers invoice"
    OrganizationInvoice ||--o{ CreditNote : "adjusted by"
    Organization ||--o{ OrganizationEarnings : "earns (canHost)"
    Organization ||--o{ OrganizationPayout : "batch payouts"
    Organization ||--o| OrganizationPayoutAccount : "bank account"
    OrganizationPayout ||--o{ OrganizationEarnings : "batches"
```

---

## 21. Double-Entry Cash Ledger

> **Updated (#771 D1/D5).** The old "three single-entry logs"
> (`WalletEntry` + `FundingLedgerEntry` + `SettlementLedgerEntry`) collapsed
> into ONE balanced double-entry journal: every cash event is a
> `LedgerTransaction` whose `LedgerEntry` rows satisfy Σ(DEBIT) == Σ(CREDIT),
> and balances are DERIVED (sum of entries on a `LedgerAccount`). The append-only
> `LedgerEntry` journal is the source of truth; account balances are
> aggregated from it, never stored.
> `UsageLedgerEntry` (non-cash engagement counts) stays separate.
> `BillingAccount.walletBalancePaise` is retained only as a denormalized cache for the
> atomic-debit guard, asserted equal to the WALLET account balance nightly.

```mermaid
erDiagram
    UsageLedgerEntry {
        string id
        string programAssignmentId
        string orgMembershipId
        string paymentId
        int engagementsConsumed
        int priceAtBookingPaise
        boolean wasOverage
    }
    LedgerAccount {
        string id
        string organizationId
        string expertProfileId
        LedgerAccountKind kind
        Currency currency
    }
    LedgerTransaction {
        string id
        string idempotencyKey
        LedgerTransactionKind kind
        string paymentId
        string invoiceId
        string payoutId
        datetime postedAt
    }
    LedgerEntry {
        string id
        string transactionId
        string accountId
        LedgerDirection direction
        bigint amountPaise
    }
    LedgerReconciliationReport {
        string id
        string scope
        json summary
        json findings
        boolean ok
        int durationMs
        datetime runAt
    }

    LedgerAccount ||--o{ LedgerEntry : "postings"
    LedgerTransaction ||--o{ LedgerEntry : "balanced legs (ΣDr==ΣCr)"
```

| Table                        | Audience  | Purpose                                                                                                                          |
| ---------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `UsageLedgerEntry`           | Finance   | Engagements consumed per program assignment (non-cash)                                                                           |
| `LedgerAccount`              | Finance   | One account per (owner, `LedgerAccountKind`, currency) — CASH, WALLET, PLATFORM_FEE, ORG_PAYABLE, TDS_PAYABLE, GST_PAYABLE, etc. |
| `LedgerTransaction`          | Finance   | One balanced cash event; `idempotencyKey` @unique makes posting retry-safe                                                       |
| `LedgerEntry`                | Finance   | Immutable DEBIT/CREDIT legs (reversals are counter-transactions, never row edits)                                                |
| `LedgerReconciliationReport` | Admin/Ops | Nightly audit output — READ ONLY, never mutates the ledger                                                                       |

---

## 22. Support & Feedback

```mermaid
erDiagram
    User {
        string id
    }
    SupportCase {
        String id PK
        String referenceNumber UK
        SupportCaseOwnership ownershipScope
        SupportCaseStatus status
    }
    SupportCaseMessage {
        String id PK
        String caseId FK
        Int seq
    }
    SupportCaseEvent {
        String id PK
        String caseId FK
    }
    User ||--o{ SupportCase : "requests"
    SupportCase ||--o{ SupportCaseMessage : "conversation"
    SupportCase ||--o{ SupportCaseEvent : "audit"

```

A case's `SupportCaseEvent` rows restrict the case's delete (`onDelete: Restrict`), so the audit trail cannot cascade away with its case; a requester whose cases have events is erased through the scrub path.

Canonical case evidence, decisions, recommendations, holds, private attachments and the reference counter are documented in [the support schema](../support/11-schema-and-invariants.md). Private session ratings are documented in [feedback](../feedback/03-schema-reference.md).

---

## 23. Moderation

Staff-operated content moderation with aggregated report counts and typed enforcement actions.

A report points at the content it is about, and which pointer is set depends on the report type. A `REVIEW` report carries `reviewId`, and a `MESSAGE` report carries `streamMessageId` together with the `streamChannelCid` of the conversation it came from (#1270). Those two columns are what `CONTENT_REMOVED` deletes on Stream, and they are also the key that `POST /api/report` aggregates duplicate reports on, so two complaints about two different messages from the same author no longer collapse into one row. Both are nullable, because a report about a profile or a document has neither.

`ModerationAction.report` is `onDelete: Restrict`: a report with actions cannot be deleted, so the enforcement history outlives the account of either party, whose erasure takes the scrub path instead.

`ModerationAction.sideEffects` holds the post-hoc record of what each enforcement step actually did — sessions revoked, appointments cancelled, refunds issued, and the per-step outcome of the Stream write. It is read by the moderation queue, so a ban whose Stream revocation failed is visible as such, and by the retry sweep, which treats `stream: "failed"` as its work queue and stamps `stream: "gave_up"` once a row is past its retry budget.

```mermaid
erDiagram
    User {
        string id
    }
    ModerationReport {
        string id
        string reportedById
        string targetUserId
        string assignedToId
        ModerationReportType type
        ModerationReportStatus status
        int reportCount
        string contentText
        string reviewId
        string streamMessageId
        string streamChannelCid
        datetime resolvedAt
    }
    ModerationAction {
        string id
        string reportId
        string takenById
        ModerationActionType actionType
        string notes
    }

    User ||--o{ ModerationReport : "submits (reporter)"
    User ||--o{ ModerationReport : "receives (target)"
    ModerationReport ||--o{ ModerationAction : "enforcement actions"
    User ||--o{ ModerationAction : "staff takes action"
```

---

## 24. Compliance, HRIS & System

DPDP Act consent, data breach tracking, HRIS employee sync (CSV/API), and platform admin models.

```mermaid
erDiagram
    User {
        string id
    }
    ConsentArtifact {
        string id
        string userId
        string dataFiduciary
        datetime grantedAt
        datetime withdrawnAt
        string hash
        datetime auditRetainedUntil
    }
    DataBreach {
        string id
        datetime detectedAt
        datetime reportedAt
        string dpbReference
    }
    Organization {
        string id
    }
    HrisConfig {
        string id
        string organizationId
        HrisProvider provider
        boolean active
        datetime lastSyncedAt
    }
    HrisSyncJob {
        string id
        string hrisConfigId
        HrisSyncStatus status
        int recordsProcessed
        datetime startedAt
        datetime completedAt
    }
    HrisEmployeeMap {
        string id
        string hrisConfigId
        string organizationId
        string orgMembershipId
        string externalEmployeeId
        string externalEmail
        datetime syncedAt
    }
    SystemJobExecution {
        string id
        string jobId
        string jobName
        SystemJobStatus status
        datetime startedAt
        datetime endedAt
        int itemsProcessed
        int durationMs
    }
    Announcement {
        string id
        string title
        boolean isActive
        datetime startDate
        datetime endDate
    }
    MaintenanceWindow {
        string id
        MaintenancePhase phase
        datetime scheduledAt
        datetime startedAt
        datetime endedAt
    }

    User ||--o{ ConsentArtifact : "consent records (7yr retention)"
    Organization ||--o| HrisConfig : "HRIS integration"
    HrisConfig ||--o{ HrisSyncJob : "sync jobs"
    HrisConfig ||--o{ HrisEmployeeMap : "employee map"
```

---

## 25. Enum Reference Table

Every enum in the schema and its values.

Every enum value is stored under its own name, with no `@map`, except the lowercase labels of `MeetingEndReason` and the resolutions of `VideoResolution`. `LEARNER` is a value of `ParticipantRole`, `AppointmentFeedbackRole`, `RescheduleInitiatorRole` and `DocumentUploadRole`; `EXPERT` is a value of `ParticipantRole`, `RescheduleInitiatorRole`, `DocumentUploadRole` and `RatingCause`; `PlatformRole` keeps `EXPERT`. The values `EXPERT_PAYABLE`, `EXPERT_RECEIVABLE` (`LedgerAccountKind`), `EXPERT_UNAVAILABLE`, `EXPERT_EMERGENCY`, `EXPERT_ISSUE` (`CancellationReason`) and `EXPERT_NO_SHOW`, `EXPERT_LATE`, `WRONG_EXPERT` (`SupportIssueType`) are stored under their `EXPERT_` and `WRONG_EXPERT` spellings until the cutover.

| Enum                                | Values                                                                                                                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PlatformRole`                      | USER, ORG_OPERATOR, STAFF, ADMIN                                                                                                                                                      |
| `OrgRole`                           | OWNER, MAINTAINER, BILLING_ADMIN, MANAGER, SUPPORT, MEMBER; plus `Persona` (EXPERT, LEARNER)                                                                                          |
| `MemberStatus`                      | PENDING, ACTIVE, SUSPENDED, REMOVED                                                                                                                                                   |
| `OrgStatus`                         | PENDING_VERIFICATION, ACTIVE, SUSPENDED, DEACTIVATED                                                                                                                                  |
| `OrgSizeBucket`                     | SMALL_1_50, MEDIUM_51_200, LARGE_201_1000, ENTERPRISE_1000_PLUS                                                                                                                       |
| `OrgAuditCategory`                  | MEMBER, CONTRACT, PROGRAM, WALLET, INVOICE, PAYOUT, SETTINGS, CONSENT, CATALOG, SYSTEM                                                                                                |
| `DataRegion`                        | IN, US, EU                                                                                                                                                                            |
| `Currency`                          | INR, USD, EUR, GBP                                                                                                                                                                    |
| `GstRegStatus`                      | REGULAR, COMPOSITION, UNREGISTERED                                                                                                                                                    |
| `FundingSource`                     | PERSONAL, LICENSE, WALLET, INVOICE                                                                                                                                                    |
| `WalletTopUpStatus`                 | PENDING, CONFIRMED, FAILED                                                                                                                                                            |
| `LedgerAccountKind`                 | The 20 kinds, each with its owner and normal side, are in [the chart of accounts](../finance/20-ledger/02-chart-of-accounts.md) and the journals behind each one are on the next page |
| `LedgerDirection`                   | DEBIT, CREDIT                                                                                                                                                                         |
| `LedgerTransactionKind`             | The kinds and their keys are in [journal postings](../finance/20-ledger/04-postings.md)                                                                                               |
| `ContractStatus`                    | DRAFT, ACTIVE, EXPIRED, TERMINATED                                                                                                                                                    |
| `ContractSupersessionReason`        | AMENDMENT, RENEWAL, TERMINATION_REPLACEMENT                                                                                                                                           |
| `BillingCycle`                      | MONTHLY, QUARTERLY, ANNUAL                                                                                                                                                            |
| `SubscriptionModel`                 | PER_SEAT, FLAT_FEE                                                                                                                                                                    |
| `ProgramType`                       | LICENSED_SEAT, CREDIT_POOL                                                                                                                                                            |
| `ProgramStatus`                     | ACTIVE, PAUSED, EXPIRED, CANCELLED                                                                                                                                                    |
| `AssignmentStatus`                  | ACTIVE, ROLLED, PAUSED, CLOSED, CANCELLED                                                                                                                                             |
| `OverageBehavior`                   | BLOCK, CHARGE_MEMBER, CHARGE_ORG                                                                                                                                                      |
| `OverageChargeStatus`               | PENDING, ACCRUED, CHARGED, REVERSED, FAILED                                                                                                                                           |
| `OrgPlanVisibility`                 | PUBLIC, ORG_ONLY, ORG_AND_PUBLIC                                                                                                                                                      |
| `CoveredPlanType`                   | CONSULTATION, CLASS, WEBINAR, MENTORSHIP                                                                                                                                              |
| `OrgInvoiceStatus`                  | DRAFT, ISSUED, PAID, OVERDUE, VOID, CANCELLED, REFUNDED                                                                                                                               |
| `IrpStatus`                         | PENDING, GENERATED, CANCELLED, FAILED                                                                                                                                                 |
| `PoStatus`                          | ACTIVE, CLOSED, CANCELLED                                                                                                                                                             |
| `CreditNoteStatus`                  | DRAFT, ISSUED, CANCELLED                                                                                                                                                              |
| `OrgDataExportStatus`               | PENDING, PROCESSING, READY, FAILED, EXPIRED                                                                                                                                           |
| `PayoutRecipient`                   | SELF, ORGANIZATION                                                                                                                                                                    |
| `ResidencyStatus`                   | RESIDENT, NON_RESIDENT                                                                                                                                                                |
| `MsmeStatus`                        | NONE, MICRO, SMALL, MEDIUM                                                                                                                                                            |
| `PayoutArrangement`                 | DIRECT, AOR, EOR                                                                                                                                                                      |
| `AppointmentStatus`                 | PENDING, APPROVED, APPROVED_PENDING_PAYMENT, COMPLETED, REJECTED, CANCELLED, EXPIRED                                                                                                  |
| `AppointmentsType`                  | CONSULTATION, MENTORSHIP, WEBINAR, CLASS, TRIAL                                                                                                                                       |
| `OccurrenceCompletionStatus`        | SCHEDULED, COMPLETED, UNVERIFIED, CANCELLED, RESCHEDULED, VOIDED                                                                                                                      |
| `RescheduleRequestStatus`           | PENDING_REVIEW, ACCEPTED, AUTO_ACCEPTED, DECLINED, WITHDRAWN, EXPIRED                                                                                                                 |
| `BookingSource`                     | DIRECT_CHECKOUT, REQUEST_SUBMITTED                                                                                                                                                    |
| `TrialStatus`                       | AWAITING_PAYMENT, SCHEDULED, COMPLETED, CONVERTED, CANCELLED                                                                                                                          |
| `NewsletterMailingListMemberStatus` | PENDING, SUBSCRIBED, UNSUBSCRIBED, BOUNCED (the `NewsletterMailingListMember` list)                                                                                                   |
| `NewsletterMailingListMemberSource` | FOOTER, USE_CASE_PAGE                                                                                                                                                                 |
| `CampaignStatus`                    | SENDING, FINISHED (a newsletter `Campaign`; the email job finishes it once no recipient is queued or staged)                                                                          |
| `CampaignRecipientStatus`           | QUEUED, STAGED (its `EmailOutbox` row, same id, exists), SENT, SKIPPED (with `skipReason`), FAILED                                                                                    |
| `ScheduledEventStatus`              | DRAFT, SCHEDULED, COMPLETED, CANCELLED                                                                                                                                                |
| `DayOfWeek`                         | MONDAY, TUESDAY, WEDNESDAY, THURSDAY, FRIDAY, SATURDAY, SUNDAY                                                                                                                        |
| `ScheduleType`                      | WEEKLY, CUSTOM                                                                                                                                                                        |
| `MeetingProvider`                   | STREAM, CUSTOM                                                                                                                                                                        |
| `RecordingStorageType`              | STREAM_S3, PLATFORM                                                                                                                                                                   |
| `RecordingStatus`                   | RECORDING, PROCESSING, READY, TRANSFERRING, AVAILABLE, FAILED, EXPIRED                                                                                                                |
| `PaymentGateway`                    | STRIPE, RAZORPAY                                                                                                                                                                      |
| `PaymentStatus`                     | PENDING, SUCCEEDED, FAILED, EXPIRED                                                                                                                                                   |
| `PaymentLegSource`                  | CARD, WALLET, REFERRAL_CREDIT, INVOICE_ACCRUAL, OVERAGE_INVOICE_ACCRUAL, LICENSE                                                                                                      |
| `RefundStatus`                      | PENDING, SUCCEEDED, FAILED, CANCELLED                                                                                                                                                 |
| `DisputeStatus`                     | WARNING_NEEDS_RESPONSE, WARNING_UNDER_REVIEW, WARNING_CLOSED, NEEDS_RESPONSE, UNDER_REVIEW, CHARGE_REFUNDED, WON, LOST, CLOSED                                                        |
| `DisputeFeePhase`                   | PRE_ARBITRATION, ARBITRATION                                                                                                                                                          |
| `DisputeFeePhase`                   | PRE_ARBITRATION, ARBITRATION                                                                                                                                                          |
| `EarningStatus`                     | PENDING, HELD, READY, PAID, REFUNDED, PENDING_TRUST                                                                                                                                   |
| `EarningReversalCause`              | REFUND, CREDIT_RETURN, CHARGEBACK, GOODWILL_COVERED                                                                                                                                   |
| `GatewayPayoutStatus`               | PENDING, QUEUED, SCHEDULED, PROCESSING, PROCESSED, REVERSED, REJECTED, CANCELLED, FAILED                                                                                              |
| `EarningRole`                       | OWNER, COLLABORATOR                                                                                                                                                                   |
| `PayoutStatus`                      | PENDING, APPROVED, PROCESSING, COMPLETED, FAILED, CANCELLED                                                                                                                           |
| `PayoutMethod`                      | BANK_TRANSFER, UPI, STRIPE_TRANSFER                                                                                                                                                   |
| `PayoutAccountType`                 | BANK_ACCOUNT, UPI, STRIPE_CONNECT                                                                                                                                                     |
| `CollaboratorStatus`                | PENDING, ACCEPTED, DECLINED, EXPIRED, REMOVED, WITHDRAWN                                                                                                                              |
| `CollaboratorRole`                  | CO_HOST, MODERATOR, GUEST_SPEAKER, TECHNICAL_SUPPORT (webinar); CO_INSTRUCTOR, TEACHING_ASSISTANT, GUEST_LECTURER, CONTENT_CREATOR (class)                                            |
| `CollaboratorTier`                  | PRESENTER, CREW                                                                                                                                                                       |
| `CollaboratorType`                  | WEBINAR, CLASS                                                                                                                                                                        |
| `ExpertVerificationStatus`          | PENDING_VERIFICATION, UNDER_REVIEW, VERIFIED, REJECTED                                                                                                                                |
| `ProfileVerificationStatus`         | PENDING, APPROVED, REJECTED, NEEDS_INFO, SUPERSEDED                                                                                                                                   |
| `DocumentReviewStatus`              | PENDING, IN_REVIEW, APPROVED, REJECTED, NEEDS_REVISION                                                                                                                                |
| `DocumentUploadRole`                | LEARNER, EXPERT                                                                                                                                                                       |
| `ReferralStatus`                    | SIGNED_UP, EXPIRED                                                                                                                                                                    |
| `CreditSource`                      | REFERRAL_BONUS, REFEREE_BONUS, PROMOTION, COMPENSATION, MANUAL                                                                                                                        |
| `DiscountType`                      | PERCENTAGE, FIXED_AMOUNT                                                                                                                                                              |
| `AchievementType`                   | AWARD, PUBLICATION, PROJECT, TALK, OPEN_SOURCE, OTHER                                                                                                                                 |
| `CareerStage`                       | SCHOOL_STUDENT, STUDENT, EARLY_CAREER, MID_CAREER, SENIOR, EXECUTIVE                                                                                                                  |
| `BudgetPreference`                  | BUDGET, MODERATE, PREMIUM, FLEXIBLE                                                                                                                                                   |
| `OfferingFormat`                    | ONE_ON_ONE, GROUP, ASYNC_REVIEW                                                                                                                                                       |
| `FeedbackStatus`                    | PENDING, ACKNOWLEDGED, IN_PROGRESS, RESOLVED, CLOSED                                                                                                                                  |
| `SupportCaseStatus`                 | OPEN, IN_PROGRESS, ESCALATED, RESOLVED, CLOSED                                                                                                                                        |
| `SupportPriority`                   | LOW, MEDIUM, HIGH, URGENT                                                                                                                                                             |
| `ModerationReportType`              | REVIEW, PROFILE, MESSAGE, DOCUMENT, OTHER                                                                                                                                             |
| `ModerationReportStatus`            | PENDING, UNDER_REVIEW, DISMISSED, ACTION_TAKEN, ESCALATED                                                                                                                             |
| `ModerationActionType`              | WARNING_ISSUED, CONTENT_REMOVED, USER_SUSPENDED, USER_BANNED, PROFILE_UNVERIFIED, NO_ACTION, USER_REINSTATED                                                                          |
| `HrisProvider`                      | WORKDAY, BAMBOOHR, SAP, ORACLE, CERIDIAN, DARWINBOX, CSV                                                                                                                              |
| `HrisSyncStatus`                    | PENDING, RUNNING, COMPLETED, FAILED                                                                                                                                                   |
| `SystemJobStatus`                   | RUNNING, COMPLETED, FAILED, CANCELLED                                                                                                                                                 |
| `MaintenancePhase`                  | OFF, DEGRADED, OFFLINE                                                                                                                                                                |
| `OrgPayoutAccountStatus`            | PENDING_VERIFICATION, VERIFIED, FAILED_VERIFICATION, SUSPENDED                                                                                                                        |
