# Explore programs and plan detail pages: pr-1797

> Folder named after the pull request until it is renamed to the model that generated this design.

Program listing and detail refresh: featured carousel, results, and the class, consultation, subscription and webinar plan pages.

From [#1797](https://github.com/Practitionist/familiarise_web/pull/1797), "Refine expert and program discovery UI": branch `fix/explore-modern-elegant-ui` at `114743514`, built on dev `ab4ea5e16` (2026-09-29). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                                       | What it is                   |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/components/SectionHeader.tsx.txt`                                                         | changed by the PR, 53 lines  |
| `src/app/explore/programs/ProgramsInteractiveContent.tsx.txt`                                              | changed by the PR, 308 lines |
| `src/app/explore/programs/components/AdvancedFilters.tsx.txt`                                              | changed by the PR, 330 lines |
| `src/app/explore/programs/components/FeaturedCarousel.tsx.txt`                                             | changed by the PR, 167 lines |
| `src/app/explore/programs/components/ProgramCard.tsx.txt`                                                  | changed by the PR, 454 lines |
| `src/app/explore/programs/components/ProgramResults.tsx.txt`                                               | changed by the PR, 91 lines  |
| `src/app/explore/programs/components/ProgramRow.tsx.txt`                                                   | changed by the PR, 91 lines  |
| `src/app/explore/programs/components/ProgramTabs.tsx.txt`                                                  | changed by the PR, 55 lines  |
| `src/app/explore/programs/components/StaticTopRows.tsx.txt`                                                | changed by the PR, 107 lines |
| `src/app/explore/programs/plans/classes/[classPlanId]/components/ClassDetails.tsx.txt`                     | changed by the PR, 250 lines |
| `src/app/explore/programs/plans/components/FeatureItem.tsx.txt`                                            | changed by the PR, 19 lines  |
| `src/app/explore/programs/plans/components/PlanDetailBody.tsx.txt`                                         | changed by the PR, 160 lines |
| `src/app/explore/programs/plans/consultations/[consultationPlanId]/components/ConsultationDetails.tsx.txt` | changed by the PR, 165 lines |
| `src/app/explore/programs/plans/subscriptions/[subscriptionPlanId]/components/SubscriptionDetails.tsx.txt` | changed by the PR, 185 lines |
| `src/app/explore/programs/plans/webinars/[webinarPlanId]/components/WebinarDetails.tsx.txt`                | changed by the PR, 318 lines |
