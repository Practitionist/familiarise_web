---
title: Chat and video rules at a glance
type: reference
audience: the owner and anyone who needs a rule or its number without reading code
status: live
last-reviewed: 2026-12-31
---

# Chat and video rules at a glance

What are the rules for chat, video, recordings, picture quality and what they cost a host to offer? This page holds the numbers; the other Stream pages explain how the parts work.

**Who can change it:** **Code** means only a code change. **Host** means the expert sets it on the plan. **Staff** means the video settings page. A test compares the numbers here with the code, so a changed number fails until this page is updated.

## 1. Chat

| Id  | Rule                                                                                                                      | Number                                                                  | Who can change it | Enforced by                                                            | Why                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------ |
| T1  | An expert and a learner may chat once a booking between them is confirmed or finished; learners cannot message each other | Not before it is paid or approved                                       | Code              | `DM_ELIGIBLE_STATUSES` (`lib/stream/dm-eligibility-statuses.ts`)       | [Membership](../10-chat/01-channels-and-membership.md)             |
| T2  | A webinar or class chat holds the host, accepted collaborators and paid seats                                             | Paid seats only                                                         | Code              | `paidParticipant` (`lib/booking/participants.ts`)                      | [Membership](../10-chat/01-channels-and-membership.md)             |
| T3  | A trial, free or paid                                                                                                     | No chat                                                                 | Code              | `excludeNonDmDirectBooking` (`lib/stream/dm-eligibility-statuses.ts`)  | [Membership](../10-chat/01-channels-and-membership.md)             |
| T4  | A direct chat stays open after a one-off session                                                                          | 14 days                                                                 | Code              | `CHAT_OPEN_DAYS` (`lib/stream/chat-channel/rules.ts`)                  | [Lifecycle](../10-chat/02-channel-lifecycle.md)                    |
| T5  | A direct chat stays open after a mentorship or pack                                                                       | 30 days                                                                 | Code              | `CHAT_OPEN_DAYS`                                                       | [Lifecycle](../10-chat/02-channel-lifecycle.md)                    |
| T6  | A direct chat stays open after a webinar or class the learner paid for                                                    | 30 days                                                                 | Code              | `eventLinks` (`lib/stream/chat-channel/desired-state.ts`)              | [Lifecycle](../10-chat/02-channel-lifecycle.md)                    |
| T7  | A webinar's or class's group chat, and its team chat, stay open after the last session                                    | 7 days                                                                  | Code              | `CHAT_OPEN_DAYS`                                                       | [Lifecycle](../10-chat/02-channel-lifecycle.md)                    |
| T8  | Two people with several bookings                                                                                          | The latest closing date counts; a new booking reopens the chat          | Code              | `draftDirect` (`lib/stream/chat-channel/desired-state.ts`)             | [Lifecycle](../10-chat/02-channel-lifecycle.md)                    |
| T9  | A chat and its history are deleted after the last session                                                                 | 180 days, and never while a message is newer than that                  | Code              | `CHAT_HISTORY_RETENTION_DAYS` (`lib/stream/chat-channel/rules.ts`)     | [Lifecycle](../10-chat/02-channel-lifecycle.md)                    |
| T10 | The browser connects to chat                                                                                              | Only once Messages or an appointment's chat opens                       | Code              | `requestStreamChat` (`lib/stream/connection-store.ts`)                 | [Clients](../40-platform/01-clients-and-tokens.md)                 |
| T11 | Stream tells us about an unread direct message after                                                                      | 30 minutes                                                              | Code              | `TARGET_CHAT_REMINDERS` (`lib/stream/control-plane-contract.ts`)       | [Messages](../10-chat/04-messages.md)                              |
| T12 | Unread email and bell                                                                                                     | At most one each in 30 minutes                                          | Code              | `CHAT_DIGEST_WINDOW_MS` (`lib/stream/chat/unread-digest.ts`)           | [Messages](../10-chat/04-messages.md)                              |
| T13 | Unread dot on Messages                                                                                                    | Personal direct chats only; goes out when Messages opens                | Code              | `hasUnreadChat` (`lib/stream/chat/unread-dot.ts`)                      | [Messages](../10-chat/04-messages.md)                              |
| T14 | Edit or delete your own message                                                                                           | 15 minutes                                                              | Code              | `TARGET_CHAT_MESSAGE_WINDOWS` (`lib/stream/control-plane-contract.ts`) | [Messages](../10-chat/04-messages.md)                              |
| T15 | What a message may hold                                                                                                   | Text, emoji and GIFs; no files                                          | Code              | `scripts/stream/ensure-chat-text-only.ts`                              | [Messages](../10-chat/04-messages.md)                              |
| T16 | Slow mode in a large group chat                                                                                           | 3 seconds between messages, if it starts with 100 people                | Code              | `EVENT_SLOW_MODE` (`lib/stream/chat-channel/rules.ts`)                 | [Membership](../10-chat/01-channels-and-membership.md)             |
| T17 | Blocking a person                                                                                                         | Stops their messages in every direct chat you share, and files a report | Code              | `POST /api/stream/users/block`                                         | [Messages](../10-chat/04-messages.md)                              |
| T18 | A banned or erased person                                                                                                 | Cannot connect                                                          | Code              | `assertCanMintToken` (`actions/stream/chat/stream.action.ts`)          | [Clients](../40-platform/01-clients-and-tokens.md)                 |
| T19 | Staff read a booking's chat                                                                                               | Only through an open support case, for 24 hours                         | Code              | `CHAT_READ_TTL_MS` (`lib/support/chat-access.ts`)                      | [Support access](../../support/06-chat-access-and-intervention.md) |
| T20 | Familiarise Support joins a chat, visibly                                                                                 | 24, 72 or 168 hours                                                     | Code              | `SUPPORT_CHAT_INTERVENTION_HOURS` (`schemas/support-chat.ts`)          | [Support access](../../support/06-chat-access-and-intervention.md) |
| T21 | Support tickets                                                                                                           | Kept in our own database, never in Stream                               | Code              | `SupportCaseMessage` (`prisma/schema.prisma`)                          | [Support](../../support/01-intake-and-flows.md)                    |

## 2. Video rooms and picture quality

## 3. Recordings

## 4. What Stream charges for

## 5. Minimum prices by quality

## 6. Minimum group size
