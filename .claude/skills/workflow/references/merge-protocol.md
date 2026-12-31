---
name: merge-protocol
description: The merge and release rules for agent-built pull requests — when a pull request may merge, what blocks it, stacked pull requests after a squash, how a release from dev to prod is opened, merged and checked, when an issue may be closed by hand, and how pull requests are bucketed by theme. Use when landing pull requests built by another agent, cutting a release, closing issues after a train, or planning how many pull requests a sweep should produce.
---

# Merge and release protocol

The reasoning and the evidence are in `docs/team/02-how-we-ship.md`. The release and review rules are decided in `docs/decisions/2026-12-22-release-and-review-rules.md`. These are the steps.

## The merge rule (into `dev`)

Squash-merge when all four hold. The orchestrating session merges; a builder never merges its own pull request. Where a tracker lists a merge order, follow it.

1. **The orchestrator has read the diff** and checked the pull request's claims against it and the current code, not against the builder's report.
2. **Every CI job is green** on the live head: `Pick the jobs`, `Lint, format & guards`, `Type check`, both `Unit tests` shards, the four `Database tests` shards when the `changes` job asks for them, and `TypeScript, Tests & Build`. A docs-only change runs `Pick the jobs`, `Docs guards` and the required check. Never merge past a red check, including SonarCloud's gate.
3. **No review thread is open, and every review body has been read** (`pr-comment-triage.md`, Step 1). Read the reviews again just before merging: one can land minutes earlier, and CodeRabbit's `quiet` profile keeps most findings out of threads.
4. **The QA prompt is posted on the pull request** when a person must look at a screen. It is a ready-to-paste task for the `qa-preview` agent; the owner runs it. Merging waits for the prompt, not the run, unless the owner holds that pull request.

Also before the merge:

- Each new build and each stacked pull request gets one Greptile review, asked for with a `@greptileai review` comment.
- Only a finding that could lose money, lose or expose data, or let the wrong person in during normal use blocks; open an issue for the rest (owner decision, December 2026). This covers review findings, not CI.
- A money pull request's money semantics are never changed during triage.
- The ruleset on `dev` and `prod` requires a pull request, resolved threads and the check `TypeScript, Tests & Build` (`gh api repos/{owner}/{repo}/rules/branches/dev` shows it). `Browser journeys` and the other checks are not required, so reading them is on whoever merges.

## One push per finished round

One CI run takes about 8 of the roughly 20 jobs the account runs at once. Finish the round, run the affected checks, then push once.

## Stacked pull requests and merge commits

- Open a stacked pull request against `dev`, not against its parent branch, and start its body with "Merge #<parent> first". Netlify builds a preview only for a base that is `prod` or a branch deploy, and `ci.yaml` runs only for `dev`, `staging`, `prod` and `feat/**`, so any other base gets neither. The diff shows the parent's changes until the parent merges.
- After the parent is squashed into `dev`, merge `dev` into the child with the parent branch's last head (`PARENT_HEAD`) as the merge base. Run it as one chain, so that the first failure stops it:

  ```bash
  git fetch origin dev &&
    git merge-base --is-ancestor "$PARENT_HEAD" HEAD &&
    TREE=$(git merge-tree --write-tree --merge-base="$PARENT_HEAD" HEAD origin/dev) &&
    COMMIT=$(git commit-tree "$TREE" -p HEAD -p origin/dev -m "Merge dev after the parent was squashed") &&
    git merge --ff-only "$COMMIT"
  ```

  A non-zero exit means the branch has not changed; never run the remaining commands by hand.
  - The ancestry check fails when the parent gained commits after the child was cut. Without the check, the files those commits added would be recorded as deleted. Merge `$PARENT_HEAD` into the child, then run the chain again.
  - `git merge-tree` fails on a real conflict. Run `git merge origin/dev` and resolve it by hand.
  - `git commit-tree` runs no hook, so add the commit trailer to `-m` yourself.

- Before merging with a merge commit, check that no other open pull request's head is inside the branch (`git merge-base --is-ancestor <other-head> origin/<branch>`): GitHub marks every contained pull request merged. Squash when one is.
- Detail: `docs/prisma/09-cutover-lessons.md`, lessons 1, 2 and 10.

