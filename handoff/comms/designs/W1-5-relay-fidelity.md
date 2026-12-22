# W1-5 Relay fidelity: design (read-only, from `origin/dev` at `3ad501fa7`)

I wrote no files. The whole document is below; please save it to `/tmp/claude-0/s/560398072242/scratchpad/designs/W1-5-relay-fidelity.md`.

---

## 15-line summary

1. **Quota-aware retry is the most urgent real gap (P1 before launch).** When Resend refuses for daily or monthly quota, the relay treats it like any other failure (`jobs/email/retry-failed-emails.ts:422-464`). Required mail is dead after about 10.5 hours. The free plan's daily quota resets at 00:00 UTC (live account: Free plan, 1/100 today, 13/3000 this month). Once dead, admin replay is refused after 23 hours (`replay-policy.ts:63`), even though Resend never accepted the message.
2. **"Store and replay the exact request" is real (P2).** The outbox row keeps no headers (`deliver.ts:50-52`, `:281-293`), and the relay rebuilds List-Unsubscribe by regex (`unsubscribe.ts:151-185`). A newsletter welcome is sent inline with no headers, but its relay retry gets them (`index.ts:489-502` against `unsubscribe.ts:179-180`). That is a different body under the same key: Resend answers `invalid_idempotent_request`, which `classify.ts:12` calls terminal, so mail that went out is marked dead and paged. `docs/email/README.md:275` already says the fix waits for "the relay stores the exact request".
3. **The environment tag is a real gap (P2).** No `tags` are sent anywhere. There is one API key and one webhook, on the production URL (read live from Resend), so production ingests dev and preview events.
4. **"One Sentry report per fan-out" is partly fixed already (P3).** The relay already aggregates per run (`retry-failed-emails.ts:482-493`). The inline path still calls `Sentry.captureException` once per row (`deliver.ts:153` via `attempt()` in `attemptStaged`, `send-to-recipients.ts:285-293`). In practice that is limited by the `beforeSend` throttle (`sentry.shared.config.ts:105`, one per key per hour per process), but it still breaks the root `AGENTS.md` §4.2 rule.
5. **The organisation invitation is not yet a credential.** `ORG_INVITATION` stores the live token URL in `htmlBody`, and the relay and admin replay can resend it (`lib/enterprise/invitations.ts:172-185`, `classify.ts:43-47`).
6. **Already fixed (no work):** row-scoped idempotency keys, CAS settles, the 23-hour window, credential redaction and one retry for codes and reset links, per-run relay alert aggregation, and the 60-second inline grace before the relay picks a row up.
7. **Schema:** one expand-only migration, two nullable JSONB columns on `EmailOutbox` (`headers`, `tags`). No backfill, no contract step, no index.
8. **Rules for the quota fix:**
   - A quota refusal consumes no attempt.
   - The row is deferred to the reset (daily) or by 1 hour (monthly).
   - The run stops sending, and every due row is deferred in one statement.
   - The 23-hour anchor is cleared when the refused call was the row's first.
   - There is one report per run.
9. **Rule for the exact request:** the relay sends exactly the stored fields and derives nothing. `reconstructUnsubscribeHeaders` is deleted.
10. **Rule for the environment tag:** every message carries `env` and `email_type` tags, stored on the row. The webhook ignores an `email.*` event whose `env` tag differs from its own environment.
11. **Organisation invitation:**
   - It joins `CREDENTIAL_EMAIL_TYPES`.
   - Managers see a generic delivery state and a "Send again" action.
   - The bulk-import send loop gets a deadline.
12. **Who can do what:** only the platform admin (`compliance.manage`) sees or replays outbox rows. Organisation OWNER and MAINTAINER (`invitations.manage`) see only their own invitations' generic delivery state. Nobody gains access to message bodies.
13. **PR split:** four PRs, each 10 to 25 files, merge order quota → exact request → environment tag → invitation. All but the documentation of the plan touch state or access, so they need the stronger builder. They overlap with #3603 in `retry-failed-emails.ts`, `deliver.ts` and the relay test.
14. **Owner questions:** four, listed at the end. The most important is bulk-import invitations that do not fit in one function run.
15. **Cannot verify from here:** whether Resend caches a 429 response under the idempotency key; whether Resend compares headers or tags for `invalid_idempotent_request`; the live shape of webhook `data.tags` (the documentation says an object map).

---

## 1. Today, from code

Each statement is marked **[code]** (with `path:line`), **[vendor]** or **[web]** (with URL), **[live]** (read-only Resend MCP) or **[proposal]**.

### 1.1 Path of a message

1. **Render.** The sender renders React Email to `{from,to,subject,html,text,replyTo?,headers?,deliveryPolicy?}` (`RenderedEmail`, `lib/email/deliver.ts:43-55`). There are two styles:
   - Direct senders go through `send()` → `deliver()` (`lib/email/index.ts:86-95`).
   - Fan-out senders use `prepareRecipientEmails` → `stagePreparedEmails`/`stageScreenedEmails` inside the business transaction → `attemptStaged` after commit (`lib/email/send-to-recipients.ts:131-293`), usually through `flushNotificationsAfter` (`lib/novu/stage-then-attempt.ts:59-111`). **[code]**
2. **Cap.** `deliver()` drops mail that a stranger can aim at an address once it is over its per-recipient daily cap, before staging (`deliver.ts:743-745`). **[code]**
3. **Stage.** `stage()` writes one `EmailOutbox` row (`deliver.ts:206-238`, data from `stagedRowData` `:270-294`):
   - `status` is `PENDING`, or `DEAD_LETTER` with `lastError = HELD_PRE_LAUNCH` or `suppressed:<reason>`.
   - `nextRetryAt = now + 60 s` (`:290`).
   - Inside a caller's `tx` a failure propagates; outside one it is reported and `null` is returned (`:225-237`). **[code]**
4. **Attempt.** `attempt()` runs these steps in order (`deliver.ts:628-725`):
   - Suppressed or held short-circuit (`:636-655`).
   - Policy and suppression recheck (`:657`).
   - `stampFirstAttempt` (`:665-667`).
   - `sendWithRetry` (`:669-676`).
   - Settle, where the outcome is one of:
     - `SENT` with `resendId` (`:688-695`);
     - terminal → `DEAD_LETTER` (`:716-722`);
     - transient → `lastError` only, still `PENDING`;
     - timeout → untouched (`:698-705`);
     - credential that may have been sent → `DEAD_LETTER review:delivery_unconfirmed` (`:679-681`, `:605-617`). **[code]**
