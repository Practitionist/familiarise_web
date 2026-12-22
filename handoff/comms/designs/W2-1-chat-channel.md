## Status first

- **The document file was not written.** This agent runs in a read-only mode that forbids creating any file, including in the scratchpad, so `/tmp/claude-0/s/560398072242/scratchpad/designs/W2-1-chat-channel.md` does not exist. The full document is below under "DOCUMENT"; save it to that path as is.
- `origin/dev` was already at the remote head (`e4dc5c351`, checked with `git ls-remote`), so no fetch ran. Everything was read with `git show origin/dev:<path>`.
- No Stream API or Stream MCP call was made, read or write. Stream's capabilities come from its public documentation and from the installed SDK's type files (`stream-chat` 9.54.4).
- Nothing was built or run. Every Stream behaviour the design relies on is listed as a drill in section 6.

## Five most important design choices

1. **No member table.** Intended members are derived from existing rows (seats, collaborators, organisation memberships, plan owner) at reconcile time; `ChatChannel` stores identity, reconcile state and the applied read-only state only.
2. **The dirty marker is a second, append-only table (`ChatChannelDirtyMark`), not a column updated in business transactions.** Payment confirmation and checkout run Serializable, and an update of one shared channel row by every buyer of the same webinar would add serialization failures to a money path.
3. **Marks are written two ways.** One statement-level trigger on `BookingStatusHistory` covers every booking, seat and session transition (including the no-show claim); the remaining doors call one function, `markChatDirty(tx, …)`.
4. **Read-only state is derived, not stored as a fact.** One function gives a reason (dormant, organisation deactivated, member erased, maintenance, event cancelled); a channel reopens only when no reason is left, which is what makes "reopens on a new booking" safe.
5. **PR 1 is the whole cut-over; PR 2 is the contract plus same-direction leftovers.** The repo's own rule is that a drop never ships in the same release as the cut-over, so PR 1 must stop every read and write of the six columns PR 2 drops.

## Open owner questions (detail in section 6 of the document)

