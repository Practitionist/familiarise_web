# Explore experts listing: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

A redesigned expert card, filter panel and sticky filter bar polish, and the expert details sheet.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                              | What it is                   |
| ----------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/experts/ExpertsInteractiveContent.tsx.txt`       | changed by the PR, 261 lines |
| `src/app/explore/experts/components/ConsultantCard.tsx.txt`       | changed by the PR, 610 lines |
| `src/app/explore/experts/components/ExpertDetailsSheet.tsx.txt`   | changed by the PR, 433 lines |
| `src/app/explore/experts/components/FilterPanel.tsx.txt`          | changed by the PR, 538 lines |
| `src/app/explore/experts/components/SatisfiedTestimonial.tsx.txt` | changed by the PR, 148 lines |
| `src/app/explore/experts/components/StickyFilterBar.tsx.txt`      | changed by the PR, 250 lines |
| `src/app/explore/experts/hooks/useExpertFilterChips.ts.txt`       | changed by the PR, 279 lines |
| `src/app/explore/experts/hooks/useExpertsFilters.ts.txt`          | changed by the PR, 104 lines |
| `src/hooks/use-initial-filter-scroll.ts.txt`                      | new in the PR, 26 lines      |
