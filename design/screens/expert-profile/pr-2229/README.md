# Expert profile: pr-2229

> Folder named after the pull request until it is renamed to the model that generated this design.

Storefront cards headed by the offering rather than by its length.

From [#2229](https://github.com/Practitionist/familiarise_web/pull/2229), "key storefront cards by the offering, not by its length": branch `feat/expert-storefront-merch` at `7290bfb12`, built on dev `48519e542` (2026-10-19). Names predate the expert and learner renames, so this code does not compile against today's dev.

## The look

- Each plan tab in the booking card is labelled with the expert's own plan title, not "1 Hour (1)", "1 Hour (2)".
- Above the card's title, an eyebrow reads `Video meeting · 60 mins`. A plan the expert marked gets a small emerald "Popular" pill beside it.
- The subtitle shows only when the plan has one, and the booking dialog is titled "Book <plan title>".
- Lengths read `30 mins`, `60 mins`, `90 mins`, `2 hours` (`session-length.ts`), so no copy shows "0.5 hour".
- A profile-level FAQ accordion (the shared `PlanFaqAccordion`) sits above the experience section. It flattens the consultation plans' FAQs, drops repeated questions and stops at six.
- Plans come in the expert's order. The editor had a "Storefront" section with a `Position` number and a `Mark as popular` switch.

## Why it was not taken

- [#3542](https://github.com/Practitionist/familiarise_web/pull/3542) rebuilds the same parts: the booking panel, its plan picker (by plan name) and the pricing components.
- Review found that a plan title does not replace the term being bought (a subscription's months need their own line), that two plans may answer one FAQ question differently and only the first answer survived, that "Popular" has no data behind it ("Featured" fits an expert's own pick), and that the subscription card never showed the badge.

The ideas that live on in [#2228](https://github.com/Practitionist/familiarise_web/issues/2228): the card headed by the offering, expert-set plan order and a featured badge, and FAQs on the profile. Order and badge need new columns on the plan models, which this archive does not carry.

## Files

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. The schema, routes, editor manifests, data loader and tests stayed on the branch.

| File                                                                                  | What it is                   |
| ------------------------------------------------------------------------------------- | ---------------------------- |
| `src/app/explore/experts/[consultantId]/components/ConsultationPricingToggle.tsx.txt` | changed by the PR, 689 lines |
| `src/app/explore/experts/[consultantId]/components/ExpertPricing.tsx.txt`             | changed by the PR, 316 lines |
| `src/app/explore/experts/[consultantId]/components/ProfileFaqSection.tsx.txt`         | new in the PR, 51 lines      |
| `src/app/explore/experts/[consultantId]/defaults.ts.txt`                              | changed by the PR, 25 lines  |
| `src/app/explore/experts/[consultantId]/utils/session-length.ts.txt`                  | new in the PR, 33 lines      |
