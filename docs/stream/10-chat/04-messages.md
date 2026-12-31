---
title: Messages
type: explanation
audience: engineers who change the chat screens or what reaches a person about them
status: live
last-reviewed: 2026-12-31
---

# Messages

What a person sees and does in Messages and in the chat on an appointment. Who is in each chat is [channels and membership](01-channels-and-membership.md).

Chat is text only: `scripts/stream/ensure-chat-text-only.ts` turns file uploads off on both chat types, and files go through appointment documents. Threads are not used. A line typed in a meeting's room chat is copied into the session's chat when that chat is open ([in the room](../20-video/04-in-the-room.md)).

## The inbox

| What               | How it behaves                                                                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two lists          | **Conversations** (DMs and team chats, Stream type `messaging`) above **Channels** (event chats), so a message never sits below empty event channels. Each sorts pinned first, then latest activity, 20 to a page                                                |
| Scope              | A personal dashboard shows personal chats; an organisation dashboard shows that organisation's                                                                                                                                                                   |
| New messages       | A message in a chat the list has not loaded adds that chat at the top, if it matches the scope                                                                                                                                                                   |
| Pin, remove        | Each acts only on the caller's own membership (`POST /api/stream/channels/preference`). **Remove from list** hides; the history stays, and the chat returns on its next message or when reopened                                                                 |
| Leaving            | There is no leaving a DM and no clearing your own copy: a thread is one record that support, moderation and retention rely on                                                                                                                                    |
| Search             | The box narrows the loaded list at once, and asks the server only for what the list cannot hold: people, plan titles, an event host, a session date. It needs 2 characters and returns at most 20 conversations (`GET /api/stream/channels/search-appointments`) |
| New message        | `+` lists or searches up to 50 recent connections from consultations and mentorships (`mode=people`). A chat that exists only through a webinar or class is not offered there after **Remove from list**; it returns with its next message or a deep link        |
| Unread             | Each conversation in the list shows its own unread count, live from Stream. The sidebar and phone tab show only [a dot](#the-unread-dot)                                                                                                                         |
| A send that failed | **Not sent** with a Retry that resends the same message id; while sending, **Sending…**                                                                                                                                                                          |

A pin, unpin or hide moves rows across the next page's offset, so `ChatSidebar` re-reads the loaded rows and resets the offset. Without that, "Load more" could skip a conversation.

## Appointment chat sheet and booking tag

On an appointment's page and quick view, the chat buttons open a side sheet, full screen on a phone, instead of leaving the page. The sheet loads the chat library only on first open. It calls [the open route](01-channels-and-membership.md#opening-a-chat) with the viewer's organisation scope and shows the route's refusal if there is one. **Open in Messages** goes to the full view.

A DM opened from an appointment posts nothing. The message box offers a removable chip, for example "About: Career coaching · next session Tue, 3 Nov, 4:00 PM", that tags only the **next** message with `booking_appointment_id`.

A browser writes a message's custom fields, so a member could put any title on a message. The tag therefore carries only an appointment id, and what is shown comes from the server.

```mermaid
sequenceDiagram
  accTitle: Verifying a booking tag
  accDescr: The browser sends a message with an appointment id. To show the tag it asks the server, which checks the appointment, the DM members and eligibility before answering with a title and session time.
  participant B as Browser
  participant R as booking-tag route
  participant D as Postgres
  participant S as Stream Chat
  B->>S: message with booking_appointment_id
  B->>R: appointment id and channel id
  R->>D: the appointment and its parties
  R->>D: the DM's pair from its channel row
  R->>R: both are parties, and may open this DM
  alt all hold
    R-->>B: title, next or last session
    Note over B: the tag is drawn from this answer
  else any fails
    R-->>B: 404, nothing is drawn
  end
```

The next session is the earliest live one that has not ended, else the latest one, and the chip then reads "last session". A lookup error answers `503`.

## Changing and removing messages

The control-plane contract sets a window of 15 minutes to edit and to delete (`TARGET_CHAT_MESSAGE_WINDOWS`, applied by `scripts/stream/ensure.ts --apply`). Stream enforces the channel type's setting, and the screen mirrors it.

| Who                                      | Own messages                         | Others' messages                                       |
| ---------------------------------------- | ------------------------------------ | ------------------------------------------------------ |
| A member of any chat, both sides of a DM | edit and delete for 15 minutes       | report                                                 |
| A channel moderator                      | edit for 15 minutes, delete any time | may delete at Stream (no button on screen), never edit |

- The menu drops **Edit** and **Delete** when their window closes, even while open. A refused late change says it is too late.
- An edit resends the whole message with the new text, so the booking tag, mentions and quoted reply survive. The message shows **Edited**.
- A delete is soft: others see "This message was deleted", and a support case can still read it ([support chat access](../../support/06-chat-access-and-intervention.md)). Stream keeps the deleted text in the channel's state, so list previews and quoted replies must check `isDeletedMessage`.

A chat that is read-only shows why instead of a message box (`FrozenChannelNotice`, from `frozen_reason`). During a maintenance phase `DEGRADED` or `OFFLINE`, every chat shows as read-only.

## Reporting and blocking

**Report** flags the message or the person at Stream and files a report for the moderation queue (`/api/report`). A message report names the message: each person has one open report per message (a repeat is `409`), and two messages from one author are two reports. The moderator's **remove content** action needs that message id. Familiarise Support cannot be reported from a chat.

### Blocking a person

`POST /api/stream/users/block` takes the other person's id, bans them in the pair's direct chats and files a moderation report. Someone with no direct chat with that person gets `403`. If only some bans succeed it answers `502` and says how many, so the screen never reports a block that did not take; if none does, `503`.

## Unread digest

Chat does not push. The one thing that reaches a person outside the app is a digest, by email and in-app bell, at most one per person for each 30-minute window.

```mermaid
sequenceDiagram
  accTitle: Unread message digest
  accDescr: Stream reports unread messages, the webhook route stores and acknowledges the event, and the handler stages one bell and one email inside a transaction that refuses a second digest for the same window.
  participant S as Stream Chat
  participant W as Webhook route
  participant H as Digest handler
  participant D as Postgres
  S->>W: user.unread_message_reminder
  W->>D: store the receipt
  W-->>S: 200
  W->>H: after the response
  H->>D: recipient live, move the unread dot forward
  H->>D: counterparts not erased
  H->>D: claim the window, stage bell and email
  alt already claimed
    D-->>H: unique violation, nothing sent
  else new window
    D-->>H: staged, the outbox delivers
  end
```

- **Trigger.** The `messaging` channel type has reminders on with a 1,800-second interval (`TARGET_CHAT_REMINDERS`). Event chats raise none, and Stream raises the reminder only for channels of 10 members or fewer.
- **Count.** Regular messages from others newer than the recipient's own latest, among the last five Stream sends. When all five qualify the line says "5+".
- **Line.** "You have 2 new messages from Charlotte about your session on 12 Jan 2027." The date is the pair's next session, or their latest. It links to the chat, on the organisation's page when the session is the organisation's.
- **Never the text.** The event schema does not declare the message text, so it is neither parsed nor stored.
- **Skipped:** the support user, ids with no user row, banned and erased recipients, erased counterparts, and a chat with only system messages.
- **Opting out** uses the `appointments` notification preference and the usual email and in-app switches; chat has no separate switch. The window's claim is kept for 24 hours.

### The unread dot

Messages in the sidebar and the phone tabs shows a dot, not a number, because a number would need a chat connection on every page. It comes from two times on the person's `User` row (`lib/stream/chat/unread-dot.ts`):

- **`chatUnreadAt`** is when the newest unread message was sent. The same reminder moves it forward, never back, before the digest runs. So a muted digest, or one already sent in this window, still lights the dot.
- **`chatSeenAt`** is when the person last opened Messages.

The dot shows while `chatUnreadAt` is later than `chatSeenAt`, or nothing was ever seen. Comparing the message's own time is what stops a reminder that arrives late from lighting the dot for a message already seen.

- Only personal direct chats (`dm-`, `dmh-`) count. An organisation's chats belong to its own dashboard, and team and event chats never light it.
- Opening the expert or learner Messages page puts it out. One appointment's chat sheet does not, because the other chats may still be unread, and neither does an organisation's Messages.
- It appears about 30 minutes after the message, when Stream's reminder arrives, and at the next page load or return to the tab.
- **Never ask Stream's server for an unread count instead.** Stream counts that person as an active user for the month.

**Example.** Charlotte sends Hannah two messages at 10:02 and 10:10 IST on Monday 11 January 2027 and Hannah does not read them. Stream raises a reminder at about 10:32, which claims the 10:30 window and produces one bell and one email. A retried delivery of the same event produces nothing. Hannah's dot shows until she opens Messages.

## Why a booking tag, not a posted card

**Enforced by** `GET /api/stream/booking-tag` and `components/chat/BookingTag.tsx`.

Repeat bookings share one thread, so something must say which booking a message is about. A card posted by the server on opening read as a support message, carried the first session rather than the next, and appeared even when nobody wrote. A tag on the sender's next message writes nothing until there is something to say.

| Considered                        | Why not                                     |
| --------------------------------- | ------------------------------------------- |
| A server-posted card per booking  | The faults above                            |
| Trust the message's custom fields | The sender's browser writes them            |
| One channel per booking           | The same two people would have many threads |

## Why the digest uses Stream's reminders

**Enforced by** `handleUnreadMessageReminder` (`lib/stream/chat/unread-digest.ts`).

Stream already knows who has not read what and names the channels and members in the event, so the handler needs no Stream call and no polling job.

| Considered                                               | Why not                                                  |
| -------------------------------------------------------- | -------------------------------------------------------- |
| A scheduled job asking Stream for unread counts per user | More calls and a job, for what the event already carries |

**Look again when** a person needs to turn chat digests off without turning off appointment notices.

## Where in code

- `components/chat/`, `components/appointments/detail/AppointmentChatSheet.tsx`
- `app/api/stream/channels/preference/route.ts`, `channels/search-appointments/route.ts`, `app/api/stream/booking-tag/route.ts`, `app/api/stream/users/block/route.ts`
- `lib/stream/chat/unread-digest.ts`, `lib/stream/booking-tag.ts`, `lib/stream/chat/unread-dot.ts`, `hooks/useChatUnreadDot.ts`, `app/api/stream/unread/route.ts`, `lib/stream/control-plane-contract.ts`

## Deprecated & Superseded Approaches

- Server-posted booking cards (`booking-ctx-…`, user `system-booking-context`). Old ones are hidden from the message list.
- A live unread number in the sidebar, read from the chat client on every dashboard page. It connected everyone, chat user or not.
- Event channels listed above conversations, and a pin change kept only in the browser's order.
- Leaving a DM and relying on `create()` to add the person back. **Remove from list** hides it instead.
- A moderator assigned to the expert in a DM. Both people are plain members.
