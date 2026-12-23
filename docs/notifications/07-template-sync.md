---
type: how-to
---

# How the Novu templates reach Novu

The text of every in-app notification lives in `lib/novu/templates/`. Novu holds a copy, one workflow per family, and `scripts/novu/sync-workflows.ts` writes that copy. The **Novu Sync** workflow (`.github/workflows/novu-sync.yml`) runs the script, so nobody has to remember to. The reasons are in [the decision record](../decisions/2026-12-22-novu-sync-from-ci.md).

## What starts it, and who approves

| Event                              | Novu environment written | Approval                     |
| ---------------------------------- | ------------------------ | ---------------------------- |
| Push to `dev`                      | Development              | None                         |
| Push to `prod`                     | Production               | One, by a required reviewer  |
| Started by hand on `dev` or `prod` | The one for that branch  | As for a push to that branch |

No pull request run and no other branch can start it or read a key.

A run has two jobs:

1. **Is there anything to sync** holds no key. A push run ends here, green and with no approval asked, when nothing the sync writes has changed since the last successful run on that branch. Otherwise it writes into the run summary what the two commits would write differently, event by event.
2. **Plan, sync and check** first writes into the summary the real plan (`--dry-run`): every workflow that would be created, updated or retired. Then it writes, waits five minutes because Novu serves stale reads after a write, and runs `--check` twice. Both must pass. When the plan is empty, it stops after printing it.

One run per Novu environment is active at a time. While one waits, only the newest of the runs behind it is kept.

## Approving a Production run

1. Open **Actions → Novu Sync** and the waiting run. Read the summary, "Changes since the last synced commit". It comes from the code alone, so it cannot show what is retired or what somebody edited in the Novu dashboard. On the first run there is no earlier commit to compare with: approve, and read the plan the run prints.
2. Click **Review deployments**, tick `novu-production`, then **Approve and deploy**. To write nothing, click **Reject** instead; the run turns red and Novu is unchanged.
3. Read the plan in the summary when the job ends. The lines above it are the ones to act on:

| Line        | Meaning                                                                                                   | Does the run stop?           |
| ----------- | --------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `retire`    | A live workflow is deleted with its history; a `create` of the same id follows when the code still has it | Yes, unless the run named it |
| `overwrite` | The sync replaces something the code did not change, usually an edit made in the Novu dashboard           | No                           |
| `foreign`   | A workflow in Novu that the code does not know; it is left alone unless the run names it                  | No                           |

The `overwrite` line cannot see a dashboard edit to a field that the code changed too, and there is none on the first run.

## A run that stopped before a retirement

A retirement cannot be undone and the preview cannot show it, so the run writes nothing and ends red. Read which ids it named. To retire them, start a run by hand and put exactly those ids, comma-separated, in **retire**: **Actions → Novu Sync → Run workflow**, choose the branch, fill the field, **Run workflow**. Or `gh workflow run novu-sync.yml --ref prod -f retire=<id>,<id>`. A Production run still asks for its approval. To keep one of them, do not name it; change the code instead. Development follows the same rule.

## Starting clean

Use this when an environment must hold only what the code holds: every workflow is deleted, then written again. `subscription` is the former id of the `mentorship` family: while it is live, every push run stops before retiring it and ends red.

**Check the plan first.** In the Novu dashboard open **Settings → Billing** and read how many workflows the plan allows. That number can change with the plan, and an account over it keeps its workflows but cannot create one. It must be at least the number of families, or some are never created. It must also be above the number of workflows live now, or the run stops before it deletes anything.

