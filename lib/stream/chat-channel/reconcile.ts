import type { Channel } from "stream-chat";
import type { ChatDirtyScope, ChatFrozenReason } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { isPrivileged } from "@/lib/auth-helpers";
import {
  isDbConnectionOrPoolError,
  withCronLock,
} from "@/lib/cron/with-cron-lock";
import { startDeadline } from "@/lib/cron/run-deadline";
import { reportSentryError } from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import {
  getStreamChatClient,
  isExpectedStreamError,
  isRateLimitError,
  isStreamConfigured,
  StreamUnavailableError,
  withStreamCircuitBreaker,
} from "@/lib/stream-client";
import { streamLogger } from "@/lib/stream-logger";
import {
  addRemainingMembers,
  chunk,
  createMemberChunk,
  forEachChunk,
  STREAM_BATCH_LIMIT,
  STREAM_QUERY_CHANNELS_LIMIT,
} from "@/lib/stream/batch";
import {
  readStreamDeletionTask,
  startChannelHardDelete,
  STREAM_DELETE_LANDS_WITHIN_MS,
  STREAM_TASK_POLL_MS,
  streamHoldsDeletedChannel,
} from "@/lib/stream/deletion-task";
import { isSupportStreamUser } from "@/lib/stream/support-user";
import {
  hasRoomWithEndedSeat,
  oweEndedSeatsInOpenRooms,
} from "@/lib/stream/open-room-seats";
import { sendSystemMessage } from "@/lib/stream/system-message";
import { upsertUsersToStream } from "@/actions/stream/chat/user.action";
import { newId } from "@/lib/ids/new-id";
import { isId } from "@/schemas/common/id";
import {
  CHAT_CHANNEL_RECORD_SELECT,
  channelTypeOf,
  desiredChatChannelStates,
  type ChatChannelRecord,
  type DesiredChatChannelState,
} from "./desired-state";
import {
  directSeed,
  eventSeed,
  foldChatDirtyMarks,
  planTeamSeed,
  type ChatChannelSeed,
} from "./marks";
import { DM_READ_ONLY_AFTER_DAYS, purgeBlockedUntil, retryAt } from "./rules";
import { OPENABLE_EVENT_STATUSES } from "@/lib/stream/dm-eligibility-statuses";

const RECONCILE_CHAT_CHANNELS_JOB = "reconcile-chat-channels";
/** Rows reconciled per run; each costs a share of three Postgres reads and one Stream read. */
export const DEFAULT_CHAT_CHANNELS_PER_RUN = 30;
/** `UpdateChannelPartial` shares an app-wide 300 a minute; one run spends at most this many. */
const FREEZE_WRITES_PER_RUN = 100;
/** A request's own slice after its commit; the ticker does the rest. */
const SCOPE_NOW_BUDGET_MS = 5_000;
const SCOPE_NOW_MAX_ROWS = 10;

const STREAM_SERVER_TRUSTED = Symbol.for("familiarise.stream.serverTrusted");
const CHANNEL_MODERATOR = "channel_moderator";
const CHANNEL_MEMBER = "channel_member";

export interface ChatReconcileResult {
  success: boolean;
  marksFolded: number;
  rowsCreated: number;
  rowsReconciled: number;
  rowsFailed: number;
  rowsBraked: number;
  membersAdded: number;
  membersRemoved: number;
  channelsCreated: number;
  channelsFrozen: number;
  channelsUnfrozen: number;
  /** Channels whose hard delete Stream confirmed this run. */
  channelsPurged: number;
  /** Hard deletes Stream has accepted and not yet finished. */
  purgesPending: number;
  /** Learners whose seat ended and who were still in an open webinar or class room; each is owed a removal. */
  roomMembersOwed: number;
  /** Open rooms whose members could not be read this run. */
  roomsFailed: number;
  /** Direct chats with an erased side that the ledger does not yet hold read-only, after the run. */
  erasedAwaitingFreeze: number;
  /** Why the run stopped before its limit, when it did. */
  stopped?: "rate_limited" | "stream_unavailable" | "stream_unconfigured";
  errors: string[];
}

function emptyResult(): ChatReconcileResult {
  return {
    success: true,
    marksFolded: 0,
    rowsCreated: 0,
    rowsReconciled: 0,
    rowsFailed: 0,
    rowsBraked: 0,
    membersAdded: 0,
    membersRemoved: 0,
    channelsCreated: 0,
    channelsFrozen: 0,
    channelsUnfrozen: 0,
    channelsPurged: 0,
    purgesPending: 0,
    roomMembersOwed: 0,
    roomsFailed: 0,
    erasedAwaitingFreeze: 0,
    errors: [],
  };
}

/** Ends the run at once: Stream said slow down, or its breaker is open. */
class StopRun extends Error {
  constructor(readonly reason: "rate_limited" | "stream_unavailable") {
    super(reason);
  }
}

/** The run's write budget for read-only changes is spent; the row stays due. */
class Deferred extends Error {}

/** The row changed after this run read it; the run reads it again. */
class Moved extends Error {}

const ROW_LOCK_TIMEOUT_MS = 15_000;

/** Two people for a direct message; one is enough for an event or a plan's team. */
const minimumMembers = (kind: ChatChannelRecord["kind"]) =>
  kind === "DIRECT" ? 2 : 1;

/**
 * Shares both people's `User` rows until the transaction ends, so an erasure's
 * write of either commits before this read or after the caller's Stream write.
 */
