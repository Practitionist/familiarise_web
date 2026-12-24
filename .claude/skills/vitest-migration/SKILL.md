---
name: vitest-migration
description: Convert the remaining Jest suites to Vitest lane by lane, on any number of machines at once, and remove Jest at the end. Covers claiming a lane, the before and after comparison, breaking the code on purpose, the known differences between the runners, the database tier and the finish lane. Use when the user says "Vitest migration", "convert Jest tests", "next Vitest batch", "Vitest lane" or "remove Jest". Temporary; the finish lane deletes it.
argument-hint: "[number of lanes] [lane id]"
---

# Vitest migration

Arguments: `$ARGUMENTS` (how many lanes to do, default 1, and optionally one lane id).

Read first: `AGENTS.md`, `.claude/skills/workflow/references/parallel-lanes.md` (claiming, the loop, workers, what is never allowed) and `docs/testing/jest-to-vitest.md` (how the Vitest setup works). This page holds only what is special to this programme. Its name is `vitest`.

| Lanes                               | Priority | Worker        |
| ----------------------------------- | -------- | ------------- |
| Ordinary folders                    | P0       | Sonnet medium |
| `db-config`                         | P0       | Sonnet high   |
| Money, access, race and lock suites | P1       | Sonnet high   |
| Database tier (`db-1` on)           | P2       | Sonnet high   |
| `leftovers`, then `finish`          | P3       | Sonnet high   |

## Never

- Change product code, a config, a setup file or a script. Only test files and test helpers change, except in `db-config` and `finish`.
- Delete, skip, rename or loosen a test or an assertion, or raise a timeout.
- Add `any`, `@ts-ignore`, `eslint-disable`, `.skip`, `.only` or `.todo`.
- Change how a `.vt` helper that is already on `dev` behaves.

A file you cannot convert safely stays on Jest and is listed in the pull request.

## A lane, step by step

1. **List.** In every shell, first `unset DATABASE_URL DIRECT_URL`. `BATCH` is a file outside the repository:

   ```bash
   node_modules/.bin/tsx scripts/dev/lane.ts files vitest <lane> > "$BATCH"
   ```

   The files it leaves out are held by an open pull request. The `leftovers` lane takes them later. After a takeover the list is the same, because it is read from `dev`. The reports of step 2 are lost then: bring the originals back with `git checkout origin/dev -- $(cat "$BATCH")`, repeat step 2, and remove each original that already has a `.vt` copy. The converter skips those and converts the rest.

   To leave a file on Jest at any later step, delete its `.vt` copy, bring the original back the same way, take its line out of `$BATCH`, and repeat the two reports.

2. **Before.** Every test must pass. If one fails, leave that file out and report it.

   ```bash
   npx jest --coverage=false --json --outputFile=jest-report.json --runTestsByPath $(cat "$BATCH")
   ```

3. **Convert.** The converter writes each file as `<name>.vt.test.ts[x]`, removes the original, copies the helpers that use `jest`, and prints what to check by hand. Commit now, so that a takeover has something to continue. A snapshot does not move by itself, and Vitest would write a fresh one that proves nothing. `git mv` it to `<name>.vt.test.ts.snap`, run the suite with `-u`, and check in the diff that only the header and the key separator (`" > "`) changed.

   ```bash
   node_modules/.bin/tsx scripts/dev/vitest/convert.ts $(cat "$BATCH")
   ```

4. **Fix.** Run the new files in groups of about 25 and give each worker its own groups. "Known differences" below lists the usual causes. If more than one file in five of the first group needs a fix by hand, look for a shared cause before going on.

5. **After.** It must say `0 files differ`. Its last line goes in the pull request, with the run time both runners printed.

   ```bash
   npx vitest run --reporter=json --outputFile.json=vitest-report.json $(sed -E 's/\.test\.(tsx?)$/.vt.test.\1/' "$BATCH")
   python3 scripts/dev/vitest/compare.py
   ```

6. **Break the code on purpose.** Do this for one converted suite in ten, rounded up, and at least five. In a P1 or P2 lane do it for **one in five and at least ten**. You choose the suites, not the worker who converted them. Break one line of the product code the suite covers, run the new suite, then run the old one against the same line (`.tsx` for a component suite):

   ```bash
   git show origin/dev:__tests__/<path>.test.ts > __tests__/<path>.test.ts
   npx jest --coverage=false --runTestsByPath __tests__/<path>.test.ts
   rm __tests__/<path>.test.ts
   ```

   The same tests must fail in both, and at least one must fail: a break that fails nothing hit a line the suite does not use, so choose another. Restore the line. `git status` must show no product file.

7. **Read the diff.** Count `expect(` in the old and the new files; the totals must match. In a P1 or P2 lane read all of the diff. Look for a mock that now answers `undefined`, an assertion that lost its `await`, and a test that passes without reaching its subject.

