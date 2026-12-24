# ADR: A plan session our own problem ruined is refunded in full when the plan closes before it is made up

- **Status**: Accepted by the owner on 22 December 2026. The legal reading below is ours and waits for counsel.
- **Date**: 2026-12-22
- **Author**: Platform engineering
- **Related**: `docs/booking/08-cancellation-flow.md` ("How the amount is computed"), `docs/booking/18-state-machines.md` ("Platform incident voiding"), `docs/finance/30-refunds-disputes/01-refunds.md`

## Context

A platform problem voids a paid session of a mentorship plan as `PLATFORM_OUTAGE`. The session goes back into the plan, and a declared incident also moves the plan's end seven days later. That remedy works while the learner stays. A learner who cancelled first was paid for that session on the plan's cancellation terms, so on a plan sold with no refund they got nothing for a session we ruined. An organisation may publish such terms.

## Decision

1. **Full share, whatever the terms.** When the plan closes before the session was made up, that session is refunded at its full share of the price. The other sessions follow the plan's terms. Example: 4 sessions for ₹4,000 on a no-refund plan, one ruined; a cancel refunds ₹1,000.
2. **One rule for "made up".** The plan makes an outage up last: an unplaced session first, then the placed one that really runs last, whatever notice the learner moved it with. Every other session keeps its own notice. The ruined sessions still owed are `min(outage voids not refunded by name, sessions still undelivered)`.
3. **The same figure everywhere.** The quote shown before the cancel is the refund, and the dialog, the cancellation email, the bell and the receipt name the session. A payment of less than the whole refund (a hand refund in parts, a balance or a dispute that left less) never says the session came back in full.
4. **The payer's own rail.** An organisation's payment goes back to the organisation. Referral credit cannot be split, so an operator returns that session's credit. The expert's earning and the ledger reverse the same share.

5. **Also when it is found late.** An outage named only after the learner cancelled pays what the cancel left of the session's full share: the cancel stores its quote, and the same quote is asked again with the outage known. Example: 4 sessions for ₹6,000 with no refund, one cut short, one held; the cancel pays ₹0 and the outage found later ₹1,500. Money refunded by hand in between is an advance on it: with ₹500 already given, the outage pays ₹1,000.
6. **Support's removal counts as the ruined session only by name.** Support may already have taken one session off the plan and refunded its ₹1,500. If the support case names the ruined session, that was its refund, and the learner gets ₹1,500 in all. If it names another session or none, the ruined one is still owed, and the learner gets ₹3,000 of the ₹4,500 not delivered.
7. **A class make-up of a ruined session refunds in full until it starts.** On an ₹8,000 class of eight sessions, two held, a leave an hour before that make-up refunds ₹6,000, not ₹5,000.

## Why this rule and not another

- **It cannot pay twice.** It re-prices sessions the quote already counts as undelivered and never adds one, so the refund is at most the undelivered share. Cash an incident already paid for the session takes that session off the plan, and a session support refunded by name is not owed again. The refund for an outage found late is a difference between two quotes of the same undelivered sessions.
- **A link from the void to its replacement** does not exist: a returned session joins the plan's pool, and the next session placed carries no mark of which one it replaces. Adding one needs a schema change and a rule for every door that places a session.
- **Counting sessions held after the outage as replacements** would take the money away from a learner who simply went on with the sessions already bought.

## How the ways a plan closes compare

| Close                                                            | Before                                                                             | Now                                               |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------- |
| Learner or paying organisation cancels                           | The plan's terms                                                                   | The ruined session in full, the rest on the terms |
| Expert, operator or expert's organisation cancels; a ban         | Every undelivered session in full                                                  | The same                                          |
| Plan end, and a payment dispute lost (which ends the plan)       | Every undelivered session in full, less what the bank or a refund already returned | The same                                          |
| Outage found after the plan closed, on a session counted as held | The session's share in cash                                                        | The same                                          |

## Research

- Tutopiya's terms: when a tutor's technical or connectivity issue prevents a session, "no deduction will be made from the End User's package" (https://www.tutopiya.com/tools/terms-of-service). Filo gives a replacement or compensatory session when its own technical problem disrupts a lesson, and pays no cash for unused sessions under its standard policy, except where the law requires it (https://askfilo.com/cancellation-policies). Both return the session, as we do while the plan runs; neither text says what happens to it when the learner leaves.
- A Delhi district consumer commission ordered a coaching institute to refund ₹1,00,132 of ₹1,16,820 after its classes stopped and moved online without the student's consent, although the institute relied on a no-refund policy (reported 29 August 2023: https://livelaw.in/consumer-cases/lumpsum-fee-in-advance-exploits-students-central-delhi-consumer-commission-orders-delhi-academy-of-medical-science-to-refund-1-lakh-236429). The report does not say how the commission treated that clause itself.
- This is background, not legal advice. Counsel confirms it with the refund policy page.

## Consequences

- The published refund policy says it (section 3.4 and 8.1).
- A class seat leaves on the platform ladder, where a ruined session with no make-up placed already returns in full; rule 7 covers one whose make-up is placed.
- Webinars are not changed: a ruined webinar refunds the whole seat.

## Deprecated & Superseded Approaches

- **Counting every session support took off the plan as the ruined one first.** It paid a learner nothing for the ruined session when support had refunded a different one.

- **Pricing a ruined plan session on the plan's cancellation terms.** It paid nothing on a no-refund plan for a session the platform failed to deliver.