async function requirePairLive(tx: Tx, row: ChatChannelRecord): Promise<void> {
  if (!row.userLowId || !row.userHighId) throw new Moved();
  const people = await tx.$queryRaw<{ erasedAt: Date | null }[]>`
    SELECT "erasedAt" FROM "User"
    WHERE "id" IN (${row.userLowId}::uuid, ${row.userHighId}::uuid)
    ORDER BY "id" FOR SHARE`;
  if (people.length !== 2 || people.some((p) => p.erasedAt !== null)) {
    throw new Moved();
  }
}

const sameInstant = (a: Date | null, b: Date | null) =>
  a?.getTime() === b?.getTime();

/**
 * Runs `fn` holding the row's lock at the revision and delete this run read. Reopening a
 * channel and the purge's final check and delete both take it, so neither runs
 * inside the other. A DM made writable (`pairLive`) also needs both people
 * unerased. Lock order: the pair's `User` rows by id, then the `ChatChannel` row.
 */
async function underRowLock<T>(
  row: ChatChannelRecord,
  fn: (tx: Tx) => Promise<T>,
  { pairLive = false } = {},
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      if (pairLive) await requirePairLive(tx, row);
      const [locked] = await tx.$queryRaw<
        Pick<
          ChatChannelRecord,
          "revision" | "purgedAt" | "purgeStartedAt" | "purgeTaskId"
        >[]
      >`SELECT "revision", "purgedAt", "purgeStartedAt", "purgeTaskId" FROM "ChatChannel" WHERE "id" = ${row.id} FOR UPDATE`;
      if (
        !locked ||
        locked.revision !== row.revision ||
        !sameInstant(locked.purgedAt, row.purgedAt) ||
        !sameInstant(locked.purgeStartedAt, row.purgeStartedAt) ||
        locked.purgeTaskId !== row.purgeTaskId
      ) {
        throw new Moved();
      }
      return fn(tx);
    },
    { timeout: ROW_LOCK_TIMEOUT_MS },
  );
}

/** The open route's caller, admitted against the state the write itself reads. */
interface Opener {
  rowId: string;
  userId: string;
  privileged: boolean;
  /** The write added the caller to a team chat they were not in. */
  joined: boolean;
  /** Set when the row was reconciled; the rest describe that last pass. */
  reconciled: boolean;
  admitted: boolean;
  exists: boolean;
  frozen: ChatFrozenReason | null;
}

interface RunContext {
  now: Date;
  result: ChatReconcileResult;
  failures: RunFailureReporter;
  freezeWritesLeft: number;
  braked: string[];
  pastDeadline: () => boolean;
  open?: Opener;
}

function newContext(pastDeadline: () => boolean): RunContext {
  return {
    now: new Date(),
    result: emptyResult(),
    failures: createRunFailureReporter("stream"),
    freezeWritesLeft: FREEZE_WRITES_PER_RUN,
    braked: [],
    pastDeadline,
  };
}

/** A 429 or an open breaker ends the run; anything else fails only its row. */
function stopOrRethrow(error: unknown): never {
  if (isRateLimitError(error)) throw new StopRun("rate_limited");
  if (error instanceof StreamUnavailableError) {
    throw new StopRun("stream_unavailable");
  }
  throw error;
}

/** One Stream call under the breaker; a failure is reported once, through the run's reporter. */
async function stream<T>(
  ctx: Pick<RunContext, "failures">,
  op: () => Promise<T>,
): Promise<T> {
  try {
    return await withStreamCircuitBreaker(op, undefined, ctx.failures);
  } catch (error) {
    return stopOrRethrow(error);
  }
}

const cidOf = (row: ChatChannelRecord) =>
  `${channelTypeOf(row.kind)}:${row.streamChannelId}`;

async function readStreamChannels(
  rows: ChatChannelRecord[],
  ctx: RunContext,
): Promise<Map<string, Channel>> {
  const found = new Map<string, Channel>();
  for (const batch of chunk(rows, STREAM_QUERY_CHANNELS_LIMIT)) {
    const channels = await stream(ctx, () =>
      getStreamChatClient().queryChannels(
        { cid: { $in: batch.map(cidOf) } },
        {},
        {
          limit: STREAM_QUERY_CHANNELS_LIMIT,
          state: true,
          watch: false,
          presence: false,
          message_limit: 0,
        },
      ),
    );
    for (const channel of channels) found.set(channel.cid, channel);
  }
  return found;
}

/** Every member of the channel with their channel role, paging past the members the query returned. */
async function channelMembers(
  channel: Channel,
  ctx: RunContext,
): Promise<Map<string, string>> {
  const members = new Map<string, string>();
  for (const [id, m] of Object.entries(channel.state?.members ?? {})) {
    members.set(id, m.channel_role ?? CHANNEL_MEMBER);
  }
  const total = channel.data?.member_count;
  if (typeof total !== "number" || total <= members.size) return members;
  members.clear();
  let after: string | undefined;
  for (;;) {
    const page = await stream(ctx, () =>
      channel.queryMembers(
        {},
        { user_id: 1 },
        {
          limit: STREAM_BATCH_LIMIT,
          ...(after ? { user_id_gt: after } : {}),
        },
      ),
    );
    for (const m of page.members) {
      if (m.user_id) members.set(m.user_id, m.channel_role ?? CHANNEL_MEMBER);
    }
    after = page.members.at(-1)?.user_id;
    if (page.members.length < STREAM_BATCH_LIMIT || !after) return members;
  }
}

/** Platform staff among these people; the job never removes them. */
async function staffAmong(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const users = await prisma.user.findMany({
    where: { id: { in: ids }, role: { in: ["ADMIN", "STAFF"] } },
    select: { id: true },
  });
  return new Set(users.map((u) => u.id));
}

