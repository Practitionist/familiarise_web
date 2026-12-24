# 06. Channel Management

> Who may be in which chat, how a membership change reaches Stream, and what the browser may and may not do to a channel

## Table of Contents

- [One table, one reconciler](#one-table-one-reconciler)
- [Channel Membership Rules](#channel-membership-rules)
  - [4-Part DM & Trial Policy](#4-part-dm--trial-policy)
  - [Booking Context in a Shared DM](#booking-context-in-a-shared-dm)
  - [Server-Side Authorization for Membership Changes](#server-side-authorization-for-membership-changes)
  - [Participant Sources](#participant-sources)
- [How a change reaches Stream](#how-a-change-reaches-stream)
- [Opening a chat from the UI](#opening-a-chat-from-the-ui)
- [Revocation and Derived Membership](#revocation-and-derived-membership)
- [Deprecated & Superseded Approaches](#deprecated--superseded-approaches)

---

## One table, one reconciler

Every managed chat (a pair's DM, a webinar or class chat, a plan's collaborator chat) has one row in the `ChatChannel` table. Its members are never stored: `desiredChatChannelStates` (`lib/stream/chat-channel/desired-state.ts`) derives them from bookings, collaborators and organisation memberships, and `reconcileChatChannels` (`lib/stream/chat-channel/reconcile.ts`) is the one writer of membership, read-only state and deletion at Stream. The table, the marks, the job and the read-only and deletion rules are in [17. Channel Lifecycle](./17-channel-lifecycle.md#the-chatchannel-table).

```mermaid
graph LR
    Door["Booking, payment, collaborator, organisation door"] -->|"markChatDirty(tx) / history trigger"| Mark[ChatChannelDirtyMark]
    Mark -->|fold| Row[ChatChannel row]
    Row -->|"desired state"| Rec[reconcile-chat-channels]
    Open["POST /api/stream/channels/open"] -->|openChatChannel| Rec
    Rec -->|"create, add, remove, freeze, delete"| Stream[(Stream Chat)]
```

---

## Channel Membership Rules

### 4-Part DM & Trial Policy

Familiarise enforces one communication policy across all booking modalities (`lib/stream/dm-eligibility.ts`, `lib/stream/dm-eligibility-statuses.ts`, `lib/stream/chat-channel/desired-state.ts`):

1. **One human pair is one DM channel (`dm-` / `dmo-`)** per scope across all repeat consultations, subscriptions, webinars and classes:
   - **Personal scope**: `dm-${userIdA}-${userIdB}` (ids ordered by UTF-16 code units, `a < b ? [a, b] : [b, a]`, never `localeCompare`; hashed to `dmh-${sha256}` past Stream's 64-character ceiling).
   - **Organisation scope**: `dmo-${sha256(orgId).slice(0, 12)}-${sha256(`${orgId}:${a}:${b}`).slice(0, 36)}` with `custom.organization_id = orgId`.
   - Consultee-to-consultee DMs are refused: `canDirectMessage` needs a consultant to consultee link.
2. **Paid or confirmed bookings only.** A consultation or subscription counts in `DM_ELIGIBLE_STATUSES` (`APPROVED`, `COMPLETED`); `PENDING`, `APPROVED_PENDING_PAYMENT`, `CANCELLED`, `REJECTED` and `EXPIRED` never open a DM. A paid subscription that is `APPROVED` keeps the DM open until 30 days after its paid period ends.
3. **Webinars and classes give both an event chat and host DMs.** A `SCHEDULED` or `COMPLETED` event (`OPENABLE_EVENT_STATUSES`) has the `team` channel `webinar-${id}` / `class-${id}`, and each learner whose seat passes `paidParticipant()` shares a DM with the host and each accepted presenter. An unpaid hold gives neither.
4. **A free trial (`TRIAL`) never grants chat.** `excludeNonDmDirectBooking` drops trial-backed and seat-refunded consultations and subscriptions from DM eligibility, so the desired state requires nobody, and `isInCallChatAllowed("TRIAL")` is false (`lib/meetings/room-ready.ts`).

When no booking in the DM's scope qualifies any more (every booking of the pair cancelled or refunded), the reconciler removes both people. A DM goes read-only 30 days after the pair's last session and reopens on the next booking.

### Booking Context in a Shared DM

Repeat bookings between the same two people share one thread. Opening it posts nothing. When a DM is opened from an appointment, the composer offers a removable "About: <title> · next session …" chip that tags the sender's next message with `booking_appointment_id`, and the tag is rendered only from the server-verified `GET /api/stream/booking-tag` answer, which finds the DM's pair through its `ChatChannel` row. See [04. Chat Implementation](./04-chat-implementation.md#appointment-chat-sheet-and-booking-tag).

### Server-Side Authorization for Membership Changes

Stream's server-side API bypasses its own permission system whenever the API secret is presented, so every membership change is authorized in the application before calling Stream:

- `actions/stream/chat/channel.action.ts` and `lib/stream/event-channel-service.ts` have no `"use server"` directive and cannot be called from the browser. `channel.action.ts` keeps only `createChannel`, for staff custom channels.
- `POST /api/stream/channels/open` enforces `requireApiAuth()`, `streamApiLimiter`, the body schema `openChannelBodySchema` (`schemas/stream-channels.ts`), and `pairBookingContexts` for a DM, so a caller cannot forge another organisation's scope. `openChatChannel` then admits only a person the desired state requires or permits.
- No end-user role creates a channel or changes its structure on `messaging` or `team` (`intendedChatTypeGrants` in `lib/stream/control-plane-contract.ts`, written by `scripts/stream/ensure-chat-type-grants.ts`). `channel_moderator` (hosts, co-hosts, co-instructors and moderator collaborators) deletes any message but edits only its own (once the contract is applied to Stream), and cannot ban, set slow mode or change members, settings or the frozen flag. Reading, posting, reacting, flagging, muting and leaving come from `channel_member`.
- `addMemberToChannel` (`actions/stream/chat/member.action.ts`) refuses every add to a managed channel, staff included, with `DERIVED_CHANNEL_MEMBERSHIP` before any Stream call; DMs stay closed to everyone. `isManagedChannel` (`lib/stream-channel-ids.ts`) is the predicate. The info dialog offers neither **Add Members** nor **Leave** on a managed channel (the reconciler would add a required member back); **Hide** stays.

### Participant Sources

| Chat               | Members the reconciler adds                                                                                                                                                                                      | Kept but never added                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Webinar / class    | The host and `CO_HOST`, `CO_INSTRUCTOR` and `MODERATOR` collaborators as `channel_moderator`; other `ACCEPTED` collaborators; every learner seat that passes `paidParticipant()` (`lib/booking/participants.ts`) | Platform staff; Familiarise Support under a live intervention grant                        |
| Plan collaborators | The host as `channel_moderator`; every `ACCEPTED` collaborator                                                                                                                                                   | `ACTIVE` organisation members whose role holds `messaging.read` or `catalog.manage`; staff |
| DM                 | Both people while the pair shares an eligible booking in the channel's scope                                                                                                                                     | The other person when one side is erased                                                   |

A seat passes `paidParticipant()` when it is `CONFIRMED` or `ATTENDED` with a `SUCCEEDED` payment or none, or `HELD` with a settled capture that is not being returned. A `CANCELLED` or `REFUNDED` seat is never a member, whatever its payment says. In an organisation-scoped chat, anyone whose membership is `SUSPENDED`, `REMOVED` or `ERASED` is excluded, so leaving an organisation loses its chats. See [the decision record](../decisions/2026-12-16-chat-channel-table-and-reconciler.md).

---

## How a change reaches Stream

1. The transaction that changes access writes a `ChatChannelDirtyMark`: the `BookingStatusHistory` trigger for every booking, seat and session transition, and `markChatDirty(tx, marks)` (`lib/stream/chat-channel/dirty-mark.ts`) in the doors the trigger cannot see (payment confirmation, checkout commit, refund intent, plan editors, collaborator accept and ending, organisation and membership transitions, member role change).
2. After the commit the door calls `scheduleChatPass(scope, scopeId)` (`lib/stream/chat-channel/after-commit.ts`), which reconciles that scope within five seconds and never throws. A payment confirmation calls `reconcileChatScopeNow` and `addPaidSeatsToOpenCalls` directly.
3. `reconcile-chat-channels` on the ticker folds whatever marks remain, reconciles rows that are dirty or due for their audit, and retries failed rows with backoff.

A request never adds or removes a chat member itself, so a Stream outage delays a chat change and never loses it.

---

## Opening a chat from the UI

The browser never creates or watches an uncreated channel id. It sends `{ kind: "dm", counterpartyUserId, organizationId }`, `{ kind: "event", eventType, eventId }` or `{ kind: "collab", webinarPlanId | classPlanId }` to `POST /api/stream/channels/open`, which answers `{ channelType, channelId }` or a typed refusal: 403 `FORBIDDEN`, 404 `NOT_FOUND`, 403 `ORG_DEACTIVATED`, 423 `CHANNEL_FROZEN`, 503 `CHAT_UNAVAILABLE`. The chat UI shows the refusal as a toast.

```typescript
const res = await fetch("/api/stream/channels/open", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ kind: "dm", counterpartyUserId, organizationId }),
});
```

A read-only channel shows `FrozenChannelNotice`, whose message follows the channel's `frozen_reason`.

One member never fails the open for the others: an account that Stream has deleted or deactivated is left out of the channel, as a person without messaging consent is (see [07. User Management](./07-user-management.md#batch-user-upsert)). A DM with such a side and no channel yet answers 404 `NOT_FOUND`.

---

## Revocation and Derived Membership

A **managed** channel is one whose roster Postgres derives (`MANAGED_CHANNEL_PREFIXES`: `webinar-`, `class-`, `collab-`, `dm-`, `dmo-`, `dmh-`). Chat membership follows the marks above. Call rooms keep their synchronous revocation: the cancel route, `leaveEventSeat`, a refund, a collaborator ending and an organisation member removal persist a `StreamRevocationOutbox` intent first and drive it inside the request, and `drain-vendor-revocations` retries what failed. The full order is in [17. Channel Lifecycle](./17-channel-lifecycle.md#revoking-access-when-an-entitlement-ends).

---

## Deprecated & Superseded Approaches

- **Per-booking `consultation-{id}` and `subscription-{id}` channels**: replaced by one DM per pair and scope; the booking tag disambiguates.
- **Many writers of chat membership**: `ensureChannelsForAppointment` after payment, `syncUserEventChannels` and the sidebar's "initialise channels" button on login, `createDirectMessageChannel` on approval, `createCollaboratorChannel` on accept, the daily `reconcile-stream-memberships` sweep and the daily `expire-event-channels` slice each added, removed or froze members from their own reading of the rules. Replaced by the `ChatChannel` table and its one reconciler.
- **`chatChannelEnsuredAt`, `Organization.chatRetentionDays` and per-kind retention (90 and 365 days)**: no longer read; one 180-day rule replaces them.
- **Leave on managed chats**: removed from the info dialog, since the reconciler re-adds a required member.
- **Event rosters built from payments or live seats**: both now read `paidParticipant()`, so an unpaid hold never gets chat and a refunded seat never comes back.
- **Client-side `channel.watch()` on uncreated channel ids**: superseded by the open route, which never lets the browser create a channel.

---

## Navigation

- [Previous: 05. Video Implementation](./05-video-implementation.md)
- [Next: 13. Recording & Webhooks](./13-recording-webhooks.md)
- [Troubleshooting](./troubleshooting.md)
