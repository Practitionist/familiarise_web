---
title: Ending the sign-ins under way
type: explanation
audience: engineers working on sign-in, sessions or account security
status: live
last-reviewed: 2027-01-01
---

# Ending the sign-ins under way

This page answers one question: when we end all of a person's sessions, what happens to a sign-in that is half done?

It ends too. A sign-in checks a password or an identity first and writes its session a moment later. If the sessions are ended in between, deleting the existing ones is not enough, because the new one does not exist yet.

## How it works

```mermaid
sequenceDiagram
  accTitle: A sign-in that overlaps the end of all sessions
  accDescr: The sign-in notes which transactions had finished before it reads a credential. The sessions are then ended, which stores the transaction on the person's row. The sign-in writes its session. Before it answers, the gate sees that this transaction had not finished when the request began, removes the session and asks the person to sign in again.
  participant S as Sign-in request
  participant D as Postgres
  participant R as End all sessions
  S->>D: which transactions have finished?
  S->>D: check the password
  R->>D: store this transaction on the person's row, delete the sessions
  S->>D: write the session
  S->>D: gate: had that transaction finished when I began?
  D-->>S: no
  S->>D: gate: delete the session
  S-->>S: "Please sign in again"
```

1. Every auth request except a plain session read first saves `pg_current_snapshot()`, before any credential is read (`noteSignInStart`). It stays in the server's memory.
2. `revokeAllUserSessions` stores its transaction number in `User.signInsEndedByTx` and the time in `User.signInsValidFrom`. "Sign out other devices" and an organisation's sign-in for a whole domain do the same.
3. The request keeps a **journal**: a list in memory of what it wrote that lets somebody in. That is a session, a provider link, a password (as the hash it wrote), and a reset link, code or two-factor step.
4. The **gate** (`signInGate`) runs once, after all other work and before the answer or a cookie leaves. It asks Postgres whether that transaction was already visible at the start. If not, it removes exactly what the journal lists.

A password is only disabled while the row still holds the request's own hash. So a refused old change never undoes a newer one. The clean-up locks the person's row first, then sessions, sign-in methods and codes. Everything that ends sessions uses this order, so two of them never block each other.

Step 2 also deletes the person's reset links, emailed codes and waiting two-factor steps. So a step that began before cannot be finished in a second request.

**Example.** On 5 January 2027 at 10:00:00.2 somebody signs in with a stolen password. At 10:00:00.3 the owner's password reset ends all sessions. The sign-in's session, written at 10:00:00.4, is removed. The owner signs in at 10:00:01 and gets in, because the reset had finished when that request began.

### Why transactions and not times

Two servers' clocks differ, and a time is taken before the change is committed. A time would need a margin, and the margin would refuse people who sign in right after a reset. Postgres knows the order exactly.

### After a restore

Transaction numbers start again in a restored database, where a stored number could lock somebody out. So the gate ignores a number that this database has not used yet. It also ignores a revocation older than an hour. That is safe, because no request runs that long: the host stops a function after minutes. A sign-in in two steps uses two requests, each with its own start, and the first step's row is deleted with the sessions.

### Why there is one gate at the end

Checked before a write, a revocation could still commit between the check and the write. Checked after each write, a later write or a later revocation slips through. At the end there are only two cases: the revocation comes later and deletes the session, or the gate sees it. `FOR SHARE` makes the gate wait for one that has not committed yet.

### Nothing new works before the gate

- **A new password** is stored with `!pending:` in front of its hash, which no password matches. The gate puts the hash itself in place. A password chosen at sign-up is stored as it is, because it opens nothing before the emailed code.
- **A reset link or code** is mailed only after the gate has accepted it.
- **A provider link** works as soon as it is written. To use it before the gate removes it, somebody needs a provider account that proves the same mailbox, a request that overlaps the end of all sessions by milliseconds, and a second sign-in inside that gap. We accept this.

### When something fails

| What fails                                       | What happens                                                   |
| ------------------------------------------------ | -------------------------------------------------------------- |
| The gate's own question to Postgres              | It removes what the journal lists and refuses                  |
| The library, with an unexpected error            | `throughSignInGate` runs the gate before the error is answered |
| The server process, between a write and the gate | The row stays, see below                                       |

If the process is killed between its write and the gate, and all sessions were ended during exactly that request, its provider link stays. Nobody got an answer or a cookie, so it only matters when somebody then signs in with that leftover. A password written by a killed request does not work, and the person resets it.

### Three requests are checked after their answer

Signing up and asking for a reset link or a code must take equally long whether or not the address has an account. For these three the gate runs right after the answer. They open no session.

## Requests that end all sessions and go on

| Request                | What it writes afterwards |
| ---------------------- | ------------------------- |
| Setting up two-factor  | The new session           |
| Changing the password  | The new session           |
| Resetting the password | Nothing                   |

They call `endSessionsWithinRequest`. It locks the person's row, refuses if somebody else ended the sessions since the request began, and then remembers its own transaction number, so the gate lets only that one through. A refused password change or reset leaves an unusable password, and the person resets it again.

## Every way to a session

All of these pass the same hooks and the same gate. A session without a saved start is refused, so a new way in that skips step 1 fails its first test. One test keeps the gate in its place in the plugin list, and another refuses code that writes a session or account row without the library.

| Way in                       | Path                                          |
| ---------------------------- | --------------------------------------------- |
| Password, web and app        | `/sign-in/email`                              |
| Emailed code at sign-up      | `/email-otp/verify-email`                     |
| Google, LinkedIn             | `/callback/:id`, `/sign-in/social` in the app |
| Google on a preview          | `/callback/:id/oauth-proxy`                   |
| Company sign-in              | `/sso/callback/:providerId`                   |
| Two-factor code, backup code | `/two-factor/verify-*`                        |
| Passkey                      | `/passkey/verify-authentication`              |
| New session after a change   | `/change-password`, two-factor setup          |

The app's doors call the same endpoints on the server (`auth.api`).

## Where in code

- `lib/auth/sign-in-gate.ts`, `lib/auth/session-revoke.ts`, `lib/auth/verification-rows.ts`, `lib/auth.ts`.
- Tests: `__tests__/db/sign-in-while-sessions-end.db.test.ts`, `__tests__/db/mobile-auth-doors.db.test.ts`, `__tests__/security/session-and-account-writes.test.ts`.

## Deprecated & Superseded Approaches

- **Deleting sessions without `lib/auth/session-revoke.ts`.** It leaves the sign-ins under way. Move such code to `revokeAllUserSessions`.
- **Checking each row right after it is written.** What was written later, or before a later revocation, stayed. One gate at the end replaced it.
