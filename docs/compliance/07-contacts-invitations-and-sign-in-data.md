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
| The ID token of Google, LinkedIn or company sign-in | Never stored                                                            | `account` hooks in `lib/auth.ts`                      |

**Example.** A school writes to us on 3 March 2027 and we mark the lead lost on 10 April 2027. The lead is deleted after 10 April 2028. An invitation sent on 1 June 2027 whose link ends on 8 June is deleted after 6 September 2027, also when it was cancelled on 2 June.

## Invitations

A cancelled invitation stores no time of its own, so its 90 days count from the day the link would have expired. The window leaves time to answer "who invited me, and when?".

An accepted invitation stays because it shows how a person got access to the organisation and who let them in. When the person is erased, the address on it becomes a code that names nobody, also when they accepted under an earlier address. An open invitation to them is cancelled.

## Addresses in the audit log

An owner reads the log to see what happened, not to collect addresses. A row about an invitation or a refused sign-in therefore holds `a***@school.example`. The invitation's id is beside it, so an owner can still open the invitation while it exists.

The hash lets the code find its own earlier row, so that one import never sends the same invitation twice. It is made with a key only the server has. It is never shown or exported, but it is still personal data, and it goes with its row.

Every reader masks addresses too: the page, the activity feed, the CSV file and the data export. This covers a row that was written with a full address.

### Why the log is masked and not cleaned later

A database trigger refuses every change to the log, so that nobody can rewrite what happened. Removing addresses later would need an exception to that rule.

## Where in code

- `scripts/cleanup/prune-system-job-executions.ts` (`leadPruneWhere`, `invitationPruneWhere`), `lib/enterprise/mask-address.ts`, `lib/enterprise/audit-sanitize.ts`.
- Tests: `__tests__/db/lead-and-invitation-retention.db.test.ts`, `__tests__/db/erasure-mail-footprint.db.test.ts`, `__tests__/enterprise/audit-address.test.ts`.

## Deprecated & Superseded Approaches

- **Full addresses in audit rows and stored ID tokens.** Delete any code that writes one.
