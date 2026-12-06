# Clean as you touch

How existing structure defects get fixed: a few at a time, in the files a pull request already edits. There is no sweep, no quota and no count gate. This file is the full rule; `SKILL.md` section 6 is the summary.

## 1. The rule

1. **New and changed code follows every rule in this skill.** A pull request never adds a defect; section 6 names the one exception.
2. **In each file the pull request already edits, also apply the in-file fixes in section 2.**
3. **Stay inside the limits in section 3.**
4. **Keep the fixes reviewable** (section 4).
5. **Record what is too large to fix in passing** (section 5).

"Already edits" means the file is in the diff for the pull request's own purpose. Do not open a file only to clean it.

## 2. The in-file fixes

Each fix changes one file and no behaviour. `npx tsc --noEmit` proves rows 1, 3, 4 and 5; row 2 also needs the file's Jest suites.

| Defect in the file you are editing                            | Fix                                                        | Check before you apply it                                                                                                                                                                              |
| ------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A private copy of a constant that is exported elsewhere       | Delete the copy and import the export                      | The two values are equal (compare the numbers, not the spelling). The exporting file is in the same domain or at the global level, and is importable from here. See `constants-and-types.md` section 5 |
| An import that reaches a symbol through a re-export           | Import from the file that declares the symbol              | The declaring file is importable from here (client or server). No test mocks the old path with `jest.mock("<old path>")`; search `__tests__` for it, and if one does, leave the import                 |
| A bare specifier such as `"lib/prisma"`, or a `../../..` path | Rewrite it as `@/…`                                        | None                                                                                                                                                                                                   |
| A local type identical to an exported type                    | Delete it and `import type` the exported one               | The two bodies are identical                                                                                                                                                                           |
| An export in this file that nothing imports                   | Delete the export, or the declaration if it is then unused | `git grep -n "<name>" -- .` finds no other use, including tests and dynamic imports. It is not an export that Next.js or React Email reads by name (`GET`, `metadata`, `default`)                      |

If the check fails, leave the defect and say so in the pull request body.

A constant with no canonical export yet cannot be fixed in passing: creating the shared home is its own pull request. Until the planned `constants/` folder exists, duration and size constants stay where they are unless an export with the same value already exists.

## 3. Limits

1. **No file renames and no file moves.** They change other files and break `jest.mock` strings and source-path tests.
2. **No API route path or parameter-name changes.**
3. **No edits to a file the pull request does not otherwise touch**, including the importers of something you would like to delete.
4. **Stop at about 40 changed lines of clean-up** in one pull request. Past that, the clean-up hides the real change from the reviewer.
5. **Under `lib/payments/` and `prisma/`, apply only the import-path fixes** (rows 2 and 3 of the table). Constants in money code change in a pull request made for that, with money review.
6. **Tests pass before and after.** Do not clean a file whose tests you cannot run.
7. **Stop when a fix needs a decision** about behaviour, a status transition, access or money. Report it instead.

## 4. Keeping it reviewable

1. **The fixes go in their own commit**, titled `chore(structure): <what>`, separate from the behaviour change. A reviewer can read it alone, and it can be dropped from the branch before merge.
2. **The pull request body has a "Structure fixes" section** listing each fix in one line, or one line saying why none were made ("no listed defect in the touched files", "money files only").
3. **Run the same checks as for any change**: `npx tsc --noEmit`, `npm run lint`, the targeted Jest suites.

## 5. What is too large for this rule

These need their own pull request, because the fix reaches many files:

- A re-export shim with many importers, such as `hooks/use-toast.ts`, which only re-exports `components/ui/use-toast.ts`.
- Creating a shared home for a constant and replacing every private copy.
- Renaming a file or a folder, or changing a route path.
- Removing an `index.ts` barrel that other files import.

Add a line to issue #2191 instead of starting the work inside an unrelated pull request.

## 6. Counting progress by hand

No script gates these numbers. Run a command when you want to see where things stand; the dated baseline is in `docs/decisions/2026-12-06-code-structure-and-api-conventions.md`.

```bash
# export * statements
git grep -nE "^\s*export \* from" -- "*.ts" "*.tsx" | wc -l

# bare baseUrl imports
git grep -nE "from ['\"](lib|components|types|utils|hooks|schemas|actions|providers|app|emails|jobs|assets)/" -- "*.ts" "*.tsx" | wc -l

# relative imports three or more levels up, outside tests
git grep -nE "from ['\"](\.\./){3,}" -- app lib components utils hooks actions types schemas providers jobs emails | wc -l

# files that declare their own DAY_MS
git grep -lE "^\s*(export )?const DAY_MS\b" -- app lib components utils hooks actions jobs schemas | wc -l

# files directly in lib/
git ls-files lib | grep -cE "^lib/[^/]+\.tsx?$"
```

A number that went up since the baseline means a pull request added a defect; find it with `git log -S` and fix it. One rise is allowed until the planned `constants/` folder exists: a new file may declare a private copy of an owner-less value (`constants-and-types.md` section 4).

## Deprecated & Superseded Approaches

- None. This rule replaces nothing that was built. The alternatives that were considered are in `docs/decisions/2026-12-06-code-structure-and-api-conventions.md`.
