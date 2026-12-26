# Before the redesign (December 2026)

The Overview had an "Action required" box, a setup list, stat tiles, quick links and recent activity for operators, two tile rows for finance, a queue count for support and one card for members. The menu was grouped as My work, People, Sponsor, Host and Insights, with Collaborations and Consent as their own entries.

Kept here: the Overview's files, the menu builder and the two files that derived the Overview's lists. The sidebar, header and phone bar were not part of the redesign. The screenshots use sample data inside the real frame.

These files no longer compile against the current model, so they are a reference, not a drop-in. To bring the Overview back, check out the whole feature's parent commit, or copy its files from `src/` without the `.txt` suffix and port them: `deriveActionCenter` now takes the viewer as a third argument, the snapshot fields changed (the business check and billing-configured fields are gone) and `home/` now imports exports the old `org-activation.ts` does not have.

## Programs and contracts

Each was one long page: a table with up to six buttons a row, and dialogs for create, edit, amend, manage, view and renew. The warnings about unusual funding pairings were banners with a confirmation box (`MotivationBanner`, `AdvancedPermutationGate`). They moved to one address per screen; the old files are under `src/` and the pictures are `programs-*.webp` and `contracts-*.webp`.
