# W2-6 — Support operating fixes

Worktree: `/home/user/worktrees/comms-support-ops` · Branch: `claude/comms-support-ops` (from `origin/dev` `3e49c8437`) · Deliver: one DRAFT PR into `dev`, `Part of #3583`. Rules: `_common-rules.md` (part of this spec). Source findings: umbrella #2766 (P2 rows "Support operating fixes"; it closes #2029 there, not here). Every file:line below was read on `3e49c8437`.

## 1. Resolve needs a customer-facing note

- **Now.** Staff resolve through `PATCH /api/support/cases/[caseId]` → `patchCaseAndNotify` (`lib/support/case-patch.ts:100`) → `executePatchLifecycleTx` (`lib/support/case-service.ts:1822`). `closingMessage` is optional (`case-service.ts:269`) and is only stored as the note of the internal STATUS_CHANGED event (`case-service.ts:1462-1465`); the problem cascade later posts it to incidents (`lib/support/problem-cascade.ts:173-209`). UI: "Resolve and next" (`components/dashboard/backoffice/support/CaseWorkspace.tsx:381-392`), Details "Resolve" (`CaseDetails.tsx:181`), "Send + Resolve" macro (`CaseWorkspace.tsx:268-283`, two writes) all send `{ status: "RESOLVED" }` with no note (`useCaseMutations.ts:97-106`). DECIDE resolves through the same tx function with no note (`lib/support/case-actions.ts:1147-1158`), but its decision `explanation` is customer-visible.
- **Target.** A staff move to RESOLVED needs a note the customer sees: `closingMessage` (trimmed, 1–10,000) or a decision in force on the case (DECIDE writes it before the move). Otherwise 400 `RESOLUTION_NOTE_REQUIRED`. The note is written as a public AGENT message in the same transaction (`messageSeq`/`lastMessageAt` in the same CAS write), and stays the event note the cascade reads. UI: one resolve dialog (textarea, required) used by "Resolve and next" and Details "Resolve"; the "Send + Resolve" macro sends its body as the `closingMessage` in one PATCH. Customer resolve (guided "this helped") and SYSTEM moves are unchanged: they are not staff resolves.
- **Scope.** Unchanged: only `tickets.manage` operators reach the PATCH; the note is visible to whoever reads the case thread today (requester/submitter; accepted presenters on non-sensitive booking cases; org operators per scope).
- **Tests first.** Unit (`__tests__/support/lifecycle-case-service.test.ts`): RESOLVED without note → `RESOLUTION_NOTE_REQUIRED`; with note → a public AGENT message. DB (`__tests__/db/support/operating-fixes.db.test.ts`): resolve writes the public message and the event note in one tx. Contract: the resolve dialog's body parses with the route's `PatchCaseBodySchema`.
- **Docs.** `docs/support/02-case-lifecycle.md` (PATCH section), skill "Do".

## 2. Follow-ups stay visible

- **Now.** A customer reply on a RESOLVED case does not reopen it (`case-service.ts:913-930`); `needs-reply`, `mine`, `unassigned` all require `CASE_OPEN_WHERE` (`lib/support/inbox-query.ts:158-161, 181-184, 233-236, 261-262`), so the follow-up drops out, and auto-close then closes the case (`lib/support/sla-sweep.ts:618-625`). An approved refund that has not settled leaves `financial-pending`, which counts only undecided recommendations (`inbox-query.ts:196-197`). A reopened case is OPEN/IN_PROGRESS with no customer wait, so it is already in the views (already done).
- **Target.** (a) A RESOLVED HUMAN case whose last public message is later than `resolvedAt` with no staff wait open (`awaitingUserSinceAt` null) is a pending follow-up: it is in `needs-reply`, `mine` and `unassigned`, and auto-close skips it until staff answer. The column comparison is a Prisma field reference passed in by the server reader (as `statutoryStillBinds()` is, `lib/support/case-read.ts:33`). (b) `financial-pending` also holds a case with an approved, unvoided recommendation whose refund is missing, PENDING or FAILED; label "Refund waiting or in flight". (c) The customer's case page shows "We have your follow-up and will reply here." while (a) holds. (d) A promised call-back has no state in the schema to mark it done: not built (Needs decision).
- **Scope.** Staff views only (`tickets.manage`); customer line only to the requester/submitter who can reply.
- **Tests first.** Unit: `inboxCaseWhere` for the three views carries the follow-up arm; `financial-pending` carries the in-flight arm. DB: a resolved case with a customer follow-up is counted in `needs-reply` and not auto-closed; one with a staff reply after it is auto-closed.
- **Docs.** `docs/support/02` (follow-up), `07-sla-sweep.md` (auto-close), README inbox section, skill.

