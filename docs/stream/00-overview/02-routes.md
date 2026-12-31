---
title: Chat, video and recording routes
type: reference
audience: engineers who call or change a chat, meeting or recording route
status: live
last-reviewed: 2026-12-24
---

# Chat, video and recording routes

Which route does what, who may call it, and what stops abuse. Token minting is not a route: the browser calls the server actions `tokenProvider` and `chatTokenProvider` ([clients and tokens](../40-platform/01-clients-and-tokens.md)).

## 1. How every route is protected

1. **A signed-in session,** except the webhook route, which checks Stream's signature instead.
2. **A decision from Postgres.** A route never trusts an id or a role the browser sends. It reads the booking and decides.
3. **Rate limits** (`lib/rate-limit.ts`), answered as `429 RATE_LIMITED` with `Retry-After`.

| Limit                       | Applies to                                                                                    | Counted per |
| --------------------------- | --------------------------------------------------------------------------------------------- | ----------- |
| 60 a minute, at the edge    | every `/api/stream/…` path except `/api/stream/webhooks` (`middleware.ts`, not for localhost) | client IP   |
| 1,500 a minute, at the edge | `POST …/join`, a backstop sized for 200 people behind one address                             | client IP   |
| 10 a minute                 | `join` and `host-live`                                                                        | person      |
| 10 a minute                 | `end`, `extend`, `reopen`, `live`                                                             | person      |
| 60 a minute                 | `stage`, `support`                                                                            | person      |
| 30 a minute                 | writes to `qa`                                                                                | person      |
| 10 a minute                 | `remove`                                                                                      | person      |
| 3 in 5 minutes              | `recordings/sync`                                                                             | person      |
| 60 a minute                 | `channels/open`, `booking-tag`, `recordings/uploads/…`, each counted on its own               | person      |

## 2. Room routes

All are under `/api/meetings/[meetingId]/`. The id may be the meeting row id or the Stream call id. Most of them share one guard (`guardMeetingRoute`, `lib/meetings/route-guard.ts`): sign-in, limit, Stream configured (`503`), then `resolveMeetingAccess`, which answers `404` for no meeting and `403` with a `code` for a refusal (`CONSENT_REQUIRED`, `TOO_EARLY`, `SESSION_ENDED`, and others).

