/** @vitest-environment node */

// Every way a collaboration ends goes through `endCollaboration`: the status
// change applies only from the statuses that ending allows, and someone who
// was on the team has the order to take their access back written with it.

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockStageNotices = vi.hoisted(() => vi.fn());
const mockFlush = vi.hoisted(() => vi.fn());
const mockSendOwed = vi.hoisted(() => vi.fn());
const mockPersist = vi.hoisted(() => vi.fn());
const mockRevoke = vi.hoisted(() => vi.fn());
const mockReport = vi.hoisted(() => vi.fn());
const mockOutOfTime = vi.hoisted(() => vi.fn(() => false));
const reminderKey = vi.hoisted(
  () => (r: { id: string; updatedAt: Date }) =>
    `${r.id}:EXPIRING_SOON:${r.updatedAt.toISOString()}`,
);
// The purge helpers revalidate the programs tag, which needs a Next request scope.
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/collaborators/notifications", () => ({
  INVITE_REMINDER_SCOPE: "collaborator.invite-expiring",
  inviteReminderKey: (r: { id: string; updatedAt: Date }) => reminderKey(r),
  stageCollaboratorNotifications: (...args: unknown[]) =>
    mockStageNotices(...args),
  sendOwedCohostEmails: (...args: unknown[]) => mockSendOwed(...args),
}));
vi.mock("@/lib/cron/run-deadline", () => ({
  startDeadlineShare: () => () => mockOutOfTime(),
}));
vi.mock("@/lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: (...args: unknown[]) => mockFlush(...args),
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => mockReport(...args),
}));
vi.mock("@/lib/stream/access-revocation", () => ({
  persistCollaboratorRevocationInTx: (...args: unknown[]) =>
    mockPersist(...args),
  revokeCollaboratorAccess: (...args: unknown[]) => mockRevoke(...args),
}));
vi.mock("@/lib/booking/host-slot-batch", () => ({
  HostTimeHeldError: class HostTimeHeldError extends Error {},
  hostBatchEntries: vi.fn(),
  withHostSlotBatch: vi.fn(),
}));
vi.mock("@/lib/cron/with-cron-lock", () => ({
  isDbConnectionOrPoolError: undefined,
  withCronLock: (_name: string, _opts: unknown, run: () => unknown) => run(),
}));

type Row = {
  id: string;
  expertProfileId: string;
  webinarPlanId: string | null;
  classPlanId: string | null;
  status: string;
  acceptedAt: Date | null;
  updatedAt: Date;
  endedByUserId: string | null;
};
type Where = {
  id?: string;
  expertProfileId?: string;
  webinarPlanId?: string;
  status?: string | { in: string[] };
  updatedAt?: Date | { lt: Date; gte?: Date };
  expertProfile?: { userId: string };
  /** The keyset cursor of a paged read: rows after `(updatedAt, id)`. */
  OR?: [{ updatedAt: { gt: Date } }, { updatedAt: Date; id: { gt: string } }];
};
type Read = { where: Where; take?: number };
type Write = { where: Where; data: Partial<Row> };

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
const GENERATION = new Date("2027-01-12T10:00:00Z");
const USER_OF: Record<string, string> = vi.hoisted(() => ({
  "cp-guest": "u-guest",
  "cp-other": "u-other",
}));

let rows: Row[] = vi.hoisted(() => []);
/** The reminders already claimed, by key. */
let reminded: Set<string> = vi.hoisted(() => new Set());
const row = (over: Partial<Row> = {}): Row => ({
  id: "c-1",
  expertProfileId: "cp-guest",
  webinarPlanId: "plan-1",
  classPlanId: null,
  status: "PENDING",
  acceptedAt: null,
  updatedAt: daysAgo(1),
  endedByUserId: null,
  ...over,
});
const onTeam = (over: Partial<Row> = {}) =>
  row({ status: "ACCEPTED", acceptedAt: daysAgo(3), ...over });

