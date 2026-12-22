# Communications productionisation: restart after the rate-limit stop

## Context

Seven builders stopped mid-run on 16 December when the weekly model limit was hit. Nothing was lost: every branch has its work committed locally and every worktree is clean. `dev` has not moved since my last merge (`368c5470c`). You asked me to get back to work and to be careful of conflicting work in other open PRs. The full checklist lives in tracker issue #3583; this plan covers only the restart.

Your two answers just now: PRs merge as each goes green and whoever lands second merges `dev`; resume all seven builders and cap new work at three at a time.

## State read just now

| Work | PR | Where it stopped |
|---|---|---|
| Service mail | #3562 | Fix round and merge with `dev` committed locally (13 commits unpushed); final checks not run |
| Reviews integrity | #3559 | Fix round pushed as `6b35a7975`; merge with `dev` committed locally, not pushed; final checks not run |
| Privacy complaints | #3564 | CodeRabbit fixes committed locally (4 unpushed); five threads still open |
| Erasure | #3588 | Your three decisions pushed (`8eec1189f`, CI green); fixes for CodeRabbit's three major findings committed locally (2 unpushed); checks not run |
| Rest of one admin | none yet | 2 commits, 54 files; was starting final checks |
| Campaigns | none yet | 3 commits, 39 files; was starting final checks |
| Chat channels, PR 1 | none yet | 14 commits, 179 files; final checks not run, no report written |
| Chat report org | #3565 | Fully green, no findings; waits on your outside review |
| Grievance officer | #3555 draft | Blocked on the officer's name, landline and mobile |

Merged so far: #3556, #3557, #3558, #3560, #3554, #3563, #3561.

## Conflicting work in other open PRs

I test-merged each of my branches against the open PRs that touch the same files. I will never push to, rebase or comment on those branches.

| Other PR | Overlaps | Result of the test merge |
|---|---|---|
| #3600 booking email links (ayush09042004) | #3562 (10 code files) | One text conflict: the appointment cancel route. Both PRs change the booked and cancelled emails, so the merged result also needs a read-through, not only a clean merge |
| #3590 scheduling sweeps (yours) | #3562, #3559, one-admin rest, campaigns, chat channels | One script conflict with #3562 (`expire-unpaid-trials.ts`); the rest are the generated job reference pages |
| #3599 scheduling gauges (yours) | chat channels | Conflicts in `lib/cron/pending-ages.ts` and `lib/observability/betterstack-telemetry.ts`, plus a generated doc |
| #3595 cancel, reschedule, allocate (yours) | #3562, chat channels | Merges cleanly today; it changes the same cancellation path that the later "sends inside the transaction" work will touch |
| #3601, #3592 (ayush09042004) | every branch of mine with a migration | Only `prisma/schema.prisma`, merges cleanly; migration folder order to be rechecked when either lands |

Rules for every builder from now on:
- Before each push: fetch and merge `dev`, then test-merge against #3600, #3590, #3595 and #3599 and report any conflict it would create.
- Generated job reference pages are regenerated, never hand-merged.
- When `dev` gains another PR's migration, rerun the migration check and rename my migration folder only if the repo's ordering rule requires it (none of mine is applied anywhere).
- #3600 already fixes part of issue #3587 (the organisation-paid wording); I will note that on the issue rather than duplicate it.

## Steps

1. **Environment.** Start `dockerd` (it is down after the restart), regenerate the Prisma client from the main checkout, confirm the heavy lock file is free.
2. **Resume all seven builders** by their saved ids, each with: where it stopped, the conflict rules above, and "run final checks, push, report". Long check runs go to the `check-runner` agent where a builder only needs numbers.
3. **Verify and merge as each goes green**, reading each diff first:
   - #3562, then #3559 (for #3559: the migration's delete condition and the automatic one-time recompute).
   - #3564 and #3588 once their CodeRabbit threads are fixed and resolved.
   - One-admin rest, campaigns and chat channels open as drafts, get my read, then open for review two an hour (CodeRabbit's limit).
4. **Ask you for outside reviews** in small buckets: bucket 3 (#3564, #3565, #3588) as soon as #3564 and #3588 are pushed; bucket 4 (one-admin rest, campaigns) and the chat-channel PR on its own after that.
5. **New work, three at a time**, as parents merge: relay fidelity, sends inside the transaction (after checking #3595's final shape), reviews public pages (after #3559), support operating fixes (after #3564).
6. **Keep #3583 current** after each merge, and re-arm one check-in per bucket.

## Questions still open for you (asked when the relevant PR is ready, not now)

- Whether an organisation invitation email counts as a credential email (from #3563).
- Approval for the chat-channel Stream drills, the backfill and the first reconcile at 10 channels a run (before anything runs against Stream).

## Verification

- Each builder reports whole-suite, type check, lint, format and database-tier numbers on its final head; I confirm CI and SonarCloud through `gh api` and count unresolved threads with the `resolved` field.
- Each merge is preceded by my own read of the diff and a clean test merge against `dev`.
- Not verifiable from here: browser checks on previews, real Stream, Resend and Novu behaviour.

## Rules that stay in force

Stream is the live shared app: read-only unless you approve a write. No migration, seed or writing script against either Supabase project. No real email, no `novu:sync`, no `next dev` or `next build`. Heavy commands run one at a time under the lock.
