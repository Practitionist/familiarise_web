---
title: How we ship - reviews, merges, releases and agents
type: explanation
band: operations
audience: an engineer joining the team, and anyone copying this way of working to another one
status: live
last-reviewed: 2026-12-22
---

# How we ship: reviews, merges, releases and agents

This page explains how a change gets from an idea to production in this repository, why each step exists, and what each check has actually caught. One person owns the product and AI agents build most of it, but the reasoning holds for a team of people as well. The exact agent rules live in the [merge and release protocol](../../.claude/skills/workflow/references/merge-protocol.md), and the decision behind the release and review rules is in [its decision record](../decisions/2026-12-22-release-and-review-rules.md).

## 1. The principle

Every check costs time or money, and each one catches a different kind of fault. Run each check where it finds something the others cannot, make the ceremony as heavy as what could be lost, and keep the owner's time for the decisions that only the owner can make.

Four habits follow from that.

- **Small pieces, merged when they are green and read.** Finished work that waits for a bigger bundle goes stale and collides with its neighbours.
- **A red check is never merged past.** A broken main branch costs more than the hour that skipping the check would have saved.
- **A test fails before the fix.** A fix that no test could see fail is a belief.
- **The builder is never the only reader.** Whoever wrote the code shares its assumptions.

## 2. The path of one change

```mermaid
flowchart TD
  spec["A brief: what to change, and what is not yours to decide"] --> build["A builder works in its own worktree and branch"]
  build --> tests["Affected tests, lint and format, then one push"]
  tests --> checks["CI, SonarCloud, a preview build and automated reviews"]
  checks --> read["The orchestrating session reads the diff"]
  read --> screen{"Must a person look at a screen?"}
  screen -->|yes| qa["A QA prompt is posted on the pull request"]
  screen -->|no| merge["Squash merge into dev"]
  qa --> merge
  merge --> schema{"Does it change the database?"}
  schema -->|yes| approve["The owner approves DB Migrate"]
  schema -->|no| release["A release from dev to prod, on the owner's go-ahead"]
  approve --> release
```

A **worktree** is a second checkout of the same repository in its own folder. An **orchestrating session** is the one agent session that hands out the work, reads the results and merges. A **preview** is a temporary copy of the site built from a pull request.

## 3. When a change may merge

A pull request merges into `dev` when all four of these are true.

1. **The orchestrating session has read the diff.** A builder's report says what the builder meant to do. The diff says what it did.
2. **Every CI job is green.** On a change that touches the database, that is nine jobs: one that picks the others, one for lint, format and guards, one type check, two shards of unit tests and four shards of database tests (a **shard** is one slice of a test suite, run alongside the others). The required check `TypeScript, Tests & Build` passes only when they did. A docs-only change runs fewer.
3. **No review thread is open, and the review summaries have been read.** CodeRabbit is set to post only serious findings as threads and to put the rest in its summary, and a review can arrive minutes before the merge.
4. **The QA prompt is posted, when a person must look at a screen.** The prompt is a ready-to-paste task for the browser testing agent. The owner runs it and sends the screenshots. The merge waits for the prompt, not for the run, unless the owner holds that pull request.

Not every finding blocks. A finding blocks when it could lose money, lose or expose data, or let the wrong person in during normal use. Anything else becomes an issue with a priority. A red check is not a finding, and it always blocks.

The rule is kept by whoever merges. On 22 December 2026 GitHub enforces a pull request and resolved threads on `dev` and `prod`, but no status check. Making `TypeScript, Tests & Build` required is **(planned)**.

### 3.1 One push per finished round

A CI run uses about eight runners at once, and the free account runs about twenty jobs at a time. Three builders who push after every commit can therefore keep everyone else waiting. A builder finishes a round of work, then pushes once.

### 3.2 Stacked pull requests after a squash merge

A **stacked** pull request is cut from another open pull request's branch instead of from `dev`. A squash merge writes the parent to `dev` as one new commit that Git does not recognise as the child's history, so an ordinary merge of `dev` into the child conflicts over changes that are already identical. The fix is to tell Git what the two sides really have in common, which is the parent branch's last head.

