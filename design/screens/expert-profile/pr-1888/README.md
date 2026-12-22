# Expert profile: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

An offering preview in place of the read-only calendar, one page-level plan choice driving preview, price and booking, Date → Time → Review consultation booking, and mentorship start date → cycle review. Captures are in `screenshots/`.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                  | What it is                                   |
| ------------------------------------------------------------------------------------- | -------------------------------------------- |
| `screenshots/`                                                                        | 22 captures from the PR's own review         |
| `original-README.md`                                                                  | The PR's design write-up as it was committed |
| `src/app/explore/experts/[consultantId]/ExpertProfileClient.tsx.txt`                  | changed by the PR, 602 lines                 |
| `src/app/explore/experts/[consultantId]/components/ConsultantSkeletonLoader.tsx.txt`  | changed by the PR, 83 lines                  |
| `src/app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx.txt` | changed by the PR, 862 lines                 |
| `src/app/explore/experts/[consultantId]/components/CustomAvailability.tsx.txt`        | changed by the PR, 241 lines                 |
| `src/app/explore/experts/[consultantId]/components/ExpertPricing.tsx.txt`             | changed by the PR, 315 lines                 |
| `src/app/explore/experts/[consultantId]/components/OfferingPlanSelector.tsx.txt`      | new in the PR, 45 lines                      |
| `src/app/explore/experts/[consultantId]/components/OfferingPreview.tsx.txt`           | new in the PR, 117 lines                     |
| `src/app/explore/experts/[consultantId]/components/ProfileHeader.tsx.txt`             | changed by the PR, 217 lines                 |
| `src/app/explore/experts/[consultantId]/components/Review.tsx.txt`                    | changed by the PR, 100 lines                 |
| `src/app/explore/experts/[consultantId]/components/SlotList.tsx.txt`                  | changed by the PR, 93 lines                  |
| `src/app/explore/experts/[consultantId]/components/SubscriptionPricingToggle.tsx.txt` | changed by the PR, 545 lines                 |
| `src/app/explore/experts/[consultantId]/components/TrialBookingModal.tsx.txt`         | changed by the PR, 320 lines                 |
| `src/app/explore/experts/[consultantId]/components/WeeklyAvailability.tsx.txt`        | changed by the PR, 223 lines                 |
| `src/app/explore/experts/[consultantId]/hooks/useAvailabilityWindow.ts.txt`           | changed by the PR, 241 lines                 |
| `src/app/explore/experts/[consultantId]/offering-selection.ts.txt`                    | new in the PR, 40 lines                      |
| `src/app/explore/experts/[consultantId]/page.tsx.txt`                                 | changed by the PR, 73 lines                  |
| `src/components/booking/BookingCalendarLoadingGrid.tsx.txt`                           | new in the PR, 26 lines                      |
| `src/components/booking/BookingSteps.tsx.txt`                                         | new in the PR, 51 lines                      |
| `src/components/booking/BookingSummary.tsx.txt`                                       | new in the PR, 31 lines                      |
| `src/components/booking/RegistrationReview.tsx.txt`                                   | new in the PR, 101 lines                     |
