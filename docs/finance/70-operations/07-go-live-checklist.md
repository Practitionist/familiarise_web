---
title: Money go-live checklist
type: how-to
band: 70-operations
audience: sde3
status: live
last-reviewed: 2026-12-13
---

# Money go-live checklist

Use this page to take the money subsystem from sandbox to real money: first the collection side (Razorpay accepting real cards and UPI), then the disbursement side (RazorpayX paying real people). The two can be cut over together or separately. Each section ends with the proof that the step worked, because the failure mode at go-live is not a crash but a wrong amount or a wrong recipient on a path that was never exercised with live credentials. Items that live in the Razorpay dashboards rather than in code are marked "dashboard"; record a screenshot or a signed delivery log against the cutover issue for each.

This is the one cutover checklist. The go-live skill, the README highlights, the Razorpay go-live playbook and the Razorpay agents index it and link here; where one of them disagrees with this page, this page is right and the other is fixed.

**Resume the paused job fleet first (paused 2026-11-05 to save invocations on mock data).** Set `ops:active_cron_platform` to `netlify` through the audited admin route `POST /api/admin/system-jobs/fleet-switch` ([how](../../deployment/emergency-failback-runbook.md#setting-the-switch)), or delete the key in Upstash when the app is down. Confirm a new production `cron-tick` row appears. Then unpause the Better Stack tick heartbeat, digest heartbeat, `sentry-canary` heartbeat (to create; after the unpause it needs one accepted canary run by hand and status `up`) and probe monitor, and re-enable the Sentry `cron-tick` monitor and uptime detector. The exact commands are in [the pause decision](../../decisions/2026-11-06-pause-scheduled-jobs-prelaunch.md#how-to-resume-go-live-or-any-time). Do this before Part 1: the digest checks in 1.2 and Part 3, and the job-freshness monitor in 2.1, all need the fleet running. The automatic refund of a capture that lands on an order we already closed, when its webhook is lost, also runs only once the fleet is running: `reconcile-payment-status` re-reads orders closed in the last 72 hours ([the reconciler re-reads closed orders](../../decisions/2026-11-21-reconciler-rereads-closed-orders.md)). Until then such a capture is refunded by hand from its order id.

## Company prerequisites (before Part 1)

These steps decide whether the live accounts can exist. They are owner and company actions, not code; the dates, amounts and names are kept in Notion (Familiarise / Tax & CA Working Notes / Tax, Legal & Regulatory Register).

- [ ] The company PAN is in hand and matches the registered company.
- [ ] A current account in the company's name is open and the capital deposit is made. The settlement account in 1.1 is this account.
- [ ] INC-20A (the declaration that business can commence) is filed.
- [ ] Razorpay is activated as a registered company. Activation reviews the public site, so the legal pages (`app/(pages)/terms`, `privacy`, `refund`) are live and describe what the platform does. An earlier individual application was rejected at KYC.
- [ ] The expert-card badge wording is decided. Public marketing copy says experts are personally interviewed by the founder, but the badge on expert cards (`components/explore/ExpertMiniCard.tsx`, `ExpertDetailsSheet.tsx`, `FeaturedExperts.tsx`, `ExpertCard.tsx`) still reads "Verified by Familiarise" when the expert's `isVerified` flag is true. The owner kept it on purpose; confirm the wording with the lawyer before go-live, or reword it to match the public claims.
- [ ] RazorpayX: the bank account and the GSTIN question are confirmed, namely whether it can use the same current account and whether it needs a GSTIN while `PLATFORM_GSTIN` is unset.

## Launch posture (owner decisions of 11 December 2026)

- **India, in rupees.** Every consumer is taxed as a buyer in India and selling abroad comes later, so launch needs no Letter of Undertaking. No signal about a consumer's country decides tax (`CONSUMER_TAX_COUNTRY`); an organisation, which buys only after GST registration, is still billed by its own country (`orgBuyerCountry`) ([decision record](../../decisions/2026-12-11-launch-in-india-in-rupees.md)).
- **Payout bank details wait 48 hours.** Every submission waits, except a first account while no money is owed (issue #3366). The wait is unconditional on both rails ([decision record](../../decisions/2026-12-11-payout-bank-details-wait-48-hours.md)). Check the rule before the canary payout in 2.3.
- **Individuals first.** Organisations buy after GST registration. Organisation checkout, wallet top-ups and organisation invoices already refuse with `GST_REGISTRATION_REQUIRED` while `PLATFORM_GSTIN` is unset ([decision record](../../decisions/2026-12-11-individuals-first-organisations-after-gst.md)).

## Go-live gates

Four preconditions decide whether real money may move. Each is a gate, not a step: the work it names must be done, by the person named, and the check shown must pass before the step it blocks. Dates, amounts and names stay in Notion where the company prerequisites section says so.

The owner's booking gate of 3 Dec 2026 (classes and paid plans are not promoted to experts or learners in clock-changing zones until issue 3179 is closed) lifts with the fix for that issue: class times and plan weeks now resolve a clock-change day the same way on every host ([class patterns and plan weeks](../../booking/19-dst-and-timezone-posture.md#class-patterns-and-plan-weeks)).

### Gate 1: a separate production database, before the live Razorpay keys

- **Precondition.** The database the production site reads and writes is a separate Postgres from the one that deploy previews, the `dev` branch deploy and local checkouts use, and it holds no test-mode money rows. Owner decision of 2026-12-01: the split is tied to turning on live keys, not to the arrival of customers. Since 12 December 2026 production runs on `familiarise-prod` and every other environment on `familiarise-dev` ([the environment split](../../start-here/10-environment-split.md), [the database split plan](../../deployment/db-split-plan.md)).
- **Which project is production.** Owner decision of 2026-12-11: two Supabase projects, not branching, with today's project kept for production. What happened on 12 December 2026 differs: after the proven backup and the wipe, the owner had the old `familiarise` project deleted, and a new project, `familiarise-prod` (Postgres 17.12, Mumbai, UTC), was built from the migration history by `db-migrate.yml` from `prod`, with only the TDS rates, the cancellation policy and the first admin loaded. Dev and previews run on `familiarise-dev`. Every query below returned nothing on production after the build; run them again immediately before the live keys ([decision record](../../decisions/2026-12-11-production-is-todays-project.md), section "What actually happened").
- **Who.** The owner. The split writes to databases, so no agent runs it (`AGENTS.md` section 2.3). The mechanics are in the split plan. Going ahead with the wipe is its point of no return: before it nothing in production has changed, and after it the way back is the proven backup.
- **Backups.** Supabase Free has none. The Pro upgrade, which gives daily backups, was deferred to go-live and must be done before the live keys. Production's own backup posture is the owner's choice (pending) and must be recorded before the live keys; the manual dump taken and proven before the wipe is a separate, earlier safeguard.
- **What it protects against.** Test-mode earnings and test owed-refund markers being paid with real money after cutover. A test-mode checkout leaves an `ExpertEarnings` row (an `OrganizationEarnings` row for a host organisation), and a test-mode refund that Razorpay could not honour leaves a `Payment.refundOwedKey` marker. The weekly batch claims earnings that are `READY` with no payout row at all (`BATCHABLE_EARNINGS` in `lib/payments/payouts/payout-service.ts`, and the same predicate in `createOrgPayoutBatches` and `createOrgPayoutBatch` in `lib/payments/payouts/org-payout-service.ts`), and an earning that is still `PENDING`, `HELD` or `PENDING_TRUST` becomes `READY` later when its hold passes or is released. So a payout row is not needed for a test earning to be paid: a ₹1,686.74 `READY` earning with no payout row is claimed by the first batch after `ENABLE_LIVE_PAYOUTS`. Issue 2210's comments record the same risk in practice: three test earnings (₹1,686.74, ₹1,686.74 and ₹1,568.17) were already batched into `APPROVED` expert payouts, and five spent owed-refund markers (for example ₹2,487.94 on an order the gateway answered "No payment found for this order") sat in the shared database.
- **How a test capture is told from a live one.** By its time against [the go-live moment](../40-payouts/11-practice-money-and-the-go-live-moment.md) only: Razorpay's mode is stored on no row, and the gateway ids look the same in both modes. `Payment.isMockPayment` does not settle it either. The checkout writer (`writeCheckoutPayment`, `lib/payments/checkout/commit/payment-row.ts`) sets it only for a development mock order. Three kinds of row confirm at checkout without a capture:
  - the development-only Mock Pay button (honoured only when `NODE_ENV` is `development`; the intent is an `order_mock_` id, the instrument `CARD`, and the gateway is never called). This is the only case that is test data;
  - a booking whose whole price was covered by credits (`paymentMethod` `NONE`, a `free_` intent, a `REFERRAL_CREDIT` leg). The credits are platform-issued value, not test money;
  - an organisation-funded booking on the wallet, invoice or licence rail (`paymentMethod` `NONE`, an `org_wallet_`, `org_invoice_` or `org_license_` intent, and a `WALLET`, `INVOICE_ACCRUAL` or `LICENSE` leg). It records a real obligation in the organisation's wallet, invoice journal or licence.

  The flag is `false` for every gateway-routed row, sandbox card captures included, so `false` does not mean live either. For a row on one of the three paths, only its funding trail classifies it: the `PaymentLeg` rows, the wallet or invoice journal behind them, and the top-up or capture that funded those, each dated the same way. The gate is therefore: **the production database holds no earning after the wipe, or every unbatched earning in the inventory below is accounted for by hand from its gateway mode or its funding and ledger provenance, never from `isMockPayment` alone.**

- **Verify.** First, in the Netlify UI, the production `DATABASE_URL` names `familiarise-prod` and the deploy-preview and branch-deploy values name `familiarise-dev` (the verification list in the split plan gives the order). Second, read-only on production, after the wipe and the build and again immediately before the live keys go in, run every query below; none may be skipped. Production keeps test keys until then, so no test checkout is taken on the production site after the wipe. The first counts owed-refund markers. The second lists payouts that could still send money. The third lists every earning no payout has claimed yet and that could be claimed now or later, on both rails, with its payment's provenance columns. The fourth counts terminal disputes that have no decision time.

  ```sql
  SELECT count(*) AS owed_refund_markers FROM "Payment" WHERE "refundOwedKey" IS NOT NULL AND "deletedAt" IS NULL;

  SELECT 'expert' AS rail, id::text AS payout_id, status::text AS status, "amountPaise" AS amount_paise
  FROM "ExpertPayout" WHERE status IN ('PENDING', 'APPROVED', 'PROCESSING')
  UNION ALL
  SELECT 'organisation', id::text, status::text, "amountPaise"
  FROM "OrganizationPayout" WHERE status IN ('PENDING', 'APPROVED', 'PROCESSING');

  SELECT 'expert' AS rail, e.id::text AS earning_id, e.status::text AS status,
         e."expertSharePaise" - e."refundedSharePaise" AS owed_paise, e."holdUntilAt",
         p.id::text AS payment_id, p."createdAt" AS payment_created_at, p."isMockPayment",
         p."paymentMethod", p."paymentStatus"::text AS payment_status, p."paymentIntent",
         p."gatewayPaymentId", (p."refundOwedKey" IS NOT NULL) AS refund_owed
  FROM "ExpertEarnings" e JOIN "Payment" p ON p.id = e."paymentId"
  WHERE e."payoutId" IS NULL AND e.status IN ('READY', 'PENDING', 'HELD', 'PENDING_TRUST')
  UNION ALL
  SELECT 'organisation', e.id::text, e.status::text,
         e."orgSharePaise" - e."refundedAmountPaise", e."holdUntilAt",
         p.id::text, p."createdAt", p."isMockPayment",
         p."paymentMethod", p."paymentStatus"::text, p."paymentIntent",
         p."gatewayPaymentId", (p."refundOwedKey" IS NOT NULL)
  FROM "OrganizationEarnings" e JOIN "Payment" p ON p.id = e."paymentId"
  WHERE e."orgPayoutId" IS NULL AND e.status IN ('READY', 'PENDING', 'HELD', 'PENDING_TRUST')
  ORDER BY 1, 7;

  SELECT count(*) AS terminal_disputes_without_decision_time FROM "Dispute"
  WHERE "status" IN ('WON', 'LOST', 'CHARGE_REFUNDED', 'CLOSED') AND "decidedAt" IS NULL;
  ```

  The gate blocks when any query returns a row other than a zero count. The first count must be `0`. The second must return no row. The third must return no row, which is the expected result on a database that was wiped and rebuilt; a row there blocks the cutover even when the first two queries are clean, because a `READY` earning with no payout row is claimed by the first batch. The fourth count must be `0` (see the next bullet). If a row exists, the owner accounts for it by hand before the live keys go in: a row from sandbox testing is removed by the owner-run reset, and the decision is written against the cutover issue. A row is never left for the first batch to find. The third query lists `READY` rows, which the next batch claims, and `PENDING`, `HELD` and `PENDING_TRUST` rows, which can mature after the switch. Classify each row from `payment_created_at` against the recorded moment the live keys went in and, when `isMockPayment` is true, from its legs and the funding trail described above. A row with `paymentMethod` `NONE` stays in the inventory as a possible real obligation until that trail is traced; `isMockPayment` alone never moves it out.

- **Terminal disputes need a decision time (planned: applies once `Dispute.decidedAt` is pushed).** The fourth query reads `Dispute.decidedAt`, which arrives with the schema pull request 3046; until the owner has pushed that schema the column does not exist (`prisma/schema.prisma` has no `decidedAt` on `Dispute` today), so run the query only after the push. It must return `0` on the database intended for live keys. The reason is that the settlement code that comes with the column **(planned; neither is on this branch)** stamps `decidedAt` when it settles a dispute. A dispute decided before the column existed has no stamp, and that code treats such a row as already settled and never settles it again: a later bank delivery that supplies the deducted figure is recorded and flagged as a mismatch for a person, not booked. The owner's decision of 2 December 2026 was to gate and reset, not to write code for those rows, so the launch database must hold none. If the count is not `0`, the launch database is reset, or each listed row is resolved by hand against the gateway and the ledger and given its decision time, before the live keys go in. On 2 December the shared database held 11 such rows (2 `CLOSED`, 3 `LOST` and 6 `WON`), so the shared project fails this gate. They are test rows. The wipe removes them from the project that becomes production, and the dev project is seeded rather than copied, so this query must return `0` on production after the wipe.

### Gate 2: the chartered accountant's written answers, before any live payout

- **Precondition.** No expert payout is released live before the chartered accountant has answered in writing which TDS section applies to expert payouts (Section 194-O as an e-commerce operator, or Section 194J) and from which amount it applies. No organisation payout is released live before the written answer on the base an organisation payout is taxed on (the gross sale or the share the organisation receives). Both questions are in issue 2231 (questions 1 and 5), and issue 2992 (entry 2) describes the organisation difference.
- **Who.** The owner obtains the answers and records them against the cutover issue. An engineer then checks that the code does what the answer says.
- **What the two switches do.** Read from `resolveDueTds` in `lib/payments/payouts/expert-tds.ts` and `lib/feature-flags.ts`:
  - `TDS_ENGINE`: unset, or any value except `LEGACY`, runs the Section 194-O engine, which taxes the gross sale with the yearly ₹5,00,000 exemption for an individual or HUF with a verified PAN. `LEGACY` runs the older rule instead: a ₹50,000 yearly threshold on the cumulative net share, still at the 194-O rate.
  - `ENABLE_TDS_194O_GROSS`: unset, or any value except `"false"`, withholds on the gross. `"false"` is shadow mode: it withholds on the net share and records a `TDS_194O_GROSS_SHADOW_DIFF` event when that differs from the gross. It is read only while `TDS_ENGINE` is not `LEGACY`.
  - Neither switch selects Section 194J. The expert rail asks for the `194O` rate in `processSinglePayout` and `previewInstantPayout` (`lib/payments/payouts/payout-service.ts`), so neither switch can produce Section 194J. If the accountant answers 194J, a code change is needed first **(planned)**; no environment variable provides it.
  - The organisation rail reads neither switch. `createOrgPayoutBatch` (`lib/payments/payouts/org-payout-service.ts`) withholds a flat 0.1 percent (5 percent without a PAN) on the organisation's net share from the first rupee, and it does so when the batch is created, so a batch made before the answer carries the old base into approval.
- **Batches made before a change of base.** Owner decision of 2026-12-02: if the answer changes the organisation base, the pull request that changes `createOrgPayoutBatch` also cancels every unpaid organisation batch created under the old base, so its earnings are batched again under the new one **(planned; no cancel-and-rebuild path exists today)**. The weekly `create-payout-batch` job keeps creating batches while payouts are frozen, so such batches will exist. Paid batches are left alone; none can exist before the first live payout.
- **What to set.** If the answer is 194-O on the gross for experts, set neither switch: both defaults are that answer, and an unset variable cannot be mistyped into `LEGACY` or `false`. Confirm `TDS_ENGINE` is not `LEGACY` and `ENABLE_TDS_194O_GROSS` is not `"false"` in the Netlify production context. If the answer differs, the code changes first and this gate stays shut until that pull request is on `prod`.
- **Verify.** The written answers are linked in the cutover issue; the two variables read as above; and for an organisation, `createOrgPayoutBatch` withholds on the base the answer names, which a test with a gross of ₹10,000 and an organisation share of ₹7,000 pins. If the base changed, the query below also returns `0`: no unpaid organisation batch is older than the release that changed it (replace the timestamp with that release's time). See [TDS withholding](../40-payouts/06-tds-withholding.md).

  ```sql
  SELECT count(*) AS unpaid_org_batches_on_the_old_base
  FROM "OrganizationPayout"
  WHERE status IN ('PENDING', 'APPROVED')
    AND "createdAt" < TIMESTAMPTZ '2026-01-01 00:00:00+00';
  ```

### Gate 3: the RazorpayX debit account never changes while a payout is in flight

- **Precondition.** `RAZORPAYX_ACCOUNT_NUMBER` and the RazorpayX key are not changed while any payout is in flight, unless the payouts have been reconciled first.
- **In flight means** an `ExpertPayout` or `OrganizationPayout` whose status is `PROCESSING`: the payout has been claimed for sending (`APPROVED` to `PROCESSING`), and the gateway may or may not hold a transfer for it. It stays there until a webhook or reconciliation moves it to `COMPLETED`, `FAILED` or `CANCELLED`. A `COMPLETED` payout can still turn `REVERSED` if the bank returns the money, so keep the old account open until then. `APPROVED` rows are not in flight; they are sent from whichever account is configured when they are claimed.
- **Why.** Every RazorpayX call that creates or lists payouts sends the configured account number (`createPayout` and `listPayouts` in `lib/payments/payouts/razorpay-payouts.ts`), so a lookup under a new account answers "none" for a transfer that left the old one. The code never acts on that answer for a payout that may have been sent. Each payout records the account and key of its first send as a hash (`debitAccountHash`), with the fund account it went to (`sentFundAccountId`): the expert rail writes them when it stages the send, the organisation rail when it claims the payout. What a job does with a `PROCESSING` payout depends on that record:
  - **Recorded, and equal to the account and key configured now.** `handle-stuck-payouts` asks RazorpayX by reference (`findRazorpayPayoutByReference`). On "none" it sends the payout again in place: the row stays `PROCESSING`, the amount and the idempotency key are the ones of the first send, and after three sends or six days it is parked. Nothing is sent while `ENABLE_LIVE_PAYOUTS` is off. The row never goes back to `APPROVED`.
  - **Recorded under another account or key, or not recorded on a payout that may have been sent.** RazorpayX is not asked. `handle-stuck-payouts` and the organisation re-drive park the payout: it stays `PROCESSING` with its earnings linked, `needsReconciliationAt` is set, and the cause is `DEBIT_ACCOUNT_CHANGED` or `DEBIT_ACCOUNT_UNVERIFIED`. No job sends a parked payout again, fails it or puts it back to `APPROVED`. A payout that already has a gateway id is parked the same way, because a read by that id also requires the recorded account.
  - **Claimed but never staged (expert rail only; `netAmountPaise` is null).** This is the one row that still returns to `APPROVED`: on "none" it goes back to `APPROVED`, and at its third attempt it is failed and its earnings are released. That is safe because staging commits before any send, so a row with nothing staged sent nothing. The organisation rail has no such row, because it records the account at the claim.

  So changing the account or key with payouts in flight does not pay twice. It strands them. A parked payout ends in three ways, and after a change only the first is open. RazorpayX's own final webhook for it (processed, failed, cancelled or reversed; matched by gateway id, or by `reference_id` when the row has none) settles it and clears the mark, and after a change that webhook has to come from the old account. Or an administrator settles it through the door (`resolve-not-paid` or `resolve-paid` on `app/api/admin/payouts/[id]/route.ts`, and `app/api/admin/org-payouts/[id]/resolve/route.ts`), and the door asks RazorpayX only under the recorded account: while another is configured it refuses with `PAYOUT_SENT_UNDER_ANOTHER_DEBIT_ACCOUNT`, or with `PAYOUT_PREDATES_SEND_EVIDENCE` when none was recorded. The third way needs the recorded account and key to be the ones configured, so it works before a change or after they are put back: `reconcile-payout-status` reads every stale `PROCESSING` expert payout that has a gateway id, parked or not, and a verified final status from RazorpayX settles the payout through the webhook's handler and clears the mark. Under another account it reads nothing and reports the payout as held. No Back Office page lists or settles parked payouts. The list is an API call, `GET /api/admin/payouts?needsReconciliation=1` and `GET /api/admin/org-payouts?needsReconciliation=1`. Each parked payout also writes a `PAYOUT` `SystemEvent` (`PAYOUT_NEEDS_RECONCILIATION`), and `handle-stuck-payouts` names the ones it parks in the `parked` list of its result. The full rules are in [expert payouts](../40-payouts/03-expert-payouts.md).

  For example, a ₹2,500 expert payout is staged and sent from the old account on Monday and its reply is lost, so the row is `PROCESSING` with no gateway id. The account is changed on Tuesday without a drain. The next `handle-stuck-payouts` run that takes the row sees that it recorded the old account, asks RazorpayX nothing and parks it (`DEBIT_ACCOUNT_CHANGED`). The ₹2,500 is not sent from the new account and its earnings are not released; the expert is told once that the payout is delayed. It then waits for the old account's webhook, and the door refuses it while the new account is configured. Drained first (step 2), the same row is looked up under the old account and settled before the change.

  Whether RazorpayX also stops answering a lookup by payout id once the account or key pair changes was not checked against the gateway.

- **Who.** The owner, in the cutover window, with an administrator available.
- **Steps.** (1) Set `ENABLE_LIVE_PAYOUTS` to `false` and redeploy so no new run claims a row. (2) Wait until no `process-payouts` run that started before the redeploy is still running on System health: such a run keeps the flag value it loaded, and its `APPROVED` to `PROCESSING` claim filters on status only (`processApprovedPayouts` in `lib/payments/payouts/payout-service.ts`), so it can still claim a row after the redeploy. A request the old deployment had already accepted does the same: an administrator's disbursement (`POST /api/admin/payouts/process`, a run of up to 20 seconds under a two-minute lock) and an instant payout approved automatically (`POST /api/expert/payouts/instant`) send with the flag and the credentials their deployment loaded. Example: at 09:59:58 an administrator starts disbursing an approved ₹2,500 payout and the request is still checking the balance; a count taken at 10:00 shows nothing in flight, and the request claims the payout a moment later. So apply the freeze from 2.3 before step (1): every other administrator confirms they will not create, approve or disburse a payout until the change is finished, and an administrator turns on the stop switch (`POST /api/admin/payout-controls/stop`), which every claim on both rails reads from the database, whatever deployment serves it. After the redeploy wait at least five minutes, which is longer than the two-minute lock, on the primary host and on the standby host if one is deployed, so every request the old deployment accepted has finished or been cut off. Then run the query below twice, five minutes apart. Both runs must return `0` in all four columns: nothing in flight and nothing parked, on both rails. Then run the second query with the time of the redeploy: it lists every payout on either rail that changed since. A payout that entered `PROCESSING` after the redeploy was claimed by an old run or request; it is in flight, and the wait starts again. A parked payout is still `PROCESSING`, so it is counted in both of its rail's columns. Webhooks settle most rows within minutes; `handle-stuck-payouts` picks up a row on either rail only after it has been `PROCESSING` for 24 hours, so run it from the All jobs tab of System health once that age has passed. A row that stays `PROCESSING` is settled before going on, and never by editing the row. A parked one is settled by an administrator through the door, checked against the RazorpayX dashboard, while the old account and key are still configured, because the door refuses it afterwards. One that is not parked blocks the change until it settles or is parked. (3) Change `RAZORPAYX_ACCOUNT_NUMBER` or the key, allowlist and fund the new account, redeploy, and lift the stop switch (`POST /api/admin/payout-controls/resume`, with a fresh sign-in) with every expert other than the canary's paused or no other payout approved, as in 2.3. (4) Make the canary payout in 2.3, at least ₹250 (`PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT`) on the expert rail, before releasing anything else.

  ```sql
  SELECT (SELECT count(*) FROM "ExpertPayout" WHERE status = 'PROCESSING') AS expert_in_flight,
         (SELECT count(*) FROM "ExpertPayout"
           WHERE status = 'PROCESSING' AND "needsReconciliationAt" IS NOT NULL) AS expert_parked,
         (SELECT count(*) FROM "OrganizationPayout" WHERE status = 'PROCESSING') AS organisation_in_flight,
         (SELECT count(*) FROM "OrganizationPayout"
           WHERE status = 'PROCESSING' AND "needsReconciliationAt" IS NOT NULL) AS organisation_parked;
  ```

  ```sql
  SELECT 'expert' AS rail, id, status::text AS status, "updatedAt"
    FROM "ExpertPayout" WHERE "updatedAt" >= '<redeploy time, UTC>'
  UNION ALL
  SELECT 'organisation', id, status::text, "updatedAt"
    FROM "OrganizationPayout" WHERE "updatedAt" >= '<redeploy time, UTC>'
  ORDER BY "updatedAt";
  ```

- **If a payout is found parked after the change.** Do not edit the row, and do not release its earnings by hand. Wait for the old account's webhook. That webhook is signed by the account that sent the payout, so the old account's dashboard must still post to the endpoint in 1.3 and the route must still accept its secret (`RAZORPAYX_WEBHOOK_SECRET`, or the `_PREVIOUS` slot in 1.4). If no webhook settles the payout, stop and take its id to the owner: nothing in the application settles it while the new account is configured.

### Gate 4: end-to-end verification, before the payout flag

- **Precondition.** The end-to-end run in issue 3132, which includes the RazorpayX test-mode checks of issue 2993, is complete and its failures are fixed or accepted by the owner in writing. Until then, no payout call of the current code has reached the gateway.
- **Who.** The owner assigns it; the run changes no application code.
- **Verify.** Issue 3132 shows every lane passed, and the "before the flag" items of issue 2993 are ticked.

## Part 1: accepting real money (Razorpay)

### 1.1 Account (dashboard)

- Razorpay Payments is activated, and the settlement bank account is the platform's current account with a beneficiary name that matches the registered entity exactly.
- Once `PLATFORM_GSTIN` is set, the platform GSTIN is recorded on Razorpay, so the monthly fee invoices carry input tax credit. This is separate from the consumer and organisation tax invoices the platform mints itself. While the platform is unregistered there is no GSTIN to record. `postGatewayFee` (`lib/payments/ledger/gateway-fee.ts`) still books the GST part of every Razorpay fee to `GST_INPUT_CREDIT`, whatever the regime; whether an unregistered platform may carry it there or must expense it is a question for the accountant (owner choice pending).
- The payment methods the live account has enabled are the ones checkout offers: Standard Checkout shows the account's enabled methods, and `buildCheckoutOptions` (`lib/payments/client/checkout-options.ts`) only hides EMI where asked. Confirm UPI and cards are enabled (the tests in 1.6 use both) and record the enabled list against the cutover issue.
- International cards, if you accept them, are enabled and the cross-border limits are understood. The platform still settles in INR only; see [the gateway page](../10-money-in/04-razorpay-gateway-and-currency.md).
- The dashboard's Default Refund Speed no longer affects API refunds: every refund the app sends states `speed: "normal"` (`postRefund`, `lib/payments/core/razorpay.ts`), so no app refund pays the instant-refund fee.

### 1.2 Keys and the test-key guard

- Before the live keys go in, [Gate 1](#gate-1-a-separate-production-database-before-the-live-razorpay-keys) is met and the daily ops digest reads clean ([Part 3](#part-3-the-daily-ops-digest-reads-clean)). Live collection keys are what turn a standing config skip into a page, except the expected GST skips while `PLATFORM_GSTIN` is unset.
- Before the live keys go in, the payment alerts in [1.7](#17-sentry-alerts-for-payments) exist and each has sent its test notification, so the first live failure reaches a person.
- `RAZORPAY_KEY_ID` and `RAZORPAY_SECRET` hold the live pair (`rzp_live_...`). `NEXT_PUBLIC_RAZORPAY_KEY_ID` holds the same key id. A secret is never given a `NEXT_PUBLIC_` prefix. The live values are set on the production context only; every other context keeps the test pair ([9.1, item 4](#91-mandatory-at-go-live)).
- `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION` is deleted from production. While it is unset, `lib/payments/core/razorpay.ts` throws `RAZORPAY_TEST_KEY_IN_PRODUCTION` at boot if a test key ever reaches production; set to `true` it only logs, which is for a pre-launch deploy that must not move money.
- `RAZORPAY_WEBHOOK_SECRET` holds the live payment-webhook secret.
- `PLATFORM_GSTIN` holds the platform's GSTIN as soon as GST registration is granted. Until then `heal-consumer-invoices`, `gst-outward-register-export`, `irp-uploader` and `settle-invoice-accruals` record a config skip on every run (reason `PLATFORM_GSTIN not configured`), and checkout mints no consumer tax invoice. These skips are expected: the digest lists them as a note and `/api/health/jobs` does not page on them. After setting it and redeploying, run `heal-consumer-invoices` from the All jobs tab of System health and confirm its row is `completed`, then confirm `/api/health/jobs` no longer lists any of the four under `configSkips`. From then on any config skip pages. A malformed or other-state value fails these runs instead of skipping them. It may be set before the live keys: until `PAYMENTS_LIVE_FROM` has passed, every sale is a [test without a tax document](../40-payouts/11-practice-money-and-the-go-live-moment.md#tax-documents).
- **Unpaid practice invoices void themselves** in the daily `dunning` runs after `PAYMENTS_LIVE_FROM`, a limited number each run. Check every day until the query below returns only invoices that have a `TEST_INVOICE_LEFT` system event, and settle those by hand: they hold money. If the count stops falling, the run's log names the invoice that failed.

  ```sql
  SELECT id, "invoiceNumber", status FROM "OrganizationInvoice"
  WHERE status IN ('ISSUED', 'OVERDUE')
    AND ("issuedAt" < TIMESTAMPTZ '<PAYMENTS_LIVE_FROM>' OR "invoiceNumber" LIKE 'TEST\_%');
  ```

- **Practice sales that took a real number go to the accountant.** Once `PAYMENTS_LIVE_FROM` has passed, run the query below on production with the moment in every place. It must return no row. If it returns one, delete and renumber nothing: give the list to the accountant, who decides how each number is explained in the return. The monthly register leaves them out and lists them as `practiceDocuments` in its result.

  ```sql
  SELECT 'person' AS buyer, i."invoiceNumber", i."issuedAt", i."totalPaise"
  FROM "ConsumerInvoice" i
  WHERE i."suppliedAt" < TIMESTAMPTZ '<PAYMENTS_LIVE_FROM>'
  UNION ALL
  SELECT 'organisation', "invoiceNumber", "issuedAt", "totalPaise"
  FROM "OrganizationInvoice"
  WHERE "issuedAt" < TIMESTAMPTZ '<PAYMENTS_LIVE_FROM>' AND "invoiceNumber" NOT LIKE 'TEST\_%'
  UNION ALL
  SELECT 'person, credit note', n."creditNoteNumber", n."issuedAt", n."totalPaise"
  FROM "ConsumerCreditNote" n JOIN "ConsumerInvoice" i ON i.id = n."consumerInvoiceId"
  WHERE NOT n."isCommercial" AND i."suppliedAt" < TIMESTAMPTZ '<PAYMENTS_LIVE_FROM>'
  UNION ALL
  SELECT 'organisation, credit note', n."creditNoteNumber", n."issuedAt", n."totalPaise"
  FROM "CreditNote" n LEFT JOIN "OrganizationInvoice" i ON i.id = n."invoiceId"
  WHERE NOT n."isCommercial" AND n.status = 'ISSUED' AND n."creditNoteNumber" NOT LIKE 'TEST\_%'
    AND (COALESCE(i."issuedAt", n."issuedAt") < TIMESTAMPTZ '<PAYMENTS_LIVE_FROM>' OR i."invoiceNumber" LIKE 'TEST\_%')
  ORDER BY 3;
  ```

### 1.3 Webhooks (dashboard)

Both products post to the same endpoint, `https://<production-host>/api/webhooks/razorpay`, each signed with its own secret. Subscribe each live dashboard to exactly the events below, ticked one by one. Never tick a whole group such as `payment.*` or `payout.*`: a group adds events the dispatcher does not handle (for example `payment.authorized`), which it only logs as unhandled. The two lists are the `case` labels of the event switch in `app/api/webhooks/razorpay-dispatch.ts`, split by `isPayoutEventName`; `__tests__/payments/webhook-subscription-list.test.ts` fails when the switch and these two blocks differ, so a new handler and its subscription land together.

Razorpay Payments, signed with `RAZORPAY_WEBHOOK_SECRET` (14 events):

```text
payment.captured
order.paid
payment.failed
refund.created
refund.processed
refund.failed
refund.speed_changed
payment.dispute.created
payment.dispute.under_review
payment.dispute.action_required
payment.dispute.won
payment.dispute.lost
payment.dispute.closed
settlement.processed
```

`settlement.processed` is logged only: the dispatcher writes the settlement id, amount and UTR to the function log and changes no row. Settlements are matched by `reconcile-gateway-settlements`, which reads Razorpay's settlement report.

RazorpayX, signed with `RAZORPAYX_WEBHOOK_SECRET` (11 events):

```text
payout.initiated
payout.queued
payout.pending
payout.processed
payout.updated
payout.failed
payout.reversed
payout.rejected
payout.cancelled
fund_account.validation.completed
fund_account.validation.failed
```

The RazorpayX secret is tried only for `payout.*` and `fund_account.*` events (`isPayoutEventName`, `app/api/webhooks/razorpay/signature.ts`), so a leaked RazorpayX secret cannot forge a `payment.captured`. Set the monitored alert email on both dashboards: Razorpay retries a non-2xx answer with backoff for 24 hours, and a receiver that answers 503 while its database is unreachable keeps that retry alive. After 24 hours of failures Razorpay disables the webhook and emails the alert address, and the webhook stays off until someone enables it again in the dashboard ([Razorpay webhook best practices](https://razorpay.com/docs/webhooks/best-practices/)).

**Evidence.** For each dashboard, a screenshot of the subscribed event list, matching the block above, recorded against the cutover issue; and, after the tests in 1.6, the dashboard's delivery log showing each test event answered 2xx.

### 1.4 Rotating a webhook secret without downtime

Each secret has a grace slot. To rotate the payment secret: set `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` to the old value and `RAZORPAY_WEBHOOK_SECRET` to the new one, deploy, and only then change the secret in the Razorpay dashboard. Until the dashboard changes, events signed with the old secret still verify through the previous slot, and the route records a `WEBHOOK` `WARN` `SystemEvent` for every delivery that lands on the previous secret, so you know when it is safe to retire. Rotate the RazorpayX secret the same way with `RAZORPAYX_WEBHOOK_SECRET_PREVIOUS`. After the rotation, remove the previous value, then start a `reconcile-ledgers` run to confirm nothing was lost in the transition. Resolution lives in `resolveRazorpayPaymentSecrets` and `resolveRazorpayXSecrets`. API keys are rotated by replacing `RAZORPAY_KEY_ID` and `RAZORPAY_SECRET` and redeploying; a live key never goes into the repository. The inventory of every other production secret and the ordered rotation procedures are in the [secret rotation runbook](../../maintenance/09-secret-rotation-runbook.md).

### 1.5 Clear sandbox identities from the database

Razorpay rejects every test-mode identifier under a live key (`The id provided does not exist`). Production was rebuilt empty, on a new project, before the live keys ([Gate 1](#gate-1-a-separate-production-database-before-the-live-razorpay-keys)), so it holds no customer, contact or fund-account id. The normal step here is a check, not a reset. Immediately before the live keys go in (1.2), the owner runs this read-only query on the production database:

```sql
SELECT (SELECT count(*) FROM "User" WHERE "razorpayCustomerId" IS NOT NULL) AS customer_ids,
       (SELECT count(*) FROM "PayoutAccount"
         WHERE "razorpayContactId" IS NOT NULL OR "razorpayFundAccId" IS NOT NULL) AS consultant_payout_accounts,
       (SELECT count(*) FROM "OrganizationPayoutAccount"
         WHERE "razorpayContactId" IS NOT NULL OR "razorpayFundAccountId" IS NOT NULL) AS organisation_payout_accounts;
```

On the production project, built empty on 12 December 2026, the expected answer is `0`, `0`, `0`, and all three counts must be `0`. When they are, nothing else in this section is run.

A count above `0` means ids were minted on this database under a test key, for example by a checkout or a payout account added on the production site while it still held test keys. The reset below applies only then, and only if no live key (`rzp_live_...`, Razorpay or RazorpayX) has ever been set in an environment that points at this database. The owner confirms that key history, records it against the cutover issue, and runs the reset once, in the cutover window, before the live keys go in.

**Never run the reset once a live key has been set on this database.** It has no test-mode predicate, because nothing stored tells a test id from a live one, so it clears every stored gateway id. After a live key has minted any, it would drop the link to live customers and reset every verified payout account, and payouts to those accounts stop until each is verified again. In that case do not run it: stop, record the three counts against the cutover issue, and decide with the owner before any id is cleared.

```sql
BEGIN;
UPDATE "User" SET "razorpayCustomerId" = NULL WHERE "razorpayCustomerId" IS NOT NULL;
UPDATE "PayoutAccount"
   SET "razorpayContactId" = NULL, "razorpayFundAccId" = NULL, "isVerified" = false
 WHERE "razorpayContactId" IS NOT NULL OR "razorpayFundAccId" IS NOT NULL;
UPDATE "OrganizationPayoutAccount"
   SET "razorpayContactId" = NULL, "razorpayFundAccountId" = NULL,
       status = 'PENDING_VERIFICATION'
 WHERE "razorpayContactId" IS NOT NULL OR "razorpayFundAccountId" IS NOT NULL;
COMMIT;
```

`createRazorpayOrder` also clears a stale `User.razorpayCustomerId` and retries when Razorpay rejects a cross-mode customer id, so a missed row heals itself at the next checkout; the payout accounts do not, which is why the reset matters when the check finds rows.

### 1.6 Proof for collection: the live ₹1 tests

Run these right after the live keys go in (1.2), with the alerts in 1.7 on, before the site takes a real customer. They prove the live path end to end at the smallest amount Razorpay accepts: `createRazorpayOrder` (`lib/payments/core/razorpay.ts`) refuses an order below 100 paise.

**Setup.**

- A dedicated test expert and a dedicated test learner on production, both controlled by the owner.
- The ₹1 product is a paid trial. The test expert's mentorship plan has its trial switched on with a trial price of 100 paise (₹1) or 200 paise (₹2). The plan editor takes any whole-paise trial price from 0 (`trialPriceSchema` in `schemas/plans.ts`) at or above the platform floor `PlatformPricingConfig.minTrialPricePaise` (0 by default), whereas a 1:1 consultation cannot be priced below ₹499 (`lib/payments/pricing/price-bounds.ts`).
- Record **T0**, the UTC moment the live keys went in, against the cutover issue. The queries below and the rollback in 1.8 read from it.
- Refund every test payment, so no test earning is left for a payout batch. The ₹499 consultation that funds the payout canary in 2.3 is not one of these tests and is not refunded.
- A learner holds one live trial per expert at a time (`trial_one_blocking_per_pair_key`, `lib/trials/eligibility.ts`), and a cancelled trial frees the pair. So take each trial through to its refund (Test 2) before booking the next one, and cancel every test trial before its session time: a `COMPLETED` or `CONVERTED` trial also holds that index, so it blocks the pair for good.

**Test 1: a ₹1 checkout makes no tax invoice.** As the test learner, book the trial and pay 100 paise by UPI; after Test 2 has refunded it, book it again and pay by card. While `PLATFORM_GSTIN` is unset, each `Payment` is `SUCCEEDED` with `gstRegime` `UNREGISTERED` and a tax amount of `0`, and no `ConsumerInvoice` exists for it, because checkout mints none while the platform is unregistered:

```sql
SELECT p.id, p."paymentStatus", p."gstRegime", p."taxAmountPaise", p."gatewayPaymentId",
       (SELECT count(*) FROM "ConsumerInvoice" i WHERE i."paymentId" = p.id) AS invoices
FROM "Payment" p
WHERE p."userId" = '<test learner id>' AND p."createdAt" >= '<T0, UTC>'
ORDER BY p."createdAt";
```

**Test 2: a full refund makes no credit note, and the ledger balances.** As the test expert, cancel each test trial from its cancel dialog. An expert's cancel quotes the full amount; check the quote before confirming. Each `Refund` becomes `SUCCEEDED` through the live `refund.processed` webhook, no `ConsumerCreditNote` exists (there is no invoice to credit), and the ledger imbalance is `0`. The ledger has one `direction` and one `amountPaise` column per entry, not a debit and a credit column:

```sql
SELECT COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN "amountPaise" ELSE -"amountPaise" END), 0) AS imbalance_paise
FROM "LedgerEntry";
```

**Test 3: a failed attempt and an abandoned checkout.** Book the trial again, decline the first attempt in the UPI app, then pay on the same checkout: the `payment.failed` event is processed, the order ends with one capture and a `SUCCEEDED` `Payment`, and it is refunded as in Test 2. Last, book it once more and close the checkout without paying: Razorpay holds no payment for that order, and the unpaid trial holds the pair until the learner cancels it or `expire-unpaid-trials` ends it when its pay window lapses.

**Test 4: webhook evidence.** Each dashboard's delivery log shows every event for the test payments and refunds answered 2xx. In the database, no webhook since T0 is open or failed:

```sql
SELECT "eventType", count(*) AS received,
       count(*) FILTER (WHERE NOT "isProcessed" OR error IS NOT NULL) AS open_or_failed
FROM "WebhookEvent"
WHERE "receivedAt" >= '<T0, UTC>'
GROUP BY "eventType" ORDER BY "eventType";
```

`open_or_failed` is `0` on every row. Also, an unsigned delivery is refused: `curl -s -o /dev/null -w "%{http_code}" -X POST https://<production-host>/api/webhooks/razorpay -d '{}'` answers `400`.

**Test 5: the settlement at T+2.** Razorpay settles domestic payments on a T+2 working-day cycle by default ([Razorpay settlements](https://razorpay.com/docs/payments/settlements/)). Two working days after the tests, confirm in the dashboard that the settlement reached the current account in 1.1, net of fees and refunds. After the next `reconcile-gateway-settlements` run, every line for a test `pay_` or `rfnd_` id reads `MATCHED`; any other status is investigated before the payout canary in 2.3:

```sql
SELECT "entityId", type, status::text AS status, "matchedKind"::text AS matched_kind, "settlementId"
FROM "GatewaySettlementLine"
WHERE "fetchedAt" >= '<T0, UTC>'
ORDER BY "fetchedAt";
```

**Once `PLATFORM_GSTIN` is set and `PAYMENTS_LIVE_FROM` has passed.** Repeat Tests 1 and 2 once. The `Payment` then reads `gstRegime` `REGISTERED`, its `ConsumerInvoice` number is at most 16 characters, the full refund mints a `ConsumerCreditNote` whose number is at most 16 characters, and the ledger imbalance is still `0`.

### 1.7 Sentry alerts for payments

Money errors already carry tags. `reportSentryError` (`lib/observability/report.ts`) stamps a `subsystem` tag on every capture (`payments` on the payment and webhook paths, `checkout` on checkout), the Razorpay webhook route sets `subsystem` to `payments` on its scope, and a scheduled job that fails is reported once per window with `subsystem` `cron` and a `job` tag naming it (`cleanupFailure` in `lib/cron/cleanup-route.ts`). Nothing pages on these tags until the four issue alert rules below exist. Create each for the `production` environment only, because previews report to the same project as `preview` ([the observability system design](../../observability/00-system-design.md)), and have each email the owner.

1. **Payment errors.** When a new issue is created or a resolved issue regresses, if the tag `subsystem` is `payments` or `checkout` and the event's level is at least `warning`. Where the form has no "is in" match for a tag, make one copy of the rule per value.
2. **A payment issue that keeps firing.** When an issue is seen more than 5 times in one hour, if `subsystem` is `payments`. Sentry counts this per issue, not across the subsystem: five different payment issues seen once each do not trip it, and rule 1 covers those.
3. **Live-key misconfiguration.** When a new issue is created or a resolved issue regresses, if the event's message contains `Razorpay TEST key` or contains `RAZORPAYX_EGRESS_PROXY_URL is unset` (two message filters, any may match). The first text is in the boot guard's `RAZORPAY_TEST_KEY_IN_PRODUCTION` error (`lib/payments/core/razorpay.ts`) and in `RAZORPAYX_TEST_KEYS_IN_LIVE_MODE` from `getRazorpayPayoutsService` (`lib/payments/payouts/razorpay-payouts.ts`); the second is in the `RAZORPAYX_EGRESS_NOT_CONFIGURED` error of each refused RazorpayX call. A webhook whose signature fails is not a Sentry event: the route answers 400 `Invalid signature` and writes a `WEBHOOK` `WARN` `SystemEvent`, which no Sentry rule can see.
4. **Money jobs failing.** When a new issue is created or a resolved issue regresses, if `subsystem` is `cron`, the `job` tag is one of `handle-stuck-payouts`, `sweep-stuck-webhook-events`, `reconcile-payment-status`, `retry-auto-refunds` or `process-payouts` (one copy per job where the form has no "is in" match), and the level is at least `error`. The level filter leaves out the `warning` the job wrapper sends when a run cannot take its lock.

Create the rules in the Sentry UI (Alerts, Create Alert, Issues) or with the Sentry CLI's `sentry alert issues create` and its `--condition`, `--filter` and `--action` JSON, as in [the Sentry triage runbook](../../observability/sentry/04-triage-runbook.md); the Sentry MCP cannot create alert rules. Press "Send Test Notification" on each rule, confirm the email arrives, and record each rule's id against the cutover issue.

Alerts run on Sentry's free plan (email to one user). Sentry Team (~$26/mo, [Sentry pricing](https://sentry.io/pricing/)) adds more recipients and Slack if needed.

### 1.8 Rollback that keeps the live keys

Once a live payment exists, never switch back to test keys. Test keys cannot read, refund or reconcile a live payment, the live dashboards keep posting webhooks signed with the live secrets, and the boot guard refuses a test key in production unless `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION` is `true`. Roll back by stopping new money while the live keys, the webhooks and the reconcilers stay on.

- **R1: stop new bookings and payments with DEGRADED maintenance, keeping the live keys.** An administrator calls `POST /api/admin/maintenance` with `{"phase": "DEGRADED", "reason": "<at least 5 characters>"}` (`app/api/admin/maintenance/route.ts`). The edge middleware then refuses the money and booking writes listed in `WRITE_BLOCKED_IN_DEGRADED` (`lib/maintenance-edge.ts`), checkout and appointment cancels among them. Know what else it does:
  - Webhooks stay open, because `/api/webhooks/` is in `EXEMPT_PREFIXES`: a capture on an order that was already open still confirms, refunds and disputes keep settling, and `sweep-stuck-webhook-events` keeps re-driving stuck webhooks.
  - The operators' money doors close too: `/api/admin/refunds`, `/api/payments/*/recover` and `/api/admin/payouts` are in the same list, so no manual refund, capture recovery or payout batch can be made during R1.
  - The money jobs in `FINANCIAL_JOB_NAMES` (`lib/cron/financial-jobs.ts`) are held, among them `reconcile-payment-status`, `retry-auto-refunds`, `release-earnings`, `reconcile-orphaned-payments` and the payout jobs. A late capture's automatic refund waits until R1 ends, so keep R1 short.
  - End it with `DELETE /api/admin/maintenance` and the body `{"reason": "<at least 5 characters>"}`; a body without a reason is refused (`endSchema`).
- **R2: fix forward.** There is no checkout-only switch. A checkout defect is fixed by a hotfix pull request through the normal release, with R1 in place while it ships.
- **R3: payouts off.** Set `ENABLE_LIVE_PAYOUTS=false` and redeploy, as in the rollback under [2.3](#23-flip-canary-rollback). Collections are unaffected.
- **R4: test keys, only while no live payment exists.** Allowed only when this read-only count is `0` and the live dashboard shows no payment since T0:

  ```sql
  SELECT count(*) AS razorpay_payments_since_live_keys
  FROM "Payment"
  WHERE "paymentGateway" = 'RAZORPAY' AND "createdAt" >= '<T0, UTC>';
  ```

  Then put the test pair back in `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET` and `NEXT_PUBLIC_RAZORPAY_KEY_ID`, set `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION=true` again (without it `lib/payments/core/razorpay.ts` throws `RAZORPAY_TEST_KEY_IN_PRODUCTION` at module load, so every route that imports it fails), and redeploy with a cleared build cache, because the public key id is inlined at build. A count above `0` rules R4 out; use R1 to R3.

- **R5: a leaked secret.** Rotate it through the grace slots in [1.4](#14-rotating-a-webhook-secret-without-downtime) and the [secret rotation runbook](../../maintenance/09-secret-rotation-runbook.md); the live keys stay live.

A database restore is not a rollback once live money has moved: it rewinds the application's rows, not Razorpay's payments, refunds or settlements. After any restore, reconcile against the Razorpay dashboard from T0 before taking new payments.

## Part 2: paying out real money (RazorpayX)

Payouts stay frozen until `ENABLE_LIVE_PAYOUTS` is `"true"`. With it off, batches are still created and approved, but an approved expert payout is held in `APPROVED` (`processApprovedPayouts` returns nothing) and an approved organisation payout is not claimed (`processOrgPayout` reports `submittedToGateway: false`), so no money leaves. The expert rail reads the flag from `lib/feature-flags.ts` at build and boot, and the organisation rail reads `process.env.ENABLE_LIVE_PAYOUTS` per call, so set it through a redeploy. Flipping it makes the very next `process-payouts` run (hourly, see [scheduled money jobs](01-scheduled-jobs.md)) submit `APPROVED` payouts up to its per-rail limit, which is real money on the first run; Gates 2, 3 and 4 above and the checks below are hard gates.

```mermaid
flowchart TD
    A["ENABLE_LIVE_PAYOUTS false<br/>APPROVED payouts parked"] --> B["Sandbox proof<br/>org-payout-sandbox-smoke.ts"]
    B --> C{"Pre-flip checks<br/>all green?"}
    C -- no --> A
    C -- yes --> D["Set true and redeploy<br/>one canary payout of at least ₹250<br/>nothing else in the run"]
    D --> E["process-payouts claims it:<br/>PROCESSING then COMPLETED<br/>on payout.processed"]
    E --> F["Release the held payouts"]
    E -. rollback .-> G["Set false and redeploy<br/>submitted rows still settle by webhook"]
```

### 2.1 Pre-flip checks

- **RazorpayX account** is live, KYB is complete, and its balance covers the first batch. `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER` and `RAZORPAYX_WEBHOOK_SECRET` hold live values, and the webhook secret differs from `RAZORPAY_WEBHOOK_SECRET` and `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`. With the flag on nothing falls back to the checkout pair: a missing value holds every payout and pages `RAZORPAYX_LIVE_SETTINGS_MISSING` with its name. With the flag on, `getRazorpayPayoutsService` throws `RAZORPAYX_TEST_KEYS_IN_LIVE_MODE` for a test key, because a test key would let the ledger mark payouts `COMPLETED` while no bank account is ever debited.
- **Static egress.** Live RazorpayX APIs answer only allowlisted source IPs, and Netlify has no static egress. `RAZORPAYX_EGRESS_PROXY_URL` must be set: without it every payout call with a live key refuses with `RAZORPAYX_EGRESS_NOT_CONFIGURED`. A missing proxy is not a Sentry error: the daily ops digest lists it under "Config skips", as a note until `ENABLE_LIVE_PAYOUTS` is `true` and as a standing item after. The proxy is bought when its trigger fires, and at the latest before the first live payout ([owner decision of 2026-11-01](../../decisions/2026-11-01-observability-gaps-and-launch-posture.md), refined by [the 2026-11-11 levers record](../../decisions/2026-11-11-cfo-csmo-levers.md)); the trigger is kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend). The vendor is open: any fixed-IP proxy works, because the code reads only the URL.
  1. Buy a static-egress proxy and copy its proxy URL and its static egress addresses. It must be an HTTP or HTTPS forward proxy that supports `CONNECT`, because the payout client sends through undici's `ProxyAgent` (`lib/payments/payouts/razorpay-payouts.ts`); QuotaGuard Static or Fixie's HTTP proxy fit, a SOCKS-only product does not.
  2. Set `RAZORPAYX_EGRESS_PROXY_URL` to the proxy URL in the Netlify production environment (Functions scope) and redeploy. The `ProxyAgent` in `lib/payments/payouts/razorpay-payouts.ts` then routes every RazorpayX call through it.
  3. Add every egress address to the RazorpayX API allowlist.
  4. Make the canary payout in 2.3, at least ₹250 (`PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT`) on the expert rail. A `RAZORPAYX_EGRESS_NOT_CONFIGURED` refusal means the variable is missing. An authentication error can mean either wrong live keys or a missing allowlist entry, so first confirm `RAZORPAYX_KEY_ID` and `RAZORPAYX_KEY_SECRET` are the live pair, and only then check that the proxy's egress addresses are on the allowlist.
- **Payout accounts verified** for every payee in the first batch: `PayoutAccount.isVerified` for experts and `OrganizationPayoutAccount.status = VERIFIED` for organisations. RazorpayX test mode does not run penny-drop or reverse-penny-drop, so an account "verified" on a preview was verified by hand and must be verified again after the purge in 1.5.
- **A live ₹1 reverse penny drop proves verification.** After the static egress steps above (the validation is a RazorpayX call, so it refuses without the proxy), the test expert from 1.6 adds a payout account by UPI from a phone: `POST /api/expert/payout-accounts/reverse-penny-drop` starts a `upi_intent` validation (`startReversePennyDrop`, `lib/payments/payouts/reverse-penny-drop.ts`), the expert pays ₹1 from the UPI app, and RazorpayX refunds it. The app's poll (`GET /api/expert/payout-accounts/reverse-penny-drop/[validationId]`) or the `fund_account.validation.completed` webhook, whichever lands first, saves the account. Confirm the webhook verified under `RAZORPAYX_WEBHOOK_SECRET` and was processed, and the new `PayoutAccount` row has `isVerified` true. On the organisation rail the same webhook sets `OrganizationPayoutAccount.status` to `VERIFIED` and stamps `verifiedAt`; that table has no `isVerified`. Use the owner's own account, because the payout canary in 2.3 pays to it.
- **RazorpayX's own approval workflow is off for API payouts.** RazorpayX can make a payout above a set amount wait for a checker inside RazorpayX, and its approval workflow applies to API payouts by default; switching it off later rejects every payout waiting there ([RazorpayX approval workflow](https://razorpay.com/docs/x/manage-teams/approval-workflow/)). A payout this code sends would then sit at RazorpayX, out of sight of the reconcilers, and could be rejected in bulk. In the live RazorpayX dashboard, open the approval workflow settings and confirm no workflow covers payouts made through the API, and record who checked and when here. The workflow is not available in test mode, so only the live account can be checked. The platform's own approval is the risk gates (below).
- **Payout controls are at their starting values.** `GET /api/admin/payout-controls` reads `payoutsStopped: false`, `autoApproveLimitPaise: 0`, `perPayoutCapPaise: 500000`, `platformDailyCapPaise: 2500000` and `expertDailyCapPaise: 1000000` (`stored: false` until an administrator first changes one). With the limit at ₹0 no payout on the expert rail is approved without a person, on the batch or on "Get paid now" ([expert payouts](../40-payouts/03-expert-payouts.md#the-stored-controls)). The owner raises the limit only after the canary and the friendly-experts stage, through `PATCH /api/admin/payout-controls`.
- **Payout constants are set.** The consultation hold (`PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.CONSULTATION`) covers the 48-hour scope-claim window of the public promise, and `NEW_EXPERT_EXTRA_HOLD_DAYS`, `NEW_EXPERT_LIFETIME_SHARE_PAISE` and `MINIMUM_PAYOUT_AMOUNT` hold the approved values from Notion (Familiarise / Finance and Pricing / Finance Lever Register); all four live in `lib/payments/payouts/constants.ts` and change only through a reviewed code pull request. Set them before the first live payment: `computeHoldUntil` (`lib/payments/payouts/earnings-hold.ts`) stamps each earning's `holdUntilAt` when the earning is created, so a later change to the hold does not move earnings that already exist. If live payments were taken before the change, review those earnings' saved hold dates (and any approved payouts) before enabling payouts. The batch runs weekly (`create-payout-batch`), and no page or email may promise a faster payout.
- **Per-format minimum prices.** `lib/payments/pricing/price-bounds.ts` holds the 1:1 floor and the floor for short packs (≤ 4 weeks), enforced when a consultation or mentorship plan is created or edited; trials keep their own floor, `PlatformPricingConfig.minTrialPricePaise`. Checkout charges the saved plan price and does not re-check the floor, so a plan saved before the floor existed keeps its price. On the production database, before taking real money, run this read-only query in the Supabase SQL editor; it lists every live consultation plan and every short pack (`durationInWeeks` set and at most 4) priced below its floor. Fix the price with the expert, or archive the plan, until it returns no rows. The numbers in it copy `price-bounds.ts`; if the file has changed, update the query from it first.

  ```sql
  -- Read-only. Floors copied from lib/payments/pricing/price-bounds.ts; minutes round half up like Math.round.
  WITH plan AS (
    SELECT 'CONSULTATION' AS kind, id, title, "expertProfileId", "pricePaise",
           floor("durationInHours" * 60 + 0.5)::int AS minutes, 1 AS sessions
    FROM "ConsultationPlan"
    WHERE "archivedAt" IS NULL
    UNION ALL
    SELECT 'SHORT_PACK', id, title, "expertProfileId", "pricePaise",
           floor("sessionDurationInHours" * 60 + 0.5)::int, "totalSessions"
    FROM "MentorshipPlan"
    WHERE "archivedAt" IS NULL
      AND "durationInWeeks" IS NOT NULL
      AND "durationInWeeks" <= 4
  ), floored AS (
    SELECT plan.*,
           CASE
             WHEN kind = 'CONSULTATION' THEN session_min
             ELSE ceil(session_min * sessions * 7500 / 1000000.0) * 100
           END AS min_paise
    FROM plan,
         LATERAL (SELECT CASE
                    WHEN minutes <= 30 THEN 49900
                    WHEN minutes <= 45 THEN 79900
                    WHEN minutes <= 60 THEN 99900
                    ELSE ceil(99900 * minutes / 6000.0) * 100
                  END AS session_min) s
  )
  SELECT kind, id, title, "expertProfileId", "pricePaise", min_paise
  FROM floored
  WHERE "pricePaise" < min_paise
  ORDER BY kind, "expertProfileId", "pricePaise";
  ```

- **PAN and TDS.** Gate 2 is met. Every payable expert has a verified PAN, otherwise withholding uses the no-PAN rate. Confirm `TDS_ENGINE` is not `LEGACY` (unset is correct) and `ENABLE_TDS_194O_GROSS` is not `"false"`; the organisation rail reads neither. See [TDS withholding](../40-payouts/06-tds-withholding.md).
- **Idempotency.** Every payout carries its deterministic idempotency key so a retry cannot pay twice; the schema makes it unique.
- **Reconcile is clean:** `reconcile-ledgers` reports `ok: true` with no unbaselined findings, including `ORG_PAYOUT_TOTAL_MISMATCH`.
- **Monitoring is on:** `handle-stuck-payouts` and the webhook sweep report to Sentry, and rule 4 in [1.7](#17-sentry-alerts-for-payments) alerts on them.
- **The Better Stack responder seat is bought when its trigger fires.** Until then Better Stack stays on the free plan (3-day logs, email and Slack alerts); the trigger for the responder seat and the Telemetry Nano bundle is kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend). Once the seat exists, add phone and SMS to the five money backlog alerts (`refundsOwed`, `payoutsStuck`, `dunningNotices`, `disputesDue`, `parkedCaptures`) described in the [Better Stack setup guide](../../maintenance/00-betterstack-setup.md#owner-step-the-oldest-pending-age-alerts). Without it those five alert by email and Slack, and someone must read them daily.
- **The job-freshness monitor exists and is green.** A Better Stack uptime monitor polls `https://familiarisenow.com/api/health/jobs` every 5 minutes with `Authorization: Bearer <CRON_SECRET>` and alerts on any non-2xx status (keyword `"healthy":false` as a belt). It exists since 2026-11-05 (monitor `familiarise job fleet probe (prod)`; see [the detector rollout decision](../../decisions/2026-11-05-detector-rollout-and-redundancy.md)). At launch, confirm it still shows Up, is not paused, and that its body reads `"healthy":true`; the [runbook](../../maintenance/00-betterstack-setup.md#runbook-create-the-better-stack-monitor-owner-step-done-2026-11-05) recreates it.
- **Better Stack backlog alerts are unmuted.** The freshness alert and the seven backlog alerts were created paused on 2026-11-05 (ids in the [runbook](../../maintenance/00-betterstack-setup.md#owner-step-the-oldest-pending-age-alerts)). The owner unpaused all eight on 24 December 2026, before the go-live data reset, after a two-day replay showed no incident. If QA rows fire one, clear the rows; do not pause it again. The digest cannot see these Telemetry alerts, so tick each one off here:
  - [x] `Ticker telemetry stale` (the tick-summary freshness alert)
  - [x] `Backlog: refundsOwed`
  - [x] `Backlog: payoutsStuck`
  - [x] `Backlog: dunningNotices`
  - [x] `Backlog: disputesDue`
  - [x] `Backlog: webhookEvents`
  - [x] `Backlog: emailRetries`
  - [x] `Backlog: notificationRetries`
  - [ ] `Backlog: parkedCaptures` (not created yet: create it paused with the others' settings, threshold above 0 s, **If data is missing** set to start an incident)

### 2.2 Sandbox proof

Run `npx tsx scripts/smoke/org-payout-sandbox-smoke.ts` with a RazorpayX test key and the flag off. It refuses to run otherwise, and it writes one throwaway organisation and payout to the database `.env` names and deletes them, so run it deliberately. It asserts that an organisation payout on any rail but RazorpayX is refused, that with the flag off `processOrgPayout` makes no gateway submission and leaves the payout unclaimed, and that the test credentials authenticate with a read-only balance call. A real sandbox submission, to see `payout.processed` arrive and `markOrgPayoutCompleted` fire, is a manual step against the RazorpayX sandbox host.

### 2.3 Flip, canary, rollback

**When the canary can run.** The canary needs a `READY` expert earning of at least ₹250 (`PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT`, 25,000 paise) net of refunds, so it needs a real sale that is not refunded. It is funded by an owner-paid ₹499 consultation with the test expert from 1.6, booked on the day the live keys go in and not refunded. Its earning is paid to the owner's own account verified in 2.1, so the money returns to the owner less Razorpay's fee, the platform fee and TDS.

- **How much must be sold.** The expert's share is the sale less the platform fee of the approved `PlatformFeeSchedule` (`readActiveFeeSchedule`, `lib/payments/pricing/platform-fee.ts`), so the sales needed are ₹250 ÷ (1 − fee). At the 20% fallback that applies while no schedule is approved, that is about ₹313; a ₹499 consultation leaves a share of ₹399.20.
- **When the earning matures.** `computeHoldUntil` (`lib/payments/payouts/earnings-hold.ts`) holds an earning until the later of its capture and its last session's end, plus `PAYOUT_CONSTANTS.HOLD_PERIOD_HOURS.CONSULTATION` (48 hours), and `withNewExpertHold` adds `NEW_EXPERT_EXTRA_HOLD_DAYS` (3 days) for a new expert, which the test expert is. So the earning becomes `READY` about five days after the session ends, once `release-earnings` has run. For example, a consultation that ends on Monday at 18:00 IST matures on Saturday at 18:00 IST.
- **The earliest date is the latest of** that maturity, Gate 2 (the accountant's written TDS answer), the static egress and the reverse penny drop in 2.1, and Gates 3 and 4. The canary is minted by `POST /api/admin/payouts` (step 1), not by the weekly `create-payout-batch`, so the Monday batch does not set the date.
- **The test expert needs a verified PAN.** Without one the canary is withheld at the no-PAN rate (see "PAN and TDS" in [2.1](#21-pre-flip-checks)).
- **What does not shorten it.** Lowering `MINIMUM_PAYOUT_AMOUNT` does not move the hold. A ₹1 payout sent by hand from the RazorpayX dashboard is optional: it proves the bank route and the debit account, not the application's payout state or journal, so it never replaces the canary.

1. **Make the canary: one expert payout of at least ₹250.** The expert rail creates no payout below `PAYOUT_CONSTANTS.MINIMUM_PAYOUT_AMOUNT` (₹250, 25,000 paise, in `lib/payments/payouts/constants.ts`): `mintExpertPayout` (`lib/payments/payouts/payout-service.ts`) sums the expert's `READY` earnings net of refunds and creates nothing below that amount, so a ₹1 earning alone never becomes a payout and cannot prove the payout state and journal. Pick an expert with a default, verified payout account whose `READY` earnings, net of refunds, total at least ₹250, and mint a batch for that expert only: the admin batch action (`POST /api/admin/payouts`, `app/api/admin/payouts/route.ts`) with the body `{ "expertProfileIds": ["<that expert's profile id>"], "reason": "<why: the payout canary>" }`. The field is an array of one to 200 ids (`adminPayoutBatchSchema` in `schemas/payouts.ts`), and the door requires a reason of at least five characters (`withOpsAction`); a body with a singular `expertProfileId`, or with no reason, is refused with a 400 and mints nothing. The payout takes the expert's batchable earnings, oldest first, up to the cap per payout (₹5,000 to start), so a ₹1 earning and a ₹250 earning become one ₹251 payout (before TDS). With the automatic-approval limit at ₹0 the canary is created `PENDING`, held as `FIRST_PAYOUT` and `ABOVE_AUTO_LIMIT`; the operator approves it at `POST /api/admin/payouts/[id]` with `approve`. The administrator who created the batch may approve it, whatever the number of administrators; the approval writes one `payout.approve` ops-log row. The organisation rail has no application minimum (`createOrgPayoutBatch` refuses only a net payout of ₹0 or less), but the canary is the expert payout.
2. **Make sure nothing else is in the run.** Once the flag is on, the hourly `process-payouts` run sends every expert payout in `APPROVED_PAYOUT_WHERE` (status `APPROVED` with `retryCount` below `PAYOUT_CONSTANTS.MAX_RETRY_ATTEMPTS`, which is 3; `processApprovedPayouts`) and claims every `APPROVED` organisation payout without `platformHeldAt` (`processPendingOrgPayouts` in `lib/payments/payouts/org-payout-service.ts`). An organisation payout is kept out by leaving it `PENDING` or by a platform hold (`holdOrgPayout`, through `app/api/admin/org-payouts/[id]/hold/route.ts`). An expert payout is kept out by pausing its expert (`POST /api/admin/payout-controls/experts/[expertProfileId]/pause`): `rejectPayout` cancels only a `PENDING` one, and nothing moves an `APPROVED` one back. The stop switch holds every `APPROVED` payout on both rails, the canary's too, so it is no way to send the canary alone. So **zero other runnable approved expert payouts is a condition of proceeding**: an approved payout of a paused expert is held at its claim and is not runnable, and a `PENDING` one stays out only while nobody approves it. With the limit at ₹0 the weekly `create-payout-batch` (Mondays) creates every expert payout `PENDING`, so it adds nothing to the run. Immediately before the redeploy, run this read-only query on the production database. Both counts must be `0`; if the first is not, pause that payout's expert or do not flip, and take it to the owner.

   ```sql
   SELECT (SELECT count(*) FROM "ExpertPayout"
             JOIN "ExpertProfile" ep ON ep.id = "ExpertPayout"."expertProfileId"
           WHERE "ExpertPayout".status = 'APPROVED' AND "ExpertPayout"."retryCount" < 3
             AND ep."payoutsPausedAt" IS NULL
             AND "ExpertPayout".id <> '<canary payout id>') AS other_runnable_expert_payouts_in_the_run,
          (SELECT count(*) FROM "OrganizationPayout"
           WHERE status = 'APPROVED' AND "platformHeldAt" IS NULL) AS organisation_payouts_in_the_run;
   ```

3. **Freeze every door that can approve a payout until the canary settles.** The query counts payouts that exist; it cannot see one made after it. With the limit at ₹0 nothing is approved without a person, so the window is a freeze on approval that people keep:
   - **Who announces it.** The operator running the canary (the owner) names the window's start in the operations channel before step 4 and writes the time down as `<window start>` in UTC; step 5 reads from it. The window ends when step 6 is done.
   - **Who is in Back Office payouts.** Only an `ADMIN` account can act there (`payouts.manage` is `ADMIN_ONLY` in `lib/auth/backoffice-permissions.ts`). List them with `SELECT id, name FROM users WHERE role = 'ADMIN' AND banned = false;` and have each one other than the operator confirm in the channel that they will not create or approve a payout until the window ends. Nothing in the application shows who has the page open, so this confirmation is the control and step 5 is the check on it.
   - **Manual batch creation.** `POST /api/admin/payouts` (the action `payout.batchCreate`) mints a batch for any experts an admin names. With the limit at ₹0 every payout it creates is `PENDING`; nobody creates a batch after the canary's own until the window ends, so step 5's list stays short.
   - **A manual approval.** `approve` on `app/api/admin/payouts/[id]/route.ts` moves a `PENDING` expert payout to `APPROVED`, and `app/api/admin/org-payouts/[id]/approve/route.ts` does the same for an organisation payout. Nobody approves a payout, instant or batch, on either rail until step 6.
   - **Get paid now.** `createInstantPayout` (`POST /api/expert/payouts/instant`) is refused while the flag is off. Once it is on, any expert with `READY` earnings can ask for an instant payout; a payout no risk gate holds is sent in the same request, without waiting for `process-payouts`. With the limit at ₹0 every instant request is created `PENDING` and waits for an admin, so nothing is sent. Confirm the limit with `GET /api/admin/payout-controls` immediately before the redeploy.
   - **An organisation's own request.** An organisation's finance role can create a payout for its organisation (`POST /api/organizations/[orgId]/payouts`). It is created `PENDING` and goes nowhere without the admin approval frozen above; it will appear in step 5's list as `PENDING`.
4. Set `ENABLE_LIVE_PAYOUTS=true` in the production environment and redeploy, with the automatic-approval limit still at ₹0.
5. Watch the canary go `PROCESSING` then `COMPLETED`, and confirm the live `payout.processed` webhook arrived, the bank reference is stored and the ledger imbalance is `0`. Compare the fall in the RazorpayX balance with the canary's `CASH` lines: they must match to the paisa, [the fee](../40-payouts/04-razorpayx.md#razorpayxs-own-fee-on-a-payout) included, and a gap of exactly the GST means that `fees` leaves `tax` out. Then prove nothing else moved. Counting rows still `APPROVED` is not enough: an unintended payout that already reached `PROCESSING` or `COMPLETED` leaves that count at zero. List every payout created or changed since `<window start>` on both rails, whatever its status:

   ```sql
   SELECT 'expert' AS rail, id, status::text AS status, "createdAt", "approvedAt", "processedAt", "updatedAt"
     FROM "ExpertPayout"
    WHERE "createdAt" >= '<window start>' OR "updatedAt" >= '<window start>'
   UNION ALL
   SELECT 'organisation', id, status::text, "createdAt", "approvedAt", "processedAt", "updatedAt"
     FROM "OrganizationPayout"
    WHERE "createdAt" >= '<window start>' OR "updatedAt" >= '<window start>'
    ORDER BY "createdAt";
   ```

   Tick the canary's id against the list. The only row that may have left `PENDING` or `APPROVED` is the canary. Any other row that is `PROCESSING`, `COMPLETED`, `FAILED` or `REVERSED`, or that was `APPROVED` inside the window, is a payout the window did not intend: stop, roll back as below, and take every such id to the owner before anything else is released. A `PENDING` row created in the window (an instant request, an organisation's own request) is expected and waits for step 6. Then read who acted: `SELECT "createdAt", "actorUserId", action, "targetKind", "targetId" FROM "OpsActionLog" WHERE surface = 'payouts.manage' AND "createdAt" >= '<window start>' ORDER BY "createdAt";` must show the canary's `payout.batchCreate` and nothing else that creates or approves.

6. Run `reconcile-ledgers` and expect no unbaselined findings, then release the rest: lift each organisation platform hold (`app/api/admin/org-payouts/[id]/release/route.ts`) and each expert pause, and approve the waiting payouts, including any instant request made during the window. Raise the automatic-approval limit only when the owner decides, through `PATCH /api/admin/payout-controls`; no redeploy is needed.

**Rollback:** to stop money leaving at once, an administrator turns on the stop switch (`POST /api/admin/payout-controls/stop`, a reason, no fresh sign-in): nothing is minted and no `APPROVED` payout on either rail is claimed, and nothing is rejected. Then, for the credential posture, set the flag to `false` and redeploy. New runs stop submitting, and a payout already `PROCESSING` is not sent again while the flag is off (the retry in place passes the same send gate); payouts already submitted keep settling through their webhooks, because a transfer cannot be un-sent. A wrong disbursement is recovered by the clawback path, which nets the amount against the payee's future payouts; see [organisation payouts and clawbacks](../40-payouts/05-org-payouts-and-clawbacks.md). A row stuck in `PROCESSING` with no terminal webhook is polled by `handle-stuck-payouts`.

**Changing the RazorpayX debit account (`RAZORPAYX_ACCOUNT_NUMBER`) or the RazorpayX key:** avoid it while a payout is in flight. Each payout records the account and key its first send went out under (`debitAccountHash`), and no reference lookup or retry runs under a different one: a staged payout with no gateway id that recorded another account, or none, is parked (`DEBIT_ACCOUNT_CHANGED`, `DEBIT_ACCOUNT_UNVERIFIED`) and must be settled through the operator door against the statement of the account it was sent from. So before the change, confirm no `ExpertPayout` or `OrganizationPayout` is `PROCESSING` without a gateway payout id, and settle any that is (`needsReconciliation=1` lists the parked ones) against the old account's statement; a retiring deploy that sends after the switch is caught by the same record. Payouts staged before the column existed record nothing: they are parked (`DEBIT_ACCOUNT_UNVERIFIED`), listed under `needsReconciliation=1`, and the door refuses both outcomes for them (`PAYOUT_PREDATES_SEND_EVIDENCE`) until an audited resolution exists. No such payout can exist where `ENABLE_LIVE_PAYOUTS` has never been `true`: with it off, neither rail claims a payout (`processApprovedPayouts` returns before any claim, and `processOrgPayoutClaim` claims nothing), so nothing is ever staged or sent. Whether the flag was ever set in production is not shown by the code; check the environment's history before go-live. The job records the account on its first tick after `RAZORPAYX_ACCOUNT_NUMBER` is set, when nothing is staged yet; confirm the first `handle-stuck-payouts` run shows a `checkpoint` before the first disbursement.

## Part 3: the daily ops digest reads clean

The [daily ops digest](../../maintenance/00-betterstack-setup.md#daily-ops-digest-and-its-heartbeat) lists everything that is parked, held or muted. Before the first live key, its latest email must show:

- **Zero unexpected config skips.** The "Config skips" section lists no item. While `PLATFORM_GSTIN` is unset, the section carries only the note "Expected while unregistered for GST: …" (`heal-consumer-invoices`, `gst-outward-register-export`, `irp-uploader` and `settle-invoice-accruals`; `generate-subscription-invoices` logs the skip but records a completed run). Between live collection keys and live payouts it also carries the note "Expected until payouts go live: RAZORPAYX_EGRESS_PROXY_URL not configured." Once `RAZORPAY_KEY_ID` is live, the probe pages on the first unexpected config skip: any paging job whose newest run is a skip for a missing setting makes `/api/health/jobs` answer 503 (`STANDING_CONFIG_SKIP`) at once. Set each other missing setting, redeploy, run the skipping jobs and then `ops-digest` from the All jobs tab of System health, and confirm the section lists no item.
- **No paused or muted Better Stack monitor or heartbeat.** For each one the "Better Stack" section lists, unmute it or resume it, and record the date here:
  - [ ] every monitor and heartbeat in the digest's "Better Stack" section is active (list each by name in the cutover issue)
- **`EMAIL_DELIVERY_MODE=live`.** The "Settings" line reads `EMAIL_DELIVERY_MODE: live`. Any other value holds every email to a domain other than ours and the allowlist; the "Held email" line counts what it held in the last 24 hours.
- **The digest heartbeat and the second watcher exist.** The "ops digest" Better Stack heartbeat is Up, and the Sentry uptime monitor on `/api/health/jobs` shows a recent successful check.
- **Release lag is known, or knowingly unknown.** `GITHUB_RELEASE_LAG_TOKEN` is optional by owner decision (2026-11-05), so the "Release lag" section may read "Unknown" and nothing pages. If it does, record that a held release is then caught only by reading the digest and the deploy list. Create the token when releases become routine enough that a held one would go unnoticed. A commit count also needs `BUILD_SHA`, which `next.config.mjs` inlines only when the host provides `COMMIT_REF` (Netlify) or `VERCEL_GIT_COMMIT_SHA` (Vercel), and a successful GitHub read; a host with neither, such as a plain Docker build, stays "Unknown".

## Part 4: notifications (Resend and Novu)

Email and in-app notifications do not move money, but a wrong cutover silently drops mail or rings a bell twice. The full runbook is [the notifications pre-production checklist](../../notifications/05-pre-production-checklist.md); this part lists the steps that belong to the cutover.

### 4.1 Resend domains and webhook

- [ ] Both sending subdomains, `mail.familiarisenow.com` and `news.familiarisenow.com`, show as verified in Resend (region `ap-northeast-1`), with the DKIM, return-path MX, SPF and `rsend` CNAME records live in Netlify DNS ([Domains and DNS records](../../deployment/README.md#domains-and-dns-records)).
- [ ] The one Svix webhook, `https://<production-host>/api/webhooks/resend`, is enabled and subscribed to exactly `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`, `domain.updated` and `domain.deleted` (set 2026-11-07). Its signing secret is stored as `RESEND_WEBHOOK_SECRET` in the production context. Check this in the dashboard or with `mcp__resend__list-webhooks`, not from the code: the handler also understands `contact.*` and `domain.created`, but the app does not use Resend Contacts, so those are deliberately not subscribed.
- [ ] Vendor-side settings match this list. The code cannot show them, and they drifted unnoticed before 2026-11-07. Check the webhook events above, Novu Production HMAC on the In-App integration (4.2), the DMARC report-authorisation TXT `familiarisenow.com._report._dmarc` on `practitionist.com` (`v=DMARC1`), Netlify's "contains secret values" flag on `RESEND_API_KEY`, `NOVU_DEVELOPMENT_KEY` and `NOVU_PRODUCTION_KEY`, a `dev` context that holds only the non-production `RESEND_API_KEY`, and a sending-only production Resend key ([9.1, item 2](#91-mandatory-at-go-live)).
- [ ] Resend is on Pro before `EMAIL_DELIVERY_MODE=live` ([9.1, item 2](#91-mandatory-at-go-live)). The Free plan stops sending at 100 emails a day ([Resend billing guardrails](../../../.claude/skills/billing-guardrails/references/resend.md)).
- [ ] Then flip `EMAIL_DELIVERY_MODE=live` ([Part 3](#part-3-the-daily-ops-digest-reads-clean)). Until it is live, mail to outside recipients is held as `DEAD_LETTER` `held:pre-launch`.

### 4.2 Novu Production at the release promotion

**Done on 2026-11-08**, in the same window as the promotion of "Release 2026-11-08". The sync ran only after the release, because old production code still wrote subscriber preferences and an earlier sync would have fought it. Nothing here needs repeating before launch.

1. Stray native mutes: the dry run found 0 mutes across 86 subscribers, so there was nothing to apply.
2. `npm run novu:sync -- --env production` applied all 16 families.
3. `npm run novu:check -- --env production` was clean on two runs (08:29 and 08:34 UTC). Novu's read API serves stale workflows for about three minutes after a sync, so wait five minutes and expect two clean runs in a row after any future sync.
4. Mirrored profile data: 24 of the 86 Production subscribers still carried the email, names, phone, avatar and `data` flags that the old mirror copied on; they were scrubbed and the follow-up dry run showed 0. Development was scrubbed on 2026-11-07 (333 of 712 subscribers).
5. "Security HMAC encryption" is on for the Novu In-App integration in Production (Novu dashboard, Production, Integrations, Novu In-App), verified by behaviour: an inbox session with no `subscriberHash` or a wrong one gets 400 "Please provide a valid HMAC hash", and the correct hash gets 201.
6. `novu-step-failure-probe` ran once and completed with 0 failed steps. It reads Production's activity feed with `NOVU_PRODUCTION_KEY`; there is no Novu webhook endpoint or `NOVU_WEBHOOK_SECRET` (decision 16 of the decision record). Until the production job fleet is resumed, only a manual run exercises it: the All jobs tab of System health, or `curl -X POST -H "Authorization: Bearer $CRON_SECRET" https://familiarisenow.com/api/cleanup/novu-step-failure-probe`. A `skipped` run with `NOVU_PRODUCTION_KEY not configured` or a `401` from Novu means the key is missing or wrong.

Later releases need none of these commands: the Novu Sync workflow writes and checks Production once a reviewer approves ([How the Novu templates reach Novu](../../notifications/07-template-sync.md)). Its two GitHub environments are set up once, before its first run.

**Proof:** `npm run novu:check -- --env production` exits `0`, and a test booking rings one bell for each recipient who has not opted out. Development and Production share the plan's monthly workflow runs, so keep Development testing small ([Novu billing reference](../../../.claude/skills/billing-guardrails/references/novu.md)).

### 4.3 Outbox recount and legacy-guard cleanup

**Done on 2026-11-08.** The read-only recount (Step 7 of [the notifications checklist](../../notifications/05-pre-production-checklist.md#step-7-outbox-cutover-recount-no-backfill)) found 0 `PENDING` or `RETRY` rows in `EmailOutbox`, `EmailBatchOutbox` and `NotificationOutbox`, so no `firstAttemptAt` backfill was needed and the cleanup PR deleted the legacy cutover guards from `lib/novu/outbox.ts` together with the two one-time Novu scripts. Sentry also holds two source-map artifact bundles (7,036 and 735 files) for release `f3e67afb6`.

## Part 5: GitHub plan and CI at launch

Owner steps in GitHub, from [the CI decision](../../decisions/2026-11-07-ci-before-and-at-launch.md): move the `Practitionist` organisation to Team with one seat per active contributor (the count is kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend)), cancel the personal Pro on `teetangh` only once nothing personal depends on it (for example a private personal repository that relies on branch protection), pay with an eligible Indian credit card (a debit card works only for a one-time "Pay now" fallback), set the Actions budget to about $15 with stop-usage, and require the `TypeScript, Tests & Build` status check on `prod` ([CI in parallel jobs](../../decisions/2026-12-22-ci-parallel-on-free-public-runners.md)).

## Part 6: booking rows at the lifecycle release

**Not needed.** The release that carried the booking lifecycle change dropped four enum values the earlier production code still wrote, and this part read the old production database for rows holding them and for a refund the deleted trial retry still owed. Production was rebuilt empty from the migration history on 12 December 2026, so neither kind of row can exist. The reads are in the git history of `docs/prisma/README.md`.

## Part 7: a new database or Supabase project

Every money clock (a sales cutoff, a refund window, a payout hold) is a stored instant, and the Prisma driver adapter reads them correctly only on a UTC session ([the database time zone](../../prisma/README.md#the-database-time-zone-is-utc)). For any new database or Supabase project, before any traffic reaches it:

- [ ] Set the database time zone to UTC: the owner runs `ALTER DATABASE postgres SET timezone TO 'UTC';` in the project's SQL editor, as in [step 6 of the cutover runbook](../../../.claude/skills/schema/references/runbook-cutover.md). It is not a migration. Both `familiarise-dev` and `familiarise-prod` have it. It reaches new sessions only.
- [ ] See the check pass through the pooled `DATABASE_URL`: `npx tsx -r dotenv/config scripts/ci/check-db-sidecars.ts` exits `0`; a time zone failure names the fix. Also run `SHOW timezone;` on a new session of `DIRECT_URL` and of the pooled `DATABASE_URL`: both answer `UTC`.
- [ ] Verify the pooler's backends recycled, apart from that check: it samples one backend. On a project that had traffic before the setting, restart the pooler, then, as a role that sees every backend's details, confirm no client backend in `pg_stat_activity` started before a cutoff taken after the statement committed ([the database time zone](../../prisma/README.md#the-database-time-zone-is-utc) has the query).

## Part 8: parked captures at the release that adds `ParkedCapture`

The Backlog tab of System health lists a capture no booking or invoice can take from its `ParkedCapture` row. A capture parked before the release has only its finding (a `SystemEvent` row keyed `unapplied-capture:<pay_id>`), so until it has a row an operator does not see it on the Backlog tab; refund events and later deliveries of the capture are safe without it. The backfill inserts one `OPEN` row per such finding, skips a payment that already has a row, and can run any number of times ([capture confirmation](../10-money-in/02-capture-confirmation-and-webhooks.md#captures-no-booking-or-invoice-can-take) gives the statement). In order:

1. [ ] The owner applies the migration that adds the tables, through `db-migrate.yml`.
2. [ ] Run the read-only count, `SELECT count(DISTINCT "correlationId") AS findings, count(*) FILTER (WHERE ("context"->>'amount')::bigint <= 0) AS non_positive FROM "SystemEvent" WHERE "correlationId" LIKE 'unapplied-capture:%' AND "context" ? 'reason';`, and expect `non_positive` to be `0`. Then run the backfill.
3. [ ] Deploy.
4. [ ] Run the backfill again: a capture the old code parked between step 2 and the deploy wrote only its finding, and this run gives it its row.
5. [ ] Verify that no finding is left without a row; expect `0`: `SELECT count(*) FROM "SystemEvent" e WHERE e."correlationId" LIKE 'unapplied-capture:%' AND e."context" ? 'reason' AND NOT EXISTS (SELECT 1 FROM "ParkedCapture" p WHERE p."gatewayPaymentId" = substring(e."correlationId" FROM 19));`

## Part 9: dev and production use separate vendor accounts

Production must not share a vendor account, key or bucket with previews, the `dev` branch deploy or a laptop, because a value on Netlify's `all` context is a value on production and a destructive sweep or a leaked laptop key then reaches real data. The rule is one variable name with one value per Netlify context, never a suffixed name; the context table and the three separations already applied (R2, Upstash and Netlify hygiene), each with its verify command, are in [the vendor environment reference](../../deployment/vendor-environment-separation.md). Supabase's two projects are in [the database environment facts](../../deployment/database-environment-facts.md). The owner decided this on 12 December 2026 ([decision record](../../decisions/2026-12-12-dev-and-production-use-separate-vendor-accounts.md)).

Everything below is an owner step, because each changes a live vendor setting: the agent prepares, reads back the Netlify contexts with the names-only command in the reference page (never a value), and verifies. The items are numbered in the order they fall in [the go-live sequence](../../../.claude/skills/go-live/SKILL.md#the-ordered-sequence), and each says which step it belongs to.

### 9.1 Mandatory at go-live

1. **New production `BETTER_AUTH_SECRET` and `AUTH_CONFIG_ENCRYPTION_KEY`. Owner. With sequence step 2, and before any real operator enrols two-factor sign-in.**
   - [ ] Generate a fresh production value for each. `AUTH_CONFIG_ENCRYPTION_KEY` is 64 hexadecimal characters (`openssl rand -hex 32`, checked by `parseKey` in `lib/sso/secret-crypto.ts`).
   - [ ] Before any change, count production's two-factor enrolments: `SELECT count(*) FROM "TwoFactor";` must return `0`. Better Auth decrypts only data written in its versioned envelope format through the `BETTER_AUTH_SECRETS` list; a secret written before the list existed is bare hex and decrypts only with the singular `BETTER_AUTH_SECRET`, which this item replaces. A production operator who enrolled earlier would therefore be locked out of two-factor sign-in. If the count is not `0`, stop and take it to the owner: either those operators re-enrol, or the current value stays as `BETTER_AUTH_SECRET` and production is not isolated.
   - [ ] On the production context only, set `AUTH_CONFIG_ENCRYPTION_KEY` to the new key, `BETTER_AUTH_SECRET` to the new value and `BETTER_AUTH_SECRETS` to `2:<new>,1:<current>`. Secrets written after this change are sealed in the envelope format and stay readable across later rotations. The non-production contexts keep the current `BETTER_AUTH_SECRET`, which the dev seed and `npm run qa:totp` derive their codes from.
   - [ ] Before real organisations exist, confirm the production database holds no organisation sign-in configuration sealed under the old key, which the new `AUTH_CONFIG_ENCRYPTION_KEY` could not read: `SELECT count(*) FROM "SsoProvider" WHERE "oidcConfig" IS NOT NULL;` returns `0`. If it does not, set the current key as `AUTH_CONFIG_ENCRYPTION_KEY_PREVIOUS` and run `scripts/rotate-sso-secret-key.ts` ([rotation runbook 9.2](../../maintenance/09-secret-rotation-runbook.md)).
   - [ ] Expect every email link already signed under the old `BETTER_AUTH_SECRET` (newsletter confirm and unsubscribe, calendar and support links) to stop verifying, because those keys derive from `BETTER_AUTH_SECRET` itself and have no grace slot. That is harmless before real mail goes out.
   - **Verify:** the names-only read shows `BETTER_AUTH_SECRET` and `AUTH_CONFIG_ENCRYPTION_KEY` with a production row and a non-production row and no `all` row, and `BETTER_AUTH_SECRETS` on `production` only. Then one production sign-in and one TOTP sign-in by a real operator succeed. Do not drop the old `BETTER_AUTH_SECRETS` entry in the same sitting; retiring it is a later rotation ([runbook 9.2](../../maintenance/09-secret-rotation-runbook.md)).
   - **Why:** the secret decrypts two-factor secrets and signs email links, so a leaked laptop or preview build must not reach production's. Vendor: [Better Auth options](https://www.better-auth.com/docs/reference/options) (`secrets` is a versioned list; the docs say nothing about sharing across environments).

2. **A sending-only production Resend key, Resend Pro, and live mode on production only. Owner. With sequence step 5; the key before the first real mail and Pro before `EMAIL_DELIVERY_MODE=live`.**
   - [ ] Create a second API key, `familiarise-production`, with sending access to both verified domains, and set it as `RESEND_API_KEY` on the production context only. Do not restrict it to one domain: one key name signs every send, and the newsletter is sent from `news.familiarisenow.com` while everything else is sent from `mail.familiarisenow.com`. The current key (`practitionist`) stays on every other context, so production's sends, quota use and logs are attributed to their own key and a mistake on a laptop cannot spend production's key. This does not stop a leaked non-production key from sending from either verified domain: that needs the non-production key to lose sending access to the production domain, which waits on the owner's answer in 9.4. Keep one Resend team, the same two verified domains and one webhook ([4.1](#41-resend-domains-and-webhook)). Restricting the key to a domain waits until the newsletter launches and needs a second key name in code, which is a code change; it is not part of go-live.
   - [ ] Move the team to Resend Pro before live mode. The Free plan allows 100 emails a day and 3,000 a month for the whole team, so dev or CI mail can starve production (a test run burned the quota on 1 December 2026); Pro allows 50,000 a month with no daily cap.
   - [ ] Resend moves from Free to Pro before any organisation imports members at scale; see #3616. Until then each organisation sends at most 30 invitation emails a rolling day (`ORG_INVITATION_DAILY_EMAILS`), and the rest wait in its Invitations panel as Not sent.
   - [ ] Set `EMAIL_DELIVERY_MODE=live` on the production context only. Any other value, or no value, holds mail to addresses outside `familiarisenow.com` and `EMAIL_ALLOWLIST` (`heldRecipientDomain` in `lib/email/delivery-guard.ts`), and never set it on `all`.
   - **Verify:** the names-only read shows `RESEND_API_KEY` with a production row and a non-production row, and `EMAIL_DELIVERY_MODE` on `production` only. The Resend dashboard shows `familiarise-production` as last used after one production send and `practitionist` unused by production. The ops digest's "Settings" line reads `EMAIL_DELIVERY_MODE: live` ([Part 3](#part-3-the-daily-ops-digest-reads-clean)). A preview's mail to an outside address is still held as `DEAD_LETTER` `held:pre-launch`.
   - **Why the key is not restricted:** `SENDERS` in `lib/email/config.ts` sends the newsletter confirmation and broadcast (`lib/email/index.ts`, `app/api/admin/newsletter/broadcast/route.ts`) from the newsletter domain, and a Resend key restricted to one domain cannot send from the other, so a restriction would refuse those sends.
   - **Vendor:** [Resend API keys](https://resend.com/docs/dashboard/api-keys/introduction) (several keys to isolate actions, a key can be restricted to one domain; the page does not mention environments, so per-environment keys are our inference) and [pricing](https://resend.com/pricing).

3. **Supabase Pro. Owner. Before sequence step 7, because the production project's backup posture must be recorded before the live keys ([Gate 1](#gate-1-a-separate-production-database-before-the-live-razorpay-keys)).**
   - [ ] Move the production project to the Pro plan, which adds daily backups kept for 7 days. The Free plan has none.
   - [ ] Record the backup posture in the cutover issue, and prove a restore once: the `pg_dump` routine is rehearsal 5 in [the cutover rehearsals](../../prisma/08-cutover-rehearsals.md).
   - **Verify:** the dashboard's Database, Backups page lists a daily backup the day after the upgrade. The dev project's plan is an open question (9.4); never switch on point-in-time recovery or a larger compute without confirming the monthly line ([facts](../../deployment/database-environment-facts.md)).
   - **Vendor:** Supabase [managing environments](https://supabase.com/docs/guides/deployment/managing-environments) (separate projects for staging and production), [billing](https://supabase.com/docs/guides/platform/billing-on-supabase), [compute](https://supabase.com/docs/guides/platform/manage-your-usage/compute) and [pricing](https://supabase.com/pricing).

4. **Razorpay live keys and webhook secret on the production context only. Owner. Sequence step 7, with [1.2](#12-keys-and-the-test-key-guard).**
   - [ ] In one sitting, move every Razorpay name off `all`: production gets the live values and every other context keeps the test values. The names are `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET`, `NEXT_PUBLIC_RAZORPAY_KEY_ID` and `RAZORPAY_WEBHOOK_SECRET`. The RazorpayX names, `ENABLE_LIVE_PAYOUTS` and `RAZORPAYX_EGRESS_PROXY_URL` are production-only names and are never set elsewhere.
   - [ ] Delete `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION` from every context, in the same change as the live keys.
   - [ ] Register the live webhook URL in the Live-mode dashboard and keep the test URL in Test mode (1.3).
   - **Verify:** the names-only read shows no Razorpay name on `all` and no `RAZORPAY_ALLOW_TEST_KEYS_IN_PRODUCTION` at all. Production boots without `RAZORPAY_TEST_KEY_IN_PRODUCTION` (`lib/payments/core/razorpay.ts`), a deploy preview still opens checkout with a `rzp_test_` key, and the live ₹1 tests in [1.6](#16-proof-for-collection-the-live-1-tests) pass.
   - **Vendor:** Razorpay [Test and Live modes](https://razorpay.com/docs/payments/dashboard/test-live-modes/) (a separate set of API keys for each mode, and test data never appears in live) and [webhooks](https://razorpay.com/docs/webhooks/) (URLs can be set separately for Live and Test, up to 30 URLs).

5. **A new production Stream app, with the current app becoming the development app. Owner for the dashboard, agent for the scripts. Sequence step 12, before any real learner or expert is invited.**
   - [ ] In the Stream dashboard, create a new app in production mode, which disables destructive dashboard actions.
   - [ ] Split the three Stream names off `all` in one sitting: production gets the new app's `STREAM_API_KEY`, `STREAM_API_SECRET` and `NEXT_PUBLIC_STREAM_API_KEY`; every other context keeps the current app's values, so no laptop's `.env` and no preview changes. The public key is inlined at build, so rebuild production.
   - [ ] First confirm that production runs a build whose join route gives hosts `host` and group learners `viewer`: the full run removes the creator's mute, so on an earlier build a host loses **Mute all**. A new app needs the full run, because `--additive` would keep the grants Stream gives every `user` by default.
   - [ ] With the new keys in the shell, run `npx tsx scripts/stream/ensure.ts --apply --routes-are-deployed`. It sets the app settings, the custom call roles (`co_presenter`, `viewer`), the `default` call-type grants, the `messaging` and `team` chat grants, reminders, and hardens the call types in `UNUSED_CALL_TYPES` (`livestream`, `audio_room`, `development`, `audio_call`, `agent`) and the chat types in `UNUSED_CHAT_TYPES` (`agent`, `commerce`, `gaming`, `livestream`; `lib/stream/control-plane-contract.ts`).
   - [ ] Create the first event hook in the dashboard, pointing at `https://familiarisenow.com/api/stream/webhooks`. A fresh app has none, and `scripts/stream/ensure-webhook-subscription.ts --apply` refuses to create a hook at a URL no existing hook delivers to; once one exists it creates the second product hook and reconciles both (`--check` exits 2 on drift).
   - [ ] Delete or repoint the old app's hooks, so a call made from a preview no longer fires production's handler.
   - [ ] Add the new public key to the production-key constant in the guard from the parked pull request "fix(stream): refuse the production Stream key outside production", merge it, and rebuild previews. The old app, which holds mostly orphaned mock data, is left alone as the development app.
   - **Verify:** the names-only read shows the three names with a production row and a non-production row and no `all` row. `ensure.ts` as a dry run and `ensure-webhook-subscription.ts --check` report no drift against the new app, and the daily `stream-control-plane-drift` check reads clean. A test session on production reaches `/api/stream/webhooks`; a call created from a preview does not.
   - **Vendor:** Stream [production and development mode](https://getstream.io/chat/docs/production_and_development_mode) (no page says one app per environment is required, so the split is our risk call) and [pricing](https://getstream.io/pricing/).

### 9.2 Optional

Each is the owner's choice; none blocks launch.

1. **Move Cloudflare (R2 and Turnstile) from the personal account to a company account.** Owner decides at go-live; it is an ownership and continuity question, not a dev/prod one. A move changes the account-level `R2_S3_ENDPOINT`, needs new buckets in the new account with their objects copied and new bucket-scoped tokens, and replaces the Turnstile widget and its two keys (`NEXT_PUBLIC_TURNSTILE_SITE_KEY` is inlined at build, so rebuild). It is cheapest before launch, when the buckets hold little. Verify: the names-only read shows the new values, a recording and a product file open from production, and sign-up with the captcha works on production. Vendor: [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/) and [R2 pricing](https://developers.cloudflare.com/r2/pricing/) (10 GB free, 100,000 buckets included).
2. **A separate non-production Google OAuth client.** Owner. Needed only if previews must offer Google sign-in, because each preview URL would have to be a registered redirect. The Google and GitHub client pairs are shared on every context today. Split `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` the same way as the other names. Verify: a Google sign-in works on `dev.familiarisenow.com` and on production. Vendor guidance for Google and GitHub OAuth clients was not read.
3. **A 30-day expiry rule on the non-production R2 buckets only.** Owner, in the Cloudflare dashboard. It keeps test files from accumulating, at the cost that after 30 days a dev database row can name an object that is gone. Never put an age rule on a production bucket: retention there is the app's (`expire-recordings`), as [the Cloudflare guardrail](../../../.claude/skills/billing-guardrails/references/cloudflare.md) says. Verify: the rule is listed on the two non-production buckets and on neither production bucket. The vendor's lifecycle page was not read.
4. **PostHog, production only, when it is built.** **(Planned: PostHog is not built.)** Set `NEXT_PUBLIC_POSTHOG_KEY` on the production context only and initialise it only when `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is `production`, so dev events stay out of the production funnel and out of the free allowance. Vendor: [PostHog projects](https://posthog.com/docs/settings/environments) (a project is a silo of data; the free plan has one project) and [pricing](https://posthog.com/pricing) (1,000,000 events and 5,000 replays a month).

### 9.3 Done now, and the one owner step left

R2 (one bucket pair per environment), Upstash (one database per environment) and the Netlify hygiene corrections were applied on 12 and 13 December 2026. Their done-when checks are in [the reference page, section 3](../../deployment/vendor-environment-separation.md#3-done-on-12-and-13-december-2026-and-the-one-owner-step-left); re-run them before go-live and tick:

- [ ] R2: the four buckets exist, production reads the new pair, and production's `expire-recordings` completes with zero orphans.
- [ ] **Owner:** create the two bucket-scoped R2 tokens, have the agent set them per context, rebuild production and the `dev` branch deploy (and push to any open pull request whose preview still matters), confirm storage access on `dev` and on production, re-run `expire-recordings`, then revoke both account-wide `stream-recordings-write` tokens and delete the unused GitHub R2 secrets.
- [ ] Upstash: no Redis name is on `all`, `familiarise-e2e` has a budget, and a request to `dev` creates its rate-limit key there and not in production.
- [ ] Hygiene: `NOVU_DEVELOPMENT_KEY` is off production, `BETTERSTACK_API_KEY` is on production only, `ERASURE_SALT` is on `branch-deploy`. Still planned: `NOVU_PRODUCTION_KEY` out of every laptop's `.env`, and the unused GitHub repository secrets deleted.

### 9.4 Questions still open

1. **Supabase dev project.** Keep it in the same Pro organisation, which never pauses and adds a compute line, or move it to a separate free organisation, which costs nothing and pauses after a week idle? The current figures are on the vendor's [compute](https://supabase.com/docs/guides/platform/manage-your-usage/compute) and [pricing](https://supabase.com/pricing) pages; the owner's budget line is kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).
2. **Does a second Stream app cost extra?** The pricing page does not say; confirm in the dashboard before creating it.
3. **Do previews need Google sign-in?** Answering yes makes optional item 2 worth doing.
4. **Razorpay webhook secrets.** The vendor page confirms separate Live and Test webhook URLs but not separate secrets; confirm when the live webhook is created.
5. **A laptop running background jobs.** `jobsMayRunHere()` (`lib/cron/dispatch-refusal.ts`) is true for a local `next dev` process, so a laptop holding production credentials could run the sweeps. With only non-production credentials in every `.env` this is safe. Recommended: add no code for it.
6. **Non-production Resend key and the production domains.** `practitionist` can send from both verified domains, and a leaked copy on a laptop or a preview build can too. A non-production deploy cannot send outside the allowlist because `EMAIL_DELIVERY_MODE` is not `live` there, but a stolen key bypasses that guard. Removing the exposure needs a non-production sending domain and a key restricted to it, which is new vendor setup. Recommended: accept the exposure until launch and revisit with the newsletter.

Related issues: #3438 (the Stream app's orphaned data and the unhardened `audio_call` and `agent` call types), #3477 (the digital-products orphan sweep has no majority guard).

## Where in code

| Concern                                             | File                                                                                                           |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Test-key boot guard, order creation                 | `lib/payments/core/razorpay.ts`                                                                                |
| Webhook secrets and rotation                        | `app/api/webhooks/razorpay/signature.ts`                                                                       |
| Event dispatch                                      | `app/api/webhooks/razorpay-dispatch.ts`                                                                        |
| RazorpayX credentials, egress guard, live-key guard | `lib/payments/payouts/razorpay-payouts.ts`                                                                     |
| Live-payout gate                                    | `lib/feature-flags.ts`, `lib/payments/payouts/payout-service.ts`, `lib/payments/payouts/org-payout-service.ts` |
| Sandbox smoke                                       | `scripts/smoke/org-payout-sandbox-smoke.ts`                                                                    |
| Novu sync and drift check                           | `scripts/novu/sync-workflows.ts`                                                                               |
| Email delivery guard (live mode)                    | `lib/email/delivery-guard.ts`                                                                                  |
| Stream configuration and hook scripts               | `scripts/stream/ensure.ts`, `scripts/stream/ensure-webhook-subscription.ts`                                    |
| Auth secret list and encryption key                 | `lib/auth/session-cookie.ts`, `lib/sso/secret-crypto.ts`                                                       |

## Related

- [Razorpayx implementation](../40-payouts/04-razorpayx.md) for contacts, fund accounts, modes and status mapping.
- [Webhook recovery](04-webhook-recovery.md) for events that do not land after the switch.

## Deprecated & Superseded Approaches

1. **The top-level `payment_capture: 1` order parameter.** Orders now set the nested `payment` capture options (`holdCaptureSettings` in `lib/payments/core/razorpay.ts`).
2. **Webhook secret rotation without a grace slot.** Both products now have a `_PREVIOUS` slot.
3. **`RAZORPAY_KEY_SECRET` as the secret name.** `RAZORPAY_SECRET` is the only name any code reads; the legacy spelling is no longer accepted anywhere, including the `reconcile-payment-status` script.
4. **A purge that clears `isVerified` on `OrganizationPayoutAccount`.** That table has `status`, not `isVerified`.
5. **One-time Novu scripts.** The `clear-native-mutes` script (reset stray native mutes before the first read-only sync) and the `scrub-subscriber-pii` script (null mirrored profile data) ran on Production on 2026-11-08 and are deleted.
6. **A ₹1 live payout as the payout proof.** The expert rail mints no payout below `MINIMUM_PAYOUT_AMOUNT` (₹250), so the proof is the ₹250 canary in 2.3, with the ₹1 reverse penny drop in 2.1 for account verification.
7. **A ledger check written as `SUM(debit) - SUM(credit)`.** `LedgerEntry` has no debit or credit column; the check sums `amountPaise` signed by `direction` (1.6, Test 2).
8. **A tax invoice and credit note from the ₹1 tests while unregistered.** Checkout mints neither while `PLATFORM_GSTIN` is unset; the invoice checks run once it is set.
9. **Subscribing to whole webhook groups (`payment.*`, `payout.*`).** The subscription is the exact list in 1.3, checked against the dispatcher by a test.
10. **Rolling back to test keys after live traffic.** Test keys cannot touch live payments; the rollback is 1.8, which keeps the live keys.
11. **One Stream app, one R2 bucket pair and one Redis database for every environment until launch.** Each environment gets its own: R2 and Redis now, and a new production Stream app at go-live ([Part 9](#part-9-dev-and-production-use-separate-vendor-accounts)).