/** Channels where Familiarise Support holds a grant it has not yet left. */
async function supportHeldChannels(
  channelIds: string[],
  now: Date,
): Promise<Set<string>> {
  if (channelIds.length === 0) return new Set();
  const grants = await prisma.supportCaseChatAccess.findMany({
    where: {
      channelId: { in: channelIds },
      kind: "INTERVENE",
      OR: [
        { endedAt: null, expiresAt: { gt: now } },
        { streamJoinedAt: { not: null }, streamLeftAt: null },
      ],
    },
    select: { channelId: true },
  });
  return new Set(grants.map((g) => g.channelId));
}

async function syncableMembers(
  ids: string[],
  ctx: Pick<RunContext, "failures">,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const upserted = await upsertUsersToStream(ids, {
    serverTrusted: STREAM_SERVER_TRUSTED,
    failures: ctx.failures,
  }).catch(stopOrRethrow);
  const dropped = new Set(upserted?.droppedIds ?? []);
  return new Set(ids.filter((id) => !dropped.has(id)));
}

async function assignRoles(
  channel: Channel,
  changes: { user_id: string; channel_role: string }[],
  ctx: RunContext,
): Promise<void> {
  for (const batch of chunk(changes, STREAM_BATCH_LIMIT)) {
    await stream(ctx, () => channel.assignRoles(batch));
  }
}

function moderatorIds(state: DesiredChatChannelState, among: Set<string>) {
  return [...state.required]
    .filter(([id, role]) => role === "moderator" && among.has(id))
    .map(([id]) => ({ user_id: id, channel_role: CHANNEL_MODERATOR }));
}

/** Creates the channel with the required members who can be synced; null when too few can. */
async function createStreamChannel(
  row: ChatChannelRecord,
  state: DesiredChatChannelState,
  opener: string | null,
  ctx: RunContext,
): Promise<Channel | null> {
  const wanted = [...state.required.keys()];
  if (opener && !state.required.has(opener)) wanted.push(opener);
  const synced = await syncableMembers(wanted, ctx);
  if (synced.size < minimumMembers(row.kind)) return null;
  const creator =
    state.createdById && synced.has(state.createdById)
      ? state.createdById
      : [...synced][0];
  const roster = [creator, ...[...synced].filter((id) => id !== creator)];
  const channel = getStreamChatClient().channel(
    state.channelType,
    row.streamChannelId,
    {
      ...state.custom,
      created_by_id: creator,
      members: createMemberChunk(roster),
      ...(state.organizationId
        ? { organization_id: state.organizationId }
        : {}),
      ...(state.channelType === "team" && roster.length >= 100
        ? { cooldown: 3 }
        : {}),
    } as Record<string, unknown>,
  );
  const create = () => stream(ctx, () => channel.create());
  // A new DM is writable at once, so it is created under the same check as a reopen.
  await (row.kind === "DIRECT"
    ? underRowLock(row, create, { pairLive: true })
    : create());
  await stream(ctx, () => addRemainingMembers(channel, roster));
  await assignRoles(channel, moderatorIds(state, synced), ctx);
  ctx.result.channelsCreated++;
  ctx.result.membersAdded += roster.length;
  return channel;
}

interface MemberPlan {
  add: string[];
  remove: string[];
  roles: { user_id: string; channel_role: string }[];
  humans: number;
}

function planMembers(
  actual: Map<string, string>,
  state: DesiredChatChannelState,
  keep: Set<string>,
  opener: string | null,
): MemberPlan {
  const add = [...state.required.keys()].filter((id) => !actual.has(id));
  if (opener && !actual.has(opener) && !add.includes(opener)) add.push(opener);
  const remove: string[] = [];
  const roles: MemberPlan["roles"] = [];
  let humans = 0;
  for (const [id, role] of actual) {
    if (id.startsWith("system-")) continue;
    if (isSupportStreamUser(id)) {
      if (!keep.has(id)) remove.push(id);
      continue;
    }
    humans++;
    const wanted = state.required.get(id);
    if (!wanted) {
      if (!state.permitted.has(id) && !keep.has(id)) remove.push(id);
      continue;
    }
    const wantedRole =
      wanted === "moderator" ? CHANNEL_MODERATOR : CHANNEL_MEMBER;
    if (role !== wantedRole)
      roles.push({ user_id: id, channel_role: wantedRole });
  }
  return { add, remove, roles, humans };
}

async function applyMembers(
  channel: Channel,
  plan: MemberPlan,
  state: DesiredChatChannelState,
  ctx: RunContext,
): Promise<void> {
  const synced = await syncableMembers(plan.add, ctx);
  const add = plan.add.filter((id) => synced.has(id));
  await forEachChunk(add, async (batch) => {
    await stream(ctx, () => channel.addMembers(batch));
  });
  await assignRoles(
    channel,
    [...moderatorIds(state, new Set(add)), ...plan.roles],
    ctx,
  );
  await forEachChunk(plan.remove, async (batch) => {
    try {
      await stream(ctx, () => channel.removeMembers(batch));
    } catch (error) {
      // A person Stream no longer knows is already out.
      if (!isExpectedStreamError(error)) throw error;
    }
  });
  ctx.result.membersAdded += add.length;
  ctx.result.membersRemoved += plan.remove.length;
}

const dormancyNotice = () =>
  `This conversation has been archived after ${DM_READ_ONLY_AFTER_DAYS} days without a session. ` +
  "The history stays available, and booking again reopens it.";

