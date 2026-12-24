/**
 * The 180-day delete against real rows and a stand-in for Stream that hides a
 * channel at once and deletes its messages in a task: `purgedAt` is written only
 * once the messages are gone, whatever became of the task.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { newId } from "../../../lib/ids/new-id";
import {
  directSeed,
  planTeamSeed,
  type ChatChannelSeed,
} from "../../../lib/stream/chat-channel/marks";
import { markChatDirty } from "../../../lib/stream/chat-channel/dirty-mark";
import { reconcileChatScopeNow } from "../../../lib/stream/chat-channel/reconcile";
import { channelTypeOf } from "../../../lib/stream/chat-channel/desired-state";
import {
  fakeChannel,
  fakes,
  resetFakes,
} from "../../fixtures/chat-channel-harness.vt";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededConsultee,
  type SeededHost,
} from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { acceptedPresenter, seedOrg } from "./harness-chat";

vi.mock(
  "../../../lib/stream-client",
  async () =>
    (
      await vi.importActual<
        typeof import("../../fixtures/chat-channel-harness.vt")
      >("../../fixtures/chat-channel-harness.vt")
    ).streamClientModule,
);
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: vi.fn(async function () {
    return { droppedIds: [] };
  }),
}));
vi.mock("../../../lib/observability/report", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/observability/report")>(
    "../../../lib/observability/report",
  )),
  ...(
    await vi.importActual<
      typeof import("../../fixtures/chat-channel-harness.vt")
    >("../../fixtures/chat-channel-harness.vt")
  ).sideModules.report,
}));
vi.mock("../../../lib/stream/system-message", () => ({
  sendSystemMessage: vi.fn(async () => true),
}));

const DAY_MS = 24 * HOUR_MS;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS);

/** Stream's side: a hidden channel keeps its messages until its delete task completes. */
const mockStream = {
  live: new Set<string>(),
  hidden: new Set<string>(),
  tasks: new Map<
    string,
    { status: string; cids: string[]; result?: Record<string, unknown> }
  >(),
  /** The delete is accepted, and the answer never arrives. */
  loseAnswer: false,
  /** Deletes on their way to Stream, which has not hidden the channel yet. */
  inFlight: null as null | (() => void)[],
};

function endTask(id: string, status: "completed" | "failed") {
  const task = mockStream.tasks.get(id)!;
  task.status = status;
  if (status === "completed") {
    for (const cid of task.cids) mockStream.hidden.delete(cid);
  }
}

const taskIds = () => [...mockStream.tasks.keys()];

beforeEach(() => {
  resetFakes();
  mockStream.live.clear();
  mockStream.hidden.clear();
  mockStream.tasks.clear();
  mockStream.loseAnswer = false;
  mockStream.inFlight = null;
  fakes.channels.clear();
  fakes.queryChannels.mockImplementation(
    async ({ cid }: { cid: { $in: string[] } }) =>
      cid.$in
        .filter((id) => mockStream.live.has(id))
        .map((id) => fakes.channels.get(id)),
  );
  fakes.deleteChannels.mockImplementation(async (cids: string[]) => {
    const id = `task-${randomUUID()}`;
    const land = () => {
      mockStream.tasks.set(id, { status: "pending", cids });
      for (const cid of cids) {
        mockStream.live.delete(cid);
        mockStream.hidden.add(cid);
      }
    };
    if (mockStream.inFlight) {
      mockStream.inFlight.push(land);
      throw new Error("Transaction already closed");
    }
    land();
    if (mockStream.loseAnswer) throw new Error("socket hang up");
    return { result: {}, task_id: id };
  });
  fakes.getTask.mockImplementation(async (id: string) => {
    const task = mockStream.tasks.get(id);
    if (!task) throw Object.assign(new Error("task not found"), { code: 16 });
    return {
      task_id: id,
      status: task.status,
      result: task.result,
      ...(task.status === "failed"
        ? { error: { type: "internal", description: "storage unavailable" } }
        : {}),
    };
  });
  fakes.post.mockImplementation(async function (
    _url: string,
    body: { filter_conditions: { cid: { $in: string[] } } },
  ) {
    return {
      channels: body.filter_conditions.cid.$in
        .filter((cid) => mockStream.hidden.has(cid))
        .map((cid) => ({ cid })),
    };
  });
});

