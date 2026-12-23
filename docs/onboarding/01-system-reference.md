# Onboarding System — Complete Reference

> **Audience:** Coding agents (Claude, Codex, Copilot), future interns, and any developer touching the onboarding flow.
>
> **Last updated:** 2026-10-09

---

## 0. Profile model roster (Arch-4)

The platform wires a user to one or more profile models. Each row has
a matching FK on `User` (all nullable, all `@unique`). The wizard writes
`ConsultantProfile` / `LearnerProfile`; `OrgWorkspaceProfile` is written by
the org-create transaction; operator profiles come from `createBackofficeUser()`.

| Profile               | Purpose                                                                                                                             | FK on `User`            | Created by                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ConsultantProfile`   | Platform expert — domains, availability, earnings.                                                                                  | `expertProfileId`       | `/form/onboarding` (CONSULTANT), or the wizard's add mode for an onboarded learner / org operator.                                                        |
| `LearnerProfile`      | Platform learner — goals, career stage, aboutMe.                                                                                    | `learnerProfileId`      | `/form/onboarding` (LEARNER), or **lazily** via `ensureConsulteeProfile(db, userId)` from checkout, slot request-for-approval, and LEARNER invite accept. |
| `StaffProfile`        | Platform operator (support / moderation / ops).                                                                                     | `staffProfileId`        | `createBackofficeUser()` (operators arrive already onboarded).                                                                                            |
| `AdminProfile`        | Platform admin.                                                                                                                     | `adminProfileId`        | `createBackofficeUser()`.                                                                                                                                 |
| `OrgWorkspaceProfile` | One row per user who operates an org. Mirrors `StaffProfile` / `AdminProfile` structure. Backs `/dashboard/org-workspace/:id/home`. | `orgWorkspaceProfileId` | `POST /api/organizations` (inside the create transaction).                                                                                                |

### Lazy LearnerProfile (Arch-4)

The BetterAuth signup hook in `lib/auth.ts`
(`databaseHooks.user.create.after`) **no longer force-creates a
`LearnerProfile`**. Instead, the helper
`lib/profiles/ensure-consultee-profile.ts::ensureConsulteeProfile(db,
userId)` upserts one on first consumer action. It is invoked from:

- `lib/payments/checkout/revalidate.ts` (`revalidateInsideLock`)
- `app/api/scheduling/request-for-approval/route.ts`
- `app/api/organizations/invitations/accept/route.ts` (LEARNER branch, for an already onboarded user)
- The existing `/form/onboarding` path continues to work because
  `utils/onboarding-server.ts::upsertConsulteeProfile` is
  idempotent — it upserts regardless of whether one already exists.

This means a fresh signup who never takes a consumer action will have
`learnerProfileId = null` until one of the above triggers fires. UI
code should treat the FK as optional and use
`resolvePersonalDashboardHref` (`lib/labels/personal-dashboard.ts`) to
decide the "Personal Dashboard" target.

### OrgWorkspaceProfile on org creation

`POST /api/organizations` upserts an `OrgWorkspaceProfile` for the caller
inside the same transaction that creates the `Organization`,
`BillingAccount`, and OWNER `OrgMembership` (for a first-time owner the same
transaction also completes onboarding, §2), and returns the
`orgWorkspaceProfileId` on the response body so the client can
immediately navigate to `/dashboard/org-workspace/:id/home`. See
`docs/enterprise/30-programs-and-lifecycle/04-dashboard-pages.md` for the operator home route.

### EXPERT invite accept stays strict (no placeholder)

When a user accepts an EXPERT invitation without a pre-existing
`ConsultantProfile`, `app/api/organizations/invitations/accept/route.ts`
rejects with `NOT_A_CONSULTANT` (400) instead of provisioning anything —
an expert identity carries domain/rates/verification/payout prerequisites
that no invite click can substitute for (who-is-acting rule, #819). Accept
only runs for an onboarded user (a new one passes the gate first, §2), so
the invite page links straight into the wizard's add mode and the emailed
link accepts afterwards.

Marketplace visibility in `/explore/experts` still gates on platform
verification, not on membership existence.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Step-by-Step Flow per Role](#2-step-by-step-flow-per-role)
3. [Component Reference](#3-component-reference)
4. [Zod Schema Hierarchy](#4-zod-schema-hierarchy)
5. [Type System & Data Shapes](#5-type-system--data-shapes)
6. [Transform Pipeline](#6-transform-pipeline)
7. [Server Processing](#7-server-processing)
8. [Database Models](#8-database-models)
9. [Enums Reference](#9-enums-reference)
10. [Validation Rules](#10-validation-rules)
11. [Known Design Decisions](#11-known-design-decisions)
12. [File Map](#12-file-map)
13. [Funnel Query (interim)](#13-funnel-query-interim)
14. [Deprecated & Superseded Approaches](#deprecated--superseded-approaches)

---

## 1. Architecture Overview

The onboarding system is a **multi-step wizard** that collects role-specific data from new users, validates it with Zod schemas, transforms it into Prisma-shaped payloads, and persists it atomically in a single database transaction.

```
┌─────────────────────────────────────────────────────────────────────┐
│                     ARCHITECTURE LAYERS                             │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  LAYER 1 — UI Components (React, react-hook-form)                  │
│    OnboardingWizard.tsx orchestrates steps; each is a component     │
│    Progressive state: formData accumulates across steps             │
│                                                                     │
│  LAYER 2 — Form Schemas (Zod, per-step validation)                 │
│    PersonalInfoAndRoleFormSchema, ConsultantProfileFormSchema, etc. │
│    OnboardingFormDataSchema = discriminatedUnion("role", [...])     │
│                                                                     │
│  LAYER 3 — Transform (form shape → Prisma shape)                   │
│    transformOnboardingFormToServerData()                            │
│    Converts { domain: { id, name } } → { domain: { connect: {} }} │
│                                                                     │
│  LAYER 4 — Server Validation (Zod, strict)                         │
│    OnboardingDataSchema validates the Prisma-shaped payload        │
│                                                                     │
│  LAYER 5 — Server Processing (Prisma transaction)                  │
│    processOnboardingData() → upsertProfileByRole()                 │
│    + persistProfessionalBackground() + verification                │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
```

### Key Patterns

- **Progressive state accumulation**: Each step merges its data into a single `formData` object in the parent (`OnboardingWizard.tsx`). Steps receive `initialData` for back-navigation.
- **Discriminated union on `role`**: Both the form schema (`OnboardingFormDataSchema`) and the server payload schema (`OnboardingDataSchema`) use `z.discriminatedUnion("role", [...])` to ensure role-specific fields aren't stripped.
- **Flat form ↔ nested server**: Forms use flat objects (`domain: { id, name }`). Server expects Prisma connect syntax (`domain: { connect: { id } }`). The transform layer converts between them.
- **Claim first, then write**: the terminal `onboardingCompleted` CAS is the first statement of every completion transaction, so a racing submit waits on the user-row lock and then loses cleanly instead of rewriting profile rows.
- **Replace semantics for arrays**: Availability slots, work experiences, education and achievements are deleted-then-recreated on each submission (not merged). Certifications keep every row the list still names by id, so a certification's file survives an edit; the rest are deleted, and their files are deleted after the transaction commits.

---

## 2. Step-by-Step Flow per Role

Every completion path ends in the same transition: `claimOnboardingCompletion`
(`utils/onboarding-completion.ts`) runs `updateMany WHERE id AND
onboardingCompleted != true`, stamps `termsAcceptedAt` / `privacyAcceptedAt`
with the server clock, and `recordOnboardingConsent` writes one
`ConsentArtifact` per sign-up purpose (plus `MARKETING_COMMS` when ticked) at
`TERMS_VERSION`. The claim also needs `erasedAt` null: an account erased while
the form was open is refused with `USER_NOT_FOUND` and stays scrubbed; adding an
expert profile checks the same under the user-row lock. The browser only ever sends `termsAccepted: true` and
`privacyAccepted: true`.

```mermaid
stateDiagram-v2
  [*] --> NotOnboarded: email verified / SSO JIT
  NotOnboarded --> Wizard: no org membership
  NotOnboarded --> Gate: invite accept or active membership
  Wizard --> Onboarded: CONSULTANT / LEARNER submit (one tx)
  Wizard --> Onboarded: ORG_OPERATOR via POST /api/organizations (one tx)
  Gate --> Onboarded: DOB 18+ and consent (one tx)
  Onboarded --> AddMode: learner or org operator invited as EXPERT
  AddMode --> Onboarded: addConsultantIdentity
