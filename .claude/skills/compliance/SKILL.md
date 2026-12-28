---
name: compliance
description: Work on this repo's DPDP/consent/erasure/retention subsystem and the India-first compliance posture — the consent state model and its fail-closed gate, withdrawal versus erasure, the per-data-class retention engine, the processor inventory and vendor off-boarding, the terms-vs-privacy-policy change mechanism, and the staged DPDP commencement dates. Use when the user says "DPDP", "consent", "DPDP compliance", "privacy policy", "terms of service", "right to erasure", "delete my data", "data retention", "grievance", "RoPA", "processor", "India compliance", "cross-border transfer", "CERT-In", "data residency", "age gate", "18+", "minors", "signal retention", or is touching lib/compliance/, lib/novu/, lib/newsletter/, prisma's ConsentArtifact or ErasureRequest models, app/api/users/me/erasure-requests/, app/api/organizations/[orgId]/consent/, components/dashboard/account/ConsentSection.tsx, jobs/compliance/, or docs/compliance/.
---

# Compliance

The index for the data-protection domain: what a person agreed to, what that
permits, how it stops, and how it is proven to a regulator. The facts live in
`docs/compliance/`; this skill holds the doctrine
and the decision procedure.

Marketing consent for the newsletter (one `MARKETING_COMMS` ledger for accounts and guests, the lock order and erasure) is described from the product side in the `growth` skill (`.claude/skills/growth/SKILL.md`).

## Standing instruction — India-first

**The default legal frame is Indian law.** DPDP Act 2023 + DPDP Rules 2025, IT Act
2000, IT Rules 2021, Consumer Protection Act 2019, CERT-In Directions 2022, CBDT
s.194-O. ~90% of customers are Indian. Reach for GDPR/CCPA only for the foreign
slice, and label it as such.

Full reference, including the staged commencement dates and what is enforceable
_today_ versus in 2027: **`docs/compliance/01-india-first-posture.md`**. The dates
to quote: the DPDP Rules are G.S.R. 846(E) of 13 Nov 2025 (14 Nov is only the
press-release date), Rule 4 starts 13 Nov 2026 and the substantive duties about
13 May 2027; the E-Commerce (Amendment) Rules 2026 (G.S.R. 789(E)) start
1 Jan 2027, tracked in #2666.

| Reference                          | Purpose                                                                                                                                                                                         | Read it when                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `references/decision-procedure.md` | The branching procedure for a consent change, a withdrawal, an erasure request, or a terms/privacy rewrite — which instrument applies, what state transition follows, what evidence must exist. | First, for any of those four asks.             |
| `references/gotchas.md`            | The specific defects this subsystem has had, and the class of mistake each one represents.                                                                                                      | Before changing anything in `lib/compliance/`. |

## The four separations

Everything in this domain follows from these. They are table boundaries, not
conventions, and collapsing any of them is how the design breaks.

1. **Authn ⇄ Consent.** Two machines, two tables, two audit streams. Login
   success is not consent; never derive one from the other.
2. **Withdrawal ⇄ Erasure.** Two events, two states, two records. One may
   _impute_ the other (PECR/ICO do); the audit must show which was requested.
3. **Subject ⇄ Processing.** Consent is per (subject × purpose × notice
   version). Never a user-level boolean — bundling is the named anti-pattern.
4. **Consent axis ⇄ Retention axis.** Legal hold and retention suppress over
   _retention_, orthogonally. A hold on the consent axis destroys the evidence
   you need to defend the hold.

## The gate

```ts
// Fail-closed whitelist. Everything not matching is a denial.
MAY_PROCESS(purpose) :=
    state(purpose) == GRANTED
 && noticeVersion(purpose) == CURRENT_NOTICE_VERSION
 && !retention.onHold(subject, dataClass)
 && now < retention.until(subject, dataClass)
```

**Collapse to deny at the gate; keep the states distinct in the machine.** This
is the reconciliation between CNIL's "any inaction is a refusal" and the Consent
Manager APIs' ability to record _why_ there is no consent. Both are right, at
different layers. Building only the legal view is the standard mistake.

## Doctrine

- **A ToS re-acceptance can never carry new data-processing consent.** Separate
  instruments, separate records, separate withdrawal mechanics. India has no
  express anti-bundling clause today; that is not permission.
- **Withdrawal is prospective and purpose-scoped.** It does not delete data
  already collected, and in-flight orders survive (DPDP s.6(5)).
