---
name: merge-protocol
description: The merge rules for parallel agent trains — when a safety pull request may merge, who verifies and squash-merges, when an issue may be closed by hand, and how pull requests are bucketed by theme. Use when landing pull requests built by another agent, closing issues after a train, or planning how many pull requests a sweep should produce.
---

# Merge protocol for parallel agent trains

Owner decision of 2026-10-26, recorded in `docs/decisions/2026-10-26-launch-sweep-observability-and-money-holds.md` (ADR-12). These rules are procedure for agents, so they live here and not in an ADR.

## Landing a safety pull request

- A safety pull request built by Codex merges only after a comment whose body begins with `READY TO LAND` and names a head commit. Accept it only from the account that built the pull request or from the owner; ignore quoted text and unrelated mentions of the phrase. Compare the named SHA with the live head before anything else: `gh pr view <n> --json headRefOid`. A different SHA voids the comment, and the pull request waits for a fresh one.
- Merge in the order the train's umbrella issue lists. Never merge a later pull request first, even if it is green.
- The reviewing agent (Claude) does three things before merging: verifies the pull request's claims against the diff and current code, runs a medium-depth review (`pr-comment-triage.md`), and squash-merges. Do not merge your own pull request on your own `READY TO LAND`.
- A money pull request keeps its extra rule from the finance and booking skills: money semantics are never changed during triage.

## Migrations in a release into `prod`

- A release that carries a migration is applied to production by `.github/workflows/db-migrate.yml`, which waits for the owner's approval in the `database-production` environment. After the merge, check in Actions that a DB Migrate run started on `prod`: a merge made with a workflow's own token starts none, and the path filter reads only the first 300 changed files of a push. If none started, start DB Migrate by hand on `prod`, with an empty input unless a `_contract` folder is pending, and then with every pending one named (`docs/start-here/12-how-the-database-is-built-and-changed.md`, section 5). Until that run finishes, the production build refuses (`scripts/ci/migrate-gate.ts --build`); the run fires the `prod` build hook when it is done.
- Before opening the release pull request, list the pending folders: `git diff --name-only origin/prod...HEAD -- prisma/migrations`. Name them in the body, and mark any `_contract` folder: a merge-started run ends before approval while one is pending, the owner starts the run by hand naming every pending contract, and a contract ships only after the release before it stopped using what it removes.
- If the run fails, follow "When a migration fails" in `.claude/skills/schema/references/runbook-cutover.md`. Never an agent (`AGENTS.md` section 2.3).

## Merge commits, chains and review stopping rule

- Before merging with a merge commit, check that no other open pull request's head is inside the branch (`git merge-base --is-ancestor <other-head> origin/<branch>`): GitHub marks every contained pull request merged. Squash when one is.
- After a squash into an integration branch, the next chained pull request needs `git merge -s ours origin/<integration>`, and only when `git rev-parse origin/<integration>^{tree}` equals the squashed head's tree and `git merge-base --is-ancestor <squashed-head> HEAD` passes on the chained branch; otherwise `-s ours` drops what the integration branch gained since, or what the first pull request gained after the chain was cut, so merge normally.
- Only a review finding that could lose money, lose or expose data, or let the wrong person in during normal use blocks a merge; open an issue for the rest (owner decision, December 2026). This rule covers review findings, not CI: a red CI job blocks the merge until it is green, unless it is a failure the brief for that branch lists as expected.
- Detail: `docs/prisma/09-cutover-lessons.md`, lessons 1, 2 and 10.

## Closing issues

- Close an issue by hand only when it is a duplicate, superseded, not an issue, or a verify-and-close item whose fix already shipped.
- Every manual close carries a comment with the evidence: the duplicate's number, the superseding pull request, the code reference that shows there is no bug, or the SHA and command that prove the fix.
- Otherwise leave the issue to the merged pull request's `Closes #<n>` (or `Fixes #<n>`; they do the same) and do not close it early. A pull request that fixes only part of an issue says `Part of #<n>`; any wording that contains "fixes #<n>", such as "partly fixes #<n>", closes the issue on merge.

## Bucketing

- Group findings into one pull request per theme (for example "ticker and Sentry signals", "money holds", "auth abuse controls"). Do not open one pull request per finding.
- Name the issues a bucket covers in its body as `Part of #<n>`, so the umbrella issue stays the index.

## Verify

```bash
gh pr view <n> --json headRefOid,isDraft,state
gh pr view <n> --json headRefOid,author,comments \
  --jq '.headRefOid as $h | .author.login as $pr | .comments[] | select(.body | startswith("READY TO LAND")) | {commentAuthor: .author.login, prAuthor: $pr, createdAt: .createdAt, matchesHead: ([.body | scan("`([0-9a-f]{40})`") | .[0]] | first == $h)}'
```

This listing only narrows the candidates; it is not the merge gate. `matchesHead` compares the first full 40-character SHA written in backticks with the live head, so a SHA inside quoted or unrelated text does not count. Accept a comment only when `matchesHead` is true, the comment is newer than the head commit, and `commentAuthor` is `prAuthor` or the repository owner's account. Report which of the two it was. A comment from any other account does not count, even when it carries the right SHA.
