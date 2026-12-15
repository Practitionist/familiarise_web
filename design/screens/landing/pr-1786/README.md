# Landing page: pr-1786

> Folder named after the pull request until it is renamed to the model that generated this design.

A search-first marketplace landing. The hero leads into discovery cards for experts, programs, organisations and recordings in the Explore pages' visual language, built from real expert inventory and published reviews. How it works is shorter, and a new next-step section offers expert and organisation pathways.

From [#1786](https://github.com/Practitionist/familiarise_web/pull/1786), "Rebuild the landing page around the public marketplace": branch `fix/public-landing-page-refresh` at `5cd5ca366`, built on dev `3ebc28879` (2026-09-30). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                 | What it is                                            |
| ---------------------------------------------------- | ----------------------------------------------------- |
| `mockup.html`                                        | A self-contained static preview; open it in a browser |
| `src/app/page.tsx.txt`                               | changed by the PR, 108 lines                          |
| `src/components/home/CategoriesSection.tsx.txt`      | changed by the PR, 112 lines                          |
| `src/components/home/FeaturedExpertsSection.tsx.txt` | changed by the PR, 148 lines                          |
| `src/components/home/FeaturesSection.tsx.txt`        | changed by the PR, 233 lines                          |
| `src/components/home/HeroSection.tsx.txt`            | changed by the PR, 236 lines                          |
| `src/components/home/HomeSectionSkeletons.tsx.txt`   | changed by the PR, 72 lines                           |
| `src/components/home/HowItWorksSection.tsx.txt`      | changed by the PR, 87 lines                           |
| `src/components/home/LandingHeroSkeleton.tsx.txt`    | changed by the PR, 35 lines                           |
| `src/components/home/NextStepSection.tsx.txt`        | new in the PR, 129 lines                              |
| `src/components/home/TestimonialsSection.tsx.txt`    | changed by the PR, 120 lines                          |
| `src/components/home/data.ts.txt`                    | changed by the PR, 366 lines                          |
