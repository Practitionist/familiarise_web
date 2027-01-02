/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).prismaModule,
);
vi.mock(
  "@/lib/stream-client",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).streamClientModule,
);
vi.mock("@/lib/stream/chat-channel/desired-state", async () =>
  (
    await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
      "../fixtures/chat-channel-harness",
    )
  ).desiredStateModule(),
);
vi.mock("@/lib/stream/chat-channel/marks", async () =>
  (
    await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
      "../fixtures/chat-channel-harness",
    )
  ).marksModule(),
);
vi.mock(
  "@/actions/stream/chat/user.action",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.userAction,
);
vi.mock(
  "@/lib/stream/system-message",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.systemMessage,
);
vi.mock(
  "@/lib/cron/with-cron-lock",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.cronLock,
);
vi.mock(
  "@/lib/observability/standing-finding",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.standing,
);
vi.mock(
  "@/lib/observability/report",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.report,
);
vi.mock(
  "@/lib/observability/run-failures",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.runFailures,
);
vi.mock(
  "@/lib/auth-helpers",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/chat-channel-harness")>(
        "../fixtures/chat-channel-harness",
      )
    ).sideModules.authHelpers,
);
// The open rooms have their own suite, __tests__/db/stream/ended-seats-in-open-rooms.db.test.ts.
vi.mock("@/lib/stream/open-room-seats", () => ({
  oweEndedSeatsInOpenRooms: async () => ({ owed: 0, failed: 0 }),
  hasRoomWithEndedSeat: async () => false,
}));

import {
  reconcileChatChannels,
  reconcileChatScopeNow,
} from "@/lib/stream/chat-channel/reconcile";
import {
  A,
  B,
  C,
  DAY,
  desired,
  fakeChannel,
  fakes,
  lockedRow,
  NOW,
  record,
  resetFakes,
  world,
} from "../fixtures/chat-channel-harness";

const mockStaff = fakes.staff;
const mockUpdateMany = fakes.rows.updateMany;
const mockStanding = fakes.standing;
const mockDesired = fakes.desired;
const mockQueryChannels = fakes.queryChannels;
const mockConfigured = fakes.configured;
const mockSystemMessage = fakes.systemMessage;
const mockDeleteChannels = fakes.deleteChannels;
const mockFold = fakes.fold;
const mockSentry = fakes.sentry;

beforeEach(resetFakes);

