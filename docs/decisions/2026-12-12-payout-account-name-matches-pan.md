# ADR: A payout account is paid only when its holder name matches the PAN

- **Status**: Accepted by the owner on 2026-12-12.
- **Date**: 2026-12-12
- **Author**: Platform engineering
- **Related**: [RazorpayX payouts and account validation](../finance/40-payouts/04-razorpayx.md), [Consultant payouts](../finance/40-payouts/03-consultant-payouts.md), [How payouts work](../finance/40-payouts/01-how-payouts-work.md)

## Context

Experts are paid through RazorpayX to a bank account or UPI id they add themselves. Every way an account was proven (the manual add's penny drop, the validation webhook, the UPI id check, the ₹1 reverse penny drop and the reverify action) set `PayoutAccount.isVerified` from the bank's `account_status` alone. The bank's `registered_name` was discarded or kept only as the account holder's label, and no name was compared with anything the platform trusts: the operator's PAN door compared the expert's editable profile name with the holder name the expert typed. A payout could therefore go to someone else's account.

## Decisions

1. **The reference name is the name on the expert's PAN.** The expert states it beside the PAN (`ExpertTaxInfo.panHolderName`, required with a PAN). An administrator's PAN verification attests the PAN and that name together, as the administrator saw them: the request names the PAN ending and the stated name reviewed, and a record that has changed since is refused. A new PAN or a different name, or a rejected PAN, means there is no reference until the PAN is verified again.
2. **No expert is paid before their PAN is confirmed.** Until then every validated account waits in `AWAITING_PAN_NAME`, and is scored when the PAN is confirmed.
3. **Two bands on a 0 to 100 score, kept as two constants** (`NAME_MATCH_AUTO_VERIFY_MIN` 85 and `NAME_MATCH_REVIEW_MIN` 60 in `lib/payments/payouts/holder-name-match.ts`). At 85 or above the account is verified (`MATCHED`) only when the expert also proved they control it by sending ₹1 from it (the reverse penny drop, recorded as `fundAccountValidationId`); an account added by typing its number and IFSC, or a UPI id, waits for an administrator even at 100 (owner decision of 13 December), since a matching name proves only whose account it is. From 60 to 84, or when the bank gives no name, an administrator decides (`NEEDS_REVIEW`); below 60 it is refused (`REFUSED`) until an administrator approves it with a document.
4. **Someone else's or a shared account needs a document and an administrator.** Any joint sign in the bank's name ("&", "/", AND, OR, S/O, D/O, W/O, C/O) holds the score at 59 whatever the PAN name says, so it always lands in `REFUSED`. Both names are NFKC-normalised before they are split into words, so a full-width or compatibility form of a sign (＆, ／, a no-break space) reads as the sign itself. A bank word that pairs with no word of the PAN name holds the score at 84, so an added name is always seen by a person (owner decision of 13 December). Approval records the administrator, the time, the reason and the document: a cancelled cheque or bank statement the expert uploaded to a support case (`nameDocumentId`). Every approval needs that document unless the ₹1 the expert sent from the account already proved control and the score is 60 or more (owner, 13 December); the CHECK `payout_account_name_approval_supported` holds the same rule. For example, Rajesh types his account and the bank holds it under "RAJESH KUMAR" (100): it waits at `NEEDS_REVIEW`, and an administrator can approve it only with his cancelled cheque, or once he sends ₹1 from it. A business name on a personal PAN scores at most 84, so it is never verified automatically. A name word that differs from its counterpart only by a final vowel added or dropped (Amit and Amita, Arun and Aruna, Krishn and Krishna, Shiv and Shiva) also holds the score at 84 (owner, 13 December): with PAN "Amit Sharma", the ₹1 sent from Amita Sharma's account no longer verifies it, and an administrator decides. A spelling that differs inside a word ("RAAJESH") still passes.
5. **`isVerified` stays the one gate.** It is true only when the validation succeeded and the name check is `MATCHED` or `APPROVED`, which the CHECK `payout_account_verified_name_passed` enforces. The 48-hour wait, the freeze and the rule that a payout goes only to the account recorded when it was minted are unchanged.
6. **The score is ours.** RazorpayX's `name_match_score` compares the bank's name with whatever name we sent, so it decides nothing and is not stored.

## Worked example

Rajesh Kumar states "Rajesh Kumar" beside his PAN and adds an account by penny drop before an administrator has looked at the PAN. The bank answers active with `registered_name` "R KUMAR". The account is saved as `AWAITING_PAN_NAME`, not verified, and the Get-paid page says "We'll check this account's name once your PAN is confirmed." The administrator verifies the PAN; in the same transaction the account is scored: "R KUMAR" against "Rajesh Kumar" pairs KUMAR exactly (1) and R as an initial of RAJESH (0.5), so the score is 200 × 1.5 / 4 = 75. It lands in `NEEDS_REVIEW` and the page says the name is being checked. An administrator approves it with a reason, and the next batch pays it. Had the bank answered "SUNITA DEVI" (score 0), the approval would have needed the cheque Rajesh uploaded to his support case.

## Options not chosen

- **Matching the typed or profile name.** Both are names the expert can edit at will, so a match proves nothing about who holds the account.
- **Approving every account by hand.** It would put an administrator in front of every expert's first payout, including the large majority whose bank name matches their PAN exactly, and adds nothing the score does not already catch.
- **An external PAN lookup.** A paid identity service could return the PAN holder's name without trusting the expert's statement. It is a new vendor, a new consent and a new cost; the operator's existing PAN check on the income-tax portal already attests the name.

## Existing rows

The migration adds columns and CHECKs and changes no row: a backfill is never an `UPDATE` in a migration (`.claude/skills/schema/references/this-repo.md`). Production has no payout accounts. On the dev project the verified rows are marked unverified by one data write after the merge and before `db-migrate.yml` is dispatched; the constraints are added `NOT VALID` in one folder and validated in the next (`20261212170100_payout_account_name_checks_validate`), so if that step is skipped the validate folder fails on `payout_account_verified_name_passed` and rolls back alone: the columns stay, the constraints already refuse every new write, and the failed folder is resolved as in "When a migration fails" (`.claude/skills/schema/references/runbook-cutover.md`) before the dispatch is repeated. The dev data is then reseeded. A row left unverified with no name check reads everywhere as an account the bank has not validated yet, so its expert validates it again.

## Consequences

- A PAN change by the expert pauses their payouts until it is verified again, and drops any earlier approval of an account's name.
- The operator's PAN door no longer compares names; its `overrideNameMismatch` input is ignored, and it answers with the stated name for the back-office screen to show.
- Every administrator decision is bound to what the administrator saw: the PAN door to an opaque stamp of the PAN record, and the account-name decision to a stamp of the bank's name, the score and the PAN name. A record changed since the page loaded is refused, never attested.
- An account whose bank answer is still to come waits on one validation (`pendingValidationId`), and only that validation's answer is written, so an older validation's late answer never overrides a newer one. A reverify swaps that stamp for a reservation by compare-and-set on the value it read, never clearing it first; one that finds another's live reservation is refused, so the first answer stands; a bank error puts the earlier stamp back, only ever a validation the bank issued, and reads that validation once. An account whose early answer was missed and whose read-back failed keeps waiting until "Check again" asks the bank afresh.
- No bank answer and no new account is written for an erased expert; the erasure clears every payout account of the expert by owner.
- The ₹1 reverse penny drop checks that the expert is live before it creates any RazorpayX contact or fund account. Objects made while an erasure commits are deactivated at once, and the step is first queued on the erasure request's vendor outbox, so the erasure retry sweep finishes it if RazorpayX does not answer.
- The bank's registered name and the score are for the administrator only. Every response, page read and toast the expert gets goes through one view (`expertAccountView`) that drops them; the expert sees which state the account is in and, for a typed account whose name matched, the offer to send ₹1 from it.
- An approval's document must come from the support case the expert opened for that account with the "Send a cancelled cheque" button (`nameEvidenceCaseId`). When the expert already has an open PAN-mismatch case, the support service reuses it and the link points to it.

## Deprecated & Superseded Approaches

- **An active account was a verified one.** Superseded by this record: validity says the account exists; the name check says whose it is.
