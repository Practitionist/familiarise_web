# ADR: The cutover baseline names, part two (the `Payment` and `case` relations)

- **Status**: Accepted. The owner accepted the entries wholesale on 8 December 2026 (`docs/prisma/03-baseline-changes-overview.md`); this record covers AC-J1 and AC-J7 of `docs/prisma/06-baseline-accepted-items.md`. The other AC-J entries have their own records.
- **Date**: 2026-12-11
- **Author**: Platform engineering
- **Related**: `docs/prisma/06-baseline-accepted-items.md` (AC-J); `docs/decisions/2026-12-11-baseline-accepted-names.md`; `docs/api/wire-change-ledger.md` section 6.11; tracker #3265

## Context

Both entries rename a relation field, so the database is untouched: a relation has no column, and a foreign key (`caseId`) keeps its name. They were held back from the first names pull request only because they touch about 190 files between them.

## Decisions

| Entry | Was                                                                                                                                                                                                                                                                                             | Now                                                                                                                                                        |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-J1 | `User.Payment` and `DiscountCode.Payment`, the only two capitalised relation fields                                                                                                                                                                                                             | `payments`                                                                                                                                                 |
| AC-J7 | `supportCase`, the relation to the owning case on the eight models that carry `caseId`: `SupportCaseSubject`, `SupportCaseMessage`, `SupportCaseEvent`, `SupportCaseEvidenceRequest`, `SupportCaseDecision`, `SupportFinancialRecommendation`, `SupportCaseAttachment`, `SupportCaseChatAccess` | `case`. The foreign key stays `caseId`. `ModerationReport.supportCase` points at the case staff opened from a report, not at an owner, and keeps its name. |

### What did not change, and why

- **`prisma.supportCase` and the case row itself.** The model, its delegate and every variable that holds a case keep `supportCase`; only the relation key on the eight child models moved.
- **A helper's own result shape.** `attachmentCaseAccess` returns `{ supportCase, request }`, and the case-creation helpers return `{ supportCase, reused }`. They are return values, not relation keys, so they keep their names.

### Strings the compiler cannot see

The compiler finds a relation key in a typed `include`, `select` or `where`. It does not find the same key in a mock row, in a source-text pin, or in a row type a test declares by hand. The sweep searched `supportCase` and `Payment` as strings in tests and fixtures and fixed each mock row that stands in for a child row (for example the evidence request, decision, attachment and chat-access rows in the support suites, and the user rows the backoffice target resolver reads).

## Deprecated & Superseded Approaches

- **A `@map` or a re-export for the old relation names**: a relation has no column, so there is nothing to map and nothing to alias.
- **Renaming the case model's delegate to match**: `case` is a reserved word in JavaScript, so only the property key takes it; the model stays `SupportCase`.