## 3. The automatic receipt is the acknowledgement

- **Now.** `acknowledgedAt` is the first public staff reply (`case-service.ts:994`, `:631` for staff-opened cases); docs say "An automated receipt does not count" (`docs/support/01-intake-and-flows.md:118`). Grievance and privacy cases (#3564) follow the same rule: HIGH targets, ack 8 h, acknowledged only by a person (`lib/support/create-ticket.ts:120-152`). The monthly report reads `acknowledgedAt` (`case-service.ts:2320-2327`).
- **Target.** One rule: a case is acknowledged when its receipt to the customer is recorded. Every writer that starts the human clocks and stages a receipt sets `acknowledgedAt` in the same write: case create (`case-service.ts:610`), the self-serve handoff (`case-service.ts:448`, `lib/support/service.ts:1005`), `createGrievanceCaseTx` for an account, and the public form only when its outside receipt is staged (`app/api/contact/route.ts:186-191`). SYSTEM-filed cases (no receipt) keep the old meaning. The customer's "We'll reply by …" line keys on the first staff reply (`firstAgentReplyAt`), not on `acknowledgedAt`, so the customer sees the same as today (`SupportRequestView.tsx:471`, `useSupportThread.ts:718-726`).
- **Scope.** No access change.
- **Tests first.** DB: an account grievance, a platform case and a handoff each have `acknowledgedAt` = receipt time; a SYSTEM case has none; an anonymous grievance over the receipt cap has none. Unit: the reply-by line shows while `firstReplyAt` is null even when `acknowledgedAt` is set.
- **Docs.** `docs/support/01` clocks, `07` (ack notices), `docs/compliance/02` grievance clocks, skill.

## 4. A co-presenter loses access when they stop being one — already done

- **Now.** Presenter access is computed at read time from live rows: `presenterCollaboratorWhere` = `status ACCEPTED, tier PRESENTER, expertProfile.deletedAt null` (`lib/support/evidence-parties.ts:118-139`), used by the list predicate (`case-access.ts:82-106`), detail (`presenterAppointmentIdsIn`), fan-out (`casePresenterIds`, `case-access.ts:165-176`) and the reply door (`isPresenterOnCase`). A removal, withdrawal or expiry moves `status` off ACCEPTED (trigger stamps `endedAt`); erasure ends collaborations (`lib/compliance/erasure/scrub-user.ts:98`, `endCollaborationsForUser`). No nightly job is involved.
- **Build.** A DB pin only: a presenter reads a learner's case, the collaborator row moves to REMOVED, the same reader returns no access.
- **Conflict (stop, report).** Umbrella #2766 decision 5 says "Co-presenters lose access to learners' case threads; staff use evidence requests" (all co-presenters, always). That changes who sees what beyond this brief: not built.

## 5. Retention: text 3 years, files 1 year

- **Now.** One arm deletes files and scrubs text 180 days after the last close (`lib/support/evidence-retention.ts:8, 96-154, 207-258`), marked once by an `EVIDENCE_PURGED` event. Copy says 180 days: `app/(pages)/privacy/page.tsx:335, 869, 945`; `components/support/resolution/StaffCaseResolution.tsx:267-270`; `docs/support/08`.
- **Target.** Two stages on the same eligibility rules (legal hold, live dispute, appeals, purged once per stage): files at 1 year after the last close (objects deleted, rows tombstoned and renamed; event `EVIDENCE_PURGED` with `fromValue` `FILES`), text at 3 years (the current scrub minus attachments; `fromValue` `TEXT`). An `EVIDENCE_PURGED` row with no `fromValue` (old single-stage purge) counts as both. Decisions, money notes, chat-access log unchanged. No schema change. Copy in the privacy policy, the staff resolution panel and docs updated.
- **Tests first.** Unit (`__tests__/support/evidence-retention.test.ts`): eligibility cut-offs per stage. DB: a case closed 400 days ago loses files and keeps text; at 3 years loses text.

## 6. Turnstile fails closed on the public form

- **Now.** `turnstileRefusal` returns null when keys are unset (`app/api/contact/route.ts:215`) and when siteverify is UNAVAILABLE (`:240-245`); docs justify the fail-open (`docs/support/01:53`).
- **Target.** In production (`NEXT_PUBLIC_SENTRY_ENVIRONMENT === "production"`, the marker `turnstileVerifySecret` already uses) missing keys refuse; everywhere UNAVAILABLE refuses: 503 `VERIFICATION_UNAVAILABLE` with `CONTACT_CAPTCHA_COPY.unavailable` (retry, or email the grievance officer). Previews and dev without keys keep running without the check. One throttled warning stays.
- **Tests first.** `__tests__/support/public-grievance-case.test.ts`: outage → 503 and no case; production without keys → 503.

## 7. Staff record a complaint on someone's behalf

- **Now.** `createGrievanceCaseTx` (`create-ticket.ts:120`) is reached only by the public form and the privacy route; the generic intake refuses both categories (`case-service.ts:177-185`). No staff door.
- **Target.** `POST /api/support/complaints` (`requireBackofficeSurface("tickets.manage")`, zod body): `category` GRIEVANCE or PRIVACY_COMPLAINT, `channel` PHONE or EMAIL, subject, the complaint text, and the complainant: an account (`userId`) or, for GRIEVANCE only, an outside person (`name`, `email`). It calls `createGrievanceCaseTx` (same reference, receipt, clocks, scope) with the staff id on the CREATED event and `{ origin: "staff-recorded", channel, recordedById }` on the first message; an outside person gets the public form's receipt and confirmation rules. A `clientIntakeId` makes a retry return the same case. UI: a "Record a complaint" mode in `StaffSupportComposeDialog`.
- **Scope.** Operators only; the case belongs to the complainant exactly as a self-filed one.
- **Tests first.** Route-authz matrix row; unit: body parsed, refusals; DB: account complaint = same shape as self-filed (category, HIGH, statutory deadline, receipt bound to the account, `acknowledgedAt`), retry returns one case. Contract: the dialog's body parses with the route schema.

## Out of scope

Business-hours first-reply target and the reply cap (umbrella P2 row); Confirm-Resolve and "reopen restores prior status" (#2029); decisions' own retention; a retention job for anything outside support.

## Open questions (recommendation · size · priority)

1. Co-presenters lose all access to learners' threads (umbrella decision 5)? Rec: yes, staff use evidence requests; changes who sees what, so a separate PR after the owner confirms · M · P2.
2. Call-back follow-up: add a "call-back done" marker so a requested call-back stays in the queue until done? Rec: yes, one nullable `callbackDoneAt` column · S/M · P3.
3. Customer sees "refund in flight" on the case page? Rec: yes, from the recommendation's refund status · S · P3.
4. Staff-recorded complaint received earlier than it is entered: date the clocks from a stated receipt time (never in the future)? Rec: yes, stricter for us · S · P2.
5. Should CLOSE (not resolve) also need a customer note? Rec: no; close is for spam and duplicates, which already post a duplicate notice · S · P3.
