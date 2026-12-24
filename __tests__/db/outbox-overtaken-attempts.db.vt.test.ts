/**
 * Overlapping attempts on real Postgres: an attempt that fails after another
 * attempt settled the same outbox row SENT leaves it SENT, whether the late
 * writer is the retry sweep, the scrub's own Stream call, or a second scrub
 * staging the request's vendor steps.
 */
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import { scrubUser } from "../../lib/compliance/erasure/scrub-user";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { seedUser } from "./seed";

/** Runs once inside the next Stream call it names, as another attempt settling first. */
const mockOvertake: {
  redrive: null | { rowId: string; run: () => Promise<void> };
  deleteUsers: null | (() => Promise<void>);
} = vi.hoisted(() => ({ redrive: null, deleteUsers: null }));
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<
    typeof import("../fixtures/erasure-stream-client-stub.vt")
  >("../fixtures/erasure-stream-client-stub.vt")),
  getStreamChatClient: () => ({
    revokeUserToken: async () => ({}),
    queryChannels: async () => [],
    deleteUsers: async () => {
      const run = mockOvertake.deleteUsers;
      mockOvertake.deleteUsers = null;
      if (run) await run();
      return {};
    },
  }),
}));
vi.mock("../../lib/stream/access-revocation", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/stream/access-revocation")
  >("../../lib/stream/access-revocation");
  return {
    ...actual,
    redriveAccessRevocation: async (
      ...args: Parameters<typeof actual.redriveAccessRevocation>
    ) => {
      const overtake = mockOvertake.redrive;
      // The sweep hands over the whole outbox row, id included.
      const row = args[0] as (typeof args)[0] & { id: string };
      if (overtake?.rowId !== row.id) {
        return actual.redriveAccessRevocation(...args);
      }
      mockOvertake.redrive = null;
      await overtake.run();
      throw new Error("stream 503");
    },
  };
});
vi.mock(
  "../../lib/compliance/erasure/profile-files",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/profile-files-erasure-stub.vt")
    >("../fixtures/profile-files-erasure-stub.vt"),
);
const mockNovu = vi.hoisted(() => ({
  deleted: true,
  /** Runs once inside the next delete, as another writer moving the step meanwhile. */
  during: null as null | (() => Promise<void>),
}));
vi.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => {
    const during = mockNovu.during;
    mockNovu.during = null;
    await during?.();
    return mockNovu.deleted;
  },
}));
vi.mock("../../lib/novu/client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/novu/client")>(
    "../../lib/novu/client",
  )),
  isNovuConfigured: () => true,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

const statusOf = (id: string) =>
  prisma.streamRevocationOutbox
    .findUniqueOrThrow({ where: { id }, select: { status: true } })
    .then((row) => row.status);

it("leaves an access revocation SENT when the sweep's own attempt fails after the inline drive settled it", async () => {
  const generation = new Date("2000-01-01T00:00:00Z");
  const row = await prisma.streamRevocationOutbox.create({
    data: {
      erasureRequestId: null,
      kind: "DM_REMOVE",
      userId: randomUUID(),
      counterpartUserId: randomUUID(),
      planId: `dm-${randomUUID()}`,
      nextRetryAt: generation,
      // The oldest row, so the drain reaches it before any other suite's.
      createdAt: generation,
    },
  });
  // The inline drive settles as `settleIntents` does: status only, at its generation.
  mockOvertake.redrive = {
    rowId: row.id,
    run: async () => {
      await prisma.streamRevocationOutbox.updateMany({
        where: { id: row.id, nextRetryAt: generation },
        data: { status: "SENT", completedAt: new Date() },
      });
    },
  };

  await retryModerationEnforcement();

  expect(mockOvertake.redrive).toBeNull();
  expect(await statusOf(row.id)).toBe("SENT");
});

