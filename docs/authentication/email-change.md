---
title: Changing an email
type: explanation
audience: engineers and support staff working on accounts
status: live
last-reviewed: 2026-12-29
---

# Changing an email

This page answers one question: how does a customer move their account to another email address, and how is a change they did not make undone? The other credential changes are in [sign-in flows](./sign-in-flows.md).

## 1. The change

A customer changes the email in **Settings › Account › Email**. The new address is proven with a code before anything moves, and the old address is always told.

```mermaid
sequenceDiagram
  accTitle: Changing an account's email
  accDescr: A recent sign-in asks for the change. A code goes to the new address. The right code moves the account, ends every session and mails the old address, which can undo the change for 7 days.
  participant P as Person
  participant W as Website
  participant N as New address
  participant O as Old address
  P->>W: new address, within 15 minutes of signing in
  W--)N: 6-digit code, 10 minutes
  P->>W: the code
  W->>W: move the account, end every session
  W--)O: "Your email was changed", with a way to undo it
  W--)N: "This is now your email"
  P->>W: sign in with the new address
```

| Case                                                             | Answer                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------ |
| A staff account                                                  | Refused, `STAFF_EMAIL`                                 |
| The account has an organisation's sign-in                        | Refused, `SSO_MANAGED_EMAIL`                           |
| The old or new address is on a domain an organisation has proven | Refused, `SSO_MANAGED_EMAIL`                           |
| The new address already has an account                           | The same answer as for any other address, and no mail  |
| The new address is held only by a sign-up nobody verified        | That empty sign-up is deleted when the code is entered |
| The new address was taken after the request                      | `EMAIL_TAKEN`, and nothing changes                     |
| 5 wrong codes, or 10 minutes                                     | The code stops working; ask for a new one              |
| A second request                                                 | It replaces the first one                              |

Somebody who has left the organisation asks support to [move the account](./leaving-a-company-address.md).

The password and connected sign-ins stay. Google and LinkedIn know the account by their own id, so an account that has only Google signs in as before. A newsletter subscription of the account moves with it, unless the new address already made its own choice. An invitation sent to the old address stays with that address. The phone app is signed out too, because it uses the same sessions.

**Example.** On 12 January 2027 Priya Anderson moves her account from `priya@old.example` to `priya@new.example`. She enters the code at 10:04 and every device is signed out. The old address gets the notice and can undo the change until 10:04 on 19 January.

## 2. The undo

The notice links to `/auth/email-change/undo`. The person types the old address, gets a link there that works once and as long as the undo itself, and presses a button on the page it opens. Then:

- the old address is the account's email again, also after a second or third change;
- later changes, their undo records and any request under way are deleted, while an earlier change can still be undone;
- every session ends, and the password, connected sign-ins and passkeys are removed, because somebody else may know them;
- a request to erase the account that was opened since the change is withdrawn, and the restored address is told; one opened before the change stays;
- both addresses are told, and the person sets a new password with **Forgot password?**

The undo is refused with `EMAIL_TAKEN` when another verified account has the old address by then. Support handles that case.

An erasure that has already started cannot be stopped. The undo still gives the address back, and both its page and the notice say that the account will be erased.

### Why the notice carries no working link

A notice must survive a failed send, so its whole text is stored and sent again later. A mail that carries a working link is stored without its text and is never sent again ([email](../email/README.md)). So the notice only points to the page, and the page mails the link. The second step also proves that the person still reads the old mailbox.

### Why the link lasts as long as the undo

Anybody who knows the old address can ask for links and use up its daily mail limit. A link that expired sooner could leave the owner with none.

### Why the old address can undo it for 7 days

Whoever holds an open session and the password could otherwise move the account out of its owner's reach for good. The cost is that a person who gave up the old mailbox stays exposed to its next holder for those 7 days.

## 3. Where the state lives

There is no table of its own. The `Verification` rows below expire by themselves, and an erasure deletes them.

| Row         | Found by                 | Holds                                                | Lives              |
| ----------- | ------------------------ | ---------------------------------------------------- | ------------------ |
| Request     | Hash of the account's id | New address, keyed hash of the code, number of tries | 10 minutes         |
| Undo record | Hash of the old address  | Account id and old address                           | 7 days             |
| Undo link   | Hash of the link's token | Account id and undo record                           | As the undo record |

Every value starts with the account's id (`verificationsOf`). A password reset deletes reset links and codes but keeps the undo record, so changing the password does not take the undo away.

The change, the undo and an erasure of one account lock its `User` row, so they run one after another.

## Where in code

- `lib/auth/email-change.ts` (the rules), `email-change-contract.ts` (bodies, refusals and their words), `app/api/user/email-change/`.
- `components/dashboard/account/EmailSection.tsx`, `app/auth/email-change/undo/`.
- Tests: `__tests__/db/email-change.db.test.ts`, the "a changed email" part of `__tests__/db/mobile-auth-doors.db.test.ts`, `__tests__/auth/email-change-*`.

## Deprecated & Superseded Approaches

- **BetterAuth's own change of email** (`/email-otp/request-email-change`, `/email-otp/change-email`) stays in `disabledPaths`: it neither tells the old address nor ends the sessions.
