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

The host picks one **Screen sharing** choice for each plan. It sets what the room allows and the lowest price the plan may be saved at. "None" is camera only. Once someone has paid and still has a session ahead, the host can raise the choice but not lower it.

| Id  | Rule                                               | None or 720p         | 1080p  | 1440p  | Who can change it | Enforced by                                      | Why                                     |
| --- | -------------------------------------------------- | -------------------- | ------ | ------ | ----------------- | ------------------------------------------------ | --------------------------------------- |
| P1  | One-to-one session, up to 30 minutes               | ₹499                 | ₹599   | ₹899   | Code              | `lib/payments/pricing/floors/one-to-one.ts`      | [Pricing](../../pricing/00-overview.md) |
| P2  | One-to-one session, up to 45 minutes               | ₹799                 | ₹949   | ₹1,399 | Code              | `lib/payments/pricing/floors/one-to-one.ts`      | [Pricing](../../pricing/00-overview.md) |
| P3  | One-to-one session, 60 minutes                     | ₹999                 | ₹1,199 | ₹1,799 | Code              | `lib/payments/pricing/floors/one-to-one.ts`      | [Pricing](../../pricing/00-overview.md) |
| P4  | Webinar seat, up to 60 minutes, unless free        | None ₹349, 720p ₹499 | ₹799   | ₹1,449 | Code              | `lib/payments/pricing/floors/group.ts`           | [Pricing](../../pricing/00-overview.md) |
| P5  | Class seat, for each lesson of up to 60 minutes    | None ₹375, 720p ₹500 | ₹850   | ₹1,450 | Code              | `lib/payments/pricing/floors/group.ts`           | [Pricing](../../pricing/00-overview.md) |
| P6  | Pack, mentorship or monthly plan, for each session | 80% of P1 to P3      | same   | same   | Code              | `MAX_PACK_DISCOUNT_BPS`                          | [Pricing](../../pricing/00-overview.md) |
| P7  | Digital product, unless free                       | ₹99                  | –      | –      | Code              | `lib/payments/pricing/floors/digital-product.ts` | [Pricing](../../pricing/00-overview.md) |

Longer sessions grow by the minute and round up to a whole rupee. A class, a mentorship and a monthly plan cannot be free. A trial can.

## 6. Minimum group size

A host may set the fewest paid people a webinar or class runs for. `lib/booking/min-seats.ts` settles each event once.

```mermaid
flowchart TB
  accTitle: What happens to an event below its minimum group
  accDescr: The host is asked four days before the first session. Enough paid seats or the host's answer confirms the event for good. With no answer three days before, it is cancelled and refunded.
  A["96 hours before the first session"] --> B{"Enough paid people?"}
  B -->|yes| C["Confirmed: it runs"]
  B -->|no| D["Host is asked: run, move or cancel"]
  D --> E{"72 hours before"}
  E -->|"host said run, or enough paid since"| C
  E -->|"no answer, still short"| F["Cancelled, everyone refunded in full"]
```

| Id  | Rule                                                                | Number                      | Who can change it | Enforced by                                                                     | Why                                                      |
| --- | ------------------------------------------------------------------- | --------------------------- | ----------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------- |
| G1  | The minimum a host may set                                          | 3, up to the event's places | Host              | `LOWEST_MIN_SEATS` (`lib/events/capacity.ts`)                                   | It covers the running costs at every screen-share choice |
| G2  | The host is asked this long before the first session                | 96 hours                    | Code              | `MIN_SEATS_ASK_HOURS` (`lib/booking/min-seats-rules.ts`)                        | A day to decide                                          |
| G3  | With no answer and too few people, it is cancelled this long before | 72 hours                    | Code              | `MIN_SEATS_DECIDE_HOURS` (`lib/booking/min-seats-rules.ts`)                     | Buyers hear three days ahead                             |
| G4  | Least time a host has to answer; with less left, the event runs     | 12 hours                    | Code              | `MIN_SEATS_ANSWER_HOURS` (`lib/booking/min-seats-rules.ts`)                     | An event published late is never cancelled by surprise   |
| G5  | People leave after the event was confirmed                          | It still runs               | Code              | `minSeatsStep` (`lib/booking/min-seats-rules.ts`)                               | Late leavers from a webinar are not refunded             |
| G6  | Refund when it is cancelled for low numbers                         | 100%, and no strike         | Code              | The whole-event cancel (`app/api/appointments/[appointmentId]/cancel/route.ts`) | [Cancelling](../../booking/08-cancellation-flow.md)      |

An event that moves to a new date is asked again for that date, unless it was already confirmed. The job runs every three hours, so an event may be settled up to three hours late.
