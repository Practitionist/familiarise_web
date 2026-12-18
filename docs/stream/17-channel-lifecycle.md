# 17. Channel Lifecycle

> How the `ChatChannel` table and the one chat reconciler own every managed
> channel: which changes mark a channel, who belongs in it, when it goes
> read-only and when it is deleted, and how room access is revoked alongside.

## Table of Contents

- [Two stores, two responsibilities](#two-stores-two-responsibilities)
- [Channel ID taxonomy & 4-Part DM / Trial policy](#channel-id-taxonomy--4-part-dm--trial-policy)
- [Booking context in a shared DM](#booking-context-in-a-shared-dm)
- [The ChatChannel table](#the-chatchannel-table)
- [Dirty marks](#dirty-marks)
- [The one reconciler](#the-one-reconciler)
- [Who is in which chat](#who-is-in-which-chat)
- [Read-only and deletion](#read-only-and-deletion)
- [Opening a chat](#opening-a-chat)
- [Revoking access when an entitlement ends](#revoking-access-when-an-entitlement-ends)
- [Organisation wind-down completion](#organisation-wind-down-completion)
- [Stream's per-request & rate-limit ceilings](#streams-per-request--rate-limit-ceilings)
- [Security surface rules](#security-surface-rules)
- [Testing map](#testing-map)
- [Deprecated & Superseded Approaches](#deprecated--superseded-approaches)

---

## Two stores, two responsibilities

Stream Chat is the system of record for message content and channel state:
messages, read state, and membership live only on Stream, and a deleted channel
is unrecoverable. Postgres is the system of record for entitlements and
scheduling truth: who booked what, when the last slot ends, and which
organization's retention dial applies. Neither store can answer the other's
questions — a Postgres appointment proves the _right_ to be in a channel, not
that the channel exists, and a Stream channel proves nothing about why it was
created. Every mechanism in this document exists to manage the boundary between
the two: creation copies entitlements forward into Stream, expiry retires
channels once their entitlements are historic, and the sync repairs drift in
one direction only — Postgres decides, Stream obeys.

## Channel ID taxonomy & 4-Part DM / Trial policy

Every channel ID is derived deterministically from domain entities (`lib/stream-channel-ids.ts`, `lib/stream-utils.ts`) using UTF-16 code-unit ordering (`a < b ? [a, b] : [b, a]`, never `localeCompare`) and capped at Stream's 64-character ceiling. `MANAGED_CHANNEL_PREFIXES` lists the prefixes whose membership Postgres derives: `webinar-`, `class-`, `collab-`, `dm-`, `dmo-` and `dmh-`. Every channel under those prefixes has a `ChatChannel` row the chat reconciler owns, and `addMemberToChannel` refuses manual adds to them. `isManagedChannel` in `lib/stream-channel-ids.ts` is the predicate. The legacy `consultation-` and `subscription-` prefixes are **not** managed, and neither are support channels or the legacy underscore event ids (`webinar_`, `class_`), because Postgres cannot derive their rosters.

Channel provisioning and eligibility follow a strict **4-Part DM & Trial Policy** (`lib/stream/dm-eligibility.ts`, `lib/stream/dm-eligibility-statuses.ts`):

1. **One human pair = one DM channel (`dm-` / `dmo-`)**:
   - Personal B2C conversations between a consultant and consultee use `dm-${userIdA}-${userIdB}` (or `dmh-${sha256}` when $> 64$ chars) with no `organization_id` field.
   - Enterprise B2B conversations scoped to an organization use `dmo-${sha256(orgId).slice(0, 12)}-${sha256(`${orgId}:${a}:${b}`).slice(0, 36)}` and stamp `organization_id: orgId` on the channel's custom data.
   - Consultee-to-consultee peer DMs are never permitted (`canDirectMessage` requires a consultant ↔ consultee link).
2. **Paid/confirmed gate (`DM_ELIGIBLE_STATUSES`)**:
   - `DM_ELIGIBLE_STATUSES = ["APPROVED", "COMPLETED"]`.
   - `APPROVED_PENDING_PAYMENT` and `PENDING` are excluded — no DM channel can be created, searched, or opened until payment succeeds or an appointment is approved without pending payment.
3. **Webinars & Classes provision both the group event channel and a 1:1 personal DM**:
   - Confirmed enrollment (`OPENABLE_EVENT_STATUSES = ["SCHEDULED", "COMPLETED"]`) provisions both the shared `team` channel (`webinar-${id}` / `class-${id}`) **and** a 1:1 DM (`dm-` / `dmo-`) between the hosting consultant and each confirmed enrollee (`hasWebinarLink`, `hasClassLink`).
   - `ACCEPTED` `Collaborator` co-hosts (profile not deleted) are required members of the group channel, and a DM that comes from a webinar or class needs a paid seat, the event chat's own rule.
4. **A free trial never grants chat**. Three separate checks enforce it:
   - **No provisioning.** A trial's mark resolves to no channel: the fold creates a DM row only for an eligible consultation or subscription.
   - **No DM eligibility.** `canDirectMessage` and `pairBookingContexts` exclude any consultation or subscription whose appointment is a `TRIAL` or whose client seat is `REFUNDED` (`excludeNonDmDirectBooking` in `lib/stream/dm-eligibility-statuses.ts`), whatever status the booking row carries. A relationship that consists only of a trial therefore never opens a DM, and a trial never keeps an existing DM alive.
   - **No in-call chat.** `isInCallChatAllowed("TRIAL")` is false (`lib/meetings/room-ready.ts`). `app/meetings/[id]/components/MeetingRoom.tsx` hides the chat and Q&A tabs, and the stage Q&A route (`app/api/meetings/[meetingId]/qa/route.ts`) answers 403 with `trial_chat_disabled`.

## Booking context in a shared DM

All bookings between a `(consultant, consultee, orgScope)` pair share one DM, and opening it from an appointment posts nothing. The composer offers a removable booking chip that tags the sender's next message with `booking_appointment_id`; the tag is rendered only from the server-verified `GET /api/stream/booking-tag` answer. See [04. Chat Implementation](./04-chat-implementation.md#appointment-chat-sheet-and-booking-tag).

## The ChatChannel table

Postgres records every managed channel that should exist in one table, `ChatChannel` (`prisma/schema.prisma`, migration `20261218230000_chat_channel`). Members are never stored: they are derived from bookings, collaborators and memberships each time the row is reconciled. A row holds:

| Column                                                                         | Meaning                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                                                                         | `DIRECT` (a pair's DM), `EVENT` (a webinar or class chat, Stream type `team`) or `PLAN_TEAM` (a plan's `collab-` chat)                                                                                               |
| `streamChannelId`                                                              | The Stream id, unique. Only the owner columns of the kind are set (`chat_channel_scope_matches_kind`)                                                                                                                |
| `webinarId`, `classId`, `webinarPlanId`, `classPlanId`                         | The owner of an `EVENT` or `PLAN_TEAM` row; `SetNull`, so a deleted owner leaves a row the reconciler still deletes at Stream                                                                                        |
| `userLowId`, `userHighId`, `organizationId`                                    | The pair of a `DIRECT` row (lower id first) and its scope (null is personal). `chat_channel_one_per_pair_and_scope` allows one row per pair and scope; a `dmo-` row whose organisation was deleted leaves that index |
| `revision`, `dirtyAt`, `dueAt`, `attempts`, `lastError`, `reconciledAt`        | Reconcile state. A folded mark bumps `revision`; the reconciler settles a row only at the revision it read                                                                                                           |
| `streamCreatedAt`, `lastSessionEndsAt`, `frozenAt`, `frozenReason`, `purgedAt` | What the reconciler last confirmed at Stream. `frozenAt` and `frozenReason` are set together (`chat_channel_frozen_has_reason`)                                                                                      |

## Dirty marks

`ChatChannelDirtyMark` is an append-only table: "the chat of this appointment, plan, organisation, person or channel may have changed". A mark is written in the transaction that changed access, and the reconciler folds marks onto `ChatChannel` rows and deletes them. It is an insert with no shared key, so two Serializable payment transactions for one webinar never conflict over it.

- **Bookings.** The statement-level trigger `chat_mark_dirty_from_booking_history` on `BookingStatusHistory` writes one `APPOINTMENT` mark per appointment of every inserted batch. Every guarded booking, seat and session transition writes a history row (`appendHistory` in `lib/booking/transitions.ts`, `appendSeatHistory` in `lib/booking/seat-history.ts`), the consultant no-show claim included.
- **Explicit doors.** `markChatDirty(tx, marks)` (`lib/stream/chat-channel/dirty-mark.ts`, free of runtime Prisma so client components can reach the booking transitions) is called inside the transaction of each door the trigger does not cover: payment confirmation in `handlePaymentSuccess` and the checkout commit (a held seat becomes paid by the payment row alone), a refund intent (`persistRefundRevocationInTx`, a `USER` mark for the payer), the webinar and class plan editors (a plan mark), a collaborator accept and ending (`planChatMark`), organisation and membership transitions and a member role change (`ORGANIZATION` marks, with the person when one is named), and the erasure scrub (a `USER` mark for the person, in the transaction that sets `erasedAt`, and again when an already-erased person is scrubbed).
- **After the commit.** A door that marked a scope calls `scheduleChatPass(scope, scopeId)` (`lib/stream/chat-channel/after-commit.ts`), which runs `reconcileChatScopeNow`: it folds that scope's marks and reconciles up to ten resulting rows inside five seconds. It never throws, and a pool timeout is a warning with no Sentry event; the mark is committed, so the job finishes the work.
- **Existing data.** `scripts/stream/backfill-chat-channel-marks.ts` writes marks for existing bookings and plans: dry run by default, `--apply` to write, run by the owner. `--list-unmanaged` reads Stream only and prints managed channels that have no `ChatChannel` row, for the owner to review; the job never touches those. Adopting them into the ledger was not built, because production starts on a new, empty Stream app.

## The one reconciler

`reconcile-chat-channels` (`reconcileChatChannels` in `lib/stream/chat-channel/reconcile.ts`) is the one job that writes chat membership, read-only state and deletion. It is registered once in `lib/cron/cleanup-registry.ts`, runs on the ticker every 90 minutes at offset 65 (no tick at 5 to 60 minutes has room under `MAX_TARGETS_PER_TICK` on every day), takes 30 rows a run with a 24-second timeout, and holds a fail-closed `withCronLock` lease. Its idle probe answers true while a mark or a due row exists (`dueChatChannelWhere`).

1. **Fold** (Postgres only). Up to 200 marks are read in id order and grouped by scope. Each group resolves to channels outside any transaction (`resolveChatScope` in `marks.ts`): an `APPOINTMENT` mark creates the pair's `DIRECT` row for a DM-eligible 1:1 booking, or the `EVENT` row and a host DM row per paid seat for an event, and dirties every presenter DM of the appointment's people; a plan mark creates the `PLAN_TEAM` row when a collaborator is accepted and dirties the plan's event chats and the named collaborator's DMs; `ORGANIZATION`, `USER` and `CHANNEL` marks dirty existing rows only. One transaction then creates the missing rows, bumps `revision`, sets `dirtyAt` and `dueAt`, and deletes exactly the marks it read.
2. **Reconcile due rows** (`dueAt <= now`, dirty rows first). `desiredChatChannelStates` reads Postgres once per kind for the batch with joined statements, then one `queryChannels` reads the batch at Stream (members past the first page are paged with `queryMembers`). Per row: a missing channel is created with the required members who can be synced (`upsertUsersToStream` drops anyone without messaging consent); otherwise missing required members are added, members neither required nor permitted are removed (platform staff and `system-` users never; Familiarise Support only once no live intervention grant names the channel), channel roles are corrected, and the read-only state is applied with one `updatePartial({ set: { frozen, frozen_reason } })`. A channel past its purge date gets the same roster and freeze first, then the delete (below).
3. **Settle** with `updateMany({ where: { id, revision } })`. A count of 0 means a mark was folded meanwhile; the row runs once more and is otherwise left due.

Failures and limits:

- A failed row keeps `dirtyAt`, adds an attempt and retries after `5 minutes × 2^attempts`, at most a day. It never gives up; rows at five attempts or more are counted in the ops digest's _Access revocations_ section.
- A 429 or an open breaker ends the run at once, spending no attempt on the rows not yet tried. At most 100 read-only writes go out per run.
- **Brake.** On an audit (a row with no `dirtyAt`) a verdict that would remove more than half of a channel's people writes nothing, records `lastError = "braked"` and raises one standing finding. A dirty row carries a known Postgres change, so a whole-event cancel is not braked.
- Without Stream's keys the fold still runs, nothing is attempted at Stream, every row stays due, and one standing finding a day says so.
- The pending-age gauges `chatMarks` and `chatDirty` (`lib/cron/pending-ages.ts`) report the oldest unfolded mark and the oldest dirty row.

## Who is in which chat

`desiredChatChannelStates` (`lib/stream/chat-channel/desired-state.ts`) is the one place that says who belongs.

| Kind        | Required (added when missing)                                                                                                                                                                                                                                                                                                                                                  | Permitted (kept, never added)                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `EVENT`     | The host (profile not deleted) and `CO_HOST`, `CO_INSTRUCTOR` and `MODERATOR` collaborators as `channel_moderator`; other `ACCEPTED` collaborators; every learner seat that passes `paidParticipant()` on an appointment that is not deleted and has a session                                                                                                                 | Platform staff; Familiarise Support under a live grant                                                            |
| `PLAN_TEAM` | The host as `channel_moderator`; every `ACCEPTED` collaborator                                                                                                                                                                                                                                                                                                                 | `ACTIVE` members of the plan's organisation whose role holds `messaging.read` or `catalog.manage`; platform staff |
| `DIRECT`    | Both people while the pair shares an eligible booking in the channel's scope: a consultation or subscription in `APPROVED`/`COMPLETED` (not a trial, client seat not refunded), or a webinar or class in `SCHEDULED`/`COMPLETED` where one is the host or an accepted presenter and the other holds a paid seat. With no such booking nobody is required, so both people leave | The other person when one side is erased                                                                          |

An organisation-scoped channel also excludes anyone whose membership in that organisation is `SUSPENDED`, `REMOVED` or `ERASED`, so a person who left cannot reopen its chats. A webinar or class seat an organisation paid for (`AppointmentParticipant.organizationId`) counts, in the event chat and in the host and presenter DMs, only while the buyer stays in that organisation. The DM takes the plan's organisation when it has one, else the sponsor's, and a departure mark from the sponsor reaches those chats. Personal chats are unaffected.

An erased person is neither required nor permitted anywhere. An event or team chat drops them and stays open for everyone else. A `DIRECT` channel with an erased side keeps the other person, read-only (`MEMBER_ERASED`), and is never created or reopened.

## Read-only and deletion

A **live session** is an occurrence with `deletedAt` null, not tentative and not `CANCELLED` or `RESCHEDULED`; future sessions count. `lastSessionEndsAt` is the latest live session of every booking that makes the channel eligible in its own scope (a `DIRECT` pair's personal and organisation channels follow their own bookings), a paid subscription's plan end while it is `APPROVED`, a booking with no session its request time, and a class with no session its scheduling period end.

| Reason, strongest first | When                                                                 | Reopens                                            |
| ----------------------- | -------------------------------------------------------------------- | -------------------------------------------------- |
| `MEMBER_ERASED`         | a `DIRECT` side is erased or deleted                                 | never                                              |
| `ORG_DEACTIVATED`       | the channel's organisation is `DEACTIVATED` or deleted               | when it is active again                            |
| `MAINTENANCE`           | a room of the event is maintenance-frozen and not yet recovered      | on recovery                                        |
| `EVENT_CANCELLED`       | the event is cancelled, deleted or gone                              | never                                              |
| `DORMANT`               | 30 days after the last session for a DM, 7 for an event or team chat | when a new session moves `lastSessionEndsAt` later |

The reason is written to the channel as `frozen_reason`, and `components/chat/FrozenChannelNotice.tsx` says which rule closed the conversation. Only a `DIRECT` channel going from open to `DORMANT` gets the archive notice, sent before the freeze: Stream answers a send into a read-only channel with 201 and stores nothing, so no code may treat a successful send as stored. A channel and its history are deleted 180 days after its last session (`CHAT_HISTORY_RETENTION_DAYS`), for every kind and organisation, and never while its newest message is younger than 180 days. A recent message postpones only the delete: the roster and the freeze apply at once.

The delete is ordered with any reopen by the row's Postgres lock (`SELECT … FOR UPDATE` on `ChatChannel`, in one short transaction):

1. The reconcile freezes the channel.
2. Eligibility is read fresh from Postgres.
3. Under the lock, at the revision the run read, the channel is read fresh from Stream. It must still be frozen, with no message younger than 180 days.
4. Only then is it hard-deleted, and the row is settled in the same transaction.

Every unfreeze takes the same lock at its own revision, so nobody can reopen a channel between the final check and the delete. A booking after deletion revives the row and the reconciler creates an empty channel under the same id. No Stream retention policy is set.

An erasure and a reconcile that reopens the person's DM are ordered by the erasure's `USER` mark, committed with `erasedAt`; the erasure's Stream step freezes the person's one-to-one chats after that commit. A reconcile that read the pair before the commit ends in one of three ways:

1. The mark is folded before its reopen: the reopen's row lock finds a newer revision, so the row is read again, sees the erased side and stays read-only (`MEMBER_ERASED`).
2. The mark is folded after the reopen and before the settle: the settle's revision check fails, and the row runs again at once and is made read-only.
3. The mark is folded after the settle: the fold leaves the row dirty, and the pass that folded it, or the next, makes it read-only.

The reconciler is the only writer that reopens a channel, so such a DM is open at most until the mark is folded and its row reconciled, which the next job run (every 90 minutes) does.

## Opening a chat

`POST /api/stream/channels/open` resolves the target (a DM pair and scope through `pairBookingContexts`, an event, or a plan's team chat) and calls `openChatChannel`, which computes the desired state for the target and refuses anyone it neither requires nor permits:

- 403 for such a caller;
- 404 for a missing target, or an event that is not `SCHEDULED`/`COMPLETED` or is soft-deleted;
- `ORG_DEACTIVATED` for a deactivated organisation's team chat, staff exempt.

It then inserts the row when absent and reconciles it inline. That write admits the caller again from its own read, and adds a permitted caller to a team chat in the same pass, before the revision check. A role lost while the write runs is removed by that pass's re-run or by the revocation's own pass. It answers `{ channelType, channelId }` only when the channel exists and the caller was admitted, or 423 `CHANNEL_FROZEN` for a read-only team chat. A plan's team chat needs one person; only a direct message needs two. Staff open a team chat but no event chat or DM they hold no place in. The route then shows the conversation for the caller, so a hidden DM comes back. Opening also repairs a channel missing its counterpart, because the inline reconcile adds every required member. `POST /api/stream/channels/create` makes staff custom channels only; the chat create dialog opens an event's chat through the open route. The meeting room mirror (`lib/meetings/mirror-room-chat.ts`) resolves the DM's scope with the ledger's rule (`bookingOrgId`, so a funded booking on a personal plan posts into the organisation's thread), and posts only while that channel's `ChatChannel` row exists, is not read-only and is not deleted. It never creates a channel.

## Revoking access when an entitlement ends

Postgres decides who may be in a channel or a room, and Stream obeys. Every action that ends a seat or a booking persists a revocation intent first, drives it inside the request (except the parked-consultation sweep, which only persists), and leaves the rest to the retry sweep. It does not depend on the affected user's browser doing anything.

1. **Intent first.** The action writes the obligation through `lib/stream/access-revocation.ts` before any lookup or Stream call, inside the transaction that ends the seat where the action has one:
   - The appointment cancel route (`app/api/appointments/[appointmentId]/cancel/route.ts`) and `leaveEventSeat` (`lib/booking/seat-leave.ts`) write one `SEAT_ACCESS_REVOKE` row per user, keyed by the appointment, with `persistSeatRevocationInTx(tx, appointmentId, userIds)`. The rows go through the transaction's own client, right after the statement that ends the seats, so the seats and the owed rows commit or roll back together: a function killed right after the commit still leaves every row owed, and a refused or failed transaction leaves none. Both transactions run under a retry wrapper, and a retried attempt re-runs the insert from scratch; the open-row unique index and the re-arm-then-insert shape of `enqueueStreamRevocationRetries` keep it to one open row per user. For a whole webinar or class the users are exactly the client seats the cancel's own transaction moved to `CANCELLED`, which `transitionParticipantSeats` (`lib/booking/participants.ts`) returns from the same statement that releases them. A seat checkout that landed between the pre-lock roster read and the lock is therefore revoked, and a seat that had already ended before the cancel (an attendee who left, or a seat refunded earlier) is not: its own door wrote and drove its row then. For a 1:1 the user is the consultee. After the commit and the refund work, each door calls `revokeEndedSeatAccess(appointmentId, userIds, generation)` with the generation its transaction returned, which drives the rows and settles only that generation, so a row another writer re-armed meanwhile stays owed. A retried 1:1 click that replays an already-committed cancel runs no transaction, so it calls `revokeEndedSeatAccess` without a generation, which persists the consultee's row first and then drives it. A repeated whole-event cancel answers `409 NOT_CANCELLABLE` and revokes nothing; the rows its first click committed are still owed, and `drain-vendor-revocations` drives them after their two-minute grace.
   - The parked-consultation sweep (`cancelAgedParkedConsultations` in `lib/booking/parked-consultation-sweep.ts`) only persists the client's row with `persistSeatRevocation` after its cancel commits and never drives it. It runs inside the 20-second money job `expire-stale-requests`, and the booking has no confirmed session left, so `drain-vendor-revocations` removes the access after the two-minute grace.
   - `refundBookingPayment` (`lib/payments/operations/booking-refund.ts`) owes a revocation only when the refund ends the seat. A `keepSeat` refund, or a `keepSeatIfPartial` refund that leaves part of the payment refundable once it settles, owes none; a retry answered by its dedupe key applies the decision its refund stored. Otherwise it owes one `REFUND_ACCESS_REVOKE` row keyed by the `Refund` row id (`planId`) with the payer as `userId`. The internal and credits rails write that row inside the same Serializable transaction that commits the refund and stamps the seat `REFUNDED`, through the transaction's own client (`persistRefundRevocationInTx`), so the refund, the stamp and the owed row commit or roll back together and a function killed right after the commit still leaves the row owed. A retried transaction re-runs the insert from scratch, and the open-row unique index keeps it to one row. On the gateway rail the decision waits for the refund to settle: the transaction that moves the row to `SUCCEEDED`, whether it is the live call's, the refund webhook's or the `reconcile-refunds` job's, decides from the stored seat intent (`settleRefundSeatTx`) and writes the stamp and the row with it, so a `PENDING` refund owes nothing yet and a refund that fails never ends the seat. A replay applies nothing new, except on the credits rail, whose replay persists the row after the fact. The live call then drives the row with `revokeRefundedSeatAccess({ refundId, payerUserId }, generation)`, settling only the generation its transaction wrote; a webhook or job settle leaves the row to the sweep. Each remaining `REFUNDED` seat becomes a `SEAT_ACCESS_REVOKE` row, except one that an open `SEAT_ACCESS_REVOKE` row for that appointment and user already owes, whatever the booking's status (`seatsWithoutOpenSeatIntent`). The cancel route, `leaveEventSeat` and the parked-consultation sweep write that row before their refund work starts, and the first two drive it themselves at the end of the request; the sweep never abandons a seat row, so a skipped seat is still revoked, and the same Stream removals run once per request instead of twice. For example, an attendee who leaves a free webinar seat leaves two rows, the seat row and the refund row, and Stream is asked to remove them from the channel, the host DM and each room once. Other doors that cancel or refund write no seat row: an admin refund, the trial cancel route (through `refundCancelledTrial`), the moderation and maintenance cancels, and the expiry sweeps. Their seats, and a seat whose earlier row has already settled, are written and driven by the refund path like any other refunded seat; at worst a seat whose access is already gone gets one extra, harmless removal.
   - A fresh intent's `nextRetryAt` sits two minutes out, so the sweep does not race the request that wrote it.
2. **The drive.** For each user the join gate no longer admits (a paid seat for a webinar or class, a live seat on an active booking for a one-to-one), the drive removes, in this order:
   - the `webinar-` or `class-` channel;
   - each host and accepted-presenter DM that `isDmContextEligible` says the pair no longer shares in that DM's scope (personal for `dm-`/`dmh-`, the organization for `dmo-`). A refunded direct booking no longer counts toward that (`excludeNonDmDirectBooking`), and a second booking between the same pair keeps the thread open. The chat reconciler converges both channels again on the booking's own mark;
   - every room the appointment provisioned, paged 50 `Meeting` rows at a time. A Postgres end stamp such as `session_timeout` does not seal a room at Stream, so only Stream's own `ended_at`, read when a removal is refused, excuses one.
     The channel and DM removals get at most half of the slice, so a stalled chat API never starves the room removals. The request spends at most 8 seconds on Stream; each sweep attempt spends at most 20, and never past the sweep's own run deadline (point 5). A row is marked `SUCCEEDED` only once every part has landed.
   - Staff are never revoked. The drive skips the plan owner, every accepted collaborator and each occurrence's host (the people `lib/meetings/access.ts` admits as host), even if one of them also holds a seat.
   - Room progress is durable. Rooms are scanned in `(createdAt, id)` order. After a budget-limited attempt, `StreamRevocationOutbox.resumeAfter` on each still-owed `SEAT_ACCESS_REVOKE` row holds the last room up to which that user is confirmed removed, and the next attempt starts after it. Re-enqueueing a row (a re-bought seat) resets `resumeAfter`, a saved room that no longer exists restarts the scan from the first room, and the cursor write is skipped if the row changed meanwhile (it matches on `updatedAt`). Without this, a class with seven rooms at 5 seconds per removal would never get past the first four.
3. **The grant fence.** A `/join` that passed its check before a cancel committed could re-add the member after the drive removed it. So `/join` (also when a Stream write after the membership write throws), the post-capture room pre-add (`addPaidSeatsToOpenCalls` in `lib/meetings/seat-call-members.ts`, in a `finally`) and room provisioning (`provisionAppointmentMeeting`) call `fenceSeatGrants` after writing membership. It returns `{ verified: true, lost }` or `{ verified: false }`. A seat holder in `lost` gets `revokeEndedSeatAccess` again, and `/join` answers 403 `BOOKING_ENDED`. When the seat read fails the fence is unverified: it persists `SEAT_ACCESS_REVOKE` rows for the users it just granted (the sweep re-checks them), reports once to Sentry, and `/join` answers 503 `SEAT_UNVERIFIED` to a non-host, so an unconfirmed client is never admitted. A host is admitted as normal. The fence and the drive both exclude staff, so neither removes a host or crew member. Room provisioning creates the Stream call with its seat holders as members before it saves the `Meeting` row, and the drive finds rooms only through `Meeting` rows. So when that save fails (the caller is refused on the re-check, maintenance began, or the database is down), `provisionRoom` calls `releaseUnsavedRoom`, which removes the members it just added from that call within 5 seconds, unless a concurrent provision has saved a row for the same call id. It is best effort and never replaces the original error; the join route re-adds anyone Postgres still admits.
4. **The table.** The `kind` column of `StreamRevocationOutbox` (`StreamRevocationKind`) is `ERASURE_REVOKE` (the default, used by the DPDP erasure scrub), `COLLAB_REVOKE`, `EVENT_CHANNEL_REMOVE`, `DM_REMOVE`, `ORG_REVOKE`, `SEAT_ACCESS_REVOKE` or `REFUND_ACCESS_REVOKE`. `planId` holds each kind's target: the plan for the two collaborator kinds, the organization for `ORG_REVOKE`, the appointment for `SEAT_ACCESS_REVOKE` and the `Refund` row for `REFUND_ACCESS_REVOKE`. Nothing writes `EVENT_CHANNEL_REMOVE` or `DM_REMOVE`, and the sweep settles any left at once, since the chat reconciler owns chat membership; no code writes `counterpartUserId`. The database enforces the shape with the CHECK `stream_revocation_retry_owner` and allows one open row per target through the partial unique index `stream_revocation_retry_open_key` (both in `prisma/sql/check-constraints.sql`), so a cancel and a refund of the same seat share one row. Enqueueing against an open row re-arms it, so a row that hit its attempt cap cannot swallow a new revocation. Every write gives the row a fresh `nextRetryAt`, which names its generation: a request settles only the generation it wrote, and the sweep records an attempt only if the row still holds the `attempts` and `nextRetryAt` it read, so a row re-armed mid-attempt stays owed without losing an attempt.
5. **The retry sweep.** `drain-vendor-revocations` (`scripts/cleanup/retry-moderation-enforcement.ts`, every 30 minutes on the ticker) drains rows whose attempts are below the cap through `redriveAccessRevocation`, which treats a target Postgres has since re-granted as settled: a re-accepted collaborator, a re-enrolled seat, a DM pair that is eligible again, or a member who rejoined the organization. Otherwise it redoes the work. The sweep stops starting revocation rows once `SWEEP_START_DEADLINE_MS` (16 seconds, `lib/cron/run-deadline.ts`) has passed since the run began, and bounds each in-flight row by that deadline because the ticker aborts a job request at about 24 seconds. It does not start a `SEAT_ACCESS_REVOKE` or `REFUND_ACCESS_REVOKE` row with less than 5 seconds (`MIN_SEAT_REVOCATION_SLICE_MS`) of that deadline left, so a sliver of time never spends one of the row's attempts. Unstarted rows stay due for the next run.
6. **Attempts, missing keys and retention.** The waits between attempts come from `lib/retry/backoff.ts` (1 minute, 5 minutes, 30 minutes, 2 hours, then 8 hours). `EVENT_CHANNEL_REMOVE`, `DM_REMOVE` and `ORG_REVOKE` give up at `REVOCATION_ATTEMPT_CAP` (6, `lib/stream/revocation-retry-policy.ts`). The kinds in `UNCAPPED_REVOCATION_KINDS` (`SEAT_ACCESS_REVOKE`, `REFUND_ACCESS_REVOKE`, `ERASURE_REVOKE`, `CONDUCT_CALL_BLOCK` and `COLLAB_REVOKE`) never give up: giving up would leave someone access the database already took away, so past the cap they retry once a day. The crossing raises one Sentry error, and the ops digest's _Access revocations_ section counts every row still owed past the cap, and separately every `COLLAB_REVOKE` row not yet done with the age of the oldest. When Stream's keys are missing or refused (`isStreamConfigured()` is false), no vendor call happens. The request's drive leaves every intent owed (`STREAM_UNCONFIGURED`), and the sweep leaves Stream rows and `STREAM` vendor erasures due without spending an attempt; it counts those erasures rather than fetching them, so they cannot fill the page ahead of other vendors' rows. Organisation-member removal follows the same rule: `revokeMemberStreamAccess` (`lib/stream/org-access-revocation.ts`) reports the removal incomplete, so `removeMember` queues an `ORG_REVOKE` row, and that row spends no attempt while the keys are missing. The run reports `streamUnconfigured` with a 207. The sweep's warning goes through `reportStandingFinding`, so it reaches Sentry at most once a day across all instances. The request drive's warning reaches Sentry at most once an hour per instance. `prune-system-job-executions` deletes a settled access row 30 days after it settled.
7. **Collaborator endings.** Every ending of an accepted collaborator (removal, leaving, lost standing, removal from the organisation) writes its `COLLAB_REVOKE` row and a plan chat mark inside the ending transaction: `endCollaboration` (`lib/collaborators/ending.ts`) calls `persistCollaboratorRevocationInTx` and `markChatDirty`. After the commit `afterCollaborationEnded` drives the rooms through `revokeCollaboratorAccess` inside an 8-second budget, settling only the generation it wrote, and schedules the chat pass; the chat reconciler takes the person out of the team and event chats unless an organisation role or a paid seat keeps them. An invitation that was never accepted writes no row. The full sequence is in [the collaborators' Stream chat page](../collaborators/04-stream-chat-integration.md#revocation).
8. **Org member removal.** `revokeMemberStreamAccess` (`lib/enterprise/member-removal.ts`) revokes the member's Stream tokens issued before the removal (`revokeUserToken` with a cutoff), removes them from the member lists of the organization's live and upcoming calls, and removes them from the organization's channels. `tokenRevoked` is now reported truthfully, and an incomplete result queues `ORG_REVOKE`. The wind-down drain (`jobs/stream/wind-down-deactivated-orgs.ts`) passes the membership's `updatedAt` as the cutoff, so a re-run never revokes a token the member legitimately minted after rejoining. The call-member removal is safe against a rejoin because the meeting join route re-adds anyone Postgres still admits.
9. **The client re-mints.** `providers/StreamProviderImpl.tsx` wraps each SDK's token provider in `sdkTokenProvider`. The first call serves the cache, and every later call clears the cached token and mints a fresh one, because the SDK only asks again to replace a token Stream refused as expired or revoked. A revoked member then reconnects only if the server still mints them a token.

**Worked example (illustrative).** Hannah hosts a class and Priya holds a seat. The host cancels the whole class on Mon 2026-10-26 at 10:00 IST. The cancel route commits and writes a `SEAT_ACCESS_REVOKE` row (target the class appointment, user Priya) before any Stream call. The drive removes Priya from `class-<id>`; she also has a second paid consultation with Hannah in the personal scope, so `isDmContextEligible` returns true and she stays in the DM. It then removes her from the class's rooms. If Stream returns a 5xx on the second room, the route still answers success, and the row stays owed until the 30-minute sweep finishes the remaining room.

## Organisation wind-down completion

The ticker queues `wind-down-deactivated-orgs` (`jobs/stream/wind-down-deactivated-orgs.ts`) at 03:55, 04:55 and 05:55 UTC. Each slice rotates across at most two organizations and ten removed memberships using separate persisted id bounds. For each deactivated organisation it ends the organisation's live calls, then records `STREAM_ORG_WOUND_DOWN` only once every `ChatChannel` row tagged with the organisation reads read-only or deleted and none is dirty. The deactivation's own transition marked those chats, so the chat reconciler makes them read-only; the wind-down never freezes a channel itself. Recording purge claims `EXPIRED` with status, pointer and purchase guards before vendor deletion; a lost claim, an active transfer, a full ten-recording slice or a failed pointer cleanup withholds `STREAM_ORG_RETENTION_COMPLETE`. Unexpected member-removal, circuit-breaker and recording-delete errors share one invocation reporter, flushed once with a bounded sample.

## Stream's per-request & rate-limit ceilings

`lib/stream/batch.ts` and our background jobs enforce three hard Stream ceilings:

1. **`queryChannels` returns at most 30 channels per call (`QUERY_CHANNELS_PAGE_LIMIT = 30`).**
   Asking for `limit: 100` still returns 30 rows. `queryChannelsPaged` pages at
   the real 30-row cap, advances `offset` by the number of rows returned, sorts
   by `created_at` ascending (a stable sort order, unlike `last_message_at`
   which shifts during multi-page walks), and stops at Stream's maximum `offset`
   of 1000 (`truncated: true`).
2. **`channel.create()` and `upsertUsers()` accept at most 100 members per request.**
   `createChannel` and the reconciler's create pass the first 100 members via
   `createMemberChunk` (the creator first) and add the rest in 100-member batches
   via `addRemainingMembers`; member adds, removals and role changes go 100 at a time.
3. **`UpdateChannelPartial` shares an app-wide 300 a minute.** The reconciler sends
   at most 100 read-only writes a run and writes only when the channel's `frozen`
   or `frozen_reason` differs from the desired state.
4. **Batch deletion rate limits (`DeleteChannels: 60/min`, `DeleteUser: 60/min`).**
   The reconciler deletes one channel per row, at most 30 a run; `scripts/stream/stream-sync.ts`
   pauses `10_000ms` between 100-user chunks.
5. **`UpdateChannel` (member adds, removals, role changes), `QueryMembers` and `UpdateUsers` share 300 a minute each.**
   A DM row costs one or two of each; a full 200-seat event row at most three of
   each, and a moved row is run once more in the same run. A `429` from any of
   them, the user sync included, ends the run with nothing settled, and the next
   run or after-commit pass resumes the rows still due.

## Security surface rules

- **`actions/stream/chat/channel.action.ts` and `lib/stream/event-channel-service.ts` must NEVER carry `"use server"`.**
  Stream's server-side SDK bypasses all permission checks when given the API
  secret. Keeping internal channel-creation and service primitives out of
  `"use server"` modules prevents browsers from invoking them as unauthenticated
  RPC endpoints.
- **Users create no channel and leave no managed channel.** Every managed channel is created by the reconciler; the channel info dialog offers no **Leave** on a managed channel (membership is derived, so a leave would be undone), and **Hide** stays.
- **`actions/stream/chat/member.action.ts` (`addMemberToChannel`) refuses adds to managed channels.**
  Every caller adding to a managed (Postgres-derived) channel, staff included, receives the typed refusal `DERIVED_CHANNEL_MEMBERSHIP` (403) as a value, before any Stream call. Staff reach a team chat through the open route. DMs stay closed to everyone. The channel info dialog (`components/chat/ChannelInfoAndManageDialog.tsx`) hides **Add Members** and **Clear chat** on managed channels, because truncate wipes the thread for every member; before this, the consultant in a DM could wipe both sides.
- **`actions/stream/chat/user.action.ts` enforces actor checks and PII stripping.**
  Browser-initiated calls require an authenticated session (`requireAuthenticatedStreamActor`),
  filter out users without `STREAM_DATA_PROCESSING` consent (`droppedIds`), and
  strip `email` fields (`stripStreamUserEmails`) from returned Stream user objects.
  The payload it sends to Stream is built only by `toStreamUser()` and carries no email; `stripStreamUserEmails` remains for users whose older Stream copy has not yet been scrubbed by `stream-sync`.

## Testing map

| Suite                                                   | Pins                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `__tests__/stream/chat-channel-desired-state.test.ts`   | Reason precedence; the 30-day, 7-day and 180-day boundaries; `nextDueAt`; the purge guard on the newest message; required and permitted members per kind                                                                                                                                                     |
| `__tests__/stream/chat-channel-reconcile.test.ts`       | An emptied DM gets both people back; removal with permitted and staff kept; the brake on audits only; a moved revision runs again; a 429 ends the run; no Stream without keys; the dormancy notice before the freeze; purge waits for the newest message; the after-commit pass never reports a pool timeout |
| `__tests__/stream/chat-channel-open-route.test.ts`      | 200, 403, 423, staff and organisation operators on the open route; the create dialog's request parsed by the route's schema                                                                                                                                                                                  |
| `__tests__/db/stream/chat-channel-schema.db.test.ts`    | The CHECKs, the pair index, `SetNull`, the trigger (one mark per appointment, none for null, rollback, pinned `search_path`), and two Serializable buyers of one webinar both committing                                                                                                                     |
| `__tests__/db/stream/chat-channel-reconcile.db.test.ts` | Every seat shape's membership, the last-session rules, the organisation and collaborator cases, the fold, and the backfill                                                                                                                                                                                   |
| `__tests__/db/stream/chat-channel-erasure.db.test.ts`   | An event chat drops an erased seat and reopens while a DM with an erased side stays read-only; a reopen racing an erasure ends read-only whether the erasure's mark folds before the reopen or after the settle; a repeated scrub marks again                                                                |
| `__tests__/schema/chat-channel-ledgers-unread.test.ts`  | No source reads or writes a chat ledger the contract migration drops                                                                                                                                                                                                                                         |
| `__tests__/stream/access-revocation.test.ts`            | Intent-first seat and refund revocation, room paging, the grant fence and re-grant detection                                                                                                                                                                                                                 |

---

## Deprecated & Superseded Approaches

- **Creators, the dashboard sync, the daily membership reconciler and the expiry job**: `createWebinarChannel`, `createClassChannel`, `createDirectMessageChannel`, `createCollaboratorChannel`, `ensureChannelsForAppointment` and its `chatChannelEnsuredAt` sweep, `syncUserEventChannels`, `reconcile-stream-memberships` (events and team chats only, DMs skipped) and `expire-event-channels` (freeze at 7 days, DMs at 90, delete at 90 or 365 days or an organisation's `chatRetentionDays`, a 5,000-pair scan) each held part of the membership and lifecycle rules, with four `chatFrozenAt` ledgers and two caches. An emptied DM was never repaired, an operator was thrown out of a team chat on the next roster diff, a removed member could reopen an organisation DM, a frozen team chat never reopened, and DMs that existed only through an event seat never aged. Replaced by `ChatChannel`, the dirty marks and the one reconciler.

- **Per-Booking `consultation-*` and `subscription-*` Channels**: Retired in favor of one canonical 1:1 DM channel per `(consultant, consultee, orgScope)` pair (`dm-<a>-<b>` / `dmo-<orgHash>-<pairHash>`), with per-booking context carried by the verified booking tag on a message. The legacy `consultation-` and `subscription-` prefixes are no longer in `MANAGED_CHANNEL_PREFIXES`; nothing sweeps them.
- **Client-Cooperative Revocation via the Sync Gates**: Revocation once depended on the affected user's browser running `syncUserEventChannels`, behind a server `initialSyncCompletedUsers` set, a `stream_sync_<id>` session flag and a `force` parameter. Replaced by synchronous revocation on the mutating action, the `StreamRevocationOutbox` queue and the chat reconciler. Delete any residue of those gates.
- **Unfreeze-on-Open for Collaborator Channels**: `createCollaboratorChannel` used to set `frozen: false` on every open, which undid wind-down and moderation freezes. It is now get-or-create only, and the open route refuses a frozen channel.
- **Server-Posted Booking Cards (`booking-ctx-`, `system-booking-context`)**: Opening a DM from an appointment used to post a receipt card as a server user named "Familiarise". People read it as a support message, it showed a Get help link and a duplicate title line, its date was the first session rather than the next, and it was written for both people even when nobody replied. Replaced by the booking tag on the sender's next message. Old cards in Stream are hidden by `CustomMessage`, and `LEGACY_BOOKING_CONTEXT_USER_ID` survives only for that and to keep the user out of DM member counts.
- **DM "Clear chat" for the Consultant**: Truncate on a 1:1 DM wiped the thread for both sides. It is no longer offered on any managed channel.
- **Trial Session (`TRIAL`) Chat Channels & DMs**: Retired. Free trials no longer provision channels or unlock DMs, and the DM gate excludes trial-backed bookings.
- **Unpaid (`APPROVED_PENDING_PAYMENT`) DM Provisioning**: Removed from `DM_ELIGIBLE_STATUSES` so chat opens strictly after payment confirmation (`APPROVED`, `COMPLETED`).
- **Unpaginated `queryChannels({ limit: 100 })` Sweeps**: Replaced by `queryChannelsPaged` (`lib/stream/batch.ts`) paging at Stream's 30-channel hard limit sorted by `created_at` ascending.

---

**See also:** [06. Channel Management](./06-channel-management.md) for the
membership policy and sync signature; [09. Background Sync](./09-background-sync.md)
for scheduled sweeps; [troubleshooting.md](./troubleshooting.md) for
operational diagnostics.
