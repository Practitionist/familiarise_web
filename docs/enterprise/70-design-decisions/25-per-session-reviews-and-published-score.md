---
title: A review belongs to a session, a group session counts once, and a score below five rated sessions is not published
band: 70-design-decisions
audience: sde2
status: superseded
superseded-by: 29-two-track-reputation-and-the-right-of-reply.md
last-reviewed: 2026-09-10
---

# ADR 25 — Per-session reviews and the published score

> **Superseded by [ADR 29](29-two-track-reputation-and-the-right-of-reply.md).** The anchor
> question this ADR answers was settled the other way, and the single blended score it
> describes has been split in two. What survives unchanged is the separation between the
> public review and the private per-call CSAT, and the principle of suppressing a score
> below a minimum sample. Read ADR 29 for the model that is in the schema; this document is
> kept for the reasoning behind those two surviving parts and as the record of a decision
> that was reversed.

## Superseded in part by #1268

The central claim below — that a review belongs to a session rather than to a relationship — was overturned by #1268. `ExpertReview`'s unique constraint reverted to `@@unique([expertProfileId, learnerProfileId])`: one editable review per expert per learner, exactly the relationship-scoped shape this ADR argued against. `appointmentId` is retained on the model, but only as provenance that records which session prompted or most recently updated the review; it is no longer the row's subject. A new `isAnonymous` boolean lets the reviewer hide their identity. `lib/data/review-privacy.ts` runs on every public read and, **for rows carrying that flag**, nulls four things: the nested `learnerProfile`, and the three top-level scalars Prisma returns whether or not the relation was included — `learnerProfileId`, `appointmentId` and `ratingUnitId`. All three are join keys rather than names, which is why nulling the profile alone was not enough: `learnerProfileId` correlates an anonymous review with the same person's named one in the same feed, `appointmentId` names the reviewer to the expert who knows their own booking ids, and `ratingUnitId` is `webinar:<id>` / `class:<id>` and so narrows the author to one run's roster. Named reviews pass through untouched — the strip is opt-in, not blanket.

Two things made the per-session model wrong in practice rather than merely debatable. First, the public profile rendered an `ExpertReview` row next to the private `AppointmentFeedback` star rating for the same session, and both were five-star widgets, so a returning client saw what looked like a duplicate rating prompt and the distinction this ADR draws between them never reached the UI. Second, a mentorship-style booking can hold up to 24 sessions under one relationship, and one review per appointment meant a three-month engagement produced either silence or a single score frozen at whichever session the client happened to rate — the opposite of the "describe every session you attend" goal this decision was written to achieve.

This document is kept as written below for the reasoning it still contains — the arithmetic weighting, the publication threshold, and the CSAT/review separation are all still live — with the superseded lines annotated in place rather than deleted. Do not re-derive the per-appointment unique from the text below; the model in the schema is the one described here.

## Context

The platform has carried an `ExpertReview` model and a denormalized `ExpertProfile.rating` column since long before launch, and both were wrong in ways that only became visible once someone tried to write a review through the product rather than through a seed script.

The first problem was that nobody could. `POST /api/user/reviews` existed, was rate-limited, recomputed the expert's average and purged the public caches, and had no caller anywhere in the application. The expert profile page invited visitors to "Be the first to leave a review!" and offered nowhere to do it. Every review in every environment therefore came from `prisma/seedFiles`, which is also why nothing downstream of the review corpus had ever been exercised against real data.

