# ADR: Every INR money field ends in `Paise`, renamed in five pull requests with the column kept

- **Status**: Accepted (owner sign-off 2026-12-06; owner decisions 2026-12-07). Built in steps: group 1 (`Payment.amount`) is the first pull request; groups 2, 3 and 5 follow on `dev`, and group 4 is built on the cutover baseline (`docs/decisions/2026-12-11-baseline-earnings-and-payout-paise.md`).
- **Date**: 2026-12-07
- **Author**: Platform engineering
- **Related**: issue #3257 (the infrastructure brief, section 6.2 "Rename B"); issue #3265 (the infrastructure tracker, section 1, row "Rename B"); issue #3156 (the mobile repository, which reads our JSON); `prisma/AGENTS.md`
- **Supersedes**: the `InPaise` suffix named in issue #2734, which was decided stale on 2026-12-02.

## Context

Of the 129 `BigInt` fields in `prisma/schema.prisma` on 2026-12-06, 92 already ended in `Paise`, 4 ended in `Minor` (the parked-capture amounts, where the currency varies) and 5 were byte sizes. The other 28 money fields carried a bare name such as `amount`, `price` or `grossAmount`, plus two older fields named `…InPaise`. A reader could not tell from a field name whether `amount` was paise, rupees or a gateway figure, and the Razorpay API itself calls its paise field `amount`, so the two meanings met in the same function. Two screens had already printed "₹NaN" and another a value 100 times too large because a hand-written client type named a money field differently from the model.

## Decided rules

### One suffix

Every INR money field ends in `Paise`. A field ends in `Minor` only where the currency varies (`ParkedCapture.amountMinor`, `refundedMinor`, `claimAmountMinor`, `ParkedCaptureRefund.amountMinor`). Byte sizes are not money and are not renamed (`DigitalProductAsset.sizeBytes`, `Recording.fileSize`, `MultipartUpload.sizeBytes`, `OrgDataExportJob.fileSizeBytes`, `OrgDataExportArtifact.fileSizeBytes`).

The new name is the old name plus `Paise`, with two exceptions that drop the old `InPaise`: `SubscriptionPlan.trialPriceInPaise` becomes `trialPricePaise` and `PlatformPricingConfig.minTrialPriceInPaise` becomes `minTrialPricePaise`.

### The 30 fields

| Model                                                                | Fields (old name, new name is old name + `Paise`)                                        |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `Payment`                                                            | `amount`, `originalAmount`, `taxAmount`                                                  |
| `ConsultantEarnings`                                                 | `grossAmount`, `refundedShareAmount`                                                     |
| `ConsultantPayout`                                                   | `amount`, `tdsDeducted`, `netAmount`                                                     |
| `TDSRecord`                                                          | `cumulativeAmountCredited`, `tdsDeducted`                                                |
| `ConsultationPlan`, `SubscriptionPlan`, `WebinarPlan`, `ClassPlan`   | `price` (four models)                                                                    |
| `BillingAccount`                                                     | `walletBalance`, `creditLimit`                                                           |
| `DiscountCode`                                                       | `maxDiscount`                                                                            |
| `ReferralCode`                                                       | `referrerReward`, `refereeReward`, `totalEarned`                                         |
| `Referral`                                                           | `referrerRewardAmount`, `refereeRewardAmount`                                            |
| `ReferralCredit`                                                     | `amount`, `usedAmount`, `remainingAmount`                                                |
| `ReferralCreditUsage`                                                | `amount`, `originalAmount`, `restoredAmount`                                             |
| `SubscriptionPlan`, `PlatformPricingConfig` (the two `InPaise` ones) | `trialPriceInPaise` to `trialPricePaise`, `minTrialPriceInPaise` to `minTrialPricePaise` |

That is 28 fields from the brief plus the two trial fields.

### Five pull requests, grouped by model

