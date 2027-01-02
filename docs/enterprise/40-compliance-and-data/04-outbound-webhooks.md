---
title: Outbound webhooks
type: reference
band: 40-compliance-and-data
audience: engineers changing webhook delivery, and integrators receiving events
status: live
last-reviewed: 2026-12-24
---

# Outbound webhooks

What do we send to an organisation's own systems, how does a receiver verify it, and how does a delivery end? An organisation registers an HTTPS endpoint and picks events. Each matching change writes a delivery row, and a job sends it.

These are **outbound** webhooks (`WebhookOutbox`). Events the payment gateway sends to us are a different table and a different page ([capture confirmation and webhooks](../../finance/10-money-in/02-capture-confirmation-and-webhooks.md)).

## 1. The events

The list is closed (`OUTBOUND_WEBHOOK_EVENTS`, `lib/enterprise/outbound-webhooks/event-types.ts`). Renaming an event, or changing its shape, breaks every receiver.

| Event              | Sent when                                                                                                                  | `data` fields                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `member.added`     | An invitation is accepted, SSO auto-join adds someone, or a suspended member is reactivated                                | `orgMembershipId`, `userId`, `role`, `persona`, `source`, and `invitationId` or `previousStatus`                                                                             |
| `member.removed`   | A member is removed or leaves, is suspended, or their account is erased                                                    | `orgMembershipId`, `userId`, `role`, `persona`, `previousStatus`, `reason`. Erasure sends `pseudonymousId` and no `userId`                                                   |
| `invoice.issued`   | The back office, the subscription job or the accrual rollup issues an invoice                                              | `invoiceId`, `invoiceNumber`, `totalPaise`, `creditPaise` (paid by credit of earlier invoices), `amountDuePaise`, `currency`, `dueDate`, `purchaseOrderId`, `contractId`     |
| `invoice.paid`     | An invoice is settled, by a captured payment, a recorded bank transfer, credit of earlier invoices or its own credit notes | `invoiceId`, `invoiceNumber`, `paidPaise` (money received; 0 when credit or credit notes settled it), `creditPaise`, `creditNotePaise`, `currency`, `paymentId`, `settledAt` |
| `payout.completed` | An organisation payout completes                                                                                           | `payoutId`, `totalPaise` (net), `currency`, `payoutReference`, `settledAt`                                                                                                   |
| `payout.failed`    | A payout fails, is cancelled at the gateway or is reversed by the bank                                                     | `payoutId`, `reason`, `lastError`                                                                                                                                            |
| `contract.signed`  | A contract is created `ACTIVE`, moved to `ACTIVE`, superseded or auto-renewed                                              | `contractId`, `billingAccountId`, `status`, `signedAt`, `effectiveFrom`, `effectiveTo`, `supersededContractId`, `reason`                                                     |
| `program.assigned` | A seat is assigned, or a programme is superseded and its seats move across                                                 | `assignmentId`, `programId`, `orgMembershipId`, `userId`; the period for a new seat, `source: program_supersede` for a moved one                                             |

- **Nothing else sends.** A role change sends nothing, and neither does the roll of a seat to its next period.
- **Rows commit with the change.** `dispatchWebhookEvent` runs inside the emitter's transaction, so a change that rolls back sends nothing.
- **Only an `ACTIVE` endpoint collects events.** While one is paused or disabled, nothing is queued for it and nothing is replayed later.

## 2. Who may manage endpoints

| Action under `/api/organizations/[orgId]/webhooks`                   | Key                     | Roles                    |
| -------------------------------------------------------------------- | ----------------------- | ------------------------ |
| List, read, see deliveries, create, edit, pause or resume, redeliver | `integrations.manage`   | `OWNER`, `BILLING_ADMIN` |
| Rotate the secret                                                    | `webhooks.rotateSecret` | `OWNER`                  |
| Delete the endpoint (its delivery rows go with it)                   | `webhooks.delete`       | `OWNER`                  |

**Member data is the owner's.** `member.added`, `member.removed` and `program.assigned` need `webhooks.subscribe.memberEvents` (`OWNER`). Without it you cannot subscribe to them, or edit an endpoint that carries them, because a changed URL would send member data somewhere else (403 `WEBHOOK_MEMBER_EVENTS_OWNER_ONLY`). Their delivery rows are hidden from the list, and redelivering one answers 404.

Writes need an `ACTIVE` organisation. Create, edit, rotate and redeliver share one limit of 5 a minute for each organisation (`orgWebhookLimiter`).

## 3. The endpoint URL

The URL is chosen by a stranger to our network, so `lib/enterprise/outbound-webhooks/ssrf-guard.ts` checks it at create, at edit and again at every send. Anything it cannot resolve or classify is refused.

