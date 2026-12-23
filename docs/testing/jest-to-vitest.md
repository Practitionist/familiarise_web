# Unit tests: Jest and Vitest side by side

The unit suite is moving from Jest to Vitest in batches. Until the last file has moved, both runners run in CI.

## Which runner takes a file

| File                              | Runner                       | Config                                         |
| --------------------------------- | ---------------------------- | ---------------------------------------------- |
| `__tests__/**/*.vt.test.ts[x]`    | Vitest                       | `vitest.config.mts`                            |
| `__tests__/db/**/*.db.vt.test.ts` | Vitest, against Postgres     | `vitest.db.config.mts`                         |
| every other `*.test.ts[x]`        | Jest                         | `jest.config.ts`                               |
| `*.db.test.ts`                    | Jest, against Postgres       | `jest.db.config.ts`                            |
| a helper `x.vt.ts[x]`             | the Vitest copy of `x.ts[x]` | kept until the last Jest user of `x` has moved |

New tests are Vitest tests. CI enforces it: `scripts/ci/check-jest-ratchet.ts` fails a pull request whose Jest test files (the database tier not counted) outnumber those at its merge base, and prints the new files with the command that converts them. The last step of the migration renames `.vt.test` back to `.test` and, in `.sonarcloud.properties`, removes this exclusion: `__tests__/**/*.vt.ts,__tests__/**/*.vt.tsx`.

## Commands

- One file: `npx vitest run __tests__/path/x.vt.test.ts`
- The whole Vitest suite: `npm run test:vitest`
- Database suites, both runners, on a disposable Postgres: `scripts/dev/db-tier-local.sh <log-file> [files]`. A file ending `.db.vt.test.ts` goes to Vitest, other files to Jest, and with no file both run the whole tier.
- By name: `-t "suite > test"`. Vitest joins names with `" > "`, where Jest used a space.
- Coverage: `npx vitest run --coverage`

## Setup

- **A VM context for every file** (`pool: "vmForks"`), as Jest has. Worker processes are shared between files, so `vitest.env.ts`, the first setup file, puts back what a process holds: `process.env`, listeners, `exitCode`, `cwd`, added properties, `nextTick`, `fs`, `fs/promises`, `crypto`, `timers` and the HTTP agent.
- **The leak probes** (`__tests__/fixtures/vitest-leaks/`) run two files in one worker and fail when the second one finds anything the first one left. `__tests__/agents/vitest-leaks.vt.test.ts` runs them in every test run, and once without the reset file to show they still see a leak. When you learn of a new shared object, add a probe first, then reset it.
- `globals: true`, so Testing Library cleans up between tests. Converted files still import from `vitest`.
- `clearMocks: true`, as in Jest: mock calls are cleared before every test.
- `sequence.hooks: "list"` runs hooks in Jest's order.
- `jest.setup.ts` is shared. `vitest.setup.ts` adds the jest-dom matchers and the `jest` global that Testing Library's `waitFor` needs under fake timers.
- `.env` files are not loaded. `next/jest` loads them for Jest.

### When `forks` is right for one file

