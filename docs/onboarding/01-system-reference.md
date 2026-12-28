---
title: Onboarding, from a proven email to an onboarded account
type: explanation
audience: engineers changing the wizard, the gate, the completion transaction or profile media
status: live
last-reviewed: 2026-12-25
---

# Onboarding: from a proven email to an onboarded account

How does an account get from a proven email to onboarded? A person either runs the wizard at `/form/onboarding` or, when an organisation brought them in, passes a short gate at `/onboarding/gate`. Every way in ends in the same conditional write on `User.onboardingCompleted`, so an account is completed once. Which kinds of account come out of it is in [identity and organisation permutations](./02-identity-and-org-permutations.md).

| Word           | Meaning                                                                        |
| -------------- | ------------------------------------------------------------------------------ |
| Path           | What the person chose at the first step: `EXPERT`, `LEARNER` or `ORGANISATION` |
| Gate           | Date of birth and consent only, for an organisation member or an invited one   |
| Add mode       | The wizard's expert steps, run for an account that is already onboarded        |
| Expert profile | The `ExpertProfile` row. A person holds the expert side when this row exists   |

## 1. States

Look for the ways out of "not onboarded" and the one way back into the wizard afterwards.

```mermaid
stateDiagram-v2
  accTitle: Onboarding states
  accDescr: A proven email creates an account that is not onboarded. The wizard, organisation creation or the gate onboards it. An onboarded account without an expert profile can add one. Operators are created already onboarded.
  state "Not onboarded" as New
  state "Add mode" as AddMode
  [*] --> New: email proven
  [*] --> Onboarded: operator created by an admin
  New --> Onboarded: wizard submit
  New --> Onboarded: organisation created
  New --> Onboarded: gate
  Onboarded --> AddMode: opens add=EXPERT
  AddMode --> Onboarded: addExpertIdentity
```

**The claim.** All three completion writes go through `claimOnboardingCompletion()` (`utils/onboarding-completion.ts`), an `updateMany` that matches only while `onboardingCompleted` is not true and `erasedAt` is null. It comes before any profile write, so a second submit waits on the user row and then changes nothing. The same write stamps `termsAcceptedAt` and `privacyAcceptedAt` with the server clock, and `adultConfirmedAt` when the date of birth passes the 18+ check. An account erased while the form was open answers `USER_NOT_FOUND` and stays scrubbed.

**Consent.** `recordOnboardingConsent()` writes one `ConsentArtifact` for each sign-up purpose not yet recorded, at `TERMS_VERSION`, plus `MARKETING_COMMS` when ticked, which also subscribes the address to the newsletter. The browser sends only `termsAccepted: true` and `privacyAccepted: true`; it cannot send a timestamp.

Nothing before this writes a sign-up purpose: verifying an address or signing in with Google records none.

**Fully onboarded** is one predicate, `isFullyOnboarded()` (`utils/onboarding-shared.ts`): the flag, and for a `STAFF` account its staff profile as well. Learner and workspace profiles can be created on first use, so they are not part of it.

### Why the predicate reads the flag and not a persona

**Decided** 9 December 2026 by the owner. **Enforced by** `isFullyOnboarded()`.

Every completion writes what it needs in the same transaction as the flag, and the gate needs no profile. Deciding it from the membership persona was rejected, because two kinds of invitee would loop back to the wizard: a `MANAGER` or `SUPPORT` invitee, who holds no persona at all, and any invitee between the gate and the accept, who holds no membership yet.

**Example.** Grace is invited to Wipro Limited as `SUPPORT`. The gate sets her flag, and she is not sent to the wizard.

## 2. Where a person is sent

Two server guards in `lib/auth-guard.ts` decide. Look for who goes to the gate and who to the wizard.

