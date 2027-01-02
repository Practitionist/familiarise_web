---
title: What a buyer sees when picking a time
type: explanation
audience: engineers changing the booking dialog, the time picker or "Notify me"
status: live
last-reviewed: 2026-12-24
---

# What a buyer sees when picking a time

What does a learner see in the "Book Now" dialog on an expert's public page, and what can each time do? The dialog uses the single-time picker in its dark theme: a month on the left, the chosen day's times on the right. No state is carried by colour alone.

**Example.** Hannah sells a ₹1,000.00 (100,000 paise) one-hour consultation, takes instant bookings and is open 10:00 to 13:00 IST on Monday 11 January 2027. Priya opens "Book Now" at 09:00 IST that day, with Asia/Kolkata as her zone.

1. The month shows a dot on 11 January, because it has a free time.
2. Charlotte has booked 11:00 to 12:00. Priya is offered 10:00 and 12:00; 10:30, 11:00 and 11:30 are not free windows.
3. "Show 3 taken times" lists 10:30, 11:00 and 11:30, each with "Notify me".
4. She picks 12:00 and "Continue to Checkout" is enabled.
5. If Grace takes 12:00 first, the next read clears the pick and says it was just taken.

## 1. Each start time

Look for what a start offers, and which starts are not listed at all.

```mermaid
flowchart TD
  accTitle: The states a buyer can meet
  accDescr: Starts that are too soon or past are not listed. A start the request door says someone holds, or that is booked inside published hours, goes to the taken list with Notify me. A wholly free start is a button. Anything else is not listed.
  T["A start on the<br/>chosen day"] --> L{"Past, or inside<br/>the lead time?"}
  L -->|yes| N["Not listed"]
  L -->|no| H{"Request door said<br/>someone holds it?"}
  H -->|yes| K["Taken list,<br/>Notify me"]
  H -->|no| F{"Wholly free window?"}
  F -->|yes| B["Button: pick it"]
  F -->|no| Q{"Booked inside<br/>published hours?"}
  Q -->|yes| K
  Q -->|no| N
```

The code names these states `free`, `contended`, `taken` and `too-soon` (`buyerTimeOptions()`, `lib/scheduling/single-session-options.ts`). The free windows are exactly those `windowsForDay()` and `isBookableWindow()` accept, so a time that is too far ahead, over a plan limit or closed by a co-host is not offered either ([hours to bookable times](./03-interval-math-and-calculations.md)). The lead is 15 minutes to book and 2 hours for a priced request (`leadMsFor()`), never restated in the picker.

- Times are grouped Morning, Afternoon and Evening on the viewer's wall clock. Each button has an `aria-label` with the full range and the state, and a polite live region announces "N free times on <date>".
- A session that crosses midnight is one option, on the day it starts.
- Zone-dependent text renders only after mount.

## 2. The month

`MonthGrid` is an ARIA grid with one tab stop: arrows move by day and week, Home and End to the week's ends, Page Up and Page Down by month. Past days and days outside the window are disabled but focusable. A day with a free time carries a dot and a ring, from the same option logic as the times pane (`monthSummary()`), so a marked day always lists one. "Today" returns to the current month.

The marks and times come from one read of the visible month (`useAvailabilityMonth`), which polls while the tab is visible. The route caps a range at 32 days, so any month fits one call. An empty day offers "Next free: <date>". When neither month has a free day for the session's length (or neither of the two weeks in the phone's day list), the pane says why: "No 2-hour time is free in November or December. A shorter session may fit, or check back later." Published windows that touch merge into one run, but a session never spans a gap.

## 3. Taken times and "Notify me"

Free times show by default. When a day has taken times, a button reads "Show 1 taken time" (then "Hide taken times") and lists each greyed with "Notify me". A time already waited on reads "Waiting" with "Withdraw". The list opens by itself when the request door refuses the pick as held, or a poll shows it taken. Waiting reserves nothing: the first to book gets the time.