- **New notice text ⇒ new record, never a relabel.** Shipping new copy must
  invalidate old grants against the new text.
- **Erasure is a per-data-class decision, recorded per record** — including the
  decisions to retain, and why. Absence of deletion is evidence too.
- **Read consent at the point of processing, not at enqueue.** Never trust a
  consent value copied into a job payload or a stale tab.
- **Vendors get minimal fields.** Stream receives only `id`, `name`, `image` and `role` under `STREAM_DATA_PROCESSING` (`lib/compliance/purpose-codes.ts`), built by `toStreamUser()`; `stream-sync` unsets older contact fields.
- **Vendor work is durable.** A process death between commit and the processor
  call must not lose the obligation. Outbox row in the same transaction, drained
  by a retry job.
- **The burden of proof is on us** (DPDP s.6(10)). An unread email is not
  evidence. Version-pin everything.

## Re-use

The intended use of this work is **another company**. So:

- The portable architecture is four separations (contract acceptance versus
  data-processing consent, consent versus erasure, state versus evidence,
  gate versus policy), a whitelist consent gate, a per-data-class retention
  engine and a jurisdiction registry. A new country is a new entry in
  `jurisdictions/`, never a rewrite.
- Every decision should trace to a claim with a source, a date checked and a
  confidence marker. **A decision with no such claim is a guess.**
- Do not copy the India answers. Copy the questions and the sources.

## Adults only, and the fraud signals

- **18+ only (owner decision, 2026-11-09).** Never build a parental-consent, guardian or minor flow. `DateOfBirthSchema` (`lib/compliance/age.ts`) is the one rule, and the date of birth is the only age ask: one neutral date field (the 18 cutoff is not named before entry; an under-18 date shows `UNDER_AGE_MESSAGE` inline and the server refuses it), no "I am 18" checkbox and no `adultConfirmed` field (owner decision, 2026-11-09). The wizard, the gate (`completeOnboardingGateAction`) and the organisation-create `onboarding` block each parse an 18+ `dateOfBirth`. Age is counted on the IST calendar day: a person is 18 from 00:00 IST on their 18th birthday (`ageInYears` compares the stored day with `istCalendarDay`). `claimOnboardingCompletion` stamps `User.adultConfirmedAt` (server time) when the date of birth it is given passes `isAdult`, and the data export includes it; a new completion path must pass its parsed `dateOfBirth` in. Operator accounts (`lib/auth/operators.ts`) are created already onboarded with no date of birth and are not stamped. A new route that stores a date of birth or completes onboarding must parse it with `DateOfBirthSchema` and refuse with a typed `VALIDATION` error on `dateOfBirth`; `PUT /api/user/[id]` does and no longer accepts `onboardingCompleted`. The Terms (3.1 Eligibility) and the privacy policy (section 8) say the same; keep the three in step.
- **Consent is written only where it was asked.** The wizard, the gate, organisation creation, invitation accept, the operator gate, Settings and the newsletter confirmation write `ConsentArtifact` rows. Never record it at sign-up, email verification or sign-in.
- **Nobody books or buys before onboarding.** A route that creates or pays for a booking or purchase uses `requireApiAuth({ onboarded: true })`, which answers 403 `ONBOARDING_REQUIRED`; its browser caller goes to onboarding and back through `fetchWithIdentity` or `onboardingHref`.
- **Unfinished accounts go after 30 days (owner decision, 2026-12-28).** A verified account that never finished onboarding, with nothing attached and no pending invitation, is deleted 30 days after creation, and an unverified one after 7, both by `purge-unverified-users`. The wizard and privacy section 3.5 state the days from `lib/auth/unfinished-account.ts`.
- **Signal retention.** `Referral.ipHash` and `userAgent` are nulled 180 days after the referral is terminal, 180 days after creation if it never settles (`SIGNED_UP`, `QUALIFYING`, `HELD`), and in `scrubUser`; the user-agent is stored as sent, not hashed, and the privacy page says so; `Payment.payerVpaHash` and `payerPhoneHash` are nulled 2 years after capture and stay through erasure until then. The windows and predicates are in `lib/compliance/signal-retention.ts`, run by the daily `prune-audit-logs` job. Do not add a job or a Redis lock for them.
- **Consent artifacts are kept 7 years** (`auditRetainedUntil`): proof of consent under DPDP s.6(10) plus the limitation periods, with counsel to confirm. No code.
- **Policy copy names only integrated vendors.** The processor list is privacy section 4.2, the export's `sharedWithDataProcessors` and the table in `docs/compliance/02-dpdp-and-privacy.md`; Stripe, Neon, Google Analytics and Hotjar are not integrated and must not be named. Add a processor to all three together, and bump the matching `POLICY_DATES` entry (`app/(pages)/constants.ts`) on any change to a policy page. `TERMS_VERSION` moves only when a `PURPOSE_CODE_META` text changes.
- **Grievance numbers.** The promise is 24 hours to acknowledge and 7 days to resolve (`lib/support/sla.ts`); 15 days, 48 hours and one month are statutory ceilings, never our promise. The automatic receipt is the acknowledgement (`receiptAcknowledgement()`), and support case files are deleted 1 year and case text 3 years after closing (`lib/support/evidence-retention.ts`).
- **Privacy complaints are support cases.** `POST /api/compliance/grievances` opens a `PRIVACY_COMPLAINT` case; nothing writes `DpdpGrievance`. Any row left from the old form is outside the staff queue: the compliance grievance summary shows its count when above 0, and the contract migration that drops the table must raise while a row exists (both projects held 0 rows on 2026-12-18).
- **Tax positions** that this posture rests on (s.9(5) not applicable, no s.52 TCS under the principal model, s.194R not applied, all pending the accountant) are in `docs/compliance/01-india-first-posture.md` and `docs/decisions/2026-11-09-tax-compliance-and-pricing-levers.md`.