/** A read-only chat whose last session and newest message are 200 days old, live at Stream. */
async function expiredChat(seed: ChatChannelSeed) {
  const row = await prisma.chatChannel.create({
    data: {
      ...seed,
      id: newId(),
      lastSessionEndsAt: daysAgo(200),
      frozenReason: "DORMANT",
      frozenAt: daysAgo(170),
      streamCreatedAt: daysAgo(300),
      createdAt: daysAgo(300),
    },
  });
  const cid = `${channelTypeOf(row.kind)}:${row.streamChannelId}`;
  fakes.channels.set(
    cid,
    fakeChannel(cid, {
      frozen: true,
      frozen_reason: "DORMANT",
      last_message_at: daysAgo(200).toISOString(),
    }),
  );
  mockStream.live.add(cid);
  return { id: row.id, cid };
}

async function expiredDm(organizationId: string | null = null) {
  const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
  const chat = await expiredChat(
    directSeed(host.userId, learner.userId, organizationId),
  );
  return { ...chat, host, learner };
}

/** One reconcile of this row, as the job would run it. */
async function reconcile(rowId: string) {
  await prisma.$transaction((tx) =>
    markChatDirty(tx, [{ scope: "CHANNEL", scopeId: rowId }]),
  );
  await reconcileChatScopeNow("CHANNEL", rowId);
}

/** The same, once the row's last delete can no longer land late. */
async function reconcileLater(rowId: string) {
  await prisma.$executeRaw`
    UPDATE "ChatChannel" SET "purgeStartedAt" = "purgeStartedAt" - interval '6 minutes'
    WHERE "id" = ${rowId}::uuid`;
  await reconcile(rowId);
}

const rowOf = (id: string) =>
  prisma.chatChannel.findUniqueOrThrow({ where: { id } });

const chatKinds: Record<string, () => Promise<{ id: string; cid: string }>> = {
  "a personal DM": () => expiredDm(),
  "an organisation's DM": async () => expiredDm((await seedOrg()).id),
  "a co-presenter's team chat": async () => {
    const webinar = await seedWebinar({
      capacity: 5,
      startsAt: daysAgo(201),
    });
    const coHost = await seedHost();
    await acceptedPresenter(webinar.planId, coHost.expertProfileId);
    return expiredChat(planTeamSeed("webinar", webinar.planId, null));
  },
};

describe("a chat past 180 days", () => {
  it.each(Object.entries(chatKinds))(
    "is recorded deleted only after Stream completes the task: %s",
    async (_name, make) => {
      const { id, cid } = await make();

      await reconcile(id);
      expect(mockStream.hidden.has(cid)).toBe(true);
      const waiting = await rowOf(id);
      expect(waiting.purgedAt).toBeNull();
      expect(waiting.dueAt!.getTime()).toBeGreaterThan(Date.now());
      expect(waiting.frozenReason).toBe("DORMANT");

      endTask(taskIds()[0], "completed");
      await reconcile(id);
      await expect(rowOf(id)).resolves.toMatchObject({
        purgedAt: expect.any(Date),
        dueAt: null,
        streamCreatedAt: null,
        attempts: 0,
        lastError: null,
      });
      expect(fakes.deleteChannels).toHaveBeenCalledTimes(1);
    },
  );

  it("waits through two runs of a pending task without a second delete, though an ordinary query finds nothing", async () => {
    const { id } = await expiredDm();

    await reconcile(id);
    await reconcile(id);
    mockStream.tasks.get(taskIds()[0])!.status = "running";
    await reconcile(id);

    const row = await rowOf(id);
    expect(row.purgedAt).toBeNull();
    expect(row.dueAt).not.toBeNull();
    expect(row.attempts).toBe(0);
    expect(fakes.deleteChannels).toHaveBeenCalledTimes(1);
  });

  it("keeps a chat whose task failed due, backs off further each time, and deletes it again", async () => {
    const { id, cid } = await expiredDm();
    const waits: number[] = [];

    await reconcile(id);
    for (let failure = 1; failure <= 2; failure++) {
      endTask(taskIds()[failure - 1], "failed");
      await reconcileLater(id);
      expect(fakes.deleteChannels).toHaveBeenCalledTimes(failure + 1);
      const row = await rowOf(id);
      expect(row).toMatchObject({ purgedAt: null, attempts: failure });
      expect(row.lastError).toContain("storage unavailable");
      waits.push(row.dueAt!.getTime() - Date.now());
    }
    expect(mockStream.hidden.has(cid)).toBe(true);
    expect(waits[1]).toBeGreaterThan(waits[0] * 1.5);

    endTask(taskIds()[2], "completed");
    await reconcile(id);
    await expect(rowOf(id)).resolves.toMatchObject({
      purgedAt: expect.any(Date),
      attempts: 0,
    });
  });
});

