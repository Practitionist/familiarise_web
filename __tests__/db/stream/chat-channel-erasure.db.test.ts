/**
 * Erasure and the chat reconciler on real rows, with Stream faked: a DM with an
 * erased side stays read-only, a group chat drops the erased person and stays
 * open, and the scrub's chat mark stops an in-flight reconcile from leaving the
 * erasure's freeze undone.
 */
import prisma from "../../../lib/prisma";
import { newId } from "../../../lib/ids/new-id";
import {
  directSeed,
  eventSeed,
  foldChatDirtyMarks,
} from "../../../lib/stream/chat-channel/marks";
import { markChatDirty } from "../../../lib/stream/chat-channel/dirty-mark";
import { reconcileChatScopeNow } from "../../../lib/stream/chat-channel/reconcile";
import { scrubUser } from "../../../lib/compliance/erasure/scrub-user";
import {
  fakeChannel,
  fakes,
  resetFakes,
  type FakeChannel,
} from "../../fixtures/chat-channel-harness";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedSeatBuyer, seedWebinar } from "../booking/harness-seats";

jest.mock(
  "../../../lib/stream-client",
  () =>
    jest.requireActual("../../fixtures/chat-channel-harness")
      .streamClientModule,
);
jest.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: jest.fn(async () => ({ droppedIds: [] })),
}));
jest.mock("../../../lib/stream/system-message", () => ({
  sendSystemMessage: jest.fn(async () => true),
}));
jest.mock(
  "../../../lib/supabase-storage-core",
  () =>
    jest.requireActual("../../fixtures/fake-object-storage").fakeStorageCore,
);
jest.mock("../../../lib/storage/r2-client", () => ({
  ...jest.requireActual("../../../lib/storage/r2-client"),
  isR2Configured: () => true,
  listR2Keys: async () => ({ keys: [], truncated: false }),
  deleteR2Object: async () => ({ success: true }),
}));
jest.mock("../../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));

const DAY_MS = 24 * HOUR_MS;

beforeEach(resetFakes);

/** Stream's copy of a channel: read-only for `reason`, holding these members. */
function streamChannel(
  cid: string,
  reason: string,
  members: Record<string, string>,
): FakeChannel {
  const channel = fakeChannel(
    cid,
    { frozen: true, frozen_reason: reason },
    members,
  );
  fakes.channels.set(cid, channel);
  return channel;
}

/** A consultation between the pair whose one session ended a day ago, so their DM is live. */
async function recentPair() {
  const [host, learner] = await Promise.all([seedHost(), seedConsultee()]);
  const endsAt = new Date(Date.now() - DAY_MS);
  const { appointmentId } = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt: new Date(endsAt.getTime() - HOUR_MS), endsAt },
    { status: "COMPLETED", isTentative: false, completionStatus: "COMPLETED" },
  );
  return { host, learner, appointmentId };
}

async function chatRow(
  seed: ReturnType<typeof directSeed>,
  frozenReason: "DORMANT" | "MEMBER_ERASED",
) {
  return prisma.chatChannel.create({
    data: {
      ...seed,
      id: newId(),
      frozenReason,
      frozenAt: new Date(Date.now() - DAY_MS),
      streamCreatedAt: new Date(Date.now() - 30 * DAY_MS),
    },
  });
}

/** Reconciles one row now, as a mark on it would. */
async function reconcileRow(rowId: string) {
  await prisma.$transaction((tx) =>
    markChatDirty(tx, [{ scope: "CHANNEL", scopeId: rowId }]),
  );
  await reconcileChatScopeNow("CHANNEL", rowId);
}

const reopened = (channel: FakeChannel) =>
  channel.updatePartial.mock.calls.some(
    ([update]) => update.set?.frozen === false,
  );

