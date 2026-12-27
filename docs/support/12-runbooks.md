---
title: Support runbooks
type: how-to
band: domain
audience: sde2
status: live
last-reviewed: 2026-12-27
---

# Support runbooks

This page answers one question: what do I do when support is stuck? Every runbook gives the symptom, how to confirm it, the impact, the fix and how to know it worked.

The SQL only reads. Never change production's database by hand: each fix goes through an audited door or the sweep, so the ops log and the case timeline stay true.

| I see                                                    | Go to                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| An approved refund that never arrived                    | [Stuck or failed support refund](#stuck-or-failed-support-refund)         |
| "Another refund is still owed on this payment"           | [A refund held by another refund](#a-refund-held-by-another-refund)       |
| A class or webinar that will not cancel                  | [A class or webinar will not cancel](#a-class-or-webinar-will-not-cancel) |
| `evidence-purge` in the sweep's errors                   | [Failed evidence purge](#failed-evidence-purge)                           |
| 409 `NOT_JOINED`, or Familiarise Support still in a chat | [Intervention seat stuck](#intervention-seat-stuck)                       |
| A request to preserve a case                             | [Placing or lifting a legal hold](#placing-or-lifting-a-legal-hold)       |
| The sweep failed or must run now                         | [Re-running the support sweep](#re-running-the-support-sweep)             |

## Stuck or failed support refund

**Symptom.** The **Needs you** list on the Refunds page shows "Support case FAM-…: an approved refund of ₹… failed" or "was never sent", or the case shows an approval and the customer has no refund. The row appears 15 minutes after the approval.

**Confirm.**

```sql
SELECT r.id, r."caseId", r."paymentId", r."amountPaise", r."sessionsRemoved",
       r."decidedAt", r."decidedById", f.id AS refund_id, f.status AS refund_status
FROM "SupportFinancialRecommendation" r
LEFT JOIN "Refund" f ON f.id = r."refundId"
WHERE r."isApproved" = true AND (f.id IS NULL OR f.status IN ('FAILED', 'CANCELLED'))
ORDER BY r."decidedAt";

-- A refund sent for it but not linked yet
SELECT id, status FROM "Refund" WHERE "dedupeKey" = 'case-recommendation:<recommendationId>';
```

The approval's ops-log row (`support.refund.review`) also holds `refundId`, `rail` and `refundStatus`.

**Impact.** The case cannot be decided `REFUND_APPROVED` (409 `REFUND_NOT_LIVE`), the approval still counts against the payment's staff cap, and a plan refunded by sessions waits to settle.

**Fix.** Look for the state of the refund first: a live one is never retried or voided.

```mermaid
flowchart TD
  accTitle: What to do with a stuck support refund
  accDescr: Wait for a pending refund, settle a live chargeback first, and otherwise retry a failed or unsent refund as the person who approved it, or void it as an admin if it should not be sent and its plan has not settled. A case decided otherwise takes no retry, so an admin voids and issues the refund.
  A["Approved, no money back"] --> B{"Refund under the key<br/>is PENDING or SUCCEEDED?"}
  B -->|yes| W["Wait: the webhook or<br/>reconcile-refunds settles it"]
  B -->|"no: FAILED, CANCELLED<br/>or none"| C{"Live chargeback<br/>on the payment?"}
  C -->|yes| D["Wait for its outcome,<br/>or void"]
  C -->|no| E{"Should it<br/>still be sent?"}
  E -->|yes| G{"Case decided, and not<br/>REFUND_APPROVED?"}
  G -->|no| R["Decider retries<br/>the approval"]
  G -->|yes| I["Admin: void if allowed,<br/>then Issue refund"]
  E -->|no| P{"Taken off a plan that<br/>has since settled?"}
  P -->|"yes: still owed"| G
  P -->|no| V["Admin voids it"]
```

| Step       | How                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wait       | `reconcile-refunds` runs every 15 minutes. A normal bank refund stays `PENDING` for days                                                                                                                                                                                                                                                                                                                      |
| Retry      | The person who approved it approves again from the case, with a fresh preview. All checks run again, and the timeline gets `RECOMMENDATION_DECIDED` with note `RETRIED`. If the case has since been decided with anything but `REFUND_APPROVED`, the retry answers 409 `CASE_ALREADY_DECIDED`: an admin voids the approval and, if the money is still due, sends it with **Issue refund** on the payment page |
| Void       | An admin, with a reason (`VOID_RECOMMENDATION`). Refused with 409 `NOT_VOIDABLE` within 15 minutes of an unsent approval or of a retry, and for a plan that has settled. Sessions the refund removed go back on the plan. If the decider is not available and the case is undecided, void and recommend again                                                                                                 |
| Chargeback | A live one refuses every support refund (409 `REFUND_BLOCKED_BY_DISPUTE`). Work on it in the disputes console                                                                                                                                                                                                                                                                                                 |

**Verify.** The first query no longer returns the row, the timeline shows a live refund or `RECOMMENDATION_VOIDED`, and the case can be decided. An approval alone does not prove that money moved.

**More.** [Money remedies](05-money-remedies.md#recommendation-to-refund).

## A refund held by another refund

**Symptom.** The **Needs you** list on the Refunds page shows "Payment … (…): Another refund is still owed on this payment; refund the remaining ₹X by hand, then release the hold." The expert's earnings on it may be `HELD`. "The top-up is settled; release its hold" means that only the hold is left.

**What it is.** A door ended a booking while an older refund was already owed on the same payment, so its own ₹X was recorded as a **held top-up** and not sent. Which doors do that, and how later refunds are counted against it, is on [released seats and owed refunds](../finance/30-refunds-disputes/04-released-seats-and-owed-refunds.md#when-another-refund-is-already-owed).

**Confirm.**

```sql
SELECT e."correlationId", e."createdAt", e.context->>'owedPaise' AS owed_paise,
       p."refundOwedKey", p."refundOwedPaise"
FROM "SystemEvent" e
JOIN "Payment" p ON p.id = (e.context->>'paymentId')::uuid
WHERE e.category = 'PAYMENT' AND e."correlationId" LIKE 'owed-already-held:%'
ORDER BY e."createdAt";

SELECT "expertEarningsId", "organizationEarningsId", "releasedAt"
FROM "EarningsHold"
WHERE reason = 'OPERATOR' AND "sourceRef" = '<correlationId>';
```

The list shows a top-up for 180 days, longer while its hold is active. The query also returns older ones, and any without an amount: compare the payment's refunds with what the event's message says was owed.

**Impact.** The buyer is short ₹X until someone refunds it, and the payment's unpaid earnings stay held.

**Fix.**

1. If the row says the refund goes out automatically, or waits for the amount a bank took on a dispute, refund nothing by hand and keep the hold.
2. If later refunds already cover what is owed, go to step 4.
3. Press **Refund it** on the row. The preset is ₹X, or the older refund plus ₹X while that one is still owed, because a hand refund settles the older one first. If the older one is being sent, the refund is refused (409 `OWED_REFUND_IN_FLIGHT`): wait for it.
4. Press **Lift the hold** on the row, with a reason. It releases only this top-up's hold, and is refused while another top-up on the payment is unpaid or a refund or dispute is open. Releasing the earning from the Earnings tab of Payouts leaves this hold in place.

**Verify.** The row leaves the list, and the earnings return to the status they had.

## A class or webinar will not cancel

**Symptom.** A whole-event cancel or refund answers 409.

| Code                   | An operator reads                                                                                                                    | A host reads                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `REFUND_NEEDS_SUPPORT` | "Seat payment … has a refund still owed from another action (…); settle it from Refunds → Needs human, then cancel the class again." | "This class couldn't be cancelled yet: a refund on one of its seats needs our support team …" |
| `REFUND_IN_PROGRESS`   | "Seat payment … has a refund from another action (…) still being sent; wait for it to finish, then cancel the class again. …"        | "… is still being processed. Try again once it completes."                                    |

A moderation ban lists the class under `failures`, with the same line ending "then re-run the ban's bulk cancel".

**Impact.** Nothing was committed. The event, its sessions, seats and payments are as they were, and it is still live. A whole-event cancel must own every seat's refund, so it waits for the older one instead of leaving one seat's refund to nobody.

**Fix.**

1. `REFUND_NEEDS_SUPPORT`: the older refund spent its retries, or a dispute holds it. Press **Refund it** on its row in the **Needs you** list of the Refunds page (the message calls it "Needs human"), or resolve the dispute first.
2. `REFUND_IN_PROGRESS`: the older refund is being sent or retried, for [about five hours](../finance/30-refunds-disputes/01-refunds.md#5-when-a-refund-does-not-finish) at most. Wait. If it fails for good it appears in the same list: settle it there.
3. Cancel again from the same door. For a ban, run its bulk cancel again from the moderation console. A refused class is not retried by itself, and every step is safe to repeat.

**Verify.** The cancel answers 200, and each seat's refund carries the event's own key (`event-cancel:<eventId>:pay:<paymentId>`, or `admin-event-refund:<eventId>:pay:<paymentId>` from the admin whole-event refund).

## Failed evidence purge

**Symptom.** The sweep answers 500 with `evidence-purge case <id>: N file(s) not confirmed deleted`, or `evidence-purge: 2000+ live disputes; purge skipped this run`.

**Confirm.** The first query finds files that are due, the second text that is due; [the purge](08-privacy-and-retention.md#the-evidence-purge) has the full rules.

```sql
-- Files: closed for a year, not on legal hold, with live files.
-- A case reached by a live chargeback, or by an open or recent appeal, is kept on purpose.
SELECT c.id, c."referenceNumber", c."closedAt", a.id AS attachment_id, a."storagePath"
FROM "SupportCase" c
JOIN "SupportCaseAttachment" a ON a."caseId" = c.id AND a."deletedAt" IS NULL
WHERE c."closedAt" <= now() - interval '1 year' AND c."legalHoldAt" IS NULL
ORDER BY c."closedAt";

-- Text: closed for three years, with text or files the purge has not removed. The same cases are kept.
SELECT c.id, c."referenceNumber", c."closedAt"
FROM "SupportCase" c
WHERE c."closedAt" <= now() - interval '3 years' AND c."legalHoldAt" IS NULL
  AND (c.title <> 'Support case'
    OR c.description <> '[deleted after the retention period]'
    OR c."callbackPhone" IS NOT NULL OR c."externalRequesterEmail" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "SupportCaseAttachment" a
      WHERE a."caseId" = c.id AND a."deletedAt" IS NULL)
    OR EXISTS (SELECT 1 FROM "SupportCaseMessage" m
      WHERE m."caseId" = c.id AND m.body <> '[deleted after the retention period]')
    OR EXISTS (SELECT 1 FROM "SupportCaseEvidenceRequest" r
      WHERE r."caseId" = c.id AND (r.prompt <> '[deleted after the retention period]'
        OR r."responseBody" <> '[deleted after the retention period]'))
    OR EXISTS (SELECT 1 FROM "SupportCaseEvent" e
      WHERE e."caseId" = c.id AND e.note IS NOT NULL AND e.kind::text NOT IN (
        'HOLD_APPLIED', 'HOLD_RELEASED', 'RECOMMENDATION_PROPOSED', 'RECOMMENDATION_DECIDED',
        'RECOMMENDATION_VOIDED', 'DECISION_RECORDED', 'LEGAL_HOLD_CHANGED', 'EVIDENCE_PURGED',
        'CHAT_ACCESS_GRANTED', 'CHAT_ACCESS_ENDED', 'CHAT_SUPPORT_MESSAGE', 'CHAT_REVIEW_NOTIFIED')))
ORDER BY c."closedAt";

-- Live chargebacks; 2,000 or more stop the whole arm
SELECT count(*) FROM "Dispute"
WHERE status NOT IN ('WON', 'LOST', 'CHARGE_REFUNDED', 'CLOSED', 'WARNING_CLOSED');
```

**Impact.** The case's content waits for a later run. Other cases are still purged, but the run fails every 30 minutes.

**Fix.**

1. "Not confirmed deleted": look for each path in the private `support-attachments` bucket. The usual cause is a storage outage or a permission error. Nothing was written, so the next run starts the case again once storage answers.
2. If the case must be kept, an admin places a [legal hold](#placing-or-lifting-a-legal-hold), and the purge skips it.
3. "2000+ live disputes": the arm stays off until fewer are live. There is no override.

**Verify.** The case has an `EVIDENCE_PURGED` event (`fromValue` is `FILES` or `TEXT`, `toValue` the number of files) and leaves the query of that stage. The files stage keeps the text, so a case can leave the first query and stay in the second. If the next run still answers 500, read its `errors`: they may name another case or arm.

## Intervention seat stuck

**Symptom.** Posting as Familiarise Support answers 409 `NOT_JOINED`, or Familiarise Support is still in a chat after the case was resolved. The sweep's errors start with `chat-access join`, `leave`, `boundary` or `end`.

**Confirm.**

```sql
SELECT a.id, a."caseId", a."channelType", a."channelId", a."createdAt", a."expiresAt",
       a."streamJoinedAt", a."endedAt", a."endReason", c.status,
       CASE
         WHEN a."endedAt" IS NOT NULL THEN 'leave never completed'
         WHEN a."expiresAt" <= now() OR c.status IN ('RESOLVED', 'CLOSED')
           OR c."deletedAt" IS NOT NULL THEN 'due to end'
         ELSE 'never seated'
       END AS stuck
FROM "SupportCaseChatAccess" a
JOIN "SupportCase" c ON c.id = a."caseId"
WHERE a.kind = 'INTERVENE' AND (
  (a."endedAt" IS NOT NULL AND a."streamJoinedAt" IS NOT NULL AND a."streamLeftAt" IS NULL)
  OR (a."endedAt" IS NULL AND (
    a."streamJoinedAt" IS NULL OR a."expiresAt" <= now()
    OR c.status IN ('RESOLVED', 'CLOSED') OR c."deletedAt" IS NOT NULL)))
ORDER BY a."createdAt";
```

**Impact.** Without a seat, staff cannot speak in the chat, though the parties may already have the "joined" bell. A seat that stays keeps Familiarise Support, and possibly the chat lock, in a chat staff have no more reason to be in.

**Fix.** The [sweep](07-sla-sweep.md#5-chat-access-backstop) retries all of these, up to 10 rows a step, and repeating is safe. Run it now with [the last runbook](#re-running-the-support-sweep), or:

| `stuck`                  | What the sweep does                                                                                                                                                           | What you can do                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `never seated`           | Joins again once the grant is 2 minutes old and posts the join line (`fs-join-<grantId>`). A frozen chat waits until it thaws. A deleted one ends the grant as `CHANNEL_GONE` | If the seat is no longer needed, end the intervention (`END_INTERVENTION`) |
| `leave never completed`  | Posts the leave line (`fs-leave-<grantId>`), removes the member, stamps `streamLeftAt`. If another intervention sits in the chat, it only stamps                              | Wait for the next run                                                      |
| `due to end`             | Ends the grant, then leaves                                                                                                                                                   | Wait for the next run                                                      |
| `boundary` in the errors | Reads the wanted lock from the database and sets or clears it again, on chats where an intervention started or ended in the last hour                                         | Starting or ending an intervention on the chat does the same at once       |

**Support is in the chat but no row matches.** The member was added, its stamp failed, and the grant then ended. The chat job removes it later ([failure modes](06-chat-access-and-intervention.md#failure-modes)). To act sooner, first check that no other intervention holds the seat:

```sql
SELECT id, "caseId" FROM "SupportCaseChatAccess"
WHERE kind = 'INTERVENE' AND "channelType" = '<channelType>' AND "channelId" = '<channelId>'
  AND "endedAt" IS NULL AND "expiresAt" > now();
```

Only if it returns no row, remove `familiarise-support` from that channel in the Stream dashboard.

**The Support user itself is missing in Stream.** The next join creates it again, and the Stream user sync never deletes it.

**Verify.** The first query no longer returns the grant: it is seated, it has left, or it ended as `CHANNEL_GONE`. `familiarise-support` is a member only where a live grant is seated, and the next run has no `chat-access` error for it.

**More.** [Joining, posting and leaving](06-chat-access-and-intervention.md#intervention-join-post-leave).

## Placing or lifting a legal hold

**When.** Counsel or the grievance officer asks to preserve a case's files beyond 1 year, or its text beyond 3, for a dispute, a complaint to an authority or litigation. A live chargeback and an open or recent appeal already block the purge and need no hold.

1. An **admin** opens the case and presses **Keep** beside "Keep everything for a legal reason", then **Place legal hold**. That dialog takes no note. To name the request in a note that survives the purge, place the hold by API: `PATCH /api/support/cases/[caseId]` with `legalHold: true`, a `note` and the case's `expectedUpdatedAt`. Staff get 403 `FORBIDDEN`. A closed case takes it without being reopened.
2. To lift it, send `legalHold: false` with a note. If a stage is already past its period, the next sweep run purges it: check that first.

**Verify.** `legalHoldAt` is set, or empty after lifting.

```sql
SELECT c."referenceNumber", c."closedAt", c."legalHoldAt", e."createdAt", e."toValue", e.note
FROM "SupportCase" c
JOIN "SupportCaseEvent" e ON e."caseId" = c.id AND e.kind = 'LEGAL_HOLD_CHANGED'
WHERE c.id = '<caseId>' ORDER BY e."createdAt";
```

**More.** [Legal hold](08-privacy-and-retention.md#legal-hold).

## Re-running the support sweep

An admin runs it from the All jobs tab of System health, with a reason, a sign-in from the last 15 minutes and the word REFUND, because it can refund a lapsed conduct removal. The other way is the cleanup route with the cron secret:

```bash
curl -X POST -H "Authorization: Bearer $CRON_SECRET" "https://<host>/api/cleanup/support-sla-sweep?limit=20"
```

| Answer | Meaning                                                                                                   |
| ------ | --------------------------------------------------------------------------------------------------------- |
| 200    | Every row succeeded                                                                                       |
| 409    | Another run is going                                                                                      |
| 500    | At least one row failed; the body lists `errors`. The other rows are committed                            |
| 503    | Maintenance is `OFFLINE` or its state cannot be read, or the database was not available to take the lease |

Running it again is safe: each arm is bounded and finishes a row once.

```sql
SELECT id, status, "createdAt", "startedAt" AS last_heartbeat, "endedAt", "durationMs",
       "trigger", "triggeredByUserId", left("errorLog", 300) AS error
FROM "SystemJobExecution" WHERE "jobName" = 'support-sla-sweep'
ORDER BY "startedAt" DESC LIMIT 50;
```

`startedAt` is the last heartbeat, not the start: a live run renews it every 30 seconds. A `RUNNING` row whose heartbeat is more than 90 seconds old has lost its lease, which does not prove a crash. The next run marks it `FAILED` with "Lease expired (stale RUNNING row swept)" and takes over ([the sweep](07-sla-sweep.md#when-it-runs)).

## Where in code

- `lib/backoffice/needs-human.ts`: the Refunds list. `lib/payments/operations/refund-owed.ts`, `top-up-record.ts`: owed refunds and held top-ups.
- `lib/support/case-actions.ts`, `evidence-retention.ts`, `chat-sweep.ts`, `sla-sweep.ts`; `lib/stream/support-intervention.ts`.
- `lib/cron/with-cron-lock.ts`, `lib/cron/cleanup-route.ts`.

## Deprecated & Superseded Approaches

- A checklist here once applied the support schema by hand. A schema change is a migration now ([Prisma](../prisma/README.md)).
- Events recorded before held top-ups carried an amount never reach the Refunds page; the query above finds them.
