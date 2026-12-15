# Site chrome: pr-1797

> Folder named after the pull request until it is renamed to the model that generated this design.

`globals.css` additions, saved as a diff.

From [#1797](https://github.com/Practitionist/familiarise_web/pull/1797), "Refine expert and program discovery UI": branch `fix/explore-modern-elegant-ui` at `114743514`, built on dev `ab4ea5e16` (2026-09-29). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                           | What it is                   |
| ------------------------------ | ---------------------------- |
| `src/app/globals.css.diff.txt` | changed by the PR, 100 lines |
