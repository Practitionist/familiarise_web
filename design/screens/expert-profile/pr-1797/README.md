# Expert profile: pr-1797

> Folder named after the pull request until it is renamed to the model that generated this design.

An editorial review list, a booking-status palette (emerald for book now, amber for approval needed, with a legend), booking day state, and a mobile booking shortcut bar.

From [#1797](https://github.com/Practitionist/familiarise_web/pull/1797), "Refine expert and program discovery UI": branch `fix/explore-modern-elegant-ui` at `114743514`, built on dev `ab4ea5e16` (2026-09-29). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                  | What it is                   |
| ------------------------------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/components/MobileBookingBar.tsx.txt`                                 | new in the PR, 67 lines      |
| `src/app/explore/experts/[consultantId]/ExpertProfileClient.tsx.txt`                  | changed by the PR, 545 lines |
| `src/app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx.txt` | changed by the PR, 681 lines |
| `src/app/explore/experts/[consultantId]/components/ExpertPricing.tsx.txt`             | changed by the PR, 344 lines |
| `src/app/explore/experts/[consultantId]/components/ProfileHeader.tsx.txt`             | changed by the PR, 214 lines |
| `src/app/explore/experts/[consultantId]/components/Review.tsx.txt`                    | changed by the PR, 94 lines  |
| `src/app/explore/experts/[consultantId]/components/ReviewsSection.tsx.txt`            | changed by the PR, 146 lines |
| `src/app/explore/experts/[consultantId]/components/SlotList.tsx.txt`                  | changed by the PR, 116 lines |
| `src/app/explore/experts/[consultantId]/day-state.ts.txt`                             | changed by the PR, 108 lines |