describe("a task that completes with an error for the chat", () => {
  it("leaves it due, reports it once and deletes it again, though Stream no longer lists it", async () => {
    const { id, cid } = await expiredDm();
    await reconcile(id);
    Object.assign(mockStream.tasks.get(taskIds()[0])!, {
      status: "completed",
      result: { [cid]: { status: "error", error: "messages not deleted" } },
    });
    mockStream.hidden.delete(cid);

    await reconcileLater(id);

    const row = await rowOf(id);
    expect(row).toMatchObject({ purgedAt: null, attempts: 1 });
    expect(row.dueAt!.getTime()).toBeGreaterThan(Date.now());
    expect(row.lastError).toContain("messages not deleted");
    expect(fakes.sentry).toHaveBeenCalledTimes(1);
    expect(fakes.deleteChannels).toHaveBeenCalledTimes(2);

    mockStream.tasks.get(taskIds()[1])!.result = { [cid]: { status: "ok" } };
    endTask(taskIds()[1], "completed");
    await reconcile(id);
    expect((await rowOf(id)).purgedAt).not.toBeNull();
  });
});

describe("a delete whose task tells nothing", () => {
  it("deletes again when Stream no longer knows the task and still holds the channel", async () => {
    const { id } = await expiredDm();
    await reconcile(id);
    mockStream.tasks.clear();

    await reconcileLater(id);

    expect((await rowOf(id)).purgedAt).toBeNull();
    expect(fakes.deleteChannels).toHaveBeenCalledTimes(2);

    endTask(taskIds()[0], "completed");
    await reconcile(id);
    expect((await rowOf(id)).purgedAt).not.toBeNull();
  });

  it("records the delete when Stream no longer knows the task and holds the channel nowhere", async () => {
    const { id } = await expiredDm();
    await reconcile(id);
    mockStream.tasks.clear();
    mockStream.hidden.clear();

    await reconcileLater(id);

    expect((await rowOf(id)).purgedAt).not.toBeNull();
    expect(fakes.post).toHaveBeenCalled();
    expect(fakes.deleteChannels).toHaveBeenCalledTimes(1);
  });

  it("records nothing while Stream cannot say what it holds", async () => {
    const { id } = await expiredDm();
    await reconcile(id);
    mockStream.tasks.clear();
    fakes.post.mockRejectedValueOnce(new Error("Stream 503"));

    await reconcileLater(id);

    await expect(rowOf(id)).resolves.toMatchObject({
      purgedAt: null,
      attempts: 1,
    });
  });

  it("finishes a delete whose task id was lost before it was saved", async () => {
    const { id, cid } = await expiredDm();
    mockStream.loseAnswer = true;
    await reconcile(id);
    mockStream.loseAnswer = false;
    expect(mockStream.hidden.has(cid)).toBe(true);

    await reconcileLater(id);
    expect((await rowOf(id)).purgedAt).toBeNull();
    expect(fakes.deleteChannels).toHaveBeenCalledTimes(2);

    endTask(taskIds()[1], "completed");
    await reconcile(id);
    expect((await rowOf(id)).purgedAt).not.toBeNull();
  });

  it("is deleted again once when two runs find its lost task at the same time", async () => {
    const { id } = await expiredDm();
    mockStream.loseAnswer = true;
    await reconcile(id);
    mockStream.loseAnswer = false;

    await Promise.all([reconcileLater(id), reconcile(id)]);

    expect(fakes.deleteChannels).toHaveBeenCalledTimes(2);
    expect((await rowOf(id)).purgedAt).toBeNull();
  });
});

