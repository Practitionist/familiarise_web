# How the Novu templates reach Novu

The text of every in-app notification lives in `lib/novu/templates/`. Novu holds a copy, one workflow per family, and `scripts/novu/sync-workflows.ts` writes that copy. The **Novu Sync** workflow (`.github/workflows/novu-sync.yml`) runs the script, so nobody has to remember to. The reasons are in [the decision record](../decisions/2026-12-22-novu-sync-from-ci.md).

## What starts it, and who approves

| Event                              | Novu environment written | Approval                                                    |
| ---------------------------------- | ------------------------ | ----------------------------------------------------------- |
| Push to `dev`                      | Development              | None                                                        |
| Push to `prod`                     | Production               | Two, by a required reviewer: one to read Novu, one to write |
| Started by hand on `dev` or `prod` | The one for that branch  | As for a push to that branch                                |

No pull request run and no other branch can start it or read a key.

A run has three jobs:

1. **Is there anything to sync** holds no key. A push run ends here, green and with no approval asked, when nothing the sync writes has changed since the last successful run on that branch. On `prod` it also writes into the run summary what the two commits would write differently, event by event.
2. **Plan** reads Novu with `--dry-run` and writes into the run summary every workflow that would be created, updated or retired. A retired workflow is deleted with its history. When nothing would change, the run ends here.
3. **Sync and check** writes, waits five minutes because Novu serves stale reads after a write, and runs `--check` twice. Both must pass.

One run per Novu environment is active at a time. While one waits, only the newest of the runs behind it is kept.

## Approving a Production run

1. Open **Actions → Novu Sync** and the waiting run. Read the summary of the first job, "Changes since the last synced commit". It comes from the code alone, so it cannot show what is retired or what somebody edited in the Novu dashboard. There is none on the first run.
2. Click **Review deployments**, tick `novu-production-plan`, then **Approve and deploy**. This lets one job read Novu. It writes nothing.
3. When the plan job is green, read its summary: the real plan. Look at every `retire` line.
4. Click **Review deployments** again, tick `novu-production`, then **Approve and deploy**. To write nothing, click **Reject** instead; the run turns red and Novu is unchanged.

Two approvals exist because Novu's secret key can both read and write, and a job cannot read the key before it is approved. So the real plan can only be printed after a first approval.

## The order at a release

Old and new code can both be running while the templates change, and bells staged before the deploy are sent after it. Two rules follow:

- **A template must still read well when the new field is missing.** Guard a new field with `{% if payload.x %}` and keep the old wording in the other branch. Add a branch for a new event freely; old code never sends it. Do not remove a branch or a field in the release that stops sending it; remove it in the next one. Nothing checks this, so check it in review.
- **The templates go first, straight after DB Migrate.** Approve [DB Migrate](../deployment/README.md) (if the release has one), then approve both Novu steps without waiting for the site build. If the new code is live before the sync, a new event has no text in Novu and its bell is lost, and a new family is refused and dead-lettered.

The push to `prod` starts Netlify and this workflow together. A release with no migration can therefore publish before you approve, so approve at once when a release adds an event or a family.

If a change cannot follow the first rule, ship the tolerant template in one release and the code in the next.

## When a run fails

It is never retried by itself, and a failure is reported like a DB Migrate failure (`scripts/ci/notify-ops-failure.sh`).

- **`NOVU_..._KEY is not set`:** the secret is missing from that environment (below).
- **The write failed part way:** read the log to see which workflows were done. The sync is safe to repeat.
- **`--check` found drift:** wait ten minutes and start a run by hand. If the plan is then empty, it was a stale read.

After any failure, **start a new run by hand**. Do not click "Re-run" on the old one: it writes the templates of its old commit. Do not wait for the next push either, because a push that brings the templates back to the last synced state ends without looking at Novu.

## Running it by hand

On GitHub: **Actions → Novu Sync → Run workflow**, choose `dev` or `prod`, **Run workflow**. A hand-started run always reads Novu, so it also undoes an edit made in the Novu dashboard. From a terminal: `gh workflow run novu-sync.yml --ref dev`.

From a laptop, `npm run novu:sync -- --dry-run`, `npm run novu:sync` and `npm run novu:check` still work against Development. Use `--env production` from a laptop only if GitHub Actions cannot run.

## What the owner sets up once

Do this before the workflow first runs. Keys are in the Novu dashboard: pick the environment, then **API Keys**, then **Secret Key**.

| GitHub environment     | Environment secret     | Required reviewer | Allowed branch |
| ---------------------- | ---------------------- | ----------------- | -------------- |
| `novu-development`     | `NOVU_DEVELOPMENT_KEY` | No                | `dev`          |
| `novu-production-plan` | `NOVU_PRODUCTION_KEY`  | Yes               | `prod`         |
| `novu-production`      | `NOVU_PRODUCTION_KEY`  | Yes               | `prod`         |

For each row, on the repository page:

1. **Settings → Environments → New environment**, type the name, **Configure environment**.
2. For the two Production rows, tick **Required reviewers**, add yourself, leave **Prevent self-review** unticked, and click **Save protection rules**.
3. Under **Deployment branches and tags**, choose **Selected branches and tags**, then **Add deployment branch or tag rule**, and type the branch.
4. Under **Environment secrets**, **Add environment secret**, with the name and the key.

Then check **Settings → Secrets and variables → Actions**: neither Novu key may be a repository secret. A job falls back to the repository secret of the same name, and every workflow can read it.

GitHub creates a missing environment with no protection the first time a run names it. A Production environment that has a key and no reviewer would write without asking, so check both Production rows show the reviewer.
