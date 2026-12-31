---
title: Recording consent and control
type: explanation
audience: engineers who change who is recorded, or how a recording starts and stops
status: live
last-reviewed: 2026-12-31
---

# Recording consent and control

Who must say yes before a session is recorded, and how does a recording start and stop? The rule is short: nobody's voice or picture is recorded without their own yes, and no answer means no. A host starts and stops it by hand. Where the file goes afterwards is in [storage and retention](02-storage-and-retention.md).

## What an answer is

An answer is one `RecordingConsent` row for one person and one meeting, `GRANTED` or `DECLINED`. It counts as a yes only when it is `GRANTED` and names the current notice version (`RECORDING_NOTICE_VERSION`, 2). An answer to an older notice is no answer. Bump it when the notice promises something different, and everyone is asked again.

A yes is saved only for the notice the person read. A no needs no notice, so it always counts.

There are two regimes. A webinar or class is a `GROUP`; a consultation, mentorship or trial is a "1:1" (`ONE_TO_ONE`). A trial can't be recorded or have a recording uploaded, whatever its plan says, so nobody in one is asked. The lobby words the question for each person's part:

| `audience` | Who                                                  | What a no means                                               |
| ---------- | ---------------------------------------------------- | ------------------------------------------------------------- |
| `LEARNER`  | The learner of a 1:1                                 | No recording of the session                                   |
| `HOST`     | One of the two hosts of a 1:1                        | They join, but cannot be heard or seen while a recording runs |
| `SPEAKER`  | A host, presenter or speaking crew member of a group | The same                                                      |
| `VIEWER`   | Someone who only watches a group                     | Nothing changes until they ask to speak                       |

The lobby shows two equal buttons, "Allow recording" and "Don't record me", and Join works without an answer. A host whom nobody else could record is not asked, and neither is anyone on a plan with recording off.

## Who a recording waits for

`consentRefusal` in `lib/stream/recording-consent.ts` is the one rule, used by a live start and by an [upload](05-uploaded-recordings.md).

| Person                                                                      | Waited for                                                                                   |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Every live learner seat of a 1:1                                            | In the room or not. A learner's no blocks the recording. A 1:1 with nobody seated is refused |
| The plan owner, the session's assigned expert and accepted presenters       | Only while they are in the room                                                              |
| Speaking crew of a webinar or class, and anyone a host has brought on stage | Only while they are in the room                                                              |
| Someone the plan's organisation has suspended                               | Never. The start silences them, in the room or out of it                                     |
| A learner who only watches a group                                          | Never. They are not in the recording                                                         |

In a 1:1 a second host is the plan's owner when an organisation assigned another expert, or the reverse. An absent person without a yes holds up nothing, because an absent person is not recorded. Before the recording starts they lose the right to be heard. They get it back when they say yes, or when they join with no recording running.

"In the room" is what Stream's `queryCallParticipants` answers at that moment, asked only about people without a yes. Our `MeetingPresence` rows are stored after the session, so they cannot say. If Stream does not answer, or its answer may be cut short, the start is refused and nobody guesses.

Someone can also hold a voice at Stream that no record of ours expects, for example a learner of a room opened under earlier call roles. The start reads the call's own member list (`membersWithVoice`), silences each of them first, and is refused if that cannot be confirmed.

Pressing Record is that host's own yes only. A group's refusal never names who is missing: the host reads "Waiting for consent from 1 person", and a no reads the same as no answer.

## Pressing Record

`POST /api/stream/recordings/start` takes a `meetingId` and reads the call id from the database, never from the browser.

```mermaid
flowchart TD
  accTitle: Starting a recording
  accDescr: The route checks the host and the plan, then consent against the live room, claims the meeting, checks consent again, silences absent people without a yes, asks Stream to record, and stops the recording if anything cannot be confirmed.
  A["Host presses Record"] --> B{"Their session, and the plan records?"}
  B -- no --> B1["403, or 400 recording off"]
  B -- yes --> C{"Everyone who must say yes has?"}
  C -- "room unreadable" --> C1["502"]
  C -- no --> C2["409 with a count"]
  C -- yes --> D{"Session open, and not already recording?"}
  D -- no --> D1["403 or 409"]
  D -- yes --> E["Claim the meeting, save the host's yes, owe a start check"]
  E --> F{"Read answers and room again: still all yes?"}
  F -- no --> F1["Give the claim back, 409 or 502"]
  F -- yes --> G["Silence absent people without a yes, then ask Stream to record"]
  G --> H{"Stream confirmed, and no no since?"}
  H -- yes --> OK["Recording"]
  H -- no --> K["Order a stop, give back the voices taken"]
```

