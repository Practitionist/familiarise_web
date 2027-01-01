---
title: Leaving a company address
type: explanation
audience: admins, support staff and engineers working on accounts
status: live
last-reviewed: 2026-12-31
---

# Leaving a company address

This page answers one question: somebody left a company, and their Familiarise account still uses the company's email address. How do they keep the account?

A person cannot change an address on a [domain an organisation has proven](./email-change.md#1-the-change). The company controls that mailbox, so it could get into the account later. An admin therefore moves the account, after checking who is asking.

## How it works

`STAFF` record a support case. An `ADMIN` does the rest on the person's page, under **Sign-ins**, with a fresh sign-in and a reason for each step.

```mermaid
sequenceDiagram
  accTitle: Moving an account off a company address
  accDescr: On a video call the admin checks two facts, a code goes to the new address, the person reads it out and the admin enters it. The account moves, every way in is removed, and both addresses are told.
  participant P as Person
  participant A as Admin
  participant W as Website
  participant N as New address
  participant O as Old address
  P->>A: video call, two facts we hold
  A->>W: the new address
  W--)N: 6-digit code, 30 minutes
  P->>A: reads the code out
  A->>W: the code
  W->>W: check everything again, move the account
  W--)N: "Choose a new password"
  W--)O: "The account no longer uses this address"
```

| Case                                                               | Answer                                                       |
| ------------------------------------------------------------------ | ------------------------------------------------------------ |
| The organisation removed the person, or they left by themselves    | Allowed                                                      |
| They still belong to it, suspended included, or never did          | Refused, `MEMBERSHIP_NOT_ENDED`                              |
| The account is not on an organisation's address                    | Refused, `NOT_A_COMPANY_ADDRESS`: they change it in Settings |
| The new address belongs to an organisation too                     | Refused, `NEW_ADDRESS_IS_COMPANY`                            |
| Another account has verified the new address                       | Refused, `EMAIL_TAKEN`                                       |
| An erasure request is open                                         | Refused, `ERASURE_ALREADY_OPEN`                              |
| Fewer than two facts, or no video call                             | Refused, `IDENTITY_NOT_CHECKED`, at both steps               |
| Five wrong codes, 30 minutes, or a change of address or membership | The code stops working                                       |

The password, passkeys and every connected sign-in are removed, Google and LinkedIn included, because a Google account on a company address belongs to the company as well. Every device is signed out, a sign-in that is [under way at that moment](ending-sign-ins.md) ends too, and every older link stops working. Bookings and payments stay with the person. The organisation keeps its own records.

**Example.** Priya Anderson leaves Acme on 29 January 2027, and Acme removes her. On 3 February she calls support by video and names her last booking and an invoice number. The admin types `priya@home.example`, she reads the code out, and at 11:20 the account is hers alone. She chooses a new password with **Forgot password?**

### Why a code and not a link

If the admin mistypes the address, a stranger gets the mail. A link would hand them the account. A code is worth nothing without the call, and the mail names neither the account nor the person.

### Why the old address cannot undo it

It could undo a [normal change of email](./email-change.md#2-the-undo) for 7 days. Here the company holds that mailbox, and an undo would give it the account. The old address is told that the account moved and to write to support if that is wrong. It is not told the new address.

## Moving back

If we checked the wrong person, the same screen moves the account back, with the same checks, a reason of its own and a code to that address. Only the exact address of the last move works. The address the account leaves is told.

Somebody who belongs to the organisation again is refused like above, because a move would take away every way in to an account they use. They rejoin without one:

- The organisation invites their **personal address**. They accept with the account they have, which keeps its bookings and its address.
- If they use the company's sign-in or an invitation to the company address instead, they get a **second, separate account** there. Nothing moves between the two.

## What is recorded

One row per step in `OpsActionLog`, and one in the organisation's audit log for the move. No row holds an address. The move's row holds a keyed hash of the old address, so that the way back can be checked; staff never see it. How long the row stays is in [contacts, invitations and sign-in data](../compliance/07-contacts-invitations-and-sign-in-data.md).

## Where in code

- `lib/auth/company-address-move.ts`, `lib/auth/company-address-record.ts`, `lib/backoffice/identity-check.ts`.
- `app/api/admin/users/[userId]/company-address/`, `components/dashboard/backoffice/users/CompanyAddressPanel.tsx`.
- Tests: `__tests__/db/company-address-move.db.test.ts`.

## Deprecated & Superseded Approaches

None.