it("leaves the STREAM step SENT when the scrub's own Stream call fails after the sweep settled it", async () => {
  const { userId } = await seedUser();
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  mockOvertake.deleteUsers = async () => {
    await prisma.vendorErasureOutbox.updateMany({
      where: { erasureRequestId: request.id, vendor: "STREAM" },
      data: { status: "SENT", attempts: 1, completedAt: new Date() },
    });
    throw new Error("stream 503");
  };

  await scrubUser(prisma, userId);

  expect(
    await prisma.vendorErasureOutbox.findFirstOrThrow({
      where: { erasureRequestId: request.id, vendor: "STREAM" },
      select: { status: true },
    }),
  ).toEqual({ status: "SENT" });
});

it("keeps a vendor step another scrub settled SENT when a second scrub stages the request again", async () => {
  const { userId } = await seedUser();
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  // The first scrub confirmed Novu; the second read the user before it committed.
  const novu = await prisma.vendorErasureOutbox.create({
    data: {
      erasureRequestId: request.id,
      vendor: "NOVU",
      vendorRef: userId,
      status: "SENT",
      attempts: 1,
      completedAt: new Date(),
    },
  });
  mockNovu.deleted = false;
  try {
    await scrubUser(prisma, userId);
  } finally {
    mockNovu.deleted = true;
  }

  expect(
    await prisma.vendorErasureOutbox.findUniqueOrThrow({
      where: { id: novu.id },
      select: { status: true },
    }),
  ).toEqual({ status: "SENT" });
});

/** A client whose first two reads of a NOVU step both finish before either caller continues. */
function bothReadTheStepFirst() {
  let readers = 0;
  let release = () => {};
  const bothRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  return prisma.$extends({
    query: {
      vendorErasureOutbox: {
        async findUnique({ args, query }) {
          const row = await query(args);
          if (
            args.where.erasureRequestId_vendor_vendorRef?.vendor !== "NOVU" ||
            readers >= 2
          ) {
            return row;
          }
          readers += 1;
          if (readers === 2) release();
          await bothRead;
          return row;
        },
      },
    },
  });
}

it("dead-letters a vendor step that two attempts fail at once on its way to the cap", async () => {
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: new Date(), pseudonymousId: `pseudo-${randomUUID()}` },
  });
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  const novu = await prisma.vendorErasureOutbox.create({
    data: {
      erasureRequestId: request.id,
      vendor: "NOVU",
      vendorRef: userId,
      status: "RETRY",
      attempts: 4,
      nextRetryAt: new Date(),
    },
  });
  mockNovu.deleted = false;
  try {
    const client = bothReadTheStepFirst() as unknown as typeof prisma;
    await Promise.all([scrubUser(client, userId), scrubUser(client, userId)]);
  } finally {
    mockNovu.deleted = true;
  }

  expect(
    await prisma.vendorErasureOutbox.findUniqueOrThrow({
      where: { id: novu.id },
      select: { status: true, attempts: true, nextRetryAt: true },
    }),
  ).toEqual({ status: "DEAD_LETTER", attempts: 6, nextRetryAt: null });
});

it("keeps a step the operator re-armed in the queue when the sweep's older attempt then fails", async () => {
  const { userId } = await seedUser();
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  const novu = await prisma.vendorErasureOutbox.create({
    data: {
      erasureRequestId: request.id,
      vendor: "NOVU",
      vendorRef: userId,
      status: "RETRY",
      attempts: 5,
      nextRetryAt: new Date("2000-01-01T00:00:00Z"),
      // The oldest row, so the sweep reaches it before any other suite's.
      createdAt: new Date("2000-01-01T00:00:00Z"),
    },
  });
  mockNovu.deleted = false;
  mockNovu.during = async () => {
    await prisma.vendorErasureOutbox.update({
      where: { id: novu.id },
      data: { status: "PENDING", attempts: 0, nextRetryAt: null },
    });
  };
  try {
    await retryModerationEnforcement();
  } finally {
    mockNovu.deleted = true;
    mockNovu.during = null;
  }

  expect(
    await prisma.vendorErasureOutbox.findUniqueOrThrow({
      where: { id: novu.id },
      select: { status: true, attempts: true },
    }),
  ).toEqual({ status: "RETRY", attempts: 1 });
});
