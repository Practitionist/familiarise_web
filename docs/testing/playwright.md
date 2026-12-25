---
type: how-to
---

# Browser journeys (Playwright)

A browser journey drives the built app the way a person does, then reads the row in Postgres to check that the screen told the truth. There are few of them on purpose: they cover what only a browser can show, which is that the pages, the routes, the session and the database work together.

## What runs

| Piece    | What it is                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------- |
| App      | A production build served by `next start` on `http://localhost:3100`.                                                |
| Data     | A throwaway Postgres 17 built from the migration history, with the small fixture in `tests/e2e/support/seed.ts`.     |
| Redis    | A throwaway Redis, spoken to through `tests/e2e/support/redis-rest.ts`, which answers the Upstash REST API.          |
| Razorpay | A stand-in on this machine, `tests/e2e/support/razorpay.ts`, with made-up keys. See [Paying](#paying).               |
| Vendors  | All others off. No Stream, Resend, Novu, Supabase, Turnstile or Sentry key is set, and storage points at `.invalid`. |

The browser may only reach `localhost`; any other request is aborted (`tests/e2e/support/test.ts`). The run refuses to start when a database or Redis variable names another machine, or when the database is not called `ci` (`assertLocalTargets` in `tests/e2e/support/local-env.ts`, tested in `__tests__/e2e/local-guard.test.ts`).

## The journeys

| Spec                                        | What the person does                                                                                                               | What is read in Postgres                                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `sign-in.spec.ts`                           | Types a wrong password, then the right one.                                                                                        | No session after the first, one after the second.                                                             |
| `book-a-session.spec.ts`                    | Explores, opens an expert, picks a time, signs in, sees the total.                                                                 | No consultation of that plan and no new payment exists yet.                                                   |
| `pay-and-cancel.spec.ts`                    | Pays for a session and closes the page; later cancels it for a full refund.                                                        | `PENDING`, then `SUCCEEDED` and booked by the webhook alone; one full refund, and nothing owed to the expert. |
| `cancel-a-free-booking.spec.ts`             | Books a free session, cancels it, then the expert looks.                                                                           | `CANCELLED` by the learner, no refund. Both dashboards list it so.                                            |
| `reschedule-a-booking.spec.ts`              | Books a free session, then moves it to Saturday 9:00 pm.                                                                           | One request, accepted by itself, and one session at the new time.                                             |
| `change-weekly-hours.spec.ts`               | An expert moves Monday and removes Wednesday; a learner sees only the new hours. Then the expert adds Friday night, 10 pm to 2 am. | Monday, 15:00 to 17:00, alone; then Friday, 22:00 to 02:00 too.                                               |
| `decide-on-requests.spec.ts`                | A learner asks for two sessions; the expert approves one and declines the other.                                                   | One booked, one released, nothing charged.                                                                    |
| `sign-up-and-onboard.spec.ts`               | Signs up; a verified newcomer onboards as a learner.                                                                               | A waiting code and no session; then the learner profile and dates.                                            |
| `book-a-free-trial.spec.ts`                 | Books a mentorship's free trial and returns to the profile.                                                                        | One `SCHEDULED` trial at zero price, with no payment.                                                         |
| `turn-a-notification-off.spec.ts`           | Turns one notification off and signs in again elsewhere.                                                                           | That one preference is off and the rest are on.                                                               |
| `edit-the-public-profile.spec.ts`           | An expert rewrites their headline and summary; a visitor reads.                                                                    | The new words, and the expert still `VERIFIED`.                                                               |
| `take-and-leave-a-webinar-seat.spec.ts`     | Takes a free webinar seat, finds it and leaves it.                                                                                 | The seat `CONFIRMED`, then `CANCELLED`, with no refund.                                                       |
| `join-a-free-class.spec.ts`                 | Takes a free class seat and finds its sessions.                                                                                    | A confirmed seat for every session, on a zero-amount payment.                                                 |
| `accept-an-organisation-invitation.spec.ts` | An owner invites a person, who signs in and accepts.                                                                               | An `ACTIVE` membership and an `ACCEPTED` invitation.                                                          |
| `support-case-answered.spec.ts`             | Opens a support case; staff reply; reads the answer.                                                                               | The case, its two messages and its assignee.                                                                  |
| `back-office-access.spec.ts`                | Staff open the back office; others are refused.                                                                                    | The learner is not an operator; a session only after the code.                                                |

## Paying

The app runs unchanged and believes it speaks to Razorpay. `razorpay-to-stand-in.mjs`, loaded before the server starts, sends every call for `api.razorpay.com` to the stand-in, and the browser gets a small sheet in place of Razorpay's script.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as App
    participant S as Razorpay stand-in
    B->>A: Pay with Razorpay
    A->>S: Create the order
    S-->>A: order_…
    A-->>B: The sheet shows the order and its amount
    Note over B: The page closes
    B->>S: The journey pays the order
    S->>A: Signed payment.captured webhook
    A->>A: Confirm the payment and the booking
    B->>A: Cancel the booking
    A->>S: Refund, with an idempotency key
```

The stand-in refuses an unknown id, a currency other than INR and a refund above the captured amount, and it answers a repeated idempotency key with the refund it already made. It proves our side of the exchange only. That Razorpay itself behaves this way is checked with a test payment on the deploy preview.

## Running them

In CI, the `Browser journeys` job of `.github/workflows/ci.yaml` runs them on every code change. It reads no secret and is not a required check, so a red journey does not block a merge. Read it before you merge anyway.

On your machine, with Docker running:

```bash
scripts/dev/e2e-local.sh
scripts/dev/e2e-local.sh sign-in.spec.ts --headed
```

The script starts its own Postgres and Redis, builds the app and removes the containers afterwards. It overwrites this checkout's `.next` directory, and only one run fits on a machine at a time (ports 3100, 8079 and 8081). Because it builds the app, the owner or CI runs it, not an agent. `playwright test --list` needs none of this, but it too refuses a shell whose database or Redis variables name another machine.

When a journey fails in CI, the job log prints the page as the journey last saw it, and the `browser-journeys` artifact holds the trace. Open it with `npx playwright show-trace <trace.zip>`.

## Layout

```text
playwright.config.ts
tests/e2e/
├── local/      journeys that write data (*.spec.ts)
├── screens/    one helper per screen; selectors live only here
└── support/    environment and guard, fixture, database, Redis and Razorpay stand-ins, the shared `test`
```

A new journey takes its people from `support/people.ts`, drives screens only through `screens/`, and imports `test` and `expect` from `support/test.ts`.

## Surviving a redesign

A journey says what a person does and reads. It does not say how the page looks.

- Find things by role, label and visible text (`getByRole`, `getByLabel`). No CSS classes, no DOM paths, no layout, no screenshot comparison.
- Selectors live only in `screens/`. A journey never calls a locator that names a control.
- When a control has no accessible name, give the page one (`aria-label`, a real heading, `article`, `section`). Do not add a test-only attribute or switch.
- **A redesign that keeps the journey** changes the screen helper only, in the same pull request as the design. The spec stays as it is.
- **A redesign that changes the journey** (a new step, a removed one, a different outcome) changes the spec first, and the pull request description says that the journey changed and why.
- A red journey is never fixed by deleting it, skipping it or loosening what it asserts.

## When a browser test is the wrong tool

A journey takes seconds, needs a build and fails for more reasons than a unit test. Use something else when one of these says it better.

| You want to check                                             | Write                                                        |
| ------------------------------------------------------------- | ------------------------------------------------------------ |
| A price, tax, refund tier or date rule                        | A unit test of the function.                                 |
| A status transition, constraint, trigger or concurrent write  | A database-tier test (`__tests__/db/**/*.db.test.ts`).       |
| What a route accepts and refuses                              | A test of the route with its schema.                         |
| What a component shows for each state                         | A component test in jsdom.                                   |
| That a control sends what the route expects                   | A contract test: the control's payload parsed by the schema. |
| A payment, a call, a chat or an email through the real vendor | A check on the deploy preview.                               |
| How a page looks, or how fast it is                           | Exploratory QA on the preview (the `qa-preview` agent).      |

Add a journey only once its flow is stable, and only when its failure would stop a person from doing something that matters.

## Deprecated & Superseded Approaches

- **Exploratory browser sessions as the only browser check.** The `qa-preview` agent still explores previews and measures performance. It does not repeat the same steps on every change, which is what these journeys do.