1. `Payment.amount` (this record's first pull request).
2. `Payment.originalAmount` and `Payment.taxAmount` (group 2a), and the referral fields (group 2b, its own pull request: the two together passed 150 files).
3. Plan prices (four models), the two trial prices and `DiscountCode.maxDiscount`.
4. Earnings, payouts and TDS.
5. Organisation billing (`BillingAccount`).

Each pull request is atomic for the TypeScript compiler, so it is not split even when it passes 150 files.

### Group 4 is built on the cutover baseline

Group 4 (earnings, payouts and TDS records) was not built on `dev`. It lands on the cutover baseline branch with no `@map`, and two names differ from "old name plus `Paise`" so that they match the organisation rail: `ExpertPayout.tdsDeducted` and `TDSRecord.tdsDeducted` become `tdsAmountPaise` (as `OrganizationPayout.tdsAmountPaise`), and `ExpertEarnings.refundedShareAmount` becomes `refundedSharePaise`. The record is `docs/decisions/2026-12-11-baseline-earnings-and-payout-paise.md`.

### The column is kept, for now

Each renamed field carries `@map("<old column>")`. The database does not change: a schema-to-schema `prisma migrate diff` between `dev` and the branch prints an empty migration. Raw SQL strings, the sidecars in `prisma/sql/` and `$queryRaw` column names keep the old names, because the shared database still has them. At the cutover to versioned migrations the maps are deleted, the hand-written SQL is renamed and the baseline is regenerated.

### JSON wire keys are renamed end to end

A field that reaches the browser or the mobile app under a renamed model field is renamed in the same pull request, with its route, its zod schema or hand-written type and every caller. There is no alias and no mapping back to the old name. Each renamed key is listed, with its pull request and route, in `docs/api/wire-change-ledger.md`, which a pull request of this kind updates in the same pull request. Payloads stored at or sent to a vendor keep the vendor's own names: the Razorpay `amount` request and response fields, webhook payload parsing, Novu payload keys and email template props. A key that mixes several sources in one list (the pending-payments list, where a row quotes a payment or a plan price) keeps its name until the group that renames the other source.

### Group 2b: the referral fields

Group 2b renames the eleven referral money fields in the table above, and with them the JSON keys the referral credit and referral list screens read: `amountPaise`, `usedAmountPaise`, `remainingAmountPaise`, `originalAmountPaise`, `restoredAmountPaise`, `totalEarnedPaise`, `referrerRewardAmountPaise` and `refereeRewardAmountPaise`. `ReferralCode.referrerReward` and `refereeReward` are renamed too, although nothing reads or writes them: the expand-and-contract plan removes them later ([referrals overview](../referrals/00-overview.md)), and until then every `BigInt` field keeps the one suffix. The owner decided on 2026-12-07 to keep the `Paise` rename: the two fields are dropped in the cutover's contract step as planned, with no schema push now.

### Group 5: stored billing-account requests

Group 5 renames the request key of both billing-account PATCH doors from `creditLimit` to `creditLimitPaise`. Three rules cover data written before the deploy and clients still sending the old key:

- A live request that names `creditLimit` is refused with 400 before anything is written. A stripped key would otherwise switch an organisation to INVOICE funding, or save its other settings, with the requested limit silently dropped. Only `creditLimitPaise` is accepted.
- A second-approver proposal stored under `creditLimit` is read as `creditLimitPaise` when it is approved. The door declares the rename (`renamedBodyKeys` in `withOpsAction`), and it applies only to stored proposal bodies. A null limit (unlimited) and an absent key carry over unchanged.
- An org audit row (`BILLING_ACCOUNT_UPDATED`) stored with `creditLimit` still prints its credit-limit change. The describer reads either key. A missing limit prints nothing, and null prints as unlimited.

The reverse direction is accepted, not handled (owner decision, 2026-12-07). A proposal this build stores carries only `creditLimitPaise`, and a build from before group 5 ignores that key. If such a build approves the proposal, after a rollback or a failback to an older standby SHA, it switches the organisation to INVOICE with the previous limit. Writing both keys would be an alias, which the rule above rules out. So after any rollback, every billing-account proposal younger than 24 hours is rejected or re-proposed before anyone approves it. The step is in the [failback runbook](../deployment/emergency-failback-runbook.md), section 5.

### Left for the cutover on purpose

- `CreditPoolConfig.creditBudgetPerCycle` became `creditBudgetPaise BigInt` on the cutover baseline branch (the delete-rules record, `docs/decisions/2026-12-08-delete-rules-and-plan-faq-check.md`). It was an `Int` in rupees, so the change is a unit change and a type change, not a rename; doing it with a `@map` would mislabel the stored unit. Every reader lost its `× 100`, and the programs form still takes credits and sends paise.
- `DiscountCode.discountValue` kept its name here because it was a percentage or a paise amount according to `discountType`. The cutover baseline splits it into `percentBps` and `amountPaise` (`docs/decisions/2026-12-09-baseline-accepted-money.md`).

### Guards

`__tests__/lib/prisma-money-extension.vt.test.ts` asserts every `BigInt` column appears in the result map in `lib/prisma-extensions.ts` and pins `Payment.amountPaise` on the `amount` column. `__tests__/money/client-money-fields-match-schema.test.ts` requires each hand-written client type over a money model to name the field the model declares. `scripts/ci/check-money-columns.ts` fails an `Int` field whose name reads as money; its name pattern still lists the bare names of the groups not yet renamed.

## Alternatives not chosen

| Alternative                                       | Why it was rejected                                                                                                                                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep `amount`                                     | The same word names a gateway figure in rupees or paise depending on the vendor; the "₹NaN" and 100-times defects came from exactly this ambiguity.                                                       |
| Suffix `InPaise`                                  | Longer, and the repository already had 90 fields ending `Paise`; two suffixes in one schema would keep the question alive.                                                                                |
| Keep the JSON keys stable (map in the data layer) | It leaves two names for one number for the life of the code, and the mobile repository would read a name the model never declares. The owner chose one name end to end.                                   |
| Rename the column too                             | It needs `ALTER … RENAME` on a database that `dev`, previews and the `prod` deployment share, which breaks running code during the deploy. The data is mock, so the rename waits for the cutover rebuild. |

## Deprecated & Superseded Approaches

- Bare money names (`amount`, `price`, `grossAmount`, `walletBalance` and the rest of the table) are being retired group by group; a bare name in a model that is not yet renamed is on the list above, not a convention to copy.
- The `InPaise` suffix (`trialPriceInPaise`, `minTrialPriceInPaise`) is superseded by `Paise`.
- The hand-written client interfaces that kept `amount` for `Payment` on purpose, and the test that guarded them against an "over-eager rename", were removed with group 1; the guard now requires `amountPaise`.
