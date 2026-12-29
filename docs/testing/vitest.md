---
type: how-to
---

# Unit and database tests (Vitest)

Every test outside the browser journeys runs under Vitest.

## Which config takes a file

| File                           | Tier                    | Config                 |
| ------------------------------ | ----------------------- | ---------------------- |
| `__tests__/**/*.test.ts[x]`    | Unit, jsdom             | `vitest.config.mts`    |
| `__tests__/db/**/*.db.test.ts` | Database, real Postgres | `vitest.db.config.mts` |

## Commands

- One file: `npx vitest run __tests__/path/x.test.ts`
- The whole unit suite: `npm test`
- Database suites on a disposable Postgres: `scripts/dev/db-tier-local.sh <log-file> [files]`. With no file it runs the whole tier.
- By name: `-t "suite > test"`. Vitest joins names with `" > "`.
- Coverage: `npx vitest run --coverage __tests__/<folder>`. No threshold is set and CI does not collect coverage. A whole-suite `--coverage` run runs out of memory on a 15 GB machine, so measure one folder at a time.

## Setup

- **A VM context for every file** (`pool: "vmForks"`). Worker processes are shared between files, so `vitest.env.ts`, the first setup file, puts back what a process holds: `process.env`, listeners, `exitCode`, `cwd`, added properties, `nextTick`, `fs`, `fs/promises`, `crypto`, `timers` and the HTTP agent.
- **The leak probes** (`__tests__/fixtures/vitest-leaks/`) run two files in one worker and fail when the second one finds anything the first one left. `__tests__/agents/vitest-leaks.test.ts` runs them in every test run, and once without the reset file to show they still see a leak. When you learn of a new shared object, add a probe first, then reset it.
- `globals: true`, so Testing Library cleans up between tests. Test files import from `vitest`.
- `clearMocks: true`: mock calls are cleared before every test.
- `sequence.hooks: "list"` runs hooks in the order they are declared.
- `vitest.setup.ts` adds the jest-dom matchers, drops every vendor credential, points any off-machine database URL at a dead one, and defines the global that Testing Library's `waitFor` needs under fake timers.
- `.env` files are not loaded.

### When `forks` is right for one file

`pool: "forks"` gives a file its own process. Use `npx vitest run --pool=forks <file>` to find out whether an odd failure comes from a shared process: a failure that goes away points at a leak, which needs a probe and a reset. A suite that must change something a reset cannot put back (a signal handler it cannot remove, a native module's global state) belongs in a second project with `pool: "forks"` in `vitest.config.mts`. No file needs that today. `forks` is not faster or safer by default here: it took 2.7 times as long, and `__tests__/appointments/chat-sheet-open-cache.test.tsx` never finished under it while it passes under `vmForks`.

## The database tier

`vitest.db.config.mts` takes the aliases and setup files of `vitest.config.mts` and adds the node environment, one worker with no file parallelism, a 30 s limit for tests and hooks, `__tests__/db/guard.ts` as the global setup, and `__tests__/db/setup.ts`. The unit config leaves these files out. CI's `db-tests` job runs the tier in shards, each against its own disposable Postgres.

The suites share that database, so no suite may depend on what an earlier one left. Before each suite, `setup.ts` clears what production code reads across the whole table: owed and pending refunds, unpaid and closed orders, and platform incidents. A bounded sweep then always reaches the suite's own rows. Date fixtures with `futureAt` (`__tests__/db/booking/harness.ts`): it counts from the suite's start, so a run across midnight UTC keeps one set of days.

### Which tests belong here

A faked Prisma accepts any query and returns what the test told it to. It cannot show that a filter names a field that does not exist, that a constraint or trigger refuses the row, or that two writes race.

| The test is about                                                  | Write                                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------- |
| Rows a route or job stores, a status change, money in the database | A database test. Fake only the session and outside companies. |
| A constraint, a trigger, or two calls at once                      | A database test.                                              |
| A calculation or a rule                                            | A unit test of the function, with no Prisma at all.           |

Older unit suites still fake `lib/prisma`. `__tests__/schema/prisma-mock-limit.test.ts` keeps their number from growing. When you change one of them, move what it says about stored rows to this tier, and lower the limit once the suite no longer fakes Prisma.

## The missing-export check

A `vi.mock` factory that lacks an export makes Vitest throw when the code under test reads it. A `try` in the code can swallow that throw, and the suite then passes on the wrong path. `vitest.missing-export.ts` fails the file and names each export. Add the name to the factory, as `undefined` when the test does not need it. `__tests__/agents/vitest-missing-export.test.ts` fails if a Vitest upgrade stops the check from working.

## Deprecated & Superseded Approaches

- **Jest.** The unit and database tiers ran under Jest, and for a time under both runners side by side, with `.vt.test.ts` marking a Vitest file.
- **`forks` for every file** (a process per file): isolates with no reset list, and took 2.7 times as long as Jest on 243 files on a GitHub runner, against 4% more for `vmForks`.
- **`vmForks` without a reset**: `process.env`, process listeners and built-in modules stayed changed for the next file, which broke suites.
- **Shared threads** (`isolate: false`): 57 of 180 DOM-free files failed or changed result under some file order.
