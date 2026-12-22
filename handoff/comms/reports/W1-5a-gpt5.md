# W1-5a, outside review round 5 on PR #3613 (head reviewed `d79f911af`)

**Final head:** `c6b20b75f` on `claude/comms-relay-quota`: the plan limits (`e66329ee9`, `fa6037ffc`, `b07cfd73e`), `origin/dev` `44dcf9453` merged (`091586d50`), and the CodeRabbit round on `b07cfd73e` (tests `c28d0483a`, fixes `c6b20b75f`). It is pushed, and local matches remote. Its commits:
- `d2e765858`: tests for findings 2 to 4.
- `86a388551`: the fix for findings 2 to 4.
- `ebe7b9a3e`: tests for the tiers.
- `0f237bae0`: the tiers and reserves.

`origin/dev` is still `c2d8ca36f`, so no merge was needed. The stacked PRs were not touched. `CREDENTIAL_MAIL_PATHS` and `carriesCredential` are still the only places they extend: `SIGN_IN` is `carriesCredential`.

I pushed 86a388551 together with finding 1, not first. Its own checks were still queued behind about nine heavy-lock jobs, so running them twice was not worth it.

## Per finding

### 1. P1: a credential email is promised, then a later stop drops it. Class: legit. Built to the owner's design: four tiers, lines at 50/80/95, the limit read from Resend each relay run, inside #3613. Fixed in `0f237bae0`; tests in `ebe7b9a3e`.

**Tiers** (`lib/email/mail-tier.ts`, `mailTier`). One function, using properties every message already has:

| Tier | Which mail |
|---|---|
| `SIGN_IN` | `carriesCredential` |
| `REQUIRED` | no delivery category, not a credential, not a campaign |
| `OPTIONAL` | has a delivery category |
| `CAMPAIGN` | `NEWSLETTER_BROADCAST`, or an `entityRef` starting `campaign:` |

There is no registry of email types (`emailType` is a free string). So the table test pins the rule for each property and every credential type, instead of listing every type.

**Lines** (`TIER_LINE_PERCENT`, constants, no env setting): CAMPAIGN 50, OPTIONAL 80, REQUIRED 95, SIGN_IN 100.
- They apply to every window that has a limit (the day on Free, the month on any plan).
- A tier is held when any current window is at or past its line (`tierHold`, `heldTiers`).

**The numbers** are new columns on the one `EmailSendingStop` row: used, limit and reset per window, plus `usageReadAt` and `…LineAlertedFor`. They come from two sources:
- Every send answer's `x-resend-daily-quota` / `x-resend-monthly-quota` headers (`quotaFromHeaders`, `noteSendQuota`). A missing header changes nothing.
- One `GET /usage` read per relay run (`readQuota`, `quotaFromUsage`).

**The atomic record** (`recordQuotaUsage`, `lib/email/sending-quota.ts`) is one CTE statement on the row, locked `FOR UPDATE`. The first reading also runs an insert-if-missing. The statement does all of this at once:
- "used" never falls within a window;
- the limit is replaced only by a usage read;
- the write that first sees a window past 50% returns `crossed`;
- at 100% it writes the stop proactively: reason `DAILY_QUOTA` or `MONTHLY_QUOTA`, until the window's reset (or one hour on if the reset is unknown), never shortening a later deadline, clearing a trial, and returning `stopAlert` once.

**Hold and release by tier:**
- `passSendingGate(db, now, tier)` returns `{ open: false, reserve }` for a held tier and claims no trial.
- A held row keeps its status and attempts. `nextRetryAt` becomes `tierReleaseAt(tier, reset)`: REQUIRED +0, OPTIONAL +1 s, CAMPAIGN +2 s. `lastError` becomes `reserved:<tier>: <window> quota N of M used`.
- `holdQueuedMail` writes the same stagger when a stop holds the queue.
- `releaseReservedMail` runs after a usage read. For every tier that has room again, it makes its `reserved:` rows due now, in tier order (for example after a raised limit).
- The relay reads rows oldest first, so when a window reopens it sends required, then optional, then campaign mail.

