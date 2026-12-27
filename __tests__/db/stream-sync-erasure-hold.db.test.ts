/**
 * stream-sync on real Postgres leaves an erased person's Stream user to their
 * erasure while it is open or owes a step, because the erasure finds that
 * person's one-to-one chats through the user and must freeze them first.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OutboxStatus } from "@prisma/client";
import prisma from "../../lib/prisma";
import { seedUser } from "./seed";

const mockQueryUsers = vi.hoisted(() => vi.fn());
const mockDeleteUsers = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      task_id: "task",
    };
  }),
);
vi.mock("stream-chat", () => ({
  StreamChat: {
    getInstance: () => ({
      queryUsers: (...args: unknown[]) => mockQueryUsers(...args),
      deleteUsers: (...args: unknown[]) => mockDeleteUsers(...args),
      partialUpdateUsers: async () => ({}),
    }),
  },
}));
// The job's mutual exclusion is a lease the database tier need not hold.
vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  readJobCheckpoint: async () => null,
  withCronLock: (_job: string, _opts: unknown, fn: (ctx: unknown) => unknown) =>
    fn({ signal: new AbortController().signal }),
}));

import { performStreamUserSync } from "../../scripts/stream/stream-sync";

beforeAll(() => {
  process.env.STREAM_API_KEY = "key";
  process.env.STREAM_API_SECRET = "secret";
  vi.spyOn(console, "log").mockImplementation(() => {});
});
beforeEach(() => vi.clearAllMocks());

async function erasedUser(request?: {
  status: "IN_PROGRESS" | "COMPLETED";
  stream: OutboxStatus;
}): Promise<string> {
  const { userId } = await seedUser();
  await prisma.user.update({
    where: { id: userId },
    data: { erasedAt: new Date() },
  });
  if (request) {
    await prisma.erasureRequest.create({
      data: {
        userId,
        status: request.status,
        vendorErasureRetries: {
          create: {
            vendor: "STREAM",
            vendorRef: userId,
            status: request.stream,
            ...(request.stream === "RETRY" && { nextRetryAt: new Date() }),
          },
        },
      },
    });
  }
  return userId;
}

async function hardDeletedBySync(userId: string): Promise<boolean> {
  mockQueryUsers
    .mockResolvedValueOnce({ users: [{ id: userId }] })
    .mockResolvedValueOnce({ users: [] });
  await performStreamUserSync({ batchDelayMs: 0 });
  return mockDeleteUsers.mock.calls.some(
    ([ids, opts]) =>
      (ids as string[]).includes(userId) &&
      (opts as { user: string }).user === "hard",
  );
}

it("leaves the Stream user of an erasure still freezing their chats", async () => {
  const userId = await erasedUser({ status: "IN_PROGRESS", stream: "RETRY" });

  expect(await hardDeletedBySync(userId)).toBe(false);
  expect(mockDeleteUsers).not.toHaveBeenCalled();
});

it("leaves it while the Stream step is dead-lettered", async () => {
  const userId = await erasedUser({
    status: "IN_PROGRESS",
    stream: "DEAD_LETTER",
  });

  expect(await hardDeletedBySync(userId)).toBe(false);
});

it("deletes it once the erasure has completed", async () => {
  const userId = await erasedUser({ status: "COMPLETED", stream: "SENT" });

  expect(await hardDeletedBySync(userId)).toBe(true);
});

it("deletes an erased person who has no erasure request", async () => {
  const userId = await erasedUser();

  expect(await hardDeletedBySync(userId)).toBe(true);
});
