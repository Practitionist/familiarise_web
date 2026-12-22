# W1-5c — Every email names the environment that sent it, and the webhook ignores other environments' events

Worktree: `/home/user/worktrees/comms-relay-env-tag` · Branch: `claude/comms-relay-env-tag` (from `origin/dev` once #3613 AND W1-5b, the exact stored request, are merged into it) · Deliver: one DRAFT PR into `dev`, under 150 changed files (expect 8 to 11). PR 3 of 4 in workstream W1-5 "Relay fidelity".

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, root `AGENTS.md`, `docs/AGENTS.md`, `docs/email/README.md` (section 4, the webhook), `.claude/skills/notifications/SKILL.md`, `.claude/skills/billing-guardrails/references/resend.md`, `docs/deployment/vendor-environment-separation.md`, `docs/deployment/netlify.md` (environment variables), the spec `/tmp/claude-0/s/560398072242/scratchpad/specs/W1-5b-exact-stored-request.md`, and the design `/tmp/claude-0/s/560398072242/scratchpad/designs/W1-5-relay-fidelity.md` (rules E1 to E3).

Line numbers were read on `origin/claude/comms-relay-quota` at `6677be7e6`; W1-5b moves some of them. Re-read each on your base.

## Check against the decision

The owner's decision (every message carries a tag naming its environment; the webhook ignores events whose tag names another environment; it must work with today's one key and one webhook and after a later production-only key) is not built, is safe, and fits one small PR with no migration, provided W1-5b has merged. Without W1-5b it is not safe: adding a tag at send time would make a relay retry of a row staged before this deploy differ from its inline request, which Resend refuses under the same key ([Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)). With W1-5b the tag is part of the stored request and is replayed verbatim.

Two facts the builder must state in the PR body:
- **The filter keeps our records clean; it cannot unblock an address at Resend.** Resend's suppression is account-level ([Resend, `email.suppressed` payload: "on the account-level suppression list"](https://resend.com/docs/webhooks/emails/suppressed)). A preview bounce still blocks that address for production at Resend. If production later mails it, Resend emits `email.suppressed` tagged `production`, and production records the suppression then. Nothing is lost; only the earlier, wrong record goes away.
- **Today the filter is the only separation.** One API key and one webhook, on `https://familiarisenow.com/api/webhooks/resend`, receive every environment's mail (design §1.6, read live on 18 December). `RESEND_WEBHOOK_SECRET` is set on production only (`docs/deployment/vendor-environment-separation.md:60`), so no other deploy can even verify an event.

## Goal

Every message sent through `stage`/`attempt` carries the Resend tag `env=<environment>` and stores it on its outbox row, so a retry carries the same tag. The Resend webhook writes nothing (no `EmailEvent`, no suppression, no newsletter change) for an event whose `env` tag names a different environment from its own, and processes every untagged event as it does today.

## Current flow (file:line)

