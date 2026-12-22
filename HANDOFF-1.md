# Handoff 1: QA session on parallel mentorships and classes

Session of 2026-12-22. It covers only this session's work: hands-on testing on the dev site, code checks and competitor research. No product code was changed.

## Goal

A teammate asked for hands-on testing of an expert who runs several mentorships and classes at once. The questions were:

- Do manual, auto and requested scheduling work when the expert has about 20 open times but needs about 30?
- Do the scheduling periods of different offerings conflict, and are they shown separately or together?
- Are the scheduling page (Timings) and the Requests tab clear enough?

Correctness came before UI polish, and problems already in tracker #3645 were not to be reported again.

## What is done

### Test setup on dev

- One expert, open Monday to Friday 18:00 to 20:00 India time: 10 hours a week.
- Class A and Class B, 3 sessions a week each, 12 sessions each. Class B has a co-host who is open 19:00 to 21:00.
- Two mentorships of 6 sessions each, paid with a Razorpay test card: one learner in India, one in New York.
- One consultation with the co-host, requested by a learner in Tokyo and approved, but not paid.

### Answers

- **Parallel offerings work.** A database check found 0 overlaps across the expert's 35 sessions and the co-host's 13.
- **Manual works.** It refused a taken hour, even with "Place outside my hours" on, and a second session on the same day.
- **Auto works for mentorships.** When short, it placed 2 of 3 and said so. It failed for the co-hosted class, which is already #3655 (PR #3770, open).
- **Requested works** as far as the learner's "Pay now". A waiting request holds its hour, so nobody else can take it.
- **Periods:** each plan keeps its own weeks. All plans share the expert's hours, and the first save wins.
- **Separate or together:** the scheduling grid is per booking and names the other bookings. Appointments, Calendar view shows all types together, but only sessions that already have a time.
- **Overselling:** a mentorship sale is refused when its first week has no room. It can still sell when only later weeks are short.

### New problems

A search of GitHub issues found no existing report of these.

**P2, seen in the browser**

1. No screen shows the total shortage. Six paid sessions had no time and four free hours were left, but Home, Requests, Appointments and Availability showed nothing wrong.
2. Appointment details puts sessions in the wrong plan week, because it counts weeks from the first session. Fix in `buildScheduleModel`, `lib/appointments/session-schedule.ts`.
3. "Sessions this week" counts bookings. It showed 4 when there were 8 in the next 7 days. Fix in `components/appointments/AppointmentsShell.tsx`.
4. A class with an empty curriculum cannot be published, and nothing says why. Fix in `components/offerings/editor/`.
5. A deploy during onboarding leaves a "try again" message that only a page reload can fix. Fix in `app/form/onboarding/OnboardingWizard.tsx`.

**P2, found by running the function, not seen in the browser**

6. Auto skips the rest of an open weekly window that crosses midnight UTC. Fix in `lib/booking/allocation/search/find-available-slots.ts`.
7. Auto's choice depends on when the button is pressed. A class can move from 09:00 to 19:00 for its whole term. Fix in `lib/booking/allocation/search/recurrence.ts`.
8. The "weeks can't fit" warning counts the plan's own sessions as other bookings. Fix in `hostFeasibilityWarnings`, `lib/booking/feasibility.ts`.

**P3**

9. "Next request" can loop between the first two requests (function run).
10. The Requests badge stays stale after times are saved (browser).
11. "All sessions were placed" appears when 3 of 6 were (browser).
12. 2-week plans are labelled "1 Month" on the expert's public page (browser).
13. The learner's booking drawer does not say that a session still has no time (browser).
14. The checkout room check leaves out events the expert co-hosts (code read only).

### Also checked

- **Raw SQL:** `Prisma.sql` passes values safely; `Prisma.raw` pastes text in unescaped. The two uses of `Prisma.raw` outside tests have fixed values, so they are safe.
- **Competitors:** none of the help pages we could open describes a warning about too few hours before a sale. The MentorCruise, Acuity and Mindbody pages could not be opened, so claims about them are unconfirmed.

## What is left

1. **Tracker:** decide whether to post one new issue, separate from #3645, for the 14 problems. Also decide on short comments on #2896, #2902, #3033 and #3461. Nothing has been posted.
2. **Fixes:** none started. Begin with the P2 list. PRs #3764, #3769, #3770 and #3775 were open and touch nearby code, so check them first.
3. **Not tested:**
   - custom-date availability: live bookings lock both test experts to weekly hours, so it needs a new approved expert
   - a paid class seat, webinars, trials and a declined card
   - phone layout, emails and bell messages
   - problems 6 to 9 in the browser
4. **Speed:** saving times took about 9 to 14 seconds on dev. The cause was not looked into.
5. **Test data:** five `qa-r24-*` accounts and their bookings are still on familiarise-dev. The unpaid consultation link expires on 23 December at 22:41 IST.
6. **Branch history:** `docs/parallel-offerings-qa-handoff` includes commit `5e73da9b8`, whose message describes another session's work although its content is this session's. Removing it needs a force-push, which the owner has not approved. A squash merge would also hide it.

## Key decisions

**Set by the owner**

- No pull request for this work without asking first.
- Prefer typed Prisma queries; use raw SQL only when a typed query is not possible or not efficient.
- Subagents in this session run at high effort or above.
- A one-off script could verify the five mock accounts and approve the two experts on familiarise-dev. That approval covers nothing else.

**Made during the work**

- Two suspected bugs were dropped after checking. The checkout notice does count sold sessions that have no time yet, and the normal buying route does ask for a start date.
- Recommended first product change: show the expert "sessions owed against free hours" for each week. After that, a "Schedule all" preview that places waiting requests by earliest deadline.
- This repository is public, so passwords and personal details are left out. The full notes and screenshots are on the tester's machine only, in the git-ignored `temp/qa-parallel-2026-12-22/`.

`HANDOFF.md` on this branch is the earlier, shorter version of this handoff.
