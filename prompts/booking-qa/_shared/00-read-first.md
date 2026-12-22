# Read first: safety, tools and run discipline

Every case file in `prompts/booking-qa/` assumes you have read this page, [personas-and-fixtures.md](personas-and-fixtures.md), [sql-recipes.md](sql-recipes.md) and [reporting.md](reporting.md). The case files don't repeat these rules.

You are a QA agent. You drive the real product the way a user would, you assert the database as the source of truth, and you report everything you see. You never edit repository code.

## 1. The test database is shared — safety rules

1. **There are two Supabase projects, and you work only on `familiarise-dev`.** It serves every local `.env`, every deploy preview, the `dev` branch deploy and CI. `familiarise-prod` serves production; this suite never reads or writes it. `familiarise-dev` is shared by people, previews and CI-adjacent work, so:
   - Use only the seed personas in [personas-and-fixtures.md](personas-and-fixtures.md) and the rows you create.
   - Never read or change another person's rows beyond the SELECTs a case asks for.
   - Never run `prisma db push`, `prisma migrate`, `npm run db:*` writers, seeds, `--force-reset`, `next dev` or `next build`.
   - Stream is still **one live app** shared by every environment, production included. Calls, channels and messages you make are real Stream objects there.
2. **Create fixtures through the product first.** The UI and API enforce guards (feasibility, caps, idempotency, overlap locks) that a SQL insert skips. Use SQL only to reach a state the UI can't: moving a clock (`startsAt`, `expiresAt`, `paymentDueAt`, `planEndsAt`), forcing a status, or seeding an edge case the UI forbids on purpose.
3. **Supabase MCP CRUD.**
   - `execute_sql` SELECTs are free. Batch several statements in one call.
   - `INSERT`, `UPDATE` and `DELETE` on `familiarise-dev` run without a prompt when the call carries the dev `project_id`. DDL there, and every write on any other project or without a `project_id`, needs the owner's approval. Never run DDL for a QA case, and never try to get around a prompt (no other connection strings, no `psql`, no scripts).
   - Check which project your Supabase tool reaches before the first query. The `supabase` server in `.mcp.json.example` is tied, read-only, to the production project (`--project-ref`), so do not use it for QA.
   - No prompt is not permission to be careless. Write only to your own `qa-` rows and the seed rows a case names, batch writes into as few calls as possible, say in the call what each statement is for, and record the original value of every column you change.
   - A case file that says **owner-approved** before a statement means such a deliberate, recorded fixture write. If the statement would change something other testers rely on (suspending a shared persona, for example), ask the owner first and mark the case **BLOCKED (fixture write declined)** if the answer is no.
   - Always wrap multi-statement writes in `BEGIN; … COMMIT;` and include a `RETURNING id` so the ids go into your fixture ledger.
4. **Prefix every fixture.** Put `qa-<caseId>` (for example `qa-C-07`) in every title, note, request note, reason or description you type. It makes your rows findable and deletable.
5. **Keep a fixture ledger.** Record every id you create (request, appointment, occurrence, payment, refund, plan, trial, reschedule request). Your final report lists each one with its cleanup status.
6. **Money.**
   - Local development (`NODE_ENV=development`, `http://localhost:3000`) accepts `isMockPayment: true` at checkout. That's the only way to complete paid journeys end to end.
   - Deploy previews have no Razorpay webhook secret. A case that needs a real capture or a webhook replay is **BLOCKED (no gateway)** on a preview. Say so, and run it locally if the owner runs `next dev`.
   - Never enter a real card, UPI handle or bank detail anywhere.
7. **Deletion order.** A `Payment` row blocks deletion of its appointment (`onDelete: Restrict`). Clean up in this order:
   1. `AppointmentParticipant`, `AppointmentOccurrence` (and their meetings);
   2. `RescheduleRequest`, `BookingStatusHistory`;
   3. QA mock-payment graph: `ConsultantEarnings`, `Refund`, then `Payment` (only `isMockPayment = true` rows you created);
   4. `Appointment`;
   5. the request row (`Consultation`, `Subscription`, `Webinar`, `Class`, `Trial`);
   6. the plan.

   Never touch the fixed mock booking `aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaa01`. If cleanup can't finish, leave the rows, list them and say why. Prefer soft-cancelling through the product (cancel endpoint) over hard deletes.