```bash
git fetch origin dev
git merge-base --is-ancestor "$PARENT_HEAD" HEAD   # the child must contain all of the parent
TREE=$(git merge-tree --write-tree --merge-base="$PARENT_HEAD" HEAD origin/dev)
COMMIT=$(git commit-tree "$TREE" -p HEAD -p origin/dev -m "Merge dev after the parent was squashed")
git merge --ff-only "$COMMIT"
```

If `git merge-tree` exits with an error there is a real conflict, and the child needs an ordinary merge resolved by hand. If the second command fails, the parent gained commits after the child was cut, so merge the parent's head into the child first.

## 4. What each check catches

| Check                                             | What it is good at                                                  | What it does not see                                     |
| ------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| The builder's own tests                           | The behaviour the builder set out to change, pinned before the fix. | A case the builder did not think of.                     |
| The orchestrator's reading                        | How this change meets other changes and the rules of the product.   | Details that need the whole suite or a real run.         |
| Greptile, a paid reviewer asked for by comment    | A specific input that gives a wrong result inside the diff.         | Work it was not asked to read.                           |
| CodeRabbit, an automated reviewer on pull request | Doors the change forgot, and docs that no longer match.             | Large pull requests, and anything past its hourly limit. |
| SonarCloud, static analysis                       | Shape: duplication, deep nesting, functions too hard to follow.     | Whether the behaviour is right.                          |
| CI                                                | The change merged with today's `dev`, run in full.                  | A wrong behaviour that no test describes.                |
| The outside review, another vendor's model        | Assumptions that every reader on the inside shares.                 | Whatever it is not pointed at.                           |

The examples below are faults that were found before or during a merge and are fixed on `dev`.

**The builder's own tests.** In the class checkout change (pull request #3716), the failing test showed a page that offered sessions 2 and 4 selling session 4 alone. The chat work (#3604) also ran drills against the real chat vendor, because a mock would have assumed the answer. A message sent into a frozen chat was answered with success and never stored, so nothing in the app may treat a successful send as proof.

**Our own reading.** While merging `dev` into the chat branch, reading it against the account erasure work that had landed showed that one erased member would make a whole group chat read-only for everyone, permanently. Each piece of work was correct on its own.

