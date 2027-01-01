---
title: Availability contract
type: reference
audience: engineers changing a write of an expert's hours, or the hours editor
status: live
last-reviewed: 2026-12-24
---

# Availability contract

Which rules does a write of hours obey, and what happens to bookings? An expert publishes either a weekly pattern (`ScheduleType.WEEKLY`, rows in `AvailabilityWindowWeekly`) or concrete dates (`CUSTOM`, rows in `AvailabilityWindowCustom`). Only the selected type is read, so a write leaves the other table empty. How the rows then become bookable times is in [from published hours to bookable times](../booking/03-interval-math-and-calculations.md).

## The rules

The onboarding sync and the settings save check their rows against every rule in `lib/scheduling/availability-contract.ts` before they touch the database; the zone conversion checks only `ZONE`. Each refusal is the caller's fault and answers 400.

| Code       | Rule                                                                                                                           | Applies to |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| `EMPTY`    | The selected type carries at least one window. An expert with a type and no rows could not be booked, and nothing would say so | Both       |
| `RANGE`    | Weekly minutes are whole numbers from 0 to 1439, and custom instants parse                                                     | Both       |
| `ORDER`    | A same-day window starts before it ends, and an overnight one ends on the next weekday                                         | Both       |
| `DURATION` | 30 minutes to 12 hours, measured across midnight                                                                               | Both       |
| `GRID`     | Both ends on the hour or half hour. An off-grid row would offer starts that checkout refuses                                   | Both       |
| `OVERLAP`  | No two windows overlap. Back-to-back is allowed and merged on save                                                             | Both       |
| `PAST`     | A custom window that has already ended. One still running is kept                                                              | Custom     |
| `ZONE`     | A zone whose offset, today or on 1 January 1970, is not a multiple of 30 minutes (Asia/Kathmandu) cannot publish weekly hours  | Weekly     |

An off-grid row is refused and not rounded, so published hours never move without the expert seeing it. The editor snaps a typed time forward onto the half hour and says so, before the server sees it.

### Who writes hours

| Path                                                                     | Write                                                                            | After the write                                    |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | -------------------------------------------------- |
| Onboarding sync (`syncAvailabilitySlots`, and its server schema)         | Deletes both tables, creates the selected type in the onboarding transaction     | Completion score recomputed                        |
| Settings save (`PUT /api/user/experts/[id]` with `availability`)         | One Serializable transaction, below                                              | `settleAvailabilityWrite`: shrink notice and score |
| Weekly zone conversion (`POST /api/scheduling/availability/weekly/zone`) | Moves each weekly row to the profile zone, keeping local clock times and row ids | The same settlement                                |

The conversion takes only the zone saved on the profile (`409 ZONE_NOT_PROFILE_ZONE` otherwise), read again inside its transaction. No route writes a single row: the other routes under `app/api/scheduling/availability/` only read.

## A settings save

A save without the `availability` key, such as the Profile page's, never reads or writes hours. With it, the page first asks for a preview and then saves. Look for the two places a stale page or a late booking is caught.

```mermaid
sequenceDiagram
  accTitle: Saving hours from the Availability page
  accDescr: The page sends its hours with a digest of what it loaded. The route checks the digest, the type switch and the rules, returns a preview of bookings left outside, and on confirm writes in one Serializable transaction.
  participant P as Availability page
  participant A as Settings route
  participant D as Database
  P->>A: hours and digest, preview
  A->>D: recompute the digest
  A->>A: switch guard if the type changes, then the rules
  A-->>P: a refusal, or the bookings left outside
  Note over P: asks first if bookings are left outside or dates removed
  P->>A: the same hours and digest
  A->>A: the same checks
  A->>D: one Serializable transaction
  Note over A,D: guard, digest, type swap, both tables replaced
  A-->>P: saved, or 409
```