## Money-adjacent consequences

Erasure and consent both intersect the money path, and the reasoning is not
obvious from the compliance side alone. `/finance` and `/enterprise` own it.

- The money-in-flight gate on erasure is a **correctness** requirement, not a
  compliance nicety: failing a settlement in flight is unrecoverable.
- There is one deletion path. `DELETE /api/user/[id]` runs
  `scrubUser(..., { selfService: true })`, which opens the `ErasureRequest` in
  its own transaction; never delete the `User` row at a door. Only the sweep's
  `ACCOUNT` step (`lib/compliance/erasure/account-removal.ts`) removes it, last,
  because the rows under it are the only index to the person's files. It stays
  for any row under it that is also somebody else's record (complaints,
  undecided reports, reviews, memberships, sales, our verification decisions):
  they cascade, so only `hasRetainedHistory` and the count under the row locks
  keep them. Decision:
  `docs/decisions/2026-12-11-self-service-deletion-erasure-request.md`.
- A scrub claims its request with `claimOpenRequestTx`, never a read and then a
  write, and only a `PENDING` request can be rejected: a rejection that lands
  first makes an operator's run roll back (`ErasureRequestClosedError`) and a
  self-service one open its own request. Hand a request back to `PENDING` only
  through `returnUnscrubbedRequest`.
- The operator's process and reject are `withOpsAction` doors. Their audit row,
  and a breach report's, holds ids and counts only: never a name, an email or
  anything else of the erased person, because the row outlives the erasure.
- A table that cascades from the account or a profile survives an erasure,
  because the row usually stays. A new one, or a new text column, fails
  `__tests__/db/erasure-inventory.db.test.ts` until
  `__tests__/fixtures/erasure-inventory.ts` says what becomes of it; make the
  scrub or `hasRetainedHistory` do that, and update the table in
  `docs/compliance/02-dpdp-and-privacy.md`.
- `ErasureRequest.userId` is null once the account row is gone, and
  `ConsentArtifact.userId` too; a reader of either must accept null.
- Statutory retention (tax, accounting) **overrides** erasure. That is not a
  failure to comply; it is the reason the retention engine records a basis
  instead of deleting.
- Vendor-side copies are part of erasure. `scrubUser` deletes the R2 object,
  the preview folder (clip and thumbnail), the transcript and Stream's copy of
  the user's 1:1 recordings; the row is marked `EXPIRED` only after the vendor
  confirms. A failed vendor delete fails the erasure and stays retryable —
  never downgrade it to a database-only delete.
