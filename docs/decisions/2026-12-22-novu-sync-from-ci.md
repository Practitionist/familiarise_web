# ADR: CI syncs the Novu templates; Development by itself, Production after approval

- **Status**: Accepted by the owner on 22 December 2026.
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: `.github/workflows/novu-sync.yml`, `scripts/novu/sync-workflows.ts`, `scripts/novu/manifest-diff.ts`, [How the Novu templates reach Novu](../notifications/07-template-sync.md)

## Context

The templates are code, but a person had to run the sync after a merge and again at each release. A forgotten run leaves new events with no text in Novu. The old rule was that the sync must never run from CI.

## Decision

A push to `dev` syncs Development without asking. A push to `prod` syncs Production after one approval by a required reviewer, on the model of DB Migrate. Each key is an environment secret. The reviewer reads a comparison made from the code, with no key. The approved job prints the real plan and writes; it deletes only the workflows that a hand-started run names, as DB Migrate applies a `_contract` folder only when named; any other live workflow the code does not write is reported and left in place.

## Alternatives

- **Keep it manual.** Rejected: it depends on memory, and it needs a Production key on a laptop.
- **Two approvals: one to read the real plan, one to write.** It shows the whole plan before the write, but asks twice at every release and needs a third environment holding the Production key. A control that costs two clicks each time is skipped sooner or later. The one step that cannot be undone, a delete, happens only by name instead.
- **A plan job with the Production key and no approval.** Rejected: Novu's secret key can write, so no unapproved job gets it.
- **Novu's `novuhq/actions-novu-sync` action.** It syncs workflows defined with Novu Framework from a public bridge endpoint. These workflows are written through Novu's API, so the repository's own script stays.
- **`on.push.paths` to choose when to run.** Rejected: When a diff has more than 3,000 files, GitHub matches paths against the first 3,000 only and may not start the run ([workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#git-diff-comparisons)). A release can be that large. A step compares the commits instead.

## Source

Novu's guide for Novu Framework syncs from a GitHub Actions workflow on pushes, with the secret key stored as a GitHub secret: <https://docs.novu.co/framework/deployment/actions>. It does not speak of one key per environment.

## Consequences

The owner creates two GitHub environments once. A dashboard edit is reported and overwritten, not prevented. A template must tolerate a payload that lacks its newest field, because old and new code overlap at a release. A release can publish before the sync is approved. A bell for a new family then waits on the relay's retry ladder, about 10 h 35 min. A known limit is a new event in an existing family: Novu accepts it with no text and no retry helps, so approve at once or ship the template one release earlier.
