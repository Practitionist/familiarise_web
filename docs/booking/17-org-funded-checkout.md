# Org-Funded Checkout

## Overview

Every direct-checkout booking — self-funded or employer-sponsored — enters through the **same** checkout operation (`handleCheckout()` in `lib/payments/checkout/orchestrate.ts`); there is no separate B2B endpoint. (A request-mode booking is paid later through `createApprovalPaymentIntent()` and the approval pay-link, always by card.) What makes a booking org-funded is one optional input: when the client passes `organizationId`, checkout resolves the org's funding context up front and, for the sponsored funding sources, **skips the payment gateway entirely** — the appointment is confirmed in the same transaction with no webhook, no client payment step, and a synthetic payment-intent id.

This document walks that rail from resolution to settlement, from the booking system's point of view. The payments-side view of the same seam (payment legs, refund audit rows, wallet lifecycle) is [`docs/finance/50-b2b/01-funding-rails-and-permutations.md`](../finance/50-b2b/01-funding-rails-and-permutations.md); the enterprise money model behind it is [`docs/finance/`](../finance/README.md). For the ordinary gateway path this document builds on, read [10-checkout-payment-integration.md](./10-checkout-payment-integration.md) first.

The four funding sources behave as follows (`BillingAccount.fundingSource`, `prisma/schema.prisma`).

| fundingSource | Who pays, and when                                                  | Gateway?                      |
| ------------- | ------------------------------------------------------------------- | ----------------------------- |
| `PERSONAL`    | The learner's own card; the org is tagged for reporting only        | Yes — ordinary two-phase flow |
| `WALLET`      | The org's prepaid wallet, debited atomically at checkout            | No                            |
| `INVOICE`     | Nobody at checkout; the amount accrues to the org's monthly invoice | No                            |
| `LICENSE`     | Absorbed by a LICENSED_SEAT program; the amount billed is 0         | No                            |

---

## The resolution chain

When `validatedData.organizationId` is present, `handleCheckout()` resolves the org context before any pricing or locking (`resolveOrgFunding()` in `lib/payments/checkout/org-funding.ts`, called from `orchestrate.ts`). Each gate fails closed with a thrown error; the order below is the order in the code.