async function applyFrozen(
  row: ChatChannelRecord,
  channel: Channel,
  frozen: ChatFrozenReason | null,
  ctx: RunContext,
): Promise<void> {
  const isFrozen = channel.data?.frozen === true;
  const stored = channel.data?.frozen_reason;
  const reason = typeof stored === "string" ? stored : null;
  if (isFrozen === Boolean(frozen) && (!frozen || reason === frozen)) return;
  if (ctx.freezeWritesLeft <= 0) throw new Deferred("read-only budget spent");
  ctx.freezeWritesLeft--;
  if (frozen === "DORMANT" && row.kind === "DIRECT" && !isFrozen) {
    // Before the freeze: Stream accepts a send into a read-only channel and stores nothing.
    await sendSystemMessage(row.streamChannelId, dormancyNotice(), {
      event: "chat_frozen_dormant",
    });
  }
  if (frozen) {
    await stream(ctx, () =>
      channel.updatePartial({ set: { frozen: true, frozen_reason: frozen } }),
    );
  } else {
    // Reopening is ordered with a purge by the row lock, and a DM's with an erasure by its people's rows.
    await underRowLock(
      row,
      () =>
        stream(ctx, () =>
          channel.updatePartial({
            set: { frozen: false },
            unset: ["frozen_reason"],
          }),
        ),
      { pairLive: row.kind === "DIRECT" },
    );
  }
  if (frozen && !isFrozen) ctx.result.channelsFrozen++;
  if (!frozen && isFrozen) ctx.result.channelsUnfrozen++;
}

interface Outcome {
  streamCreatedAt: Date | null;
  purgedAt: Date | null;
  dueAt: Date | null;
  frozen: ChatFrozenReason | null;
  lastError?: string;
}

const lastMessageAt = (channel: Channel): Date | null => {
  const at = channel.data?.last_message_at;
  return at ? new Date(String(at)) : null;
};

/** The settle of a row whose channel Stream confirmed gone. */
function purgedOutcome(row: ChatChannelRecord): Outcome {
  return {
    streamCreatedAt: null,
    purgedAt: row.purgedAt,
    dueAt: null,
    frozen: null,
  };
}

/** The row at exactly the revision and delete this run read. */
const readRowWhere = (row: ChatChannelRecord) => ({
  id: row.id,
  revision: row.revision,
  purgedAt: row.purgedAt,
  purgeStartedAt: row.purgeStartedAt,
  purgeTaskId: row.purgeTaskId,
});

type PurgeChanges = Partial<ChatChannelRecord> & { dueAt?: Date };

/** Records a step of the row's delete and returns the row as it now stands. */
async function savePurge(
  row: ChatChannelRecord,
  changes: PurgeChanges,
  db: Pick<Tx, "chatChannel"> = prisma,
): Promise<ChatChannelRecord> {
  const { count } = await db.chatChannel.updateMany({
    where: readRowWhere(row),
    data: changes,
  });
  if (count !== 1) throw new Moved();
  return { ...row, ...changes };
}

const nextTaskPoll = () => new Date(Date.now() + STREAM_TASK_POLL_MS);

/**
 * When the row's latest attempt can no longer land, or null once that is past.
 * A lost answer proves nothing before then, whether the channel is visible or not.
 */
function deleteMayLandUntil(row: ChatChannelRecord): Date | null {
  if (!row.purgeStartedAt) return null;
  const until = new Date(
    row.purgeStartedAt.getTime() + STREAM_DELETE_LANDS_WITHIN_MS,
  );
  return until > new Date() ? until : null;
}

/** Starts the hard delete and keeps the task to wait on. The caller holds the row's lock. */
async function startPurgeTask(
  row: ChatChannelRecord,
  applied: PurgeChanges,
  ctx: RunContext,
  tx: Tx,
): Promise<void> {
  const purgeTaskId = await stream(ctx, () =>
    startChannelHardDelete(cidOf(row)),
  );
  await savePurge(row, { ...applied, purgeTaskId, dueAt: nextTaskPoll() }, tx);
  ctx.result.purgesPending++;
}

/**
 * Finds out what became of a delete, for a channel Stream's query no longer
 * returns or a row that started one. Returns the row to go on with, or null
 * while a delete may still land. Only a completed task, or, when Stream names
 * no task, its holding the channel neither live nor deleted, confirms it.
 */
async function followPurge(
  read: ChatChannelRecord,
  channel: Channel | undefined,
  ctx: RunContext,
): Promise<ChatChannelRecord | null> {
  const taskId = read.purgeTaskId;
  const task = taskId
    ? await stream(ctx, () => readStreamDeletionTask(taskId))
    : null;
  if (task?.state === "completed" && !channel) return confirmPurged(read, ctx);
  const until =
    task?.state === "running" ? nextTaskPoll() : deleteMayLandUntil(read);
  if (until) {
    await savePurge(read, { dueAt: until });
    ctx.result.purgesPending++;
    return null;
  }
  if (task?.state === "failed") {
    if (channel) await savePurge(read, { purgeTaskId: null });
    else await reissueFailedPurge(read, ctx);
    throw new Error(`Stream's delete task ${taskId} failed: ${task.cause}`);
  }
  if (channel) return savePurge(read, { purgeTaskId: null });
  const started = await savePurge(read, {
    purgeTaskId: null,
    purgeStartedAt: new Date(),
  });
  // The lock waits for a delete another run is issuing, whose task this row then no longer matches.
  const deleting = await underRowLock(started, async (tx) => {
    const held = await stream(ctx, () =>
      streamHoldsDeletedChannel(cidOf(started)),
    );
    if (held) await startPurgeTask(started, {}, ctx, tx);
    return held;
  });
  return deleting ? null : confirmPurged(started, ctx);
}

