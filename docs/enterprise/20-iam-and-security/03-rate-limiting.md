---
title: Organisation rate limits
type: reference
audience: engineers changing an organisation or invitation route
status: live
last-reviewed: 2026-12-24
---

# Organisation rate limits

Which organisation and invitation actions are throttled, on what key, and what happens when Redis is down. The sign-in and account budgets, and how to add a limit, are in [rate limiting and abuse](../../authentication/rate-limiting-and-abuse.md).

## Three layers

Every limiter counts in Upstash Redis. Look for where each kind of request is counted; none is counted twice.

```mermaid
flowchart TB
  accTitle: Rate limit layers
  accDescr: Better Auth paths are limited by Better Auth's own limiter. Other requests may be limited at the edge by middleware and then inside the route handler. Every layer lets the request through when Redis fails.
  REQ["Request"]
  AUTH{"A Better Auth<br/>path?"}
  BA["Better Auth limiter"]
  EDGE["Edge rule in<br/>middleware.ts"]
  H["applyRateLimit<br/>in the handler"]
  NO["429"]
  OK["Route runs"]
  REQ --> AUTH
  AUTH -->|"yes"| BA
  AUTH -->|"no"| EDGE
  BA -->|"over"| NO
  BA -->|"under, or Redis down"| OK
  EDGE -->|"over"| NO
  EDGE -->|"under, no rule, or Redis down"| H
  H -->|"over"| NO
  H -->|"under, no call, or Redis down"| OK
```

`/api/auth/sso/domain-check` is an application route, so it takes the edge branch. The edge is used where the key is in the URL or is the address, and the handler where the key needs the resolved organisation or person.

## The limits

| Action                                                             | Layer       | Budget                      | Key                   |
| ------------------------------------------------------------------ | ----------- | --------------------------- | --------------------- |
| SSO domain check, `GET /api/auth/sso/domain-check`                 | Edge        | 1000 an hour                | Client IP             |
| Accept an invitation, `POST /api/organizations/invitations/accept` | Edge        | 60 an hour                  | Client IP             |
| Wallet top-up, `POST …/billing-account/wallet/top-ups`             | Edge        | 20 an hour                  | `org:<orgId>`         |
| Invitation preview, `GET /api/invitations/preview`                 | Handler     | 30 a minute                 | Client IP             |
| Invite, and "Send again"                                           | Handler     | 20 an hour, shared          | The organisation id   |
| Create, edit, rotate-secret and redeliver on webhooks              | Handler     | 5 a minute, shared          | `org:<orgId>`         |
| Request a data export                                              | Handler     | 1 in 24 hours for each kind | `org:<orgId>:<kind>`  |
| Allocate times for a member's booking                              | Handler     | 10 a minute                 | The acting user       |
| Pay an invoice or download its PDF                                 | Handler     | 10 a minute                 | The acting membership |
| Confirm a wallet top-up                                            | Handler     | 5 a minute                  | The acting user       |
| SSO sign-in, `/sign-in/sso` and `/sso/callback/*`                  | Better Auth | 300 and 1000 per 15 minutes | Client IP and path    |

The SSO and invitation budgets are wide because a whole office sits behind one address, and enforce-on signs all of it out at once. Invitation accept has no per-invitation budget: the token is in the body, which the edge does not read.

Each action has its own window, sized to its threat, instead of one shared budget that a single busy office could use up for everyone.

A second bound is not a limiter. Each organisation sends at most 30 invitation emails in a rolling 24 hours (`ORG_INVITATION_DAILY_EMAILS`), which is what bounds bulk import and "Send all unsent" ([details](../../email/README.md#organisation-invitations)).

Two platform limits guard sessions: a person's device list takes 60 requests per 15 minutes per user (and 120 per address at the edge), and staff reading or revoking a user's sessions take 120 per 15 minutes per operator.

## When a limiter refuses, or Redis fails

A refusal from `applyRateLimit`, at the edge or in a handler, is `429` with `code: "RATE_LIMITED"`, `retryAfterSeconds`, the rule's `scope` when it has one, and the `Retry-After` and `X-RateLimit-Remaining` headers. Better Auth's refusal gets `Retry-After` copied from its own header.

Every layer **fails open**. A Redis error, or no answer within 500 ms, lets the request through and sends a throttled Sentry event. A Redis outage must not stop people signing in or working.

## Loopback bypass

Outside production, `::1`, `127.0.0.1` and an unknown address may skip an edge rule, so that local browser runs are not throttled. Each rule opts in with `skipLocalhost`: every rule does except the public ones (search, eligibility, availability, newsletter). Keep a rule's value when you edit it. In production `isBypassableIp` is always false, so a proxy that strips headers cannot switch a limiter off. Better Auth's store skips loopback outside production too.

## Rules when you add one

- **Do not throttle a provider's webhook.** A 429 is not a deferral: Stream gives each delivery fifteen seconds in all and then drops the event for good. Razorpay and Stream deliveries are gated by their signatures.
- **Do not key on a value that tenants share.** One company behind one address would be throttled as one person.
- **An edge rule with no `key` counts by client address,** and a `key` that returns `null` leaves that request with no edge limit.
- **Never put a plain email address in a Redis key.** Hash it first.
- **A limit on an unauthenticated path runs before the session check,** or it never slows a guesser.
- **A rate limit is not idempotency.** A retried wallet top-up with the same `clientIdempotencyKey` still spends budget; the key is what stops a second charge.
- **Organisation reads carry no limiter.** They are gated by `requireOrgAccess`; a fetch loop is fixed in the client. Resubmitting verification and recording a consent withdrawal request carry none either: each is a gated state change.
- **Copy the exact key when a route joins an existing limiter,** and give a new limiter its own `rl:` prefix. Test that the call over the budget answers 429.

## Where in code

- `middleware.ts` (`RATE_LIMIT_RULES`), `lib/rate-limit.ts` (`makeLimiter`, `applyRateLimit`, `isBypassableIp`)
- `lib/auth/rate-limit.ts` (Better Auth rules and store)
- The `applyRateLimit(` calls under `app/api/organizations/`

## Deprecated & Superseded Approaches

- **Edge rules for Better Auth paths.** They named paths Better Auth does not serve, such as `/api/auth/forget-password`, and counted the real ones twice.
- **A policy table** (`RATE_POLICIES`, `limiterFor`). Every limiter is a `makeLimiter` call.
- **Link-based email verification limits.** The six-digit code replaced the link.