A taken time that is the signed-in buyer's own (a booking, a request, an unpaid order or a session they host) reads "You are already busy then" and has no "Notify me": nobody else holds it for them to wait on. The grid read marks it `viewerBusy`, only when the caller asks about themselves, so the expert, an operator and staff see the time taken and not why.

`POST /api/scheduling/backup-interest` records it (`registerBackupInterest()`), accepts any future window and is capped at three open waits per learner (`BACKUP_INTEREST_CAP`); the refusal shows under the button. A signed-out visitor's "Notify me" stashes the time (`waitOn`), signs in and reopens the dialog on that day with the list open. Waiters hear when the time frees: a cancel, an abandoned checkout, a lapsed request or a move tells them. A booking that needs no payment capture, free or organisation-funded, marks the booker's own wait as booked.

### Why every taken time offers "Notify me"

**Decided** 13 November 2026 by the owner. **Enforced by** `SingleTimePicker` and `NotifyWhenFreeButton`.

| Considered                                                     | Why not                                            |
| -------------------------------------------------------------- | -------------------------------------------------- |
| "Notify me" only after a refusal                               | A buyer could not wait on a time they never picked |
| List only held times, with a new grid field to tell them apart | A confirmed booking frees on a cancel too          |
| Let buyers request a taken time                                | The expert would have to refuse it                 |
| Let an expert opt out of the list                              | Waiting reserves nothing                           |

**Example.** Hannah sells a ₹1,000.00 (100,000 paise) one-hour consultation. Priya picks Monday 11 January 2027 at 10:00 IST while Charlotte has booked it. Priya sees the 10:00 row under "Show 1 taken time" and taps "Notify me". Charlotte cancels, Priya gets a bell and an email, and whoever books first gets the time.

**Look again when** experts ask for a taken time to stay hidden.

## 4. The pick and the button

