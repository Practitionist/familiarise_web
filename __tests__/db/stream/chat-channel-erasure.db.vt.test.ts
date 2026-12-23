/**
 * Erasure and the chat reconciler on real rows, with Stream faked: a DM with an
 * erased side stays read-only with the other person in it, even when the erasure
 * ended the pair's only booking link; a group chat drops the erased person and
 * stays open; and a reconcile racing the erasure never reopens the DM.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma, { type Tx } from "../../../lib/prisma";
import { newId } from "../../../lib/ids/new-id";
import {
  directSeed,
  eventSeed,
  foldChatDirtyMarks,
} from "../../../lib/stream/chat-channel/marks";
import { markChatDirty } from "../../../lib/stream/chat-channel/dirty-mark";
import {
  erasedChatsAwaitingFreeze,
  reconcileChatScopeNow,
} from "../../../lib/stream/chat-channel/reconcile";
import { desiredChatChannelStates } from "../../../lib/stream/chat-channel/desired-state";
import { scrubUser } from "../../../lib/compliance/erasure/scrub-user";
import {
  fakeChannel,
  fakes,
  resetFakes,
  type FakeChannel,
} from "../../fixtures/chat-channel-harness.vt";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedOneToOne,
} from "../booking/harness";
import { seedSeatBuyer, seedWebinar } from "../booking/harness-seats";
import {
  acceptedPresenter,
  invitePresenter,
  seat,
  seedOrg,
  sponsoredSeat,
} from "./harness-chat";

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
vi.mock("../../../lib/stream/system-message", () => ({
  sendSystemMessage: vi.fn(async () => true),
}));
vi.mock(
  "../../../lib/supabase-storage-core",
  async () =>
    (
      await vi.importActual<
        typeof import("../../fixtures/fake-object-storage")
      >("../../fixtures/fake-object-storage")
    ).fakeStorageCore,
);
vi.mock("../../../lib/storage/r2-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/storage/r2-client")>(
    "../../../lib/storage/r2-client",
  )),
  isR2Configured: () => true,
  listR2Keys: async () => ({ keys: [], truncated: false }),
  deleteR2Object: async () => ({ success: true }),
}));
vi.mock("../../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => true,
}));

const DAY_MS = 24 * HOUR_MS;

beforeEach(resetFakes);

/** Stream's copy of a channel: read-only for `reason` (none: the erasure's own freeze), holding these members. */
function streamChannel(
  cid: string,
  reason: string | null,
  members: Record<string, string>,
): FakeChannel {
  const channel = fakeChannel(
    cid,
    { frozen: true, ...(reason ? { frozen_reason: reason } : {}) },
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
  frozenReason: "DORMANT" | "MEMBER_ERASED" | null,
) {
  return prisma.chatChannel.create({
    data: {
      ...seed,
      id: newId(),
      frozenReason,
      frozenAt: frozenReason ? new Date(Date.now() - DAY_MS) : null,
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

/** A webinar whose one session ended a day ago: nothing blocks the erasure, and the pair's DM is live. */
async function endedWebinar() {
  const webinar = await seedWebinar({
    capacity: 20,
    startsAt: new Date(Date.now() - DAY_MS - HOUR_MS),
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: { completionStatus: "COMPLETED" },
  });
  return webinar;
}

/** Who is erased, who stays, and the DM's scope, for each way an erasure can end the pair's only link. */
const linkShapes: Record<
  string,
  () => Promise<{ erased: string; stays: string; scope: string | null }>
> = {
  "a seat an organisation paid for, on another organisation's webinar":
    async () => {
      const [webinar, hostOrg] = await Promise.all([endedWebinar(), seedOrg()]);
      const { buyer } = await sponsoredSeat(webinar, hostOrg.id);
      return { erased: buyer, stays: webinar.host.userId, scope: hostOrg.id };
    },
  "a seat an organisation paid for, on a personal webinar": async () => {
    const webinar = await endedWebinar();
    const { buyer, sponsor } = await sponsoredSeat(webinar, null);
    return { erased: buyer, stays: webinar.host.userId, scope: sponsor.id };
  },
  "a co-presenter and a personal seat": async () => {
    const [webinar, coHost] = await Promise.all([endedWebinar(), seedHost()]);
    await acceptedPresenter(webinar.planId, coHost.expertProfileId);
    const learner = await seat(webinar, "CONFIRMED", { status: "SUCCEEDED" });
    return { erased: coHost.userId, stays: learner, scope: null };
  },
};

/** A seat organisation A paid for on B's webinar, its learner's membership in A then moved to `status`. */
function sponsoredThen(status: "REMOVED" | "SUSPENDED" | "PENDING") {
  return async () => {
    const [webinar, hostOrg] = await Promise.all([endedWebinar(), seedOrg()]);
    const { buyer, leave } = await sponsoredSeat(webinar, hostOrg.id);
    await leave(status);
    return { erased: buyer, other: webinar.host.userId, scope: hostOrg.id };
  };
}

/** Pairs whose every link ended before the erasure, or never counted: the erasure must not revive one. */
const noLinkShapes: Record<
  string,
  () => Promise<{ erased: string; other: string; scope: string | null }>
> = {
  "every booking cancelled before the erasure": async () => {
    const { host, learner } = await recentPair();
    await prisma.consultation.updateMany({
      where: { requestedById: learner.learnerProfileId },
      data: { status: "CANCELLED" },
    });
    return { erased: learner.userId, other: host.userId, scope: null };
  },
  "a sponsored seat whose learner the sponsor removed before the erasure":
    sponsoredThen("REMOVED"),
  "a sponsored seat whose learner the sponsor suspended before the erasure":
    sponsoredThen("SUSPENDED"),
  "a sponsored seat whose learner's membership was still pending":
    sponsoredThen("PENDING"),
  "a co-presenter invitation never accepted": async () => {
    const [webinar, coHost] = await Promise.all([endedWebinar(), seedHost()]);
    await invitePresenter(webinar.planId, coHost.expertProfileId);
    const learner = await seat(webinar, "CONFIRMED", { status: "SUCCEEDED" });
    return { erased: coHost.userId, other: learner, scope: null };
  },
  "a co-presenter a moderator removed before the erasure": async () => {
    const [webinar, coHost, staff] = await Promise.all([
      endedWebinar(),
      seedHost(),
      seedHost(),
    ]);
    await acceptedPresenter(webinar.planId, coHost.expertProfileId);
    await prisma.collaborator.updateMany({
      where: { webinarPlanId: webinar.planId },
      data: { status: "REMOVED", endedByUserId: staff.userId },
    });
    const learner = await seat(webinar, "CONFIRMED", { status: "SUCCEEDED" });
    return { erased: coHost.userId, other: learner, scope: null };
  },
};

/** The erasure's own freeze of the pair's DM, then the scrub, then the reconcile its mark starts. */
async function eraseThenReconcile(
  dm: { streamChannelId: string },
  erased: string,
  other: string,
  beforeReconcile: () => Promise<void> = async () => undefined,
) {
  const channel = streamChannel(`messaging:${dm.streamChannelId}`, null, {
    [erased]: "channel_member",
    [other]: "channel_member",
  });
  fakes.queryChannels.mockImplementation(async () => [channel]);
  fakes.configured.mockReturnValue(false);
  await scrubUser(prisma, erased);
  fakes.configured.mockReturnValue(true);
  await beforeReconcile();
  await reconcileChatScopeNow("USER", erased);
  return channel;
}

describe("a DM whose only booking link the erasure ends", () => {
  it.each(Object.keys(linkShapes))(
    "stays read-only with the other person in it: %s",
    async (shape) => {
      const { erased, stays, scope } = await linkShapes[shape]();
      const dm = await chatRow(directSeed(erased, stays, scope), null);
      const before = await desiredChatChannelStates([dm], new Date());
      expect(before.get(dm.id)?.required.size).toBe(2);

      const channel = await eraseThenReconcile(dm, erased, stays);

      expect(reopened(channel)).toBe(false);
      expect(channel.data).toMatchObject({
        frozen: true,
        frozen_reason: "MEMBER_ERASED",
      });
      expect(channel.removeMembers.mock.calls).toEqual([[[erased]]]);
      await expect(
        prisma.chatChannel.findUniqueOrThrow({
          where: { id: dm.id },
          select: { frozenReason: true, dirtyAt: true },
        }),
      ).resolves.toEqual({ frozenReason: "MEMBER_ERASED", dirtyAt: null });
    },
  );

  it("takes both people out of a sponsored seat's DM once the erasure's audit row is pruned", async () => {
    const { erased, stays, scope } =
      await linkShapes[
        "a seat an organisation paid for, on another organisation's webinar"
      ]();
    const dm = await chatRow(directSeed(erased, stays, scope), null);

    const channel = await eraseThenReconcile(dm, erased, stays, async () => {
      const memberships = await prisma.orgMembership.findMany({
        where: { userId: erased },
        select: { id: true },
      });
      // The append-only guard lets a purge through; retention would after two years.
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('familiarise.org_audit_purge', 'on', true)`;
        await tx.orgAuditLog.deleteMany({
          where: {
            targetOrgMembershipId: { in: memberships.map((m) => m.id) },
          },
        });
      });
    });

    expect(channel.removeMembers.mock.calls.flat(2).sort()).toEqual(
      [erased, stays].sort(),
    );
  });

  it.each(Object.keys(noLinkShapes))(
    "takes both people out when the pair had no link of its own: %s",
    async (shape) => {
      const { erased, other, scope } = await noLinkShapes[shape]();
      const dm = await chatRow(directSeed(erased, other, scope), null);

      const channel = await eraseThenReconcile(dm, erased, other);

      expect(channel.data).toMatchObject({
        frozen: true,
        frozen_reason: "MEMBER_ERASED",
      });
      expect(channel.removeMembers.mock.calls.flat(2).sort()).toEqual(
        [erased, other].sort(),
      );
    },
  );
});

describe("an erased person's chats the ledger does not yet hold read-only", () => {
  it("are counted from the erasure's commit until the reconcile makes them read-only", async () => {
    const { host, learner } = await recentPair();
    const dm = await chatRow(
      directSeed(host.userId, learner.userId, null),
      null,
    );
    const before = await erasedChatsAwaitingFreeze();
    let afterScrub = before;

    await eraseThenReconcile(dm, learner.userId, host.userId, async () => {
      afterScrub = await erasedChatsAwaitingFreeze();
    });

    expect(afterScrub).toBe(before + 1);
    await expect(erasedChatsAwaitingFreeze()).resolves.toBe(before);
  });
});

/** True once a session waits for a lock in a statement whose text matches `pattern`. */
async function someoneWaitsOn(pattern: string): Promise<boolean> {
  for (let poll = 0; poll < 50; poll++) {
    const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
      SELECT count(*)::int AS "waiting" FROM pg_stat_activity
      WHERE "wait_event_type" = 'Lock' AND "query" LIKE ${pattern}`;
    if (waiting > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Runs `write` in a transaction and holds its row locks until another session
 * waits on a statement matching `pattern` (or five seconds pass), then commits;
 * resolves whether one waited.
 */
function holdWrite(write: (tx: Tx) => Promise<unknown>, pattern: string) {
  let markWritten!: () => void;
  const written = new Promise<void>((resolve) => (markWritten = resolve));
  const committed = prisma.$transaction(
    async (tx) => {
      await write(tx);
      markWritten();
      return someoneWaitsOn(pattern);
    },
    { timeout: 20_000 },
  );
  return { written, committed };
}

/** Writes `erasedAt` as the scrub's transaction does, held until a reconcile waits to share the user rows. */
const holdErasure = (userId: string) =>
  holdWrite(
    (tx) =>
      tx.user.update({ where: { id: userId }, data: { erasedAt: new Date() } }),
    '%"User"%FOR SHARE%',
  );

describe("an organisation suspending the learner while the erasure runs", () => {
  it("records the suspension as the status the erasure replaced, so the sponsored seat does not count", async () => {
    const [webinar, hostOrg] = await Promise.all([endedWebinar(), seedOrg()]);
    const { buyer, sponsor } = await sponsoredSeat(webinar, hostOrg.id);
    const host = webinar.host.userId;
    const dm = await chatRow(directSeed(buyer, host, hostOrg.id), null);
    // Holds the row before the scrub starts and commits while the scrub's locked read waits on it.
    const suspension = holdWrite(
      (tx) =>
        tx.orgMembership.updateMany({
          where: { userId: buyer, organizationId: sponsor.id },
          data: { status: "SUSPENDED" },
        }),
      '%"OrgMembership"%',
    );
    await suspension.written;

    const channel = await eraseThenReconcile(dm, buyer, host);

    await expect(suspension.committed).resolves.toBe(true);
    const audit = await prisma.orgAuditLog.findFirstOrThrow({
      where: {
        organizationId: sponsor.id,
        action: "USER_ERASURE_PROCESSED",
      },
      select: { details: true },
    });
    expect(audit.details).toMatchObject({ previousStatus: "SUSPENDED" });
    expect(channel.removeMembers.mock.calls.flat(2).sort()).toEqual(
      [buyer, host].sort(),
    );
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

  it("does not reopen once the erasure has committed, with its mark not yet folded", async () => {
    const { dm, channel, learner } = await raceErasure(async () => undefined);

    expect(reopened(channel)).toBe(false);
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

  it("waits for an erasure still writing the user row, then leaves the DM read-only", async () => {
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
    let erasure: ReturnType<typeof holdErasure> | undefined;
    fakes.queryChannels.mockImplementation(async () => {
      if (!erasure) {
        erasure = holdErasure(learner.userId);
        await Promise.race([erasure.written, erasure.committed]);
      }
      return [channel];
    });
    await prisma.$transaction((tx) =>
      markChatDirty(tx, [{ scope: "APPOINTMENT", scopeId: appointmentId }]),
    );

    await reconcileChatScopeNow("APPOINTMENT", appointmentId);

    expect(reopened(channel)).toBe(false);
    expect(channel.data).toMatchObject({
      frozen: true,
      frozen_reason: "MEMBER_ERASED",
    });
    await expect(erasure?.committed).resolves.toBe(true);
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
