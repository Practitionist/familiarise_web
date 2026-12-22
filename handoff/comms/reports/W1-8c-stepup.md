# W1-8c-stepup report: class-wide cancel needs a fresh sign-in

- PR #3632 (DRAFT), "fix(backoffice): class-wide cancel needs a fresh sign-in", base `claude/comms-one-admin-ui` (#3626), head `claude/comms-class-cancel-stepup` at `1e01957c80875b0aefd3fc68567adc916fce6314` (ran). #3626's branch was not touched; it is still at baf12a78f (ran).
- Worktree `/home/user/worktrees/comms-class-cancel-stepup`, cut from baf12a78f, `node_modules` symlinked.
- 7 files against the parent (ran):
  - `app/api/admin/class-series/[classId]/cancel-series/route.ts`
  - `__tests__/backoffice/class-series-doors.test.ts`
  - `__tests__/dashboard/class-series-page.test.tsx`
  - `docs/finance/70-operations/02-admin-money-doors.md`
  - `docs/support/05-money-remedies.md`
  - `docs/team/platform-testing-playbook.md`
  - `.claude/skills/support/SKILL.md`

## Change

- The route sets `stepUp: true` on `withOpsAction`, so a session older than 15 minutes gets 403 `REAUTH_REQUIRED` before anything runs (ran: test).
- Client (read): the class series page's cancel already posts through `DoorDialog` → `callOpsDoor` → `fetchWithReauth`, which opens the re-auth dialog on `REAUTH_REQUIRED` and resends the same body once. No client code changed.

## Tests (ran)

- `class-series-doors.test.ts`:
  - a stale session gets 403 `REAUTH_REQUIRED`, nothing runs, no audit row; this failed on baf12a78f
  - a fresh session runs the cancel
  - the existing STAFF 403 is kept
- `class-series-page.test.tsx`, using the real re-auth client: the first POST answers `REAUTH_REQUIRED`, the handler is called once, and the request is resent with `confirm: "CANCEL"` and the reason. It passes on the parent too, because the path already existed; it pins it.

## Checks on 1e01957c8 (ran, under the heavy lock)

- Pre-push script: `prisma generate` 0, cold tsc 0 (221 s), eslint 0, Prettier 0, archaeology 0, session-links 0; whole jest 2186/2186 suites, 23654/23654 tests.
- Database tier: not run (no database test or path changed).
- Shared Prisma client regenerated from the main checkout afterwards.

## Docs and skills

- `02-admin-money-doors.md`:
  - the step-up row exempts class-series doors except the whole-series cancel
  - the class doors paragraph and the "Typed words" row say it needs step-up
  - the typed-words section says starting DEGRADED, downgrading and ending maintenance ask for no word (owner: OFFLINE only)
- `05-money-remedies.md`:
  - the stale "Warning banners" planned item is removed (built in #3626)
  - a STAFF credit restoration past the room is refused by the approval, not held in the dialog (owner: keep the server refusal)
- The non-rupee parked capture's "always REFUND" row was already the current rule in #3626's doc; no edit needed.
- Support `SKILL.md`: the class-wide cancel line adds step-up and CANCEL.
- Playbook: admin step for the stale-session series cancel.

## Not verified

- On the preview, as ADMIN more than 15 minutes after signing in: Cancel whole series shows the re-auth dialog, then cancels.
- A fresh session cancels without it.

## Docs reminder (19 Dec), per category

- docs/**: changed `docs/finance/70-operations/02-admin-money-doors.md`, `docs/support/05-money-remedies.md`, `docs/team/platform-testing-playbook.md` (listed above).
- .claude/skills/**: changed `.claude/skills/support/SKILL.md`. Finance skill: none needed (it points at the "Typed words" table and does not repeat the step-up list; ran `grep -rn "cancel-series\|class-wide cancel" .claude --include=*.md`).
- .claude/agents/*.md: none needed (ran `grep -rln -i -E "cancel-series|class-wide cancel|class.series|step-up|stepUp" .claude/agents`: no match).
- Nested AGENTS.md: none needed (ran `find . -name AGENTS.md -not -path "./node_modules/*" | xargs grep -ln -i -E "cancel-series|class-series|stepUp|step-up"`: no match).
- Code comments: the route's docblock now states "behind the typed CANCEL and a fresh sign-in". No stale comment was found (ran a grep for "no step-up|without step-up" over `app/api/admin/class-series`, `lib/backoffice/class-doors.ts`, `ClassSeriesDoors.tsx`, `DoorDialog.tsx`: no match).

## Round 2: parent moved (19 Dec)

- #3626 moved to 76b6b81f8. I merged it into this branch as `59e122036` and pushed (ran).
- One conflict, in `docs/finance/70-operations/02-admin-money-doors.md` (the "Typed words" table). I took the parent's block and reapplied this PR's two edits: the series cancel row "Always; the door also needs a fresh sign-in (step-up)", and the maintenance sentence.
- Checks on 59e122036 (ran, under the heavy lock): `prisma generate` 0, cold tsc 0 (222 s), eslint 0, Prettier 0, archaeology 0, session-links 0; whole jest 2187/2187 suites, 23662/23662 tests. Database tier not needed (no database path in this PR).
- PR body: Checks updated, and a "Rounds" table added.

## Round 3: parent moved to f09913351 (19 Dec)

- Merged as `8c0067130` and pushed (ran).
- Conflicts, all resolved keeping both sides:
  - the doors doc: the series cancel row with step-up next to the three new at-scale rows, plus the maintenance and unallocated sentences
  - `class-series-doors.test.ts`: header, the new session mocks, and both test groups
  - `class-series-page.test.tsx`: the re-auth test and the cancel-session test
- Checks on 8c0067130 (ran): generate 0, cold tsc 0 (186 s), eslint 0, Prettier 0, archaeology 0, session-links 0; whole jest 2187/2187 suites, 23667/23667 tests.