8. **Check.** Run `npx eslint --fix` and `npx prettier --write` on the changed files, then `scripts/dev/heavy.sh --mem 4500 -- npx tsc --noEmit` and `npm run test:vitest`. After the commit, run `node_modules/.bin/tsx scripts/ci/check-comment-archaeology.ts origin/dev`: a copied helper brings its old comments, so remove any ticket number it reports. `git diff --stat origin/dev...` shows files under `__tests__/` only.

9. **Pull request.** The title is `test(vitest): <lane>, <folders>`. The body gives:
   - files converted, and files left on Jest with the reason
   - the compare line
   - a table: suite, broken line, tests failed in Jest, tests failed in Vitest
   - the run time under both runners
   - product bugs seen, and lines outside `__tests__/` that still name an old file (they become right again when `finish` removes the `.vt`)
   - what was not checked

## Known differences

- "No X export is defined on the mock": add `X: undefined` to that `vi.mock` factory. Do not invent an implementation. `vitest.missing-export.ts` fails a file for this even when its tests pass.
- `vi.mock` or `vi.hoisted` inside a describe, test or function throws: move it to the top, or use `vi.doMock`.
- A variable a mock factory reads must be made in `vi.hoisted`.
- `resetModules` does not forget what a mocked module's factory returned.
- `mockReset` puts back the function given to `vi.fn(impl)`. A test that relied on `undefined` says `mockReturnValue(undefined)`.
- `new` on a mock made from an arrow function throws: use `function`.
- A helper that loads a module after `resetModules` becomes async, and every caller awaits it.
- **A helper that the converter made `async` must be awaited by every caller, also inside `expect(...)`.** Otherwise the test checks a promise, and a negative assertion always passes. The converter lists these helpers under "check by hand"; the type check does not find them.
- `it.each` with rows of mixed kinds spreads the rows that are arrays: wrap each row in an array.
- `nextTick` and `queueMicrotask` are not faked unless asked for.
- A `beforeEach` that returns a value needs braces. A `resolves` or `rejects` needs `await`. `done` callbacks become promises.
- Types: import `Mock`, `Mocked` and `MockInstance` from `vitest`; type a mocked Prisma method with `vi.mocked(prisma, { deep: true })`.
- An odd failure that goes away with `--pool=forks` is a leak from another file. `docs/testing/jest-to-vitest.md` says what to do.

## The database tier

`db-config` comes first. It may change configs, scripts and CI, and it needs Docker. It gives `*.db.vt.test.ts` a Vitest config of its own, with what `jest.db.config.ts` has: the node environment, one worker, a 30 s timeout, `__tests__/db/guard.ts` before anything connects, and a `.vt` copy of `__tests__/db/setup.ts`. `scripts/dev/db-tier-local.sh` and the `db-tests` job then run both runners, and the main Vitest config leaves these files out. The lane converts five suites, one of them a race and one that loads a harness, and shows that the guard still refuses any database but the local `ci` one.

Then each `db-<n>` lane follows the steps above with these changes:

- Steps 2, 5 and 6 run through `scripts/dev/db-tier-local.sh`, never against another database.
- A race suite is run five times after converting. One failure in five is a finding, not a flake.
- Every lane shares the harness files under `__tests__/db/`. If `dev` already has the `.vt` copy, use it as it is.

## The leftovers lane

It has no list. Take every file that this still shows, and follow the steps above by kind:

```bash
git ls-files '*.test.ts' '*.test.tsx' | grep -v '\.vt\.'
```

If an open pull request still holds a file, tell the owner which one and stop.

## The finish lane

1. Check that no Jest suite is left. If one is, stop.
2. Do everything in "What is removed at the end" in `docs/testing/jest-to-vitest.md`, in that order. Rename `.vt.test` back with `git mv`, in a commit of its own, so that history follows the files.
3. Measure coverage with `npx vitest run --coverage` and set the threshold just under it.
4. The full suite passes with the same number of tests as before the rename, and the database tier passes.
5. Change every remaining mention in `AGENTS.md`, `README.md`, `docs/`, `.claude/`, `.serena/memories/`, `prompts/` and code comments. `git grep -iw jest` may return only `@testing-library/jest-dom`, the Next.js paths that carry the name, and history in `docs/` and `design/`. Put its output in the pull request.
6. Move what still matters about the Vitest setup from `docs/testing/jest-to-vitest.md` to a short `vitest.md` in the same folder. Then delete the old page, this skill, `prompts/programmes/01-vitest.md` and the `vitest` entries in `scripts/dev/lane.ts` and `parallel-lanes.md`.
7. The pull request closes the tracking issue.
