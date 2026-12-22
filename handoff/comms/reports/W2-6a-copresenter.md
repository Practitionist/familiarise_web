# W2-6a: co-presenters cannot read learners' case threads

PR #3649 is a draft titled "fix(support): co-presenters cannot read learners' case threads". It is stacked: base `claude/comms-support-ops` (#3629), head `claude/comms-case-copresenter` at `2a25aba8b`. Retarget it to `dev` when #3629 merges.

## Rule built

A collaborator on a webinar or class plan cannot see a support case another person opened about that plan. That covers the co-presenter and any crew member, seated or not. They get:
- no list row;
- no count;
- no case page;
- no message;
- no reply;
- no bell;
- no email;
- no follow-up door.

These are unchanged:
- the plan's host, who had no thread access before either;
- staff;
- organisation operators;
- a collaborator's own cases;
- evidence requests, which still reach accepted presenters.

Messages presenters wrote earlier keep their "Presenter" label. Nothing writes that marker now.

The seat-bound access code and its pin are deleted. There is no dual path and no flag.

The PR body opens with a scope table covering every door to a case: lists, the customer page, case detail and messages, the booking thread, attachments, CSAT, appeals, refund preview, notices, evidence requests, staff chat access and organisation views. A table of who sees what per role follows it.

## Commits

- `9f7c879a7`: the tests (red on the parent).
- `f9fb484c2`: the removal.
- `db28c1235`: docs and skills.
- `04b02ebb1`: the presenter-marker comment states the current rule.
- `2a25aba8b`: merge of #3629's round-5 head `8e44d2682`.

## Changed files

**Code**
- `lib/support/case-access.ts`
- `lib/support/evidence-parties.ts`
- `lib/support/case-service.ts`
- `lib/support/case-message-actor.ts`
- `lib/support/own-case-read.ts`
- `lib/support/case-patch.ts`
- the support messages route and both case-list routes
- `SupportRequestView.tsx`
- `types/support-case.ts`
- `own-case-schema.ts`

**Unit tests**
- `case-access.test`
- `case-service-and-sla-sweep.test`
- `own-case-read.test`
- `evidence-parties.test`
- `lifecycle-routes.test`
- `org-filed-subject-and-evidence-parties.test`
- `org-scope-payload-allowlist.test`

**Database tests**
- `operating-fixes.db.test`
- `privacy-complaint.db.test`
- `case-reads.db.test`

## Merge of #3629 round 5

The merge had conflicts in three files:
- **Support skill.** For the follow-up line I kept PR A's version, without presenters. For the complaint line I took round 5's.
- **`docs/support/02-case-lifecycle.md`.** I kept round 5's same-status paragraph and PR A's resolve paragraph.
- **`operating-fixes.db.test.ts`.** I kept round 5's repeated-resolve test and dropped the presenter follow-up test that this PR removes.

## Checks on `2a25aba8b`

All checks ran under `flock /tmp/fw-heavy.lock`.

**Pre-push:** `W2-6-prepush.sh logs/W2-6a/final/prepush`.
- generate, cold tsc (191 s), eslint, prettier, archaeology and session-links: all rc=0.
- Whole jest: 2,187 of 2,187 suites, 23,631 of 23,631 tests.

**Database tier:** `FW_HEAVY_LOCK=/tmp/fw-heavy.lockdir scripts/dev/db-tier-local.sh logs/W2-6a/final/db26.log <the 26 support-reaching suites in logs/W2-6/db-files.txt>`. Result: 26 of 26 suites, 256 of 256 tests.

**Red runs** on `9f7c879a7`, with parent code:
- Unit (`logs/W2-6a/red-unit2.log`): 6 failed across 3 suites. These were the access arm, the presenter view, the organisation-filed case, the presenter notice on a staff reply, and the routing of customer and staff replies.
- Database (`logs/W2-6a/red-db.log`): 1 failed of 12, "keeps a seated co-presenter out of every door and every notice, as the plan's host already is".

The pre-push and database-tier runs regenerated the Prisma client in the shared `node_modules` from this worktree. Its schema is the same as dev's.

## Docs, skills, agents, comments

**Docs:** `docs/support/02-case-lifecycle.md`, `04-evidence-and-attachments.md`, `09-org-scopes-and-visibility.md`, `10-notifications.md` and `docs/start-here/05`. The superseded presenter access is recorded once, as "Co-presenter thread access", in a "Deprecated & Superseded Approaches" section.

**Skills:**
- the support `SKILL.md`;
- the support `references/verification.md`;
- the collaborators skill: none needed. A grep for presenter access to case threads found only booking-chat and Stream DM rules.

**Agents:** none needed. The only presenter mention in `.claude/agents` is in `qa-preview.md`, about meetings.

**Nested AGENTS.md:** none exists under `lib/support` or `app/api/support`.

**Code comments:**
- the presenter-marker comment in `case-message-actor.ts`;
- the access-arm comments in `case-access.ts`.

## Needs decision

None. The owner confirmed the rule.

## Not verified

- Browser checks on a preview:
  - a presenter's support list and a learner's case link (expect the case to be missing and a 404);
  - a learner's case page still showing an older "Presenter" message with its label.
- No email was sent. Notices were checked as staged outbox rows only.

Next is PR B. It will be cut from this branch, because it touches `own-case-read.ts` and `SupportRequestView.tsx` too.