| Refusal                                                                                                               | Answer                                                                    |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| No meeting with that id                                                                                               | `404`                                                                     |
| No expert profile, not the plan owner, assigned expert or accepted presenter, or suspended by the plan's organisation | `403`                                                                     |
| The plan has recording off, or the session is a trial                                                                 | `400 RECORDING_NOT_ENABLED`                                               |
| Someone has not said yes                                                                                              | `409 RECORDING_CONSENT_MISSING` with `waiting`, the number of people      |
| A 1:1 learner said no                                                                                                 | `409 RECORDING_DECLINED`                                                  |
| Stream did not say who is in the room, or could not silence someone                                                   | `502 VENDOR_UNAVAILABLE`                                                  |
| The meeting has ended, or its session is no longer `SCHEDULED` with no outcome                                        | `403 APPOINTMENT_TERMINAL`                                                |
| Already recording, or an earlier stop is still not confirmed                                                          | `409 RECORDING_IN_PROGRESS`                                               |
| Stream did not start the recording                                                                                    | `502`, after a stop is ordered, because a lost answer may have started it |

Stream video requests time out after 15 seconds (`getStreamVideoClient`), because the SDK's 3-second default aborted starts and stops. In a group, the start also reads the stage list in Redis. If it cannot be read, the request fails, so a recording never starts on a guess.

The claim is one conditional `updateMany` on `Meeting` that requires `isRecording: false` and an open room (`claimRecording` in `lib/stream/recording-stop.ts`). It writes `recordingStartedAt` and `recordingStartedBy`. The order is what makes a late arrival or a late no safe:

1. The route reads the room and refuses if someone in it has not said yes.
2. It claims the meeting. The same transaction saves the host's yes and an order to check this start.
3. It reads the room and the answers again. Someone who arrived in between is found here, the claim is given back and nothing changes.
4. It takes the voice of every absent person without a yes who is a member of the call, and only then asks Stream to record.
5. It reads the learners' answers again after Stream has started, and settles its own order. If a no came meanwhile, or Stream's answer was lost, the recording stops and the voices this start took go back to the hosts and speakers they came from.

Every answer and claim first takes the meeting's row lock (`lockRecordingRoom`), so a yes that waited behind a no sees it.

## Stopping, and making sure of it

`POST /api/stream/recordings/stop` answers `403` unless the caller has an expert profile and is the plan owner, the session's assigned expert or an accepted co-presenter. It answers `404` for an unknown meeting and `409 RECORDING_NOT_IN_PROGRESS` when nothing runs. The `isRecording` flag is cleared only after Stream confirms the stop, so nobody without a yes is given a voice while the stop is on its way. A stop Stream does not confirm answers `502` and changes nothing.

A stop that the system owes is a row in `StreamRevocationOutbox`, the queue that already holds access Stream must take back ([access revocation](../10-chat/03-access-revocation.md)). Two kinds exist:

- **`RECORDING_STOP`**: this recording must stop. A no to a running recording writes it in the transaction that saves the answer. So do a voice that cannot be taken and an unconfirmed start.
- **`RECORDING_START_CHECK`**: this start is not confirmed yet. Its own request settles it. It is due after five minutes, longer than a start takes.

The request that owes a stop asks Stream up to four times within about five seconds (`stopRecordingNow`). The `drain-vendor-revocations` job (every 30 minutes) does the rest, with backoff, and never gives up. Staff hear of a stop at its first failed job attempt. For an unconfirmed start, the job lets a recording that the learners allow go on, silences whoever has not said yes, and stops anything it cannot confirm.

A stop counts as confirmed when Stream accepts it, when Stream says the call is over, gone or not recording, or when Stream's stopped, ready or failed event arrives. Only then are `isRecording` and the room's orders cleared.

