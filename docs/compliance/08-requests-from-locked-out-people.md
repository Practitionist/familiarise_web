---
title: Privacy requests from people who cannot sign in
type: explanation
audience: admins, support staff and engineers working on privacy
status: live
last-reviewed: 2027-01-01
---

# Privacy requests from people who cannot sign in

This page answers one question: somebody cannot sign in and asks for their data, or asks us to delete their account. What do we do?

A person who can sign in does both alone in Settings › Account, without staff. Send them there first. How the erasure itself works is in [DPDP and privacy](./02-dpdp-and-privacy.md).

## The two requests

Only an `ADMIN` can open one, on the person's page under **Sign-ins**, after a fresh sign-in. `STAFF` record a support case and pass it on.

```mermaid
flowchart TD
  accTitle: Deleting the account of somebody who cannot sign in
  accDescr: An admin checks who is asking with a code, with two facts and a video call, or with a call alone that a colleague must agree to, then opens a request that waits seven days. The account's address is told at once and holds a link that stops it. After seven days an admin can erase.
  A["The person writes to us"] --> B{"Can they read<br/>the account's email?"}
  B -- yes --> C["They read a 6-digit code<br/>back to us"]
  B -- no --> D{"Does the account hold<br/>two facts to name?"}
  D -- yes --> I["Two facts we hold,<br/>and a video call"]
  D -- no --> J["A video call alone,<br/>and a colleague agrees"]
  C --> E["An admin opens the request<br/>and we email the address"]
  I --> E
  J --> E
  E --> F{"In the next 7 days?"}
  F -- "somebody presses<br/>Keep my account" --> G["The request ends"]
  F -- "nothing" --> H["An admin can erase"]
```