**The alert:**
- Sent once per window crossing and once per proactive stop.
- It goes as one ops-chat line, plus a `RunAlert` in the relay's run report (`email-quota/reserve`, or `email-quota/<daily|monthly>`). For inline sends it is its own single event.
- The text names the quota used, the held tiers and until when.

**Tests:**
- `mail-tier.test` (tier table; line table at 49/50/79/80/94/95/99/100; monthly and Pro; null limit; no reading; reset passed; release order).
- `sending-quota.test`, `sending-stop.test` (reserve gate, System health view), `deliver.test` ("quota reserves": an inline hold, header recording), `retry-failed-emails.test` ("quota reserves": the relay holds a row and sends the higher tier; a failed usage read), `system-health-jobs.test` (reserve banner).
- Database:
  - concurrent header writes never lower "used", and exactly one crossing is reported;
  - the stop is written at 100% once, and then sign-up, a code and a reset link get the same answer for a known and an unknown address, through a real Better Auth instance reading the real row;
  - a window reset sends required, then optional, then campaign;
  - a raised limit releases the held mail in that order;
  - the campaign step claims nobody at 50%, then sends once a read shows room.

### 1, continued: plan limits set by an admin (owner's decision, 19 December)

Resend's docs say a `sending_access` key "can only send emails" (`resend.com/docs/api-reference/api-keys/create-api-key`), so production's usage read fails; the admin path is built.
- **Schema** (same unapplied folder, amended): `dailyReadLimit`, `monthlyReadLimit` (the read's), `dailyPlanLimit`, `monthlyPlanLimit` (the admin's), `limitsFromRead`, `planLimitSetAt`, `planLimitOpsActionId` (the audit row names who). `dailyLimit` / `monthlyLimit` now hold the limit in force.
- **Precedence, one place:** the recording statement (`recordQuotaUsage`) decides the limit in force: the read's while the last successful read is under 24 hours old (`READ_LIMIT_CURRENT_MS`), else the admin's, else none. The gate, the 100% stop and System health read the stored result.
- **The door:** `POST /api/admin/system-jobs/email-plan-limit` (`withOpsAction`, `systemJobs.manage` = ADMIN, `stepUp: true`, `strictBody`, a reason, one `OpsActionLog` row `emailQuota.setPlanLimit` with before and after). Body schema in `lib/email/plan-limit-shape.ts`: whole numbers, 100 to 10,000,000 a month, 10 to 1,000,000 a day, null clears. It writes through the same statement (a lower limit holds tiers at once, 100% writes the stop with one alert), then `releaseReservedMail` (a higher limit releases in tier order); the alert runs after commit. No typed word.
- **System health:** the form `EmailPlanLimitForm` below the banners shows each window's limit in force, the read's and the admin's, and the source (Resend, or "set by <admin> on <date>"); the warning "Email reserve is off: no plan limit is known for the month" shows while no monthly limit is in force and `RESEND_API_KEY` is set.
- **A defect the new database case found:** `HELD_TIER_WHERE` excluded campaigns with `NOT(campaign)`, which SQL evaluates to null for a row whose `entityRef` is null, so required and optional rows without an `entityRef` were neither held by a stop's queue write nor released early. Fixed in `b07cfd73e` by spelling out "not a campaign"; the release case is the test (red on `fa6037ffc`: 1 of 3 released).
- **Tests:** `plan-limit.test` (role, step-up, the form's body parsed by the route's schema, bounds, a missing reason), `sending-stop.test` (the view with both sources and who; the warning's condition table), `system-health-jobs.test` (the warning banner); database `email-plan-limit` (the precedence table of four, the audit row, a stale session 403, out of bounds 400, lowering below usage holds the right tiers then writes the stop, raising releases required, optional, campaign). Red on `e66329ee9`: 3 suites, 5 failed and the door suite could not load.
- **Docs:** `docs/email/README.md` (which limit is in force, the door, the checklist line, the production-on-Pro example with 50,000), `docs/dashboard/information-architecture.md` (the banners and the form, no typed word), `docs/authorization/01-authorization-matrices.md` (the route row), the notifications and go-live skills (the checklist line).

### CodeRabbit at `b07cfd73e`: six Major threads, all legit, fixed and resolved without replies; two nitpicks done

1. **`lib/email/deliver.ts:1040` (4988545432), legit.** The large-action digest read only `success`. Now it collects `failure` and calls `reportSendFailures` once per run. Caller sweep (each reports failures and the stop alert once per call or run):
   - `deliver()` → `reportSendFailures` per message;
   - `sendToRecipients` (`deliverUnreported`) → once per call;
   - `attemptEach` (behind every `attemptStaged` / `attemptStagedEmail(s)`: bookings, refunds, payouts, billing, invoices, webhooks, onboarding, erasure notices, platform incidents, expiry notices, `flushNotificationsAfter`) → once per call or into the caller's run report;
   - `lib/newsletter/campaign-send.ts:sendOne` → `run.failures`, reported once per job run;
   - `lib/backoffice/large-action-digest.ts` → now once per run.
   No other `attempt()` caller exists (grep over `lib`, `app`, `jobs`, `scripts`).
   Test: `large-action-digest.test` "reports the run's failed sends once, the stop's first refusal and a terminal failure included".
2. **`lib/email/deliver.ts:644` (4988545429), legit.** `holdsTrial` reads the row right before every call made under a claimed trial:
   - the inline first call after the anchor write (`trialLostBeforeCall`, which clears the unsent anchor and re-gates);
   - the credential retry (`keptTrialOrGate`; a trial still held is kept, no second lease);
   - the relay's row and batch calls (`trialLost`; a failed read counts as lost).
   Tests: `deliver.test` "makes no retry once another sender's refusal ended the trial it held" and "makes no first call when a refusal ended its trial while the anchor was written, and clears that anchor"; `retry-failed-emails.test` "makes no call under a trial that a refusal ended while the anchor was written".
3. **`jobs/email/retry-failed-emails.ts:1128` (4988545425, Security & Privacy), legit for batches and single rows.**
   - The anchor write right before the call now matches the copy the run read, without naming the status so the write stays an anchor: `anchorRow` (same recipient, attempts and anchor, not settled) and `anchorBatch` (same stored payload, attempts and anchor, not settled).
   - An erasure that dead-lettered the row or narrowed the batch during the gate wait leaves the write unmatched, so no call is made. The narrowed batch goes on the next run.
   - Remaining: the instant between that write and the provider call (no lock is held across a network call).
   - Database tests: "an erasure that commits while a send waits at the gate", batch and single row, using the real `scrubMailFootprintTx`. Both were red on `c28d0483a`.
4. **`jobs/email/retry-failed-emails.ts:928` (4988545421), legit.** `USAGE_READ_MS` = 3 s, well inside the job's 20 s: the request is aborted and the run goes on with the stored numbers (`usageUnread`). Test: "gives up a usage read that stalls after 3 s, aborting it, and sends on". It is red without the deadline.
5. **`EmailPlanLimitForm.tsx:30` (4988545419), legit.**
   - `planLimitRequest` checks the body against the route's own shape before serialising. A blank field is left out, and that is the only way to clear a limit.
   - The shape is now `.optional()`, not `.nullable()`, so the route refuses a field that is present but not a whole number, null included.
   - Tests in `plan-limit.test`: the form refusals (text, `12abc`, out of bounds, a fraction) and the JSON round trip at the route, which is red on the old shape.
6. **`email-plan-limit/route.ts:43` (4988545413), legit.**
   - A new column, `stopFromLimit`, in the same unapplied folder.
   - The quota statement marks a stop it wrote at 100%, and lifts it in the same statement once a recording finds no window at its limit in force (a raise, a higher read, a reset).
   - `releaseReservedMail` then also releases `stopped:` rows, but only when no stop is left.
   - A refusal's stop (`recordSendingStop` sets the flag false) is never lifted, and a refusal makes a limit stop a refusal stop.
   - System health says which kind holds.
   - Database tests: "lifts a stop the plan limit wrote once a higher limit is set…", which is red on `c28d0483a`, and "never lifts a stop Resend's refusal wrote…". Plus a banner test.

**Nitpicks:**
- **`mail-tier.test.ts`.** A real defect: a hold by a month whose reset is unknown replaced a known daily reset, so held mail came back after an hour. It was re-held by the gate each time and never sent early. `tierHold` now keeps `until` at the latest known reset of any window that holds it. Test: "holds by a month whose reset is unknown, never releasing before a known daily reset", which also checks the one-hour retry when nothing is known.
- **`retry-failed-emails.test.ts`.** The failed-read case is now seeded at 80 of 100 with optional and required mail queued. It asserts the numbers are unchanged, optional mail is still held (`reserved: 1`) and required mail is sent.
- **My own gap.** The database case "the queue a stop holds" pins required and optional rows with no `entityRef` on the hold side.

### 2 to 4. Unchanged from the earlier draft (`86a388551`)

- **2. P1: the credential gate.** It now decides on the row it re-reads after the wait, and sends only as the trial. Every exit that claimed the trial but made no call releases it, and batches run their rechecks before the gate.
- **3. P2: alerts.** "Actionable" is decided once in the upsert, and `alertedAt` marks the one write that crosses it.
- **4. P2: unknown-fate sends.** `reconcileWithoutSend` runs before the stop is read.

The tests are the ones listed in the PR body's round-5 table. They were red on `d2e765858` (22 of 107 failed).

## Send paths and the tier gate

These paths pass the tier gate:
- `lib/email/deliver.ts:attempt` → `openGate` → `gateFor`, which uses `passSendingGate` with `tierOf(payload)`; the credential retry passes it too. Every inline sender goes through this: `deliver`, `deliverUnreported`, `sendToRecipients`, `attemptEach` / `attemptStaged`, `lib/newsletter/campaign-send.ts:sendOne`, and `lib/backoffice/large-action-digest.ts`.
- `jobs/email/retry-failed-emails.ts:relayRows`: `passSendingGate` with `mailTier(row)`.
- `jobs/email/retry-failed-emails.ts:drainBatches`: `passSendingGate` with `mailTier({ emailType })`. Legacy batches have no writer, so they are held to the reset and are not released early by a read.
- `lib/newsletter/campaign-send.ts:runCampaignTick`: reads the state once and claims nobody while CAMPAIGN is held.

These paths do not pass it:
- **Credential mail** (`passCredentialGate`). `SIGN_IN` stops only at 100%, and at 100% the stop is written, which this gate already refuses.
- **`app/api/webhooks/resend/route.ts`.** It verifies signatures only and makes no send.

## The usage read under the delivery guard and in tests

- **The pre-launch delivery guard.** The read happens once per relay run whenever the sender has `usage`, that is, `buildResendSender` with a real `RESEND_API_KEY`. In allowlist mode the relay still sends own-domain mail, so the read still runs. It is a GET and sends nothing.
- **Tests.** No test reaches Resend. The stub senders have no `usage`, so the read is skipped. One unit test and the database tests pass a stubbed `usage.get`.
- **A failed read.** It keeps the stored numbers. It sets `result.usageUnread`, which is not an `errors` entry, so the job does not answer 500, and it is not sent to Sentry.

## Is a reserve hold visible to an admin?

Yes, on System health. `readSendingStopView` now returns the stop, the used/limit per window, the held tiers and the waiting count. `SystemHealthBanners` shows a second banner: "Email quota: daily 80 of 100 used, …; optional and campaign mail held until the quota resets or allows more, N emails waiting."

Held rows are not listed in the backlog: they are unsettled with a future `nextRetryAt`.

## Docs, skills and comments changed

- `docs/email/README.md`:
  - section 3, item 6 "Mail tiers and quota reserves", with the table, a worked example on Free and on Pro, the remaining limit, the sending-only key note and the reasoning (prior art);
  - the "Known gap, decision pending" block is replaced by "The quota is kept for sign-in mail" and "The limit that remains";
  - the trial success now reads "clears the stop";
  - the System health bullet and the campaign bullet are updated;
  - items renumbered 6→7 and 7→8;
  - a Deprecated entry: "One stop and nothing before it".
- `docs/jobs/03-job-machinery-catalog.md`: the job row, the result fields and the ops-chat line.
- `docs/notifications/04-ecosystem-architecture.md`: the campaign flow.
- `.claude/skills/notifications/SKILL.md`: the tier rule and the extension points.
- `.claude/skills/go-live/SKILL.md`: step 5. The Resend Pro line stays; it adds that reserves scale with the plan and need a key that can read usage.
- Code comments: the `lib/email/sending-stop.ts` header and `passSendingGate`, the `lib/email/deliver.ts` `attempt` docblock, and the new modules. A grep for "decision pending|known gap" in `lib/email` and `jobs/email` finds nothing.
- `.claude/agents/*.md` and nested `AGENTS.md`: none needed. A grep for "sending stop|EmailSendingStop" finds no agent file, and there is no `lib/email/AGENTS.md`.
- Other changes:
  - the campaign constants moved to `lib/newsletter/campaign-ref.ts`, which breaks an import cycle;
  - the `SendingStopView` type moved to `lib/email/sending-stop-copy.ts`.

## Checks on `c6b20b75f`

| Check | Command | Result |
|---|---|---|
| Pre-push: generate, cold tsc, eslint, prettier, archaeology, session links, whole jest | scratchpad copy of `scripts/dev/pre-push-checks.sh` (`logs/W1-5a-gpt4/prepush10`) | all rc 0; 2192 of 2192 suites, 23777 of 23777 tests |
| Database tier, 26 files | `scripts/dev/db-tier-local.sh` (`logs/W1-5a-gpt4/db-tiers5.out`) | 26 of 26 suites, 303 of 303 tests |
| Migration history gate | `check-migrations.ts origin/dev`, throwaway Postgres 17 | ok, 46 migrations |
| Squawk on the amended migration | `squawk --config .squawk.toml` | 0 issues |
| Cron reference | `generate-cron-reference.ts --check` | matches |
| Red, CodeRabbit round | targeted jest on `c28d0483a` (`red-cr6.txt`); the two email database suites on `c28d0483a` (`db-red-cr6.log`) | unit 24 of 184 failed across 7 suites; database 3 of 25 failed |

The shared Prisma client was regenerated from this worktree by the checks; regenerate from `/home/user/familiarise_web` when done.

## Needs decision

None. The production usage read is settled by the owner's decision (plan limits set by an admin).

## Not verified

- The remaining race. Two sends for the last message, or another client of the same key between readings, can still lose one sign-in email. It is documented but not reproduced.
- **No limit in force means no reserve.** That is the case until an admin sets the plan limits (production's sending-only key never reads one), and when a read was the source and is over 24 hours old with no admin limit. System health then warns. The in-force limit is recomputed at each recording (a send's headers, a read, the admin door), so a read that ages past 24 hours with no send after it keeps its limit until the next send.
- The form in a browser, and the re-auth dialog round trip (`fetchWithReauth`); the door's 403 is pinned on the database tier, the dialog is not.
- The instant between the relay's copy-only anchor write and the provider call: an erasure that commits in it is still not seen (no lock is held across a network call).
- Lifting a limit stop on a window reset is covered by the statement's rule and the raise case, not by its own database case.
- **The header path cannot detect the monthly reset.** A monthly header with no known reset takes the new count as it comes, so a late header could briefly raise "used" until the next read.
- **Raised limits do not release legacy batches early.** Batches are held to the reset.
- Resend's live headers and usage answer. Their shapes come from the docs and the SDK types, and every test stubs them.
- A real quota refusal.
- The banners and the auth screens in a browser.
- Two writes recording the same stop in the same millisecond could both report the alert (`alertedAt` has millisecond precision). This is not tested.
- The new database cases were not run red on the pre-fix code. Their unit counterparts were.
- The PR body says "Part of #2767" (kept as it was). The coordinator's note mentioned #3583, so check which one is meant.