/** After a failure a missing channel proves nothing, so the delete runs again and only its own task settles it. */
async function reissueFailedPurge(
  row: ChatChannelRecord,
  ctx: RunContext,
): Promise<void> {
  const started = await savePurge(row, { purgeStartedAt: new Date() });
  await underRowLock(started, (tx) => startPurgeTask(started, {}, ctx, tx));
}

async function confirmPurged(
  row: ChatChannelRecord,
  ctx: RunContext,
): Promise<ChatChannelRecord> {
  const purged = await savePurge(row, {
    purgedAt: ctx.now,
    purgeStartedAt: null,
    purgeTaskId: null,
    streamCreatedAt: null,
  });
  if (row.streamCreatedAt) ctx.result.channelsPurged++;
  return purged;
}

/**
 * Starts the delete of a read-only channel past its retention date. Eligibility
 * is read fresh from Postgres, then the channel's state is read fresh from
 * Stream under the row lock, so a reopen or a newer message stops the delete.
 * Each attempt's start is committed before Stream is asked, so a lost answer is known.
 */
async function purgeUnderLock(
  read: ChatChannelRecord,
  ctx: RunContext,
): Promise<
  | { started: true }
  | { started: false; row: ChatChannelRecord; blockedUntil: Date }
> {
  const now = new Date();
  const fresh = (await desiredChatChannelStates([read], now)).get(read.id);
  if (!fresh?.purgeAt || now < fresh.purgeAt) throw new Moved();
  const row = await savePurge(read, {
    purgeStartedAt: new Date(),
    purgedAt: null,
  });
  return underRowLock(row, async (tx) => {
    const current = (await readStreamChannels([row], ctx)).get(cidOf(row));
    if (current?.data?.frozen !== true) throw new Moved();
    const blockedUntil = purgeBlockedUntil(lastMessageAt(current), now);
    if (blockedUntil) return { started: false as const, row, blockedUntil };
    const frozenReason = fresh.frozen ?? "DORMANT";
    await startPurgeTask(
      row,
      {
        dirtyAt: null,
        frozenReason,
        frozenAt: frozenSince(row, frozenReason, now),
      },
      ctx,
      tx,
    );
    return { started: true as const };
  });
}

/** Required, or permitted where the kind lets a permitted person in: never an event, staff on a team. */
function mayEnter(
  kind: ChatChannelRecord["kind"],
  state: DesiredChatChannelState,
  userId: string,
  privileged: boolean,
): boolean {
  return (
    state.required.has(userId) ||
    (kind !== "EVENT" && state.permitted.has(userId)) ||
    (kind === "PLAN_TEAM" && privileged)
  );
}

/** Which opener this write adds: admitted from the state it reads, and only to an open team chat. */
function admitOpener(
  row: ChatChannelRecord,
  state: DesiredChatChannelState,
  ctx: RunContext,
): string | null {
  const open = ctx.open;
  if (open?.rowId !== row.id) return null;
  open.frozen = state.frozen;
  open.admitted = mayEnter(row.kind, state, open.userId, open.privileged);
  const joins =
    open.admitted &&
    row.kind === "PLAN_TEAM" &&
    !state.required.has(open.userId) &&
    !state.frozen;
  return joins ? open.userId : null;
}

async function reconcileLive(
  row: ChatChannelRecord,
  found: Channel | undefined,
  state: DesiredChatChannelState,
  keep: Set<string>,
  ctx: RunContext,
): Promise<Outcome> {
  const opener = admitOpener(row, state, ctx);
  let channel = found;
  if (!channel && state.exists) {
    channel = (await createStreamChannel(row, state, opener, ctx)) ?? undefined;
    if (ctx.open && opener && channel) ctx.open.joined = true;
  } else if (channel) {
    const plan = planMembers(
      await channelMembers(channel, ctx),
      state,
      keep,
      opener,
    );
    // On an audit, a verdict that empties most of a channel is more likely a bad read.
    if (!row.dirtyAt && plan.remove.length * 2 > plan.humans) {
      ctx.braked.push(row.streamChannelId);
      ctx.result.rowsBraked++;
      return {
        streamCreatedAt: row.streamCreatedAt,
        purgedAt: null,
        dueAt: state.nextDueAt,
        frozen: row.frozenReason,
        lastError: "braked",
      };
    }
    // Reopen before adding people, and close only after.
    if (!state.frozen) await applyFrozen(row, channel, null, ctx);
    await applyMembers(channel, plan, state, ctx);
    if (ctx.open && opener && plan.add.includes(opener)) ctx.open.joined = true;
  }
  if (channel && state.frozen)
    await applyFrozen(row, channel, state.frozen, ctx);
  if (ctx.open?.rowId === row.id) {
    ctx.open.exists = Boolean(channel);
    ctx.open.reconciled = true;
  }
  return {
    streamCreatedAt: channel ? (row.streamCreatedAt ?? ctx.now) : null,
    purgedAt: channel ? null : row.purgedAt,
    dueAt: state.nextDueAt,
    frozen: channel ? state.frozen : null,
  };
}

/** A reason that holds since the last settle keeps its date. */
function frozenSince(
  row: ChatChannelRecord,
  frozen: ChatFrozenReason | null,
  now: Date,
): Date | null {
  if (frozen === null) return null;
  return frozen === row.frozenReason ? (row.frozenAt ?? now) : now;
}

