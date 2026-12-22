# ADR: Nobody is recorded without their own yes

- **Status**: Accepted (owner decisions, 2026-12-19)
- **Part of**: #2765
- **Amends**: the group part of [A mid-session recording decline stops the recording and discards it](2026-08-13-mid-session-recording-decline.md). Its 1:1 rule stands.

## Context

A 1:1 could be recorded as long as the learner had not said no, so a learner who joined without answering was recorded. In a webinar or class nobody could say no at all: joining counted as accepting, a decline was refused, and a co-presenter or guest speaker was never asked. The Digital Personal Data Protection Act 2023, section 6(1), asks for consent that is free, specific and given by a clear affirmative action, and section 6(4) asks that taking it back is as easy as giving it. Silence is neither.

## Decision

1. **No answer means no.** An answer is a `RecordingConsent` row for one person and one meeting. It counts only when it is `GRANTED` and its `noticeVersion` is the current `RECORDING_NOTICE_VERSION` (2). A yes given to the older opt-out notice was a yes to a different promise, so those people are asked again.
2. **A 1:1 needs a yes from every live learner.** One no blocks the recording.
3. **A webinar or class needs a yes from everyone who can be heard or seen**: the plan owner, the occurrence host, every accepted presenter, the speaking crew, and anyone a host has brought on stage. A learner who only watches is not in the recording, needs no answer, and may say no without changing anything.
4. **Pressing Record is that host's own yes**, and nobody else's. A host whom nobody else could record is not asked.
5. **Coming on stage needs a yes wherever the plan may be recorded**, not only while a recording runs. The stage list lives in Redis and never decides a right, so the yes is checked in Postgres before the grant and once more after it.
6. **Taking a yes back works at any moment.** In a 1:1 the recording stops and is discarded, and that no is final for the session, because a later yes would bring the discarded file back. In a webinar or class only that person leaves the recording: a speaker is muted and off camera, a learner leaves the stage, the recording goes on, and what was captured earlier is kept.
7. **The refusal counts, and never names.** The host reads "Waiting for consent from 1 person". In a group, a no reads the same as no answer.
8. **The question never blocks joining.** The lobby shows two equal buttons, and Join works without an answer.

Example. Asha teaches a class with Ravi as co-instructor and Meera as teaching assistant, and 40 learners. Asha and Ravi said yes in the lobby; Meera did not answer. Asha presses Record and reads "Waiting for consent from 1 person". Meera chooses **Allow recording** in the call, Asha presses again, and the recording starts; the learners who only watch were never waited for. A learner, Kabir, raises his hand and is asked first; he allows it and comes on stage. Later he chooses **Stop recording me**: he goes back to watching, and the recording continues.

## Consequences

- A start re-reads the answers after it has claimed the room and before it asks Stream to record, and a withdrawal is saved before it reads the room. Whichever comes second sees the other, so no order of the two records a person who said no.
- A member of the team who never opens the session still has to answer before it can be recorded. The host can have them answer from the lobby at any time the room is open.
- A team member who joins while a recording runs without a yes is let in, and is silent until they allow it.
- A speaker who said no is not given their voice back when the recording stops. They rejoin, or allow recording.
- A recording made under the old notice stays. An upload for an older 1:1 session is refused, because no current yes exists for it.

## Where in code

`lib/stream/recording-consent.ts` holds the rule (`consentRefusal`, `recordingConsentRefusal`, `mustStaySilent`), `lib/stream/recording-consent-contract.ts` the wire shapes, and `lib/stream/publish-rights.ts` the one write that gives or takes a person's voice. The start, consent, stage and join routes and the upload gate call them. `__tests__/db/stream/recording-consent.db.test.ts` proves the rule on real rows, with a co-host, a guest speaker and an organisation-funded learner.

## Alternatives considered

- **Count present people only.** Rejected for now: Postgres does not know who is in the room at that moment, and a wrong guess records someone who was not asked.
- **Stop the whole group recording when one speaker withdraws.** Rejected: one person would end what everyone else agreed to, and removing them from the picture and the sound already honours the no.
- **Keep the old yes answers.** Rejected by the owner: they answered a notice that said silence was also a yes.

## Deprecated & Superseded Approaches

- **The `OPT_OUT` and `ACKNOWLEDGE` regimes.** Replaced by `ONE_TO_ONE` and `GROUP`, which name who must say yes and not how a no is treated.
- **"Cancel for a refund if you do not want to be recorded."** A group learner can now watch without being recorded.
