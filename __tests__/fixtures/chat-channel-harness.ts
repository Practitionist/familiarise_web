/**
 * Fakes for the chat reconciler's unit tests: Postgres and Stream doubles, and
 * builders for rows and desired states. Wire a module with
 * `vi.mock("@/lib/prisma", async () => (await vi.importActual("./chat-channel-harness")).prismaModule)`.
 */
import { vi } from "vitest";
import type { DesiredChatChannelState } from "@/lib/stream/chat-channel/desired-state";

export const NOW = Date.now();
export const DAY = 86_400_000;
export const A = "00000000-0000-7000-8000-00000000000a";
export const B = "00000000-0000-7000-8000-00000000000b";
export const C = "00000000-0000-7000-8000-00000000000c";

export const fakes = {
  desired: vi.fn(),
  fold: vi.fn(),
  configured: vi.fn(() => true),
  queryChannels: vi.fn(),
  deleteChannels: vi.fn(),
  getTask: vi.fn(),
  /** The one raw endpoint the job posts to: Stream's list of soft-deleted channels. */
  post: vi.fn(),
  systemMessage: vi.fn(async (..._a: unknown[]) => true),
  standing: vi.fn(async (..._a: unknown[]) => true),
  sentry: vi.fn(),
  rows: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    createMany: vi.fn(async function () {
      return { count: 1 };
    }),
    updateMany: vi.fn(),
    /** Chats of erased people the ledger does not yet hold read-only. */
    count: vi.fn(async (..._a: unknown[]) => 0),
  },
  staff: vi.fn(async () => [] as { id: string }[]),
  opsLog: vi.fn(async (..._a: unknown[]) => ({ id: "log-1" })),
  upsert: vi.fn(async function (..._a: unknown[]) {
    return { droppedIds: [] as string[] };
  }),
  channels: new Map<string, FakeChannel>(),
  /** The row the lock reads `FOR UPDATE`: revision 3 and the delete the run last saved. */
  lock: vi.fn(async (_sql: unknown, id?: unknown) => [lockedRow(id)]),
  /** A DM's two `User` rows a reopen or create shares; both unerased by default. */
  pair: vi.fn(async (..._a: unknown[]) => [
    { erasedAt: null as Date | null },
    { erasedAt: null as Date | null },
  ]),
  breakerReporters: [] as unknown[],
  /** Events the open route looks up, by id; an id not here is a live, scheduled event. */
  events: new Map<string, { status: string; deletedAt: Date | null }>(),
};

/** The locked row as the run's own writes left it. */
export function lockedRow(id: unknown, revision = 3) {
  const read = worldRows.find((r) => r.id === id);
  const row = {
    revision,
    purgedAt: (read?.purgedAt ?? null) as Date | null,
    purgeStartedAt: (read?.purgeStartedAt ?? null) as Date | null,
    purgeTaskId: (read?.purgeTaskId ?? null) as string | null,
  };
  for (const [{ where, data }] of fakes.rows.updateMany.mock.calls) {
    if (where.id !== id) continue;
    for (const key of ["purgedAt", "purgeStartedAt", "purgeTaskId"] as const) {
      if (key in data) Object.assign(row, { [key]: data[key] });
    }
  }
  return row;
}

export type FakeChannel = ReturnType<typeof fakeChannel>;

export function fakeChannel(
  cid: string,
  data: Record<string, unknown>,
  members: Record<string, string> = {},
) {
  const [, id] = cid.split(":");
  const channelData: Record<string, unknown> = {
    member_count: Object.keys(members).length,
    ...data,
  };
  return {
    cid,
    id,
    data: channelData,
    state: {
      members: Object.fromEntries(
        Object.entries(members).map(([u, role]) => [u, { channel_role: role }]),
      ),
    },
    create: vi.fn(async function () {
      return {};
    }),
    addMembers: vi.fn(async function () {
      return {};
    }),
    removeMembers: vi.fn(async function () {
      return {};
    }),
    assignRoles: vi.fn(async function () {
      return {};
    }),
    // Applies the write, so a later read sees it as Stream would.
    updatePartial: vi.fn(
      async (update: { set?: Record<string, unknown>; unset?: string[] }) => {
        Object.assign(channelData, update.set ?? {});
        for (const key of update.unset ?? []) delete channelData[key];
        return {};
      },
    ),
    queryMembers: vi.fn(async function () {
      return { members: [] };
    }),
    show: vi.fn(async function () {
      return {};
    }),
  };
}

export function record(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind: "DIRECT",
    streamChannelId: id,
    webinarId: null,
    classId: null,
    webinarPlanId: null,
    classPlanId: null,
    userLowId: A,
    userHighId: B,
    organizationId: null,
    revision: 3,
    dirtyAt: new Date(NOW - 60_000),
    attempts: 0,
    lastSessionEndsAt: null,
    frozenAt: null,
    frozenReason: null,
    purgedAt: null,
    purgeStartedAt: null,
    purgeTaskId: null,
    streamCreatedAt: new Date(NOW - DAY),
    createdAt: new Date(NOW - DAY),
    ...extra,
  };
}

export function desired(
  extra: Partial<DesiredChatChannelState> = {},
): DesiredChatChannelState {
  return {
    required: new Map([
      [A, "member"],
      [B, "member"],
    ]),
    permitted: new Set(),
    exists: true,
    frozen: null,
    lastSessionEndsAt: new Date(NOW - DAY),
    purgeAt: new Date(NOW + 100 * DAY),
    nextDueAt: new Date(NOW + DAY),
    channelType: "messaging",
    organizationId: null,
    createdById: A,
    custom: {},
    ...extra,
  };
}

let worldRows: ReturnType<typeof record>[] = [];

