---
title: RazorpayX payouts and account validation
type: reference
audience: engineers integrating or debugging the bank rail
status: live
last-reviewed: 2026-12-12
---

# RazorpayX payouts and account validation

The platform disburses expert and organisation earnings through RazorpayX, Razorpay's payouts product. The client lives in `lib/payments/payouts/razorpay-payouts.ts` and calls four RazorpayX resources. Onboarding a payout account creates a contact and a fund account and validates it (by bank or by UPI); paying then submits only the payout, against the fund account already on file. RazorpayX is the only payout rail in the code. Card collection is a separate Razorpay product with separate credentials (see [Razorpay gateway and currency](../10-money-in/04-razorpay-gateway-and-currency.md)).

```mermaid
flowchart TD
  subgraph Onboarding
    A["Payee adds a bank account or a UPI id"] --> B{"Verification"}
    B -->|"Bank account: penny drop"| C["Contact and fund account created"]
    C --> E["Fund account validation: Rs 1 sent, holder name returned"]
    B -->|"UPI: reverse penny drop"| F["Validation with validation_type upi_intent"]
    F --> H["Payee pays Rs 1 in their UPI app, refunded at once"]
    E --> N{"Bank's holder name against the confirmed PAN name"}
    H --> N
    N -->|"85 or above, Rs 1 sent from the account"| I["MATCHED: PayoutAccount.isVerified = true"]
    N -->|"85 or above typed, 60 to 84, or no name"| R["NEEDS_REVIEW: an administrator decides"]
    N -->|"below 60"| X["REFUSED: a document and an administrator"]
    N -->|"PAN not confirmed"| W["AWAITING_PAN_NAME: scored when it is"]
  end
  subgraph Payout
    J["Payout claimed PROCESSING"] --> K["POST /v1/payouts with X-Payout-Idempotency"]
    K --> L["payout.processed or payout.failed or payout.reversed"]
    L --> M["handlePayoutWebhook or applyOrgGatewayStatus"]
  end
```

## Source files