`pool: "forks"` gives a file its own process. Use `npx vitest run --pool=forks <file>` to find out whether an odd failure comes from a shared process: a failure that goes away points at a leak, which needs a probe and a reset. A suite that must change something a reset cannot put back (a signal handler it cannot remove, a native module's global state) belongs in a second project with `pool: "forks"` in `vitest.config.mts`. No file needs that today. `forks` is not faster or safer by default here: it took 2.7 times as long, and `__tests__/appointments/chat-sheet-open-cache.test.tsx` never finished under it while it passes under `vmForks`.

## The database tier

`vitest.db.config.mts` takes the aliases and setup files of `vitest.config.mts` and adds what `jest.db.config.ts` has: the node environment, one worker with no file parallelism, a 30 s limit for tests and hooks, `__tests__/db/guard.ts` as the global setup, and `__tests__/db/setup.vt.ts`, the Vitest copy of the Jest setup. The main config leaves these files out. CI's `db-tests` job and `db-tier-local.sh` run both runners on one database, each with the same `--shard`, and a shard may hold no file of one of them.

## The missing-export check

A `vi.mock` factory that lacks an export makes Vitest throw when the code under test reads it, where Jest answered `undefined`. A `try` in the code can swallow that throw, and the suite then passes on the wrong path. `vitest.missing-export.ts` fails the file and names each export. Add the name to the factory, as `undefined` when the test does not need it. `__tests__/agents/vitest-missing-export.vt.test.ts` fails if a Vitest upgrade stops the check from working.

## Converting a batch

One pull request per batch, into `dev`, at most 150 test files. The owner reads and merges it.

### Order

| Batch | Folders under `__tests__/`                                         |
| ----- | ------------------------------------------------------------------ |
| 1     | `time`, `ui`, `lib`, `schemas`, `schema`, `schedule`, `storage`    |
| 2     | `explore`, `plans`, `offerings`, `events`, `profiles`, `referrals` |
| 3     | `dashboard`, `dashboards`                                          |
| 4     | `appointments`, `scheduling`                                       |
| 5     | `support`                                                          |
| 6     | `stream`, `chat`, `meetings`                                       |
| 7     | `email`, `notifications`, `documents`, `reviews`, `moderation`     |
| 8     | `observability`, `maintenance`                                     |
| 9     | `booking-algorithm`                                                |
| 10    | what is left outside the list below                                |

Not part of these batches: `db`, `payments`, `backoffice`, `enterprise`, `booking`, `security`, `auth`, `sso`, `compliance`, `trials`, `digital-products`, `collaborators`, and any file whose name contains refund, payout, price, checkout, wallet, ledger, race, lock, access or permission.

### The prompt

Fill in the first two lines and give the whole block to one agent.

```text
BATCH: <number>
FOLDERS: <folder names under __tests__/, from the order table>

Convert the Jest test files of these folders in this repository to Vitest. Read AGENTS.md and docs/testing/jest-to-vitest.md first. If vitest.config.mts is not on dev, stop.

NEVER:
- change product code, a config file, a setup file or a script; only test files and test helpers change. A test that shows a product bug is reported, not fixed.
- delete, skip, rename or loosen a test or an assertion, or raise a timeout.
- add `any`, `@ts-ignore`, `eslint-disable`, `.skip`, `.only` or `.todo`.
- edit a `.vt` helper that is already on dev so that it behaves differently.
- run a database suite, `next dev`, `next build` or anything against a real database or vendor.
- push to dev or prod, or merge your own pull request.
If you cannot convert a file safely, leave it on Jest and list it.

1. Branch `vitest/batch-<number>` from the latest origin/dev. List the files:
   for d in <folders>; do git ls-files "__tests__/$d" | grep -E '\.test\.tsx?$' | grep -vE '\.vt\.|\.db\.test\.' | grep -vE '(refund|payout|price|checkout|wallet|ledger|race|lock|access|permission)[^/]*$'; done > /tmp/batch.txt
   Remove every file that an open pull request changes, and list those:
   for n in $(gh api 'repos/{owner}/{repo}/pulls?state=open&per_page=100' --jq '.[].number'); do gh api "repos/{owner}/{repo}/pulls/$n/files?per_page=100" --paginate --jq '.[].filename'; done | sort -u > /tmp/open.txt
   grep -vxFf /tmp/open.txt /tmp/batch.txt > /tmp/batch.free && mv /tmp/batch.free /tmp/batch.txt
   More than 150 files: split the batch and do the first part. In every shell, first: unset DATABASE_URL DIRECT_URL
2. BEFORE:
   npx jest --coverage=false --json --outputFile=jest-report.json --runTestsByPath $(cat /tmp/batch.txt)
   Every test must pass. If one does not, stop and report it.
3. node_modules/.bin/tsx scripts/dev/vitest/convert.ts $(cat /tmp/batch.txt)
   It writes each file as `<name>.vt.test.ts[x]`, removes the original, copies the helpers that use jest, and prints what to check by hand and the lines that still name an old file.
4. Run the new files in groups of about 25, at most three agents at once, and fix what is left. Known causes:
   - "No X export is defined on the mock": add `X: undefined` to that vi.mock factory. Do not invent an implementation. The check in vitest.missing-export.ts fails a file for this even when all its tests pass.
   - `vi.mock` or `vi.hoisted` inside a describe, test or function throws: move it to the top of the file, or use `vi.doMock`.
   - A variable a mock factory reads must be made in `vi.hoisted`.
   - `resetModules` does not forget what a mocked module's factory returned.
   - `mockReset` puts back the function given to `vi.fn(impl)`. A test that relied on undefined says `mockReturnValue(undefined)`.
   - `new` on a mock made from an arrow function throws: use `function`.
   - A helper that loads a module after `resetModules` becomes async, and every caller awaits it.
   - `nextTick` and `queueMicrotask` are not faked unless asked for.
   - A `beforeEach` that returns a value needs braces. A `resolves` or `rejects` needs `await`. `done` callbacks become promises.
   - Types: import `Mock`, `Mocked`, `MockInstance` from "vitest"; type a mocked Prisma method with `vi.mocked(prisma, { deep: true })`.
   If more than one file in five needs a fix by hand, stop after the first group and report.
5. AFTER, with the new paths:
   npx vitest run --reporter=json --outputFile.json=vitest-report.json $(sed -E 's/\.test\.(tsx?)$/.vt.test.\1/' /tmp/batch.txt)
   python3 scripts/dev/vitest/compare.py
   It must say 0 files differ. Put its last line in the pull request.
6. Show that the tests still test something, for one suite in ten and at least five. Break one line of the product code the suite covers. Run the new suite and note the failing tests. Run the old suite against the same broken line:
   git show origin/dev:__tests__/<path>.test.ts > __tests__/<path>.test.ts && npx jest --coverage=false --runTestsByPath __tests__/<path>.test.ts; rm __tests__/<path>.test.ts
   The same tests must fail in both. Restore the line. `git status` must show no product file.
7. npx eslint --fix on the changed files, then npx tsc --noEmit, npx prettier --check on the changed files, and npm run test:vitest.
   git add -A, commit, then: node_modules/.bin/tsx scripts/ci/check-comment-archaeology.ts origin/dev
   A copied helper brings its old comments with it; remove any ticket number it reports.
8. `git diff --stat origin/dev` must show files under __tests__/ only. Open one pull request into dev titled `test(vitest): batch <number>, <folders>`. Do not merge it.

The pull request says: files converted; files left on Jest and why; the compare line; a table of suite, broken line, tests failed in Jest, tests failed in Vitest; the run time of the batch under both runners; any product bug seen; and what you did not check.
```

## Coverage threshold

Jest's 60% branch threshold is read from the files its tests load, and CI passes `--coverage=false`. Vitest counts branches differently (on the same 52 files it reported 15% where Jest reported 64%), so the number does not carry over. Vitest has no threshold while the suite is split. The batch that removes Jest measures the whole suite with `npx vitest run --coverage` and sets the threshold just under the figure it reads.

## What is removed at the end

The last batch is done when `git grep -iw jest` finds only history in `docs/` and `design/`, and the Next.js paths that carry the name (`jest-worker` in `next.config.mjs`, the `server-only` stub in `vitest.config.mts`), which stay.

The database tier comes first, because its Jest half has its own config and scripts:

- `jest.db.config.ts`, and `DB_TIER_PATTERNS` with it; the Jest half of `db-tier-local.sh` and of the `db-tests` job.
- `__tests__/db/**` and its harnesses, converted; the `db-tests` job in `.github/workflows/ci.yaml`; `scripts/dev/db-tier-local.sh`.
- `scripts/dev/cutover-rehearsals/07-money-path.sh`, `08-time-zone.sh`, `rehearsal-7.scenario.ts` and `rehearsal-8.scenario.ts`.

Then the rest:

| Kind              | Remove or change                                                                                                                                                                                                                                                                                         |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configs and setup | `jest.config.ts`; `jest.setup.ts` moves into `vitest.setup.ts` (also named in `vitest.config.mts`, `vitest.leaks.config.mts` and the `forceRerunTriggers`); the `jest` global that `vitest.setup.ts` defines for `waitFor`, only if Testing Library no longer needs it.                                  |
| Packages          | `jest`, `jest-environment-jsdom`, `@types/jest`, `eslint-plugin-jest`. `@testing-library/jest-dom` stays: Vitest uses its matchers.                                                                                                                                                                      |
| Scripts           | `package.json` `test` and `test:watch` run Vitest and `test:vitest` goes; the `jest` step in `scripts/dev/pre-push-checks.sh`; `scripts/dev/vitest/` (`convert.ts`, `compare.py`, `mutate.py`) and `__tests__/agents/vitest-convert.vt.test.ts`.                                                         |
| Lint and types    | The Jest block and the `pluginJest` import in `eslint.config.mjs`; `"jest"` in `types` in `tsconfig.json`; the `jest*` pattern in `.github/dependabot.yml`; `jest-report.json`, `vitest-report.json` and `jt.sh` in `.gitignore`.                                                                        |
| CI                | The `Jest ratchet` step, `scripts/ci/check-jest-ratchet.ts` and its suite; the Jest lines in the docs-guards, unit-tests and release-checks jobs; `jest\.` in the database-path pattern of the `changes` job.                                                                                            |
| Test files        | `.vt.test.ts[x]` renamed back to `.test.ts[x]`, every `.vt.ts[x]` helper renamed over its Jest original, the `__snapshots__` files with them, `include` and `exclude` in `vitest.config.mts`, `include` and `setupFiles` in `vitest.db.config.mts`, and the `.vt` exclusion in `.sonarcloud.properties`. |
| Comments and docs | Comments that say "jest" in `lib/` and `utils/`; `AGENTS.md` section 3; `.claude/agents/`, `.claude/skills/`, `.serena/memories/`, `prompts/` and the current-architecture parts of `docs/`; this page.                                                                                                  |

`__mocks__/redis-edge.ts` stays, as the Vitest alias uses it.

## Deprecated & Superseded Approaches

- **`forks`** (a process per file): isolates with no reset list, and took 2.7 times as long as Jest on 243 files on a GitHub runner, against 4% more for `vmForks`.
- **`vmForks` without a reset**: `process.env`, process listeners and built-in modules stayed changed for the next file, which broke suites.
- **Shared threads** (`isolate: false`): 57 of 180 DOM-free files failed or changed result under some file order.
