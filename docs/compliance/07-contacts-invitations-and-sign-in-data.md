---
title: How long we keep contacts, invitations and sign-in data
type: reference
audience: engineers, support staff and whoever answers a privacy question
status: live
last-reviewed: 2026-12-30
---

# How long we keep contacts, invitations and sign-in data

This page answers one question: how long do we keep the details of people who wrote to us, were invited or signed in with a provider? The windows of every other table are in [DPDP and privacy](./02-dpdp-and-privacy.md#retention-windows).

| Data                                                | How long                                                                | Enforced by                                           |
| --------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------- |
| `Lead`, won or lost                                 | 12 months after it was closed                                           | `prune-system-job-executions`                         |
| `Lead`, never closed                                | 24 months after it arrived; working on it does not extend this          | `prune-system-job-executions`                         |
| `Invitation`, expired or cancelled                  | 90 days after the link would have expired                               | `prune-system-job-executions`                         |
| `Invitation`, accepted                              | As long as the organisation; the address goes when the person is erased | `scrubMailFootprintTx`                                |
| An address in an organisation's audit log           | Stored masked, with a keyed hash; the row goes after 2 years            | `lib/enterprise/audit-address.ts`, `prune-audit-logs` |
| An unfinished account nobody uses                   | 12 months without a sign-in, an email, then 14 days                     | `purge-unverified-users`                              |
| The ID token of Google, LinkedIn or company sign-in | Never stored; the daily `auth-tokens` job clears any left over          | `account` hooks in `lib/auth.ts`                      |

**Example.** A school writes to us on 3 March 2027 and we mark the lead lost on 10 April 2027. The lead is deleted after 10 April 2028. An invitation sent on 1 June 2027 whose link ends on 8 June is deleted after 6 September 2027, also when it was cancelled on 2 June.

## Invitations

A cancelled invitation stores no time of its own, so its 90 days count from the day the link would have expired. The window leaves time to answer "who invited me, and when?".

An accepted invitation stays because it shows how a person got access to the organisation and who let them in. When the person is erased, the address on it becomes a code that names nobody, also when they accepted under an earlier address. An open invitation to them is cancelled.

## Addresses in the audit log

An owner reads the log to see what happened, not to collect addresses. A row about an invitation or a refused sign-in therefore holds `a***@school.example`. The invitation's id is beside it, so an owner can still open the invitation while it exists.

The hash lets the code find its own earlier row, so that one import never sends the same invitation twice. It is made with a key only the server has. It is never shown or exported, but it is still personal data, and it goes with its row.

Every reader masks addresses too, at any depth of a row's details: the page, the activity feed, the CSV file and the data export. This covers a row that holds a full address, such as a change of the organisation's own billing email.

### Why the log is masked and not cleaned later

A database trigger refuses every change to the log, so that nobody can rewrite what happened. Removing addresses later would need an exception to that rule.

## Unfinished accounts nobody uses

An account that never finishes onboarding is deleted 30 days after it was created when [nothing hangs off it](../authentication/sign-in-flows.md#an-account-that-never-verifies-or-never-finishes). One that something keeps, usually a membership, follows this rule. It runs in the daily `purge-unverified-users` job.

```mermaid
flowchart TD
  accTitle: An unfinished account nobody uses
  accDescr: After 12 months without a sign-in the account is mailed. A sign-in, the link in the mail or anything that keeps the account stops the erasure. After 14 days the memberships end and the account is erased.
  A["12 months without a sign-in"] --> B["We email the address<br/>and open a request"]
  B --> C{"In the next 14 days?"}
  C -- "signs in, or presses the link" --> D["The account stays"]
  C -- "something that keeps it appears" --> D
  C -- "nothing" --> E["Memberships end,<br/>the account is erased"]
```

| Never touched                                                                                             | Why                                         |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| A payment or invoice, a support case, a report they made or received, a privacy complaint, open or closed | They are records about money or a complaint |
| An active owner of an organisation                                                                        | The organisation would lose its owner       |
| A suspended account                                                                                       | The suspension must hold                    |
| An invitation waiting for the address, or an open erasure request                                         | Something is already under way              |
| Somebody who kept the account in the last 12 months                                                       | They answered                               |

The 14 days start when our mail provider took the email, not when we wrote it. If it is held, refused, bounces or is reported as spam, nobody was warned, so nothing is erased: the request closes with the reason, which an admin sees on the Compliance page, and the job looks at the account again after 12 months.

The rule is judged when the mail is sent and once more on the locked account, in the same transaction as the erasure. A booking or money still moving stops it as well: the request notes why, and the job tries again 7 days later. An admin sees these requests on the Compliance page and can refuse one, but cannot run it.

`User.lastSignInAt` holds when a session was last created. Sessions and the access log are too short-lived to answer this.

**Example.** Priya Anderson joins a school's organisation on 5 January 2027 and never finishes onboarding. Her last sign-in is that day. On 6 January 2028 we email her. If she does nothing, her membership ends and the account is erased after 20 January 2028.

## Where in code

- `scripts/cleanup/prune-system-job-executions.ts` (`leadPruneWhere`, `invitationPruneWhere`), `lib/enterprise/mask-address.ts`, `lib/enterprise/audit-sanitize.ts`.
- `lib/auth/dormant-accounts.ts`.
- Tests: `__tests__/db/dormant-accounts.db.test.ts`, `__tests__/db/lead-and-invitation-retention.db.test.ts`, `__tests__/db/erasure-mail-footprint.db.test.ts`, `__tests__/enterprise/audit-address.test.ts`.

## Deprecated & Superseded Approaches

- **Full addresses in audit rows and stored ID tokens.** Delete any code that writes one.
