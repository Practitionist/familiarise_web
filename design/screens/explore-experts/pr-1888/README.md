# Explore experts listing: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

Directory cards, filters, skeletons and the expert quick view, with the animated black hero restored. Shared styles are in `app/explore-ui.css`.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                              | What it is                          |
| ----------------------------------------------------------------- | ----------------------------------- |
| `screenshots/`                                                    | 6 captures from the PR's own review |
| `src/app/explore-ui.css.txt`                                      | new in the PR, 179 lines            |
| `src/app/explore/experts/ExpertsInteractiveContent.tsx.txt`       | changed by the PR, 234 lines        |
| `src/app/explore/experts/components/ConsultantCard.tsx.txt`       | changed by the PR, 487 lines        |
| `src/app/explore/experts/components/DomainGrid.tsx.txt`           | changed by the PR, 98 lines         |
| `src/app/explore/experts/components/ExpertDetailsSheet.tsx.txt`   | changed by the PR, 440 lines        |
| `src/app/explore/experts/components/ExpertMiniCard.tsx.txt`       | changed by the PR, 146 lines        |
| `src/app/explore/experts/components/ExpertResults.tsx.txt`        | changed by the PR, 163 lines        |
| `src/app/explore/experts/components/FeaturedExperts.tsx.txt`      | changed by the PR, 219 lines        |
| `src/app/explore/experts/components/SatisfiedTestimonial.tsx.txt` | changed by the PR, 142 lines        |
| `src/app/explore/experts/components/StickyFilterBar.tsx.txt`      | changed by the PR, 250 lines        |
| `src/app/explore/experts/loading.tsx.txt`                         | changed by the PR, 22 lines         |
| `src/app/explore/experts/page.tsx.txt`                            | changed by the PR, 150 lines        |
