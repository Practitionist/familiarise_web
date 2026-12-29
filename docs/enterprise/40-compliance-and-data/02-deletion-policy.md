---
title: Deletion policy
type: reference
band: 40-compliance-and-data
audience: engineers adding a route that removes something, and operators handling erasure
status: live
last-reviewed: 2026-12-27
---

# Deletion policy

When is a row kept, marked or removed, and what refuses a removal? Read this before writing any `delete()`.

Three words are used below. **Soft delete** keeps the row and moves it to a final status. **Hard delete** removes the row. **Tombstone** keeps the row and overwrites the personal fields with placeholders.

## 1. The rule

**Mark, do not remove.** The reasons, in order:

1. An audit question such as "did Wipro have access to this programme in April?" needs the row.
2. A mistake is undone by changing a status, not by restoring a backup.
3. Money rows point at what they paid for, and the database refuses to orphan many of them (`onDelete: Restrict`).
4. Payments, invoices, ledger entries and tax records must be kept for years ([retention windows](../../compliance/02-dpdp-and-privacy.md#retention-windows)). The ledger is immutable, and a reversal is a new transaction.

A hard delete is allowed only for one of these.

| Case                                         | Examples                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Short-lived state with no audit value        | Sign-in sessions and account rows                                                                       |
| A record that never became a commitment      | A `DRAFT` contract with no programme, a programme with no assignment and no usage, a plan nobody booked |
| Reversible settings whose history is audited | A released domain claim, a deleted identity provider                                                    |
| Erasure, for data we have no duty to keep    | Work history, certificates, uploaded files (section 4)                                                  |

A wallet top-up that was never paid is not one: `cleanup-abandoned-org-top-ups` marks it `FAILED` and keeps it, because a late payment on its order must still find the row.

## 2. Organisation routes

| `DELETE` under `/api/organizations/[orgId]` | What happens                                                                | Refused when                                                                     |
| ------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| the organisation itself                     | See the diagram below                                                       | Money or a commitment is still open (409)                                        |
| `members/[memberId]`                        | `REMOVED`, seats released, the member's offerings here come off sale        | The last active owner, open obligations, or sessions the member still hosts here |
| `members/bulk`                              | Nothing: every verb answers 405 `BULK_REMOVAL_NOT_SUPPORTED`                | Always, so no loop skips the per-member guard                                    |
| `invitations/[invitationId]`                | `CANCELED`                                                                  | The invitation is no longer pending                                              |
| `contracts/[contractId]`                    | Removed                                                                     | It is not `DRAFT`, or a programme hangs from it                                  |
| `programs/[programId]`                      | Removed                                                                     | Any assignment or any usage row exists (409). Pause or cancel it instead         |
| `programs/[programId]/assignments/[id]`     | Removed, and a billed seat is freed                                         | Usage is recorded against it, or it has started on a per-person licence (409)    |
| `billing-account/purchase-orders/[poId]`    | Removed                                                                     | A contract or invoice references it (409). Cancel it instead                     |
| `catalog`                                   | The offering is archived, never removed, and `?restore=true` brings it back | Restoring an offering whose expert is no longer active here                      |
| `webhooks/[endpointId]`                     | Removed (`webhooks.delete`, `OWNER`)                                        |                                                                                  |
| `domain-claims/[domain]`                    | Removed, and that domain's providers lose approval and proof                | SSO is enforced and no approved, proven provider would remain                    |
| `sso/providers/[providerId]`                | Removed                                                                     | SSO is enforced and this is the last approved, proven provider                   |

The organisation delete needs `org.delete` (`OWNER` only) and runs Serializable, so an invoice or a purchase order arriving mid-way aborts one side.

```mermaid
flowchart TD
  accTitle: Deleting an organisation
  accDescr: An organisation with open money or commitments is refused. One with financial history or a digital product is deactivated and keeps its row. Only an untouched shell is removed.
  A["DELETE the organisation"] --> B{"Open contract, invoice,<br/>purchase order, earning, payout,<br/>wallet balance, accrual, overage<br/>or unbilled licence day?"}
  B -->|yes| R["409: wind down first"]
  B -->|no| C{"Any financial history,<br/>billing account or<br/>digital product?"}
  C -->|yes| S["200: DEACTIVATED,<br/>contact emails cleared"]
  C -->|no| H["204: row removed with its<br/>setup rows"]
```

"Open" means a `DRAFT` or `ACTIVE` contract, an `ISSUED` or `OVERDUE` invoice, a purchase order with money left, an unsettled earning, a payout not yet finished, a non-zero wallet, an unbilled invoice accrual, a `PENDING` or `ACCRUED` overage, or [licence days not billed](../30-programs-and-lifecycle/09-ended-places-and-closing.md#before-the-organisation-closes). "History" includes any payment tagged to the organisation.

The soft delete writes `ORG_SOFT_DELETED`, keeps name, slug, GSTIN and PAN because issued invoices name them, and tells the members who manage the catalogue. A sponsor gets a billing account when it is created, so a sponsoring organisation is never removed. Staff can also deactivate from `POST /api/admin/organizations/[orgId]/verify` with `DEACTIVATE`, which is final and refuses only while a licence is unbilled.

**Removing a member.** Open obligations refuse the removal unless an `OWNER` forces it, and nobody can force past sessions the member still hosts here, or remove the last active owner.

**Contracts in force are ended, not deleted.** Terminating an `ACTIVE` contract is refused while any assignment under it is current, or while an invoice billed under it is `ISSUED` or `OVERDUE`.

## 3. Offerings and profiles

| Route                                               | What happens                                                                                                                                                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DELETE` a consultation or mentorship plan          | Removed only if nothing was ever booked on it, checked inside the delete's own `WHERE`                                                                                                           |
| `DELETE` a webinar or class plan                    | 405                                                                                                                                                                                              |
| `DELETE /api/user/experts/[id]` (the expert only)   | Refused with live appointments. With bookings or money on record, `deletedAt` is set and availability removed, organisation member or not. Otherwise removed, unless they are in an organisation |
| `DELETE /api/user/learners/[id]` (the learner only) | Removed. Refused with live bookings, any payment (delete the account instead) or any past request                                                                                                |

## 4. Erasing a person

A person's right to erasure (DPDP Act section 12) is met by a tombstone scrub, not by removing the money. The Act keeps the duty to retain what another law requires, so payments, invoices, payouts and ledger entries stay, and `scrubUser()` (`lib/compliance/erasure/scrub-user.ts`) removes who the person was.

| Data                                                                 | Action                                                                                                                            |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `User.name`                                                          | `Erased User <8 characters of the pseudonym>`                                                                                     |
| `User.email`                                                         | `erased-<16 characters>@erased.invalid`                                                                                           |
| `User` image, phone, address, bio, LinkedIn link, birth date, gender | Nulled. City and country stay for compliance counts                                                                               |
| `User.erasedAt`, `User.pseudonymousId`                               | Set. The pseudonym is a SHA-256 of the user id and `ERASURE_SALT`                                                                 |
| Sessions, accounts, passkeys, two-factor secrets                     | Removed, so every sign-in stops                                                                                                   |
| Pending, active and suspended memberships                            | `ERASED`, programme assignments cancelled and seats released                                                                      |
| Expert and learner profile text, links and preferences               | Nulled. The expert profile also gets `deletedAt`                                                                                  |
| Bank details on payout accounts                                      | Nulled. A reviewer's free-text reason becomes `Erased`                                                                            |
| Consent records                                                      | Withdrawn and kept seven years                                                                                                    |
| Everything else                                                      | [What an erasure does to each table](../../compliance/02-dpdp-and-privacy.md#what-an-erasure-does-to-each-table-under-an-account) |

For each organisation the person belonged to, the scrub writes `USER_ERASURE_PROCESSED` (category `SYSTEM`, with the pseudonym and the membership's previous status) and sends a `member.removed` [webhook](04-outbound-webhooks.md) with `source: "dpdp_erasure"`, so a customer's directory removes them too. That audit row is kept two years. There is no way back: a mistaken erasure means a new account and a new invitation.

In production the scrub refuses to run without `ERASURE_SALT`, because a pseudonym made with the public fallback in the source could be reversed.

### What refuses an erasure

Each refusal is a 409 with a code, and erasure never cancels a booking for anyone.

| Code                                                                     | Cause                                                                                                                                                                                                    |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ERASURE_BLOCKED_MONEY_IN_FLIGHT`                                        | An expert payout not finished, an earning not yet paid (`PENDING`, `PENDING_TRUST`, `HELD`, `READY`, `BATCHED`), a contested dispute, or an unpaid invoice of an organisation they are the only owner of |
| `ERASURE_BLOCKED_SOLE_ORG_OWNER`                                         | They are the only active owner of an organisation                                                                                                                                                        |
| `ERASURE_BLOCKED_ACTIVE_APPOINTMENTS`, `ERASURE_BLOCKED_ACTIVE_BOOKINGS` | Live bookings they host or hold, an unpaid seat still in its window included                                                                                                                             |

### The request

Every erasure is one `ErasureRequest` row. A person files one (`POST /api/users/me/erasure-requests`, which returns the open one instead of adding a second), and an operator with `compliance.manage` processes or rejects it. While it is `PENDING` the person can take it back.

| Decision | What the operator gives                                                 | Audit row (`OpsActionLog`)                                                  |
| -------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Process  | A reason, the typed word `ERASE` and a sign-in from the last 15 minutes | `erasure.process`, written before the first step and settled after the last |
| Reject   | A reason                                                                | `erasure.reject`, in the same transaction                                   |

Each row names the operator, the reason, the request id and the account id. The operator types the reason, and both dialogs ask for no personal details in it. Processing that is refused, by a gate above or a closed request, leaves one row marked `FAILED` with its code; a refused rejection leaves none. A row still marked `REQUESTED` means the run ended before it could say how it went, and the request itself shows whether the erasure finished. Processing without a reason, the word or a fresh sign-in, or rejecting without a reason, runs nothing and writes no row. The retry sweep has no operator behind it and writes none.

```mermaid
stateDiagram-v2
  accTitle: ErasureRequest states
  accDescr: A request is filed pending, is claimed in progress and completed when nothing is owed, or is rejected or taken back while pending. A failed scrub that changed nothing returns it to pending. Self-service deletion opens it already in progress.
  [*] --> PENDING: filed by the person
  [*] --> IN_PROGRESS: self-service deletion
  PENDING --> IN_PROGRESS: process (conditional write)
  PENDING --> REJECTED: reject, with a reason
  PENDING --> WITHDRAWN: the person keeps the account
  IN_PROGRESS --> PENDING: failed with nothing scrubbed
  IN_PROGRESS --> COMPLETED: every step confirmed
```

A rejection and a withdrawal each match only a `PENDING` request (a rejection only of a person not yet erased), and a process or a self-service deletion claims an open one, so whichever write lands first wins and the others leave that request alone (`__tests__/db/keep-my-account.db.test.ts` runs each pair in both orders). One case still goes on: a person who presses **Delete account** itself while another tab takes the request back is erased, on a new request. `COMPLETED` means every outside step is confirmed (`completeErasureRequestIfSettled()`, `lib/compliance/erasure/request-completion.ts`), and it emails the person. While a step is owed, processing answers 202 with the list and may be repeated.

**Keeping the account.** Settings › Account shows a person their open request. While nobody has started, **Keep my account** posts to `POST /api/users/me/erasure-requests/withdraw`: the request becomes `WITHDRAWN`, with `completedAt` as the time, a short email confirms it, and they can book again. The row stays as evidence, the Compliance page lists it under Withdrawn, and asking again opens a new request. Once it is `IN_PROGRESS` the answer is 409 `ERASURE_IN_PROGRESS` and points to support. Example: Priya asks at 10:00 and a checkout at 11:00 is refused; she presses Keep my account at 11:05 and the same checkout goes through. If staff had pressed Process at 11:04, the page would tell her to contact support.

Each outside effect is its own outbox row: Novu, Stream, Razorpay, the stored files (`STORAGE`), and each Stream access removal. `drain-vendor-revocations` retries them every 30 minutes with waits of 1 minute, 5 minutes, 30 minutes, 2 hours and 8 hours. After six attempts a step is dead-lettered until an operator processes the request again. A failed attempt never moves a confirmed step back.

**At the payment vendors.** Bank account numbers are held only by RazorpayX. After the scrub commits, the saved cards on the person's Razorpay customer are deleted and the customer id cleared, and each RazorpayX fund account and contact is deactivated, not deleted. The vendor ids, the name-check decision with who made it, and the payout and tax rows stay as the money record. A vendor failure never aborts the scrub: it is recorded as a `COMPLIANCE` system event and retried.

### Deleting your own account

`DELETE /api/user/[id]` is the account holder's own button. It needs a fresh sign-in and refuses with the codes above. Then it runs the same scrub, which opens the request already `IN_PROGRESS` in the same transaction, or reuses the open one.

Such a request has one more step, `ACCOUNT`, which runs last: when every other step is confirmed, the sweep removes the scrubbed account row and the request stays as evidence with no user. The row is kept, pseudonymous, when a record we must keep hangs from it (`hasRetainedHistory()`), such as money, tax, support or booking history, or an undecided report. It goes last because the rows under it are the only index to the person's files. The route answers 200 `COMPLETED` when nothing is owed and 202 with what is still being removed otherwise ([decision](../../decisions/2026-12-11-self-service-deletion-erasure-request.md)).

### How long an erasure takes

The person's own rows are scrubbed at once. The request stays `IN_PROGRESS` for about three hours, because a file can still arrive from something that began before the scrub: a signed upload URL works for two hours (R2 for one), and a recording copy runs up to 12 minutes. The `STORAGE` step settles only when a fresh listing of every place the person's files can be finds nothing, at least three hours after the scrub (`LATE_WRITE_WINDOW_MS`). Waiting uses none of the six attempts.

| What happens                                           | When the request completes                           |
| ------------------------------------------------------ | ---------------------------------------------------- |
| Nothing arrives late                                   | 3 h to 3 h 30 min after the scrub                    |
| The closing check finds a recording that slipped in    | It is deleted and the wait runs once more: up to 7 h |
| Storage, R2 or Stream is down during the closing check | Retried after 1 min, 5 min, 30 min, 2 h and 8 h      |
| Still down after six attempts                          | Only when an operator processes the request again    |

**Example.** An operator processes a request at 10:00 IST on 5 January 2027. The learner began a profile photo upload at 09:59 and the browser sends it at 11:30. It lands in the private staging bucket, which no page reads. At 13:15 the sweep deletes it, finds every folder empty and marks the request `COMPLETED`.

Our aim is to finish an erasure within **30 days**. It is our own standard: the DPDP Rules set no fixed time for erasure, only a ceiling of 90 days for grievances, and these duties bind from 13 May 2027 ([DPDP and privacy](../../compliance/02-dpdp-and-privacy.md)). Nothing alerts on the 30 days: an operator watches the age of each open request in the compliance queue.

## Where in code

- `lib/compliance/erasure/scrub-user.ts`, `request-completion.ts`, `storage-hold.ts`, `account-removal.ts`, `vendor-step.ts`, `scripts/cleanup/retry-moderation-enforcement.ts`.
- `app/api/users/me/erasure-requests/route.ts`, `app/api/users/me/erasure-requests/withdraw/route.ts`, `app/api/admin/erasure-requests/[id]/process/route.ts`, `app/api/admin/erasure-requests/[id]/reject/route.ts`, `app/api/user/[id]/route.ts`.
- `app/api/organizations/[orgId]/route.ts`, `lib/enterprise/member-removal.ts`, `lib/enterprise/membership-guards.ts`.
- Tests: `__tests__/enterprise/member-anti-lockout.test.ts`, `__tests__/enterprise/anti-lockout-gaps.test.ts`.

## Deprecated & Superseded Approaches

- A manual erasure log preceded the request flow. Requests go through the API.
- Programmes with assignments were once soft-cancelled by `DELETE`. It now refuses them.
- Organisations were once removed only when unreferenced, and webinar and class plans could be deleted. Both are replaced by the rules above.
