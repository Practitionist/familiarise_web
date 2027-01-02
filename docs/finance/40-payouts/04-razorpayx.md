---
title: RazorpayX payouts and account validation
type: reference
audience: engineers changing payout accounts or the bank rail
status: live
last-reviewed: 2026-12-28
---

# RazorpayX payouts and account validation

This page answers which account may be paid, and how the platform talks to RazorpayX. RazorpayX, Razorpay's payouts product, is the only payout rail in the code, and `lib/payments/payouts/razorpay-payouts.ts` is its client. Onboarding creates a contact and a fund account and validates the account. Paying then submits only a payout against the fund account already on file. Card collection is a separate Razorpay product with separate credentials ([Razorpay gateway and currency](../10-money-in/04-razorpay-gateway-and-currency.md)).

## Adding an account

Look for the two ways an expert proves an account, and for the one that shows control of it.

```mermaid
flowchart TD
  accTitle: How an expert payout account is added and checked
  accDescr: An expert types bank or UPI details, or sends one rupee from a UPI app. Either way a contact, a fund account and a validation are made at RazorpayX. A valid answer is scored against the PAN name, and only the rupee path can verify by itself.
  Start["Expert adds an account"]
  Typed["Typed: account and IFSC, or UPI id"]
  Rupee["Sends ₹1 from a UPI app<br/>(reverse penny drop)"]
  FA["RazorpayX contact<br/>and fund account"]
  Val{"Validation answer"}
  Invalid["Not verified"]
  Score{"Bank's holder name<br/>against the PAN name"}
  Paid["Verified"]
  Person["An administrator decides"]
  Start --> Typed --> FA
  Start --> Rupee --> FA
  FA --> Val
  Val -->|"invalid"| Invalid
  Val -->|"valid"| Score
  Score -->|"exact, proven by ₹1"| Paid
  Score -->|"anything else"| Person
```

**What is stored.** `PayoutAccount` (and `OrganizationPayoutAccount`) keeps a reference only: the last four digits, the IFSC, the bank name, the holder name and the RazorpayX ids. The full account number goes to RazorpayX once and is never stored. RazorpayX returns the existing ids for an identical contact or fund account and does not let fund account details be edited, so new bank details mean a new fund account.

**Who may add one.** An expert adds an account through `POST /api/expert/payout-accounts`, or starts the ₹1 flow through `POST /api/expert/payout-accounts/reverse-penny-drop`. Both need a sign-in within the last 15 minutes, and the ₹1 start is rate limited. Without RazorpayX configured nothing is saved (`RAZORPAYX_UNCONFIGURED`), because a row with no fund account could never verify.

**The two proofs.**

| Way                | What RazorpayX does                                                                                                                                               | What it proves                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Penny drop (typed) | A bank account is sent ₹1 (`POST /v1/fund_accounts/validations`), which stays with the holder; a UPI id is validated without money. The bank returns the name     | Whose account it is           |
| Reverse penny drop | The expert pays ₹1 from a UPI app to a `upi_intent` validation. RazorpayX refunds it and answers with the bank account behind the UPI id, saved as a bank account | Also that the expert holds it |

A validation that says `completed` has only finished. The account is valid only when `account_status` is `active`; `summariseFundAccountValidation` reads `validation_results` first and `results` second, because the two response shapes differ. Both move real money and are not available in RazorpayX test mode, so a preview cannot exercise them.

**The reverse penny drop settles once.** The page polls `settleReversePennyDrop`, and the `fund_account.validation.completed` webhook can finish the same flow. Both take the Redis lock `rpd:settle:<validationId>`, and `fundAccountValidationId` is unique, so one account is made per validation. The poll refuses a validation whose reference is another expert's profile (`RPD_NOT_YOURS`). `saveExpertPayoutAccount` finds a saved account by its RazorpayX fund account id and never by its last four digits and IFSC, which two accounts at one branch can share.