**retire** names what a run may delete. A named id that the code still has is deleted and created again in the same run; a named id that the code no longer has stays deleted; nothing else is deleted, and a named id that is not live is ignored. Novu frees an identifier when its workflow is deleted ([Novu's note on moving a workflow](https://docs.novu.co/framework/deployment/syncing)).

A run that creates anything deletes nothing until Novu has accepted a create. It creates one id that is not live first; when there is none, it creates a throwaway workflow, `sync-plan-probe`, and deletes it again. Only then does it delete what the code no longer has, and then delete and create each named family in turn. A `foreign` line for `sync-plan-probe` means a run died before deleting it; the next run that needs a throwaway removes it first.

The list is every family id plus `subscription`. It is the same for both environments:

```text
appointment,session-media,payment,refund,payout,referral,subscription,mentorship,trial,support-ticket,feedback,account,collaborator,platform,org-billing,org-membership,org-program
```

**Development** (`dev`):

1. **Actions → Novu Sync → Run workflow**, branch `dev`, leave **retire** empty. The run for the push that brought the change does the same. It writes nothing and ends red while `subscription` is live.
2. Read the plan in its summary. Add to the end of the list every other id on a `retire` or `foreign` line (an old per-event workflow, or one made in the Novu dashboard such as the onboarding demo).
3. Run the workflow again on `dev` with that list in **retire**. The plan shows a `retire` and a `create` for each family. From a terminal: `gh workflow run novu-sync.yml --ref dev -f retire=<the list>`.
4. The run is done when it ends green, having checked Novu twice, and its plan lists no `foreign` line: the check does not count those.

**Production** (`prod`), only once the release has brought the change to `prod`:

1. The release push starts a run that waits for approval. Approve it: it prints the Production plan, writes nothing and ends red. While it waits, a run started by hand queues behind it.
2. Add the other `retire` and `foreign` ids to the list, as in Development.
3. **Actions → Novu Sync → Run workflow**, branch `prod`, paste the list into **retire**, then **Review deployments** and **Approve and deploy**.

What to expect:

- A deleted workflow loses its history in Novu. Preferences are in Postgres, so nobody's choice is lost.
- Between a delete and its create, and for `mentorship` until it is first created, Novu answers "workflow not found". Those bells wait on the retry ladder (below), so run step 3 straight after DB Migrate.
- **A run that died part way** is safe to start again with the same list: an id already deleted is created before anything else is deleted, and an id already created is deleted and created again. Wait five minutes first, because Novu serves stale reads for about three minutes after a write; a create that answers "already exists" was hidden by one.

## The order at a release

Old and new code can both be running while the templates change, and bells staged before the deploy are sent after it. Two rules follow:

- **A template must still read well when the new field is missing.** Guard a new field with `{% if payload.x %}` and keep the old wording in the other branch. Add a branch for a new event freely; old code never sends it. Do not remove a branch or a field in the release that stops sending it; remove it in the next one. Nothing checks this, so check it in review.
- **The templates go first, straight after DB Migrate.** Approve [DB Migrate](../deployment/README.md) (if the release has one), then approve Novu Sync without waiting for the site build.

The push to `prod` starts Netlify and this workflow together, so the new code can be live before the sync. What that costs depends on what the release adds:

- **A new family:** Novu refuses the bell, and the relay keeps retrying it. It is sent once the sync is approved, unless that takes longer than the retry ladder, about 10 h 35 min from the first retry; then it is dead-lettered and nothing replays it.
- **Known limit, a new event in an existing family:** Novu accepts the bell and it has no text, so no retry can help and that bell is lost. Approve at once, or ship the template one release before the code that sends the event.

If a change cannot follow the first rule, ship the tolerant template in one release and the code in the next.

## When a run fails

It is never retried by itself, and a failure is reported like a DB Migrate failure (`scripts/ci/notify-ops-failure.sh`).

- **`NOVU_..._KEY is not set`:** the secret is missing from that environment (below).
- **`Stopped: the plan allows N workflows, M are live, …`:** Novu answered `402 Payment Required` to a create. The end of the line says what the run had deleted, usually `nothing was deleted`. Check **Settings → Billing** in Novu. If the plan is the one you expect and M equals N, the environment is full: delete in the dashboard a workflow that the code does not have. Then start a new run by hand. A family that is missing is created first.
- **`<id> was deleted and its create failed`:** that one workflow is missing from Novu and its bells wait on the retry ladder. Fix the reason at the end of the line and start a new run at once; it creates the missing family first.
- **The write failed part way:** read the log to see which workflows were done. The sync is safe to repeat.
- **`--check` found drift:** wait ten minutes and start a run by hand. If the plan is then empty, it was a stale read.

After any failure, **start a new run by hand**. Do not click "Re-run" on the old one: it writes the templates of its old commit. Do not wait for the next push either, because a push that brings the templates back to the last synced state ends without looking at Novu.

## Running it by hand

On GitHub: **Actions → Novu Sync → Run workflow**, choose `dev` or `prod`, leave **retire** empty unless a run asked for ids or you are [starting clean](#starting-clean), **Run workflow**. A hand-started run always reads Novu, so it also undoes an edit made in the Novu dashboard. From a terminal: `gh workflow run novu-sync.yml --ref dev`.

From a laptop, `npm run novu:sync -- --dry-run`, `npm run novu:sync` and `npm run novu:check` still work against Development, and a delete needs `--retire` there too. Use `--env production` from a laptop only if GitHub Actions cannot run.

## What the owner sets up once

Do this before the workflow first runs. Keys are in the Novu dashboard: pick the environment, then **API Keys**, then **Secret Key**.

| GitHub environment | Environment secret     | Required reviewer | Allowed branch |
| ------------------ | ---------------------- | ----------------- | -------------- |
| `novu-development` | `NOVU_DEVELOPMENT_KEY` | No                | `dev`          |
| `novu-production`  | `NOVU_PRODUCTION_KEY`  | Yes               | `prod`         |

For each row, on the repository page:

1. **Settings → Environments → New environment**, type the name, **Configure environment**.
2. For `novu-production`, tick **Required reviewers**, add yourself, leave **Prevent self-review** unticked, and click **Save protection rules**.
3. Under **Deployment branches and tags**, choose **Selected branches and tags**, then **Add deployment branch or tag rule**, and type the branch.
4. Under **Environment secrets**, **Add environment secret**, with the name and the key.

Then check **Settings → Secrets and variables → Actions**: neither Novu key may be a repository secret. A job falls back to the repository secret of the same name, and every workflow can read it.

GitHub creates a missing environment with no protection the first time a run names it. A Production environment that has a key and no reviewer would write without asking, so check that `novu-production` shows the reviewer.

## Deprecated & Superseded Approaches

- **A person runs the sync.** After a merge and at each release somebody ran `npm run novu:sync`, with the Production key on a laptop. The workflow replaced it.
- **"Never from CI".** The script once banned CI runs. It now runs from CI, and Production waits for an approval.
- **A fixed limit of 20 workflows in the script.** It deleted retired workflows to stay under 20. The plan in force can allow fewer, so the script now has Novu accept a create before it deletes.
- **A laptop run retired what its plan said.** Without `--retire` the script deleted every planned retirement. Every delete is now named, wherever the script runs.
