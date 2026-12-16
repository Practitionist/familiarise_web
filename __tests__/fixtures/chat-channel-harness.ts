/**
 * Fakes for the chat reconciler's unit tests: Postgres and Stream doubles, and
 * builders for rows and desired states. Wire a module with
 * `jest.mock("@/lib/prisma", () => jest.requireActual("./chat-channel-harness").prismaModule)`.
 */
import type { DesiredChatChannelState } from "@/lib/stream/chat-channel/desired-state";

export const NOW = Date.now();
export const DAY = 86_400_000;
export const A = "00000000-0000-7000-8000-00000000000a";
export const B = "00000000-0000-7000-8000-00000000000b";
export const C = "00000000-0000-7000-8000-00000000000c";

export const fakes = {
  desired: jest.fn(),
  fold: jest.fn(),
  configured: jest.fn(() => true),
  queryChannels: jest.fn(),
  deleteChannels: jest.fn(),
  systemMessage: jest.fn(async (..._a: unknown[]) => true),
  standing: jest.fn(async (..._a: unknown[]) => true),
  sentry: jest.fn(),
  rows: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    createMany: jest.fn(async () => ({ count: 1 })),
    updateMany: jest.fn(),
  },
  staff: jest.fn(async () => [] as { id: string }[]),
  channels: new Map<string, FakeChannel>(),
};

export type FakeChannel = ReturnType<typeof fakeChannel>;

export function fakeChannel(
  cid: string,
  data: Record<string, unknown>,
  members: Record<string, string> = {},
) {
  const [, id] = cid.split(":");
  return {
    cid,
    id,
    data: { member_count: Object.keys(members).length, ...data },
    state: {
      members: Object.fromEntries(
        Object.entries(members).map(([u, role]) => [u, { channel_role: role }]),
      ),
    },
    create: jest.fn(async () => ({})),
    addMembers: jest.fn(async () => ({})),
    removeMembers: jest.fn(async () => ({})),
    assignRoles: jest.fn(async () => ({})),
    updatePartial: jest.fn(async () => ({})),
    queryMembers: jest.fn(async () => ({ members: [] })),
    show: jest.fn(async () => ({})),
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

/** Rows the job reads, the state each should reach, and the channels Stream holds. */
export function world(
  rows: ReturnType<typeof record>[],
  states: Record<string, DesiredChatChannelState>,
  found: FakeChannel[],
) {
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
  jest.clearAllMocks();
  fakes.configured.mockReturnValue(true);
  fakes.fold.mockResolvedValue({ marksFolded: 0, rowsCreated: 0, dirtied: [] });
  fakes.rows.updateMany.mockResolvedValue({ count: 1 });
}

export const prismaModule = {
  __esModule: true,
  default: {
    chatChannel: fakes.rows,
    user: { findMany: () => fakes.staff() },
    supportCaseChatAccess: { findMany: async () => [] },
    webinar: {
      findFirst: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      }),
    },
    class: {
      findFirst: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      }),
    },
    webinarPlan: { findUnique: async () => ({ organizationId: null }) },
    classPlan: { findUnique: async () => ({ organizationId: null }) },
  },
};

export const streamClientModule = {
  getStreamChatClient: () => ({
    queryChannels: (...a: unknown[]) => fakes.queryChannels(...a),
    deleteChannels: (...a: unknown[]) => fakes.deleteChannels(...a),
    channel: (type: string, id: string) =>
      fakes.channels.get(`${type}:${id}`) ?? fakeChannel(`${type}:${id}`, {}),
  }),
  withStreamCircuitBreaker: <T>(fn: () => Promise<T>) => fn(),
  isStreamConfigured: () => fakes.configured(),
  isRateLimitError: (e: { status?: number }) => e?.status === 429,
  isExpectedStreamError: (e: { code?: number }) => e?.code === 16,
  StreamUnavailableError: class StreamUnavailableError extends Error {},
};

export const desiredStateModule = () => ({
  ...jest.requireActual("@/lib/stream/chat-channel/desired-state"),
  desiredChatChannelStates: (...a: unknown[]) => fakes.desired(...a),
});

export const marksModule = () => ({
  ...jest.requireActual("@/lib/stream/chat-channel/marks"),
  foldChatDirtyMarks: (...a: unknown[]) => fakes.fold(...a),
});

export const sideModules = {
  userAction: { upsertUsersToStream: async () => ({ droppedIds: [] }) },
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
    createRunFailureReporter: () => ({ add: jest.fn(), flush: jest.fn() }),
  },
  authHelpers: {
    isPrivileged: (r: string) => r === "ADMIN" || r === "STAFF",
  },
};