| Route                           | Who may call                                | What it does                                           | Its own refusals                                                                                                                                                                |
| ------------------------------- | ------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST join`                     | anyone the access check admits              | adds the caller to the call under their call role      | `409 ROOM_NOT_PROVISIONED`, `403 BOOKING_ENDED` or `COLLABORATION_ENDED`, `503 SEAT_UNVERIFIED` or `COLLABORATION_UNVERIFIED` ([joining](../20-video/02-joining-and-access.md)) |
| `GET validate-access`           | signed in                                   | says whether the caller may enter                      | the access verdict itself                                                                                                                                                       |
| `POST host-live`                | the plan's host, not a co-presenter         | rings the paid seats once a session                    | `403 not_host`                                                                                                                                                                  |
| `POST live`                     | host; a co-presenter from the booked start  | takes a backstage room live                            | `403 not_host`, `403 before_start`                                                                                                                                              |
| `POST end`                      | host or co-presenter                        | ends the call for everyone                             | `403 not_host`, `404`, `503`                                                                                                                                                    |
| `POST reopen`                   | the plan owner, session host or a presenter | gives an ended room a new call                         | `403`, `404`, `409` outside the window or for an end that cannot be reopened, `503`                                                                                             |
| `POST extend`                   | host or co-presenter                        | adds 15 minutes, once                                  | `403 not_host`, `409 SESSION_NOT_EXTENDABLE` or already used, `503 EXTEND_SYNC_PENDING` ([ending](../20-video/03-ending-reopening-and-attendance.md))                           |
| `GET`, `POST qa`                | anyone admitted; moderation needs a host    | the room's questions, pinned banner and room chat      | `403 trial_chat_disabled` or `not_host`, `404` for an expired question or message, `503`                                                                                        |
| `GET`, `POST stage`             | host or co-presenter                        | lists and changes who was brought on stage             | `403 not_host` or `target_is_host`, `409 target_not_ready` ([in the room](../20-video/04-in-the-room.md))                                                                       |
| `POST remove`                   | plan owner, presenter, staff, org operator  | removes a webinar or class attendee for conduct        | `400` for a missing reason or for yourself, `403`, `404`                                                                                                                        |
| `GET support`                   | anyone admitted                             | says where this person asks for help about the session | `404`                                                                                                                                                                           |
| `GET`, `POST recording-consent` | anyone admitted                             | reads and stores a person's answer on recording        | `409 RECORDING_NOTICE_CHANGED` ([consent](../30-recordings/01-consent-and-control.md))                                                                                          |

## 3. Chat routes

All are under `/api/stream/`.

| Route                              | Who may call                                     | What it does                                                                                                                             | Its own refusals                                                                                                  |
| ---------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `POST channels/open`               | someone the channel requires or permits          | opens a DM, event chat or team chat, creating or repairing it                                                                            | `403`, `404`, `423 CHANNEL_FROZEN`, `503 CHAT_UNAVAILABLE` ([channels](../10-chat/01-channels-and-membership.md)) |
| `POST channels/create`             | staff and admins                                 | makes a custom channel that the reconciler does not manage                                                                               | `401`, `403`                                                                                                      |
| `POST channels/preference`         | a member of the channel                          | pins, unpins or hides it for the caller only                                                                                             | `404` when the caller is not a member                                                                             |
| `GET channels/search-appointments` | signed in                                        | finds the caller's conversations by name, plan or date; the New message picker (`mode=people`) covers consultations and mentorships only | `401`                                                                                                             |
| `GET`, `POST unread`               | the signed-in person, for their own row          | reads the unread dot on Messages, and records that they opened Messages ([messages](../10-chat/04-messages.md#the-unread-dot))           | `401`                                                                                                             |
| `GET booking-tag`                  | a party to both the DM and the appointment       | verifies the booking a message is tagged with ([messages](../10-chat/04-messages.md))                                                    | `404`, `503`                                                                                                      |
| `GET search`                       | signed in                                        | finds people the caller shares a booking with                                                                                            | `401`                                                                                                             |
| `GET search-learners`              | someone with an expert profile                   | finds that expert's own learners, for adding to a custom channel                                                                         | `401`, `403`                                                                                                      |
| `POST users/block`                 | someone with a direct chat with the other person | blocks them ([messages](../10-chat/04-messages.md#blocking-a-person))                                                                    | `403`, `404`, `502` partly blocked, `503`                                                                         |
| `GET debug`                        | staff and admins, only under `next dev`          | shows one user's channels and booking counts                                                                                             | `401`, `403`                                                                                                      |

## 4. Recording routes

The rules behind these are on the recording pages. Refusals use the file codes of `lib/documents/file-errors.ts`.

| Route                                                                 | Who may call                                | Page                                                              |
| --------------------------------------------------------------------- | ------------------------------------------- | ----------------------------------------------------------------- |
| `POST /api/stream/recordings/start`, `stop`                           | the expert who owns the session             | [consent and control](../30-recordings/01-consent-and-control.md) |
| `GET /api/stream/meetings/[streamCallId]/recording-info`              | someone the session's recording rules admit | [consent and control](../30-recordings/01-consent-and-control.md) |
| `POST /api/stream/recordings/sync`                                    | signed in, for their own recordings         | [storage](../30-recordings/02-storage-and-retention.md)           |
| `GET`, `PATCH`, `DELETE /api/stream/recordings/[recordingId]`         | play: a viewer; change and delete: a writer | [who may watch](../30-recordings/03-who-may-watch.md)             |
| `…/api/stream/recordings/uploads/…`                                   | the session's host                          | [uploads](../30-recordings/05-uploaded-recordings.md)             |
| `GET`, `PATCH /api/bookings/{webinars,classes}/[id]/recording-source` | the plan owner, staff or admins             | [who may watch](../30-recordings/03-who-may-watch.md)             |
| `GET /api/recordings`                                                 | signed in; `?orgScope=` widens (below)      | [screens](../30-recordings/04-library-and-details-page.md)        |
| The dashboard and appointment recording lists                         | signed in, scoped to their own bookings     | [screens](../30-recordings/04-library-and-details-page.md)        |

`GET /api/recordings` lists the caller's own recordings by default. `?orgScope=<orgId>` lists the whole organisation's for a member with `operations.read`, and only the caller's own for any other member. `?orgScope=all` lists every recording, for staff and admins.

## 5. Operator, organisation and vendor routes

| Route                                                     | Who may call                                                    | What it does                                                                                             |
| --------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET /api/admin/recordings` and `…/refused-orphan-pages`  | back office with `recordings.read`                              | lists recordings, and storage pages a sweep refused                                                      |
| `/api/support/cases/[caseId]/chat/…`                      | back office with `supportChat.read` or `.intervene`             | reads a booking chat for a support case, or joins it                                                     |
| `GET /api/organizations/[orgId]/stream/channels`, `calls` | organisation members with `messaging.read`                      | lists the organisation's chats and calls; each export writes an audit row, best effort for the chat list |
| `GET /api/organizations/[orgId]/recordings`               | organisation members; `?scope=everyone` needs `operations.read` | the organisation's recording library                                                                     |
| `POST /api/stream/webhooks`                               | Stream, proven by signature                                     | [webhooks](../40-platform/03-webhooks-and-jobs.md)                                                       |

## Where in code

- `app/api/meetings/[meetingId]/`, `app/api/stream/`, `app/api/organizations/[orgId]/stream/`, `app/api/support/cases/[caseId]/chat/`
- `lib/meetings/route-guard.ts`, `lib/meetings/access.ts`, `lib/rate-limit.ts`, `middleware.ts`

## Deprecated & Superseded Approaches

- A `?secret=STREAM_SYNC_SECRET` sync route. No route reads that variable.
- `POST channels/create` making event and custom channels for everyone. It makes staff custom channels only.
- A `relationships` flag on user search that also listed unrelated people. The search returns only people the caller shares a booking with.