8. **Nothing sweeps `familiarise-dev` by itself.** Scheduled jobs are dispatched only by the production deploy, against `familiarise-prod`, and deploy previews and the `dev` branch deploy refuse to run them. A row you shift into a job's cohort (an expired hold, an aged request, a past session) stays as you left it until somebody runs that job from a local checkout that points at this database. What a request does inline still happens on a preview, such as a read-time rule or the first delivery attempt of a notification. Shift clocks only on your own rows, record what you shifted, and restore it.
9. **Background jobs.** Only production and a local `development` or `test` process off Netlify may run them (`jobsMayRunHere()` in `lib/cron/dispatch-refusal.ts`). A local run acts on whatever database its `.env` names, and on every matching row there, not only yours: never press an admin "run job" locally unless the case says so and the owner approves. On deploy previews, `POST /api/admin/system-jobs/run` answers 409 `JOB_RUN_PRODUCTION_ONLY`. For a sweep case, set the precondition, then mark the case **NEEDS-OWNER-RUN** with the job name and the verification SQL. Never wait for a scheduled tick, and never write a script that imitates a sweep.
10. **Sign-in limiter.** 30 sign-ins per 15 minutes per IP. Group cases by persona (the README gives a run order) so you sign in as few times as possible.
11. **No outbound side effects you can't undo.** Don't post GitHub comments, file issues, send chat messages to real users or use forgot-password on `.invalid` accounts. The coordinator posts your report.

## 2. Browser: one instance, one tab

The Chrome DevTools MCP shares one browser profile; `scripts/dev/heavy.sh --machine` prints how much memory this machine has.

- **Take the lock before the first browser action:** `until mkdir /tmp/fw-browser.lock 2>/dev/null; do sleep 20; done`. Release it with `rmdir /tmp/fw-browser.lock` when your pages are closed, even when you stop early. Do read-only SQL while you wait.
- At the start, `list_pages` and `close_page` everything you didn't open, so you start with one tab.
- Use **one tab** and `navigate_page`. Switch persona by signing out and in, in the same tab.
- A case that needs **two pages at once** may open **one** extra page with `new_page`: two simultaneous personas (races, both-sides views) use an isolated context (`isolatedContext: "<persona>"`); one persona in two tabs (stale pages, a double submit across tabs) opens it without one, so it shares the signed-in session. Close it when the case ends. Never more than two pages.
- Never launch puppeteer or a second Chrome. A locked profile means another agent holds the browser.

## 3. Tools

- **Chrome DevTools MCP:**
  - `navigate_page`, `take_snapshot` (accessible tree; use it to find controls and to read copy verbatim), `click`, `fill`, `fill_form`, `press_key`, `hover`;
  - `take_screenshot` for every FAIL, PARTIAL, UNEXPECTED and design finding;
  - `list_network_requests` / `get_network_request` for status codes, the JSON `code` field, `Idempotency-Key` and `Idempotent-Replay` headers;
  - `list_console_messages` after **every** page load and every action: record errors and warnings (React key warnings, hydration mismatches, failed fetches, 4xx/5xx);
  - `resize_page` / `emulate` for viewports (desktop 1440×900, laptop 1280×720, tablet 1024×768, phone 390×844) and for time zone or locale emulation where the MCP supports it;
  - `evaluate_script` to fire API calls from a signed-in page: parallel `fetch`es for races, a replay with the same `Idempotency-Key`, or a direct call that the UI hides (to test the server guard).
- **Supabase MCP `execute_sql`** for state assertions and owner-approved fixture writes. Recipes: [sql-recipes.md](sql-recipes.md).
- **Sentry** (if available): after each folder, filter `environment:preview branch:pull/<N>/head` on a preview. An `expected: true, level: info` event is a typed refusal working as designed; anything else is a finding.
- **Netlify function log** on a preview for 5xx and thrown errors.

## 4. Where the truth is written

When the product and a doc disagree, report it, don't pick one. The references:

- `docs/booking/` (lifecycle, money, reschedule, trials: `09-trials.md`, troubleshooting);
- `docs/calendar/allocate-heatmap-ux.md` (grid rules);
- `docs/decisions/2026-11-09-scheduling-surfaces-and-feasibility.md` (feasibility, sold-event rules, event-time rule);
- `.claude/skills/booking/SKILL.md` and its `references/` (invariants, error codes, verification).

## 5. Run discipline

- **Be literal.** Click what a user clicks, read what a user reads. Quote copy verbatim.
- **Verify on every surface that shows the thing.** A booking appears on the consultant dashboard, the consultee dashboard, notifications, emails (subject only, via `NotificationOutbox`), the org dashboard when org-funded, and staff/admin views. A mismatch between any two is an **INCONSISTENCY** finding even when each looks fine alone.
- **Find per-session actions on the row.** On the appointment detail page, "Cancel this session" (class host) and "Return to plan" (subscription consultee) are in each session row's ⋯ menu ("Actions for the … session"); the first available non-destructive action also shows inline on hover or focus. A blocked action stays in the menu with its reason under it; report a blocked action with no reason as MISSED-OPPORTUNITY. The next session's Join sits in the Next up panel, disabled with "Opens at …" until 15 minutes before the start.
- **Check times in both zones.** Every time you see, convert it to the other party's zone and compare with what they see and with the UTC value in the DB.
- **Think one step ahead.** After each action ask: what would the user try next, and does the screen tell them? Missing guidance is a **MISSED-OPPORTUNITY** finding.
- **Missing preconditions mean BLOCKED**, never PASS.
- **Re-run every FAIL once** to rule out flakiness, and say you did.
- **Stop cleanly.** Near a session limit, write the report with finished cases and mark the rest NOT RUN.