```mermaid
flowchart TD
  accTitle: Where the guards send a person
  accDescr: Back-office accounts never onboard. A person who is not onboarded goes to the gate with an active membership or a pending invitation, and to the wizard otherwise. An onboarded person opens the wizard only in add mode.
  S["Signed-in request"] --> B{"STAFF or ADMIN?"}
  B -->|yes| H["Never the wizard"]
  B -->|no| D{"Fully onboarded?"}
  D -->|no| G{"Active membership or<br/>pending invitation?"}
  G -->|yes| Gate["/onboarding/gate"]
  G -->|no| W["/form/onboarding"]
  D -->|yes| P{"Opening the<br/>wizard?"}
  P -->|no| Page["The page"]
  P -->|yes| A{"add=EXPERT and may<br/>add an expert side?"}
  A -->|yes| AM["Wizard, add mode"]
  A -->|no| Home["/dashboard"]
```

| Branch                                     | Guard                 | What happens                                                                                                            |
| ------------------------------------------ | --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Not onboarded, on a guarded page           | `requireOnboarded`    | Redirect to the gate or the wizard, keeping the page as `callbackUrl`                                                   |
| Not onboarded and gate-eligible, on wizard | `requireNotOnboarded` | Moved to the gate, so an organisation member never runs the wizard or creates a stray organisation                      |
| `ORG_OPERATOR` without a workspace profile | `requireOnboarded`    | The profile is created on the spot                                                                                      |
| Add mode                                   | `requireNotOnboarded` | Needs `canAddExpertIdentity()`: onboarded, not back office, no expert profile. The URL alone never switches add mode on |

**The gate** (`app/onboarding/gate/page.tsx`, `completeOnboardingGateAction`) is open to a person with an `ACTIVE` membership (single sign-on creates one at sign-in), or with a pending, unexpired invitation to their verified address (`canUseOnboardingGate()`). It asks for an 18+ date of birth and consent, with no separate "I am 18" box, then returns the person to `callbackUrl`. It writes no role and no profile. Anyone else who opens it is sent to the wizard.

Accepting an invitation never onboards. A person who is not onboarded gets `403 ONBOARDING_REQUIRED` with a `gateHref`, and the invitation page sends them there and back.

### What waits for onboarding

An API route that creates or pays for a booking or purchase asks `requireApiAuth({ onboarded: true })` (`lib/auth-helpers.ts`), which answers `403 ONBOARDING_REQUIRED` until the flag is set: checkout, a request for approval, a trial, request again, an incident rebook, a product purchase or free claim, and an overage payment. Organisation-funded bookings use the same doors. Back-office accounts pass, as they do in `requireOnboarded`. A new route of this kind passes the option too.

`fetchWithIdentity` answers the refusal by opening the wizard with the current page as `callbackUrl`. The request and trial dialogs put the picked time in that address first, so the person comes back to it. The wizard's guard sends members and invitees on to the gate.

**Why at the API and not only on the pages.** The date of birth is the 18+ check, and the consent record is what lets a session be booked. A page guard covers neither a stale tab nor a direct call.

A member whom single sign-on joined before the gate shows in the organisation's member list with the name, email and photo its own identity provider sent. An administrator may assign that person a programme place; they cannot spend it until the gate is done.

### Leaving without finishing