**Erased experts.** The manual add and the ₹1 flow check that the expert is live before creating anything at RazorpayX, and every write of a bank answer takes the expert's payout lock and refuses an erased expert (410 `EXPERT_ERASED`), so a late answer never writes bank details back after an erasure. If an erasure commits while RazorpayX objects are being made, `retireVendorObjects` deactivates them, after queueing the step on the erasure request's vendor outbox so the retry sweep finishes it if RazorpayX does not answer.

**Organisation accounts.** An Owner saves them through `PUT /api/organizations/[orgId]/payout-account` (`payouts.account.manage`, fresh session). Each save resets the account to `PENDING_VERIFICATION` and, when RazorpayX is configured and an IFSC is given, runs a penny drop. Only that validation's answer, then or by webhook, moves it to `VERIFIED` or `FAILED_VERIFICATION`. There is no name check against a PAN on this rail.

## The holder name must match the PAN

A valid account is not yet a payable one. `isVerified` is the one gate every expert payout path reads (the batch, the send, eligibility, the requirements list, collaborator readiness and referral vesting). It is true only when the bank validated the account and its name check (`PayoutAccount.nameCheck`) is `MATCHED` or `APPROVED`. The database refuses a verified row in any other state (`payout_account_verified_name_passed`).

**The reference name** is the one the expert states beside their PAN (`ExpertTaxInfo.panHolderName`, required with a PAN by `PUT /api/expert/tax-info`, which needs a fresh sign-in). It counts only once an administrator verifies the PAN at `POST /api/admin/users/[userId]/tax-info/verify-pan` (`payouts.manage`, step-up, reason). That door attests the PAN and the stated name together. The request names the PAN ending, the stated name and a stamp of the record the administrator reviewed (`panReviewVersion`, a hash of the encrypted PAN and the name). A record that changed since the page loaded is refused as `PAN_CHANGED`, and a PAN with no stated name cannot be verified (`PAN_NAME_MISSING`). A new PAN, a different name (spacing alone does not count) or a rejected PAN resets the verification, and every name-checked account goes back to `AWAITING_PAN_NAME`, which also drops any earlier approval. No expert is paid before their PAN is confirmed.

Look for the only automatic way to `MATCHED`. An unchecked account is one the bank has not validated yet.

```mermaid
stateDiagram-v2
  accTitle: Payout account name check states
  accDescr: A valid bank answer moves an unchecked account to waiting for PAN, matched, needing review or refused. Verifying the PAN scores waiting accounts. An administrator approves or refuses accounts under review or refused.
  [*] --> Unchecked: account saved
  Unchecked --> AWAITING_PAN_NAME: valid, PAN not confirmed
  Unchecked --> MATCHED: exact name and ₹1 proof
  Unchecked --> NEEDS_REVIEW: close, typed, or no name
  Unchecked --> REFUSED: score below 60
  AWAITING_PAN_NAME --> MATCHED: PAN verified, scored
  AWAITING_PAN_NAME --> NEEDS_REVIEW: PAN verified, scored
  AWAITING_PAN_NAME --> REFUSED: PAN verified, scored
  NEEDS_REVIEW --> APPROVED: administrator approves
  REFUSED --> APPROVED: administrator approves
  NEEDS_REVIEW --> REFUSED: administrator refuses
```