- It must be `https://`, on port 443, with no user name or password in it.
- `localhost`, the cloud metadata names and any `.localhost` or `.internal` host are refused.
- Every address the name resolves to must be public, IPv4 and IPv6.
- At send time the connection goes to the address just checked, so a name cannot be repointed between the check and the call.
- Redirects are not followed.

## 4. What a receiver gets

A `POST` with `Content-Type: application/json`, `User-Agent: Familiarise-Webhooks/1.0` and these headers:

```
X-Familiarise-Signature: t=<unix-seconds>,v1=<sha256-hex>
X-Familiarise-Delivery-Id: <delivery id>
X-Familiarise-Event: <event type>
```

```json
{
  "id": "<delivery id>",
  "type": "invoice.issued",
  "createdAt": "2027-01-18T04:30:00.000Z",
  "data": {}
}
```

- **Deduplicate on `id`.** It is the same on every retry, and on a manual redelivery.
- **Answer 2xx within 4.5 seconds.** Do the work afterwards.
- **Do not rely on order.** Deliveries run in parallel and retries arrive late.
- **Verify the signature** over `<t>.<raw body>` with the endpoint secret, and refuse a `t` more than 5 minutes from your clock. Each attempt is signed afresh, so a retry never falls outside it.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret: string, body: string, header: string): boolean {
  const parts = header.split(",");
  const t = parts.find((p) => p.startsWith("t="))?.slice(2);
  // Check EVERY v1= entry: during a secret rotation there are two.
  const sigs = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${body}`).digest();
  return sigs.some((sig) => {
    const got = Buffer.from(sig, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
```

The secret is 32 random bytes in hex. It is returned once, when the endpoint is created or rotated, and every later read shows `[redacted]`.

## 5. A delivery

The job `drain-webhook-outbox` runs every 15 minutes, takes up to 50 due rows and sends them five at a time. Look for the three ways an attempt can end.

```mermaid
sequenceDiagram
  accTitle: One webhook delivery attempt
  accDescr: The job claims a due row, signs and posts it. A 2xx ends it as sent, a permanent 4xx as failed, and anything else is retried until the fifth attempt, which dead-letters it. Too many failures disable the endpoint.
  participant J as drain-webhook-outbox
  participant D as Postgres
  participant R as Receiver
  J->>D: claim the due row (IN_FLIGHT)
  Note over J,D: a lost claim means another run has it
  J->>R: check the URL, sign, POST
  alt 2xx
    R-->>J: 200
    J->>D: SENT, endpoint failure count 0
  else 4xx, but not 408 or 429
    R-->>J: 400, 404, 410
    J->>D: FAILED, failure count +1
  else 5xx, 408, 429, redirect, timeout or refused URL
    R-->>J: 503, or no answer
    alt attempts under 5
      J->>D: RETRY with nextRetryAt
    else fifth attempt
      J->>D: DEAD_LETTER, failure count +1
    end
  end
  J->>D: at 25 failures, endpoint DISABLED
```

| Ending        | What is written                                                 | What recovers it            |
| ------------- | --------------------------------------------------------------- | --------------------------- |
| `SENT`        | Delivery time and status code. No audit row                     | Nothing to do               |
| `FAILED`      | An audit row `WEBHOOK_DELIVERY_FAILED`                          | Fix the receiver, redeliver |
| `RETRY`       | The next time: 1 min, 5 min, 30 min, then 2 h later, each ±15 % | The next due run            |
| `DEAD_LETTER` | An audit row, and one Sentry warning for the run's dead letters | Redeliver                   |
| Auto-disable  | A `WEBHOOK` warning in system events and an audit row           | Resume the endpoint by hand |

- **Auto-disable** happens after 25 consecutive terminal failures (`ENDPOINT_AUTO_DISABLE_FAILURES`). Any success resets the count, and so does resuming.
- **A row whose endpoint is not `ACTIVE`** when the job reaches it is marked `FAILED` without being sent.
- **A crashed run** leaves a row `IN_FLIGHT`. After 10 minutes another run takes it back, so a receiver can see it twice.

**Example.** Wipro's HR system answers 503 to everything. A `member.added` is queued on Monday 18 January 2027 at 10:00 IST.

| Run (IST)   | Attempt | Result                   |
| ----------- | ------- | ------------------------ |
| 10:00       | 1       | `RETRY`, due about 10:01 |
| 10:15       | 2       | `RETRY`, due about 10:20 |
| 10:30       | 3       | `RETRY`, due about 11:00 |
| about 11:00 | 4       | `RETRY`, due about 13:00 |
| about 13:00 | 5       | `DEAD_LETTER`            |

At least 2 hours 36 minutes pass between the first and last attempt. Had the receiver answered 410 at 10:00, the row would have been `FAILED` at once.

## 6. States

Look for which endings a person can reopen. All three can.

```mermaid
stateDiagram-v2
  accTitle: WebhookOutbox states
  accDescr: A delivery starts pending, is claimed in flight and ends sent, failed or dead-lettered, possibly passing through retry. A redelivery returns a settled row to pending.
  [*] --> PENDING: dispatchWebhookEvent
  PENDING --> IN_FLIGHT: claim
  IN_FLIGHT --> SENT: 2xx
  IN_FLIGHT --> FAILED: permanent 4xx
  IN_FLIGHT --> RETRY: transient, under 5
  IN_FLIGHT --> DEAD_LETTER: fifth attempt
  RETRY --> IN_FLIGHT: due
  PENDING --> FAILED: endpoint not ACTIVE
  RETRY --> FAILED: endpoint not ACTIVE
  SENT --> PENDING: redeliver
  FAILED --> PENDING: redeliver
  DEAD_LETTER --> PENDING: redeliver
```

The statuses are the shared `OutboxStatus` (`lib/outbox/status.ts`). The check constraint `outbound_webhook_retry_has_due_time` refuses a `RETRY` row without `nextRetryAt`. A redelivery resets the attempt count, keeps the stored body and needs an `ACTIVE` endpoint (409 otherwise). A row already queued or in flight is refused (409). `archive-webhook-events` deletes settled rows older than 30 days, once a week.

## 7. Secret rotation

Look for the 24 hours in which both secrets verify.

```mermaid
sequenceDiagram
  accTitle: Rotating an endpoint secret
  accDescr: The owner rotates. For 24 hours each delivery carries a signature from the new and the previous secret, then only the new one.
  actor O as Owner
  participant A as rotate-secret
  participant J as Delivery job
  participant R as Receiver
  O->>A: rotate
  A-->>O: new secret, shown once
  Note over J,R: for 24 hours
  J->>R: t, v1 new, v1 previous
  R-->>J: 200 with either secret
  Note over J,R: after 24 hours
  J->>R: t, v1 new
```

A second rotation inside the window replaces the previous secret, so the oldest one stops verifying at once.

## 8. Watching it

A backlog of more than 200 due deliveries writes a `WEBHOOK` warning in [system events](../50-operations/04-system-events.md). The other signals are on [organisation monitoring](../50-operations/03-monitoring.md). To test a receiver, point an endpoint at a public request inspector (a local address is refused), make a change that sends an event, then wait for the next run or call `POST /api/cleanup/drain-webhook-outbox` with the `CRON_SECRET` bearer.

## 9. Decisions

### Why the change only writes a row

**Enforced by** `dispatchWebhookEvent()`, which makes no HTTP call.

A slow receiver must not slow an owner's click or hold a money transaction open, and a receiver's refusal cannot undo a member who has already joined. The row is the queue. Why there is no broker is decided with the other [outboxes](../../jobs/05-outboxes-and-owed-work.md#why-no-message-broker).

| Considered                     | Why not                                             |
| ------------------------------ | --------------------------------------------------- |
| Call the receiver in the route | Its latency and failures become ours                |
| A hosted queue                 | Another service to run, and the outbox stays needed |

**Example.** Issuing Wipro's invoice returns at once even if its endpoint is down all day.

### Why a rotated secret keeps working for 24 hours

**Enforced by** `WEBHOOK_ROTATION_GRACE_MS` in `signing.ts`, read by the delivery job.

A receiver cannot change its secret at the same instant we do. Signing with both lets it adopt the new one at its own pace, as other webhook senders do. The cost is that rotating does not cut off a leaked secret until the day is over.

| Considered                           | Why not                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------- |
| Switch at once                       | Every delivery fails until the receiver redeploys, so nobody would rotate |
| A new endpoint URL for each secret   | The receiver changes a URL, and there is still an overlap                 |
| Sign with both for weeks, or forever | Rotating a leaked secret would never close the exposure                   |

**Example.** Wipro rotates on Monday at 11:00 IST and deploys the new secret at 17:00. Nothing is dropped. After Tuesday 11:00 only the new secret verifies.

**Look again when** an incident needs a secret revoked at once, or a day proves too short for receivers to redeploy.

## Where in code

- `lib/enterprise/outbound-webhooks/`: `event-types.ts`, `dispatch.ts`, `worker.ts`, `signing.ts`, `ssrf-guard.ts`.
- Routes: `app/api/organizations/[orgId]/webhooks/`.
- Jobs: `scripts/cleanup/dispatch-outbound-webhooks.ts`, `scripts/cleanup/archive-webhook-events.ts`.
- Tests: `__tests__/enterprise/webhooks/dispatch.test.ts`.

## Deprecated & Superseded Approaches

- The webhook table once had its own `DeliveryStatus` with `SUCCESS`. A delivered row is `SENT` ([why one `OutboxStatus`](../../jobs/05-outboxes-and-owed-work.md#why-one-outboxstatus)).
- The replay window was once 9 hours, on the wrong idea that a retry reused the first signature.
- An 8-hour retry slot was described but never reached; the ladder ends at 2 hours.
