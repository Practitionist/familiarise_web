# W1-12 — Stop promising an attendance certificate that is never issued

Worktree: `/home/user/worktrees/comms-certificate` · Branch: `claude/comms-certificate` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Why

Webinar and class plans carry a `certificateProvided` flag (`prisma/schema.prisma`, two models). Hosts can switch it on, and the buyer is then told a certificate is included, for example at webinar checkout (`use-webinar-checkout.tsx`). No code anywhere issues a certificate. That is a false statement to a paying consumer. Owner decision (15 December 2026): hide the toggle and every line that promises a certificate, until certificates exist. Read issue #2072 and its comments first (`gh api repos/Practitionist/familiarise_web/issues/2072` and `.../comments`) for earlier decisions; where they differ from this spec, report it and follow this spec.

## Numbered work

1. Find every reader and writer of `certificateProvided` (`grep -rn certificateProvided`), and every user-visible string that mentions a certificate for a webinar or class (plan forms, plan and event pages, checkout, emails under `emails/`, bell templates, JSON-LD, exports). Put the full list in the report. Profile certifications, TDS certificates and the compliance certificate page are unrelated; leave them alone.
2. Remove the host's toggle from the plan create and edit forms, and stop sending the field from those forms. A plan API that receives `certificateProvided: true` stores `false` (parse it at the Zod boundary so an old client cannot switch it on), and says why in one comment line.
3. Remove every buyer-facing line, badge or email sentence that says a certificate is included or will be provided. Do not replace it with a different promise.
4. Leave the two columns in the schema and leave stored values as they are: no migration in this PR. Because item 3 removes every reader that shows it, a stored `true` is no longer visible anywhere; confirm that with the grep in the report.
5. Tests, each failing before its fix: the checkout summary for a plan stored with `certificateProvided: true` shows no certificate line; the plan form has no certificate control; the plan route stores `false` when sent `true`.
6. Docs: update the pages under `docs/booking/` or `docs/stream/` that describe the certificate flag, to say it is not offered and not shown, following `docs/AGENTS.md`.

## Collaborator and organisation scope (required section in the PR body)

State from code: whether a co-host or co-instructor can edit the plan form (and so could have set the flag), and whether an organisation-hosted plan uses the same form and checkout. One test covers an organisation-hosted or collaborator-edited plan if the code path differs; if it is the same path, say so with the file that shows it.

## Environment and rules

Work only inside the worktree; follow the spec; comments state the current rule in one or two lines with no issue numbers; never run `next dev`, `next build`, `prisma db push` or a database-writing `npm run db:*` script; never `git stash`. Only `gh api` REST works. Other builders are running, so wrap every `tsc`, `jest` and `eslint` run in the mutex: `bash -c 'until mkdir /tmp/fw-heavy.lock 2>/dev/null; do sleep 15; done; trap "rmdir /tmp/fw-heavy.lock" EXIT; <command>'` (the pre-push script takes it itself). The comment-archaeology step of the pre-push script fails on three files already on `dev`; report it and carry on.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-12` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-certificate -f base=dev -F draft=true -F body=@file`. Title: `fix(booking): a webinar or class no longer promises an attendance certificate that is never issued`. Body: what changes, the reader list, the scope section, "Not verified", and `Part of #2072` with its title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-12.md`, and return a summary of at most 150 words.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Work through ordinary obstacles. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report.