Two moves are left off the drawing. A new or rejected PAN returns any checked account to `AWAITING_PAN_NAME`. An invalid bank answer, or a payout the bank refuses for a bad account ([failed and lost payouts](07-failed-and-lost-payouts.md#failure-classes-and-what-each-one-does)), clears the check and leaves the account unverified.

| Name check          | When                                                                                                                             | Paid |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `AWAITING_PAN_NAME` | The PAN is not confirmed, or has no stated name                                                                                  | No   |
| `MATCHED`           | The exact name or a listed spelling (score 85 or above, `NAME_MATCH_AUTO_VERIFY_MIN`), and the account proven by the expert's ₹1 | Yes  |
| `NEEDS_REVIEW`      | The exact name on a typed account, a score from 60 to 84 (`NAME_MATCH_REVIEW_MIN`), or no name from the bank                     | No   |
| `REFUSED`           | A score below 60, or an administrator refused it                                                                                 | No   |
| `APPROVED`          | An administrator approved it                                                                                                     | Yes  |

A matching name says whose account it is, not that the expert controls it. So `validationFields` (`payout-account-name-check.ts`), the one place that writes a name check, verifies only an account proven by the ₹1 the expert sent from it. A typed account and a reverify of one never carry that proof.

### How the score is made

The score is ours (`holderNameScore`), never RazorpayX's `name_match_score`, which compares against whatever name we sent and is not stored.

- Both names are NFKC-normalised, so a full-width letter reads as its ASCII form. A hyphen reads as a space and an apostrophe is dropped (AL-HASSAN, D'SOUZA). Honorifics (MR, MRS, MS, MISS, DR, SHRI, SRI, SMT) are dropped; KUMARI counts, because it is also a surname.
- **Only an exact name reaches 85.** Every word of each name must pair one-to-one with a word of the other, identical or by a listed spelling (one letter doubled, as RAAJESH, but not a doubled final vowel; EE for I or OO for U inside a word, as SUNEETA), or the two names must spell the same letters with words run together, split or reordered. Anything else is held at 84, whatever the length.
- Below that line the number still orders what a person sees. An exact word counts 1, one extra vowel, a doubled letter or EE/OO 0.9, an initial, abbreviation or one other changed letter in a word of four or more 0.5. The best pairing is taken, so word order never changes it, and the score is twice the total over both word counts. Pairings are searched up to 12 words on the shorter side.
- A character other than a letter, space or full stop (`&`, `+`, `,`, any slash), and the words AND, OR, JOINT and JT, are joint signs and hold the score at 59. So does a business or family-entity word (HUF, LTD, LLP, ENTERPRISES, SONS and the rest of `BUSINESS_WORDS`) that only one of the two names carries.

Against a PAN name "Grace Anderson":

| Bank's holder name             | Score | Result                                                  |
| ------------------------------ | ----- | ------------------------------------------------------- |
| ANDERSON GRACE                 | 100   | Verified if proven by ₹1, otherwise reviewed            |
| GRAACE ANDERSON                | 95    | The same, because a doubled letter is a listed spelling |
| G ANDERSON                     | 75    | Reviewed                                                |
| GRACE ANDERSON AND AMIT SHARMA | 59    | Refused: a joint account                                |
| GRACE ANDERSON HUF             | 59    | Refused: a family entity                                |
| AMIT SHARMA                    | 0     | Refused                                                 |

### What the expert sees, and what an administrator decides

The expert never sees the bank's registered name or the score. Every expert read goes through `expertAccountView` (`lib/data/expert-payout-setup.ts`), which drops both, shows the holder name only when the expert typed it, and adds a `nameReview` note. Sending ₹1 from the UPI app proves whichever account pays it, which is saved as its own account when it differs from the typed one. The note offers what can still be sent for an account under review: the ₹1 (a typed account whose name matches), the ₹1 or a cancelled cheque (a close or missing name that nobody has proven), or the cheque alone (no name, proven by ₹1). The wording lives in `payout-requirements.ts`. A refused account says only that the name could not be confirmed, because a refusal can come from a comma in the expert's own name (bank "SHARMA, AMIT" for PAN "Amit Sharma").

An administrator decides on the Bank accounts tab of Payouts. It lists accounts in `NEEDS_REVIEW` or `REFUSED` from `GET /api/admin/payout-accounts/name-checks` and decides one with `POST` (`payouts.manage`, step-up, reason, ops log row). Each listed account carries `evidenceVersion`, a stamp of the bank's name, the score and the PAN name. A decision sends it back and is refused with `NAME_CHECK_CHANGED` when the evidence moved, and with `PAN_NOT_CONFIRMED` when there is no confirmed name to decide against. The body is `payoutAccountId`, `decision` (`APPROVE` or `REFUSE`), `reviewedEvidenceVersion`, the reason and, for a document, `documentId` and `documentType` (`CANCELLED_CHEQUE` or `BANK_STATEMENT`). The document refusals are 422 `DOCUMENT_REQUIRED`, `DOCUMENT_TYPE_REQUIRED` and `DOCUMENT_NOT_FROM_ACCOUNT_CASE`.

**An approval needs a document** unless the ₹1 proved control and the score is 60 or above. The CHECK `payout_account_name_approval_supported` holds the same rule, and `payout_account_name_approval_recorded` requires who and why. The document is a cancelled cheque or bank statement the expert uploaded to the support case opened for that account, and the administrator records which it is. A staff upload, or a file from another case, is refused, and a staff upload does not stop the page asking for the expert's own. The expert opens that case with "Send a cancelled cheque" (`POST /api/expert/payout-accounts/[id]/evidence-case`), and pressing it again returns the same open case. One limit is known: the support service reuses an open case of the same category, so an expert with an open PAN-mismatch case uploads into it, and the administrator still sees the file. Erasure replaces the decision's free text with `Erased` and keeps who decided, when and the case link.

### Why the holder name must match the PAN

**Decided** 12 December 2026 by the owner, tightened on 13 and 14 December. **Enforced by** `validationFields` and the three `payout_account_*` CHECKs.

Every way of proving an account once set `isVerified` from the bank's "active" answer alone, so a payout could reach someone else's account. A score alone also let distinct names through on a long name, so only an exact name verifies by itself; a close one goes to a person, as verification-of-payee schemes do.

| Considered                                          | Why not                                                                           |
| --------------------------------------------------- | --------------------------------------------------------------------------------- |
| Match the name the expert typed or the profile name | The expert can edit both at will, so a match proves nothing                       |
| Approve every account by hand                       | A person in front of every first payout catches nothing the score misses          |
| An external PAN lookup                              | A new vendor, consent and cost; the operator's PAN check already attests the name |
| Let a score of 85 verify                            | Ravi and Rani reached 88 on a long name                                           |

**Example.** Grace Anderson states "Grace Anderson" beside her PAN and adds an account by penny drop before anyone has checked the PAN. The bank answers "G ANDERSON", so the account waits as `AWAITING_PAN_NAME`. When the PAN is verified the account scores 75 and lands in `NEEDS_REVIEW`. If she then sends ₹1 from that account, the proven account still reads 75, and an administrator can approve it without a document. Had the bank answered "AMIT SHARMA", approval would need her cheque.

## Answers that arrive late or twice

An account takes only the answer of the one validation it waits on, on both rails. How that holds, the bank's "no", the limit on "Check again" and the list of accounts with no answer are in [bank checks of a payout account](09-bank-checks-of-a-payout-account.md).

## Changing where the money goes

Every submission of payout details, and every switch of the default account, starts a 48-hour wait. `payoutAccountHold()` refuses a payout during it, at batch creation and again at the send, so a payout already approved is not sent to details submitted since; its earnings return to a later batch. A payout goes only to the account recorded when it was created. The "your payout account changed" email, with a freeze link, is staged in the transaction that saves the account or moves the default (`stageAccountChangedNotice`), so a destination never changes without it; an email that fails to render leaves a `review:render_failed` row and never stops the change.

- **Freeze.** The link opens `/dashboard/payouts/freeze`, and only its same-origin POST freezes every account of that payee. A frozen account is never paid, a new account inherits the freeze, and only an administrator lifts it, on the Bank accounts tab of Payouts (`POST /api/admin/payout-accounts/unfreeze`, step-up, reason).
- **Deleting** an account is refused while a payout is `PENDING`, `APPROVED` or `PROCESSING`, or while the account is frozen. Deleting the default promotes the newest other account, which then waits.
- **A bank return** after completion, or a failure for a bad account, unverifies or freezes the destination; see [failed and lost payouts](07-failed-and-lost-payouts.md#failure-classes-and-what-each-one-does) and, for organisations, [organisation payouts](05-org-payouts-and-clawbacks.md#completion-failure-and-reversal).

### Why every change of payout details waits 48 hours

**Decided** 11 December 2026 by the owner. **Enforced by** `payoutAccountHold()` in `lib/payments/payouts/payout-requirements.ts`.

Someone who takes over an account changes the bank details first. The wait gives the real owner time to see the email and freeze. The platform keeps only a partial reference to an account, so it cannot prove two submissions name the same one; even identical details wait, and the form says so before the payee submits. The one exemption is a payee's first account, added before any money is owed to them. An organisation's first account added while earnings are accruing waits.

| Considered                                   | Why not                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| Store a keyed hash of the number and compare | A column and a secret for the life of the account, to save a rare wait |
| Compare the last four digits, IFSC and bank  | Two accounts at one branch share them, so it proves nothing            |

**Example.** Grace Anderson has a verified account and ₹1,600.00 (160,000 paise) `READY` on a ₹2,000.00 consultation at the 80 percent share. On Tuesday 12 January 2027 at 10:00 IST she submits new details and is emailed at once. The new account cannot be paid before Thursday 14 January at 10:00 IST, so the first weekly batch that can pay it is Monday 18 January at 20:00 UTC (Tuesday 19 January, 01:30 IST). Had she added the account and then made it the default, she would have had two emails.

**Look again when** the bank partner can prove that two accounts are the same.

## Sending a payout

`createPayout` posts to `/v1/payouts` from `RAZORPAYX_ACCOUNT_NUMBER` with the fund account id, the amount in paise, INR, a mode, the purpose `payout`, `queue_if_low_balance: true`, notes and `reference_id`, which is the platform's payout id. A lost submission is found again by that reference.

**Idempotency.** RazorpayX requires an `X-Payout-Idempotency` header of 4 to 36 characters from letters, digits, space, underscore and hyphen. The platform's keys are longer (`payout_<expertProfileId>_<batchId>`, `retry_<failedPayoutId>`, `payout_<payoutId>`), so `boundPayoutIdempotencyKey` folds one into `p_` plus 32 hex characters of its SHA-256. The fold is a pure function of the key, so the same row always maps to the same slot, and a request that timed out after RazorpayX accepted it returns the original payout. RazorpayX refuses a reused key with a different body. RazorpayX does not document how long it keeps a key, so the recovery paths look up by reference before a stale row is sent again.

**Mode** (`determinePayoutMode`):

| Account      | Amount                             | Mode                                     |
| ------------ | ---------------------------------- | ---------------------------------------- |
| UPI address  | up to ₹1,00,000 (10,000,000 paise) | `UPI`                                    |
| UPI address  | above                              | The function throws, and nothing is sent |
| Bank account | up to ₹5,00,000 (50,000,000 paise) | `IMPS`                                   |
| Bank account | above                              | `NEFT`                                   |

Organisation payouts always go to a bank account and carry a narration; expert payouts send none. The client trims a narration to 30 letters, digits and spaces.

**Timeouts and refusals.** Each call has a 30-second ceiling, shortened by a run's deadline. After a request leaves, only an HTTP 4xx other than 408, 409 and 429 proves that no payout exists (`isDefinitiveGatewayRejection`), and the status survives even when the error body cannot be parsed. A timeout, a socket error, an unreadable body or a 5xx never fails a payout; what happens then is in [a lost answer](07-failed-and-lost-payouts.md#a-lost-answer-send-again-in-place-or-park).

## Statuses coming back

Webhook events reach `handleRazorpayPayoutWebhook` (`app/api/webhooks/utils.ts`), which looks for an organisation payout first, by gateway id or reference, and treats anything else as an expert payout.

| RazorpayX status          | Expert payout                                                                                      | Organisation payout            |
| ------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------ |
| `queued`, `pending`       | PENDING, or unchanged while PROCESSING                                                             | No change                      |
| `processing`, `initiated` | PROCESSING                                                                                         | No change                      |
| `processed`               | COMPLETED, earnings PAID, UTR stored                                                               | The same                       |
| `failed`, `rejected`      | FAILED, earnings back to READY, staged TDS kept in case the bank confirms                          | FAILED, earnings back to READY |
| `cancelled`               | CANCELLED                                                                                          | FAILED                         |
| `reversed`                | REVERSED: after completion with the inverse journal, before it with the earnings detached to READY | The same                       |

The dispatcher accepts `payout.queued`, `pending`, `initiated`, `processed`, `failed`, `rejected`, `reversed`, `cancelled` and `updated`. A `payout.updated` with a UTR backfills it, including a late NEFT one, and then applies the status. An unknown status changes nothing and is reported. The polling jobs read a status once through `classifyPayoutStatusRead`: `processed` completes; `queued`, `pending`, `scheduled` and `processing` are in flight; `failed`, `rejected`, `cancelled` and `reversed` are terminal (the expert jobs record a reversal of an uncompleted payout as FAILED); an id the gateway does not know, a failed read, a non-INR answer or an unknown status holds the payout and moves nothing.

**RazorpayX's own word on the row.** Both payout tables also keep `gatewayStatus` (`GatewayPayoutStatus`) and `gatewayStatusAt`. `recordGatewayPayoutStatus` (`gateway-payout-status.ts`) is the one writer, called for the submission reply, the webhooks, the status and stuck-payout jobs and the organisation re-drive. It writes only forward, in one conditional statement:

| Rank | Statuses                                      |
| ---- | --------------------------------------------- |
| 1    | `pending` (awaiting approval in RazorpayX)    |
| 2    | `queued` (low balance), `scheduled`           |
| 3    | `processing`                                  |
| 4    | `processed`                                   |
| 5    | `reversed`, `rejected`, `cancelled`, `failed` |

A later rank replaces an earlier one, and within rank 5 only `failed` becomes `reversed`. A repeated or late report writes nothing, so a payout queued on Monday and read again on Wednesday still says Monday. The statement is raw SQL so it leaves `updatedAt` alone, which the payout jobs age rows by. A failed write never fails a send, a delivery or a money move. The expert's Earnings page tells the payee the money was sent only for `processing` or `processed` ([how payouts work](01-how-payouts-work.md)).

## Live-key guards and the balance check

| Guard               | What happens                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Test key, live on   | The client refuses to start (`RAZORPAYX_TEST_KEYS_IN_LIVE_MODE`): no bank account would be debited while the ledger said COMPLETED                                                                                                         |
| No static egress    | Live RazorpayX answers only allowlisted IPs and the host has none, so a live key without `RAZORPAYX_EGRESS_PROXY_URL` refuses every call (`RAZORPAYX_EGRESS_NOT_CONFIGURED`)                                                               |
| Incomplete settings | While live payouts are on, nothing is borrowed from the checkout settings; a missing RazorpayX setting, or no usable [go-live moment](11-practice-money-and-the-go-live-moment.md), holds every payout (`RAZORPAYX_LIVE_SETTINGS_MISSING`) |
| Own webhook secret  | While live payouts are on, a `payout.*` or `fund_account.*` event is accepted only under the RazorpayX secret, which must differ from the checkout one                                                                                     |

Before a run, `assertPayoutBalance` reads the balance once, from [`GET /v1/banking_balances`](https://razorpay.com/docs/api/x/account-validation/balance-fetch-api/), waiting at most 10 seconds. It takes `available_amount` for `RAZORPAYX_ACCOUNT_NUMBER`. A short or unread balance holds the run: approved payouts stay APPROVED, one page goes out and the next run tries again. For example, with ₹4,000 available and two approved payouts of ₹3,000 and ₹2,000, neither is sent (`RAZORPAYX_BALANCE_INSUFFICIENT`). A 401 on the read holds them too (`RAZORPAYX_BALANCE_UNKNOWN`), since a payout would use the same keys and fail. RazorpayX's own `queue_if_low_balance` covers a balance that drops after the read.

## RazorpayX's own fee on a payout

RazorpayX takes its fee and the GST on it from the same balance, and names both on the payout (`fees`, which includes `tax`). `bookPayoutFee` (`lib/payments/ledger/payout-fee.ts`) books them when the payout is `COMPLETED`: from the webhook, or from a status read in the 14 days `reconcile-payout-status` keeps reading it.

**When it leaves.** A current account pays a day's fees and GST once, as a payout of their own; RazorpayX Lite pays them with each payout ([billing](https://razorpay.com/docs/x/manage-teams/billing)). So a current account's `CASH` is below the balance until then.

**When none is reported,** nothing is booked and nothing warns: check RazorpayX's invoice for a completed payout with no `payoutfee:` journal or no GST line; the first booking stands.

| Event               | Journal                             | Lines for a fee of ₹5.90                                           |
| ------------------- | ----------------------------------- | ------------------------------------------------------------------ |
| Payout completed    | `payoutfee:<RazorpayX id>`          | Dr `GATEWAY_FEE` 500, `GST_INPUT_CREDIT` 90 / Cr `CASH` 590        |
| The bank returns it | `payoutfee:<RazorpayX id>:returned` | The same lines flipped, because RazorpayX credits the fee back too |

A failed or cancelled payout books no fee. The balance check omits it.

## Rules and their enforcers

| Rule                                                 | Enforcer                                                  | Test                                                         |
| ---------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| Only a name-checked account is verified              | `payout_account_verified_name_passed`, `validationFields` | `__tests__/db/payout-account-name-check.db.test.ts`          |
| The score follows the exact-name rule                | `holderNameScore`                                         | `__tests__/payments/holder-name-match.test.ts`               |
| One expert has one default account                   | `payout_account_one_default`                              | `__tests__/db/payout-default-switch-race.db.test.ts`         |
| One payout row maps to one idempotency slot          | `boundPayoutIdempotencyKey`                               | `__tests__/payments/razorpay-productionization.test.ts`      |
| A transient failure never fails a payout             | `isDefinitiveGatewayRejection`                            | `__tests__/payments/org-payout-error-classification.test.ts` |
| Live payouts run only on complete RazorpayX settings | `missingLivePayoutSettings`, the webhook route            | `__tests__/payments/razorpayx-live-settings.test.ts`         |
| Live payouts never run on test keys                  | `getRazorpayPayoutsService`                               | `__tests__/payments/razorpay-test-key-guard.test.ts`         |
| A low or unread balance holds the run                | `assertPayoutBalance`                                     | `__tests__/enterprise/payout-balance-preflight.test.ts`      |
| A payout's fee is booked once and returned with it   | `bookPayoutFee`, `returnPayoutFee`                        | `__tests__/db/booking/payout-fees.db.test.ts`                |
| RazorpayX's status on a row only moves forward       | `recordGatewayPayoutStatus`                               | `__tests__/db/booking/gateway-payout-status.db.test.ts`      |

## Where in code

- `lib/payments/payouts/razorpay-payouts.ts`: the client, `determinePayoutMode`, the idempotency fold and the live-key guards.
- `lib/payments/payouts/reverse-penny-drop.ts`: the ₹1 flow and `handleFundAccountValidationWebhook`.
- `lib/payments/payouts/holder-name-match.ts`, `payout-account-name-check.ts`, `review-versions.ts`, `evidence-case.ts`, `validation-reservation.ts`: the name check.
- `lib/payments/payouts/payout-account-change.ts`: the wait, the freeze carry-over and the writes under the expert's lock.
- `lib/payments/payouts/payout-gateway-lookup.ts`, `gateway-payout-status.ts`, `balance-preflight.ts`, `shared-lifecycle.ts` (`classifyPayoutStatusRead`): reads and the status column.
- `app/api/webhooks/utils.ts`: `handleRazorpayPayoutWebhook`.
- `app/api/expert/payout-accounts/`, `app/api/organizations/[orgId]/payout-account/`, `app/api/admin/payout-accounts/`: the routes.

## Deprecated & Superseded Approaches

- **A valid validation verified the account.** Any account the bank called active was paid, and the PAN door compared the editable profile name with the typed holder name. Delete any `overrideNameMismatch` input; the door ignores it.
- **A score of 85 verified** (until 14 December 2026), and only `&` and `/` were joint signs, on the bank's side only.
- **A balance check that failed open.** It called `GET /v1/accounts/<number>`, which does not exist.
- **Razorpay Route** (linked accounts and transfers) was not built: it needs every expert onboarded as a sub-merchant and assumes one payment funds one transfer, while bookings here can be funded by several legs. `LinkedAccount` or `transfers.create` code is dead.
- **Stripe Connect** and **RTGS**: Stripe is removed, the `STRIPE_CONNECT` account type is a dead enum value, and the code selects only UPI, IMPS and NEFT.