```

The guards share one predicate, `isFullyOnboarded` (`utils/onboarding-shared.ts`):
`onboardingCompleted` plus the consultant profile for CONSULTANT and the staff
profile for STAFF. Consultee and org-workspace profiles are lazy, so an
onboarded LEARNER or invited operator never loops back into the wizard.

### Consultant (5 steps)

| Step | Component                                | What It Collects                                                                                                                                                                                                                                                                                     |
| ---- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `PersonalInfoAndRoleForm`                | Name, email, phone, DOB (18+), role=CONSULTANT, gender, city, country, bio, linkedinUrl                                                                                                                                                                                                              |
| 1    | `ConsultantProfessionalStep`             | **Tab "Expertise":** field of expertise (`domain`), specialties (`subDomains`), skills (`tags`), description, headline, experience. **Tab "Experience & credentials (optional)":** work experiences, education, certifications, achievements, with a "Skip for now" exit. Field-level autosave (2 s) |
| 2    | `ConsultantAvailabilityStep`             | The one place the schedule type is chosen (Weekly / Custom), then weekly windows (day + UTC minutes) or custom windows (datetime range)                                                                                                                                                              |
| 3    | `ConsultantAgreementAndVerificationStep` | LinkedIn URL (optional), verification documents (optional, up to `MAX_VERIFICATION_DOCUMENTS` = 5), notes, terms + privacy, optional marketing. Field-level autosave (2 s)                                                                                                                           |
| 4    | `ConsultantReviewForm`                   | Read-only review of all data → Submit                                                                                                                                                                                                                                                                |

### Consultee (2 steps)

| Step | Component                 | What It Collects                                                                                      |
| ---- | ------------------------- | ----------------------------------------------------------------------------------------------------- |
| 0    | `PersonalInfoAndRoleForm` | Name, email, phone, DOB (18+), role=LEARNER, gender, city, country, bio, linkedinUrl                  |
| 1    | `ConsulteeAgreementForm`  | Terms + privacy (+ optional marketing) → Submit; the button is disabled while the submit is in flight |

Profile enrichment (career stage, aboutMe, goals) happens later in the
consultee dashboard Settings tab and through the lazy `ensureConsulteeProfile()`
path (§0); every consultee profile field is optional on the server.

### Organisation owner (ORG_OPERATOR)

| Step | Component                                                                          | What It Collects                                   |
| ---- | ---------------------------------------------------------------------------------- | -------------------------------------------------- |
| 0    | `PersonalInfoAndRoleForm`                                                          | Name, phone, DOB (18+), role=ORG_OPERATOR          |
| 1    | `ConsulteeAgreementForm`                                                           | Terms + privacy (+ optional marketing)             |
| 2    | `CreateOrganizationWizard` ("Organisation setup", full-bleed, its own 4–5 screens) | Org info, billing / revenue split, invites, review |

Nothing is written server-side until launch. The Review step sends
`POST /api/organizations` with an `onboarding` block (`OrgOnboardingSchema`:
name, phone, timezone, DOB, consent). The route admits a not-yet-onboarded
LEARNER-default account only with that block, and in **one** transaction
claims onboarding (role `ORG_OPERATOR`, DOB, server-stamped consent), creates
the organization, billing account and OWNER membership, and links the
`OrgWorkspaceProfile`. A lost claim (second tab) is `409 ALREADY_ONBOARDED`
and creates no organization. Backing out of the org wizard simply returns to
step 0.

### Invitees and SSO members (the gate)

`/onboarding/gate` (`app/onboarding/gate/page.tsx`,
`components/onboarding/OnboardingGateForm.tsx`,
`actions/onboarding-gate.action.ts`) collects a DOB (18+, `DateOfBirthSchema`;
the only age ask, with no separate "I am 18" checkbox)
and consent, validated with `OnboardingGateSchema` on the server, and completes
onboarding in one transaction. It is open only to a user with an ACTIVE
membership (SSO JIT) or a pending, unexpired invitation to their verified
email; anyone else is sent to the wizard.

- **Invite accept** never onboards: a not-yet-onboarded caller gets
  `403 ONBOARDING_REQUIRED` with `gateHref`, for every role, and the invite
  page redirects there and back.
- **EXPERT invite, brand-new user:** the gate onboards them (role stays the
  LEARNER default), accept then answers `NOT_A_CONSULTANT`, and the invite
  page links to `?add=EXPERT`, which the server page admits because
  `canAddConsultantIdentity` now holds.
- **SSO JIT:** `requireOnboarded` and the wizard layout send a
  not-yet-onboarded user with an ACTIVE membership to the gate, so JIT members
  never run the B2C wizard or create a stray organization.

### Resumable drafts

One `OnboardingDraft` row per user, saved with CAS on `version`
(`saveOnboardingDraftAction`): `updateMany WHERE userId AND version = base`,
then `version + 1`. A stale base returns `DRAFT_CONFLICT` and the tab stops
saving with the prompt "newer edits from another device — reload, or keep this
tab's answers". Autosave arms only after a successful load (one retry), so a
failed load never overwrites the stored draft, and the action refuses writes
once onboarding is complete (except in add mode). Step transitions save after
800 ms; the professional and verification steps also save field edits after
2 s. Drafts idle for 90 days are deleted by the `expire-onboarding-drafts`
registry job (weekly), through `scripts/cleanup/expire-onboarding-drafts.ts`. Each bounded slice repeats the idle-age predicate at deletion, so an autosave after selection survives. Unfinished work returns `hasMore`; see [housekeeping bounds](../jobs/housekeeping-bounds.md).

---

## 3. Component Reference

All components live under `app/form/onboarding/`.

### 3.1 Orchestrator: `page.tsx` + `OnboardingWizard.tsx`

`page.tsx` is a server component: the layout's `requireNotOnboarded` has run,
and the page decides add mode from the live session (`canAddConsultantIdentity`)
plus `?add=EXPERT`, never from the URL alone. It renders the client
`OnboardingWizard`.

```
State:
  step: number (0-4)
  formData: Partial<OnboardingFormData>  — cumulative across steps