function matches(r: Row, where: Where): boolean {
  const { status, updatedAt, expertProfile } = where;
  if (typeof status === "string" && r.status !== status) return false;
  if (typeof status === "object" && !status.in.includes(r.status)) return false;
  if (updatedAt instanceof Date) {
    if (r.updatedAt.getTime() !== updatedAt.getTime()) return false;
  } else if (updatedAt) {
    if (!(r.updatedAt < updatedAt.lt)) return false;
    if (updatedAt.gte && r.updatedAt < updatedAt.gte) return false;
  }
  if (expertProfile && USER_OF[r.expertProfileId] !== expertProfile.userId) {
    return false;
  }
  if (where.OR) {
    const [{ updatedAt: later }, { id: sameTime }] = where.OR;
    const after =
      r.updatedAt > later.gt ||
      (r.updatedAt.getTime() === later.gt.getTime() && r.id > sameTime.gt);
    if (!after) return false;
  }
  return (
    (where.id === undefined || r.id === where.id) &&
    (where.expertProfileId === undefined ||
      r.expertProfileId === where.expertProfileId) &&
    (where.webinarPlanId === undefined ||
      r.webinarPlanId === where.webinarPlanId)
  );
}

const mockTx = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  webinar: { count: vi.fn() },
  chatChannelDirtyMark: { createMany: vi.fn() },
  collaborator: {
    findMany: vi.fn(async ({ where, take }: Read) =>
      rows
        .filter((r) => matches(r, where))
        .sort(
          (a, b) =>
            a.updatedAt.getTime() - b.updatedAt.getTime() ||
            a.id.localeCompare(b.id),
        )
        .slice(0, take)
        .map(({ id, updatedAt }) => ({ id, updatedAt })),
    ),
    findFirst: vi.fn(
      async ({ where }: { where: Where }) =>
        rows.find((r) => matches(r, where)) ?? null,
    ),
    updateManyAndReturn: vi.fn(async ({ where, data }: Write) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return hit;
    }),
  },
  expertProfile: {
    findUnique: vi.fn(async function ({ where }: { where: { id: string } }) {
      return {
        userId: USER_OF[where.id],
      };
    }),
  },
}));
const mockTransaction = vi.hoisted(() =>
  vi.fn((run: (tx: unknown) => unknown) => run(mockTx)),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (run: (tx: unknown) => unknown) => mockTransaction(run),
    get collaborator() {
      return mockTx.collaborator;
    },
    idempotencyRecord: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) =>
        where.key.in.filter((key) => reminded.has(key)).map((key) => ({ key })),
    },
  },
}));

import { expireStaleCollaboratorInvites } from "@/lib/collaborators/cleanup";
import {
  afterCollaborationEnded,
  endCollaboration,
  endCollaborationsForDeletedEvent,
  endCollaborationsForUser,
  type CollaborationEnding,
  type EndedCollaboration,
} from "@/lib/collaborators/ending";
import {
  leaveCollaboration,
  removeCollaborator,
} from "@/lib/collaborators/service";
import type { Tx } from "@/lib/prisma";

const tx = mockTx as unknown as Tx;
const ref = { planType: "webinar", planId: "plan-1" } as const;
const STATUSES = [
  "PENDING",
  "ACCEPTED",
  "DECLINED",
  "EXPIRED",
  "REMOVED",
  "WITHDRAWN",
];

beforeEach(() => {
  rows = [];
  reminded = new Set();
  mockOutOfTime.mockReturnValue(false);
  mockStageNotices.mockImplementation(async (_tx, event: string, r: Row) => {
    if (event === "EXPIRING_SOON") reminded.add(reminderKey(r));
    return {
      bells: [{ id: `bell:${r.id}:${event}` }],
      emails: [{ list: [{ id: `mail:${r.id}` }], emailType: event }],
    };
  });
  mockFlush.mockResolvedValue(undefined);
  mockPersist.mockResolvedValue(GENERATION);
  mockRevoke.mockResolvedValue(undefined);
});

