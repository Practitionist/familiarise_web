# Unit tests: Jest and Vitest side by side

The unit suite is moving from Jest to Vitest in batches. Until the last file has moved, both runners run in CI.

## Which runner takes a file

| File                           | Runner                       | Config                                         |
| ------------------------------ | ---------------------------- | ---------------------------------------------- |
| `__tests__/**/*.vt.test.ts[x]` | Vitest                       | `vitest.config.mts`                            |
| every other `*.test.ts[x]`     | Jest                         | `jest.config.ts`                               |
| `*.db.test.ts`                 | Jest, against Postgres       | `jest.db.config.ts`                            |
| a helper `x.vt.ts[x]`          | the Vitest copy of `x.ts[x]` | kept until the last Jest user of `x` has moved |

A new test is a Vitest test. The Jest ratchet (`scripts/ci/check-jest-ratchet.ts`) fails a pull request that raises the number of Jest test files. The last step of the migration renames `.vt.test` back to `.test`.

## Commands

- One file: `npx vitest run __tests__/path/x.vt.test.ts`
- The whole Vitest suite: `npm run test:vitest`
- By name: `-t "suite > test"`. Vitest joins names with `" > "`, where Jest used a space.
- Coverage: `npx vitest run --coverage`

## Setup

- **A process for every file** (`pool: "forks"`, `isolate: true`). Nothing a suite leaves in `process.env`, a global, a timer, a built-in module or a module's state reaches another file. VM pools and shared threads are faster and are not used: see below. On 243 files on a GitHub runner this pool took about two and a half times as long as Jest.
- `globals: true`, so Testing Library cleans up between tests. Converted files still import from `vitest`.
- `clearMocks` is on by Vitest 5's default, as `clearMocks: true` is in Jest.
- `sequence.hooks: "list"` runs hooks in Jest's order.
- `jest.setup.ts` is shared. `vitest.setup.ts` adds the jest-dom matchers and the `jest` global that Testing Library's `waitFor` needs under fake timers.
- `.env` files are not loaded. `next/jest` loads them for Jest.

## The missing-export check

A `vi.mock` factory that lacks an export makes Vitest throw when the code under test reads it, where Jest answered `undefined`. A `try` in the code can swallow that throw, and the suite then passes on the wrong path. `vitest.missing-export.ts` fails the file and names each export. Add the name to the factory, as `undefined` when the test does not need it. `__tests__/agents/vitest-missing-export.vt.test.ts` fails if a Vitest upgrade stops the check from working.

## Converting a batch

1. `node_modules/.bin/tsx scripts/dev/vitest/convert.ts <test files>`. It writes each `.vt.test` file, removes the original, and lists what to check by hand.
2. Run the new files and fix what is left:
   - `vi.mock` and `vi.hoisted` work only at the top level of a module. Elsewhere use `vi.doMock`.
   - `vi.resetModules()` does not forget what a mocked module's factory returned.
   - `mockReset()` puts back the function given to `vi.fn(impl)`. Jest returned `undefined` afterwards.
   - `new` on a mock built from an arrow function throws.
   - `nextTick` and `queueMicrotask` are not faked unless asked for.
   - `done` callbacks are not supported.
   - Type a mocked Prisma method with `vi.mocked(prisma, { deep: true })`.
3. Compare test names and results with the Jest run made before the conversion. Every name must be there with the same result.
4. Break one product line under some of the suites and see the same tests fail in both runners (`scripts/dev/vitest/mutate.py` does this for the first batch).
5. Run `npx eslint --fix` (it drops imports the conversion left unused), then `npx tsc --noEmit` and prettier.

Never delete, skip or loosen a test, and never raise a timeout.

## Coverage threshold

Jest's 60% branch threshold is read from the files its tests load, and CI passes `--coverage=false`. Vitest counts branches differently (on the same 52 files it reported 15% where Jest reported 64%), so the number does not carry over. Vitest has no threshold while the suite is split. The batch that removes Jest measures the whole suite with `npx vitest run --coverage` and sets the threshold just under the figure it reads.

## Deprecated & Superseded Approaches

- **`vmForks`** (the pilot's pool): about as fast as Jest, but one process serves many files. `process.env`, process listeners and built-in modules stayed changed for the next file, which broke suites in random runs. A hand-written reset between files closed what was probed; a process per file needs no such list.
- **Shared threads** (`isolate: false`): 57 of 180 DOM-free files failed or changed result under some file order.