1. **Org exists and may transact.** The org must be `ACTIVE` — or `PENDING_VERIFICATION`, which is allowed to transact only under the INVOICE credit-limit gate below (#687).
2. **`canSponsor` gate.** An org not configured to sponsor bookings (`canSponsor: false`) is rejected outright.
3. **Overdue-invoice suspension** (config-gated by `ENABLE_DUNNING_SUSPEND`, default off — #812). If the dunning cron has stamped `dunningSuspendedAt` on any still-`OVERDUE` invoice, new sponsored bookings are blocked, citing the oldest overdue invoice; paying it lifts the gate naturally.
4. **ACTIVE membership.** The booking user must hold an `ACTIVE` `OrgMembership` at the org.
5. **DPDP consent** (#701). The member needs a live `SESSION_BOOKING` consent artifact (`checkConsent`) before the org can book and pay on their behalf; the check fails closed with a 403-shaped `CONSENT_REQUIRED` error.
6. **fundingSource from the org's BillingAccount**: `fundingSource = org.billingAccount?.fundingSource ?? "PERSONAL"`. Personal referral credits are stripped from the request on any non-PERSONAL source — org money and personal credits never stack.
7. **INVOICE-specific gates.** INVOICE funding requires a verified org domain (`assertVerifiedDomainOrThrow`, K-02/#687), and the org's exposure — unbilled succeeded accruals plus outstanding `ISSUED`/`OVERDUE` invoices — must with its own part of the booking stay within the effective credit limit (the explicit `creditLimitPaise`, floored by the governance default for unverified orgs). The effective limit is read (`readCreditLimitPaise`) and checked **inside the Serializable booking transaction**, so neither a concurrent booking nor a limit lowered meanwhile slips past it.
8. **ProgramAssignment resolution.** Every non-PERSONAL path requires a currently-active `ProgramAssignment` for the member whose ACTIVE Program covers this `appointmentType` (an empty `coveredPlanTypes` covers everything) under an ACTIVE contract within its effective window. **A missing assignment fails closed: checkout throws** ("No active program assignment covers this booking…") **rather than silently billing the learner's card**. The assignment is the source of truth for "is this booking sponsored?". A member whose place or whose contract starts later is refused as well, because a booking counts on the day it is made, and the payer picker and checkout both name the India day: "Your cover starts on 1 January. You can book then, or pay yourself now." (409 `PROGRAM_COVER_NOT_STARTED`, `coverStartsAt`).
9. **A mentorship must have room.** When the organisation pays for it and its programme blocks past the limit, at least one session must fit today's limit, whenever the mentorship starts, else 402 `PROGRAM_SESSION_CAP_REACHED`. Example: at ₹1,500 a session, a member with ₹1,000 left is refused, and one with ₹7,000 left buys all 8 sessions after the page warns that 4 fit. This is asked again inside the lock and reserves nothing ([the numbers](../finance/50-b2b/03-rate-cards-and-overage.md#mentorships)).
10. **Panel and exclusivity gates, inside the lock** (the `revalidateInsideLock` function). The resolved Program's id is carried into the locked revalidation, where two checks run race-safely: the **curated-panel allowlist** — rows on `ProgramExpertAllowlist` restrict org-sponsored bookings to listed experts, zero rows keep the sponsor network open — and **`isExclusive`**, which blocks booking an expert's independent (non-org-owned) plans while any ACTIVE membership declares exclusivity. Self-booking one's own plan is rejected on the same pass.

`handleCheckout()`'s doc comment states the doctrine in one line: a missing assignment on a WALLET/INVOICE/LICENSE org **refuses rather than silently bills the learner's card**.

---

## Skipping the gateway

After the distributed lock is held and revalidation passes, checkout derives the sponsorship booleans: each of `isOrgWalletPayment` / `isOrgInvoicedPayment` / `isOrgLicensedPayment` requires **both** the funding source and a resolved `programAssignmentId`, and their union is `isOrgSponsoredPayment`. For a sponsored payment no gateway order is created; a synthetic payment-intent id is minted locally with the rail encoded in its prefix:

```
org_wallet_<ts>_<rand>   |   org_invoice_<ts>_<rand>   |   org_license_<ts>_<rand>
```

(The sibling zero-amount path mints `free_…` ids the same way.) Inside the Serializable booking transaction, the `skipPayment` flag then changes three things at once: appointment slots are created **confirmed** rather than tentative, the `Payment` row is written with `paymentStatus: SUCCEEDED` and no `expiresAt` (with `paymentMethod` `NONE`, because no instrument paid, and a `WALLET`, `INVOICE_ACCRUAL` or `LICENSE` leg naming the rail), and no webhook is ever needed to complete the booking. The row carries `organizationId` and `billingAccountId` so the reporting tag and the settlement pointer both survive — see the funding-seam doc for why those are different questions.

### The WALLET debit

For wallet funding the same transaction debits the org's balance. Two guards apply. First, a wallet frozen by the ledger reconciler (cache drifted from the journal) refuses to spend (`isWalletFrozen`, #837). Second, the debit itself is `walletDebit()`'s **atomic conditional `updateMany`** in `lib/api/organizations/wallet.ts`: the UPDATE matches only a row whose `walletBalancePaise` is already `>= amount` and decrements it in the same statement, so two concurrent debits cannot overdraw — the loser matches zero rows and throws `WalletInsufficientFundsError`, rolling the booking back. No journal entry posts here; the accounting leg posts at settlement, where the full fee/payable split is known.

### Engagement debits: CLASS at checkout, MENTORSHIP lazily

Sponsored bookings consume **engagements** against the member's program cap (#710); one engagement is one `Appointment` row, one calendar occurrence. A booking counts only when a `WALLET`, `INVOICE_ACCRUAL` or `LICENSE` leg paid for it: a ₹3,000 consultation or a ₹12,000 mentorship on the member's own card uses none of the limit and is never refused by it. The per-type behavior differs deliberately:

- **CONSULTATION / WEBINAR** debit **1** engagement at checkout.
- **CLASS** debits **N** engagements at checkout — the count of class appointments the learner enrolled in, all known up front because the expert pre-allocated the sessions (`classResult.engagementsConsumed`).
- **MENTORSHIP** debits **nothing** at checkout (`engagementsForCap` stays `null`). The expert sets the times later, and a session counts on the day its time is set, so the debit lands in the allocator's `createAppointments` (`lib/booking/allocation/commit/create-appointments.ts`, through `mentorship-cap.ts`), one per session placed.

The debit is `recordBookingUtilization()`, which writes the `BookingUtilization` row and the `PaymentLeg` describing where the money or commitment actually came from. Breaching a `BLOCK`-behavior cap throws `ProgramAssignmentLimitError`, rolls the transaction back, and fires a bell notification to the assignee and org operators.

---

## Settlement, and what happens when it fails

Sponsored payments bypass webhooks, so the settlement that `handlePaymentSuccess()` performs for gateway payments runs **inline at checkout** for the mock/zero/sponsored family: referral qualifying action, then `createEarningsFromPayment()` (`lib/payments/payouts/earnings-service.ts`).

Settlement is where the money truth is written, atomically: the `ExpertEarnings` rows (parked `PENDING_TRUST` when the sponsor is an unverified INVOICE org, #687 E-02), any `OrganizationEarnings` rows, and the balanced double-entry **booking journal** posted with idempotency key `booking:<paymentId>`. A non-retryable posting failure records the drift as a `LEDGER` system error on its own connection and **re-throws so the whole earnings transaction rolls back** — earnings never commit without their journal (a `P2034` serialization conflict is instead retried by `withSerializableRetry`).

One nuance matters on this rail: at that point the **booking transaction has already committed** — the appointment is confirmed and, for WALLET, the org's money has moved. Checkout therefore does not pretend the booking failed; it pages (`recordSystemError`, C-01 #837) and relies on the `sync-payment-earnings` sweep, keyed on row state (SUCCEEDED payment with no earnings), to re-drive settlement idempotently. On the webhook path the same rollback protects the confirmation work batched with it; on this path the healer is the sweep.

---

## Refunds on this rail

An org-funded booking carries a synthetic `org_*` intent that no gateway can resolve, so its refund is **internal**: `refundBookingPayment()` (`lib/payments/operations/booking-refund.ts`) splits the rails on `isInternalFundedIntent()` — gateway/mock money goes through the two-phase gateway refund, org-funded money reverses purely in-ledger through the reversal engine (wallet credited back, invoice accrual netted by a `*_REVERSAL` leg, license engagements restored). Event-wide refunds use `refundWholeEventPayments()` (`lib/payments/operations/event-refunds.ts`), which made the same split first. The full cascade, including the org audit rows it writes, is in the funding-seam doc and [08-cancellation-flow.md](./08-cancellation-flow.md).

## Whose cancellation policy applies

An organisation may publish its own refund ladder, and that ladder governs the bookings the organisation **funds** — the WALLET, INVOICE and LICENSE rails described above, plus any other path where `isOrgSponsoredPayment` is true. The reasoning is the same one that decides every other question on this page: on a cancellation it is the organisation's money that comes back, so the organisation's terms are the ones that bind. A booking a member pays for personally keeps the platform ladder even when it is tagged to an organisation, because the refund settles to the member.

`handleCheckout()` resolves the governing version exactly once, inside the booking transaction, by calling `resolveCheckoutCancellationPolicyId()` with the organisation id on the sponsored path and null everywhere else. The resolver answers the organisation's newest `ACTIVE` version, and falls back to the platform row when the organisation has never published one. The resulting id is stamped on the appointment as `cancellationPolicyId`, so the terms a booking was sold under survive any later edit: publishing a new ladder archives the old version rather than rewriting it. Sessions allocated later against a mentorship inherit the id from the row checkout created rather than resolving again.

One case falls back to the platform ladder by construction. A webinar or class has a single shared `Appointment` row for the whole event, across every registrant and therefore across every funding organisation, so no one organisation's terms can be stamped on it. Its policy pointer stays null, the platform ladder applies, and organisation tiers do not reach event seats. Whole-event refunds already assumed the platform terms, so this is consistent rather than merely tolerated, but it is a real limitation: reaching event seats would require the participant row rather than the event row to carry the terms.

The editor is `PUT /api/organizations/{orgId}/cancellation-policy`, restricted to an OWNER because the free-text `defaultCancellationPolicy` on the organisation is already OWNER-only and `OrgRole` has no ADMIN tier to widen to. Reading the policy needs `settings.manage`, matching the rest of the organisation settings surface.

---

---

## Who allocates an org-funded booking

A funded booking that has no times yet (a paid mentorship, or a booking whose session was released) is scheduled in two steps, and the order is fixed by decision D12: the expert approves first, and only then may the sponsoring organisation place times.

- **Expert approval.** A `PENDING` request shows in the organisation's Unscheduled queue as "Awaiting expert approval" with no Allocate button. The sponsor route answers 409 `EXPERT_APPROVAL_REQUIRED` for any status other than `APPROVED`, and the approval compare-and-swap is narrowed to `APPROVED` through the allocator's `approvableFrom` option. A sponsor can never approve a pending request on the expert's behalf.
- **Sponsor allocation.** `POST /api/organizations/{orgId}/appointments/{appointmentId}/allocate` (`appointments.allocate`) places the times. It requires that the organisation's own money funded the booking (`NOT_ORG_FUNDED` otherwise), refuses once the expert has left the organisation (`EXPERT_LEFT_ORGANISATION`: only they set the times then, and the organisation can still cancel), passes `initialAllocation` so an already-scheduled booking is never re-planned (409 `ALREADY_ALLOCATED`), and fixes `override`, `allowPartial` and `topUp` to false. It writes an `APPOINTMENT_ALLOCATED_FOR_ORG` audit row through the allocator's `inTx` hook, on the allocation's own transaction, so the row commits or rolls back with the sessions: an insert that fails fails the allocation, and a replayed `Idempotency-Key`, which opens no transaction, writes no second row.
- **Host-organisation operators** (D16) may use the ordinary host allocate route for their own experts' bookings, but only inside the published availability: the `override`, `allowPartial` and `topUp` flags are honoured for the expert and staff alone. `override` waives the plan's own expert's published hours; an accepted co-host's published hours are checked for every caller.
- **A learner cannot allocate** their own booking at all; the host allocate route answers 403 `ALLOCATE_FORBIDDEN`.

A request-mode booking that carries an organisation tag is still paid by card today: the approval pay-link writes a card leg, and wallet-debit and skip-gateway parity for the approval flow is not built. Only direct checkout uses the wallet, invoice and licence rails.

## Where to look

The pointers below are the fastest paths into the code and the neighboring docs. They cite the file and the function or flag name, not a line number — the checkout code has moved files and grown since this document was first line-cited, and will keep drifting.

| Concern                                              | Location                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resolution chain + gates                             | `lib/payments/checkout/org-funding.ts` and `orchestrate.ts`, inside `handleCheckout()`                                                                                                                                                                                           |
| Panel and exclusivity gates (in-lock)                | `lib/payments/checkout/revalidate.ts`, the `revalidateInsideLock()` function; `docs/enterprise/00-foundations/01-overview.md`                                                                                                                                                    |
| Gateway skip + synthetic ids                         | `lib/payments/checkout/orchestrate.ts` and `commit/payment-row.ts`, the `isOrgWalletPayment` / `isOrgInvoicedPayment` / `isOrgLicensedPayment` / `isOrgSponsoredPayment` booleans and the `skipPayment` flag                                                                     |
| Wallet debit (atomic conditional updateMany)         | `lib/api/organizations/wallet.ts`, `walletDebit()`                                                                                                                                                                                                                               |
| Engagement debits + caps                             | `recordBookingUtilization()` in `lib/api/organizations/program-helpers.ts`, called from `handleCheckout()`; `recordCheckoutUtilization()` in `lib/payments/checkout/commit/org-utilization.ts`; lazy MENTORSHIP debit in `createAppointments` (`lib/booking/allocation/commit/`) |
| Inline settlement + ledger posting                   | `lib/payments/checkout/commit/ledger.ts`, `recordSynchronousEarnings()`; `lib/payments/payouts/earnings-service.ts`, `createEarningsFromPayment()`                                                                                                                               |
| Cancellation policy resolution + publishing          | `lib/payments/operations/cancellation-policy-store.ts`, `resolveCheckoutCancellationPolicyId()` and `publishOrgCancellationPolicy()`; the tier maths is `lib/payments/operations/cancellation-policy.ts`                                                                         |
| Payments-side seam (legs, refunds, wallet lifecycle) | `docs/finance/50-b2b/01-funding-rails-and-permutations.md`                                                                                                                                                                                                                       |
| Enterprise money model                               | `docs/finance/`                                                                                                                                                                                                                                                                  |

## Deprecated & Superseded Approaches

1. **A sponsor route that could approve a pending request.** It now allocates only `APPROVED` bookings.
2. **Silently billing the learner's card when no program assignment covers an org-sponsored booking.** Checkout refuses instead.
3. **An `override` that also waived co-hosts' published hours.** The flag skipped the co-hosts' published-hours check along with the host's own, so a host could place a webinar or class session at a time a co-host had not published. It now skips only the host's own check.
4. **A sponsor allocation audited after the commit.** The route wrote its audit row after `allocate` returned and fell back to Sentry when the insert failed, so sessions could sit on the expert's calendar with no organisation audit row. The row now rides the allocation's transaction.
