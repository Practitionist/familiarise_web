# Before the redesign (December 2026)

The Overview had an "Action required" box, a setup list, stat tiles, quick links and recent activity for operators, two tile rows for finance, a queue count for support and one card for members. The menu was grouped as My work, People, Sponsor, Host and Insights, with Collaborations and Consent as their own entries.

Kept here: the Overview's files, the menu builder and the two files that derived the Overview's lists. The sidebar, header and phone bar were not part of the redesign. The screenshots use sample data inside the real frame.

These files no longer compile against the current model, so they are a reference, not a drop-in. To bring the Overview back, check out the whole feature's parent commit, or copy its files from `src/` without the `.txt` suffix and port them: `deriveActionCenter` now takes the viewer as a third argument, the snapshot fields changed (the business check and billing-configured fields are gone) and `home/` now imports exports the old `org-activation.ts` does not have.

## Programs and contracts

Each was one long page: a table with up to six buttons a row, and dialogs for create, edit, amend, manage, view and renew. The warnings about unusual funding pairings were banners with a confirmation box (`MotivationBanner`, `AdvancedPermutationGate`). They moved to one address per screen; the old files are under `src/` and the pictures are `programs-*.webp` and `contracts-*.webp`.

## People

Members was a table with an edit and a delete icon on each row, one dialog to edit, one to add a single address and one to paste a list; invitations were a second table with icon buttons. My program and My pay were stacked tables with their own upcoming sessions, and leaving was a form post that came back with an error code. Appointments ordered a table by booking date, searched only the page on screen and called the third tab Unscheduled. The old files are under `src/`: `members/`, `my-program/`, `compensation/`, `appointments/` and `LeaveOrganization.tsx`.

## Billing and settings

Billing had three tabs and a More menu: invoices with figure tiles and a drawer for one invoice, a wallet or licence tab, a purchase-order table with its own tiles, and card disputes and member spend under More. Changing how the organisation pays was not offered: people wrote to support. Settings was a narrow list of six sections, and General was one long page with the profile, tax details, capabilities, refund rules, recordings and a "Danger Zone". The extra-session page was a stack of cards. The old files are under `src/`: `billing/`, `purchase-orders/`, `disputes/`, `reimbursements/`, `settings/` and `overage/page.tsx`. Route files, the list of sections and small readers are not kept.

## Offerings, payouts and stopping them

Catalog had a tab for each type of offering, each a table with an icon to withdraw a row, and the expert was picked above the tabs before "New webinar" or "New class" could be pressed. Co-hosts were stacked cards with every term open. Payouts had three tabs: a batch table with the deductions in a tooltip and only an Approve button, the latest 50 earnings under it, one form for the bank account, and rate cards with a choice of plan type that had no effect. The page behind the "this wasn’t me" email link said "Freeze" and named nobody. The old files are `catalog/` and `payouts/` under `src/app/dashboard/organization/[orgId]/`, and `src/app/dashboard/payouts/freeze/page.tsx.txt`. The co-hosts' cards are still the expert's own Collaborations page (`components/collaborators`).

## Records, help and All organisations

Reports was two rows of figure tiles and tables, with the last 30 days of wallet movements totalled by reason at the end. The activity log was a five-column table with one Category filter, and Data permissions two tables. Inside an organisation, Help & support listed cases in a table and repeated the session ratings on its activity page. All organisations showed figure tiles, cards grouped by role and a collapsed "Not active" group. The create wizard had a step of its own for revenue rates, which it never saved. The old files are under `src/`: `analytics/`, `audit/`, `support/`, `org-workspace/` and `components/organization/create-wizard/`.
