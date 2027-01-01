---
title: Leaving a company address
type: explanation
audience: admins, support staff and engineers working on accounts
status: live
last-reviewed: 2027-01-01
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
| The account already moved once, and its 7 days are not over        | Refused, `MOVE_WAITING`                                      |
| Somebody stopped an earlier move of this account                   | Refused, `MOVE_OBJECTED`: the owner decides                  |
| Another account has verified the new address                       | Refused, `EMAIL_TAKEN`                                       |
| An erasure request is open                                         | Refused, `ERASURE_ALREADY_OPEN`                              |
| Fewer than two facts, or no video call                             | Refused, `IDENTITY_NOT_CHECKED`, at both steps               |
| A fact an organisation can know                                    | Refused, `FACTS_NOT_THEIR_OWN`                               |
| No booking, payment or sale without an organisation                | Refused, `NO_FACTS_OF_THEIR_OWN`: they start a new account   |
| Five wrong codes, 30 minutes, or a change of address or membership | The code stops working                                       |

The password, passkeys and every connected sign-in are removed, Google and LinkedIn included, because a Google account on a company address belongs to the company as well. Every device is signed out, a sign-in that is [under way at that moment](ending-sign-ins.md) ends too, and every older link into the account stops working. A calendar link in an old email still works, but it only gives the times of that one booking. Bookings and payments stay with the person. The organisation keeps its own records.

**Example.** Priya Anderson leaves Acme on 29 January 2027, and Acme removes her. On 3 February she calls support by video and names the date and the amount of a booking she paid for herself. The admin types `priya@home.example`, she reads the code out, and at 11:20 the account is hers alone. She chooses a new password with **Forgot password?**

### Which facts count

An organisation can look up the bookings and payments it is part of: those it paid for, and those for an offer of its own. So its former staff could answer questions about them for somebody else. Only facts about bookings, payments, sales and payouts **without** an organisation count, and the screen offers no others. An expert can name the date and amount of a sale or payout. A payout counts only when no sale in it went through an organisation. These facts only leave out what an organisation can look up in Familiarise. They are no proof by themselves: the company's mailbox may still hold our receipts and booking emails, with amounts, dates and names. So the admin compares the answers with the experts or sessions the person names, and a second move has to [wait](#the-seven-days-before-a-second-move). We ask for no identity documents.

Somebody who has none of these has nothing of their own in the account. They start a new one.

### Why a code and not a link

If the admin mistypes the address, a stranger gets the mail. A link would hand them the account. A code is worth nothing without the call, and the mail names neither the account nor the person.

### Why the old address cannot undo it

It could undo a [normal change of email](./email-change.md#2-the-undo) for 7 days. Here the company holds that mailbox, and an undo would give it the account. The old address is told that the account moved and to write to support if that is wrong. It is not told the new address.

## After a move to the wrong person

If we checked the wrong person, the same screen moves the account again, with the same checks, a reason of its own and a new code, after a wait of 7 days. There are two ways:

- **On to the right person's personal address.** This is the usual way, because the company's mailbox plays no part. The organisation is not told.
- **Back to the company address**, and only exactly that one. The code goes to the company's mailbox, so the company has to help. If somebody opened a newer account on that address, it has to be erased first. After a [rotation of our signing secret](../maintenance/09-secret-rotation-runbook.md#92-better-auth-and-the-encryption-keys) this way is closed.

The address the account leaves is told each time.

### The seven days before a second move

Without a wait, somebody at the company could use our old emails to answer the questions and win back an account that is already safe. So the first step only records the move:

1. The admin does the checks and types the new address. We email the account's **current** address at once: that a move was asked for, when it can happen, and a link to stop it. It shows the new address only in part, as `p***@home.example`.
2. Whoever reads that mailbox can press **Stop the move** for as long as the request stands, without signing in. Opening the page changes nothing. The link works once, and a code already sent ends with it. A link from an earlier request works as well, as long as the account still has the address it was sent to.
3. The 7 days count from the moment this email left us. If it has not, the same button sends it again. If it came back, the move is refused with `MOVE_HOLDER_UNREACHABLE` and the owner decides, because nobody at the current address could object.
4. After 7 days the admin does the checks again and sends the code. The server refuses it earlier, and it refuses the move too.
5. The request lapses 21 days after it was asked for. Another address is refused with `MOVE_OTHER_ADDRESS` unless the admin chooses to replace the request, so a typing mistake does not lose the time already waited. The request also ends when the account moves, changes its email or is erased, and it no longer counts when the address, the last move or the membership changes.

**Example.** On 3 February the account went to the wrong person. On 4 February the admin asks for the move to `priya@right.example`. The code can go out from 11 February until 25 February.

**Two limits.**

- Somebody who moved and later joins **another** company starts again. If their new address is on that company's domain and they leave it too, the next move counts as a first one and does not wait.
- The wrong person can also block a move by proving the domain of their address for an organisation of their own. They then belong to the organisation that owns the address, and the move is refused with `MEMBERSHIP_NOT_ENDED`. That has the same effect as an objection.

**What we cannot do.** During these 7 days the wrong person keeps the account. Suspending it would lock it, but it also cancels and refunds every booking, so it does not fit here. No other control locks an account.

### When somebody stops the move

Then two people claim the account, and we cannot tell from here who is right. **No further move of that account goes through this screen.** The admin takes the case to the owner. The person's page keeps showing when the move was stopped, and every later attempt is refused with `MOVE_OBJECTED`.

The block has no end. It also stops a later move that nobody disputes, until there is a way to overrule an objection. The wrong person can use it as well, so a stopped move does not prove who owns the account.

### Somebody who joined the organisation again

They are refused like above, because a move would take away every way in to an account they use. They rejoin without one:

- The organisation invites their **personal address**. They accept with the account they have, which keeps its bookings and its address.
- If they use the company's sign-in or an invitation to the company address instead, they get a **second, separate account** there. Nothing moves between the two.

## What is recorded

One row per step in `OpsActionLog`, and one in the organisation's audit log for a move off or back to its address. No row holds an address, and a reason that contains one is refused. The move's row holds a keyed hash of the old address, so that the way back can be checked; staff never see it. The row of a stopped move holds no personal data besides the account's id, and it stays as long as the account, because it is the block. How long the row stays is in [contacts, invitations and sign-in data](../compliance/07-contacts-invitations-and-sign-in-data.md).

## Where in code

- `lib/auth/company-address-move.ts`, `lib/auth/company-address-wait.ts`, `lib/auth/company-address-record.ts`, `lib/backoffice/identity-check.ts`.
- `app/api/admin/users/[userId]/company-address/`, `app/api/privacy/keep-address/`, `app/auth/keep-address/`, `components/dashboard/backoffice/users/CompanyAddressPanel.tsx`.
- Tests: `__tests__/db/company-address-move.db.test.ts`.

## Deprecated & Superseded Approaches

None.