1. No message carries a tag: there is no `tags` key in any send under `lib/email/**`, `lib/newsletter/**` or `jobs/email/**` (grep; `retry-failed-emails.ts:631` is a Sentry tag). After W1-5b, `RenderedEmail` has an optional `tags` field and the row stores it, but nothing sets it.
2. The environment name exists in five copies of `NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? SENTRY_ENVIRONMENT`; the shared one is `jobEnvironment()` (`lib/cron/run-outcome.ts:32-38`, falls back to `"unknown"`, sliced to 32 characters). Its values: `production` on the production context only, `preview` on `deploy-preview` and `branch-deploy` (the `dev` deploy), `development` locally (`docs/deployment/netlify.md:169`; `docs/deployment/vendor-environment-separation.md:62`). The Novu key choice already keys on the same variable (`lib/novu/secret-key.ts:11-14`).
3. The webhook (`app/api/webhooks/resend/route.ts:164-247`) verifies the Svix signature (`:188-203`), parses with `resendWebhookEventSchema` (`:205-208`), then in one transaction writes `EmailEvent` (`:219-228`), scrubs erased-message events (`:229`) and applies suppression and newsletter effects (`applyRecipientEffects`, `:86-135`: hard bounce, complaint, `email.suppressed`, and contact events). The event schema (`schemas/webhooks/resend.ts:4-23`) has no `tags`, though it passes unknown keys through.
4. Resend puts the tags in every email event as an object map, `data.tags: {"name": "value"}` ([delivered](https://resend.com/docs/webhooks/emails/delivered), [bounced](https://resend.com/docs/webhooks/emails/bounced), [suppressed](https://resend.com/docs/webhooks/emails/suppressed)); the installed SDK types it the same way (`node_modules/resend/dist/index.d.mts:3041`, `tags?: Record<string, string>`).

## Target flow

- **E1. Every staged message carries the tag.** The wire request (W1-5b's single normaliser in `lib/email/deliver.ts`) appends `{name: "env", value: emailEnvironment()}` to the message's tags, where `emailEnvironment()` is `jobEnvironment()` with any character outside `[A-Za-z0-9_-]` replaced by `_` (the tag rule: [Resend, tags](https://resend.com/docs/dashboard/emails/tags); 256 characters at most, [send email](https://resend.com/docs/api-reference/emails/send-email)). It is computed at stage time, stored in the row's `tags` with the rest of the request, and sent by `attempt()` and by the relay from the row. Import `jobEnvironment` rather than adding a sixth copy of the variable read; if that import from `lib/cron/` into `lib/email/` is unwelcome, move `jobEnvironment` to a neutral module and update its importers in this PR (no re-export left behind).
- **E2. The webhook ignores another environment's event.** After signature verification and the parse, and before the transaction: if `data.tags.env` is a string and differs from `emailEnvironment()` of the receiving deploy, answer `200 {received: true, ignored: "environment"}` and write nothing. An event with no `tags`, or no `env` key, is processed exactly as today (fail open). The check covers every event type; only email events carry tags, so `domain.*` and `contact.*` are unaffected.
- **E3. The tags are parsed.** `resendEventDataSchema` gains `tags: z.record(z.string(), z.string()).optional().catch(undefined)`, so a malformed `tags` value is treated as absent rather than refusing the event with 400.
- **E4. One log line, no Sentry.** An ignored event logs `console.info("[resend-webhook] ignored <type>: env=<value>")` and nothing else. It is expected traffic (every preview send), not an error.

The rule is symmetric, so it keeps working when the owner later adds a production-only key: if that key belongs to a separate Resend team, production's webhook simply never sees other environments' events and E2 never fires; if it is a second key in the same team, events still arrive at the one webhook and E2 still filters them. If a second webhook is ever pointed at the `dev` deploy, the same code there ignores `production`-tagged events.

## Schema change

None. W1-5b added `EmailOutbox.tags JSONB`. Rows staged before this deploy have `tags` null and are sent untagged; their events arrive untagged and are processed as today. No backfill.

## Idempotency and replay argument

- The tag is part of the stored request, so the inline attempt, every relay retry and an admin replay send the same `tags` under the same key (`<emailType>/failed-email/<rowId>`). A row staged before this deploy keeps null tags for its whole life, so its retries match its first attempt.
- The tag is computed once, where the row is staged. A row staged by production and sent later is still `production`, whatever deploy happens to send it (today only production runs jobs, `docs/deployment/netlify.md:169`).
- Whether Resend compares tags in its idempotency payload check is **not verified** (its page does not define "payload"); storing them makes the question moot.
- The webhook side is idempotent as today: `EmailEvent.svixId` is unique and a repeat answers `duplicate: true` (`route.ts:234-236`). An ignored event writes nothing, so a Svix redelivery is ignored again.

## Worked example

On 22 December the deploy preview for PR #3640 sends a booking confirmation (`APPOINTMENT_BOOKED`) to the QA address `qa+asha@familiarisenow.com` with tag `env=preview`. The address bounces permanently. Resend posts `email.bounced` with `data.tags = {"env": "preview"}` to the production webhook.
- Today: production stores an `EmailEvent`, creates `EmailSuppression(qa+asha@…, HARD_BOUNCE)` and marks any matching newsletter row `BOUNCED`; production will never mail that address, though production never sent to it.
- After: production answers `200 {"received": true, "ignored": "environment"}` and writes nothing. Resend itself still holds the address on its account-level list; if production later sends a real booking email to it, Resend answers with `email.suppressed` tagged `env=production`, which production records as `MANUAL`.
- An organisation case: Acme Learning's owner Priya receives an organisation invoice (`ORG_INVOICE_ISSUED`) from production, tagged `env=production`; she marks it as spam. The complaint event is tagged `production` and processed as today: her address is suppressed and her newsletter consent withdrawn.

## Repository rules that bind this PR

- Every send through `stage`/`attempt`/`deliver`; the tag is added in the one normaliser, never by a sender.
- The webhook's transaction keeps `tx` for every helper (`route.ts:218-232`); the new check runs before it and opens no transaction.
- Zod at the boundary: the tags are parsed by the event schema; no `as` cast on `data.tags`.
- No feature flag, no env knob: the environment is the existing variable, not a new one.
- One Sentry report per run; an ignored event reports nothing.
- Comments state the current rule in one or two lines, no ticket numbers.

## Tests to write first (each shown failing on `origin/dev` with W1-5b, then passing)

Unit:
1. **A staged row stores `tags = [{name: "env", value: "production"}]`** when `NEXT_PUBLIC_SENTRY_ENVIRONMENT=production`, and `attempt()` sends the same tags. Fails today (no tag).
2. **The relay sends the stored tag even when the sending process's environment differs** (row tagged `production`, process `preview`). Fails today because nothing is stored. Add this case to W1-5b's inline-equals-relay table rather than a new harness.
3. **A row with null tags is sent untagged** (staged before this deploy). Passes today; pins the rule.
4. **Sanitising:** an environment value `deploy preview/3640` becomes `deploy_preview_3640`.
5. **Webhook** (extend `__tests__/email/resend-webhook.test.ts`, reusing its mocks): (a) `email.bounced` with `tags.env = "preview"` received by `production` → 200 `ignored: "environment"`, and `prisma.$transaction` is never called; (b) the same event tagged `production` → processed, suppression written; (c) untagged → processed; (d) `tags: "oops"` → processed as untagged, not 400; (e) `domain.updated` → processed. (a) fails today (the bounce is stored and suppressed).

Database tier (`__tests__/db/webhook-store-first.db.test.ts` or a new case beside it):
6. An ignored `email.complained` leaves `EmailEvent`, `EmailSuppression` and `NewsletterMailingListMember` unchanged, against a real database. Fails today.
7. **Organisation case:** a complaint tagged `production` on an organisation owner's address still suppresses it and withdraws newsletter consent. **Collaborator case:** a `collaborator_accepted` row staged in a co-presenter fan-out carries the tag in its stored request. Both pin that the filter drops only other environments.

## Collaborator and organisation scope (required section in the PR body, answered from code)

No access changes and no recipient changes. The webhook has no user; it is authenticated by Svix. For host expert, accepted co-presenter, removed collaborator, organisation owner or maintainer, organisation member, organisation-funded buyer, individual buyer: "their mail now carries `env=production`; a bounce or complaint on production mail is recorded exactly as before; a bounce or complaint caused by preview or local mail no longer suppresses their address in the production database". Platform admin: sees fewer `EmailEvent` rows and suppressions that production never caused; nothing new to see.

## Docs and skills to update in the same PR

- `docs/email/README.md` section 4 (webhook): the environment check and its order (after verification, before the transaction), the fail-open rule for untagged events, the account-level suppression limit; section 3: the tag in the stored request; a line under "Deprecated & Superseded Approaches": every environment's events were stored by production.
- `docs/deployment/vendor-environment-separation.md`: the Resend row (`:50`) gains "events are separated by the `env` tag until, and after, the production key".
- `.claude/skills/billing-guardrails/references/resend.md`: one line that the tag costs nothing and is not a quota separation (one account, one quota).
- `.claude/skills/notifications/SKILL.md`: "never add a tag at send time outside the normaliser".
- Report every doc, skill and agent file touched or checked.

## Out of scope

- A production-only Resend key or team, and a second webhook: owner actions in the Resend dashboard.
- Removing addresses from Resend's own suppression list, and reading that list in bounce and erasure handling (owner's 18 December list: after the relay fidelity PRs).
- An `email_type` tag (open question 2).
- Legacy `EmailBatchOutbox` batches: they have no new producer and stay untagged.
- Inbound email (`email.received`), which the app does not handle.

## Merge order and conflicts

- Workstream order: **#3613 → W1-5b → this PR → W1-5d** (W1-5d may go earlier; it does not touch the webhook or the wire normaliser).
- With W1-5b: built on top of it; no conflict once it is merged. Do not start before it is in `dev`.
- With W1-5d: only `docs/email/README.md` (different sections).
- Other people's open PRs (read-only check on 18 December): none touches `app/api/webhooks/resend/route.ts`, `schemas/webhooks/resend.ts`, `lib/email/deliver.ts` or `lib/cron/run-outcome.ts`. Dependabot #2678 bumps `resend` to 6.43.2; the webhook schema is our own Zod, so the bump does not change this PR, but re-read the SDK's `Tag` type on `dev`.

## Open questions for the owner

1. **Which value names the environment (P2, XS).** Options: (a) `NEXT_PUBLIC_SENTRY_ENVIRONMENT` through `jobEnvironment()` (`production`, `preview`, `development`); (b) Netlify's `CONTEXT` (`production`, `branch-deploy`, `deploy-preview`). Recommended: (a). Reason: it is already the one switch that keeps previews off production Novu (`lib/novu/secret-key.ts:11-14`) and off jobs, it exists on Vercel and containers too, and Netlify sets `CONTEXT` on the build machine only (root `AGENTS.md` §2.5 says the same of `NETLIFY`). Practice: Postmark returns a message's metadata in its webhooks precisely so a receiver can match an event to its own identifiers ([Postmark, custom metadata](https://postmarkapp.com/support/article/1125-custom-metadata-faq)); none of the providers I read documents a built-in per-environment webhook filter, so a sender-side key checked by the receiver is the common pattern (not verified against a vendor page that says so).
2. **Also tag `email_type` (P3, XS).** Options: add a second tag with the row's `emailType`, or not now. Recommended: not now. Reason: nothing reads it today; Resend's dashboard can filter by tag, which may help support later, and the stored request makes adding it later safe for new rows. Root `AGENTS.md` §1.2 asks for no speculative fields.
3. **An event with no `env` tag (P3, none).** Options: process it (fail open) or drop it. Recommended: process it. Reason: every message staged before this deploy, Resend dashboard test sends and any message a vendor emits without our tags would otherwise be lost, and a lost real bounce is worse than a stray preview one. Practice: Twilio SendGrid documents that its custom arguments are not attached to some bounce events ([SendGrid, unique arguments](https://www.twilio.com/docs/sendgrid/for-developers/sending-email/unique-arguments)); whether Resend ever omits tags on a bounce is **not verified** (its bounce example includes them), which is another reason not to drop untagged events.
4. **Count ignored events anywhere (P3, XS).** Options: a log line only, or a counter or `SystemEvent`. Recommended: a log line only. Reason: ignored events are normal for every preview send; a counter adds a write per event on the production function for no decision anyone makes.

## Size

About 8 to 11 files: `lib/email/deliver.ts` (normaliser), `lib/cron/run-outcome.ts` (only if `jobEnvironment` moves) and its importers, `schemas/webhooks/resend.ts`, `app/api/webhooks/resend/route.ts`, three test files, `docs/email/README.md`, `docs/deployment/vendor-environment-separation.md`, two skill files. Size S. No migration, so the deploy preview works and can be used to send one test email to an allowlisted QA address and read its stored row; the webhook part cannot be seen on a preview (no webhook secret there), only on production after the merge.

## Risk

- Low. The worst failure is fail-open (an event processed as today).
- A production deploy whose `NEXT_PUBLIC_SENTRY_ENVIRONMENT` is wrong would stamp and filter with the wrong name; it would still be consistent with itself, so its own events would be processed. Add a unit test that the function reads the variable and does not hard-code `production`.
- The shape of `data.tags` in live events is documented and typed as an object map; a different live shape would be parsed as absent and processed as today. Verify once after the merge with a read-only query of one stored `EmailEvent.payload` on production (by the coordinator or the owner, not the builder).

Sources used: [Resend, tags](https://resend.com/docs/dashboard/emails/tags); [Resend, send email](https://resend.com/docs/api-reference/emails/send-email); [Resend webhook payloads: delivered](https://resend.com/docs/webhooks/emails/delivered), [bounced](https://resend.com/docs/webhooks/emails/bounced), [suppressed](https://resend.com/docs/webhooks/emails/suppressed); [Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys); [Postmark, custom metadata FAQ](https://postmarkapp.com/support/article/1125-custom-metadata-faq); [Twilio SendGrid, unique arguments](https://www.twilio.com/docs/sendgrid/for-developers/sending-email/unique-arguments).