A pick is filled with a check. It carries the availability row it was cut from, which the checkout URL and the request body name (`lib/booking/picked-time.ts`). If a later read shows the time gone, the pick clears, the pane says "That time was just taken — pick another." ("You are already busy at that time — pick another." when it is the buyer's own) and the button disables.

`consultationCtaFor()` reads the expert's booking mode alone:

| Mode    | Button                 | What happens                                                                                                                                                                                                                                                                |
| ------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Instant | "Continue to Checkout" | Goes to checkout with the start, end and row                                                                                                                                                                                                                                |
| Request | "Request this time"    | Sends the request; the dialog reads "Request sent", "You pay only once they confirm", and re-reads the grid past the browser cache. Over the learner's own class or webinar it first reads "You already have a webinar at 5:00 pm. Ask anyway?" and the button "Ask anyway" |

The "Includes" row at checkout shows only what the expert entered or the plan states. A paused expert shows that they take no new 1:1 bookings. The request door refuses an instant-booking expert with 409 `REQUEST_NOT_OFFERED`, so a held time is never turned into an unpaid request.

### Why a held time on an instant expert is taken, not a request

**Decided** 13 November 2026 by the owner. **Enforced by** `consultationCtaFor()` and `POST /api/scheduling/request-for-approval`.

Offering a request for a contended time turned an instant booking into an unpaid request the expert then had to approve. It was rejected.

**Example.** Charlotte holds Hannah's 10:00 at checkout. Grace sees it as taken and may wait, not send a request.

**Look again when** an instant expert asks to review contended times.

"Book Now" on a plan card makes that card's plan the active one before the dialog opens, so a request and a saved intent carry it. The card and the details panel list only the plan's own "What's included".

## 5. Signing in and coming back

A guest's pick survives sign-in in session storage and is restored once, opening its plan's dialog; a time that has gone is cleared. Before leaving, the dialog also writes the pick into the page's address (`bookTimeHref`), so Back rebuilds the review. Sign-in and sign-up show the time in the visitor's zone, say it is not held and link back with "Change time" (accepting only an expert page on this site). Closing the dialog removes the time from the address.

## 6. Back from checkout when the time is gone

Checkout returns the buyer to the same plan and day with nothing picked whenever the refusal means this time can never be bought as picked (`chooseAnotherTimeHref`, `?conflict=1&plan=<planId>&day=<refused start>`). `day` opens the picker on that day with the taken list open; a time already past is ignored. `conflict=1` skips the browser cache, and the link outranks a saved intent. It works once: a guest who picks or presses "Notify me" from it signs in without those parameters, so the new pick is restored.

| Refusal                                                                                       | What happens                                                      |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `SLOT_TAKEN`, `SLOT_TOO_SOON`, `SLOT_NOT_ON_GRID`, `SLOT_TOO_FAR` (`isTerminalSlotRefusal()`) | A toast with the server's sentence, then the dialog               |
| Lock contention, a busy or serialization conflict, a failed payment                           | The buyer stays on checkout, because the same time may still work |
| Time past or inside the lead when the page loads or during the visit                          | "This time can't be booked" with "Choose another time"            |
| Grid re-ask before Pay no longer offers it                                                    | "That time is no longer available — pick another."                |

## 7. The same picker elsewhere

`SingleTimePicker` picks one time for one session wherever one is needed: this dialog, the trial step, both trial reschedules, the organisation's allocation, a webinar start, a re-time, a class make-up or session move and extra sessions. Each caller passes its own writer's purpose, so the lead is always that writer's.

- **A host** sees free and booked times and can reveal the other half hours, "Outside your hours", with a switch. A co-host's closed time is never pickable. A host moving their own event sees its sessions as free.
- **A buyer** sees only free times, with the taken ones behind the disclosure. "Notify me" is offered here only.
- **A trial** is the second step of the mentorship dialog ("Book Trial"), after a start date picked on `MonthGrid` ([trials](./09-trials.md)).

### Why one single-time picker

**Decided** 12 November 2026 by the owner. It replaced pill walls, separate trial pickers, date-time boxes and two calendars, each with its own rules for a time. Replacing only the pill wall or keeping all eight pickers was rejected, as was listing only free times for a host.

**Example.** Hannah re-times a webinar and Priya books a trial in the same component. Each sees the lead of the door it will write to.

**Look again when** a surface needs more than one time at once.

## Where in code

- `components/scheduling/{SingleTimePicker,MonthGrid}.tsx`, `lib/scheduling/{single-session-options,booking-windows,no-free-time}.ts`
- `app/explore/experts/[expertId]/components/{ConsultationPricingToggle,MentorshipTrialStep}.tsx`, `app/explore/experts/[expertId]/hooks/useChooseAnotherTime.ts`
- `components/booking/NotifyWhenFreeButton.tsx`, `lib/booking/{picked-time,booking-mode,backup-interest}.ts`

Tests: `__tests__/scheduling/single-session-options.test.ts`, `__tests__/scheduling/single-time-picker.test.tsx`, `__tests__/explore/selection-just-taken.test.tsx`, `__tests__/payments/checkout-choose-another-time.test.tsx`, `__tests__/booking/picked-time-contract.test.ts`, `__tests__/explore/expert-pricing-inclusions.test.tsx`, `__tests__/growth/notify-toggle-wrappers.test.tsx`, `__tests__/navigation/auth-picked-time.test.tsx`, `__tests__/booking-algorithm/expert-request-gate.test.ts`.

## Deprecated & Superseded Approaches

- The dialog's own calendar and slot list, the trial pickers, the class editor's date-time box and the light month calendar. `SingleTimePicker` replaced them.
- A contended time offered as a request on an instant-booking expert.
- "Notify me" only after a refusal, and an "N times already taken" line that counted past and too-soon times.
- A guest's pick kept only in the sign-in link, plans titled by their length, a sent request confirmed only by a toast, and features claimed from a plan's length.
