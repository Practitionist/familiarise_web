---
title: Organisation data exports
type: reference
band: 40-compliance-and-data
audience: engineers changing organisation exports
status: live
last-reviewed: 2026-12-24
---

# Organisation data exports

Who can export an organisation's data, what is in the file, and how is the file protected and expired? A member asks for a bundle, a job builds it as JSON, and a short-lived link is signed when someone downloads it. The legal duty is owned by [DPDP and privacy](../../compliance/02-dpdp-and-privacy.md); erasing a person is a [different flow](02-deletion-policy.md).

## 1. Who gets what

| Kind                   | Permission            | Roles                    | Sections of the bundle                                     |
| ---------------------- | --------------------- | ------------------------ | ---------------------------------------------------------- |
| `PEOPLE`               | `dataExports.people`  | `OWNER`, `MAINTAINER`    | `members`, `memberships`, `auditLog`, `excludedForConsent` |
| `FINANCE`              | `dataExports.finance` | `OWNER`, `BILLING_ADMIN` | `contracts`, `programs`, `invoices`, `earnings`, `payouts` |
| `FULL` (old rows only) | both                  | `OWNER`                  | Both sets. It cannot be requested now                      |

Every bundle also has `organizationId`, `generatedAt`, `schemaVersion` (1), `kinds` and the `organization` row. The keys of the other kind are absent.

- **Consent.** A member who has not given core-processing consent is left out of `members`, and their name and email are blanked in `memberships`. `excludedForConsent` counts them.
- **Audit log.** `auditLog` holds the rows the requester's role reads on the Audit page (`auditRowScope`), with the same sanitising.
- **Retention.** The bundle holds the rows that still exist. It cannot bring back what was pruned.
- **Size.** The whole organisation is read and built in memory. One job a run bounds the count of jobs, not the size or time of one.

## 2. From request to download

Look for the two places where the caller's grant is checked again: when the job builds and when a link is signed.

```mermaid
sequenceDiagram
  accTitle: Requesting and downloading an organisation export
  accDescr: A member requests a kind. A job claims it, checks the requester still holds the grant, builds and uploads the file, and publishes it with an email and a bell. A download signs a short link after checking grants, state and expiry.
  actor M as Member
  participant A as API
  participant D as Postgres
  participant J as process-data-exports
  participant S as org-exports bucket
  M->>A: POST kind
  A->>D: PENDING row and audit row
  A-->>M: 202
  J->>D: claim the job, write the artifact owner row
  J->>D: does the requester still hold the grant?
  J->>S: upload to a new path
  alt upload and publish succeed
    J->>D: READY, audit, email and bell rows
    D-->>M: notice links to the settings panel
  else anything fails
    J->>D: FAILED with a safe message, system event
  end
  M->>A: GET download
  A->>D: grant, READY, not expired, owner row
  A->>S: sign for 60 seconds at most
  A->>D: DATA_EXPORT_DOWNLOAD_REQUESTED
  A-->>M: link and expiry
```

| Route under `/api/organizations/[orgId]` | Answer                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `POST /data-exports` `{ kind }`          | 202. 400 `EXPORT_KIND_REQUIRED`, 403 `EXPORT_KIND_FORBIDDEN`, 429 past one a day for each organisation and kind |
| `GET /data-exports`                      | The last 30 days, at most 50, only the kinds the caller holds. A failed row shows one fixed message             |
| `GET /data-exports/[exportId]/download`  | `{ url, expiresAt }`. A kind the caller does not hold answers 404                                               |

| Download refusal         | When                                       |
| ------------------------ | ------------------------------------------ |
| 409 `EXPORT_NOT_READY`   | The job is not `READY`                     |
| 410 `EXPORT_EXPIRED`     | The 7 days have passed, even while signing |
| 410 `EXPORT_UNAVAILABLE` | No owner row matches the job's attempt     |
| 503 `EXPORT_UNAVAILABLE` | Signing failed                             |

- **A link is signed at download time and never stored.** It lasts 60 seconds at most, and never past the file's expiry. Emails and bells point at the signed-in panel.
- **The audit row records that a link was signed,** not that anyone read the file. A failed or expired request writes none.
- **A role change stops new links, not one already issued.** A signed URL works for whoever holds it until it expires ([Supabase downloads](https://supabase.com/docs/guides/storage/serving/downloads)).

## 3. Job states

Look for the two dead ends. A failed job is never retried: the member asks again.

```mermaid
stateDiagram-v2
  accTitle: OrgDataExportJob states
  accDescr: A job starts pending, is claimed and is either published ready or marked failed. A stale processing job can be claimed again. A ready job expires once its file is confirmed deleted.
  [*] --> PENDING: POST
  PENDING --> PROCESSING: claim
  PROCESSING --> PROCESSING: reclaim after 35 min
  PROCESSING --> READY: upload and publish
  PROCESSING --> FAILED: any failure
  READY --> EXPIRED: file confirmed gone
```

`process-data-exports` runs every 10 minutes, fails closed on its lease and takes one job. The claim is a compare-and-set on status and `startedAt`, so a superseded run can publish nothing. The bucket `org-exports` is private, takes only JSON and caps a file at 50 MB. The job creates a missing bucket from that policy and makes a public one private; if it can do neither, the job fails and nothing is uploaded. Claim, publication, recovery and the artifact owner row are described in [worker recovery](../../jobs/04-worker-recovery.md#export-claim-and-publication).

**Expiry.** The file lives 7 days from `READY`. The same job deletes up to 10 expired files a run and marks a job `EXPIRED` only after storage says the exact path no longer exists. The job row itself is pruned after a year. `/api/health/jobs` answers 503 if the job has had no completed run or idle skip for 50 minutes; that says nothing about the oldest waiting job.

**Example.** Samantha Anderson, Wipro's owner, requests a `PEOPLE` export on Monday 18 January 2027 at 10:02 IST. The 10:10 run builds it and emails her and the other owners. She downloads it at 10:15 and the link works for 60 seconds. On Monday 25 January at 10:10 IST the file expires, and the next run deletes it. A second `PEOPLE` request before 10:02 on Tuesday 19 January answers 429, but a `FINANCE` request is accepted.

## Where in code

- Routes: `app/api/organizations/[orgId]/data-exports/`.
- Job: `scripts/cleanup/process-data-exports.ts`. Kinds: `lib/enterprise/data-export-kinds.ts`.
- Bucket: `lib/storage/bucket-policies.ts`. Models: `OrgDataExportJob`, `OrgDataExportArtifact` in `prisma/schema.prisma`.
- Tests: `__tests__/enterprise/data-export-download-route.test.ts`, `data-export-list-route.test.ts`, `data-export-artifact-expiry.test.ts` in `__tests__/enterprise/`.

## Deprecated & Superseded Approaches

- A signed URL was once stored for seven days and mailed. The file outlived the link, so expiry did not delete it.
- Uploads once overwrote one path, and only `PENDING` jobs were picked, so a killed run stranded its job.
- The bucket name once came from `SUPABASE_DATA_EXPORT_BUCKET`, and the bucket was created by hand.
- `DATA_EXPORT_DOWNLOADED` rows remain in the audit log; the present action is the link request.
