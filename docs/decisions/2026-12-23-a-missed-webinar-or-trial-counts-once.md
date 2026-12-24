# ADR: An expert who misses a webinar or a trial gets one strike, and a free trial can be booked again

- **Status**: Accepted by the owner on 23 December 2026.
- **Date**: 2026-12-23
- **Author**: Platform engineering
- **Related**: [trials](../booking/09-trials.md), [cancellation flow](../booking/08-cancellation-flow.md)

## Context

An expert who cancelled a sold webinar or a trial got a strike, and one who did not turn up got none. A free trial the expert missed ended `COMPLETED`, which stopped the learner from booking another trial with the same expert.

## Decision

1. **One strike once the absence is confirmed**, for a webinar and for a trial, free or paid. It is one strike per session, not per buyer. A declared outage gives none.
2. **A free trial the expert missed ends `CANCELLED`.** That frees the pair. No status was added. The learner is told, and the notice opens the same expert's page and links to the other experts.
3. **A paid trial keeps its status.** Its refund is decided as before.

`applyEventHostMissTx` (`lib/booking/event-host-miss.ts`) does this in the transaction that confirms the absence, from all three doors: the window-close pass, an operator's confirm and an operator's Set outcome. A marker per session (`event-host-miss:`) makes a repeat change nothing.

## Consequences

- Until the absence is confirmed the free trial stays `SCHEDULED`, so the pair stays blocked: up to 48 hours, or until an operator decides a verdict on weak evidence. The auto-complete pass waits for it (`NO_OPEN_TRIAL_VERDICT`).
- Nobody gets "Continue with {expert}" for a trial the expert missed, whichever door completes it (`stageTrialCompletedNotices`).
- A freed trial can no longer convert. A trial whose learner already subscribed stays `CONVERTED`.
- An operator who later rules that the session was held does not bring the trial or the strike back, as on a mentorship.

## Deprecated & Superseded Approaches

- **A missed free trial ended `COMPLETED`** and used up the pair's one trial.
