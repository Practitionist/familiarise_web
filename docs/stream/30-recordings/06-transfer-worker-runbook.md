---
title: Recording transfer runbook
type: how-to
audience: operators and engineers when a recording copy fails or the sweep refuses a bucket page
status: live
last-reviewed: 2026-12-24
---

# Recording transfer runbook

A copy is failing or the sweep refused a page: what do I do? A recording whose copy never succeeds is lost when Stream deletes its own copy, 14 days after the recording. What the copy does is in [storage and retention](02-storage-and-retention.md#copying-to-r2).

```mermaid
flowchart TD
  accTitle: From symptom to fix
  accDescr: A failing copy, a missing run and a refused bucket page each have their own check and fix.
  S{"What do you see?"}
  S -- "copies at risk, or a row needing attention" --> R["Read the row's last error"]
  S -- "health says no completed run" --> H["Check ticker and worker logs"]
  S -- "a refused bucket page" --> P["Working a refused bucket page"]
  R --> Q{"Source still there, and cause fixable?"}
  Q -- yes --> F["Fix, then run transfer-recordings"]
  Q -- no --> U["Ask the host to upload the file"]
  H --> F
```

## How a copy is run

The ticker sends a request every 15 minutes to the background function `recording-transfer-background`. The function runs only on the production deploy, for a `POST` carrying the cron secret, and copies at most one recording. A staff run from System health and the cleanup route queue the same function and answer `202`, from production only. The dispatch address is `CRON_TICK_BASE_URL`, else `URL`, else `NEXT_PUBLIC_APP_URL`, over HTTPS; it never comes from the request's `Host` header, and redirects are refused. Maintenance mode refuses the run as it refuses the HTTP cleanup routes.

- **`202` proves admission only,** even for a request the function then refuses (`background-worker-refused` in its log). The result is the `SystemJobExecution` row. `/api/health/jobs` wants a completed run within 60 minutes.
- **It never throws,** so Netlify's automatic retries never fire. A failure is logged as `background-worker-failed` or recorded as a `FAILED` run, and the next tick tries again.
- **One copy at a time.** The Postgres lease fails closed. A copy is aborted after 12 minutes, inside Netlify's 15-minute background ceiling; a recording that cannot finish needs another execution host.
- **Only Netlify can run it.** If the scheduler moves to another host, give that host a background target first. Keeping Netlify as a standby does not move the worker.

At most 96 runs a day exist, so that is the ceiling on copies. Failures, backoff and lease conflicts lower it, and one success does not show that the rest will drain before their deadlines.

## A copy is failing

**Symptom.** The Sentry message "Recording copies at risk", which samples at most 100 rows and so is not a backlog count, or a row on the Needs attention tab of the back-office Recordings page.

**Confirm.** Read the row's `status`, `transferAttempts` (of 12), `lastTransferError` and `streamUrlExpiresAt`, and the latest `transfer-recordings` run.

**How old is the oldest wait?** Neither the alarm nor the Needs attention tab shows it, and the pending-age gauges (`lib/cron/pending-ages.ts`) do not cover recording transfers. Read it with this read-only query:

```sql
SELECT count(*)                                           AS waiting,
       EXTRACT(EPOCH FROM now() - min("createdAt"))::int  AS oldest_wait_seconds,
       min("streamUrlExpiresAt")                          AS nearest_source_expiry
FROM "Recording"
WHERE "storageType" = 'STREAM_S3'
  AND status IN ('READY', 'TRANSFERRING')
  AND "transferAttempts" < 12;
```

The 12 is `MAX_TRANSFER_ATTEMPTS`. If `oldest_wait_seconds` keeps rising across readings, copies arrive faster than they are made.

**Impact.** An uncopied recording is lost when Stream's copy lapses.

**Fix.**

1. Remove the cause: missing R2 credentials, a source host that is not allowed, or an outage at Stream.
2. Run `transfer-recordings` from the All jobs tab of System health. It takes the eligible recording that lapses soonest, so repeat for several.
3. Do not reset attempts or rewrite the expiry to silence the alarm. A row with no expiry is never eligible and needs evidence from Stream first.
4. If the row is `FAILED`, Stream never made the file. If the copy keeps failing near the deadline, ask the host to [upload the file](05-uploaded-recordings.md).

**Confirm it worked.** The row is `AVAILABLE` on `PLATFORM` and the run is recorded as completed. A `202` or a "queued" message does not show this.

A failed copy can leave an attempt object, `recordings/<id>/attempt-<n>.mp4`. The sweep deletes it once it is two days old and no row names it. To remove one sooner, wait out the 15-minute stale window, re-read the row, and never delete the current `storagePath` or the attempt of a `TRANSFERRING` row.

## Working a refused bucket page

The `expire-recordings` sweep deletes nothing on a page where no row names any key, or where more than half of the objects older than two days would go, and keeps the page's cursor (the newest 20). **The primary fix is the panel on the back-office Recordings page**; follow [the file runbook](../../storage/03-file-runbooks.md#the-recordings-sweep-reports-a-refused-page). It shows three pages at a time, newest first. If it lists files of a recording that is live, stop and escalate: the guard may have caught a database fault. Three more points:

- Its delete writes one `OpsActionLog` row as `REQUESTED` before the first delete, then settles it. A row left `REQUESTED` does not say whether any file was deleted: list the page again.
- A key that R2 reports already gone is skipped as `ALREADY_GONE`, never counted as deleted.
- The sweep drops a cursor only when it lists from exactly that cursor again. After files earlier in the bucket change it may never do so, and a cleared page stays listed until 20 newer refusals push it out.

Use the steps below only when the panel cannot be used, for example when the app cannot reach R2 or no admin can sign in.

1. **Find the cursor.** Open the newest finished `expire-recordings` run whose result has a `checkpoint`. Its `refusedOrphanPages` lists each page by the key it was listed after; an empty string is the first page. The reason for a refusal is in that run's Sentry warning or log line.
2. **Check the bucket first.** "No row names any of the keys" is also what a job sees when its database does not write to that bucket, such as a development database configured with production's bucket. Confirm `R2_S3_ENDPOINT` and `R2_BUCKET`. If they are wrong, fix them and delete nothing.
3. **Check each key.** List up to 200 keys under `recordings/` after the cursor. A candidate is older than two days and is not: a `Recording.storagePath`; the `storageKey` of an `OPEN` or `ASSEMBLED` upload; or the current attempt of a `TRANSFERRING` recording. Test all three in one statement or one read-only repeatable-read transaction, because a verify can commit between separate reads. Repeat just before deleting.
4. **Delete and record.** Delete only confirmed keys, check each is gone, and keep the list and the lookups. If ownership is uncertain, escalate; never delete by age or prefix.
5. **Leave the guards alone.** Change neither them nor the checkpoint.

## Changing the worker

Both background entries (`recording-transfer-background.mts`, `stream-maintenance-background.mts`) run in plain Node, without Next's resolver. These rules keep them loading, and `__tests__/maintenance/netlify-function-bundles.test.ts` bundles and imports each one to prove it.

- **The entry is `.mts`.** A `.ts` entry is built as CommonJS, which cannot `require()` an ES-module-only package on Lambda and fails only when a job reaches that import.
- **Import Next's subpaths with the extension** (`next/server.js`, `next/headers.js`).
- **Never reach `server-only`,** which throws outside a React server build. Never import `@/lib/supabase` from a job; use `lib/supabase-storage-core.ts`.
- **Read React's `cache` through a namespace import** (`lib/render-memo.ts`).
- **Capture and flush Sentry through `@sentry/core`,** because the Next SDK's generic exports are missing from its ES module view. Keep the two packages at the same version.
- **Keep the `-background` suffix and `config.background`,** and import the domain core directly, not the cleanup registry.

After a change, check on a deploy that the function is built as a background function and that a run goes past 60 seconds; a `202` shows neither. Never run a copy from a preview, which may share the database. One measurement: on 23 October 2026 a dependency-free background function completed a 75-second wait on this account. A full 15-minute run has not been measured.

## Where in code

- `netlify/functions/recording-transfer-background.mts`, `lib/cron/background-worker.ts`, `lib/cron/dispatch-background.ts`.
- `lib/stream/recording-transfer-service.ts`, `lib/stream/recording-retention.ts`.
- `lib/backoffice/refused-orphan-pages.ts`, `app/api/admin/recordings/refused-orphan-pages/route.ts`, `lib/cron/operational-health.ts`.

## Deprecated & Superseded Approaches

- A six-hour GitHub Actions step, replaced by the 15-minute ticker.
- Several concurrent copies over a 25-minute run, with attempts counted only on handled failure, so an interrupted run could reuse an object key.
- A `.ts` entry for the Stream jobs, three of which reached `server-only` and threw before taking their lock.
