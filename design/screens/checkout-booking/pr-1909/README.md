# Checkout and booking surfaces: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

`CheckoutSharedSections` (error state, expert header, pricing breakdown, payment methods) shared by the four plan checkouts, and the trial checkout grid fix.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                         | What it is                   |
| ------------------------------------------------------------ | ---------------------------- |
| `src/app/checkout/CheckoutSkeletons.tsx.txt`                 | changed by the PR, 43 lines  |
| `src/app/checkout/checkout-failure/page.tsx.txt`             | changed by the PR, 189 lines |
| `src/app/checkout/checkout-success/page.tsx.txt`             | changed by the PR, 473 lines |
| `src/app/checkout/components/CheckoutSharedSections.tsx.txt` | new in the PR, 414 lines     |
| `src/app/checkout/plans/class/[planId]/page.tsx.txt`         | changed by the PR, 789 lines |
| `src/app/checkout/plans/consultation/[planId]/page.tsx.txt`  | changed by the PR, 823 lines |
| `src/app/checkout/plans/layout.tsx.txt`                      | changed by the PR, 45 lines  |
| `src/app/checkout/plans/subscription/[planId]/page.tsx.txt`  | changed by the PR, 787 lines |
| `src/app/checkout/plans/webinar/[planId]/page.tsx.txt`       | changed by the PR, 859 lines |
| `src/lib/booking/selection.ts.txt`                           | new in the PR, 32 lines      |
