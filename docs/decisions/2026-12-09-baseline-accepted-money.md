# ADR: The cutover baseline's refund seat column and basis-point discount codes

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`). This record covers AC-B1 and AC-D2 of `docs/prisma/06-baseline-accepted-items.md` as they were built, and the choices the build had to make.
- **Date**: 2026-12-09
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md`; `docs/api/wire-change-ledger.md` section 6.10; `docs/decisions/2026-11-21-refund-idempotency-key-binding.md`; tracker #3265

## Context

Two money facts were stored in a form that their readers had to interpret:

- **A refund's seat decision** lived inside `Refund.metadata`, a JSON bag that four Zod schemas and two `as` casts read.
- **A discount code's value** was one `Int`. It meant whole percent or paise, depending on `discountType`.

The database is rebuilt at the cutover, so neither carries a backfill.

## Decisions

### B1: `Refund.endsSeat Boolean?`

**The column.**

- `settleRefundSeatTx` (`lib/payments/operations/refund-seat.ts`) reads the column first. When it is set, the stored decision is answered as is: nothing is recomputed and nothing is applied again.
- Otherwise it decides from the stored `seatIntent` and writes `data: { endsSeat }`, keeping its compare-and-set on `status: SUCCEEDED` in the Serializable transaction that settled the refund.
- The credits rail has no balance to decide from, so it records its own answer in the same transaction. A whole restoration creates its row with `endsSeat: true`. A staged return of session credits writes whether it returned the last credit, on its own `SUCCEEDED` and undecided row.
- `findDedupedRefund` answers a replay from the column.
- `null` means "not decided": a `PENDING` row, or a refund that no booking door asked for.

**One schema for the rest of `metadata`.** `refundMetadataSchema` in `schemas/refund-metadata.ts` declares every key a refund row carries:

- the initiator, the source and the reservation id;
- the seat intent;
- the hand-refund settlement and its restore flags;
- the paid top-ups;
- the restored credit.

It passes unknown gateway keys through. Each reader `pick`s the keys it reads, so a malformed key never hides another, and none of them declares a shape of its own:

| Reader                                                                                | What it picks                        |
| ------------------------------------------------------------------------------------- | ------------------------------------ |
| The seat intent                                                                       | `seatIntent`                         |
| `FAILED_HAND_REFUND`                                                                  | the settlement and the restore flags |
| The top-up record, which the class ledger, refund purpose and top-up attribution read | `settledOwed` and `paysTopUps`       |
| The needs-human top-up reader and the refund doors                                    | `settledOwed`                        |
| `isPartialCreditReturn`                                                               | `source`                             |
| `refundInitiatedByBuyer`                                                              | `initiatedByUserId`                  |
| The credit return's `restoredOn`                                                      | `restoredPaise`                      |

`seatIntentSchema`, `handSettledOwedSchema` and `paidTopUpSchema` moved to that file with it; no re-export is kept.

**The casts.** `refundMetadataObject` replaces the two `as` casts in `refundPayment`'s metadata merge, and the same casts in `reconcile-pending-refunds`.

### D2: `DiscountCode.percentBps Int?` and `amountPaise BigInt?`

**The CHECK.** The sidecar CHECK `discount_code_value_matches_type` holds exactly one of the two:

- a `PERCENTAGE` code has `percentBps` from 1 to 10,000 and no paise;
- a `FIXED_AMOUNT` code has positive `amountPaise` and no basis points.

**The unit.** A 21 percent code is `percentBps = 2100`, the unit `ReferralProgramConfig.discountBps` already uses. A ₹10,000 (1,000,000 paise) booking with it prices at ₹7,900 (790,000 paise), exactly as before.

**The pricing code.**

- `computeDiscountPaise` prorates over 10,000.
- `isWellFormedDiscount` is the one shape check. It serves the checkout pricing and the preview route, which used to repeat a 1–100 percent test of its own.

**The allowlist.** `scripts/ci/check-money-columns.ts` allowlists nothing.

**The wire.** No alias is kept, which is the pre-launch rule.

- `POST /api/payments/discounts/validate` answers `percentBps` and `amountPaise` in place of `discountValue`.
- The learner's payment detail carries `discount.percentBps` and `discount.amountPaise` in place of `value`.
- The admin payment detail's `discountCode` carries the same two keys.

## Choices the build made

| Choice                                               | Made                         | Rejected alternative                                                                                          |
| ---------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Where the seat decision is answered from on a replay | The column only              | Reading `metadata.endsSeat` as a fallback, which would be a dual-read for rows that the reseed does not carry |
| How readers share `refundMetadataSchema`             | Each reader `pick`s its keys | One whole-object parse, where a malformed gateway key would hide the seat intent                              |
| A ₹0 fixed code                                      | Refused by the CHECK         | Allowed. A code that takes nothing is a disabled code.                                                        |

## Deprecated & Superseded Approaches

- **`Refund.metadata.endsSeat`.** The decision is a column, so it can be read, indexed and asserted without parsing a bag.
- **Per-file Zod schemas for refund metadata, and `as` casts.** One schema declares the keys; the readers pick from it.
- **`DiscountCode.discountValue`, whole percent or paise by type.** Two columns, each in one unit, and a CHECK that only one is set.
