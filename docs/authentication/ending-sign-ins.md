---
title: Ending the sign-ins under way
type: explanation
audience: engineers working on sign-in, sessions or account security
status: live
last-reviewed: 2026-12-31
---

# Ending the sign-ins under way

This page answers one question: when we end all of a person's sessions, what happens to a sign-in that is half done?

It ends too. A sign-in checks a password or an identity first and writes its session a moment later. If the sessions are ended in between, deleting the existing ones is not enough, because the new one does not exist yet.

## How it works

```mermaid
sequenceDiagram
  accTitle: A sign-in that overlaps the end of all sessions
  accDescr: The sign-in notes which transactions had finished before it reads a credential. The sessions are then ended, which stores the transaction on the person's row. The sign-in writes its session, sees that this transaction had not finished when it began, removes the session and asks the person to sign in again.
  participant S as Sign-in request
  participant D as Postgres
  participant R as End all sessions
  S->>D: which transactions have finished?
  S->>D: check the password
  R->>D: store this transaction on the person's row, delete the sessions
  S->>D: write the session
  S->>D: had that transaction finished when I began?
  D-->>S: no
  S->>D: delete the session
  S-->>S: "Please sign in again"
```

1. Every auth request except a plain session read first saves `pg_current_snapshot()`, before any credential is read (`noteSignInStart`). It stays in the server's memory.
2. `revokeAllUserSessions` stores its transaction number in `User.signInsEndedByTx` and the time in `User.signInsValidFrom`. "Sign out other devices" and an organisation's sign-in for a whole domain do the same.
3. After a session, a provider link or a password row is written, `signInStillValid` asks Postgres whether that transaction was already visible at the start. If not, the row is removed.

The same call deletes the person's reset links, emailed codes and waiting two-factor steps. So a step that began before cannot be finished in a second request.

**Example.** On 5 January 2027 at 10:00:00.2 somebody signs in with a stolen password. At 10:00:00.3 the owner's password reset ends all sessions. The sign-in's session, written at 10:00:00.4, is removed. The owner signs in at 10:00:01 and gets in, because the reset had finished when that request began.

### Why transactions and not times

Two servers' clocks differ, and a time is taken before the change is committed. A time would need a margin, and the margin would refuse people who sign in right after a reset. Postgres knows the order exactly.

### Why only the last hour counts

Transaction numbers start again in a restored database, where an old number could lock somebody out. So a revocation older than an hour is not asked about. That is safe, because no request runs that long: the host stops a function after minutes. A sign-in in two steps uses two requests, each with its own start, and the first step's row is deleted with the sessions.

### Why the check comes after the write

Checked before, a revocation could still commit between the check and the write. After the write there are only two cases: the revocation deletes the session, or the check sees the revocation. `FOR SHARE` makes the check wait for one that has not committed yet.

## Requests that end all sessions and go on

| Request                | What it writes afterwards |
| ---------------------- | ------------------------- |
| Setting up two-factor  | The new session           |
| Changing the password  | The new session           |
| Resetting the password | Nothing                   |

They call `endSessionsWithinRequest`. It locks the person's row, refuses if somebody else ended the sessions since the request began, and then remembers its own transaction number, so only that one is let through. A refused password change or reset leaves an unusable password, and the person resets it again.

## Every way to a session

All of these pass the same `session.create` hook in `lib/auth.ts`. A session without a saved start is refused, so a new way in that skips step 1 fails its first test.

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

The app's doors call the same endpoints on the server (`auth.api`). If the check itself fails, the sign-in is refused.

## Where in code

- `lib/auth/sign-in-start.ts`, `lib/auth/session-revoke.ts`, `lib/auth/verification-rows.ts`, `lib/auth.ts`.
- Tests: `__tests__/db/sign-in-while-sessions-end.db.test.ts`.

## Deprecated & Superseded Approaches

- **Deleting sessions without `lib/auth/session-revoke.ts`.** It leaves the sign-ins under way. Move such code to `revokeAllUserSessions`.