/** Rows the job reads, the state each should reach, and the channels Stream holds. */
export function world(
  rows: ReturnType<typeof record>[],
  states: Record<string, DesiredChatChannelState>,
  found: FakeChannel[],
) {
  worldRows = rows;
  fakes.channels.clear();
  for (const c of found) fakes.channels.set(c.cid, c);
  fakes.rows.findMany.mockResolvedValue(rows);
  fakes.rows.findUnique.mockResolvedValue(rows[0] ?? null);
  fakes.desired.mockImplementation(
    async (rs: { id: string }[]) =>
      new Map(rs.map((r) => [r.id, states[r.id]])),
  );
  fakes.queryChannels.mockResolvedValue(found);
}

export function resetFakes() {
  vi.clearAllMocks();
  fakes.breakerReporters.length = 0;
  fakes.queryChannels.mockReset();
  fakes.deleteChannels.mockReset().mockResolvedValue({ task_id: "task-1" });
  fakes.getTask.mockReset();
  fakes.post.mockReset().mockResolvedValue({ channels: [] });
  fakes.events.clear();
  fakes.lock.mockImplementation(async (_sql, id) => [lockedRow(id)]);
  fakes.pair.mockImplementation(async () => [
    { erasedAt: null },
    { erasedAt: null },
  ]);
  fakes.upsert.mockImplementation(async function () {
    return { droppedIds: [] };
  });
  fakes.configured.mockReturnValue(true);
  fakes.fold.mockResolvedValue({ marksFolded: 0, rowsCreated: 0, dirtied: [] });
  fakes.rows.updateMany.mockResolvedValue({ count: 1 });
}

interface EventQuery {
  where: {
    id: string;
    status?: { in?: string[]; not?: string };
    deletedAt?: null;
  };
}

/** Applies the open route's status and soft-delete filters to the fake events. */
async function findEvent({ where }: EventQuery) {
  const event = fakes.events.get(where.id) ?? {
    status: "SCHEDULED",
    deletedAt: null,
  };
  if (where.status?.in && !where.status.in.includes(event.status)) return null;
  if (where.status?.not && where.status.not === event.status) return null;
  if (where.deletedAt === null && event.deletedAt !== null) return null;
  return { id: where.id };
}

const tx = {
  chatChannel: fakes.rows,
  $queryRaw: (sql: TemplateStringsArray, ...values: unknown[]) =>
    sql.join("?").includes('FROM "User"')
      ? fakes.pair(sql, ...values)
      : fakes.lock(sql, ...values),
};

export const prismaModule = {
  __esModule: true,
  default: {
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    chatChannel: fakes.rows,
    opsActionLog: { create: (...a: unknown[]) => fakes.opsLog(...a) },
    user: { findMany: () => fakes.staff() },
    supportCaseChatAccess: { findMany: async () => [] },
    webinar: { findFirst: (q: EventQuery) => findEvent(q) },
    class: { findFirst: (q: EventQuery) => findEvent(q) },
    webinarPlan: { findUnique: async () => ({ organizationId: null }) },
    classPlan: { findUnique: async () => ({ organizationId: null }) },
  },
};

export const streamClientModule = {
  getStreamChatClient: () => ({
    queryChannels: (...a: unknown[]) => fakes.queryChannels(...a),
    deleteChannels: (...a: unknown[]) => fakes.deleteChannels(...a),
    getTask: (...a: unknown[]) => fakes.getTask(...a),
    post: (...a: unknown[]) => fakes.post(...a),
    baseURL: "https://stream.test",
    channel: (type: string, id: string) =>
      fakes.channels.get(`${type}:${id}`) ?? fakeChannel(`${type}:${id}`, {}),
  }),
  withStreamCircuitBreaker: <T>(
    fn: () => Promise<T>,
    _fallback?: unknown,
    failures?: unknown,
  ) => {
    fakes.breakerReporters.push(failures);
    return fn();
  },
  isStreamConfigured: () => fakes.configured(),
  isRateLimitError: (e: { status?: number }) => e?.status === 429,
  isExpectedStreamError: (e: { code?: number }) => e?.code === 16,
  StreamUnavailableError: class StreamUnavailableError extends Error {},
};

export const desiredStateModule = async () => ({
  ...(await vi.importActual<
    typeof import("@/lib/stream/chat-channel/desired-state")
  >("@/lib/stream/chat-channel/desired-state")),
  desiredChatChannelStates: (...a: unknown[]) => fakes.desired(...a),
});

export const marksModule = async () => ({
  ...(await vi.importActual<typeof import("@/lib/stream/chat-channel/marks")>(
    "@/lib/stream/chat-channel/marks",
  )),
  foldChatDirtyMarks: (...a: unknown[]) => fakes.fold(...a),
});

export const sideModules = {
  userAction: {
    upsertUsersToStream: (...a: unknown[]) => fakes.upsert(...a),
  },
  systemMessage: {
    sendSystemMessage: (...a: unknown[]) => fakes.systemMessage(...a),
  },
  cronLock: {
    withCronLock: (_n: string, _o: unknown, fn: () => unknown) => fn(),
    isDbConnectionOrPoolError: (e: unknown) =>
      e instanceof Error && /pool timeout/i.test(e.message),
  },
  standing: {
    reportStandingFinding: (...a: unknown[]) => fakes.standing(...a),
  },
  report: { reportSentryError: (...a: unknown[]) => fakes.sentry(...a) },
  runFailures: {
    createRunFailureReporter: () => ({ add: vi.fn(), flush: vi.fn() }),
  },
  authHelpers: {
    isPrivileged: (r: string) => r === "ADMIN" || r === "STAFF",
  },
};
