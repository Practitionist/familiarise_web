# Explore programs and plan detail pages: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

Plan detail pages whose expert links only render for verified experts, the recordings page, and singular units for counts of one.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                                       | What it is                   |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/components/FacetRail.tsx.txt`                                                             | changed by the PR, 119 lines |
| `src/app/explore/programs/ProgramsInteractiveContent.tsx.txt`                                              | changed by the PR, 342 lines |
| `src/app/explore/programs/components/FeaturedCarousel.tsx.txt`                                             | changed by the PR, 199 lines |
| `src/app/explore/programs/components/ProgramCard.tsx.txt`                                                  | changed by the PR, 437 lines |
| `src/app/explore/programs/plans/classes/[classPlanId]/components/ClassDetails.tsx.txt`                     | changed by the PR, 254 lines |
| `src/app/explore/programs/plans/classes/[classPlanId]/components/ClientClassRegistration.tsx.txt`          | changed by the PR, 283 lines |
| `src/app/explore/programs/plans/components/PlanDetailBody.tsx.txt`                                         | changed by the PR, 321 lines |
| `src/app/explore/programs/plans/consultations/[consultationPlanId]/components/ConsultationDetails.tsx.txt` | changed by the PR, 189 lines |
| `src/app/explore/programs/plans/subscriptions/[subscriptionPlanId]/components/SubscriptionDetails.tsx.txt` | changed by the PR, 209 lines |
| `src/app/explore/programs/plans/webinars/[webinarPlanId]/components/ClientWebinarRegistration.tsx.txt`     | changed by the PR, 314 lines |
| `src/app/explore/programs/plans/webinars/[webinarPlanId]/components/WebinarDetails.tsx.txt`                | changed by the PR, 335 lines |
| `src/app/explore/recordings/[slug]/page.tsx.txt`                                                           | changed by the PR, 217 lines |
| `src/app/explore/recordings/page.tsx.txt`                                                                  | changed by the PR, 134 lines |
| `src/components/plans/PlanBrochureDownload.tsx.txt`                                                        | new in the PR, 113 lines     |