5. **Relay.** `drain-email-outbox` runs every 15 minutes at :05, 20 rows, 20 s timeout (`lib/cron/schedule.ts` `TARGET_EVERY_MINUTES`/`TARGET_OFFSET_MINUTES`/`TARGET_LIMITS`/`TARGET_TIMEOUTS_MS`). It is registered at `lib/cron/cleanup-registry.ts:2479-2518`, implemented by `retryFailedEmails` under `withCronLock` (`jobs/email/retry-failed-emails.ts:752-762`), and picks due rows by `nextRetryAt ASC NULLS FIRST` (`:280-284`). **[code]**
6. **Webhook.** `POST /api/webhooks/resend` verifies Svix, then writes `EmailEvent` plus suppression and newsletter effects in one transaction (`app/api/webhooks/resend/route.ts:163-245`). **[code]**
7. **Retention.** `SENT` bodies are scrubbed at 7 days; `SENT` rows are deleted at 30 days and `DEAD_LETTER` rows at 90 days (`scripts/cleanup/prune-system-job-executions.ts:10-12, 193-207, 229-242`). **[code]**

### 1.2 `EmailOutbox` statuses and transitions

The status enum is `OutboxStatus` (`prisma/schema.prisma:8626-`). `EmailOutbox` uses `PENDING`, `RETRY`, `SENT` and `DEAD_LETTER` (never `IN_FLIGHT`). Every transition except the admin requeue is a CAS on `status IN (PENDING, RETRY)` (`UNSETTLED`, `lib/retry/provider-window.ts:7-9`; writers `deliver.ts:410-423`, `retry-failed-emails.ts:186-196`). The admin requeue is a CAS on `(status = DEAD_LETTER, updatedAt)` (`app/api/admin/failed-emails/route.ts:171-177`). The database's only guard is `CHECK (status <> 'RETRY' OR nextRetryAt IS NOT NULL)` (`prisma/migrations/0_baseline_11_platform_guards/migration.sql:95-97`). The relay has no row lease; the cron lock is its mutual exclusion (`retry-failed-emails.ts:749-751`). **[code]**

| From | To | Who / condition | Cite |
|---|---|---|---|
| (new) | PENDING | `stage()` allowed recipient | `deliver.ts:289` |
| (new) | DEAD_LETTER | held pre-launch / suppressed at stage; render failure (`review:render_failed`) | `deliver.ts:276-289`, `:374-395` |
| (new) | PENDING (retry-now) | `recordFailedEmail` (send failed with no staged row) | `deliver.ts:166-197` |
| PENDING | SENT | inline success | `deliver.ts:688-695` |
| PENDING | DEAD_LETTER | inline terminal error; recheck refusal; credential unconfirmed | `deliver.ts:716-722`, `:463-468`, `:612-615` |
| PENDING/RETRY | SENT | relay success, or the row already has `resendId`/`sentAt` | `retry-failed-emails.ts:407-419`, `:294-305` |
| PENDING/RETRY | DEAD_LETTER | relay: held; credential ("not replayed"); 23-hour window (`review:provider_acceptance_unknown`); policy/suppression/reminder superseded; terminal; attempts ≥ 5 | `:307-344`, `:361-371`, `:445-454` |
| PENDING/RETRY | RETRY | relay transient failure, `attempts+1`, backoff 5 m/30 m/2 h/8 h | `:455-464`, `lib/retry/backoff.ts:8-22` |
| DEAD_LETTER | PENDING | admin replay (`email.retry` ops action, `compliance.manage`), `attempts=0`, refused by `emailReplayRefusal` | `app/api/admin/failed-emails/route.ts:98-196`, `lib/email/replay-policy.ts:43-65` |
| any | (deleted) | erasure redacts; retention prune | `lib/compliance/erasure/mail-footprint.ts:81-108`, prune file above |

### 1.3 What a row stores, and what the relay sends

- **Stored** (`deliver.ts:281-293`; model `schema.prisma:8330-8364`): `recipient`, `fromAddress`, `replyTo` (after `withReplyTo` defaults it to support, `:127-129`), `subject`, `htmlBody`, `textBody`, `emailType`, `deliveryUserId`, `deliveryCategory`, `entityRef`, `firstAttemptAt`, `resendId`. **[code]**
- **Not stored:** `headers` (`deliver.ts:50-52` says so: "Sent inline only: the row does not persist them") and `tags`, because no sender sets any. There are no Resend `tags` in `lib/email/**` or `jobs/email/**`. **[code]**
- **Sent by the relay** (`retry-failed-emails.ts:378-397`): `from: row.fromAddress ?? DEFAULT_FROM_ADDRESS`, `to`, `subject`, `html`, `text`, `replyTo`, and `headers: reconstructUnsubscribeHeaders(row)`. That function:
  - parses the body for a signed lifecycle unsubscribe link and re-verifies it with the current secret (`lib/email/unsubscribe.ts:151-176`);
  - or, for any body containing `/api/newsletter/unsubscribe`, builds a new URL with the relaying deploy's `getAppUrl()` (`:178-182`). **[code]**
- **Key order is not a concern.** The SDK (resend 6.35.0) rebuilds the wire body in a fixed key order (`node_modules/resend/dist/index.mjs:228-247`), so only values can differ between the inline send and the relay. **[code]**

### 1.4 Quota and rate-limit classification

