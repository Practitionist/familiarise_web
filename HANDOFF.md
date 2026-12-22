# Handoff: trial payment overlap check (#3568) and full earnings history (#2440 H03, H04)

Written 22 December 2026. Neither pull request is open yet, and both code branches exist only on the machine that built them.

## Goal

From a list of seven open issues, pick two that are certainly not built on `dev` and have no open pull request, build them properly, check them, and open a pull request for each. At the end, say which issues are still left.

| Pick          | Problem on `dev`                                                                                                                                                                                                             | Branch (local only)                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| #3568         | A trial payment skips the overlap check that consultations and mentorships get, so it can double-book someone. An unpaid trial also blocks the expert's time until a cleanup job runs, and that job is paused in production. | `fix/3568-trial-capture-overlap-recheck` |
| #2440 H03/H04 | The expert's earnings list and CSV export stop at 200 rows. The "own link vs marketplace" and "repeat learners" figures stop at 1,000 rows.                                                                                  | `feat/2440-full-earnings-history`        |

## What is done

Both branches include `dev` up to `69b6c2779`.

**#3568, two commits**

- `ebe2a85cd`: a trial payment runs the same overlap check as the other one-to-one bookings. If the time is taken, the trial is cancelled in the same transaction, both people are told, and the payment goes down the existing full-refund path. The sweep that re-runs stuck confirmations follows the same rule.
- `bd2767df9`: an unpaid trial stops holding its time once its pay deadline passes, in both the SQL rule and its JavaScript twin. The availability grid's cache marker follows that deadline too.

**#2440 H03/H04, five commits and a merge of `dev`**

- `2d0732350`: the two analytics figures cover the whole account.
- `f1446d756`: new routes for older earnings and for the CSV export.
- `b51f7122c`: the Activity list reaches every earning, and the export lets the expert pick a financial year.
- `44893f10f` and `fb2a0d5bf`: docs and a test type.

The code part of the #3568 diff was read once against its spec, before the branch was brought up to date with `dev`. The #2440 diff has not been read yet.

## What is left

1. Wait for both builders' final reports. They had committed but not reported when this was written, so **no test result is confirmed yet**.
2. Read the #2440 diff, then have an independent reviewer read each diff before it is pushed. For #3568, ask about a trial whose session has already started, and the path where the database's overlap constraint rejects the payment.
3. Push both and open two ready (not draft) pull requests into `dev`: "Closes #3568" and "Part of #2440".
4. Read CI. The new database tests have never run, because Docker is not installed on the build machine:
   - `__tests__/db/booking/trial-capture-recheck.db.test.ts`
   - `__tests__/db/earnings-full-history.db.test.ts`
5. Test both on their Netlify previews and record the results in the pull requests.
6. The team lead reviews and merges.

## Key decisions

- **Overlap check first, then freeing the time.** The trace on #3568 (17 December) found that freeing the time alone is unsafe, so the two commits stay together and in that order.
- **Inside its pay window a trial gives way only to confirmed bookings. After the window it also gives way to someone else's live hold.** This matches how consultations already behave.
- **A blocked trial ends cancelled, not scheduled,** so the learner can ask the same expert again.
- **Older earnings load from the last row seen, not by page number,** so a new earning never shifts or repeats a row. Accounts with 200 rows or fewer make no extra request.
- **The export is streamed from the server, for one financial year or all years.** It covers personal earnings plus the expert's TDS records, the same scope as the page.
- **Staff viewing an expert's page do not get the export button,** because the new routes only return the signed-in expert's own data.
- **No database schema change** in either branch.

## Issues still left from the original list

Checked against `dev` on 22 December 2026.

| Issue         | What is still missing                                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| #3471         | Payouts top out at about 120 a week. The batch and sending limits are unchanged.                                                   |
| #3011 entry 3 | Retrying a checkout whose order was never created always says "retry in 2 seconds", even after the hold expired. Entry 2 is fixed. |
| #2495 F5      | The refund queue still works by reading text in the payment description.                                                           |
| #2495 N7      | The record of a held top-up is not protected from the 400-day clean-up.                                                            |
| #1743 item 5  | No renewal reminder 7 days before a plan ends.                                                                                     |
| #3258         | A referred buyer's product purchase uses up their welcome discount, and discount codes for digital products are not built.         |
| #2440         | Other items on this tracking issue stay open after H03 and H04.                                                                    |