describe("endCollaboration", () => {
  it.each<[CollaborationEnding, string[]]>([
    ["DECLINED", ["PENDING"]],
    ["EXPIRED", ["PENDING"]],
    ["WITHDRAWN", ["ACCEPTED"]],
    ["REMOVED", ["PENDING", "ACCEPTED"]],
  ])("%s applies only from %j", async (to, from) => {
    const applied: string[] = [];
    for (const status of STATUSES) {
      rows = [row({ status })];
      const ended = await endCollaboration(tx, {
        collaboratorId: "c-1",
        to,
        endedByUserId: "u-actor",
      });
      if (ended) applied.push(status);
      expect(rows[0].status).toBe(ended ? to : status);
    }
    expect(applied).toEqual(from);
    // One guarded statement that names the status and the actor, nothing else.
    expect(mockTx.collaborator.updateManyAndReturn).toHaveBeenLastCalledWith({
      where: { id: "c-1", status: { in: from } },
      data: { status: to, endedByUserId: "u-actor" },
    });
  });

  it("applies the caller's further conditions in the same guarded write", async () => {
    rows = [row()];
    await expect(
      endCollaboration(tx, {
        collaboratorId: "c-1",
        to: "REMOVED",
        endedByUserId: null,
        where: { expertProfileId: "cp-other" },
      }),
    ).resolves.toBeNull();
    expect(rows[0].status).toBe("PENDING");
    expect(mockStageNotices).not.toHaveBeenCalled();
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it("writes the revocation in the same transaction for someone who was on the team", async () => {
    rows = [onTeam()];
    await expect(
      endCollaboration(tx, {
        collaboratorId: "c-1",
        to: "REMOVED",
        endedByUserId: "u-host",
      }),
    ).resolves.toMatchObject({
      ref,
      userId: "u-guest",
      wasOnTeam: true,
      revocationGeneration: GENERATION,
      notices: { bells: [{ id: "bell:c-1:REMOVED" }] },
    });
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(mockPersist).toHaveBeenCalledWith(tx, ref, "u-guest");
    expect(mockStageNotices).toHaveBeenCalledWith(tx, "REMOVED", rows[0], {});
  });

  it("writes no revocation for an invitation, which never held access", async () => {
    rows = [row()];
    await expect(
      endCollaboration(tx, {
        collaboratorId: "c-1",
        to: "DECLINED",
        endedByUserId: "u-guest",
      }),
    ).resolves.toMatchObject({ wasOnTeam: false, revocationGeneration: null });
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it("writes none when the caller keeps a revocation queue of its own", async () => {
    rows = [onTeam()];
    await expect(
      endCollaboration(tx, {
        collaboratorId: "c-1",
        to: "REMOVED",
        endedByUserId: null,
        ownRevocationQueue: true,
      }),
    ).resolves.toMatchObject({ wasOnTeam: true, revocationGeneration: null });
    expect(mockPersist).not.toHaveBeenCalled();
  });

  it("stages the notice the caller names, without the collaborator's name when asked", async () => {
    rows = [onTeam()];
    await endCollaboration(tx, {
      collaboratorId: "c-1",
      to: "REMOVED",
      endedByUserId: null,
      notice: { event: "WITHDRAWN", anonymous: true },
    });
    expect(mockStageNotices).toHaveBeenCalledWith(tx, "WITHDRAWN", rows[0], {
      collaboratorName: "A collaborator",
    });
  });
});

describe("endCollaborationsForDeletedEvent", () => {
  it("ends the plan's invitations and team places when its last event is deleted", async () => {
    rows = [
      onTeam(),
      row({ id: "c-2", expertProfileId: "cp-other" }),
      onTeam({ id: "c-3", webinarPlanId: "plan-2" }),
    ];
    mockTx.webinar.count.mockResolvedValue(0);
    const ended = await endCollaborationsForDeletedEvent(
      tx,
      ref,
      "webinar-1",
      "u-host",
    );
    expect(ended).toHaveLength(2);
    expect(rows.map((r) => r.status)).toEqual([
      "REMOVED",
      "REMOVED",
      "ACCEPTED",
    ]);
    expect(rows[0].endedByUserId).toBe("u-host");
  });

  it("keeps the team while the plan still has another event", async () => {
    rows = [onTeam()];
    mockTx.webinar.count.mockResolvedValue(1);
    await expect(
      endCollaborationsForDeletedEvent(tx, ref, "webinar-1", "u-host"),
    ).resolves.toEqual([]);
    expect(rows[0].status).toBe("ACCEPTED");
  });
});

describe("endCollaborationsForUser", () => {
  it("ends the user's invitations and team places as REMOVED and stages the unnamed left-the-plan notice", async () => {
    rows = [
      row({ id: "c-1" }),
      onTeam({ id: "c-2", webinarPlanId: null, classPlanId: "class-9" }),
      row({ id: "c-3", status: "DECLINED" }),
      onTeam({ id: "c-4", expertProfileId: "cp-other" }),
    ];

    const ended = await endCollaborationsForUser(tx, "u-guest", {
      endedByUserId: "u-staff",
    });

    expect(mockTx.collaborator.findMany).toHaveBeenCalledWith({
      where: {
        expertProfile: { userId: "u-guest" },
        status: { in: ["PENDING", "ACCEPTED"] },
      },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => [r.status, r.endedByUserId])).toEqual([
      ["REMOVED", "u-staff"],
      ["REMOVED", "u-staff"],
      ["DECLINED", null],
      ["ACCEPTED", null],
    ]);
    expect(ended.map((e) => [e.collaborator.id, e.wasOnTeam, e.ref])).toEqual([
      ["c-1", false, ref],
      ["c-2", true, { planType: "class", planId: "class-9" }],
    ]);
    expect(mockPersist).toHaveBeenCalledTimes(1);
    expect(
      mockStageNotices.mock.calls.map(([, event, , opts]) => [event, opts]),
    ).toEqual([
      ["WITHDRAWN", { collaboratorName: "A collaborator" }],
      ["WITHDRAWN", { collaboratorName: "A collaborator" }],
    ]);
  });
});

describe("afterCollaborationEnded", () => {
  const ended = (id: string, generation: Date | null): EndedCollaboration => ({
    collaborator: { id } as EndedCollaboration["collaborator"],
    ref,
    userId: `u-${id}`,
    wasOnTeam: generation !== null,
    revocationGeneration: generation,
    notices: { bells: [{ id: `bell:${id}` }] as never, emails: [] },
  });

  it("flushes every notice once and takes access back only where a revocation was written", async () => {
    await afterCollaborationEnded(
      [ended("a", GENERATION), ended("b", null)],
      "test.op",
    );
    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(mockFlush).toHaveBeenCalledWith(
      { bells: [{ id: "bell:a" }, { id: "bell:b" }], emails: [] },
      "test.op",
    );
    expect(mockRevoke.mock.calls).toEqual([[ref, "u-a", GENERATION]]);
  });

  it("stages the seat holders' emails last, also when taking access back fails", async () => {
    const owed = { collaboratorId: "a", userIds: ["u-l1"] };
    const withOwed = ended("a", GENERATION);
    withOwed.notices = { ...withOwed.notices, learnerEmails: owed as never };
    mockRevoke.mockRejectedValueOnce(new Error("stream"));
    await afterCollaborationEnded([withOwed, ended("b", null)], "test.op");
    expect(mockSendOwed.mock.calls).toEqual([[[owed], "test.op"]]);
    expect(mockSendOwed.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockRevoke.mock.invocationCallOrder[0],
    );
  });

  it("does nothing for an empty list", async () => {
    await afterCollaborationEnded([], "test.op");
    expect(mockFlush).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it.each([
    ["the notices", () => mockFlush.mockRejectedValueOnce(new Error("novu"))],
    [
      "the revocation",
      () => mockRevoke.mockRejectedValueOnce(new Error("stream")),
    ],
  ])("never throws when %s fail; it reports once", async (_name, arrange) => {
    arrange();
    await expect(
      afterCollaborationEnded(ended("a", GENERATION), "test.op"),
    ).resolves.toBeUndefined();
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(expect.any(Error), {
      subsystem: "collaborators",
      op: "test.op.afterEnded",
      extra: { collaboratorIds: ["a"] },
    });
  });
});

describe("leaving and removing through the service", () => {
  const leave = (expertProfileId = "cp-guest") =>
    leaveCollaboration({
      ref,
      collaboratorId: "c-1",
      expertProfileId,
      userId: "u-guest",
    });
  const remove = (planId = "plan-1") =>
    removeCollaborator({
      ref: { planType: "webinar", planId },
      collaboratorId: "c-1",
      removedByUserId: "u-host",
    });

  it("stages the seat holders' emails of a removed co-presenter once the removal has committed", async () => {
    rows = [onTeam()];
    const owed = { collaboratorId: "c-1", userIds: ["u-l1"] };
    mockStageNotices.mockResolvedValueOnce({ learnerEmails: owed });
    const committed = vi.fn();
    mockTransaction.mockImplementationOnce(async (run) => {
      const result = await run(mockTx);
      committed();
      return result;
    });
    await remove();
    expect(mockSendOwed.mock.calls).toEqual([[[owed], "collaborator.removed"]]);
    expect(mockSendOwed.mock.invocationCallOrder[0]).toBeGreaterThan(
      committed.mock.invocationCallOrder[0],
    );
  });

  it("records WITHDRAWN when a team member leaves, with the revocation, and takes access back after the commit", async () => {
    rows = [onTeam()];
    await expect(leave()).resolves.toMatchObject({
      id: "c-1",
      status: "WITHDRAWN",
      planId: "plan-1",
    });
    expect(rows[0].endedByUserId).toBe("u-guest");
    expect(mockPersist).toHaveBeenCalledWith(tx, ref, "u-guest");
    expect(mockStageNotices).toHaveBeenCalledWith(tx, "WITHDRAWN", rows[0], {});
    expect(mockRevoke).toHaveBeenCalledWith(ref, "u-guest", GENERATION);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  it("records DECLINED when an invitee turns down an invitation they never accepted", async () => {
    rows = [row()];
    await expect(leave()).resolves.toMatchObject({ status: "DECLINED" });
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(mockStageNotices).toHaveBeenCalledWith(tx, "DECLINED", rows[0], {});
  });

  it.each<[string, () => Row[], () => Promise<unknown>]>([
    ["someone else's row", () => [onTeam()], () => leave("cp-other")],
    [
      "a row that already ended",
      () => [row({ status: "REMOVED" })],
      () => leave(),
    ],
    [
      "a manager's removal on another plan",
      () => [onTeam()],
      () => remove("plan-2"),
    ],
    [
      "a manager's removal of an ended row",
      () => [row({ status: "WITHDRAWN" })],
      () => remove(),
    ],
  ])(
    "answers NOT_FOUND and changes nothing for %s",
    async (_name, seed, act) => {
      rows = seed();
      const before = rows[0].status;
      await expect(act()).rejects.toMatchObject({
        code: "NOT_FOUND",
        httpStatus: 404,
      });
      expect(rows[0].status).toBe(before);
      expect(mockStageNotices).not.toHaveBeenCalled();
      expect(mockFlush).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["an invitation", () => row(), 0],
    ["a team member", () => onTeam(), 1],
  ])("a manager removes %s as REMOVED", async (_name, seed, revocations) => {
    rows = [seed()];
    await expect(remove()).resolves.toMatchObject({ status: "REMOVED" });
    expect(rows[0].endedByUserId).toBe("u-host");
    expect(mockTx.collaborator.updateManyAndReturn).toHaveBeenCalledWith({
      where: {
        webinarPlanId: "plan-1",
        id: "c-1",
        status: { in: ["PENDING", "ACCEPTED"] },
      },
      data: { status: "REMOVED", endedByUserId: "u-host" },
    });
    expect(mockPersist).toHaveBeenCalledTimes(revocations);
    expect(mockRevoke).toHaveBeenCalledTimes(revocations);
  });
});

describe("the invitation expiry sweep", () => {
  it("ends a lapsed invitation as EXPIRED and leaves alone one edited since the cutoff", async () => {
    rows = [
      row({ id: "lapsed", updatedAt: daysAgo(15) }),
      row({ id: "fresh", updatedAt: daysAgo(5) }),
      onTeam({ id: "member", updatedAt: daysAgo(40) }),
    ];
    // The invitee's terms were changed after the sweep listed the row.
    mockTx.collaborator.findMany.mockResolvedValueOnce([
      { id: "lapsed", updatedAt: daysAgo(15) },
      { id: "fresh", updatedAt: daysAgo(15) },
    ]);

    await expect(expireStaleCollaboratorInvites()).resolves.toEqual({
      expired: 1,
      reminded: 0,
      scanned: 2,
      failed: 0,
      hasMore: false,
    });

    expect(rows.map((r) => r.status)).toEqual([
      "EXPIRED",
      "PENDING",
      "ACCEPTED",
    ]);
    const [{ where, data }] =
      mockTx.collaborator.updateManyAndReturn.mock.calls[0];
    expect(where).toEqual({
      updatedAt: { lt: expect.any(Date) },
      id: "lapsed",
      status: { in: ["PENDING"] },
    });
    const cutoff = where.updatedAt instanceof Date ? null : where.updatedAt?.lt;
    expect((Date.now() - (cutoff?.getTime() ?? 0)) / DAY_MS).toBeCloseTo(14, 3);
    expect(data).toEqual({ status: "EXPIRED", endedByUserId: null });
    expect(mockStageNotices.mock.calls.map(([, event]) => event)).toEqual([
      "EXPIRED",
    ]);
    expect(mockPersist).not.toHaveBeenCalled();
    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("lists only pending rows older than the invitation window, oldest first", async () => {
    await expireStaleCollaboratorInvites(500);
    expect(mockTx.collaborator.findMany).toHaveBeenCalledWith({
      where: { status: "PENDING", updatedAt: { lt: expect.any(Date) } },
      take: 50,
      orderBy: { updatedAt: "asc" },
      select: { id: true },
    });
  });

  it("collects failures and reports them once, and still expires the rest", async () => {
    rows = ["a", "b", "c"].map((id) => row({ id, updatedAt: daysAgo(20) }));
    mockTx.collaborator.updateManyAndReturn
      .mockRejectedValueOnce(new Error("first failure"))
      .mockRejectedValueOnce(new Error("second failure"));

    await expect(expireStaleCollaboratorInvites()).resolves.toEqual({
      expired: 1,
      reminded: 0,
      scanned: 3,
      failed: 2,
      hasMore: false,
    });

    expect(rows.map((r) => r.status)).toEqual([
      "PENDING",
      "PENDING",
      "EXPIRED",
    ]);
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith(
      expect.objectContaining({ message: "first failure" }),
      expect.objectContaining({
        subsystem: "collaborators",
        op: "expireStaleCollaboratorInvites",
        fingerprint: ["collaborators", "expireStaleCollaboratorInvites"],
        extra: {
          count: 2,
          sample: [{ collaboratorId: "a" }, { collaboratorId: "b" }],
        },
      }),
    );
  });
  it("reminds an invitee once, three days before the invitation lapses, and a second run does nothing", async () => {
    rows = [
      row({ id: "soon", updatedAt: daysAgo(12) }),
      row({ id: "early", updatedAt: daysAgo(5) }),
      onTeam({ id: "member", updatedAt: daysAgo(12) }),
    ];

    await expect(expireStaleCollaboratorInvites()).resolves.toMatchObject({
      expired: 0,
      reminded: 1,
      scanned: 1,
    });
    expect(mockStageNotices).toHaveBeenCalledTimes(1);
    expect(mockStageNotices).toHaveBeenCalledWith(
      mockTx,
      "EXPIRING_SOON",
      expect.objectContaining({ id: "soon" }),
    );
    expect(rows[0].status).toBe("PENDING");

    await expect(expireStaleCollaboratorInvites()).resolves.toMatchObject({
      reminded: 0,
      scanned: 0,
    });
    expect(mockStageNotices).toHaveBeenCalledTimes(1);

    // New terms restart the window, so the invitation is reminded again.
    rows[0].updatedAt = daysAgo(11.5);
    await expect(expireStaleCollaboratorInvites()).resolves.toMatchObject({
      reminded: 1,
    });
  });

  describe("with more reminded invitations in the window than one read returns", () => {
    // Ties in `updatedAt` straddle the page boundaries, so the cursor needs the id.
    const windowOf = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        row({
          id: `r-${String(i).padStart(4, "0")}`,
          updatedAt: new Date(daysAgo(12).getTime() + Math.floor(i / 3)),
        }),
      );
    const windowReads = () =>
      mockTx.collaborator.findMany.mock.calls
        .map(([read]) => read)
        .filter(
          ({ where }) =>
            typeof where.updatedAt === "object" && "gte" in where.updatedAt,
        );

    it("pages past the ones already reminded, in bounded reads, to the invitation behind them", async () => {
      rows = windowOf(501);
      rows.slice(0, 500).forEach((r) => reminded.add(reminderKey(r)));

      await expect(expireStaleCollaboratorInvites()).resolves.toMatchObject({
        reminded: 1,
        hasMore: false,
      });
      expect(mockStageNotices.mock.calls.map(([, , r]) => r.id)).toEqual([
        "r-0500",
      ]);
      const reads = windowReads();
      expect(reads.length).toBeGreaterThan(1);
      expect(reads.every(({ take }) => (take ?? Infinity) <= 200)).toBe(true);
    });

    it("stops paging at the time budget and leaves the rest of the window to the next run", async () => {
      rows = windowOf(501);
      rows.slice(0, 500).forEach((r) => reminded.add(reminderKey(r)));
      mockOutOfTime.mockReturnValueOnce(false).mockReturnValue(true);

      await expect(expireStaleCollaboratorInvites()).resolves.toMatchObject({
        reminded: 0,
        hasMore: true,
      });
      expect(windowReads()).toHaveLength(1);
      expect(mockStageNotices).not.toHaveBeenCalled();
    });
  });

  it("starts no row past its time budget, leaves the rest for the next run and reports once", async () => {
    rows = [
      ...["a", "b", "c"].map((id) => row({ id, updatedAt: daysAgo(20) })),
      row({ id: "soon", updatedAt: daysAgo(12) }),
    ];
    mockOutOfTime
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    mockTx.collaborator.updateManyAndReturn.mockRejectedValueOnce(
      new Error("first failure"),
    );

    await expect(expireStaleCollaboratorInvites()).resolves.toEqual({
      expired: 1,
      reminded: 0,
      scanned: 3,
      failed: 1,
      hasMore: true,
    });
    expect(rows.map((r) => r.status)).toEqual([
      "PENDING",
      "EXPIRED",
      "PENDING",
      "PENDING",
    ]);
    expect(mockReport).toHaveBeenCalledTimes(1);
  });
});
