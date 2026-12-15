# Expert profile: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

A plan switcher (`PlanDetailsSnapshot`) kept in sync with the pricing sidebar, step-by-step consultation and mentorship dialogs (`BookingSteps`, `BookingSummary`, `RegistrationReview`), redesigned review cards and review composers. `mockup.html` shows the switcher and the three-step dialog.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                  | What it is                                            |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `mockup.html`                                                                         | A self-contained static preview; open it in a browser |
| `src/app/explore/experts/[consultantId]/ExpertProfileClient.tsx.txt`                  | changed by the PR, 684 lines                          |
| `src/app/explore/experts/[consultantId]/components/ConsultantAvailability.tsx.txt`    | changed by the PR, 238 lines                          |
| `src/app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx.txt` | changed by the PR, 1111 lines                         |
| `src/app/explore/experts/[consultantId]/components/ExpertPricing.tsx.txt`             | changed by the PR, 403 lines                          |
| `src/app/explore/experts/[consultantId]/components/PlanDetailsSnapshot.tsx.txt`       | new in the PR, 831 lines                              |
| `src/app/explore/experts/[consultantId]/components/Review.tsx.txt`                    | changed by the PR, 118 lines                          |
| `src/app/explore/experts/[consultantId]/components/ReviewsSection.tsx.txt`            | changed by the PR, 188 lines                          |
| `src/app/explore/experts/[consultantId]/components/SlotList.tsx.txt`                  | changed by the PR, 93 lines                           |
| `src/app/explore/experts/[consultantId]/components/SubscriptionPricingToggle.tsx.txt` | changed by the PR, 894 lines                          |
| `src/app/explore/experts/[consultantId]/components/TrialBookingModal.tsx.txt`         | changed by the PR, 316 lines                          |
| `src/app/explore/experts/[consultantId]/day-state.ts.txt`                             | changed by the PR, 354 lines                          |
| `src/components/booking/BookingCalendarLoadingGrid.tsx.txt`                           | new in the PR, 28 lines                               |
| `src/components/booking/BookingSteps.tsx.txt`                                         | new in the PR, 51 lines                               |
| `src/components/booking/BookingSummary.tsx.txt`                                       | new in the PR, 36 lines                               |
| `src/components/booking/RegistrationReview.tsx.txt`                                   | new in the PR, 100 lines                              |
| `src/components/reviews/ProfileReviewComposer.tsx.txt`                                | changed by the PR, 87 lines                           |
| `src/components/reviews/ReviewComposer.tsx.txt`                                       | changed by the PR, 220 lines                          |
