# Explore experts listing: pr-1797

> Folder named after the pull request until it is renamed to the model that generated this design.

A calmer listing: featured experts, results and rows with consistent spacing and reduced-motion-aware interactions.

From [#1797](https://github.com/Practitionist/familiarise_web/pull/1797), "Refine expert and program discovery UI": branch `fix/explore-modern-elegant-ui` at `114743514`, built on dev `ab4ea5e16` (2026-09-29). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                         | What it is                   |
| ------------------------------------------------------------ | ---------------------------- |
| `src/app/explore/experts/ExpertsInteractiveContent.tsx.txt`  | changed by the PR, 217 lines |
| `src/app/explore/experts/components/ConsultantCard.tsx.txt`  | changed by the PR, 487 lines |
| `src/app/explore/experts/components/ExpertMiniCard.tsx.txt`  | changed by the PR, 146 lines |
| `src/app/explore/experts/components/ExpertResults.tsx.txt`   | changed by the PR, 140 lines |
| `src/app/explore/experts/components/ExpertRow.tsx.txt`       | changed by the PR, 93 lines  |
| `src/app/explore/experts/components/FeaturedExperts.tsx.txt` | changed by the PR, 190 lines |
| `src/app/explore/experts/components/StaticTopRows.tsx.txt`   | changed by the PR, 88 lines  |
| `src/app/explore/experts/page.tsx.txt`                       | changed by the PR, 150 lines |