describe("a read-only reason an erasure leaves", () => {
  it("reopens an event chat without its erased seat, and keeps a DM with an erased side read-only", async () => {
    const webinar = await seedWebinar({ capacity: 20 });
    const [stays, erased] = await Promise.all([
      seedSeatBuyer(),
      seedSeatBuyer(),
    ]);
    for (const buyer of [stays, erased]) {
      await prisma.appointmentParticipant.create({
        data: {
          appointmentId: webinar.appointmentId,
          userId: buyer.userId,
          role: "LEARNER",
          status: "CONFIRMED",
        },
      });
    }
    const { host, learner } = await recentPair();
    await prisma.user.updateMany({
      where: { id: { in: [erased.userId, learner.userId] } },
      data: { erasedAt: new Date() },
    });
    const event = await chatRow(
      eventSeed("webinar", webinar.webinarId, null),
      "MEMBER_ERASED",
    );
    const dm = await chatRow(
      directSeed(host.userId, learner.userId, null),
      "MEMBER_ERASED",
    );
    const eventChannel = streamChannel(
      `team:${event.streamChannelId}`,
      "MEMBER_ERASED",
      {
        [webinar.host.userId]: "channel_moderator",
        [stays.userId]: "channel_member",
        [erased.userId]: "channel_member",
      },
    );
    const dmChannel = streamChannel(
      `messaging:${dm.streamChannelId}`,
      "MEMBER_ERASED",
      { [host.userId]: "channel_member" },
    );
    fakes.queryChannels.mockImplementation(async () => [
      eventChannel,
      dmChannel,
    ]);

    await reconcileRow(event.id);
    await reconcileRow(dm.id);

    expect(eventChannel.updatePartial).toHaveBeenCalledWith({
      set: { frozen: false },
      unset: ["frozen_reason"],
    });
    expect(eventChannel.removeMembers).toHaveBeenCalledWith([erased.userId]);
    expect(reopened(dmChannel)).toBe(false);
    expect(dmChannel.data).toMatchObject({
      frozen: true,
      frozen_reason: "MEMBER_ERASED",
    });
    await expect(
      prisma.chatChannel.findMany({
        where: { id: { in: [event.id, dm.id] } },
        select: { kind: true, frozenReason: true, dirtyAt: true },
        orderBy: { kind: "asc" },
      }),
    ).resolves.toEqual([
      { kind: "DIRECT", frozenReason: "MEMBER_ERASED", dirtyAt: null },
      { kind: "EVENT", frozenReason: null, dirtyAt: null },
    ]);
  });
});

describe("an erasure during a reconcile that reopens the pair's DM", () => {
  /**
   * The pair booked again, so the reconcile reopens their dormant DM. Between its
   * read of the pair and its Stream write, the learner is erased and the
   * erasure's Stream step freezes the DM; `afterErasure` runs next.
   */
  async function raceErasure(
    afterErasure: (erasedUserId: string) => Promise<unknown>,
  ) {
    const { host, learner, appointmentId } = await recentPair();
    const dm = await chatRow(
      directSeed(host.userId, learner.userId, null),
      "DORMANT",
    );
    const channel = streamChannel(
      `messaging:${dm.streamChannelId}`,
      "DORMANT",
      {
        [host.userId]: "channel_member",
        [learner.userId]: "channel_member",
      },
    );
    let erasing = true;
    fakes.queryChannels.mockImplementation(async () => {
      if (erasing) {
        erasing = false;
        // Stream is unreachable to the scrub's vendor leg; the freeze below stands in for it.
        fakes.configured.mockReturnValue(false);
        await scrubUser(prisma, learner.userId);
        fakes.configured.mockReturnValue(true);
        Object.assign(channel.data, { frozen: true });
        await afterErasure(learner.userId);
      }
      return [channel];
    });
    await prisma.$transaction((tx) =>
      markChatDirty(tx, [{ scope: "APPOINTMENT", scopeId: appointmentId }]),
    );
    await reconcileChatScopeNow("APPOINTMENT", appointmentId);
    return { learner, dm, channel };
  }

  it("re-runs the row on fresh state when the erasure's mark is folded before the reopen", async () => {
    const { dm, channel } = await raceErasure((erasedUserId) =>
      foldChatDirtyMarks({ only: { scope: "USER", scopeId: erasedUserId } }),
    );

    expect(reopened(channel)).toBe(false);
    expect(channel.data).toMatchObject({
      frozen: true,
      frozen_reason: "MEMBER_ERASED",
    });
    await expect(
      prisma.chatChannel.findUniqueOrThrow({
        where: { id: dm.id },
        select: { frozenReason: true },
      }),
    ).resolves.toEqual({ frozenReason: "MEMBER_ERASED" });
  });

  it("leaves the erasure's mark for the next pass, which makes the DM read-only again", async () => {
    const { dm, channel, learner } = await raceErasure(async () => undefined);
    // The reconcile read the pair before the erasure, so it reopened the DM.
    expect(reopened(channel)).toBe(true);

    await reconcileChatScopeNow("USER", learner.userId);

    expect(channel.data).toMatchObject({
      frozen: true,
      frozen_reason: "MEMBER_ERASED",
    });
    expect(channel.removeMembers).toHaveBeenCalledWith([learner.userId]);
    await expect(
      prisma.chatChannel.findUniqueOrThrow({
        where: { id: dm.id },
        select: { frozenReason: true, dirtyAt: true },
      }),
    ).resolves.toEqual({ frozenReason: "MEMBER_ERASED", dirtyAt: null });
  });

  it("marks the person's chats again when an already-erased person is scrubbed", async () => {
    const learner = await seedConsultee();
    fakes.configured.mockReturnValue(false);
    await scrubUser(prisma, learner.userId);
    await prisma.chatChannelDirtyMark.deleteMany({
      where: { scope: "USER", scopeId: learner.userId },
    });

    await scrubUser(prisma, learner.userId);

    await expect(
      prisma.chatChannelDirtyMark.count({
        where: { scope: "USER", scopeId: learner.userId },
      }),
    ).resolves.toBe(1);
  });
});