describe("a pair that books again", () => {
  async function bookAgain({
    host,
    learner,
  }: {
    host: SeededHost;
    learner: SeededConsultee;
  }) {
    const endsAt = daysAgo(1);
    await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt: new Date(endsAt.getTime() - HOUR_MS), endsAt },
      {
        status: "COMPLETED",
        isTentative: false,
        completionStatus: "COMPLETED",
      },
    );
  }

  /** The new channel under the same id, which Stream lists once created. */
  function newChannel(cid: string) {
    const channel = fakeChannel(cid, {});
    channel.create.mockImplementation(async () => {
      mockStream.live.add(cid);
      return {};
    });
    fakes.channels.set(cid, channel);
    return channel;
  }

  it.each([
    ["its answer was lost", true],
    ["its task is pending", false],
  ])(
    "gets no new chat until the old one is gone when %s",
    async (_name, loseAnswer) => {
      const dm = await expiredDm();
      mockStream.loseAnswer = loseAnswer;
      await reconcile(dm.id);
      mockStream.loseAnswer = false;
      await bookAgain(dm);
      const channel = newChannel(dm.cid);

      await reconcileLater(dm.id);
      expect(channel.create).not.toHaveBeenCalled();
      expect((await rowOf(dm.id)).purgedAt).toBeNull();

      endTask(taskIds().at(-1)!, "completed");
      await reconcile(dm.id);
      expect(channel.create).toHaveBeenCalledTimes(1);
      await expect(rowOf(dm.id)).resolves.toMatchObject({
        purgedAt: null,
        streamCreatedAt: expect.any(Date),
        dirtyAt: null,
        frozenReason: null,
      });
    },
  );

  it("keeps its old chat closed while the latest delete may still land, though Stream shows the channel", async () => {
    const dm = await expiredDm();
    mockStream.inFlight = [];
    await reconcile(dm.id);
    // A second attempt starts the wait again.
    await reconcileLater(dm.id);
    expect(mockStream.inFlight).toHaveLength(2);
    await bookAgain(dm);

    await reconcile(dm.id);

    expect(mockStream.live.has(dm.cid)).toBe(true);
    expect(fakes.channels.get(dm.cid)!.data.frozen).toBe(true);
    const waiting = await rowOf(dm.id);
    expect(waiting.purgedAt).toBeNull();
    expect(waiting.dueAt!.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);

    // The delete lands late, on the closed chat, and is finished before the new one is made.
    mockStream.inFlight.at(-1)!();
    mockStream.inFlight = null;
    const channel = newChannel(dm.cid);
    await reconcileLater(dm.id);
    expect(channel.create).not.toHaveBeenCalled();
    endTask(taskIds().at(-1)!, "completed");
    await reconcile(dm.id);
    expect(channel.create).toHaveBeenCalledTimes(1);
  });

  it("gets its old chat back once a delete that never landed no longer can", async () => {
    const dm = await expiredDm();
    mockStream.inFlight = [];
    await reconcile(dm.id);
    await bookAgain(dm);

    await reconcileLater(dm.id);

    expect(fakes.channels.get(dm.cid)!.data.frozen).toBe(false);
    await expect(rowOf(dm.id)).resolves.toMatchObject({
      purgedAt: null,
      purgeStartedAt: null,
      frozenReason: null,
      dirtyAt: null,
    });
  });

  it("gets a new chat after the old one was recorded deleted", async () => {
    const dm = await expiredDm();
    await prisma.chatChannel.update({
      where: { id: dm.id },
      data: { purgedAt: daysAgo(2), dueAt: null, streamCreatedAt: null },
    });
    mockStream.live.clear();
    await bookAgain(dm);
    const channel = newChannel(dm.cid);

    await reconcile(dm.id);

    expect(channel.create).toHaveBeenCalledTimes(1);
    expect((await rowOf(dm.id)).purgedAt).toBeNull();
  });
});