- **Inline credential send.** `retryWaitMs` retries a 429 except `daily_quota_exceeded`/`monthly_quota_exceeded` (`deliver.ts:476-479`, `:495-512`). **[code]**
- **Inline non-credential send.** It throws, `reportSendFailure` reports a warning (quota is not in `TERMINAL_PATTERNS`, `classify.ts:3-15`), and the row stays `PENDING` with `lastError` (`deliver.ts:707-723`). **[code]**
- **Relay.** Quota is not terminal, so the row goes `RETRY` with `attempts+1` (`retry-failed-emails.ts:422-464`). After the 5th failure it is `DEAD_LETTER` (`MAX_ATTEMPTS = 5`, `:99`). Roughly 5 m + 30 m + 2 h + 8 h plus the 15-minute cadence ≈ 10.5–11 h. **[code]**
- **The rest of the run.** Every remaining due row in the run is still tried and burns a request and an attempt; there is no circuit. A `rate_limit_exceeded` also burns an attempt, and `retry-after` is ignored in the relay. **[code]**
- **Replay is then refused.** `firstAttemptAt` is stamped before every call (`:355`), so after 23 hours `emailReplayRefusal` answers `provider_review` (`replay-policy.ts:63`; window `provider-window.ts:2,15-23`). A row that only ever got a quota refusal can never be replayed. **[code]**
- **Vendor facts:**
  - 429 `daily_quota_exceeded` and `monthly_quota_exceeded`.
  - The Free plan's daily quota resets at midnight UTC.
  - The rate limit is 10 requests per second per team, shared across keys, with `retry-after` and `ratelimit-*` headers.
  - `x-resend-daily-quota` and `x-resend-monthly-quota` headers.
  - Sources: https://resend.com/docs/api-reference/rate-limit and https://resend.com/docs/api-reference/errors. **[vendor]**
