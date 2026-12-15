# Legal and marketing pages: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

Pricing page tweaks. A phone capture is in `screenshots/`.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                   | What it is                          |
| -------------------------------------- | ----------------------------------- |
| `screenshots/`                         | 1 captures from the PR's own review |
| `src/app/(pages)/pricing/page.tsx.txt` | changed by the PR, 310 lines        |
