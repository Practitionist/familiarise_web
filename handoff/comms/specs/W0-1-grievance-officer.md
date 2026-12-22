# W0-1 — Grievance officer and customer-care contact details, and the complaint copy

Worktree: `/home/user/worktrees/comms-grievance-officer` · Branch: `claude/comms-grievance-officer` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Why

The Consumer Protection (E-Commerce) (Amendment) Rules, 2026 (G.S.R. 789(E), notified 9 September 2026) take effect on 1 January 2027. From that date the platform must publish, for customer care AND for the grievance officer, an email address, a landline number and a mobile number, must name the officer, must acknowledge a complaint within 48 hours, give the complainant a copy of the complaint as recorded, and resolve it within one month. Today `lib/company.ts` has `phone: ""` and `grievanceOfficerName: ""`, so `/grievance` drops those rows.

The owner will supply the real name, designation and the two numbers. You do not have them. Do not invent values and do not put placeholder numbers in the code.

## Numbered work

1. **One source of the contact details** in `lib/company.ts`: the grievance officer's name, designation, email, landline and mobile, and customer care's email, landline and mobile. Leave the unknown values as empty strings, exactly as the file does today. Keep every existing reader working (`app/(pages)/constants.ts` `GRIEVANCE_OFFICER`, `getTelLink`, `CompanyDetails.tsx`, `/contactus`, `/about`).
2. **Pages.** `/grievance` shows the officer's name, designation, email, landline and mobile, and states the two duties in plain words: acknowledgement within 48 hours and a copy of the complaint as recorded; resolution within one month. Keep the stricter clocks the page already states for other regimes; do not remove them. Wherever customer-care contact is printed (`/contactus`, `CompanyDetails`, `/about`, the footer if it prints contact details), print email, landline and mobile. A row whose value is empty is still omitted, as now.
3. **A test that fails until the values exist**: `__tests__/compliance/grievance-contact.test.ts` asserts the officer's name and designation are non-empty, and that both landline and mobile for both the officer and customer care are non-empty and look like Indian numbers (`+91` followed by 10 digits for a mobile; an STD or toll-free landline). This test is EXPECTED to fail in your run; that is the point, it keeps the PR from merging without the values. Report it as the one expected failure and confirm no other suite fails.
4. **Complaint copy.** Read `lib/support/case-service.ts` (where the receipt, email type `SUPPORT_TICKET_RECEIVED`, is staged), `lib/support/external-requester.ts` (the public grievance form's receipt, which already carries a copy) and the route that serves `/cases/[id]/receipt`. Establish, from code, what a signed-in complainant receives automatically today. Then make it true that every complainant automatically gets the reference number and a copy of the complaint as recorded: for the public form and GRIEVANCE-category cases the recorded text is in the receipt email (mirror what `external-requester.ts` already does); for other signed-in cases the receipt email carries a direct link to the recorded copy at the existing receipt route. Stage through the existing staging helper inside the same transaction as the case creation; do not add a new send path. Add or extend one test per branch.
5. **Docs.** Update the grievance section of `docs/support/` (intake page) and `docs/compliance/` where the grievance officer is described, to the state after this PR, following `docs/AGENTS.md`.

## Collaborator and organisation scope (required section in the PR body)

State from code who receives the receipt and the copy when the case is: a learner's personal case; a case filed by a co-presenter collaborator; an organisation-scoped case filed by an organisation admin; a case about an organisation-funded booking filed by the member. The copy goes only to the person who filed it. Add a test that an organisation admin is not sent a member's complaint copy (or cite the existing test that pins it).

## Out of scope

Any support state machine change; SLA clocks; the National Consumer Helpline onboarding (an owner action); phone numbers (owner supplies them).

## What you may run without asking

`tsc`, `jest`, `eslint`, `prettier` (each heavy run behind the `/tmp/fw-heavy.lock` mutex as the workflow skill shows) and `git` inside the worktree. Docker is not available here, so the database tier cannot run; say so under "Not verified" if a change would have needed it.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W0-1` on the final head (it takes the heavy lock itself and may wait for another job), then push and open a DRAFT PR into `dev`. `gh pr create` porcelain is refused here; create it with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-grievance-officer -f base=dev -F draft=true -F body=@file` with the body written by the Write tool. Title: `fix(compliance): grievance officer and customer-care numbers, and a complaint copy for every complainant`. Body: what changes, the scope section, "Blocked on the owner: officer name, designation, landline, mobile" naming the one expected failing test, "Not verified", and `Closes #2288` and `Part of #3144`, each with the issue title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W0-1.md`: PR number, changed files, each check with its numbers, what a signed-in complainant received before and after, and the "Not verified" list.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles (a failed command, a timeout, a busy lock, an empty result) and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
