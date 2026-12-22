# W1-4 — Sign-up codes and reset links get one retry, still sent after the response

Worktree: `/home/user/worktrees/comms-credential-mail` · Branch: `claude/comms-credential-mail` (from `origin/dev`) · Deliver: one DRAFT PR into `dev`.

## Owner decision (15 December 2026)

Credential mail (verification code, password-reset link, staff invite, and any other email whose body is a single-use credential) keeps being sent after the response, so response time never reveals whether an address has an account. Inside that background task it now gets one retry. Nothing about a credential is stored for later replay.

## Verified facts (re-read before relying on them)

- `lib/auth.ts`: Better Auth's `backgroundTasks.handler` runs auth mail through `scheduleAfter(() => promise, "auth:background")`, with the comment that this hides account existence from response timing. `sendResetPassword` and `sendVerificationOTP` are defined in the same file.
- A credential email's outbox row is stored redacted (`lib/email/classify.ts`), and the relay refuses to replay it (`jobs/email/retry-failed-emails.ts`, "not replayed: … carried a single-use credential"). So one Resend 429, 5xx or timeout on the single attempt means the code never arrives, and the user must ask again.
- Resend answers a rate-limit 429 with a `retry-after` header; a daily or monthly quota 429 is a different error that will not clear in seconds.

## Numbered work

1. Find every email type classified as carrying a single-use credential and the function that sends each. List them in the report.
2. In the send path those types share, add exactly one in-process retry: when the first attempt fails with a retryable outcome (a rate-limit 429, a 5xx, a timeout or a connection error), wait and try once more, inside the same background task. Wait for the `retry-after` value when Resend gives one, capped at a few seconds so the task still fits the host's after-response budget (read `lib/api/after-safe.ts` for that budget and choose the cap from it; state the number and why). Do not retry a quota 429, a 4xx validation error, a suppressed address or a pre-launch hold.
3. The retry reuses the SAME idempotency key as the first attempt, so a first attempt that actually reached Resend cannot produce two emails. Confirm how the key is built for these rows (`lib/email/idempotency.ts`) and pin it in a test.
4. Nothing new is stored: the row stays redacted, the relay still refuses to replay it, and the final outcome (sent, or failed after the retry) is recorded on the row as today. One Sentry report at most for a send that failed twice, through the existing reporting path.
5. Do not change when the HTTP response is sent, and do not add any await of the mail before the response. Add a test that fails if the auth mail is awaited before the response (for example by asserting the handler still goes through `scheduleAfter`).
6. The sign-up and reset screens already offer "Resend code" or an equivalent; confirm it exists for each credential type and name any that lacks one under "Needs decision". Do not build new UI here.
7. Docs: the credential-mail section of `docs/email/README.md` (and `docs/authentication/` where auth mail is described) states the behaviour after this PR, per `docs/AGENTS.md`.
8. Tests, each failing before its fix: a 429 with `retry-after: 1` then success sends once and marks the row sent; a timeout then success does the same with the same idempotency key; two failures leave the row failed and report once; a quota 429 is not retried; a non-credential email's behaviour is unchanged.

## Collaborator and organisation scope (required section in the PR body)

State which credential emails exist for: a learner or expert signing up; a staff or admin invite; an organisation member invite or SSO flow; a collaborator invite (if it carries a credential at all). Say for each whether it goes through this path. One test for an organisation or staff invite if it shares the path.

## Out of scope

Moving any other email into a transaction; the relay's general retry rules; byte-exact replay (another PR); rate limits on the auth endpoints.

## Environment

Only `gh api` REST works. No schema change is expected (if you need one, STOP and report). The `DATABASE_URL` and the Resend key in this container's environment are real: never send mail and never write to that database; tests mock the provider. Other builders are running: every `tsc`, `jest` and `eslint` run takes the `/tmp/fw-heavy.lock` mutex (the repo check scripts take it themselves). The CodeRabbit and codex CLIs are not installed; skip the local review and say so. If the comment-archaeology step of the pre-push script fails on three `*-join-loading.test.ts` files you did not touch, report it and carry on.

## Delivery

- Commit trailer, exactly: `Co-Authored-By: Claude <noreply@anthropic.com>`. No session link or `claude.ai` URL anywhere.
- Run `scripts/dev/pre-push-checks.sh /tmp/claude-0/s/560398072242/scratchpad/logs/W1-4` on the final head, then push and open a DRAFT PR into `dev` with `gh api repos/Practitionist/familiarise_web/pulls -f title=... -f head=claude/comms-credential-mail -f base=dev -F draft=true -F body=@file`. Title: `fix(auth): a sign-up code or reset link gets one retry, still sent after the response`. Body: what changes, the credential-type list, the scope section, "Needs decision", "Not verified", and `Part of #2589` with its title.
- Write your report once, at the end, to `/tmp/claude-0/s/560398072242/scratchpad/reports/W1-4.md`.

Finish the whole brief. Do not stop to list what remains or to offer to continue while doable work is left. Diagnose ordinary obstacles and work through them. Stop only at a deliberate blocker or a decision that is the owner's, and say plainly what you found. If you approach a session limit, commit what is consistent, push, open the draft PR marking unfinished items, and report the branch, the commit and the unfinished items.