Stream's `call.recording_started` only records the start time. If it arrives for an open meeting that nobody claimed, the recording is ordered to stop, because nobody's answer covers it. A call can carry several segments, and a reopened room gets a new call id, so `recordRecordingStopped` clears the flag only for the meeting's current call and a recording that began no later than the event. If segment 1 stops at 10:30 and segment 2 starts at 10:40, an event about segment 1 arriving at 10:45 leaves the flag on.

In the room, `RecordingControls` waits 15 seconds (`RECORDING_ACK_TIMEOUT_MS`) for Stream's event after a start or stop, then reads the call itself. Anyone without a yes reads "You are not being recorded" beside the REC sign.

## Changing an answer in the room

The "Stop recording me" or "Allow recording" button beside the indicator gives or takes back the yes, with one confirmation each way. The diagram follows a no while a recording runs, when Stream does not confirm the stop at once.

```mermaid
sequenceDiagram
  accTitle: A no during a recording
  accDescr: The no is saved with a stop order in one transaction. The route asks Stream to stop. If Stream does not confirm, the page keeps asking and the drain job finishes the order.
  participant L as Learner of a 1:1
  participant API as Consent route
  participant DB as Postgres
  participant S as Stream
  participant J as Drain job
  L->>API: DECLINED
  API->>DB: save the no, discard mark and RECORDING_STOP order
  API->>S: stop the recording, with retries
  S--xAPI: not confirmed
  API-->>L: 200, stopPending true
  L->>API: the page repeats the no every 10 s
  J->>S: stop again, on backoff
  S-->>J: confirmed
  J->>DB: clear isRecording, settle the orders
```

| Who says no while a recording runs | What happens                                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The learner of a 1:1               | The recording stops and is discarded. The no is final for the session                                           |
| A second host, or a group speaker  | They are muted and off camera. The recording goes on and what was captured is kept. If the mute fails, it stops |
| A learner who is on stage          | The same, and they leave the stage                                                                              |

Without a recording running, a no only takes a viewer off the stage. A yes from a host or speaker gives their voice back. A stopped recording returns no voice by itself: a silenced person rejoins or allows recording. Only a start that did not happen gives back what it took. After a stop for an unconfirmed mute, the host can press Record again.

**A learner's no is kept as its own fact.** The first no of a 1:1 learner to a session whose recording had started sets `Meeting.recordingDiscardDecidedAt`, under any notice version. No later answer changes it, and a later yes is answered `409`, because it would bring back the file the no discards. A recording that ended after the no is thrown away instead of stored, however late its file arrives ([storage](02-storage-and-retention.md#files-that-must-not-exist)).

### Recording consent routes

`GET` and `POST /api/meetings/[meetingId]/recording-consent` are open to anyone the join access check admits, for themselves only. The shapes are in `lib/stream/recording-consent-contract.ts`, which the client parses too.

| Answer                         | When                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| `404`, `403`                   | No such meeting, or this person is not admitted (`access.reason`)                           |
| `400`                          | The body is invalid, or this person is not asked                                            |
| `409 RECORDING_NOTICE_CHANGED` | A yes to an older notice. The current notice comes back to be read                          |
| `409`                          | A yes after a no that already discarded a recording                                         |
| `502`                          | The answer is saved, but the live room did not follow it, and the person is told what to do |
| `200` with `stopPending`       | The no is saved and the stop is still owed                                                  |

`GET /api/stream/meetings/[streamCallId]/recording-info` tells the room whether the plan records and is recording, with no URL.

## The other doors

Four more paths keep a person without a yes from being heard.

| Path                                             | What it does                                                                                                                                 |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Join (`settleVoice`)                             | Lets a host or speaker in silent. After granting a voice it looks once more, and takes it back if a recording was claimed meanwhile          |
| Coming on stage (the stage route)                | On a plan that records, the yes is required, recording or not. It is checked before the grant and again after it (`409`, `target_not_ready`) |
| Speaking in an open class room (the speak route) | The same rule as the stage, asked of the learner: `409`, `recording_consent_needed`                                                          |
| A team role given back (`placeInRoom`)           | Mutes before granting the role when the person must stay silent                                                                              |