| # | Question | Recommended answer | Size | Priority |
|---|---|---|---|---|
| Q1 | Is a second, append-only marker table beside `ChatChannel` acceptable? | Yes | S | P1, blocks PR 1 |
| Q2 | What does "kept 180 days" count from, and is Stream's own message-retention policy used? | Channel deleted 180 days after its last session, never while a message is younger than 180 days; no Stream policy now | M | P1 |
| Q3 | First reconcile on the shared development Stream app writes at scale. Approve the drill and the run? | Yes, drill first, 10 channels a run for the first day | S | P1 |
| Q4 | When every booking of a pair is cancelled or refunded, remove both people from the DM, or only the learner as today? | Both | S | P2 |
| Q5 | After someone leaves or is removed from an organisation, do they keep that organisation's chats? | No | M | P2 |
| Q6 | Does a DM from a webinar or class need a paid seat? Today an unpaid hold qualifies. | Paid seat | S | P2 |
| Q7 | Active subscription, no session for 30 days: does the DM go read-only? | No, stay open until the paid period ends plus 30 days | S | P2 |
| Q8 | Do soft-deleted sessions count towards "last session"? (the open decision in #3445) | No, live sessions only | S | P2 |
| Q9 | Event chat and team chat keep the 7-day read-only rule, and team chat reopens when a new session is scheduled? | Yes | S | P3 |
| Q10 | Remove "Leave" on managed chats and keep "Hide"? | Yes | S | P3 |
| Q11 | Should deletion wait while a dispute or support case is open on the chat? | Not in these two PRs | M | P3 |

---

# DOCUMENT

# W2-1: one `ChatChannel` table and one reconciler

Read against `origin/dev` at `e4dc5c351` on 16 December 2026. Bound by `AGENTS.md`, `prisma/AGENTS.md`, `lib/cron/AGENTS.md`, `lib/booking/AGENTS.md` and `.claude/skills/stream/SKILL.md`. The owner's decision (one table, one reconciler, DM read-only at 30 days, history kept 180 days, two pull requests) is taken as given.

## 1. Current state, from code

### 1.1 Channel kinds that exist

| Kind | Stream type | Id format | Custom fields | Managed today |
|---|---|---|---|---|
| Direct message, personal | `messaging` | `dm-<a>-<b>` when it fits 64 characters, otherwise `dmh-<40 hex of sha256("<a>-<b>")>`. Two uuid ids give 76 characters, so every current pair is `dmh-`. Ids ordered by code unit (`getDmChannelId`, `lib/stream-utils.ts`) | none, or `dm_consultant_user_id` / `dm_consultee_user_id` when made through the create route's consultation or subscription arm | Yes (`MANAGED_CHANNEL_PREFIXES`) |
| Direct message, organisation scope | `messaging` | `dmo-<16 hex of sha256(orgId)>-<24 hex of sha256("<a>-<b>")>` | `organization_id` | Yes |
| Webinar or class chat | `team` | `webinar-<Webinar.id>`, `class-<Class.id>` | `name` (plan title), `created_by_id` (host), `webinar_id` or `class_id`, `organization_id` (`bookingOrgId`: plan first, then appointment), `cooldown: 3` at 100 members or more | Yes |
| Plan team chat ("collab") | `messaging` | `collab-<webinar\|class>-<planId>` (`collabChannelId`) | `name` ("<title> - Collaborators"), `<planType>_plan_id`, `is_collaborator_channel: true`, `organization_id` (plan's) | Yes |
| Staff custom channel | `team` | a new uuid | `custom: true`, `name` | No |
| Legacy per-booking | `messaging` | `consultation-<id>`, `subscription-<id>` | varies | No, nothing mints them |
| Legacy underscore events | `team` | `webinar_<id>`, `class_<id>` | varies | No, swept by a one-off script |

There is no organisation-wide channel and no support channel. "Organisation channels" are the three managed kinds carrying `organization_id`. Support is the Stream user `familiarise-support` joining an existing booking chat under a `SupportCaseChatAccess` grant of kind `INTERVENE`. In-call chat has no channel of its own; `lib/meetings/mirror-room-chat.ts` copies messages into the session's DM or event chat.

### 1.2 Who is a member today, and which rule grants it

| Channel | Member | Rule and where it lives |
|---|---|---|
| Event chat | Host | Plan owner (`plan.expertProfile.userId`); creator and `channel_moderator`. `eventParticipantsAmong` requires the profile not deleted |
| Event chat | Co-host, co-instructor, moderator collaborator | `Collaborator.status = ACCEPTED`, profile not deleted; `channel_moderator` (`MODERATOR_COLLABORATOR_ROLES` = `CO_HOST`, `CO_INSTRUCTOR`, `MODERATOR`) |
| Event chat | Other collaborators | `ACCEPTED`; plain member |
| Event chat | Paid seat, sponsored seat | `paidParticipant()` (`lib/booking/participants.ts`), role not `COLLABORATOR`, appointment not deleted with at least one occurrence, event `SCHEDULED` or `COMPLETED`, inside retention. A sponsored seat passes the same predicate (no payment, or a `SUCCEEDED` one) |
| Event chat | Organisation roles | None by role alone |
| Team chat | Host, accepted collaborators | `createCollaboratorChannel` roster |
| Team chat | Organisation owner, maintainer, manager | `collabChannelAccess` (`lib/stream/channel-access.ts`): `ACTIVE` membership with `messaging.read` or `catalog.manage` on the plan's live organisation. Added only when they open it, and removed again by the next `createCollaboratorChannel` diff or by their own session sync, because neither roster includes them |
| DM | The two people | `canDirectMessage` / `pairBookingContexts` (`lib/stream/dm-eligibility.ts`): expert and learner sharing a consultation or subscription in `APPROVED` or `COMPLETED` (not a trial, seat not `REFUNDED`); or host or `PRESENTER` collaborator and a learner holding a **live** seat (`HELD` counts) on a `SCHEDULED` or `COMPLETED` event. Learner to learner never |
| Any managed | Platform staff | `addMemberToChannel` (`actions/stream/chat/member.action.ts`), audited through `recordOpsAction`; nothing ever removes them |
| Any managed | `familiarise-support` | `joinIntervention` / `leaveIntervention` (`lib/stream/support-intervention.ts`) |

### 1.3 Every writer

**Creates a channel**

| File | Function | Called from |
|---|---|---|
| `actions/stream/chat/channel.action.ts` | `createChannel`, `createDirectMessageChannel`, `createWebinarChannel`, `createClassChannel`, `createConsultationChannel`, `createSubscriptionChannel`, `createCollaboratorChannel` | routes and the functions below |
| `lib/stream/event-channel-service.ts` | `writeEventChannelMember` (create on miss), behind `addUserToEventChannel` and `grantEventChannelMember` | open route, payment step, session sync, collaborator grant |
| `lib/payments/webhooks/ensure-channels.ts` | `ensureChannelsForAppointment` (event chat add plus a host DM per buyer) | `handlePaymentSuccess` in `lib/payments/webhooks/handlers.ts` (detached promise), `lib/payments/checkout/orchestrate.ts` (`scheduleAfter`), `scripts/payments/reconcile-orphaned-confirmations.ts` (sweep on `Appointment.chatChannelEnsuredAt IS NULL`) |
| `app/api/bookings/consultations/[consultationId]/route.ts`, `app/api/bookings/subscriptions/[subscriptionId]/route.ts` | `createDirectMessageChannel` after approval | request |
| `lib/stream/collaborator-access.ts` | `grantCollaboratorAccess` → `ensureCollaboratorChannel`, `joinEventChannels` | `lib/collaborators/service.ts` after an accept |
| `lib/meetings/mirror-room-chat.ts` | `mirrorChatMessageToStreamChannel`, `mirrorAnsweredQuestionToStreamChannel` call `createChannel` for the DM with no eligibility check and its own organisation rule (plan only) | meeting routes |
| `app/api/stream/channels/open/route.ts` | `handleDmChannelOpen`, `handleEventChannelOpen`, `handleCollabChannelOpen` | request |
| `app/api/stream/channels/create/route.ts` | four event arms and the staff custom arm | request |
| `actions/stream/chat/member.action.ts` | `addMemberToChannel` (staff `channel.create()`) | request |

**Adds members**: `tryAddToExistingChannel` and `writeEventChannelMember` (event-channel-service); `addRemainingMembers` (`lib/stream/batch.ts`); `handleDmChannelOpen` (`addMembers([userId, counterpartyUserId])`) and `handleCollabChannelOpen` (`addMembers([userId])`); `createCollaboratorChannel` (diff); `syncUserEventChannels` (`actions/stream/chat/event-channel.action.ts`: self-heal event adds and collab `addMembers`); `joinEventChannels`; `addMemberToChannel`; `joinIntervention`.

**Removes members**: `removeUsersFromEventChannel` (event-channel-service); `removeFromDm`, `removeFromSeatDm`, `removeFromEventChannel` in `lib/stream/access-revocation.ts` (seat and refund drives); `removeFromPlanChat` (`lib/stream/collaborator-access.ts`, unconditional on the team chat); `createCollaboratorChannel` (diff); `removeStaleManagedChannels` inside `syncUserEventChannels`; `reconcileChannel` in `lib/stream/membership-reconciler.ts` (job `reconcile-stream-memberships`, events and team chats only, skips every DM); `removeMemberFromTargetChannels` in `lib/stream/org-access-revocation.ts`; `leaveIntervention`; and the browser itself, `handleLeaveChannel` in `components/chat/ChannelInfoAndManageDialog.tsx` (`channel.removeMembers([client.userID])`).

**Freezes, unfreezes, deletes**

| File | Function | Ledger it stamps |
|---|---|---|
| `jobs/stream/expire-event-channels.ts` | `freezeEvents` (7 days after the last session) | `Webinar.chatFrozenAt`, `Class.chatFrozenAt` |
| same | `applyDmFrozen` (freeze at 90 days dormant, unfreeze on return) | `Consultation.chatFrozenAt`, `Mentorship.chatFrozenAt`, read as a maximum across the pair |
| same | `deleteChannelBatch` (`hard_delete: true`) at 90 days (events, or the organisation's value) and 365 days (DMs, or `Organization.chatRetentionDays`) | none |
| `jobs/stream/wind-down-deactivated-orgs.ts` | `freezeSingleEventTarget`, `freezeOrgDmChannels` | event ledgers only; DMs and team chats unstamped |
| `lib/stream/erased-user-chats.ts` | `freezeOneToOneChats` | none; found through the erased user's Stream membership |
| `actions/maintenance/drain-sessions.ts` | `setChannelsFrozenState`, `unfreezeChannelsAfterMaintenance` | `Meeting.maintenanceChannelFrozenAt`, `Meeting.maintenanceChannelRecoveredAt` (a fifth ledger) |

**Caches and cursors**: `lib/stream-cache.ts` holds three per-instance caches: `channelExistsCache` (2 minutes), `membershipCache` (1 minute), `userSyncCache` (5 minutes). `providers/StreamProviderImpl.tsx` holds a browser-side `clientSyncCompletedUsers` set. Two job checkpoints exist: a Stream `created_at` keyset for `reconcile-stream-memberships` and `{events, dm}` for `expire-event-channels`.

**Other channel writes that stay**: `syncSupportBoundary` (`lib/stream/support-boundary.ts`, `config_overrides`), `sendSystemMessage`, `hide` and `show` in the preference and open routes.

### 1.4 Faults found while tracing

| # | Fault | Where |
|---|---|---|
| F1 | The DM scan stops deleting at 5,000 bookings and stops unfreezing reliably beyond it (`MAX_DM_PAIRS_PER_RUN`, ordered by `requestedAt`) | `loadDmPairs`, `jobs/stream/expire-event-channels.ts` |
| F2 | DMs that exist only because of a webinar or class seat are never made read-only and never deleted; the scan reads consultations and subscriptions only | same |
| F3 | A second 5,000 cap on the organisation path (`ORG_STREAM_SURFACE_LIMIT`) | `loadOrgStreamSurfaces`, `lib/stream/org-access-revocation.ts` |
| F4 | Maintenance recovery sets `frozen: false` on an event chat whatever else froze it (dormant, organisation wound down) | `actions/maintenance/drain-sessions.ts` |
| F5 | A team chat frozen 7 days after a plan's last session never reopens when a new session is scheduled; the open route answers 423 "cannot be reopened" | `createCollaboratorChannel`, open route |
| F6 | An organisation operator is admitted to a team chat on open and removed by the next roster diff | 1.2 above |
| F7 | A removed organisation member can reopen an organisation DM: removal is one-off, and `canDirectMessage` has no membership test | `revokeMemberStreamAccess`, open route |
| F8 | `EVENT_CHANNEL_REMOVE` and `DM_REMOVE` have redrive arms and no writer | `lib/stream/access-revocation.ts`, `lib/stream/revocation-intents.ts` |
| F9 | Retention end dates count soft-deleted occurrences in two places and not in the third (the open decision in #3445) | sync, `eventParticipantsAmong`, expire job |

## 2. Target schema

### 2.1 Member table: no

Intended members are a function of rows Postgres already holds and already constrains. A member table would be a second copy that needs its own sync, which is the reconciler `AGENTS.md` forbids. Three facts have no row of their own, and none needs a table:

- **Staff added by hand**: kept as today, the reconciler never removes a platform `ADMIN` or `STAFF` user.
- **Support**: `SupportCaseChatAccess` is the row.
- **A person who "left"**: there is no such state on a managed chat. "Leave" is removed and "Hide" stays (Q10).

What the table must add is the pair for a DM. `dmh-` and `dmo-` ids are hashes, so today nothing can tell from a channel id who should be in it. That is why the daily reconciler skips every DM and why #2774 cannot be repaired by a job.

### 2.2 `ChatChannel` (PR 1)

```prisma
/// Our record of one Stream chat channel that should exist. Members are derived, never stored.
model ChatChannel {
  id              String          @id @default(uuid(7)) @db.Uuid
  kind            ChatChannelKind
  /// Stream channel id. The Stream type follows `kind`: EVENT is `team`, the others `messaging`.
  streamChannelId String          @unique @db.VarChar(64)

  // What it belongs to: only the columns of its kind are set.
  webinar       Webinar?     @relation(fields: [webinarId], references: [id], onDelete: SetNull)
  webinarId     String?      @unique @db.Uuid
  class         Class?       @relation(fields: [classId], references: [id], onDelete: SetNull)
  classId       String?      @unique @db.Uuid
  webinarPlan   WebinarPlan? @relation(fields: [webinarPlanId], references: [id], onDelete: SetNull)
  webinarPlanId String?      @unique @db.Uuid
  classPlan     ClassPlan?   @relation(fields: [classPlanId], references: [id], onDelete: SetNull)
  classPlanId   String?      @unique @db.Uuid
  /// DIRECT: the pair, lower id first.
  userLow       User?        @relation("ChatChannelUserLow", fields: [userLowId], references: [id], onDelete: SetNull)
  userLowId     String?      @db.Uuid
  userHigh      User?        @relation("ChatChannelUserHigh", fields: [userHighId], references: [id], onDelete: SetNull)
  userHighId    String?      @db.Uuid
  /// DIRECT: part of the key, null is personal. EVENT and PLAN_TEAM: the tag Stream carries.
  organization   Organization? @relation("ChatChannelByOrg", fields: [organizationId], references: [id], onDelete: SetNull)
  organizationId String?       @db.Uuid

  // Reconcile state
  revision     Int       @default(0)
  dirtyAt      DateTime? @db.Timestamptz(3)
  dueAt        DateTime? @default(now()) @db.Timestamptz(3)
  attempts     Int       @default(0)
  lastError    String?   @db.Text
  reconciledAt DateTime? @db.Timestamptz(3)

  // What the reconciler last confirmed at Stream
  streamCreatedAt   DateTime?         @db.Timestamptz(3)
  lastSessionEndsAt DateTime?         @db.Timestamptz(3)
  frozenAt          DateTime?         @db.Timestamptz(3)
  frozenReason      ChatFrozenReason?
  purgedAt          DateTime?         @db.Timestamptz(3)

  createdAt DateTime @default(now()) @db.Timestamptz(3)
  updatedAt DateTime @updatedAt @db.Timestamptz(3)

  @@index([dueAt])
  @@index([organizationId, kind])
  @@index([userLowId])
  @@index([userHighId])
}

enum ChatChannelKind { DIRECT  EVENT  PLAN_TEAM }
enum ChatFrozenReason { DORMANT  EVENT_CANCELLED  ORG_DEACTIVATED  MEMBER_ERASED  MAINTENANCE }
```

Column notes:

| Column | Meaning |
|---|---|
| `revision` | Bumped each time a mark is folded onto the row. The reconciler settles only if it is unchanged since its read (CAS in `WHERE`) |
| `dirtyAt` | Time of the oldest mark not yet reconciled. Dirty rows go first; its age is the health gauge |
| `dueAt` | When the row next needs a look: now for a dirty row, the next rule deadline (read-only, delete), the next audit, or a retry. Null once purged |
| `streamCreatedAt` | Set when the reconciler creates or first sees the Stream channel. Replaces `channelExistsCache` and `Appointment.chatChannelEnsuredAt` |
| `lastSessionEndsAt` | The value the 30-day and 180-day rules were last computed from. Kept so a row whose parent or person is gone can still be deleted on time |
| `frozenAt`, `frozenReason` | The read-only state last applied at Stream. Replaces the four `chatFrozenAt` ledgers |
| `purgedAt` | Stream channel hard-deleted. The row stays as a tombstone and is revived by a new booking |

Foreign keys are `SetNull`, so a hard-deleted parent or account leaves an orphan row the reconciler deletes at Stream, instead of blocking the delete or losing track of the channel.

Constraints in the migration, since Prisma cannot express them:

```sql
ALTER TABLE "ChatChannel" ADD CONSTRAINT "chat_channel_scope_matches_kind" CHECK (
  CASE "kind"
    WHEN 'DIRECT' THEN num_nonnulls("webinarId","classId","webinarPlanId","classPlanId") = 0
      AND ("userLowId" IS NULL OR "userHighId" IS NULL OR "userLowId" < "userHighId")
    WHEN 'EVENT' THEN num_nonnulls("webinarId","classId") <= 1
      AND num_nonnulls("webinarPlanId","classPlanId","userLowId","userHighId") = 0
    WHEN 'PLAN_TEAM' THEN num_nonnulls("webinarPlanId","classPlanId") <= 1
      AND num_nonnulls("webinarId","classId","userLowId","userHighId") = 0
  END);
ALTER TABLE "ChatChannel" ADD CONSTRAINT "chat_channel_frozen_has_reason"
  CHECK (("frozenAt" IS NULL) = ("frozenReason" IS NULL));
ALTER TABLE "ChatChannel" ADD CONSTRAINT "chat_channel_attempts_not_negative" CHECK ("attempts" >= 0);
CREATE UNIQUE INDEX "chat_channel_one_per_pair_and_scope"
  ON "ChatChannel" ("userLowId","userHighId","organizationId") NULLS NOT DISTINCT
  WHERE "kind" = 'DIRECT' AND "userLowId" IS NOT NULL AND "userHighId" IS NOT NULL;
ALTER TABLE "ChatChannel" ENABLE ROW LEVEL SECURITY;
```

The pair index is the Postgres-side guard against a change to `getDmChannelId` minting a second channel for one pair. That happened once (the `localeCompare` re-keying recorded in `lib/stream-utils.ts`).

### 2.3 `ChatChannelDirtyMark` (PR 1)

```prisma
/// Append-only: "the chat of this booking, plan, organisation, person or channel may have changed".
/// Written in the transaction that changed it; the reconciler folds marks onto ChatChannel and deletes them.
model ChatChannelDirtyMark {
  id        String         @id @default(uuid(7)) @db.Uuid
  scope     ChatDirtyScope
  scopeId   String         @db.Uuid
  /// Narrows an APPOINTMENT, plan or ORGANIZATION mark to one person's channels.
  userId    String?        @db.Uuid
  createdAt DateTime       @default(now()) @db.Timestamptz(3)
}
enum ChatDirtyScope { APPOINTMENT  WEBINAR_PLAN  CLASS_PLAN  ORGANIZATION  USER  CHANNEL }
```

No foreign keys and no index beyond the primary key (uuid v7, so `ORDER BY id` is arrival order). Row-level security on.

**Why a table and not a `dirtyAt` update on `ChatChannel`.** `handlePaymentSuccess` and `lib/payments/checkout/commit/index.ts` run `Serializable` under `withSerializableRetry`. Every buyer of one webinar would update the same event row, and two Serializable transactions that update one row cannot both commit, so each concurrent pair would fail and retry in the money path. An insert with no shared key cannot conflict. It also means a door never has to work out which channels a booking touches. It names the scope in one statement and the reconciler resolves it outside the money transaction.

This is the "dirty-mark plus a sweep" shape `prisma/AGENTS.md` rule 4 names. It is not an outbox in the repo's sense: no payload, no status, no retry of its own. Retry state lives on `ChatChannel`. So it does not take the `<Thing>Outbox` name or the `drain-…-outbox` job name.

The trigger, in the same migration:

```sql
CREATE FUNCTION chat_mark_dirty_from_booking_history() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO "ChatChannelDirtyMark" ("id", "scope", "scopeId")
  SELECT uuidv7(), 'APPOINTMENT', s."appointmentId"
  FROM (SELECT DISTINCT "appointmentId" FROM new_rows WHERE "appointmentId" IS NOT NULL) s;
  RETURN NULL;
END $$;
CREATE TRIGGER chat_mark_dirty_from_booking_history
  AFTER INSERT ON "BookingStatusHistory"
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION chat_mark_dirty_from_booking_history();
```

`BookingStatusHistory` is the audit row every guarded transition already writes in its own transaction: `appendHistory` in `lib/booking/transitions.ts` for consultation, subscription, webinar, class, occurrence and trial, and `appendSeatHistory` in `lib/booking/seat-history.ts` for seats. One trigger there costs no round trip, needs no change to the booking helpers or their test mocks, and cannot be forgotten by a new door.

Considered and rejected: triggers on every access table (`Collaborator`, `OrgMembership`, `Organization`, `User`, `Payment`, `Refund`, `AppointmentOccurrence`). Ten hidden triggers, some on money tables, are more than the problem needs when each of those areas already has one choke-point function to put an explicit call in.

### 2.4 How the four ledgers map

| Old ledger | Becomes | How it is filled |
|---|---|---|
| `Webinar.chatFrozenAt`, `Class.chatFrozenAt` | `frozenAt` and `frozenReason` on the `EVENT` row | The first reconcile reads the channel's `frozen` flag at Stream, computes the reason, stamps the row, and writes to Stream only when the two differ |
| `Consultation.chatFrozenAt`, `Mentorship.chatFrozenAt` (maximum across the pair's bookings) | `frozenAt` and `frozenReason` on the one `DIRECT` row for that pair and scope | same |

The old stamps are not copied. Their only job was to avoid redundant `UpdateChannelPartial` calls (the 300 a minute incident). The new row does that by comparing with a Stream read (a `QueryChannels` call, which has a far higher limit), and the freeze time itself is not used by any rule.

### 2.5 Migration order

**PR 1, expand** (`prisma/migrations/20261216120000_chat_channel/`): the two enums and two tables, the constraints and index above, the function and trigger, row-level security. Nothing is dropped.

**PR 1, backfill**: `scripts/stream/backfill-chat-channel-marks.ts`, a one-off the owner runs after the migration is applied. It is dry-run by default with `--apply`, in batches of 500. It inserts marks only: one `APPOINTMENT` mark for every non-deleted appointment that holds a DM-eligible consultation or subscription or an event in `SCHEDULED` or `COMPLETED`, and one plan mark for every plan with an accepted collaborator. It writes no channel row and makes no Stream call. The job turns marks into rows at its own bounded pace. This follows `.claude/skills/schema/references/this-repo.md`: a backfill is a batched script after the expand migration, never a statement in it. It is not a job, so `AGENTS.md` §1.1 does not apply. The model is `scripts/stream/backfill-call-member-role.ts`. Re-running it is harmless.

**PR 1, cut-over**: after PR 1 no code reads or writes any column PR 2 drops.

**PR 2, contract** (`…_chat_channel_ledgers_contract/`), hand-started by the owner, merged only once PR 1 has been live in production, the marks table has drained and no `ChatChannel` row has `reconciledAt IS NULL`:

| Dropped | Notes |
|---|---|
| `Consultation.chatFrozenAt`, `Mentorship.chatFrozenAt`, `Webinar.chatFrozenAt`, `Class.chatFrozenAt` | the four ledgers |
| `Appointment.chatChannelEnsuredAt` and `@@index([chatChannelEnsuredAt, deletedAt, createdAt])` | replaced by the mark and `streamCreatedAt` |
| `Organization.chatRetentionDays` | one 180-day rule for everyone. No route or screen writes it today; three files read it |
| `StreamRevocationOutbox.counterpartUserId` | `DM_REMOVE` only |
| `StreamRevocationKind` values `EVENT_CHANNEL_REMOVE`, `DM_REMOVE` | delete the remaining rows of those kinds, recreate the type, the `stream_revocation_retry_owner` CHECK without its `DM_REMOVE` clause, and the `stream_revocation_retry_open_key` index |

No table goes away. `StreamRevocationOutbox` stays for call rooms, token revocation, conduct blocks and erasure. `Meeting.maintenanceChannelFrozenAt` and `maintenanceChannelRecoveredAt` stay, because they are the maintenance window's own bookkeeping.

## 3. The reconciler

New module `lib/stream/chat-channel/`, four files:

| File | Exports |
|---|---|
| `rules.ts` | `DM_READ_ONLY_AFTER_DAYS = 30`, `EVENT_READ_ONLY_AFTER_DAYS = 7`, `CHAT_HISTORY_RETENTION_DAYS = 180`, `LIVE_AUDIT_INTERVAL_MS`, `FROZEN_AUDIT_INTERVAL_MS` |
| `marks.ts` | `markChatDirty(tx, marks)`, `foldChatDirtyMarks(opts)` |
| `desired-state.ts` | `desiredChatChannelStates(rows, now)` |
| `reconcile.ts` | `reconcileChatChannels(opts)` (the job), `reconcileChatScopeNow(scope, opts)`, `openChatChannel(userId, target)` |

### 3.1 The one function

`reconcileChatChannels({ limit, startedAt })` runs under `withCronLock("reconcile-chat-channels", { failMode: "closed" })`. The lease is the claim. Rows are not leased one by one, because a request path may reconcile the same row at the same moment and correctness comes from the `revision` check, not from exclusion.

**Step 1, fold marks** (Postgres only, no Stream call):

1. Read up to 200 marks, `ORDER BY id`.
2. Group by `(scope, scopeId, userId)` and resolve each group to channels, outside any transaction:

| Scope | Rows it creates if missing | Existing rows it dirties |
|---|---|---|
| `APPOINTMENT`, 1:1 | the `DIRECT` row for (expert, learner, `bookingOrgId`) when the booking is DM-eligible | that pair's row in that scope |
| `APPOINTMENT`, event | the `EVENT` row unless the event is `DRAFT`; a `DIRECT` row for host and each paid learner (as `ensureChannelsForAppointment` does today) | the `EVENT` row; `DIRECT` rows of (host or presenter) × (every participant row of the appointment, any status) in the booking's scope; narrowed to `userId` when the mark has one |
| `WEBINAR_PLAN`, `CLASS_PLAN` | the `PLAN_TEAM` row when at least one collaborator is accepted | the `PLAN_TEAM` row; every `EVENT` row of the plan's events; `DIRECT` rows of the named collaborator |
| `ORGANIZATION` | none | every row tagged with the organisation; with a `userId`, that person's `DIRECT` rows in it, the `EVENT` rows where they hold a participant row, and the organisation's `PLAN_TEAM` rows |
| `USER` | none | their `DIRECT` rows; `EVENT` rows where they hold a participant row, host or collaborate; `PLAN_TEAM` rows of their plans and organisations |
| `CHANNEL` | none | that row |

3. In one transaction of three statements: `createMany({ skipDuplicates: true })` for new rows; one `UPDATE … SET revision = revision + 1, "dirtyAt" = COALESCE("dirtyAt", <mark time>), "dueAt" = LEAST(COALESCE("dueAt", now()), now())` over the dirtied ids, which also revives a purged row; `deleteMany` of exactly the mark ids read. A mark that committed after the read survives for the next run.

Presenter-to-learner DMs get a row when first opened, as today.

**Step 2, reconcile due rows**:

1. Read up to `limit` rows `WHERE "dueAt" <= now() ORDER BY "dirtyAt" NULLS LAST, "dueAt"`. Dirty rows go first, oldest first.
2. `desiredChatChannelStates(rows, now)` loads Postgres once per kind for the whole batch (three joined statements, not one per channel, `relationLoadStrategy: "join"`). For each row it returns:

| Field | Meaning |
|---|---|
| `exists` | whether the Stream channel should exist |
| `required` | user id → `member` or `moderator`; added when missing |
| `permitted` | users who may stay but are never added by the job |
| `frozen` | a `ChatFrozenReason` or null |
| `lastSessionEndsAt`, `purgeAt`, `nextDueAt` | section 4 |
| `name`, `organizationId`, custom fields | as written today |

3. One Stream read for the batch: `queryChannels({ cid: { $in: [...] } }, {}, { limit: 30, state: true, message_limit: 0, watch: false, presence: false })`. A channel whose `member_count` exceeds the members returned is paged with `queryMembers`, 100 at a time, as `channelMemberIds` does today.
4. For each row:
   - **Delete due** (`now >= purgeAt`): if Stream's `last_message_at` plus 180 days is still in the future, set `dueAt` to that instant and stop. Otherwise `deleteChannels([cid], { hard_delete: true })`, treating "not found" as done, and stamp `purgedAt`.
   - **Missing at Stream**: create it when `exists` and at least two required members can be synced. Upsert users through `upsertUsersToStream` (a person without messaging consent is dropped, which is not an error), then `create()` with the first 100 members and `addMembers` for the rest.
   - **Members**: add = `required` minus actual. Remove = actual minus `required` minus `permitted` minus service users (`familiarise-support` outside a live grant is removed; `system-*` ids are never touched). Fix `channel_moderator` where the role differs. All in chunks of 100.
   - **Read-only**: when the channel's `frozen` flag or its `frozen_reason` differs from the desired one, send the dormancy notice first (only for `DORMANT` on a `DIRECT` channel going from open to read-only), then one `updatePartial({ set: { frozen, frozen_reason, organization_id } })`.
   - **Settle**: `updateMany({ where: { id, revision: <as read> }, data: { dirtyAt: null, attempts: 0, lastError: null, reconciledAt, streamCreatedAt, lastSessionEndsAt, frozenAt, frozenReason, purgedAt, dueAt: nextDueAt } })`. A count of 0 means a mark was folded in during the run, so run the row once more, then leave it due.
5. `nextDueAt` is the earliest of: the read-only deadline, `purgeAt`, and the next audit (24 hours for an open channel, 30 days for a read-only one). A purged row has no next look.

### 3.2 Who is intended, per kind

`required` unless marked permitted.

| Kind | Intended members |
|---|---|
| `EVENT` | Host (profile not deleted), `moderator`. Every `ACCEPTED` collaborator; `moderator` for `CO_HOST`, `CO_INSTRUCTOR`, `MODERATOR`. Every learner whose seat passes `paidParticipant()`, on an appointment that is not deleted. `familiarise-support` while a live `INTERVENE` grant names the channel. Permitted: platform staff |
| `PLAN_TEAM` | Host, `moderator`. Every `ACCEPTED` collaborator. Permitted: an `ACTIVE` member of the plan's live organisation holding `messaging.read` or `catalog.manage` (owner, maintainer, manager); platform staff |
| `DIRECT` | Both people while the pair is eligible in this channel's scope; otherwise nobody (Q4). Eligible means the rule in `pairBookingContexts`, restricted to bookings whose `bookingOrgId` equals the channel's organisation, with the event arm on a paid seat (Q6). An erased person is not required; the other person stays and the channel is read-only |

An organisation-scoped channel also excludes anyone holding a non-`ACTIVE` `OrgMembership` in that organisation (Q5). `channel-access.ts`, `eventParticipantsAmong`, the roster loaders in `channel.action.ts` and the expected-set code in `event-channel.action.ts` all collapse into this one function.

### 3.3 Failures, rate limits, idempotency

- **Idempotent by construction.** Every Stream write sets a state (these members in, these out, `frozen` to a value) computed from a fresh read, so a replay or a second runner converges. That covers the fail-open tick `lib/cron/AGENTS.md` warns about.
- **A row that fails** keeps its `dirtyAt`, gets `attempts + 1`, `lastError`, and `dueAt = now + min(24 h, 5 min × 2^attempts)`. It never gives up. Rows at five attempts or more are counted in the ops digest.
- **A 429** (`isRateLimitError`) or an open breaker (`StreamUnavailableError`) ends the run at once without counting an attempt on the rows not yet tried.
- **`UpdateChannelPartial` budget**: at most 100 read-only writes a run. At a 5-minute cadence that is 20 a minute against the app-wide 300.
- **Brake**: on the audit path only (a row with no `dirtyAt`), a verdict that would remove more than half of a channel's people writes nothing, records `lastError = "braked"` and raises one standing finding. A dirty row carries a known Postgres change, so a whole-event cancel is not braked.
- **Stream not configured**: nothing is attempted, every row stays due, one standing finding a day.
- **Reporting**: failures are collected and reported once per run, never per row.
- **Deletion is the one irreversible write.** It needs a computed `purgeAt` in the past from a keyed read (no page cap, so the truncated-scan hazard is gone) and a Stream `last_message_at` older than 180 days.

### 3.4 What makes a channel reconcile promptly

Marks are written in the transaction that changes access:

| Change | Written by |
|---|---|
| Booking requested, approved, cancelled, expired, completed; seat created, confirmed, cancelled, refunded, removed; session cancelled or rescheduled; **consultant no-show claim** (`claimNoShowTx` goes through `transitionConsultationRequest`) | The trigger on `BookingStatusHistory` |
| Payment captured | `markChatDirty` in the confirmation transaction of `handlePaymentSuccess` and in `lib/payments/checkout/commit/index.ts`. Explicit because a `HELD` seat becomes paid by the payment row alone |
| Refund owed or settled | `markChatDirty` inside `persistRefundRevocationInTx` (`lib/stream/revocation-intents.ts`) |
| Session time edited without a transition | the webinar and class `crud-with-plan` routes |
| Collaborator accepted, role changed, ended | `lib/collaborators/service.ts` and `endCollaboration` in `lib/collaborators/ending.ts` |
| Organisation deactivated or reactivated; membership removed, suspended or role changed | `transitionOrganization` and `transitionMembership` in `lib/enterprise/transitions.ts` |
| Erasure, ban | `scrubUser` (`lib/compliance/erasure/scrub-user.ts`), `lib/moderation/side-effects.ts` |
| Support joins or leaves | the support chat door's transaction |
| Maintenance recovery | `actions/maintenance/drain-sessions.ts` |

After the commit, the request calls `reconcileChatScopeNow(scope, { deadlineMs })` through `scheduleAfter`: fold that scope's marks, reconcile up to 10 resulting rows inside 5 seconds. It never throws and never reports a pool timeout to Sentry, because the mark is already committed and the ticker will do the work within 5 minutes.

`openChatChannel(userId, target)` is the open route's single path:

1. Compute the desired state for the target.
2. Refuse 403 unless the caller is required or permitted.
3. Insert the row if absent.
4. Reconcile it inline.
5. Add a permitted caller.
6. Answer `{ channelType, channelId }`, or 423 `CHANNEL_FROZEN` for a read-only team chat as today.

The periodic sweep is the same function. A row comes due through `dueAt` at its next rule deadline or audit, so one job does prompt work, rule-timed work and the audit.

### 3.5 Fit with the ticker

| Setting | Value |
|---|---|
| Registry entry | `reconcile-chat-channels` in `CLEANUP_JOB_BUILDERS`, category Messaging, `manualRun: "inline"` |
| Cadence | every 5 minutes (`TARGET_EVERY_MINUTES`), inline on the ticker, not the background function |
| Limit | 30 rows (`TARGET_LIMITS`), `?limit=` override |
| Timeout | 24 s (`TARGET_TIMEOUTS_MS`); stops starting rows at `startDeadline(startedAt)` (16 s) |
| Idle probe | `hasWork`: a mark exists, or a row has `dueAt <= now` |
| Lock | `withCronLock`, fail closed |
| Health | `lib/cron/pending-ages.ts` gains the age of the oldest mark and the oldest `dirtyAt` |
| Removed | `reconcile-stream-memberships`, `expire-event-channels` (and its arm in `netlify/functions/stream-maintenance-background.mts`), and the chat pass of `reconcile-orphaned-confirmations`. Two targets leave for one arriving, so the 12-a-tick cap gets looser |

Capacity, an estimate not a measurement: a run of 30 unchanged channels costs about three Postgres statements and one Stream call. That is roughly 8,000 audited channels a day at the default limit.

### 3.6 How each issue is fixed

| Issue | Fix |
|---|---|
| **#2774** empty host DM never repaired | A `DIRECT` row names the pair. While the pair is eligible both are required, and the reconciler adds whoever the Stream read does not show, whether or not the channel already existed. A registration writes the mark; the daily audit covers a channel emptied by anything else |
| **#2649** pool timeout after payment | The mark commits inside the payment transaction. The Stream step is a best-effort call after the commit and the 5-minute job behind it. There is no stamp that can say "done" for a channel that already existed, and a pool timeout in the best-effort call is a warning with no Sentry event. Both "done when" lines get a test |
| **#2366** channel ledger | The table is the ledger of which channels should exist, what they belong to, their organisation and their read-only state. The breaker split and the rest of that list are untouched. A history of who could read a thread on a past date is not built (section 7) |
| **#2773** event calls | **Out as a reconciled surface**, with one hook in. Reasons in section 7. The hook: when the reconciler removes a learner from an `EVENT` channel and no open `SEAT_ACCESS_REVOKE` or `REFUND_ACCESS_REVOKE` row exists for that appointment and person, it calls the existing `persistSeatRevocation(appointmentId, [userId])`, so the existing room drive takes them out of the calls too. That closes the issue's exact gap for anyone left in chat and call together, which is how `ensureChannelsForAppointment` adds people |
| **#2884** item 1 | An ended collaborator who is still an organisation operator is `permitted` on the team chat, so they are kept. `removeFromPlanChat` is deleted. Item 2 concerns the call room and stays with the room code |
| **#3042** no-show claim | The claim's cancel writes a history row, so the trigger marks the appointment and the pair's DM is reconciled. For the room, PR 1 adds `persistSeatRevocationInTx(tx, claim.appointmentId, [learnerUserId])` to `claimNoShowTx` and the usual `revokeEndedSeatAccess` after commit, with the test the issue asks for |
| **#3445** | `syncUserEventChannels` is deleted, which removes the parallel `fenceCollaboratorGrant` rechecks and the DM pair reads. The soft-deleted occurrence rule now exists in one place (Q8) |
| **#2638** | A database-tier test seeds the six seat shapes and asserts `required` (section 6) |

## 4. The 30-day and 180-day rules

### 4.1 "Last session"

A **live session** is an `AppointmentOccurrence` with `deletedAt IS NULL`, `isTentative = false` and `completionStatus` not `CANCELLED` or `RESCHEDULED`. Its time is `endsAt`. Future sessions count, so a pair with an upcoming session is not dormant.

| Kind | `lastSessionEndsAt` |
|---|---|
| `DIRECT` | The latest `endsAt` over live sessions of every booking that makes the pair eligible **in this channel's scope**. A subscription in `APPROVED` also counts its `Mentorship.schedulingPeriodEndsAt` (Q7). A booking with no session counts its `requestedAt` |
| `EVENT` | The latest live `endsAt` of the event's appointment; for a class with none, `Class.schedulingPeriodEndsAt` (today's fallback) |
| `PLAN_TEAM` | The latest live `endsAt` across the plan's events that are not cancelled; none yet means not dormant |

### 4.2 Read-only

| Reason, strongest first | Applies when | Reopens |
|---|---|---|
| `MEMBER_ERASED` (DM) | either person has `User.erasedAt`, or a user column is null | never |
| `ORG_DEACTIVATED` | the channel's organisation is `DEACTIVATED` or deleted | when the organisation is active again |
| `MAINTENANCE` (event) | a `Meeting` of the event has `maintenanceChannelFrozenAt` set and `maintenanceChannelRecoveredAt` null | on recovery |
| `EVENT_CANCELLED` (event) | the event is `CANCELLED` | never |
| `DORMANT` | `now >= lastSessionEndsAt + N days`; N is 30 for a DM (today 90), 7 for an event chat and a team chat (unchanged) | when `lastSessionEndsAt` moves later |

**What reopens a DM.** A new booking for the pair in the same scope reaches `APPROVED`, or its payment settles. The trigger or the payment door marks the appointment, the fold dirties the pair's row, the reconciler recomputes `lastSessionEndsAt` from the new booking's sessions, and if no stronger reason holds it sets `frozen: false`. A booking whose session is weeks away reopens the DM at once. A booking in `PENDING` or `APPROVED_PENDING_PAYMENT` does not.

**Organisation-scoped DM.** A pair has one channel per scope: personal, and one per organisation. Each follows its own bookings. A personal booking does not reopen the organisation DM, and the reverse. Organisation deactivation makes that organisation's DMs read-only whatever the bookings say.

The reason is written to the channel as `frozen_reason`, so `FrozenChannelNotice.tsx` can say the right thing. The dormancy notice is sent only for `DORMANT`, which fixes #3434 as a side effect.

### 4.3 180 days

**Definition.** A channel and all its history is deleted at `lastSessionEndsAt + 180 days`, and never while Stream's `last_message_at` is less than 180 days old. It applies to every kind and every organisation. It replaces three numbers: 90 days for an individual buyer's event chat (the chargeback finding in #2765), 365 days for DMs, and `Organization.chatRetentionDays`, along with the chat fallback to `streamRecordingRetentionDays`. A new booking after deletion starts a fresh, empty channel under the same id.

**What the repo does today.** Our job deletes whole channels with `deleteChannels(…, { hard_delete: true })`. No Stream setting is involved. No code calls a retention API.

**What Stream supports** (public documentation and the SDK's types; plan availability not confirmed):

- `old-messages`: deletes every message older than an age, app-wide.
- `inactive-channels`: deletes channels idle longer than an age, by the latest of `created_at`, `updated_at`, `last_message_at`, with a per-type override.
- Ages run from 24 to 43,800 hours. Deletion is permanent and starts 24 hours after a policy is set.
- There is no per-channel exemption: "there is no never-delete setting".
- `stream-chat` 9.54.4 has `setRetentionPolicy`, `getRetentionPolicy`, `deleteRetentionPolicy`, `getRetentionPolicyRuns`.

**Choice: our reconciler enforces it; no Stream policy.**

- Stream's channel policy measures idleness from `updated_at`, which our own freeze write moves, so it cannot express "180 days after the last session".
- It would delete channels behind the table's back, and the reconciler would then recreate them.
- The message policy cannot be paused for one channel, so it rules out any future hold.

**Stream writes needing the owner's approval.** None for the control plane in either PR. Two things do need a yes: the drills in section 6, which write to the development app, and the first reconcile after the backfill, which will add and remove members, freeze, unfreeze and delete on that app at scale (Q3).

## 5. Collaborator and organisation scope

"Before" is `origin/dev` today. "After" is with both PRs and the recommended answers.

| Person | Before | After | What changes |
|---|---|---|---|
| **Host** | Event chats (creator, moderator), team chat, a DM with every paying attendee and 1:1 client. Stays in a DM after the client cancels | The same channels. Leaves a DM when no booking stands in that scope | No longer left alone in a cancelled client's DM (Q4) |
| **Co-host or co-instructor** | Team chat; every event chat as moderator; DMs with attendees, created when opened. Chat arrives by a best-effort grant after accepting, else on next visit | The same, added by the reconciler within minutes of accepting | Access no longer waits for a visit |
| **Moderator collaborator** | Team chat; event chats as moderator; no DMs | The same | Role is corrected if it changes; today a change of role is never applied to an existing member |
| **Removed collaborator** | Removed from the team chat and every event chat where they hold no paid seat. Also removed from the team chat if they are an organisation operator, until they reopen it | Removed from event chats (a paid seat keeps its own); kept in the team chat while their organisation role still admits them; their presenter DMs lose both people | #2884 item 1 |
| **Organisation owner, maintainer, manager** | Team chat of the organisation's plans only after opening it, and removed by the next roster diff. No event chats by role | Team chat stays once opened. No event chats by role | Stops being thrown out |
| **Organisation member** (learner in the organisation) | Their own DMs and event chats. On removal they are taken out of every organisation-tagged channel once, and can reopen a DM if a completed booking remains | The same while the membership is `ACTIVE`; excluded from that organisation's channels while it is not | The removal holds (Q5) |
| **Organisation-funded buyer** | Event chat; `dmo-` DM with the host. The DM is never made read-only or deleted if it came only from an event seat. Event chat deleted at the organisation's own retention (default 365 days) | Event chat; `dmo-` DM read-only 30 days after the pair's last session in that organisation, deleted at 180 | One rule, and it applies |
| **Individual buyer** | Event chat (read-only 7 days after, deleted at 90); DM with the host read-only at 90 days and deleted at 365, or never touched if it came only from an event seat; left out of chat if the post-payment step fails; an emptied host DM stays empty | Event chat read-only at 7 days, deleted at 180; DM read-only at 30 days, reopened by a new booking, deleted at 180; always in the chats their seat pays for | #2649, #2774, the 90-day chargeback finding |

Two cases every test plan below must include, per #2765: a removed co-host who is also an organisation manager, and an organisation-funded buyer's `dmo-` DM under deactivation and under a new personal booking.

## 6. The two pull requests

### 6.1 PR 1: the table, the marks and the reconciler (cut-over)

**New**

- `prisma/migrations/20261216120000_chat_channel/migration.sql`; `prisma/schema.prisma` (two models, three enums)
- `lib/stream/chat-channel/rules.ts`, `marks.ts`, `desired-state.ts`, `reconcile.ts`
- `scripts/stream/backfill-chat-channel-marks.ts` (one-off, deleted in PR 2)
- `docs/decisions/2026-12-16-chat-channel-table-and-reconciler.md`

**Changed**

- Jobs: `lib/cron/cleanup-registry.ts`, `lib/cron/schedule.ts`, `lib/cron/pending-ages.ts`, `netlify/functions/stream-maintenance-background.mts`, and whichever of `lib/cron/job-catalog.ts` / `job-coverage.ts` list targets
- Payment and booking: `lib/payments/webhooks/handlers.ts`, `lib/payments/checkout/commit/index.ts`, `lib/payments/checkout/orchestrate.ts`, `scripts/payments/reconcile-orphaned-confirmations.ts` (chat pass removed), `lib/stream/revocation-intents.ts`, `lib/booking/consultant-no-show.ts`, the two approval routes under `app/api/bookings/`, the webinar and class `crud-with-plan` routes
- Collaborators and organisations: `lib/collaborators/service.ts`, `lib/collaborators/ending.ts`, `lib/stream/collaborator-access.ts` (chat legs out, rooms stay), `lib/enterprise/transitions.ts`, `jobs/stream/wind-down-deactivated-orgs.ts` (channel freeze section out; its completion check reads `ChatChannel`), `lib/stream/org-access-revocation.ts` (`onlyUnfrozen` out)
- Routes and UI: `app/api/stream/channels/open/route.ts` (→ `openChatChannel`), `app/api/stream/channels/create/route.ts` (event arms out, staff custom arm stays), `lib/meetings/mirror-room-chat.ts` (never creates a channel), `actions/stream/chat/channel.action.ts` (only `createChannel` remains), `providers/StreamProviderImpl.tsx`, `components/chat/ChannelInfoAndManageDialog.tsx`, `components/chat/FrozenChannelNotice.tsx`
- Revocation: delete `redriveEventChannelRemoval` and `redriveDmRemoval` in `lib/stream/access-revocation.ts` and the `counterpartUserId` select in `scripts/cleanup/retry-moderation-enforcement.ts`
- Seed suite, `docs/stream/17-channel-lifecycle.md`, `06-channel-management.md`, `09-background-sync.md`, `.claude/skills/stream/SKILL.md`

**Deleted**

- `lib/stream/membership-reconciler.ts`, `lib/payments/webhooks/ensure-channels.ts`, `jobs/stream/expire-event-channels.ts`, `lib/stream/channel-lifecycle.ts`, `lib/stream/channel-access.ts`, `lib/stream/dm-channel-read.ts`, `actions/stream/chat/event-channel.action.ts`, `components/chat/InitializeUserChannelsButton.tsx`
- `channelExistsCache` and `membershipCache` in `lib/stream-cache.ts`
- The creating and adding half of `lib/stream/event-channel-service.ts`

**Unit tests** (`__tests__/stream/`)

- `chat-channel-desired-state.test.ts`: reason precedence; the 30-day, 7-day and 180-day boundaries; `nextDueAt`; the delete guard on `last_message_at`
- `chat-channel-reconcile.test.ts`:
  - an empty DM gets both people back (#2774)
  - an unjustified member is removed; a permitted one is kept
  - the removed co-host who is an organisation manager (#2884)
  - the brake fires on the audit path and not on a dirty row
  - a lost `revision` check runs the row again
  - a 429 ends the run; Stream not configured attempts nothing
  - a pool timeout in the after-commit call raises no Sentry event (#2649)
- `chat-channel-open-route.test.ts`: 403, 423, 200, staff, organisation operator
- Organisation case: a `dmo-` DM goes read-only on deactivation and is not reopened by a personal booking
- Updated: `__tests__/maintenance/cron-lock-registry.test.ts`, the cadence test, `__tests__/schema/join-loading-ratchet.test.ts`

**Database tier** (`__tests__/db/stream/`, CI's Postgres only)

- `chat-channel-constraints.db.test.ts`: both CHECKs, the pair index with a null organisation, the parent `SetNull`
- `chat-dirty-mark-trigger.db.test.ts`: one statement inserting several history rows writes one mark per appointment; a null `appointmentId` writes none; a rollback removes them; `search_path` is pinned
- `chat-dirty-mark-serializable.db.test.ts`: two concurrent Serializable transactions marking the same appointment both commit
- `chat-channel-fold.db.test.ts`: marks become rows, `revision` rises, marks are deleted, a mark written during the fold survives
- `chat-channel-intended-members.db.test.ts` (**#2638**): `HELD` with no payment, `HELD` with a pending payment, `HELD` with a succeeded payment, `HELD` with a refund owed or in flight, `CONFIRMED` with and without a payment, `CANCELLED` and `REFUNDED`; asserts exactly who is `required`
- `chat-channel-last-session.db.test.ts`: soft-deleted and rescheduled sessions ignored, scopes kept apart, the subscription period
- `__tests__/db/booking/no-show-claim-revokes.db.test.ts` (#3042): the claim writes a mark and a `SEAT_ACCESS_REVOKE` row
- A one-connection test of the job's batch reads, after `erasure-sweep-one-connection.db.test.ts`

**Stream behaviours only a drill on a live app can check** (each writes, so each needs the owner's yes):

1. `create()` on an existing channel ignores `members`, and `addMembers` puts both people back with their history. This is the vendor behaviour #2774 never confirmed.
2. `queryChannels` with 30 cids and `state: true` returns every channel's members, and what the member cap per channel is.
3. One `updatePartial` sets `frozen` and `frozen_reason` together; a read-only channel refuses a member and a `channel_moderator`; a system message sent just before lands.
4. `removeMembers` then `addMembers` returns the history to the same person.
5. After `deleteChannels(…, hard_delete)`, how soon `create()` on the same id works, and that it comes back empty.
6. The shape of a 429 on `UpdateChannelPartial`, and that `isRateLimitError` recognises it.
7. Whether a plain member can still remove themselves under today's grants (Q10).
8. Whether a person's "hidden" state survives being removed and re-added.

**Risks**

| Risk | Guard |
|---|---|
| PR 1 is large (about 40 files, several thousand lines removed) | Commits in order: migration and module with tests, then one door per commit; split the review per `.claude/skills/workflow` |
| A wrong `desiredChatChannelStates` removes people at scale | The brake on the audit path; removal is recoverable (re-adding returns the history); first-day limit of 10 (Q3) |
| A wrong delete is permanent | Keyed reads only, the `last_message_at` guard, a unit and a database test on every boundary |
| A door that changes access and writes no mark | The trigger covers bookings; the daily audit bounds anything else to 24 hours; call rooms keep their own synchronous revocation |
| The window between deploy and the backfill, with the old lifecycle job gone | The open route creates a row on demand; run the backfill in the same sitting as the migration |
| Capture may not always write a history row | The explicit mark in both capture transactions; not verified for every rail |

### 6.2 PR 2: the contract and the leftovers

PR 1 leaves four direct Stream chat writers in place because each pushes the same way as the reconciler and none touches a dropped column. PR 2 moves them and drops the old shape.

**Changed**

- `prisma/migrations/<timestamp>_chat_channel_ledgers_contract/migration.sql`; `prisma/schema.prisma` (the fields and enum values in section 2.5)
- `lib/stream/access-revocation.ts`: the seat and refund drives lose `removeFromEventChannel`, `removeFromSeatDms`, `removeFromDm`; they keep rooms and call `reconcileChatScopeNow`. The #2773 hook lands here
- `lib/stream/org-access-revocation.ts`, `lib/enterprise/member-removal.ts`: the chat leg becomes an `ORGANIZATION` mark with the person; `loadOrgStreamSurfaces` and its 5,000 cap go for chat
- `lib/compliance/erasure/scrub-user.ts`: `eraseStreamPrincipalFootprint` marks `USER` and is complete when the person's `DIRECT` rows read `MEMBER_ERASED`. The rule "freeze before deleting the Stream user, because the chats are found through that user" no longer applies, since the table finds them
- `actions/maintenance/drain-sessions.ts`: recovery marks the channels instead of writing `frozen: false` (fault F4)

**Deleted**: `lib/stream/erased-user-chats.ts`, the rest of `lib/stream/event-channel-service.ts`, `lib/stream/chat/access.ts`, `lib/stream/appointment-channels.ts` if the drain no longer needs it, `scripts/stream/backfill-chat-channel-marks.ts`.

**Tests**

- The object check and a columns-absent test in the style of `__tests__/schema/baseline-drops-product-absent.test.ts`
- `__tests__/db/erasure-*.db.test.ts` updated: erasure stays in progress until the rows are read-only
- A database test for organisation member removal
- `__tests__/stream/maintenance-drain.test.ts`, `access-revocation.test.ts`, `collaborator-revocation.test.ts` updated
- One collaborator case and one organisation case, as in PR 1

**Risks**: the contract is the point of no return, so it merges only on the gate in section 2.5. Builds are refused while the contract is pending, so the owner starts the named run in the same sitting as the merge.

### 6.3 Decisions needed from the owner

| # | Question | Recommended answer | Reasoning | Size | Priority |
|---|---|---|---|---|---|
| Q1 | Is a second, append-only marker table beside `ChatChannel` acceptable? | Yes | A column on the channel row would be updated by every buyer of one webinar inside Serializable payment transactions, which fail and retry on exactly that. An insert cannot conflict | S | P1, blocks PR 1 |
| Q2 | What does "kept 180 days" count from, and is Stream's message-retention policy used? | The channel is deleted 180 days after its last session and never while a message is younger than 180 days; no Stream policy now | It matches the sentence it sits in ("30 days after the last session"), covers the chargeback window, and Stream's policy cannot be paused for one channel | M | P1 |
| Q3 | The first reconcile on the shared development Stream app writes at scale. Approve the drills and the run? | Yes; drills first, then a limit of 10 a run for the first day | It is mock data, but it is the only rehearsal before the new production app | S | P1 |
| Q4 | When every booking of a pair is cancelled or refunded, remove both people from the DM, or only the learner as today? | Both | "No booking, no chat" becomes one rule; a one-person DM is how the empty-DM state begins. History returns if they book again | S | P2 |
| Q5 | After someone leaves or is removed from an organisation, do they keep that organisation's chats? | No | Today's removal says no but does not hold. An organisation-scoped chat is the organisation's context | M | P2 |
| Q6 | Does a DM that comes from a webinar or class need a paid seat? | Yes | Event chat already needs one; an unpaid hold opening a private line to the host is the odd one out | S | P2 |
| Q7 | An active subscription with no session for 30 days: read-only? | No; open until the paid period ends plus 30 days | A paying subscriber uses the DM to arrange the next session | S | P2 |
| Q8 | Do soft-deleted sessions count towards "last session"? | No, live sessions only | The recommendation already in #3445; a deleted session should not extend chat | S | P2 |
| Q9 | Event and team chats keep 7 days, and a team chat reopens when a new session is scheduled? | Yes | The decision names DMs only; a team chat that can never reopen (F5) is a fault, not a rule | S | P3 |
| Q10 | Remove "Leave" on managed chats and keep "Hide"? | Yes; strip the self-removal grant at the next control-plane apply if drill 7 shows it exists | Membership is derived, so a leave would be undone by the next reconcile | S | P3 |
| Q11 | Should deletion wait while a dispute or support case is open on the chat? | Not in these PRs | It needs a hold rule the recordings work is also defining; one design for both is better. Whether support already snapshots the transcript was not checked | M | P3 |

## 7. Deliberately not done

- **Event calls as a reconciled surface (#2773).**
  - The record of a call is `Meeting`, not `ChatChannel`.
  - The Video access pull request in the same batch changes who owns a call and the member roles (`viewer`, host), so a member diff written now would be rewritten.
  - The mark table is not chat-specific: an `APPOINTMENT` mark can drive a call pass later, as a second pass of the same job.
  - The hook in 3.6 covers the common case meanwhile. The issue stays open and moves to the Video access work, with the orphaned 1:1 room it mentions.
- **A member table, and a history of who could read a thread on a past date.** The table records what should be true now. The second half of the #2366 ledger item needs an append-only access log, which is a separate decision.
- **Stream retention policies and a hold column** (Q2, Q11).
- **A walk of Stream looking for channels with no row.** Production becomes a new, empty app, users cannot create channels, and every creation now goes through the reconciler. The development app's orphans are mock data (#3438).
- **Staff custom channels and the legacy prefixes.** Unmanaged today and unmanaged after. Staff added to a managed chat still have no expiry.
- **`userSyncCache`.** It caches a user upsert, not membership, and belongs to user sync.
- **Triggers on tables other than `BookingStatusHistory`** (section 2.3).
- **Stream's batch channel update (`updateChannelsBatch`).** It could make an organisation wind-down one task instead of many freeze calls, but it is asynchronous and unproven here.
- **The breaker split, chat safety, the DM header (#2339), blocking, and the room half of #2884.** All listed elsewhere in #2765.
- **Feature flags or a dual-read period.** `AGENTS.md` forbids both. The revert of PR 1 is a code revert, and its migration only adds.

## Not verified

- Every Stream behaviour in the drill list.
- Stream's plan requirements for retention policies.
- Whether each capture rail writes a `BookingStatusHistory` row.
- The current state of the self-removal grant.
- What `lib/support/chat-transcript.ts` keeps.
- The capacity figures, which are estimates.

Source for Stream's retention policies: [Data Retention Policy](https://getstream.io/chat/docs/node/data-retention-policy.md).