| File                                                | Responsibility                                                                                                                                               |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lib/payments/payouts/razorpay-payouts.ts`          | The REST client, `determinePayoutMode`, `boundPayoutIdempotencyKey`, `isDefinitiveGatewayRejection`, the live-key guards                                     |
| `lib/payments/payouts/reverse-penny-drop.ts`        | UPI intent verification: `startReversePennyDrop`, `settleReversePennyDrop`, `handleFundAccountValidationWebhook`                                             |
| `lib/payments/payouts/holder-name-match.ts`         | `holderNameScore` and `decideHolderNameCheck`: the bank's holder name scored 0 to 100 against the PAN name, and the two band lines                           |
| `lib/payments/payouts/payout-account-name-check.ts` | `confirmedPanName`, `validationFields`, `scoreAccountsAwaitingPan`, `returnAccountsToAwaitingPan`: where a name check is written                             |
| `lib/payments/payouts/payout-gateway-lookup.ts`     | Polling reads: `getRazorpayPayoutStatus`, `findRazorpayPayoutByReference`; `classifyPayoutStatusRead` in `shared-lifecycle.ts` decides what an answer proves |
| `lib/payments/payouts/balance-preflight.ts`         | `assertPayoutBalance`, the check before a run                                                                                                                |
| `app/api/webhooks/utils.ts`                         | `handleRazorpayPayoutWebhook`, which routes `payout.*` events to the consultant or organisation handler                                                      |

## Contacts and fund accounts

A contact (`POST /v1/contacts`) carries the payee's name, email and phone with the type `vendor`. A fund account (`POST /v1/fund_accounts`) attaches a bank account (name, IFSC, account number) or a UPI address to a contact. RazorpayX deduplicates identical contacts and identical fund accounts and returns the existing ids, and fund account details cannot be edited, so a payee who changes bank details gets a new fund account. The platform stores only a reference to the account (`PayoutAccount`, `OrganizationPayoutAccount`): the last four digits, the IFSC, the bank name, the holder name and the RazorpayX ids, never a full account number.

## Verifying an account

**Penny drop** (`POST /v1/fund_accounts/validations`) is for a bank account. It is a live-banking operation and does not run in RazorpayX test mode. RazorpayX sends Rs 1 by IMPS so the bank returns the registered holder name, and the Rs 1 stays with the beneficiary. A validation that has `status: "completed"` has only finished; the account is valid only if `results.account_status` is `active`. `summariseFundAccountValidation` reads `validation_results` first and `results` second, because the two response shapes differ, and returns `valid`, `invalid` or `unknown`.

**Reverse penny drop** is for a UPI payee. `startReversePennyDrop` creates a validation with `validation_type: "upi_intent"` and the payee's profile id as the reference, and returns deep links and a QR code. The payee pays Rs 1 in their UPI app, RazorpayX refunds it at once and resolves the underlying bank account. Two paths can finish the flow: the client polling `settleReversePennyDrop`, and the `fund_account.validation.completed` webhook (`handleFundAccountValidationWebhook`). Both take the Redis lock `rpd:settle:<validationId>` so only one creates the contact and fund account. `saveExpertPayoutAccount` then saves the result under the expert's row lock. It finds a saved account by its RazorpayX fund account id and never by its last four digits and IFSC, which two accounts at one branch can share, so the payee is always told about the account that paid the rupee.

Every submission of payout details starts a 48-hour cooling-off, except a payee's first account added before any money is owed (see [how payouts work](01-how-payouts-work.md)).

## The holder name must match the PAN

A valid account is not yet a payable one. `isVerified` is the one gate every payout path reads (mint, the disbursement's destination check, eligibility, the requirements list, collaborators' readiness and referral vesting), and it is true only when the bank validated the account and its name check (`PayoutAccount.nameCheck`) is `MATCHED` or `APPROVED`. The `payout_account_verified_name_passed` CHECK refuses a verified row in any other state, a missing name check included; its migration changes no row, so its validate step passes only on a database with no verified row left (production had none, and the dev rows are marked unverified before it runs). Decision record: `docs/decisions/2026-12-12-payout-account-name-matches-pan.md`.

The reference name is the one the expert states beside their PAN (`ExpertTaxInfo.panHolderName`, required by `PUT /api/consultant/tax-info` with a PAN, which needs a sign-in within the last 15 minutes). It counts only once an administrator verifies the PAN through `POST /api/admin/users/[userId]/tax-info/verify-pan`, which attests the PAN and that name together by compare-and-set and answers with the name. The request names the PAN ending, the stated name and the stamp of the PAN record the administrator reviewed (`reviewedPanLast4`, `reviewedPanHolderName`, shown on the User 360 PAN panel as "Name stated on PAN", and `reviewedPanVersion`, the panel's `reviewVersion`: a SHA-256 over the encrypted PAN and the stated name from `panReviewVersion`, which reveals neither). A record that differs from them is refused as `PAN_CHANGED`, so a different PAN with the same last four and name is never attested either, so a name the expert changed after the page loaded is never attested, and a PAN with no stated name cannot be verified (`PAN_NAME_MISSING`). A rejection names the same two values. The route stores the name trimmed with single spaces (`normalisePanHolderName`) and reads a stored name the same way, so a name that differs only in spacing is the same name. A new PAN or a different name resets the verification, and every name-checked account goes back to `AWAITING_PAN_NAME`; so does rejecting the PAN. An administrator's earlier approval goes with it.

Every way an account is validated applies the same rule: the manual add's synchronous answer, the `fund_account.validation.completed` webhook (only for an account waiting on that very validation), the UPI id check, the reverse penny drop and the reverify action (which validates a UPI account as a VPA). Every one writes through two functions that take the expert's payout lock and then refuse an erased expert: `recordAccountValidation` writes nothing for one, and `saveExpertPayoutAccount` refuses with 410 `EXPERT_ERASED`. An erasure's write to the expert row waits on that lock, and its scrub then clears every account of that expert, so a bank answer, early or late, never writes bank details back after an erasure. The ₹1 reverse penny drop also checks that the expert is live before it creates any RazorpayX contact or fund account. If the erasure wins while those objects are being made, the save is refused and the objects are deactivated at once. The step is queued first as a `RAZORPAY` step of the expert's erasure request (`VendorErasureOutbox`, keyed by the fund account), so the erasure retry sweep finishes it if RazorpayX does not answer; with no request, a failure is recorded as a compliance system event. An account whose answer is still to come waits on one validation, stamped as `PayoutAccount.pendingValidationId` by the write that starts the wait (the manual add's create, or the reverify), and only that validation's answer is written, synchronous or by webhook; every answer clears the stamp. A reverify never clears a wait before its replacement exists: it swaps the stamp it read for a reservation (`rsv_`, the time it was taken and a random part; `lib/payments/payouts/validation-reservation.ts`) by compare-and-set on that value (and on the automatic check it read), so a reverify that changed the stamp meanwhile wins and the other answers 409 `PAYOUT_ACCOUNT_CHANGED`. A reverify that finds another's reservation still live (under two minutes old; one RazorpayX call times out at 30 seconds) is refused with the same 409 before it asks the bank, so the first one's answer stands. An older reservation belongs to a request that died, and is taken over. It then asks the bank and, on the reservation, writes the definite answer or starts the wait on its own validation; a late answer to an older validation writes nothing, and the newer one stands. If the bank call fails, the earlier stamp is put back and that validation is read once, so an answer it missed while reserved is still written; a stamp is only ever put back when it is a validation the bank issued, never a reservation, so a taken-over reservation leaves the account with no wait and "Check again" asks afresh. Just after a wait begins, the add and the reverify read that validation once (`fetchFundAccountValidation`, through `applyAwaitedAnswerIfReady`): an answer whose webhook landed before the wait was recorded is written then, as the webhook would have written it. If that read fails too, the account keeps waiting on the validation, and the page offers "Check again" for a waiting account: the reverify that button sends asks the bank afresh and writes its answer. An account whose name an administrator decided is refused with `NAME_CHECK_DECIDED` and keeps the decision. After a valid answer, `validationFields` stores the bank's `registered_name` as `bankRegisteredName` and:

| Name check          | When                                                                                                       | Paid |
| ------------------- | ---------------------------------------------------------------------------------------------------------- | ---- |
| `AWAITING_PAN_NAME` | The PAN is not confirmed, or has no stated name                                                            | No   |
| `MATCHED`           | Score 85 or above (`NAME_MATCH_AUTO_VERIFY_MIN`), and the account proven by the ₹1 the expert sent from it | Yes  |
| `NEEDS_REVIEW`      | Score 85 or above on a typed account, score 60 to 84 (`NAME_MATCH_REVIEW_MIN`), or the bank gave no name   | No   |
| `REFUSED`           | Score below 60                                                                                             | No   |
| `APPROVED`          | An administrator approved it, with a document unless the ₹1 proved the account and the score is 60 or more | Yes  |

A matching name says whose account it is, not that the expert controls it, so `validationFields`, the one place that writes a name check, verifies only an account proven by the ₹1 the expert sent from it: the reverse penny drop, recorded durably as `PayoutAccount.fundAccountValidationId`. An account added by typing its number and IFSC (the forward penny drop) or a UPI id, and a reverify of one, never carries that proof, so at 85 or above it is `NEEDS_REVIEW` with its score, and an administrator decides.

The bank's registered name and the score stay on the administrator's review path. No response, page read or toast the expert gets carries them, whatever the account's state: the expert's reads go through `expertAccountView` (`lib/data/consultant-payout-setup.ts`), which drops them, shows the holder name only when the expert typed it, and adds `nameReview` (`NO_BANK_NAME` or `PROOF_OF_CONTROL`) so the page can word the state. The reverify response does not carry the bank's name either.

The Get-paid page words a held account with `nameCheckLine`: an account held in `NEEDS_REVIEW` because the bank's answer carried no holder name reads "Your bank didn't share the name on this account, so our team will check it before payouts start." rather than the line for a close name. A typed account whose name matches reads "The name on this account matches your PAN. Send ₹1 from this account with your UPI app to start payouts now, or our team will check it." and offers the ₹1 request beside it; the ₹1 adds the account behind the expert's UPI app as a proven one.

The score is ours, never RazorpayX's `name_match_score`, which compares against whatever name we sent and is not stored. `holderNameScore` normalises both names to Unicode NFKC first, so a full-width or other compatibility form of a letter, a space, "&" or "/" reads as its ASCII form (bank "RAJESH KUMAR ＆" is a joint name), then upper-cases them, drops punctuation and honorifics wherever they stand (MR, MRS, MS, MISS, DR, SHRI, SRI, SMT; KUMARI is also a surname, so it counts as a word), scores 100 when the two names spell the same letters with their words in some order (a bank that split "RAJESH" into "RA JESH" or ran "RAJESHKUMAR" together, in any word order), and otherwise pairs each word with at most one word of the other name (an exact word 1, one extra vowel or doubled letter 0.9, an initial, an abbreviation or one other changed letter 0.5), choosing the pairing with the highest total so that neither name's word order changes the score, and scores twice that total over both word counts. Bank "R RAMESH KUMAR" scores 67 against "RAM RAJ KUMAR" and against "RAJ RAM KUMAR" alike: KUMAR with KUMAR, RAM with RAMESH and RAJ with R give 200 × 2 / 6. Every pairing is searched up to 12 words on the shorter side; two names that both run longer score 100 when they hold the same words in any order and otherwise as unpaired, so they are refused until an administrator approves them with a document. Any joint sign in the bank's name ("&", "/", AND, OR, JOINT, JT, and so S/O, D/O, W/O and C/O) holds the score at 59 whatever the PAN name says, so a joint or someone else's account always needs a document. A bank word the best pairing leaves unpaired holds the score at 84, so an added name or a business word always goes to an administrator: PAN "RAJESH DEV KUMAR SHARMA" against bank "RAJESH DEV KUMAR SHARMA TEXTILES" would score 89 and is held at 84. An initial or a spelling variant that pairs with a PAN word is a match, not an added word, and a bank name shorter than the PAN name is decided by its score alone ("RAJESH SHARMA" against that PAN scores 67). A business word on a personal PAN is still held at 84. A word that differs from its counterpart only by a final vowel added or dropped also holds the score at 84, since such a word is often another person's name: bank "AMITA SHARMA" against PAN "Amit Sharma" would score 95 and is held at 84, in either direction, so an administrator decides even after the ₹1. A vowel added inside a word ("RAAJESH", "KUMAAR") still scores 0.9 and passes. For example, against "Rajesh Kumar": "KUMAR RAJESH" scores 100, "RAJESH KUMAAR" 95, "R KUMAR" 75, "RAJESH KUMAR AND SUNITA DEVI" 59 and "SUNITA DEVI" 0.

An administrator decides an account under review or refused through `GET` and `POST /api/admin/payout-accounts/name-checks` (`payouts.manage`, step-up, a reason, an ops log row). Each listed account carries `evidenceVersion`, a stamp of the bank's registered name, the score and the PAN name (`accountNameEvidenceVersion`); a decision sends it back as `reviewedEvidenceVersion` and is refused with `NAME_CHECK_CHANGED` when the evidence changed since, even within the same band. Approving and refusing are compare-and-set on the name check, the bank's name, the score and the ₹1 proof, and record who, when and why (`nameDecidedById`, `nameDecidedAt`, `nameDecisionReason`). Erasing the expert replaces that free-text reason with `Erased` and keeps the decision, who and when; the original reason stays in the operations log under its own retention. Every approval needs `documentId` unless the ₹1 the expert sent from the account proved control (`fundAccountValidationId`) and the score is 60 or above: a typed account, a UPI id without that proof, an account the bank gave no name for, a score below 60 and a joint or another person's account all need a cancelled cheque or bank statement the expert uploaded to a support case (`nameDocumentId`, a `SupportCaseAttachment`), and the administrator states which it is (`documentType`, `CANCELLED_CHEQUE` or `BANK_STATEMENT`), recorded in the decision's operations-log row. The file must be the expert's own completed upload in the case linked to that account (`PayoutAccount.nameEvidenceCaseId`); any other file is refused with 422 `DOCUMENT_NOT_FROM_ACCOUNT_CASE`. The link is made by the "Send a cancelled cheque" button, which calls `POST /api/consultant/payout-accounts/[id]/evidence-case` for an account in `REFUSED` or `NEEDS_REVIEW` that the caller owns. The route returns the linked case while it is still open; otherwise it opens the case through `createOrReuseSupportCase` with the prefilled title and description, then links the account in its own conditional write on the owner and the account. If that write fails, the case stays unlinked and the next press links it. One limit is known: the support service reuses an open case with the same category and scope, so when the expert already has an open PAN-mismatch case, the cheque joins that case and the link points to it; the administrator still sees the file and states its type. The on-page upload designed separately replaces this path. An erasure keeps the link, as it keeps every reference to a support case; the case's own text is scrubbed by the support rules. On a refused account the Get-paid page offers "Send a cancelled cheque", which opens the existing support intake prefilled with a personal case naming the account (`SendChequeButton`) and then its request page, where the file is uploaded. The 48-hour wait, the freeze and the rule that a payout goes only to the account recorded when it was minted are unchanged.

## Sending a payout

`createPayout` posts to `/v1/payouts` from the RazorpayX account number `RAZORPAYX_ACCOUNT_NUMBER`. It sends the fund account id, the amount in paise, the currency (INR only), the mode, the purpose `payout`, `queue_if_low_balance: true`, a `reference_id` equal to the platform's payout id, a narration, and notes.

**Idempotency.** RazorpayX requires an `X-Payout-Idempotency` header of 4 to 36 characters from letters, digits, space, underscore and hyphen, and refuses anything else with a 400. The platform's keys are longer: a consultant payout uses `payout_<consultantProfileId>_<batchId>` and an organisation payout `payout_<uuid>`. `boundPayoutIdempotencyKey` folds a key that is too long or has a forbidden character into `p_` plus the first 32 hex characters of its SHA-256, which is a pure function of the key. The same payout row therefore always maps to the same RazorpayX slot, and a request that timed out after RazorpayX accepted it returns the original payout instead of paying a second time, for as long as RazorpayX keeps the key. Its API reference does not state that window, so the stuck-payout and redrive paths look the payout up by `reference_id` before any stale row is resubmitted. Reusing a key with a different body is refused by RazorpayX.

**Mode.** `determinePayoutMode` chooses by account type and amount.

| Account type | Amount                             | Mode                                            |
| ------------ | ---------------------------------- | ----------------------------------------------- |
| UPI address  | up to ₹1,00,000 (10,000,000 paise) | `UPI`                                           |
| UPI address  | above ₹1,00,000                    | The function throws; a bank account is required |
| Bank account | up to ₹5,00,000 (50,000,000 paise) | `IMPS`                                          |
| Bank account | above ₹5,00,000                    | `NEFT`                                          |

The organisation rail always sends to a bank account, so it chooses IMPS or NEFT. RTGS and same-bank transfers exist at RazorpayX but the code never selects them.

**Narration** is optional: organisation payouts send one and consultant payouts omit it. When present it is limited to 30 characters of letters, digits and spaces, and the client strips anything else. **`reference_id`** is the platform's payout id, which is how a lost submission is found again (`listPayouts` by reference).

**Timeout and definitive failure.** Every call has a 30-second ceiling. After the request leaves, only an HTTP 4xx other than 408, 409 and 429 counts as a definitive rejection (`isDefinitiveGatewayRejection`). A timeout, a socket error, an unreadable success body or a 5xx cannot tell "rejected" from "accepted but the reply was lost", so it never fails a payout. An error response keeps its HTTP status even when its body cannot be parsed, so an unreadable 400 is still definitive.

## Status mapping

Webhook events reach `handleRazorpayPayoutWebhook` in `app/api/webhooks/utils.ts`, which first looks for an organisation payout by gateway id or reference, and otherwise treats the event as a consultant payout. The dispatcher in `app/api/webhooks/razorpay-dispatch.ts` accepts `payout.queued`, `payout.pending`, `payout.initiated`, `payout.processed`, `payout.failed`, `payout.rejected`, `payout.reversed`, `payout.cancelled` and `payout.updated`.

| RazorpayX status            | Consultant payout                                                                                          | Organisation payout                                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `queued`, `pending`         | PENDING, or unchanged while PROCESSING                                                                     | No change                                                                                                                           |
| `processing`, `initiated`   | PROCESSING                                                                                                 | No change (already PROCESSING)                                                                                                      |
| `processed`                 | COMPLETED, earnings PAID, UTR stored                                                                       | COMPLETED, earnings PAID, UTR stored                                                                                                |
| `failed`, `rejected`        | FAILED, earnings back to READY, TDS cleared                                                                | FAILED, earnings back to READY                                                                                                      |
| `cancelled`                 | CANCELLED                                                                                                  | FAILED                                                                                                                              |
| `reversed`                  | REVERSED: after completion with the inverse journal, before completion with the earnings detached to READY | REVERSED: the same two cases                                                                                                        |
| `payout.updated` with a UTR | UTR backfilled, including a late NEFT or RTGS UTR                                                          | UTR written unconditionally, and the event's status is applied through the status helpers, which ignore a stale terminal transition |

An unknown status is recorded as a system event and leaves the payout unchanged. Both rails' polling jobs classify a status read once, through `classifyPayoutStatusRead`: `processed` is COMPLETED; `queued`, `pending` and `processing` are in flight; `failed` and `rejected` are FAILED; `cancelled` and `reversed` are their own classes; and an id the gateway does not know, a failed read or a status the code does not know is a HOLD that moves nothing. The status is read without regard to case. Each rail then applies the class with its own engine: the consultant jobs hand `handlePayoutWebhook` FAILED for a failure and for a reversal of a payout that was never completed; `applyOrgGatewayStatus` stores a pre-completion reversal as REVERSED and writes a UTR only while none is stored. A reversal of a payout the platform already marked COMPLETED arrives through the webhook or through the reconcile job's completed-payout check.

## Live-key guards

Four guards stop money from silently going nowhere.

- **Test key with live payouts.** `getRazorpayPayoutsService` refuses to start with a `rzp_test_` key while `ENABLE_LIVE_PAYOUTS` is on (`RAZORPAYX_TEST_KEYS_IN_LIVE_MODE`). In test mode no bank account is debited while the ledger would mark the payout COMPLETED. `isRazorpayPayoutsConfigured` rethrows that error rather than answering "not configured", so no batch passes on test keys.
- **Static egress.** Live RazorpayX answers only allowlisted IP addresses, and the hosting platform has no static address. With a live key and no `RAZORPAYX_EGRESS_PROXY_URL`, every call is refused with `RAZORPAYX_EGRESS_NOT_CONFIGURED`. With the variable set, calls go through the proxy agent.

- **Complete settings.** While live payouts are on, nothing is borrowed from the checkout settings. `missingLivePayoutSettings` names whatever is unset out of `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER`, `RAZORPAYX_WEBHOOK_SECRET` and, with a live key, `RAZORPAYX_EGRESS_PROXY_URL`. It also refuses a webhook secret equal to `RAZORPAY_WEBHOOK_SECRET` or `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`. Anything missing holds every payout under `RAZORPAYX_LIVE_SETTINGS_MISSING`, with the names. While live payouts are off, the key pair still falls back to the checkout pair (`resolveRazorpayXCredentials`), so previews need no second pair.
- **Own webhook secret.** While live payouts are on, a `payout.*` or `fund_account.*` event is accepted only under the RazorpayX secret. The checkout secret does not verify it.

## The balance check

Before a batch, `assertPayoutBalance` reads the balance and holds the batch unless it was read and covers the total. A held batch stays `APPROVED`, sends nothing, pages once and is tried again by the next run. `getAccountBalance` reads [`GET /v1/banking_balances`](https://razorpay.com/docs/api/x/account-validation/balance-fetch-api/), which lists every account, and takes the `available_amount` of the one named by `RAZORPAYX_ACCOUNT_NUMBER`: what can be withdrawn, less any lien. It waits at most 10 seconds.

For example, a run has two approved payouts of ₹3,000 and ₹2,000. With ₹4,000 available, neither is sent, and the page says `RAZORPAYX_BALANCE_INSUFFICIENT`. If Razorpay answers 401, neither is sent either, and the page says `RAZORPAYX_BALANCE_UNKNOWN`: the read uses the same host and keys a payout would, so a payout would have failed too. RazorpayX's own `queue_if_low_balance` remains the backstop for a balance that drops after the read.

## Rules and their enforcers

| Rule                                                  | Enforcer                                                          | Test                                                         | Repair                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------ |
| One payout row maps to one RazorpayX idempotency slot | `boundPayoutIdempotencyKey` (pure function of the stored key)     | `__tests__/payments/razorpay-productionization.test.ts`      | None needed                                      |
| A transient failure never fails a payout              | `isDefinitiveGatewayRejection`                                    | `__tests__/payments/org-payout-error-classification.test.ts` | The stuck-payout job asks RazorpayX by reference |
| Live payouts never run on test keys                   | `RAZORPAYX_TEST_KEYS_IN_LIVE_MODE` in `getRazorpayPayoutsService` | `__tests__/payments/razorpay-test-key-guard.test.ts`         | Set the live keys                                |
| A low or unread RazorpayX balance holds the run       | `assertPayoutBalance`                                             | `__tests__/enterprise/payout-balance-preflight.test.ts`      | Fund the RazorpayX account, or fix the read      |
| Live payouts run only on RazorpayX settings           | `missingLivePayoutSettings`, the webhook route                    | `__tests__/payments/razorpayx-live-settings.test.ts`         | Set what the page names                          |
| A reverse penny drop settles once                     | The Redis lock `rpd:settle:<validationId>`                        | none                                                         | Re-poll the validation                           |
| Only a name-checked account is verified               | `payout_account_verified_name_passed`, `validationFields`         | `__tests__/db/payout-account-name-check.db.test.ts`          | An administrator decides on Name checks          |

## Where in code

See the source file table above. The ticker jobs that repair a missed webhook are in [consultant payouts](03-consultant-payouts.md).

## Related

- [How payouts work](01-how-payouts-work.md)
- [Organisation payouts and clawbacks](05-org-payouts-and-clawbacks.md)
- [Go-live checklist](../70-operations/07-go-live-checklist.md)

## Deprecated & Superseded Approaches

- **A balance check that failed open.** It called `GET /v1/accounts/<number>`, which does not exist, so it was never known and every batch went ahead with a warning. It now reads the documented list and holds the batch when it cannot.
- **Razorpay Route** (linked accounts and transfers) was considered and not built. Route needs every expert onboarded as a sub-merchant with full Razorpay KYC, and it assumes one payment funds one transfer. Bookings here can be funded by wallets, invoices and multi-leg payments, so there is no single payment to split. RazorpayX lets the platform batch many earnings into one weekly transfer and withhold TDS on the cumulative figure. If you find `LinkedAccount` or `transfers.create` code, it is dead.
- **Stripe Connect** payouts. Stripe is removed; the `STRIPE_CONNECT` account type is a dead enum value.
- **RTGS in the mode table.** Older text listed RTGS and IFT as selectable. The code selects only UPI, IMPS and NEFT.
- **A valid validation verified the account.** Any account the bank called active was paid, whoever held it, and the PAN door compared the editable profile name with the typed holder name. The bank's name is now checked against the confirmed PAN name.