When a voice cannot be taken from someone who must stay silent, the recording stops (`silenceOrStop`). The session goes on. The Redis stage list never decides a right, so the yes is checked in Postgres.

## Decisions

### Why nobody is recorded without their own yes

**Decided** 19 and 22 December 2026 by the owner. **Enforced by** `consentRefusal` and `checkRecordingConsent` in `lib/stream/recording-consent.ts`, and `__tests__/db/stream/recording-consent.db.test.ts`.

The DPDP Act 2023 asks for consent given by a clear affirmative action (section 6(1)) and as easy to withdraw as to give (section 6(4)). Silence is neither. So the recording waits for a yes, and when the system cannot confirm that everyone in it agreed, it stops.

| Considered                                                 | Why not                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Wait for the whole team, present or not                    | A co-host who never comes would block the recording for everyone                |
| Read presence from our own rows                            | They are written once, after the session                                        |
| Refuse a late second host of a 1:1, or stop when they join | Both take something from the learner. Muting one person is enough               |
| Stop a whole group recording when one speaker withdraws    | One person would end what everyone else agreed to. Removing them honours the no |
| A separate job for owed stops                              | The revocation queue already retries, backs off and reports                     |
| Keep the yes answers given to the older notice             | That notice said silence was also a yes                                         |

**Example.** Hannah Anderson teaches a class with James Anderson as co-instructor, Grace Anderson as teaching assistant and 40 learners. At 18:00 IST Grace is in the room and has not answered, and James is late. Hannah presses Record and reads "Waiting for consent from 1 person". Grace chooses "Allow recording", Hannah presses again, and the recording starts without James. He arrives at 18:10, watches and listens, reads "You are not being recorded", and can speak once he allows it. Daniel Brown raises his hand, is asked first, allows it and comes on stage. Later he chooses "Stop recording me": he goes back to watching and the recording continues.

A recording made under the older notice stays, but no upload can be added to such a 1:1 session, because nobody holds a current yes. The same rule covers an uploaded 1:1 recording and an [extra session](03-who-may-watch.md#why-an-extra-sessions-recording-follows-its-booking), which is recorded by the consent, team and recording setting of its class or mentorship (`loadConsentRoom`, `withParentPlan`).

### Why a learner's no in a 1:1 stops the recording and discards it

**Decided** 13 August 2026. **Enforced by** `saveRecordingAnswer` and `lib/stream/recording-decline.ts`.

Withdrawing consent means the recording of that person should not exist, and a shorter file is still that file. The lobby promises that a no can come at any time. The cost falls on the expert, who can lose a whole session's recording to a no in its last minutes.

| Considered                              | Why not                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| Stop and keep what was already captured | We would hold a recording of someone who has said they want none               |
| Refuse a no once recording has started  | Declining would be available only until the moment it matters                  |
| Ask the expert to approve the deletion  | One person's consent would depend on another's agreement, which is not consent |

**Example.** James records a 60-minute consultation with Daniel from 10:00 IST. At 10:50 Daniel chooses "Stop recording me". The recording stops, and when Stream announces the file it is deleted. No playable copy exists.

## Where in code

- `lib/stream/recording-consent.ts` (the rule), `recording-stop.ts` (claim, stop, voices), `live-voices.ts` (who is in the room).
- `app/api/stream/recordings/{start,stop}/route.ts`, `app/api/meetings/[meetingId]/{recording-consent,stage,join}/route.ts`.
- `app/meetings/[id]/hooks/useRecordingNotice.ts` and, in `app/meetings/[id]/components/`, `RecordingConsentNotice.tsx`, `RecordingChoiceButton.tsx` and `RecordingControls.tsx`.

## Deprecated & Superseded Approaches

- Opt-out consent (`OPT_OUT`, `ACKNOWLEDGE`, `getRecordingBlock`): a recording started unless a 1:1 learner had declined, group learners could only acknowledge it, and hosts were never asked.
- "Cancel for a refund if you do not want to be recorded": a group learner can now watch without being recorded.
- Clearing the flag before Stream confirmed a stop, or with an unconditional update on a late event.