| Request | How we check who asks                                                                           | What happens                                                              |
| ------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Erasure | A code, two facts and a video call, or [a call and a colleague](#when-there-is-nothing-to-name) | Waits 7 days, then an admin carries it out from Compliance › Erasure      |
| Export  | None needed: the link goes only to the account's own email                                      | A link that works once, for 72 hours. We never send it to another address |

**Example.** On 4 January 2027 Priya Anderson writes that she lost her phone and wants her account deleted. She can read her email, so the admin sends a code and she reads it back. The request opens on 4 January and can be carried out from 11 January. On 6 January she finds her phone, presses the link in our email and the account stays.

## Our own target: 30 days

Every open erasure request in Compliance › Erasure shows a target 30 days after it was opened. The 7-day wait counts towards it: a request opened on 4 January has 3 February as its target. It is our own goal, not a deadline set by law, so we do not promise it on public pages. The number is `ERASURE_TARGET_DAYS` in `lib/backoffice/queue-predicates.ts`.

## The code

- Six digits, valid for 30 minutes and five tries. A new code replaces the old one.
- It belongs to that account and its current address. A change of email makes it useless.
- The email says in its first line what the code is for, and what to do if the reader did not ask.

## Two facts and a video call

The admin asks for two things only the person would know, such as the date of the last booking or the amount of the last payment, and then sees them on a call. The staff log keeps which kinds of fact were checked, never the answers.

If the account is on a company's address, or was moved off one, only facts about bookings, payments, sales and payouts [without an organisation](../authentication/leaving-a-company-address.md#which-facts-count) count. The company can look up the other facts. Its mailbox may still hold our receipts about these, so the facts are no proof by themselves; the call and the 7 days are needed as well. Somebody who has none of these uses the code, or [a call and a colleague](#when-there-is-nothing-to-name).

A person who has lost the mailbox cannot get an export. We cannot prove that a new address is theirs, and the file holds everything we know about them.

## When there is nothing to name

Some accounts hold no booking, payment or sale the person could name. If the mailbox is lost too, neither check is possible, and without another way the person could never have the account deleted.

So an admin may open the request with **a video call alone** and a written reason of at least 20 characters. A **second person**, `STAFF` or `ADMIN`, then has to agree on the person's page before anything is erased.

- This way is open only while the normal check cannot be met. Both use the same list of facts (`usableFactsOf`), so they never overlap. If the account does hold facts and the person gets them wrong, it stays closed.
- The second person is never the admin who opened the request. They see that admin's name, the reason and the day of the call, and write their own reason. They were not on the call, and the screen says so.
- They can also refuse, which ends the request.
- We look for facts again when they agree and when the erasure starts. A booking made in between means that somebody still uses the account, so the erasure is refused.

**Why two people here, when one admin decides elsewhere?** Nothing but one call shows who is asking, and a deletion cannot be undone. The owner decided this on 1 January 2027.

**Example.** On 4 January 2027 Ravi Menon asks by video to delete an account he never used. His old mailbox is gone. The admin opens the request with a reason. On 5 January a support colleague looks at the account, finds nothing that speaks against it and agrees. The admin can erase it from 11 January.

## The seven days

The wait protects against a wrong check: the real owner hears about it at the address we already have. Our screen and the server both refuse to erase before it ends.

The link in that email works without a sign-in, because its reader may be locked out. Opening the page changes nothing; the person has to press the button. A mail scanner that opens every link therefore stops nothing and uses nothing up. The secret is in the part of the address after `#`, which browsers never send to a server.

### The warning must have left us

Nobody can object to a request they never heard of. So the 7 days count from the moment the email was sent, for every request staff opened.

| Our email                                          | What happens                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Sent                                               | The 7 days run from then                                                             |
| Held, queued or failed on our side                 | The erasure is refused. An admin sends the email again, and the 7 days start again   |
| No record left: sent mail is deleted after 30 days | As above                                                                             |
| Came back, or the address is blocked               | A second person has to agree, and the screen tells them the holder could not be told |

If it comes back after somebody agreed, a second person has to agree once more, because they did not know it.

### When the account's address changes

- **The export link ends.** It opens the file only while the account still has the address we sent it to, so a mailbox the person has left gives nobody the data.
- **The keep link still works**, also after the change is undone. The worst it can do is keep an account. One exception: when a change is undone, a link sent to the address that was removed ends with it. The person can also stop the request in Settings.

### Why we store this one email whole

Most emails that carry a secret are stored without it and are never sent twice. Here, a lost email would take away the person's only warning. So its text is kept until the request is carried out, refused or withdrawn, and then cleared. Erasure clears it too.

## What is recorded

One row in `OpsActionLog` per step: the admin, the reason they wrote, the way they checked and the person's id. It holds no email address, code or answer. The request keeps who opened it in `ErasureRequest.openedById` and the end of the wait in `processAfter`. `needsSecondCheck` marks a request opened with a call alone; `secondCheckedById` and `secondCheckedAt` keep the second person and the time.

The same waiting request is used for [unfinished accounts nobody uses](./07-contacts-invitations-and-sign-in-data.md#unfinished-accounts-nobody-uses). Those carry `openedByCleanUp`, and the daily job carries them out, not an admin.

## Everything that can erase an account

| Way                                   | Needs the second person?                                                                |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| An admin in Compliance › Erasure      | Yes, when marked or when the email came back. Checked again in the write that starts it |
| The daily clean-up of unused accounts | It carries out only its own requests. The write that starts an erasure refuses others   |
| The person deletes their own account  | No. They are signed in, and a request staff opened for them becomes theirs              |

No script erases an account.

### Going back to an older version

A version without these columns does not know that a colleague has to agree. Before you go back to one, or while two versions run side by side during a deploy, look for requests that still wait for it:

```sql
SELECT "id" FROM "ErasureRequest"
WHERE "status" = 'PENDING' AND "needsSecondCheck" AND "secondCheckedAt" IS NULL;
```

Refuse each of them in Compliance › Erasure first, and open it again afterwards. The older version also starts a request whose email came back or never left us, so start no erasure staff opened until you are forward again.

## Privacy complaints

A complaint about how we handle data is a support case, not one of these requests. The **Privacy** view of the Support inbox lists the open ones, the nearest deadline first.

## Where in code

- `lib/compliance/locked-out-rights.ts`, `lib/compliance/erasure/second-check.ts`, `lib/backoffice/identity-check.ts`, `lib/compliance/erasure/keep-account.ts`, `lib/compliance/erasure/notices.ts`, `lib/compliance/privacy-export.ts`.
- `app/api/admin/users/[userId]/privacy/`, `app/api/privacy/`, `app/auth/keep-account/`, `app/auth/data-export/`, `components/dashboard/backoffice/users/PrivacyRequestPanel.tsx`, `components/dashboard/backoffice/users/SecondCheck.tsx`.
- Tests: `__tests__/db/locked-out-rights.db.test.ts`.

## Deprecated & Superseded Approaches

- **Asking the person to sign in first** was the only answer before this. It left people without their mailbox or second factor with no way to use their rights.
