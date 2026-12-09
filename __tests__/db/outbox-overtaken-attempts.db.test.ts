/**
 * Overlapping attempts on real Postgres: an attempt that fails after another
 * attempt settled the same outbox row SENT leaves it SENT, whether the late
 * writer is the retry sweep, the scrub's own Stream call, or a second scrub
 * staging the request's vendor steps.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../lib/prisma";
import {
  principalStreamPlanId,
  scrubUser,
} from "../../lib/compliance/erasure/scrub-user";
import { retryModerationEnforcement } from "../../scripts/cleanup/retry-moderation-enforcement";
import { seedUser } from "./seed";

/** Runs once inside the next Stream call it names, as another attempt settling first. */
const mockOvertake: {
  redrive: null | { rowId: string; run: () => Promise<void> };
  deleteUsers: null | (() => Promise<void>);
} = { redrive: null, deleteUsers: null };
jest.mock("../../lib/stream-client", () => ({
  ...jest.requireActual("../fixtures/erasure-stream-client-stub"),
  getStreamChatClient: () => ({
    revokeUserToken: async () => ({}),
    deleteUsers: async () => {
      const run = mockOvertake.deleteUsers;
      mockOvertake.deleteUsers = null;
      if (run) await run();
      return {};
    },
  }),
}));
jest.mock("../../lib/stream/access-revocation", () => {
  const actual = jest.requireActual("../../lib/stream/access-revocation");
  return {
    ...actual,
    redriveAccessRevocation: async (
      row: { id: string },
      ...rest: unknown[]
    ) => {
      const overtake = mockOvertake.redrive;
      if (overtake?.rowId !== row.id) {
        return actual.redriveAccessRevocation(row, ...rest);
      }
      mockOvertake.redrive = null;
      await overtake.run();
      throw new Error("stream 503");
    },
  };
});
jest.mock("../../lib/compliance/erasure/profile-files", () =>
  jest.requireActual("../fixtures/profile-files-erasure-stub"),
);
const mockNovu = { deleted: true };
jest.mock("../../lib/novu/subscriber", () => ({
  deleteSubscriber: async () => mockNovu.deleted,
}));
jest.mock("../../lib/novu/client", () => ({
  ...jest.requireActual("../../lib/novu/client"),
  isNovuConfigured: () => true,
}));
// The sweep's mutual exclusion is a lease the database tier need not hold.
jest.mock("../../lib/cron/with-cron-lock", () => ({
  ...jest.requireActual("../../lib/cron/with-cron-lock"),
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

it("leaves the scrub's principal revocation SENT when its own Stream call fails after the sweep settled it", async () => {
  const { userId } = await seedUser();
  const request = await prisma.erasureRequest.create({
    data: { userId, status: "IN_PROGRESS" },
  });
  mockOvertake.deleteUsers = async () => {
    await prisma.streamRevocationOutbox.updateMany({
      where: { erasureRequestId: request.id },
      data: { status: "SENT", attempts: 1, completedAt: new Date() },
    });
    throw new Error("stream 503");
  };

  await scrubUser(prisma, userId);

  const principal = await prisma.streamRevocationOutbox.findUniqueOrThrow({
    where: {
      erasureRequestId_planType_planId: {
        erasureRequestId: request.id,
        planType: "WEBINAR",
        planId: principalStreamPlanId(userId),
      },
    },
    select: { status: true },
  });
  expect(principal).toEqual({ status: "SENT" });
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