- An `ErasureRequest` becomes `COMPLETED` only through
  `completeErasureRequestIfSettled` (`lib/compliance/erasure/request-completion.ts`):
  one conditional write that also requires every Stream revocation and vendor
  erasure step to be `SENT`, and that stages the completion notice to the
  address the scrub saved on `noticeEmail` (`lib/compliance/erasure/notices.ts`).
  The `STREAM` step is `SENT` only once Stream's delete task reports done: it
  keeps the task id in its payload and the drainer polls it (`stream-deletion.ts`).
  `runStreamDeletionStep` is the only issuer of the person's Stream delete (no
  revocation row for the person themselves): it writes `streamDeleteIssuedAt`
  over the payload it read before the delete, issues nothing when another
  attempt wrote first, and lets a "not found" settle only a first delete; after
  an issued, failed or unrecorded one the step stays owed for an operator. The
  scrub writes the person's `USER` chat mark on its transaction (also on a
  repeated scrub), so the chat reconciler re-reads every chat of theirs: a DM
  with an erased side stays read-only, a group chat drops them and stays open.
  The scrub's write of the `User` row orders it with any DM reopen, which shares
  both people's rows first. The first call after the commit revokes their Stream
  tokens and freezes their one-to-one chats, ahead of every other vendor call,
  freezing even when the revoke fails; the `STREAM` step repeats both and owns
  the retry. Each organisation's
  `USER_ERASURE_PROCESSED` audit row names the membership
  (`targetOrgMembershipId`) and the status the erasure replaced
  (`details.previousStatus`), read from the memberships the scrub locks right
  after the `User` row (lock order: user row, membership rows, expert profile;
  a door that creates a membership or brings back a `REMOVED` one calls
  `lockUnerasedUserTx(tx, userId, "key")` as its transaction's first statement
  and refuses on false, or uses `"write"` when it also updates the user row;
  a new session is checked after its insert by `refuseErasedSession`, and
  `claimOnboardingCompletion` matches only `erasedAt: null`, so a new writer of
  a person's details carries one of the two guards);
  the chat reconciler reads it, and a row pruned
  after its two-year `SYSTEM` retention reads as a departure. An
  async vendor delete follows the same shape: a durable intent before the call,
  the accepted task id saved before anything settles. Every external side effect has a step row: Novu,
  Stream, Razorpay, and `STORAGE` for the user's stored files (Supabase Storage,
  R2, Stream recording copies). A dead-lettered step is still owed, so the
  request stays `IN_PROGRESS`; reprocessing it from the admin route re-arms that
  step for the retry sweep.
- `STORAGE` settles only when a fresh listing proves the files gone: empty a
  Supabase folder by re-listing it from the start until a listing is empty,
  never by offset paging while deleting, and re-list the R2 prefix and Stream's
  recordings after their deletes; a missing bucket lists as empty, any other
  listing error stays owed. And it settles only from a pass that began
  `LATE_WRITE_WINDOW_MS` (3 h, `lib/compliance/erasure/storage-hold.ts`) after
  the erasure and after the last 1:1 recording it removed: a signed upload URL
  (2 h) or a running copy can still write until then. Until that time the step
  is `PENDING` with a future `nextRetryAt` and spends no attempt. Any new
  upload door for a person's files must finish inside that window and be
  visited by `retryErasedUserStoredFiles`. The closing pass lists each location
  itself; never prove a file gone from a row, a timestamp or one page of rows,
  and fail when the runtime cannot read a location. The list of locations is
  decision 11 of `docs/jobs/05-outboxes-and-owed-work.md`; add
  a new one there.
- Write a vendor step's outcome only through `recordVendorStep`
  (`lib/compliance/erasure/vendor-step.ts`): it compares the status and attempt
  count it read, so concurrent failures cannot strand a step in `RETRY` at the
  cap. The scrub's Stream revocation failure is written only
  `WHERE status <> 'SENT'`, vendor steps are staged with `createMany` and
  `skipDuplicates`, and the route's request-status writes only while the
  request is `PENDING` or `IN_PROGRESS`, so an overtaken attempt never reopens
  settled work.

## Marketing consent, newsletter, cookies, mail erasure