| Answer                         | When                                                           | What the page does                           |
| ------------------------------ | -------------------------------------------------------------- | -------------------------------------------- |
| `409 AVAILABILITY_CHANGED`     | The digest no longer matches, before or inside the transaction | Loads the latest hours and says so; no merge |
| `400 SCHEDULE_SWITCH_BLOCKED`  | The type changes and a booking still needs the hours           | Names the bookings                           |
| `400` with `code` and `index`  | A rule above                                                   | Names the window: date or weekday, and times |
| `409 SCHEDULE_SWITCH_CONFLICT` | Another tab changed the type after this request read it        | Asks for a reload                            |
| Success                        | The rows are replaced and the public pages purged              | Lists `uncoveredUpcoming`, if any            |

## A save from an older copy of the hours

The Availability page sends a digest: a SHA-256 of the schedule type, the profile zone and both row tables, ignoring row order and ids (`lib/scheduling/availability-digest.ts`). The owner's `GET /api/user/experts/[id]` returns it. It is computed from the stored rows and not kept as a counter, so every writer changes it without knowing it exists.

**Example.** Hannah has Tuesday 10:00 to 12:00 and 18:00 to 20:00 IST. She removes the evening in one tab. A second tab, opened before that, saves an unrelated edit. Without the digest it would put the evening back, a learner could book Tuesday 18:00, and Hannah's cancellation would cost a refund and a strike. With it the second save is refused.

**Each page saves only what it shows.** The Availability page sends its hours and no profile field, and the Profile page sends no hours, so neither can put back an older copy of the other (`parseExpertSettingsSave` in `schemas/expert-settings.ts`). A body with both writes both.

## Switching schedule type

Switching deletes every row of the old type, so it is refused while a booking still needs those hours. The check runs before the save and again inside the transaction, where the type is also compared and swapped. What blocks and what does not, and why, is in [from published hours to bookable times](../booking/03-interval-math-and-calculations.md), section 6. The settings page asks `GET /api/user/experts/[id]/can-switch-schedule` (owner only) to disable the other choice.

## Shrinking availability within a type

Narrowing or removing hours is never refused: a booked session has its own start and end, and published hours are only an offer for new bookings. Locking hours that hold a booking was rejected. The answer carries `uncoveredUpcoming`: the upcoming bookings now outside the hours, and how many of them are still awaiting payment or approval. It looks at the first 500 upcoming sessions (`lib/scheduling/uncovered-upcoming.ts`).

Before saving, the page shows **"Save these hours?"** when the new hours would newly leave a booking outside, or a weekly save would remove custom dates still ahead. It lists each booking with its time, plan and, for a one-to-one, the learner. It has no links, so the unsaved hours are not lost. After a successful save the same list offers Reschedule and "Cancel booking". Cancelling or moving stays the expert's own act.

## The hours editor

The Availability page and the onboarding wizard use one editor; only where hours are loaded from and saved to differs.

| Piece                                                                             | Role                                                                                    |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `useAvailabilityEditor`                                                           | Editing state for both types. Told the schedule's zone; knows nothing about loading     |
| `AvailabilityEditor`, `AvailabilityGrid`, `CopyDayHours` (`components/schedule/`) | The screen: type choice, weekly days or a month calendar, zone line, what blocks a save |
| Availability page                                                                 | Loads the owner read, keeps the digest, previews, saves the selected type only          |
| Wizard step (`utils/schedule/onboarding-hours.ts`)                                | On Continue passes both types' complete rows to the wizard. No digest, lock or preview  |