async function settle(
  row: ChatChannelRecord,
  state: DesiredChatChannelState,
  outcome: Outcome,
  ctx: RunContext,
): Promise<boolean> {
  const { count } = await prisma.chatChannel.updateMany({
    where: readRowWhere(row),
    data: {
      dirtyAt: null,
      attempts: 0,
      lastError: outcome.lastError ?? null,
      reconciledAt: ctx.now,
      streamCreatedAt: outcome.streamCreatedAt,
      lastSessionEndsAt: state.lastSessionEndsAt,
      frozenReason: outcome.frozen,
      frozenAt: frozenSince(row, outcome.frozen, ctx.now),
      purgedAt: outcome.purgedAt,
      purgeStartedAt: null,
      purgeTaskId: null,
      dueAt: outcome.dueAt,
      ...(row.kind === "DIRECT"
        ? {}
        : { organizationId: state.organizationId }),
    },
  });
  return count === 1;
}

async function recordFailure(
  row: ChatChannelRecord,
  error: unknown,
  ctx: RunContext,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  ctx.result.rowsFailed++;
  if (ctx.result.errors.length < 10) {
    ctx.result.errors.push(`${row.streamChannelId}: ${message}`);
  }
  ctx.failures.add("reconcile-chat-channel", error, {
    entityId: row.id,
    attempts: row.attempts + 1,
  });
  await prisma.chatChannel.updateMany({
    where: { id: row.id },
    data: {
      attempts: { increment: 1 },
      lastError: message.slice(0, 500),
      dueAt: retryAt(row.attempts, ctx.now),
    },
  });
}

async function reconcileOne(
  read: ChatChannelRecord,
  state: DesiredChatChannelState,
  channel: Channel | undefined,
  keep: Set<string>,
  ctx: RunContext,
): Promise<boolean> {
  const due = state.purgeAt !== null && ctx.now >= state.purgeAt;
  let row = read;
  // A delete in progress ends first: a channel created under its id could be deleted with the old one.
  if (row.purgeStartedAt || (due && !channel && !row.purgedAt)) {
    const followed = await followPurge(row, channel, ctx);
    if (!followed) return true;
    row = followed;
  }
  // Past retention the channel is read-only whatever else holds, and its roster still applies now.
  const target: DesiredChatChannelState = due
    ? { ...state, frozen: state.frozen ?? "DORMANT" }
    : state;
  const live = await reconcileLive(row, channel, target, keep, ctx);
  if (!due || live.lastError) return settle(row, target, live, ctx);
  if (!channel) return settle(row, target, purgedOutcome(row), ctx);
  const purge = await purgeUnderLock(row, ctx);
  if (purge.started) return true;
  // Only the delete waits for the newest message; the roster and the freeze are applied.
  return settle(purge.row, target, { ...live, dueAt: purge.blockedUntil }, ctx);
}

async function keptByRow(
  rows: ChatChannelRecord[],
  channels: Map<string, Channel>,
  now: Date,
): Promise<Map<string, Set<string>>> {
  const memberIds = [...channels.values()].flatMap((c) =>
    Object.keys(c.state?.members ?? {}),
  );
  const [staff, supported] = await Promise.all([
    staffAmong([...new Set(memberIds)].filter(isId)),
    supportHeldChannels(
      rows.map((r) => r.streamChannelId),
      now,
    ),
  ]);
  return new Map(
    rows.map((row) => {
      const keep = new Set(staff);
      if (supported.has(row.streamChannelId)) {
        keep.add("familiarise-support");
      }
      return [row.id, keep];
    }),
  );
}

/** Reconciles these rows against one Stream read; a row whose revision moved is run once more. */
async function reconcileRows(
  rows: ChatChannelRecord[],
  ctx: RunContext,
  retry = true,
): Promise<void> {
  if (rows.length === 0) return;
  const states = await desiredChatChannelStates(rows, ctx.now);
  const channels = await readStreamChannels(rows, ctx);
  const keep = await keptByRow(rows, channels, ctx.now);
  const moved: string[] = [];
  for (const row of rows) {
    if (ctx.pastDeadline()) break;
    const state = states.get(row.id);
    if (!state) continue;
    try {
      const settled = await reconcileOne(
        row,
        state,
        channels.get(cidOf(row)),
        keep.get(row.id) ?? new Set(),
        ctx,
      );
      if (settled) ctx.result.rowsReconciled++;
      else moved.push(row.id);
    } catch (error) {
      if (error instanceof StopRun) throw error;
      if (error instanceof Deferred) continue;
      if (error instanceof Moved) {
        moved.push(row.id);
        continue;
      }
      await recordFailure(row, error, ctx);
    }
  }
  if (retry && moved.length > 0) {
    const again = await prisma.chatChannel.findMany({
      where: { id: { in: moved } },
      select: CHAT_CHANNEL_RECORD_SELECT,
    });
    await reconcileRows(again, ctx, false);
  }
}

async function runReconcile(
  rows: ChatChannelRecord[],
  ctx: RunContext,
): Promise<void> {
  try {
    await reconcileRows(rows, ctx);
  } catch (error) {
    if (!(error instanceof StopRun)) throw error;
    ctx.result.stopped = error.reason;
  }
}

/** The job's look at the open webinar and class rooms, once the chats are done and Stream still answers. */
async function checkOpenRooms(ctx: RunContext): Promise<void> {
  if (ctx.result.stopped) return;
  try {
    const rooms = await oweEndedSeatsInOpenRooms(ctx);
    ctx.result.roomMembersOwed = rooms.owed;
    ctx.result.roomsFailed = rooms.failed;
  } catch (error) {
    if (isRateLimitError(error)) ctx.result.stopped = "rate_limited";
    else if (error instanceof StreamUnavailableError) {
      ctx.result.stopped = "stream_unavailable";
    } else throw error;
  }
}

/**
 * Direct chats with an erased side whose row is not yet settled `MEMBER_ERASED`:
 * the erasure's own freeze may have landed, but no reconcile has confirmed it.
 */