- `MARKETING_COMMS` is the only marketing control. Its grant upserts the account's `NewsletterMailingListMember` row `SUBSCRIBED` in the same transaction as the artifact; its withdrawal unsubscribes the account's rows (`lib/newsletter/consent-link.ts`, called from `app/api/user/privacy/consent/route.ts`). No double-opt-in email: the artifact is the evidence.
- The newsletter unsubscribe (`unsubscribe` in `lib/newsletter/service.ts`) commits first, then withdraws a linked account's `MARKETING_COMMS` in its own best-effort transaction. Never put the two in one transaction, and never answer "unsubscribed" when the write failed.
- Offer only `OFFERED_PURPOSE_CODES`. `ANALYTICS` is kept for stored artifacts but never offered or granted until a real analytics tool exists; do not write copy that claims analytics or telemetry.
- Every marketing grant records `consentProvenance(headers)` (`lib/newsletter/consent-link.ts`): the middleware-stamped IP via `lib/request-ip.ts` and the user agent.
- Look consent up by purpose (`purposeCodeAliases`), never by a notice `version`. Grants stamp `TERMS_VERSION` (`lib/compliance/purpose-codes.ts`) on the server; bump it when any purpose text in `PURPOSE_CODE_META` changes, and render purpose text only from `PURPOSE_CODE_META`. User-facing consent copy is plain words: never render a purpose code, `ust_` token or statute citation; the shared notice is `components/compliance/DataProtectionNotice.tsx`.
- `CookiePreference` is unread and `NotificationPreference` has no marketing column; never add a reader or writer. There is no cookie banner: the site sets essential cookies only. Adding any non-essential script needs a consent prompt and a privacy-policy update first.
- Erasure reaches every file store: inside `scrubUser`, `abortUserUploadsTx` CASes the user's live `MultipartUpload` sessions to `ABORTED` and `scrubProfileFilesTx` (`lib/compliance/erasure/profile-files.ts`) nulls the image, cover and intro video columns and deletes the certification, verification document and departing-plan material rows; after commit `purgeProfileFiles` lists the owner's staged folders in the private `upload-staging` bucket first, then the folders in `profile-images`, `profile-media`, `plan-images` (after `takeDownCovers` clears the columns of the person's own plans and products, sold or not, never an organisation's) and `documents` (`erasedFolders`, order `PURGE_BUCKETS`; keep staging first, and build or parse a per-person image folder only in `lib/storage/profile-folders.ts`), and `releaseErasedUserUploads` releases R2 in each session's own bucket; the retry (`retryErasedUserUploads`) also releases an erased creator's `ABORTED` product session in the products bucket. A departing plan is personal, has no `PENDING` or `ACCEPTED` co-host, and has no learner entitled (`NO_LEARNER_ENTITLED`); organisation plans and products keep theirs. Every commit into a purged folder (image, cover, plan or product cover, intro video, certificate file, verification document, plan material upload and replace) refuses an erased owner through `lockUnerasedUserTx` (`lib/compliance/erasure/live-owner.ts`) and deletes its own upload; the purge covers certificate sub-folders (`certifications/<userId>/<certificationId>/`); every upload link for those folders signs into `upload-staging`, so a late PUT can only land in staging, and `reconcile-document-storage` deletes staged files older than 24 hours by listing the bucket (a backstop; `COMPLETED` waits for a purge taken after the late-write window) and, in the public image buckets, an unreferenced object in an erased owner's folder at any age (`erasedOwnerDeleted`; a live or unresolvable owner and the `documents` bucket keep 7 days); session documents are purged by row, and their staged uploads by booking folder; once either party is erased their booking refuses new documents (`DOCUMENTS_CLOSED`), and a write that adds one calls `lockDocumentParties` before any other lock and then `requireWritableParty`; the one exception is the learner withdrawing their own file still waiting for review after the expert's erasure (`requireRemovingParty`, `documentWithdrawalRefusal`), which adds no file (`docs/decisions/2026-12-12-learner-withdraws-after-expert-erasure.md`); support evidence stays for the 180-day purge, but `scrubSupportPiiTx` tombstones the person's unconfirmed support uploads and the support upload route refuses an erased uploader through `lockUnerasedUserTx` (staff and the other side may still add evidence). Add a new folder to the purge only together with that guard. A failed vendor delete returns a failure line (`profile_files:<bucket>…`, `multipart_uploads…`) that keeps the request `IN_PROGRESS` for a re-run; `COMPLETED` with `completedAt` is the completion signal, and `ABORTED` or retained `DONE` upload rows legitimately remain. Runbook: `docs/storage/03-file-runbooks.md`.
- Linked verification documents are deleted 180 days after an `APPROVED` or `REJECTED` decision (`decidedDocumentWhere` in `scripts/cleanup/sweep-verification.ts`: both `reviewedAt` and `updatedAt` older than the cutoff; `SUPERSEDED` requests keep theirs); row first, by a `deleteMany` that repeats the arm's filter, then the object through `deleteAsset` only when that row was deleted, so a document linked meanwhile keeps both (`deleteDocumentsWhere`). Do not reorder it to object first. Do not add a job.
- Erasure's mail scrub is `scrubMailFootprintTx` (`lib/compliance/erasure/mail-footprint.ts`), inside the `scrubUser` transaction: `NewsletterMailingListMember` rows deleted and the address's pseudonymous `MARKETING_COMMS` artifact withdrawn, queued `EmailOutbox` dead-lettered `policy:recipient_erased` and redacted, `recipient` on every `EmailOutbox` row (settled too) and the `newsletter:<address>` / `contact:<address>` `entityRef` replaced by an `erased:<digest>` marker that `emailPolicyRefusal` and `emailReplayRefusal` refuse, the address removed from every batch (`review:erased_recipient` when a queued batch's key may have been seen). `EmailSuppression` is kept on purpose so the address stays unmailable. Their sent rows lose subject and bodies, and their `EmailEvent` rows keep only the event type, provider ids, times and bounce class (`scrubDeliveryEventsTx`). Bells are dropped at send time (`unerasedRecipients`). Proof: `__tests__/db/erasure-mail-footprint.db.test.ts`, `__tests__/db/erasure-kept-records.db.test.ts`.
- Erasure keeps `MeetingPresence` rows (three-year dispute window) under an `erased:` pseudonym prefix, keeps the star of every expert or product review they wrote while clearing its text and its revisions' text and showing it without a name, clears the text of their own replies, and replaces the reason of a review report they made as a seller with `[erased]` (`lib/compliance/erasure/kept-records.ts`), also when an already-erased account is processed again. A reply or report reason on an organisation's product is the organisation's statement and stays. A completion notice that ends `FAILED` or `DEAD_LETTER` without a provider id loses its address and body on the sweep's next pass (`scrubSentCompletionNotices`). A host's or co-host's erasure waits while a group session they host has ended and is still `SCHEDULED`, because the outcome sweep reads their presence (`sessionsAwaitingOutcome`).
- Erasure also deletes the user's `AppointmentWaitlist` (notify-me) and `WindowBackupInterest` rows inside the `scrubUser` transaction; the stale-requests job deletes settled `AppointmentWaitlist` rows 30 days after their last change and settled `WindowBackupInterest` rows 30 days after `windowEnd` (`purgeSettledBackupInterest`).

For how the breach and MSME alert emails are routed and guarded, see [docs/email/README.md](../../../docs/email/README.md).

## Dark patterns and the displayed certificate

Any change to pricing, checkout, promo, ranking, consent, notification copy or uploads re-opens a row of [the dark-pattern self-audit](../../../docs/compliance/06-dark-pattern-self-audit.md); add the finding there. Orders shown to buyers must match `/how-we-rank` (`app/(pages)/how-we-rank/page.tsx`), and no placement may be paid for unless it is labelled Sponsored. The certificate page `/compliance-certificate` returns 404 until `DARK_PATTERN_AUDIT` in `lib/company.ts` has a signatory name and signing date; never fill them without the director's signature. An anonymous grievance complainant gets a copy of the complaint only after their address is confirmed.

## Breach deadline staging

Preserve the boundary between recipient transactions and digest completion when
refactoring `lib/compliance/databreach-deadline-alerts.ts`. Stage recipients
sequentially with budget checks; keep email and notification obligations on the
supplied transaction client. Aggregate errors before deciding completion, including
an invalid officer configuration that must still allow eligible admins to stage.

Retention and deadline workers preserve the original caller `startedAt` across maintenance checks, lease admission and batch slices. Check the budget after awaited selection/officer/chat work before admitting another write; timeouts leave continuation visible. Keep the existing consent-delete gate and stored retention deadlines. [Worker contracts and verification](../../../docs/jobs/housekeeping-bounds.md) also document the ticker owner and operator recovery.

## Which database each environment uses

Production reads `familiarise-prod`. Deploy previews, the `dev` branch deploy, local checkouts and CI share `familiarise-dev`, so another person's rows there are not yours to change, and anything in it that looks like a real person is treated as private. A preview is a public URL: real operators keep 2FA on every deployment, only the exempt list in `lib/auth/qa-accounts.ts` skips it off production, and the seeded TOTP operators are repaired only by the owner with `scripts/auth/repair-qa-operator-2fa.ts --apply`. The vendor × environment matrix is [docs/start-here/10-environment-split.md](../../../docs/start-here/10-environment-split.md).

## Retention windows

Every log-like and audit table has a window, a legal driver and a named prune job. Read [the retention table](references/retention-windows.md) before adding or changing any of them; the same table is in `docs/compliance/02-dpdp-and-privacy.md`.