describe("reconcileChatChannels", () => {
  it("puts both people back into an emptied direct message", async () => {
    const empty = fakeChannel("messaging:dm1", {}, {});
    world([record("dm1")], { dm1: desired() }, [empty]);

    const result = await reconcileChatChannels();

    expect(empty.addMembers).toHaveBeenCalledWith([A, B]);
    expect(result.membersAdded).toBe(2);
    expect(mockUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "dm1", revision: 3 }),
        data: expect.objectContaining({ dirtyAt: null, attempts: 0 }),
      }),
    );
  });

  it("removes an unjustified member and keeps a permitted one and staff", async () => {
    const STAFF = "00000000-0000-7000-8000-0000000000ee";
    const ch = fakeChannel(
      "messaging:collab-1",
      {},
      {
        [A]: "channel_moderator",
        [B]: "channel_member",
        [C]: "channel_member",
        [STAFF]: "channel_member",
        "system-booking-context": "channel_member",
      },
    );
    mockStaff.mockResolvedValueOnce([{ id: STAFF }]);
    world(
      [record("collab-1", { kind: "PLAN_TEAM" })],
      {
        "collab-1": desired({
          required: new Map([[A, "moderator"]]),
          permitted: new Set([B]),
        }),
      },
      [ch],
    );

    await reconcileChatChannels();

    expect(ch.removeMembers).toHaveBeenCalledWith([C]);
    expect(ch.addMembers).not.toHaveBeenCalled();
  });

  it("brakes an audit that would remove most people, but not a dirty row", async () => {
    const audited = fakeChannel(
      "messaging:dm-audit",
      {},
      { [A]: "channel_member", [B]: "channel_member" },
    );
    const dirty = fakeChannel(
      "messaging:dm-dirty",
      {},
      { [A]: "channel_member", [B]: "channel_member" },
    );
    world(
      [record("dm-audit", { dirtyAt: null }), record("dm-dirty")],
      {
        "dm-audit": desired({ required: new Map(), exists: false }),
        "dm-dirty": desired({ required: new Map(), exists: false }),
      },
      [audited, dirty],
    );

    const result = await reconcileChatChannels();

    expect(audited.removeMembers).not.toHaveBeenCalled();
    expect(dirty.removeMembers).toHaveBeenCalledWith([A, B]);
    expect(result.rowsBraked).toBe(1);
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "chat-channel-braked",
        ids: ["dm-audit"],
      }),
    );
  });

  it("reports, once a run, the chats of erased people not yet read-only", async () => {
    world([], {}, []);
    fakes.rows.count.mockResolvedValueOnce(2);

    const result = await reconcileChatChannels();

    expect(result.erasedAwaitingFreeze).toBe(2);
    expect(mockStanding).toHaveBeenCalledWith(
      expect.objectContaining({ key: "chat-channel-erased-unfrozen" }),
    );
  });

  it("runs a row again when a mark moved its revision during the run", async () => {
    world([record("dm1")], { dm1: desired() }, [
      fakeChannel(
        "messaging:dm1",
        {},
        { [A]: "channel_member", [B]: "channel_member" },
      ),
    ]);
    mockUpdateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const result = await reconcileChatChannels();

    expect(mockDesired).toHaveBeenCalledTimes(2);
    expect(result.rowsReconciled).toBe(1);
  });

  it("ends the run on a 429 without counting an attempt", async () => {
    const first = fakeChannel("messaging:dm1", {}, {});
    first.addMembers.mockRejectedValue(
      Object.assign(new Error("slow down"), { status: 429 }),
    );
    const second = fakeChannel("messaging:dm2", {}, {});
    world([record("dm1"), record("dm2")], { dm1: desired(), dm2: desired() }, [
      first,
      second,
    ]);

    const result = await reconcileChatChannels();

    expect(result.stopped).toBe("rate_limited");
    expect(second.addMembers).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("ends the run when the user sync is refused with a 429, reporting through the run", async () => {
    world([record("dm1"), record("dm2")], { dm1: desired(), dm2: desired() }, [
      fakeChannel("messaging:dm1", {}, {}),
      fakeChannel("messaging:dm2", {}, {}),
    ]);
    fakes.upsert.mockRejectedValue(
      Object.assign(new Error("slow down"), { status: 429 }),
    );

    const result = await reconcileChatChannels();

    expect(result.stopped).toBe("rate_limited");
    expect(fakes.upsert).toHaveBeenCalledTimes(1);
    expect(fakes.upsert).toHaveBeenCalledWith(
      [A, B],
      expect.objectContaining({ failures: fakes.breakerReporters[0] }),
    );
    expect(result.rowsFailed).toBe(0);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it("attempts nothing at Stream when Stream is not configured", async () => {
    mockConfigured.mockReturnValue(false);
    world([record("dm1")], { dm1: desired() }, []);

    const result = await reconcileChatChannels();

    expect(result.stopped).toBe("stream_unconfigured");
    expect(mockQueryChannels).not.toHaveBeenCalled();
    expect(mockStanding).toHaveBeenCalledTimes(1);
  });

  it("announces a dormant direct message before making it read-only", async () => {
    const ch = fakeChannel(
      "messaging:dm1",
      { frozen: false },
      { [A]: "channel_member", [B]: "channel_member" },
    );
    world([record("dm1")], { dm1: desired({ frozen: "DORMANT" }) }, [ch]);

    const result = await reconcileChatChannels();

    expect(mockSystemMessage).toHaveBeenCalledWith(
      "dm1",
      expect.stringContaining("30 days"),
      {
        event: "chat_frozen_dormant",
      },
    );
    expect(ch.updatePartial).toHaveBeenCalledWith({
      set: { frozen: true, frozen_reason: "DORMANT" },
    });
    expect(result.channelsFrozen).toBe(1);
  });

  it("reopens a read-only channel before adding anyone", async () => {
    const ch = fakeChannel(
      "messaging:dm1",
      { frozen: true, frozen_reason: "DORMANT" },
      { [A]: "channel_member" },
    );
    world(
      [record("dm1", { frozenReason: "DORMANT", frozenAt: new Date(NOW) })],
      { dm1: desired() },
      [ch],
    );

    await reconcileChatChannels();

    expect(ch.updatePartial).toHaveBeenCalledWith({
      set: { frozen: false },
      unset: ["frozen_reason"],
    });
    expect(ch.updatePartial.mock.invocationCallOrder[0]).toBeLessThan(
      ch.addMembers.mock.invocationCallOrder[0],
    );
  });

  it("deletes only once the newest message is also past 180 days", async () => {
    const recent = fakeChannel("messaging:dm-young", {
      last_message_at: new Date(NOW - DAY).toISOString(),
    });
    const old = fakeChannel("messaging:dm-old", {
      last_message_at: new Date(NOW - 200 * DAY).toISOString(),
    });
    const due = desired({
      purgeAt: new Date(NOW - 1),
      exists: false,
      frozen: "DORMANT",
    });
    world(
      [record("dm-young"), record("dm-old")],
      { "dm-young": due, "dm-old": due },
      [recent, old],
    );

    const result = await reconcileChatChannels();

    expect(mockDeleteChannels).toHaveBeenCalledTimes(1);
    expect(mockDeleteChannels).toHaveBeenCalledWith(["messaging:dm-old"], {
      hard_delete: true,
    });
    expect(result).toMatchObject({ purgesPending: 1, channelsPurged: 0 });
    const youngSettle = mockUpdateMany.mock.calls
      .filter(([a]) => a.where.id === "dm-young")
      .at(-1)![0];
    expect(youngSettle.data.purgedAt).toBeNull();
    expect(youngSettle.data.dueAt.getTime()).toBeGreaterThan(NOW + 178 * DAY);
  });
});

describe("deletion past 180 days", () => {
  const pastPurge = (extra = {}) =>
    desired({
      purgeAt: new Date(NOW - 1),
      exists: false,
      frozen: "DORMANT",
      ...extra,
    });

  it("applies the roster and the freeze at once when a recent message postpones the delete", async () => {
    const ch = fakeChannel(
      "messaging:dm1",
      { last_message_at: new Date(NOW - DAY).toISOString() },
      { [A]: "channel_member", [B]: "channel_member" },
    );
    // Every booking of the pair ended: nobody is required any more.
    world([record("dm1")], { dm1: pastPurge({ required: new Map() }) }, [ch]);

    await reconcileChatChannels();

    expect(ch.removeMembers).toHaveBeenCalledWith([A, B]);
    expect(ch.data.frozen).toBe(true);
    expect(mockDeleteChannels).not.toHaveBeenCalled();
    const settled = mockUpdateMany.mock.calls.at(-1)![0];
    expect(settled.data.dueAt.getTime()).toBeGreaterThan(NOW + 178 * DAY);
  });

  it("deletes nothing when a fresh read finds a newer message than the batch read", async () => {
    const batch = fakeChannel("messaging:dm1", {
      last_message_at: new Date(NOW - 200 * DAY).toISOString(),
    });
    const fresh = fakeChannel("messaging:dm1", {
      frozen: true,
      last_message_at: new Date(NOW - 60_000).toISOString(),
    });
    world([record("dm1")], { dm1: pastPurge() }, [batch]);
    mockQueryChannels
      .mockResolvedValueOnce([batch])
      .mockResolvedValueOnce([fresh]);

    await reconcileChatChannels();

    expect(mockDeleteChannels).not.toHaveBeenCalled();
  });

  it("deletes nothing when a booking made after the batch read makes the pair eligible again", async () => {
    const old = fakeChannel("messaging:dm1", {
      last_message_at: new Date(NOW - 200 * DAY).toISOString(),
    });
    world([record("dm1")], { dm1: desired() }, [old]);
    mockDesired.mockImplementationOnce(
      async () => new Map([["dm1", pastPurge()]]),
    );

    await reconcileChatChannels();

    expect(mockDeleteChannels).not.toHaveBeenCalled();
  });

  it("deletes nothing when the row moved before its lock was taken", async () => {
    const old = fakeChannel("messaging:dm1", {
      last_message_at: new Date(NOW - 200 * DAY).toISOString(),
    });
    world([record("dm1")], { dm1: pastPurge() }, [old]);
    fakes.lock.mockResolvedValue([lockedRow("dm1", 4)]);

    await reconcileChatChannels();

    expect(mockDeleteChannels).not.toHaveBeenCalled();
  });

  it("deletes a frozen channel whose newest message is old, under the row lock", async () => {
    const old = fakeChannel("messaging:dm1", {
      frozen: true,
      frozen_reason: "DORMANT",
      last_message_at: new Date(NOW - 200 * DAY).toISOString(),
    });
    world([record("dm1")], { dm1: pastPurge() }, [old]);

    const result = await reconcileChatChannels();

    expect(fakes.lock).toHaveBeenCalled();
    expect(mockDeleteChannels).toHaveBeenCalledWith(["messaging:dm1"], {
      hard_delete: true,
    });
    expect(result).toMatchObject({ purgesPending: 1, channelsPurged: 0 });
  });
});

describe("a delete Stream reports failed", () => {
  it("reaches the run's one reporter for every row, and the reporter once a run", async () => {
    const waiting = { purgeStartedAt: new Date(NOW - DAY) };
    const past = desired({ purgeAt: new Date(NOW - 1), exists: false });
    world(
      [
        record("dm1", { ...waiting, purgeTaskId: "task-1" }),
        record("dm2", { ...waiting, purgeTaskId: "task-2" }),
      ],
      { dm1: past, dm2: past },
      [],
    );
    fakes.getTask.mockResolvedValue({ status: "failed" });

    const result = await reconcileChatChannels();

    const [reporter] = fakes.breakerReporters as {
      add: Mock;
      flush: Mock;
    }[];
    expect(reporter.add).toHaveBeenCalledTimes(2);
    expect(reporter.flush).toHaveBeenCalledTimes(1);
    expect(mockSentry).not.toHaveBeenCalled();
    expect(result).toMatchObject({ rowsFailed: 2, channelsPurged: 0 });
    expect(mockDeleteChannels).toHaveBeenCalledTimes(2);
  });
});

describe("reopening", () => {
  it("does not unfreeze a channel whose row moved under its lock", async () => {
    const ch = fakeChannel(
      "messaging:dm1",
      { frozen: true, frozen_reason: "DORMANT" },
      { [A]: "channel_member", [B]: "channel_member" },
    );
    world(
      [record("dm1", { frozenReason: "DORMANT", frozenAt: new Date(NOW) })],
      { dm1: desired() },
      [ch],
    );
    fakes.lock.mockResolvedValue([lockedRow("dm1", 4)]);

    await reconcileChatChannels();

    expect(ch.data.frozen).toBe(true);
  });
});

describe("failure reporting", () => {
  it("hands every Stream call the run's one reporter", async () => {
    const empty = fakeChannel("messaging:dm1", {}, {});
    world([record("dm1")], { dm1: desired() }, [empty]);

    await reconcileChatChannels();

    expect(fakes.breakerReporters.length).toBeGreaterThan(0);
    expect(
      fakes.breakerReporters.every((r) => r && r === fakes.breakerReporters[0]),
    ).toBe(true);
  });
});

describe("reconcileChatScopeNow", () => {
  it("leaves a pool timeout to the ticker without a Sentry event", async () => {
    mockFold.mockRejectedValue(
      new Error("pool timeout: no connection in 3000ms"),
    );

    await expect(
      reconcileChatScopeNow("APPOINTMENT", "appt-1"),
    ).resolves.toBeUndefined();

    expect(mockSentry).not.toHaveBeenCalled();
  });

  it("reconciles the rows its scope's marks dirtied", async () => {
    const empty = fakeChannel("messaging:dm1", {}, {});
    world([record("dm1")], { dm1: desired() }, [empty]);
    mockFold.mockResolvedValue({
      marksFolded: 1,
      rowsCreated: 1,
      dirtied: ["dm1"],
    });

    await reconcileChatScopeNow("APPOINTMENT", "appt-1");

    expect(mockFold).toHaveBeenCalledWith(
      expect.objectContaining({
        only: { scope: "APPOINTMENT", scopeId: "appt-1" },
      }),
    );
    expect(empty.addMembers).toHaveBeenCalledWith([A, B]);
  });
});