The second problem was the uniqueness rule. `@@unique([expertProfileId, learnerProfileId])` allowed one review per pair of people for the lifetime of the relationship. (This is the constraint #1268 later restored — see the **Superseded in part by #1268** section above.) That is the correct rule for a directory of businesses and the wrong one for a marketplace of sessions: the client who books the same mentor every month for a year could describe the first session and never the eleven that followed, and the review that did exist was pinned to whichever session happened to be first. The model also had no link to the session at all, so "verified booking" was a claim the platform made about its own data rather than a fact the data could support. Eligibility was checked by asking whether _some_ completed booking existed between the two profiles, which is a weaker question than whether this person attended this session.

The third problem was arithmetic. `ExpertProfile.rating` was the plain mean of the review rows, and the explore sort ordered on it directly. A single five-star review from one session therefore outranked a 4.8 built from two hundred, and an expert with no reviews at all rendered as `0.0`, which reads as a bad expert rather than a new one. Group events made the same arithmetic worse in the opposite direction: a webinar with two hundred attendees could contribute two hundred rows, so one event could dominate — or destroy — the average of an expert whose one-to-one work is the actual offering.

A fourth problem sat next to it rather than inside it. `AppointmentFeedback`, the private per-appointment CSAT that feeds the organization quality signal, is also a one-to-five star rating with an optional comment. The two objects were close enough in shape that merging them would have looked like a simplification.

## Decision

**A review belongs to a session, not to a relationship.** (Superseded by #1268 — see the section above; the live constraint is `@@unique([expertProfileId, learnerProfileId])` and `appointmentId` is provenance only.) `ExpertReview` gains a nullable `appointmentId` with `onDelete: SetNull`, and the uniqueness rule becomes `@@unique([appointmentId, learnerProfileId])`. A repeat client may now review every session they attend, and each review is anchored to the thing it describes. A webinar's attendees share one `appointmentId` with distinct learner profiles, so the same constraint still caps each attendee at one review of that event. The delete behaviour is `SetNull` rather than `Cascade` because tombstoning an appointment must not silently delete published consumer reviews. The constraint is deliberately not made partial on `deletedAt`: a review removed by moderation must not free the slot for the same person to post it again.

Rows written before the column existed carry a null `appointmentId`, and Postgres treats a null key column as distinct, so those rows would fall outside the new unique entirely and the old per-pair rule would silently lapse for them. `prisma/sql/check-constraints.sql` therefore carries `consultant_review_legacy_pair_key`, a partial unique on `(expertProfileId, learnerProfileId) WHERE "appointmentId" IS NULL`, which keeps the old rule alive for exactly that band and expires with the pre-MVP reset.

Eligibility moved with the constraint. `lib/reviews.ts` exposes `listReviewableSessions` and `resolveReviewableSession`, and the same helper backs both the review card's pre-render check and the `POST`'s authorization, so there is one rule rather than two that can disagree. The request body names only the `appointmentId`; the expert and the learner are derived from it server-side, because a body that names its own `expertProfileId` is a body that can review someone the author never met. (Updated by #1268: `heldSlot` in `lib/reviews.ts` now requires attendance rather than a bare completion status. A slot counts as held when the user has a recorded `meetingSession.attendances` row for it and the call has ended — `meetingSession.endedAt` is set, or the slot's `endsAt` has passed — or when its completion status is `UNVERIFIED`, which means an offline session with no meeting session at all. `CANCELLED` and `RESCHEDULED` slots are excluded outright, and a `COMPLETED` slot the user never joined no longer qualifies on its own.) The group arms additionally require a succeeded payment by the requesting user, so a cancelled or comped registration cannot buy a review. All three failure modes — not yours, not held, not paid — return one message, because distinguishing them would leak whether an appointment exists.

**A group session contributes the mean of its attendees as a single data point.** `ExpertReview` carries a denormalized `ratingUnitId`, written at review time, formatted as `appointment:<id>` for one-to-one work, `webinar:<id>`, or `class:<id>`. `recomputeExpertRating` groups on that column, averages within each unit, and then averages the units. The individual review cards still render in full; only the score is weighted. One two-hundred-seat webinar therefore cannot dominate an expert whose one-to-one practice is the real offering, and one bad event cannot destroy them either.

The value is denormalized rather than derived at read time because Prisma's `groupBy` can only group on the model's own scalars, and it is a string identifier rather than a session-type discriminator for a reason that is easy to get wrong. A `sessionType` enum cannot do this job. A webinar shares one `Appointment` across every attendee, but a class mints one `Appointment` per enrolment. Grouping by type alone would therefore treat every class an expert has ever run as a single bucket and collapse their entire teaching history into one data point, which is a worse distortion than the imbalance the rule exists to correct. The unit has to name the _event_, and only for webinars and classes is that something other than the appointment itself.

Legacy rows carry a null `ratingUnitId`. `groupBy` would lump all of them into one bucket and collapse an expert's whole history into a single point, so they are aggregated separately and folded back in as individual units. That fold is exact rather than an approximation, since N rows averaging X contribute exactly N·X to the sum.

**A score below five distinct rated sessions is not published.** `ExpertProfile.publishedRating` is null until `ratingUnitCount` reaches `MIN_RATED_UNITS_FOR_PUBLIC_SCORE`, defined in `lib/reviews.ts`. Public reads, the minimum-rating filter and the explore rating sort all read that column, with `nulls: "last"` on the sort, so a suppressed expert is never surfaced by a number the profile page refuses to display. The raw mean stays in the existing `rating` column as the internal and staff-facing figure.

The threshold is a code constant rather than a column or an environment variable. A per-expert column would invite tuning, which is precisely the gaming vector the threshold exists to close, and an environment variable would let a preview deployment and production disagree about a number that users can see. This is the same call already made for `MIN_COHORT` in the organization feedback summary. Five was chosen rather than the ten that Practo uses, because at launch a threshold of ten would leave almost every expert with no visible score at all, and an honest "not enough yet" is only useful if some experts clear it.

The review count is shown even when the score is suppressed. Three reviews is an honest statement; an average of three is not.

**Public reviews and private CSAT stay two separate objects.** `AppointmentFeedback` remains a private per-participant rating that feeds the organization quality aggregate and appears on no public surface, and `ExpertReview` remains a consumer review that appears on the expert's profile with the author's name and the date. They are collected by two adjacent cards on the same page, and each says plainly which it is. The FTC's rule at 16 CFR §465.1(d) makes a bare star rating a "consumer review", so a merged object would turn feedback the user believes to be private into a published one the moment anything decided to display an aggregate of it. The separation is what keeps that from being a one-line change somebody makes later without noticing.

The private card also became attendee-only. The feedback `POST` authorizes any participant, so the appointment detail page had been offering an expert a star rating on their own session, and that rating then fed the organization quality average. `AppointmentFeedback.raterRole` now records which side of the session the author was on, `PROVIDER` wins a tie, and the aggregate filters on `LEARNER` rather than excluding `PROVIDER`, so rows of unknown provenance fail closed instead of being assumed innocent.

**Everyone is asked identically, after every held session, with no gate and no incentive.** The review card is shown to every attendee of every held session. There is no "enjoying your session?" question in front of it, because the preamble to the FTC rule is explicit that soliciting only the customers you already believe are happy is not a "generalized solicitation". Nothing is offered in exchange, because Airbnb's own experiment on incentivised reviews found them _more_ negative than unincentivised ones with no revenue effect, so the incentive buys legal exposure and nothing else. The interface follows the same principle: every star is the same size with the same affordance, since making the high ones easier to press is a named dark pattern under the 2023 CCPA guidelines and is also how a rating stops being data, and a low rating is submitted without a confirmation prompt, since confirm-shaming manufactures the J-shaped distribution it pretends to measure.

## Why not the alternatives

Three other shapes were considered for the weighting problem and one for the threshold, and each lost for a concrete reason.

| Alternative                                                                | Why it was rejected                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Weight each review by seat count, or cap the contribution of any one event | Both require a policy number that has to be defended, and neither changes the outcome for the case that actually matters: an expert whose entire visible history is one large event. Collapsing the event to one point answers that case without a tunable. |
| Discriminate on a `sessionType` enum instead of a unit id                  | A webinar shares one appointment across all attendees and a class mints one per enrolment, so type alone cannot distinguish "one event" from "one enrolment". Grouping by it would collapse an expert's every class into a single data point.               |
| Compute the unit at read time instead of storing `ratingUnitId`            | Prisma's `groupBy` can only group on the model's own scalars, so the aggregate would have to load the join and group in application code on every recompute. The value is immutable once written, which is the case denormalization is for.                    |
| Set the publication threshold at ten, as Practo does                       | At current volume that suppresses effectively every expert, and a threshold nobody clears communicates nothing. Five is revisitable upward once the corpus supports it.                                                                                    |

Merging the two rating objects was also considered and rejected on the regulatory ground given above rather than on a modelling one. They would model cleanly as one table; that is exactly the trap.

## Consequences

**An expert with four sold-out webinars has no published score, however many people reviewed them.** This is the accepted cost of counting a group event once, and it is the case most likely to be raised as a bug. Four events is four rating units regardless of whether eight people or eight hundred wrote the reviews, so the profile shows the review count and the sentence "Not enough rated sessions yet to show an average". The alternative — publishing a score off four data points because the row count happens to be large — is the failure mode the whole decision exists to prevent, so the behaviour is correct and should be explained rather than patched.

**Every rating recompute must run at Serializable with retry.** The recompute is a read-then-write over rows that two concurrent reviewers both touch, so at read-committed the second write overwrites an average computed without the first review, and the published score stays wrong with nothing to show for it. The three learner-facing paths already did this; the staff moderation delete did not, and now does. That same path also never purged the public caches, so a review removed by moderation kept rendering on the landing page and in explore for up to an hour.

**There is now exactly one implementation of the rating rule.** `lib/moderation/side-effects.ts` had an inlined plain average that silently disagreed with `lib/reviews.ts` as soon as group sessions became one data point, and it never touched `publishedRating` at all. It now calls the shared helper. Any future writer that recomputes a rating by hand will reintroduce the same class of drift.

**Explore's trending sort changed meaning slightly, and became correct.** It ordered on `{ reviews: { _count: "desc" } }`, which counts soft-deleted rows because Prisma cannot filter a relation `_count` inside `orderBy`, so a review removed by moderation kept pushing its expert up the list. It now orders on the denormalized `reviewCount`, which excludes them.

**Experts gain a right of reply.** `ExpertReview` carries `replyBody`, `repliedAt` and `replyDeletedAt` as columns rather than a separate table, because there is one reply per review and every read of a review already loads its row. `replyDeletedAt` is deliberately separate from the review's own `deletedAt`, so that staff can remove an abusive reply without erasing the consumer review beneath it.

**The new columns arrive empty, and one run of an ordinary script fills them.** `publishedRating` arrives null and `ratingUnitCount` and `reviewCount` arrive zero, and null means suppressed, so until something recomputes them every expert's public score is hidden. `npm run db:recompute-ratings` (`scripts/db/recompute-consultant-ratings.ts`) walks every profile and calls the same `recomputeExpertRating` that every review mutation calls. It is deliberately not a backfill migration and does not become one: it is ordinary application code, it is idempotent and re-runnable, it touches no DDL, it accepts `--dry-run`, and nothing in the schema depends on it having run. It uses the same Serializable-with-retry wrapper as the mutation paths, so a review landing mid-run cannot lose-update the average it writes.

**The threshold is the thing to revisit first.** It is a single constant with a single meaning, so raising it once the corpus is large enough is a one-line change plus another run of that script. `ExpertProfile.ratingAggregatedAt` exists for exactly that kind of maintenance: it finds profiles whose aggregates predate their newest review without recomputing every profile to find out.

## Related

- [ADR 20 — org visibility into member sessions](20-org-visibility-into-member-sessions.md), which is why the private CSAT aggregate is metadata-only and why its cohort floor exists.
- [The feedback reference](../../feedback/README.md), for the private CSAT rail this decision keeps separate from the public review, and [the reviews reference](../../reviews/README.md), for the model that replaced the one described here.
- [Support schema reference](../../support/11-schema-and-invariants.md), for the schema additions this decision required.

---

Addendum (2026-09-14): `heldSlot` is `heldOccurrence`, `meetingSession` is `meeting`, and `SlotOfAppointment` is `AppointmentOccurrence` since #1554.
