---
title: Deletion policy
band: 40-compliance-and-data
audience: sde3
status: live
last-reviewed: 2026-06-05
---

# Deletion policy

This document defines when the codebase should **soft-delete** (flip a status flag) versus **hard-delete** (`prisma.x.delete()` / `deleteMany`). The current codebase already follows most of these rules; this doc captures the policy so new routes stay consistent.

## The one-line rule

**Default to soft-delete.** Hard-delete is reserved for four specific cases — everything else uses a typed status enum with a terminal value.

## Why soft-delete by default

1. **Audit trail preservation.** Compliance reviews ("did Wipro have access to Program X in Q2?") need historical truth. Hard-deleted rows can't answer the question.
2. **Reversibility.** Accidents happen — a misclick shouldn't require DB restore. Soft-delete lets an OWNER (or admin) restore by flipping status back.
3. **Foreign-key integrity.** `onDelete: Cascade` is seductive but dangerous — one accidental hard-delete on a high-fanout entity can erase dependent rows you didn't intend. Soft-delete keeps the row available to joins + downstream queries while marking it as inactive.
4. **Compliance retention.** Financial records (Payment, OrganizationInvoice, Refund, Earnings) must be retained for 5-7 years per Indian tax + accounting law. You cannot actually delete a paid invoice; the most you can do is a tax-void / tombstone.

## The soft-delete pattern

Every entity subject to soft-delete exposes a typed `status` enum with an explicit terminal value. Route handlers transition status; they never call `prisma.x.delete()`.

Concrete examples from the codebase:

| Entity                | Status enum                    | Terminal values                                    | Transition route                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OrgMembership`       | `MemberStatus`                 | `REMOVED`                                          | `DELETE /api/organizations/[orgId]/members/[memberId]` flips to `REMOVED`                                                                                                                                                                                                                                                                                        |
| `Organization`        | `OrgStatus`                    | `DEACTIVATED`                                      | `POST /api/admin/organizations/[orgId]/verify` with `action=DEACTIVATE`                                                                                                                                                                                                                                                                                          |
| `Invitation`          | (String)                       | `CANCELED`, `EXPIRED`                              | `DELETE /api/organizations/[orgId]/invitations/[invitationId]` → `CANCELED`; `cleanup-auth-tokens` cron → `EXPIRED`                                                                                                                                                                                                                                              |
| `Contract`            | `ContractStatus`               | `TERMINATED`, `EXPIRED`                            | `PATCH /api/organizations/[orgId]/contracts/[contractId]` with status transition                                                                                                                                                                                                                                                                                 |
| `Program`             | `ProgramStatus` + `archivedAt` | `CANCELLED`, `COMPLETED`; archive via `archivedAt` | `DELETE /api/organizations/[orgId]/programs/[programId]` → soft cancel if assignments exist; hard-delete only if zero assignments. Archive (`archivedAt`, #777 §B) is a separate **soft-hide** — it removes the program from active lists without ending it; once `configLockedAt` is set the program can never be hard-deleted (financial history rides on it). |
| `OrganizationInvoice` | `OrgInvoiceStatus`             | `VOID`, `CANCELLED`, `REFUNDED`                    | Status transitions via `PATCH` or webhook                                                                                                                                                                                                                                                                                                                        |
| `SsoProvider`         | (via delete with guard)        | row removed                                        | hard-delete here is a known exception — see Case 4 below                                                                                                                                                                                                                                                                                                         |

When you need to query "active rows only," filter by `status: { notIn: [/* terminal values */] }`. Active scope is enforced at the query site, not via Prisma middleware — explicit is better than magical.

## The four hard-delete cases

Hard-delete is only acceptable in one of these four cases.

### Case 1 — Ephemeral config rows with no audit value

Rows that exist purely as runtime state + have zero historical interest beyond their TTL window:

- **BetterAuth `Session` and `Account`** rows — deleted on logout or session expiry. No retention value.
- **Tentative `AppointmentOccurrence`** rows — deleted when payment fails or the webhook rolls back an appointment (see `app/api/webhooks/utils.ts`, `lib/payments/webhooks/handlers.ts`).
- **Abandoned `WalletTopUp` rows** are no longer a hard-delete case. `cleanup-abandoned-org-top-ups` marks a `PENDING` row whose gateway order held no payment `FAILED` and keeps it, because a Razorpay order cannot be cancelled and a late payment on it must still find its row (`confirmTopUp` credits it). A _confirmed_ top-up is never reaped — it owns a balanced `TOPUP` journal transaction (`LedgerEntry` rows are immutable, see Case 3).

### Case 2 — DRAFT-only entities with no commercial commitment

Rows that were created but never entered the commercial lifecycle:

- **`Contract`** in DRAFT — hard-delete only; ACTIVE / SIGNED contracts transition through `TERMINATED` / `EXPIRED` instead.
- **`OrganizationInvoice`** in DRAFT — hard-delete. Any invoice that was ever ISSUED must transition to `VOID` / `CANCELLED` / `REFUNDED`, never be deleted.

The route handler is responsible for the precondition check:

```ts
if (contract.status !== "DRAFT") {
  throw Object.assign(new Error("Only DRAFT contracts can be deleted"), {
    httpStatus: 409,
  });
}
await tx.contract.delete({ where: { id: contractId } });
```

### Case 3 — DPDP erasure scrub (§8(7) duty, §12 right)

When a data subject exercises their right to erasure under the DPDP Act 2023, the platform erases their personal data through a **tombstone scrub** rather than a row deletion. The legal basis is twofold. The Data Fiduciary's erasure duty is Act §8(7), read with Rule 8 of the DPDP Rules 2025: personal data must be erased once the specified purpose is no longer served, **"unless its retention is necessary for compliance with any law for the time being in force."** The data principal's corresponding right to request erasure is Act §12. Our scrub leans squarely on that statutory retention exception — Indian tax and accounting law (a 5–7 year keep on financial records) overrides the erasure right for money rows, so we pseudonymise the actor and retain the books. This is the exact carve-out the Rules contemplate, not a workaround.

The implementation is a tombstone scrub:

- `User` row stays (financial records depend on it). Identifiable fields (`name`, `email`, `phoneNumber`, `image`) are overwritten with deterministic tombstones: `email = erased-<hash>@erased.invalid`, `name = ERASED_<hash>`.
- `LearnerProfile` / `ExpertProfile` rows stay; their free text, links and preferences are nulled.
- Work history, education, certificates and achievements are deleted, whether or not the account row stays. [What an erasure does to each table](../../compliance/02-dpdp-and-privacy.md#what-an-erasure-does-to-each-table-under-an-account) lists the rest.
- `OrgMembership` status flips to `ERASED` (new enum value, additive).
- BetterAuth `Session` / `Account` rows ARE hard-deleted (Case 1).
- `OrgAuditLog.details` JSON is scrubbed in-place for rows mentioning the erased user.
- Financial rows (Payment, Refund, OrganizationInvoice) and the
  double-entry journal (`LedgerTransaction` / `LedgerEntry`) are
  retained — legal retention supersedes erasure. `LedgerEntry` is
  immutable (`onDelete: Restrict` on both its transaction and account
  FK; reversals are explicit counter-transactions, never row edits or
  deletes), so erasure can only **pseudonymize the actor** — it never
  touches a money row. The tombstoned identity is enough to de-link.

**Status (PR #655, May 2026):** Phase 2 has landed. The manual log
`docs/compliance/erasure-requests-manual-log.md` is now read-only —
new requests flow through the API path below. Existing manual
entries remain for historical audit continuity.

> **War story — "erase the user" vs "never edit a money row".** DPDP
> §8(7) says erase the data subject's personal data once the purpose is
> served — with an express exception where retention is necessary to
> comply with another law. Indian IT-Act retention says keep financial
> records for years. These collide head-on the moment an erased user is
> the actor on a paid invoice or a payout, and the §8(7) exception is
> precisely what resolves the collision in favour of retention for the
> money rows. The two-table double-entry journal makes the collision
> non-negotiable on one side: `LedgerEntry` is `onDelete: Restrict` on
> _both_ its transaction and account FK, and reversals are explicit
> counter-transactions — there is no code path that edits or deletes a
> posted money row. So erasure could not be "delete the rows that mention
> the user." The resolution (shipped in `e40914fa`,
> `lib/compliance/erasure/scrub-user.ts`) is **pseudonymize the actor,
> retain the money**: overwrite the `User`'s identifiers with
> deterministic tombstones, stamp a one-way `pseudonymousId =
sha256(userId + ERASURE_SALT)`, and leave every `Payment` /
> `OrganizationInvoice` / `OrganizationPayout` / ledger row intact — the
> tombstoned identity is enough to de-link the human while keeping the
> books auditable. The companion read-side guard,
> `lib/enterprise/audit-sanitize.ts` (hardened in `bd61b3fb`), keeps the
> _next_ leak from happening in reverse: it redacts engineering noise
> (Prisma errors, stack frames) out of the org-visible audit projection
> so an erased-user investigation can't surface raw internals. Two
> mechanisms, one principle: the row survives, the identity does not.

**Persona — an IIT Madras student invokes erasure.** IIT Madras is a
HYBRID campus org in the design-partner set; a graduating student who
booked consultations through it files §12. Walking what `scrubUser`
does to them: their `User.name`/`email`/`phone`/`bio` become tombstones,
their `OrgMembership` on IIT Madras flips to `ERASED`, their BetterAuth
`Session` + `Account` rows are hard-deleted (immediate sign-out
everywhere), and a `member.removed` webhook fires to IIT Madras with
`source: "dpdp_erasure"` so any HRIS downstream deprovisions too.
What **survives**: the `LedgerTransaction`/`LedgerEntry` rows for every
booking they paid for (immutable, retained), and a `USER_ERASURE_PROCESSED`
audit row on the org — _pseudonymized_, but kept past the user's own
erasure as the regulatory evidence-of-erasure record for its two-year retention. The student is
gone; the org's books and the proof-of-compliance are not.

#### Request lifecycle

The flow runs through four steps and a self-imposed clock.

1. The user files a request via `POST /api/users/me/erasure-requests`,
   which is idempotent — re-filing while a PENDING request is already
   open returns the existing row rather than creating a duplicate, and
   the new row lands at `ErasureRequest.status = PENDING`.
2. An admin reviews the queue via `GET /api/admin/erasure-requests`.
3. The admin processes a request via
   `POST /api/admin/erasure-requests/[id]/process`, which flips the
   status to IN_PROGRESS, re-arms any dead-lettered vendor erasure step,
   runs `scrubUser`, and marks the row COMPLETED only once no
   `StreamRevocationOutbox` or `VendorErasureOutbox` step of the request is
   owed (`completeErasureRequestIfSettled` in
   `lib/compliance/erasure/request-completion.ts`, one conditional write that
   the retry sweep uses too). Each external side effect is a step row: Novu,
   Stream, Razorpay, and `STORAGE` for the user's stored files, which the
   sweep retries by re-running the deletions (`retryErasedUserStoredFiles`,
   safe to repeat). The `STORAGE` step settles only once a fresh listing of
   every owner folder, R2 recording prefix and Stream recording comes back
   without the user's files; a folder is emptied by listing it again from
   the start until nothing is left, never by paging through it while
   deleting, because offset pages shift as objects go. An empty listing only
   counts three hours after the scrub (`LATE_WRITE_WINDOW_MS` in
   `lib/compliance/erasure/storage-hold.ts`), because an upload URL or a
   recording copy that began before it could still write a file until then;
   see "How long an erasure takes" below. While a step is owed
   the request stays IN_PROGRESS, the route answers 202 with the owed steps
   (vendor steps and Stream revocations), and a repeat call is allowed. An
   attempt that fails after another attempt or the sweep settled the work
   changes nothing: a failure never moves a `SENT` step or Stream revocation
   back, a second scrub of the same request never resets a settled step, and
   the route writes the request's status only while it is still PENDING or
   IN_PROGRESS, answering 409 when it is already COMPLETED or REJECTED. A
   storage bucket is created on its first upload, so one that does not exist
   yet counts as empty; any other listing error keeps the step owed.
4. Alternatively the admin rejects the request via
   `POST /api/admin/erasure-requests/[id]/reject` with a required
   `reason` — for example, the user has an open financial dispute. Only a
   PENDING request can be rejected. Whoever starts the erasure, an admin or
   the account holder, first moves the request to IN_PROGRESS with a
   conditional write, so a rejection that arrives later matches nothing and
   answers 409. The reverse holds too: when the rejection lands first, an
   admin's run rolls back and scrubs nothing
   (`ErasureRequestClosedError`), and the person's own deletion opens a new
   request, because the choice to delete is theirs.

##### Deleting your own account

`DELETE /api/user/[id]` is the account holder's own button. It refuses first, with a 409, while money is in flight, while they are the only owner of an organisation, or while they hold or host a live booking. Then it runs the same `scrubUser`, which opens the erasure request itself, already `IN_PROGRESS` and in the same transaction, so every vendor step is a row the retry sweep finishes. If the person already had an open request, it is used instead.

Such a request carries one step more, `ACCOUNT`, which runs last. Once every other step is confirmed, the sweep removes the scrubbed account row, and the request stays as evidence with no user. The row stays, pseudonymous, when a record we must keep hangs off it (`hasRetainedHistory` in `lib/compliance/erasure/account-removal.ts`), a privacy complaint they made or a report against them that nobody has decided included, or a foreign key refuses the delete. It goes last because the rows under it are the only index to the person's files.

The route answers 202 with a plain list of what is still being removed, and 200 `COMPLETED` only when no request of theirs is open and no step is owed on any of them. In the compliance queue the request reads "Deleted by the account holder". The decision record is [2026-12-11-self-service-deletion-erasure-request.md](../../decisions/2026-12-11-self-service-deletion-erasure-request.md).

##### How long an erasure takes

The person's own rows are scrubbed at once. The request itself stays
`IN_PROGRESS` for about three hours, because a file can still arrive from
something that started before the scrub: a Supabase signed upload URL works
for two hours after it was issued, an R2 upload URL for one, and a running
recording copy for up to 12 minutes. When the three hours are over the retry
sweep deletes whatever landed, checks that nothing is left, and completes the
request. Waiting spends none of the step's six attempts, and the compliance
page says under the request's status what it is waiting for and until when.

| What happens                                           | When the request completes                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Nothing arrives late                                   | 3 h to 3 h 30 min after the scrub (the sweep runs every 30 minutes)                   |
| The closing check finds a recording that slipped in    | It is deleted and the wait runs once more: up to 7 h                                  |
| Storage, R2 or Stream is down during the closing check | The check is retried after 1 min, 5 min, 30 min, 2 h and 8 h                          |
| It is still down after six attempts                    | Never by itself: the step is dead-lettered until an admin processes the request again |

For example, an admin processes a request at 10:00. The learner had opened a
profile-photo upload at 09:59, and the browser sends the photo at 11:30. The
photo lands in the private staging bucket, where no page can show it. At 13:15
the sweep deletes it, finds every folder empty and marks the request
`COMPLETED`.

This wait is well inside our 30-day promise, and the DPDP Rules set no
deadline that it could miss.

Our **30-day erasure turnaround is an internal service standard, not a
statutory deadline.** The DPDP Rules 2025 fix no fixed response time for
access, correction, or erasure requests under Rule 14; they require the
Data Fiduciary to publish, and then meet, its own timeline. The only
hard clock the Rules impose is grievance redressal — a "reasonable
period not exceeding ninety days" under Rule 14(3). We therefore commit
to 30 days for erasure as a stricter-than-required promise (and 90 days
as the grievance ceiling), publish both, and monitor the 30-day target
externally from `requestedAt`, alerting ops when a request is within
seven days of expiry.

> **What does _not_ apply to us: the Third Schedule three-year
> auto-erase.** The DPDP Rules 2025 Third Schedule imposes a
> three-year erase-after-inactivity clock, but only on three enumerated
> large-scale classes — e-commerce and social-media intermediaries with
> at least two crore registered Indian users, and online-gaming
> intermediaries with at least fifty lakh registered users. Familiarise
> is a consulting platform in none of those classes and orders of
> magnitude below those thresholds, so our erasure duty is the general
> §8(7) "purpose-served / consent-withdrawn, subject to the
> legal-retention exception" duty, not a calendar-driven auto-purge. The
> `consent-retention-sweeper` that does run governs the distinct
> seven-year audit-retention window on consent artifacts, not an
> inactivity erase.

> **When this binds.** None of the DPDP operational duties — erasure
> included — are legally enforceable against an operator of our size
> before **13 May 2027**, when Rules 3, 7, 8, and 14 commence eighteen
> months after the 13 November 2025 notification. We implement the scrub
> ahead of that date by choice; the runway is the build window, not a
> reason to defer. (Source: DPDP Rules 2025 Rule 1(4),
> https://www.dpdpa.com/dpdparules/rule1.html.)
> Authoritative: [docs/compliance/02-dpdp-and-privacy.md](../../compliance/02-dpdp-and-privacy.md).

#### What gets scrubbed (canonical reference)

The single source of truth is `lib/compliance/erasure/scrub-user.ts`.
Summary table:

| Field / Table                                                                                               | Action                                                          |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `User.name`                                                                                                 | `"Erased User <8-char hash>"`                                   |
| `User.email`                                                                                                | `erased-<16-char hash>@erased.invalid`                          |
| `User.image, phone, address, bio, linkedinUrl, dateOfBirth`                                                 | NULL                                                            |
| `User.erasedAt`                                                                                             | `now()`                                                         |
| `User.pseudonymousId`                                                                                       | `sha256(userId + ERASURE_SALT)`                                 |
| `OrgMembership[].status`                                                                                    | `ERASED`                                                        |
| `ConsultantProfile.headline, videoIntroUrl`                                                                 | NULL, `deletedAt` stamped                                       |
| `LearnerProfile.goals`                                                                                      | NULL                                                            |
| `Trial.notes` (written by this user's consultee profile)                                                    | NULL                                                            |
| `Consultation.requestNotes` (requested by this user)                                                        | NULL                                                            |
| `Session` + `Account` rows                                                                                  | hard-deleted (forces sign-out)                                  |
| `Payment*`, `OrganizationInvoice`, `OrganizationPayout`, journal rows (`LedgerTransaction` / `LedgerEntry`) | **retained** (`LedgerEntry` is immutable, `onDelete: Restrict`) |

#### Money-in-flight refusal (#1598 P4-P0-05)

The process route refuses to scrub a user while their money cannot yet be settled. `moneyInFlightForUser` counts four things — `ConsultantPayout` rows in `PENDING`/`APPROVED`/`PROCESSING`, `ConsultantEarnings` in `READY`/`BATCHED`, `OrganizationInvoice` rows in `ISSUED`/`OVERDUE` on an organisation where the user is the sole active `OWNER`, and disputes on the user's payments that are still contested — and if any count is non-zero the route answers `ERASURE_BLOCKED_MONEY_IN_FLIGHT` rather than running the scrub. Pseudonymising the actor behind an unpaid payout or a live dispute would sever the identity the money is waiting on, so the admin has to let the payout land, the earnings settle, the invoice close, or the dispute resolve first, then re-run the request.

`derivePseudonym` also refuses outright in production when `ERASURE_SALT` is unset, rather than falling back to the public source-code default: a pseudonym keyed on a salt anyone can read in the repository is reversible by anyone with the source, which defeats the point of pseudonymising the actor in the first place. The public fallback still applies outside production, so local development and CI do not need the secret configured.

#### Cross-feature interactions

- **Outbound webhooks**: a `member.removed` event fires per affected
  organization with `source: "dpdp_erasure"` so integrators see the
  deprovisioning even when the user was IdP-managed.
- **Audit log**: every processed erasure writes a
  `USER_ERASURE_PROCESSED` row to each affected org under the SYSTEM
  category, with the membership as `targetOrgMembershipId` and the status
  the erasure replaced with `ERASED` as `details.previousStatus` (the chat
  reconciler reads it: a seat the organisation sponsored counts for the erased
  person's DM only when that status was `ACTIVE`). The row is `SYSTEM`, so
  `prune-audit-logs` deletes it after two years; the DM it serves is due for deletion
  within 180 days of the erasure, and a pruned row makes the seat stop
  counting (fails closed). The audit row stays past the user's own erasure as the
  regulatory evidence-of-erasure record for its two-year retention.

#### Recovery path

There isn't one. An erased user cannot be revived; if it turns out the
erasure was an admin error, the only path is to create a fresh
`User` (different email) and re-issue invitations. The pseudonymous id
on the original row is preserved for cross-reference investigations.

#### Audit pseudonymization vs. retention sweeps

Two distinct mechanisms keep the audit/consent surface honest, and they
are not the same thing:

- **Pseudonymization** is part of the erasure scrub above —
  `lib/compliance/erasure/scrub-user.ts` rewrites the actor's
  identifiers to the deterministic pseudonym, and
  `lib/enterprise/audit-sanitize.ts` is the read-side guard that keeps
  engineering noise (Prisma errors, stack frames) out of the
  org-visible projection. Neither deletes a row.
- **Retention sweeps** are time-based deletes of rows that have aged
  past their statutory window:
  - `prune-audit-logs` (`scripts/cleanup/prune-audit-logs.ts`) deletes
    `OrgAuditLog` rows older than 8y (INVOICE / PAYOUT / WALLET /
    CONTRACT / CONSENT) or 2y (everything else), plus the other audit
    tables in the [retention table](../../compliance/02-dpdp-and-privacy.md#retention-windows).
  - `consent-retention-sweeper` (`lib/compliance/consent-retention.ts`)
    only counts `ConsentArtifact` rows past `auditRetainedUntil`;
    deleting them needs its `?delete=1` gate, which stays off until the
    hash-only consent archive exists.

  Both are registered in `lib/cron/cleanup-registry.ts` and run on the
  Netlify ticker through `/api/cleanup/<job>` (`prune-audit-logs` daily,
  the consent sweeper weekly on Sunday); the same `CRON_SECRET`-gated
  route is the manual trigger.

  These are append-only-table hygiene, not erasure — the immutable
  money journal (`LedgerTransaction` / `LedgerEntry`) is never swept.

### Case 4 — Reversible config without audit value

Small configurational rows whose history lives in the audit log, not in the row itself:

- **`OrgDomainClaim`** — released via `DELETE /api/organizations/[orgId]/domain-claims/[domain]`. The release is captured as an `OrgAuditLog(SETTINGS / DOMAIN_RELEASED)` entry, so deleting the row loses no information. Releasing a claim resets `domainVerified=false` on that domain's providers in the same transaction, and the anti-lockout guard refuses it if that would revoke the org's last approved provider while `enforceSSO` is on.
- **`SsoProvider`** — deleted via `DELETE /api/organizations/[orgId]/sso/providers/[providerId]`. Same reasoning: deletion captured as `SSO_DISABLED` audit row; anti-lockout guard prevents deleting the last approved provider when enforceSSO is on.

Both are OWNER-gated and guarded, so accidental deletion is unlikely.

## Decision tree

When adding a new route that removes something, walk this tree top-down. Stop at the first match. New devs: start here before writing any `delete()` — the default answer is soft-delete, and hard-delete is the narrow exception.

```mermaid
flowchart TD
    START([New route removes a row]) --> Q1{Carries historical /<br/>audit / compliance value?}
    Q1 -->|yes| SOFT[/"SOFT-DELETE<br/>add terminal status enum value"/]:::soft
    Q1 -->|no| Q2{FK dependencies from<br/>other preserved rows?}
    Q2 -->|yes| SOFT
    Q2 -->|no| Q3{DPDP §12<br/>erasure scrub?}
    Q3 -->|yes| C3[/"TOMBSTONE — Case 3<br/>scrub PII in place,<br/>retain financials &amp; ledger"/]:::tomb
    Q3 -->|no| Q4{Purely ephemeral?<br/>session / tentative placeholder}
    Q4 -->|yes| C1[/"HARD-DELETE OK — Case 1"/]:::hard
    Q4 -->|no| Q5{DRAFT &amp; never entered<br/>commercial lifecycle?}
    Q5 -->|yes| C2[/"HARD-DELETE OK — Case 2<br/>+ precondition check"/]:::hard
    Q5 -->|no| Q6{Reversible config,<br/>history is audit-logged?}
    Q6 -->|yes| C4[/"HARD-DELETE OK — Case 4<br/>+ anti-lockout guards"/]:::hard
    Q6 -->|no| DEFAULT[/"SOFT-DELETE (default)<br/>document here first if you<br/>think it's a new hard case"/]:::soft

    classDef soft fill:#d6f5d6,stroke:#2e7d32,color:#11270f;
    classDef hard fill:#f8d7da,stroke:#c0392b,color:#3a0f12;
    classDef tomb fill:#fff3cd,stroke:#b7791f,color:#3a2f00;
