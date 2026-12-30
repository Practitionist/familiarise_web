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

The one build is served twice, because the platform launches without a GST registration and organisation billing needs one:

| Run          | Folder           | `PLATFORM_GSTIN`                          | What it covers                                            |
| ------------ | ---------------- | ----------------------------------------- | --------------------------------------------------------- |
| Unregistered | `local/`         | Not set, so no GST is charged             | Learners, experts and staff                               |
| Registered   | `organisations/` | A made-up number, so prices carry 18% GST | Organisations that pay, and what their members pay on top |

Both runs use the same database, one after the other. `E2E_GST_REGISTERED=true` selects the second (`playwright.config.ts`).

The browser may only reach `localhost`; any other request is aborted (`tests/e2e/support/test.ts`). The run refuses to start when a database or Redis variable names another machine, or when the database is not called `ci` (`assertLocalTargets` in `tests/e2e/support/local-env.ts`, tested in `__tests__/e2e/local-guard.test.ts`).

Every journey comes from one address, so the fixture clears the rate limits' counters before each of them. Within a journey the limits apply as they do for a real visitor.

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
| `sign-in-with-a-work-account.spec.ts`       | An owner proves a domain and adds the organisation's sign-in service, an admin approves it, and a colleague joins through it.      | One onboarded account with that service's link only, and a learner membership.                                |
| `accessibility-check.spec.ts`               | Reads a small page of its own with pale and with readable text.                                                                    | Nothing: it tests the check itself.                                                                           |
| `public-pages-are-accessible.spec.ts`       | Opens the password reset pages and Explore.                                                                                        | Nothing: axe reads the page.                                                                                  |
| `support-case-answered.spec.ts`             | Opens a support case; staff reply; reads the answer.                                                                               | The case, its two messages and its assignee.                                                                  |
| `back-office-access.spec.ts`                | Staff open the back office; others are refused.                                                                                    | The learner is not an operator; a session only after the code.                                                |

### Journeys that move money

Each one reads the double-entry ledger too (`support/ledger.ts`), and compares every account the journal touched, so an unbalanced or misplaced line fails it. The figures are the ones the screen must show.

| Spec                                   | What the person does                                                                                                             | What is read in Postgres                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `buy-and-leave-a-class-seat.spec.ts`   | Pays ₹2,000 for a class of four sessions whose first is 12 hours away, then leaves: ₹250 of that one and ₹1,500 of the rest.     | The seat `CONFIRMED`, then `REFUNDED`; one refund of ₹1,750; the expert keeps ₹200.                            |
| `cancel-a-mentorship-part-way.spec.ts` | Pays ₹4,000 for four sessions; the expert places the first; once it was held, the learner stops and gets ₹3,000 back.            | The plan `APPROVED`, then `CANCELLED`; one refund of ₹3,000; the expert keeps ₹800.                            |
| `host-cancels-a-webinar.spec.ts`       | Pays ₹800, can no longer leave 12 hours before; then the expert cancels.                                                         | The event `CANCELLED` and the seat `REFUNDED`; ₹800 back; nothing owed to the expert.                          |
| `pay-for-an-approved-request.spec.ts`  | Asks for a ₹1,000 session, and pays from the bookings page once the expert has said yes.                                         | No payment until the yes, then one order; `APPROVED` once it is paid.                                          |
| `add-money-to-the-wallet.spec.ts`      | An owner starts a ₹5,000 payment into the wallet and closes the page; later the wallet holds ₹5,000.                             | The top-up `PENDING`, then `CONFIRMED` by the webhook alone; the stored balance and the ledger agree.          |
| `book-on-the-wallet.spec.ts`           | A member books a ₹1,180 session on the organisation's wallet; the owner sees it go from ₹5,000 to ₹3,820; cancelling returns it. | One payment with one `WALLET` leg and no gateway; the same balance in the account and the ledger at each step. |
| `pay-for-an-extra-session.spec.ts`     | A member's ₹2,360 session goes past the ₹1,360 the program covers. They read ₹1,118 before they book, and pay it after.          | The charge `PENDING`, then `CHARGED`, on a payment of its own; the organisation still owes ₹1,360.             |
| `pay-an-invoice.spec.ts`               | An owner pays an ₹11,800 invoice online, and it reads "Paid" at once.                                                            | The invoice `PAID` with its receipt; nothing is owed any more.                                                 |

