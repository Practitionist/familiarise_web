# Explore programs and plan detail pages: pr-1750

> Folder named after the pull request until it is renamed to the model that generated this design.

Program cards with real covers, collapsed discovery rails and the shared hero.

From [#1750](https://github.com/Practitionist/familiarise_web/pull/1750), "Explore redesign: unified heroes, Recommended sort, tabbed org profiles, collapsed program rails": branch `hotfix/unified-explore-cards` at `4a3ae1fb6`, built on dev `1a9bddc34` (2026-09-19). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                          | What it is                   |
| ------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/components/ExploreHero.tsx.txt`              | new in the PR, 85 lines      |
| `src/app/explore/programs/ProgramsInteractiveContent.tsx.txt` | changed by the PR, 264 lines |
| `src/app/explore/programs/components/ProgramCard.tsx.txt`     | changed by the PR, 534 lines |
| `src/app/explore/programs/components/StaticTopRows.tsx.txt`   | changed by the PR, 67 lines  |
| `src/app/explore/programs/page.tsx.txt`                       | changed by the PR, 162 lines |