- **Both types keep what was typed** until the save, so switching back loses nothing. A line under the type choice says that only the chosen type is saved, and how much typed under the other will be discarded.
- **Copy to other days.** A weekly day whose rows are all valid offers "Copy". It names how many days will be replaced and copies only on confirm. An overnight window is copied onto its start day; an overlap it then causes blocks the save.
- **Week calendar.** The Availability page alone draws the weekly rows over all 24 hours (`WeekCalendar`), from the same editor state. A mouse drag on a day adds a snapped range, joined to the rows it overlaps or touches up to 12 hours and refused otherwise; touch only scrolls and opens rows. An overnight row is drawn on both days. It can be hidden, which the device remembers.
- **Booked times.** The calendar marks the expert's confirmed sessions of the next seven days, co-hosted ones included (`lib/data/expert-booked-times.ts`). If that read fails, the page says so and the hours stay editable.
- **Day switch.** Switching a weekly day off removes its rows from the editor; switching it on again brings them back until the hours are reloaded.
- **Every control has its own accessible name,** and colours are theme tokens only, because the dark onboarding shell sets token values instead of a `.dark` class (`__tests__/schedule/availability-editor-theme.test.ts`).
- **Snapping.** A custom date snaps with the offset of its own date, which is what the save uses. Weekly hours snap on the save probe date, 1 January 1970, in the editor and the save alike.

### The schedule's zone

The whole editor is typed and shown in one zone, whichever type is selected. Stored instants never change because of it.

| Where             | The schedule's zone                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| Availability page | The zone the stored weekly rows carry; with none, the account's (`User.timezone`), else the device's |
| Wizard            | The account's zone when it has one, else the device's: the zone the sync will stamp on weekly rows   |

The Review step, the custom calendar, "today" and the dates named in a refusal follow that zone, and calendar cells are computed in UTC so the device never moves them. Each type names its zone, and an alert appears when the device is elsewhere.

**Example.** Hannah's account is Asia/Kolkata and her laptop is in America/Los_Angeles. Weekly Tuesday 10:00 to 12:00 shows as 10:00 to 12:00, and a time she types on a custom date is Kolkata time.

One case changes zone across a save: weekly rows kept in an older zone than the account's. Dates typed after switching to Custom are typed in the old zone, and once saved they show in the account's zone at the same moments. The editor says so before the save.

## When a custom window ends

A weekly window never expires. A custom window has ended when `endsAt <= now`, an instant comparison with no zone (`lib/scheduling/past-windows.ts`). Nothing deletes the row; the next save of hours does.

| Reader                                  | An ended custom row                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------- |
| Grid, allocator, checkout               | Never offered or booked, because reads are bounded by time                          |
| Profile reads and the editor            | Left out, so it is neither shown nor sent back                                      |
| Completion score and the Home checklist | Not counted                                                                         |
| Availability digest                     | Counted, so the page load and the save compare the same rows                        |
| Settings save                           | A stored, ended window in the payload is dropped; a new past window is still `PAST` |

So a page opened before a date ended still saves. If that drops every submitted date, the save is refused `EMPTY`. The calendar will not add a day that is already over, and a custom schedule with no date ahead says so.

The score that counts these hours is described in [onboarding](./01-system-reference.md), section 8.

## Where in code

- Rules: `lib/scheduling/availability-contract.ts`, digest `availability-digest.ts`, ended windows `past-windows.ts`, shrink notice `uncovered-upcoming.ts`
- Writers: `app/api/user/experts/[id]/route.ts`, `utils/onboarding-server.ts`, `app/api/scheduling/availability/weekly/zone/route.ts`
- Editor: `hooks/scheduling/use-availability-editor.ts`, `components/schedule/`, `utils/schedule/{formatting,editor-slots,onboarding-hours}.ts`
- Tests: `__tests__/scheduling/availability-contract.test.ts`, `active-appointments-guard.test.ts`, `past-windows.test.ts`, `__tests__/schedule/`

## Deprecated & Superseded Approaches

- Per-row `POST`, `PUT`, `PATCH` and `DELETE` routes, which skipped the digest, the empty-set refusal and the booking preview.
- A second schedule form used only by onboarding.
- Weekly hours and custom dates typed in the device's zone, and the Review step printing UTC with no zone named.
- Ended custom rows returned by profile reads and counted as availability.
- Emptying the other type's rows the moment the type was switched.