The wizard and the gate both offer **Delete my account**, the same dialog and `DELETE /api/user/[id]` as Settings. An unfinished account with nothing attached is deleted 30 days after it was created ([the rule](../authentication/sign-in-flows.md#an-account-that-never-verifies-or-never-finishes)), and the wizard says so.

## 3. The wizard's paths

One numbered list of steps sits beside the step (bars on a phone), and a finished one can be pressed to go back. The first step is the same for everyone and opens with the path choice: name, date of birth (18+) and the path are required, and phone, gender, city, country, address, bio (160 characters) and LinkedIn are not. The email is the session's and cannot be changed.

| Path         | Steps after the first                                                  | What commits it                             |
| ------------ | ---------------------------------------------------------------------- | ------------------------------------------- |
| Expert       | Professional profile, availability, agreement and verification, review | `updateOnboardingInformationAction`         |
| Learner      | Agreement, then submit                                                 | The same action                             |
| Organisation | Agreement, then the organisation screens; hosting needs its flag       | `POST /api/organizations` with `onboarding` |
| Add mode     | The expert steps, path fixed, first step filled from the account       | `addExpertIdentityAction`                   |

**Expert steps.**

- **Your work.** A field of expertise and a description are required; specialties, skills, headline and years of experience are not. Work experience, education, certifications and achievements sit below on the same step and are optional. A certificate file is attached later, from Settings.
- **Your hours.** Weekly hours or custom dates, at least one window, in the editor of [the availability contract](./03-availability-contract.md#the-hours-editor).
- **Identity check and terms.** LinkedIn and up to five documents are optional; terms and privacy are required.

**Limits in the wizard.** Headline 120 characters; experience 0 to 100 years, in half steps on screen; education years 1900 to 2100; verification notes 500 characters. A LinkedIn link has one format on the wizard's verification step and in Settings, `linkedin.com/in/<name>`, and is stored in one canonical form.

**The finish page.** A new expert with no `callbackUrl` and no waiting invitation ends on "You’re all set", which states where the identity check stands and links onwards. Everyone else is redirected.

**The privacy notice** above the consent boxes folds its chat review, error report and rights paragraphs under a labelled toggle.

**Skills and specialties** come from a curated list per field of expertise, seeded in `prisma/seedFiles/1a-create-users.ts`, and an expert may type a skill the list lacks. A typed name is 2 to 60 characters of letters, digits, spaces and `. + # - & / @ ( )`, and must pass a gibberish check and a profanity check (`validateTagName()` in `utils/contentValidation.ts`, on the screen and on the server). A name is stored once per field. A real word in the wrong field is not caught; that was accepted because founding experts are vetted. A moderation queue for typed skills is the later option **(planned)**.

### Why curated skills plus free text

**Decided** 17 March 2026. **Enforced by** `validateTagName()`.

No outside list fitted. A curated list is relevant to each field, can hold what learners here ask for (such as UPSC or CAT coaching), and needs no call to another service.

| Considered  | Why not                                                                               |
| ----------- | ------------------------------------------------------------------------------------- |
| ESCO (EU)   | A classification, not a suggester: it matches words in descriptions and returns noise |
| Lightcast   | Needs a paid agreement                                                                |
| Tanova      | A small set of technology skills only                                                 |
| O\*NET (US) | Skills are mapped to occupations, not to fields                                       |

**Example.** Hannah's niche skill is not listed under Technology. She types it, and the next expert in Technology can tick it.

### Why the learner path is two screens

**Decided** in August 2026. **Enforced by** `ONBOARDING_STEPS` and the server schema, which treats every learner profile field as optional.

A learner should reach the marketplace after one form and consent; career stage and goals are filled in later, in the dashboard's settings. A one-screen consent gate was rejected because it loses name, date of birth and contact at sign-up.

**Look again when** the funnel (section 7) shows learners still dropping on these two screens, or people leaking away at the path choice on the first step.

### Why an organisation owner completes in one transaction

**Enforced by** `POST /api/organizations`.

The organisation, its billing account, the owner's membership, the workspace profile, the platform role `ORG_OPERATOR`, the date of birth and consent commit together. Saving the role at the first step and the flag after launch was rejected: it left a half-onboarded account and allowed a second organisation. A lost claim answers `409 ALREADY_ONBOARDED` and creates nothing. Back from the first organisation screen returns to the terms step, and nothing was written.

## 4. The submit

The action accepts only the signed-in person's own account (user id and email must match the session) and is limited to 10 submits a minute per user. Look for where the claim sits and what happens after the commit.

```mermaid
sequenceDiagram
  accTitle: Expert or learner submit
  accDescr: The action checks the caller. The server validates, claims the account and writes the profile in one transaction, then files verification after the commit. A lost claim re-reads the account.
  participant W as Wizard
  participant A as Server action
  participant D as Database
  W->>A: submit
  A->>A: own account, same email, rate limit
  A->>A: validate (OnboardingDataSchema)
  A->>D: claim the account
  alt claim lost
    D-->>A: 0 rows
    A->>D: re-read the account
    A-->>W: success, or ALREADY_ONBOARDED
  else claimed
    A->>D: profile, hours, background, score, consent
    Note over A,D: one transaction, 45 s at most
    A->>D: after commit, file verification
    A-->>W: success, warning or deferred
  end
```

| Outcome                                               | What the person gets                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------ |
| Committed                                             | `callbackUrl`, else a waiting invitation, else their dashboard     |
| Lost claim, and the account holds this path's profile | Success; nothing is written twice                                  |
| Lost claim, the other path                            | `ALREADY_ONBOARDED`: reload and continue from there                |
| Phone number already in use                           | `PHONE_TAKEN` on the phone field                                   |
| A field or window is refused                          | The wizard opens the step that owns it, with the server's sentence |
| Anything unexpected                                   | A generic message; one Sentry event                                |

A typed refusal (`OnboardingRefusedError`) carries a `code`, a `field` and sometimes a row `index`; `app/form/onboarding/field-map.ts` maps the field to its step and label. The wizard also validates the whole payload before sending, because the review step cannot fix anything itself.

**Skills and specialties** must belong to the chosen field of expertise, else the submit is refused `INVALID_SELECTION`. A LinkedIn address entered without documents is still saved.

**What a submit replaces.** Availability, work experience, education and achievements are deleted and written again. Certifications the list names by id are updated, so their files survive; the others are deleted, and their files after the commit. An absent array leaves that section alone, and an empty one clears it (`persistProfessionalBackground`).

**Verification is filed after the commit**, and only with a LinkedIn URL and at least one uploaded document (`shouldSubmitVerification`; an entry without a server-issued upload id does not count). Without them the response says `verificationDeferred`, the profile stays `PENDING_VERIFICATION` and unlisted, and the expert submits from Settings. If filing fails, the profile is kept and the response adds a warning. See [the verification lifecycle](./04-verification-lifecycle.md).

### Why verification may be deferred

**Decided** in August 2026. **Enforced by** `shouldSubmitVerification()`.

A person does the review and it takes time, so blocking onboarding on documents would add drop-off without speeding it. An unverified expert is not listed or bookable anyway.

**Look again when** the funnel shows deferred experts never submitting.

**Adding an expert side.** `addExpertIdentity` validates the same expert payload, locks the user row, and refuses a second concurrent add with `IDENTITY_ALREADY_ADDED`. It writes no role and touches no other profile. A `STAFF` or `ADMIN` account is refused any profile (`403 BACKOFFICE_HOLDS_NO_PERSONA`).

**Example.** Grace proves her email on Monday 11 January 2027 at 10:00 IST and picks Expert. At 10:40 she adds LinkedIn and one document and submits.

1. The claim sets her flag, date of birth and consent stamps.
2. The same transaction writes her `ExpertProfile`, her Monday 10:00 to 12:00 IST hours and her score.
3. After the commit her request is `PENDING` and her profile `UNDER_REVIEW`, and the draft is deleted.

If she also presses submit in a second tab, it waits on the user row, finds nothing to claim, sees her expert profile and reports success. Without the document, step 3 files nothing and her profile stays `PENDING_VERIFICATION`.

## 5. Drafts

The wizard saves one `OnboardingDraft` row per user, so a person can return on another device. A draft only restores the form; guards and upload permission read the `User` row. Look for how a stale tab is stopped.

```mermaid
stateDiagram-v2
  accTitle: Draft saving in one tab
  accDescr: Autosave starts only after the stored draft has loaded. A save with an old version stops the tab until the person chooses. The row is deleted on completion, start over or after 90 idle days.
  state "Loading draft" as L
  state "Autosave off" as Off
  state "Saving" as On
  state "Stopped, asks" as C
  [*] --> L
  L --> On: loaded
  L --> Off: failed twice
  On --> On: save, version + 1
  On --> C: DRAFT_CONFLICT
  C --> On: keep this tab's answers
  C --> L: reload
  On --> [*]: submitted, start over or idle
```

- **Versioned write.** `saveOnboardingDraftAction` updates only where `version` equals the version the tab last saw, then adds one. A stale tab gets `DRAFT_CONFLICT` and the choice to reload or to overwrite.
- **Load before save.** A failed load leaves autosave off, so it cannot overwrite answers it never saw.
- **Where the answers live.** `OnboardingDraft.payload`, a JSON column in Postgres, with `path` and `currentStep` beside it. The keys are the form's own, plus `organisation`: the organisation sub-step and its answers, including typed invitee addresses (`OrganisationDraftSchema`). The dashboard's create-organisation pages use no draft.
- **Consent is never stored.** The three boxes are asked and recorded at submit, so a restored draft opens the terms step before anything after it.
- **When it saves.** 800 ms after a step change and 2 s after an edit on any step; hiding or closing the page and signing out send what is waiting. Saves are limited to 30 a minute and refused once onboarding is complete, except in add mode.
- **Unsubmitted answers** survive Back and a jump in the step list as unchecked values: only a step's Continue, or the final submit, counts them.
- **Before a delete**, pending saves are drained, so a late save cannot recreate the row. "Start over" asks first, then deletes.
- **Size and shape.** The payload is JSON of at most 64 KiB (the database has `onboarding_draft_payload_size` too). Past the limit, saving stops and a banner names the largest field. A payload from an older wizard shape is not merged; the person starts at the first step and is told.
- **Restoring.** Anything already typed or submitted in this tab wins over the stored answers, which win over the account details add mode fills in. The wizard opens the saved step when the draft arrives; someone already typing is offered it instead. The row is deleted with the user on erasure.
- **Expiry.** A draft is kept for 90 days after its last save; the weekly `expire-onboarding-drafts` job then deletes it, repeating the age condition on delete ([housekeeping bounds](../jobs/housekeeping-bounds.md)).

### Why a draft row, not browser storage or real tables

**Enforced by** `OnboardingDraft` and the single completion transaction.

| Considered                                              | Why not                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Browser storage only                                    | Lost on another device, and erasure cannot delete it                                       |
| Save each step into the real tables                     | Creates half-built profiles, and some rows need an expert profile that does not exist yet  |
| A full rewrite of the wizard with its own state machine | The validation, transaction, claim and consent code was sound; the problems were on screen |

**Look again when** someone needs to filter or report inside the payload; promote that key to a column.

## 6. Certificate files and profile media

These four files save on their own routes, not with the settings save. Each is uploaded to the private `upload-staging` bucket, checked there, and published under a new key ([storage map](../storage/01-storage-map-and-buckets.md)). Each column write is a compare-and-swap on the previous value with the owner in the same condition.

| File             | Routes                                                                             | Published to, and what is checked                                                                         |
| ---------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Certificate file | `/api/user/certifications/[id]/file` and its `upload-url`, `commit`                | Private `documents`; 10 MB; PDF, JPEG, PNG or WebP by first bytes                                         |
| Cover image      | `/api/uploads/image/*` (`EXPERT_COVER`), `DELETE /api/expert/cover-image`          | Public `profile-media`; 5 MB; JPEG, PNG or WebP                                                           |
| Display image    | `/api/uploads/image/*` (`DISPLAY_IMAGE`), `DELETE /api/user/profile-display-image` | Public `profile-images`; 2 MB; JPEG, PNG or WebP                                                          |
| Intro video      | `/api/expert/intro-video` and its `upload-url`, `commit`                           | Public `profile-media`; 50 MB; H.264 with AAC or no audio, at most 120 s; an unreadable length is refused |

- **Company logos** in the experience sections come from Logo.dev. `NEXT_PUBLIC_LOGO_DEV_TOKEN` is public on purpose, because the token is restricted by domain.
- **Replays.** A commit repeated for a file the row already holds answers from the row, so the certificate and video clients send a commit once more after no answer or a 5xx (`sendCommit`). A 4xx is final.
- **Races.** The loser of two commits answers `409 SUPERSEDED` (certificate) or `409 VIDEO_CHANGED` (video) and deletes only its own copy. A removal that loses the same way deletes nothing.
- **Leftovers.** The previous file is deleted after a won write. A delete that fails is reported once and left to the storage reconciler.
- **Intro video.** The browser checks the file first and says how to fix a refused one. A committed upload clears the pasted video link.
- **Access.** A certificate file opens for its owner, `ADMIN` and `STAFF` through a 60-second signed link; anyone else gets 404.
- **Public profile.** It shows the cover, the uploaded video (or the pasted video link when there is none) and a "Document on file" badge (`documentOnFile`) that links nowhere. Each commit and removal purges the cached page, and so does a replay, because the first attempt may have stopped before its purge.

## 7. Funnel query

Client breadcrumbs reach Sentry only with an error, so they are not a funnel. Read the funnel from the draft and user rows, read-only.

```sql
-- Where people who have not finished are, and how long they have been idle.
SELECT d.path, d."currentStep", count(*) AS users,
       count(*) FILTER (WHERE d."updatedAt" < now() - interval '7 days') AS idle_7d
FROM "OnboardingDraft" d
JOIN "User" u ON u.id = d."userId"
WHERE u."onboardingCompleted" IS NOT TRUE
GROUP BY d.path, d."currentStep"
ORDER BY d.path, d."currentStep";

-- Verified sign-ups of the last 30 days, by what they became.
SELECT u.role, (e.id IS NOT NULL) AS expert, (l.id IS NOT NULL) AS learner,
       count(*) AS signed_up,
       count(*) FILTER (WHERE u."onboardingCompleted") AS onboarded,
       count(d."userId") AS with_draft
FROM "User" u
LEFT JOIN "ExpertProfile" e ON e."userId" = u.id
LEFT JOIN "LearnerProfile" l ON l."userId" = u.id
LEFT JOIN "OnboardingDraft" d ON d."userId" = u.id
WHERE u."createdAt" > now() - interval '30 days' AND u."emailVerified"
  AND u.role IN ('USER', 'ORG_OPERATOR')
GROUP BY 1, 2, 3;
```

A draft is deleted on completion and after 90 idle days, so the first query shows only people still in progress.

## 8. Profile completion score and Home checklist

`ExpertProfile.profileCompletionPercentage` is a stored score from 0 to 100 (`lib/profiles/profile-completion.ts`, weights in `PROFILE_COMPLETION_WEIGHTS`).

| Part                                                        | Weight |
| ----------------------------------------------------------- | -----: |
| Description of 40 characters or more                        |     15 |
| Headline                                                    |     10 |
| Years of experience                                         |      5 |
| A specialty or skill                                        |     10 |
| Availability: a weekly row or a custom window not yet ended |     15 |
| A plan                                                      |     15 |
| Work experience                                             |     10 |
| An image                                                    |      5 |
| Verified                                                    |     15 |

It is recomputed by onboarding, every availability write, an experience edit and a verification decision. A change to plans, a custom date ending or a profile save without hours does not recompute it; the next recompute catches up.

The expert Home checklist (`deriveExpertChecklist`) stores nothing and has five steps: verification, profile, hours, offering and payout setup. The profile step uses the same weights with availability, plan and verification left out, so it needs all 55 remaining points. The offering step counts only published offerings, while the score's plan part does not require publication, so an expert can read 100 and still see that step open. The list hides when all five are done.

## Where in code

- Claim, consent, gate eligibility: `utils/onboarding-completion.ts`; predicates and refusals: `utils/onboarding-shared.ts`
- Schemas and transforms: `utils/onboarding.ts`; server pipeline: `utils/onboarding-server.ts`; actions: `actions/forms/onboarding.action.ts`, `actions/onboarding-gate.action.ts`, `actions/onboarding-draft.action.ts`
- Screens: `app/form/onboarding/`, `app/onboarding/gate/`, `components/onboarding/`; guards: `lib/auth-guard.ts`; organisation create: `app/api/organizations/route.ts`
- Draft contract: `utils/onboarding-draft.ts`; expiry: `scripts/cleanup/expire-onboarding-drafts.ts`
- Files: `lib/profiles/certificate-file.ts`, `lib/profiles/intro-video.ts`, `lib/storage/image-upload.ts`

## Deprecated & Superseded Approaches

- Consent recorded when the address was verified, before the person had seen the purposes. Only the wizard, the gate, organisation creation, invitation accept and the operator gate write it.
- Provisional organisation-owner actions that saved the role first and the flag after launch.
- `STAFF` and `ADMIN` branches in the wizard, and `PATCH /api/form/onboarding/[id]`. Operators are created by `createBackofficeUser()`.
- Invitation accept setting `onboardingCompleted`; the gate replaced it.
- Consent timestamps sent by the browser, and marketing consent fetched when the box changed.
- Last-write-wins drafts, and upload permission read from the draft.
- Certifications deleted and recreated on every save.
- Uploading straight to the key a row names, and publishing a video at its upload key.
