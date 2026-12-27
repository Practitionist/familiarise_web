# Before the redesign (December 2026)

Money, System health and the settings pages were wide tables of columns. Payments, Refunds, Disputes and Payouts each had a row of small buttons at the end; a payout had no page of its own, and the reasons it waited were not shown. The evidence form for a dispute sat open under the facts, with its one-time send beside "Save draft". Invoices and tax, and Pricing and referrals, were cards with a table inside and their forms open above it.

System health opened on tables of jobs with "Run now" on every line, the email limits form above the tabs, and a form that declared an outage before anyone knew how many sessions it touched. Site settings showed every control at once. The activity log printed codes such as `payout.approve` and left out what changed.

Kept here as a reference, each file under a line naming its path: `src/money.tsx.txt` holds Payments, Refunds, Disputes, Payouts, Invoices and tax, and Pricing and referrals; `src/running-the-site.tsx.txt` holds System health, Announcements, Newsletter, Feedback, Site settings, Team and the activity log. To try one, copy its part back to that path; to bring a whole page back, check out the feature's parent commit.