## Releases (`dev` to `prod`)

A release is a small job for a Sonnet agent. Weigh the care by what production holds; today it is nearly empty.

1. **Start only when** the latest CI run on `dev`'s head is green and no P0 or P1 is open.
2. **Open the pull request** into `prod` with the release notes. Cut a `release/<date>` branch from `dev` when `dev` will keep taking merges, so the reviewed head does not move. List the pending folders with `git diff --name-only origin/prod...HEAD -- prisma/migrations`, name them in the body and mark any `_contract` folder.
3. **Wait for every check**: the release run of `ci.yaml`, which also builds and runs the comment archaeology guard. Its one summary job is `TypeScript, Tests & Build`.
4. **Ask the owner for the go-ahead** and merge only on it, with a merge commit. It covers this release alone; never carry it to the next one.
5. **The owner approves DB Migrate** when the release has a migration (below), and Novu Sync when the release changes what the sync writes (`docs/notifications/07-template-sync.md`).
6. **Check production, read-only**: the DB Migrate run succeeded; the production deploy of the merge commit is published; `/api/health/live` and `/api/health` answer 200; no new Sentry issue in `production` since the deploy; the pages the release changed load. Write nothing: no sign-up, no booking, no SQL write.

### Migrations in a release

- `.github/workflows/db-migrate.yml` applies the migration after the owner's approval in the `database-production` environment. After the merge, check in Actions that a DB Migrate run started on `prod`: a merge made with a workflow's own token starts none. If none started, start DB Migrate by hand on `prod`, with an empty input unless a `_contract` folder is pending, and then with every pending one named (`docs/start-here/12-how-the-database-is-built-and-changed.md`, section 5). Until that run finishes, the production build refuses (`scripts/ci/migrate-gate.ts --build`); the run fires the `prod` build hook when it is done.
- A merge-started run ends before approval while a `_contract` folder is pending, the owner starts the run by hand naming every pending contract, and a contract ships only after the release before it stopped using what it removes.
- If the run fails, follow "When a migration fails" in `.claude/skills/schema/references/runbook-cutover.md`. Never an agent (`AGENTS.md` section 2.3).

## Closing issues

- Close an issue by hand only when it is a duplicate, superseded, not an issue, or a verify-and-close item whose fix already shipped.
- Every manual close carries a comment with the evidence: the duplicate's number, the superseding pull request, the code reference that shows there is no bug, or the SHA and command that prove the fix.
- Otherwise leave the issue to the merged pull request's `Closes #<n>` (or `Fixes #<n>`; they do the same) and do not close it early. A pull request that fixes only part of an issue says `Part of #<n>`; any wording that contains "fixes #<n>", such as "partly fixes #<n>", closes the issue on merge.

## Bucketing

- Group findings into one pull request per theme (for example "ticker and Sentry signals", "money holds", "auth abuse controls"). Do not open one pull request per finding.
- Name the issues a bucket covers in its body as `Part of #<n>`, so the umbrella issue stays the index.

## Verify

```bash
gh pr view <n> --json headRefOid,isDraft,state,mergeable
gh api repos/{owner}/{repo}/commits/<head>/check-runs --jq '.check_runs[] | "\(.conclusion // .status) \(.name)"'
gh api repos/{owner}/{repo}/pulls/<n>/reviews --paginate --jq '.[] | "\(.submitted_at) \(.user.login) \(.state)"'
```

Open threads are listed by the query in `pr-comment-triage.md`, Step 8.

## Deprecated & Superseded Approaches

- **`READY TO LAND` comments.** A safety pull request built by Codex merged only after a comment naming its head commit (ADR-12 of 2026-10-26). The merge rule above replaced it.
- **`git merge -s ours` after a squash.** It is safe only while `dev`'s tree equals the squashed head's tree, and silently drops `dev`'s newer work otherwise. The merge-base method keeps both sides.
- **A red job listed as expected in a branch's brief.** No red check is merged past.