Draft layer (resumable wizard, #onboarding-ux):
  On mount   → loadOnboardingDraftAction() hydrates step + formData once and
               returns the CAS version; autosave arms only on success
  Per step   → debounced (800ms) autosave through a serialized save queue;
               each save reads the version the previous one returned
  Long steps → field edits (onDraftChange) saved after 2s
  Conflict   → DRAFT_CONFLICT stops saving and shows the reload prompt
  Lifecycle  → every delete of the draft row (successful submission, Start
               over, org-wizard launch) first DRAINS the queue via
               quiesceDraftSaves(), then clears — an in-flight upsert can
               never recreate a deleted row

Handlers:
  handleNext(stepData)  → merge data, advance step
  handleBack()          → decrement step
  handleGoToStep(n)     → jump back to a completed step (stepper button,
                          review-step pencil)
  handleSubmit(data)    → one in-flight submit (submittingRef); validate,
                           transform, submit to server action; a refusal is
                           routed to the step that owns the first failing
                           field (see "Refusals" below)
  startOver()           → quiesce saves, clear draft row, restart at step 0;
                          autosave stays armed afterwards

Layout:
  Header with step counter + sign-out (drains pending saves first)
  Resume banner when a saved draft was restored (Start over; "Resume at
  step N" when the user had already started typing before the draft loaded)
  Progress stepper — a <nav><ol> of buttons: completed steps are clickable
  and keyboard-operable (aria-current="step" on the active one); upcoming
  steps are inert because moving forward requires the current step to pass
  Form card (renders current step); focus moves to its heading on every
  step change so screen readers announce the new step
  Help text footer
```

**Typing while the draft loads.** The wizard renders step 0 immediately and hydrates the saved draft afterwards, which on a cold instance can take seconds. Two rules keep what the user typed in that window: step 0 resets with `keepDirtyValues`, so a field the user has touched is never overwritten by the stored draft or the add-mode seed, and the shell records the first pointer or key event before hydration resolved (`interactedRef`) — when the draft then points at a later step, the banner offers "Resume at step N" instead of jumping there and abandoning the half-typed step.

**Refusals reach the field that caused them.** Every step renders its inline errors through `components/ui/field-error.tsx` (`role="alert"`, `data-field-error`), and a refused submit calls `lib/forms/scroll-to-first-error.ts`, which scrolls the first `aria-invalid` control or error marker into view and focuses it — react-hook-form only does this for inputs it registered itself, so Controller-driven pickers and the agreement/verification steps were refusing off-screen. The final submit validates the whole payload; `app/form/onboarding/field-map.ts` maps each top-level field to the step that owns it (`personal`, `professional`, `availability`, `agreement`, `review`, `org`) and to its on-screen label, so the toast reads "Weekly hours (row 3): …" and the wizard opens that step. A server refusal is typed the same way: the availability contract's `AvailabilityContractError`, the server schema's issues (`refusalFromIssues` maps `consultantProfile.create.availabilityWindowsWeekly` and friends back to the wizard's field names) and the tag/specialty ownership checks are wrapped in `OnboardingRefusedError` (`utils/onboarding-shared.ts`) carrying `code`, `field` and `index`, `refusalResult` puts them on the action result, and the shell opens the owning step with the server's sentence; any untyped exception reaches the customer only as the generic fallback. Verification is the exception by design: the profile is already committed when the verification core refuses, so `maybeSubmitConsultantVerification` turns that into `verificationWarning` / `verificationDeferred` on a successful result, and the consultant finishes from Settings → Verification. The LinkedIn rule is one expression, `LINKEDIN_PROFILE_URL_RE` in `schemas/user.ts`, used by the verification step, the settings form and the hint copy.

### 3.2 Step 0: `PersonalInfoAndRoleForm`

| Field         | Type          | Required | Validation                                                            |
| ------------- | ------------- | -------- | --------------------------------------------------------------------- |
| `name`        | text          | Yes      | min 1 char                                                            |
| `email`       | email         | Yes      | Pre-filled from session, disabled                                     |
| `phone`       | tel           | No       | —                                                                     |
| `gender`      | select        | No       | Gender enum                                                           |
| `city`        | text          | No       | —                                                                     |
| `country`     | text          | No       | —                                                                     |
| `address`     | text          | No       | —                                                                     |
| `bio`         | textarea      | No       | max 160 chars                                                         |
| `linkedinUrl` | url           | No       | URL format or empty                                                   |
| `dateOfBirth` | date          | Yes      | `DateOfBirthSchema` (18+); neutral helper, inline refusal if under 18 |
| `role`        | radio buttons | Yes      | CONSULTANT, LEARNER, ORG_OPERATOR (operators never use the wizard)    |

### 3.3 Step 1 Consultant: `ConsultantProfessionalStep`

Two-tab layout:

**Tab "Expertise"** (via `ConsultantProfileForm`). On screen the three taxonomy levels are called _field of expertise_, _specialties_ and _skills_; the model names (`Domain`, `SubDomain`, `Tag`) stay until the reset window:

| Field                           | Type           | Required | Validation                                |
| ------------------------------- | -------------- | -------- | ----------------------------------------- |
| `description`                   | textarea       | Yes      | min 1 char                                |
| `headline`                      | text           | No       | max 120 chars                             |
| `experience`                    | number         | No       | 0–100 years, step 0.5                     |
| `domain` ("Field of expertise") | select         | Yes      | Fetched from `/api/user/consultants/meta` |
| `subDomains` ("Specialties")    | multi-checkbox | No       | Filtered by the selected field            |
| `tags` ("Skills")               | multi-checkbox | No       | Filtered by the selected field            |

**Tab "Experience & credentials (optional)"** (4 card sections). Every section is optional and says so in its own title; one inline line repeats that it can be added later from the dashboard, and the footer offers "Skip for now" beside "Continue" (NN/g: mark optional at the point of use, never with a warning banner, and keep the asterisk for required fields only). Each section uses a list + modal pattern (Add/Edit/Delete):

- **WorkExperienceSection**: company, companyDomain, title, location, startDate, endDate, isCurrent, description
- **EducationSection**: institution, degree, fieldOfStudy, startYear, endYear, grade, activities, description
- **CertificationsSection**: name, issuingOrganization, issueDate, expiryDate, credentialId, credentialUrl. The certificate file is attached later, from Settings › Experience, once the certification is saved (the wizard's modal says so); see [Certificate files and profile media](#certificate-files-and-profile-media).
- **AchievementsSection**: title, achievementType (AchievementType enum), description, url

### 3.4 Step 2 Consultant: `ConsultantAvailabilityStep`

The step mounts the hours editor the Availability page uses (`AvailabilityEditor` with `useAvailabilityEditor`), around the wizard's own persistence; see [the availability contract](03-availability-contract.md#the-hours-editor) for the editor, the schedule's zone and what the wizard keeps. The Weekly / Custom radios at the top are the only place the schedule type is chosen, and only the selected type's editor renders; the other keeps what was typed under it and shows a note that only the selected type is saved.

**WEEKLY mode:**

- Seven days, each with named start and end inputs (15-minute steps), a named delete button per row and "Add Slot"
- "Copy these hours to other days" on a day whose hours are valid
- A zone line naming the schedule's zone: the account's when it has one, else the device's
- Overlap validation between windows, and the half-hour snap notice

**CUSTOM mode:**

- Calendar month view (click to select dates; a day that is over cannot be added)
- Time inputs per selected date
- A zone line naming the same zone; dates, times, "today" and the calendar month are all in it

Continue is disabled until the active type has at least one window and none is marked wrong. Hours reach the wizard, and so its draft, on Continue.

**Slot schemas:**

```
WeeklySlot: { startDay, endDay, startTimeUtc (0-1439 min), endTimeUtc (0-1439 min) }
CustomSlot: { startsAt (ISO string), endsAt (ISO string) }
```

### 3.5 Step 3 Consultant: `ConsultantAgreementAndVerificationStep`

| Field                     | Type        | Required           | Validation                                                                                                       |
| ------------------------- | ----------- | ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `verificationLinkedinUrl` | url         | Optional at submit | Regex: `/^https?:\/\/(www\.)?linkedin\.com\/in\/[\w-]+\/?$/i`                                                    |
| `verificationDocuments`   | file upload | Optional at submit | `MAX_VERIFICATION_DOCUMENTS` (= `MAX_OUTSTANDING_UPLOADS`, 5) files, 10MB each. Types: PDF, PNG, JPG, JPEG, WEBP |
| `verificationNotes`       | textarea    | No                 | max 500 chars                                                                                                    |
| `termsAccepted`           | checkbox    | Yes                | server `z.literal(true)`                                                                                         |
| `privacyAccepted`         | checkbox    | Yes                | server `z.literal(true)`                                                                                         |
| `marketingConsent`        | checkbox    | No                 | recorded with the submit, never before it                                                                        |

Uploads during onboarding are authorised by the live `User` row
(`canUploadVerificationDoc`: still onboarding, or eligible for add mode), never
by the draft.

Both verification inputs are labeled "(needed to get listed)": providing
LinkedIn + ≥1 uploaded document submits the verification immediately;
skipping defers to the dashboard (decision #12). Only a document with a
server-issued upload id counts toward the package — see
`isPersistableVerificationDoc()` in onboarding-shared.ts.

Uses `VerificationDocumentUpload` component (drag & drop, progress, status badges).

- Upload endpoints: `POST /api/verification/documents/upload-url`, a direct PUT to storage, then `POST /api/verification/documents/commit` (`lib/verification/upload-client.ts`)
- Remove endpoint: `DELETE /api/verification/documents?id={docId}`

### 3.6 Agreement Forms

`ConsulteeAgreementForm` (consultee and org owner) and `TermsAndPrivacyAgreement`
(consultant) both render `DataProtectionNotice` and `SignupConsentCheckboxes`
(`components/compliance/`) and collect:

- `termsAccepted` (checkbox, required)
- `privacyAccepted` (checkbox, required)
- `marketingConsent` (optional, sent with the submit payload)

### 3.7 Review Form

`ConsultantReviewForm` is a read-only display of accumulated `formData`. Every custom date that ends after it starts is listed, a whole day included, with its range printed by `lib/time/time-range.ts`. The consultant review includes sections for professional background, schedule, and verification. The review step calls `onSubmit(formData)` which triggers the full submission pipeline. (The consultee flow has no review step since #onboarding-ux — its final screen submits directly.)

---

## 4. Zod Schema Hierarchy

The system uses **3 schema layers**, all defined primarily in `utils/onboarding.ts`:

```
Layer 1: Base Schemas (schemas/user.ts)
  Single source of truth for profile model shapes
  ├── ConsultantProfileSchema
  ├── ConsulteeProfileSchema
  ├── WeeklySlotSchema
  ├── CustomSlotSchema
  ├── WorkExperienceSchema
  ├── EducationSchema
  └── CertificationSchema

Layer 2: Server Schemas (utils/onboarding.ts)
  Prisma-shaped, with connect/set syntax
  ├── BaseConsultantProfileCreateInputSchema  (scalars + prismaRelations)
  ├── BaseConsulteeProfileCreateInputSchema   (ConsulteeProfileSchema)
  ├── *ProfileCreateObjectSchema              ({ create: Base...Schema })
  ├── OnboardingConsentSchema                 (termsAccepted/privacyAccepted literal(true), marketingConsent?)
  ├── OnboardingGateSchema / OrgOnboardingSchema (consent + DateOfBirthSchema)
  └── OnboardingDataSchema                    (discriminatedUnion on role: CONSULTANT | LEARNER)

Layer 3: Form Schemas (utils/onboarding.ts)
  React-hook-form compatible, progressive fill
  ├── PersonalInfoAndRoleFormSchema
  ├── ConsultantProfileFormSchema       (stricter: description required)
  ├── PreferredScheduleFormSchema
  ├── consultantFormFields              (role-specific, domain optional in step-state)
  ├── consulteeFormFields
  ├── orgWorkspaceFormFields
  └── OnboardingFormDataSchema          (discriminatedUnion on role)
```

### AchievementCreateInputSchema

Defined in `utils/onboarding.ts`, used by both the form modal and server persistence:

```typescript
{
  id?: string
  title: string          // required, min 1
  description?: string
  url?: string           // URL or ""
  imageUrl?: string      // URL or "" (no UI input — DB field only)
  achievementType: AchievementType  // default: OTHER
}
```

### OnboardingDataSchema (Server Payload)

Discriminated union on `role`. Each branch extends `OnboardingBaseSchema`:

```
OnboardingBaseSchema:
  name: string (required)
  email: string (email)
  phone?: string
  address?: string
  timezone?: string
  onlineStatus?: boolean (default: false)
  onboardingCompleted?: boolean (default: false)
  dateOfBirth?: Date | null
  gender?: Gender | null
  city?, country?: string
  linkedinUrl?: string (URL or "")
  bio?: string (max 160)
  verificationLinkedinUrl?, verificationNotes?: string
  verificationDocuments?: any[]

CONSULTANT branch:
  role: literal("CONSULTANT")
  consultantProfile: { create: BaseConsultantProfileCreateInputSchema }

LEARNER branch:
  role: literal("LEARNER")
  learnerProfile: { create: BaseConsulteeProfileCreateInputSchema }

Every branch also merges OnboardingConsentSchema:
  termsAccepted: literal(true)
  privacyAccepted: literal(true)
  marketingConsent?: boolean
```

`OnboardingGateSchema` (gate) and `OrgOnboardingSchema` (org create) reuse
`OnboardingConsentSchema` plus `DateOfBirthSchema`. The date of birth is the
age attestation: `claimOnboardingCompletion` stamps `User.adultConfirmedAt`
when it passes the 18+ check (there is no `adultConfirmed` field).

### OnboardingFormDataSchema (Client Form)

Also a discriminated union, but with relaxed field requirements for progressive fill:

```
consultantFormFields:
  ...sharedFormFields (name, email, role, timezone, terms, etc.)
  ...consultantScalarFields (description, experience, headline, etc.)
  domain?: { id, name }           // optional during fill, required at submission
  subDomains?, tags?              // optional
  weeklySlots?, customSlots?      // optional
  verificationLinkedinUrl?, verificationNotes?, verificationDocuments?
  workExperiences?, educationHistory?, certificationsList?, achievements?

consulteeFormFields:
  ...sharedFormFields
  ...ConsulteeProfileSchema.shape

orgWorkspaceFormFields:
  ...sharedFormFields
```

### OnboardingFormData Type

The flat intersection type used by `OnboardingWizard.tsx` for cumulative form state:

```typescript
type OnboardingFormData = Omit<consultantFormFields, "role"> & // all consultant fields
  Partial<Omit<consulteeFormFields, "role">> & // optional consultee fields
  Partial<Omit<orgWorkspaceFormFields, "role">> & { role: PlatformRole };
```

This is an intersection, not a union — it has ALL possible fields. The discriminated union is only used for validation.

---

## 5. Type System & Data Shapes

### Frontend Shape (form state)

```typescript
{
  // User-level
  name: "Jane Doe",
  email: "jane@example.com",
  role: "CONSULTANT",
  timezone: "Asia/Kolkata",

  // Consultant profile (flat)
  description: "Full-stack engineer with 10 years...",
  headline: "Senior Developer & Mentor",
  experience: 10,
  scheduleType: "WEEKLY",
  domain: { id: "abc123", name: "Technology" },
  subDomains: [{ id: "sub1", name: "Web Development", domainId: "abc123" }],
  tags: [{ id: "tag1", name: "React", domainId: "abc123" }],
  weeklySlots: [{ startDay: "MONDAY", endDay: "MONDAY", startTimeUtc: 540, endTimeUtc: 1020 }],

  // Professional background
  workExperiences: [{ company: "Google", title: "SWE", startDate: "2020-01-01", isCurrent: true }],
  achievements: [{ title: "Speaker at React Summit", achievementType: "TALK" }],

  // Verification
  verificationLinkedinUrl: "https://linkedin.com/in/janedoe",
  verificationDocuments: [{ fileName: "cert.pdf", status: "uploaded", ... }],
  termsAccepted: true,
  privacyAccepted: true,
}
```

### Server Shape (Prisma-ready)

```typescript
{
  // User-level
  name: "Jane Doe",
  email: "jane@example.com",
  role: "CONSULTANT",
  timezone: "Asia/Kolkata",
  onboardingCompleted: true,

  // Consultant profile (nested create)
  consultantProfile: {
    create: {
      description: "Full-stack engineer...",
      headline: "Senior Developer & Mentor",
      experience: 10,
      scheduleType: "WEEKLY",
      domain: { connect: { id: "abc123" } },
      subDomains: { connect: [{ id: "sub1" }] },
      tags: { connect: [{ id: "tag1" }] },
      slotsOfAvailabilityWeekly: {
        create: [{ startDay: "MONDAY", endDay: "MONDAY", startTimeUtc: 540, endTimeUtc: 1020 }]
      },
      languages: [],
      toolsAndTechnologies: [],
      offeringFormats: [],
    }
  },
  learnerProfile: undefined,
  termsAccepted: true,
  privacyAccepted: true,
}
```

---

## 6. Transform Pipeline

### Form → Server: `transformOnboardingFormToServerData(formData)`

```
1. pickUserFields(formData)
   → extracts: name, email, phone, address, timezone, role, gender, etc.
   → forces: onboardingCompleted = true
   → defaults: timezone = browser timezone if not set

2. Switch on formData.role:

   CONSULTANT:
     buildConsultantServerProfile(formData)
       → domain: { id, name } → { connect: { id } }
       → subDomains: [{ id }] → { connect: [{ id }] }
       → tags: [{ id }] → { connect: [{ id }] }
       → weeklySlots: [...] → slotsOfAvailabilityWeekly: { create: [...] }
       → customSlots: [...] → slotsOfAvailabilityCustom: { create: [...] }
       → Throws if domain.id missing

   LEARNER:
     Direct field mapping (aboutMe, goals, careerStage, etc.)
```

`transformOrgOnboardingForm(formData)` builds the `onboarding` block for the
org create (blank phone / timezone omitted, since `User.phone` is unique).

### Server builders: `utils/onboarding-shared.ts`

| Function                                                            | Input                       | Output                                                                                                                                                       |
| ------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `buildUserUpdateData(data)`                                         | OnboardingData              | Prisma User update fields                                                                                                                                    |
| `buildConsultantScalarData(data)`                                   | ConsultantProfileCreateData | Non-relational consultant fields                                                                                                                             |
| `buildConsulteeScalarData(data)`                                    | ConsulteeProfileCreateData  | Consultee scalar fields                                                                                                                                      |
| `validateProfessionalBackground(body)`                              | Raw body                    | `{ workExperiences, educationHistory, certificationsList, achievements }`: an array, or null when absent; an invalid array throws a refusal naming the field |
| `isFullyOnboarded(user)`                                            | User columns                | The one "fully onboarded" predicate                                                                                                                          |
| `canAddConsultantIdentity(user)` / `canUploadVerificationDoc(args)` | User columns                | Add-mode and upload authorisation                                                                                                                            |

---

## 7. Server Processing

### Entry Points

1. **Server Action** (`actions/forms/onboarding.action.ts`):
   `updateOnboardingInformationAction(userId, body)` and
   `addConsultantIdentityAction(userId, body)`, called from the wizard. Self
   only (the session user must be `userId`), email must equal the verified
   session email, and the submit rate limit applies.
2. **Gate** (`actions/onboarding-gate.action.ts`) and **org create**
   (`POST /api/organizations` with `onboarding`), §2.

### `processOnboardingData(userId, body)` — Main Pipeline

```
Step 1: VALIDATE
  └─ validateOnboardingData(body) via OnboardingDataSchema
     └─ Returns formatted error messages with field paths

Step 2: ASSERT USER EXISTS
  └─ Refusal USER_NOT_FOUND if missing

Step 3: TRANSACTION (maxWait: 15s, timeout: 45s)
  ├─ claimOnboardingCompletion() FIRST — CAS on onboardingCompleted, sets the
  │   user columns, role and server-stamped consent; count 0 → claim lost,
  │   or USER_NOT_FOUND when the account was erased meanwhile
  ├─ upsertProfileByRole() → creates/updates role-specific profile
  │   ├─ CONSULTANT: upsertConsultantProfile(userId, data, tx, timezone)
  │   │   ├─ expertProfile.upsert (with domain connect, subDomains, tags)
  │   │   └─ syncAvailabilitySlots (delete old + validate + create new)
  │   └─ LEARNER: upsertConsulteeProfile(userId, data, tx)
  ├─ persistProfessionalBackground(userId, expertProfileId, body, tx)
  │   ├─ workExperiences: null=skip, []=delete all, [items]=replace
  │   ├─ educationHistory: same semantics
  │   ├─ certificationsList: same semantics
  │   └─ achievements: same semantics (consultant-only, keyed by expertProfileId)
  ├─ recordOnboardingConsent() — one artifact per missing purpose
  └─ User.update with the profile FK + full include

Recovery: a lost claim, or a P2002 from a concurrent submit, re-reads the user.
Same role and isFullyOnboarded → success; anything else → ALREADY_ONBOARDED.
A P2002 on User.phone → PHONE_TAKEN routed to the phone field.

Step 4: POST-TRANSACTION (consultant only)
  └─ shouldSubmitVerification(body) — LinkedIn + ≥1 persistable document?
      ├─ YES → submitVerificationRequest(userId, expertProfileId, body, name, email)
      │     ├─ Update User.linkedinUrl
      │     ├─ Create ConsultantProfileVerification (status: PENDING)
      │     ├─ Create/link ProfileVerificationDocument records
      │     ├─ Update ConsultantProfile.verificationStatus → UNDER_REVIEW
      │     └─ Notify admins via Novu (fire-and-forget)
      │         └─ On failure: returns verificationWarning (profile still saved)
      └─ NO → deferred path (#onboarding-ux, decision #12)
            ├─ Save whatever LinkedIn was entered onto User.linkedinUrl
            ├─ Profile keeps model default PENDING_VERIFICATION
            │  (unlisted until verified; no verification rows, no document
            │   links, never UNDER_REVIEW)
            └─ Response carries verificationDeferred: true — the consultant
               finishes from Settings → Verification (/api/verification/submit)

Step 5: RETURN
  └─ { success: true, user, verificationWarning?, verificationDeferred? }
```

> "Persistable document" = an entry carrying the server-issued id of a row
> committed through `/api/verification/documents/commit`; an entry without an
> id, or flagged `isOnboardingUpload`, is not (`isPersistableVerificationDoc`).
> The same predicate gates both the deferral decision and what
> `submitVerificationRequest` persists.

### Availability Slot Sync

`syncAvailabilitySlots(expertProfileId, scheduleType, profileData, tx, timezone?)`

Both arms delete every row of both tables and recreate the chosen arm inside the onboarding transaction. Validation is no longer inline: the rows go through `assertWeeklyWindows` / `assertCustomWindows` from `lib/scheduling/availability-contract.ts`, the rule set the settings PUT shares (30 minutes to 12 hours, time order, pairwise overlap, no already-ended custom window, and at least one window for the chosen type). The wire schema (`ConsultantProfileCreateObjectSchema`) refuses the empty set before the transaction starts, so a direct caller cannot onboard an unbookable consultant. Adjacent entries are folded into one row on save (#1320) and weekly rows carry the frozen `utcOffsetMinutes` plus the dual-written local columns (#872). The full rule table and where each path enforces it live in [03-availability-contract.md](03-availability-contract.md).

**Time storage:** Weekly slots use `Int SmallInt` (0–1439 = minutes since midnight UTC). Custom slots use `DateTime` (Timestamptz).

### Professional Background Persistence

`persistProfessionalBackground(userId, expertProfileId, body, tx)`

Uses `validateProfessionalBackground(body)` from `onboarding-shared.ts`:

```
For each section (workExperiences, educationHistory, certificationsList, achievements):
  1. If body.field is absent → return null
  2. Parse with z.array(Schema).safeParse()
  3. If parse fails → throw OnboardingRefusedError(VALIDATION, field, index)
  4. If parse succeeds → return validated array (may be empty)

Then in persistence:
  null   → skip (don't touch DB)
  []     → delete all existing records
  [...]  → delete all, then create new
           (certifications: update each row the list names by an id this user owns,
            create the rest, delete rows the list no longer names)
```

`persistProfessionalBackground` returns `{ removedCertificateFiles }`, the `fileStoragePath` of every certification it deleted. Each caller (onboarding submit, add-identity, `PUT /api/consultant/experience`, the admin `PATCH /api/user/[id]`) passes them to `deleteRemovedCertificateFiles` in `lib/profiles/certificate-file.ts` after its transaction commits, so no storage call runs inside the transaction. A file that survives that delete is named by no row, and `reconcile-document-storage` removes it after 7 days. The writer never writes the file columns.

### Certificate files and profile media

The stores and keys are mapped in [storage map and buckets](../storage/01-storage-map-and-buckets.md), and the whole picture, with a worked example of a certificate scan, is in the [Files and media high-level design](../start-here/11-files-and-media-hld.md).

All four save on their own routes, outside the settings `PUT`, and every write is a compare-and-swap on the previous value with the owner in the same `where`. All four are uploaded to the private `upload-staging` bucket at `<bucket>/<grant key>`, where the grant key is `<folder>/<uuid>.<ext>`; a commit first copies the staged object to a private claim (`withStagedClaim` in `lib/storage/upload-staging.ts`), runs every check, the intro video's probe included, against that claim, and only when they pass copies the claim into the bucket named below, under a key minted by that commit, `<folder>/<uuid>.<commitUuid>.<ext>`. The row or column names only that key, so no unchecked byte is ever readable there, even if the staged key is deleted and uploaded again meanwhile, and a replaced file's key is never current again. Every commit follows the same order: a replay of the grant the row already holds is answered from the row before any storage call; a refused staged object is deleted and nothing is published; any copy error keeps the staged object for a retry; the claim is deleted when the attempt ends; a write the commit does not win deletes only the copy it made and keeps the staged object; a write whose outcome is unknown (a lost acknowledgement, a dropped connection) keeps both, so the retry finds the row or publishes again and an unused copy is left to the orphan sweep (`settlePublishedWrite`); a won write deletes the staged object and then the previous file. Because a replay answers the committed file, the certificate file and intro video clients send a commit once more with the same grant after no answer or a 5xx (`sendCommit` in `lib/documents/direct-upload.ts`); a 4xx is final.

| Asset            | Routes                                                                                                                  | Store                                                                          | Checks at commit                                                                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Certificate file | `POST /api/user/certifications/[id]/file/upload-url`, `…/commit`, `GET` and `DELETE /api/user/certifications/[id]/file` | staged, then private `documents`, `certifications/<userId>/<certificationId>/` | a grant key in that certification's folder; `verifyDirectUploadedObject` on the claim: at most 10 MB, PDF, JPEG, PNG or WebP by magic bytes                        |
| Cover image      | `POST /api/uploads/image/upload-url` and `/commit` (target `CONSULTANT_COVER`), `DELETE /api/consultant/cover-image`    | staged, then public `profile-media`, `covers/<consultantProfileId>/`           | at most 5 MB, JPEG, PNG or WebP by its first bytes                                                                                                                 |
| Display image    | the same image routes (target `DISPLAY_IMAGE`), `DELETE /api/user/profile-display-image`                                | staged, then public `profile-images`, `display/<userId>/`                      | at most 2 MB, JPEG, PNG or WebP by its first bytes                                                                                                                 |
| Intro video      | `POST /api/consultant/intro-video/upload-url`, `…/commit`, `DELETE /api/consultant/intro-video`                         | staged, then public `profile-media`, `intro/<consultantProfileId>/`            | at most 50 MB, `probeMp4` over ranged reads of a 60-second signed link to the claim: H.264 with AAC or no audio, at most 120 s; a length it cannot read is refused |

- **Certificate file.** The certification must belong to the caller; another user's id answers 404. A commit whose type claim does not match the bytes deletes only the staged object, so a stale second commit of a grant can never remove the file a first commit published. `GET` answers a 60-second signed redirect (`serveAuthorizedFile`) to the certification's owner and to ADMIN and STAFF, the roles that open verification documents, and 404 to anyone else (the middleware answers 401 first to a request with no session cookie). Replacing deletes the previous object after the write; removing clears `fileStoragePath`, `fileOriginalName`, `fileMimeType` and `fileSize` in one compare-and-swap (409 `SUPERSEDED` if the file changed meanwhile, deleting nothing), then deletes the object; a failed delete is reported once and left to `reconcile-document-storage`. The intro video's `DELETE` follows the same order (409 `VIDEO_CHANGED` on a moved column). Settings › Experience shows a file row on each saved certification (name, View, Replace, Remove); a certification added in the same edit gets its row once saved. A file change confirmed on the page outlives the editor's reset after a save, so a save response read before the change cannot show the old file again; Retry is hidden while a removal is pending.
- **Intro video.** The browser probes the file first and shows the refusal with its fix ("This file is HEVC (H.265). Export it as H.264 MP4."). The commit copies the staged object to a private claim, HEADs the claim, probes it through `signRead` (each read is a `Range` GET; a response that is not that range is never read in full), and on any refusal deletes the staged object, copies nothing and answers the reason. A passing claim is copied to a fresh key in `profile-media`; any copy failure answers `STORAGE_UNAVAILABLE` and keeps the staged object for a retry. It then writes `videoIntroPath` (the public URL of that key) and `videoIntroDurationSeconds` by compare-and-swap on the previous `videoIntroPath`, sets `videoIntroUrl` to null, and only after that won write deletes the staged object and the previous video; a write of unknown outcome keeps the copy and the staged object for the retry. Two tabs committing at once leave one video: the loser's swap fails, it deletes its own copy and keeps its staged object, and `reconcile-document-storage` removes that staged object after 24 hours. A retried grant can never put back a key a replacement is deleting, because every commit publishes a key no earlier commit used.
- **Public profile.** `getConsultantDetail` selects `coverImagePath`, `videoIntroPath` and `videoIntroDurationSeconds`, projects certifications through `publicCertificationSelect` (no file column), and reads the ids of certifications with a file in a second query that selects `id` only; each certification carries `documentOnFile: boolean`. The page renders the cover above the header, the uploaded video in a native player with `preload="metadata"` (the pasted `videoIntroUrl` link only when nothing was uploaded), and a "Document on file" badge that links nowhere. The page stays ISR; each commit and removal calls `purgeExpertSurfaces`, and so does a replayed commit and a removal that finds nothing left, because the attempt that wrote may have stopped before its purge.

### Verification Flow

Runs **after** the main transaction commits, through the one submission writer in `lib/verification/submit-request.ts` (the same one `POST /api/verification/submit` and `/resubmit` call). Uploads made from the wizard are already rows owned by the user (`uploadedByUserId`, `verificationId` null), so the writer links them by id under an ownership predicate, supersedes any open request, CASes the profile to `UNDER_REVIEW`, and refuses a request with no document. The admin bells are staged before the response and attempted in `after()`. If filing fails, the profile stays `PENDING_VERIFICATION`, the failure is captured in Sentry, and the response carries `verificationDeferred: true` plus a warning — the consultant finishes from Settings (#698 OB-3). The full lifecycle, the review side and the sweep are in [04-verification-lifecycle.md](04-verification-lifecycle.md).

---

## 8. Database Models

### Models Modified During Onboarding

| Model                           | Scope                | Operation                                                                                                    |
| ------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `User`                          | All roles            | CAS claim (name, email, role, timezone, DOB, consent timestamps, `onboardingCompleted`), then the profile FK |
| `ConsultantProfile`             | Consultant           | Upsert (domain, scalars, rating=0)                                                                           |
| `LearnerProfile`                | Consultee            | Upsert (aboutMe, goals, etc.)                                                                                |
| `ConsentArtifact`               | All completion paths | One row per missing sign-up purpose (+ marketing), `version = TERMS_VERSION`                                 |
| `AvailabilityWindowWeekly`      | Consultant           | Delete all + create new                                                                                      |
| `AvailabilityWindowCustom`      | Consultant           | Delete all + create new                                                                                      |
| `WorkExperience`                | All roles            | Delete all + create new (keyed by userId)                                                                    |
| `Education`                     | All roles            | Delete all + create new (keyed by userId)                                                                    |
| `Certification`                 | All roles            | Update rows the list names by id, create the rest, delete the others; their files go after commit            |
| `Achievement`                   | Consultant           | Delete all + create new (keyed by expertProfileId)                                                           |
| `ConsultantProfileVerification` | Consultant (post-tx) | Create                                                                                                       |
| `ProfileVerificationDocument`   | Consultant (post-tx) | Create/update                                                                                                |

### Key Model Fields

#### User

```
id             String    @id @default(cuid())
name           String
email          String    @unique
role           PlatformRole? @default(LEARNER)
onboardingCompleted  Boolean?  @default(false)
timezone       String?
dateOfBirth    DateTime?
gender         Gender?
city, country  String?
linkedinUrl    String?
bio            String?   @db.VarChar(160)
expertProfileId  String?  @unique
learnerProfileId   String?  @unique
staffProfileId       String?  @unique
adminProfileId       String?  @unique
orgWorkspaceProfileId    String?  @unique    // one row per user who operates an org
```

#### ConsultantProfile

```
id                  String    @id @default(uuid())
description         String?   @db.Text
experience          Float?
headline            String?   @db.VarChar(120)
websiteUrl          String?
twitterUrl          String?
githubUrl           String?
videoIntroUrl       String?
coverImagePath      String?   (public URL in profile-media)
videoIntroPath      String?   (public URL in profile-media)
videoIntroDurationSeconds Int?
languages           String[]  @default([])
toolsAndTechnologies String[] @default([])
mentoringStyle      String?   @db.Text
offeringFormats        OfferingFormat[]  @default([])
scheduleType        ScheduleType
domainId            String    (FK → Domain)
userId              String    @unique (FK → User)
isVerified          Boolean   @default(false)
verificationStatus  ExpertVerificationStatus  @default(PENDING_VERIFICATION)
profileCompletionPercentage  Int  @default(0)
learnersHelpedCount  Int  @default(0)
```

#### LearnerProfile

```
id                String    @id @default(uuid())
occupation        String?
aboutMe           String?   @db.Text
preferredLanguage String?
goals             String?   @db.Text
careerStage       CareerStage?
currentCompany    String?
industry          String?
skillsToDevelop   String[]  @default([])
budgetPreference  BudgetPreference?
userId            String    @unique
```

#### StaffProfile

```
id               String    @id @default(uuid())
department       String?
position         String?
permissions      Json?
responsibilities Json?
employeeId       String?
hireDate         DateTime?
reportsTo        String?
skills           String[]  @default([])
workSchedule     String?
userId           String    @unique
```

#### AdminProfile

```
id              String     @id @default(uuid())
adminLevel      AdminLevel
accessScope     Json?
assignedRegions String[]   @default([])
notes           String?    @db.Text
userId          String     @unique
```

#### AvailabilityWindowWeekly

```
id                    String     @id @default(uuid())
startDay              DayOfWeek
startTimeUtc          Int        @db.SmallInt    // 0-1439 (minutes since midnight UTC)
endDay                DayOfWeek
endTimeUtc            Int        @db.SmallInt    // 0-1439
utcOffsetMinutes      Int        @default(0) @db.SmallInt  // e.g. 330 for IST, -300 for EST
expertProfileId   String     (FK)
```

#### AvailabilityWindowCustom

```
id                    String     @id @default(uuid())
startsAt              DateTime   @db.Timestamptz
endsAt                DateTime   @db.Timestamptz
expertProfileId   String     (FK)
```

#### WorkExperience

```
id            String    @id @default(uuid())
company       String
companyDomain String?                       // for Logo.dev auto-detection
title         String
location      String?
startDate     DateTime
endDate       DateTime?
isCurrent     Boolean   @default(false)
description   String?   @db.Text
userId        String    (FK)
```

#### Education

```
id            String    @id @default(uuid())
institution   String
degree        String
fieldOfStudy  String?
startYear     Int?
endYear       Int?
grade         String?
activities    String?
description   String?   @db.Text
userId        String    (FK)
```

#### Certification

```
id                   String    @id @default(uuid())
name                 String
issuingOrganization  String
issueDate            DateTime
expiryDate           DateTime?
credentialId         String?
credentialUrl        String?
fileStoragePath      String?   @unique (private documents bucket)
fileOriginalName     String?
fileMimeType         String?
fileSize             Int?
userId               String    (FK)
```

#### Achievement

```
id                    String          @id @default(uuid())
title                 String
description           String?         @db.Text
url                   String?
imageUrl              String?
achievementType       AchievementType @default(OTHER)
expertProfileId   String          (FK)
```

#### Domain / SubDomain / Tag

```
Domain:    { id, name (unique) }    → has many SubDomains, Tags, ConsultantProfiles
SubDomain: { id, name, domainId }   → unique(name, domainId), M2M with ConsultantProfile
Tag:       { id, name, domainId }   → unique(name, domainId), M2M with ConsultantProfile
```

#### ConsultantProfileVerification

```
id                    String    @id @default(uuid())
status                ProfileVerificationStatus  @default(PENDING)
expertProfileId   String    (FK)
submittedAt           DateTime  @default(now())
notes                 String?   @db.Text     // applicant notes
reviewedAt            DateTime?
reviewedById          String?                // staff reviewer
reviewNotes           String?   @db.Text     // internal (not shown to consultant)
rejectionReason       String?   @db.Text
feedbackDetails       String?   @db.Text
documents             ProfileVerificationDocument[]
```

#### ProfileVerificationDocument

```
id               String    @id @default(uuid())
fileName         String
originalName     String
fileSize         Int
mimeType         String
fileUrl          String                  // the download route, never a signed URL
storagePath      String
description      String?
isValid          Boolean?                // null=not reviewed, true/false
staffFeedback    String?
issue            VerificationDocumentIssue?   // reason code when invalid
verificationId   String?   (FK, null until a submission links the row)
linkedAt         DateTime?
uploadedByUserId String?   (FK → User; the owner, #1224)
uploadedAt       DateTime  @default(now())
```

Rationale for every column above is in [05-schema-reference.md](05-schema-reference.md).

---

## 9. Enums Reference

| Enum                        | Values                                                                            |
| --------------------------- | --------------------------------------------------------------------------------- |
| `PlatformRole`              | `CONSULTANT`, `LEARNER`, `ADMIN`, `STAFF`, `ORG_OPERATOR`                         |
| `ScheduleType`              | `WEEKLY`, `CUSTOM`                                                                |
| `DayOfWeek`                 | `MONDAY`, `TUESDAY`, `WEDNESDAY`, `THURSDAY`, `FRIDAY`, `SATURDAY`, `SUNDAY`      |
| `Gender`                    | `MALE`, `FEMALE`, `NON_BINARY`, `PREFER_NOT_TO_SAY`                               |
| `CareerStage`               | `STUDENT`, `EARLY_CAREER`, `MID_CAREER`, `SENIOR`, `EXECUTIVE`                    |
| `BudgetPreference`          | `BUDGET`, `MODERATE`, `PREMIUM`, `FLEXIBLE`                                       |
| `OfferingFormat`            | `ONE_ON_ONE`, `GROUP`, `ASYNC_REVIEW`                                             |
| `AdminLevel`                | `SUPER_ADMIN`, `ADMIN`, `MODERATOR`                                               |
| `AchievementType`           | `AWARD`, `PUBLICATION`, `PROJECT`, `TALK`, `OPEN_SOURCE`, `OTHER`                 |
| `ExpertVerificationStatus`  | `PENDING_VERIFICATION`, `UNDER_REVIEW`, `VERIFIED`, `REJECTED`                    |
| `ProfileVerificationStatus` | `PENDING`, `APPROVED`, `REJECTED`, `NEEDS_INFO`, `SUPERSEDED`                     |
| `VerificationDocumentIssue` | `UNCLEAR_SCAN`, `EXPIRED`, `NAME_MISMATCH`, `MISSING_PAGE`, `WRONG_TYPE`, `OTHER` |

---

## 10. Validation Rules

### User-Level

| Field         | Rule                         |
| ------------- | ---------------------------- |
| `name`        | Required, min 1 char         |
| `email`       | Required, valid email format |
| `bio`         | Max 160 chars                |
| `linkedinUrl` | Valid URL or empty string    |
| `dateOfBirth` | Coerced to Date, optional    |

### Consultant-Level

| Field                     | Rule                                                          |
| ------------------------- | ------------------------------------------------------------- |
| `domain.id`               | **Required** at submission (optional during progressive fill) |
| `description`             | Required at submission (optional in form step)                |
| `experience`              | 0–100 years                                                   |
| `headline`                | Max 120 chars                                                 |
| `verificationLinkedinUrl` | Must match LinkedIn URL regex                                 |
| `verificationDocuments`   | Min 1 uploaded file                                           |
| `verificationNotes`       | Max 500 chars                                                 |

### Slot Validation (server-side)

The rules below are the availability contract (`lib/scheduling/availability-contract.ts`); the table lists each with the refusal code a route answers with.

| Code       | Rule                                                                              |
| ---------- | --------------------------------------------------------------------------------- |
| `EMPTY`    | At least one window for the chosen schedule type                                  |
| `RANGE`    | Weekly minutes are whole numbers 0–1439; custom instants parse                    |
| `ORDER`    | Same-day: start < end. Overnight: end on the next weekday and start > end         |
| `DURATION` | 30 minutes minimum, 12 hours maximum, measured across midnight for overnight rows |
| `OVERLAP`  | Pairwise check; back-to-back allowed and folded on save                           |
| `PAST`     | A custom window that has already ended is refused                                 |

### Professional Background

| Field                         | Rule                                    |
| ----------------------------- | --------------------------------------- |
| `company`, `title`            | Required, min 1 char                    |
| `institution`, `degree`       | Required, min 1 char                    |
| `name`, `issuingOrganization` | Required, min 1 char                    |
| `startDate`, `issueDate`      | Required, coerced to Date               |
| `startYear`, `endYear`        | 1900–2100 (optional)                    |
| `credentialUrl`               | Valid URL (optional)                    |
| `achievementType`             | AchievementType enum, defaults to OTHER |

---

## 11. Known Design Decisions

1. **Domain is conditionally required.** In `consultantFormFields`, `domain` is optional (progressive form fill). But `buildConsultantServerProfile()` throws if `domain.id` is missing. This is by design — the form fills progressively, and validation at submission catches the missing field.

2. **Operators never use the wizard.** STAFF and ADMIN accounts come from `createBackofficeUser()` already onboarded; the server payload schema has no operator branch, and onboarding is self-only.

3. **Verification is post-transaction and conditional.** `submitVerificationRequest()` runs after the main transaction commits, but only when the package is complete (LinkedIn + ≥1 persistable document — see decision #12). If submission itself fails, the user profile is still created. The client receives `verificationWarning` to display a warning toast.

4. **Replace (not merge) semantics.** Professional background sections (work experience, education, achievements) and availability slots are completely replaced on each submission. This prevents orphaned records but means partial updates aren't supported. Certifications are the exception: a row the list names by id is updated in place, so its file and id survive.

5. **Null vs empty array distinction.** In `persistProfessionalBackground`:
   - `null` = field absent from payload → skip (don't touch existing DB records)
   - `[]` = user explicitly cleared all entries → delete all existing records
   - `[...items]` = user has entries → delete all then create new (certifications: keep the named rows)

6. **Goals normalization.** `buildConsulteeScalarData` handles older clients that send `goals: string[]` by joining with `", "`. Current clients always send `goals: string`.

7. **Logo.dev token is public.** `NEXT_PUBLIC_LOGO_DEV_TOKEN` is intentionally exposed in client code. Logo.dev free-tier tokens are domain-restricted and meant to be public.

8. **utcOffsetMinutes captured at slot creation.** The timezone offset is snapshot when the slot is created (via `getTimezoneOffsetMinutes(timezone)`). This allows the system to reconstruct the consultant's intended local time even if they change timezones later.

9. **SubDomains/Tags use `set` on update, `connect` on create.** On upsert update path, subDomains and tags use `{ set: [...] }` which replaces the entire M2M relation. On create, they use `{ connect: [...] }`.

10. **`onboardingCompleted` is written only by `claimOnboardingCompletion`.** Every completion path (wizard, gate, org create) goes through the same CAS; what the form sends for the flag is ignored.

11. **Drafts are a convenience cache, never an authorization surface.** The `OnboardingDraft` row only restores wizard state; guards and the verification-upload gate read the `User` row. The row is deleted on completion, expired after 90 idle days, cascade-deleted with the user under DPDP erasure, and saved with CAS on `version` so a stale tab can never overwrite newer progress silently.

12. **Consultant verification is deferrable.** A submission without LinkedIn + ≥1 persistable document still completes onboarding: the profile is saved with the model default `PENDING_VERIFICATION` and the response carries `verificationDeferred: true`. Marketplace visibility continues to gate on verification, so a deferred consultant is simply unlisted until they finish from Settings → Verification (`/api/verification/submit`, `VerificationSection.tsx`). Policy lives in `shouldSubmitVerification()` (onboarding-shared.ts); "persistable" means the entry would actually create/link a row (`isPersistableVerificationDoc()`), so junk like `[{}]` defers instead of flipping the profile to `UNDER_REVIEW` with zero documents.

13. **The consultee flow is intentionally two screens.** Demand-side users must reach marketplace value with one form + consent; every profile field is optional server-side, and enrichment is owned by the dashboard Settings tab + lazy `ensureConsulteeProfile()`.

14. **EXPERT invites stay strict, and the wizard's add mode is the way through.** Accepting an EXPERT invitation requires an existing `ConsultantProfile` (`NOT_A_CONSULTANT` otherwise). A brand-new user passes the gate first, so they are onboarded by the time accept refuses. An onboarded learner or org operator opens `/form/onboarding?add=EXPERT` (the invite page links there): `requireNotOnboarded` admits the session and the server page enables add mode when `canAddConsultantIdentity` holds, the wizard runs the consultant steps with step 0 pre-filled and the role fixed, and `addConsultantIdentity` links the new profile without nulling any other link — a `LEARNER` becomes a `CONSULTANT`, an `ORG_OPERATOR` keeps its role. The full matrix is in [02-identity-and-org-permutations.md](02-identity-and-org-permutations.md).
15. **One gate for invitees and SSO members.** Invite accept and SSO JIT both finish onboarding at `/onboarding/gate` (DOB 18+ and consent), never in the B2C wizard. Accept itself writes no onboarding state.

16. **Availability has one contract, and shrinking it is reported, not refused.** Every write of a schedule (onboarding, settings PUT) validates through `lib/scheduling/availability-contract.ts`; the WEEKLY↔CUSTOM switch stays a hard block while anything is booked (now including trials and open reschedule requests, checked again inside the transaction with a CAS on `scheduleType`); narrowing hours within a type succeeds and the response carries `uncoveredUpcoming` for the settings toast. `profileCompletionPercentage` is computed (`lib/profiles/profile-completion.ts`, #698 OB-1) rather than seeded. Details in [03-availability-contract.md](03-availability-contract.md).

17. **The Home checklist is derived beside the completion score, not from it.** `profileCompletionPercentage` is a stored 0 to 100 score (weights in `PROFILE_COMPLETION_WEIGHTS`: description 15, headline 10, experience 5, domain detail 10, availability 15, plan 15, work experience 10, image 5, verified 15). The expert Home checklist (`deriveConsultantChecklist`, `lib/dashboard/consultant-checklist.ts`) has five steps and stores nothing. Its profile step is `calculateProfileCompletion` with availability, plan and verification forced off, which must reach the remaining 55 points, so those three components are not counted twice. Its offering step counts only published plans and digital products, while the score's plan component does not require publication, so an expert can show a score of 100 and still see the offering step open. The checklist hides itself when all five steps are done.

### Alternatives considered (#onboarding-ux, 2026-08)

Recorded so nobody re-litigates these without new evidence. Benchmarks from
the Aug-2026 competitor review: Calendly (setup-as-activation, required steps
minimal, rest becomes a checklist), ADPList (demand side ≈ zero friction,
supply side is a checklist not a gate), Clarity.fm (members self-serve
instantly; experts file a separate application reviewed async),
MentorCruise (application-based supply, near-zero demand friction).

| Decision                                 | Rejected alternative                             | Why rejected                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Targeted refactor of the existing wizard | Full rewrite (new state machine, new components) | The hard parts were already correct and battle-tested: 5-layer validation pipeline, atomic tx, #724/#840 CAS flip, idempotent upserts, DPDP consent stamping. A rewrite (~8.6k LOC) would re-risk all of them while fighting the #705 additive-only schema freeze. The real problems were UX-layer, not data-layer.                       |
| Server draft row (`OnboardingDraft`)     | `localStorage` only                              | Lost on device switch/clear-storage and invisible to ops; also cannot be cascade-deleted with the user under DPDP erasure.                                                                                                                                                                                                                |
| Server draft row                         | Per-step incremental commits to real tables      | Touches many live code paths, complicates "incomplete" states, and couples wizard navigation to production upserts. The draft keeps the big-bang transaction as the single writer of truth.                                                                                                                                               |
| Consultee cut to 2 screens               | 1-screen consent-only gate                       | Would maximize conversion but lose all personalization/matching signal at signup; 2 screens keep name/DOB/contact while everything else defers. Keeping all 4 original screens was measured against ADPList/Calendly demand-side flows and judged the primary abandonment risk.                                                           |
| Deferrable consultant verification       | Keep docs strictly blocking                      | Verification review is asynchronous by nature (docs say 1-2 business days); blocking onboarding on it adds drop-off without speeding the review. Dashboard VerificationSection already owned post-onboarding submission, making deferral nearly free. Marketplace visibility still gates on verification, so supply quality is unchanged. |

If funnel data (§13) contradicts any of
these assumptions — e.g. deferred consultants never finish verification, or
step-0 role picking leaks — revisit that row specifically rather than the
whole design.

---

## 12. File Map

### Core Files

| File                                          | Purpose                                                                                                               |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `app/form/onboarding/page.tsx`                | Server page — decides add mode from the session                                                                       |
| `app/form/onboarding/OnboardingWizard.tsx`    | Orchestrator — step state, form data accumulation, draft hydrate/autosave/conflict/clear, submission                  |
| `app/onboarding/gate/page.tsx`                | The onboarding gate for invitees and SSO members                                                                      |
| `actions/onboarding-gate.action.ts`           | Gate server action (DOB + consent, eligibility, CAS claim)                                                            |
| `utils/onboarding-completion.ts`              | `claimOnboardingCompletion`, `recordOnboardingConsent`, gate eligibility                                              |
| `utils/onboarding.ts`                         | All Zod schemas, types, transform functions, validation utilities                                                     |
| `utils/onboarding-draft.ts`                   | Draft contract — wire schema, JSON sanitizer, date reviver, size gate                                                 |
| `utils/onboarding-shared.ts`                  | Data builders, `isFullyOnboarded`, `canAddConsultantIdentity`, `canUploadVerificationDoc`, `shouldSubmitVerification` |
| `utils/onboarding-server.ts`                  | Server processing (processOnboardingData, upserts, slot sync, verification deferral)                                  |
| `actions/forms/onboarding.action.ts`          | Server action entry point                                                                                             |
| `actions/onboarding-draft.action.ts`          | Session-scoped draft save (version CAS) / load / clear actions                                                        |
| `utils/onboarding-telemetry.ts`               | Client breadcrumbs (Sentry category "onboarding")                                                                     |
| `scripts/cleanup/expire-onboarding-drafts.ts` | 90-day draft expiry                                                                                                   |
| `schemas/user.ts`                             | Base Zod schemas (profiles, slots, work experience, education, certs)                                                 |
| `schemas/shared.ts`                           | Shared validation helpers (experienceValidation)                                                                      |

### Component Files

| File                                                                        | Component                                        |
| --------------------------------------------------------------------------- | ------------------------------------------------ |
| `app/form/onboarding/components/PersonalInfoAndRoleForm.tsx`                | Step 0 — all roles                               |
| `app/form/onboarding/components/ConsultantProfileForm.tsx`                  | Step 1 Tab 1 — expertise & domain                |
| `app/form/onboarding/components/ConsultantProfessionalStep.tsx`             | Step 1 — two-tab wrapper                         |
| `app/form/onboarding/components/ConsultantAvailabilityStep.tsx`             | Step 2 — schedule                                |
| `app/form/onboarding/components/ConsultantAgreementAndVerificationStep.tsx` | Step 3 — verification (deferrable) + terms       |
| `app/form/onboarding/components/ConsultantReviewForm.tsx`                   | Step 4 — review                                  |
| `app/form/onboarding/components/ConsulteeAgreementForm.tsx`                 | Step 1 — terms + submit (final consultee screen) |
| `app/form/onboarding/components/TermsAndPrivacyAgreement.tsx`               | Notice + terms/privacy/marketing checkboxes      |
| `components/onboarding/OnboardingGateForm.tsx`                              | Gate form (DOB + consent)                        |
| `components/verification/ConsultantVerificationForm.tsx`                    | Settings → Verification form (dashboard only)    |

### Experience Sub-Components

| File                                                                   | Component                |
| ---------------------------------------------------------------------- | ------------------------ |
| `app/form/onboarding/components/experience/WorkExperienceSection.tsx`  | Work experience list     |
| `app/form/onboarding/components/experience/AddWorkExperienceModal.tsx` | Add/edit work experience |
| `app/form/onboarding/components/experience/EducationSection.tsx`       | Education list           |
| `app/form/onboarding/components/experience/AddEducationModal.tsx`      | Add/edit education       |
| `app/form/onboarding/components/experience/CertificationsSection.tsx`  | Certifications list      |
| `app/form/onboarding/components/experience/AddCertificationModal.tsx`  | Add/edit certification   |
| `app/form/onboarding/components/experience/AchievementsSection.tsx`    | Achievements list        |
| `app/form/onboarding/components/experience/AddAchievementModal.tsx`    | Add/edit achievement     |

### Supporting Files

| File                                                     | Purpose                                                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `components/verification/VerificationDocumentUpload.tsx` | Drag & drop file upload with progress                                                             |
| `components/ui/company-logo.tsx`                         | Auto-detect company logos from name (Logo.dev)                                                    |
| `lib/scheduling/availability-contract.ts`                | The shared availability rule set (`validate*Windows`, `assert*Windows`, refusal codes)            |
| `lib/scheduling/uncovered-upcoming.ts`                   | `settleAvailabilityWrite()` — shrink notice + completion recompute after every availability write |
| `lib/profiles/profile-completion.ts`                     | `calculateProfileCompletion()` / `recomputeProfileCompletion()` (#698 OB-1)                       |
| `utils/scheduling-engine/slotTimeUtils.ts`               | Slot overlap detection, time validation, `getTimezoneOffsetMinutes()`                             |
| `utils/scheduling-engine/interval-validation.ts`         | `isValidTimeRange()` — duration bounds (30min–12h)                                                |
| `lib/novu/service.ts`                                    | `notifyNewConsultantApplication()` — admin notifications                                          |
| `prisma/schema.prisma`                                   | All model definitions                                                                             |

---

## 13. Funnel Query (interim)

Client breadcrumbs only reach Sentry with an error, so they are not a funnel.
Until product analytics lands (#378), read the funnel from the draft table and
the user row. Run read-only against a replica or with `SET TRANSACTION READ ONLY`:

```sql
-- Where in-progress users are, by onboarding path and step, and how long they have idled.
SELECT d.path,
       d."currentStep",
       count(*)                                   AS users,
       count(*) FILTER (WHERE d."updatedAt" < now() - interval '7 days') AS idle_7d,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY now() - d."updatedAt") AS median_idle
FROM "OnboardingDraft" d
JOIN "User" u ON u.id = d."userId"
WHERE u."onboardingCompleted" IS NOT TRUE
GROUP BY d.path, d."currentStep"
ORDER BY d.path, d."currentStep";

-- Completion over the last 30 days: verified sign-ups vs onboarded, by role.
SELECT u.role,
       count(*)                                           AS signed_up,
       count(*) FILTER (WHERE u."onboardingCompleted")    AS onboarded,
       count(*) FILTER (WHERE d."userId" IS NOT NULL)     AS has_draft
FROM "User" u
LEFT JOIN "OnboardingDraft" d ON d."userId" = u.id
WHERE u."createdAt" > now() - interval '30 days' AND u."emailVerified"
GROUP BY u.role;
```

Drafts are deleted on completion and after 90 idle days, so the first query
shows only live in-progress users.

---

## Deprecated & Superseded Approaches

- **Provisional ORG_OPERATOR handoff** (`setOnboardingRoleAction`,
  `resetOnboardingRoleAction`, `completeOrgWorkspaceOnboardingAction`):
  committed the role at step 0 and the onboarding flag after launch, leaving a
  half-onboarded window and allowing a second org. Replaced by the single
  org-create transaction.
- **STAFF/ADMIN wizard branches and `PATCH /api/form/onboarding/[id]`**: never
  reachable from the UI; the PATCH route let operators onboard other users.
  Operators are created by `createBackofficeUser()`; onboarding is self-only.
- **Accept-time onboarding flip** (`onboardingCompleted = true` inside invite
  accept, with no DOB or profile): caused the operator redirect loop. Replaced
  by the gate.
- **Client-made consent timestamps** (`termsAcceptedAt` on the wire) and the
  `hasEvery` consent check that never matched one-purpose rows: replaced by
  `z.literal(true)`, server stamps and per-purpose `ensureConsentPurposes`.
- **Last-write-wins drafts** and draft-role upload authorisation: replaced by
  the version CAS and `User`-row checks.
- **Marketing consent fetch on checkbox change**: replaced by recording it with
  the completion.
- **Delete-all-and-recreate certifications**: every save gave each
  certification a new id and dropped its file columns, which would have
  orphaned an attached certificate. Replaced by keeping the rows the list
  names by id.
- **Committing a certificate file in place**: the browser uploaded straight to
  `documents` and the commit referenced the uploaded key, so a stale commit's
  type refusal could delete the file another commit had just stored. Replaced
  by staging and a fresh key per commit.
- **Publishing a profile video at its grant key**: a copy onto an existing key
  counted as copied, so a retried grant could make a key current again while a
  replacement was deleting it. Replaced by a fresh key per commit.
