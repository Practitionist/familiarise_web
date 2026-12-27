---
title: When Familiarise also approves an organisation's payout
type: reference
audience: engineers and finance operators who change or decide organisation payouts
status: live
last-reviewed: 2026-12-26
---

# When Familiarise also approves an organisation's payout

An organisation approves its own payouts ([organisation payouts](05-org-payouts-and-clawbacks.md#approval-and-states)). This page answers when that is not enough, and what a Familiarise administrator then does.

## The rule

A payout also needs an administrator (`orgPayoutPlatformReview`) when either is true:

- its cash amount plus the organisation's other recent payouts is above ₹50,000 (5,000,000 paise), or
- the payout account changed in the 7 days before it was created, or at any time since.

| Another payout of the same organisation                              | Counts                                           |
| -------------------------------------------------------------------- | ------------------------------------------------ |
| `APPROVED` or `PROCESSING`, or `PENDING` and waiting for Familiarise | Always, however old: the money is still to leave |
| `COMPLETED`                                                          | For 30 days from `processedAt`                   |
| `PENDING` and approved by nobody                                     | No. Once approved, it counts for the next one    |
| `CANCELLED`, `FAILED` or `REVERSED`                                  | No                                               |

The amount is `amountPaise`, the cash sent. The sum (`recentOrgPayoutPaise`) and the two constants in `payout-requirements.ts` hold the rule. Every payout is approved through the organisation's one route, whether a member, the schedule or the back office prepared it, so none skips it.

**Two approvals at once.** The sum is read in the transaction that approves, after a lock per organisation (`lockOrgPayoutApprovals`). The second approval waits for the first to commit, and then counts it. The lock comes before any row lock and only an approval takes it.

**Example.** LearnPro approves ₹30,000 on 3 November. On 10 November ₹25,000 would make ₹55,000, so it waits for Familiarise; ₹20,000 would make exactly ₹50,000 and would not. The ₹30,000 is paid on 4 November, so it stops counting on 4 December.

### Why the limit counts 30 days and not one payout

A member chooses the dates a payout covers, so ₹90,000 could be sent as two payouts of ₹45,000, and neither reached an administrator.

## What the administrator does

The payout stays `PENDING` with `platformApprovalRequiredAt`, and its audit row keeps the reason as `platformReview`. An administrator co-approves at `POST /api/admin/org-payouts/[id]/approve` (step-up, reason, and the word `APPROVE` from ₹10,000). The door refuses the person who approved it for the organisation, and a creator who is a member of that organisation. An administrator who started the batch from the back office may co-approve it, and no second administrator is needed ([admin money doors](../70-operations/02-admin-money-doors.md)).

The organisation's payout page and approve dialog, and the back office's To organisations tab, read the same rule beforehand and say why Familiarise checks the payout. The approval's own answer decides what the member is told at the end, because another approval can land in between.

## Rules and their enforcers

| Rule                                                            | Enforcer                 | Test                                                      |
| --------------------------------------------------------------- | ------------------------ | --------------------------------------------------------- |
| Split payouts add up over 30 days                               | `recentOrgPayoutPaise`   | `__tests__/db/enterprise/org-payout-decisions.db.test.ts` |
| Two approvals at once cannot both stay under                    | `lockOrgPayoutApprovals` | `__tests__/db/enterprise/org-payout-decisions.db.test.ts` |
| The organisation's approver or member-creator never co-approves | `approveOrgPayout`       | `__tests__/payments/org-payout-platform-controls.test.ts` |

## Deprecated & Superseded Approaches

- **Judging each payout alone against ₹50,000** (`orgPayoutNeedsPlatformApproval`). Delete it if you find it.
