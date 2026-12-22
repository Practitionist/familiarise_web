# Handoff: QA of parallel mentorships and classes

Written 2026-12-22. Browser tests ran on the dev site; code was read at `ecd23eb93`. The new findings were re-checked by reading the code at `69b6c2779`, and none of them is fixed there.

## Goal

Find out whether an expert can run several mentorships and classes at once, and whether manual, auto and requested scheduling stay correct when the expert has about 20 open times but owes about 30 sessions. Cover conflicts, time zones, several learners and a co-host. Put correctness before UI polish, and do not repeat what the existing tracker (#3645) already covers.

## What is done

**Test setup:** one expert with 10 open hours a week, two classes (one co-hosted), two paid mentorships (3 sessions a week for 2 weeks), one requested consultation, and learners in India, New York and Tokyo. Both mentorships were paid with a Razorpay test card.

**Answer:** parallel offerings work. A database check found 0 overlaps across the expert's 35 sessions and the co-host's 13.

**Passed in the browser**

- Manual scheduling refuses a taken hour, even with "Place outside my hours" on, and a second session on the same day.
- Mentorship auto-schedule places valid times. When short, it placed 2 of 3 and said so.
- A requested booking holds its hour, is re-checked at approval, and reaches the learner's "Pay now".
- A mentorship sale is refused when its first week has no room.
- New York and Tokyo times are correct.

**New problems** (no existing issue found by searching)

| #   | Priority | Problem                                                                                                                                                         | Where                                                                      | Evidence       |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------- |
| 1   | P2       | No screen shows the total shortage: 6 paid sessions had no time, 4 free hours were left, and Home, Requests, Appointments and Availability showed nothing wrong | Expert dashboard                                                           | Browser        |
| 2   | P2       | Appointment details counts plan weeks from the first session, not the plan's start, so sessions appear in the wrong week                                        | `lib/appointments/session-schedule.ts`, `buildScheduleModel`               | Browser        |
| 3   | P2       | "Sessions this week" counts bookings: it showed 4 when there were 8 in the next 7 days                                                                          | `components/appointments/AppointmentsShell.tsx`                            | Browser        |
| 4   | P2       | A class with an empty curriculum cannot be published, and nothing says why                                                                                      | `components/offerings/editor/OfferingEditor.tsx`, `ContentItemsEditor.tsx` | Browser        |
| 5   | P2       | A deploy during onboarding leaves a "try again" message that only a page reload can fix                                                                         | `app/form/onboarding/OnboardingWizard.tsx`                                 | Browser        |
| 6   | P2       | Auto skips the rest of an open weekly window that crosses midnight UTC                                                                                          | `lib/booking/allocation/search/find-available-slots.ts`                    | Function run   |
| 7   | P2       | Auto's choice depends on when the button is pressed; a class can move from 09:00 to 19:00 for its whole term                                                    | `lib/booking/allocation/search/recurrence.ts`                              | Function run   |
| 8   | P2       | "N of the next 8 weeks can't fit" counts the plan's own sessions as other bookings                                                                              | `hostFeasibilityWarnings` in `lib/booking/feasibility.ts`                  | Function run   |
| 9   | P3       | "Next request" can loop between the first two requests                                                                                                          | `nextRequestHref` in `lib/dashboard/requests-inbox-state.ts`               | Function run   |
| 10  | P3       | The Requests badge stays stale after times are saved                                                                                                            | `AllocateClient.tsx`                                                       | Browser        |
| 11  | P3       | "All sessions were placed" appears when 3 of 6 were, and the chosen times are not shown                                                                         | `lib/scheduling/allocationMessages.ts`, `AllocateClient.tsx`               | Browser        |
| 12  | P3       | 2-week plans are labelled "1 Month" on the expert's public page                                                                                                 | `ExpertPricing.tsx`                                                        | Browser        |
| 13  | P3       | The learner's booking drawer does not say that a session still has no time                                                                                      | Appointments drawer                                                        | Browser        |
| 14  | P3       | The checkout room check leaves out events the expert co-hosts                                                                                                   | `readFeasibilitySpans` in `lib/booking/feasibility.ts`                     | Code read only |

**Already tracked, so not new**

- Class auto-schedule fails with a co-host: #3655, with PR #3770 open.
- Auto fails for a learner who also hosts at that time: #2896. On a phone, auto is the only way to schedule, so P2 is suggested.
- A retry can schedule an extra mentorship week: partly covered by #2902 and #3715.
- The way back to a plan's next week is hard to find: #2450. The full details page now has "Schedule remaining sessions".
- The Razorpay docs recommend a test phone number that checkout refuses: #3033. `9000090000` was accepted.

## What is left

1. **Decide on the tracker.** Nothing has been posted. The proposal is one new issue, separate from #3645, for the 14 problems above, plus short comments on #2896, #2902, #3033 and #3461.
2. **Fix the problems**, starting with the P2 rows. No product code has been changed.
3. **Test what was not covered:**
   - custom-date availability, which needs a new approved expert because live bookings lock both test experts to weekly hours
   - a paid class seat, webinars, trials and a declined card
   - phone layout, emails and bell messages
   - problems 6 to 9 in the browser
4. **Check speed.** Saving times took about 9 to 14 seconds on dev. The cause was not investigated.
5. **Decide what to do with the test data.** Five `qa-r24-*` accounts and their bookings are still on familiarise-dev. One unpaid consultation link expires on 23 December at 22:41 IST.

## Key decisions

**Set by the owner**

- No pull request for this work without asking first.
- Correctness first; UI suggestions come last.
- Prefer typed Prisma queries; use raw SQL only when a typed query cannot do the job or is too slow.

**Made during the work**

- Findings already in #3645 or its child issues are not reported again.
- Two suspected bugs were dropped after checking. The checkout notice does count sold sessions that have no time yet, and the normal buying route does ask for a start date.
- Recommended first product change: a weekly "sessions owed against free hours" figure for the expert, then a "Schedule all" preview that places waiting requests by earliest deadline.
- This repository is public, so test passwords and personal details are left out of this file. The detailed notes and screenshots are only on the tester's machine, in the git-ignored `temp/qa-parallel-2026-12-22/`.