A run cannot wait for a session to take place. `cancel-a-mentorship-part-way.spec.ts` writes what the hourly check leaves of a session that was held, and everything around it is done on the screens.

## Paying

The app runs unchanged and believes it speaks to Razorpay. `razorpay-to-stand-in.mjs`, loaded before the server starts, sends every call for `api.razorpay.com` to the stand-in, and the browser gets a small sheet in place of Razorpay's script.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as App
    participant S as Razorpay stand-in
    B->>A: Pay ₹X
    A->>S: Create the order
    S-->>A: order_…
    A-->>B: The sheet shows the order and its amount
    Note over B: The buyer presses "Pay now", or the page closes first
    B->>S: The order is paid
    S->>A: Signed payment.captured webhook
    A->>A: Confirm the payment and the booking
    B->>A: Cancel the booking
    A->>S: Refund, with an idempotency key
```

The sheet has one button, "Pay now". It pays the order and hands the page what Razorpay's sheet would: the order, the payment and a signature made with the run's made-up secret. The app checks that signature and asks the stand-in about the payment, as it would ask Razorpay. A journey that closes the page instead calls `payOrder`, and then only the webhook speaks.

The stand-in refuses an unknown id, a currency other than INR and a refund above the captured amount, and it answers a repeated idempotency key with the refund it already made. It proves our side of the exchange only. That Razorpay itself behaves this way is checked with a test payment on the deploy preview.

## Signing in with a work account

The app believes that the organisation's sign-in service is at `login.e2e.example.invalid`. `identity-provider-to-stand-in.mjs`, loaded before the server starts, sends the server's calls for that host to `identity-provider.ts` and answers its DNS questions: a public address, so the guard against private hosts runs, and the TXT records that a journey published with `publishTxt`. `support/test.ts` does the same for the browser. The stand-in knows one person, who is signed in there already. Like Okta, it says that an email is verified on `/userinfo` only. Real providers are tried by hand, with [the connection guide](../enterprise/20-iam-and-security/06-connect-okta-or-entra.md#test-it).

## Running them

In CI, the `Browser journeys` job of `.github/workflows/ci.yaml` runs them on every code change. It reads no secret and is not a required check, so a red journey does not block a merge. Read it before you merge anyway.

On your machine, with Docker running:

```bash
scripts/dev/e2e-local.sh
scripts/dev/e2e-local.sh sign-in.spec.ts --headed
```

A spec named this way runs in whichever of the two runs has it, and the other run passes with no tests, so check the count when you type a name.

The script starts its own Postgres and Redis, builds the app and removes the containers afterwards. It overwrites this checkout's `.next` directory, and only one run fits on a machine at a time (ports 3100, 8079, 8081 and 8082). Because it builds the app, the owner or CI runs it, not an agent. `playwright test --list` needs none of this, but it too refuses a shell whose database or Redis variables name another machine.

When a journey fails in CI, the job log prints the page as the journey last saw it, and the `browser-journeys` artifact holds the trace. Open it with `npx playwright show-trace <trace.zip>`.

## Layout

```text
playwright.config.ts
tests/e2e/
├── local/          journeys before GST registration (*.spec.ts)
├── organisations/  journeys that need it: organisation billing (*.spec.ts)
├── screens/        one helper per screen; selectors live only here
└── support/        environment and guard, fixture, database and ledger, Redis, Razorpay and identity provider stand-ins, the shared `test`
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

## Accessibility

`expectAccessible(page)` (`support/accessibility.ts`) runs [axe](https://github.com/dequelabs/axe-core) on the page, against WCAG 2.2 A and AA, once its entrance animations have ended: text that is still fading in has no contrast to judge. The public pages also ask for reduced motion and wait for their results, because a skeleton has nothing to read. `accessibility-check.spec.ts` proves that the check waits and still finds text that is too light. The sign-in, sign-up, verification, onboarding and gate steps call it inside their journeys, so it also reads an error state and the second onboarding step. It runs here and not in jsdom, which has no colours to measure. Axe finds missing names, poor contrast and broken structure. It does not find a confusing order or an unhelpful message.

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
