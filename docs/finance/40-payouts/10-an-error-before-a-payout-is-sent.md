---
title: An error before a payout is sent
type: reference
audience: engineers and operators who change or run payouts
status: live
last-reviewed: 2026-12-28
---

# An error before a payout is sent

Between its claim and its request to RazorpayX a payout reads tax facts, writes its net amount and marks its start. The database can drop a connection in any of those steps. Nothing has been sent then and nothing is wrong with the payout, so the error does not fail it.

| What stops the send                                                                                                                            | Expert payout                                                                                     | Organisation payout                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| A refusal the send decides: a non-resident expert, an account that can no longer be paid, earnings that no longer cover it, no RazorpayX setup | `FAILED`, earnings back to `READY`, the expert told                                               | `FAILED`, earnings back to `READY`, the organisation told           |
| Any other error before the request                                                                                                             | Back to `APPROVED` with its approval and earnings; the next run sends it                          | Stays `PROCESSING` with its earnings; the stuck-payout job sends it |
| An error once the request may have left                                                                                                        | [The outcome is unknown](07-failed-and-lost-payouts.md#a-lost-answer-send-again-in-place-or-park) | The same                                                            |

On the expert rail a refusal is an `UnsentPayoutRefusal`; every other error before `createPayout` reaches `releaseUnsentClaim` (`payout-service.ts`).

**Example.** A ₹4,000.00 payout is approved on Tuesday, and the connection drops during the hourly run while the TDS plan is read. The payout is `APPROVED` again, the expert is told nothing, and the next run sends the ₹4,000.00 once, with no second approval.

## Why it cannot be sent twice

- The release is one conditional update. It matches only the claim this run made (`dailyCapAdmittedAt`), with no gateway id and the start mark this run knows of: none before the mark is written, or the time it wrote. So it never undoes another run's claim or a payout whose request may have left.
- If the start mark committed but its reply was lost, the release matches nothing. The payout stays `PROCESSING`, and the stuck-payout job asks RazorpayX before it sends again.
- Every send of one payout carries the same idempotency key.
- If the release cannot be written either, the payout stays claimed for the stuck-payout job. A payout found claimed and never staged for the third time is still [failed](07-failed-and-lost-payouts.md#retry-in-place).

## What a run reports

Each key is one report per run, naming the payouts it touched.

| Report key              | Meaning                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `payout.not-prepared`   | An error before an expert payout's request; nothing was sent                         |
| `payout.release-failed` | That payout could not be released either, so the stuck-payout job takes it           |
| `org-payout.send-error` | An error at an organisation payout's send; it stays claimed for the stuck-payout job |

The pins are in `__tests__/db/booking/payout-approval-gates.db.test.ts`, under "a database error before the gateway call".
