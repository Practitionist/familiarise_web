# ADR: CI syncs the Novu templates; Development by itself, Production after approval

- **Status**: Accepted by the owner on 22 December 2026.
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: `.github/workflows/novu-sync.yml`, `scripts/novu/sync-workflows.ts`, `scripts/novu/manifest-diff.ts`, [How the Novu templates reach Novu](../notifications/07-template-sync.md)

## Context

The templates are code, but a person had to run the sync after a merge and again at each release. A forgotten run leaves new events with no text in Novu. The old rule was that the sync must never run from CI.

## Decision

A push to `dev` syncs Development without asking. A push to `prod` syncs Production after a required reviewer approves, on the model of DB Migrate. Each key is an environment secret. Production uses two environments, so the reviewer approves the read, reads the real plan, and then approves the write.

## Alternatives

- **Keep it manual.** Rejected: it depends on memory, and it needs a Production key on a laptop.
- **One approval, with a preview made from the code alone.** It cannot list what is retired or what was edited in the dashboard.
- **A plan job with the Production key and no approval.** Rejected: Novu's secret key can write, so no unapproved job gets it.
- **Novu's `novuhq/actions-novu-sync` action.** It syncs workflows defined with Novu Framework from a public bridge endpoint. These workflows are written through Novu's API, so the repository's own script stays.
- **`on.push.paths` to choose when to run.** Rejected: GitHub matches paths against the first 300 changed files only, and a release changes more. A step compares the commits instead.

## Source

Novu recommends syncing from CI with the secret key stored as a GitHub secret: <https://docs.novu.co/framework/deployment/actions>.

## Consequences

The owner creates three GitHub environments once. A template must tolerate a payload that lacks its newest field, because old and new code overlap at a release.
