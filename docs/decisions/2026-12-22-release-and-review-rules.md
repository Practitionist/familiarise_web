# ADR: A release is a small job, and outside reviews go where they pay

- **Status**: Accepted (owner decision, 2026-12-22)
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: [How we ship](../team/02-how-we-ship.md), [merge and release protocol](../../.claude/skills/workflow/references/merge-protocol.md), [CI in parallel jobs](2026-12-22-ci-parallel-on-free-public-runners.md)

## Context

Work reaches `dev` in small pull requests, each with its own tests, CI run and reading. Production is nearly empty. CI runs the full checks in parallel on free public runners.

An outside review by another vendor's model, over eight parts and about 1,360 files of application code, found two P1 and three P2 faults. All five were real, in work that had passed CI and our own reading. Reading the same code again would find much less, and each pass costs the owner time.

## Decision

**Releases.**

1. A release may start once `dev` is green and no P0 or P1 is open.
2. A standard-tier agent opens the `dev` to `prod` pull request with the notes, waits for the release checks and merges on the owner's go-ahead.
3. The go-ahead covers that one release, never a later one.
4. The owner's own step is approving DB Migrate, and the Novu sync workflow once it exists **(planned)**.
5. The agent then checks production, read-only.
6. The ceremony is weighed by what production holds.

**Outside reviews.**

1. One pass on risky new work: money, access, sign-in, retention, concurrency and vendor state.
2. Related pull requests are grouped so that they share one pass.
3. There is no repeat pass over reviewed code, except a short one on the fix of a P0 or P1.
4. A finding that is not fixed and released is never written in the public repository.

**What this replaces.** The requirement in ADR-12 of [the launch sweep record](2026-10-26-launch-sweep-observability-and-money-holds.md) that a safety pull request merges only after a `READY TO LAND` comment, and the practice of one second-model review round on every money pull request. The rest of ADR-12, including review before merge and no self-merge on one's own say-so, is kept by the merge rule in the protocol.

## Alternatives considered

| Alternative                                 | Why not                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A runbook and a long checklist per release  | A release adds no new code, and production holds almost nothing to protect yet.                  |
| Releasing automatically when `dev` is green | The owner keeps the decision to publish, and a database change needs a person.                   |
| An outside pass on every pull request       | It costs the owner's time on low-risk work, and review of concurrency code never quite finishes. |
| Repeat passes until nothing is found        | Each round finds a rarer case than the last.                                                     |
| No outside review                           | Five real faults had got past our own checks.                                                    |

## What would reopen this

Real money and customer data in production, which raises what a bad release costs. A fault reaching production that a dropped step would have caught. Outside passes that stop finding real faults.
