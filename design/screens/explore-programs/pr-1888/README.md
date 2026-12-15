# Explore programs and plan detail pages: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

Program directory and plan detail pages with a shared image hero, registration review before checkout and the curriculum download UI. Captures are in `screenshots/`.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                                       | What it is                           |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `screenshots/`                                                                                             | 19 captures from the PR's own review |
| `src/app/explore/programs/ProgramsExploreSkeleton.tsx.txt`                                                 | changed by the PR, 55 lines          |
| `src/app/explore/programs/ProgramsInteractiveContent.tsx.txt`                                              | changed by the PR, 319 lines         |
| `src/app/explore/programs/components/CategoryGrid.tsx.txt`                                                 | changed by the PR, 93 lines          |
| `src/app/explore/programs/components/FeaturedCarousel.tsx.txt`                                             | changed by the PR, 168 lines         |
| `src/app/explore/programs/components/ProgramCard.tsx.txt`                                                  | changed by the PR, 451 lines         |
| `src/app/explore/programs/components/ProgramResults.tsx.txt`                                               | changed by the PR, 115 lines         |
| `src/app/explore/programs/components/ProgramTabs.tsx.txt`                                                  | changed by the PR, 61 lines          |
| `src/app/explore/programs/plans/PlanDetailSkeleton.tsx.txt`                                                | changed by the PR, 38 lines          |
| `src/app/explore/programs/plans/classes/[classPlanId]/components/BatchSchedule.tsx.txt`                    | changed by the PR, 260 lines         |
| `src/app/explore/programs/plans/classes/[classPlanId]/components/ClassDetails.tsx.txt`                     | changed by the PR, 231 lines         |
| `src/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration.tsx.txt`          | changed by the PR, 283 lines         |
| `src/app/explore/programs/plans/components/FeatureItem.tsx.txt`                                            | changed by the PR, 19 lines          |
| `src/app/explore/programs/plans/components/PlanDetailBody.tsx.txt`                                         | changed by the PR, 216 lines         |
| `src/app/explore/programs/plans/components/PlanHero.tsx.txt`                                               | new in the PR, 49 lines              |
| `src/app/explore/programs/plans/consultations/[consultationPlanId]/components/ConsultationDetails.tsx.txt` | changed by the PR, 180 lines         |
| `src/app/explore/programs/plans/subscriptions/[subscriptionPlanId]/components/SubscriptionDetails.tsx.txt` | changed by the PR, 206 lines         |
| `src/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration.tsx.txt`     | changed by the PR, 327 lines         |
| `src/app/explore/programs/plans/webinars/[webinarPlanId]/components/WebinarDetails.tsx.txt`                | changed by the PR, 299 lines         |
| `src/components/plans/PlanBrochureDownload.tsx.txt`                                                        | new in the PR, 74 lines              |
