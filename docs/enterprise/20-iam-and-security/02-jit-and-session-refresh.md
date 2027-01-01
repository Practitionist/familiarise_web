---
title: Joining and sessions
type: explanation
audience: engineers changing invitations, SSO joining or what a signed-in member can reach
status: live
last-reviewed: 2026-12-24
---

# Joining and sessions

How a person gets into an organisation, and when a change to their membership reaches their session. The membership states, what accepting needs and what a removal does are in [organisation lifecycle](../00-foundations/05-organization-lifecycle.md#membership-status). Setting SSO up is in [single sign-on](01-sso-and-authentication.md).

## Two doors

There is no direct add: `POST /api/organizations/[orgId]/members` answers 405 `USE_INVITATIONS`.

| Question               | Invitation                                                        | SSO sign-in                                                       |
| ---------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| Who starts it          | An operator with `invitations.manage` (also "Add people", import) | The person, through the organisation's identity provider          |
| Role and persona       | The invitation's                                                  | A pending invitation for that email, else `MEMBER` with `LEARNER` |
| A removed member       | The same row is reactivated                                       | Never reactivated, and neither is a suspended one                 |
| Expert with no profile | Refused (`NOT_AN_EXPERT`)                                         | A profile is created, awaiting platform verification              |
| Consent                | Recorded as they accept                                           | Asked on the first dashboard visit, if none is live               |
| Told that they joined  | Bell and email, with the page to leave from                       | The same                                                          |

The SSO settings route accepts no default other than `LEARNER` (`JitDefaultPersonaSchema`), and the role is always `MEMBER`. To give someone more, invite them with the role first, or change it on the Members page after they join. A platform profile is otherwise created only by the person's own action; SSO joining is the exception, because the identity provider has vouched for them.

## An SSO join

Every SSO sign-in runs this, so a join that was skipped goes through later once the cause is gone. Look for the two places a sign-in can fail, and the skips that still sign the person in.

```mermaid
sequenceDiagram
  accTitle: SSO sign-in and just-in-time joining
  accDescr: The identity is checked before any session exists. Then the membership is looked up. An active member is left alone, an erased account is refused, several conditions skip the join while still signing the person in, and otherwise one transaction creates the membership and accepts a pending invitation.
  participant P as Person
  participant A as BetterAuth
  participant J as provisionSsoMembership
  participant D as Postgres
  P->>A: identity provider callback
  A->>A: domain check on a new link, claim checks
  alt identity refused
    A-->>P: error code, no session
  else identity accepted
    A->>A: create session (SSO veto, 24 h cap)
    A->>J: provisionUser
    J->>D: membership in the provider's organisation?
    alt ACTIVE
      J-->>A: nothing to do
    else ERASED
      J-->>P: 404 USER_NOT_FOUND, no cookie
    else removed or suspended, organisation closed, capability missing, cap reached
      J-->>A: skip
    else no row
      J->>D: Serializable transaction to lock, create and accept
    end
    A-->>P: session cookie
  end
```

The transaction is Serializable, retried on a conflict, so that two joins cannot both take the last capped place. It locks the `User` row first, so an account erased during its own callback is refused. It claims a pending, unexpired invitation by compare-and-set, creates the membership and the persona's profile, writes `INVITE_ACCEPTED` or `MEMBER_ADDED`, and queues a `member.added` webhook. A concurrent login that already joined is treated as done. Any other error fails the callback before the cookie is set, so nobody is signed in without the membership the sign-in should have created.

| Skip                            | When                                                                                                                        | Trace              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `PROVIDER_WITHOUT_ORGANIZATION` | The provider names no organisation                                                                                          | `SSO` system event |
| `ORGANIZATION_NOT_FOUND`        | It names a missing one                                                                                                      | `SSO` system event |
| `ORGANIZATION_INACTIVE`         | Suspended or deactivated                                                                                                    | `SSO` system event |
| `MEMBERSHIP_NOT_ACTIVE`         | A removed, suspended or old `PENDING` row exists, so SSO never undoes an operator's decision                                | None               |
| `ROLE_NOT_SUPPORTED`            | The persona needs a capability the organisation lacks, so a host-only one gives no default join. An invitation stays unused | `SSO` system event |
| `SEAT_CAP_REACHED`              | The organisation is pending verification and already has 5 active members (`UNVERIFIED_ORG_SEAT_CAP`)                       | `SSO` system event |

A new account that joined this way has no consent rows, so the first dashboard visit goes to `/onboarding/gate` (date of birth, 18 or over, and consent) and never to the consumer wizard. An account that finished onboarding earlier is asked by `JoinConsentGate` when the organisation opens, if it never agreed or had withdrawn before it joined; a withdrawal made since then is left alone.

Both doors stage the same bell and email in the transaction that creates the membership (`stageJoinedNoticesTx` in `lib/enterprise/joined-notice.ts`): what the person joined, and the page on which they can leave.

## Invitations sent again

An invitation is valid for 14 days unless the sender chooses otherwise (1 to 30). An organisation sends at most 30 invitation emails in any rolling 24 hours, and the invite and "Send again" routes also share [20 requests an hour](03-rate-limiting.md). Delivery, the daily limit and a sending pause are in [organisation invitations](../../email/README.md#organisation-invitations).

### Why "Send again" keeps an open link and replaces an expired one

**Decided** 22 December 2026 by the owner. **Enforced by** `issueInvitation` (`lib/enterprise/invitations.ts`), which locks the row and moves the expiry only while it is still ahead on the database clock. Neither the page nor the route before it decides. `__tests__/db/enterprise/invitation-replaced-link.db.test.ts` and `invitation-email-limit.db.test.ts` hold it on real Postgres.

A second email must never turn the first one into a dead end, and 14 days must still be a limit.

```mermaid
flowchart TB
  accTitle: Send again
  accDescr: An accepted, revoked or replaced invitation is refused. A re-send over the daily email limit writes nothing. An invitation still open keeps its link and moves its expiry. An expired one is closed and a new invitation with a new link is created.
  A{"Pending, or expired<br/>with no newer one?"}
  R["409 INVITATION_<br/>NOT_PENDING"]
  B{"30 emails used<br/>in 24 hours?"}
  L["429, nothing written"]
  C{"Pending and not yet<br/>past its expiry?"}
  K["Same link, expiry<br/>14 days out"]
  N["Old one EXPIRED,<br/>new link for 14 days"]
  A -->|"no"| R
  A -->|"yes"| B
  B -->|"yes"| L
  B -->|"no"| C
  C -->|"yes"| K
  C -->|"no"| N
```

"Send all unsent", and "Add people" or an import for the same address, keep or replace the link by the same rule. An invitation the daily cleanup has already marked `EXPIRED` can be sent again. Accepting checks the expiry inside its claim, so a request that read the old link just before it expired or was replaced is refused. The button, its message, the API (`newLink`) and the `INVITE_RESENT` audit row (`newLink`, `replacesInvitationId`) all say which of the two happened.

| Considered                                       | Why not                                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------------- |
| Always a new link                                | A second email would break the first while both are in the person's inbox         |
| Extend the old link after it expired             | The 14 days would not be a limit: a link shared long ago could become valid again |
| Refuse, and ask the manager to invite them again | The same result with more clicks                                                  |

## When a change reaches a signed-in member

BetterAuth's cookie cache is off (`session.cookieCache` in `lib/auth.ts`), so every server read of the session loads the memberships from the database, and route gates read `OrgMembership` themselves. The cost is a database read on every signed-in request. With the cache on, a demoted or removed member would keep the old memberships until the cookie refreshed.

| Change                                                              | Takes effect | Sessions                                                                                                                                     |
| ------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Role or persona change                                              | Next request | Kept, with no new sign-in                                                                                                                    |
| Removal or suspension by an operator                                | Next request | All end too, when their email is on one of the organisation's verified domains                                                               |
| Leaving                                                             | Next request | Kept                                                                                                                                         |
| Enforcement turned on, or a domain verified or added while it is on | At once      | Everyone on those domains is signed out, [except the person making the change](../../authentication/sso.md#3-enforcement-and-deprovisioning) |

People can also end their own sessions from the device list, and staff can from the back office (`lib/auth/session-revoke.ts`). Lifetimes, including the 24-hour cap on an enforced SSO sign-in, are in [lifetimes](../../authentication/architecture.md#31-lifetimes).

A failed session lookup is not read as signed out. `getSession()` and `lookupSession()` report it as a failure, which answers `503 SESSION_LOOKUP_FAILED` with `Retry-After: 2`, so a database fault signs nobody out ([read path](../../authentication/architecture.md#32-session-read-path)).

## Worked example

Charlotte Anderson, `OWNER` of IIT Madras, invites Olivia Anderson as a `MANAGER` with the `LEARNER` persona. Assume Olivia's invited address is on a domain the campus identity provider covers.

| When (IST, 2027)  | What happens                       | Result                                                        |
| ----------------- | ---------------------------------- | ------------------------------------------------------------- |
| Mon 1 Feb, 09:00  | Charlotte invites her              | Link A, valid to 15 Feb 09:00                                 |
| Wed 10 Feb, 09:00 | Send again                         | Still link A, now valid to 24 Feb 09:00                       |
| Thu 25 Feb, 10:00 | Send again, after it expired       | Old row `EXPIRED`, link B valid to 11 Mar 10:00               |
| Fri 26 Feb, 09:30 | Olivia signs in through campus SSO | She joins as `MANAGER`, and the invitation is marked accepted |

## Failure modes

| What you see                                   | Likely cause                                      | What to do                                                                             |
| ---------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The SSO callback fails and there is no session | The join transaction failed                       | Read the server log. The next sign-in tries again                                      |
| Signed in through SSO, but not a member        | One of the skips above                            | Look for the `SSO` system event. A removed or suspended row writes none; check Members |
| `SSO_EMAIL_NOT_VERIFIED`                       | The identity provider did not vouch for the email | [Set up the claim](01-sso-and-authentication.md#turn-sso-on)                           |
| A promoted member still acts in the old role   | The cookie cache was turned back on               | Set `session.cookieCache.enabled` to `false`                                           |
| "Couldn't confirm your session", 503           | The session lookup failed                         | Transient. Check database health if it persists                                        |

## Where in code

- `lib/sso/jit-membership.ts`, `plugin-options.ts`, `account-claims.ts`, `account-domain.ts`, `idp-claims.ts`
- `lib/enterprise/invitations.ts`, `invitation-sends.ts`, `invitation-email.ts`, `governance.ts`
- `app/api/organizations/[orgId]/invitations/`, `app/api/organizations/invitations/accept/route.ts`
- `lib/api/organizations/membership-transitions.ts`, `lib/auth.ts` (`customSession`, `databaseHooks`)
- `lib/auth-server.ts`, `lib/auth-session-lookup.ts`, `lib/auth-guard.ts`, `lib/auth/session-lifetime.ts`

## Deprecated & Superseded Approaches

- **A per-user `sessionGeneration` counter** that told a cached cookie to refresh. Nothing reads one now that the cookie cache is off.
- **Any role as the SSO default.** The first SSO user could once become a co-owner.
- **Two-valued session reads** (`getSession(true)`, `getCachedSession`), where a failed lookup read as signed out.
- **Claim checks in `provisionUser`,** after the account and session rows were written. They run in the account hooks.
