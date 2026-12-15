# Checkout and booking surfaces: pr-1888

> Folder named after the pull request until it is renamed to the model that generated this design.

Calendar shells, appointment-day expansion, planner price and currency fields, and checkout recovery and selection helpers.

From [#1888](https://github.com/Practitionist/familiarise_web/pull/1888), "Modernize Explore, pricing, booking, and landing UI": branch `ui/explore-booking-refresh` at `0a33bd0c0`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                                                | What it is                    |
| ----------------------------------------------------------------------------------- | ----------------------------- |
| `src/app/checkout/components/AvailabilityRecovery.tsx.txt`                          | new in the PR, 29 lines       |
| `src/app/checkout/components/RazorpayCheckout.tsx.txt`                              | changed by the PR, 378 lines  |
| `src/app/checkout/plans/consultation/[planId]/page.tsx.txt`                         | changed by the PR, 1048 lines |
| `src/app/checkout/plans/subscription/[planId]/page.tsx.txt`                         | changed by the PR, 987 lines  |
| `src/app/checkout/plans/utils.ts.txt`                                               | changed by the PR, 483 lines  |
| `src/components/appointments/AppointmentCalendar.tsx.txt`                           | changed by the PR, 251 lines  |
| `src/components/dashboard/shared/requests/components/TrialScheduleCalendar.tsx.txt` | changed by the PR, 480 lines  |
| `src/components/planner/components/form-fields/PriceField.tsx.txt`                  | changed by the PR, 184 lines  |
| `src/components/scheduling/UnifiedCalendar.tsx.txt`                                 | changed by the PR, 2609 lines |
| `src/lib/booking/checkout-recovery.ts.txt`                                          | new in the PR, 13 lines       |
| `src/lib/booking/selection.ts.txt`                                                  | new in the PR, 32 lines       |
