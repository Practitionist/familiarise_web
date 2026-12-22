# W2-5 — Newsletter campaigns: one row per recipient, sent by the email job; confirm with a button; signup cooldown

Worktree: `/home/user/worktrees/comms-campaigns` · Branch: `claude/comms-campaigns` (from `origin/dev` at `e4dc5c351`) · Deliver: one DRAFT PR into `dev` (two if the diff would pass about 60 files: schema plus sending first, then the confirm page and cooldown).

Read first: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md` (binding); `prisma/AGENTS.md`, `lib/cron/AGENTS.md`, `docs/email/README.md`, the growth and notifications skills under `.claude/skills/`; issue #2508 in full with comments (its design sketch is the starting point, corrected below); the "Campaigns" rows of issue #2767.

## What is wrong today (verify each in code before fixing; report any that is not true)

- `app/api/admin/newsletter/broadcast/route.ts` loops over the whole list inside one request and keeps no record of who received what. A warm-up send followed by the full send mails the warm-up group twice. A send near its cap outlives the request, and above 2,000 recipients it is refused outright.
- `app/api/newsletter/confirm` subscribes on a plain GET, so a mail scanner that follows links confirms the address.
- Nothing limits how often one address can be sent the "confirm your subscription" mail.
- Broadcast mail has no Reply-To.

## The owner's decisions

In-house campaign tables (no vendor broadcast product); drained by the existing email job on the one ticker; consent rechecked per recipient at send time; the confirm page shows a button and only the button's POST subscribes; a per-address signup cooldown.

## Numbered work

1. **Schema** (new migration folder, written against a local database; follow `prisma/AGENTS.md` for naming, constraints and the docs that must change with a schema change). `Campaign` (subject, the template or content reference the broadcast uses today, audience definition as the broadcast defines it today, `scheduledAt`, status, counts, who created it) and `CampaignRecipient` (campaign, mailing-list member, address at enqueue time, status, provider message id, attempt bookkeeping) with a unique key on (campaign, member) so nobody is mailed twice by one campaign. Status sets are small: only states an active flow uses today (no speculative states; `AGENTS.md` §1.2). Ids via `newId()`. Use the existing `EmailOutbox` for the actual sends if its shape fits (one outbox row per recipient keyed by the campaign-recipient id); if it does not fit, say why in the report before adding send bookkeeping to `CampaignRecipient`. Decide by reading how `EmailOutbox` is drained and deduplicated; prefer reuse.
2. **Admin action records, the job sends.** The broadcast route validates with Zod and writes the `Campaign` (and its recipients, or lets the job expand the audience in bounded batches: pick the one that keeps the request short and is safe to retry) and returns. No send happens in the request. The 2,000 refusal goes away because size no longer matters to the request.
3. **Sending** is one step of the existing email drain job (or one new registry job if the drain cannot host it: read `lib/cron/AGENTS.md`; one implementation function, registered once, on the one ticker, Postgres lease, no Redis lock, no second scheduler). Each run claims a bounded batch with compare-and-set, rechecks at send time that the member is still confirmed and not unsubscribed or suppressed, passes every recipient through the delivery guard (`deliver()` or `heldRecipientDomain()` as `docs/email/README.md` requires), respects the provider's rate and the function's time budget, records the provider id, and marks the campaign finished when no recipient is left. A crash mid-batch must not double-send: prove it with a test. One Sentry report per run.
4. **Warm-up then full send** is one campaign sent in two steps (or two campaigns where the second excludes recipients of the first): whichever is simpler in the code, the warm-up group gets exactly one copy. Keep the warm-up feature only if the admin screen uses it today.
5. **Reply-To** on campaign mail, set to the address the product already uses for replies (find it in the email config; do not invent one; if none exists, STOP this item and report).
6. **Confirm with a button.** GET on the confirm link renders a page with a "Confirm subscription" button and changes nothing; the button's POST (same signed token, same expiry) subscribes. A link that is already used or expired shows the existing message. Unsubscribe keeps its RFC 8058 one-click POST exactly as it is.
7. **Signup cooldown.** A repeat signup for an address that already has an unexpired pending confirmation does not send another mail inside the cooldown (pick the window from the existing token expiry and rate-limit conventions; state it in the PR), and the response does not reveal whether the address is known. Store what is needed on the existing member row if a column already fits; a new column only if nothing does.
8. **Admin screen**: the existing broadcast screen shows a campaign's status and counts (queued, sent, skipped with reason, failed) from the new rows. Small change; no new page unless the existing one cannot show it.
9. **Docs** per `docs/AGENTS.md`: the email and growth docs, the job tables, the schema docs. **Tests** first, each failing on `origin/dev`: the request sends nothing itself; one recipient gets one mail per campaign across warm-up and full send and across a crash and re-run; an unsubscribe between enqueue and send is honoured; the held-domain guard is honoured; GET confirm changes nothing and POST subscribes; the cooldown suppresses the second mail; the database tier covers the claim and the unique key.

## Collaborator and organisation scope (required in the PR body)

The newsletter is a platform list. State from code whether any organisation or collaborator path touches it (expected: none; an organisation's own announcements are a different feature, #3552). If none, say so and why, and add no organisation test.

## Out of scope

Announcements (#3552), win-back and consent-gated marketing (#2562), a vendor broadcast product, scheduling UI beyond a `scheduledAt` the job honours, MX records and DNS, link-signing key rotation. No feature flag and no env knob.

## Delivery

- Title: `feat(newsletter): a campaign is recorded and sent by the email job with one row per recipient; confirming takes a button`. Body per the common rules; `Closes #2508` with its title, `Part of #3144` with its title.
- The migration is not applied anywhere by you; say in the PR body that it reaches the databases through `db-migrate.yml` after the owner approves.
- Report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W2-5.md`: branch, head, PR number, the design choices made at items 1 to 4 with the reason, checks with numbers, needs-decision items, not-verified items.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
