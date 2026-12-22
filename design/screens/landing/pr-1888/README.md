# Landing page: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

A customer-first landing built around the new Familiarise logo: hero with a product preview, discovery, reviews and FAQ. Captures are in `screenshots/`, and the PR's own write-up is `original-README.md`.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                              | What it is                                   |
| ------------------------------------------------- | -------------------------------------------- |
| `screenshots/`                                    | 10 captures from the PR's own review         |
| `original-README.md`                              | The PR's design write-up as it was committed |
| `src/app/page.tsx.txt`                            | changed by the PR, 86 lines                  |
| `src/components/home/LandingDiscovery.tsx.txt`    | new in the PR, 130 lines                     |
| `src/components/home/LandingFAQ.tsx.txt`          | new in the PR, 89 lines                      |
| `src/components/home/LandingHero.tsx.txt`         | new in the PR, 83 lines                      |
| `src/components/home/LandingHeroSkeleton.tsx.txt` | changed by the PR, 44 lines                  |
| `src/components/home/LandingPortrait.tsx.txt`     | new in the PR, 46 lines                      |
| `src/components/home/LandingReviews.tsx.txt`      | new in the PR, 91 lines                      |
| `src/components/home/LandingSections.tsx.txt`     | new in the PR, 264 lines                     |
| `src/components/home/LandingShared.tsx.txt`       | new in the PR, 77 lines                      |
| `src/components/home/LandingSkeletons.tsx.txt`    | new in the PR, 22 lines                      |
| `src/components/home/ProductPreview.tsx.txt`      | new in the PR, 147 lines                     |
| `src/lib/home/landing-content.ts.txt`             | new in the PR, 55 lines                      |
