---
title: Novu templates as code, grouped into workflow families
band: 70-design-decisions
audience: sde3
status: live
last-reviewed: 2026-11-06
---

# ADR 30 — Novu templates as code, grouped into workflow families

## Context

On 2026-09-12 the staff inbox showed `Your ticket "FAM-2026-000007 — Support for Basic Consultation" has been updated to:` with nothing after the colon, and `New support ticket: "…" (bf2a5137-…) - Status:` with a UUID and, again, nothing. Three facts explained it, and none was a copy mistake.

First, the nineteen workflows in the Novu environment were built by hand in Novu's legacy editor on 2026-01-30 (`origin: novu-cloud-v1`). Their bodies referenced payload fields at the root, Handlebars-style (`{{status}}`), while `docs/notifications/03-novu-template-specs.md` had been written for the v2 dashboard's Liquid (`{{payload.status}}`); the two drifted the week they were written and nothing compared them. Novu's migration guide states that legacy workflows "will appear in the new UI however, will not be editable from there" and that there is "no automated way to migrate" them, which is the real meaning of the note in `humanize.ts` that the templates "cannot be edited on the current plan".

Second, the application triggers 66 workflow ids and only 19 existed. Every ban, suspension, payout, dispute, recording, document, collaborator, maintenance and organisation event had been failing with `workflow_not_found` since each was written (#1604 and #1511 had found four of them). The staff-facing "customer replied" notice reused the owner-facing `support-ticket-update` workflow with no status, which is where the blank sentence came from.

Third, and the constraint that shaped the answer: the Novu plan in use caps an environment at **20 workflows**. Pro ($30/month) keeps the same cap; Team ($250/month) raises it to 100. The 48 missing workflows could never have been created by hand on this plan, and both local development and production point at the same Development environment, so any workflow write is a production operation.

## Decision

1. **The repository owns the templates.** `lib/novu/templates/` holds one entry per event — name, audience, opt-out category, in-app subject, Liquid body and redirect — and `scripts/novu/sync-workflows.ts` writes them to the environment through the `@novu/api` v2 workflows endpoints (`get` → `update` or `create`). `npm run novu:sync -- --dry-run` prints the plan, `npm run novu:check` fails on drift, and the apply is run by hand after a merge, like `db:sidecars`. The docs spec becomes a description of the manifest, not a second copy of it.

2. **One Novu workflow per family, the event in the payload.** Sixteen families (`appointment`, `session-media`, `payment`, `refund`, `payout`, `referral`, `mentorship`, `trial`, `support-ticket`, `feedback`, `account`, `collaborator`, `platform`, `org-billing`, `org-membership`, `org-program`) map the events (69 when this was written, 94 now), cut by audience and opt-out switch rather than by subsystem, because a Novu workflow is one preference toggle and one digest unit. The trigger layer (`toWire` in `lib/novu/templates/families.ts`) maps an event id to its family and adds `payload.event`; no call site changed. Each family's body is one Liquid `case` over `payload.event`, composed from the per-event manifest at sync time. The redirect cannot branch — Novu's `IN_APP_REDIRECT_URL_REGEX` admits a url that starts with `{{…}}`, `http(s)://` or `/` and nothing else — so the manifest names the payload field that holds an event's destination, `toWire` copies it into `payload.href`, and every family redirects to `{{payload.href}}`; an event with no destination gets `FALLBACK_HREF` (`/dashboard/go/auto`, the viewer's dashboard home), because Novu fails the in-app step for every recipient when the redirect url renders empty, while the trigger still reports the event as processed. This is the discriminator idiom ADR-adjacent work already used for `outcome` (#1085), `reminderStage` and `kind`, applied one level up. Four slots stay free; a family can be split back out with a map change and a sync.

3. **Bodies reference fields only through `payload.` and `subscriber.`,** and a unit test refuses a bare variable. One payload often reaches both parties, so a body names the plan and the time and names a person only where every reader is the other party.

4. **Families carry no step conditions and no subscriber-editable preferences.** Postgres is the only owner of notification preferences: bell policy (`lib/novu/policy.ts`) filters recipients when a bell is staged and at its first attempt, so Novu receives only allowed recipients. The manifest therefore writes every in-app step with no `skip` rule and every family's preferences as always-on and read-only (`FAMILY_PREFERENCES`); `npm run novu:check` reports a leftover condition or editable preference as drift. See `docs/enterprise/50-operations/10-novu-console-conditions.md`.

5. **Staff activity is its own event** (`support-ticket-activity`, in the `support-ticket` family) with the customer's name and a verb (`replied`, `reopened`), so ops can later digest or throttle it without touching the owner's bell. Ticket events carry `reference` (`FAM-2026-000007`) as a field of its own and `status` as a sentence fragment (`in progress`), with `statusCode` keeping the enum.

## Consequences

The 48 events that never reached an inbox do so once the sync runs. The sync retires the nineteen legacy workflows first, because the cap counts live workflows and a create on a full environment fails; the onboarding demo Novu created is reported and left alone. The first apply is a production operation and is run by a person after review, never by CI; `novu:check` is the CI-side guard once the environment is in step.

Per-event analytics in the Novu activity feed now filter on `payload.event` rather than on the workflow id. The Inbox tabs are unaffected: they filter on `data.scope` and `data.organizationId`, not on workflow ids.

The `amount`/`amountFormatted` split on the four payment payloads (#536) exists only because the legacy templates printed `{{currency}} {{amount}}`; the manifest prints `amountFormatted`, and the bare `amount` can be retired when those payloads are next touched.

## What was asked and declined

The owner asked whether notifications should be decoupled behind a broker. They are already decoupled from the response, and since #1664 they are also durable: every `notify*` call is awaited and first staged as a `NotificationOutbox` row (four money sites stage inside their own transaction), the inline attempt runs under the five-second SDK cap from #1446, and the drain finishes whatever that attempt left pending; since #1669 the `ORG_*` family rides the same cores, with the two org-payout bells staged inside the claim transaction. The failure that remains is a Netlify instance freezing after the response is sent, which loses an in-flight trigger — and a broker does not fix that, because the produce call is lost the same way. What fixes it is the transactional outbox this repository already uses for `WebhookOutbox` and `EmailOutbox`: a row in the same transaction as the business change, drained by the five-minute ticker of ADR 27, idempotent on the transaction id. If that is wanted, its table must land before the schema freeze; the drain can follow. Kafka's floor cost (about $385/month on Confluent's production tier) plus a consumer Netlify cannot host, for fewer than a thousand notifications a day, buys ordering and fan-out that nothing here requires — and Novu is already the asynchronous delivery queue behind the trigger.

## Amendments

On 2026-11-06 the maintenance events (`maintenance-scheduled`, `maintenance-started`, `maintenance-ended`) were deleted, so the `platform` family carries only `general-announcement` and `compliance-deadline-alert`, and the event count is 94 (`EVENT_FAMILY` in `lib/novu/templates/families.ts`). Decision 4 above is unchanged: families are always on, read-only and condition-free; the one-time reset of stray native mutes ran before the first read-only sync (Production on 2026-11-08, with 0 mutes found) and its script is deleted. See [the decision record](../../decisions/2026-11-06-notification-single-preference-owner.md).

A family is the unit of opt-out, not of delivery: several families may share one Novu workflow (`WIRE_WORKFLOWS`), and `appointment` and `mentorship` are delivered by the workflow `subscription`, tagged with both categories, because Novu's Free plan refuses a new workflow but still updates a live one. The sync deletes only the workflows a run names. The plan's limits are in the [Novu billing reference](../../../.claude/skills/billing-guardrails/references/novu.md), and the procedure in [How the Novu templates reach Novu](../../notifications/07-template-sync.md).

## Relations

Supersedes the hand-maintained sections of `docs/notifications/03-novu-template-specs.md` and the manual steps of `docs/enterprise/50-operations/10-novu-console-conditions.md`. Closes the console halves of #1604, #1511, #1085 and #1055. Builds on ADR 23 (notification scope) and ADR 27 (state-as-outbox).
