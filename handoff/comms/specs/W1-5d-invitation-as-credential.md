# W1-5d — An organisation invitation is credential mail: stored without its link, never relayed or replayed, and sent again by the organisation's owner or maintainer

Worktree: `/home/user/worktrees/comms-relay-invite` · Branch: `claude/comms-relay-invite` (from `origin/dev` once #3613 is merged into it; it does not need W1-5b or W1-5c) · Deliver: one DRAFT PR into `dev`, under 150 changed files (expect 18 to 24). PR 4 of 4 in workstream W1-5 "Relay fidelity".

Read first, and treat as binding: `/tmp/claude-0/s/560398072242/scratchpad/specs/_common-rules.md`, root `AGENTS.md`, `docs/AGENTS.md`, `docs/email/README.md` (section 2, "Single-Use Credentials Are Never Stored or Replayed", and section 3 item 5), `.claude/skills/notifications/SKILL.md`, `.claude/skills/enterprise/SKILL.md`, `.claude/skills/billing-guardrails/references/resend.md`, `docs/deployment/netlify.md` (§14, the edge timeout), and the design `/tmp/claude-0/s/560398072242/scratchpad/designs/W1-5-relay-fidelity.md` (rules I1 to I6, §5, §6, and its question 1).

All line numbers were read on `origin/claude/comms-relay-quota` at `6677be7e6` (the head of #3613). Re-read each on your base.

## Check against the decision: one part is unsafe as worded; the nearest safe design

The owner decided: an invitation is credential mail; a bulk import stops sending at 40 seconds and returns, offering "Send all unsent" and a per-row "Send again"; "Send again" keeps the same link with a new expiry; the bell keeps its link. Everything except the "40 seconds and returns" part is safe as worded and small. That part is unsafe if read as "send inside the request until 40 s, then answer", for two reasons found in the code and the repo's own platform record:

1. **A Route Handler that answers only at the end is cut off at about 26 to 34 seconds.** Netlify's CDN edge abandons a non-streaming response with no first byte in that time, and the repo's rule is to keep such handlers under 20 to 25 s (`docs/deployment/netlify.md:85`, `:963`). The function itself may run 60 s ([Netlify, functions configuration: "Synchronous execution limit 60 seconds"](https://docs.netlify.com/build/functions/configuration/)). Sending until 40 s before answering would show the manager a 504 while the work continues.
2. **Issuing the invitations alone already takes longer than that.** Bulk import accepts 200 entries (`app/api/organizations/[orgId]/members/bulk-import/route.ts:52-54`) and issues each in its own Serializable transaction before answering (`:129-134`, `:157-167`). `issueInvitation` (`lib/enterprise/invitations.ts:78-191`) makes about 10 to 14 statements per entry (member read, pending read, domain read, two counts on an unverified organisation, create or update, audit, the bell's outbox insert, the suppression read and the email insert, plus the transaction's own statements), at about 63 ms each from Singapore to Mumbai (root `AGENTS.md` §2.6): roughly 0.7 to 0.9 s per entry, so 200 entries need 140 to 180 s. Today an import of more than about 30 entries is already cut off at the edge; the invitations issued so far commit, the `scheduleAfter` (`:139-142`) never runs because the handler never returns, and the relay sends the staged emails later. **Once invitations are credentials the relay dead-letters those rows unsent** (`jobs/email/retry-failed-emails.ts:527-537`), so leaving this as is turns today's slow import into lost invitations.

**Nearest safe design (built here):** the import request issues entries until 20 s have passed since it began and then answers, listing the entries it did not reach; the dialog re-posts those entries for the manager. The emails of the issued invitations are sent after the response, in the same `scheduleAfter` task as today, which starts no send once 40 s have passed since the request began and stops at a quota refusal. Anything not sent shows "Not sent" in the Invitations panel, where "Send all unsent" and "Send again" are. This keeps the owner's 40-second sending limit, the two actions and the same link. "Continue with the remaining N" in the dialog is new and is open question 1.

## What "credential" means for an invitation (from the code)

Adding `ORG_INVITATION` to `CREDENTIAL_EMAIL_TYPES` (`lib/email/classify.ts:138-142`) changes exactly these, and nothing else:
- **Storage:** the row's `htmlBody` is `REDACTED_CREDENTIAL_BODY` and `textBody` null (`storedBodies`, `lib/email/deliver.ts:146-154`). The link lives only on `Invitation.token` (`prisma/schema.prisma:1318`), where managers can already copy it (`app/api/organizations/[orgId]/invitations/route.ts:64`; `MemberInvitationsPanel.tsx:104-107`).
- **Inline send:** one in-process retry after a rate-limit 429 (waiting `retry-after`, capped at 3 s), a 5xx, a connection error or a timeout (`deliver.ts:493-504`, `:564-600`); no retry after a quota refusal or any other 4xx. An ambiguous final outcome (timeout, or 409 still processing) dead-letters the row `review:delivery_unconfirmed` (`:603-614`, `:651-654`).
- **Relay:** never sends it; a row left `PENDING` is dead-lettered `not replayed: ORG_INVITATION carried a single-use credential` (`retry-failed-emails.ts:527-537`). So an invitation revoked while queued can no longer be mailed later.
- **Admin replay:** refused as `credential`, whose explanation already names invitations (`lib/email/replay-policy.ts:23`, `:59`).
- **Quota:** an invitation is **not held** like ordinary mail. #3613's hold excludes credential rows from the deferral (`lib/email/quota-hold.ts:48`). An invitation refused for quota is left `PENDING` with a `quota:` `lastError` (`deliver.ts:668-674`) and is dead-lettered unsent by the next relay run (at most 15 minutes later). Until then `mailHeldForQuota` (`quota-hold.ts:70-76`) also sees it, which only delays a newsletter campaign by that run. The manager sends it again after the reset (00:00 UTC, 05:30 IST); the panel says "Not sent".
- **Unchanged:** the link itself (an invitation token still needs the invitee's own verified, matching email to accept: `app/api/organizations/invitations/accept/route.ts:87-95`), the bell (in-app only, keeps `inviteUrl`, `lib/novu/templates/org.ts:166-176`, until the Postgres inbox in #3547), and collaborator invitations (`collaborator_invited`, `lib/email/senders/collaborators.ts:57`), which link only to the dashboard and stay ordinary, relayed mail.

## Goal

An organisation invitation email never leaves its live link in the outbox and is never resent by the relay or an operator; the organisation's owner or maintainer sees whether each invitation's email went out and can send it again, one at a time or all unsent at once, with the same link and a fresh expiry. A bulk import answers within the edge timeout and its emails are sent within the function's limit, so no invitation is left silently unsent.

## Current flow (file:line)

1. **Single invite.** `POST /api/organizations/[orgId]/invitations` (`invitations/route.ts:78-245`): `invitations.manage` (`:91-95`; OWNER and MAINTAINER, `lib/auth/org-permissions.ts:148`, `:172`), suspended refused (`:99-108`), `orgInviteLimiter` 20 per hour per organisation (`:113`; `lib/rate-limit.ts:188`), `issueInvitation` in a Serializable transaction with retry (`:174-199`), then bell and email attempted after the response (`:239-242`) through `attemptStagedEmail` with the 8 s auth budget.
2. **`issueInvitation`** (`lib/enterprise/invitations.ts:78-191`): refuses a governance role unless the caller is OWNER (`:87-90`, `:117-119`), refuses an erased or active member (`:98-111`), refreshes an existing PENDING invitation for the same email (role, persona, expiry) **without rotating its token** (`:139-143`), audits `INVITE_SENT` or `INVITE_RESENT` (`:156-167`), stages the bell and the email with `entityRef orgInvite:<id>` (`:172-183`). The email is rendered inside the transaction (`stageOrgInvitationEmail` → `stageSend` → `renderEnvelope`, `lib/email/index.ts:97-107`, `:419-453`).
3. **Bulk import** (`members/bulk-import/route.ts:66-155`): `invitations.manage`, no rate limiter, up to 200 entries, each issued in its own transaction (`:129-134`), then one `scheduleAfter` attempts every bell and then every email (`:139-142`, `attemptStagedEmails` → `attemptEach`, which stops at a quota refusal and reports once, `lib/email/send-to-recipients.ts:301-321`). Invitations expire in 14 days (`:57`). The dialog reads the response with an unchecked cast (`BulkImportDialog.tsx:71`, `body as ImportResult`).
4. **The panel** (`MemberInvitationsPanel.tsx`) lists invitations with status and expiry, "Copy invite link" and "Revoke" (`:143-164`). There is no delivery state and no "Send again".
5. **Today an invitation email is ordinary mail:** its link is stored in `htmlBody` (kept 7 days after `SENT`, 90 days if dead), the relay retries it for up to 23 hours, and an admin can replay it.

## Target flow

- **I1.** `CREDENTIAL_EMAIL_TYPES` includes `ORG_INVITATION`. Consequences as listed above; no other code reads the set (`carriesCredential` users: `deliver.ts`, `replay-policy.ts`, `quota-hold.ts`, `retry-failed-emails.ts`).
- **I2. Delivery state for managers.** `GET /api/organizations/[orgId]/invitations` adds `emailDelivery: "sent" | "sending" | "not_sent"` per invitation, from the newest `EmailOutbox` row with `entityRef = orgInvite:<id>` (one extra read, `select: { entityRef, status, lastError }`, ordered by `createdAt` then `id`, descending; `entityRef` is indexed, `schema.prisma:8426`):
  - `SENT` → `sent`;
  - `PENDING` or `RETRY` with `lastError` null → `sending`;
  - `DEAD_LETTER`, an unsettled row with a `lastError`, or no row at all → `not_sent`.
  It never returns `lastError`, the suppression reason, the body or the row id. `InvitationRowSchema` (`schemas/organizations.ts:318-330`) gains the field.
- **I3. Send again.** `POST /api/organizations/[orgId]/invitations/[invitationId]/resend`: `requireOrgAccess(orgId, { permission: "invitations.manage", expectUser: true })`, suspended answers 409 (same text as the POST), `orgInviteLimiter` on the organisation (shared with "Add people"), the invitation looked up by id **and** `organizationId` (404 otherwise), only `status = PENDING` (409 otherwise; an expired date with status still `PENDING` is allowed, that is what "a new expiry" is for). It re-runs `issueInvitation` with the stored `email`, `role` and `persona`, `expiresAt = now + 14 days`, the caller as inviter, in a Serializable transaction with retry. Result: the same token, a new expiry, an `INVITE_RESENT` audit row, a new bell, a new outbox row. The email is attempted inline with the auth budget before answering (worst case 8 + 3 + 8 = 19 s, inside the edge limit), and the response returns the invitation with its new `emailDelivery`.
- **I4. Send all unsent.** `POST /api/organizations/[orgId]/invitations/send-unsent`: same access, suspension and organisation checks. It reads the organisation's `PENDING` invitations whose `emailDelivery` is `not_sent` (oldest first), and for each, while less than 20 s have passed since the request began, re-issues it as in I3. A MAINTAINER's request skips OWNER, MAINTAINER and BILLING_ADMIN invitations (`issueInvitation` would refuse them, `invitations.ts:117-119`) and counts them as `ownerOnly`. Emails are attempted after the response exactly as I5's send phase. It answers `{ reissued, ownerOnly, remaining }`; `remaining` > 0 means "press again". No per-row rate-limiter token: it can only re-send invitations that already exist and are unsent.
- **I5. Bulk import within the limits.** The request issues entries until 20 s have passed since it began (`ISSUE_DEADLINE_MS`, a code constant), then answers `{ invited, failed, results, notReached: string[] }` (the emails of entries it did not start). The after-response task attempts the bells, then the staged emails with `EMAIL_BUDGET_MS.REQUEST` (5 s), starting no email once 40 s have passed since the request began (`SEND_DEADLINE_MS`), and stopping at a quota refusal (existing `attemptEach` rule). Worst case: 40 s + one credential send at 5 + 3 + 5 s = 53 s, inside the 60 s function limit. Unsent rows stay `PENDING`; the relay dead-letters them as credentials; the panel shows `not_sent`. Pass the deadline into `attemptEach` (a `deadline` parameter, counted as `notAttempted` in its one report) rather than writing a second loop. The dialog parses the response with a Zod schema (replacing the cast at `BulkImportDialog.tsx:71`), shows "40 invited, 160 not reached yet", and offers "Continue with the remaining 160", which posts exactly `notReached` (open question 1: automatic or by click).
- **I6. The panel.** `MemberInvitationsPanel.tsx` shows the delivery state as a second badge on `PENDING` rows ("Email sent", "Sending", "Not sent"), a "Send again" row action for `PENDING` rows, and a "Send all unsent (N)" header action when N > 0. Copy link and Revoke are unchanged. The panel is shown only to `invitations.manage` already (`:72-74`).

## Schema change

None. Rows of `ORG_INVITATION` staged before the deploy keep their stored link and stay ordinary until they settle: the relay reads `carriesCredential` at send time, so after the deploy it dead-letters such a row without sending it, and the panel shows `not_sent` for it, from which "Send all unsent" recovers. Bound it: unsettled `ORG_INVITATION` rows at the deploy (a read-only count by the coordinator or the owner, never the builder). Their stored bodies are scrubbed by the existing 7-day and 90-day prune; no backfill.

## Idempotency and replay argument

- A credential row is attempted only inline, under its row key `ORG_INVITATION/failed-email/<rowId>` (`lib/email/idempotency.ts:8-14`), with at most one retry under the same key. Resend answers a repeat of the same key and payload with the original response and does not send again, for 24 hours ([Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)), so the retry cannot be a second email.
- "Send again" and "Send all unsent" each create a **new** row, so a new key: the person may get a second email with the same link. That is intended (the manager asked), harmless (the same link, only the invitee's verified email can accept), and bounded by the rate limiter (I3) or by `not_sent` (I4: a `sent` invitation is not re-sent by "Send all unsent").
- A `review:delivery_unconfirmed` row counts as `not_sent`, so "Send all unsent" may re-send an email Resend actually delivered. Open question 4.
- Re-posting `notReached` entries is idempotent at the invitation level: an entry already issued is found as `PENDING` and refreshed (`INVITE_RESENT`), not duplicated; the partial unique index on `(organizationId, lower(email)) WHERE status = 'PENDING'` is the backstop (`invitations.ts:23-27`).
- Every status write on the row keeps #3613's compare-and-set; this PR adds none.

## Worked example

Acme Learning (sponsor organisation, domain verified) on the Free Resend plan, 30 emails already sent today. On 21 December at 14:00 IST (08:30 UTC) its owner Priya imports 120 learners.
1. Request 1 issues 24 invitations in 20 s and answers "24 invited, 96 not reached yet". After the response the task attempts 24 bells, then 24 emails; all 24 go out by about 14:00:28. The panel shows 24 "Email sent".
2. Priya presses "Continue with the remaining 96" (or the dialog does it, question 1). Request 2 issues and sends 24 more (78 sent today). Request 3 issues 24; its task sends 22 (100 sent today), the 23rd is refused `daily_quota_exceeded`, and the task stops, so the 24th is not attempted. Both rows show "Not sent": the refused one is `PENDING` with `quota:`, the other `PENDING` untouched; the next relay run dead-letters both as credentials without a send. Any booking mail due today is now held until 05:30 IST by #3613's hold.
3. Requests 4 and 5 issue the last 48; each task's first send is refused for quota and it stops. Now 70 invitations show "Email sent" and 50 "Not sent".
4. On 22 December at 09:00 IST Priya presses "Send all unsent (50)": the request re-issues 24 in 20 s (same links, expiry now 5 January), their emails go out after the response, and the panel shows "Send all unsent (26)"; one more press finishes it.
5. Her maintainer Arjun presses "Send again" on a pending OWNER invitation: 403 `ROLE_REQUIRES_OWNER`. On a learner invitation: one new email, same link, expiry reset, `INVITE_RESENT` in the audit log. A manager of another organisation calling the same URL with Acme's `orgId` gets 403 from `requireOrgAccess`; with their own `orgId` and Acme's invitation id, 404.

(This example shows the Free plan's 100-a-day cap being spent by one organisation's import: see open question 2.)

## Repository rules that bind this PR

- Every send through `stage`/`attempt`/`deliver`; the new routes reuse `issueInvitation` and `attemptStagedEmail(s)`, never a direct Resend call.
- Inside `prisma.$transaction(async (tx) => …)` every helper receives `tx` (`issueInvitation(tx, …)` does). The delivery-state read in GET runs outside any transaction.
- Status transitions on `Invitation` stay conditional where they exist (revoke, `invitations/[invitationId]/route.ts:101-108`); "Send again" changes no status.
- One Sentry report per call: `attemptEach` already reports once; the bulk import and send-all routes add none per row.
- No feature flag, no env knob: `ISSUE_DEADLINE_MS` and `SEND_DEADLINE_MS` are code constants with a one-line reason.
- Zod at every boundary: the new routes' params and the dialog's response; `z.enum` for `emailDelivery`.
- Row ids by `newId()` where any are minted (the outbox and invitation rows use their schema defaults).
- Comments state the current rule only; the existing archaeology in `bulk-import/route.ts:1-21` is not copied into new code (trim it if you rewrite that block).
- New routes go into `__tests__/enterprise/org-route-matrix-pin.test.ts` and `__tests__/enterprise/org-cross-tenant-child-ids.test.ts`.

## Tests to write first (each shown failing on `origin/dev` with #3613, then passing)

Unit:
1. `carriesCredential("ORG_INVITATION")` is true; an invitation staged through `issueInvitation` has `htmlBody = REDACTED_CREDENTIAL_BODY` and `textBody` null. Fails today.
2. The relay dead-letters an `ORG_INVITATION` row with no `emails.send` call; `emailReplayRefusal` answers `credential`; `deferDueMail` does not move it. Fails today (relayed, replayable, deferred).
3. An invitation's inline 503 is retried once under the same key; a quota refusal is not retried and leaves `quota:`; a timeout twice ends `review:delivery_unconfirmed`. Fails today (no retry; timeout leaves `PENDING`).
4. GET maps each outbox state to `emailDelivery` and its JSON has no `lastError`, `resendId` or body (snapshot of keys). Fails today (no field).
5. Send again: same token, `expiresAt` moved to now + 14 days, `INVITE_RESENT` audit, one new outbox row; MEMBER, SUPPORT, BILLING_ADMIN, MANAGER get 403; a MAINTAINER on an OWNER invitation gets 403 `ROLE_REQUIRES_OWNER`; another organisation's invitation id gives 404; an `ACCEPTED` or `CANCELED` invitation gives 409; a suspended organisation gives 409. Fails today (no route).
6. Send all unsent: only `not_sent` PENDING invitations, oldest first, stops at the 20 s deadline (fake clock) with `remaining`, a MAINTAINER's run counts governance invitations as `ownerOnly`. Fails today.
7. Bulk import with a fake clock: 200 entries, the request stops issuing at 20 s and returns `notReached` for the rest; no invitation is issued after the deadline; the send task starts no email after 40 s and none after a quota refusal; one Sentry report for the call with `notAttempted`. Fails today (all 200 issued, no deadline).
8. **Collaborator case:** a `collaborator_invited` row is still relayed and replayable (stays ordinary). Passes today; pins it.

Database tier (`__tests__/db/enterprise/` or beside `org-audit-draft-scope.db.test.ts`):
9. Send again against a real database: token unchanged, one PENDING invitation (the partial unique index holds), two outbox rows for `orgInvite:<id>`, the newest redacted. Fails today (no route).
10. **Organisation case:** a MAINTAINER's send-all on an organisation with one OWNER invitation and three learner invitations re-issues three and leaves the OWNER one untouched, in its own Serializable transactions. Fails today.
11. Re-posting `notReached` entries that were in fact issued refreshes them (`INVITE_RESENT`), never a second PENDING row. Passes today at the invitation level; pins it.

## Collaborator and organisation scope (required section in the PR body, answered from code)

| Who | Sees invitation delivery state | Send again | Send all unsent | Sees the email body or error |
|---|---|---|---|---|
| Organisation OWNER (`invitations.manage`) | Own organisation's invitations: sent, sending, not sent | Any PENDING invitation of own organisation | Yes, all unsent | No |
| Organisation MAINTAINER (`invitations.manage`) | Same | PENDING invitations except OWNER, MAINTAINER, BILLING_ADMIN (403) | Yes; governance invitations skipped and counted | No |
| Other organisation roles (MEMBER, MANAGER, SUPPORT, BILLING_ADMIN) | No (403) | No (403) | No (403) | No |
| Owner or maintainer of another organisation | No (403 on the other `orgId`; 404 for a foreign invitation id under their own) | No | No | No |
| Organisation-funded buyer, individual buyer | Not on this path (as an invitee: one email, one inline retry, a bell if they have an account) | No | No | No |
| Host expert, accepted co-presenter, removed collaborator | Not on this path; collaborator invitations stay ordinary relayed mail | No | No | No |
| Platform staff and admin (back office) | Only through System health's email backlog (`compliance.manage`, ADMIN_ONLY, `app/api/admin/failed-emails/route.ts`): the row, recipient, subject and `lastError`, body redacted; replay refused as `credential` | No back-office re-issue (it would act as the organisation) | No | Redacted body only |

Nobody gains access to a body or a link they could not already see: managers could already copy the link; the new field is a three-value status.

## Docs and skills to update in the same PR

- `docs/email/README.md`: the credential section (`:167-188`: the type list, a paragraph on invitations: no hold, "Send again", "Send all unsent"), section 3 item 5's "Credential rows stay due" sentence, the bulk-import mention in "A fan-out stops at quota", and a line under "Deprecated & Superseded Approaches": invitations stored with their link and relayed.
- The organisation docs that describe invitations (grep `docs/` for `bulk-import` and `Invitation`), and `.claude/skills/enterprise/SKILL.md` if it lists invitation actions.
- `.claude/skills/notifications/SKILL.md`: the credential list.
- `.claude/skills/billing-guardrails/references/resend.md`: an import spends the shared daily quota (question 2).
- `docs/api/wire-change-ledger.md` only if a JSON key is renamed (none is planned; new keys only).
- Report every doc, skill and agent file touched or checked.

## Out of scope

- The bell's link (stays, owner's answer; the id-based inbox is #3547).
- Rotating the token on "Send again" (owner's answer: same link).
- Rendering the invitation email outside the Serializable transaction (it renders inside today, `index.ts:97-107`); keep it, as a retry of the transaction re-renders it harmlessly.
- Collaborator invitations, `NEWSLETTER_CONFIRM`, `PAYMENT_LINK` and other link-bearing mail (design §5: they stay ordinary).
- Showing managers why an email was not sent (bounce, complaint, quota): question 5.
- A quota budget per organisation: question 2.

## Merge order and conflicts

- Workstream order: **#3613 → W1-5b → W1-5c → this PR**, but this PR depends only on #3613 and may be built in parallel and merged earlier if it is ready first. With W1-5b it shares `lib/email/classify.ts` (W1-5b edits `terminalReason`, this PR the credential list, different lines) and `docs/email/README.md`; with W1-5c only the README.
- Other people's open PRs (read-only check on 18 December, file lists): none touches `lib/enterprise/invitations.ts`, the invitation or bulk-import routes, `MemberInvitationsPanel.tsx` or `BulkImportDialog.tsx`. #3609 edits `schemas/organizations.ts` (`MemberRowSchema`, about line 158); this PR edits `InvitationRowSchema` (about line 318) and adds the import response schema: different hunks, merge `dev` before pushing. #3604 (210 files) edits `app/api/organizations/[orgId]/members/[memberId]/route.ts`, not the import. #3600 edits the notifications skill. Never push to, rebase or comment on another person's PR.

## Open questions for the owner

1. **Entries a bulk import did not reach in 20 s (P1, S).** Options: (a) the dialog continues automatically with `notReached` while it is open, showing progress, and stops at an error or when the panel reports a quota stop; (b) the dialog shows "Continue with the remaining N" and the manager clicks; (c) cap an import at about 20 entries. Recommended: (a). Reason: about 0.8 s per entry means a 200-row import needs about 9 requests; (b) asks for 9 clicks and (c) breaks the CSV import the dialog offers. Every request stays under the edge limit ([Netlify, 60 s function limit](https://docs.netlify.com/build/functions/configuration/); the repo's edge figure, `docs/deployment/netlify.md:963`). Practice: Resend asks senders to pace and queue under its rate limit rather than burst ([Resend, rate limit](https://resend.com/docs/api-reference/rate-limit)).
2. **One import can spend the whole platform's daily quota (P1, S or none).** On the Free plan (100 a day, shared by dev, previews and production on one key) an import of more than about 70 learners uses the day's quota, and every booking confirmation, receipt and refund email is then held until 05:30 IST. Options: (a) no code; move to Resend Pro (#3616) before any organisation can import at scale; (b) a per-organisation daily cap on invitation emails; (c) accept. Recommended: (a), and if Pro is not bought before launch, (b) in a follow-up. Reason: Pro has no daily limit (design §1.4, [Resend pricing](https://resend.com/pricing), not re-read today), so (b) would be code for a temporary plan; the hold already guarantees no required mail is lost, only delayed.
3. **Ops chat lines for unsent invitations (P3, XS).** The relay counts each credential row it dead-letters as a dead letter and posts ":warning: N email(s) dead-lettered" (`retry-failed-emails.ts:532-534`, `:666-670`). After a quota stop one post can count dozens of invitations the manager will simply send again. Options: leave it; or count credential "not replayed" rows as `refused` (no post). Recommended: leave it in this PR. Reason: the same is true of sign-up codes today; changing what pages ops is its own decision.
4. **Should "Send all unsent" include `review:delivery_unconfirmed` invitations (P3, XS).** Recommended: yes. Reason: Resend may have delivered it, but a second email with the same link is harmless, and leaving it out would hide an invitation the person may never have received. Practice: Resend treats a timed-out call's outcome as unknown until the key's 24 hours pass ([idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)).
5. **Tell managers why an email was not sent (P3, S).** Options: generic "Not sent" only, or reasons (address refused mail, sending limit reached). Recommended: generic only. Reason: a bounce or complaint is personal data of someone who is not yet a member of the organisation; "Not sent" plus "Copy invite link" is enough to act on.

## Size

About 18 to 24 files: `lib/email/classify.ts`, `lib/email/send-to-recipients.ts` (`attemptEach` deadline), `lib/email/index.ts` (`attemptStagedEmails` passes it), the invitations GET route, two new routes (`[invitationId]/resend`, `send-unsent`), the bulk-import route, `schemas/organizations.ts`, `MemberInvitationsPanel.tsx`, `BulkImportDialog.tsx`, seven or eight test files (including the two enterprise matrix tests), `docs/email/README.md`, one or two organisation docs, two or three skill files. Size M. No migration, so the deploy preview works; previews hold mail to non-allowlisted addresses (`EMAIL_DELIVERY_MODE`), so the owner can check the panel and the dialog there with allowlisted QA addresses.

## Risk

- Medium, mostly in access code: the new routes must scope by `organizationId` and keep `issueInvitation`'s role guard; the matrix tests are the guard.
- Timing figures (0.7 to 0.9 s per entry, 26 to 34 s at the edge) are estimates from the repo's own records, not measured on this route; the deadlines leave margin either way. Whether Netlify counts `after()` work inside the same 60 s as the request is **not verified** from Netlify's pages; `lib/api/after-safe.ts` says the task is held until settled under `waitUntil`. The 40 s send deadline plus a 13 s worst-case send stays under 60 s even if it does.
- Invitations issued before the deploy and still unsent are dead-lettered unsent after it; the panel shows them as "Not sent" and "Send all unsent" recovers them.
- A credential send that times out is recorded unconfirmed and may have been delivered; "Send all unsent" may then send a second copy of the same link (question 4).

Sources used: [Netlify, functions configuration](https://docs.netlify.com/build/functions/configuration/); [Resend, idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys); [Resend, rate limit](https://resend.com/docs/api-reference/rate-limit) (cited by the design, not re-read today); [Resend pricing](https://resend.com/pricing) (cited by the design, not re-read today).
