# ADR: Nobody is recorded without their own yes

- **Status**: Accepted (owner decisions, 2026-12-19 and 2026-12-22)
- **Part of**: #2765
- **Amends**: the group part of [A mid-session recording decline stops the recording and discards it](2026-08-13-mid-session-recording-decline.md). Its 1:1 rule stands.

## Context

A 1:1 could be recorded as long as the learner had not said no, so a learner who joined without answering was recorded. In a webinar or class nobody could say no at all: joining counted as accepting, a decline was refused, and a co-presenter or guest speaker was never asked. The Digital Personal Data Protection Act 2023, section 6(1), asks for consent that is free, specific and given by a clear affirmative action, and section 6(4) asks that taking it back is as easy as giving it. Silence is neither.

## Decision

1. **No answer means no.** An answer is a `RecordingConsent` row for one person and one meeting. It counts only when it is `GRANTED` and its `noticeVersion` is the current `RECORDING_NOTICE_VERSION` (2). A yes given to the older opt-out notice was a yes to a different promise, so those people are asked again.
2. **A 1:1 needs a yes from every live learner**, in the room or not. A learner's no blocks the recording.
3. **Everyone else who can be heard is waited for only while they are in the room.** In a webinar or class these are the plan owner, the occurrence host, every accepted presenter, the speaking crew, and anyone a host has brought on stage. In a 1:1 it is a second host: the plan's owner when an organisation assigned another expert, or the reverse. An absent one holds up nothing, because an absent person is not recorded. Before the recording starts they lose the right to be heard, and they get it back when they say yes, or when they join with no recording running. A learner who only watches is not in the recording, needs no answer, and may say no without changing anything. Someone the plan's organisation has suspended is never waited for (`barredFromHosting`): they may not be heard, so the start silences them, in the room on a paid seat or out of it.
4. **Pressing Record is that host's own yes**, and nobody else's. A host whom nobody else could record is not asked.
5. **Coming on stage needs a yes wherever the plan may be recorded**, not only while a recording runs. The stage list lives in Redis and never decides a right, so the yes is checked in Postgres before the grant and once more after it.
6. **Taking a yes back works at any moment.** When a 1:1 learner says no, the recording stops and is discarded, and that no is final for the session, because a later yes would bring the discarded file back. Anyone else leaves the recording alone: a host or speaker is muted and off camera, a learner leaves the stage, the recording goes on, and what was captured earlier is kept. A second host's no in a 1:1 works this way too, so a host cannot destroy the learner's recording by withdrawing.
7. **The refusal counts, and never names.** The host reads "Waiting for consent from 1 person". In a group, a no reads the same as no answer.
8. **The question never blocks joining.** The lobby shows two equal buttons, and Join works without an answer.

Example. Asha teaches a class with Ravi as co-instructor and Meera as teaching assistant, and 40 learners. Meera is in the room and has not answered; Ravi is late. Asha presses Record and reads "Waiting for consent from 1 person": Meera. Meera chooses **Allow recording**, Asha presses again, and the recording starts without Ravi. Ravi arrives ten minutes later. He can watch and listen, reads "You are not being recorded", and can speak as soon as he allows it. A learner, Kabir, raises his hand and is asked first; he allows it and comes on stage. Later he chooses **Stop recording me**: he goes back to watching, and the recording continues.

## Who is in the room

"In the room" is what Stream's `queryCallParticipants` answers at that moment. Our `MeetingPresence` rows are stored after the session, so they cannot say. Only people without a yes are asked about. When Stream does not answer, or its answer may be cut short, the start is refused and nobody guesses.

A person can arrive between that read and the start, so the start does four things in this order:

1. It reads the room and refuses if someone in it has not said yes.
2. It claims the meeting (`isRecording`).
3. It reads the room and the answers again. Someone who arrived in between is found here, the claim is given back and nobody loses anything.
4. It takes the voice of every absent person without a yes who is a member of the call, and only then asks Stream to record.

The join route closes the other side. It gives a host or speaker their voice, then looks at the claim once more, and takes the voice back if a recording was claimed while it was writing. So whichever of the two comes second sees the first.

What this cannot close from our side: Stream confirms the change before the recording starts, but the media server and that person's browser need a moment to stop a microphone that is already sending. It concerns only someone who connects in the instant between steps 3 and 4.

## Consequences

- A start re-reads the answers after it has claimed the room and before it asks Stream to record, and a withdrawal is saved before it reads the room. Whichever comes second sees the other, so no order of the two records a person who said no.
- A co-host or second host who arrives late without a yes is let in, sees that they are not recorded, and is silent until they allow it.
- Someone silenced is not given their voice back when the recording stops. They rejoin, or allow recording.
- An uploaded 1:1 recording follows the same rule afterwards: every learner, and every other host whom Stream's settled record puts in the session. Until that record is stored, an upload waits when a second host has not said yes. Uploading is the uploader's own yes.
- The notice stays at version 2. A second host is asked for the first time, and nobody who already answered agreed to anything different.
- A recording made under the old notice stays. An upload for an older 1:1 session is refused, because no current yes exists for it.

## Where in code

`lib/stream/recording-consent.ts` holds the rule (`consentRefusal`, `checkRecordingConsent`, `mustStaySilent`), `lib/stream/recording-consent-contract.ts` the wire shapes, and `lib/stream/live-voices.ts` everything asked of Stream: who is in the room, and the write that gives or takes a person's voice. The start, consent, stage and join routes and the upload gate call them. `__tests__/db/stream/recording-consent.db.test.ts` proves the rule on real rows, with a co-host, a guest speaker, an organisation-funded learner and a second host, and with someone arriving at each step of a start.

## Alternatives considered

- **Wait for the whole team, present or not.** Rejected by the owner: a co-host who never comes would block the recording for everyone.
- **Read presence from our own rows.** Rejected: they are written once, after the session.
- **Refuse a late second host of a 1:1, or stop the recording when they join.** Rejected: both take something from the learner. Muting one person is enough, and it is what a late co-host in a class gets.
- **Stop the whole group recording when one speaker withdraws.** Rejected: one person would end what everyone else agreed to, and removing them from the picture and the sound already honours the no.
- **Keep the old yes answers.** Rejected by the owner: they answered a notice that said silence was also a yes.

## Deprecated & Superseded Approaches

- **The `OPT_OUT` and `ACKNOWLEDGE` regimes.** Replaced by `ONE_TO_ONE` and `GROUP`, which name who must say yes and not how a no is treated.
- **"Cancel for a refund if you do not want to be recorded."** A group learner can now watch without being recorded.