export function erasedChatsAwaitingFreeze(): Promise<number> {
  const erased = { erasedAt: { not: null } };
  return prisma.chatChannel.count({
    where: {
      kind: "DIRECT",
      purgedAt: null,
      streamCreatedAt: { not: null },
      AND: [
        { OR: [{ userLow: erased }, { userHigh: erased }] },
        {
          OR: [
            { frozenReason: null },
            { frozenReason: { not: "MEMBER_ERASED" } },
          ],
        },
      ],
    },
  });
}

async function reportRun(ctx: RunContext): Promise<void> {
  ctx.failures.flush();
  if (ctx.braked.length > 0) {
    await reportStandingFinding({
      key: "chat-channel-braked",
      ids: ctx.braked,
      message: `Chat reconcile left ${ctx.braked.length} channel(s) alone: the audit would have removed more than half their people`,
    });
  }
  ctx.result.erasedAwaitingFreeze = await erasedChatsAwaitingFreeze();
  if (ctx.result.erasedAwaitingFreeze > 0) {
    await reportStandingFinding({
      key: "chat-channel-erased-unfrozen",
      ids: [RECONCILE_CHAT_CHANNELS_JOB],
      message: `${ctx.result.erasedAwaitingFreeze} direct chat(s) with an erased side are not yet confirmed read-only after this run`,
    });
  }
}

/** A row due for a look: dirty, at a rule deadline, at its audit, or retrying. */
const dueChatChannelWhere = (now: Date) => ({ dueAt: { lte: now } });

const dueRowsQuery = (limit: number) =>
  prisma.chatChannel.findMany({
    where: dueChatChannelWhere(new Date()),
    orderBy: [{ dirtyAt: { sort: "asc", nulls: "last" } }, { dueAt: "asc" }],
    take: limit,
    select: CHAT_CHANNEL_RECORD_SELECT,
  });

async function reconcileUnlocked(opts: {
  limit?: number;
  startedAt?: number;
}): Promise<ChatReconcileResult> {
  const pastDeadline = startDeadline(opts.startedAt);
  const ctx = newContext(pastDeadline);
  const fold = await foldChatDirtyMarks({ pastDeadline });
  ctx.result.marksFolded = fold.marksFolded;
  ctx.result.rowsCreated = fold.rowsCreated;
  if (!isStreamConfigured()) {
    ctx.result.stopped = "stream_unconfigured";
    await reportStandingFinding({
      key: "chat-channel-stream-unconfigured",
      ids: [RECONCILE_CHAT_CHANNELS_JOB],
      message:
        "Chat reconcile attempted nothing: Stream is not configured, so every channel stays due",
    });
    return ctx.result;
  }
  const rows = await dueRowsQuery(opts.limit ?? DEFAULT_CHAT_CHANNELS_PER_RUN);
  await runReconcile(rows, ctx);
  await checkOpenRooms(ctx);
  await reportRun(ctx);
  ctx.result.success =
    ctx.result.rowsFailed === 0 && ctx.result.roomsFailed === 0;
  return ctx.result;
}

/**
 * The one chat job: folds dirty marks into `ChatChannel` rows, then reconciles
 * the due rows (dirty first) against Stream — members, roles, read-only state,
 * creation and deletion — settling each only at the revision it read. Last, it owes
 * the removal of learners whose seat ended from the open rooms they are still in.
 */
export function reconcileChatChannels(
  opts: { limit?: number; startedAt?: number } = {},
): Promise<ChatReconcileResult> {
  return withCronLock("reconcile-chat-channels", { failMode: "closed" }, () =>
    reconcileUnlocked(opts),
  );
}

/** Work for the idle probe: a mark to fold or a row due now. */
export async function hasChatChannelWork(
  db: Tx,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const mark = await db.chatChannelDirtyMark.findFirst({
    select: { id: true },
  });
  if (mark) return true;
  if (outOfTime()) return true;
  const due = await db.chatChannel.findFirst({
    where: dueChatChannelWhere(now),
    select: { id: true },
  });
  if (due) return true;
  if (outOfTime()) return true;
  return hasRoomWithEndedSeat(db, now);
}

/**
 * After a commit that marked a scope: folds that scope's marks and reconciles up
 * to ten of its rows inside five seconds. Never throws; the mark is committed,
 * so the ticker finishes whatever this leaves.
 */
export async function reconcileChatScopeNow(
  scope: ChatDirtyScope,
  scopeId: string,
  opts: { deadlineMs?: number } = {},
): Promise<void> {
  const until = Date.now() + (opts.deadlineMs ?? SCOPE_NOW_BUDGET_MS);
  const ctx = newContext(() => Date.now() >= until);
  try {
    const fold = await foldChatDirtyMarks({
      only: { scope, scopeId },
      pastDeadline: ctx.pastDeadline,
    });
    if (fold.dirtied.length === 0 || !isStreamConfigured()) return;
    const rows = await prisma.chatChannel.findMany({
      where: { streamChannelId: { in: fold.dirtied } },
      take: SCOPE_NOW_MAX_ROWS,
      select: CHAT_CHANNEL_RECORD_SELECT,
    });
    await runReconcile(rows, ctx);
    ctx.failures.flush();
  } catch (error) {
    if (isDbConnectionOrPoolError(error)) {
      streamLogger.warn("Chat reconcile after commit deferred to the ticker", {
        scope,
        scopeId,
      });
      return;
    }
    reportSentryError(error, {
      subsystem: "stream",
      op: "reconcile-chat-scope-now",
      level: "warning",
      extra: { scope, scopeId },
    });
  }
}