- **Plans:** Free 3,000 a month and 100 a day; Pro 50,000 or 100,000 a month with no daily limit (https://resend.com/pricing). **[vendor]**
- **Live account:** Free plan, daily 1/100 resetting `2026-12-18T23:59:59.999Z`, monthly 13/3000 resetting `2027-01-01T14:55Z` (so the monthly cycle is anniversary-based, not calendar), rate limit 10/1000 ms. **[live]**

### 1.5 Sentry reporting

| Where | Frequency | Cite |
|---|---|---|
| `reportSendFailure` in `attempt()` / `recordFailedEmail` | **once per failed row**: warning for transient, error with a fingerprint for terminal | `deliver.ts:144-159`, `:173`, `:713` |
| `attemptStaged` loop (fan-out) | per row, through `attempt()` | `send-to-recipients.ts:285-293` |
| `flushNotificationsAfter` | one event per flush for thrown errors (`attempt()` never throws, so in practice none) | `stage-then-attempt.ts:94-108` |
| Render failure in `prepare()` | per recipient unless `traceFailures` or `reportToSentry:false` | `send-to-recipients.ts:101-108` |
| Stage failure outside a transaction | per call | `deliver.ts:229-235` |
| Relay | one event per alert key (`terminal:<reason>`, `exhausted:<emailType>`) per run, plus one ops-chat line | `retry-failed-emails.ts:427-443`, `:482-493`, `:520-524` |
| Process-wide `beforeSend` budget | first event per key, then one per hour per key per process; breaker at 10 events an hour | `sentry.shared.config.ts:105, 136-137, 207-251, 263-274` |

**[code]** The rule in root `AGENTS.md` §4.2 is "Never capture to Sentry per row inside a loop or sweep." The inline fan-out breaks it, although the per-process throttle bounds the damage.

### 1.6 Environment tag

- None is set (no `tags` in any send). The receiving webhook has no environment check (`route.ts:209-230`; schema `schemas/webhooks/resend.ts` has no `tags`). **[code]**
- The environment name exists as `jobEnvironment()`: `NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? SENTRY_ENVIRONMENT ?? "unknown"` (`lib/cron/run-outcome.ts:32-38`). **[code]**
- Live account: one API key, last used today; one webhook, `https://familiarisenow.com/api/webhooks/resend`, with the events `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`, `domain.updated`, `domain.deleted`. **[live]**
- Tags are ASCII letters, digits, `_` and `-`, at most 75 per email, and are included in webhook events (https://resend.com/docs/dashboard/emails/tags). In webhooks, `data.tags` is an object map such as `{"category":"confirm_email"}` (https://resend.com/docs/webhooks/emails/delivered). **[vendor]**

### 1.7 Idempotency against a double send

- The key is `<emailType>/failed-email/<rowId>` for staged rows, and a content hash otherwise (`lib/email/idempotency.ts:8-20`). The inline send (`deliver.ts:659-660`) and the relay (`retry-failed-emails.ts:389-394`) use the same row key.
- Resend keeps keys for 24 hours. The same key with the same body returns the original response. The same key with a different body returns 409 `invalid_idempotent_request`. A key still in progress returns 409 `concurrent_idempotent_requests`. Source: https://resend.com/docs/dashboard/emails/idempotency-keys. **[vendor]**
- The 23-hour replay window stops a resend after the key has lapsed (`provider-window.ts:1-23`). **[code]**
- **Hole.** On a timeout with no staged row (`stage()` returned null), `recordFailedEmail` writes a new row with no `firstAttemptAt`. The relay then sends under the row-id key, which differs from the content-hash key the inline send used (`deliver.ts:704`, `:166-191`). If Resend accepted the timed-out call, the recipient gets two emails. **[code]**

### 1.8 Credentials

- `CREDENTIAL_EMAIL_TYPES = {EMAIL_VERIFICATION, PASSWORD_RESET, STAFF_INVITE}` (`classify.ts:43-47`).
- What follows from that:
  - the body is stored as `REDACTED_CREDENTIAL_BODY` (`deliver.ts:132-140`);
  - there is one in-process retry, except a sign-up code after a timeout (`:567-602`);
  - an ambiguous outcome becomes `review:delivery_unconfirmed` (`:482`, `:679-681`);
  - the relay dead-letters without sending (`retry-failed-emails.ts:321-331`);
  - replay is refused with `credential` (`replay-policy.ts:56`), and its explanation already mentions "invitation" (`:23`). **[code]**

### 1.9 Organisation invitation today

- `issueInvitation` runs inside a Serializable transaction. It creates or refreshes the `Invitation` (the token does **not** rotate on refresh, `invitations.ts:139-155`), then stages a bell and an email whose `inviteUrl = <origin>/organizations/invite/<token>` (`:172-185`), with `entityRef orgInvite:<id>`.
- The email is `ORG_INVITATION`, a non-credential (`lib/email/index.ts:413-443`). So the live link is stored in `htmlBody`, retried by the relay for up to 23 hours, and replayable by an admin.
- The attempt runs after the response with the `AUTH` budget (`app/api/organizations/[orgId]/invitations/route.ts:237-242`).
- Bulk import stages up to 200 invitations (`members/bulk-import/route.ts:53`) and attempts them **sequentially in one `scheduleAfter`** (`:139-144`).
- Accepting needs a signed-in user whose **verified** email equals `inv.email` (`app/api/organizations/invitations/accept/route.ts:88-89`). The link alone does not grant membership.
- Managers can already copy the link: the invitation list returns `token` (`invitations/route.ts:64`) and the panel has "Copy invite link" (`MemberInvitationsPanel.tsx:148-149`). There is no "Send again" action; re-issuing means "Add people" again with the same email. **[code]**

---

## 2. Gaps that are real on `dev` today

| # | Gap | What goes wrong, and for whom | Likelihood | Priority |
|---|---|---|---|---|
| G1 | **Quota refusal is retried as an ordinary failure** (audit phrase: "quota-aware retry"; still open) | On the Free plan (100 a day, shared by dev, previews and production until the production key exists) a busy day dead-letters receipts, booking confirmations and refunds about 10.5 hours later, before the midnight-UTC reset. After 23 hours they cannot be replayed (`provider_review`), so the operator can only re-trigger them from the source record by hand. Every due row also burns a request against a quota that is already exhausted. On Pro, the same happens to every row at a monthly cliff. | Medium before launch (Free plan, live today); low on Pro | **P1** |
| G2 | **Rate-limit 429 in the relay burns an attempt and ignores `retry-after`** | Rows reach `DEAD_LETTER` sooner under a shared 10 requests per second limit. The relay paces at 8 per second (`SEND_GAP_MS 125`), and other environments' relays use the same team. | Low | P2 (in the same PR as G1) |
| G3 | **The relay does not send the request that was sent inline** (audit phrase: "store and replay the exact request"; still open) | (a) `NEWSLETTER_WELCOME` is sent with no headers but retried with headers (`index.ts:489-502`, `unsubscribe.ts:178-182`). (b) A row staged by a preview and relayed by the dev-branch ticker (same database) gets a different newsletter URL. (c) If `canSignLinks()` fails on the relaying deploy, the headers are dropped. When the inline call timed out after Resend accepted it, the retry carries a different body, so Resend returns 409 `invalid_idempotent_request`. `classify.ts:12` calls that terminal, so a delivered email is marked dead and paged as `email-retry-terminal`; an operator who then contacts the customer may cause a duplicate. When Resend never saw the first call, the retry silently loses List-Unsubscribe (documented as accepted at `docs/email/README.md:275`). | Low: needs an ambiguous inline outcome | **P2** |
| G4 | **No environment tag; the production webhook takes every environment's events** (audit phrase: "environment tag"; still open) | `EmailEvent` rows in production for messages production never sent, and support sees confusing traces. Bounces and complaints from preview or dev mail suppress addresses in the production `EmailSuppression`. Resend's own suppression list is team-wide, so the address is blocked at Resend anyway; the filter cleans up our records but cannot unblock it. | High (every preview send) | **P2** |
| G5 | **An organisation invitation is stored and replayable with its live link** (owner decision; not built) | The link sits in `EmailOutbox.htmlBody` for up to 7 days after `SENT`, and 90 days if dead. The relay may send an invitation that was revoked while queued (the recheck does not read `Invitation.status`). Impact is limited because acceptance needs the matching verified email. | Low impact, certain to happen | P2 |
| G6 | **Per-row Sentry capture in inline fan-outs** (audit phrase: "one Sentry report per fan-out"; **partly fixed**: the relay already aggregates per run, and the `beforeSend` budget lets one event per key per hour through per process) | Several events per outage across serverless instances, plus warnings for transient failures the relay will fix anyway. It breaks the rule in `AGENTS.md` §4.2. | Medium | P3 |
| G7 | **Timeout with no staged row means a duplicate send under a different key** | A double email when the database write for staging failed but Resend accepted the call. | Very low (needs a database failure) | P3 |
| G8 | **Bulk import of up to 200 invitations runs sequential attempts in one after-response task** | On Netlify (60 s, pool 1) the tail is not attempted in time. Today the relay finishes those rows; **once invitations become credentials, the relay dead-letters them unsent.** This is a regression the credential change introduces unless it is handled. | Medium for large imports | P2 (in the invitation PR) |

**Already fixed (no work):**
- row-scoped keys, CAS settles, the 23-hour window;
- the 60-second grace before the relay picks a staged row up;
- relay per-run Sentry aggregation and the ops-chat summary;
- credential redaction and the single retry for sign-up codes and reset links (#3563);
- the 409 "still processing" case for credentials;
- render-failure trace rows instead of Sentry events for required notices.

---

## 3. Target behaviour as rules a test can check [proposal]

### G1 and G2: quota and rate limit (`jobs/email/retry-failed-emails.ts`, `lib/email/classify.ts`, `lib/email/deliver.ts`, `lib/retry/provider-window.ts`)

- **Q0. One classifier.** `classifyResendError({name, statusCode})` in `classify.ts` returns one of:
  - `quota_daily`, `quota_monthly`, `rate_limited`;
  - `in_flight` (409 `concurrent_idempotent_requests`);
  - `idempotency_mismatch` (409 `invalid_idempotent_request`);
  - `terminal:<slug>`, `transient`.

  Both `attempt()` (replacing `retryWaitMs`'s ad-hoc checks) and the relay use it, reading the structured `error.name`, not the text. Test: a table of every name from https://resend.com/docs/api-reference/errors maps to its class.
- **Q1. Daily quota in the relay.** A relay send answered 429 `daily_quota_exceeded`:
  - leaves `attempts` unchanged;
  - sets `status = RETRY`, `nextRetryAt` = the next 00:00:00 UTC, `lastError = "quota:daily_quota_exceeded: …"`;
  - **starts no further provider call in that run**, including the #3603 campaign step if it has merged.

  Test: 20 due rows with the first refused → exactly 1 `emails.send` call and 0 `attempts` changes.
- **Q2. Defer every due row at once.** In the same run, one `updateMany` sets `nextRetryAt` to the same reset for every other unsettled, due, non-credential row (`status IN (PENDING, RETRY) AND nextRetryAt <= now AND emailType NOT IN <credential set>`). The idle probe then finds no work until the reset. Credential rows are left for the relay to dead-letter as today. Test: after the run, `hasEmailRetryWork(now)` is false and becomes true at the reset.
- **Q3. Monthly quota.** Same as Q1 and Q2, with `nextRetryAt = now + 1 h` (a code constant, not an environment knob). The live monthly cycle is anniversary-based and not reported in the error.
- **Q4. The 23-hour anchor is not set by a definite refusal.** `stampFirstAttempt` returns whether it set the anchor. When this call set it and the answer was a definite HTTP refusal (any 4xx with an error body, including the three 429s), the settle also writes `firstAttemptAt = null`. Ambiguous outcomes (timeout, network, 5xx, `in_flight`) keep it. Tests:
  - a row refused only by quota is replayable after 23 hours;
  - a row that once timed out is not.
- **Q5. Rate limit.** `rate_limited` in the relay:
  - consumes no attempt;
  - clears the anchor under Q4;
  - leaves the row due;
  - ends the run's sending.

  Inline credential behaviour is unchanged (one retry after `retry-after`, capped at 3 s).
- **Q6. A fan-out stops at quota.** In `attemptStaged` (and the #3603 campaign batch), once an attempt returns `quota_*`, the remaining rows are not attempted. They stay `PENDING` for the relay, which applies Q1 to Q3. Test: 10 staged rows, Resend refuses the first with quota → 1 call.
- **Q7. Reporting quota.** A quota refusal produces exactly one Sentry event per relay run or per fan-out (fingerprint `["email-quota", "daily"|"monthly"]`) and one ops-chat line per relay run.

### G3: exact request (`deliver.ts`, the relay, `unsubscribe.ts`, the prune job, `mail-footprint.ts`)

- **X1. One normaliser.** `wireMessage(message, emailType)` returns exactly what `emails.send` receives: `withReplyTo`, drops `deliveryPolicy`, and adds `tags` (see E1). `stage()`, `stageScreened()` and `recordFailedEmail()` store its `headers` and `tags` in the new columns. `attempt()` sends that same object.
- **X2. The relay derives nothing.** It sends `{from: row.fromAddress, to, subject, html: htmlBody, text: textBody ?? undefined, replyTo: replyTo ?? undefined, headers: row.headers ?? undefined, tags: row.tags ?? undefined}`, parsed with a Zod schema. `reconstructUnsubscribeHeaders` and `NOTIFICATION_UNSUBSCRIBE_RE` are deleted. A row with null `fromAddress` is dead-lettered `review:incomplete_row`, not sent with `DEFAULT_FROM_ADDRESS`; `DEFAULT_FROM_ADDRESS` is deleted if it has no other users. Test (one property-style table over a mandatory notice, an optional notice with unsubscribe, the newsletter welcome, the contact form with `replyTo`, and a #3603 campaign message): the argument `attempt()` passes to `emails.send` deep-equals the one the relay passes for the same row.
- **X3. Idempotency mismatch is a review case.** A 409 `invalid_idempotent_request` dead-letters the row as `review:idempotency_mismatch`. It is reported once per run (it should no longer occur, so it is a canary, not a page per row). `emailReplayRefusal` refuses it as `provider_review`. Remove `invalid_idempotent_request` from `TERMINAL_PATTERNS`.
- **X4. Newsletter welcome.** `sendNewsletterWelcomeEmail` sends RFC 8058 headers inline (`listUnsubscribeHeaders(unsubscribeLink)`), so the welcome is consistent with the campaign mail.
- **X5. Headers are personal data.** The 7-day `SENT` scrub also sets `"headers" = NULL`. Erasure sets `headers = null` on the user's rows. The headers hold a user id and HMAC in the unsubscribe URL, so this follows the DPDP purpose-limitation rule.
- **X6. Unstaged timeout (G7).** When `attempt()` had no staged row and the outcome was an abort, `recordFailedEmail` writes the row as `DEAD_LETTER review:delivery_unconfirmed`, not `PENDING`. A definite refusal stays `PENDING`.

### G4: environment tag (`deliver.ts`, `schemas/webhooks/resend.ts`, the webhook route)

- **E1. Every message carries the tags.** `tags = [{name:"env", value: sanitise(jobEnvironment())}, {name:"email_type", value: sanitise(emailType)}]`, where `sanitise` maps anything outside `[A-Za-z0-9_-]` to `_` and truncates to 64. The tags are stored on the row and replayed verbatim (X2). Test: a staged row has tags, and the relay sends the stored tags even when `jobEnvironment()` differs at relay time.
- **E2. The webhook ignores other environments' events.** For an `email.*` event whose `data.tags.env` is present and differs from the receiver's `jobEnvironment()`, the webhook answers `200 {received:true, ignored:"environment"}` and writes nothing: no `EmailEvent`, no suppression, no newsletter change. `domain.*` events and events with no `env` tag are processed as today. Tests: three cases, with a database spy.
- **E3. Tags are parsed.** `resendEventDataSchema` parses `tags` as `z.record(z.string(), z.string()).optional()`. A non-object value is treated as absent.

### G5 and G8: organisation invitation (see §5)

- **I1.** `carriesCredential("ORG_INVITATION") === true`. The staged row's `htmlBody === REDACTED_CREDENTIAL_BODY` and `textBody` is null.
- **I2.** An ORG_INVITATION first send that fails with 429-rate-limit, 5xx, network error or timeout is retried exactly once with the same key. Quota and other 4xx are not retried. An ambiguous final outcome means `DEAD_LETTER review:delivery_unconfirmed`.
- **I3.** The relay never calls Resend for an ORG_INVITATION row. Admin replay refuses it with `credential`.
- **I4.** `GET /api/organizations/[orgId]/invitations` returns `emailDelivery ∈ {"sent","sending","not_delivered",null}` per invitation, from the newest `EmailOutbox` row with `entityRef = orgInvite:<id>`. It never returns `lastError`, the suppression reason or the body.
- **I5.** `POST /api/organizations/[orgId]/invitations/[invitationId]/resend` (permission `invitations.manage`, `orgInviteLimiter`, PENDING and unexpired only) re-runs `issueInvitation` with the stored role and persona. That gives a new outbox row, an `INVITE_RESENT` audit entry and one attempt. Test: a MEMBER, a manager of another organisation and an anonymous caller get 403 or 404.
- **I6.** The bulk-import after-response task starts no new attempt once 40 s have passed since it began. Untried rows are left `PENDING`; the relay dead-letters them as credentials; I4 shows them as `not_delivered`.

### G6: one report per fan-out (`deliver.ts`, `send-to-recipients.ts`, `index.ts`, bulk import, #3603 campaign step)

- **S1.** `attempt()` never calls Sentry. It returns `{success:false, failure:{kind, slug}}`.
- **S2.** `deliver()` (a single message) reports at most one event, and only for `terminal`, `not_configured` or `quota_*`. Transient failures and timeouts report nothing (the row is durable; the relay reports exhaustion).
- **S3.** `attemptStaged`, `sendToRecipients`, the bulk-import loop and the campaign batch each report at most one event per call: `captureMessage` with fingerprint `["email-send-fanout", <worst kind>]` and an `extra` of counts by kind. They report nothing when every failure is transient. Test: 50 rows all failing with a terminal error → one capture.
- **S4.** The relay keeps one event per alert key per run, plus the `email-quota` key (Q7).

---

## 4. Schema changes [proposal]

There is one expand-only migration and nothing else. The rejected zero-schema alternatives:
- deriving headers from `deliveryUserId`/`deliveryCategory`, which still depends on the relaying deploy's `getAppUrl()` and secret;
- deriving the tag at relay time, which is wrong when a preview's row is relayed by the dev-branch ticker on the shared `familiarise-dev` database.

- **Folder:** `prisma/migrations/<yyyymmddhhmmss>_email_outbox_request_fields/migration.sql`:
  ```sql
  BEGIN;
  SET LOCAL lock_timeout = '3s';
  ALTER TABLE "EmailOutbox" ADD COLUMN "headers" JSONB, ADD COLUMN "tags" JSONB;
  COMMIT;
  ```
  Nullable with no default, so it is a catalogue-only change with no table rewrite. There is no index and no CHECK; types are enforced by Zod at the relay boundary.
- **`schema.prisma`:** `headers Json?` and `tags Json?` on `EmailOutbox`, each with a one-line `///` saying what was sent.
- **Contract step:** none.
- **Rows staged before the deploy:** they have null columns and are sent without headers and tags. That is not a dual read; the relay simply sends what is stored. It affects only rows still in flight at deploy (≤ 23 hours). If an earlier inline send carried headers and was accepted, X3 turns the mismatch into `review:idempotency_mismatch` rather than a page. This is recorded in the PR body and in `docs/email/README.md`, and replaces `:275`.
- **`EmailBatchOutbox`** is untouched: it is being dropped by #3605 and replays its stored payload verbatim already.
- Per `prisma/AGENTS.md` §11 the migration ships in the same PR as its code. If #3603's migration is still open, the later of the two PRs renames its folder to sort after it.

---

## 5. The organisation invitation as a credential [proposal]

- **Where the link is minted:** `issueInvitation` (`lib/enterprise/invitations.ts:172-178`), from `Invitation.token` (uuid4, `schema.prisma:1318`), inside the caller's Serializable transaction. Unchanged.
- **What is stored:**
  - `EmailOutbox` gets `htmlBody = REDACTED_CREDENTIAL_BODY`, `textBody = null`, plus subject, recipient, `entityRef orgInvite:<id>`, `headers`/`tags`; this follows automatically from `storedBodies` (`deliver.ts:132-140`) once `ORG_INVITATION` is in `CREDENTIAL_EMAIL_TYPES`.
  - The token stays on `Invitation`, where it already lives and where managers can already copy it.
  - Not covered by the owner's decision and flagged: the bell payload in `NotificationOutbox.payload` (and in Novu) still holds `inviteUrl` (`invitations.ts:179`, `lib/novu/templates/org.ts:174`). See Q4.
- **The single retry:** `attempt()` already retries a credential type once (`deliver.ts:567-602`). The sign-up-code exception does not apply. Waits are 1 s, or `retry-after` capped at 3 s, so the worst case is 8 + 3 + 8 = 19 s for one invitation. That is fine after the response for a single invite.
- **Bulk import (G8):**
  - attempt sequentially with a 40 s start deadline (I6);
  - anything not attempted shows as "Not sent";
  - the manager uses "Send again" per row, or "Send all unsent" (one request that re-issues up to N unsent PENDING invitations under the same deadline). See Q1.
- **Never replayed:** the relay dead-letters an unsent credential row without sending (`retry-failed-emails.ts:321-331`), and admin replay refuses it (`replay-policy.ts:56`).
- **What the platform admin sees:** in System health → Email backlog (`components/dashboard/backoffice/system-health/EmailReplayBar.tsx`, `backlog-rows.tsx`, API `app/api/admin/failed-emails/route.ts`), the row with `emailType ORG_INVITATION`, the recipient, the subject, `lastError` (`review:delivery_unconfirmed: …` or `not replayed: ORG_INVITATION carried a single-use credential`) and the replay refusal "Request a fresh verification, reset or invitation message." (`replay-policy.ts:23`). No body is ever shown. The admin tells the organisation's owner; there is no back-office re-issue (it would act as the organisation, which one-admin rules do not need).
- **How the inviter re-issues:**
  1. The members → Invitations panel shows "Not delivered" or "Sending" per pending invitation (I4).
  2. The row action **Send again** (I5) re-runs `issueInvitation`: same token, refreshed expiry, new outbox row, audit `INVITE_RESENT`.
  3. **Copy invite link** stays as the out-of-band fallback.
- **Revoked while queued:** a credential row is never relayed, so a revoked invitation can no longer be mailed later.
- **Other link-bearing mail (recommendation: not credentials):**
  - Collaborator invitations link only to the dashboard (`lib/email/senders/collaborators.ts`, `dashboardUrl`).
  - `NEWSLETTER_CONFIRM`: a signed confirm link for the recipient's own subscription; #3603 adds a confirm button.
  - `GRIEVANCE_RECEIPT`: a signed link that confirms the same address (`lib/support/external-requester.ts:76-84`); capped at 5 a day.
  - Calendar `.ics`: signed and read-only.
  - Unsubscribe links: an HMAC that switches off one category for one user.

  Re-sending any of these to the same address grants nothing new, and replaying them is what makes them reliable. `PAYMENT_LINK` is a pay link; I did not verify whether `payLinkHref` requires sign-in, so check it before deciding, but I would keep it replayable because it is service mail. `STAFF_INVITE` is already a credential.

---

## 6. Collaborator and organisation scope table [proposal; today's rows read from code]

| Role | Sees failed or dead-lettered email | Can replay | Sees invitation delivery state | Can re-issue an invitation | Receives |
|---|---|---|---|---|---|
| Organisation OWNER / MAINTAINER (`invitations.manage` = OWNER, MAINTAINER, `lib/auth/org-permissions.ts:148,172`) | No outbox access | No | **New:** generic state for own organisation's invitations only (I4), with no error text, suppression reason or body | **New:** "Send again" for own organisation's PENDING invitations (I5); "Add people" already works | Organisation mail per their own preference switches |
| Organisation member (MEMBER, MANAGER, SUPPORT, BILLING_ADMIN) | No | No | No (permission is GOVERNANCE only) | No | Own mail |
| Organisation-funded buyer (attending member) | No | No | No | No | Service mail always; a fresh code or reset link on request |
| Individual buyer | No | No | No | No | Same |
| Host expert | No | No | No | No (collaborator invitations are not credentials) | Own mail; a host copy follows the host's switch |
| Accepted co-presenter | No | No | No | No | Collaborator notices |
| Platform admin (`compliance.manage` = ADMIN_ONLY, `lib/auth/backoffice-permissions.ts:205`) | Yes, list without bodies (`failed-emails/route.ts:41-96`) | Yes, audited `email.retry`; refused for credentials (now including invitations), holds, accepted rows, recipient refusals, quota-free past-window rows | Through the outbox list only | No | Ops alerts |
| Invitee (no account yet) | No | No | No | No | One invitation email, one retry |

**Nobody gains body access.** The only new read is a status enum, keyed by `entityRef = orgInvite:<id>` and scoped by `organizationId` through the `Invitation` row. A test asserts that a manager of organisation A gets 404 for an invitation of organisation B and that the response has no `lastError`.

---

## 7. PR split [proposal]

Every PR is on its own `claude/comms-relay-*` branch, under 150 files, independently shippable, with docs in the same PR.

| Order | PR | Contents | Files (approx.) | Builder | Overlaps |
|---|---|---|---|---|---|
| 1 | **Quota-aware retry, plus one report per fan-out** (G1, G2, G6) | `classify.ts` classifier; relay Q1–Q5 and Q7; `stampFirstAttempt` returns boolean (`provider-window.ts`, plus its Novu and batch callers, unchanged in behaviour); `attempt()` S1 and quota stop; `attemptStaged`/`sendToRecipients`/`deliver` S2 and S3; tests; `docs/email/README.md` | 14–18 | **Stronger** (state machine) | #3603 edits `retry-failed-emails.ts`, `deliver.ts` and `__tests__/email/retry-failed-emails.test.ts`. If #3603 lands first, include `lib/newsletter/campaign-send.ts` (quota stop and an aggregated report); otherwise #3603 merges `dev` and adopts it. #3590 edits `schedule.ts`/`cleanup-registry.ts`, which this PR does not touch. |
| 2 | **Exact request** (G3, G7) | migration plus `schema.prisma`; `wireMessage`; store headers (tags come in PR 3); relay verbatim; delete `reconstructUnsubscribeHeaders`; X3 to X6; prune scrub; `mail-footprint.ts`; newsletter welcome headers; tests (including the equality table); docs (replace README `:275` and the deprecated section) | 18–24 | **Stronger** (schema, erasure) | #3603 (campaign messages already carry `headers`, so they become stored; check `stage({id})` still composes). Schema PRs merge one at a time (`prisma/AGENTS.md` §11). |
| 3 | **Environment tag and webhook filter** (G4) | `tags` in `wireMessage` and stored; Zod `tags` in `schemas/webhooks/resend.ts`; E2 in the route; tests; docs §4 | 8–10 | **Stronger** (webhook writes suppression) | none |
| 4 | **Organisation invitation as a credential** (G5, G8) | `classify.ts` set; invitations GET `emailDelivery`; new `resend` route; `MemberInvitationsPanel.tsx` badge and "Send again" (plus "Send all unsent" if Q1 says yes); bulk-import deadline; tests for I1–I6 and the scope table; docs (credential section, catalogue row, `docs/organizations` if it lists invitation states) | 14–20 | **Stronger** (access code); the panel copy can be split to a cheaper builder if wanted | #3602 (one admin) touches the back office but not these files; check `MemberInvitationsPanel.tsx` is not in #3604 or #3609 before branching |

Never touch #3590, #3595, #3599 or #3600. #3610 touches only `lib/email/senders/booking.ts` and the README; whichever lands second merges the README. PR 4 can ship before PRs 2 and 3 if the owner wants the credential change sooner, since it depends only on PR 1's classifier being absent or present (no conflict either way).

---

## 8. Questions for the owner

**Q1. Bulk-import invitations that do not fit in one function run (P2, size S).**
- **Options:**
  - (a) Attempt until a 40 s deadline. The rest show "Not sent", with a "Send all unsent" button that sends the next slice in another request.
  - (b) Cap bulk import at about 50 rows per request.
  - (c) Keep the link stored for bulk imports only, so the relay can finish them (breaks the decision).
- **Recommended:** (a).
- **Why:** on Netlify (pool 1, about 63 ms per statement, 60 s limit), 200 invitations at roughly 4 statements plus 1 Resend call each is already about 60–80 s. Today the relay quietly finishes the tail; once the email is a credential that tail would be dead-lettered unsent. With (a), an organisation importing 200 learners sees, for example, "143 sent, 57 not sent" and clicks "Send all unsent" once.
- **Practice:** sending providers ask the sender to queue and pace on rate limits rather than burst (Resend: https://resend.com/docs/api-reference/rate-limit; AWS SES: https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas-errors.html). I found no Indian-specific practice for invitation fan-out.
- **Size:** S inside PR 4.

**Q2. When the monthly quota runs out: hold or drop? And turn on Resend pay-as-you-go once on Pro? (P1, size none to S; a cost choice.)**
- **Options:**
  - (a) Hold required mail indefinitely, probe hourly, page once per run (designed above).
  - (b) Dead-letter after N days.
  - (c) (a) plus enable Pro pay-as-you-go so the cliff never arrives.
- **Recommended:** (c).
- **Why:** a receipt or cancellation that arrives a day late is still owed; one that is dropped is not. Pay-as-you-go turns a hard stop into a small overage. I did not fetch the overage rate; read it on the billing page before deciding.
- **Practice:**
  - abroad, AWS tells senders who hit the daily quota to wait for the next window rather than retry (https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas-errors.html);
  - Resend says to upgrade or wait for the reset (https://resend.com/docs/api-reference/errors);
  - in India, ZeptoMail queues and keeps trying soft-bounced mail for some time on the vendor side (https://help.zoho.com/portal/en/kb/zeptomail/faqs/account-management/articles/what-do-the-statuses-in-processed-emails-section-mean);
  - Razorpay retries undelivered webhooks with exponential backoff for 24 hours and alerts the owner (https://razorpay.com/docs/webhooks/best-practices/).
- **Size:** none in code beyond Q3 of §3. The billing toggle is the owner's.

**Q3. Rotate the invitation token on "Send again"? (P3, size XS.)**
- **Options:** (a) keep the token (today's refresh behaviour); (b) rotate it.
- **Recommended:** (a).
- **Why:** acceptance already needs the invitee's verified matching email (`accept/route.ts:88-89`), and rotating would break a link the manager already copied and shared. A worked case: the first send is "unconfirmed" and the second arrives; both links work for the same person only, which is harmless.
- **Practice:** OWASP's guidance for single-use tokens is to expire them after use, which `Invitation.status` already does on accept (general practice; no specific source fetched).

**Q4. The bell for an existing-account invitee still stores the link (P3, size S–M).**
- **Options:**
  - (a) Leave it; the decision named the email, and acceptance needs the matching verified email.
  - (b) Point the bell to an id-based page (`/api/user/pending-invites` already lists them by session email) and add an accept-by-id path for the signed-in matching user.
- **Recommended:** (a) now, (b) with the later Postgres inbox (#3547).
- **Why:** (b) adds a new access path for little risk reduction.
- **Practice:** under DPDP purpose limitation, personal data is kept only while the purpose needs it, and Rule 8 erasure applies from 2027 (https://dpdpa.com/dpdparules/rule8.html; https://www.dsci.in/files/content/documents/2025/faq-on-data-retention-and-data-erasure-v2.pdf). Abroad, the transactional outbox stores only what a retry needs (https://microservices.io/patterns/data/transactional-outbox.html, cited from knowledge, not refetched).

**Choice for this product, not asked because it is engineering:** store the rendered request, not the template and its data. The rendered body plus headers is what Resend's idempotency compares (https://resend.com/docs/dashboard/emails/idempotency-keys). Re-rendering would drift whenever a template, URL or secret changes, which is exactly G3. The DPDP minimisation cost is bounded by the existing 7-day scrub of `SENT` bodies and by erasure. Industry outbox and idempotent-consumer practice says the same: an at-least-once relay with a stable key (Stripe: https://stripe.com/blog/idempotency; jittered backoff: https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/; both from knowledge, not refetched). At this scale, one relay process and at most 20 rows a tick, jitter adds nothing, so none is proposed.

---

## 9. Risks and what cannot be verified here

- **Does Resend cache a 429 under the idempotency key?** Its documentation does not say. Novu does cache refusals, which is why `lib/novu/outbox.ts:1150-1160` regenerates its key. If Resend does, the first send after the midnight reset (under 24 hours from the refusal) gets the cached 429 again. Q1/Q3 then defer once more without using an attempt, so the cost is at most one extra day's delay, never a loss. To confirm, ask Resend support; deliberately exhausting the Free daily quota would block dev mail for a day, so do not do that without the owner.
- **Is the 409 mismatch a whole-body comparison, including headers and tags?** Not stated. The design assumes the strict reading (the safe one).
- **Shape of `data.tags` in live events:** the documentation example is an object map. Verify by reading one stored `EmailEvent.payload` on the dev database with a read-only query after PR 3 is on a preview. The Zod parse treats anything else as absent, so a mismatch fails open, meaning the event is processed as today.
- **Team-wide Resend suppression:** a dev bounce still blocks the address for production at Resend. The webhook filter cannot change that. The owner's planned production-only key does not change it either (suppression is per team, not per key; unverified). Say this plainly to the owner.
- **Two keys later:** tags still work, because both keys are in one team and share the 10 requests per second limit.
- **Live data:** I did not query either database. Check before PR 2: the count of `EmailOutbox` rows with null `fromAddress` (X2), and of unsettled rows at deploy time (the window for null headers).
- **#3603 sequencing:** if campaigns merge after PR 1, the campaign step must adopt the quota stop (Q1) and the aggregated report (S3), or a campaign keeps hitting an exhausted quota.
- **Priority ordering of due mail** (required before bulk) and the 5-minute cadence are #3548, out of scope. After a quota reset, oldest mail goes first.
- **Bulk-import timing** figures are estimates from `AGENTS.md` (63 ms per statement, pool 1), not measured.
- **Not checked:** whether `payLinkHref` requires sign-in (`PAYMENT_LINK` classification), and whether `ORG_DATA_EXPORT_READY` carries a signed download URL. Check both before PR 4 finalises its credential list.

### Critical files for implementation
- `/home/user/familiarise_web/lib/email/deliver.ts`
- `/home/user/familiarise_web/jobs/email/retry-failed-emails.ts`
- `/home/user/familiarise_web/lib/email/classify.ts`
- `/home/user/familiarise_web/app/api/webhooks/resend/route.ts`
- `/home/user/familiarise_web/lib/enterprise/invitations.ts` (with `/home/user/familiarise_web/app/api/organizations/[orgId]/members/bulk-import/route.ts` and `/home/user/familiarise_web/app/dashboard/organization/[orgId]/members/MemberInvitationsPanel.tsx`)

---

## Owner questions with recommended answers (short list)

1. **Bulk-import invitations past the function limit:** recommend (a), a 40 s deadline with "Not sent" shown and a "Send all unsent" button. P2, size S.
2. **Monthly quota exhausted:** recommend holding required mail with an hourly probe and one page per run, **and** turning on Resend Pro pay-as-you-go. P1; a cost choice, no extra code.
3. **Rotate the invitation token on "Send again":** recommend no. Acceptance already needs the matching verified email, and rotating breaks copied links. P3, size XS.
4. **The bell keeps the invitation link in its payload:** recommend leaving it now and moving to an id-based page with the Postgres inbox (#3547). P3, size S–M.