```

Three exits, three colours: 🟢 soft-delete (the default and Q1/Q2/Q7),
🟡 the DPDP tombstone (Case 3 — neither a true delete nor a plain
soft-delete), 🔴 the three genuine hard-delete cases (1/2/4), each
gated by its own precondition or guard.

## Current codebase audit

Routes that hard-delete are listed below. The ones marked `OK` match the policy above; the ones marked `REVIEW` are flagged for follow-up.

### Enterprise surface (`app/api/organizations/**`)

Each org-namespaced delete route is audited against the four-case deletion policy above; the Verdict column records whether it matches (OK), requires follow-up (REVIEW), or follows the hybrid hard/soft logic the policy allows.

| Route                                                      | Entity           | Action                               | Verdict                     |
| ---------------------------------------------------------- | ---------------- | ------------------------------------ | --------------------------- |
| `DELETE /organizations/[orgId]/domain-claims/[domain]`     | `OrgDomainClaim` | hard-delete                          | OK — Case 4                 |
| `DELETE /organizations/[orgId]/sso/providers/[providerId]` | `SsoProvider`    | hard-delete                          | OK — Case 4                 |
| `DELETE /organizations/[orgId]/contracts/[contractId]`     | `Contract`       | hard-delete (DRAFT-only)             | OK — Case 2                 |
| `DELETE /organizations/[orgId]/programs/[programId]`       | `Program`        | soft / hard depending on assignments | OK — hybrid, correct policy |
| `DELETE /organizations/[orgId]/members/[memberId]`         | `OrgMembership`  | soft (status=REMOVED)                | OK — default soft-delete    |
| `DELETE /organizations/[orgId]/invitations/[invitationId]` | `Invitation`     | soft (status=revoked)                | OK — default soft-delete    |
| `DELETE /organizations/[orgId]`                            | `Organization`   | hard-delete with reference check     | REVIEW — see below          |

**`DELETE /organizations/[orgId]` review**: this route hard-deletes an Organization only when zero references exist (no memberships, no invoices, no contracts, no programs). In practice any org that was ever ACTIVE has references, so the delete almost always fails — correct behavior. The policy-compliant alternative is to flip `status = DEACTIVATED` (already possible via `POST /admin/organizations/[orgId]/verify`). Recommend documenting this in the route header + deprecating the hard-delete path; track as follow-up issue.

### Non-enterprise surface (platform routes)

Out of this epic's scope but observed during the grep:

| Route                                              | Entity              | Action                                            | Verdict                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | ------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DELETE /plans/webinars/[webinarPlanId]`           | `WebinarPlan`       | hard-delete                                       | REVIEW — plans carry booking history; should be soft-delete via `isActive` flag                                                                                                                                                                                                                                                                                                                                                              |
| `DELETE /plans/classes/[classPlanId]`              | `ClassPlan`         | hard-delete                                       | REVIEW — same                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DELETE /plans/consultations/[consultationPlanId]` | `ConsultationPlan`  | hard-delete                                       | REVIEW — same                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DELETE /plans/subscriptions/[subscriptionPlanId]` | `SubscriptionPlan`  | hard-delete                                       | REVIEW — same                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `DELETE /user/[id]`                                | `User`              | scrubbed in place; the sweep removes the row last | OK: the row goes only when nothing must be kept, see [Deleting your own account](#deleting-your-own-account)                                                                                                                                                                                                                                                                                                                                 |
| `DELETE /user/consultants/[id]`                    | `ConsultantProfile` | hard-delete                                       | REVIEW — profiles are long-lived; soft-delete via `isActive` recommended                                                                                                                                                                                                                                                                                                                                                                     |
| `DELETE /user/consultees/[id]`                     | `LearnerProfile`    | hard-delete                                       | OK for the guard — owner-only, refuses while the buyer has live bookings (400 `ACTIVE_APPOINTMENTS_BLOCK_DELETE`) or any payment (400 `MONEY_HISTORY_BLOCKS_DELETE`, which points to whole-account deletion), or any request it ever made (409 `BOOKING_HISTORY_BLOCKS_DELETE`, also when the `Restrict` key refuses a request committed after the count); REVIEW for the lack of a soft delete, because `LearnerProfile` has no `deletedAt` |
| `DELETE /events/webinars/[webinarId]`              | `Webinar`           | hard-delete                                       | REVIEW — events have booking history                                                                                                                                                                                                                                                                                                                                                                                                         |

**Follow-up work**: each REVIEW row above is a candidate for a small refactor PR. None are urgent for the enterprise launch — the routes work today, they just have a policy mismatch that will bite us later. Track under the `Enterprise` + `tech-debt` labels.

## Anti-lockout guards (v1)

Five vectors are guarded inside transactions; three more were closed in
the cleanup PR following the foundation work. The full list:

| #   | Vector                                                                                 | Guard                                                                                                                                                                                                                                           | Test                                               |
| --- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1   | Demote the only ACTIVE OWNER                                                           | PATCH `/members/[memberId]` runs `count(role=OWNER, status=ACTIVE)` inside a Serializable transaction; refuses if the demotion leaves zero.                                                                                                     | `__tests__/enterprise/member-anti-lockout.test.ts` |
| 2   | Remove the only ACTIVE OWNER                                                           | Same route, same guard — `status: REMOVED` is treated identically to a demote.                                                                                                                                                                  | Same                                               |
| 3   | Release the domain claim behind the last approved provider on an `enforceSSO=true` org | Domain-claim `DELETE` rejects when releasing would revoke every approved provider AND the org enforces SSO.                                                                                                                                     | Manual (no unit test today)                        |
| 4   | Hard-delete the last approved `SsoProvider` on an `enforceSSO=true` org                | SSO provider `DELETE` rejects when the result would leave zero approved (`domainVerified`) providers AND the org enforces SSO.                                                                                                                  | Manual                                             |
| 5   | Cascade-orphan an org via member soft-delete                                           | All member removal goes through `status=REMOVED`, never raw `DELETE`. The soft-delete keeps audit + payment FKs intact.                                                                                                                         | Same as #1                                         |
| 6   | **Bulk member operations**                                                             | `/api/organizations/[orgId]/members/bulk` returns a deterministic `405` with `BULK_REMOVAL_NOT_SUPPORTED`. Closes the door on a future loop-bypass that skips the per-member Serializable guard.                                                | `__tests__/enterprise/anti-lockout-gaps.test.ts`   |
| 7   | **Terminate ACTIVE contract with live assignments**                                    | Contract `PATCH status=TERMINATED` refuses when `programAssignment.count(periodEnd >= now)` > 0 on the contract's programs. Forces operator to cancel assignments (or wait for cycle roll) so checkout can't 500 on orphaned-assignment lookup. | Same                                               |
| 8   | **Hard-delete program with utilization history**                                       | Program `DELETE` runs at Serializable isolation, and refuses both when `_count.assignments > 0` _and_ when any `BookingUtilization` row still references the program. The audit trail and refund path both rely on the FK target staying alive. | Same                                               |

The two unguarded vectors (#9 contract concurrent termination, #10
batched program-config edits) are not user-exposed in the v1 UI and
are tracked under #703 §15 for v1.1.

## Glossary

- **Soft-delete** — row stays in the database; a status flag transitions to a terminal value that marks it as inactive. Queries filter on status.
- **Hard-delete** — `prisma.x.delete()` or `deleteMany()`; row is removed from the database.
- **Tombstone** — a soft-delete with PII fields overwritten by non-identifying placeholders. Used for DPDP §12 erasure to reconcile deletion-right with financial retention.
- **Cascade** — foreign-key `onDelete: Cascade` automatically deletes dependent rows when a parent row is deleted. Dangerous in production; prefer soft-delete at the parent level to preserve FK integrity without truncating children.

## Glossary — business terms

- **Design-partner customer set** (also informally "launch cohort") — the curated group of 2-3 enterprise customers onboarded during the first 3-6 months post-MVP to validate the enterprise tier. NOT related to the `Class` Prisma model (which is a B2C cohort-based course appointment type). The term appears in `design-partner-customer-set` where the selection criteria are spelled out.