// ---------------------------------------------------------------- open

export type ChatOpenTarget =
  | { kind: "dm"; counterpartyUserId: string; organizationId: string | null }
  | { kind: "event"; eventType: "webinar" | "class"; eventId: string }
  | { kind: "collab"; planType: "webinar" | "class"; planId: string };

export type ChatOpenResult =
  | {
      ok: true;
      channelType: "messaging" | "team";
      channelId: string;
      /** This open added the caller to a team chat they were not in. */
      joined: boolean;
    }
  | {
      ok: false;
      status: 403 | 404 | 423 | 503;
      code:
        | "NOT_FOUND"
        | "FORBIDDEN"
        | "ORG_DEACTIVATED"
        | "CHANNEL_FROZEN"
        | "CHAT_UNAVAILABLE";
    };

async function seedFor(
  userId: string,
  target: ChatOpenTarget,
): Promise<ChatChannelSeed | null> {
  if (target.kind === "dm") {
    if (target.counterpartyUserId === userId) return null;
    return directSeed(userId, target.counterpartyUserId, target.organizationId);
  }
  if (target.kind === "event") {
    // The reconciler alone tidies a cancelled or deleted event's old channel.
    const where = {
      id: target.eventId,
      status: { in: [...OPENABLE_EVENT_STATUSES] },
      deletedAt: null,
    };
    const found =
      target.eventType === "webinar"
        ? await prisma.webinar.findFirst({ where, select: { id: true } })
        : await prisma.class.findFirst({ where, select: { id: true } });
    return found ? eventSeed(target.eventType, found.id, null) : null;
  }
  const plan =
    target.planType === "webinar"
      ? await prisma.webinarPlan.findUnique({
          where: { id: target.planId },
          select: { organizationId: true },
        })
      : await prisma.classPlan.findUnique({
          where: { id: target.planId },
          select: { organizationId: true },
        });
  return plan
    ? planTeamSeed(target.planType, target.planId, plan.organizationId)
    : null;
}

function pendingRecord(seed: ChatChannelSeed): ChatChannelRecord {
  return {
    id: seed.streamChannelId,
    kind: seed.kind,
    streamChannelId: seed.streamChannelId,
    webinarId: seed.webinarId ?? null,
    classId: seed.classId ?? null,
    webinarPlanId: seed.webinarPlanId ?? null,
    classPlanId: seed.classPlanId ?? null,
    userLowId: seed.userLowId ?? null,
    userHighId: seed.userHighId ?? null,
    organizationId: seed.organizationId ?? null,
    revision: 0,
    dirtyAt: null,
    attempts: 0,
    lastSessionEndsAt: null,
    frozenAt: null,
    frozenReason: null,
    purgedAt: null,
    purgeStartedAt: null,
    purgeTaskId: null,
    streamCreatedAt: null,
    createdAt: new Date(),
  };
}

/**
 * The open route's one path: refuses anyone the channel neither requires nor
 * permits, records the row, and reconciles it inline. The caller is admitted
 * again against the state that write reads, a permitted caller joins a team
 * chat in that same write, and success means the channel exists. A read-only
 * team chat answers 423.
 */
export async function openChatChannel(
  userId: string,
  userRole: string | null | undefined,
  target: ChatOpenTarget,
): Promise<ChatOpenResult> {
  const seed = await seedFor(userId, target);
  if (!seed) return { ok: false, status: 404, code: "NOT_FOUND" };
  const now = new Date();
  const preview = (
    await desiredChatChannelStates([pendingRecord(seed)], now)
  ).get(seed.streamChannelId);
  if (!preview) return { ok: false, status: 404, code: "NOT_FOUND" };
  if (
    seed.kind === "PLAN_TEAM" &&
    preview.frozen === "ORG_DEACTIVATED" &&
    !isPrivileged(userRole)
  ) {
    return { ok: false, status: 403, code: "ORG_DEACTIVATED" };
  }
  // A first gate before any row is written; the write admits again from its own read.
  if (!mayEnter(seed.kind, preview, userId, isPrivileged(userRole))) {
    return { ok: false, status: 403, code: "FORBIDDEN" };
  }

  await prisma.chatChannel.createMany({
    data: [
      {
        ...seed,
        id: newId(),
        organizationId: seed.organizationId ?? preview.organizationId,
      },
    ],
    skipDuplicates: true,
  });
  const row = await prisma.chatChannel.findUnique({
    where: { streamChannelId: seed.streamChannelId },
    select: CHAT_CHANNEL_RECORD_SELECT,
  });
  if (!row) return { ok: false, status: 503, code: "CHAT_UNAVAILABLE" };
  const ctx = newContext(() => false);
  const open: Opener = {
    rowId: row.id,
    userId,
    privileged: isPrivileged(userRole),
    joined: false,
    reconciled: false,
    admitted: false,
    exists: false,
    frozen: null,
  };
  ctx.open = open;
  await runReconcile([row], ctx);
  ctx.failures.flush();
  if (ctx.result.stopped || ctx.result.rowsFailed > 0 || !open.reconciled) {
    return { ok: false, status: 503, code: "CHAT_UNAVAILABLE" };
  }
  if (!open.admitted) return { ok: false, status: 403, code: "FORBIDDEN" };
  if (seed.kind === "PLAN_TEAM" && open.frozen) {
    return { ok: false, status: 423, code: "CHANNEL_FROZEN" };
  }
  if (!open.exists) return { ok: false, status: 404, code: "NOT_FOUND" };
  return {
    ok: true,
    channelType: channelTypeOf(seed.kind),
    channelId: seed.streamChannelId,
    joined: open.joined,
  };
}