**Greptile.** Take a mentorship plan of four sessions sold for ₹6,000.00 (600,000 paise), with two sessions held and one of the remaining two ruined by a platform problem (#3750). The ruined session is owed in full. The code chose which session that was by how much notice each one had been moved with, so it quoted ₹1,500.00 (150,000 paise) instead of ₹2,250.00 (225,000 paise). The builder's tests had passed. In the confirmation dialogs for back-office actions (#3745), a count of the seats a void would refund left some out and promised refunds for seats that a person has to decide.

**CodeRabbit.** In a support change (#3629) it found that a repeated intake key returned the earlier case for a different complaint, and that the note sent on closing a case never reached a complainant without an account. It also has limits worth planning for. It skipped the chat pull request because it had more than 150 files, and on a busy day its hourly allowance can run out before a pull request is read.

**SonarCloud.** It flagged callbacks nested more than five deep inside one database transaction (#3753), and duplicated test set-up with a function that was too complex (#3707).

**CI.** CI checks the result of merging the branch into `dev`, so it sees what a branch alone cannot. It refused a migration that sorted before one already on `dev` (#3592). It failed a full type check on a branch that had just merged `dev` (#3626). When a new advisory appeared for a dependency, it turned open pull requests red that had changed no dependency, until one small pull request moved the package (#3721).

**The outside review.** Before the chat work merged, it found that a chat waiting to be deleted stopped having its members updated, so a removed buyer stayed a member (#3604).

## 5. Outside reviews go where they pay

An outside review is slow and it costs money, and reading the same code again finds less each time. So it gets one pass on risky new work: money, access, sign-in, data retention, concurrency, and state held by a vendor. Related pull requests share one pass, so the reviewer can see how they meet. Code that has been reviewed is not reviewed again. The exception is a short pass over the fix of a P0 or P1 finding, because a fix to risky code is itself risky new work.

The evidence is the review of the first release candidate, on 22 December 2026. Eight parts, about 1,360 files of application code, produced two P1 and three P2 findings. All five were real when checked in the code, and all were in work that had passed CI and our own reading. They are described here only as found by the outside review: this repository is public, so a fault is not described before its fix has merged.

Priorities mean the same thing everywhere: **P0** is money or data, **P1** is a broken journey or access, **P2** is a wrong status or wrong copy that has a workaround, and **P3** is minor.

## 6. A release is a small job

`dev` is the branch where work collects and `prod` is what the public sees. Small, frequent, already-reviewed merges mean a release adds no new code, so it needs little ceremony.

1. The release starts once `dev` is green and no P0 or P1 is open.
2. A standard-tier agent opens the pull request from `dev` to `prod` with the release notes, including every database migration it carries.
3. It waits for the release checks, which lint, type-check and test everything and build the site.
4. The owner gives the go-ahead for this release. It does not carry over to the next one.
5. The agent merges.
6. The owner approves DB Migrate, when the release carries a migration. The production build refuses until the database has caught up, so code never goes live ahead of its schema. A workflow with the same kind of approval for the notification texts is **(planned)**; until then the owner runs that sync by hand.
7. The agent checks production and changes nothing.

The amount of care follows what production holds. Today it is nearly empty, so a short release and a read-only look are enough. Once real money and real customers are in it, the launch steps in the go-live checklist apply and this trade is worth revisiting.

## 7. Who does what

| Role                                         | Does                                                                |
| -------------------------------------------- | ------------------------------------------------------------------- |
| The owner                                    | Decides product, money and access; approves database changes.       |
| The orchestrating session, at medium effort  | Reads, decides, briefs builders, merges and keeps the tracker.      |
| Strong-tier builders at high effort, up to 4 | Money, state transitions, access control and concurrency.           |
| Standard-tier builders                       | Everything else: screens, documents, small pull requests, releases. |
| Automated reviewers and CI                   | Run on every ready pull request.                                    |
| The outside reviewer, run by the owner       | One pass on risky new work.                                         |

Which model each tier means, and why, is in [model orchestration](../../.claude/skills/workflow/references/model-orchestration.md).

- **The strong tier is rationed.** Its allowance is the scarce resource, so it is spent only where a mistake is expensive.
- **All the builders of one effort run in one session.** Coordination between sessions gets lost.
- **A shared machine has a queue.** Heavy commands wait for memory (`scripts/dev/heavy.sh`), and every worktree gets its own dependencies (`scripts/dev/worktree.sh`).
- **State lives in one tracker comment.** A long session's memory gets summarised, and details fall out. The orchestrator edits one comment on the tracking issue in place (the owner's decisions, the latest state, the table of pull requests) and reads it first after a summary. Faults that are not fixed and released are never written there.

### 7.1 How questions reach the owner

Each interruption stalls the work behind it, so questions are collected and asked together. Each one is researched first, so the owner is choosing and not investigating. It puts the recommendation first, with the reason, and says how big the work is and how urgent. The answer is written into the tracker as a decision, and it covers what was asked and nothing more.

## 8. If you take this to another team

Start in this order, because each step makes the next one cheaper.

1. Protect the main branch and run the full tests in CI on every pull request.
2. Require a failing test before a fix.
3. Read every diff yourself, then add automated reviewers, and keep a note of what each one finds that the others do not.
4. Put database changes behind a human approval.
5. Keep one place for the current state and the decisions.
6. Buy an expensive review only for the work where being wrong is expensive, and measure whether it pays.

## Deprecated & Superseded Approaches

- **A comment saying `READY TO LAND` with a commit id**, required before a safety pull request built by another tool could merge. The merge rule in section 3 replaced it.
- **A second-model review on every money pull request, and an internal second reviewer offered by default.** One outside pass on risky new work replaced them.
- **Releases run as a large event.** The database cutover needed an ordered runbook. An ordinary release does not.
- **One CI job over changed files, rationed to save minutes.** See [the parallel CI decision](../decisions/2026-12-22-ci-parallel-on-free-public-runners.md).
